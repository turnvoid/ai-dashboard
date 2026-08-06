> ⚠️ **SUPERSEDED** — 本篇已整合进 [../DESIGN.md](../DESIGN.md)，仅作历史模块详解保留。

# 双端契约设计

> AI 大屏生成工作台 · 设计文档 · 第 04 篇
> 关联：[00-overview](00-overview.md)（契约优先是原则1）、[01-orchestration](01-orchestration.md)（事件来源）、[05-client](05-client.md)（事件消费方）
> 本篇讲透客户端与服务端如何对话：REST 指令、SSE 事件流、错误模型、断线续传。

---

## 一、它解决什么问题（设计哲学）

大屏生成是**异步长流程**（数分钟），期间有进度、阶段、挂起、产物增量。客户端与服务端的通信必须匹配这个本质——**不能是"请求-响应"同步模型**。

### 1.1 哲学：事件驱动（指令即发即返，结果靠事件推回）

```
客户端发指令（REST POST）→ 服务端立即返 202（"收到了，在处理"）
                          ↓
                    服务端异步推进，通过 SSE 推事件
                          ↓
客户端订阅 SSE → 收到事件 → 更新 store → UI 自动响应
```

**为什么不是 WebSocket**：SSE 单向推送够用（客户端→服务端用 REST）；SSE 走 HTTP，支持 Last-Event-ID 断线续传、自动重连、15s 心跳；WebSocket 双向但重连/续传复杂度高。

**为什么不是轮询**：生成分分钟级，轮询既慢又浪费；SSE 实时推送，进度粒度细到"LLM 已生成 2340 字"。

### 1.2 哲学：契约唯一定义，类型单向流动

（[00-overview](00-overview.md) 原则1）业务类型 + 事件 payload 唯一定义在 `client/src/types/` 和 `client/src/api/client.ts` 的 ClientEventMap。服务端 `import type` 原样引用，**禁止改名**。编译器替我们守两端一致性。

---

## 二、REST 指令（客户端→服务端）

所有指令走 REST，立即返回（202 异步 / 200 同步），结果通过 SSE 事件推回。

| Method | Path | Body/Query | 返回 | 说明 |
|---|---|---|---|---|
| POST | `/sessions/:dashboardId/enter` | — | snapshot | 进入工作台，返回初始全量（§五） |
| POST | `/sessions/:dashboardId/leave` | — | 204 | 离开（后台任务继续） |
| POST | `/sessions/:dashboardId/messages` | `{text, attachments}` | 202 | 发消息触发生成/edit |
| POST | `/sessions/:dashboardId/messages/:id/answers` | `{answers}` | 202 | 回答澄清 |
| POST | `/sessions/:dashboardId/options/:optionId` | — | 202 | 选问题卡片选项（触发恢复） |
| GET | `/dashboards` | — | `Dashboard[]` | 首页列表 |
| POST | `/dashboards` | `{name}` | `Dashboard` | 新建 |
| POST | `/dashboards/:id/rename` | `{name}` | `Dashboard` | 改名 |
| DELETE | `/dashboards/:id` | — | 204 | 删除（级联清产物） |
| POST | `/dashboards/:id/cover` | `{dataUrl}` | `{coverUrl}` | 设封面 |
| POST | `/dashboards/:id/upload` | multipart | `{url}` | 上传附件（复刻参考图） |
| GET | `/dashboards/:id/versions` | — | `Version[]` | 版本列表 |
| GET | `/dashboards/:id/versions/:vid/export` | `?format=zip\|dist` | zip 附件 | 导出工程/构建产物 |
| POST | `/dashboards/:id/versions/:vid/rollback` | — | `Version` | 回退=新建版本 |
| POST | `/dashboards/:id/versions/current` | `{versionId}` | `Dashboard` | 切当前版本 |
| GET/PUT | `/settings` | `ModelSettings` | 同 | 模型设置 |
| POST | `/model-gateway/probe` | `{apiBase,apiKey,model}` | `{ok,supportsVision}` | 探测（never throws） |
| GET/PUT | `/data-sources` | `McpDataSource[]` | 同 | 数据源 |
| POST | `/data-sources/probe` | `{...}` | `{ok}` | 探测数据源 |
| GET/PUT | `/publish-config` | `PublishConfig` | 同 | 发布配置 |
| POST | `/dashboards/:id/publish` | — | 异步 | 发布（publishProgress 事件） |
| GET | `/quota` | — | `{used,max}` | 配额 |
| GET | `/manifest` | — | `FlowManifest` | 流程拓扑给前端画图 |
| GET | `/sessions/:dashboardId/events` | `Last-Event-ID` header | SSE 流 | 事件流（§三） |

