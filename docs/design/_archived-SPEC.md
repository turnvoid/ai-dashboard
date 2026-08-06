# AI 大屏生成工作台 — 实现规格

> 状态：**实现规格（implementation spec），照此可从零编码**
> 日期：2026-08-07
> 读者：实现者
> 性质：本文不是总结、不是读后感、不是路线图。每一节给出**可直接落码的契约**——TypeScript 接口签名、SQLite DDL、状态机、算法步骤、模块依赖规则。读它就能写代码。
>
> **规格来源**（三份互补，本文是它们的合并实现化）：
> - `designs/loop-engine/new-architecture-design.md`（new-arch）— 目标编排（LangGraph）、存储（SQLite）、四层架构、领域模型、API 契约
> - `docs/vue-output-migration.md`（vue-output）— 目标大屏产物（Vue SFC 多文件工程）、@vue/repl 预览、vite build 导出
> - `designs/loop-engine/loop-engine-demos/contract-demo/contract.ts`（contract.ts）— defineNode/defineFlow 的真实类型契约（节点自描述、装配期校验、产物/记忆分离）
>
> **demo 不作为约束**：现有 `server/src`（orchestrator.ts / loop-adapter / store.ts JSON）是随机生成的演示页面，ADR-005 明确不继承。本文描述的是**目标系统**，从零实现。
>
> **本文填的缺口**：new-arch 与 vue-output 两份设计存在 26 处规格缺口（含 2 个结构性张力），本文逐一给出决策与规格，缺口清单见 §15。

---

## 目录

