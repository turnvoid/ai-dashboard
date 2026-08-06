# AI 大屏生成系统 · 设计文档

> **文档类型**：系统设计文档（Design Doc）
> **读者**：系统实现者、架构评审者
> **立意**：这份文档描述**目标系统本身**——它是什么、怎么设计、关键取舍的理由。读者读完能回答：① 系统要达成什么？② 架构怎么划分、各部分怎么协作？③ 每个关键技术决策为什么这么选？
>
> **如何阅读**：从头读到尾即建立完整系统观。本文自洽，不依赖外部文档跳转。

---

## §1 系统定位与目标

> 这一章讲清楚：系统是什么、边界在哪、要达成哪些质量目标。后面所有设计决策都会回溯到这里。

### 1.1 系统是什么

**一句话**：用户用自然语言描述需求，AI 自动生成一个**可二次开发的 Vue 数据大屏工程**，支持实时预览、校验修复、多版本管理、一键发布。

**产物形态**：标准 **Vue 3 + TypeScript 工程**——能本地 `npm install && npm run dev` 起开发服务器，能 `npm run build` 出生产包，用户拿到的是可工程化维护的代码，能改、能扩展、能接入真实构建链。

**部署形态**：AKSK 认证的单用户桌面应用——Electron 客户端（用户界面）+ Node 服务端（AI 编排与生成）。单用户不等于单账户：系统按 `accountId` 做数据隔离，为未来多用户预留。

### 1.2 设计目标

系统要达成的核心能力：

- **G1 统一编排运行时**：一套基于 LangGraph 的图状态机驱动整个生成流程，流程定义声明式、可校验、可演进
- **G2 产物工程化**：产出标准 Vue 工程，可开发 / 可构建 / 可导出 / 可二次维护
- **G3 数据隔离**：所有业务数据强制按 `accountId` 隔离，数据访问层强制带隔离条件
- **G4 类型化契约**：节点产出的输入输出用 zod schema 自描述，编译期可校验，消除隐式口头约定
- **G5 可靠存储**：SQLite 存业务元数据 + 文件系统存大产物，事务保证一致性，任意中断点可恢复
- **G6 可中断可恢复**：数分钟的长流程任意中断点可续跑，跨服务重启不丢进度
- **G7 声明式图表**：LLM 产出声明式配置而非手画图形，稳定、可校验、可编辑

### 1.3 非目标（明确不做）

划清边界，避免范围蔓延：

- 不做多租户（单 account 隔离够用，多租户是 G3 的远期延伸）
- 不全量 agent 化（保持固定 workflow + 局部 agent，见 §6 ADR-6）
- 不引 LangChain model 抽象（裸调 OpenAI 兼容协议，见 §6 ADR-2）
- 不在本文档定义前端详细架构（只定 API 契约，前端实现另文）
- 不实现具体认证方式（定义 principal 抽象接口，认证实现可插拔注入）

### 1.4 质量属性（设计要达成的 5 维）

每个子系统设计都会回溯到这几条。这是"好架构"的可验证定义。

| 质量属性 | 目标 | 主要由哪个子系统保证 |
|---|---|---|
| **可维护性** | 业务逻辑变更影响范围可控，编译期可校验，不发散 | §3.1 编排契约（G4）、四层分层 |
| **可扩展性** | 加新节点/新图表类型/新挂起场景，改动集中且安全 | §3.1 defineNode、§3.3 适配器注册表 |
| **可靠性** | 流程可跨重启续跑，任意中断点可恢复，落盘不丢不脏 | §3.4 三铁律、§3.1 checkpoint |
| **可观测性** | 生成不是黑盒，进度/阶段/动作流/流程图用户可见 | §3.5 SSE 14 事件、§5 可观测性 |
| **安全性** | 用户数据隔离，密钥加密保管，认证可插拔 | §3.4 account 隔离、§5 安全性 |

---

## §2 整体方案

> 先用一张图和一段话让人看懂全局，再展开细节。本章是"系统地图"，§3 是"每个区怎么建"，§4 是"地图上怎么跑"。

### 2.1 核心思路

> 一段话讲清系统怎么达成 §1 的目标。

用 **LangGraph.js 的图状态机**做流程编排（G1），节点内**裸调 LLM**（不引 LangChain model 抽象）；节点产出用 **zod schema 自描述契约**（G4，编译期可校验）；业务元数据存 **SQLite**、大产物（Vue 工程）存**文件系统**，所有数据按 **accountId 隔离**（G3/G5）；LLM 产出**标准 Vue 工程**（G2）；图表用**声明式配置 + 适配器**（G7）。固定 workflow 主体 + check/repair 局部 agent，跑通"需求 → 取数 → 生成 → 校验 → 修复 → 落盘"全链路。

### 2.2 四层架构

> 解决"模块怎么划分、依赖怎么走"。这是可维护性（§1.4）的骨架。

```mermaid
flowchart TD
    subgraph L1["API 层 · 协议入口"]
        direction LR
        R["routes/<br/>REST + SSE"]
        MW["middleware/<br/>principal 鉴权 + 错误处理"]
    end
    subgraph L2["编排层 · 流程大脑"]
        direction LR
        G["graph/<br/>LangGraph StateGraph"]
        N["nodes/<br/>7 节点函数（裸调 LLM）"]
    end
    subgraph L3["领域层 · 业务规则"]
        direction LR
        S["services/<br/>Dashboard/Version/Session"]
        D["domain/<br/>matcher · vue 逻辑 · validator"]
    end
    subgraph L4["基础设施层 · 技术副作用"]
        direction LR
        DB["db/<br/>SQLite schema + repo"]
        LLM["llm/<br/>gateway 裸调"]
        FS["fs/<br/>artifact 存储"]
        MCP["mcp/<br/>取数"]
        CP["checkpoint/<br/>FsCheckpointer"]
        VUE["vue-validator · vue-builder<br/>子进程"]
    end

    L1 --> L2
    L1 --> L3
    L2 --> L3
    L2 --> L4
    L3 --> L4
```

**依赖铁律（违反则架构腐化）**：

1. **依赖只能从上往下**。换 SQLite→Postgres 只动基础设施层，上层零改动；编排引擎不认识 Express，可脱离 HTTP 单测。
2. **基础设施不依赖任何人**。所有技术副作用（LLM 调用/文件读写/子进程/加密）封装在此，上层拿到干净接口。
3. **类型契约单向流动**。业务类型唯一定义在客户端 `types/`，服务端 `import type` 原样引用禁止改名——两端字段不一致是异步流程最隐蔽的 bug，编译器替我们守住。

**层职责**：
- **API 层**：只做协议翻译——收 REST、推 SSE、解析 principal 身份。不含业务逻辑。
- **编排层**：驱动"需求→大屏"的 7 步状态机，处理挂起/恢复/跨重启续跑。节点是普通 async 函数，内部裸调 LLM，不认识 HTTP。
- **领域层**：业务规则与跨实体协调。API 不直接调引擎（经 SessionService），finish 节点不直接写存储（经 VersionService）——领域服务是编排与存储间的隔离层。
- **基础设施层**：与技术细节交互，被上层依赖。换 provider/换存储/加密钥管理，只动这层。

### 2.3 数据流主线

> 关键认知：运行时数据流是**主干串行 + 节点内 fan-out 并发**——7 节点主干顺序推进，其中 fetch/coder/check 三个节点在内部用 fan-out 派发并行子任务（§3.1.10）。下面用泳道序列图展示一次直通生成（省略挂起/修复分支，分支细节见 §4.1）——重点看**LoopEngine 何时驱动节点、何时调 LLM、哪里 fan-out 并发、何时落盘**。

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant C as 客户端
    participant LE as LoopEngine<br/>(编排引擎+节点+领域服务)
    participant L as LLM
    participant DB as 存储<br/>(SQLite+FS)

    U->>C: 描述需求
    C->>LE: POST /messages（经 API 层）
    LE-->>C: 202（异步，不阻塞）
    Note over LE: LoopEngine 启动，驱动 7 节点流程

    LE->>L: planner 节点：理解需求
    L-->>LE: 需求分析
    LE->>L: match 节点：选模板（模块化匹配）
    L-->>LE: 布局+组件模板

    Note over LE: fetch 节点：调 MCP 取数
    LE->>DB: 原始数据落盘 raw.json（排查用）
    Note over LE,L: fetch fan-out：LLM 适配多数据源并发
    par 多数据源并发
        LE->>L: 适配子节点 A：原始数据→标准 {rows,schema,meta}
        L-->>LE: 标准数据 A
    and
        LE->>L: 适配子节点 B：原始数据→标准 {rows,schema,meta}
        L-->>LE: 标准数据 B
    end
    LE-->>C: SSE previewBuilding（经 API 层翻译）
    C->>C: @vue/repl 编译预览

    LE->>L: coder：产骨架（定布局+占位）
    L-->>LE: 骨架 + 组件槽位清单
    Note over LE,L: coder fan-out：组件级并发生成
    par 各组件并发
        LE->>L: componentGen 子节点：组件 1
        L-->>LE: .vue 文件 1
    and
        LE->>L: componentGen 子节点：组件 2
        L-->>LE: .vue 文件 2
    and
        LE->>L: componentGen 子节点：组件 N
        L-->>LE: .vue 文件 N
    end
    LE-->>C: SSE previewBuilding（每文件增量）
    C->>C: @vue/repl 增量编译预览

    Note over LE,L: check 节点：fan-out 多维校验并发
    par 多维并发
        LE->>LE: vue-tsc 类型检查
    and
        LE->>LE: 图表声明校验
    and
        LE->>L: 视觉审查（截图）
        L-->>LE: 视觉 Issue
    end
    LE->>LE: finish 节点：调 VersionService.commit

    LE->>DB: 事务写（Vue 工程→FS，版本→SQLite）
    LE-->>C: SSE versionAdded（经 API 层翻译）
    C->>U: 新版本可预览/导出
```

**泳道说明**：
- **用户 / 客户端** 在客户端进程——跨进程交互只有 REST（上行）和 SSE（下行）
- **LoopEngine** 是服务端的主角：驱动节点推进流程、节点内调 LLM、finish 经领域服务落盘。这里把编排引擎 + 节点 + 领域服务画在一起（它们同进程，经函数调用协作），API 层作为协议入口在边上注明（`经 API 层`）
- **LLM** 单独成泳道——明确展示哪些环节调 LLM（planner / match / 数据适配子节点 / coder 骨架+组件子节点 / check 视觉审查），这是耗时和成本的主要来源
- **存储**泳道：finish 节点事务写（Vue 工程→FS、版本→SQLite）是落盘的唯一关口；fetch 取数后原始数据落 raw.json 供排查

**fan-out 并发**（图中的 `par` 块）：fetch（多数据源 LLM 适配）、coder（骨架定后组件级并发）、check（多维校验并发）三个节点在内部用 `ctx.fanOut()` 派发并行子任务。并发机制详见 §3.1.10。主干其余节点（planner/match/finish）是串行的。

**三个真实运行时边界**（数据物理穿越的地方）：

1. **客户端 ↔ LoopEngine**（REST/SSE 跨进程，经 API 层）——唯一的外部通道
2. **LoopEngine → LLM**（HTTP 调模型）——耗时主要来源，异步流式；fan-out 时多个子任务并发调
3. **LoopEngine → 存储**（finish 节点事务写）——产物落盘的唯一关口

**两个容易误解的认知**：
- **LoopEngine 不直接写持久化存储**。引擎只驱动节点；落盘是 finish 节点调领域服务（VersionService.commit）完成的。引擎自己只写 checkpoint（基础设施层）。
- **LoopEngine 不直接发 SSE**。节点只调 `ctx.report(detail)`，API 层翻译成 SSE 事件。引擎不认识 Express（分层原则）。

> 本图是一次**直通生成**的主干（planner→fetch→coder→check→finish 全过）。含挂起澄清、修复回环、实时预览细节的完整场景见 §4.1。

### 2.4 技术选型一表清

| 选型 | 选择 | 为什么（回溯到 §1 目标） | 被否方案（详见 §6） |
|---|---|---|---|
| 流程编排 | **LangGraph.js v1.x** | 有环图 + interrupt HITL + checkpointer 一等公民；恢复点框架自动算 | 自研引擎 / XState |
| LLM 调用 | **裸 HTTP fetch**（OpenAI 兼容） | 不绑框架节奏、依赖不膨胀、调试透明 | LangChain ChatModel 抽象 |
| 存储 | **SQLite + 文件系统** | 单进程单写者 SQLite 足够（零运维）；大产物 >1MB 走 FS | Postgres / 全量事件溯源 |
| 产物形态 | **Vue 3 + TS 工程** | 可二次开发、可构建、可维护（G2） | 单文件 HTML |
| 图表 | **ECharts + 声明式适配器** | LLM 训练覆盖厚、交互开箱即用、零渲染器维护 | 手写 SVG / 自研渲染器 |
| 客户端预览 | **@vue/repl 浏览器编译** | 边生成边编译、无需服务端构建 | iframe 加载静态 HTML |

---

## §3 详细设计

> 按子系统展开。每个子系统**先讲它要达成什么能力、为什么这样设计（Why），再讲方案（How）**。

### 3.1 流程编排子系统（LoopEngine）

> **达成**：G1（统一运行时）+ G4（类型化契约）+ G6（可中断可恢复）。
>
> **LoopEngine 是什么**：一层业务无关的封装，把 LangGraph 的图能力包装成**声明式、类型化、可校验的业务节点契约**。业务节点只说"我读什么、产什么、要不要问用户、要不要并发子任务"，不碰 LangGraph 的 StateGraph/addNode/Command/checkpoint 等使用细节。

#### 3.1.1 为什么需要 LoopEngine（直接用 LangGraph 会怎样）

直接用 LangGraph 写业务节点，开发者要直面一堆"框架使用细节"——它们和业务逻辑无关，却会渗透进每个节点：

| LangGraph 原生要做的 | 是业务关心的事吗 |
|---|---|
| 手写 `StateGraph.addNode/addEdge/addConditionalEdges` 装配图 | 否——业务只想说"流程由哪些节点组成、怎么连" |
| 手写共享 State 的 reducer 合并逻辑 | 否——业务只想说"我产出这些字段" |
| state 是 `Record<string, unknown>`，无类型 | 否——业务要类型安全（字段改名/写错只能运行时崩） |
| interrupt 挂起要配 checkpointer + thread_id | 否——业务只想说"这里要问用户" |
| resume 用 `Command({resume})` 或 `update_state` | 否——业务不想管"答案怎么传回" |
| HITL 拆节点的规矩（控制流依赖重算→拆）每个节点自己记 | 否——这是通用纪律，该框架管 |
| 跨重启续跑要手动配 checkpoint | 否——业务只想说"流程要能断点续跑" |

这些细节若渗透进业务节点，节点代码会被框架用法绑架，难以维护演进。LoopEngine 把它们封装掉，给业务一套干净的契约。

#### 3.1.2 LoopEngine 满足哪些业务需求（机制映射表）

> **这是 LoopEngine 的核心总览**：每一项业务需求，对应一个 LoopEngine 机制，封装掉一类 LangGraph 细节。后续各节展开每项机制的细节。

| 业务需求 | LoopEngine 机制 | 封装了什么 LangGraph 细节 | 详见 |
|---|---|---|---|
| 流程声明式定义 + 装配期校验 | `defineFlow`（声明 nodes/edges/state） | StateGraph.addNode/addEdge | §3.1.5/3.1.6 |
| 节点契约类型化（读什么/产什么） | `defineNode` 的 inputSchema/outputSchema（zod） | 无类型的 state（LangGraph 是 Record） | §3.1.5 |
| 节点产出规范（统一 return） | 节点 return partial state + reducer 自动合并 | 手写 reducer 合并 | §3.1.5 |
| 挂起问用户 + 恢复继续 | `ctx.waitForUser`（封装 interrupt） / interrupt_before | interrupt + Command(resume) / update_state | §3.1.7 |
| 多轮澄清收敛 | 条件边回环 + clarifyRound(state) + maxRounds(config) | 手写条件边 + 计数器 | §3.1.7 |
| HITL 拆节点纪律 | "控制流依赖重算→拆 prepare+confirm"原则 | 拆节点的规矩框架化 | §3.1.7 |
| 跨重启续跑 | checkpoint 透传（thread_id = sessionId） | 手动配 checkpointer | §3.1.8 |
| 节点超时保护 | ctx.signal（看门狗） | AbortSignal 管理 | §3.1.9 |
| 并发子任务 | ctx.fanOut（封装 Send） | Send/map-reduce 手写 | §3.1.10 |
| LLM 调用规范 + 可校验修复 | llm.call（文件即 prompt + 校验-修复循环） | chatStream/extractJson/normalize | §3.6 |

#### 3.1.3 三层堆叠（这些机制怎么协作）

```mermaid
flowchart TB
    subgraph T3["③ 业务节点（声明式契约）"]
        B["defineNode: inputSchema/outputSchema/config/execute<br/>说清'读什么/产什么/要不要问用户/要不要并发'"]
    end
    subgraph T2["② LoopEngine（业务无关封装）"]
        L["defineFlow 装配 + 装配校验<br/>共享 State + reducer 机制<br/>ctx 能力（waitForUser/fanOut/report/signal）<br/>HITL 拆节点纪律 + interrupt_before 翻译<br/>checkpoint 透传（thread_id=sessionId）<br/>llm.call 封装"]
    end
    subgraph T1["① LangGraph（能力提供方）"]
        G["StateGraph / interrupt / Command / Send / BaseCheckpointSaver"]
    end
    T3 -->|defineNode 声明 → LoopEngine 翻译成图| T2
    T2 -->|适配成 StateGraph + 节点 + 边 + interrupt| T1
