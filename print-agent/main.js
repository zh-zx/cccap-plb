const { app, BrowserWindow } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs');
const net = require('net');
const crypto = require('crypto');
const WebSocket = require('ws');

const SERVER_URL = process.env.PLB_SERVER_URL || 'http://localhost:7801';
const AGENT_TOKEN = process.env.PLB_AGENT_TOKEN || '';

// 稳定的代理身份：优先 env PLB_AGENT_ID，否则读取/落盘到 userData 下的小文件，多机部署时可辨识。
function getAgentId() {
  if (process.env.PLB_AGENT_ID) return process.env.PLB_AGENT_ID;
  const file = path.join(app.getPath('userData'), 'plb-agent-id.txt');
  try { const s = fs.readFileSync(file, 'utf8').trim(); if (s) return s; } catch (e) { /* 首启无文件 */ }
  const id = crypto.randomUUID();
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, id); } catch (e) { /* 只读安装目录：退化为进程内临时 id */ }
  return id;
}
const AGENT_ID = getAgentId();
const WS_URL = SERVER_URL.replace(/^http/, 'ws') + '/ws/print-agent'
  + '?token=' + encodeURIComponent(AGENT_TOKEN) + '&agentId=' + encodeURIComponent(AGENT_ID);

let mainWindow = null;
let ws = null;
let reconnectTimer = null;
let printWorker = null;

// Disable hardware acceleration to prevent freezing
app.disableHardwareAcceleration();

function createPrintWorker() {
  if (printWorker && !printWorker.isDestroyed()) return;
  printWorker = new BrowserWindow({
    show: false,
    skipTaskbar: true,
    webPreferences: { nodeIntegration: true, contextIsolation: false, offscreen: false }
  });
  printWorker.on('closed', () => { printWorker = null; });
}

function log(msg) {
  const timestamp = new Date().toLocaleTimeString();
  console.log(`[${timestamp}] ${msg}`);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.executeJavaScript(`document.getElementById('log').innerHTML += '<div>${msg.replace(/</g, '&lt;').replace(/>/g, '&gt;')}</div>'`).catch(() => {});
  }
}

function connectWebSocket() {
  if (ws) { try { ws.close(); } catch (e) {} ws = null; }

  log(`Connecting to CCCAP-PLB server at ${WS_URL}...`);

  try {
    ws = new WebSocket(WS_URL);

    ws.on('open', () => {
      log(`Connected to server (agentId=${AGENT_ID}).`);
      // 上报本代理能力：主机名 + 打印机清单（id/name）+ 支持的传输方式。
      const wc = (mainWindow && !mainWindow.isDestroyed()) ? mainWindow.webContents : null;
      const listP = wc ? wc.getPrintersAsync() : Promise.resolve([]);
      listP.then(printers => {
        const payload = {
          type: 'register',
          agentId: AGENT_ID,
          name: os.hostname(),
          printers: printers.map(p => ({ id: p.name, name: p.displayName || p.name })),
          transports: ['driver'],
        };
        // 若配置了 ZPL 网络打印机默认地址，则声明支持 zpl 透传。
        if (process.env.PLB_ZPL_HOST || process.env.PLB_ZPL_PRINTER_ID) payload.transports.push('zpl');
        ws.send(JSON.stringify(payload));
        log(`Available printers: ${payload.printers.map(p => p.name).join(', ') || '无'}`);

        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.executeJavaScript(`
            document.getElementById('status').innerHTML = '<span style="color:#2e7d32">● CONNECTED</span>';
            document.getElementById('printers').innerHTML = '${payload.printers.map(p => p.name).join('<br/>').replace(/'/g, "\\'")}';
          `).catch(() => {});
        }
      }).catch(() => {});
    });

    ws.on('message', async (data) => {
      try {
        const msg = JSON.parse(data.toString());
        log(`Received: ${msg.type} jobId=${msg.jobId || 'N/A'} transport=${msg.transport || 'driver'}`);
        if (msg.type === 'print') { await handlePrintJob(msg); }
      } catch (e) {
        log(`Error processing message: ${e.message}`);
      }
    });

    ws.on('close', () => {
      log('Disconnected from server. Reconnecting in 10s...');
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.executeJavaScript(`document.getElementById('status').innerHTML = '<span style="color:orange">○ RECONNECTING...</span>'`).catch(() => {});
      }
      reconnectTimer = setTimeout(connectWebSocket, 10000);
    });

    ws.on('error', (err) => { log(`WebSocket error: ${err.message}`); try { ws.close(); } catch (e) {} });
  } catch (e) {
    log(`Connection failed: ${e.message}. Retrying in 30s...`);
    reconnectTimer = setTimeout(connectWebSocket, 30000);
  }
}

