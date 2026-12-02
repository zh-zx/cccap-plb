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
