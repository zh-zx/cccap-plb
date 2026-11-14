import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { all, get, run } from '../src/db/connection.js';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// F5 DNA 96 孔盒：批量入盒（自动分配 / start_well / 跳过占用 / 容量校验）+ 盒清单/网格 + 位置路径
const uuid = () => crypto.randomUUID();

async function boot() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const locationsRoutes = (await import('../src/routes/locations.js')).default;
  const storageRoutes = (await import('../src/routes/storage.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(ftaRoutes);
    await f.register(locationsRoutes); await f.register(storageRoutes);
  });
  const token = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  return { app, H, token };
}

// 造存储树：设备 → 层(可选) → 盒 → slot 列表（缺省 rows×cols 个 A1..H12 行列序命名，
// 与 locations ensureSlots 同规则；传 names 可造 st001 一类非规则命名的盒）。
// 默认域 fta_dna（dna-boxes 只列 FTA DNA 域盒）；domain='isolate' 造分域负例用的菌域盒。
function makeBox({ rows = 8, cols = 12, withLevel = true, boxName, names, domain = 'fta_dna' } = {}) {
  const devId = uuid();
  run(`INSERT INTO storage_node (id, kind, name, domain) VALUES (?, 'device', ?, ?)`, [devId, `货架${devId.slice(0, 4)}`, domain]);
  let parentId = devId;
  if (withLevel) {
    const lvlId = uuid();
    run(`INSERT INTO storage_node (id, parent_id, kind, name, meta_json, domain) VALUES (?, ?, 'level', ?, ?, ?)`,
      [lvlId, devId, '层2', JSON.stringify({ level: 2 }), domain]);
    parentId = lvlId;
  }
  const boxId = uuid();
  run(`INSERT INTO storage_node (id, parent_id, kind, name, domain) VALUES (?, ?, 'box', ?, ?)`, [boxId, parentId, boxName || `DNA-${boxId.slice(0, 4)}`, domain]);
  const slotNames = names || Array.from({ length: rows * cols }, (_, i) => `${String.fromCharCode(65 + Math.floor(i / cols))}${(i % cols) + 1}`);
  for (const n of slotNames) {
    run(`INSERT INTO storage_node (id, parent_id, kind, name, domain) VALUES (?, ?, 'slot', ?, ?)`,
      [uuid(), boxId, n, domain]);
  }
  const slots = all(`SELECT * FROM storage_node WHERE parent_id=? AND kind='slot'`, [boxId]);
  return { devId, boxId, slots };
}

// 直接造样品 / 管（不经 API，便于精确摆占用）
function mkSample(no, extra = {}) {
  const id = uuid();
  run(`INSERT INTO fta_sample (id, sample_no, result_status) VALUES (?, ?, ?)`, [id, no, extra.result_status || '未结果']);
  if (extra.dna_slot_id) run(`UPDATE fta_sample SET dna_location_node_id=? WHERE id=?`, [extra.dna_slot_id, id]);
  return id;
}
function mkTubeOn(slotId) {
  const isoId = uuid();
  run(`INSERT INTO isolate (id, isolate_no) VALUES (?, ?)`, [isoId, `PI-${isoId.slice(0, 4)}`]);
  run(`INSERT INTO tube (id, isolate_id, storage_node_id, status) VALUES (?, ?, ?, '在存')`, [uuid(), isoId, slotId]);
}
const slotByName = (slots, name) => slots.find(s => s.name === name);
const wellOf = (sampleId) => {
  const r = get(`SELECT sn.name AS well FROM fta_sample f JOIN storage_node sn ON sn.id=f.dna_location_node_id WHERE f.id=?`, [sampleId]);
  return r ? r.well : null;
};
const LOAD = (app, H, payload) => app.inject({ method: 'POST', url: '/api/fta/samples/batch-dna-load', headers: H, payload });
const mk = async (app, H, no) => (await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: no } })).json().id;

