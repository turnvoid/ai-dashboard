/**
 * 三个子场景 —— 三个引擎都跑同样的三组配置，trace 应一致。
 */
import type { ScenarioConfig } from './scenario'

export interface Case {
  name: string
  desc: string
  /** 第一次启动时用的 cfg */
  start: ScenarioConfig
  /** 挂起后 resume 时的注入（不挂起就为 undefined） */
  resume?: { clarifyAnswer?: string; useDemo?: boolean }
  /** resume 时 cfg 变化（如 datasource_down 恢复后） */
  resumeCfg?: ScenarioConfig
}

export const CASES: Case[] = [
  {
    name: 'A_happy',
    desc: 'happy path：无需澄清、数据源正常、检查一次通过',
    start: { needClarify: false, firstCheckHasIssue: false, datasourceDown: false }
  },
  {
    name: 'B_repair_loop',
    desc: '检查发现问题 → repair 回环 → 再检查通过',
    start: { needClarify: false, firstCheckHasIssue: true, datasourceDown: false }
  },
  {
    name: 'C_clarify_suspend',
    desc: 'planner 需澄清 → 挂起 → resume 注入答案 → 续跑',
    start: { needClarify: true, firstCheckHasIssue: false, datasourceDown: false },
    resume: { clarifyAnswer: '看 2026-08 的数据' }
  },
  {
    name: 'D_datasource_down',
    desc: '数据源挂 → 挂起 → resume 选 demo 模式 → 用 demo 数据续跑',
    start: { needClarify: false, firstCheckHasIssue: false, datasourceDown: true },
    resume: { useDemo: true }
  }
]
