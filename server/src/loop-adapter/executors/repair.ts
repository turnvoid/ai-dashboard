/**
 * RepairExecutor -- 修复问题节点执行器。
 *
 * 对应原 orchestrator 的 callCoderRepair 修复循环（checkRepairAndFinish 修复段）。
 *   1. 从 graphState 读：coder.refs.html（当前 HTML）、check.output.issueIds（问题列表）、
 *      repair 自身 output.attempt（已尝试次数，首次为 undefined=0）
 *   2. currentAttempt = (previousAttempt ?? 0) + 1
 *   3. 调 llm.chatStream('coder', ...) 用 coder.system + coder.repair.user 修复
 *   4. extractHtml 提取修复后 HTML，validateHtml 复检
 *   5. 复检通过（problems.length===0）-> done {attempt, fixed:true}, refs:{html}}
 *   6. 复检仍有问题且 attempt >= 2 -> suspend 'fix_over_budget'（自动预算用完，等用户选）
 *   7. 复检仍有问题但 attempt < 2 -> done {attempt, fixed:false, remainingIssues}, refs:{html}}
 *
 * repair done 后引擎选边回到 check（edges: repair->check），check 重新校验。
 * 若 check.issueIds 仍非空，又回到 repair，attempt 累加；attempt>=2 时 suspend。
 */
import type { NodeExecutor, NodeContext, NodeResult } from '../../../../loop-engine/src'
import type { LlmAdapter } from '../executor-types'
import { validateHtml } from '../shared-utils'
import { buildMemoryBlock } from '../memory-block'
import { prompt } from '../../prompts'
import { CREATE_NODES, EDIT_NODES, SUSPEND_TAGS } from '../flow-definition'

/** Coder 单次生成的最大 token 数（与 orchestrator 一致） */
const CODER_MAX_TOKENS = Number(process.env.CODER_MAX_TOKENS) || 32_000

/** 自动修复预算上限（达到即 suspend 等用户选择） */
const REPAIR_BUDGET = 2

export class RepairExecutor implements NodeExecutor {
  constructor(private readonly llm: LlmAdapter) {}

  async execute(ctx: NodeContext): Promise<NodeResult> {
    const gs = ctx.graphState

    // 1. 读上游产出
    const checkNode = gs.nodes[CREATE_NODES.check] ?? gs.nodes[EDIT_NODES.editCheck]
    const issues = Array.isArray(checkNode?.output?.issueIds)
      ? (checkNode!.output!.issueIds as string[])
      : []

    // 没有问题就不该进 repair（guard isPassed 已拦），防御性直接通过
    if (issues.length === 0) {
      return { kind: 'done', output: { attempt: 0, fixed: true } }
    }

    // 当前 HTML：优先 repair/editRepair（上一轮修复后的），其次 coder/editCoder（首次生成的）
    const html =
      gs.nodes[CREATE_NODES.repair]?.refs?.html ??
      gs.nodes[EDIT_NODES.editRepair]?.refs?.html ??
      gs.nodes[CREATE_NODES.coder]?.refs?.html ??
      gs.nodes[EDIT_NODES.editCoder]?.refs?.html ??
      ''

    // 已尝试次数：repair 自身 output.attempt，首次为 undefined=0
    const previousAttemptRaw = gs.nodes[CREATE_NODES.repair]?.output?.attempt
    const previousAttempt =
      typeof previousAttemptRaw === 'number' && Number.isFinite(previousAttemptRaw)
        ? previousAttemptRaw
        : 0
    const currentAttempt = previousAttempt + 1

    // dataBlock 从 fetch 节点 refs 读（有数据源流程才有；无则空串）
    const dataBlock =
      (gs.nodes[CREATE_NODES.fetch]?.refs?.dataBlock as string | undefined) ?? ''

    // 流程记忆回灌（数据用途映射 + 模板匹配理由 + 需求理解，修复时也要遵守）
    const memoryBlock = buildMemoryBlock(gs)

    // 2. 调 Coder 修复
    ctx.report(`正在修复问题（第 ${currentAttempt} 次）`)
    const repairedHtml = await this.callCoderRepair(html, issues, dataBlock, memoryBlock, ctx)

    // 3. 复检修复后的 HTML（结构化审查结论无法程序复核，硬校验通过即视为修好）
    const remainingProblems = validateHtml(repairedHtml)

    // 4. 复检通过
    if (remainingProblems.length === 0) {
      ctx.report('修好了，复查通过')
      return {
        kind: 'done',
        output: { attempt: currentAttempt, fixed: true },
        refs: { html: repairedHtml }
      }
    }

    // 5. 复检仍有问题：达到预算上限 -> suspend 等用户选
    if (currentAttempt >= REPAIR_BUDGET) {
      ctx.report('自动修复没有成功，等你决定')
      return { kind: 'suspend', reason: SUSPEND_TAGS.fixOverBudget }
    }

    // 6. 复检仍有问题但未达上限 -> done，引擎选边回 check 重新校验
    ctx.report(`还剩 ${remainingProblems.length} 个问题没修好`)
    return {
      kind: 'done',
      output: {
        attempt: currentAttempt,
        fixed: false,
        remainingIssues: remainingProblems
      },
      refs: { html: repairedHtml }
    }
  }

  /** 调 Coder 修复 HTML（coder 角色） */
  private async callCoderRepair(
    html: string,
    issues: string[],
    dataBlock: string,
    memoryBlock: string,
    ctx: NodeContext
  ): Promise<string> {
    const problems = issues.map((p) => `- ${p}`).join('\n')
    // 记忆块拼在数据块前（数据纪律提示以 dataBlock 收尾，保持 prompt 结构与 orchestrator 一致）
    const dataPart = memoryBlock ? `${memoryBlock}\n\n${dataBlock}` : dataBlock

    const reply = await this.llm.chatStream(
      'coder',
      [
        { role: 'system', content: prompt('coder.system') },
        {
          role: 'user',
          content: prompt('coder.repair.user', { problems, html, dataBlock: dataPart })
        }
      ],
      (_chars, _partial) => ctx.report('正在修复问题'),
      { maxTokens: CODER_MAX_TOKENS, signal: ctx.signal }
    )
    return this.llm.extractHtml(reply)
  }
}
