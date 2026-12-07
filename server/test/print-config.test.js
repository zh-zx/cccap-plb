import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeUserAndToken } from './helpers.js';

// v1.30.0 打印代理配置中心：服务端接口 + WS 下发/回报。
// 与 print-devices.test.js 同样的装配顺序：先建共享 printAgents 再挂路由。

const GOOD_CONFIG = {
  zplPrinters: { 'Zebra ZT230': '192.168.1.50:9100' },
  bartender: { enabled: false, exe: '', templates: [], dataDir: '', args: null },
};

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-cfg-test-'));
  process.env.PLB_DB_PATH = path.join(dir, 'test.db');
  process.env.JWT_SECRET = 'test-secret-0123456789abcdef';
  process.env.PLB_CONFIG_VALIDATE_TIMEOUT_MS = '120';
  const { initDb } = await import('../src/db/connection.js');
  initDb();
  const { runMigrations } = await import('../src/db/schema.js');
  runMigrations();

  const authRoutes = (await import('../src/routes/auth.js')).default;
  const printMod = await import('../src/routes/print.js');
  const app = Fastify();
  await app.register(cors, { origin: true });
  app.printAgents = new Map();
  await app.register(async (f) => {
    await f.register(authRoutes);
    await f.register(printMod.default);
  });
  await app.ready();

  const admin = await makeUserAndToken(app, { username: 'admin', password: 'p', role: 'admin' });
  const editor = await makeUserAndToken(app, { username: 'ed', password: 'p', role: 'editor' });
  const viewer = await makeUserAndToken(app, { username: 'vw', password: 'p', role: 'viewer' });
  const operator = await makeUserAndToken(app, { username: 'op', password: 'p', role: 'operator' });
  const tokens = { admin, editor, viewer, operator };

  const sent = [];
  const meta = {
    agentId: 'agent-1', name: '打印间', printers: [{ id: 'Zebra ZT230', name: 'Zebra ZT230' }],
    transports: ['driver', 'zpl', 'tspl', 'bartender'], rawTargets: [], bartenderTemplates: [],
    configApi: 2, configState: null, alive: true,
    socket: { readyState: 1, send(s) { sent.push(JSON.parse(String(s))); } },
  };

  const register = (overrides = {}) => {
    printMod.handleAgentMessage(app, meta, {
      type: 'register', agentId: 'agent-1', name: '打印间',
      printers: [{ id: 'Zebra ZT230', name: 'Zebra ZT230' }],
      transports: ['driver', 'zpl', 'tspl', 'bartender'], rawTargets: [], bartenderTemplates: [],
      configApi: 2,
      configState: { allowRemote: true, source: 'local', version: 0, runtime: GOOD_CONFIG },
      ...overrides,
    });
  };

  const inject = (method, url, payload, token) => app.inject({
    method, url,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload,
  });
  const post = (url, payload, token = admin) => inject('POST', url, payload, token);
  const put = (url, payload, token = admin) => inject('PUT', url, payload, token);
  const get = (url, token = admin) => app.inject({ url, headers: { authorization: `Bearer ${token}` } });
  const view = async (id = 'agent-1') => (await get('/api/print/agent-configs')).json().agents.find(a => a.agentId === id);
  const lastOf = (type) => [...sent].reverse().find(m => m.type === type);
  const ack = (version, ok = true, extra = {}) => printMod.handleAgentMessage(app, meta, {
    type: 'agent_config_ack', version, ok, errors: [], warnings: [], runtime: GOOD_CONFIG, ...extra,
  });
  const waitFor = async (fn, ms = 800) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const v = fn();
      if (v) return v;
      await new Promise(r => setTimeout(r, 5));
    }
    throw new Error('waitFor timeout');
  };

  return { app, tokens, post, put, get, view, register, sent, lastOf, ack, waitFor, printMod, meta };
}