// 回报任务状态给服务端（Bearer AGENT_TOKEN 鉴权）。
async function notifyUpdate(jobId, result) {
  try {
    await fetch(`${SERVER_URL}/api/print/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${AGENT_TOKEN}` },
      body: JSON.stringify({ jobId, status: result.success ? 'completed' : 'error', error: result.error || null })
    });
  } catch (e) { /* 状态回报失败不影响本地打印 */ }
}

// driver：把服务端渲染好的标签 HTML 载入隐藏打印窗口并驱动系统打印机。
async function printDriver(msg) {
  const html = msg.html || '';
  if (!html.trim()) return { success: false, error: '缺少标签 HTML' };
  createPrintWorker();
  if (!printWorker || printWorker.isDestroyed()) createPrintWorker();

  await printWorker.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  await new Promise(resolve => setTimeout(resolve, 800));

  const printSettings = {
    silent: true,
    printBackground: true,
    deviceName: msg.printerId || undefined, // 注册的打印机 id 即系统 deviceName
    copies: parseInt(msg.copies, 10) || 1,
    color: false,
    scaleFactor: 100
  };
  log(`Printing ${msg.count || ''} label(s) to ${msg.printerId || 'default printer'} via driver...`);

  return await new Promise((resolve) => {
    const timeout = setTimeout(() => resolve({ success: false, error: 'Print timeout (30s)' }), 30000);
    printWorker.webContents.print(printSettings, (success, errorType) => {
      clearTimeout(timeout);
      resolve(success ? { success: true } : { success: false, error: errorType });
    });
  });
}

// zpl：向网络/RAW9100 打印机直投原始 ZPL 指令。地址取自 msg.printerId（host:port）否则 env 默认。
function printZpl(msg) {
  return new Promise((resolve) => {
    let host = '', port = 9100;
    const m = String(msg.printerId || '').match(/^([^:/]+):(\d+)$/);
    if (m) { host = m[1]; port = parseInt(m[2], 10); }
    else if (process.env.PLB_ZPL_PRINTER_ID) {
      const d = String(process.env.PLB_ZPL_PRINTER_ID).match(/^([^:/]+):(\d+)$/);
      if (d) { host = d[1]; port = parseInt(d[2], 10); }
    }
    if (!host && process.env.PLB_ZPL_HOST) { host = process.env.PLB_ZPL_HOST; port = parseInt(process.env.PLB_ZPL_PORT || '9100', 10); }
    if (!host) return resolve({ success: false, error: 'ZPL 打印机地址未配置（printerId 需为 host:port 或设 PLB_ZPL_HOST）' });
    if (!msg.zpl || !String(msg.zpl).trim()) return resolve({ success: false, error: '缺少 ZPL 内容' });

    const sock = new net.Socket();
    let settled = false;
    const done = (r) => { if (!settled) { settled = true; try { sock.destroy(); } catch (e) {} resolve(r); } };
    sock.setTimeout(15000);
    sock.once('connect', () => { sock.write(String(msg.zpl), 'latin1', () => done({ success: true })); });
    sock.once('error', (e) => done({ success: false, error: 'ZPL: ' + e.message }));
    sock.once('timeout', () => done({ success: false, error: 'ZPL 打印机连接超时' }));
    sock.connect(port, host);
  });
}

