import { run, get, all, tx } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit, requireRole, adminOnly } from '../middleware/permissions.js';
import { getSetting } from '../db/settings.js';
import { clearSettingsCache } from '../db/settings.js';
import { writeAudit } from '../lib/audit.js';
import { renderHtml, renderZpl, renderTspl, previewItems } from '../services/label-render.js';
import { detectPrinterBrand, validateRawTransport, validateRawPayload } from '../services/printer-safety.js';
import { validateAgentConfigShape } from '../services/agent-config-schema.js';
import { localLaunchInfo, launchLocalAgent, ensureAgentToken } from '../services/print-agent-launcher.js';
import crypto from 'crypto';

const notOperator = requireRole('admin', 'editor', 'viewer');

let warned = false;
export function checkPrintAgentToken(token) {
  const expected = getSetting('print.agent_token', '');
  if (!expected) {
    if (!warned) { warned = true; console.warn('[print] 未配置 print.agent_token，已拒绝代理连接与状态回调（请先在系统设置中配置打印代理令牌）'); }
    return { ok: false, unconfigured: true };
  }
  const a = Buffer.from(String(token || '')), b = Buffer.from(expected);
  return { ok: a.length === b.length && crypto.timingSafeEqual(a, b) };
}

const STALE_QUEUED_MS = 120 * 1000;
const WS_HEARTBEAT_MS = 30 * 1000;

function parseUtcMs(ts) {
  if (!ts) return NaN;
  const s = String(ts).trim();
  if (!s) return NaN;
  return Date.parse(s.includes('T') ? s : s.replace(' ', 'T') + 'Z');
}

export function registerPrintAgentWs(fastify) {
  if (!fastify.printAgents) fastify.printAgents = new Map();

  // 服务端 WebSocket 心跳：定期清理电脑休眠/断网残留的半开僵尸连接，防止打印任务发进黑洞
  const hbTimer = setInterval(() => {
    for (const [id, meta] of [...fastify.printAgents.entries()]) {
      if (!isOpen(meta.socket) || !meta.alive) {
        fastify.printAgents.delete(id);
        try { meta.socket?.terminate?.(); } catch {}
        continue;
      }
      meta.alive = false;
      try { meta.socket?.ping?.(); } catch {}
    }
  }, WS_HEARTBEAT_MS);
  hbTimer.unref?.();

  fastify.addHook('onClose', async () => {
    clearInterval(hbTimer);
    for (const meta of fastify.printAgents.values()) {
      try { meta.socket?.terminate?.(); } catch {}
    }
    fastify.printAgents.clear();
  });

  fastify.get('/ws/print-agent', { websocket: true }, (socket, req) => {
    const authHdr = String(req.headers?.authorization || '');
    let token = authHdr.startsWith('Bearer ') ? authHdr.slice(7).trim() : '';
    let agentId = String(req.headers?.['x-agent-id'] || '').trim();
    try {
      const u = new URL(req.url, 'http://localhost');
      if (!token) token = u.searchParams.get('token') || '';
      if (!agentId) agentId = u.searchParams.get('agentId') || '';
    } catch {}
    if (!checkPrintAgentToken(token).ok) { try { socket.close(4001, 'unauthorized'); } catch {} return; }
    const meta = { agentId: agentId || crypto.randomUUID(), name: '', printers: [], transports: ['driver'], bartenderTemplates: [], socket, alive: true, registered: false };
    fastify.printAgents.set(meta.agentId, meta);
    socket.on('pong', () => { meta.alive = true; });
    socket.on('message', (data) => {
      meta.alive = true;
      try {
        const m = JSON.parse(data.toString());
        handleAgentMessage(fastify, meta, m);
      } catch {}
    });
    socket.on('close', () => {
      if (fastify.printAgents.get(meta.agentId) === meta) fastify.printAgents.delete(meta.agentId);
    });
  });
}

const isOpen = (s) => s && s.readyState === 1;

// v1.30.10（D1，第三批打印可靠性整改）：就绪 = socket 已打开且已完成 register 上报能力。
// 刚握手尚未 register 的代理 meta.registered=false，不得被派发/展示/改派；旧测试手工构造的 meta
// 无 registered 字段时按已就绪对待（meta.registered !== false）。
const isReady = (meta) => !!(meta && isOpen(meta.socket) && meta.registered !== false);

