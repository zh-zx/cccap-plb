// Online basemap provider registry: tile URL templates, datums, tile grids and
// the plain-language copy shown on the settings page.
// Provider list and datum notes follow htoo/Leaflet.ChineseTmsProviders (MIT).
import { toMerc, WORLD_HALF, WORLD_SPAN } from './proj';
import type { CoordSys } from './proj';

export type ProviderId = 'offline' | 'osm' | 'carto' | 'tianditu' | 'gaode' | 'baidu' | 'esri' | 'esri_sat' | 'google' | 'here' | 'other';
export type MapCfg = { provider: ProviderId; api_url: string; api_key?: string; api_key_set?: boolean; extra: string };

export type BasemapDef = {
  id: ProviderId;
  label: string;
  scheme: 'none' | 'xyz' | 'tdt' | 'baidu' | 'other';
  coordSys: CoordSys;
  needsKey: boolean;
  minZoom: number;
  maxZoom: number;
  subdomains: string[];
  attribution: string;
  url?: string;      // simple XYZ providers
  hint: string;      // settings page: what it is / key / fallback
  keyHint: string;
};

// 国内优先（v1.30.6）：高德/百度/天地图排在最前，Esri 不算境外墙外源；OSM/CARTO/Google 在大陆网络常打不开，放后面。
export const PROVIDER_ORDER: ProviderId[] = ['offline', 'gaode', 'baidu', 'tianditu', 'esri', 'esri_sat', 'osm', 'carto', 'google', 'here', 'other'];