Base path `/api/v1`，所有路由经 principal 中间件（[06-infra](06-infra.md) §鉴权）。

### 设计决策
- **指令幂等性**：messages/options 类指令可重复发送（服务端按 seq/messageId 去重）
- **探测端点 never throws**：probe 类端点即使失败也返 `{ok:false, message}`，不抛 500（客户端用它判断配置是否有效，抛错无意义）
- **导出双格式**：`?format=zip`（源码可二次开发）/ `?format=dist`（vite build 可部署），取代 demo 的单 HTML 下载

---

## 三、SSE 事件流（服务端→客户端）

### 3.1 传输机制
- `GET /sessions/:dashboardId/events` 建立 SSE 长连接
- 每事件：`id: <seq>\nevent: <type>\ndata: <JSON>\n\n`
- 15s 心跳（`:keepalive` 注释行）
- **Last-Event-ID 续传**：客户端断线重连带 `Last-Event-ID: <seq>` header，服务端从 events 表补发 `seq > id` 的事件（依赖 events 表 UNIQUE(session_id, seq)，[03-storage](03-storage.md) §3.2）

### 3.2 设计：事件溯源（events 表 append-only）
所有 SSE 事件先写 events 表（append-only，seq 单 session 递增），再广播。重启后从 events 表恢复 seq 计数器。这让事件可补发、可审计、断线不丢。

### 3.3 SSE 鉴权
GET 长连接无 body。principal 通过 query `?token=` 或 cookie 解析。连接绑定 accountId，事件按 accountId + sessionId 过滤。

---

## 四、14 种事件 payload schema

（这是契约的核心——每个事件给 TypeScript schema，客户端 store 按它更新状态）

### 4.1 生成流相关
```ts
// 大屏预览就绪（最终）
interface PreviewReadyPayload {
  versionId: string
  url: string                    // 静态托管 URL
  files: VueProjectFiles         // ★ @vue/repl 加载用（[02-output] 产物）
}
// 大屏构建中（增量，每文件完整推一次）
interface PreviewBuildingPayload {
  files: VueProjectFiles         // 累积文件集（覆盖式）
  stage: 'skeleton' | 'filling'  // 骨架/填充阶段
}
// 阶段切换（planner→match→...→finish）
interface StagePayload {
  stageId: 'planner'|'match'|'fetch'|'coder'|'check'|'repair'|'finish'
  status: 'active'|'done'|'failed'
}
// 执行轨迹（节点动作流，新一轮首条带 reset=true 清旧轨迹）
interface StepPayload { nodeId: string; action: string; at: number; reset?: boolean }
// check 发现的问题
interface IssuePayload { issues: Issue[] }
// 人机协同卡点（挂起时推，渲染问题卡片）
interface BlockerPayload { issueIds: Issue[]; options: CardOption[] }
interface CardOption { optionId: string; label: string; kind: 'rollback'|'demo-data'|'retry'|'manual' }
```

### 4.2 状态与版本
```ts
// 流程状态
interface RunStatusPayload { status: 'idle'|'running'|'suspended'|'blocked'; awaiting?: SuspendTag }
// 新版本（commit 后）
interface VersionAddedPayload { version: Version; url: string; files: VueProjectFiles }
// 大屏卡片更新（状态/封面变）
interface DashboardUpdatedPayload { dashboard: Dashboard }
// 流程图（给 LoopGraphPanel 画拓扑 + 节点状态）
interface GraphPayload {
  manifest: FlowManifest
  current: string | null
  nodeStatus: Record<string, 'pending'|'active'|'done'|'failed'>
  awaiting: SuspendTag | null
}
```

### 4.3 对话与协助
```ts
// 新消息/消息更新
interface MessagePayload { message: ChatMessage }
// 协助流（确定性清洗兜底）
interface AssistPayload { ... }
```

