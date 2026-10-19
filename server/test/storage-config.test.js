import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// 1.3.3：可配置存储结构——冻存盒容量(行×列)+孔位生成；培养箱层数/双开门；盒可移动到层。
async function setup() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locationsRoutes = (await import('../src/routes/locations.js')).default;
  const storageRoutes = (await import('../src/routes/storage.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes);
    await f.register(locationsRoutes);
    await f.register(storageRoutes);
  });
  const admin = await makeUserAndToken(app, { username: 'admin', password: 'admin123', role: 'admin' });
  const A = { authorization: `Bearer ${admin}`, 'content-type': 'application/json' };
  return { app, A };
}

const childRows = (app, A, parent) => app.inject({ url: `/api/locations?parent=${parent}`, headers: A }).then(r => r.json().rows);

test('PATCH 盒 meta 行列 + generate_slots → 生成 A1.. 孔位，幂等', async () => {
  const { app, A } = await setup();
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'device', name: '冰箱A' } })).json();
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'box', parent_id: dev.id, name: '盒1' } })).json();

  const r = await app.inject({ method: 'PATCH', url: `/api/locations/${box.id}`, headers: A,
    payload: { meta: { rows: 2, cols: 3 }, generate_slots: true } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().success, true);
  assert.equal(r.json().generatedSlots, 6);

  let slots = await childRows(app, A, box.id);
  assert.equal(slots.length, 6);
  assert.deepEqual(slots.map(s => s.name).sort(), ['A1', 'A2', 'A3', 'B1', 'B2', 'B3']);

  // 幂等：再次调用不新增
  const r2 = await app.inject({ method: 'PATCH', url: `/api/locations/${box.id}`, headers: A,
    payload: { generate_slots: true } });
  assert.equal(r2.json().generatedSlots, 0);
  slots = await childRows(app, A, box.id);
  assert.equal(slots.length, 6);
  await app.close();
});

test('POST 设备 levels 双开门 → 每层左右共 4 个 level 节点，幂等', async () => {
  const { app, A } = await setup();
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'device', name: '培养箱1' } })).json();

  const r = await app.inject({ method: 'POST', url: `/api/locations/${dev.id}/levels`, headers: A, payload: { count: 2, doubleDoor: true } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().created, 4);

  const kids = await childRows(app, A, dev.id);
  const levels = kids.filter(k => k.kind === 'level');
  assert.equal(levels.length, 4);
  const metas = levels.map(l => JSON.parse(l.meta_json));
  assert.deepEqual(metas.map(m => `${m.level}${m.side}`).sort(), ['1L', '1R', '2L', '2R']);
  assert.ok(levels.some(l => l.name === '1层·左' && l.code === 'L1'));
  assert.ok(levels.some(l => l.name === '2层·右' && l.code === 'R2'));

  // 幂等
  const r2 = await app.inject({ method: 'POST', url: `/api/locations/${dev.id}/levels`, headers: A, payload: { count: 2, doubleDoor: true } });
  assert.equal(r2.json().created, 0);
  await app.close();
});

test('单门 levels：每层一个（side=null，code=nF）', async () => {
  const { app, A } = await setup();
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'device', name: '培养箱2' } })).json();
  await app.inject({ method: 'POST', url: `/api/locations/${dev.id}/levels`, headers: A, payload: { count: 3, doubleDoor: false } });
  const levels = (await childRows(app, A, dev.id)).filter(k => k.kind === 'level');
  assert.equal(levels.length, 3);
  assert.ok(levels.every(l => JSON.parse(l.meta_json).side === null));
  assert.deepEqual(levels.map(l => l.code).sort(), ['1F', '2F', '3F']);
  await app.close();
});

test('PATCH parent_id 移动盒到层下；拒绝移动到自身/下级', async () => {
  const { app, A } = await setup();
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'device', name: '培养箱3' } })).json();
  await app.inject({ method: 'POST', url: `/api/locations/${dev.id}/levels`, headers: A, payload: { count: 1, doubleDoor: true } });
  const lvlL = (await childRows(app, A, dev.id)).find(k => k.code === 'L1');
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'box', parent_id: dev.id, name: '盒X' } })).json();

  const mv = await app.inject({ method: 'PATCH', url: `/api/locations/${box.id}`, headers: A, payload: { parent_id: lvlL.id } });
  assert.equal(mv.statusCode, 200);
  assert.ok((await childRows(app, A, lvlL.id)).some(b => b.id === box.id));

  // 目标不存在 → 400
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/locations/${box.id}`, headers: A, payload: { parent_id: 'nope' } })).statusCode, 400);
  // 移动到自身 → 400
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/locations/${box.id}`, headers: A, payload: { parent_id: box.id } })).statusCode, 400);
  // 移动到自己的下级（层不能移到自己下的盒之下）→ 400
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/locations/${lvlL.id}`, headers: A, payload: { parent_id: box.id } })).statusCode, 400);
  await app.close();
});

test('grid：设备子节点为 level 时返回层瓦片；层下返回盒瓦片', async () => {
  const { app, A } = await setup();
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'device', name: '培养箱4' } })).json();
  await app.inject({ method: 'POST', url: `/api/locations/${dev.id}/levels`, headers: A, payload: { count: 1, doubleDoor: true } });
  const lvlL = (await childRows(app, A, dev.id)).find(k => k.code === 'L1');

  const gDev = (await app.inject({ url: `/api/locations/${dev.id}/grid`, headers: A })).json();
  assert.equal(gDev.view, 'tiles');
  assert.equal(gDev.childKind, 'level');
  assert.ok(gDev.tiles.some(t => t.kind === 'level'));

  // 层下建盒 → 层的 grid 返回盒瓦片，且带 occupied/total
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'box', parent_id: lvlL.id, name: '盒Y', meta: { rows: 1, cols: 2 } } })).json();
  const gLvl = (await app.inject({ url: `/api/locations/${lvlL.id}/grid`, headers: A })).json();
  assert.equal(gLvl.childKind, 'box');
  const tile = gLvl.tiles.find(t => t.id === box.id);
  assert.ok(tile, '层瓦片应含盒');
  assert.equal(tile.total, 2);
  assert.equal(tile.occupied, 0);
  await app.close();
});

test('存储总览：层下盒并入设备 boxes（带 level 标签）+ levels 分组', async () => {
  const { app, A } = await setup();
  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'device', name: '培养箱5' } })).json();
  await app.inject({ method: 'POST', url: `/api/locations/${dev.id}/levels`, headers: A, payload: { count: 1, doubleDoor: true } });
  const lvlR = (await childRows(app, A, dev.id)).find(k => k.code === 'R1');
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'box', parent_id: lvlR.id, name: '盒Z', meta: { rows: 1, cols: 2 } } })).json();
  // 旧结构：直接挂设备的盒
  const legacy = (await app.inject({ method: 'POST', url: '/api/locations', headers: A, payload: { kind: 'box', parent_id: dev.id, name: '盒L' } })).json();

  const ov = (await app.inject({ url: '/api/storage/overview', headers: A })).json();
  const d = ov.tree.find(x => x.device.id === dev.id);
  assert.ok(d, '应含设备节点');
  assert.equal(d.levels.length, 2, '双开门 1 层 → 2 个层/侧');
  const nested = d.boxes.find(b => b.id === box.id);
  assert.ok(nested, '层下的盒应出现在 boxes 中');
  assert.equal(nested.level, '1层·右');
  assert.equal(nested.totalSlots, 2);
  const lg = d.boxes.find(b => b.id === legacy.id);
  assert.ok(lg, '直接挂设备的盒仍在');
  assert.equal(lg.level, null);
  await app.close();
});
