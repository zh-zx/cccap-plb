import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import XLSX from 'xlsx';
import { makeTestApp, makeUserAndToken } from './helpers.js';

function makeXlsxBuffer(rows) {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

test('科学数据解析：基因型分隔符、月份精确匹配、chk→对照、经纬度校验、日期标准化', async () => {
  const { parseGenotypes, normalizeMonth, normalizeSample } = await import('../src/services/fta.js');
  const { normalizeDateValue, isValidISODate } = await import('../src/lib/date-normalize.js');
  const { addMonthsISO } = await import('../src/services/isolate.js');

  assert.deepEqual(parseGenotypes('US-23; EU_13_A2；CN-1、US-8|EU_6_A1'), ['US-23', 'EU_13_A2', 'CN-1', 'US-8', 'EU_6_A1']);
  assert.equal(normalizeMonth('May'), '5');
  assert.equal(normalizeMonth('Sept'), '9');
  assert.equal(normalizeMonth('maybe'), 'maybe', 'maybe 不得误判为 5 月');
  assert.equal(normalizeMonth('13'), '13');

  const chk = normalizeSample({ sample_no: 'S-CHK', genotype: 'chk' });
  assert.equal(chk.result_status, '对照');
  assert.equal(chk.genotype_json, '[]');

  assert.equal(normalizeSample({ sample_no: 'S-BAD-LAT', latitude: 95, longitude: 100 }).latitude, null);
  assert.equal(normalizeSample({ sample_no: 'S-BAD-LNG', latitude: 30, longitude: -181 }).longitude, null);

  assert.equal(normalizeDateValue(45292), '2024-01-01');
  assert.equal(normalizeDateValue('2024/5/7'), '2024-05-07');
  assert.equal(normalizeDateValue('20240507'), '2024-05-07');
  assert.equal(normalizeDateValue('not-a-date'), null);
  assert.equal(isValidISODate('2024-02-29'), true);
  assert.equal(isValidISODate('2023-02-29'), false);
  assert.equal(addMonthsISO('invalid-date', 6), null, '非法日期不得抛出 RangeError');
});

test('采样表 ISO-3→ISO-2 映射（IRQ→IQ / CHN→CN / BTN→BT）与 GPS 越界拦截', async () => {
  await makeTestApp();
  const { run } = await import('../src/db/connection.js');
  const { analyzeSampling } = await import('../src/services/fta-sampling-import.js');

  // 插入国家字典与待匹配样品
  for (const [c, zh] of [['IQ', '伊拉克'], ['CN', '中国'], ['BT', '不丹'], ['PE', '秘鲁']]) {
    run("INSERT OR IGNORE INTO code_value (id, group_code, code, title_zh, sort_order) VALUES (?,?,?,?,0)", [crypto.randomUUID(), 'country', c, zh]);
  }
  for (const no of ['IQ260001', 'CN260001', 'BT260001', 'PE260001']) {
    run("INSERT INTO fta_sample (id, sample_no, result_status, genotype_json) VALUES (?,?,?,?)", [crypto.randomUUID(), no, '未结果', '[]']);
  }

  const buf = makeXlsxBuffer([
    { 'FTA Card No.': 'IQ260001', Country: 'IRQ', Latitude: 33.3, Longitude: 44.4, Host: 'Potato' },
    { 'FTA Card No.': 'CN260001', Country: 'CHN', Latitude: 39.9, Longitude: 116.4, Host: 'Potato' },
    { 'FTA Card No.': 'BT260001', Country: 'BTN', Latitude: 27.5, Longitude: 89.6, Host: 'Potato' },
    { 'FTA Card No.': 'PE260001', Country: 'PER', Latitude: 95.1, Longitude: -77.0, Host: 'Potato' },
  ]);
  const res = analyzeSampling(buf, { mode: 'fill_blank' });
  const byNo = Object.fromEntries(res.matched.map(m => [m.sample_no, m]));
  assert.equal(byNo['IQ260001'].provided.country, 'IQ');
  assert.equal(byNo['CN260001'].provided.country, 'CN');
  assert.equal(byNo['BT260001'].provided.country, 'BT');
  // 越界纬度被拦截，不得写入 95.1
  assert.equal(byNo['PE260001'].provided.latitude, undefined);
});

test('SSR 导入：fill_blank 不覆盖 Failed/存疑/对照，重复行末行覆盖', async () => {
  await makeTestApp();
  const { run, get } = await import('../src/db/connection.js');
  const { analyzeSsr, confirmSsr } = await import('../src/services/fta-ssr-import.js');

  run("INSERT INTO fta_sample (id, sample_no, result_status, genotype_json) VALUES (?,?,?,?)", ['s-fail', 'SSR-F1', 'Failed', '[]']);
  run("INSERT INTO fta_sample (id, sample_no, result_status, genotype_json) VALUES (?,?,?,?)", ['s-dup', 'SSR-D1', '未结果', '[]']);

  const buf = makeXlsxBuffer([
    { Sample: 'SSR-F1', Genotype: 'EU_13_A2' },
    { Sample: 'SSR-D1', Genotype: 'US-8' },
    { Sample: 'SSR-D1', Genotype: 'US-23' },
  ]);
  const a = analyzeSsr(buf, { mode: 'fill_blank' });
  const rFail = a.matched.find(x => x.sample_no === 'SSR-F1');
  assert.equal(rFail.writes.length, 0, 'fill_blank 不应覆盖已有 Failed 结论');

  const tmpFile = path.join(os.tmpdir(), `ssr-dup-${Date.now()}.xlsx`);
  fs.writeFileSync(tmpFile, buf);
  try {
    confirmSsr(tmpFile, 'fill_blank');
    const rowFail = get('SELECT result_status, genotype_json FROM fta_sample WHERE id=?', ['s-fail']);
    assert.equal(rowFail.result_status, 'Failed');
    const rowDup = get('SELECT result_status, genotype_json FROM fta_sample WHERE id=?', ['s-dup']);
    assert.equal(rowDup.result_status, '成功');
    assert.deepEqual(JSON.parse(rowDup.genotype_json), ['US-23']);
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('编号分配跳过手动占用号；收样卡号范围按数值匹配', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(ftaRoutes); });
  const tok = await makeUserAndToken(app, { role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { run } = await import('../src/db/connection.js');
  const { allocateMany } = await import('../src/services/fta-numbering.js');

  // 预占 PE-2026-01，验证自动分配跳过已有编号不触发 UNIQUE 碰撞
  run("INSERT INTO fta_sample (id, sample_no, result_status, genotype_json) VALUES (?,?,?,?)", ['pre1', 'PE-2026-01', '未结果', '[]']);
  const alloc = allocateMany({ country: 'PE', year: 2026, count: 2 });
  assert.ok(!alloc.includes('PE-2026-01'), '不得分配已被手动占用的编号');
  assert.equal(alloc[0], 'PE-2026-02');
  assert.equal(alloc[1], 'PE-2026-03');

  // 造 3 张卡（卡号尾号 2、10、100），验证范围 2..10 只挂接 2 和 10（不含 100）
  run("INSERT INTO fta_card (id, card_no, country, sample_year) VALUES ('c2','PE-2026-02','PE','2026')");
  run("INSERT INTO fta_card (id, card_no, country, sample_year) VALUES ('c10','PE-2026-10','PE','2026')");
  run("INSERT INTO fta_card (id, card_no, country, sample_year) VALUES ('c100','PE-2026-100','PE','2026')");

  const ret = await app.inject({
    method: 'POST', url: '/api/fta/returns', headers: H,
    payload: { return_year: '2026', country: 'PE', card_no_first: 'PE-2026-02', card_no_last: 'PE-2026-10', return_date: '2026-02-01', quantity: 2 },
  });
  assert.equal(ret.statusCode, 200);
  assert.equal(ret.json().linked_cards, 2, '范围 2..10 必须按数值比较，仅匹配 2 和 10（不含 100）');
});

test('菌株全生命周期：discard 淘汰释放孔位、防日期回退、单孔冲突 409、提醒4项修复与今日待办', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const wrRoutes = (await import('../src/routes/work-records.js')).default;
  const locRoutes = (await import('../src/routes/locations.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes);
    await f.register(isoRoutes);
    await f.register(wrRoutes);
    await f.register(locRoutes);
  });
  const tok = await makeUserAndToken(app, { role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { run, get, all } = await import('../src/db/connection.js');
  const { postDueReminders } = await import('../src/services/reminders.js');

  // 造 设备 → 层 → 盒 → 孔位 A1, A2
  run("INSERT INTO storage_node (id, kind, domain, name, parent_id) VALUES ('dev1','device','isolate','冰箱1',NULL)");
  run("INSERT INTO storage_node (id, kind, domain, name, parent_id) VALUES ('lv1','level','isolate','1层','dev1')");
  run("INSERT INTO storage_node (id, kind, domain, name, parent_id) VALUES ('box1','box','isolate','盒1','lv1')");
  run("INSERT INTO storage_node (id, kind, domain, name, parent_id) VALUES ('slot1','slot','isolate','A1','box1')");
  run("INSERT INTO storage_node (id, kind, domain, name, parent_id) VALUES ('slot2','slot','isolate','A2','box1')");

  // 建菌株 ISO-1（已逾期）和 ISO-2
  const r1 = await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'ISO-1', last_activation_date: '2024-01-01' } });
  const iso1 = r1.json().id;
  const r2 = await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: { isolate_no: 'ISO-2', last_activation_date: '2025-06-01' } });
  const iso2 = r2.json().id;

  // 放管到 slot1，再试图放第二支管到同 slot1 → 必须 409
  const t1 = await app.inject({ method: 'POST', url: `/api/isolates/${iso1}/tubes`, headers: H, payload: { storage_node_id: 'slot1', medium: 'water', filled_date: '2024-01-01' } });
  assert.equal(t1.statusCode, 200);
  const tDup = await app.inject({ method: 'POST', url: `/api/isolates/${iso2}/tubes`, headers: H, payload: { storage_node_id: 'slot1', medium: 'water', filled_date: '2025-06-01' } });
  assert.equal(tDup.statusCode, 409, '同孔位放第二支在存冻存管应返回 409');

  // 补录更早日期活化不得回退 ISO-2 的 last_activation_date
  const backfill = await app.inject({
    method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'activate', op_date: '2024-05-01', isolate_ids: [iso2] },
  });
  assert.equal(backfill.statusCode, 200);
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [iso2]).last_activation_date, '2025-06-01');

  // 给 ISO-1 写一条超期未巡检的转板记录，再跑 reminders：应同时产生「转板待检」与「冻存管逾期」两条不同标题的提醒（互不吞噬）
  run("INSERT INTO subculture_event (id, isolate_id, kind, activation_date) VALUES (?,?,?,?)", [crypto.randomUUID(), iso1, 'plate', '2025-01-01']);
  postDueReminders('2026-06-01');
  const msgs1 = all('SELECT title FROM sys_message WHERE ref_id=?', [iso1]).map(x => x.title);
  assert.ok(msgs1.some(t => t.includes('转板')), '应投递转板提醒');
  assert.ok(msgs1.some(t => t.includes('逾期')), '同一菌株的冻存管逾期提醒不得被转板提醒吞掉');

  // 今日待办接口应返回 ISO-1（含库位路径）
  const todoRes = await app.inject({ url: '/api/operator/todo', headers: H });
  assert.equal(todoRes.statusCode, 200);
  const todo = todoRes.json();
  assert.ok(todo.counts.overdue >= 1);
  assert.ok(todo.overdue.some(x => x.isolate_no === 'ISO-1' && x.location?.includes('A1')));

  // 淘汰 ISO-1（discard）：状态变为 污染淘汰、slot1 冻存管改为 移出、不再触发提醒
  const disc = await app.inject({
    method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'discard', op_date: '2026-06-01', isolate_ids: [iso1], discard_status: '污染淘汰' },
  });
  assert.equal(disc.statusCode, 200);
  assert.equal(get('SELECT status, last_activation_date FROM isolate WHERE id=?', [iso1]).status, '污染淘汰');
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [iso1]).last_activation_date, '2024-01-01', '淘汰不得覆盖最近活化日期');
  assert.equal(get("SELECT COUNT(*) c FROM tube WHERE isolate_id=? AND status='在存'", [iso1]).c, 0, '淘汰应释放所有在存冻存管');

  // 清理消息后再次运行 reminders：已淘汰菌株不得再产生提醒
  run('DELETE FROM sys_message');
  postDueReminders('2026-06-02');
  assert.equal(get('SELECT COUNT(*) c FROM sys_message WHERE ref_id=?', [iso1]).c, 0, '非在保菌株不得触发到期提醒');
});

