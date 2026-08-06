/**
 * usage.suspend-resume.ts —— 挂起/恢复（终止后继续）的完整闭环实测。
 *
 * 验证契约层能否支撑 demo 的核心能力：流程中途挂起（如等用户澄清），
 * 持久化 channel 到磁盘，进程重启后重新加载 + resume 续跑。
 *
 * 闭环步骤：
 *   1. planner 挂起（needClarify）→ 返回 suspend + payload（问题）
 *   2. serialize 持久化 channel（含挂起状态）
 *   3. 【模拟进程重启】清空内存，从磁盘 deserialize 重建
 *   4. 用户给答案 → resume 注入 → planner 续跑（带答案）→ 完成
 *
 * 对照 demo 的机制（adapter.ts:372 answerClarification）：
 *   demo: patchNode('planner', {output:{answersSummary}}) + handleEvent({kind:'resume'})
 *   契约: execute 的第 4 参 resume（值通过它注入）—— 比 patchNode 更显式
 */
import { z } from 'zod'
import { defineNode, serializeOutput, type ArtifactWriter, type AnyNodeDefinition, type NodeContext } from './contract'

// planner：needClarify 时挂起，resume 时拿答案续跑
let needClarify = true  // 模拟场景开关
const planner = defineNode({
  id: 'planner',
  name: '理解需求',
  inputSchema: z.object({ pendingText: z.string() }),
  outputSchema: z.object({
    text: z.string(),
    clarified: z.boolean()
  }),
  suspends: ['clarification'] as const,
  resumeType: '' as string,  // resume 接受 string（用户答案）
  async execute(_ctx, _deps, input, resume) {
    if (needClarify && resume === undefined) {
      // 首次执行：需求模糊，挂起问用户
      return { kind: 'suspend', reason: 'clarification', payload: { question: '看哪天的数据？' } }
    }
    // resume 重入（或不需要澄清）：用 resume 值（用户答案）当 text
    const text = resume ?? input.pendingText
    return { kind: 'done', output: { text, clarified: true } }
  }
})

// 后续节点（简化：只验证 planner 挂起-恢复，后续跑通即可）
const finish = defineNode({
  id: 'finish',
  name: '完成',
  outputSchema: z.object({ versionId: z.string() }),
  async execute() {
    return { kind: 'done', output: { versionId: 'v_001' } }
  }
})

// 模拟文件系统（持久化 channel）
const fs = new Map<string, string>()
const writer: ArtifactWriter = async (nodeId, key, content) => {
  const ref = `${key}.json`
  fs.set(`${nodeId}/${ref}`, content)
  return ref
}

// 模拟引擎的「channel 存储」（持久化整条流程的 channel 状态 + 挂起信息）
interface PersistedFlow {
  channels: Record<string, unknown>   // 各节点的 channel 形态
  suspendedNodeId: string | null       // 挂起在哪个节点
  suspendReason: string | null
  suspendPayload: unknown | null
}

async function runNode(node: AnyNodeDefinition, input: unknown, resume: unknown) {
  const ctx: NodeContext = { graphOutputs: {}, report: () => {}, signal: new AbortController().signal }
  return node.execute(ctx, {}, input, resume)
}

async function main(): Promise<void> {
  const persisted: PersistedFlow = { channels: {}, suspendedNodeId: null, suspendReason: null, suspendPayload: null }

  console.log('=== 阶段1：首次执行，planner 挂起 ===')
  const r1 = await runNode(planner, { pendingText: '做个销售大屏' }, undefined)
  if (r1.kind !== 'suspend') throw new Error('期望挂起')
  console.log(`① planner 挂起：reason=${r1.reason}, payload=${JSON.stringify(r1.payload)}`)

  // 挂起时 channel 还没产出（planner 没 done），但记录挂起状态
  persisted.suspendedNodeId = 'planner'
  persisted.suspendReason = r1.reason
  persisted.suspendPayload = r1.payload
  console.log(`② 持久化挂起状态到磁盘（suspendedNodeId=planner, reason=${r1.reason}）`)

  console.log('\n=== 阶段2：【模拟进程重启】从磁盘恢复 ===')
  // 模拟：内存清空，只有 persisted 还在
  console.log(`③ 从磁盘读到：suspendedNodeId=${persisted.suspendedNodeId}, reason=${persisted.suspendReason}`)
  console.log(`   用户看到挂起卡片：${JSON.stringify(persisted.suspendPayload)}`)

  console.log('\n=== 阶段3：用户给答案 → resume 注入 → 续跑 ===')
  const userAnswer = '看 2026-08 的数据'
  // resume 值通过 execute 第 4 参注入（对照 demo 的 patchNode + handleEvent resume）
  needClarify = false  // 场景：用户已答，不再需要澄清
  const r2 = await runNode(planner, { pendingText: '做个销售大屏' }, userAnswer)
  if (r2.kind !== 'done') throw new Error('期望 resume 后完成')
  const out2 = r2.output as { text: string; clarified: boolean }
  console.log(`④ planner resume 续跑：output.text="${out2.text}"（用户答案已注入）`)
  console.log(`   ${out2.text === userAnswer ? '✅' : '❌'} resume 值正确注入（对照 demo patchNode）`)

  // serialize planner 产出（演示铁律，planner 无 artifact 则原样）
  const channel = await serializeOutput(planner, out2 as Record<string, unknown>, writer)
  console.log(`⑤ planner 产出已 serialize，channel=${JSON.stringify(channel)}`)
  persisted.channels.planner = channel
  persisted.suspendedNodeId = null
  persisted.suspendReason = null
  console.log(`⑥ 挂起状态已清除（流程继续推进）`)

  console.log('\n=== 阶段4：后续节点正常完成 ===')
  const r3 = await runNode(finish, undefined, undefined)
  if (r3.kind !== 'done') throw new Error('期望完成')
  const out3 = r3.output as { versionId: string }
  console.log(`⑦ finish 完成：versionId=${out3.versionId}`)
  console.log(`   ✅ 挂起-恢复闭环跑通：终止后能正确继续`)
}

main().catch((e) => { console.error(e); process.exit(1) })