test('权限：写接口仅 admin；viewer/editor 可读；operator 不可读', async () => {
  const { post, put, get, tokens, register } = await setup();
  register();

  for (const role of ['editor', 'viewer']) {
    const save = await post('/api/print/agent-configs/agent-1/save', { config: GOOD_CONFIG }, tokens[role]);
    assert.equal(save.statusCode, 403, `${role} 不能保存`);
    const validate = await post('/api/print/agent-configs/agent-1/validate', { config: GOOD_CONFIG }, tokens[role]);
    assert.equal(validate.statusCode, 403);
    const useLocal = await post('/api/print/agent-configs/agent-1/use-local', {}, tokens[role]);
    assert.equal(useLocal.statusCode, 403);
  }
  assert.equal((await get('/api/print/agent-configs', tokens.viewer)).statusCode, 200);
  assert.equal((await get('/api/print/aliases', tokens.viewer)).statusCode, 200);
  assert.equal((await get('/api/print/agent-configs', tokens.operator)).statusCode, 403);
  assert.equal((await put('/api/print/aliases', { aliases: {} }, tokens.editor)).statusCode, 403);
});

test('保存：版本递增、在线下发、ack 后记录 applied_version', async () => {
  const { post, view, register, lastOf, ack, tokens } = await setup();
  register();

  const r = (await post('/api/print/agent-configs/agent-1/save', { config: GOOD_CONFIG }, tokens.admin)).json();
  assert.equal(r.success, true);
  assert.equal(r.version, 1);
  assert.equal(r.delivered, true);
  const msg = lastOf('agent_config');
  assert.equal(msg.version, 1);
  assert.deepEqual(msg.config, GOOD_CONFIG);

  let v = await view();
  assert.equal(v.online, true);
  assert.equal(v.configApi, 2);
  assert.equal(v.stored.source, 'server');
  assert.equal(v.stored.version, 1);
  assert.equal(v.stored.appliedVersion, 0); // 等待代理确认
  assert.equal(v.stored.ackError, null);
  assert.equal(v.history.length, 1);

  ack(1, true, { transports: ['driver', 'zpl', 'tspl'], bartenderTemplates: [], rawTargets: [{ id: 'Zebra ZT230', address: '192.168.1.50:9100' }] });
  v = await view();
  assert.equal(v.stored.appliedVersion, 1);
  assert.ok(v.stored.ackAt);
  assert.deepEqual(v.transports, ['driver', 'zpl', 'tspl']);
});

test('保存：结构错误 400 且不落库；失败 ack 记 ack_error 且版本不前进', async () => {
  const { app, post, view, register, printMod, meta } = await setup();
  register();

  const bad = await post('/api/print/agent-configs/agent-1/save', {
    config: { zplPrinters: { 'A': 'http://192.168.1.5:9100', 'B': '192.168.1.5:70000' } },
  });
  assert.equal(bad.statusCode, 400);
  assert.ok(bad.json().errors.some(e => e.field.startsWith('zplPrinters.')));
  let v = await view();
  assert.equal(v.stored === null || v.stored.version === 0, true);

  // 坏配置入库前即被拦：历史为空
  assert.equal((await post('/api/print/agent-configs/agent-1/save', { config: GOOD_CONFIG })).json().version, 1);
  // 代理拒绝（如本机 exe 不存在）：applied_version 停在 0，ack_error 记录逐项原因
  printMod.handleAgentMessage(app, meta, {
    type: 'agent_config_ack', version: 1, ok: false,
    errors: [{ field: 'bartender.exe', message: 'exe 不存在或无法访问：C:\\x.exe' }], warnings: [],
  });
  v = await view();
  assert.equal(v.stored.appliedVersion, 0);
  assert.match(v.stored.ackError, /exe 不存在/);
  assert.ok(v.stored.ackAt);
});

test('离线保存 delivered=false；注册时按 source=server 自动补发（先于任务补发）', async () => {
  const { app, post, register, lastOf, sent, view } = await setup();

  // 从未注册过 → 无 meta → 离线保存
  const r = (await post('/api/print/agent-configs/agent-1/save', { config: GOOD_CONFIG })).json();
  assert.equal(r.delivered, false);
  assert.equal(r.reason, 'offline');

  sent.length = 0;
  register();
  const cfgMsg = lastOf('agent_config');
  assert.ok(cfgMsg, '注册后应收到配置补发');
  assert.equal(cfgMsg.version, r.version);
  assert.deepEqual(cfgMsg.config, GOOD_CONFIG);

  const v = await view();
  assert.equal(v.online, true);
  assert.equal(v.stored.source, 'server');
});

