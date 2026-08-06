/**
 * 基准线 —— 用项目自带的真实 loop-engine 驱动 shared/scenario。
 *
 * 跑完后输出 trace。LangGraph / XState demo 要复现的，就是这份 trace。
 *
 * 这一份直接 import loop-engine/src（零拷贝），是"真品"，不是模仿。
 */
import { createLoop, type LoopEngine, type NodeExecutor, type NodeContext, type NodeResult, type GraphState, type FlowDefinition, type ResumeTable } from '../loop-engine/src'
import {
  type ScenarioConfig, TAG,
  runPlanner, runMatch, runFetch, runCoder, runCheck, runRepair, runFinish,
  Tracer, type NodeDeps
} from './shared/scenario'

interface Ctx {
  cfg: ScenarioConfig
  tracer: Tracer
  injected: NodeDeps['injected']
  /** check 次数（用于选 issueIds，模拟 repair 回环） */
  checkAttempt: number
}

function makeExecutor(nodeId: string, ctx: Ctx): NodeExecutor {
  return {
    async execute(nctx: NodeContext): Promise<NodeResult> {
      ctx.tracer.log({ phase: 'enter', node: nodeId })
      const deps: NodeDeps = {
        cfg: ctx.cfg,
        injected: ctx.injected,
        report: (d) => ctx.tracer.log({ phase: 'output', node: nodeId, detail: d })
      }
      switch (nodeId) {
        case 'planner': {
          const r = runPlanner(deps)
          if (r.suspend) return { kind: 'suspend', reason: r.suspend.reason, payload: r.suspend.payload }
          return { kind: 'done', output: r.output }
        }
        case 'match':
          return { kind: 'done', output: runMatch(deps).output }
        case 'fetch': {
          const r = runFetch(deps)
          if (r.suspend) return { kind: 'suspend', reason: r.suspend.reason }
          return { kind: 'done', output: r.output }
        }
        case 'coder':
          return { kind: 'done', output: runCoder(deps, nctx.graphState).output }
        case 'check': {
          const a = ctx.checkAttempt++
          const out = runCheck(deps, a)
          ctx.tracer.log({ phase: 'output', node: nodeId, detail: `issueIds=${JSON.stringify(out.output.issueIds)}` })
          return { kind: 'done', output: out.output }
        }
        case 'repair': {
          // repair 的 attempt 从 check 次数推（首次 check 后进 repair=attempt0）
          const a = ctx.checkAttempt - 1
          return { kind: 'done', output: runRepair(deps, a).output }
        }
        case 'finish':
          return { kind: 'done', output: runFinish(deps).output }
        default:
          return { kind: 'failed', error: new Error(`unknown node ${nodeId}`) }
      }
    }
  }
}

function buildDefinition(): FlowDefinition {
  return {
    nodes: [
      { id: 'planner', name: '理解需求' },
      { id: 'match', name: '匹配模板' },
      { id: 'fetch', name: '获取数据' },
      { id: 'coder', name: '编写页面' },
      { id: 'check', name: '视觉检查' },
      { id: 'repair', name: '修复问题' },
      { id: 'finish', name: '生成预览' }
    ],
    edges: [
      { from: 'planner', to: 'match' },
      { from: 'match', to: 'fetch' },
      { from: 'fetch', to: 'coder' },
      { from: 'coder', to: 'check' },
      { from: 'check', to: 'finish', guard: 'isPassed' },
      { from: 'check', to: 'repair' },
      { from: 'repair', to: 'check' }
    ],
    guards: {
      isPassed: (gs: GraphState) => {
        const ids = gs.nodes['check']?.output?.issueIds
        return Array.isArray(ids) && ids.length === 0
      }
    }
  }
}

function buildResumeTable(): ResumeTable {
  return {
    resume: {
      [TAG.clarification]: { node: 'planner' },
      [TAG.datasourceDown]: { node: 'fetch' },
      [TAG.llmFailure]: { node: 'current' },
      [TAG.fixOverBudget]: { node: 'repair' },
      [TAG.overtime]: { node: 'current' }
    }
  }
}

export function buildEngine(cfg: ScenarioConfig, tracer: Tracer): LoopEngine {
  const ctx: Ctx = { cfg, tracer, injected: {}, checkAttempt: 0 }
  const executors: Record<string, NodeExecutor> = {}
  for (const n of ['planner', 'match', 'fetch', 'coder', 'check', 'repair', 'finish']) {
    executors[n] = makeExecutor(n, ctx)
  }
  const engine = createLoop({
    definition: buildDefinition(),
    resume: buildResumeTable(),
    executors,
    stepTimeoutMs: cfg.stepTimeoutMs,
    onProgress: (_nodeId, detail) => tracer.log({ phase: 'output', node: _nodeId, detail }),
    onNodeComplete: (nodeId, gs, suspendPayload) => {
      if (suspendPayload) tracer.log({ phase: 'suspend', node: nodeId, payload: suspendPayload })
    },
    onCommit: async (gs) => {
      tracer.log({ phase: 'commit', detail: `versionId=${(gs.nodes['finish']?.output as { versionId?: string } | undefined)?.versionId ?? '?'}` })
    }
  })
  // 把 ctx 挂到 engine 上供 resume 阶段注入用（demo 简化：通过闭包）
  ;(engine as unknown as { __ctx: Ctx }).__ctx = ctx
  return engine
}

/** resume 前注入业务数据（对应 adapter 的 patchNode + 设标志） */
export function injectForResume(engine: LoopEngine, patch: { clarifyAnswer?: string; useDemo?: boolean }): void {
  const ctx = (engine as unknown as { __ctx: Ctx }).__ctx
  if (patch.clarifyAnswer !== undefined) {
    ctx.injected.clarifyAnswer = patch.clarifyAnswer
    engine.patchNode('planner', { output: { text: patch.clarifyAnswer, clarified: true } })
  }
  if (patch.useDemo !== undefined) {
    ctx.injected.useDemo = patch.useDemo
  }
}
