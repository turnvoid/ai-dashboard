// chart-tool.js 能力验证（模拟"图表生成任务"调用工具）
global.self = global
require('./chart-validator.js')
// chart-adapters 依赖 document.createElementNS（适配器渲染用），node 环境补一个 stub
global.document = global.document || { createElementNS: function () { return { setAttribute: function(){}, appendChild: function(){} } } }
require('./chart-adapters.js')
require('./chart-tool.js')

const T = global.ChartTool
const D = [
  { source: 'monitor', 用途: '集群资源总览', 数据: {
    schema: { avg_cpu_usage: '平均CPU%', avg_mem_usage: '平均内存%', node_total: '节点总数' },
    meta: { default_chart: 'stat_card' },
    rows: [{ avg_cpu_usage: 51.4, avg_mem_usage: 67.2, node_total: 128 }] } },
  { source: 'monitor', 用途: '近7天CPU趋势', 数据: {
    schema: { day: '日期', cpu: 'CPU%', mem: '内存%' },
    meta: { default_chart: 'line' },
    rows: [{ day: '周一', cpu: 42, mem: 58 }, { day: '周二', cpu: 55, mem: 62 }] } },
  { source: 'monitor', 用途: '各业务线QPS对比', 数据: {
    schema: { name: '业务线', qps: '每秒查询' },
    meta: { default_chart: 'bar' },
    rows: [{ name: '交易', qps: 8420 }, { name: '账户', qps: 6180 }] } },
  { source: 'monitor', 用途: '请求来源构成', 数据: {
    schema: { channel: '渠道', ratio: '占比' },
    meta: { default_chart: 'pie' },
    rows: [{ channel: 'APP', ratio: 45 }, { channel: 'WEB', ratio: 30 }] } },
]

let pass = 0, fail = 0
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { fail++; console.log('  ❌ ' + name + (detail ? ' — ' + detail : '')) }
}

console.log('=== ① listCapabilities：能力清单 ===')
const caps = T.listCapabilities()
check('返回 6 种图表', caps.length === 6, '实际 ' + caps.length)
const barCap = caps.find(c => c.type === 'bar')
check('bar 含 categoryField 必填', barCap.fields.some(f => f.key === 'categoryField' && f.required))
check('bar 含 valueFields 必填+数组', barCap.fields.some(f => f.key === 'valueFields' && f.required && f.isArray))
const pieCap = caps.find(c => c.type === 'pie')
check('pie 含 nameField + valueField', pieCap.fields.some(f => f.key === 'nameField') && pieCap.fields.some(f => f.key === 'valueField'))

console.log('=== ② recommendFields：字段推荐（辅助 LLM 决策）===')
// D[0] 集群总览：3 个数值字段，无类目 → 推荐 stat_card
const rec0 = T.recommendFields(D[0])
check('总览推荐 stat_card', rec0.suggestedChart === 'stat_card', '实际 ' + rec0.suggestedChart)
check('avg_cpu_usage 是数值', rec0.fields.find(f => f.name === 'avg_cpu_usage').isNumeric === true)
check('avg_cpu_usage 适合 valueField', rec0.fields.find(f => f.name === 'avg_cpu_usage').roles.includes('valueField'))
// D[1] CPU 趋势：1 类目(day) + 2 数值 → 推荐 line
const rec1 = T.recommendFields(D[1])
check('趋势推荐 line', rec1.suggestedChart === 'line', '实际 ' + rec1.suggestedChart)
check('day 是类目', rec1.fields.find(f => f.name === 'day').isNumeric === false)
check('cpu 是数值', rec1.fields.find(f => f.name === 'cpu').isNumeric === true)
// D[2] QPS：1 类目 + 1 数值 → 推荐 bar
const rec2 = T.recommendFields(D[2])
check('QPS 推荐 bar', rec2.suggestedChart === 'bar', '实际 ' + rec2.suggestedChart)

console.log('=== ③ validate：校验声明（不渲染）===')
const vOk = T.validate({ type: 'bar', source: '各业务线QPS对比', config: { categoryField: 'name', valueFields: ['qps'] } }, D)
check('合法声明校验通过', vOk.ok === true)
const vBad = T.validate({ type: 'bar', source: '各业务线QPS对比', config: { categoryField: '不存在', valueFields: ['qps'] } }, D)
check('非法字段校验失败', vBad.ok === false)
check('返回字段不存在的 issue', vBad.issues.some(i => i.field === 'categoryField.不存在'))

console.log('=== ④ generate：生成图表（自校验 + 适配器）===')
// 合法 bar：应返回 option
const g1 = T.generate({ type: 'bar', source: '各业务线QPS对比', config: { categoryField: 'name', valueFields: ['qps'] } }, D, { returnOption: true })
check('合法 bar 返回 option', g1.ok && g1.option && g1.option.xAxis)
check('bar option 有 xAxis.data', Array.isArray(g1.option.xAxis.data) && g1.option.xAxis.data[0] === '交易')
check('bar option 有 series[0].data', Array.isArray(g1.option.series[0].data) && g1.option.series[0].data[0] === 8420)

// 合法 line：双系列
const g2 = T.generate({ type: 'line', source: '近7天CPU趋势', config: { categoryField: 'day', valueFields: ['cpu', 'mem'] } }, D, { returnOption: true })
check('合法 line 返回双 series', g2.ok && g2.option.series.length === 2)
check('line series[0] 数据正确', g2.option.series[0].data[0] === 42)

// 合法 pie
const g3 = T.generate({ type: 'pie', source: '请求来源构成', config: { nameField: 'channel', valueField: 'ratio' } }, D, { returnOption: true })
check('合法 pie 返回 [{name,value}]', g3.ok && g3.option.series[0].data[0].name === 'APP' && g3.option.series[0].data[0].value === 45)

// 合法 stat_card（返回 html）
const g4 = T.generate({ type: 'stat_card', source: '集群资源总览', config: { valueField: 'avg_cpu_usage', unit: '%', label: 'CPU' } }, D)
check('stat_card 返回 html', g4.ok && g4.html && g4.html.includes('51.4'))

// 非法：字段不存在 → 不渲染，返回错误
const g5 = T.generate({ type: 'bar', source: '各业务线QPS对比', config: { categoryField: '瞎填', valueFields: ['qps'] } }, D, { returnOption: true })
check('非法不渲染返回错误', g5.ok === false && g5.issues.length > 0)

console.log('=== ⑤ migrate：类型迁移（数据不动）===')
const migrated = T.migrate({ categoryField: 'name', valueFields: ['qps'], colors: ['#37e0ff'] }, 'bar', 'pie')
check('bar→pie 迁移出 nameField', migrated.nameField === 'name')
check('bar→pie 迁移出 valueField', migrated.valueField === 'qps')

console.log('')
console.log('=========================')
console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败')
process.exit(fail > 0 ? 1 : 0)
