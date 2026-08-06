> ⚠️ **SUPERSEDED** — 本篇已整合进 [../DESIGN.md](../DESIGN.md)，仅作历史模块详解保留。

# 大屏产物设计

> AI 大屏生成工作台 · 设计文档 · 第 02 篇
> 关联：[00-overview](00-overview.md)（设计哲学）、[01-orchestration](01-orchestration.md)（coder/check/repair 节点）
> 本篇讲透大屏产物从"LLM 流式生成"到"可预览/可校验/可修复/可导出/可发布"的全链路设计与实现。

---

## 一、它解决什么问题（设计哲学）

大屏产物是系统交付给用户的最终价值。它的形态决定了下游一切能力（编辑、预览、校验、导出）的上限。

### 1.1 为什么产物是 Vue 工程而不是单 HTML

demo 时代产物是单个自包含 HTML，五个结构性痛点无法在 HTML 形态内解决：

| 痛点 | HTML 形态的根因 | Vue 工程如何根治 |
|---|---|---|
| **不可编辑** | 改一个标题要重跑整条 loop；repair 靠 SEARCH/REPLACE 在 3000 行单文件里定位 | 组件化：补丁粒度到单个 .vue 文件，定位精确 |
| **无组件复用** | 每次产物是全新 HTML，ChartAdapters 资产无法 import | `import { renderBar } from '@/lib/chart-adapters'`，资产复用 |
| **导出是死产物** | 单 HTML 无法二次开发、接 TS、用构建生态 | 源码 zip（可二次开发）+ vite build dist（可部署） |
| **质量难约束** | HTML 无语法/类型校验，check 只能 LLM 自查 + 截图 | `vue-tsc --noEmit` 真编译校验，类型错误精确报错 |
| **预览不可交互** | iframe 静态加载，不能改代码看效果 | @vue/repl 浏览器内编译，分阶段实时呈现 |

**核心哲学**：把产物从"一份死的 HTML"升级为"一份结构化 Vue 工程"，盘活下游编辑/预览/导出/质量约束。这与 [00-overview](00-overview.md) 原则3（声明式优于命令式）一脉相承——Vue SFC 的声明式模板契合 LLM，工程化产物契合人类二次开发。

### 1.2 三层声明式图表（贯穿 HTML→Vue 的设计延续）

大屏的核心视觉是图表。无论产物是 HTML 还是 Vue，图表的设计哲学都是**三层分离**（源自 `designs/charts-visual-edit/ADAPTER.md`，已验证）：

```
数据层（D 数组，业务数据）→ 适配器层（ChartAdapters 纯函数）→ 渲染层（echarts）
```

- **LLM 只产声明**：`data-chart="bar" data-config='{字段映射}'`（Vue 时代是组件 + adapter 调用）
- **适配器翻译**：纯函数 `(rows, config) => echarts option`
- **渲染层固定**：echarts.setOption

这样 LLM 不算坐标、不写 option，只选类型+填字段映射，几乎不画歪。HTML 时代的 chart-runtime.js（运行时注入适配器）是过渡实现；Vue 时代适配器成为工程内的 `src/lib/chart-adapters.ts` 被正常 import。**声明式思想不变，实现形态升级**。

---

## 二、职责边界

本模块覆盖大屏产物的**完整生命周期**，但不管流程调度（编排引擎的事）和数据持久化（存储模块的事）：

| 产物模块**做** | 产物模块**不做** |
|---|---|
| LLM 流式产出多文件工程（coder 节点内部） | 不决定何时调用 coder（编排层决定） |
| 多文件流式解析（StreamingFileCollector） | 不存产物到磁盘（VersionService.commit 负责） |
| vue-tsc 真编译校验（check 节点内部） | 不发 SSE（通过 ctx.report 委托） |
| 组件级补丁修复（repair 节点内部） | 不管理版本历史（VersionService） |
| vite build 构建 + zip 打包（导出/发布） | 不上传到 CodeBox（PublishService） |
| 受信工程模板注入 | 不生成业务代码（LLM 的职责） |

---

## 三、LLM 产物契约：多文件流式格式

### 3.1 ===FILE=== 分隔格式

