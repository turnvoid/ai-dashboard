---
name: echarts-dashboard
description: 用 ECharts 画数据大屏图表的配方库。内含离线 echarts.min.js、暗色科技风主题 dark-dashboard、中国/世界地图、以及柱/折/饼/仪表/飞线/呼吸点的标准 option 写法。当需要生成 1920×1080 暗色科技风数据可视化大屏、且图表要有飞线/呼吸/辉光等大屏感效果时使用。
---

# ECharts 数据大屏图表 Skill

本 Skill 指导你（coder）用 **ECharts** 替代手写 SVG 来画大屏图表。
核心转变：**你不再手算 `<path d="...">` 坐标、不再手拼 `<rect>/<text>`，
而是输出 ECharts 的 `option` 配置对象**，渲染交给 echarts。

## 0. 为什么用 ECharts（而不是手写 SVG）

| 手写 SVG（旧） | ECharts（新） |
|---|---|
| LLM 每次重算坐标，易画歪 | option 是声明式数据，画得准、画得一致 |
| tooltip / 图例 / 缩放要自己造 | 全部开箱即用 |
| 加图表类型要写新渲染代码 | 换个 `type` 即可（bar/line/pie/gauge/...） |
| 改类型/颜色只能整图重生成 | 改 option 字段即可 |

## 1. 资产清单（全部离线，已内置）

本 Skill 附带以下文件，**大屏 HTML 通过相对路径引用，禁止用 CDN**：

| 文件 | 用途 | 是否必须 |
|---|---|---|
| `echarts.min.js` | ECharts 核心 5.5 | **必须**，每个大屏都要引 |
| `themes/dark-dashboard.js` | 暗色科技风主题（已对齐项目色彩令牌） | **必须**，所有图表统一风格 |
| `maps/china.js` | 中国地图 GeoJSON | 画地图时引 |
| `maps/world.js` | 世界地图 GeoJSON | 画世界地图时引 |
| `maps/province/<省>.js` | 各省地图 | 画单省地图时引 |
| `echarts-gl.min.js` | 3D 图表 | 仅画 3D 柱/散点/地球时引 |

> **离线原则**：这些文件会和你的 index.html 放在同一目录，用 `./echarts.min.js` 引用。
> 绝不写 `https://cdn...`。

## 2. 标准大屏骨架（照抄）

```html
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <title>大屏标题</title>
  <style>
    * { margin:0; padding:0; box-sizing:border-box; }
    .viewport { width:100%; position:relative; overflow:hidden; }
    .stage {
      position:absolute; left:0; top:0; width:1920px; height:1080px; transform-origin:0 0;
      background: radial-gradient(1200px 600px at 30% 20%, rgba(43,139,255,.12), transparent),
                  linear-gradient(180deg, #04102e 0%, #02071a 100%);
      color:#cfe3ff; font-family:"PingFang SC","Microsoft YaHei",sans-serif;
    }
    /* 四角括号面板 */
    .panel { position:absolute; border:1px solid rgba(58,120,230,.35);
             background:linear-gradient(180deg, rgba(43,139,255,.10), rgba(4,16,46,.45));
             padding:14px 16px 10px; }
    .panel::before,.panel::after,.panel>.bl,.panel>.br{
      content:""; position:absolute; width:10px; height:10px; border:0 solid #3fb4ff; }
    .panel::before{ top:-1px;left:-1px;border-top-width:2px;border-left-width:2px }
    .panel::after{ top:-1px;right:-1px;border-top-width:2px;border-right-width:2px }
    .panel>.bl{ bottom:-1px;left:-1px;border-bottom-width:2px;border-left-width:2px }
    .panel>.br{ bottom:-1px;right:-1px;border-bottom-width:2px;border-right-width:2px }
    .panel-title{ font-size:16px;font-weight:700;color:#eaf6ff;padding-left:10px;
                  position:relative;margin-bottom:8px;letter-spacing:2px }
    .panel-title::before{ content:"";position:absolute;left:0;top:2px;width:4px;height:14px;
                          background:#37e0ff;box-shadow:0 0 6px #37e0ff;border-radius:2px }
    .chart{ width:100%; height:calc(100% - 30px); }
  </style>
</head>
<body>
<div class="viewport" id="vp">
  <div class="stage" id="stage">
    <div class="panel" style="left:40px;top:100px;width:400px;height:300px">
      <span class="bl"></span><span class="br"></span>
      <div class="panel-title">面板标题</div>
      <div class="chart" id="chart-x"></div>
    </div>
    <!-- 更多面板… -->
  </div>
</div>

<!-- ① 核心：echarts -->
<script src="./echarts.min.js"></script>
<!-- ② 主题：注册 dark-dashboard -->
<script src="./themes/dark-dashboard.js"></script>
<!-- ③ 地图：需要时才引 -->
<script src="./maps/china.js"></script>

<script>
// 等比缩放
function fit(){var s=document.getElementById('vp').clientWidth/1920;
  var st=document.getElementById('stage');st.style.transform='scale('+s+')';
  document.getElementById('vp').style.height=(1080*s)+'px'}
fit();addEventListener('resize',fit);

// 数据加载器（与项目 coder.system.md 范式一致）
const D = await (async () => {
  const el = document.getElementById('dashboard-data')
  if (el) return JSON.parse(el.textContent)        // 发布/下载：内联块
  const res = await fetch('./data.json')            // 本地预览
  return await res.json()
})()

// 初始化图表：第二个参数 'dark-dashboard' 套用主题
const chart = echarts.init(document.getElementById('chart-x'), 'dark-dashboard')
chart.setOption({ /* 你的 option */ })
</script>
</body>
</html>
```

