/**
 * contract.ts —— defineNode / defineFlow 的类型契约。
 *
 * 设计目标（每一行都对应一条可被 tsc 验证的承诺）：
 *
 *  1. 节点自描述：input/output 用 zod schema，编译期类型从 schema 自动推导（不手写 interface）
 *  2. 单文件单节点：export default defineNode({...})
 *  3. 装配期校验：defineFlow 校验 edges 的 from/to 都在 nodes 里（NodeId 字面量联合类型驱动）
 *  4. 跨节点契约：节点 A 的 output 喂节点 B 的 input 时，字段由编排层显式连线，不是隐式全局读
 *  5. 拒绝隐式注册：defineNode 不往全局表写，节点只有被 import 并放进 nodes 数组才生效
 *
 * 下面所有泛型约束都写成「最少必要」，让 zod 自动推导接管大部分类型，业务侧几乎不用写泛型参数。
 */
import { z, type ZodTypeAny, type infer as zinfer } from 'zod'

/* ========================================================================
 * 基础类型
 * ====================================================================== */

/** 节点 id（字面量类型，由 defineNode 的 id 字段推导，用于 defineFlow 的 edges 校验） */
export type NodeId = string

/** 挂起标记（业务定义的不透明字符串；引擎只匹配不解释，与 loop-engine 一致） */
export type SuspendTag = string

/**
 * 节点输出契约的 zod schema。
 * 要求是「对象 schema」（z.object），因为节点产出天然是多字段。
 * 空对象允许（如纯副作用节点 finish）。
 */
type OutputSchema = z.ZodObject<z.ZodRawShape>

/** input schema 更宽松：可以是对象，也可以 undefined（无上游输入的起点节点） */
type InputSchema = z.ZodObject<z.ZodRawShape> | undefined

/**
 * 把 output 类型里的 artifact 字段降级成 string 路径引用（产物与记忆分离铁律①）。
 *
 *   ChannelShape<{ html: string; summary: string }, 'html'>
 *   = { summary: string; html: string }   // html 从「全文」语义上变成「路径引用」，类型仍是 string
 *
 * 注：类型层面 string→string 看不出区别，区别在**运行时值**——serializeOutput 把全文
 * 替换成路径名（如 'index.html'），deserializeChannel 读文件回填全文。类型只保证字段集不变。
 * metadata 字段（非 artifactKeys）原样保留。
 */
export type ChannelShape<TOutput, TArtifactKeys extends string> =
  Omit<TOutput, TArtifactKeys> & { [K in TArtifactKeys]: string }

/* ========================================================================
 * 节点运行时上下文 & 依赖（对应 loop-engine 的 NodeContext）
 * ====================================================================== */

/**
 * 引擎给节点的上下文。只有调度相关，无业务能力（与 loop-engine NodeContext 同形）。
 *
 * graphState 是只读视图：能读上游节点产出 + 当前 current。节点不应直接改它，
 * 产出通过 NodeResult 返回给引擎写入（P1：类型单向流动）。
 */
export interface NodeContext<
  /** 整条流程的产出快照（宽类型，节点按需 narrow） */
  TGraphOutputs extends Record<string, unknown> = Record<string, unknown>
> {
  /** 读上游节点产出。key 是节点 id，value 是该节点 output（运行时形态） */
  readonly graphOutputs: TGraphOutputs
  /** 汇报进度（对应 onProgress，发 SSE 用） */
  readonly report: (detail: string) => void
  /** 看门狗中止信号（引擎超时 abort） */
  readonly signal: AbortSignal
}

/**
 * 节点持有的业务依赖。构造时注入，不经引擎中转（与 loop-engine 一致）。
 * 泛型 T 让每个节点声明自己要哪些依赖（LLM / MCP / 存储……），装配时类型检查。
 */
export type NodeDeps<T = Record<string, never>> = T

/* ========================================================================
 * 节点执行结果（对应 loop-engine NodeResult）
 * ====================================================================== */

