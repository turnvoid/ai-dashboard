/**
 * chart-adapters.js — 图表适配器注册表
 *
 * 设计文档：designs/charts-visual-edit/ADAPTER.md
 * 核心原则：
 *   1. 适配器是纯函数 (rows, config, dataMeta) => echartsOption
 *   2. 不假设 rows 结构 —— 按 config 里的字段名去 rows 取值
 *   3. 数据结构不固定的处理交给 LLM（在 config 里填对字段名），适配器只管机械映射
 *   4. 改图表类型 = 换适配器 + 调 config 字段映射，rows 数据本身不动
 *
 * 与 LLM 流程的关系：
 *   LLM 读 数据.schema（字段说明）→ 在 config 里填字段映射 → 适配器按 config 取值
 *   rows 结构千变万化，但只要 config 字段名写对，适配器就能工作
 */
;(function (root) {
  'use strict'

  // 调色板（对齐 dark-dashboard 主题）
  var PALETTE = ['#37e0ff', '#2b8bff', '#3fe3b0', '#ff6b9d', '#ffb84d', '#a78bfa']

  /**
   * 构建渐变色（柱状/折线的大屏感）
   * color 形如 '#37e0ff'，返回 echarts 的 linear gradient 对象
   */
  function gradient(color, fromAlpha, toAlpha) {
    return {
      type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
      colorStops: [
        { offset: 0, color: color },
        { offset: 1, color: shade(color, -40) }
      ]
    }
  }
  function shade(hex, amt) {
    var n = parseInt(hex.slice(1), 16)
    var r = Math.max(0, Math.min(255, (n >> 16) + amt))
    var g = Math.max(0, Math.min(255, ((n >> 8) & 0xff) + amt))
    var b = Math.max(0, Math.min(255, (n & 0xff) + amt))
    return '#' + ((r << 16) | (g << 8) | b).toString(16).padStart(6, '0')
  }

  var Adapters = {
    /**
     * 柱状图
     * config: { categoryField, valueFields:[], seriesNames:[], colors:[], unit }
     */
    bar: function (rows, config, meta) {
      var catField = config.categoryField
      var cats = rows.map(function (r) { return r[catField] })
      var valueFields = config.valueFields || []
      var series = valueFields.map(function (field, i) {
        return {
          name: (config.seriesNames && config.seriesNames[i]) || field,
          type: 'bar',
          data: rows.map(function (r) { return r[field] }),
          barWidth: '50%',
          itemStyle: {
            color: gradient((config.colors && config.colors[i]) || PALETTE[i % PALETTE.length]),
            shadowBlur: 6, shadowColor: 'rgba(55,224,255,0.4)'
          }
        }
      })
      return {
        grid: { left: 50, right: 20, top: 30, bottom: 28 },
        xAxis: { type: 'category', data: cats, axisLabel: { color: '#8fb4e4' } },
        yAxis: { type: 'value', name: config.unit || '', axisLabel: { color: '#8fb4e4' }, splitLine: { lineStyle: { color: 'rgba(255,255,255,0.06)' } } },
        tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
        legend: series.length > 1 ? { data: series.map(function (s) { return s.name }), textStyle: { color: '#8fb4e4' } } : undefined,
        series: series
      }
    },

    /**
     * 折线图
     * config: { categoryField, valueFields:[], seriesNames:[], colors:[], smooth, area }
     */
    line: function (rows, config, meta) {
      var catField = config.categoryField
      var cats = rows.map(function (r) { return r[catField] })
      var valueFields = config.valueFields || []
      var series = valueFields.map(function (field, i) {
        var color = (config.colors && config.colors[i]) || PALETTE[i % PALETTE.length]
        return {
          name: (config.seriesNames && config.seriesNames[i]) || field,
          type: 'line',
          smooth: config.smooth !== false,
          data: rows.map(function (r) { return r[field] }),
          itemStyle: { color: color },
          lineStyle: { width: 2.5, shadowBlur: 6, shadowColor: color },
          symbolSize: 6,
          areaStyle: config.area ? {
            color: {
              type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
              colorStops: [{ offset: 0, color: color + '59' }, { offset: 1, color: color + '00' }]
            }
          } : undefined
        }
      })
      return {
        grid: { left: 40, right: 20, top: 36, bottom: 28 },
        xAxis: { type: 'category', data: cats, boundaryGap: false, axisLabel: { color: '#8fb4e4' } },
        yAxis: { type: 'value', axisLabel: { color: '#8fb4e4' }, splitLine: { lineStyle: { color: 'rgba(255,255,255,0.06)' } } },
        tooltip: { trigger: 'axis' },
        legend: { data: series.map(function (s) { return s.name }), textStyle: { color: '#8fb4e4' }, top: 0, right: 0 },
        series: series
      }
    },

    /**
     * 饼图
     * config: { nameField, valueField, donut, roseType }
     */
    pie: function (rows, config, meta) {
      return {
        tooltip: { trigger: 'item' },
        legend: { bottom: 0, textStyle: { color: '#8fb4e4' } },
        color: PALETTE,
        series: [{
          type: 'pie',
          radius: config.donut ? ['42%', '68%'] : '68%',
          center: ['50%', '45%'],
          roseType: config.roseType || false,
          avoidLabelOverlap: true,
          itemStyle: { borderColor: '#04102e', borderWidth: 2, shadowBlur: 8, shadowColor: 'rgba(55,224,255,0.3)' },
          label: { color: '#cfe3ff' },
          data: rows.map(function (r) {
            return { name: r[config.nameField], value: r[config.valueField] }
          })
        }]
      }
    },

    /**
     * 仪表盘（单值或多个并排）
     * config: { valueField, nameField, min, max, thresholds:[[ratio,color]...] }
     * 多个仪表：rows 每行一个仪表，nameField 给名称
     */
    gauge: function (rows, config, meta) {
      var centers = [[20, 60], [50, 60], [80, 60]]
      var series = rows.slice(0, 3).map(function (r, i) {
        return {
          type: 'gauge',
          center: centers[i] || [50, 60],
          radius: '52%',
          min: config.min != null ? config.min : 0,
          max: config.max != null ? config.max : 100,
          axisLine: { lineStyle: { width: 6, color: config.thresholds || [[0.6, '#ff4d5e'], [0.8, '#ffb84d'], [1, '#2ee6a8']] } },
          progress: { show: true, width: 6 },
          pointer: { length: '58%', width: 3, itemStyle: { color: '#37e0ff' } },
          axisTick: { show: false },
          splitLine: { length: 8, lineStyle: { color: '#7ea6d8' } },
          axisLabel: { distance: 12, fontSize: 9, color: '#7ea6d8' },
          detail: { valueAnimation: true, formatter: '{value}', fontSize: 18, color: '#cfe3ff', offsetCenter: [0, '32%'] },
          title: { offsetCenter: [0, '58%'], fontSize: 11, color: '#8fb4e4' },
          data: [{ value: r[config.valueField], name: config.nameField ? r[config.nameField] : (meta && meta.schema && meta.schema[config.valueField]) || '' }]
        }
      })
      return { series: series }
    },

    /**
     * 统计卡（纯 HTML，不走 echarts）
     * config: { valueField, unitField, label, suffix }
     * 返回 { _html } 标记，由渲染器特殊处理
     */
    stat_card: function (rows, config, meta) {
      var row = rows[0] || {}
      var value = row[config.valueField]
      var unit = config.unit || ''
      var label = config.label || (meta && meta.schema && meta.schema[config.valueField]) || ''
      var warn = config.warnThreshold != null && value >= config.warnThreshold
      return {
        _html: '<div class="num ' + (warn ? 'warn' : '') + '">' +
               value + (unit ? '<span style="font-size:14px;margin-left:2px">' + unit + '</span>' : '') +
               '</div><div>' + label + '</div>',
        _isHtml: true
      }
    },

    /**
     * 地图 + 飞线 + 呼吸点（需要先注册 china 地图）
     * config: {
     *   center: [lng,lat], zoom,
     *   nodes: [{ name, coord:[lng,lat], valueField }],
     *   lines: [{ from:'节点名', to:'节点名' }]   // 飞线起终点（按 node.name 匹配）
     * }
     * 注意：地图的 coords 在 config 里静态声明（LLM 从数据理解节点地理），
     *       valueField 指向 rows 里的数值字段（呼吸点大小）。
     */
    map: function (rows, config, meta) {
      // 按 name 建 rows 索引，方便按节点名取数值
      var nameField = config.nameField || 'name'
      var rowByName = {}
      rows.forEach(function (r) { rowByName[r[nameField]] = r })

      var nodes = (config.nodes || []).map(function (n) {
        var row = rowByName[n.name] || {}
        var val = n.valueField ? row[n.valueField] : (n.value || 0)
        return { name: n.name, value: [n.coord[0], n.coord[1], val] }
      })
      var nodeMap = {}
      nodes.forEach(function (n) { nodeMap[n.name] = n })

      var lines = (config.lines || []).map(function (l) {
        var from = nodeMap[l.from], to = nodeMap[l.to]
        if (!from || !to) return null
        return { coords: [from.value.slice(0, 2), to.value.slice(0, 2)] }
      }).filter(Boolean)

      return {
        geo: {
          map: 'china',
          zoom: config.zoom || 1.2,
          center: config.center || [105, 36],
          itemStyle: { areaColor: 'rgba(43,139,255,0.10)', borderColor: 'rgba(55,224,255,0.45)', borderWidth: 0.6 },
          emphasis: { itemStyle: { areaColor: 'rgba(55,224,255,0.22)' }, label: { color: '#cfe3ff' } }
        },
        series: [
          {
            type: 'lines', coordinateSystem: 'geo', zlevel: 2,
            effect: { show: true, period: 4, trailLength: 0.4, symbol: 'arrow', symbolSize: 6, color: '#37e0ff' },
            lineStyle: { color: '#37e0ff', width: 1, opacity: 0.5, curveness: 0.3 },
            data: lines
          },
          {
            type: 'effectScatter', coordinateSystem: 'geo', zlevel: 3,
            rippleEffect: { period: 3, scale: 4, brushType: 'stroke' },
            symbolSize: function (v) { return Math.max(6, v[2] / 12) },
            itemStyle: { color: '#37e0ff', shadowBlur: 10, shadowColor: '#37e0ff' },
            label: { show: true, formatter: '{b}', position: 'right', color: '#cfe3ff' },
            data: nodes
          }
        ]
      }
    }
  }

  /**
   * 类型转换时的 config 字段映射（关键：数据不动，只调字段映射）
   * 因为不同图表类型的 config 字段名不同（bar 用 categoryField，pie 用 nameField），
   * 转换时要把字段名对应过去。rows 不动。
   */
  var TypeMigrations = {
    // bar/line ↔ pie：categoryField→nameField, valueFields[0]→valueField
    'bar->pie': function (cfg) {
      return { nameField: cfg.categoryField, valueField: (cfg.valueFields && cfg.valueFields[0]) || 'value', donut: cfg.donut }
    },
    'line->pie': function (cfg) { return TypeMigrations['bar->pie'](cfg) },
    'pie->bar': function (cfg) {
      return { categoryField: cfg.nameField, valueFields: [cfg.valueField], seriesNames: [(cfg.seriesNames && cfg.seriesNames[0]) || '值'], colors: cfg.colors }
    },
    'pie->line': function (cfg) {
      return { categoryField: cfg.nameField, valueFields: [cfg.valueField], seriesNames: [(cfg.seriesNames && cfg.seriesNames[0]) || '值'], colors: cfg.colors, smooth: true }
    },
    'bar->line': function (cfg) { cfg.smooth = true; return cfg },
    'line->bar': function (cfg) { cfg.smooth = false; return cfg },
    'bar->gauge': function (cfg) {
      return { valueField: (cfg.valueFields && cfg.valueFields[0]) || 'value', min: 0, max: 100 }
    },
    'line->gauge': function (cfg) { return TypeMigrations['bar->gauge'](cfg) },
    'pie->gauge': function (cfg) { return { valueField: cfg.valueField, min: 0, max: 100 } }
  }

  /** 执行类型迁移：fromType → toType，返回新 config */
  function migrateConfig(config, fromType, toType) {
    if (fromType === toType) return config
    var key = fromType + '->' + toType
    var fn = TypeMigrations[key]
    if (fn) return fn(Object.assign({}, config))
    // 无显式迁移规则：尽力保留（可能字段名不匹配，由编辑面板让用户重选）
    return Object.assign({}, config)
  }

  root.ChartAdapters = { adapters: Adapters, migrateConfig: migrateConfig, PALETTE: PALETTE }
})(typeof self !== 'undefined' ? self : this)