## 3. 数据纪律（★最重要，违反即不合格）

**页面上每个数值都必须来自运行时读取的 `D` 数组，禁止写死。**

`D` 是数组，每项形如 `{ source, 用途, kind, 数据 }`。按 `kind` 取数：

| kind | 数据在哪 | 怎么用 |
|---|---|---|
| `metric` | `数据.rows[]`（行数组）+ `数据.schema`（字段说明） | `rows[i].字段名` 即数值；`数据.meta.default_chart` 告诉你画什么图（stat_card/gauge/bar/line/pie）；`数据.meta.unit` 是单位 |
| `records` | `数据.rows[]` | 每行一条记录，喂给表格或图表 `data` |
| `topology` | `数据.layers[]` 或 `数据.center`/`数据.nodes` | 分层结构，遍历渲染 |

**举例**：`D[1].数据.rows` 是 7 天趋势，那么
```js
const rows = D.find(x => x.用途.includes('趋势')).数据.rows
chart.setOption({
  xAxis: { data: rows.map(r => r.day) },
  series: [{ type:'line', data: rows.map(r => r.cpu) }]
})
```
**不要**写成 `data: [42, 55, 48, ...]`（写死）。

## 4. 图表配方（按 default_chart 选型）

### 4.1 stat_card 统计卡（KPI 大数字）
不用 echarts，直接 HTML + CSS：
```html
<div class="panel" style="display:flex;align-items:center;justify-content:center">
  <span class="bl"></span><span class="br"></span>
  <div style="font-size:32px;color:#37e0ff;font-weight:700;text-shadow:0 0 10px rgba(55,224,255,.5)">
    <span id="kpi-cpu">--</span><span style="font-size:14px">%</span>
  </div>
</div>
```
```js
document.getElementById('kpi-cpu').textContent = rows[0].avg_cpu_usage
```

### 4.2 bar 柱状图
```js
{
  grid: { left:50, right:20, top:10, bottom:28 },
  xAxis: { type:'category', data: rows.map(r => r.name) },
  yAxis: { type:'value' },
  tooltip: { trigger:'axis', axisPointer:{ type:'shadow' } },
  series: [{
    type:'bar', barWidth:'46%',
    data: rows.map(r => r.qps),
    // 渐变柱体（大屏感）
    itemStyle: { color: { type:'linear', x:0,y:0,x2:0,y2:1,
      colorStops:[{offset:0,color:'#37e0ff'},{offset:1,color:'#1d6cff'}] } }
  }]
}
```

### 4.3 line 折线/面积图
```js
{
  legend: { data:['CPU','内存'], textStyle:{color:'#8fb4e4'} },
  grid: { left:40, right:20, top:36, bottom:28 },
  xAxis: { type:'category', boundaryGap:false, data: rows.map(r=>r.day) },
  yAxis: { type:'value' },
  tooltip: { trigger:'axis' },
  series: [{
    name:'CPU', type:'line', smooth:true, data: rows.map(r=>r.cpu),
    areaStyle: { color: { type:'linear',x:0,y:0,x2:0,y2:1,
      colorStops:[{offset:0,color:'rgba(55,224,255,.35)'},{offset:1,color:'rgba(55,224,255,0)'}] } },
    // 参考线：警戒值
    markLine: { symbol:'none', lineStyle:{color:'#ff9d5c',type:'dashed'},
      data:[{ yAxis:80, label:{formatter:'警戒 80%'} }] }
  }]
}
```

### 4.4 pie 饼图（环形）
```js
{
  tooltip: { trigger:'item' },
  legend: { bottom:0, textStyle:{color:'#8fb4e4'} },
  series: [{
    type:'pie', radius:['42%','68%'], center:['50%','45%'],
    itemStyle: { borderColor:'#04102e', borderWidth:2 },
    label: { color:'#cfe3ff' },
    data: rows.map(r => ({ name:r.channel, value:r.ratio }))
  }]
}
```