test('导出防公式注入、SSR 矩阵 CSV、保藏单点风险评估、数据质量巡检与多表审计过滤', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const exportRoutes = (await import('../src/routes/export.js')).default;
  const statsRoutes = (await import('../src/routes/stats.js')).default;
  const dbadminRoutes = (await import('../src/routes/dbadmin.js')).default;
  const auditRoutes = (await import('../src/routes/audit.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes);
    await f.register(exportRoutes);
    await f.register(statsRoutes);
    await f.register(dbadminRoutes);
    await f.register(auditRoutes);
  });
  const adminTok = await makeUserAndToken(app, { username: 'adm', role: 'admin' });
  const opTok = await makeUserAndToken(app, { username: 'op1', role: 'operator' });
  const H = { authorization: `Bearer ${adminTok}` };
  const { run } = await import('../src/db/connection.js');

  // 造测试样品（含公式注入尝试、有效 SSR 位点、脏经纬度/非 ISO2/坏 JSON）
  run(
    `INSERT INTO fta_sample (id, sample_no, country, host, variety, result_status, genotype_json, alleles_json)
     VALUES (?,?,?,?,?,?,?,?)`,
    ['s1', 'CN260001', 'CN', '=CMD|evil', 'Cooper88', '成功', '["US-23"]', JSON.stringify([{ marker: 'Pi04', alleles: [166, 170] }, { marker: 'D13', alleles: [136, 142] }])],
  );
  run(
    `INSERT INTO fta_sample (id, sample_no, country, latitude, longitude, result_status, genotype_json)
     VALUES (?,?,?,?,?,?,?)`,
    ['s-bad', 'BAD001', 'china', 120, 200, '未结果', '{broken-json'],
  );

  // 1) SSR 矩阵导出（admin 允许、operator 403、公式中和、UTF-8 BOM）
  assert.equal((await app.inject({ url: '/api/export/ssr-matrix', headers: { authorization: `Bearer ${opTok}` } })).statusCode, 403);
  const ssrRes = await app.inject({ url: '/api/export/ssr-matrix', headers: H });
  assert.equal(ssrRes.statusCode, 200);
  assert.ok(ssrRes.body.startsWith('\uFEFF'), 'SSR CSV 应含 UTF-8 BOM');
  assert.ok(ssrRes.body.includes('Loci_Total') && ssrRes.body.includes('Pi04_1'));
  assert.ok(ssrRes.body.includes("'=CMD|evil"), '公式单元格必须被单引号中和');

  // 2) 保藏单点风险评估
  run("INSERT INTO storage_node (id, kind, domain, name, parent_id) VALUES ('d1','device','isolate','冰箱A',NULL)");
  run("INSERT INTO storage_node (id, kind, domain, name, parent_id) VALUES ('d2','device','isolate','液氮罐B',NULL)");
  run("INSERT INTO isolate (id, isolate_no, status, last_activation_date) VALUES ('i-no','ISO-NO','在保','not-a-date')");
  run("INSERT INTO isolate (id, isolate_no, status) VALUES ('i-one','ISO-ONE','在保')");
  run("INSERT INTO isolate (id, isolate_no, status) VALUES ('i-safe','ISO-SAFE','在保')");
  run("INSERT INTO tube (id, isolate_id, storage_node_id, status) VALUES ('tb1','i-one','d1','在存')");
  run("INSERT INTO tube (id, isolate_id, storage_node_id, status) VALUES ('tb2','i-safe','d1','在存')");
  run("INSERT INTO tube (id, isolate_id, storage_node_id, status) VALUES ('tb3','i-safe','d2','在存')");

  const riskRes = await app.inject({ url: '/api/stats/preservation-risk', headers: H });
  assert.equal(riskRes.statusCode, 200);
  const risk = riskRes.json();
  assert.equal(risk.counts.no_tube, 1);
  assert.equal(risk.counts.single_tube, 1);
  assert.equal(risk.counts.multi_device_safe, 1);

  // 3) 数据质量巡检（只读检出多项历史脏数据）
  const auditDataRes = await app.inject({ url: '/api/dbadmin/data-audit', headers: H });
  assert.equal(auditDataRes.statusCode, 200);
  const rep = auditDataRes.json();
  const byKey = Object.fromEntries(rep.checks.map(c => [c.key, c.count]));
  assert.ok(byKey.bad_isolate_dates >= 1);
  assert.ok(byKey.invalid_gps >= 1);
  assert.ok(byKey.non_iso2_country >= 1);
  assert.ok(byKey.invalid_genotype_json >= 1);
  assert.ok(byKey.active_without_tubes >= 1);

  // 4) 审计日志支持逗号分隔多表过滤（ai_invoke,mcp）
  run("INSERT INTO audit_log (table_name, record_id, action, username) VALUES ('ai_invoke','r1','INVOKE','u1')");
  run("INSERT INTO audit_log (table_name, record_id, action, username) VALUES ('mcp','r2','MCP_CALL','u2')");
  run("INSERT INTO audit_log (table_name, record_id, action, username) VALUES ('user','r3','LOGIN','u3')");
  const audRes = await app.inject({ url: '/api/audit?table=ai_invoke,mcp&limit=20', headers: H });
  assert.equal(audRes.statusCode, 200);
  const tables = new Set(audRes.json().rows.map(r => r.table_name));
  assert.ok(tables.has('ai_invoke') && tables.has('mcp') && !tables.has('user'));
});

