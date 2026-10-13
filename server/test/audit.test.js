import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('审计只读：admin 可查 /api/audit；viewer 403', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const auditRoutes = (await import('../src/routes/audit.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(auditRoutes); });
  const admin = await makeUserAndToken(app, { role: 'admin' });
  const r = await app.inject({ url: '/api/audit', headers: { authorization: `Bearer ${admin}` } });
  assert.equal(r.statusCode, 200); assert.ok(Array.isArray(r.json().rows));
  const v = await makeUserAndToken(app, { username: 'vv', password: 'p', role: 'viewer' });
  assert.equal((await app.inject({ url: '/api/audit', headers: { authorization: `Bearer ${v}` } })).statusCode, 403);
});
