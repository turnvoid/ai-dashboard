> ⚠️ **SUPERSEDED** — 本篇已整合进 [../DESIGN.md](../DESIGN.md)，仅作历史模块详解保留。

# 编排引擎设计

> AI 大屏生成工作台 · 设计文档 · 第 01 篇
> 关联：[00-overview](00-overview.md)（引擎在系统中的位置）
> 本篇讲编排引擎。它自顶向下分四层叙述：**设计目标**（§一）→ **三层架构**（§二，灵魂）→ **核心概念**（§三）→ **上下游契约**（§四）→ **内部机制**（§五）。

---

## 一、设计目标

### 1.1 一句话目标

**本设计目标是实现一个"高扩展、低耦合、业务无关"的流程编排引擎（LoopEngine），它具备驱动多步可中断长流程的能力——节点自治、声明式拓扑、协程式挂起恢复、跨重启续跑——在其上才能封装出同样高扩展低耦合的大屏生成流程。**

注意目标的层次：先有业务无关的引擎能力，再有业务流程。引擎不为大屏而生，大屏只是它的第一个应用。

### 1.2 为什么需要"业务无关的引擎层"

大屏生成是一条多步、可中断、可恢复、需观察的长流程（理解需求→选模板→取数据→生成→校验→修复→提交）。直接把这条流程写成命令式代码（一步步 if/else + 手动状态管理），会陷入四个泥潭：

| 泥潭 | 命令式直写的表现 | 根因 |
|---|---|---|
| **协作契约脆弱** | planner 产 `{text}`，coder 读它，字段拼错运行时静默 undefined | 契约是隐式约定，无编译期保证 |
| **流程拓扑写死** | 加节点/改边要改核心调度代码 | 拓扑与调度耦合 |
| **挂起恢复难管** | 维护"挂起 tag→恢复节点"静态映射表，易漏易错 | 挂起是流程通用能力，不该业务自己管 |
| **中断后不可续** | 服务重启跑到一半的流程丢失 | 运行态没有持久化抽象 |

这些泥潭**没有一个是"大屏特有"的**——任何多步可中断流程都会遇到。所以解法不该是"给大屏流程打补丁"，而是**沉淀一层业务无关的引擎能力**，把"流程该怎么驱动"这个通用问题一次性解决好。这就是 LoopEngine 存在的理由。

### 1.3 引擎的四项能力承诺

LoopEngine 向上层（业务流程）承诺提供四项能力：

1. **声明式拓扑**：业务只声明"有哪些节点、怎么连"，引擎驱动执行，业务不写调度
2. **契约守门**：节点自描述 input/output，字段拼错编译期挡，不是运行时崩
3. **协程式挂起恢复**：节点可暂停等外部输入，恢复点引擎自动算，无需静态映射表
4. **跨重启续跑**：流程运行态持久化，服务重启自动恢复中断点

这四项能力是**大屏流程能高扩展低耦合地封装出来的基础**——有了它们，加一个新节点、改一条流程边、新增一种挂起场景，都是声明层的局部改动，不动引擎核心。

---

## 二、三层架构（引擎设计的灵魂）

理解 LoopEngine，关键是理解它在一个**三层堆叠**里处于中间层。这三层各有明确职责，缺一不可：

```mermaid
flowchart TB
    subgraph TOP["③ 大屏流程层（业务拓扑）"]
        BIZ["7 个业务节点<br/>planner/match/fetch/coder/check/repair/finish<br/>业务规则、业务产物、业务挂起 tag"]
    end
    subgraph MID["② LoopEngine（业务无关引擎封装）"]
        LOOP["defineNode / defineFlow 契约<br/>装配校验 · 三态协议 · 产物记忆分离<br/>声明式拓扑驱动"]
    end
    subgraph BOT["① LangGraph（核心能力提供方）"]
        LG["StateGraph · interrupt 协程 · Checkpointer<br/>Annotation typed channels · per-node 看门狗"]
    end
    TOP -->|"基于 LoopEngine 封装<br/>声明业务节点与拓扑"| MID
    MID -->|"运行时委托<br/>调度/挂起/持久化"| BOT

    style MID fill:#e8f4ff,stroke:#2b8bff,stroke-width:2px
    style BOT fill:#f0f0f0,stroke:#888
```

