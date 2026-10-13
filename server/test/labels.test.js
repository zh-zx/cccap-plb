import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('标签模板：预设2个；editor可建；viewer可读不可写；预设不可删', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const labelRoutes = (await import('../src/routes/labels.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(labelRoutes); });
  const ed = await makeUserAndToken(app, { username: 'editor', password: 'p', role: 'editor' });
  const E = { authorization: `Bearer ${ed}`, 'content-type': 'application/json' };
  const list0 = (await app.inject({ url: '/api/labels/templates', headers: E })).json().templates;
  assert.equal(list0.filter(t => t.is_preset).length, 2);
  const created = await app.inject({ method: 'POST', url: '/api/labels/templates', headers: E, payload: { name: '我的标签', width: 40, height: 15, shape: 'rect', elements: [{ type: 'text', bind: 'isolate_no', x: 1, y: 1 }] } });
  assert.equal(created.statusCode, 200); const tid = created.json().id;
  assert.ok((await app.inject({ url: '/api/labels/templates', headers: E })).json().templates.some(t => t.id === tid));
  // 预设不可删（在第二个 makeTestApp 切换全局测试库之前验证——connection.js 为单例库）
  const preset = list0.find(t => t.is_preset);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/labels/templates/${preset.id}`, headers: E })).statusCode, 400);
  // viewer 读得到、写 403
  const app2 = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(labelRoutes); });
  const vw = await makeUserAndToken(app2, { username: 'vv', password: 'p', role: 'viewer' });
  assert.equal((await app2.inject({ url: '/api/labels/templates', headers: { authorization: `Bearer ${vw}` } })).statusCode, 200);
  assert.equal((await app2.inject({ method: 'POST', url: '/api/labels/templates', headers: { authorization: `Bearer ${vw}`, 'content-type': 'application/json' }, payload: { name: 'x' } })).statusCode, 403);
});
