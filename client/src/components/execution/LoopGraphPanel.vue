<!--
  LoopEngine 流程图调试面板（v2：真正的有向图，不再是竖向列表）：
  画出引擎的真实拓扑——主流水线 + check 分叉 + repair↔check 回路。
  - SVG 节点框（圆角矩形）+ 箭头连线，节点固定坐标布局（create/edit 流程结构固定）
  - 状态配色：done绿边框 / active蓝边框+呼吸 / failed红 / pending灰
  - 高亮 current 指针节点（加粗边框 + ●标记）
  - 边按"是否走过/正在走"着色：走过=实线主题色，未走过=虚线灰
  - check 的分叉边标 guard（isPassed），让"为什么走 repair 不走 finish"可见
  - 下方节点详情面板：点击节点看脱敏决策摘要（需求理解/匹配理由/发现问题/修了几次…）
-->
<script setup lang="ts">
import { computed, ref } from 'vue'
import type { GraphSnapshot, VersionGraphMemory } from '../../types'

const props = defineProps<{
  graph: GraphSnapshot | null
  /** 版本级 memory（完整 output）：存在时节点详情直接渲染完整决策内容，而非脱敏 summary */
  memory?: VersionGraphMemory | null
}>()

/* ---------- 流程图布局：节点固定坐标（viewBox 0 0 520 320） ----------
   主流水线横向 5 个节点，check 在右侧偏上是分叉点，repair 在 check 下方，finish 在最右。
   planner(40)  match(140)  fetch(240)  coder(340)  check(440)
                                                            ↗ finish(440,y=40)
                                                       ↘ repair(440,y=240) ↗ (回路回 check)
   节点框宽 80 高 36，中心点坐标如下：*/
interface NodePos { cx: number; cy: number }
const NODE_W = 86
const NODE_H = 38
const POS: Record<string, NodePos> = {
  planner: { cx: 60, cy: 140 },
  match: { cx: 170, cy: 140 },
  fetch: { cx: 280, cy: 140 },
  coder: { cx: 390, cy: 140 },
  check: { cx: 500, cy: 140 },
  repair: { cx: 500, cy: 250 },
  finish: { cx: 500, cy: 40 },
  // edit 流程节点（fallback：线性排列）
  editCoder: { cx: 100, cy: 160 },
  editCheck: { cx: 280, cy: 160 },
  editRepair: { cx: 280, cy: 250 },
  editFinish: { cx: 460, cy: 160 }
}

/** 节点框左上角坐标 */
function boxPos(id: string): { x: number; y: number } {
  const p = POS[id] ?? { cx: 260, cy: 160 }
  return { x: p.cx - NODE_W / 2, y: p.cy - NODE_H / 2 }
}

/* ---------- 边的绘制：起止点 + 路径 + 是否"活跃"（走过/正在走） ---------- */
interface EdgeDraw { id: string; d: string; active: boolean; guard?: string; labelX: number; labelY: number }

/** 判断一条边是否"活跃"（已走过或当前正要走的）：from 节点 done/failed 且 to 非 pending */
function isEdgeActive(from: string, to: string): boolean {
  if (!props.graph) return false
  const fn = props.graph.nodes.find((n) => n.id === from)
  const tn = props.graph.nodes.find((n) => n.id === to)
  if (!fn || !tn) return false
  // from 已完成/失败，且 to 已经被触及（非 pending）= 走过
  if ((fn.status === 'done' || fn.status === 'failed') && tn.status !== 'pending') return true
  // from 是 current 且 to 是 current 的下一个候选（current=from 时标亮出边）
  if (props.graph.current === from) return true
  return false
}

