// Printer brand / protocol safety guard.
//
// Hard project rule: a raw printer command stream (ZPL/TSPL) must never reach a
// printer whose command family does not match, and never reach a printer that an
// administrator has not explicitly confirmed. A mismatch can leave a thermal
// printer waiting for the rest of an unknown stream (effectively jammed), so all
// raw paths are deny-by-default and are checked both on the server (before the
// job is queued) and in the print agent (right before bytes go out).

import { layoutFor } from './label-raw.js';

export const RAW_PROTOCOLS = new Set(['zpl', 'tspl']);

export const PROTOCOL_LABEL = { driver: '系统驱动', zpl: 'ZPL 直发', tspl: 'TSPL 直发' };

export const FAMILY_LABEL = {
  zpl: '斑马指令系（ZPL）',
  tspl: 'TSC 指令系（TSPL）',
  brady: '贝迪自有指令（禁止 ZPL/TSPL）',
  office: '办公打印机（仅系统驱动）',
  unknown: '未识别品牌（仅系统驱动）',
};

// Detection order matters: Brady first (its own command set must never be
// mistaken for a ZPL/TSPL device), then known ZPL-compatible brands, then TSPL
// brands, then office printers.
const BRANDS = [
  { key: 'brady', label: '贝迪 Brady', family: 'brady', re: /\bbrady\b|贝迪|bmp[0-9]{2,3}|bradyprinter|ip[0-9]{3}|tht[0-9]{3}/i },
  { key: 'zebra', label: '斑马 Zebra', family: 'zpl', re: /\bzebra\b|zdesigner|zpl-?[0-9]|\bzt[0-9]{3}\b|\bzd[0-9]{3}\b|\bgk420|\bgx420|\bgt800|\b105sl|\bs4m\b|\bzm[0-9]{3}\b|\bql[0-9]{3}\b|\bzq[0-9]{3}\b/i },
  { key: 'honeywell', label: '霍尼韦尔 Honeywell（ZPL 兼容）', family: 'zpl', re: /honeywell|霍尼韦尔|intermec|\bpc42t|\bpc43t|\bpx4i|\bpx6i|\bpm42\b|\bpd42\b|\bpcr[0-9]/i },
  { key: 'tsc', label: 'TSC / 台半', family: 'tspl', re: /\btsc\b|台半|\bttp-|\bte2[0-9]{2}\b|\bte3[0-9]{2}\b|\btc2[0-9]{2}\b|\btc3[0-9]{2}\b|\btx2[0-9]{2}\b|\btx3[0-9]{2}\b|\bmh2[0-9]{2}\b|\bmh3[0-9]{2}\b|\bmb2[0-9]{2}\b|\bmb3[0-9]{2}\b|\bda2[0-9]{2}\b|\bda3[0-9]{2}\b|\bta2[0-9]{2}\b|\bta3[0-9]{2}\b/i },
  { key: 'gprinter', label: '佳博 Gprinter', family: 'tspl', re: /gprinter|佳博|\bgp-?[0-9]{3,4}/i },
  { key: 'xprinter', label: '芯烨 Xprinter', family: 'tspl', re: /xprinter|芯烨|\bxp-?[0-9]{3,4}/i },
  { key: 'postek', label: '博思得 Postek', family: 'tspl', re: /postek|博思得/i },
  { key: 'godex', label: '科诚 Godex', family: 'tspl', re: /godex|科诚|\bgz[0-9]{3}\b|\bez[0-9]{3}\b|\brt[0-9]{3}\b|\bdt[0-9]{3}\b/i },
  { key: 'argox', label: '立象 Argox', family: 'tspl', re: /argox|立象|\bos-?[0-9]{3}\b|\bcp-?[0-9]{4}\b|\bix-?[0-9]{4}\b/i },
  { key: 'hprt', label: '汉印 HPRT', family: 'tspl', re: /\bhprt\b|汉印|\bsl-?[0-9]{3}\b|\bn41\b|\bn31\b/i },
  { key: 'citizen', label: '西铁城 Citizen', family: 'tspl', re: /citizen|西铁城|\bcl-s[0-9]{3}\b|\bcl-e[0-9]{3}\b|\bcw-?[0-9]{2,3}\b/i },
  { key: 'deli', label: '得力 Deli', family: 'tspl', re: /\bdeli\b|得力|\bdl-?[0-9]{3,4}\b/i },
  { key: 'zicox', label: '芝柯 Zicox', family: 'tspl', re: /zicox|芝柯/i },
  { key: 'niimbot', label: '精臣 NIIMBOT', family: 'tspl', re: /niimbot|精臣/i },
  { key: 'qirui', label: '启锐 Qirui', family: 'tspl', re: /qirui|启锐|\bqr-?[0-9]{3}\b/i },
  // Office / virtual printers: never raw. Sending ZPL/TSPL to these can fill the
  // OS spooler with garbage, so they are permanently driver-only.
  { key: 'brother', label: '兄弟 Brother', family: 'office', re: /\bbrother\b|兄弟|\bql-?[0-9]{3,4}\b|\btd-?[0-9]{3,4}\b|\bpt-?[0-9]{3,4}\b/i },
  { key: 'hp', label: '惠普 HP', family: 'office', re: /\bhp\b|惠普|laserjet|officejet|deskjet|designjet/i },
  { key: 'canon', label: '佳能 Canon', family: 'office', re: /\bcanon\b|佳能|\blbp[0-9]{3,4}\b|\bmf[0-9]{3,4}\b|pixma/i },
  { key: 'epson', label: '爱普生 Epson', family: 'office', re: /epson|爱普生|\bl[0-9]{3,4}\b|\bwf-?[0-9]{3,4}\b/i },
  { key: 'xerox', label: '施乐 Xerox', family: 'office', re: /xerox|施乐/i },
  { key: 'ricoh', label: '理光 Ricoh', family: 'office', re: /\bricoh\b|理光/i },
  { key: 'kyocera', label: '京瓷 Kyocera', family: 'office', re: /kyocera|京瓷/i },
  { key: 'sharp', label: '夏普 Sharp', family: 'office', re: /\bsharp\b|夏普/i },
  { key: 'toshiba', label: '东芝 Toshiba（自有指令）', family: 'office', re: /toshiba|东芝/i },
  { key: 'konica', label: '柯尼卡美能达', family: 'office', re: /konica|minolta|柯尼卡/i },
  { key: 'pantum', label: '奔图 Pantum', family: 'office', re: /pantum|奔图/i },
  { key: 'fuji', label: '富士胶片 Fujifilm', family: 'office', re: /fujifilm|fuji-?xerox|富士胶片/i },
  { key: 'samsung', label: '三星 Samsung', family: 'office', re: /samsung|三星/i },
  { key: 'lexmark', label: '利盟 Lexmark', family: 'office', re: /lexmark|利盟/i },
  { key: 'oki', label: 'OKI', family: 'office', re: /\boki\b/i },
  { key: 'dell', label: '戴尔 Dell', family: 'office', re: /\bdell\b|戴尔/i },
  { key: 'virtual', label: '虚拟打印机（PDF/OneNote/Fax）', family: 'office', re: /microsoft print to pdf|onenote|send to onenote|\bfax\b|xps document writer/i },
];

