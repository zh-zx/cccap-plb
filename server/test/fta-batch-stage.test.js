import { test } from 'node:test';
import assert from 'node:assert/strict';
import { all } from '../src/db/connection.js';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// F3 阶段流转：批量阶段更新 + 样品详情时间线数据（卡片回收日期）
async function boot() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(ftaRoutes); });
  const token = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  return { app, H };
}

const BS = (app, H, payload) => app.inject({ method: 'POST', url: '/api/fta/samples/batch-stage', headers: H, payload });
const S = async (app, H, id) => (await app.inject({ url: `/api/fta/samples/${id}`, headers: H })).json();

test('批量阶段更新：extract 三列齐写并逐样品回读；pcr/seq 映射正确且忽略 operator；审计已写入', async () => {
  const { app, H } = await boot();
  const c = await app.inject({ method: 'POST', url: '/api/fta/cards', headers: H, payload: { card_no: 'C1', sample_count: 3, return_date: '2026-11-01' } });
  const cardId = c.json().id;
  const mk = async (no, onCard) => (await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: no, card_id: onCard ? cardId : undefined } })).json().id;
  const s1 = await mk('T1-2026-01', true);
  const s2 = await mk('T1-2026-02', true);
  const s3 = await mk('T1-2026-03', false); // 散样

  const r = await BS(app, H, { ids: [s1, s2, s3], stage: 'extract', status: '完成', date: '2026-11-10', operator: '郭梅' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().updated, 3);
  assert.deepEqual(r.json().ids, [s1, s2, s3]);
  for (const id of [s1, s2, s3]) {
    const g = await S(app, H, id);
    assert.equal(g.extract_status, '完成');
    assert.equal(g.extract_date, '2026-11-10');
    assert.equal(g.extract_operator, '郭梅');
    assert.equal(g.pcr_status, '未开始'); // 其他阶段不受影响
    assert.equal(g.seq_status, '未开始');
  }

  // pcr：只写 status+date 两列，operator 被忽略（该阶段无操作人列），extract 三列不动
  const r2 = await BS(app, H, { ids: [s1], stage: 'pcr', status: '进行中', date: '2026-11-11', operator: '不应被记录的人' });
  assert.equal(r2.statusCode, 200);
  const g1 = await S(app, H, s1);
  assert.equal(g1.pcr_status, '进行中');
  assert.equal(g1.pcr_date, '2026-11-11');
  assert.equal(g1.extract_status, '完成');
  assert.equal(g1.extract_date, '2026-11-10');
  assert.equal(g1.extract_operator, '郭梅');

  // seq：不填日期 → 只改状态，日期列保持空
  const r3 = await BS(app, H, { ids: [s1], stage: 'seq', status: '完成' });
  assert.equal(r3.statusCode, 200);
  const g1b = await S(app, H, s1);
  assert.equal(g1b.seq_status, '完成');
  assert.ok(g1b.seq_date == null);

  // 审计：三条 BATCH_STAGE（extract/pcr/seq 各一条）
  const audit = all(`SELECT * FROM audit_log WHERE action='BATCH_STAGE'`);
  assert.equal(audit.length, 3);
  const a0 = audit.find(x => x.record_id === 'batch-stage:extract');
  assert.equal(a0.table_name, 'fta_sample');
  const after = JSON.parse(a0.after_json);
  assert.equal(after.updated, 3);
  assert.equal(after.stage, 'extract');
  assert.equal(after.status, '完成');
  assert.equal(after.date, '2026-11-10');
  assert.equal(after.operator, '郭梅');
  // pcr 不记操作人：审计里不应出现 operator 字段
  const aPcr = audit.find(x => x.record_id === 'batch-stage:pcr');
  assert.equal('operator' in JSON.parse(aPcr.after_json), false);
});

