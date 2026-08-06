> ⚠️ **SUPERSEDED** — 本篇已整合进 [../DESIGN.md](../DESIGN.md)，仅作历史模块详解保留。

# 客户端设计

> AI 大屏生成工作台 · 设计文档 · 第 05 篇
> 关联：[00-overview](00-overview.md)、[02-output](02-output.md)（产物消费）、[04-api](04-api.md)（事件来源）
> 本篇讲透 Electron 客户端如何组织：store/api 分层、@vue/repl 实时预览、UI 组件协作。

---

## 一、它解决什么问题（设计哲学）

客户端是用户唯一接触面。它要把"异步长流程 + 实时预览 + 对话交互 + 版本管理"组织成流畅体验。

### 1.1 哲学：UI 只读 store、store 调 api（单向数据流）

```
UI 组件（只读 store getter，只调 store action）
  ↓
Pinia store（业务状态，订阅 api.on 事件更新）
  ↓
api 适配（src/api/index.ts 按 VITE_API_BASE 切 http/mock 实现）
```

**为什么**：UI 不直接调 api，store 不直接被组件 import（组件通过 props/emit）。这让 UI 与数据源解耦——mock 实现与 http 实现对 store/UI 零改动切换。

### 1.2 哲学：预览可交互（@vue/repl 浏览器内编译）

demo 时代预览是 iframe 静态加载 HTML。Vue 工程化后，预览升级为 **@vue/repl 浏览器内编译**——用户甚至能改代码看效果。这是产物形态升级带来的纯增量价值。

### 1.3 哲学：分阶段实时预览（LLM 生成顺序决定 UX）

LLM 按"先 App.vue 骨架 → 再子组件"顺序生成。每文件完整，SSE 推 previewBuilding{files}，客户端 @vue/repl 增量 setFiles 重编译。用户看见的是"大屏骨架先长出，组件一个个填充"——保留 demo 的实时生成体验。

---

## 二、技术栈

| 层 | 技术 | 说明 |
|---|---|---|
| 壳 | Electron 37 | 桌面应用，内嵌 Chromium 真实渲染 |
| 视图 | Vue 3（`<script setup>`）+ TypeScript | 组合式 API |
| 状态 | Pinia | 四个 store（§三） |
| 路由 | Vue Router（hash 模式） | 首页/工作台/设置 |
| 样式 | Tailwind CSS v4 + 设计令牌 | 颜色/圆角/阴影令牌唯一来源 |
| 构建 | Vite | |
| 预览 | @vue/repl | 浏览器内编译（§四） |

---

## 三、四个 Pinia store

每个 store 职责单一，UI 只读 getter、调 action：

| store | 职责 | 关键 state | 关键 action |
|---|---|---|---|
| `dashboards` | 首页大屏列表 | `list: Dashboard[]` | loadAll / create / rename / remove |
| `session` | 工作台运行态 | `previewFiles, previewUrl, graph, runStatus, currentVersion, versions` | enter / leave / sendMessage / chooseOption |
| `chat` | 对话区 | `messages, activeProblem` | （订阅 session 事件填充） |
| `settings` | 配置 | `model, dataSources, publishConfig` | load / save / probe |

### 3.1 关键联动：问题卡片双向渲染
问题处理卡片（chat.activeProblem.options）与右栏卡点行动区（session.blocker.options）**渲染同一组 option id**，都调 `chat.chooseOption(optionId)`。这是 UI 一致性的关键——一个问题在对话区和行动区是同一个东西，不是两份。

### 3.2 session store 的 previewFiles 累积
```ts
const previewFiles = ref<VueProjectFiles | null>(null)
// previewBuilding 事件 → previewFiles.value = e.files（覆盖为最新累积集）
// previewReady 事件 → previewFiles.value = e.files（最终）
// 离开 dashboard → previewFiles.value = null
```
这是 @vue/repl 的数据源（§四）。

---

## 四、@vue/repl 实时预览（核心）

### 4.1 设计：浏览器内编译，增量重编译

@vue/repl 在浏览器里用 Sucrase（类型剥离）编译 Vue SFC，无需服务端构建。客户端拿到 VueProjectFiles 后，`store.setFiles` 触发重编译，依赖项自动跟进。

### 4.2 useReplStore（@vue/repl 封装）
```ts
export function useReplStore(files: Ref<VueProjectFiles>) {
  const importMap = createOfflineImportMap()  // §4.3 离线 echarts
  const store = new ReplStore({
    serializedFiles: serializeForRepl(files.value),
    mainFile: 'src/App.vue',
    importMap,
  })
  watch(files, (next) => {
    store.setFiles(serializeForRepl(next), 'src/App.vue')  // 增量重编译
  }, { deep: false })  // 浅比较：整个 Map 引用变才触发（服务端每次推新 Map）
  onUnmounted(() => revokeOfflineAssets())  // 回收 blob URL
  return store
}
```