test('旧版代理（无 configApi）：不下发任何配置消息；保存/检测给出升级提示', async () => {
  const { post, register, sent, view, tokens } = await setup();
  register({ configApi: undefined, configState: undefined });
  assert.equal(sent.some(m => m.type === 'agent_config'), false);

  const save = (await post('/api/print/agent-configs/agent-1/save', { config: GOOD_CONFIG }, tokens.admin)).json();
  assert.equal(save.delivered, false);
  assert.equal(save.reason, 'agent-too-old');
  const v = await view();
  assert.equal(v.configApi, 1);
  assert.equal(v.stored.version, 1); // 配置仍保存在服务端，等代理升级后可用

  const val = await post('/api/print/agent-configs/agent-1/validate', { config: GOOD_CONFIG }, tokens.admin);
  assert.equal(val.statusCode, 400);
  assert.match(val.json().error, /旧版/);

  const imp = await post('/api/print/agent-configs/agent-1/import', {}, tokens.admin);
  assert.equal(imp.statusCode, 400);
  assert.match(imp.json().error, /未上报|旧版/);
});

test('在线检测：下发草稿 → 代理结果回传（含错误项）；无响应 5 秒超时', async () => {
  const { app, post, register, sent, waitFor, printMod, meta, tokens } = await setup();
  register();

  const pending = post('/api/print/agent-configs/agent-1/validate', { config: GOOD_CONFIG }, tokens.admin);
  const reqMsg = await waitFor(() => [...sent].reverse().find(m => m.type === 'agent_config_validate'));
  assert.ok(reqMsg.reqId);
  printMod.handleAgentMessage(app, meta, {
    type: 'agent_config_validate_result', reqId: reqMsg.reqId, ok: false,
    errors: [{ field: 'bartender.templates[0].btw', message: '模板文件不存在：C:\\no.btw' }], warnings: [{ field: 'x', message: 'w' }],
  });
  const r = (await pending).json();
  assert.equal(r.online, true);
  assert.equal(r.ok, false);
  assert.equal(r.errors[0].field, 'bartender.templates[0].btw');
  assert.equal(r.warnings.length, 1);

  // 超时：代理不回 → 120ms（测试环境注入的 PLB_CONFIG_VALIDATE_TIMEOUT_MS）后返回明确错误
  const r2 = (await post('/api/print/agent-configs/agent-1/validate', { config: GOOD_CONFIG }, tokens.admin)).json();
  assert.equal(r2.online, true);
  assert.equal(r2.ok, false);
  assert.equal(r2.timeout, true);
  assert.match(r2.errors[0].message, /未在 5 秒内响应/);
});

test('从代理导入：取其当前 runtime 存为新版本并下发；离线 400', async () => {
  const { app, post, register, lastOf, sent } = await setup();
  const runtime = { zplPrinters: { 'Zebra ZT230': '10.0.0.9:9100' }, bartender: { enabled: false, exe: '', templates: [], dataDir: '', args: null } };
  register({ configState: { allowRemote: true, source: 'local', version: 0, runtime } });
  sent.length = 0;

  const r = (await post('/api/print/agent-configs/agent-1/import', {})).json();
  assert.equal(r.success, true);
  assert.equal(r.version, 1);
  assert.equal(r.delivered, true);
  const msg = lastOf('agent_config');
  assert.deepEqual(msg.config, runtime);

  app.printAgents.delete('agent-1');
  const offline = await post('/api/print/agent-configs/agent-1/import', {});
  assert.equal(offline.statusCode, 400);
  assert.match(offline.json().error, /离线/);
});

test('恢复本地配置：source=local，向仍在用远程配置的代理下发 useLocal', async () => {
  const { post, view, register, lastOf, ack } = await setup();
  register();
  await post('/api/print/agent-configs/agent-1/save', { config: GOOD_CONFIG });
  ack(1, true); // 代理确认后 configState.source 变为 server

  const r = (await post('/api/print/agent-configs/agent-1/use-local', {})).json();
  assert.equal(r.success, true);
  assert.equal(r.version, 2);
  assert.equal(r.delivered, true);
  const msg = lastOf('agent_config');
  assert.equal(msg.useLocal, true);
  assert.equal(msg.version, 2);
  assert.equal(msg.config, null);

  const v = await view();
  assert.equal(v.stored.source, 'local');
  assert.equal(v.stored.version, 2);
});