### 2.1 ① LangGraph —— 核心能力提供方（最底层）

LangGraph.js 是流程引擎的**核心能力底座**，提供驱动任意状态机流程所需的全部底层机制。LoopEngine 不自己造这些轮子，而是站在它肩上：

| LangGraph 提供的能力 | 用在哪 |
|---|---|
| `StateGraph` + `addNode/addEdge/addConditionalEdges` | 图状流程的调度执行 |
| `Annotation<T>` typed channels（LastValue 覆盖语义） | 节点产出按槽存放、下游按需读 |
| `interrupt()` + `Command({resume})` | 协程式挂起/恢复，恢复点自动算 |
| `BaseCheckpointSaver`（checkpointer） | 跨重启续跑的持久化 |
| `addNode(name, fn, {timeout})` | per-node 看门狗，保证流程不会无限挂 |

**为什么用 LangGraph 而非自研**：这些能力（尤其协程式 interrupt + 成熟 checkpointer）自研成本高、易错。LangGraph v1.x 已稳定，把这些通用难题解决得足够好。LoopEngine 的价值不在于"重新实现这些"，而在于"在其上封装出业务友好的契约层"（见 2.2）。

### 2.2 ② LoopEngine —— 业务无关的引擎封装（中间层，本篇主角）

LoopEngine 基于 LangGraph 封装，但**自己不认识任何业务概念**（不知道 planner/coder，不知道大屏）。它向业务层提供一套**类型安全、声明式、带装配校验**的契约，让业务流程能高扩展低耦合地表达出来。

LoopEngine 的核心是两个工厂函数（定义在 `contract.ts`，引擎无关、业务无关）：
- **`defineNode`**：节点自描述契约（input/output zod schema、suspends、artifacts、execute）
- **`defineFlow`**：流程装配（nodes + edges + guards）+ 装配期校验

**LoopEngine 相比直接用 LangGraph 的增量价值**（这四点是它存在的意义）：

| LoopEngine 的封装价值 | 直接用 LangGraph 会怎样 |
|---|---|
| **zod schema 驱动类型，编译期校验字段名** | 节点产出是宽类型，拼错字段运行时才崩 |
| **装配期校验**（边引用、守卫名、id 唯一） | 拓扑错误要运行到那一步才暴露 |
| **产物/记忆分离原语**（serializeOutput/deserializeChannel） | 业务要自己处理大体积产物不进 checkpoint |
| **三态协议 + 挂起 tag 封闭**（suspends 声明约束 reason） | 挂起 reason 拼写错误无法防止，可能卡住流程 |

**业务无关性的体现**：`contract.ts` 全文不引用 dashboard/planner/coder 等任何业务名词。它是通用的流程引擎契约，理论上可用来驱动任意"多步可中断"的流程（审批流、ETL、订单履约等），大屏只是它的首个应用。

### 2.3 ③ 大屏流程层 —— 业务拓扑（最顶层）

大屏流程是 LoopEngine 的**首个业务应用**。它基于 LoopEngine 封装，用 `defineNode` 定义 7 个业务节点、用 `defineFlow` 声明它们的拓扑：

```
planner → match → fetch → coder → check → finish
                                    ↑       ↓
                                    repair ←┘  （check↔repair 回环复检）
```

这一层只管**业务**：每个节点知道自己的业务职责（planner 调 LLM 理解需求、fetch 调 MCP 取数、coder 产 Vue 工程、check 跑 vue-tsc）、业务产物（vueProject/dataFile）、业务挂起 tag（clarification/datasource_down/fix_over_budget 等）。

**关键认知**：大屏流程的"高扩展低耦合"是 LoopEngine 赋予的，不是自己实现的。加一个新业务节点 = 写一个 defineNode 文件 + 在 defineFlow 的 edges 加一条边，LoopEngine 和 LangGraph 零改动。这正是分层堆叠的回报——业务变化隔离在业务层。

