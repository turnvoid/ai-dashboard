/**
 * usage.negtest.ts —— 反例测试（实测修正版）。
 *
 * 上一版我误判了两条，这次用 infer-probe 实测修正：
 *   - input 字段访问：编译期**能挡**（zod object 推导精确）✅
 *   - output 多余字段：编译期**挡不住**（TS excess check 对函数 return 推断不触发）❌→ 运行时 parse 补 ✅
 *
 * 验证：npx tsc --noEmit -p tsconfig.json 应 exit 0（所有 @ts-expect-error 都命中）
 */
import { z } from 'zod'
import { defineNode, defineFlow, validateNodeOutput, type AnyNodeDefinition, type NodeContext } from './contract'

/* ===== 反例 1：output 多余字段 —— 编译期挡不住，运行时 parse 挡 ✅ ===== */
const badNode1 = defineNode({
  id: 'bad1',
  name: '反例1',
  // 用 .strict() 让 zod 对多余字段抛错（默认只 strip 不抛）
  outputSchema: z.object({ text: z.string() }).strict(),
  async execute() {
    // 编译期：不报（TS excess check 对 return 推断不触发）。
    // 运行期：validateNodeOutput 调用 outputSchema.parse 会抛「unknown_key wrongField」。
    return { kind: 'done', output: { text: 'ok', wrongField: 123 } }
  }
})

// 运行时校验验证（应在 strict schema 下抛错）
try {
  validateNodeOutput(badNode1, { text: 'ok', wrongField: 123 })
  console.log('❌ 反例1 运行时：strict schema 未抛多余字段')
} catch {
  console.log('✅ 反例1 运行时：strict schema 拦住多余字段 wrongField')
}

/* ===== 反例 2：output 字段类型不对 —— 编译期挡 ✅ ===== */
const badNode2 = defineNode({
  id: 'bad2',
  name: '反例2',
  outputSchema: z.object({ count: z.number() }),
  // @ts-expect-error —— count 应是 number，给了 string，tsc 报错（错误落在 execute 签名）
  async execute() {
    return { kind: 'done', output: { count: 'oops' } }
  }
})

/* ===== 反例 3：input 访问不存在字段 —— 编译期挡 ✅（上一轮误判，实测修正） ===== */
const badNode3 = defineNode({
  id: 'bad3',
  name: '反例3',
  inputSchema: z.object({ pendingText: z.string() }),
  outputSchema: z.object({ ok: z.boolean() }),
  async execute(_ctx, _deps, input) {
    // @ts-expect-error —— input 类型是精确的 {pendingText?:string}，wrongInput 不存在
    const x = input.wrongInput
    return { kind: 'done', output: { ok: true } }
    void x
  }
})

/* ===== 反例 4：resume 类型用错 —— 编译期挡 ✅ ===== */
const badNode4 = defineNode({
  id: 'bad4',
  name: '反例4',
  outputSchema: z.object({ ok: z.boolean() }),
  suspends: ['need_input'] as const,
  resumeType: true as boolean,
  async execute(_ctx, _deps, _input, resume) {
    if (resume !== undefined) {
      // @ts-expect-error —— resume 是 boolean，不能调 toUpperCase
      resume.toUpperCase()
    }
    return { kind: 'done', output: { ok: true } }
  }
})

/* ===== 反例 5：suspend reason 写错 tag —— 编译期挡不住 ❌，运行时挡 ✅ ===== */
// 诚实修正：NodeResult 的 reason 收窄成 TSuspend 字面量（类型层已改），但 TS 对函数
// return 字面量的推断不触发字面量检查（与 output 多余字段同根因），所以编译期仍不挡。
// defineNode 自动包装 execute，运行时校验 reason ∈ suspends，抛错信息精确可定位。
const badNode5 = defineNode({
  id: 'bad5',
  name: '反例5',
  outputSchema: z.object({ ok: z.boolean() }),
  suspends: ['clarification', 'datasource_down'] as const,
  async execute() {
    // 编译期：不报（return 推断宽松）。运行时：包装层校验 reason ∈ suspends，抛错。
    return { kind: 'suspend', reason: 'typo_reason' as const, payload: {} }
  }
})