```

**③业务节点**用 defineNode 声明自己（inputSchema/outputSchema/config/execute），不碰任何 LangGraph 细节。业务依赖（LLM/MCP/模板库）是这一层的全局单例，节点直接 import 引用，不经 LoopEngine 中转。
**②LoopEngine** 把 defineNode/defineFlow 翻译成 LangGraph 的图（节点函数、边、reducer、interrupt 配置），并提供 ctx 能力和 llm.call。它**不认识任何业务概念**（不知道 understanding/coder 是什么）。
**①LangGraph** 提供图运行时（执行/挂起/恢复/持久化）。

**分工原则：能力下沉、业务上浮**。LangGraph 提供能力，LoopEngine 把能力封装成业务无关的声明式契约，业务节点只管业务。任何一层可独立演进——换编排引擎只动 ①② 的适配，业务节点零改动。

#### 3.1.4 LoopEngine 不做什么（边界）

- **不认识业务概念**：不知道 understanding/coder/match 是什么，只提供通用节点契约。业务节点和业务依赖都由 ③ 层自己管。
- **不抹平重跑模型**：HITL 的 interrupt 重跑是 LangGraph 的固有特性（§3.1.7 已论证做不到协程式假象）。LoopEngine 不藏这个代价，而是通过"拆节点纪律 + interrupt_before 机制"把它**有节制地暴露给业务**——让业务节点用干净的约定应对，而非假装它不存在。
- **不管业务依赖的生命周期**：LLM/MCP 是全局单例，节点直接 import，不经 LoopEngine 创建/注入。

> 以下各节展开每项机制：§3.1.5 节点契约、§3.1.6 流程拓扑、§3.1.7 HITL 挂起、§3.1.8 续跑、§3.1.9 看门狗、§3.1.10 fanOut、§3.1.11 节点细化。

#### 3.1.5 节点契约（defineNode / defineFlow）



> **Why**：节点之间要传递数据（planner 的产出喂给 coder），如果契约是隐式口头约定（"coder 去读 planner 的 text 字段"），字段改名或写错都只能运行时崩。治本之道是把契约从"口头约定"提升为"zod schema 自描述 + 共享 State + 编译期校验"。

##### 核心原则：共享 State 是唯一数据通道

沿用 LangGraph 的核心范式：**所有节点读写同一个共享 State**。节点不硬编码"我从哪个上游取"——它只声明 inputSchema（我要什么字段），引擎从共享 State 抽对应字段给它。多上游写同名字段时，由该字段的 reducer 自动合并（LangGraph 原生）。

这让节点和流程拓扑解耦：换上游（如 planner 拆成两个节点），只改共享 State 的字段来源，消费节点零改动。

> **首节点例外**：流程的第一个节点（如 understanding）没有上游，它的 inputSchema 不是从共享 State 抽，而是**引擎入口直接注入**（API 层启动 LoopEngine 时把用户输入传给首节点，见 §3.1.11.1）。其余节点一律从共享 State 抽。

##### defineNode —— 节点自描述

```ts
// nodes/coder.node.ts —— 一个文件 = 一个节点的全部
import { llm } from '@/infra/llm'          // 业务依赖：全局单例，直接引用
import { templateStore } from '@/infra/templates'

export default defineNode({
  id: 'coder',
  name: '编写页面',
  inputSchema: z.object({                   // 声明我要什么字段（从共享 State 抽）
    requirement: z.string(),                //   来自 planner
    modules: z.array(MatchModule),          //   来自 match
    dataUsage: z.array(DataUseEntry).default([])  // 来自 fetch
  }),
  outputSchema: z.object({                  // 声明我产出什么（写回共享 State）
    projectFiles: z.record(z.string()),
    summary: z.string()
  }).strict(),
  config: {                                 // 节点私有可调参数（框架原样透传给 execute，不解析语义）
    componentTimeoutMs: 120_000,            //   单组件生成超时
    maxConcurrentComponents: 4              //   fan-out 并发上限
  },
  async execute(ctx, input, config) {       // 三参：(ctx, input, config)
    // input 已由引擎从共享 State 按 inputSchema 抽好，类型自动推导
    // config 是 defineNode 头声明的私有参数，原样注入
    // 业务依赖（llm/templateStore）直接 import 引用，不经 ctx/config 参数
    const result = await llm.call('coder.gen', {     // 文件即 prompt 调用（§3.6）
      requirement: input.requirement,
      modules: input.modules,
      dataUsage: input.dataUsage
    })
    ctx.report('已生成 N 字')                 // ctx 能力：汇报进度
    return { projectFiles: result.files, summary: result.summary }   // return 进 State（reducer 合并）
  }
})
```

**config —— 节点私有可调参数**：

节点除了 ctx（每次变的运行时能力）和 input（每次变的上游产出），还有一类**实现者调参时才改、运行时不变的静态常量**——澄清轮次、超时上限、并发数、重试次数。这类参数放 `config` 字段，和业务逻辑分离：

| 东西 | 什么变 | 放哪 | execute 怎么拿 |
|---|---|---|---|
| **config**（maxClarifyRounds/超时/预算） | 实现者调参时改 | defineNode 定义头 | 第三参注入 |
| **业务依赖**（llm/mcp/templateStore） | 换 provider 时改，全局单例 | 顶部 `import` | 直接引用 |
| **input**（上游产出） | 每次执行都不同 | 共享 State | 第二参（按 inputSchema 抽） |
| **ctx**（运行时能力） | 每次 execute 不同 | 引擎构造 | 第一参 |

**分界铁律**：框架要读、影响编排的进顶层命名字段（inputSchema/outputSchema/artifacts）；节点私有、框架无视的进 config（框架原样透传给 execute，不解析）。config 可给 zod schema 自校验，但框架不校验语义。

zod schema 是**单一真源**：编译期类型（`z.infer`）+ 运行时校验（`.parse`）+ 序列化（→ JSON Schema 给前端画图）三合一。业务侧零样板，不写泛型参数、不手写 interface。

##### NodeContext —— 引擎给节点的运行时能力

ctx 只含"和编排引擎协作的能力"，业务能力（LLM/MCP）是全局单例不进 ctx：

```ts
interface NodeContext<S> {
  state: S                                    // 共享 State 只读视图（读上游产出/fan-out 合并结果/幂等守卫草稿）
  report: (detail: string) => void            // 汇报进度（→ SSE）
  signal: AbortSignal                         // 中止（看门狗触发）
  waitForUser: <T>(p: unknown) => Promise<T>  // 挂起等用户答案（→ interrupt，见 §3.1.7）
  fanOut: <T>(tasks: FanOutTask[]) => Promise<FanOutResult<T>[]>  // 派发并行子任务（→ Send，见 §3.1.10）
}
```

> **为什么业务依赖（LLM/MCP）不进 ctx 也不进参数**：它们是程序启动就建好的全局单例，所有节点共享、内容不变。给不变的东西每次 execute 参数注入是多此一举——节点直接 import 引用即可。测试时替换单例实例本身（依赖注入容器的常规做法），不需要参数传 mock。引擎通过这种方式对业务依赖**一无所知**，保持业务无关。只有"每次执行会变的"（state/input/进度/中止/挂起/派发）才进 ctx。

##### NodeResult —— 两态

```ts
type NodeResult<TOutput> =
  | { kind: 'done'; output: TOutput }       // 完成，output 经 reducer 合并回 State
  | { kind: 'failed'; error: Error }        // 失败
```

> **没有 suspend 态**：挂起不是节点的"返回值"，是节点在 execute 体内调 `await ctx.waitForUser` 时，**底层 interrupt 抛特殊异常**把图暂停（见 §3.1.7 重跑模型）。节点自己不 return 挂起——挂起是异常流，不在 NodeResult 里。因此 defineNode **不需要预先声明 suspends/resumeType**——想挂起就在 execute 里 await waitForUser，异常由框架捕获转成图暂停。

##### defineFlow —— 显式装配 + 共享 State 声明 + 装配期校验

```ts
export const createDashboardFlow = defineFlow({
  // 共享 State 定义：每个字段可挂 reducer（多写者合并语义）
  state: {
    inputText: field<string>(),
    plannerResult: field<PlannerOutput>(),
    matchResult: field<MatchOutput>(),
    componentFiles: field<Record<string,string>>(  // fan-out 多子节点写，reducer 合并
      (old, next) => ({ ...old, ...next })
    ),
    // ... 其他字段
  },
  nodes: [planner, match, fetch, coder, check, repair, finish],
  edges: [
    { from: 'planner', to: 'match' },
    { from: 'check', to: 'finish', guard: 'isPassed' },
    { from: 'check', to: 'repair' },
    { from: 'repair', to: 'check' }
  ],
  guards: { isPassed: (state) => (state.checkResult?.issueIds?.length ?? 0) === 0 }
})
```

`defineFlow` 从 `nodes` 推导 id 字面量联合，`edges` 的 from/to 被约束——**写错节点名 tsc 直接报错**。reducer 在 state 字段上声明（默认 last-writer-wins 覆盖，可换 map 合并/数组拼接/自定义）。

##### 契约校验边界

| 错误类型 | 防线 | 说明 |
|---|---|---|
| input 字段访问错（`input.wrongField`） | 编译期 ✅ | zod object 推导精确 |
| output 字段类型不匹配 | 编译期 ✅ | NodeResult<TOutput> 约束 |
| edge 引用未注册节点 id | 编译期 ✅ | TNodes 字面量联合 |
| output 多余字段 | 运行时 ✅ | `outputSchema.strict()` 兜底（TS excess check 对 return 不触发） |
| 上游产出不符合下游 inputSchema（如 LLM 少字段） | 运行时 ✅ | 引擎交接时 `inputSchema.parse` 校验 |
| 多写者字段无 reducer | 运行时 ✅ | defineFlow 装配校验：多入边写同字段必须有 reducer |

> **诚实标注**：两个"编译期挡不住"的根因相同——TypeScript 的 excess/字面量检查只对"直接字面量赋值给已注解变量"触发，对"函数体 return 推断"不触发。只能运行时 parse 补。

#### 3.1.6 流程拓扑（含 HITL 拆节点）

> 去掉模块外壳，编排引擎内部是一条**主线性管道 + 一个 check↔repair 回环 + 若干 HITL 拆节点**。
>
> **为什么有的阶段拆成两个节点**：LangGraph 的 HITL 机制（§3.1.7）下，如果"interrupt 前有 LLM 调用 + 基于结果决定是否 interrupt"，resume 重跑会让控制流错乱。解法是把这种阶段拆成 prepare（无 HITL，LLM 进 state）+ confirm（从 state 读，只管 HITL）。拆节点不是为了拆，是 LangGraph 重跑模型的必然要求。

```mermaid
flowchart LR
    UA[understanding.analyze<br/>意图分析] --> UC[understanding.clarify<br/>澄清]
    UC -.->|clarifyRound 用尽/未用完且还阻塞| UC
    UC --> FP[fetch.prepare<br/>拉目录+推荐]
    FP -. interrupt_before .-> FC[fetch.confirm<br/>用户选+取数]
    FC --> MP[match.prepare<br/>拆模块+配组件]
    MP -->|有命中| CO[coder<br/>LLM 产 Vue 工程]
    MP -->|无命中| MC[match.confirm<br/>用户确认]
    MC --> CO
    CO --> CH[check<br/>四层校验]
    CH -->|通过| FN[finish<br/>提交版本]
    CH -->|有错误| R[repair<br/>组件级补丁]
    R --> CH
