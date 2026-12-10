const { app, BrowserWindow, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const WebSocket = require('ws');
const { checkRawSendAllowed, validateRawPayload } = require('./safety');
const { validateRuntimeConfig } = require('./config-validate');
const { PrintDeduper } = require('./dedup');
// v1.30.3（B4）：本机打印机自检（checkLocalPrinter）抽到 printer-check.js，便于单测与复用。
const { checkLocalPrinter, setEnumeratedPrinters } = require('./printer-check');

// ---------------------------------------------------------------------------
// 配置：agent.json（与本文件同目录）+ 环境变量覆盖。优先级 env > agent.json > 默认。
// ---------------------------------------------------------------------------
const CONFIG_PATH = path.join(__dirname, 'agent.json');
function loadConfig() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) || {};
  } catch (e) { /* 文件缺失或非法 JSON：使用默认值 */ }
  const zpl = { ...((file.zplPrinters && typeof file.zplPrinters === 'object') ? file.zplPrinters : {}) };
  // v1.30.1: PLB_ZPL_HOST / PLB_ZPL_PRINTER_ID follow the documented
  // env > agent.json precedence and must feed the same zplPrinters map that
  // printRaw() reads. Previously hasZpl() reported the capability from env
  // while printRaw() had no address to send to ("上报能力却发不出").
  const envZplHost = String(process.env.PLB_ZPL_HOST || '').trim();
  if (envZplHost) {
    const envZplId = String(process.env.PLB_ZPL_PRINTER_ID || '').trim() || 'zebra-1';
    zpl[envZplId] = envZplHost;
  }
  const bt = (file.bartender && typeof file.bartender === 'object') ? file.bartender : {};
  // bartender.templates 为「任意数量」的用户自定义模板清单（数组）：每项 {name, btw, printer?}。
  // 兼容旧写法：若写成对象 {culture,host,...}，转成 [{name:键, btw:值}]。
  let templates = [];
  if (Array.isArray(bt.templates)) {
    templates = bt.templates
      .filter(t => t && typeof t === 'object')
      .map(t => ({ name: String(t.name || '').trim(), btw: String(t.btw || '').trim(), printer: String(t.printer || '').trim() }))
      .filter(t => t.name && t.btw);
  } else if (bt.templates && typeof bt.templates === 'object') {
    templates = Object.entries(bt.templates)
      .filter(([, p]) => p)
      .map(([name, p]) => ({ name: String(name), btw: String(p), printer: '' }));
  }
  const serverUrl = process.env.PLB_SERVER_URL || file.serverUrl || 'http://localhost:7801';
  const tlsInsecure = process.env.PLB_TLS_INSECURE === '1' || file.tlsInsecure === true;
  let caCert = String(process.env.PLB_CA_CERT || file.caCert || '').trim();
  // 同机 HTTPS 便利：未显式配置 caCert 时，自动探测仓库同级 server/data/certs/plb-cert.pem。
  if (!caCert && !tlsInsecure && /^https:\/\//i.test(serverUrl)) {
    const localCert = path.join(__dirname, '../server/data/certs/plb-cert.pem');
    if (fs.existsSync(localCert)) caCert = localCert;
  }
  return {
    serverUrl,
    token: process.env.PLB_AGENT_TOKEN || file.token || '',
    agentName: process.env.PLB_AGENT_NAME || file.agentName || os.hostname(),
    caCert,
    tlsInsecure,
    // v1.30.0: local kill switch + extra dirs allowed to contain BarTender.exe.
    allowRemoteConfig: file.allowRemoteConfig !== false,
    allowedExeDirs: Array.isArray(file.allowedExeDirs)
      ? file.allowedExeDirs.filter(d => typeof d === 'string' && d.trim()).map(d => d.trim())
      : [],
    zplPrinters: zpl, // printerId -> "host:port"
    // BarTender 渠道（可选，默认关闭）：enabled 且 exe 存在才对外上报 bartender 能力。
    //   templates：任意数量的 {name,btw,printer?}；打印时按消息里的 btName 选模板。
    //   dataDir：CSV 落盘目录（空 = os.tmpdir()）。
    //   args（可选）：覆盖默认命令行参数模板，占位符 {template} {csv} {printer}。
    //     —— BarTender 命令行开关随版本/许可不同（Starter 版不支持命令行），
    //     默认集为 best-effort：/F=模板 /D=数据CSV /P 打印并关闭 /NOLOGO，需按现场 BarTender 调试。
    bartender: {
      enabled: !!bt.enabled,
      exe: String(bt.exe || ''),
      templates,
      dataDir: String(bt.dataDir || ''),
      args: Array.isArray(bt.args) && bt.args.length ? bt.args : null,
    },
  };
}
const CONFIG = loadConfig();

