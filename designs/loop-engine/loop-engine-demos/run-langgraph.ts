/**
 * LangGraph runner —— 用 MemorySaver + thread_id 跑所有 case。
 *
 * 挂起检测：stream 完成后 getState() 看 tasks 里有没有 __interrupt__。
 * resume：用 new Command({ resume: ... }) 再次 stream。
 */
import { Command } from '@langchain/langgraph'
import { buildGraph, type LgDeps } from './langgraph/demo'
import { Tracer } from './shared/scenario'
import { CASES } from './shared/cases'

async function main() {
  const out: string[] = []
  for (const c of CASES) {
    const tracer = new Tracer()
    tracer.log({ phase: 'meta', detail: `CASE ${c.name}: ${c.desc}` })
    const deps: LgDeps = { cfg: c.start, tracer }
    const graph = buildGraph(deps)
    const threadId = c.name
    const config = { configurable: { thread_id: threadId } }

    // 第一次 invoke（可能正常结束，也可能 interrupt 挂起）
    await graph.invoke({} as Record<string, never>, config)

    const st = await graph.getState(config)
    // LangGraph 0.2：挂起时 state.tasks 里有 interrupt，或 state.next 非空
    const suspended = st.next.length > 0

    if (suspended && c.resume) {
      tracer.log({ phase: 'resume', detail: `inject ${JSON.stringify(c.resume)}` })
      // resume 值：clarify → clarifyAnswer；datasource → useDemo boolean
      const resumeValue = c.resume.clarifyAnswer !== undefined
        ? c.resume.clarifyAnswer
        : c.resume.useDemo !== undefined
          ? c.resume.useDemo
          : null
      await graph.invoke(new Command({ resume: resumeValue }), config)
    }

    tracer.log({ phase: 'meta', detail: `final done` })
    out.push(tracer.toString())
  }
  console.log(out.join('\n\n========================================\n\n'))
}

void main()
