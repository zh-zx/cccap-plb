import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import { all, get, run } from '../src/db/connection.js';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// 收样台账 + 回收流水编辑 + 样品列表进度/年份筛选 + 存储树分域（isolate / fta_dna）
const uuid = () => crypto.randomUUID();
const enc = encodeURIComponent;

async function boot() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const locationsRoutes = (await import('../src/routes/locations.js')).default;
  const storageRoutes = (await import('../src/routes/storage.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes);
    await f.register(ftaRoutes);
    await f.register(locationsRoutes);
    await f.register(storageRoutes);
  });
  const token = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  return { app, H };
}

// —— 直接造数据（不经 API，避免用例间断言互相牵连）——
function mkReturn(fields = {}) {
  const id = uuid();
  run(`INSERT INTO fta_return (id, batch_id, return_date, return_year, sender, quantity, country, courier, tracking_no, note, created_by)
       VALUES (?,NULL,?,?,?,?,?,?,?,?,?)`,
    [id, fields.return_date || null, fields.return_year || null, fields.sender || null,
     fields.quantity ?? 0, fields.country || null, fields.courier || null, fields.tracking_no || null, fields.note || null, 'seed']);
  return id;
}
function mkCard(cardNo, returnId, sampleYear) {
  const id = uuid();
  run('INSERT INTO fta_card (id, card_no, sample_count, sample_year, return_id) VALUES (?,?,?,?,?)',
    [id, cardNo, 2, sampleYear ?? null, returnId]);
  return id;
}
function mkSample(no, cardId, fields = {}) {
  const id = uuid();
  run(`INSERT INTO fta_sample (id, sample_no, card_id, extract_status, pcr_status, seq_status, result_status, host, country)
       VALUES (?,?,?,?,?,?,?,?,?)`,
    [id, no, cardId || null,
     fields.extract_status || '未开始', fields.pcr_status || '未开始', fields.seq_status || '未开始',
     fields.result_status || '未结果', fields.host ?? null, fields.country || null]);
  return id;
}

test('samples：progress 筛选 + 7 档 progress_counts（语义与前端 StageProgress 对齐）', async () => {
  const { app, H } = await boot();
  // 造 7 个样品，每个恰好落一档（覆盖全档位）
  mkSample('T1-未开始', null, {});
  mkSample('T2-进行中', null, { extract_status: '进行中' });
  mkSample('T3-失败', null, { pcr_status: '失败' });
  mkSample('T4-已到PCR', null, { extract_status: '完成' });
  mkSample('T5-已到测序', null, { extract_status: '完成', pcr_status: '完成' });
  mkSample('T6-待出结果', null, { extract_status: '完成', pcr_status: '完成', seq_status: '完成' });
  mkSample('T7-已出结果', null, { result_status: '成功', country: 'TH' });

  const full = (await app.inject({ url: '/api/fta/samples', headers: H })).json();
  assert.equal(full.total, 7);
  assert.deepEqual(full.progress_counts, {
    '未开始': 1, '进行中': 1, '失败': 1, '已到 PCR': 1, '已到 测序': 1, '待出结果': 1, '已出结果': 1,
  });

  // progress 过滤各档
  assert.deepEqual((await app.inject({ url: `/api/fta/samples?progress=${enc('已出结果')}`, headers: H })).json().rows.map(r => r.sample_no), ['T7-已出结果']);
  assert.deepEqual((await app.inject({ url: `/api/fta/samples?progress=${enc('已到 PCR')}`, headers: H })).json().rows.map(r => r.sample_no), ['T4-已到PCR']);
  assert.deepEqual((await app.inject({ url: `/api/fta/samples?progress=${enc('待出结果')}`, headers: H })).json().rows.map(r => r.sample_no), ['T6-待出结果']);
  const doing = (await app.inject({ url: `/api/fta/samples?progress=${enc('进行中')}`, headers: H })).json();
  assert.equal(doing.total, 1);
  assert.equal(doing.progress_counts['进行中'], 1);
  // 失败：任一阶段失败即归失败档（不区分哪一步）
  assert.deepEqual((await app.inject({ url: `/api/fta/samples?progress=${enc('失败')}`, headers: H })).json().rows.map(r => r.sample_no), ['T3-失败']);

  // 白名单外的 progress 忽略不报错（= 全部）
  const bogus = (await app.inject({ url: '/api/fta/samples?progress=nonsense', headers: H })).json();
  assert.equal(bogus.total, 7);
  assert.ok(bogus.progress_counts);

  // progress_counts 受除 progress 外的筛选影响：country=TH 只剩已出结果 1
  const byCountry = (await app.inject({ url: '/api/fta/samples?country=TH', headers: H })).json();
  assert.equal(byCountry.total, 1);
  assert.deepEqual(byCountry.progress_counts, {
    '未开始': 0, '进行中': 0, '失败': 0, '已到 PCR': 0, '已到 测序': 0, '待出结果': 0, '已出结果': 1,
  });
  await app.close();
});

