> ⚠️ **SUPERSEDED** — 本篇已整合进 [../DESIGN.md](../DESIGN.md)，仅作历史模块详解保留。

# 基础设施设计

> AI 大屏生成工作台 · 设计文档 · 第 06 篇
> 关联：[00-overview](00-overview.md)（分层原则4）、[01-orchestration](01-orchestration.md)（checkpoint）、[03-storage](03-storage.md)（DB/FS）
> 本篇讲透底层技术能力如何提供：模型网关、MCP 取数、FsCheckpointer、鉴权、密钥保管。

---

## 一、它解决什么问题（设计哲学）

基础设施层是四层架构的最底（[00-overview](00-overview.md) 原则4）。它把"与技术细节交互"的能力封装起来，上层只调接口不碰细节。

### 1.1 哲学：被上层依赖，不依赖上层
基础设施层不 import 上层任何模块。它提供能力（DB/LLM/FS/checkpoint），上层（services/nodes）调它。这保证换 SQLite→Postgres、换 LLM provider 只动本层，上层零改动。

### 1.2 哲学：裸调 LLM，不引框架抽象
模型网关直接调 OpenAI 兼容 API，**不引入 LangChain model 抽象**。节点是普通 async 函数，调 gateway.chatStream。

**为什么**：LangChain model 抽象带来依赖膨胀（core 4MB+）、调试黑盒、绑定框架发布节奏。本项目自己控制 prompt/重试/容错，框架抽象的收益不值得它的代价。

---

## 二、模型网关（infra/llm/）

### 2.1 职责
所有 LLM 调用的唯一入口，封装 OpenAI 兼容协议的脏活。

### 2.2 能力
- **chat/completions**：OpenAI 兼容调用
- **超时/重试**：可配置，默认重试 1 次
- **probe 真实探测**：chat 探针（发一句话测通）+ 1px vision 探针（发 1x1 图测多模态能力）
- **容错提取**：extractJson（从 LLM 回复提 JSON）、extractVueProjectText（提 ===FILE=== 文本）
- **错误大白话映射**：provider 错误码 → 中文提示（如 401→"Key 已过期"，429→"额度用完"）

### 2.3 能力画像（Capability Profile）
启动时探测得 `{chat: true, vision: false}`。流程据此分支：vision 相关环节（参考图精读、截图审查）有双路径（多模态/非多模态），运行期不会因"模型不会看图"而失败。

### 2.4 Vue 工程化后的扩展
新增 `extractVueProjectText`（提 ===FILE=== 文本，不含解析——解析在 domain/vue/）。gateway 只做"协议+提取"，不做"业务解析"。

---

## 三、MCP 取数（infra/mcp/）

### 3.1 职责
按 McpDataSource 配置连 MCP 服务，listTools/callTool，取真实业务数据。

### 3.2 四类认证
| auth_type | 用法 |
|---|---|
| none | 无认证 |
| bearer | Authorization: Bearer <token> |
| header | 自定义 header |
| hmac | HMAC 签名 |

凭据存 `mcp_data_sources.creds_cipher`（加密，§六）。

### 3.3 与流程的关系
fetch 节点调 mcp 取数，产出 dataBlock（取数规划文本）+ dataFile（data.json 全文），走 artifacts 外存。取数全失败 → suspend `datasource_down` 问用户。

---

## 四、FsCheckpointer（infra/checkpoint/）

### 4.1 职责
LangGraph checkpoint 的文件系统实现。这是编排引擎跨重启续跑的基础（[01-orchestration](01-orchestration.md) §七）。

### 4.2 设计：继承 BaseCheckpointSaver
实现 5 个 async 方法：`getTuple / list / put / putWrites / deleteThread`。

### 4.3 存储
`data/checkpoints/<thread_id>.json`。**隔离区，黑盒**——业务代码从不直接查它，只经 graph.stream/invoke。唯一桥梁：`Session.id = thread_id`。

### 4.4 为什么自研不用官方 SqliteSaver
- 保留人类可读 JSON（调试友好）
- 不引入 better-sqlite3 到 checkpoint（业务库已用，但 checkpoint 想保持独立演进）
- 官方标准扩展点（5 方法），自研可控

### 4.5 三铁律（[03-storage](03-storage.md) §1.2）
- **①**：put 前编排层已 serializeOutput，channel 里是路径引用不含产物全文
- **②**：put 抛错上传播；VersionService.commit 事务失败不更新指针
- **③**：deleteThread 删 checkpoint 文件；adapter 删 runtime 产物目录

---

## 五、鉴权与隔离（middleware/principal + 全链路 accountId）

### 5.1 设计：可插拔认证（AuthResolver）
不同部署形态注入不同 resolver：
| AUTH_MODE | resolver | 场景 |
|---|---|---|
| local | 固定 account（env） | 本地开发 |
| aksk | 解析 AKSK 凭据 → account | 生产单用户 |
| oidc | 解析 OIDC token → account | 未来多用户 |

### 5.2 全链路 accountId
- middleware 解析 `req.principal = { accountId }`
- 所有 repo / Storage 方法首参 accountId
- 文件路径强制 `<accountId>/` 前缀（tenant 隔离）
- 路径穿越防护：校验 accountId 不含 `../`、`\0`、`__proto__` 等