test('Batch 3 无人值守：异地备份目录校验、完整性校验+双写镜像、深度健康探针与 398 天 SAN 证书', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const gsRoutes = (await import('../src/routes/general-settings.js')).default;
  const healthRoutes = (await import('../src/routes/health.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes);
    await f.register(gsRoutes);
    await f.register(healthRoutes);
  });
  const tok = await makeUserAndToken(app, { role: 'admin' });
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };

  // 1) general-settings backup_secondary_dir 校验（POSIX / Windows / UNC 通过，相对路径/.. 拒绝）
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/general', headers: H, payload: { backup_secondary_dir: 'relative/path' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/general', headers: H, payload: { backup_secondary_dir: '/tmp/../etc' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/general', headers: H, payload: { backup_secondary_dir: 'D:\\OneDrive\\CCCAP-Backups' } })).statusCode, 200);
  assert.equal((await app.inject({ url: '/api/settings/general', headers: H })).json().backup_secondary_dir, 'D:\\OneDrive\\CCCAP-Backups');
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/general', headers: H, payload: { backup_secondary_dir: '\\\\NAS01\\lab\\plb' } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PUT', url: '/api/settings/general', headers: H, payload: { backup_secondary_dir: '' } })).statusCode, 200);

  // 2) 备份完整性校验 + 异地镜像 + 损坏检测
  const { createVerifiedBackup, verifyBackupFile, ensureDailyBackup } = await import('../src/services/backup.js');
  const primaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-b-pri-'));
  const secondaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-b-sec-'));
  try {
    const r = createVerifiedBackup(primaryDir, { retentionDays: 30, secondaryDir });
    assert.equal(r.verified, true);
    assert.equal(r.mirrored, true);
    assert.ok(fs.existsSync(path.join(primaryDir, r.file)));
    assert.ok(fs.existsSync(path.join(secondaryDir, r.file)));

    // 损坏文件必须被 verifyBackupFile 识别为失败
    const badFile = path.join(primaryDir, 'corrupt.db');
    fs.writeFileSync(badFile, 'not a sqlite database');
    assert.equal(verifyBackupFile(badFile).ok, false);

    // 不可写异地目录不得破坏主备份
    const blocker = path.join(primaryDir, 'not-a-dir');
    fs.writeFileSync(blocker, 'x');
    const r2 = createVerifiedBackup(primaryDir, { retentionDays: 30, secondaryDir: path.join(blocker, 'sub') });
    assert.equal(r2.verified, true);
    assert.equal(r2.mirrored, false);
    assert.ok(fs.existsSync(path.join(primaryDir, r2.file)));

    // 同日 ensureDailyBackup 不重复备份
    assert.equal(ensureDailyBackup(primaryDir, { retentionDays: 30, secondaryDir }), null);
  } finally {
    fs.rmSync(primaryDir, { recursive: true, force: true });
    fs.rmSync(secondaryDir, { recursive: true, force: true });
  }

  // 3) 健康探针（常规 + 本机深度探针 + 非本机无管理员拒绝）
  const h1 = await app.inject({ url: '/api/health' });
  assert.equal(h1.statusCode, 200);
  assert.equal(h1.json().ok, true);
  assert.equal(h1.json().db_ok, true);
  assert.equal(typeof h1.json().print_agents_online, 'number');

  const hDeep = await app.inject({ url: '/api/health?deep=1', remoteAddress: '127.0.0.1' });
  assert.equal(hDeep.statusCode, 200);
  assert.equal(hDeep.json().integrity_ok, true);

  const hDeepDenied = await app.inject({ url: '/api/health?deep=1', remoteAddress: '192.168.1.99' });
  assert.equal(hDeepDenied.statusCode, 403);

  const hDeepAdmin = await app.inject({ url: '/api/health?deep=1', remoteAddress: '192.168.1.99', headers: H });
  assert.equal(hDeepAdmin.statusCode, 200);
  assert.equal(hDeepAdmin.json().integrity_ok, true);

  // 4) TLS 自签名证书：398 天有效期 + SAN + 复用
  const { ensureCerts } = await import('../src/services/tls.js');
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plb-tls-'));
  try {
    const c1 = await ensureCerts({ certDir });
    const x509 = new crypto.X509Certificate(c1.cert);
    assert.ok(x509.subjectAltName.includes('DNS:localhost'));
    assert.ok(x509.subjectAltName.includes('IP Address:127.0.0.1'));
    const daysLeft = (Date.parse(x509.validTo) - Date.now()) / 86400000;
    assert.ok(daysLeft > 390 && daysLeft <= 399, `证书有效期应约 398 天，实际 ${daysLeft.toFixed(1)} 天`);

    const c2 = await ensureCerts({ certDir });
    assert.equal(Buffer.from(c2.cert).toString(), Buffer.from(c1.cert).toString(), '有效证书应直接复用');
  } finally {
    fs.rmSync(certDir, { recursive: true, force: true });
  }
});
