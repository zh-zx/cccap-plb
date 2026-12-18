// v1.30.11（第五批 M1）：/api/storage/boxes 性能整改回归
// 1) 语义回归：盒占用/株数/异常统计、路径/祖先链（16 层封顶）、域过滤、精确/模糊检索、精确优先排序、ids 放宽、分页、operator 403 与旧实现完全一致。
// 2) 规模复现：大夹具下 /api/storage/boxes 的 P95 延迟必须远低于旧实现（旧实现每请求全表读 storage_node + 全库聚合统计，O(全库)）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// 大夹具下 /api/storage/boxes 允许的 P95 上限（毫秒）。旧实现全表扫描约数百毫秒；新实现只读盒行 + 分页内统计。
const PERF_P95_MAX_MS = 100;

async function storageSetup() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const storageRoutes = (await import('../src/routes/storage.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes); await f.register(storageRoutes);
  });
  const adminTok = await makeUserAndToken(app, { username: 'admin' });
  const opTok = await makeUserAndToken(app, { username: 'op1', role: 'operator' });
  const H = { authorization: `Bearer ${adminTok}`, 'content-type': 'application/json' };
  const OH = { authorization: `Bearer ${opTok}`, 'content-type': 'application/json' };
  const boxes = async (url, headers = H) => {
    const r = await app.inject({ url, headers });
    return { status: r.statusCode, body: r.json() };
  };
  return { app, H, OH, boxes };
}

function addNode(ins, { id, parent_id = null, kind, code = '', name = '', domain = 'isolate', meta = null, rawDomain }) {
  if (rawDomain) ins.raw.run('INSERT INTO storage_node (id, parent_id, kind, code, name, meta_json, domain) VALUES (?,?,?,?,?,?,?)',
    [id, parent_id, kind, code, name, meta ? JSON.stringify(meta) : null, rawDomain === 'NULL' ? null : rawDomain]);
  else ins.node.run(id, parent_id, kind, code, name, meta ? JSON.stringify(meta) : null, domain);
}

