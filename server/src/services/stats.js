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
    by_genotype: rows("SELECT j.value k, COUNT(*) c FROM fta_sample s, json_each(s.genotype_json) j WHERE json_valid(s.genotype_json) AND s.genotype_json <> '[]' GROUP BY k ORDER BY c DESC LIMIT 25"),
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
// 无基因型时区分已测但无基因型的状态（Failed / 存疑 / 对照）与真正的「未测」（未结果/空）。
export function byCountryGenotype() {
  const list = all("SELECT country, genotype_json g, result_status rs FROM fta_sample WHERE country IS NOT NULL AND country<>''");
  const cents = {};
  for (const c of all("SELECT country k, AVG(latitude) lat, AVG(longitude) lng FROM fta_sample WHERE latitude IS NOT NULL AND country IS NOT NULL GROUP BY country")) cents[c.k] = c;
  const by = {};
  for (const r of list) {
    const arr = parseArr(r.g);
    const genes = arr.map(x => String(x)).filter(Boolean);
    let keys;
    if (genes.length) keys = genes;
    else if (r.rs && ['Failed', '存疑', '对照'].includes(r.rs)) keys = [r.rs];
    else keys = ['未测'];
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

// 菌株保藏风险分析（单管孤本 / 无在存管 / 单设备集中风险）：
// 仅统计在保菌株（status IS NULL OR status='在保'），辅助保藏中心做异设备双备份决策。
export function preservationRisk() {
  const isolates = all("SELECT id, isolate_no, country, host, last_activation_date FROM isolate WHERE status IS NULL OR status='在保' ORDER BY isolate_no");
  const nodes = new Map(all('SELECT id, parent_id, kind, name FROM storage_node').map(n => [n.id, n]));
  const rootDevice = (nodeId) => {
    let cur = nodeId ? nodes.get(nodeId) : null;
    const seen = new Set();
    let depth = 0;
    while (cur && cur.parent_id && !seen.has(cur.id) && ++depth <= 16) {
      seen.add(cur.id);
      const p = nodes.get(cur.parent_id);
      if (!p) break;
      cur = p;
    }
    return cur || null;
  };
  const tubesByIso = new Map();
  for (const t of all("SELECT id, isolate_id, storage_node_id, medium FROM tube WHERE status='在存'")) {
    let arr = tubesByIso.get(t.isolate_id);
    if (!arr) { arr = []; tubesByIso.set(t.isolate_id, arr); }
    arr.push(t);
  }
  const no_tube = [], single_tube = [], single_device = [];
  let multi_device_safe = 0;
  for (const iso of isolates) {
    const ts = tubesByIso.get(iso.id) || [];
    if (ts.length === 0) {
      no_tube.push({ id: iso.id, isolate_no: iso.isolate_no, country: iso.country, tube_count: 0, devices: [] });
      continue;
    }
    const devNames = [...new Set(ts.map(t => rootDevice(t.storage_node_id)?.name || '未分配设备'))];
    const devIds = new Set(ts.map(t => rootDevice(t.storage_node_id)?.id || '__none__'));
    const rec = { id: iso.id, isolate_no: iso.isolate_no, country: iso.country, tube_count: ts.length, devices: devNames };
    if (ts.length === 1) single_tube.push(rec);
    else if (devIds.size <= 1) single_device.push(rec);
    else multi_device_safe++;
  }
  return {
    active_total: isolates.length,
    counts: {
      no_tube: no_tube.length,
      single_tube: single_tube.length,
      single_device: single_device.length,
      multi_device_safe,
    },
    no_tube: no_tube.slice(0, 100),
    single_tube: single_tube.slice(0, 100),
    single_device: single_device.slice(0, 100),
  };
}