/** 计算所有边的绘制数据（路径 d、标签位置、是否活跃） */
const edges = computed<EdgeDraw[]>(() => {
  if (!props.graph) return []
  const out: EdgeDraw[] = []
  for (let i = 0; i < props.graph.edges.length; i++) {
    const e = props.graph.edges[i]
    const from = POS[e.from] ?? { cx: 260, cy: 160 }
    const to = POS[e.to] ?? { cx: 260, cy: 160 }
    // 起止点贴节点框边缘
    const active = isEdgeActive(e.from, e.to)
    let d: string
    let labelX: number
    let labelY: number

    if (e.from === 'check' && e.to === 'finish') {
      // check→finish：向上
      d = `M ${from.cx},${from.cy - NODE_H / 2} L ${to.cx},${to.cy + NODE_H / 2}`
      labelX = from.cx + 14
      labelY = (from.cy + to.cy) / 2
    } else if (e.from === 'check' && e.to === 'repair') {
      // check→repair：向下
      d = `M ${from.cx},${from.cy + NODE_H / 2} L ${to.cx},${to.cy - NODE_H / 2}`
      labelX = from.cx + 14
      labelY = (from.cy + to.cy) / 2
    } else if (e.from === 'repair' && e.to === 'check') {
      // repair→check：回路，向左绕一下（贝塞尔曲线）
      d = `M ${from.cx - NODE_W / 2},${from.cy} C ${from.cx - 60},${from.cy} ${to.cx - 60},${to.cy} ${to.cx - NODE_W / 2},${to.cy}`
      labelX = from.cx - 70
      labelY = (from.cy + to.cy) / 2 + 4
    } else if (e.from === 'editRepair' && e.to === 'editCheck') {
      d = `M ${from.cx - NODE_W / 2},${from.cy} C ${from.cx - 60},${from.cy} ${to.cx - 60},${to.cy} ${to.cx - NODE_W / 2},${to.cy}`
      labelX = from.cx - 70
      labelY = (from.cy + to.cy) / 2 + 4
    } else {
      // 默认：横向直线
      d = `M ${from.cx + NODE_W / 2},${from.cy} L ${to.cx - NODE_W / 2},${to.cy}`
      labelX = (from.cx + to.cx) / 2
      labelY = from.cy - 6
    }
    out.push({ id: `e${i}`, d, active, guard: e.guard, labelX, labelY })
  }
  return out
})

/** 节点状态 → 边框色（SVG stroke 属性值，用 CSS 变量与全局配色对齐） */
function nodeStroke(status: string, isCurrent: boolean): string {
  if (isCurrent) return 'var(--color-primary)'
  switch (status) {
    case 'done': return 'var(--color-status-done)'
    case 'skipped': return 'var(--color-line-strong)' // 跳过：灰边框（虚线感）
    case 'active': return 'var(--color-status-generating)'
    case 'failed': return 'var(--color-status-attention)'
    default: return 'var(--color-line-strong)'
  }
}
/** 节点状态 → 填充底色（浅底） */
function nodeFill(status: string): string {
  switch (status) {
    case 'done': return '#E8F8EE' // 绿浅底（无对应 token，就近取）
    case 'skipped': return 'var(--color-panel)' // 跳过：与底色一致，靠虚线边框区分
    case 'active': return 'var(--color-primary-soft)'
    case 'failed': return 'var(--color-status-attention-soft)'
    default: return 'var(--color-panel)'
  }
}
/** 节点状态 → 文字色 */
function nodeTextColor(status: string, isCurrent: boolean): string {
  if (isCurrent) return 'var(--color-primary)'
  switch (status) {
    case 'done': return 'var(--color-status-done)'
    case 'skipped': return 'var(--color-ink-faint)' // 跳过：弱化文字
    case 'active': return 'var(--color-status-generating)'
    case 'failed': return 'var(--color-status-attention)'
    default: return 'var(--color-ink-faint)'
  }
}
/** 边框粗细 */
function nodeStrokeWidth(isCurrent: boolean, status: string): number {
  if (isCurrent) return 2.5
  return status === 'pending' ? 1.5 : 2
}
/** 边框是否虚线（skipped 用虚线表示"未执行"） */
function nodeStrokeDash(status: string): string {
  return status === 'skipped' ? '4 3' : 'none'
}

/* ---------- 节点详情面板 ---------- */
const selectedId = ref<string | null>(null)
const selectedNode = computed(() => {
  if (!props.graph || !selectedId.value) return null
  return props.graph.nodes.find((n) => n.id === selectedId.value) ?? null
})
/** 默认选中 current 节点 */
const effectiveSelected = computed(() => selectedNode.value ?? props.graph?.nodes.find((n) => n.id === props.graph?.current) ?? null)

