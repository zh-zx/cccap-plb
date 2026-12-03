import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeUserAndToken } from './helpers.js';
import { localLaunchInfo, launchLocalAgent, ensureAgentToken } from '../src/services/print-agent-launcher.js';

function tempDir(prefix = 'plb-agent-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeAgentDir({ withElectron = true } = {}) {
  const dir = tempDir('plb-agent-fake-');
  fs.writeFileSync(path.join(dir, 'main.js'), '// fake print-agent entry');
  if (withElectron) {
    fs.mkdirSync(path.join(dir, 'node_modules', 'electron', 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'electron', 'dist', 'electron.exe'), '');
  }
  return dir;
}

async function setup() {
  const dir = tempDir('plb-agentlaunch-test-');
  process.env.PLB_DB_PATH = path.join(dir, 'test.db');
  process.env.JWT_SECRET = 'test-secret-0123456789abcdef';
  const { initDb } = await import('../src/db/connection.js');
  initDb();
  const { runMigrations } = await import('../src/db/schema.js');
  runMigrations();
  // 设置缓存是模块级的：同一测试进程切换临时库后必须清掉，否则读到上一个库的值。
  const { clearSettingsCache } = await import('../src/db/settings.js');
  clearSettingsCache();

  const authRoutes = (await import('../src/routes/auth.js')).default;
  const printRoutes = (await import('../src/routes/print.js')).default;
  const app = Fastify();
  await app.register(cors, { origin: true });
  app.printAgents = new Map();
  await app.register(async (f) => {
    await f.register(authRoutes);
    await f.register(printRoutes);
  });
  await app.ready();
  return { app };
}

test('localLaunchInfo：缺少 print-agent 目录时不可启动并给出中文原因', () => {
  const r = localLaunchInfo({ agentDir: path.join(os.tmpdir(), `plb-no-agent-${Date.now()}`) });
  assert.equal(r.canLaunch, false);
  assert.match(r.reason, /print-agent/);
});

test('localLaunchInfo：未安装 electron 依赖时提示 npm install', () => {
  const dir = fakeAgentDir({ withElectron: false });
  const r = localLaunchInfo({ agentDir: dir, platform: 'win32' });
  assert.equal(r.canLaunch, false);
  assert.match(r.reason, /npm install/);
});

test('localLaunchAgent：以最小化托盘方式启动，并把服务端地址与令牌注入环境变量', () => {
  const dir = fakeAgentDir();
  const calls = [];
  const fakeSpawn = (exe, args, opts) => {
    calls.push({ exe, args, opts });
    return { pid: 4321, unref() {}, exitCode: null, killed: false };
  };
  const r = launchLocalAgent({
    serverUrl: 'https://localhost:8443', token: 'secret-token', agentDir: dir, platform: 'win32', spawnImpl: fakeSpawn,
  });
  assert.equal(r.launched, true);
  assert.equal(r.pid, 4321);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['.', '--start-minimized']);
  assert.equal(calls[0].opts.cwd, dir);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.env.PLB_SERVER_URL, 'https://localhost:8443');
  assert.equal(calls[0].opts.env.PLB_AGENT_TOKEN, 'secret-token');
});

test('localLaunchAgent：未配置令牌时拒绝启动且不调用 spawn', () => {
  const dir = fakeAgentDir();
  let called = false;
  const r = launchLocalAgent({
    serverUrl: 'http://localhost:7801', token: '', agentDir: dir, platform: 'win32',
    spawnImpl: () => { called = true; throw new Error('spawn should not be called'); },
  });
  assert.equal(r.launched, false);
  assert.equal(called, false);
  assert.match(r.reason, /令牌/);
});

test('ensureAgentToken：为空时生成并固化，二次调用保持一致', async () => {
  const { app } = await setup();
  const t1 = ensureAgentToken();
  const t2 = ensureAgentToken();
  assert.ok(t1 && t1.length >= 24);
  assert.equal(t1, t2);
  await app.close();
});

test('GET /api/print/agent/launch-info：需要登录，返回本机能力与在线状态', async () => {
  const { app } = await setup();
  const noAuth = await app.inject({ method: 'GET', url: '/api/print/agent/launch-info' });
  assert.equal(noAuth.statusCode, 401);

  const token = await makeUserAndToken(app, { username: 'viewer1', role: 'viewer' });
  const res = await app.inject({ method: 'GET', url: '/api/print/agent/launch-info', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(typeof body.canLaunch, 'boolean');
  assert.equal(body.online, false);
  assert.equal(body.tokenConfigured, false);
  await app.close();
});

test('POST /api/print/agent/launch：仅管理员可用（editor 403）', async () => {
  const { app } = await setup();
  const token = await makeUserAndToken(app, { username: 'editor1', role: 'editor' });
  const res = await app.inject({ method: 'POST', url: '/api/print/agent/launch', headers: { authorization: `Bearer ${token}` } });
  assert.equal(res.statusCode, 403);
  await app.close();
});

test('POST /api/print/agent/launch：本机不可启动时返回 400 中文原因，且不生成令牌、不启动进程', async () => {
  const { app } = await setup();
  const token = await makeUserAndToken(app, { username: 'admin1', role: 'admin' });
  const empty = tempDir('plb-agent-empty-');
  const prev = process.env.PLB_PRINT_AGENT_DIR;
  process.env.PLB_PRINT_AGENT_DIR = empty;
  try {
    const res = await app.inject({ method: 'POST', url: '/api/print/agent/launch', headers: { authorization: `Bearer ${token}` } });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /print-agent/);

    const info = await app.inject({ method: 'GET', url: '/api/print/agent/launch-info', headers: { authorization: `Bearer ${token}` } });
    assert.equal(info.json().tokenConfigured, false);
  } finally {
    if (prev === undefined) delete process.env.PLB_PRINT_AGENT_DIR;
    else process.env.PLB_PRINT_AGENT_DIR = prev;
    await app.close();
  }
});
