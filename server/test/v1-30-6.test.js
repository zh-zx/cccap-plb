import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// v1.30.6 覆盖：
// 1) 地图底图白名单新增 Esri（street / 卫星影像）
// 2) operator 窄特例：仅可在菌域设备/层下新建冻存盒（canCreateBox），自动生成孔位并写 CREATE 审计；
//    其余写操作、FTA DNA 域、夹带字段、非法行列、重复盒编码一律拒绝
test('地图底图配置：新增 esri / esri_sat 服务商可保存并回读', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const mapCfgRoutes = (await import('../src/routes/mapcfg.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(mapCfgRoutes); });
  const admin = await makeUserAndToken(app, { role: 'admin' });
  const H = { authorization: `Bearer ${admin}`, 'content-type': 'application/json' };

  for (const prov of ['esri', 'esri_sat']) {
    const put = await app.inject({ method: 'PUT', url: '/api/settings/map', headers: H, payload: { provider: prov } });
    assert.equal(put.statusCode, 200, `${prov} 应被接受`);
    assert.equal((await app.inject({ url: '/api/settings/map', headers: H })).json().provider, prov);
  }
  // 非法 provider 仍 400
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/map', headers: H, payload: { provider: 'nosuchmap' } })).statusCode, 400);
});

test('operator 可在菌域新建冻存盒（生成孔位 + CREATE 审计），其余新建/跨域/夹带/非法参数一律拒绝', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const storageRoutes = (await import('../src/routes/storage.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(locRoutes); await f.register(storageRoutes); });
  const { all, get } = await import('../src/db/connection.js');
  const adm = await makeUserAndToken(app);
  const ed = await makeUserAndToken(app, { username: 'ed1', password: 'ed12345', role: 'editor' });
  const op = await makeUserAndToken(app, { username: 'op1', password: 'op12345', role: 'operator' });
  const vw = await makeUserAndToken(app, { username: 'view1', password: 'view1234', role: 'viewer' });
  const A = { authorization: `Bearer ${adm}`, 'content-type': 'application/json' };
  const E = { authorization: `Bearer ${ed}`, 'content-type': 'application/json' };
  const O = { authorization: `Bearer ${op}`, 'content-type': 'application/json' };
  const V = { authorization: `Bearer ${vw}`, 'content-type': 'application/json' };
  const post = (h, payload) => app.inject({ method: 'POST', url: '/api/locations', headers: h, payload });

  // admin 搭树：菌域设备 + 层 + 旧盒（无容量）；FTA DNA 域设备 + 盒
  const dev = (await post(A, { kind: 'device', name: '摇床1' })).json();
  const lv = (await post(A, { kind: 'level', name: '一层', parent_id: dev.id })).json();
  const oldBox = (await post(A, { kind: 'box', name: '旧盒', code: 'HAAS0001', parent_id: dev.id })).json();
  assert.equal(oldBox.generated, 0, '旧行为：不带行列仍可建盒，只是不生成孔位');
  const ftaDev = (await post(A, { kind: 'device', name: 'DNA柜', domain: 'fta_dna' })).json();
  const ftaBox = (await post(A, { kind: 'box', name: 'DNA盒', parent_id: ftaDev.id })).json();

  // 1) operator 在菌域设备下新建 9×9 盒 → 200，生成 81 孔位，domain 继承 isolate
  const r1 = await post(O, { kind: 'box', name: 'st051', code: 'HAAS0052', parent_id: dev.id, meta: { rows: 9, cols: 9 } });
  assert.equal(r1.statusCode, 200, r1.body);
  const b1 = r1.json();
  assert.equal(b1.generated, 81);
  assert.equal(b1.domain, 'isolate');
  const slots = all("SELECT name, domain FROM storage_node WHERE parent_id=? AND kind='slot'", [b1.id]);
  assert.equal(slots.length, 81);
  assert.ok(slots.some(s => s.name === 'A1') && slots.some(s => s.name === 'I9'), '孔位名应为 A1..I9');
  assert.ok(slots.every(s => s.domain === 'isolate'), '孔位继承盒的 domain');
  const boxRow = get('SELECT name, code, meta_json, domain, parent_id FROM storage_node WHERE id=?', [b1.id]);
  assert.equal(boxRow.name, 'st051');
  assert.equal(boxRow.code, 'HAAS0052');
  assert.equal(JSON.parse(boxRow.meta_json).rows, 9);
  assert.equal(boxRow.domain, 'isolate');

  // CREATE 审计：operator 建盒写一条 audit_log
  const audits = all("SELECT * FROM audit_log WHERE table_name='storage_node' AND record_id=? AND action='CREATE'", [b1.id]);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].username, 'op1');
  const after = JSON.parse(audits[0].after_json);
  assert.equal(after.kind, 'box');
  assert.equal(after.name, 'st051');
  assert.equal(after.code, 'HAAS0052');
  assert.equal(after.parent_id, dev.id);
  assert.equal(after.domain, 'isolate');
  assert.equal(after.rows, 9);
  assert.equal(after.cols, 9);
  assert.equal(after.generated, 81);

  // 2) operator 在菌域层/侧下建盒也可（不传 domain），行列可用；编码留空 → 存 NULL
  const r2 = await post(O, { kind: 'box', name: 'st052', parent_id: lv.id, meta: { rows: 2, cols: 3 } });
  assert.equal(r2.statusCode, 200, r2.body);
  assert.equal(r2.json().generated, 6);
  assert.equal(get('SELECT code FROM storage_node WHERE id=?', [r2.json().id]).code, null);

  // 3) 盒编码大小写不敏感查重（同域）→ 400；不同域可用同编码
  const dup = await post(O, { kind: 'box', name: 'st053', code: 'haas0052', parent_id: dev.id, meta: { rows: 1, cols: 1 } });
  assert.equal(dup.statusCode, 400);
  assert.match(dup.json().error, /已被冻存盒/);
  assert.equal((await post(E, { kind: 'box', name: 'DNA同码盒', code: 'HAAS0052', parent_id: ftaDev.id })).statusCode, 200, '不同归属域允许同编码');

  // 4) 盒名留空时用编码兜底；编码两侧空白 trim
  const r4 = await post(O, { kind: 'box', code: '  HAAS0055  ', parent_id: dev.id });
  assert.equal(r4.statusCode, 200, r4.body);
  const row4 = get('SELECT name, code FROM storage_node WHERE id=?', [r4.json().id]);
  assert.equal(row4.code, 'HAAS0055');
  assert.equal(row4.name, 'HAAS0055');

  // 5) 非法行列 → 400（不再静默生成 0 个孔位）
  const badDims = [
    { rows: 0, cols: 9 }, { rows: 27, cols: 9 }, { rows: 9, cols: 61 }, { rows: 9 }, { cols: 9 },
    { rows: 2.5, cols: 2 }, { rows: 'abc', cols: 2 }, { rows: 1, cols: 0 },
  ];
  for (const meta of badDims) {
    const r = await post(O, { kind: 'box', name: 'bad', parent_id: dev.id, meta });
    assert.equal(r.statusCode, 400, `应拒绝行列 ${JSON.stringify(meta)}`);
    assert.match(r.json().error, /行数\/列数/);
  }

  // 6) operator 越权：建非盒节点 → 403
  for (const payload of [
    { kind: 'device', name: 'x' },
    { kind: 'level', name: 'x', parent_id: dev.id },
    { kind: 'slot', name: 'x', parent_id: b1.id },
  ]) {
    const r = await post(O, payload);
    assert.equal(r.statusCode, 403, `operator 不应能建 ${payload.kind}`);
  }

  // 7) operator 越权：FTA DNA 域（显式 domain 或挂在 FTA 设备下）→ 403
  assert.equal((await post(O, { kind: 'box', name: 'x', parent_id: dev.id, domain: 'fta_dna' })).statusCode, 403);
  assert.equal((await post(O, { kind: 'box', name: 'x', parent_id: ftaDev.id })).statusCode, 403);
  assert.equal((await post(O, { kind: 'box', name: 'x', parent_id: ftaDev.id, domain: 'isolate' })).statusCode, 403);

  // 8) operator 越权：缺 parent_id / parent 不存在 / parent 是盒 → 403 / 400 / 403
  assert.equal((await post(O, { kind: 'box', name: 'x' })).statusCode, 403);
  assert.equal((await post(O, { kind: 'box', name: 'x', parent_id: '' })).statusCode, 403);
  assert.equal((await post(O, { kind: 'box', name: 'x', parent_id: 'no-such-node' })).statusCode, 400);
  assert.equal((await post(O, { kind: 'box', name: 'x', parent_id: oldBox.id })).statusCode, 403);

  // 9) operator 越权：夹带白名单外字段（如 meta_json / domain 越界）→ 403
  assert.equal((await post(O, { kind: 'box', name: 'x', parent_id: dev.id, meta: { rows: 1, cols: 1 }, meta_json: '{}' })).statusCode, 403);
  assert.equal((await post(O, { kind: 'box', name: 'x', parent_id: dev.id, code: 'C1', id: 'hack' })).statusCode, 403);

  // 10) viewer POST 一律 403；editor 建盒/建 FTA 盒正常且不写 operator 审计
  assert.equal((await post(V, { kind: 'box', name: 'v', parent_id: dev.id, meta: { rows: 1, cols: 1 } })).statusCode, 403);
  const er = await post(E, { kind: 'box', name: 'edbox', parent_id: dev.id, meta: { rows: 2, cols: 2 } });
  assert.equal(er.statusCode, 200, er.body);
  assert.equal(er.json().generated, 4);
  assert.equal(all("SELECT id FROM audit_log WHERE table_name='storage_node' AND record_id=? AND action='CREATE'", [er.json().id]).length, 0, 'editor 建盒沿用既有行为不写审计');

  // 11) 前端选盒数据源 /api/storage/boxes：operator 可见新建盒的编码、容量与余孔
  const list = await app.inject({ url: '/api/storage/boxes?domain=isolate&limit=500', headers: O });
  assert.equal(list.statusCode, 200);
  const rows = list.json().rows;
  const hit = rows.find(x => x.id === b1.id);
  assert.ok(hit, '新建的盒应出现在 /api/storage/boxes');
  assert.equal(hit.code, 'HAAS0052');
  assert.equal(hit.name, 'st051');
  assert.equal(hit.totalSlots, 81);
  assert.equal(hit.occupied, 0);
  assert.ok(String(hit.path || '').includes('摇床1'));
  assert.ok(rows.some(x => x.id === ftaBox.id) === false, 'operator 的菌域列表不应混入 FTA DNA 盒');
});
