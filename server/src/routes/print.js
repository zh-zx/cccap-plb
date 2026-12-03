import { run, get, all } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { canEdit, requireRole, adminOnly } from '../middleware/permissions.js';
import { getSetting } from '../db/settings.js';
import { writeAudit } from '../lib/audit.js';
import { renderHtml, renderZpl, renderTspl, previewItems } from '../services/label-render.js';
import { detectPrinterBrand, validateRawTransport, validateRawPayload } from '../services/printer-safety.js';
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
    const meta = { agentId: agentId || crypto.randomUUID(), name: '', printers: [], transports: ['driver'], bartenderTemplates: [], socket, alive: true };
    fastify.printAgents.set(meta.agentId, meta);
    socket.on('pong', () => { meta.alive = true; });
    socket.on('message', (data) => {
      meta.alive = true;
      try {
        const m = JSON.parse(data.toString());
        if (m.type === 'ping') return;
        if (m.type === 'register') {
          const prevId = meta.agentId;
          Object.assign(meta, {
            agentId: m.agentId || meta.agentId,
            name: m.name || meta.name,
            printers: m.printers || meta.printers,
            transports: m.transports || meta.transports,
            bartenderTemplates: Array.isArray(m.bartenderTemplates) ? m.bartenderTemplates : [],
          });
          if (prevId !== meta.agentId) fastify.printAgents.delete(prevId);
          fastify.printAgents.set(meta.agentId, meta);
          // 设备档案落库 + 协议下发必须先于补发积压任务：代理侧未收到档案会拒绝一切原始指令（fail-closed）。
          try { syncDiscoveredPrinters(meta.agentId, m.printers, m.rawTargets); } catch (e) { fastify.log.warn({ err: e }, '[print] 打印机档案落库失败'); }
          pushPrinterProfiles(fastify, meta.agentId);
          redispatch(fastify, meta);
        }
      } catch {}
    });
    socket.on('close', () => {
      if (fastify.printAgents.get(meta.agentId) === meta) fastify.printAgents.delete(meta.agentId);
    });
  });
}

const isOpen = (s) => s && s.readyState === 1;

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

function buildDispatchMsg(job) {
  let data = [];
  try { data = JSON.parse(job.data_json || '[]'); } catch { /* 旧任务无快照 */ }
  const copies = clampCopies(job.copies);
  if (job.transport === 'bartender') {
    return { type: 'print', jobId: job.id, transport: 'bartender', btName: job.bt_name || '', kind: job.kind || 'culture', data, printerId: job.printer_name, copies };
  }
  const t = get('SELECT * FROM label_template WHERE id=?', [job.template_id]) || {};
  // 下发给代理的原始指令字段名与 render_kind 对应（html 走浏览器渲染）。
  const renderKey = job.render_kind === 'zpl' ? 'zpl' : job.render_kind === 'tspl' ? 'tspl' : 'html';
  return { type: 'print', jobId: job.id, transport: job.transport || 'driver', [renderKey]: job.html, kind: job.kind || 'culture', data, printerId: job.printer_name, width: t.width, height: t.height, shape: t.shape, copies };
}

export function dispatchJobToAgent(job, meta) {
  if (!meta || !isOpen(meta.socket)) return false;
  try {
    meta.socket.send(JSON.stringify(buildDispatchMsg(job)));
  } catch {
    return false;
  }
  run("UPDATE print_job SET dispatched=1, status='queued', agent_id=?, dispatched_at=datetime('now'), error=NULL, completed_at=NULL WHERE id=?", [meta.agentId, job.id]);
  return true;
}

// 代理(重)连接后补发积压任务：把该代理名下（或其未指定代理时）未派发的 pending 任务重新下发。
// 解决“提交打印时代理离线→任务滞留 pending”的问题。返回补发条数。
export function redispatch(fastify, meta) {
  if (!meta || !isOpen(meta.socket)) return 0;
  const jobs = all("SELECT * FROM print_job WHERE status='pending' AND dispatched=0 AND (agent_id = ? OR agent_id IS NULL) ORDER BY created_at ASC", [meta.agentId]);
  let n = 0;
  for (const job of jobs) {
    if (!isOpen(meta.socket)) break; // 循环中 socket 可能关闭
    if (!dispatchJobToAgent(job, meta)) break;
    n++;
  }
  return n;
}

