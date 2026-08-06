> ⚠️ **SUPERSEDED** — 本篇已整合进 [../DESIGN.md](../DESIGN.md)，仅作历史模块详解保留。

# 图表设计

> AI 大屏生成工作台 · 设计文档 · 第 07 篇
> 关联：[00-overview](00-overview.md)、[02-output](02-output.md)（产物层引用图表资产）、[01-orchestration](01-orchestration.md)（coder 节点）
> 本篇是大屏图表子系统的权威设计源，覆盖图表全生命周期：**为什么用 ECharts（选型）→ 声明式模型 → 适配器/校验/工具 → 工具如何通过 Skill 告知 AI → 错误数据如何优雅返回 → Vue 工程里的渲染 → 可视化编辑器（Phase 2）**。
>
> 预研来源（两套已验证的验证包）：`designs/charts/`（选型）、`designs/charts-visual-edit/`（适配器架构，单测 14+24 全过）。

---

## 一、它解决什么问题（设计哲学）

图表是大屏的视觉核心。怎么让 LLM 稳定地产出"画得准、画得美、可编辑、类型可切换"的图表，是本子系统的根本命题。

### 1.1 痛点：手写 SVG 的五宗罪

让 LLM 手写内联 SVG 画图表（`<svg><path>`/`<rect>`），带来五个结构性痛点：

| 痛点 | 表现 | 根因 |
|---|---|---|
| **LLM 画歪** | 每次重算坐标，柱子对不齐、标签错位 | LLM 算坐标不稳定 |
| **不可编辑对象** | "325 这个数属于哪个字段"的信息生成时就丢了 | 产物是 HTML 字符串，配置不是结构化对象 |
| **数据变无法刷新** | 不知道改哪个 rect | 数值与 DOM 元素的绑定关系丢失 |
| **类型切换有鸿沟** | 柱→饼不是改 type，数据结构要重整 | 数据结构耦合在图表类型里 |
| **数据绑定不稳定** | 加载器时有时无 | LLM 自律不可靠 |

### 1.2 选型：ECharts（推翻项目历史否决）

项目早期曾否决 ECharts，理由是"画不出飞线/呼吸/辉光的大屏美术感，会变成一半 ECharts 一半手写，风格割裂"。预研用 demo 实测推翻了这个否决——大屏招牌效果 ECharts 全部原生支持：

| 大屏效果 | ECharts 原生能力 |
|---|---|
| 飞线流动 | `series.type:'lines'` + `effect:{trailLength}` |
| 呼吸涟漪点 | `series.type:'effectScatter'` + `rippleEffect` |
| 辉光描边 | `itemStyle.shadowBlur/shadowColor` |
| 渐变填充 | `itemStyle.color` 的 `colorStops` |
| 统一风格 | `registerTheme('dark-dashboard', ...)` 一次套用 |

实测零割裂、完全离线自包含。**最终排序**：ECharts > Vega-Lite > 自研渲染器 > 维持手写 SVG。

### 1.3 哲学：声明式优于命令式（核心）

选 ECharts 只是第一步。怎么让 LLM 用 ECharts 决定了稳定性上限。关键递进：

- **最差**：LLM 手写 `<svg><path>`（痛点根源）
- **次差**：LLM 写完整 echarts option（几百字 JSON，字段多易错，数据易写死）
- **最优**：**LLM 只写声明（图表类型 + 字段映射），系统翻译成 option**

本子系统的核心——**三层分离 + 声明式适配器**——就是把 LLM 的活儿从"写几百字 option"降到"选类型 + 填字段映射"。LLM 的不稳定被限制在"选类型+填字段名"这一步，而这一步有校验器兜底（§五）。

---

## 二、三层分离（核心架构）

图表系统分三层，每层职责单一、互不越界：

```mermaid
flowchart LR
    DATA[数据层<br/>D 数组<br/>业务数据唯一源] -->|运行时读取| ADAPTER
    ADAPTER[适配器层<br/>ChartAdapters<br/>纯函数 rows+config→option] -->|纯 option| RENDER
    RENDER[渲染层<br/>echarts.setOption<br/>固定代码只负责画]
    LLM[LLM 决策<br/>选类型+填字段映射] -.声明.-> ADAPTER
    style ADAPTER fill:#e8f4ff,stroke:#2b8bff,stroke-width:2px
```

