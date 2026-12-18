// v1.30.8 第一批整改回归（H1–H5 台账一致性）
// H1 人工状态更正独立来源 + 停保/恢复守卫
// H2 「未成功」传代事件不得成为有效库存/时钟/闭环/停保基准
// H3 事件业务日期（仅 return_date / 仅 new_tube.filled_date）统一参与待办与提醒闭环
// H4 历史留痕管仅回填 storage_node_id 不得复活为真实存管
// H5 事件业务日期不可变快照；编辑关联冻存管日期不得追溯改变事件基准
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { makeTestApp, makeUserAndToken } from './helpers.js';

function H(tok) { return { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }; }
function isoOffset(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function ledgerSetup() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isolateRoutes = (await import('../src/routes/isolates.js')).default;
  const locationRoutes = (await import('../src/routes/locations.js')).default;
  const workRecordRoutes = (await import('../src/routes/work-records.js')).default;
  const todoRoutes = (await import('../src/routes/todos.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes);
    await f.register(isolateRoutes);
    await f.register(locationRoutes);
    await f.register(workRecordRoutes);
    await f.register(todoRoutes);
  });
  const tok = await makeUserAndToken(app);
  const headers = H(tok);
  const conn = await import('../src/db/connection.js');
  const { get, all, run } = conn;
  const createIsolate = async (body) => {
    const r = await app.inject({ method: 'POST', url: '/api/isolates', headers, payload: body });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().id;
  };
  const createBox = async (name, rows = 1, cols = 4) => {
    const dev = await app.inject({ method: 'POST', url: '/api/locations', headers, payload: { kind: 'device', name: `设备-${name}` } });
    assert.equal(dev.statusCode, 200, dev.body);
    const box = await app.inject({ method: 'POST', url: '/api/locations', headers, payload: { kind: 'box', parent_id: dev.json().id, name, meta: { rows, cols } } });
    assert.equal(box.statusCode, 200, box.body);
    const slots = all("SELECT id, name FROM storage_node WHERE parent_id=? AND kind='slot' ORDER BY name", [box.json().id]);
    return { boxId: box.json().id, slots };
  };
  return { app, headers, get, all, run, createIsolate, createBox };
}

