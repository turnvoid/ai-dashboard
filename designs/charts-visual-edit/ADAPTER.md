# 图表适配器架构：数据与渲染分离

> 状态：设计稿，待评审
> 日期：2026-08-06（2026-08-07 更新：补 ChartTool + 校验工具 + Mermaid 图）
> 关联：`designs/charts/SKILL.md`（LLM 用 echarts 的指令）、`docs/visual-element-editing-design.md`
> 核心立场：**适配器是 LLM 驱动大屏流程的一等公民，贯穿"LLM 生成 → 产物 HTML → 可视化编辑"全链路。**
>
> 目录：
> 1. 为什么需要适配器（痛点）
> 2. 核心设计：三层分离 + [Mermaid 架构图](#架构总览mermaid)
> 3. LLM 驱动流程里的适配器位置
> 4. 适配器注册表
> 5. 编辑面板按类型分
> 6. 与既有方案的关系
> 7. 落地步骤
> 8. 待决策
> 9. 校验工具（解决数据结构不固定）
> 10. **图表生成能力工具 ChartTool（统一入口）** ⭐

---

## 架构总览（Mermaid）

### 类图：模块依赖与职责

```mermaid
classDiagram
    direction TB
    class ChartTool {
        <<能力工具统一入口>>
        +listCapabilities() Capability[]
        +recommendFields(dataItem) Rec
        +validate(decl, D) Result
        +generate(decl, D, opts) Result
        +migrate(config, from, to) config
        +renderDeclarations(rootEl, D) Result[]
    }
    class ChartValidator {
        <<校验器·纯函数>>
        +validate(html, D) Issue[]
        +formatForLlm(issues) string
        +ADAPTER_SCHEMAS object
    }
    class ChartAdapters {
        <<适配器注册表·纯函数>>
        +adapters object
        +migrateConfig(config, from, to) config
    }
    class EchartsInspector {
        <<渲染器+拾取器 iframe内>>
        +renderAll(D)
        +refreshAll()
    }
    class Editor {
        <<编辑器 父窗>>
        +renderChartEditor(type,config,src)
        +applyUpdate(newType,newConfig)
    }
    class Echarts { <<外部库>> }
    ChartTool --> ChartValidator : validate()
    ChartTool --> ChartAdapters : generate() 调适配器
    ChartTool --> Echarts : generate() 渲染
    EchartsInspector --> ChartAdapters : 扫描声明→适配器
    EchartsInspector --> Echarts : setOption
    Editor --> ChartTool : migrate() 类型转换
    Editor --> EchartsInspector : postMessage
    EchartsInspector --> Editor : pick 事件回传
```

### 数据流图：一次图表生成的完整链路

```mermaid
flowchart LR
    subgraph 数据层
        D["data.json D数组<br/>(结构不固定)"]
        DI["数据项<br/>schema+rows+meta"]
        D --> DI
    end
    subgraph LLM["LLM 决策层(智能)"]
        LR["读 schema 理解字段"]
        LF["填 config 字段映射"]
    end
    subgraph V["校验 ChartValidator"]
        V1["类型已知? 数据源可定位?<br/>必填齐全? 字段存在? 类型匹配?"]
        VE["返回错误+正确schema"]
    end
    subgraph ADP["适配器层"]
        A["按 config 字段名<br/>从 rows 取值→option"]
    end
    subgraph R["渲染层"]
        EC["echarts.setOption"]
    end
    DI -. schema .-> LR --> LF --> V1
    V1 -- 合法 --> A --> EC
    V1 -. 不合法 .-> VE -. 给LLM修复 .-> LF
    DI -- rows --> A
    D -. 数据变重算 .-> A
```

### 时序图：选取→改类型→重渲染

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant E as Editor(父窗)
    participant I as Inspector(iframe)
    participant A as ChartAdapters
    participant EC as echarts
    I->>I: 扫描[data-chart]声明
    I->>A: adapter(rows,config)
    A-->>I: option
    I->>EC: setOption
    U->>I: hover 图表(400ms)
    I->>E: postMessage(pick)
    E->>E: 按类型渲染面板
    U->>E: 选 pie + 应用
    E->>A: migrate(bar→pie config)
    E->>I: updateChart(pie,newConfig)
    E->>E: justApplied=true(防pick覆盖)
    I->>A: pie(rows,newConfig)
    A-->>I: option
    I->>EC: setOption(重画)
    EC-->>U: 折线变饼图
```

### 状态图：图表声明生命周期

```mermaid
stateDiagram-v2
    [*] --> 待渲染: LLM产出HTML声明
    待渲染 --> 校验中: ChartTool.generate()
    校验中 --> 非法: validate失败
    校验中 --> 适配中: validate通过
    非法 --> 待修复: 返回错误+schema
    待修复 --> 待渲染: LLM修正/编辑器重选
    适配中 --> 渲染中: adapter→option
    渲染中 --> 已渲染: setOption
    已渲染 --> 编辑中: hover选中
    编辑中 --> 渲染中: 改config/类型重算
    已渲染 --> 渲染中: 数据变重算
```

---

## 一、为什么要适配器（当前设计的三个痛点）

当前 demo（designs/charts-visual-edit）把 echarts option 当成一坨处理，有三个问题：

### 痛点 1：LLM 必须生成完整 echarts option（易错）

当前：LLM 要写出几百字的 option JSON（xAxis/yAxis/series/itemStyle/tooltip...）。
问题：option 字段太多，LLM 生成不稳定；数据写死在 option.data 里，违背"数据从 D 数组运行时读"的纪律。

### 痛点 2：改图表类型时数据结构不匹配（"折线→饼图没生效"的根因）

当前：editor.js 试图用通用面板编辑所有图表，改 type 时用 `adaptTypeChange` 临时转换数据结构。
问题：pie 的 `[{name,value}]` 和 bar 的 `xAxis+数值数组` 结构不同，通用面板无法正确转换，导致 setOption 画空图。**根因是数据格式耦合在图表类型里**。

### 痛点 3：编辑面板强行统一所有图表

当前：bar/pie/gauge/line/map 用同一个面板（type 下拉 + series 列表 + JSON 文本框）。
问题：每种图表可编辑的字段不同（gauge 有 min/max 阈值、pie 有 radius 环形、map 有飞线坐标）。通用面板要么字段缺失要么错配。

---

## 二、核心设计：三层分离

```
┌─ data.json (D 数组，业务数据) ─────────────────────────┐
│  [{source,用途,数据:{schema,rows,meta}}]                │
└────────────────────────┬────────────────────────────────┘
                         │ 运行时读取（数据变 → 自动刷新）
┌────────────────────────▼────────────────────────────────┐
│  适配器层（ChartAdapters，预置，按图表类型）              │
│   bar/line/pie/gauge/map/stat_card 各一个适配器函数       │
│   输入: D[i].数据.rows + config(字段映射+样式)            │
│   输出: echarts option                                    │
└────────────────────────┬────────────────────────────────┘
                         │ 纯 option
┌────────────────────────▼────────────────────────────────┐
│  渲染器（echarts.init + setOption，固定代码）             │
└──────────────────────────────────────────────────────────┘
```

**三层职责清晰**：
- **数据层**：D 数组，业务数据的唯一来源，运行时 fetch
- **适配器层**：把数据 + 配置翻译成 echarts option（数据 → 图表专用结构的转换在这里）
- **渲染层**：echarts 原生，只负责画

---

## 三、LLM 驱动流程里的适配器位置（关键）

适配器不是前端的 hack，是 LLM 生成流程的核心抽象。

### 3.1 LLM (coder) 要生成什么

LLM 不再生成完整 echarts option，而是生成**图表声明**（约 10 行 JSON）：

```html
<div class="panel" data-region="chart-bar"
     data-chart="bar"
     data-source="各业务线QPS对比"
     data-config='{
       "categoryField": "name",
       "valueFields": ["qps"],
       "seriesNames": ["QPS"],
       "colors": ["#37e0ff"],
       "unit": ""
     }'>
  <div class="panel-title">各业务线 QPS 对比</div>
  <div class="chart"></div>
