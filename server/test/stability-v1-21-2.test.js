import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('SQLite tx()：支持嵌套 SAVEPOINT 回滚且不影响外层事务', async () => {
  await makeTestApp();
  const { tx, run, get } = await import('../src/db/connection.js');
  tx(() => {
    run("INSERT INTO isolate (id, isolate_no) VALUES ('tx-outer', 'TX-OUTER')");
    assert.throws(() => {
      tx(() => {
        run("INSERT INTO isolate (id, isolate_no) VALUES ('tx-inner', 'TX-INNER')");
        throw new Error('inner fail');
      });
    }, /inner fail/);
  });
  assert.ok(get("SELECT id FROM isolate WHERE id='tx-outer'"), '外层事务应正常提交');
  assert.equal(get("SELECT id FROM isolate WHERE id='tx-inner'"), undefined, '内层 SAVEPOINT 应已回滚');
});

test('P1-04 冻存转管：非法盒拦截、允许部分放入（未入库项不动状态与日期）、满盒 409 拒单', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const wrRoutes = (await import('../src/routes/work-records.js')).default;

  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes);
    await f.register(isoRoutes);
    await f.register(locRoutes);
    await f.register(wrRoutes);
  });
  const tok = await makeUserAndToken(app, { username: 'adm_box', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { get } = await import('../src/db/connection.js');

  const dev = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: '冰箱S1' } })).json();
  const box = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'box', parent_id: dev.id, name: '单孔盒', meta: { rows: 1, cols: 1 } } })).json();
  const i1 = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'ST-01', last_activation_date: '2024-01-01' } })).json();
  const i2 = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'ST-02', status: '丢失', last_activation_date: '2024-01-01' } })).json();

  // 不存在的盒 / 非盒节点（设备）→ 400
  assert.equal((await app.inject({ method: 'POST', url: '/api/work-records', headers: H, payload: { op_type: 'tube', op_date: '2026-06-01', isolate_ids: [i1.id], box_id: 'no-such-box' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/work-records', headers: H, payload: { op_type: 'tube', op_date: '2026-06-01', isolate_ids: [i1.id], box_id: dev.id } })).statusCode, 400);

  // 1 孔盒提交 2 株：允许部分放入（i1 成功入盒推进日期，i2 不写事件、不改日期、不把「丢失」误改为「在保」）
  const partial = await app.inject({
    method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'tube', op_date: '2026-06-01', isolate_ids: [i1.id, i2.id], box_id: box.id, medium: 'water' },
  });
  assert.equal(partial.statusCode, 200);
  const pb = partial.json();
  assert.equal(pb.count, 1);
  assert.equal(pb.tubesPlaced, 1);
  assert.equal(pb.placed.length, 1);
  assert.equal(pb.unplaced.length, 1);
  assert.equal(pb.unplaced[0].id, i2.id);

  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [i1.id]).last_activation_date, '2026-06-01');
  const i2Row = get('SELECT status, last_activation_date FROM isolate WHERE id=?', [i2.id]);
  assert.equal(i2Row.status, '丢失', '未入盒的丢失菌株绝不能被误恢复为在保');
  assert.equal(i2Row.last_activation_date, '2024-01-01', '未入盒菌株绝不能推进活化日期');
  assert.equal(get('SELECT COUNT(*) c FROM subculture_event WHERE isolate_id=?', [i2.id]).c, 0);

  // 盒已满（0 空孔）再提交 i2 → 409 拒单且零写入
  const full = await app.inject({
    method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'tube', op_date: '2026-06-02', isolate_ids: [i2.id], box_id: box.id },
  });
  assert.equal(full.statusCode, 409);
  assert.equal(full.json().tubesPlaced, 0);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [i2.id]).status, '丢失');
  assert.equal(get('SELECT COUNT(*) c FROM subculture_event WHERE isolate_id=?', [i2.id]).c, 0);
  await app.close();
});