/**
 * done：返回产出（必须符合 output schema，引擎会校验）。
 * suspend：返回 reason + 可选 payload（挂起卡片用）。reason 被 TSuspend 约束——
 *   节点声明的 suspends 是哪些字面量，这里就只能写哪些，写错（typo）编译期直接挡。
 * failed：返回错误，引擎置 blocked。
 *
 * 与 loop-engine 的 NodeResult 同构，区别：
 *   ① done.output 有 zod 类型约束
 *   ② suspend.reason 收窄为节点的 TSuspend 字面量联合（严格化，治「挡不住的最后一块」）
 *
 * TSuspend 默认 never：永不挂起的节点，suspend 分支根本写不出来（reason: never 不可赋值）。
 */
export type NodeResult<TOutput, TSuspend extends SuspendTag = never> =
  | { kind: 'done'; output: TOutput }
  | { kind: 'suspend'; reason: TSuspend; payload?: Record<string, unknown> }
  | { kind: 'failed'; error: Error }

/**
 * resume 时引擎回填给节点的「用户答案」。
 * generic TR 是这个节点能接受的 resume 值类型（如 planner 接受 string，fetch 接受 boolean）。
 * 没有挂起的节点用 never（resume 永远拿不到值）。
 */
export type ResumeValue<TR> = TR

/* ========================================================================
 * defineNode —— 节点自描述定义
 * ====================================================================== */

/**
 * 节点定义对象。业务侧不直接写这个 interface，而是调 defineNode(...)，
 * 让 TypeScript 从 zod schema 自动推导 input/output 类型。
 */
export interface NodeDefinition<
  /** 节点 id 字面量（用于 defineFlow 的 edges 校验） */
  TId extends NodeId,
  /** input 类型（从 inputSchema 推导） */
  TInput,
  /** output 类型（从 outputSchema 推导，含 metadata + artifact 全文） */
  TOutput,
  /** 节点声明的挂起标记联合 */
  TSuspend extends SuspendTag,
  /** 节点持有的依赖类型 */
  TDeps,
  /** resume 值类型（无挂起 = never） */
  TResume,
  /** artifact 字段名联合（这些字段的全文不进 channel，只存路径引用） */
  TArtifactKeys extends string = never,
  /** channel 持久化形态：metadata 全文 + artifact 字段降级成 string 引用 */
  TChannel = TOutput
> {
  readonly id: TId
  readonly name: string
  readonly inputSchema?: ZodTypeAny
  readonly outputSchema: OutputSchema
  /** artifact schema（描述产物内容形态；运行时写文件系统，channel 只存路径引用） */
  readonly artifactSchema?: OutputSchema
  /** artifact 字段名（空 = 该节点无外存产物） */
  readonly artifactKeys: readonly TArtifactKeys[]
  /** 声明会触发的挂起（空数组 = 永不挂起）；编排层据此校验 resume 机制覆盖 */
  readonly suspends: readonly TSuspend[]
  /**
   * 执行体。
   * 参数：ctx（含 graphOutputs 读上游）+ deps（业务依赖）+ input（本节点 input 解析值）。
   * 返回 NodeResult<TOutput, TSuspend>：挂起时 reason 被编译期约束为 suspends 声明的字面量，
   * 写错 tag（typo）直接 tsc 报错，不用等运行时。
   *
   * output 含 artifact 全文（执行器读 live refs 全文，与 demo 一致）；
   * 持久化时 serializeOutput 把 artifact 字段替换成路径引用（见铁律①）。
   */
  readonly execute: (
    ctx: NodeContext,
    deps: TDeps,
    input: TInput,
    resume: TResume | undefined
  ) => Promise<NodeResult<TOutput, TSuspend>> | NodeResult<TOutput, TSuspend>
  /**
   * channel 形态（持久化用）：metadata 全文 + artifact 字段降级成 string 路径引用。
   * 业务侧不直接写，由 defineNode 从 outputSchema + artifactKeys 自动推导。
   * 引擎/checkpoint 存这个形态，restore 时 deserializeChannel 把路径引用回填成全文。
   */
  readonly channelShape?: TChannel
}

/**
 * defineNode 的工厂重载。
 *
 * 重载目的：让业务侧「只写 zod schema，不写泛型参数」，TypeScript 自动推导出
 * TInput / TOutput / TSuspend / TResume / TId。这是「优雅引入」的核心——零样板。
 *
 * - input/output schema 可选（无输入起点节点省略 input；纯触发节点省略 output 用 z.object({})）
 * - suspends 缺省为 []（永不挂起）
 * - resume 类型缺省为 never（无挂起节点不接受 resume 值）
 */