test('历史版本回滚：把旧版本内容复制成新版本并下发', async () => {
  const { post, register, lastOf, sent } = await setup();
  register();
  const configA = { zplPrinters: { 'A': '10.0.0.1:9100' }, bartender: { enabled: false } };
  const configB = { zplPrinters: { 'B': '10.0.0.2:9100' }, bartender: { enabled: false } };
  assert.equal((await post('/api/print/agent-configs/agent-1/save', { config: configA })).json().version, 1);
  assert.equal((await post('/api/print/agent-configs/agent-1/save', { config: configB })).json().version, 2);

  sent.length = 0;
  const r = (await post('/api/print/agent-configs/agent-1/rollback', { version: 1 })).json();
  assert.equal(r.success, true);
  assert.equal(r.version, 3);
  const msg = lastOf('agent_config');
  assert.equal(msg.version, 3);
  assert.deepEqual(msg.config, configA);

  const notFound = await post('/api/print/agent-configs/agent-1/rollback', { version: 99 });
  assert.equal(notFound.statusCode, 404);
});

test('历史最多保留 20 版（保存时修剪）', async () => {
  const { post, view } = await setup();
  for (let i = 1; i <= 21; i++) {
    const r = await post('/api/print/agent-configs/agent-1/save', { config: { zplPrinters: { P: `10.0.0.${i}:9100` } } });
    assert.equal(r.statusCode, 200, `第 ${i} 次保存应成功`);
  }
  const v = await view();
  assert.equal(v.stored.version, 21);
  assert.equal(v.history.length, 20);
  assert.equal(v.history[0].version, 21);
  assert.equal(v.history[19].version, 2);
});

test('打印机队列名映射 aliases：读所有登录角色；写仅 admin；格式与上限校验', async () => {
  const { put, get, tokens } = await setup();
  assert.deepEqual((await get('/api/print/aliases', tokens.viewer)).json().aliases, {});

  const badValue = await put('/api/print/aliases', { aliases: { 'agent-1::Zebra ZT230': 123 } }, tokens.admin);
  assert.equal(badValue.statusCode, 400);
  const tooMany = { aliases: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`k${i}`, 'v'])) };
  assert.equal((await put('/api/print/aliases', tooMany, tokens.admin)).statusCode, 400);

  const ok = await put('/api/print/aliases', { aliases: { 'agent-1::Zebra ZT230': 'Zebra ZT230 (副本)', 'FTA打印机': 'HP-Office' } }, tokens.admin);
  assert.equal(ok.statusCode, 200);
  const listed = (await get('/api/print/aliases', tokens.viewer)).json().aliases;
  assert.equal(listed['agent-1::Zebra ZT230'], 'Zebra ZT230 (副本)');
  assert.equal(listed['FTA打印机'], 'HP-Office');
});

test('GET 合并离线代理：库里保存过的配置在没有在线连接时也能看到', async () => {
  const { app, post, get } = await setup();
  await post('/api/print/agent-configs/agent-1/save', { config: GOOD_CONFIG });
  app.printAgents.delete('agent-1');
  const list = (await get('/api/print/agent-configs')).json().agents;
  const row = list.find(a => a.agentId === 'agent-1');
  assert.ok(row);
  assert.equal(row.online, false);
  assert.equal(row.stored.source, 'server');
  assert.deepEqual(row.stored.config, GOOD_CONFIG);
});

test('本机 allowRemoteConfig=false：仍可保存但不下发，并记录原因', async () => {
  const { post, register, sent } = await setup();
  register({ configState: { allowRemote: false, source: 'local', version: 0, runtime: GOOD_CONFIG } });
  sent.length = 0;
  const r = (await post('/api/print/agent-configs/agent-1/save', { config: GOOD_CONFIG })).json();
  assert.equal(r.delivered, false);
  assert.equal(r.reason, 'remote-disabled');
  assert.equal(sent.some(m => m.type === 'agent_config'), false);
  const val = await post('/api/print/agent-configs/agent-1/validate', { config: GOOD_CONFIG });
  assert.equal(val.statusCode, 400);
  assert.match(val.json().error, /allowRemoteConfig/);
});
