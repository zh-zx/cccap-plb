import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../../api';
import { StatCard } from '../../components/ui';
import { Chart, useChartTheme } from '../../components/chart';

type Bucket = { k: string; c: number };
type Summary = {
  samples_total: number; isolates_total: number; due_overdue: number; due_soon: number;
  by_result: Bucket[]; by_country: Bucket[]; by_host: Bucket[]; by_year: Bucket[]; by_genotype: Bucket[];
};
type Th = ReturnType<typeof useChartTheme>;

const MONO = "'JetBrains Mono', ui-monospace, monospace";
const DISPLAY = "'Fraunces', Georgia, serif";

function palette(th: Th): string[] {
  return [th.accent, th.ok, th.warn, th.danger, th.dim];
}

// 横向柱状 Top N（类别轴反转 → 最大值在顶部）
function hbarOption(th: Th, rows: Bucket[], color: string, monoAxis = false) {
  const data = rows.slice(0, 10);
  const cats = data.map(d => d.k).reverse();
  const vals = data.map(d => d.c).reverse();
  return {
    color: [color],
    grid: { left: 6, right: 20, top: 6, bottom: 6, containLabel: true },
    tooltip: {
      trigger: 'axis', axisPointer: { type: 'shadow' },
      backgroundColor: th.surface, borderColor: th.border,
      textStyle: { color: th.text, fontSize: 12 },
    },
    xAxis: {
      type: 'value',
      axisLabel: { color: th.dim, fontFamily: MONO, fontSize: 11 },
      axisLine: { lineStyle: { color: th.border } },
      splitLine: { lineStyle: { color: th.border } },
    },
    yAxis: {
      type: 'category', data: cats,
      axisLine: { show: false }, axisTick: { show: false },
      axisLabel: { color: th.text, fontSize: 11, fontFamily: monoAxis ? MONO : undefined },
    },
    series: [{
      type: 'bar', data: vals, barWidth: '62%',
      itemStyle: { color, borderRadius: [0, 4, 4, 0] },
    }],
  };
}

// 结果状态甜甜圈：成功→ok / Failed→danger / 存疑→warn / 其余→dim
function resultColor(th: Th, k: string): string {
  if (k === '成功') return th.ok;
  if (k === 'Failed') return th.danger;
  if (k === '存疑') return th.warn;
  return th.dim;
}
function donutOption(th: Th, rows: Bucket[]) {
  const total = rows.reduce((s, d) => s + d.c, 0);
  return {
    tooltip: {
      trigger: 'item', formatter: '{b}: {c} ({d}%)',
      backgroundColor: th.surface, borderColor: th.border,
      textStyle: { color: th.text, fontSize: 12 },
    },
    legend: {
      bottom: 0, icon: 'roundRect', itemWidth: 10, itemHeight: 10,
      textStyle: { color: th.dim, fontSize: 11 },
    },
    title: {
      text: String(total), subtext: '总计', left: 'center', top: '38%',
      textStyle: { color: th.text, fontSize: 26, fontWeight: 700, fontFamily: DISPLAY },
      subtextStyle: { color: th.dim, fontSize: 11 },
    },
    series: [{
      type: 'pie', radius: ['55%', '78%'], center: ['50%', '45%'],
      avoidLabelOverlap: true, label: { show: false }, labelLine: { show: false },
      itemStyle: { borderColor: th.surface, borderWidth: 2 },
      data: rows.map(d => ({ name: d.k, value: d.c, itemStyle: { color: resultColor(th, d.k) } })),
    }],
  };
}

// 寄主饼图
function pieOption(th: Th, rows: Bucket[]) {
  return {
    color: palette(th),
    tooltip: {
      trigger: 'item', formatter: '{b}: {c} ({d}%)',
      backgroundColor: th.surface, borderColor: th.border,
      textStyle: { color: th.text, fontSize: 12 },
    },
    legend: {
      type: 'scroll', bottom: 0, icon: 'roundRect', itemWidth: 10, itemHeight: 10,
      textStyle: { color: th.dim, fontSize: 11 },
    },
    series: [{
      type: 'pie', radius: ['0%', '70%'], center: ['50%', '44%'],
      itemStyle: { borderColor: th.surface, borderWidth: 2 },
      label: { color: th.dim, fontSize: 11 },
      data: rows.slice(0, 10).map(d => ({ name: d.k, value: d.c })),
    }],
  };
}