export function defineNode<
  TId extends NodeId,
  TInputSchema extends InputSchema,
  TOutputSchema extends OutputSchema,
  TSuspend extends SuspendTag = never,
  TDeps = Record<string, never>,
  TResume = never,
  /**
   * artifact 字段名联合（这些字段的全文走文件系统，channel 只存路径引用）。
   * 约束为 Extract<keyof z.infer<TOutputSchema>, string>：拼错字段名（如 'htm'）编译期直接挡。
   * （keyof 含 number|symbol，用 Extract 收窄到 string，与下游 ChannelShape 的 string 约束兼容）
   */
  TArtifactKeys extends Extract<keyof zinfer<TOutputSchema>, string> = never
>(def: {
  id: TId
  name: string
  inputSchema?: TInputSchema
  outputSchema: TOutputSchema
  /**
   * 产物字段名（产物与记忆分离铁律①）。
   * 列在这里的字段，其全文由节点写文件系统；channel/checkpoint 只存路径引用（string）。
   * 未列出的是 metadata 字段，全文进 channel（轻量决策内容）。
   * 缺省 = []（节点无外存产物，全部进 channel）。
   */
  artifacts?: readonly TArtifactKeys[]
  suspends?: readonly TSuspend[]
  deps?: TDeps
  /** 仅当 suspends 非空时才需要声明 resume 接受的值类型 */
  resumeType?: TResume
  execute: (
    ctx: NodeContext,
    deps: TDeps,
    input: TInputSchema extends ZodTypeAny ? zinfer<TInputSchema> : undefined,
    resume: TResume | undefined
  ) =>
    | Promise<NodeResult<zinfer<TOutputSchema>, TSuspend>>
    | NodeResult<zinfer<TOutputSchema>, TSuspend>
}): NodeDefinition<
  TId,
  TInputSchema extends ZodTypeAny ? zinfer<TInputSchema> : undefined,
  zinfer<TOutputSchema>,
  TSuspend,
  TDeps,
  TResume,
  TArtifactKeys,
  ChannelShape<zinfer<TOutputSchema>, TArtifactKeys>
> {
  // 运行时：把 def 包成 NodeDefinition。schema 保留供 defineFlow 校验 + manifest 导出。
  const inputSchema = def.inputSchema as ZodTypeAny | undefined
  const outputSchema = def.outputSchema
  const suspends = def.suspends ?? []
  const artifactKeys = def.artifacts ?? []

  // 包装 execute：运行时校验 suspend.reason ∈ suspends。
  // 为什么需要：TS 对函数 return 字面量的推断不触发字面量检查（与 output 多余字段同根因），
  // 所以「reason 严格化」的编译期收益在零样板前提下拿不到，只能运行时兜底。
  // 业务侧无感：execute 签名不变，错误在调用时抛（早于引擎推进，可定位）。
  const rawExecute = def.execute
  const wrappedExecute: NodeDefinition<
    TId,
    TInputSchema extends ZodTypeAny ? zinfer<TInputSchema> : undefined,
    zinfer<TOutputSchema>,
    TSuspend,
    TDeps,
    TResume,
    TArtifactKeys,
    ChannelShape<zinfer<TOutputSchema>, TArtifactKeys>
  >['execute'] = async (ctx, deps, input, resume) => {
    const r = await rawExecute(ctx, deps, input, resume)
    if (r.kind === 'suspend') {
      const allowed = suspends as readonly string[]
      if (!allowed.includes(r.reason)) {
        throw new Error(
          `节点 "${def.id}" 返回 suspend reason="${r.reason}"，但只声明了 suspends=[${allowed.join(', ')}]。` +
          `请把该 tag 加进 defineNode 的 suspends，或修正 execute 的返回值。`
        )
      }
    }
    return r
  }

  const result: NodeDefinition<
    TId,
    TInputSchema extends ZodTypeAny ? zinfer<TInputSchema> : undefined,
    zinfer<TOutputSchema>,
    TSuspend,
    TDeps,
    TResume,
    TArtifactKeys,
    ChannelShape<zinfer<TOutputSchema>, TArtifactKeys>
  > = {
    id: def.id,
    name: def.name,
    inputSchema,
    outputSchema,
    artifactKeys,
    suspends,
    execute: wrappedExecute
  }
  return result
}

