import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

// 到期自动投递：逾期菌株应产出 type='due' 全局消息；同日重复调用不重复投递
test('到期提醒：投递一条 due 消息且同日二次调用去重', async () => {
  await makeTestApp();
  const { run, get, all } = await import('../src/db/connection.js');
  const { postDueReminders } = await import('../src/services/reminders.js');
  run('INSERT INTO isolate (id,isolate_no,last_activation_date) VALUES (?,?,?)', ['iso-due-1', 'PI-D01', '2020-01-01']);
  run("INSERT INTO tube (id,isolate_id,medium,filled_date,status) VALUES (?,?,?,?,?)", ['tube-1', 'iso-due-1', 'water', '2020-01-01', '在存']);
  const n1 = postDueReminders();
  assert.ok(n1 >= 1);
  const msg = get("SELECT * FROM sys_message WHERE type='due' AND ref_table='isolate' AND ref_id=?", ['iso-due-1']);
  assert.ok(msg);
  assert.equal(msg.title, '菌株逾期：PI-D01');
  assert.equal(msg.user_id, null); assert.equal(msg.role, null);
  const n2 = postDueReminders();
  assert.equal(n2, 0); // 同日去重
  assert.equal(all("SELECT COUNT(*) c FROM sys_message WHERE type='due' AND ref_id=?", ['iso-due-1'])[0].c, 1);
});

// 消息中心：全局 due 消息对普通用户可见；read-all 后未读归零
test('消息中心：/api/messages 可见到期消息，read-all 全部标为已读', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const msgRoutes = (await import('../src/routes/messages.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(msgRoutes); });
  const { run } = await import('../src/db/connection.js');
  const { postDueReminders } = await import('../src/services/reminders.js');
  run('INSERT INTO isolate (id,isolate_no,last_activation_date) VALUES (?,?,?)', ['iso-due-2', 'PI-D02', '2020-01-01']);
  postDueReminders();
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}` };
  const list = (await app.inject({ url: '/api/messages', headers: H })).json();
  assert.ok(list.unread >= 1);
  assert.equal(list.items[0].ref_table, 'isolate');
  const ra = (await app.inject({ method: 'POST', url: '/api/messages/read-all', headers: H })).json();
  assert.ok(ra.marked >= 1);
  const list2 = (await app.inject({ url: '/api/messages', headers: H })).json();
  assert.equal(list2.unread, 0);
});