</div>
```

四个属性：
- `data-region`：语义名（可视化编辑的锚点）
- `data-chart`：图表类型（决定用哪个适配器 + 哪个编辑面板）
- `data-source`：D 数组里的数据定位（按 `用途` 关键词匹配，或 `D[2]` 索引）
- `data-config`：字段映射 + 样式配置（声明式 JSON，LLM 易稳定生成）

### 3.2 SKILL.md 怎么改（给 LLM 的指令）

当前 SKILL.md 让 LLM 写完整 echarts option。改为：让 LLM 写图表声明，渲染交给适配器。

```
## 图表写法（新）

每个图表写一个声明块，不要写 echarts option：

  <div data-chart="bar" data-source="用途关键词" data-config='{...}'>
    <div class="chart"></div>
  </div>

data-chart 可选值：bar / line / pie / gauge / map / stat_card
data-config 各类型的字段见下表（LLM 只需填字段名，不写渲染代码）

### bar（柱状图）config
{ "categoryField": "类目字段名", "valueFields": ["数值字段"], "seriesNames": ["系列名"], "colors": ["#hex"] }

### line（折线图）config
{ "categoryField": "x轴字段", "valueFields": ["字段1","字段2"], "seriesNames": ["名1","名2"], "smooth": true }

### pie（饼图）config
{ "nameField": "名称字段", "valueField": "数值字段", "donut": true }