test('P1-04 历史补录不覆盖已确定的当前状态：早于/同日停保日只留历史，晚于停保日的合法恢复仍生效（含装管/传代入口）', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const wrRoutes = (await import('../src/routes/work-records.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(isoRoutes); await f.register(wrRoutes);
  });
  const tok = await makeUserAndToken(app, { username: 'adm_bf', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { get, all } = await import('../src/db/connection.js');

  async function newIso(no) {
    return (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: no, last_activation_date: '2026-11-01' } })).json();
  }
  async function discard(id, date, status = '丢失') {
    const r = await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
      payload: { op_type: 'discard', op_date: date, isolate_ids: [id], discard_status: status } });
    assert.equal(r.statusCode, 200);
  }

  // 1) 12-01 丢失，再补录 11-20 活化：两条历史都在，当前状态不变，且明确回报跳过数
  const a = await newIso('BF-01');
  await discard(a.id, '2026-12-01');
  const back = await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'activate', op_date: '2026-11-20', isolate_ids: [a.id] } });
  assert.equal(back.statusCode, 200);
  assert.equal(back.json().statusRestored, 0);
  assert.equal(back.json().statusRestoreSkipped, 1);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [a.id]).status, '丢失', '旧日期补录绝不能把丢失改成在保');
  const evRows = all('SELECT kind, activation_date FROM subculture_event WHERE isolate_id=? ORDER BY activation_date, created_at', [a.id]);
  assert.deepEqual(evRows.map(r => `${r.kind}@${r.activation_date}`), ['activate@2026-11-20', 'discard@2026-12-01'], '补录与停保两条历史都必须保留');

  // 晚于停保日的合法恢复仍然生效
  const legit = await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'activate', op_date: '2026-12-05', isolate_ids: [a.id] } });
  assert.equal(legit.json().statusRestored, 1);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [a.id]).status, '在保');
  assert.equal(get('SELECT COUNT(*) c FROM subculture_event WHERE isolate_id=?', [a.id]).c, 3);

  // 2) 同日先后无法判定：12-01 停保后同日补录 → 保守不恢复；次日恢复生效
  const b = await newIso('BF-02');
  await discard(b.id, '2026-12-01');
  const sameDay = await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'plate', op_date: '2026-12-01', isolate_ids: [b.id] } });
  assert.equal(sameDay.json().statusRestoreSkipped, 1);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [b.id]).status, '丢失');
  const nextDay = await app.inject({ method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'plate', op_date: '2026-12-02', isolate_ids: [b.id] } });
  assert.equal(nextDay.json().statusRestored, 1);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [b.id]).status, '在保');

  // 3) 单株装管入口：补录早于停保日的装管只落管、不恢复；晚于停保日恢复
  const c = await newIso('BF-03');
  await discard(c.id, '2026-12-01');
  const tOld = await app.inject({ method: 'POST', url: `/api/isolates/${c.id}/tubes`, headers: H, payload: { medium: 'water', filled_date: '2026-11-20' } });
  assert.equal(tOld.json().autoRestored, false);
  assert.equal(tOld.json().restoreSkipped, true);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [c.id]).status, '丢失');
  assert.equal(get('SELECT COUNT(*) c FROM tube WHERE isolate_id=?', [c.id]).c, 1, '管记录仍应保留');
  const tNew = await app.inject({ method: 'POST', url: `/api/isolates/${c.id}/tubes`, headers: H, payload: { medium: 'water', filled_date: '2026-12-02' } });
  assert.equal(tNew.json().autoRestored, true);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [c.id]).status, '在保');

  // 4) 传代入口：同样的补录守卫
  const d = await newIso('BF-04');
  await discard(d.id, '2026-12-01');
  const sOld = await app.inject({ method: 'POST', url: `/api/isolates/${d.id}/subcultures`, headers: H,
    payload: { activation_date: '2026-11-20', kind: 'plate', result: '成功' } });
  assert.equal(sOld.json().autoRestored, false);
  assert.equal(sOld.json().restoreSkipped, true);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [d.id]).status, '丢失');
  const sNew = await app.inject({ method: 'POST', url: `/api/isolates/${d.id}/subcultures`, headers: H,
    payload: { activation_date: '2026-12-03', kind: 'plate', result: '成功' } });
  assert.equal(sNew.json().autoRestored, true);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [d.id]).status, '在保');
  await app.close();
});

