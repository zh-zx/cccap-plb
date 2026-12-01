import { all, get } from '../db/connection.js';
import { parseWell, sortSlots, nodePath } from './fta-dna.js';
import { normalizeNo } from './fta-numbering.js';

// F7 归档盒可视化：FTA 卡的归档位置 = fta_card.storage_node_id（指向盒或盒内孔位）。
// 复用 storage_node 树（device → level → box → slot）与 fta-dna.js 的孔位解析；
// 纯只读聚合，不建表不加列，不做任何写入。

// 卡的归档位置解析：storage_node_id → { box, slot|null }；无法归到任何盒返回 null。
// 挂 slot → 取其所属盒；直接挂盒 → slot=null（盒级挂卡，存量数据可能如此）；
// 误挂层/设备等中间节点的脏数据也尽力向上找最近的 box 祖先归盒。
export function resolveCardLocation(storageNodeId) {
  if (!storageNodeId) return null;
  const node = get('SELECT * FROM storage_node WHERE id=?', [storageNodeId]);
  if (!node) return null;
  if (node.kind === 'box') return { box: node, slot: null };
  const visited = new Set([node.id]);
  let cur = node;
  let depth = 0;
  while (cur && cur.parent_id && ++depth <= 16) {
    if (visited.has(cur.parent_id)) break;
    visited.add(cur.parent_id);
    const p = get('SELECT * FROM storage_node WHERE id=?', [cur.parent_id]);
    if (!p) break;
    if (p.kind === 'box') return { box: p, slot: node.kind === 'slot' ? node : null };
    cur = p;
  }
  return null;
}

