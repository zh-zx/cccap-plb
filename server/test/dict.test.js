import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('字典：分组查询 + 增删', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const dictRoutes = (await import('../src/routes/dict.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(dictRoutes); });
  const token = await makeUserAndToken(app);
  const auth = { authorization: `Bearer ${token}` };

  const g = await app.inject({ url: '/api/dict?group=country', headers: auth });
  assert.equal(g.statusCode, 200);
  assert.ok(g.json().items.length >= 20);

  const add = await app.inject({ method: 'POST', url: '/api/dict', headers: auth, payload: { group_code: 'genotype', code: 'EU_23_A1', title_zh: 'EU_23_A1' } });
  assert.equal(add.statusCode, 200);
  const again = await app.inject({ url: '/api/dict?group=genotype', headers: auth });
  assert.ok(again.json().items.some(i => i.code === 'EU_23_A1'));
});
