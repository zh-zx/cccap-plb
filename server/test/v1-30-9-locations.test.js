// v1.30.9 第二批 S3 回归测试：历史重码冻存盒的单个放回/改名/改码口径与批量放回一致。
// 复现：存量同域重码（DUP-1 × 2）下，operator 只改 parent_id 的单个 PATCH 被 400，
// 而同一盒同目标的批量 POST /api/locations/put-back 返回 200 moved=1。
// 修复口径：仅当本次 PATCH 显式传入的编码（trim+小写比较）与盒当前编码不同（真正变化）时才查重；
// 存量重码保留旧码不自动改标签，仅改名/移动/原值回传不再被误拦；改成与其他盒冲突的新码仍 400。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

async function setup() {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const locationRoutes = (await import('../src/routes/locations.js')).default;
  const storageRoutes = (await import('../src/routes/storage.js')).default;
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes);
    await f.register(locationRoutes);
    await f.register(storageRoutes);
  });
  const adminTok = await makeUserAndToken(app, { username: 'admin' });
  const opTok = await makeUserAndToken(app, { username: 'op1', role: 'operator' });
  const viewerTok = await makeUserAndToken(app, { username: 'viewer1', role: 'viewer' });
  const H = { authorization: `Bearer ${adminTok}`, 'content-type': 'application/json' };
  const OH = { authorization: `Bearer ${opTok}`, 'content-type': 'application/json' };
  const VH = { authorization: `Bearer ${viewerTok}`, 'content-type': 'application/json' };
  const postLoc = (payload, headers = H) => app.inject({ method: 'POST', url: '/api/locations', headers, payload });
  const patchLoc = (id, payload, headers = H) => app.inject({ method: 'PATCH', url: `/api/locations/${id}`, headers, payload });
  const putBack = (payload, headers = H) => app.inject({ method: 'POST', url: '/api/locations/put-back', headers, payload });
  const { run, get, all, exec } = await import('../src/db/connection.js');
  const audits = (recordId, action = 'put_back_box') =>
    all("SELECT * FROM audit_log WHERE table_name='storage_node' AND record_id=? AND action=? ORDER BY rowid", [recordId, action]);
  return { app, H, OH, VH, postLoc, patchLoc, putBack, run, get, all, exec, audits };
}