### 2.4 三层的依赖与演进边界

```
大屏流程层    → 依赖 LoopEngine 契约（defineNode/defineFlow），不直接碰 LangGraph
LoopEngine   → 依赖 LangGraph 运行时，对业务层隐藏 LangGraph 细节
LangGraph    → 不依赖上层，提供通用能力
```

**演进隔离**：
- 业务流程演进（加节点/改边/加挂起）→ 只动大屏流程层
- 引擎契约演进（加新校验/新原语）→ 只动 LoopEngine，业务层类型驱动跟进
- LangGraph 大版本升级 → 只动 LoopEngine 的适配层（§5.5），业务无感

> **历史说明**：demo 中曾有一个 558 行的自研 LoopEngine（`loop-engine/src/`），它验证了"流程与业务解耦"的设计思想，但其协程/checkpointer 等底层能力是手写的、有限。目标态的 LoopEngine 继承其设计哲学（业务无关、声明式），把底层能力载体切换为成熟的 LangGraph。本篇后续提到的 "LoopEngine" 均指这个基于 LangGraph 的新封装层。

---

## 三、核心概念

LoopEngine 建立三个核心概念上。它们是引擎无关、业务无关的抽象——大屏流程用它们表达自己，但它们不属于大屏。

### 3.1 Flow（流程）= 节点 + 边 + 守卫

**Flow 描述"流程的形状"**：有哪些节点、怎么连接、什么条件下走哪条边。

- **节点**：流程里的执行单元（每个独立）
- **边**：`from→to`，可选带守卫
- **守卫**：边上的条件函数，决定该边是否生效（如 `isPassed = check 的 issue 为空`）

声明一个 Flow 时，LoopEngine 装配期校验三件事：节点 id 唯一、每条边的 from/to 都存在、每个守卫名都有定义。校验不过，流程根本起不来。

**Flow 是声明，不是逻辑**。LoopEngine 读这份声明来驱动执行，自己不写死任何拓扑。

### 3.2 Node（节点）= 自描述的执行单元

**Node 是流程里干一件事的最小单元**，每个节点自描述"我收什么、产什么、可能怎么挂起"。它是业务逻辑的唯一容器。

一个节点声明五件事：
- **input schema**：从上游收什么（zod schema，类型自动推导）
- **output schema**：产出什么（`.strict()` 可挡多余字段）
- **artifacts**：哪些产出是大体积产物（全文走文件系统，状态里只存路径引用）
- **suspends**：可能触发哪些挂起（封闭集合，写错 tag 编译期挡）
- **execute**：执行体（收 input + 注入依赖 + 恢复值，返回三态结果）

节点执行体返回**三态**之一（这是节点→引擎的协议，由 LoopEngine 强制）：
- `done` + output：正常完成
- `suspend` + reason + payload：需外部输入，暂停（reason 必须在声明的 suspends 里）
- `failed` + error：失败

**自描述的价值**：契约从隐式约定变成编译期强制的承诺。planner 声明"我产 `{text}`"，coder 声明"我读 `{requirement}`"——LoopEngine 据此显式连线，拼错字段编译期挡。

### 3.3 Channel（状态通道）= 节点产出的存放处

**Channel 是流程运行时的"按节点分槽的共享记事本"**：每个节点的 output 存在自己的 channel，下游按需读。

```
channel: { plannerOutput: {...}, coderOutput: {...}, ... }
              ↑ planner 写          ↑ coder 读 planner、写自己
```

两个关键性质：
- **覆盖语义**：节点产出只更新自己的 channel，不动别人的（LastValue）
- **产物降级**：channel 存"轻量决策 + 产物的路径引用"，不存产物全文（全文在文件系统），让 checkpoint 序列化不膨胀

> Channel 在实现上分两层：LoopEngine 契约层的 `ChannelShape`（持久化形态）和 LangGraph 的 `Annotation<T>`（运行时形态）。设计认知上理解成"按节点分槽的状态"即可。

