// v1.30.7 回归测试：① Excel 导入经纬度保护与异常总数（P1-10 / P2-13）
// ② 扫码与冻存盒：服务端精确查盒/分页（P1-11 / P1-12）、盒编码与行列校验（P1-13 / N1）、建盒事务与审计（P2-11）
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

async function excelSetup() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const excelRoutes = (await import('../src/routes/excel.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(ftaRoutes); await f.register(excelRoutes);
  });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const imp = (rows) => app.inject({
    method: 'POST', url: '/api/excel/import', headers: H, payload: { target: 'fta_sample', mapping: {}, rows },
  });
  const sampleOf = async (no) => (await app.inject({ url: `/api/fta/samples?q=${no}`, headers: H })).json().rows.find(r => r.sample_no === no);
  return { app, H, imp, sampleOf };
}

test('v1.30.7 P1-10：非法经纬度「已忽略」不再覆盖已有正确坐标；合法纠错/空值/部分列/新记录/重复导入均正确', async () => {
  const { imp, sampleOf } = await excelSetup();
  // 先建一条坐标正确的已有记录
  let r = await imp([{ 样品编号: 'GEO-1', 寄主: 'K', 经度: '103.5', 纬度: '29.3', 采集年: '2024' }]);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().updated, 1);
  let s = await sampleOf('GEO-1');
  assert.equal(s.latitude, 29.3); assert.equal(s.longitude, 103.5);

  // 1) 已有记录 + 非法纬度（与原审计复现一致：123.5 超范围），合法经度与寄主仍正常更新
  r = await imp([{ 样品编号: 'GEO-1', 寄主: 'K-new', 经度: '103.6', 纬度: '123.5' }]);
  let j = r.json();
  assert.equal(r.statusCode, 200);
  assert.equal(j.updated, 1);
  assert.equal(j.gpsRejected.length, 1);
  assert.equal(j.gpsRejected[0].field, 'latitude');
  assert.equal(j.gpsRejected[0].reason, 'out_of_range');
  assert.equal(j.gpsRejectedTotal, 1);
  s = await sampleOf('GEO-1');
  assert.equal(s.latitude, 29.3, '被忽略的非法纬度不得把原正确纬度写成 NULL');
  assert.equal(s.longitude, 103.6, '同行的合法经度照常更新');
  assert.equal(s.host, 'K-new');

  // 2) 非数字值同样不覆盖
  r = await imp([{ 样品编号: 'GEO-1', 经度: 'Unknown', 纬度: 'abc' }]);
  j = r.json();
  assert.equal(j.gpsRejected.length, 2);
  assert.ok(j.gpsRejected.every(g => g.reason === 'not_number'));
  assert.ok(j.warnings.some(w => /不是数字/.test(w)));
  s = await sampleOf('GEO-1');
  assert.equal(s.latitude, 29.3); assert.equal(s.longitude, 103.6);

  // 3) 合法纠错覆盖
  r = await imp([{ 样品编号: 'GEO-1', 经度: '104.1', 纬度: '30.1' }]);
  j = r.json();
  assert.deepEqual(j.gpsRejected, []);
  assert.deepEqual(j.warnings, []);
  s = await sampleOf('GEO-1');
  assert.equal(s.latitude, 30.1); assert.equal(s.longitude, 104.1);

  // 4) 空值列不覆盖；部分列导入只改提供列
  r = await imp([{ 样品编号: 'GEO-1', 寄主: 'K2', 纬度: '', 经度: '' }]);
  assert.equal(r.json().gpsRejected.length, 0);
  s = await sampleOf('GEO-1');
  assert.equal(s.latitude, 30.1); assert.equal(s.longitude, 104.1); assert.equal(s.host, 'K2');
  r = await imp([{ 样品编号: 'GEO-1', 品种: 'V1' }]);
  s = await sampleOf('GEO-1');
  assert.equal(s.latitude, 30.1); assert.equal(s.longitude, 104.1); assert.equal(s.variety, 'V1');

  // 5) 新记录 + 非法值：可创建，坐标保持 NULL，仍回显被拒明细
  r = await imp([{ 样品编号: 'GEO-NEW-BAD', 经度: '103.5', 纬度: '999' }]);
  j = r.json();
  assert.equal(j.updated, 1);
  assert.equal(j.gpsRejected.length, 1);
  s = await sampleOf('GEO-NEW-BAD');
  assert.equal(s.latitude, null); assert.equal(s.longitude, 103.5);

  // 6) 新记录 + 合法值
  r = await imp([{ 样品编号: 'GEO-NEW-OK', 经度: '103.5', 纬度: '29.3' }]);
  assert.deepEqual(r.json().gpsRejected, []);
  s = await sampleOf('GEO-NEW-OK');
  assert.equal(s.latitude, 29.3); assert.equal(s.longitude, 103.5);

  // 7) 重复导入非法值：已有正确坐标仍不被破坏
  r = await imp([{ 样品编号: 'GEO-NEW-OK', 经度: '103.5', 纬度: '999' }]);
  assert.equal(r.json().gpsRejected.length, 1);
  s = await sampleOf('GEO-NEW-OK');
  assert.equal(s.latitude, 29.3); assert.equal(s.longitude, 103.5);
});