| 层 | 职责 | 谁负责 |
|---|---|---|
| **数据层** | 业务数据唯一源（D 数组），运行时读取，数据变自动重算 | fetch 节点产 data.json |
| **适配器层** | 把"数据 + 字段映射"翻译成 echarts option。**纯函数**，无副作用 | ChartAdapters（受信资产） |
| **渲染层** | echarts.setOption，固定代码，只画不决策 | echarts 库 |

**关键**：LLM 不碰 echarts API、不算坐标、不写 option。它只决定"画什么图、用哪些字段"（声明），翻译交给适配器（确定性纯函数）。

---

## 三、声明式模型：四个属性（LLM 产物契约）

LLM 为每个图表产出一个**声明块**——约 10 行，这是它唯一要写的"图表代码"：

```html
<div class="panel" data-region="chart-bar"
     data-chart="bar"
     data-source="各业务线QPS对比"
     data-config='{"categoryField":"name","valueFields":["qps"],"seriesNames":["QPS"]}'>
  <div class="chart"></div>
</div>
```

四个属性：

| 属性 | 含义 | 例子 |
|---|---|---|
| `data-region` | 语义唯一名（图表实例 key，编辑器选中锚点） | `"chart-bar"` |
| `data-chart` | 图表类型（决定用哪个适配器） | `"bar"` |
| `data-source` | D 数组里数据项的定位（按"用途"关键词匹配） | `"各业务线QPS对比"` |
| `data-config` | 字段映射 + 样式配置（声明式 JSON） | `{"categoryField":"name",...}` |

**为什么这样设计**：LLM 只需"选类型 + 填字段名"，不再算坐标/写 option；配置是结构化对象，天然可编辑、可校验（§五）；数据从 D 数组运行时读，满足"禁止写死数据"硬约束。

---

## 四、ChartAdapters：六类型适配器注册表

适配器是纯函数 `(rows, config, dataMeta) => echartsOption`，按图表类型预置。每种图表一个，LLM 不能自创类型。

| 类型 | 必填 config | 产出 |
|---|---|---|
| **bar**（柱状） | `categoryField`, `valueFields[]` | xAxis+series.bar，渐变柱 |
| **line**（折线） | `categoryField`, `valueFields[]` | series.line，可平滑/面积 |
| **pie**（饼图） | `nameField`, `valueField` | series.pie，可环形 |
| **gauge**（仪表） | `valueField` | series.gauge，分段着色 |
| **stat_card**（统计卡） | `valueField` | 纯 HTML（不走 echarts） |
| **map**（地图飞线） | `nodes[{name,coord,valueField}]` | geo+lines+effectScatter |

### 4.1 类型切换的根治（治痛点"柱→饼有鸿沟"）
**所有适配器读同一份 rows，只是字段映射方式不同**。改图表类型 = 换适配器 + 调字段映射，**rows 数据本身不动**：

```
bar config:  { categoryField:'name', valueFields:['qps'] }
pie config:  { nameField:'name',     valueField:'qps' }      ← 同样的 rows，不同字段映射
```

`migrateConfig(config, fromType, toType)` 处理类型切换时的字段名映射（`categoryField→nameField`，`valueFields[0]→valueField`）。这彻底根治了"柱→饼数据结构不匹配"——数据结构本就不该耦合在图表类型里。

### 4.2 资产
`designs/charts-visual-edit/demo/chart-adapters.js`（24/24 单测过），Vue 工程时代转 TS ESM 进 `src/lib/chart-adapters.ts`（§七）。

---

## 五、工具如何通过 Skill 告知 AI 怎么做（核心）

> 这是图表系统的"工具→AI"方向：LLM 怎么知道有哪些图表类型、每种 config 怎么填、声明块长什么样。答案是通过 **Skill**（prompt 注入）。

### 5.1 Skill 注入机制

图表能力到达 LLM 的链路（已落地）：

```
server/prompts/coder.echarts.skill.md   ← 手维护的 Skill 文本
        │ prompt() 每次现读（不缓存，改完立即生效）
        ↓
coder.ts: const echartsSkill = prompt('coder.echarts.skill')
        │ 作为 echartsSkill 变量
        ↓
coder.system.md 的 {{echartsSkill}} 占位符   ← Skill 注入到 system prompt
        ↓
LLM 在 system prompt 里看到完整图表指令
```