test('v1.30.11 语义回归：冻存盒列表/统计与 v1.30.10 原实现逐字段一致（占用并集、计数口径、祖先链、检索、排序、分页、权限）', async () => {
  const { app, H, OH, boxes } = await storageSetup();
  const { getDb, run } = await import('../src/db/connection.js');
  const raw = getDb();
  const ins = {
    node: raw.prepare('INSERT INTO storage_node (id, parent_id, kind, code, name, meta_json, domain) VALUES (?,?,?,?,?,?,?)'),
    raw: { run: (...a) => raw.prepare(a[0]).run(...a[1]) },
  };

  raw.exec('BEGIN');
  // ---- 主树 D1 → LV1 → B1；D1 → LV2 → B2；旧结构：盒直接挂设备；陈旧 domain NULL 盒；空名盒
  addNode(ins, { id: 'dev-1', kind: 'device', code: 'DEV-1', name: '主液氮罐' });
  addNode(ins, { id: 'lv-1', parent_id: 'dev-1', kind: 'level', code: 'L1', name: '层A' });
  addNode(ins, { id: 'lv-2', parent_id: 'dev-1', kind: 'level', code: 'L2', name: '层B' });
  addNode(ins, { id: 'box-1', parent_id: 'lv-1', kind: 'box', code: 'BX-001', name: '盒一', meta: { rows: 9, cols: 9 } });
  addNode(ins, { id: 'box-2', parent_id: 'lv-2', kind: 'box', code: 'BX-002', name: '盒二' });
  addNode(ins, { id: 'box-legacy', parent_id: 'lv-1', kind: 'box', code: 'BX-LEG', name: '老盒', rawDomain: 'NULL' });
  addNode(ins, { id: 'box-noname', parent_id: 'lv-1', kind: 'box', code: 'BX-005', name: '' });
  // 精确优先排序用例（同一层下）
  addNode(ins, { id: 'star-1', parent_id: 'lv-1', kind: 'box', code: 'STAR', name: 'α盒' });
  addNode(ins, { id: 'star-2', parent_id: 'lv-1', kind: 'box', code: 'OTHER-1', name: 'STAR-1' });
  addNode(ins, { id: 'star-3', parent_id: 'lv-1', kind: 'box', code: 'STAR-2', name: 'STAR 二号' });
  // fta_dna 域
  addNode(ins, { id: 'dev-fta', kind: 'device', code: 'FTA-1', name: 'FTA柜', domain: 'fta_dna' });
  addNode(ins, { id: 'box-fta', parent_id: 'dev-fta', kind: 'box', code: 'BX-FTA', name: 'FTA盒', domain: 'fta_dna' });
  // 拉丁路径（q 小写模糊匹配路径）
  addNode(ins, { id: 'dev-ln2', kind: 'device', code: 'DEV-4', name: 'LN2-Tank' });
  addNode(ins, { id: 'box-ln2', parent_id: 'dev-ln2', kind: 'box', code: 'BX-004', name: 'BoxFour' });

  // 超 16 层祖先链：c1(device) ← c2 ← … ← c18 ← box-deep（共 18 个祖先）
  addNode(ins, { id: 'c1', kind: 'device', code: 'C1', name: '根设备' });
  for (let i = 2; i <= 18; i++) {
    addNode(ins, { id: `c${i}`, parent_id: `c${i - 1}`, kind: 'level', code: `C${i}`, name: `层${i}` });
  }
  addNode(ins, { id: 'box-deep', parent_id: 'c18', kind: 'box', code: 'BX-DEEP', name: '深盒' });

  // ---- B1 的节点：3 个 slot + 1 个非 slot 子节点（历史数据可由 tube 关联计入占用）
  addNode(ins, { id: 'sl-1', parent_id: 'box-1', kind: 'slot', code: 'A1', name: '孔A1' });
  addNode(ins, { id: 'sl-2', parent_id: 'box-1', kind: 'slot', code: 'A2', name: '孔A2' });
  addNode(ins, { id: 'sl-3', parent_id: 'box-1', kind: 'slot', code: 'A3', name: '孔A3' });
  addNode(ins, { id: 'shelf-1', parent_id: 'box-1', kind: 'shelf', code: 'SHELF-1', name: '层架' });
  // 直接在层下的 slot（不属于任何盒）
  addNode(ins, { id: 'sl-under-lv', parent_id: 'lv-1', kind: 'slot', code: 'Z1', name: '层上孔' });
  addNode(ins, { id: 'sl-b2', parent_id: 'box-2', kind: 'slot', code: 'B1', name: '孔B1' });
  addNode(ins, { id: 'sl-fta', parent_id: 'box-fta', kind: 'slot', code: 'F1', name: '孔F1' });

  // ---- 菌株
  for (const n of [1, 2, 3, 4, 5]) {
    run('INSERT INTO isolate (id, isolate_no, status) VALUES (?,?,?)', [`iso-${n}`, `ISO-000${n}`, '在保']);
  }
  // ---- 冻存管（含：同孔两管、耗完、NULL 菌株、挂在非 slot 子节点、挂在层下 slot、B2 两管）
  const insTube = raw.prepare('INSERT INTO tube (id, isolate_id, storage_node_id, medium, filled_date, status) VALUES (?,?,?,?,?,?)');
  insTube.run('t1', 'iso-1', 'sl-1', 'water', '2025-01-01', '在存');
  insTube.run('t2', 'iso-2', 'sl-1', '液氮', '2025-01-01', '在存');
  insTube.run('t3', 'iso-3', 'sl-2', 'water', '2025-01-01', '耗完');
  insTube.run('t4', null, 'sl-2', 'water', '2025-01-01', '在存');
  insTube.run('t5', 'iso-4', 'shelf-1', 'water', '2025-01-01', '在存');
  insTube.run('t6', 'iso-5', 'sl-under-lv', 'water', '2025-01-01', '在存');
  insTube.run('t7', 'iso-1', 'sl-b2', 'water', '2025-01-01', '在存');
  insTube.run('t8', 'iso-2', 'sl-b2', 'water', '2025-01-01', '在存');
  // ---- FTA DNA 占用（sl-2 与管重合；shelf-1 非 slot 不计；层下 slot 不计；sl-b2 计入）
  const insSmp = raw.prepare('INSERT INTO fta_sample (id, sample_no, dna_location_node_id) VALUES (?,?,?)');
  insSmp.run('smp-1', 'BD-1', 'sl-2');
  insSmp.run('smp-2', 'BD-2', 'shelf-1');
  insSmp.run('smp-3', 'BD-3', 'sl-under-lv');
  insSmp.run('smp-4', 'BD-4', 'sl-b2');
  // ---- 巡检（未解决 + category='tube' 才算；同菌株多行累加）
  const insInsp = raw.prepare('INSERT INTO inspection (id, inspect_date, category, isolate_id, isolate_no, issue, status) VALUES (?,?,?,?,?,?,?)');
  insInsp.run('insp-1', '2025-02-01', 'tube', 'iso-1', 'ISO-0001', '污染', 'open');
  insInsp.run('insp-2', '2025-02-02', 'tube', 'iso-1', 'ISO-0001', '污染', 'open');
  insInsp.run('insp-3', '2025-02-03', 'tube', 'iso-1', 'ISO-0001', '污染', 'closed');
  insInsp.run('insp-4', '2025-02-04', 'tube', 'iso-2', 'ISO-0002', '污染', 'open');
  insInsp.run('insp-5', '2025-02-05', 'plate', 'iso-1', 'ISO-0001', '污染', 'open');
  insInsp.run('insp-6', '2025-02-06', 'tube', 'iso-3', 'ISO-0003', '污染', 'open'); // iso-3 只在耗完管，不在任何盒
  insInsp.run('insp-7', '2025-02-07', 'tube', 'iso-4', 'ISO-0004', '污染', 'open');
  insInsp.run('insp-8', '2025-02-08', 'tube', 'iso-5', 'ISO-0005', '污染', 'open');
  raw.exec('COMMIT');

  // 1) admin domain=isolate：排除 fta_dna 盒；逐字段核对
  let r = await boxes('/api/storage/boxes?domain=isolate&limit=500');
  assert.equal(r.status, 200);
  assert.equal(r.body.domain, 'isolate');
  const isoIds = r.body.rows.map(x => x.id);
  assert.ok(!isoIds.includes('box-fta'), 'domain=isolate 不返回 fta_dna 盒');
  assert.ok(isoIds.includes('box-1') && isoIds.includes('box-2') && isoIds.includes('box-legacy') && isoIds.includes('box-deep') && isoIds.includes('box-ln2'));
  assert.equal(r.body.total, r.body.rows.length);
  const byId = Object.fromEntries(r.body.rows.map(x => [x.id, x]));

  const b1 = byId['box-1'];
  assert.deepEqual(b1, {
    id: 'box-1', name: '盒一', code: 'BX-001', domain: 'isolate',
    device: '主液氮罐', level: '层A', path: '主液氮罐 / 层A',
    trail: [{ id: 'dev-1', name: '主液氮罐' }, { id: 'lv-1', name: '层A' }, { id: 'box-1', name: '盒一' }],
    rows: 9, cols: 9,
    totalSlots: 3, occupied: 3, isolates: 3, abnormal: 4,
  });
  const b2 = byId['box-2'];
  assert.equal(b2.device, '主液氮罐'); assert.equal(b2.level, '层B'); assert.equal(b2.path, '主液氮罐 / 层B');
  assert.deepEqual(b2.trail, [{ id: 'dev-1', name: '主液氮罐' }, { id: 'lv-2', name: '层B' }, { id: 'box-2', name: '盒二' }]);
  assert.equal(b2.rows, null); assert.equal(b2.cols, null);
  assert.equal(b2.totalSlots, 1); assert.equal(b2.occupied, 1); assert.equal(b2.isolates, 2); assert.equal(b2.abnormal, 3);
  const leg = byId['box-legacy'];
  assert.equal(leg.domain, 'isolate', 'domain NULL 的历史盒视作 isolate');
  assert.equal(leg.path, '主液氮罐 / 层A');
  const noName = byId['box-noname'];
  assert.equal(noName.name, ''); assert.equal(noName.code, 'BX-005');
  assert.deepEqual(noName.trail[noName.trail.length - 1], { id: 'box-noname', name: 'BX-005' });
  const ln2 = byId['box-ln2'];
  assert.equal(ln2.device, 'LN2-Tank'); assert.equal(ln2.level, ''); assert.equal(ln2.path, 'LN2-Tank');
  assert.deepEqual(ln2.trail, [{ id: 'dev-ln2', name: 'LN2-Tank' }, { id: 'box-ln2', name: 'BoxFour' }]);

  // 超 16 层祖先链：只保留最近 16 个祖先（c3..c18），祖先在前、盒自身在末尾
  const deep = byId['box-deep'];
  assert.equal(deep.trail.length, 17);
  assert.equal(deep.trail[0].id, 'c3'); assert.equal(deep.trail[15].id, 'c18'); assert.equal(deep.trail[16].id, 'box-deep');
  assert.equal(deep.path, Array.from({ length: 16 }, (_, i) => `层${i + 3}`).join(' / '));
  assert.equal(deep.device, '层3');
  assert.equal(deep.level, Array.from({ length: 15 }, (_, i) => `层${i + 4}`).join(' / '));

  // 2) 排序：无检索词时按 path.localeCompare(zh) → name.localeCompare(zh)
  const manual = [...r.body.rows].sort((a, b) => (a.path || '').localeCompare(b.path || '', 'zh') || (a.name || '').localeCompare(b.name || '', 'zh'));
  assert.deepEqual(r.body.rows.map(x => x.id), manual.map(x => x.id));
  // 同 path（主液氮罐 / 层A）两盒按名称 zh 排序
  const lv1Order = r.body.rows.filter(x => x.path === '主液氮罐 / 层A').map(x => x.id);
  const expectLv1 = ['box-1', 'box-legacy', 'box-noname', 'star-1', 'star-2', 'star-3'].sort((ia, ib) => {
    const na = byId[ia].name, nb = byId[ib].name;
    return na.localeCompare(nb, 'zh') || (isoIds.indexOf(ia) - isoIds.indexOf(ib));
  });
  assert.deepEqual(lv1Order, expectLv1);

  // 3) 精确查 code（trim + 大小写不敏感）
  r = await boxes('/api/storage/boxes?domain=isolate&code=%20bx-001%20');
  assert.equal(r.body.total, 1); assert.equal(r.body.rows[0].id, 'box-1');

  // 4) exact=1 用 q 精确匹配编码/名称；相似编码不误中
  r = await boxes('/api/storage/boxes?domain=isolate&q=STAR&exact=1');
  assert.deepEqual(r.body.rows.map(x => x.id), ['star-1']);
  // 5) 带检索词时精确命中优先，其余仍按 path/name
  r = await boxes('/api/storage/boxes?domain=isolate&q=star');
  assert.ok(r.body.rows.length >= 3);
  assert.equal(r.body.rows[0].id, 'star-1', '精确命中（code=STAR）排最前');
  assert.deepEqual(new Set(r.body.rows.map(x => x.id)), new Set(['star-1', 'star-2', 'star-3']));

  // 6) q 模糊匹配路径（小写化后包含）
  r = await boxes('/api/storage/boxes?domain=isolate&q=' + encodeURIComponent('ln2-tank'));
  assert.deepEqual(r.body.rows.map(x => x.id), ['box-ln2']);
  r = await boxes('/api/storage/boxes?domain=isolate&q=' + encodeURIComponent('液氮罐 / 层b'));
  assert.deepEqual(r.body.rows.map(x => x.id), ['box-2']);

  // 7) ids 精确查询：limit 被放宽到请求的 ids 数量（含不存在的 id），不存在的 id 自然缺席
  r = await boxes('/api/storage/boxes?domain=isolate&ids=box-2,box-1,nope&limit=1');
  assert.equal(r.body.limit, 3);
  assert.equal(r.body.rows.length, 2);
  assert.deepEqual(new Set(r.body.rows.map(x => x.id)), new Set(['box-1', 'box-2']));
  assert.equal(r.body.total, 2);

  // 8) 分页：total 为过滤后总数，rows 为切片
  const full = await boxes('/api/storage/boxes?domain=isolate&limit=500');
  const page = await boxes('/api/storage/boxes?domain=isolate&limit=2&offset=1');
  assert.equal(page.body.total, full.body.total);
  assert.deepEqual(page.body.rows.map(x => x.id), full.body.rows.slice(1, 3).map(x => x.id));
  assert.equal(page.body.limit, 2); assert.equal(page.body.offset, 1);
  const tail = await boxes(`/api/storage/boxes?domain=isolate&limit=2&offset=${full.body.total - 1}`);
  assert.equal(tail.body.rows.length, 1);
  assert.equal(tail.body.rows[0].id, full.body.rows[full.body.total - 1].id);

  // 9) domain=fta_dna 仅返回 FTA 盒；不传 domain 返回全部
  r = await boxes('/api/storage/boxes?domain=fta_dna');
  assert.deepEqual(r.body.rows.map(x => x.id), ['box-fta']);
  assert.equal(r.body.rows[0].domain, 'fta_dna');
  assert.equal(r.body.rows[0].device, 'FTA柜');
  r = await boxes('/api/storage/boxes?limit=500');
  assert.equal(r.body.domain, null);
  assert.ok(r.body.rows.some(x => x.id === 'box-fta') && r.body.rows.some(x => x.id === 'box-1'));

  // 10) operator：显式请求 fta_dna 一律 403；不传 domain 时固定菌域（只看到 isolate 盒）
  r = await boxes('/api/storage/boxes?domain=fta_dna', OH);
  assert.equal(r.status, 403);
  r = await boxes('/api/storage/boxes?limit=500', OH);
  assert.equal(r.status, 200);
  assert.equal(r.body.domain, 'isolate');
  assert.ok(r.body.rows.every(x => x.domain === 'isolate'));
  assert.ok(!r.body.rows.some(x => x.id === 'box-fta'));

  await app.close();
});