test('v1.30.7 P2-13：异常坐标全量返回并带总数；非数字进 warnings；errors 带 total/truncated', async () => {
  const { imp, sampleOf } = await excelSetup();
  // 先放一条有正确坐标的记录，后续非法导入不得破坏
  await imp([{ 样品编号: 'BATCH-ANCHOR', 经度: '103.5', 纬度: '29.3' }]);

  // 63 条超范围纬度
  const rows63 = Array.from({ length: 63 }, (_, i) => ({ 样品编号: `B-${i + 1}`, 经度: '103', 纬度: '123.5' }));
  let r = await imp(rows63);
  let j = r.json();
  assert.equal(j.updated, 63);
  assert.equal(j.gpsRejectedTotal, 63);
  assert.equal(j.gpsRejected.length, 63, '不再截断到 50 条');
  assert.equal(j.gpsRejected[62].rowNo, 64);
  assert.equal(j.gpsRejected[62].sampleNo, 'B-63');
  assert.ok(j.warnings.some(w => /63 行/.test(w) && /填反/.test(w)));
  assert.equal((await sampleOf('B-63')).latitude, null);

  // 55 条非数字经度：同样全量 + 进入 warnings（不误报填反）
  const rows55 = Array.from({ length: 55 }, (_, i) => ({ 样品编号: `N-${i + 1}`, 经度: 'Unknown', 纬度: '22.5' }));
  r = await imp(rows55);
  j = r.json();
  assert.equal(j.gpsRejectedTotal, 55);
  assert.equal(j.gpsRejected.length, 55);
  assert.equal(j.gpsRejected[54].sampleNo, 'N-55');
  const notNumWarn = j.warnings.find(w => /不是数字/.test(w));
  assert.ok(notNumWarn, '非数字必须进 warnings');
  assert.match(notNumWarn, /55 个/);
  assert.ok(j.warnings.every(w => !/填反/.test(w)), '非数字不报填反');
  assert.equal((await sampleOf('N-55')).longitude, null);

  // errors：空样品编号 60 行 → 只列前 50 条，但给出总数与截断标志
  const badRows = Array.from({ length: 60 }, () => ({ 样品编号: '', 寄主: 'x' }));
  r = await imp(badRows);
  j = r.json();
  assert.equal(j.errors.length, 50);
  assert.equal(j.errorsTotal, 60);
  assert.equal(j.errorsTruncated, true);

  // 未截断时 truncated=false
  r = await imp([{ 样品编号: '', 寄主: 'x' }]);
  j = r.json();
  assert.equal(j.errors.length, 1);
  assert.equal(j.errorsTotal, 1);
  assert.equal(j.errorsTruncated, false);
});

// ---------- 批次 ②：扫码与冻存盒（服务端） ----------

async function storageSetup() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locationRoutes = (await import('../src/routes/locations.js')).default;
  const storageRoutes = (await import('../src/routes/storage.js')).default;
  const isolateRoutes = (await import('../src/routes/isolates.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(locationRoutes);
    await f.register(storageRoutes); await f.register(isolateRoutes);
  });
  const adminTok = await makeUserAndToken(app, { username: 'admin' });
  const opTok = await makeUserAndToken(app, { username: 'op1', role: 'operator' });
  const H = { authorization: `Bearer ${adminTok}`, 'content-type': 'application/json' };
  const OH = { authorization: `Bearer ${opTok}`, 'content-type': 'application/json' };
  const postLoc = (payload, headers = H) => app.inject({ method: 'POST', url: '/api/locations', headers, payload });
  const patchLoc = (id, payload, headers = H) => app.inject({ method: 'PATCH', url: `/api/locations/${id}`, headers, payload });
  const boxes = async (url, headers = H) => {
    const r = await app.inject({ url, headers });
    return { status: r.statusCode, body: r.json() };
  };
  return { app, H, OH, postLoc, patchLoc, boxes };
}