### 4.5 gauge 仪表盘（多仪表并排）
```js
{
  series: rows.map((g,i)=>({
    type:'gauge',
    center: [[20,60],[50,60],[80,60]][i] || [50,60],  // 多仪表横向排
    radius:'52%',
    min:0, max:100,
    // 按健康度分段着色：<60红 60-80黄 >80绿
    axisLine:{ lineStyle:{ width:6, color:[[0.6,'#ff4d5e'],[0.8,'#ffb84d'],[1,'#2ee6a8']] } },
    progress:{ show:true, width:6 },
    detail:{ formatter:'{value}', fontSize:18, color:'#cfe3ff', offsetCenter:[0,'32%'] },
    title:{ offsetCenter:[0,'58%'], fontSize:11, color:'#8fb4e4' },
    data:[{ value:g.health, name:g.module }]
  }))
}
```

### 4.6 地图 + 飞线 + 呼吸点（大屏视觉重心）★招牌效果
```js
// 前提：已 <script src="./maps/china.js"></script> 注册了 'china' 地图
{
  geo: {
    map:'china', zoom:1.2, center:[105,36],
    itemStyle:{ areaColor:'rgba(43,139,255,.10)', borderColor:'rgba(55,224,255,.45)', borderWidth:0.6 },
    emphasis:{ itemStyle:{ areaColor:'rgba(55,224,255,.22)' }, label:{color:'#cfe3ff'} }
  },
  series: [
    // 飞线：从中心到各节点（trail effect 是大屏招牌）
    { type:'lines', coordinateSystem:'geo', zlevel:2,
      effect:{ show:true, period:4, trailLength:0.4, symbol:'arrow', symbolSize:6, color:'#37e0ff' },
      lineStyle:{ color:'#37e0ff', width:1, opacity:0.5, curveness:0.3 },
      data: nodes.map(n => ({ coords:[center.coord, n.coord] })) },
    // 呼吸涟漪点
    { type:'effectScatter', coordinateSystem:'geo', zlevel:3,
      rippleEffect:{ period:3, scale:4, brushType:'stroke' },
      symbolSize: v => Math.max(6, v[2]/12),
      itemStyle:{ color:'#37e0ff', shadowBlur:10, shadowColor:'#37e0ff' },
      label:{ show:true, formatter:'{b}', position:'right', color:'#cfe3ff' },
      data: nodes.map(n => ({ name:n.name, value:[...n.coord, n.value] })) }
  ]
}
```

### 4.7 表格（明细流水，不用 echarts）
```js
const html = `<table style="width:100%;font-size:12px;color:#cfe3ff;border-collapse:collapse">
  <thead><tr style="color:#8fb4e4"><th>时间</th><th>级别</th><th>内容</th></tr></thead>
  <tbody>${rows.map((r,i)=>`<tr style="${i%2?'background:rgba(30,70,160,.08)':''}">
    <td>${r.time}</td><td style="color:${r.level==='危'?'#ff4d5e':'#ffb84d'}">●${r.level}</td><td>${r.msg}</td>
  </tr>`).join('')}</tbody></table>`
```

## 5. 大屏感效果（飞线 / 呼吸 / 辉光）

这些是"大屏"区别于"普通报表"的关键，echarts 都原生支持，**不要省略**：

| 效果 | 用哪个 series / 配置 |
|---|---|
| **飞线流动** | `series.type:'lines'` + `effect:{show:true, trailLength:0.4}` |
| **呼吸涟漪点** | `series.type:'effectScatter'` + `rippleEffect:{brushType:'stroke'}` |
| **辉光描边** | `itemStyle:{ shadowBlur:8, shadowColor:'rgba(55,224,255,.5)' }` |
| **渐变填充** | `itemStyle.color` 用 `type:'linear'` 的 `colorStops` |
| **区域面积光晕** | `line` series 加 `areaStyle` 半透明渐变 |

> 动画都要包 `@media (prefers-reduced-motion: reduce)` 降级——见 demo/index.html。

## 6. 禁止事项（与项目硬约束一致）

- ❌ 禁止 `src="https://..."`、CDN、外部字体、外部图片
- ❌ 禁止把 `D` 里的数值写死进 HTML（必须运行时读 `D`）
- ❌ 禁止手写 `<svg><path d="...">` 画图表（改用 echarts option）
- ❌ 禁止用纯白 `#fff` 铺大面积（用 `#cfe3ff` 正文色）
- ❌ 禁止彩虹配色（主题 `dark-dashboard` 已定好 6 色调色板，遵守它）

## 7. 完整范例

`demo/index.html` 是一个完整可跑的范例（统计卡 + 柱/折/饼/仪表 + 地图飞线呼吸 + 告警表）。
离线打开方式：
```bash
cd designs/charts/demo && node _serve.mjs   # http://localhost:8848/demo/
```
生成大屏时，参考它的结构，但**数据必须来自 `D`，数值不许照抄 demo**。