// v1.30.0 print config center.
// BOOTSTRAP = connection parameters, read once from agent.json / env, never
// changed remotely. RUNTIME = zplPrinters / bartender, replaceable at runtime
// by server-pushed config WITHOUT restarting the agent. Remote config is never
// written back to agent.json (the server stays authoritative once taken over).
function cloneRuntime(rt) {
  const src = (rt && typeof rt === 'object') ? rt : {};
  return JSON.parse(JSON.stringify({
    zplPrinters: (src.zplPrinters && typeof src.zplPrinters === 'object') ? src.zplPrinters : {},
    bartender: (src.bartender && typeof src.bartender === 'object')
      ? src.bartender
      : { enabled: false, exe: '', templates: [], dataDir: '', args: null },
  }));
}
const BOOTSTRAP = {
  allowRemoteConfig: CONFIG.allowRemoteConfig,
  allowedExeDirs: CONFIG.allowedExeDirs,
  localRuntime: cloneRuntime(CONFIG),
};
let RUNTIME = cloneRuntime(BOOTSTRAP.localRuntime);
let runtimeSource = 'local'; // 'local' | 'server'
let runtimeVersion = 0;      // applied server config version (0 = local)
// v1.30.0: last web-pushed config outcome, surfaced in the agent window so the
// operator can see why a config was rejected without reading the log.
// { ok: boolean, version: number, errors: [{field,message}], at: string } | null
let lastConfigResult = null;

function buildTlsOptions() {
  if (!/^https:\/\//i.test(CONFIG.serverUrl)) return {};
  if (CONFIG.tlsInsecure) return { rejectUnauthorized: false };
  if (CONFIG.caCert) {
    try {
      return { ca: fs.readFileSync(CONFIG.caCert), rejectUnauthorized: true };
    } catch (e) {
      console.warn('[tls] 读取 caCert 失败：', e.message);
    }
  }
  return {};
}

// 稳定代理身份：env PLB_AGENT_ID > print-agent/agent-id.txt > (legacy) userData/plb-agent-id.txt > 新建并落盘。
function getAgentId() {
  if (process.env.PLB_AGENT_ID) return process.env.PLB_AGENT_ID.trim();
  const primary = path.join(__dirname, 'agent-id.txt');
  const legacy = path.join(app.getPath('userData'), 'plb-agent-id.txt');
  for (const file of [primary, legacy]) {
    try { const s = fs.readFileSync(file, 'utf8').trim(); if (s) return s; } catch (e) { /* 忽略 */ }
  }
  const id = crypto.randomUUID();
  for (const file of [primary, legacy]) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, id); break; } catch (e) { /* 只读目录则尝试下一个 */ }
  }
  return id;
}
const AGENT_ID = getAgentId();

const SERVER_URL = CONFIG.serverUrl.replace(/\/+$/, '');
const AGENT_TOKEN = CONFIG.token;
// 令牌改走 WebSocket 握手 Authorization 头，绝不拼进连接 URL（防止进入服务端访问日志）
const WS_URL = SERVER_URL.replace(/^http/, 'ws') + '/ws/print-agent?agentId=' + encodeURIComponent(AGENT_ID);
const WS_URL_SAFE = WS_URL;

const START_MINIMIZED = process.argv.includes('--start-minimized') || process.argv.includes('--hidden');

let mainWindow = null;
let tray = null;
let ws = null;
let reconnectTimer = null;
let heartbeatTimer = null;
let printWorker = null;
// v1.25.5 资源占用加固：隐藏打印窗口空闲 5 分钟自动 destroy，下次驱动打印惰性重建。
// 任务进行中绝不销毁（jobInFlight 守卫），销毁只发生在打印回调已结束 5 分钟之后，不影响出纸。
const PRINT_WORKER_IDLE_MS = 5 * 60 * 1000;
let printWorkerIdleTimer = null;
let jobInFlight = false;
// 已被服务端取消的任务 id（尽力而为：已开始打印的无法撤回）。
const cancelledJobs = new Set();
// 服务端下发的打印机协议档案（printerId -> {protocol, family, confirmed, ...}）。
// 只认当前连接下发的档案：断线即清空（fail-closed），未确认的打印机绝不直发原始指令。
let printerProfiles = {};
// 串行打印队列：避免并发消息同时覆盖单个隐藏 printWorker 的加载内容。
let jobQueue = Promise.resolve();
// v1.30.2（B1）代理端打印去重：入队 admit / 出队 shouldRun / 收尾 done（见 dedup.js）。
const printDeduper = new PrintDeduper();
// 最近状态与日志缓存（用于窗口重新打开时回放）
let lastStatus = { text: '○ CONNECTING...', level: '' };
let lastPrinters = [];
// v1.29.2 回执前能力自检：本机系统队列名/显示名清单已抽到 printer-check.js
// （setEnumeratedPrinters / checkLocalPrinter），v1.30.3 起空清单同样 fail-closed。
const recentLogs = [];

// Disable hardware acceleration to prevent freezing
app.disableHardwareAcceleration();

function hasZpl() {
  return Object.keys(RUNTIME.zplPrinters).length > 0;
}

// BarTender capability: enabled + exe path exists (otherwise never reported/used).
function hasBartender() {
  return !!(RUNTIME.bartender.enabled && RUNTIME.bartender.exe && fs.existsSync(RUNTIME.bartender.exe));
}

