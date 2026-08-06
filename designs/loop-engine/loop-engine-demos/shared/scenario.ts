/**
 * 共享场景 —— 三个 demo（LoopEngine 原版 / LangGraph / XState）跑同一份业务逻辑。
 *
 * 这是 demo 的"业务侧"，三个引擎都要驱动它。它复刻 loop-adapter 的 create 流程
 * （7 节点：planner → match → fetch → coder → check → [repair → check]* → finish），
 * 但把 LLM/MCP/存储换成确定性桩，使三条路径的输出可逐字比对。
 *
 * 设计要点（与原版 LoopEngine 契约对齐）：
 *  - 节点只产出 output（record<string,unknown>），不参与路由。路由由 guard 判断。
 *  - 挂起用业务 Tag（'clarification' 等），不抛异常。
 *  - 看门狗：节点执行超时即 abort（这里用毫秒级桩，立刻触发）。
 *  - onCommit：流程完成时把 GraphState 快照冻结成"版本记忆"。
 */
import type { GraphState } from '../../loop-engine/src'

/** 场景参数：决定每个节点桩的行为，复刻真实大屏生成的三种走向 */
export interface ScenarioConfig {
  /** planner 是否需要向用户澄清（触发 clarification 挂起） */
  needClarify?: boolean
  /** 用户澄清答案（resume 后注入 planner.output） */
  clarifyAnswer?: string
  /** check 第一次是否发现问题（触发 repair 回环） */
  firstCheckHasIssue?: boolean
  /** 数据源是否不可用（触发 datasource_down 挂起） */
  datasourceDown?: boolean
  /** resume 后是否强制走 demo 模式（datasource_down 恢复后用 demo 数据） */
  resumeWithDemo?: boolean
  /** 模拟单节点超时上限（毫秒）；watchdog 桩用，超过即 abort。默认很大=不触发 */
  stepTimeoutMs?: number
}

/** 业务挂起标记（与 loop-adapter/SUSPEND_TAGS 同值） */
export const TAG = {
  clarification: 'clarification',
  datasourceDown: 'datasource_down',
  llmFailure: 'llm_failure',
  fixOverBudget: 'fix_over_budget',
  overtime: 'overtime'
} as const

/** 各节点产出（业务语义，引擎不解释）。这里给出 demo 用的字段约定。 */
export type PlannerOutput = { text: string; clarified: boolean }
export type MatchOutput = { templateId: string | null; reason: string }
export type FetchOutput = { rows: Record<string, unknown>[]; demo: boolean }
export type CoderOutput = { html: string }
export type CheckOutput = { issueIds: string[] }
export type RepairOutput = { fixedIds: string[]; attempt: number }
export type FinishOutput = { versionId: string }

/** 每个节点读到的上下文：上游 output + 当前配置 + 注入答案 */
export interface NodeDeps {
  cfg: ScenarioConfig
  /** resume 前业务注入的数据（如澄清答案、demo 模式标志） */
  injected: { clarifyAnswer?: string; useDemo?: boolean }
  /** 进度上报（对应原版 NodeContext.report） */
  report: (detail: string) => void
}

/* ============================== 节点桩（确定性） ============================== */

export function runPlanner(d: NodeDeps): { output: PlannerOutput; suspend?: { reason: string; payload?: Record<string, unknown> } } {
  d.report('正在理解需求…')
  if (d.cfg.needClarify && !d.injected.clarifyAnswer) {
    return { output: { text: '', clarified: false }, suspend: { reason: TAG.clarification, payload: { question: '请问你要看哪天的数据？' } } }
  }
  const text = d.injected.clarifyAnswer ?? '生成一个销售大屏'
  return { output: { text, clarified: true } }
}

export function runMatch(d: NodeDeps): { output: MatchOutput; suspend?: { reason: string } } {
  d.report('匹配模板…')
  // demo 固定匹配成功，不触发 template_confirm
  return { output: { templateId: 'tpl_sales', reason: '关键词命中「销售」' } }
}

export function runFetch(d: NodeDeps): { output: FetchOutput; suspend?: { reason: string } } {
  d.report('获取数据…')
  if (d.cfg.datasourceDown && !d.injected.useDemo) {
    return { output: { rows: [], demo: false }, suspend: { reason: TAG.datasourceDown } }
  }
  const demo = !!(d.cfg.datasourceDown && d.injected.useDemo)
  return { output: { rows: [{ kpi: '¥1,200,000' }], demo } }
}

export function runCoder(d: NodeDeps, gs: GraphState): { output: CoderOutput } {
  d.report('编写页面…')
  const plannerText = (gs.nodes['planner']?.output as PlannerOutput | undefined)?.text ?? ''
  return { output: { html: `<html>${plannerText}</html>` } }
}

export function runCheck(d: NodeDeps, attempt: number): { output: CheckOutput } {
  d.report(`第 ${attempt + 1} 次视觉检查…`)
  // 第一次有 issue → 进 repair；repair 后再 check 通过
  if (d.cfg.firstCheckHasIssue && attempt === 0) {
    return { output: { issueIds: ['ISSUE_LAYOUT'] } }
  }
  return { output: { issueIds: [] } }
}

export function runRepair(d: NodeDeps, attempt: number): { output: RepairOutput } {
  d.report(`修复问题（第 ${attempt + 1} 次）…`)
  return { output: { fixedIds: ['ISSUE_LAYOUT'], attempt: attempt + 1 } }
}

export function runFinish(d: NodeDeps): { output: FinishOutput } {
  d.report('生成预览…')
  return { output: { versionId: 'v_demo_001' } }
}

/* ============================== 通用 trace 工具 ============================== */

export interface TraceLine {
  phase: 'enter' | 'output' | 'suspend' | 'commit' | 'resume' | 'meta'
  node?: string
  detail?: string
  payload?: unknown
}

export class Tracer {
  lines: TraceLine[] = []
  log(l: TraceLine): void {
    this.lines.push(l)
  }
  toString(): string {
    return this.lines.map((l) => formatLine(l)).join('\n')
  }
}

function formatLine(l: TraceLine): string {
  const tag = l.phase === 'meta' ? 'META' : l.phase.toUpperCase()
  const node = l.node ? `[${l.node}]` : ''
  const detail = l.detail ? ` ${l.detail}` : ''
  const payload = l.payload !== undefined ? ` payload=${JSON.stringify(l.payload)}` : ''
  return `${tag.padEnd(8)} ${node}${detail}${payload}`
}
