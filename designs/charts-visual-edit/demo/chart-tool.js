/**
 * chart-tool.js — 图表生成能力工具（统一入口）
 *
 * 这是"图表生成"这个能力的完整封装。被调用方（LLM / 未来的图表生成任务 / 编辑器）通过它使用图表能力。
 * 工具本身不做"理解意图/决定画什么"——那是 LLM 的智能。工具只提供能力：
 *   1. listCapabilities() —— 查询有哪些图表 + 各自要什么 config（LLM 据此决策）
 *   2. recommendFields()  —— 看数据 schema，推荐字段适合的角色（辅助 LLM，不替它决定）
 *   3. generate()         —— 提交声明 → 自校验 → 适配器渲染 → 返回结果或错误（自带校验，不依赖外部 check）
 *   4. validate()         —— 单独校验一份声明（给 LLM 预检 / 编辑器实时校验）
 *
 * 依赖：chart-adapters.js（适配器）+ chart-validator.js（校验）+ echarts（渲染，仅 generate 需要）
 *
 * 设计原则：
 *   - 工具是被调用的，不主动决策
 *   - 自带校验：generate 内部先 validate，不合法直接返回错误（不画错图）
 *   - 无副作用查询：listCapabilities / recommendFields / validate 不碰 DOM
 *   - generate 的渲染可注入：能在测试环境跑（不挂 DOM 只返回 option）
 */
