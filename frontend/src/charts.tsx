import { useEffect, useRef } from 'react'
import * as echarts from 'echarts/core'
import { BarChart, CandlestickChart, LineChart } from 'echarts/charts'
import { DataZoomComponent, GridComponent, LegendComponent, MarkAreaComponent, MarkLineComponent, MarkPointComponent, TitleComponent, TooltipComponent } from 'echarts/components'
import { CanvasRenderer } from 'echarts/renderers'

// only the pieces the app uses (keeps the first download small)
echarts.use([LineChart, BarChart, CandlestickChart, GridComponent, TooltipComponent, LegendComponent, DataZoomComponent,
  MarkLineComponent, MarkAreaComponent, MarkPointComponent, TitleComponent, CanvasRenderer])
import { Analysis, Row, inr } from './lib'

export function EChart({ option, style }: { option: any; style?: React.CSSProperties }) {
  const el = useRef<HTMLDivElement>(null)
  const chart = useRef<echarts.ECharts>()
  useEffect(() => {
    chart.current = echarts.init(el.current!)
    const ro = new ResizeObserver(() => chart.current?.resize())
    ro.observe(el.current!)
    return () => { ro.disconnect(); chart.current?.dispose() }
  }, [])
  useEffect(() => { try { chart.current?.setOption(option, true) } catch (e) { console.error(e) } }, [option])
  return <div ref={el} style={{ width: '100%', height: '100%', ...style }} />
}

const GREEN = '#16a34a', RED = '#dc2626', BLUE = '#2563eb'

function splitSign(xs: number[], ys: number[]) {
  const pos: (number[] | [number, null])[] = [], neg: (number[] | [number, null])[] = []
  for (let i = 0; i < xs.length; i++) {
    if (i > 0 && (ys[i - 1] > 0) !== (ys[i] > 0)) {
      const x0 = xs[i - 1] + ((0 - ys[i - 1]) * (xs[i] - xs[i - 1])) / (ys[i] - ys[i - 1])
      pos.push([x0, 0]); neg.push([x0, 0])
    }
    pos.push([xs[i], ys[i] > 0 ? ys[i] : null]); neg.push([xs[i], ys[i] <= 0 ? ys[i] : null])
  }
  return { pos, neg }
}

export function payoffOption(a: Analysis, spot: number, chain: Row[], step: number, showOI: boolean) {
  const { pos, neg } = splitSign(a.grid, a.expiry)
  const oiCe = showOI ? chain.filter((r) => r.ce && r.strike >= a.lo && r.strike <= a.hi).map((r) => [r.strike - step * 0.18, r.ce!.oi]) : []
  const oiPe = showOI ? chain.filter((r) => r.pe && r.strike >= a.lo && r.strike <= a.hi).map((r) => [r.strike + step * 0.18, r.pe!.oi]) : []
  return {
    animation: false,
    grid: { left: 64, right: 24, top: 28, bottom: 36 },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'cross' },
      formatter: (ps: any[]) => {
        const x = ps[0]?.value?.[0]
        const lines = ps.filter((p) => p.seriesType === 'line' && p.value[1] != null).map((p) => `${p.marker}${p.seriesName}: <b>${inr(p.value[1], 0)}</b>`)
        return `Price: <b>${inr(x, 1)}</b> (${(((x - spot) / spot) * 100).toFixed(2)}%)<br/>${lines.join('<br/>')}`
      },
    },
    xAxis: { type: 'value', min: Math.round(a.lo), max: Math.round(a.hi), axisLabel: { formatter: (v: number) => inr(v, 0) }, splitLine: { show: false } },
    yAxis: [
      { type: 'value', name: 'P&L', nameLocation: 'middle', nameGap: 50, axisLabel: { formatter: (v: number) => inr(v, 0) }, splitLine: { lineStyle: { color: '#eef0f3' } } },
      { type: 'value', show: false },
    ],
    series: [
      { name: 'On expiry', type: 'line', showSymbol: false, connectNulls: false, lineStyle: { width: 2, color: RED }, itemStyle: { color: RED }, areaStyle: { opacity: 0.12, color: RED }, data: neg },
      {
        name: 'On expiry ', type: 'line', showSymbol: false, connectNulls: false, lineStyle: { width: 2, color: GREEN }, itemStyle: { color: GREEN }, areaStyle: { opacity: 0.12, color: GREEN },
        data: pos,
        markLine: {
          symbol: 'none', silent: true,
          data: [
            { xAxis: spot, lineStyle: { color: '#111', type: 'solid', width: 1 }, label: { formatter: `Spot: ${inr(spot)}`, position: 'end', color: '#111' } },
            { yAxis: 0, lineStyle: { color: '#9ca3af', type: 'solid', width: 1 }, label: { show: false } },
          ],
        },
      },
      { name: 'Today (T+0)', type: 'line', showSymbol: false, lineStyle: { width: 1.6, type: 'dashed', color: BLUE }, itemStyle: { color: BLUE }, data: a.grid.map((x, i) => [x, a.t0[i]]) },
      { name: 'Call OI', type: 'bar', yAxisIndex: 1, barWidth: 5, itemStyle: { color: 'rgba(22,163,74,.18)' }, data: oiCe, tooltip: { show: false } },
      { name: 'Put OI', type: 'bar', yAxisIndex: 1, barWidth: 5, itemStyle: { color: 'rgba(220,38,38,.18)' }, data: oiPe, tooltip: { show: false } },
    ],
  }
}

export function seriesOption(s: { times: string[]; ohlc: number[][]; pnl: number[] }, mode: 'strategy' | 'index' | 'both', label: string) {
  const showIdx = mode !== 'strategy', showPnl = mode !== 'index'
  const series: any[] = []
  const yAxis: any[] = []
  if (showPnl) {
    yAxis.push({ type: 'value', name: 'P&L', position: 'left', scale: true, splitLine: { lineStyle: { color: '#eef0f3' } } })
    series.push({
      name: 'Strategy P&L', type: 'line', showSymbol: false, data: s.pnl, yAxisIndex: 0, lineStyle: { width: 2, color: BLUE }, itemStyle: { color: BLUE }, areaStyle: { opacity: 0.08, color: BLUE },
      markLine: { symbol: 'none', silent: true, data: [{ yAxis: 0 }], lineStyle: { color: '#9ca3af' }, label: { show: false } },
    })
  }
  if (showIdx) {
    yAxis.push({ type: 'value', name: label, position: showPnl ? 'right' : 'left', scale: true, splitLine: { show: !showPnl, lineStyle: { color: '#eef0f3' } } })
    series.push({ name: label, type: 'candlestick', data: s.ohlc, yAxisIndex: yAxis.length - 1, itemStyle: { color: GREEN, color0: RED, borderColor: GREEN, borderColor0: RED } })
  }
  return {
    animation: false,
    grid: { left: 64, right: 64, top: 30, bottom: 60 },
    tooltip: { trigger: 'axis', axisPointer: { type: 'cross' } },
    legend: { top: 0 },
    xAxis: { type: 'category', data: s.times, boundaryGap: true },
    yAxis,
    dataZoom: [{ type: 'inside' }, { type: 'slider', height: 18, bottom: 8 }],
    series,
  }
}
