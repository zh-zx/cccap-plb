import { all, tableSignature } from '../db/connection.js';

const rows = (sql, p = []) => all(sql, p).map(r => ({ k: r.k, c: r.c }));
// 防御性解析 genotype_json：坏数据/非数组一律回退为空数组
const parseArr = (s) => { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };

// 统计缓存（v1.25.5 资源占用加固）：以相关表的版本签名（COUNT + MAX(rowid) + 写入代数）作键。
// 任意写入（含 UPDATE 这类不改变行数与 rowid 的场景）都会推进写入代数，使缓存立即失效——
// 写入后立刻可见最新值；纯读期间连续/并发调用不再重复全表扫描。每个 key 只保留最新一份。
const statsCache = new Map();
function cachedStats(key, signature, build) {
  const ck = `${key}|${signature}`;
  if (statsCache.has(ck)) return statsCache.get(ck);
  const v = build();
  for (const k of statsCache.keys()) if (k.startsWith(`${key}|`)) statsCache.delete(k);
  statsCache.set(ck, v);
  return v;
}

export function summary() {
  return cachedStats('summary', `${tableSignature('fta_sample')}|${tableSignature('isolate')}`, () => ({
    samples_total: all('SELECT COUNT(*) c FROM fta_sample')[0].c,
    isolates_total: all('SELECT COUNT(*) c FROM isolate')[0].c,
    by_result: rows('SELECT result_status k, COUNT(*) c FROM fta_sample GROUP BY result_status'),
    by_country: rows("SELECT country k, COUNT(*) c FROM fta_sample WHERE country IS NOT NULL AND country<>'' GROUP BY country ORDER BY c DESC"),
    by_host: rows("SELECT COALESCE(NULLIF(host,''),'未注明') k, COUNT(*) c FROM fta_sample GROUP BY k ORDER BY c DESC"),
    by_year: rows("SELECT COALESCE(NULLIF(collect_year,''),'未填') k, COUNT(*) c FROM fta_sample GROUP BY k ORDER BY k"),
    by_genotype: rows("SELECT j.value k, COUNT(*) c FROM fta_sample s, json_each(s.genotype_json) j WHERE json_valid(s.genotype_json) AND s.genotype_json <> '[]' GROUP BY k ORDER BY c DESC LIMIT 25"),
  }));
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
// 只读全表聚合，结果按表签名缓存（写入即失效）。
export function byCountryGenotype() {
  return cachedStats('countryGenotype', tableSignature('fta_sample'), () => {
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
  });
}

const ACTIVE_STATUS_SET = new Set(['', '在保', '长势不良']);
const RESOURCING_STATUS_SET = new Set(['失活', '丢失', '污染停保', '污染淘汰']);
const CAT_ZH = { activate: '活化检查', plate: '转板检查', tube: '冻存管检查' };

// 菌株保藏风险、状态不良预警与待补引统计（按来源院所聚合，辅助向原保存单位索要补引）：
// - 保留全部历史菌株记录，不删除；
// - 活跃保藏菌株（在保 / 长势不良）参与单管/无管/单设备备份风险评估与状态差预警；
// - 失活 / 丢失 / 污染停保 菌株归入 needs_resourcing，并按 source_org（来源院所）汇总计数。
export function preservationRisk({ limit = 100 } = {}) {
  const allIsolates = all(
    'SELECT id, isolate_no, status, isolation_year, country, region, host, source_org, last_activation_date, note FROM isolate ORDER BY isolate_no',
  );
  const activeIsolates = allIsolates.filter(i => ACTIVE_STATUS_SET.has(String(i.status || '')));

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

  // 未解决巡检异常（全类别）按菌株归集
  const openInspsByIso = new Map();
  for (const row of all(
    `SELECT i.isolate_id, i.category, i.issue, i.inspect_date,
            (SELECT title_zh FROM code_value WHERE group_code='inspect_issue' AND code=i.issue) AS issue_zh
       FROM inspection i WHERE i.status='open' ORDER BY i.inspect_date DESC, i.created_at DESC`,
  )) {
    let arr = openInspsByIso.get(row.isolate_id);
    if (!arr) { arr = []; openInspsByIso.set(row.isolate_id, arr); }
    arr.push(row);
  }

  // 最近一次传代结果（按菌株取最新 1 条，识别「最近传代未成功」）。
  // 用窗口函数在 SQLite 内取每株最新一条，避免把整张 subculture_event 载入 JS 再筛选
  // （排序列与原实现一致：业务日期倒序、同日按 created_at 倒序；未填日期者排在最后）。
  const latestEventByIso = new Map();
  for (const ev of all(
    `SELECT isolate_id, kind, result, activation_date FROM (
       SELECT isolate_id, kind, result, activation_date,
              ROW_NUMBER() OVER (PARTITION BY isolate_id ORDER BY COALESCE(activation_date,'') DESC, created_at DESC) rn
       FROM subculture_event) WHERE rn=1`,
  )) {
    latestEventByIso.set(ev.isolate_id, ev);
  }

  const no_tube = [], single_tube = [], single_device = [];
  const poor_health = [], needs_resourcing = [];
  let multi_device_safe = 0;

  for (const iso of activeIsolates) {
    const ts = tubesByIso.get(iso.id) || [];
    if (ts.length === 0) {
      no_tube.push({ id: iso.id, isolate_no: iso.isolate_no, country: iso.country, source_org: iso.source_org || null, tube_count: 0, devices: [] });
    } else {
      const devNames = [...new Set(ts.map(t => rootDevice(t.storage_node_id)?.name || '未分配设备'))];
      const devIds = new Set(ts.map(t => rootDevice(t.storage_node_id)?.id || '__none__'));
      const rec = { id: iso.id, isolate_no: iso.isolate_no, country: iso.country, source_org: iso.source_org || null, tube_count: ts.length, devices: devNames };
      if (ts.length === 1) single_tube.push(rec);
      else if (devIds.size <= 1) single_device.push(rec);
      else multi_device_safe++;
    }

    const reasons = [];
    if (iso.status === '长势不良') reasons.push('状态标记：长势不良');
    const insps = openInspsByIso.get(iso.id) || [];
    for (const x of insps.slice(0, 3)) {
      const cat = CAT_ZH[x.category] || x.category || '巡检';
      const iss = x.issue_zh || x.issue || '异常';
      reasons.push(`${cat}异常：${iss}`);
    }
    const lastEv = latestEventByIso.get(iso.id);
    if (lastEv && lastEv.result === '未成功') {
      reasons.push(`最近传代未成功（${lastEv.activation_date || '日期未填'}）`);
    }
    if (reasons.length) {
      poor_health.push({
        id: iso.id,
        isolate_no: iso.isolate_no,
        status: iso.status || '在保',
        isolation_year: iso.isolation_year || null,
        country: iso.country || null,
        region: iso.region || null,
        host: iso.host || null,
        source_org: iso.source_org || null,
        last_activation_date: iso.last_activation_date || null,
        note: iso.note || null,
        reasons,
      });
    }
  }

  for (const iso of allIsolates) {
    if (!RESOURCING_STATUS_SET.has(String(iso.status || ''))) continue;
    needs_resourcing.push({
      id: iso.id,
      isolate_no: iso.isolate_no,
      status: iso.status,
      isolation_year: iso.isolation_year || null,
      country: iso.country || null,
      region: iso.region || null,
      host: iso.host || null,
      source_org: iso.source_org || null,
      last_activation_date: iso.last_activation_date || null,
      note: iso.note || null,
    });
  }

  // 按来源院所（原保存单位）汇总待补引与状态不良菌株，便于集中联系原保存单位重新索要
  const orgMap = new Map();
  const touchOrg = (raw) => {
    const key = String(raw || '').trim() || '未填来源院所';
    let entry = orgMap.get(key);
    if (!entry) {
      entry = { source_org: key, needs_resourcing: 0, poor_health: 0, resourcing_nos: [], poor_health_nos: [] };
      orgMap.set(key, entry);
    }
    return entry;
  };
  for (const r of needs_resourcing) {
    const e = touchOrg(r.source_org);
    e.needs_resourcing++;
    if (e.resourcing_nos.length < 20) e.resourcing_nos.push(r.isolate_no);
  }
  for (const r of poor_health) {
    const e = touchOrg(r.source_org);
    e.poor_health++;
    if (e.poor_health_nos.length < 20) e.poor_health_nos.push(r.isolate_no);
  }
  const by_source_org = [...orgMap.values()].sort(
    (a, b) => (b.needs_resourcing - a.needs_resourcing) || (b.poor_health - a.poor_health) || a.source_org.localeCompare(b.source_org),
  );

  const sliceOrAll = (arr) => (limit > 0 ? arr.slice(0, limit) : arr);
  return {
    active_total: activeIsolates.length,
    counts: {
      no_tube: no_tube.length,
      single_tube: single_tube.length,
      single_device: single_device.length,
      multi_device_safe,
      poor_health: poor_health.length,
      needs_resourcing: needs_resourcing.length,
    },
    no_tube: sliceOrAll(no_tube),
    single_tube: sliceOrAll(single_tube),
    single_device: sliceOrAll(single_device),
    poor_health: sliceOrAll(poor_health),
    needs_resourcing: sliceOrAll(needs_resourcing),
    by_source_org,
  };
}