// 运行时校验验证：调用 node.execute 应抛错（reason 不在 suspends）
async function runReasonCheck(label: string, node: AnyNodeDefinition, match: RegExp): Promise<void> {
  try {
    const ctx: NodeContext = { graphOutputs: {}, report: () => {}, signal: new AbortController().signal }
    await node.execute(ctx, {}, undefined, undefined)
    console.log(`❌ ${label} 运行时：未拦住`)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.log(match.test(msg) ? `✅ ${label} 运行时：拦住（${msg.split('。')[0]}）` : `❌ ${label} 运行时：抛了但信息不符：${msg}`)
  }
}

/* ===== 反例 5b：未声明 suspends 的节点试图 suspend —— 运行时挡 ✅ ===== */
const badNode5b = defineNode({
  id: 'bad5b',
  name: '反例5b',
  outputSchema: z.object({ ok: z.boolean() }),
  // 没有 suspends → suspends=[]，任何 suspend 都会运行时报错
  async execute() {
    return { kind: 'suspend', reason: 'anything' as const, payload: {} }
  }
})

/* ===== 反例 5c：artifact 字段名拼错 —— 编译期挡 ✅（注意：不能加 as const） ===== */
// TArtifactKeys 约束为 Extract<keyof output, string>：拼错字段名 tsc 直接挡。
// ⚠️ 注意：加 as const 会变 readonly 元组，TS 推导时用默认值 never 兜底反而"通过"。
//    所以 artifacts 字段不用 as const（与 suspends 不同——suspends 用 as const 推导字面量联合）。
const badNode5c = defineNode({
  id: 'bad5c',
  name: '反例5c',
  outputSchema: z.object({ html: z.string(), summary: z.string() }),
  // @ts-expect-error —— 'htm' 不在 outputSchema 字段里（不带 as const 才挡得住）
  artifacts: ['htm'],
  async execute() { return { kind: 'done' as const, output: { html: '', summary: '' } } }
})
void badNode5c

// 把运行时验证集中到 main，确保顺序输出 + 进程不提前退出
async function main(): Promise<void> {
  await runReasonCheck('反例5', badNode5, /suspend reason/)
  await runReasonCheck('反例5b', badNode5b, /suspends=\[\]/)
}
void main()

/* ===== 反例 6：defineFlow edge 引用不存在的节点 id —— 编译期挡 ✅ ===== */
const nodeA = defineNode({
  id: 'a', name: 'A', outputSchema: z.object({ ok: z.boolean() }),
  async execute() { return { kind: 'done', output: { ok: true } } }
})
const nodeB = defineNode({
  id: 'b', name: 'B', outputSchema: z.object({ ok: z.boolean() }),
  async execute() { return { kind: 'done', output: { ok: true } } }
})

// 包进函数：模块加载时不执行（避免反例6的 defineFlow 运行时抛错中断整个文件）。
// 编译期校验由 @ts-expect-error 捕获；运行时校验见 validate.runtime-test.ts。
function makeBadFlow() {
  defineFlow({
    nodes: [nodeA, nodeB],
    edges: [
      { from: 'a', to: 'b' },
      // @ts-expect-error —— 'ghost' 不在 nodes id 联合 {'a'|'b'} 里
      { from: 'a', to: 'ghost' }
    ]
  })
}
void makeBadFlow

/* ===== 反例 7：guard 引用未定义名 —— 编译期挡不住 ❌（运行时 validateFlow 挡） ===== */
function makeBadFlow2() {
  defineFlow({
    nodes: [nodeA, nodeB],
    edges: [{ from: 'a', to: 'b', guard: 'isPassed' }]
  })
}
void makeBadFlow2

export { badNode1, badNode2, badNode3, badNode4, badNode5, badNode5b, makeBadFlow, makeBadFlow2 }