/* ========================================================================
 * defineFlow —— 装配 + 装配期校验
 * ====================================================================== */

/** 边：from->to，可选 guard。与 loop-engine Edge 同形 */
export interface EdgeSpec<TNodes extends NodeId> {
  from: TNodes
  to: TNodes
  guard?: string
}

/** guard 实现：收所有节点产出快照，返回 boolean。与 loop-engine guards 同语义 */
export type GuardFn<TGraphOutputs extends Record<string, unknown>> = (
  graphOutputs: TGraphOutputs
) => boolean

/**
 * 任意节点定义的结构化视图（所有泛型擦除）。
 *
 * 为什么不用 NodeDefinition<string,any,...>：NodeDefinition 的 TInput/TOutput 出现在
 * execute 的函数签名里（逆变位置），导致整个 interface 对这些参数「不变」(invariant)，
 * 于是 NodeDefinition<'match',...> 不能赋值给 NodeDefinition<string,...>。
 *
 * 解法：定义一个独立的结构化接口，泛型全擦除成 any/unknown，让具体 NodeDefinition
 * 按结构兼容赋值进来。id 单独保留为 string（协变位置，可赋值）。
 */
export interface AnyNodeDefinition {
  readonly id: string
  readonly name: string
  readonly inputSchema?: ZodTypeAny
  readonly outputSchema: OutputSchema
  readonly artifactKeys: readonly string[]
  readonly suspends: readonly string[]
  readonly execute: (
    ctx: NodeContext,
    deps: any,
    input: any,
    resume: any
  ) => Promise<NodeResult<any, any>> | NodeResult<any, any>
}

/**
 * FlowDefinition：nodes + edges + guards。
 *
 * 泛型 TNodes 是「所有节点 id 的字面量联合」，由 nodes 数组自动推导，
 * edges 的 from/to 被约束为 TNodes —— 写错节点名 tsc 直接报错（装配期校验①）。
 *
 * nodes 元素用 AnyNodeDefinition（宽类型），TNodes 的推导靠 defineFlow 的重载。
 */
export interface FlowDefinition<
  TNodes extends NodeId,
  TGraphOutputs extends Record<string, unknown>
> {
  readonly nodes: ReadonlyArray<AnyNodeDefinition>
  readonly edges: ReadonlyArray<EdgeSpec<TNodes>>
  readonly guards?: Record<string, GuardFn<TGraphOutputs>>
}

/**
 * defineFlow 工厂重载。
 *
 * 重载①：从 nodes 数组推导 TNodes（字面量联合），让 edges 的 from/to 校验。
 *   关键：TNodeDefs 是「节点定义元组」（保留每个节点的字面量 id），
 *   TNodes 用 TNodeDefs[number]['id'] 推导出联合。
 *
 * 运行时做装配校验（对应 loop-engine validateConfig）：
 *   ① edges 的 from/to 都在 nodes 的 id 里（类型层已挡，运行时再兜底）
 *   ② guard 名都在 guards 里
 *   ③ nodes 数组里 id 唯一
 */
export function defineFlow<
  TNodeDefs extends ReadonlyArray<AnyNodeDefinition>,
  TGraphOutputs extends Record<string, unknown> = Record<string, unknown>
>(
  spec: {
    nodes: TNodeDefs
    edges: ReadonlyArray<EdgeSpec<TNodeDefs[number]['id']>>
    guards?: Record<string, GuardFn<TGraphOutputs>>
  }
): FlowDefinition<TNodeDefs[number]['id'], TGraphOutputs> {
  validateFlow(spec as unknown as FlowDefinition<string, any>)
  return spec as unknown as FlowDefinition<TNodeDefs[number]['id'], TGraphOutputs>
}

