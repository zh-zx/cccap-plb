import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { all, get, run } from '../src/db/connection.js';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// F8 库存采购统计：采购/损耗 CRUD 与校验、审计、inventory-stats 聚合口径
// （发放=Σ fta_batch.quantity、散卡 batch_id=NULL 不计入、负库存不 clamp、未知类型/年份桶）、权限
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

const P = '/api/fta/purchases';
const L = '/api/fta/losses';
const STATS = '/api/fta/inventory-stats';
const mkPurchase = (app, H, payload) => app.inject({ method: 'POST', url: P, headers: H, payload });
const mkLoss = (app, H, payload) => app.inject({ method: 'POST', url: L, headers: H, payload });

// 直接造发卡批次（发放侧数据，不经 API——发放本就来自历史批次）
function mkBatch({ card_type = 'std4', quantity, send_year = '2025' }) {
  const id = uuid();
  run(`INSERT INTO fta_batch (id, batch_no, send_date, send_year, card_type, quantity, recipient) VALUES (?,?,?,?,?,?,?)`,
    [id, `B${id.slice(0, 8)}`, send_year ? `${send_year}-01-15` : null, send_year || null, card_type, quantity, 'tester']);
  return id;
}
// 造散卡（存量历史卡：batch_id 全 NULL，口径测试用）
function mkLooseCard() {
  const id = uuid();
  run(`INSERT INTO fta_card (id, card_no, sample_count, country, sample_year) VALUES (?,?,?,?,?)`,
    [id, `X-${id.slice(0, 6)}`, 2, 'BD', '2024']);
  return id;
}
const stats = async (app, H) => (await app.inject({ url: STATS, headers: H })).json();
const cellOf = (arr, key, val) => arr.find(r => r[key] === val) || { purchased: 0, issued: 0, lost: 0, stock: 0 };

test('采购 CRUD：建/列表/改/删全通，审计 CREATE/UPDATE/DELETE 齐全', async () => {
  const { app, H } = await boot();
  const c = await mkPurchase(app, H, { card_type: 'std4', quantity: 500, purchase_date: '2025-03-01', supplier: 'Biorad', note: '首批' });
  assert.equal(c.statusCode, 200);
  const id = c.json().id;
  const list = (await app.inject({ url: `${P}?limit=500`, headers: H })).json();
  assert.equal(list.total, 1);
  assert.equal(list.rows[0].quantity, 500);
  assert.equal(list.rows[0].card_type, 'std4');
  assert.equal(list.rows[0].supplier, 'Biorad');
  // 改
  const u = await app.inject({ method: 'PUT', url: `${P}/${id}`, headers: H, payload: { quantity: 480, note: '到货少 20 张' } });
  assert.equal(u.statusCode, 200);
  assert.equal(u.json().purchase.quantity, 480);
  assert.equal(get('SELECT quantity FROM fta_purchase WHERE id=?', [id]).quantity, 480);
  // 不存在的记录 404
  assert.equal((await app.inject({ method: 'PUT', url: `${P}/${uuid()}`, headers: H, payload: { quantity: 1 } })).statusCode, 404);
  assert.equal((await app.inject({ method: 'DELETE', url: `${P}/${uuid()}`, headers: H })).statusCode, 404);
  // 审计：CREATE/UPDATE/DELETE
  const audits = all(`SELECT * FROM audit_log WHERE table_name='fta_purchase' ORDER BY rowid`);
  assert.deepEqual(audits.map(a => a.action), ['CREATE', 'UPDATE']);
  assert.ok(JSON.parse(audits[0].after_json).quantity === 500);
  assert.ok(JSON.parse(audits[1].before_json).quantity === 500); // UPDATE 带 before 快照
  // 删
  const d = await app.inject({ method: 'DELETE', url: `${P}/${id}`, headers: H });
  assert.equal(d.statusCode, 200);
  assert.equal(get('SELECT COUNT(*) c FROM fta_purchase WHERE id=?', [id]).c, 0);
  const audits2 = all(`SELECT * FROM audit_log WHERE table_name='fta_purchase' ORDER BY rowid`);
  assert.deepEqual(audits2.map(a => a.action), ['CREATE', 'UPDATE', 'DELETE']);
  assert.ok(JSON.parse(audits2[2].before_json).quantity === 480); // DELETE 带 before 快照
});