test('P1-04 镜像（拍板 2A）：补录停保不覆盖之后已有的作业——只留历史、不改状态、不移出在存管；同日停保生效', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const wrRoutes = (await import('../src/routes/work-records.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(isoRoutes); await f.register(wrRoutes);
  });
  const tok = await makeUserAndToken(app, { username: 'adm_bfm', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { get, all } = await import('../src/db/connection.js');

  async function newIso(no) {
    return (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: no, last_activation_date: '2026-11-01' } })).json();
  }
  async function work(payload) {
    const r = await app.inject({ method: 'POST', url: '/api/work-records', headers: H, payload });
    assert.equal(r.statusCode, 200);
    return r.json();
  }

  // 1) 12-05 合法活化（在保）→ 补录 11-20 停保：只留历史，不改状态，也不移出现有在存管
  const e = await newIso('BF-11');
  await work({ op_type: 'activate', op_date: '2026-12-05', isolate_ids: [e.id] });
  const tube = await app.inject({ method: 'POST', url: `/api/isolates/${e.id}/tubes`, headers: H, payload: { medium: 'water', filled_date: '2026-12-05' } });
  assert.equal(tube.statusCode, 200);
  const backDiscard = await work({ op_type: 'discard', op_date: '2026-11-20', isolate_ids: [e.id], discard_status: '丢失' });
  assert.equal(backDiscard.discardSkipped, 1);
  assert.equal(backDiscard.tubesReleased, 0);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [e.id]).status, '在保', '补录停保不得把之后已恢复的菌株打回丢失');
  assert.equal(get("SELECT COUNT(*) c FROM tube WHERE isolate_id=? AND status='在存'", [e.id]).c, 1, '在存管不得被旧账移出');
  const ev = all('SELECT kind, activation_date FROM subculture_event WHERE isolate_id=? ORDER BY activation_date', [e.id]);
  assert.deepEqual(ev.map(r => `${r.kind}@${r.activation_date}`), ['discard@2026-11-20', 'activate@2026-12-05'], '补录停保历史必须保留');

  // 2) 同一天：12-05 活化后同日停保 → 停保生效（同日取停保，与恢复守卫同向）
  const f = await newIso('BF-12');
  await work({ op_type: 'activate', op_date: '2026-12-05', isolate_ids: [f.id] });
  const sameDayDiscard = await work({ op_type: 'discard', op_date: '2026-12-05', isolate_ids: [f.id], discard_status: '污染停保' });
  assert.equal(sameDayDiscard.discardSkipped, 0);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [f.id]).status, '污染停保');

  // 3) 后来的停保正常生效；再补录更早的停保不覆盖最近一次停保的状态
  const g = await newIso('BF-13');
  await work({ op_type: 'discard', op_date: '2026-12-10', isolate_ids: [g.id], discard_status: '丢失' });
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [g.id]).status, '丢失');
  const olderDiscard = await work({ op_type: 'discard', op_date: '2026-12-01', isolate_ids: [g.id], discard_status: '污染停保' });
  assert.equal(olderDiscard.discardSkipped, 1);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [g.id]).status, '丢失', '更早的停保不得覆盖最近一次停保的状态');
  assert.equal(all('SELECT id FROM subculture_event WHERE isolate_id=?', [g.id]).length, 2, '两条停保历史都必须保留');

  await app.close();
});

