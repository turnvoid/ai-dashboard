/**
 * 自动比对三个引擎的 trace，输出每个 case 的「节点进入序列」是否一致。
 *
 * 比对策略：从 trace 里抽 ENTER [...] 行的节点序列（最核心的执行轨迹），
 * 三个引擎应该完全一致。SUSPEND/RESUME 因机制不同允许差异（但会标注）。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))

interface CaseTrace {
  name: string
  nodes: string[] // ENTER 序列
  hasSuspend: boolean
  hasResume: boolean
}

function parse(text: string): CaseTrace[] {
  const cases: CaseTrace[] = []
  let cur: CaseTrace | null = null
  for (const line of text.split('\n')) {
    const m = line.match(/CASE (\w+):/)
    if (m) {
      if (cur) cases.push(cur)
      cur = { name: m[1], nodes: [], hasSuspend: false, hasResume: false }
      continue
    }
    if (!cur) continue
    const e = line.match(/ENTER\s+\[(\w+)\]/)
    if (e) cur.nodes.push(e[1])
    if (/SUSPEND/.test(line)) cur.hasSuspend = true
    if (/RESUME/.test(line)) cur.hasResume = true
  }
  if (cur) cases.push(cur)
  return cases
}

function load(name: string): CaseTrace[] {
  return parse(readFileSync(join(here, name), 'utf-8'))
}

const baseline = load('trace-baseline.txt')
const langgraph = load('trace-langgraph.txt')
const xstate = load('trace-xstate.txt')

console.log('='.repeat(60))
console.log('节点序列比对（ENTER 序列应完全一致）')
console.log('='.repeat(60))

let allOk = true
const n = baseline.length
for (let i = 0; i < n; i++) {
  const b = baseline[i]
  const l = langgraph[i]
  const x = xstate[i]
  const lOk = JSON.stringify(b.nodes) === JSON.stringify(l.nodes)
  const xOk = JSON.stringify(b.nodes) === JSON.stringify(x.nodes)
  const ok = lOk && xOk
  if (!ok) allOk = false
  console.log(`\n[CASE ${b.name}] ${ok ? '✅ 一致' : '❌ 不一致'}`)
  console.log(`  baseline : ${b.nodes.join(' → ') || '(空)'}`)
  console.log(`  langgraph: ${l.nodes.join(' → ') || '(空)'}  ${lOk ? '' : '⚠️ 差异'}`)
  console.log(`  xstate   : ${x.nodes.join(' → ') || '(空)'}  ${xOk ? '' : '⚠️ 差异'}`)
  console.log(`  挂起/恢复: base(${b.hasSuspend ? 'suspend' : '-'} ${b.hasResume ? 'resume' : ''}) lg(${l.hasSuspend ? 'suspend' : '-'} ${l.hasResume ? 'resume' : ''}) xs(${x.hasSuspend ? 'suspend' : '-'} ${x.hasResume ? 'resume' : ''})`)
}

console.log('\n' + '='.repeat(60))
console.log(allOk ? '✅ 结论：三个引擎在全部 case 上的节点执行序列完全一致。' : '❌ 存在差异，见上。')
console.log('='.repeat(60))
process.exit(allOk ? 0 : 1)
