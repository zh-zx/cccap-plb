import { all, get } from '../db/connection.js';
import * as _bwip from 'bwip-js';
const bwip = _bwip.default || _bwip;

// 码制映射：模板里存的简化名 -> bwip-js/BWIPP bcid
const SYM = { code128: 'code128', code39: 'code39', ean13: 'ean13', ean8: 'ean8', upc: 'upca', itf: 'interleaved2of5', qr: 'qrcode', datamatrix: 'datamatrix', pdf417: 'pdf417' };

// bwip-js v4 的 toBuffer 返回 Promise（node 构建为异步），故本函数为异步。
// 值与码制不符（如 EAN 需数字）或文本为空时降级为无图，返回 '' 而不崩。
export async function barcodePng(symbology, value) {
  try {
    const bcid = SYM[symbology] || 'code128';
    const opts = { bcid, text: String(value || ''), scale: 2, padding: 1, background: '#ffffff' };
    if (bcid === 'qrcode') { opts.width = 12; opts.height = 12; }
    else if (bcid === 'datamatrix') { opts.width = 12; opts.height = 12; }
    else { opts.height = 10; }
    const buf = await bwip.toBuffer(opts);
    return 'data:image/png;base64,' + Buffer.from(buf).toString('base64');
  } catch { return ''; }
}

function num(v, def, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
}

function fieldOf(item, key) {
  if (!item || typeof key !== 'string' || !key) return '';
  // storage_box 数据源自带 code（盒编码，空则回退盒名）；isolate 没有 code 列、fta_sample 补了 sample_no。
  // 用 || 而非 ??：空字符串也要回退到编号字段，避免打印出空白条码。
  if (key === 'code') return item.code || item.isolate_no || item.sample_no || '';
  return Object.hasOwn(item, key) ? (item[key] ?? '') : '';
}

// 文本元素取值：有 bind 时取数据字段；无 bind 时输出静态文字 e.value（如“实验室专用”）
function textOf(item, e) { return e.bind ? fieldOf(item, e.bind) : (e.value || ''); }

// 沿 storage_node 父链拼出完整库位路径（带环保护）
function nodePath(id) {
  const parts = [];
  const visited = new Set();
  let cur = id ? get('SELECT * FROM storage_node WHERE id=?', [id]) : null;
  let depth = 0;
  while (cur && !visited.has(cur.id) && ++depth <= 16) {
    visited.add(cur.id);
    parts.unshift(cur.name || cur.code);
    cur = cur.parent_id ? get('SELECT * FROM storage_node WHERE id=?', [cur.parent_id]) : null;
  }
  return parts.join('/');
}

const MAX_PREVIEW_IDS = 500;

// 取真实/示例数据并补 medium/location/generation 等派生字段。
// opts.isolateOnly：operator 走标签预览时只允许菌域数据（storage_box 同理）。
export async function previewItems(kind = 'culture', idsCsv, opts = {}) {
  if (kind === 'fta_sample') return previewSampleItems(idsCsv);
  if (kind === 'storage_box') return previewBoxItems(idsCsv, !!opts.isolateOnly);
  let rows;
  if (idsCsv) {
    const ids = String(idsCsv).split(',').map(s => s.trim()).filter(Boolean).slice(0, MAX_PREVIEW_IDS);
    rows = ids.length ? all(`SELECT * FROM isolate WHERE id IN (${ids.map(() => '?').join(',')})`, ids) : [];
  } else {
    rows = all('SELECT * FROM isolate ORDER BY created_at DESC LIMIT 3');
  }
  return rows.map(r => {
    const tube = all("SELECT * FROM tube WHERE isolate_id=? AND status='在存' ORDER BY filled_date DESC LIMIT 1", [r.id])[0];
    const gen = (all('SELECT COUNT(*) c FROM subculture_event WHERE isolate_id=?', [r.id])[0].c) + 1;
    return { ...r, medium: tube?.medium || '', generation: gen, date: r.last_activation_date || '', location: nodePath(tube?.storage_node_id), host: r.host || '', batch: '', 处理编号: '' };
  });
}

// FTA 样品数据源：按 id 取记录（无 id 取最近 3 条），补 code=样品号、genotype 文本、card_no。
function previewSampleItems(idsCsv) {
  let rows;
  if (idsCsv) {
    const ids = String(idsCsv).split(',').map(s => s.trim()).filter(Boolean).slice(0, MAX_PREVIEW_IDS);
    rows = ids.length ? all(`SELECT * FROM fta_sample WHERE id IN (${ids.map(() => '?').join(',')})`, ids) : [];
  } else {
    rows = all('SELECT * FROM fta_sample ORDER BY created_at DESC LIMIT 3');
  }
  return rows.map(r => {
    const card = r.card_id ? get('SELECT card_no FROM fta_card WHERE id=?', [r.card_id]) : null;
    let genotype = '';
    try { genotype = JSON.parse(r.genotype_json || '[]').join(', '); } catch { genotype = ''; }
    return { ...r, code: r.sample_no, genotype, card_no: card?.card_no || '' };
  });
}

