/**
 * adapter.ts —— 把 defineFlow 装配的契约节点，翻译成 LangGraph StateGraph。
 *
 * 这是「契约核心 + LangGraph 适配」架构的核心：业务用 defineNode/defineFlow 定义节点
 * （引擎无关），本适配器自动把它装成 LangGraph 可执行的图。翻译规则（全部经 0.2.74 API 验证）：
 *
 *   节点：defineNode.execute → langgraph node function
 *     - 先跑 execute(resume=undefined)；若返回 suspend → 调 interrupt(payload)（策略A）
 *     - interrupt 在 resume 重入时把 Command.resume 值交还，届时用该值再跑 execute
 *     - done → serializeOutput 把 artifact 转引用，返回 channel 更新
 *     - failed → 抛错（LangGraph 无 failed 态）
 *
 *   边：edges + guards → addEdge / addConditionalEdges
 *     - 无 guard → addEdge
 *     - 有 guard → addConditionalEdges，router 读 state 调 guard
 *
 *   channel：每节点产出一个 Annotation channel（无 reducer = LastValue 覆盖语义）
 *
 * 节点名 mangling：加 'n_' 前缀规避「节点名≠channel 名」约束（已知坑，见 demos/langgraph/demo.ts）
 */
import { Annotation, StateGraph, START, END, interrupt } from '@langchain/langgraph'
import type { BaseCheckpointSaver } from '@langchain/langgraph-checkpoint'
import type { RunnableConfig } from '@langchain/core/runnables'
import {
  type FlowDefinition, type AnyNodeDefinition, type NodeContext,
  serializeOutput, type ArtifactWriter
} from '../core/contract.js'

/** 适配器运行时依赖：业务注入 artifact writer + deps 注入器 + 进度回调 */
export interface AdapterDeps {
  /** artifact 落盘器（铁律①：节点产物写文件系统） */
  artifactWriter: ArtifactWriter
  /** 按 nodeId 注入业务依赖（LLM/MCP/存储等）。节点 execute 的第 2 参 deps */
  depsForNode?: (nodeId: string) => unknown
  /** 进度回调（对应 NodeContext.report，发 SSE 用） */
  onProgress?: (nodeId: string, detail: string) => void
  /** 看门狗信号（可选；LangGraph 0.2 无 addNode timeout，用 RunnableConfig.signal） */
  signal?: AbortSignal
}

/** 编译后的图类型（langgraph CompiledStateGraph，宽类型导出） */
export type CompiledFlow = ReturnType<StateGraph<any, any>['compile']>

/** 节点名 mangling：规避 langgraph「节点名不能与 channel 重名」约束 */
function nodeName(id: string): string {
  return `n_${id}`
}

/**
 * 把 defineFlow 的图定义编译成 LangGraph 可执行图。
 *
 * @param flow defineFlow 返回的 FlowDefinition
 * @param checkpointer checkpointer（MemorySaver 内存 / FsCheckpointer 持久化）；挂起/恢复必需
 * @param deps 适配器运行时依赖（artifact writer 等）
 */