test('v1.30.9 S3：存量重码盒单个放回/改名 200（审计照写），批量放回同口径，旧码保持不变', async () => {
  const { app, H, OH, postLoc, patchLoc, putBack, run, get, audits } = await setup();
  const dev = (await postLoc({ kind: 'device', name: '设备S3' })).json().id;
  const lv = (await postLoc({ kind: 'level', parent_id: dev, name: '1层', code: '1F' })).json().id;
  // 历史同域重码（模拟存量直接入库）
  run('INSERT INTO storage_node (id,parent_id,kind,name,code,domain) VALUES (?,?,?,?,?,?)', ['dup-a', dev, 'box', '旧重码盒A', 'DUP-1', 'isolate']);
  run('INSERT INTO storage_node (id,parent_id,kind,name,code,domain) VALUES (?,?,?,?,?,?)', ['dup-b', dev, 'box', '旧重码盒B', 'DUP-1', 'isolate']);
  run('INSERT INTO storage_node (id,parent_id,kind,name,code,domain) VALUES (?,?,?,?,?,?)', ['other-2', dev, 'box', '另一盒', 'DUP-2', 'isolate']);

  // 0) 存量冲突保留旧码：精确查盒返回 2 个同码盒（供前端弹候选核对，不自动改标签）
  const q = await app.inject({ url: '/api/storage/boxes?domain=isolate&code=DUP-1', headers: H });
  assert.equal(q.statusCode, 200);
  assert.deepEqual(new Set(q.json().rows.map((x) => x.id)), new Set(['dup-a', 'dup-b']));
  assert.ok(q.json().rows.every((x) => x.code === 'DUP-1'), '存量旧码不得被自动修改');

  // 1) admin 仅改名（不传 code）→ 不得被历史重码误拦
  let r = await patchLoc('dup-a', { name: '旧重码盒A改名' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(get('SELECT name FROM storage_node WHERE id=?', ['dup-a']).name, '旧重码盒A改名');
  assert.equal(get('SELECT code FROM storage_node WHERE id=?', ['dup-a']).code, 'DUP-1');

  // 2) operator 仅改 parent_id 单个放回（复现原问题：修复前 400）
  r = await patchLoc('dup-b', { parent_id: lv }, OH);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(get('SELECT parent_id FROM storage_node WHERE id=?', ['dup-b']).parent_id, lv);
  assert.equal(get('SELECT code FROM storage_node WHERE id=?', ['dup-b']).code, 'DUP-1');
  let aud = audits('dup-b');
  assert.equal(aud.length, 1);
  assert.equal(aud[0].username, 'op1');
  assert.deepEqual(JSON.parse(aud[0].before_json), { name: '旧重码盒B', parent_id: dev });
  assert.deepEqual(JSON.parse(aud[0].after_json), { name: '旧重码盒B', parent_id: lv });

  // 3) admin 移动历史重码盒（不写审计的既有行为保持）
  r = await patchLoc('dup-a', { parent_id: lv });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(get('SELECT parent_id FROM storage_node WHERE id=?', ['dup-a']).parent_id, lv);
  assert.equal(audits('dup-a').length, 0);

  // 4) 批量放回（operator）与单个放回口径一致：重码盒可移动、旧码保持不变、逐盒写审计
  r = await putBack({ box_ids: ['dup-a', 'dup-b'], parent_id: dev }, OH);
  assert.equal(r.statusCode, 200, r.body);
  assert.deepEqual(r.json(), { success: true, moved: 2, unchanged: 0, total: 2 });
  assert.equal(get('SELECT code FROM storage_node WHERE id=?', ['dup-a']).code, 'DUP-1');
  assert.equal(get('SELECT code FROM storage_node WHERE id=?', ['dup-b']).code, 'DUP-1');
  aud = audits('dup-b');
  assert.equal(aud.length, 2);
  assert.deepEqual(JSON.parse(aud[1].after_json), { name: '旧重码盒B', parent_id: dev });
  assert.equal(audits('dup-a').length, 1);

  // 5) 只改自身大小写/前后空格（编码身份未变）不算真正变化 → 允许；存回的旧码仍与另一盒重码
  r = await patchLoc('dup-b', { code: ' dup-1 ' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(get('SELECT code FROM storage_node WHERE id=?', ['dup-b']).code, ' dup-1 ');
  r = await patchLoc('dup-b', { code: 'DUP-1' });
  assert.equal(r.statusCode, 200, r.body);

  // 6) 真正改成另一个已被占用的编码（含大小写/空格变体）→ 400，且不落库
  r = await patchLoc('dup-a', { code: 'dup-2' });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /已被冻存盒「另一盒」使用/);
  assert.equal(get('SELECT code FROM storage_node WHERE id=?', ['dup-a']).code, 'DUP-1');

  // 7) 真正改成唯一的新编码 → 200；之后该新编码受同域查重保护
  r = await patchLoc('dup-a', { code: 'RENEW-1' });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(get('SELECT code FROM storage_node WHERE id=?', ['dup-a']).code, 'RENEW-1');
  r = await patchLoc('other-2', { code: ' renew-1 ' });
  assert.equal(r.statusCode, 400);
  assert.match(r.json().error, /已被冻存盒「旧重码盒A改名」使用/);
  r = await postLoc({ kind: 'box', parent_id: dev, name: '新重复', code: 'RENEW-1' });
  assert.equal(r.statusCode, 400);

  // 8) 显式清空编码仍跳过查重（既有口径）
  r = await patchLoc('dup-b', { code: null });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(get('SELECT code FROM storage_node WHERE id=?', ['dup-b']).code, null);
  r = await patchLoc('dup-b', { code: '' });
  assert.equal(r.statusCode, 200, r.body);
});

test('v1.30.9 S3：历史重码盒 权限/层级/回滚/审计 保持既有约束', async () => {
  const { postLoc, patchLoc, putBack, VH, OH, run, get, audits, exec } = await setup();
  const dev = (await postLoc({ kind: 'device', name: '设备S3B' })).json().id;
  const lv = (await postLoc({ kind: 'level', parent_id: dev, name: '1层', code: '1F' })).json().id;
  const ftaDev = (await postLoc({ kind: 'device', name: 'FTA设备', domain: 'fta_dna' })).json().id;
  const ftaLv = (await postLoc({ kind: 'level', parent_id: ftaDev, name: 'FTA层', code: 'F1', domain: 'fta_dna' })).json().id;
  run('INSERT INTO storage_node (id,parent_id,kind,name,code,domain) VALUES (?,?,?,?,?,?)', ['h-a', dev, 'box', '重码A', 'HIST-1', 'isolate']);
  run('INSERT INTO storage_node (id,parent_id,kind,name,code,domain) VALUES (?,?,?,?,?,?)', ['h-b', dev, 'box', '重码B', 'HIST-1', 'isolate']);

  // viewer 无权 PATCH
  let r = await patchLoc('h-b', { parent_id: lv }, VH);
  assert.equal(r.statusCode, 403);
  // operator 不允许夹带非 parent_id 字段
  r = await patchLoc('h-b', { parent_id: lv, name: '越权改名' }, OH);
  assert.equal(r.statusCode, 403);
  // operator 不允许移到 FTA 域
  r = await patchLoc('h-b', { parent_id: ftaLv }, OH);
  assert.equal(r.statusCode, 400);
  // 层级规则：盒不能移到孔位/盒里（用另一盒作目标）
  r = await patchLoc('h-b', { parent_id: 'h-a' }, OH);
  assert.equal(r.statusCode, 400);
  // 目标不存在
  r = await patchLoc('h-b', { parent_id: 'no-such-target' }, OH);
  assert.equal(r.statusCode, 400);

  // 事务回滚：更新失败时位置/编码不变、不残留审计
  exec("CREATE TRIGGER fail_hist_move BEFORE UPDATE OF parent_id ON storage_node WHEN NEW.id='h-b' BEGIN SELECT RAISE(ABORT, 'simulated move failure'); END;");
  r = await patchLoc('h-b', { parent_id: lv }, OH);
  assert.equal(r.statusCode, 500);
  const row = get('SELECT parent_id, code FROM storage_node WHERE id=?', ['h-b']);
  assert.equal(row.parent_id, dev);
  assert.equal(row.code, 'HIST-1');
  assert.equal(audits('h-b').length, 0);
  exec('DROP TRIGGER fail_hist_move;');
  r = await patchLoc('h-b', { parent_id: lv }, OH);
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(audits('h-b').length, 1);

  // 批量放回越权与跨域约束保持
  r = await putBack({ box_ids: ['h-a'], parent_id: lv }, VH);
  assert.equal(r.statusCode, 403);
  r = await putBack({ box_ids: ['h-a'], parent_id: ftaLv }, OH);
  assert.equal(r.statusCode, 403, '操作员批量放回目标为 FTA 域保持既有 403');
  assert.match(r.json().error, /菌域/);
});
