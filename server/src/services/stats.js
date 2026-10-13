import { all } from '../db/connection.js';

const rows = (sql, p = []) => all(sql, p).map(r => ({ k: r.k, c: r.c }));
// 防御性解析 genotype_json：坏数据/非数组一律回退为空数组
const parseArr = (s) => { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };

export function summary() {
  return {
    samples_total: all('SELECT COUNT(*) c FROM fta_sample')[0].c,
    isolates_total: all('SELECT COUNT(*) c FROM isolate')[0].c,
    by_result: rows('SELECT result_status k, COUNT(*) c FROM fta_sample GROUP BY result_status'),
    by_country: rows("SELECT country k, COUNT(*) c FROM fta_sample WHERE country IS NOT NULL AND country<>'' GROUP BY country ORDER BY c DESC"),
    by_host: rows("SELECT COALESCE(NULLIF(host,''),'未注明') k, COUNT(*) c FROM fta_sample GROUP BY k ORDER BY c DESC"),
    by_year: rows("SELECT COALESCE(NULLIF(collect_year,''),'未填') k, COUNT(*) c FROM fta_sample GROUP BY k ORDER BY k"),
    by_genotype: rows("SELECT j.value k, COUNT(*) c FROM fta_sample s, json_each(s.genotype_json) j WHERE s.genotype_json <> '[]' GROUP BY k ORDER BY c DESC LIMIT 25"),
  };
}

export function mapPoints({ bucket } = {}) {
  if (bucket && bucket > 0) {
    return { mode: 'grid', points: all('SELECT ROUND(longitude/?)*? lng, ROUND(latitude/?)*? lat, COUNT(*) c FROM fta_sample WHERE longitude IS NOT NULL AND latitude IS NOT NULL GROUP BY lng, lat', [bucket, bucket, bucket, bucket]).map(r => ({ lng: r.lng, lat: r.lat, count: r.c })) };
  }
  const points = all("SELECT longitude lng, latitude lat, country, host, result_status result, genotype_json g FROM fta_sample WHERE longitude IS NOT NULL AND latitude IS NOT NULL LIMIT 20000").map(r => ({ lng: r.lng, lat: r.lat, country: r.country, host: r.host, result: r.result, genotypes: parseArr(r.g) }));
  return { mode: 'raw', points };
}

export function byCountry() { return rows("SELECT country k, COUNT(*) c FROM fta_sample WHERE country IS NOT NULL AND country<>'' AND longitude IS NOT NULL GROUP BY country ORDER BY c DESC"); }

// 按国家的基因型构成（服务器端聚合，避免把逐点数据全量送到前端才能算比例）。
// genotypes 为展开计数数组（多样品多基因型会重复计入），mix 为「基因型数 > 1」的样品数。
export function byCountryGenotype() {
  const list = all("SELECT country, genotype_json g FROM fta_sample WHERE country IS NOT NULL AND country<>''");
  const cents = {};
  for (const c of all("SELECT country k, AVG(latitude) lat, AVG(longitude) lng FROM fta_sample WHERE latitude IS NOT NULL AND country IS NOT NULL GROUP BY country")) cents[c.k] = c;
  const by = {};
  for (const r of list) {
    const arr = parseArr(r.g);
    const genes = arr.map(x => String(x)).filter(Boolean);
    const keys = genes.length ? genes : ['未测'];
    const o = by[r.country] || (by[r.country] = { country: r.country, total: 0, mix: 0, genotypes: {} });
    o.total++;
    if (genes.length > 1) o.mix++;
    for (const g of keys) o.genotypes[g] = (o.genotypes[g] || 0) + 1;
  }
  return Object.values(by)
    .map(o => ({
      country: o.country, total: o.total, mix: o.mix,
      lat: cents[o.country] ? cents[o.country].lat : null,
      lng: cents[o.country] ? cents[o.country].lng : null,
      genotypes: Object.entries(o.genotypes).map(([g, c]) => ({ g, c })).sort((a, b) => b.c - a.c),
    }))
    .filter(o => o.lat != null && o.lng != null);
}