export function compileFlow(
  flow: FlowDefinition<string, any>,
  checkpointer: BaseCheckpointSaver,
  deps: AdapterDeps
): CompiledFlow {
  // ① 建 Annotation.Root：每个节点产出一个 channel（无 reducer = 覆盖语义）
  // Annotation<any>() 无参 = LastValue；用 as any 规避动态 schema 的字面量类型推导
  const channels: Record<string, any> = {}
  for (const node of flow.nodes) {
    channels[node.id] = Annotation<any>()
  }
  const GraphState = Annotation.Root(channels)

  // ② 建 StateGraph，逐节点 addNode
  const builder = new StateGraph(GraphState) as any  // any: 动态 schema 无法满足 StateGraph 的静态泛型
  for (const node of flow.nodes) {
    builder.addNode(nodeName(node.id), makeNodeFunction(node, deps))
  }

  // ③ 连边：找 START 的入口（无入边的节点）+ 翻译 edges
  const incomingIds = new Set(flow.edges.map((e) => e.to))
  for (const node of flow.nodes) {
    if (!incomingIds.has(node.id)) {
      builder.addEdge(START, nodeName(node.id))  // 入口节点
    }
  }

  // 按 from 分组：有 guard 的 from 用 addConditionalEdges，无 guard 的用 addEdge
  const edgesByFrom = new Map<string, typeof flow.edges[number][]>()
  for (const e of flow.edges) {
    if (!edgesByFrom.has(e.from)) edgesByFrom.set(e.from, [])
    edgesByFrom.get(e.from)!.push(e)
  }

  for (const [fromId, edges] of edgesByFrom) {
    const hasGuard = edges.some((e) => e.guard)
    if (!hasGuard) {
      // 无 guard：单条直连（契约里无 guard 的 from 应只有一条出边）
      const e = edges[0]
      builder.addEdge(nodeName(fromId), nodeName(e.to))
    } else {
      // 有 guard：addConditionalEdges，router 按 guard 选首条满足的边
      const mapping: Record<string, string> = {}
      for (const e of edges) {
        mapping[e.to] = nodeName(e.to)  // router 直接返回目标 id
      }
      const guards = flow.guards ?? {}
      builder.addConditionalEdges(
        nodeName(fromId),
        (state: Record<string, unknown>) => {
          for (const e of edges) {
            if (!e.guard) return e.to  // 无 guard = 兜底
            const guardFn = guards[e.guard]
            if (guardFn && guardFn(state)) return e.to
          }
          throw new Error(`节点 "${fromId}" 的所有 guard 都不满足，且无兜底边`)
        },
        mapping
      )
    }
  }

  // 找出口（无出边的节点）→ END
  const outgoingIds = new Set(flow.edges.map((e) => e.from))
  for (const node of flow.nodes) {
    if (!outgoingIds.has(node.id)) {
      builder.addEdge(nodeName(node.id), END)
    }
  }

  return builder.compile({ checkpointer }) as CompiledFlow
}

/**
 * 把 defineNode 的 execute 包装成 langgraph node function。
 *
 * 翻译逻辑（策略A，已在 demos/langgraph/demo.ts 的 plannerNode 验证）：
 *   1. 调 execute(ctx, deps, input, undefined) —— resume 先传 undefined
 *   2. 若返回 suspend → interrupt(payload) 抛 GraphInterrupt
 *      resume 重入时，interrupt 返回 Command.resume 的值，用该值再调 execute
 *   3. 若返回 done → serializeOutput 把 artifact 转引用，返回 { [nodeId]: channel }
 *   4. 若返回 failed → throw（langgraph 转 node 错误）
 */
function makeNodeFunction(node: AnyNodeDefinition, deps: AdapterDeps) {
  return async (state: Record<string, unknown>, config: RunnableConfig): Promise<Record<string, unknown>> => {
    const ctx: NodeContext = {
      graphOutputs: state,
      report: (detail: string) => deps.onProgress?.(node.id, detail),
      signal: deps.signal ?? new AbortController().signal
    }
    const nodeDeps = deps.depsForNode?.(node.id) ?? {}
    const input = state  // demo 简化：input = 整个 state（节点按需读自己的上游字段）

    // 第一次执行（resume=undefined）
    let result = await node.execute(ctx, nodeDeps, input, undefined)

    // 挂起：调 interrupt，resume 重入时拿值再跑一次
    if (result.kind === 'suspend') {
      // interrupt 抛 GraphInterrupt；resume 时该行返回 Command.resume 的值
      const resumeValue = interrupt(result.payload ?? { reason: result.reason })
      // 用 resume 值重跑 execute（这次 resume 非空，节点应返回 done）
      result = await node.execute(ctx, nodeDeps, input, resumeValue)
    }

    if (result.kind === 'failed') {
      throw result.error  // langgraph 转 node 错误态
    }

    if (result.kind !== 'done') {
      // 理论不可达（suspend 已处理，failed 已抛）；类型守卫兜底
      throw new Error(`节点 "${node.id}" 返回未知结果 kind`)
    }

    // done：serializeOutput 把 artifact 全文转路径引用（铁律①）
    const channel = await serializeOutput(node, result.output as Record<string, unknown>, deps.artifactWriter)
    return { [node.id]: channel }
  }
}
