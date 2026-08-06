# 大屏图表方案:从手写 SVG 到 ECharts

> 状态:**验证包已完成,尚未接入生成流程**
> 日期:2026-08-06
> 关联:`designs/charts/`(本目录即为验证包)

## 一、背景:大屏图表现在是怎么画的

最终给用户看的大屏 HTML,完全由 LLM(coder 角色)在运行时一次性生成;图表是 LLM **手写内联 SVG**
+ 少量原生 JS(`createElementNS` 拼 `<rect>`/`<path>`/`<text>`)画出来的,**没有用任何图表库**。

铁证:
- `server/prompts/coder.system.md:5` 明文硬约束"所有图表用内联 SVG / CSS / JavaScript 手写实现…禁止引用任何外部网络资源"
- grep 整个 `server/` 关键词 `echarts` / `chart.js` / `d3` / `getContext` / `<canvas` —— **零命中**
- 实测真实产物 `data/previews/.../index.html`:7 个 `<svg>`,0 个图表库

> 注:早期设计文档 `AI_DASHBOARD_SYSTEM_DESIGN.md` 写的是用 ECharts + Vue,但**实际实现推翻了这条**,改成纯手写 SVG。
> `docs/visual-element-editing-design.md:273-275` 还记录了"为何放弃 ECharts 改手写 SVG"的决策。

## 二、手写 SVG 的痛点(项目文档已记录)

`docs/visual-element-editing-design.md` 列得很清楚:

1. **LLM 每次重新手画 SVG,容易画歪/坐标算错**(`:291`)
2. **图表配置不存在为可编辑对象** —— 产物是 HTML 字符串,"325 这个数属于哪个字段"的信息在生成时就丢了(`:31-32`)
3. **数据变了无法精确刷新** —— 不知道改哪个 rect(`:265-266`)
4. **改图表类型有语义鸿沟** —— 柱→饼不是改个 type,数据结构要重整(`:338-353`)
5. **数据绑定机制 LLM 不稳定遵守** —— 加载器时有时无

## 三、方案对比

围绕"大屏场景"(离线自包含 HTML、暗色科技风美术、LLM 生成)做的对比:

| | A. 维持手写 SVG | B. 自研渲染器(S2) | **C. ECharts** ⭐ | D. Chart.js 等 |
|---|---|---|---|---|
| LLM 的活儿 | 手算 SVG 坐标 | 输出私有 config | **输出 echarts option** | 输出各库 API |
| 训练覆盖 | — | 需教 schema | **极厚** | 中 |
| 渲染器维护 | — | 每类型自己写 | **零维护** | 零 |
| 标准交互(tooltip/图例/缩放) | ❌ | ❌ 自己造 | **✅ 开箱即用** | ✅ |
| 美术感(飞线/呼吸/辉光) | ✅ LLM 能画 | ✅ 复用模板 | **✅ effectScatter/lines/graphic 原生支持** | ❌ |
| 离线自包含 | ✅ | ✅ | ✅(资产内联/同目录) | ✅(同左) |
| 产物体积 | 最小 | 小 | +~1MB/大屏 | +~60KB |
| 项目文档原结论 | 现状 | 曾推荐 | **曾否决** | 未评估 |

### 关键:推翻项目文档对 ECharts 的否决

`docs/visual-element-editing-design.md:275` 否决 ECharts 的理由是:
> "ECharts 能画图表但画不出这种美术感——飞线/呼吸/指标卡这些非标准元素它根本管不了,最终大屏一半 ECharts 一半手写,风格割裂。"

**这条理由站不住脚**,本验证包用 demo 实测推翻了它:
- 飞线流动 → `series.type:'lines'` + `effect:{ trailLength }`
- 呼吸涟漪点 → `series.type:'effectScatter'` + `rippleEffect`
- 辉光描边 → `itemStyle.shadowBlur/shadowColor`
- 渐变填充 → `itemStyle.color` 的 `colorStops`
- 统一风格 → `registerTheme('dark-dashboard', ...)` 一次定义全局套用

demo 用浏览器实测:5 个 echarts 实例全部挂载成功,地图分层渲染出 4 个 canvas(geo/飞线/呼吸点/中心点),
**没有任何"一半 ECharts 一半手写"的割裂**。详见 `demo/index.html`。

## 四、为什么是 ECharts 而不是别的

抛开项目历史包袱,**纯粹的"LLM 怎么生成图表最优雅"答案是 ECharts**:
让 LLM 输出配置(option JSON)而不是画 SVG。echarts option 是 LLM 训练数据覆盖最厚、最不容易画歪的形态。
新增图表类型(散点/雷达/桑基/关系图)免费,交互白送。

