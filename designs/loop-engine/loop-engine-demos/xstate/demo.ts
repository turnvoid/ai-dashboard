/**
 * XState v5 实现 —— 用 xstate@5 复刻 LoopEngine 基准线。
 *
 * 契约映射：
 *
 *   LoopEngine 概念        →   XState 对应
 *   ─────────────────────────────────────────────────────
 *   GraphState              →   machine context（强类型）
 *   FlowDefinition.nodes    →   states（每个节点一个 state）
 *   FlowDefinition.edges    →   state.on: { event: target }
 *   guards                  →   transition.guard（声明式 guard 名）
 *   NodeResult{kind:'suspend'} →  transition 到「等待用户」state，发事件 resume
 *   ResumeTable             →  不需要！停在哪个 state 就在那等，发 RESUME 事件续跑
 *   onCommit                →   finish state 的 entry action
 *   restore(graphState)     →   createActor(machine, { state: persistedSnapshot })
 *   stepTimeoutMs 看门狗     →   fromPromise 的 signal（XState 内建 abort）
 *
 * 关键差异：XState 的「挂起」是状态机显式 state（waiting_clarify / waiting_datasource），
 * 比 interrupt 更直白（没有 GraphInterrupt 魔法），但要手写「等待→恢复」转移。
 */
import { setup, createActor, fromPromise, assign, type ActorRefFrom } from 'xstate'
import {
  type ScenarioConfig, type Tracer, type NodeDeps,
  runPlanner, runMatch, runFetch, runCoder, runCheck, runRepair, runFinish
} from '../shared/scenario'

/* ============================== context（强类型 GraphState） ============================== */
interface Ctx {
  planner?: { text: string; clarified: boolean }
  match?: { templateId: string | null; reason: string }
  fetch?: { rows: Record<string, unknown>[]; demo: boolean }
  coder?: { html: string }
  check?: { issueIds: string[] }
  repair?: { fixedIds: string[]; attempt: number }
  finish?: { versionId: string }
  checkAttempt: number
  /** resume 注入数据（RESUME 事件携带，进入等待 state 前清空对应字段） */
  pendingQuestion?: string
}

/** 事件：驱动节点推进 + resume */
type Ev =
  | { type: 'NEXT' } // 节点完成 → 进下一节点（demo 内部用，简化：每个节点 done 自动转 NEXT）
  | { type: 'RESUME'; clarifyAnswer?: string; useDemo?: boolean } // 用户答题/选 demo 模式

interface Input {
  cfg: ScenarioConfig
  tracer: Tracer
}

export interface XsDeps {
  cfg: ScenarioConfig
  tracer: Tracer
}

/* ============================== fromPromise 节点 actors ============================== */
/**
 * 每个节点 = 一个 fromPromise actor。input 携带 { ctx, deps, injected }。
 * signal 是 XState 内建的 AbortSignal（看门狗用），原样传给共享桩。
 *
 * 注意：fromPromise 是异步 actor，完成时 XState 自动触发 onDone。
 * 节点返回的是「要 assign 进 context 的 output」+ 可选「suspend 信号」。
 */
type NodeOut = { output: Partial<Ctx>; suspend?: { reason: string; question?: string } }

