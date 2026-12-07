'use strict';

// Runtime-config validation for server-managed print agent config (v1.30.0).
// Pure Node module (no Electron) so it can be unit-tested with `node --test`.
// The agent treats this as the final gate: ANY error rejects the whole config
// and the previously applied runtime config keeps working (fail-safe).
//
// Config shape (same as agent.json "zplPrinters" + "bartender"):
//   { zplPrinters: { "<printerId>": "host:port" },
//     bartender: { enabled, exe, templates: [{name, btw, printer?}], dataDir, args } }

const fs = require('fs');
const path = require('path');

const MAX_TEMPLATES = 50;
const MAX_ZPL_PRINTERS = 50;
const MAX_STRING = 300;
const MAX_ARGS = 12;
const PLACEHOLDERS = ['{template}', '{csv}', '{printer}'];
// Same address format printRaw() parses today: host:port, no slash/colon in host.
const ZPL_ADDR_RE = /^([^:/]+):(\d+)$/;
const HOST_RE = /^[A-Za-z0-9._-]+$/;

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function err(errors, field, message) { errors.push({ field, message }); }

function insideDir(realTarget, realDir) {
  const rel = path.relative(realDir, realTarget);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function existingRealDir(dir) {
  try { return fs.realpathSync(dir); } catch (e) { return null; }
}

function defaultAllowedExeDirs() {
  const dirs = [];
  if (process.env.ProgramFiles) dirs.push(process.env.ProgramFiles);
  if (process.env['ProgramFiles(x86)']) dirs.push(process.env['ProgramFiles(x86)']);
  return dirs;
}

function isPrivateHost(host) {
  // Hostname (not a dotted IPv4): cannot judge locally, do not warn.
  const m = String(host).match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return true;
  const a = Number(m[1]);
  const b = Number(m[2]);
  const c = Number(m[3]);
  const d = Number(m[4]);
  if ([a, b, c, d].some((n) => n > 255)) return true; // malformed; let the OS reject it
  return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function validateZplPrinters(raw, errors, warnings, normalized) {
  if (raw === undefined || raw === null) return;
  if (!isPlainObject(raw)) {
    err(errors, 'zplPrinters', '网络直发地址必须是对象（打印机ID → "IP:端口"）');
    return;
  }
  const keys = Object.keys(raw);
  if (keys.length > MAX_ZPL_PRINTERS) {
    err(errors, 'zplPrinters', `网络直发地址最多 ${MAX_ZPL_PRINTERS} 条`);
  }
  for (const id of keys) {
    const printerId = String(id).trim();
    const value = raw[id];
    if (!printerId || printerId.length > 200) {
      err(errors, `zplPrinters.${id || '?'}`, '打印机ID必须非空且不超过 200 字');
      continue;
    }
    if (typeof value !== 'string') {
      err(errors, `zplPrinters.${printerId}`, '地址必须是文本（格式 "IP:端口"，如 192.168.1.50:9100）');
      continue;
    }
    const addr = value.trim();
    const m = addr.match(ZPL_ADDR_RE);
    if (!m || !HOST_RE.test(m[1])) {
      err(errors, `zplPrinters.${printerId}`, '地址格式必须为 "IP:端口"（如 192.168.1.50:9100），主机名不能含冒号或斜杠');
      continue;
    }
    const port = parseInt(m[2], 10);
    if (!(port >= 1 && port <= 65535)) {
      err(errors, `zplPrinters.${printerId}`, '端口必须在 1–65535 之间');
      continue;
    }
    if (!isPrivateHost(m[1])) {
      warnings.push({ field: `zplPrinters.${printerId}`, message: `地址 ${m[1]} 不在常见内网段，请确认不是公网地址` });
    }
    normalized.zplPrinters[printerId] = addr;
  }
}

function validateExe(exe, allowedDirs, errors) {
  if (!path.isAbsolute(exe)) {
    err(errors, 'bartender.exe', 'exe 必须是完整绝对路径（如 C:\\Program Files\\Seagull\\BarTender Suite\\BarTender.exe）');
    return;
  }
  let st;
  try { st = fs.statSync(exe); } catch (e) {
    err(errors, 'bartender.exe', `exe 不存在或无法访问：${exe}`);
    return;
  }
  if (!st.isFile()) {
    err(errors, 'bartender.exe', `exe 路径不是文件：${exe}`);
    return;
  }
  if (process.platform === 'win32' && path.extname(exe).toLowerCase() !== '.exe') {
    err(errors, 'bartender.exe', 'exe 必须以 .exe 结尾');
    return;
  }
  let real;
  try { real = fs.realpathSync(exe); } catch (e) { real = exe; }
  const dirs = Array.isArray(allowedDirs) ? allowedDirs : [];
  const okDir = dirs.some((dir) => {
    const rd = existingRealDir(dir);
    return !!rd && insideDir(real, rd);
  });
  if (!okDir) {
    err(errors, 'bartender.exe',
      `exe 必须位于允许目录内（${dirs.join(' / ') || '无'}）。如 BarTender 装在其它位置，请先在该电脑的 agent.json 用 allowedExeDirs 添加目录`);
  }
}

function validateTemplates(raw, errors, normalized) {
  if (raw === undefined || raw === null) return;
  if (!Array.isArray(raw)) {
    err(errors, 'bartender.templates', '模板清单必须是数组');
    return;
  }
  if (raw.length > MAX_TEMPLATES) {
    err(errors, 'bartender.templates', `模板最多 ${MAX_TEMPLATES} 个`);
    return;
  }
  const seen = new Set();
  raw.forEach((t, i) => {
    const field = `bartender.templates[${i}]`;
    if (!isPlainObject(t)) {
      err(errors, field, '模板项必须是对象 { name, btw, printer? }');
      return;
    }
    const name = typeof t.name === 'string' ? t.name.trim() : '';
    if (!name || name.length > MAX_STRING) {
      err(errors, `${field}.name`, '模板名称必须非空且不超过 300 字');
      return;
    }
    if (seen.has(name)) {
      err(errors, `${field}.name`, `模板名称重复：${name}（名称用于打印时选择模板，必须唯一）`);
      return;
    }
    seen.add(name);
    const btw = typeof t.btw === 'string' ? t.btw.trim() : '';
    if (!btw || btw.length > MAX_STRING || !path.isAbsolute(btw)) {
      err(errors, `${field}.btw`, '模板文件必须是完整绝对路径（如 C:\\BarTender\\label.btw）');
      return;
    }
    if (path.extname(btw).toLowerCase() !== '.btw') {
      err(errors, `${field}.btw`, '模板文件必须以 .btw 结尾（BarTender 模板格式）');
      return;
    }
    let st;
    try { st = fs.statSync(btw); } catch (e) {
      err(errors, `${field}.btw`, `模板文件不存在：${btw}`);
      return;
    }
    if (!st.isFile()) {
      err(errors, `${field}.btw`, `模板路径不是文件：${btw}`);
      return;
    }
    let printer = '';
    if (t.printer !== undefined && t.printer !== null) {
      if (typeof t.printer !== 'string' || t.printer.length > MAX_STRING) {
        err(errors, `${field}.printer`, '绑定打印机必须是不超过 300 字的文本（可留空）');
        return;
      }
      printer = t.printer.trim();
    }
    normalized.bartender.templates.push({ name, btw, printer });
  });
}

function validateArgs(raw, errors) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) {
    err(errors, 'bartender.args', '高级参数必须是数组（每个元素一个命令行参数）');
    return null;
  }
  if (!raw.length) return null;
  if (raw.length > MAX_ARGS) {
    err(errors, 'bartender.args', `高级参数最多 ${MAX_ARGS} 项`);
    return null;
  }
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const field = `bartender.args[${i}]`;
    if (typeof raw[i] !== 'string' || !raw[i].trim()) {
      err(errors, field, '参数必须是非空文本');
      continue;
    }
    const s = raw[i].trim();
    if (s.length > MAX_STRING) {
      err(errors, field, '参数过长（最多 300 字）');
      continue;
    }
    if (/[\r\n]/.test(s)) {
      err(errors, field, '参数不能包含换行');
      continue;
    }
    let rest = s;
    for (const ph of PLACEHOLDERS) rest = rest.split(ph).join('');
    if (/\{[^}]*\}/.test(rest)) {
      err(errors, field, `只允许占位符 ${PLACEHOLDERS.join(' ')}，其它 {…} 会被当作无效占位符`);
      continue;
    }
    out.push(s);
  }
  return out.length ? out : null;
}