function sendUI(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send(channel, payload); } catch (e) { /* 窗口尚未就绪时忽略 */ }
  }
}

function createPrintWorker() {
  if (printWorker && !printWorker.isDestroyed()) return;
  // 标签仅含静态 HTML/CSS 与内联条码图片：关闭 nodeIntegration 与 JS 执行，开启隔离沙箱防 RCE。
  printWorker = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      javascript: false,
      offscreen: false,
    }
  });
  printWorker.on('closed', () => { printWorker = null; });
}

// 空闲销毁定时器：任务开始时清除，任务结束后重排；回调时若有任务在飞则顺延。
function clearPrintWorkerIdle() {
  if (printWorkerIdleTimer) { clearTimeout(printWorkerIdleTimer); printWorkerIdleTimer = null; }
}
function schedulePrintWorkerIdle() {
  clearPrintWorkerIdle();
  if (!printWorker || printWorker.isDestroyed()) return;
  printWorkerIdleTimer = setTimeout(() => {
    printWorkerIdleTimer = null;
    if (jobInFlight) { schedulePrintWorkerIdle(); return; }
    if (printWorker && !printWorker.isDestroyed()) {
      try { printWorker.destroy(); } catch (e) { /* ignore */ }
      printWorker = null;
      log('打印窗口空闲超时，已释放（下次打印自动重建）');
    }
  }, PRINT_WORKER_IDLE_MS);
  printWorkerIdleTimer.unref?.();
}

function log(msg) {
  const timestamp = new Date().toLocaleTimeString();
  const line = `[${timestamp}] ${String(msg)}`;
  console.log(line);
  recentLogs.push(line);
  if (recentLogs.length > 200) recentLogs.shift();
  sendUI('agent:log', line);
}

function setStatus(text, level = '') {
  lastStatus = { text: String(text), level };
  sendUI('agent:status', lastStatus);
}

// 关闭并清理旧 socket，移除监听避免其 'close' 再排一次重连（防止重复连接/心跳泄漏）。
function teardownSocket() {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
  if (ws) {
    const old = ws; ws = null;
    try { old.removeAllListeners('open'); old.removeAllListeners('message'); old.removeAllListeners('close'); old.removeAllListeners('error'); } catch (e) {}
    try { old.close(); } catch (e) {}
  }
}