async function handlePrintJob(msg) {
  const jobId = msg.jobId;
  let result;
  try {
    if (msg.transport === 'zpl') result = await printZpl(msg);
    else if (msg.transport === 'driver') result = await printDriver(msg);
    else result = { success: false, error: `未知传输类型: ${msg.transport}` };
  } catch (e) {
    result = { success: false, error: e.message };
  }

  log(`Print job ${jobId} ${result.success ? 'completed' : 'failed'}${result.error ? ': ' + result.error : ''}`);
  await notifyUpdate(jobId, result);

  // 清理驱动打印窗口
  if (printWorker && !printWorker.isDestroyed()) { try { printWorker.loadURL('about:blank'); } catch (e) {} }
  if (!result.success && printWorker && !printWorker.isDestroyed()) { /* 保留窗口供下次复用；错误已由 notifyUpdate 上报 */ }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 480,
    height: 640,
    icon: path.join(__dirname, '../client/public/favicon.svg'),
    webPreferences: { nodeIntegration: true, contextIsolation: false },
    autoHideMenuBar: true,
    title: 'CCCAP-PLB Print Agent v2'
  });

  mainWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`
<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><style>
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; margin: 0; padding: 20px; background: #f0fdf4; }
  .card { background: white; border-radius: 16px; padding: 24px; box-shadow: 0 4px 24px rgba(0,0,0,0.06); }
  h1 { color: #2e7d32; font-size: 20px; margin: 0 0 4px 0; }
  .subtitle { color: #666; font-size: 12px; margin-bottom: 20px; }
  .status-bar { background: #e8f5e9; border-radius: 12px; padding: 12px 16px; margin-bottom: 16px; font-size: 14px; font-weight: bold; }
  #status { color: #666; }
  .section-title { font-size: 10px; font-weight: bold; color: #999; text-transform: uppercase; letter-spacing: 1px; margin: 16px 0 8px 0; }
  #printers { font-size: 12px; color: #333; line-height: 1.8; }
  #log { font-size: 11px; color: #666; font-family: 'Courier New', monospace; max-height: 240px; overflow-y: auto; background: #fafafa; border-radius: 8px; padding: 12px; margin-top: 8px; }
  .footer { text-align: center; font-size: 10px; color: #bbb; margin-top: 20px; }
  .config { font-size: 11px; background: #f5f5f5; border-radius: 8px; padding: 8px 12px; margin: 4px 0; }
  .config span { font-weight: bold; color: #333; }
</style></head>
<body>
  <div class="card">
    <h1>CCCAP-PLB Print Agent</h1>
    <div class="subtitle">v2.0.0 — LAN Thermal Label Printer Service</div>
    <div class="status-bar">
      <div id="status">○ CONNECTING...</div>
    </div>
    <div class="config"><span>Server:</span> ${SERVER_URL}</div>
    <div class="config"><span>Agent ID:</span> ${AGENT_ID}</div>
    <div class="config"><span>Transports:</span> driver${(process.env.PLB_ZPL_HOST || process.env.PLB_ZPL_PRINTER_ID) ? ', zpl' : ''}</div>
    <div class="section-title">Available Printers</div>
    <div id="printers">Loading...</div>
    <div class="section-title">Activity Log</div>
    <div id="log">Starting print agent...</div>
    <div class="footer">CIP-CCCAP &bull; CCCAP-PLB</div>
  </div>
  <script>
    document.title = 'CCCAP-PLB Print Agent';
  </script>
</body>
</html>
  `)}`);

  mainWindow.on('closed', () => { mainWindow = null; });
}

app.whenReady().then(() => {
  createWindow();
  // Give the window a moment to render, then connect
  setTimeout(connectWebSocket, 1000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (ws) { try { ws.close(); } catch (e) {} }
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (ws) { try { ws.close(); } catch (e) {} }
  if (printWorker && !printWorker.isDestroyed()) printWorker.destroy();
});
