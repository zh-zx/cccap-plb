import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';
import { run, tx, all, get } from '../src/db/connection.js';
import { postDueReminders } from '../src/services/reminders.js';
import { summary, preservationRisk } from '../src/services/stats.js';
import { runDailyMaintenance } from '../src/services/backup.js';
import authRoutes from '../src/routes/auth.js';
import storageRoutes from '../src/routes/storage.js';
import ftaRoutes from '../src/routes/fta.js';
import healthRoutes from '../src/routes/health.js';

// v1.25.5 大数据量稳定性验收（零功能变更加固）：
// 造 2000 菌株 + 6000 传代事件 + 3000 FTA 样品 + 100 冻存盒，验证
// 提醒投递 / 保藏风险 / 存储总览 / FTA 列表在规模化数据下的响应时间，
// 并验证每日无损维护（旧打印任务只清正文不删行、过期登录日志清理）与深度健康探针新增字段。

const N_ISO = 2000;
const N_BOX = 100;
const SLOTS_PER_BOX = 81;
const N_SAMPLES = 3000;
const N_CARDS = 500;
const N_DNA_SAMPLES = 800;
const N_TUBES = 500; // 每盒 5 支在存管 → 100×5
const N_OPEN_INSPECTIONS = 500; // 每株 1 条未解决「冻存管检查」异常

const pad = (n, w) => String(n).padStart(w, '0');
const sqlTs = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString().slice(0, 19).replace('T', ' ');

// 同步函数取 N 次运行的最小耗时（规避偶发调度噪声；阈值按任务书）
function bestMs(fn, runs = 3) {
  let min = Infinity;
  for (let i = 0; i < runs; i++) {
    const s = performance.now();
    fn();
    min = Math.min(min, performance.now() - s);
  }
  return min;
}
async function bestMsAsync(fn, runs = 3) {
  let min = Infinity;
  for (let i = 0; i < runs; i++) {
    const s = performance.now();
    await fn();
    min = Math.min(min, performance.now() - s);
  }
  return min;
}

let ctxPromise = null;
function ctx() {
  if (!ctxPromise) ctxPromise = build();
  return ctxPromise;
}