/** 选中节点的出边（展示转移条件） */
const selectedOutEdges = computed(() => {
  if (!props.graph || !effectiveSelected.value) return []
  return props.graph.edges.filter((e) => e.from === effectiveSelected.value!.id)
})

/* ---------- 节点详情内容：memory 完整 output 优先，无则用脱敏 summary ---------- */
interface DetailEntry { key: string; value: string | number | boolean | null }

/**
 * 按节点类型从 memory.output 提取有价值的决策条目（白名单，与后端 extractNodeSummary 同构）。
 *
 * 为什么不直接展示 output 的所有字段？
 *   - 同名字段在不同节点语义不同（如 fetch.summary="取到12批数据" vs coder.summary="生成完毕"），
 *     全局字段映射表会错位（曾把 coder.summary 误标成"取数总结"）。
 *   - output 里有大量噪音（coder.summary/finish.committed 这种占位值），无脑全展示是信息污染。
 *   - 复杂对象（usage/dataSourcesUsed/inventory）需按语义格式化，而非 JSON 糊一行。
 * 所以按节点挑真正有决策价值的字段，与后端脱敏 summary 对齐但更完整（memory 是 output 全文）。
 */
function extractDetailFromOutput(nodeId: string, output: Record<string, unknown>): DetailEntry[] {
  const entries: DetailEntry[] = []
  const push = (key: string, value: string | number | boolean | null): void => {
    if (value !== '' && value !== null) entries.push({ key, value })
  }
  const o = output

  if (nodeId === 'planner' || nodeId === 'editCoder') {
    if (typeof o.analysis === 'string') push('需求理解', o.analysis)
    if (typeof o.answersSummary === 'string' && o.answersSummary) push('澄清确认', o.answersSummary)
    if (Array.isArray(o.attachments)) push('参考图', `${o.attachments.length} 张`)
    if (o.inventory && typeof o.inventory === 'object') {
      const inv = o.inventory as { panels?: unknown[]; kpis?: string[]; layout?: string; hasMap?: boolean; notes?: string }
      const parts: string[] = [`${inv.panels?.length ?? 0} 面板 / ${inv.kpis?.length ?? 0} 指标`]
      if (inv.layout) parts.push(`布局：${inv.layout}`)
      if (inv.hasMap) parts.push('含地图')
      push('精读清单', parts.join('，'))
      if (Array.isArray(inv.kpis) && inv.kpis.length > 0) push('指标清单', inv.kpis.join('、'))
      if (inv.notes) push('备注', inv.notes)
    }
  } else if (nodeId === 'match') {
    if (typeof o.layoutReason === 'string') push('匹配理由', o.layoutReason)
    if (Array.isArray(o.modules)) {
      const hit = o.modules.filter((m) => (m as { templateId?: unknown })?.templateId).length
      push('模块命中', `${hit}/${o.modules.length}`)
      const detail = o.modules
        .map((m) => { const mod = m as { role?: string; templateId?: string | null }; return `${mod.role ?? '?'}[${mod.templateId ? '模板' : '自定义'}]` })
        .join('、')
      if (detail) push('模块明细', detail)
    }
  } else if (nodeId === 'fetch') {
    if (typeof o.summary === 'string') push('取数总结', o.summary)
    if (Array.isArray(o.usage) && o.usage.length > 0) {
      push('数据用途映射', o.usage.map((u) => { const x = u as { purpose?: string; panel?: string }; return `${x.purpose ?? '?'}→${x.panel ?? '?'}` }).join('；'))
    }
    if (Array.isArray(o.dataSourcesUsed) && o.dataSourcesUsed.length > 0) {
      push('数据来源', o.dataSourcesUsed.map((d) => { const x = d as { purpose?: string; rows?: number }; return `${x.purpose ?? '?'}：${x.rows ?? 0} 行` }).join('；'))
    }
  } else if (nodeId === 'coder' || nodeId === 'editCoder') {
    // coder 是执行节点不是决策节点：output 只有占位 summary（无价值），有价值的是产物 HTML（字节数）。
    // HTML 全文在预览区看，决策面板只显示字节数。无 HTML 时该节点无条目（前端显示"该节点无决策内容"）。
    // 注：HTML 字节数需从 refs 读，但 memory.refs.html 是文件名引用，字节数在运行态才有；版本态 coder 不展示此项。
  } else if (nodeId === 'check' || nodeId === 'editCheck') {
    const ids = Array.isArray(o.issueIds) ? (o.issueIds as Array<{ title?: string; detail?: string }>) : []
    push('检查结果', ids.length > 0 ? `发现 ${ids.length} 个问题` : '通过')
    if (ids.length > 0) push('问题清单', ids.map((x) => `${x.title ?? '?'}${x.detail ? `（${x.detail}）` : ''}`).join('\n'))
  } else if (nodeId === 'repair' || nodeId === 'editRepair') {
    if (typeof o.attempt === 'number') push('第几次修复', o.attempt)
    if (typeof o.fixed === 'boolean') push('是否修好', o.fixed)
    if (Array.isArray(o.remainingIssues)) push('剩余问题', (o.remainingIssues as string[]).length)
  } else if (nodeId === 'finish' || nodeId === 'editFinish') {
    if (o.committed === true) push('已提交', true)
  }
  return entries
}