排序:**ECharts > Vega-Lite(更声明式但中文训练覆盖弱) > 自研渲染器 > 维持手写 SVG**。

## 五、验证包结构(本目录)

```
designs/charts/
├── echarts.min.js              # 核心 5.5.1(Apache-2.0,~1MB)
├── echarts-gl.min.js           # 3D 扩展(MIT,按需)
├── maps/
│   ├── china.js / world.js     # 地图 GeoJSON(Apache-2.0)
│   └── province/*.js           # 5 省抽样(可补全 34 省)
├── themes/
│   └── dark-dashboard.js       # 暗色主题(自写,对齐项目色彩令牌)
├── demo/                       # 验证范例
│   ├── index.html              # 完整大屏:柱/折/饼/仪表/地图飞线/呼吸点/告警表
│   ├── data.json               # 模拟项目的 D 数组
│   └── _serve.mjs              # 本地静态服务
├── SKILL.md                    # 给 coder LLM 的使用指令
├── README.md                   # 包说明
├── LICENSE                     # 许可证汇总
└── DESIGN.md                   # 本文件
```

体积 **2.2MB**。

### 为什么放在 designs/charts/

- `designs/` 表明这是**设计方案 + 验证产物**,区别于已上线的 `server/src`、`client/src`
- 验证通过后,运行时资产(`echarts.min.js` / `dark-dashboard.js` / 地图)在接入时会复制进大屏版本目录,本目录作为**源资产**保留
- 与项目现有 `docs/*-design.md` 的设计文档惯例呼应,但把"文档 + 可运行验证包"集中在一处

## 六、验证结果

demo 已用浏览器实测通过:
- ✅ 5 个 echarts 实例全部挂载(`_echarts_instance_` 属性 + canvas 输出)
- ✅ 地图分层渲染 4 个 canvas
- ✅ 飞线/呼吸点/辉光/渐变全部生效
- ✅ 暗色主题与项目色彩令牌一致
- ✅ 布局对齐(三栏顶/底基线统一,间距均匀)—— 经 vision 工具视觉确认
- ✅ 完全离线(相对路径引用同目录资产,无任何外部网络请求)

运行方式:
```bash
cd designs/charts/demo && node _serve.mjs   # http://localhost:8848/demo/
```

## 七、接入方案(下一步,尚未实施)

验证通过后,接入项目的三步:

### 7.1 运行时资产复制
大屏生成时,把 `echarts.min.js` + `themes/dark-dashboard.js`(需要地图时再加 `maps/china.js`)
复制进版本目录 `previews/<dashId>/<verId>/`,与大屏 index.html 同级。
- Store 层新增 `writeVendorAsset(dashId, verId, fileName, content)`,紧挨 `writeDataFile`(`store.ts:265`)
- 调用点:`adapter.ts:754`(handleCommit)、`orchestrator.ts:2861`(commitVersion)
- repair 不用单独处理(修复后仍走 handleCommit)
- 删除大屏不用改(`removeDashboardFiles` 删整棵子树自动带走)

### 7.2 SKILL.md 注入 coder prompt
- 新建 `server/prompts/coder.echarts.skill.md`(内容取自本目录 SKILL.md 的精简指令版)
- `server/prompts/coder.system.md` 末尾追加 `{{echartsSkill}}` 占位符
- 三处 system prompt 拼装点(`orchestrator.ts:1328`、`coder.ts:146/154/168`)的 vars 加 `echartsSkill`
- prompt 每次现读不缓存,改 SKILL 立即生效

### 7.3 发布/导出单文件内联
`shared-utils.ts` 的 `inlineDataIntoHtml`:同目录读 echarts.min.js,把 `<script src="./echarts.min.js">`
内联成 `<script>...</script>`。因为资产已在版本目录,同目录读取零成本,天然离线自包含。

## 八、决策记录

- **2026-08-06**:推翻 `visual-element-editing-design.md` 对 ECharts(S3)的否决,理由(画不出飞线/呼吸)经 demo 实测不成立
- 选 ECharts 而非自研渲染器(S2):LLM 训练覆盖厚、零渲染器维护、交互开箱即用
- 选"每个大屏复制一份 echarts.min.js"而非"全局 /vendor 共享":换更简单的离线模型(本地预览 + 导出单文件都天然自包含),代价是每版本 +1MB,可接受
- 资产源:echarts 5.5.1(Apache-2.0)、echarts-gl 2.0.9(MIT)、地图取自 echarts 4.9.0 官方包(5.x 移除了内置 map,4.9.0 与 5.x registerMap API 兼容)