test('自动分配：从盒内第一个空孔起按 A1.. 行列序连续排；写入 dna_location_node_id + 审计', async () => {
  const { app, H } = await boot();
  const { boxId, slots } = makeBox();
  const ids = [await mk(app, H, 'TH-2026-01'), await mk(app, H, 'TH-2026-02'), await mk(app, H, 'TH-2026-03')];

  const r = await LOAD(app, H, { ids, box_node_id: boxId });
  assert.equal(r.statusCode, 200);
  const j = r.json();
  assert.deepEqual(j.loaded.map(l => l.well), ['A1', 'A2', 'A3']);
  assert.deepEqual(j.loaded.map(l => l.sample_no), ['TH-2026-01', 'TH-2026-02', 'TH-2026-03']);
  assert.deepEqual(j.skipped_wells, []);
  assert.equal(j.box.node_id, boxId);
  assert.match(j.box.title, /\/\s*DNA-/); // 路径含盒名（设备 / 层 / 盒）
  // 库里：dna_location_node_id 指到对应 slot
  for (let i = 0; i < 3; i++) assert.equal(wellOf(ids[i]), `A${i + 1}`);
  const a3 = slotByName(slots, 'A3');
  assert.equal(get(`SELECT dna_location_node_id nid FROM fta_sample WHERE id=?`, [ids[2]]).nid, a3.id);
  // 审计：BATCH_DNA_LOAD，after 含盒名与孔位映射
  const audit = all(`SELECT * FROM audit_log WHERE action='BATCH_DNA_LOAD'`);
  assert.equal(audit.length, 1);
  const after = JSON.parse(audit[0].after_json);
  assert.equal(after.box_node_id, boxId);
  assert.deepEqual(after.mapping.map(m => m.well), ['A1', 'A2', 'A3']);
  assert.equal(after.ids.length, 3);
});

test('start_well 指定起始孔（大小写不敏感）；不存在的起始孔 400', async () => {
  const { app, H } = await boot();
  const { boxId } = makeBox();
  const ids = [await mk(app, H, 'BD-2024-01'), await mk(app, H, 'BD-2024-02')];
  const r = await LOAD(app, H, { ids, box_node_id: boxId, start_well: 'B3' });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().loaded.map(l => l.well), ['B3', 'B4']);

  const ids2 = [await mk(app, H, 'BD-2024-03')];
  const r2 = await LOAD(app, H, { ids: ids2, box_node_id: boxId, start_well: 'b2' });
  assert.equal(r2.json().loaded[0].well, 'B2');

  const bad = await LOAD(app, H, { ids: ids2, box_node_id: boxId, start_well: 'Z99' });
  assert.equal(bad.statusCode, 400);
  assert.match(bad.json().error, /起始孔 Z99 在该盒中不存在/);
});

test('跳过已占孔继续找：已有 DNA 的孔与被在存冻存管占的孔都跳过，不报错', async () => {
  const { app, H } = await boot();
  const { boxId, slots } = makeBox();
  mkSample('OLD-2026-01', { dna_slot_id: slotByName(slots, 'A1').id });
  mkTubeOn(slotByName(slots, 'A2').id);
  const ids = [await mk(app, H, 'TH-2026-11'), await mk(app, H, 'TH-2026-12')];

  const r = await LOAD(app, H, { ids, box_node_id: boxId });
  assert.equal(r.statusCode, 200);
  const j = r.json();
  assert.deepEqual(j.loaded.map(l => l.well), ['A3', 'A4']); // A1/A2 被占 → 从 A3 连续排
  assert.deepEqual(j.skipped_wells, ['A1', 'A2']);
  assert.equal(wellOf(ids[0]), 'A3');
});

test('空孔不足 400 并报还差几个；>96 个样品 400', async () => {
  const { app, H } = await boot();
  const { boxId, slots } = makeBox({ rows: 2, cols: 2 }); // 4 孔
  mkSample('F-2026-01', { dna_slot_id: slotByName(slots, 'A1').id });
  mkSample('F-2026-02', { dna_slot_id: slotByName(slots, 'A2').id });
  mkSample('F-2026-03', { dna_slot_id: slotByName(slots, 'B1').id });
  const ids = [await mk(app, H, 'TH-2026-21'), await mk(app, H, 'TH-2026-22')];

  const r = await LOAD(app, H, { ids, box_node_id: boxId });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /空孔不足.*还差 1 个孔/);
  // 失败不写库：样品仍无孔位
  assert.equal(wellOf(ids[0]), null);

  const tooMany = await LOAD(app, H, { ids: Array.from({ length: 97 }, (_, i) => `x${i}`), box_node_id: boxId });
  assert.equal(tooMany.statusCode, 400);
  assert.match(tooMany.json().error, /一次最多入盒 96 个样品/);
});