/** 节点详情条目：有 memory 时按节点白名单提取完整决策，否则用脱敏 summary 兜底 */
const selectedDetail = computed<DetailEntry[]>(() => {
  const node = effectiveSelected.value
  if (!node) return []
  // 优先：memory 的完整 output（按节点白名单提取，避免字段错位/噪音）
  const output = props.memory?.nodes?.[node.id]?.output
  if (output && Object.keys(output).length > 0) {
    const entries = extractDetailFromOutput(node.id, output)
    if (entries.length > 0) return entries
  }
  // 兜底：脱敏 summary（旧版本无 memory / 运行态时）
  const summary = node.summary ?? {}
  return Object.entries(summary).map(([k, v]) => ({ key: k, value: v }))
})

/** 详情来源标记（用于 UI 提示：完整/摘要）。
 *  只有当详情条目确实来自 memory 白名单提取（非兜底 summary）时才标"完整决策"。
 *  coder 等节点虽有 output 但白名单提取为空（无决策价值），不标"完整"，避免误导。 */
const detailIsFull = computed(() => {
  const node = effectiveSelected.value
  if (!node) return false
  const output = props.memory?.nodes?.[node.id]?.output
  if (!output || Object.keys(output).length === 0) return false
  // 白名单提取非空才算完整（coder 等无决策节点提取为空 → 不标）
  return extractDetailFromOutput(node.id, output).length > 0
})

/** 当前指针节点名（模板里 find 会被 TS 判 null，抽出来更稳） */
const currentNodeName = computed(() => {
  if (!props.graph?.current) return ''
  return props.graph.nodes.find((n) => n.id === props.graph!.current)?.name ?? props.graph.current
})

function selectNode(id: string): void {
  selectedId.value = selectedId.value === id ? null : id
}

/** 摘要值格式化 */
function fmtVal(v: string | number | boolean | null): string {
  if (v === null) return '—'
  if (typeof v === 'boolean') return v ? '是' : '否'
  return String(v)
}

/* ---------- 长文本展开/折叠（决策全文可读，不挤在一行） ---------- */
/** 判断一个摘要值是否"长文本"（多行 或 超过阈值），需用展开/折叠渲染 */
const LONG_THRESHOLD = 60
function isLongValue(v: string | number | boolean | null): boolean {
  if (typeof v !== 'string') return false
  return v.length > LONG_THRESHOLD || v.includes('\n')
}
/** 长文本的折叠态预览（首行/前若干字 + 字数提示） */
function previewOf(v: string): string {
  const firstLine = v.split('\n')[0]
  if (firstLine.length <= LONG_THRESHOLD) return firstLine
  return firstLine.slice(0, LONG_THRESHOLD) + '…'
}
/** 展开状态：按"节点id+字段名"记录，避免多节点共用一个开关 */
const expandedKeys = ref<Set<string>>(new Set())
function toggleExpand(key: string): void {
  if (expandedKeys.value.has(key)) expandedKeys.value.delete(key)
  else expandedKeys.value.add(key)
  // 触发响应式更新（Set 的增删不是响应式的）
  expandedKeys.value = new Set(expandedKeys.value)
}
</script>