test('H1：人工状态更正独立记录来源并保留审计；无活化日期菌株较早停保不得覆盖人工状态；新建例外保持生效', async () => {
  const { app, headers, get, all, run, createIsolate } = await ledgerSetup();
  const today = isoOffset(0);
  const early = isoOffset(-10);

  // 1) 单条 PATCH 人工更正：无活化日期菌株，建卡当天 status_date 与人工更正需区分来源
  const h1 = await createIsolate({ isolate_no: 'H1-MANUAL' });
  run("INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES ('h1-tube',? ,NULL,'water',?, '在存')", [h1, isoOffset(-3)]);
  let r = await app.inject({ method: 'PATCH', url: `/api/isolates/${h1}`, headers, payload: { status: '失活' } });
  assert.equal(r.statusCode, 200, r.body);
  let corr = all('SELECT * FROM isolate_status_correction WHERE isolate_id=?', [h1]);
  assert.equal(corr.length, 1, '人工改状态应在独立更正表留一条来源记录');
  assert.equal(corr[0].from_status, '在保');
  assert.equal(corr[0].to_status, '失活');
  assert.equal(corr[0].effective_date, today);
  assert.equal(corr[0].source, 'manual_patch');
  assert.ok(corr[0].created_by, '人工更正必须记录操作人');
  const patchAudit = get("SELECT * FROM audit_log WHERE table_name='isolate' AND record_id=? AND action='UPDATE' ORDER BY rowid DESC LIMIT 1", [h1]);
  assert.ok(patchAudit, '原有人工改状态审计必须保留');
  const afterAudit = JSON.parse(patchAudit.after_json);
  assert.equal(afterAudit.status, '失活');
  assert.equal(afterAudit.status_date, today);

  // 同日/更早补录停保：不得覆盖人工更正，也不得移出在存管
  r = await app.inject({
    method: 'POST', url: '/api/work-records', headers,
    payload: { op_type: 'discard', discard_status: '污染停保', op_date: early, isolate_ids: [h1] },
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().historyOnlyCount, 1, '早于人工更正日期的停保补录应判历史');
  assert.equal(r.json().discardSkipped, 1);
  assert.equal(r.json().tubesReleased, 0, '历史停保不得移出在存管');
  let iso = get('SELECT status, status_date FROM isolate WHERE id=?', [h1]);
  assert.equal(iso.status, '失活', '人工失活状态不得被更早补录污染');
  assert.equal(iso.status_date, today, '状态生效日期不得被更早补录覆盖');
  assert.equal(get('SELECT status FROM tube WHERE id=?', ['h1-tube']).status, '在存');

  // 同状态再次提交不新增更正记录、不重置状态日期
  r = await app.inject({ method: 'PATCH', url: `/api/isolates/${h1}`, headers, payload: { status: '失活' } });
  assert.equal(r.statusCode, 200);
  assert.equal(all('SELECT id FROM isolate_status_correction WHERE isolate_id=?', [h1]).length, 1, '同状态不得重复写人工更正');
  assert.equal(get('SELECT status_date FROM isolate WHERE id=?', [h1]).status_date, today);

  // 2) 批量人工更正同样独立记录来源
  const h1b = await createIsolate({ isolate_no: 'H1-BATCH' });
  r = await app.inject({ method: 'POST', url: '/api/isolates/batch', headers, payload: { ids: [h1b], patch: { status: '丢失' } } });
  assert.equal(r.statusCode, 200, r.body);
  corr = all('SELECT * FROM isolate_status_correction WHERE isolate_id=?', [h1b]);
  assert.equal(corr.length, 1);
  assert.equal(corr[0].source, 'manual_batch');
  assert.equal(corr[0].to_status, '丢失');
  r = await app.inject({
    method: 'POST', url: '/api/work-records', headers,
    payload: { op_type: 'discard', discard_status: '污染停保', op_date: early, isolate_ids: [h1b] },
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().historyOnlyCount, 1);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [h1b]).status, '丢失', '批量人工状态更正后较早停保不得覆盖');

  // 3) 对照：有 last_activation_date 的菌株按既有生效日期口径仍拦截较早停保
  const ctrl = await createIsolate({ isolate_no: 'H1-CTRL', last_activation_date: isoOffset(-2) });
  r = await app.inject({ method: 'PATCH', url: `/api/isolates/${ctrl}`, headers, payload: { status: '失活' } });
  assert.equal(r.statusCode, 200);
  r = await app.inject({
    method: 'POST', url: '/api/work-records', headers,
    payload: { op_type: 'discard', discard_status: '污染停保', op_date: isoOffset(-10), isolate_ids: [ctrl] },
  });
  assert.equal(r.json().historyOnlyCount, 1);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [ctrl]).status, '失活');

  // 4) 对照：新建且无活化日期、无人工更正的菌株，较早停保补录仍正常生效（P2-15 新建例外）
  const fresh = await createIsolate({ isolate_no: 'H1-FRESH' });
  r = await app.inject({
    method: 'POST', url: '/api/work-records', headers,
    payload: { op_type: 'discard', discard_status: '污染停保', op_date: early, isolate_ids: [fresh] },
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().historyOnlyCount, 0);
  assert.equal(r.json().discardSkipped, 0);
  iso = get('SELECT status, status_date FROM isolate WHERE id=?', [fresh]);
  assert.equal(iso.status, '污染停保');
  assert.equal(iso.status_date, early);

  // 5) 兼容存量：非法人工更正来源缺失时仍按原 status_date 守卫（不自动改存量）
  const legacy = await createIsolate({ isolate_no: 'H1-LEGACY' });
  run("UPDATE isolate SET status='丢失', status_date=? WHERE id=?", [isoOffset(-2), legacy]);
  r = await app.inject({ method: 'POST', url: '/api/work-records', headers,
    payload: { op_type: 'activate', op_date: early, isolate_ids: [legacy] } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().statusRestoreSkipped, 1, '存量 status_date 守卫口径必须保持');
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [legacy]).status, '丢失');
  await app.close();
});