// 采集年份平滑面积折线
function lineOption(th: Th, rows: Bucket[]) {
  const data = [...rows].sort((a, b) => String(a.k).localeCompare(String(b.k)));
  return {
    grid: { left: 6, right: 18, top: 16, bottom: 6, containLabel: true },
    tooltip: {
      trigger: 'axis',
      backgroundColor: th.surface, borderColor: th.border,
      textStyle: { color: th.text, fontSize: 12 },
    },
    xAxis: {
      type: 'category', boundaryGap: false, data: data.map(d => d.k),
      axisLabel: { color: th.dim, fontFamily: MONO, fontSize: 11 },
      axisLine: { lineStyle: { color: th.border } }, axisTick: { show: false },
    },
    yAxis: {
      type: 'value', minInterval: 1,
      axisLabel: { color: th.dim, fontFamily: MONO, fontSize: 11 },
      splitLine: { lineStyle: { color: th.border } },
    },
    series: [{
      type: 'line', smooth: true, symbol: 'circle', symbolSize: 7,
      data: data.map(d => d.c),
      lineStyle: { color: th.accent, width: 2.5 },
      itemStyle: { color: th.accent },
      areaStyle: { color: th.accent, opacity: 0.12 },
    }],
  };
}

export default function Charts() {
  const th = useChartTheme();
  const [s, setS] = useState<Summary | null>(null);
  const [err, setErr] = useState('');

  useEffect(() => {
    (async () => {
      try { setS(await api<Summary>('/api/stats/summary')); }
      catch (e: any) { setErr(e?.message || '加载失败'); }
    })();
  }, []);

  if (err) return <div className="card card-pad"><span className="muted">{err}</span></div>;

  if (!s) {
    return (
      <div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(200px,1fr))', gap: 'var(--sp-4)', marginBottom: 'var(--sp-5)' }}>
          {[0, 1, 2, 3].map(i => <div key={i} className="skeleton" style={{ height: 104, borderRadius: 'var(--radius)' }} />)}
        </div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(330px,1fr))', gap: 'var(--sp-4)' }}>
          {[0, 1, 2, 3, 4].map(i => <div key={i} className="skeleton" style={{ height: 360, borderRadius: 'var(--radius)' }} />)}
        </div>
      </div>
    );
  }

  const card = (title: string, node: ReactNode, hint?: string) => (
    <div className="card card-pad">
      <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 10 }}>
        <div className="label">{title}</div>
        {hint && <div className="muted num" style={{ fontSize: 'var(--fs-xs)' }}>{hint}</div>}
      </div>
      {node}
    </div>
  );
  const empty = <div className="muted" style={{ fontSize: 'var(--fs-sm)', padding: '60px 0', textAlign: 'center' }}>暂无数据</div>;

  return (
    <div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(200px,1fr))', gap: 'var(--sp-4)', marginBottom: 'var(--sp-5)' }}>
        <StatCard label="FTA 样品" value={s.samples_total} hint="累计登记样品" tone="accent" />
        <StatCard label="菌株" value={s.isolates_total} hint="分离培养入库" />
        <StatCard label="逾期传代" value={s.due_overdue} hint="需立即处理" tone={s.due_overdue > 0 ? 'danger' : undefined} />
        <StatCard label="临期传代" value={s.due_soon} hint="30 天内到期" tone={s.due_soon > 0 ? 'warn' : undefined} />
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(330px,1fr))', gap: 'var(--sp-4)' }}>
        {card('按国别 Top 10', s.by_country.length ? <Chart option={hbarOption(th, s.by_country, th.accent)} style={{ height: 300 }} /> : empty, `${s.by_country.length} 国`)}
        {card('按结果状态', s.by_result.length ? <Chart option={donutOption(th, s.by_result)} style={{ height: 300 }} /> : empty)}
        {card('按基因型 Top 10', s.by_genotype.length ? <Chart option={hbarOption(th, s.by_genotype, th.ok, true)} style={{ height: 300 }} /> : empty)}
        {card('按寄主', s.by_host.length ? <Chart option={pieOption(th, s.by_host)} style={{ height: 300 }} /> : empty)}
        {card('按采集年份', s.by_year.length ? <Chart option={lineOption(th, s.by_year)} style={{ height: 300 }} /> : empty, `${s.by_year.length} 个年份`)}
      </div>
    </div>
  );
}