**设计要点**：
- **每次现读不缓存**（`prompts.ts` 注释明示）：改 Skill 立即生效，不用重启
- **占位符注入**：Skill 作为 `coder.system.md` 的一部分，与其他硬约束（布局/色彩/数据纪律）并列

### 5.2 Skill 的内容形态

Skill（`coder.echarts.skill.md`）告诉 LLM 三件事：

**① 资产引用规则**：用受信相对路径（`./echarts.min.js` 等），禁止 CDN
**② 声明块写法**：四属性 + 容器里要有 `<div class="chart">`
**③ 六类型 config 字段表**（这是 LLM 决策的核心依据）：

```
| data-chart | 必填 config 字段 | 可选 config |
| bar  | categoryField, valueFields[] | seriesNames[], colors[], unit |
| line | categoryField, valueFields[] | seriesNames[], colors[], smooth, area |
| pie  | nameField, valueField | donut |
| gauge| valueField | nameField, min, max, thresholds |
| stat_card | valueField | label, unit |
| map | nodes[{name,coord,valueField}] | lines[], center, zoom |
```

LLM 看到这张表就知道：选哪个类型、填哪些字段、字段名要从数据源 schema 抄。

### 5.3 Skill 还强调了"填错会怎样"
Skill 明确告知 LLM：**字段名必须真实存在于数据源 schema，填错会运行时校验失败显示红色错误占位**（不画错图）。这让 LLM 在生成时就重视字段准确性，而非随便填。

### 5.4 已知缺口：Skill 与 Schema 是两份手维护副本
诚实标注一个改进点：`ADAPTER_SCHEMAS`（chart-validator.js 里的字段定义，校验器和 listCapabilities 都用它）与 Skill markdown 是**两份手维护的同一份字段清单**，没有自动同步机制。

**改进方向**：`ChartTool.listCapabilities()` 本就是 schema 驱动的（从 ADAPTER_SCHEMAS 生成能力清单），未来可用它**动态生成 Skill 的字段表**，消除双份维护。当前手维护可接受（6 类型字段偶尔变），但这是已知债。

---

## 六、错误数据如何优雅返回（核心）

> 这是图表系统的容错核心：LLM 填错字段、数据源定位不到、类型不存在时，系统怎么不画错图、怎么把错误信息结构化返回给修复方。

### 6.1 设计原则：不画错图，结构化报错

LLM 可能犯的错（把 `qps` 写成 `throughput`、引用不存在的数据源、数值字段当类目）。设计原则是**两道保险**：
1. **校验先于渲染**：任何渲染前先 validate，不合法绝不 setOption（绝不画空图/错图）
2. **错误带正确 schema**：返回的错误信息包含"正确应该填什么"，让修复方（LLM/编辑器）能直接修

### 6.2 ChartValidationIssue：带修复指南的错误结构

每条错误是一个结构化对象，核心是 `expected` 块——它告诉修复方"正确应该是什么"：

```ts
interface ChartValidationIssue {
  title: string          // 问题摘要，如 'categoryField "business_name" 在数据源里不存在'
  detail: string         // 详细说明
  region: string         // 哪个图表（data-region 值）
  field: string          // 哪个字段出错
  expected: {            // ★ 正确 schema（给修复用）
    availableFields?: string[]   // 数据源的可用字段清单
    schema?: object              // 数据源完整 schema
    validSources?: string[]      // 可用数据源（data-source 定位失败时）
    validTypes?: string[]        // 合法图表类型（data-chart 未知时）
    sampleValue?: any            // 类型校验时的样本值（数值字段非数值时）
  }
}
```

**关键设计**：错误不只说"错了"，还说"对的应该是什么"。`expected.schema` 把数据源的真实字段定义带上，修复方拿到就能直接改对。

### 6.3 五个校验维度（每个对应一种典型错误）

| 维度 | 校验什么 | 典型错误 | expected 里带什么 |
|---|---|---|---|
| **data-chart 已知性** | 类型是否在 6 种里 | 写了 `"histogram"` | `validTypes` |
| **data-source 可定位** | 能否在 D 数组找到 | 用途关键词写错 | `validSources` |
| **必填字段齐全** | required 字段都有 | pie 缺 valueField | `availableFields` + `schema` |
| **字段名存在** | config 字段在 schema 里 | `qps` 写成 `throughput` | `availableFields` + `schema` |
| **字段类型匹配** | 数值字段抽样是真数值 | 把字符串字段当数值 | `sampleValue` |