function connectWebSocket() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  teardownSocket();

  if (!AGENT_TOKEN) {
    log('警告：未配置 agent.json 的 token（或环境变量 PLB_AGENT_TOKEN），服务端将拒绝连接。');
  }
  log(`Connecting to CCCAP-PLB server at ${WS_URL_SAFE}...`);
  setStatus('○ CONNECTING...', '');

  try {
    const wsOpts = {
      ...buildTlsOptions(),
      headers: {
        ...(AGENT_TOKEN ? { Authorization: `Bearer ${AGENT_TOKEN}` } : {}),
        'X-Agent-Id': AGENT_ID,
      },
    };
    ws = new WebSocket(WS_URL, wsOpts);

    ws.on('open', () => {
      log(`Connected to server (agentId=${AGENT_ID}).`);
      // 上报本代理能力：名称 + 打印机清单（id/name）+ 支持的传输方式。
      // 每次（重）连都重发完整 register，服务端据此刷新打印机列表。
      const wc = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow.webContents : null;
      const listP = wc ? wc.getPrintersAsync() : Promise.resolve([]);
      listP.then(printers => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        const caps = runtimeCapabilities();
        const payload = {
          type: 'register',
          agentId: AGENT_ID,
          name: CONFIG.agentName,
          // description 带上驱动描述，服务端据此识别品牌与指令家族（Brady/Zebra/TSC…）。
          printers: printers.map(p => ({ id: p.name, name: p.displayName || p.name, description: p.description || '' })),
          // 能力如实上报：driver 恒有；zpl/tspl 需配置了网络直发地址（同一份
          // zplPrinters 白名单，具体用哪种协议由服务端打印机档案决定）；
          // bartender 需启用且 exe 存在。
          transports: caps.transports,
          // 网络直发目标（仅本机配置的白名单地址，服务端只用于档案展示与闸门判断）。
          rawTargets: caps.rawTargets,
          // bartender 可用时上报全部模板显示名，供打印中心的「BarTender 模板」下拉选择。
          bartenderTemplates: caps.bartenderTemplates,
          // v1.30.0: capability + current runtime config for the web config center.
          configApi: 2,
          configState: {
            allowRemote: BOOTSTRAP.allowRemoteConfig,
            source: runtimeSource,
            version: runtimeVersion,
            runtime: snapshotRuntime(),
          },
        };
        ws.send(JSON.stringify(payload));
        log(`Registered: name=${payload.name} printers=${payload.printers.length} transports=${payload.transports.join('+')}${payload.bartenderTemplates.length ? ' bartender模板=' + payload.bartenderTemplates.length : ''}`);

        setStatus('● CONNECTED', 'ok');
        lastPrinters = payload.printers.map(p => p.name);
        setEnumeratedPrinters(payload.printers); // v1.30.3（B4）：清单交给 printer-check 模块持有
        sendUI('agent:printers', lastPrinters);
      }).catch(() => {});

      // 轻量心跳：每 25s 一个 {type:'ping'}，供服务端跟踪存活（服务端忽略未知类型，无害）。
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = setInterval(() => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          try { ws.send(JSON.stringify({ type: 'ping' })); } catch (e) {}
        }
      }, 25000);
    });

    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        log(`Received: ${msg.type} jobId=${msg.jobId || 'N/A'} transport=${msg.transport || 'driver'}`);
        if (msg.type === 'profiles') {
          // 协议档案以服务端当前下发为准；空/非法载荷按「无档案」处理（全部拒发原始指令）。
          printerProfiles = (msg.profiles && typeof msg.profiles === 'object' && !Array.isArray(msg.profiles)) ? msg.profiles : {};
          const total = Object.keys(printerProfiles).length;
          const rawOk = Object.values(printerProfiles).filter(p => p && p.confirmed && (p.protocol === 'zpl' || p.protocol === 'tspl')).length;
          log(`已更新打印机协议档案：${total} 台，其中允许直发 ${rawOk} 台。`);
        } else if (msg.type === 'cancel') {
          if (msg.jobId) {
            cancelledJobs.add(msg.jobId);
            // 防内存膨胀：只保留最近 500 个取消标记。
            if (cancelledJobs.size > 500) cancelledJobs.delete(cancelledJobs.values().next().value);
            log(`Job ${msg.jobId} 标记为已取消（best-effort，已开打无法撤回）。`);
          }
        } else if (msg.type === 'print') {
          // v1.30.2（B1）代理端去重：
          // - admit：同 jobId+attempt 在 5 分钟短窗内已完成 → 短路回执 completed（不打印），幂等重放无害；
          // - shouldRun：同 jobId 还有更新的 attempt 在队 → 旧 attempt 丢弃（不打印、不回执，
          //   让新 attempt 单次出纸单次回执）；丢弃路径也按已完成登记短窗。
          const verdict = printDeduper.admit(msg);
          if (verdict === 'skip-duplicate') {
            log(`Print job ${msg.jobId} attempt=${msg.attempt ?? 'N/A'} 去重：该 attempt 近期已完成，短路回执 completed（不打印）。`);
            notifyUpdate(msg.jobId, { status: 'completed' }, msg.attempt);
          } else {
            jobQueue = jobQueue
              .then(() => {
                if (!printDeduper.shouldRun(msg)) {
                  log(`Print job ${msg.jobId} attempt=${msg.attempt ?? 'N/A'} 去重：同任务已有更新的 attempt 在队，丢弃本条（不打印、不回执）。`);
                  printDeduper.done(msg.jobId, msg.attempt);
                  return;
                }
                return handlePrintJob(msg);
              })
              .catch((e) => log(`Print queue error: ${e.message}`));
          }
        } else if (msg.type === 'agent_config') {
          handleAgentConfig(msg);
        } else if (msg.type === 'agent_config_validate') {
          handleAgentConfigValidate(msg);
        }
      } catch (e) {
        log(`Error processing message: ${e.message}`);
      }
    });

    ws.on('close', (code) => {
      if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
      // 断线即清空协议档案：新连接会重新下发；在此之前任何原始指令一律拒发（fail-closed）。
      printerProfiles = {};
      const hint = code === 4001 ? '（鉴权失败：请检查 agent.json token 与服务端打印代理令牌一致）' : '';
      log(`Disconnected from server${hint}. Reconnecting in 10s...`);
      setStatus(code === 4001 ? '✕ UNAUTHORIZED' : '○ RECONNECTING...', 'warn');
      reconnectTimer = setTimeout(connectWebSocket, 10000);
    });

    ws.on('error', (err) => { log(`WebSocket error: ${err.message}`); try { ws.close(); } catch (e) {} });
  } catch (e) {
    log(`Connection failed: ${e.message}. Retrying in 30s...`);
    reconnectTimer = setTimeout(connectWebSocket, 30000);
  }
}

function reconnectNow() {
  log('手动重新连接…');
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  connectWebSocket();
}

// 回报任务状态给服务端（Bearer AGENT_TOKEN 鉴权；使用与 WS 相同的 TLS/CA 选项兼容自签名 HTTPS）。
// attempt 随派发消息下发，回执原样带回——服务端据此拒绝过期/重复回执（v1.29.2）。
function notifyUpdate(jobId, result, attempt) {
  return new Promise((resolve) => {
    try {
      const u = new URL(`${SERVER_URL}/api/print/update`);
      const isHttps = u.protocol === 'https:';
      const mod = isHttps ? https : http;
      const payload = { jobId, agentId: AGENT_ID, status: result.status || (result.success ? 'completed' : 'error'), error: result.error || null };
      if (attempt !== undefined && attempt !== null) payload.attempt = attempt;
      const body = JSON.stringify(payload);
      const req = mod.request({
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port || (isHttps ? 443 : 80),
        path: u.pathname + u.search,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'Authorization': `Bearer ${AGENT_TOKEN}`,
        },
        ...(isHttps ? buildTlsOptions() : {}),
      }, (res) => { res.resume(); res.on('end', resolve); });
      req.setTimeout(10000, () => { try { req.destroy(); } catch (e) {} resolve(); });
      req.on('error', () => resolve());
      req.write(body);
      req.end();
    } catch (e) { /* 状态回报失败不影响本地打印 */ resolve(); }
  });
}