async function build() {
  const app = await makeTestApp(async (f) => {
    await f.register(authRoutes);
    await f.register(storageRoutes);
    await f.register(ftaRoutes);
    await f.register(healthRoutes);
  });

  // 一次性建 2 万行种子数据（单事务，避免 N 次 autocommit）
  tx((d) => {
    // 存储树：1 台设备 → 100 盒 → 每盒 81 孔
    d.run("INSERT INTO storage_node (id, parent_id, kind, code, name, domain) VALUES ('dev-1', NULL, 'device', 'DEV1', '测试冻存设备', 'isolate')");
    for (let b = 0; b < N_BOX; b++) {
      d.run('INSERT INTO storage_node (id, parent_id, kind, code, name, domain) VALUES (?,?,?,?,?,?)',
        [`box-${b}`, 'dev-1', 'box', `B${pad(b, 3)}`, `盒${pad(b, 3)}`, 'isolate']);
      for (let s = 0; s < SLOTS_PER_BOX; s++) {
        d.run('INSERT INTO storage_node (id, parent_id, kind, code, name) VALUES (?,?,?,?,?)',
          [`slot-${b}-${s}`, `box-${b}`, 'slot', `${String.fromCharCode(65 + Math.floor(s / 9))}${(s % 9) + 1}`, `${String.fromCharCode(65 + Math.floor(s / 9))}${(s % 9) + 1}`]);
      }
    }

    // 菌株：全部在保、2024-01-01 活化（水介质 12 个月 → 早已过期，触发到期提醒）
    for (let i = 0; i < N_ISO; i++) {
      d.run('INSERT INTO isolate (id, isolate_no, isolation_year, country, region, host, source_org, last_activation_date, status) VALUES (?,?,?,?,?,?,?,?,?)',
        [`iso-${i}`, `CCC-${pad(i, 4)}`, '2023', 'Ecuador', 'Pichincha', 'Solanum tuberosum', 'INIAP', '2024-01-01', '在保']);
    }

    // 传代事件：每株 3 条（activate 2024-01-10 / plate 2024-01-20 / tube 2023-12-01）→ 两条操作规则均应触发
    for (let i = 0; i < N_ISO; i++) {
      d.run('INSERT INTO subculture_event (id, isolate_id, kind, activation_date, result, medium) VALUES (?,?,?,?,?,?)',
        [`ev-${i}-0`, `iso-${i}`, 'activate', '2024-01-10', '成功', 'water']);
      d.run('INSERT INTO subculture_event (id, isolate_id, kind, activation_date, result, medium) VALUES (?,?,?,?,?,?)',
        [`ev-${i}-1`, `iso-${i}`, 'plate', '2024-01-20', '成功', 'water']);
      d.run('INSERT INTO subculture_event (id, isolate_id, kind, activation_date, result, medium) VALUES (?,?,?,?,?,?)',
        [`ev-${i}-2`, `iso-${i}`, 'tube', '2023-12-01', '成功', 'water']);
    }

    // 在存管：每盒 5 支（菌株 0..499 各 1 支），占盒内 slot 0..4
    let tubeN = 0;
    for (let b = 0; b < N_BOX; b++) {
      for (let k = 0; k < 5; k++) {
        d.run('INSERT INTO tube (id, isolate_id, storage_node_id, medium, filled_date, status) VALUES (?,?,?,?,?,?)',
          [`tube-${tubeN}`, `iso-${tubeN}`, `slot-${b}-${k}`, 'water', '2024-05-01', '在存']);
        tubeN++;
      }
    }
    assert.equal(tubeN, N_TUBES);

    // 未解决「冻存管检查」异常：前 500 株各 1 条（盒内红点计数口径 = 行数）
    for (let i = 0; i < N_OPEN_INSPECTIONS; i++) {
      d.run('INSERT INTO inspection (id, inspect_date, category, isolate_id, isolate_no, issue, status) VALUES (?,?,?,?,?,?,?)',
        [`insp-${i}`, '2024-01-01', 'tube', `iso-${i}`, `CCC-${pad(i, 4)}`, '污染', 'open']);
    }

    // FTA：500 张卡（带 sample_year）+ 3000 样品；前 500 挂卡，其后 800 入 DNA 盒孔（每盒 8 孔）
    for (let c = 0; c < N_CARDS; c++) {
      d.run('INSERT INTO fta_card (id, card_no, sample_count, sample_year, country) VALUES (?,?,?,?,?)',
        [`card-${c}`, `FC-${pad(c, 4)}`, 4, '2023', 'Ecuador']);
    }
    const countries = ['Ecuador', 'Peru', 'China', 'Kenya'];
    const years = ['2021', '2022', '2023', '2024'];
    for (let i = 0; i < N_SAMPLES; i++) {
      const cardId = i < N_CARDS ? `card-${i}` : null;
      let dnaNode = null;
      if (i >= N_CARDS && i < N_CARDS + N_DNA_SAMPLES) {
        const di = i - N_CARDS;
        dnaNode = `slot-${Math.floor(di / 8)}-${5 + (di % 8)}`;
      }
      d.run('INSERT INTO fta_sample (id, sample_no, card_id, well_no, host, collect_year, country, province, longitude, latitude, dna_location_node_id, result_status, genotype_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
        [`smp-${i}`, `BD-2024-${pad(i, 5)}`, cardId, (i % 4) + 1, 'Solanum tuberosum', years[i % 4], countries[i % 4], 'Pichincha',
          -78.5 + (i % 100) * 0.01, -0.2 + (i % 100) * 0.01, dnaNode, '未结果', '[]']);
    }
  });

  const token = await makeUserAndToken(app);
  return { app, token };
}