test('H2：未成功传代事件不占孔/不落有效在存管/不推时钟/不关待办提醒/不挡后续停保，响应兼容 historyOnly=false', async () => {
  const { app, headers, get, createIsolate, createBox } = await ledgerSetup();
  const { boxId, slots } = await createBox('H2-BOX', 1, 2);
  const slot1 = slots[0].id;
  const actDate = isoOffset(-40);
  const failDate = isoOffset(-5);
  const discardDate = isoOffset(-10);

  const iso = await createIsolate({ isolate_no: 'H2-FAIL', last_activation_date: isoOffset(-45) });
  // 合法活化事件（业务日期 -40，晚于建卡时钟 -45）
  let r = await app.inject({
    method: 'POST', url: '/api/work-records', headers,
    payload: { op_type: 'activate', op_date: actDate, isolate_ids: [iso] },
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().historyOnlyCount, 0);
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [iso]).last_activation_date, actDate);

  // 未成功转管 + 新管：不得占孔、不得生效、不得成为库存
  r = await app.inject({
    method: 'POST', url: `/api/isolates/${iso}/subcultures`, headers,
    payload: { kind: 'tube', return_date: failDate, result: '未成功', new_tube: { storage_node_id: slot1, medium: 'water', filled_date: failDate } },
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().historyOnly, false, '响应兼容既有测试：未成功不算“历史补录”标记');
  assert.equal(r.json().autoRestored, false);
  const failEv = get('SELECT * FROM subculture_event WHERE id=?', [r.json().id]);
  assert.equal(failEv.result, '未成功');
  assert.equal(failEv.applied, 0, '未成功事件不得标记为已生效');
  assert.ok(failEv.business_date, '写入时固化事件业务日期快照');
  assert.equal(failEv.business_date, failDate);
  const failTube = get('SELECT status, storage_node_id FROM tube WHERE id=?', [r.json().tubeId]);
  assert.equal(failTube.status, '移出', '未成功事件的新管只能是历史留痕');
  assert.equal(failTube.storage_node_id, null, '未成功事件不得占用孔位');
  assert.equal(get("SELECT COUNT(*) c FROM tube WHERE storage_node_id=? AND status='在存'", [slot1]).c, 0);
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [iso]).last_activation_date, actDate, '未成功不得推进时钟');

  // 待办：未成功转管不得关闭活化后未转管窗口（/api/todos 与 /api/operator/todo 同口径）
  let todos = (await app.inject({ url: '/api/todos', headers })).json();
  assert.ok(todos.windows.some(w => w.isolate_id === iso && w.kind === 'activate'), '/api/todos 应保留活化未转管窗口');
  const opTodo = (await app.inject({ url: '/api/operator/todo', headers })).json();
  assert.ok((opTodo.pending_activate || []).some(w => w.isolate_id === iso), '/api/operator/todo 应保留同一窗口');

  // 提醒：未成功转管不得抑制「活化后超 N 天未转管」
  const { postDueReminders } = await import('../src/services/reminders.js');
  postDueReminders();
  const msgs = get("SELECT * FROM sys_message WHERE ref_table='isolate' AND ref_id=? AND title LIKE '活化后超%未转管%'", [iso]);
  assert.ok(msgs, '未成功转管不得抑制提醒');

  // 之后的合法停保（早于失败日期、晚于活化日期）：不得被未成功事件挡住
  r = await app.inject({
    method: 'POST', url: '/api/work-records', headers,
    payload: { op_type: 'discard', discard_status: '污染停保', op_date: discardDate, isolate_ids: [iso] },
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().historyOnlyCount, 0, '未成功事件不得成为停保守卫基准');
  assert.equal(r.json().discardSkipped, 0);
  const row = get('SELECT status, status_date FROM isolate WHERE id=?', [iso]);
  assert.equal(row.status, '污染停保');
  assert.equal(row.status_date, discardDate);

  // 对照：停保菌株补录未成功新管也不得恢复状态
  const stopped = await createIsolate({ isolate_no: 'H2-STOPPED' });
  await app.inject({ method: 'PATCH', url: `/api/isolates/${stopped}`, headers, payload: { status: '失活' } });
  r = await app.inject({
    method: 'POST', url: `/api/isolates/${stopped}/subcultures`, headers,
    payload: { kind: 'tube', activation_date: isoOffset(0), result: '未成功', new_tube: { storage_node_id: slot1, medium: 'water', filled_date: isoOffset(0) } },
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().autoRestored, false);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [stopped]).status, '失活');
  assert.equal(get('SELECT status FROM tube WHERE id=?', [r.json().tubeId]).status, '移出');
  assert.equal(get('SELECT storage_node_id FROM tube WHERE id=?', [r.json().tubeId]).storage_node_id, null);
  await app.close();
});

