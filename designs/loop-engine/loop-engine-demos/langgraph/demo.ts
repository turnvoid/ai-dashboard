/**
 * LangGraph 实现 —— 用 @langchain/langgraph v0.2 复刻 LoopEngine 基准线。
 *
 * 契约映射（与 docs/new-architecture-design.md §7 一致）：
 *
 *   LoopEngine 概念        →   LangGraph 对应
 *   ─────────────────────────────────────────────────────
 *   GraphState.nodes.*.output   →   typed Annotation channels（每个节点产出独立通道）
 *   FlowDefinition.edges+guard  →   addConditionalEdges + 路由函数
 *   NodeResult{kind:'suspend'}  →   interrupt(value)（resume 时 Command 注入答案）
 *   ResumeTable                 →   不需要！interrupt() 自动回到调用点续跑
 *   onCommit                    →   finish 节点里手动触发（demo 用 tracer 模拟）
 *   restore(graphState)         →   MemorySaver + configurable thread_id
 *   stepTimeoutMs 看门狗         →   addNode 第 3 参 { signal }（这里直接传 AbortSignal）
 *
 * 关键差异（写在 README 里详谈）：interrupt() 让 ResumeTable 多数情况消亡，
 * 但 datasource_down 这种「异常型挂起」需要妥协 —— 见 fetch 节点的写法。
 */
import { Annotation, StateGraph, START, END, MemorySaver, interrupt, Command } from '@langchain/langgraph'
import {
  type ScenarioConfig, type Tracer, type NodeDeps,
  runPlanner, runMatch, runFetch, runCoder, runCheck, runRepair, runFinish
} from '../shared/scenario'

/* ============================== typed channels ============================== */
/**
 * 每个「节点产出」一个独立通道。Annotation 无 reducer = LastValue（覆盖语义），
 * 等价于 LoopEngine 的 setNodeOutput（整块覆盖，不合并）。
 *
 * 对比 LoopEngine：原版 NodeOutput={[k]:unknown} 是弱类型 record，字段名靠口头约定；
 * 这里 channel 名是编译期类型，错拼运行前就报错（这是 D6 隐式契约债的解药）。
 */
const GraphState = Annotation.Root({
  // Annotation<T>() 无参 = LastValue（覆盖语义），等价于 LoopEngine 的 setNodeOutput（整块覆盖）。
  // v0.2 的 Annotation 类型：要么 Annotation<T>() 无参，要么 Annotation<T>({ reducer, default })。
  // 单独 { default } 不是合法 reducer（tsc 报错）。这里用无参形式，初始 undefined 由读侧兜底。
  planner: Annotation<{ text: string; clarified: boolean } | undefined>(),
  match: Annotation<{ templateId: string | null; reason: string } | undefined>(),
  fetch: Annotation<{ rows: Record<string, unknown>[]; demo: boolean } | undefined>(),
  coder: Annotation<{ html: string } | undefined>(),
  check: Annotation<{ issueIds: string[] } | undefined>(),
  repair: Annotation<{ fixedIds: string[]; attempt: number } | undefined>(),
  finish: Annotation<{ versionId: string } | undefined>(),
  /** 业务侧 bookkeeping：check 次数（模拟 repair 回环）。读侧 ?? 0 兜底（见 checkNode） */
  checkAttempt: Annotation<number>()
})

type GState = typeof GraphState.State

export interface LgDeps {
  cfg: ScenarioConfig
  tracer: Tracer
  /** resume 时要注入的答案（clarifyAnswer / useDemo）—— 通过 Command resume 传进来 */
  // （实际由 invoke 的 input/Command 携带，见 runScenario）
}

/** 把共享场景的 NodeDeps 组装出来 */
function deps(state: GState, deps: LgDeps, injected: NodeDeps['injected'], node?: string): NodeDeps {
  return {
    cfg: deps.cfg,
    injected,
    report: (d) => deps.tracer.log({ phase: 'output', node, detail: d })
  }
}

/* ============================== 节点函数 ============================== */

function plannerNode(deps_: LgDeps) {
  return (state: GState): Partial<GState> => {
    deps_.tracer.log({ phase: 'enter', node: 'planner' })
    // 先用「无注入」试探：若场景要澄清 → runPlanner 返回 suspend → 调 interrupt()
    // interrupt() 在 resume 重入时把 Command.resume 的值作为返回值交还，届时直接用它当答案。
    const r = runPlanner(deps(state, deps_, {}, 'planner'))
    if (r.suspend) {
      const answer = interrupt<{ question: string }, string>(r.suspend.payload as { question: string })
      deps_.tracer.log({ phase: 'resume', node: 'planner', detail: `answer="${answer}"` })
      return { planner: { text: answer, clarified: true } }
    }
    return { planner: r.output }
  }
}