// ---------------------------------------------------------------------------
// v1.30.0: server-managed runtime config (web config center)
// ---------------------------------------------------------------------------

function snapshotRuntime() { return JSON.parse(JSON.stringify(RUNTIME)); }

function runtimeCapabilities() {
  return {
    transports: ['driver', ...(hasZpl() ? ['zpl', 'tspl'] : []), ...(hasBartender() ? ['bartender'] : [])],
    rawTargets: Object.entries(RUNTIME.zplPrinters).map(([id, address]) => ({ id, address: String(address || '') })),
    bartenderTemplates: hasBartender() ? RUNTIME.bartender.templates.map(t => t.name) : [],
  };
}

// Payload for the agent window: where the config comes from, its version, the
// transports it yields, and the last web-pushed result. Pushed on window load
// (agent:init) and whenever a remote config is applied or rejected.
function uiConfigState() {
  const caps = runtimeCapabilities();
  const zplCount = Object.keys(RUNTIME.zplPrinters).length;
  return {
    source: runtimeSource,
    version: runtimeVersion,
    allowRemote: BOOTSTRAP.allowRemoteConfig,
    transportsText: `${caps.transports.join(', ')}${zplCount ? ` (${zplCount} 个直发目标)` : ''}`,
    btNames: caps.bartenderTemplates.join(', '),
    result: lastConfigResult,
  };
}

function sendWs(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(payload)); return true; } catch (e) { /* ignore */ }
  }
  return false;
}

function sendConfigAck(version, ok, errors, warnings) {
  const caps = runtimeCapabilities();
  sendWs({
    type: 'agent_config_ack',
    version,
    ok,
    errors: Array.isArray(errors) ? errors : [],
    warnings: Array.isArray(warnings) ? warnings : [],
    runtime: snapshotRuntime(),
    ...caps,
  });
}

function validateIncomingConfig(config) {
  return validateRuntimeConfig(config, { allowedExeDirs: BOOTSTRAP.allowedExeDirs });
}

function handleAgentConfig(msg) {
  const version = Number(msg.version) || 0;
  if (!BOOTSTRAP.allowRemoteConfig) {
    const errors = [{ field: 'allowRemoteConfig', message: '本机 agent.json 已设置 allowRemoteConfig=false，拒绝远程配置' }];
    log(`已拒绝远程配置 v${version}：本机 agent.json 设置了 allowRemoteConfig=false`);
    sendConfigAck(version, false, errors, []);
    lastConfigResult = { ok: false, version, errors, at: new Date().toISOString() };
    sendUI('agent:config', uiConfigState());
    return;
  }
  if (msg.useLocal) {
    RUNTIME = cloneRuntime(BOOTSTRAP.localRuntime);
    runtimeSource = 'local';
    runtimeVersion = 0;
    lastConfigResult = null;
    log('已恢复为本地 agent.json 打印配置。');
    sendConfigAck(version, true, [], []);
    sendUI('agent:config', uiConfigState());
    return;
  }
  const check = validateIncomingConfig(msg.config);
  if (!check.ok) {
    const detail = check.errors.map(e => `${e.field}: ${e.message}`).join('；');
    log(`远程配置 v${version} 被拒绝（旧配置继续生效）：${detail}`);
    sendConfigAck(version, false, check.errors, check.warnings);
    lastConfigResult = { ok: false, version, errors: check.errors, at: new Date().toISOString() };
    sendUI('agent:config', uiConfigState());
    return;
  }
  // Fail-safe applies: only a fully valid config replaces the runtime.
  RUNTIME = check.normalized;
  runtimeSource = 'server';
  runtimeVersion = version;
  for (const w of check.warnings) log(`配置提醒：${w.field}: ${w.message}`);
  log(`已应用服务端打印配置 v${version}（免重启生效）：直发地址 ${Object.keys(RUNTIME.zplPrinters).length} 条，BarTender 模板 ${RUNTIME.bartender.templates.length} 个。`);
  sendConfigAck(version, true, [], check.warnings);
  lastConfigResult = { ok: true, version, errors: [], at: new Date().toISOString() };
  sendUI('agent:config', uiConfigState());
}

function handleAgentConfigValidate(msg) {
  const reqId = String(msg.reqId || '');
  if (!BOOTSTRAP.allowRemoteConfig) {
    sendWs({
      type: 'agent_config_validate_result', reqId, ok: false,
      errors: [{ field: 'allowRemoteConfig', message: '本机 agent.json 已设置 allowRemoteConfig=false，拒绝远程配置' }],
      warnings: [],
    });
    return;
  }
  const check = validateIncomingConfig(msg.config);
  sendWs({ type: 'agent_config_validate_result', reqId, ok: check.ok, errors: check.errors, warnings: check.warnings });
  log(`配置检测${check.ok ? '通过' : '未通过' + (check.errors.length ? '：' + check.errors.map(e => `${e.field}: ${e.message}`).join('；') : '')}`);
}