LLM 单次流式调用，用固定分隔符切多文件：

```
===FILE: src/main.ts===
import { createApp } from 'vue'
import App from './App.vue'
createApp(App).mount('#app')
===FILE: src/App.vue===
<script setup lang="ts">
import SalesBar from '@/components/charts/SalesBar.vue'
...
</script>
<template>...</template>
===FILE: src/components/charts/SalesBar.vue===
...
===FILE: src/data/data.json===
[{...}]
===END===
```

**设计决策**：
- **路径含 `src/` 前缀**：@vue/repl 约定，非保留名自动加 src/ 前缀
- **保留名**（不加前缀）：`import-map.json`、`tsconfig.json`、`package.json`
- **生成顺序约束**：先 `App.vue`（布局骨架 + 占位）→ 子组件 → 数据/配置。这服务于分阶段预览——用户先看见骨架长出，再看见组件填充

### 3.2 为什么不用 function calling / structured output 产多文件
- 流式体验：分隔符格式天然支持边生成边解析边预览；function calling 要等 JSON 完整
- LLM 训练覆盖：分隔符格式贴近代码块，LLM 熟悉；嵌套 JSON 转义代码内容易出错
- 容错性：分隔符格式即使缺 `===END===` 也能返回已收集文件

---

## 四、流式解析器（StreamingFileCollector）

### 4.1 设计：状态机 + 跨 chunk 缓冲

LLM 流式输出是一个个 chunk 推过来的，分隔符可能被切断在两个 chunk 之间。解析器必须：
- 状态机驱动（等待文件头 / 读内容 / 提交文件）
- 尾部缓冲：每个 chunk 处理完，保留可能未完的分隔符残余，下个 chunk 拼上再判

### 4.2 三状态机

```
[*] ──遇 ===FILE: 路径===──► 读文件内容
读文件内容 ──遇下一个 ===FILE=== 或 ===END===──► 提交文件
提交文件 ──onFileComplete 回调──► 等待文件头（循环）/ [*]（若 ===END===）
```

### 4.3 两个导出，两种用途

| 导出 | 用途 | 特点 |
|---|---|---|
| `StreamingFileCollector` | 流式预览（coder 生成时） | 增量，每文件完整触发 onFileComplete → emit previewBuilding |
| `extractVueProject(reply)` | 提交时最终提取 | 一次性解析完整 reply，非增量 |

### 4.4 容错策略
- 识别不到任何 `===FILE===` → 返回 `{}`（caller 判空 → 触发 fullrewrite）
- 缺 `===END===` → 返回已收集文件（容错，不阻塞）
- 跨 chunk 残余分隔符 → 尾缓冲拼接

---

## 五、受信工程模板（不信任 LLM）

### 5.1 设计哲学：受信边界（呼应 [00-overview](00-overview.md) 原则5）

LLM 只产 `src/` 下业务文件（App.vue / components / composables 业务部分）。**工程脚手架由系统注入固定模板**，LLM 碰不到。

**为什么**：LLM 产出的依赖版本、构建配置不可控。若信任它，今天生成 `vue@3.4` 明天 `vue@3.5`，构建漂移、依赖冲突。把脚手架收归系统，LLM 在受信边界内创作，可靠可复现。

### 5.2 模板文件清单

| 文件 | 来源 | 说明 |
|---|---|---|
| `package.json` | 受信模板 | 固定依赖：vue + echarts + vite + plugin-vue，版本钉死 |
| `vite.config.ts` | 受信模板 | alias `@`→`src`，base `./`（兼容静态部署），assetsInlineLimit Infinity（离线自包含） |
| `tsconfig.json` | 受信模板 | strict + vue-tsc |
| `index.html` | 受信模板 | `<div id="app">` + module script |
| `src/main.ts` | 模板/LLM | createApp 入口 |
| `src/App.vue` | **LLM** | 大屏容器 + 布局 |
| `src/components/**` | **LLM** | 子组件 |
| `src/composables/useScaleFit.ts` | 受信模板 | 1920×1080 舞台缩放（迁移自 client） |
| `src/composables/useDashboardData.ts` | 受信模板 | `import data from '../data/data.json'` 统一数据入口 |
| `src/lib/chart-adapters.ts` | 受信模板 | 声明式图表适配器（迁移自 designs/charts-visual-edit） |
| `src/data/data.json` | 系统 | fetch 节点的真数据 |
| `src/theme/dark-dashboard.ts` | 受信模板 | 暗色主题（迁移自 designs/charts/themes） |