test('samples：year 筛选按所属卡的 sample_year（散样不命中任何年份）', async () => {
  const { app, H } = await boot();
  const r1 = mkReturn({ country: 'PK' });
  const c24 = mkCard('PK-0001', r1, '2024');
  const c25 = mkCard('PK-0002', r1, '2025');
  mkSample('PK-0001-1', c24);
  mkSample('PK-0001-2', c24);
  mkSample('PK-0002-1', c25);
  mkSample('PK-LOOSE-1', null); // 散样：card_id 为空

  const y24 = (await app.inject({ url: '/api/fta/samples?year=2024', headers: H })).json();
  assert.equal(y24.total, 2);
  assert.deepEqual(y24.rows.map(r => r.sample_no).sort(), ['PK-0001-1', 'PK-0001-2']);
  // 年份下的进度分布：两个样品都是未开始
  assert.deepEqual(y24.progress_counts, {
    '未开始': 2, '进行中': 0, '失败': 0, '已到 PCR': 0, '已到 测序': 0, '待出结果': 0, '已出结果': 0,
  });
  assert.equal((await app.inject({ url: '/api/fta/samples?year=2025', headers: H })).json().total, 1);
  // 不传 year = 全部（含散样）；散样不被任何年份命中
  assert.equal((await app.inject({ url: '/api/fta/samples', headers: H })).json().total, 4);
  assert.equal((await app.inject({ url: '/api/fta/samples?year=2026', headers: H })).json().total, 0);

  // year 与 progress 组合：progress 过滤行集，progress_counts 仍按年份全量统计
  const combo = (await app.inject({ url: `/api/fta/samples?year=2024&progress=${enc('进行中')}`, headers: H })).json();
  assert.equal(combo.total, 0);
  assert.equal(combo.progress_counts['未开始'], 2);
  await app.close();
});

test('ledger：聚合卡数/样品数/首末卡号/已补采样信息 + q/country/year 筛选 + 分页', async () => {
  const { app, H } = await boot();
  const r1 = mkReturn({ return_date: '2024-03-01', return_year: '2024', sender: 'Waqas Raza', quantity: 2, country: 'PK', tracking_no: 'TRK-888', note: '第一批回收' });
  const c1 = mkCard('PK-0001', r1, '2024');
  const c2 = mkCard('PK-0002', r1, '2024');
  mkSample('PK-0001-1', c1, { host: 'potato' });
  mkSample('PK-0001-2', c1, { host: '' });  // 空串不算已补采样信息
  mkSample('PK-0001-3', c1);                // null 同上
  mkSample('PK-0002-1', c2, { host: 'tomato' });
  const r2 = mkReturn({ return_date: '2025-05-05', return_year: '2025', sender: 'Sopheap', country: 'TH' }); // 无卡空流水
  const r3 = mkReturn({ return_date: '2025-06-01', return_year: '2025', sender: 'Ali Khan', country: 'PK', quantity: 5 });
  const r4 = mkReturn({ sender: 'NoDate', country: 'BD' }); // 无日期 → 排最后

  const list = (await app.inject({ url: '/api/fta/ledger', headers: H })).json();
  assert.equal(list.total, 4);
  // 排序：回收日期倒序，无日期排最后
  assert.deepEqual(list.rows.map(r => r.id), [r3, r2, r1, r4]);
  const row1 = list.rows.find(r => r.id === r1);
  assert.equal(row1.card_count, 2);
  assert.equal(row1.sample_count, 4);
  assert.equal(row1.card_no_first, 'PK-0001');
  assert.equal(row1.card_no_last, 'PK-0002');
  assert.equal(row1.sampled_count, 2); // 只有 potato/tomato 两个非空 host
  const row2 = list.rows.find(r => r.id === r2);
  assert.equal(row2.card_count, 0);
  assert.equal(row2.sample_count, 0);
  assert.equal(row2.card_no_first, null);
  assert.equal(row2.card_no_last, null);
  assert.equal(row2.sampled_count, 0);

  // q 模糊：单号 / 备注 / 寄件人（LIKE 对 ASCII 不区分大小写）
  assert.equal((await app.inject({ url: '/api/fta/ledger?q=TRK', headers: H })).json().total, 1);
  assert.equal((await app.inject({ url: `/api/fta/ledger?q=${enc('第一批')}`, headers: H })).json().rows[0].id, r1);
  assert.equal((await app.inject({ url: '/api/fta/ledger?q=ali', headers: H })).json().rows[0].id, r3);
  // country / year 精确
  assert.equal((await app.inject({ url: '/api/fta/ledger?country=PK', headers: H })).json().total, 2);
  const y25 = (await app.inject({ url: '/api/fta/ledger?year=2025', headers: H })).json();
  assert.equal(y25.total, 2);
  assert.deepEqual(y25.rows.map(r => r.id), [r3, r2]);
  // 分页：total 不随 limit/offset 变
  const p1 = (await app.inject({ url: '/api/fta/ledger?limit=2&offset=0', headers: H })).json();
  assert.deepEqual(p1.rows.map(r => r.id), [r3, r2]);
  assert.equal(p1.total, 4);
  const p2 = (await app.inject({ url: '/api/fta/ledger?limit=2&offset=2', headers: H })).json();
  assert.deepEqual(p2.rows.map(r => r.id), [r1, r4]);
  await app.close();
});

