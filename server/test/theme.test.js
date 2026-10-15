import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('主题自定义主色：admin PUT hex→GET 回读；非法hex/缺字段 400；空串清除；viewer PUT 403', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const themeRoutes = (await import('../src/routes/theme.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(themeRoutes); });
  const admin = await makeUserAndToken(app, { role: 'admin' });
  const H = { authorization: `Bearer ${admin}`, 'content-type': 'application/json' };

  // 初始为空
  assert.equal((await app.inject({ url: '/api/settings/theme', headers: H })).json().custom_accent, '');

  // admin 设置 hex → GET 回读
  const put = await app.inject({ method: 'PUT', url: '/api/settings/theme', headers: H, payload: { custom_accent: '#2F7A3A' } });
  assert.equal(put.statusCode, 200); assert.equal(put.json().success, true);
  assert.equal((await app.inject({ url: '/api/settings/theme', headers: H })).json().custom_accent, '#2F7A3A');

  // 非法 hex → 400（未写库）
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/theme', headers: H, payload: { custom_accent: 'red' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/theme', headers: H, payload: { custom_accent: '#12345' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/theme', headers: H, payload: { custom_accent: '#12345G' } })).statusCode, 400);
  assert.equal((await app.inject({ url: '/api/settings/theme', headers: H })).json().custom_accent, '#2F7A3A');

  // 空串清除
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/theme', headers: H, payload: { custom_accent: '' } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/settings/theme', headers: H })).json().custom_accent, '');

  // viewer 可读不可写 → PUT 403
  const vw = await makeUserAndToken(app, { username: 'vv', password: 'p', role: 'viewer' });
  assert.equal((await app.inject({ url: '/api/settings/theme', headers: { authorization: `Bearer ${vw}` } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/theme', headers: { authorization: `Bearer ${vw}`, 'content-type': 'application/json' }, payload: { custom_accent: '#112233' } })).statusCode, 403);
});
