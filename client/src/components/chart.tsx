import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import * as echarts from 'echarts';

function cssv(name: string) { return getComputedStyle(document.documentElement).getPropertyValue(name).trim(); }

export function useChartTheme() {
  const [v, setV] = useState(0);
  useEffect(() => {
    const obs = new MutationObserver(() => setV(x => x + 1));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-accent'] });
    return () => obs.disconnect();
  }, []);
  void v;
  const root = document.documentElement;
  return {
    dark: root.getAttribute('data-theme') === 'dark',
    accent: cssv('--accent') || '#2F7A3A', ok: cssv('--ok') || '#1E8A46',
    info: cssv('--info') || '#2563A8',
    warn: cssv('--warn') || '#C77800', danger: cssv('--danger') || '#C62828',
    text: cssv('--text') || '#14150F', dim: cssv('--text-dim') || '#7C7B70',
    border: cssv('--border') || '#E7E4D8', surface: cssv('--surface') || '#FCFBF7',
  };
}

export function Chart({ option, style }: { option: echarts.EChartsCoreOption; style?: CSSProperties }) {
  const el = useRef<HTMLDivElement>(null);
  const inst = useRef<echarts.ECharts | null>(null);
  useEffect(() => {
    if (!el.current) return;
    inst.current = echarts.init(el.current, undefined, { renderer: 'svg' });
    const ro = new ResizeObserver(() => inst.current?.resize());
    ro.observe(el.current);
    return () => { ro.disconnect(); inst.current?.dispose(); inst.current = null; };
  }, []);
  useEffect(() => { if (inst.current && option) inst.current.setOption(option, true); }, [option]);
  return <div ref={el} style={{ width: '100%', height: 280, ...style }} />;
}
