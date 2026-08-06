// 校验工具单元测试（避免 shell 转义问题）
global.self = global
require('./chart-validator.js')
const V = global.ChartValidator

const D = [
  { source: 'monitor', 用途: '各业务线QPS对比', 数据: { schema: { name: '业务线', qps: '每秒查询' }, rows: [{ name: '交易', qps: 8420 }, { name: '账户', qps: 6180 }] } },
  { source: 'monitor', 用途: '请求来源构成', 数据: { schema: { channel: '渠道', ratio: '占比' }, rows: [{ channel: 'APP', ratio: 45 }, { channel: 'WEB', ratio: 30 }] } },
]

function makeHtml(type, source, config) {
  return `<div data-region="chart-x" data-chart="${type}" data-source="${source}" data-config='${JSON.stringify(config)}'><div class="chart"></div></div>`
}

let pass = 0, fail = 0
function check(name, cond, detail) {
  if (cond) { pass++; console.log('  ✓ ' + name) }
  else { fail++; console.log('  ❌ ' + name + (detail ? ' — ' + detail : '')) }
}

console.log('=== 测试 1：正确样例（应 0 issue）===')
const r1 = V.validate(makeHtml('bar', '各业务线QPS对比', { categoryField: 'name', valueFields: ['qps'], seriesNames: ['QPS'] }), D)
check('正确样例无 issue', r1.length === 0, '实际 ' + r1.length + ' 个: ' + r1.map(i => i.title).join('; '))

console.log('=== 测试 2：未知图表类型 histogram ===')
const r2 = V.validate(makeHtml('histogram', '各业务线QPS对比', {}), D)
check('检出未知类型', r2.length === 1 && r2[0].title.includes('histogram'))
check('返回合法类型清单', r2[0].expected.validTypes.includes('bar') && r2[0].expected.validTypes.includes('map'))

console.log('=== 测试 3：数据源找不到 ===')
const r3 = V.validate(makeHtml('bar', '不存在的数据', { categoryField: 'name', valueFields: ['qps'] }), D)
check('检出数据源缺失', r3.length === 1 && r3[0].title.includes('找不到'))
check('返回可用数据源', JSON.stringify(r3[0].expected.validSources) === JSON.stringify(['各业务线QPS对比', '请求来源构成']))

console.log('=== 测试 4：字段不存在（business_name）===')
const r4 = V.validate(makeHtml('bar', '各业务线QPS对比', { categoryField: 'business_name', valueFields: ['qps'] }), D)
const f4 = r4.find(i => i.field === 'categoryField.business_name')
check('检出不存在的字段', !!f4, '未找到 categoryField.business_name issue')
check('返回可用字段清单', f4 && JSON.stringify(f4.expected.availableFields) === JSON.stringify(['name', 'qps']))
check('返回 schema 说明', f4 && f4.expected.schema.name === '业务线')

console.log('=== 测试 5：缺必填字段（pie 缺 valueField）===')
const r5 = V.validate(makeHtml('pie', '请求来源构成', { nameField: 'channel' }), D)
const f5 = r5.find(i => i.field === 'valueField')
check('检出缺 valueField', !!f5, '未找到 valueField issue')
check('提示饼图需要数值字段', f5 && f5.detail.includes('数值字段'))

console.log('=== 测试 6：数值字段类型错（valueFields 填 name，name 是字符串）===')
const r6 = V.validate(makeHtml('bar', '各业务线QPS对比', { categoryField: 'qps', valueFields: ['name'] }), D)
const f6 = r6.find(i => i.field === 'valueFields.name')
check('检出数值类型不符', !!f6, '未找到 valueFields.name type issue')
check('提示样本值类型', f6 && f6.expected.sampleValue === '交易')

console.log('=== 测试 7：formatForLlm 输出 ===')
const txt = V.formatForLlm(r4)
check('LLM 文本含字段名', txt.includes('business_name'))
check('LLM 文本含正确 schema', txt.includes('业务线'))

console.log('')
console.log('=========================')
console.log(`结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail > 0 ? 1 : 0)
