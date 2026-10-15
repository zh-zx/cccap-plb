#!/usr/bin/env node
/**
 * 历史数据迁移：飞书多维表格导出 .base（base64+gzip 快照）→ CCCAP 晚疫病菌管理平台 REST API
 *
 * 用法：
 *   node scripts/migrate-base.mjs <文件.base> <kind>        # kind = fta | isolate
 *   node scripts/migrate-base.mjs <文件.base> <kind> --dry  # 只解析统计，不写库
 *
 * 环境变量：
 *   PLB_API   服务地址，默认 http://localhost:7801
 *   PLB_USER  登录名，默认 admin
 *   PLB_PASS  密码，默认 admin123
 *
 * 设计：
 *  - 幂等：以自然键（batch_no / sample_no / card_no / isolate_no）去重；管/传代事件用 note 迁移标记去重。
 *  - 尽力而为：无法映射的值保留原文（国家/寄主/卡片类型按规则归一，失败则原样存）。
 *  - 逐条 POST，遇 4xx/5xx 记录并继续。
 *
 * 只读 .base 源文件、只写目标系统 API；不修改任何服务端代码或表结构。
 */
import fs from 'fs';
import zlib from 'zlib';

const API = (process.env.PLB_API || 'http://localhost:7801').replace(/\/$/, '');
const USER = process.env.PLB_USER || 'admin';
const PASS = process.env.PLB_PASS || 'admin123';
const DRY = process.argv.includes('--dry');
const MIG = 'mig'; // 迁移标记前缀（写入 note，用于幂等识别）

// ─────────────────────────── .base 解析 ───────────────────────────

/** 读取 .base：UTF-8 JSON → gzipSnapshot(base64) → gunzip → JSON.parse → 快照数组 */
function loadBase(file) {
  const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
  const raw = zlib.gunzipSync(Buffer.from(obj.gzipSnapshot, 'base64')).toString('utf8');
  const snapshots = JSON.parse(raw);
  return snapshots.map((e) => {
    const t = e.schema.data.table;
    const fieldMap = t.fieldMap || {};
    const recordMap = e.schema.data.recordMap || {};
    const fields = Object.entries(fieldMap).map(([id, f]) => ({
      id, name: f.name, type: f.type, options: f.property?.options || [],
    }));
    const records = Object.entries(recordMap).map(([rid, r]) => {
      const cells = {};
      for (const f of fields) cells[f.name] = decodeCell(r[f.id], f);
      return { rid, cells };
    });
    return { name: t.meta?.name || e.schema.base?.name || '', fields, records };
  });
}

