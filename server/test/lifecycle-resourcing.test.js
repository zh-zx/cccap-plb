import { test } from 'node:test';
import assert from 'node:assert/strict';
import XLSX from 'xlsx';
import { makeTestApp, makeUserAndToken } from './helpers.js';

const daysAgo = (n) => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

test('全周期留痕：长势不良保留在存管与提醒、失活/丢失不删记录进入待补引统计并支持重引自动复保', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const isoRoutes = (await import('../src/routes/isolates.js')).default;
  const wrRoutes = (await import('../src/routes/work-records.js')).default;
  const inspRoutes = (await import('../src/routes/inspections.js')).default;
  const todosRoutes = (await import('../src/routes/todos.js')).default;
  const statsRoutes = (await import('../src/routes/stats.js')).default;
  const exportRoutes = (await import('../src/routes/export.js')).default;

  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes);
    await f.register(isoRoutes);
    await f.register(wrRoutes);
    await f.register(inspRoutes);
    await f.register(todosRoutes);
    await f.register(statsRoutes);
    await f.register(exportRoutes);
  });

  const adminTok = await makeUserAndToken(app, { username: 'adm_lc', role: 'admin' });
  const opTok = await makeUserAndToken(app, { username: 'op_lc', role: 'operator' });
  const H = { authorization: `Bearer ${adminTok}`, 'content-type': 'application/json' };
  const { run, get } = await import('../src/db/connection.js');

  run("INSERT INTO storage_node (id, kind, domain, name, parent_id) VALUES ('dev1','device','isolate','冰箱1',NULL)");
  run("INSERT INTO storage_node (id, kind, domain, name, parent_id) VALUES ('box1','box','isolate','盒1','dev1')");
  run("INSERT INTO storage_node (id, kind, domain, name, parent_id) VALUES ('slot1','slot','isolate','A1','box1')");
  run("INSERT INTO storage_node (id, kind, domain, name, parent_id) VALUES ('slot2','slot','isolate','A2','box1')");

  // 1) 创建两株菌：ISO-POOR（来自农科院）、ISO-LOST（来自农科院）
  const rPoor = await app.inject({
    method: 'POST', url: '/api/isolates', headers: H,
    payload: { isolate_no: 'ISO-POOR', source_org: '中国农科院蔬菜所', last_activation_date: daysAgo(400) },
  });
  const isoPoor = rPoor.json().id;
  const rLost = await app.inject({
    method: 'POST', url: '/api/isolates', headers: H,
    payload: { isolate_no: 'ISO-LOST', source_org: '中国农科院蔬菜所', last_activation_date: daysAgo(400) },
  });
  const isoLost = rLost.json().id;

  // 各放 1 支冻存管
  await app.inject({ method: 'POST', url: `/api/isolates/${isoPoor}/tubes`, headers: H, payload: { storage_node_id: 'slot1', medium: 'water', filled_date: daysAgo(400) } });
  await app.inject({ method: 'POST', url: `/api/isolates/${isoLost}/tubes`, headers: H, payload: { storage_node_id: 'slot2', medium: 'water', filled_date: daysAgo(400) } });

  // 2) 把 ISO-POOR 标为「长势不良」：必须保留在存冻存管、继续参与到期提醒、且进入 poor_health 预警
  const mkPoor = await app.inject({
    method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'discard', op_date: daysAgo(1), isolate_ids: [isoPoor], discard_status: '长势不良' },
  });
  assert.equal(mkPoor.statusCode, 200);
  assert.equal(mkPoor.json().tubesReleased, 0, '标记长势不良不得释放现有在存冻存管');
  assert.equal(get("SELECT COUNT(*) c FROM tube WHERE isolate_id=? AND status='在存'", [isoPoor]).c, 1);

  // 3) 把 ISO-LOST 标为「丢失」：菌株与冻存管历史完整保留不删除，仅释放物理孔位（标为移出）
  const mkLost = await app.inject({
    method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'discard', op_date: daysAgo(1), isolate_ids: [isoLost], discard_status: '丢失' },
  });
  assert.equal(mkLost.statusCode, 200);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [isoLost]).status, '丢失');
  assert.equal(get('SELECT COUNT(*) c FROM tube WHERE isolate_id=?', [isoLost]).c, 1, '旧冻存管历史记录不得删除');
  assert.equal(get("SELECT COUNT(*) c FROM tube WHERE isolate_id=? AND status='在存'", [isoLost]).c, 0);

  // 台账默认仍展示所有菌株（含丢失与长势不良），且 ?attention=1 精准命中两者
  const listAll = (await app.inject({ url: '/api/isolates?limit=50', headers: H })).json();
  assert.equal(listAll.total, 2, '默认台账必须保留显示失活/丢失菌株');
  const listAtt = (await app.inject({ url: '/api/isolates?attention=1&limit=50', headers: H })).json();
  assert.equal(listAtt.total, 2);

  // 4) 保藏风险与按来源院所统计：poor_health=1、needs_resourcing=1、by_source_org 汇总农科院
  const risk = (await app.inject({ url: '/api/stats/preservation-risk', headers: H })).json();
  assert.equal(risk.counts.poor_health, 1);
  assert.equal(risk.counts.needs_resourcing, 1);
  const org = risk.by_source_org.find(x => x.source_org === '中国农科院蔬菜所');
  assert.ok(org && org.needs_resourcing === 1 && org.poor_health === 1);

  // 5) 一键导出补引清单 Excel（operator 403，admin 200 且含两株与来源院所）
  assert.equal((await app.inject({ url: '/api/export/resourcing', headers: { authorization: `Bearer ${opTok}` } })).statusCode, 403);
  const exp = await app.inject({ url: '/api/export/resourcing', headers: H });
  assert.equal(exp.statusCode, 200);
  const wb = XLSX.read(exp.rawPayload, { type: 'buffer' });
  const sheetRows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
  assert.equal(sheetRows.length, 2);
  assert.ok(sheetRows.some(r => r['菌株号'] === 'ISO-LOST' && r['来源院所'] === '中国农科院蔬菜所'));
  assert.ok(sheetRows.some(r => r['菌株号'] === 'ISO-POOR' && String(r['预警/补引原因']).includes('长势不良')));

  // 6) 统一待办口径验证：/api/todos 与 /api/operator/todo 对同一组异常与传代窗口返回完全一致的数量
  await app.inject({ method: 'POST', url: '/api/work-records', headers: H, payload: { op_type: 'activate', op_date: daysAgo(20), isolate_ids: [isoPoor] } });
  const inspRes = await app.inject({ method: 'POST', url: '/api/inspections', headers: H, payload: { isolate_code: 'ISO-POOR', category: 'plate', issue: 'abnormal' } });
  assert.equal(inspRes.statusCode, 200);
  // 给已丢失菌株放一条 20 天前的活化历史，验证不会污染两套待办
  run("INSERT INTO subculture_event (id, isolate_id, kind, activation_date) VALUES ('ev-lost',?,'activate',?)", [isoLost, daysAgo(20)]);

  const t1 = (await app.inject({ url: '/api/todos', headers: H })).json();
  const t2 = (await app.inject({ url: '/api/operator/todo', headers: H })).json();
  assert.equal(t1.anomalies.length, t2.counts.open_inspections, '异常待办数量双端必须一致');
  assert.equal(t1.windows.filter(w => w.kind === 'activate').length, t2.counts.pending_activate, '活化待办数量双端必须一致');
  assert.ok(!t1.windows.some(w => w.isolate_id === isoLost), '已丢失停保菌株不应刷传代作业窗口');
  assert.ok(t1.anomalies.some(a => a.isolate_no === 'ISO-POOR' && a.location?.includes('A1')), '待办异常应附带库位路径');

  // 7) 重新要回自动复保：ISO-LOST 重新引回后录入活化 → 自动恢复为「在保」；ISO-POOR 转冻存管 → 自动恢复为「在保」
  const recover = await app.inject({
    method: 'POST', url: '/api/work-records', headers: H,
    payload: { op_type: 'activate', op_date: daysAgo(0), isolate_ids: [isoLost], note: '从原保存单位重新引回' },
  });
  assert.equal(recover.statusCode, 200);
  assert.equal(recover.json().statusRestored, 1);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [isoLost]).status, '在保', '重新引回录活化应自动恢复「在保」');

  const recoverPoor = await app.inject({
    method: 'POST', url: `/api/isolates/${isoPoor}/tubes`, headers: H,
    payload: { storage_node_id: 'slot2', medium: 'water', filled_date: daysAgo(0) },
  });
  assert.equal(recoverPoor.statusCode, 200);
  assert.equal(recoverPoor.json().autoRestored, true);
  assert.equal(get('SELECT status FROM isolate WHERE id=?', [isoPoor]).status, '在保', '长势不良菌株重新入在存管应自动恢复「在保」');
});
