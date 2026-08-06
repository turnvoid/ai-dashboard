/**
 * editor.js — 适配器架构版编辑器（按图表类型分面板）
 *
 * 配套 echarts-inspector.js（适配器架构）。
 * 与旧版差异：
 *   - 按 data-chart 类型渲染不同面板（bar/line/pie/gauge/stat_card 各自字段）
 *   - 字段下拉框选项来自 D[i].数据.schema（用户选字段而非手填）
 *   - 改类型时调 ChartAdapters.migrateConfig（只调字段映射，数据不动）
 *   - 改完发 updateChart 指令，inspector 重跑适配器
 */
;(function () {
  'use strict'

  var iframe = document.getElementById('preview')
  var editorBody = document.getElementById('editorBody')
  var statusEl = document.getElementById('status')
  var liveTip = document.getElementById('liveTip')

  var current = null  // { region, chartType, sourceKey, config, isField, field, value }
  var schemaCache = {}  // { sourceKey: {schema, meta} }
  var history = []
  var justApplied = false  // applyUpdate 后置 true，防止 hover pick 覆盖用户刚改的面板
  var editing = false  // 鼠标在编辑面板内时 true，暂停 hover-to-select
  editorBody.addEventListener('mouseenter', function () { editing = true })
  editorBody.addEventListener('mouseleave', function () { editing = false })

  function fitIframe() {
    var wrap = iframe.parentElement
    var scale = Math.min(wrap.clientWidth / 1920, wrap.clientHeight / 1080) * 0.98
    iframe.style.transform = 'scale(' + scale + ')'
  }
  window.addEventListener('resize', fitIframe)
  iframe.addEventListener('load', fitIframe)

  // ============ 接收 iframe 事件 ============
  window.addEventListener('message', function (e) {
    var d = e.data
    if (!d || !d.type) return

    if (d.type === 'pick') {
      // 防护：用户正在编辑面板时（鼠标在 editorBody 内），忽略 hover pick 覆盖
      if (editing) return
      // 防护：刚 applyUpdate 后，hover timer 可能延迟触发 pick 读到 iframe 旧类型，覆盖用户刚改的面板。
      if (justApplied && current && d.region === current.region) return
      justApplied = false
      current = {
        region: d.region, chartType: d.chartType, sourceKey: d.sourceKey,
        config: d.config ? JSON.parse(JSON.stringify(d.config)) : {},
        isField: d.isField, field: d.field, value: d.value
      }
      statusEl.textContent = d.region || d.field || '已选中'
      statusEl.classList.add('active')
      if (d.sourceKey && !schemaCache[d.sourceKey]) {
        iframe.contentWindow.postMessage({ type: 'getSchema', sourceKey: d.sourceKey }, '*')
      }
      renderEditor()
    }
    if (d.type === 'schema') {
      schemaCache[d.sourceKey] = { schema: d.schema, meta: d.meta }
      if (current && current.sourceKey === d.sourceKey) renderEditor()  // schema 到了，重渲染面板
    }
    if (d.type === 'refreshed') {
      liveTip.classList.remove('flash'); void liveTip.offsetWidth; liveTip.classList.add('flash')
      liveTip.textContent = '数据已刷新 ' + new Date().toLocaleTimeString('zh-CN')
    }
  })

  function renderEditor() {
    if (!current) { editorBody.innerHTML = '<div class="empty"><p>未选中</p></div>'; return }
    if (current.isField) {
      renderFieldEditor(current.field, current.value)
    } else if (current.chartType) {
      renderChartEditor(current.chartType, current.config, current.sourceKey)
    } else {
      editorBody.innerHTML = '<div class="info-box"><div>选中区域：' + current.region + '</div></div>'
    }
  }

  // ============ 图表编辑面板（按类型分）============
  function renderChartEditor(chartType, config, sourceKey) {
    var schemaInfo = schemaCache[sourceKey] || { schema: {}, meta: {} }
    var fields = Object.keys(schemaInfo.schema)
    var fieldOptions = fields.map(function (f) { return '<option value="' + esc(f) + '">' + esc(f) + ' (' + esc(schemaInfo.schema[f]) + ')</option>' }).join('')

    // 通用：类型切换（带迁移）
    var typeSelector = '<div class="section"><div class="section-title">图表类型（切换时自动迁移字段映射）</div>' +
      '<div class="field"><select id="chartType">' +
      ['bar', 'line', 'pie', 'gauge'].map(function (t) { return '<option value="' + t + '"' + (t === chartType ? ' selected' : '') + '>' + t + '</option>' }).join('') +
      '</select></div></div>'

    // 按类型渲染专属面板
    var specific = ''
    if (chartType === 'bar' || chartType === 'line') specific = renderBarLinePanel(config, fieldOptions, chartType)
    else if (chartType === 'pie') specific = renderPiePanel(config, fieldOptions)
    else if (chartType === 'gauge') specific = renderGaugePanel(config, fieldOptions)

    editorBody.innerHTML =
      '<div class="info-box">' +
      '<div><span class="key">区域：</span><span class="val">' + current.region + '</span></div>' +
      '<div><span class="key">类型：</span><span class="val">' + chartType + '</span></div>' +
      '<div><span class="key">数据源：</span><span class="val">' + sourceKey + '</span></div>' +
      '<div><span class="key">可用字段：</span><span class="val">' + (fields.join(', ') || '加载中…') + '</span></div>' +
      '</div>' + typeSelector + specific +
      '<button class="apply-btn" id="btnApply">应用（适配器重算 + setOption）</button>' +
      '<p class="note">改完点应用 → inspector 调 ChartAdapters[type](rows, config) 重算 option</p>'

    document.getElementById('btnApply').onclick = function () {
      var newType = document.getElementById('chartType').value
      var newConfig = collectConfig(chartType, config)
      // 类型变了：迁移 config 字段映射（数据不动）—— 用 ChartTool 统一入口
      if (newType !== chartType) {
        newConfig = window.ChartTool.migrate(newConfig, chartType, newType)
      }
      applyUpdate(newType, newConfig, chartType, config)
    }
  }

  // bar/line 面板：类目字段 + 多系列（数值字段 + 名称 + 颜色）
  function renderBarLinePanel(config, fieldOptions, type) {
    var valueFields = config.valueFields || []
    var seriesHtml = valueFields.map(function (f, i) {
      var color = (config.colors && config.colors[i]) || '#37e0ff'
      var name = (config.seriesNames && config.seriesNames[i]) || f
      return '<div class="series-item">' +
        '<div class="si-head">系列 ' + (i + 1) + '</div>' +
        '<div class="field"><label>数值字段</label><select class="vf" data-idx="' + i + '">' + selectOption(fieldOptions, f) + '</select></div>' +
        '<div class="field"><label>系列名称</label><input class="sn" data-idx="' + i + '" value="' + esc(name) + '"></div>' +
        '<div class="field"><label>颜色</label><div class="color-row"><input type="color" class="sc" data-idx="' + i + '" value="' + color + '"><input class="sct" data-idx="' + i + '" value="' + color + '"></div></div>' +
        '</div>'
    }).join('')
    return '<div class="section"><div class="section-title">' + type + ' 配置</div>' +
      '<div class="field"><label>类目字段（X 轴）</label><select id="catField">' + selectOption(fieldOptions, config.categoryField) + '</select></div>' +
      '<div class="section-title">数值系列</div>' + seriesHtml +
      (type === 'line' ? '<div class="field"><label><input type="checkbox" id="smooth" ' + (config.smooth !== false ? 'checked' : '') + '> 平滑曲线</label></div>' +
        '<div class="field"><label><input type="checkbox" id="area" ' + (config.area ? 'checked' : '') + '> 面积填充</label></div>' : '') +
      '</div>'
  }

  // pie 面板：名称字段 + 数值字段 + 环形开关
  function renderPiePanel(config, fieldOptions) {
    return '<div class="section"><div class="section-title">pie 配置</div>' +
      '<div class="field"><label>名称字段（扇区名）</label><select id="nameField">' + selectOption(fieldOptions, config.nameField) + '</select></div>' +
      '<div class="field"><label>数值字段（扇区大小）</label><select id="valueField">' + selectOption(fieldOptions, config.valueField) + '</select></div>' +
      '<div class="field"><label><input type="checkbox" id="donut" ' + (config.donut ? 'checked' : '') + '> 环形</label></div></div>'
  }

  // gauge 面板：值字段 + min/max + 阈值
  function renderGaugePanel(config, fieldOptions) {
    return '<div class="section"><div class="section-title">gauge 配置</div>' +
      '<div class="field"><label>数值字段</label><select id="gValueField">' + selectOption(fieldOptions, config.valueField) + '</select></div>' +
      (config.nameField ? '<div class="field"><label>名称字段（多仪表时）</label><select id="gNameField">' + selectOption(fieldOptions, config.nameField) + '</select></div>' : '') +
      '<div class="field"><label>量程</label><div class="color-row"><input id="gMin" type="number" value="' + (config.min != null ? config.min : 0) + '" style="flex:1"><span style="padding:0 8px">~</span><input id="gMax" type="number" value="' + (config.max != null ? config.max : 100) + '" style="flex:1"></div></div></div>'
  }

  /** 从 DOM 收集 config（按当前类型） */
  function collectConfig(chartType, oldConfig) {
    var cfg = JSON.parse(JSON.stringify(oldConfig))
    var get = function (id) { var el = document.getElementById(id); return el ? el.value : null }
    var getChecked = function (id) { var el = document.getElementById(id); return el ? el.checked : false }

    if (chartType === 'bar' || chartType === 'line') {
      cfg.categoryField = get('catField')
      var vfs = [], sns = [], scs = []
      document.querySelectorAll('.vf').forEach(function (el, i) { vfs.push(el.value); sns.push(document.querySelector('.sn[data-idx="' + i + '"]').value); scs.push(document.querySelector('.sc[data-idx="' + i + '"]').value) })
      cfg.valueFields = vfs; cfg.seriesNames = sns; cfg.colors = scs
      if (chartType === 'line') { cfg.smooth = getChecked('smooth'); cfg.area = getChecked('area') }
    } else if (chartType === 'pie') {
      cfg.nameField = get('nameField'); cfg.valueField = get('valueField'); cfg.donut = getChecked('donut')
    } else if (chartType === 'gauge') {
      cfg.valueField = get('gValueField')
      var nf = get('gNameField'); if (nf) cfg.nameField = nf
      cfg.min = +get('gMin'); cfg.max = +get('gMax')
    }
    return cfg
  }

  function applyUpdate(newType, newConfig, oldType, oldConfig) {
    history.push({ region: current.region, chartType: oldType, config: oldConfig })
    document.getElementById('btnUndo').disabled = false
    iframe.contentWindow.postMessage({ type: 'updateChart', region: current.region, chartType: newType, config: newConfig }, '*')
    current.chartType = newType; current.config = newConfig
    justApplied = true  // 阻止后续 hover pick 覆盖（iframe 属性异步更新期间的旧值）
    setTimeout(function () { justApplied = false }, 1500)  // 1.5s 后恢复响应
    statusEl.textContent = '已应用 → ' + current.region + ' (' + newType + ')'
    renderChartEditor(newType, newConfig, current.sourceKey)
  }

  // ============ 单值编辑器 ============
  function renderFieldEditor(field, value) {
    editorBody.innerHTML =
      '<div class="info-box"><div><span class="key">字段：</span><span class="val">' + field + '</span></div>' +
      '<div><span class="key">当前值：</span><span class="val">' + esc(String(value || '')) + '</span></div></div>' +
      '<div class="section"><div class="section-title">修改值</div>' +
      '<div class="field"><label>新值</label><input id="fieldVal" value="' + esc(String(value || '')) + '"></div></div>' +
      '<button class="apply-btn" id="btnApplyField">应用</button>'
    document.getElementById('btnApplyField').onclick = function () {
      var v = document.getElementById('fieldVal').value
      history.push({ type: 'field', field: field, old: value })
      document.getElementById('btnUndo').disabled = false
      iframe.contentWindow.postMessage({ type: 'setField', field: field, value: v }, '*')
      current.value = v; statusEl.textContent = '已改 ' + field
    }
  }

  // ============ 撤销 ============
  document.getElementById('btnUndo').onclick = function () {
    var op = history.pop()
    if (!op) return
    if (op.chartType) iframe.contentWindow.postMessage({ type: 'updateChart', region: op.region, chartType: op.chartType, config: op.config }, '*')
    else if (op.field) iframe.contentWindow.postMessage({ type: 'setField', field: op.field, value: op.old }, '*')
    if (!history.length) document.getElementById('btnUndo').disabled = true
  }
  document.getElementById('btnRefresh').onclick = function () { iframe.contentWindow.postMessage({ type: 'refresh' }, '*') }

  // ============ 工具 ============
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] }) }
  function selectOption(options, value) { return options.replace('value="' + esc(value) + '"', 'value="' + esc(value) + '" selected') }
})()
