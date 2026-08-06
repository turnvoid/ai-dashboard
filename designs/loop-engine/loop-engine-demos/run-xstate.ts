/**
 * XState runner —— createActor + waitFor 驱动每个 case。
 *
 * 挂起检测：snapshot.matches('waiting_clarify') 或 'waiting_datasource'。
 * resume：actor.send({ type: 'RESUME', clarifyAnswer?, useDemo? })。
 * done 检测：snapshot.status === 'done'。
 */
import { createActor, waitFor } from 'xstate'
import { machine, buildActor, injectForResume, type XsDeps } from './xstate/demo'
import { Tracer } from './shared/scenario'
import { CASES } from './shared/cases'

const WAITING = ['waiting_clarify', 'waiting_datasource'] as const
function isWaiting(value: unknown): value is (typeof WAITING)[number] {
  return typeof value === 'string' && (WAITING as readonly string[]).includes(value)
}

async function main() {
  const out: string[] = []
  for (const c of CASES) {
    const tracer = new Tracer()
    tracer.log({ phase: 'meta', detail: `CASE ${c.name}: ${c.desc}` })
    const deps: XsDeps = { cfg: c.start, tracer }
    const actor = buildActor(deps)
    actor.start()

    // 等到进入 waiting 或 done
    await waitFor(actor, (s) => s.status === 'done' || isWaiting(s.value))

    if (isWaiting(actor.getSnapshot().value) && c.resume) {
      injectForResume(actor, c.resume)
      tracer.log({ phase: 'resume', detail: `inject ${JSON.stringify(c.resume)}` })
      actor.send({ type: 'RESUME', ...c.resume })
      await waitFor(actor, (s) => s.status === 'done')
    }

    tracer.log({ phase: 'meta', detail: `final status=${actor.getSnapshot().status}` })
    actor.stop()
    out.push(tracer.toString())
  }
  console.log(out.join('\n\n========================================\n\n'))
  // 标记 machine 已被引用（避免 tree-shake 在某些 setup 路径下报警告）
  void machine
}

void main()