test('v1.30.7 P1-12/P1-11：服务端精确查盒（code/exact=1）、501+ 盒命中尾部、相似编码不误中、精确优先、分页与 ids 兼容、trail', async () => {
  const { app, H, OH, postLoc, boxes } = await storageSetup();
  const { run, tx } = await import('../src/db/connection.js');
  const dev = (await postLoc({ kind: 'device', name: '液氮罐A' })).json().id;
  const lv = (await postLoc({ kind: 'level', parent_id: dev, name: '1层', code: '1F' })).json().id;
  const tail = await postLoc({ kind: 'box', parent_id: dev, name: '尾部盒', code: 'HAAS0501', meta: { rows: 2, cols: 2 } });
  assert.equal(tail.statusCode, 200);
  const tailId = tail.json().id;
  assert.equal(tail.json().generated, 4);

  // 501+ 模拟盒：直接写库（批量 505 个），其中尾号盒在列表里位于 500 名之后
  tx((h) => {
    for (let i = 1; i <= 505; i++) {
      const n = String(i).padStart(4, '0');
      h.run('INSERT INTO storage_node (id,parent_id,kind,name,code,domain) VALUES (?,?,?,?,?,?)',
        [`bulk-${i}`, dev, 'box', `批量盒${n}`, `BULK-${n}`, 'isolate']);
    }
  });
  // 相似编码 / 同名与编码交叉
  const simA = (await postLoc({ kind: 'box', parent_id: dev, name: 'SIM盒A', code: 'SIM-001' })).json().id;
  const simB = (await postLoc({ kind: 'box', parent_id: dev, name: 'SIM盒B', code: 'SIM-001A' })).json().id;
  const simC = (await postLoc({ kind: 'box', parent_id: dev, name: 'SIM-001其它', code: 'SIMB-9' })).json().id;
  const nameHit = (await postLoc({ kind: 'box', parent_id: dev, name: 'HAAS0501', code: 'OTHER-9' })).json().id;
  const lvBox = (await postLoc({ kind: 'box', parent_id: lv, name: '层盒', code: 'LV-1' })).json().id;
  // 存量重复编码（历史数据直接入库）
  run('INSERT INTO storage_node (id,parent_id,kind,name,code,domain) VALUES (?,?,?,?,?,?)', ['leg-1', dev, 'box', '旧盒1', 'LEG-1', 'isolate']);
  run('INSERT INTO storage_node (id,parent_id,kind,name,code,domain) VALUES (?,?,?,?,?,?)', ['leg-2', dev, 'box', '旧盒2', 'LEG-1', 'isolate']);
  // 跨域同码
  const ftaDev = (await postLoc({ kind: 'device', name: 'FTA柜', domain: 'fta_dna' })).json().id;
  const ftaBox = await postLoc({ kind: 'box', parent_id: ftaDev, name: 'FTA盒', code: 'HAAS0501', domain: 'fta_dna' });
  assert.equal(ftaBox.statusCode, 200);
  const ftaBoxId = ftaBox.json().id;

  // 1) 501+ 盒中精确命中尾部盒（code= 与 exact=1 两种写法；大小写/前后空格不敏感）
  let r = await boxes('/api/storage/boxes?domain=isolate&code=BULK-0505');
  assert.equal(r.status, 200);
  assert.equal(r.body.rows.length, 1);
  assert.equal(r.body.rows[0].id, 'bulk-505');
  assert.equal(r.body.total, 1);
  r = await boxes(`/api/storage/boxes?domain=isolate&exact=1&q=${encodeURIComponent('  bulk-0505  ')}`);
  assert.equal(r.body.rows.length, 1);
  assert.equal(r.body.rows[0].id, 'bulk-505');
  assert.equal(r.body.rows[0].path, '液氮罐A');
  assert.equal(r.body.rows[0].device, '液氮罐A');
  assert.equal(r.body.rows[0].level, '');

  // 2) 相似编码不误中：精确只命中完全一致（编码或盒名）
  r = await boxes(`/api/storage/boxes?domain=isolate&code=${encodeURIComponent(' sim-001 ')}`);
  assert.equal(r.body.total, 1);
  assert.equal(r.body.rows[0].id, simA);
  r = await boxes('/api/storage/boxes?domain=isolate&code=SIM-001');
  assert.deepEqual(r.body.rows.map(x => x.id), [simA]);

  // 3) 模糊搜索保留且提供精确优先排序（精确命中排前）
  r = await boxes('/api/storage/boxes?domain=isolate&q=SIM-001');
  assert.equal(r.body.total, 3);
  assert.deepEqual(new Set(r.body.rows.map(x => x.id)), new Set([simA, simB, simC]));
  assert.equal(r.body.rows[0].id, simA, '精确命中（编码或名称完全一致）应排在模糊结果最前');
  assert.equal(r.body.rows[0].level, '');
  assert.equal(r.body.rows[0].totalSlots, 0);

  // 4) 同名/同码或存量重复编码会返回多条，交给前端候选核对
  r = await boxes('/api/storage/boxes?domain=isolate&code=HAAS0501');
  assert.equal(r.body.total, 2);
  assert.deepEqual(new Set(r.body.rows.map(x => x.id)), new Set([tailId, nameHit]));
  const tailRow = r.body.rows.find(x => x.id === tailId);
  assert.equal(tailRow.totalSlots, 4);
  assert.equal(tailRow.occupied, 0);
  assert.equal(tailRow.rows, 2);
  assert.equal(tailRow.cols, 2);
  assert.deepEqual(tailRow.trail.map(t => t.id), [dev, tailId]);
  assert.deepEqual(tailRow.trail.map(t => t.name), ['液氮罐A', '尾部盒']);
  r = await boxes('/api/storage/boxes?domain=isolate&code=LEG-1');
  assert.equal(r.body.total, 2);
  assert.deepEqual(new Set(r.body.rows.map(x => x.id)), new Set(['leg-1', 'leg-2']));

  // 5) 层内盒 path / trail / level
  r = await boxes('/api/storage/boxes?domain=isolate&code=LV-1');
  assert.equal(r.body.rows.length, 1);
  assert.equal(r.body.rows[0].device, '液氮罐A');
  assert.equal(r.body.rows[0].level, '1层');
  assert.equal(r.body.rows[0].path, '液氮罐A / 1层');
  assert.deepEqual(r.body.rows[0].trail.map(t => t.name), ['液氮罐A', '1层', '层盒']);

  // 6) 域隔离：admin 显式 fta_dna 只返回 FTA 域；operator 固定菌域且显式 fta_dna 403
  r = await boxes('/api/storage/boxes?domain=fta_dna&code=HAAS0501');
  assert.equal(r.body.total, 1);
  assert.equal(r.body.rows[0].id, ftaBoxId);
  r = await boxes('/api/storage/boxes?domain=isolate&code=HAAS0501&limit=100');
  assert.ok(r.body.rows.every(x => x.id !== ftaBoxId));
  r = await boxes('/api/storage/boxes?domain=fta_dna', OH);
  assert.equal(r.status, 403);
  r = await boxes('/api/storage/boxes?code=HAAS0501', OH);
  assert.equal(r.body.rows.length, 2);
  assert.ok(r.body.rows.every(x => x.id !== ftaBoxId), 'operator 默认只看菌域');

  // 7) 分页：逐页不重不漏，合计等于 total；上限仍为 500
  let offset = 0; const seen = new Set(); let total = 0; let pages = 0;
  for (;;) {
    r = await boxes(`/api/storage/boxes?domain=isolate&limit=100&offset=${offset}`);
    assert.equal(r.body.limit, 100);
    assert.equal(r.body.offset, offset);
    total = r.body.total;
    if (!r.body.rows.length) break;
    for (const row of r.body.rows) seen.add(row.id);
    offset += 100; pages++;
    assert.ok(pages < 20);
  }
  assert.ok(total > 500, `应超过 500 个盒（实际 ${total}）`);
  assert.equal(seen.size, total, '分页不重不漏');
  assert.ok(seen.has('bulk-505') && seen.has(tailId) && seen.has(ftaBoxId) === false);
  r = await boxes('/api/storage/boxes?domain=isolate&limit=999');
  assert.equal(r.body.limit, 500);
  assert.equal(r.body.rows.length, 500);
  r = await boxes('/api/storage/boxes?domain=isolate&limit=0');
  assert.equal(r.body.limit, 100);

  // 8) ids= 精确查询兼容：不受 limit 截断影响
  r = await boxes(`/api/storage/boxes?ids=bulk-505,${tailId}&limit=1`);
  assert.equal(r.body.rows.length, 2);
  assert.deepEqual(new Set(r.body.rows.map(x => x.id)), new Set(['bulk-505', tailId]));
  assert.equal(r.body.limit, 2);
  r = await boxes(`/api/storage/boxes?ids=no-such,${simA}`);
  assert.deepEqual(r.body.rows.map(x => x.id), [simA]);

  // 9) /api/locations flat 列表补 total/limit/offset；root/parent 分支保持原样
  let loc = await app.inject({ url: '/api/locations?domain=isolate&kind=box&limit=2&offset=1', headers: H });
  let lj = loc.json();
  assert.equal(lj.rows.length, 2);
  assert.equal(lj.limit, 2);
  assert.equal(lj.offset, 1);
  assert.equal(lj.total, total);
  loc = await app.inject({ url: '/api/locations?parent=' + dev, headers: H });
  assert.ok(Array.isArray(loc.json().rows));
  assert.equal(loc.json().total, undefined, 'parent 分支响应结构不变');
});