test('校验：ids 空/不存在、box 缺失/非盒节点 均 400', async () => {
  const { app, H } = await boot();
  const { boxId, devId } = makeBox();
  const sid = await mk(app, H, 'TH-2026-31');

  assert.equal((await LOAD(app, H, { ids: [], box_node_id: boxId })).statusCode, 400);
  assert.equal((await LOAD(app, H, { box_node_id: boxId })).statusCode, 400);
  assert.equal((await LOAD(app, H, { ids: [sid], box_node_id: '' })).statusCode, 400);
  const noBox = await LOAD(app, H, { ids: [sid], box_node_id: uuid() });
  assert.equal(noBox.statusCode, 400);
  const notBox = await LOAD(app, H, { ids: [sid], box_node_id: devId }); // 设备节点不是盒
  assert.equal(notBox.statusCode, 400);
  assert.match(notBox.json().error, /kind=box/);
  const ghost = await LOAD(app, H, { ids: [uuid()], box_node_id: boxId });
  assert.equal(ghost.statusCode, 400);
  assert.match(ghost.json().error, /不存在/);
  // 无孔位的空盒（没生成 slot）也不能入
  const emptyBox = makeBox({ rows: 0, cols: 0 });
  const r2 = await LOAD(app, H, { ids: [sid], box_node_id: emptyBox.boxId });
  assert.equal(r2.statusCode, 400);
  assert.match(r2.json().error, /没有任何孔位/);
});

test('权限：operator / viewer 403，未登录 401', async () => {
  const { app, H, token } = await boot();
  const { boxId } = makeBox();
  const payload = { ids: ['whatever'], box_node_id: boxId };
  const opTok = await makeUserAndToken(app, { username: 'op1', password: 'p', role: 'operator' });
  const vTok = await makeUserAndToken(app, { username: 'vv', password: 'p', role: 'viewer' });
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/samples/batch-dna-load', headers: { authorization: `Bearer ${opTok}`, 'content-type': 'application/json' }, payload })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/samples/batch-dna-load', headers: { authorization: `Bearer ${vTok}`, 'content-type': 'application/json' }, payload })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/samples/batch-dna-load', headers: { 'content-type': 'application/json' }, payload })).statusCode, 401);
  assert.notEqual(token, null); // admin 正常可用（其余用例已证）
});

test('dna-boxes 清单：容量/占用/空孔数正确；网格按 A1..H12 排序且占用者=样品号+结果状态', async () => {
  const { app, H } = await boot();
  const { boxId, slots } = makeBox({ boxName: 'DNA-01' });
  // A2 放一个已出结果（成功）的样品；A3 存疑
  const s1 = mkSample('TH-2026-41', { dna_slot_id: slotByName(slots, 'A2').id, result_status: '成功' });
  mkSample('TH-2026-42', { dna_slot_id: slotByName(slots, 'A3').id, result_status: '存疑' });
  mkTubeOn(slotByName(slots, 'A1').id); // A1 被管占

  const list = (await app.inject({ url: '/api/fta/dna-boxes', headers: H })).json();
  assert.equal(list.rows.length, 1);
  const b = list.rows[0];
  assert.equal(b.node_id, boxId);
  assert.equal(b.name, 'DNA-01');
  assert.equal(b.capacity, 96);
  assert.equal(b.used, 3);   // 管 1 + DNA 2
  assert.equal(b.free, 93);
  assert.equal(b.fta_used, 2);
  assert.equal(b.tube_used, 1);
  assert.match(b.title, /DNA-01/);

  const grid = (await app.inject({ url: `/api/fta/dna-boxes/${boxId}`, headers: H })).json();
  assert.equal(grid.rows, 8); assert.equal(grid.cols, 12);
  assert.equal(grid.capacity, 96); assert.equal(grid.used, 3); assert.equal(grid.free, 93);
  const wells = grid.cells.map(c => c.well);
  assert.equal(wells.length, 96);
  // 行列序：A1, A2, …, A12, B1 …（不是字符串序 A1,A10,A11…）
  assert.deepEqual(wells.slice(0, 13), ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'A11', 'A12', 'B1']);
  assert.equal(wells[wells.length - 1], 'H12');
  const a1 = grid.cells[0];
  assert.equal(a1.sample, null);
  assert.equal(a1.tube, true);
  const a2 = grid.cells[1];
  assert.deepEqual(a2.sample, { sample_id: s1, sample_no: 'TH-2026-41', result_status: '成功' });
  assert.equal(a2.tube, false);
  const a4 = grid.cells[3];
  assert.equal(a4.sample, null); assert.equal(a4.tube, false);

  // 404：非盒 / 不存在
  assert.equal((await app.inject({ url: `/api/fta/dna-boxes/${uuid()}`, headers: H })).statusCode, 404);
});

