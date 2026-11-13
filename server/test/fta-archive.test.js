import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { all, get, run } from '../src/db/connection.js';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// F7 归档盒可视化：盒清单聚合（只列有卡盒）、盒详情网格（rows/cols 推导 + 卡占用映射 + 盒级挂卡）、
// 点卡看样品（跨盒 404）、卡号定位（连字符/无连字符/样品号/老卡号/多命中/未命中）、权限（未登录 401 / viewer 可读）
const uuid = () => crypto.randomUUID();

async function boot() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(ftaRoutes);
  });
  const token = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  return { app, H, token };
}

// 造存储树：设备 → 层 → 盒 → rows×cols 个 slot（A1.. 行列序命名，与 fta-dna-load.test.js 同款）
function makeBox({ rows = 8, cols = 12, boxName } = {}) {
  const devId = uuid();
  run(`INSERT INTO storage_node (id, kind, name) VALUES (?, 'device', ?)`, [devId, `货架${devId.slice(0, 4)}`]);
  const lvlId = uuid();
  run(`INSERT INTO storage_node (id, parent_id, kind, name) VALUES (?, ?, 'level', ?)`, [lvlId, devId, '层2']);
  const boxId = uuid();
  run(`INSERT INTO storage_node (id, parent_id, kind, name) VALUES (?, ?, 'box', ?)`, [boxId, lvlId, boxName || `ARC-${boxId.slice(0, 4)}`]);
  for (let r = 0; r < rows; r++) for (let c = 1; c <= cols; c++) {
    run(`INSERT INTO storage_node (id, parent_id, kind, name) VALUES (?, ?, 'slot', ?)`,
      [uuid(), boxId, `${String.fromCharCode(65 + r)}${c}`]);
  }
  const slots = all(`SELECT * FROM storage_node WHERE parent_id=? AND kind='slot'`, [boxId]);
  return { devId, boxId, slots };
}
const slotByName = (slots, name) => slots.find(s => s.name === name);