test('PUT returns：admin/editor 可改 + 审计、operator 403、白名单外不动、非法 quantity 忽略、404', async () => {
  const { app, H } = await boot();
  const r1 = mkReturn({ return_date: '2024-03-01', return_year: '2024', sender: '旧名', quantity: 2, country: 'PK', note: '原始备注' });

  // 合法更新：trim、空串归 null、quantity 字符串转数字；白名单外字段不动
  const upd = await app.inject({ method: 'PUT', url: `/api/fta/returns/${r1}`, headers: H,
    payload: { sender: '  新名  ', tracking_no: 'NEW-1', note: '', quantity: '7', country: 'TH',
               return_year: '1999', batch_id: 'hack', created_by: 'hack', id: 'hack' } });
  assert.equal(upd.statusCode, 200);
  const after = upd.json().return;
  assert.equal(after.sender, '新名');
  assert.equal(after.tracking_no, 'NEW-1');
  assert.equal(after.note, null);           // 空串归 null
  assert.equal(after.quantity, 7);          // '7' → 7
  assert.equal(after.country, 'TH');
  assert.equal(after.return_year, '2024');  // 白名单外不改
  assert.equal(after.batch_id, null);
  assert.equal(after.created_by, 'seed');
  assert.equal(get('SELECT id i FROM fta_return WHERE id=?', ['hack']), undefined);

  // quantity 非法（非数字/负数/空串）→ 忽略该项不强转
  for (const bad of ['abc', -5, '']) {
    const before = get('SELECT quantity q FROM fta_return WHERE id=?', [r1]).q;
    await app.inject({ method: 'PUT', url: `/api/fta/returns/${r1}`, headers: H, payload: { quantity: bad } });
    assert.equal(get('SELECT quantity q FROM fta_return WHERE id=?', [r1]).q, before, `quantity=${JSON.stringify(bad)} 不应被写入`);
  }

  // 权限：operator 403、editor 200
  const opTok = await makeUserAndToken(app, { username: 'op1', password: 'p', role: 'operator' });
  assert.equal((await app.inject({ method: 'PUT', url: `/api/fta/returns/${r1}`, headers: { authorization: `Bearer ${opTok}`, 'content-type': 'application/json' }, payload: { sender: 'x' } })).statusCode, 403);
  const edTok = await makeUserAndToken(app, { username: 'ed1', password: 'p', role: 'editor' });
  const ed = await app.inject({ method: 'PUT', url: `/api/fta/returns/${r1}`, headers: { authorization: `Bearer ${edTok}`, 'content-type': 'application/json' }, payload: { sender: '编辑者改' } });
  assert.equal(ed.statusCode, 200);
  assert.equal(ed.json().return.sender, '编辑者改');

  // 未登录 401；不存在的 id 404
  assert.equal((await app.inject({ method: 'PUT', url: `/api/fta/returns/${r1}`, headers: { 'content-type': 'application/json' }, payload: { sender: 'x' } })).statusCode, 401);
  assert.equal((await app.inject({ method: 'PUT', url: `/api/fta/returns/${uuid()}`, headers: H, payload: { sender: 'x' } })).statusCode, 404);

  // 审计：fta_return UPDATE 落 audit_log，after 记录本次写入字段
  const audit = all(`SELECT after_json FROM audit_log WHERE table_name='fta_return' AND action='UPDATE' AND record_id=? ORDER BY rowid`, [r1]);
  assert.ok(audit.length >= 2);
  const lastAfter = JSON.parse(audit[audit.length - 1].after_json);
  assert.equal(lastAfter.sender, '编辑者改');
  await app.close();
});