### 5.3 版本钉死策略
package.json 的依赖版本固定（如 `vue@^3.4.0`）。模板升级 = 发版事件，触发 vue-tsc/vite 缓存键失效。LLM 产的代码在受信依赖下编译，行为可复现。

---

## 六、校验（vue-tsc 真编译）

### 6.1 设计：从 LLM 自查到真编译校验

demo 时代 check 靠 LLM 自查 + 截图比对，质量约束弱。Vue 工程化后，可用 `vue-tsc --noEmit` 真编译校验——类型错误、语法错误、不存在的方法调用，全部精确报错。

### 6.2 校验流程
1. 写 files 到临时目录 `os.tmpdir()/vue-check-<ts>/`
2. 注入受信模板（package.json/tsconfig，不信任 LLM 的）
3. 跑 `npx vue-tsc --noEmit`（子进程，超时 30s，env `VUE_CHECK_TIMEOUT`）
4. 解析 stdout，每条错误 → `{title: '文件:行', detail: 'TS2345 ...'}`
5. cap 3 条（避免 issue 过多淹没）
6. try/finally 删临时目录
7. 结果按文件内容 hash 缓存（vue-tsc 冷启动 3-5s，非热路径）

### 6.3 契约不变（与编排层解耦）
check 输出仍是 `issueIds: {title, detail}[]`（空=通过），check→repair 契约零改动。只是 title/detail 来源从 validateHtml 正则变成 vue-tsc 编译。repair 不用知道 issue 是编译错还是配色问题，它只对文本做 SEARCH/REPLACE。

### 6.4 缓存设计
进程级 LRU Map（cap 50），key = `hash(sortedFilesContent)`。文件内容变才失效。进程重启清空（可接受）。不进数据库——校验缓存是易失的运行时优化，不是业务数据。

---

## 七、修复（组件级补丁）

### 7.1 设计：粒度从"3000 行 HTML"细化到"单组件文件"

demo 时代 repair 在单 HTML 里 SEARCH/REPLACE，定位难、成功率低。Vue 工程化后，补丁带 `fileName`，在指定 .vue 文件内做替换——粒度精确。

### 7.2 补丁数据结构
```ts
interface VueFileEdit {
  fileName: string   // 'src/components/charts/SalesBar.vue'
  reason?: string
  find: string       // 该文件内原文片段，需足够上下文保证唯一
  replace: string
}
```

### 7.3 应用规则（原子性）
- 按 fileName 分组，各自在对应文件内做"**唯一匹配才替换**"
- 任一补丁 find 不唯一或文件不存在 → 该补丁失败，但不影响其他补丁
- 失败的补丁返回给 caller，由 repair 节点决定是否重试或 fullrewrite

### 7.4 双轨（复刻 demo 的可靠逻辑）
- **patch 优先**：组件级补丁，预算 `PATCH_RETRY_MAX=2`（格式重试，不消耗视觉预算）
- **fullrewrite 兜底**：patch 连续格式失败 → 重跑整个工程生成（带问题反馈）
- **修复预算**：`REPAIR_BUDGET=2`（视觉问题预算），超了 → suspend `fix_over_budget` 问用户

---

## 八、构建与导出（VueBuilder）

### 8.1 设计：从"内联单 HTML"到"vite build 产物"

demo 时代导出是 `inlineDataIntoHtml` 把数据和 echarts 内联进单 HTML。Vue 工程化后，用 vite 真正构建，产出可静态部署的 dist。

### 8.2 两种导出格式

| format | 内容 | 用途 |
|---|---|---|
| `zip` | 源码工程（受信模板 + LLM 业务文件） | 可二次开发 |
| `dist` | vite build 产物 | 可静态部署（离线自包含） |