// Detect brand/family from any combination of printer name, display name,
// driver description and raw-target key.
export function detectPrinterBrand(...texts) {
  const hay = texts.filter(Boolean).map(String).join(' ').replace(/\s+/g, ' ').trim();
  if (!hay) return { brand: 'unknown', brandLabel: '未识别品牌', family: 'unknown', matched: '' };
  for (const b of BRANDS) {
    const m = hay.match(b.re);
    if (m) return { brand: b.key, brandLabel: b.label, family: b.family, matched: m[0] };
  }
  // Explicit driver name is a strong enough signal for generic label drivers.
  if (/\bzpl\b/i.test(hay)) return { brand: 'generic-zpl', brandLabel: '通用 ZPL 驱动', family: 'zpl', matched: 'zpl' };
  if (/\btspl\b/i.test(hay)) return { brand: 'generic-tspl', brandLabel: '通用 TSPL 驱动', family: 'tspl', matched: 'tspl' };
  return { brand: 'unknown', brandLabel: '未识别品牌', family: 'unknown', matched: '' };
}

export function familyAllowsProtocol(family, protocol) {
  if (protocol === 'driver') return true;
  if (protocol === 'zpl') return family === 'zpl';
  if (protocol === 'tspl') return family === 'tspl';
  return false;
}

function reject(error) { return { ok: false, error }; }
function accept() { return { ok: true }; }

// Server-side gate, run before a raw job is queued. `profile` is a print_printer
// row (or undefined when the printer was never seen).
export function validateRawTransport({ transport, printerId, profile }) {
  if (!RAW_PROTOCOLS.has(transport)) return accept();
  if (!printerId) {
    return reject('直发原始指令必须明确选择打印机（不能留空由系统默认选择）');
  }
  if (!profile) {
    return reject('这台打印机还没有协议档案：请先让打印代理上线，再到「打印 → 打印设备」确认它的协议后再直发');
  }
  if (!profile.confirmed_at) {
    return reject('这台打印机尚未确认协议：请到「打印 → 打印设备」确认它的指令协议并打印校准测试签后再直发');
  }
  if (String(profile.protocol || '') !== transport) {
    return reject(`这台打印机确认的协议是「${PROTOCOL_LABEL[profile.protocol] || profile.protocol || '未设置'}」，与本次请求「${PROTOCOL_LABEL[transport] || transport}」不一致，已拒绝发送`);
  }
  if (!familyAllowsProtocol(profile.family, transport)) {
    return reject(`这台打印机的品牌是「${profile.brand_label || profile.brand || '未识别'}」，不允许 ${transport.toUpperCase()} 直发（品牌与指令集不匹配会卡死打印机）。请改用系统驱动打印`);
  }
  if (!profile.raw_target) {
    return reject('这台打印机未在代理端配置网络直发地址（agent.json 的 zplPrinters），无法直发；请改用系统驱动打印');
  }
  return accept();
}