test('v1.30.7 P1-11：/api/isolates exact=1 只按菌株号完全相等匹配（trim、不区分大小写），默认模糊搜索兼容', async () => {
  const { app, H } = await storageSetup();
  const mk = (payload) => app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload });
  for (const iso of [
    { isolate_no: 'PLB-001' }, { isolate_no: 'plb-001' }, { isolate_no: 'PLB-0010' },
    { isolate_no: 'PLB-001-1' }, { isolate_no: 'OTHER-1', region: 'PLB-001', source_org: 'PLB-001-ORG' },
  ]) {
    const r = await mk(iso);
    assert.equal(r.statusCode, 200);
  }
  const search = async (qs) => (await app.inject({ url: `/api/isolates?${qs}`, headers: H })).json();
  // 精确命中：大小写变体都算精确（返回 2 条 → 前端走候选核对），不误中相似号/地区/来源单位
  let j = await search('q=PLB-001&exact=1');
  assert.deepEqual(new Set(j.rows.map(x => x.isolate_no)), new Set(['PLB-001', 'plb-001']));
  assert.equal(j.rows.length, 2);
  j = await search(`q=${encodeURIComponent('  plb-001  ')}&exact=1`);
  assert.deepEqual(new Set(j.rows.map(x => x.isolate_no)), new Set(['PLB-001', 'plb-001']));
  j = await search('q=PLB-001&exact=true');
  assert.equal(j.rows.length, 2);
  j = await search('q=PLB-0010&exact=1');
  assert.deepEqual(j.rows.map(x => x.isolate_no), ['PLB-0010']);
  j = await search('q=NO-SUCH&exact=1');
  assert.equal(j.rows.length, 0);
  assert.equal(j.total, 0);
  // 默认（不带 exact）：仍是 LIKE 模糊于 isolate_no / region / source_org，向后兼容
  j = await search('q=PLB-001');
  const nums = new Set(j.rows.map(x => x.isolate_no));
  assert.ok(nums.has('PLB-001') && nums.has('PLB-0010') && nums.has('PLB-001-1') && nums.has('OTHER-1'));
  assert.ok(j.total >= 4);
});

