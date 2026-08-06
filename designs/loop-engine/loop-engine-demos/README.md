# LoopEngine vs LangGraph vs XState —— 同场景三实现对比 demo

> 用**同一份业务场景**（7 节点大屏生成流程）跑三个引擎，逐字比对 trace，得出选型结论。
> 这是 [`docs/new-architecture-design.md`](../docs/new-architecture-design.md) §7/§10 决策的**代码级证据**。

## 这是什么

不是 PPT，是**三个可运行的 demo**，复刻项目自研 `loop-engine` 的核心契约，分别用：

1. **LoopEngine（基准线）** —— 直接 `import` 项目自带的 `../loop-engine/src`，零拷贝，是"真品"。
2. **LangGraph**（`@langchain/langgraph@0.2.74`）—— StateGraph + interrupt + MemorySaver。
3. **XState**（`xstate@5.32.5`）—— setup + fromPromise actors + 状态机。

三个 demo 跑**同一份确定性业务桩**（`shared/scenario.ts`，把 LLM/MCP 换成可复现的固定输出），
跑 4 个子场景，自动比对节点执行序列。

## 跑起来

```bash
cd loop-engine-demos
npm install          # 已装可跳过
npm run all          # 跑三个 demo，输出 trace-{baseline,langgraph,xstate}.txt
npx tsx verify.ts    # 自动比对，打印 ✅/❌
```

## 比对结果（自动验证，非主观）

```
[CASE A_happy]          ✅ 三者一致: planner → match → fetch → coder → check → finish
[CASE B_repair_loop]    ✅ 三者一致: planner → match → fetch → coder → check → repair → check → finish
[CASE C_clarify_suspend]✅ 三者一致: planner → (挂起→resume) → planner → match → ... → finish
[CASE D_datasource_down]✅ 三者一致: planner → match → fetch → (挂起→resume) → fetch → coder → ... → finish

结论：三个引擎在全部 case 上的节点执行序列完全一致。
```

**这说明：对于本项目这套流程，LoopEngine 能做的事，LangGraph 和 XState 都能做。** 选型不取决于"能不能做"，取决于"做得是否顺手、是否契合扩展方向"。

---

## 契约映射对照（这是选型的核心）

把 LoopEngine 的概念逐一翻译到另外两个引擎。**每一行都对应 demo 里的真实代码。**

| LoopEngine 概念 | LangGraph 对应 | XState 对应 | 谁更贴合 |
|---|---|---|---|
| `GraphState.nodes.*.output`（弱类型 record） | typed `Annotation` channels（每个产出独立通道） | machine `context`（强类型字段） | **LG/XS 平**：编译期类型，LoopEngine 的 `NodeOutput={[k]:unknown}` 是 D6 隐式契约债 |
| `FlowDefinition.edges` + `guards` | `addConditionalEdges` + 路由函数 | `state.on` + `guard`（声明式 guard 名） | **三平**：都是声明式 |
| `NodeResult{kind:'suspend',reason}` | `interrupt(value)` 抛 GraphInterrupt | transition 到 `waiting_*` state | **XS > LG**：状态机显式 state 比"魔法抛错"直白 |
| `ResumeTable`（tag→恢复点静态表） | **不需要**！interrupt 自动回调用点 | **不需要**！停在哪个 state 就在那等 | **LG/XS 胜**：消除了整张表，这是 LoopEngine 最复杂的部件 |
| `restore(graphState)` 续跑 | `MemorySaver` + `thread_id`（框架自带） | `getPersistedSnapshot()` + `createActor({state})` | **LG ≈ XS**：框架内置，LoopEngine 需手写 cloneGraphState |
| `onCommit`（流程完成回调） | finish 节点里手动触发 | finish state 的 entry/onDone | **三平** |
| `stepTimeoutMs` 看门狗 + AbortController | fromPromise 无内建；需自己包（`addNode` 第3参可传 signal） | **fromPromise 内建 `signal: AbortSignal`** | **XS > LG**：XState actor 模型天然支持 abort |
| `NodeContext.report` 进度 | 节点函数里调回调 | actor input 里传 report | 三平 |

---

## 三个引擎各自踩到的坑（demo 实录，不是臆想）

这些是**写 demo 时真实遇到、真实修掉**的问题，最能反映上手成本。

### LangGraph 的坑

1. **节点名不能与 state channel 重名**（`demo.ts:155`）。
   `addNode('planner', ...)` 配 channel `planner` 直接报错。LoopEngine 的 NodeId 与产出 key 本就分离，没这问题。→ demo 给节点名加 `Node` 后缀。

