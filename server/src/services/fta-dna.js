import { all, get } from '../db/connection.js';

// F5 DNA 96 孔盒：孔位命名/排序/占用判定共享逻辑。
// 孔位沿用 storage 模块既有规则：slot 节点名 = 行字母+列数字（A1..H12）；
// 行列由盒 meta.rows/cols 幂等生成（locations.js ensureSlots），也允许手工建的任意命名 slot。

// 'B3' → { row: 1, col: 2 }（0 起）；非「字母+数字」命名返回 null
export function parseWell(name) {
  const m = /^([A-Za-z]+)(\d+)$/.exec(String(name || '').trim());
  if (!m) return null;
  const row = m[1].toUpperCase().charCodeAt(0) - 65;
  const col = parseInt(m[2], 10) - 1;
  if (row < 0 || col < 0) return null;
  return { row, col };
}

// 孔位排序键：行字母序 + 列数字序（A1, A2, …, A10, B1 …）；不可解析名排最后按字典序
export function wellKey(name) {
  const p = parseWell(name);
  if (!p) return [Number.MAX_SAFE_INTEGER, 0, String(name || '')];
  return [p.row, p.col, ''];
}

// 按 A1.. 行列序排 slot 行（storage_node 行，取 name）
export function sortSlots(slots) {
  return [...slots].sort((a, b) => {
    const ka = wellKey(a.name), kb = wellKey(b.name);
    if (ka[0] !== kb[0]) return ka[0] - kb[0];
    if (ka[1] !== kb[1]) return ka[1] - kb[1];
    return String(ka[2]).localeCompare(String(kb[2]));
  });
}

// FTA DNA 占用：slotId → { sample_id, sample_no, result_status }。
// 数据上允许一孔被多个样品指（手工指定/历史数据），显示与占用判定取最近更新的一个。
export function ftaBySlot(slotIds) {
  const map = new Map();
  if (!slotIds.length) return map;
  const ph = slotIds.map(() => '?').join(',');
  const rows = all(
    `SELECT f.dna_location_node_id AS slot_id, f.id AS sample_id, f.sample_no, f.result_status
     FROM fta_sample f WHERE f.dna_location_node_id IN (${ph})
     ORDER BY f.updated_at DESC, f.sample_no`, slotIds);
  for (const r of rows) if (!map.has(r.slot_id)) map.set(r.slot_id, { sample_id: r.sample_id, sample_no: r.sample_no, result_status: r.result_status });
  return map;
}

// 冻存管占用：在存管（status='在存'）指向的 slotId 集合。管占的孔对 DNA 不可用。
export function tubeOccupiedSlots(slotIds) {
  const set = new Set();
  if (!slotIds.length) return set;
  const ph = slotIds.map(() => '?').join(',');
  const rows = all(
    `SELECT DISTINCT s.id AS slot_id FROM tube t JOIN storage_node s ON t.storage_node_id=s.id
     WHERE t.status='在存' AND s.id IN (${ph})`, slotIds);
  for (const r of rows) set.add(r.slot_id);
  return set;
}

// 一个盒的 DNA 视角统计与占用集合（供路由与网格共用，一次查询不复读）。
// capacity=slot 子节点数；used=任一占用（管或 FTA DNA）；free=capacity-used。
export function dnaBoxStats(boxId) {
  const slots = sortSlots(all("SELECT * FROM storage_node WHERE parent_id=? AND kind='slot'", [boxId]));
  const ids = slots.map(s => s.id);
  const ftaMap = ftaBySlot(ids);
  const tubeSet = tubeOccupiedSlots(ids);
  const used = new Set([...ftaMap.keys(), ...tubeSet]).size;
  return {
    slots, capacity: slots.length, used, free: slots.length - used,
    fta_used: ftaMap.size, tube_used: tubeSet.size, ftaMap, tubeSet,
  };
}

// 存储节点完整路径：设备 / 层 / 盒（/ 孔位），名字缺失回退 code；带环保护防止脏数据死循环
export function nodePath(nodeId) {
  const parts = [];
  const visited = new Set();
  let cur = get('SELECT * FROM storage_node WHERE id=?', [nodeId]);
  const first = cur;
  let depth = 0;
  while (cur && !visited.has(cur.id) && ++depth <= 16) {
    visited.add(cur.id);
    parts.unshift(cur.name || cur.code || '');
    cur = cur.parent_id ? get('SELECT * FROM storage_node WHERE id=?', [cur.parent_id]) : null;
  }
  return { path: parts.join(' / '), node: first };
}