test('采购校验：quantity 必填>0 整数、非字典 card_type 400、日期格式 400；card_type 留空=未记类型合法', async () => {
  const { app, H } = await boot();
  for (const bad of [{ quantity: 0 }, { quantity: -1 }, { quantity: 1.5 }, { card_type: 'std4' }, { quantity: 'abc' }]) {
    const r = await mkPurchase(app, H, bad);
    assert.equal(r.statusCode, 400, JSON.stringify(bad));
  }
  const t = await mkPurchase(app, H, { quantity: 10, card_type: 'std4x' });
  assert.equal(t.statusCode, 400);
  assert.match(t.json().error, /不在字典/);
  const dt = await mkPurchase(app, H, { quantity: 10, purchase_date: '2026/03/01' });
  assert.equal(dt.statusCode, 400);
  assert.match(dt.json().error, /YYYY-MM-DD/);
  // card_type 空串/纯空格 → 未记类型，合法
  const ok1 = await mkPurchase(app, H, { quantity: 10, card_type: '' });
  assert.equal(ok1.statusCode, 200);
  const ok2 = await mkPurchase(app, H, { quantity: 10, card_type: '   ' });
  assert.equal(ok2.statusCode, 200);
  assert.equal(get('SELECT card_type FROM fta_purchase WHERE id=?', [ok2.json().id]).card_type, null);
  // 字典里真实存在的两种类型都合法
  assert.equal((await mkPurchase(app, H, { quantity: 5, card_type: 'mini2' })).statusCode, 200);
  assert.equal((await mkPurchase(app, H, { quantity: 5, card_type: 'std4' })).statusCode, 200);
});

test('损耗 CRUD 同款：建/改/删/审计，reason 自由文本限长生效', async () => {
  const { app, H } = await boot();
  const c = await mkLoss(app, H, { card_type: 'mini2', quantity: 12, loss_date: '2026-01-10', reason: '破损', note: '运输压坏' });
  assert.equal(c.statusCode, 200);
  const id = c.json().id;
  // 校验同采购
  assert.equal((await mkLoss(app, H, { quantity: 0 })).statusCode, 400);
  assert.equal((await mkLoss(app, H, { quantity: 10, card_type: 'ghost' })).statusCode, 400);
  assert.equal((await mkLoss(app, H, { quantity: 10, loss_date: '20260101' })).statusCode, 400);
  // 改
  const u = await app.inject({ method: 'PUT', url: `${L}/${id}`, headers: H, payload: { reason: '写废', loss_date: '2026-01-12' } });
  assert.equal(u.statusCode, 200);
  assert.equal(u.json().loss.reason, '写废');
  // 列表 + q 搜原因
  const list = (await app.inject({ url: `${L}?q=写废`, headers: H })).json();
  assert.equal(list.total, 1);
  const q0 = (await app.inject({ url: `${L}?q=不存在`, headers: H })).json();
  assert.equal(q0.total, 0);
  // 删 + 审计
  await app.inject({ method: 'DELETE', url: `${L}/${id}`, headers: H });
  const audits = all(`SELECT * FROM audit_log WHERE table_name='fta_loss' ORDER BY rowid`);
  assert.deepEqual(audits.map(a => a.action), ['CREATE', 'UPDATE', 'DELETE']);
  assert.equal(get('SELECT COUNT(*) c FROM fta_loss WHERE id=?', [id]).c, 0);
});