```

| 阶段 / 节点 | 做什么 | HITL 机制 | 详见 |
|---|---|---|---|
| **understanding.analyze** | LLM 理解需求，产 analysis + 判要不要澄清 | 无 | §3.1.11.1 |
| **understanding.clarify** | 多轮澄清收敛（条件边回环） | interrupt()，maxRounds 限制 | §3.1.11.1 |
| **fetch.prepare** | 拉数据源 catalog + LLM 推荐数据 | 无 | §3.1.8.2 |
| **fetch.confirm** | 用户选数据 + 取真实数据 | **interrupt_before**（每次必问，无重跑） | §3.1.8.2 |
| **match.prepare** | 基于真实数据拆模块 + 配组件 | 无 | §3.1.8.3（待重设计） |
| **match.confirm** | 无命中时用户确认 | interrupt() | §3.1.8.3（待重设计） |
| **coder** | LLM 产 Vue 工程（fan-out 组件并发） | — | §3.1.8.4（待重设计） |
| **check** | 四层校验 | — | §3.1.8.5（待重设计） |
| **repair** | 组件级补丁修复 | interrupt()（超预算升级） | §3.1.8.6（待重设计） |
| **finish** | VersionService.commit 落盘 | — | §3.1.8.7（待重设计） |

> **流程顺序的关键决策**：understanding → **fetch → match**（先取数再匹配），不是 planner → match → fetch。理由：match 看得见真实数据 schema 才能准确拆模块配组件；先 match 后 fetch 会让 match 盲猜。代价是 match 依赖 fetch 成功（fetch 全挂时 match 退化盲猜或挂起）。
>
> **布局模板前置**：用户在流程外的独立 UI 先选布局模板，作为 understanding 的输入透传到 match——match 优先用用户选的布局，没选才自动匹配。
>
> **本节是流程总览**。各节点的详细设计（契约/execute/上下游交接）见 §3.1.8 逐个细化。match 之后（coder/check/repair/finish）尚待重新设计，本表的描述是过渡态。

唯一的非线性是 **check↔repair 回环**（有错误就修复再校验，最多 2 次，超过升级人工）。其中 fetch/coder/check 在节点内部可用 fan-out 并发派发子任务（§3.1.7）。

#### 3.1.7 挂起 / 恢复（基于 LangGraph interrupt）

> **Why**：生成流程有多处需暂停问用户（需求模糊、取数全失败、修复超预算）。挂起恢复的设计决定"加新挂起场景"的成本。本系统用 LangGraph 的 `interrupt()` ——节点在 execute 体内调 `interrupt(payload)` 暂停图，用户答完后 `Command(resume)` 恢复。

##### 重跑模型（必须先建立的正确认知）

> **这是和直觉相反、但必须接受的 LangGraph 核心机制**。理解错了，整个挂起设计都会脱靶。

LangGraph 的 interrupt **恢复时不是从 `interrupt()` 调用处继续，而是从头重跑整个节点函数**。机制：

1. 首次执行：节点跑到 `interrupt(payload)` → 暂停图，checkpoint 存"节点边界"状态，payload 进 `__interrupt__`
2. 用户答完：`graph.invoke(new Command({ resume: 答案 }), {configurable:{thread_id}})`
3. **resume 时整个节点从头重跑**，重跑到 `interrupt()` 调用处时，**不再暂停，而是返回 resume 值**

```ts
async function someNode(state) {
  const prep = await doSomething()          // ← resume 时会再执行一次！
  const answer = interrupt("问题？")         // 首次：暂停；resume 重跑到这里：返回答案
  return { result: use(answer) }            // 用答案继续
}
```

`interrupt()` 的返回值：首次执行时它"暂停"（实际是抛特殊异常中断）；resume 重跑到这里时，它返回 `Command({resume})` 传进来的答案。

**三条铁律**（违反则出错）：
- **不能 try/catch 包 interrupt**：暂停是靠抛特殊异常实现的，包了就抓走了异常、挂起失效
- **interrupt 调用顺序必须确定**：不能条件性跳过 interrupt 调用（否则 resume 重跑时索引错乱）
- **interrupt 前的副作用必须幂等**：因为节点会重跑，interrupt 前的代码会重复执行。重算的 LLM 调用、重复的副作用都要避免——解法是把"重算/副作用"部分拆成独立节点，或用 state 守卫（见下）

##### 单轮挂起（幂等守卫）

interrupt 前若有重算（如 LLM 调用），resume 重跑会浪费。正解是**用 state 做幂等守卫**——首次算完落 state，重跑时命中跳过：

```ts
// nodes/fetch.node.ts —— 单轮挂起
async execute(ctx, input) {
  // 幂等守卫：重跑时复用 state 里的草稿，不重算
  const results = ctx.state.fetchDraft ?? await tryFetchAll(input.dataSources)

  if (!results.every(r => r.failed)) {
    return { usage: extract(results), summary: '...' }    // 没全失败，直接过
  }

  // 全失败 → interrupt 挂起问用户（单次 interrupt）
  const choice = await ctx.waitForUser({                     // waitForUser 底层 = interrupt
    reason: 'datasource_down',
    failedSources: results.map(r => r.source)
  })
  // resume 重跑到这里，choice 是用户的答案
  if (choice.action === 'useDemo') {
    return { usage: [], summary: '演示数据', fetchDraft: null }
  }
  return { usage: extract(results), summary: '...', fetchDraft: null }
}
```

> **`ctx.waitForUser` 是 LoopEngine 对 `interrupt()` 的封装**（§3.1.1 三层堆叠里②层的职责）：它包了 interrupt，加上类型推导。但**它不抹平重跑**——重跑是 LangGraph 的固有行为，封装层只让调用更顺手，不改机制。

##### 多轮澄清（条件边回环，不是节点内 while）

> ⚠️ **不要在节点内写 while 循环做多次 interrupt**。LangGraph 文档明确警告：节点重跑时 while 循环体会**指数级重复执行**，且 interrupt 索引会错乱。多轮交互的正解是**图级别的条件边回环**。

多轮澄清（如 planner 主题模糊要问几轮、match 无匹配要确认）的 correct 写法：**每次节点执行只调一次 interrupt，用条件边决定"再问一轮还是往下走"**。轮次计数在 state，不在节点内计数器。

拆节点形态（understanding 拆成 analyze + clarify，多轮回环作用在 clarify 上）：

```ts
// understanding.analyze 节点 —— 无 interrupt，纯计算，永不重跑
async execute(ctx, input) {
  const plan = await llm.call('understanding.analyze', {
    message: input.message,
    clarifyHistory: ctx.state.clarifyHistory ?? [],
    roundsUsed: ctx.state.clarifyRound ?? 0
    // prompt 注入剩余轮次，引导 LLM 在预算内尽快给出 analysis
  })
  return {
    analysis: plan.analysis,
    outOfScope: plan.outOfScope ?? false,
    needsClarify: plan.needsClarify,
    intro: plan.intro, questions: plan.questions
  }
}

// understanding.clarify 节点 —— 含 interrupt，多轮靠条件边回环
async execute(ctx, input, config) {
  // 不需澄清 or 轮次用尽 → 直接带 analysis 往下走
  if (!input.needsClarify || (ctx.state.clarifyRound ?? 0) >= config.maxClarifyRounds) {
    const forcedByBudget = input.needsClarify && (ctx.state.clarifyRound ?? 0) >= config.maxClarifyRounds
    return { analysis: input.analysis, forcedByBudget, clarifyRound: 0 }
  }
  // 需澄清 → interrupt 问（重跑代价小：只重读 state，无 LLM 重算）
  const answers = await ctx.waitForUser({ intro: input.intro, questions: input.questions })
  return {
    clarifyHistory: [...(ctx.state.clarifyHistory ?? []), { q: input.questions, a: answers }],
    clarifyRound: (ctx.state.clarifyRound ?? 0) + 1
  }
}
// 装配（defineFlow）：
//   条件边 clarify → (clarifyRound < maxClarifyRounds 且 还 needsClarify) ? analyze : fetch.prepare
//   每轮回环：clarify 更新 history/round → analyze 带新 history 重新分析 → clarify 再判
```

**机制限制 + LLM 注入（两层配合）**：
- **机制限制**（框架层）：`config.maxClarifyRounds` 硬封顶，轮次用尽强制往下走（带 `forcedByBudget` 标记，下游可据此用示例数据兜底），防止 LLM 无限问
- **LLM 注入**（prompt 层）：把剩余轮次写进 prompt（`understanding.analyze.md` 的 `{{roundsUsed}}` → 推导剩余），引导 LLM 在预算内尽快收敛出 analysis——澄清的目的不是问问题本身，是逼出 analysis

**分工**：节点管语义（LLM 判够不够清楚，这是节点独有知识）；框架管计数和封顶（条件边 + state.clarifyRound）。轮数用尽仍阻塞时强制往下走，不无限循环。

> **多轮澄清是 understanding.clarify 的专属**（maxClarifyRounds:2）。其他节点的 HITL 形态各异：fetch.confirm 用 interrupt_before（每次必问，无重跑）、match.confirm 和 repair 升级用 interrupt()（动态问，单轮）。每种 HITL 的机制选择见 §3.1.3 总览表的"HITL 机制"列。

##### interrupt_before：每次必问、无重跑的备选机制

> **Why**：`interrupt()` 是节点内动态暂停，但 resume 会重跑整个节点。对于"每次必问"的场景（如 fetch 每次取完数都要让用户确认选哪些），用 `interrupt_before` 可以**完全避开重跑**。

`interrupt_before` 是**编译图时声明**的暂停点——在指定节点运行**之前**暂停：

```ts
const graph = builder
  .addNode("fetchPrepare", fetchPrepareNode)
  .addNode("fetchConfirm", fetchConfirmNode)
  .addEdge("fetchPrepare", "fetchConfirm")
  .compile({
    checkpointer,
    interrupt_before: ["fetchConfirm"]   // ← fetchConfirm 运行前暂停
  })
```

**关键区别**（vs interrupt()）：
- `interrupt()` 是节点**跑到一半**暂停 → resume **重跑整个节点**，interrupt 前的代码重复执行
- `interrupt_before` 是节点**还没开始**就暂停 → resume 时节点**首次执行**，**没有重跑**（因为之前没跑过）

**用户答案怎么传回**：interrupt_before 不走 interrupt() 返回值，而是用 `update_state` 把答案写进 state，confirm 节点从 state 读：

```ts
// 暂停后，用户答完，把答案更新进 state
await graph.updateState(config, { selectedDataIds: [...] })

// fetchConfirm 节点首次执行，从 state 读答案
async function fetchConfirmNode(state) {
  const datasets = await mcp.fetchData(state.selectedDataIds)
  return { datasets }
}
```

**两种 HITL 机制的分用原则**：

| 场景特征 | 机制 | 理由 |
|---|---|---|
| **每次必问**（如 fetch 数据确认） | interrupt_before | 无重跑，干净 |
| **动态决定问不问**（如澄清/模板确认/超预算） | interrupt() | interrupt_before 是静态的，不能"这次问下次不问" |

> **拆节点 = interrupt_before 的自然形态**：用 interrupt_before 的前提就是"拆成 prepare + confirm 两个节点"（prepare 先跑完 return 进 state，confirm 前 interrupt_before）。所以前面说的"控制流依赖重算要拆节点"，落地形态之一就是 prepare + interrupt_before + confirm。

##### 挂起与产物分离（叠加不冲突）

挂起时 state 持久化（artifact 已是路径引用，轻量，§3.4.3 铁律①）；resume 时从 checkpoint 还原 state + interrupt 返回答案。幂等守卫读的 `ctx.state` 在 resume 时已从 checkpoint 还原，所以重跑能命中草稿、不重算。

#### 3.1.8 跨重启续跑（G6 可靠性的核心）

每节点完成 → FsCheckpointer 落 checkpoint（含共享 State 快照 + pendingWrites + `__interrupt__`）。服务重启后：

```
SessionService 扫描 status='running' 的 session
  → graph.stream(null, {configurable:{thread_id}})
  → checkpointer 自动恢复 State + pendingWrites
  → 若有 __interrupt__（waitForUser 挂起中）→ 保持挂起态等用户操作
  → 若 current 指向未完成节点 → 自动续跑
