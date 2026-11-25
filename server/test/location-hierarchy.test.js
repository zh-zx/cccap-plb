import { test } from 'node:test';
import assert from 'node:assert';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// 存储层级规则（设备→层/侧→盒→孔位）：根级只允许设备；盒必须挂设备/层；孔位随盒。
// 同时覆盖：存量根级盒迁移后可正常移动（盒→设备/层），设备不可再挂上级。
test('层级规则：根级只许建设备、盒必须挂设备或层、孔位随盒、设备不可移动', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(locRoutes); });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const post = (payload) => app.inject({ method: 'POST', url: '/api/locations', headers: H, payload });
  const patch = (id, payload) => app.inject({ method: 'PATCH', url: `/api/locations/${id}`, headers: H, payload });

  // 根级：设备可以建；盒/层/孔位一律拒绝
  assert.equal((await post({ kind: 'device', name: '冰箱X' })).statusCode, 200);
  assert.equal((await post({ kind: 'box', name: '流浪盒' })).statusCode, 400);
  assert.equal((await post({ kind: 'level', name: '流浪层' })).statusCode, 400);
  assert.equal((await post({ kind: 'slot', name: 'A1' })).statusCode, 400);

  const dev = (await app.inject({ url: '/api/locations?root=1', headers: H })).json().rows[0];
  const lv = (await post({ kind: 'level', name: '一层', parent_id: dev.id })).json();
  assert.equal((await post({ kind: 'box', name: '盒A', parent_id: dev.id, meta: { rows: 2, cols: 2 } })).statusCode, 200);
  const boxB = (await post({ kind: 'box', name: '盒B', parent_id: lv.id, meta: { rows: 2, cols: 2 } })).json();

  // 盒不能挂盒下；层不能挂层/盒下；设备不能有上级
  assert.equal((await post({ kind: 'box', name: '套娃盒', parent_id: boxB.id })).statusCode, 400);
  assert.equal((await post({ kind: 'level', name: '层下层', parent_id: lv.id })).statusCode, 400);
  assert.equal((await patch(dev.id, { parent_id: lv.id })).statusCode, 400);
  // 孔位不能单独移动
  const slots = (await app.inject({ url: `/api/locations?parent=${boxB.id}`, headers: H })).json().rows;
  assert.equal((await patch(slots[0].id, { parent_id: dev.id })).statusCode, 400);

  // 盒可以在设备与层之间移动；盒不能移出设备变根级
  assert.equal((await patch(boxB.id, { parent_id: dev.id })).statusCode, 200);
  assert.equal((await patch(boxB.id, { parent_id: null })).statusCode, 400);
  assert.equal((await patch(boxB.id, { parent_id: lv.id })).statusCode, 200);
});