### 6.4 generate 的自校验：失败即返回，不渲染

`ChartTool.generate(decl, D)` 内部第一步就是校验，失败直接返回、不调适配器、不 setOption：

```ts
function generate(decl, D, opts) {
  const check = validate(decl, D)
  if (!check.ok) {
    return { ok: false, issues: check.issues, error: '图表声明校验未通过，未渲染' }
    // ↑ 不调 adapter、不 setOption——绝不画错图
  }
  // 合法才：定位数据 → 调适配器 → 返回 option
  ...
  return { ok: true, option }
}
```

这是"任何调用方都不可能拿到看似成功实则字段错的空图"的保证。无论谁调 generate（LLM 流程、编辑器、运行时渲染），都走这条保险。

### 6.5 错误信息如何被消费（三条反馈链路）

错误产生后，不同消费方用不同形态消费：

**链路 A：给 LLM 修复（generate 返回 → repair 节点）**
LLM 流程里校验失败，`formatForLlm(issues)` 把结构化错误扁平化成 LLM 易读的文本：
```
- [data-region="chart-x"] 的 categoryField "business_name" 在数据源里不存在
  数据源 "各业务线QPS对比" 的可用字段：name、qps。schema 说明：{"name":"业务线","qps":"每秒查询"}
  正确 schema：{"name":"业务线","qps":"每秒查询"}
```
repair 节点拿这段文本喂给 LLM，LLM 看到正确 schema 就能精准改 config（把 `business_name` 改成 `name`）。

> 诚实标注：当前 `formatForLlm` 只输出 `expected.schema`，没输出 `availableFields`/`validTypes`/`sampleValue` 等数组——LLM 能从 schema JSON 推断，但更直接的字段清单没带上，是已知可改进点。

**链路 B：给编辑器实时提示（validate 预检）**
编辑器改 config 时调 `validate(decl, D)` 预检，按返回的 issues 在对应字段旁显示红字提示（如"valueField 'ratio' 不存在，可用：channel/ratio"）。

> 诚实标注：这条链路在 demo 编辑器（`editor.js`）里**尚未实现**——demo 编辑器目前只调 migrate（类型迁移），没调 validate 做实时校验，也没红字 UI。是规划中的能力。

**链路 C：运行时渲染占位（generate 调用链内建）**
运行时渲染（`renderDeclarations`）对每个声明调 generate，失败则在该图表位置显示错误占位（红色"⚠ 图表声明有误：字段不存在"），而非画错图。

> 诚实标注：demo 的 `echarts-inspector.js`（拾取器内的渲染器）目前**直接调适配器、绕过了 generate 校验**——这是预研的遗留，错误占位能力在 `chart-runtime.js`（生产版运行时）里已补上，但 demo inspector 未同步。

### 6.6 校验的三个调用场景与各自反馈（汇总）

| 场景 | 校验位置 | 失败反馈 | 实现状态 |
|---|---|---|---|
| **图表生成** | `generate()` 内部先 validate | `{ok:false, issues}` + formatForLlm 给 repair | ✅ 已实现（chart-tool.js） |
| **编辑器改 config** | `validate()` 预检 | 字段旁红字提示 | 🔲 规划中（demo 未接） |
| **运行时渲染** | `generate()` 调用链内建 | 该位置显示错误占位 | ✅ 生产运行时已实现 / 🔲 demo inspector 未接 |

### 6.7 关键决策：校验内建在工具，不挂 check 节点（2026-08-07）
**校验是 ChartTool 的内部行为，不是编排引擎 check 节点的职责。** 理由：任何调用方（generate/编辑器/渲染）都不该拿到"看似成功实则字段错"的空图，这必须在工具层保证，不能依赖外部流程节点。check/repair 接入校验是**可选增强**（未来），不是校验的依赖。

---

## 七、ChartTool：统一能力入口（6 个 API）

把适配器/校验/渲染收拢成**一个被调用的能力模块**。

