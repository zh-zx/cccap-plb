import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// v1.30.2 第一批（A1+A2+A5+A4）回归：
// - A1（P1-04B）：在保菌株补录早于最新已生效事件的普通作业 → applied=0 只留历史：
//   不写「在存」管（不占孔）、不推时钟、不改状态；同日或更晚的普通作业照常生效（>= 口径）。
// - A2（拍板④）：历史补录（applied=0）与「未成功」事件不参与待办窗口/办结/提醒闭环——
//   只有成功的已生效事件才能关待办、推时钟、构成提醒闭环基准。
// - A4（P2-08）：满盒混合批次改为「部分成功」——纯历史项照常留痕（processedIds），
//   只有需落槽的菌株列入 unplaced；纯历史批次在满盒也正常成功。
// - A5（TOCTOU）：补录守卫「读-判-写」整体事务化（work-records / isolates 两处），
//   并发正确性由 BEGIN IMMEDIATE + 事务内重读结构保证，这里以功能回归覆盖守卫口径不回退。

const H = (tok) => ({ authorization: `Bearer ${tok}`, 'content-type': 'application/json' });
async function registerCore(f, { withTodos = false } = {}) {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const wrRoutes = (await import('../src/routes/work-records.js')).default;
  await f.register(authRoutes); await f.register(isoRoutes); await f.register(locRoutes); await f.register(wrRoutes);
  if (withTodos) await f.register((await import('../src/routes/todos.js')).default);
}

test('A1：在保菌株补录更早的转管只留历史（applied=0、不占孔、不推时钟），更晚的照常生效', async () => {
  const app = await makeTestApp(registerCore);
  const tok = await makeUserAndToken(app, { username: 'adm_a1', role: 'admin' });
  const h = H(tok);
  const { get } = await import('../src/db/connection.js');

  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: h,
    payload: { isolate_no: 'A1-01', last_activation_date: '2026-11-20' } })).json();

  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: h, payload: { kind: 'device', name: '冰箱A1' } })).json();
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: h,
    payload: { kind: 'box', parent_id: dev.id, name: 'A1盒', meta: { rows: 1, cols: 3 } } })).json();

  // 11-30 回管（已生效）：落第 1 孔，时钟推进到 11-30
  const back30 = await app.inject({ method: 'POST', url: '/api/work-records', headers: h,
    payload: { op_type: 'tube', op_date: '2026-11-30', isolate_ids: [iso.id], box_id: box.id, medium: 'water' } });
  assert.equal(back30.statusCode, 200);
  assert.equal(back30.json().tubesPlaced, 1);
  assert.equal(back30.json().historyOnlyCount, 0);

  // 补录 11-25 转管：早于最新已生效事件（11-30）→ 只留历史
  const back25 = await app.inject({ method: 'POST', url: '/api/work-records', headers: h,
    payload: { op_type: 'tube', op_date: '2026-11-25', isolate_ids: [iso.id], box_id: box.id, medium: 'dmso' } });
  assert.equal(back25.statusCode, 200);
  assert.equal(back25.json().historyOnlyCount, 1, '在保菌株早于基准的普通作业应判历史');
  assert.equal(back25.json().statusRestoreSkipped, 1);
  assert.equal(back25.json().tubesPlaced, 0);

  assert.ok(get("SELECT id FROM subculture_event WHERE isolate_id=? AND kind='tube' AND activation_date='2026-11-25' AND applied=0", [iso.id]),
    '11-25 补录必须记 applied=0 历史');
  const histTube = get("SELECT storage_node_id, status FROM tube WHERE isolate_id=? AND filled_date='2026-11-25'", [iso.id]);
  assert.equal(histTube.status, '移出', '历史补录的管标移出留痕');
  assert.equal(histTube.storage_node_id, null, '历史补录的管不占孔');
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [iso.id]).last_activation_date, '2026-11-30', '补录不得推时钟');
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [iso.id]).status, '在保');

  // 12-06 晚于基准 → 照常生效：落孔、推时钟
  const later = await app.inject({ method: 'POST', url: '/api/work-records', headers: h,
    payload: { op_type: 'tube', op_date: '2026-12-06', isolate_ids: [iso.id], box_id: box.id, medium: 'water' } });
  assert.equal(later.statusCode, 200);
  assert.equal(later.json().tubesPlaced, 1);
  assert.equal(later.json().historyOnlyCount, 0);
  const liveTube = get("SELECT storage_node_id, status FROM tube WHERE isolate_id=? AND filled_date='2026-12-06'", [iso.id]);
  assert.equal(liveTube.status, '在存');
  assert.ok(liveTube.storage_node_id, '正常转管必须占孔');
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [iso.id]).last_activation_date, '2026-12-06');
  await app.close();
});

