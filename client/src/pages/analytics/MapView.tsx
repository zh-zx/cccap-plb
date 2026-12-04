import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import * as echarts from 'echarts';
import { api } from '../../api';
import { useChartTheme } from '../../components/chart';
import { projectGeoJson, toMerc } from '../../map/proj';
import type { CoordSys } from '../../map/proj';
import { effectiveAttribution, effectiveCoordSys, getDef } from '../../map/basemaps';
import type { MapCfg } from '../../map/basemaps';
import { TileLayer } from '../../map/tilelayer';

type Th = ReturnType<typeof useChartTheme>;
type Gen = { g: string; c: number };
type CountryRow = { country: string; total: number; mix: number; lat: number; lng: number; genotypes: Gen[] };
type PointRow = { lng: number; lat: number; country?: string | null; host?: string | null; result?: string | null; genotypes?: string[]; count?: number };
type ViewSel = 'auto' | 'country' | 'point' | 'choropleth';
type EffMode = 'country' | 'point' | 'choropleth';
type CountryCount = { k: string; c: number };

// 国别字典 code（server/src/db/schema.js 种子）→ public/world.json 的 feature 名。
// 名字逐个读自 world.json 的 properties.name，勿凭记忆修改。易错项：
//   韩国 = "Korea"（"Dem. Rep. Korea" 才是朝鲜）· 老挝 = "Lao PDR" · 格鲁吉亚 = "Georgia"
// 注意：本离线底图无独立台湾（TW）要素（台湾岛并入 China 的 MultiPolygon），TW 故意不映射，
// 避免把台湾样品数错误并入中国；未知 code 原样透传，ECharts 匹配不到就忽略（不崩）。
const GEO_NAME: Record<string, string> = {
  CN: 'China', JP: 'Japan', KR: 'Korea', KP: 'Dem. Rep. Korea', VN: 'Vietnam',
  BD: 'Bangladesh', PK: 'Pakistan', KZ: 'Kazakhstan', KG: 'Kyrgyzstan', PH: 'Philippines',
  NP: 'Nepal', BT: 'Bhutan', LA: 'Lao PDR', TH: 'Thailand',
  ID: 'Indonesia', IDN: 'Indonesia',
  GE: 'Georgia', GEO: 'Georgia',
  IN: 'India', IND: 'India',
  UZ: 'Uzbekistan', MY: 'Malaysia', IR: 'Iran', IQ: 'Iraq', KE: 'Kenya',
  MM: 'Myanmar', KH: 'Cambodia', LK: 'Sri Lanka', MN: 'Mongolia',
  PE: 'Peru', EC: 'Ecuador', CO: 'Colombia', BO: 'Bolivia', MX: 'Mexico',
  US: 'United States', GB: 'United Kingdom', NL: 'Netherlands', RU: 'Russia',
  ET: 'Ethiopia', UG: 'Uganda', RW: 'Rwanda', TZ: 'Tanzania',
};