function matchNode(deps_: LgDeps) {
  return (state: GState): Partial<GState> => {
    deps_.tracer.log({ phase: 'enter', node: 'match' })
    return { match: runMatch(deps(state, deps_, {}, 'match')).output }
  }
}

function fetchNode(deps_: LgDeps) {
  return (state: GState): Partial<GState> => {
    deps_.tracer.log({ phase: 'enter', node: 'fetch' })
    // datasource_down 是「异常型挂起」。LangGraph 的妥协：把「是否走 demo」做成
    // interrupt 的 resume 值（用户选择），让 fetch 节点在 resume 重入时自己产出。
    const r = runFetch(deps(state, deps_, {}, 'fetch'))
    if (r.suspend) {
      const choice = interrupt<{ reason: string }, boolean>(r.suspend as unknown as { reason: string })
      deps_.tracer.log({ phase: 'resume', node: 'fetch', detail: `useDemo=${choice}` })
      return { fetch: { rows: [{ kpi: '¥1,200,000' }], demo: choice } }
    }
    return { fetch: r.output }
  }
}

function coderNode(deps_: LgDeps) {
  // 这里把 graphState 形态凑出来给共享桩读（它只读 planner.output）
  return (state: GState): Partial<GState> => {
    deps_.tracer.log({ phase: 'enter', node: 'coder' })
    const gsLike = { nodes: { planner: { output: state.planner } } } as unknown as Parameters<typeof runCoder>[1]
    return { coder: runCoder(deps(state, deps_, {}, 'coder'), gsLike).output }
  }
}

function checkNode(deps_: LgDeps) {
  return (state: GState): Partial<GState> => {
    deps_.tracer.log({ phase: 'enter', node: 'check' })
    // LangGraph：首个节点读 channel 时 default 尚未应用，是 undefined → 兜底 0
    const attempt = state.checkAttempt ?? 0
    const out = runCheck(deps(state, deps_, {}, 'check'), attempt)
    deps_.tracer.log({ phase: 'output', node: 'check', detail: `issueIds=${JSON.stringify(out.output.issueIds)}` })
    return { check: out.output, checkAttempt: attempt + 1 }
  }
}

function repairNode(deps_: LgDeps) {
  return (state: GState): Partial<GState> => {
    deps_.tracer.log({ phase: 'enter', node: 'repair' })
    // repair 的 attempt = 当前 checkAttempt - 1（首次 check 后进 repair 时 checkAttempt 已 +1）
    const a = (state.checkAttempt ?? 1) - 1
    return { repair: runRepair(deps(state, deps_, {}, 'repair'), a).output }
  }
}

function finishNode(deps_: LgDeps) {
  return (state: GState): Partial<GState> => {
    deps_.tracer.log({ phase: 'enter', node: 'finish' })
    const out = runFinish(deps(state, deps_, {}, 'finish'))
    deps_.tracer.log({ phase: 'commit', detail: `versionId=${out.output.versionId}` })
    return { finish: out.output }
  }
}

/* ============================== 路由 ============================== */
/**
 * 对应 FlowDefinition 的 check→finish(isPassed) / check→repair。
 * guard 逻辑直接读 state.check.issueIds，与原版 guards.isPassed 同语义。
 */
function routeAfterCheck(state: GState): 'finish' | 'repair' {
  const ids = state.check?.issueIds ?? []
  return ids.length === 0 ? 'finish' : 'repair'
}

/* ============================== 装配 ============================== */

export function buildGraph(d: LgDeps) {
  // ⚠️ LangGraph 约束：节点名不能与 state channel 重名（否则报错）。
  // 这里给节点名加 'Node' 后缀。通道名保持业务语义（planner/match/...）。
  // 这正是 LoopEngine 没有的小坑——LoopEngine 的 NodeId 与产出 key 本就分离。
  const N = (n: string) => `${n}Node`
  const builder = new StateGraph(GraphState)
    .addNode(N('planner'), plannerNode(d))
    .addNode(N('match'), matchNode(d))
    .addNode(N('fetch'), fetchNode(d))
    .addNode(N('coder'), coderNode(d))
    .addNode(N('check'), checkNode(d))
    .addNode(N('repair'), repairNode(d))
    .addNode(N('finish'), finishNode(d))
    .addEdge(START, N('planner'))
    .addEdge(N('planner'), N('match'))
    .addEdge(N('match'), N('fetch'))
    .addEdge(N('fetch'), N('coder'))
    .addEdge(N('coder'), N('check'))
    .addConditionalEdges(N('check'), routeAfterCheck, { finish: N('finish'), repair: N('repair') })
    .addEdge(N('repair'), N('check'))
    .addEdge(N('finish'), END)

  // MemorySaver = LangGraph 的「restore」：按 thread_id 保存/恢复 checkpoint。
  // 对应 LoopEngine 的 restore(graphState)。注意：生产应隔离业务表（见设计文档 ADR-4）。
  return builder.compile({ checkpointer: new MemorySaver() })
}
