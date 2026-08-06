/**
 * chart-validator.js — 图表声明校验工具（给 LLM 用）
 *
 * 时机：B 时机（生成后、渲染前）。挂在 check 节点，校验失败 → issueIds → repair。
 * 纯函数，三处可调：
 *   1. check 节点（主）：coder 产出后立即校验，失败带正确 schema 回 LLM
 *   2. repair 节点：拿错误 + 正确 schema 针对性修 config
 *   3. 前端编辑器：用户改 config 时实时校验提示
 *
 * 输入：html 字符串 + 数据上下文（D 数组或 schema 清单）
 * 输出：ChartValidationIssue[]，每项含 {title, detail, expectedSchema}
 *   expectedSchema 告诉 LLM「正确应该填什么」，是修复的关键信息
 *
 * 校验维度：
 *   1. data-chart 是否已知适配器
 *   2. data-source 能否在 D 定位到数据
 *   3. config 必填字段是否齐全（每种适配器有自己的必填字段）
 *   4. config 里的字段名是否在数据源 schema 真实存在
 *   5. 字段类型是否匹配（数值字段要是数值，类目字段要存在）
 */
;(function (root) {
  'use strict'

  /**
   * 每种适配器期望的 config schema（LLM 必须填的字段）
   * type: 'category' | 'number' | 'name'  → 影响类型校验
   * required: 是否必填
   */
  var ADAPTER_SCHEMAS = {
    bar: {
      label: '柱状图',
      fields: [
        { key: 'categoryField', type: 'category', label: '类目字段（X轴）', required: true },
        { key: 'valueFields', type: 'number', label: '数值字段（数组，可多个系列）', required: true, isArray: true },
        { key: 'seriesNames', type: 'string', label: '系列显示名称（自定义文本，非字段名）', required: false, isArray: true },
        { key: 'colors', type: 'color', label: '系列颜色', required: false, isArray: true }
      ]
    },
    line: {
      label: '折线图',
      fields: [
        { key: 'categoryField', type: 'category', label: '类目字段（X轴）', required: true },
        { key: 'valueFields', type: 'number', label: '数值字段（数组，可多个系列）', required: true, isArray: true },
        { key: 'seriesNames', type: 'string', label: '系列显示名称（自定义文本，非字段名）', required: false, isArray: true },
        { key: 'colors', type: 'color', label: '系列颜色', required: false, isArray: true },
        { key: 'smooth', type: 'boolean', label: '平滑曲线', required: false },
        { key: 'area', type: 'boolean', label: '面积填充', required: false }
      ]
    },
    pie: {
      label: '饼图',
      fields: [
        { key: 'nameField', type: 'category', label: '名称字段（扇区名）', required: true },
        { key: 'valueField', type: 'number', label: '数值字段（扇区大小）', required: true },
        { key: 'donut', type: 'boolean', label: '环形', required: false }
      ]
    },
    gauge: {
      label: '仪表盘',
      fields: [
        { key: 'valueField', type: 'number', label: '数值字段', required: true },
        { key: 'nameField', type: 'category', label: '名称字段（多仪表时）', required: false },
        { key: 'min', type: 'number', label: '最小值', required: false },
        { key: 'max', type: 'number', label: '最大值', required: false },
        { key: 'thresholds', type: 'array', label: '分段着色阈值', required: false }
      ]
    },
    stat_card: {
      label: '统计卡',
      fields: [
        { key: 'valueField', type: 'number', label: '数值字段', required: true },
        { key: 'label', type: 'string', label: '标签文字', required: false },
        { key: 'unit', type: 'string', label: '单位', required: false }
      ]
    },
    map: {
      label: '地图',
      fields: [
        { key: 'nodes', type: 'array', label: '节点列表（含 coord 坐标）', required: true },
        { key: 'lines', type: 'array', label: '飞线（起终点）', required: false },
        { key: 'center', type: 'array', label: '中心坐标 [lng,lat]', required: false }
      ]
    }
  }

  /**
   * 主校验函数
   * @param {string} html - LLM 产出的 HTML（含 [data-chart] 声明）
   * @param {Array} D - 数据上下文（D 数组，每项 {source,用途,数据:{schema,rows}}）
   * @returns {Array<ChartValidationIssue>}
   */
  function validateChartDeclarations(html, D) {
    var issues = []
    if (!html || !D || !Array.isArray(D)) return issues

    // 解析 HTML 里所有 [data-chart] 声明（用正则，避免依赖 DOM）
    var declarations = parseDeclarations(html)

    declarations.forEach(function (decl) {
      var regionDesc = decl.region ? '[data-region="' + decl.region + '"]' : ('第 ' + (decl.index + 1) + ' 个图表')

      // 1. data-chart 是否已知适配器
      var adapterSchema = ADAPTER_SCHEMAS[decl.chartType]
      if (!adapterSchema) {
        issues.push({
          title: regionDesc + ' 用了未知图表类型 "' + decl.chartType + '"',
          detail: 'data-chart 只能是：' + Object.keys(ADAPTER_SCHEMAS).join(' / '),
          region: decl.region, field: 'data-chart',
          expected: { validTypes: Object.keys(ADAPTER_SCHEMAS) }
        })
        return  // 未知类型，后续校验无意义
      }

      // 2. data-source 能否定位数据
      var dataItem = findDataItem(D, decl.sourceKey)
      if (!dataItem) {
        issues.push({
          title: regionDesc + ' 的 data-source "' + decl.sourceKey + '" 在数据里找不到',
          detail: 'data-source 要匹配数据的"用途"关键词或 source 字段。可用数据源：' +
            D.map(function (x) { return '"' + (x.用途 || x.source) + '"' }).join('、'),
          region: decl.region, field: 'data-source',
          expected: { validSources: D.map(function (x) { return x.用途 || x.source }) }
        })
        return  // 没数据，字段校验无意义
      }

      var schema = (dataItem.数据 && dataItem.数据.schema) || {}
      var rows = (dataItem.数据 && dataItem.数据.rows) || []
      var availableFields = Object.keys(schema)
      var sampleRow = rows[0] || {}

      // 3+4+5. 逐字段校验
      adapterSchema.fields.forEach(function (fieldSpec) {
        var key = fieldSpec.key
        var value = decl.config[key]

        // 必填校验
        if (fieldSpec.required && (value == null || (fieldSpec.isArray && !Array.isArray(value)) || value === '')) {
          issues.push({
            title: regionDesc + '（' + adapterSchema.label + '）缺少必填字段 "' + key + '"',
            detail: fieldSpec.label + '。从数据源 "' + decl.sourceKey + '" 可选字段：' + availableFields.join('、'),
            region: decl.region, field: key,
            expected: { type: fieldSpec.type, availableFields: availableFields, schema: schema }
          })
          return
        }

        if (value == null) return  // 选填且没填，跳过

        // 字段名存在性校验（category/number/name 类型才查 schema）
        if (fieldSpec.type === 'category' || fieldSpec.type === 'number' || fieldSpec.type === 'name') {
          var fieldsToCheck = fieldSpec.isArray ? (Array.isArray(value) ? value : [value]) : [value]
          fieldsToCheck.forEach(function (fieldName) {
            if (typeof fieldName !== 'string') return
            if (!(fieldName in schema)) {
              issues.push({
                title: regionDesc + ' 的 ' + key + ' "' + fieldName + '" 在数据源里不存在',
                detail: '数据源 "' + decl.sourceKey + '" 的可用字段：' + availableFields.join('、') +
                  '。schema 说明：' + JSON.stringify(schema),
                region: decl.region, field: key + '.' + fieldName,
                expected: { availableFields: availableFields, schema: schema }
              })
            } else if (fieldSpec.type === 'number') {
              // 数值类型校验：抽样检查 rows 里的值是否为数值
              var sampleVal = sampleRow[fieldName]
              if (sampleVal != null && typeof sampleVal !== 'number' && isNaN(Number(sampleVal))) {
                issues.push({
                  title: regionDesc + ' 的 ' + key + ' "' + fieldName + '" 不是数值类型',
                  detail: '该字段样本值是 "' + sampleVal + '"（' + typeof sampleVal + '），但 ' + adapterSchema.label +
                    ' 要求数值。schema 说明："' + schema[fieldName] + '"',
                  region: decl.region, field: key + '.' + fieldName,
                  expected: { type: 'number', schema: schema, sampleValue: sampleVal }
                })
              }
            }
          })
        }
      })
    })

    return issues
  }

  /** 正则解析 HTML 里的 [data-chart] 声明 */
  function parseDeclarations(html) {
    var results = []
    var re = /<[^>]*data-chart=["']([^"']+)["'][^>]*>/g
    var match, index = 0
    while ((match = re.exec(html)) !== null) {
      var tag = match[0]
      var chartType = match[1]
      var region = extractAttr(tag, 'data-region')
      var sourceKey = extractAttr(tag, 'data-source')
      var configStr = extractAttr(tag, 'data-config')
      var config = {}
      if (configStr) {
        try { config = JSON.parse(configStr.replace(/&quot;/g, '"').replace(/&apos;/g, "'")) }
        catch (e) { /* config JSON 非法，后续字段校验会全失败，符合预期 */ }
      }
      results.push({ index: index++, chartType: chartType, region: region, sourceKey: sourceKey, config: config })
    }
    return results
  }

  function extractAttr(tag, attr) {
    // 按开引号类型匹配对应闭引号（处理 data-config='{"a":"b"}' 单引号包双引号 JSON）
    var re = new RegExp(attr + '=(["\'])')
    var m = tag.match(re)
    if (!m) return null
    var quote = m[1]
    var start = m.index + m[0].length
    // 找下一个同类型引号（单引号包 JSON 时，内部双引号不影响）
    var end = tag.indexOf(quote, start)
    if (end < 0) return null
    return tag.slice(start, end)
  }

  function findDataItem(D, sourceKey) {
    if (!sourceKey) return null
    return D.find(function (x) { return (x.用途 && x.用途.indexOf(sourceKey) >= 0) || x.source === sourceKey }) || null
  }

  /** 构造给 LLM 的修复提示文本（repair 节点用） */
  function formatIssuesForLlm(issues) {
    if (!issues.length) return ''
    return issues.map(function (iss) {
      var line = '- ' + iss.title
      if (iss.detail) line += '\n  ' + iss.detail
      if (iss.expected && iss.expected.schema) line += '\n  正确 schema：' + JSON.stringify(iss.expected.schema)
      return line
    }).join('\n')
  }

  root.ChartValidator = {
    validate: validateChartDeclarations,
    formatForLlm: formatIssuesForLlm,
    ADAPTER_SCHEMAS: ADAPTER_SCHEMAS
  }
})(typeof self !== 'undefined' ? self : this)
