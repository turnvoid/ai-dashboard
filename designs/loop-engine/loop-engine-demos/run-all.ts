/**
 * 一键跑三个 demo，把 trace 各存一份，再并排打印供肉眼对比。
 */
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const outDir = here // 直接放当前目录

function run(script: string): string {
  // 用本地 tsx CLI 跑（比 node --import 更可靠，跨 Node 版本）
  const tsx = process.platform === 'win32' ? 'tsx.cmd' : 'tsx'
  const r = spawnSync(tsx, [join(here, script)], {
    encoding: 'utf-8',
    cwd: here,
    shell: process.platform === 'win32',
    env: { ...process.env, TSX_TSCONFIG_PATH: join(here, 'tsconfig.json') }
  })
  if (r.status !== 0) {
    console.error(`\n[X] ${script} failed (status=${r.status})`)
    if (r.stderr) console.error(r.stderr)
    if (r.stdout) console.error(r.stdout)
    process.exit(1)
  }
  return r.stdout
}

console.log('=== 1/3 LoopEngine baseline ===')
const baseline = run('run-baseline.ts')
writeFileSync(join(outDir, 'trace-baseline.txt'), baseline)

console.log('=== 2/3 LangGraph ===')
const langgraph = run('run-langgraph.ts')
writeFileSync(join(outDir, 'trace-langgraph.txt'), langgraph)

console.log('=== 3/3 XState ===')
const xstate = run('run-xstate.ts')
writeFileSync(join(outDir, 'trace-xstate.txt'), xstate)

console.log('\n三个 trace 已写入 trace-baseline.txt / trace-langgraph.txt / trace-xstate.txt')
console.log('请用 diff 工具或 README.md 的对比表人工核对。')