<template>
  <div v-if="!graph" class="mt-8 text-center text-sm leading-6 text-ink-faint">
    还没有流程数据<br />发起一个大屏任务后，这里会显示 Loop 流程图
  </div>

  <div v-else class="flex flex-col gap-3">
    <!-- 指针/挂起状态条 -->
    <div v-if="graph.awaiting" class="rounded-control bg-status-attention-soft px-3 py-2 text-xs text-status-attention">
      ⏸ 已挂起：{{ graph.awaiting }}（等人处理）
    </div>
    <div v-else-if="graph.current" class="text-xs text-ink-faint">
      当前执行：<span class="font-medium text-primary">{{ currentNodeName }}</span>
    </div>

    <!-- SVG 流程图 -->
    <div class="overflow-x-auto rounded-control border border-line bg-panel/50 p-2">
      <svg viewBox="0 0 580 300" class="w-full min-w-[480px]" style="max-height: 280px">
        <defs>
          <!-- 箭头标记：活跃（主题色） -->
          <marker id="arrow-active" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--color-primary)" />
          </marker>
          <!-- 箭头标记：非活跃（灰） -->
          <marker id="arrow-idle" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 0 L 10 5 L 0 10 z" fill="var(--color-line-strong)" />
          </marker>
        </defs>

        <!-- 边（先画，在节点下层） -->
        <g v-for="e in edges" :key="e.id">
          <path
            :d="e.d"
            fill="none"
            :stroke="e.active ? 'var(--color-primary)' : 'var(--color-line-strong)'"
            :stroke-width="e.active ? 2 : 1.2"
            :stroke-dasharray="e.active ? 'none' : '4 3'"
            :marker-end="e.active ? 'url(#arrow-active)' : 'url(#arrow-idle)'"
          />
          <!-- guard 标签（check 的分叉边） -->
          <text
            v-if="e.guard"
            :x="e.labelX" :y="e.labelY"
            fill="var(--color-ink-faint)"
            font-size="9"
            text-anchor="middle"
          >guard:{{ e.guard }}</text>
        </g>

        <!-- 节点框 -->
        <g
          v-for="n in graph.nodes"
          :key="n.id"
          class="cursor-pointer"
          @click="selectNode(n.id)"
        >
          <rect
            :x="boxPos(n.id).x" :y="boxPos(n.id).y"
            :width="NODE_W" :height="NODE_H" rx="6"
            :fill="nodeFill(n.status)"
            :stroke="nodeStroke(n.status, n.id === graph.current)"
            :stroke-width="nodeStrokeWidth(n.id === graph.current, n.status)"
            :stroke-dasharray="nodeStrokeDash(n.status)"
          />
          <!-- 当前指针标记小圆点 -->
          <circle
            v-if="n.id === graph.current"
            :cx="boxPos(n.id).x + NODE_W - 6" :cy="boxPos(n.id).y + 6" r="2.5"
            fill="var(--color-primary)"
          >
            <animate attributeName="opacity" values="1;0.3;1" dur="1.2s" repeatCount="indefinite" />
          </circle>
          <!-- 节点名 -->
          <text
            :x="POS[n.id]?.cx ?? 260" :y="(POS[n.id]?.cy ?? 160) + 4"
            :fill="nodeTextColor(n.status, n.id === graph.current)"
            :font-weight="n.id === graph.current ? 600 : 400"
            text-anchor="middle"
            style="font-size: 11px"
          >{{ n.name }}</text>
        </g>
      </svg>
    </div>

    <!-- 图例 -->
    <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-ink-faint">
      <span class="flex items-center gap-1"><span class="inline-block h-2 w-3 border-2 border-status-done" />已完成</span>
      <span class="flex items-center gap-1"><span class="inline-block h-2 w-3 border-2 border-status-generating" />进行中</span>
      <span class="flex items-center gap-1"><span class="inline-block h-2 w-3 border-[1.5px] border-line-strong" />未开始</span>
      <span class="flex items-center gap-1"><span class="inline-block h-2 w-3 border-2 border-dashed border-line-strong" />已跳过</span>
      <span class="flex items-center gap-1"><span class="inline-block h-2.5 w-3 border-t-2 border-primary" />走过的边</span>
      <span class="flex items-center gap-1"><span class="inline-block h-2.5 w-3 border-t border-dashed border-line-strong" />未走的边</span>
    </div>

    <!-- 节点决策详情（点击节点选中后展示） -->
    <div v-if="effectiveSelected" class="rounded-control border border-line bg-panel p-3">
      <p class="mb-2 flex items-center gap-1.5 text-sm font-medium text-ink">
        {{ effectiveSelected.name }}
        <span
          class="rounded px-1.5 py-0.5 text-[10px]"
          :class="{
            'bg-status-done-soft text-status-done': effectiveSelected.status === 'done',
            'bg-primary-soft text-status-generating': effectiveSelected.status === 'active',
            'bg-status-attention-soft text-status-attention': effectiveSelected.status === 'failed',
            'bg-line text-ink-faint': effectiveSelected.status === 'skipped' || effectiveSelected.status === 'pending'
          }"
        >{{ effectiveSelected.status === 'skipped' ? '已跳过' : effectiveSelected.status === 'pending' ? '未开始' : effectiveSelected.status === 'done' ? '已完成' : effectiveSelected.status === 'active' ? '进行中' : '失败' }}</span>
        <span v-if="effectiveSelected.id === graph.current" class="text-[10px] text-primary">● 当前指针</span>
        <span v-if="detailIsFull" class="rounded bg-primary-soft px-1.5 py-0.5 text-[10px] text-primary">完整决策</span>
        <span v-else-if="Object.keys(effectiveSelected.summary).length > 0" class="text-[10px] text-ink-faint">摘要</span>
      </p>

      <dl v-if="selectedDetail.length > 0" class="flex flex-col gap-1.5">
        <div v-for="entry in selectedDetail" :key="entry.key" class="text-xs leading-5">
          <div class="flex items-start gap-2">
            <dt class="shrink-0 text-ink-faint">{{ entry.key }}</dt>
            <!-- 长文本：折叠态显示预览，点击展开看全文；短文本：直接显示 -->
            <dd
              v-if="isLongValue(entry.value)"
              class="min-w-0 flex-1 cursor-pointer text-ink-secondary transition-colors hover:text-primary"
              @click="toggleExpand(`${effectiveSelected.id}:${entry.key}`)"
            >
              <span v-if="!expandedKeys.has(`${effectiveSelected.id}:${entry.key}`)" class="break-all">
                {{ previewOf(String(entry.value)) }}
                <span class="whitespace-nowrap text-[10px] text-ink-faint">（{{ String(entry.value).length }} 字 · 展开）</span>
              </span>
              <span v-else class="block whitespace-pre-wrap break-all">{{ String(entry.value) }}
                <span class="text-[10px] text-ink-faint">（收起）</span>
              </span>
            </dd>
            <dd v-else class="min-w-0 break-all text-ink-secondary">{{ fmtVal(entry.value) }}</dd>
          </div>
        </div>
      </dl>
      <p v-else class="text-xs text-ink-faint">该节点尚未产出（等待执行）</p>

      <!-- 该节点的出边/转移条件 -->
      <div v-if="selectedOutEdges.length > 0" class="mt-2 border-t border-line pt-2">
        <p class="mb-1 text-[10px] text-ink-faint">转移条件（出边）</p>
        <ul class="flex flex-col gap-0.5">
          <li
            v-for="(e, ei) in selectedOutEdges"
            :key="ei"
            class="flex items-center gap-1 text-[11px] text-ink-faint"
          >
            <span>→ {{ graph.nodes.find(n => n.id === e.to)?.name ?? e.to }}</span>
            <span v-if="e.guard" class="rounded bg-line px-1 text-[10px]">guard: {{ e.guard }}</span>
          </li>
        </ul>
      </div>
    </div>
  </div>
</template>
