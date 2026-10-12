# CCCAP-PLB 阶段 3（分析统计 + 地图可视化）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development。步骤用 `- [ ]` 跟踪。

**Goal:** 把 FTA 样品与菌株数据变成可视化洞察——KPI 概览、按国别/基因型/年份/寄主/结果的图表，以及基于 GPS 的世界地图打点（按结果/基因型着色）。

**Architecture:** 后端加只读聚合接口（SQLite 聚合 + `json_each` 展开多值基因型；地图点支持网格聚合以扛数十万级）；前端用自托管 ECharts（离线世界地图 `public/world.json` 运行时 fetch），图表主题取自设计令牌、亮/暗自适应；懒加载地图数据/echarts geo 以免主包膨胀。

**Tech Stack:** 同阶段0-2；新增 `echarts`（已装）。

**约定：** 端口7801/前端5173；测试 `npm test`；测试先设 `PLB_DB_PATH` 再 import；提交 `-c user.name="cccap" -c user.email="cccap@local"`；中文 HTTP 验证用 Python urllib；vite 必须 `cd client && npm run dev` 起（代理才生效）。

---

## 文件结构
```
server/src/services/stats.js        # 新：聚合 SQL（结果/国别/基因型/年份/寄主 + 地图点/网格聚合）
server/src/routes/stats.js          # 新：/api/stats/summary | /api/stats/map | /api/stats/isolates
server/src/index.js                 # 改：注册 stats
server/test/stats.test.js           # 新
client/src/components/chart.tsx     # 新：useChart(echarts option, 主题/暗色自适应) + Chart 组件
client/src/pages/analytics/AnalyticsHub.tsx  # 新：标签 统计 | 地图
client/src/pages/analytics/Charts.tsx        # 新：KPI + 图表
client/src/pages/analytics/MapView.tsx       # 新：世界地图 + GPS 打点
client/src/App.tsx                  # 改：#/stats 启用 + 路由
```

---

## 后端

### Task D1：统计与地图接口（TDD）

**Files:** Create `server/src/services/stats.js`、`server/src/routes/stats.js`；改 index.js；Test `server/test/stats.test.js`

