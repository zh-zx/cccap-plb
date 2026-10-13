import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('AI令牌：admin发放/列表；非admin 403；明文可verify；吊销后失效', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const tokRoutes = (await import('../src/routes/aitokens.js')).default;
  const { verifyToken } = await import('../src/services/ai-token.js');
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(tokRoutes); });
  const adminTok = await makeUserAndToken(app, { username: 'admin', password: 'admin123', role: 'admin' });
  const A = { authorization: `Bearer ${adminTok}`, 'content-type': 'application/json' };
  const iss = await app.inject({ method: 'POST', url: '/api/ai/tokens', headers: A, payload: { name: '张三', role: 'viewer' } });
  assert.equal(iss.statusCode, 200); const { id, plain } = iss.json(); assert.ok(plain.startsWith('plb_'));
  assert.equal(verifyToken(plain).role, 'viewer');
  const list = await app.inject({ url: '/api/ai/tokens', headers: A }); assert.ok(list.json().tokens.some(t => t.id === id));
  // 吊销后 verifyToken 返回 null
  await app.inject({ method: 'POST', url: `/api/ai/tokens/${id}/revoke`, headers: A });
  assert.equal(verifyToken(plain), null);
  // viewer JWT 不能管理令牌
  const app2 = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(tokRoutes); });
  const vTok = await makeUserAndToken(app2, { username: 'vv', password: 'p', role: 'viewer' });
  const denied = await app2.inject({ method: 'POST', url: '/api/ai/tokens', headers: { authorization: `Bearer ${vTok}`, 'content-type': 'application/json' }, payload: { role: 'viewer' } });
  assert.equal(denied.statusCode, 403);
});

test('AI网关：tools按角色作用域 / invoke越权拒绝 / 无令牌401', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const tokRoutes = (await import('../src/routes/aitokens.js')).default;
  const aiRoutes = (await import('../src/routes/ai.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(tokRoutes); await f.register(aiRoutes); });
  const admin = await makeUserAndToken(app, { role: 'admin' });
  const A = { authorization: `Bearer ${admin}`, 'content-type': 'application/json' };
  const vw = (await app.inject({ method: 'POST', url: '/api/ai/tokens', headers: A, payload: { name: 'v', role: 'viewer' } })).json().plain;
  const ed = (await app.inject({ method: 'POST', url: '/api/ai/tokens', headers: A, payload: { name: 'e', role: 'editor' } })).json().plain;
  const namesV = (await app.inject({ url: '/api/ai/tools', headers: { authorization: `Bearer ${vw}` } })).json().tools.map(t => t.name);
  assert.ok(namesV.includes('search_samples') && namesV.includes('stats_summary'));
  assert.ok(!namesV.includes('create_sample') && !namesV.includes('import_results'));
  const denied = await app.inject({ method: 'POST', url: '/api/ai/invoke', headers: { authorization: `Bearer ${vw}`, 'content-type': 'application/json' }, payload: { tool: 'create_sample', args: { sample_no: 'X' } } });
  assert.equal(denied.json().ok, false); assert.match(denied.json().error, /权限不足/);
  const mk = await app.inject({ method: 'POST', url: '/api/ai/invoke', headers: { authorization: `Bearer ${ed}`, 'content-type': 'application/json' }, payload: { tool: 'create_sample', args: { sample_no: 'AI-1', country: 'CN', genotype: 'US_1' } } });
  assert.equal(mk.json().ok, true);
  assert.equal((await app.inject({ url: '/api/ai/tools' })).statusCode, 401);
});