test('POST returns：手动补录历史收样（不分配编号）+ 编号段挂卡（未挂的挂上、已挂的跳过）+ 校验负例', async () => {
  const { app, H } = await boot();
  // 既有卡：两张未挂流水、一张已挂在别的流水上
  mkCard('BX-2019-01', null, '2019');
  mkCard('BX-2019-02', null, '2019');
  mkCard('BX-2019-03', mkReturn({ return_year: '2019', country: 'TH' }), '2019');
  const add = await app.inject({ method: 'POST', url: '/api/fta/returns', headers: H, payload: {
    return_year: '2019', country: 'TH', return_date: '2019-08-01', sender: '老张', quantity: 40,
    courier: 'dhl', tracking_no: 'H9', note: '历史补录', card_no_first: 'BX-2019-01', card_no_last: 'BX-2019-03',
  } });
  assert.equal(add.statusCode, 200);
  const { id, linked_cards, skipped_cards } = add.json();
  assert.equal(linked_cards, 2);   // 未挂的 01/02 挂上
  assert.equal(skipped_cards, 1);  // 已挂的 03 跳过
  // 台账聚合真实生效：卡数 2、编号段取挂上的首末卡号；按备注 q 能搜到
  const row = (await app.inject({ url: '/api/fta/ledger', headers: H })).json().rows.find((r) => r.id === id);
  assert.equal(row.return_year, '2019');
  assert.equal(row.card_count, 2);
  assert.equal(row.card_no_first, 'BX-2019-01');
  assert.equal(row.card_no_last, 'BX-2019-02');
  assert.equal((await app.inject({ url: `/api/fta/ledger?q=${enc('历史补录')}`, headers: H })).json().rows[0].id, id);
  // 样品/卡未被改动：没有新建样品（补录不建样）
  assert.equal(get("SELECT COUNT(*) c FROM fta_sample WHERE sample_no LIKE 'BX-%'").c, 0);
  // 校验负例：年份非 4 位 / 缺地区 / 只填一个卡号 / 首卡号大于末卡号
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/returns', headers: H, payload: { return_year: '19', country: 'TH' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/returns', headers: H, payload: { return_year: '2019' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/returns', headers: H, payload: { return_year: '2019', country: 'TH', card_no_first: 'A' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/returns', headers: H, payload: { return_year: '2019', country: 'TH', card_no_first: 'Z', card_no_last: 'A' } })).statusCode, 400);
  // viewer 只读 403
  const viewerToken = await makeUserAndToken(app, { username: 'ret-viewer', password: 'viewer123', role: 'viewer' });
  assert.equal((await app.inject({ method: 'POST', url: '/api/fta/returns', headers: { authorization: `Bearer ${viewerToken}`, 'content-type': 'application/json' }, payload: { return_year: '2019', country: 'TH' } })).statusCode, 403);
  await app.close();
});