const actors = {
  planner: fromPromise<NodeOut, { ctx: Ctx; deps: XsDeps; injected: NodeDeps['injected'] }>(async ({ input, signal }) => {
    if (signal.aborted) throw new Error('aborted')
    input.deps.tracer.log({ phase: 'enter', node: 'planner' })
    const r = runPlanner({ cfg: input.deps.cfg, injected: input.injected, report: (d) => input.deps.tracer.log({ phase: 'output', node: 'planner', detail: d }) })
    if (r.suspend) return { output: { planner: r.output }, suspend: { reason: r.suspend.reason, question: (r.suspend.payload as { question?: string })?.question } }
    return { output: { planner: r.output } }
  }),
  match: fromPromise<NodeOut, { ctx: Ctx; deps: XsDeps }>(async ({ signal, input }) => {
    if (signal.aborted) throw new Error('aborted')
    input.deps.tracer.log({ phase: 'enter', node: 'match' })
    return { output: { match: runMatch({ cfg: input.deps.cfg, injected: {}, report: (d) => input.deps.tracer.log({ phase: 'output', node: 'match', detail: d }) }).output } }
  }),
  fetch: fromPromise<NodeOut, { ctx: Ctx; deps: XsDeps; injected: NodeDeps['injected'] }>(async ({ signal, input }) => {
    if (signal.aborted) throw new Error('aborted')
    input.deps.tracer.log({ phase: 'enter', node: 'fetch' })
    const r = runFetch({ cfg: input.deps.cfg, injected: input.injected, report: (d) => input.deps.tracer.log({ phase: 'output', node: 'fetch', detail: d }) })
    if (r.suspend) return { output: { fetch: r.output }, suspend: { reason: r.suspend.reason } }
    return { output: { fetch: r.output } }
  }),
  coder: fromPromise<NodeOut, { ctx: Ctx; deps: XsDeps }>(async ({ signal, input }) => {
    if (signal.aborted) throw new Error('aborted')
    input.deps.tracer.log({ phase: 'enter', node: 'coder' })
    const gsLike = { nodes: { planner: { output: input.ctx.planner } } } as unknown as Parameters<typeof runCoder>[1]
    return { output: { coder: runCoder({ cfg: input.deps.cfg, injected: {}, report: (d) => input.deps.tracer.log({ phase: 'output', node: 'coder', detail: d }) }, gsLike).output } }
  }),
  check: fromPromise<NodeOut, { ctx: Ctx; deps: XsDeps }>(async ({ signal, input }) => {
    if (signal.aborted) throw new Error('aborted')
    input.deps.tracer.log({ phase: 'enter', node: 'check' })
    const attempt = input.ctx.checkAttempt
    const out = runCheck({ cfg: input.deps.cfg, injected: {}, report: (d) => input.deps.tracer.log({ phase: 'output', node: 'check', detail: d }) }, attempt)
    input.deps.tracer.log({ phase: 'output', node: 'check', detail: `issueIds=${JSON.stringify(out.output.issueIds)}` })
    return { output: { check: out.output, checkAttempt: attempt + 1 } }
  }),
  repair: fromPromise<NodeOut, { ctx: Ctx; deps: XsDeps }>(async ({ signal, input }) => {
    if (signal.aborted) throw new Error('aborted')
    input.deps.tracer.log({ phase: 'enter', node: 'repair' })
    const a = input.ctx.checkAttempt - 1
    return { output: { repair: runRepair({ cfg: input.deps.cfg, injected: {}, report: (d) => input.deps.tracer.log({ phase: 'output', node: 'repair', detail: d }) }, a).output } }
  }),
  finish: fromPromise<NodeOut, { ctx: Ctx; deps: XsDeps }>(async ({ signal, input }) => {
    if (signal.aborted) throw new Error('aborted')
    input.deps.tracer.log({ phase: 'enter', node: 'finish' })
    const out = runFinish({ cfg: input.deps.cfg, injected: {}, report: (d) => input.deps.tracer.log({ phase: 'output', node: 'finish', detail: d }) })
    input.deps.tracer.log({ phase: 'commit', detail: `versionId=${out.output.versionId}` })
    return { output: { finish: out.output } }
  })
}

/* ============================== setup + machine ============================== */

const machineSetup = setup({
  types: {} as {
    context: Ctx
    events: Ev
    input: Input
  },
  actors,
  guards: {
    /**
     * check 通过判定。
     * ⚠️ XState 关键坑：转换 guard 在同转换的 assign 之前求值，读 context.check 拿到的是
     *    转换前的旧值（undefined）→ 永远判为通过。必须从 event.output（actor 刚返回的值）读。
     *    这是 XState 与 LoopEngine（engine 先 setNodeOutput 再 selectEdge）的语义差异。
     */
    isPassed: ({ event }) => {
      const out = (event as { output?: NodeOut }).output?.output?.check
      return (out?.issueIds?.length ?? 0) === 0
    },
    /** planner actor 是否请求挂起 */
    plannerWantsSuspend: ({ event }) => !!(event as { output?: { suspend?: unknown } }).output?.suspend,
    fetchWantsSuspend: ({ event }) => !!(event as { output?: { suspend?: unknown } }).output?.suspend
  },
  actions: {
    /** onDone: 把 actor output 写进 context（assign 写法在 createMachine 里更直观，这里给复杂场景备用） */
    noop: () => {}
  }
})