test('H3：仅 return_date / 仅 new_tube.filled_date 的成功转管正确闭环待办与提醒；巡检闭环只认 plate+成功事件', async () => {
  const { app, headers, get, run, createIsolate } = await ledgerSetup();
  const { postDueReminders } = await import('../src/services/reminders.js');
  const plateDate = isoOffset(-50);
  const later = isoOffset(-5);

  // A) 仅 return_date 的成功 tube：关闭 plate.check 待办并抑制提醒
  const a = await createIsolate({ isolate_no: 'H3-A', last_activation_date: isoOffset(-55) });
  let r = await app.inject({ method: 'POST', url: `/api/isolates/${a}/subcultures`, headers, payload: { kind: 'plate', activation_date: plateDate, result: '成功' } });
  assert.equal(r.statusCode, 200, r.body);
  r = await app.inject({ method: 'POST', url: `/api/isolates/${a}/subcultures`, headers, payload: { kind: 'tube', return_date: later, result: '成功' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().historyOnly, false, r.body);
  const evA = get('SELECT * FROM subculture_event WHERE id=?', [r.json().id]);
  assert.equal(evA.business_date, later);
  assert.equal(evA.business_date_source, 'return_date');

  // B) 仅 new_tube.filled_date 的成功 tube：同样关闭 plate.check 待办并抑制提醒
  const b = await createIsolate({ isolate_no: 'H3-B', last_activation_date: isoOffset(-55) });
  r = await app.inject({ method: 'POST', url: `/api/isolates/${b}/subcultures`, headers, payload: { kind: 'plate', activation_date: plateDate, result: '成功' } });
  assert.equal(r.statusCode, 200, r.body);
  r = await app.inject({ method: 'POST', url: `/api/isolates/${b}/subcultures`, headers, payload: { kind: 'tube', result: '成功', new_tube: { filled_date: later, medium: 'water' } } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().historyOnly, false, r.body);
  const evB = get('SELECT * FROM subculture_event WHERE id=?', [r.json().id]);
  assert.equal(evB.business_date, later, '仅新管装管日期事件也应固化业务日期快照');
  assert.equal(evB.business_date_source, 'new_tube.filled_date');

  // C) 对照：activation_date 正常闭环
  const c = await createIsolate({ isolate_no: 'H3-C', last_activation_date: isoOffset(-55) });
  await app.inject({ method: 'POST', url: `/api/isolates/${c}/subcultures`, headers, payload: { kind: 'plate', activation_date: plateDate, result: '成功' } });
  r = await app.inject({ method: 'POST', url: `/api/isolates/${c}/subcultures`, headers, payload: { kind: 'tube', activation_date: later, result: '成功' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(get('SELECT business_date FROM subculture_event WHERE id=?', [r.json().id]).business_date, later);

  // D) 非 plate 巡检不得关闭 plate.check 待办/提醒（服务端口径统一 category='plate'）
  const d = await createIsolate({ isolate_no: 'H3-D', last_activation_date: isoOffset(-55) });
  await app.inject({ method: 'POST', url: `/api/isolates/${d}/subcultures`, headers, payload: { kind: 'plate', activation_date: plateDate, result: '成功' } });
  run("INSERT INTO inspection (id,isolate_id,isolate_no,category,inspect_date,issue,status,operator) VALUES ('insp-d-tube',?, 'H3-D','tube',?,'other','resolved','tester')", [d, later]);
  // E) 历史未知：legacy 事件仅关联新管 filled_date、无快照无自身日期 → 按未知/待人工核对，不得用可变管日期闭环
  const e = await createIsolate({ isolate_no: 'H3-LEGACY', last_activation_date: isoOffset(-55) });
  await app.inject({ method: 'POST', url: `/api/isolates/${e}/subcultures`, headers, payload: { kind: 'plate', activation_date: plateDate, result: '成功' } });
  run("INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES ('tube-legacy',?,NULL,'water',?,'在存')", [e, later]);
  run("INSERT INTO subculture_event (id,isolate_id,operator,activation_date,return_date,result,new_tube_id,kind,applied) VALUES ('ev-legacy',?, 'tester', NULL, NULL, NULL, 'tube-legacy','tube',1)", [e]);

  const todos = (await app.inject({ url: '/api/todos', headers })).json();
  const plateIds = new Set((todos.windows || []).filter(w => w.kind === 'plate').map(w => w.isolate_id));
  assert.ok(!plateIds.has(a), '仅 return_date 成功转管应关闭 plate 待办');
  assert.ok(!plateIds.has(b), '仅 new_tube.filled_date 成功转管应关闭 plate 待办');
  assert.ok(!plateIds.has(c), 'activation_date 成功转管应关闭 plate 待办');
  assert.ok(plateIds.has(d), '非 plate 巡检不得关闭转板待办');
  assert.ok(plateIds.has(e), '无快照且无自身日期的 legacy 事件不得用可变管日期关闭待办');

  const opTodo = (await app.inject({ url: '/api/operator/todo', headers })).json();
  const opPlateIds = new Set((opTodo.pending_plate || []).map(w => w.isolate_id));
  assert.ok(!opPlateIds.has(a) && !opPlateIds.has(b) && !opPlateIds.has(c));
  assert.ok(opPlateIds.has(d) && opPlateIds.has(e), '/api/operator/todo 与 /api/todos 同口径');

  postDueReminders();
  const plateMsgs = get("SELECT COUNT(*) c FROM sys_message WHERE ref_table='isolate' AND ref_id IN (?,?,?) AND title LIKE '转板后超%未检查%'", [a, b, c]);
  assert.equal(plateMsgs.c, 0, '仅 return_date / 仅 filled_date / activation_date 成功转管都应抑制转板提醒');
  const msgD = get("SELECT * FROM sys_message WHERE ref_table='isolate' AND ref_id=? AND title LIKE '转板后超%未检查%'", [d]);
  assert.ok(msgD, '非 plate 巡检不得抑制转板提醒');
  const msgE = get("SELECT * FROM sys_message WHERE ref_table='isolate' AND ref_id=? AND title LIKE '转板后超%未检查%'", [e]);
  assert.ok(msgE, '无快照 legacy 仅新管事件不得用可变管日期抑制提醒');

  // 作证：legacy 详情保留原始冻结字段，前端按未知/待人工核对展示
  const detail = (await app.inject({ url: `/api/isolates/${e}`, headers })).json();
  const legEv = detail.events.find(x => x.id === 'ev-legacy');
  assert.ok(legEv);
  assert.equal(legEv.business_date, null);
  assert.equal(legEv.new_tube_id, 'tube-legacy');
  await app.close();
});

test('H4：历史留痕管回填 storage_node_id 后不复活；真实手工管仍闭环；审计保留', async () => {
  const { app, headers, get, all, run, createIsolate, createBox } = await ledgerSetup();
  const { postDueReminders } = await import('../src/services/reminders.js');
  const evDate = isoOffset(-45);
  const recentFill = isoOffset(-5);
  const validFill = isoOffset(-3);
  const { boxId, slots } = await createBox('H4-BOX', 1, 3);

  // A) 历史留痕管（applied=0、移出、无孔位）→ 管理员 PATCH 回填孔位
  const a = await createIsolate({ isolate_no: 'H4-A', last_activation_date: evDate });
  run("INSERT INTO subculture_event (id,isolate_id,operator,activation_date,result,kind,applied) VALUES ('ev-h4-a',?, 'tester', ?, NULL, 'activate', 1)", [a, evDate]);
  run("INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES ('tube-h4-a',?,NULL,'water',?,'移出')", [a, recentFill]);
  run("INSERT INTO subculture_event (id,isolate_id,operator,activation_date,result,new_tube_id,kind,applied) VALUES ('ev-h4-a-hist',?, 'tester', ?, NULL, 'tube-h4-a', 'tube', 0)", [a, recentFill]);
  let r = await app.inject({ method: 'PATCH', url: '/api/tubes/tube-h4-a', headers, payload: { storage_node_id: slots[0].id } });
  assert.equal(r.statusCode, 200, r.body);
  const tA = get('SELECT status, storage_node_id FROM tube WHERE id=?', ['tube-h4-a']);
  assert.equal(tA.storage_node_id, slots[0].id);
  assert.equal(tA.status, '移出');
  const audit = get("SELECT * FROM audit_log WHERE table_name='tube' AND record_id='tube-h4-a' AND action='UPDATE' ORDER BY rowid DESC LIMIT 1");
  assert.ok(audit, '回填孔位必须保留审计');
  assert.equal(JSON.parse(audit.before_json).storage_node_id, null);
  assert.equal(JSON.parse(audit.after_json).storage_node_id, slots[0].id);

  // B) 真实手工管（无关联事件、耗完）正常闭环
  const b = await createIsolate({ isolate_no: 'H4-B', last_activation_date: evDate });
  run("INSERT INTO subculture_event (id,isolate_id,operator,activation_date,result,kind,applied) VALUES ('ev-h4-b',?, 'tester', ?, NULL, 'activate', 1)", [b, evDate]);
  run("INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES ('tube-h4-b',?,?,'water',?,'耗完')", [b, slots[1].id, validFill]);

  // C) 失败事件关联的异常在存管（旧数据 result=未成功 且 applied=1）同样不得被当成真实存管
  const c = await createIsolate({ isolate_no: 'H4-C', last_activation_date: evDate });
  run("INSERT INTO subculture_event (id,isolate_id,operator,activation_date,result,kind,applied) VALUES ('ev-h4-c',?, 'tester', ?, NULL, 'activate', 1)", [c, evDate]);
  run("INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES ('tube-h4-c',?,?,'water',?,'在存')", [c, slots[2].id, recentFill]);
  run("INSERT INTO subculture_event (id,isolate_id,operator,activation_date,result,new_tube_id,kind,applied) VALUES ('ev-h4-c-fail',?, 'tester', ?, '未成功', 'tube-h4-c', 'tube', 1)", [c, recentFill]);

  const { collectTodos } = await import('../src/services/todos.js');
  const { windows } = collectTodos();
  const actIds = new Set(windows.filter(w => w.kind === 'activate').map(w => w.isolate_id));
  assert.ok(actIds.has(a), '回填孔位的历史留痕管不得关闭待办');
  assert.ok(!actIds.has(b), '真实手工管应关闭待办');
  assert.ok(actIds.has(c), '失败事件关联的异常在存管不得关闭待办');

  postDueReminders();
  assert.ok(get("SELECT id FROM sys_message WHERE ref_table='isolate' AND ref_id=? AND title LIKE '活化后超%未转管%'", [a]), '历史留痕管不得抑制提醒');
  assert.ok(!get("SELECT id FROM sys_message WHERE ref_table='isolate' AND ref_id=? AND title LIKE '活化后超%未转管%'", [b]), '真实手工管应闭环提醒');
  assert.ok(get("SELECT id FROM sys_message WHERE ref_table='isolate' AND ref_id=? AND title LIKE '活化后超%未转管%'", [c]), '失败事件异常管不得抑制提醒');

  // 操作员合法 put-back 回归由 location-putback.test.js 全量覆盖；此处仅确认未误改盒移动语义
  assert.equal(all("SELECT id FROM storage_node WHERE parent_id=?", [boxId]).length, 3);
  await app.close();
});

test('H5：事件业务日期写入即固化；编辑关联管装管日期不追溯改变基准；legacy 无快照按未知', async () => {
  const { app, headers, get, run, createIsolate } = await ledgerSetup();
  const snapDate = isoOffset(-12);
  const olderFill = isoOffset(-25);
  const discardDate = isoOffset(-20);

  // eventBusinessDate 读取口径：快照优先；legacy 回退自身 activation/return；绝不回退可变的 tube.filled_date
  const { eventBusinessDate } = await import('../src/services/isolate.js');
  assert.equal(eventBusinessDate({ filled_date: '2026-12-05' }), null, '只有 filled_date 的裸行不构成事件业务日期');
  assert.equal(eventBusinessDate({ business_date: snapDate, activation_date: olderFill }), snapDate);
  assert.equal(eventBusinessDate({ activation_date: '2026/11/20' }), '2026-11-20');
  assert.equal(eventBusinessDate({ return_date: '2026/12/05' }), '2026-12-05');

  const iso = await createIsolate({ isolate_no: 'H5-SNAP', last_activation_date: snapDate });
  run('UPDATE isolate SET status_date=NULL WHERE id=?', [iso]);
  let r = await app.inject({
    method: 'POST', url: `/api/isolates/${iso}/subcultures`, headers,
    payload: { kind: 'tube', result: '成功', new_tube: { filled_date: snapDate, medium: 'water' } },
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().historyOnly, false, r.body);
  const eid = r.json().id;
  const tid = r.json().tubeId;
  let ev = get('SELECT * FROM subculture_event WHERE id=?', [eid]);
  assert.equal(ev.business_date, snapDate);
  assert.equal(ev.business_date_source, 'new_tube.filled_date');

  // 首次停保补录（早于快照日期）→ 历史跳过
  r = await app.inject({ method: 'POST', url: '/api/work-records', headers,
    payload: { op_type: 'discard', discard_status: '污染停保', op_date: discardDate, isolate_ids: [iso] } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().historyOnlyCount, 1, '停保补录早于事件快照日期应跳过');
  assert.equal(r.json().discardSkipped, 1);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [iso]).status, '在保');

  // 编辑关联新管的 filled_date 到更早：事件业务日期快照不得变化
  r = await app.inject({ method: 'PATCH', url: `/api/tubes/${tid}`, headers, payload: { filled_date: olderFill } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(get('SELECT filled_date FROM tube WHERE id=?', [tid]).filled_date, olderFill);
  ev = get('SELECT * FROM subculture_event WHERE id=?', [eid]);
  assert.equal(ev.business_date, snapDate, '事件业务日期快照不随关联管编辑改变');
  assert.equal(ev.business_date_source, 'new_tube.filled_date');

  // 再次停保补录：仍以快照日期为基准，必须继续跳过（修复前会被可变 filled_date 拉早成生效）
  r = await app.inject({ method: 'POST', url: '/api/work-records', headers,
    payload: { op_type: 'discard', discard_status: '污染停保', op_date: discardDate, isolate_ids: [iso] } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().historyOnlyCount, 1, '编辑关联管日期后仍应按原快照拦截');
  assert.equal(r.json().discardSkipped, 1);
  const row = get('SELECT status, status_date FROM isolate WHERE id=?', [iso]);
  assert.equal(row.status, '在保');
  assert.equal(row.status_date, null);

  // 详情接口回传快照字段（存量缺快照为 null）
  const detail = (await app.inject({ url: `/api/isolates/${iso}`, headers })).json();
  const evDetail = detail.events.find(x => x.id === eid);
  assert.equal(evDetail.business_date, snapDate);
  assert.equal(evDetail.business_date_source, 'new_tube.filled_date');
  await app.close();
});

test('H5-差异清单：存量异常只读输出（无快照/失败仍生效/留痕管回填孔位/状态更正缺来源），不改库', async () => {
  const { app, run, createIsolate, createBox } = await ledgerSetup();
  const { get, all } = await import('../src/db/connection.js');
  const { slots } = await createBox('DIFF-BOX', 1, 2);

  const legacy = await createIsolate({ isolate_no: 'DIFF-LEGACY' });
  run("INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES ('diff-tube-leg',?,NULL,'water','2026-12-05','在存')", [legacy]);
  run("INSERT INTO subculture_event (id,isolate_id,operator,activation_date,return_date,result,new_tube_id,kind,applied) VALUES ('diff-ev-unknown',?, 'tester', NULL, NULL, NULL, 'diff-tube-leg','tube',1)", [legacy]);
  run("INSERT INTO subculture_event (id,isolate_id,operator,activation_date,result,kind,applied) VALUES ('diff-ev-failed',?, 'tester', '2026-12-05', '未成功', 'tube', 1)", [legacy]);
  run("INSERT INTO tube (id,isolate_id,storage_node_id,medium,filled_date,status) VALUES ('diff-tube-hist',?,NULL,'water','2026-12-04','移出')", [legacy]);
  run("INSERT INTO subculture_event (id,isolate_id,operator,activation_date,result,new_tube_id,kind,applied) VALUES ('diff-ev-hist',?, 'tester', '2026-12-04', NULL, 'diff-tube-hist','tube',0)", [legacy]);
  run('UPDATE tube SET storage_node_id=? WHERE id=?', [slots[0].id, 'diff-tube-hist']);
  // 无人工更正来源但已有状态生效日期的存量行（只列清单，不自动补写）
  run("UPDATE isolate SET status='失活', status_date='2026-12-01' WHERE id=?", [legacy]);

  const before = JSON.stringify({
    isolates: all('SELECT * FROM isolate ORDER BY id'),
    tubes: all('SELECT * FROM tube ORDER BY id'),
    events: all('SELECT * FROM subculture_event ORDER BY id'),
    corr: all('SELECT * FROM isolate_status_correction ORDER BY id'),
  });

  const { DatabaseSync } = await import('node:sqlite');
  const ro = new DatabaseSync(process.env.PLB_DB_PATH, { readOnly: true });
  const { collectLedgerDiff } = await import('../src/services/ledger-diff.js');
  const diff = collectLedgerDiff(ro);
  ro.close();

  assert.ok(diff.eventsMissingSnapshot.some(e => e.id === 'diff-ev-unknown'), '应列出缺失业务日期快照的事件');
  assert.ok(diff.eventsUnknownBusinessDate.some(e => e.id === 'diff-ev-unknown'), '仅新管且无快照的事件应单列为未知/待人工核对');
  assert.ok(diff.failedEventsMarkedApplied.some(e => e.id === 'diff-ev-failed'), '应列出现存 result=未成功 但 applied=1 的异常事件');
  assert.ok(diff.historyTubesWithSlot.some(t => t.id === 'diff-tube-hist'), '应列出历史留痕管却带孔位的异常');
  assert.ok(diff.statusDatesWithoutCorrection.some(i => i.id === legacy), '应列有状态日期但无人工更正来源的存量行');

  // 脚本只读输出 JSON，退出 0
  const scriptPath = fileURLToPath(new URL('../scripts/ledger-diff.mjs', import.meta.url));
  const out = execFileSync(process.execPath, [scriptPath], {
    env: { ...process.env, PLB_DB_PATH: process.env.PLB_DB_PATH },
    encoding: 'utf8',
  });
  const parsed = JSON.parse(out);
  assert.ok(parsed.eventsUnknownBusinessDate.some(e => e.id === 'diff-ev-unknown'));
  assert.ok(parsed.historyTubesWithSlot.some(t => t.id === 'diff-tube-hist'));

  const after = JSON.stringify({
    isolates: all('SELECT * FROM isolate ORDER BY id'),
    tubes: all('SELECT * FROM tube ORDER BY id'),
    events: all('SELECT * FROM subculture_event ORDER BY id'),
    corr: all('SELECT * FROM isolate_status_correction ORDER BY id'),
  });
  assert.equal(after, before, '差异清单必须严格只读，不得修改任何存量数据');
  await app.close();
});
