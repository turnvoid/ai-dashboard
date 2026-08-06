# AI 大屏生成工作台 — 架构设计

> 文档遵循 arc42 骨架，融合 LangGraph ARCHITECTURE.md 的 LLM 专项章节与 KEP 生产就绪维度。
> 状态：设计稿，待评审
> 日期：2026-08-06
> 核心立场：**绿地重写。现有 demo 仅作需求参考（提供功能清单与领域知识），不作代码约束。**

---

## §0 文档信息

| 项 | 内容 |
|---|---|
| 文档版本 | 1.0 |
| 状态 | 设计稿，待评审 |
| 关联文档 | `langgraph-migration-design.md`（SUPERSEDED，技术调研仍有效）、`loop-engine-replacement-eval.md`（选型评估）、`architecture-roadmap.md`（被本文档取代） |

### 修订记录

| 版本 | 日期 | 变更 |
|---|---|---|
| 1.0 | 2026-08-06 | 初版：arc42 标准化，补齐背景/功能需求/验收/ADR/生产就绪 |

### 术语表

| 术语 | 含义 |
|---|---|
| 大屏（Dashboard） | 1920×1080 自包含 HTML 数据可视化页面 |
| 版本（Version） | 大屏的一次生成结果，可回退、发布、导出 |
| Session | 一次工作台会话，对应 LangGraph 的一个 thread |
| Account | 数据隔离边界（所有业务数据按 accountId 隔离） |
| Principal | 认证后的请求身份，业务层只认 `principal.accountId` |
| 节点（Node） | LangGraph 图中的一个执行步骤（如 planner/coder/check） |
| 挂起（Suspend/Interrupt） | 流程暂停等待用户输入（澄清/选择） |
| 产物（Artifact） | 生成的大屏 HTML、data.json、截图等大文件 |
| 三铁律 | 产物外存 / 原子提交 / 终态清理（见 §6.4） |

---

## §1 引言与目标

### 1.1 业务背景

**产品定位**：自然语言生成数据可视化大屏。用户描述需求，AI 生成 1920×1080 自包含 HTML 大屏，支持模板匹配、MCP 真实取数、视觉校验修复、多版本管理、发布。

**现状**：现有 demo 验证了产品想法（20 个功能点跑通），但积累了 14 项架构债，其中 4 项是结构性的、无法局部重构解决。

### 1.2 问题陈述（为什么绿地重写）

| 债 | 性质 | 为什么不能局部修 |
|---|---|---|
| D1 双运行时并存（orchestrator 3791 行 + loop-adapter 1319 行反向同步） | 结构性 | 两套内存表示互相同步，改任一侧都要记得同步另一侧 |
| D2 文件系统裸存无并发安全 | 结构性 | 换存储要改 store.ts 全部调用点 |
| D3 无用户隔离概念 | 结构性 | 引入隔离要改 index.ts + 所有数据访问层 |
| D6 executor 隐式契约（NodeOutput={[k]:unknown}） | 结构性 | 字段改名运行时才崩，要全链路类型化 |

**结论**：局部重构 = 在这些债上继续叠代码。绿地重写 = 抛弃 D1-D14，从干净架构起步，只继承 demo 验证过的正确设计（E1-E14，见 §12.2）。

### 1.3 质量目标

| 质量属性 | 目标 |
|---|---|
| 可维护性 | 业务逻辑变更影响范围可控（编译期可校验，不发散） |
| 可扩展性 | 加新节点/新流程/新挂起类型，改动集中且安全 |
| 可靠性 | 流程可跨重启续跑，任意中断点可恢复 |
| 可观测性 | 生成过程对用户可见（进度/阶段/流程图） |
| 安全性 | 用户数据隔离，密钥加密保管 |

### 1.4 范围

**在范围内（in scope）**：
- 后端架构重写（API/编排/领域/基础设施四层）
- 12 个主功能点（见 §2）
- 数据模型与存储设计
- 鉴权抽象（principal 接口）与用户隔离

**不在范围内（out of scope）**：
- 具体认证方式实现（待方案确定后注入）
- 前端重写的详细设计（本文档只定义 API 契约，前端架构另文）
- 多租户（单 account 隔离够用）
- 全量 agent 化（保持 workflow + 局部 agent）

---

## §2 功能需求

12 个主功能点。每个含用户故事、输入/输出、依赖、验收标准（Given-When-Then）。

### F1 大屏生成（自然语言 → HTML）

**用户故事**：作为用户，我用自然语言描述需求，AI 生成 1920×1080 自包含 HTML 大屏。

**输入**：需求文本 + 可选附件（参考图）
**输出**：大屏版本（含 index.html + data.json）
**依赖**：F3（澄清）、F4（模板）、F5（取数）、F6（校验修复）

**验收标准**：
- Given 用户输入"做一个销售驾驶舱"，When 生成完成，Then 产出一个自包含 HTML（1920×1080，无外部资源依赖），可独立打开
- Given 生成中网络中断，When 重启服务，Then 从 checkpoint 续跑，不丢已有进度
- Given 生成超过 20 分钟，When 看门狗触发，Then 该节点超时中止并升级用户

### F2 复刻模式（参考图 → 大屏）

**用户故事**：作为用户，我上传一张设计稿/截图，AI 精读布局+配色+指标后还原成大屏。

**输入**：参考图（dataURL）+ 可选文字说明
**输出**：还原的大屏版本
**依赖**：vision 能力探测（F11）

**验收标准**：
- Given 用户上传参考图且模型支持 vision，When 生成完成，Then 大屏布局/配色/指标与参考图高度还原
- Given 模型不支持 vision，When 用户发图，Then 降级为纯文字描述生成（不阻塞）
- Given 精读清单解析失败，When 进入 coder，Then 按"仅文字描述"继续（优雅降级）

### F3 主动澄清问答

**用户故事**：作为用户，当需求模糊时，AI 主动追问（≤3 题，每题恰一个推荐），答完即续跑。

**输入**：模糊需求
**输出**：澄清卡片（问题列表 + 选项）→ 用户答案
**依赖**：F1

**验收标准**：
- Given 需求信息不足（如未说明数据来源），When planner 判断需澄清，Then 发出 ≤3 题的澄清卡片，每题恰一个 ★推荐
- Given 用户回答澄清，When 答案提交，Then 答案汇总注入后续 prompt，流程从 planner 续跑
- Given 用户选择自由输入，When 提交，Then 自由文本作为答案被接受

### F4 模板匹配

**用户故事**：作为用户，AI 根据需求匹配最接近的模板，保证视觉基线一致性。

**输入**：需求文本
**输出**：匹配的布局模板 ID + 组件模块列表 + 匹配理由
**依赖**：F1

**验收标准**：
- Given 需求命中模板，When 匹配完成，Then coder 使用模板布局 + 注入真实数据（非占位数）
- Given 无匹配模板，When 匹配完成，Then 发出"自定义生成 vs 用最接近模板"确认卡片
- Given 模板匹配抛错，When 进入 match 节点，Then 发出 template_confirm 挂起卡片

### F5 MCP 真实取数

**用户故事**：作为用户，大屏展示真实数据而非占位数，通过 MCP 数据源接入。

**输入**：启用的 MCP 数据源列表
**输出**：取数结果（data.json）+ 取数明细（DataUseEntry[]）
**依赖**：F11（数据源配置）

