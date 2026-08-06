/**
 * 基准线 runner —— 用真实 loop-engine 跑所有 case，打印每个 case 的 trace。
 *
 * 引擎自身有 console.log（"[loop-engine] ▶ 执行节点 ..."），这些是引擎内省日志，
 * 不是 demo trace。为了与 LangGraph/XState 公平对比，这里把 console.log 临时静音，
 * 只输出 tracer 收集的业务 trace。
 */
import { buildEngine, injectForResume } from './loopengine-baseline'
import { Tracer } from './shared/scenario'
import { CASES } from './shared/cases'

async function main() {
  // 静音引擎内省日志（仅本 runner 进程内）
  const origLog = console.log
  console.log = () => {}
  const out: string[] = []
  for (const c of CASES) {
    const tracer = new Tracer()
    tracer.log({ phase: 'meta', detail: `CASE ${c.name}: ${c.desc}` })
    const engine = buildEngine(c.start, tracer)

    // start
    await engine.handleEvent({ kind: 'start', initialNode: 'planner' })

    // 若挂起了 → 注入 + resume
    if (engine.getState() === 'suspended' && c.resume) {
      injectForResume(engine, c.resume)
      tracer.log({ phase: 'resume', detail: `inject ${JSON.stringify(c.resume)}` })
      await engine.handleEvent({ kind: 'resume' })
    }
    tracer.log({ phase: 'meta', detail: `final state=${engine.getState()}` })
    out.push(tracer.toString())
  }
  console.log = origLog
  console.log(out.join('\n\n========================================\n\n'))
}

void main()