const MAX_RAW_BYTES = 2 * 1024 * 1024;

function count(hay, needle) {
  let n = 0;
  let i = -1;
  while ((i = hay.indexOf(needle, i + 1)) !== -1) n++;
  return n;
}

// Byte-level frame validation, duplicated on both ends (defence in depth).
export function validateRawPayload(protocol, payload) {
  if (!RAW_PROTOCOLS.has(protocol)) return reject(`不支持的直发协议：${protocol}`);
  const s = String(payload ?? '');
  if (!s.trim()) return reject('原始指令内容为空');
  if (s.includes('\0')) return reject('原始指令包含 NUL 字节，已拒绝发送');
  if (Buffer.byteLength(s, 'utf8') > MAX_RAW_BYTES) return reject('原始指令超过 2MB 上限，已拒绝发送（可能是渲染出错）');

  if (protocol === 'zpl') {
    const t = s.trim();
    if (!t.startsWith('^XA')) return reject('ZPL 帧不完整：必须以 ^XA 开头');
    if (!t.endsWith('^XZ')) return reject('ZPL 帧不完整：必须以 ^XZ 结尾（缺少结束符会让打印机一直等待后续指令）');
    const opens = count(t, '^XA');
    const closes = count(t, '^XZ');
    if (opens < 1 || opens !== closes) {
      return reject(`ZPL 帧不完整：^XA 出现 ${opens} 次、^XZ 出现 ${closes} 次，数量必须一致`);
    }
    return accept();
  }

  // TSPL: last command must be PRINT, plus a SIZE declaration.
  const lines = s.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return reject('TSPL 内容为空');
  if (!lines.some(l => /^SIZE\s+\d/i.test(l))) return reject('TSPL 帧不完整：缺少 SIZE 指令');
  if (!/^PRINT(\s+\d+(\s*,\s*\d+)?)?$/i.test(lines[lines.length - 1])) {
    return reject('TSPL 帧不完整：最后一行必须是 PRINT（缺少会让打印机一直等待后续指令）');
  }
  return accept();
}

// --- Calibration test label (ZPL) -----------------------------------------
// Deliberately conservative: ASCII only, explicit width/height/media sensor,
// a visible frame and a QR code. Producing this label successfully is the
// physical proof required before the profile is marked "verified".

const ascii = (s, max = 48) => String(s ?? '')
  .replace(/[\x00-\x1F\x7F]/g, ' ')
  .replace(/[\^~]/g, ' ') // ZPL control introducers must never appear inside ^FD field data
  .replace(/[^\x20-\x7E]/g, '?')
  .slice(0, max);

function clampInt(v, def, min, max) {
  const n = parseInt(String(v), 10);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
}