function validateDataDir(raw, errors, normalized) {
  if (raw === undefined || raw === null) return;
  if (typeof raw !== 'string' || raw.length > MAX_STRING) {
    err(errors, 'bartender.dataDir', '数据目录必须是不超过 300 字的文本（可留空，留空用系统临时目录）');
    return;
  }
  const dir = raw.trim();
  if (!dir) return;
  if (!path.isAbsolute(dir)) {
    err(errors, 'bartender.dataDir', '数据目录必须是完整绝对路径（可留空）');
    return;
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
  } catch (e) {
    err(errors, 'bartender.dataDir', `数据目录不可写：${dir}`);
    return;
  }
  normalized.bartender.dataDir = dir;
}

function validateBartender(raw, opts, errors, warnings, normalized) {
  if (raw === undefined || raw === null) return;
  if (!isPlainObject(raw)) {
    err(errors, 'bartender', 'BarTender 配置必须是对象');
    return;
  }
  let enabled = false;
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== 'boolean') {
      err(errors, 'bartender.enabled', '启用开关必须为 true 或 false');
      return;
    }
    enabled = raw.enabled;
  }
  normalized.bartender.enabled = enabled;

  if (!enabled) {
    // Disabled: keep the rest as plain normalized values without filesystem checks,
    // so a profile saved before BarTender is installed survives a save round-trip
    // (enable later = re-validate against the real filesystem at that point).
    if (typeof raw.exe === 'string') normalized.bartender.exe = raw.exe.trim().slice(0, MAX_STRING);
    if (typeof raw.dataDir === 'string') normalized.bartender.dataDir = raw.dataDir.trim().slice(0, MAX_STRING);
    if (Array.isArray(raw.templates)) {
      normalized.bartender.templates = raw.templates
        .slice(0, MAX_TEMPLATES)
        .filter((t) => t && typeof t === 'object' && !Array.isArray(t))
        .map((t) => ({
          name: String(t.name ?? '').trim().slice(0, MAX_STRING),
          btw: String(t.btw ?? '').trim().slice(0, MAX_STRING),
          printer: String(t.printer ?? '').trim().slice(0, MAX_STRING),
        }));
    }
    if (Array.isArray(raw.args) && raw.args.length) {
      normalized.bartender.args = raw.args
        .slice(0, MAX_ARGS)
        .filter((a) => typeof a === 'string' && a.trim())
        .map((a) => a.trim().slice(0, MAX_STRING));
    }
    return;
  }

  const exe = typeof raw.exe === 'string' ? raw.exe.trim() : '';
  if (!exe) {
    err(errors, 'bartender.exe', '启用 BarTender 时必须填写 exe 完整路径');
  } else {
    normalized.bartender.exe = exe;
    const allowedDirs = Array.isArray(opts.allowedExeDirs) && opts.allowedExeDirs.length
      ? opts.allowedExeDirs
      : defaultAllowedExeDirs();
    validateExe(exe, allowedDirs, errors);
  }

  validateTemplates(raw.templates, errors, normalized);
  if (normalized.bartender.templates.length === 0 && !(Array.isArray(raw.templates) && raw.templates.length)) {
    warnings.push({ field: 'bartender.templates', message: 'BarTender 已启用但没有任何模板，打印中心的 BarTender 渠道将没有可选模板' });
  }

  validateDataDir(raw.dataDir, errors, normalized);
  normalized.bartender.args = validateArgs(raw.args, errors);
}

function validateRuntimeConfig(input, opts = {}) {
  const errors = [];
  const warnings = [];
  const normalized = {
    zplPrinters: {},
    bartender: { enabled: false, exe: '', templates: [], dataDir: '', args: null },
  };
  try {
    if (!isPlainObject(input)) {
      err(errors, 'config', '配置必须是对象');
      return { ok: false, errors, warnings, normalized };
    }
    validateZplPrinters(input.zplPrinters, errors, warnings, normalized);
    validateBartender(input.bartender, opts, errors, warnings, normalized);
  } catch (e) {
    // Never crash the agent on a malformed config: treat as a rejected config.
    err(errors, 'config', `配置校验异常：${e.message}`);
  }
  return { ok: errors.length === 0, errors, warnings, normalized };
}

module.exports = {
  MAX_TEMPLATES,
  MAX_ZPL_PRINTERS,
  MAX_STRING,
  MAX_ARGS,
  PLACEHOLDERS,
  validateRuntimeConfig,
};
