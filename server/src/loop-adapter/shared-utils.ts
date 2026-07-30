/**
 * 共享工具函数 -- 从 orchestrator 提取的纯函数，供 loop-adapter 执行器复用。
 *
 * 这些函数不依赖 Runtime/ActiveRun 状态，是纯数据处理逻辑。
 */
import type { DataUseEntry } from '../wire'

/* ============================== 文本工具 ============================== */

export function truncate(text: string, max = 14): string {
  const t = text.trim()
  return t.length > max ? `${t.slice(0, max)}…` : t
}

/** 注入 prompt 前剥掉 http(s):// 开头的网址 */
export function stripUrls(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>)\]]+/gi, '（网址已省略）')
}

/** 按字节截断 UTF-8 文本 */
export function truncateBytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  return `${buf.subarray(0, maxBytes).toString('utf8')}\n…（数据太长，已截断）`
}

/** 按需求关键词挑封面 */
export function coverFor(text: string): string {
  if (/k8s|K8s|K8S|容器|集群|服务器|监控|运维/.test(text)) return '/covers/dash-k8s.png'
  if (/销售|营收|订单|业绩|门店|日报/.test(text)) return '/covers/dash-sales.png'
  if (/物流|车辆|运输|快递|仓储/.test(text)) return '/covers/dash-logistics.png'
  if (/能耗|用电|电力|能源|碳/.test(text)) return '/covers/dash-energy.png'
  return '/covers/dash-retail.png'
}

/* ============================== 确定性校验 ============================== */

