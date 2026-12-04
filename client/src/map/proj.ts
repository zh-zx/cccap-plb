// Basemap coordinate math (WGS-84 / GCJ-02 / BD-09 -> Web Mercator plane, meters).
// Every layer (country borders, sample points, raster tiles) goes through the same
// chain so the DOM tile layer and the ECharts canvas stay pixel-aligned:
//   WGS-84 -> provider datum -> Web Mercator meters.
// GCJ-02 / BD-09 conversions use the public eviltransform algorithm (MIT).
export type CoordSys = 'wgs84' | 'gcj02' | 'bd09';

const EARTH_R = 6378137;
const MAX_MERC_LAT = 85.05112878;
export const WORLD_HALF = 20037508.342789244; // mercator x at +/-180deg
export const WORLD_SPAN = WORLD_HALF * 2;

export function lngLatToMerc(lng: number, lat: number): [number, number] {
  const y = Math.max(-MAX_MERC_LAT, Math.min(MAX_MERC_LAT, lat));
  return [
    EARTH_R * lng * Math.PI / 180,
    EARTH_R * Math.log(Math.tan(Math.PI / 4 + y * Math.PI / 360)),
  ];
}

export function mercToLngLat(x: number, y: number): [number, number] {
  return [
    x / EARTH_R * 180 / Math.PI,
    (2 * Math.atan(Math.exp(y / EARTH_R)) - Math.PI / 2) * 180 / Math.PI,
  ];
}

/* ---- WGS-84 <-> GCJ-02: exact outside China, offset inside ---- */
const GCJ_A = 6378245.0;
const GCJ_EE = 0.00669342162296594323;

function outOfChina(lng: number, lat: number): boolean {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x: number, y: number): number {
  let r = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3;
  r += (20 * Math.sin(y * Math.PI) + 40 * Math.sin(y / 3 * Math.PI)) * 2 / 3;
  r += (160 * Math.sin(y / 12 * Math.PI) + 320 * Math.sin(y * Math.PI / 30)) * 2 / 3;
  return r;
}

function transformLng(x: number, y: number): number {
  let r = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  r += (20 * Math.sin(6 * x * Math.PI) + 20 * Math.sin(2 * x * Math.PI)) * 2 / 3;
  r += (20 * Math.sin(x * Math.PI) + 40 * Math.sin(x / 3 * Math.PI)) * 2 / 3;
  r += (150 * Math.sin(x / 12 * Math.PI) + 300 * Math.sin(x / 30 * Math.PI)) * 2 / 3;
  return r;
}

export function wgs84ToGcj02(lng: number, lat: number): [number, number] {
  if (outOfChina(lng, lat)) return [lng, lat];
  let dLat = transformLat(lng - 105, lat - 35);
  let dLng = transformLng(lng - 105, lat - 35);
  const radLat = lat / 180 * Math.PI;
  let magic = Math.sin(radLat);
  magic = 1 - GCJ_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180) / ((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic) * Math.PI);
  dLng = (dLng * 180) / (GCJ_A / sqrtMagic * Math.cos(radLat) * Math.PI);
  return [lng + dLng, lat + dLat];
}

export function gcj02ToWgs84(lng: number, lat: number): [number, number] {
  if (outOfChina(lng, lat)) return [lng, lat];
  // Fixed-point iteration; three rounds reach centimeter accuracy.
  let wlng = lng;
  let wlat = lat;
  for (let i = 0; i < 3; i += 1) {
    const [glng, glat] = wgs84ToGcj02(wlng, wlat);
    wlng -= glng - lng;
    wlat -= glat - lat;
  }
  return [wlng, wlat];
}

/* ---- GCJ-02 <-> BD-09 ---- */
const BD_X_PI = Math.PI * 3000 / 180;

export function gcj02ToBd09(lng: number, lat: number): [number, number] {
  const z = Math.sqrt(lng * lng + lat * lat) + 0.00002 * Math.sin(lat * BD_X_PI);
  const theta = Math.atan2(lat, lng) + 0.000003 * Math.cos(lng * BD_X_PI);
  return [z * Math.cos(theta) + 0.0065, z * Math.sin(theta) + 0.006];
}

export function bd09ToGcj02(lng: number, lat: number): [number, number] {
  const x = lng - 0.0065;
  const y = lat - 0.006;
  const z = Math.sqrt(x * x + y * y) - 0.00002 * Math.sin(y * BD_X_PI);
  const theta = Math.atan2(y, x) - 0.000003 * Math.cos(x * BD_X_PI);
  return [z * Math.cos(theta), z * Math.sin(theta)];
}

export function wgs84ToBd09(lng: number, lat: number): [number, number] {
  const [glng, glat] = wgs84ToGcj02(lng, lat);
  return gcj02ToBd09(glng, glat);
}

export function bd09ToWgs84(lng: number, lat: number): [number, number] {
  const [glng, glat] = bd09ToGcj02(lng, lat);
  return gcj02ToWgs84(glng, glat);
}

/* ---- Unified entry points: lng/lat (WGS-84) <-> mercator meters ---- */
export function toMerc(lng: number, lat: number, sys: CoordSys): [number, number] {
  if (sys === 'gcj02') {
    const [g, a] = wgs84ToGcj02(lng, lat);
    return lngLatToMerc(g, a);
  }
  if (sys === 'bd09') {
    const [b, a] = wgs84ToBd09(lng, lat);
    return lngLatToMerc(b, a);
  }
  return lngLatToMerc(lng, lat);
}

export function fromMerc(x: number, y: number, sys: CoordSys): [number, number] {
  const [lng, lat] = mercToLngLat(x, y);
  if (sys === 'gcj02') return gcj02ToWgs84(lng, lat);
  if (sys === 'bd09') return bd09ToWgs84(lng, lat);
  return [lng, lat];
}

/* ---- Whole GeoJSON FeatureCollection -> mercator plane (shape preserved) ---- */
function projectCoords(coords: any, sys: CoordSys): any {
  if (typeof coords[0] === 'number') return toMerc(coords[0], coords[1], sys);
  return coords.map((c: any) => projectCoords(c, sys));
}

export function projectGeoJson(gj: any, sys: CoordSys): any {
  return {
    ...gj,
    features: (gj.features || []).map((f: any) => (
      f?.geometry ? { ...f, geometry: { ...f.geometry, coordinates: projectCoords(f.geometry.coordinates, sys) } } : f
    )),
  };
}