1. [四层架构与依赖规则](#1-四层架构与依赖规则)
2. [统一目录结构](#2-统一目录结构)
3. [核心类型契约](#3-核心类型契约)
4. [节点契约：defineNode/defineFlow（编排层）](#4-节点契约definenodedefineflow编排层)
5. [LangGraph 适配器：defineFlow → StateGraph](#5-langgraph-适配器defineFlow--stategraph)
6. [七个节点定义（含 Vue 产物契约）](#6-七个节点定义含-vue-产物契约)
7. [领域模型与 SQLite Schema](#7-领域模型与-sqlite-schema)
8. [文件系统布局](#8-文件系统布局)
9. [Vue 工程产物：解析器、校验器、构建器](#9-vue-工程产物解析器校验器构建器)
10. [API 契约：REST + SSE（含事件 payload schema）](#10-api-契约rest--sse含事件-payload-schema)
11. [客户端预览：@vue/repl 集成](#11-客户端预览vurepl-集成)
12. [基础设施层：存储、模型网关、checkpoint](#12-基础设施层存储模型网关checkpoint)
13. [受信工程模板](#13-受信工程模板)
14. [横切：鉴权、密钥、可观测、配置](#14-横切鉴权密钥可观测配置)
15. [缺口裁决清单（26 项）](#15-缺口裁决清单26-项)

---

## 1. 四层架构与依赖规则

（来源 new-arch §4.1，逐字保留依赖规则；本节补充 Vue 工具的层归属——这是 new-arch/vue-output 均未裁决的缺口 #25）

```
┌─ API 层（routes/ + middleware/）─────────────────────────────┐
│  职责：HTTP/SSE 协议接入、principal 解析、请求路由、统一错误  │
│  规则：只依赖 services/ + graph/contract（类型），不依赖 infra│
└──────────────────────────────────────────────────────────────┘
                              ▼
┌─ 编排层（graph/）───────────────────────────────────────────┐
│  职责：流程状态机、挂起/恢复、看门狗、checkpoint 持久化       │
│  规则：节点依赖 services/ + infra/；不认识 Express            │
└──────────────────────────────────────────────────────────────┘
                              ▼
┌─ 领域层（services/ + domain/）──────────────────────────────┐
│  职责：业务规则、跨实体协调、Vue 工程纯逻辑（解析/补丁）       │
│  规则：依赖 infra/db/repos + infra/fs；不认识 SQLite 细节     │
└──────────────────────────────────────────────────────────────┘
                              ▼
┌─ 基础设施层（infra/）───────────────────────────────────────┐
│  职责：SQLite repo、LLM 网关、artifact 文件存储、MCP 取数、   │
│        FsCheckpointer、vue-tsc/vite 子进程调用（技术细节）    │
│  规则：不依赖上层（最底）                                      │
└──────────────────────────────────────────────────────────────┘
```

**依赖规则**（编译期用 `eslint-plugin-import` no-restricted-paths 强制，或目录边界 TS project references）：
- `routes/` → 只 import `services/` + `graph/contract`（仅类型）
- `graph/nodes/` → import `services/` + `infra/`
- `services/` → import `infra/db/repos/` + `infra/fs/`
- `infra/` → 不 import 上层
- `types/` → 无依赖（被所有层引用）

**Vue 工具的层归属裁决**（缺口 #25）：
| 工具 | 归属 | 理由 |
|---|---|---|
| `vue-project-parser`（纯字符串解析 ===FILE===） | `domain/vue/` | 纯逻辑无副作用，可单测 |
| `vue-edit-applier`（组件级补丁 SEARCH/REPLACE） | `domain/vue/` | 纯逻辑 |
| `chart-adapters`（声明式适配器） | `domain/vue/` | 纯函数，业务可复用 |
| `vue-validator`（跑 `npx vue-tsc` 子进程） | `infra/vue-validator/` | 技术副作用（子进程/临时目录） |
| `vue-builder`（跑 `npx vite build` 子进程） | `infra/vue-builder/` | 技术副作用 |

**prompts/ 位置裁决**（缺口 #12）：`server/src/prompts/`（在 src 内，受类型/构建约束；与 new-arch 树一致，否决 vue-output 的 `server/prompts/` 外置）。

---

## 2. 统一目录结构

（合并 new-arch §4.2 + vue-output §9，并把 vue-output 里所有 `loop-adapter/` 路径重映射到 new-arch 层——这是 TENSION A 的裁决）

```
server/
├── src/
│   ├── index.ts                          # Express 启动 + 路由装配
│   ├── config.ts                         # 环境变量、account 绑定（缺口 #26）
│   ├── types/
│   │   ├── index.ts                      # 客户端/服务端共享契约（VueProjectFiles 等）
│   │   ├── domain.ts                     # Issue / MatchModule / DataUseEntry / ReplicaInventory（缺口 #13）
│   │   └── principal.ts                  # AccountId / Principal / AuthResolver（缺口 #24）
│   ├── routes/
│   │   ├── sessions.ts                   # enter/leave/messages/answers/options/events(SSE)
│   │   ├── dashboards.ts                 # CRUD/rename/cover
│   │   ├── versions.ts                   # list/export(?format)/rollback/current
│   │   ├── settings.ts                   # model settings + data-sources + publish-config
│   │   ├── publish.ts                    # publish + quota
│   │   └── manifest.ts                   # GET /manifest（graph 拓扑给前端，缺口 #23）
│   ├── middleware/
│   │   ├── principal.ts                  # 解析 Principal 注入 req
│   │   └── error.ts                      # 统一错误 → ApiError
│   ├── graph/
│   │   ├── contract.ts                   # defineNode/defineFlow（从 contract-demo 迁入，真源）
│   │   ├── state.ts                      # typed Annotation channels（§7.1 of new-arch）
│   │   ├── create.ts                     # create 流程 defineFlow 定义
│   │   ├── edit.ts                       # edit 流程 defineFlow 定义（缺口 #8）
│   │   ├── langgraph-adapter.ts          # defineFlow → StateGraph 编译（缺口 #1，§5）
│   │   └── nodes/
│   │       ├── planner.node.ts
│   │       ├── match.node.ts
│   │       ├── fetch.node.ts
│   │       ├── coder.node.ts             # artifacts:['vueProject']（缺口 #2）
│   │       ├── check.node.ts             # 调 infra/vue-validator
│   │       ├── repair.node.ts            # 调 domain/vue/vue-edit-applier
│   │       └── finish.node.ts            # 调 VersionService.commit
│   ├── services/
│   │   ├── DashboardService.ts
│   │   ├── VersionService.ts
│   │   ├── SessionService.ts
│   │   └── PublishService.ts
│   ├── domain/
│   │   ├── matcher/                      # 模板匹配纯逻辑
│   │   └── vue/
│   │       ├── vue-project-parser.ts     # extractVueProject + StreamingFileCollector（缺口 #5）
│   │       ├── vue-edit-applier.ts       # applyVueFileEdits + VueFileEdit
│   │       └── chart-adapters.ts         # 从 designs/charts-visual-edit/demo 迁入（缺口 #6）
│   ├── infra/
│   │   ├── db/
│   │   │   ├── schema.sql                # §7 DDL
│   │   │   ├── client.ts                 # better-sqlite3 连接
│   │   │   └── repos/                    # 每个 repo 一个文件（account/dashboard/version/...）
│   │   ├── llm/
│   │   │   ├── gateway.ts                # OpenAI 兼容、超时重试、probe（从 demo 迁入）
│   │   │   ├── extract.ts                # extractJson / extractVueProject 文本
│   │   │   └── probe.ts
│   │   ├── fs/
│   │   │   └── artifact-store.ts         # writeVueProject/readVueProject + 单文件
│   │   ├── mcp/                          # MCP 取数（从 demo 迁入）
│   │   ├── checkpoint/
│   │   │   └── fs-checkpointer.ts        # 自研 FsCheckpointer
│   │   ├── vue-validator/
│   │   │   ├── validator.ts              # validateVueProject（缺口 #6/#10）
│   │   │   └── templates/                # 受信 tsconfig/vite.config（§13）
│   │   └── vue-builder/
│   │       ├── builder.ts                # buildVueProject（缺口 #6/#10）
│   │       └── templates/                # 受信 package.json/index.html 等（§13）
│   └── prompts/                          # ★在 src 内（缺口 #12）
│       ├── coder.vue.system.md
│       ├── coder.echarts.skill.md        # SFC 适配版
│       ├── coder.repair.vue.user.md
│       └── coder.repair.vue.fullrewrite.md
├── package.json                          # +@langchain/langgraph +better-sqlite3 +zod +vite +vue-tsc +archiver
└── package-lock.json

client/
├── src/
│   ├── components/preview/
│   │   ├── PreviewPanel.vue              # Sandbox 替代 iframe
│   │   ├── useReplStore.ts               # ★@vue/repl 封装（缺口 #11）
│   │   └── offlineAssets.ts              # ★echarts blob URL（§11）
│   ├── stores/session.ts                 # previewFiles 累积（缺口 #11）
│   ├── api/http/client.ts                # 事件 payload 带 files
│   └── types/index.ts                    # +VueProjectFiles
└── package.json                          # +@vue/repl
```

---

## 3. 核心类型契约

（填缺口 #13——两份设计文档到处引用但从未定义的类型。本节是 `src/types/domain.ts` 的全部内容）

```ts
// ============ Vue 工程产物（vue-output §4.1）============
/** 多文件 Vue 工程：路径 → 文件内容。路径含 src/ 前缀（@vue/repl 约定） */
export type VueProjectFiles = Record<string, string>

/** 组件级补丁（vue-output §5.3）——repair 节点用 */
export interface VueFileEdit {
  fileName: string       // 相对路径，如 'src/components/charts/SalesBar.vue'
  reason?: string
  find: string           // 该文件内原文片段，需足够上下文保证唯一
  replace: string
}

/** check/repair 共用的 issue 形态（契约零改动，只是来源从 validateHtml 变 vue-tsc） */
export interface Issue {
  title: string          // vue-tsc：'文件:行'；视觉审查：摘要
  detail: string         // vue-tsc：错误消息 TS2345...
  region?: string        // 关联的图表/面板 region（可选，给 repair 定位）
}

// ============ 领域实体（new-arch §6.1 引用但未定义）============
export interface MatchModule {
  role: string           // 该模块在大屏中的角色（如 '主图'/'KPI 条'）
  slot: string           // 布局槽位
  dataKind: string       // 数据类型 hint
  templateId: string | null
  reason: string         // 选这个模板的理由
}

export interface DataUseEntry {
  sourceId: string       // MCP 数据源 id
  tool: string           // 调用的 MCP 工具名
  args: Record<string, unknown>
  purpose: string        // 取数用途
  panel?: string         // 数据画到哪个面板
  status: 'ok' | 'failed' | 'empty'
  summary?: string       // 归一化结果摘要
}

export interface ReplicaInventory {  // 参考图精读清单（planner 产出，coder 复刻用）
  title: string
  layout: string
  panels: Array<{ name: string; position: string; content: string }>
  kpis: string[]
  colors: string
  hasMap: boolean
  mapAdcode: string
  mapCities: string[]
  notes: string
}

/** model_settings 里按角色配置（new-arch §6.2 引用 RoleModelConfig 未定义） */
export interface RoleModelConfig {
  model?: string         // 该角色用的模型名（覆盖主 model）
  apiBase?: string       // 该角色的网关地址（可选）
  apiKeyRef?: string     // 密钥引用名（不存明文，指向 vault/env）
}

// ============ Principal / 鉴权（new-arch §8.1，填缺口 #24）============
export type AccountId = string  // UUID 或业务标识，所有业务表的隔离键

export interface Principal {
  accountId: AccountId
}

/** 可插拔认证：不同部署形态（local dev / AKSK / OIDC）注入不同 resolver */
export interface AuthResolver {
  resolve(req: import('express').Request): Principal | Promise<Principal>
}

// ============ @vue/repl import map（vue-output §7.4）============
export interface ImportMap {
  imports: Record<string, string>  // specifier → URL（含 blob:）
}

// ============ 生成元信息（vue-output §5.4 .codegen.json，填缺口 #17）============
export interface CodegenMeta {
  entry: string              // 'src/App.vue'
  importMapDeps: string[]    // ['echarts']（受信 import-map 注入的依赖）
  generatedAt: string        // ISO 时间
  generatorModel?: string    // 生成模型名（溯源）
}
```

---

## 4. 节点契约：defineNode/defineFlow（编排层）

（本节是 `graph/contract.ts` 的契约规格。真源是 `designs/loop-engine/loop-engine-demos/contract-demo/contract.ts`——本文以它为准，new-arch §7.1-7.5 的裸 LangGraph 调用是**编译后的产物**，§5 给出编译适配器。这裁决了 TENSION B）

### 4.1 NodeContext / NodeResult（contract.ts:59-96，逐字契约）

```ts
interface NodeContext<TGraphOutputs extends Record<string, unknown> = Record<string, unknown>> {
  readonly graphOutputs: TGraphOutputs   // 读上游节点产出（只读视图）
  readonly report: (detail: string) => void  // 进度 → SSE（注：只收 string，结构化数据走 §10.3 的 stream channel）
  readonly signal: AbortSignal           // 看门狗超时 abort
}

type NodeResult<TOutput, TSuspend extends SuspendTag = never> =
  | { kind: 'done'; output: TOutput }
  | { kind: 'suspend'; reason: TSuspend; payload?: Record<string, unknown> }
  | { kind: 'failed'; error: Error }
```

**关键**：NodeResult **没有 `refs` 字段**。vue-output 的 `refs.vueProject` 是误用旧 loop-engine 形态——本契约里产物字段直接在 `output` 里，靠 `artifacts: ['vueProject']` 声明后由 `serializeOutput` 降级为路径引用（见 §4.3）。这裁决了缺口 #2。

### 4.2 defineNode 调用形态（contract.ts:174-220）

```ts
defineNode({
  id: 'coder',                    // 字面量，用于 defineFlow edges 校验
  name: '编写页面',
  inputSchema: z.object({...}),   // 可选（起点节点省略）
  outputSchema: z.object({...}).strict(),  // .strict() 推荐：多余字段抛错（补 excess check 盲区）
  artifacts: ['vueProject'],      // ★产物字段名：全文走 FS，channel 只存路径引用
  suspends: [],                   // 声明的挂起 tag（空=永不挂起；reason 编译期收窄）
  deps: { llm, vueParser } as const,  // 构造时注入的业务依赖
  resumeType: undefined,          // 无挂起=never
  execute: async (ctx, deps, input, resume) => {
    // input: 从 inputSchema 推导的类型；resume: resumeType | undefined
    return { kind: 'done', output: { summary, mode, fileCount, hasData, vueProject } }
    //        ↑ vueProject 在 artifacts 里 → serializeOutput 会把它降级为 'project/' 路径引用
  }
})
```

### 4.3 产物/记忆分离（铁律①，contract.ts:435-496）

```ts
type ArtifactWriter = (nodeId: string, key: string, content: string) => Promise<string>
type ArtifactReader  = (nodeId: string, key: string, ref: string) => Promise<string | null>

async function serializeOutput(node, output, writer): Promise<Record<string, unknown>>
// 遍历 node.artifactKeys：对每个字段调 writer 落盘，拿回路径引用，替换全文
async function deserializeChannel(node, channel, reader): Promise<Record<string, unknown>>
// restore 时反向：路径引用 → 全文
```

**多文件 Vue 工程的 ArtifactWriter 裁决**（缺口 #2 关键部分）：contract.ts 的 writer 签名是 `(nodeId, key, content: string) => string`——单 string。但 `VueProjectFiles` 是 `Record<string,string>`。裁决：**coder/repair 节点的 `output.vueProject` 类型在 outputSchema 里定义为 `z.record(z.string())`，但 ArtifactWriter 实现接收的是 JSON.stringify 后的单 string**——即 writer 实现内部 `JSON.parse(content)` 还原 Map 再逐文件写盘。这样契约不变，多文件在 writer 实现层处理。具体 writer 实现见 §8.2。

### 4.4 defineFlow + 装配校验（contract.ts:281-382）

```ts
interface EdgeSpec<TNodes extends NodeId> { from: TNodes; to: TNodes; guard?: string }
type GuardFn<TGraphOutputs> = (graphOutputs: TGraphOutputs) => boolean

defineFlow({
  nodes: [plannerDef, matchDef, fetchDef, coderDef, checkDef, repairDef, finishDef],
  edges: [
    { from: 'planner', to: 'match' },
    { from: 'match', to: 'coder', guard: 'noFetch' },     // 无数据源直跳 coder
    { from: 'match', to: 'fetch' },
    { from: 'fetch', to: 'coder' },
    { from: 'coder', to: 'check' },
    { from: 'check', to: 'finish', guard: 'isPassed' },   // issue 空 → finish
    { from: 'check', to: 'repair' },
    { from: 'repair', to: 'check' },                       // 修复回环复检
  ],
  guards: {
    noFetch: (g) => g.hasFetch === false,
    isPassed: (g) => (g.checkOutput?.issueIds?.length ?? 1) === 0,
  }
})
// 装配校验：① id 唯一 ② edge from/to ∈ nodes ③ guard 名 ∈ guards（contract.ts:361）
```

### 4.5 manifest 导出（contract.ts:524-535，给前端 LoopGraph，填缺口 #23）

```ts
toManifest(flow): FlowManifest
// { nodes: [{id,name,suspends,inputSchema(JSON Schema),outputSchema}], edges: [{from,to,guard}] }
// 由 `GET /manifest` 路由返回（构建时 `gen:manifest` 生成静态 JSON，避免运行时反射）
```

---

## 5. LangGraph 适配器：defineFlow → StateGraph

（填缺口 #1——全项目最大的阻塞缺口。new-arch §7.0.6 声称 defineFlow 会编译成 StateGraph，但零适配代码。本节给出完整的 `graph/langgraph-adapter.ts` 规格）

### 5.1 职责
把引擎无关的 `FlowDefinition`（contract.ts）编译成可运行的 LangGraph `StateGraph`：
- `EdgeSpec{from,to,guard}` → `addEdge` / `addConditionalEdges`
- `NodeDefinition.execute(ctx,deps,input,resume)` → LangGraph node 函数（读写 Annotation channels）
- `suspend reason` + `resume value` → `interrupt()` + `Command({resume})`
- 节点产出经 `serializeOutput`（artifact 降级）后写 channel

### 5.2 完整签名

```ts
// graph/langgraph-adapter.ts
import { StateGraph, START, END, Annotation, interrupt, Command } from '@langchain/langgraph'
import type { FlowDefinition, AnyNodeDefinition, NodeContext } from './contract'
import type { BaseCheckpointSaver } from '@langchain/langgraph'

/**
 * 把 defineFlow 的产物编译成 LangGraph compiled graph。
 *
 * @param flow       defineFlow 返回的 FlowDefinition
 * @param stateAnno  Annotation.Root——channel 形态：每个节点 id 一个 channel（值=该节点 output）
 * @param checkpointer FsCheckpointer 实例（§12.3）
 * @param depsMap    每个节点 id → 注入的 deps（业务依赖）
 * @param writer     ArtifactWriter（serialize 时落盘用）
 * @param reader     ArtifactReader（restore 时回填用）
 */
export function compileFlow<TGraphOutputs>(
  flow: FlowDefinition<string, TGraphOutputs>,
  stateAnno: ReturnType<typeof Annotation.Root>,
  checkpointer: BaseCheckpointSaver,
  depsMap: Record<string, unknown>,
  writer: (nodeId: string, key: string, content: string) => Promise<string>,
  reader: (nodeId: string, key: string, ref: string) => Promise<string | null>,
): CompiledGraph
```

### 5.3 编译算法（逐步）

```ts
function compileFlow(flow, stateAnno, checkpointer, depsMap, writer, reader) {
  const graph = new StateGraph(stateAnno)

  // ① 注册节点：每个 NodeDefinition → 一个 LangGraph node 函数
  for (const node of flow.nodes) {
    const timeout = TIMEOUTS[node.id]  // 见 §5.5 超时表
    const langgraphNode = makeLanggraphNode(node, depsMap[node.id], writer, reader)
    graph.addNode(node.id, langgraphNode, timeout ? { timeout } : undefined)
  }

  // ② 入口：START → 第一个节点（无入边的节点）
  const entryIds = findEntryNodes(flow)  // edges 里没作为 to 出现的节点
  for (const id of entryIds) graph.addEdge(START, id)

  // ③ 普通边 + guard 边
  const edgesFrom: Record<string, typeof flow.edges> = groupBy(flow.edges, e => e.from)
  for (const [from, edges] of Object.entries(edgesFrom)) {
    const guarded = edges.filter(e => e.guard)
    const plain   = edges.filter(e => !e.guard)

    // 无 guard 的直连边
    for (const e of plain) graph.addEdge(from, e.to)

    // guard 边：聚合成 conditionalEdges（一个 from 多个 guard → 一个路由函数）
    if (guarded.length > 0) {
      graph.addConditionalEdges(from, (state) => {
        for (const e of guarded) {
          const guardFn = flow.guards?.[e.guard!]
          if (guardFn && guardFn(stateToGraphOutputs(state))) return e.to
        }
        return END  // 所有 guard 不匹配 → END（或抛错，见 §5.6 错误处理）
      })
    }
  }

  return graph.compile({ checkpointer })
}
```

### 5.4 单节点桥接（makeLanggraphNode）

```ts
function makeLanggraphNode(node, deps, writer, reader) {
  return async (langgraphState) => {
    // ① restore：channel 里的路径引用 → live 全文（执行器无感知产物外存）
    const graphOutputs = await deserializeAll(node, langgraphState, reader)

    // ② 构造 NodeContext（contract.ts 形态）
    const ctx: NodeContext = {
      graphOutputs,
      report: (detail) => { /* 推 stream channel 'progress'，见 §10.3 */ },
      signal: langgraphState.signal,  // LangGraph 的 abort（addNode timeout 触发）
    }

    // ③ input：从 graphOutputs 拼装本节点 input（按 node.inputSchema）
    const input = node.inputSchema ? assembleInput(node, graphOutputs) : undefined

    // ④ resume 值：如果本节点曾 interrupt，LangGraph 把 Command.resume 值塞回 interrupt() 返回点
    //    （由节点 execute 内部调 resume 接收，见 §5.7）
    const resumeValue = langgraphState.__resume__  // 框架注入

    // ⑤ 执行
    const result = await node.execute(ctx, deps, input, resumeValue)

    // ⑥ 三态映射
    if (result.kind === 'done') {
      // ★ 关键：serializeOutput 把 artifact 字段（如 vueProject）写 FS，降级成路径引用
      const channelOutput = await serializeOutput(node, result.output, writer)
      return { [node.id]: channelOutput }  // 只更新本节点 channel
    }
    if (result.kind === 'suspend') {
      interrupt({ reason: result.reason, payload: result.payload })  // 框架暂停，写入 __interrupt__ channel
      // 注意：interrupt() 抛 GraphInterrupt，下面不会执行；resume 时框架回到这里
      // resume 值通过 §5.7 的机制传回 execute
      return {}  // 不可达，TS 完整性占位
    }
    if (result.kind === 'failed') throw result.error  // 框架捕获 → 节点 error 态
  }
}
```

### 5.5 节点超时表（对应 new-arch §7.2 的 addNode timeout）

| 节点 | 超时 | env 覆盖 |
|---|---|---|
| planner | 60_000 | `PLANNER_TIMEOUT_MS` |
| match | — | — |
| fetch | 60_000 | `FETCH_TIMEOUT_MS` |
| coder | 600_000（10min，LLM 流式多文件） | `CODER_TIMEOUT_MS` |
| check | 120_000（vue-tsc 30s + vision 审查） | `CHECK_TIMEOUT_MS` |
| repair | 300_000 | `REPAIR_TIMEOUT_MS` |
| finish | — | — |

### 5.6 guard 路由失败的裁决
所有 guard 不匹配时返回 `END`（而非抛错）。理由：finish 节点出边为空 → END 是正常终态；guard 设计为"显式列出所有应转移的目标"，不匹配=无匹配目标=结束。若需严格，可在 `compileFlow` 加 `strictGuards: true` 选项抛错。

### 5.7 suspend/resume 的 interrupt 桥接
```ts
// 节点 execute 内部（业务侧写法，不变）：
const userChoice = resume  // resume 参数来自 ctx 第 4 参
if (!userChoice && needSuspend) {
  return { kind: 'suspend', reason: 'datasource_down', payload: { failedSources } }
}
// 适配器层把 suspend → interrupt()；resume 时框架把 Command({resume:{choice}}) 的值
// 通过 langgraphState.__resume__ 注入，makeLanggraphNode 第 ④ 步传给 execute 的 resume 参。
// 6 种挂起 tag 的 resume 值类型见 §6 各节点 resumeType。
```

### 5.8 graphOutputs 的 channel 映射
`stateAnno`（§6 of new-arch / 本文 §6.0）每个节点 id 一个 channel：`graphOutputs.coder` = coder 节点 output（含降级后的路径引用）。`assembleInput(node, graphOutputs)` 按 `node.inputSchema` 从 `graphOutputs` 取上游字段——这是"显式连线"的落地（contract.ts 设计目标④）。

---

## 6. 七个节点定义（含 Vue 产物契约）

（填缺口 #2/#7/#9——合并 new-arch §7.1 typed channels 与 vue-output 的节点改动。new-arch §7.1 的 CoderOutput.htmlSize 过时，FetchOutput 缺 dataBlock/dataFile，本文给出最终形态）

### 6.0 typed Annotation channels（state.ts）

```ts
import { Annotation } from '@langchain/langgraph'
// LastValue 覆盖语义：节点 return { [nodeId]: output } 只更新本节点 channel

export const CreateGraphState = Annotation.Root({
  // 各节点 output channel（typed，编译期校验字段名）
  plannerOutput: Annotation<PlannerOutput | undefined>({ default: () => undefined }),
  matchOutput:   Annotation<MatchOutput   | undefined>({ default: () => undefined }),
  fetchOutput:   Annotation<FetchOutput   | undefined>({ default: () => undefined }),
  coderOutput:   Annotation<CoderOutput   | undefined>({ default: () => undefined }),
  checkOutput:   Annotation<CheckOutput   | undefined>({ default: () => undefined }),
  repairOutput:  Annotation<RepairOutput  | undefined>({ default: () => undefined }),
  finishOutput:  Annotation<FinishOutput  | undefined>({ default: () => undefined }),
  // 流程元数据 channel
  inputText:        Annotation<string>({   default: () => '' }),
  inputAttachments: Annotation<string[]>({ default: () => [] }),
  hasImage:  Annotation<boolean>({ default: () => false }),
  hasFetch:  Annotation<boolean>({ default: () => true }),
})
```

### 6.1 各节点 output schema（最终形态，含 Vue 改动）

```ts
// planner（suspends: ['clarification'], resumeType: { answers: string[] }）
interface PlannerOutput {
  text: string; attachments: string[]; analysis?: string
  answersSummary?: string; mapAdcode?: string; inventory?: ReplicaInventory | null
}

// match（suspends: ['template_confirm'], resumeType: { choice: 'custom'|'template' })
interface MatchOutput { layoutId: string; layoutReason: string; modules: MatchModule[]; useTemplate: boolean }

// fetch（suspends: ['datasource_down'], resumeType: { choice: 'demo'|'retry' }）
interface FetchOutput {
  usage: DataUseEntry[]; dataSourcesUsed: string[]; summary: string
}
// ★ fetch 的 dataBlock/dataFile 是产物 → 走 artifacts，不进 output channel
//   fetch node: artifacts: ['dataBlock', 'dataFile']
//   serializeOutput 把 dataBlock（取数规划文本）/ dataFile（data.json 全文）写 FS，channel 存路径引用
//   （填缺口 #9：vue-output 读 fetch.refs.dataBlock 即读这里降级后的路径引用 → restore 回填全文）

// coder（Vue 工程，suspends: ['llm_failure'], resumeType: { choice: 'retry' }）
interface CoderOutput {
  summary: string; mode: string  // 'create'|'edit'|'replica'
  fileCount: number             // ★ Vue：文件数（取代旧 htmlSize）
  hasData: boolean
  // ★ vueProject 不在 channel——它是 artifact：
  //   coder node: artifacts: ['vueProject']
  //   outputSchema 含 vueProject: z.record(z.string())（serialize 前的 live 形态）
  //   serialize 后 channel 里 vueProject 字段值 = 'project/'（路径引用）
}
// 6 种挂起里 llm_failure 是通用：任意节点 catch LLM 错误 → suspend

// check（无挂起）
interface CheckOutput { issueIds: Issue[] }  // 空 = 通过

// repair（suspends: ['fix_over_budget'], resumeType: { choice: 'retry'|'manual' }）
interface RepairOutput { attempt: number; fixed: boolean | null; remainingIssues?: string[] }
// repair 也 artifacts: ['vueProject']（修复后的工程）

// finish（无挂起，纯触发 onCommit）
interface FinishOutput { committed: true }
```

### 6.2 coder 节点 execute 规格（最复杂，详 §9 + §5.4 of vue-output）

```ts
defineNode({
  id: 'coder',
  name: '编写页面',
  inputSchema: z.object({
    requirement: z.string(),                    // planner.text
    answersSummary: z.string().optional(),       // planner.answersSummary
    inventory: z.any().optional(),               // planner.inventory（复刻模式）
    layoutId: z.string().optional(),             // match.layoutId
    modules: z.array(z.any()).optional(),        // match.modules
    useTemplate: z.boolean().optional(),
    dataBlock: z.string(),                       // fetch.dataBlock（restore 回填的全文）
    memoryBlock: z.string(),                     // buildMemoryBlock 产出
  }),
  outputSchema: z.object({
    summary: z.string(), mode: z.string(), fileCount: z.number(), hasData: z.boolean(),
    vueProject: z.record(z.string()),  // ★ live 全文 Map（serialize 前形态）
  }).strict(),
  artifacts: ['vueProject'],           // ★ 全文写 FS，channel 存 'project/' 引用
  suspends: ['llm_failure'],
  resumeType: z.object({ choice: z.literal('retry') }),
  deps: { llm: gateway, vueParser } as const,
  execute: async (ctx, deps, input, resume) => {
    // 1. 拼 messages：system = prompt('coder.vue.system') + prompt('coder.echarts.skill')
    //    user = buildVueUserPrompt(input)（需求 + 数据块 + 记忆 + 模板上下文）
    // 2. 流式调 deps.llm.chatStream('coder', messages, onChunk, { maxTokens: 64000, signal: ctx.signal })
    //    onChunk: StreamingFileCollector.pushChunk（§9.1），文件完整时 ctx.report 进度
    // 3. 完成后 extractVueProject(reply) 得最终 VueProjectFiles
    // 4. return done.output.vueProject = files（全文 Map）
    // 5. LLM 异常 → return { kind:'suspend', reason:'llm_failure' }
  },
})
```

### 6.3 edit 流程图（填缺口 #8）

edit 是 create 的子集，复用同 channel schema。拓扑：
```
START → editCoder → editCheck → editFinish [isPassed]
                              → editRepair → editCheck  (回环)
```
editCoder 读 input（用户本次修改指令）+ 上版 vueProject（从 Version 加载 restore），产出新 vueProject。edit 流程的 defineFlow 复用 create 的 guard（isPassed）。

---

## 7. 领域模型与 SQLite Schema

（new-arch 附录 C DDL + Vue 产物迁移裁决。填缺口 #3——versions.html_path NOT NULL 与 Vue 目录产物矛盾）

### 7.1 领域实体关系（new-arch §6.1）
```
Account 1──* Dashboard 1──* Version
   │           │
   │           └* Session ─* ChatMessage
   │                     ─* Event(按 seq)
   ├* McpDataSource  ├1 ModelSettings  ├1 PublishConfig  └1 Quota

LangGraph thread_id = Session.id
Version.graphMemory = 提交时冻结的 GraphState 快照（JSON）
```

### 7.2 SQLite DDL（`infra/db/schema.sql`，基于 new-arch 附录 C，修正 versions 表）

```sql
-- ★ 关键修正（缺口 #3）：versions.html_path NOT NULL → project_path（Vue 目录产物）
CREATE TABLE versions (
  id               TEXT PRIMARY KEY,
  dashboard_id     TEXT NOT NULL REFERENCES dashboards(id) ON DELETE CASCADE,
  label            TEXT NOT NULL,                  -- 'v3'
  summary          TEXT NOT NULL DEFAULT '',
  project_path     TEXT,                           -- ★ 指向 project/ 目录（取代 html_path，可空=无产物）
  data_path        TEXT,                           -- data.json 路径（§8.1：与 project/ 同级）
  screenshot_path  TEXT,                           -- 校验截图
  graph_memory     TEXT,                           -- GraphState 快照 JSON（提交时冻结）
  published        INTEGER NOT NULL DEFAULT 0,     -- 0/1
  public_url       TEXT,                           -- 发布后的公网地址
  is_current       INTEGER NOT NULL DEFAULT 0,
  parent_version_id TEXT REFERENCES versions(id),  -- 回退 = 新节点指向源
  created_at       INTEGER NOT NULL,
  codegen_meta     TEXT                            -- ★ CodegenMeta JSON（缺口 #17）
);
CREATE INDEX idx_versions_dashboard ON versions(dashboard_id);

CREATE TABLE accounts (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  dashboard_id TEXT NOT NULL REFERENCES dashboards(id),
  status TEXT NOT NULL CHECK(status IN ('idle','running','suspended','blocked','committing')),
  current_version_id TEXT REFERENCES versions(id),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX idx_sessions_account ON sessions(account_id);
CREATE INDEX idx_sessions_dashboard ON sessions(dashboard_id);

CREATE TABLE dashboards (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('generating','completed','published','needs_attention')),
  cover_path TEXT,
  current_version_id TEXT REFERENCES versions(id),
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX idx_dashboards_account ON dashboards(account_id);

CREATE TABLE chat_messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind IN ('user','agent','clarification','problem','system')),
  payload TEXT NOT NULL,        -- JSON（五型联合，见 §10.4）
  seq INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_messages_session_seq ON chat_messages(session_id, seq);

CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload TEXT NOT NULL,        -- JSON（事件 payload，见 §10.3）
  created_at INTEGER NOT NULL,
  UNIQUE(session_id, seq)       -- ★ SSE Last-Event-ID 补发依据
);

CREATE TABLE mcp_data_sources (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  name TEXT NOT NULL, url TEXT NOT NULL,
  auth_type TEXT NOT NULL CHECK(auth_type IN ('none','bearer','header','hmac')),
  creds_cipher TEXT,            -- 加密存储（§14.2），非明文
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_datasources_account ON mcp_data_sources(account_id);

CREATE TABLE model_settings (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  provider TEXT, api_base TEXT, api_key_cipher TEXT, model TEXT,
  planner TEXT,                 -- RoleModelConfig JSON
  coder TEXT,                   -- RoleModelConfig JSON
  vision TEXT,                  -- RoleModelConfig JSON
  updated_at INTEGER NOT NULL
);

CREATE TABLE publish_configs (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  target TEXT NOT NULL DEFAULT 'local',
  local_host TEXT, endpoint TEXT, access_key TEXT, secret_key_cipher TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE quota (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  max_dashboards INTEGER NOT NULL DEFAULT 10,
  updated_at INTEGER NOT NULL
);
```

### 7.3 Blocker/Issue/CardOption/DataUseEntry 的存储
不单独建表，序列化进 `chat_messages.payload`（kind='problem' 时 payload 含 `{issueIds, options}`）或 `versions.graph_memory`。JSON schema 见 §10.4。

### 7.4 vue-tsc/vite 缓存表（缺口 #10）
不进 SQLite。缓存键 = `hash(sortedFilesContent)`，存内存 Map（进程级 LRU，cap 50），key 失效=文件内容变。进程重启缓存清空（可接受：vue-tsc 冷启动 3-5s 非热路径）。

---

## 8. 文件系统布局

（裁决缺口 #9 的路径冲突——new-arch `artifacts/<accountId>/...` 与 vue-output `previews/<dashId>/<verId>/` 矛盾。采纳 new-arch 的 tenant-prefixed 形态，Vue project/ 嵌入其下）

```
data/
├── app.db                              # SQLite 业务库（§7）
├── checkpoints/
│   └── <thread_id>.json                # LangGraph checkpoint（隔离区，黑盒，§12.3）
└── artifacts/
    └── <accountId>/                    # ★ tenant 打头（隔离边界，§14.1）
        ├── uploads/<YYYY>/<MM>/<uuid>.png   # 用户上传附件（缺口 #22：POST /dashboards/:id/upload）
        └── dashboards/<dashboardId>/
            ├── cover.png
            └── versions/<versionId>/        # versionId = UUID
                ├── project/                  # ★ Vue 工程源码（取代旧 index.html）
                │   ├── package.json          # 受信模板（非 LLM，§13）
                │   ├── vite.config.ts        # 受信模板
                │   ├── tsconfig.json         # 受信模板
                │   ├── index.html            # 受信模板
                │   ├── .codegen.json         # CodegenMeta（缺口 #17）
                │   └── src/
                │       ├── main.ts
                │       ├── App.vue
                │       ├── components/...
                │       ├── composables/...
                │       ├── data/data.json    # ★ 拷贝自上级 data.json（非软链，缺口 #18）
                │       └── lib/chart-adapters.ts
                ├── data.json                 # 真数据（fetch 产物，project/src/data/ 拷贝源）
                ├── data-used.json            # 数据源元信息（从 fetchOutput.usage 派生）
                ├── graph-state.json          # = versions.graph_memory 的文件副本
                └── screenshot.png            # 校验截图
```

### 8.1 data.json 双位置裁决（缺口 #18）
vue-output 让 data.json 同时存在于 `<verId>/data.json` 和 `project/src/data/data.json`。裁决：**权威位置是 `<verId>/data.json`（`versions.data_path` 指向它）；`project/src/data/data.json` 是构建时拷贝**（不用软链——Windows 软链需管理员权限，缺口 #18）。`buildVueProject`（§9.3）在写临时构建目录时从权威位置拷贝进 `src/data/`。

### 8.2 ArtifactWriter 实现（多文件 Vue 工程，落地 §4.3 的裁决）

```ts
// infra/fs/artifact-store.ts
const writer: ArtifactWriter = async (nodeId, key, content) => {
  if (key === 'vueProject') {
    // content 是 JSON.stringify(VueProjectFiles)（§4.3 裁决）
    const files: VueProjectFiles = JSON.parse(content)
    const projectDir = resolveProjectDir(accountId, dashboardId, versionId)  // .../versions/<verId>/project
    await fs.mkdir(projectDir, { recursive: true })
    // 注入受信模板（package.json/vite.config/...，§13）
    await injectTrustedTemplate(projectDir)
    // 写 LLM 产的 src/ 下业务文件
    for (const [path, body] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(projectDir, path)), { recursive: true })
      await fs.writeFile(path.join(projectDir, path), body, 'utf8')
    }
    return 'project/'  // ★ 路径引用（channel 存这个）
  }
  if (key === 'dataBlock' || key === 'dataFile') {
    // 单文件产物
    const file = key === 'dataFile' ? 'data.json' : 'data-block.txt'
    await fs.writeFile(path.join(versionDir, file), content, 'utf8')
    return file
  }
  // 其他单文件 artifact...
}
```

### 8.3 三铁律（new-arch §6.4，落地）
- **① 不回写 live refs**：serializeOutput 只读 output、写 FS、返回路径引用；checkpoint 只存引用不存全文。
- **② 落盘失败不设指针**：`VersionService.commit` 用 SQLite 事务包"写 FS + 写 versions 表"，FS 失败则事务回滚，`sessions.current_version_id` 不更新。
- **③ 终态清指针删目录**：finish/失败/rollback 调 `FsCheckpointer.deleteThread(threadId)` + 删 runtime 产物目录（保留已提交版本的 project/）。

---

## 9. Vue 工程产物：解析器、校验器、构建器

（填缺口 #5/#6——vue-output 只给状态图和表格，本节给可落码的实现规格）

### 9.1 StreamingFileCollector（vue-output §7.2，缺口 #5 的完整实现）

```ts
// domain/vue/vue-project-parser.ts
export type VueProjectFiles = Record<string, string>

const FILE_HEADER = /^===FILE:\s*(.+?)===\r?\n/m
const END_MARKER = /^===END===\s*$/m

/** 流式增量解析器：LLM chunk → 完整文件回调 */
export class StreamingFileCollector {
  private buffer = ''                    // 跨 chunk 缓冲（含未完分隔符）
  private currentPath: string | null = null
  private currentContent = ''
  private files: VueProjectFiles = {}
  private done = false

  constructor(private onFileComplete: (path: string, content: string) => void) {}

  pushChunk(chunk: string): void {
    if (this.done) return
    this.buffer += chunk
    this.drain()
  }

  private drain(): void {
    while (true) {
      if (this.currentPath === null) {
        // 等文件头
        const m = FILE_HEADER.exec(this.buffer)
        if (!m) return  // 头未到齐，等下个 chunk
        this.currentPath = m[1].trim()
        this.buffer = this.buffer.slice(m.index + m[0].length)
      } else {
        // 读内容：找下一个 ===FILE: 或 ===END===
        const nextFile = FILE_HEADER.exec(this.buffer)
        const endIdx = END_MARKER.exec(this.buffer)
        // 取先出现的边界
        const fileAt = nextFile ? nextFile.index : Infinity
        const endAt = endIdx ? endIdx.index : Infinity
        if (fileAt === Infinity && endAt === Infinity) {
          // 边界未到齐，内容暂留 buffer 等下个 chunk（跨 chunk 安全）
          return
        }
        if (endAt <= fileAt) {
          // ===END=== 收尾
          this.currentContent += this.buffer.slice(0, endAt)
          this.commit(this.currentPath, this.currentContent)
          this.buffer = this.buffer.slice(endAt + (endMarker!.matchLength))
          this.done = true
          return
        }
        // 下一个 ===FILE=== 边界
        this.currentContent += this.buffer.slice(0, fileAt)
        this.commit(this.currentPath, this.currentContent)
        this.buffer = this.buffer.slice(fileAt)
        this.currentPath = null
        this.currentContent = ''
      }
    }
  }

  private commit(path: string, content: string): void {
    const clean = content.replace(/^\r?\n/, '').replace(/\s+$/, '')  // 去首尾多余空白
    this.files[path] = clean
    this.onFileComplete(path, clean)
  }

  getAccumulatedFiles(): VueProjectFiles { return { ...this.files } }
  isDone(): boolean { return this.done }
}

/** 完整解析（commit 时用，非流式） */
export function extractVueProject(reply: string): VueProjectFiles {
  const collector = new StreamingFileCollector(() => {})
  collector.pushChunk(reply)
  // 容错：无 ===END=== 也按已收集返回
  return collector.getAccumulatedFiles()
}
```

**错误处理裁决**（缺口 #5）：识别不到任何 `===FILE===` → 返回 `{}`（caller 判断空对象 → 触发 fullrewrite）；缺 `===END===` → 返回已收集的文件（容错）。

### 9.2 VueValidator（vue-output §5.2，缺口 #6/#10）

```ts
// infra/vue-validator/validator.ts
export async function validateVueProject(
  files: VueProjectFiles,
  opts: { timeoutMs?: number } = {}
): Promise<Issue[]> {
  const timeoutMs = opts.timeoutMs ?? Number(process.env.VUE_CHECK_TIMEOUT) ?? 30_000
  const cacheKey = hashFiles(files)
  const cached = validationCache.get(cacheKey)
  if (cached) return cached

  const tmpDir = path.join(os.tmpdir(), `vue-check-${Date.now()}-${rand()}`)
  try {
    await fs.mkdir(tmpDir, { recursive: true })
    await injectTrustedTemplate(tmpDir)        // §13 受信 package.json/tsconfig
    for (const [p, c] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(tmpDir, p)), { recursive: true })
      await fs.writeFile(path.join(tmpDir, p), c, 'utf8')
    }
    const { stdout, stderr } = await execFile('npx', ['vue-tsc', '--noEmit'], {
      cwd: tmpDir, timeout: timeoutMs, maxBuffer: 1024 * 1024,
    })
    const issues = parseVueTscOutput(stdout + stderr).slice(0, 3)  // cap 3
    validationCache.set(cacheKey, issues)
    return issues
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}
// validationCache: 进程级 LRU Map<string, Issue[]>，cap 50，缺口 #10
function parseVueTscOutput(out: string): Issue[] {
  // 形如 "src/App.vue(12,5): error TS2345: ..." → {title:'src/App.vue:12', detail:'TS2345 ...'}
  return [...out.matchAll(/^(.+?)\((\d+),\d+\):\s*(error|warning)\s*(.+)$/gm)]
    .map(m => ({ title: `${m[1]}:${m[2]}`, detail: m[4] }))
}
```

### 9.3 VueBuilder（vue-output §5.6，缺口 #6）

```ts
// infra/vue-builder/builder.ts
export async function buildVueProject(
  files: VueProjectFiles, dataJson: string, opts: { timeoutMs?: number } = {}
): Promise<Buffer> {  // 返回 dist.zip
  const timeoutMs = opts.timeoutMs ?? 60_000
  const tmpDir = path.join(os.tmpdir(), `vue-build-${Date.now()}-${rand()}`)
  try {
    await fs.mkdir(tmpDir, { recursive: true })
    await injectTrustedTemplate(tmpDir)
    // LLM 业务文件
    for (const [p, c] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(tmpDir, p)), { recursive: true })
      await fs.writeFile(path.join(tmpDir, p), c, 'utf8')
    }
    // 权威 data.json 拷进 src/data/（缺口 #18）
    await fs.mkdir(path.join(tmpDir, 'src/data'), { recursive: true })
    await fs.writeFile(path.join(tmpDir, 'src/data/data.json'), dataJson, 'utf8')
    // vite build
    await execFile('npx', ['vite', 'build', '--outDir', 'dist'], { cwd: tmpDir, timeout: timeoutMs })
    return await zipDir(path.join(tmpDir, 'dist'))
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}

export async function zipSource(files: VueProjectFiles): Promise<Buffer> {
  // 受信模板 + LLM 业务文件打包成 source.zip（可二次开发）
}
```

### 9.4 applyVueFileEdits（vue-output §5.3，组件级补丁）

```ts
// domain/vue/vue-edit-applier.ts
export function applyVueFileEdits(
  files: VueProjectFiles, edits: VueFileEdit[]
): { ok: boolean; files: VueProjectFiles; applied: number; failed: VueFileEdit[] } {
  const next = { ...files }
  const failed: VueFileEdit[] = []
  let applied = 0
  for (const e of edits) {
    const content = next[e.fileName]
    if (content == null) { failed.push(e); continue }
    const occurrences = content.split(e.find).length - 1
    if (occurrences !== 1) { failed.push(e); continue }  // ★ 唯一匹配才替换
    next[e.fileName] = content.replace(e.find, e.replace)
    applied++
  }
  return { ok: failed.length === 0, files: next, applied, failed }  // 原子性：失败的不改
}
```

---

## 10. API 契约：REST + SSE（含事件 payload schema）

（填缺口 #4——new-arch 附录 D 只列 14 事件名，本节给每个 payload 的 TS schema。Base `/api/v1`，全过 principal 中间件）

### 10.1 REST 端点（new-arch 附录 D + vue-output export 扩展）

| Method | Path | Body/Query | 返回 |
|---|---|---|---|
| POST | `/sessions/:dashboardId/enter` | — | snapshot（§10.5） |
| POST | `/sessions/:dashboardId/leave` | — | 204 |
| POST | `/sessions/:dashboardId/messages` | `{text, attachments}` | 202（异步） |
| POST | `/sessions/:dashboardId/messages/:id/answers` | `{answers}` | 202 |
| POST | `/sessions/:dashboardId/options/:optionId` | — | 202 |
| GET | `/dashboards` | — | `Dashboard[]` |
| POST | `/dashboards` | `{name}` | `Dashboard` |
| POST | `/dashboards/:id/rename` | `{name}` | `Dashboard` |
| DELETE | `/dashboards/:id` | — | 204 |
| POST | `/dashboards/:id/cover` | `{dataUrl}` | `{coverUrl}` |
| POST | `/dashboards/:id/upload` | multipart | `{url}`（缺口 #22） |
| GET | `/dashboards/:id/versions` | — | `Version[]` |
| GET | `/dashboards/:id/versions/:vid/export` | `?format=zip\|dist` | zip 附件（缺口：旧 HTML 下载废弃） |
| POST | `/dashboards/:id/versions/:vid/rollback` | — | `Version`（新建版本） |
| POST | `/dashboards/:id/versions/current` | `{versionId}` | `Dashboard` |
| GET/PUT | `/settings` | `ModelSettings` | 同 |
| POST | `/model-gateway/probe` | `{apiBase,apiKey,model}` | `{ok, supportsVision}` never throws |
| GET/PUT | `/data-sources` | `McpDataSource[]` | 同 |
| POST | `/data-sources/probe` | `{...}` | `{ok}` |
| GET/PUT | `/publish-config` | `PublishConfig` | 同 |
| POST | `/dashboards/:id/publish` | — | 异步（publishProgress 事件） |
| GET | `/quota` | — | `{used, max}` |
| GET | `/manifest` | — | `FlowManifest`（缺口 #23，graph 拓扑给前端） |
| GET | `/sessions/:dashboardId/events` | `Last-Event-ID` header | SSE 流 |

### 10.2 错误模型（new-arch §5.4）
```ts
interface ApiError { code: 'QUOTA_EXCEEDED'|'NOT_FOUND'|'LLM_FAILURE'|'UNAUTHORIZED'|'VALIDATION'|'INTERNAL'; message: string; detail?: string }
// HTTP 状态：401 UNAUTHORIZED / 404 NOT_FOUND / 429 QUOTA / 400 VALIDATION / 500 INTERNAL
```

### 10.3 SSE 事件 payload schema（填缺口 #4 核心）

```ts
// 所有事件：SSE id=<seq>, event=<type>, data=<JSON>
// seq 来自 events 表，Last-Event-ID 补发 seq > id 的

interface PreviewReadyPayload {
  versionId: string; url: string;      // 静态托管 URL（/preview/.../project/index.html 或 repl 入口）
  files: VueProjectFiles               // ★ vue-output：前端 @vue/repl 加载
}
interface PreviewBuildingPayload {
  files: VueProjectFiles               // 增量累积集（每个 ===FILE=== 完成推一次）
  stage: 'skeleton'|'filling'         // 骨架/填充阶段
}
interface StagePayload { stageId: 'planner'|'match'|'fetch'|'coder'|'check'|'repair'|'finish'; status: 'active'|'done'|'failed' }
interface StepPayload { nodeId: string; action: string; at: number; reset?: boolean }  // reset=新一轮清旧轨迹
interface IssuePayload { issues: Issue[] }
interface BlockerPayload { issueIds: Issue[]; options: CardOption[] }  // 人机协同卡片
interface CardOption { optionId: string; label: string; kind: 'rollback'|'demo-data'|'retry'|'manual' }
interface VersionAddedPayload { version: Version; url: string; files: VueProjectFiles }
interface RunStatusPayload { status: 'idle'|'running'|'suspended'|'blocked'; awaiting?: SuspendTag }
interface DashboardUpdatedPayload { dashboard: Dashboard }
interface AssistPayload { ... }        // 协助流（确定性清洗兜底）
interface GraphPayload { manifest: FlowManifest; current: string|null; nodeStatus: Record<string,'pending'|'active'|'done'|'failed'>; awaiting: SuspendTag|null }
interface PublishProgressPayload { stage: 'uploading'|'serving'|'success'|'failed'; message: string; publicUrl?: string }
interface MessagePayload { message: ChatMessage }
// 14 事件类型 = message|messageUpdated|stage|step|issue|blocker|previewReady|previewBuilding|versionAdded|runStatus|dashboardUpdated|assist|graph|publishProgress
```

### 10.4 ChatMessage 五型 payload（缺口 #13）
```ts
type ChatMessage =
  | { id, sessionId, kind:'user', seq, payload:{ text, attachments }, createdAt }
  | { id, sessionId, kind:'agent', seq, payload:{ text, nodeId }, createdAt }
  | { id, sessionId, kind:'clarification', seq, payload:{ questions: ClarificationQ[], messageId }, createdAt }
  | { id, sessionId, kind:'problem', seq, payload:{ issueIds: Issue[], options: CardOption[] }, createdAt }
  | { id, sessionId, kind:'system', seq, payload:{ text }, createdAt }
interface ClarificationQ { id: string; text: string; recommended?: string; options?: string[] }
```

### 10.5 snapshot（enter 返回，工作台初始全量）
```ts
interface WorkbenchSnapshot {
  dashboard: Dashboard; currentVersion: Version | null
  messages: ChatMessage[]; versions: Version[]
  previewFiles: VueProjectFiles | null  // 当前版本的工程（@vue/repl 加载）
  graph: GraphPayload | null; runStatus: RunStatusPayload
}
```

### 10.6 previewBuilding 节流（缺口 #15）
`previewBuilding` 携带 `files`（多 KB），节流 600ms（同 LLM 进度节流策略），且仅当文件数变化时推。

### 10.7 SSE 鉴权（缺口 #16）
GET `/events` 是长连接无 body。principal 通过 query param `?token=` 或 cookie 解析（AuthResolver 实现支持 `req.query`/`req.headers.cookie`）。连接建立后绑定 accountId，事件按 accountId + sessionId 过滤。

---

## 11. 客户端预览：@vue/repl 集成

（填缺口 #11——vue-output 只给流程图，本节给 useReplStore/offlineAssets 的实现规格）

### 11.1 useReplStore（`client/src/components/preview/useReplStore.ts`）

```ts
import { ReplStore } from '@vue/repl'  // ★ 实际 API 以 @vue/repl 文档为准，这里给契约

export function useReplStore(files: Ref<VueProjectFiles>) {
  // 1. 离线 importMap：vue（@vue/repl 内置）+ echarts（blob URL）
  const importMap = createOfflineImportMap()  // §11.2
  // 2. 初始化 Store：mainFile = 'src/App.vue'
  const store = new ReplStore({
    serializedFiles: serializeForRepl(files.value),
    mainFile: 'src/App.vue',
    importMap,
  })
  // 3. watch files → setFiles 增量重编译（@vue/repl 自动重编译依赖项）
  watch(files, (next) => {
    store.setFiles(serializeForRepl(next), 'src/App.vue')
  }, { deep: false })  // 浅比较：整个 Map 引用变才触发（服务端每次推新 Map）
  onUnmounted(() => revokeOfflineAssets())  // 回收 blob URL
  return store
}

// @vue/repl 的文件格式：'\n\n' 分隔的 "文件名\n内容" 串，或对象（依版本）
function serializeForRepl(files: VueProjectFiles): string {
  return Object.entries(files).map(([k, v]) => `${k}\n${v}`).join('\n\n')
}
```

### 11.2 offlineAssets（`client/src/components/preview/offlineAssets.ts`，零 CDN）

```ts
import echartsEsmText from './echarts.esm.min.js?raw'  // 本地 ESM（~1MB，从 echarts@5 npm 包提取）

let blobUrl: string | null = null
export function createOfflineImportMap(): ImportMap {
  if (!blobUrl) {
    const blob = new Blob([echartsEsmText], { type: 'text/javascript' })
    blobUrl = URL.createObjectURL(blob)
  }
  return { imports: { echarts: blobUrl } }  // vue 由 @vue/repl 内置提供
}
export function revokeOfflineAssets() {
  if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null }
}
```

**退路**（vue-output §7.4，缺口 #11 边界）：若 blob URL 在 srcdoc iframe 失效（origin 继承），改用 @vue/repl 的 `previewOptions.headHTML` 注入 `<script>` 设 `window.echarts` 全局，coder prompt 切换为"用 `window.echarts` 不用 import"。此退路需 prompt 配合（coder.vue.system.md 带环境探测指令）。

### 11.3 PreviewPanel.vue 改造
```vue
<script setup lang="ts">
import { Sandbox } from '@vue/repl'  // 实际导入路径以 @vue/repl 版本为准
const props = defineProps<{ files: VueProjectFiles | null }>()
const replStore = computed(() => props.files ? useReplStore(toRef(props, 'files')) : null)
</script>
<template>
  <Sandbox v-if="replStore" :store="replStore" :previewOptions="{ ... }" />
  <EmptyState v-else />  <!-- 无产物占位 -->
</template>
```

### 11.4 session store 的 previewFiles 累积（`stores/session.ts`）
```ts
const previewFiles = ref<VueProjectFiles | null>(null)
// previewBuilding 事件 → previewFiles.value = e.files（每次覆盖为最新累积集）
// previewReady 事件 → previewFiles.value = e.files（最终）
// 离开 dashboard → previewFiles.value = null
```

**内存压力**（缺口 #11）：VueProjectFiles 是多文件 Map，每次 chunk 全量替换。大屏典型 < 50KB，可接受；无需 cap。

### 11.5 @vue/repl 不兼容项的 prompt 约束（缺口 #20）
coder.vue.system.md 明确禁止：SCSS（用纯 CSS 或 `<style scoped>`）、`import.meta.glob`、`?raw` 后缀、SSR-only API。check 节点的 vue-tsc 校验会捕获部分（如类型错），其余靠 prompt 自律 + fullrewrite 兜底。

---

## 12. 基础设施层：存储、模型网关、checkpoint

### 12.1 SQLite repo（`infra/db/repos/`）
每实体一个 repo 文件，全部方法带 `accountId` 参数（隔离）。示例：
```ts
// infra/db/repos/version-repo.ts
export const versionRepo = {
  list(dashboardId: string): Version[],
  insert(accountId: AccountId, v: NewVersion): Version,
  setCurrent(accountId: AccountId, dashboardId: string, versionId: string): void,
  getWithProject(accountId: AccountId, versionId: string): { version: Version; projectPath: string | null }
  // 所有方法prepared statement，accountId 作为查询条件（防越权）
}
```

### 12.2 模型网关（`infra/llm/gateway.ts`，从 demo 迁入，业务无关）
- OpenAI 兼容 `chat/completions`，超时/重试，probe（chat + 1px vision 探针）
- `extractJson(text)` / `extractVueProjectText(text)`（纯文本提取，不含解析）
- provider 错误码大白话映射
- **不引入 LangChain model 抽象**（ADR-006）：节点是普通 async，裸调 gateway

### 12.3 FsCheckpointer（`infra/checkpoint/fs-checkpointer.ts`，new-arch §五）
继承 `BaseCheckpointSaver`（5 个 async 方法：getTuple/list/put/putWrites/deleteThread）。
- 存 `data/checkpoints/<thread_id>.json`（**隔离区，黑盒**，业务代码不查它，只经 graph.stream/invoke）
- 唯一桥梁：`Session.id = thread_id`
- 三铁律②③的落地：put 抛错上传播（不设指针）；deleteThread 删 checkpoint 文件

---

## 13. 受信工程模板

（填缺口 #6——vue-output §7.3 只给表格，本节给每个文件的具体内容规格。这些文件是 `infra/vue-builder/templates/` 和 `infra/vue-validator/templates/` 的内容源）

**原则**：LLM 只产 `src/` 下业务文件（App.vue / components / composables 业务部分），工程脚手架由系统注入，避免依赖地狱。

### 13.1 `package.json`（受信，固定依赖）
```json
{
  "name": "generated-dashboard",
  "private": true, "version": "0.0.0",
  "scripts": { "dev": "vite", "build": "vite build", "preview": "vite preview" },
  "dependencies": { "vue": "^3.4.0", "echarts": "^5.5.0" },
  "devDependencies": { "vite": "^5.0.0", "@vitejs/plugin-vue": "^5.0.0", "typescript": "^5.4.0", "vue-tsc": "^2.0.0" }
}
```
**版本钉死**：避免 LLM 产出随意版本导致构建漂移。模板升级 = 发版事件，缓存键失效。

### 13.2 `vite.config.ts`
```ts
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'path'
export default defineConfig({
  plugins: [vue()],
  base: './',                  // 相对路径，兼容静态部署任意子路径
  resolve: { alias: { '@': resolve(__dirname, 'src') } },
  build: { outDir: 'dist', assetsInlineLimit: Infinity }  // 资源内联（离线自包含）
})
```

### 13.3 `tsconfig.json`
```json
{
  "compilerOptions": {
    "target": "ES2020", "module": "ESNext", "moduleResolution": "bundler",
    "strict": true, "jsx": "preserve", "isolatedModules": true,
    "lib": ["ES2020", "DOM", "DOM.Iterable"],
    "paths": { "@/*": ["./src/*"] },
    "types": ["vite/client"]
  },
  "include": ["src/**/*.ts", "src/**/*.vue"]
}
```

### 13.4 `index.html`
```html
<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta name="viewport" content="width=1920, initial-scale=1">
<title>数据大屏</title></head>
<body><div id="app"></div>
<script type="module" src="/src/main.ts"></script></body></html>
```

### 13.5 受信 composables（`src/composables/`）
- `useScaleFit.ts`：1920×1080 舞台等比缩放（从 client 迁移，`transform: scale(s)` + ResizeObserver）
- `useDashboardData.ts`：`import data from '../data/data.json'; export const D = data`（统一数据入口）

### 13.6 `src/lib/chart-adapters.ts`
从 `designs/charts-visual-edit/demo/chart-adapters.js` 迁入，转 TS ESM。导出 `renderBar/renderLine/renderPie/renderGauge/renderStatCard/renderMap`，coder 产出的图表组件统一 `import { renderBar } from '@/lib/chart-adapters'`。LLM 只产声明（图表类型 + 字段映射），不写完整 echarts option。

### 13.7 `src/theme/dark-dashboard.ts`
从 `designs/charts/themes/dark-dashboard.js` 迁入，`export const theme = {...}`，main.ts 调 `echarts.registerTheme('dark-dashboard', theme)`。

---

## 14. 横切：鉴权、密钥、可观测、配置

### 14.1 鉴权与隔离（new-arch §8.1，落地）
- `middleware/principal.ts`：每个请求经 `AuthResolver.resolve(req)` 得 `Principal`，注入 `req.principal`
- 所有 repo / ArtifactStore 方法首参 `accountId`，从 `req.principal.accountId` 取
- artifact 路径 `<accountId>/...` 强制 tenant 前缀（路径穿越防护：校验 accountId 不含 `../`）

### 14.2 密钥保管（治 demo D4 明文）
- model_settings.api_key / mcp_data_sources.creds / publish_configs.secret_key → **存 cipher 列**（AES-256-GCM）
- 主密钥来源：env `APP_SECRET`（生产）/ 开发期固定值（演示）
- 加解密在 `infra/db/crypto.ts`，repo 层透明加解密（业务层只见明文）

### 14.3 可观测性
- 事件溯源：`events` 表 append-only，SSE `id=<seq>`，Last-Event-ID 补发（已落 schema）
- graph manifest：`GET /manifest` 给前端 LoopGraphPanel 画拓扑 + 节点状态（previewReady/GraphPayload 带 current/awaiting）

### 14.4 配置（`src/config.ts`，填缺口 #26）
```ts
export const config = {
  port: Number(process.env.PORT) ?? 8787,
  dataDir: process.env.DATA_DIR ?? path.resolve('data'),
  appSecret: process.env.APP_SECRET!,           // 必填（密钥加密）
  authResolver: process.env.AUTH_MODE ?? 'local', // local|aksk|oidc
  vueCheckTimeout: Number(process.env.VUE_CHECK_TIMEOUT) ?? 30_000,
  viteBuildTimeout: Number(process.env.VITE_BUILD_TIMEOUT) ?? 60_000,
  coderMaxTokens: Number(process.env.CODER_MAX_TOKENS) ?? 64_000,  // ★缺口 #26：从 32000 提到 64000
  // 节点超时见 §5.5
}
```

---

## 15. 缺口裁决清单（26 项）

（审计发现的两份设计文档规格缺口，本文逐一裁决的索引）

| # | 缺口 | 裁决位置 |
|---|---|---|
| 1 | defineFlow → StateGraph 适配器零代码 | §5（完整算法 + makeLanggraphNode） |
| 2 | refs.vueProject 不存于 contract；多文件 ArtifactWriter | §4.3 + §6.1 + §8.2（JSON.stringify + writer 内部 parse 逐文件写） |
| 3 | versions.html_path NOT NULL 与 Vue 目录矛盾 | §7.2（改 project_path，可空） |
| 4 | 14 SSE 事件 payload 零 schema | §10.3（全部 TS schema） |
| 5 | StreamingFileCollector 只有状态图 | §9.1（完整 TS 实现） |
| 6 | 受信模板只有表格 | §13（7 个文件具体内容） |
| 7 | §7.1 typed channels 过时（htmlSize） | §6.1（CoderOutput.fileCount + artifacts 机制） |
| 8 | edit.ts 图未定义 | §6.3（editCoder→editCheck→editFinish 拓扑） |
| 9 | FetchOutput 缺 dataBlock/dataFile | §6.1（走 artifacts，不进 channel） |
| 10 | vue-tsc/vite 缓存无 store | §7.4（进程级 LRU Map，cap 50） |
| 11 | useReplStore 无实现 | §11（完整规格 + offlineAssets + Sandbox） |
| 12 | prompts/ 位置未定 | §1（`server/src/prompts/`） |
| 13 | Issue/MatchModule 等类型未定义 | §3（domain.ts 全部） |
| 14 | snapshotGraphState/buildMemoryBlock 签名 | §10.5 + §6（graph state 即 channel snapshot） |
| 15 | previewBuilding 节流 | §10.6（600ms + 文件数变才推） |
| 16 | SSE 长连接鉴权 | §10.7（query token / cookie） |
| 17 | .codegen.json schema | §3 CodegenMeta + §7.2 codegen_meta 列 |
| 18 | data.json 双位置 + Windows 软链 | §8.1（拷贝非软链） |
| 19 | npx 可用性/node 版本 | §14.4（构建时校验 node ≥ 20，npx 随 npm） |
| 20 | @vue/repl 不兼容项 prompt 约束 | §11.5（禁 SCSS/glob/?raw） |
| 21 | cover.png 生成触发 | （决议：check 节点截图成功后存为 cover，否则用 stub） |
| 22 | uploads 端点缺失 | §10.1（POST /dashboards/:id/upload） |
| 23 | manifest 投递 | §4.5 + §10.1（GET /manifest，gen:manifest 静态生成） |
| 24 | Principal/AuthResolver 类型 | §3（完整定义） |
| 25 | Vue 工具层归属 | §1（parser/applier → domain；validator/builder → infra） |
| 26 | 配置项缺 VUE_CHECK_TIMEOUT 等 | §14.4（config.ts 全列） |

**结构性张力裁决**：
- **TENSION A**（vue-output 写在 loop-adapter 上，new-arch 禁 loop-adapter）：§2 统一目录把所有 vue-output 模块重映射到 new-arch 四层（graph/nodes、services、domain/vue、infra/vue-*）。
- **TENSION B**（new-arch 双节点契约定义）：§4 裁决 contract.ts（defineNode/defineFlow）为真源，§7.1-7.5 裸 LangGraph 是编译产物，§5 给出编译适配器。

---

## 附录：与现有 demo 代码的关系（ADR-005：不继承）

现有 `server/src`（orchestrator.ts / loop-adapter/ / store.ts JSON / loop-engine 自研）是随机生成的演示页面，**不作为目标系统的代码基础**，仅以下资产被迁移复用：

| 现有资产 | 目标系统里的角色 |
|---|---|
| `server/src/gateway.ts` | 迁入 `infra/llm/gateway.ts`（业务无关，可复用） |
| `server/src/mcp.ts` | 迁入 `infra/mcp/`（MCP 取数，业务无关） |
| `designs/charts-visual-edit/demo/chart-adapters.js` | 迁入 `domain/vue/chart-adapters.ts`（§13.6） |
| `designs/charts/themes/dark-dashboard.js` | 迁入受信模板 `src/theme/`（§13.7） |
| `client/src/composables/useScaleFit`（若有） | 迁入受信模板 `src/composables/`（§13.5） |
| `loop-engine/`（自研 558 行） | **不继承**——目标用 LangGraph（ADR-001） |
| `orchestrator.ts` / `loop-adapter/` | **不继承**——目标四层架构重新组织（ADR-005） |

其余 demo 代码（store.ts JSON 持久化、HTML 直出链路、chart-runtime.js 注入等）**全部废弃**，目标系统从 §1-§14 规格从零实现。




