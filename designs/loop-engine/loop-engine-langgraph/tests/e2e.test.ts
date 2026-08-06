/**
 * e2e.test.ts —— 端到端验证：用 defineNode/defineFlow 定义 7 节点流程，
 * compileFlow 装配成 LangGraph 图，runFlow 驱动，覆盖：
 *   ① happy path（直通）
 *   ② 修复回环（check→repair→check）
 *   ③ 挂起-恢复（clarification）
 *   ④ 产物分离（coder 的 HTML artifact 走 FS，channel 只存引用）
 *   ⑤ FsCheckpointer 跨实例 restore
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { MemorySaver } from '@langchain/langgraph'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

import {
  defineNode, defineFlow, compileFlow, runFlow, getSuspendPayload, FsCheckpointer,
  type AdapterDeps
} from '../src/index.js'

/* ============ 确定性业务节点（复刻 demo 的 7 节点） ============ */

let needClarify = false
let firstCheckHasIssue = false
let datasourceDown = false

const planner = defineNode({
  id: 'planner', name: '理解需求',
  inputSchema: z.object({ pendingText: z.string() }),
  outputSchema: z.object({ text: z.string(), clarified: z.boolean() }),
  suspends: ['clarification'],
  resumeType: '' as string,
  async execute(_ctx, _deps, input, resume) {
    if (needClarify && resume === undefined) {
      return { kind: 'suspend', reason: 'clarification', payload: { question: '看哪天数据？' } }
    }
    return { kind: 'done', output: { text: resume ?? input.pendingText, clarified: true } }
  }
})

const match = defineNode({
  id: 'match', name: '匹配模板',
  outputSchema: z.object({ templateId: z.string().nullable(), reason: z.string() }),
  async execute() { return { kind: 'done', output: { templateId: 'tpl_sales', reason: '命中' } } }
})

const fetchNode = defineNode({
  id: 'fetch', name: '获取数据',
  outputSchema: z.object({ rows: z.array(z.record(z.unknown())), demo: z.boolean() }),
  suspends: ['datasource_down'],
  resumeType: true as boolean,
  async execute(_ctx, _deps, _input, resume) {
    if (datasourceDown && resume === undefined) {
      return { kind: 'suspend', reason: 'datasource_down', payload: { msg: '连不上' } }
    }
    return { kind: 'done', output: { rows: [{ kpi: '¥1.2M' }], demo: resume === true } }
  }
})

const coder = defineNode({
  id: 'coder', name: '编写页面',
  outputSchema: z.object({ html: z.string(), summary: z.string() }),
  artifacts: ['html'],  // HTML 是 artifact，走文件系统
  async execute(_ctx, _deps, input) {
    const text = (input as { planner?: { text?: string } })?.planner?.text ?? ''
    return { kind: 'done', output: { html: `<html>${text}</html>`, summary: text.slice(0, 20) } }
  }
})

const check = defineNode({
  id: 'check', name: '视觉检查',
  outputSchema: z.object({ issueIds: z.array(z.string()) }),
  async execute() {
    return { kind: 'done', output: { issueIds: firstCheckHasIssue ? ['ISSUE_1'] : [] } }
  }
})

const repair = defineNode({
  id: 'repair', name: '修复',
  outputSchema: z.object({ fixedIds: z.array(z.string()) }),
  async execute() {
    firstCheckHasIssue = false  // 修复后再检查就通过
    return { kind: 'done', output: { fixedIds: ['ISSUE_1'] } }
  }
})

const finish = defineNode({
  id: 'finish', name: '完成',
  outputSchema: z.object({ versionId: z.string() }),
  async execute() { return { kind: 'done', output: { versionId: 'v_001' } } }
})

const flow = defineFlow({
  nodes: [planner, match, fetchNode, coder, check, repair, finish],
  edges: [
    { from: 'planner', to: 'match' },
    { from: 'match', to: 'fetch' },
    { from: 'fetch', to: 'coder' },
    { from: 'coder', to: 'check' },
    { from: 'check', to: 'finish', guard: 'isPassed' },
    { from: 'check', to: 'repair' },
    { from: 'repair', to: 'check' }
  ],
  guards: { isPassed: (o) => (((o.check as { issueIds?: string[] } | undefined)?.issueIds?.length) ?? 1) === 0 }
})

/* ============ artifact 存储桩（内存 Map 模拟 FS） ============ */
const artifactStore = new Map<string, string>()
const makeDeps = (): AdapterDeps => ({
  artifactWriter: async (nodeId, key, content) => {
    const ref = `${nodeId}_${key}.txt`
    artifactStore.set(ref, content)
    return ref
  }
})

