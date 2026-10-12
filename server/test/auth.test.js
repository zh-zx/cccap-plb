import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

async function login(app, username, password) {
  return app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password } });
}

test('登录成功返token+角色；错密401；连续失败锁定423', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const app = await makeTestApp(authRoutes);
  await makeUserAndToken(app, { username: 'admin', password: 'admin123', role: 'admin' });

  const ok = await login(app, 'admin', 'admin123');
  assert.equal(ok.statusCode, 200);
  assert.ok(ok.json().token); assert.equal(ok.json().user.role, 'admin');

  assert.equal((await login(app, 'admin', 'wrong')).statusCode, 401);
  for (let i = 0; i < 5; i++) await login(app, 'admin', 'wrong');
  assert.equal((await login(app, 'admin', 'admin123')).statusCode, 423);
});