;(function (root) {
  'use strict'

  var Adapters = (root.ChartAdapters && root.ChartAdapters.adapters) || {}
  var MigrateConfig = (root.ChartAdapters && root.ChartAdapters.migrateConfig) || function (c) { return c }
  var Validator = root.ChartValidator || { validate: function () { return [] }, ADAPTER_SCHEMAS: {} }

  var Tool = {
    version: '1.0.0',

    /**
     * ① 能力清单：列出所有可用图表类型 + 各自的 config schema
     * LLM 据此知道"能画什么图 + 每种图要填什么字段"
     * @returns {Array<{type, label, fields: Array}>}
     */
    listCapabilities: function () {
      return Object.keys(Validator.ADAPTER_SCHEMAS).map(function (type) {
        var spec = Validator.ADAPTER_SCHEMAS[type]
        return {
          type: type,
          label: spec.label,
          fields: spec.fields.map(function (f) {
            return {
              key: f.key,
              label: f.label,
              type: f.type,
              required: !!f.required,
              isArray: !!f.isArray
            }
          })
        }
      })
    },

    /**
     * ② 字段推荐：看数据 schema，推荐每个字段适合的图表角色
     * 辅助 LLM 决策（"这个字段适合当类目还是数值"），但不替 LLM 决定画什么图
     * @param {object} dataItem —— D 数组的一项 {数据:{schema, rows}}
     * @returns {{fields: Array<{name, desc, types: string[]}>, suggestedChart: string}}
     */
    recommendFields: function (dataItem) {
      var schema = (dataItem && dataItem.数据 && dataItem.数据.schema) || {}
      var rows = (dataItem && dataItem.数据 && dataItem.数据.rows) || []
      var sample = rows[0] || {}

      var fields = Object.keys(schema).map(function (name) {
        var val = sample[name]
        var isNumeric = typeof val === 'number' || (val != null && !isNaN(Number(val)))
        return {
          name: name,
          desc: schema[name],
          sampleValue: val,
          isNumeric: isNumeric,
          // 适合的角色：数值字段→valueField/valueFields，非数值→categoryField/nameField
          roles: isNumeric ? ['valueField', 'valueFields'] : ['categoryField', 'nameField']
        }
      })

      // 根据字段构成推荐图表类型（仅参考，LLM 可不采纳）
      var numericCount = fields.filter(function (f) { return f.isNumeric }).length
      var categoryCount = fields.length - numericCount
      var suggestedChart
      if (categoryCount >= 1 && numericCount >= 2) suggestedChart = 'line'  // 多数值 + 类目 → 趋势
      else if (categoryCount >= 1 && numericCount === 1) suggestedChart = 'bar'  // 单数值 + 类目 → 对比
      else if (categoryCount === 0 && numericCount === 1) suggestedChart = 'gauge'  // 单数值 → 仪表/指标
      else suggestedChart = 'bar'  // 默认

      // meta.default_chart 优先（数据源自己声明了建议图型）
      var meta = dataItem && dataItem.数据 && dataItem.数据.meta
      if (meta && meta.default_chart) suggestedChart = meta.default_chart

      return { fields: fields, suggestedChart: suggestedChart, rowCount: rows.length }
    },

    /**
     * ③ 校验一份图表声明（不渲染）
     * 给 LLM 预检 / 编辑器实时校验用
     * @param {object} decl —— {type, source, config}
     * @param {Array} D —— 数据上下文
     * @returns {{ok: boolean, issues: Array}}
     */
    validate: function (decl, D) {
      var html = '<div data-chart="' + decl.type + '" data-source="' + decl.source + '" data-config=\'' +
        JSON.stringify(decl.config || {}) + '\'></div>'
      var issues = Validator.validate(html, D)
      return { ok: issues.length === 0, issues: issues }
    },

    /**
     * ④ 生成图表：提交声明 → 自校验 → 适配器渲染
     * 自带校验：不合法直接返回错误，不画错图。
     * @param {object} decl —— {type, source, config}
     * @param {Array} D —— 数据上下文
     * @param {object} opts —— {container?: HTMLElement, returnOption?: boolean}
     *   container 存在 → 渲染到 DOM；returnOption=true → 只返回 option 不渲染
     * @returns {{ok, option?, issues?, html?}}
     */
    generate: function (decl, D, opts) {
      opts = opts || {}
      // 1. 校验（自带，不依赖外部 check）
      var check = Tool.validate(decl, D)
      if (!check.ok) {
        return { ok: false, issues: check.issues, error: '图表声明校验未通过，未渲染' }
      }

      // 2. 定位数据
      var dataItem = findDataItem(D, decl.source)
      if (!dataItem) {
        return { ok: false, issues: [], error: '数据源 "' + decl.source + '" 找不到' }
      }
      var rows = (dataItem.数据 && dataItem.数据.rows) || []
      var meta = dataItem.数据 || {}

      // 3. 调适配器
      var adapter = Adapters[decl.type]
      if (!adapter) {
        return { ok: false, issues: [], error: '未知图表类型 "' + decl.type + '"' }
      }
      var option
      try {
        option = adapter(rows, decl.config || {}, meta)
      } catch (e) {
        return { ok: false, issues: [], error: '适配器执行失败: ' + e.message }
      }

      // 4. stat_card 特殊：返回 HTML 不走 echarts
      if (option && option._isHtml) {
        if (opts.container) opts.container.innerHTML = option._html
        return { ok: true, html: option._html, type: 'stat_card' }
      }

      // 5. 只返回 option（不渲染）
      if (opts.returnOption || !opts.container) {
        return { ok: true, option: option, type: decl.type }
      }

      // 6. 渲染到 DOM
      if (!root.echarts) return { ok: false, issues: [], error: 'echarts 未加载' }
      var inst = root.echarts.getInstanceByDom(opts.container)
      if (!inst) inst = root.echarts.init(opts.container, 'dark-dashboard')
      inst.setOption(option, true)
      return { ok: true, option: option, type: decl.type, chart: inst }
    },

    /**
     * ⑤ 迁移：把一份 config 从 fromType 转到 toType（字段映射调整，数据不动）
     * 编辑器改图表类型时用
     */
    migrate: function (config, fromType, toType) {
      return MigrateConfig(config, fromType, toType)
    },

    /**
     * ⑥ 渲染已有声明（批量）：扫描容器内所有 [data-chart] 并渲染
     * echarts-inspector 的 renderAll 底层就是这个
     */
    renderDeclarations: function (rootEl, D) {
      var results = []
      var nodes = rootEl.querySelectorAll('[data-chart]')
      nodes.forEach(function (node) {
        var decl = {
          type: node.dataset.chart,
          source: node.dataset.source,
          config: safeParse(node.dataset.config),
          region: node.dataset.region
        }
        var chartDom = node.querySelector('.chart') || node
        var r = Tool.generate(decl, D, { container: chartDom })
        // stat_card 的 HTML 要填到 chartDom
        if (r.html) chartDom.innerHTML = r.html
        results.push({ region: decl.region, ok: r.ok, error: r.error, issues: r.issues })
      })
      return results
    }
  }

  function findDataItem(D, sourceKey) {
    if (!sourceKey || !Array.isArray(D)) return null
    return D.find(function (x) { return (x.用途 && x.用途.indexOf(sourceKey) >= 0) || x.source === sourceKey }) || null
  }
  function safeParse(s) { try { return JSON.parse(s) } catch (e) { return {} } }

  root.ChartTool = Tool
})(typeof self !== 'undefined' ? self : this)