export const BASEMAPS: Record<ProviderId, BasemapDef> = {
  offline: {
    id: 'offline', label: '离线世界图', scheme: 'none', coordSys: 'wgs84', needsKey: false, minZoom: 0, maxZoom: 0,
    subdomains: [], attribution: '',
    hint: '不联网，使用系统自带的离线世界图，任何时候都能用。在线底图加载失败时，系统会自动回退到它。',
    keyHint: '',
  },
  osm: {
    id: 'osm', label: 'OpenStreetMap', scheme: 'xyz', coordSys: 'wgs84', needsKey: false, minZoom: 0, maxZoom: 19,
    subdomains: [], attribution: 'OpenStreetMap contributors',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    hint: '开源免费的全球底图，不需要 key，适合看国际分布。注意：服务器在境外，中国大陆 WiFi 下经常打不开——国内请优先选「高德地图」（免 key、最快）或「天地图」。使用要求：保留右下角 © 署名。',
    keyHint: '',
  },
  carto: {
    id: 'carto', label: 'CARTO', scheme: 'xyz', coordSys: 'wgs84', needsKey: false, minZoom: 0, maxZoom: 20,
    subdomains: ['a', 'b', 'c', 'd'], attribution: 'CARTO · OpenStreetMap contributors',
    url: 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}.png',
    hint: '浅色简洁风格的全球底图，不需要 key。注意：服务器在境外，开发机实测该域名在部分国内网络下会超时；国内请优先选「高德地图」，点「测试连接」可诊断。',
    keyHint: '',
  },
  tianditu: {
    id: 'tianditu', label: '天地图', scheme: 'tdt', coordSys: 'gcj02', needsKey: true, minZoom: 1, maxZoom: 18,
    subdomains: ['t0', 't1', 't2', 't3', 't4', 't5', 't6', 't7'], attribution: '天地图 · 国家地理信息公共服务平台',
    hint: '国家地理信息公共服务平台，境内底图权威、免费额度大。需要 key（tk）：到 tianditu.gov.cn 注册后，在控制台创建「浏览器端」应用拿到 tk，并把本系统的访问地址加入该应用的域名白名单，否则会 403。底图与注记自动叠加两层。',
    keyHint: '天地图控制台「浏览器端」应用的 tk。填好后点「测试连接」；报「有响应但不是图片」通常是白名单没配对。',
  },
  gaode: {
    id: 'gaode', label: '高德地图', scheme: 'xyz', coordSys: 'gcj02', needsKey: false, minZoom: 3, maxZoom: 18,
    subdomains: ['1', '2', '3', '4'], attribution: '高德地图',
    url: 'https://webrd0{s}.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8&x={x}&y={y}&z={z}',
    hint: '高德地图路网瓦片，不需要 key，境内路网清晰、国内访问快（推荐国内网络首选）。使用 GCJ-02（国测局加密坐标）：系统会自动把国界和点位换算过去，与底图对齐，无需手工处理。',
    keyHint: '',
  },
  esri: {
    id: 'esri', label: 'Esri 街道图', scheme: 'xyz', coordSys: 'wgs84', needsKey: false, minZoom: 0, maxZoom: 19,
    subdomains: [], attribution: 'Esri, HERE, Garmin, © OpenStreetMap contributors, and the GIS User Community',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
    hint: 'Esri 免费街道底图（ArcGIS Online 公开瓦片），不需要 key，标准 WGS-84 坐标，全球覆盖。开发机实测国内网络可直连；如遇某天加载失败或变慢，请换高德/天地图。使用要求：保留右下角 © 署名。',
    keyHint: '',
  },
  esri_sat: {
    id: 'esri_sat', label: 'Esri 卫星影像', scheme: 'xyz', coordSys: 'wgs84', needsKey: false, minZoom: 0, maxZoom: 19,
    subdomains: [], attribution: 'Esri, Maxar, Earthstar Geographics, and the GIS User Community',
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    hint: 'Esri 免费卫星影像底图，不需要 key，标准 WGS-84 坐标；用来对照地块、道路地貌。清晰度随缩放级别提高，部分区域最多到 19 级。使用要求：保留右下角 © 署名。',
    keyHint: '',
  },
  baidu: {
    id: 'baidu', label: '百度地图', scheme: 'baidu', coordSys: 'bd09', needsKey: false, minZoom: 3, maxZoom: 19,
    subdomains: ['0', '1', '2', '3'], attribution: '百度地图',
    hint: '百度地图瓦片，不需要 key。百度使用自有瓦片格网 + BD-09 坐标，本系统按公开公式换算，属实验性支持：如果发现底图与点位/国界错位，请改用高德。',
    keyHint: '',
  },
  google: {
    id: 'google', label: 'Google 地图', scheme: 'xyz', coordSys: 'wgs84', needsKey: false, minZoom: 0, maxZoom: 20,
    subdomains: ['0', '1', '2', '3'], attribution: 'Google',
    url: 'https://mt{s}.google.com/vt/lyrs={lyrs}&x={x}&y={y}&z={z}',
    hint: 'Google 地图，不需要 key。注意：中国大陆网络通常访问不了 google.com，只有在能访问 Google 的网络（如国际专线）里才有意义。高级参数里填 {"lyrs":"s"} 可切换卫星图（默认 m 路网）。',
    keyHint: '',
  },
  here: {
    id: 'here', label: 'HERE', scheme: 'xyz', coordSys: 'wgs84', needsKey: true, minZoom: 0, maxZoom: 20,
    subdomains: [], attribution: 'HERE',
    url: 'https://maps.hereapi.com/v3/base/mc/{z}/{x}/{y}/png8?size=256&style={style}&apiKey={key}',
    hint: 'HERE 地图，全球道路数据质量好。需要在 here.com 注册并创建 API key（有免费额度）。高级参数里填 {"style":"explore.day"} 可换样式（默认 explore.day）。',
    keyHint: 'HERE 控制台创建的 API key（apiKey）。',
  },
  other: {
    id: 'other', label: '其他 / 自建', scheme: 'other', coordSys: 'wgs84', needsKey: false, minZoom: 0, maxZoom: 19,
    subdomains: [], attribution: '',
    hint: '自建或第三方 XYZ 瓦片（如 MapTiler、本地离线瓦片服务器）。在「API 地址」里填模板，支持 {z}/{x}/{y}/{s}/{key} 占位符；子域名、最大级别、坐标系等用高级参数 JSON 配置，例如 {"subdomains":"a,b,c","maxZoom":18,"coordSys":"gcj02"}。',
    keyHint: '模板里写了 {key} 时才会用到；不需要可以留空。',
  },
};

