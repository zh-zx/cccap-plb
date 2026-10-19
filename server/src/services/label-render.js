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

function fieldOf(item, key) {
  if (key === 'code') return item.isolate_no || item.sample_no || '';
  return item[key] ?? '';
}

// 文本元素取值：有 bind 时取数据字段；无 bind 时输出静态文字 e.value（如“实验室专用”）
function textOf(item, e) { return e.bind ? fieldOf(item, e.bind) : (e.value || ''); }

// 沿 storage_node 父链拼出完整库位路径
function nodePath(id) {
  const parts = [];
  let cur = id ? get('SELECT * FROM storage_node WHERE id=?', [id]) : null;
  while (cur) { parts.unshift(cur.name || cur.code); cur = cur.parent_id ? get('SELECT * FROM storage_node WHERE id=?', [cur.parent_id]) : null; }
  return parts.join('/');
}

// 取真实/示例数据并补 medium/location/generation 等派生字段
export async function previewItems(kind = 'culture', idsCsv) {
  if (kind === 'fta_sample') return previewSampleItems(idsCsv);
  let rows;
  if (idsCsv) {
    const ids = String(idsCsv).split(',').map(s => s.trim()).filter(Boolean);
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
    const ids = String(idsCsv).split(',').map(s => s.trim()).filter(Boolean);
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

const esc = (s) => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function radius(shape) { return shape === 'circle' ? '50%' : shape === 'rounded' ? '3mm' : '0'; }

// 渲染为可打印 HTML（条码为异步 dataURL）。模板可为对象或 elements_json 字符串化对象。
export async function renderHtml(template, items) {
  const t = typeof template === 'string' ? JSON.parse(template) : template;
  const els = JSON.parse(t.elements_json || '[]');
  const w = t.width || 50, h = t.height || 30, rad = radius(t.shape);
  const parts = [];
  for (const item of items) {
    let body = '';
    for (const e of els) {
      const L = e.x || 0, T = e.y || 0, W = e.w || 0, H = e.h || 0;
      if (e.type === 'barcode') {
        const url = await barcodePng(e.symbology || 'code128', fieldOf(item, e.bind || 'code'));
        body += `<img src="${url}" style="position:absolute;left:${L}mm;top:${T}mm;width:${W}mm;height:${H}mm;object-fit:contain"/>`;
        continue;
      }
      const sz = e.fontSize || 9;
      body += `<div style="position:absolute;left:${L}mm;top:${T}mm;font-size:${sz}pt;line-height:1.1;white-space:nowrap;overflow:hidden">${esc(textOf(item, e))}</div>`;
    }
    parts.push(`<div style="position:relative;width:${w}mm;height:${h}mm;overflow:hidden;border:0.2mm dashed #bbb;border-radius:${rad};page-break-after:always">${body}</div>`);
  }
  const labelsHtml = `<!doctype html><html><head><meta charset="utf-8"><style>@page{size:${w}mm ${h}mm;margin:0}html,body{margin:0;padding:0}*{box-sizing:border-box;font-family:Arial,system-ui,sans-serif;color:#000}</style></head><body>${parts.join('')}</body></html>`;
  return { labelsHtml };
}

// 渲染为 ZPL（走打印机原生条码指令，无需图像，故保持同步）
export function renderZpl(template, items) {
  const t = typeof template === 'string' ? JSON.parse(template) : template;
  const els = JSON.parse(t.elements_json || '[]');
  const dpi = t.dpi || 203, dpmm = dpi / 25.4;
  const d = (mm) => Math.round(mm * dpmm);
  const out = items.map(item => {
    const parts = [`^XA`, `^LL${d(t.height || 30)}`];
    for (const e of els) {
      const x = d(e.x || 0), y = d(e.y || 0);
      if (e.type === 'barcode') {
        const val = String(fieldOf(item, e.bind || 'code'));
        const sym = e.symbology || 'code128';
        if (sym === 'qr') parts.push(`^FO${x},${y}^BQN,2,5^FDLA,${val}^FS`);
        else if (sym === 'datamatrix') parts.push(`^FO${x},${y}^BXN,5,200^FD${val}^FS`);
        else parts.push(`^FO${x},${y}^BY2^BC${d(e.h || 8)},Y,N,N^FD${val}^FS`);
      } else {
        const fs = Math.max(18, d((e.fontSize || 9) * 0.35));
        parts.push(`^FO${x},${y}^A0N,${fs},${fs}^FD${textOf(item, e)}^FS`);
      }
    }
    parts.push(`^XZ`); return parts.join('\n');
  }).join('\n');
  return { zpl: out };
}
