import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('系统参数设置：admin PUT→GET 回读；非法值 400；viewer 403；令牌只回传存在性', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const generalSettingsRoutes = (await import('../src/routes/general-settings.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(generalSettingsRoutes); });
  const admin = await makeUserAndToken(app, { role: 'admin' });
  const H = { authorization: `Bearer ${admin}`, 'content-type': 'application/json' };

  // 初始：默认值（语言 zh / 备份开 / 24h / 30d / 30MB / 令牌未设置）
  const g0 = (await app.inject({ url: '/api/settings/general', headers: H })).json();
  assert.equal(g0.site_name, '');
  assert.equal(g0.language, 'zh');
  assert.equal(g0.backup_enabled, true);
  assert.equal(g0.backup_interval_hours, 24);
  assert.equal(g0.backup_retention_days, 30);
  assert.equal(g0.upload_max_mb, 30);
  assert.equal(g0.print_token_set, false);

  // admin 设置 site_name + language + backup.interval_hours
  const put = await app.inject({ method: 'PUT', url: '/api/settings/general', headers: H,
    payload: { site_name: 'CCCAP 测试平台', language: 'en', backup_interval_hours: 6 } });
  assert.equal(put.statusCode, 200);
  assert.equal(put.json().success, true);

  // GET 回读反映
  const g1 = (await app.inject({ url: '/api/settings/general', headers: H })).json();
  assert.equal(g1.site_name, 'CCCAP 测试平台');
  assert.equal(g1.language, 'en');
  assert.equal(g1.backup_interval_hours, 6);

  // 非法语言 → 400，且未写库
  const badLang = await app.inject({ method: 'PUT', url: '/api/settings/general', headers: H, payload: { language: 'fr' } });
  assert.equal(badLang.statusCode, 400);
  assert.equal((await app.inject({ url: '/api/settings/general', headers: H })).json().language, 'en');

  // 非法整数（0 / 负数 / 非数字）→ 400
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/general', headers: H, payload: { backup_retention_days: 0 } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/general', headers: H, payload: { upload_max_mb: -3 } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/general', headers: H, payload: { backup_interval_hours: 'abc' } })).statusCode, 400);

  // 打印令牌：设置后 GET 只回传 print_token_set=true，正文不含原始令牌
  const tok = 'SUPER-SECRET-TOKEN-123';
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/general', headers: H, payload: { print_agent_token: tok } })).statusCode, 200);
  const g2res = await app.inject({ url: '/api/settings/general', headers: H });
  assert.equal(g2res.json().print_token_set, true);
  assert.ok(!g2res.body.includes(tok), 'GET 响应不得包含原始 print.agent_token');

  // 空串不修改（仍已设置）
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/general', headers: H, payload: { print_agent_token: '' } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/settings/general', headers: H })).json().print_token_set, true);

  // clear_print_token:true → 清空
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/general', headers: H, payload: { clear_print_token: true } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/settings/general', headers: H })).json().print_token_set, false);

  // viewer 可读不可写 → PUT 403
  const vw = await makeUserAndToken(app, { username: 'vv', password: 'p', role: 'viewer' });
  assert.equal((await app.inject({ url: '/api/settings/general', headers: { authorization: `Bearer ${vw}` } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/general', headers: { authorization: `Bearer ${vw}`, 'content-type': 'application/json' },
    payload: { site_name: 'hack' } })).statusCode, 403);
});