export function getDef(id: string): BasemapDef {
  return BASEMAPS[id as ProviderId] || BASEMAPS.offline;
}

/* ---- extra JSON (advanced params / notes; invalid JSON is ignored) ---- */
export type Extra = Record<string, any>;

export function parseExtra(extra: string): Extra {
  try {
    const v = JSON.parse(extra || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Extra : {};
  } catch { return {}; }
}

export function effectiveCoordSys(def: BasemapDef, cfg: MapCfg): CoordSys {
  if (def.scheme === 'other') {
    const cs = parseExtra(cfg.extra).coordSys;
    if (cs === 'gcj02' || cs === 'bd09') return cs;
    return 'wgs84';
  }
  return def.coordSys;
}

export function effectiveMaxZoom(def: BasemapDef, cfg: MapCfg): number {
  if (def.scheme !== 'other') return def.maxZoom;
  const n = Number(parseExtra(cfg.extra).maxZoom);
  return Number.isFinite(n) && n >= 0 && n <= 24 ? Math.floor(n) : def.maxZoom;
}

export function effectiveAttribution(def: BasemapDef, cfg: MapCfg): string {
  if (def.scheme !== 'other') return def.attribution;
  const a = parseExtra(cfg.extra).attribution;
  return typeof a === 'string' ? a : '';
}

/* ---- Tile grid math (standard Web Mercator, TDT WMTS and Baidu's own grid) ---- */
const TILE_PX = 256;
const BAIDU_HALF = 20037726.37;
const BAIDU_SCALE = BAIDU_HALF / WORLD_HALF; // Baidu mercator meters per standard mercator meter

export function tileSpan(def: BasemapDef, z: number): number {
  // Width of one tile in standard mercator meters.
  if (def.scheme === 'baidu') return (TILE_PX * 2 ** (18 - z)) / BAIDU_SCALE;
  return WORLD_SPAN / 2 ** z;
}

export function levelForScale(def: BasemapDef, scale: number, cfg: MapCfg): number {
  // scale = screen pixels per mercator meter; pick z so one tile spans [256, 512) px.
  const maxZoom = effectiveMaxZoom(def, cfg);
  if (!(scale > 0)) return Math.max(def.minZoom, Math.min(maxZoom, 2));
  const raw = def.scheme === 'baidu'
    ? 18 + Math.log2(scale * BAIDU_SCALE)
    : Math.log2(WORLD_SPAN * scale / TILE_PX);
  return Math.max(def.minZoom, Math.min(maxZoom, Math.floor(raw + 1e-9)));
}

export function tileIndexAt(def: BasemapDef, z: number, mx: number, my: number): { tx: number; ty: number } {
  const span = tileSpan(def, z);
  if (def.scheme === 'baidu') {
    const bx = mx * BAIDU_SCALE + BAIDU_HALF;
    const by = BAIDU_HALF - my * BAIDU_SCALE;
    return { tx: Math.floor(bx / span), ty: Math.floor(by / span) };
  }
  return { tx: Math.floor((mx + WORLD_HALF) / span), ty: Math.floor((WORLD_HALF - my) / span) };
}

export function tileOriginAt(def: BasemapDef, z: number, tx: number, ty: number): { mx: number; my: number } {
  // North-west corner of the tile, in standard mercator meters.
  const span = tileSpan(def, z);
  if (def.scheme === 'baidu') {
    return { mx: (tx * span - BAIDU_HALF) / BAIDU_SCALE, my: (BAIDU_HALF - ty * span) / BAIDU_SCALE };
  }
  return { mx: -WORLD_HALF + tx * span, my: WORLD_HALF - ty * span };
}

/* ---- Tile URLs: one entry per stacked layer (TDT = base + labels) ---- */
export function tileUrls(def: BasemapDef, cfg: MapCfg, z: number, tx: number, ty: number, subIdx: number): string[] {
  const extra = parseExtra(cfg.extra);
  const key = (cfg.api_key || '').trim();
  const subdomains: string[] = def.scheme === 'other' && typeof extra.subdomains === 'string' && extra.subdomains.trim()
    ? extra.subdomains.split(',').map((s: string) => s.trim()).filter(Boolean)
    : def.subdomains;
  const fill = (tpl: string) => tpl
    .replace(/\{z\}/g, String(z))
    .replace(/\{x\}/g, String(tx))
    .replace(/\{y\}/g, String(ty))
    .replace(/\{s\}/g, subdomains.length ? subdomains[subIdx % subdomains.length] : '')
    .replace(/\{key\}/g, encodeURIComponent(key))
    .replace(/\{lyrs\}/g, String(extra.lyrs || 'm'))
    .replace(/\{style\}/g, String(extra.style || 'explore.day'));

  switch (def.id) {
    case 'tianditu': {
      // GetCapabilities: TILEMATRIX identifiers start at 1 and equal the standard zoom level.
      const base = `https://{s}.tianditu.gov.cn/vec_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=vec&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX=${z}&TILEROW={y}&TILECOL={x}&tk={key}`;
      const label = base.replace('/vec_w/', '/cva_w/').replace('LAYER=vec', 'LAYER=cva');
      return [fill(base), fill(label)];
    }
    case 'other':
      return cfg.api_url ? [fill(cfg.api_url)] : [];
    default:
      return def.url ? [fill(def.url)] : [];
  }
}

/* ---- Settings page: probe one real tile to tell "works" from "wrong key" from "offline" ---- */
export type ProbeResult = { ok: boolean; msg: string };

async function opaqueFetch(url: string, ms: number): Promise<boolean> {
  try {
    const ctl = new AbortController();
    const t = window.setTimeout(() => ctl.abort(), ms);
    try {
      await fetch(url, { mode: 'no-cors', signal: ctl.signal, cache: 'no-store' });
      return true;   // any HTTP response resolves; only a network failure rejects
    } finally { window.clearTimeout(t); }
  } catch { return false; }
}

export function probeBasemap(def: BasemapDef, cfg: MapCfg): Promise<ProbeResult> {
  return new Promise(resolve => {
    if (def.scheme === 'none') {
      resolve({ ok: false, msg: '离线世界图不联网，无需测试连接。' });
      return;
    }
    const key = (cfg.api_key || '').trim();
    if (def.needsKey && !key) {
      resolve({ ok: false, msg: `${def.label} 需要先填 key 再测试（现在可以直接在输入框里查看/修改已保存的 key）。` });
      return;
    }
    if (def.id === 'other' && !(/\{z\}/.test(cfg.api_url) && /\{x\}/.test(cfg.api_url) && /\{y\}/.test(cfg.api_url))) {
      resolve({ ok: false, msg: 'API 地址里必须包含 {z}/{x}/{y} 三个占位符，例如 https://tile.example/{z}/{x}/{y}.png' });
      return;
    }
    const sys = effectiveCoordSys(def, cfg);
    const z = Math.max(def.minZoom, Math.min(effectiveMaxZoom(def, cfg), 4));
    const [mx, my] = toMerc(105, 35, sys);   // inland China: probe tile should be land, not blank ocean
    const { tx, ty } = tileIndexAt(def, z, mx, my);
    const urls = tileUrls(def, cfg, z, tx, ty, 0);
    if (!urls.length) { resolve({ ok: false, msg: '瓦片地址为空，请先填写 API 地址。' }); return; }

    const started = Date.now();
    const img = new Image();
    let settled = false;
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      img.src = '';
      void classify();
    }, 8000);
    async function classify() {
      const reachable = await opaqueFetch(urls[0], 6000);
      if (reachable) {
        resolve({ ok: false, msg: '服务器有响应，但返回的不是图片：多半是 key 无效、域名（Referer）白名单未通过或额度用尽（HTTP 403）。请到服务商控制台核对后重试。' });
      } else {
        resolve({ ok: false, msg: '网络不通或超时：当前设备访问不了这个瓦片地址。请检查网络/代理，或换一个服务商。' });
      }
    }
    img.onload = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve({ ok: true, msg: `${def.label} 连接成功（${Date.now() - started}ms，已成功加载一张探测瓦片）。` });
    };
    img.onerror = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      void classify();
    };
    img.src = urls[0];
  });
}