test('v1.30.7 P1-13/N1：建盒/改盒编码同域不区分大小写查重、行列范围校验、跨域同码、空编码跳过；P2-11 建盒/放回同事务回滚与 operator 审计', async () => {
  const { app, H, OH, postLoc, patchLoc, boxes } = await storageSetup();
  const { run, get, all, exec } = await import('../src/db/connection.js');
  const countBoxes = () => get("SELECT COUNT(*) c FROM storage_node WHERE kind='box'").c;
  const slotsOf = (id) => all("SELECT name FROM storage_node WHERE parent_id=? AND kind='slot' ORDER BY name", [id]).map(x => x.name);
  const dev = (await postLoc({ kind: 'device', name: '设备A' })).json().id;
  const lv = (await postLoc({ kind: 'level', parent_id: dev, name: '1层', code: '1F' })).json().id;

  // 1) POST 建盒：参数校验
  for (const meta of [{ rows: 0, cols: 2 }, { rows: 27, cols: 2 }, { rows: 2, cols: 61 }, { rows: 2.5, cols: 2 }, { rows: 'x', cols: 2 }]) {
    const r = await postLoc({ kind: 'box', parent_id: dev, name: '坏盒', code: 'BAD-META', meta });
    assert.equal(r.statusCode, 400);
    assert.match(r.json().error, /行数\/列数需为正整数/);
  }
  assert.equal(countBoxes(), 0, '校验失败不得落库');

  const b1 = await postLoc({ kind: 'box', parent_id: dev, name: '盒一', code: 'HAAS0100', meta: { rows: 2, cols: 3 } });
  assert.equal(b1.statusCode, 200);
  assert.equal(b1.json().generated, 6);
  assert.deepEqual(slotsOf(b1.json().id), ['A1', 'A2', 'A3', 'B1', 'B2', 'B3']);

  // 2) POST 同域重复编码（大小写变体 / 前后空格）→ 400，且不留半成品
  for (const code of ['haas0100', ' HAAS0100 ', 'HaAs0100']) {
    const before = countBoxes();
    const r = await postLoc({ kind: 'box', parent_id: dev, name: '重复盒', code });
    assert.equal(r.statusCode, 400);
    assert.match(r.json().error, /已被冻存盒「盒一」使用/);
    assert.equal(countBoxes(), before);
  }

  // 3) PATCH 改编码查重：与 POST 同口径（排除自身）
  const b2 = (await postLoc({ kind: 'box', parent_id: dev, name: '盒二', code: 'HAAS0101', meta: { rows: 2, cols: 2 } })).json().id;
  let r = await patchLoc(b2, { code: 'haas0100' });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /已被冻存盒「盒一」使用/);
  assert.equal(get('SELECT code FROM storage_node WHERE id=?', [b2]).code, 'HAAS0101');
  // 排除自身：仅改自身大小写 / 前后空格允许
  r = await patchLoc(b2, { code: 'haas0101' });
  assert.equal(r.statusCode, 200);
  assert.equal(get('SELECT code FROM storage_node WHERE id=?', [b2]).code, 'haas0101');
  r = await patchLoc(b2, { code: '  haas0101  ' });
  assert.equal(r.statusCode, 200);
  // 存量带空格的编码也不能被新盒重复使用
  r = await postLoc({ kind: 'box', parent_id: dev, name: '新重复', code: 'HAAS0101' });
  assert.equal(r.statusCode, 400);
  // 盒看起来仍然能被精确查盒按 trim 命中
  let q = await boxes('/api/storage/boxes?domain=isolate&code=HAAS0101');
  assert.deepEqual(q.body.rows.map(x => x.id), [b2]);

  // 4) 清空编码跳过查重；无编码盒可并存
  r = await patchLoc(b2, { code: '' });
  assert.equal(r.statusCode, 200);
  r = await postLoc({ kind: 'box', parent_id: dev, name: '盒三', code: 'HAAS0101' });
  assert.equal(r.statusCode, 200);
  const b3 = r.json().id;
  assert.equal(r.json().generated, 0);
  const n1 = await postLoc({ kind: 'box', parent_id: dev, name: '无码盒1' });
  const n2 = await postLoc({ kind: 'box', parent_id: dev, name: '无码盒2' });
  assert.equal(n1.statusCode, 200); assert.equal(n2.statusCode, 200);
  r = await patchLoc(n1.json().id, { name: '无码盒1改' });
  assert.equal(r.statusCode, 200);
  r = await patchLoc(n1.json().id, { code: null });
  assert.equal(r.statusCode, 200);

  // 5) 跨域同码允许（不同归属域互不冲突）
  const ftaDev = (await postLoc({ kind: 'device', name: 'FTA设备', domain: 'fta_dna' })).json().id;
  r = await postLoc({ kind: 'box', parent_id: ftaDev, name: 'FTA盒', code: 'haas0100' });
  assert.equal(r.statusCode, 200);

  // 6) PATCH 行列范围校验（合并后）；不合法不落库
  const b1Id = b1.json().id;
  for (const meta of [{ rows: 0 }, { cols: 61 }, { rows: 27 }, { rows: 1.5, cols: 2 }, { cols: 'x' }]) {
    r = await patchLoc(b1Id, { meta });
    assert.equal(r.statusCode, 400);
    assert.match(r.json().error, /行数\/列数需为正整数/);
  }
  assert.equal(get('SELECT meta_json FROM storage_node WHERE id=?', [b1Id]).meta_json, JSON.stringify({ rows: 2, cols: 3 }));
  assert.equal(slotsOf(b1Id).length, 6);
  // 合法改行列：幂等补齐新孔位（不删旧孔）
  r = await patchLoc(b1Id, { meta: { rows: 3, cols: 2 } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().generatedSlots, 2);
  assert.equal(get('SELECT meta_json FROM storage_node WHERE id=?', [b1Id]).meta_json, JSON.stringify({ rows: 3, cols: 2 }));
  assert.deepEqual(slotsOf(b1Id), ['A1', 'A2', 'A3', 'B1', 'B2', 'B3', 'C1', 'C2']);
  r = await patchLoc(b1Id, { meta: { rows: 3, cols: 2 }, generate_slots: true });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().generatedSlots, 0);
  // 仅改名/编码（未给 rows/cols）不触发行列校验：历史脏盒（rows=0）仍可操作
  run('INSERT INTO storage_node (id,parent_id,kind,name,code,meta_json,domain) VALUES (?,?,?,?,?,?,?)',
    ['legacy-box-1', dev, 'box', '旧脏盒', 'OLD-1', JSON.stringify({ rows: 0, cols: 0 }), 'isolate']);
  r = await patchLoc('legacy-box-1', { name: '旧脏盒改名' });
  assert.equal(r.statusCode, 200);
  assert.equal(get('SELECT name FROM storage_node WHERE id=?', ['legacy-box-1']).name, '旧脏盒改名');
  r = await patchLoc('legacy-box-1', { code: 'OLD-1B' });
  assert.equal(r.statusCode, 200);
  assert.equal(get('SELECT code FROM storage_node WHERE id=?', ['legacy-box-1']).code, 'OLD-1B');

  // 7) P2-11 事务：POST 建盒中途生成孔位失败 → 整笔回滚，无盒/孔位/审计残留
  const auditCount = (action) => get('SELECT COUNT(*) c FROM audit_log WHERE table_name=? AND action=?', ['storage_node', action]).c;
  const auditBefore = auditCount('CREATE');
  const nodesBefore = get('SELECT COUNT(*) c FROM storage_node').c;
  exec("CREATE TRIGGER fail_slot_insert BEFORE INSERT ON storage_node WHEN NEW.kind='slot' BEGIN SELECT RAISE(ABORT, 'simulated slot failure'); END;");
  r = await postLoc({ kind: 'box', parent_id: dev, name: '操作员盒', code: 'OP-TX-1', meta: { rows: 2, cols: 2 } }, OH);
  assert.equal(r.statusCode, 500);
  assert.equal(get("SELECT id FROM storage_node WHERE code='OP-TX-1'"), undefined, '失败后不得残留盒记录');
  assert.equal(get('SELECT COUNT(*) c FROM storage_node').c, nodesBefore, '失败后不得残留孔位');
  assert.equal(auditCount('CREATE'), auditBefore, '失败后不得残留审计');
  exec('DROP TRIGGER fail_slot_insert;');
  r = await postLoc({ kind: 'box', parent_id: dev, name: '操作员盒', code: 'OP-TX-1', meta: { rows: 2, cols: 2 } }, OH);
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().generated, 4);
  const opBoxId = r.json().id;
  assert.deepEqual(slotsOf(opBoxId), ['A1', 'A2', 'B1', 'B2']);
  const audits = all("SELECT * FROM audit_log WHERE table_name='storage_node' AND record_id=? AND action='CREATE'", [opBoxId]);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].username, 'op1');
  const after = JSON.parse(audits[0].after_json);
  assert.deepEqual(after, {
    kind: 'box', name: '操作员盒', code: 'OP-TX-1', parent_id: dev, domain: 'isolate',
    rows: 2, cols: 2, generated: 4,
  });

  // 8) 事务：PATCH 改行列补孔位失败 → 更新与孔位整体回滚
  const rb = await postLoc({ kind: 'box', parent_id: lv, name: '回滚盒', code: 'RB-1', meta: { rows: 2, cols: 2 } });
  const rbId = rb.json().id;
  const slotCountBefore = slotsOf(rbId).length;
  exec("CREATE TRIGGER fail_slot_insert BEFORE INSERT ON storage_node WHEN NEW.kind='slot' BEGIN SELECT RAISE(ABORT, 'simulated slot failure'); END;");
  r = await patchLoc(rbId, { meta: { rows: 3, cols: 2 } });
  assert.equal(r.statusCode, 500);
  assert.equal(get('SELECT meta_json FROM storage_node WHERE id=?', [rbId]).meta_json, JSON.stringify({ rows: 2, cols: 2 }));
  assert.equal(slotsOf(rbId).length, slotCountBefore);
  exec('DROP TRIGGER fail_slot_insert;');
  r = await patchLoc(rbId, { meta: { rows: 3, cols: 2 } });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().generatedSlots, 2);

  // 9) 事务：operator 放回冻存盒（改 parent_id）失败 → 位置不变且不落 put_back_box 审计
  const pb = await postLoc({ kind: 'box', parent_id: dev, name: '放回盒', code: 'PB-1' });
  const pbId = pb.json().id;
  const putBackBefore = auditCount('put_back_box');
  exec(`CREATE TRIGGER fail_move BEFORE UPDATE OF parent_id ON storage_node WHEN NEW.id='${pbId}' BEGIN SELECT RAISE(ABORT, 'simulated move failure'); END;`);
  r = await patchLoc(pbId, { parent_id: lv }, OH);
  assert.equal(r.statusCode, 500);
  assert.equal(get('SELECT parent_id FROM storage_node WHERE id=?', [pbId]).parent_id, dev);
  assert.equal(auditCount('put_back_box'), putBackBefore);
  exec('DROP TRIGGER fail_move;');
  r = await patchLoc(pbId, { parent_id: lv }, OH);
  assert.equal(r.statusCode, 200);
  assert.equal(get('SELECT parent_id FROM storage_node WHERE id=?', [pbId]).parent_id, lv);
  const pbAudits = all("SELECT * FROM audit_log WHERE table_name='storage_node' AND record_id=? AND action='put_back_box'", [pbId]);
  assert.equal(pbAudits.length, 1);
  assert.equal(pbAudits[0].username, 'op1');
  assert.deepEqual(JSON.parse(pbAudits[0].before_json), { name: '放回盒', parent_id: dev });
  assert.deepEqual(JSON.parse(pbAudits[0].after_json), { name: '放回盒', parent_id: lv });
});