// ---- 颜色工具：给 visualMap 造 accent 连续色阶（亮/暗主题方向相反：低=淡，高=深/更亮）----
function hexToRgb(hex: string): [number, number, number] | null {
  const s = hex.trim();
  const m6 = /^#?([0-9a-f]{6})$/i.exec(s);
  if (m6) { const n = parseInt(m6[1], 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; }
  const m3 = /^#?([0-9a-f]{3})$/i.exec(s);
  if (m3) { const t = m3[1]; return [parseInt(t[0] + t[0], 16), parseInt(t[1] + t[1], 16), parseInt(t[2] + t[2], 16)]; }
  return null;
}
function mixHex(a: string, b: string, t: number): string {
  const A = hexToRgb(a), B = hexToRgb(b);
  if (!A || !B) return a;
  const c = [0, 1, 2].map(i => Math.round(A[i] + (B[i] - A[i]) * t));
  return '#' + c.map(v => v.toString(16).padStart(2, '0')).join('');
}
function accentRamp(th: Th): string[] {
  const pole = th.dark ? '#000000' : '#FFFFFF';    // 低端：淡出到白(亮主题) / 沉入黑(暗主题)
  const high = th.dark ? '#FFFFFF' : '#000000';   // 高端：继续加深(亮主题) / 提亮(暗主题)
  return [
    mixHex(th.accent, pole, 0.78),
    mixHex(th.accent, pole, 0.45),
    th.accent,
    mixHex(th.accent, high, 0.35),
  ];
}
const MONO = "'JetBrains Mono', ui-monospace, monospace";
const MIXED = '混合';      // 样品携带 >1 基因型
const UNTESTED = '未测';   // 无基因型记录（服务端国家构成里也叫这个）
const ZOOM_TO_POINTS = 4;  // 缩放达到该倍数 → 自动切到点位模式
const LEGEND_CAP = 12;

// 12 色分类色板：中饱和 / 中高对比，浅底(米白)与暗底(墨绿黑)都可辨识，且刻意避开语义色(成功/警示/危险)
const PALETTE = [
  '#3D6FB4', '#E2843C', '#3F9A5B', '#C4453F', '#8A5FB0', '#2E9AA6',
  '#D96C9E', '#8C7A3F', '#5A6B8C', '#7BAA4A', '#C9A227', '#3C5A4E',
];
const MIXED_COLOR = '#8E94A6';   // 中性灰 + 斜纹：表示"该样品是混合感染"
const MIXED_STRIPE = 'repeating-linear-gradient(135deg,#8E94A6 0 3px,#DDE1E8 3px 6px)';

const clampZoom = (z: number) => Math.max(0.2, Math.min(80, z || 1));

// 世界矢量按坐标系预投影后注册（world / world:gcj02 / world:bd09），memoize；
// world.json 原始数据只 fetch 一次，换坐标系的代价仅是一次内存投影。
let rawWorldPromise: Promise<any> | null = null;
const projectedMaps: Partial<Record<CoordSys, Promise<string>>> = {};
function ensureWorldMap(sys: CoordSys): Promise<string> {
  const name = sys === 'wgs84' ? 'world' : `world:${sys}`;
  if (!projectedMaps[sys]) {
    projectedMaps[sys] = (rawWorldPromise ||= fetch('/world.json').then(r => r.json()))
      .then(raw => { echarts.registerMap(name, projectGeoJson(raw, sys) as any); return name; });
  }
  return projectedMaps[sys]!;
}

function resultColor(th: Th, r?: string | null): string {
  if (r === '成功') return th.ok;
  if (r === 'Failed') return th.danger;
  if (r === '存疑' || r === '对照') return th.warn;
  return th.dim;
}

const swBase: CSSProperties = { width: 12, height: 12, borderRadius: 3, flex: '0 0 auto', display: 'inline-block' };

export default function MapView() {
  const th = useChartTheme();
  const el = useRef<HTMLDivElement>(null);
  const tileEl = useRef<HTMLDivElement>(null);
  const inst = useRef<echarts.ECharts | null>(null);
  const tileRef = useRef<TileLayer | null>(null);
  const tileRaf = useRef(0);
  const disposedRef = useRef(false);
  const cacheRef = useRef<Record<string, { mode: string; points: PointRow[] }>>({});
  const zoomRef = useRef(1);
  const syncingRef = useRef(false);

  const [ready, setReady] = useState(false);
  const [err, setErr] = useState('');
  const [viewSel, setViewSel] = useState<ViewSel>('auto');
  const [autoMode, setAutoMode] = useState<EffMode>('country');
  const [dim, setDim] = useState<'genotype' | 'result'>('genotype');
  const [bucket, setBucket] = useState('');            // '' = 原始点位（仅点位模式生效）
  const [countries, setCountries] = useState<CountryRow[] | null>(null);
  const [points, setPoints] = useState<PointRow[] | null>(null);
  const [byCountry, setByCountry] = useState<CountryCount[] | null>(null);   // 填色模式：/api/stats/map 的 by_country
  const [gridMode, setGridMode] = useState(false);
  const [pLoading, setPLoading] = useState(false);
  const [dictOrder, setDictOrder] = useState<string[]>([]);
  const [zoomLabel, setZoomLabel] = useState(1);
  const calibRef = useRef<number | null>(null);

  // ---- 在线底图状态（v1.29.0）：fail 时隐藏瓦片层并回退实色离线图 ----
  const [coordSys, setCoordSys] = useState<CoordSys>('wgs84');
  const [mapName, setMapName] = useState('world');
  const [baseActive, setBaseActive] = useState(false);
  const [baseFail, setBaseFail] = useState(false);
  const [baseLabel, setBaseLabel] = useState('');
  const [attribution, setAttribution] = useState('');
  const baseFailRef = useRef(false);
  baseFailRef.current = baseFail;
  const baseActiveRef = useRef(false);
  baseActiveRef.current = baseActive;

  const mode: EffMode = viewSel === 'auto' ? autoMode : viewSel;
  const viewRef = useRef<ViewSel>(viewSel);
  viewRef.current = viewSel;   // georoam 回调里读最新视图，避免闭包过期

  // ---- 底图 + 实例 ----
  useEffect(() => {
    disposedRef.current = false;
    (async () => {
      try {
        // 底图配置：接口失败（未登录/网络）时按离线处理，不影响地图本身
        let cfg: MapCfg | null = null;
        try { cfg = await api<MapCfg>('/api/settings/map'); } catch { cfg = null; }
        if (disposedRef.current) return;
        const def = getDef(cfg?.provider || 'offline');
        const sys = cfg ? effectiveCoordSys(def, cfg) : 'wgs84';
        const name = await ensureWorldMap(sys);
        if (disposedRef.current || !el.current) return;
        setCoordSys(sys);
        setMapName(name);
        if (cfg && def.scheme !== 'none' && tileEl.current) {
          setBaseActive(true);
          setBaseLabel(def.label);
          setAttribution(effectiveAttribution(def, cfg));
          const layer = new TileLayer(tileEl.current, def, cfg);
          layer.onStatus(s => { if (!disposedRef.current) setBaseFail(s === 'fail'); });
          tileRef.current = layer;
        }
        inst.current = echarts.init(el.current, undefined, { renderer: 'canvas' });
        inst.current.on('georoam', onGeoRoam);
        inst.current.on('georoam', scheduleTileSync);
        inst.current.on('finished', scheduleTileSync);
        setReady(true);
      } catch (e: any) { setErr('离线底图加载失败：' + (e?.message || e)); }
    })();
    const ro = el.current ? new ResizeObserver(() => { inst.current?.resize(); scheduleTileSync(); }) : null;
    if (ro && el.current) ro.observe(el.current);
    return () => {
      disposedRef.current = true;
      ro?.disconnect();
      if (calibRef.current) window.clearTimeout(calibRef.current);
      if (tileRaf.current) cancelAnimationFrame(tileRaf.current);
      tileRef.current?.dispose();
      tileRef.current = null;
      inst.current?.dispose();
      inst.current = null;
    };
  }, []);

  function scheduleCalibrate(delay: number) {
    if (calibRef.current) window.clearTimeout(calibRef.current);
    calibRef.current = window.setTimeout(calibrate, delay);
  }

  // ---- 瓦片层同步：convertToPixel 两点标定 米→像素 线性仿射，rAF 合并 ----
  function scheduleTileSync() {
    if (tileRaf.current) return;
    tileRaf.current = requestAnimationFrame(() => { tileRaf.current = 0; syncTiles(); });
  }

  function syncTiles() {
    const chart = inst.current;
    const layer = tileRef.current;
    if (!chart || !layer || baseFailRef.current || !baseActiveRef.current) return;
    // 填色模式底图由 map series 自绘，仿射取自 seriesIndex；其余模式取 geo
    const target = viewRef.current === 'choropleth' ? { seriesIndex: 0 } : { geoIndex: 0 };
    try {
      const xa = (chart.convertToPixel(target, [-1e6, 0]) as number[])[0];
      const xb = (chart.convertToPixel(target, [1e6, 0]) as number[])[0];
      const ya = (chart.convertToPixel(target, [0, -1e6]) as number[])[1];
      const yb = (chart.convertToPixel(target, [0, 1e6]) as number[])[1];
      if (![xa, xb, ya, yb].every(Number.isFinite)) return;
      layer.update({
        ox: (xa + xb) / 2, sx: (xb - xa) / 2e6,
        oy: (ya + yb) / 2, sy: (yb - ya) / 2e6,
        w: chart.getWidth(), h: chart.getHeight(),
      });
    } catch { /* 图表尚未完成布局时忽略，下一次 finished 会再同步 */ }
  }

  function retryBasemap() {
    const layer = tileRef.current;
    if (!layer) return;
    layer.setVisible(true);
    layer.retry();
    setBaseFail(false);
  }

  // 带滞回：放大到 4× 进点位，缩回 3.2× 以下才回国家，避免阈值附近反复横跳
  function nextMode(cur: EffMode, z: number): EffMode {
    if (cur === 'point') return z < ZOOM_TO_POINTS * 0.8 ? 'country' : cur;
    return z >= ZOOM_TO_POINTS ? 'point' : cur;
  }

  // ---- 缩放驱动的模式切换 ----
  // georoam 事件的 p.zoom 是"本次步长倍率"(滚轮缩放)；平移只带 dx/dy。累乘得到绝对缩放，
  // 再用 ECharts 同步写回 model 的 geo.zoom 校准（读不到就保留累加器；双击/触控等路径不带 zoom 时也能纠正）。
  function onGeoRoam(p: any) {
    if (syncingRef.current) return;
    // 填色模式由 map series 自身的 roam 处理；geo 已隐藏，别让它的事件污染缩放累加器
    if (viewRef.current === 'choropleth') return;
    if (p && typeof p.zoom === 'number' && p.zoom > 0) zoomRef.current = clampZoom(zoomRef.current * p.zoom);
    const z = zoomRef.current;
    setAutoMode(prev => nextMode(prev, z));
    setZoomLabel(z);
    scheduleCalibrate(140);
  }

  function calibrate() {
    let z: unknown;
    try {
      const geo = (inst.current as any)?.getModel?.()?.getComponent?.('geo', 0);
      z = geo?.get?.('zoom');
    } catch { z = undefined; }
    if (typeof z !== 'number' || !(z > 0) || Math.abs(z - 1) < 1e-6) return;   // 未写回 → 保留累加器
    zoomRef.current = clampZoom(z);
    setZoomLabel(zoomRef.current);
    setAutoMode(prev => nextMode(prev, zoomRef.current));
  }

  // 手动切换时把底图缩放同步过去（点位模式=放大到阈值，国家模式=退回全局）
  // 注意：ECharts 的 geoRoam 缩放以 originX/originY 为锚点，缺省会算出 NaN 把底图弄丢，必须显式给视口中心。
  function syncZoom(target: number) {
    const chart = inst.current;
    if (!chart) return;
    const ratio = target / (zoomRef.current || 1);
    if (!Number.isFinite(ratio) || Math.abs(ratio - 1) < 1e-3) return;
    syncingRef.current = true;
    try {
      chart.dispatchAction({ type: 'geoRoam', componentType: 'geo', geoIndex: 0, zoom: ratio, originX: chart.getWidth() / 2, originY: chart.getHeight() / 2 });
    } catch { /* 同步失败不影响模式切换 */ }
    zoomRef.current = clampZoom(target);
    setZoomLabel(zoomRef.current);
    window.setTimeout(() => { syncingRef.current = false; }, 0);
    scheduleCalibrate(220);   // 让 model 里的真实缩放回来纠正
  }

  function pickView(v: ViewSel) {
    setViewSel(v);
    if (v === 'point') { setAutoMode('point'); syncZoom(Math.max(zoomRef.current, ZOOM_TO_POINTS)); }
    else if (v === 'country' || v === 'choropleth') { setAutoMode('country'); syncZoom(1); }   // 填色=看全局，退回落差以保底图与色阶同尺度
    else setAutoMode(zoomRef.current >= ZOOM_TO_POINTS ? 'point' : 'country');
  }

  // ---- 数据 ----
  useEffect(() => { (async () => { try { const d = await api('/api/dict?group=genotype'); setDictOrder((d.items || []).map((i: any) => i.code)); } catch { /* 字典缺失时退化为按观测频率着色 */ } })(); }, []);
  useEffect(() => {
    if (!ready) return;
    api('/api/stats/map?group=country').then(d => setCountries(d.countries || [])).catch(e => setErr(e?.message || '加载失败'));
  }, [ready]);
  // 填色模式的按国计数（by_country: [{k:code,c:count}]）；成功后常驻，失败可重试
  useEffect(() => {
    if (!ready || mode !== 'choropleth' || byCountry) return;
    let alive = true;
    api('/api/stats/map').then(d => { if (alive) setByCountry(d.by_country || []); }).catch(e => { if (alive) setErr(e?.message || '加载失败'); });
    return () => { alive = false; };
  }, [ready, mode, byCountry]);
  useEffect(() => {
    if (!ready || mode !== 'point') return;
    const hit = cacheRef.current[bucket];
    if (hit) { setPoints(hit.points); setGridMode(hit.mode === 'grid'); return; }
    let alive = true; setPLoading(true);
    api('/api/stats/map' + (bucket ? `?bucket=${bucket}` : ''))
      .then(d => { if (!alive) return; cacheRef.current[bucket] = { mode: d.mode, points: d.points || [] }; setPoints(d.points || []); setGridMode(d.mode === 'grid'); })
      .catch(e => { if (alive) setErr(e?.message || '加载失败'); })
      .finally(() => { if (alive) setPLoading(false); });
    return () => { alive = false; };
  }, [ready, mode, bucket]);

  // ---- 基因型 → 颜色（字典顺序优先，字典外按观测频率追加，超出 12 个循环色板） ----
  const present = useMemo(() => {
    // 计数以国家聚合为准；点位仅用于补出聚合里缺失的基因型（如样品无国家形心），避免同一份数据被数两遍
    const tally: Record<string, number> = {};
    const fromCountry = new Set<string>();
    let mixed = 0, untested = 0;
    for (const c of countries || []) {
      mixed += c.mix || 0;
      for (const g of c.genotypes) {
        if (g.g === UNTESTED) { untested += g.c; continue; }
        tally[g.g] = (tally[g.g] || 0) + g.c; fromCountry.add(g.g);
      }
    }
    for (const p of points || []) {
      const gs = p.genotypes || [];
      // 国家聚合可用时混合/未测由聚合给出；否则退回逐点统计
      if (!countries?.length) { if (gs.length === 0) untested++; else if (gs.length > 1) mixed++; }
      for (const g of gs) if (g !== UNTESTED && !fromCountry.has(g)) tally[g] = (tally[g] || 0) + 1;
    }
    const observed = Object.keys(tally);
    const known = dictOrder.filter(code => observed.includes(code));
    const rest = observed.filter(code => !dictOrder.includes(code)).sort((a, b) => tally[b] - tally[a]);
    return { codes: [...known, ...rest], tally, mixed, untested };
  }, [countries, points, dictOrder]);

  const colorOf = useMemo(() => {
    const map = new Map<string, string>();
    present.codes.forEach((code, i) => map.set(code, PALETTE[i % PALETTE.length]));
    return (code: string) => map.get(code) || PALETTE[0];
  }, [present]);

  // 单样品着色：0 基因型→未测空心，>1→混合斜纹，1→按基因型
  function pointStyle(p: PointRow): any {
    if (dim === 'result' && !gridMode) return { color: resultColor(th, p.result) };
    return genotypeStyle(p.genotypes?.length ? (p.genotypes.length > 1 ? MIXED : p.genotypes[0]) : UNTESTED);
  }
  function genotypeStyle(key: string): any {
    if (key === UNTESTED) return { color: 'transparent', borderColor: th.dim, borderWidth: 1.4 };
    if (key === MIXED) return { color: MIXED_COLOR, decal: { symbol: 'rect', color: th.dark ? 'rgba(255,255,255,.28)' : 'rgba(255,255,255,.7)', dashArrayX: [1, 0], dashArrayY: [3, 5], rotation: -Math.PI / 4 } };
    return { color: colorOf(key) };
  }

  // ---- 渲染 ----
  useEffect(() => {
    if (ready) render();
  }, [th, mode, dim, gridMode, present, countries, points, byCountry, ready, coordSys, mapName, baseFail, baseActive]);

  function swatch(key: string): CSSProperties {
    if (key === MIXED) return { ...swBase, background: MIXED_STRIPE };
    if (key === UNTESTED) return { ...swBase, background: 'transparent', border: `1.4px dashed ${th.dim}` };
    return { ...swBase, background: colorOf(key) };
  }

  function render() {
    const chart = inst.current;
    if (!chart) return;
    // 经纬度(WGS-84) → 服务商基准 → 墨卡托米；tooltip 仍展示原始经纬度
    const P = (lng: number, lat: number) => toMerc(lng, lat, coordSys);
    const tiles = baseActive && !baseFail;
    // 在线底图上叠半透明面纱：亮色=白雾 34%，暗色=墨绿雾 32%；离线时用原来的实色
    const baseArea = tiles ? (th.dark ? 'rgba(22,26,21,.32)' : 'rgba(255,255,255,.34)') : (th.dark ? '#161A15' : '#ECEAE0');
    const ramp = accentRamp(th);
    const tt: any = {
      backgroundColor: th.surface, borderColor: th.border, borderWidth: 1,
      textStyle: { color: th.text, fontSize: 12, fontFamily: MONO }, extraCssText: 'box-shadow:var(--shadow-2);border-radius:8px;',
    };
    const head = `<div style="font-family:${MONO};font-size:11px;letter-spacing:.06em;color:${th.dim};text-transform:uppercase;margin-bottom:4px">CCCAP · 晚疫病菌</div>`;
    const dot = (key: string) => {
      const un = key === UNTESTED, mx = key === MIXED;
      const bg = un ? 'transparent' : mx ? MIXED_STRIPE : colorOf(key);
      const bc = un ? th.dim : mx ? (th.dark ? '#0E120E' : th.surface) : colorOf(key);
      return `<i style="display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:6px;background:${bg};border:1px ${un ? 'dashed' : 'solid'} ${bc}"></i>`;
    };

    let series: any;
    let visualMap: any = [];
    if (mode === 'choropleth') {
      // choropleth：countryCode → world.json feature 名；未收录 code 原样透传（匹配不到即忽略）
      const rows = byCountry || [];
      const maxC = Math.max(2, ...rows.map(r => r.c));
      const sumC = rows.reduce((s, r) => s + r.c, 0) || 1;
      series = {
        type: 'map', map: mapName, aspectScale: 1, roam: true, zlevel: 2, selectedMode: false,
        itemStyle: { areaColor: baseArea, borderColor: th.border, borderWidth: 0.8 },
        emphasis: {
          itemStyle: { areaColor: mixHex(th.accent, '#FFFFFF', 0.22), borderColor: th.accent, borderWidth: 1.4 },
          label: { show: false },
        },
        data: rows.map(r => ({ name: GEO_NAME[r.k] || r.k, value: r.c })),
      };
      visualMap = [{
        type: 'continuous', seriesIndex: 0, min: 1, max: maxC,
        left: 16, bottom: 18, itemWidth: 12, itemHeight: 110,
        text: ['多', '少'], calculable: false,
        textStyle: { color: th.dim, fontFamily: MONO, fontSize: 11 },
        // 在线底图模式给色阶留 25% 透明度，底图路网可透出
        inRange: { color: tiles ? ramp.map(c => c + 'BF') : ramp },
      }];
      tt.formatter = (p: any) => {
        const c = Number(p.value);
        const line = Number.isFinite(c)
          ? `<div><b>${c}</b> 个样品 <span style="color:${th.dim}">· 占已定位样品 ${Math.round(c / sumC * 100)}%</span></div>`
          : `<div style="color:${th.dim}">暂无样品</div>`;
        return `<div style="min-width:150px">${head}<div style="font-size:13px;font-weight:700;margin-bottom:4px">${p.name}</div>${line}</div>`;
      };
    } else if (mode === 'country') {
      const data = (countries || []).map(c => {
        const top = c.genotypes[0]?.g || UNTESTED;
        return { name: c.country, value: P(c.lng, c.lat), row: c, itemStyle: top === UNTESTED ? genotypeStyle(UNTESTED) : { color: colorOf(top), opacity: 0.9 } };
      });
      series = {
        type: 'scatter', coordinateSystem: 'geo', data, zlevel: 2,
        symbolSize: (_v: any, p: any) => Math.max(12, Math.min(48, Math.sqrt(p.data.row.total) * 7)),
        label: { show: true, position: 'top', distance: 4, formatter: (p: any) => p.data.row.country, color: th.text, fontFamily: MONO, fontSize: 10 },
        labelLayout: { hideOverlap: true },
        emphasis: { scale: false, label: { show: true, fontWeight: 700 }, itemStyle: { opacity: 1, borderColor: th.accent, borderWidth: 2 } },
      };
      tt.formatter = (p: any) => {
        const c: CountryRow = p.data.row;
        const sum = c.genotypes.reduce((s, g) => s + g.c, 0) || 1;
        const rows = c.genotypes.map(g => `<div>${dot(g.g)}<span style="font-family:${MONO}">${g.g}</span> <b>${g.c}</b> <span style="color:${th.dim}">${Math.round(g.c / sum * 100)}%</span></div>`).join('');
        return `<div style="min-width:170px">${head}<div style="font-size:14px;font-weight:700;margin-bottom:6px">${c.country} · ${c.total} 样品</div>${rows}<div style="margin-top:6px;color:${th.dim};font-size:11px">混合感染 ${c.mix} 个（占比 ${Math.round(c.mix / (c.total || 1) * 100)}%）· 计数按基因型记录，可大于样品数</div></div>`;
      };
    } else if (gridMode) {
      const data = (points || []).map(p => ({ name: `${p.lng},${p.lat}`, value: P(p.lng, p.lat), count: p.count || 1 }));
      series = {
        type: 'scatter', coordinateSystem: 'geo', data, zlevel: 2,
        symbolSize: (_v: any, p: any) => Math.max(8, Math.min(40, Math.sqrt(p.data.count) * 7)),
        itemStyle: { color: th.accent, opacity: 0.72 },
      };
      tt.formatter = (p: any) => `${head}<div>网格聚合点位 · <b>${p.data.count}</b> 个样品<div style="color:${th.dim};font-size:11px;margin-top:2px">聚合模式下不区分基因型</div></div>`;
    } else {
      const data = (points || []).map(p => ({ name: p.country || '', value: P(p.lng, p.lat), itemStyle: pointStyle(p) }));
      series = {
        type: 'scatter', coordinateSystem: 'geo', data, zlevel: 2, symbolSize: dim === 'result' && !gridMode ? 8 : 9,
        itemStyle: { opacity: 0.9 },
        emphasis: { scale: 1.6, itemStyle: { borderColor: th.accent, borderWidth: 2, opacity: 1 } },
      };
      tt.formatter = (p: any) => {
        const src = (points || [])[p.dataIndex] || {};
        const gs: string[] = src.genotypes || [];
        const list = gs.length ? gs.map(g => `<div>${dot(g)}<span style="font-family:${MONO}">${g}</span></div>`).join('') : `<div>${dot(UNTESTED)}<span style="font-family:${MONO}">${UNTESTED}</span></div>`;
        return `<div style="min-width:150px">${head}<div style="font-size:13px;font-weight:700;margin-bottom:4px">${src.country || '未知地区'}${src.host ? ' · ' + src.host : ''}</div>${list}<div style="margin-top:5px;color:${th.dim};font-size:11px">结果 <b style="color:${resultColor(th, src.result)}">${src.result || '未结果'}</b> · ${src.lng}, ${src.lat}</div></div>`;
      };
    }

    chart.setOption({
      tooltip: { ...tt, trigger: 'item', confine: true },
      geo: {
        // 刻意不传 zoom/center：合并式 setOption 只覆盖给出的键，漫游(缩放/平移)状态得以保留
        map: mapName, name: mapName, aspectScale: 1, roam: true,
        show: mode !== 'choropleth',   // 填色模式底图由 map series 自绘（避免两层世界叠加）
        itemStyle: { areaColor: baseArea, borderColor: th.border },
        emphasis: { disabled: true },
      },
      visualMap,
      series: [series],
    }, { replaceMerge: ['series', 'visualMap'] });

    // 瓦片层：深色主题套 CSS filter；失败时隐藏并让实色离线图接管
    tileEl.current?.classList.toggle('is-dark', th.dark);
    tileRef.current?.setVisible(!baseFail);
    scheduleTileSync();
  }

  const legendKeys = present.codes.slice(0, LEGEND_CAP);
  const overflow = present.codes.length - legendKeys.length;
  const nCountries = countries?.length ?? 0;
  const nSamples = (countries || []).reduce((s, c) => s + c.total, 0);
  const strip = [...(countries || [])].sort((a, b) => b.total - a.total).slice(0, 24);

  // 角图例内容：基因型模式列出现过的基因型(+混合/未测)；结果模式列语义色
  const LEG_ROWS: { style: CSSProperties; label: string; n?: number }[] =
    dim === 'result' && mode === 'point'
      ? [
        { style: { ...swBase, background: th.ok }, label: '成功', n: (points || []).filter(p => p.result === '成功').length },
        { style: { ...swBase, background: th.danger }, label: 'Failed', n: (points || []).filter(p => p.result === 'Failed').length },
        { style: { ...swBase, background: th.warn }, label: '存疑 / 对照', n: (points || []).filter(p => p.result === '存疑' || p.result === '对照').length },
        { style: { ...swBase, background: th.dim }, label: '未结果', n: (points || []).filter(p => !['成功', 'Failed', '存疑', '对照'].includes(String(p.result))).length },
      ]
      : [
        ...legendKeys.map(k => ({ style: swatch(k), label: k, n: present.tally[k] || 0 })),
        ...(overflow > 0 ? [{ style: { ...swBase, background: 'transparent', border: `1px solid ${th.border}` }, label: `+${overflow} 个未列出` }] : []),
        { style: swatch(MIXED), label: `${MIXED}（多基因型）`, n: present.mixed },
        { style: swatch(UNTESTED), label: `${UNTESTED}（未测/无记录）`, n: present.untested },
      ];

  return (
    <div>
      <div className="toolbar-row" style={{ marginBottom: 'var(--sp-4)' }}>
        <div style={{ display: 'inline-flex', border: '1px solid var(--border)', borderRadius: 'var(--radius-pill)', overflow: 'hidden', background: 'var(--surface)' }}>
          {(['auto', 'country', 'point', 'choropleth'] as ViewSel[]).map(v => {
            const on = viewSel === v;
            const derived = v === 'auto' && on ? `自动 · ${mode === 'point' ? '点位' : '地区'}（${zoomLabel.toFixed(1)}×）` : v === 'country' ? '地区' : v === 'point' ? '点位' : v === 'choropleth' ? '按地区填色' : '自动';
            return (
              <button key={v} onClick={() => pickView(v)} title="视图模式：地区=按地区基因型比例气泡；点位=逐样品基因型着色；按地区填色=按地区样品数给世界图着色(choropleth)；自动=随缩放切换"
                style={{ font: 'inherit', fontSize: 'var(--fs-sm)', cursor: 'pointer', padding: '5px 14px', borderRadius: 0, border: 'none', background: on ? 'var(--accent)' : 'transparent', color: on ? 'var(--accent-contrast)' : 'var(--text-dim)' }}>
                {derived}
              </button>
            );
          })}
        </div>
        <select className="select" style={{ width: 170, opacity: mode !== 'point' ? 0.5 : 1 }} value={bucket} onChange={e => setBucket(e.target.value)} disabled={mode !== 'point'} title={mode === 'point' ? '点位聚合密度' : '仅点位模式可用'}>
          <option value="">原始点位</option><option value="1">网格聚合 1°</option><option value="0.5">网格聚合 0.5°</option>
        </select>
        <select className="select" style={{ width: 150, opacity: mode !== 'point' ? 0.5 : 1 }} value={dim} onChange={e => setDim(e.target.value as any)} disabled={mode !== 'point'} title="仅点位模式可用">
          <option value="genotype">按基因型着色</option><option value="result">按结果着色</option>
        </select>
        <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
          {pLoading ? '点位加载中…' : mode === 'country'
            ? `地区模式 · ${nCountries} 个地区 / ${nSamples} 样品（缩放 ≥ ${ZOOM_TO_POINTS}× 自动转点位）`
            : mode === 'choropleth'
              ? `填色模式 · ${byCountry ? `${byCountry.length} 个地区 / ${byCountry.reduce((s, r) => s + r.c, 0)} 样品（按地区计数）` : '数据加载中…'}`
              : `点位模式 · ${(points || []).length} 个点位 · 缩放 ${zoomLabel.toFixed(1)}×`}
        </div>
        {baseActive && (
          <span className={`pill${baseFail ? ' warn' : ''}`} title={baseFail ? '在线底图加载失败，当前显示离线世界图' : '当前在线底图服务商，可在设置页更换'}>
            {baseFail ? `${baseLabel} · 已回退离线图` : `底图：${baseLabel}`}
          </span>
        )}
      </div>

      {err && <div className="card card-pad" style={{ marginBottom: 'var(--sp-4)', borderLeft: '3px solid var(--danger)' }}><span className="muted">{err}</span></div>}

      {baseFail && (
        <div className="banner-warn" style={{ marginBottom: 'var(--sp-4)', alignItems: 'center' }}>
          <span style={{ flex: 1 }}>
            在线底图（{baseLabel}）加载失败，已自动回退到离线世界图。常见原因：网络不通、key 无效，或天地图未配置域名白名单。
            可到「系统设置 → 基本设置 → 地图底图」用「测试连接」诊断。
          </span>
          <button className="btn btn-ghost btn-sm" onClick={retryBasemap}>重试</button>
        </div>
      )}

      <div className="card card-pad" style={{ position: 'relative', overflow: 'hidden' }}>
        <div style={{ position: 'relative' }}>
          {/* 在线瓦片层垫在 canvas 之下；pointer-events 关闭，手势仍归图表 */}
          <div ref={tileEl} className="map-tiles" aria-hidden />
          <div ref={el} style={{ position: 'relative', zIndex: 1, width: '100%', height: '62vh', minHeight: 420 }} />
          {!ready && <div className="skeleton" style={{ position: 'absolute', inset: 0, height: '62vh' }} />}
        </div>
        {/* 角图例：仅列出当前数据里出现的基因型；填色模式改用 visualMap，不显示 */}
        {mode !== 'choropleth' && LEG_ROWS.length > 0 && (
          <div className="card" style={{ position: 'absolute', left: 14, bottom: 14, maxWidth: 230, maxHeight: '46%', overflow: 'auto', padding: '10px 12px', boxShadow: 'var(--shadow-2)', background: 'var(--surface)' }}>
            <div className="label" style={{ marginBottom: 6 }}>
              {dim === 'result' && mode === 'point' ? '结果图例' : `基因型图例${present.codes.length > LEGEND_CAP ? `（${present.codes.length}）` : ''}`}
            </div>
            {LEG_ROWS.map(r => (
              <div key={r.label} className="badge-group" style={{ fontSize: 'var(--fs-xs)', fontFamily: MONO, lineHeight: '19px' }}>
                <span style={r.style} /><span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.label}</span>
                {r.n != null && <span className="num muted">{r.n}</span>}
              </div>
            ))}
            {dim === 'genotype' && <div className="muted" style={{ fontSize: 10, marginTop: 6, lineHeight: 1.35 }}>计数按基因型记录，混合样品会被重复计入</div>}
          </div>
        )}
        {mode === 'country' && viewSel === 'auto' && (
          <div className="muted" style={{ position: 'absolute', right: 14, top: 12, fontSize: 'var(--fs-xs)', fontFamily: MONO }}>滚轮放大到 {ZOOM_TO_POINTS}× 切换点位</div>
        )}
        {/* 版权署名（OSM/天地图/高德/百度等要求）：底图生效时显示在右下角 */}
        {baseActive && !baseFail && attribution && (
          <div className="map-attribution" title="底图版权信息">© {attribution}</div>
        )}
      </div>

      {strip.length > 0 && (
        <div className="card card-pad" style={{ marginTop: 'var(--sp-4)' }}>
          <div className="label" style={{ marginBottom: 8 }}>各国样品数</div>
          <div className="badge-group">
            {strip.map(c => <span key={c.country} className="pill"><span className="mono">{c.country}</span> <span className="num">{c.total}</span></span>)}
          </div>
        </div>
      )}
    </div>
  );
}