test('规模稳定性：提醒投递 / 保藏风险 / 存储总览 / FTA 列表在 2000 菌株级数据下满足时限', async () => {
  const { app, token } = await ctx();
  const auth = { authorization: `Bearer ${token}` };

  // ---- A1：提醒投递（批量预取后无 N+1；首轮真实投递，计时取去重后的稳定路径）----
  const first = postDueReminders();
  assert.ok(first > 0, `首轮应产生提醒（实际 ${first} 条）`);
  assert.equal(postDueReminders(), 0, '24h 内重复调用不应重复投递（去重语义不变）');
  const remindMs = bestMs(() => postDueReminders());
  assert.ok(remindMs < 250, `postDueReminders 应 < 250ms，实际 ${remindMs.toFixed(1)}ms`);
  console.log(`  [bench] postDueReminders: ${remindMs.toFixed(1)}ms（首轮投递 ${first} 条）`);

  // ---- A2：保藏风险（ROW_NUMBER 取每株最新事件，不再整表载入 JS）----
  const riskMs = bestMs(() => preservationRisk({ limit: 100 }));
  const risk = preservationRisk({ limit: 100 });
  assert.equal(risk.active_total, N_ISO);
  assert.equal(risk.counts.single_tube, N_TUBES);
  assert.equal(risk.counts.no_tube, N_ISO - N_TUBES);
  assert.ok(riskMs < 200, `preservationRisk 应 < 200ms，实际 ${riskMs.toFixed(1)}ms`);
  console.log(`  [bench] preservationRisk: ${riskMs.toFixed(1)}ms`);

  // ---- A3a：存储总览（批量聚合替代逐盒 N+1，JSON 结构与口径不变）----
  const ovMs = await bestMsAsync(async () => {
    const res = await app.inject({ method: 'GET', url: '/api/storage/overview', headers: auth });
    assert.equal(res.statusCode, 200);
  });
  assert.ok(ovMs < 150, `GET /api/storage/overview 应 < 150ms，实际 ${ovMs.toFixed(1)}ms`);
  console.log(`  [bench] GET /api/storage/overview: ${ovMs.toFixed(1)}ms`);

  const ov = (await app.inject({ method: 'GET', url: '/api/storage/overview', headers: auth })).json();
  assert.equal(ov.tree.length, 1);
  assert.equal(ov.tree[0].boxes.length, N_BOX);
  const box0 = ov.tree[0].boxes.find((b) => b.id === 'box-0');
  // 盒 0：81 孔；5 支在存管占 slot0..4；8 个 DNA 样品占 slot5..12；5 株各 1 条未解决冻存管异常
  assert.deepEqual(
    { totalSlots: box0.totalSlots, occupied: box0.occupied, isolates: box0.isolates, abnormal: box0.abnormal, level: box0.level },
    { totalSlots: SLOTS_PER_BOX, occupied: 13, isolates: 5, abnormal: 5, level: null },
  );
  const box99 = ov.tree[0].boxes.find((b) => b.id === 'box-99');
  assert.equal(box99.totalSlots, SLOTS_PER_BOX);
  assert.equal(box99.occupied, 13);

  // ---- A3b：FTA 样品列表（年份下拉缓存不改变返回结构）----
  const ftaMs = await bestMsAsync(async () => {
    const res = await app.inject({ method: 'GET', url: '/api/fta/samples?limit=50', headers: auth });
    assert.equal(res.statusCode, 200);
  });
  assert.ok(ftaMs < 150, `GET /api/fta/samples?limit=50 应 < 150ms，实际 ${ftaMs.toFixed(1)}ms`);
  console.log(`  [bench] GET /api/fta/samples?limit=50: ${ftaMs.toFixed(1)}ms`);

  const fl = (await app.inject({ method: 'GET', url: '/api/fta/samples?limit=50', headers: auth })).json();
  assert.equal(fl.total, N_SAMPLES);
  assert.equal(fl.rows.length, 50);
  assert.deepEqual(fl.year_options.slice().sort(), ['2021', '2022', '2023', '2024']);
  assert.deepEqual(fl.collect_year_options.slice().sort(), ['2021', '2022', '2023', '2024']);
  assert.equal(typeof fl.progress_counts, 'object');
});

test('深度健康检查：db_size_mb 与 memory_rss_mb 字段（只读观测，不影响判定）', async () => {
  const { app } = await ctx();
  const res = await app.inject({ method: 'GET', url: '/api/health?deep=1' });
  assert.equal(res.statusCode, 200);
  const h = res.json();
  assert.equal(h.ok, true);
  assert.equal(h.integrity_ok, true);
  assert.equal(typeof h.db_size_mb, 'number');
  assert.ok(h.db_size_mb > 0, `db_size_mb 应大于 0（实际 ${h.db_size_mb}）`);
  assert.equal(typeof h.memory_rss_mb, 'number');
  assert.ok(h.memory_rss_mb > 0, `memory_rss_mb 应大于 0（实际 ${h.memory_rss_mb}）`);
});