**三概念的关系**：Flow 声明"有哪些 Node、怎么连"；Node 声明"我收什么产什么怎么挂起"；Channel 是"运行时 Node 间传数据的记事本"。

---

## 四、上下游契约（LoopEngine 与外部的协作）

LoopEngine 是业务无关的，但它仍要与上下层协作。本节讲清它的输入输出边界。

### 4.1 LoopEngine 在三层中的位置

```
领域服务(SessionService) ──start/resume──►  大屏流程(基于 LoopEngine)
                       │                          │
                       │                  LoopEngine 驱动节点
                       │                          │
                       │                  节点 execute ──► LLM/MCP/vue-tsc(基础设施)
                       │                          │
                       │                  LoopEngine ──► LangGraph checkpointer
                       │
                       └──thread_id（唯一桥梁）
```

大屏流程被 **SessionService** 启动（不是 API 路由直接调）。它的产出通过三条旁路通道到达外界，不直接返回调用方。

### 4.2 输入：引擎收什么

| 输入 | 来自谁 | 内容 | 时机 |
|---|---|---|---|
| **启动流程** | SessionService | `thread_id`(=sessionId) + 初始状态（用户文本/附件/标志） | 用户发新消息 |
| **恢复流程** | SessionService（经 API /options） | `thread_id` + `Command({resume: 值})` | 用户回答了挂起问题 |
| **重启续跑** | SessionService | `thread_id` + `null`（无新输入，从 checkpoint 恢复） | 服务重启后扫描未终结流程 |

**唯一桥梁是 `thread_id = sessionId`**。业务层和引擎间无其他耦合点。

### 4.3 输出：引擎怎么把结果送到外界

流程是数分钟异步长流程，**没有同步返回值**。产出通过三条旁路通道：

| 输出通道 | 机制 | 到达谁 | 内容 |
|---|---|---|---|
| **进度/增量** | 节点调 `ctx.report(detail)` → API 层翻译 SSE | 客户端 | 进度、增量产物（实时预览） |
| **挂起通知** | 节点 `interrupt()` → API 层推 SSE blocker | 客户端 | 问题卡片 |
| **持久化** | finish 节点调 VersionService.commit；引擎写 checkpoint | 存储 | 版本记录、流程状态 |

**为什么引擎不直接发 SSE、不直接写业务存储**：引擎不认识 Express（分层）、不懂业务版本规则。它通过 `ctx.report` 抽象回调"喊话"，由 API 层翻译；持久化由 finish 节点调领域服务完成。引擎自己只写 checkpoint 和暂存产物。

### 4.4 核心承诺：终止性保证

这是 LoopEngine 对上下游最重要的承诺：

> **它启动的每个流程，必然终结于三种终态之一——完成（finish）、挂起（已声明的 tag，等用户）、失败（超时/错误）——永不静默挂死，永不未声明地暂停。**

被四道机制工程化保证：
- **三态协议**：节点只能返回 `done|suspend|failed`，无第四种
- **看门狗**：每节点有超时上限，超时 → failed，不会无限执行
- **守卫落空 = 结束**：check→finish 守卫不匹配时到达 END 而非死循环，回环有界
- **挂起 tag 封闭**：suspend.reason 必须在声明的 suspends 里，否则抛错——引擎永远不会用外界不认识的 reason 把流程卡住

**意义**：上下游可放心"启动流程后不用担心它消失"。客户端永远能通过 SSE 知道流程状态；服务重启后能安全续跑。这是异步流程系统可调试、可信赖的基石。

---

## 五、内部机制（LoopEngine 怎么兑现能力）

前四节建立了"LoopEngine 是什么、三层怎么堆、承诺什么"的认知。本节讲它**内部怎么兑现** §1.3 的四项能力承诺。

### 5.1 能力①：声明式拓扑（defineFlow + 装配校验）