export function buildCalibrationZpl({ printerName = '', dpi = 203, width = 50, height = 30, sensor = 'gap', darkness = 10, offsetX = 0, offsetY = 0, rotation = 0 } = {}) {
  const useDpi = [203, 300, 600].includes(Number(dpi)) ? Number(dpi) : 203;
  const wmm = Math.max(25, Math.min(110, Number(width) || 50));
  const hmm = Math.max(15, Math.min(200, Number(height) || 30));
  const dark = clampInt(darkness, 10, 0, 30);
  const media = sensor === 'blackmark' ? 'M' : sensor === 'continuous' ? 'N' : 'Y';
  // Same rotation/offset rules as the template encoder, so the test label is
  // proof of the *configured* orientation, not just of the protocol.
  const lay = layoutFor({ width: wmm, height: hmm }, {
    profile: { dpi: useDpi, sensor, darkness: dark, offsetX, offsetY, rotation },
  });
  const o = lay.o, d = o.d, orient = lay.orient;
  const name = ascii(printerName, 32);
  const qr = 'CCCAP-PLB-TEST';
  const qrMag = 4;
  const qrDots = 21 * qrMag; // 14-byte payload at ECC L is QR version 1 (21 modules)
  const qrSize = Math.max(10, Math.min(14, hmm - 4));
  const qrX = Math.max(2, wmm - qrSize - 2);
  const qrY = Math.max(2, hmm - qrSize - 2);
  const T = (y, sz, text) => {
    const h = Math.max(4, d(sz));
    const p = lay.place(3, y, h);
    return `^FO${p.x},${p.y}^A0${orient},${h},${h}^FD${ascii(text)}^FS`;
  };
  // Frame: axis-aligned in physical canvas space (independent of rotation).
  const fx = d(2), fy = d(2);
  const fw = Math.max(8, lay.widthDots - 2 * fx), fh = Math.max(8, lay.heightDots - 2 * fy);
  const q = lay.place(qrX, qrY, qrDots);

  const lines = [
    '^XA',
    `^PW${lay.widthDots}`,
    `^LL${lay.heightDots}`,
    '^LH0,0',
    '^CI28',
    `~SD${dark}`,
    `^MN${media}`,
    `^PO${lay.flip ? 'I' : 'N'}`,
    `^FO${fx},${fy}^GB${fw},${fh},2^FS`,
    T(2.6, 3, 'CCCAP-PLB TEST'),
    T(7.5, 2.2, 'PRN: ' + (name || 'UNNAMED')),
    T(10.7, 2.2, `SIZE: ${wmm}x${hmm}mm`),
    T(13.9, 2.2, 'SENSOR: ' + ascii(sensor, 12)),
    T(17.1, 2.2, `DARK: ${dark} ROT: ${o.rotation}`),
    T(20.3, 2.2, `OFF: ${o.dx},${o.dy} dot`),
    `^FO${q.x},${q.y}^BQ${orient},2,${qrMag}^FDLA,${qr}^FS`,
    '^XZ',
  ];
  return lines.join('\n') + '\n';
}

// TSPL twin of the calibration label: same size/sensor/density/rotation, ASCII
// only, and it must pass validateRawPayload('tspl', ...) by construction.
export function buildCalibrationTspl({ printerName = '', dpi = 203, width = 50, height = 30, sensor = 'gap', darkness = 10, offsetX = 0, offsetY = 0, rotation = 0 } = {}) {
  const useDpi = [203, 300, 600].includes(Number(dpi)) ? Number(dpi) : 203;
  const wmm = Math.max(25, Math.min(110, Number(width) || 50));
  const hmm = Math.max(15, Math.min(200, Number(height) || 30));
  const dark = clampInt(darkness, 10, 0, 30);
  const lay = layoutFor({ width: wmm, height: hmm }, {
    profile: { dpi: useDpi, sensor, darkness: dark, offsetX, offsetY, rotation },
  });
  const o = lay.o, d = o.d;
  const rot = lay.turn ? 270 : 0; // TSPL field rotation is counter-clockwise
  const sensorCmd = sensor === 'blackmark' ? 'BLINE 2 mm, 0 mm' : sensor === 'continuous' ? 'GAP 0 mm, 0 mm' : 'GAP 2 mm, 0 mm';
  const density = clampInt(Math.round(dark / 2), 5, 0, 15);
  const size = lay.turn
    ? `SIZE ${hmm.toFixed(1)} mm, ${wmm.toFixed(1)} mm`
    : `SIZE ${wmm.toFixed(1)} mm, ${hmm.toFixed(1)} mm`;
  const qr = 'CCCAP-PLB-TEST';
  const qrMag = 4;
  const qrDots = 21 * qrMag;
  const qrSize = Math.max(10, Math.min(14, hmm - 4));
  const qrX = Math.max(2, wmm - qrSize - 2);
  const qrY = Math.max(2, hmm - qrSize - 2);
  const T = (y, text) => {
    const p = lay.place(3, y, 24); // TSPL built-in font "3" is 24 dots tall
    return `TEXT ${p.x},${p.y},"3",${rot},1,1,"${ascii(text).replace(/"/g, "'")}"`;
  };
  const fx = d(2), fy = d(2);
  const fw = Math.max(8, lay.widthDots - 2 * fx), fh = Math.max(8, lay.heightDots - 2 * fy);
  const q = lay.place(qrX, qrY, qrDots);

  const lines = [
    size,
    sensorCmd,
    `DIRECTION ${lay.flip ? 0 : 1}`,
    `DENSITY ${density}`,
    'CLS',
    `BOX ${fx},${fy},${fx + fw},${fy + fh},2`,
    T(2.6, 'CCCAP-PLB TEST'),
    T(7.5, 'PRN: ' + (ascii(printerName, 32) || 'UNNAMED')),
    T(10.7, `SIZE: ${wmm}x${hmm}mm`),
    T(13.9, 'SENSOR: ' + ascii(sensor, 12)),
    T(17.1, `DARK: ${dark} ROT: ${o.rotation}`),
    T(20.3, `OFF: ${o.dx},${o.dy} dot`),
    `QRCODE ${q.x},${q.y},L,${qrMag},A,${rot},"${qr}"`,
    'PRINT 1,1',
  ];
  return lines.join('\n') + '\n';
}
