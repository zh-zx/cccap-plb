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

  // 编辑（v1.16）：改中文名/排序生效；同组 code 撞已有 → 400（新增/编辑同守卫）；不存在 → 404
  const dupAdd = await app.inject({ method: 'POST', url: '/api/dict', headers: auth, payload: { group_code: 'genotype', code: 'EU_23_A1', title_zh: '重复' } });
  assert.equal(dupAdd.statusCode, 400);
  const item = again.json().items.find(i => i.code === 'EU_23_A1');
  const put = await app.inject({ method: 'PUT', url: `/api/dict/${item.id}`, headers: auth, payload: { title_zh: 'EU_23_A1 命名', sort_order: 5 } });
  assert.equal(put.statusCode, 200);
  const after = (await app.inject({ url: '/api/dict?group=genotype', headers: auth })).json().items.find(i => i.id === item.id);
  assert.equal(after.title_zh, 'EU_23_A1 命名');
  assert.equal(after.sort_order, 5);
  const add2 = await app.inject({ method: 'POST', url: '/api/dict', headers: auth, payload: { group_code: 'genotype', code: 'US_8', title_zh: 'US_8' } });
  assert.equal(add2.statusCode, 200);
  const putDup = await app.inject({ method: 'PUT', url: `/api/dict/${item.id}`, headers: auth, payload: { code: 'US_8' } });
  assert.equal(putDup.statusCode, 400);
  const put404 = await app.inject({ method: 'PUT', url: '/api/dict/no-such-id', headers: auth, payload: { title_zh: 'x' } });
  assert.equal(put404.statusCode, 404);
});