export default async function printRoutes(fastify) {
  if (!fastify.printAgents) fastify.printAgents = new Map();

  fastify.get('/api/print/printers', { preHandler: [authMiddleware] }, async () => ({
    agents: [...fastify.printAgents.values()].map(a => ({ agentId: a.agentId, name: a.name, printers: a.printers, transports: a.transports, bartenderTemplates: a.bartenderTemplates || [] })),
  }));

  const anyAgentOnline = () => [...(fastify.printAgents?.values?.() || [])].some(a => isOpen(a.socket));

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

    let agent = agentId ? fastify.printAgents.get(agentId) : [...fastify.printAgents.values()][0];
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
      if (agent && agent.agentId === rawAgentId && Array.isArray(agent.transports) && !agent.transports.includes(rawProto)) {
        return reply.status(400).send({ error: `该打印代理未配置 ${rawLabel} 直发能力（agent.json 的 zplPrinters），已拒绝发送` });
      }
      // 目标代理必须是打印机档案所属代理，否则任务会发到没有这台打印机的电脑上。
      if (agent && agent.agentId !== rawAgentId) agent = null;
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
    const targetAgentId = (rawProto ? rawAgentId : (agent?.agentId || agentId)) || null;
    const canDeliver = !!(agent && isOpen(agent.socket));
    const renderKind = out.zpl ? 'zpl' : out.tspl ? 'tspl' : 'html';
    const data = trimData(items); // 记录数据快照（全部字段）：BarTender CSV 渠道 + 补发时复用
    const btName = wantBt ? String(bartenderTemplate || '').trim() : null;
    run("INSERT INTO print_job (id,status,template_id,items_json,printer_name,html,agent_id,transport,render_kind,dispatched,kind,data_json,bt_name,copies,created_at,dispatched_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),?)",
      [jobId, 'pending', templateId, JSON.stringify(ids), printerId, out.html || out.zpl || out.tspl || '', targetAgentId, transportReal, renderKind, 0, kind, JSON.stringify(data), btName, safeCopies, null]);
    let delivered = false;
    if (canDeliver) {
      const saved = get('SELECT * FROM print_job WHERE id=?', [jobId]);
      delivered = dispatchJobToAgent(saved, agent);
    }
    writeAudit({ table: 'print_job', recordId: jobId, action: 'PRINT', req, after: { templateId, kind, count: items.length, copies: safeCopies, out: renderKind, transport: transportReal, bartenderTemplate: btName, agentId: targetAgentId, delivered } });
    return { success: true, jobId, delivered, count: items.length };
  });

  fastify.get('/api/print/status/:jobId', { preHandler: [authMiddleware, notOperator] }, async (req, reply) => {
    const j = get('SELECT * FROM print_job WHERE id=?', [req.params.jobId]); if (!j) return reply.status(404).send({ error: '未找到' }); return j;
  });
  fastify.get('/api/print/queue', { preHandler: [authMiddleware, notOperator] }, async () => ({ jobs: all("SELECT * FROM print_job WHERE status='pending' ORDER BY created_at ASC") }));

  // 队列管理：最近任务（含状态/派发时间与是否超期未回执 stale_queued），可选 status 过滤
  fastify.get('/api/print/jobs', { preHandler: [authMiddleware, notOperator] }, async (req) => {
    const base = 'SELECT id,status,template_id,printer_name,agent_id,transport,dispatched,items_json,copies,created_at,dispatched_at,completed_at,error FROM print_job';
    const status = req.query?.status;
    const raw = status
      ? all(`${base} WHERE status=? ORDER BY created_at DESC LIMIT 200`, [status])
      : all(`${base} ORDER BY created_at DESC LIMIT 200`);
    const now = Date.now();
    const jobs = raw.map(j => {
      const refMs = parseUtcMs(j.dispatched_at || j.created_at);
      const stale_queued = j.status === 'queued' && Number.isFinite(refMs) && (now - refMs > STALE_QUEUED_MS);
      return { ...j, stale_queued };
    });
    return { jobs };
  });

  // 取消任务：pending/queued/error 可取消；已派发的尽力通知代理（已在打印中的无法回撤）
  fastify.post('/api/print/:id/cancel', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const job = get('SELECT * FROM print_job WHERE id=?', [req.params.id]);
    if (!job) return reply.status(404).send({ error: '未找到' });
    if (job.status === 'completed' || job.status === 'cancelled') return reply.status(400).send({ error: '该任务已结束，无法取消' });
    run("UPDATE print_job SET status='cancelled', completed_at=datetime('now') WHERE id=?", [job.id]);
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
  fastify.post('/api/print/:id/reprint', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const job = get('SELECT * FROM print_job WHERE id=?', [req.params.id]);
    if (!job) return reply.status(404).send({ error: '未找到' });
    if (job.status === 'completed' || job.status === 'cancelled') return reply.status(400).send({ error: '已结束的任务请重新发起打印' });
    if (job.transport !== 'bartender' && !String(job.html || '').trim()) {
      return reply.status(400).send({ error: '该任务缺少已渲染内容，无法直接补发' });
    }
    const requestedAgentId = String(req.body?.agentId || '').trim();
    // 明确改派：目标代理必须在线，否则拒绝且不改动任务状态。
    if (requestedAgentId && !isOpen(fastify.printAgents.get(requestedAgentId)?.socket)) {
      return reply.status(409).send({ error: '指定的打印代理当前不在线，请选择在线代理后再补打' });
    }
    run("UPDATE print_job SET status='pending', dispatched=0, dispatched_at=NULL, completed_at=NULL, error=NULL WHERE id=?", [job.id]);
    const fresh = get('SELECT * FROM print_job WHERE id=?', [job.id]);
    let agent = null;
    let reassigned = false;
    let needsReassign = false;
    let message = '';
    if (requestedAgentId) {
      agent = fastify.printAgents.get(requestedAgentId) || null;
      reassigned = !!job.agent_id && job.agent_id !== requestedAgentId;
      message = reassigned ? '已确认改派到指定打印代理' : '';
    } else if (job.agent_id) {
      // 默认只回原代理：离线不改派，任务保持 pending 且仍锁定原代理，重连后由 redispatch 自动补发。
      const meta = fastify.printAgents.get(job.agent_id);
      agent = meta && isOpen(meta.socket) ? meta : null;
      if (!agent) {
        needsReassign = true;
        message = '原打印代理当前不在线：任务已保留在队列并锁定原代理，代理重连后自动补发。如确认要换一台代理出纸，请明确选择目标代理后再补打';
      }
    } else {
      // 旧任务没有记录原代理（创建时未选定）：沿用提交时的口径由首个在线代理接收；没有在线代理则留队列。
      agent = [...fastify.printAgents.values()].find(a => isOpen(a.socket)) || null;
      if (!agent) message = '当前没有在线打印代理：任务已入队，代理上线后自动补发';
    }
    const delivered = agent ? dispatchJobToAgent(fresh, agent) : false;
    if (delivered) message = reassigned ? '已改派并发送到指定打印代理' : '已重新派发至打印代理';
    writeAudit({ table: 'print_job', recordId: job.id, action: 'REPRINT', req, before: { status: job.status, agent_id: job.agent_id || null }, after: { delivered, agentId: agent?.agentId || job.agent_id || null, reassigned, needsReassign } });
    return { success: true, delivered, status: delivered ? 'queued' : 'pending', agentId: agent?.agentId || job.agent_id || null, needs_reassign: needsReassign, reassigned, message };
  });

  // 人工确认已出纸：代理断线未回执但现场确认纸件已出，人工收口为 completed
  fastify.post('/api/print/:id/confirm-completed', { preHandler: [authMiddleware, canEdit] }, async (req, reply) => {
    const job = get('SELECT * FROM print_job WHERE id=?', [req.params.id]);
    if (!job) return reply.status(404).send({ error: '未找到' });
    if (job.status === 'completed' || job.status === 'cancelled') return reply.status(400).send({ error: '该任务已处于终态' });
    run("UPDATE print_job SET status='completed', error=NULL, completed_at=datetime('now') WHERE id=?", [job.id]);
    writeAudit({ table: 'print_job', recordId: job.id, action: 'CONFIRM_COMPLETED', req, before: { status: job.status }, after: { status: 'completed' } });
    return { success: true };
  });

  fastify.post('/api/print/update', async (req, reply) => {
    const h = String(req.headers.authorization || ''); const tok = h.startsWith('Bearer ') ? h.slice(7).trim() : '';
    if (!checkPrintAgentToken(tok).ok) return reply.status(401).send({ error: '打印代理未授权' });
    const { jobId, status, error, agentId } = req.body || {};
    if (!jobId) return reply.status(400).send({ error: '缺少 jobId' });
    const job = get('SELECT id, status, agent_id, kind, transport, printer_name FROM print_job WHERE id=?', [jobId]);
    if (!job) return reply.status(404).send({ error: '打印任务不存在' });
    if (agentId && job.agent_id && String(agentId) !== String(job.agent_id)) {
      return reply.status(403).send({ error: '任务归属不匹配，拒绝更新' });
    }
    if (job.status === 'completed' || job.status === 'cancelled') {
      return reply.status(409).send({ error: '该任务已处于终态，忽略重复或过期回执' });
    }
    if (status === 'completed') {
      run("UPDATE print_job SET status='completed',error=NULL,completed_at=datetime('now') WHERE id=?", [jobId]);
      // 校准测试签成功出纸 → 该打印机档案标记「已验证」（协议确认之后的实物验收）。
      if (job.kind === 'calibration' && job.agent_id && job.printer_name) {
        run("UPDATE print_printer SET verified_at=datetime('now'), updated_at=datetime('now') WHERE agent_id=? AND printer_name=? AND confirmed_at IS NOT NULL", [job.agent_id, job.printer_name]);
      }
    }
    else if (status === 'cancelled') run("UPDATE print_job SET status='cancelled',completed_at=datetime('now') WHERE id=?", [jobId]);
    else if (status === 'error') run("UPDATE print_job SET status='error',error=?,completed_at=datetime('now') WHERE id=?", [String(error || '未知').slice(0, 500), jobId]);
    else return reply.status(400).send({ error: '无效状态' });
    return { success: true };
  });
}