```

这是 LangGraph checkpointer 的"一等公民"能力——长流程任意中断点都能恢复，无需手写恢复逻辑。

#### 3.1.9 看门狗

> **待定**：原型注释提到 LangGraph 0.2.x 无 `addNode({timeout})` API，需确认目标版本（v1.x）的支持情况。当前方向是用 LangGraph 原生超时机制；若版本不支持，退而用 RunnableConfig.signal + 自研 setTimeout 兜底。单节点超时上限 20 分钟（`AGENT_STEP_MAX_MS` 可调），超时则中止该节点并升级用户。超时后状态语义（failed vs overtime 挂起）待敲定。

#### 3.1.10 任务派发模型（fan-out subagent）

> **Why**：生成一个大屏涉及多次 LLM 调用，其中很多互相独立——多数据源取数、coder 各组件生成、check 多维校验。这些独立任务并发执行能成倍压缩生成耗时。任务派发模型采用 **fan-out subagent**：节点在 execute 里调 `ctx.fanOut` 派发 N 个并行子任务，每个子任务是流程图上的一等公民。方案选型论证见 §6 ADR-8。

##### 派发机制：fanOut 返回值给调用方，最终结果 return 进 State

节点在 execute 里调 `ctx.fanOut(tasks)` 派发并行子任务。**fanOut 返回每个子任务的结构化结果（含成败标记）给调用方决策**；调用方决策合并后 `return` 最终结果进共享 State（走 LangGraph 原生 return partial state + reducer 合并，见 §3.1.2）。两个数据通道各管各的：

```ts
// coder 拆成骨架 + 组件级并发
async execute(ctx, input) {
  const skeleton = await genSkeleton(input)   // 1. 先产骨架

  // 2. fan-out：为每个组件槽位派发一个并行 componentGen 子节点
  //    skeleton 直接塞进每个子任务的 input 传给子节点（不写共享 State）
  const results = await ctx.fanOut(
    parseSlots(skeleton).map(slot => ({ node: 'componentGen', input: { slot, skeleton } }))
  )
  // results: FanOutResult[] —— 每个子任务的成败，调用方自己决定策略

  // 3. 调用方决定策略：成功的组装，失败的留标记
  const files = {}
  const failures = []
  results.forEach((r, i) => {
    if (r.ok) Object.assign(files, r.output.files)
    else failures.push({ slot: parseSlots(skeleton)[i], error: r.error })
  })

  // 4. return 最终结果进共享 State（给后续 check 节点读，reducer 自动合并）
  return { projectFiles: files, componentFailures: failures }
}
```

| 数据通道 | 作用 | 内容 |
|---|---|---|
| **fanOut 返回值** | 给**调用方节点**看每个子任务成败、自己决定策略 | 结构化数组 `[{ ok, output?, error? }]` |
| **共享 State** | 给**后续节点**读汇聚后的整体产出 | 调用方决策后 `return` 的最终结果（reducer 合并） |
| **子任务 input** | 给**子节点**的直接传参 | 调用方构造，含子节点所需的上游数据（如 skeleton） |

**关键设计**：
- **错误语义由调用方决定**：fanOut 不强加"全失败"或"部分降级"——它如实返回每个子任务的成败，调用方在 execute 里自己定策略（成功的用、失败的留占位/转 failed/进 repair）。
- **子节点是一等公民**：每个 fan-out 出的子节点（如 componentGen）用 defineNode 正常定义，有自己的 inputSchema/outputSchema/checkpoint，在流程图上独立显示状态/进度/错误。
- **子节点 input 由调用方显式给**：`ctx.fanOut([{node, input}])` 的 input 是调用方构造的——父子数据传递走 input 参数，不绕共享 State。中间数据（如骨架）不需要"中途写 State"，直接塞 input。
- **节点只 return，不中途写**：节点把最终结果 return 出去，框架用 reducer 自动合并进共享 State（LangGraph 原生模型）。没有 `ctx.write` 这种中途写入——节点产出统一走 return，一种写法。
- **fan-out 是 LangGraph 能力**：`ctx.fanOut` 底层翻译成 LangGraph `Send`，业务节点不接触 Send 细节。
- **纯串行是 fan-out 的退化**：不调 fanOut 的节点就是普通串行执行；fanOut 派单个任务等同串行调用。线性主干和 fan-out 是同一套机制的不同用法。

##### reducer（共享 State 的多写者合并）

reducer 挂在共享 State 的字段上（defineFlow 时声明，§3.1.2），处理"多个独立节点自然汇聚 return 同字段"的场景。典型模式：**map 合并**（`{...old, ...next}`）、**数组拼接去重**、**取最值**。注意：fan-out 场景下调用方通常用 fanOut 返回值自己合并后再 return，reducer 主要给"非 fan-out 的自然多写者"用（如多条条件边回环路径各自 return 同字段）。

##### 典型应用场景

| 场景 | fan-out 方式 | 收益 |
|---|---|---|
| **coder 组件级并发** | 骨架定后派发 N 个 componentGen 子节点各产一个 `.vue` | 5组件×2分钟 → ~2分钟 |
| **数据适配并发** | fetch 为每个 MCP 数据源派发取数+适配子节点 | 多数据源串行 → 并行 |
| **check 多维校验并发** | 派发 vue-tsc/构建/图表声明/视觉审查 子节点 | 多维串行 → 并行 |
| **批量图表生成** | 为每个 [data-chart] 声明派发图表渲染子节点 | 大屏图表多时加速 |

#### 3.1.11 七节点细化

> §3.1.3 给了 7 节点主干的总览，本节逐个深入每个节点的**核心原理**——节点契约（读什么/写什么/何时挂起）、execute 体内做什么、和上下游怎么交接。按流程顺序推进。

##### 3.1.11.1 understanding 阶段（意图理解：analyze + clarify 两节点）

> **职责**：understanding 是 create 流程的首阶段，做四件事——① 判断用户的话是否想做数据大屏（意图识别）② 调 LLM 分析需求产意图结论（analysis）③ 必要时多轮澄清收敛 ④ 有参考图时精读产出结构化清单（inventory）。前两件拦无关输入、给下游理解后的需求；后两件补足"用户没说清"和"图片不能直接喂代码生成"的鸿沟。**understanding 只理解人话，不替下游预判**——不产 modules（match 结合模板库自己定）、不产 dataNeeds（fetch 结合 MCP 清单自己定），避免它脱离真实资产做决策。
>
> **为什么拆成两个节点**：analyze 的产出（needsClarify/questions）是 clarify 节点 interrupt 的**控制流依据**。如果合在一个节点，resume 重跑会重新调 analyze 的 LLM，可能产出不同的 needsClarify，导致"挂起前判要问、resume 后判不问"的控制流错乱（§3.1.7 重跑模型）。拆开后 analyze 永不重跑（无 interrupt），产出在 state 里稳定；clarify 只读 state 做 HITL，重跑代价小。
>
> **输入特殊性**：understanding.analyze 是首节点，没有上游。它的 inputSchema 不是从共享 State 抽取（§3.1.2 的一般机制），而是**引擎入口直接注入的首节点输入**——API 层收到用户消息后启动 LoopEngine，把新消息作为首节点输入传进去。

**① 意图识别（in/out/maybe）——第一道门**

> 用户可能说任何话——闲聊、问知识、写代码请求、或真要做大屏。understanding 必须先判断"这句话是不是想做数据大屏"，否则一句"今天天气怎么样"会被顺下去生成一个荒谬的天气大屏，白跑几分钟产出废品。

**三态判定**（understanding 的行为语义，融在 analyze 的一次 LLM 调用里）：

| 语义 | 含义 | 例子 | 处理 |
|---|---|---|---|
| **in** | 明确要做大屏 | "做一个销售驾驶舱" | 正常产 analysis，启动下游 |
| **out** | 明确无关 | "今天天气怎么样"/"帮我写脚本" | **不启动大屏流程**，回引导语 |
| **maybe** | 潜在相关但没明说 | "看看我们的库存情况" | 走澄清引导："做成库存大屏怎么样？" |

**关键纪律**：out/maybe 不启动 fetch/match/coder——引导语或澄清卡片直接回对话区，对话继续。这把"无关输入"挡在流程启动之前。maybe 借澄清机制（§3.7.3 卡片）软引导，用户确认 → 转 in 启动；否认 → 当 out 处理。

**② understanding.analyze 节点（无 HITL，纯计算）**

```ts
export default defineNode({
  id: 'understanding.analyze',
  inputSchema: z.object({                        // 首节点输入：引擎入口注入
    message: z.string(),
    attachments: z.array(z.string()).default([]),
    selectedLayout: z.string().nullable()        // 用户在独立 UI 选的布局模板（null=没选，透传给 match）
  }),
  outputSchema: z.object({
    analysis: z.string(),                        // 意图结论（in=需求分析，out=引导语）
    outOfScope: z.boolean().default(false),      // 给编排层路由：true → END
    needsClarify: z.boolean(),                   // 要不要澄清（给 clarify 判）
    intro: z.string().default(''),               // 澄清引导语（给 clarify）
    questions: z.array(questionSchema).default([]),
    selectedLayout: z.string().nullable(),       // 透传给下游 match
    clarifyHistory: z.array(...).default([]),    // 续聊/回环时从 state 读
    clarifyRound: z.number().default(0)
  }),
  async execute(ctx, input) {
    const plan = await llm.call('understanding.analyze', {
      message: input.message,
      clarifyHistory: ctx.state.clarifyHistory ?? [],
      roundsUsed: ctx.state.clarifyRound ?? 0
      // prompt 注入剩余轮次，引导 LLM 在预算内尽快收敛（§3.6.1）
    })
    // 有参考图 → 第二次 LLM 调用精读产 inventory（条件触发，失败不阻塞）
    const inventory = hasRefImage(input.attachments) && visionOk
      ? await llm.call('understanding.replica', { requirement: input.message, images: input.attachments })
      : null
    return { ...plan, inventory, selectedLayout: input.selectedLayout }
  }
})
```

analyze 一次 LLM 调用同时做：意图识别（in/out/maybe）+ 需求分析（产 analysis）+ 判要不要澄清（needsClarify/questions）。有参考图时追加第二次 LLM 调用精读产 inventory。**无 HITL，永不重跑**。

**③ understanding.clarify 节点（含 HITL，多轮条件边回环）**

```ts
export default defineNode({
  id: 'understanding.clarify',
  inputSchema: z.object({                        // 从 state 读 analyze 的产出
    analysis: z.string(), needsClarify: z.boolean(),
    intro: z.string(), questions: z.array(questionSchema)
  }),
  outputSchema: z.object({
    analysis: z.string(),                        // 融合答案后的 analysis（回环时给下轮 analyze）
    answersSummary: z.string().default(''),      // 答案汇总，给 fetch/coder
    clarifyHistory: z.array(...), clarifyRound: z.number(),
    forcedByBudget: z.boolean().default(false)
  }),
  config: { maxClarifyRounds: 2 },
  async execute(ctx, input, config) {
    if (!input.needsClarify || (ctx.state.clarifyRound ?? 0) >= config.maxClarifyRounds) {
      const forced = input.needsClarify && (ctx.state.clarifyRound ?? 0) >= config.maxClarifyRounds
      return { analysis: input.analysis, forcedByBudget: forced, clarifyRound: 0 }
    }
    const answers = await ctx.waitForUser({ intro: input.intro, questions: input.questions })
    return {
      clarifyHistory: [...(ctx.state.clarifyHistory ?? []), { q: input.questions, a: answers }],
      clarifyRound: (ctx.state.clarifyRound ?? 0) + 1
    }
  }
})
// 装配：条件边 clarify → (clarifyRound < maxRounds 且 analyze 仍 needsClarify) ? analyze : fetch.prepare
```

**多轮澄清的机制见 §3.1.7「多轮澄清」**（图条件边回环，轮次在 state，预算在 config）。立场：**默认往下，硬阻塞才澄清**——软模糊（风格未定、数据细节不清）靠默认值兜，不为此打断用户；只有"硬阻塞性信息缺失"或"maybe 软引导"才挂起。

**④ 几个字段的设计说明**
- **outOfScope 是给编排层的路由信号**（true→END 不启动下游），不是给下游节点读的。
- **澄清字段（intro/questions）不在 analyze 的最终产出给下游**——它们的消费者是 clarify 的 waitForUser，不是下游节点。
- **answersSummary 是澄清的最终汇总**，给 fetch/coder 读（fetch 据此规划取数、coder 据此生成）。
- **selectedLayout 透传**：用户在独立 UI 选的布局模板，经 understanding 透传到 match（match 优先用它，没选才自动匹配）。
- **mapAdcode 已删**：原 demo 产它但下游零消费（coder 写死 `mapNote:''`），是死字段，移除。

**⑤ 运行时走查**

**in**：用户"做一个销售驾驶舱"→ analyze 产 `{analysis:"区域销售驾驶舱", outOfScope:false, needsClarify:false}` → clarify 直接过 → fetch.prepare。
**maybe**：用户"看看库存情况"→ analyze 产 `needsClarify:true, questions:[要不要做成大屏?]` → clarify interrupt 问 → 用户选"做成大屏"→ 回 analyze 带新 history 重新分析 → clarify 再判。
**out**：用户"今天天气怎么样"→ analyze 产 `{analysis:"这个问题我做不了…引导语", outOfScope:true}` → 编排层路由到 END，不启动下游。

**⑥ 参考图精读（inventory）——analyze 内的第二次 LLM 调用**

触发条件：用户附参考图 + 模型支持 vision + sharp 可用。把参考图裁成 5 个放大区（顶/左/中/右/底），原图+5 块喂 vision 模型，产出结构化清单：

```ts
ReplicaInventory {
  title: string, layout: string,
  panels: Array<{ name: string, position: string, content: string }>,
  kpis: string[], colors: string,
  hasMap: boolean, mapCities: string[],
  notes: string
}
```

coder 复刻参考图时看结构化清单逐项落地（哪个位置放什么面板、用什么色值、哪些 KPI）。**降级**：模型不支持 vision 时注入 no-vision-note，精读失败不阻塞（inventory=null 继续）。

> **诚实标注 LLM 成本**：understanding 最坏 3 次 LLM 调用（analyze 需求分析 / replica 精读 / 回环时 analyze 带历史再分析），每次职责单一。

**⑦ system prompt（文件即 prompt，§3.6.1）**

`understanding.analyze.md` 承载 6 块职责：① 角色任务（大屏规划师，产品经理视角）② 产出契约（schema）③ 意图识别（in/out/maybe）④ 澄清纪律（结构化选项）⑤ 职责边界（只产 analysis，不定模板/数据源）⑥ 尽力产纪律（软模糊靠默认值兜，硬阻塞才澄清）。全写死这一个文件，不抽共享片段（每节点的边界/尽力产指向各自不同的下游）。

**⑧ 存在性**（为什么不直接 prompt→code 像 v0/bolt）

understanding 的存在由三个约束支撑，都是 v0/bolt 类直接生成系统没有的：① **意图过滤**（拦住无关输入不浪费下游算力）② **不静默失败**（要承载澄清挂起）③ **给下游干净输入**（analysis 让 match/fetch 各自决策，而非让 coder 从原始人话硬猜）。

> **续聊机制是独立问题**：understanding 是否在续聊（用户发第二条消息）时重跑、create/edit 流程如何判定，属于续聊机制/流程编排层面的问题，不在本节定。

### 3.2 产物工程子系统

> **达成**：G2（产物工程化）。**为什么是 Vue 工程而非单文件**：用户拿到的大屏要能本地起开发环境改代码、能走标准 build 出生产包、组件能复用、能用真类型检查、修复粒度能精细到组件。这些诉求只有标准工程形态能满足。

#### 3.2.1 ===FILE=== 流式多文件格式

LLM 单次流式调用，用固定分隔符切多文件：

```
===FILE: src/main.ts===
import { createApp } from 'vue'
import App from './App.vue'
createApp(App).mount('#app')
===FILE: src/App.vue===
<script setup lang="ts">...</script>
<template>...</template>
===FILE: src/components/charts/SalesBar.vue===
...
===END===
```

**为什么不用 function calling / structured output 产多文件**：
- 流式体验：分隔符格式天然支持边生成边解析边预览；function calling 要等 JSON 完整
- LLM 训练覆盖：分隔符格式贴近代码块，LLM 熟悉；嵌套 JSON 转义代码易出错
- 容错性：即使缺 `===END===` 也能返回已收集文件

#### 3.2.2 流式解析器（StreamingFileCollector）

LLM 流式输出是一个个 chunk 推过来的，分隔符可能被切断在两个 chunk 之间。解析器是**三状态机 + 跨 chunk 尾部缓冲**：

```
等待文件头 ──遇 ===FILE: 路径===──► 读文件内容
读文件内容 ──遇下一个 ===FILE=== 或 ===END===──► 提交文件（触发 onFileComplete）
提交文件 ──► 等待文件头（循环）/ 结束（若 ===END===）
```

每个 chunk 处理完保留可能未完的分隔符残余，下个 chunk 拼上再判。每文件完成触发回调 → SSE previewBuilding → 客户端 @vue/repl 增量编译。**生成顺序约束**：先 `App.vue`（布局骨架 + 占位）→ 子组件 → 数据/配置——这服务于分阶段预览，用户先看见骨架长出，再看见组件填充。

#### 3.2.3 受信工程模板（不信任 LLM）

> **Why**：LLM 产的 `package.json`/`vite.config.ts`/`tsconfig.json` 不稳定（版本号瞎写、配置错误）。但业务代码（`src/`）必须 LLM 产。解法是**系统注入受信脚手架，LLM 只产 src/ 业务文件**——把"工程能跑起来"的确定性从 LLM 手里拿回到系统手里。

| 谁产 | 产什么 |
|---|---|
| **系统注入**（受信） | package.json（锁版本）、vite.config.ts、tsconfig.json、import-map.json、main.ts 入口 |
| **LLM 产**（不信任） | src/App.vue（布局）、src/components/\*.vue（组件）、src/data/data.json |

#### 3.2.4 校验（check 节点，Vue 工程的四层校验）

> **Why**：产物是 Vue 工程不是单文件 HTML，校验手段必须跟上——HTML 时代的"查标签/查长度/查外链"完全不适用（Vue 工程是多个 `.vue` 文件，没有单个 html 字符串）。Vue 时代的 check 节点做**四层校验**，从编译级到视觉级逐层把关。check 是产物质量的唯一守门员——包括图表数据（字段映射对不对、数据能不能画成图），因为图表声明是产物的一部分，而 check 的职责就是"检查产物质量、决定是否进 repair"。

**① vue-tsc 真类型检查（确定性，编译级）**
把工程丢给 **vue-tsc 子进程**做真类型检查。这能抓住 LLM 常犯的错：组件 props 类型不匹配、import 不存在的符号、模板里用了未定义的变量。校验失败产生 Issue 列表（带 file/line/具体错误），喂给 repair 做组件级修复。这一层是确定性的，不依赖 LLM。

**② 构建验证（确定性，工程能否跑起来）**
vue-tsc 通过不代表能跑——还可能有运行时才暴露的问题（如 echarts 适配器注入路径错、data.json 读不到）。check 节点尝试 vite build（或 dev server 起动），构建失败同样产生 Issue 喂给 repair。

**③ 图表声明校验（确定性，产物层）**
工程跑起来后，从 DOM 提取所有 `[data-chart]` 声明，对照 data.json 的 schema 校验——这正是图表数据校验的主战场（见 §3.3.5）。LLM 生成图表声明时最易犯错（捏造字段名、把数值字段当类目、看错字段角色），这一层确定性抓住这些错，产生带"正确 schema"的 Issue，喂给 repair 精准修 data-config。**依赖 ② 把工程跑起来**——从最终渲染形态的 DOM 提取，比从源码字符串提取更准确（经过模板编译，是真实渲染结构）。

**④ 视觉审查（LLM，看着成品判断）**
前三层都通过后，把构建产物截图（或跑起来截图），交给 LLM 做视觉/语义审查——布局是否对齐、配色是否一致、是否满足用户需求、有无明显视觉缺陷。vision 可用时走截图审查（含参考图对比），不可用时降级为审查源码文本。

**四层的关系与降级**：
- ①②③ 是确定性兜底（工程能编译、能跑、图表数据对），④ 是 LLM 语义判断（看着对不对）
- 任一层失败都产生 Issue 进 check→repair 回环
- 截图/审查工具不可用时降级——①②③ 不受影响（确定性校验总能跑），④ 降级为文本审查，环路不断

#### 3.2.5 修复（组件级补丁）

repair 不整页重写，而是**组件级 search-and-replace 补丁**——只改出错的那个 `.vue` 文件。补丁失败才降级全量重写。修复预算制：attempt ≥ 2 仍未通过 → 挂起 `fix_over_budget` 升级人工。预算制防止修复无限循环消耗资源。

#### 3.2.6 构建与导出（VueBuilder）

finish 节点（或导出端点）调 **vite build 子进程**把工程打成生产 dist 包。导出双格式：
- `?format=zip`：源码工程（可二次开发）
- `?format=dist`：构建产物（可部署）

### 3.3 声明式图表子系统

> **达成**：G7（声明式图表）。**为什么是声明式 ECharts 而非别的**：LLM 输出声明式配置（option JSON）比手画图形稳定得多；ECharts 是 LLM 训练数据覆盖最厚、交互开箱即用、渲染器零维护的形态。声明式配置还带来两个红利——可校验（错数据立即反馈）、可编辑（改图表类型只调字段映射，数据不动）。

#### 3.3.1 三层分离（核心架构）

```mermaid
flowchart LR
    subgraph 数据层
        D["data.json D 数组<br/>(结构不固定)"]
    end
    subgraph 适配器层["适配器层（ChartAdapters，预置）"]
        A["bar/line/pie/gauge/map/stat_card<br/>输入: rows + config(字段映射)<br/>输出: echarts option"]
    end
    subgraph 渲染层
        EC["echarts.init + setOption（固定代码）"]
    end
    D -->|"运行时读取（数据变→自动刷新）"| A
    A -->|"纯 option"| EC
