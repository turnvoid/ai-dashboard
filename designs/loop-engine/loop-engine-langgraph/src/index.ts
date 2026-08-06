/**
 * loop-engine-langgraph 包出口。
 *
 * 架构：契约核心（引擎无关）+ LangGraph 适配。
 *   - core/：defineNode/defineFlow/serialize 等（纯 zod，不依赖 langgraph）
 *   - langgraph/：compileFlow（契约→StateGraph）+ runFlow（驱动）+ FsCheckpointer（持久化）
 *
 * 用法：
 *   import { defineNode, defineFlow, compileFlow, runFlow, FsCheckpointer } from 'loop-engine-langgraph'
 */
// 契约核心（引擎无关）
export {
  defineNode,
  defineFlow,
  validateNodeOutput,
  validateNodeInput,
  serializeOutput,
  deserializeChannel,
  toManifest
} from './core/contract.js'
export type {
  NodeId, SuspendTag, ChannelShape,
  NodeContext, NodeDeps, NodeResult, ResumeValue,
  NodeDefinition, EdgeSpec, GuardFn, AnyNodeDefinition, FlowDefinition,
  ArtifactWriter, ArtifactReader,
  NodeManifest, FlowManifest
} from './core/contract.js'

// LangGraph 适配
export { compileFlow } from './langgraph/adapter.js'
export type { AdapterDeps, CompiledFlow } from './langgraph/adapter.js'
export { runFlow, getSuspendPayload } from './langgraph/runner.js'
export type { RunFlowOptions, RunFlowResult } from './langgraph/runner.js'
export { FsCheckpointer } from './langgraph/fs-checkpointer.js'
export type { FsCheckpointerOptions } from './langgraph/fs-checkpointer.js'