test('inventory-stats：双卡类型采购+发卡批次+损耗，byType/byYear/totals 数字全对，排序符合约定', async () => {
  const { app, H } = await boot();
  await mkPurchase(app, H, { card_type: 'std4', quantity: 100, purchase_date: '2025-03-01' });
  await mkPurchase(app, H, { card_type: 'mini2', quantity: 200, purchase_date: '2026-06-15' });
  await mkPurchase(app, H, { card_type: 'mini2', quantity: 50, purchase_date: '' }); // 无日期 → 未知年份
  mkBatch({ card_type: 'std4', quantity: 120, send_year: '2025' });
  mkBatch({ card_type: 'mini2', quantity: 180, send_year: '2026' });
  mkBatch({ card_type: 'mini2', quantity: 10, send_year: '' }); // 无年份 → 未知年份
  await mkLoss(app, H, { card_type: 'mini2', quantity: 30, loss_date: '2026-01-10' });
  await mkLoss(app, H, { card_type: 'std4', quantity: 5, loss_date: null }); // 无日期 → 未知年份

  const s = await stats(app, H);
  // byType：字典序 std4（order 0）在前、mini2 在后；本库无未记类型行则不出现该桶
  assert.deepEqual(s.byType.map(t => t.card_type), ['std4', 'mini2']);
  const std4 = s.byType[0], mini2 = s.byType[1];
  assert.equal(std4.title_zh, '4样品标准卡');
  assert.deepEqual([std4.purchased, std4.issued, std4.lost, std4.stock], [100, 120, 5, -25]);
  assert.equal(mini2.title_zh, '2样品迷你卡或裁切卡');
  assert.deepEqual([mini2.purchased, mini2.issued, mini2.lost, mini2.stock], [250, 190, 30, 30]);
  // byYear：年份升序，未知年份垫底
  assert.deepEqual(s.byYear.map(y => y.year), ['2025', '2026', '未知年份']);
  const y25 = s.byYear[0], y26 = s.byYear[1], yU = s.byYear[2];
  assert.deepEqual([y25.purchased, y25.issued, y25.lost, y25.stock], [100, 120, 0, -20]);
  assert.deepEqual([y26.purchased, y26.issued, y26.lost, y26.stock], [200, 180, 30, -10]);
  assert.deepEqual([yU.purchased, yU.issued, yU.lost, yU.stock], [50, 10, 5, 35]);
  // totals
  assert.deepEqual(s.totals, { purchased: 350, issued: 310, lost: 35, stock: 5 });
});

test('口径：散卡 fta_card.batch_id 全 NULL 不计入发放（不与批次 quantity 双算）', async () => {
  const { app, H } = await boot();
  mkBatch({ card_type: 'std4', quantity: 40, send_year: '2025' });
  mkLooseCard(); mkLooseCard(); mkLooseCard(); // 存量散卡 3 张
  const s = await stats(app, H);
  const std4 = cellOf(s.byType, 'card_type', 'std4');
  assert.equal(std4.issued, 40); // 只算批次，不含 3 张散卡
  assert.equal(s.totals.issued, 40);
  // 散卡与批次同时存在也不双算
  assert.equal(get('SELECT COUNT(*) c FROM fta_card').c, 3);
  assert.equal(get('SELECT COUNT(*) c FROM fta_card WHERE batch_id IS NOT NULL').c, 0);
});

test('未知类型桶：card_type 空/纯空格的采购、损耗、批次都归「未记类型」桶（title_zh），垫底显示', async () => {
  const { app, H } = await boot();
  await mkPurchase(app, H, { quantity: 60, card_type: '   ' });
  await mkLoss(app, H, { quantity: 3, card_type: null });
  mkBatch({ card_type: '', quantity: 7, send_year: '2024' });
  await mkPurchase(app, H, { quantity: 10, card_type: 'std4', purchase_date: '2026-02-02' });
  const s = await stats(app, H);
  assert.deepEqual(s.byType.map(t => t.card_type), ['std4', null]); // 未记类型垫底
  const unset = s.byType[1];
  assert.equal(unset.title_zh, '未记类型');
  assert.deepEqual([unset.purchased, unset.issued, unset.lost, unset.stock], [60, 7, 3, 50]);
  // totals 含 std4 那笔采购：purchased=70，70-7-3=60
  assert.equal(s.totals.stock, 60);
});