### gauge（仪表盘）config
{ "valueField": "数值字段", "min": 0, "max": 100, "thresholds": [[0.6,"#ff4d5e"],[0.8,"#ffb84d"],[1,"#2ee6a8"]] }

### map（地图）config
{ "centerCoord": [105,36], "nodes": [{"name":"北京","coord":[116,40],"valueField":"qps"}] }
```

**LLM 的任务从"写几百字 option"简化为"选类型 + 填字段映射"**——更稳定、更易校验。

### 3.3 渲染器怎么工作（chart-renderer 改造）

```js
// 扫描所有图表声明
document.querySelectorAll('[data-chart]').forEach(container => {
  const chartType = container.dataset.chart       // 'bar'
  const sourceKey = container.dataset.source       // '各业务线QPS对比'
  const config = JSON.parse(container.dataset.config || '{}')

  // 从 D 数组取数据
  const dataItem = D.find(x => x.用途.includes(sourceKey))
  const rows = dataItem?.数据?.rows || []

  // 调适配器
  const adapter = ChartAdapters[chartType]
  const option = adapter(rows, config, dataItem?.数据)

  // echarts 渲染
  const dom = container.querySelector('.chart')
  const chart = echarts.init(dom, 'dark-dashboard')
  chart.setOption(option)
})
```

### 3.4 数据动态刷新

```
data.json 变化 → 重新 fetch D → 对每个图表声明重算（适配器(rows, config) → setOption）
```

数据始终在 D，适配器运行时读，**LLM 永不写死数据**。这天然满足 SKILL.md 的"数据纪律"。

---

## 四、适配器注册表（按图表类型预置，用户已定）

每个适配器是纯函数：`(rows, config, dataMeta) => echartsOption`。

```js
const ChartAdapters = {
  /** 柱状图：类目字段 + 多数值系列 */
  bar(rows, config, meta) {
    const cats = rows.map(r => r[config.categoryField])
    const series = (config.valueFields || []).map((field, i) => ({
      name: config.seriesNames?.[i] || field,
      type: 'bar',
      data: rows.map(r => r[field]),
      itemStyle: { color: config.colors?.[i] || PALETTE[i] }
    }))
    return {
      xAxis: { type: 'category', data: cats },
      yAxis: { type: 'value' },
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      series
    }
  },

  /** 折线图：类目字段 + 多数值系列（可平滑/面积） */
  line(rows, config, meta) {
    const cats = rows.map(r => r[config.categoryField])
    const series = (config.valueFields || []).map((field, i) => ({
      name: config.seriesNames?.[i] || field,
      type: 'line',
      smooth: config.smooth !== false,
      data: rows.map(r => r[field]),
      itemStyle: { color: config.colors?.[i] || PALETTE[i] }
    }))
    return { xAxis: { type: 'category', data: cats, boundaryGap: false }, yAxis: { type: 'value' }, tooltip: { trigger: 'axis' }, series }
  },

  /** 饼图：名称字段 + 数值字段 */
  pie(rows, config, meta) {
    return {
      tooltip: { trigger: 'item' },
      legend: { bottom: 0, textStyle: { color: '#8fb4e4' } },
      series: [{
        type: 'pie',
        radius: config.donut ? ['42%', '68%'] : '68%',
        center: ['50%', '45%'],
        data: rows.map(r => ({ name: r[config.nameField], value: r[config.valueField] })),
        itemStyle: { borderColor: '#04102e', borderWidth: 2 },
        label: { color: '#cfe3ff' }
      }]
    }
  },

  /** 仪表盘：单值 + 分段着色 */
  gauge(rows, config, meta) {
    const v = rows[0]?.[config.valueField] || 0
    return {
      series: [{
        type: 'gauge', min: config.min ?? 0, max: config.max ?? 100,
        axisLine: { lineStyle: { width: 6, color: config.thresholds || [[0.6,'#ff4d5e'],[0.8,'#ffb84d'],[1,'#2ee6a8']] } },
        progress: { show: true, width: 6 },
        detail: { formatter: '{value}', fontSize: 18, color: '#cfe3ff', offsetCenter: [0, '32%'] },
        data: [{ value: v, name: config.name || meta?.schema?.[config.valueField] || '' }]
      }]
    }
  },

  /** 统计卡：纯 HTML，不返回 echarts option */
  stat_card(rows, config, meta) {
    return { _html: `<div class="num">${rows[0]?.[config.valueField]}</div><div>${config.label||''}</div>` }
  },

  /** 地图：飞线 + 呼吸点（需要 maps/china.js） */
  map(rows, config, meta) {
    // 见 SKILL.md 4.6 配方，适配器封装
    return { geo: {...}, series: [{ type:'lines', ...}, {type:'effectScatter', ...}] }
  }
}
```

### 4.1 关键：类型转换不再需要 adaptTypeChange

因为数据来源是统一的 rows，**不同适配器读同一份 rows，只是字段映射方式不同**。改图表类型 = 换适配器 + 调 config 字段映射：

```js
// bar → pie 不再需要数据结构转换
// bar config: { categoryField:'name', valueFields:['qps'] }
// pie config: { nameField:'name', valueField:'qps' }  ← 同样的 rows，不同字段映射
```

编辑器改类型时，自动在 config 间映射字段（categoryField→nameField, valueFields[0]→valueField），**数据本身不动**。

---

## 五、编辑面板按图表类型分（用户已定）

每类图表一个面板组件，只暴露该类型有意义的字段：

```
点选图表 → 读 data-chart 类型 → 渲染对应面板