**验收标准**：
- Given 启用的数据源可用，When 取数完成，Then 数据烤进 data.json，HTML 运行时 fetch 读取
- Given 单个工具调用失败，When 其它工具成功，Then 不致命，继续用成功的部分
- Given 全部数据源连不上，When 进入 fetch 节点，Then 发出"演示数据/重试/人工"选项卡片
- Given 取数规划含非法调用，When 白名单过滤，Then 非法调用被丢弃（≤3 条合法调用）

### F6 视觉校验与自动修复

**用户故事**：作为用户，AI 自动发现布局问题并修复，修复超预算时升级人工。

**输入**：生成的 HTML
**输出**：问题清单（Issue[]）+ 修复后的 HTML
**依赖**：F1

**验收标准**：
- Given 截图浏览器可用，When check 节点执行，Then 走真截图视觉审查（含参考图对比）
- Given 截图不可用，When check 节点执行，Then 降级为文本结构审查（环路不因工具缺失断裂）
- Given 审查也失败，When check 节点执行，Then 硬校验兜底（完整性/外部资源/长度）
- Given check 发现问题，When 进入 repair，Then 局部补丁修复（search-and-replace），补丁失败降级全量重写
- Given 修复 attempt ≥ 2，When 仍未通过，Then 发出 fix_over_budget 挂起卡片（升级人工）
- Given 修复后，When 回到 check 复检，Then 复检通过则进 finish，复检不通过则继续 repair

### F7 人机协同卡口（问题卡片/选项）

**用户故事**：作为用户，任何卡点都给我 1-3 个选项 + 恰一个推荐 + 后果说明 + 自由输入兜底。

**输入**：卡点类型 + 上下文
**输出**：问题卡片（ProblemMessage）
**依赖**：F1/F5/F6

**验收标准**：
- Given 首次失败，When 生成问题卡片，Then 提供"重试"选项且 10 秒倒计时自动执行
- Given 失败 3 次，When 生成问题卡片，Then 提供"呼叫人工"选项（自动环路主动退出）
- Given 高风险操作，When 生成选项，Then 永不自动执行，必须人工确认
- Given 用户选了某选项，When 提交，Then 流程按选项恢复（resume）

### F8 版本管理与回退

**用户故事**：作为用户，每次生成落一版，搞砸了能回退，且永不丢历史。

**输入**：生成完成 / 用户回退请求
**输出**：新版本节点
**依赖**：F1

**验收标准**：
- Given 流程完成（finish），When onCommit 触发，Then 落一版（含 HTML/data/截图/graphMemory 快照）
- Given 用户点回退到某历史版本，When 回退执行，Then 新建版本节点（复制源版本产物），不删历史
- Given 版本已发布，When 回退，Then 发布状态不丢失（publicUrl 保留）

### F9 发布（本地/云端）

**用户故事**：作为用户，我把大屏发布成可访问的 URL。

**输入**：目标版本 + 发布配置
**输出**：publicUrl
**依赖**：F8、F11

**验收标准**：
- Given 本地发布，When 执行，Then 复用预览托管 URL（秒级完成）
- Given 云端发布，When 执行，Then 走容器化发布链路，返回公网 URL
- Given 发布失败，When 捕获错误，Then 大屏内容不丢失，可重试

### F10 配额管理

**用户故事**：作为系统，限制每 account 的大屏数量上限。

**输入**：account
**输出**：配额状态（已用/上限）
**依赖**：F8

**验收标准**：
- Given 新建大屏，When 配额已满，Then 拒绝创建并返回 QUOTA_EXCEEDED 错误
- Given 删除大屏，When 配额释放，Then usedDashboards 递减
- Given 查询配额，When GET /quota，Then 返回 { maxDashboards, usedDashboards }

### F11 模型与数据源配置

**用户故事**：作为用户，我配置模型（主+角色级）和数据源，并能测试连通性。

**输入**：ModelSettings / McpDataSource[]
**输出**：ProbeResult（大白话反馈）
**依赖**：无

**验收标准**：
- Given 填好模型配置，When 点测试，When 探测连通 + vision，Then 返回大白话结果（永不抛错）
- Given 角色级配置留空，When 解析，Then 跟随主设置
- Given 数据源配置，When 测试，Then 返回工具列表 + 连通结果

### F12 过程可观测（SSE/进度/流程图）

**用户故事**：作为用户，生成不是黑盒，我能看到进度、阶段、动作流、流程图。

**输入**：SSE 订阅
**输出**：14 类事件流
**依赖**：F1

**验收标准**：
- Given 生成中，When 节点执行，Then 推送 stage/step 事件（阶段时间线 + 动作流）
- Given LLM 流式生成，When 收到 token，Then 节流推送"已生成 N 字"进度
- Given 连接断开，When 重连，Then 按 Last-Event-ID 从断点补发，无事件空洞
- Given 用户查看流程图 Tab，When 切换，Then 展示节点状态色 + current 指针 + awaiting 高亮

---

## §3 整体方案与设计原则

### 3.1 核心思路

用 LangGraph.js 的图状态机做流程编排，节点内裸调 LLM（不引入 LangChain model 抽象），SQLite 存业务元数据，文件系统存大产物，固定 workflow 主体 + check/repair 局部 agent。

### 3.2 高层流程

```
用户描述需求
    │
    ▼
┌─ LangGraph 编排层（StateGraph）──────────────────────────┐
│  planner → match → [fetch] → coder → check ──┬ finish    │
│            ↑              ↑        │          │           │
│            └─澄清挂起     └─取数挂起  └ repair ┘           │
│                                    (回环复检)             │
└──────────────────────────────────────────────────────────┘
    │ checkpoint 持久化（续跑）  │ SSE 事件流（可观测）
    ▼                            ▼
┌─ SQLite（元数据）────────┐  ┌─ 文件系统（产物）──────┐
│  accounts/sessions/      │  │  artifacts/<account>/  │
│  dashboards/versions/... │  │  dashboards/.../html   │
└──────────────────────────┘  └────────────────────────┘
```

### 3.3 设计原则（P1-P6）

| # | 原则 | 来源 | 违反的后果 |
|---|---|---|---|
| **P1** | 契约优先、类型单向流动 | demo E6 | 前后端字段不一致 → 运行时崩 |
| **P2** | 模型调用集中、裸调不引 LangChain model 抽象 | 调研（见 §10 ADR-002） | 依赖膨胀、调试黑盒、绑定框架节奏 |
| **P3** | 流程引擎与业务解耦 | demo loop-engine 设计 | 引擎认识业务概念 → 扩展时引擎要改 |
| **P4** | 产物与元数据分离 | demo 三铁律 + 调研 | checkpoint 塞满 HTML → 序列化爆炸 |
| **P5** | 事件驱动 + 可观测 | demo E5/E7 | 黑盒生成、用户看不到进度 |
| **P6** | 绿地重写、不背技术债 | 本次决策 | 叠债代码 → 不可维护 |

---

## §4 模块视图（Building Block）

### 4.1 四层架构