test('非规则命名盒（st001 历史前缀）：网格退回流式排 rows/cols=null，cells 保持原序', async () => {
  const { app, H } = await boot();
  // st001 是「前缀+数字」，parseWell 会宽容解析成「第 S 行」→ 矩阵推导失真，必须退回 null
  const { boxId } = makeBox({ names: ['st001', 'st002', 'st003'], boxName: 'DNA-ST' });

  const grid = (await app.inject({ url: `/api/fta/dna-boxes/${boxId}`, headers: H })).json();
  assert.equal(grid.rows, null);
  assert.equal(grid.cols, null);
  assert.equal(grid.capacity, 3);
  assert.deepEqual(grid.cells.map(c => c.well), ['st001', 'st002', 'st003']); // 原序，不做行列矩阵

  // 对照：规则命名（单字母行+数字列）仍正常推导 rows/cols
  const { boxId: regId } = makeBox({ rows: 2, cols: 3, boxName: 'DNA-REG' });
  const reg = (await app.inject({ url: `/api/fta/dna-boxes/${regId}`, headers: H })).json();
  assert.equal(reg.rows, 2);
  assert.equal(reg.cols, 3);
  assert.deepEqual(reg.cells.map(c => c.well)[0], 'A1');
});

test('样品详情返回完整位置路径；列表带孔位列数据；未入盒为 null', async () => {
  const { app, H } = await boot();
  const { boxId, slots } = makeBox({ boxName: 'DNA-09' });
  const loadedId = mkSample('TH-2026-51', { dna_slot_id: slotByName(slots, 'B3').id });
  const looseId = mkSample('TH-2026-52');

  const d = (await app.inject({ url: `/api/fta/samples/${loadedId}`, headers: H })).json();
  assert.equal(d.dna_location.node_id, slotByName(slots, 'B3').id);
  assert.equal(d.dna_location.well, 'B3');
  assert.match(d.dna_location.path, /层2 \/ DNA-09 \/ B3/); // 设备 / 层 / 盒 / 孔
  const d2 = (await app.inject({ url: `/api/fta/samples/${looseId}`, headers: H })).json();
  assert.equal(d2.dna_location, null);

  const list = (await app.inject({ url: '/api/fta/samples', headers: H })).json();
  const rowLoaded = list.rows.find(r => r.id === loadedId);
  const rowLoose = list.rows.find(r => r.id === looseId);
  assert.equal(rowLoaded.dna_well, 'B3');
  assert.equal(rowLoaded.dna_box, 'DNA-09');
  assert.equal(rowLoose.dna_well, null);
  assert.equal(rowLoose.dna_box, null);
});

test('存储 3D 视图数据链路：locations 网格带 FTA 占用者，overview 盒统计计入 DNA 占用', async () => {
  const { app, H } = await boot();
  const { boxId, slots } = makeBox({ boxName: 'DNA-77' });
  const dna = mkSample('TH-2026-61', { dna_slot_id: slotByName(slots, 'A5').id, result_status: '存疑' });
  mkTubeOn(slotByName(slots, 'A1').id);

  const grid = (await app.inject({ url: `/api/locations/${boxId}/grid`, headers: H })).json();
  assert.equal(grid.view, 'cells');
  const a1 = grid.cells.find(c => c.name === 'A1');
  assert.ok(a1.occupancy && a1.occupancy.isolate_no); // 管：菌株占用原样
  const a5 = grid.cells.find(c => c.name === 'A5');
  assert.equal(a5.occupancy.kind, 'fta_dna');
  assert.equal(a5.occupancy.sample_no, 'TH-2026-61');
  assert.equal(a5.occupancy.result_status, '存疑');
  assert.equal(a5.occupancy.isolateId, null);
  const a6 = grid.cells.find(c => c.name === 'A6');
  assert.equal(a6.occupancy, null);

  const ov = (await app.inject({ url: '/api/storage/overview', headers: H })).json();
  const box = ov.tree[0].boxes.find(b => b.id === boxId);
  assert.equal(box.totalSlots, 96);
  assert.equal(box.occupied, 2); // 管 1 + DNA 1
});

test('分域（用户裁决：FTA DNA 与菌株分开存放）：dna-boxes 只列 FTA DNA 域盒；往菌域盒入 DNA 被 400 拒绝', async () => {
  const { app, H } = await boot();
  makeBox({ boxName: 'DNA盒-域内' });
  const isoBox = makeBox({ boxName: '菌域盒', domain: 'isolate' });

  const list = (await app.inject({ url: '/api/fta/dna-boxes', headers: H })).json();
  const names = list.rows.map(r => r.name);
  assert.ok(names.includes('DNA盒-域内'), 'FTA DNA 域盒应在清单里');
  assert.ok(!names.includes('菌域盒'), '菌域盒不应出现在 DNA 盒清单');

  const id = await mk(app, H, 'TH-2026-99');
  const r = await LOAD(app, H, { ids: [id], box_node_id: isoBox.boxId });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /FTA DNA 域/);
  // 未落库：dna_location_node_id 保持空
  assert.equal(get('SELECT COUNT(*) c FROM fta_sample WHERE id=? AND dna_location_node_id IS NOT NULL', [id]).c, 0);
});