### 7.1 哲学：工具提供能力，不做智能
- **LLM 决定**画什么图、用哪些字段（智能）
- **工具把**"LLM 的决定"变成"合法可渲染图表"（能力：校验+适配+渲染）

### 7.2 六个 API

| API | 作用 | 谁调用 |
|---|---|---|
| `listCapabilities()` | 查询可用图表 + 各自 config schema（schema 驱动） | 未来可生成 Skill（§5.4）；编辑器渲染字段下拉 |
| `recommendFields(dataItem)` | 看 schema 推荐字段角色 + 建议图型 | LLM 辅助参考 |
| `validate(decl, D)` | 校验声明合法性（不渲染），返回 issues | 编辑器预检 / LLM 预检 |
| `generate(decl, D, opts)` | **核心**：声明 → 自校验 → 适配器 → option/html | 图表生成 / 编辑器 / 渲染 |
| `migrate(config, from, to)` | 类型转换调字段映射（数据不动） | 编辑器改类型 |
| `renderDeclarations(rootEl, D)` | 批量渲染容器内所有声明 | 运行时渲染初始化 |

### 7.3 资产
`designs/charts-visual-edit/demo/chart-tool.js`（24/24 单测过）。

---

## 八、Vue 工程里的渲染落地

> 大屏产物是 Vue 工程（[02-output](02-output.md)）。图表声明、适配器、校验在 Vue 工程里这样落地。

### 8.1 适配器作为受信 TS 模块
`designs/charts-visual-edit/demo/chart-adapters.js`（含校验逻辑）→ 转 TS ESM → 大屏工程的 `src/lib/chart-adapters.ts`（受信模板注入，非 LLM 产）。coder 生成的图表组件统一 import：

```ts
// LLM 产的图表组件 src/components/charts/SalesBar.vue
import { renderBar } from '@/lib/chart-adapters'
// 组件内：renderBar(rows, config) → option → echarts.setOption
```

LLM 只产声明（图表类型 + 字段映射），不写完整 echarts option。

### 8.2 受信工程模板里的图表资产
| 文件 | 来源 | 职责 |
|---|---|---|
| `src/lib/chart-adapters.ts` | 受信模板（迁自 demo） | 6 适配器 + migrateConfig + 校验 |
| `src/theme/dark-dashboard.ts` | 受信模板（迁自 designs/charts/themes） | 暗色主题，main.ts registerTheme |
| `src/data/data.json` | 系统（fetch 产物） | 真数据，适配器运行时读 |
| echarts | npm 依赖 | vite 打包进 bundle |

### 8.3 预览里的 echarts 加载（@vue/repl）
@vue/repl 的 iframe 用 srcdoc，无法解析本地相对路径；import-map 标准 → CDN 但违反"禁止外部资源"。

**方案**：本地 echarts ESM → Blob URL → import-map（详见 [05-client](05-client.md) §4.3）。
**退路**：blob 在 srcdoc 失效时，用 headHTML 注入 `<script>` 设 `window.echarts` 全局，coder prompt 切换为"用全局不用 import"。

### 8.4 @vue/repl 不兼容项的约束
coder.vue.system.md 禁止：SCSS（用纯 CSS）、`import.meta.glob`、`?raw` 后缀。图表组件用纯 `<style scoped>` + 标准 import。

---

## 九、可视化编辑器（Phase 2，demo 已验证未接入）

> 状态：demo 完整实现（`designs/charts-visual-edit/demo/editor.js` + `echarts-inspector.js`），未接入客户端。依赖 Vue 工程落地后接入。本节讲设计愿景，定位 Phase 2。

### 9.1 按类型分的编辑面板
每类图表一个面板，只暴露该类型有意义的字段。字段下拉框选项来自 `D[i].数据.schema`——**用户选字段而非手填**，零歧义：

```
点选图表 → 读 data-chart 类型 → 渲染对应面板

┌─ bar/line 面板 ──────────┐  ┌─ pie 面板 ──────────┐  ┌─ gauge 面板 ─────────┐
│ 类目字段: [name ▼]       │  │ 名称字段: [channel ▼]│  │ 数值字段: [health ▼] │
│ 数值系列: qps 颜色● 名称 │  │ 数值字段: [ratio ▼]  │  │ min[0] max[100]      │
│ □平滑（line 专属）       │  │ □环形                │  │ 阈值 60%红 80%黄     │
└──────────────────────────┘  └──────────────────────┘  └──────────────────────┘
```