### 5.3 SSE 长连接鉴权
GET 长连接无 body，principal 通过 query `?token=` 或 cookie 解析（[04-api](04-api.md) §3.3）。连接绑定 accountId，事件按 accountId + sessionId 过滤。

---

## 六、密钥保管（治 demo 明文债）

### 6.1 现状债
demo 时代 API Key / MCP 凭据 / 发布密钥明文落 JSON 文件（`settings.json` 等），单用户演示形态，已 gitignore。

### 6.2 目标：加密存储
- model_settings.api_key / mcp_data_sources.creds / publish_configs.secret_key → **存 `_cipher` 列**（AES-256-GCM）
- 主密钥来源：env `APP_SECRET`（生产必填）/ 开发期固定值（演示）
- 加解密在 `infra/db/crypto.ts`，repo 层透明加解密（业务层只见明文）

### 6.3 为什么不直接 env 全部密钥
单用户多密钥（主模型 + 各角色模型 + 多数据源 + 发布配置）全塞 env 难管理。DB 存 cipher + 单主密钥（env）是平衡——密钥可 CRUD（UI 配置），主密钥一处控制。

---

## 七、vue-tsc / vite 子进程（infra/vue-validator/ + infra/vue-builder/）

### 7.1 为什么在 infra 层
这俩是"技术副作用"（spawn 子进程、临时目录、超时控制），按分层原则属基础设施。纯逻辑（解析/补丁/适配器）在 domain/。

### 7.2 vue-validator（校验，详见 [02-output](02-output.md) §六）
- `validateVueProject(files)` → 临时目录 + 注入受信模板 + `npx vue-tsc --noEmit` + 解析错误 + 缓存
- 超时 30s（env `VUE_CHECK_TIMEOUT`）
- 结果按文件 hash 缓存（进程级 LRU，cap 50）

### 7.3 vue-builder（构建，详见 [02-output](02-output.md) §八）
- `buildVueProject(files, dataJson)` → 临时目录 + 注入受信模板 + `npx vite build` + zip dist
- 超时 60s（env `VITE_BUILD_TIMEOUT`）
- 缓存按 versionId + 文件 hash

### 7.4 环境要求
- Node ≥ 20（npx 随 npm）
- vue-tsc / vite 通过受信 package.json 的 devDependencies 安装（不全局依赖）
- 离线场景：预装依赖到 npm cache，子进程用 `--offline`

---

## 八、配置（src/config.ts）

集中所有环境配置，避免散落：

```ts
export const config = {
  port: Number(process.env.PORT) ?? 8787,
  dataDir: process.env.DATA_DIR ?? path.resolve('data'),
  appSecret: process.env.APP_SECRET!,           // 必填（密钥加密主密钥）
  authMode: process.env.AUTH_MODE ?? 'local',   // local|aksk|oidc
  // 子进程超时
  vueCheckTimeout: Number(process.env.VUE_CHECK_TIMEOUT) ?? 30_000,
  viteBuildTimeout: Number(process.env.VITE_BUILD_TIMEOUT) ?? 60_000,
  // LLM
  coderMaxTokens: Number(process.env.CODER_MAX_TOKENS) ?? 64_000,
  // 节点超时见 [01-orchestration] §5.5
}
```

启动时校验必填项（如 APP_SECRET 缺失抛错），fail fast 不带病运行。

---

## 九、可观测性

### 9.1 事件溯源（已实现机制）
所有 SSE 事件 append-only 写 events 表，重启恢复 seq，Last-Event-ID 补发（[03-storage](03-storage.md) §3.2、[04-api](04-api.md) §3.2）。事件可审计、可回放。

### 9.2 流程图可视化
`GET /manifest` 返回 FlowManifest（流程拓扑），SSE graph 事件带 current/awaiting/nodeStatus。客户端 LoopGraphPanel 据此画流程图 + 节点状态色（[05-client](05-client.md) §五）。

### 9.3 日志
节点 execute 内的关键决策（如"选了模板 X"、"取数成功 N 条"）经 ctx.report 上报，成为执行轨迹（step 事件）。这些是排障的主要依据。

---

## 十、与其他模块的集成

| 集成点 | 上游（谁调 infra） | 说明 |
|---|---|---|
| 模型网关 | 编排层节点（planner/coder/check） | 裸调 chatStream，不引框架 |
| MCP 取数 | 编排层 fetch 节点 | listTools/callTool |
| FsCheckpointer | 编排层（经 LangGraph） | graph.stream/invoke 自动用 |
| vue-tsc | 编排层 check 节点 | validateVueProject |
| vite build | 领域层（导出/发布） | buildVueProject |
| DB repos | 领域层 services | 所有业务读写 |
| FS artifact | 领域层 + 编排层 ArtifactWriter | 产物落盘 |
| 鉴权 | API 层 middleware | 注入 principal |
| 密钥加解密 | DB repo 层 | 透明加解密 _cipher 列 |

**关键集成原则**：基础设施层是"能力提供者"，被动响应上层调用，不发起业务流程。所有副作用（子进程/文件/网络/加密）封装在此层，上层拿到的是干净的接口。