### 4.4 发布
```ts
interface PublishProgressPayload {
  stage: 'uploading'|'serving'|'success'|'failed'
  message: string
  publicUrl?: string
}
```

### 4.5 节流策略
- `previewBuilding` 携带 files（多 KB）：节流 600ms，且仅当文件数变化时推（避免每个 chunk 都推）
- `step` 进度：节流 600ms（LLM 流式生成字数进度高频，合并推送）
- 其他事件：即时推

---

## 五、WorkbenchSnapshot（enter 返回的全量初始态）

进入工作台时，客户端需要一次性拿到当前全量状态（不是靠事件慢慢攒）。snapshot 是这些的聚合：

```ts
interface WorkbenchSnapshot {
  dashboard: Dashboard
  currentVersion: Version | null
  messages: ChatMessage[]            // 对话历史
  versions: Version[]                // 版本列表
  previewFiles: VueProjectFiles | null  // 当前版本工程（@vue/repl 加载）
  graph: GraphPayload | null         // 流程图状态
  runStatus: RunStatusPayload        // 运行态
}
```

**设计**：snapshot 与增量事件互补。enter 拿全量打底，后续靠事件增量更新。这是"初始全量 + 后续增量"的标准模式，避免客户端从零攒状态。

---

## 六、ChatMessage 五型（对话区数据）

```ts
type ChatMessage =
  | { id, sessionId, kind:'user',      seq, payload:{ text, attachments }, createdAt }
  | { id, sessionId, kind:'agent',     seq, payload:{ text, nodeId }, createdAt }
  | { id, sessionId, kind:'clarification', seq, payload:{ questions: ClarificationQ[], messageId }, createdAt }
  | { id, sessionId, kind:'problem',   seq, payload:{ issueIds: Issue[], options: CardOption[] }, createdAt }
  | { id, sessionId, kind:'system',    seq, payload:{ text }, createdAt }

interface ClarificationQ { id: string; text: string; recommended?: string; options?: string[] }
```

**设计**：五型联合而非五张表。对话消息本质是时序流（seq 排序），五型 payload 形态不同但生命周期一致，用 kind 区分 + JSON payload 最简。问题卡片（problem 型）的 options 与 BlockerPayload.options 共享 CardOption 类型——**问题处理卡片（chat.activeProblem.options）与右栏卡点行动区渲染同一组 option id**，都调 POST /options。

---

## 七、错误模型

```ts
interface ApiError {
  code: 'QUOTA_EXCEEDED'|'NOT_FOUND'|'LLM_FAILURE'|'UNAUTHORIZED'|'VALIDATION'|'INTERNAL'
  message: string
  detail?: string
}
```

HTTP 状态映射：401 UNAUTHORIZED / 404 NOT_FOUND / 429 QUOTA_EXCEEDED / 400 VALIDATION / 500 INTERNAL。

**设计**：统一错误中间件（middleware/error）。所有路由抛错被它捕获，转成 ApiError 响应。客户端按 code 决定 UI（如 QUOTA_EXCEEDED 弹配额提示，UNAUTHORIZED 跳登录）。LLM_FAILURE 不抛 500 而是走 SSE 事件（生成中的 LLM 失败是业务态不是请求失败）。

---

## 八、与其他模块的集成

| 集成点 | 协作模块 | 如何集成 |
|---|---|---|
| 事件来源 | 编排层 [01](01-orchestration.md) | 节点 ctx.report → 翻译成 SSE 事件；interrupt → blocker 事件 |
| 事件持久化 | 存储 [03](03-storage.md) | 事件先写 events 表再广播；Last-Event-ID 续传读 events 表 |
| 产物推送 | 产物层 [02](02-output.md) | previewBuilding/Ready 携带 VueProjectFiles（从节点产出） |
| 鉴权 | 基础设施 [06](06-infra.md) | principal 中间件注入 req.principal；SSE 长连接 query token |
| 客户端消费 | 客户端 [05](05-client.md) | api/http 订阅 SSE，按事件类型更新对应 store |

**关键集成原则**：API 层是"协议翻译器"——它把编排层的 ctx.report/interrupt 翻译成 SSE 事件，把 REST 指令翻译成编排层动作。它不含业务逻辑（分层原则），只做协议接入 + principal 解析。
