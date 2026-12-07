// Structural validation for print agent runtime config (v1.30.0, print config center).
// The server only checks shape / size / type before persisting — filesystem facts
// (exe & .btw existence, Program Files whitelist, dataDir writability) are decided
// by the agent (print-agent/config-validate.js is the final gate).
//
// Shape:
//   { zplPrinters: { "<printerId>": "host:port" },
//     bartender: { enabled, exe, templates: [{name, btw, printer?}], dataDir, args } }

const MAX_TEMPLATES = 50;
const MAX_ZPL_PRINTERS = 50;
const MAX_STRING = 300;
const MAX_ARGS = 12;
const PLACEHOLDERS = ['{template}', '{csv}', '{printer}'];
// Same address format the agent's printRaw() parses: host:port, no slash/colon in host.
const ZPL_ADDR_RE = /^([^:/\s]+):(\d+)$/;
const HOST_RE = /^[A-Za-z0-9._-]+$/;
const WIN_ABS_RE = /^[a-zA-Z]:[\\/]/;
const UNC_RE = /^\\\\[^\\/]+[\\/][^\\/]+/;

function isAbsPath(p) {
  return p.startsWith('/') || WIN_ABS_RE.test(p) || UNC_RE.test(p);
}

export function validateAgentConfigShape(input) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    err('config', '配置必须是对象');
    return { ok: false, errors };
  }

  // ---- zplPrinters -------------------------------------------------------
  const zpl = input.zplPrinters;
  if (zpl !== undefined && zpl !== null) {
    if (typeof zpl !== 'object' || Array.isArray(zpl)) {
      err('zplPrinters', '网络直发地址必须是对象（打印机ID → "IP:端口"）');
    } else {
      const keys = Object.keys(zpl);
      if (keys.length > MAX_ZPL_PRINTERS) err('zplPrinters', `网络直发地址最多 ${MAX_ZPL_PRINTERS} 条`);
      for (const rawKey of keys) {
        const id = String(rawKey).trim();
        const f = `zplPrinters.${id || '?'}`;
        const v = zpl[rawKey];
        if (!id || id.length > 200) { err(f, '打印机ID必须非空且不超过 200 字'); continue; }
        if (typeof v !== 'string') { err(f, '地址必须是文本（格式 "IP:端口"，如 192.168.1.50:9100）'); continue; }
        const m = v.trim().match(ZPL_ADDR_RE);
        if (!m || !HOST_RE.test(m[1])) {
          err(f, '地址格式必须为 "IP:端口"（如 192.168.1.50:9100），主机名不能含冒号或斜杠');
          continue;
        }
        const port = parseInt(m[2], 10);
        if (!(port >= 1 && port <= 65535)) err(f, '端口必须在 1–65535 之间');
      }
    }
  }

  // ---- bartender ---------------------------------------------------------
  const bt = input.bartender;
  if (bt !== undefined && bt !== null) {
    if (typeof bt !== 'object' || Array.isArray(bt)) {
      err('bartender', 'BarTender 配置必须是对象');
    } else {
      const enabled = bt.enabled === true;
      if (bt.enabled !== undefined && typeof bt.enabled !== 'boolean') {
        err('bartender.enabled', '启用开关必须为 true 或 false');
      }
      if (bt.exe !== undefined && bt.exe !== null && typeof bt.exe !== 'string') {
        err('bartender.exe', 'exe 必须是文本');
      } else if (enabled) {
        const exe = typeof bt.exe === 'string' ? bt.exe.trim() : '';
        if (!exe) err('bartender.exe', '启用 BarTender 时必须填写 exe 完整路径');
        else if (exe.length > MAX_STRING) err('bartender.exe', `exe 路径过长（最多 ${MAX_STRING} 字）`);
        else if (!isAbsPath(exe)) err('bartender.exe', 'exe 必须是完整绝对路径（如 C:\\Program Files\\Seagull\\BarTender Suite\\BarTender.exe）');
      }

      const tpl = bt.templates;
      if (tpl !== undefined && tpl !== null) {
        if (!Array.isArray(tpl)) {
          err('bartender.templates', '模板清单必须是数组');
        } else if (tpl.length > MAX_TEMPLATES) {
          err('bartender.templates', `模板最多 ${MAX_TEMPLATES} 个`);
        } else {
          const seen = new Set();
          tpl.forEach((t, i) => {
            const f = `bartender.templates[${i}]`;
            if (!t || typeof t !== 'object' || Array.isArray(t)) { err(f, '模板项必须是对象 { name, btw, printer? }'); return; }
            const name = typeof t.name === 'string' ? t.name.trim() : '';
            if (!name || name.length > MAX_STRING) { err(`${f}.name`, '模板名称必须非空且不超过 300 字'); return; }
            if (seen.has(name)) { err(`${f}.name`, `模板名称重复：${name}（名称用于打印时选择模板，必须唯一）`); return; }
            seen.add(name);
            const btw = typeof t.btw === 'string' ? t.btw.trim() : '';
            if (!btw || btw.length > MAX_STRING) err(`${f}.btw`, '模板文件路径必须非空且不超过 300 字');
            else if (!isAbsPath(btw)) err(`${f}.btw`, '模板文件必须是完整绝对路径（如 C:\\BarTender\\label.btw）');
            else if (!/\.btw$/i.test(btw)) err(`${f}.btw`, '模板文件必须以 .btw 结尾（BarTender 模板格式）');
            else if (t.printer !== undefined && t.printer !== null && typeof t.printer !== 'string') {
              err(`${f}.printer`, '绑定打印机必须是文本（可留空）');
            }
          });
        }
      }

      if (bt.dataDir !== undefined && bt.dataDir !== null) {
        if (typeof bt.dataDir !== 'string') err('bartender.dataDir', '数据目录必须是文本（可留空，留空用系统临时目录）');
        else if (bt.dataDir.length > MAX_STRING) err('bartender.dataDir', '数据目录过长（最多 300 字）');
        else if (bt.dataDir.trim() && !isAbsPath(bt.dataDir.trim())) {
          err('bartender.dataDir', '数据目录必须是完整绝对路径（可留空）');
        }
      }

      if (bt.args !== undefined && bt.args !== null) {
        if (!Array.isArray(bt.args)) err('bartender.args', '高级参数必须是数组（每个元素一个命令行参数）');
        else if (bt.args.length > MAX_ARGS) err('bartender.args', `高级参数最多 ${MAX_ARGS} 项`);
        else bt.args.forEach((a, i) => {
          const f = `bartender.args[${i}]`;
          if (typeof a !== 'string' || !a.trim()) { err(f, '参数必须是非空文本'); return; }
          if (a.trim().length > MAX_STRING) { err(f, '参数过长（最多 300 字）'); return; }
          if (/[\r\n]/.test(a)) { err(f, '参数不能包含换行'); return; }
          let rest = a;
          for (const ph of PLACEHOLDERS) rest = rest.split(ph).join('');
          if (/\{[^}]*\}/.test(rest)) err(f, `只允许占位符 ${PLACEHOLDERS.join(' ')}，其它 {…} 会被当作无效占位符`);
        });
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export const AGENT_CONFIG_LIMITS = { MAX_TEMPLATES, MAX_ZPL_PRINTERS, MAX_STRING, MAX_ARGS, PLACEHOLDERS };