test('A2：未成功事件不推时钟、不办结待办；成功事件才办结（拍板④）', async () => {
  const app = await makeTestApp((f) => registerCore(f, { withTodos: true }));
  const tok = await makeUserAndToken(app, { username: 'adm_a2', role: 'admin' });
  const h = H(tok);
  const { get } = await import('../src/db/connection.js');

  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: h,
    payload: { isolate_no: 'A2-01', last_activation_date: '2026-10-01' } })).json();
  await app.inject({ method: 'POST', url: '/api/work-records', headers: h,
    payload: { op_type: 'plate', op_date: '2026-10-01', isolate_ids: [iso.id] } });

  const windowsOf = async () => {
    const r = await app.inject({ method: 'GET', url: '/api/todos', headers: h });
    return (r.json().windows || []).filter((w) => w.isolate_id === iso.id);
  };

  // 转板 10-01：今天（2026-12-09）距 69 天 > 30 → 转板待办打开
  let wins = await windowsOf();
  assert.equal(wins.filter((w) => w.kind === 'plate').length, 1);

  // 10-15 补录「未成功」转管：晚于基准 → applied=1，但不推时钟、不办结待办
  const fail = await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/subcultures`, headers: h,
    payload: { kind: 'tube', return_date: '2026-10-15', result: '未成功' } });
  assert.equal(fail.statusCode, 200);
  assert.equal(fail.json().historyOnly, false);
  assert.equal(fail.json().autoRestored, false);
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [iso.id]).last_activation_date,
    '2026-10-01', '未成功不得推时钟');
  wins = await windowsOf();
  assert.equal(wins.filter((w) => w.kind === 'plate').length, 1, '未成功事件不得办结待办');

  // 11-20 成功转管：applied=1 → 推时钟、办结转板待办
  const ok = await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/subcultures`, headers: h,
    payload: { kind: 'tube', return_date: '2026-11-20', result: '成功' } });
  assert.equal(ok.statusCode, 200);
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [iso.id]).last_activation_date, '2026-11-20');
  wins = await windowsOf();
  assert.equal(wins.filter((w) => w.kind === 'plate').length, 0, '成功转管应办结转板待办');
  await app.close();
});

test('A2-提醒：未成功的转管事件不再抑制「转板后未检查」提醒', async () => {
  const app = await makeTestApp((f) => registerCore(f, { withTodos: true }));
  const tok = await makeUserAndToken(app, { username: 'adm_rem', role: 'admin' });
  const h = H(tok);
  const { all } = await import('../src/db/connection.js');

  const iso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: h,
    payload: { isolate_no: 'REM-01', last_activation_date: '2026-10-01' } })).json();
  await app.inject({ method: 'POST', url: '/api/work-records', headers: h,
    payload: { op_type: 'plate', op_date: '2026-10-01', isolate_ids: [iso.id] } });
  // 未成功转管（10-15）：旧逻辑会把它的日期当闭环基准，错误地吞掉提醒
  await app.inject({ method: 'POST', url: `/api/isolates/${iso.id}/subcultures`, headers: h,
    payload: { kind: 'tube', return_date: '2026-10-15', result: '未成功' } });

  const { postDueReminders } = await import('../src/services/reminders.js');
  postDueReminders();
  const msgs = all('SELECT title FROM sys_message WHERE ref_id=?', [iso.id]);
  assert.equal(msgs.length, 1, `应有且仅有一条提醒，实际：${JSON.stringify(msgs)}`);
  assert.match(msgs[0].title, /转板后超 \d+ 天未检查：REM-01/);
  // 24h 去重：重复调用不重复投递
  postDueReminders();
  assert.equal(all('SELECT id FROM sys_message WHERE ref_id=?', [iso.id]).length, 1);
  await app.close();
});

