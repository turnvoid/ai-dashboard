# loop-engine-langgraph

> LangGraph 版 LoopEngine —— 整体重构计划的引擎输入。
> 架构：**契约核心（引擎无关）+ LangGraph 适配**。

## 这是什么

把设计文档（`../new-architecture-design.md` §7.0/§10 ADR-1）定的 LangGraph 编排方案，
落成一个**可被生产引用的独立包**。业务用 `defineNode`/`defineFlow` 定义节点（引擎无关），
本包负责把它们装配成 LangGraph StateGraph 并驱动执行。

## 架构

```
core/contract.ts        契约层（纯 zod，引擎无关）
  ├── defineNode         节点自描述（zod schema 推导 input/output 类型）
  ├── defineFlow         装配 + 装配期校验（edges/guard 编译期校验）
  ├── serializeOutput    产物分离铁律①（artifact 全文→文件系统，channel 存引用）
  └── toManifest         导出流程图 manifest（前端画图用）

langgraph/
  ├── adapter.ts         【核心】defineFlow → StateGraph（节点/边/挂起翻译）
  ├── runner.ts          runFlow（invoke + Command resume 封装）
  └── fs-checkpointer.ts FsCheckpointer（跨进程持久化 restore）
```

## 用法

```ts
import { defineNode, defineFlow, compileFlow, runFlow, FsCheckpointer } from 'loop-engine-langgraph'

// 1. 定义节点（引擎无关）
const coder = defineNode({
  id: 'coder', name: '编写页面',
  outputSchema: z.object({ html: z.string(), summary: z.string() }),
  artifacts: ['html'],  // HTML 是产物，走文件系统
  async execute(ctx, deps, input, resume) {
    return { kind: 'done', output: { html: '...', summary: '...' } }
  }
})

// 2. 装配流程（编译期校验 edges/guard）
const flow = defineFlow({ nodes: [...], edges: [...], guards: {...} })

// 3. 编译成 LangGraph 图 + 跑
const graph = compileFlow(flow, new FsCheckpointer({ rootDir: './data/cp' }), {
  artifactWriter: async (nodeId, key, content) => { /* 写文件 */ return 'ref' }
})
const r1 = await runFlow(graph, { threadId: 'session-1' })
if (r1.suspended) {
  // 展示挂起卡片，等用户答
  const r2 = await runFlow(graph, { threadId: 'session-1', resume: userAnswer })
}
```

## 已验证（tests/e2e.test.ts，全绿）

- ✅ happy path（7 节点直通）
- ✅ repair 回环（check→repair→check）
- ✅ 产物分离（HTML artifact 走 FS，channel 只存引用）
- ✅ 挂起-恢复（clarification / datasource_down，Command resume 闭环）
- ✅ FsCheckpointer 跨实例 restore（存→新实例同 thread_id→续跑）

## 关键设计决策（见设计文档 §7.0）

| 决策 | 选择 | 理由 |
|---|---|---|
| 挂起翻译 | 节点体内调 `interrupt()`（策略A） | LangGraph 原生模型，resume 值自动回调用点 |
| 节点名 | 加 `n_` 前缀 | 规避「节点名≠channel 名」约束 |
| checkpoint 持久化 | 自研 FsCheckpointer | 0.2.x 无内置持久化 saver；跨进程 restore 必需 |
| 产物分离 | contract.serializeOutput + FsCheckpointer 协同 | 两层各司其职：契约管 artifact，checkpointer 管流程状态 |

## 跑

```bash
npm install
npm test           # e2e 测试
npm run typecheck  # tsc --noEmit
```