- [ ] **Step 1：** 失败测试 `server/test/stats.test.js`（建若干样品含多值基因型+GPS → summary 分桶正确；map 返回点与 by_country；网格聚合）：
```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, makeUserAndToken } from './helpers.js';

test('统计：分桶 + 地图点 + 网格聚合', async () => {
  const authRoutes = (await import('../src/routes/auth.js')).default;
  const ftaRoutes = (await import('../src/routes/fta.js')).default;
  const statsRoutes = (await import('../src/routes/stats.js')).default;
  const app = await makeTestApp(async (f) => { await f.register(authRoutes); await f.register(ftaRoutes); await f.register(statsRoutes); });
  const tok = await makeUserAndToken(app);
  const H = { authorization: `Bearer ${tok}`, 'content-type': 'application/json' };
  await app.inject({ method: 'POST', url: '/api/fta/cards', headers: H, payload: { card_no: 'S1', sample_count: 2 } });
  const cid = (await app.inject({ url: '/api/fta/cards?q=S1', headers: H })).json().rows[0].id;
  await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'S1-1', card_id: cid, country: 'CN', host: 'potato', collect_year: '2023', genotype: 'EU_13_A2, US_1', latitude: 39.9, longitude: 116.4 } });
  await app.inject({ method: 'POST', url: '/api/fta/samples', headers: H, payload: { sample_no: 'S1-2', card_id: cid, country: 'CN', host: 'tomato', collect_year: '2023', genotype: 'EU_13_A2', result_status: 'Failed', latitude: 39.95, longitude: 116.35 } });

  const s = (await app.inject({ url: '/api/stats/summary', headers: H })).json();
  assert.equal(s.samples_total, 2);
  assert.ok(s.by_country.find(x => x.k === 'CN').c === 2);
  assert.ok(s.by_genotype.find(x => x.k === 'EU_13_A2').c === 2);   // 多值展开
  assert.ok(s.by_result.find(x => x.k === 'Failed').c === 1);

  const m = (await app.inject({ url: '/api/stats/map', headers: H })).json();
  assert.equal(m.points.length, 2);
  assert.equal(m.by_country[0].k, 'CN');

  const g = (await app.inject({ url: '/api/stats/map?bucket=0.5', headers: H })).json();   // 同网格合并
  assert.ok(g.points.every(p => p.count >= 1));
});
```
- [ ] **Step 2：** FAIL。
- [ ] **Step 3：** 建 `server/src/services/stats.js`：
```js
import { all } from '../db/connection.js';
const rows = (sql, p = []) => all(sql, p).map(r => ({ k: r.k, c: r.c }));

export function summary() {
  return {
    samples_total: all('SELECT COUNT(*) c FROM fta_sample')[0].c,
    isolates_total: all('SELECT COUNT(*) c FROM isolate')[0].c,
    by_result: rows("SELECT result_status k, COUNT(*) c FROM fta_sample GROUP BY result_status"),
    by_country: rows("SELECT country k, COUNT(*) c FROM fta_sample WHERE country IS NOT NULL AND country<>'' GROUP BY country ORDER BY c DESC"),
    by_host: rows("SELECT COALESCE(NULLIF(host,''),'未注明') k, COUNT(*) c FROM fta_sample GROUP BY k ORDER BY c DESC"),
    by_year: rows("SELECT COALESCE(NULLIF(collect_year,''),'未填') k, COUNT(*) c FROM fta_sample GROUP BY k ORDER BY k"),
    by_genotype: rows("SELECT j.value k, COUNT(*) c FROM fta_sample s, json_each(s.genotype_json) j WHERE s.genotype_json <> '[]' GROUP BY k ORDER BY c DESC LIMIT 25"),
  };
}
export function mapPoints({ bucket } = {}) {
  if (bucket && bucket > 0) {
    return { mode: 'grid', points: all(
      'SELECT ROUND(longitude/?)*? lng, ROUND(latitude/?)*? lat, COUNT(*) c FROM fta_sample WHERE longitude IS NOT NULL AND latitude IS NOT NULL GROUP BY lng, lat',
      [bucket, bucket, bucket, bucket]).map(r => ({ lng: r.lng, lat: r.lat, count: r.c })) };
  }
  const points = all("SELECT longitude lng, latitude lat, country, host, result_status result, genotype_json g FROM fta_sample WHERE longitude IS NOT NULL AND latitude IS NOT NULL LIMIT 20000")
    .map(r => ({ lng: r.lng, lat: r.lat, country: r.country, host: r.host, result: r.result, genotypes: JSON.parse(r.g || '[]') }));
  return { mode: 'raw', points };
}
export function byCountry() { return rows("SELECT country k, COUNT(*) c FROM fta_sample WHERE country IS NOT NULL AND country<>'' AND (longitude IS NOT NULL) GROUP BY country ORDER BY c DESC"); }
```
- [ ] **Step 4：** 建 `server/src/routes/stats.js`：
```js
import { authMiddleware } from '../middleware/auth.js';
import { summary, mapPoints, byCountry } from '../services/stats.js';
import { all } from '../db/connection.js';
import { cycleMonths, computeDue } from '../services/isolate.js';

export default async function statsRoutes(fastify) {
  fastify.get('/api/stats/summary', { preHandler: [authMiddleware] }, async () => {
    const isoDue = all('SELECT id,last_activation_date FROM isolate').map(r => {
      const cur = all("SELECT medium FROM tube WHERE isolate_id=? AND status='在存' ORDER BY filled_date DESC LIMIT 1", [r.id])[0];
      return computeDue(r.last_activation_date, cycleMonths(cur?.medium));
    });
    return { ...summary(), due_overdue: isoDue.filter(d => d.overdue).length, due_soon: isoDue.filter(d => d.due_soon).length };
  });
  fastify.get('/api/stats/map', { preHandler: [authMiddleware] }, async (req) => {
    const bucket = parseFloat(req.query.bucket) || 0;
    return { ...mapPoints({ bucket }), by_country: byCountry() };
  });
}
```
- [ ] **Step 5：** index.js 注册 `statsRoutes`（`import` + `await fastify.register`）。
- [ ] **Step 6：** `node --test test/stats.test.js` PASS；`npm test` 全绿。Commit `feat(phase3): 统计与地图聚合接口(分桶/网格/多值基因型)+测试`

