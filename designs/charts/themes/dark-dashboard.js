/*
 * dark-dashboard —— 数据大屏暗色科技风主题
 *
 * 色彩令牌对齐 ai-dashboard 项目（server/prompts/coder.system.md「色彩令牌」表）：
 *   深底  #04102e → #02071a   主青 #37e0ff   主蓝 #2b8bff / #1d6cff
 *   正文  #cfe3ff / #8fb4e4 / #7ea6d8
 *   语义  好 #2ee6a8  警 #ffb84d  危 #ff4d5e  无数据 #5b6b85
 *
 * 用法：先 <script src="./echarts.min.js"></script>，再引入本文件，
 *      然后 echarts.init(dom, 'dark-dashboard')。
 */
;(function (root, factory) {
  if (typeof define === 'function' && define.amd) {
    define(['echarts'], factory)
  } else if (typeof exports === 'object' && typeof module === 'object') {
    factory(require('echarts'))
  } else {
    factory(root.echarts)
  }
})(typeof self !== 'undefined' ? self : this, function (echarts) {
  if (!echarts || echarts.getCoordinateSystemDimensions) {
    // 已注册过则跳过
    if (echarts && echarts.__darkDashboardThemeRegistered) return
  }

  var TOKENS = {
    ink: '#cfe3ff',        // 正文
    inkSub: '#8fb4e4',     // 次级文字
    inkFaint: '#7ea6d8',   // 弱文字
    cyan: '#37e0ff',       // 主青
    blue: '#2b8bff',       // 主蓝
    blue2: '#1d6cff',
    good: '#2ee6a8',
    warn: '#ffb84d',
    warn2: '#ff9d5c',
    bad: '#ff4d5e',
    none: '#5b6b85',
    line: 'rgba(127,166,216,.18)',   // 半透明分隔/网格线
    lineStrong: 'rgba(127,166,216,.32)',
    panel: 'rgba(43,139,255,.06)'    // 面板浅底
  }

  // 调色板：主青 + 主蓝 + 语义色，6 色够大屏用，不彩虹
  var palette = [TOKENS.cyan, TOKENS.blue, TOKENS.good, TOKENS.warn, TOKENS.bad, TOKENS.inkFaint]

  var theme = {
    color: palette,
    backgroundColor: 'transparent', // 大屏底色由 .stage 渐变控制，图表透明叠在上面
    textStyle: {
      fontFamily: '"PingFang SC","Microsoft YaHei",sans-serif',
      color: TOKENS.ink
    },
    title: {
      textStyle: { color: TOKENS.ink, fontWeight: 700 },
      subtextStyle: { color: TOKENS.inkSub }
    },
    legend: {
      textStyle: { color: TOKENS.inkSub },
      inactiveColor: TOKENS.none,
      pageTextStyle: { color: TOKENS.inkSub },
      pageIconColor: TOKENS.inkFaint,
      pageIconInactiveColor: TOKENS.none
    },
    tooltip: {
      backgroundColor: 'rgba(4,16,46,.92)',
      borderColor: TOKENS.lineStrong,
      borderWidth: 1,
      padding: [8, 12],
      textStyle: { color: TOKENS.ink, fontSize: 12 },
      axisPointer: {
        lineStyle: { color: TOKENS.cyan, type: 'dashed', width: 1 },
        crossStyle: { color: TOKENS.cyan, type: 'dashed', width: 1 },
        label: { color: '#04102e', backgroundColor: TOKENS.cyan }
      }
    },
    categoryAxis: axisTheme(TOKENS),
    valueAxis: axisTheme(TOKENS),
    logAxis: axisTheme(TOKENS),
    timeAxis: axisTheme(TOKENS),
    radar: {
      axisName: { color: TOKENS.inkSub },
      splitLine: { lineStyle: { color: TOKENS.line } },
      splitArea: { areaStyle: { color: ['transparent', 'rgba(127,166,216,.04)'] } },
      axisLine: { lineStyle: { color: TOKENS.line } }
    },
    gauge: {
      axisLine: { lineStyle: { color: [[1, TOKENS.lineStrong]] } },
      axisTick: { lineStyle: { color: TOKENS.lineStrong } },
      splitLine: { lineStyle: { color: TOKENS.inkFaint } },
      axisLabel: { color: TOKENS.inkFaint },
      detail: { color: TOKENS.ink },
      title: { color: TOKENS.inkSub }
    },
    map: {
      itemStyle: {
        areaColor: 'rgba(43,139,255,.12)',
        borderColor: TOKENS.blue,
        borderWidth: 0.6
      },
      emphasis: {
        itemStyle: { areaColor: TOKENS.cyan, borderColor: TOKENS.cyan, borderWidth: 1 },
        label: { color: '#04102e', fontWeight: 700 }
      },
      label: { color: TOKENS.inkSub }
    },
    graph: {
      color: palette,
      label: { color: TOKENS.ink },
      lineStyle: { color: TOKENS.lineStrong, opacity: 0.6 }
    },
    candlestick: {
      itemStyle: { color: TOKENS.good, color0: TOKENS.bad, borderColor: TOKENS.good, borderColor0: TOKENS.bad }
    },
    // 各系列默认带一点辉光描边，强化「大屏感」
    line: { lineStyle: { width: 2 }, symbolSize: 6, symbol: 'circle' },
    bar: { itemStyle: { borderRadius: [2, 2, 0, 0] } },
    pie: { itemStyle: { borderColor: '#04102e', borderWidth: 1 } },
    scatter: { itemStyle: { shadowBlur: 8, shadowColor: 'rgba(55,224,255,.5)' } }
  }

  function axisTheme(t) {
    return {
      axisLine: { lineStyle: { color: t.lineStrong } },
      axisTick: { lineStyle: { color: t.line } },
      axisLabel: { color: t.inkSub },
      splitLine: { show: true, lineStyle: { color: t.line, type: 'dashed' } },
      splitArea: { show: false }
    }
  }

  echarts.registerTheme('dark-dashboard', theme)
  echarts.__darkDashboardThemeRegistered = true
})
