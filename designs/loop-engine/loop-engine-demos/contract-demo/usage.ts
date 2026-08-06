/**
 * usage.ts —— 用法示例。
 *
 * 这份文件刻意写得「全是对的操作」——它必须能通过 tsc。
 * 反例（错的操作怎么被挡）在 usage.negtest.ts。
 */
import { z } from 'zod'
import { defineNode, defineFlow, toManifest } from './contract'

/* ========================================================================
 * 1. 节点定义：zod schema 自动推导 input/output 类型
 * ====================================================================== */

// planner：有 input（pendingText）、会挂起（clarification）、resume 接受 string
const planner = defineNode({
  id: 'planner',
  name: '理解需求',
  inputSchema: z.object({
    pendingText: z.string(),
    pendingAttachments: z.array(z.string()).default([])
  }),
  outputSchema: z.object({
    text: z.string(),
    clarified: z.boolean()
  }),
  suspends: ['clarification'] as const,
  resumeType: 'placeholder-actual-type-is-inferred-below' as string,
  async execute(ctx, deps, input, resume) {
    // ✅ input 类型从 inputSchema 自动推导：{ pendingText: string; pendingAttachments: string[] }
    //    这里不用手写 interface，改 schema 字段名/类型，这里自动跟着变
    const text = input.pendingText.toUpperCase() // ✅ string 方法可用
    // ✅ resume 类型从 resumeType 推导：string | undefined
    const answer = resume ?? ''
    // ✅ output 必须符合 outputSchema 推导的 { text: string; clarified: boolean }
    return { kind: 'done', output: { text: text || answer, clarified: true } }
  }
})

// match：无 input、无挂起、无 resume
const match = defineNode({
  id: 'match',
  name: '匹配模板',
  outputSchema: z.object({
    templateId: z.string().nullable(),
    reason: z.string()
  }),
  async execute(_ctx, _deps, _input, _resume) {
    return { kind: 'done', output: { templateId: 'tpl_sales', reason: '关键词命中' } }
  }
})

// fetch：会挂起（datasource_down）、resume 接受 boolean（用户选 demo 还是重试）
const fetch = defineNode({
  id: 'fetch',
  name: '获取数据',
  outputSchema: z.object({
    rows: z.array(z.record(z.unknown())),
    demo: z.boolean()
  }),
  suspends: ['datasource_down'] as const,
  resumeType: true as boolean, // ✅ resume 值类型推导为 boolean
  async execute(ctx, _deps, _input, resume) {
    if (resume === true) {
      // ✅ resume 是 boolean，能和 true 比较
      return { kind: 'done', output: { rows: [{ kpi: 'demo' }], demo: true } }
    }
    return { kind: 'suspend', reason: 'datasource_down', payload: { msg: '连不上' } }
  }
})

// check：纯产出节点
const check = defineNode({
  id: 'check',
  name: '视觉检查',
  outputSchema: z.object({
    issueIds: z.array(z.string())
  }),
  async execute(_ctx, _deps, _input, _resume) {
    return { kind: 'done', output: { issueIds: [] } }
  }
})

// coder：读上游 planner 的产出（演示跨节点读——通过 ctx.graphOutputs）
const coder = defineNode({
  id: 'coder',
  name: '编写页面',
  outputSchema: z.object({
    html: z.string()
  }),
  async execute(ctx, _deps, _input, _resume) {
    // ✅ 从 graphOutputs 读上游。这里是宽类型（Record<string,unknown>），需 narrow
    const plannerOut = ctx.graphOutputs.planner as { text: string } | undefined
    const html = `<html>${plannerOut?.text ?? ''}</html>`
    return { kind: 'done', output: { html } }
  }
})

const repair = defineNode({
  id: 'repair',
  name: '修复问题',
  outputSchema: z.object({ fixedIds: z.array(z.string()) }),
  async execute() {
    return { kind: 'done', output: { fixedIds: ['ISSUE_1'] } }
  }
})

const finish = defineNode({
  id: 'finish',
  name: '生成预览',
  outputSchema: z.object({ versionId: z.string() }),
  async execute() {
    return { kind: 'done', output: { versionId: 'v_001' } }
  }
})

/* ========================================================================
 * 2. 装配：defineFlow 校验 edges 的 from/to 必须是已注册节点 id
 * ====================================================================== */

const flow = defineFlow({
  nodes: [planner, match, fetch, coder, check, repair, finish],
  edges: [
    { from: 'planner', to: 'match' }, // ✅ from/to 都是 nodes 里的 id
    { from: 'match', to: 'fetch' },
    { from: 'fetch', to: 'coder' },
    { from: 'coder', to: 'check' },
    { from: 'check', to: 'finish', guard: 'isPassed' }, // ✅ guard 名在下面 guards 里
    { from: 'check', to: 'repair' },
    { from: 'repair', to: 'check' }
  ],
  guards: {
    isPassed: (outputs) => {
      // ✅ outputs 是所有节点产出的合并视图，能读 check.issueIds
      const ids = (outputs.check as { issueIds?: string[] } | undefined)?.issueIds ?? []
      return ids.length === 0
    }
  }
})

/* ========================================================================
 * 3. 导出 manifest（产物，给前端画图）
 * ====================================================================== */

const manifest = toManifest(flow)
console.log(JSON.stringify(manifest, null, 2))

// 类型层 demo：这些访问都合法
void flow
void planner.id // 类型是 'planner'（字面量），不是 string