// ---------------------------------------------------------------------------
// v1.30.7 ④ 历史补录一致性：P1-14 传代业务日期、P1-15 留痕管不算办结、P2-15 新建停保例外
// ---------------------------------------------------------------------------

async function historySetup() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isolateRoutes = (await import('../src/routes/isolates.js')).default;
  const workRecordRoutes = (await import('../src/routes/work-records.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(isolateRoutes); await f.register(workRecordRoutes);
  });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  const { run, get, all } = await import('../src/db/connection.js');
  const createIsolate = async (body) => {
    const r = await app.inject({ method: 'POST', url: '/api/isolates', headers: H, payload: body });
    assert.equal(r.statusCode, 200, r.body);
    return r.json().id;
  };
  return { app, H, run, get, all, createIsolate };
}

function isoOffset(days) {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

test('v1.30.7 P1-14：传代业务日期 activation_date 优先、return_date 兜底、仅 new_tube.filled_date 时用 filled_date；守卫日期同口径', async () => {
  const { app, H, get, createIsolate } = await historySetup();
  const i1 = await createIsolate({ isolate_no: 'H14-1', last_activation_date: '2026-01-01' });

  // 1) 双日期：守卫业务日期 activation_date 优先；事件落库保留原始双日期；
  //    更时钟沿用既有语义（return_date 优先，与 isolate.test.js 锁定口径一致）
  let r = await app.inject({
    method: 'POST', url: `/api/isolates/${i1}/subcultures`, headers: H,
    payload: { kind: 'plate', activation_date: '2026-02-10', return_date: '2026-03-05', result: '成功' },
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().historyOnly, false);
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [i1]).last_activation_date, '2026-03-05');
  let ev = get('SELECT * FROM subculture_event WHERE id=?', [r.json().id]);
  assert.equal(ev.activation_date, '2026-02-10');
  assert.equal(ev.return_date, '2026-03-05');
  assert.equal(ev.applied, 1);

  // 2) 仅 return_date（扫码回管）：业务日期取 return_date——早于基准（02-10）→ 历史留痕，不推时钟
  r = await app.inject({
    method: 'POST', url: `/api/isolates/${i1}/subcultures`, headers: H,
    payload: { kind: 'plate', return_date: '2026-02-01', result: '成功' },
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().historyOnly, true);
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [i1]).last_activation_date, '2026-03-05');
  assert.equal(get('SELECT applied FROM subculture_event WHERE id=?', [r.json().id]).applied, 0);

  // 仅 return_date 且不早于基准（02-10）→ 生效；时钟不倒退（仍为 03-05）
  r = await app.inject({
    method: 'POST', url: `/api/isolates/${i1}/subcultures`, headers: H,
    payload: { kind: 'plate', return_date: '2026-02-20', result: '成功' },
  });
  assert.equal(r.json().historyOnly, false);
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [i1]).last_activation_date, '2026-03-05');

  // 3) 两个事件日期都没填、只填 new_tube.filled_date：业务日期用 filled_date（不再落回「今天」）
  const i2 = await createIsolate({ isolate_no: 'H14-2', last_activation_date: '2026-03-01' });
  r = await app.inject({
    method: 'POST', url: `/api/isolates/${i2}/subcultures`, headers: H,
    payload: { kind: 'tube', new_tube: { filled_date: '2026-02-15', medium: 'water' } },
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().historyOnly, true, 'filled_date 早于基准 03-01 → 历史留痕（旧实现 guardDate=今天会误判生效）');
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [i2]).last_activation_date, '2026-03-01');
  assert.equal(get('SELECT status FROM tube WHERE id=?', [r.json().tubeId]).status, '移出');
  assert.equal(get('SELECT applied FROM subculture_event WHERE id=?', [r.json().id]).applied, 0);

  r = await app.inject({
    method: 'POST', url: `/api/isolates/${i2}/subcultures`, headers: H,
    payload: { kind: 'tube', new_tube: { filled_date: '2026-03-10', medium: 'water' } },
  });
  assert.equal(r.json().historyOnly, false);
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [i2]).last_activation_date, '2026-03-10');
  assert.equal(get('SELECT status FROM tube WHERE id=?', [r.json().tubeId]).status, '在存');

  // 已生效的 filled_date 事件也参与守卫基准：之后补录 03-05 只留历史
  r = await app.inject({
    method: 'POST', url: `/api/isolates/${i2}/subcultures`, headers: H,
    payload: { kind: 'plate', return_date: '2026-03-05', result: '成功' },
  });
  assert.equal(r.json().historyOnly, true);
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [i2]).last_activation_date, '2026-03-10');

  // 4) 审计场景：停保 12-01 后补录 活化 11-20 + 回管 12-05 → 按活化日 11-20 判历史留痕，不恢复状态
  const i3 = await createIsolate({ isolate_no: 'H14-3', last_activation_date: '2026-01-01' });
  let w = await app.inject({
    method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'discard', discard_status: '污染停保', op_date: '2026-12-01', isolate_ids: [i3] },
  });
  assert.equal(w.statusCode, 200, w.body);
  r = await app.inject({
    method: 'POST', url: `/api/isolates/${i3}/subcultures`, headers: H,
    payload: { kind: 'tube', activation_date: '2026-11-20', return_date: '2026-12-05', result: '成功' },
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().historyOnly, true);
  assert.equal(r.json().autoRestored, false);
  assert.equal(r.json().restoreSkipped, true);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [i3]).status, '污染停保');
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [i3]).last_activation_date, '2026-01-01');
});

