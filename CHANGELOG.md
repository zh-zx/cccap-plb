# 更新日志 CHANGELOG

本项目所有版本变更都在此记录（Keep a Changelog 风格，中文）。**约定：每次合入的改动都追加一条。** 版本号按阶段推进。

格式：`新增 Added / 变更 Changed / 修复 Fixed / 待办 TODO`。

---

## 如何运行
- **一键启动（推荐，Windows）**：双击仓库根目录 `启动系统.bat`（首次自动安装依赖并构建前端），以 **HTTPS 单端口 8443** 托管前端/接口/WS，并自动打开浏览器；手机同 Wi‑Fi 扫码即可访问。首次需先右键 `首次放行防火墙.bat` 以管理员身份运行；可用 `创建桌面快捷方式.bat` 生成桌面图标。详见 `启动说明.md`。⚠️ 根目录四个 `.bat` 必须保持 **ANSI/GBK（CP936）** 编码，勿改为 UTF-8、也不要在脚本里执行 `chcp 65001`，否则 cmd 会错位读取并报 `'B]' 不是内部或外部命令`。
- 后端：`cd server && npm install && node src/index.js`（默认端口 7801；env `PLB_PORT`、`PLB_DB_PATH`；env `PLB_HTTPS=1` 时以 HTTPS 启动、端口默认 8443）。首次自动建库并生成管理员 `admin/admin123`（请尽快改密）。
- 前端：`cd client && npm install && npm run dev`（务必在 client 目录内启动，否则 /api 代理失效）。默认 5173。
- 打印代理（装在接打印机的电脑）：`cd print-agent && npm install`，之后双击 `start-agent.bat` 或 `npm start`；配置见 `print-agent/agent.json`（参考 `agent.example.json`），BarTender/ZPL 用法见「系统设置 → 帮助说明」。
- 测试：`cd server && npm test`。AI 接入：MCP(stdio `npx cccap-plb-mcp`)、`/mcp`(HTTP)、REST(`/api/ai/*`)、CLI(`plb`)，令牌在「系统设置 → AI 接入」发放。
- 自动变更流水：`sh scripts/install-git-hooks.sh` 安装 git 钩子后，每次提交自动追加一行到 `CHANGELOG.log.md`；人工整理的版本记录仍在本文件。

---

## [1.30.11] - 2026-12-18（第五批性能：M2 测量夹具更正 + M1 `GET /api/storage/boxes` 作用域化）

> 在 v1.30.10 未提交工作区之上继续；**未提交 Git、未重启生产服务、未写生产库 `server/data/resourcetrack.db`、未触碰真实打印机/8443 进程、未自动修改存量业务数据**。全部性能与端到端验证使用仓库外独立夹具 `C:\tmp\plb-perf-v1311` 与 `C:\tmp\plb-e2e-v13{07,08,09,10}` 内各自新建的独立临时库并显式设置 `PLB_DB_PATH`（运行前后仓库 `server/data` 快照一致）。**口径**：性能数据为 127.0.0.1（loopback）测量，不代表真实局域网端到端（LAN 端到端仍标「未验证」）；夹具为固定种子的合成数据，非生产数据。

### 变更 Changed — M1 `GET /api/storage/boxes` 作用域化（`server/src/routes/storage.js`）

- 原实现每次请求把所有 `kind='box'` 行连同祖先链全量回溯，并对全部盒执行 `overviewBoxStats()` 全量统计后才分页；即使只精确查 1 个盒也随总盒数线性变慢（v1.30.7 测得 500 盒≈80ms、1000 盒≈320ms、5000 盒≈1.4s）。改为三段式：
  1. **只读盒行**：`SELECT rowid AS _rowid, id, parent_id, kind, code, name, meta_json, domain FROM storage_node WHERE kind='box'`（查询计划 `SEARCH storage_node USING INDEX idx_storage_kind_domain (kind=?)`），按 `ids` / `domain` 过滤得候选集合；
  2. **祖先按需批量回溯**：按层 BFS 批量预取候选的祖先节点（每层 `id IN (...)` 分块 400，最多 16 层，`SELECT id, parent_id, name, code FROM storage_node WHERE id IN (...)`），在内存中组装 `path`/`trail` 并做 `q`/`code` 精确与模糊匹配；
  3. **仅对当前分页计算统计**：排序并 `slice(offset, offset + effLimit)` 后，只对当页盒调用新增 `boxStatsForIds(boxIds)`（分块 400）：孔位数 `GROUP BY parent_id`；在存管/关联菌株（`t.status='在存'`）；slot 的 DNA 位置（`fta_sample.dna_location_node_id`）；开放 tube 巡检按菌株分块 `GROUP BY isolate_id`。结果以 `{...row, totalSlots, occupied, isolates, abnormal}` 追加，保持响应键序。
- **业务语义保持不变**：权限、`domain` / `q` / `code` / `exact` / `limit` / `offset` / `ids` 规则、行对象字段与键序、排序规则（`exact` 命中时精确优先 → `path` → `name`）均与原实现一致。因新查询走 `idx_storage_kind_domain` 返回顺序为 `(domain, rowid)` 而非纯 `rowid`，比较器末尾补 `(a._rowid - b._rowid)` tie-break 以复现旧全表 `rowid` 稳定序（`_rowid` 仅内部使用，不出现在响应中）；成环/超 16 层数据与旧 `trailOf` 行为一致。
- `overviewBoxStats()`、`boxRow()` 与 `GET /api/storage/overview` 原样保留未动；**未新增索引、未改 schema、未改存量数据**。`EXPLAIN QUERY PLAN` 已逐条核对全部走索引（`idx_storage_kind_domain`、`idx_storage_parent`、`idx_tube_slot_status`、`idx_sample_dna_loc` 覆盖索引、`idx_inspection_isolate`）。

### 变更 Changed — M2 测量夹具更正（仓库外 `C:\tmp\plb-perf-v1311`，不改任何业务代码）

- 旧 `C:\tmp\plb-perf\measure.mjs` 保持只读、**未重跑、未修改**，原实验记录原样保留；在其旁新建可复核的替代夹具 `C:\tmp\plb-perf-v1311`（造数 / 服务 / 采样器 / 请求驱动四进程分离；`runs/<label>-<tier>-<stamp>/perf.db` 独立临时库；成功样本与非 2xx 分开计数；并发分别记录单请求、整轮与吞吐量；RSS 峰值 + 峰值后回落 + 15 分钟空闲 CPU；仓库 `server/data` 前后快照比对）。
- **attempt1 作废**（留证：`results/baseline-v1310-attempt1-ABORTED-fixture-defect.md`）：第一次基线在 `todos` 场景每次约 13s 卡死。根因是旧夹具从未给 `kind='tube'` 的 `subculture_event` 写 `new_tube_id`（全 NULL），`ANALYZE` 后 `sqlite_stat1` 记 `idx_subculture_new_tube = "35000 35000"`，SQLite 规划器对 v1.30.8 H4 的 `realTubeSql()`（`NOT EXISTS (SELECT 1 FROM subculture_event te WHERE te.new_tube_id = t.id ...)`）改选 `SCAN te`（每管扫全表，O(管×事件)）。
- **更正**：`seed.mjs` 为 `kind='tube'` 的事件写入真实存在的 `new_tube_id`（`tube-((i*7)%tubes)`，与生产形态一致；`result='成功'`、`applied=1` 不变，`realTubeSql` 业务语义不变）；统计分析副本验证 `sqlite_stat1` 变为 `"35000 7"`、计划转为 `SEARCH te USING INDEX idx_subculture_new_tube (new_tube_id=?)`、`buildTubeLocationLookup()` 13,022.8ms → 15.7ms、`collectTodos()` 112.3ms → 115.3ms。**修复前基线（attempt2）与修复后（after-v1311）均使用更正后的同一夹具与种子。**
- **顺带观察（未改代码，待拍板）**：若真实库 `subculture_event.new_tube_id` 几乎全 NULL 且跑过 `ANALYZE`，生产库也可能命中同一坏计划使待办/提醒变慢（参见「待拍板」）。

### 新增 Added — 测试

- `server/test/v1-30-11-storage-boxes-scope.test.js`（344 行，2 例）：
  - **语义回归**：以独立单盒 SQL oracle 对照新实现，覆盖 `domain` / `q` / `code` / `exact` / `ids` / `limit` / `offset` / 排序 / `trail` / `path` / 统计字段 / 响应键序 / 异常输入。
  - **规模复现**：1200 盒 / 81 孔合计约 98,420 节点 / 6000 菌株 / 12,000 管 / 12,000 巡检 / 500 DNA 卡 / 3000 样品夹具；exact `code=BOX-01199` 与 page `limit=50&offset=0` 各 15 次（warm 2）；断言分页统计与 oracle 一致且 **P95 < 100ms**。
- 修复前失败存证：旧实现下 `语义回归` 通过（修正测试自身两处夹具笔误后），`规模复现` 失败——`exact P50=214.5ms P95=225.94ms`、`page P50=216.15ms P95=221.75ms`，`✖ 规模复现 … 精确查盒 P95=225.94ms 超过 100ms`（`results/prefix-storage-boxes-test.log`）。
- 修复后：`✔ 语义回归 (318.87ms)`、`[perf v1.30.11] boxes fixture boxes=1200 nodes≈98420 | exact P50=5.63ms P95=6.27ms max=6.27ms | page P50=9.5ms P95=13.92ms max=13.92ms`、`✔ 规模复现 (1033.79ms)`，pass 2 / fail 0（`results/postfix-storage-boxes-test.log`）。

### 测试与验证

- 单测/构建（修复后）：`cd server && npm test` → **344/344 通过**；`cd print-agent && npm test` → **40/40 通过**；`cd client && node --test tests/*.test.ts` → **16/16 通过**；`cd client && npx tsc --noEmit` 通过、`npm run build` 通过；根目录 `npm run verify` → **✅ 全部硬门禁验证通过（static + server tests + client tsc + client build）**（exit 0；`[PASS] Gate 1/3 — 静态安全、UI 风格与卫生扫描全部通过`、`[PASS] Gate 2/3` 后端 `tests 344 / pass 344 / fail 0`、`[PASS] Gate 3a/3 — 前端 TypeScript 类型检查`、`[PASS] Gate 3b/3 — 前端生产构建`（`✓ built in 9.12s`）；日志 `results/postfix-npm-verify.log`）。
- **M1 同夹具前后对照**（`results/m1-comparison-v1310-vs-v1311.md`；修复前 `baseline-v1310-{daily,growth,stress}-*.json`，修复后 `after-v1311-{daily,growth,stress}-*.json`，`version.app=1.30.11`）：
  - **响应快照 `snapshotSha256` 三档 30/30 场景全部一致**（语义未变）；三档 `invalid=0`、`write.readbackOk=true`、`repoDataUnchanged=true`、`fixtureQuickCheck=ok`。
  - `/api/storage/boxes` 三场景 P95（ms，修复前 → 修复后）：

    | 档位 | exact_tail | fuzzy | page |
    |---|---|---|---|
    | daily（n=200） | 101.857 → **4.212**（-95.9%） | 100.695 → **8.802**（-91.3%） | 100.687 → **8.270**（-91.8%） |
    | growth（n=200） | 307.519 → **7.004**（-97.7%） | 312.871 → **13.738**（-95.6%） | 313.604 → **13.438**（-95.7%） |
    | stress（n=50） | 1386.782 → **24.877**（-98.2%） | 1417.964 → **32.935**（-97.7%） | 1391.662 → **39.300**（-97.2%） |

  - 达标判定：日常档搜索/列表/库位查询类（boxes 三场景 4.2–8.8ms、`isolates_list` 1.22ms、`isolates_search_fuzzy` 3.27ms、`isolates_exact_scan` 4.24ms）**全部 ≤150ms**；增长档同类（boxes 7.0–13.7ms、list 1.15ms、fuzzy 17.70ms、exact 17.43ms）**全部 ≤300ms**。
  - 同环境其他场景不劣化判定（联合条件「劣化 >10% 且 >20ms」）：无一触发。最接近边界的两项：growth `stats_summary` 793.75 → 814.12ms（**+2.6%，+20.37ms**，涨幅 ≤10% 不触发）；stress `isolates_list` 3.474 → 3.881ms（+11.7%，但 +0.41ms <20ms 不触发）。其余各项变化 -6.6%～+3.5%。daily `isolates_due` 198.41ms、`stats_summary` 163.69ms、`todos` 230.75ms 高于 150ms（修复前即为 203.1 / 170.0 / 231.0ms；属统计/待办/到期类，v1.30.7 口径为 ≤500ms，修复后均 ≤ 修复前）。
  - 并发 `concurrent_mix_5`：单请求 P95 / 整轮 P95（ms）daily 435.04/447.57 → **335.39/341.26**（吞吐 11.86 → 15.22 req/s）；growth 1885.00/1906.53 → **1545.53/1557.12**（2.69 → 3.26 req/s）；stress 7263.34/7311.66 → **5685.88/5955.28**（0.71 → 0.89 req/s）；三档 invalid 均为 0。
  - 写入 `write_create_isolate`（n=50，回读核对 true）：daily P95 0.973 → 1.200ms；growth 0.959 → 1.382ms；stress 1.894 → 1.193ms。
  - 运维附加（16 并发读 + 备份 + 导出，三档 `verified=true`、16/16 读成功、`leftover=0`）：备份耗时 daily 369.8 → 272.2ms、growth 1668.8 → 1433.9ms、stress 6870.1 → 5827.1ms；导出总耗时 daily 206.6 → 165.8ms、growth 841.3 → 761.8ms、stress 2712.2 → 2774.1ms（bytes 与修复前一致）。
  - 进程 RSS（`run-tier` 整轮观测，含 driver 高负载阶段）：daily overall 峰值 587.1 → 561.7 MiB（driver 阶段中位 445.7 → 409.3）；growth 1092.8 → 1125.6 MiB（中位 670.0 → 659.7）；stress 2195.5 → 2478.2 MiB（中位 1520.8 → 1512.4）。**说明**：driver 高负载阶段峰值超「日常 350 / 增长 650 MiB」在修复前基线即如此；「稳态 RSS」判据由独立 `run-idle.mjs` 15 分钟空闲窗口与 `soak.mjs` 2 小时结果对照：
- **前序批次「未验证 / 未达标」项本轮复测**（仓库外夹具 `C:\tmp\plb-perf-v1311`，独立临时库；日志与 JSON 在 `results/`）：
  - **5000 行导出**（`node run-ops.mjs export5000` → `results/ops-export5000-*.json`）：`ok=true`。样品 XLSX 200 / 3,563,201 bytes / 284.6ms，解析 5000 行（首 `BD-2024-000000`、尾 `BD-2024-004999`、唯一 5000）；菌株 XLSX 200 / 1,893,962 bytes / 107.2ms，解析 5000 行（首 `CCC-000000`、尾 `CCC-004999`、唯一 5000）；操作阶段 RSS 峰值 239.2 MiB；`repoDataUnchanged=true`。
  - **恢复全流程**（`node run-ops.mjs restore-flow` → `results/ops-restore-flow-*.json`）：**27/27 项 PASS**，`ok=true`。取消路径（备份 200 verified → 上传暂存 → pending 有 `stagedAt` → staged/marker 存在 → cancel 200 → pending 清空 → staged/marker 移除 → 菌株总数仍 300）；重启恢复路径（新备份 → 新增 `AFTER-BACKUP-1` 后总数 301 → 暂存该备份 → 重启前库仍有该菌株 → 新服务进程启动日志出现 `[restore] 已应用待恢复备份（留底：pre-restore-…db），当前库已回退` → 重启后 `AFTER-BACKUP-1` 消失且总数回到 300 → pending 清空、staged/marker 移除 → `restore.log` 含 `STAGE by=admin` 与 `RESTORE by=admin` → `pre-restore-*.db` 留底存在 → `/api/health?deep=1` `ok=true, integrity_ok=true` → 主库与留底库 `PRAGMA quick_check` 均 `ok`）。
  - **15 分钟空闲 CPU + 峰值后 10 分钟回落 + 稳态 RSS**（`run-idle.mjs`，结果 JSON 在 `results/idle-*.json`）：
    - **daily：通过**（`results/idle-daily-idle-v1311-idle-idle-v1311-daily-2026-12-18T01-05-35-938Z.json`，`ok=true`，`idleCpuPass / steadyRssPass / peakRssPass / fallbackPass` 全 true，`repoDataUnchanged=true`）。60s 静置后 15 分钟空闲窗口（900.77s，4149 采样）：进程 CPU 累计 0.75s → 整机均值 **0.01%**（单核 0.08%）≤2%；空闲窗口 RSS 中位 **96.1 MiB**（P95 157.2，min 95.9，max 157.2）≤350 MiB；随后 `POST /api/dbadmin/backup` 321.1ms `verified=true`、`GET /api/dbadmin/export` 首字节 138.2ms / 总 230.3ms / 23,035,904 bytes（该阶段峰值 102.7 MiB）；整轮峰值 **199.7 MiB** ≤350 MiB；峰值后 10 分钟回落窗口中位 **95.63 MiB**（max 95.6，末值 95.6）≤350 MiB。
    - **growth：通过**（`results/idle-growth-idle-v1311-idle-idle-v1311-growth-2026-12-18T01-31-39-705Z.json`，`ok=true`，四项检查全 true，`repoDataUnchanged=true`）。60s 静置后 15 分钟空闲窗口（900.6s，4112 采样）：进程 CPU 累计 3.031s → 整机均值 **0.02%**（单核 0.34%）≤2%；空闲窗口 RSS 中位 **103.8 MiB**（P95 322.5，min 102.7；窗口内曾出现一次 391.5 MiB 的瞬时抬升）≤650 MiB；随后 `POST /api/dbadmin/backup` 2618.6ms `verified=true`、`GET /api/dbadmin/export` 首字节 1038.4ms / 总 1396.6ms / 116,043,776 bytes（该阶段峰值 113.1 MiB）；整轮峰值 **391.5 MiB** ≤650 MiB；峰值后 10 分钟回落窗口中位 **105.24 MiB**（max 105.2，末值 105.2）≤650 MiB。
    - **2 小时 soak：通过**（详见下一条与 `results/soak-daily-soak-v1311-soak-soak-v1311-daily-2026-12-18T01-57-53-069Z.json`；第 30–59 分钟中位 264.41 MiB → 第 90–119 分钟中位 252.60 MiB，**delta −11.81 MiB** ≤ 允许 50 MiB，`ok=true`）。
  - **2 小时混合负载稳定性**（`soak.mjs daily 120` → `results/soak-daily-soak-v1311-soak-soak-v1311-daily-2026-12-18T01-57-53-069Z.json`，日志 `soak-v1311.log`，退出码 0）：**通过，`ok=true`**。`SOAK-DONE ok=true elapsedSec=7201 errors=0 memory={"complete":true,"windowAMedianMiB":264.41,"windowBMedianMiB":252.6,"windowAMinutes":30,"windowBMinutes":30,"deltaMiB":-11.81,"allowedIncreaseMiB":50,"pass":true} peak=458.8MiB quick=ok repoUnchanged=true`（`appVersion=1.30.11`）。2 秒一轮、5 并发 GET，每 5 轮 1 次 `POST /api/isolates` 写入（`SOAK-DAILY-*` 测试夹具）：共 3587 轮 / **18,652 请求全部 200**（`statuses {"200":18652}`），写入 717 成功 / 0 失败，`errorCount=0`；吞吐 2.59 req/s（0.50 轮/s）。延迟：单请求（n=17935）P50 142.3 / **P95 547.5** / P99 707.3 / max 1948.4ms（mean 207.6）；整轮（n=3587）P50 395.6 / **P95 626.7** / P99 913.3 / max 1948.7ms（mean 436.0）。RSS（7070 采样）：中位 **265.6 MiB**、mean 274.6、P95 327.1、max **458.8 MiB**（wsPeak 458.8 / pmPeak 460.3，min 170.2）；逐分钟中位中 minute 30 = 274.65、minute 59 = 307.30、minute 60 = 273.61、minute 89 = 308.73、minute 90 = 279.95、minute 119 = 239.48。结束 `PRAGMA quick_check` → `ok`；`repoDataUnchanged=true`。**如实注明**：soak 整轮峰值 458.8 MiB 高于日常稳态口径 350 MiB（该口径由 idle 15 分钟空闲窗口 96.1 MiB 证明），soak 判据按规约为窗口增长 `delta = −11.81 ≤ max(15%, 50 MiB)`。
  - **前序四批端到端回归**（本轮未改任何前序功能代码，按原临时库/原端口/原脚本复跑）：`e2e-v1307` **64/64 通过**（`results/e2e-v1307-rerun-v1311.log`）；`e2e-v1308` **6/6 通过**（`H1/H2/H5` + 只读差异清单 `readOnly=true`，`results/e2e-v1308-rerun-v1311.log`）；`e2e-v1309` `S3 PASS | S2 PASS | S1 PASS | S4 PASS` 且 `server/data` 快照前后不变（`results/e2e-v1309-rerun-v1311.log`）；`e2e-v1310` `D1 PASS | D2 PASS | D3 PASS | D4 PASS` 且 `server/data` 快照前后不变（`results/e2e-v1310-rerun-v1311.log`，假 WebSocket 打印代理 + 内存打印替身，端口 7833/7834）。
- 版本号三处同步（`client/src/version.ts` = `1.30.11`、`client/package.json` = `1.30.11`、`CHANGELOG.md` 本条）。

### 已实现 / 已实测通过 / 未验证 / 未达标 / 待拍板

- **已实现**：M1 `GET /api/storage/boxes` 作用域化（只读盒行 + 祖先按需批量回溯 + 仅当页统计；无新索引、无 schema 变更、语义不变）；`server/test/v1-30-11-storage-boxes-scope.test.js` 2 例；M2 夹具更正与前后对照报告（仓库外）；版本号 1.30.11。
- **已实测通过**：修复前失败 → 修复后通过（规模复现 P95 225.94ms → 6.27ms）；server 344/344、print-agent 40/40、client 16/16、tsc、build；前后对照 30/30 快照 sha256 一致且其他场景不触发劣化联合条件；5000 行导出；恢复全流程 27/27；三档备份竞争（16 并发读 + 备份 verified）；前序四批 E2E 回归（64/64、6/6、S1–S4、D1–D4）；daily 15 分钟空闲实测（整机 CPU 0.01%、稳态 RSS 中位 96.1 MiB、整轮峰值 199.7 MiB、回落中位 95.63 MiB）；growth 15 分钟空闲实测（整机 CPU 0.02%、稳态 RSS 中位 103.8 MiB、整轮峰值 391.5 MiB、回落中位 105.24 MiB）；2 小时混合负载 soak（3587 轮 / 18,652 请求全部 200、写入 717/0、errors=0、quick_check ok、窗口增长 delta −11.81 MiB ≤50 MiB，中位 RSS 265.6 MiB）；`npm run verify` 全绿 exit 0（Gate 1/2/3a/3b，server 344/344）。
- **未达标 / 超线（如实记录）**：压力档除 boxes 外的统计/待办/到期仍高（`isolates_due` 1935.22ms、`stats_summary` 1594.02ms、`stats_preservation_risk` 2129.77ms、`todos` 4075.51ms、混合并发单请求 P95 5685.88ms、吞吐 0.89 req/s）；压力档进程 RSS 峰值 2478.2 MiB（修复前 2195.5，+12.9%，新实现临时 Map 略多）；daily `isolates_due`/`stats_summary`/`todos` 198.41 / 163.69 / 230.75ms（修复前即 >150ms，v1.30.7 口径为 ≤500ms）；growth 同类 950.83 / 814.12 / 1060.38ms（≤1200ms 内）；daily 空闲/回落/峰值 RSS 均达标；growth 空闲/回落/峰值 RSS 均达标（峰值 391.5 ≤650 MiB）；**soak 窗口增长已达标**（delta −11.81 MiB ≤ 允许 50 MiB，`memory.pass=true`；另如实注明 soak 期间整轮峰值 458.8 MiB 高于 350 MiB 日常稳态线，soak 判据为窗口增长、稳态口径由 idle 96.1 MiB 证明）。
- **未验证**：真实局域网 / 手机弱网端到端（本轮为 loopback 模拟，不得称 LAN 验收）；真实打印机出纸与真实打印代理长时常驻（红线禁止触碰真实打印机）；手机真机摄像头扫码；真实浏览器 DOM 交互；生产服务 8443 重启与生产库 `server/data/resourcetrack.db`；生产数据形态下性能（合成分片夹具）；压力档仅 50 采样（按本批规约「压力档 50 次参考」）。
- **待拍板**：① `subculture_event.new_tube_id` 几乎全 NULL 且跑过 `ANALYZE` 的库存在 `realTubeSql` 命中坏计划（`SCAN te`）风险，是否做检索侧/统计侧加固（不改业务语义、不自动改生产数据）；② 存量只读差异清单（H1–H5、D4）是否修订；③ 第四批 C1–C2 配置与发布完整性未获授权、未动；④ `BatchRecord`「菌株号→孔位」清单延后勿动；⑤ 日常/增长 driver 高负载阶段 RSS 峰值高于 350/650 MiB（基线即如此）是否列为下一轮优化项（统计/待办/到期查询优化）；⑥ Git commit / push 待用户明确说「推一下」。

---

## [1.30.10] - 2026-12-17（打印可靠性整改 第三批 D1–D4）

> 在 v1.30.9 未提交工作区之上继续整改；**未提交 Git、未重启生产服务、未写生产库、未触碰真实打印机/8443 进程**。所有验证使用全新独立临时库并显式设置 `PLB_DB_PATH`（`PLB_DATA_DIR` 同指向临时目录）；打印验证只用假 WebSocket 打印代理与内存打印替身（`C:/tmp/plb-e2e-v1310/e2e.mjs`，独立端口 7833/7834）。

### 修复 Fixed — D1 重连未注册时补打不执行（P1）
- 服务端 `server/src/routes/print.js` 区分代理三态：待注册（WS 已连但未发 `register`，`registered === false`）、已就绪旧版（`configApi` ≤1）、已就绪新版（`configApi ≥2`）。`isReady()` 仅在连接打开且已注册时为真；未注册代理不出现在 `GET /api/print/printers`、不参与自动选代理、`dispatchJobToAgent` 返回 `skipped:true` 不占用不发送；已连接未注册期间显式改派返回 409「指定的打印代理已连接但尚未完成注册…」且任务不变。
- 待注册代理完成 `register` 后：写入归属信息、同步打印机、推送配置，并对 `status='pending' AND dispatched=0 AND (agent_id=? OR agent_id IS NULL)` 的队列自动补发（`redispatch`），不重发已占用或已终态任务。
- 补打按协议区分编号：新版代理每次派发递增 `dispatch_attempt`（首次 1，补打 2…），旧版代理（`configApi` ≤1 或缺省）保持 0 不变；同编号重发由打印代理 `PrintDeduper` + `print-queue` 去重，内存替身仅执行一次并回放既有结果。
- `schema.js` 幂等新增列：`dispatch_attempt`、`unconfirmed_dispatch`、`last_dispatched_at`、`last_dispatched_agent_id`、`last_dispatched_attempt`（存量 `unconfirmed_dispatch` 归一为 0）；存量任务保留原代理与编号，不自动全量重发，只有显式补打才重新派发。

### 修复 Fixed — D2 发出后跟踪写失败返回 500（P1）
- 派发占用改为单条 `UPDATE` 原子持久化未确认状态与归属（`status='queued' AND dispatched=1`、`agent_id`、`dispatched_at`、`dispatch_attempt`、`unconfirmed_dispatch=1`、`last_dispatched_at/agent_id/attempt`），随后才发送；发送成功后不再有必需写库动作，避免「已发出但响应 500」。
- 占用写失败（含 `POST /api/print` 与补打）：返回 200 且任务保持 `pending/dispatched=0`、零发送，响应带 `delivered:false` 与 `dispatchError`（含原因），并写 `REPRINT_DISPATCH` / `PRINT` 审计 `delivered:false` + `dispatchError`。
- 发送抛错：按条件回滚（`status='pending' AND dispatched=1` 且归属与编号匹配才恢复前值：`pending/dispatched=0/dispatched_at=NULL`、恢复占用前的未确认三元组），保留目标归属与递增后的编号；任务回到待派发队列，提示「发送到打印代理失败，任务已回到待派发队列」。
- 回滚失败（不确定是否已送达）：保持 `queued/unconfirmed_dispatch=1`，响应带 `needs_check:true` 和明确核查文案（先到打印代理所在工位核对是否已出纸，不要直接重复补打），审计 `check_required:true`；迟到/过期编号或缺少编号的新版回执返回 409 且不改任务，正确编号回执结单并清 `unconfirmed_dispatch`。
- 发送后派发审计（`REPRINT_DISPATCH`）写失败：不再 500，响应仍 200，由 `audit.js` 旁路写入临时数据目录 `audit-failures.log`（含 `table_name/record_id/action/before_json/after_json/error`）。

### 修复 Fixed — D3 P2 改派失败后核查工位错位（P2）
- 独立保存「最后未确认派发的工位、时间、编号」（`last_dispatched_agent_id/last_dispatched_at/last_dispatched_attempt`），与当前排队归属 `agent_id` 分离：A 未确认 → 显式改派 B 即使发送失败（队列归属变为 B、编号递增），未确认三元组仍指向 A；`GET /api/print/jobs` 派生 `unconfirmed_agent_id / unconfirmed_attempt`，补打响应同步返回 `unconfirmed_dispatch / unconfirmed_agent_id / unconfirmed_attempt / dispatched_at`。
- 客户端 `client/src/pages/print/reprint-view.ts` 新增 `reassignUnconfirmedFromResponse` 与 `buildReassignCheckView`：排队归属显示当前代理 B，核查提示、确认勾选文案只指向“上次未确认派发工位”A（含时间与编号），不混入 B；时间/编号/工位缺失时明确显示「未知」「未知工位（待人工核对）」「编号 未知」，不按当前可变记录或默认值冒充已知；`PrintCenter.tsx` 展示该核查信息并兼容既有无未确认提示。

### 修复 Fixed — D4 P2 升级前的未确认提示丢失（P2）
- 新增 `server/src/services/print-dispatch-audit.js`：`analyzePrintDispatchGaps` 将存量任务分为六组——可靠未确认（`reliable_unconfirmed`，有审计证据还原出的上次派发工位/时间/编号）、已结清（`settled`）、已结（`closed`）、从未派发（`never_dispatched`）、未知（`unknown`，无可信证据）、在途排队（`live_queued`）；每条给出 `stationKnown/timeKnown/attemptKnown`，不按当前可变 `agent_id` 猜。
- `runPrintUnconfirmedBackfill` 幂等回填：marker 存 `app_setting['migration.print_unconfirmed_backfill_v1_30_10']`（版本、时间、各分组计数）；仅对可靠未确认且仍 `pending/dispatched=0` 的行写入 `unconfirmed_dispatch=1` 与 `last_dispatched_*` 三元组；已结/已结清/从未派发/未知/在途排队与本轮不明确的行一律不改、不重发；`schema.js` 启动迁移时调用并打印一行摘要（失败不阻断启动、下次重试）。
- 新增只读差异清单脚本 `scripts/print-dispatch-audit.mjs`：`--db <路径>`（或 `PLB_DB_PATH`）以 `readOnly:true` 打开，按六组输出 JSON 与派生字段；缺路径退出 2；默认拒绝直接检查生产库路径 `server/data/resourcetrack.db`（退出 3，需显式 `--allow-production` 仅用于门禁对照）；不写任何数据、不改库文件。

### 测试与验证
- 修复前失败输出已保存：`C:\tmp\plb-e2e-v1310\before-fail-server.txt`、`before-fail-client.txt`。新增 `server/test/v1-30-10-print.test.js` 14 例（D1 a–d、D2 a–e、D3 a–b、D4 a–c）、`client/tests/print-reassign.test.ts` 4 例（D3 界面纯逻辑：映射、A/B 分离、未知项不冒充、无未确认保持原文案）。
- 后端全量 `cd server && npm test` → **342/342 通过**（含 v1.30.10 新增 14 例）；`cd print-agent && npm test` → **40/40 通过**；`cd client && node --test tests/print-reassign.test.ts tests/scan-logic.test.ts` → **16/16 通过**；`cd client && npx tsc --noEmit && npm run build` → 通过；根目录 `npm run verify` → **✅ 全部硬门禁验证通过（static + server tests + client tsc + client build）**。
- 独立临时库端到端 `node C:/tmp/plb-e2e-v1310/e2e.mjs`（日志 `C:/tmp/plb-e2e-v1310/e2e-run-20261217-194734.log`）→ 全部 PASS，`[SUMMARY] D1 PASS | D2 PASS | D3 PASS | D4 PASS`，运行前后 `server/data` 与 `server/data/backups` 快照一致：
  - D1：待注册代理不派发、注册后自动补发新编号（attempt 1）且内存替身执行一次；同消息重放不重复执行（回执 409 重放）；旧版 `configApi=1` 与新注册缺省旧协议保持编号 0 且无 attempt 回执放行；新版编号 1→2、迟到编号 1 回执 409、缺编号回执 409、编号 2 回执 200 结单；显式改派到已连接未注册代理 409 且任务与审计不变。
  - D2：用 SQLite 触发器模拟占用写失败→200、pending 零发送、`REPRINT_DISPATCH` 记录原因；用预加载脚本模拟 `ws.send` 抛错→条件回滚 pending、保留归属与递增编号；新建打印发送失败→200 + `dispatchError` + `PRINT` 审计；发送后派发审计写失败→仍 200 且 `audit-failures.log` 含完整 JSON；发送抛错且回滚失败→保持 queued/unconfirmed、`needs_check` 与核查文案、审计 `check_required`；断线后重开提示带上次未确认工位/时间/编号，pending 后迟到回执 409。
  - D3：A 未确认 → 显式改派 B 发送失败 → 审计、`GET /api/print/jobs`、补打响应与 `reprint-view` 界面纯逻辑均显示排队归属 B、上次未确认工位指向 A（时间 T1 · 编号 #1）；B 离线再补打仍指向 A；未知项显示「未知工位（待人工核对）」「时间 未知」「编号 未知」。
  - D4：旧结构库（无 5 新列、无 marker）8 条夹具（已取消/已完成/已结清/从未派发/未知/3 条可靠）：只读 CLI 分组 3/1/2/1/1/0、sha256 前后一致、负例退出码 2/3；首次启动回填 3 条并打印「回填 3 条，未知待人工核对 1 条」，未知 1 条不改但有报告，业务列与状态分布 `pending 6 / completed 1 / cancelled 1` 不变；重启不重复回填（无日志、行与 marker 不变），API 派生字段与无代理补打提示正确。
- 版本号三处同步（`client/src/version.ts`、`client/package.json`、`CHANGELOG.md`）。

### 待办 TODO（本版本未完成 / 未验证 / 待拍板）
- **后续批次未实施**：第五批 M2→M1 性能测量与优化、第四批 C1–C2 配置与发布完整性（均等待用户授权；本轮无任何 git commit/push）。
- **存量数据只读差异待拍板**：`scripts/print-dispatch-audit.mjs` 仅输出只读清单；D4 迁移只对「有可靠证据且未决 pending」写入未确认三元组，其余未知/已结/已结清/从未派发/在途排队仅报告、不自动改数据、不重发；存量异常纠偏（含 H1/H2/D3/D4 的存量项）属数据修订需另批；不自动移动库存、改历史标签、补打任务或批量发通知。
- **未验证**：未重启生产服务（8443）、未写生产库 `server/data/resourcetrack.db`、未触碰真实打印机/真实出纸；E2E 为真实服务进程 + 独立临时库 + 假 WebSocket 打印代理 + 内存打印替身，未做真机出纸、真实浏览器 DOM 交互、局域网弱网与长时间稳定性验证；`print-agent` 代码本轮未改（沿用既有协议与去重实现，已跑其单测）。
- 未知项界面文案（「未知工位（待人工核对）」/「时间 未知」/「编号 未知」）在无证据时不冒充已知，后续若现场需要补充人工核对入口属新需求。

---

## [1.30.9] - 2026-12-17（扫码及提交可靠性整改 第二批 S1–S4）

> 在 v1.30.8 未提交工作区之上继续整改；**未提交 Git、未重启生产服务、未写生产库、未触碰真实打印机**。所有验证均使用全新独立临时库并显式设置 `PLB_DB_PATH`（数据目录 `PLB_DATA_DIR` 同指向临时目录）。

### 修复 Fixed — S1 连续扫码静默丢码（P1）
- 新增纯逻辑扫描队列 `client/src/scan/queue.ts`（`createScanQueue`）：同一时间只处理一个码，忙时到达的**不同码按到达顺序排队**依次处理，不再因 `scanBusyRef` 静默丢弃；同码在 2500ms 窗口内防抖（`trim + lowerCase` 归一，空码忽略）；候选/冲突弹窗期间可 `pause()`/`resume()`，暂停期间新码仍入队等待、不丢失；`whenIdle()` / `state` / `subscribe` 提供当前处理码与待处理数；处理函数异常交给 `onError` 明确提示并继续处理后续码，不会卡死队列。
- 各扫码入口统一接入队列并展示「当前处理码 + 还有 N 条排队中（不会丢码）」状态：`BatchRecord.tsx`（菌株扫码与冻存盒扫码各一条队列）、`Locations.tsx`、`StorageOverview.tsx`、`ScanRegister.tsx`、`Inspection.tsx`；`Scan.tsx` 的 `ScanDialog` 新增可选 `pending`/`active` 展示排队数（摄像头扫码弹窗内可见）。
- 每个号码都有明确处理结果（成功 / 重复 / 未找到 / 冲突 / 失败），失败通过 toast/日志给出原因；连续 20 个不同码在 50–1500ms 随机抖动下全部按序处理，0 丢弃。

### 修复 Fixed — S2 回车/搜索按钮绕过冲突核对（P1）
- 新增共享精确解析器 `client/src/scan/resolve.ts`（`resolveScanCode`）：服务端精确优先，并行查询 `GET /api/isolates?q=&exact=1` 与 `GET /api/storage/boxes?domain=isolate&code=&exact=1`，客户端再按 `trim + lowerCase` 精确过滤去重。
- 精确命中恰好 1 株且无同码冻存盒才自动添加菌株；同时精确命中菌株与冻存盒（如 `SAME`）一律返回 `ambiguous`（`reason: 'both'`，或多株 `multi-isolate` / 多盒 `multi-box`），必须弹候选核对框由用户点选；`canPickBox` 只决定唯一精确盒命中时能否直接选盒，任何情况下都不绕过精确冲突判定。
- `BatchRecord.tsx`（扫码 / 搜索框回车 / 搜索按钮）、`Inspection.tsx`（扫码 / 搜索框回车 / 「加入」按钮）、`ScanRegister.tsx`、`Locations.tsx`、`StorageOverview.tsx` 三入口共用同一解析结果，不再出现「扫码报冲突、回车却直接 `add:SAME`」。
- 查询失败（网络异常 / 非 2xx / 超时）返回 `error` 明确报错，绝不误加、也不误报「未找到」；模糊候选仅展示由用户点选，不自动添加。

### 修复 Fixed — S3 存量重码盒单个放回失败（P2）
- `server/src/routes/locations.js` 的 `PATCH /api/locations/:id`：仅当 `kind='box'` 且请求含 `code`、编码规范化（`trim + lowerCase`）后非空且**与当前编码确实不同**时才在同域查重（排除自身，冲突 400 同文案）；仅改名 / 仅移动 `parent_id` / 回传大小写或首尾空格等价的编码不再误拦存量重码盒，与批量 `POST /api/locations/put-back` 口径一致。
- 存量重码盒保留旧编码、不自动修改标签；真正把编码改为与他人重复的新码仍 400 且原记录不变；跨域同码旧的允许规则保持不变。
- 既有权限（operator 不能改名、仅可放回且写 `put_back_box` 审计）、审计与事务回滚全部保留；审计写入失败时整笔回滚，重试成功后审计正常落库。

### 修复 Fixed — S4 提交期间新增号码被错误清空（P1）
- 新增客户端批次状态机 `client/src/scan/batchSubmit.ts`（`createBatchState` / `batchAddItem` / `batchRemoveItem` / `batchPendingNew` / `batchBeginSubmit` / `batchApplyResponse` / `batchApplyFailure`）：每次提交冻结独立快照 `snapshotIds`；成功响应只移除本次实际处理完成的 `processedIds`，提交期间新增的条目完整保留到下一次提交；部分成功（200 带 `unplaced` 或 409 满盒）只移除已处理项；400 / 校验失败不移除任何条目；超时 / 断网 / 5xx 置 `lastUncertain` 保留全部列表并提示结果未确认，同参数重试复用同一 `client_request_id`（仅当旧快照项仍在且参数未变），参数变化或旧项已移除时换新键。
- 服务端 `work-records.js` 新增可选 `client_request_id`（`trim` 后 1–128 字符，不传保持旧行为）；`schema.js` 幂等新增 `work_record_dedupe(user_id, request_id, status, response_json, created_at)` 表（主键 `user_id + request_id`）。幂等查询在全部参数校验通过之后、业务写入之前；业务写入与幂等缓存落库在同一事务，回滚则键不被占用；重复提交同一键直接回放首次响应（200 或 409），不重复写 `work_record` / `subculture_event` / 管 / 审计；400 校验失败不占键。
- 满盒 409 响应补充 `requested`、`unplaced`、`processedIds`（仅 `historyOnly` 留痕项仍在 409 时视为已处理），与部分成功 200 响应的 `historyOnlyCount / placed / unplaced / processedIds` 字段兼容；`work_record` / 事件 / 管 / 孔位业务规则（守卫、历史只留痕、同日停保、状态恢复等）保持不变。
- `BatchRecord.tsx` 接入批次状态机：提交中显示「本次 N 株」、期间新增数量「期间新增 M 株（保留下次提交）」；结果未确认时列表不清空并提示重试沿用原提交编号、不会重复登记；提交期间继续支持扫码（队列不取消）。

### 测试与验证
- 新增 `client/tests/scan-logic.test.ts` 12 例（S1 4 例 + S2 3 例 + S4 5 例）：`cd client && node --test tests/scan-logic.test.ts` → **12/12 通过**。
- 新增 `server/test/v1-30-9-locations.test.js` 2 例、`server/test/v1-30-9-work-record.test.js` 3 例（修复前失败可复现原问题，修复后通过），并入 `cd server && npm test` → **328/328 全绿**。
- 独立临时库端到端验证 `C:/tmp/plb-e2e-v1309/e2e.mjs`（`fs.mkdtempSync('run-')` 新建目录与 `resourcetrack.db`，显式 `PLB_DB_PATH`、`PLB_DATA_DIR=runDir`，独立服务进程 :7832，预置 `backup.enabled=false`，不碰生产库/8443/真实打印机/`server/data`）：全部 PASS，运行前后 `server/data` 与 `server/data/backups` 文件快照一致。
  - S3：operator 单盒放回存量重码盒 200 + 旧码不变 + 审计含 before/after 与 operator；仅改名不拦；operator 批量放回 200 `moved:1` + 审计；改为新重码 400；改为新唯一码 200、大小写/空格重码 400；operator 改名 403；SQLite 触发器模拟审计写入失败返回 500 且位置回滚、移除触发器后重试 200 审计 1 条。
  - S2：真实服务端精确碰撞（1 株 + 1 盒同码）在 `resolveScanCode` 对原码/小写/带空格/`canPickBox` 两种取值均返回 `ambiguous reason:'both'`；三入口共用同一解析结果；单株自动加、单盒按 `canPickBox` 处理、模糊候选、未找到、真实死端口 `http://127.0.0.1:1` 返回 `error` 不误加、Phase1 成功但 Phase2 异常仍返回 `error`。
  - S1：20 个不同码突发（50–1500ms 抖动，总耗时约 10.29s）20/20 按序处理 0 丢弃；假时钟验证 2500ms 同码防抖与空码忽略；冲突后暂停队列、2 个新码待处理、恢复后按序处理；success / duplicate / conflict / not-found / 查询失败 / handler 异常 / success 每码均明确结果且队列不卡死。
  - S4：**连续 100 轮交叉提交与扫码**（10 周期 × 10 场景，共 140 次提交尝试 = 100 主提交 + 40 重试，250 次扫码）：覆盖 200 成功、部分放入（200 带 unplaced）、满盒（409 部分处理）、参数校验 400、积压清零、响应丢失后重试、超时中止后重试、假 500 后重试、发送前失败后重试；每轮核对真实临时库不变量（每菌株事件 ≤1、未在列表必已落库、在列表且未确认必在 `lastUncertain.snapshotIds`、已移除必在响应 `processedIds` 且属于快照、在途扫码始终保留），最终核对 DB：`work_record=81`、`work_record_dedupe=90`（200:80，409:10）、S4 事件 249 条无重复、在存管与孔位 30/30 唯一且日期一致、满盒槽位未被覆盖、400 请求无幂等行、operator 列表 81 条与库中 id 集合一致；结果 **0 未提示丢失 / 0 重复登记 / 0 错误清空**。
- `cd client && npx tsc --noEmit && npm run build` → 通过；根目录 `npm run verify` → **✅ 全部硬门禁验证通过（static + server tests + client tsc + client build）**。
- 同步核查其它扫码入口：`Isolates.tsx`、`fta/Samples.tsx`、`FileHub.tsx` 无同类「忙时直接 return 丢弃」/精确冲突分叉，本轮未改动；`shared.tsx` 未改。
- 版本号三处同步（`client/src/version.ts`、`client/package.json`、`CHANGELOG.md`）。

### 待办 TODO（本版本未完成 / 未验证 / 待拍板）
- **后续批次未实施（等待用户后续选择顺序）**：第三批 D1–D4（打印可靠性）、第五批 M2→M1（性能测量与优化）、第四批 C1–C2（配置与发布完整性；C2 提交/推送未获授权，本轮未执行任何 git commit/push）。
- **存量异常数据未自动纠正**：只保留只读差异清单，不自动修改生产数据；是否修正待用户拍板。
- 生产服务（8443）未重启、未写入生产库、未触碰真实打印机/真实出纸；S1–S4 端到端为真实服务 + 真实临时库 + 真实客户端逻辑模块验证，未做真实浏览器 DOM 交互/手机真机摄像头/局域网弱网/长时间稳定性验证；S2「三入口等价」通过共用同一解析器验证。
- 既有 `server/data` 未修改（端到端运行前后快照一致）。

---

## [1.30.8] - 2026-12-17（台账一致性整改 第一批 H1–H5）

> 在 v1.30.7 未提交工作区之上继续整改；**未提交 Git、未重启生产服务、未写生产库、未触碰真实打印机**。

### 修复 Fixed — 台账一致性 H1（人工状态更正来源）
- 新增 `isolate_status_correction` 表（`schema.js` 幂等建表 + `(isolate_id, effective_date DESC)` 索引），独立记录人工状态更正：`PATCH /api/isolates/:id` 写 `source='manual_patch'`，`POST /api/isolates/batch` 写 `source='manual_batch'`，含 `from_status/to_status/effective_date/created_by/created_at`；同状态重复提交不新增记录，原 `isolate.status_date` 与 `audit_log` 保留。
- `server/src/services/isolate.js` 的守卫基准纳入人工更正日期（`effectiveStatusDate` / `operationBaseDate`），无 `last_activation_date` 的菌株较早停保补录不得覆盖人工设置的状态；新建菌株无活化日期、无人工更正、无有效事件时保留 P2-15 例外。

### 修复 Fixed — 台账一致性 H2（未成功事件）
- `POST /api/isolates/:id/subcultures` 对 `result='未成功'` 强制 `applied=0`；关联新管固定 `status='移出'`、`storage_node_id=NULL`，不占孔、不校验孔位、不推活化时钟、不恢复状态、不关闭待办与提醒、不阻挡之后更晚日期的停保补录；响应仍保持 `historyOnly:false / autoRestored:false / restoreSkipped:false` 兼容既有调用方（v1-30-2 A2）。

### 修复 Fixed — 台账一致性 H3（有效事件 + 不可变业务日期闭环）
- 新增共享口径 `server/src/services/event-ledger.js`：`effectiveEventSql`（`applied=1` 且非「未成功」）、`realTubeSql`（排除移出及关联未生效/未成功事件的管）。
- `todos.js` / `reminders.js` 的待办窗口与提醒基准统一只认有效事件与不可变业务日期（JS 归一化后取最大日期，避免混合日期文本比较误判）：仅 `return_date` 或仅 `new_tube.filled_date` 的成功转管同样正确闭环；巡检办结只认 `category='plate'`；`activate` 填管办结排除历史留痕管 / 失败事件关联管，不再误闭环。

### 修复 Fixed — 台账一致性 H4（真实冻存管判定）
- `todos.js` 的位置查找、`activate.to_tube` 办结及 `reminders.js` 的填管/在存介质查询统一用 `realTubeSql`：历史留痕管回填 `storage_node_id` 后仍为 `status='移出'` 时不复活、不关待办/提醒；无关联事件或 `status='耗完'` 的真实手工管、操作员合法放回照常闭环；回填操作审计保留。

### 修复 Fixed — 台账一致性 H5（业务日期快照 + 存量只读差异清单）
- `subculture_event` 幂等新增 `business_date` / `business_date_source` 列及 `idx_subculture_new_tube` 索引。写入时固化快照：`work-records.js` 写 `business_date=op_date`、`source='op_date'`；`subcultures` 按 `activation_date > return_date > new_tube.filled_date` 取值，未提供日期则快照为 NULL。
- 读取时优先快照，旧事件无快照时仅回退自身 `activation_date`/`return_date` 并归一化，**不再回退可变的 `tube.filled_date`**；`latestAppliedEventDate` 不再 JOIN `tube`。之后编辑关联管装管日期不会追溯改变事件业务日期与状态守卫基准；旧事件缺快照且无自身日期按「未知/待人工核对」处理（不按默认值假装已知）。
- 新增只读差异清单服务 `server/src/services/ledger-diff.js` 与脚本 `server/scripts/ledger-diff.mjs`（必须显式 `PLB_DB_PATH`，`readOnly:true` 打开，输出 JSON）：分类列出无快照事件、未知业务日期事件、未成功仍标已生效事件、失败事件仍活跃的管、回填孔位的历史留痕管、缺少来源更正记录的状态日期，不修改任何数据。
- 客户端事件日期展示（`client/src/pages/OpLog.tsx`、`client/src/pages/isolate/Isolates.tsx`）优先展示 `business_date`，缺失时回退自身日期，仍无可信日期显示「未知/待人工核对」并给悬浮说明（只使用现有主题类与令牌）。

### 测试与验证
- 新增 `server/test/v1-30-8-ledger.test.js` 6 例（H1–H5 及只读差异清单）；修复前 6/6 失败可复现原问题，修复后 6/6 通过。
- `cd server && npm test` → **323/323 全绿**（317 基线 + 6 新增）。
- `cd client && npx tsc --noEmit && npm run build` → 通过。
- 根目录 `npm run verify` → **✅ 全部硬门禁验证通过（static + server tests + client tsc + client build）**。
- 独立临时库端到端冒烟 `C:/tmp/plb-e2e-v1308/e2e.mjs`（脚本新建 `C:/tmp/plb-e2e-v1308/e2e-<stamp>.db` 并显式 `PLB_DB_PATH`，真实服务进程 :7831，不触碰生产库/8443/真实打印机）：**6/6 通过**，覆盖真实 HTTP 的 H1（人工更正 + 审计 + 较早停保留历史）、H2（未成功事件 applied=0 + 不占孔 + 待办保留）、H5（快照固化 + 编辑关联管不追溯改基准）与只读差异清单脚本（`readOnly:true`、运行前后全表 JSON 一致）。
- 版本号三处同步（`client/src/version.ts`、`client/package.json`、`CHANGELOG.md`）。

### 待办 TODO（本版本未完成 / 未验证）
- **后续批次未实施（等待用户后续选择顺序）**：第二批 S1–S4（扫码及提交可靠性）、第三批 D1–D4（打印可靠性）、第五批 M2→M1（性能测量与优化）、第四批 C1–C2（配置与发布完整性；C2 提交/推送未获授权，本轮未执行任何 git commit/push）。
- **存量异常数据未自动纠正**：只提供只读差异清单（`server/scripts/ledger-diff.mjs`），是否修正及修正口径待用户拍板；不自动修改生产数据。
- 生产服务（8443）未重启、未写入生产库、未触碰真实打印机/真实出纸（打印相关场景本轮未涉及）；真机摄像头/局域网网络、长时间稳定性等未在本批验证。
- 未修改 `GET /api/isolates?attention=1` 既有「最近事件未成功标红」兼容语义；`eventBusinessDateSql` 辅助函数暂留未引用。

---

## [1.30.7] - 2026-12-16（第三方审计整改）

> 基线 v1.30.6（Git HEAD `51d2fd8`），按 gpt 审计 15 项 + ⑥ 性能方案整改；**未提交 Git、未重启生产服务、未写生产库**。

### 修复 Fixed — ① Excel 导入（P1-10 / P2-13）
- **非法经纬度不再覆盖已有正确坐标**：`server/src/services/fta-import-excel.js` 对「非数字 / 超范围」经纬度一律忽略该列、保留原值（新建记录仍可为空），不再把已有正确坐标置 NULL；合法纠错照常覆盖。
- **异常全量回显**：`POST /api/excel/import` 的 `gpsRejected` 不再截断到 50 条，并新增 `gpsRejectedTotal`；非数字坐标同时进入 `warnings`（不误报「两列填反」）；`errors` 新增 `errorsTotal` / `errorsTruncated`（仍最多列前 50 条）。
- `ImportModal.tsx` 同步展示全量明细与总数。

### 修复 Fixed — ② 扫码与冻存盒（P1-11 / P1-12 / P1-13 + N1 / P2-11）
- **服务端精确查盒**：`GET /api/storage/boxes` 新增 `?code=` 与 `?exact=1`（按盒编码或盒名 trim、不区分大小写完全匹配；过滤在分页切片前执行，501+ 盒也能直接命中；带检索词时精确命中排前；每行附 `trail` 祖先链）。`?q=` 模糊搜索、`?ids=` 预填、operator 菌域隔离保持兼容。
- **服务端精确查菌株**：`GET /api/isolates` 新增 `?exact=1`（仅 `isolate_no` trim、不区分大小写完全相等）；默认仍按 `isolate_no/region/source_org` LIKE 模糊搜索。
- **冻存盒选择器改服务端搜索/分页**：`BatchRecord.tsx` 不再只在本地已加载盒里过滤；防抖查询、`加载更多`、总额提示；新建盒后按 id 回读最新行并自动选中。
- **扫码统一改为「服务端精确优先 → 模糊候选人工核对」**：新增 `client/src/boxLookup.ts` 与共享候选核对弹窗 `client/src/components/ScanCandidateModal.tsx`；`BatchRecord.tsx`、`Locations.tsx`、`StorageOverview.tsx` 三处扫码共用。精确唯一命中才自动选中/添加；精确命中多个（同名/同码/存量重复编码）、精确未中而模糊命中、或菌株与冻存盒同码冲突时，一律弹候选列表展示名称/编码/路径/菌株号，由用户点选；不会自动选中模糊结果。非「转冻存管」操作扫到冻存盒时明确提示不选盒。
- **批量录入搜索框操作边界**：仅输入/扫到的菌株号完全一致（且不是某冻存盒编码/盒名）才自动添加；单条模糊命中不自动添加，多条提示在下方点选。
- **改盒编码查重与行列校验同口径**：`POST /api/locations` 与 `PATCH /api/locations/:id` 冻存盒编码同域 `trim + 不区分大小写` 查重（排除自身；空编码跳过；跨域同码允许），重复 400 并指明占用盒名；`PATCH` 仅当本次显式给出 rows/cols 时校验合并后范围（行 1–26、列 1–60 正整数），历史脏盒仅改名/移动不被误拦。
- **建盒 / 改盒 / 放回同事务**：`POST` 建盒 + 自动生成孔位 + operator CREATE 审计、`PATCH` 更新 + 补孔位 + operator put_back_box 审计均在同事务；中途失败整笔回滚，不再残留半成品盒/孔位/审计。
- **`GET /api/locations` flat 列表**补 `total` / `limit` / `offset`（默认仍 500 条上限，root/parent 分支不变）。

### 修复 Fixed — ③ 打印可靠性（P1-16 / P1-17 / P1-18 / P2-14）
- **P1-16 代理端重复消息不再重复出纸**：`print-agent/dedup.js` 的 `PrintDeduper` 在原有「窗口内已打印」之外，新增排队/执行中（`queuedAttempts` + `inFlight`）拒绝：同一任务同 attempt 还在等待或正在打印时，重复到达的 WS 消息直接跳过（不打印、不提前回执、不打乱顺序），不再像旧实现那样对执行中任务重复 `notifyUpdate` 或把第二次消息重复入队。
- **P1-17 重复消息只回放真实结果**：`done()` 记录每个 `(jobId, attempt)` 的真实结局（`completed` / `error` / `cancelled`，旧调用缺省视为 `completed`），`resultOf()` 按窗口与 FIFO 上限同步过期/裁剪；新增 `print-agent/print-queue.js` 串行队列包装——重复到达时回放真实结果（失败/取消绝不回放成功），排队中/执行中/被更新 attempt 取代的消息静默忽略；handler 抛出异常时兜底上报一次 `error` 并记录，后续重复也只回放 `error`。`main.js` 的 WS `print` 分支、取消路径、打印完成路径统一改为经 `printQueue` 与 `printDeduper.done(..., 真实结果)`。旧 attempt 被新 attempt 取代后丢弃且重复静默；新代理重连重放已收尾任务只回执不重打；旧代理/老任务（无 attempt / attempt=0）行为不变。
- **P1-18 回执闸门覆盖 attempt=1**：`POST /api/print/update` 对在线 `configApi>=2` 代理的无 attempt 回执闸门由 `jobAttempt > 1` 改为 `jobAttempt >= 1`（存量任务迁移后首次新版派发 attempt=1 也必须带 attempt，否则 409）；`jobAttempt=0` 保持放行，旧代理/离线/未知代理仍放行，带正确 attempt 照常结单。
- **P2-14 未确认派发持久化**：`print_job` 幂等迁移新增 `unconfirmed_dispatch INTEGER DEFAULT 0` 与 `last_dispatched_at TEXT`（存量回填 0）。`dispatchJobToAgent` 发送成功即记 `unconfirmed_dispatch=1` 并以 `COALESCE(dispatched_at, datetime('now'))` 刷新 `last_dispatched_at`（发送失败回滚不动该字段）；`reprint` 将未决状态跨请求保留，连续补打/重开改派弹窗均如实返回 `unconfirmed_dispatch` 与上次派发时间，REPRINT 审计继续记 `unconfirmed_dispatch` / `previous_dispatched_at`，防重入守卫仅对「此刻仍 queued 且 dispatched=1」生效（已回 pending 的历史未确认只作提示、不再 409 阻塞）；收到有效回执（completed/error/cancelled）、人工确认完成、取消任务均清零 `unconfirmed_dispatch`。前端 `PrintCenter.tsx` 现有消费逻辑直接适配，无需改动。

### 修复 Fixed — ⑤ 配置体验（P2-12）
- **`syncRawTargets` 权威清单清旧值**：`server/src/routes/print.js` 的 `syncRawTargets(agentId, rawTargets, { authoritative })` 新增权威模式，并在 `agent_config_ack` 且 `ok:true` 携带 `rawTargets`（含空数组）时启用：清单外已建档 `print_printer.raw_target` 一律置空，撤销全部直发目标后档案不再保留旧地址、直发闸门不再误放行；`ack` 失败（`ok:false`）、旧版本号 ack、旧代理未带 `rawTargets` 字段时不动档案旧值；未建档目标仍跳过不凭空建档。

### 修复 Fixed — ④ 历史补录一致性（P1-14 / P1-15 + N2 / P2-15）
- **P1-14 传代业务日期统一口径**：`POST /api/isolates/:id/subcultures` 的守卫日期 `guardDate` 改为 `activation_date` 优先、`return_date` 兜底（与 `eventBusinessDate` 一致），两者都没填但建了新管时用 `new_tube.filled_date`；仅填 `new_tube.filled_date` 时守卫日期不再落到「今天」导致误判生效。到期时钟 `clock` 保持既有语义（双日期时取 `return_date`，单日期取另一个，仅 `filled_date` 时取 `filled_date`），不破坏 `isolate.test.js` 锁定的时钟规则。`work-records.js` 复核无误（单一操作日期 `op_date` 同时作事件日、管日期与守卫日）。
- **P1-15 历史留痕管不关待办/提醒**：`server/src/services/todos.js` 的 `activate.to_tube` 办结 tube 判定与 `server/src/services/reminders.js` 的 `latestTubeFillDateByIso` 统一排除 `status='移出' AND storage_node_id IS NULL` 的历史留痕管（SQL 用 `COALESCE(status,'') <> '移出' OR storage_node_id IS NOT NULL` 防 NULL 误伤）；真实冻存管照常闭环。
- **P2-15 新建菌株停保补录例外**：`server/src/services/isolate.js` 的 `mayApplyDiscardStatus` 沿用 `mayApplyNormalOperation` 例外——菌株无 `last_activation_date` 且无已生效事件时不再用建卡当天的 `status_date` 否决历史停保补录；有活化日期/已生效事件时仍按 `effectiveStatusDate` 守卫，不改 schema。

### 测试
- 新增 `server/test/v1-30-7.test.js` 8 例：① P1-10、P2-13；② P1-12/P1-11 服务端（505 个模拟盒 + 尾部精确命中、相似编码不误中、精确优先、分页不重不漏、ids、trail、域隔离、locations 分页）、isolates exact=1、P1-13/N1/P2-11（查重、行列、跨域、脏盒、SQLite 触发器模拟失败回滚、operator 审计）；④ P1-14 传代日期优先级与三类守卫、P2-15 新建停保例外与对照、P1-15 留痕管不关待办与提醒。
- `server/test/v1-30-3.test.js` 扩充至 8 例：B4(c) 新契约（authoritative 清旧值/幂等/只动本代理）+ P2-12 config ack 路径（ok 成功清撤掉的直发目标、ack 失败/旧版本/缺字段不清）；P1-18 attempt=1 闸门（在线新代理 409、正确 attempt 200、attempt=0 放行、旧代理/离线放行）；P2-14 持久化（连续补打仍返回未确认、改派派发刷新时间、回执/确认完成/取消清零、新派发直接记未确认、发送失败回滚保留旧未确认）。
- `print-agent/test/dedup.test.cjs` 追加 5 例 + 新建 `print-agent/test/print-queue.test.cjs` 8 例：等待中/执行中/已完成/失败/取消/重复收到/迟到回执/旧 attempt 被取代/handler 异常/代理重连重放。
- `cd print-agent && npm test` → **40/40 全绿**；`cd server && npm test` → **317/317 全绿**；`cd client && npx tsc --noEmit && npm run build` → 通过。

### 性能测量 ⑥（2026-12-16 实测，仓库外脚本 `C:\tmp\plb-perf\measure.mjs`）
- 测量方式：三档隔离临时库（`C:/tmp/plb-perf/<tier>/perf.db`），进程内 `app.inject` 顺序/伪并发调用真实路由（auth / isolates / storage / locations / stats / todos），不触网、不接触真实打印机与生产库；Node v26.13.0 / win32 / Intel Core Ultra 9 285H（16 逻辑核）/ 31.5 GiB。日常与增长档各 200 采样（warm 10），压力档 50 采样（warm 5，低于规约 200，仅作容量参考）。
- **日常档**（500 盒 / 1 万菌株 / 5000 管 / 3.5 万事件 / 1.5 万巡检 / 1 万样品 / 500 卡；seed 564ms，DB 21.5 MiB，peak RSS 826.7 MiB）：
  - 冻存盒 exact-tail / fuzzy / page：p95 84.80 / 91.55 / 86.68 ms（≤150ms 达标）；菌株 list / fuzzy / exact：p95 0.65 / 2.85 / 4.26 ms（达标）；写入建菌株：p95 1.11 ms（≤300ms 达标）；统计 summary / preservation-risk、待办、到期：p95 170.71 / 117.22 / 186.75 / 195.78 ms（≤500ms 达标）；5 路伪并发混合 p95 78.96 ms；0 非预期 5xx。
  - 备份 119.7ms → quick_check ok 38.2ms → stageRestore 179.9ms → copy 8.8ms，恢复后端可用。
  - **未达标**：RSS 峰 826.7 MiB 超过「日常稳态 ≤350 MiB」（结束 446.1 MiB）。
- **增长档**（1000 盒 / 5 万菌株 / 2.5 万管 / 17.5 万事件 / 7.5 万巡检 / 10 万样品 / 2000 卡；seed 2.85s，DB 108.7 MiB，peak RSS 2242.2 MiB）：
  - 菌株 list / fuzzy / exact：p95 0.84 / 18.43 / 18.65 ms；写入：p95 0.60 ms；统计 summary / preservation-risk、待办、到期：p95 830.91 / 562.66 / 875.42 / 1008.22 ms（均 ≤1200ms 达标）；伪并发 p95 324.87 ms；0 非预期 5xx。
  - 备份 460.6ms → quick_check ok 181.2ms → stageRestore 984.3ms → copy 36.4ms。
  - **未达标**：冻存盒 exact-tail / fuzzy / page p95 322.07 / 330.27 / 333.81 ms，超过「增长档搜索/库位 ≤300ms」；**RSS 峰 2242.2 MiB 远超增长稳态 ≤650 MiB**（结束 548 MiB）。
  - 慢因线索（静态代码观察，未改动）：`GET /api/storage/boxes` 每次请求都先调用 `overviewBoxStats()` 全量聚合所有盒的孔位/在存/未解决异常，再逐盒拼 trail/排序，因此即使是精确查 1 个盒也随总盒数线性变慢（500 盒≈80ms、1000 盒≈320ms、5000 盒≈1.4s）。
- **压力档**（5000 盒 / 10 万菌株 / 5 万管 / 70 万事件 / 30 万巡检 / 30 万样品 / 5000 卡；seed 10.9s，DB 387.0 MiB，peak RSS 2524.8 MiB）：
  - 冻存盒三场景 p95 1411.34 / 1499.77 / 1456.75 ms（最大 2278.56ms）；菌株 list / fuzzy / exact p95 3.35 / 33.20 / 38.94 ms；写入 p95 0.68 ms；到期 2092.38ms、统计 summary 1703.30ms、preservation-risk 1944.66ms、待办 3051.77ms；伪并发 p95 1327.44 ms；0 非预期 5xx。
  - 备份 1576ms → quick_check ok 612.4ms → stageRestore 3885.4ms → copy 125.7ms。
  - 结论：压力档仅在菌株搜索/写入保持低延迟；存储盒、统计、待办随数据量明显劣化，且 RSS 峰 2.47 GiB，超出容量预期，列为后续优化项（本轮只测量，未改业务/索引）。

### 端到端验证
- 独立临时库脚本 `C:\tmp\plb-e2e-v1307\e2e.mjs`（`PLB_DB_PATH` 指向 `C:/tmp/plb-e2e-v1307/e2e.db`，不碰生产库/真实设备）：**64/64 通过，0 失败**，覆盖 ① Excel 6 项、② 扫码与冻存盒 24 项、④ 历史补录/待办/提醒 11 项、③⑤ 打印与配置 19 项，经真实路由/登录令牌/调用方入口验证。

### 待办 TODO（本版本整改未完成 / 未验证）
- **性能未达标项（后续优化，本轮只测量）**：增长/压力档冻存盒清单 p95 超线（约 322–334ms / 1.4–1.5s）、RSS 峰值超线（日常 826.7 MiB、增长 2242.2 MiB、压力 2524.8 MiB）；统计/待办在压力档 1.7–3.1s。建议方向：冻存盒列表按筛选后盒集合再统计、避免每次全量 `overviewBoxStats`；或为盒占用/未解决异常增加增量化或缓存。
- **未覆盖的性能场景**：真实局域网/手机网络、Electron 打印代理长时常驻、2 小时以上常驻内存与空闲 CPU、15 分钟稳态、5000 行导出；压力档仅 50 采样（规约 200）；前后对比缺 v1.30.6 同机基线数据。
- 真实打印机出纸（严禁触碰真实打印机，未验证）与手机摄像头真机扫码（未验证，本轮仅验证服务端/前端逻辑与构建）；生产服务未重启（8443 端口既有进程未触碰），升级需用户确认后再重启。
- 版本号已三处同步（`client/src/version.ts`、`client/package.json`、`CHANGELOG.md`）；**Git commit / push 待用户明确说「推一下」**。

---

## [1.30.6] - 2026-12-16
### 新增 Added — 底图 / 小二维码扫码 / 冻存盒新建与扫码
- **在线底图新增 Esri 街道与影像**：`client/src/map/basemaps.ts` 增加 `esri`（World_Street_Map）与 `esri_sat`（World_Imagery）两个免 Key 的 XYZ 底图；`server/src/routes/mapcfg.js` 的 `PROVIDERS` 白名单同步放行（否则保存 400）。设置页「地图底图」加「国内网络怎么选」白话提示（国内 WiFi 选高德 / 天地图；国外或需要卫星影像选 Esri 等）。OSM 在大陆 WiFi 不可用属网络可达性问题，不是程序缺陷。
- **生产库底图已切到高德**（2026-12-16，写前 `VACUUM INTO` 备份 `C:/tmp/plb-map-backup-2026-12-16.db`）：`app_setting.map.provider` `osm → gaode`，写 `audit_log`（id 2197，table `app_setting`，record `map.provider`，before/after）；`map.api_key` 等其余键保持原样。
- **摄像头扫码管线重做（`client/src/components/Scan.tsx`）**，针对 2ml 冻存管 0.5×0.5cm～1×1cm 小二维码：
  - 解码改用 **ZXing（html5-qrcode 内置 `third_party/zxing-js.umd.js`）** 为主力：若浏览器有原生 `BarcodeDetector` 则先走原生、失败回退 ZXing；无原生则直接 ZXing（`MultiFormatReader` + `TRY_HARDER` + QR/Code128/Code39/Code93/ITF/DataMatrix/EAN-13，`HTMLCanvasElementLuminanceSource` + `HybridBinarizer`）。
  - 请求 1920×1080 摄像头流；支持时自动开连续对焦（`focusMode:'continuous'`）、手电（`torch`）开关、数码变焦滑杆/± 按钮（`zoom`）；实时循环交替解全帧与中心 65% 裁切（ZXing 优先用中心裁切）。
  - **「拍照识别（高清兜底）」**：用相机拍一张照片（`<input capture="environment">`），整图（长边 3000/2048）→ 中心 60% 裁切 → 四象限裁切逐级解码，适合极小二维码近距离对焦拍照。
  - 命中 1.8s 去重、震动反馈、底部「已读到：…」回显；摄像头不可用时给白话原因（未授权/无设备/被占用等）并提示扫码枪；弹窗保持 `noInput` 兼容（盒选择场景只扫码不收手输）。新增类型声明 `client/src/types/html5-qrcode-zxing.d.ts`。
- **转冻存管页「放入冻存盒」全面增强（`BatchRecord.tsx`）**：
  - 选择器旁新增「扫码选盒」（摄像头 / 扫码枪扫盒编码或盒名直接选中）、「新建冻存盒」弹窗（所属设备/层 · 侧、盒名、盒编码、行数/列数默认 9×9，创建后自动刷新列表并自动选中新盒）；筛选框（盒名/编码/设备/层）+「刷新盒子列表」；已选胶囊显示路径·编码·余孔数。
  - 在菌株扫码窗中扫到不是菌株号的码时，若匹配冻存盒，自动当作「选中该盒」并在回显里标明；找不到菌株仍报错。
- **储存位置页（`Locations.tsx`）**：
  - 顶栏所有角色可见「扫码找盒」：输入/扫码枪/摄像头扫盒编码、条码或盒名，唯一命中自动逐级进入并定位到该盒；多条命中提示扫更完整编码。
  - 「新建冻存盒」弹窗：单个或**批量**（前缀 + 起始序号 + 数量 + 位数，实时预览 `st001、st002…`），选所属设备/层·侧 + 行/列，创建后跳到目标设备并 toast 生成孔位数；operator 在菌域的根页/设备下直接可建（后端权限见下）。
  - 修复添加位置失败时静默无提示（`load()` 加 try/catch + toast，提交按钮 busy 态）；空态按「根/设备内 × admin·editor / operator / viewer」给不同白话引导；盒无编码时提示补编码并打印盒标签（不改旧盒数据）。
- **3D 存储视图（`StorageOverview.tsx`）**：页头新增「扫码找盒」，命中后自动刷新树并展开到该盒；盒卡片显示编码（与盒名不同时）；空态引导到储存位置建盒或本页扫码。
- **后端（operator 可新建冻存盒）**：
  - `server/src/middleware/permissions.js` 新增 `canCreateBox`：admin/editor 放行；operator 仅允许 `kind:'box'`、仅菌域（`isolate`，缺省同）、必须挂在设备或层/侧下、仅允许字段 `kind/name/code/parent_id/meta/domain`，其余一律 403。
  - `POST /api/locations`（`server/src/routes/locations.js`）：冻存盒编码同域唯一（不区分大小写，重复返回 400 并指明占用盒名）；盒名留空自动取盒编码；`meta.rows/cols` 须为整数（行 1–26、列 1–60）否则 400；合法时自动生成 `A1…` 孔位；operator 新建写 `storage_node CREATE` 审计（含编码/行列/生成孔位数）。
  - `server/src/routes/mapcfg.js` `PROVIDERS` 增加 `esri` / `esri_sat`。

### 测试
- 新增 `server/test/v1-30-6.test.js` 两例：esri/esri_sat 保存回读 + 非法服务商 400；operator 建盒成功（生成 81 孔、继承 domain、审计一条含全字段）及设备/层/slot/fta 域/缺 parent/不存在 parent/父为盒/夹带字段/非法行列/重复编码（大小写）/viewer 全部被拒，editor 建 FTA 盒无 CREATE 审计，`GET /api/storage/boxes` 含新盒字段与路径。
- 全量 `cd server && npm test` → **306/306 全绿**（304 基线 + 2 例）。

### 验证
- `cd client && npx tsc --noEmit && npm run build` → 通过；根目录 `npm run verify` → ✅ 全部硬门禁验证通过（static + server tests + client tsc + client build）。
- 生产服务已重启（PID 12392，HTTPS 8443，`client/dist` 已重建，`C:/tmp/plb-server-1.30.6.log`）：`/api/health` 200 `db_ok:true` 打印代理在线 1。只读生产校验 `C:/tmp/plb-verify-v1306-prod.mjs` **15/15**：`/api/settings/map` provider=`gaode`；operator 读 `/api/storage/boxes?domain=isolate&limit=500` 51 行带回 `code/path/totalSlots`；`/api/storage/overview` 2 台设备；operator 新建设备被 403 拒；SPA index 含 1.30.6，Scan/Locations/BatchRecord/StorageOverview/basemaps chunk 均含新功能文案与 ZXing；生产库盒数 51→51 未被写入。
- 临时库副本 + 真实进程冒烟 `C:/tmp/plb-smoke-v1306.mjs`（`C:/tmp/plb-smoke-v1306/test.db`，:7818）**12/12**：operator 新建 9×9 盒 `st052 / HAAS0052` 200 生成 81 孔 → 盒列表立即可见（路径 摇床1、totalSlots 81、occupied 0）→ 网格 A1..I9 → 重复小写编码 400 → operator 建设备 403 → overview 盒数 51→52 → 底图 esri 保存回读、非法 400 → 真实进程落 `storage_node CREATE` 审计（username operator，after 含 code/rows/cols/generated）。
- 预览浏览器（临时库 :7819，operator 身份）走通实际 UI：批量录入切换「转冻存管」→ 出现 51+1 盒选择器/扫码选盒/新建冻存盒 → 弹窗填写 `st053 / HAAS0053` 点「创建并选中」→ 弹窗关闭、下拉自动选中「摇床1 · 编码 HAAS0053（余 81 孔）」、已选胶囊同步；储存位置页显示「扫码找盒」「新建冻存盒」，点开扫码窗在无摄像头环境给出白话提示；3D 存储视图显示 52 个盒与「扫码找盒」；全程浏览器 console 无错误。**真实手机摄像头扫 0.5cm 小二维码尚未在真机验证**（需现场试扫）。

### 未完成项 / 待确认
- 真机摄像头试扫：小二维码解码效果需在手机（HTTPS 8443）上实测；若 ZXing 仍吃力，可再加局部放大预览、曝光补偿或自动多点裁切。
- 旧 51 个冻存盒无 `code`、无 `meta.rows/cols`（无孔位，totalSlots=0）：只做了界面引导（补编码 / 打印盒标签），未改数据；如需给旧盒补编码和行列生成孔位，需要单独确认数据修复方案。
- 生产底图切换后首次打开地图页需清一下旧瓦片缓存（浏览器会重新请求高德瓦片）。
- 方案 4（FTA 存档缺失修复 ①~⑤）仍待用户确认；v1.30.5 / v1.30.6 均未 commit/push，等「推一下」。

---

## [1.30.5] - 2026-12-16
### 修复 Fixed — GPS 误录防复发 + 采集日期脏值不展示
- **通用样品批量导入不再静默丢弃经纬度**：`POST /api/excel/import` 响应新增 `gpsRejected`（逐条列出被忽略的经纬度：Excel 行号、样品编号、列名、原值、原因 `out_of_range` / `not_number`、中文说明）与 `warnings`。此前 `normalizeSample` 把非数字/超范围经纬度悄悄置 `null`，2026-12-10 那次「经度/纬度两列整列填反」的导入才会全程没有任何提示（36 个样品 GPS 错/空）。`applySampleRow(row, mapping, ctx)` 新增可选 `ctx`（向后兼容，旧调用不受影响）。
- **批级「两列填反」强警告**：本批有行在「纬度」列填了超过 ±90 的数（纬度最大只能 90，如 105.5109 更像是经度）→ `warnings` 给出「疑似「经度 / 纬度」两列填反」并列出示例值，提示核对原表列顺序后重新导入（重导只覆盖本次非空列）。仅经度超 ±180 时给通用超范围提示、不误报填反；非数字不触发填反警告。**已知局限**：两列数值都 ≤90 的整批互换（如乌兹别克 lon 66–72 / lat 39–41）在数学上无法靠范围校验识别，仍需人工核对原表列名——本次事故的 UZ 24 个样品即属此类，已人工回填修复。
- **导入弹窗 `ImportModal.tsx`**：预览阶段先做同口径预检（纬度列出现 >90 即弹 `.banner-warn` 提醒，避免白导一遍）；导入结果区展示服务端 `warnings` 与「被忽略的经纬度」明细表（Excel 行号 / 样品编号 / 列=原值 / 原因，`.row-alert-warn` 标行），toast 带警告数并用 `warn` 色调。
- **数字内部误敲空格容错**：`normalizeSample` 的数值规整与 F2 采样表导入 `mapRow` 都先去掉内部空白再解析（`"23. 5347 "` → `23.5347`；VN-2022 的纬度此前因此被判非法）。带方向字母（`"106.1659 E"`）仍不认、按非数字拒绝并回显；F2 写入的 `sampling_json` 原值存档保持原样不改写。
- **采集日期脏值不展示**：`client/src/time.ts` 新增 `fmtCollectDate` / `fmtCollectYear` —— 只展示合法的年（4 位数字）、月（1–12）、日（1–31）成分，留空或历史导入遗留的 `"Could not find it back"` 之类文本一律跳过，整段无合法成分显示 `—`。样品列表、卡片视图、详情抽屉（`Samples.tsx`）与归档盒（`ArchiveBoxes.tsx`）、DNA 盒（`DnaBoxes.tsx`）共用同一口径；「原始采样表（整行存档）」仍按存档原样展示、不过滤。

### 数据修复（2026-12-16，生产库，写前已备份）
- 以用户 2026-12-16 08:18 重导的「改对后的 F2 采样表」（`uploads/e4496f84-477d-48eb-b563-17189cd290f4.xlsx`）为真值，回填 36 个样品 GPS（UZ-2022-01~24、VN-2020-01~08、VN-2022-01~04），清空 8 个 `collect_day='Could not find it back'`；写 `audit_log` 36 条（username=`system-datafix-2026-12-16`）；写前 `VACUUM INTO` 备份 `C:/tmp/plb-fix-backup-2026-12-16.db`。回读校验 36/36 一致，全库 latitude>90 = 0、longitude>180 = 0、非法日期成分 = 0。

### 测试
- 新增 `server/test/v1-30-5.test.js` 四例：纬度 >90 → 逐条回显 + 填反警告 + 改正重导覆盖；非数字 GPS 回显不误报填反、仅经度超范围报通用提示；通用导入容忍数字内部空格且带方向字母仍拒；F2 `analyzeSampling` 容忍内部空格且 `sampling_json` 原值不变。

### 验证
- `cd server && npm test` → **304/304 全绿**（300 基线 + 新增 4 例）。
- `cd client && npm run build && npx tsc --noEmit` → 通过；根目录 `npm run verify` → ✅ 全部硬门禁验证通过（static + server tests + client tsc + client build）。
- 生产服务已重启（`C:/tmp/plb-start-1.30.5.bat`，HTTPS 8443，`client/dist` 已重建）：`/api/health` 200（`db_ok:true`）；只读冒烟 `C:/tmp/plb-verify-v1305-prod.mjs` **13/13**（UZ-2022-01/24、VN-2020-01/05、VN-2022-01 的 GPS 与日期经实时 API 回读全部正确；dist 含新警告文案）。
- 临时库副本 + 真实进程冒烟 `C:/tmp/plb-smoke-v1305.mjs`（`C:/tmp/plb-smoke-v1305/test.db`，:7817）**9/9**：填反行 `gpsRejected` 带行号/列/原值/原因 + `warnings` 填反警告、改正重导覆盖且无警告；`23. 5347 ` 容错入库；非数字回显不误报；带方向字母仍拒；`excel_upload` 原始行照常留档。生产库未被冒烟写入（测试样品 0 行、`excel_upload` 仍 4 行）。
- 采集日期过滤纯函数复核（Node 直接导入 `client/src/time.ts`）**7/7**：`2020` + `10` + `Could not find it back` → `2020-10`；月 13/日 32/0 越界丢弃；脏年份 `fmtCollectYear` → 空串。

---

## [1.30.4] - 2026-12-10
### 新增 Added — 第三批整改（C1+C2）
- **C1-a 旁路审计失败不再吞错**：`writeAudit` 不带事务句柄时（PRINT/CANCEL/CONFIRM_COMPLETED/代理配置等旁路写点，业务写均已提交），审计插入失败此前只有一声 console 就丢了记录；现在整条审计记录连同错误一起以 JSONL 落盘到库目录 `audit-failures.log`（含时间/表/主键/动作/前后值/操作人/错误），可事后人工恢复留痕。仍然不向调用方抛出——抛出会把「业务成功」翻成 500，客户端重试就是重复业务（重复打印=碳带双打风险）。
- **C1-b reprint 审计事务化**：补打接口的状态改写（重置 pending/归属/清 dispatched_at）与 `REPRINT` 审计放进**同一事务**——审计写失败整笔回滚，任务保持原状并返回 500，彻底关闭「任务已被改回 pending 却没有任何审计留痕」的窗口；审计取事务内改写后的真实行。**WS 派发绝不进事务**（socket 发送不可回滚，回滚=消息已发出但库里任务未变=同一任务双打），派发移到事务提交之后，派发结果单独补一条 `REPRINT_DISPATCH` 审计（delivered/reassigned/attempt/status，只有真正尝试过派发才写；其失败走 C1-a 旁路文件，不回滚业务）。REPRINT 审计同时新增 `unconfirmed_dispatch`、`previous_dispatched_at`、`requested_agent_id`、原 `dispatch_attempt/dispatched_at` 快照——改派决策的全部上下文都有留痕。
- **C2 改状态审计补 `status_date` 前后值**：PATCH `/api/isolates/:id` 与批量 `/api/isolates/batch` 涉及 `status` 时，审计 before/after 一律带上 `status_date`——停保守卫（v1.30.2 A1）要核对状态时钟与停保事件的先后，缺 before 就还原不了「人工改状态前状态时钟是什么」。未改状态的行（同状态重提、混合批中状态没变的行）如实记录原时钟值，不改库、不重置时钟。

### 变更 Changed
- `REPRINT` 审计语义拆分为 `REPRINT`（状态重置时、事务内）+ `REPRINT_DISPATCH`（派发结果、事务外）；查「改派成功与否」的下游查询请改查 `REPRINT_DISPATCH`（`stability-v1-21-2.test.js` 断言已同步）。

### 测试
- 新增 `server/test/v1-30-4.test.js` 五例：旁路审计失败落盘且业务不阻断+表恢复后照常写入；reprint 事务回滚（任务保持原状、不落旁路文件、恢复后重试成功且 unconfirmed_dispatch 如实留痕）；改派路径 REPRINT+REPRINT_DISPATCH 双审计内容；PATCH 改状态 status_date 前后值+同状态不重置；批量混合批逐行 status_date（改到的记今天、没改到的记原值）。

### 验证
- `cd server && npm test` → **300/300 全绿**（295 基线 + 新增 5 例）。
- `cd client && npm run build && npx tsc --noEmit` → 通过；根目录 `npm run verify` → ✅ 全部硬门禁验证通过。
- `cd print-agent && npm test` → **27/27 全绿**（本批无代理端改动）。
- 真实进程端到端冒烟（`C:/tmp/plb-smoke-v1304.mjs`，临时库 `C:/tmp/plb-smoke-v1304.db` + 7816 端口真实进程 + 真实 WS 假代理）→ **35/35 全过**：C2① PATCH 改状态审计 before=在保/2026-12-01→after=失活/今天、库内时钟重置；C2② 批量混合行 before/after 逐行如实；C1③ 未决派发→断线补打（needs_reassign+unconfirmed_dispatch）→显式改派在线 B（delivered/reassigned/attempt=2）→ REPRINT#1/#2 + REPRINT_DISPATCH 三条审计留痕全对；C1② DROP audit_log → 补打 500 整笔回滚（服务端日志见 `print.js → tx → connection.js` 回滚栈，任务保持 queued/dispatched=1/attempt=1）、恢复表后重试 200 且 REPRINT 审计落库；C1① 旁路 PRINT/CANCEL 落盘 `audit-failures.log`（action/record/error 齐全）业务照常 200。脚本与日志留 `C:/tmp/plb-smoke-v1304.mjs`、`C:/tmp/plb-smoke-v1304-server.log`。

---

## [1.30.3] - 2026-12-10
### 新增 Added — 第二批整改（B2+B3+B4，拍板⑤⑥⑧）
- **B3/P1-08 新旧打印代理混用兼容（拍板⑤=组合 a+b）**：派发侧按 `meta.configApi` 分支——当前版本代理（configApi≥2）照旧每次派发递增 `dispatch_attempt` 并要求回执原样带回；旧代理（configApi<2/未上报能力）派发**不改编号**，其「无 attempt 回执」天然对应最近一次派发。回执侧（`/api/print/update`）：无 attempt 且任务编号>1 时按发送代理分派——新代理在线 → 409 提示升级；旧代理/离线/未知代理 → 放行结单。全部代理升级到当前版本后该兼容分支自动失效。旧代理重连后的重复出纸风险由派发幂等（v1.29.2 条件抢占）+ 代理端去重（v1.30.2 B1）共同兜住。
- **B4/P1-09A 打印机「档案幽灵放行」封死（拍板⑥）**：
  - 服务端 `agentPrinterList` 只认**实时上报源**（`meta.printers` 系统队列枚举 ∪ `meta.rawTargets` 直发目标），不再并入 `print_printer` 落库档案——档案是历史快照，代理换机/重命名队列/驱动未就绪时会「幽灵放行」，任务发过去由驱动落到默认打印机打错纸。未命中时先查档案：档案里有 → 返回 `not_ready` 并给精确提示（「档案中但实时清单未上报，可能刚连接/驱动未就绪/设备配置已变更，请稍后重试」）；档案里也没有 → 保持原「没有打印机」报错。空实时清单仍走原「尚未上报任何打印机」分支。
  - 代理端（v2.2.3）`checkLocalPrinter` 抽成独立模块 `printer-check.js` 并 **fail-closed**：空清单（刚启动未枚举完/枚举失败/本机无队列）从「直接放行」改为拒绝打印，不再落到默认打印机；报错里列出可用系统队列方便现场核对。`main.js` register 上报后写入 `setEnumeratedPrinters`。
  - **P2-09 ack 路径同步直发目标**：新增 `syncRawTargets(agentId, rawTargets)`——网页配置中心改 zplPrinters → 代理 ack 后，把实时直发目标同步进 `print_printer.raw_target`（只更新已建档行，不为未建档目标凭空建档，地址撤销如实写空串）；register 路径此前已由 `syncDiscoveredPrinters` 覆盖。同步后 `validateRawTransport` 的 raw_target 闸门不再拿旧地址判断。
- **B2/P2-10 改派前强制确认「上次派发没出纸」（拍板⑧）**：补打接口 `needs_reassign` 路径响应新增 `unconfirmed_dispatch`（本请求改状态前读取的「已派发未回执」状态）与 `dispatched_at`；前端改派弹窗据此展示警告（可能已出纸，出纸状态未知，请到原工位亲眼确认），并新增**强制勾选「我已确认：上次派发没有出纸」**后「改派并补打」才可用——防重复出纸打两遍。API 直连防线不变：显式改派未决任务仍 409。

### 变更 Changed
- **打印代理版本号补涨 v2.2.1 → v2.2.3**（package.json + 界面副标题）：v1.30.2 的 B1 去重（代理改动）当时漏改了版本号，本次随 B4 代理端改动一并同步；`configApi: 2` 能力上报不受影响。

### 决策记录（拍板⑤⑥⑧，用户 2026-12-09 拍板，全按推荐）
- **拍板⑤**：新旧代理混用=组合 a+b——旧代理派发不递增 attempt + 旧代理无 attempt 回执按当前编号放行结单；代理全部升级后逻辑自动失效。
- **拍板⑥**：直发到「档案有但代理实时清单未就绪」的打印机 → 拒绝并提示重试（fail-closed，不落默认打印机）。
- **拍板⑧**：改派前强制确认「上次派发没出纸」（多一步）。

### 测试前提更新
- `print-devices.test.js`：B4 后 `agentPrinterList` 只认实时上报——派发类测试（ZPL 直发/校准测试签/TSPL 直发）的假代理改为**如实上报实时清单**（`meta.printers`）；「尚未确认协议」等直发闸门断言不受影响（`validateRawTransport` 在派发能力校验之前）。
- `v1-29-2.test.js`：假代理 meta 补 `configApi: 2`（当前版本代理语义，attempt 断言保持）；旧代理兼容语义移至 `v1-30-3.test.js` 单独覆盖。

### 验证
- `cd server && npm test` → **295/295 全绿**（290 基线 + 新增 B3(a)/B3(b)/B4(a-b)/B4(c)/B2 五例，`v1-30-3.test.js`）。
- `cd client && npm run build && npx tsc --noEmit` → 通过；`npm run verify` → ✅ 全部硬门禁验证通过（Gate 1/2/3a/3b）。
- `cd print-agent && npm test` → **27/27 全绿**（23 基线 + 新增 printer-check 4 例）。
- **真实进程端到端冒烟 24/24 全过**（临时库 `C:/tmp/plb-smoke-v1303.db` + 端口 7813 + 两个真实 WS 假代理，脚本 `C:/tmp/plb-smoke-v1303.mjs`）：新代理派发 attempt 递增/正确回执结单、断线补打 → 重连 redispatch attempt=2 → 无 attempt 回执 409 → 带 attempt 结单、B4「档案有但实时未就绪」直发请求 400 拒绝、旧代理派发不改编号（attempt=0）+ 无 attempt 回执放行结单、原代理掉线补打 needs_reassign + unconfirmed_dispatch=true + dispatched_at、任务回 pending 保留代理锁。

---

## [1.30.2] - 2026-12-09
### 新增 Added
- **A1/P1-04B 在保菌株补录守卫**：新守卫 `mayApplyNormalOperation`（`server/src/services/isolate.js`）——当前在保的菌株补录**早于基准日期**（status_date 与最晚已生效事件取较大值）的普通作业（转板/活化/转管）时，只留历史留痕（事件 `applied=0`）：不写「在存」冻存管、不占孔位、不推时钟、不改状态；同日或更晚的作业照常生效（`>=` 口径）。适用批量录入（work-records）与单株传代表单（subcultures）两条路径。例外：新建菌株没填活化日期时 `status_date` 是建卡当天的录入痕迹而非生物事件日期，不否决更早的历史补录（否则「活化后未转管」窗口永远不可见）。
- **A4/P2-08 满盒批次「部分成功」**：批量转管遇整盒满孔时不再整批失败——纯历史补录项照常留痕（响应回传 `processedIds`），只有需落槽的菌株列入 `unplaced`（HTTP 409，错误信息指明换盒重试）；前端批量录入页解析 409 响应体，把已留痕项从待提交列表移除、未入库项保留，换个有空位的盒直接再提交即可。纯历史批次在满盒也正常成功（200）。
- **B1 打印代理端去重（PrintDeduper，代理 v2.2.2）**：代理队列新增最终裁决层（`print-agent/dedup.js`）——同 jobId+同 attempt 在 5 分钟短窗内已完成 → 短路回执 completed 不再打印；旧 attempt 还在队头、服务端已改派新 attempt → 旧的丢弃（不打印不回执）；新 attempt 先完成、旧 attempt 后到队头的乱序兜底同样丢弃。与打印安全门禁无关，不影响任何出纸字节、协议校验或取消语义。

### 修复 Fixed
- **A2/拍板④ 待办与提醒只认「成功的已生效事件」**：待办窗口源、办结子查询、到期提醒闭环基准全部加 `applied=1 AND result <> '未成功'` 过滤——历史补录（applied=0）与「未成功」传代事件不再推时钟、不再办结待办、不再抑制提醒。办结判定的业务日期按拍板①口径 `COALESCE(activation_date, return_date)`（activation_date 优先），修复 subcultures 表单扫码回管事件（只有 return_date）此前无法办结待办窗口的既有盲区。

### 决策记录（拍板结论，无代码改动）
- **A3 停保守卫三口径**（用户 2026-12-09 拍板，全部保持现状）：① 双日期并存时 `activation_date` 优先于 `return_date`（`eventBusinessDate`）；② 人工更正状态 `status_date` 记操作当天；③ 完全无业务日期的历史事件不参与守卫基准（不推时钟、不参与办结）。
- **拍板④**：失败的传代事件（result='未成功'）不算已生效，不推时钟/待办/提醒窗口。
- **A5 TOCTOU**：补录守卫「读-判-写」整体事务化（work-records 与 isolates 两处，`BEGIN IMMEDIATE` 内重读菌株状态）；并发正确性由结构保证，以功能回归覆盖（`server/test/v1-30-2.test.js` 4 例）。

### 验证
- `cd server && npm test` → **290/290 全绿**（286 基线 + 新增 A1/A2/A2-提醒/A4 四例）。
- `cd client && npm run build && npx tsc --noEmit` → 通过；`npm run verify` → ✅ 全部硬门禁验证通过。
- `cd print-agent && npm test` → **23/23 全绿**（16 例 + 新增 dedup 7 例）。

---

## [1.30.1] - 2026-12-07
### 修复 Fixed — 打印代理（v2.2.1）
- **`PLB_ZPL_HOST` / `PLB_ZPL_PRINTER_ID` 环境变量口径统一**：此前 `hasZpl()` 会因这两个环境变量上报 ZPL 直发能力，但 `printRaw()` 只读 `zplPrinters`，仅设环境变量时「上报能力却发不出」。现在启动时把二者按「env > agent.json」优先级并入 runtime 的 `zplPrinters`（`PLB_ZPL_PRINTER_ID` 缺省 `zebra-1`），上报能力与实际可发地址永远一致；`配置说明.md` 已补文档。（原 v1.30.0 待办项，spec 风险 7 关闭。）
- 在线验证：端到端冒烟通过——服务端一键拉起新版代理上报 `configApi:2 / remoteAllowed:true`；在线检测正例 `ok:true`，结构错误由服务端逐项拦截，本机事实错误（exe/.btw 不存在）由代理逐项回报。

---

## [1.30.0] - 2026-12-07
### 新增 Added — 打印代理网页配置中心（Print Config Center，代理端 v2.2.0）

> 背景：BarTender 模板与 ZPL/TSPL 直发地址此前只能改 `print-agent/agent.json` 并重启代理，现场调整很麻烦。本版把打印代理的运行时配置收进网页：在「标签打印 → 打印设备 → 代理配置」页可视化编辑，保存后经 WebSocket 热下发，**免重启生效**；任何一项校验不过则整份拒绝，代理保持旧配置继续打印（fail-safe，绝不出现半套配置）。

#### 服务端
- 新表 `print_agent_config`（每代理一行：source/version/applied_version/ack 结果）+ `print_agent_config_history`（每代理保留最近 20 版）。
- 新增 8 个接口：`GET /api/print/agent-configs`（列表，含离线代理的历史行）、`POST :agentId/validate|save|import|rollback|use-local`、`GET/PUT /api/print/aliases`（打印机队列名映射）。写接口仅 admin，读接口 admin/editor/viewer。
- WebSocket 协议升级到 `configApi: 2`：register 携带 `configState`，服务端下发 `agent_config` / `agent_config_validate`，代理回 `agent_config_ack` / `agent_config_validate_result`；ack 版本不匹配即丢弃，防过期覆盖。
- 服务端只做结构校验（字段/格式/上限）；文件系统事实（exe/.btw 是否存在、白名单、目录可写）由代理本机裁决。
- 审计新增 5 种动作（保存/检测/导入/回滚/切回本地）。`server/test/print-config.test.js` 13 例覆盖权限、版本、离线补发、旧版代理、超时、回滚、历史修剪、aliases、本机禁用远程。

#### 打印代理（v2.2.0）
- `main.js` 拆分为 bootstrap（agent.json 连接参数 + `allowRemoteConfig`/`allowedExeDirs`，不可远程改）与 runtime（zplPrinters/bartender，可热替换）；新增 `config-validate.js` 校验模块与 16 例单测。
- 窗口新增只读区块：「配置来源」（本地 agent.json / 网页配置 vN）与「最近网页下发」（已应用 / 被拒绝的逐项原因），`agent:config` IPC 通道实时刷新。
- 旧版代理（未上报 `configApi`）不受影响：服务端不下发任何配置消息。

#### 前端
- 「打印设备」页改为双页签：**打印机校准**（原内容原样保留）| **代理配置**。
- 代理配置页：每台代理一张卡 —— 状态条（版本/已生效/最后确认/拒绝原因）、BarTender 可视化（启用开关、exe、模板表格增删、数据目录、高级 args 折叠）、网络直发地址行编辑、检测配置 / 保存并下发 / 从代理导入 / 恢复本地配置 / 历史版本回滚，全部字段带白话 tooltip；旧版代理与本机禁用远程整卡只读并给升级提示；viewer/editor 只读，写仅 admin。
- 打印机队列名映射（`printer_aliases`）键值表格，支持 `代理ID::打印机名`（单机优先）与裸键（全局兜底）两种形态。

### 变更 Changed
- 打印中心与帮助页文案改指「打印设备 → 代理配置」（原「改 agent.json 并重启代理」的说法保留为备选路径）。
- 打印代理版本号 2.0.0 → 2.2.0（`package.json`、窗口副标题同步）；客户端 1.29.2 → 1.30.0。

### 待办 TODO
- 真机端到端验收（需接 BarTender 与网络标签机的电脑）：网页加模板 → 免重启生效 → 实际出纸；错路径 → 拒绝且旧配置继续；离线改配置 → 上线自动应用。验收清单见 `docs/specs/2026-12-07-print-config-center.md` §7。
- `hasZpl()` 会因环境变量 `PLB_ZPL_HOST`/`PLB_ZPL_PRINTER_ID` 上报直发能力，但 `printRaw` 只读 `CONFIG.zplPrinters` —— 仅设环境变量时会「上报能力却发不出」。范围外发现，单独记录，本次不扩大改动。

---

## [1.29.2] - 2026-12-07
### 修复 Fixed — 补录守卫 / 日期口径 / 打印派发幂等 / 审计完整性（ChatGPT 审计 9 条 + 2 风险全量整改）

> 背景：外部审计指出补录（事后批量录入）在若干路径上会以「历史」压过「当前状态」，打印派发在重连/补打/改派场景存在同一任务重复下发，审计日志缺前值。本版按用户拍板的规则整改：**补录只留历史，当前状态为准；只有补录业务日期严格晚于当前状态日期才允许改变状态**；同日停保仍生效（业务决定，测试锁定）。

#### 修复（补录守卫 / 归属与状态）
- **统一日期口径**：把已有的 `server/src/lib/date-normalize.js`（`normalizeDateValue`）统一接入全部业务日期入口：菌株新建/PATCH、装管 `filled_date`、传代 `activation_date`/`return_date`/新管 `filled_date`、补录 `op_date` 写入前一律归一化（支持 `YYYY-M-D`、`YYYY/M/D`、`YYYY.M.D`、`YYYYMMDD`、Excel 序列号）；不存在的日历日（如 `2026-02-31`）一律 400，不再落库。
- **① 扫码转管事件可见性**：只有 `return_date`、`activation_date` 为空的转管事件现在也参与停保守卫比较（`eventBusinessDate` 统一取归一化后的业务日期），补录更早日期的停保不会误把当前管移出、误改状态。
- **② 补录早于停保的装管/传代**：只写历史事件（`applied=0`）与历史管记录（`status='移出'`、无孔位），**不占孔、不推进 `last_activation_date` 时钟、不恢复状态**；严格晚于停保日的补录正常恢复并占孔。单株装管与传代带新管两条路径同规则。
- **③ 混合/非法历史日期**：守卫比较改为 JS 归一化后的业务日期（不再用 SQL 文本 MAX，`2026/11/20` 不会再压过 `2026-11-30`）；非法历史日期不参与比较、不污染状态时钟。

#### 修复（打印派发幂等）
- **⑦ 先占归属再发送**：派发改为条件抢占 `UPDATE ... WHERE status='pending' AND dispatched=0` 成功后再生效发送，DB 不可能出现「已发出但仍可被别的代理认领」。
- **dispatch_attempt**：每次派发自增并随消息下发，代理回执原样带回；**⑥ pending（等待补发）任务的迟到回执一律拒绝**，过期 attempt 回执也拒绝，避免旧回执提前收口/误改终态。
- **④ 重连补发与改派互斥**：原代理离线补打后重连自动补发（attempt=1）接管任务，此后改派必须 409，同一 jobId 不会被发送两次；超过 2 分钟无回执才允许补打。
- **⑤ 发送失败回滚**：socket 发送抛错 → 任务回滚 `pending/dispatched=0` 并保留原归属，响应与审计如实记录 `delivered:false, reassigned:false`，不再谎称已改派。
- **风险2 打印机能力闸门（fail-closed）**：派发前校验目标代理确实拥有该打印机（实时清单 + 落库档案并集），无此打印机拒绝派发（显式在线代理 → 400；补发路径跳过该任务）；新增 `print.printer_aliases` 设置支持各电脑本地队列名映射（`agentId::任务名` 优先，全局名兜底），ZPL/TSPL 仍要求精确匹配。空打印机名 = 系统默认打印机，行为不变。

#### 修复（审计与打印中心）
- **⑧ 审计完整性**：PATCH 菌株审计补 `before_json`（修改前原值）；批量审计 `after_json.rows` 记录**实际命中行**（含每行 before/after），不再是请求 id 列表；审计写入与业务同事务（`writeAudit({handle})`），审计失败业务回滚。风险1「审计静默失败」在事务路径上消除（打印任务审计仍为旧的非事务 best-effort）。
- **⑨ 打印中心盒清单预填**：`GET /api/storage/boxes` 新增 `ids=` 精确查询（上限 500，按请求数放宽截断）；盒页「打印盒标签」预填改为按 id 直取并合并勾选，**不再因默认前 200 条截断而漏选**；已不存在的盒给出提示而非静默放弃，空搜索刷新不会把预填盒挤出清单。

#### 测试
- 新增 `server/test/v1-29-2.test.js` 8 个用例覆盖上述全部整改点（日期归一化/400、扫码事件守卫、历史管不占孔不推时钟、混合日期、审计前后值、派发 attempt 与回执、改派互斥、发送失败回滚、能力闸门与别名、同日停保）。
- `server/test/box-label.test.js` 增补 `ids` 精确查询断言；`labels.test.js` 回执用例按新状态机（须 queued+dispatched+attempt）修正。

#### 强制验收记录
- **`npm run verify` 全绿（EXIT=0）**：`[PASS] Gate 1/3 静态安全、UI 风格与卫生扫描` · 后端 `tests 273 / pass 273 / fail 0` · `[PASS] Gate 2/3` · `[PASS] Gate 3a/3 tsc` · `[PASS] Gate 3b/3 build`。日志 `C:/tmp/verify-1292.log`。
- 改动文件：`server/src/services/isolate.js`、`server/src/routes/isolates.js`、`server/src/routes/work-records.js`、`server/src/routes/print.js`、`server/src/routes/print-devices.js`、`server/src/routes/storage.js`、`server/src/lib/audit.js`、`server/src/db/schema.js`（新增 `subculture_event.applied` / `print_job.dispatch_attempt` 迁移）、`print-agent/main.js`（回执带回 attempt）、`client/src/pages/print/PrintCenter.tsx`、`server/test/v1-29-2.test.js`（新增）、`server/test/box-label.test.js`、`server/test/labels.test.js`。未触碰 `server/data/`，未改无关功能。

---

## [1.29.1] - 2026-12-04
### 修复 Fixed — 全站表格表头压住首行（菌种库发现 → 全站扫尾）

> 根因：`.table thead th` 的 `position:sticky; top:56px` 是给**页面级滚动**避开固定顶栏（56px）用的；当表格处于**局部滚动容器**（卡片 `overflow:auto/hidden`、抽屉 body、弹窗 body）内时，sticky 相对的滚动口变成容器本身，56px 偏移把表头往下压、盖住首行数据（实测重叠 49px）。全站 44 张表格全部位于 SectionCard / 卡片内联 overflow / modal·drawer body 等裁剪容器内，即全站同病。

- **theme.css 新增工具类规则** `.table-scroll .table thead th, .table.table-scroll thead th{ top:0 }`：滚动包裹层加 `table-scroll`（或 SectionCard/抽屉宿主里给表格自身加）即把偏移归零；页面级表格（文档滚动）保持 56px 不变，视觉零回归。
- **全站扫尾：27 个文件 / 44 张表 1:1 覆盖**（每个含表文件内 `table-scroll` 与 `<table` 计数逐一相等）：
  - 包裹层加类：`OpLog`、`Dict`、`Todos`×2、`ImportModal`×2、`fta/Batches`、`fta/Inventory`×4、`fta/Ledger`、`fta/RegistryNew`、`fta/Samples`、`fta/SamplingImport`×3、`fta/SeqBatches`×2、`fta/SsrImport`×2、`operator/BatchRecord`、`operator/Inspection`×2、`operator/OperatorHome`、`print/Devices`、`print/PrintCenter`、`settings/Users`；
  - SectionCard / 抽屉宿主内给表格自身加类：`FileHub`×2、`Primers`×2、`settings/AiAccess`×2、`settings/Basic`×2、`settings/Help`×2、`settings/Thresholds`、`fta/ArchiveBoxes`；
  - 菌种库页面族（首轮已修，本版合并交付）：`isolate/Isolates`×3、`isolate/Due`。
  - 未改动任何业务逻辑与无关功能；4 处不含表格的 overflow 元素逐一排除，零误伤。

#### 强制验收记录
- **`npm run verify` 全绿（EXIT=0）**：`[PASS] Gate 1/3 静态安全、UI 风格与卫生扫描` · 后端 `tests 265 / pass 265 / fail 0` · `[PASS] Gate 2/3` · `[PASS] Gate 3a/3 tsc` · `[PASS] Gate 3b/3 build`。日志 `C:/tmp/verify-1291-sweep.log`。
- **浏览器 E2E（预览 7802，dist 产物，DOM 几何测量）**：遍历 20+ 路由/页签 + 导入弹窗，累计 35 次表格渲染采样（去重约 24 张），**全部 `th` 计算样式 `top:0px`、表头底与首行顶重叠 0px、异常 0**——含操作记录、菌种库、FTA（批次/库存/样品/台账）、设置 5 页签、文件库、字典、引物、操作员巡检/待办、打印中心/设备、弹窗内表。暗色复测（操作记录、设置-帮助）同 0px；375×812 移动端复测 0px 且页面无横向溢出。验收后已复位亮色 + 桌面视口。

---

## [1.29.0] - 2026-12-04
### 在线底图接入：设置里 9 家服务商全部真正可用（P0–P4 一次性交付）

> 背景：设置页「地图底图」此前只是存 `app_setting` 的预留槽位，没有任何消费方——填了天地图 key，地图页依旧用离线 `/world.json`，所以「加了 API 没反应」。本版把 offline / osm / carto / tianditu / gaode / baidu / google / here / other 九家全部接到地图页。

#### 新增 Added
- **客户端直连瓦片层**（`client/src/map/tilelayer.ts`）：DOM `<img>` 垫在 ECharts canvas 之下（`<img>` 不能带鉴权头，故由浏览器直连服务商，服务端不做代理），按视口回收节点、最多 900 张安全阀、逐张 onload/onerror 结算。
- **坐标预投影管线**（`client/src/map/proj.ts`）：WGS-84 → 服务商基准（WGS-84 / GCJ-02 / BD-09）→ Web Mercator 米制平面；国界 GeoJSON 与点位走同一条链，注册为 `world` / `world:gcj02` / `world:bd09`，换服务商只花一次内存投影。GCJ-02/BD-09 换算借鉴 eviltransform（MIT）。
- **服务商矩阵**（`client/src/map/basemaps.ts`）：OSM、CARTO、天地图（WMTS 双层底图+注记，TILEMATRIX=标准 z，z≥1，GetCapabilities 实证）、高德（GCJ-02）、百度（自有格网+BD-09，实验性）、Google（可选 lyrs）、HERE（key+style）、其他/自建（自定义模板 + extra JSON：subdomains/maxZoom/coordSys/attribution）。服务商清单与坐标系备注参考 Leaflet.ChineseTmsProviders（MIT）。
- **像素级仿射同步**：`convertToPixel` 四点标定（±1e6 米）得 ox/sx/oy/sy，`georoam` / `finished` / resize / 主题切换后 rAF 合并同步；choropleth 模式仿射取自 map series，其余取 geo。瓦片级别按「一瓦片 256–512px」公式取整并夹到服务商 min/maxZoom。
- **设置页底图配置升级**（`settings/Basic.tsx`）：每家服务商的中文白话说明卡（是什么、key 去哪申请、留空会怎样、注意什么）；已保存 key 回显可改；`api_url` 仅「其他/自建」可填；高级参数/备注按服务商给示例；**「测试连接」**用当前表单值实测一张中国境内探测瓦片，区分「可用 / 服务器有响应但不是图片（key 无效/白名单 403）/ 网络不通或超时」三态。
- **离线自动回退**：瓦片全部失败（ok=0 且无 pending）时隐藏瓦片层、恢复实色离线世界图，出 `.banner-warn` 横幅（含「重试」）并隐藏版权署名；只读用户不开底图也无影响。
- **深色底图**：暗色主题下瓦片套 `filter: invert/hue-rotate/saturate/brightness/contrast`（纯滤镜，无色值）。
- **版权署名**：底图生效时右下角显示服务商 attribution 胶囊。
- **服务端**：`GET /api/settings/map` 回传 `api_key` 明文（地图页拼瓦片地址所需；仅登录用户可取，属**有意安全降级**，头注释已写明；天地图 tk 可配域名白名单+额度限流兜底）。PUT 行为不变（空串保持、`clear_api_key` 清空、adminOnly、写审计）。

#### 变更 Changed
- **`aspectScale: 1`**：geo 与 map series 由 ECharts 默认 0.75 改为等比例，方与 Web Mercator 瓦片方形格网一致（顺带修正离线图经度方向被压扁 25% 的旧视觉）。世界图与气泡/点位位置因此略有变化，属预期。
- 设置页区块标题「地图底图（预留配置）」→「地图底图（在线 / 离线）」。
- 启用在线底图时，国界填充改半透明面纱（亮 34% 白 / 暗 32% 墨绿），choropleth 色阶加 `BF` alpha 让路网透出；离线模式保持原实色，视觉不变。

#### 修复 Fixed
- **「天地图添加 API 没反应」**：根因即上述预留槽位无消费方；现已真正生效（保存后到「分析 → 地图」刷新即可看到）。
- 地图页国家/点位/网格数据始终按 WGS-84 经纬度直投墨卡托，GCJ-02/BD-09 底图下会整体偏移几百米；现统一走 `toMerc` 预投影，与瓦片对齐。
- 瓦片层失败不再「静默白屏」：自动回退 + 横幅 + 重试。

#### 待办 TODO
- 百度为实验性支持（自有格网按公开公式换算），若发现错位请改用高德；Carto 与 Google 在开发机网络不可达（属网络问题非实现缺陷），可用「测试连接」自检。
- GCJ-02 底图下国界按算法整体偏移，境外不偏移，国界附近可能有轻微「撕裂」（加密坐标系固有现象）。
- 地图页暂无导出图片功能；日后若加，需先把 DOM 瓦片合并进 canvas（现架构不能直接导出底图）。

#### 强制验收记录
- **`npm run verify` 全绿（exit=0）**：`[PASS] Gate 1/3 静态安全、UI 风格与卫生扫描` · 后端 `tests 265 / pass 265 / fail 0` · `[PASS] Gate 2/3` · `[PASS] Gate 3a/3 tsc` · `[PASS] Gate 3b/3 build`。日志 `C:/tmp/verify-1290-final.log`。
- **浏览器 E2E（预览 7802，dist 产物，admin/editor/viewer/operator 四角色）**：
  - OSM 实网出图：1440×900 z=1 4/4 瓦片、820×1024 4/4、390×812 z=0 单瓦片全覆盖；pill「底图：OpenStreetMap」、attribution「© OpenStreetMap contributors」、无横幅；4× 点位视图 24/24 加载，合成拖拽平移后瓦片节点按视口回收重建、与矢量层保持对齐。
  - 高德（GCJ-02）：64/64 瓦片加载，attribution「© 高德地图」，无横幅。
  - **失败回退**：`other` 指向不可达地址 → 瓦片层隐藏（host display:none）、实色离线图恢复、`.banner-warn` 横幅文案含原因与「重试」、pill 显示「已回退离线图」；点「重试」重新发起后仍失败则横幅保持。
  - **越界瓦片修复**：z=0/界内视图不再请求负索引瓦片（修复前 24 个 404，修复后 0 个越界请求）。
  - 设置页「地图底图（在线 / 离线）」：天地图假 key 回显（password + 显示切换）、内置 URL 模板说明、中文白话说明卡；「测试连接」2.5s 返回「服务器有响应，但返回的不是图片…（HTTP 403）」三态诊断 toast。
  - 深色：瓦片层 `is-dark` 滤镜生效、亮暗切换后类名跟随；5 套 accent（moss/ocean/amber/plum/graphite）逐一点选 `data-accent` 正确、无报错。
  - 权限：admin/editor/viewer 地图页均正常出图、无横幅；operator 侧边栏无「分析·地图」入口（`#/stats` 重定向到工作台，属既有权限设计，本版未改动）。三终端均无横向溢出；控制台无本轮新增 JS 报错（失败回退测试自身的 400/ERR_UNSAFE_PORT 属预期）。
  - E2E 结束后已把 e2e 库 `provider` 还原为 `offline`。

---

## [1.28.1] - 2026-12-04
### 页签条窄屏溢出修复（零业务逻辑改动）

#### 修复 Fixed
- **`#/settings` 等页签条在 ≤430px 下整页横向溢出约 46px**（v1.27.0 Tabs 既有问题）：`.tabs` 改为**容器内横向滚动**——`max-width:100%` + `overflow-x:auto` + 隐藏滚动条；`.tab` 加 `flex:0 0 auto` 不被压缩。页面本身恢复无横向溢出，桌面端布局不变。自动覆盖全部 Tabs 使用处：设置（5 页签）/ 打印中心 / 菌株库 / 分析 / 引物 hub，以及手写 `.tabs` 的 FTA / 收样登记。
- **窄屏滚动后激活页签可能不在视野内**：`ui.tsx` 的 Tabs 测宽时若激活页签超出可视范围，自动平滑滚入视野（居中；尊重 `prefers-reduced-motion`，减少动态时瞬时跳转）。

#### 强制验收记录
- `server/` 零改动；仅改 `client/src/styles/theme.css` 与 `client/src/components/ui.tsx`。
- `npm run verify` 全绿：Gate 1 静态+UI 门禁 · 后端 265 例全过 · tsc 0 错 · build 成功。
- 浏览器 E2E（预览 7802，dist 构建产物）：390 / 820 / 1440 下 `#/settings` 五页签、`#/print` 三页签、`#/fta`、`#/isolate`、`#/analytics`、`#/primers` 逐页测量 `main.scrollWidth == main.clientWidth`；390 下切到末位页签（帮助说明）自动滚入视野；亮/暗双模截图核对，零 JS 报错。

---

## [1.28.0] - 2026-12-04
### 全站页面视觉统一对齐与内联样式收口（零业务逻辑改动）

> 硬约束：`server/` 零改动（`git diff -- server/` 为空）；`api()` 调用、状态逻辑、表单提交字段、筛选参数、角色权限判断零改动；仅改 `client/src/pages/**`、`client/src/components/**`、`client/src/styles/theme.css` 与 `scripts/verify-gates.mjs`。

#### 变更 Changed
- **36 个页面/组件内联样式收口**：`style={{…}}` 出现次数 1203 → 1114（-89，-7.4%），统一改用语义类：`.stack-sm/md/lg`（纵排间距）、`.toolbar-row`（横排工具行）、`.badge-group`（状态胶囊组）、`.field`（表单字段）、`.grid-2`（两栏）、`.kpi-grid`（指标卡）；覆盖工作台/待办、菌株库与操作员作业 9 页、FTA/引物/文件/分析 13+ 页、打印中心与设置 10 页。保留内联的均为计算几何量（标签设计画布、ECharts 容器、表格列宽、滚动容器）。
- **Gate 12 颜色白名单 7 → 3**（`scripts/verify-gates.mjs`）：仅保留 ECharts 色板（`analytics/MapView.tsx`、`components/chart.tsx`）与标签打印画布（`print/Designer.tsx`）；Login / Scan / ScanRegister / settings/Basic 四处硬编码颜色清零后移出白名单，门禁收紧为全站页面/组件 0 硬编码颜色。
- **theme.css 令牌补充**：`--pal-*`（五套 accent 的固定亮色身份值，供登录页/设置页色板预览）、`--qr-surface`（二维码恒白底，识读物理要求）、`--scan-void`（扫码取景排帧底）；新增 `.section-card-body--bleed .list-row` 对齐规则与 `button.list-row` 按钮化行样式（消息中心等）。

#### 修复 Fixed
- **表格行预警左条不显示**：`border-collapse:collapse` 下 `tr` 的 box-shadow 不绘制 → 预警行改由首列 `border-left:3px` 承担；`.card-hover:hover` 会重写卡片阴影 → `.card.row-alert-*` 悬停时左条保留。
- **区块卡标题行窄屏溢出**：`.section-card-head` 补 `flex-wrap:wrap`，390px 下标题与右侧按钮不再互相挤压。
- **手机端小按钮触控高度**：`btn-sm` 移动端 38px → 40px（达到触控目标下限）。

#### 待办 TODO
- `#/settings` 的 5 个 hub 页签在 ≤430px 宽度下整页横向溢出约 46px（v1.27.0 Tabs 滑块既有问题，本批未改动该组件；建议单独一版：窄屏 `.tabs` 改 `overflow-x:auto` 或允许换行）。
- `--text-mute` 对比度偏低（既有问题，白底上小号辅助文字偏灰）。
- 表格虚拟滚动、生产库 51 个冻存盒缺编码（v1.26.0/1.27.0 遗留不变）。

#### 强制验收记录
- `git diff --stat -- server/` = 0 行（server/ 零改动）。`npm run verify` 全绿：Gate 1 静态+UI 门禁 · Gate 2 后端 265 例全过 · Gate 3a tsc 0 错 · Gate 3b build 成功（仅历史 chunk-size 提示）。
- 浏览器 E2E（预览 7802，dist 构建产物）：4 角色（admin/editor/operator/viewer）× 3 终端（1440/820/390）× 亮/暗抽检无新增横向溢出；暗色下打印中心/打印设备/基本设置与亮色下打印三 tab/设置五 tab 全部截图核对，零 JS 报错（仅 operator 访问 stats 接口的 2 条设计内 403）。
- 硬编码颜色行 28 → 21，剩余 21 行全部落在允许集（MapView 11 · chart.tsx 5 · theme.ts 3 · App.tsx 1 · Designer 1）；App.tsx 的 1 行色板默认值不在 Gate 12 扫描范围（仅扫 pages/components），未命中。

---

## [1.27.0] - 2026-12-04
### 设计系统统一重塑 + 动效规范 + 永久视觉门禁（零功能变更）

> 硬约束：路由 / 按钮 / 表单 / 接口 / 权限 / 业务逻辑零改动；`useUsbScan` 键盘扫码、`data-testid`、ARIA 语义、≤900px 手机底部导航全部保持可用。全端全权限（admin/editor/viewer/operator × 1440/820/390px × 亮/暗 × 5 套色板 + 自定义 + print-agent）共用同一套令牌与动效；零新增 UI/动效库（原生 CSS 变量 + React 状态，100% 离线）。

#### 新增 Added
- **设计宪法** `docs/specs/ui-design-constitution.md`：令牌表（亮/暗、5 套 accent、color-mix 派生规则）、组件原语、动效表、角色×设备验收矩阵；`CLAUDE.md`「设计硬标准」同步指向它。
- **外观弹出器**（顶栏「外观」）：亮/暗 + 5 套预设色板 + 自定义色收进弹层，点外部 / Esc 收起；顶栏常驻 5 色点收编，减少视觉噪音。
- **统一动效原语**（`client/src/components/ui.tsx`）：Modal / Drawer 进退场状态机（180–240ms，退场动画结束后才卸载）、全局 Esc 只关最上层、Toast 3000ms 倒计时条 + 悬停暂停 + 点击即关、Tabs 测宽滑块（`useLayoutEffect` + `ResizeObserver`）、路由切页 200ms 淡入上浮。
- **语义布局类**：`.kpi-grid / .grid-2 / .grid-auto / .stack-sm|md|lg / .toolbar-row / .badge-group / .list-row / .row-alert-warn|danger / .banner-info|warn|danger`，新页面直接复用。
- **机器门禁 4 条**（`scripts/verify-gates.mjs` 第 9–12 条）：CSS 禁 React 驼峰属性名；页面/组件禁内联 `animation:` 与 `@keyframes`；页面禁裸 `<h1 className="page-title">`、禁新增独立 `.css`；页面/组件禁硬编码颜色（存量白名单 `LEGACY_COLOR_ALLOW` 7 个文件，指令包 C 收紧为空）。

#### 变更 Changed
- **`theme.css` 令牌整文件重写**：白底科研工作台基调（`#F5F7F6` 底 + 四阶梯表面 + 深墨文字）；暗色四阶梯 `#0B0F0D → #1E2822`；语义色、`--card-highlight`、三级阴影；字体栈 Inter（UI/标题）+ JetBrains Mono（编号/数字 tabular）+ Fraunces（仅拉丁展示）；圆角 6/8/14/18/pill；控件 36px（小 30px，手机 ≥40px）；`.select` 内联 SVG 箭头；表头 `--surface-2` 12px/600 无大写；行 hover `--accent-hover-row`。
- **5 套 accent 亮/暗双档** + 派生色全部 `color-mix`（`--accent-soft` 10% / `--accent-ring` 22% / hover 5.5%）；新增 `--accent-contrast`（亮=白，暗=`#0B0F0D`），修掉「暗色模式 accent 是浅色而文字写死白」的不可读问题。
- **外壳**：侧栏 236px + 28×28 品牌徽标 + 激活项 3px 左指示；56px 毛玻璃吸顶顶栏（`backdrop-filter: blur(10px)`）；≤900px 毛玻璃底部导航（z-index 40，低于弹层 50）。
- **`App.tsx`**：仅动外壳——外观弹出器、品牌徽标、路由切页过渡（按一级路由 key，`animation-fill-mode` 严格 `backwards`，防 v1.20.13 fixed 底栏被劫持事故回潮）；手机 ≤640px 顶栏单行化（用户名文本收起为头像，完整名称移到 `title`）。
- **`Login.tsx`**：视觉重绘——左侧纯 CSS 微孔板矩阵（克制不闪烁），亮暗双模、色板切换收进 `.swatches`；登录逻辑与接口未动。
- **`print-agent/index.html`**：仅 `<style>` 同步主站令牌（离线系统字体栈、亮色单主题、moss accent）；页面结构与 IPC 脚本逐字未动。
- **`theme.ts`**：自定义主色只注入 `--accent / --accent-strong`（暗色自动提亮 30%/52%），soft/ring 交给 theme.css 的 color-mix 派生，自定义色与 5 套预设行为一致；localStorage 键与 5 个预设 ID 100% 兼容。
- **Toast / Modal / Drawer 视觉**：遮罩 `rgba(12,16,14,.42)` + `blur(4px)`；`prefers-reduced-motion` 下全部动效中和为 0.01ms，JS 状态机跳过退场等待。

#### 修复 Fixed
- `.fbar-sep` 误写 `flexShrink`（React 驼峰进 CSS，浏览器忽略）→ `flex-shrink: 0`，筛选条分隔符不再被压缩。
- 删除 `body::before` 的 `feTurbulence` 噪点层（性能损耗 + 暗色下发灰）。
- **手写页签条激活项白字配白底不可读**（用户实测反馈）：`FtaHub` / `RegistryNew` / `OperatorHome` 三处页面自行渲染 `.tabs > .tab.active`，没有 `ui.tsx` Tabs 组件的 `.tab-indicator` 滑块提供底色，而 `.tab.active` 的 `--accent-contrast` 文字色（亮=白 / 暗=深）失去背景衬托。theme.css 用 `.tabs:not(:has(.tab-indicator)) .tab.active` 给手写版激活项直接补 `--accent` 底色 + `--shadow-1`，两种形态（组件滑块版 / 手写版）亮暗均实测可读；组件版行为零变化。
- 手机底部导航横向滚动时不再显示 16px 原生滚动条（`scrollbar-width:none` + `::-webkit-scrollbar`，触摸端标准形态）。

#### 待办 TODO
- 存量硬编码颜色清理（指令包 C）：`LEGACY_COLOR_ALLOW` 7 个文件（Login/Scan/ScanRegister/MapView/Designer/Basic/chart）清理后把门禁白名单收紧为空。
- `settings/Basic.tsx` 管理员自定义色板仍是旧 hex 预览，随指令包 C 一并改为读主题令牌。
- 表格虚拟滚动（历史遗留，见 `TODO-收尾.md`）。
- 生产库 51 个冻存盒无编码、盒标签预设无人类可读编码文本（v1.26.0 遗留，数据侧补录）。

#### 强制验收记录
- `npm run verify` 全绿：Gate 1 静态+UI 门禁 · Gate 2 后端 265 例 · Gate 3a tsc 0 错 · Gate 3b build 0 CSS warning（仅历史 chunk-size 提示）。
- 浏览器 E2E：admin/operator 角色 × 1440/820/390px × 亮/暗 × 5 套色板 + 自定义色全部实测（computed `--accent` 与规格逐值一致）；Modal 进场 `.in` → Esc 后 `.out` → 150ms 卸载；Tabs 滑块 transform/宽度与按钮实测对齐；手机底栏经四段路由切换始终贴底（bottom gap = 0）；390px 顶栏 56px 单行；print-agent 页面视觉同步。

---

## [1.26.0] - 2026-12-04
### 巡检收尾支持批量放回冻存盒（勾选 + 扫码，两种模式）；冻存盒增加可维护编码与盒标签打印

#### 新增 Added
- **操作员巡检收尾 · 批量放回冻存盒**（`client/src/pages/operator/Inspection.tsx`）：原来的「选一个盒 → 选设备 → 放回」重复点击改为一条完整工作流，且一个页面提供两种模式，随时切换：
  - **收集后批量放回**（默认）：先选「放回到（设备 / 层·侧）」，再勾选列表或扫码收集多个盒（重复扫码自动去重），最后点「批量放回 N 个」一次提交。
  - **连续扫放回**：选好目标后，扫一个立即放回一个；每行也有「放回」按钮，右侧记录最近 8 次放回结果（成功/失败与去向）。
  - **扫码/输入**：支持扫码枪键盘输入与摄像头 `ScanDialog`；匹配键为盒编码、盒名、盒 id（三选一，精确匹配、不区分大小写），盒上没有条码时直接扫/输盒名也可以。摄像头不可用（无设备、非 HTTPS）时弹窗内降级提示，不阻塞扫码枪。
  - 列表按设备分组，带筛选（盒名/编码/设备）、全选当前、已选计数；空态给出下一步引导；每次放回后自动刷新「当前位置」。
- **冻存盒可维护编码**（`client/src/pages/isolate/Locations.tsx`）：管理员/编辑在盒页可「编辑名称/编码」（`PATCH /api/locations/:id` 支持 `code`）；新建设备/层/盒表单增加「盒编码（可选，打印 / 扫码用）」；盒页面包屑与瓦片显示编码，并有「打印盒标签」入口（`#/print?kind=storage_box&box_ids=…`）。
- **打印中心「冻存盒」类别**（`client/src/pages/print/PrintCenter.tsx`）：新增第 4 类数据源，走 `GET /api/storage/boxes`（搜索盒名/编码/设备）；支持 hash 预填（`kind=storage_box&box_ids=`）自动勾选；切类别时自动选匹配模板。新增预设模板「冻存盒标签·预设」（50×25mm 圆角，名称/路径/容量文本 + Code128 条码绑定 `code`，无编码时回落盒名），幂等种入、不可删除。
- **后端**：
  - `POST /api/locations/put-back` 批量放回接口（`server/src/routes/locations.js`）：只改 `parent_id`、目标必须是设备/层、同父视为未变（幂等）、禁止跨域；操作员走精确形状守卫 `canBatchPutBackBox`（`server/src/middleware/permissions.js`），真实移动才写 `put_back_box` 审计；全有或全无事务。
  - `GET /api/storage/boxes`（`server/src/routes/storage.js`）：分页盒列表，带编码/设备/层/路径/孔位统计与 `q` 搜索；操作员只见 isolate 域。
  - 存储总览树节点补 `code`；`previewItems('storage_box')` 与 `fieldOf` 编码回落（`server/src/services/label-render.js`）。

#### 变更 Changed
- **非管理员工作台风格统一**（`client/src/pages/operator/OperatorHome.tsx`、`client/src/styles/theme.css`）：常用操作与今日待办改用统一的 `SubHeader` / `SectionCard` / 图标位（新增 `.icon-tile`），去掉手写内联 chip 样式；加载与空态改用 `SkeletonLines` / `EmptyState`。入口、数据与权限不变。

#### 验证
- `cd server && npm test` → **265/265 通过**（新增 `location-putback.test.js` 批量/幂等/混合/越权/跨域/全有或全无/审计用例，`box-label.test.js` 盒列表/搜索/域名/编码回落/预设/预览用例；`labels.test.js` 预设数量改为 3）。
- `cd client && npx tsc --noEmit` → 退出码 0；`npm run build` → 构建成功（仅 chunk 体积提示）。
- **浏览器端到端（临时快照库 + 独立 7802 端口，未触碰 `server/data/` 生产数据）**：
  - 管理员：盒页编辑编码 `E2E-BOX-01` → 面包屑显示；「打印盒标签」进入打印中心 → 「冻存盒」类别激活、盒自动勾选、模板自动匹配「冻存盒标签·预设（50×25mm）」→ 点「预览」真实渲染盒名/路径/Code128 条码（仅预览，未提交打印任务）。
  - 操作员：目标「摇床2」+ 扫盒名 `HAAS1113LB` + 扫编码 `E2E-BOX-01` → 已选 2 个 → 批量放回成功，两盒「当前位置」变为摇床2；重复放回同一盒走幂等（未变）；切「连续扫放回」后回车扫 `HAAS1114LB` 立即放回并写入放回记录；摄像头弹窗标题随模式变化，无摄像头时降级提示。
- **生产进程已重启**：`https://0.0.0.0:8443` 重新监听，`/api/health` → `ok:true, db_ok:true, print_agents_online:1`；未登录访问 `GET /api/storage/boxes` 返回 401（新路由已生效且有鉴权）。全程未向任何真实打印机提交任务。

#### 待办 TODO
- **生产 51 个冻存盒当前编码全为空**：管理员需在盒页补编码后才能按码扫；未编码时按盒名扫/输可用（条码回落印盒名）。
- 预设盒标签只印条码、无人读编码文本；需要时可在「模板设计」里加一个 `text` 元素绑定 `code`，或后续增强预设。

---

## [1.25.4] - 2026-12-03
### P1-04 按业务拍板落地：补录停保不覆盖更晚作业；记录同日与手动改状态的拍板结论

#### 修复 Fixed
- **补录停保镜像守卫（拍板 2A）**：`POST /api/work-records` 的停保分支新增 `mayApplyDiscardStatus()`（`server/src/services/isolate.js`）——本次停保的业务日期**严格早于**该菌株已有的最近一次作业事件（`subculture_event` 任意 kind）时，只写入历史事件，不更新当前状态、不移出在存冻存管；响应带 `discardSkipped`，批量录入页提示「N 株停保日期早于之后已有的作业，只留历史、当前状态不变」。同日相等按「停保生效」处理，与恢复守卫同日偏向停保的取舍一致。
- 典型场景：12-05 重新引回并录活化（在保）后，补录 11-20 的「丢失」不再把菌株打回丢失，也不再移出 12 月新建的在存管；更早的停保补录同样不会覆盖最近一次停保确定的状态。

#### 变更 Changed
- 业务拍板结论（2026-12-03，同步写进整改清单 P1-04/P1-08）：
  - **同日先后**：维持保守——同一天停保与作业并存时不自动恢复；确需纠正由 admin/editor 手动改状态（写审计）。
  - **手动改状态**（单株 `PATCH /api/isolates/:id`、批量编辑 `POST /api/isolates/batch`）维持为人工更正出口，不加业务日期限制。
  - **补打 `agent_id` 为空的历史任务**：沿用创建时策略（交给第一台在线代理），不强制人工选代理。

#### 验证
- `cd server && npm test` → **259/259 通过**（新增镜像守卫用例：早于现有作业的补录停保只留历史、不移管；同日停保生效；早于最近一次停保的补录不覆盖）。
- `cd client && npx tsc --noEmit` → 退出码 0；`npm run build` → 构建成功。
- 未向任何真实打印机提交任务。

---

## [1.25.3] - 2026-12-03
### 生产环境整改 P1-04 / P1-08：历史补录不再覆盖当前状态；补打锁定原打印代理

#### 修复 Fixed
- **P1-04 历史补录与当前状态**：批量补录（`POST /api/work-records`）、单株装管（`POST /api/isolates/:id/tubes`）、单株传代（`POST /api/isolates/:id/subcultures`）三个入口在自动恢复「在保」前，先比对该菌株最近一次停保类事件（`subculture_event.kind='discard'`）的业务日期：本次作业日期**早于或等于**停保日期时，只写入历史事件/冻存管，当前状态保持不变；接口返回 `statusRestoreSkipped`，批量录入页提示「只留历史、当前状态不变」。**晚于**停保日期的合法恢复（重新引回、重新活化）不受影响，照常恢复「在保」。同日先后无法仅凭业务日期判定，当前保守处理为不恢复（待业务拍板）。
- **P1-08 补打不再静默改派**：`POST /api/print/:id/reprint` 默认只把任务重新派发给创建时记录的原打印代理。原代理离线时任务保持 `pending` 并继续锁定原代理（代理重连后由 `redispatch` 自动补发），接口返回 `needs_reassign: true`；不再回退到「任意一台在线代理」。确需换目标必须请求体显式传 `agentId`：服务端校验该代理在线（离线返回 409 且任务状态不变），改派动作写入审计（`after_json.reassigned`）。
- **打印中心 UI**：队列「目标」列显示「打印机 · 代理名」，原代理离线时标注「原代理离线」并悬停显示代理 ID；`pending` 状态任务也提供「补打」按钮；触发补打且原代理离线时弹出「补打：原打印代理不在线」确认框，列出当前在线代理及其打印机，可选「保持原代理队列（默认）」或明确选择一台在线代理「改派并补打」。

#### 验证
- `cd server && npm test` → **258/258 通过**（新增 2 个用例：P1-04 三入口业务日期守卫与合法恢复、P1-08 补打锁定/明确改派/离线拒绝/在线恢复）。
- `cd client && npx tsc --noEmit` → 退出码 0；`npm run build` → 构建成功。
- 全部打印相关验证使用假代理 socket，在测试库中完成；**未向任何真实打印机提交任务**。

#### 待办 TODO
- P1-04 同日先后（同一天先停保、后补录）需要业务拍板「哪个算数」；当前保守处理为不恢复。
- 补录「停保」事件本身（`op_type=discard`）在同一天晚于恢复时仍会覆盖状态，属正常业务语义，未加限制。

---

## [1.25.2] - 2026-12-03
### 模板设计页彻底重做为「标签设计工作室」：模板库侧栏 + 毫米标尺舞台 + 属性面板 + 状态栏

#### 变更 Changed
- **页面骨架重做**：模板设计从「顶部一行表单 + 一排按钮 + 裸画布」改为三层工作台——顶部文档栏（模板名 / 类型 / 尺寸摘要 / 设计·真机预览 seg / 保存）、中间四栏主体、底部状态栏（操作提示 + 当前缩放百分比）。新增根容器 `.studio`（`ref` 实测可用高度，窗口缩放时重算），页面不再出现「画布被裁掉半截、状态栏在屏幕外」。
- **左侧模板库**：模板从下拉框改为缩略卡列表（真实渲染的缩略图 + 模板名 + 类型·尺寸），单击即载入；非预设模板卡片右上角有删除按钮（预设不可删），底部保留「新建空白模板」；带搜索框按名称过滤。
- **竖向工具条**：10 个文字按钮收成图标 + 中文小字的竖排工具（文本 / 静态 / 条码 / 二维码 / DM / 删除 / 网格 / 吸附），每个按钮都有白话 tooltip（做什么、有什么效果）；删除选中元素与两个画布开关用分隔线分组。
- **毫米标尺 + 点阵桌面**：画布区顶部与左侧新增按 mm 刻度的标尺（每 5mm 一根刻度，数字按缩放密度每 10mm 或 20mm 标注），画布坐在点阵「桌面」上、白色纸面带细网格（网格可开关），贴合真实标签纸的观感；缩放改为画布底部居中的浮动 pill（− / 百分比 / + / 滑杆 / 适应），不占工具栏位置。
- **属性面板重排**：右栏顺序改为「元素属性 → 画布设置 → 图层」。选中元素时头部显示「第 N 个元素」，码制、绑定字段、X/Y/宽/高与「删除元素」都在第一屏；未选中时给出「在画布上点选一个元素」的空态引导。预览模式下整个属性面板收起（预览态改属性看不到效果），把宽度让给校样。
- **真机预览 1:1**：校样不再是一张大白纸上堆几张小标签，而是按模板实际宽度（如 50mm ≈ 189px）收成一条居中的「纸卷」，iframe 1:1 渲染服务端返回的真实标签 HTML（真实条码），副标题注明「已保存模板 + 示例记录 + 真实条码 · 1:1 实际尺寸」。
- **保存行为**：主按钮文案随状态变化（新模板＝「保存模板」、预设＝「另存为新模板」、已保存＝「保存并预览」），保存成功后自动切到真机预览；未保存草稿点「真机预览」给出先保存的引导空态。
- **画布元素视觉**：选中态为 accent 描边 + 四角手柄；条码/二维码的元素说明从「盖在条纹上的灰条」改为悬停/选中时浮在元素上方的深色小 chip（Code128 · 条码内容 (=菌株号)），不再遮挡条码本身；尺寸 chip 显示实际 mm。
- **样式**：`theme.css` 新增「设计工作室」样式块（`.studio` / `.studio-top` / `.studio-lib` / `.studio-rail` / `.studio-stage` / `.studio-ruler` / `.studio-zoom` / `.studio-inspector` / `.studio-status` / `.studio-proof-*`），全部走设计令牌；纸面新增 `--label-paper / --label-ink / --label-grid / --label-grid-major / --label-dash` 令牌，亮暗主题下标签纸恒为白纸黑字（打印语义）。响应式：≥1241px 四栏（库列与属性列用 `clamp()` 随宽度伸缩），≤1240px 收成单列堆叠（库变横向滚动条、工具条横向、画布给 460px 高、属性面板落到下方），≤640px 顶栏换行、工具按钮 44px 触控尺寸、隐藏缩放滑杆。

#### 修复 Fixed
- **工作室高度溢出**：内联实测高度被 CSS `.studio{min-height:540px}` 覆盖，1280×800 下画布底部到 905px（视口外）。min-height 降到 360px，JS 下限同步 360px；1280×800 实测 bottom=776（视口 800）。
- **模板名重复「预设」**：DB 模板名本身已以「·预设」结尾，卡片又追加了一次类型后缀。去掉多余后缀与「预设」pill，改为「类型 · 宽×高」。
- **窄屏工具条溢出**：≤640px 时 52px 宽按钮被裁切，改为 44px 并收紧内边距、隐藏分隔线，390px 宽下 8 个工具全部可见。
- **1280 宽度下缩放胶囊换行、模板名截断**：绝对定位的缩放胶囊可用宽度只有舞台一半，flex 把「适应」压成竖排两字——给胶囊 `width:max-content` 并禁止换行；模板卡缩略图 46→42px、间距 9→8px，模板名改为最多两行截断，1280 下「寄主接种标签·预设」完整显示。
- **中等宽度顶栏换行错位**：1100px 左右操作区被挤到第二行且留大片空隙，换行规则下移到 ≤640px。

#### 验证
- `cd server && npm test` → **256/256 通过**（纯前端改动）。
- `cd client && npm run build` → 构建成功；`npx tsc --noEmit` → 零错误。
- 浏览器实测（生产库快照副本 + 临时后端 7801 + Vite 5174，无任何打印任务提交）：
  - **1440×900 亮色**：工作室 1096×566.7，top 309.3 / bottom 876（视口 900），状态栏 bottom 875 可见，缩放 pill 200%，无横向滚动。
  - **1440 选中条码**：accent 描边 + 深色说明 chip「Code128 · 条码内容 (=菌株号)」+ 尺寸 chip「34×8 mm」，属性面板首屏即见码制/绑定字段/X/Y/宽/高/删除。
  - **暗色主题**：界面全部走暗色令牌，标签纸仍为白纸黑字，网格与标尺可读。
  - **真机预览**：纸卷宽 50mm（≈189px）居中，渲染 3 张真实标签（真实 Code128/QR），属性面板收起，状态栏显示预览提示。
  - **1280×800**：四栏压缩后完整放下，bottom 776，无溢出。
  - **1100×900 / 390×844**：单列堆叠，高度自适应（1199.7 / 1195.9），横向库与工具条无溢出，底部导航完整。
- 版本号升至 **1.25.2**（`client/src/version.ts`、`client/package.json`、本文件）。

## [1.25.1] - 2026-12-03
### 修复打印队列过长、模板设计旧界面缓存、一键启动脚本 'B]' 报错

#### 修复 Fixed
- **打印队列折叠**：打印中心队列默认只显示最近 8 条；超过时标题右侧给「查看全部 N 条」/「只看最近 8 条」切换，展开后表格限高 48vh 内部滚动。历史任务再多也不把页面撑长。
- **模板设计「完全没改」**：核查确认 8443 实际下发的 `PrintHub-*.js` 与本地新构建**逐字节一致**且包含新界面代码，问题在于浏览器旧标签页从未刷新、一直跑旧 JS。服务端 `@fastify/static` 现对 `.html` 返回 `Cache-Control: no-cache, no-store, must-revalidate`，以后重新构建后刷新即拿到新 hash 资源；当前旧标签页需手动刷新一次（Ctrl+F5）。
- **一键启动脚本 `'B]' is not recognized…`**：根因是四个根目录 `.bat` 以 UTF-8 保存、开头执行 `chcp 65001`——cmd 切换码页后按错误字节偏移续读批处理，把 `[CCCAP-PLB]` 等行切成 `'B]'`、`'ient'`、`'pause"'` 之类碎片当命令执行。四个 bat 全部转存为 **ANSI/GBK（CP936）** 并删除 `chcp 65001`；`启动系统.bat` 的服务器启动行改用 `start /d` 指定工作目录，去掉嵌套双引号。
- 版本号升至 **1.25.1**（`client/src/version.ts`、`client/package.json`、本文件）。

#### 验证
- **修复前复现**（UTF-8 + `chcp 65001`，8544 端口副本）：输出含 `'ient' 不是内部或外部命令`、`'pause"' 不是…`、`'，自动打开浏览器…?timeout' 不是…` 等碎片报错；**修复后**（GBK 副本）输出仅 `[CCCAP-PLB] 启动服务器（https://localhost:8544）...`，无解析报错，8544 正常 LISTENING，`start /d … node src/index.js` 子进程正常启动。
- **浏览器**（生产库快照 + 临时后端 7801 + Vite 5174）：打印中心队列默认 **8 行** +「查看全部 30 条」；点击后 **30 行**、容器 `max-height≈48vh`、`overflow-y:auto`、按钮变「只看最近 8 条」；模板设计页 **7 个图标工具按钮** +「设计 / 真机预览」seg + 画布正常渲染；控制台无新增错误（仅登录前 2 条 401）。
- `cd server && npm test` → **256/256 通过**；`cd client && npm run build` → **✓ built in 7.07s**；`npx tsc --noEmit` → 零错误。
- **生产 8443 重启后**：`/api/health` 200（打印代理在线 1）、`/` 响应头 `cache-control: no-cache, no-store, must-revalidate`、入口 `index-Dt62xgEY.js`、`PrintHub-ChO_fogg.js` 与 `client/dist` 逐字节一致、版本号 1.25.1。

## [1.25.0] - 2026-12-03
### 标签打印三子页 UI 重构：打印中心「主区+侧栏」、打印设备「表格+行展开」、模板设计「图标工具条+预览切换」

#### 变更 Changed
- **打印中心**：改为「主区 + 粘性侧栏」。主区＝数据源 seg（菌株·培养物 / 菌株·寄主接种 / FTA 样品）+ 搜索 + 全选 + 记录列表 + 打印队列表格；侧栏＝模板 / 代理 / 打印机 / 份数紧凑字段 + 2×2 渠道格（系统驱动 / BarTender / ZPL / TSPL，格内一行短说明、完整说明在 tooltip）+ BarTender 模板条件块 + 离线提示 + 预览 + [预览][打印（N 条）]。数据源从右栏移到左栏（此前它控制左栏列表却放在右栏，职责错位）。原「打印是怎么工作的？」教程收进 details 折叠。
- **打印设备**：每台打印机收成表格一行（打印机 / 品牌 / 当前协议 / 状态 pills），点击行展开校准参数（协议 / 介质 / DPI / 浓度 / 偏移 / 旋转）与「保存设置 / 打印校准测试签」；顶部 6 行长安全说明改为一行摘要 +「了解详情」折叠，贝迪警告与只读提示保留。
- **模板设计**：元数据收成顶部一行紧凑表单（名称 / 类型 / 宽×高 / DPI / 输出 / 形状 / 保存）；10 个文字按钮改为图标工具条（文本 / 静态 / 条码 / 二维码 / DM / 删除 / 网格 / 缩放）；画布与真机预览用「设计 / 真机预览」seg 页签切换，保存成功后自动切到真机预览；画布硬编码颜色全部换成 `--label-*` 纸面令牌（白纸黑字不随主题）。
- **共享代理状态条 `PrintAgentStatus`**：挂在「标签打印」页头右侧（三个子页共用）；在线显示绿点 + 代理名 + 打印机数，离线显示「一键启动打印代理」（管理员）；启动成功后广播 `plb:agent-online` 事件，打印中心 / 打印设备监听后立即刷新清单。原 `PrintAgentLaunch` 组件（两页各嵌一份）删除，功能不丢。
- **样式**：`theme.css` 新增 `.pill.info` 与「打印工作台」样式块（`.print-layout` / `.print-side` / `.pick-list` / `.tile-grid` / `.dev-table` 行展开 / `.toolbar` / `.label-canvas` / `.design-layout`），全部用设计令牌并带 1400px / 1100px / 640px 响应式；打印中心与模板设计在中等窗口（≤1400px）收窄侧栏/库列，≤1100px 落为单列。

#### 验证
- `cd server && npm test` → **256/256 通过**（纯前端改动，服务端无回归）。
- `cd client && npx tsc --noEmit` → 零错误；`npm run build` → 构建成功。
- 浏览器实测（生产库快照副本 + 临时后端 7801 + Vite 5174，验证后全部删除）：
  - 打印中心：`全选` → 「打印（100 条）」；`预览` → 生成 100 张标签 HTML（158 KB）并提示「已生成预览（100 张）」，打印走既有接口未改动。
  - 模板设计：载入预设「培养物标签·预设」→ 真机预览渲染 4.8 KB 标签 HTML；新建并保存 → toast「已创建模板」并自动切到真机预览渲染成功。
  - 打印设备：3 台打印机各一行，点击行展开 7 个校准字段 + 保存/测试签按钮。
  - 桌面 1440×900、移动 375×812、亮/暗两种主题均截图检查，无溢出或错位；生产 8443 已确认在提供新构建（`index-BRm1eN9O.js`）。

---

## [1.24.0] - 2026-12-03
### 打印代理集成：随系统自动启动 + 系统内「一键启动」按钮

#### 新增 Added
- **打印代理启动服务 `services/print-agent-launcher.js`**：在服务器本机拉起 `print-agent`（Electron 托盘，`--start-minimized` 静默启动、常驻托盘），并把服务端地址与打印代理令牌经环境变量注入（无需手工编辑 `agent.json`）；不可启动时返回可操作的中文原因（非 Windows / 缺目录 / 未 `npm install`）。
- **接口**：`GET /api/print/agent/launch-info`（登录即可读：本机能否启动、令牌是否已配置、代理是否在线）；`POST /api/print/agent/launch`（仅管理员：已在线则直接返回，未配置令牌时首次自动生成随机令牌并落库，启动动作写审计 `LAUNCH_AGENT`）。
- **前端**：「打印 → 打印设备」页与「打印中心」无在线代理时显示「一键启动打印代理（本机）」按钮（管理员可见；启动后轮询到代理上线再提示成功，失败给排查指引）；工具栏/空状态文案改为区分「同一台电脑」与「打印机在另一台电脑」两种场景。
- **随系统启动**：`启动系统.bat` 增加 `PLB_AUTOSTART_AGENT=1`，服务端监听成功后自动拉起本机代理；首次运行且令牌为空时自动生成令牌。已有一个代理实例时由 Electron 单实例锁静默复用，`--start-minimized` 的二次启动不再弹出已有窗口。
- **测试**：`print-agent-launch.test.js` 8 例（不可启动原因、参数/环境变量注入、无令牌拒绝、令牌生成幂等、接口鉴权 401/403、不可启动时 400 且不生成令牌）。

#### 变更 Changed
- 「系统设置 → 打印代理令牌」说明补充：同机可直接一键启动（首次自动生成令牌）；仅当打印机接在另一台电脑时才需要手工填写 `agent.json` 令牌。

#### 验证
- `cd server && npm test` → **256/256 通过**（新增 8 例）。
- `cd client && npm run build && npx tsc --noEmit` → 构建成功、类型检查零错误。
- 真实进程冒烟（临时库、临时端口）：服务端自动启动代理 → 代理 WebSocket 上线、`/api/print/printers` 可见；管理员调用 `POST /api/print/agent/launch` 可重复拉起被结束的代理。

---

## [1.23.0] - 2026-12-02
### 打印引擎升级（P0-2）：ZPL 增强 + TSPL 矢量直发 + 校准参数接入渲染 + 晚疫病菌库工具栏统一
延续 P0-1 的硬性红线：**任何品牌、任何入口都不允许让碳带打印机进入卡死状态**。TSPL 直发与 ZPL 走同一套「品牌家族白名单 + 管理员显式确认 + 校准测试签」双端闸门；直发能力扩展不降低任何既有安全约束。

#### 新增 Added
- **纯矢量编码器 `services/label-raw.js`**：`renderZpl`（`^PW/^LL/^LH/^CI28/^PO/^PQ`，档案可选 `~SD/^MN`）与 `renderTspl`（TSPL2：`SIZE/GAP|BLINE/DIRECTION/DENSITY/CLS/TEXT/BARCODE/QRCODE/DMATRIX/PDF417/PRINT`），与数据库完全解耦，字节可精确 golden 测试。
- **整张旋转 90/180/270 的宽度无关方案**：90° = 布局旋转（字段方向 R + 锚点按旋转后包围盒换算 + 物理宽高互换），180° = 固件整张翻转（ZPL `^POI` / TSPL `DIRECTION 0`），270° = 两者组合；翻转时 offset 预镜像，物理位移仍为 +offset。ZPL 组合已用 Labelary 逐像素比对（diff 0，含 offset 用例）。
- **`transport=tspl` 全链路**：服务端渲染/入队/闸门与 ZPL 同构；代理注册 `transports` 同时上报 `zpl` 与 `tspl`（共用 `agent.json` 的 `zplPrinters` 白名单），发送前仍 fail-closed 复核。
- **校准档案 → 渲染参数**：dpi / sensor（gap/blackmark/continuous）/ darkness / offsetX / offsetY / rotation 全部进入 ZPL 与 TSPL 字节；校准测试签复用同一布局规则（`layoutFor`），新增 TSPL 测试签，文本行显示 `ROT: n`、`OFF: dx,dy dot` 作为配置的实物证明。
- **前端**：「打印设备」页协议下拉新增「TSPL 直发」（仅 TSC 系且有网络直发地址的机器可选）、测试签按钮同时覆盖 TSPL；打印中心新增 TSPL 方式卡片（代理未配置时禁用并给白话说明）。
- **测试**：`label-raw.test.js` 12 例（ZPL/TSPL 精确字节、旋转三档、offset 预镜像、码制、字符串清洗、元素兜底）；`print-devices.test.js` 新增 TSPL 端到端 1 例（未确认拒绝 → 确认 → 真字节下发 → 校准签 → 跨家族拒绝）；`printer-safety.test.js` 新增校准签旋转/偏移 2 例。

#### 变更 Changed
- **晚疫病菌库工具栏统一**：视图切换从页面内联样式改为设计系统分段控件 `.seg`（与 `.tabs` 同一套轨道/内嵌胶囊/选中阴影语言）；新增 `.input-sm/.select-sm` 紧凑控件；工具栏所有控件（视图切换、搜索、地区/状态下拉、预警筛选、扫码、导出、补引清单、导入、+ 新菌株）统一到 30px 高度档，移动端仍抬升到 42px 触控目标。此前同一行混用 30px 与 37px 两档、视图切换与页签是两套视觉。
- 校准测试签移除 `PROTOCOL OK` 文本行（由 `ROT: n` 行替代，信息量更大）。

#### 修复 Fixed
- `print.js` 的 `buildDispatchMsg` 引用了未定义变量 `templateId`（应为 `job.template_id`），异常被下发函数的 try/catch 吞掉，任务入队成功但**静默不下发**（`delivered=false`）；由新增直发测试暴露并修复。

#### 待实机核对（不阻塞）
- `^BQ` 的方位参数 Labelary 未实现，旋转下的 QR 位置以实物为准；`^BX` 参数（h=方点尺寸、s=200 即 ECC200）依 Zebra 文档；PDF417 用 `^B7`。
- TSPL `DIRECTION 0/1` 的 180° 语义、顺时针 90° 用 rot=270 与锚点公式按 TSPL2 手册实现，需在 TSC 实机用校准测试签对照。

#### 验证
- `cd server && npm test` → **248/248 通过**（新增 14 例）。
- `cd print-agent && npm test` → 3/3 通过。
- `cd client && npm run build && npx tsc --noEmit` → 构建成功、类型检查零错误。
- 临时库 + Vite 真实渲染实测晚疫病菌库工具栏：`.seg`/搜索/下拉/全部按钮同一行、高度实测 29–30px（修复前 30 与 36–37 混排）；截图见交付说明。

---

## [1.22.0] - 2026-12-02
### 打印安全地基：设备协议档案 + 双端 fail-closed 闸门 + 校准测试签（P0-1）
硬性红线：**任何品牌、任何入口都不允许让碳带打印机进入卡死状态**。原始指令（ZPL/TSPL）改为默认拒绝，只有「品牌匹配 + 管理员显式确认 + 打过实物校准签」的打印机才允许直发；系统驱动与 BarTender 通道完全不受影响，业务永远有安全出路。

#### 新增 Added
- **`print_printer` 设备档案表**（主键 `agent_id + printer_name`）：品牌/家族、协议、确认人/时间、`verified_at`、介质类型、DPI、浓度、偏移、旋转。
- **品牌识别 `detectPrinterBrand()`**：贝迪（Brady）自有指令优先识别并永久禁止直发；斑马/霍尼韦尔→ZPL；TSC/佳博/芯烨/博思得等→TSPL；办公与虚拟打印机→仅系统驱动；未识别品牌→仅系统驱动。
- **服务端双闸门**：入队前 `validateRawTransport()`（档案存在、已确认、协议一致、品牌允许、有网络地址），渲染后 `validateRawPayload()`（`^XA`/`^XZ` 配对且以 `^XZ` 结尾、TSPL 末行必须 `PRINT` 且含 `SIZE`、禁 NUL、≤2MB）。
- **代理端二次闸门（fail-closed）**：只认当前连接下发的协议档案（断线即清空）；发送前再次 `checkRawSendAllowed()` + `validateRawPayload()`；直发地址只取 `agent.json` 的 `zplPrinters`，不再回退环境变量。
- **「打印 → 打印设备」页**：按代理分组列出打印机，逐台确认协议与校准参数（每项带中文白话说明），支持「打印校准测试签」；测试签由代理回执 `completed` 后自动标记「已验证」。
- **校准测试签生成器**：安全 ASCII、显式 `^PW/^LL/^CI28/~SD/^MN`、可见边框与二维码；打印机名/介质名清洗 `^` `~` 控制符，防止字段注入破坏帧结构。
- **代理注册上报 `rawTargets`**；服务端将发现的打印机落档，并**先下发协议档案再补发积压任务**。
- 测试：`printer-safety.test.js`（6 例）、`print-devices.test.js`（3 例，含真 ZPL 下发、品牌篡改后再次拦截、测试签→verified）、`print-agent/test/safety.test.cjs`（3 例）。

#### 变更 Changed
- ZPL 直发必须明确选择打印机（不允许留空默认选机）；协议未确认、协议不一致、品牌不符、无网络地址均返回可执行的中文拒绝理由。
- 打印机品牌家族发生变化（换机/换驱动/手工改档）时自动降级为「未确认」，必须重新确认并重打测试签。
- 打印中心 ZPL 卡片补充「需先在打印设备确认协议」的说明与选机提示。

#### 待办 TODO（不在本版本）
- P0-2：ZPL 增强（`^PW/^CI28/^LH/~SD/^MN/^PQ` + 校准 offset 接入渲染）、TSPL 矢量编码器与 `transport=tspl`（同一闸门）、ZPL/TSPL golden tests。
- P1：C# sidecar（USB RAW）、ZPL `^GFA` 位图、打印机状态（缺纸/卡纸/开盖）。
- P2：GDI 物理 DPI 直打、A4 拼版、清空 Windows 后台队列。

#### 验证
- `cd server && npm test` → 234/234 通过（新增 9 例）。
- `cd print-agent && npm test` → 3/3 通过。
- `cd client && npm run build && npx tsc --noEmit` → 构建成功、类型检查零错误。
- 临时库真实进程冒烟：`/api/health` 200、`/api/print/devices` 返回空清单、未建档确认返回 404 中文理由、SPA 根路径 200。

---

## [1.21.2] - 2026-12-02
### 稳定性加固：冻存部分放入/巡检冻结名单/FTA 同孔唯一/附件异地镜像/TLS IP 续签/打印与 SQLite 韧性（patch `cccap-plb-v1.21.2-stability.patch`）
用户提供的 `cccap-plb-v1.21.2-stability.patch`（Antigravity 生成，纯代码补丁，21 文件 +937/−211）已应用入库；版本号与 CHANGELOG 按 patch 命名补记为 1.21.2。对应生产整改清单（`docs/plans/2026-12-02-production-remediation.md`）的 P1-02/03/04/05/06/07/08 与 P2-01/02 既有缺陷修复。

#### 冻存作业只按实际结果推进状态（P1-04）
- **满盒整单拒绝**：转管指定已满冻存盒 → `409`，不写任何记录、不推进日期、不误改状态。
- **允许部分放入**：空位不足时只为实际落槽的菌株写冻存管/传代事件/推进活化日期/恢复在保；未放入的菌株原样保留（不写事件、不动状态与日期），接口返回 `placed / unplaced / requested` 明细。
- **节点合法性守卫**：指定盒必须真实存在、`kind='box'`、属菌株域（FTA DNA 域盒仍拒绝）。
- **批量录入 UI**：部分放入后剩余菌株自动保留在选中列表并提示「换个空盒直接再提交」。

#### 巡检名单、日期与统计一致（P1-05）
- **建批冻结名单**：创建巡检批次时把应检菌株名单冻结进 `inspection_batch.scope_isolate_ids_json`，提交按冻结名单补「正常」，中途入管/挪管不再引起范围漂移（旧进行中批次回落动态查询兼容）。
- **批内异常日期对齐批次日期**：带 `batch_id` 上报的异常 `inspect_date` 取批次日期，不再取系统当天。
- **范围外异常单独计数**：`out_of_scope_abnormal` 新列；提交结果保证 `checked === abnormal + normal`，范围外异常完整留档另行显示（提交 toast 同步提示）。

#### FTA 同卡同孔唯一 + 样品↔菌株对称改绑（P1-06 / P1-07）
- **同卡同孔唯一守卫**：样品创建/编辑（`well_no` 变更）时同卡同孔冲突返回 `409`（提示占用样品号）；另校验孔号 1–96。
- **改绑双向清理**：样品改绑菌株时清掉旧菌株的反向指针、清掉目标菌株此前对其他样品的单向残留；菌株改绑样品同理（事务内先清后写）。
- **来源样品号反查**：菌株新建/编辑的 `source_sample_id` 支持直接填 `sample_no`（后端按内部 ID 或样品号解析）。

#### 完整备份：uploads 异地镜像 + 失败可见（P1-03）
- **附件异地镜像**：每次自动/手动备份校验后，异地目录除数据库快照外增量同步 `uploads/` 附件（不跟随符号链接；大小+修改时间相同则跳过；临时文件+rename 原子替换）。
- **备份状态落盘**：`last-backup-status.json` 记录最近一次备份的镜像结果；`GET /api/health` 新增 `mirror_configured / mirror_ok / mirror_error / mirror_checked_at`；`scripts/watchdog.mjs` 对异地镜像失败告警。
- **UI**：设置页备份面板新增「异地镜像正常/失败」状态 pill（含附件同步/跳过计数与错误原因）；手动备份 toast 显示镜像与附件同步结果。

#### 数据体检真实总数 + 新检查（P2-01）
- `/api/dbadmin/data-audit` 的 `count` 改为 SQL 真实总数、`items` 最多 50 条样例（修复超过 50 条时总数低报）。
- 新增「FTA 同卡同孔重复样品」检查；「样品↔菌株关联不一致」改为双向扫描（sample→isolate 与 isolate→sample 各 25 条样例）。
- 「在保/长势不良菌株无在存管」口径与生命周期状态集对齐（含 `长势不良`）。

#### 打印凭证与掉线可核对（P1-02 / P1-08 / P2-03 基础）
- **令牌不再进 URL**：打印代理改走 WebSocket 握手 `Authorization: Bearer` 头 + `X-Agent-Id` 头（旧版 query 参数仍兼容）；服务端请求日志统一 `token=***` 脱敏。
- **回执归属与终态保护**：`/api/print/update` 校验回执 `agentId` 与任务归属（不匹配 403）；已 completed/cancelled 的任务拒收重复/过期回执（409）。
- **WS 心跳**：服务端 30s ping/pong 清理休眠/断网残留的半开连接，防止任务发进黑洞。
- **待核对与人工收口**：`/api/print/jobs` 对派发超 2 分钟未回执的 queued 任务标 `stale_queued`，界面显示「待核对」；新增「补打」（`POST /api/print/:id/reprint`，重置 pending 并尝试重新派发）与「已出纸」（`POST /api/print/:id/confirm-completed`）操作，均写审计。
- 派发统一 `dispatchJobToAgent`，`dispatched_at` 落库；取消任务记录 `completed_at`。

#### SQLite / 进程 / TLS 韧性（P2-02）
- **tx() 嵌套 SAVEPOINT**：顶层 `BEGIN IMMEDIATE` 提前拿写锁（配合 busy_timeout 避免中途 SQLITE_BUSY），嵌套事务自动降级 SAVEPOINT，杜绝 "cannot start a transaction within a transaction"。
- **优雅退出兜底**：SIGINT/SIGTERM/SIGBREAK + 5 秒超时强制落盘退出；`uncaughtException` 安全落盘退出、`unhandledRejection` 记日志不崩。
- **TLS 证书随 IP 续签**：局域网 DHCP 换 IP 后（证书 SAN 不含当前 IP）自动重签，修复手机扫码严格校验失败。
- **备份间隔设置对齐实际行为**：设置页「备份间隔（小时）」改为只读说明「每日自动备份 1 次（开机若当日未备立即补备）」，消除设置与实际策略不符。

#### 测试
- 新增 `server/test/stability-v1-21-2.test.js`（6 例：tx 嵌套回滚、冻存部分放入/满盒 409、巡检冻结名单与范围外计数、FTA 同孔 409 与对称改绑、备份镜像与 TLS 续签、打印回执归属与补打/确认出纸）；`inspection-batch.test.js` 断言更新为范围外单独计数。全量 **225 例全绿**，`tsc --noEmit` 通过。

## [1.21.1] - 2026-12-02
### 新增 Added: 菌株全周期非破坏性生命周期 + 状态差/待补引统计导出 + 统一待办（commit c12a18e）
用户提供的 `cccap-plb-v1.21.1-lifecycle-resourcing.patch`（Antigravity 生成，纯代码补丁，16 文件 +801/−245）已由 `git am` 完整入库（`c12a18e`）；版本号与 CHANGELOG 按 patch 命名补记为 1.21.1。
#### 生命周期全周期留痕（任何状态都不删除记录）
- **菌株状态集扩展**：`在保 / 长势不良 / 失活 / 丢失 / 污染停保 / 污染淘汰 / 移出`（原 4 种）；后端校验与前端筛选同步。
- **停保不删数据**：`discard`（状态/停保留痕）只更新状态——「长势不良」保留在存冻存管且继续参与到期提醒；失活/丢失/污染停保仅将其在存管标「移出」释放物理孔位，菌株与冻存管历史记录完整保留。
- **重新引回自动复保**：曾失活/丢失/污染停保的菌株重新录入活化/转板/转管（或直接新增在存冻存管）自动恢复「在保」；长势不良菌株成功转冻存管即恢复。审计日志记录 `auto_restored_status`。
- **批量停保缺省状态**改为「污染停保」（原「污染淘汰」），可在批量录入中显式指定。
#### 状态差与待补引统计（按原保存单位汇总）
- `preservationRisk` 扩展：活跃菌株（在保/长势不良）参与备份风险评估 + `poor_health`（状态标记/未解决巡检异常/最近传代未成功，附中文原因）与 `needs_resourcing`（失活/丢失/污染停保/污染淘汰）；新增 `by_source_org` 按来源院所聚合计数与菌株号清单。
- 新接口 `GET /api/export/resourcing`（admin/editor，operator 403）：导出「补引与状态预警清单」Excel（按来源院所排序）。
- UI：工作台「保藏风险与菌株状态」卡（待补引/状态差 pills + 来源院所统计 + 一键导出）；管理端「待办」页新增「保藏追踪 · 补引统计」区块（按院所汇总 + 两张明细表）；病菌库台账新增「仅看预警/待补引」筛选（`?attention=1`，命中状态不良/停保/未解决异常/传代未成功）、状态徽章（长势不良 warn、停保 danger + 白话 title）与行底纹。
#### 统一待办单一事实来源
- 新增 `server/src/services/todos.js`（`collectTodos` / `buildTubeLocationLookup` / `ACTIVE_ISOLATE_SQL`）：`GET /api/todos` 与 `GET /api/operator/todo` 共用同一套异常与传代窗口算法（管理端额外返回 `poor_health / needs_resourcing / by_source_org`）；异常与窗口均附库位路径；已停保菌株不再刷日常传代待办。
- `plate.check` 窗口办结条件放宽：后续 plate 巡检或转管事件任一即办结；`activate.to_tube` 认转管事件或新增冻存管。
- UI：待办异常/窗口行显示「库位：…」；操作员视角仅两块（异常/窗口），管理视角多出补引统计区。
#### 其他打磨
- 操作记录/批量录入/菌株库 Hub 文案与标签适配新状态语义（discard →「状态/停保留痕」）。
- 测试：新增 `server/test/lifecycle-resourcing.test.js`（全周期留痕/统计导出/双端待办口径一致 综合用例），全量 **219 例全绿**；`npm run verify` 硬门禁全通过（静态安全扫描 + 测试 + tsc + build）。
- 浏览器端到端冒烟（临时库）：管理端待办补引统计、台账「仅看预警/待补引」筛选、工作台风险卡、`/api/export/resourcing` 下载均验证通过。

## [1.21.0] - 2026-12-02
### 变更 Changed: 融合 all-in-one patch（安全 P0 + 领域/UI Batch 2 + 无人值守运维 Batch 3）
将用户提供的 `cccap-plb-all-in-one.patch`（基于 v1.20.12 的 3 个提交）以 `git am -3` 融合进 v1.20.14 代码库；三个提交原样入库（`b11672d` / `10701ec` / `28e5b9e`），4 个与 v1.20.13/14 重叠的文件按「保住已有能力 + 采纳 patch 改动」原则手工融合。
#### 安全 P0（b11672d）
- **文件库与上传防 RCE/穿越**：禁配服务端/数据库目录为库根；`resolveEntryPath` 补 `realpathSync` 防符号链接逃逸；`/open` 限本机回环、禁可执行后缀并改用 PowerShell `Invoke-Item -LiteralPath`（移除 `cmd /c start`）；`/api/files` 与 `/api/uploads` 统一流式按 `upload.max_mb` 限流并禁危险后缀；修复 scan 子目录重复拼接、scan/confirm 同批重复崩溃；check-missing 收紧为 canEdit。
- **标签 XSS/ZPL 注入防护**：label-render 数值范围严校验、`Object.hasOwn` 阻断原型访问并净化 ZPL 指令；预览 iframe 全部加 `sandbox=""`；预设模板不可 PUT 篡改；`print.agent_token` 默认 fail-closed，copies 持久化供离线补发，ids≤500；print-agent 禁 nodeIntegration、启用 contextIsolation/sandbox、preload IPC 取代 executeJavaScript/innerHTML、日志脱敏、串行打印队列。
- **认证/RBAC 旁路封堵**：user 新增 `token_version`——改密/降权/停用旧 JWT 立即 401、每次请求读库内实时角色；新增自助改密 `POST /api/auth/change-password`（顶栏「改密码」弹窗）；彻底封死 operator 全部 FTA 旁路与越权接口（/api/fta/*、export/samples、labels/preview、stats、locations、storage fta_dna 域、print jobs）；巡检批次 IDOR 与 resolve 覆盖修复；AI 令牌状态机漏洞修复；prefs 键名与 32KB 上限；全路由 `clampLimit/clampOffset` 防 SQLite `LIMIT -1`。
- **数据库恢复防丢数**：stageRestore 校验 `PRAGMA integrity_check` 与核心业务表；applyPendingRestore 留底前先 `wal_checkpoint(TRUNCATE)`；dbadmin/export 流式下载；服务端 SIGINT/SIGTERM 优雅退出。
- **机器门禁**：新增 `npm run verify`（`scripts/verify-gates.mjs`：静态安全扫描 + 全量测试 + 类型检查 + 构建）与全量 buildApp() 对抗测试 `security-hardening.test.js`（5 大组）。
#### 领域/UI Batch 2（10701ec）
- **科学数据解析**：基因型分隔符、月份精确匹配、`chk`→对照、经纬度校验、业务日期标准化（新增 `server/src/lib/date-normalize.js`）；采样表 ISO-3→ISO-2 映射（IRQ→IQ 等）与 GPS 越界拦截；SSR 导入 `fill_blank` 不覆盖 Failed/存疑/对照；编号分配跳过手动占用号、收样卡号范围按数值匹配。
- **菌株生命周期**：`discard` 淘汰释放孔位、防日期回退、单孔冲突 409；提醒服务 4 项修复；新增 `GET /api/operator/todo`——操作员工作台「今日待办」卡片（逾期/临期冻存管、未解决异常、待查转板、待转冻存管，含分类 tab 与直达作业链接），与 v1.20.14 的 `/api/todos` 独立待办页互补（首页摘要 + 详情页）。
- **导出与审计**：导出防公式注入、SSR 矩阵 CSV、保藏单点风险评估、数据质量巡检、多表审计过滤。
- **UI**：Isolates 状态筛选（`ISO_STATUSES`）+ 传代类型补 `discard/medium` 中文标签；Dashboard/FileHub/Primers/PrintCenter/Thresholds/AiAccess 等页面修复；`api.ts` 增加 `setToken`（改密后换新令牌）。
#### 无人值守运维 Batch 3（28e5b9e）
- 验证备份 + 异地镜像双写（backup.js）、深度健康探针（health.js）、398 天 SAN TLS 证书（tls.js）、`scripts/watchdog.mjs` 守护、cli/mcp-server 增强、`docs/unattended-ops.md` 运维手册。
### 融合适配（手工处理 4 个冲突文件 + Windows 测试适配）
- `server/src/routes/isolates.js`：保留 v1.20.14「状态只认冻存管检查」的 `category='tube'` 子查询，叠加 patch 的分页钳制 `lim/off`。
- `client/src/App.tsx`：图标导入两侧合并（`ListTodo` + `KeyRound`）；保留 v1.20.14 的 `#/operator/todos` 路由与 `#/isolate/3d` 管理员分流，同时采纳改密码弹窗。
- `client/src/pages/operator/OperatorHome.tsx`：保留 v1.20.13 主卡布局（批量录入主卡 + 快捷 chips + 待办/巡检/存储三卡），叠加 patch 的「今日待办」SectionCard（`/api/operator/todo`）。
- `client/src/pages/isolate/Isolates.tsx`：`SC_KIND_LABEL` 合并（保留 v1.20.14 白话标签「转板（转接培养基）」+ patch 的 `discard/medium` 两类）+ 保留 `ISO_STATUSES`。
- `server/test/security-hardening.test.js`（Windows 适配）：清理临时目录前先 `closeDb()` 关库句柄（否则 `rmSync` EPERM）；未开开发者模式的 Windows 无 symlink 权限时跳过符号链接逃逸子项（`t.diagnostic` 提示），其余断言照跑。
### 测试
- 全量 **218 例全绿**（v1.20.14 基线 204 + patch 新增 14 例）；`npm run build` + `tsc --noEmit` 通过。

## [1.20.14] - 2026-11-26
### 变更 Changed: 状态口径分层 + 统一待办双端 + 3D 视图角色分流 + 平板底部导航
- **① 菌株状态只认「冻存管检查」**（需求原话「只有冻存管的巡检结果更新到菌株库的状态中去」）：台账列表 `last_insp_*` 三列与详情 `lastInspection` 的子查询加 `AND category='tube'`，3D 视图红点（`boxStats.abnormal`）同口径——活化/转板巡检只在传代历史留痕，不再染红菌株状态；其异常改由「待办」亮红知情。
- **② 传代历史显著标记活动类型**（需求原话「显著标记一下具体活动，是转板、活化还是转接培养基」）：`SC_KIND_LABEL` 补 `activate: '活化'`（此前活化事件显示 '—'——正是「看不清」的根源之一）；pill 加粗（转冻存管 warn 色、活化 ok 色）；事件行随行显示介质/培养基中文（水/液氮/DMSO/PDA…）。
- **③ 「到期传代」tab 改名「冻存到期」**（需求原话「到期传代仅是针对转冻存管保存的这个最大的活动」）：本 tab 的算法本来就只按冻存管介质周期计算（水 12/液氮 60/DMSO 60 月），是名字引起误会——改名 + 副标题白话说明「转板、活化的作业窗口不在这里，见『待办』tab」。
- **④ 统一「待办」（管理员 tab + 操作员菜单项，单一事实来源）**（用户批复：操作员异常覆盖全类别单列 tab；管理员侧也要标红知情、不放菌株详情页）：新接口 `GET /api/todos` 返回两块——`anomalies` 未解决巡检异常（**全类别** tube/plate/activate，issue 联字典中文）；`windows` 传代作业窗口（阈值规则驱动：`plate.check` 转板后超 30 天未检查、`activate.to_tube` 活化后超 14 天未转管，**办结判定**=之后有对应 plate 巡检 / tube 事件；**90 天缓冲**用户确认，防补录旧数据刷屏）。管理员在「病菌库 → 待办」新 tab、操作员在工作台+底部导航新增「待办」菜单项（消息中心与工作台之间）共用此页：异常红、窗口黄，操作员行尾带「去巡检处理 → / 去转管 →」直达链接。
- **⑤ 3D 存储视图角色分流**（需求原话「管理员权限下打开3d存储位置后，点击返回菌株库，竟然可以来到管理员权限的界面」）：根因是 3D 视图唯一挂在操作员路由，管理员进入后返回链接把他带回管理壳外。现同一组件两个挂载：管理员从病菌库「储存位置」点「3D 存储视图」→ `#/isolate/3d`（管理壳内渲染，返回「储存位置」tab，抽屉恢复「去病菌库台账 →」入口——v1.20.13 误删的管理员入口在管理侧恢复）；操作员仍走 `#/operator/storage`（返回病菌库储存位置）。
- **⑥ 平板底部导航**（需求原话「手机、平板等移动设备下，把菜单栏固定最下方，别翻很久」）：底部 fixed 导航断点从 ≤640px（手机）扩到 **≤900px**——手机+平板统一底栏，桌面（>900）维持左侧栏；Toast 提示同步上移避开底栏；≤640 块去重只留手机专属紧凑化。依赖 v1.20.13 的 `animation-fill-mode: backwards` 修复（transform 残留会劫持 fixed 包含块）。
### 测试
- 新增 `server/test/v1-20-14.test.js`（2 例）：状态口径（plate 类巡检异常后 `last_insp_status` 为空、tube 类后为 `open`）；`/api/todos`（无 token 401、anomalies 全类别 + issue 中文联查、windows 三态——活化 20 天进待办→后续转管办结消失、活化 100 天被 90 天缓冲排除、转板 40 天进待办→后续 plate 检查办结消失）。全量 **204 例全绿**；`npm run build` + `tsc --noEmit` 通过。浏览器端到端（临时库探针 7801）：管理员四 tab、待办页两块内容与直达链接、操作员单 tab+待办菜单、3D 双入口分流、平板 768 底栏。探针库与脚本已清理。

## [1.20.13] - 2026-11-26
### 修复 Fixed: 平板实测七条反馈——3D 视图返回、扫码回显、巡检流程重排、移动端底栏被动画劫持等
- **① 3D 存储视图一键返回病菌库**（需求原话「选择3d视图的话，无法返回病菌库中的其他tab，只能通过点击侧边栏强制返回」）：`StorageOverview` 页头加「← 返回病菌库」链接，直达 `#/isolate?tab=locations`（病菌库「储存位置」tab）；同时页面任何层级（设备/层/盒/盒内）都可点「返回上一级」逐级退出。为此 operator 路由白名单精确放行 `#/isolate?tab=locations` 深链（病菌库储存位置 tab 的「3D 存储视图」按钮本来就跳 `#/operator/storage`，任何角色都用这一页）；`#/isolate` 默认台账对 operator 仍拦截。
- **② 扫码结果回显**（需求原话「读取到的内容放到在下方，让操作员知道这个编号有没有扫」）：`ScanDialog` 新增可选 `log` 属性——摄像头区域下方显示「本次扫码记录（新的在上，共 N 条）」面板，逐条显示 ✓/✗ + 编号 + 说明（命中回显菌株号、重复扫码标「已在列表」、未找到、模糊匹配提示）。`BatchRecord` 与巡检扫码模式都接入，连续扫码一目了然，最多保留 30 条。
- **③ 巡检页面按操作顺序重排**（需求原话「巡检收尾放到待办上边，这才符合逻辑」）：区块顺序改为 批次横幅 → 登记异常（上报）→ **巡检收尾（放回冻存盒并结束巡检）** → 待办 → 历史。批次横幅去掉「放弃巡检/完成巡检」按钮，只留指引文字；「完成巡检」「放弃巡检」统一收进收尾卡底部，附白话说明「异常上报完、盒子放回后，点完成巡检收尾——范围内未上报异常的菌株会自动记为正常」。
- **④ 巡检上报拆分双模式，扫码不再弹输入法**（需求原话「扫码添加总是在平板和手机跳输入法」）：巡检页扫码按钮改名「扫码模式」，弹窗复用 `noInput`（纯摄像头 + 全局扫码枪监听，无输入框不弹输入法），支持连续扫码 + 扫码记录回显；手动输入模式独立保留（「菌株号/条码，回车加入本批」，扫码枪同样可用）。两种模式共用同一张本批列表，都可完成 登记异常全流程（类别/问题/备注）→ 修改 → 删除 → 统一提交；提交后回巡检界面确认，再走收尾。
- **⑤ 检查类别自动锁定**（需求原话「上报这里的检查类别要和开始巡检时设置的一致，应该自动匹配，不应由操作员再选」）：开始批次后，上报卡的检查类别由选择框改为锁定 pill + 说明「自动跟随本次巡检批次，无需选择」；未开始批次时才可选（历史查看场景不受影响）。
- **⑥ 操作员工作台去赘余**（需求原话「批量录入已包括活化、转板、转冻存管，这是赘余」）：工作台重排为「批量录入」一张全宽主卡（内嵌 活化/转板/转冻存管 三个快捷类型直达 chips + 「进入录入」按钮），加巡检、存储查看共 3 卡；原来平铺的 6 张操作卡删除——功能全部保留，只是入口收敛。
- **⑦ 消息中心与移动端导航**（需求原话「消息中心很长要滑很久才能找到控制栏；点消息竟可访问管理员界面」）：
  - **不跳转**：operator 点消息只标已读、不跳转（消息可能指向管理员界面如病菌库台账）；管理员行为不变。按钮加白话提示。
  - **顶部返回**：消息中心页头为 operator 加「← 返回工作台」，长列表顶部即可返回。
  - **路由白名单**：operator 允许 `#/operator*`、`#/messages`、`#/isolate?tab=locations`，其余 hash（手输 URL、遗留会话）一律归位工作台——后端 403 之外的第三道防线。
  - **根因修复·手机底栏消失**：手机端 `position:fixed` 底部导航在长页面要滑到最底才可见。实测定位到真根因——`.shell.fade-up` 动画的 `animation-fill-mode: both` 在动画结束后残留 computed transform（恒等矩阵 ≠ none），CSS 规范里「有 transform 的祖先」成为 fixed 子元素的**包含块**，底栏被劫持到页面容器底部。修复：`.fade-up`/`.reveal` 的 fill-mode 改 `backwards`（to 帧为静态默认值时视觉零差异，动画后 transform 归 none）；作用于 fixed 元素自身的动画不受影响。手机 375×812 实测修复前 `railBottom: 930.8 > viewportH: 812`（bug 现场），修复后 `railBottom: 812` 贴合视口 ✓。
- **变更**：存储 3D 视图的孔位详情抽屉移除「打开菌株 →」按钮——operator 路由白名单后病菌库台账不再可达，按钮点了会被弹回工作台；抽屉内概要（菌株号/地区/介质/状态/最近活化/到期）足够操作员判断。
### 测试
- 全量 **202 例全绿**；`npm run build` + `tsc --noEmit` 通过。浏览器端到端（临时库探针）：白名单守卫（手输 `#/isolate` 弹回工作台、深链 `#/isolate?tab=locations` 放行且「储存位置」tab 激活）、扫码模式 0 输入框 + 模拟扫码枪连续扫码 + 删除 chip、检查类别锁定 pill、区块顺序、消息点击 40→39 已读不跳转、手机 375×812 底栏修复前后实测（含截图自检 3 张）；完整巡检闭环（开始批次 → 扫码/手输 → 提交异常 → 放回盒 → 完成巡检）。探针库与脚本已清理。

## [1.20.12] - 2026-11-26
### 变更 Changed: 用户七条反馈——存储视图返回/改名/删除、批量录入体验、operator 去 FTA、管理员工作台自定义
- **① 3D 存储视图「返回上一级」**（`StorageOverview.tsx`）：任何非顶层层级（层/盒/盒内网格）在面包屑行首显示醒目「返回上一级」按钮（ArrowLeft + 强边框），逐级返回：盒内 → 盒列表 →（层 →）设备列表；顶层级不显示。浏览器验证三级返回链全通（盒内 4 孔位 → 盒列表 → 设备列表）。
- **② 「冻存管与位置」改名「储存位置」**：`IsolateHub` 页签、`Locations` 页标题与空态引导同步更新；FTA DNA 域页标题不变（「DNA 存放位置」）。
- **③ 位置删除仅管理员**（需求原话「可以新建设备、新建冻存盒，但是不能删除」）：`DELETE /api/locations/:id` 守卫 `canEdit` 收紧为 `adminOnly`；前端仅 admin 显示红色「删除」按钮 + 确认弹窗（白话说明删除规则）。后端语义：删「盒」时孔位随盒一起删（孔位是盒的从属物）；设备/层下还有子节点要求先删里面的；**有冻存管（或 DNA 盒里有样品）的位置一律拒删**——管挂在孔位上，守卫查询连子孔位一起覆盖（`id OR parent_id`），否则删盒会留悬挂的管（浏览器验证发现并修复的真 bug）。另：生产库历史遗留的 box01–box07 空占位节点已按用户明确指示删除（确认为空盒后手动清理）。
- **④ 「批量补录」改名「批量录入」+ 扫码弹窗去掉输入框 + 连续扫码**（需求原话「平板点扫码按钮后总是先弹输入法」）：`BatchRecord` 页标题/按钮/空态全部改名；`ScanDialog` 新增 `noInput` 属性——弹窗只保留摄像头画面 + 白话提示（「对准条码即可自动录入，可连续扫；扫码枪直接打码也行」），不再渲染 autoFocus 输入框（平板上会立刻弹输入法盖住扫码画面）；`useUsbScan(onCode, true)` 弹窗开着也监听全局键盘——扫码枪连打 + 回车即录入，连续扫码靠 `onCode` 内 ref 累加去重（同一渲染帧多次命中也不丢）。默认 `noInput=false`，其它使用方（FTA 等）行为不变。
- **⑤ 转冻存管：先扫码加菌株、后选盒**（需求原话「不应该是先选冻存盒」）：盒选择从顶部表单移到已选列表之后（DOM 顺序验证），说明文案「先在上面扫码或搜索把菌株加进列表，再在这里选盒子；提交后按盒内空格顺序自动放管，孔位不足时只放能放下的」；下拉新增「不放管，仅记录」。
- **⑥ 「介质」→「培养基」+ 预设字典**（需求原话「后面接的不是介质，应该是培养基」）：转板/转接培养基的字段改label「培养基」，选项来自新字典 `culture_medium`（种子：PDA、黑麦A（RYA）、V8 汁琼脂、燕麦片琼脂、胡萝卜琼脂、其他——`seedExtras` 用 `INSERT OR IGNORE`，存量库升级自动补齐），管理员在「系统 → 字典管理」可编辑；转冻存管仍用「介质（可选）」（水/液氮/DMSO，影响到期计算），说明文案区分两者。
- **⑦ operator 全面隔离 FTA 卡 + 工作台大改**（需求原话「先把FTA卡这个给他们去掉权限吧」）：后端 `fta.js` 插件级 `preHandler` hook 自解 token，operator 访问**任何** `/api/fta/*`（含只读列表）一律 403「FTA 卡管理不向操作员开放」；前端 `App.tsx` 归位 effect 对 operator 把 `#/fta*`、`#/dashboard` 重定向到 `#/operator`（渲染层再加兜底）；`OperatorHome` 重写：去 FTA 卡片与折叠展开，平铺 6 张操作卡（批量录入/活化/转板/转冻存管/巡检/存储查看）。两个旧测试按新口径更新断言（/api/fta/imports 对 operator 200 → 403）。
- **⑧ 管理员工作台自定义**（需求原话「甚至可以说完全没有自定义功能」）：新增 `user_pref` 表（`(user_id, key)` 主键，value JSON）+ `GET/PUT /api/prefs/:key`（登录用户仅读写本人）；`Dashboard` 5 个模块（数据统计/到期提醒/快捷入口/最新消息/最近操作记录）支持**逐模块显示开关 + 上下排序**，弹层操作、改动立即经 `/api/prefs/dashboard` 保存，只影响本人；「最近操作记录」为新模块（`/api/work-records?limit=6`，op_type 字典中文 + 「全部记录 →」）。页面卸载/重载后偏好恢复。兼容未知模块 id（新版本加模块时自动补齐显示）。
### 测试
- 新增 `server/test/v1-20-12.test.js`（3 例）：位置删除（editor 403、admin 删空盒孔位随删、重复删 404、有子节点拒删、有管的盒拒删且盒未被删）；FTA 对 operator 全面 403（admin 200、无 token 401）；prefs 隔离（空 null、未登录 401、写读一致、他人读不到）。全量 **202 例全绿**；`npm run build` + `tsc --noEmit` 通过。浏览器端到端：8443 生产冒烟 + 临时库探针逐条验证七项（含截图自检），探针库与脚本已清理。

## [1.20.11] - 2026-11-25
### 新增 Added: 操作员「巡检后放回冻存盒」最小接口
- **需求（用户原话）**：操作员巡检时把冻存盒从设备取出、逐管检查后放回设备——但盒子位置只有 admin/editor 能改（v1.20.10 层级收紧后更严），操作员放回盒子只能找管理员。经用户确认（2026-11-25），为这一步开**唯一窄特例**。
- **权限特例（守卫 `canPutBackBox`，`server/src/middleware/permissions.js` 三档之外第四守卫）**：operator 仅可 `PATCH /api/locations/:id` 且 body **恰好只有一个非空 `parent_id`**、目标节点必须是**菌域（isolate）冻存盒**——即「放回设备/层·侧」；改名/编码/容量/新建/删除/层级生成/移动设备或层或孔位/FTA DNA 域盒子一律仍 403（规则 10 不变，特例仅此一条）。admin/editor 全量放行、行为与既有完全一致；层级合法性（盒只进设备/层、跨域拒绝、不能移到自身或下级、不能移成根级）不重复实现，仍由 locations 路由处理器统一把关，操作员与 admin 走同一条校验链。
- **审计**：operator 实际放回（parent 变化）时写 `audit_log`（storage_node / put_back_box，before/after 名称与 parent_id + 操作人 + IP），原位放回不写；admin/editor 移动沿用既有行为不写审计。
- **前端两处入口**：① 操作员巡检页新增「巡检后放回冻存盒」卡——选盒（按设备分组下拉，标注系统记录的当前位置）→ 选放回目标（设备/层·侧）→「放回」，成功/失败 toast，成功后刷新选项；② 存储位置页（晚疫病菌库→冻存管与位置）角色感知：operator 只显示「放回设备…」（巡检语境文案），新建/设置层数/容量/移动到 等会 403 的管理按钮全部隐藏；FTA DNA 域位置页对 operator 纯只读。admin/editor 界面不变。
- **测试**：新增 `server/test/location-putback.test.js`——放回成功（挂层/挂设备/原位放回）+ 位置复核、审计恰好 1 条、改名/夹带字段/改容量/空·根级 parent/新建/删除/层级生成/移层·设备·孔位/FTA 域盒/viewer 一律 403、跨域目标仍 400（处理器把关）、admin 夹带改名+移动不变且不写放回审计。

## [1.20.10] - 2026-11-25
### 新增 Added: 巡检状态上台账——列表/卡片/详情以最新一次巡检为准
- **需求**：每次巡检后的状态要更新到菌株详情页和台账列表——最新一次巡检正常就显示「正常」，除正常外的其他状态一律显示「异常」并用醒目色；卡片形式展示时异常菌株用卡片背景醒目色。
- **口径（用户原话「除正常外的其他状态都显示异常」）**：`normal`（含批次自动补记）=绿「正常」；`open`/`resolved` 的异常一律红「异常」（已解决的异常也按异常展示）；从没巡检过=灰「未巡检」。排序按业务日期 `inspect_date DESC, created_at DESC, rowid DESC`——补录历史巡检不会冒充「最新」。
- **列表接口** `GET /api/isolates` 每行带 `last_insp_status / last_insp_issue / last_insp_date`（相关子查询）；**详情接口**带 `lastInspection` 对象（open 优先排序的 inspections[0] 不一定是时间上最新的，单独取）。
- **台账列表**：新增「巡检」列（绿正常/红异常/灰未巡检 pill，悬停显示问题名与日期）；**卡片视图**：异常菌株淡红底 + 红左边框（`color-mix` 8% danger）+ 卡内「巡检」行（不只靠颜色区分）；**详情综述卡**：新增「最近巡检」格（异常时附问题中文 + 日期）；详情巡检记录列表的已解决异常行也改为红色醒目（原先只标未解决）。
### 变更 Changed: 存储层级收紧 + FTA DNA 拆分（需求 2、3）
- **层级规则落地（设备 → 层/侧（可选）→ 冻存盒 → 孔位，由外到内）**：`POST /api/locations` 校验——根级只许建设备；层/侧只能挂设备；冻存盒必须挂设备或层/侧（不再允许与设备平级躺在根级）；孔位只能挂盒。`PATCH` 移动同规则——设备不可移（不许有上级）；盒只进设备或层/侧；孔位随盒整体移动不能单独挪；只有设备可移成根级。前后端双重校验，错误提示白话（「冻存盒必须挂在设备（或设备下的层/侧）里，不能与设备平级」等）。
- **存量迁移**：生产库 51 个根级 HAAS 盒全部迁挂「摇床1」（用户明确指示；迁后根级盒 0、摇床1 下 55、摇床2 下 3 未动）。层/侧保留为可选，不强制分层。
- **FTA DNA 拆分（需求 2）**：「晚疫病菌库 → 冻存管与位置」固定只显示**菌域**（去掉 菌域/FTA DNA 域/全部 三页签）；FTA 卡管理新增独立路由 `#/fta/locations`「DNA 存放位置」（固定 fta_dna 域），入口在 FTA 卡管理 → DNA 盒页签「位置树管理」按钮；DNA 盒页与样品「DNA 保存位置」的空态/提示文案同步改指新入口；操作员 3D 存储视图传 `?domain=isolate` 只显示菌域。跨域混排成为历史，子节点强制继承上级域、跨域移动拒绝（v1.20.7 已铺底）。
- **位置页新建按钮按上下文收紧**：根级=「新建设备」；设备下=「新建冻存盒/层·侧」（类型二选一，去存储域选择）；层/侧下=「新建冻存盒」；盒下无新建按钮（孔位由「容量/孔位」按行列自动生成）。
### 测试
- 新增 `server/test/location-hierarchy.test.js`（层级规则七断言）、`server/test/isolate-last-inspection.test.js`（最新巡检口径：open/resolved 都算异常、补记正常覆盖旧异常、未巡检为空、issue 字典中文联查；198 例全绿）。

## [1.20.9] - 2026-11-24
### 新增 Added: 巡检批次——「没上报的就是正常的」自动补记
- **需求**：操作员实际每支菌都检查、但只上报异常；原流程只有异常菌株留痕，正常菌株查过没查过无从考证。现改为「先建巡检批次圈定范围 → 批内只上报异常 → 提交时范围内未上报的菌株自动补一条『正常』记录（issue 为空、status='normal'）」，每次巡检都有完整台账。
- **数据模型**：新表 `inspection_batch`（操作人 / 巡检日期 / scope_type / scope_path / 检查类别 / status / 提交时间 / checked·abnormal·normal 三个计数）；`inspection` 加 `batch_id` 列与索引（存量库幂等补列）。
- **范围两种（用户确认：都保留，默认全库）**：`all` = 全库有「在存」冻存管的菌株；`location` = 选定存储位置（设备/层/盒任一档）**递归子树**下的在存管所属菌株（SQL 递归 CTE）。没有在存管的菌株不入范围。
- **API**：`POST/GET /api/inspection-batches`、`GET /:id`（带已报异常数）、`POST /:id/submit`（事务内逐条补正常 + 写汇总计数，重复提交 400）、`POST /:id/cancel`（放弃不补正常，安全阀）。`POST /api/inspections` 与 `/api/inspections/batch` 接受可选 `batch_id`：批次须存在且 open，已提交/放弃的批次拒绝再上报（batchGuard）；不带 batch_id 的老用法（游离异常上报）完全照旧。
- **操作员巡检页**：顶部新增「巡检批次」卡——无批次时选范围（默认全库在存 / 按存储位置三级级联）、检查类别（默认冻存管检查）、巡检日期（默认今天）→「开始巡检」；有批次时显示横幅（范围/类别/日期/已报异常条数）+「完成巡检（提交）」（成功 toast 汇总）+「放弃巡检」（确认弹窗）。批内上报自动挂 batch_id，页面底部新增「最近巡检批次」历史表（日期/范围/状态/汇总/操作人）。不建批次仍可游离上报，老习惯不破坏。
- **菌株详情页**：巡检记录中自动补记的正常行显示绿色「正常」pill（异常行红色逻辑不变）；空态文案更新为「异常与自动补记的『正常』都会显示在这里」。详情接口 inspections 联查带出 `batch_id`。
### 测试
- 新增 `server/test/inspection-batch.test.js`：全库范围+提交补正常+重复提交拒绝；位置递归子树圈定+放弃不补+operator 可用/viewer 403（196 例全绿）。踩坑注：`POST /api/isolates` 只回 `{id}`；无 body 的 POST 测试头不能带 `content-type: application/json`（Fastify 空体 400）。

## [1.20.8] - 2026-11-24
### 新增 Added: 菌株「来源院所」字段（批量编辑 / 筛选搜索 / 全链路贯通）
- **需求**：用户要知道每个菌株是从哪家科研院所要来的，且能批量填写、能按来源搜索。
- `isolate` 表新增 `source_org TEXT`（来源院所 = 获取该菌株的单位，如「中国农业科学院」）；存量库启动时幂等补列（`ALTER TABLE … ADD COLUMN`，已存在则跳过），新库建表直接含此列。
- **贯通面**：新建/编辑表单、列表「来源院所」列、卡片视图行、详情综述卡指标格、Excel 导出列（`来源院所`）、Excel 导入模板与导入映射、导出筛选——搜索框现在同时匹配 菌株号 / 省州 / **来源院所**（导出端 `isolateWhere` 同步改，保证「按当前筛选导出」结果一致）。
- **批量编辑弹层新增两项**：来源院所、备注。备注批量覆盖给明确警示（「备注会被替换成同一个内容，各菌株原有的备注将被覆盖」），并补充「留空 = 清空该字段」说明；白名单过滤证明从 note 改为 isolate_no（isolate_no 仍不可批量改）。
### 变更 Changed: 菌株详情「来源样品」块重排 + 白话说明
- 原来夹在综述卡与存储卡之间的「关联（来源样品）」块移到**传代历史之后**，块序调整为：综述 → 存储 → 巡检 → 传代历史 → 来源样品。
- 眉题「关联」改为「来源样品」，补白话说明（这个菌株从哪张 FTA 卡上的哪个样品分离出来、搜的是样品管理里的样品编号、支持品种/采样人搜索、不填不影响使用）；搜索框 placeholder 同步改为「搜索样品编号 / 品种 / 采样人…」（与后端实际匹配字段一致）。
### 测试
- 批量编辑用例更新：note/source_org 进白名单断言 + isolate_no 不可改断言 + source_org 中文子串搜索命中/未命中断言（194 例全绿）。注：「农大」不是「云南农业大学」的连续子串，测试须用真实子串「大学」。

## [1.20.7] - 2026-11-24
### 修复 Fixed: 弹层遮罩「半黑半亮」+ 手机底栏压住抽屉（同一反馈）
- **遮罩半黑半亮的根因**（用户截图：详情抽屉背后上半亮下半暗）：`App.tsx` 的 `.shell` 带 `fade-up` 入场动画且 `animation-fill-mode: both`——CSS 规定**填充中的 transform 动画会为其 `position:fixed` 后代充当包含块**，Modal/Drawer 遮罩因此被困在页面容器里（实测遮罩 top=143px 而非 0），盖不满视口还随版面偏移。**修法**：`Modal`/`Drawer` 遮罩改 `createPortal` 挂到 `document.body`（全站所有弹层一并受益，祖先再怎么动画都困不住）。
- **手机底栏压住抽屉**（用户截图：移动端底部导航浮在抽屉内容之上）：`.navrail` 移动端 `z-index:60` 高于遮罩的 50 → 降为 40（低于弹层、高于页面内容）。
### 变更 Changed: 菌株详情块序调整
- 巡检记录对菌株管理更重要，移到传代历史之前：综述 → 关联 → 存储（冻存管）→ **巡检记录** → 传代历史（用户要求）。

## [1.20.6] - 2026-11-24
### 变更 Changed: 菌株详情抽屉视觉重构（用户反馈「详情页 UI 很难看」）
- **综述卡重排**：加 eyebrow 眉题 + 「编辑」按钮移到卡片右上角；核心指标改自适应网格（当前到期 pill / 最近活化 / 分离年份·国别 / 省·州·寄主），备注改发丝线分隔的独立展示行，不再是拥挤的表单残骸。
- **四块结构统一为 SectionCard 原语**（综述 / 关联来源样品 / 存储·冻存管 / 活动·传代历史 / 巡检·巡检记录）：每块 eyebrow + 标题 + 底部发丝线的卡片头，间距统一走 `--sp-*` 令牌；空态统一 EmptyState（不再是无样式的裸行）。
- **冻存管显示完整存储路径**：原来只显示孔位 UUID 前 8 位（用户完全看不懂），现在后端 `GET /api/isolates/:id` 用 `nodePath()` 沿存储树向上回溯带出 `storage_path`（如「冰箱 / 二层 / 盒A / C3」），路径缺失回退「—」。
- **传代历史 / 巡检记录改全宽行布局**：日期等宽对齐 + 类型/问题 pill + 操作人右对齐；未解决巡检行加红色左边条 + 危险色 6% 底色，「未解决」pill 上移到卡片标题行一眼可见。
- 兼容暗色主题（颜色全部走令牌 + color-mix）。

## [1.20.5] - 2026-11-24
### 修复 Fixed: 记录时间显示慢 8 小时 + 「今天」在北京时间 0–8 点落到昨天（全站）
- **根因**（用户实测：巡检登记时间与电脑系统时间对不上，并质疑管理员账户数据同样有此问题——确实有）：全库 `created_at` 用 SQLite `datetime('now')` 写入、业务「今天」用 `new Date().toISOString()` 推导，**两者都是 UTC**；而前端各处把 UTC 字符串直接截取显示 → 所有时间都「慢 8 小时」（北京时间 0–8 点登记的还会落到昨天的日期）。管理员可见的 工作台动态 / 消息中心 / 操作记录 / 用户管理最后登录 / AI 令牌最后使用 / 打印中心 与操作员巡检列表同病同源。
- **统一修法（新增 `client/src/time.ts`）**：约定「库里存 UTC、展示层转本地」——`fmtDateTime`/`fmtShort` 按 UTC 解析后转浏览器本地时区渲染（历史数据一并修正），`localToday` 业务「今天」一律取本地时钟；7 处展示点与 4 处前端「今天」全部接入。服务端 `inspections`/`work-records`/`reminders`/`computeDue` 的「今天」同步改为本地日期（过期提醒窗口随之修正）。`addMonthsISO` 加月数学与登录锁定的 ISO 比较经核查本就正确，未动。
### 新增 Added: 菌株详情「巡检记录」块（管理员视角闭环）
- 用户实测：操作员上报的巡检异常，在菌株台账的菌株详情里看不到（原来只有 综述 / 来源样品 / 冻存管 / 传代历史 四块）。`GET /api/isolates/:id` 现在带出 `inspections`（未解决在前、按登记时间倒序、最多 20 条，issue 中文名由字典联查带出）；详情抽屉新增「巡检记录」块：日期 / 类别 / 问题 pill（未解决红色高亮）/ 备注 / 操作人 / 登记时间，无记录时给空态提示。
### 测试
- 新增断言：巡检 `inspect_date` = 本地今天；菌株详情含 `inspections` 数组且 `issue_zh`/`status` 正确。194/194 全绿。

## [1.20.4] - 2026-11-24
### 新增 Added: 巡检批量上报（连续扫码/输入收集 → 统一提交）+ 问题类型补「编号缺失」
- **操作员巡检页改为批量流**（用户实测：一个个扫码/输入→选→提交太慢）：新增「已收集编号」列表——扫码弹窗内每扫一码即加入本批并保持弹窗打开可**连续扫**（同码 2.5 秒防抖、重复自动去重、chip 可单个移除、一键清空）；手动输入回车或模糊结果点选同样加入本批。类别/问题/备注对本批统一，最后点「统一提交 N 条异常」一次落库。失败编号（如条码不匹配）不阻断其余，提交后 toast 分组提示「成功 X 条、失败 Y 条：…」。
- **后端新端点 `POST /api/inspections/batch`**：共享 category/issue/note，items 逐个按 `isolate_no`/`id` 校验（未找到不阻断其余）、同批去重、单批上限 200、事务包裹、逐条写审计（`batch: true` 标记）；权限沿用 `canOperate`（admin/editor/operator）。
- **问题类型字典补 `nolabel`「编号缺失」**：`seedExtras` 以 `INSERT OR IGNORE` 追加（order 5），**存量库重启后端即自动补种**，无需手工改字典。
### 修复 Fixed: 操作员登录后先看到管理员工作台（需再点一次侧边栏才归位）
- **根因**（用户 PC 实测 ym 账号复现）：登录页不改 URL hash，上一管理员会话遗留的 `#/dashboard` 仍在地址栏；旧的默认路由 effect 只处理「hash 为空」，对遗留 `#/dashboard` 无能为力 → 操作员登进后按兜底分支渲染了管理员 Dashboard。**手机/平板同一 SPA 同样中招**（同一份代码与 hash 逻辑，与设备无关）。
- **修复**：默认路由 effect 改为角色感知——operator 登录后 hash 为空/`#/`/遗留 `#/dashboard` 一律归位 `#/operator` 极简工作台；其余角色空 hash 照旧进管理概览。管理端用户不受影响。
### 测试
- 新增「巡检批量上报」用例：混合成功/未找到、同批去重、nolabel 落库、非法 issue/category/空 items/超 200 均 400、viewer 403。

## [1.20.3] - 2026-11-23
### 新增 Added: 后端密码强度校验（≥8 位，安全审查 P1 加固）
- **安全审查背景**（用户要求「检查用户名密码是否明文、数据库安全性」）：全库只读审计确认——4 个用户密码全部 bcrypt 哈希（60 字符 `$2a$10$`，不可逆）、AI 令牌只存 SHA-256、JWT 密钥随机生成拒绝默认值、登录防爆破（10 分钟内失败 5 次锁 10 分钟，`login_log`/`login_lock` 生效中）、全路由权限守卫无漏、LIKE 查询全部参数化无注入面、`data/` 已 gitignore。密码与令牌存储**无明文**。
- **唯一实际缺口 = 后端密码强度**：新建用户与改密接口原先只查「非空」，可设 1 位密码。现两处均强制 `≥8 位`（不满足返回 400「密码至少 8 位」）；前端双保险——新建/改密弹层输入框 placeholder 与提交前 toast 同步提示「至少 8 位」。存量账号不受影响（校验只在新建/改密时触发）。
- **测试**：新增「密码强度：新建与改密均要求 ≥8 位（后端强制）」用例（7 位拒绝+8 位通过+改密失败旧密码仍可登录），并同步既有用例的短密码；**193/193 全绿**。
### 修复 Fixed: 用户管理页副标题漏「操作员」
- 1.20.2 修复词汇表时遗漏的第三处：用户管理页副标题仍写「三种角色」，已改「四种角色」并补操作员说明。
### 变更 Changed: 清理 server/data 目录残留
- 移除历史验证残留（`verify.db*`、`drill-th-20261116.db*`、`resourcetrack.db.bak-*`、`verify.log`、`vite.log`、`verify-*.mjs`，均为旧数据副本/日志）；保留在用文件（`resourcetrack.db` 及 WAL、`.jwt-secret`、`backups/`、`certs/`、`uploads/`）。

## [1.20.2] - 2026-11-20
### 修复 Fixed: 用户管理漏「操作员」角色选项（建操作员账号只能选到只读）
- **根因**（用户实测发现：给真人 ym 建号时下拉里没有操作员，只能选「只读」）：阶段 N 操作员工作流实施时，后端 `users.js` 的 `ROLES` 一直支持 `operator`（operator 极简工作台/巡检/批量补录齐全），但**前端用户管理的角色词汇表**（`settings/shared.ts`）只有 viewer/editor/admin 三档——新建用户选卡、列表改角色下拉、帮助页权限表全都从这里渲染，导致界面上根本选不到操作员，想给干活的人开号只能错选「只读」。
- **修复**：词汇表补 `operator`（白话说明「手机 / 平板上干活：活化 / 转板 / 转冻存管 / 巡检 / 批量补录；主数据只读」），选项顺序 只读 → 操作员 → 编辑者 → 管理员（按权限递增）；帮助页「三种角色」改「四种角色」并加操作员行。
- 顺带核实：**后端权限防线完整**——全路由扫描确认所有写接口都有守卫（FTA 全部写路由 `[auth, canEdit]`、用户管理 `[auth, adminOnly]`、AI/MCP 独立令牌按角色限权、打印代理共享密钥），「只读」账号的任何保存请求都会被 403 拒，数据不会被真改（部分页面按钮未按角色隐藏的观感问题另行记录，不混入本次）。
- 浏览器验证：用户管理列表改角色下拉与新建弹层选卡均显示四档，操作员说明文案正确；build + tsc 通过。

## [1.20.1] - 2026-11-19
### 修复 Fixed: 样品年份筛选散样盲区 + 英语月份入库（菲律宾 2025 数据实测）
- **年份筛选散样盲区**（用户实测「筛选了之后没有结果」根因）：`GET /api/fta/samples` 的 `year` 原来只按所属卡的 `sample_year` 匹配，无卡散样（card_id 为空）永远不命中——本次导入的 PH-2025 80 个散样因此筛不出来。改为 `(卡.sample_year=? OR (散样 AND 样品.collect_year=?))`；年份下拉选项同步改为「卡年份 ∪ 散样采集年份」并集（原来只列卡年份，散样年份根本不出现在下拉里）。
- **英语月份入库**（用户实测指出，全库核实仅 PH-2025 这 80 行）：采样表与批量样品导入两条链路接入 `normalizeMonth()`——英语月份名/缩写（大小写不敏感、去尾点）→ 1–12 数字，纯数字去前导零（05→5），越界/未知原样返回；新导入不再存英语月份。**存量数据订正**：80 行英语月份一次 UPDATE 为数字（October→10×41、August→8×16、April→4×16、July→7×6、September→9×1），其余月份零改动。
- 前端「样品年份」下拉的 tooltip 同步更新（原说明「散样不按年份筛」已不成立）。
- **筛选条 UI 统一**（用户反馈）：「样品与结果 → 样品」筛选条里唯独「采集年份」是裸文本输入框，与其余「标签 · 全部」下拉不统一——改为同格式下拉（选项=全样品采集年去重降序，后端响应新增 `collect_year_options`），格式/悬停/激活态与其它筛选器一致；功能不变（仍按 collect_year 精确筛）。
- **样品号乱序**（用户实测「BD-2024-10 之后直接就是 100」根因）：列表默认按字典序排，同前缀下 `BD-2024-10` 后面直接跟 `BD-2024-100` 再 `BD-2024-11`。默认排序改为**自然序三键**（前缀 + 序号位数 + 序号数值），现在 10 → 11 → … → 100 顺序正确；默认即生效，打开页面就是对的。
### 新增 Added: 列头排序 + 送测批次编辑
- **样品列表列头排序**：样品号 / 地区 / 寄主 / 采集年份 / 结果状态 5 列可点表头排序，再点切换升/降序，当前排序列显示 ▲/▼。后端排序键走白名单（`SAMPLE_SORTS`），非法值回退默认自然序；样品号列 tooltip 注明自然序语义。
- **送测批次编辑**（用户反馈「打错字了」）：新增 `PATCH /api/fta/seq-batches/:id`（编辑者起）——批次号（非空、≤50、与其他批次不重名，保持原号不算重名）/ 送测日期（YYYY-MM-DD 或清空）/ 实验室（≤100）/ 备注（≤1000）四字段可改，写审计 before/after；样品挂载关系不受影响。「送测」列表每行加「编辑」按钮 + 弹层（四字段均带白话说明），详情抽屉在编辑保存后自动刷新。
- 测试：新增 6 例（月份规整 / 年份筛选含散样命中、下拉并集与采集年选项 / 采样导入英语月份 / Excel 导入英语月份 / 样品号自然排序含乱序插入+desc+非法 sort 回退 / 批次编辑 PATCH 全字段+清空+重名+校验负例+权限+审计），**192/192 全绿**；build + tsc 通过。
### 待办 TODO
- 既有 PM 待办不变；另记两项可选数据完善（用户未点名不启动）：PH-2025 补 40 张卡挂台账回收记录、KR-2024 样品挂既有奇数卡。

## [1.20.0] - 2026-11-19
### 新增 Added: 采样导入空白模板 + 收样台账历史补录
- **采样信息模板下载**：新增 `GET /api/fta/sampling-template`（登录即可）——生成 AsiaBlight 21 列空白模板，末尾加「System Sample No.」列，自带两行 example 示例行（解析器自动跳过）。「采样信息」页新增「下载空白模板」按钮，带全角横线/前导零的填写提醒。
- **needs_prep 诊断增强**：422 报错改为「共识别 X 列 × Y 行数据，最接近的一列『列名』也只命中 n/N 行」+ 常见原因提示（前导零缺失 / 全角横线 / 样品未登记）；payload 带上 `columns_seen` / `column_candidates`（命中率最高的前 3 列）。
- **收样台账历史补录**（完整版）：新增 `POST /api/fta/returns`（编辑者起）——只记一条回收流水、**不分配新编号**；可选填首末卡号，系统把段内还没挂在其它收样记录上的卡挂到这条流水（已挂的自动跳过并在返回里说明），台账的卡数/样品数/编号段/已补采样随之真实生效。「收样台账」新增「补录历史收样」按钮 + 弹层（11 字段，弹层顶部说明样品信息请走「批量导入样品」补录）。历史样品本身的字段补录仍走既有「样品管理 → 批量导入样品」（按样品编号 upsert，已有能力）。
### 修复 Fixed: 全角编号识别 + 台账兜底显示 + 引物对下拉
- **全角兼容**（用户实测「即使处理了也不行」根因）：中文输入法的全角横线 `TH—2026—01`、全角连字符 `TH－2026－03`、全角句点/下划线不被剔除，编号列命中率跌破 60% 门槛导致整表判 needs_prep。`normalizeNo` 的剔除集扩展全角字符（只影响匹配、不写库），上述写法现在都能对上系统样品号/卡号。
- **台账兜底显示**：未挂接卡片的记录，卡数列按补录时填的「卡片数量」显示（不再显示 0），样品数列显示「—」。
- **引物对下拉实时**（用户实测「要刷新网页才认出新引物」）：引物对编辑弹层的引物下拉改为**每次打开都重新拉取**（原来只拉一次，新增引物后必须刷新页面才能看到）。
- 测试：新增全角兼容、needs_prep 诊断、模板解析、台账补录挂段（含跳过/校验负例/权限）等 5 例，**186/186 全绿**；build + tsc 通过。
- 浏览器端到端验证（真库，验证后测试数据已清理）：①全角编号表 2/2 行对齐预览、诊断面板文案完整、模板按钮真实下载 22 列文件；②补录行挂 BD 段后卡数/样品数/编号段/已补采样真实显示；③页面加载后新引物不刷新直接出现在引物对下拉。
### 待办 TODO
- 既有 PM 待办不变：文件库真实试用（等用户整理目录）、库存采购补录、610 卡归档、GPS 补录、在线地图瓦片+choropleth、引物低量阈值引导，待用户点名先后。

## [1.19.1] - 2026-11-18
### 新增 Added: 引物「剩余几管」
- `primer` 表加 `tubes_remaining`（存量库幂等补列）：引物常分装多管（母液+工作液），填还剩几管。表单新字段带白话说明，列表「余量」列显示为「45μl / 剩3管」，可随时修改或清空。
### 修复 Fixed: 引物对「预期产物大小」支持范围
- 用户实测发现填「450-500」保存后不显示：前端 `type="number"` 对非数字输入直接给空值，后端 `numOrNull` 也会把范围转 NaN 存 null。改为文本语义原样存（`450-500`、`180` 均可），输入框保留数字键盘（inputMode=decimal），placeholder 与白话说明更新；schema 新库列定义改 TEXT（存量 SQLite INTEGER 列按亲和规则无损存文本，无需迁移）。
- 测试：新增范围存取/清空/剩余几管 4 断言例，既有断言随文本语义修正，182/182 全绿。

## [1.19.0] - 2026-11-18
### 新增 Added: 文件库（C 阶段，按 2026-11-18 规格 §3 实施，link-first）
- **定位**：protocol / 会议 PPT / 文献等文件的管理台。文件**留在硬盘原位置**（含 OneDrive 云盘），系统只登记索引；「打开」按钮在服务器本机用系统默认程序打开原文件（局域网其他电脑点打开，窗口开在服务器屏幕上）。另支持**可选上传模式**：上传副本存 `data/uploads/files/`（目录存文件，不进 SQLite），删除记录时连副本一起清理、原文件不受影响。
- **数据模型**：`file_root`（库根=服务器能访问的绝对路径起点，admin 管理；删除根不删记录，记录转「失效」、可换根找回）与 `file_entry`（root_id + rel_path 唯一、name/ext/size/mtime、分类（字典 `file_category`：protocol/会议PPT/文献/报告/其他，admin 可改）、note、storage（link|upload）、missing/missing_at、cloud 云占位标记）。`UNIQUE(root_id, rel_path)` 防重复登记。
- **扫描导入（admin，两步向导）**：第 1 步选库根+子目录 → 第 2 步勾选登记。扫描是**瞬间快照不写库**：递归遍历、junction/symlink 不跟随（防环）、滤 `$RECYCLE.BIN`/`System Volume Information`/`desktop.ini`/`~$` Office 锁文件/`.tmp|.crdownload|.part` 半写文件、每文件连续两次 stat（size+mtime 变了＝仍在写入，本轮跳过）；**分类自动推断＝目录名优先、扩展名兜底**（如 `protocols/` 下文件归 protocol、`.pptx` 归会议PPT；推断结果逐行显示，批量设置可统一覆盖，留空＝用自动结果）；幂等登记（root+rel_path 已存在自动跳过，上限 5000/批）。
- **OneDrive 云占位**：扫描/登记时用 PowerShell 只读文件属性检测（`RECALL_ON_DATA_ACCESS`/`OFFLINE` 位），**读属性不触发下载**；云占位文件不给预览，给「打开（将触发下载）」提示；检测失败降级全 0 不阻塞。
- **预览**（抽屉）：md/txt/json/csv 内联渲染（≤1MB，react-markdown + GFM）、图片/PDF 直接内嵌；office 三件套**不做内容预览**（用户裁决），给「用打开按钮在服务器上打开」说明卡；失效文件给 410 与「检查失效」指引；link 模式预览 broken 时自动标 missing。
- **打开/定位**：`POST :id/open` 与 `:id/open-folder`——`execFile` 参数数组（绝不拼命令行字符串），rel_path 三重校验（拒绝对路径/`..` 段/join 后越界复核）；explorer.exe 退出码 1 怪癖已兼容；失效文件自动标记 missing 并返回 410。打开/定位均写审计。
- **API**：`/api/files` 列表（q/分类/根/状态 筛选+分页）、link 登记（校验存在+自动算 size/mtime/cloud）、upload 登记（multipart，受 `upload.max_mb` 上限）、PATCH（分类/备注白名单）、DELETE（upload 连删副本，绝不动原文件）、`/check-missing`（登录即可，批量 fs.access 刷新 missing/size/mtime/cloud）。权限：读=登录、写=编辑者起、库根管理与扫描=adminOnly（批量导入惯例）。
- **前端** `#/files`（侧边栏新「文件库」组，LibraryBig 图标）：列表+筛选（关键字/分类/库根/状态：正常·失效·云占位）、预览抽屉、手动登记（填相对路径，正反斜杠都行）、上传归档、扫描两步向导、库根管理，全部白话说明（含「打开窗口会开在服务器屏幕上」这类预期管理）。新依赖 react-markdown + remark-gfm。
- **测试**：新增 `files.test.js` 22 例 + `inferCategory` 单元例（目录名优先/复数目录/中文目录名/子串匹配/深段优先/扩展名兜底/字典外 code 不硬塞），全量 158 → **181 全绿**；build 8.59s + tsc 通过。
### 待办 TODO
- PM 视角体检与既有待办（库存采购补录、610 卡归档补录、在线地图瓦片+choropleth、GPS 补录）待用户点名先后。

## [1.18.0] - 2026-11-18
### 新增 Added: 引物库（B 阶段，按 2026-11-18 规格 §2 实施）
- **数据模型**：`primer`（引物单体：序列/5'·3'修饰/纯度/形态/合成规模/OD260/浓度/余量+低量阈值/**位置为自由文本**（用户裁决：不挂存储树、不精确到孔位）/供应商/订单号）与 `primer_pair`（引物对：正反向外键/目标/markers 关联/预期产物）。新增字典组 `primer_mod`（FAM/HEX/BHQ1 等 9 项）、`primer_purity`（desalt/HPLC/PAGE）、`primer_form`（干粉/液体），种子走「始终 INSERT OR IGNORE」给存量库补种。
- **零依赖理化计算**（`services/primer.js`，不引 primer3 以避 GPL）：序列大写归一（仅 ACGTU + IUPAC 简并码，非法字符 400）、Tm（Bolton-McCarthy 盐校正，固定 50mM Na⁺）、Wallace 粗值对照、ssDNA MW（Σ碱基残基−61.96）。序列变更自动重算 MW/Tm；显式传值视为手改覆盖，显式传空清除手改回自动。
- **API**：`/api/primers` 与 `/api/primer-pairs` CRUD（读=登录、写=编辑者起、写操作进审计）；列表支持 q（名称/序列/位置/供应商/备注）与 low=1 低量筛选；引物对校验正反引物存在且不同；**引物被引物对引用时删除被拦**并提示引物对名。
- **低量提醒**：`primer.low` 阈值规则（threshold_rule 可停用）融入现有提醒循环——余量 < 阈值即投消息中心，同引物同标题 24h 去重。
- **前端** `#/primers`（侧边栏新「引物库」组，Dna 图标）：两页签「引物 / 引物对」；填序列**即时显示** 长度/GC%/Tm/Wallace/MW（前端现算不调接口），非法字符红色提示；余量低于阈值标红 ⚠；每字段白话说明（OD260 实测留空可后补、低量阈值留空=不提醒）；引物对弹层双下拉选正反向。
- **测试**：新增 `primers.test.js` 15 例（CRUD/归一与非法 400/Tm·MW 已知值/手改覆盖/pair 负例/被引用删除拦截/q·low 筛选/低量提醒投放与 24h 去重/权限 403·401），全量 143 → **158 全绿**；build + tsc 通过。
### 待办 TODO
- 文件库（v1.19.0）按规格 §3 实施（link-first：protocol/会议 PPT 等链接原位置 + 可选上传模式）。

## [1.17.0] - 2026-11-18
### 变更 Changed: 侧边栏重组（六组结构）
- 新分组：**总览**（工作台 / 分析·地图 / 消息中心）· **资源**（FTA 卡管理 / 晚疫病菌库）· **作业**（扫码登记 / 操作记录 / 标签打印）· **系统**（字典管理 / 系统设置）。字典管理从「资源」挪到「系统」（它是配置不是资源数据）；分析·地图从「系统」挪到「总览」（它是读不是管理）。操作员极简导航不变。
- 为「引物库」「文件库」预留的独立导航组随对应模块上线时加入（避免死链接）。
### 变更 Changed: 角色称谓正式化
- 「只看→只读」「能手→编辑者」「总管→管理员」：核心映射 `ROLE_WORD` 一处修改，同步 用户管理提示、帮助说明（快速上手 / 角色表 / AI 接入 / 忘记密码）、`skills/cccap-plb/SKILL.md` 权限矩阵、`mcp-server/README-接入说明.md` 工具表、设计文档 §9.5 与 phase4 计划文档。权限语义零变化（后端角色值 viewer/editor/admin 不变）。
### 待办 TODO
- 引物库（v1.18.0）、文件库（v1.19.0）按 `docs/specs/2026-11-18-引物库与文件库规格.md` 实施。

## [1.16.0] - 2026-11-18
### 新增 Added: 发卡记录列头排序
- 发卡记录列表支持**点列头排序**：编号段 / 发卡日期 / 卡片类型 / 数量 / 已回收 / 领用人 / 地区 / 快递单号 共 8 列。服务端白名单排序（含聚合列「已回收」= 累计回收数量），分页结果排序正确；点击翻转升降序（▲/▼ 高亮 + aria-sort 无障碍标注）；未点排序时保持原默认（建批时间倒序）。
### 新增 Added: 字典编辑能力（此前管理员也只能增删）
- 后端新增 `PUT /api/dict/:id`（仅管理员）：可改分组 / 代码 / 中文名 / 英文名 / 排序；同组代码重复 → 400，不存在 → 404；新增（POST）同步补上同组重复校验。
- 前端字典编辑弹层：每行「编辑」按钮（仅管理员可见），改代码时提示会牵动已引用该代码的记录。
### 变更 Changed: 全系统「国别 / 国家」→「地区」（台湾发卡合规）
- 起因：即将给台湾发卡，「国家 / 国别」字样不可用。全部界面文案、Excel 模板表头、导出表头、导入解析映射、AI 工具描述统一改为「地区」；样品 Region 字段标签与菌株 region 相应改为「省/州」（真实库确认 region 列全空，改名零影响，且避免出现两个「地区」列）。
- **导入双兼容**：老文件表头「国别」仍可导入（解析按列头文字匹配）；新模板 / 导出统一产「地区」。菌株模板新旧列头冲突（旧格式里「地区」= 省/州）按「行内出现国别列即旧格式」裁决。GPS 补录清单等老文件回导链路不断。
- 已知限制：离线地图 world.json 无台湾要素，choropleth 填色模式台湾不显示（统计与列表不受影响）。

## [1.15.6] - 2026-11-16
### 新增 Added: 应用图标 ICO（网页 favicon + 桌面快捷方式图标）
- 设计第二版图标（用户否决第一版「只有 FTA 卡」后重做）：苔绿渐变圆角底 + **左上 FTA 卡（白卡 2×2 孔位，墨绿）+ 右下培养皿（白圆盘，菌落斑两绿一黄 acid 色）**双元素叠层构图，同时覆盖平台两类资源（FTA 卡 + 晚疫病菌）。canvas 矢量绘制按比例几何生成 16/32/48/64/128/256 六尺寸 PNG，组装 PNG-in-ICO（ICONDIR+ICONDIRENTRY）成 `app.ico`（仓库根，72.9KB）。
- 网页侧：`client/public/favicon.ico` + `client/public/apple-touch-icon.png`（256 PNG），`index.html` head 加 `<link rel="icon">` 与 `<link rel="apple-touch-icon">`；8443 验证 `/favicon.ico` 200（image/x-icon）、`/apple-touch-icon.png` 200、页面 head link 生效。
### 变更 Changed: 桌面快捷方式启用新图标
- `创建桌面快捷方式.bat` 的 IconLocation 从系统 `shell32.dll,21` 改为仓库根 `app.ico`；已重新生成桌面「CCCAP 晚疫病菌平台.lnk」（目标仍指向 `启动系统.bat`，无任何开机自启）。Windows 资源管理器图标缓存可能延迟，重开桌面/资源管理器后刷新。


### 新增 Added: 样品详情抽屉「原始采样表」只读展示（用户：想看原始的样品信息）
- F2 采样信息导入本就把原表整行（21+ 列）原值无损存进样品的 `sampling_json`，但 UI 一直没有查看入口。现在详情抽屉**底部**新增「查看原始采样表（整行存档）」折叠块：默认收起，点按钮**动画展开**后按原表列名对照中文标签展示**全部有值列**——包括没映射进主字段的列（所属机构、地区/省州、生长阶段、采样场所、病害程度、用药情况、表内序号等），列名标签覆盖 AsiaBlight 21 列与 ABN 总表（Sample code 等）两种表头，未收录键直接用原名；值 mono 显示、超 260px 高度内滚动。展开/收起偏好记入 localStorage（点过一次展开=以后默认全展开，再点按钮收起即恢复默认收起）。
### 变更 Changed: 样品详情抽屉信息去重（用户反馈：上中下三处重复出现样品信息）
- 顶部「样品档案卡」保留为摘要；删除抽屉底部重复的「经纬度/邻近城镇/寄主品种/采样人」摘要条（与档案卡完全重复）；原在抽屉中部独立平铺的「原始采样表」块移到底部并入上述折叠块（动画展开/收起），不再默认占一整屏。
- 依据：`GET /api/fta/samples/:id` 本就是 `SELECT *` 全列返回，纯前端改动（`Samples.tsx` 新增 `SamplingArchive`/`SamplingArchiveSection` 组件与列名标签映射），后端零改动（测试 142/142 维持）；前端 build+tsc 通过，抽屉实测展开动画与收起记忆生效。

## [1.15.4] - 2026-11-16
### 变更 Changed: 导入出错提示人性化（PM 体检 P1）——JSON 原文改为「Excel 行号 + 编号 + 问题」中文表格
- **服务端**（`excel-import.js`）：行级错误元素补 `rowNo`（按 **Excel 行号** 计，第 1 行是表头、数据从第 2 行起——用户能直接对照原文件找到出错行）；原始行与错误消息保留。
- **前端**（`ImportModal`）：出错展示从 `JSON.stringify` 原文改为中文三列表格（**Excel 行号 / 样品·批次·菌株编号 / 问题**），上限 50 行（与服务端截断一致、可滚动）；当总行数 − 成功 − 跳过 − 已列出错误 > 0 时提示「另有 N 行错误未逐条列出」，不再无声丢错。
- 新增用例：行级错误断言 `rowNo=3`、错误消息、其余行正常写入（并入 fta-import-excel 既有用例）。后端 142/142 绿；前端 build+tsc 通过。

## [1.15.3] - 2026-11-16
### 修复 Fixed: 每日自动备份断档（PM 体检 P0）——旧机制在每天关机场景下一次都不会触发
- **根因**：旧 `startAutoBackup` 用内存变量 `last` 记上次备份时间、要求「距上次 ≥ `backup.interval_hours`（24h）」才备份。笔记本每天关机/合盖 → 进程往往活不满 24 小时 → **一次都不会触发**（真实库备份停在 2026-10-20，断档 24 天）；且进程重启后 `last` 归零，即使断档多日也要重新等满 24 小时。
- **新机制**（`server/src/services/backup.js` 的 `ensureDailyBackup`）：**按备份文件判断**——今天（本地 0 点起）还没有 `plb-backup-*.db` 就立即备份一次；进程启动时马上检查（每天开机必有一次备份）；过期清理（`backup.retention_days`，默认 30 天）每次检查都执行，不再依赖触发新备份；`backup.enabled` 开关保留。`backup.interval_hours` 设置不再生效（跨天语义取代小时门槛）。
- 清理范围收窄为 `plb-backup-*.db`（此前 `endsWith('.db')` 会把手动备份/迁移快照一并删除，现手动备份不受自动清理影响）。
- 帮助文案同步（系统设置 → 帮助说明 · 数据库备份）；新增测试 `test/backup-daily.test.js`（首次备份 / 同日不重复 / 跨天立即补 / 过期清理）。后端 142/142 绿；前端仅 version 与 Help 文案改动。

## [1.15.2] - 2026-11-14
### 变更 Changed: 样品页二轮打磨——筛选带重设计 + 详情档案卡 + 批量导入补录 GPS 引导（用户反馈：两行太丑、样品信息不清晰、想批量补 GPS）
- **筛选带（filter bar）重设计**：第二行改为一条胶囊筛选带（`.fbar`）：左侧「筛选」mono 标签 + 分隔线，筛选器全部 ghost 化（透明无框、hover 浮底、focus 光环）；**激活的筛选亮起为 accent-soft 胶囊 chip**（accent 圆点 + accent-strong 加粗文字，亮暗两主题自适配），未激活呈 text-dim 灰——一眼看到哪些筛选在生效；带尾「共 N 条」计数（全部视图可见，此前只有卡片视图显示）；任一筛选生效才出现「清空」。样式全部走设计令牌（新增 `.fbar/.fsel/.fbar-count` 到 theme.css），chevron 用 CSS border 画（不引第三方图标进 select）。
- **详情抽屉顶部新增「样品档案卡」**：大号样品号（accent）+ 国别/结果 pill + 8 项信息网格（寄主/品种/采样人/采集日期/省份/邻近城镇/经纬度 GPS/旧卡编号）+ 情境 pill（卡片·孔位 / DNA 保存位置 / 送测批次 / 关联菌株，有才显示）；采样信息全空时给白话引导「用工具栏『批量导入』上传 Excel（模板里有经度/纬度列）即可一次补全」——先看清楚样品是什么，下方才是时间线与补录表单。
- **批量导入入口强化（用户没发现的既有功能——FT2 样品 Excel 导入本就支持经纬度列）**：「导入」改名「批量导入」+ title 讲清能力（旧样品只填编号+要补的列，其他留空不动原值）；ImportModal 支持 per-target 情境提示（fta_sample：补录 GPS 只需样品编号+要补的列）。
- 顺手：Samples.tsx 两处 FTA DNA 引导旧文案（「晚疫病菌库 → 冻存管与位置」）统一改为「存储位置」页口径。
- 前端 build+tsc 通过；亮暗两模式 + 激活 chip/档案卡/导入提示浏览器实测（预览 pane 快照）。后端无改动（测试 141/141 维持）。

## [1.15.1] - 2026-11-14
### 新增 Added: 存储分域守卫落地（裁决①）+ 样品页工具栏精简与详情入口强化
- **存储分域收尾（用户裁决「fta卡dna不和菌的混合在一起」）**：
  - `GET /api/fta/dna-boxes` 只列 FTA DNA 域的盒（`COALESCE(domain,'isolate')='fta_dna'`，历史 NULL 按菌域处理）；FTA DNA 已入盒数为 0，切换零风险。
  - 后端四处最终防线守卫：批量入 DNA 盒拒非 fta_dna 盒；菌株冻存管三处（新建管 / PATCH 改管 / 传代建管，`tubeDomainError`）与批量补录转管入盒（work-records）拒 FTA DNA 域位置。错误文案均带白话引导（去「存储位置」选菌域位置）。
  - `fta-dna-load.test.js` 补分域负例：isolate 域盒不出现在 dna-boxes 清单、往菌域盒入 DNA 400 且不落库（npm test 141/141）。
- **样品页工具栏精简（用户反馈「tab 栏太长，看着很繁琐」）**：拆两行——行1 = 列表/卡片/地图切换 + 搜索框 + 扫码/导出/导入/+新增样品；行2 = 「筛选」标签 + 国别/样品年份/进度（带计数）/结果/寄主/采集年份紧凑下拉 + 「清空筛选」按钮（任一筛选生效才出现，保留搜索词）。
- **样品详情入口强化（用户反馈「没看到具体样品信息在哪看」）**：列表样品号以主色加粗、悬停提示可点击；表格上方新增白话说明「点它那一行（或行尾『详情』）——寄主/采样人/检测进度/基因型与结果/DNA 保存位置都在详情里」。
- **DNA 盒页分域引导**：顶部说明加分域句子；空态改为「还没有 FTA DNA 保存盒」并引导到「存储位置」页切 FTA DNA 域新建（替换旧的「冻存管与位置」说法）。
### 说明: 裁决②确认无需改代码——台账「编辑」改收样日期跨年时不自动同步 return_year，年份口径按登记时写入（用户拍板）；台账本就按回收日期倒序、行内显示编号段。

## [1.15.0] - 2026-11-13
### 新增 Added: 真实使用反馈整改 B/C/D 三项（收样台账 + 样品筛选增强 + 存储分域）
- **C 收样台账（用户反馈①⑤：登记结果要有台账可看、登记后跳台账）**：
  - 后端 `GET /api/fta/ledger`（新）：行 = 一次回收流水 `fta_return`，相关子查询聚合卡数/样品数/编号段（MIN/MAX card_no）/已补采样数（host 非空）；支持 q（寄件人/快递单号/国家/备注模糊）+ country/year（`return_year`，登记时写入）筛选，按回收日期倒序。
  - 后端 `PUT /api/fta/returns/:id`（新，canEdit）：白名单 8 字段（return_date/sender/quantity/country/province/courier/tracking_no/note）；quantity 须为 ≥0 数字；白名单外（batch_id/return_year/created_by 等派生与系统列）传入即忽略；404 先查；writeAudit UPDATE。
  - 前端 `Ledger.tsx`（新）：筛选行（搜索/国家/年份下拉，年份选项取自无筛选数据去重不缩水）+ 表格（回收日期/年份/国家/卡数/样品数/编号段/已补采样/寄件人/快递/操作）；「查看样品」跳样品管理并预填国家/年份；「编辑」弹层 8 字段全带白话说明；空态引导去收样登记；「去补采样信息」快捷入口。
  - `RegistryNew.tsx` 改双视图（收样登记 / 收样台账，页签白话 title）；登记成功页改两按钮：「查看收样台账」（页内切台账）+「去样品管理」（带国家/年份 hash 预填）。
- **B 样品筛选增强（用户反馈③：进度可筛、样品信息可看）**：
  - 后端 `GET /api/fta/samples` 新增 `progress` 筛选（7 档白名单，非法值忽略不炸列表）与 `year` 筛选（按所属卡 `sample_year`，散样不命中=预期行为）；响应新增 `progress_counts`（7 档齐全含 0，受除 progress 外全部筛选影响）与 `year_options`（全表去重降序，不随筛选缩水）。进度推算 SQL CASE 与前端 StageProgress 语义逐条对齐：结果已出(成功/Failed/存疑) > 任一阶段失败 > 任一进行中 > seq/pcr/extract 完成的下一档 > 未开始。
  - 前端 `Samples.tsx`：筛选区加「进度」下拉（7 档全显带计数，title 白话）与「样品年份」下拉；行尾加「详情」操作按钮（行为与行点击一致，方便不习惯整行点击的用户）；挂载与 hashchange 监听读 `#/fta?tab=samples&country=..&year=..` 预填筛选（台账「查看样品」与登记成功页跳转闭环）。
- **D 存储分域（用户反馈④：FTA 卡 DNA 与晚疫病菌的保存位置/设备分开）**：
  - 后端：`storage_node` 加 `domain` 列（`isolate`=菌域 / `fta_dna`=FTA DNA 域；存量节点幂等补齐全部归菌域——FTA DNA 孔位 0 使用，用户裁决存量归菌域）；新建设备/盒白名单校验 + 子节点强制继承上级域（显式不同 400）、跨域移动 400、上级不存在 400（原静默建孤儿）；`/api/locations`（root/全量）、`/api/locations/grid`、`/api/storage/overview` 支持 `?domain=` 过滤（白名单外忽略=全部，兼容旧调用）；grid 的 tiles/node 载荷带 `domain` 字段（前端域标签依赖）。
  - 前端 `Locations.tsx`：域切换 tabs（菌域（晚疫病菌）/FTA DNA 域/全部，默认菌域）+ 固定白话说明行；根列表/移动目标/新建带域；面包屑与瓦片显示域标签 pill。
  - 菌管选择器（`Isolates.tsx` / `BatchRecord.tsx` / `ScanRegister.tsx`）一律追加 `domain=isolate`，确保菌株侧只见到菌域设备；FTA 样品页 DNA 选择器只列 `fta_dna` 域设备。
- 测试：`server/test/fta-ledger.test.js`（新，6 例：progress 逐档筛选/7 档计数/受其他筛选影响、year JOIN/散样不命中、ledger 聚合与筛选、PUT returns 权限/白名单/404/审计、domain 全场景含重跑迁移验证存量 NULL→isolate）；真实库副本端到端 40 项断言全过（含用户今日真实登记的 7 批回收流水聚合核对）；npm test 140/140、前端 build+tsc 零错误。

### 变更 Changed: 前端版本号三处同步 1.15.0；「收样登记」页签内含登记+台账双视图（页签 id 不变、深链兼容）

### 修复 Fixed: `GET /api/fta/samples` 漏实现 `year_options`（前端年份下拉空）——首轮验证发现，补齐

### 待办 TODO: 待用户裁决两处：①DNA 入盒选盒清单（`GET /api/fta/dna-boxes`）目前不按 domain 过滤（现有测试的盒均菌域，过滤会挂）——是否只列 fta_dna 域盒；②PUT returns 白名单不含 return_year，改 return_date 跨年时不自动同步 return_year（台账 year 筛选口径以登记时写入为准）

---

## [1.14.0] - 2026-11-13
### 新增 Added: 国家码统一 ISO 3166-1 alpha-2（2 位字母）——真实使用反馈整改 A 项
- **入口防线**：`server/src/routes/fta.js` `validateRegistry()` 加 2 位字母校验（`/^[A-Z]{2}$/`），3 位码报错「国家码必须是 2 位字母（ISO 3166-1 alpha-2，如 ID、TH、CN）」；preview 与 POST `/api/fta/registries` 共用同一校验点，一处覆盖两路。
- **存量迁移（生产库，事务）**：字典种子与数据 `IDN→ID`、`GEO→GE`、`IND→IN`（code + title_en 同步）；`fta_sample` 14 条 country + 样品号 `IDN-2026-xx→ID-2026-xx`；`fta_card` 7 条 country + 卡号同款；`fta_return` 2 条 country；`fta_no_counter` scope `IDN-2026→ID-2026`（next_no=15 不丢号）。迁移前 `VACUUM INTO` 快照备份至 `server/data/backups/pre-iso-alpha2-20261113.db`；GEO/IND 存量先核实为 0 才执行；审计快照按惯例不改写。迁移后全库 3 位码残留归零（sample/card/return/isolate 四表复查）。
- **种子防线**：`server/src/db/schema.js` 国家字典 21 国种子全部改 2 位码（新库不再产出 3 位码）。
- **测试**：`fta-numbering.test.js` 补 3 位码拒绝用例（preview 400 + 错误文案 + POST 400 + 验证不落库）；npm test 134/134。

### 变更 Changed: 版本号三处同步 1.14.0；`parseSampleNo` 保持兼容 3 位解析（历史/导入解析容错，写入入口已收口）

### 修复 Fixed: 印尼 14 样品/7 卡编号由 IDN-2026-xx 修正为 ID-2026-xx（用户拍板「已分配的印尼样品 iso 代码从 idn 修改」）

### 待办 TODO: B 项（样品筛选增强：进度筛选+计数）、C 项（收样台账+流程串联）、D 项（FTA DNA 与菌株存储分域）进行中

---

## [1.13.0] - 2026-11-13
### 新增 Added: 用户裁决落实三件套（F5 DNA 盒 st001 同修 + FTA 页签归纳分组 + 库存图表与可排序表）
- **DNA 盒 st001 同修（裁决①）**：`server/src/routes/fta.js` DNA 盒详情路由 rows/cols 推导加单字母行名限制（`/^([A-Za-z])(\d+)$/` 全部孔位满足才矩阵化），st001 类历史前缀命名（如 box01–07 的 st001..st004）退回**流式排**（rows/cols=null，前端 layoutCells 兜底），与 F7 归档侧同款修复对齐；`fta-dna-load.test.js` 补非规则命名盒测试例（npm test 134/134）。UI 目检：box01 流式排正常、HAAS* 无孔位盒显示空态引导。
- **FTA 页签归纳分组（裁决②）**：`FtaHub.tsx` 10 个页签归纳为三组二级导航——「收样」（收样登记/采样信息）、「样品与结果」（样品/送测/SSR 结果/结果导入）、「卡与库存」（发卡批次/DNA 盒/归档/库存）；组签复用既有 `.tabs` 样式 + title 白话提示组内内容，组内页签为下划线式 `.subtab`（新样式，全走令牌）；**页签 id 全部不变**，`#/fta/<tab>` 深链兼容（tabFromHash 按全量 id 校验 + 反查定位组）；每组记忆上次停留页签（切组回到原页签，否则落组内第一个）。
- **库存·按年份图表（裁决③）**：`InventoryChart.tsx`（新，独立 chunk 懒加载，echarts 不进 FtaHub 主 chunk）：分组柱（采购/发放/损耗）+ 剩余库存折线叠加，**单 y 轴**（张数）；负库存折线落零线下（x 轴线 onZero）；防御性排序（4 位年份升序、未知年份垫底）与图例/tooltip。色序（采购=ok 绿、发放=info 蓝、损耗=danger 红、折线=warn 琥珀）经 dataviz validator **亮暗两模式全过**（相邻对 normal ΔE≥16.1、CVD ΔE≥10.6）：不用 accent——ok/info/danger/warn 在亮暗主题间不变（图表不随主题换色），且用户切换 accent 预设（如 ocean 蓝）不会与发放蓝撞色；`useChartTheme` 加 `info` 字段（随主题切换响应）。dark 模式 info 对暗面 2.88:1 为 WARN，按规范由图表下方按年份表格视图兜底。
- **库存两分表可排序（裁决⑤）**：按卡类型/按年份两表列头可点击排序（多维表格用法）：首次点击该列升序、再点降序，▲/▼ 指示（accent 色）+ `aria-sort` 同步；桶行（未知年份/未记类型）恒垫底、数字列数值比较、文本列 zh-Hans-CN localeCompare；默认序=服务端序（年份升序、未知垫底/字典序、未记类型垫底）；图表时序不受表格排序牵动（图表传原始序），表上方白话说明「点列头可按该列排序」。

### 变更 Changed: 前端版本号三处同步 1.13.0；后端测试 134/134（133+新 DNA 盒例）、前端 build+tsc 通过；采购/损耗 DELETE 维持 canEdit（admin/editor，裁决④认可现状）

### 修复 Fixed: 无

### 待办 TODO: mkdtemp 测试临时目录清理欠账未排期；F1–F8 与本轮裁决全部收官

---

## [1.12.0] - 2026-11-13
### 新增 Added: 库存采购统计（FTA 卡工作流升级 F8，收官）
- **统计口径（库存 = 采购 − 发放 − 损耗）**：采购 = Σ `fta_purchase.quantity`（显式登记的入库记录）；发放 = **Σ `fta_batch.quantity`（按发卡批次记录统计，唯一可靠口径）**——存量 **506 张散卡 `fta_card.batch_id` 全部为 NULL**（历史导入未挂批次），它们是已发出的历史卡但无批次可归，若按卡计数会与批次 quantity 双算，故**不计入发放**；编号段核对（2026-11-13 实测真实库）：36 批次 Σquantity=1255，33 批次无编号段（card_no_start/end 空），3 批次编号段总长 180 且与 quantity 不一致（如 quantity=20、段长 40）→ **编号段不可作为发放依据**。损耗 = Σ `fta_loss.quantity`。**stock 允许为负**（历史发放 > 已记录采购 = 早期采购未登记）：如实显示不 clamp，前端负数标红并附白话说明「历史发放多于已记录采购，补录采购后即平衡」。
- **新表**（`schema.js` 幂等建表 + 索引 `idx_purchase_card_type` / `idx_loss_card_type`）：①`fta_purchase` 采购批次 `id, card_type(可空，空=未记类型), quantity(NOT NULL CHECK>0), purchase_date(业务日期可空=非实时补录), supplier, note, created_by, created_at`；②`fta_loss` 损耗流水 `id, card_type, quantity(CHECK>0), loss_date, reason, note, created_by, created_at`——损耗独立流水（与 `fta_return` 同风格，逐次记录不挂采购批），因损耗可能跨采购批且符合项目「独立流水 + 非实时补录」既有原则。
- **新路由**（`server/src/routes/fta.js` F8 段，写 canEdit / 读 authMiddleware，全部 writeAudit CREATE/UPDATE/DELETE 含 before 快照）：①`POST/GET/PUT/DELETE /api/fta/purchases`：采购 CRUD——quantity 必填>0、card_type 可空（填了须在字典 card_type）、purchase_date 可空但填了须 YYYY-MM-DD，列表 q 搜供应商/备注、按采购日期倒序；②`POST/GET/PUT/DELETE /api/fta/losses`：损耗 CRUD 同款（reason 自由文本 ≤100）；③`GET /api/fta/inventory-stats`（登录即可）：聚合统计返回 `{ byType:[{card_type,title_zh,purchased,issued,lost,stock}], byYear:[{year,purchased,issued,lost,stock}], totals }`——byType 按字典 sort_order 排序、「未记类型」桶垫底；byYear 年份口径=采购取 purchase_date 年、发放取 send_year（批次列已有）、损耗取 loss_date 年，取不到年份进「未知年份」桶（垫底）；title_zh 从 code_value 字典查询。
- **前端「库存」页**（`client/src/pages/fta/Inventory.tsx` 新；FTA 页签顺序 batches/registry/sampling/ssr/seq/samples/dna/archive/**inventory**/import，共 10 个）：顶部公式说明条（库存公式 + 发放口径一句白话）→ 总览四卡（总采购/总发放/总损耗/当前库存，Fraunces 大数字，负库存 danger 红字 + 白话说明）+「看哪种卡」筛选（全部/std4/mini2，只切总览数字）→「按卡类型」「按年份」两张数字分表（.num 等宽右对齐，负库存红字；图表未引入，数字表优先）→ 采购批次管理区 + 损耗登记区（admin/editor 写、viewer 只读；列表 + 新建弹层 + 行内编辑/删除；空态引导「先补录历史采购，库存数字才能对上」/「没有损耗就不用登记」；每个字段白话说明——数量必填至少 1 是库存公式的直接来源、日期可补录但留空归未知年份、损耗区讲清「破损、过期、写废的卡记这里」）；损耗原因用 datalist（常用建议可点选也可自由输入）。空态/加载/错误三态齐全，样式全走 theme.css 令牌。
- 测试 `server/test/fta-inventory.test.js`（新，10 例）：采购 CRUD+校验（quantity≤0/非字典 card_type/日期格式 400）+审计 CREATE/UPDATE/DELETE；损耗 CRUD 同款；inventory-stats 造双卡类型采购+发卡批次+损耗 → byType/byYear/totals 全对、未知类型桶、未知年份桶、**负库存如实显示（不 clamp）**、空库全 0、散卡（batch_id=NULL）不计入发放口径、q 搜索与日期倒序；权限（operator/viewer 写 403、未登录 401、viewer 读 200）。

### 变更 Changed: FTA 管理页签由 9 个变 10 个（「库存」插在「归档」之后——库存与归档同属「卡去哪了」的收尾语义）；前端版本号三处同步 1.12.0

### 修复 Fixed: 无

### 待办 TODO: F1–F8 全部完成；遗留见 `TODO-收尾.md`

---

## [1.11.0] - 2026-11-13
### 新增 Added: 归档盒可视化（FTA 卡工作流升级 F7）
- **共享服务** `server/src/services/fta-archive.js`（新）：`resolveCardLocation`（卡归档位置解析：挂孔位→取所属盒、直接挂盒→盒级挂卡、误挂层/设备的脏数据尽力向上归盒，孤儿节点返回 null 不报错）、`archiveBoxes`（只列有卡归档的盒，聚合 `capacity/used(已挂卡的不同孔位)/cards(挂卡总数，含盒级)/free`）、`archiveBoxDetail`（盒网格：孔位按 A1.. 行列序、rows/cols 由孔名推导（非规则命名 null 前端流式排）、一孔多卡取 card_no 最小者展示、盒级挂卡进 `unpositioned`）、`cardSamples`、`locateCard`（定位引擎）。复用 storage_node 既有树与 `fta-dna.js` 的 parseWell/sortSlots/nodePath，不加表不加列（`fta_card.storage_node_id` 已存在）。
- **新路由**（`server/src/routes/fta.js`，纯只读、全部登录即可读）：①`GET /api/fta/archive-boxes`：有卡盒清单 `{node_id,name,title,capacity,used,cards,free}`，无数据返回空 rows（前端空态引导建盒）；②`GET /api/fta/archive-boxes/:id`：盒网格 `{box,capacity,used,cards,free,rows,cols,cells:[{slot_id,well,card:{card_id,card_no,sample_count,country,sample_year}|null}],unpositioned}`；③`GET /api/fta/archive-boxes/:id/cards/:cardId`：卡上样品清单（样品号/寄主/品种/结果状态/well_no/采样年月日），卡须确实在该盒（挂盒本身或盒内孔位），跨盒取数 404；④`GET /api/fta/archive-locate?q=`：卡号定位——`normalizeNo` 双向归一匹配（SQL 端 `UPPER(REPLACE(...))` 同口径，剥 `- 空格 _ . \t \n \r \f \v`），匹配顺序 **卡号 → 样品号 → 老卡号 old_card_no**；命中返回 `{card_id,card_no,box:{node_id,name,title},well(挂孔位时),path(设备/层/盒/孔完整路径),unpositioned(挂盒不挂孔=true),duplicates(归一后同号的其他记录，防重提示返回第一个)}`；未命中 404 中文引导（提示无连字符写法），空 q 400。
- **前端「归档」页**（`client/src/pages/fta/ArchiveBoxes.tsx` 新；FTA 页签顺序 batches/registry/sampling/ssr/seq/samples/dna/**archive**/import）：顶部搜索定位框（placeholder「输入卡号或样品号，如 BD-2024-01 / BD202401」，回车/按钮触发，白话说明「有无连字符都可以」）→ 命中自动选中该盒 + 高亮孔位（accent-2 双环 + 自动滚进视野，tooltip 显示卡号与样品数）+ toast「已定位到 XX 盒 A3 · 完整路径」；未命中 toast 引导换写法；卡没归档/样品没挂卡分别给下一步引导。选盒下拉（盒名（设备/层路径）· 剩 N 位）→ 网格热力（绿=已挂卡、灰=空位，复用 `.well` 类与 layoutCells 规则）→ 点卡抽屉：卡号/样品数/归档位置/来源年份/回收日期/省份 + 样品清单表（样品号可跳样品页）+「在样品列表打开」；整盒挂卡在网格下方单独列出（ghost 按钮，点击同样开抽屉）。空态：无盒→建盒引导、盒无孔位→去存储模块填行列。全页只读无写按钮。
- 测试 `server/test/fta-archive.test.js`（新，12 例）：盒清单聚合（只列有卡盒/孤立卡忽略/盒级挂卡不占孔）、盒详情网格（rows/cols 推导/A1.. 行列序/卡映射/unpositioned/404/**st001 类历史前缀名不矩阵化退流式**）、点卡样品（清单字段/跨盒 404/整盒挂卡 well=null）、定位（连字符/无连字符/空格下划线点写法/样品号/散样未挂卡引导/老卡号多样品归并一卡/多命中 duplicates/未命中 404/空 q 400/卡号优先于样品号）、权限（未登录 401/viewer 200）。

### 变更 Changed: FTA 管理页签由 8 个变 9 个（「归档」插在「DNA 盒」之后——卡的归档位置与 DNA 孔位同属存储语义，两视图相邻）；前端版本号三处同步 1.11.0

### 修复 Fixed: 无

### 待办 TODO: F8 库存采购统计，见 `docs/plans/2026-11-11-FTA工作流升级-F1-F8.md`

---

## [1.10.0] - 2026-11-12
### 新增 Added: 送测批次 + 结果文件（FTA 卡工作流升级 F6）
- **新表 `fta_seq_batch`**（`schema.js` 幂等建表）：`id, batch_no(唯一), sent_date(业务日期，非实时补录), lab, note, created_by, created_at`；`fta_sample` 幂等加列 `seq_batch_id`（一个样品同一时间只属一个送测批次，重新送测=改列+审计留痕，轻量关联不建流转表）与 `result_file_path`（测序实验室返回的结果文件下载到本机后的保存路径，独立列）。
- **新路由**（`server/src/routes/fta.js`，写 canEdit / 读 authMiddleware，全部 writeAudit）：①`POST /api/fta/seq-batches`：batch_no 留空自动生成（`SEQ-2026-001`，复用 `fta_no_counter`，scope=`SEQ-<年>`，年取送测业务日期，留空落当年；手填号占用时自动编号跳过不撞车；手填须唯一）；②`GET /api/fta/seq-batches`：列表带每批样品数，q 搜批次号/实验室；③`GET /api/fta/seq-batches/:id`：详情含样品清单（样品号/国别/寄主/送测阶段/结果状态/已绑结果文件路径），不存在 404；④`POST /api/fta/seq-batches/:id/samples`：样品入批，ids 去重 ≤500、不存在 id 400；**覆盖语义**——已属其他批的样品直接改挂本批，响应报 `moved`（原批次号），审计 `SEQ_BATCH_ADD` 记 `moved_from`；⑤`DELETE /api/fta/seq-batches/:id/samples`：移出批次，仅对属本批样品生效，属其他批/无批的进 `ignored` 回报，不存在 id 400，审计 `SEQ_BATCH_REMOVE`；⑥`POST /api/fta/seq-batches/:id/results`：结果文件路径整批绑定（ids 省略=全批，指定 ids 时限本批样品，空批 400），审计 `SEQ_RESULTS_BIND` 记路径与样品清单。
- **样品 PATCH 白名单扩列**（`PATCH /api/fta/samples/:id`）：加入 `seq_batch_id`（非空须为真实批次，null/空=移出批次）与 `result_file_path`（≤500 字符，空串=清除）——单样品改绑批次/结果文件走既有接口。
- **前端「送测」页**（`client/src/pages/fta/SeqBatches.tsx` 新；FTA 页签顺序 batches/registry/sampling/ssr/**seq**/samples/dna/import）：批次列表（批次号/送测日期/实验室/样品数/备注，搜索，空态给「新建批次→样品页勾选入批」引导）+ 新建批次弹层（批次号留空自动生成、送测日期默认今天、实验室/备注可选，每个字段白话说明）+ 批次详情抽屉（批次信息、整批绑定结果文件路径、搜样品加候选 chips 入批、样品清单含结果文件路径与「绑路径/改路径/移出」）；写按钮按角色隐藏（admin/editor，后端 403 兜底）。
- **样品页增强**（`client/src/pages/fta/Samples.tsx`）：批量条新增「送测」按钮（editor/admin，紧邻「入 DNA 盒」）→ 弹层选批次（送测日期+已有样品数）确认入批，无批次时空态引导先建批；详情抽屉新增「送测批次 / 结果文件路径」只读展示（批次被删提示「批次已删除」，编辑引导到送测页，避免抽屉过挤）。
- 测试 `server/test/fta-seq-batch.test.js`（新，9 例）：自动编号递增/年取业务日期/跨年独立计数、手填唯一+自动编号跳过手填占用、列表带样品数+详情清单+404、入批 ids 校验（空/不存在/去重）、覆盖语义（改挂+审计 moved_from）、移出（属他批/无批 ignored+不存在 400）、PATCH 绑/清路径与批次存在校验、整批绑定（全批/子集/非本批 400/空批 400）、权限 operator/viewer 403 未登录 401。

### 变更 Changed: FTA 管理页签由 7 个变 8 个（「送测」插在「SSR 结果」之后——送测页登记结果文件路径、SSR 结果页消费这些文件导入数据，两环节相邻切换最短）；样品详情抽屉多一块只读展示（送测批次/结果文件路径）

### 修复 Fixed: 无

### 待办 TODO: F7 归档盒可视化 → F8 库存采购统计，见 `docs/plans/2026-11-11-FTA工作流升级-F1-F8.md`

---

## [1.9.0] - 2026-11-12
### 新增 Added: DNA 96 孔盒（FTA 卡工作流升级 F5）
- **共享服务** `server/src/services/fta-dna.js`（新）：`parseWell/wellKey/sortSlots`（孔名 `A1..H12` 按行列序排序，A2 在 A10 前；兼容非 8×12 盒与多字母行）、`ftaBySlot(slotIds)`（slotId→样品占用映射，同孔多样品按 `updated_at` 取最新一条）、`tubeOccupiedSlots`（在存冻存管占用的孔集合）、`dnaBoxStats(boxId)`（容量/已用=FTA∪管/空孔/fta_used/tube_used/ftaMap/tubeSet）、`nodePath`（设备 / 层 / 盒 / 孔 完整路径）。复用 storage_node 既有树与 `ensureSlots` 命名规则，不加表不加列（`fta_sample.dna_location_node_id` 已存在）。
- **新路由**（`server/src/routes/fta.js`）：①`POST /api/fta/samples/batch-dna-load`（editor/admin）：body `{ ids, box_node_id, start_well? }`。校验：ids 非空去重 ≤96、样品须存在、盒须 kind='box'、盒须已生成孔位、空孔不足 400 中文报「还差几个孔」、start_well 须为盒内孔名（大小写不敏感）。分配：默认从盒首孔起按行列序扫描，被占孔（已有 DNA 或在存冻存管）跳过记入 `skipped_wells` 继续找下一个空孔，不报错；`tx()` 内写 `dna_location_node_id` + `updated_at`，审计 `fta_sample / batch-dna-load:<盒> / BATCH_DNA_LOAD`（after 含盒名与孔位映射）。响应 `{ loaded:[{sample_id,sample_no,well}], box:{node_id,title}, skipped_wells }`。非实时补录：不强制「提取完成才能入盒」。②`GET /api/fta/dna-boxes`（登录即可）：全部 kind='box' 节点 `{node_id,name,title,capacity,used,free,fta_used,tube_used}`——含空盒（空盒才可作为入盒目标）。③`GET /api/fta/dna-boxes/:nodeId`：96 孔网格 `{box,capacity,used,free,fta_used,tube_used,rows,cols,cells:[{slot_id,well,sample:{sample_id,sample_no,result_status}|null,tube}]}`；rows/cols 由孔名解析（非规则命名 null，前端流式排）。
- **样品接口增强**：列表 JOIN 存储节点带 `dna_well/dna_box/dna_box_id` 列数据；详情返回 `dna_location:{node_id,well,path}`（如 `货架A / 层2 / 盒DNA-01 / B3`）。
- **存储视图兼容（只加字段，不动既有行为）**：`/api/locations/:id/grid` 层/盒占用统计 occupied=管∪DNA；无冻存管的孔位 `occupancy` 新增 `kind:'fta_dna'` + `sampleId/sample_no/result_status`（有管仍以管为准，管优先）；`/api/storage/overview` 盒 `occupied` 计入 DNA 占用。
- **前端样品页**（`client/src/pages/fta/Samples.tsx`）：列表新增「孔位」列（tooltip 显示 盒/孔）；批量条新增「入 DNA 盒」按钮（editor/admin 可见，operator 403 由后端兜底）→ 弹层：盒下拉（名称+所在设备/层+剩 N 孔，默认选装得下的盒）、起始孔可不填（placeholder 显示当前第一个空孔）、确认前预览「将入盒 N 个样品，从 X 孔起」+ 该盒占用/空孔统计、空孔不足红字提示且确认键不可点；每个控件带一行白话说明（零基础红线）；成功 toast 报孔位清单与自动跳过的孔。
- **前端 DNA 盒页**（`client/src/pages/fta/DnaBoxes.tsx` 新，FTA 管理页签顺序 batches/registry/sampling/ssr/samples/**dna**/import）：选盒 → 孔位热力图（绿=已放 DNA、琥珀=冻存管占用、灰=空孔；复用 theme.css 的 `.well` 类与 Locations 页 layoutCells 规则，非规则命名盒流式排）；点 DNA 孔出抽屉看样品（样品号/结果状态/寄主品种/采样人/采集日期）并可一键跳样品列表；无盒/无孔位空态给「建设备→建盒→填行列数（如 8×12）」下一步引导。
- **存储等距 3D 视图**（`client/src/pages/operator/StorageOverview.tsx`）：FTA DNA 占用的孔计入占用并 tooltip 显示样品号+结果状态（点孔抽屉仍仅对菌株生效，FTA 孔点击不跳转）。
- 测试 `server/test/fta-dna-load.test.js`（新，9 例）：自动分配 A1.. 连续排+写入+审计、start_well 大小写不敏感+非法起始孔 400、跳过 DNA/冻存管占用孔记 skipped_wells、空孔不足 400 报还差几个且不写库、>96 个 400、ids/盒节点/无孔位盒等校验、operator/viewer 403 未登录 401、dna-boxes 清单与网格排序占用者、详情路径+列表孔位列、locations 网格 FTA 占用与 overview 统计。

### 变更 Changed: 样品列表 10→11 列（+孔位）；详情抽屉「DNA 保存位置」优先用详情接口返回的完整路径（保留原 `/api/locations/:id/path` 兜底）

### 修复 Fixed: 无

### 待办 TODO: F6 送测批次 + 结果文件 → F7 归档盒可视化 → F8 库存采购统计，见 `docs/plans/2026-11-11-FTA工作流升级-F1-F8.md`

---

## [1.8.1] - 2026-11-12
### 修复 Fixed
- **手动编辑基因型不落库**（F1 既有 bug）：`PATCH /api/fta/samples/:id` 的字段白名单缺 `genotype_json`——前端一直把 `genotype` 发给后端、后端也正确转成了 `genotype_json`，但白名单过滤把它丢掉，导致「样品」页手动改基因型只有结果状态存进去。已把 `genotype_json` 加入白名单（转换仍走 `normalizeSample`，伪值不直拼）。
- **Z_Failed 等分析师命名变体判定**：`mapPseudoGenotype` 增加 `/fail/i` 规则——`Z_Failed / Z-Failed / zfailed` 等（不同分析人员的写法差异）一律按检测失败处理：进 `result_status=Failed`、不占 `genotype_json`，等位数据照记（0=无峰保留）。SSR 导入与手动编辑两条路径一致生效。存量库检查：0 条 fail 变体基因型，无需数据清洗。

### 新增 Added
- 样品详情抽屉新增**等位数据（SSR · 只读）**展示：导入自动记录的各位点峰位明细（0=无峰）此前无处可看，现以位点 chips 呈现，确保每个样品的基因型数据可查可核。

---

## [1.8.0] - 2026-11-12
### 新增 Added: SSR 结果 xlsx 自动导入（FTA 卡工作流升级 F4）
- **解析服务** `server/src/services/fta-ssr-import.js`（新）：`parseSsr` 稀疏取格解析首个工作表 → 自适应识别列与位点——表头行按 `/sample\s*name/i`（兜底 `/genotype/i`，再兜底前 5 行非空格最多行）定位；样品列模糊匹配失败回退第 1 列并在 identity 标 `sample_col_fallback`；基因型列按 `/genotype/i`（真实表列名「Genotype 」尾带空格已 trim）；**双行表头**探测：表头下一行 identity 两列为空且后续列值同值连续成组覆盖过半 → 第 2 行位点行，连续同名列合成一组（真实 12 位点 × 3 等位）；**单行表头**按列名去尾部序号（`Pi02_1 / Pi02-1 / Pi02 1`）分组且 ≥2 列才认位点（孤立 Note/备注列不算）；等位值数值化原样保留（0=无峰不丢，空格→null）；探测失败抛错挂 `e.headers`（detected headers）。`normalizeNo` 归一匹配（`BD202401` ≡ `BD-2024-01`）；基因型一律走 `normalizeSample()`（`Failed`/`存疑` 入 `result_status` 不入 `genotype_json`；并补上组合映射：仅 `chk` 的行结果状态判「对照」——`normalizeSample` 的状态回写只覆盖 Failed/存疑，chk 会被默认「成功」盖掉）；**表内基因型为空的行不计划基因型写入（overwrite 也不拿空值抹掉系统已有基因型）**。`decideWrites`（预览/确认共用，所见即所写）：genotype 块（`genotype_json`+`result_status` 同写）fill_blank 条件=现值空/'[]' 或现结果「未结果」，alleles fill_blank 条件=现 `alleles_json` 空；overwrite 无条件；与现值相同的字段不列不写。
- **两阶段**：`analyzeSsr`（解析+匹配+逐行写入计划，matched 带内部字段 `_genotype`/`_alleles_json`，回传前端剥掉）→ 归档 `fta_import`（kind='ssr'，成功与解析失败都归档，失败 note='parse_failed'）→ `confirmSsr`（按归档文件**重新分析**、override 与预览一致、tx 内逐样品重读现值写入；同一样品被多行命中预览标 `duplicates`、确认按行序后行覆盖前行，updated 按「确实写入了字段的样品」计）。
- **新路由**（`server/src/routes/fta.js`，editor/admin）：`POST /api/fta/ssr-import`（multipart `file`+`mode`+可选 `override`；解析失败 422 返回 `{ import_id, error, headers, mode, override }` 供前端手动指定列，文件损坏/无表头 400，非法 mode/override 400）、`POST /api/fta/ssr-import/:id/confirm`（确认才写入；`fta_ssr_import` 写审计；meta 追加 confirmed_at/mode/updated；override 缺省回落档案 meta）。响应含 `headers/total_rows/identity/matched/unmatched/genotype_dist`。
- **前端**：FTA 管理新增「SSR 结果」页签（`client/src/pages/fta/SsrImport.tsx` 新，`FtaHub.tsx` 页签顺序 batches/registry/sampling/**ssr**/samples/import）——三段式上传→识别结果→确认写入；multipart 裸 `fetch`+`FormData`；422 面板展示系统读到的表头 + 「样品编号列/基因型列」两个下拉手动指定后重传（同一文件+override；切模式自动重传也保留 override）；预览显示身份识别（列名/位点分组方式/位点清单）、基因型分布 chips、逐行基因型「旧→新」+ 结果状态、等位组摘要（最多 3 个位点再「…等 N 个位点」，0=无峰照原样）、表内重复行徽标（后行覆盖）、未匹配行清单；每个区块中文白话说明，颜色只用 theme.css 令牌。
- 测试 `server/test/fta-ssr-import.test.js`（新，10 例，SheetJS 现场造 xlsx）：双行表头 12×3 成组（Genotype 尾空格 trim、0=无峰保留、Excel 行号）、单行表头前缀分组（孤立 Note 列排除）、无连字符直配预览（未确认前样品不动）、两阶段确认写入+审计+档案 meta、fill_blank 不覆盖已有基因型（只补空 alleles）vs overwrite 无条件（与现值相同的字段不列）、伪基因型映射（Failed/存疑/chk→对照/真基因型）、重复行后行覆盖且 updated 按样品计、未匹配行不阻断其他行、422+override 回落 meta、路由边界与 operator 403。真实样例只读冒烟：`Zhenxin_2024_SSR_results.xlsx` 识别 Sample Name(第2列)/Genotype(第7列)、12 位点 × 3 等位、169 数据行（EU_13_A2×154、KR_1_A1×1、Z_Failed×14），登记 5 个样品后无连字符编号直配 5 行；`24VN.xlsx`（无 Sample File 列）同样正确识别。

### 变更 Changed: 无

### 修复 Fixed: 无

### 待办 TODO: F5 DNA 96 孔盒 → F6 送测批次 + 结果文件 → F7 归档盒可视化 → F8 库存采购统计，见 `docs/plans/2026-11-11-FTA工作流升级-F1-F8.md`；范围外发现待确认：样品编辑接口 `PATCH /api/fta/samples/:id` 的字段白名单缺 `genotype_json`——「样品」页编辑基因型提交 `{ genotype }` 后 result_status 会更新但 genotype_json 不落库（F1 既有问题，本次未动）。

---

## [1.7.0] - 2026-11-12
### 新增 Added: FTA 阶段流转 + 样品时间线（FTA 卡工作流升级 F3）
- **批量阶段更新接口** `POST /api/fta/samples/batch-stage`（`server/src/routes/fta.js`，editor/admin）：body `{ ids: string[], stage: 'extract'|'pcr'|'seq', status, date?, operator? }`。校验：ids 非空数组（去重、去空、≤500）、stage 只能是 extract（提取）/pcr/seq、status 必填 ≤20 字符、date 须 `YYYY-MM-DD`（可空）、operator ≤50 字符；400 均中文报错。阶段→列映射走固定白名单（extract→`extract_status/date/operator`，pcr→`pcr_status/date`，seq→`seq_status/date`，**pcr/seq 无操作人列，传入 operator 忽略**，不建新列）。`tx()` 事务内逐 id `UPDATE fta_sample`（date 为 null 时只更新状态列——该阶段日期列与操作人列保持原值；status 恒更新；`updated_at` 刷新），`updated` 取各语句 changes 之和；写一条审计 `fta_sample / batch-stage:<stage> / BATCH_STAGE`（pcr/seq 的 after 不含 operator 字段）。响应 `{ updated, ids }`。
- **样品详情接口增强** `GET /api/fta/samples/:id`：样品挂卡时 JOIN `fta_card` 带回 `card: { card_no, return_date } | null`（散样 null）——供时间线「收样」一环取卡片回收日期；原行字段原样展开，现有调用方（Samples 抽屉、Isolates 来源样品、既有测试）不受影响。
- **前端样品列表**（`client/src/pages/fta/Samples.tsx`）：①每行新增单一「进度」列——四个节点（提取→PCR→测序→结果）小圆点连线 + 中文文字（已出结果/已到 PCR/待出结果/提取失败/进行中/未开始），**推算规则**：结果已出（成功/Failed/存疑）=已出结果（四点全绿）；某阶段进行中/失败=停在该步（黄/红）；否则=最远已完成阶段的下一步；全空=未开始——历史老样品没补过阶段状态、日期全空也能由结果正确显示走到哪一步（用户反馈修订：不要三个独立状态胶囊，要一眼看到进行到哪步；日期非必填，系统不强制时间）；②列表加复选框（表头全选/取消本页，翻页/改筛选自动清空勾选），选中 >0 时顶部出现批量更新条——阶段三段单选、状态下拉（未开始/进行中/完成）、业务日期（默认今天、可改、可「清空」=只改状态不动日期）、操作人（默认当前登录用户 display_name，可改可空；PCR/测序阶段隐藏输入框并注明「该阶段不记操作人」），提交调批量接口，成功 toast「已更新 N 个样品」并刷新列表；批量条每个控件带一行白话说明（零基础红线）。
- **样品详情抽屉时间线**：五阶段竖向时间线（收样→提取→PCR→测序→结果）置于抽屉顶部，绑定当前草稿实时预览——收样=卡片 return_date（散样显示「散样 / 未知」，有卡无日期显示「未记录日期」）并附卡号；提取=日期+操作人+状态；PCR/测序=日期+状态；结果=result_status（成功绿/Failed 红/存疑 warn/未结果灰）+ 基因型。与列表同一推算：历史样品结果已出但阶段未补状态 → 该阶段显示「完成（历史）」（仅显示推算，不写库）；无日期显示「未记录日期（可后补）」；颜色全部走 theme.css 令牌（`--ok/--warn/--danger/--border` 等），不硬编码。
- 测试 `server/test/fta-batch-stage.test.js`（新，5 例）：extract 批量 3 样品三列齐写逐样品回读、pcr/seq 映射与 operator 忽略、审计三条齐查（含 pcr 不记 operator）、date 为 null 日期与操作人列保持原值（空串等价 null）、非法 stage/空 ids/>500/坏日期/超长状态 400、ids 自动去重、operator 与 viewer 均 403、GET samples/:id 挂卡返回 card 而散样 card=null。版本号 `client/src/version.ts` / `client/package.json` → 1.7.0；`server npm test` 82 例全过（原 77 + 新增 5）、`npm run build` 与 `npx tsc --noEmit` 通过。

### 变更 Changed: 样品列表表格由 8 列增至 10 列（复选框列 + 阶段徽标列），空态 colSpan 同步调整

### 修复 Fixed: 无

### 待办 TODO: F4 SSR 结果 xlsx 自动导入 → F5 DNA 96 孔盒 → F6 送测批次 + 结果文件 → F7 归档盒可视化 → F8 库存采购统计，见 `docs/plans/2026-11-11-FTA工作流升级-F1-F8.md`

---

## [1.6.0] - 2026-11-12
### 新增 Added: FTA 采样信息表导入（AsiaBlight Sampling Form，FTA 卡工作流升级 F2）
- **解析服务** `server/src/services/fta-sampling-import.js`（新）：`parseWorkbook` 稀疏取格解析（只遍历 worksheet 实际存在的 cell，泰国表拖满 104 万格式化空行天然过滤）→ 按内容定位「FTA Card No.」列名行 → 跳过类型串行（integer/text/string[100]…，仅一次）与 example 示例行（不丹式文件无 example 行也正确）；cell 原值类型保留（数字不转字符串，整行存档无损）。`detectIdentity` 身份检测：逐列把非空值经 `normalizeNo` 归一后与系统样品号/卡号集合比对，命中比例 ≥60% 认定；**卡号=该卡首样品号（存量惯例）导致样品号列里的卡首号同时命中两集合**——列内存在「只中样品号」的值判样品号直配，全部命中值同时是卡号判按卡对齐（整卡下发）；表内卡号是纯序号（1,2,3…）或 10 位时间戳（不丹式）时命中 0 → 判 needs_prep **不猜**。
- **三种结果**：①样品编号直配（逐行对齐）；②系统卡号列（信息下发给该卡上全部样品，按 well_no 序展开）；③needs_prep 返回 422 + 中文提示 + 「表内 FTA Card No. ↔ 系统现有卡号（同国同年，行内众数，查空放宽仅同年/仅同年再仅同国，各截 200）」对照清单，不写任何样品。
- **字段映射**：Collection year/month/day → `collect_year/collect_month/collect_day`、Host 小写规整（potato/tomato）、Cultivar→`variety`、Collector→`sampler`、Location→`nearby_town`、Latitude/Longitude 数值化（非法留空）、Country→`country`（alpha-3 归一 BTN→BT、THA→TH 并在响应报告 `country_map`，无法归一保留原值并在 `country_unknown` 列出）、表内 FTA Card No. 原值→`old_card_no` 对照；**整行 21 列原值 + 前置处理加的编号列无损存入 `fta_sample.sampling_json`**（合并保留既有键）。
- **写入模式**：`fill_blank` 仅补空（默认，已有非空值跳过并在预览/结果中列出 `skipped_existing`）与 `overwrite` 覆盖；与现值相同的字段不列不写。确认时按归档文件**重新分析**（不存 plan，以确认时点库状态为准），事务内逐行重读现值、行序应用（同一样品被多行命中时后行接续前行结果）；写入只走 `WRITE_COLS`∩表内提供列，绝不碰 `genotype_json`/`result_status`。
- **新路由**（`server/src/routes/fta.js`）：`POST /api/fta/sampling-import`（editor/admin，multipart，解析+预览不写样；needs_prep 也归档留痕）、`POST /api/fta/sampling-import/:id/confirm`（editor/admin，确认才写入，`fta_sampling_import` 写审计、meta 追加 confirmed_at/mode/updated；未确认绝不写样品）、`GET /api/fta/imports`（登录即可，导入档案列表）。文件归档 `uploads/`（`PLB_DATA_DIR` 可重定向，测试用）+ `fta_import` 档案（kind='sampling'）。
- **前端**：FTA 管理新增「采样信息」页签（`client/src/pages/fta/SamplingImport.tsx` 新，`FtaHub.tsx` 页签顺序 batches/registry/sampling/samples/import）——multipart 裸 `fetch`+`FormData`（绕开 `api()` JSON Content-Type 的坑）；上传→识别结果→确认写入三段式，每区块中文白话说明；422 needs_prep 显著红条提示前置处理并展示对照清单；写入模式单选（仅补空默认/覆盖，切换后自动用同文件重新解析保证预览与写入一致）；匹配表逐字段「旧→新」对照、未匹配行、国家归一 chips、确认后明细（更新字段/仅补空跳过/归档信息）。
- 测试 `server/test/fta-sampling-import.test.js`（新，11 例）：SheetJS 现场生成 xlsx（不依赖 OneDrive 真实样例），覆盖解析（3 行表头两种变体/空行过滤/尾空格列名 trim）、身份检测（直配/卡对齐/纯序号与时间戳 needs_prep/比例不足不猜）、直配全流程（未确认前样品不变→确认后写入+全行存档）、按卡对齐整卡下发、BTN→BT、needs_prep 对照清单与归档、fill_blank vs overwrite、路由边界（坏文件/无文件/非法 mode/404）、operator 403。版本号 → 1.6.0；`server npm test` 77 例全过（原 66+新增 11）、`npm run build` 与 `npx tsc --noEmit` 通过；真实样例只读冒烟：泰国表（sheet `NewLateBlightSample_Thailand`，!ref A1:U1048560）识别 10 数据行、needs_prep（纯序号 1..10）；不丹表（无 example 行）识别 10 数据行、needs_prep（时间戳卡号）。

### 变更 Changed: 无

### 修复 Fixed: 无

### 待办 TODO: F3 阶段流转 → F4 SSR 结果导入 → F5 DNA 孔盒 → F6 送测批次 → F7 归档盒可视化 → F8 库存统计，见 `docs/plans/2026-11-11-FTA工作流升级-F1-F8.md`

---

## [1.5.0] - 2026-11-11
### 新增 Added: FTA 编号引擎 + 收样登记（FTA 卡工作流升级 F1）
- **编号引擎** `server/src/services/fta-numbering.js`（新）：通用格式 `{国家码}-{YYYY}-{序号}`（序号从 01 起两位补零，满 99 自然进位三位）；中国特例 `CN-YYYY-{GB省码2位}{省内序号}`（`CN-2019-5320` = 云南省 20 号），内置 31 省省名→GB/T 2260 两位码映射表（不动字典）。`parseSampleNo` 解析 / `normalizeNo` 归一化（去 `- 空格 _ .` 转大写，供 F2/F4 导入匹配复用）/ `allocateMany` 事务内批量分配 / `previewAllocation` 只算不写 / `seedCounters` 存量播种（`INSERT OR IGNORE`，已分配计数器绝不回退）。
- **数据库**（幂等迁移）：新表 `fta_no_counter`（scope 计数器）、`fta_import`（导入档案，F2/F4 用）；`fta_sample` 幂等加列 `alleles_json`、`sampling_json`；`fta_card` 幂等加列 `return_id`。
- **一次性脏数据清洗**：`fta_sample.sample_no` / `fta_card.card_no` 首尾不可见字符（\t\n\r 空格）trim，清洗在计数器播种之前；trim 后与其他记录冲突的整组跳过并 console.warn 记录。
- **新路由**：`GET /api/fta/numbering/preview`（登录即可，编号预览不落库）、`POST /api/fta/registries`（editor/admin）——事务内总是建一条 `fta_return` 收样流水（quantity=卡片数）+ 按量建卡（卡号=该卡首样品号，`sample_year`/`return_date`/`return_id` 齐全）+ 每卡 `sample_count` 个样品（`well_no` 1..n，CN 省份存「码 省名」如「53 云南省」），`fta_registry` 写审计。operator/viewer 403。
- **前端**：FTA 管理新增「收样登记」页签（`client/src/pages/fta/RegistryNew.tsx` 新，`FtaHub.tsx` 加页签并支持 `#/fta?tab=` 深链）——每个字段带中文白话说明；省份仅国家=中国时出现；「预览编号」显示首/末卡号、样品总数与可折叠完整编号列表（表单改动自动失效），「确认登记」成功页列出全部新编号并跳样品列表。
- 版本号 `client/src/version.ts` / `client/package.json` → 1.5.0。`server npm test` 59+新增全过、`npm run build` 与 `npx tsc --noEmit` 通过；生产库副本迁移验证：8 条带换行符样品编号被 trim，计数器按存量播种（CN-2019-53 → 5321 等）。

### 变更 Changed: 无

### 修复 Fixed: 清洗 8 条带换行符的样品编号（尾部 `\n`，trim 前查重、无冲突）

### 待办 TODO: F2 采样信息表导入 → F3 阶段流转 → F4 SSR 结果导入 → F5 DNA 孔盒 → F6 送测批次 → F7 归档盒可视化 → F8 库存统计，见 `docs/plans/2026-11-11-FTA工作流升级-F1-F8.md`

---

## [1.4.1] - 2026-10-20
### 新增 Added: 一键启动(双击脚本+桌面快捷方式) + 单端口 HTTPS(8443) 托管前端/接口/WS + 设置内访问地址与二维码
- 后端 `server/src/services/tls.js`（新）：`ensureCerts()` 首次生成自签名证书并落盘到 `server/data/certs/plb-key.pem` / `plb-cert.pem`（CN=CCCAP-PLB，3650 天，2048 位；目录在 gitignore 的 `data/` 内）；`lanIp()` 取第一个非内部 IPv4。
- 后端 `server/src/index.js`：env `PLB_HTTPS` 置位时以 **HTTPS** 启动、端口默认 **8443**（否则维持 `http` / 7801）；依赖新增 `selfsigned`。
  - **单端口托管前端**：存在 `client/dist` 时用 `@fastify/static` 托管 SPA（绝对根），并注册 `setNotFoundHandler` 做 SPA 回退——`/api`、`/ws` 前缀返回 404 JSON，其余未命中路径回退 `index.html`；静态资源在 API 路由之后注册，WebSocket 路由不受影响。
  - 新增 `GET /api/access-info`（登录后，`authMiddleware`）：`{ lanUrl, localUrl, port, https, qrDataUrl }`；`qrDataUrl` 为局域网地址二维码（`bwip-js` 生成，内联 base64 PNG，规避图片请求无法携带 Bearer 的问题）。启动日志打印 `https://localhost:<port>` 与局域网地址。
- 启动器（仓库根，Windows）：`启动系统.bat`（首次自动 `npm install` + 构建前端，最小化窗口启动服务器，5 秒后自动开浏览器）、`更新前端并构建.bat`、`首次放行防火墙.bat`（`netsh` 放行入站 TCP 8443，需管理员）、`创建桌面快捷方式.bat`（PowerShell 生成桌面「CCCAP 晚疫病菌平台.lnk」）；附 `启动说明.md`。
- 前端 `client/src/pages/settings/Basic.tsx`：新增「**访问地址与手机**」区块——读取 `/api/access-info`，展示局域网地址（手机用）与本机地址（各带复制按钮）+ 扫码二维码 `<img src={qrDataUrl}>` + 提示文案；带「刷新」按钮。
- 版本号 `client/src/version.ts` / `client/package.json` → 1.4.1。`server npm test` 59 项通过、`npm run build` 与 `npx tsc --noEmit` 通过；生产 HTTPS 冒烟（`PLB_HTTPS=1 PLB_PORT=8443`）`/api/health`、`/` 均 200。

---

## [1.4.0] - 2026-10-19
### 新增 Added: 手机/掌上响应式适配(底部导航/全屏弹窗/触控/表格滚动) + 局域网 HTTPS 启动(手机摄像头扫码)
- 前端 `client/src/styles/theme.css`：新增响应式适配层（平板 `≤900px`、手机 `≤640px`），桌面 `>900px` 布局不变——
  - **导航**：手机端 `.shell` 转纵向堆叠，`.navrail` 变为**固定底部横向导航条**（`position:fixed; bottom:0; left/right:0; flex-row; overflow-x:auto; padding + env(safe-area-inset-bottom)`）；`.navlink` 变为「图标在上、文字在下」的紧凑项（10.5px），隐藏 `.brand` / `.nav-meta` / `.navsection`；`.main` 增加底部留白（含安全区）避免内容被遮挡。
  - **页头/顶栏**：`.main` 内边距收窄（平板 `--sp-4`、手机 `--sp-3`）；`.page-title` 降为 `--fs-2xl`；`.page-head` 动作换行到标题下方并在手机上整宽；顶栏与用户 chip 紧凑化。
  - **触控**：手机端 `.btn` 最小高度 42px、`.input/.select` 最小高度 42px 且字号 16px（避免 iOS 聚焦缩放）、工具栏换行、图标按钮保留 ≥40px 点击区。
  - **卡片/网格**：手机端 `.card-pad` 内边距 `--sp-4`、统计大数字降为 28px、区块间距收紧。
  - **弹窗/抽屉全屏**：`components/ui.tsx` 的 Modal/Drawer 面板新增 `.modal-panel` / `.drawer-panel` 类；手机端覆盖为 `width:100vw; height:100dvh; max-height:none; border-radius:0`（模态与抽屉均全屏）。
  - **表格横向滚动**：手机端 `.table{min-width:640px}` 并在所在卡片内横向滚动（`.card:has(> table.table){overflow-x:auto}`），避免列被挤压。
  - **3D 存储视图**：手机端 `.iso-grid` 卡片最小宽度减小、`.iso3d-front` 内边距收紧、`.iso-scene` 允许横向滚动，等距场景与卡片随屏缩放。
  - 其它：`.toaster` 手机端贴底并避开底部导航；`.iso-scene` 等使用 `100dvh` / `env(safe-area-inset-*)` 兼顾刘海屏与安全区。
- 前端 `client/vite.https.config.ts`（新）+ 依赖 `@vitejs/plugin-basic-ssl`（devDependency，v1.x 兼容 Vite 5）：局域网 **HTTPS 开发**配置，`basicSsl()` 自签名证书 + `server.host:true`，保留 `/api` 与 `/ws` 到 `http://localhost:7801` 的代理。`package.json` 新增脚本 `dev:https`。原 `dev`（http://localhost:5173）保持不变。
  - **如何运行（手机摄像头扫码）**：`cd client && npm run dev:https`，手机打开 `https://<PC局域网IP>:5173`，接受自签名证书告警后即可用摄像头扫码（`getUserMedia` 需要安全上下文，HTTP 下摄像头不可用）；API 经代理转发到后端。生产环境需自行配置正式 HTTPS。
- 版本号 `client/src/version.ts` / `client/package.json` → 1.4.0。`npm run build` 与 `npx tsc --noEmit` 均通过。

---

## [1.3.3] - 2026-10-19
### 新增 Added: 冻存盒容量(行×列)可手动设+孔位生成; 培养箱层数+双开门左右; 盒子可移动到层/侧; 3D适配层/侧
- 存储模型：`storage_node` 新增 `kind='level'`（层/侧），位于设备与冻存盒之间；层节点 `meta_json {level, side:'L'|'R'|null}`，冻存盒 `meta_json {rows, cols}`。旧结构（盒直接挂设备/根）保持兼容。
- 后端 `server/src/routes/locations.js`：新增 `PATCH /api/locations/:id`（`[authMiddleware, canEdit]`）——更新 名称/编码/元数据（meta 与既有合并）/父节点（支持**移动**，校验目标存在、禁止移动到自身或其后代）；盒改行列或显式 `generate_slots` 时**幂等**补齐 `A1..` 孔位（跳过已存在的名字，不删除任何孔位）。
- 后端：新增 `POST /api/locations/:id/levels`（canEdit）——按 `count` 生成层节点；双开门则每层左右两侧（`1层·左`/`L1`、`1层·右`/`R1`，meta `{level,side}`），单门则每层一个（`1层`/`1F`，side null）；按 层+侧 幂等跳过。返回 `{created}`。
- 后端 `GET /api/locations/:id/grid`：通用化瓦片占用统计——设备下为 `level` 子节点时返回层瓦片；层节点返回其盒瓦片；层瓦片的 `occupied/total` 统计其后代盒孔位的管数。
- 后端 `server/src/routes/storage.js`：`GET /api/storage/overview` 多遍历一层——设备 boxes = 直接盒 + 各层下盒（每盒带 `level` 标签），并新增 `levels` 分组；旧结构不变，3D 消费者仍可取到全部盒。
- 前端 `client/src/pages/isolate/Locations.tsx`：设备页新增「设置层数/双开门」弹窗（层数 + 双开门）→ `POST /levels`；冻存盒页新增「容量/孔位」弹窗（行×列，保存并生成 / 仅补齐）与「移动到…」弹窗（选设备或层/侧，`PATCH parent_id`）；新建弹窗支持在层下建盒并填行列自动生成孔位；盒瓦片显示「容量 8×12」与占用。
- 前端 `client/src/pages/operator/StorageOverview.tsx`：3D 视图新增「层/侧」层级与面包屑段——培养箱 → 层/侧（瓦片，聚合盒占用）→ 冻存盒 → 井格；盒直接挂设备的旧结构行为不变。
- 测试 `server/test/storage-config.test.js`（新，6 例）：PATCH 行列+generate_slots 生成 6 孔且幂等；双开门 levels=4 且幂等；单门 levels 侧为 null/`nF`；移动盒到层下并拒绝自身/下级；grid 层瓦片；overview 层下盒并入且带 level 标签。`npm test` 全绿（59）。

---

## [1.3.2] - 2026-10-19
### 新增 Added: 阈值/提醒规则管理(管理员增改删周期) + 字典操作类型/巡检问题说明
- 前端 `client/src/pages/settings/Thresholds.tsx`（新）：系统设置新增「阈值规则」标签页——表格展示 规则(key) / 名称 / 周期(天) / 参考(ref) / 启用 / 操作；「新增规则」与行内「编辑」共用弹窗，字段 key(text，编辑时锁定) / 名称(label_zh) / 周期(days，正整数) / 参考(ref，可选) / 启用(开·关)；保存走 `POST /api/thresholds`（新增）与 `PUT /api/thresholds/:id`（编辑）→ toast + 刷新；删除经 `window.confirm` 后 `DELETE /api/thresholds/:id`。读 `GET /api/thresholds`（`{rows}`）。
- 前端 `client/src/pages/settings/Thresholds.tsx`：已知 key 显示友好副标题（tube.water=水介质冻存管周期、plate.check=转板后须检查、activate.to_tube=活化后须转管、tube.ln2=液氮管周期），同时允许任意新 key；页内说明「到期/超期会向操作员与管理员发送消息（消息中心）」。
- 前端 `client/src/pages/Settings.tsx`：新增「阈值规则」标签（用户管理 / AI 接入 / 阈值规则 / 基本设置 / 帮助说明），整页仍为管理员专属。
- 前端 `client/src/pages/Dict.tsx`：`GROUP_ZH` 增补 `op_type`→操作类型、`inspect_issue`→巡检问题；副标题说明二者用于管理员增删操作员工作流下拉选项（写入仍为 admin-only）。
- 纯前端改动，无后端变更（`/api/thresholds`、`/api/dict` 已存在）；`npm run build` 与 `tsc --noEmit` 均通过。版本号 `version.ts` / `client/package.json` → 1.3.2。

---

## [1.3.1] - 2026-10-19
### 新增 Added: 存储等距 3D 可视化(培养箱→冻存盒→盒内菌/数量/异常高亮, 操作员与管理员可见)
- 后端 `server/src/routes/locations.js`：盒内孔位网格（`GET /api/locations/:id/grid`，`kind='box'`）的每个 `occupancy` 新增 `abnormal` 布尔——该菌株是否存在未解决的巡检（`SELECT 1 FROM inspection WHERE isolate_id=? AND status='open' LIMIT 1`）。无表结构变更；`isolate_no`/`country` 原有字段保留。
- 前端 `client/src/pages/operator/StorageOverview.tsx`：由 N-F1 的列表改为**两级下钻的等距 3D 视图**（纯 CSS 变换，无 3D 库，离线可用）——
  - **L1 培养箱（设备）**：等距「柜」卡片网格（顶面 `skewX(-45deg)` + 右侧面 `skewY(-45deg)` + 可读正面），显示设备名、盒数、占用/总孔位与进度条；有异常时右上角红点。
  - **L2 冻存盒**：等距盒卡片，显示名称、在存株数、占用/总孔位；异常 `>0` 时红色「异常 N」徽标 + 红色进度条。
  - **L3 盒内孔位**：`rotateX(54deg) rotateZ(-42deg)` 的等距平面（无 perspective = 平行等距投影）渲染 rows×cols 孔位；空=斜纹、在存=accent、临期=warn、逾期=danger、**异常=红色外环**；`title` 悬浮显示 菌株号·状态·异常·国别；点有菌孔位 → Drawer 显示菌株号/国别/介质/状态/最近活化/到期 + 「打开菌株 →」`#/isolate`。
  - 面包屑（培养箱 / 设备 / 盒内）逐级返回；图例（空/在存/临期/逾期/异常）；下钻用 `.fade-up` + `.reveal` 交错动效；空态/加载骨架齐备。
- 前端 `client/src/pages/isolate/Locations.tsx`：管理员「冻存管与位置」页头部新增「3D 存储视图」按钮 → `#/operator/storage`（管理员亦可查看，路由已存在）。
- 前端 `client/src/styles/theme.css`：新增等距 3D 组件样式块 `.iso-grid/.iso3d(-top/-side/-front)/.iso-bar/.iso-crumbs/.iso-scene/.iso-plane/.iso-well`，全部走既有令牌，含 reduced-motion 兼容（沿用全局规则）。
- 版本号前端 `version.ts` / `client/package.json` → 1.3.1。

---

## [1.3.0] - 2026-10-19
### 新增 Added: 操作员极简入口 + 批量补录(一次多株) + 巡检异常上报/解决 + 存储总览(基础)
- 操作员入口 `client/src/pages/operator/OperatorHome.tsx`：登录后极简工作台，两张大卡片「FTA 卡」（→ `#/fta`，只读为主）与「晚疫病菌」（展开功能磁贴：活化 / 转板 / 转冻存管 / 巡检 / 存储查看）；页头显示当前操作员与「今天已完成 N 次补录」。
- 批量补录 `client/src/pages/operator/BatchRecord.tsx`：读地址栏 `?type=activate|plate|tube` 预选操作类型（亦可在下拉中改选，取自字典 `op_type`）；填操作日期、可选介质（`medium`）、转冻存管时可选「目标冻存盒」（`/api/locations` 设备→子盒拉平）；扫码（ScanDialog / 扫码枪）或搜索（`/api/isolates?q=`）把菌株加入去重 chips（一次多株）；提交 `POST /api/work-records` → toast「已记录 N 株（放管 M）」→ 清空选择并刷新「近期工作记录」（日期/操作/株数/操作人）。
- 巡检异常 `client/src/pages/operator/Inspection.tsx`：选检查类别（活化/转板/冻存管）+ 扫码/搜索单选菌株 + 问题下拉（`inspect_issue`）+ 可选备注 → `POST /api/inspections`；下方「未解决异常」表（菌株号/类别/问题/操作人/时间）每行「标记解决」→ `PATCH /api/inspections/:id/resolve`（无 body）后刷新。
- 存储总览 `client/src/pages/operator/StorageOverview.tsx`：`GET /api/storage/overview` 按设备渲染卡片，每盒显示占用/总孔位进度、在存菌数与异常数（>0 红色高亮）；底部占位说明 3D 等距视图将于 N-F2 上线。
- 共用 `client/src/pages/operator/shared.tsx`：`useDict`（字典下拉）、`useIsolateSearch`（输入防抖 + 扫码检索）、`IsoSearchResults` 结果列表，供批量补录与巡检复用。
- 角色感知导航 `client/src/App.tsx`：`operator` 仅显示「工作台 / 消息中心」极简导航（FTA 经工作台入口进入），空 hash 默认落到 `#/operator`；admin/editor 维持原有全功能导航；新增 4 条懒加载路由（`#/operator`、`#/operator/record`、`#/operator/inspection`、`#/operator/storage`，admin 亦可访问）。FTA 模块未改动，操作员在其中的越权写操作由后端返回 403。
- 纯前端改动，无后端变更；`npm run build` 与 `tsc --noEmit` 均通过。

---

## [1.2.0] - 2026-10-19
### 变更 Changed: 前端设计统一精修(页面头部/卡片/表格/空态与骨架/导航与顶栏/字阶节奏/暗色对齐)
- 设计基座 `client/src/styles/theme.css`：新增 `.section-title`/`.subhead`（次级区块头）、`.section-card`（小 eyebrow + 标题 + 右侧动作 + 发丝分隔 + 卡体，含 `--bleed` 整宽表格变体）、`.tabs`/`.tab`（分段标签）、`.skeleton-line`/`.skeleton-card`（形状匹配骨架）、`.empty-state`/`.empty-ico`（圆形图标空态）、`.topbar`/`.user-chip`/`.user-avatar`/`.nav-meta`、`.page-sub`（页头副标题）与 `.table .num`（数值列右对齐）/`.ta-r` 工具类。全部走既有令牌，无硬编码颜色。
- 组件 `client/src/components/ui.tsx`：`PageHeader` 增 `subtitle`；`EmptyState` 增可选 lucide `icon`（柔和圆形 + 标题 + 说明）；新增 `SectionCard`、`SubHeader`、`Tabs`、`SkeletonLines` 原语，供全站统一复用。
- 页面头部统一：`FtaHub`/`IsolateHub`/`AnalyticsHub`/`PrintHub`/`Settings` 由裸 `<h1 className="page-title">` + 按钮行改为 `PageHeader`（eyebrow + Fraunces 标题 + 副标题）+ `Tabs`；`ScanRegister`/`OpLog`/`Dict` 由裸标题 + 行内说明改为 `PageHeader`；`Locations` 改用 `SubHeader`（hub 子内容不再出现第二个大标题）。每页仅保留一个大标题。
- 卡片系统：`Settings/Basic`、`Settings/Help` 的本地 `Section` 收敛为共享 `SectionCard`；`Dashboard` 三张卡片组、`Charts` 图表卡改用 `SectionCard`（统一 eyebrow/标题/右侧动作/发丝分隔）。
- 表格统一：`Batches`/`Samples`/`Isolates`/`Due`/`OpLog`/`PrintCenter`/`Users`/`AiAccess`/`Basic`/`Dict` 的数值/日期列表头与单元格统一加 `.num`（右对齐 + 等宽 tabular），操作列改用 `.ta-r`，去除行内 `textAlign` 与临时宽度。
- 空态与骨架：全站 `EmptyState` 补 lucide 图标并统一版式；`Users`/`AiAccess`/`Dict`/`Basic`/`Messages` 的"一条横杠"骨架改为形状匹配的 `SkeletonLines` / 卡片骨架；`Charts` 图表骨架用 `.skeleton-card`。
- 导航与顶栏：`App.tsx` 侧栏品牌改为「主名 + 副名」块，底部版本号收敛为 `.nav-meta`；顶栏改用 `.topbar`（发丝分隔 + 统一高度），用户区改为 `.user-chip`（头像首字 + 显示名 + 角色）。
- 暗色对齐：新增元素全部使用主题令牌（`--surface-2`/`--accent-soft`/`--text-mute` 等），修正了此前若干行内硬编码观感；标签预览画布/扫码取景框等有意保留的白色/深色不动。
- 纯视觉/结构改动，未触碰任何业务逻辑、数据流与 API 形态；`npm run build` 与 `tsc --noEmit` 均通过。

---

## [1.1.0] - 2026-10-19
### 新增 Added: FTA 发卡批次/样品信息 Excel 导入(含模板) + 打印数据源支持 FTA 样品
- 后端 `server/src/services/fta-import-excel.js`：新增 `applyBatchRow`（按「批次号」upsert `fta_batch`）与 `applySampleRow`（按「样品编号」upsert `fta_sample`）。仅覆盖本次提供且非空的字段，未提供的列保持原值，避免误清空。卡片类型中文名归一（4样品标准卡→`std4` / 2样品迷你卡或裁切卡→`mini2`，其余原样）；国别形如「中国CN」取尾部字母；样品「卡片编号」查 `fta_card` 回填 `card_id`；「基因型」经 `normalizeSample` 处理多值/伪值（Failed/存疑/chk）→ `genotype_json` + `result_status`。复用 `excel-import.js` 的 `importRows` 骨架（原始行留存审计 + 事务逐行处理）。
- 后端 `server/src/routes/excel.js`：`POST /api/excel/import` 扩展支持 `target:'fta_batch'` / `'fta_sample'`（缺关键列返回 400）；`GET /api/excel/template/:target` 增加两目标表头模板（`fta_batch` 14 列、`fta_sample` 18 列）。
- 后端 `server/src/services/label-render.js`：`previewItems(kind, idsCsv)` 新增 `kind:'fta_sample'`——按 id（或最近 3 条）取 `fta_sample`，返回 `sample_no/country/province/host/variety/sampler/collect_year/genotype(文本)/result_status/latitude/longitude`，补 `code=样品号` 与 `card_no`（联 `fta_card`）。`routes/print.js`、`routes/labels.js` 原样透传 kind，无需改动。
- 前端 `client/src/components/ImportModal.tsx`：新增通用 Excel 导入弹窗（选 .xlsx → 客户端解析预览前 5 行 → 下载模板 → 导入并显示 新增/更新·跳过·错误数）。`pages/fta/Batches.tsx` 新增「导入」（target `fta_batch`），`pages/fta/Samples.tsx` 工具栏新增「导入」（target `fta_sample`），导入后刷新列表。
- 前端 `client/src/pages/print/PrintCenter.tsx`：顶部新增「数据源」选择——菌株·培养物(culture) / 菌株·寄主接种(host) / FTA 样品(fta_sample)。选 FTA 样品时记录列表改从 `GET /api/fta/samples?limit=200` 加载（显示 样品号/国别/基因型/结果），预览与打印均以 `kind:'fta_sample'` 提交。
- 测试 `server/test/fta-import-excel.test.js`：批次 upsert（改领用人→更新、未提供字段不变、不重复插入）、样品基因型 `EU_13_A2, Failed` → `result_status=Failed` + `genotype_json=["EU_13_A2"]`、缺关键列 400、两目标模板 200 非空、`previewItems('fta_sample', id)` 字段校验、`POST /api/print kind=fta_sample` 入队 200。

---

## [1.1.1] - 2026-10-19
### 新增 Added: 系统参数设置(系统名称/语言偏好/备份间隔与保留/上传上限/打印代理令牌)
- 后端 `server/src/routes/general-settings.js`：新增 `GET/PUT /api/settings/general`（读取登录即可，写入仅 admin）。白名单键：`site_name`、`language`（zh|en）、`backup.enabled`、`backup.interval_hours`、`backup.retention_days`、`upload.max_mb`、`print.agent_token`。GET 绝不回传原始令牌（只回传 `print_token_set` 布尔）。PUT 逐字段校验（非法→400 且不部分写入），upsert `app_setting` 后调用 `clearSettingsCache()` 让备份/打印读取方即时生效，写审计。注册于 `index.js`。
- 生效时机：备份（开关/间隔/保留）与打印代理令牌实时生效；上传上限（`upload.max_mb`）因 multipart 于启动时注册，需重启服务器后生效。
- 前端 `client/src/pages/settings/Basic.tsx`：「基本设置」新增「**系统参数**」卡片——系统名称、界面语言（中文/English，附「完整界面翻译尚未实现」提示）、备份开关/间隔/保留、上传上限、打印代理令牌（留空不修改 + 清除勾选 + 显示「已设置/未设置」）；挂载时 GET 预填、保存 PUT + toast。原「打印代理令牌」说明区块改为指向该卡片。
- 前端 `client/src/App.tsx`：登录后拉取系统参数，设置浏览器标签标题（`site_name`，缺省回退默认）与文档语言 `document.documentElement.lang`；侧边栏品牌在有 `site_name` 时显示之。
- 测试 `server/test/general-settings.test.js`：admin PUT→GET 回读、非法语言/整数→400、viewer PUT→403、令牌设置后 GET 只回传存在性（正文不含原始值）、空串不修改、`clear_print_token` 清空。

---

## [1.0.0] - 2026-10-15
### 版本 Added: 1.0.0 首个完整版本
- 核心功能完备：阶段 0–6（脚手架+设计系统 / FTA 卡 / 晚疫病菌 / 分析与地图 / AI 接入 / 打印引擎）全部落地，并完成收尾 A–F（地图按国家填色、主题自定义、工作台仪表盘+消息中心、地图底图预留、历史数据迁移、备份导入导出、菌株批量编辑/导入）。
- 已具备：历史数据迁移（飞书 `.base` → 本系统）、数据库备份/恢复、菌株 Excel 批量导入。
- 版本统一为 1.0.0：前端侧边栏、`/api/health`、前后端 `package.json`、`app_setting.version`。
- 剩余待办见 [Unreleased]（在线底图 / 整体观感精修 / 真机打印联调 / FTA 批次样品导入 / 打印数据源含 FTA 样品）。

---

## [Unreleased]
### 待办 TODO
- 在线地图瓦片（Leaflet：OSM/CARTO 免 key + 天地图/HERE 免费 key，需客户端联网）。
- 整体观感精修（需实机/截图核对）。
- BarTender / 系统驱动打印的**真机联调**（用户环境）。

---

## [0.9.11] - 2026-10-15
### 新增 Added: 菌株库 Excel 批量导入(按菌株号新增/更新) + 导入模板下载
- 后端 `server/src/services/isolate-import.js`：新增 `applyIsolateRow(row, mapping)`，按「菌株号」upsert——已存在则更新、否则新增；**仅覆盖本次提供且非空的字段**，未提供的列保持原值，避免误清空。寄主文本归一（马铃薯→`potato`/番茄→`tomato`/未注明→`unknown`，其余原样）；国别形如「中国CN」取尾部字母（→`CN`），否则原样。复用 `excel-import.js` 的 `importRows` 骨架（原始行留存 `excel_upload` 审计 + 事务内逐行处理）。
- 后端 `server/src/routes/excel.js`：`POST /api/excel/import` 扩展支持 `target:'isolate'`（缺「菌株号」列返回 400）；新增 `GET /api/excel/template/:target` 模板下载——仅表头的空工作簿，`Content-Disposition: attachment; filename="isolate-import-template.xlsx"`，表头固定为 `菌株号, 分离年份, 国别, 地区, 寄主, 最近活化日期, 备注`（保证按表头名自动映射）。
- 前端 `client/src/pages/isolate/Isolates.tsx`：菌株台账工具栏「导出」旁新增 **「导入」** 按钮 → 弹窗（镜像 FTA 导入向导）：选择 .xlsx 客户端解析（`import('xlsx')`）→ 显示行数与前 5 行预览；提示表头要求并提供 **「下载模板」**（`downloadFile('/api/excel/template/isolate')`）；「开始导入」提交 `{target:'isolate',rows,mapping:{}}` → 展示 新增/更新、跳过、错误数，成功后自动刷新列表/卡片。
- 测试 `server/test/isolate-import.test.js`：新增（寄主/国别归一校验）、二次同号改国别→更新且字段保留、缺列 400、模板下载 200 非空、未知模板 404。

---

## [0.9.10] - 2026-10-15
### 变更 Changed: 统一全站动效系统(令牌化时长/曲线；Modal/抽屉/Toast/页面进入/切标签 一致化；尊重 reduced-motion)
- `client/src/styles/theme.css`：新增单一来源的「动效系统」区块，keyframes 统一为 `fadeIn/fadeUp/slideIn/pop/toastIn/shimmer`，工具类统一为 `.fade-up`(页面进入,`--t-slow`) / `.anim-fade`(轻量交叉淡入,`--t-base`) / `.anim-pop`(模态面板,`--t-base`) / `.anim-slide-right`(抽屉面板,`--t-base`) / `.anim-overlay`(遮罩,`--t-base`) / `.reveal` / `.stagger`；全部时长/曲线取令牌 `--t-fast/--t-base/--t-slow + --ease`，消除 `.18s/.22s/.24s` 等魔法值。
- `client/src/components/ui.tsx`：`Modal` 遮罩/面板改用 `.anim-overlay`/`.anim-pop`、`Drawer` 改用 `.anim-overlay`/`.anim-slide-right`，删除内联 `animation:'fadeUp .18s'`/`'slideIn .24s'`；`.toast` 统一 `toastIn var(--t-base)`。
- 页面进入一致化：`pages/Dict.tsx` 补 `.fade-up`；移除 `pages/print/Designer.tsx` 的重复 `.fade-up`（其宿主 PrintHub 已带）。
- 切标签一致化：FtaHub/IsolateHub/AnalyticsHub/PrintHub/Settings 的切换内容包 `key={tab}` + `.anim-fade`，切标签由「瞬间」变为轻量交叉淡入。
- `@media (prefers-reduced-motion: reduce)` 扩展覆盖全部新类（`animation:none` + 时长归零）；`.btn` 过渡统一到 `--t-base`。

---

## [0.9.9] - 2026-10-15
### 新增 Added: 操作员扫码登记页(转平板/转冻存管) + 操作人自动归属登录用户 + 操作记录页
- 操作人归属：`POST /api/isolates/:id/subcultures` 的操作人一律取自 JWT 登录用户（`display_name || username`），**忽略客户端传入的 operator**；新增 `kind`（`plate`=转平板/活化 / `tube`=转冻存管保存，缺省 `plate`）随事件存储。`schema.js` 幂等 `ALTER TABLE subculture_event ADD COLUMN kind TEXT`。
- 操作记录接口：新增 `GET /api/isolate-events`（登录即可，`limit` 默认 100、`operator` 可选过滤）→ 传代事件联表 `isolate` 取 `isolate_no`，按 `created_at` 倒序，返回 `{id,isolate_no,kind,operator,activation_date,return_date,result,medium,created_at}`。
- 前端新增「扫码登记」页 `client/src/pages/ScanRegister.tsx`（概览组，`QrCode` 图标，懒加载）：扫码/手动输入 → `GET /api/isolates?q=…&limit=10` 匹配（多条可挑选，展示菌株号/国别/最近活化/到期 pill）；两个大按钮 **转平板（活化）**（`kind:'plate'` + 今天 + 结果「成功」）与 **转冻存管保存**（位置选择 + 日期 → `kind:'tube'` + `medium:'water'` + 新管）；提交后 toast + 清屏继续扫码；页首显示「操作人：<当前登录用户>，自动记录」。
- 前端新增「操作记录」页 `client/src/pages/OpLog.tsx`（系统组，`ClipboardList` 图标，登录可见）：表格 时间/菌株号/操作(转平板/转冻存管)/操作人/日期，支持按操作人筛选。
- `Isolates.tsx`：传代登记弹窗「操作人」改为静态「当前登录用户（自动记录）」；详情抽屉「传代历史」每条显示 操作类型标签 + 操作人。
- `App.tsx`：新增两页懒加载路由（`#/scan`、`#/oplog`）与侧栏导航项。
- 测试：`server/test/isolate.test.js` 新增「操作归属」用例（伪造 operator 被忽略、operator=登录用户、kind 记录、`/api/isolate-events` 含 isolate_no 与 operator 过滤）。

---

## [0.9.8] - 2026-10-15
### 变更/新增
- 清理历史迁移残留的传代历史：新增 `scripts/cleanup-migrated.mjs`（Node + `node:sqlite`，honor `PLB_DB_PATH`、`busy_timeout=5000`；先打印命中数再删除）。删除 note 含迁移标记或操作人为飞书「用户xxxxx」的 `subculture_event`（仅删迁移/垃圾行，不触碰真实事件；到期时钟在 `isolate.last_activation_date`，不受影响）。对 live 库执行：1808 → 0 条；菌株详情无事件、`last_activation_date` 不变。
- 菌株可编辑：`client/src/pages/isolate/Isolates.tsx` 详情抽屉新增「编辑」（分离年份/国别/地区/寄主/备注）→ `PATCH /api/isolates/:id` → toast + 刷新详情与列表；含 编辑/保存/取消 状态。
- 菌株批量编辑：后端新增 `POST /api/isolates/batch`（body `{ids,patch}`，仅白名单字段 isolation_year/country/region/host，单事务逐条更新 + 审计，返回 `{updated}`；viewer 403），补 `server/test/isolate.test.js` 用例；前端列表新增 行/全选 复选框 + 「批量编辑(N)」→ 字段选择 + 取值 → 批量提交 → toast + 刷新 + 清空选择。

---

## [0.9.7] - 2026-10-15
### 新增 Added: 备份导入/导出(下载快照/备份下载 + 上传恢复,重启安全应用并自动留底)
- 后端新增 `server/src/services/restore.js`：阶段式恢复（`stageRestore` 校验 SQLite 魔数→落盘待恢复标记，不改当前库；`applyPendingRestore` 在启动 `initDb()` 之前执行真正的文件替换——先给当前库留底到 `backups/pre-restore-*.db`，再覆盖库文件、清 `-wal/-shm`、删标记）。库路径与 `connection.js` 一致（honor `PLB_DB_PATH`）。
- `routes/dbadmin.js` 新增：`GET /api/dbadmin/export`（VACUUM INTO 快照直接下载）、`GET /api/dbadmin/backups/:file/download`（裸文件名校验，拒绝路径穿越）、`POST /api/dbadmin/restore`（multipart 上传排入恢复）、`GET /api/dbadmin/restore/pending`、`POST /api/dbadmin/restore/cancel`（均仅 admin）。
- `index.js` `main()` 在 `initDb()` 前调用 `applyPendingRestore()` 并打印结果；multipart 上传上限提升至不低于 500MB（恢复整库快照需要）。
- 前端「系统设置 → 基本」：新增「导出当前数据库」下载快照、备份列表逐份「下载」、以及「从备份恢复」上传区（含待恢复展示与取消），上传走原始 `fetch`+`FormData`。
- 新增测试 `server/test/restore.test.js`（非 SQLite 400 / 合法头 200+pending / 取消 / 路径穿越拒绝）。

## [0.9.6] - 2026-10-15
### 新增 Added: 历史数据迁移脚本(飞书 .base → 本系统)
- 新增 `scripts/migrate-base.mjs`：解析飞书多维表格导出的 `.base`（base64+gzip 快照 → JSON），走 REST API **幂等**导入（自然键去重 + note 迁移标记去重；可 `--dry` 预演），并补 `scripts/README.md`。
- 已迁移两份历史数据（FTA卡管理.base / 晚疫病菌保存.base）：发卡记录→`fta_batch`、回收记录→`fta_return`、卡片→`fta_card`、样品明细→`fta_sample`；编号→`isolate`、保存/冻存盒→`tube`、活化记录→`subculture_event`、培养箱→`storage_node` 位置树。不修改服务端代码与表结构。

## [0.9.5] - 2026-10-15
### 新增 Added: CHANGELOG 自动化流水（git post-commit 钩子）
- 新增 `githooks/post-commit` + `scripts/install-git-hooks.sh`：安装后**每次提交自动**把 `时间 | 短哈希 | 提交信息` 追加到 `CHANGELOG.log.md`；人工整理的版本记录仍在本 CHANGELOG.md。

## [0.9.4] - 2026-10-15
### 新增 Added: 样品DNA保存位置改用位置树选择器; 样品↔菌株 可选关联的可视化选择(双向)
- FTA 样品五阶段抽屉：`DNA 保存位置` 由自由文本改为**位置树选择器**（设备/盒/孔位，最多 3 层，`GET /api/locations?root=1` 逐层展开），选项以路径显示、含「清除」；已存值经 `GET /api/locations/:id/path` 解析显示路径（未知则退化为节点 id 前 8 位）。
- 样品抽屉新增**「关联菌株（可选）」**：按菌株号搜索（`GET /api/isolates?q=&limit=50`，防抖），选中写入 `isolate_id`（PATCH 已支持）；显示当前关联菌株号（`GET /api/isolates/:id`）与「清除」。
- 菌株详情抽屉新增**「来源样品（可选）」**：按样品号搜索（`GET /api/fta/samples?q=&limit=50`，防抖），选中即 PATCH `source_sample_id`；显示当前来源样品号与「清除」。

## [0.9.3] - 2026-10-15
### 新增 Added: 地图底图预留配置(服务商/API地址/key，仅admin可写；当前仍用离线图)
- 服务端新增 `GET/PUT /api/settings/map`（`app_setting` 键 `map.provider/map.api_url/map.api_key/map.extra`）：读取对所有登录用户开放且**绝不回传原始 key**（仅回传 `api_key_set`）；写入仅 admin，`provider` 白名单校验（默认 offline），`api_key` 留空则保持不变、`clear_api_key:true` 可清空；变更写审计。
- 系统设置 → 基本设置新增「地图底图（预留配置）」区块：provider 下拉（离线世界图/OSM/CARTO/天地图/HERE/Google/百度/高德/其他）、API 地址、key（留空不改 + 清除勾选）、备注、保存；并说明**当前仍使用离线世界图，key 是身份凭据、API 地址是瓦片/服务端点，两回事**，待接入在线瓦片后生效。

## [0.9.2] - 2026-10-15
### 新增 Added: 工作台仪表盘(真实KPI/到期提醒/快捷入口/最新消息) + 消息中心页面 + 菌株到期自动投递(每日去重)
- 工作台仪表盘（替换占位页）：真实 KPI（FTA 样品/菌株/逾期传代/临期）、到期传代提醒列表（Top 6 + 查看全部）、快捷入口、最新消息。
- 消息中心页面：消息列表（未读标记 / 一键全部标为已读 / 点击跳转来源）；侧边栏「概览」新增消息中心入口与未读徽标。
- 菌株到期自动投递（每日去重）：后台每分钟检查菌株到期（逾期/30 天内临期），每天每菌株最多投递一条 `due` 全局消息（跨天去重）；启动时立即投递一次；新增 `POST /api/messages/read-all` 一键全部标为已读。

## [0.9.1] - 2026-10-15
### 新增 Added: 管理员可自定义主题主色（共享，全员可选用）
- 系统设置 → 基本设置新增「自定义主色」：管理员选色保存（`PUT /api/settings/theme`，服务端校验 `#RRGGBB` 或留空清除）；保存后基于该色自动派生亮/暗两模式的深浅变体。
- 右上角色板与登录页在 5 个预设色后出现第 6 档「自定义」色块，所有登录用户均可选用（个人配色偏好仍按设备本地保存）。

## [0.9.0] - 2026-10-15
### 新增 Added: 地图"按国家填色"模式（离线 choropleth，按国别样品数着色 + visualMap 图例）
- 地图视图切换新增「按国家填色」：`world.json` 离线底图上按国别样品数连续色阶着色（accent 色阶 + visualMap 图例 + 悬浮计数）。
- code→feature 名映射按 world.json 实测（韩国=Korea、老挝=Lao PDR、格鲁吉亚=Georgia 等）；未知 code 忽略不崩。

## [0.8.0] - 2026-10-14
### 新增 Added
- 变更记录文件 `CHANGELOG.md`（本文件）与"每次改动追加"的约定。
### 修复 Fixed
- 中文打印机名"乱码"经浏览器核实为**正常**（此前是 curl→python 在 Windows GBK 代码页下的显示假象，非产品 bug）。

## [0.7.3] - 2026-10-14
### 新增 Added
- 打印代理改为**托盘常驻**：关窗口只最小化、不退出；单实例锁；断线自动重连 + 25s 心跳；`agent.json` 配置；`start-agent.bat` 一键启动 + 开机自启说明。
- BarTender 渠道支持**任意数量模板**：`agent.json` `bartender.templates:[{name,btw,printer}]`；打印中心选 BarTender 后下拉挑具体模板；服务端下发**全字段 CSV** 供各 .btw 取用所需列。
- 打印队列/状态面板：状态(待派发/已排队/完成/错误/已取消)、**逐行取消**、代理上线自动**补发**积压任务。
### 修复 Fixed
- 撤回会导致服务启动崩溃的全局 JSON 解析器；改为前端 `api()` 仅在带 body 时设 Content-Type（根治无 body 的 POST「取消/已读」400）。
- 新增 `buildApp` 启动自检测试（防止"测试全绿但服务起不来"）。

## [0.7.2] - 2026-10-14
### 新增 Added
- 系统设置新增**用户管理**（增/改角色/启用禁用/改密/删，仅 admin，强制保留至少一名管理员）。
- 「帮助说明」标签页：集中打印/代理/BarTender+ZPL 配置、AI 接入、扫码、备份、角色、FAQ。
- 样品/菌株列表**按筛选导出 xlsx**。
- FTA 样品页**列表/卡片/地图三视图**；菌株台账**列表/卡片**视图。
### 变更 Changed
- echarts/xlsx/html5-qrcode 改**路由懒加载**：主包 2065KB → 169KB。
- 标签设计器重构为**可视化 WYSIWYG 拖拽**（画布/拖动/缩放/属性面板/真机预览）。
- 伪基因型（Failed/存疑/chk）匹配大小写不敏感；Excel 导入错误返回改 400。

## [0.7.0] 阶段5 打印引擎
### 新增 Added
- 标签模板表/CRUD（admin+editor 可设计、全员共享）+ 预设。
- 标签渲染：HTML(bwip-js 多码制 Code128/QR/DataMatrix/EAN/UPC…) 与 ZPL；真实数据预览。
- 多代理注册/打印机列表/按模板渲染与传输路由；print-agent(Electron)。

## [0.6.0] 阶段4 AI 接入
### 新增 Added
- 作用域令牌(仅 admin 管理)；REST AI 网关 `/api/ai/tools`+`/api/ai/invoke`（按角色：viewer 只读 / editor 录入·打印 / admin 迁移·导入）；`/mcp` HTTP(JSON-RPC)；`plb` CLI；MCP Server(stdio)；SKILL.md；设置页 AI 接入面板。所有 AI 调用进审计。

## [0.5.0] 阶段3 分析与地图
### 新增 Added
- 统计接口(分桶/网格/多值基因型 json_each)；ECharts 主题图表 + KPI；离线世界地图 GPS 打点(按基因型着色、图例、缩放国家比例↔逐点)。

## [0.4.0] 阶段2 晚疫病菌
### 新增 Added
- isolate/tube/subculture 表；位置树 storage_node CRUD；按菌株+介质周期的到期计算；传代产新管重置时钟；菌株台账/到期/位置可视化网格/标签打印。

## [0.3.0] 阶段1 FTA 卡
### 新增 Added
- fta_batch/fta_return/fta_card/fta_sample 表；批次/回收/卡片/样品 CRUD、分页检索、DNA 五阶段(非实时补录)、按样品号结果导入(多值基因型合并、伪值→结果状态)。

## [0.1.0 / 0.2.0] 阶段0 脚手架 + 设计系统基座
### 新增 Added
- Node+Fastify+node:sqlite(WAL)+JWT 后端；审计/字典/备份/上传/导入骨架/打印通道；React+Vite+TS 前端；设计系统(自托管 Inter/JetBrains Mono/Fraunces、亮暗+多 accent、纸纹、toast、组件)。
- 测试与 `index.js` 解耦；修复测试库路径隔离、`node --test` Windows 兼容。
