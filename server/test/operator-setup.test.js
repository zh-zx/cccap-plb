import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// 阶段N（操作员工作流）B1：数据结构 + 权限前置
test('阶段N：runMigrations 建表/字典组/阈值规则，且幂等（3 次）', async () => {
  const app = await makeTestApp();
  const { runMigrations } = await import('../src/db/schema.js');
  runMigrations();
  runMigrations(); // 幂等：重复运行不得报错
  const { get, all } = await import('../src/db/connection.js');

  for (const t of ['work_record', 'inspection', 'threshold_rule']) {
    assert.ok(get("SELECT name FROM sqlite_master WHERE type='table' AND name=?", [t]), `表 ${t} 应存在`);
  }
  // subculture_event 新增 work_record_id 列
  const cols = all('PRAGMA table_info(subculture_event)').map((c) => c.name);
  assert.ok(cols.includes('work_record_id'), 'subculture_event 应有 work_record_id 列');

  const opType = all("SELECT code FROM code_value WHERE group_code='op_type'");
  assert.equal(opType.length, 5, 'op_type 字典 5 项');
  const issues = all("SELECT code FROM code_value WHERE group_code='inspect_issue'");
  assert.equal(issues.length, 6, 'inspect_issue 字典 6 项（含 nolabel 编号缺失）');
  assert.ok(issues.some((i) => i.code === 'nolabel'), 'nolabel 编号缺失应已补种');

  const rules = all('SELECT key FROM threshold_rule');
  assert.equal(rules.length, 5, '阈值规则 5 条（4 条基础 + B 阶段 primer.low）');
  assert.ok(rules.some((r) => r.key === 'tube.ln2'));
  assert.ok(rules.some((r) => r.key === 'primer.low'), '引物低量规则应存在');

  await app.close();
});

test('阶段N：字典维护仅管理员（editor 403 / admin 200）', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const dictRoutes = (await import('../src/routes/dict.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(dictRoutes); });

  const ed = await makeUserAndToken(app, { username: 'ed', password: 'p', role: 'editor' });
  const E = { authorization: `Bearer ${ed}`, 'content-type': 'application/json' };
  assert.equal((await app.inject({ method: 'POST', url: '/api/dict', headers: E, payload: { group_code: 'op_type', code: 'x1' } })).statusCode, 403);

  const ad = await makeUserAndToken(app, { username: 'ad', password: 'p', role: 'admin' });
  const A = { authorization: `Bearer ${ad}`, 'content-type': 'application/json' };
  const add = await app.inject({ method: 'POST', url: '/api/dict', headers: A, payload: { group_code: 'op_type', code: 'x2', title_zh: '测试' } });
  assert.equal(add.statusCode, 200);
  // DELETE 同样仅管理员
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/dict/${add.json().id}`, headers: E })).statusCode, 403);
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/dict/${add.json().id}`, headers: A })).statusCode, 200);

  await app.close();
});

test('阶段N：admin 可创建 operator 用户，且 operator 能登录', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const usersRoutes = (await import('../src/routes/users.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(usersRoutes); });

  const admin = await makeUserAndToken(app, { username: 'admin', password: 'admin123', role: 'admin' });
  const A = { authorization: `Bearer ${admin}`, 'content-type': 'application/json' };
  const c = await app.inject({ method: 'POST', url: '/api/users', headers: A, payload: { username: 'op2', password: 'pw12345678', role: 'operator', display_name: '操作员二' } });
  assert.equal(c.statusCode, 200);

  const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: 'op2', password: 'pw12345678' } });
  assert.equal(login.statusCode, 200);
  assert.equal(login.json().user.role, 'operator');

  await app.close();
});
