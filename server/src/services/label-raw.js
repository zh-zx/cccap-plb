// Pure vector encoders for raw label printers (ZPL II / TSPL2).
//
// Kept free of DB imports so byte output can be golden-tested directly.
// `profile` is a print_printer calibration record: dpi / sensor / darkness /
// offsetX / offsetY / rotation. All raw output passes through
// services/printer-safety.js validation before it is queued or sent.

const num = (v, def, min, max) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
};

const clampInt = (v, def, min, max) => {
  const n = parseInt(String(v), 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, n));
};

export function parseElements(raw) {
  let els = [];
  try { els = Array.isArray(raw) ? raw : JSON.parse(raw || '[]'); } catch { els = []; }
  return Array.isArray(els) ? els.filter(e => e && typeof e === 'object').slice(0, 200) : [];
}

export function fieldOf(item, key) {
  if (!item || typeof key !== 'string' || !key) return '';
  if (key === 'code') return item.isolate_no || item.sample_no || '';
  return Object.hasOwn(item, key) ? (item[key] ?? '') : '';
}

export function textOf(item, e) { return e.bind ? fieldOf(item, e.bind) : (e.value || ''); }

// ZPL: ^ and ~ introduce commands, CR/LF/NUL can break framing or inject.
export const zplClean = (s) => String(s ?? '').replace(/[\^~\r\n\0]/g, ' ');