```

- **数据层**：D 数组，业务数据唯一来源，运行时 fetch。**LLM 永不写死数据**。数据在进入 D 数组前已由取数模块的 LLM 适配环节（§3.7.2）标准化成 `{rows, schema, meta}`。
- **适配器层**：把数据 + 配置翻译成 echarts option。适配器消费的是**已标准化的 rows**，按 config 里的字段名机械取值。
- **渲染层**：echarts 原生，只负责画。

#### 3.3.2 声明式模型：四属性（LLM 产物契约）

LLM 不生成完整 echarts option，而是生成**图表声明**（约 10 行 JSON）：

```html
<div class="panel" data-region="chart-bar"
     data-chart="bar"
     data-source="各业务线QPS对比"
     data-config='{"categoryField":"name","valueFields":["qps"],"seriesNames":["QPS"]}'>
  <div class="chart"></div>
</div>
```

| 属性 | 作用 |
|---|---|
| `data-region` | 语义名（可视化编辑的锚点） |
| `data-chart` | 图表类型（决定用哪个适配器 + 哪个编辑面板） |
| `data-source` | D 数组里的数据定位（按"用途"关键词匹配） |
| `data-config` | 字段映射 + 样式配置（声明式 JSON，LLM 易稳定生成） |

**LLM 的任务从"写几百字 option"简化为"选类型 + 填字段映射"**——更稳定、更易校验。改图表类型 = 换适配器 + 调 config 字段映射，**数据本身不动**（消除"折线→饼图数据结构不匹配"的语义鸿沟）。

#### 3.3.3 ChartAdapters：六类型适配器注册表

每个适配器是纯函数 `(rows, config, dataMeta) => echartsOption`。支持 bar / line / pie / gauge / map / stat_card 六类。stat_card 是纯 HTML 不走 echarts。类型转换时 `migrateConfig` 在 config 间映射字段（如 `categoryField→nameField`），rows 不动。加新图表类型 = 加一个适配器函数 + 注册，其余零改动。

#### 3.3.4 工具如何通过 Skill 告知 AI 怎么做（核心）

> **Why**：LLM 要知道"有哪些图表类型、各类型的 config 长什么样"才能正确生成声明。这个知识通过 Skill 注入——Skill 是给 LLM 的能力说明书。

**注入链**：

```
coder.echarts.skill.md（Skill 内容源）
  → 服务端 prompt() 每次现读（不缓存，改 Skill 立即生效）
  → {{echartsSkill}} 占位符替换
  → 注入 LLM system prompt
```

Skill 内容是四属性声明规范 + 六类型 config 字段表（如 bar 需要 `categoryField`+`valueFields`，pie 需要 `nameField`+`valueField`）。LLM 读完就知道该怎么填。

> **已知缺口**：Skill 内容和适配器代码里的 `ADAPTER_SCHEMAS` 是两份手维护的副本（一份是给 LLM 看的 markdown，一份是给校验器用的 JS 对象）。理想状态是 `listCapabilities()` 从代码生成 Skill，但目前未接线。

#### 3.3.5 错误数据如何优雅返回（核心）

> **Why**：LLM 生成图表声明时最易犯错——捏造字段名、看错字段角色、把数值字段当类目。如果这些错没被抓住，用户看到的是空图或错图且不知为何。解法：**在 check 节点确定性校验图表声明，抓住就进 repair 修复，运行时再兜底**——绝不让错数据画成图。

**图表数据校验挂在哪里**：check 节点的第③层（§3.2.4）。check 是产物质量的守门员，图表声明是产物的一部分，职责内聚。工程跑起来后从 DOM 提取 `[data-chart]` 声明，对照 data.json 的 schema 校验——这是图表数据校验的**主战场**。

**五个校验维度**：① 类型已知性（在六类里吗）② data-source 可定位（D 数组找得到吗）③ 必填字段齐全 ④ 字段名真实存在（防捏造）⑤ 字段类型匹配（数值字段抽样检查）。

**ChartValidationIssue** 带 `expected` 块——返回**正确的 schema**（availableFields / 完整 schema / 合法类型 / 样本值），让 repair 能据此精准修复：

```ts
{
  title: '字段不存在',
  region: 'chart-bar',
  field: 'throughput',
  expected: {
    availableFields: ['name', 'qps', 'latency'],  // 数据源真实有的字段
    schema: { name: '类目', qps: '数值', latency: '数值' },
    sampleValue: null
  }
}
```

**全链路三道防线（无真空）**：

| 防线 | 位置 | 校验什么 | 失败后果 |
|---|---|---|---|
| **① 数据质量门** | fetch 适配产出后（§3.7.2 ③） | rows 非空、数值字段是数字、schema 字段都在 rows 里 | 确定性清洗修脏类型 → 仍不过走 LLM 纠错轮 → 还不过降级标记 |
| **② 字段映射校验（主）** | check 节点 ③（§3.2.4） | data-config 字段名是否在 schema、角色是否匹配图表类型 | 进 check→repair 回环，repair 拿 `formatForLlm(issues)` 精准修 config |
| **③ 运行时兜底** | 浏览器渲染前 | 字段存在性、必填齐全 | 显示错误占位不画错图 |

**"图表数据谁在校验"的完整答案**：数据质量在 fetch 适配后把关 → 字段映射在 check 节点校验 → 错误进 repair 修复 → 运行时兜底。三道防线层层拦截，LLM 填错字段名不可能溜到用户眼前变成空图。

> **编辑器红字反馈**（编辑面板字段旁实时提示）：Phase 2 随可视化编辑器（§3.3.8）接入，复用同一套校验逻辑。

#### 3.3.6 ChartTool：统一能力入口（6 个 API）

把散落的适配器/校验/渲染收拢成一个能力模块：

| API | 作用 | 谁调用 |
|---|---|---|
| `listCapabilities()` | 查询可用图表 + 各自 config schema | LLM（决策前看能力清单） |
| `recommendFields(dataItem)` | 看 schema 推荐字段角色 + 建议图型 | LLM（辅助参考） |
| `validate(decl, D)` | 校验声明合法性（不渲染） | LLM 预检 / 编辑器实时校验 |
| `generate(decl, D, opts)` | **核心**：声明 → 自校验 → 适配器 → option | 图表生成任务 / 编辑器 |
| `migrate(config, from, to)` | 类型转换调字段映射 | 编辑器改类型 |
| `renderDeclarations(rootEl, D)` | 批量渲染容器内所有声明 | inspector 初始化 |

#### 3.3.7 Vue 工程里的渲染落地

在 Vue 工程里，图表声明渲染由 `src/lib/chart-renderer.ts`（受信注入）+ `src/lib/chart-adapters.ts`（受信注入）负责——扫描 `[data-chart]` 声明、从 data.json 读 rows、调适配器、echarts.setOption。LLM 只产声明式 HTML，渲染逻辑全部受信注入。

#### 3.3.8 可视化编辑器（Phase 2，设计已验证）

> **Why**：生成的大屏不是终点——用户要能调整图表（改字段映射、换图表类型、调样式）而无需重新生成。声明式模型让"图表是可编辑对象"成为可能：每个图表声明是一个可寻址、可改配置、可换类型的结构化对象，而非 HTML 字符串里的一段死代码。

可视化编辑器让用户在预览大屏上直接 hover 选中任一图表，弹出该类型专属的编辑面板，改 config 或换类型后实时重渲染。整体是**父子窗口 + postMessage** 架构（预览在 sandbox iframe 内隔离，编辑面板在父窗）：

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant E as Editor（父窗）
    participant I as Inspector（iframe 预览）
    participant A as ChartAdapters
    participant EC as echarts
    I->>I: 扫描 [data-chart] 声明
    I->>A: adapter(rows, config)
    A-->>I: option
    I->>EC: setOption
    U->>I: hover 图表（400ms）
    I->>E: postMessage(pick)
    E->>E: 按 data-chart 类型渲染专属面板
    U->>E: 改 config / 换类型 + 应用
    E->>A: migrate(oldConfig, oldType, newType)
    E->>I: updateChart(newType, newConfig)
    E->>E: justApplied = true（防 pick 覆盖）
    I->>A: newAdapter(rows, newConfig)
    A-->>I: option
    I->>EC: setOption（重画）
    EC-->>U: 图表更新
```

**四个关键设计**：

1. **hover-to-select 拾取（规避 echarts 吞 click）**：echarts 地图等组件会吞掉 click 事件，编辑器改用 `mousemove` + 400ms 延迟定时器判定 hover 选中，用 Shadow-DOM 隔离的高亮层（蓝框=候选、粉框=选中、tip=提示）覆盖在图表上。click 仅对单值字段（`data-field`）作兜底。

2. **类型专属编辑面板**：每种图表一个面板组件，只暴露该类型有意义的字段——bar/line（类目字段 + 多数值系列 + 颜色 + 平滑/面积）、pie（名称/数值字段 + 环形）、gauge（值字段 + min/max + 阈值分段）。**字段下拉框选项来自数据源的 schema**，用户选字段而非手填，零歧义。换类型时调 `migrate()` 在 config 间映射字段（如 `categoryField→nameField`），**数据本身不动**。

3. **postMessage 双向通信协议**：父窗 → iframe 发 `updateChart/setField/getSchema/refresh/highlight`；iframe → 父窗发 `pick/schema/refreshed`。iframe 走 `sandbox="allow-scripts allow-same-origin"` 隔离。

4. **justApplied 防覆盖机制**：用户应用一次改动后置 `justApplied=true` 并 1.5 秒后恢复；期间若收到 iframe 的 hover pick 且 region 相同，直接忽略——防止 iframe 异步重渲染期间，hover pick 读到旧 chartType 把用户刚改的面板覆盖回去。另有 `editing` 标记（鼠标在编辑面板内时暂停 hover 拾取）。

> **实现状态**：编辑器已在验证包完整实现（hover 拾取 / 类型面板 / 类型迁移 / 撤销栈），**Phase 2 接入主项目**，不在首期范围。校验能力（§3.3.5）的"编辑器红字链"也依赖此模块接入。

### 3.4 存储与隔离子系统

> **达成**：G3（数据隔离）+ G5（可靠存储）。

#### 3.4.1 三类存储的分工

| 存储 | 存什么 | 为什么这样分 |
|---|---|---|
| **SQLite**（业务元数据） | accounts/sessions/dashboards/versions/chat_messages/events/配置表 | 单进程单写者，事务保证一致性；嵌入式零运维 |
| **文件系统**（大产物） | Vue 工程、data.json、截图 | 一次工程数十 KB，塞进行会让版本表爆炸；产物外存 + DB 存路径引用（Git objects、S3+DB 同此理） |
| **checkpoint**（流程态，黑盒） | LangGraph channel 快照 + pendingWrites | 调研发现有 SQLi→RCE 风险，严格隔离不进业务库 |

