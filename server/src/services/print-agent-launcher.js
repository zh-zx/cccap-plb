import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../db/connection.js';
import { getSetting, clearSettingsCache } from '../db/settings.js';

// Launcher for the local print-agent (Electron tray app shipped in <repo>/print-agent).
// The agent normally runs on the machine the printers are attached to. When that machine
// is also the server host, the server can start it for the operator (one click in the UI,
// or automatically with PLB_AUTOSTART_AGENT=1 from 启动系统.bat).

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_AGENT_DIR = path.resolve(__dirname, '../../../print-agent');

function resolveAgentDir(agentDir) {
  if (agentDir) return agentDir;
  return process.env.PLB_PRINT_AGENT_DIR || DEFAULT_AGENT_DIR;
}

// Whether this server host can launch the agent at all; returns a Chinese reason when not.
export function localLaunchInfo({ agentDir, platform = process.platform } = {}) {
  const dir = resolveAgentDir(agentDir);
  if (platform !== 'win32') {
    return { canLaunch: false, reason: '一键启动仅支持 Windows；请在接打印机的电脑上运行 print-agent\\start-agent.bat' };
  }
  if (!fs.existsSync(path.join(dir, 'main.js'))) {
    return { canLaunch: false, reason: '本机没有打印代理程序（print-agent 目录）；如果打印机接在另一台电脑上，请到那台电脑上运行 print-agent\\start-agent.bat' };
  }
  if (!fs.existsSync(path.join(dir, 'node_modules', 'electron', 'dist', 'electron.exe'))) {
    return { canLaunch: false, reason: '打印代理依赖未安装：请在 print-agent 目录执行 npm install（只需一次）' };
  }
  return { canLaunch: true, reason: '' };
}

// Spawn the agent detached with --start-minimized so it lives in the system tray.
// The server URL and token are injected via env (env overrides agent.json), so a
// local agent needs no manual agent.json edits to connect.
export function launchLocalAgent({ serverUrl, token, agentDir, platform = process.platform, spawnImpl = spawn } = {}) {
  const dir = resolveAgentDir(agentDir);
  const info = localLaunchInfo({ agentDir: dir, platform });
  if (!info.canLaunch) return { launched: false, ...info };
  if (!String(token || '').trim()) {
    return { launched: false, canLaunch: false, reason: '尚未配置打印代理令牌（print.agent_token），未启动代理' };
  }
  if (!String(serverUrl || '').trim()) {
    return { launched: false, canLaunch: false, reason: '无法确定服务端地址，未启动代理' };
  }

  const exe = path.join(dir, 'node_modules', 'electron', 'dist', 'electron.exe');
  try {
    const child = spawnImpl(exe, ['.', '--start-minimized'], {
      cwd: dir,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...process.env, PLB_SERVER_URL: serverUrl, PLB_AGENT_TOKEN: token },
    });
    child.unref?.();
    return { launched: true, canLaunch: true, pid: child.pid || null };
  } catch (e) {
    return { launched: false, canLaunch: true, reason: `启动失败：${e.message}` };
  }
}

// The agent token is a shared secret between server and agent. Generate one on first
// local launch / auto-start so the one-click flow works without manual configuration.
// The value is never returned by GET settings (write-only), but the locally launched
// agent receives it via env.
export function ensureAgentToken() {
  const existing = getSetting('print.agent_token', '');
  if (existing) return existing;
  const token = crypto.randomBytes(24).toString('base64url');
  run("INSERT INTO app_setting (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", ['print.agent_token', token]);
  clearSettingsCache();
  return token;
}