### 8.3 buildVueProject 流程
1. 写临时工程目录（注入受信模板）
2. 权威 data.json 拷进 `src/data/data.json`（拷贝非软链，Windows 兼容）
3. `npx vite build --outDir dist`（子进程，超时 60s）
4. 读回 dist 目录 → zip
5. 按 versionId + 文件 hash 缓存（避免重复构建）

### 8.4 离线自包含
vite.config 的 `assetsInlineLimit: Infinity` 把资源内联进 bundle，echarts 打进包，不依赖 CDN。导出的 dist 在内网/离线环境直接可用。

---

## 九、版本目录布局（产物落盘形态）

### 9.1 一个版本长这样
```
artifacts/<accountId>/dashboards/<dashboardId>/versions/<versionId>/
  project/                  # Vue 工程源码
    package.json            # 受信模板
    vite.config.ts          # 受信模板
    tsconfig.json           # 受信模板
    index.html              # 受信模板
    .codegen.json           # 生成元信息（CodegenMeta）
    src/
      main.ts / App.vue / components/... / composables/...
      data/data.json        # 拷贝自上级 data.json
      lib/chart-adapters.ts
  data.json                 # 真数据（fetch 产物，构建时拷进 src/data/）
  data-used.json            # 数据源元信息（从 fetchOutput.usage 派生）
  graph-state.json          # = versions.graph_memory 的文件副本
  screenshot.png            # 校验截图
```

### 9.2 data.json 双位置裁决
权威位置是 `<verId>/data.json`（`versions.data_path` 指向它）。`project/src/data/data.json` 是构建时拷贝（不用软链——Windows 软链需管理员权限）。导出/发布时 buildVueProject 从权威位置拷进 src/。

### 9.3 .codegen.json（生成元信息）
记录入口、import-map 依赖、生成时间、生成模型。客户端 @vue/repl 读它确定入口文件和需要的 blob URL 依赖。

---

## 十、声明式图表资产的复用

### 10.1 ChartAdapters 的迁移路径
`designs/charts-visual-edit/demo/chart-adapters.js`（已 24/24 单测通过）→ 转 TS ESM → `src/lib/chart-adapters.ts`。导出 `renderBar/renderLine/renderPie/renderGauge/renderStatCard/renderMap`。

### 10.2 coder 如何用
coder prompt（`coder.vue.system.md` + `coder.echarts.skill.md` SFC 版）指示：生成的图表组件统一 `import { renderBar } from '@/lib/chart-adapters'`，LLM 只产声明（图表类型 + 字段映射），不写完整 echarts option。

### 10.3 三层分离在 Vue 工程里的形态
- 数据层：`src/data/data.json`（fetch 产物）
- 适配器层：`src/lib/chart-adapters.ts`（受信模板，纯函数）
- 渲染层：echarts（依赖）

LLM 产的图表组件是"适配器的声明式消费者"——它告诉适配器用什么数据画什么图，不碰 echarts API。

---

## 十一、与其他模块的集成

| 集成点 | 协作模块 | 如何集成 |
|---|---|---|
| coder 产出 | 编排层 [01](01-orchestration.md) | coder 节点 artifacts:['vueProject']，serialize 降级为路径引用 |
| 流式预览 | API 层 [04](04-api.md) + 客户端 [05](05-client.md) | 每文件完整 → ctx.report → SSE previewBuilding{files} → @vue/repl setFiles |
| check 校验 | 编排层 + infra [06](06-infra.md) | check 节点调 infra/vue-validator（vue-tsc 子进程） |
| repair 补丁 | 编排层 + 领域层 | repair 节点调 domain/vue/vue-edit-applier |
| 导出 | API 层 + infra | GET /export?format → infra/vue-builder（vite build 子进程） |
| 落盘 | 存储 [03](03-storage.md) | finish 节点 → VersionService.commit（事务写 project/ + versions 表） |
| 发布 | 领域层 PublishService | buildVueProject → tar → ssh 上传 → http.server |

**关键集成原则**：产物模块的"纯逻辑"（解析/补丁/适配器）在领域层 `domain/vue/`，"技术副作用"（vue-tsc/vite 子进程）在基础设施层 `infra/vue-validator/` 和 `infra/vue-builder/`。这种分层让纯逻辑可单测，副作用被隔离。