---

## 前端（设计系统 + ECharts）

### Task H1：图表底座 + 统计页
- [ ] `client/src/components/chart.tsx`：封装 ECharts。`useChartOption(ref, optionFactory, deps)`：读取 `getComputedStyle(document.documentElement)` 里的令牌（accent/ok/warn/danger/text/border）与 `data-theme` 决定配色与文字色；`echarts.init(el, null, {renderer:'svg'})`；监听窗口 resize + `data-theme`/`data-accent` 变化重设；组件卸载 dispose。导出 `<Chart option={...} style={...}/>`。按需 `import { init } from 'echarts/core'` + 用到的组件（Bar/Pie/Line + Grid/Tooltip/Legend + CanvasRenderer 或 SVGRenderer）。
- [ ] `client/src/pages/analytics/Charts.tsx`：`GET /api/stats/summary`；顶部 `StatCard` 行（样品总数/菌株/逾期/临期，Fraunces 大数字）；图卡网格：按国别(条形 Top10)、按结果(环图)、按基因型(横向条形)、按年份(柱/线)、按寄主(饼)。图卡用 `.card`，标题 `.label`。加载骨架。
- [ ] build+tsc 干净。Commit `feat(phase3): ECharts图表底座+统计页(KPI/国别/结果/基因型/年份/寄主)`

### Task H2：地图页
- [ ] `client/src/pages/analytics/MapView.tsx`：
  - 懒加载：`const echarts = await import('echarts/core')` + geo 组件 + `const geo = await (await fetch('/world.json')).json(); echarts.registerMap('world', geo)`。
  - `GET /api/stats/map`（默认 raw）。切换维度：结果着色 / 基因型着色 / 网格聚合（`?bucket=0.5`）。
  - ECharts `geo:{map:'world'}` 主题化底色（纸底/描边），`scatter` 系列 `coordinateSystem:'geo'`，data=`[[lng,lat,count], ...]`，颜色按 result 语义色（danger 逾期Failed / warn 存疑 / ok 成功），`symbolSize` 随 count；tooltip 显示国家/数量/结果；legend 或 `visualMap`。
  - 右上控制：维度选择 + 聚合开关；左下每国数量条形小图或 tooltip 聚合。
- [ ] build+tsc。Commit `feat(phase3): 世界地图GPS打点(按结果/基因型着色+网格聚合)`

### Task H3：AnalyticsHub + 导航
- [ ] `client/src/pages/analytics/AnalyticsHub.tsx`：标签 统计 | 地图（切换渲染 Charts/MapView）。
- [ ] `App.tsx`：`#/stats` NAV `live:true`；路由分派加 `route.startsWith('#/stats') ? <AnalyticsHub/> : ...`。
- [ ] build+tsc。Commit `feat(phase3): 分析中心标签壳+导航接入`

---

## 阶段 3 验收
- [ ] `npm test` 全绿（含统计接口测试）
- [ ] 后端 Python urllib：`/api/stats/summary` 各分桶正确（多值基因型 EU_13_A2 计 2）；`/api/stats/map?bucket=0.5` 网格合并
- [ ] 前端 localhost:5173：「分析·地图」→ 统计页 KPI + 5 张图表渲染、随 accent/暗色换色；地图页世界底图 + GPS 点着色 + 聚合切换
- [ ] 数十万级预案：地图默认走网格聚合、图表走后端聚合（不拉明细）

## 说明
- 地图先做 **GPS 散点**（避开 code→国家名映射）；如需**按国家填色 choropleth**，另需一张「CN→China」映射表，留作后续。
- ECharts 与 world.json 懒加载，不进主包。