```
┌─ API 层（Express + principal 中间件 + REST + SSE）─────────┐
│  routes/ · middleware/auth(principal 抽象) · middleware/error │
│  职责：协议接入、principal 解析（可插拔认证）、请求路由、SSE │
└───────────────────────────────────────────────────────────┘
                              ▼
┌─ 编排层（LangGraph StateGraph）─────────────────────────────┐
│  graph/ (create/edit 图定义) · nodes/ (7 节点函数)         │
│  职责：流程状态机、挂起/恢复、看门狗、checkpoint 持久化     │
│  规则：节点是普通 async 函数，内部裸调 LLM，不认识 HTTP     │
└───────────────────────────────────────────────────────────┘
                              ▼
┌─ 领域层（服务 + 业务逻辑）──────────────────────────────────┐
│  services/ (DashboardService/VersionService/SessionService)│
│  domain/ (matcher · fetcher · validator · repairer)        │
│  职责：业务规则、跨实体协调、产物生成                       │
└───────────────────────────────────────────────────────────┘
                              ▼
┌─ 基础设施层（存储 + LLM 网关 + 文件系统）───────────────────┐
│  infra/db (SQLite schema + repo) · infra/llm (gateway)     │
│  infra/fs (artifact 存储) · infra/mcp (取数)               │
│  职责：与技术细节交互，被上层依赖                           │
└───────────────────────────────────────────────────────────┘
```

**依赖方向**：只能从上往下。编排层不认识 Express，领域层不认识 SQLite 细节，基础设施层是最底。

### 4.2 Codemap（目录结构）

```
server/
├── src/
│   ├── index.ts                      # Express 启动 + 路由装配
│   ├── config/                       # 环境变量、account 绑定
│   ├── routes/                       # API 层（sessions/dashboards/versions/settings/publish/sse）
│   ├── middleware/                   # principal 中间件 + 统一错误处理
│   ├── graph/                        # 编排层
│   │   ├── state.ts                  # typed Annotation channels
│   │   ├── create.ts / edit.ts       # StateGraph 定义
│   │   └── nodes/                    # 节点函数（裸调 LLM）
│   ├── services/                     # 领域层（DashboardService 等）
│   ├── infra/                        # 基础设施层
│   │   ├── db/                       # SQLite schema + repos
│   │   ├── llm/                      # gateway（裸调）+ extract + probe
│   │   ├── fs/                       # artifactStore
│   │   ├── mcp/                      # MCP 取数
│   │   └── checkpoint/               # FsCheckpointer（隔离区）
│   ├── domain/                       # 纯业务逻辑（matcher/validator）
│   └── types/                        # 契约（client/server 共享，P1）
```

**模块依赖原则**：
- `routes/` → 只依赖 `services/` + `graph/`
- `graph/nodes/` → 依赖 `services/` + `infra/`
- `services/` → 依赖 `infra/db/repos/` + `infra/fs/`
- `infra/` → 不依赖上层（最底）
- `types/` → 无依赖（被所有层引用）

---

## §5 运行时视图

### 5.1 关键场景：大屏生成全流程

```
客户端              API层              编排层(LangGraph)        基础设施层
  │  POST /messages   │                     │                       │
  │──────────────────>│                     │                       │
  │                   │  graph.stream(...)  │                       │
  │                   │────────────────────>│                       │
  │                   │                     │ planner(裸调LLM)      │
  │                   │                     │──────────────────────>│ LLM
  │                   │   SSE: stage/step   │                       │
  │<──────────────────│<────────────────────│                       │
  │                   │                     │ match → fetch → coder │
  │                   │                     │──────────────────────>│ LLM/FS
  │                   │  SSE: previewReady  │                       │
  │<──────────────────│<────────────────────│                       │
  │                   │                     │ check → repair → check│
  │                   │                     │ finish → END          │
  │                   │                     │   └ onCommit          │
  │                   │                     │───────┐               │
  │                   │                     │        └─写版本+产物  │
  │                   │  SSE: versionAdded  │                       │
  │<──────────────────│<────────────────────│                       │
```

### 5.2 关键场景：挂起与恢复

```
客户端                    API层              编排层
  │                        │                   │
  │ （planner 发现需澄清） │                   │
  │                        │   interrupt(...)  │
  │                        │<──────────────────│  ← checkpoint 落盘（含 __interrupt__）
  │  SSE: clarification    │                   │
  │<──────────────────────│                    │
  │                        │                   │  ← 流程暂停
  │  POST /answers         │                   │
  │───────────────────────>│                   │
  │                        │  Command(resume)  │
  │                        │──────────────────>│  ← 框架自动恢复到 interrupt 调用点
  │                        │                   │   续跑...
```

### 5.3 关键场景：重启续跑

```
服务重启 → SessionService 扫描 status='running' 的 session
         → graph.stream(null, {configurable:{thread_id}})
         → checkpointer.getTuple 自动恢复 channel_values + pendingWrites
         → 若有 __interrupt__ → 保持挂起态等用户操作
         → 若 current 指向未完成节点 → 自动续跑
```

### 5.4 API 契约摘要

挂载于 `/api/v1`，全部经 principal 中间件解析当前 account。完整端点表见**附录 D**。

主要端点组：
- **会话与对话**：enter/leave/messages/answers/options
- **大屏 CRUD**：list/create/rename/delete/cover
- **版本**：list/export/rollback/current
- **设置与探测**：settings/model-probe/data-sources/datasource-probe/publish-config
- **发布与配额**：publish/quota
- **SSE**：/sessions/:dashboardId/events（14 类事件，Last-Event-ID 补发）

**错误模型**：
```ts
interface ApiError { code: string; message: string; detail?: string }
// code: QUOTA_EXCEEDED | NOT_FOUND | LLM_FAILURE | UNAUTHORIZED | ...
// message: 大白话（继承 E7）；HTTP 状态码 4xx/5xx
```

---

## §6 状态与数据模型

### 6.1 领域模型

| 实体 | 职责 | 来源 |
|---|---|---|
| **Account** | 数据隔离边界（所有业务数据按 accountId 隔离） | 新增 |
| **Session** | 显式会话（= LangGraph thread_id；替代内存 Map） | 新增 |
| **Dashboard** | 大屏（首页卡片+工作台） | demo |
| **Version** | 版本（回退=新建节点；含 graphMemory 快照） | demo |
| **ChatMessage** | 对话消息（五型联合：User/Agent/Clarification/Problem/System） | demo |
| **Blocker/Issue/CardOption** | 卡点/问题/选项（人机协同） | demo |
| **DataUseEntry** | 取数明细 | demo |
| **McpDataSource** | MCP 数据源（四类认证 none/bearer/header/hmac） | demo |
| **ModelSettings** | 模型设置（主+角色级） | demo |
| **PublishConfig** | 发布配置（local/cloud） | demo |
| **Quota** | 配额（每 account 大屏上限） | 新增 |
| **Event** | 事件溯源（SSE 补发，按 seq） | demo |

**核心关系**：
```
Account 1───* Dashboard 1───* Version
   │             │
   │             └──* Session ───* ChatMessage
   │                          ───* Event（按 seq）
   ├──* McpDataSource    ├──1 ModelSettings    ├──1 PublishConfig    └──1 Quota

LangGraph thread_id = Session.id
Version.graphMemory = 该版本提交时冻结的 GraphState 快照（JSON）
```

### 6.2 SQLite Schema

完整 DDL 见**附录 C**。表清单：`accounts, sessions, dashboards, versions, chat_messages, events, mcp_data_sources, model_settings, publish_configs, quota`。

关键设计：
- 所有业务表带 `account_id` 外键（用户隔离）
- `versions.html_path/data_path/screenshot_path` 存文件路径引用（产物外存）
- `versions.graph_memory` 存 JSON 快照（提交时冻结）
- `events` 表按 `(session_id, seq)` 唯一索引（SSE 补发）

### 6.3 文件系统布局（对齐业界规范）

