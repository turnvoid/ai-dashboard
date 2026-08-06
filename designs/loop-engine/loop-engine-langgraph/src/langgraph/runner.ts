/**
 * runner.ts —— 流程驱动封装。把 langgraph 的 invoke + getState + Command resume
 * 三步收进一个 runFlow API，对应 demos/run-langgraph.ts 的 runner 逻辑（泛化）。
 *
 * 用法：
 *   const graph = compileFlow(flow, checkpointer, deps)
 *   // 首次跑
 *   const r1 = await runFlow(graph, { threadId: 'session-1' })
 *   if (r1.suspended) { /* 展示挂起卡片，等用户答 *\/ }
 *   // resume（带用户答案）
 *   const r2 = await runFlow(graph, { threadId: 'session-1', resume: userAnswer })
 */
import { Command, type StateSnapshot } from '@langchain/langgraph'
import type { CompiledFlow } from './adapter.js'

export interface RunFlowOptions {
  /** checkpointer 的 thread_id（会话标识；同 thread_id 可跨实例 restore） */
  threadId: string
  /** resume 值（用户答案）；首次跑不传，挂起后续跑传 */
  resume?: unknown
  /** 可选：覆盖默认 config */
  config?: Record<string, unknown>
}

export interface RunFlowResult {
  /** 流程是否完成（state.next 为空） */
  done: boolean
  /** 是否挂起（state.next 非空 = 有节点被 interrupt 拦住） */
  suspended: boolean
  /** langgraph state 快照（含 values/next/tasks；tasks[].interrupts[].value 是挂起 payload） */
  snapshot: StateSnapshot
}

/**
 * 驱动一次流程推进（首次或 resume）。
 *
 * 挂起检测靠 state.next.length > 0（demos 已验证）。挂起 payload 在
 * snapshot.tasks[].interrupts[].value（即节点 interrupt(payload) 传的值）。
 */
export async function runFlow(graph: CompiledFlow, opts: RunFlowOptions): Promise<RunFlowResult> {
  const config = {
    configurable: { thread_id: opts.threadId },
    ...(opts.config ?? {})
  }

  if (opts.resume !== undefined) {
    // resume：用 Command 把值送回 interrupt 调用点
    await graph.invoke(new Command({ resume: opts.resume }), config)
  } else {
    // 首次：空 input 跑（节点从 state 读上游）
    await graph.invoke({}, config)
  }

  const snapshot = await graph.getState(config)
  const suspended = snapshot.next.length > 0
  return {
    done: !suspended,
    suspended,
    snapshot
  }
}

/**
 * 从挂起快照里提取挂起 payload（即节点 interrupt(payload) 传的值）。
 * 业务侧用它渲染挂起卡片（如「请问看哪天的数据？」）。
 */
export function getSuspendPayload(snapshot: StateSnapshot): unknown | undefined {
  for (const task of snapshot.tasks) {
    if (task.interrupts && task.interrupts.length > 0) {
      return task.interrupts[0].value
    }
  }
  return undefined
}