#### 3.4.2 数据库设计（ER 图 + account 隔离）

```mermaid
erDiagram
    accounts ||--o{ dashboards : owns
    accounts ||--o{ sessions : owns
    accounts ||--o{ mcp_data_sources : owns
    accounts ||--|| model_settings : has
    accounts ||--|| publish_configs : has
    accounts ||--|| quota : has
    dashboards ||--o{ versions : has
    dashboards ||--o{ sessions : has
    dashboards }o--|| versions : "current_version"
    sessions ||--o{ chat_messages : has
    sessions ||--o{ events : has
    versions }o--o| versions : "parent (回退源)"
```

10 张表（accounts/sessions/dashboards/versions/chat_messages/events/mcp_data_sources/model_settings/publish_configs/quota）。

**三个关键设计**：
- **所有业务表带 `account_id` 外键**——用户隔离的物理落地。查询必带 account_id 条件，防越权（G3）。
- **versions 表存路径引用而非全文**：`project_path`（Vue 工程目录引用）、`data_path`、`graph_memory`（提交时冻结的 GraphState 快照 JSON）。这是铁律①的体现——DB 存路径，产物在 FS。
- **events 表 `UNIQUE(session_id, seq)`**——SSE Last-Event-ID 补发的依据。

#### 3.4.3 三铁律（产物持久化生死线）

> 这是可靠性的硬约束，违反任一条会导致数据不一致或脏状态。

| 铁律 | 含义 | 实现 |
|---|---|---|
| **① 不回写 live refs** | checkpoint 只持久化轻量 state channel；产物全文由节点写文件系统，channel 只存路径引用 | defineNode 的 `artifacts` 声明 + `serializeOutput` 把全文降级为路径引用 |
| **② 落盘失败不设指针** | 产物写盘 + DB 写入包事务；任一失败则 `sessions.current_version_id` 不更新 | VersionService.commit 事务边界 |
| **③ 终态清指针删目录** | END/失败/rollback 调 FsCheckpointer.deleteThread + 删 artifacts 运行态目录 | 引擎层负责 |

**铁律①的契约层落地**：节点用 `artifacts: ['html']` 声明哪些产出是产物。`serializeOutput` 在持久化时把 artifact 全文写文件系统、channel 字段降级为路径引用（如 `'index.html'`）；`deserializeChannel` 在恢复时读文件回填全文。下游节点读 live refs 无感知。这把"数万字产物全文"挡在 checkpoint 序列化之外——已实测：20026 字 HTML 全文经 serialize 后 channel 仅 63 字（路径引用），deserialize 无损回填。

#### 3.4.4 文件系统布局（对齐业界规范）

```
data/
├── app.db                              ← SQLite 业务库
├── checkpoints/                        ← LangGraph checkpoint（隔离区，黑盒）
│   └── <thread_id>.json
└── artifacts/                          ← 产物区（DB 存路径引用）
    └── <accountId>/                    ← ① tenant 打头（隔离边界）
        ├── dashboards/
        │   └── <dashboardId>/
        │       ├── cover.png
        │       └── versions/<versionId>/    ← versionId 是 UUID，散列友好
        │           ├── src/...              ← Vue 工程源码
        │           ├── data.json
        │           └── screenshot.png
        └── uploads/                    ← 用户上传附件
            └── <YYYY>/<MM>/            ← ② 日期分区（WordPress/S3 共识）
                └── <uuid>.png          ← ③ UUID 命名（防冲突/路径穿越）
```

三段布局对齐业界：① AWS S3 多租户 prefix-per-tenant；② WordPress `uploads/year/month/` 20 年实践；③ S3 铁律（避免冲突 + 防路径穿越）。

#### 3.4.5 存储抽象层（强制隔离）

所有数据访问经 repo，repo 强制带 accountId 参数——隔离是编译期强制的，不是靠开发者自觉：

```ts
class DashboardRepo {
  list(accountId: AccountId) {
    return db.all('SELECT * FROM dashboards WHERE account_id = ?', accountId)
  }
}
```

#### 3.4.6 VersionService.commit（三铁律的会合点）

finish 节点调 `VersionService.commit`，在一个事务边界内完成：① 写 Vue 工程到文件系统 ② 写 versions 行到 SQLite ③ 设 `is_current` 指针。任一步失败则指针不更新（铁律②）。这是产物落盘的**唯一关口**——引擎不直接写存储，必须经此服务。

### 3.5 双端契约子系统

> **达成**：生成是数分钟异步长流程，不能同步等。**机制**：REST 指令即时返回（202）+ SSE 事件推回结果 + Last-Event-ID 断线续传。

#### 3.5.1 REST 指令（客户端 → 服务端）

挂载于 `/api/v1`，全部经 principal 中间件解析当前 account。主要端点组：

| 组 | 端点 |
|---|---|
| 会话与对话 | enter / leave / messages / answers / options |
| 大屏 CRUD | list / create / rename / delete / cover / upload |
| 版本 | list / export(?format=zip\|dist) / rollback / current |
| 设置与探测 | settings / model-probe / data-sources / datasource-probe / publish-config |
| 发布与配额 | publish / quota |
| 流程拓扑 | manifest（给前端画流程图） |
| SSE | /sessions/:dashboardId/events |

**设计决策**：
- **指令幂等**：messages/options 类按 seq/messageId 去重
- **探测端点 never throws**：probe 失败也返 `{ok:false, message}`，不抛 500（客户端用它判断配置有效性，抛错无意义）
- **导出双格式**：`zip`（源码可二次开发）/ `dist`（vite build 可部署）

#### 3.5.2 SSE 事件流（服务端 → 客户端）

14 类事件：`message, messageUpdated, stage, step, issue, blocker, previewReady, previewBuilding, versionAdded, runStatus, dashboardUpdated, assist, graph, publishProgress`。

**传输机制**：`GET /sessions/:dashboardId/events` 建立长连接，每事件 `id: <seq>\nevent: <type>\ndata: <JSON>`，15s 心跳。

**Last-Event-ID 续传**：客户端断线重连带 `Last-Event-ID: <seq>` header，服务端从 events 表补发 `seq > id` 的事件。依赖 events 表 `UNIQUE(session_id, seq)` + append-only 事件溯源——所有事件先写表再广播，重启后从表恢复 seq 计数器。这让事件可补发、可审计、断线不丢。

#### 3.5.3 错误模型

```ts
interface ApiError { code: string; message: string; detail?: string }
// code: QUOTA_EXCEEDED | NOT_FOUND | LLM_FAILURE | UNAUTHORIZED | ...
// message: 大白话；HTTP 状态码 4xx/5xx
```

API 层永不裸抛 500，业务错误统一返结构化 ApiError。文案一律简体中文大白话，禁止技术术语。

### 3.6 LLM 调用子系统

> **达成**：横切能力——所有节点调 LLM 的统一底座。**为什么单立一节**：生成流程里 LLM 调用是最高频、最易出错、最该收敛的操作（每个节点都调、prompt 散乱易腐、LLM 输出不合规很常见）。把它收成一套约定 + 封装，是降复杂度的关键。
>
> **关键认知：prompt 是节点用的工具，不是节点本身**。节点有自己的契约（defineNode 的 inputSchema/outputSchema/execute，见 §3.1.2）；prompt 是节点在 execute 里调 LLM 时用的"指令模板"。prompt 的 inputs/output 是**这次 LLM 调用**的契约（工具契约），和节点的 inputSchema/outputSchema（节点契约）是两套——节点拿到 LLM 输出后可能加工/筛选，再产出符合节点契约的东西。两者各管各的，不合并、不漂移（因为本就不同层）。

#### 3.6.1 文件即 prompt 约定

> **Why**：demo 里一个 prompt 的相关知识四散——提示词正文在 `*.md`、模型配置在 gateway、输出校验在 normalize 函数、入参占位符散在文本里。改一个 prompt 要跨 4 个地方。治本：一个文件描述一次 LLM 调用的全部（角色/入参/输出/提示词），像 GraphQL 一个 `.graphql` 文件描述一个操作。

**一个文件 = 一次有名字的特殊 LLM 调用**。frontmatter（YAML 元数据头）描述这次调用的元数据，markdown 正文是提示词（含 system + user 标配内容，user 用 `{{占位符}}` 引用 inputs）：

```yaml
---
name: analyze                    # 这次调用的名字（约定 = 文件名）
role: planner                    # 模型配置束的钥匙（→ gateway 取模型/超时/temperature）
inputs:                          # 这次调用接受的参数（值由代码传入，文件只声明）
  text: string                   #   字段名: 类型
  clarifyHistory: array
  roundsUsed: number
output:                          # 期望的 LLM 返回结构（校验依据 + 喂给 LLM 的格式说明）
  analysis: string
  outOfScope: boolean
  needClarification: boolean
  questions: array
---

你是「大屏规划师」，帮完全不懂技术的业务人员做数据大屏。
……（system 指令）

用户需求：{{text}}
已澄清历史：{{clarifyHistory}}
（你还剩 {{roundsLeft}} 次澄清机会）
……（user 内容，用 {{占位符}} 引用 inputs）
```

**这个文件同时承载**：
- **role**（frontmatter）→ 模型配置（gateway 按 role 取模型/超时/temperature，配置束仍在 gateway，文件只引用角色名）
- **inputs**（frontmatter）→ 入参声明（字段名 + 类型 + 文档；值是代码运行时传入，文件只声明"我要什么"，不产生值）
- **output**（frontmatter）→ 输出 schema（校验 LLM 这一跳返回的依据；轻量描述，字段名: 类型，不引 JSON Schema/zod/codegen）
- **提示词正文**（markdown body）→ 实际指令（system + user 标配，user 用 `{{占位符}}` 引 inputs）

**一个节点多次 LLM 调用 = 多个 prompt 文件**。planner 节点有两次特殊调用，各一个文件：
- `planner.analyze.md`（需求分析，role: planner）
- `planner.replica.md`（参考图精读，role: vision）

> **两层 LLM 调用的区分**：system prompt + user prompt 是每次 LLM 调用的标配（LangGraph/HTTP 调模型的基本结构）；文件即 prompt 约定针对的是**有名字的特殊调用**（如 analyze/replica/coder.gen/match），是业务节点定义的、有特定输入输出语义的调用。前者是基础设施默认提供，后者是业务层定义。

#### 3.6.2 llm.call 封装

```ts
// 节点 execute 里的调用
const result = await llm.call('planner.analyze', {     // 调用名（找文件）
  text: input.message,                                  // 参数值，代码传入
  clarifyHistory: state.clarifyHistory,
  roundsUsed: state.clarifyRound
}, {
  maxRetries: 2    // 可选，校验-修复循环上限（有默认值）
})
// result 是已校验的强类型对象
```

封装层一次调用的完整职责：
1. 读 prompt 文件 frontmatter（name/role/inputs/output）
2. 按 inputs 声明校验调用方传的 vars（缺字段/类型错 → 早期抛错）
3. 按 role 取模型配置（gateway）
4. 用 vars 渲染 `{{占位符}}`
5. 拼 system + user messages
6. chatStream 流式调用（带 onProgress / signal）
7. extractJson 抽结构化 JSON
8. 按 output schema 校验（**内建校验-修复循环**，见 3.6.3）
9. 返回强类型结果 / 用尽重试抛错

#### 3.6.3 校验-修复循环（内建）

> **Why**：LLM 输出不合规是常态（字段缺失、类型错、多余字段）。如果校验只是抛错，节点要自己处理每次失败；如果只是兜底补默认值，会掩盖 LLM 的真实错误。正解：**校验失败带上下文喂回 LLM，让它自己修**——校验从"静态检查点"变成"动态收敛机制"。

```
do {
  reply = chatStream(role, messages, ...)
  parsed = extractJson(reply)
  errors = validate(parsed, output schema)        // 按 frontmatter output 校验
  if (errors) messages.push({                     // 不合规 → 拼报错上下文喂回
    role: 'user',
    content: `上次返回不符合：${errors}。
              期望 schema：${outputDesc}。
              上次返回：${reply}。
              请重新输出合规 JSON。`
  })
} while (errors && retries++ < maxRetries)
if (errors) throw    // 用尽仍不合规 → 抛错，节点 catch 后决定（转 failed/兜底/挂起问用户）
return parsed        // 合规 → 返回强类型结果
```

**报错上下文四要素**（喂回 LLM 的反馈必须包含）：
- **报错信息**：哪个字段错了、期望什么类型、实际什么（如 `questions 应是 array，实际是 null`）
- **期望 schema**：frontmatter 的 output 描述（让 LLM 看到正确结构）
- **上次返回**：LLM 上次的完整原始输出（让它对照自己的错误）
- **原始入参上下文**：第一次调用的 user 内容（不让它忘了原始任务）

**循环上限**：默认 2（首次 + 1 次修复），可配（每次调用传 maxRetries）。用尽仍不合规 → 抛错，封装层不强加降级语义，由节点决定怎么处理。

> **校验-修复循环 vs 澄清循环（§3.1.7）**：两者是同一模式（不符合 → 带反馈再调 → 符合才过）在不同层的应用。校验-修复循环是 **LLM 调用层**（基础设施）的收敛机制，处理"LLM 输出结构不对"（确定性 schema 判对错）；澄清循环是**节点层**（业务）的收敛机制，处理"需求理解不到位"（LLM 判够不够清楚）。前者内建在 llm.call，后者是节点的图回环。

### 3.7 功能模块

> 前面 §3.1-§3.6 是**技术子系统**（横切的能力底座：编排/产物/图表/存储/契约/LLM 调用）。这一节是**业务功能模块**——它们对应流程里的具体节点或独立能力，每个都解决一个明确的用户故事。两者关系：功能模块运行在技术子系统之上（如模板匹配是 match 节点的业务逻辑，跑在编排引擎里）。

#### 3.7.1 模板匹配模块

> **要达成**：保证视觉基线一致性——AI 根据需求匹配最接近的布局 + 组件模板，而非每次从零生成。

**匹配机制**：match 节点调 LLM（planner 角色）做模块化匹配，输出 `{layoutId, layoutReason, modules, useTemplate}`。每个 module 带 `{role, slot, dataKind, templateId, reason}`——说明这个槽位用什么模板、为什么。

**模板库 meta 自描述**：每个模板 HTML 的 `<head>` 挂 `<meta name="tpl-*">` 自描述（id/type/name/tags/slots）。加模板只需放文件 + 补 meta，不改匹配代码。