```
data/
├── app.db                              ← SQLite 业务库
├── checkpoints/                        ← LangGraph checkpoint（隔离区，黑盒）
│   └── <thread_id>.json
└── artifacts/                          ← 产物区（DB 存路径引用）
    └── <accountId>/                    ← ① tenant 打头（隔离边界）
        ├── dashboards/                 ← 按内容类型分目录
        │   └── <dashboardId>/
        │       ├── cover.png
        │       └── versions/<versionId>/    ← versionId 是 UUID，散列友好
        │           ├── index.html
        │           ├── data.json
        │           └── screenshot.png
        └── uploads/                    ← 用户上传附件
            └── <YYYY>/<MM>/            ← ② 日期分区（WordPress/S3 共识）
                └── <uuid>.png          ← ③ UUID 命名（防冲突/路径穿越）
```

**对齐依据**：① [AWS S3 多租户指南](https://aws.amazon.com/blogs/apn/partitioning-and-isolating-multi-tenant-saas-data-with-amazon-s3/) prefix-per-tenant；② WordPress `uploads/year/month/` 20 年实践；③ S3 铁律（避免冲突 + 防路径穿越）。

### 6.4 三铁律（产物持久化生死线）

| 铁律 | 实现 |
|---|---|
| **① 不回写 live refs** | checkpoint 只持久化轻量 state channel；HTML/data 产物由节点写文件系统，channel 只存路径引用 |
| **② 落盘失败不设指针** | 产物写盘 + DB 写入包事务；任一失败则 `sessions.current_version_id` 不更新 |
| **③ 终态清指针删目录** | END 节点 / 失败 / rollback 调 `FsCheckpointer.deleteThread` + 删 artifacts 运行态目录 |

#### 6.4.1 铁律①的契约层落地：metadata vs artifact 显式分离

demo 用 `NodeOutput.refs`（弱类型 `Record<string,string>`）和 `output` 两个字段区分产物和决策，字段名靠口头约定。新架构在契约层（§7.0 `defineNode`）用 **zod schema + `artifacts` 声明**显式化——节点声明哪些产出字段是 artifact（走文件系统），哪些是 metadata（进 channel）：

```ts
// nodes/coder.node.ts
export default defineNode({
  id: 'coder',
  outputSchema: z.object({
    html: z.string(),        // artifact：数万字全文，走文件系统
    summary: z.string(),     // metadata：轻量摘要，进 channel
    mode: z.string()
  }).strict(),
  artifacts: ['html'],   // ← 显式声明 html 是产物字段（不加 as const，见 §7.0.3）
  async execute() { /* 返回 html 全文 + summary */ }
})
```

`ChannelShape<TOutput, 'html'>` 自动推导 channel 持久化形态——artifact 字段语义上降级为「路径引用」（类型仍是 string，运行时值是 `'index.html'`）。引擎/checkpoint 只持久化这个形态，artifact 全文已在外存。

#### 6.4.2 serialize / deserialize（铁律①的运行时原语）

契约层提供两个原语，引擎在持久化/恢复时调用（与 demo `persistRuntime`/`restoreEngine` 同语义，但由节点的 `artifacts` 声明驱动，不靠写死的文件名映射）：

```ts
// 持久化：artifact 全文 → 文件系统，channel 降级为路径引用
const channel = await serializeOutput(node, output, artifactWriter)
// channel.html = 'index.html'（引用），channel.summary = '销售大屏…'（全文）

// 恢复：路径引用 → 读文件回填全文，下游节点读 live refs 无感知
const live = await deserializeChannel(node, channel, artifactReader)
// live.html = '<html>…数万字全文…</html>'
```

**已实测**（`loop-engine-demos/contract-demo/usage.artifact.ts`）：20026 字 HTML 全文经 serialize 后 channel 可序列化体积仅 63 字（路径引用），deserialize 回填与原始无损一致。

#### 6.4.3 铁律②③由引擎层负责

契约层只提供「产物字段标记 + serialize/deserialize 原语」，不越权管生命周期。②（落盘失败不设指针）③（终态清指针删目录）是引擎编排层职责——`serializeOutput` 抛错时引擎不更新 `sessions.current_version_id`，END 节点调 `FsCheckpointer.deleteThread` + 删 artifacts 目录。这与 demo 的职责划分一致。

### 6.5 LangGraph checkpoint 隔离策略

调研发现官方 checkpoint 实现有 [SQLi→RCE 风险](https://research.checkpoint.com/2026/from-sqli-to-rce-exploiting-langgraphs-checkpointer/)。采取严格隔离：

- checkpoint **不进业务库 app.db**，独立存 `data/checkpoints/`（自研 FsCheckpointer）
- checkpoint 是**黑盒**，业务代码不直接查它，只通过 `graph.stream/invoke` 交互
- **唯一桥接**：`Session.id = thread_id`

---

## §7 编排与路由逻辑

### 7.0 节点自描述契约：defineNode / defineFlow（治 D6 的基础设施）

> **设计目标**：节点文件自描述「我是谁、读什么、写什么、会触发哪些挂起」，编排层只做装配不认识业务。这把 demo 的 D6（executor 隐式契约，44 处代码靠口头约定读 `planner.output.text`）从根源消除——契约从口头提升为编译期可校验的声明。
>
> **已验证**：完整 TypeScript 签名 + 正反例测试在 `loop-engine-demos/contract-demo/`，`tsc --noEmit` exit 0。下面所有「能挡/挡不住」均为实测结论，非纸面推断。

#### 7.0.1 defineNode —— 节点自描述

zod schema 当**单一真源**：编译期类型（`z.infer`）+ 运行时校验（`.parse`）+ 序列化（→ JSON Schema 给前端）三合一。业务侧零样板，不写泛型参数、不手写 interface。

```ts
// nodes/planner.node.ts —— 一个文件 = 一个节点的全部
import { z } from 'zod'
import { defineNode } from '@/graph/contract'

export default defineNode({
  id: 'planner',
  name: '理解需求',
  inputSchema: z.object({
    pendingText: z.string(),
    pendingAttachments: z.array(z.string()).default([])
  }),
  outputSchema: z.object({
    text: z.string(),
    clarified: z.boolean()
  }).strict(),                            // ← .strict() 让多余字段运行时抛错
  suspends: ['clarification'] as const,   // 声明会触发的挂起 tag
  resumeType: '' as string,               // resume 接受的值类型
  async execute(ctx, deps, input, resume) {
    // input 类型从 inputSchema 自动推导：{ pendingText: string; pendingAttachments: string[] }
    // resume 类型从 resumeType 推导：string | undefined
    if (needClarify) return { kind: 'suspend', reason: 'clarification', payload: { question } }
    return { kind: 'done', output: { text, clarified: true } }
  }
})
```

#### 7.0.2 defineFlow —— 显式装配 + 装配期校验

**显式 import 是特性不是缺陷**：import 列表编码「这个流程由哪些节点组成」，读 flow.ts 第一眼即知全貌。拒绝 glob 自动扫描 / 全局 registry——那是隐式魔法，读代码看不出节点从哪来，与 P1（类型单向流动）相悖。

```ts
// graph/create-flow.ts —— 纯拓扑，零业务
import planner from '@/nodes/planner.node'
// ... 其余 6 个显式 import

export const createDashboardFlow = defineFlow({
  nodes: [planner, match, fetch, coder, check, repair, finish],
  edges: [
    { from: 'planner', to: 'match' },
    { from: 'check', to: 'finish', guard: 'isPassed' },
    { from: 'check', to: 'repair' },
    { from: 'repair', to: 'check' }
  ],
  guards: { isPassed: (outputs) => (outputs.check?.issueIds?.length ?? 0) === 0 }
})
```

`defineFlow` 的 `TNodes` 从 `nodes` 数组自动推导为 id 字面量联合，edges 的 `from/to` 被约束为该联合——写错节点名（如 `'ghost'`）tsc 直接报错。

#### 7.0.3 契约校验边界（实测，诚实标注）

三层防线，每层职责清晰。下表「编译期」=`tsc --noEmit` 能挡，「运行时」= 引擎执行时校验：

| 错误类型 | 防线 | 实测 |
|---|---|---|
| input 字段访问错（`input.wrongField`） | 编译期 ✅ | zod object 推导精确，TS2339 |
| output 字段**类型**不匹配（number 给 string） | 编译期 ✅ | NodeResult<TOutput> 约束 |
| resume 类型用错（boolean 当 string） | 编译期 ✅ | TResume 字面量 |
| edge 引用未注册节点 id（`'ghost'`） | 编译期 ✅ | TNodes 字面量联合 |
| artifact 字段名拼错（`artifacts: ['htm']`） | 编译期 ✅ | TArtifactKeys 约束为 `Extract<keyof output, string>`；**不加 `as const`**（加 as const 变元组，TS 用默认值 never 兜底反而不挡） |
| output **多余**字段（schema 没有的 wrongField） | 运行时 ✅ | TS excess check 对函数 return 推断不触发；`outputSchema.strict()` + `validateNodeOutput()` 兜底 |
| suspend reason 不在 suspends 声明里（typo） | 运行时 ✅ | 同上根因；defineNode 自动包装 execute 校验 `reason ∈ suspends` |
| guard 引用未定义名 | 运行时 ✅ | defineFlow 的 validateFlow |
| 上游产出不符合下游 input 契约（如 LLM 返回少字段） | 运行时 ✅ | `validateNodeInput()` 调 `inputSchema.parse` |

**两个「编译期挡不住」的根因相同**：TypeScript 的 excess/字面量检查只对「直接字面量赋值给已注解变量」触发，对「函数体 `return {...}` 的返回值推断」不触发。这是 TS 已知机制，任何 schema-first 方案都绕不过，只能运行时 `parse` 补（实测 strict schema + parse 精确拦截，错误信息可定位节点）。

#### 7.0.4 导出：一份定义两个视图

节点服务两个消费者——编排层（要 execute）和前端/文档（要可序列化 manifest）。`toManifest(flow)` 剥掉 execute、schema 转 JSON Schema，作为**产物**（`gen:manifest` 生成，非手写），喂给前端 `LoopGraphPanel` 画流程图。

#### 7.0.5 挂起-恢复（终止后继续）

契约层完整支撑 demo 的挂起-恢复能力（用户问的「能终止和继续吗」）。**已实测**（`contract-demo/usage.suspend-resume.ts`）：挂起 → 持久化 channel → 模拟进程重启 → resume 注入答案 → 续跑完成，四阶段闭环全通过。

对照 demo 的机制（`adapter.ts:372` answerClarification），契约**更显式**：

| demo 机制 | 契约机制 |
|---|---|
| `execute` 返回 `{kind:'suspend', reason, payload}` | 完全一样 |
| `patchNode('planner', {output:{answers}})` **绕过类型改 live state** | **`execute` 第 4 参 `resume`**——答案作为函数参数注入，走正常类型检查 |
| `handleEvent({kind:'resume'})` + ResumeTable 跳节点 | 引擎层职责（契约提供 suspend/resume 类型签名） |

**关键改进**：demo 用 `patchNode` 直接改引擎内部 state 注入答案，是绕过类型系统的副作用操作（正是铁律①要防的"回写 live refs"）。契约把答案做成 `execute(ctx, deps, input, resume)` 的第 4 参，类型由 `resumeType` 声明——注入是函数参数，不用偷偷改状态。挂起-恢复与产物分离铁律**叠加不冲突**：挂起时 channel 持久化（artifact 已是路径引用，轻量）；恢复时 deserialize 回填全文 + resume 值注入 execute，下游节点读 live refs 无感知。

#### 7.0.6 与 LangGraph 的关系

`defineNode` / `defineFlow` 是**引擎无关的契约层**，产出带校验的节点定义。装配到 LangGraph 时（见 7.1-7.5），节点 execute 体内部用 `interrupt()` / 读 channel，`defineFlow` 负责 addNode/addEdge/compile。等于在 LangGraph 外面套一层类型安全声明层，底下引擎可换（LangGraph / LoopEngine 都行）——这也回应了 §10 ADR-1 的"保留 LoopEngine 设计思想，换 LangGraph 载体"。

### 7.1 typed Annotation channels（LangGraph 侧实现）

> 7.0 的 defineNode 是引擎无关的契约层；本节是 LangGraph 侧的 state channel 落地。节点的 output schema（7.0）对应这里的 typed channel——两者一脉相承，7.0 管"节点产出契约"，本节管"LangGraph 怎么存这些产出"。

```ts
// graph/state.ts
import { Annotation } from '@langchain/langgraph'

export interface PlannerOutput { text: string; attachments: string[]; analysis?: string; answersSummary?: string; inventory?: ReplicaInventory | null }
export interface MatchOutput   { layoutId: string; layoutReason: string; modules: MatchModule[]; useTemplate: boolean }
export interface FetchOutput   { usage: DataUseEntry[]; dataSourcesUsed: string[]; summary: string }
export interface CoderOutput   { summary: string; mode: string; htmlSize: number; layout?: string }
export interface CheckOutput   { issueIds: Array<{ title: string; detail: string }> }
export interface RepairOutput  { attempt: number; fixed: boolean | null }
export interface FinishOutput  { committed: true }

export const CreateGraphState = Annotation.Root({
  plannerOutput: Annotation<PlannerOutput | undefined>({ default: () => undefined }),
  matchOutput:   Annotation<MatchOutput | undefined>({ default: () => undefined }),
  fetchOutput:   Annotation<FetchOutput | undefined>({ default: () => undefined }),
  coderOutput:   Annotation<CoderOutput | undefined>({ default: () => undefined }),
  checkOutput:   Annotation<CheckOutput | undefined>({ default: () => undefined }),
  repairOutput:  Annotation<RepairOutput | undefined>({ default: () => undefined }),
  finishOutput:  Annotation<FinishOutput | undefined>({ default: () => undefined }),
  inputText: Annotation<string>({ default: () => '' }),
  inputAttachments: Annotation<string[]>({ default: () => [] }),
  hasImage: Annotation<boolean>({ default: () => false }),
  hasFetch: Annotation<boolean>({ default: () => true }),
})
```

**关键**：`Annotation<T>` 不传 reducer = `LastValue<T>` 覆盖语义，1:1 对应 demo 的 `nodes[id].output`。typed channel 编译期校验字段名（消除 demo 的 D6 隐式契约债）。

### 7.2 create 流程 StateGraph

```ts
// graph/create.ts
export function buildCreateGraph(checkpointer) {
  const graph = new StateGraph(CreateGraphState)
    .addNode('planner', plannerNode, { timeout: 60_000 })
    .addNode('match', matchNode)
    .addNode('fetch', fetchNode, { timeout: 60_000 })
    .addNode('coder', coderNode, { timeout: 600_000 })
    .addNode('check', checkNode, { timeout: 120_000 })
    .addNode('repair', repairNode, { timeout: 300_000 })
    .addNode('finish', finishNode)

  graph.addEdge(START, 'planner')
  graph.addEdge('planner', 'match')
  graph.addConditionalEdges('match', (s) => s.hasFetch ? 'fetch' : 'coder')
  graph.addEdge('fetch', 'coder')
  graph.addEdge('coder', 'check')
  graph.addConditionalEdges('check', (s) =>
    (s.checkOutput?.issueIds?.length ?? 1) === 0 ? 'finish' : 'repair')
  graph.addEdge('repair', 'check')    // 回环复检
  graph.addEdge('finish', END)
  return graph.compile({ checkpointer })
}
```

- 看门狗用原生 `addNode({timeout})`（继承 demo E4）
- guard 用 typed conditional edge（编译期校验，消除 D6）
- 回环原生支持（`repair→check`）

### 7.3 挂起：interrupt 替代 ResumeTable

```ts
// nodes/fetch.ts（示例）
import { interrupt } from '@langchain/langgraph'

export async function fetchNode(state) {
  if (allSourcesFailed) {
    const choice = interrupt({ reason: 'datasource_down', failedSources })
    if (choice.action === 'demo') return { fetchOutput: { usage: [], summary: '演示数据' } }
  }
  return { fetchOutput: { ... } }
}
```

| 挂起场景 | demo Tag | LangGraph |
|---|---|---|
| 需求模糊 | clarification | planner 节点 interrupt，resume 收答案 |
| 模板无匹配 | template_confirm | match 节点 interrupt |
| 数据源连不上 | datasource_down | fetch 节点 interrupt |
| LLM 失败 | llm_failure | catch 后 interrupt |
| 修复超预算 | fix_over_budget | repair 节点 interrupt（attempt≥2） |
| 看门狗超时 | overtime | 看门狗触发后 interrupt |

**恢复点框架自动算**（从 pendingWrites 的 `__interrupt__` channel 恢复到调用点），淘汰 ResumeTable。

### 7.4 onCommit：END 节点包一层

```ts
// nodes/finish.ts
export async function finishNode(state) {
  await versionService.commit({        // 调领域层
    dashboardId, versionId, htmlPath, dataPath, screenshotPath,
    graphMemory: snapshotGraphState(state)
  })
  return { finishOutput: { committed: true } }
}
```

### 7.5 局部 agent（check/repair 可选）

保持 workflow 主体，check/repair 节点内部可选跑小 agent 循环（verifier-critic 模式），不破坏图拓扑：

```ts
export async function checkNode(state) {
  const html = await fs.readFile(state.coderOutput.htmlPath)
  const hardIssues = validateHtml(html)             // 确定性硬校验（E2）
  const visualIssues = await runVisionCheckLoop(html, { maxRounds: 2 })  // 局部 agent
  return { checkOutput: { issueIds: [...hardIssues, ...visualIssues] } }
}
```

---

## §8 横切概念（Crosscutting）

### 8.1 鉴权与用户隔离

**用户隔离（架构铁律）**：所有业务数据强制按 `accountId` 隔离，不存在不带 accountId 的数据访问。

```ts
class DashboardRepo {
  list(accountId: AccountId) {
    return db.all('SELECT * FROM dashboards WHERE account_id = ?', accountId)
  }
}
```

**principal 抽象（可插拔认证）**：业务层只认 `req.principal.accountId`，与具体认证实现解耦。

```ts
export interface Principal { accountId: AccountId }
export interface AuthResolver { resolve(req: Request): Principal | Promise<Principal> }

let resolver: AuthResolver = devSingleAccountResolver  // 开发期占位
export function setAuthResolver(r: AuthResolver) { resolver = r }

app.use('/api/v1', async (req, res, next) => {
  try { req.principal = await resolver.resolve(req); next() }
  catch { res.status(401).json({ code: 'UNAUTHORIZED', message: '未认证' }) }
})
```

### 8.2 模型层（裸调 LLM）

继承 demo gateway.ts 设计（E1/E14）：统一入口、角色路由（planner/coder/vision）、角色级超时、重试策略、容错提取（extractJson/extractHtml）、思考型模型兼容。节点内裸调：

```ts
import { chatCompletion, extractHtml } from '../infra/llm/gateway'
export async function coderNode(state) {
  const reply = await chatCompletion('coder', messages, { signal })
  const html = extractHtml(reply)
  await fs.writeFile(htmlPath, html)
  return { coderOutput: { summary, mode, htmlSize: html.length } }
}
```

**结构化输出**：zod 校验 + extractJson 兜底（不引 LangChain `.withStructuredOutput`）。

### 8.3 密钥保管（解决 demo D4 明文债）

所有业务密钥 AES-256-GCM 加密落 DB，主密钥从环境变量读：

| 密钥类型 | 位置 |
|---|---|
| LLM API Key | model_settings.api_key_cipher |
| MCP 凭据 | mcp_data_sources.creds_cipher |
| 发布 AK/SK | publish_configs.secret_key_cipher |

### 8.4 CORS 收紧（解决 demo D3）

```ts
const ALLOWED_ORIGINS = (process.env.CORS_ORIGINS ?? 'http://localhost:5173').split(',')
```

### 8.5 错误处理

- 节点内 try/catch：return 错误 output 或 throw（框架捕获转 failed）
- API 层永不裸抛 500：业务错误返回结构化 `ApiError`
- safeNotify 异常隔离（继承 demo）：回调失败不阻断流程推进

---

## §9 配置与阈值

集中配置（避免散落）。支持环境变量覆盖。

| 配置项 | 默认值 | 说明 | 来源 |
|---|---|---|---|
| `AGENT_STEP_MAX_MS` | 20 min | 单节点看门狗超时上限 | demo E4 |
| 角色超时（planner/coder/vision） | 60s/600s/60s | gateway 角色级超时 | demo E1 |
| `REPAIR_BUDGET` | 2 | 视觉修复次数上限（超则挂起） | demo E3 |
| `PATCH_RETRY_MAX` | 2 | 补丁格式失败重试上限（不消耗修复预算） | demo |
| `CODER_MAX_TOKENS` | 32000 | coder 单次生成 token 上限 | demo |
| 心跳间隔 | 15s | SSE 心跳保活 | demo E5 |
| 进度节流 | 600ms | onProgress 节流间隔 | demo |
| `CORS_ORIGINS` | localhost:5173 | CORS 白名单 | §8.4 |
| `MASTER_KEY` | （环境变量） | 密钥加密主密钥，不落盘 | §8.3 |
| MCP 超时 | 15s | 单工具调用超时 + 连接失败重试1次 | demo |
| MCP 工具缓存 | 5 min | listTools 缓存 | demo |

---

## §10 架构决策记录（ADR）

### ADR-001：流程编排选 LangGraph（而非自研/XState）

**决策**：采用 `@langchain/langgraph` v1.4 的 StateGraph 手搭编排。
**理由**：有环图 + interrupt HITL + checkpointer 一等公民；恢复点框架自动算（淘汰 ResumeTable）；v1.x 已稳定（2025-10 1.0）。
**Alternatives**：
- 自研 loop-engine（demo 现状）：922 行零依赖，领域建模精确，但 executor 隐式契约债 + 无生态。见 `loop-engine-replacement-eval.md`
- XState：范式错配（状态机 vs 图），HITL 绑 alpha 包 `@statelyai/agent`
**来源**：[LangGraph 1.0 公告](https://www.langchain.com/blog/langchain-langgraph-1dot0)

### ADR-002：不引入 LangChain model 抽象

**决策**：节点内裸 HTTP fetch 调 OpenAI 兼容协议，不用 ChatModel/BaseMessage。
**理由**：社区强烈负面（过度抽象/"death by abstraction"/调试黑盒/依赖膨胀 7.4MB-2060传递依赖）；gateway.ts 已覆盖供应商中立；LangGraph 不强制耦合 model 抽象。
**Alternatives**：引入 ChatModel 换取 `.withStructuredOutput` + prebuilt agent——但依赖膨胀 + 绑定框架节奏。
**来源**：[HN: Why we no longer use LangChain](https://news.ycombinator.com/item?id=40739982)、[LangChain 论坛：可不带 ChatModel](https://forum.langchain.com/t/openai-api-client-isnide-creat-agent-insted-of-chatopenai/2891)

### ADR-003：SQLite + 文件系统混合存储

**决策**：业务元数据入 SQLite（better-sqlite3），大产物（HTML/截图）留文件系统。
**理由**：单进程单写者场景 SQLite 足够（嵌入式零运维）；微软 BLOB 研究 >1MB 走文件系统。
**Alternatives**：
- Postgres：单进程场景过度
- 事件溯源全量：简单状态快照够用
**来源**：[better-sqlite3](https://github.com/WiseLibs/better-sqlite3)、[arXiv: To BLOB or Not](https://arxiv.org/pdf/cs/0701168)

### ADR-004：LangGraph checkpoint 严格隔离业务表

**决策**：checkpoint 独立存 `data/checkpoints/`，不进 app.db。
**理由**：调研发现官方 checkpoint 有 SQLi→RCE 风险；必须黑盒隔离。
**来源**：[research.checkpoint.com](https://research.checkpoint.com/2026/from-sqli-to-rce-exploiting-langgraphs-checkpointer/)

### ADR-005：绿地重写（不增量重构 demo）

**决策**：新架构从零写，demo 仅作需求参考。
**理由**：demo 有 4 项结构性债（D1/D2/D3/D6）无法局部重构解决。
**Alternatives**：增量重构——但在双运行时债上叠代码，不可维护。

### ADR-006：workflow 主体 + 局部 agent（不全量 agent 化）

**决策**：保持固定 7 节点流程，check/repair 内部可选跑小 agent。
**理由**："多数团队在单 agent 没到瓶颈前就过度设计了"（调研结论3）。
**来源**：[Agent 架构范式 2026](https://www.digitalapplied.com/blog/agent-architecture-patterns-taxonomy-2026)

---

## §11 质量需求与生产就绪

### 11.1 性能指标

| 指标 | 目标 |
|---|---|
| 简单大屏生成（无取数无修复） | < 60s |
| 带取数的大屏生成 | < 3 min |
| 单节点看门狗上限 | 20 min（超则中止升级） |
| SSE 心跳 | 15s（保活防代理超时） |

### 11.2 可观测性

| 维度 | 实现 |
|---|---|
| 生成进度 | SSE 14 类事件（stage/step/issue/preview...），Last-Event-ID 断线补发 |
| LLM 流式 | onProgress 节流（600ms）推"已生成 N 字"，>90s 附加安抚文案 |
| 流程图 | graphMemory 快照驱动 LoopGraphPanel（节点状态色/current 指针/awaiting 高亮） |
| 日志 | 节点进出打日志（`[graph] ▶ node` / `◀ result`），回调异常隔离记录 |

### 11.3 可靠性

| 场景 | 保障 |
|---|---|
| 服务重启 | checkpointer 自动续跑（Session 扫描 status=running） |
| LLM 失败 | 重试1次（网络错/5xx），4xx 不重试；思考型模型去参重试不占额度 |
| 单工具失败 | 不致命，继续用成功的部分（E5） |
| 截图不可用 | 降级文本审查，环路不断（E2） |

### 11.4 灰度与回滚

- 绿地重写期间 demo 与新架构可并行运行（不同端口），不互相影响
- checkpoint 续跑失败时降级为"从头开始"（清指针，不恢复残缺快照）
- 版本回退=新建节点不删历史（E10），永不丢数据

---

## §12 风险、技术债与演进

### 12.1 已知风险

| 风险 | 等级 | 缓解 |
|---|---|---|
| LangGraph v1.x API 变动 | 中 | 锁定 minor（~1.4），按需升级 |
| checkpoint SQLi 风险 | 中 | 严格隔离 checkpoint 区，业务代码不查它（ADR-004） |
| better-sqlite3 原生编译 | 低 | 预编译二进制覆盖主流平台 |
| interrupt resume 边界条件 | 中 | P1 阶段充分验证；每节点最多 1 个 interrupt |
| 前端重写工期 | 中 | P3 可与 P2 部分并行（契约先行） |

### 12.2 继承自 demo 的正确设计（E1-E14）

| # | 设计 | 继承方式 |
|---|---|---|
| E1 | 模型网关统一入口（角色路由/超时/重试/容错提取） | 设计原样 + 补部署级配置 |
| E2 | 双通道验证降级链（截图→文本→硬校验兜底） | 原样 |
| E3 | 修复预算制（attempt≥2 升级人工） | 原样 |
| E4 | 看门狗 + AbortController 身份比对 | 沉到引擎层（addNode timeout） |
| E5 | 事件溯源 + SSE + Last-Event-ID 补发 | jsonl 换成 DB event store |
| E6 | 契约优先、类型单向流动 | 原样 |
| E7 | 文案产生侧固化大白话 | 原样 |
| E8 | 推荐理由规则表确定性生成 | 原样 |
| E9 | 生成中输入不锁定（消息排队合并） | 原样 |
| E10 | 回退=新建节点不删历史 | 原样 |
| E11 | 流程记忆与产物分离 | 原样 |
| E12 | 预览产物自包含 | 原样 |
| E13 | 声明式流程定义 + 恢复表 | 演进为 LangGraph StateGraph |
| E14 | 思考型模型兼容 | 原样 |

### 12.3 交付路线（P0-P4）

| 阶段 | 内容 | 工期 | 验收标准 |
|---|---|---|---|
| **P0 地基** | Express + SQLite + schema + principal 中间件（占位）+ 目录骨架 | 3-5 天 | 空服务启动，principal 解析注入 account，DB 表建好 |
| **P1 最小闭环** | LangGraph create 子集（planner→coder→finish）+ FsCheckpointer + 裸调 LLM + SSE | 1-2 周 | 自然语言→生成 HTML→checkpoint 落盘→重启续跑→SSE 推进度，端到端跑通 |
| **P2 全功能** | 7 节点全流程 + check→repair 回环 + 6 种 interrupt + 模板/MCP/视觉校验 + 版本管理 | 2-3 周 | 功能对齐 demo（F1-F8），A/B 对比行为一致 |
| **P3 前端** | Vue3 前端重写（对齐新 API 契约） | 2-3 周 | 前端功能对齐 demo |
| **P4 发布与配额** | 发布（本地+云端重构）+ 配额 + 密钥加密 | 1 周 | F9/F10 可用，密钥不明文 |

**总工期**：约 7-10 周。**关键风险点在 P1**（验证 LangGraph + checkpoint + 裸调 LLM 混用可行性）。

**回滚条件**：
- P1：若 checkpoint 持久化/恢复有阻塞性 bug → 评估是否回退自研引擎思路
- P2：若 interrupt resume 边界条件不可控 → 评估是否保留部分 ResumeTable 语义
- 任何阶段：若工期超 1.5 倍估算 → 暂停评估

### 12.4 明确不做

1. 不引入 LangChain model 抽象（ADR-002）
2. 不引入 LangChain prebuilt（createReactAgent/ToolNode）
3. 不做全量 agent 化（ADR-006）
4. 不做多租户（单 account 隔离够用）
5. 不继承 demo 的 orchestrator.ts / loop-adapter.ts（ADR-005）

---

## 附录 A：与旧文档的关系

| 文档 | 状态 | 关系 |
|---|---|---|
| `loop-engine-replacement-eval.md` | 保留 | 选型评估，本文档继承其结论（ADR-001） |
| `loop-engine-design.md` | SUPERSEDED | 自研引擎设计，被 LangGraph 替代 |
| `langgraph-migration-design.md` | SUPERSEDED | 迁移方案作废，但技术调研有效 |
| `architecture-roadmap.md` | 取代 | 四工作线分析被本文档绿地重写取代 |
| `GraphState-memory-design.md` | 保留 | 三铁律设计，本文档 §6.4 继承 |

## 附录 B：设计文档方法论来源

本文档结构基于业界规范：
- [arc42 模板](https://arc42.org/overview/)（12 章架构文档黄金标准）做骨架
- [LangGraph ARCHITECTURE.md 范例](https://github.com/kchia/langgraph-research-agent/blob/main/docs/ARCHITECTURE.md)（LLM 专项：状态/路由/阈值）
- [Kubernetes KEP](https://www.kubernetes.dev/resources/keps/)（生产就绪维度）
- [matklad: ARCHITECTURE.md 指南](https://matklad.github.io/2021/02/06/ARCHITECTURE.md.html)（模块地图）

## 附录 C：完整 SQLite DDL

```sql
-- accounts：数据隔离边界
CREATE TABLE accounts (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);

-- sessions：显式会话（= LangGraph thread_id）
CREATE TABLE sessions (
  id              TEXT PRIMARY KEY,
  account_id      TEXT NOT NULL REFERENCES accounts(id),
  dashboard_id    TEXT NOT NULL REFERENCES dashboards(id),
  status          TEXT NOT NULL,           -- idle|running|suspended|blocked|committing
  current_version_id TEXT REFERENCES versions(id),
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_sessions_account ON sessions(account_id);
CREATE INDEX idx_sessions_dashboard ON sessions(dashboard_id);

-- dashboards：大屏
CREATE TABLE dashboards (
  id                TEXT PRIMARY KEY,
  account_id        TEXT NOT NULL REFERENCES accounts(id),
  name              TEXT NOT NULL,
  status            TEXT NOT NULL,         -- generating|completed|published|needs_attention
  cover_path        TEXT,
  current_version_id TEXT REFERENCES versions(id),
  created_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at        TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_dashboards_account ON dashboards(account_id);

-- versions：版本（回退=新建节点）
CREATE TABLE versions (
  id              TEXT PRIMARY KEY,
  dashboard_id    TEXT NOT NULL REFERENCES dashboards(id),
  label           TEXT NOT NULL,
  summary         TEXT,
  html_path       TEXT NOT NULL,
  data_path       TEXT,
  screenshot_path TEXT,
  graph_memory    TEXT,                    -- JSON：提交时冻结的 GraphState 快照
  published       INTEGER NOT NULL DEFAULT 0,
  public_url      TEXT,
  is_current      INTEGER NOT NULL DEFAULT 0,
  parent_version_id TEXT REFERENCES versions(id),
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_versions_dashboard ON versions(dashboard_id);

-- chat_messages：对话消息（五型联合）
CREATE TABLE chat_messages (
  id              TEXT PRIMARY KEY,
  session_id      TEXT NOT NULL REFERENCES sessions(id),
  kind            TEXT NOT NULL,           -- user|agent|clarification|problem|system
  payload         TEXT NOT NULL,           -- JSON
  seq             INTEGER NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_messages_session_seq ON chat_messages(session_id, seq);

-- events：事件溯源（SSE 补发）
CREATE TABLE events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id      TEXT NOT NULL REFERENCES sessions(id),
  seq             INTEGER NOT NULL,
  type            TEXT NOT NULL,
  payload         TEXT NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(session_id, seq)
);
CREATE INDEX idx_events_session_seq ON events(session_id, seq);

-- mcp_data_sources：MCP 数据源
CREATE TABLE mcp_data_sources (
  id              TEXT PRIMARY KEY,
  account_id      TEXT NOT NULL REFERENCES accounts(id),
  name            TEXT NOT NULL,
  url             TEXT NOT NULL,
  auth_type       TEXT NOT NULL,           -- none|bearer|header|hmac
  creds_cipher    TEXT,
  enabled         INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_datasources_account ON mcp_data_sources(account_id);

-- model_settings：模型设置（每 account 一份）
CREATE TABLE model_settings (
  account_id      TEXT PRIMARY KEY REFERENCES accounts(id),
  provider        TEXT,
  api_base        TEXT NOT NULL,
  api_key_cipher  TEXT NOT NULL,
  model           TEXT NOT NULL,
  planner         TEXT,                    -- JSON: RoleModelConfig
  coder           TEXT,
  vision          TEXT,
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- publish_configs：发布配置（每 account 一份）
CREATE TABLE publish_configs (
  account_id      TEXT PRIMARY KEY REFERENCES accounts(id),
  target          TEXT NOT NULL DEFAULT 'local',
  local_host      TEXT,
  endpoint        TEXT,
  access_key      TEXT,
  secret_key_cipher TEXT,
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- quota：配额（每 account 一份）
CREATE TABLE quota (
  account_id      TEXT PRIMARY KEY REFERENCES accounts(id),
  max_dashboards  INTEGER NOT NULL DEFAULT 10,
  updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
);
```

## 附录 D：完整 API 端点表

挂载于 `/api/v1`，全部经 principal 中间件解析当前 account（见 §8.1）。

| Method | Path | 说明 |
|---|---|---|
| POST | `/sessions/:dashboardId/enter` | 进入工作台，返回快照 |
| POST | `/sessions/:dashboardId/leave` | 离开（任务续跑） |
| POST | `/sessions/:dashboardId/messages` | 发消息（生成中排队） |
| POST | `/sessions/:dashboardId/messages/:id/answers` | 回答澄清 |
| POST | `/sessions/:dashboardId/options/:optionId` | 选问题卡片选项 |
| GET | `/dashboards` | 大屏列表 |
| POST | `/dashboards` | 新建（body: name） |
| POST | `/dashboards/:id/rename` | 重命名 |
| DELETE | `/dashboards/:id` | 删除 |
| POST | `/dashboards/:id/cover` | 设封面 |
| GET | `/dashboards/:id/versions` | 版本列表 |
| GET | `/dashboards/:id/versions/:vid/export` | 下载 HTML |
| POST | `/dashboards/:id/versions/:vid/rollback` | 回退=新建节点 |
| POST | `/dashboards/:id/versions/current` | 回当前版 |
| GET/PUT | `/settings` | 模型设置 |
| POST | `/model-gateway/probe` | 测连通（永不抛错） |
| GET/PUT | `/data-sources` | 数据源 |
| POST | `/data-sources/probe` | 测数据源 |
| GET/PUT | `/publish-config` | 发布配置 |
| POST | `/dashboards/:id/publish` | 发布 |
| GET | `/quota` | 查配额 |
| GET | `/sessions/:dashboardId/events` | SSE 事件流（14 类，Last-Event-ID 补发，15s 心跳） |

SSE 14 类事件：`message, messageUpdated, stage, step, issue, blocker, previewReady, previewBuilding, versionAdded, runStatus, dashboardUpdated, assist, graph, publishProgress`