test('P1-05 巡检批次：建批冻结名单 + 批内异常对齐批次日期 + checked === abnormal + normal 且范围外单独计数', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const inspRoutes = (await import('../src/routes/inspections.js')).default;
  const batchRoutes = (await import('../src/routes/inspection-batches.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(isoRoutes); await f.register(inspRoutes); await f.register(batchRoutes);
  });
  const tok = await makeUserAndToken(app, { username: 'adm_ib', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { get } = await import('../src/db/connection.js');

  const a = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'IB-A' } })).json();
  const b = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'IB-B' } })).json();
  const c = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'IB-C' } })).json();
  const d = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'IB-D' } })).json();
  await app.inject({ method: 'POST', url: `/api/isolates/${a.id}/tubes`, headers: H, payload: { medium: 'water', filled_date: '2026-01-01' } });
  await app.inject({ method: 'POST', url: `/api/isolates/${b.id}/tubes`, headers: H, payload: { medium: 'water', filled_date: '2026-01-01' } });

  // 建批指定历史日期 2026-05-01，此时在库仅有 {A, B}
  const bt = (await app.inject({
    method: 'POST', url: '/api/inspection-batches', headers: H,
    payload: { scope_type: 'all', inspect_date: '2026-05-01', category: 'tube' },
  })).json();
  assert.equal(bt.scoped_count, 2);

  // 批内中途给 D 新增在存管（不应混入已冻结的批次范围）
  await app.inject({ method: 'POST', url: `/api/isolates/${d.id}/tubes`, headers: H, payload: { medium: 'water', filled_date: '2026-05-02' } });

  // 批内上报 A（范围内）与 C（范围外）异常
  const rA = await app.inject({ method: 'POST', url: '/api/inspections', headers: H, payload: { isolate_code: 'IB-A', category: 'tube', issue: 'contaminated', batch_id: bt.id } });
  const rC = await app.inject({ method: 'POST', url: '/api/inspections/batch', headers: H, payload: { items: ['IB-C'], category: 'tube', issue: 'abnormal', batch_id: bt.id } });
  assert.equal(rA.statusCode, 200);
  assert.equal(rC.statusCode, 200);

  // 批内异常日期必须与批次日期一致
  assert.equal(get('SELECT inspect_date FROM inspection WHERE id=?', [rA.json().id]).inspect_date, '2026-05-01');
  assert.equal(get('SELECT inspect_date FROM inspection WHERE batch_id=? AND isolate_no=?', [bt.id, 'IB-C']).inspect_date, '2026-05-01');

  const sub = (await app.inject({ method: 'POST', url: `/api/inspection-batches/${bt.id}/submit`, headers: { authorization: `Bearer ${tok}` } })).json();
  assert.equal(sub.checked, 2);
  assert.equal(sub.abnormal, 1);
  assert.equal(sub.normal, 1);
  assert.equal(sub.out_of_scope_abnormal, 1);
  assert.equal(sub.checked, sub.abnormal + sub.normal);
  assert.equal(get('SELECT COUNT(*) c FROM inspection WHERE isolate_id=?', [d.id]).c, 0, '建批后新增的 D 不应被误补正常');
  await app.close();
});