// 盒清单：只列有卡归档的盒（卡挂盒内孔位或直接挂盒）。每盒聚合：
// capacity=盒下 slot 数；used=已挂卡的不同 slot 数；cards=挂卡总数（含盒级挂卡）；free=capacity-used。
export function archiveBoxes() {
  const boxes = new Map(); // boxId → 聚合行（_used 存已占 slot id 集合，输出前剥掉）
  for (const c of all('SELECT id, card_no, storage_node_id FROM fta_card WHERE storage_node_id IS NOT NULL')) {
    const loc = resolveCardLocation(c.storage_node_id);
    if (!loc) continue;
    const bx = loc.box;
    let row = boxes.get(bx.id);
    if (!row) {
      const slots = sortSlots(all("SELECT * FROM storage_node WHERE parent_id=? AND kind='slot'", [bx.id]));
      row = {
        node_id: bx.id, name: bx.name || bx.code || '', title: nodePath(bx.id).path,
        capacity: slots.length, used: 0, cards: 0, free: slots.length,
        _used: new Set(), _slotIds: new Set(slots.map(s => s.id)),
      };
      boxes.set(bx.id, row);
    }
    row.cards++;
    if (loc.slot && row._slotIds.has(loc.slot.id)) row._used.add(loc.slot.id);
  }
  for (const row of boxes.values()) {
    row.used = row._used.size;
    row.free = row.capacity - row.used;
    delete row._used;
    delete row._slotIds;
  }
  return [...boxes.values()].sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

// 盒详情 = 网格数据。cells 按 A1.. 行列序（复用 sortSlots）；rows/cols 由孔名推导（非规则命名 null，前端流式排）。
// 一孔多卡为异常数据：cell 显示 card_no 最小的一条，used 按不同 slot 计。盒级挂卡（storage_node_id=盒）进 unpositioned。
export function archiveBoxDetail(boxId) {
  const box = get("SELECT * FROM storage_node WHERE id=? AND kind='box'", [boxId]);
  if (!box) return null;
  const slots = sortSlots(all("SELECT * FROM storage_node WHERE parent_id=? AND kind='slot'", [boxId]));
  const slotIds = slots.map(s => s.id);
  const ph = slotIds.map(() => '?').join(',');
  const cardRows = slotIds.length ? all(`SELECT * FROM fta_card WHERE storage_node_id IN (${ph}) ORDER BY card_no`, slotIds) : [];
  const bySlot = new Map();
  for (const c of cardRows) if (!bySlot.has(c.storage_node_id)) bySlot.set(c.storage_node_id, c);
  const toCard = (c) => ({ card_id: c.id, card_no: c.card_no, sample_count: c.sample_count, country: c.country, sample_year: c.sample_year });
  const cells = slots.map(s => {
    const c = bySlot.get(s.id);
    return { slot_id: s.id, well: s.name, card: c ? toCard(c) : null };
  });
  const unpositioned = all('SELECT * FROM fta_card WHERE storage_node_id=? ORDER BY card_no', [boxId]).map(toCard);
  let rows = null, cols = null;
  const parsed = slots.map(s => parseWell(s.name));
  // 矩阵化只在「单字母行 + 数字列」的规则命名下进行；st001 这类历史前缀名 parseWell 会宽容解析成
  // 「第 S 行」，推导出的行列矩阵失真 → 退回流式排（cells 原序，前端按 rows/cols=null 走 flow）。
  if (slots.length && parsed.every(Boolean) && slots.every(s => /^([A-Za-z])(\d+)$/.test(String(s.name || '').trim()))) {
    rows = Math.max(...parsed.map(p => p.row)) + 1;
    cols = Math.max(...parsed.map(p => p.col)) + 1;
  }
  const used = bySlot.size;
  return {
    box: { node_id: box.id, name: box.name || box.code || '', title: nodePath(box.id).path },
    capacity: slots.length, used, cards: cardRows.length + unpositioned.length, free: slots.length - used,
    rows, cols, cells, unpositioned,
  };
}

// 卡上样品清单（点卡抽屉用）：样品号/寄主/品种/结果状态/well_no/采样年月日。
export function cardSamples(card) {
  return all(`SELECT id, sample_no, host, variety, result_status, well_no, collect_year, collect_month, collect_day, country
    FROM fta_sample WHERE card_id=? ORDER BY well_no, sample_no`, [card.id]);
}

// SQL 端归一化表达式：与 normalizeNo 同口径（剥 - 空格 _ . \t \n \r \f \v 并大写）。
// 列名只接受调用方传入的字面量，值一律参数化，无拼接风险。
function normExpr(col) {
  let e = col;
  for (const s of ['-', ' ', '_', '.', 'char(9)', 'char(10)', 'char(13)', 'char(11)', 'char(12)']) {
    e = /char\(/.test(s) ? `REPLACE(${e},${s},'')` : `REPLACE(${e},'${s}','')`;
  }
  return `UPPER(${e})`;
}

// 卡号定位：normalizeNo 双向归一匹配，顺序 = 卡号 → 样品号 → 老卡号（old_card_no）。
// 未命中返回 { notFound: true }；命中返回 { hit }（含 box/well/path/unpositioned）。
// 同一老卡号常挂在一张卡的多个样品上：按卡去重，只有命中多张不同卡才算 duplicates（防重提示，返回第一个）。
export function locateCard(input) {
  const q = normalizeNo(input);
  if (!q) return { notFound: true };
  const noLoc = (extra = {}) => ({
    hit: { card_id: null, card_no: null, box: null, well: null, path: null, unpositioned: true, ...extra },
  });

  // 1) 卡号
  const cards = all(`SELECT * FROM fta_card WHERE ${normExpr('card_no')}=? ORDER BY card_no`, [q]);
  if (cards.length) {
    return { hit: packCard(cards[0], { duplicates: cards.slice(1).map(c => c.card_no) }) };
  }

  // 2) 样品号 → 归属卡
  const bySample = all(`SELECT * FROM fta_sample WHERE ${normExpr('sample_no')}=? ORDER BY sample_no`, [q]);
  if (bySample.length) {
    const s = bySample[0];
    const card = s.card_id ? get('SELECT * FROM fta_card WHERE id=?', [s.card_id]) : null;
    if (!card) return noLoc({ sample_no: s.sample_no }); // 样品存在但没挂卡：给前端引导补挂卡
    const dupCards = [...new Set(bySample.map(x => x.card_id).filter(Boolean))].filter(id => id !== card.id);
    const duplicates = dupCards
      .map(id => (get('SELECT card_no FROM fta_card WHERE id=?', [id]) || {}).card_no || id)
      .filter(Boolean);
    return { hit: packCard(card, { sample_no: s.sample_no, duplicates }) };
  }

  // 3) 老卡号（old_card_no）：一张卡的多个样品通常同老卡号，先按卡去重
  const byOld = all(`SELECT * FROM fta_sample WHERE old_card_no IS NOT NULL AND ${normExpr('old_card_no')}=? ORDER BY sample_no`, [q]);
  if (byOld.length) {
    const cardIds = [...new Set(byOld.map(x => x.card_id).filter(Boolean))];
    if (!cardIds.length) return noLoc({ sample_no: byOld[0].sample_no }); // 只有散样带老卡号
    const card = get('SELECT * FROM fta_card WHERE id=?', [cardIds[0]]);
    if (!card) return noLoc({ sample_no: byOld[0].sample_no });
    const duplicates = cardIds.slice(1)
      .map(id => (get('SELECT card_no FROM fta_card WHERE id=?', [id]) || {}).card_no || id)
      .filter(Boolean);
    return { hit: packCard(card, { sample_no: byOld[0].sample_no, matched_by: 'old_card_no', duplicates }) };
  }

  return { notFound: true };
}

// 卡 → 响应包：盒（node_id/name/title）、孔位名（挂 slot 时）、完整路径、unpositioned。
// 没挂任何存储位置 → box/path 全 null，unpositioned=true（前端引导先归档）。
function packCard(card, extra = {}) {
  const loc = resolveCardLocation(card.storage_node_id);
  let box = null, well = null, path = null;
  if (loc) {
    box = { node_id: loc.box.id, name: loc.box.name || loc.box.code || '', title: nodePath(loc.box.id).path };
    well = loc.slot ? (loc.slot.name || loc.slot.code || null) : null;
    path = nodePath(loc.slot ? loc.slot.id : card.storage_node_id).path;
  }
  return { card_id: card.id, card_no: card.card_no, box, well, path, unpositioned: !well, ...extra };
}