test('domain：新建默认 isolate、显式 fta_dna、子级强制继承、跨域 400、PATCH 不可改 domain、?domain= 过滤', async () => {
  const { app, H } = await boot();
  // 默认 isolate
  const isoDev = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: '菌冰箱' } })).json();
  assert.equal(isoDev.domain, 'isolate');
  assert.equal(get('SELECT domain d FROM storage_node WHERE id=?', [isoDev.id]).d, 'isolate');
  // 显式 fta_dna
  const dnaDev = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: 'DNA冰柜', domain: 'fta_dna' } })).json();
  assert.equal(dnaDev.domain, 'fta_dna');
  // 白名单外 domain → 400；不存在的 parent → 400
  assert.equal((await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: 'X', domain: 'xxx' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'box', parent_id: 'nope' } })).statusCode, 400);

  // 子级强制继承父域：不传 → 继承；显式传不同域 → 400
  const dnaBox = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'box', parent_id: dnaDev.id, name: 'DNA盒1', meta: { rows: 1, cols: 2 } } })).json();
  assert.equal(dnaBox.domain, 'fta_dna');
  const cross = await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'box', parent_id: dnaDev.id, name: 'DNA盒2', domain: 'isolate' } });
  assert.equal(cross.statusCode, 400);
  assert.match(cross.json().error, /子节点归属域必须与上级一致/);
  const isoBox = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'box', parent_id: isoDev.id, name: '菌盒1', domain: 'isolate' } })).json();
  assert.equal(isoBox.domain, 'isolate');
  // 盒的自动孔位继承盒的 domain
  assert.equal(get('SELECT domain d FROM storage_node WHERE parent_id=? AND name=?', [dnaBox.id, 'A1']).d, 'fta_dna');
  // 层节点继承设备 domain
  await app.inject({ method: 'POST', url: `/api/locations/${dnaDev.id}/levels`, headers: H, payload: { count: 1, doubleDoor: false } });
  assert.equal(get("SELECT domain d FROM storage_node WHERE parent_id=? AND kind='level'", [dnaDev.id]).d, 'fta_dna');

  // PATCH：跨域移动 400；同域移动 OK；domain 不在白名单 → 传了也不改
  const dnaDev2 = (await app.inject({ method: 'POST', url: '/api/locations', headers: H, payload: { kind: 'device', name: 'DNA冰柜2', domain: 'fta_dna' } })).json();
  const crossMove = await app.inject({ method: 'PATCH', url: `/api/locations/${dnaBox.id}`, headers: H, payload: { parent_id: isoDev.id } });
  assert.equal(crossMove.statusCode, 400);
  assert.match(crossMove.json().error, /子节点归属域必须与上级一致/);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/locations/${dnaBox.id}`, headers: H, payload: { parent_id: dnaDev2.id } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/locations/${dnaBox.id}`, headers: H, payload: { domain: 'isolate' } })).statusCode, 200);
  assert.equal(get('SELECT domain d FROM storage_node WHERE id=?', [dnaBox.id]).d, 'fta_dna');

  // ?domain= 过滤：root 列表、grid 瓦片、全量列表、存储总览；白名单外忽略=全部
  const rootsFta = (await app.inject({ url: '/api/locations?root=1&domain=fta_dna', headers: H })).json();
  assert.deepEqual(rootsFta.rows.map(r => r.id).sort(), [dnaDev.id, dnaDev2.id].sort());
  const rootsIso = (await app.inject({ url: '/api/locations?root=1&domain=isolate', headers: H })).json();
  assert.deepEqual(rootsIso.rows.map(r => r.id), [isoDev.id]);
  const gridFta = (await app.inject({ url: '/api/locations/grid?domain=fta_dna', headers: H })).json();
  assert.deepEqual(gridFta.tiles.map(t => t.id).sort(), [dnaDev.id, dnaDev2.id].sort());
  const allFta = (await app.inject({ url: '/api/locations?domain=fta_dna', headers: H })).json();
  assert.ok(allFta.rows.length > 0 && allFta.rows.every(r => r.domain === 'fta_dna'));
  assert.ok(allFta.rows.some(r => r.id === dnaBox.id));
  const everything = (await app.inject({ url: '/api/locations', headers: H })).json();
  assert.equal((await app.inject({ url: '/api/locations?domain=bogus', headers: H })).json().rows.length, everything.rows.length);
  // 存储总览按 domain 过滤设备（子树随父跟随）
  const ovIso = (await app.inject({ url: '/api/storage/overview?domain=isolate', headers: H })).json();
  assert.deepEqual(ovIso.tree.map(t => t.device.id), [isoDev.id]);
  const ovFta = (await app.inject({ url: '/api/storage/overview?domain=fta_dna', headers: H })).json();
  assert.deepEqual(ovFta.tree.map(t => t.device.id).sort(), [dnaDev.id, dnaDev2.id].sort());
  await app.close();
});

test('domain 迁移：存量 NULL → isolate（幂等 UPDATE）', async () => {
  const { app, H } = await boot();
  // 直接插一条不带 domain 的存量节点（模拟升级前数据）
  const legacyId = uuid();
  run('INSERT INTO storage_node (id, kind, name) VALUES (?,?,?)', [legacyId, 'device', '老冰箱']);
  assert.equal(get('SELECT domain d FROM storage_node WHERE id=?', [legacyId]).d, null);
  // 重跑迁移 → 存量归菌域
  const { runMigrations } = await import('../src/db/schema.js');
  runMigrations();
  assert.equal(get('SELECT domain d FROM storage_node WHERE id=?', [legacyId]).d, 'isolate');
  await app.close();
});