test('v1.30.7 P2-15：新建无活化日期且无已生效事件的菌株，补录更早停保不再被建卡 status_date 否决', async () => {
  const { app, H, get, createIsolate } = await historySetup();
  const fresh = await createIsolate({ isolate_no: 'H15-NEW' });
  assert.equal(get('SELECT last_activation_date FROM isolate WHERE id=?', [fresh]).last_activation_date, null);

  let r = await app.inject({
    method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'discard', discard_status: '污染停保', op_date: '2026-01-05', isolate_ids: [fresh] },
  });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.json().historyOnlyCount, 0);
  assert.equal(r.json().discardSkipped, 0);
  let row = get('SELECT status, status_date FROM isolate WHERE id=?', [fresh]);
  assert.equal(row.status, '污染停保');
  assert.equal(row.status_date, '2026-01-05');

  // 对照：有活化日期且停保日期早于最晚作业 → 仍只留历史、不改状态（原规则不放松）
  const withAct = await createIsolate({ isolate_no: 'H15-ACT', last_activation_date: '2026-06-01' });
  r = await app.inject({
    method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'discard', discard_status: '污染停保', op_date: '2026-01-01', isolate_ids: [withAct] },
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().historyOnlyCount, 1);
  assert.equal(r.json().discardSkipped, 1);
  row = get('SELECT status, status_date FROM isolate WHERE id=?', [withAct]);
  assert.equal(row.status, '在保');
  assert.equal(row.status_date, '2026-06-01');
});