2. **首个节点读 channel 时 default 尚未应用，是 `undefined`**（`demo.ts:119`）。
   `Annotation({ default: () => 0 })` 听起来保证初始值，但**第一个节点**读到的是 `undefined` 不是 `0`。`check` 次数算成 `NaN`，导致 case B 一路跳过修复。→ 手动 `?? 0` 兜底。

3. **`interrupt()` 是"魔法抛错"**：它靠抛 `GraphInterrupt` 续命，文档明确警告"别用 try/catch 包它"。对调试心智负担比显式状态重。

### XState 的坑

1. **转换 guard 在同转换的 assign 之前求值**（`demo.ts:127`）。
   `check` 的 `onDone` 里先 `assign` 写了 `context.check`，再用 `guard: 'isPassed'` 判断。但 guard 读到的是**转换前**的 context（旧值/undefined）→ 永远判通过 → case B 跳过修复。→ guard 改成读 `event.output`（actor 刚返回的值），不能读 context。这是 XState 与 LoopEngine 的**语义差异**：LoopEngine 是"先 setNodeOutput 再 selectEdge"，XState 是"guard 先于 assign"。

2. **挂起要写显式 state + 手写恢复转移**（`demo.ts` 的 `waiting_clarify` / `planner_resume` 等）。
   LoopEngine 一张 ResumeTable 搞定的事，XState 要拆成 4 个 state（planner/waiting_clarify/planner_resume + datasource 那套）。代码量上来：XState demo 283 行 vs LangGraph 177 行 vs baseline 142 行。

3. **resume 数据注入绕**：XState 的 input 是创建时快照，resume 阶段改注入要靠 actor system 键值存储或模块级 holder（demo 用了后者并标注了"生产不该这样"）。

### LoopEngine 的"坑"（其实是它要解决的问题）

LoopEngine 本身没上面那些库的坑，但它**全手写、零依赖**也意味着：
- 没有社区的 checkpoint 持久化实现（要自己写 SQL saver）
- 没有并发/子图/流式输出的现成基建
- guards 函数无法 JSON 序列化，restore 时要手动重挂（见 `flow-definition.ts:18` 注释）—— 这是它遗留的**已知名坑**

---

## 代码量与结构对比（实证）

| 维度 | LoopEngine 基准 | LangGraph | XState |
|---|---|---|---|
| 实现文件行数 | 142 | 177 | 283 |
| 业务节点入口数 | 7（executor） | 7（node fn） | 7 actor + **4 个 waiting/resume state** |
| 依赖 | 0（自带引擎） | `@langchain/langgraph` + 传递依赖 | `xstate`（极轻） |
| 挂起机制 | ResumeTable（6 tag） | `interrupt()`（魔法） | 显式 waiting state |
| 续跑持久化 | 手写 cloneGraphState | MemorySaver（内置） | getPersistedSnapshot（内置） |
| 看门狗 | 内建 AbortController | 需自己包 | fromPromise 内建 signal |

---

## 选型结论

> 完整论证见 `docs/new-architecture-design.md` §10 ADR。这里只给 demo 支撑的要点。

**不选 XState**：本项目的"挂起"是**异常驱动**（数据源挂了、LLM 失败），不只是"等用户输入"。XState 把每次挂起都要拆成显式 state + 手写恢复转移，代码膨胀最严重（283 行，是基准的 2 倍），且 guard-先于-assign 的语义与本项目"先写产出再判路由"的心智不一致。

**选 LangGraph**（设计文档的结论）：
- ✅ typed Annotation channels 直接治 D6 隐式契约债
- ✅ interrupt + MemorySaver 让 ResumeTable 和手写 restore 都消亡
- ✅ 是 LLM 编排原生库，checkpoint/HITL/streaming 一等公民
- ⚠️ 要接受：节点名≠channel 名的约束、首个节点 default 不生效、interrupt 的"魔法抛错"心智

**保留 LoopEngine 的设计思想**：声明式流程定义、节点不参与路由、看门狗、产物与记忆分离（三铁律）——这些是 E1-E14 资产，LangGraph 实现里全部继承，只是换了载体。

---

## 目录

```
loop-engine-demos/
├── README.md                    # 本文件
├── package.json                 # langgraph + xstate + tsx
├── shared/
│   ├── scenario.ts              # 三引擎共用的业务桩（7 节点确定性逻辑）
│   └── cases.ts                 # 4 个子场景定义
├── loopengine-baseline.ts       # 基准线：真实 loop-engine 驱动 scenario
├── langgraph/demo.ts            # LangGraph 实现
├── xstate/demo.ts               # XState 实现
├── run-baseline.ts              # 各自的 runner
├── run-langgraph.ts
├── run-xstate.ts
├── run-all.ts                   # 一键跑三个 + 落 trace
├── verify.ts                    # 自动比对 trace
└── trace-*.txt                  # 跑出来的 trace（npm run all 生成）
```