test('每日无损维护：30 天前终态打印任务只清 html 保留行，180 天前登录日志清理', async () => {
  await ctx();
  // 终态（completed/cancelled）超 30 天 → 只清 html；pending 与近期 completed 不动
  run("INSERT INTO print_job (id, status, html, created_at) VALUES ('pj-old-done','completed','<html>old done</html>',?)", [sqlTs(40)]);
  run("INSERT INTO print_job (id, status, html, created_at) VALUES ('pj-old-cancel','cancelled','<html>old cancel</html>',?)", [sqlTs(40)]);
  run("INSERT INTO print_job (id, status, html, created_at) VALUES ('pj-old-pending','pending','<html>still waiting</html>',?)", [sqlTs(40)]);
  run("INSERT INTO print_job (id, status, html, created_at) VALUES ('pj-recent-done','completed','<html>recent</html>',?)", [sqlTs(3)]);
  run("INSERT INTO login_log (id, username, action, created_at) VALUES ('ll-old','admin','login',?)", [sqlTs(200)]);
  run("INSERT INTO login_log (id, username, action, created_at) VALUES ('ll-recent','admin','login',?)", [sqlTs(10)]);

  const r = runDailyMaintenance({ force: true });
  assert.ok(r, '维护应执行');
  assert.equal(r.printJobsSlimmed, 2);
  assert.equal(r.loginLogsPurged, 1);
  assert.equal(r.optimized, true);

  const jobs = new Map(all('SELECT id, status, html FROM print_job').map((j) => [j.id, j]));
  // 行全部保留（历史不删），只有超期终态任务的正文被清空
  assert.equal(jobs.size, 4);
  assert.equal(jobs.get('pj-old-done').html, '');
  assert.equal(jobs.get('pj-old-cancel').html, '');
  assert.equal(jobs.get('pj-old-pending').html, '<html>still waiting</html>');
  assert.equal(jobs.get('pj-recent-done').html, '<html>recent</html>');
  // 登录日志：旧删新留
  assert.equal(get("SELECT COUNT(*) c FROM login_log WHERE id='ll-old'").c, 0);
  assert.equal(get("SELECT COUNT(*) c FROM login_log WHERE id='ll-recent'").c, 1);
  // 业务历史表不受维护影响（抽验传代事件与审计日志）
  assert.equal(get('SELECT COUNT(*) c FROM subculture_event').c, N_ISO * 3);
});

test('统计缓存写入即失效：summary 与年份下拉在新增/修改后立刻反映最新值', async () => {
  const { app, token } = await ctx();
  const auth = { authorization: `Bearer ${token}` };

  // summary：初值 → 插入一条 → 立刻 +1
  const s1 = summary();
  assert.equal(s1.samples_total, N_SAMPLES);
  run("INSERT INTO fta_sample (id, sample_no, country, collect_year, result_status) VALUES ('smp-cache-1','BD-2099-00001','Chile','2099','未结果')");
  const s2 = summary();
  assert.equal(s2.samples_total, N_SAMPLES + 1, '新增后 summary 应立即看到最新总数');
  assert.ok(s2.by_country.some((r) => r.k === 'Chile'), '新增国家应立刻出现在分组里');

  // 纯 UPDATE（行数/rowid 不变）也必须让缓存失效：改国别后立即反映
  run("UPDATE fta_sample SET country='Bolivia' WHERE id='smp-cache-1'");
  const s3 = summary();
  assert.ok(s3.by_country.some((r) => r.k === 'Bolivia'), 'UPDATE 后 summary 应立即反映新国别');
  assert.ok(!s3.by_country.some((r) => r.k === 'Chile'), '旧国别不应残留（该样品已改到 Bolivia）');

  // 年份下拉：新增散样 + UPDATE 采集年，两次都应立刻反映
  const y1 = (await app.inject({ method: 'GET', url: '/api/fta/samples?limit=1', headers: auth })).json();
  assert.ok(y1.collect_year_options.includes('2099'), '新增样品的采集年应立刻出现在下拉里');
  run("UPDATE fta_sample SET collect_year='2098' WHERE id='smp-cache-1'");
  const y2 = (await app.inject({ method: 'GET', url: '/api/fta/samples?limit=1', headers: auth })).json();
  assert.ok(y2.collect_year_options.includes('2098'), 'UPDATE 采集年后下拉应立即更新');
  assert.ok(!y2.collect_year_options.includes('2099'), '旧年份不应残留');
});