test('P1-06/P1-07/P2-01：FTA 同卡同孔 409 冲突拦截、样品↔菌株改绑对称清理、sample_no 反查与体检真实总数', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const dbadminRoutes = (await import('../src/routes/dbadmin.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(ftaRoutes); await f.register(isoRoutes); await f.register(dbadminRoutes);
  });
  const tok = await makeUserAndToken(app, { username: 'adm_fta', role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { run, get } = await import('../src/db/connection.js');

  run("INSERT INTO fta_card (id, card_no) VALUES ('card-u1', 'CN-2026-01')");
  const s1 = (await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'CN-2026-01-1', card_id: 'card-u1', well_no: 1 } })).json();
  const s2 = (await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'CN-2026-01-2', card_id: 'card-u1', well_no: 2 } })).json();

  // 同卡同孔创建 → 409；把 s2 改到 1 号孔 → 409
  const dupCreate = await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'CN-2026-01-3', card_id: 'card-u1', well_no: 1 } });
  assert.equal(dupCreate.statusCode, 409);
  const dupMove = await app.inject({ method: 'PATCH', url: `/api/fta/samples/${s2.id}`, headers: H, payload: { well_no: 1 } });
  assert.equal(dupMove.statusCode, 409);

  // 新建菌株支持直接填 sample_no，并对称改绑不留单向残留
  const isoA = await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'LNK-A', source_sample_id: 'CN-2026-01-1' } });
  assert.equal(isoA.statusCode, 200);
  const isoB = (await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'LNK-B' } })).json();
  // 把样品 s1 改绑到 isoB → isoA 的 source_sample_id 必须清空
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/fta/samples/${s1.id}`, headers: H, payload: { isolate_id: isoB.id } })).statusCode, 200);
  assert.equal(get('SELECT source_sample_id FROM isolate WHERE id=?', [isoA.json().id]).source_sample_id, null);
  assert.equal(get('SELECT source_sample_id FROM isolate WHERE id=?', [isoB.id]).source_sample_id, s1.id);

  // P2-01 数据体检：写入 55 株无管在保菌，验证 count=55 且 items.length=50
  for (let k = 1; k <= 55; k++) {
    run('INSERT INTO isolate (id, isolate_no, status) VALUES (?,?,?)', [`no-tube-${k}`, `NT-${String(k).padStart(3, '0')}`, '在保']);
  }
  const audit = (await app.inject({ url: '/api/dbadmin/data-audit', headers: { authorization: `Bearer ${tok}` } })).json();
  const ntCheck = audit.checks.find(c => c.key === 'active_without_tubes');
  assert.ok(ntCheck.count >= 57, `真实总数应 >= 57，实得 ${ntCheck.count}`);
  assert.equal(ntCheck.items.length, 50, '样例条数仍应截断为 50');
  assert.equal(audit.checks.find(c => c.key === 'broken_sample_isolate_links').count, 0);
  await app.close();
});

test('P1-03 备份附件镜像 + 异地失败进健康探针 & P2-02 局域网 IP 变更自动续签 TLS 证书', async () => {
  const { createVerifiedBackup, readBackupStatus } = await import('../src/services/backup.js');
  const { ensureCerts } = await import('../src/services/tls.js');
  const { clearSettingsCache } = await import('../src/db/settings.js');
  const { run } = await import('../src/db/connection.js');
  const healthRoutes = (await import('../src/routes/health.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(healthRoutes); });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-stab-'));
  const oldDataDir = process.env.PLB_DATA_DIR;
  const oldLanIp = process.env.PLB_LAN_IP;
  try {
    const bdir = path.join(tmpRoot, 'backups');
    const udir = path.join(tmpRoot, 'uploads');
    const secOk = path.join(tmpRoot, 'mirror-ok');
    fs.mkdirSync(path.join(udir, 'files'), { recursive: true });
    fs.writeFileSync(path.join(udir, 'files', 'sample-report.txt'), 'hello-cccap');

    const okRes = createVerifiedBackup(bdir, { secondaryDir: secOk, uploadsDir: udir });
    assert.equal(okRes.mirrored, true);
    assert.equal(okRes.uploadsSynced, 1);
    assert.equal(fs.readFileSync(path.join(secOk, 'uploads', 'files', 'sample-report.txt'), 'utf8'), 'hello-cccap');

    // 模拟异地目录失效 → status 记录失败，且 /api/health 暴露 mirror_ok=false
    const badTarget = path.join(tmpRoot, 'not-a-dir');
    fs.writeFileSync(badTarget, 'blocker');
    const badMirror = path.join(badTarget, 'sub');
    process.env.PLB_DATA_DIR = tmpRoot;
    run('INSERT OR REPLACE INTO app_setting (key, value) VALUES (?, ?)', ['backup.secondary_dir', badMirror]);
    clearSettingsCache();
    const badRes = createVerifiedBackup(bdir, { secondaryDir: badMirror, uploadsDir: udir });
    assert.equal(badRes.mirrored, false);
    assert.ok(badRes.mirrorError);
    assert.equal(readBackupStatus(bdir).mirrored, false);

    const h = (await app.inject({ url: '/api/health' })).json();
    assert.equal(h.mirror_configured, true);
    assert.equal(h.mirror_ok, false);
    assert.ok(h.mirror_error);

    // P2-02 TLS 证书：IP 不变复用，IP 变了自动重签含新 IP 的 SAN
    const certDir = path.join(tmpRoot, 'certs');
    process.env.PLB_LAN_IP = '192.168.10.20';
    const c1 = await ensureCerts({ certDir });
    const x1 = new crypto.X509Certificate(c1.cert);
    assert.ok(x1.subjectAltName.includes('IP Address:192.168.10.20'));
    const c2 = await ensureCerts({ certDir });
    assert.equal(Buffer.from(c1.cert).toString('utf8'), Buffer.from(c2.cert).toString('utf8'), '同 IP 应复用现有证书');

    process.env.PLB_LAN_IP = '192.168.10.88';
    const c3 = await ensureCerts({ certDir });
    const x3 = new crypto.X509Certificate(c3.cert);
    assert.ok(x3.subjectAltName.includes('IP Address:192.168.10.88'), '局域网 IP 变化后应自动续签新 SAN 证书');
  } finally {
    if (oldDataDir === undefined) delete process.env.PLB_DATA_DIR; else process.env.PLB_DATA_DIR = oldDataDir;
    if (oldLanIp === undefined) delete process.env.PLB_LAN_IP; else process.env.PLB_LAN_IP = oldLanIp;
    await app.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('P1-02/P1-08 打印回执归属与终态保护 + 超期 queued 标为待核对与补打/确认出纸', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const printRoutes = (await import('../src/routes/print.js')).default;
  const { clearSettingsCache } = await import('../src/db/settings.js');
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes);
    await f.register(printRoutes);
  });
  const tok = await makeUserAndToken(app, { username: 'adm_pr', role: 'admin' });
  const { run, get } = await import('../src/db/connection.js');
  run('INSERT OR REPLACE INTO app_setting (key, value) VALUES (?, ?)', ['print.agent_token', 'secret-agent-tok-123']);
  clearSettingsCache();

  // 插入一条 5 分钟前已派发但未回执的 queued 任务
  run(
    "INSERT INTO print_job (id,status,template_id,items_json,printer_name,html,agent_id,transport,render_kind,dispatched,kind,data_json,copies,created_at,dispatched_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now','-5 minutes'),datetime('now','-5 minutes'))",
    ['job-stale-1', 'queued', 'tpl1', '["i1"]', 'Zebra1', '<div>label</div>', 'agent-A', 'driver', 'html', 1, 'culture', '[]', 1],
  );

  // 列表应标出 stale_queued=true
  const jobs = (await app.inject({ url: '/api/print/jobs', headers: { authorization: `Bearer ${tok}` } })).json().jobs;
  assert.equal(jobs.find(j => j.id === 'job-stale-1').stale_queued, true);

  // 别的代理回执 → 403
  const wrongAgent = await app.inject({
    method: 'POST', url: '/api/print/update',
    headers: { authorization: 'Bearer secret-agent-tok-123', 'content-type': 'application/json' },
    payload: { jobId: 'job-stale-1', agentId: 'agent-B', status: 'completed' },
  });
  assert.equal(wrongAgent.statusCode, 403);

  // 补打接口可重置回 pending（无在线代理时）
  const rep = await app.inject({ method: 'POST', url: '/api/print/job-stale-1/reprint', headers: { authorization: `Bearer ${tok}` } });
  assert.equal(rep.statusCode, 200);
  assert.equal(rep.json().status, 'pending');

  // 人工确认已出纸 → completed；此后过期 error 回执被 409 拒绝
  const cf = await app.inject({ method: 'POST', url: '/api/print/job-stale-1/confirm-completed', headers: { authorization: `Bearer ${tok}` } });
  assert.equal(cf.statusCode, 200);
  assert.equal(get('SELECT status FROM print_job WHERE id=?', ['job-stale-1']).status, 'completed');

  const lateErr = await app.inject({
    method: 'POST', url: '/api/print/update',
    headers: { authorization: 'Bearer secret-agent-tok-123', 'content-type': 'application/json' },
    payload: { jobId: 'job-stale-1', agentId: 'agent-A', status: 'error', error: 'late timeout' },
  });
  assert.equal(lateErr.statusCode, 409);
  assert.equal(get('SELECT status FROM print_job WHERE id=?', ['job-stale-1']).status, 'completed', '终态不得被覆盖');
  await app.close();
});

test('P1-08 补打锁定原打印代理：原代理离线绝不自动改派，明确改派须在线并写入审计', async () => {
  // 不能用 makeTestApp：它先注册路由再返回，路由子实例已各自建表，根上的 printAgents 共享不到。
  // 照抄生产 index.js 的顺序：先建共享 printAgents，再注册路由。
  const Fastify = (await import('fastify')).default;
  const cors = (await import('@fastify/cors')).default;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-reprint-test-'));
  process.env.PLB_DB_PATH = path.join(dir, 'test.db');
  process.env.JWT_SECRET = 'test-secret-0123456789abcdef';
  const { initDb } = await import('../src/db/connection.js');
  initDb();
  const { runMigrations } = await import('../src/db/schema.js');
  runMigrations();
  const { clearSettingsCache } = await import('../src/db/settings.js');
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const printRoutes = (await import('../src/routes/print.js')).default;
  const app = Fastify();
  await app.register(cors, { origin: true });
  app.printAgents = new Map();
  await app.register(async (f) => { await f.register(authRoutes); await f.register(printRoutes); });
  await app.ready();
  const tok = await makeUserAndToken(app, { username: 'adm_rp', role: 'admin' });
  const { run, get } = await import('../src/db/connection.js');
  run('INSERT OR REPLACE INTO app_setting (key, value) VALUES (?, ?)', ['print.agent_token', 'secret-agent-tok-rp']);
  clearSettingsCache();

  const sent = [];
  const meta = (agentId) => ({
    agentId, name: `代理 ${agentId}`, printers: [{ id: 'p1', name: 'Zebra1' }], transports: ['driver'], bartenderTemplates: [], alive: true,
    socket: { readyState: 1, send: (msg) => sent.push({ agentId, msg: JSON.parse(msg) }) },
  });
  function insertJob(id, agentId, status = 'error') {
    run(
      "INSERT INTO print_job (id,status,template_id,items_json,printer_name,html,agent_id,transport,render_kind,dispatched,kind,data_json,copies,created_at,dispatched_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))",
      [id, status, 'tpl1', '["i1"]', 'Zebra1', '<div>label</div>', agentId, 'driver', 'html', 1, 'culture', '[]', 1],
    );
  }

  // 只有 B 在线：A 名下的任务补打后必须仍锁定 A，且不向 B 发送任何内容
  app.printAgents.set('agent-B', meta('agent-B'));
  insertJob('job-lock-1', 'agent-A', 'error');
  const r1 = await app.inject({ method: 'POST', url: '/api/print/job-lock-1/reprint', headers: { authorization: `Bearer ${tok}` } });
  assert.equal(r1.statusCode, 200);
  const j1 = r1.json();
  assert.equal(j1.delivered, false);
  assert.equal(j1.status, 'pending');
  assert.equal(j1.needs_reassign, true);
  assert.equal(j1.agentId, 'agent-A');
  assert.equal(sent.length, 0, '原代理离线时绝不能把任务自动发给别的代理');
  let row = get('SELECT status, agent_id, dispatched FROM print_job WHERE id=?', ['job-lock-1']);
  assert.equal(row.agent_id, 'agent-A', '任务必须继续锁定原代理');
  assert.equal(row.status, 'pending');
  assert.equal(row.dispatched, 0);

  // 明确改派到在线代理 B → 发送成功，agent_id 改为 B，审计记录改派
  const r2 = await app.inject({
    method: 'POST', url: '/api/print/job-lock-1/reprint',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, payload: { agentId: 'agent-B' },
  });
  assert.equal(r2.statusCode, 200);
  assert.equal(r2.json().delivered, true);
  assert.equal(r2.json().reassigned, true);
  assert.equal(r2.json().agentId, 'agent-B');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].agentId, 'agent-B');
  assert.equal(sent[0].msg.type, 'print');
  assert.equal(sent[0].msg.jobId, 'job-lock-1');
  assert.equal(get('SELECT agent_id FROM print_job WHERE id=?', ['job-lock-1']).agent_id, 'agent-B');
  // v1.30.4（C1）：REPRINT 审计随状态重置同事务落库（此时还没派发），改派结果记录在派发后的 REPRINT_DISPATCH
  const aud = get("SELECT after_json FROM audit_log WHERE table_name='print_job' AND record_id='job-lock-1' AND action='REPRINT_DISPATCH' ORDER BY rowid DESC LIMIT 1");
  assert.equal(JSON.parse(aud.after_json).reassigned, true);

  // 明确指定离线代理 → 409，且任务状态与归属原样不动
  insertJob('job-lock-2', 'agent-A', 'error');
  const r3 = await app.inject({
    method: 'POST', url: '/api/print/job-lock-2/reprint',
    headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, payload: { agentId: 'agent-C' },
  });
  assert.equal(r3.statusCode, 409);
  row = get('SELECT status, agent_id FROM print_job WHERE id=?', ['job-lock-2']);
  assert.equal(row.status, 'error');
  assert.equal(row.agent_id, 'agent-A');

  // 原代理在线 → 直接补打回原代理，无需改派
  app.printAgents.set('agent-A', meta('agent-A'));
  const r4 = await app.inject({ method: 'POST', url: '/api/print/job-lock-2/reprint', headers: { authorization: `Bearer ${tok}` } });
  assert.equal(r4.statusCode, 200);
  assert.equal(r4.json().delivered, true);
  assert.equal(r4.json().needs_reassign, false);
  assert.equal(sent.at(-1).agentId, 'agent-A');
  assert.equal(sent.at(-1).msg.jobId, 'job-lock-2');
  assert.equal(get('SELECT agent_id FROM print_job WHERE id=?', ['job-lock-2']).agent_id, 'agent-A');
  await app.close();
});