test('v1.30.7 P1-15：历史留痕管（移出且无孔位）不得关闭待办与提醒；真实冻存管才闭环', async () => {
  const { run, createIsolate } = await historySetup();
  const { collectTodos } = await import('../src/services/todos.js');
  const { postDueReminders } = await import('../src/services/reminders.js');
  const { all, get } = await import('../src/db/connection.js');
  const today = isoOffset(0);
  const evDate = isoOffset(-45);
  const recentFill = isoOffset(-5);
  const validFill = isoOffset(-3);

  const mkAct = (isoId) => {
    run("INSERT INTO subculture_event (id, isolate_id, operator, activation_date, result, kind, applied) VALUES (?,?,?,?,NULL,'activate',1)",
      [`ev-${isoId}`, isoId, 'tester', evDate]);
  };

  // A 菌株：只有历史留痕管（status='移出'、storage_node_id NULL）→ 待办与提醒都必须仍在
  const a = await createIsolate({ isolate_no: 'H15-A', last_activation_date: evDate });
  mkAct(a);
  run("INSERT INTO tube (id, isolate_id, storage_node_id, medium, filled_date, status) VALUES (?,?,NULL,'water',?,'移出')", [`tube-${a}`, a, recentFill]);

  const { windows: wA } = await collectTodos({ today });
  assert.ok(wA.some(w => w.isolate_id === a && w.kind === 'activate'), '留痕管不得关闭待办窗口');

  // B 菌株：有真实冻存管（非留痕）→ 待办应闭环
  const b = await createIsolate({ isolate_no: 'H15-B', last_activation_date: evDate });
  mkAct(b);
  run("INSERT INTO tube (id, isolate_id, storage_node_id, medium, filled_date, status) VALUES (?,?,'slot-x','water',?,'耗完')", [`tube-${b}`, b, validFill]);
  const { windows: wB } = await collectTodos({ today });
  assert.ok(!wB.some(w => w.isolate_id === b && w.kind === 'activate'), '真实冻存管应关闭待办窗口');

  // 提醒：A 必须收到「活化后超 14 天未转管」，B 不得收到
  postDueReminders();
  const msgs = all("SELECT title, ref_id FROM sys_message WHERE type='due' AND ref_table='isolate' AND title LIKE '活化后超%未转管%'");
  assert.ok(msgs.some(m => m.ref_id === a), '留痕管不得阻止提醒投递');
  assert.ok(!msgs.some(m => m.ref_id === b), '真实冻存管应闭环提醒');
  assert.equal(get("SELECT COUNT(*) c FROM sys_message WHERE ref_id=?", [a]).c >= 1, true);
});
