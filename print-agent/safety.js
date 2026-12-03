'use strict';

// Agent-side safety gate (defence in depth). The server already validates a raw
// print request before queueing it, but the agent must not trust history: it only
// sends raw bytes when the *currently pushed* profile says the protocol was
// explicitly confirmed and matches the printer's command family. Any doubt means
// "do not send" — a mismatched stream can leave a thermal printer jammed waiting
// for bytes it will never understand.

const MAX_RAW_BYTES = 2 * 1024 * 1024;
const RAW_PROTOCOLS = new Set(['zpl', 'tspl']);

const reject = (error) => ({ ok: false, error });

function count(hay, needle) {
  let n = 0;
  let i = -1;
  while ((i = hay.indexOf(needle, i + 1)) !== -1) n++;
  return n;
}

function validateRawPayload(protocol, payload) {
  if (!RAW_PROTOCOLS.has(protocol)) return reject(`不支持的直发协议：${protocol}`);
  const s = String(payload == null ? '' : payload);
  if (!s.trim()) return reject('原始指令内容为空');
  if (s.includes('\0')) return reject('原始指令包含 NUL 字节，已拒绝发送');
  if (Buffer.byteLength(s, 'utf8') > MAX_RAW_BYTES) return reject('原始指令超过 2MB 上限，已拒绝发送');
  if (protocol === 'zpl') {
    const t = s.trim();
    if (!t.startsWith('^XA')) return reject('ZPL 帧不完整：必须以 ^XA 开头');
    if (!t.endsWith('^XZ')) return reject('ZPL 帧不完整：必须以 ^XZ 结尾（否则打印机会一直等待后续指令）');
    const opens = count(t, '^XA');
    const closes = count(t, '^XZ');
    if (opens < 1 || opens !== closes) return reject(`ZPL 帧不完整：^XA ${opens} 次 / ^XZ ${closes} 次，数量必须一致`);
    return { ok: true };
  }
  const lines = s.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (!lines.length) return reject('TSPL 内容为空');
  if (!lines.some(l => /^SIZE\s+\d/i.test(l))) return reject('TSPL 帧不完整：缺少 SIZE 指令');
  if (!/^PRINT(\s+\d+(\s*,\s*\d+)?)?$/i.test(lines[lines.length - 1])) {
    return reject('TSPL 帧不完整：最后一行必须是 PRINT（否则打印机会一直等待后续指令）');
  }
  return { ok: true };
}

function checkRawSendAllowed({ printerId, protocol, profile }) {
  if (!RAW_PROTOCOLS.has(protocol)) return reject(`不支持的直发协议：${protocol}`);
  if (!printerId) return reject('直发原始指令必须指定打印机');
  if (!profile) {
    return reject('服务端尚未下发这台打印机的协议档案（代理刚重连或服务端版本过旧），已拒绝发送原始指令；请重新连接后再试');
  }
  if (!profile.confirmed) {
    return reject('这台打印机的协议尚未在服务端「打印 → 打印设备」确认，已拒绝发送原始指令');
  }
  if (String(profile.protocol || '') !== protocol) {
    return reject(`协议档案为「${profile.protocol || '未设置'}」，与本次 ${protocol.toUpperCase()} 不一致，已拒绝发送`);
  }
  if (protocol === 'zpl' && profile.family !== 'zpl') {
    return reject(`打印机品牌家族为「${profile.family || 'unknown'}」，不允许 ZPL 直发（可能卡死打印机），已拒绝发送`);
  }
  if (protocol === 'tspl' && profile.family !== 'tspl') {
    return reject(`打印机品牌家族为「${profile.family || 'unknown'}」，不允许 TSPL 直发（可能卡死打印机），已拒绝发送`);
  }
  return { ok: true };
}

module.exports = { MAX_RAW_BYTES, RAW_PROTOCOLS, validateRawPayload, checkRawSendAllowed };