业务用 `defineFlow({nodes, edges, guards})` 声明拓扑。LoopEngine 装配时三道校验：
1. 节点 id 唯一
2. 每条边 from/to ∈ 节点集合（类型层 + 运行时双保险）
3. 守卫名都有定义

这是 §1.3 能力①（声明式拓扑）的落地：业务只声明形状，引擎驱动，校验不过起不来。

### 5.2 能力②：契约守门（defineNode + zod schema）

节点自描述五件事（§3.2），两个关键设计：
- **产物/记忆分离**：`artifacts: ['vueProject']` 声明后，LoopEngine 在持久化前调 `serializeOutput` 把该字段写文件系统、状态里替换成路径引用。节点无感知（拿到的总是全文）。
- **挂起 tag 封闭**：节点声明 `suspends: ['clarification']` 后，execute 里写错 reason → 编译期 tsc 报错（字面量联合约束）+ 运行时兜底校验。

这是 §1.3 能力②（契约守门）的落地：字段拼错、tag 拼错都是编译期错误。

> 多文件 VueProjectFiles 是 Record 不是 string，但 serialize 的 writer 签名收 string——裁决：序列化时 JSON.stringify 成单 string 传入，writer 实现内部 parse 还原 Map 逐文件写盘。契约不变。

### 5.3 能力③：协程式挂起恢复

节点内调 `interrupt({reason, payload})`：框架抛 GraphInterrupt，写 `__interrupt__` channel，API 层推 SSE blocker。用户回答后，`graph.stream(new Command({resume: 值}), {thread_id})`——框架从 checkpoint 恢复，把 resume 值作为 `interrupt()` 的返回值塞回节点，节点从中断点继续（像协程 resume）。

**恢复点框架自动算**，无需静态 ResumeTable——这是 §1.3 能力③ 的核心优雅，少一张易漏的配置表。

六种挂起（大屏流程层声明）与各自 resume 值：

| tag | 触发节点 | 场景 | resume 值 |
|---|---|---|---|
| `clarification` | planner | 需求模糊 | `{answers: string[]}` |
| `template_confirm` | match | 无匹配模板 | `{choice: 'custom'\|'template'}` |
| `datasource_down` | fetch | 取数全失败 | `{choice: 'demo'\|'retry'}` |
| `llm_failure` | 任意 | LLM 异常 | `{choice: 'retry'}` |
| `fix_over_budget` | repair | 修复超预算 | `{choice: 'retry'\|'manual'}` |
| `overtime` | 看门狗 | 节点超时 | `{choice: 'retry'}` |

### 5.4 能力④：跨重启续跑（checkpoint）

每节点完成/挂起，LoopEngine 经 LangGraph checkpointer 落 checkpoint 到 `data/checkpoints/<thread_id>.json`。重启后 `graph.stream(null, {thread_id})` 自动恢复。

**checkpoint 是隔离区（黑盒）**：不进业务 SQLite，业务代码从不直接查它，只经 stream/invoke。唯一桥梁 `thread_id`。

**三铁律在引擎层的体现**：
- ① 不回写 live refs：serializeOutput 把产物降级为路径引用后才 checkpoint
- ② 落盘失败不设指针：checkpoint put 抛错上传播；VersionService.commit 事务失败不更新指针
- ③ 终态清指针删目录：finish/失败/rollback 调 deleteThread + 删 runtime 产物目录

### 5.5 三层桥接：LoopEngine 契约 → LangGraph 运行时

defineNode/defineFlow 是**引擎无关的声明**，运行时要编译成 LangGraph 的 StateGraph。这是 LoopEngine 封装层的核心工作（`langgraph-adapter.ts`）：

```
defineFlow(LoopEngine 契约)            LangGraph compiled graph
  NodeDefinition.execute         ──►   每个 Node → 一个 LangGraph node 函数
  EdgeSpec{from,to,guard}        ──►   addEdge / addConditionalEdges
  suspends + interrupt           ──►   interrupt() 协程暂停
  resumeType                     ──►   Command({resume}) 回填
  serializeOutput                ──►   node 函数内 done 后序列化
```

