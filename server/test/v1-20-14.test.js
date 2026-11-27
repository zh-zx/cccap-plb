import { test } from 'node:test';
import assert from 'node:assert';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// v1.20.14 两块核心行为：
// 1) 菌株状态口径只认「冻存管检查」（category='tube'）——活化/转板巡检只留痕 + 进待办，
//    不再把台账 pill / 详情 lastInspection 染红（2026-11-26 用户明确）。
// 2) GET /api/todos 统一待办：anomalies = 未解决巡检异常（全类别）；
//    windows = 传代作业窗口（阈值规则驱动，后续对应动作算办结，90 天缓冲防补录刷屏）。

const daysAgo = (n) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

test('状态口径：转板/活化巡检异常不进菌株状态，冻存管检查异常才进', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const inspRoutes = (await import('../src/routes/inspections.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(isoRoutes); await f.register(inspRoutes); });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };

  const { id } = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'P-TUBE1' } })).json();

  // 转板检查异常：只留痕，不改台账状态
  const plateResp = await app.inject({ method: 'POST', url: '/api/inspections', headers: H,
    payload: { isolate_code: 'P-TUBE1', category: 'plate', issue: 'contaminated' } });
  assert.equal(plateResp.statusCode, 200);
  let list = (await app.inject({ url: '/api/isolates?limit=50', headers: H })).json();
  let row = list.rows.find(r => r.isolate_no === 'P-TUBE1');
  assert.equal(row.last_insp_status, undefined, 'plate 类巡检不产生 last_insp_* 状态');
  let det = (await app.inject({ url: `/api/isolates/${id}`, headers: H })).json();
  assert.equal(det.lastInspection, null, 'plate 类巡检不进详情 lastInspection');

  // 冻存管检查异常：进台账状态（原有行为不变）
  const tubeResp = await app.inject({ method: 'POST', url: '/api/inspections', headers: H,
    payload: { isolate_code: 'P-TUBE1', category: 'tube', issue: 'contaminated' } });
  assert.equal(tubeResp.statusCode, 200);
  list = (await app.inject({ url: '/api/isolates?limit=50', headers: H })).json();
  row = list.rows.find(r => r.isolate_no === 'P-TUBE1');
  assert.equal(row.last_insp_status, 'open', 'tube 类巡检异常仍染红台账');
  det = (await app.inject({ url: `/api/isolates/${id}`, headers: H })).json();
  assert.equal(det.lastInspection.status, 'open');
  assert.equal(det.lastInspection.category, 'tube');
});

test('/api/todos：401 兜底；anomalies 全类别；windows 出现/办结/90 天缓冲三态', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const inspRoutes = (await import('../src/routes/inspections.js')).default;
  const wrRoutes = (await import('../src/routes/work-records.js')).default;
  const todosRoutes = (await import('../src/routes/todos.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(isoRoutes); await f.register(inspRoutes);
    await f.register(wrRoutes); await f.register(todosRoutes);
  });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };

  // 无 token → 401
  assert.equal((await app.inject({ url: '/api/todos' })).statusCode, 401);

  const mkIso = async (no) => (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: no } })).json();
  const anomaly = await mkIso('P-ANO');
  const winAct = await mkIso('P-WACT');   // 活化窗口：出现 → 办结
  const winOld = await mkIso('P-WOLD');   // 活化 100 天前：90 天缓冲排除
  const winPlate = await mkIso('P-WPL');  // 转板窗口：巡检办结

  // anomalies：plate + tube 两类 open 异常都要出现（全类别）
  await app.inject({ method: 'POST', url: '/api/inspections', headers: H,
    payload: { isolate_code: 'P-ANO', category: 'plate', issue: 'contaminated' } });
  await app.inject({ method: 'POST', url: '/api/inspections', headers: H,
    payload: { isolate_code: 'P-ANO', category: 'tube', issue: 'contaminated' } });
  let t = (await app.inject({ url: '/api/todos', headers: { authorization: `Bearer ${tok}` } })).json();
  const anoCats = t.anomalies.filter(a => a.isolate_no === 'P-ANO').map(a => a.category).sort();
  assert.deepEqual(anoCats, ['plate', 'tube'], '异常待办覆盖全类别');
  assert.ok(t.anomalies.every(a => a.issue_zh), 'issue 联查带出中文');

  // windows 三态 —— 活化后未转管（activate.to_tube 阈值 14 天）
  const act = (opIds, date) => app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'activate', op_date: date, isolate_ids: opIds } });
  assert.equal((await act([winAct.id], daysAgo(20))).statusCode, 200);  // 20 天 > 14 阈值
  assert.equal((await act([winOld.id], daysAgo(100))).statusCode, 200); // 100 天 > 90 缓冲
  t = (await app.inject({ url: '/api/todos', headers: { authorization: `Bearer ${tok}` } })).json();
  let w = t.windows.find(x => x.isolate_no === 'P-WACT');
  assert.ok(w, '活化 20 天未转管 → 进待办');
  assert.equal(w.kind, 'activate');
  assert.equal(w.operator_target, 'record-tube');
  assert.equal(w.days_since, 20);
  assert.ok(!t.windows.find(x => x.isolate_no === 'P-WOLD'), '活化 100 天前 → 被 90 天缓冲排除');
  // 办结：之后有转管事件 → 待办消失
  assert.equal((await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'tube', op_date: daysAgo(0), isolate_ids: [winAct.id] } })).statusCode, 200);
  t = (await app.inject({ url: '/api/todos', headers: { authorization: `Bearer ${tok}` } })).json();
  assert.ok(!t.windows.find(x => x.isolate_no === 'P-WACT'), '后续转管 → 活化待办办结消失');

  // windows —— 转板后未检查（plate.check 阈值 30 天），后续 plate 类巡检算办结
  assert.equal((await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'plate', op_date: daysAgo(40), isolate_ids: [winPlate.id] } })).statusCode, 200);
  t = (await app.inject({ url: '/api/todos', headers: { authorization: `Bearer ${tok}` } })).json();
  let wp = t.windows.find(x => x.isolate_no === 'P-WPL');
  assert.ok(wp, '转板 40 天未检查 → 进待办');
  assert.equal(wp.kind, 'plate');
  assert.equal(wp.operator_target, 'inspection');
  assert.equal(wp.days_since, 40);
  // 办结判定只看「之后做了转板检查」这个动作（不看结果好坏）；单条上报不支持补日期，
  // 且字典无 normal（正常结果由巡检批次自动补录）——这里用合法异常项代表检查动作本身。
  await app.inject({ method: 'POST', url: '/api/inspections', headers: H,
    payload: { isolate_code: 'P-WPL', category: 'plate', issue: 'nogrowth' } });
  t = (await app.inject({ url: '/api/todos', headers: { authorization: `Bearer ${tok}` } })).json();
  assert.ok(!t.windows.find(x => x.isolate_no === 'P-WPL'), '后续转板检查 → 转板待办办结消失');
});