### 4.3 离线 echarts（零 CDN，核心约束）
@vue/repl 的 iframe 用 srcdoc，无法解析本地 `./echarts.min.js` 相对路径；import-map 标准做法指向 esm.sh CDN，但与"禁止外部网络资源"硬约束冲突。

**方案**：本地 echarts ESM → Blob URL → import-map
```ts
import echartsEsmText from './echarts.esm.min.js?raw'  // 本地 ESM（~1MB）
const blob = new Blob([echartsEsmText], { type: 'text/javascript' })
const url = URL.createObjectURL(blob)
const importMap = { imports: { echarts: url } }  // vue 由 @vue/repl 内置
// 组件卸载时 URL.revokeObjectURL(url)
```

**退路**（边界条件）：若 blob URL 在 srcdoc 失效（origin 继承问题），改用 @vue/repl 的 `previewOptions.headHTML` 注入 `<script>` 设 `window.echarts` 全局，coder prompt 切换为"用 `window.echarts` 不用 import"。

### 4.4 PreviewPanel.vue
```vue
<script setup lang="ts">
import { Sandbox } from '@vue/repl'
const props = defineProps<{ files: VueProjectFiles | null }>()
const replStore = computed(() => props.files ? useReplStore(toRef(props, 'files')) : null)
</script>
<template>
  <Sandbox v-if="replStore" :store="replStore" />
  <EmptyState v-else />
</template>
```

三态：empty（占位引导）/ building（@vue/repl 增量编译中）/ ready（最终）。

---

## 五、UI 组件组织

按工作台区域组织组件，每个组件职责单一：

```
工作台（WorkbenchPage）
├── TopBar（顶栏：大屏名/发布/分辨率切换）
├── ChatPanel（左：对话区）
│   ├── ChatInput（输入）
│   ├── MessageItem（消息渲染，按五型 kind 分支）
│   └── cards/（ClarificationCard / ProblemCard / OptionButton）
├── PreviewPanel（中：预览区，§四）
│   └── PresentationOverlay / ReconnectBar
├── ExecutionPanel（右：执行面板）
│   ├── StageTimeline（阶段时间线）
│   ├── LoopGraphPanel（流程图，读 graph 事件）
│   ├── IssueCard（问题清单）
│   └── BlockerActionArea（卡点行动区，与 ProblemCard 共享 option id）
└── VersionDrawer（版本抽屉）
```

### 关键组件设计
- **MessageItem**：按 `message.kind` 分支渲染五型（user/agent/clarification/problem/system），文案固化大白话（前端只渲染不翻译）
- **LoopGraphPanel**：SVG 画 7 节点拓扑 + 节点状态色（pending/active/done/failed）+ current 指针 + awaiting 高亮。数据来自 graph 事件（GraphPayload）。点击节点展示该节点 output 决策内容。
- **BlockerActionArea**：渲染 session.blocker.options，调 chooseOption。与对话区 ProblemCard 是同一份数据两个视图。

---

## 六、api 适配层（双实现）

```ts
// src/api/index.ts
export const api: ClientApi = VITE_API_BASE ? new HttpClient() : new MockEngine()
```

| 实现 | 用途 | 机制 |
|---|---|---|
| `api/http/` | 真实联调 | REST fetch + EventSource(SSE) |
| `api/mock/` | 无服务端体验 | 剧本驱动，模拟事件流 |

**设计**：store 与 UI 对两种实现零改动。所有 api 方法"发指令"立即返回，结果通过 `api.on(type, cb)` 事件推回。这让 mock 模式（无后端无 Key）能跑全流程，是零成本体验的关键。

---

## 七、客户端铁律（CONTRACT.md）

1. **文案简体中文大白话**，禁止技术术语；状态徽标只有四种（生成中/已完成/已发布/需要处理）
2. **颜色/圆角/阴影/字体只用设计令牌**（`src/styles/tokens.css`），禁止写死色值
3. **不随意加依赖**；卡片组件 props 接数据 + emit 事件，不直接 import store
4. **预览区用 @vue/repl Sandbox**（取代 iframe），加载 session.previewFiles

---

## 八、与其他模块的集成

| 集成点 | 协作模块 | 如何集成 |
|---|---|---|
| 事件订阅 | API [04](04-api.md) | api/http 开 EventSource，按事件类型更新 store |
| 产物预览 | 产物层 [02](02-output.md) | previewBuilding/Ready.files → session.previewFiles → @vue/repl |
| 流程图 | 编排层 [01](01-orchestration.md) | graph 事件（GraphPayload）→ LoopGraphPanel |
| 问题处理 | API + 编排层 | POST /options → 编排层 Command({resume}) 回中断点 |
| 契约 | 全局 | 类型定义唯一定义在 client/src/types/，服务端 import type |

**关键集成原则**：客户端是"事件消费者 + 指令发送者"。它不持有任何业务逻辑（流程驱动在编排层，业务规则在领域层），只负责把事件翻译成 UI 状态、把用户操作翻译成指令。