function clampCopies(raw) {
  const n = parseInt(String(raw ?? 1), 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(500, n);
}

// 本机打印机自检（v1.29.2 引入，v1.30.3 抽到 printer-check.js 并在空清单时 fail-closed，
// 见该文件头注释）：checkLocalPrinter / setEnumeratedPrinters 由顶部 require 提供。

// driver：把服务端渲染好的标签 HTML 载入隐藏打印窗口并驱动系统打印机。
async function printDriver(msg) {
  const local = checkLocalPrinter(msg.printerId);
  if (!local.ok) return { success: false, error: local.error };
  const html = msg.html || '';
  if (!html.trim()) return { success: false, error: '缺少标签 HTML' };
  createPrintWorker();
  if (!printWorker || printWorker.isDestroyed()) createPrintWorker();

  await printWorker.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  await new Promise(resolve => setTimeout(resolve, 800));

  const printSettings = {
    silent: true,
    printBackground: true,
    deviceName: local.id || undefined, // 注册的打印机 id 即系统 deviceName
    copies: clampCopies(msg.copies),
    color: false,
    scaleFactor: 100
  };
  log(`Printing ${msg.count || ''} label(s) to ${local.id || 'default printer'} via driver...`);

  return await new Promise((resolve) => {
    const timeout = setTimeout(() => resolve({ success: false, error: 'Print timeout (30s)' }), 30000);
    printWorker.webContents.print(printSettings, (success, errorType) => {
      clearTimeout(timeout);
      resolve(success ? { success: true } : { success: false, error: errorType });
    });
  });
}

// raw：向网络/RAW9100 打印机直投原始指令（ZPL/TSPL）。
// 双重安全约束：
//   1) 服务端下发的协议档案必须「已确认 + 协议一致 + 品牌家族匹配」，否则拒发——
//      错协议字节会让打印机等待未知指令而卡死；
//   2) 仅允许本地配置的白名单地址（agent.json zplPrinters[printerId]），
//      绝不接受消息里的任意 host:port（防局域网 SSRF 探测内网端口）。
function printRaw(msg, protocol) {
  return new Promise((resolve) => {
    const gate = checkRawSendAllowed({ printerId: msg.printerId, protocol, profile: printerProfiles[msg.printerId] });
    if (!gate.ok) return resolve({ success: false, error: gate.error });
    const payload = protocol === 'tspl' ? msg.tspl : msg.zpl;
    const check = validateRawPayload(protocol, payload);
    if (!check.ok) return resolve({ success: false, error: check.error });

    const parse = (s) => { const m = String(s || '').match(/^([^:/]+):(\d+)$/); return m ? { host: m[1], port: parseInt(m[2], 10) } : null; };
    const cfgAddr = RUNTIME.zplPrinters && Object.prototype.hasOwnProperty.call(RUNTIME.zplPrinters, msg.printerId)
      ? RUNTIME.zplPrinters[msg.printerId]
      : null;
    const picked = cfgAddr ? parse(cfgAddr) : null;
    if (!picked) {
      return resolve({ success: false, error: `打印机 ${msg.printerId || '(未指定)'} 未配置网络直发地址（可在网页「打印设备 → 代理配置」或本地 agent.json 的 zplPrinters 配置，格式 "IP:端口"）` });
    }

    log(`${protocol.toUpperCase()} -> ${picked.host}:${picked.port} (printerId=${msg.printerId})`);
    const sock = new net.Socket();
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; try { sock.destroy(); } catch (e) {} resolve(r); } };
    sock.setTimeout(15000);
    sock.once('connect', () => {
      // 按 UTF-8 发送（ZPL 中文需 ^CI28；ASCII 载荷字节完全相同）。
      sock.write(Buffer.from(String(payload), 'utf8'), () => done({ success: true }));
    });
    sock.once('error', (e) => done({ success: false, error: `${protocol.toUpperCase()}: ` + e.message }));
    sock.once('timeout', () => done({ success: false, error: `${protocol.toUpperCase()} 打印机连接超时` }));
    sock.connect(picked.port, picked.host);
  });
}

