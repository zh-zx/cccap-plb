import { Chart, useChartTheme } from '../../components/chart';

// F8 库存·按年份图：分组柱（采购/发放/损耗 3 系列）+ 剩余库存折线叠加，单 y 轴（单位张数）。
// 库存可为负（历史发放多于已记录采购）→ x 轴线 onZero 画在 0 处，负值折线落在零线下方。
// 色序经 dataviz validator 亮暗两模式验证（ok/info/danger/warn 相邻对 normal ΔE≥16.1、CVD ΔE≥10.6）：
// 采购=ok 绿、发放=info 蓝、损耗=danger 红、库存折线=warn 琥珀。
// 不用 accent：ok/info/danger/warn 在亮暗主题间不变（图表不随主题换色），且用户切换 accent 预设
// （如 ocean 蓝）不会与发放蓝撞色。dark 模式 info 对暗面 2.88:1 为 WARN，由图表下方按年份表格兜底。

export type YearRow = { year: string; purchased: number; issued: number; lost: number; stock: number };

const MONO = "'JetBrains Mono', ui-monospace, monospace";

export default function InventoryChart({ byYear }: { byYear: YearRow[] }) {
  const th = useChartTheme();
  // 防御性排序：4 位年份升序、其余（未知年份桶）垫底——服务端已按此序返回，这里兜底
  const rows = [...byYear].sort((a, b) => {
    const ua = !/^\d{4}$/.test(a.year), ub = !/^\d{4}$/.test(b.year);
    if (ua !== ub) return ua ? 1 : -1;
    return a.year.localeCompare(b.year);
  });
  const cats = rows.map(r => (r.year === '未知年份' ? '未知' : r.year));
  return (
    <Chart option={{
      legend: {
        top: 0, icon: 'roundRect', itemWidth: 10, itemHeight: 10,
        textStyle: { color: th.dim, fontSize: 11 },
      },
      grid: { left: 6, right: 18, top: 36, bottom: 6, containLabel: true },
      tooltip: {
        trigger: 'axis', axisPointer: { type: 'shadow' },
        backgroundColor: th.surface, borderColor: th.border,
        textStyle: { color: th.text, fontSize: 12 },
        valueFormatter: (v: any) => `${v} 张`,
      },
      xAxis: {
        type: 'category', data: cats,
        axisLabel: { color: th.dim, fontFamily: MONO, fontSize: 11, interval: 0 },
        axisLine: { onZero: true, lineStyle: { color: th.border } },
        axisTick: { show: false },
      },
      yAxis: {
        type: 'value', minInterval: 1,
        axisLabel: { color: th.dim, fontFamily: MONO, fontSize: 11 },
        splitLine: { show: true, lineStyle: { color: th.border, width: 1 } },
      },
      series: [
        { name: '采购', type: 'bar', data: rows.map(r => r.purchased), barMaxWidth: 18, itemStyle: { color: th.ok, borderRadius: [3, 3, 0, 0] } },
        { name: '发放', type: 'bar', data: rows.map(r => r.issued), barMaxWidth: 18, itemStyle: { color: th.info, borderRadius: [3, 3, 0, 0] } },
        { name: '损耗', type: 'bar', data: rows.map(r => r.lost), barMaxWidth: 18, itemStyle: { color: th.danger, borderRadius: [3, 3, 0, 0] } },
        { name: '剩余库存', type: 'line', data: rows.map(r => r.stock), symbol: 'circle', symbolSize: 6, lineStyle: { width: 2, color: th.warn }, itemStyle: { color: th.warn } },
      ],
    }} />
  );
}