**三种结果分支**：
- **命中**：layoutId 或 modules 有 templateId → coder 用模板布局 + 注入真实数据（非占位数）
- **无匹配**：完全没命中 → 挂起 `template_confirm`，让用户确认"自定义生成 vs 用最接近模板"
- **匹配抛错**：catch 后也走 `template_confirm`（匹配失败不阻塞，按全自定义继续）

**命中校验**：LLM 返回的 templateId 必须在模板目录里真实存在，否则置 null（保留为自定义）；layoutReason 会救回被丢弃的匹配理由存进 output，供 coder 引用。vision 可用时附参考图做视觉比对（只附首图，多图太慢），不可用走纯文本目录匹配。

#### 3.7.2 取数模块（MCP 数据源）

> **要达成**：大屏展示真实业务数据而非占位数，通过 MCP（Model Context Protocol）数据源接入。
>
> **核心设计立场**：客户的数据源结构在开发阶段完全未知——客户有什么表、字段叫什么、返回什么嵌套，开发时都不知道，也**不能要求客户配合我们的格式**。因此数据结构适配**必须由 LLM 在运行时做**：系统拿到 MCP 原始返回（任意结构），由 LLM 理解并转换成下游能消费的标准化形态。

##### 取数四步流程

```mermaid
flowchart LR
    M["① MCP callTool<br/>拿到原始返回<br/>（任意结构）"]
    R["② 原始数据落盘<br/>raw.json<br/>（排查用）"]
    A["③ LLM 数据适配<br/>+ 确定性清洗<br/>+ 校验 + LLM 纠错轮"]
    D["④ 落 data.json<br/>下游图表消费"]
    M --> R --> A --> D
    A -.->|"校验失败带反馈重适配"| A
```

**① 取数调用**：fetch 节点调 MCP `callTool`，拿到原始返回（字符串）。客户的 MCP 数据源返回什么结构都行——裸数组 `[{a:1}]`、平铺对象 `{completionRate:'88.8%'}`、嵌套 `{data:{list:[...]}}`、标准包装 `{rows,schema}`，**系统不预设、不挑剔**。

**② 原始数据落盘**：MCP 原始返回原样写入 `raw.json`（每个数据源调用一份）。**不进 data.json，仅供排查**——当 LLM 适配出错（看错结构、遗漏字段）时，对照 raw.json 能快速定位是数据源返回的问题还是适配的问题。

**③ LLM 数据适配 + 数据修复闭环（核心）**：这是应对"客户数据结构未知"的关键环节，且**自带数据修复**——适配出错不甩给后面，在本环节内闭环修。

适配分三步走：
- **3a 结构理解 + 标准化提取**：适配 LLM 拿到原始数据 + 数据源工具描述，判断"这是什么形态的数据"（时序记录？单值指标？拓扑？）、"数据在哪个嵌套路径下"，提取成标准结构并生成 schema：

```ts
// LLM 适配产出（标准化 {rows, schema, meta}）
{
  rows: [
    { region: '华东', sales: 1200, growth: 0.15 },
    { region: '华北', sales: 980,  growth: 0.08 }
  ],
  schema: {
    region: { role: 'category', label: '地区' },   // 字段角色 + 中文含义
    sales:  { role: 'value',     label: '销售额' },
    growth: { role: 'value',     label: '增长率' }
  },
  meta: { source: 'biz-mcp', unit: { sales: '万元' } }
}
```

- **3b 确定性清洗（修脏数据类型，纯函数不靠 LLM）**：适配产出后，先过一遍确定性清洗——按 schema 的字段角色规范化数据类型。数值字段（role:value）若抽到字符串，按规则清洗：`'88.8%'` → `88.8`、`'1,200'` → `1200`、`null`/`'-'`/`'N/A'` → `null`。这层修的是"类型规范化"，不是篡改业务数值（88.8 还是 88.8，只是从字符串变回数字）。**确定性清洗比 LLM 靠谱**：有确定规则不会重复犯错、零 token、毫秒级。

- **3c 确定性校验（清洗后查）**：清洗完做确定性检查——rows 非空、schema 声明的字段都在 rows 里存在、数值字段清洗后是数字、类目字段非空。这是 §3.3.5 三道防线里的**①数据质量门**。

- **3d LLM 纠错轮（修结构理解错，仅兜底）**：3c 仍不过，且错误是"结构理解"类（不是脏数据类型）——如字段遗漏、嵌套路径判错、角色误判——则把错误反馈拼回适配 prompt，让**同一个 LLM 再适配一轮**。最多 2 轮（首轮 + 1 轮纠错）。仍不过则该数据项标记降级（带⚠️用途前缀进 data.json，coder 据此决定是否用示例数据），**不阻塞流程**。

> **为什么修复分两层（确定性清洗 + LLM 纠错），不是纯靠 LLM**：脏数据类型（'88.8%' 字符串）有确定清洗规则，纯函数比 LLM 靠谱——LLM 看着自己上轮产出再改容易重复犯错，且每轮耗 token 耗时间。结构理解错（字段遗漏、路径判错）才需要 LLM 带反馈再看一遍。两层分工：**确定性清洗兜住"能规则化的"，LLM 纠错只兜"必须语义理解的"**。

> **为什么数据修复在适配环节内闭环，不甩给 check/repair**：check 的 repair 改的是 Vue 工程（`.vue` 代码、图表声明），**改不了 data.json**——数据已落盘，repair 的职责是修代码不是修数据。数据质量问题的本质是"LLM 适配这一步做错了"，最合理的修复就是让同一个 LLM 带错误反馈再适配一轮。甩到后面既跨了职责边界（repair 管代码不管数据），又修不动（data.json 已成型）。

**LLM 适配的职责边界（关键纪律）**：只做"结构理解 + 标准化提取"，**不碰业务数值**——不篡改、不计算、不捏造、不补全。把客户的 `{region:'华东', index:88.8}` 提取成 rows 里的一项，数值 88.8 原样搬。3b 的确定性清洗只规范化**类型**（'88.8%'字符串 → 88.8 数字），不改动数值本身的业务含义。真正缺失的数值（该有却没有）适配环节标注出来交给后续决策（用或不用），但**不替数据源凭空补数值**。

**④ 落 data.json → 下游消费**：标准化结果写入 data.json 的 D 数组项 `{source, 用途, 数据:{rows, schema, meta}}`。**下游全部不变**——图表声明式模型（§3.3.2）、适配器（§3.3.3）、校验器（§3.3.5）消费的都是这个已标准化的结构。

##### 适配前后对比：为什么必须 LLM 做

| 数据源返回（任意） | 确定性归一（错误方向） | LLM 适配（正确方向） |
|---|---|---|
| `{data:{list:[{r:'华东',v:1200}]}}` | 找不到 `rows` 键 → 降级 raw + 示例数据 | LLM 看懂 `data.list` 是数据数组，`r` 是类目、`v` 是数值 → 提取成标准 rows |
| `{completionRate:'88.8%', uptime:'99.9%'}`（平铺单值） | 当 raw 丢弃 | LLM 理解这是多个单值指标 → 提取成 `[{name:'完成率',value:88.8},{name:'可用率',value:99.9}]` |
| `[{name,coords,value}]`（裸数组） | 当 catalog（指标清单）误判 | LLM 看坐标字段 → 识别为地图拓扑数据 |

确定性归一的根错：它假设客户按固定键名（`rows/schema`）返回，客户不配合就降级。**现实中客户不可能配合**——所以这条死路必须废弃，换成 LLM 运行时理解任意结构。

##### 连接与调用（保留设计）

**四类认证**：none / bearer / header / hmac。hmac 每请求按 `METHOD\nPATH\nTIMESTAMP\nBODY` 算 HMAC-SHA256，带 `X-AK/X-Timestamp/X-Signature`，时间戳由签名时生成防重放。所有凭据 AES-256-GCM 加密存 `mcp_data_sources.creds_cipher`。

**白名单过滤（防非法调用）**：LLM 的取数规划（调用清单）经白名单过滤——每个调用的 `sourceId/tool` 必须在已配置且启用的数据源工具清单内才保留，超上限截断。这防止 LLM 捏造数据源或调用越权工具。

**容错与降级**（可靠性设计）：
- **单工具失败不致命**：逐 call try/catch，成功的部分继续用（对应 §5.1 可靠性）
- **工具调用失败重试 1 次**：仅连接类失败重试，工具自身返回 `isError` 不重试
- **全部数据源连不上** → 挂起 `datasource_down`，让用户选"演示数据 / 重试 / 人工"
- **SSE 流式响应解析**：兼容 `text/event-stream`（取最后一条 JSON-RPC 消息）和普通 JSON
- **tools/list 内存缓存 5 分钟**：缓存键含 url/authType/token 等连接字段，改配置自动失效
- **HTTP 错误大白话映射**：401/403/404/429/5xx 映射成中文提示给用户，技术细节收进 detail

**MCP 客户端**：零依赖极简 JSON-RPC 2.0 实现（不引 MCP SDK，避免依赖膨胀，与 ADR-2 裸调思路一致）。

##### 数据如何流向图表（适配后链路）

适配环节产出的标准化 `{rows, schema, meta}` 之后，链路与之前一致：

```
[LLM 适配产出标准化 {rows, schema, meta}]
  → 落 data.json 的 D 数组项 {source, 用途, 数据:{rows,schema,meta}}
  → coder 拿到 dataBlock（含 schema 字段角色标注 + rows 样本）
     · schema 已带角色（category/value/name/coord），coder 据此填 data-config 更稳
     · 生成读 data.json 的 loader 代码
  → 浏览器运行时：chart-runtime 按 data-source 定位 D 项 → rows = 数据.rows
  → 适配器：按 config 字段名机械取值（r[config.categoryField]）→ echarts option
  → 校验器兜底：config 字段不在 schema 里 → 报错占位，不画错图
```

> **为什么 schema 现在由 LLM 生成（而非依赖客户返回）**：客户的数据源不一定带 schema，也不一定准确。把 schema 生成放进 LLM 适配环节，意味着无论客户返回什么结构，下游拿到的都是带角色标注的标准化 schema——coder 填字段映射、校验器做合法性兜底都有了可靠前提，不再依赖"客户必须返回 schema"。

> **核心风险（诚实标注）**：这套设计把"数据结构理解"的重任交给 LLM，LLM 适配的准确性是核心风险——可能看错结构（把单值当序列）、遗漏字段、角色误判（把数值字段当类目）。缓解机制见第③步的 3b 确定性校验 + 3c 自纠错轮 + raw.json 排查；这些机制的兜底强度（2 轮纠错够不够、降级策略是否合理）是新设计的验证重点。

#### 3.7.3 人机协同卡口模块（问题卡片 / 选项）

> **要达成**：流程中任何卡点（需求模糊、取数失败、修复超预算、高风险操作）都不静默失败，而是给用户 1-3 个选项 + 恰一个推荐 + 后果说明 + 自由输入兜底。

**推荐规则表（确定性生成，非 LLM 生成）**：四种场景，每种用代码规则生成选项（保证推荐理由可解释、稳定）：

| 场景 | 推荐选项（★） | 推荐理由 | 自动执行 |
|---|---|---|---|
| `first_failure`（首次失败） | 让 AI 再试 | 同类问题自动修复成功率 90%+ | **10 秒倒计时自动执行** |
| `third_failure`（失败 3 次） | 呼叫人工 | 继续自动尝试成功率低，人工最快 | 不自动（自动环路退出） |
| `datasource_down`（数据源全挂） | 改用演示数据 | 先看效果，稍后再接真数据 | 不自动 |
| `high_risk`（高风险操作） | 呼叫人工 / 转交审批 | 高风险不允许自动绕过 | **永不自动** |

**关键机制**：
- **首次失败 10 秒倒计时**：选项带 `autoExecuteAt`，到点自动触发；回调内 try/catch 兜底（大屏可能已删/option 已失效）
- **高风险永不自动**：所有选项 `autoExecuteAt: null`，必须人工确认
- **自由输入兜底**：选项组带 `allowCustomInput: true`，用户可绕过预设选项自由作答
- **对话区与右栏联动**：问题处理卡片（chat.activeProblem.options）与右栏卡点行动区渲染**同一组 option id**，都调 `POST /options` 触发 resume

**ProblemMessage 是 chat_messages 五型联合的 `problem` 型**（payload 含 issueIds + options），通过 SSE blocker 事件推送。

#### 3.7.4 版本管理模块

> **要达成**：每次生成落一版，搞砸了能回退，且永不丢历史。

**版本数据模型**（versions 表关键字段）：
- `graph_memory`：提交时冻结的 GraphState 快照（JSON）——供流程图 Tab 展示决策历史、edit 流程恢复上轮决策
- `parent_version_id`：回退时指向源版本
- `is_current`：当前版本标记（一个 dashboard 只有一个 current）
- `published` / `public_url`：发布状态与公网地址（与版本行绑定）

**回退 = 新建节点不删历史**（核心铁律）：回退不是删除当前版本，而是**复制源版本产物为一个新版本**，label 标"回退到 X"，`is_current=true`，数据来源明细（data-used.json）一并复制。历史版本永不删——用户搞砸了能回退，且任意版本都能再回退到。

**落盘时机与事务**：finish 节点 END 时调 `VersionService.commit`，入参含 `graphMemory: snapshotGraphState(state)`。在一个 SQLite 事务边界内完成：① 写 Vue 工程到文件系统 ② INSERT versions 行 ③ UPDATE dashboards/sessions 的 current_version_id 指针。任一步失败则事务 rollback + 删半成品目录（三铁律②，见 §3.4.3）——**落盘失败不设指针**保证一致性。

**已发布版本回退不丢 publicUrl**：因为发布状态绑定在版本行上，回退是新建行，原版本的 `public_url` 保留。

#### 3.7.5 发布管理模块

> **要达成**：把大屏发布成可访问的 URL（本地或云端）。

**双模式**：
- **本地发布**：复用预览托管 URL，秒级完成。用户在本机即可访问。
- **云端发布**：走容器化发布链路，返回公网 URL。由 `PublishConfig.target: 'local'|'cloud'` 决定。

**云端发布链路**（7 步）：① init（幂等写凭据）→ ② list 查同名容器复用 → ③ create 建容器 → ④ open 写 SSH alias → ⑤ ssh 上传产物 → ⑥ 起静态服务（托管产物）→ ⑦ publish 暴露公网返回 `public_url`。

**进度推送与防并发**：
- **publishProgress 独占事件流**：发布进度经 SSE 单独推送（不进对话区/右栏），phase 四态 `uploading|serving|success|failed`。发布是异步子进程，fire-and-forget
- **防并发**：`publishingDashboards` Set 防止同一大屏重复发布
- **失败不丢内容可重试**：发布失败只推 `failed` 进度，版本和 publicUrl 不变；成功才 `upsertVersion({published: true, publicUrl})`

> **实现状态**：云端发布链路已完整实现；**本地发布为待实施**（有计划书，主流程分支待加）。