// 冻存盒数据源（v1.26.0）：按 id 取盒（无 id 取最近 3 个）。
// 补 code（空则回退盒名，供条码绑定）、完整路径、设备/层、行列/容量等可绑定字段。
function previewBoxItems(idsCsv, isolateOnly) {
  const domCond = isolateOnly ? " AND (domain='isolate' OR domain IS NULL)" : '';
  let rows;
  if (idsCsv) {
    const ids = String(idsCsv).split(',').map(s => s.trim()).filter(Boolean).slice(0, MAX_PREVIEW_IDS);
    rows = ids.length ? all(`SELECT * FROM storage_node WHERE kind='box'${domCond} AND id IN (${ids.map(() => '?').join(',')})`, ids) : [];
  } else {
    rows = all(`SELECT * FROM storage_node WHERE kind='box'${domCond} ORDER BY name LIMIT 3`);
  }
  return rows.map(r => {
    let meta = {};
    try { meta = JSON.parse(r.meta_json) || {}; } catch { meta = {}; }
    const path = nodePath(r.parent_id);
    const segs = path ? path.split('/') : [];
    const rowsN = +meta.rows || 0, colsN = +meta.cols || 0;
    return {
      ...r, code: r.code || r.name || '', path, device: segs[0] || '', level: segs.slice(1).join(' / '),
      rows: rowsN || '', cols: colsN || '', capacity: rowsN && colsN ? `${rowsN}×${colsN}` : '',
    };
  });
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const zplClean = (s) => String(s ?? '').replace(/[\^~\r\n\0]/g, ' ');
function radius(shape) { return shape === 'circle' ? '50%' : shape === 'rounded' ? '3mm' : '0'; }

function parseElements(raw) {
  let els = [];
  try { els = Array.isArray(raw) ? raw : JSON.parse(raw || '[]'); } catch { els = []; }
  return Array.isArray(els) ? els.filter(e => e && typeof e === 'object').slice(0, 200) : [];
}

// 渲染为可打印 HTML（条码为异步 dataURL）。模板可为对象或 elements_json 字符串化对象。
export async function renderHtml(template, items) {
  const t = typeof template === 'string' ? JSON.parse(template) : template;
  const els = parseElements(t.elements_json);
  const w = num(t.width, 50, 5, 300), h = num(t.height, 30, 5, 300), rad = radius(t.shape);
  const parts = [];
  for (const item of items) {
    let body = '';
    for (const e of els) {
      const L = num(e.x, 0, -50, 300), T = num(e.y, 0, -50, 300), W = num(e.w, 0, 0, 300), H = num(e.h, 0, 0, 300);
      if (e.type === 'barcode') {
        const url = await barcodePng(e.symbology || 'code128', fieldOf(item, e.bind || 'code'));
        const safeUrl = url.startsWith('data:image/png;base64,') ? url : '';
        body += `<img src="${safeUrl}" style="position:absolute;left:${L}mm;top:${T}mm;width:${W}mm;height:${H}mm;object-fit:contain"/>`;
        continue;
      }
      const sz = num(e.fontSize, 9, 4, 72);
      body += `<div style="position:absolute;left:${L}mm;top:${T}mm;font-size:${sz}pt;line-height:1.1;white-space:nowrap;overflow:hidden">${esc(textOf(item, e))}</div>`;
    }
    parts.push(`<div style="position:relative;width:${w}mm;height:${h}mm;overflow:hidden;border:0.2mm dashed #bbb;border-radius:${rad};page-break-after:always">${body}</div>`);
  }
  const labelsHtml = `<!doctype html><html><head><meta charset="utf-8"><style>@page{size:${w}mm ${h}mm;margin:0}html,body{margin:0;padding:0}*{box-sizing:border-box;font-family:Arial,system-ui,sans-serif;color:#000}</style></head><body>${parts.join('')}</body></html>`;
  return { labelsHtml };
}

// 矢量指令编码已移至 label-raw.js（无 DB 依赖，便于按字节做 golden test）。
// 这里仅做 re-export，保留既有调用方式：renderZpl(template, items[, options])。
export { renderZpl, renderTspl } from './label-raw.js';