function resetState(opts: { clarify?: boolean; issue?: boolean; ds?: boolean }): void {
  needClarify = opts.clarify ?? false
  firstCheckHasIssue = opts.issue ?? false
  datasourceDown = opts.ds ?? false
  artifactStore.clear()
}

/* ============ 测试 ============ */

describe('e2e: 7 节点流程', () => {
  it('happy path: 直通到 finish', async () => {
    resetState({})
    const graph = compileFlow(flow, new MemorySaver(), makeDeps())
    const r = await runFlow(graph, { threadId: 'happy' })
    assert.equal(r.done, true)
    assert.equal(r.suspended, false)
    const finishOut = (r.snapshot.values as any).finish
    assert.equal(finishOut?.versionId, 'v_001')
  })

  it('repair 回环: check→repair→check→finish', async () => {
    resetState({ issue: true })
    const graph = compileFlow(flow, new MemorySaver(), makeDeps())
    const r = await runFlow(graph, { threadId: 'repair' })
    assert.equal(r.done, true)
    const repairOut = (r.snapshot.values as any).repair
    assert.ok(repairOut?.fixedIds?.includes('ISSUE_1'), 'repair 应产出 fixedIds')
  })

  it('产物分离: coder 的 html artifact 走 FS，channel 只存引用', async () => {
    resetState({})
    const graph = compileFlow(flow, new MemorySaver(), makeDeps())
    const r = await runFlow(graph, { threadId: 'artifact' })
    assert.equal(r.done, true)
    const coderOut = (r.snapshot.values as any).coder
    // channel 里 html 应是路径引用（如 'coder_html.txt'），不是 <html> 全文
    assert.ok(typeof coderOut.html === 'string' && !coderOut.html.includes('<html>'),
      `channel.html 应是引用，实际: ${coderOut.html}`)
    // 全文应在 artifactStore
    const fullHtml = artifactStore.get(coderOut.html)
    assert.ok(fullHtml?.includes('<html>'), 'artifact 全文应落盘')
  })
})

describe('e2e: 挂起-恢复', () => {
  it('clarification 挂起 → resume 注入答案 → 续跑', async () => {
    resetState({ clarify: true })
    const graph = compileFlow(flow, new MemorySaver(), makeDeps())
    const r1 = await runFlow(graph, { threadId: 'clarify' })
    assert.equal(r1.suspended, true, '首次应挂起')

    const payload = getSuspendPayload(r1.snapshot)
    assert.deepEqual(payload, { question: '看哪天数据？' })

    const r2 = await runFlow(graph, { threadId: 'clarify', resume: '看 8 月数据' })
    assert.equal(r2.done, true)
    const plannerOut = (r2.snapshot.values as any).planner
    assert.equal(plannerOut.text, '看 8 月数据', 'resume 值应注入 planner')
  })

  it('datasource_down 挂起 → resume 选 demo → 续跑', async () => {
    resetState({ ds: true })
    const graph = compileFlow(flow, new MemorySaver(), makeDeps())
    const r1 = await runFlow(graph, { threadId: 'ds' })
    assert.equal(r1.suspended, true)
    const r2 = await runFlow(graph, { threadId: 'ds', resume: true })
    assert.equal(r2.done, true)
    const fetchOut = (r2.snapshot.values as any).fetch
    assert.equal(fetchOut.demo, true, '应走 demo 模式')
  })
})

describe('e2e: FsCheckpointer 持久化', () => {
  it('存 → 新建实例同 thread_id → 续跑（跨实例 restore）', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lg-cp-'))
    try {
      resetState({ clarify: true })
      // 实例1：跑到挂起
      const cp1 = new FsCheckpointer({ rootDir: tmpDir })
      const graph1 = compileFlow(flow, cp1, makeDeps())
      const r1 = await runFlow(graph1, { threadId: 'restore-test' })
      assert.equal(r1.suspended, true, '实例1 应挂起')

      // 实例2：全新 FsCheckpointer + 新 graph，同 thread_id → 应恢复到挂起态
      const cp2 = new FsCheckpointer({ rootDir: tmpDir })
      const graph2 = compileFlow(flow, cp2, makeDeps())
      const r2 = await runFlow(graph2, { threadId: 'restore-test', resume: '答案X' })
      assert.equal(r2.done, true, '实例2 resume 后应完成')
      const plannerOut = (r2.snapshot.values as any).planner
      assert.equal(plannerOut.text, '答案X', 'restore 后 resume 值应正确注入')
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true })
    }
  })
})