---

## §4 运行时视图

> 把 §3 的静态设计串成动态画面——系统在真实场景下怎么跑。每个场景标注穿越的层和触发的协作点。

### 4.1 场景 A：一次完整生成（含挂起澄清、实时预览）

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant C as 客户端
    participant A as API 层
    participant E as 编排引擎
    participant N as 节点
    participant I as 基础设施
    participant S as 领域服务

    U->>C: 输入"做一个销售驾驶舱"
    C->>A: POST /messages
    A-->>C: 202（异步）
    A->>S: SessionService 启动流程
    S->>E: graph.stream()
    E->>N: planner
    N->>I: 调 LLM
    N-->>E: suspend(clarification)
    E-->>A: __interrupt__
    A-->>C: SSE blocker（澄清卡片）
    U->>C: 选"按地区拆分"
    C->>A: POST /options
    A->>E: Command(resume)
    E->>N: 恢复到 planner 调用点
    N-->>E: done
    E->>N: match → coder
    loop 每个文件生成完
        N-->>A: ctx.report（文件增量）
        A-->>C: SSE previewBuilding
        C->>C: @vue/repl 增量编译预览
    end
    N->>N: check → repair → check（回环）
    N-->>E: finish
    N->>S: VersionService.commit（事务）
    S->>I: 写文件系统 + SQLite
    S-->>N: committed
    N-->>E: done
    E-->>A: END
    A-->>C: SSE versionAdded
    C->>U: 新版本可预览/导出
```

**关键协作点**：① REST 立即返 202，结果靠 SSE 推回（长流程不阻塞）② interrupt 挂起 → blocker 事件 → 用户答 → resume 回调用点 ③ coder 每文件回调 → 实时预览 ④ finish 经 VersionService 事务落盘。

### 4.2 场景 B：跨重启续跑

```mermaid
sequenceDiagram
    autonumber
    participant S as 服务进程
    participant SS as SessionService
    participant E as 编排引擎
    participant CP as FsCheckpointer
    participant N as 节点

    Note over S: 服务重启
    S->>SS: 启动扫描
    SS->>SS: 查 status='running' 的 session
    SS->>E: graph.stream(null, {thread_id})
    E->>CP: checkpointer.getTuple(thread_id)
    CP-->>E: channel_values + pendingWrites
    alt 有 __interrupt__
        E-->>SS: 保持挂起态（等用户操作）
    else current 指向未完成节点
        E->>N: 自动续跑
        N-->>E: 推进至下一中断点
    end
```

这是 G6 可靠性的兑现——服务重启不丢跑到一半的流程，checkpoint 自动恢复。

### 4.3 场景 C：版本回退（不删历史）

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant A as API 层
    participant VS as VersionService
    participant FS as 文件系统
    participant DB as SQLite

    U->>A: POST /versions/:vid/rollback
    A->>VS: rollback(accountId, dashboardId, vid)
    VS->>FS: 复制源版本产物目录 → 新版本目录
    FS-->>VS: newPath
    VS->>DB: INSERT 新 versions 行（parent_version_id=vid）
    VS->>DB: 设新行为 is_current（事务）
    DB-->>VS: ok
    VS-->>A: 新版本
    A-->>U: versionAdded 事件
    Note over U,FS: 历史版本不删，永不丢数据
```

回退的语义和数据模型见 §3.7.4——核心是"新建版本指向源版本、不删历史、不丢 publicUrl"。这里的序列图展示它如何穿越 API/领域/存储三层。

### 4.4 场景 D：修复超预算升级人工

repair 节点 attempt ≥ 2 仍未通过 check → 挂起 `fix_over_budget` → SSE blocker 事件 → 客户端渲染问题卡片（提供"呼叫人工/重试/放弃"选项）→ 用户选 → resume 恢复。预算制防止修复无限循环。

---

## §5 横切关注点

> 跨子系统的系统级保障。这些不专属任何一层，但每层都要遵守。

### 5.1 可靠性

| 场景 | 保障 |
|---|---|
| 服务重启 | checkpoint 自动续跑（SessionService 扫描 status=running） |
| LLM 失败 | 重试 1 次（网络错/5xx），4xx 不重试；思考型模型去参重试不占额度 |
| 单工具失败 | 不致命，继续用成功的部分（MCP 取数部分失败不阻断） |
| 截图/校验工具不可用 | 降级文本审查，环路不断 |
| checkpoint 续跑失败 | 降级"从头开始"（清指针，不恢复残缺快照） |
| 版本回退 | 新建节点不删历史，永不丢数据 |

### 5.2 可观测性

| 维度 | 实现 |
|---|---|
| 生成进度 | SSE 14 类事件（stage/step/issue/preview...），Last-Event-ID 断线补发 |
| LLM 流式 | onProgress 节流（600ms）推"已生成 N 字"，>90s 附加安抚文案 |
| 流程图 | graphMemory 快照驱动 LoopGraphPanel（节点状态色/current 指针/awaiting 高亮） |
| 日志 | 节点进出打日志（`[graph] ▶ node` / `◀ result`），回调异常隔离记录 |

### 5.3 安全性

| 维度 | 实现 |
|---|---|
| 用户隔离 | 所有业务表带 account_id，查询必带条件（G3） |
| 认证 | principal 抽象（可插拔认证），业务层只认 `req.principal.accountId`；开发期用占位 resolver |
| 密钥保管 | LLM API Key / MCP 凭据 / 发布 AK/SK 全部 AES-256-GCM 加密落 DB，主密钥从环境变量读，不落盘 |
| CORS | 白名单收紧（默认 localhost:5173，可环境变量覆盖） |
| checkpoint 隔离 | 独立存 `data/checkpoints/`，不进业务库（调研发现有 SQLi→RCE 风险） |

### 5.4 一致性

三铁律（§3.4.3）+ VersionService.commit 事务边界（§3.4.6）+ events 表 append-only seq（§3.5.2）。这些共同保证：落盘不丢不脏、事件不丢可补发、流程态与业务态隔离。

---

## §6 备选方案与决策（ADR）

> 透明呈现每个关键决策的**决策 + 理由 + 被否方案 + 为何否**。读者能据此判断决策是否仍然成立，而非面对"既成事实"。

### ADR-1：流程编排选 LangGraph（而非自研 / XState）

- **决策**：采用 `@langchain/langgraph` v1.x 的 StateGraph 手搭编排。
- **理由**：有环图 + interrupt HITL + checkpointer 一等公民；恢复点框架自动算（无需自建恢复映射）；v1.x 已稳定。
- **被否**：① 自研引擎——领域建模可精确，但要自己实现挂起恢复/checkpoint/看门狗，无生态红利；② XState——范式错配（状态机 vs 图），HITL 绑 alpha 包。

### ADR-2：不引入 LangChain model 抽象（裸调）

- **决策**：节点内裸 HTTP fetch 调 OpenAI 兼容协议，不用 ChatModel/BaseMessage。
- **理由**：社区强烈负面（过度抽象/"death by abstraction"/调试黑盒/依赖膨胀）；gateway.ts 已覆盖供应商中立；LangGraph 不强制耦合 model 抽象。
- **被否**：引入 ChatModel 换取 `.withStructuredOutput` + prebuilt agent——但依赖膨胀 + 绑定框架节奏。

### ADR-3：SQLite + 文件系统混合存储

- **决策**：业务元数据入 SQLite（better-sqlite3），大产物留文件系统。
- **理由**：单进程单写者场景 SQLite 足够（嵌入式零运维）；微软 BLOB 研究 >1MB 走文件系统。
- **被否**：① Postgres——单进程场景过度；② 事件溯源全量——简单状态快照够用。

### ADR-4：LangGraph checkpoint 严格隔离业务表

- **决策**：checkpoint 独立存 `data/checkpoints/`，不进 app.db。
- **理由**：调研发现官方 checkpoint 有 SQLi→RCE 风险；必须黑盒隔离。业务代码不直接查 checkpoint，唯一桥接是 `Session.id = thread_id`。

### ADR-5：固定 workflow 主体 + 局部 agent（不全量 agent 化）

- **决策**：保持固定 7 节点流程，check/repair 内部可选跑小 agent 循环。
- **理由**："多数团队在单 agent 没到瓶颈前就过度设计了"。固定流程可观测、可调试、可中断恢复；局部 agent 处理校验修复这种需要迭代收敛的环节。

### ADR-6：选 ECharts + 声明式适配器（而非手写 SVG / 自研渲染器）

- **决策**：图表用 ECharts + 声明式适配器。
- **理由**：LLM 输出 option 比手画 SVG 稳定；训练覆盖厚；交互开箱即用；零渲染器维护。声明式配置还带来可校验、可编辑两个红利。
- **关键能力验证**：ECharts 原生支持大屏所需的全部美术效果——飞线（`series.type:'lines'` + `effect`）、呼吸涟漪（`effectScatter` + `rippleEffect`）、辉光（`itemStyle.shadowBlur`）、渐变（`colorStops`），暗色主题一次定义全局套用。
- **被否**：① 手写 SVG——LLM 画歪、配置不可编辑、改类型有语义鸿沟；② 自研渲染器——每类型自己写，LLM 要学私有 schema。

### ADR-7：产物形态选 Vue 工程（而非单文件 HTML）

- **决策**：LLM 产出标准 Vue 3 + TypeScript 工程。
- **理由**：可二次开发（本地起 dev server）、可构建（vite build 出生产包）、组件可复用、真类型检查（vue-tsc）、组件级修复粒度。单文件 HTML 这些都做不到。
- **被否**：单文件自包含 HTML——交付的是黑盒，不可维护。

### ADR-8：任务派发选 fan-out subagent（而非串行 / 节点内并发）

- **决策**：节点可声明派发 N 个并行子节点（fan-out），子节点是流程图一等公民，底层用 LangGraph Send 机制。
- **理由**：在可观测性和扩展性两维胜出。可观测性——每个并发任务独立显示状态/进度/错误，而非藏在节点内部黑箱；扩展性——加新并发场景是声明式（定义子节点+连边），不改调度核心，是 defineNode 契约精神的延伸。
- **被否**：
  - **节点内并发**（节点内部 Promise.all 合并）：局部最优陷阱。短期改动小，但并发逻辑藏进节点，每加一种并发手写合并/错误/超时，不可观测不可恢复。并发恰恰是最该被看见的东西。
  - **纯串行**（不做并发）：放弃了性能红利，且当未来需要并发时要从节点内部硬塞（退化成节点内并发陷阱）。fan-out 的单任务特例就是串行，两者是同一套机制不同用法，不冲突。

---

## §7 交付路线与未决

### 7.1 交付路线（阶段）

| 阶段 | 内容 | 验收 |
|---|---|---|
| **P0 地基** | Express + SQLite + schema + principal 中间件（占位）+ 目录骨架 | 空服务启动，principal 解析注入 account，DB 表建好 |
| **P1 最小闭环** | LangGraph create 子集（planner→coder→finish）+ FsCheckpointer + 裸调 LLM + SSE | 自然语言→生成→checkpoint 落盘→重启续跑→SSE 推进度，端到端跑通 |
| **P2 全功能** | 7 节点全流程 + check→repair 回环 + 6 种 interrupt + 模板/MCP/视觉校验 + 版本管理 + fan-out 派发（coder 组件并发 / 数据适配并发 / check 多维并发） | 全功能闭环跑通 |
| **P3 前端** | Vue3 前端（对齐 API 契约） | 前端功能闭环 |
| **P4 发布与配额** | 发布（本地+云端）+ 配额 + 密钥加密 | 发布/配额可用，密钥不明文 |

**关键风险点在 P1**（验证 LangGraph + checkpoint + 裸调 LLM 混用可行性）。回滚条件：P1 若 checkpoint 持久化/恢复有阻塞性 bug → 评估是否回退自研引擎思路；任何阶段工期超 1.5 倍估算 → 暂停评估。

### 7.2 明确不做

1. 不引入 LangChain model 抽象（ADR-2）
2. 不引入 LangChain prebuilt（createReactAgent/ToolNode）
3. 不做全量 agent 化（ADR-5）
4. 不做多租户（单 account 隔离够用）

### 7.3 未决问题

- **fan-out 的实现细节**（§3.1.7）：派发机制（`ctx.fanOut` 契约 → LangGraph Send 翻译）、channel reducer 的声明方式、子任务部分降级的默认策略、流程图对并发子节点的可视化表达——这些是落 fan-out 时要敲定的实现细节。
- **LLM 数据适配的准确性验证**（§3.7.2 核心风险）：数据结构适配由 LLM 运行时做，可能看错结构、遗漏字段、角色误判。需充分测试不同数据源形态（平铺对象/嵌套/裸数组/拓扑），并验证"适配产出校验 + 纠错轮"的兜底是否够。这是新设计的最大风险点。
- **map 适配器 config 设计**：地图飞线数据结构特殊（需要 coords），config 怎么设计最 LLM 友好待定。
- **stat_card 编辑面板统一**：stat_card 是纯 HTML 不走 echarts，可视化编辑器怎么和其他图表统一面板待定。
- **数据刷新策略**：setOption 用 notMerge（整体替换）还是 merge 待定。
- **Skill 与 ADAPTER_SCHEMAS 去重**：两份手维护副本，理想是 `listCapabilities()` 生成 Skill，未接线。
- **图表声明校验的实现**（§3.2.4 ③、§3.3.5）：设计上图表字段映射校验挂在 check 节点第③层（从跑起来的 DOM 提取声明、对照 schema 校验、失败进 repair）。当前 check 实现还是 HTML 时代的结构校验，未实现 Vue 工程的四层校验。这是 check 节点改造的重点。
- **编辑器接入**（§3.3.8）：可视化编辑器 + 编辑器红字实时校验，Phase 2 接入。

---

## 附录：术语表

| 术语 | 含义 |
|---|---|
| 大屏（Dashboard） | 1920×1080 数据可视化页面，本系统产标准 Vue 工程 |
| 版本（Version） | 大屏的一次生成结果，可回退、发布、导出 |
| Session | 一次工作台会话，对应 LangGraph 的一个 thread |
| Account | 数据隔离边界（所有业务数据按 accountId 隔离） |
| Principal | 认证后的请求身份，业务层只认 `principal.accountId` |
| 节点（Node） | LangGraph 图中的一个执行步骤（如 planner/coder/check） |
| 挂起（Suspend/Interrupt） | 流程暂停等待用户输入（澄清/选择） |
| 产物（Artifact） | 生成的大屏 Vue 工程、data.json、截图等大文件 |
| 三铁律 | 不回写 live refs / 落盘失败不设指针 / 终态清指针删目录（见 §3.4.3） |
| LoopEngine | 基于 LangGraph 封装的业务无关编排层（见 §3.1.1 ②层） |
| Skill | 给 LLM 的能力说明书（如图表声明规范），注入 system prompt |