适配器核心是 `makeLanggraphNode`：四步——restore（路径引用回填全文）→ assemble input（按 inputSchema 从 channel 拼装）→ execute（调节点收三态）→ 三态映射（done 序列化写 channel / suspend interrupt / failed throw）。

**这层适配是 LoopEngine "业务无关 + 底层可换"的体现**：理论上底层引擎可换（new-architecture-design §7.0.6 明示），换时只动适配层，业务流程层和契约层零改动。

### 5.6 看门狗（per-node 超时）

LangGraph 原生 `addNode(name, fn, {timeout})`，per-node 超时。超时抛 NodeTimeoutError → failed（呼应终止性保证）。

| 节点 | 超时 | 理由 |
|---|---|---|
| planner | 60s | 单次 LLM |
| fetch | 60s | MCP 取数 |
| coder | 600s | LLM 流式产多文件 |
| check | 120s | vue-tsc 30s + 视觉审查 |
| repair | 300s | 修复循环 |

---

## 六、大屏流程层：七节点速览

大屏流程基于 LoopEngine 封装，定义 7 个业务节点：

| 节点 | 职责 | artifacts | suspends | 关键产出 |
|---|---|---|---|---|
| planner | 理解需求 | — | clarification | `{text, analysis, answersSummary, inventory}` |
| match | 选模板 | — | template_confirm | `{layoutId, modules, useTemplate}` |
| fetch | MCP 取数 | dataBlock, dataFile | datasource_down | `{usage, summary}` + 产物外存 |
| coder | LLM 产 Vue 工程 | vueProject | llm_failure | `{summary, fileCount}` + VueProjectFiles |
| check | vue-tsc 校验 + 视觉审查 | — | — | `{issueIds: Issue[]}`（空=通过） |
| repair | 组件级补丁 | vueProject | fix_over_budget | `{attempt, fixed}` + 修复后工程 |
| finish | 触发 VersionService.commit | — | — | `{committed: true}` |

**check→repair 契约与校验手段解耦**：check 输出 `issueIds`，不约束来源。换校验器（vue-tsc→别的）repair 不用改。

---

## 七、关键设计权衡

### 7.1 为什么基于 LangGraph 封装，而非纯自研
- 协程式 interrupt + 成熟 checkpointer 自研成本高、易错，LangGraph v1.x 已稳定
- LoopEngine 的价值在于"在其上封装业务友好的契约层"（类型安全/装配校验/产物分离），而非重造底层轮子
- 代价：失去纯自研的"执行器隔离"（节点直接操作 state）。LoopEngine 用 defineNode 契约 + 装配校验在应用层重建纪律

### 7.2 为什么节点不直接发 SSE
节点只调 `ctx.report(detail)`，API 层翻译 SSE。引擎不认识 Express（分层）。结构化数据走专门通道，不挤 report 的 string。

### 7.3 为什么引擎不直接写业务存储
落盘是 finish 节点调 VersionService.commit（领域服务）。业务版本规则是领域知识，不进引擎；引擎保持"纯调度器"。

---

## 八、与其他模块的集成

| 集成点 | 上游 | 下游 |
|---|---|---|
| 启动流程 | SessionService.start（经 API /messages） | — |
| 节点执行 | — | 节点调 services + infra（LLM/MCP/vue-tsc） |
| 进度上报 | — | ctx.report → API 层 SSE |
| 挂起通知 | — | interrupt → SSE blocker → 客户端 |
| 恢复 | SessionService（经 API /options）→ Command({resume}) | 回中断点继续 |
| 持久化 | — | LangGraph checkpointer |
| 底层能力 | — | LangGraph（StateGraph/interrupt/checkpointer） |

**集成原则**：LoopEngine 是"业务无关的流程调度器"。它经 SessionService 被启动、经 ctx.report/interrupt 送出状态、经 VersionService.commit 落盘、经 LangGraph 获得底层能力。它不认识协议、不写业务存储、不决定业务规则——这些隔离让大屏流程层能自由演进而不动引擎。