### 9.2 拾取器（echarts-inspector）
iframe 内 Shadow-DOM 覆盖层，hover-to-select（echarts 地图吞 click，用 hover 400ms 触发）。选中后 postMessage 回父窗 `{type:'pick', region, chartType, config}`，父窗渲染对应面板。

### 9.3 改类型→重渲染
```
用户 hover 图表(400ms) → inspector postMessage(pick)
  → 父窗按类型渲染面板
用户选 pie + 应用
  → 父窗 migrate(bar→pie config)   ← 字段映射，数据不动
  → inspector updateChart(pie, newConfig)
  → 适配器 pie(rows, newConfig) → setOption（重画）
```

### 9.4 为什么是 Phase 2
依赖 Vue 工程适配器落地（编辑器 import 它）、客户端组件改造（新编辑面板 + inspector 集成）、产品定义编辑入口形态。demo 已验证可行，接入是工程工作。

### 9.5 编辑器的实时校验（规划）
编辑器接入后，改 config 时调 `validate(decl, D)` 预检，按 issues 在字段旁显红字（§6.5 链路 B）。这是编辑器落地时要补的能力（demo 未实现）。

---

## 十、与其他模块的集成

| 集成点 | 协作模块 | 如何集成 |
|---|---|---|
| Skill 注入 | 编排层 [01](01-orchestration.md) | coder.echarts.skill.md → {{echartsSkill}} 占位 → LLM system prompt |
| LLM 产声明 | 产物层 [02-output](02-output.md) | coder 节点产 data-chart 声明块（Vue 组件形式） |
| 适配器资产 | 产物层 | src/lib/chart-adapters.ts（受信模板） |
| 运行时渲染 | 客户端 [05-client](05-client.md) | @vue/repl 编译含适配器的组件 |
| echarts 加载 | 客户端 | blob URL import-map（§8.3） |
| 校验反馈 | 编排层 | （可选）check/repair 接 ChartValidator + formatForLlm |

---

## 十一、待决策

| 问题 | 现状 | 建议 |
|---|---|---|
| map config 怎么最 LLM 友好 | 需 coords，结构特殊 | 提供 center/nodes 模板，LLM 填节点名+coord |
| stat_card 纯 HTML 不走 echarts，面板怎么统一 | 返回 `{_html}` | 面板识别 _isHtml 分支处理 |
| 数据刷新 setMerge 还是 notMerge | notMerge 整体替换最稳 | 默认 notMerge |
| Skill 与 ADAPTER_SCHEMAS 双份维护 | 手维护两份字段清单 | 用 listCapabilities() 动态生成 Skill（§5.4） |
| formatForLlm 只输出 schema 不输出字段数组 | LLM 要从 schema JSON 推断 | 补 availableFields/validTypes 输出（§6.5） |

---

## 十二、状态总结

| 能力 | 状态 | 证据 |
|---|---|---|
| ECharts 选型 + 推翻 SVG 否决 | ✅ 预研验证 | designs/charts/DESIGN.md + demo 实测 |
| ChartAdapters（6 类型 + migrate） | ✅ 单测过 | chart-adapters.js 24/24 |
| ChartValidator（5 维度 + formatForLlm） | ✅ 单测过 | chart-validator.js 14/14 |
| ChartTool（6 API + generate 自校验） | ✅ 单测过 | chart-tool.js 24/24 |
| Skill 注入机制 | ✅ 已落地 | coder.echarts.skill.md + prompt() + {{echartsSkill}} |
| 错误返回（generate 链路） | ✅ 已落地 | chart-tool.js generate 自校验 |
| 错误返回（编辑器红字链路） | 🔲 规划中 | demo editor.js 未接 validate |
| Vue 工程适配器 | 🔲 规划中 | src/lib/chart-adapters.ts 待迁入 |
| @vue/repl echarts 加载 | 🔲 规划中 | blob URL import-map（05-client §4.3） |
| 可视化编辑器 | 🔲 Phase 2 | demo 已验证，未接入 |
| Skill 动态生成（消除双份维护） | 🔲 改进点 | listCapabilities → Skill 生成器 |