// CSV 字段转义：含引号/逗号/换行时加引号，内部引号翻倍。
function csvEscape(v) {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

// 记录数组 -> CSV 文本（列取所有记录键的并集，保持稳定列序）。
function buildCsv(rows) {
  const keys = [];
  for (const r of rows) for (const k of Object.keys(r)) if (!keys.includes(k)) keys.push(k);
  const lines = [keys.join(',')];
  for (const r of rows) lines.push(keys.map(k => csvEscape(r[k])).join(','));
  return '\uFEFF' + lines.join('\r\n') + '\r\n'; // UTF-8 BOM：BarTender 读中文 CSV 不乱码
}

// 组装 BarTender 命令行。默认集为 best-effort（不同版本/许可可能需微调）；
// 可在 agent.json 用 bartender.args 覆盖，占位符：{template} {csv} {printer}。
function buildBtArgs(template, csvPath, printer) {
  if (RUNTIME.bartender.args) {
    return RUNTIME.bartender.args.map(a => String(a)
      .replace('{template}', template).replace('{csv}', csvPath).replace('{printer}', printer || ''));
  }
  const args = ['/F=' + template, '/D=' + csvPath, '/P', '/NOLOGO'];
  if (printer) args.push('/PRN=' + printer); // 尽力而为：指定打印机（留空则由 .btw 模板决定）
  return args;
}

// bartender：把本次任务的记录数据（全部字段）写成 CSV，喂给所选 .btw 模板打印。
// 模板由消息里的 btName（显示名）在 agent.json bartender.templates 清单中选出；
// 每个 .btw 自行控制尺寸/形状/内容，只映射 CSV 中它需要的列。
// 注意：此渠道不消费服务端渲染的 html/zpl，只用 msg.data。
function printBartender(msg) {
  return new Promise((resolve) => {
    try {
      if (!hasBartender()) return resolve({ success: false, error: 'BarTender 未启用或 exe 不存在（当前打印配置）' });
      const rows = Array.isArray(msg.data) ? msg.data : [];
      if (!rows.length) return resolve({ success: false, error: '任务未携带记录数据 data（服务端版本过旧？BarTender 渠道需要 data 数组）' });
      // 按显示名解析模板；未选/未匹配则报错（不回退到某个默认模板，避免打错标签）。
      const btName = String(msg.btName || '').trim();
      const entry = btName ? RUNTIME.bartender.templates.find(t => t.name === btName) : null;
      if (!entry) {
        const avail = RUNTIME.bartender.templates.map(t => t.name).join(' / ') || '（无）';
        return resolve({ success: false, error: `未找到 BarTender 模板「${btName || '未选择'}」。可用模板：${avail}` });
      }
      if (!fs.existsSync(entry.btw)) return resolve({ success: false, error: 'BarTender 模板不存在: ' + entry.btw });

      const usingTmp = !RUNTIME.bartender.dataDir;
      const dir = RUNTIME.bartender.dataDir || os.tmpdir();
      fs.mkdirSync(dir, { recursive: true });
      const safeJobId = String(msg.jobId || Date.now()).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || String(Date.now());
      const csvPath = path.join(dir, `plb-job-${safeJobId}.csv`);
      fs.writeFileSync(csvPath, buildCsv(rows), 'utf8');
      const cleanupCsv = () => { if (usingTmp) { try { fs.rmSync(csvPath, { force: true }); } catch (e) {} } };

      // 目标打印机：模板项自带 printer 优先（本机配置，视为管理员已确认），否则用消息里的 printerId。
      const printer = entry.printer || msg.printerId || '';
      if (!entry.printer && msg.printerId) {
        const local = checkLocalPrinter(msg.printerId);
        if (!local.ok) return resolve({ success: false, error: local.error });
      }
      const args = buildBtArgs(entry.btw, csvPath, printer);
      log(`BarTender [${entry.name}] -> ${RUNTIME.bartender.exe} ${args.join(' ')}`);
      const child = spawn(RUNTIME.bartender.exe, args, { windowsHide: true });
      let stderr = '';
      child.stderr.on('data', d => { stderr += String(d); if (stderr.length > 4000) stderr = stderr.slice(0, 4000); });
      const killer = setTimeout(() => { try { child.kill(); } catch (e) {} }, 60000);
      child.on('error', (e) => { clearTimeout(killer); cleanupCsv(); resolve({ success: false, error: 'BarTender 启动失败: ' + e.message }); });
      child.on('exit', (code) => {
        clearTimeout(killer);
        cleanupCsv();
        // BarTender 命令行打印：退出码 0 视为已送打；非 0 附带 stderr 回报。
        resolve(code === 0 ? { success: true } : { success: false, error: `BarTender 退出码 ${code}${stderr.trim() ? ': ' + stderr.trim() : ''}` });
      });
    } catch (e) {
      resolve({ success: false, error: 'BarTender: ' + e.message });
    }
  });
}

async function handlePrintJob(msg) {
  const jobId = msg.jobId;
  // v1.25.5：任务开始 → 暂停空闲销毁；任务结束 → 重新计时（5 分钟无任务才释放隐藏窗口）。
  jobInFlight = true;
  clearPrintWorkerIdle();
  // 已被取消：跳过打印（不调用 webContents.print / net），仅回报 cancelled。
  if (cancelledJobs.has(jobId)) {
    cancelledJobs.delete(jobId);
    log(`Print job ${jobId} skipped: cancelled before printing.`);
    await notifyUpdate(jobId, { status: 'cancelled' }, msg.attempt);
    // v1.30.2（B1）：取消收尾同样登记去重短窗——同 attempt 的重复消息只短路回执，不再打印。
    printDeduper.done(jobId, msg.attempt);
    jobInFlight = false;
    schedulePrintWorkerIdle();
    return;
  }
  let result;
  try {
    if (msg.transport === 'zpl') result = await printRaw(msg, 'zpl');
    else if (msg.transport === 'tspl') result = await printRaw(msg, 'tspl');
    else if (msg.transport === 'bartender') result = await printBartender(msg);
    else if (msg.transport === 'driver') result = await printDriver(msg);
    else result = { success: false, error: `未知传输类型: ${msg.transport}` };
  } catch (e) {
    result = { success: false, error: e.message };
  }

  log(`Print job ${jobId} ${result.success ? 'completed' : 'failed'}${result.error ? ': ' + result.error : ''}`);
  await notifyUpdate(jobId, result, msg.attempt);
  // v1.30.2（B1）：打印收尾登记去重短窗（成功/失败都算「处理过」，重复消息只短路回执）。
  printDeduper.done(jobId, msg.attempt);
  cancelledJobs.delete(jobId);

  // 清理驱动打印窗口内容，并重排空闲销毁定时器
  if (printWorker && !printWorker.isDestroyed()) { try { printWorker.loadURL('about:blank'); } catch (e) {} }
  if (!result.success && printWorker && !printWorker.isDestroyed()) { /* 保留窗口供下次复用；错误已由 notifyUpdate 上报 */ }
  jobInFlight = false;
  schedulePrintWorkerIdle();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 480,
    height: 640,
    show: !START_MINIMIZED,
    icon: path.join(__dirname, '../client/public/favicon.ico'),
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
    },
    autoHideMenuBar: true,
    title: 'CCCAP-PLB Print Agent v2'
  });

  const caps = runtimeCapabilities();
  const transports = caps.transports.join(', ');
  const zplCount = Object.keys(RUNTIME.zplPrinters).length;

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
  mainWindow.webContents.on('did-finish-load', () => {
    sendUI('agent:init', {
      serverUrl: SERVER_URL,
      agentId: AGENT_ID,
      agentName: CONFIG.agentName,
      transportsText: `${transports}${zplCount ? ` (${zplCount} 个直发目标)` : ''}`,
      btNames: caps.bartenderTemplates.join(', '),
      config: uiConfigState(),
    });
    sendUI('agent:status', lastStatus);
    if (lastPrinters.length) sendUI('agent:printers', lastPrinters);
    for (const line of recentLogs) sendUI('agent:log', line);
  });

  // 关窗 → 隐藏到托盘，不退出。
  mainWindow.on('close', (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      mainWindow.hide();
      log('窗口已隐藏到托盘（代理仍在运行）。');
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });

  if (START_MINIMIZED) mainWindow.hide();
}