export function validateHtml(html: string): string[] {
  const problems: string[] = []
  if (!/<html[\s>]/i.test(html)) problems.push('不是完整的网页（缺少 html 标签）')
  if (!/<\/body>/i.test(html)) problems.push('页面没写完（缺少 </body>，可能生成时被长度限制截断）')
  if (!/<\/html>/i.test(html)) problems.push('页面没写完（缺少 </html>，可能生成时被长度限制截断）')
  if (!/<body[\s>]/i.test(html)) problems.push('页面没有正文内容（缺少 body 标签）')
  if (html.length < 2048) problems.push('内容太少，不像一个完整的大屏页面')
  if (/(?:src|href)\s*=\s*["']\s*https?:\/\//i.test(html) || /url\(\s*["']?\s*https?:\/\//i.test(html))
    problems.push('引用了外部资源（大屏要求所有内容都写在一个文件里）')
  return problems
}

/** 确定性清洗：剥掉外部资源引用 */
export function sanitizeHtml(html: string): string {
  return html
    .replace(/(<(?:script|link|img|iframe|source)[^>]*?\s)(?:src|href)\s*=\s*["']\s*https?:\/\/[^"']*["']/gi, '$1data-removed-external=""')
    .replace(/url\(\s*["']?\s*https?:\/\/[^)"']*["']?\s*\)/gi, 'url(about:blank)')
}

/* ============================== 取数数据处理 ============================== */

/** 数据块截断上限 */
export const DATA_BLOCK_MAX_BYTES = Number(process.env.DATA_BLOCK_MAX_BYTES) || 8 * 1024

type NormalizedKind = 'metric' | 'records' | 'topology' | 'catalog' | 'raw'
interface NormalizedResult {
  kind: NormalizedKind
  rows?: unknown[]
  schema?: unknown
  meta?: unknown
  layers?: unknown
  catalog?: unknown[]
  raw?: string
}

export function normalizeToolResult(text: string, tool?: string): NormalizedResult {
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    return { kind: 'raw', raw: text }
  }
  if (data == null || typeof data !== 'object') {
    return { kind: 'raw', raw: text }
  }
  if (Array.isArray(data)) {
    return { kind: 'catalog', catalog: data }
  }
  const obj = data as Record<string, unknown>
  if ('error' in obj) return { kind: 'raw', raw: text }
  const rows = Array.isArray(obj.rows) ? obj.rows : undefined
  const schema = obj.schema
  const meta = obj.meta
  const layers = Array.isArray(obj.layers) ? obj.layers : undefined

  if (layers || tool === 'query_topology_data') {
    return { kind: 'topology', layers: layers ?? [] }
  }
  if (tool === 'query_records') {
    return { kind: 'records', rows: rows ?? [], schema }
  }
  if (tool === 'query_metric') {
    return { kind: 'metric', rows: rows ?? [], schema, meta }
  }
  if (rows && meta && typeof meta === 'object') return { kind: 'metric', rows, schema, meta }
  if (rows) return { kind: 'records', rows, schema }
  return { kind: 'raw', raw: text }
}

function countRows(norm: NormalizedResult): number {
  if (norm.kind === 'topology') {
    const layers = (norm.layers ?? []) as Array<{ nodes?: unknown[] }>
    return layers.reduce((sum, l) => sum + (Array.isArray(l?.nodes) ? l.nodes.length : 0), 0)
  }
  if (norm.kind === 'catalog') {
    return Array.isArray(norm.catalog) ? norm.catalog.length : 0
  }
  if (norm.kind === 'metric' || norm.kind === 'records') {
    return Array.isArray(norm.rows) ? norm.rows.length : 0
  }
  return 0
}

export function toDataUseEntry(
  sourceName: string,
  call: { tool: string; purpose: string },
  norm: NormalizedResult
): DataUseEntry {
  return {
    source: sourceName,
    tool: call.tool,
    purpose: call.purpose || call.tool,
    kind: norm.kind,
    rows: countRows(norm),
    status: norm.kind === 'raw' ? 'fallback_raw' : 'ok'
  }
}

export function toFailedEntry(sourceName: string, call: { tool: string; purpose: string }, error: string): DataUseEntry {
  return {
    source: sourceName,
    tool: call.tool,
    purpose: call.purpose || call.tool,
    kind: 'raw',
    rows: 0,
    status: 'failed',
    error: truncate(error, 80)
  }
}

/** 拼注入 Coder prompt 的数据块 */
export function buildDataBlock(
  results: Array<{ purpose: string; text: string; tool?: string }>
): string {
  const items = results.map((r) => {
    const norm = normalizeToolResult(r.text, r.tool)
    const purpose = norm.kind === 'raw' ? `⚠️非标准结构 ${r.purpose}` : r.purpose
    return { 用途: purpose, kind: norm.kind, 数据: norm }
  })
  const perItemMax = Math.max(1024, Math.floor(DATA_BLOCK_MAX_BYTES / Math.max(1, items.length)))
  const itemJsons = items.map((it) => {
    const json = stripUrls(JSON.stringify(it, null, 2))
    return truncateBytes(json, perItemMax)
  })
  const body = itemJsons.join(',\n')
  return `以下是从数据源取回的真实数据，已按结构归一，编写页面时必须直接使用其中的数值，不要自己编造：
- 每条数据是一个 JSON 对象，"用途"说明这块数据画什么，"kind"标明数据结构类型，"数据"是归一后的内容。
- kind=metric（指标）：数值在"数据.rows"数组里，每行一个对象，字段名见"数据.schema"；"数据.meta.default_chart"提示画什么图，"数据.meta.unit"是单位。
- kind=records（明细）：每行一条记录在"数据.rows"里，字段含义见"数据.schema"的 display。
- kind=topology（拓扑）：分层结构在"数据.layers"里，每个 node 的 name/status/metrics 必须照抄。
- kind=catalog（指标清单）：不是画图数据，id 供理解指标含义，不要当数值写进大屏。
- kind=raw（非标准）：用途带⚠️，原文在"数据.raw"里，按需提取，无法识别就改用示例数据并标注。
- 把真实数值直接写进 HTML，不要换成别的数字。数据里不会出现网址。
[
${body}
]`
}

/** 解析 list_metrics / list_models 返回的 {id, name, description} 列表 */
export function parseListItems(text: string): Array<{ id: string; name?: string; description?: string }> {
  let data: unknown
  try { data = JSON.parse(text) } catch { return [] }
  const arr = Array.isArray(data) ? data
    : Array.isArray((data as { items?: unknown[] })?.items) ? (data as { items: unknown[] }).items
    : Array.isArray((data as { metrics?: unknown[] })?.metrics) ? (data as { metrics: unknown[] }).metrics
    : Array.isArray((data as { models?: unknown[] })?.models) ? (data as { models: unknown[] }).models
    : []
  return arr
    .filter((x): x is Record<string, unknown> => !!x && typeof x === 'object' && typeof (x as { id?: unknown }).id === 'string')
    .map((x) => ({
      id: String(x.id),
      name: typeof x.name === 'string' ? x.name : undefined,
      description: typeof x.description === 'string' ? x.description : undefined
    }))
}

/** 从 dataBlock 提取"指标名=数值"的精简摘要（防照抄模板数字） */
export function extractDataSummary(dataBlock: string): string {
  if (!dataBlock) return ''
  const idx = dataBlock.lastIndexOf('\n[')
  if (idx < 0) return ''
  let partial = dataBlock.slice(idx).trim()
  try {
    const arr = JSON.parse(partial) as Array<{ 用途?: string; 数据?: { rows?: unknown[] } }>
    const lines = arr
      .filter((it) => Array.isArray(it.数据?.rows) && it.数据!.rows!.length > 0)
      .map((it) => {
        const row = it.数据!.rows![0] as Record<string, unknown>
        const fields = Object.entries(row)
          .filter(([, v]) => typeof v === 'number' || (typeof v === 'string' && /[\d.]/.test(v)))
          .map(([k, v]) => `${k}=${v}`)
          .join('、')
        return fields ? `${it.用途 ?? ''}：${fields}` : ''
      })
      .filter(Boolean)
    return lines.length > 0 ? lines.join('；') : ''
  } catch {
    return ''
  }
}
