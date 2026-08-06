/**
 * usage.artifact.ts —— 产物与记忆分离铁律的实测验证。
 *
 * 用一个真实的产物节点（coder 产 HTML）演示：
 *   1. 节点 execute 返回 output.html = 数万字全文
 *   2. serializeOutput 把 html 全文写文件系统，channel 里降级成路径引用 'index.html'
 *   3. channel 可安全序列化（不含全文，防 checkpoint 爆炸）
 *   4. deserializeChannel 读文件回填全文，下游节点无感知拿到 live 形态
 *
 * 这是对「数据即状态铁律」的代码级证明：契约层能区分 metadata（进 channel）和
 * artifact（走 FS），且 serialize/deserialize 的类型签名保证字段集一致。
 */
import { z } from 'zod'
import { defineNode, serializeOutput, deserializeChannel, type ArtifactWriter, type ArtifactReader } from './contract'

// coder 节点：产出 HTML 全文（artifact）+ 摘要（metadata）
const coder = defineNode({
  id: 'coder',
  name: '编写页面',
  outputSchema: z.object({
    html: z.string(),        // artifact：数万字全文，走文件系统
    summary: z.string(),     // metadata：轻量摘要，进 channel
    mode: z.string()         // metadata
  }),
  // ★ 声明 html 是 artifact 字段：全文不进 channel，只存路径引用（不加 as const，见 negtest 反例5c）
  artifacts: ['html'],
  async execute() {
    // execute 返回全文（与 demo 一致，执行器读 live refs 全文）
    const html = '<html><body>' + '大屏内容'.repeat(5000) + '</body></html>'  // ~数万字
    return {
      kind: 'done',
      output: { html, summary: '销售大屏，含 KPI/图表', mode: 'create' }
    }
  }
})

// 模拟文件系统（demo 里是真实磁盘，这里用 Map 验证逻辑）
const fs = new Map<string, string>()

const writer: ArtifactWriter = async (nodeId, key, content) => {
  // 写文件系统，返回路径引用（与 §6.3 布局一致：artifacts/<accountId>/.../<file>）
  const ref = key === 'html' ? 'index.html' : `${key}.txt`
  fs.set(`${nodeId}/${ref}`, content)
  return ref
}

const reader: ArtifactReader = async (nodeId, key, ref) => {
  return fs.get(`${nodeId}/${ref}`) ?? null
}

async function main(): Promise<void> {
  // ① 节点执行，返回全文 output
  const result = await coder.execute(
    { graphOutputs: {}, report: () => {}, signal: new AbortController().signal },
    {}, undefined, undefined
  )
  if (result.kind !== 'done') throw new Error('expected done')
  const output = result.output as { html: string; summary: string; mode: string }
  console.log(`① execute 返回 html 全文：${output.html.length} 字`)

  // ② serialize：html 全文写文件系统，channel 降级成路径引用
  const channel = await serializeOutput(coder, output as Record<string, unknown>, writer)
  const htmlInChannel = channel.html as string
  console.log(`② serialize 后 channel.html：${JSON.stringify(htmlInChannel)}（应是路径引用，不是全文）`)
  console.log(`   channel.summary 仍是全文：${JSON.stringify(channel.summary)}`)
  console.log(`   channel 可序列化体积：${JSON.stringify(channel).length} 字（html 全文已外存）`)

  // 验证：channel.html 不含大屏内容（是引用不是全文）
  const isRef = htmlInChannel === 'index.html'
  console.log(`   ${isRef ? '✅' : '❌'} html 已降级为路径引用（铁律①成立）`)

  // 验证：全文已在文件系统
  const fsContent = fs.get('coder/index.html')
  console.log(`   ${fsContent === output.html ? '✅' : '❌'} 全文已落盘（FS 有完整内容）`)

  // ③ deserialize：从路径引用回填全文，下游无感知
  const live = await deserializeChannel(coder, channel, reader)
  const htmlRestored = live.html as string
  console.log(`③ deserialize 后 live.html：${htmlRestored.length} 字（回填了全文）`)
  console.log(`   ${htmlRestored === output.html ? '✅' : '❌'} 回填全文与原始一致（restore 无损）`)
}

main().catch((e) => { console.error(e); process.exit(1) })
