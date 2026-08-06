/**
 * echarts-inspector.js — 适配器架构版（重写）
 *
 * 与旧版的差异：
 *   - 图表来源是 [data-chart] 声明（不是完整 option）
 *   - 渲染走适配器：adapters[chartType](rows, config, meta) → option → echarts.setOption
 *   - 数据从 D 数组运行时读（data-source 定位），数据变 → 适配器重算 → 自动更新
 *   - 拾取器用 hover-to-select（echarts 地图吞 click）
 *
 * 设计文档：designs/charts-visual-edit/ADAPTER.md
 * 依赖：echarts.min.js + chart-adapters.js（必须先于本文件加载）
 */
;(function () {
  'use strict'

  var Adapters = window.ChartAdapters && window.ChartAdapters.adapters
  if (!Adapters) { console.error('[inspector] chart-adapters.js 未加载'); return }

  // ============ 1. 图表实例管理 ============
  // 每个 [data-chart] 容器对应一个 echarts 实例，用 data-region 作 key
  var instances = {}  // { region: { chart, container, type, sourceKey, config } }

  /** 从 D 数组按 data-source 定位数据项 */
  function findDataItem(D, sourceKey) {
    if (!Array.isArray(D)) return null
    // 先尝试按"用途"关键词匹配
    var byUsage = D.find(function (x) { return x.用途 && x.用途.indexOf(sourceKey) >= 0 })
    if (byUsage) return byUsage
    // 再尝试按 source 字段匹配
    return D.find(function (x) { return x.source === sourceKey }) || null
  }

  /** 渲染单个图表声明 */
  function renderOne(container, D) {
    var region = container.dataset.region
    var chartType = container.dataset.chart
    var sourceKey = container.dataset.source
    var config = JSON.parse(container.dataset.config || '{}')

    var dataItem = findDataItem(D, sourceKey) || { 数据: { rows: [] } }
    var rows = (dataItem.数据 && dataItem.数据.rows) || []
    var meta = dataItem.数据 || {}

    var adapter = Adapters[chartType]
    if (!adapter) { console.warn('[inspector] 未知图表类型:', chartType); return }

    var result = adapter(rows, config, meta)

    // stat_card 是纯 HTML，不走 echarts
    if (result._isHtml) {
      var target = container.querySelector('.chart') || container
      target.innerHTML = result._html
      instances[region] = { container: container, type: chartType, sourceKey: sourceKey, config: config, isHtml: true }
      return
    }

    // echarts 图表
    var chartDom = container.querySelector('.chart') || container
    var inst = window.echarts.getInstanceByDom(chartDom)
    if (!inst) {
      inst = window.echarts.init(chartDom, 'dark-dashboard')
    }
    inst.setOption(result, true)  // notMerge=true，整体替换
    instances[region] = { chart: inst, container: container, type: chartType, sourceKey: sourceKey, config: config }
  }

  /** 扫描所有 [data-chart] 声明并渲染 */
  function renderAll(D) {
    document.querySelectorAll('[data-chart]').forEach(function (c) { renderOne(c, D) })
  }

  // ============ 2. 数据加载 + 动态刷新 ============
  var _dataCache = null
  async function loadData() {
    if (_dataCache) return _dataCache
    try {
      var res = await fetch('./data.json')
      _dataCache = await res.json()
    } catch (e) {
      _dataCache = []
    }
    return _dataCache
  }

  async function refreshAll() {
    _dataCache = null
    var D = await loadData()
    renderAll(D)
    window.parent && window.parent.postMessage({ type: 'refreshed', at: Date.now() }, '*')
  }

  // ============ 3. 拾取器（Shadow-DOM + hover-to-select）============
  function initInspector() {
    var host = document.createElement('div')
    host.id = 'inspector-host'
    host.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:99999;pointer-events:none;'
    document.body.appendChild(host)
    var root = host.attachShadow({ mode: 'open' })
    root.innerHTML = '<style>' +
      '.hl{position:fixed;border:2px solid #37e0ff;background:rgba(55,224,255,0.10);pointer-events:none;z-index:99998;transition:all .05s}' +
      '.sel{position:fixed;border:2px dashed #ff6b9d;pointer-events:none;z-index:99997}' +
      '.tip{position:fixed;background:#153737;color:#3ee2b0;padding:3px 8px;border-radius:3px;font:11px/1.4 monospace;pointer-events:none;z-index:99999;white-space:nowrap}' +
      '</style><div class="hl" id="hl" style="display:none"></div><div class="sel" id="sel" style="display:none"></div><div class="tip" id="tip" style="display:none"></div>'
    var hl = root.getElementById('hl'), sel = root.getElementById('sel'), tip = root.getElementById('tip')

    function rectOf(el) { var r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height } }
    function show(box, node, text) {
      box.style.display = 'block'; box.style.left = node.x + 'px'; box.style.top = node.y + 'px'
      box.style.width = node.w + 'px'; box.style.height = node.h + 'px'
      if (text !== undefined) { tip.style.display = 'block'; tip.textContent = text; tip.style.left = node.x + 'px'; tip.style.top = (node.y - 20) + 'px' }
    }
    function hide(box) { box.style.display = 'none' }

    function findTarget(el) {
      // 优先 [data-chart]（图表），再 [data-field]（单值）
      var chart = el.closest('[data-chart]')
      var field = el.closest('[data-field]')
      return { chart: chart, field: field, target: chart || field }
    }

    var hoverTimer = null
    var lastKey = null

    function pickTarget(target) {
      var region = target.dataset.region
      var key = region + '|' + (target.dataset.chart || '') + '|' + (target.dataset.field || '')
      if (key === lastKey) return
      lastKey = key
      show(sel, rectOf(target))

      var info = { type: 'pick', rect: rectOf(target), region: region }

      if (target.hasAttribute('data-chart')) {
        // 图表：回传 chart 类型 + config + 数据源信息
        info.chartType = target.dataset.chart
        info.sourceKey = target.dataset.source
        info.config = JSON.parse(target.dataset.config || '{}')
        info.isChart = true
        // 回传数据源的字段清单（编辑面板的字段下拉框要用）
        var inst = instances[region]
        if (inst) { info.rows = []; info.schema = {} }
      } else if (target.hasAttribute('data-field')) {
        info.field = target.dataset.field
        info.value = target.textContent
        info.isField = true
      }
      window.parent && window.parent.postMessage(info, '*')
    }

    document.addEventListener('mousemove', function (e) {
      if (e.target.id === 'inspector-host' || host.contains(e.target)) { hide(hl); tip.style.display = 'none'; clearTimeout(hoverTimer); return }
      var found = findTarget(e.target)
      if (found.target) {
        var label = found.chart ? ('chart: ' + found.chart.dataset.chart) : ('field: ' + found.field.dataset.field)
        show(hl, rectOf(found.target), label)
        clearTimeout(hoverTimer)
        ;(function (t) { hoverTimer = setTimeout(function () { pickTarget(t) }, 400) })(found.target)
      } else {
        hide(hl); tip.style.display = 'none'; clearTimeout(hoverTimer)
      }
    })

    // click 兜底（非 echarts 元素如 data-field）
    document.addEventListener('click', function (e) {
      if (e.target.id === 'inspector-host' || host.contains(e.target)) return
      var found = findTarget(e.target)
      if (!found.target) return
      if (found.chart) return  // 图表由 hover-to-select 处理
      e.preventDefault(); e.stopPropagation()
      pickTarget(found.target)
    }, true)

    // 父窗指令
    window.addEventListener('message', function (e) {
      var d = e.data
      if (!d) return
      // 更新图表声明（改 config 或改类型）→ 重新渲染该图表
      if (d.type === 'updateChart' && d.region) {
        var container = document.querySelector('[data-region="' + d.region + '"]')
        if (!container) return
        if (d.chartType) container.setAttribute('data-chart', d.chartType)
        if (d.config) container.setAttribute('data-config', JSON.stringify(d.config))
        // 重新渲染这一个图表
        loadData().then(function (D) { renderOne(container, D) })
      }
      if (d.type === 'setField' && d.field) {
        var node = document.querySelector('[data-field="' + d.field + '"]')
        if (node) node.textContent = d.value
      }
      if (d.type === 'refresh') refreshAll()
      if (d.type === 'highlight' && d.region) {
        var n = document.querySelector('[data-region="' + d.region + '"]')
        if (n) show(sel, rectOf(n))
      }
      // 父窗请求某数据源的 schema（编辑面板字段下拉框用）
      if (d.type === 'getSchema' && d.sourceKey) {
        loadData().then(function (D) {
          var item = findDataItem(D, d.sourceKey)
          window.parent && window.parent.postMessage({
            type: 'schema', sourceKey: d.sourceKey,
            schema: (item && item.数据 && item.数据.schema) || {},
            meta: (item && item.数据 && item.数据.meta) || {}
          }, '*')
        })
      }
    })
  }

  // ============ 4. 主入口 ============
  async function init() {
    initInspector()
    await refreshAll()
    setInterval(refreshAll, 3000)  // 动态刷新
  }

  window.EchartsInspector = { renderAll: renderAll, refreshAll: refreshAll, instances: instances }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init)
  else init()
})()
