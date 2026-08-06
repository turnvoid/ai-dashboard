# ECharts 资产包

为 ai-dashboard 大屏生成流程内置的离线 ECharts 图表资产 + 给 coder LLM 的使用指令（SKILL.md）。

## 为什么有这个包

项目的大屏原先由 LLM **手写内联 SVG** 画图表（手算 `<path d>`、手拼 `<rect>/<text>`），存在三个痛点：
1. LLM 每次重算坐标，**容易画歪**
2. 图表配置不存在为可编辑对象，**数据变了无法精确刷新**
3. tooltip / 图例 / 缩放等交互要**自己造**

本包引入 ECharts，让 coder 从「手画 SVG」转为「输出 `option` 配置」，渲染交给 echarts。
图表画得准、画得一致，交互开箱即用。

## 目录结构

```
designs/charts/
├── echarts.min.js              # ECharts 5.5 核心（Apache-2.0）
├── echarts-gl.min.js           # ECharts-GL 2.0.9，3D 图表（MIT，按需引）
├── maps/
│   ├── china.js                # 中国地图 GeoJSON（Apache-2.0）
│   ├── world.js                # 世界地图 GeoJSON（Apache-2.0）
│   └── province/               # 抽样省份（验证用，可按需补全 34 省）
│       ├── guangdong.js
│       ├── shanghai.js
│       ├── beijing.js
│       ├── sichuan.js
│       └── xizang.js
├── themes/
│   └── dark-dashboard.js       # 暗色科技风主题（项目自写，对齐色彩令牌）
├── demo/                       # 验证用范例（不进生产）
│   ├── index.html              # 完整大屏 demo：柱/折/饼/仪表/地图飞线/呼吸点
│   ├── data.json               # demo 数据（模拟项目的 D 数组结构）
│   └── _serve.mjs              # 本地静态服务（仅 demo 验证用）
├── SKILL.md                    # 给 coder LLM 的「如何用 echarts 画大屏」指令
├── README.md                   # 本文件
└── LICENSE                     # 许可证汇总
```

## 快速验证（demo）

```bash
cd designs/charts/demo
node _serve.mjs
# 浏览器打开 http://localhost:8848/demo/
```

demo 覆盖的图表类型与效果：
- 统计卡（KPI 大数字）
- 柱状图（渐变柱体）
- 折线/面积图（带警戒参考线）
- 饼图（环形）
- 仪表盘（多仪表并排，按值分段着色）
- **中国地图 + 飞线流动 + 呼吸涟漪点**（大屏招牌效果）
- 告警流水表

> demo 已用浏览器实测：5 个 echarts 实例全部挂载成功（`_echarts_instance_` 属性 + canvas 输出），
> 地图分层渲染出 4 个 canvas（geo/飞线/呼吸点/中心点）。

## 主题说明（dark-dashboard）

`themes/dark-dashboard.js` 注册了一个名为 `dark-dashboard` 的自定义主题，色值**对齐项目
`server/prompts/coder.system.md` 的色彩令牌表**：

| 角色 | 色值 | 用途 |
|---|---|---|
| 主青 | `#37e0ff` | 高亮、进度、飞线 |
| 主蓝 | `#2b8bff` / `#1d6cff` | 边框、渐变、排名 |
| 正文 | `#cfe3ff` / `#8fb4e4` / `#7ea6d8` | 三级文字 |
| 语义 | 好 `#2ee6a8` / 警 `#ffb84d` / 危 `#ff4d5e` | 状态色 |

使用：`echarts.init(dom, 'dark-dashboard')`。调色板 6 色，不彩虹。

## 资产来源与版本

| 文件 | 来源 | 版本 | 许可证 |
|---|---|---|---|
| `echarts.min.js` | `cdn.jsdelivr.net/npm/echarts` | 5.5.1 | Apache-2.0 |
| `echarts-gl.min.js` | `cdn.jsdelivr.net/npm/echarts-gl` | 2.0.9 | MIT |
| `maps/china.js` | `cdn.jsdelivr.net/npm/echarts@4.9.0/map/js/` | 4.9.0 | Apache-2.0（地图数据 DataV/高德，echarts 声明可商用） |
| `maps/world.js` | 同上 | 4.9.0 | Apache-2.0 |
| `maps/province/*.js` | 同上 | 4.9.0 | Apache-2.0 |
| `themes/dark-dashboard.js` | 项目自写 | — | MIT（随项目） |
| `SKILL.md` / `README.md` / `demo/*` | 项目自写 | — | MIT（随项目） |

> 注：ECharts 5.x 移除了内置的 `map/js`，地图文件取自 4.9.0（仍是官方发布，与 5.x 的 `registerMap` API 完全兼容）。

## 更新资产

如需升级 echarts 或补全 34 省地图：

```bash
# 升级核心库
curl -o echarts.min.js https://cdn.jsdelivr.net/npm/echarts@<版本>/dist/echarts.min.js

# 补全省份（参数为拼音，见 echarts map/js/province/）
curl -o maps/province/<拼音>.js https://cdn.jsdelivr.net/npm/echarts@4.9.0/map/js/province/<拼音>.js
```

下载后务必 `node --check <文件>` 校验语法，并在 demo 里刷新验证。

## 接入项目（下一步，本包暂未接入）

本包目前是**独立验证包**，未改动项目任何现有代码。接入计划（待验证通过后）：
1. 大屏生成时，把 `echarts.min.js` + `themes/dark-dashboard.js` 复制进版本目录（与大屏 index.html 同级）
2. coder prompt 注入 `SKILL.md` 内容，让 LLM 用 echarts 出 option
3. 发布/导出单文件时，同目录内联 echarts（天然离线自包含）

详见仓库根的选型讨论。