function numOrNull(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// ---------------------------------------------------------------------------
// 打印设备协议档案（v1.22 安全地基）
// ---------------------------------------------------------------------------

// 代理注册时把系统打印机清单落库。已有档案不覆盖管理员确认结果；
// 但若检测到的品牌家族发生变化（换了机器/驱动），强制降级为未确认并要求重新确认。
export function syncDiscoveredPrinters(agentId, printers, rawTargets) {
  const aid = String(agentId || '').trim();
  if (!aid) return 0;
  const targetMap = new Map();
  for (const t of (Array.isArray(rawTargets) ? rawTargets : [])) {
    if (t && typeof t === 'object' && t.id) targetMap.set(String(t.id), String(t.address || ''));
    else if (t) targetMap.set(String(t), '');
  }
  let n = 0;
  for (const p of (Array.isArray(printers) ? printers : [])) {
    const printerName = String(p?.id ?? p?.name ?? '').trim();
    if (!printerName || printerName.length > 200) continue;
    const displayName = String(p?.name ?? p?.displayName ?? printerName).slice(0, 200);
    const description = String(p?.description ?? '').slice(0, 500);
    const rawTarget = targetMap.get(printerName) || null;
    const det = detectPrinterBrand(printerName, displayName, description, rawTarget || '');
    const prev = get('SELECT * FROM print_printer WHERE agent_id=? AND printer_name=?', [aid, printerName]);
    if (!prev) {
      run(`INSERT INTO print_printer (agent_id,printer_name,display_name,description,raw_target,brand,brand_label,family,protocol,created_at,updated_at)
           VALUES (?,?,?,?,?,?,?,?,'driver',datetime('now'),datetime('now'))`,
        [aid, printerName, displayName, description, rawTarget, det.brand, det.brandLabel, det.family]);
    } else if (prev.confirmed_at && det.family !== prev.family) {
      run(`UPDATE print_printer SET display_name=?,description=?,raw_target=?,brand=?,brand_label=?,family=?,protocol='driver',confirmed_at=NULL,confirmed_by=NULL,verified_at=NULL,updated_at=datetime('now') WHERE agent_id=? AND printer_name=?`,
        [displayName, description, rawTarget, det.brand, det.brandLabel, det.family, aid, printerName]);
    } else {
      run(`UPDATE print_printer SET display_name=?,description=?,raw_target=?,brand=?,brand_label=?,family=?,updated_at=datetime('now') WHERE agent_id=? AND printer_name=?`,
        [displayName, description, rawTarget, det.brand, det.brandLabel, det.family, aid, printerName]);
    }
    n++;
  }
  return n;
}

// v1.30.3（B4/P2-09）：代理实时上报的直发目标同步进档案表 raw_target。
// register 路径由 syncDiscoveredPrinters 覆盖；这里补「网页配置中心改了 zplPrinters → 代理 ack」
// 的路径——不同步的话，直发闸门（validateRawTransport 的 raw_target 检查）会拿旧地址/旧状态判断。
// 只更新已建档且出现在实时目标里的行；不为未建档目标凭空建档（档案由 register 建），
// 地址为空也如实写入空串（闸门按「未配置网络直发地址」拒绝，代理端同样发不出）。
// v1.30.7（P2-12）：opts.authoritative=true 表示 rawTargets 是代理当前生效的完整权威清单
// （ack ok:true 时携带）；此时清单外已建档的 raw_target 一并置空，防止撤销全部直发目标后
// 档案仍留旧地址让闸门放行。不带该选项（旧调用/旧代理未上报字段）时保持原行为不清旧值。
export function syncRawTargets(agentId, rawTargets, opts = {}) {
  const aid = String(agentId || '').trim();
  if (!aid) return 0;
  if (!Array.isArray(rawTargets)) return 0;
  const authoritative = opts?.authoritative === true;
  const map = new Map();
  for (const t of rawTargets) {
    if (t && typeof t === 'object' && t.id) map.set(String(t.id), String(t.address || ''));
    else if (t) map.set(String(t), '');
  }
  let n = 0;
  for (const [name, addr] of map) {
    const row = get('SELECT raw_target FROM print_printer WHERE agent_id=? AND printer_name=?', [aid, name]);
    if (!row) continue;
    if (String(row.raw_target || '') === addr) continue;
    run("UPDATE print_printer SET raw_target=?, updated_at=datetime('now') WHERE agent_id=? AND printer_name=?", [addr, aid, name]);
    n++;
  }
  if (authoritative) {
    for (const row of all('SELECT printer_name, raw_target FROM print_printer WHERE agent_id=?', [aid])) {
      if (map.has(row.printer_name)) continue;
      if (String(row.raw_target || '') === '') continue;
      run("UPDATE print_printer SET raw_target='', updated_at=datetime('now') WHERE agent_id=? AND printer_name=?", [aid, row.printer_name]);
      n++;
    }
  }
  return n;
}

// 把该代理名下所有打印机的协议档案实时下发；代理侧只认当前下发的档案（未收到即拒发）。
export function pushPrinterProfiles(fastify, agentId) {
  const meta = fastify?.printAgents?.get?.(agentId);
  if (!meta || !isOpen(meta.socket)) return false;
  const profiles = {};
  for (const r of all('SELECT * FROM print_printer WHERE agent_id=?', [agentId])) {
    profiles[r.printer_name] = {
      protocol: r.protocol || 'driver',
      family: r.family || 'unknown',
      brand: r.brand || 'unknown',
      confirmed: !!r.confirmed_at,
      verified: !!r.verified_at,
      sensor: r.sensor || 'gap',
      dpi: r.dpi || 203,
      darkness: r.darkness ?? 10,
      offsetX: r.offset_x_mm || 0,
      offsetY: r.offset_y_mm || 0,
      rotation: r.rotation || 0,
    };
  }
  try { meta.socket.send(JSON.stringify({ type: 'profiles', profiles })); } catch { return false; }
  return true;
}

// ---------------------------------------------------------------------------
// v1.30.0 打印代理配置中心：WS 消息处理 + 服务端权威运行时配置
// ---------------------------------------------------------------------------
const CONFIG_HISTORY_KEEP = 20;

function parseRuntimeConfigJson(json) {
  try {
    const v = JSON.parse(json || '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch { return {}; }
}

// 首次见到支持远程配置（configApi>=2）的代理：建一行 source='local' 的基线，
// config_json 仅快照其当前 runtime 供网页展示，不改变代理行为。
function ensureAgentConfigRow(agentId, runtimeSnapshot) {
  const existing = get('SELECT agent_id FROM print_agent_config WHERE agent_id=?', [agentId]);
  if (existing) return;
  const snapshot = runtimeSnapshot && typeof runtimeSnapshot === 'object' && !Array.isArray(runtimeSnapshot)
    ? runtimeSnapshot : {};
  run("INSERT INTO print_agent_config (agent_id, source, config_json, version, applied_version, updated_at) VALUES (?, 'local', ?, 0, 0, datetime('now'))",
    [agentId, JSON.stringify(snapshot).slice(0, 20000)]);
}

function configHistoryList(agentId) {
  return all('SELECT version, saved_by, saved_at FROM print_agent_config_history WHERE agent_id=? ORDER BY version DESC LIMIT ?', [agentId, CONFIG_HISTORY_KEEP]);
}

// 保存/导入/回滚共用：version 单调 +1，写历史并修剪到最近 20 版。
function storeAgentConfig(agentId, config, req, source = 'server') {
  const row = get('SELECT version FROM print_agent_config WHERE agent_id=?', [agentId]);
  const version = (row ? Number(row.version) || 0 : 0) + 1;
  const json = JSON.stringify(config);
  const by = req?.user?.username || '';
  if (row) {
    run("UPDATE print_agent_config SET source=?, config_json=?, version=?, updated_by=?, updated_at=datetime('now'), ack_error=NULL WHERE agent_id=?",
      [source, json, version, by, agentId]);
  } else {
    run("INSERT INTO print_agent_config (agent_id, source, config_json, version, applied_version, updated_by, updated_at) VALUES (?,?,?,?,0,?,datetime('now'))",
      [agentId, source, json, version, by]);
  }
  run("INSERT INTO print_agent_config_history (agent_id, version, config_json, saved_by, saved_at) VALUES (?,?,?,?,datetime('now'))",
    [agentId, version, json, by]);
  run('DELETE FROM print_agent_config_history WHERE agent_id=? AND version NOT IN (SELECT version FROM print_agent_config_history WHERE agent_id=? ORDER BY version DESC LIMIT ?)',
    [agentId, agentId, CONFIG_HISTORY_KEEP]);
  return version;
}

// 向在线代理下发当前权威配置。返回 { sent, reason }：
//   offline / agent-too-old / remote-disabled / no-config / local-mode / send-failed
// source='local' 时，仅当代理仍持着上次的远程配置（进程未重启、仅重连）才发 useLocal 恢复。
export function pushAgentConfig(fastify, agentId) {
  const meta = fastify?.printAgents?.get?.(agentId);
  if (!meta || !isOpen(meta.socket)) return { sent: false, reason: 'offline' };
  if (Number(meta.configApi || 1) < 2) return { sent: false, reason: 'agent-too-old' };
  const cs = meta.configState && typeof meta.configState === 'object' ? meta.configState : null;
  if (cs && cs.allowRemote === false) return { sent: false, reason: 'remote-disabled' };
  const row = get('SELECT * FROM print_agent_config WHERE agent_id=?', [agentId]);
  if (!row) return { sent: false, reason: 'no-config' };
  const version = Number(row.version) || 0;
  let msg;
  if (row.source === 'server') {
    msg = { type: 'agent_config', version, config: parseRuntimeConfigJson(row.config_json) };
  } else if (cs && cs.source === 'server') {
    msg = { type: 'agent_config', version, useLocal: true, config: null };
  } else {
    return { sent: false, reason: 'local-mode' };
  }
  try { meta.socket.send(JSON.stringify(msg)); return { sent: true }; } catch { return { sent: false, reason: 'send-failed' }; }
}

function handleConfigAck(fastify, meta, m) {
  const agentId = meta.agentId;
  const row = get('SELECT * FROM print_agent_config WHERE agent_id=?', [agentId]);
  if (!row) return;
  const version = Number(m.version) || 0;
  // Stale ack (a newer save already superseded this version): ignore — the
  // applied_version must only ever move forward to the row's current version.
  if (version !== (Number(row.version) || 0)) return;
  const runtime = (m.runtime && typeof m.runtime === 'object' && !Array.isArray(m.runtime)) ? m.runtime : null;
  // 能力字段随 ack 回来（代理按新配置重新计算），刷新内存 meta，避免再走一次 register 回环。
  if (Array.isArray(m.transports)) meta.transports = m.transports.slice(0, 10).map(String);
  if (Array.isArray(m.bartenderTemplates)) meta.bartenderTemplates = m.bartenderTemplates.slice(0, 50).map(String);
  if (Array.isArray(m.rawTargets)) {
    meta.rawTargets = m.rawTargets.slice(0, 50);
  }
  if (m.ok) {
    // v1.30.7（P2-12）：仅 ack 成功且携带 rawTargets 时按权威完整清单同步（含空数组清旧值）；
    // ack 失败（代理拒绝配置）或旧代理未带该字段时不动档案旧值。
    if (Array.isArray(m.rawTargets)) {
      try { syncRawTargets(agentId, meta.rawTargets, { authoritative: true }); } catch (e) { try { fastify?.log?.warn?.({ err: e }, '[print] 直发目标同步失败'); } catch {} }
    }
    run("UPDATE print_agent_config SET applied_version=?, ack_at=datetime('now'), ack_error=NULL WHERE agent_id=?", [version, agentId]);
    meta.configState = {
      ...(meta.configState || {}),
      allowRemote: meta.configState?.allowRemote !== false,
      source: row.source === 'server' ? 'server' : 'local',
      version: row.source === 'server' ? version : 0,
      runtime: runtime || meta.configState?.runtime || {},
    };
  } else {
    const errText = (Array.isArray(m.errors) ? m.errors : [])
      .slice(0, 50)
      .map(e => `${e?.field || '?'}: ${e?.message || ''}`)
      .join('；')
      .slice(0, 500) || '代理拒绝了该配置';
    run("UPDATE print_agent_config SET ack_at=datetime('now'), ack_error=? WHERE agent_id=?", [errText, agentId]);
  }
}

// 检测请求等待表：模块级单例（同一进程内共用）。不要挂在 fastify 实例上 —
// Fastify 子上下文是 Object.create(parent)，延迟赋值会写到子实例，根实例读不到。
const pendingValidates = new Map();

function getPendingValidates() {
  return pendingValidates;
}

// 向代理下发「只校验不应用」请求，5 秒超时（测试可用 PLB_CONFIG_VALIDATE_TIMEOUT_MS 缩短）。
function requestAgentValidate(fastify, meta, config) {
  const pending = getPendingValidates();
  const timeoutMs = Number(process.env.PLB_CONFIG_VALIDATE_TIMEOUT_MS) || 5000;
  return new Promise((resolve) => {
    const reqId = crypto.randomUUID();
    const timer = setTimeout(() => {
      pending.delete(reqId);
      resolve({ ok: false, timeout: true, errors: [{ field: 'agent', message: '打印代理未在 5 秒内响应检测请求，请确认代理在线后重试' }], warnings: [] });
    }, timeoutMs);
    pending.set(reqId, { resolve, timer });
    try {
      meta.socket.send(JSON.stringify({ type: 'agent_config_validate', reqId, config }));
    } catch {
      clearTimeout(timer);
      pending.delete(reqId);
      resolve({ ok: false, errors: [{ field: 'agent', message: '发送检测请求失败（代理连接可能已断开）' }], warnings: [] });
    }
  });
}

function handleValidateResult(fastify, m) {
  const pending = getPendingValidates();
  const reqId = String(m.reqId || '');
  const p = pending.get(reqId);
  if (!p) return; // 超时后迟到的结果：丢弃
  pending.delete(reqId);
  clearTimeout(p.timer);
  p.resolve({
    ok: m.ok === true,
    errors: Array.isArray(m.errors) ? m.errors.slice(0, 50) : [],
    warnings: Array.isArray(m.warnings) ? m.warnings.slice(0, 50) : [],
  });
}

// WS 消息统一入口（导出便于单测）。旧代理只会发 register/ping，未知类型忽略。
export function handleAgentMessage(fastify, meta, m) {
  if (!m || typeof m !== 'object' || !m.type) return;
  if (m.type === 'ping') return;
  if (m.type === 'register') {
    const prevId = meta.agentId;
    Object.assign(meta, {
      agentId: m.agentId || meta.agentId,
      name: m.name || meta.name,
      printers: m.printers || meta.printers,
      transports: m.transports || meta.transports,
      bartenderTemplates: Array.isArray(m.bartenderTemplates) ? m.bartenderTemplates : [],
      rawTargets: Array.isArray(m.rawTargets) ? m.rawTargets : (meta.rawTargets || []),
      configApi: Number(m.configApi) || 1,
      configState: (m.configState && typeof m.configState === 'object' && !Array.isArray(m.configState)) ? m.configState : null,
      registered: true,
    });
    if (prevId !== meta.agentId) fastify.printAgents.delete(prevId);
    fastify.printAgents.set(meta.agentId, meta);
    // 设备档案落库 + 协议下发必须先于补发积压任务：代理侧未收到档案会拒绝一切原始指令（fail-closed）。
    try { syncDiscoveredPrinters(meta.agentId, m.printers, m.rawTargets); } catch (e) { fastify.log.warn({ err: e }, '[print] 打印机档案落库失败'); }
    pushPrinterProfiles(fastify, meta.agentId);
    // v1.30.0：配置下发也必须在 redispatch 之前——代理按消息顺序同步应用配置，
    // 保证补发的打印任务一定使用最新 runtime 配置。
    if (Number(meta.configApi) >= 2) {
      try { ensureAgentConfigRow(meta.agentId, meta.configState?.runtime); } catch (e) { fastify.log.warn({ err: e }, '[print] 代理配置基线落库失败'); }
      try { pushAgentConfig(fastify, meta.agentId); } catch (e) { fastify.log.warn({ err: e }, '[print] 代理配置下发失败'); }
    }
    redispatch(fastify, meta);
    return;
  }
  if (m.type === 'agent_config_ack') { handleConfigAck(fastify, meta, m); return; }
  if (m.type === 'agent_config_validate_result') { handleValidateResult(fastify, m); return; }
}

function agentConfigView(meta, row) {
  const cs = meta?.configState && typeof meta.configState === 'object' ? meta.configState : null;
  return {
    agentId: meta?.agentId || row?.agent_id || '',
    name: meta?.name || '',
    online: !!(meta && isOpen(meta.socket)),
    configApi: meta ? (Number(meta.configApi) || 1) : null,
    remoteAllowed: cs ? cs.allowRemote !== false : null,
    transports: Array.isArray(meta?.transports) ? meta.transports : [],
    rawTargets: Array.isArray(meta?.rawTargets) ? meta.rawTargets : [],
    bartenderTemplates: Array.isArray(meta?.bartenderTemplates) ? meta.bartenderTemplates : [],
    reported: cs ? {
      source: cs.source === 'server' ? 'server' : 'local',
      version: Number(cs.version) || 0,
      runtime: cs.runtime && typeof cs.runtime === 'object' ? cs.runtime : null,
    } : null,
    stored: row ? {
      source: row.source === 'server' ? 'server' : 'local',
      version: Number(row.version) || 0,
      appliedVersion: Number(row.applied_version) || 0,
      ackAt: row.ack_at || null,
      ackError: row.ack_error || null,
      updatedBy: row.updated_by || '',
      updatedAt: row.updated_at || '',
      config: parseRuntimeConfigJson(row.config_json),
    } : null,
    history: configHistoryList(meta?.agentId || row?.agent_id || ''),
  };
}

function clampCopies(raw) {
  const n = parseInt(String(raw ?? 1), 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(500, n);
}

// 下发给代理的记录数据（BarTender 渠道写 CSV 用）：发送记录的「全部字段」，
// 每个 .btw 模板各取所需列（字段名=列名）。driver/zpl 不消费 data，带上无害。
export function trimData(items) {
  return (items || []).map(it => {
    const o = {};
    for (const [k, v] of Object.entries(it)) if (v !== null && v !== undefined) o[k] = v;
    return o;
  });
}

function buildDispatchMsg(job, printerId) {
  let data = [];
  try { data = JSON.parse(job.data_json || '[]'); } catch { /* 旧任务无快照 */ }
  const copies = clampCopies(job.copies);
  // attempt 与本次派发一一对应：代理回执必须原样带回，服务端拒绝过期/重复回执。
  const attempt = Number(job.dispatch_attempt) || 0;
  if (job.transport === 'bartender') {
    return { type: 'print', jobId: job.id, attempt, transport: 'bartender', btName: job.bt_name || '', kind: job.kind || 'culture', data, printerId, copies };
  }
  const t = get('SELECT * FROM label_template WHERE id=?', [job.template_id]) || {};
  // 下发给代理的原始指令字段名与 render_kind 对应（html 走浏览器渲染）。
  const renderKey = job.render_kind === 'zpl' ? 'zpl' : job.render_kind === 'tspl' ? 'tspl' : 'html';
  return { type: 'print', jobId: job.id, attempt, transport: job.transport || 'driver', [renderKey]: job.html, kind: job.kind || 'culture', data, printerId, width: t.width, height: t.height, shape: t.shape, copies };
}

// ---------------------------------------------------------------------------
// v1.29.2 打印机能力闸门（fail-closed）
// ---------------------------------------------------------------------------

// print.printer_aliases：现场各电脑系统队列名不一致时的映射表（JSON）。
// 两种键：{"agentId::任务打印机名":"代理本地队列名"} 优先，{"任务打印机名":"代理本地队列名"} 兜底。
function loadPrinterAliases() {
  try {
    const raw = JSON.parse(getSetting('print.printer_aliases', '{}') || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}

// 目标代理「确实拥有」的打印机清单：只用实时上报源——meta.printers（系统队列枚举）
// 与 meta.rawTargets（agent.json zplPrinters 直发目标，形状 {id, address}）。
// v1.30.3（B4/P1-09A，拍板⑥）：不再并入 print_printer 落库档案。档案是历史快照，
// 代理换机/重命名队列/驱动未就绪时档案会「幽灵放行」，任务发过去由驱动落到默认打印机。
// 档案改在 resolveJobPrinter 未命中时用于给出「档案有但实时未就绪」的精确提示。
function agentPrinterList(meta) {
  const list = [];
  const seen = new Set();
  const push = (id, name) => {
    const pid = String(id || '').trim();
    const pname = String(name || '').trim();
    if (!pid && !pname) return;
    const key = `${pid.toLowerCase()}|${pname.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ id: pid || pname, name: pname || pid });
  };
  for (const p of (Array.isArray(meta?.printers) ? meta.printers : [])) push(p?.id, p?.name);
  for (const t of (Array.isArray(meta?.rawTargets) ? meta.rawTargets : [])) {
    if (t && typeof t === 'object') push(t?.id, t?.id); else push(t, t);
  }
  return list;
}

// 派发前确认目标代理确实有这台打印机，避免任务发到没有该打印机的电脑上、由驱动落到默认/错误队列。
// - 空 printer_name = 走系统默认打印机，保持旧行为不限制；
// - 匹配代理上报的 id 或 name（大小写不敏感）；
// - driver/bartender 支持 print.printer_aliases 映射；ZPL/TSPL 必须精确匹配档案名（协议档案与
//   agent.json 的 zplPrinters 都按该名字索引，不能改写），别名映射只对驱动/BarTender 生效。
// 返回 { ok, printerId } —— printerId 是实际下发给代理的本地队列名。
export function resolveJobPrinter(job, meta) {
  const want = String(job?.printer_name || '').trim();
  if (!want) return { ok: true, printerId: '' };
  const agentId = String(meta?.agentId || '');
  const isRaw = job?.transport === 'zpl' || job?.transport === 'tspl';
  const list = agentPrinterList(meta);
  if (!list.length) {
    return { ok: false, skipped: true, error: `打印代理「${meta?.name || agentId || '未知'}」尚未上报任何打印机，无法确认能打印「${want}」，已拒绝派发` };
  }
  const match = (name) => {
    const n = String(name || '').trim().toLowerCase();
    if (!n) return null;
    return list.find(p => p.id.toLowerCase() === n || p.name.toLowerCase() === n) || null;
  };
  let hit = null;
  let mappedWant = want; // 别名映射后的实际目标名（未命中时用于档案比对）
  if (!isRaw) {
    const aliases = loadPrinterAliases();
    const perAgent = aliases[`${agentId}::${want}`];
    if (perAgent !== undefined && perAgent !== null && String(perAgent).trim()) { hit = match(perAgent); mappedWant = String(perAgent).trim(); }
    if (!hit) hit = match(want); // 代理本来就有同名打印机时优先直配，避免全局别名误伤
    if (!hit && aliases[want] !== undefined && aliases[want] !== null && String(aliases[want]).trim()) { hit = match(aliases[want]); mappedWant = String(aliases[want]).trim(); }
  } else {
    hit = match(want);
  }
  if (!hit) {
    // v1.30.3（B4，拍板⑥）：档案里有、实时清单里没有 → 不是「没有这台打印机」，
    // 而是「当前未就绪」——给出可重试的精确提示并拒绝派发（fail-closed，不落默认打印机）。
    const cand = new Set([want.trim().toLowerCase()]);
    const mw = mappedWant.trim().toLowerCase();
    if (mw) cand.add(mw);
    const archived = [...cand].find(n => get('SELECT 1 AS x FROM print_printer WHERE agent_id=? AND (LOWER(printer_name)=? OR LOWER(display_name)=?)', [agentId, n, n]));
    if (archived) {
      return {
        ok: false, skipped: true, not_ready: true,
        error: `打印机「${want}」在该打印代理的设备档案中，但代理「${meta?.name || agentId || '未知'}」当前实时清单未上报它（可能刚连接、驱动未就绪或设备配置已变更），已拒绝派发；请稍后重试，或到「打印设备」重新确认该设备`,
      };
    }
    const avail = list.map(p => p.id || p.name).filter(Boolean).slice(0, 8).join(' / ');
    return {
      ok: false, skipped: true,
      error: `打印代理「${meta?.name || agentId || '未知'}」上没有打印机「${want}」，已拒绝派发（该代理可用：${avail || '无'}）。如各电脑系统队列名不同，可在系统设置用 print.printer_aliases 建立映射`,
    };
  }
  return { ok: true, printerId: isRaw ? want : (hit.id || hit.name || want) };
}

// v1.29.2 派发幂等 + v1.30.10（D1/D2/D3）打印可靠性：
// 1) 未完成注册（registered=false）的代理不算就绪，不派发（D1：刚握手未上报能力的代理不能收补打任务）；
// 2) 先做打印机能力校验（fail-closed），不匹配的任务原地不动（skipped），等有能力的代理或人工改派；
// 3) 先条件抢占归属（只有 status='pending' AND dispatched=0 可被派发），再发送——不可能出现
//    「已发出但 DB 仍可被别的代理认领」；重复派发在源头被拒绝；
// 4) 每次派发自增 dispatch_attempt，消息带 attempt，代理回执原样带回，服务端按 attempt 拒收过期回执；
//    旧代理（configApi<2）保持编号不变；
// 5) v1.30.10（D2）：抢占时在**同一条 UPDATE**里原子写入未确认状态与归属三元组
//    （unconfirmed_dispatch=1 / last_dispatched_at / last_dispatched_agent_id / last_dispatched_attempt），
//    发送成功后不再需要写库——不会再出现「已发出但跟踪写失败返回 500」；
// 6) 发送抛错 → 条件回滚为 pending/dispatched=0 并恢复抢占前的未确认三元组（保留归属与递增后的
//    attempt）；若回滚本身失败 → 保守保留 queued/unconfirmed=1 并返回 uncertain:true 提示人工核对（D2）。
// 返回 { ok, skipped?, not_registered?, uncertain?, printerId?, attempt?, error? }。
export function dispatchJobToAgent(job, meta) {
  if (!job || !meta || !isOpen(meta.socket)) return { ok: false, error: '打印代理不在线' };
  if (meta.registered === false) {
    return {
      ok: false, skipped: true, not_registered: true,
      error: '打印代理已连接但尚未完成注册（尚未上报打印机能力），暂不派发；注册完成后会自动补发',
    };
  }
  const cap = resolveJobPrinter(job, meta);
  if (!cap.ok) return cap;
  const bumpAttempt = Number(meta.configApi || 1) >= 2;
  const prevRow = get('SELECT status, dispatched, dispatched_at, dispatch_attempt, unconfirmed_dispatch, last_dispatched_at, last_dispatched_agent_id, last_dispatched_attempt FROM print_job WHERE id=?', [job.id]);
  if (!prevRow) return { ok: false, error: '打印任务不存在' };
  const prev = {
    unconfirmed: Number(prevRow.unconfirmed_dispatch) === 1 ? 1 : 0,
    lastAt: prevRow.last_dispatched_at ?? null,
    lastAgent: prevRow.last_dispatched_agent_id ?? null,
    lastAttempt: numOrNull(prevRow.last_dispatched_attempt),
  };
  const prevAttempt = numOrNull(prevRow.dispatch_attempt) ?? 0;
  const nextAttempt = bumpAttempt ? prevAttempt + 1 : prevAttempt;
  let claim;
  try {
    claim = run(
      `UPDATE print_job SET status='queued', dispatched=1, agent_id=?, dispatched_at=datetime('now'), completed_at=NULL, error=NULL,
          dispatch_attempt=?, unconfirmed_dispatch=1, last_dispatched_at=datetime('now'), last_dispatched_agent_id=?, last_dispatched_attempt=?
        WHERE id=? AND status='pending' AND dispatched=0`,
      [meta.agentId, nextAttempt, meta.agentId, nextAttempt, job.id],
    );
  } catch (e) {
    return { ok: false, error: '占用打印任务失败（未发送到打印代理）：' + (e?.message || '数据库写入失败') };
  }
  if (!claim.changes) return { ok: false, error: '任务已被其他代理接管或已不在待派发状态' };
  const fresh = get('SELECT * FROM print_job WHERE id=?', [job.id]);
  try {
    meta.socket.send(JSON.stringify(buildDispatchMsg(fresh, cap.printerId)));
  } catch {
    return rollbackDispatch(job.id, meta.agentId, nextAttempt, prev, '发送到打印代理失败，任务已回到待派发队列');
  }
  return { ok: true, printerId: cap.printerId, attempt: nextAttempt };
}

// v1.30.10（D2/D3）：发送抛错后的条件回滚——恢复抢占前的未确认三元组（上一次真正未确认的工位/时间/编号），
// 保留本次目标归属与递增后的编号。回滚失败（写库抛错或行已不在抢占状态）时保守保留 queued/unconfirmed=1，
// 返回 uncertain:true，由调用方提示人工到工位核对，绝不静默当作未发送。
function rollbackDispatch(jobId, agentId, attempt, prev, errorMsg) {
  try {
    const r = run(
      `UPDATE print_job SET status='pending', dispatched=0, dispatched_at=NULL,
          unconfirmed_dispatch=?, last_dispatched_at=?, last_dispatched_agent_id=?, last_dispatched_attempt=?
        WHERE id=? AND status='queued' AND dispatched=1 AND agent_id=? AND COALESCE(dispatch_attempt,0)=?`,
      [prev.unconfirmed, prev.lastAt, prev.lastAgent, prev.lastAttempt, jobId, agentId, attempt],
    );
    if (r.changes) return { ok: false, error: errorMsg };
    return {
      ok: false, uncertain: true, error: '派发结果无法确认（发送状态异常且任务回滚失败）：任务可能已到达打印代理，请先到打印代理所在工位核对是否已出纸，不要直接重复补打；确认后请人工确认完成或取消任务',
    };
  } catch {
    return {
      ok: false, uncertain: true, error: '派发结果无法确认（发送异常且任务状态回滚失败）：任务可能已发送到打印代理，请先到打印代理所在工位核对是否已出纸，不要直接重复补打；确认后请人工确认完成或取消任务',
    };
  }
}

// 代理(重)连接并完成注册后补发积压任务：把该代理名下（或其未指定代理时）未派发的 pending 任务重新下发。
// 解决“提交打印时代理离线→任务滞留 pending”的问题。
// 能力不匹配的任务跳过（留在队列等有这台打印机的代理），发送失败则停止本轮补发。返回补发条数。
export function redispatch(fastify, meta) {
  if (!meta || !isReady(meta)) return 0;
  const jobs = all("SELECT * FROM print_job WHERE status='pending' AND dispatched=0 AND (agent_id = ? OR agent_id IS NULL) ORDER BY created_at ASC", [meta.agentId]);
  let n = 0;
  for (const job of jobs) {
    if (!isOpen(meta.socket)) break; // 循环中 socket 可能关闭
    const r = dispatchJobToAgent(job, meta);
    if (r.ok) { n++; continue; }
    if (r.skipped) continue; // 打印机能力不匹配 / 尚未注册：不影响其它任务
    break; // 发送失败：停止本轮补发，代理重连/下次补发再试
  }
  return n;
}

export default async function printRoutes(fastify) {
  if (!fastify.printAgents) fastify.printAgents = new Map();

  // v1.30.10（D1）：只展示已就绪（已打开且已完成 register 上报能力）的代理，刚握手的未注册连接不算可用。
  fastify.get('/api/print/printers', { preHandler: [authMiddleware] }, async () => ({
    agents: [...fastify.printAgents.values()].filter(isReady).map(a => ({ agentId: a.agentId, name: a.name, printers: a.printers, transports: a.transports, bartenderTemplates: a.bartenderTemplates || [] })),
  }));

  const anyAgentOnline = () => [...(fastify.printAgents?.values?.() || [])].some(a => isReady(a));

  // Local agent launcher (same-machine deployment): the server can spawn the tray agent
  // for the operator. The client shows a one-click button when no agent is online.
  fastify.get('/api/print/agent/launch-info', { preHandler: [authMiddleware] }, async () => ({
    ...localLaunchInfo(),
    tokenConfigured: !!getSetting('print.agent_token', ''),
    online: anyAgentOnline(),
  }));

  fastify.post('/api/print/agent/launch', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    if (anyAgentOnline()) {
      return { launched: false, alreadyOnline: true, message: '打印代理已在线，无需再启动' };
    }
    const candidate = localLaunchInfo();
    if (!candidate.canLaunch) return reply.status(400).send({ error: candidate.reason || '本机无法启动打印代理' });

    // One-click flow: generate the agent token on first use (never returned by GET settings).
    const token = ensureAgentToken();
    const addr = fastify.server?.address?.();
    const port = (addr && typeof addr === 'object' && addr.port) || parseInt(process.env.PLB_PORT || (process.env.PLB_HTTPS ? '8443' : '7801'), 10);
    const proto = req.protocol === 'https' || process.env.PLB_HTTPS ? 'https' : 'http';
    const result = launchLocalAgent({ serverUrl: `${proto}://localhost:${port}`, token });
    if (!result.launched) return reply.status(400).send({ error: result.reason || '启动打印代理失败' });
    writeAudit({ table: 'app_setting', recordId: 'print.agent_token', action: 'LAUNCH_AGENT', req, after: { pid: result.pid || null } });
    return { launched: true, pid: result.pid || null, message: '已在本机启动打印代理（托盘常驻），几秒后自动连接' };
  });

  fastify.post('/api/print', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const { templateId, kind = 'culture', ids = [], agentId = '', printerId = '', transport = '', copies = 1, bartenderTemplate = '' } = req.body || {};
    if (!templateId) return reply.status(400).send({ error: '需模板' });
    if (!Array.isArray(ids) || ids.length > 500) return reply.status(400).send({ error: 'ids 须为不超过 500 项的数组' });
    const safeCopies = clampCopies(copies);
    const wantBt = transport === 'bartender';
    if (wantBt && !String(bartenderTemplate || '').trim()) return reply.status(400).send({ error: '请选择 BarTender 模板' });
    const t = get('SELECT * FROM label_template WHERE id=?', [templateId]);
    if (!t) return reply.status(404).send({ error: '模板不存在' });
    const items = await previewItems(kind, ids.join(','));
    if (!items.length) return reply.status(400).send({ error: '无匹配记录' });

    const requestedAgentId = String(agentId || '').trim();
    let agent = requestedAgentId ? fastify.printAgents.get(requestedAgentId) : null;
    // v1.30.10（D1）：已连接但尚未完成注册（未上报能力）的代理视为未就绪，不派发，任务留队列等其注册后补发。
    if (agent && !isReady(agent)) agent = null;
    // 安全闸门：任何原始指令（ZPL/TSPL）入队前必须通过协议档案校验。
    // 模板 output_kind=zpl 同样视为直发请求——这类模板没有 HTML 渲染路径。
    let rawProto = '';
    if (!wantBt) {
      if (transport === 'zpl' || transport === 'tspl') rawProto = transport;
      else if (t.output_kind === 'zpl') rawProto = 'zpl';
    }
    if (rawProto === 'tspl' && t.output_kind === 'zpl') {
      return reply.status(400).send({ error: '该模板的输出格式固定为 ZPL，不能以 TSPL 直发；请改用 TSPL 模板或系统驱动' });
    }
    const rawLabel = rawProto ? rawProto.toUpperCase() : '';
    let rawAgentId = '';
    let rawProfile = null;
    if (rawProto) {
      if (!String(printerId || '').trim()) {
        return reply.status(400).send({ error: `${rawLabel} 直发必须明确选择打印机（不能留空由系统默认选择）` });
      }
      let profile = null;
      if (String(agentId || '').trim()) {
        profile = get('SELECT * FROM print_printer WHERE agent_id=? AND printer_name=?', [agentId, printerId]);
      } else {
        const rows = all('SELECT * FROM print_printer WHERE printer_name=?', [printerId]);
        if (rows.length > 1) {
          return reply.status(400).send({ error: '多台打印代理都上报了同名打印机，请先明确选择打印代理再直发' });
        }
        profile = rows[0] || null;
      }
      const gate = validateRawTransport({ transport: rawProto, printerId, profile });
      if (!gate.ok) return reply.status(400).send({ error: gate.error });
      rawProfile = profile;
      rawAgentId = profile.agent_id;
      agent = fastify.printAgents.get(rawAgentId) || agent || null;
      if (agent && !isReady(agent)) agent = null;
      if (agent && agent.agentId === rawAgentId && Array.isArray(agent.transports) && !agent.transports.includes(rawProto)) {
        return reply.status(400).send({ error: `该打印代理未配置 ${rawLabel} 直发能力（agent.json 的 zplPrinters），已拒绝发送` });
      }
      // 目标代理必须是打印机档案所属代理，否则任务会发到没有这台打印机的电脑上。
      if (agent && agent.agentId !== rawAgentId) agent = null;
    } else {
      // v1.29.2 能力闸门（fail-closed）：驱动/BarTender 任务派发前确认目标代理确实有这台打印机。
      const planned = { printer_name: printerId, transport: wantBt ? 'bartender' : 'driver' };
      if (agent) {
        const cap = resolveJobPrinter(planned, agent);
        if (!cap.ok) return reply.status(400).send({ error: cap.error });
      } else if (!requestedAgentId) {
        // 未指定代理：只在在线代理中挑真正有这台打印机的；一台都没有就拒绝，避免任务永远卡在 pending。
        const online = [...fastify.printAgents.values()].filter(a => isReady(a));
        agent = online.find(a => resolveJobPrinter(planned, a).ok) || null;
        if (!agent && online.length) {
          const list = online.map(a => a.name || a.agentId).join('、');
          return reply.status(400).send({ error: `当前在线的打印代理（${list}）都没有打印机「${printerId || '(默认打印机)'}」，已拒绝发送；请检查目标打印机的名称或用 print.printer_aliases 配置本地队列名映射` });
        }
      }
      // 显式指定但离线 / 当前无代理在线：任务照旧入队，等目标代理上线后由 redispatch 做能力校验再补发。
    }
    // 校准档案 → 渲染参数（dpi/传感器/浓度/微调偏移/整张旋转）
    const profileOpts = rawProfile ? {
      dpi: rawProfile.dpi || 203,
      sensor: rawProfile.sensor || 'gap',
      darkness: rawProfile.darkness ?? 10,
      offsetX: rawProfile.offset_x_mm || 0,
      offsetY: rawProfile.offset_y_mm || 0,
      rotation: rawProfile.rotation || 0,
    } : null;

    // BarTender：不渲染 html/zpl（由代理端 .btw 自行排版），只留 data 快照供出纸/补发。
    let out = {};
    let transportReal;
    if (wantBt) {
      transportReal = 'bartender';
    } else if (rawProto) {
      const payload = rawProto === 'tspl'
        ? renderTspl(t, items, { profile: profileOpts, copies: safeCopies }).tspl
        : renderZpl(t, items, { profile: profileOpts, copies: safeCopies }).zpl;
      const check = validateRawPayload(rawProto, payload);
      if (!check.ok) return reply.status(400).send({ error: `渲染出的 ${rawLabel} 未通过安全校验，已拒绝发送：` + check.error });
      out = { [rawProto]: payload };
      transportReal = rawProto;
    } else {
      // renderHtml 为异步：需 (await renderHtml(...)).labelsHtml，不能 await renderHtml(...).labelsHtml（会 await 到 undefined）。
      out = { html: (await renderHtml(t, items)).labelsHtml };
      transportReal = 'driver';
    }
    const jobId = crypto.randomUUID();
    const targetAgentId = (rawProto ? rawAgentId : (agent?.agentId || requestedAgentId)) || null;
    const canDeliver = !!(agent && isReady(agent));
    const renderKind = out.zpl ? 'zpl' : out.tspl ? 'tspl' : 'html';
    const data = trimData(items); // 记录数据快照（全部字段）：BarTender CSV 渠道 + 补发时复用
    const btName = wantBt ? String(bartenderTemplate || '').trim() : null;
    run("INSERT INTO print_job (id,status,template_id,items_json,printer_name,html,agent_id,transport,render_kind,dispatched,kind,data_json,bt_name,copies,created_at,dispatched_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),?)",
      [jobId, 'pending', templateId, JSON.stringify(ids), printerId, out.html || out.zpl || out.tspl || '', targetAgentId, transportReal, renderKind, 0, kind, JSON.stringify(data), btName, safeCopies, null]);
    let delivered = false;
    let dispatchError = '';
    let needsCheck = false;
    if (canDeliver) {
      const saved = get('SELECT * FROM print_job WHERE id=?', [jobId]);
      let r;
      try {
        r = dispatchJobToAgent(saved, agent);
      } catch (e) {
        // v1.30.10（D2）：派发意外抛错无法确认任务是否已到达代理，提示人工核查，绝不伪装成普通失败。
        r = { ok: false, uncertain: true, error: '派发过程出现异常，未能确认是否已发送；请到打印代理所在工位核对是否已出纸后再决定' };
      }
      delivered = r.ok;
      needsCheck = !!r.uncertain;
      if (!r.ok) dispatchError = r.error || '派发失败';
    }
    writeAudit({ table: 'print_job', recordId: jobId, action: 'PRINT', req, after: { templateId, kind, count: items.length, copies: safeCopies, out: renderKind, transport: transportReal, bartenderTemplate: btName, agentId: targetAgentId, delivered, ...(needsCheck ? { check_required: true } : {}), ...(dispatchError ? { dispatchError } : {}) } });
    return { success: true, jobId, delivered, count: items.length, ...(needsCheck ? { needs_check: true } : {}), ...(dispatchError ? { dispatchError } : {}) };
  });

  fastify.get('/api/print/status/:jobId', { preHandler: [authMiddleware, notOperator] }, async (req, reply) => {
    const j = get('SELECT * FROM print_job WHERE id=?', [req.params.jobId]); if (!j) return reply.status(404).send({ error: '未找到' }); return j;
  });
  fastify.get('/api/print/queue', { preHandler: [authMiddleware, notOperator] }, async () => ({ jobs: all("SELECT * FROM print_job WHERE status='pending' ORDER BY created_at ASC") }));

  // 队列管理：最近任务（含状态/派发时间与是否超期未回执 stale_queued），可选 status 过滤
  fastify.get('/api/print/jobs', { preHandler: [authMiddleware, notOperator] }, async (req) => {
    // v1.30.10（D3）：追加未确认派发归属列（last_dispatched_*）并派生 unconfirmed_agent_id/attempt。
    // 缺独立工位的旧行保持 NULL（未知，不拿当前 agent_id/attempt 冒充）；仅正在 queued 的存量未确认行退回当前归属。
    const base = 'SELECT id,status,template_id,printer_name,agent_id,transport,dispatched,items_json,copies,created_at,dispatched_at,completed_at,error,unconfirmed_dispatch,last_dispatched_at,last_dispatched_agent_id,last_dispatched_attempt,dispatch_attempt FROM print_job';
    const status = req.query?.status;
    const raw = status
      ? all(`${base} WHERE status=? ORDER BY created_at DESC LIMIT 200`, [status])
      : all(`${base} ORDER BY created_at DESC LIMIT 200`);
    const now = Date.now();
    const jobs = raw.map(j => {
      const refMs = parseUtcMs(j.dispatched_at || j.created_at);
      const stale_queued = j.status === 'queued' && Number.isFinite(refMs) && (now - refMs > STALE_QUEUED_MS);
      const unconfirmed = Number(j.unconfirmed_dispatch) === 1;
      const lastAttempt = numOrNull(j.last_dispatched_attempt);
      const unconfirmed_agent_id = unconfirmed
        ? (j.last_dispatched_agent_id || (j.status === 'queued' ? (j.agent_id || null) : null) || null)
        : null;
      const unconfirmed_attempt = unconfirmed
        ? (lastAttempt !== null ? lastAttempt : (j.status === 'queued' ? (numOrNull(j.dispatch_attempt) ?? 0) : null))
        : null;
      return { ...j, stale_queued, unconfirmed_agent_id, unconfirmed_attempt };
    });
    return { jobs };
  });

  // 取消任务：pending/queued/error 可取消；已派发的尽力通知代理（已在打印中的无法回撤）
  fastify.post('/api/print/:id/cancel', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const job = get('SELECT * FROM print_job WHERE id=?', [req.params.id]);
    if (!job) return reply.status(404).send({ error: '未找到' });
    if (job.status === 'completed' || job.status === 'cancelled') return reply.status(400).send({ error: '该任务已结束，无法取消' });
    run("UPDATE print_job SET status='cancelled', completed_at=datetime('now'), unconfirmed_dispatch=0 WHERE id=?", [job.id]);
    if (job.dispatched && job.agent_id) {
      const meta = fastify.printAgents.get(job.agent_id);
      if (meta && isOpen(meta.socket)) { try { meta.socket.send(JSON.stringify({ type: 'cancel', jobId: job.id })); } catch (e) { /* 尽力通知 */ } }
    }
    writeAudit({ table: 'print_job', recordId: job.id, action: 'CANCEL', req, before: { status: job.status }, after: { status: 'cancelled' } });
    return { success: true };
  });

  // 核对补打：代理掉线导致 queued 超期或 error 失败后，操作员核对实物确认未出纸，可手动重发。
  // P1-08：补打默认只回原打印代理（任务创建时记录的目标）。原代理离线时任务留在队列并继续锁定原代理，
  // 绝不自动改派到别的在线代理；确需换目标必须在请求体明确传 agentId，且该代理必须在线，改派写入审计。
  // v1.29.2 加固：
  // - 已有未决派发（queued/dispatched=1）且未超期、原代理在线时，拒绝补打/改派——原代理可能正在出纸，
  //   再发给别的代理会打两遍；只有 stale（>2 分钟无回执）或原代理离线才允许。
  // - 派发前先做打印机能力校验（fail-closed），校验失败不改动任务状态。
  // - 响应与审计一律取提交后的真实行（status/agent_id/attempt），不再按「打算发给谁」拼装。
  fastify.post('/api/print/:id/reprint', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const job = get('SELECT * FROM print_job WHERE id=?', [req.params.id]);
    if (!job) return reply.status(404).send({ error: '未找到' });
    if (job.status === 'completed' || job.status === 'cancelled') return reply.status(400).send({ error: '已结束的任务请重新发起打印' });
    if (job.transport !== 'bartender' && !String(job.html || '').trim()) {
      return reply.status(400).send({ error: '该任务缺少已渲染内容，无法直接补发' });
    }
    const requestedAgentId = String(req.body?.agentId || '').trim();
    const requestedMeta = requestedAgentId ? fastify.printAgents.get(requestedAgentId) : null;
    // 明确改派：目标代理必须在线，否则拒绝且不改动任务状态。
    if (requestedAgentId && !isOpen(requestedMeta?.socket)) {
      return reply.status(409).send({ error: '指定的打印代理当前不在线，请选择在线代理后再补打' });
    }
    // v1.30.10（D1）：已连接但尚未完成注册（未上报打印机能力）的代理不可作为改派目标，任务保持不变。
    if (requestedAgentId && requestedMeta && !isReady(requestedMeta)) {
      return reply.status(409).send({ error: '指定的打印代理已连接但尚未完成注册（尚未上报打印机能力），暂不可改派；请等待其注册完成后再补打' });
    }

    // v1.30.7（P2-14）：未确认派发持久化——本次实时未决（queued/dispatched=1）或上次补打遗留的
    // unconfirmed_dispatch=1 都算「上次派发未收到回执（出纸状态未知）」。已确认/取消/新回执会清零。
    const liveOutstanding = job.status === 'queued' && Number(job.dispatched) === 1;
    const persistedUnconfirmed = Number(job.unconfirmed_dispatch) === 1;
    const outstanding = liveOutstanding || persistedUnconfirmed;
    const dispatchedMs = parseUtcMs(job.dispatched_at);
    const staleQueued = liveOutstanding && Number.isFinite(dispatchedMs) && (Date.now() - dispatchedMs > STALE_QUEUED_MS);
    const lastDispatchedAt = outstanding
      ? ((liveOutstanding ? job.dispatched_at : null) || job.last_dispatched_at || job.dispatched_at || null)
      : (job.dispatched_at || null);
    // v1.30.10（D3）：上一次未确认派发的工位/编号/时间与当前排队归属分开保存。
    // 实时未决（queued）时以当前派发行与独立列为准；已回 pending 的遗留未确认只认独立的 last_dispatched_* 列，
    // 缺列保持 NULL（未知），绝不拿当前 agent_id/dispatch_attempt 冒充上次实际未确认的工位。
    const prevUnconfirmedAgent = liveOutstanding
      ? (job.agent_id || job.last_dispatched_agent_id || null)
      : (job.last_dispatched_agent_id || null);
    const prevUnconfirmedAttempt = liveOutstanding
      ? ((job.dispatch_attempt !== null && job.dispatch_attempt !== undefined) ? numOrNull(job.dispatch_attempt) : numOrNull(job.last_dispatched_attempt))
      : numOrNull(job.last_dispatched_attempt);
    const prevUnconfirmedAt = liveOutstanding
      ? (job.dispatched_at || job.last_dispatched_at || null)
      : (job.last_dispatched_at || (persistedUnconfirmed ? (job.dispatched_at || null) : null));
    const originalMeta = job.agent_id ? fastify.printAgents.get(job.agent_id) : null;
    const originalSocketOpen = !!(originalMeta && isOpen(originalMeta.socket));
    // v1.30.10（D1）：只有已完成注册（已上报能力）的原代理才算可自动补发；刚握手未注册的代理不可用。
    const originalOnline = isReady(originalMeta);
    // 仅当任务「此刻确实处于已派发未回执」（liveOutstanding）时才阻止补打/改派；
    // 已回到 pending 但遗留的 unconfirmed_dispatch 只是提示「上次派发出纸状态未知」，允许再次补打/改派。
    if (liveOutstanding) {
      if (requestedAgentId && requestedAgentId !== String(job.agent_id || '')) {
        return reply.status(409).send({ error: '该任务已派发给打印代理且回执未回（可能正在出纸），不能改派；请等待回执或先取消任务后重新发起打印' });
      }
      if (originalOnline && !staleQueued) {
        return reply.status(409).send({ error: '该任务正在打印代理上执行，请等待回执；超过 2 分钟无回执可补打，或先取消任务' });
      }
    }

    // 目标代理判定 + 能力校验（校验失败不改动任务）。
    let agent = requestedMeta || null;
    let needsReassign = false;
    let message = '';
    if (agent) {
      const cap = resolveJobPrinter(job, agent);
      if (!cap.ok) return reply.status(400).send({ error: cap.error });
    } else if (job.agent_id) {
      // 默认只回原代理：离线/未注册不改派，任务保持 pending 且仍锁定原代理，重连注册后由 redispatch 自动补发。
      agent = originalOnline ? originalMeta : null;
      if (agent) {
        const cap = resolveJobPrinter(job, agent);
        if (!cap.ok) return reply.status(400).send({ error: cap.error });
      } else {
        needsReassign = true;
        message = originalSocketOpen
          ? '原打印代理已连接但尚未完成注册（尚未上报打印机能力）：任务已保留在队列并锁定原代理，注册完成后自动补发。如确认要换一台代理出纸，请明确选择目标代理后再补打'
          : '原打印代理当前不在线：任务已保留在队列并锁定原代理，代理重连后自动补发。如确认要换一台代理出纸，请明确选择目标代理后再补打';
      }
    } else {
      // 旧任务没有记录原代理（创建时未选定）：由首个「确实有这台打印机」的已就绪在线代理接收；没有则留队列。
      const online = [...fastify.printAgents.values()].filter(isReady);
      agent = online.find(a => resolveJobPrinter(job, a).ok) || null;
      if (!agent) {
        if (online.length && String(job.printer_name || '').trim()) {
          return reply.status(400).send({ error: `当前在线的打印代理都没有打印机「${job.printer_name}」，无法补打；请检查目标代理后重试` });
        }
        if (outstanding) {
          needsReassign = true;
          message = '当前没有在线打印代理：任务已入队，代理上线后自动补发。上次派发未收到打印代理回执（出纸状态未知），如确认要换一台代理出纸，请明确选择目标代理后再补打';
        } else {
          message = '当前没有在线打印代理：任务已入队，代理上线后自动补发';
        }
      }
    }

    // 回到待派发：归属按本次目标写定（发送失败回滚时也保持该归属），再由 dispatch 原子抢占并递增 attempt。
    // v1.30.4（C1）：状态改写与 REPRINT 审计放进同一事务——审计写失败整笔回滚，任务保持原状并返回 500，
    // 不再出现「任务已被改回 pending 却没有任何审计留痕」。
    // WS 派发绝不进事务：socket 发送是不可回滚的副作用，事务回滚会造成「消息已发出但库里任务未变」
    // 的双打风险（同一碳带任务连打两遍），所以派发一律放在事务提交之后。
    const nextOwner = requestedAgentId || job.agent_id || null;
    // 未确认派发状态跨补打保留：未决/遗留未确认 → 持久化 1 + 独立保存上一未确认三元组（工位/时间/编号），
    // 直到真正派发、收到回执、人工确认或取消。
    const persistUnconfirmed = outstanding ? 1 : 0;
    const persistLastAt = outstanding ? lastDispatchedAt : (job.last_dispatched_at || null);
    const persistLastAgent = outstanding ? prevUnconfirmedAgent : (job.last_dispatched_agent_id || null);
    const persistLastAttempt = outstanding ? prevUnconfirmedAttempt : numOrNull(job.last_dispatched_attempt);
    const previousDispatchedAt = outstanding ? lastDispatchedAt : (job.dispatched_at || null);
    tx((h) => {
      h.run(
        `UPDATE print_job SET status='pending', dispatched=0, dispatched_at=NULL, completed_at=NULL, error=NULL, agent_id=?,
            unconfirmed_dispatch=?, last_dispatched_at=?, last_dispatched_agent_id=?, last_dispatched_attempt=? WHERE id=? AND status=?`,
        [nextOwner, persistUnconfirmed, persistLastAt, persistLastAgent, persistLastAttempt, job.id, job.status],
      );
      // 审计取事务内改写后的真实行（与 v1.29.2「响应与审计一律取提交后的真实行」口径一致）。
      const rowAfter = h.get('SELECT status, agent_id, dispatched, dispatch_attempt FROM print_job WHERE id=?', [job.id]);
      writeAudit({
        table: 'print_job', recordId: job.id, action: 'REPRINT', req, handle: h,
        before: {
          status: job.status, agent_id: job.agent_id || null, dispatched: Number(job.dispatched) || 0,
          dispatch_attempt: Number(job.dispatch_attempt) || 0, dispatched_at: job.dispatched_at || null,
          unconfirmed_dispatch: Number(job.unconfirmed_dispatch) || 0, last_dispatched_at: job.last_dispatched_at || null,
          last_dispatched_agent_id: job.last_dispatched_agent_id || null, last_dispatched_attempt: numOrNull(job.last_dispatched_attempt),
        },
        after: {
          delivered: false, status: rowAfter.status, agentId: rowAfter.agent_id, attempt: rowAfter.dispatch_attempt,
          reassigned: false, needsReassign,
          ...(requestedAgentId ? { requested_agent_id: requestedAgentId } : {}),
          unconfirmed_dispatch: outstanding, previous_dispatched_at: previousDispatchedAt,
          previous_dispatched_agent_id: outstanding ? prevUnconfirmedAgent : null,
          previous_dispatched_attempt: outstanding ? prevUnconfirmedAttempt : null,
        },
      });
    });
    let delivered = false;
    let needsCheck = false;
    if (agent) {
      const fresh = get('SELECT * FROM print_job WHERE id=?', [job.id]);
      let r;
      try {
        r = dispatchJobToAgent(fresh, agent);
      } catch (e) {
        // v1.30.10（D2）：派发意外抛错无法确认任务是否已到达代理，提示人工核查，绝不伪装成普通失败。
        r = { ok: false, uncertain: true, error: '派发过程出现异常，未能确认是否已发送；请到打印代理所在工位核对是否已出纸后再决定' };
      }
      delivered = r.ok;
      needsCheck = !!r.uncertain;
      if (!r.ok) message = r.error || '发送到打印代理失败，任务已留在队列待补发';
    }
    const after = get('SELECT status, agent_id, dispatched, dispatch_attempt, dispatched_at, unconfirmed_dispatch, last_dispatched_at, last_dispatched_agent_id, last_dispatched_attempt FROM print_job WHERE id=?', [job.id]);
    const afterUnconfirmed = Number(after.unconfirmed_dispatch) === 1;
    const afterLastAttempt = numOrNull(after.last_dispatched_attempt);
    // v1.30.10（D3）：未确认工位/编号只认独立保存的 last_dispatched_*；缺列（NULL）即未知，不拿当前排队归属冒充。
    const unconfirmedAgentId = afterUnconfirmed
      ? (after.last_dispatched_agent_id || (after.status === 'queued' ? (after.agent_id || null) : null) || null)
      : null;
    const unconfirmedAttempt = afterUnconfirmed
      ? (afterLastAttempt !== null ? afterLastAttempt : (after.status === 'queued' ? (numOrNull(after.dispatch_attempt) ?? 0) : null))
      : null;
    const responseDispatchedAt = afterUnconfirmed
      ? (after.last_dispatched_at || (after.status === 'queued' ? after.dispatched_at : null) || (outstanding ? lastDispatchedAt : null) || null)
      : (outstanding ? lastDispatchedAt : (job.dispatched_at || null));
    const reassigned = delivered && !!job.agent_id && after.agent_id !== job.agent_id;
    if (delivered) message = reassigned ? '已改派并发送到指定打印代理' : '已重新派发至打印代理';
    // v1.30.4（C1）：派发结果单独补一条审计（此时业务事务已提交，写失败走旁路审计失败文件，不回滚业务）。
    // 只有真正尝试过派发才写；needsReassign / 离线留队路径没有派发，也就没有这条。
    if (agent) {
      writeAudit({
        table: 'print_job', recordId: job.id, action: 'REPRINT_DISPATCH', req,
        after: {
          delivered, status: after.status, agentId: after.agent_id, attempt: after.dispatch_attempt, reassigned,
          unconfirmed_dispatch: afterUnconfirmed, unconfirmed_agent_id: unconfirmedAgentId, unconfirmed_attempt: unconfirmedAttempt,
          dispatched_at: responseDispatchedAt,
          ...(needsCheck ? { check_required: true } : {}),
          ...(message && !delivered ? { dispatchError: message } : {}),
        },
      });
    }
    return {
      success: true, delivered, status: after.status, agentId: after.agent_id, attempt: after.dispatch_attempt,
      needs_reassign: needsReassign, reassigned, message,
      // v1.30.3（B2，拍板⑧）+ v1.30.7（P2-14）：needs_reassign 时把「上次派发未收到回执（出纸状态未知）」如实带回。
      // 未确认状态持久化在任务行，多次打开/重开改派弹窗仍能提示；直到真正派发、收到回执、人工确认或取消才清除。
      // v1.30.10（D3）：附带独立保存的上一未确认工位/编号（缺失为 null=未知），与当前排队归属分开。
      unconfirmed_dispatch: afterUnconfirmed,
      dispatched_at: responseDispatchedAt,
      unconfirmed_agent_id: unconfirmedAgentId,
      unconfirmed_attempt: unconfirmedAttempt,
      ...(needsCheck ? { needs_check: true } : {}),
    };
  });

  // 人工确认已出纸：代理断线未回执但现场确认纸件已出，人工收口为 completed
  fastify.post('/api/print/:id/confirm-completed', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const job = get('SELECT * FROM print_job WHERE id=?', [req.params.id]);
    if (!job) return reply.status(404).send({ error: '未找到' });
    if (job.status === 'completed' || job.status === 'cancelled') return reply.status(400).send({ error: '该任务已处于终态' });
    run("UPDATE print_job SET status='completed', error=NULL, completed_at=datetime('now'), unconfirmed_dispatch=0 WHERE id=?", [job.id]);
    writeAudit({ table: 'print_job', recordId: job.id, action: 'CONFIRM_COMPLETED', req, before: { status: job.status }, after: { status: 'completed' } });
    return { success: true };
  });

  fastify.post('/api/print/update', async (req, reply) => {
    const h = String(req.headers.authorization || ''); const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!checkPrintAgentToken(tok).ok) return reply.status(401).send({ error: '打印代理未授权' });
    const { jobId, status, error, agentId, attempt } = req.body || {};
    if (!jobId) return reply.status(400).send({ error: '缺少 jobId' });
    const job = get('SELECT id, status, agent_id, dispatched, dispatch_attempt, kind, transport, printer_name FROM print_job WHERE id=?', [jobId]);
    if (!job) return reply.status(404).send({ error: '打印任务不存在' });
    if (agentId && job.agent_id && String(agentId) !== String(job.agent_id)) {
      return reply.status(403).send({ error: '任务归属不匹配，拒绝更新' });
    }
    if (job.status === 'completed' || job.status === 'cancelled') {
      return reply.status(409).send({ error: '该任务已处于终态，忽略重复或过期回执' });
    }
    // v1.29.2：只接受「已派发、正在等回执」的任务回执。pending（尚未派发或派发失败已回退）的迟到回执
    // 一律拒绝，防止旧尝试的 completed 把刚回到队列、等待重新派发的任务提前收口。
    if (job.status !== 'queued' || Number(job.dispatched) !== 1) {
      return reply.status(409).send({ error: '任务当前未处于已派发状态，拒绝回执（可能已回退待补发）' });
    }
    // 回执必须对应最近一次派发：新代理回传 attempt；无 attempt 的回执按「发送代理」能力分派
    // （v1.30.3 B3，拍板⑤）：新代理（configApi>=2）缺失 attempt 即拒绝——无法确认对应哪次派发；
    // v1.30.7（P1-18）：只要当前派发编号 >=1（含存量任务升级后首次新版派发 attempt=1）就介入，
    // 不再只在编号>1 时拦——否则迁移前已派发的任务会被在线新代理的旧格式无 attempt 回执错误结单。
    // 编号=0（迁移前派发且从未被新代理递增的存量任务）保持放行；旧代理 / 离线 / 未知代理的迟到回执放行结单。
    const jobAttempt = Number(job.dispatch_attempt) || 0;
    const hasAttempt = attempt !== undefined && attempt !== null && String(attempt).trim() !== '';
    if (hasAttempt) {
      if (Number(attempt) !== jobAttempt) {
        return reply.status(409).send({ error: `回执派发编号不匹配（回执 ${attempt}，当前 ${jobAttempt}），已忽略过期回执` });
      }
    } else if (jobAttempt >= 1) {
      const sender = agentId ? fastify.printAgents.get(String(agentId)) : null;
      if (sender && Number(sender.configApi || 1) >= 2) {
        return reply.status(409).send({ error: '回执缺少派发编号，无法确认对应最近一次派发；请升级打印代理到当前版本后重试' });
      }
    }
    if (status === 'completed') {
      run("UPDATE print_job SET status='completed',error=NULL,completed_at=datetime('now'),unconfirmed_dispatch=0 WHERE id=?", [jobId]);
      // 校准测试签成功出纸 → 该打印机档案标记「已验证」（协议确认之后的实物验收）。
      if (job.kind === 'calibration' && job.agent_id && job.printer_name) {
        run("UPDATE print_printer SET verified_at=datetime('now'), updated_at=datetime('now') WHERE agent_id=? AND printer_name=? AND confirmed_at IS NOT NULL", [job.agent_id, job.printer_name]);
      }
    }
    else if (status === 'cancelled') run("UPDATE print_job SET status='cancelled',completed_at=datetime('now'),unconfirmed_dispatch=0 WHERE id=?", [jobId]);
    else if (status === 'error') run("UPDATE print_job SET status='error',error=?,completed_at=datetime('now'),unconfirmed_dispatch=0 WHERE id=?", [String(error || '未知').slice(0, 500), jobId]);
    else return reply.status(400).send({ error: '无效状态' });
    return { success: true };
  });

  // -------------------------------------------------------------------------
  // v1.30.0 打印代理配置中心（admin 写 / notOperator 读）
  // -------------------------------------------------------------------------
  const cleanAgentId = (raw) => String(raw || '').trim().slice(0, 100);

  fastify.get('/api/print/agent-configs', { preHandler: [authMiddleware, notOperator] }, async () => {
    const merged = new Map();
    for (const meta of fastify.printAgents.values()) merged.set(meta.agentId, { meta, row: null });
    for (const row of all('SELECT * FROM print_agent_config')) {
      const hit = merged.get(row.agent_id);
      if (hit) hit.row = row; else merged.set(row.agent_id, { meta: null, row });
    }
    return { agents: [...merged.values()].map(v => agentConfigView(v.meta, v.row)) };
  });

  fastify.post('/api/print/agent-configs/:agentId/validate', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const agentId = cleanAgentId(req.params.agentId);
    const config = req.body?.config;
    const shape = validateAgentConfigShape(config);
    if (!shape.ok) return reply.status(400).send({ error: '配置格式有误，请先修正红字项', errors: shape.errors });
    const meta = fastify.printAgents.get(agentId);
    if (!meta || !isOpen(meta.socket)) {
      return { online: false, ok: false, errors: [], warnings: [], message: '代理离线，无法在线检测；可先保存，代理上线后自动校验' };
    }
    if (Number(meta.configApi || 1) < 2) {
      return reply.status(400).send({ error: '该打印代理为旧版，不支持远程检测/下发；请升级 print-agent 后重试' });
    }
    if (meta.configState && meta.configState.allowRemote === false) {
      return reply.status(400).send({ error: '该代理本机已设置 allowRemoteConfig=false，拒绝远程配置' });
    }
    const result = await requestAgentValidate(fastify, meta, config);
    return { online: true, ...result };
  });

  fastify.post('/api/print/agent-configs/:agentId/save', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const agentId = cleanAgentId(req.params.agentId);
    if (!agentId) return reply.status(400).send({ error: '缺少代理ID' });
    const config = req.body?.config;
    const shape = validateAgentConfigShape(config);
    if (!shape.ok) return reply.status(400).send({ error: '配置格式有误，请先修正红字项', errors: shape.errors });
    const version = storeAgentConfig(agentId, config, req, 'server');
    const push = pushAgentConfig(fastify, agentId);
    writeAudit({ table: 'print_agent_config', recordId: agentId, action: 'SAVE_AGENT_CONFIG', req, after: { version, delivered: push.sent, reason: push.reason || '' } });
    return { success: true, version, delivered: push.sent, ...(push.sent ? {} : { reason: push.reason || '' }) };
  });

  fastify.post('/api/print/agent-configs/:agentId/import', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const agentId = cleanAgentId(req.params.agentId);
    const meta = fastify.printAgents.get(agentId);
    if (!meta || !isOpen(meta.socket)) return reply.status(400).send({ error: '代理离线，无法从其当前配置导入' });
    if (Number(meta.configApi || 1) < 2 || !meta.configState || !meta.configState.runtime) {
      return reply.status(400).send({ error: '该代理未上报当前运行配置（旧版代理），无法导入' });
    }
    const config = meta.configState.runtime;
    const shape = validateAgentConfigShape(config);
    if (!shape.ok) return reply.status(400).send({ error: '代理上报的配置格式异常，已拒绝导入', errors: shape.errors });
    const version = storeAgentConfig(agentId, config, req, 'server');
    const push = pushAgentConfig(fastify, agentId);
    writeAudit({ table: 'print_agent_config', recordId: agentId, action: 'IMPORT_AGENT_CONFIG', req, after: { version, delivered: push.sent, reason: push.reason || '' } });
    return { success: true, version, delivered: push.sent, ...(push.sent ? {} : { reason: push.reason || '' }) };
  });

  fastify.post('/api/print/agent-configs/:agentId/rollback', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const agentId = cleanAgentId(req.params.agentId);
    const wantVersion = Number(req.body?.version);
    if (!Number.isInteger(wantVersion) || wantVersion < 1) return reply.status(400).send({ error: '请选择要回滚的历史版本' });
    const h = get('SELECT * FROM print_agent_config_history WHERE agent_id=? AND version=?', [agentId, wantVersion]);
    if (!h) return reply.status(404).send({ error: '未找到该历史版本' });
    const config = parseRuntimeConfigJson(h.config_json);
    const version = storeAgentConfig(agentId, config, req, 'server');
    const push = pushAgentConfig(fastify, agentId);
    writeAudit({ table: 'print_agent_config', recordId: agentId, action: 'ROLLBACK_AGENT_CONFIG', req, before: { fromVersion: wantVersion }, after: { version, delivered: push.sent, reason: push.reason || '' } });
    return { success: true, version, delivered: push.sent, ...(push.sent ? {} : { reason: push.reason || '' }) };
  });

  fastify.post('/api/print/agent-configs/:agentId/use-local', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const agentId = cleanAgentId(req.params.agentId);
    const row = get('SELECT * FROM print_agent_config WHERE agent_id=?', [agentId]);
    if (!row) return reply.status(404).send({ error: '该代理尚无配置记录' });
    const version = (Number(row.version) || 0) + 1;
    run("UPDATE print_agent_config SET source='local', version=?, updated_by=?, updated_at=datetime('now'), ack_error=NULL WHERE agent_id=?",
      [version, req.user?.username || '', agentId]);
    const push = pushAgentConfig(fastify, agentId);
    writeAudit({ table: 'print_agent_config', recordId: agentId, action: 'RESET_AGENT_CONFIG', req, before: { source: row.source, version: row.version }, after: { source: 'local', version, delivered: push.sent, reason: push.reason || '' } });
    return { success: true, version, delivered: push.sent, ...(push.sent ? {} : { reason: push.reason || '' }) };
  });

  // print.printer_aliases：现场各电脑系统队列名不一致时的映射表。
  // 兼容两种键（既有行为，勿收窄）：{"agentId::任务打印机名":"本地队列名"} 优先；{"任务打印机名":"本地队列名"} 兜底。
  fastify.get('/api/print/aliases', { preHandler: [authMiddleware, notOperator] }, async () => ({ aliases: loadPrinterAliases() }));

  fastify.put('/api/print/aliases', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const raw = req.body?.aliases;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return reply.status(400).send({ error: 'aliases 必须是对象（键 → 本地打印队列名）' });
    const entries = Object.entries(raw);
    if (entries.length > 200) return reply.status(400).send({ error: '映射最多 200 条' });
    const clean = {};
    for (const [k, v] of entries) {
      const key = String(k).trim();
      if (!key || key.length > 300) return reply.status(400).send({ error: `映射键必须非空且不超过 300 字：${key || '(空)'}` });
      if (typeof v !== 'string' || !v.trim() || v.trim().length > 300) {
        return reply.status(400).send({ error: `映射值必须是不超过 300 字的非空文本：${key}` });
      }
      if (/[\r\n]/.test(key) || /[\r\n]/.test(v)) return reply.status(400).send({ error: '键和值不能包含换行' });
      clean[key] = v.trim();
    }
    const before = loadPrinterAliases();
    run("INSERT INTO app_setting(key,value) VALUES('print.printer_aliases',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [JSON.stringify(clean)]);
    clearSettingsCache();
    writeAudit({ table: 'app_setting', recordId: 'print.printer_aliases', action: 'UPDATE_PRINTER_ALIASES', req, before, after: clean });
    return { success: true, aliases: clean };
  });
}
