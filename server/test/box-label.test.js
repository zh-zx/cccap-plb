import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// v1.26.0：冻存盒编码/清单/标签。
// - GET /api/storage/boxes：打印中心与批量放回的数据源（operator 只见菌域）；
// - 冻存盒标签预设 seed（独立幂等，存量库也能补上）；
// - previewItems('storage_box')：code 空时回退盒名，operator 预览过滤 FTA 盒。
test('冻存盒清单与标签：编码/路径/搜索/分域；预设种入；operator 只见菌域', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const storageRoutes = (await import('../src/routes/storage.js')).default;
  const labelRoutes = (await import('../src/routes/labels.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(locRoutes);
    await f.register(storageRoutes); await f.register(labelRoutes);
  });
  const adm = await makeUserAndToken(app);
  const op = await makeUserAndToken(app, { username: 'op3', password: 'op12345', role: 'operator' });
  const A = { authorization: `Bearer ${adm}`, 'content-type': 'application/json' };
  const O = { authorization: `Bearer ${op}` };
  const post = (h, payload) => app.inject({ method: 'POST', url: '/api/locations', headers: h, payload });

  const dev = (await post(A, { kind: 'device', name: '摇床1' })).json();
  const lv = (await post(A, { kind: 'level', name: '一层', parent_id: dev.id })).json();
  const boxA = (await post(A, { kind: 'box', name: 'HAAS-A', code: 'HAAS0001', parent_id: lv.id, meta: { rows: 2, cols: 3 } })).json();
  const boxB = (await post(A, { kind: 'box', name: 'HAAS-B', parent_id: dev.id, meta: { rows: 1, cols: 1 } })).json();
  const ftaDev = (await post(A, { kind: 'device', name: 'DNA柜', domain: 'fta_dna' })).json();
  const ftaBox = (await post(A, { kind: 'box', name: 'DNA盒', parent_id: ftaDev.id, domain: 'fta_dna' })).json();

  // 1) 清单：路径/编码/容量/占用统计；不传 domain = 两域都返回
  let data = (await app.inject({ url: '/api/storage/boxes', headers: A })).json();
  assert.equal(data.total, 3);
  const a = data.rows.find(x => x.id === boxA.id);
  assert.equal(a.code, 'HAAS0001');
  assert.equal(a.device, '摇床1');
  assert.equal(a.level, '一层');
  assert.equal(a.path, '摇床1 / 一层');
  assert.equal(a.totalSlots, 6);
  const b = data.rows.find(x => x.id === boxB.id);
  assert.equal(b.code, '', '无编码回退为空串，打印时再回退盒名');
  assert.equal(b.path, '摇床1');

  // 2) 搜索：编码 / 设备名；limit 截断但 total 反映全部匹配
  data = (await app.inject({ url: '/api/storage/boxes?q=HAAS0001', headers: A })).json();
  assert.equal(data.total, 1);
  assert.equal(data.rows[0].id, boxA.id);
  data = (await app.inject({ url: '/api/storage/boxes?q=摇床1&limit=1', headers: A })).json();
  assert.equal(data.total, 2);
  assert.equal(data.rows.length, 1);

  // 2b) v1.29.2 ids 精确查询：limit 再小也不能截断请求的盒（打印中心预填不被前 200 条削掉尾部）；
  //     不存在的 id 自然缺席；ids 与 q 取交集。
  data = (await app.inject({ url: `/api/storage/boxes?ids=${boxA.id},${boxB.id}&limit=1`, headers: A })).json();
  assert.equal(data.total, 2);
  assert.deepEqual(data.rows.map(x => x.id).sort(), [boxA.id, boxB.id].sort(), 'ids 精确查询按请求数放宽截断');
  data = (await app.inject({ url: `/api/storage/boxes?ids=${boxA.id},no-such-box`, headers: A })).json();
  assert.equal(data.total, 1);
  assert.equal(data.rows[0].id, boxA.id);
  data = (await app.inject({ url: `/api/storage/boxes?ids=${boxA.id},${boxB.id}&q=HAAS0001`, headers: A })).json();
  assert.deepEqual(data.rows.map(x => x.id), [boxA.id], 'ids 与 q 取交集');

  // 3) 分域：admin 可查 FTA DNA 域；operator 固定菌域且显式请求 403
  data = (await app.inject({ url: '/api/storage/boxes?domain=fta_dna', headers: A })).json();
  assert.equal(data.total, 1);
  assert.equal(data.rows[0].id, ftaBox.id);
  data = (await app.inject({ url: '/api/storage/boxes', headers: O })).json();
  assert.equal(data.total, 2);
  assert.ok(data.rows.every(x => x.domain === 'isolate'));
  assert.equal((await app.inject({ url: '/api/storage/boxes?domain=fta_dna', headers: O })).statusCode, 403);

  // 4) 预设：冻存盒标签已种入，且不可删
  const templates = (await app.inject({ url: '/api/labels/templates', headers: A })).json().templates;
  const boxTpl = templates.find(t => t.is_preset && t.type === 'box');
  assert.ok(boxTpl, '应存在 type=box 的预设模板');
  assert.equal(boxTpl.width, 50);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/labels/templates/${boxTpl.id}`, headers: A })).statusCode, 400);

  // 5) 预览：盒名/路径渲染，条码图存在；另建一个绑定 code 的文本模板验证取值回退
  let pv = (await app.inject({ url: `/api/labels/preview?template=${boxTpl.id}&kind=storage_box&ids=${boxA.id}`, headers: A })).json();
  assert.equal(pv.count, 1);
  assert.ok(pv.labelsHtml.includes('HAAS-A'));
  assert.ok(pv.labelsHtml.includes('摇床1/一层'));
  assert.ok(pv.labelsHtml.includes('data:image/png;base64,'));
  const codeTpl = (await app.inject({ method: 'POST', url: '/api/labels/templates', headers: A,
    payload: { name: '编码测试', type: 'box', width: 40, height: 15, shape: 'rect', elements: [{ type: 'text', bind: 'code', x: 1, y: 1 }] } })).json().id;
  pv = (await app.inject({ url: `/api/labels/preview?template=${codeTpl}&kind=storage_box&ids=${boxA.id}`, headers: A })).json();
  assert.ok(pv.labelsHtml.includes('HAAS0001'), '有编码时 code 取编码');
  // 无编码的盒：条码回退盒名，文本绑定同样回退盒名，不出现空条码
  pv = (await app.inject({ url: `/api/labels/preview?template=${boxTpl.id}&kind=storage_box&ids=${boxB.id}`, headers: A })).json();
  assert.equal(pv.count, 1);
  assert.ok(pv.labelsHtml.includes('HAAS-B'));
  assert.ok(pv.labelsHtml.includes('data:image/png;base64,'));
  pv = (await app.inject({ url: `/api/labels/preview?template=${codeTpl}&kind=storage_box&ids=${boxB.id}`, headers: A })).json();
  assert.ok(pv.labelsHtml.includes('HAAS-B'), '无编码时 code 回退盒名');

  // 6) operator 预览：FTA 盒被过滤掉（返回空集），菌域盒正常
  pv = (await app.inject({ url: `/api/labels/preview?template=${boxTpl.id}&kind=storage_box&ids=${ftaBox.id}`, headers: O })).json();
  assert.equal(pv.count, 0);
  pv = (await app.inject({ url: `/api/labels/preview?template=${boxTpl.id}&kind=storage_box&ids=${boxA.id}`, headers: O })).json();
  assert.equal(pv.count, 1);
});
