import { useEffect, useRef, useState } from 'react';
import * as echarts from 'echarts';
import { api } from '../../api';
import { useChartTheme } from '../../components/chart';

export default function MapView() {
  const th = useChartTheme();
  const el = useRef<HTMLDivElement>(null);
  const inst = useRef<echarts.ECharts | null>(null);
  const [dim, setDim] = useState<'result' | 'country'>('result');
  const [bucket, setBucket] = useState('');   // '' = raw
  const [data, setData] = useState<any>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => { (async () => { const geo = await (await fetch('/world.json')).json(); echarts.registerMap('world', geo); if (el.current) inst.current = echarts.init(el.current, undefined, { renderer: 'canvas' }); setReady(true); })(); return () => { inst.current?.dispose(); inst.current = null; }; }, []);
  async function load() { const d = await api('/api/stats/map' + (bucket ? `?bucket=${bucket}` : '')); setData(d); }
  useEffect(() => { if (ready) load(); }, [bucket, ready]);
  useEffect(() => { if (ready && data) render(data); }, [th, dim, ready, data]);

  function render(d: any) {
    if (!inst.current) return;
    const colorFor = (p: any) => { if (dim === 'result') return p.result === '成功' ? th.ok : p.result === 'Failed' ? th.danger : p.result === '存疑' ? th.warn : th.accent; return th.accent; };
    const pts = (d.points || []).map((p: any) => ({ value: [p.lng, p.lat], country: p.country, result: p.result, count: p.count }));
    inst.current.setOption({
      tooltip: { formatter: (x: any) => `${x.data.country || ''} ${x.data.result ? '· ' + x.data.result : ''}${x.data.count ? ' · ' + x.data.count + ' 个' : ''}` },
      geo: { map: 'world', roam: true, itemStyle: { areaColor: th.dark ? '#161a13' : '#ECEAE0', borderColor: th.border }, emphasis: { disabled: true } },
      series: [{ type: 'scatter', coordinateSystem: 'geo', data: pts, symbolSize: (val: any, params: any) => Math.max(6, Math.min(26, Math.sqrt(params.data.count || 1) * 6)), itemStyle: { color: (p: any) => colorFor(p.data), opacity: 0.85 } }],
    }, true);
  }

  return (
    <div>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', marginBottom: 'var(--sp-4)', flexWrap: 'wrap' }}>
        <select className="select" style={{ width: 150 }} value={dim} onChange={e => setDim(e.target.value as any)}><option value="result">按结果着色</option><option value="country">统一色</option></select>
        <select className="select" style={{ width: 170 }} value={bucket} onChange={e => setBucket(e.target.value)}><option value="">原始点位</option><option value="1">网格聚合 1°</option><option value="0.5">网格聚合 0.5°</option></select>
        <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{data ? `${(data.points || []).length} 个点位 · 覆盖 ${data.by_country.length} 国` : '加载中…'}</div>
      </div>
      <div className="card card-pad"><div ref={el} style={{ width: '100%', height: '62vh', minHeight: 420 }} />{!ready && <div className="skeleton" style={{ height: '62vh' }} />}</div>
      {data && data.by_country.length > 0 && (
        <div className="card card-pad" style={{ marginTop: 'var(--sp-4)' }}>
          <div className="label" style={{ marginBottom: 8 }}>各国样品数</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {data.by_country.slice(0, 24).map((c: any) => <span key={c.k} className="pill"><span className="mono">{c.k}</span> <span className="num">{c.c}</span></span>)}
          </div>
        </div>
      )}
    </div>
  );
}