┌─ bar/line 面板 ──────────────┐
│ 类目字段: [name ▼]            │
│ 数值系列:                     │
│  ├ qps  颜色 ●  名称 QPS      │
│  └ + 添加系列                 │
│ □ 平滑（line 专属）           │
└───────────────────────────────┘

┌─ pie 面板 ───────────────────┐
│ 名称字段: [channel ▼]         │
│ 数值字段: [ratio ▼]           │
│ □ 环形                        │
└───────────────────────────────┘

┌─ gauge 面板 ─────────────────┐
│ 数值字段: [health ▼]          │
│ min [0]  max [100]            │
│ 阈值: 60%红 80%黄 100%绿      │
└───────────────────────────────┘
```

字段下拉框的选项来自 `D[i].数据.schema`（数据源的字段清单），**用户选字段而非手填**，零歧义。

---

## 六、与既有方案的关系

| 既有资产 | 在新架构里的角色 |
|---|---|
| `designs/charts/echarts.min.js` | 保留，渲染层 |
| `themes/dark-dashboard.js` | 保留，适配器产出的 option 套用此主题 |
| `designs/charts/SKILL.md` | **改写**：从"写完整 option"改为"写图表声明 + config" |
| `designs/charts/DESIGN.md` 接入方案 7.2 | **调整**：SKILL.md 注入内容改为图表声明指令 |
| `docs/visual-element-editing-design.md` 的 transform pipeline | **废弃**：适配器替代了它（适配器就是图表专用的 transform） |

---

## 七、落地步骤与产物清单

### 已完成（demo 验证包 `designs/charts-visual-edit/demo/`）

| 产物 | 状态 | 说明 |
|---|---|---|
| `chart-adapters.js` | ✅ | 6 适配器 + migrateConfig（底层） |
| `chart-validator.js` | ✅ | 校验器 5 维度 + formatForLlm（底层，14/14 单测） |
| `chart-tool.js` ⭐ | ✅ | 能力工具统一入口 6 API（24/24 单测） |
| `echarts-inspector.js` | ✅ | 渲染器 + 拾取器 + 动态刷新 |
| `editor.js` / `editor.html` / `editor.css` | ✅ | 编辑面板（按类型分） |
| `index.html` | ✅ | 声明式 demo 大屏（LLM 产物形态范例） |
| `validator-demo.html` | ✅ | 校验工具交互演示 |
| `chart-tool-demo.html` | ✅ | ChartTool 能力演示 |

### 待做（接入主项目）

| 步骤 | 内容 | 风险 |
|---|---|---|
| A | 资产层：echarts.min.js + dark-dashboard.js 复制进大屏版本目录 | 低 |
| B | 能力层：chart-tool.js / adapters / validator 注入大屏 HTML | 低 |
| C | 改写 `SKILL.md`：LLM 指令从"写 option"改为"写声明" | 中（需验证 LLM 生成稳定性） |
| D | 真实 LLM 流程接入（coder prompt 注入新 SKILL） | 中高 |
| E | 独立图表生成任务（编排 ChartTool.generate） | 中 |

步骤 A-B 是资产搬运（低风险），C-E 是 LLM 接入（核心价值，需验证 LLM 能稳定生成声明式 config）。

---

## 八、待决策

- 适配器里 map（地图飞线）的数据结构较特殊（需要 coords），config 怎么设计最 LLM 友好？
- stat_card 是纯 HTML 不走 echarts，编辑面板怎么统一？
- 数据刷新时 echarts 的 setOption 是否用 notMerge（整体替换）还是 merge？

---

## 九、校验工具：给 LLM 的数据适配校验 ⭐

> 触发：LLM 生成图表声明时可能填错字段（看错 schema、捏造字段名、类型不对），运行时才暴露成空图。
> 解决：提供校验工具，生成后立即校验，失败返回错误 + 正确 schema 给 LLM 修复。
> 文件：`designs/charts-visual-edit/demo/chart-validator.js`（纯函数，14/14 单测通过）

### 9.1 核心矛盾：数据结构不固定

D 数组每个数据块的 `数据.rows` 结构各不相同（`{day,cpu}` / `{name,qps}` / `{channel,ratio}`）。适配器按 config 字段名取值，不假设结构——**但 LLM 可能填错字段名**（把 `qps` 写成 `throughput`，或把数值字段 `name` 当数值用）。

不校验的后果：适配器取到 undefined → 画空图 → 用户/LLM 都不知道为什么。校验工具在生成后立即查出，带正确 schema 反馈。

### 9.2 校验时机：内建在 generate，不依赖 check ⭐

> **关键决策（2026-08-07 调整）**：校验不挂 check 节点。图表生成会是独立任务，校验应内建在能力工具里——任何调用方都不可能拿到"看似成功实则字段错"的空图。

校验是 ChartTool 的内部行为，三个调用场景都自带校验：

| 场景 | 校验发生位置 | 失败反馈 |
|---|---|---|
| **图表生成任务** | `ChartTool.generate()` 内部先 validate | 返回 `{ok:false, issues}`，不渲染 |
| **编辑器改 config** | `ChartTool.validate()` 预检 | 编辑面板字段旁红字提示 |
| **inspector 渲染** | `generate()` 调用链内建 | 不合法则该图表位置显示错误占位 |

**check/repair 节点是可选增强**（未来接入），不是校验的依赖。即使不走 check，generate 本身已保证不会画错图。

### 9.3 API

```js
ChartValidator.validate(html, D) → ChartValidationIssue[]
ChartValidator.formatForLlm(issues) → string  // 给 LLM 的修复提示文本
```

`ChartValidationIssue`：
```ts
{
  title: string         // 问题摘要
  detail: string        // 详细说明
  region: string        // 哪个图表
  field: string         // 哪个字段
  expected: {           // ★ 正确 schema（给 LLM 修复用）
    availableFields?: string[]
    schema?: object     // 数据源的完整 schema
    validSources?: string[]
    validTypes?: string[]
    sampleValue?: any   // 类型校验时的样本值
  }
}
```

### 9.4 五个校验维度

1. **data-chart 已知性**：是否在 ADAPTER_SCHEMAS 里（bar/line/pie/gauge/stat_card/map）。失败返回合法类型清单。
2. **data-source 可定位**：能否在 D 数组找到（按"用途"关键词或 source 字段）。失败返回可用数据源。
3. **必填字段齐全**：每种适配器的 required 字段（bar 的 categoryField+valueFields，pie 的 nameField+valueField）。失败返回该字段说明 + 可选字段。
4. **字段名存在**：config 里的字段名是否在数据源 schema 真实存在。失败返回 availableFields + schema。
5. **字段类型匹配**：数值字段抽样检查 rows 里的值是否为数值（防止把字符串字段当数值用）。失败返回样本值。

### 9.5 内建校验示例（generate 的核心保障）

```js
// ChartTool.generate() 内部
function generate(decl, D, opts) {
  // 1. 自校验（内建，不依赖外部 check）
  const check = Tool.validate(decl, D)
  if (!check.ok) {
    return { ok: false, issues: check.issues, error: '校验未通过，未渲染' }  // 不画错图
  }
  // 2. 定位数据 + 调适配器 + 渲染
  const option = adapters[decl.type](rows, decl.config, meta)
  echarts.setOption(option, true)
  return { ok: true, option }
}
```

### 9.6 未来接入 check/repair（可选增强）

check.ts 可把 chart-validator 作为校验维度之一（与 validateHtml + vision 并列）；repair 拿 `formatForLlm(issues)` 喂给 LLM 精准修 config。**但这不是必须的**——generate 已保证不画错图，check 只是额外的流程层兜底。

### 9.7 单测结果（14/14 通过）

```
✓ 正确样例无 issue
✓ 检出未知类型 + 返回合法类型清单
✓ 检出数据源缺失 + 返回可用数据源
✓ 检出不存在的字段 + 返回可用字段清单 + schema 说明
✓ 检出缺 valueField + 提示饼图需要数值字段
✓ 检出数值类型不符 + 提示样本值类型
✓ formatForLlm 含字段名 + 正确 schema
```

运行：`node designs/charts-visual-edit/demo/validator-test.js`

---

## 十、图表生成能力工具 ChartTool ⭐

> 文件：`designs/charts-visual-edit/demo/chart-tool.js`
> 这一层把散落的适配器/校验/渲染收拢成**一个被调用的能力模块**——未来"独立的图表生成任务"只管编排，调 `ChartTool.generate()` 即可。

### 10.1 工具是被调用的，不主动决策

工具提供**能力**（capabilities），不做**智能**（理解意图/决定画什么图——那是 LLM 的职责）。

- LLM 决定画什么图、用哪些字段（智能）
- 工具把"LLM 的决定"变成"合法可渲染图表"（能力：校验 + 适配 + 渲染）

### 10.2 六个 API

| API | 作用 | 谁调用 |
|---|---|---|
| `listCapabilities()` | 查询可用图表 + 各自 config schema | LLM（决策前看能力清单） |
| `recommendFields(dataItem)` | 看 schema 推荐字段角色（数值/类目）+ 建议图型 | LLM（辅助参考，不强制） |
| `validate(decl, D)` | 校验声明合法性（不渲染） | LLM 预检 / 编辑器实时校验 |
| `generate(decl, D, opts)` | **核心**：提交声明 → 自校验 → 适配器 → 返回 option/html | 图表生成任务 / 编辑器 |
| `migrate(config, from, to)` | 类型转换调字段映射（数据不动） | 编辑器改类型 |
| `renderDeclarations(rootEl, D)` | 批量渲染容器内所有声明 | inspector 初始化 |

### 10.3 generate 的核心：自带校验，不画错图

```js
generate(decl, D, opts)
  → validate(decl, D)                              // 自校验
  → 不合法：return { ok:false, issues }             // 不渲染，返回错误 + 正确 schema
  → 合法：adapters[type](rows, config) → option    // 调适配器
  → return { ok:true, option }                      // 返回结果
```

无论谁调用（LLM / 图表生成任务 / 编辑器），都不可能拿到"看起来生成成功但实际字段错"的空图。校验内建在生成里，不依赖外部 check 节点。

### 10.4 能力验证（24/24 通过）

```
✓ listCapabilities：6 种图表 + 各自 schema 字段
✓ recommendFields：数值/类目识别 + 图表类型建议（遵循 meta.default_chart）
✓ validate：合法通过、非法检出、返回 issue
✓ generate：bar/line/pie/stat_card 全产出正确 option/html；非法不渲染
✓ migrate：bar→pie 字段映射（数据不动）
```

运行：`node designs/charts-visual-edit/demo/chart-tool-test.js`

### 10.5 与未来"图表生成任务"的边界

- **工具层（ChartTool）**：给数据 + 声明 → 出合法图表。自包含，无流程依赖。
- **任务层（未来）**：编排——何时调 generate、拿什么数据、结果怎么放进大屏 HTML。任务层专注编排，不碰适配器/校验细节。

工具已为任务层准备好：`ChartTool.generate()` 自包含（校验+适配+渲染），任务层一行调用即可。