export const machine = machineSetup.createMachine({
  id: 'dashboard',
  context: ({ input }) => ({ checkAttempt: 0, planner: undefined, match: undefined, fetch: undefined, coder: undefined, check: undefined, repair: undefined, finish: undefined, pendingQuestion: undefined } as Ctx),
  initial: 'planner',
  states: {
    planner: {
      invoke: {
        src: 'planner',
        input: ({ context, self }) => {
          // 从 actor system 拿 deps（通过 input 注入后存在 context 之外的闭包里——
          // demo 简化：deps 走模块级 ref，见 buildActor）
          return { ctx: context, deps: depsHolder.deps!, injected: { clarifyAnswer: depsHolder.injected?.clarifyAnswer } }
        },
        onDone: [
          {
            guard: 'plannerWantsSuspend',
            actions: assign(({ context, event }) => ({
              planner: (event.output as NodeOut).output.planner ?? context.planner,
              pendingQuestion: '请问你要看哪天的数据？'
            })),
            target: 'waiting_clarify'
          },
          {
            actions: assign(({ event }) => (event.output as NodeOut).output),
            target: 'match'
          }
        ]
      }
    },
    waiting_clarify: {
      // 对应 ResumeTable[clarification]: node=planner。收到 RESUME → 回 planner 重跑（带答案）
      on: {
        RESUME: {
          actions: assign(({ event }) => ({})),
          target: 'planner_resume'
        }
      }
    },
    planner_resume: {
      invoke: {
        src: 'planner',
        input: ({ context }) => ({ ctx: context, deps: depsHolder.deps!, injected: { clarifyAnswer: depsHolder.injected?.clarifyAnswer } }),
        onDone: {
          actions: assign(({ event }) => (event.output as NodeOut).output),
          target: 'match'
        }
      }
    },
    match: {
      invoke: {
        src: 'match',
        input: ({ context }) => ({ ctx: context, deps: depsHolder.deps! }),
        onDone: { actions: assign(({ event }) => (event.output as NodeOut).output), target: 'fetch' }
      }
    },
    fetch: {
      invoke: {
        src: 'fetch',
        input: ({ context }) => ({ ctx: context, deps: depsHolder.deps!, injected: { useDemo: depsHolder.injected?.useDemo } }),
        onDone: [
          {
            guard: 'fetchWantsSuspend',
            actions: assign(({ context, event }) => ({ fetch: (event.output as NodeOut).output.fetch ?? context.fetch })),
            target: 'waiting_datasource'
          },
          {
            actions: assign(({ event }) => (event.output as NodeOut).output),
            target: 'coder'
          }
        ]
      }
    },
    waiting_datasource: {
      // 对应 ResumeTable[datasource_down]: node=fetch。RESUME.useDemo → 回 fetch（带 demo 标志）
      on: { RESUME: 'fetch_resume' }
    },
    fetch_resume: {
      invoke: {
        src: 'fetch',
        input: ({ context }) => ({ ctx: context, deps: depsHolder.deps!, injected: { useDemo: depsHolder.injected?.useDemo } }),
        onDone: { actions: assign(({ event }) => (event.output as NodeOut).output), target: 'coder' }
      }
    },
    coder: {
      invoke: {
        src: 'coder',
        input: ({ context }) => ({ ctx: context, deps: depsHolder.deps! }),
        onDone: { actions: assign(({ event }) => (event.output as NodeOut).output), target: 'check' }
      }
    },
    check: {
      invoke: {
        src: 'check',
        input: ({ context }) => ({ ctx: context, deps: depsHolder.deps! }),
        onDone: [
          { guard: 'isPassed', actions: assign(({ event }) => (event.output as NodeOut).output), target: 'finish' },
          { actions: assign(({ event }) => (event.output as NodeOut).output), target: 'repair' }
        ]
      }
    },
    repair: {
      invoke: {
        src: 'repair',
        input: ({ context }) => ({ ctx: context, deps: depsHolder.deps! }),
        onDone: { actions: assign(({ event }) => (event.output as NodeOut).output), target: 'check' }
      }
    },
    finish: {
      invoke: {
        src: 'finish',
        input: ({ context }) => ({ ctx: context, deps: depsHolder.deps! }),
        onDone: { actions: assign(({ event }) => (event.output as NodeOut).output), target: 'done' }
      }
    },
    done: { type: 'final' }
  }
})

export type DashboardActor = ActorRefFrom<typeof machine>

/* ============================== 模块级 deps holder（简化 input 注入） ============================== */
/**
 * XState 的 input 是创建时的快照，resume 阶段要改 injected 不方便走 input。
 * demo 用模块级 holder 存 deps + injected，actor input 函数从这里读。
 * （生产代码应通过 actor system 的「键值存储」或 context 字段传递，避免全局可变。）
 */
const depsHolder: { deps?: XsDeps; injected?: { clarifyAnswer?: string; useDemo?: boolean } } = {}

export function buildActor(d: XsDeps): DashboardActor {
  depsHolder.deps = d
  depsHolder.injected = {}
  const actor = createActor(machine, { input: { cfg: d.cfg, tracer: d.tracer } })
  return actor
}

/** resume 前注入（对应 adapter 的 patchNode + 设标志） */
export function injectForResume(_actor: DashboardActor, patch: { clarifyAnswer?: string; useDemo?: boolean }): void {
  depsHolder.injected = { ...depsHolder.injected, ...patch }
}