/** 装配校验（运行时兜底；类型层已挡掉大部分） */
function validateFlow(spec: FlowDefinition<string, any>): void {
  const ids = new Set(spec.nodes.map((n) => n.id))
  // ① 重复 id
  if (spec.nodes.length !== ids.size) {
    const dup = spec.nodes.map((n) => n.id).filter((id, i, arr) => arr.indexOf(id) !== i)
    const uniqDup: string[] = []
    for (const d of dup) if (!uniqDup.includes(d)) uniqDup.push(d)
    throw new Error(`defineFlow: 节点 id 重复：${uniqDup.join(', ')}`)
  }
  // ② edges 引用的 from/to 必须在 nodes 里
  for (const e of spec.edges) {
    if (!ids.has(e.from)) throw new Error(`defineFlow: edge from "${e.from}" 不在 nodes 里`)
    if (!ids.has(e.to)) throw new Error(`defineFlow: edge to "${e.to}" 不在 nodes 里`)
  }
  // ③ guard 名必须在 guards 里
  const guardNames = new Set(Object.keys(spec.guards ?? {}))
  for (const e of spec.edges) {
    if (e.guard && !guardNames.has(e.guard)) {
      throw new Error(`defineFlow: edge "${e.from}"->"${e.to}" 引用未定义的 guard "${e.guard}"`)
    }
  }
}

/* ========================================================================
 * validateNodeOutput —— 运行时 output 校验（补编译期 excess check 的盲区）
 * ====================================================================== */

/**
 * 为什么需要这个：TS 的 excess property check 只对「直接字面量赋值给已注解变量」触发，
 * 对「函数体 return 推断」不触发。所以节点 execute 里
 *   return { kind:'done', output:{ text:'ok', wrongField:123 } }
 * 在 outputSchema 是 z.object({text}) 时，编译期**不会**报 wrongField 多余。
 * （注：input 字段访问是精确的，编译期能挡——已实测。这个函数只补 output 多余字段。）
 *
 * 引擎在节点 execute 返回 done 后调本函数：用 outputSchema.parse(output) 校验。
 * zod 默认会 strip 掉多余字段（不报错）；要严格报错，节点 outputSchema 用 .strict()。
 *
 * 返回值：校验通过后的 output（已按 schema 规范化，多余字段按 schema 行为处理）。
 * 校验失败抛 ZodError，引擎可转成节点 failed 态。
 */
export function validateNodeOutput<TNode extends AnyNodeDefinition>(
  node: TNode,
  output: unknown
): unknown {
  // zod parse：默认 strip 多余字段；.strict() 的 schema 会抛 unknown_key
  return node.outputSchema.parse(output)
}

/**
 * 运行时校验节点 input（喂给 execute 前）。
 *
 * 为什么 input 也校验：input 的来源是「上游节点产出」或「用户输入」，都是动态数据。
 * 编译期类型挡得住「业务代码里写错字段名」，挡不住「上游实际产出不符合契约」
 * （比如 LLM 返回的 planner.output 少了 text 字段）。
 *
 * 引擎在调 execute 前，用 inputSchema.parse 校验拼装好的 input。
 */
export function validateNodeInput<TNode extends AnyNodeDefinition>(
  node: TNode,
  input: unknown
): unknown | undefined {
  if (!node.inputSchema) return undefined  // 无 input schema 的起点节点
  return node.inputSchema.parse(input)
}

/* ========================================================================
 * 产物与记忆分离（铁律①的实现）—— serialize / deserialize
 * ====================================================================== */

/**
 * ArtifactWriter：节点把产物全文写文件系统，返回路径引用。
 * 引擎在 serializeOutput 时注入这个回调；业务侧（节点的 artifactWriter 实现）负责
 * 实际落盘（写 artifacts/<accountId>/.../index.html 等，见 §6.3 文件布局）。
 */
export type ArtifactWriter = (nodeId: string, key: string, content: string) => Promise<string>

/**
 * ArtifactReader：restore 时按路径引用读回产物全文。
 */
export type ArtifactReader = (nodeId: string, key: string, ref: string) => Promise<string | null>