test('v1.30.11 规模复现：大夹具下 /api/storage/boxes（精确查盒/分页统计）P95 必须 < ' + PERF_P95_MAX_MS + 'ms，且统计口径正确', async () => {
  const { app, H, boxes } = await storageSetup();
  const { getDb } = await import('../src/db/connection.js');
  const raw = getDb();
  const BOXES = 1200;
  const SLOTS = 81;
  const ISOLATES = 6000;
  const TUBES = 12000;
  const INSP = 12000;
  const SAMPLES = 3000;
  const pad = (n, w) => String(n).padStart(w, '0');
  const today = '2026-12-17';

  raw.exec('BEGIN');
  {
    const insNode = raw.prepare('INSERT INTO storage_node (id, parent_id, kind, code, name, domain, meta_json) VALUES (?,?,?,?,?,?,?)');
    for (let g = 0; g < 5; g++) insNode.run('dev-' + g, null, 'device', 'DEV-' + pad(g, 2), '冻存设备-' + pad(g, 2), 'isolate', null);
    let boxN = 0;
    for (let lvl = 0; lvl < 15 && boxN < BOXES; lvl++) {
      const lid = 'lv-' + lvl;
      insNode.run(lid, 'dev-' + (lvl % 5), 'level', 'L' + pad(lvl, 2), '第' + (Math.floor(lvl / 5) + 1) + '层', 'isolate', null);
      for (let k = 0; k < Math.ceil(BOXES / 15) && boxN < BOXES; k++, boxN++) {
        const bid = 'box-' + boxN;
        insNode.run(bid, lid, 'box', 'BOX-' + pad(boxN, 5), '冻存盒-' + pad(boxN, 5), 'isolate',
          boxN === 0 ? JSON.stringify({ rows: 9, cols: 9 }) : null);
        for (let s = 0; s < SLOTS; s++) {
          const sn = String.fromCharCode(65 + Math.floor(s / 9)) + ((s % 9) + 1);
          insNode.run(`slot-${boxN}-${s}`, bid, 'slot', sn, sn, 'isolate', null);
        }
      }
    }
    const insIso = raw.prepare('INSERT INTO isolate (id, isolate_no, isolation_year, country, region, host, source_org, last_activation_date, status, status_date) VALUES (?,?,?,?,?,?,?,?,?,?)');
    const countries = ['厄瓜多尔', '秘鲁', '中国', '肯尼亚'];
    for (let i = 0; i < ISOLATES; i++) {
      insIso.run('iso-' + i, 'CCC-' + pad(i, 6), String(2015 + (i % 10)), countries[i % 4], 'region-' + (i % 20), 'Solanum tuberosum', 'org-' + (i % 30), today, i % 17 === 0 ? '污染停保' : '在保', today);
    }
    const insTube = raw.prepare('INSERT INTO tube (id, isolate_id, storage_node_id, medium, filled_date, status) VALUES (?,?,?,?,?,?)');
    for (let i = 0; i < TUBES; i++) {
      const b = i % BOXES;
      insTube.run('tube-' + i, 'iso-' + (i % ISOLATES), `slot-${b}-${i % SLOTS}`, i % 3 === 0 ? '液氮' : 'water', '2025-06-01', i % 5 === 0 ? '耗完' : '在存');
    }
    const insInsp = raw.prepare('INSERT INTO inspection (id, inspect_date, category, isolate_id, isolate_no, issue, status) VALUES (?,?,?,?,?,?,?)');
    for (let i = 0; i < INSP; i++) {
      const iso = i % ISOLATES;
      insInsp.run('insp-' + i, '2025-01-01', i % 7 === 0 ? 'plate' : 'tube', 'iso-' + iso, 'CCC-' + pad(iso, 6), '污染', i % 3 === 0 ? 'open' : 'closed');
    }
    for (let c = 0; c < 500; c++) raw.prepare('INSERT INTO fta_card (id, card_no, sample_count, sample_year, country) VALUES (?,?,?,?,?)').run('card-' + c, 'FC-' + pad(c, 5), 4, '2023', 'Ecuador');
    const insSmp = raw.prepare('INSERT INTO fta_sample (id, sample_no, card_id, well_no, host, collect_year, country, province, result_status, genotype_json, dna_location_node_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    for (let i = 0; i < SAMPLES; i++) {
      insSmp.run('smp-' + i, 'BD-2024-' + pad(i, 6), i < 500 * 4 ? 'card-' + Math.floor(i / 4) : null, (i % 4) + 1, 'Solanum tuberosum', String(2021 + (i % 4)), countries[i % 4], 'prov-' + (i % 20), '未结果', '[]',
        i % 2 === 0 ? `slot-${i % BOXES}-0` : null);
    }
  }
  raw.exec('COMMIT');
  raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  raw.exec('ANALYZE');

  // 参考口径（单盒独立查询，与被测接口实现无关）：按原 overviewBoxStats 的语义直接算一个盒的 4 项统计
  const expectedStats = (boxId) => {
    const totalSlots = raw.prepare("SELECT COUNT(*) c FROM storage_node WHERE parent_id=? AND kind='slot'").get(boxId).c;
    const occ = new Set();
    const isos = new Set();
    for (const r of raw.prepare("SELECT t.storage_node_id sid, t.isolate_id iso FROM tube t JOIN storage_node s ON t.storage_node_id=s.id WHERE s.parent_id=? AND t.status='在存'").all(boxId)) {
      occ.add(r.sid);
      if (r.iso !== null && r.iso !== undefined) isos.add(r.iso);
    }
    for (const r of raw.prepare("SELECT f.dna_location_node_id sid FROM fta_sample f JOIN storage_node s ON f.dna_location_node_id=s.id WHERE s.parent_id=? AND s.kind='slot'").all(boxId)) occ.add(r.sid);
    let abnormal = 0;
    const inspStmt = raw.prepare("SELECT COUNT(*) c FROM inspection WHERE isolate_id=? AND status='open' AND category='tube'");
    for (const iso of isos) abnormal += inspStmt.get(iso).c;
    return { totalSlots, occupied: occ.size, isolates: isos.size, abnormal };
  };

  const timeRequests = async (url, iters, warm = 2) => {
    for (let i = 0; i < warm; i++) await app.inject({ url, headers: H });
    const ms = [];
    let last = null;
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const res = await app.inject({ url, headers: H });
      ms.push(performance.now() - t0);
      assert.equal(res.statusCode, 200);
      last = res.json();
    }
    ms.sort((a, b) => a - b);
    const pick = (p) => ms[Math.min(ms.length - 1, Math.max(0, Math.ceil((p / 100) * ms.length) - 1))];
    return { p50: +pick(50).toFixed(2), p95: +pick(95).toFixed(2), max: +ms[ms.length - 1].toFixed(2), body: last, rawMs: ms };
  };

  const exact = await timeRequests('/api/storage/boxes?domain=isolate&code=BOX-01199', 15);
  assert.equal(exact.body.total, 1);
  assert.equal(exact.body.rows.length, 1);
  assert.equal(exact.body.rows[0].id, 'box-1199');
  assert.equal(exact.body.rows[0].code, 'BOX-01199');
  assert.equal(exact.body.rows[0].device, '冻存设备-04');
  assert.equal(exact.body.rows[0].path, '冻存设备-04 / 第3层');
  assert.deepEqual(exact.body.rows[0].trail.map(t => t.id), ['dev-4', 'lv-14', 'box-1199']);
  const expTail = expectedStats('box-1199');
  for (const k of ['totalSlots', 'occupied', 'isolates', 'abnormal']) {
    assert.equal(exact.body.rows[0][k], expTail[k], `box-1199 ${k}`);
  }

  const page = await timeRequests('/api/storage/boxes?domain=isolate&limit=50&offset=0', 15);
  assert.equal(page.body.total, BOXES);
  assert.equal(page.body.rows.length, 50);
  for (const row of page.body.rows) {
    const exp = expectedStats(row.id);
    for (const k of ['totalSlots', 'occupied', 'isolates', 'abnormal']) {
      assert.equal(row[k], exp[k], `${row.id} ${k}`);
    }
  }
  // 首页第一行 box-0：rows/cols 元数据与 81 孔
  assert.equal(page.body.rows[0].id, 'box-0');
  assert.equal(page.body.rows[0].rows, 9); assert.equal(page.body.rows[0].cols, 9);
  assert.equal(page.body.rows[0].totalSlots, 81);

  console.log(`[perf v1.30.11] boxes fixture boxes=${BOXES} nodes≈${BOXES * SLOTS + BOXES + 20} | exact P50=${exact.p50}ms P95=${exact.p95}ms max=${exact.max}ms | page P50=${page.p50}ms P95=${page.p95}ms max=${page.max}ms`);

  assert.ok(exact.p95 < PERF_P95_MAX_MS, `精确查盒 P95=${exact.p95}ms 超过 ${PERF_P95_MAX_MS}ms（旧实现全表扫描）`);
  assert.ok(page.p95 < PERF_P95_MAX_MS, `分页查盒 P95=${page.p95}ms 超过 ${PERF_P95_MAX_MS}ms（旧实现全表扫描）`);

  await app.close();
});