test('date 为 null：该阶段日期列与操作人列保持原值（date 传空串等价 null）', async () => {
  const { app, H } = await boot();
  // 已有日期与操作人的样品
  const old = (await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'D1-2026-01', extract_date: '2025-01-01', extract_operator: '旧操作员' } })).json().id;
  // 从未填过的样品
  const fresh = (await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'D1-2026-02' } })).json().id;

  const r = await BS(app, H, { ids: [old, fresh], stage: 'extract', status: '进行中' });
  assert.equal(r.statusCode, 200);
  const o = await S(app, H, old);
  assert.equal(o.extract_status, '进行中');
  assert.equal(o.extract_date, '2025-01-01'); // 日期列不动
  assert.equal(o.extract_operator, '旧操作员'); // 操作人列不动
  const f = await S(app, H, fresh);
  assert.equal(f.extract_status, '进行中');
  assert.ok(f.extract_date == null);
  assert.ok(f.extract_operator == null);

  // date 传空串 = 不动日期，行为一致
  const r2 = await BS(app, H, { ids: [old], stage: 'extract', status: '完成', date: '', operator: '新操作员' });
  assert.equal(r2.statusCode, 200);
  const o2 = await S(app, H, old);
  assert.equal(o2.extract_status, '完成');
  assert.equal(o2.extract_date, '2025-01-01');
  assert.equal(o2.extract_operator, '旧操作员');
});

test('校验：非法 stage / 空 ids / >500 / 坏日期 / 超长状态 400；ids 自动去重', async () => {
  const { app, H } = await boot();
  const sid = (await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'V1-2026-01' } })).json().id;

  const badStage = await BS(app, H, { ids: [sid], stage: 'dna', status: '完成' });
  assert.equal(badStage.statusCode, 400);
  assert.match(badStage.json().error, /stage 只能是 extract（提取）\/pcr\/seq/);

  assert.equal((await BS(app, H, { ids: [], stage: 'extract', status: '完成' })).statusCode, 400);
  assert.equal((await BS(app, H, { stage: 'extract', status: '完成' })).statusCode, 400);
  assert.equal((await BS(app, H, { ids: ['', '   '], stage: 'extract', status: '完成' })).statusCode, 400);
  assert.equal((await BS(app, H, { ids: Array.from({ length: 501 }, (_, i) => `x${i}`), stage: 'extract', status: '完成' })).statusCode, 400);
  assert.equal((await BS(app, H, { ids: [sid], stage: 'extract', status: '' })).statusCode, 400);
  assert.equal((await BS(app, H, { ids: [sid], stage: 'extract', status: 'x'.repeat(21) })).statusCode, 400);
  assert.equal((await BS(app, H, { ids: [sid], stage: 'extract', status: '完成', date: '2026/11/12' })).statusCode, 400);
  assert.equal((await BS(app, H, { ids: [sid], stage: 'extract', status: '完成', operator: 'x'.repeat(51) })).statusCode, 400);

  // 去重：重复 id 只更新一次
  const dup = await BS(app, H, { ids: [sid, sid], stage: 'extract', status: '完成', date: '2026-11-12' });
  assert.equal(dup.statusCode, 200);
  assert.equal(dup.json().updated, 1);
  assert.equal(dup.json().ids.length, 1);
});

test('权限：operator（实验室操作员）与 viewer 批量阶段更新均 403', async () => {
  const { app, H } = await boot();
  const opTok = await makeUserAndToken(app, { username: 'op1', password: 'p', role: 'operator' });
  const vTok = await makeUserAndToken(app, { username: 'vv', password: 'p', role: 'viewer' });
  const payload = { ids: ['whatever'], stage: 'extract', status: '完成' };
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/samples/batch-stage', headers: { authorization: `Bearer ${opTok}`, 'content-type': 'application/json' }, payload })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/samples/batch-stage', headers: { authorization: `Bearer ${vTok}`, 'content-type': 'application/json' }, payload })).statusCode, 403);
});

test('GET samples/:id：挂卡样品返回 card{card_no,return_date}；散样 card=null；原字段兼容', async () => {
  const { app, H } = await boot();
  const c = await app.inject({ method: 'POST', url: '/api/fta/cards', headers: H, payload: { card_no: 'K9', sample_count: 2, return_date: '2026-11-05' } });
  const cardId = c.json().id;
  const onCard = (await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'K9-2026-01', card_id: cardId } })).json().id;
  const loose = (await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'K9-2026-02' } })).json().id;

  const g1 = await S(app, H, onCard);
  assert.deepEqual(g1.card, { card_no: 'K9', return_date: '2026-11-05' });
  assert.equal(g1.sample_no, 'K9-2026-01'); // 原有响应结构兼容（行字段原样展开）
  const g2 = await S(app, H, loose);
  assert.equal(g2.card, null);
});