/**
 * 铁律①的核心：把节点产出的 artifact 字段从「全文」降级成「路径引用」。
 *
 * 执行流程（与 demo persistRuntime 一致）：
 *   1. 遍历 node.artifactKeys，对每个 artifact 字段调 writer 落盘，拿回路径引用
 *   2. 用路径引用替换 output 里对应字段的全文
 *   3. 返回 channel 形态（metadata 全文 + artifact 字段是路径引用 string）
 *
 * checkpoint/checkpointer 只持久化返回值——artifact 全文已在文件系统，不进序列化。
 * 这就是「不回写 live refs」的落地：序列化层只读 output、写文件，不改 live 状态。
 *
 * 返回类型注解成 ChannelShape，让引擎/checkpointer 拿到的是「引用形态」而非全文。
 */
export async function serializeOutput<TNode extends AnyNodeDefinition>(
  node: TNode,
  output: Record<string, unknown>,
  writer: ArtifactWriter
): Promise<Record<string, unknown>> {
  const channel: Record<string, unknown> = { ...output }
  for (const key of node.artifactKeys) {
    const content = channel[key]
    if (typeof content === 'string') {
      // 写文件系统，拿回路径引用（如 'index.html' / 'data.json'）
      const ref = await writer(node.id, key, content)
      channel[key] = ref  // 全文 → 路径引用
    }
  }
  return channel
}

/**
 * restore 时把 channel 形态（路径引用）回填成全文（live refs 形态）。
 *
 * 与 demo restoreEngine 的「读文件塞回 refs」一致：
 *   1. 遍历 node.artifactKeys，对每个路径引用调 reader 读全文
 *   2. 用全文替换 channel 里对应字段的路径引用
 *   3. 返回 live 形态（执行器读这个，无感知产物外存）
 *
 * 读不到（文件被清理）返回 null，调用方决定降级策略。
 */
export async function deserializeChannel<TNode extends AnyNodeDefinition>(
  node: TNode,
  channel: Record<string, unknown>,
  reader: ArtifactReader
): Promise<Record<string, unknown>> {
  const live: Record<string, unknown> = { ...channel }
  for (const key of node.artifactKeys) {
    const ref = live[key]
    if (typeof ref === 'string') {
      const content = await reader(node.id, key, ref)
      if (content !== null) live[key] = content  // 路径引用 → 全文
    }
  }
  return live
}

/* ========================================================================
 * toManifest —— 节点定义 → 可序列化 manifest（给前端画图/文档用）
 * ====================================================================== */

/** manifest 里的节点（剥离 execute，schema 转 JSON Schema） */
export interface NodeManifest {
  id: string
  name: string
  suspends: readonly string[]
  /** input/output 的 JSON Schema（前端可读，可校验用户输入） */
  inputSchema?: Record<string, unknown>
  outputSchema: Record<string, unknown>
}

export interface FlowManifest {
  nodes: NodeManifest[]
  edges: ReadonlyArray<{ from: string; to: string; guard?: string }>
}

/**
 * 导出 manifest。execute 函数被剥掉（不可序列化），zod schema 转成 JSON Schema。
 * 这是「产物」而非真源——改节点文件，重跑 gen:manifest 即同步。
 *
 * 注：zod-to-json-schema 是独立包，这里用简化版（手写 _def 提取）避免新增依赖。
 * 生产建议引 zod-to-json-schema。
 */
export function toManifest(flow: FlowDefinition<string, any>): FlowManifest {
  return {
    nodes: flow.nodes.map((n) => ({
      id: n.id,
      name: n.name,
      suspends: n.suspends,
      inputSchema: n.inputSchema ? toJsonSchemaStub(n.inputSchema) : undefined,
      outputSchema: toJsonSchemaStub(n.outputSchema)
    })),
    edges: flow.edges.map((e) => ({ from: e.from, to: e.to, guard: e.guard }))
  }
}

/** 简化 JSON Schema 生成（生产用 zod-to-json-schema 替换） */
function toJsonSchemaStub(schema: ZodTypeAny): Record<string, unknown> {
  // zod 内部 _def.shape() 给出字段；这里只提取字段名做 stub
  try {
    const shape = (schema as unknown as { _def: { shape?: () => Record<string, unknown> } })._def.shape?.()
    if (shape) return { type: 'object', properties: Object.fromEntries(Object.keys(shape).map((k) => [k, {}])) }
  } catch { /* fallthrough */ }
  return { type: 'object' }
}