// TSPL: strings live between double quotes; control chars are unsafe.
const tsplClean = (s) => String(s ?? '')
  .replace(/[\r\n\0]/g, ' ')
  .replace(/"/g, "'")
  .slice(0, 512);

const SENSOR_ZPL = { gap: 'Y', blackmark: 'M', continuous: 'N' };
const SENSOR_TSPL = {
  gap: 'GAP 2 mm, 0 mm',
  blackmark: 'BLINE 2 mm, 0 mm',
  continuous: 'GAP 0 mm, 0 mm',
};

// Whole-canvas rotation, degrees clockwise (same semantics as the reference
// label studio: 90/270 swap label width and height).
//
// Raw vector printers have no "rotate whole label by 90" command, so a
// clockwise rotation is composed from two exact, width-free pieces:
//   - a 90-degree layout pass (fields drawn with orientation R and anchors
//     transformed; label width/height swapped), and
//   - the firmware's whole-label 180 flip (ZPL ^POI / TSPL DIRECTION), which
//     needs no field geometry at all.
// 90 = layout, 180 = flip, 270 = layout + flip. This keeps every anchor
// independent of barcode/text width, which ZPL/TSPL do not expose.
const LAYOUT = {
  0: { turn: false, flip: false },
  90: { turn: true, flip: false },
  180: { turn: false, flip: true },
  270: { turn: true, flip: true },
};

// QR symbol size estimate for the 90-degree layout shift: version chosen by
// byte-mode capacity at error-correction level L (what ^FDLA, asks for).
// Only the rotated anchor uses this, so a one-version miss shifts the symbol
// by a few dots, never off the label.
const QR_BYTE_CAP_L = [17, 32, 53, 78, 106, 134, 154, 192, 230, 271, 321, 367, 425, 458, 520, 586];
function qrDots(val, mag) {
  const bytes = Buffer.byteLength(String(val || ''), 'utf8') + 3;
  let ver = 1;
  while (ver < QR_BYTE_CAP_L.length && bytes > QR_BYTE_CAP_L[ver - 1]) ver++;
  return (17 + 4 * ver) * mag;
}

function resolveOptions(template, options) {
  const t = typeof template === 'string' ? JSON.parse(template) : (template || {});
  const profile = options.profile || {};
  const rotation = [0, 90, 180, 270].includes(Number(profile.rotation)) ? Number(profile.rotation) : 0;
  const { turn, flip } = LAYOUT[rotation];
  const dpi = num(profile.dpi || t.dpi, 203, 72, 1200);
  const dpmm = dpi / 25.4;
  const d = (mm) => Math.round(num(mm, 0, -1000, 1000) * dpmm);
  const wmm = num(t.width, 50, 5, 300);
  const hmm = num(t.height, 30, 5, 300);
  const W0 = d(wmm), H0 = d(hmm);
  // Physical media seen by the printer: swapped when the design is turned.
  const Wf = turn ? H0 : W0;
  const Hf = turn ? W0 : H0;
  const dx = Math.round(num(profile.offsetX, 0, -10, 10) * dpmm);
  const dy = Math.round(num(profile.offsetY, 0, -10, 10) * dpmm);
  const copies = clampInt(options.copies, 1, 1, 500);
  const hasProfile = !!options.profile;
  const sensor = SENSOR_ZPL[profile.sensor] ? profile.sensor : 'gap';
  const darkness = clampInt(profile.darkness, 10, 0, 30);
  const els = parseElements(t.elements_json);
  return { t, profile, rotation, turn, flip, dpi, dpmm, d, wmm, hmm, W0, H0, Wf, Hf, dx, dy, copies, hasProfile, sensor, darkness, els };
}

// Anchor of a field in the turned (90-degree) layout. `he` is the field's
// vertical extent in the unrotated design: ^FO is the top-left of the rotated
// bounding box, so the 90-degree turn shifts it by the field height.
// `flip` is handled by firmware, so its offset is pre-mirrored.
function placeAnchor(xmm, ymm, he, o) {
  let x = o.d(num(xmm, 0, -50, 300));
  let y = o.d(num(ymm, 0, -50, 300));
  if (o.turn) { const nx = o.H0 - y - he; y = x; x = nx; }
  const ox = o.flip ? -o.dx : o.dx, oy = o.flip ? -o.dy : o.dy;
  return { x: Math.max(0, x + ox), y: Math.max(0, y + oy) };
}

function textHeightDots(e, o) {
  const pt = num(e.fontSize, 9, 4, 72);
  return Math.max(18, o.d(pt * 0.35));
}

// Layout transform for callers that draw their own command stream (the
// calibration test label): same rotation/offset rules as the template encoders.
export function layoutFor(template, options = {}) {
  const o = resolveOptions(template, options);
  return {
    o,
    turn: o.turn,
    flip: o.flip,
    orient: o.turn ? 'R' : 'N',
    widthDots: o.Wf,
    heightDots: o.Hf,
    place: (xmm, ymm, heDots) => placeAnchor(xmm, ymm, heDots, o),
  };
}

// Data Matrix symbol size estimate (ECC 200, square) for the 90-degree shift.
// ^BX has no module-width argument: `h` is the square element size in dots.
const DM_BYTE_CAP = [3, 5, 8, 12, 18, 22, 30, 36, 44, 62, 86, 114, 144, 174, 204, 280, 368, 456, 576, 696, 816, 1050];
const DM_MODULES = [10, 12, 14, 16, 18, 20, 22, 24, 26, 32, 36, 40, 44, 48, 52, 64, 72, 80, 88, 96, 104, 120];
function dmDots(val, moduleDots) {
  const bytes = Buffer.byteLength(String(val || ''), 'utf8') + 3;
  let i = 0;
  while (i < DM_BYTE_CAP.length - 1 && bytes > DM_BYTE_CAP[i]) i++;
  return DM_MODULES[i] * moduleDots;
}

// --- ZPL II ---------------------------------------------------------------

export function renderZpl(template, items, options = {}) {
  const o = resolveOptions(template, options);
  const orient = o.turn ? 'R' : 'N';
  const media = SENSOR_ZPL[o.sensor];
  const out = items.map(item => {
    const p = ['^XA', `^PW${o.Wf}`, `^LL${o.Hf}`, '^LH0,0', '^CI28', `^PO${o.flip ? 'I' : 'N'}`];
    if (o.hasProfile) p.push(`~SD${o.darkness}`, `^MN${media}`);
    for (const e of o.els) {
      const sym = e.symbology || 'code128';
      if (e.type === 'barcode') {
        const val = zplClean(fieldOf(item, e.bind || 'code'));
        if (sym === 'qr') {
          const he = qrDots(val, 5);
          const { x, y } = placeAnchor(e.x, e.y, he, o);
          p.push(`^FO${x},${y}^BQ${orient},2,5^FDLA,${val}^FS`);
        } else if (sym === 'datamatrix') {
          const he = dmDots(val, 5);
          const { x, y } = placeAnchor(e.x, e.y, he, o);
          // ^BXo,h,s,...: h = square element size, s = quality (200 = ECC 200).
          p.push(`^FO${x},${y}^BX${orient},5,200^FD${val}^FS`);
        } else {
          const he = o.d(num(e.h, 8, 1, 200));
          const { x, y } = placeAnchor(e.x, e.y, he, o);
          if (sym === 'code39') p.push(`^FO${x},${y}^B3${orient},N,${he},N,N^FD${val}^FS`);
          else if (sym === 'ean13') p.push(`^FO${x},${y}^BE${orient},${he},N,N^FD${val}^FS`);
          else if (sym === 'ean8') p.push(`^FO${x},${y}^B8${orient},${he},N,N^FD${val}^FS`);
          else if (sym === 'upc') p.push(`^FO${x},${y}^BU${orient},${he},N,N^FD${val}^FS`);
          else if (sym === 'itf') p.push(`^FO${x},${y}^BI${orient},${he},N,N^FD${val}^FS`);
          else if (sym === 'pdf417') p.push(`^FO${x},${y}^B7${orient},${he},2,0,0^FD${val}^FS`);
          else p.push(`^FO${x},${y}^BY2^BC${orient},${he},N,N,N^FD${val}^FS`);
        }
      } else {
        const fs = textHeightDots(e, o);
        const { x, y } = placeAnchor(e.x, e.y, fs, o);
        p.push(`^FO${x},${y}^A0${orient},${fs},${fs}^FD${zplClean(textOf(item, e))}^FS`);
      }
    }
    p.push(`^PQ${o.copies}`);
    p.push('^XZ');
    return p.join('\n');
  }).join('\n');
  return { zpl: out };
}

// --- TSPL2 ----------------------------------------------------------------

const TSPL_FONT = (text) => /[^\x20-\x7E]/.test(String(text)) ? 'TST24.BF2' : '3';
const TSPL_BC = { code128: '128', code39: '39', ean13: 'EAN13', ean8: 'EAN8', upc: 'UPCA', itf: '25' };

export function renderTspl(template, items, options = {}) {
  const o = resolveOptions(template, options);
  // TSPL field rotation is counter-clockwise, so a clockwise turn is 270.
  const rot = o.turn ? 270 : 0;
  const sensor = SENSOR_TSPL[o.sensor] || SENSOR_TSPL.gap;
  const density = clampInt(Math.round(o.darkness / 2), 5, 0, 15);
  // DIRECTION 1 is the common default; DIRECTION 0 is the firmware's 180 flip.
  const direction = `DIRECTION ${o.flip ? 0 : 1}`;
  const size = o.turn ? `SIZE ${o.hmm.toFixed(1)} mm, ${o.wmm.toFixed(1)} mm`
    : `SIZE ${o.wmm.toFixed(1)} mm, ${o.hmm.toFixed(1)} mm`;
  const out = items.map(item => {
    const p = [size, sensor, direction];
    if (o.hasProfile) p.push(`DENSITY ${density}`);
    p.push('CLS');
    for (const e of o.els) {
      const sym = e.symbology || 'code128';
      if (e.type === 'barcode') {
        const val = tsplClean(fieldOf(item, e.bind || 'code'));
        if (sym === 'qr') {
          // cell width 5 keeps the anchor estimate (qrDots with mag 5) exact.
          const he = qrDots(val, 5);
          const { x, y } = placeAnchor(e.x, e.y, he, o);
          p.push(`QRCODE ${x},${y},L,5,A,${rot},"${val}"`);
        } else if (sym === 'datamatrix') {
          const mod = 5;
          const sizeDots = dmDots(val, mod);
          const { x, y } = placeAnchor(e.x, e.y, sizeDots, o);
          p.push(`DMATRIX ${x},${y},${sizeDots},${sizeDots},0,${rot},"${val}"`);
        } else if (sym === 'pdf417') {
          const w = o.d(num(e.w, 30, 5, 200));
          const he = o.d(num(e.h, 10, 2, 100));
          const { x, y } = placeAnchor(e.x, e.y, he, o);
          p.push(`PDF417 ${x},${y},${w},${he},0,${rot},"${val}"`);
        } else {
          const he = o.d(num(e.h, 8, 1, 200));
          const { x, y } = placeAnchor(e.x, e.y, he, o);
          p.push(`BARCODE ${x},${y},"${TSPL_BC[sym] || '128'}",${he},0,${rot},2,2,"${val}"`);
        }
      } else {
        const content = tsplClean(textOf(item, e));
        const fs = textHeightDots(e, o);
        const mul = clampInt(Math.round(fs / 24), 1, 1, 10);
        const { x, y } = placeAnchor(e.x, e.y, fs, o);
        p.push(`TEXT ${x},${y},"${TSPL_FONT(content)}",${rot},${mul},${mul},"${content}"`);
      }
    }
    p.push(`PRINT ${o.copies},1`);
    return p.join('\n');
  }).join('\n');
  return { tspl: out + '\n' };
}