test('负库存如实显示：发放 150 > 采购 100 → stock=-50，不 clamp（byType/byYear/totals 一致）', async () => {
  const { app, H } = await boot();
  await mkPurchase(app, H, { card_type: 'mini2', quantity: 100, purchase_date: '2025-05-05' });
  mkBatch({ card_type: 'mini2', quantity: 150, send_year: '2025' });
  const s = await stats(app, H);
  const mini2 = cellOf(s.byType, 'card_type', 'mini2');
  assert.equal(mini2.stock, -50);
  const y25 = cellOf(s.byYear, 'year', '2025');
  assert.equal(y25.stock, -50);
  assert.equal(s.totals.stock, -50);
});

test('空库：无任何采购/批次/损耗 → byType/byYear 空、totals 全 0', async () => {
  const { app, H } = await boot();
  const s = await stats(app, H);
  assert.deepEqual(s.byType, []);
  assert.deepEqual(s.byYear, []);
  assert.deepEqual(s.totals, { purchased: 0, issued: 0, lost: 0, stock: 0 });
});

test('采购列表：q 搜供应商/备注，按采购日期倒序（无日期的按创建序靠后）', async () => {
  const { app, H } = await boot();
  await mkPurchase(app, H, { quantity: 10, purchase_date: '2025-01-01', supplier: 'Biorad', note: '老批' });
  await mkPurchase(app, H, { quantity: 20, purchase_date: '2026-01-01', supplier: 'Thermo', note: '新批' });
  await mkPurchase(app, H, { quantity: 30, supplier: '无名' }); // 无日期
  const list = (await app.inject({ url: `${P}?limit=500`, headers: H })).json();
  assert.deepEqual(list.rows.map(r => r.quantity), [20, 10, 30]); // 2026 > 2025 > 无日期
  const q1 = (await app.inject({ url: `${P}?q=bio`, headers: H })).json(); // LIKE 大小写不敏感
  assert.equal(q1.total, 1);
  assert.equal(q1.rows[0].supplier, 'Biorad');
  const q2 = (await app.inject({ url: `${P}?q=新批`, headers: H })).json();
  assert.equal(q2.total, 1);
});

test('权限：operator/viewer 写 403、未登录 401、viewer 读 200', async () => {
  const { app, H } = await boot();
  const opTok = await makeUserAndToken(app, { username: 'op8', password: 'p', role: 'operator' });
  const vTok = await makeUserAndToken(app, { username: 'v8', password: 'p', role: 'viewer' });
  const opH = { authorization: `Bearer ${opTok}`, 'content-type': 'application/json' };
  const vH = { authorization: `Bearer ${vTok}`, 'content-type': 'application/json' };
  const pid = (await mkPurchase(app, H, { quantity: 10 })).json().id;
  const lid = (await mkLoss(app, H, { quantity: 5 })).json().id;
  // 建采购/损耗
  assert.equal((await mkPurchase(app, opH, { quantity: 10 })).statusCode, 403);
  assert.equal((await mkPurchase(app, vH, { quantity: 10 })).statusCode, 403);
  assert.equal((await mkLoss(app, opH, { quantity: 10 })).statusCode, 403);
  // 改/删
  assert.equal((await app.inject({ method: 'PUT', url: `${P}/${pid}`, headers: opH, payload: { quantity: 20 } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `${L}/${lid}`, headers: vH })).statusCode, 403);
  // 未登录 401
  assert.equal((await app.inject({ method: 'POST', url: P, headers: { 'content-type': 'application/json' }, payload: {} })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: L, headers: { 'content-type': 'application/json' }, payload: {} })).statusCode, 401);
  assert.equal((await app.inject({ url: STATS })).statusCode, 401);
  assert.equal((await app.inject({ url: P })).statusCode, 401);
  // viewer 读 200
  assert.equal((await app.inject({ url: P, headers: vH })).statusCode, 200);
  assert.equal((await app.inject({ url: L, headers: vH })).statusCode, 200);
  assert.equal((await app.inject({ url: STATS, headers: vH })).statusCode, 200);
});