test('A4：满盒混合批次部分成功——历史项留痕（processedIds），需落槽项才未入库', async () => {
  const app = await makeTestApp(registerCore);
  const tok = await makeUserAndToken(app, { username: 'adm_a4', role: 'admin' });
  const h = H(tok);
  const { get, all } = await import('../src/db/connection.js');

  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: h, payload: { kind: 'device', name: '冰箱A4' } })).json();
  const boxB = (await app.inject({ method: 'POST', url: '/api/locations', headers: h,
    payload: { kind: 'box', parent_id: dev.id, name: 'B盒', meta: { rows: 1, cols: 2 } } })).json();
  const boxC = (await app.inject({ method: 'POST', url: '/api/locations', headers: h,
    payload: { kind: 'box', parent_id: dev.id, name: 'C盒', meta: { rows: 1, cols: 1 } } })).json();

  // A4-C：基准是 12-20（未来日期的时钟），12-08 的补录必判历史；A4-D：基准 12-08，正常生效
  const c = (await app.inject({ method: 'POST', url: '/api/isolates', headers: h,
    payload: { isolate_no: 'A4-C', last_activation_date: '2026-12-20' } })).json();
  const dIso = (await app.inject({ method: 'POST', url: '/api/isolates', headers: h,
    payload: { isolate_no: 'A4-D', last_activation_date: '2026-12-08' } })).json();

  // 盒 B（2 空孔）混合批次：C 历史留痕不占孔，D 正常落孔
  const mixed = await app.inject({ method: 'POST', url: '/api/work-records', headers: h,
    payload: { op_type: 'tube', op_date: '2026-12-08', isolate_ids: [c.id, dIso.id], box_id: boxB.id } });
  assert.equal(mixed.statusCode, 200);
  assert.equal(mixed.json().tubesPlaced, 1);
  assert.equal(mixed.json().historyOnlyCount, 1);
  assert.equal(mixed.json().statusRestoreSkipped, 1);
  assert.equal(mixed.json().unplaced.length, 0);
  assert.deepEqual(mixed.json().processedIds, [c.id, dIso.id]);
  const cTube = get("SELECT status, storage_node_id FROM tube WHERE isolate_id=? AND filled_date='2026-12-08'", [c.id]);
  assert.equal(cTube.status, '移出');
  assert.equal(cTube.storage_node_id, null);
  assert.equal(get("SELECT status FROM tube WHERE isolate_id=? AND filled_date='2026-12-08'", [dIso.id]).status, '在存');

  // 盒 C 填满
  const e = (await app.inject({ method: 'POST', url: '/api/isolates', headers: h,
    payload: { isolate_no: 'A4-E', last_activation_date: '2026-12-08' } })).json();
  const fill = await app.inject({ method: 'POST', url: '/api/work-records', headers: h,
    payload: { op_type: 'tube', op_date: '2026-12-08', isolate_ids: [e.id], box_id: boxC.id } });
  assert.equal(fill.statusCode, 200);

  // 满盒混合批次：F 未入库、C 照常留痕 → 409 带 processedIds
  const f = (await app.inject({ method: 'POST', url: '/api/isolates', headers: h,
    payload: { isolate_no: 'A4-F', last_activation_date: '2026-12-08' } })).json();
  const full = await app.inject({ method: 'POST', url: '/api/work-records', headers: h,
    payload: { op_type: 'tube', op_date: '2026-12-08', isolate_ids: [f.id, c.id], box_id: boxC.id } });
  assert.equal(full.statusCode, 409);
  const body = full.json();
  assert.deepEqual(body.unplaced.map((u) => u.id), [f.id], '需落槽的菌株才未入库');
  assert.deepEqual(body.processedIds, [c.id], '历史补录项已留痕并回传 processedIds');
  assert.equal(body.historyOnlyCount, 1);
  assert.ok(/已满/.test(body.error));
  assert.equal(get('SELECT COUNT(*) n FROM subculture_event WHERE isolate_id=?', [f.id]).n, 0, '未入库菌株不得写事件');
  assert.equal(get("SELECT COUNT(*) n FROM subculture_event WHERE isolate_id=? AND kind='tube' AND applied=0", [c.id]).n, 2,
    'C 的两次历史补录都留痕（mixed + full）');
  assert.equal(all("SELECT COUNT(*) n FROM tube t JOIN storage_node s ON s.id=t.storage_node_id WHERE s.parent_id=? AND t.status='在存'", [boxC.id])[0].n, 1,
    '满盒批次不得额外占孔');

  // 纯历史批次在满盒照常成功（200）
  const onlyHist = await app.inject({ method: 'POST', url: '/api/work-records', headers: h,
    payload: { op_type: 'tube', op_date: '2026-12-08', isolate_ids: [c.id], box_id: boxC.id } });
  assert.equal(onlyHist.statusCode, 200);
  assert.equal(onlyHist.json().historyOnlyCount, 1);
  assert.equal(onlyHist.json().tubesPlaced, 0);
  assert.equal(onlyHist.json().unplaced.length, 0);
  await app.close();
});