// 生成 16x16 纯色托盘图标（BGRA 位图缓冲，无需外部资源文件）。
function makeTrayIcon() {
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    buf[i * 4] = 50;      // B
    buf[i * 4 + 1] = 125; // G
    buf[i * 4 + 2] = 46;  // R  (#2e7d32 品牌绿)
    buf[i * 4 + 3] = 255; // A
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

function showMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) { createWindow(); }
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
}

function toggleMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    mainWindow.hide();
  } else {
    showMainWindow();
  }
}

function createTray() {
  try {
    tray = new Tray(makeTrayIcon());
    tray.setToolTip(`CCCAP-PLB Print Agent — ${CONFIG.agentName}`);
    const menu = Menu.buildFromTemplate([
      { label: '显示状态窗口', click: () => showMainWindow() },
      { label: '重新连接', click: () => reconnectNow() },
      { type: 'separator' },
      { label: '退出', click: () => { app.isQuitting = true; app.quit(); } },
    ]);
    tray.setContextMenu(menu);
    tray.on('click', () => toggleMainWindow()); // 左键切换显隐
  } catch (e) {
    log(`托盘初始化失败（窗口关闭将退化为直接退出）：${e.message}`);
    tray = null;
  }
}

// ---------------------------------------------------------------------------
// 生命周期
// ---------------------------------------------------------------------------
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  // 已有实例：直接退出，避免启动两个代理。
  app.quit();
} else {
  app.on('second-instance', (event, argv) => {
    // 二次启动：系统自动拉起（--start-minimized）时静默复用已有实例，不抢焦点；手动双击才聚焦窗口。
    if (Array.isArray(argv) && (argv.includes('--start-minimized') || argv.includes('--hidden'))) return;
    showMainWindow();
  });

  app.whenReady().then(() => {
    createWindow();
    createTray();
    // 给窗口一点渲染时间再连接
    setTimeout(connectWebSocket, 1000);

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  // 托盘常驻：所有窗口关闭（隐藏）也绝不退出，保持 tray + ws 存活。
  app.on('window-all-closed', () => { /* no-op：由托盘“退出”驱动真正退出 */ });

  app.on('before-quit', () => {
    app.isQuitting = true;
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    clearPrintWorkerIdle();
    teardownSocket();
    if (printWorker && !printWorker.isDestroyed()) printWorker.destroy();
    if (tray) { try { tray.destroy(); tray = null; } catch (e) {} }
  });
}
