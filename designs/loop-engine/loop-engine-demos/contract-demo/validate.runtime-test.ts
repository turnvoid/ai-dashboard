/**
 * validate.runtime-test.ts —— 运行时装配校验测试。
 *
 * 类型层挡不了的（guard 名缺失、重复 id），defineFlow 的 validateFlow 在运行时兜底。
 * 这个文件故意触发这些错误，验证抛错信息准确。
 *
 * 跑：npx tsx contract-demo/validate.runtime-test.ts
 * 期望：每条都打印 ✅ + 错误信息
 */
import { z } from 'zod'
import { defineNode, defineFlow } from './contract'

function expectThrows(label: string, fn: () => void, match: RegExp): void {
  try {
    fn()
    console.log(`❌ ${label}：未抛错（应抛）`)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (match.test(msg)) console.log(`✅ ${label}：${msg}`)
    else console.log(`❌ ${label}：抛错了但信息不符：${msg}`)
  }
}

const a = defineNode({
  id: 'a', name: 'A', outputSchema: z.object({ ok: z.boolean() }),
  async execute() { return { kind: 'done' as const, output: { ok: true } } }
})
const b = defineNode({
  id: 'b', name: 'B', outputSchema: z.object({ ok: z.boolean() }),
  async execute() { return { kind: 'done' as const, output: { ok: true } } }
})
// 重复 id 的节点（类型层 TNodes 只看联合，挡不住重复）
const aDup = defineNode({
  id: 'a', name: 'A2', outputSchema: z.object({ ok: z.boolean() }),
  async execute() { return { kind: 'done' as const, output: { ok: true } } }
})

// ① 重复 id → 运行时校验
expectThrows('重复 id', () => {
  defineFlow({
    nodes: [a, b, aDup],
    edges: [{ from: 'a', to: 'b' }]
  })
}, /id 重复/)

// ② guard 名缺失 → 运行时校验
expectThrows('guard 名缺失', () => {
  defineFlow({
    nodes: [a, b],
    edges: [{ from: 'a', to: 'b', guard: 'isPassed' }]
    // guards 没定义
  })
}, /未定义的 guard/)

// ③ edge from 不在 nodes（类型层挡了 string，但构造时绕过类型用 any 演示运行时兜底）
expectThrows('edge from 不存在（运行时兜底）', () => {
  defineFlow({
    nodes: [a, b],
    edges: [{ from: 'ghost' as 'a', to: 'b' }]  // 强制绕过类型
  })
}, /edge from "ghost"/)

console.log('\n运行时校验测试完成。')