// 造卡（storageNodeId 可为 slot id / 盒 id / null）；顺带造卡上样品（well_no 1..n，可带 old_card_no）
function mkCard(no, storageNodeId, { sampleCount = 2, samples = [] } = {}) {
  const id = uuid();
  run(`INSERT INTO fta_card (id, card_no, sample_count, storage_node_id, country, sample_year) VALUES (?,?,?,?,?,?)`,
    [id, no, sampleCount, storageNodeId || null, 'BD', '2024']);
  for (const s of samples) {
    run(`INSERT INTO fta_sample (id, sample_no, card_id, well_no, host, result_status, collect_year, collect_month, collect_day, old_card_no) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      [uuid(), s.no, id, s.well || 1, s.host || 'potato', s.status || '未结果', s.y || null, s.m || null, s.d || null, s.old || null]);
  }
  return id;
}

const LIST = (app, H) => app.inject({ url: '/api/fta/archive-boxes', headers: H });
const GRID = (app, H, id) => app.inject({ url: `/api/fta/archive-boxes/${id}`, headers: H });
const CARDS = (app, H, boxId, cardId) => app.inject({ url: `/api/fta/archive-boxes/${boxId}/cards/${cardId}`, headers: H });
const LOC = (app, H, q) => app.inject({ url: `/api/fta/archive-locate?q=${encodeURIComponent(q)}`, headers: H });

test('盒清单：只列有卡归档的盒，聚合容量/已占孔/卡数/空位；无卡盒与孤立卡不出现', async () => {
  const { app, H } = await boot();
  const b1 = makeBox({ boxName: 'ARC-01' });
  const b2 = makeBox({ rows: 2, cols: 2, boxName: 'ARC-02' });
  makeBox({ boxName: 'ARC-EMPTY' }); // 没有卡 → 不列
  mkCard('BD-2024-01', slotByName(b1.slots, 'A1').id);
  mkCard('BD-2024-02', slotByName(b1.slots, 'B3').id);
  mkCard('BD-2024-03', b2.boxId); // 直接挂盒（盒级挂卡）
  // 脏数据：卡指向一个不存在的节点 → 不归盒、不报错
  mkCard('BD-2024-04', uuid());

  const r = await LIST(app, H);
  assert.equal(r.statusCode, 200);
  const rows = r.json().rows;
  assert.equal(rows.length, 2);
  const f1 = rows.find(x => x.node_id === b1.boxId);
  assert.equal(f1.name, 'ARC-01');
  assert.equal(f1.capacity, 96);
  assert.equal(f1.used, 2);   // A1 + B3 两个不同孔位
  assert.equal(f1.cards, 2);
  assert.equal(f1.free, 94);
  assert.match(f1.title, /ARC-01/); // title = 设备 / 层 / 盒
  const f2 = rows.find(x => x.node_id === b2.boxId);
  assert.equal(f2.capacity, 4);
  assert.equal(f2.used, 0);   // 盒级挂卡不占具体孔位
  assert.equal(f2.cards, 1);
  assert.equal(f2.free, 4);
});

test('盒详情网格：rows/cols 由孔名推导、A1.. 行列序、卡占用映射、盒级挂卡进 unpositioned', async () => {
  const { app, H } = await boot();
  const b = makeBox({ boxName: 'ARC-09' });
  const c1 = mkCard('BD-2024-11', slotByName(b.slots, 'A1').id, { sampleCount: 2 });
  mkCard('BD-2024-12', slotByName(b.slots, 'H12').id, { sampleCount: 4 });
  const loose = mkCard('BD-2024-13', b.boxId); // 盒级挂卡

  const r = await GRID(app, H, b.boxId);
  assert.equal(r.statusCode, 200);
  const g = r.json();
  assert.equal(g.rows, 8); assert.equal(g.cols, 12);
  assert.equal(g.capacity, 96);
  assert.equal(g.used, 2);
  assert.equal(g.cards, 3);   // 2 孔位卡 + 1 盒级卡
  assert.equal(g.free, 94);
  assert.match(g.box.title, /ARC-09/);
  assert.equal(g.cells.length, 96);
  assert.deepEqual(g.cells.slice(0, 3).map(c => c.well), ['A1', 'A2', 'A3']); // 行列序而非字符串序
  assert.equal(g.cells[g.cells.length - 1].well, 'H12');
  const a1 = g.cells[0];
  assert.deepEqual(a1.card, { card_id: c1, card_no: 'BD-2024-11', sample_count: 2, country: 'BD', sample_year: '2024' });
  const a2 = g.cells[1];
  assert.equal(a2.card, null);
  assert.equal(g.unpositioned.length, 1);
  assert.equal(g.unpositioned[0].card_id, loose);
  assert.equal(g.unpositioned[0].card_no, 'BD-2024-13');
});

test('盒详情 404：不存在的 id / 非盒节点', async () => {
  const { app, H } = await boot();
  const { devId } = makeBox();
  assert.equal((await GRID(app, H, uuid())).statusCode, 404);
  assert.equal((await GRID(app, H, devId)).statusCode, 404); // 设备不是盒
});

test('非规则命名兜底：st001 类历史前缀名不矩阵化（rows/cols=null），cells 保持原序流式', async () => {
  const { app, H } = await boot();
  const devId = uuid();
  run(`INSERT INTO storage_node (id, kind, name) VALUES (?, 'device', ?)`, [devId, '货架st']);
  const boxId = uuid();
  run(`INSERT INTO storage_node (id, parent_id, kind, name) VALUES (?, ?, 'box', ?)`, [boxId, devId, 'ARC-ST']);
  for (const n of ['st001', 'st002', 'st003']) {
    run(`INSERT INTO storage_node (id, parent_id, kind, name) VALUES (?, ?, 'slot', ?)`, [uuid(), boxId, n]);
  }
  mkCard('BD-2024-71', (all(`SELECT id FROM storage_node WHERE parent_id=? AND kind='slot' ORDER BY name`, [boxId]))[0].id);
  const g = (await GRID(app, H, boxId)).json();
  assert.equal(g.rows, null);
  assert.equal(g.cols, null);
  assert.deepEqual(g.cells.map(c => c.well), ['st001', 'st002', 'st003']);
  assert.equal(g.cells[0].card.card_no, 'BD-2024-71');
});

test('点卡看样品：返回卡信息 + 样品清单（样品号/寄主/状态/well_no/采样日期）；跨盒取数 404', async () => {
  const { app, H } = await boot();
  const b1 = makeBox({ boxName: 'ARC-A' });
  const b2 = makeBox({ boxName: 'ARC-B' });
  const card = mkCard('BD-2024-21', slotByName(b1.slots, 'C4').id, {
    sampleCount: 2,
    samples: [
      { no: 'BD-2024-21-01', well: 1, host: 'potato', status: '成功', y: '2024', m: '05', d: '12' },
      { no: 'BD-2024-21-02', well: 2, host: 'tomato', status: 'Failed' },
    ],
  });
  const other = mkCard('BD-2024-22', slotByName(b2.slots, 'A1').id);

  const r = await CARDS(app, H, b1.boxId, card);
  assert.equal(r.statusCode, 200);
  const j = r.json();
  assert.equal(j.card.card_no, 'BD-2024-21');
  assert.equal(j.card.sample_count, 2);
  assert.equal(j.well, 'C4');
  assert.deepEqual(j.samples.map(s => s.sample_no), ['BD-2024-21-01', 'BD-2024-21-02']);
  assert.deepEqual(j.samples.map(s => s.well_no), [1, 2]);
  assert.equal(j.samples[0].host, 'potato');
  assert.equal(j.samples[0].result_status, '成功');
  assert.equal(j.samples[0].collect_month, '05');

  // 盒级挂卡也能看（well 为 null）；跨盒 404；不存在的卡 404
  const loose = mkCard('BD-2024-23', b2.boxId);
  const r2 = await CARDS(app, H, b2.boxId, loose);
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.json().well, null);
  assert.equal((await CARDS(app, H, b1.boxId, other)).statusCode, 404);
  assert.match((await CARDS(app, H, b1.boxId, other)).json().error, /不在该盒内/);
  assert.equal((await CARDS(app, H, b1.boxId, uuid())).statusCode, 404);
});

test('卡号定位：连字符精确写法命中孔位（box/well/path/unpositioned=false）', async () => {
  const { app, H } = await boot();
  const b = makeBox({ boxName: 'ARC-L1' });
  mkCard('BD-2024-01', slotByName(b.slots, 'B3').id);
  const r = await LOC(app, H, 'BD-2024-01');
  assert.equal(r.statusCode, 200);
  const hit = r.json();
  assert.equal(hit.card_no, 'BD-2024-01');
  assert.equal(hit.box.node_id, b.boxId);
  assert.equal(hit.well, 'B3');
  assert.equal(hit.unpositioned, false);
  assert.match(hit.path, /ARC-L1 \/ B3/); // 设备 / 层 / 盒 / 孔
  assert.deepEqual(hit.duplicates, []);
});

test('卡号定位：无连字符（BD202401）与夹杂写法（bd 2024_01）同样命中', async () => {
  const { app, H } = await boot();
  const b = makeBox({ boxName: 'ARC-L2' });
  const slot = slotByName(b.slots, 'A7');
  mkCard('BD-2024-02', slot.id);
  for (const q of ['BD202402', 'bd-2024-02', 'BD_2024.02', 'BD 2024 02']) {
    const r = await LOC(app, H, q);
    assert.equal(r.statusCode, 200, `q=${q}`);
    assert.equal(r.json().card_no, 'BD-2024-02');
    assert.equal(r.json().well, 'A7');
  }
});

test('样品号定位：命中样品归属卡；散样（未挂卡）返回 unpositioned 引导', async () => {
  const { app, H } = await boot();
  const b = makeBox({ boxName: 'ARC-L3' });
  mkCard('BD-2024-31', slotByName(b.slots, 'D2').id, {
    samples: [{ no: 'BD-2024-31-01', well: 1 }],
  });
  const r = await LOC(app, H, 'BD-2024-31-01');
  assert.equal(r.statusCode, 200);
  const hit = r.json();
  assert.equal(hit.card_no, 'BD-2024-31');
  assert.equal(hit.sample_no, 'BD-2024-31-01');
  assert.equal(hit.well, 'D2');

  // 无连字符样品号也行
  assert.equal((await LOC(app, H, 'BD20243101')).json().card_no, 'BD-2024-31');

  // 散样：样品存在但没挂卡 → box=null unpositioned=true（前端提示补挂卡）
  mkCard('BD-2024-32', null, { samples: [{ no: 'BD-2024-32-01', well: 1 }] });
  const r3 = await LOC(app, H, 'BD-2024-32-01');
  assert.equal(r3.statusCode, 200);
  const h3 = r3.json();
  assert.equal(h3.box, null);
  assert.equal(h3.unpositioned, true);
  assert.equal(h3.sample_no, 'BD-2024-32-01');
});

test('老卡号（old_card_no）定位：多样品同老卡号归并到一张卡、不算多命中', async () => {
  const { app, H } = await boot();
  const b = makeBox({ boxName: 'ARC-L4' });
  mkCard('BD-2024-41', slotByName(b.slots, 'E5').id, {
    samples: [
      { no: 'BD-2024-41-01', well: 1, old: 'OLD-77' },
      { no: 'BD-2024-41-02', well: 2, old: 'OLD-77' },
    ],
  });
  const r = await LOC(app, H, 'OLD-77');
  assert.equal(r.statusCode, 200);
  const hit = r.json();
  assert.equal(hit.card_no, 'BD-2024-41');
  assert.equal(hit.well, 'E5');
  assert.equal(hit.matched_by, 'old_card_no');
  assert.deepEqual(hit.duplicates, []);
});

test('多命中防重：归一后同号的第二张卡返回第一个 + duplicates 提示', async () => {
  const { app, H } = await boot();
  const b = makeBox({ boxName: 'ARC-L5' });
  const c1 = mkCard('CD-2024-1', slotByName(b.slots, 'A1').id);
  mkCard('CD20241', slotByName(b.slots, 'A2').id); // 归一化后同为 CD20241
  const r = await LOC(app, H, 'CD-2024-1');
  assert.equal(r.statusCode, 200);
  const hit = r.json();
  assert.equal(hit.card_id, c1); // ORDER BY card_no 第一个（CD-2024-1 < CD20241）
  assert.deepEqual(hit.duplicates, ['CD20241']);
});

test('未命中 404（中文引导）、空 q 400；定位优先级卡号先于样品号/老卡号', async () => {
  const { app, H } = await boot();
  makeBox({ boxName: 'ARC-L6' });
  const miss = await LOC(app, H, 'XX-9999-99');
  assert.equal(miss.statusCode, 404);
  assert.match(miss.json().error, /没有找到/);
  assert.match(miss.json().error, /连字符/); // 引导换写法
  assert.equal((await app.inject({ url: '/api/fta/archive-locate', headers: H })).statusCode, 400);

  // 卡号与样品号归一后同串：卡号优先（样品号只做卡号未命中时的兜底）
  const b = makeBox({ boxName: 'ARC-L6B' });
  mkCard('EE-2024-01', slotByName(b.slots, 'A1').id);
  mkCard('ZZ-2024-09', slotByName(b.slots, 'A2').id, { samples: [{ no: 'EE-2024-01-01', well: 1 }] });
  // EE-2024-01 是卡号；EE-2024-01-01（归一 EE20240101）≠ EE202401，各自独立命中
  assert.equal((await LOC(app, H, 'EE-2024-01')).json().card_no, 'EE-2024-01');
  assert.equal((await LOC(app, H, 'EE-2024-01-01')).json().card_no, 'ZZ-2024-09');
});

test('权限：未登录 401；viewer 登录可读全部 F7 路由', async () => {
  const { app, H } = await boot();
  const b = makeBox({ boxName: 'ARC-L7' });
  mkCard('BD-2024-51', slotByName(b.slots, 'A1').id);
  const vTok = await makeUserAndToken(app, { username: 'v7', password: 'p', role: 'viewer' });
  const VH = { authorization: `Bearer ${vTok}`, 'content-type': 'application/json' };

  for (const p of ['/api/fta/archive-boxes', `/api/fta/archive-boxes/${b.boxId}`, '/api/fta/archive-locate?q=BD-2024-51']) {
    assert.equal((await app.inject({ url: p })).statusCode, 401, `401: ${p}`);
    assert.equal((await app.inject({ url: p, headers: VH })).statusCode, 200, `viewer 200: ${p}`);
  }
  const list = (await app.inject({ url: '/api/fta/archive-boxes', headers: VH })).json();
  assert.equal(list.rows.length, 1);
});