function extractText(v) {
  if (v == null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(extractText).filter(Boolean).join(', ');
  if (typeof v === 'object') {
    if (typeof v.text === 'string') return v.text;
    if (typeof v.name === 'string') return v.name;
    if (typeof v.enName === 'string') return v.enName;
    if (typeof v.en_name === 'string') return v.en_name;
    if (v.value !== undefined) return extractText(v.value);
    return '';
  }
  return String(v);
}

/** 把一个单元格解码为可读值。原始形态 {value,modifiedTime,modifiedUser}；value 按字段类型解释。 */
function decodeCell(raw, field) {
  if (raw == null) return null;
  const val = (typeof raw === 'object' && !Array.isArray(raw) && 'value' in raw) ? raw.value : raw;
  if (val == null || val === '') return null;
  const type = field?.type;
  const optName = (id) => { const o = field.options.find((x) => x.id === id); return o ? o.name : String(id); };
  // 单选/多选：value 是 optionId（串或数组）
  if (type === 3 || type === 4) {
    if (Array.isArray(val)) return val.map((v) => (typeof v === 'string' ? optName(v) : extractText(v))).filter(Boolean);
    if (typeof val === 'string') return optName(val);
    return extractText(val);
  }
  // 人员/创建人/修改人（type 1003/1004）：value 常为 {users:[{name}]} 或 [{id,name}]
  if (type === 1004 || type === 1003) {
    if (val && Array.isArray(val.users)) return val.users.map((u) => u.name || u.enName || u.userId).join(', ');
    return extractText(val);
  }
  // 复选框 type 7：value 为 boolean
  if (type === 7) return val === true || val === 'true' || val === 1 ? true : (val ? true : null);
  // 日期 type 5：value 为毫秒时间戳
  if (type === 5) return typeof val === 'number' ? val : extractText(val);
  // 公式/自动编号 type 20/1005/1001：常为 [{sequence,number}]，取出 number
  if (val && typeof val === 'object') {
    const arr = Array.isArray(val) ? val : [val];
    const numObj = arr.find((x) => x && typeof x === 'object' && x.number != null);
    if (numObj) return numObj.number;
  }
  return extractText(val);
}

// ─────────────────────────── 值归一 ───────────────────────────

/** 毫秒/秒 时间戳 → YYYY-MM-DD；>1e12 视为毫秒，否则视为秒 */
function tsToDate(v) {
  if (v == null || v === '') return null;
  let n = Number(v);
  if (!Number.isFinite(n)) return null;
  if (n < 1e12) n *= 1000; // 秒 → 毫秒
  const d = new Date(n);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}
/** 仅取年份 */
function tsToYear(v) { const s = tsToDate(v); return s ? s.slice(0, 4) : null; }

/** 国家/地区：'中国CN'→'CN'、'印度尼西亚IDN'→'IDN'；否则原文 */
function normCountry(s) {
  if (!s) return null;
  const str = String(s).trim();
  const m = str.match(/([A-Za-z]+)\s*$/);
  if (m && m[1].length >= 2 && /[^A-Za-z]/.test(str.slice(0, m.index))) return m[1].toUpperCase();
  return str;
}
const HOST_MAP = { '马铃薯': 'potato', '番茄': 'tomato', '未注明': 'unknown' };
function normHost(s) { if (!s) return null; const k = String(s).trim(); return HOST_MAP[k] || k; }
const CARDTYPE_MAP = { '4样品标准卡': 'std4', '2样品迷你卡或裁切卡': 'mini2' };
function normCardType(s) { if (!s) return null; const k = String(s).trim(); return CARDTYPE_MAP[k] || k; }

/** 坐标：'105.52.15'→度分秒；'126.61'/'120.78054'→十进制；非数字→null */
function normCoord(v) {
  if (v == null || v === '') return null;
  const s = String(v).trim();
  const cleaned = s.replace(/[°'"\s]+/g, '.');
  const parts = cleaned.split('.').filter((p) => p !== '');
  if (parts.length === 3) {
    const [d, m, sec] = parts.map(Number);
    if ([d, m, sec].every(Number.isFinite)) return +(d + (m || 0) / 60 + (sec || 0) / 3600).toFixed(6);
  }
  const f = Number(s);
  return Number.isFinite(f) ? f : null;
}
function numOrNull(v) { if (v == null || v === '') return null; const n = Number(v); return Number.isFinite(n) ? n : null; }

/** 从编号推断年份：'2023-47'→2023；'17-14'→2017；纯数字编号（如 '12068'）→null */
function yearFromNo(no) {
  if (!no) return null;
  let m = String(no).match(/^(\d{4})[-_]/); if (m) { const y = Number(m[1]); return y >= 2015 && y <= 2030 ? m[1] : null; }
  m = String(no).match(/^(\d{2})[-_]/); if (m) { const y = 2000 + Number(m[1]); return y >= 2015 && y <= 2030 ? String(y) : null; }
  return null;
}
/** 时间戳统一为毫秒：<1e12 视为秒 */
function toMs(v) { const n = Number(v); if (!Number.isFinite(n)) return null; return n < 1e12 ? n * 1000 : n; }
function firstNonEmpty(arr) { return arr.find((x) => x != null && x !== '') ?? null; }

// ─────────────────────────── HTTP ───────────────────────────

let TOKEN = null;
async function login() {
  const r = await fetch(`${API}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  if (!r.ok) throw new Error(`登录失败 ${r.status}`);
  TOKEN = (await r.json()).token;
}
async function api(method, path, body) {
  const r = await fetch(`${API}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null; try { data = await r.json(); } catch { /* 非 JSON */ }
  return { status: r.status, ok: r.ok, data };
}
/** 分页拉取列表全部行 */
async function listAll(path, page = 500) {
  const rows = []; let offset = 0;
  for (;;) {
    const sep = path.includes('?') ? '&' : '?';
    const r = await api('GET', `${path}${sep}limit=${page}&offset=${offset}`);
    if (!r.ok) break;
    const got = r.data?.rows || [];
    rows.push(...got);
    if (got.length < page) break;
    offset += page;
    if (offset > 100000) break;
  }
  return rows;
}

// ─────────────────────────── FTA 迁移 ───────────────────────────

async function migrateFta(tables) {
  const stats = { '发卡记录→fta_batch': { ins: 0, skip: 0, fail: 0 },
                  '回收记录→fta_return': { ins: 0, skip: 0, fail: 0 },
                  '卡片→fta_card': { ins: 0, skip: 0, fail: 0 },
                  '样品明细→fta_sample': { ins: 0, skip: 0, fail: 0 } };
  const notes = [];

  // 已有自然键
  const existBatch = new Set((await listAll('/api/fta/batches')).map((r) => r.batch_no));
  const existCard = new Set((await listAll('/api/fta/cards')).map((r) => r.card_no));
  const existSample = new Set((await listAll('/api/fta/samples')).map((r) => r.sample_no));
  const batchByRecipient = new Map();
  for (const b of await listAll('/api/fta/batches')) batchByRecipient.set(`${b.recipient}|${b.country}`, b.id);

  // 表 0：发卡记录 → fta_batch
  const tSend = tables[0];
  for (const { rid, cells: c } of tSend.records) {
    const batch_no = extractText(c['记录编号']) || c['卡片号码（起）'] || `FTA-${rid}`;
    if (!batch_no) { stats['发卡记录→fta_batch'].fail++; continue; }
    if (existBatch.has(batch_no)) { stats['发卡记录→fta_batch'].skip++; continue; }
    const payload = {
      batch_no,
      send_date: tsToDate(c['发卡时间']),
      send_year: c['发卡年份'] || tsToYear(c['发卡时间']),
      card_type: normCardType(extractText(c['卡片类型'])),
      quantity: numOrNull(c['发卡数量']) ?? 0,
      card_no_start: c['卡片号码（起）'] || null,
      card_no_end: c['卡片号码（终）'] || null,
      recipient: extractText(c['收卡人']) || null,
      country: normCountry(extractText(c['收卡地区'])),
      contact: extractText(c['联系方式']) || null,
      address: extractText(c['收卡地址']) || null,
      courier: extractText(c['快递公司']) || null,
      tracking_no: extractText(c['快递单号']) || null,
      status: 'issued',
      note: null,
    };
    if (DRY) { stats['发卡记录→fta_batch'].ins++; continue; }
    const r = await api('POST', '/api/fta/batches', payload);
    if (r.ok) {
      stats['发卡记录→fta_batch'].ins++; existBatch.add(batch_no);
      if (payload.recipient) batchByRecipient.set(`${payload.recipient}|${payload.country}`, r.data.id);
    } else { stats['发卡记录→fta_batch'].fail++; if (stats['发卡记录→fta_batch'].fail <= 3) notes.push(`batch ${batch_no}: ${r.status}`); }
  }

  // 表 1：回收记录 → fta_return（按 寄卡人+国家 关联到发卡批次；note 标记去重）
  const tRet = tables[1];
  const retCache = new Map();
  const batchReturns = async (bid) => {
    if (retCache.has(bid)) return retCache.get(bid);
    const r = await api('GET', `/api/fta/batches/${bid}/returns`);
    const rows = r.ok ? (r.data.rows || []) : [];
    retCache.set(bid, rows); return rows;
  };
  for (const { cells: c } of tRet.records) {
    const sender = extractText(c['寄卡人']) || null;
    const country = normCountry(extractText(c['收卡地区']));
    const year = c['回收年份'] || null;
    const batchId = batchByRecipient.get(`${sender}|${country}`) || batchByRecipient.get(`${sender}|null`);
    if (!batchId) { stats['回收记录→fta_return'].skip++; continue; }
    const key = `[${MIG}:r]${sender}|${year}`;
    const existing = await batchReturns(batchId);
    if (existing.some((x) => (x.note || '').includes(key))) { stats['回收记录→fta_return'].skip++; continue; }
    const payload = {
      return_year: year, return_date: null, sender, quantity: numOrNull(c['回收数量']) ?? 0, country,
      province: extractText(c['国内省份']) || null,
      note: `${key} 飞书回收记录；卡片类型=${extractText(c['卡片类型'])}；样品年份=${c['样品年份'] ?? ''}`,
    };
    if (DRY) { stats['回收记录→fta_return'].ins++; continue; }
    const r = await api('POST', `/api/fta/batches/${batchId}/returns`, payload);
    if (r.ok) { stats['回收记录→fta_return'].ins++; existing.push({ note: payload.note }); }
    else { stats['回收记录→fta_return'].fail++; if (stats['回收记录→fta_return'].fail <= 3) notes.push(`return ${sender}: ${r.status}`); }
  }

  // 表 2：卡片 → fta_card；同时建立 样品编号→card_id 映射
  const tCard = tables[2];
  const sampleToCardNo = new Map(); // 样品编号 → 卡片编号
  const cardNoToId = new Map();
  for (const { cells: c } of tCard.records) {
    const sampleNos = String(c['样品编号'] || '').split(/[\n,，、]+/).map((s) => s.trim()).filter(Boolean);
    // 卡片编号源字段为空（公式 RECORD_ID），以首个样品号作卡片号
    const card_no = sampleNos[0] || `CARD-${Math.random().toString(36).slice(2, 8)}`;
    const payload = {
      card_no,
      sample_count: numOrNull(c['样品数量']) ?? sampleNos.length,
      country: normCountry(extractText(c['国别'])),
      sample_year: c['样品年份'] || null,
      province: extractText(c['国内区域']) || null,
      note: `[${MIG}] 储存位置=${extractText(c['储存位置'])}`,
    };
    if (!DRY && !existCard.has(card_no)) {
      const r = await api('POST', '/api/fta/cards', payload);
      if (r.ok) { stats['卡片→fta_card'].ins++; existCard.add(card_no); cardNoToId.set(card_no, r.data.id); }
      else { stats['卡片→fta_card'].fail++; if (stats['卡片→fta_card'].fail <= 3) notes.push(`card ${card_no}: ${r.status}`); }
    } else { stats['卡片→fta_card'].skip++; }
    for (const sn of sampleNos) if (!sampleToCardNo.has(sn)) sampleToCardNo.set(sn, card_no);
  }
  // 已存在的卡片补齐 id 映射（幂等重跑时关联样品）
  if (!DRY && sampleToCardNo.size) {
    const missing = [...new Set(sampleToCardNo.values())].filter((cn) => !cardNoToId.has(cn));
    if (missing.length) for (const row of await listAll('/api/fta/cards')) if (missing.includes(row.card_no)) cardNoToId.set(row.card_no, row.id);
  }

  // 表 3：样品明细 → fta_sample（经 API normalize，genotype 传逗号串）
  const tSample = tables[3];
  for (const { cells: c } of tSample.records) {
    const sample_no = extractText(c['样品编号']);
    if (!sample_no) { stats['样品明细→fta_sample'].fail++; continue; }
    if (existSample.has(sample_no)) { stats['样品明细→fta_sample'].skip++; continue; }
    const genotype = Array.isArray(c['基因型']) ? c['基因型'].join(',') : (c['基因型'] || '');
    const loc = extractText(c['位置']);
    const town = extractText(c['邻近城镇']);
    const noteParts = [];
    if (c['备注（含卡片及其他）']) noteParts.push(String(c['备注（含卡片及其他）']));
    if (town && loc) noteParts.push(`邻近城镇=${town}`);
    const cardNo = sampleToCardNo.get(sample_no);
    const payload = {
      sample_no,
      card_id: cardNo ? (cardNoToId.get(cardNo) || null) : null,
      host: normHost(extractText(c['寄主'])),
      variety: extractText(c['品种']) || null,
      sampler: extractText(c['采样人']) || null,
      collect_year: c['采集年'] != null ? String(c['采集年']) : null,
      collect_month: c['采集月'] != null ? String(c['采集月']) : null,
      collect_day: c['采集日'] != null ? String(c['采集日']) : null,
      province: extractText(c['国内省份']) || null,
      country: normCountry(extractText(c['国别'])),
      nearby_town: loc || town || null,
      old_card_no: extractText(c['旧卡片编号']) || null,
      note: noteParts.join('；') || null,
      longitude: normCoord(c['经度']),
      latitude: normCoord(c['纬度']),
      genotype: genotype || null,
    };
    if (DRY) { stats['样品明细→fta_sample'].ins++; continue; }
    const r = await api('POST', '/api/fta/samples', payload);
    if (r.ok) { stats['样品明细→fta_sample'].ins++; existSample.add(sample_no); }
    else { stats['样品明细→fta_sample'].fail++; if (stats['样品明细→fta_sample'].fail <= 5) notes.push(`sample ${sample_no}: ${r.status} ${JSON.stringify(r.data).slice(0, 120)}`); }
  }

  return { stats, notes };
}

// ─────────────────────────── 菌株迁移 ───────────────────────────

async function migrateIsolate(tables) {
  const stats = { '编号→isolate': { ins: 0, skip: 0, fail: 0 },
                  '保存盒/装箱→storage_node': { ins: 0, skip: 0, fail: 0 },
                  '装箱/冻存盒→tube': { ins: 0, skip: 0, fail: 0 },
                  '活化记录→subculture_event': { ins: 0, skip: 0, fail: 0 } };
  const notes = [];

  const [tActLog, tStat, tBox, tYear, tLoc] = tables; // 0..4

  // ---- 位置树：表 4 培养箱→保存盒(box)→冻存盒(st) ----
  const locByName = new Map();
  for (const n of await listAll('/api/locations')) locByName.set(n.name, n.id);
  const ensureNode = async (name, kind, parentId) => {
    if (!name) return null;
    if (locByName.has(name)) return locByName.get(name);
    if (DRY) { locByName.set(name, 'dry'); stats['保存盒/装箱→storage_node'].ins++; return 'dry'; }
    const r = await api('POST', '/api/locations', { name, kind, parent_id: parentId || null });
    if (r.ok) { locByName.set(name, r.data.id); stats['保存盒/装箱→storage_node'].ins++; return r.data.id; }
    stats['保存盒/装箱→storage_node'].fail++; return null;
  };
  for (const { cells: c } of tLoc.records) {
    const device = extractText(c['培养箱编号']);
    const box = extractText(c['保存盒编号']);
    const st = extractText(c['冻存盒编号']);
    if (!device && !box && !st) continue;
    const devId = await ensureNode(device, 'device', null);
    const boxId = await ensureNode(box, 'box', devId);
    await ensureNode(st, 'slot', boxId);
  }
  // 表 3 引用的位置（可能不在表 4 中）：缺失则补建（实测该表 保存盒/装箱号 全空，通常无操作）
  for (const { cells: c } of tYear.records) {
    const st = extractText(c['保存盒']);
    const box = extractText(c['装箱号']);
    if (st) await ensureNode(st, 'slot', null);
    if (box) await ensureNode(box, 'box', null);
  }

  // ---- isolate：汇总各表的编号 ----
  const isoAgg = new Map(); // isolate_no → {year, lastAct}
  const addIso = (no, { year, act }) => {
    if (!no) return;
    const cur = isoAgg.get(no) || { year: null, lastAct: null };
    if (year && !cur.year) cur.year = year;
    const ms = toMs(act);
    if (ms && (!cur.lastAct || ms > cur.lastAct)) cur.lastAct = ms;
    isoAgg.set(no, cur);
  };
  for (const { cells: c } of tActLog.records) addIso(extractText(c['编号']), { year: null, act: c['再活化时间'] });
  for (const { cells: c } of tStat.records) addIso(extractText(c['编号']), { year: null, act: c['统计时间'] });
  for (const { cells: c } of tBox.records) addIso(extractText(c['编号']), { year: null, act: c['再活化时间'] });
  for (const { cells: c } of tYear.records) {
    const y = String(extractText(c['年份']) || '').match(/\d{4}/)?.[0] || null;
    addIso(extractText(c['编号']), { year: y, act: c['活化时间'] });
  }

  const isoNoToId = new Map();
  for (const r of await listAll('/api/isolates')) isoNoToId.set(r.isolate_no, r.id);
  for (const [no, agg] of isoAgg) {
    if (isoNoToId.has(no)) { stats['编号→isolate'].skip++; continue; }
    const payload = { isolate_no: no, isolation_year: agg.year || yearFromNo(no), country: null, region: null,
      host: null, note: `[${MIG}] 来自飞书「晚疫病菌保存」`, last_activation_date: tsToDate(agg.lastAct) };
    if (DRY) { stats['编号→isolate'].ins++; isoNoToId.set(no, 'dry'); continue; }
    const r = await api('POST', '/api/isolates', payload);
    if (r.ok) { stats['编号→isolate'].ins++; isoNoToId.set(no, r.data.id); }
    else { stats['编号→isolate'].fail++; if (stats['编号→isolate'].fail <= 5) notes.push(`isolate ${no}: ${r.status}`); }
  }

  // ---- 幂等：按 isolate 缓存已存在的 note 标记 ----
  const detailCache = new Map();
  const isoDetail = async (id) => {
    if (detailCache.has(id)) return detailCache.get(id);
    if (DRY) return { tubes: [], events: [] };
    const r = await api('GET', `/api/isolates/${id}`);
    const d = r.ok ? { tubes: r.data.tubes || [], events: r.data.events || [] } : { tubes: [], events: [] };
    detailCache.set(id, d); return d;
  };

  // ---- tube：表 3（保存盒 st + 装箱号 box）+ 表 2（冻存盒 HAAS）----
  const addTube = async (no, { nodeName, nodeKind, filled, note }) => {
    const isoId = isoNoToId.get(no);
    if (!isoId) { stats['装箱/冻存盒→tube'].fail++; return; }
    const key = `[${MIG}:t]${nodeName || ''}|${filled || ''}`;
    const det = await isoDetail(isoId);
    if (det.tubes.some((t) => (t.note || '').includes(key))) { stats['装箱/冻存盒→tube'].skip++; return; }
    const nodeId = nodeName ? await ensureNode(nodeName, nodeKind, null) : null;
    if (DRY) { stats['装箱/冻存盒→tube'].ins++; return; }
    const r = await api('POST', `/api/isolates/${isoId}/tubes`, {
      storage_node_id: nodeId, medium: 'water', filled_date: tsToDate(filled), status: '在存', note: `${key} ${note || ''}`.trim(),
    });
    if (r.ok) { stats['装箱/冻存盒→tube'].ins++; det.tubes.push({ note: `${key}` }); }
    else { stats['装箱/冻存盒→tube'].fail++; if (stats['装箱/冻存盒→tube'].fail <= 5) notes.push(`tube ${no}: ${r.status}`); }
  };
  for (const { cells: c } of tYear.records) {
    const no = extractText(c['编号']); const st = extractText(c['保存盒']); const box = extractText(c['装箱号']);
    if (!st && !box) continue; // 该表位置字段可能为空，则仅用于年份/活化时间，不建管
    await addTube(no, { nodeName: st || box, nodeKind: st ? 'slot' : 'box', filled: c['活化时间'],
      note: `保存盒=${st || ''} 装箱号=${box || ''}` });
  }
  for (const { cells: c } of tBox.records) {
    const no = extractText(c['编号']); const fb = extractText(c['冻存盒编号']);
    if (!fb) continue;
    await addTube(no, { nodeName: fb, nodeKind: 'box', filled: c['再活化时间'],
      note: `冻存盒=${fb} 装箱号=${extractText(c['装箱号'])} 保存数量=${extractText(c['保存数量'])}` });
  }

  // ---- subculture_event：表 1（含成功/未活化结果）+ 表 0（活化历史，仅时间）----
  const addEvent = async (no, { date, result, operator, key }) => {
    if (!no) { stats['活化记录→subculture_event'].skip++; return; }
    const isoId = isoNoToId.get(no);
    if (!isoId) { stats['活化记录→subculture_event'].fail++; return; }
    const det = await isoDetail(isoId);
    if (det.events.some((e) => (e.note || '').includes(key))) { stats['活化记录→subculture_event'].skip++; return; }
    if (DRY) { stats['活化记录→subculture_event'].ins++; return; }
    const r = await api('POST', `/api/isolates/${isoId}/subcultures`, {
      activation_date: date, result, operator: operator || null, note: key,
    });
    if (r.ok) { stats['活化记录→subculture_event'].ins++; det.events.push({ note: key }); }
    else { stats['活化记录→subculture_event'].fail++; if (stats['活化记录→subculture_event'].fail <= 5) notes.push(`event ${no}: ${r.status}`); }
  };
  for (const { cells: c } of tStat.records) {
    const date = tsToDate(c['统计时间']);
    await addEvent(extractText(c['编号']), {
      date, result: c['成功活化'] ? '成功' : (c['未活化'] ? '未活化' : null),
      operator: extractText(c['操作人']), key: `[${MIG}:e]${date || ''}`,
    });
  }
  for (const { cells: c } of tActLog.records) {
    const date = tsToDate(c['再活化时间']);
    await addEvent(extractText(c['编号']), {
      date, result: null, operator: extractText(c['操作人']), key: `[${MIG}:e0]${date || ''}`,
    });
  }

  return { stats, notes };
}

// ─────────────────────────── main ───────────────────────────

async function main() {
  const [, , file, kind] = process.argv;
  if (!file || !['fta', 'isolate'].includes(kind)) {
    console.error('用法: node scripts/migrate-base.mjs <文件.base> <fta|isolate> [--dry]');
    process.exit(1);
  }
  const tables = loadBase(file);
  console.log(`源文件: ${file}`);
  console.log(`解析到 ${tables.length} 张表: ${tables.map((t, i) => `[${i}]${t.name}(${t.records.length})`).join(' ')}`);
  await login();
  console.log(`已登录 ${API}（${DRY ? 'DRY-RUN 不写库' : '实写'}）`);

  const t0 = Date.now();
  const { stats, notes } = kind === 'fta' ? await migrateFta(tables) : await migrateIsolate(tables);
  console.log(`\n===== 结果（${kind}）耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s =====`);
  for (const [name, s] of Object.entries(stats)) {
    console.log(`  ${name.padEnd(30)} 新增 ${String(s.ins).padStart(5)}  跳过 ${String(s.skip).padStart(5)}  失败 ${String(s.fail).padStart(4)}`);
  }
  if (notes.length) { console.log('  备注/错误样例:'); for (const n of notes) console.log('   -', n); }
}

main().catch((e) => { console.error('迁移异常:', e); process.exit(1); });
