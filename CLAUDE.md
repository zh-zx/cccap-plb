# CCCAP 晚疫病菌管理平台（cccap-plb）

## 定位

内部资源管理系统，管理两类松耦合资源：**FTA 卡**（卡片发放/回收、样品信息与结果回填）与 **晚疫病菌 Phytophthora infestans**（菌株台账、冻存定位、活化传代、到期提醒）。局域网多人使用，登录 + 角色权限，集中单文件 SQLite。

本系统**独立于 brc-helper-v2**：只借鉴其架构思路，不共用数据与业务代码，不引入 GGCE/GRIN。

## 子模块职责

| 目录 | 职责 |
|---|---|
| `server/` | Fastify 4 API + REST AI 网关 + WebSocket 打印代理通道。`src/routes/` 按域拆分，`src/services/` 放业务逻辑，`src/db/` 放连接与建表迁移。 |
| `client/` | React 18 + Vite 5 + TS 单页应用。hash 路由，页面在 `src/pages/`，设计基座在 `src/styles/theme.css`。 |
| `cli/` | 命令 `plb`：`/api/ai/invoke` 的瘦客户端，只用 Node 内置能力。 |
| `print-agent/` | Electron 托盘程序，WebSocket 连服务器，负责真正出纸（系统驱动 / ZPL / BarTender）。 |
| `mcp-server/` | MCP Server（stdio + 已被服务端 `/mcp` 覆盖），启动时按令牌角色只注册范围内工具。 |
| `skills/cccap-plb/` | `SKILL.md`——AI 接入指南、权限矩阵、硬性规则。 |
| `scripts/` | 数据迁移与清理脚本（`migrate-base.mjs`、`cleanup-migrated.mjs`）。 |

## 技术栈与运行方式

- 后端：Node ≥ 18、Fastify 4、`node:sqlite`（WAL）、JWT + bcryptjs、multipart、websocket、xlsx、bwip-js。**本机 Node v26.13.0 LTS**（`C:\Program Files\nodejs\node.exe`，2026-11-09 经 winget 装 `OpenJS.NodeJS.LTS`）；v26 起 `node:sqlite` 无需 `--experimental-sqlite` 标志。
- 前端：React 18、Vite 5、TypeScript、ECharts 6、lucide-react、html5-qrcode。
- 打印：Electron 29 + ws。

```bash
# 后端（默认 http://localhost:7801）
cd server && npm install && node src/index.js      # npm run dev = node --watch

# 前端（http://localhost:5173）
cd client && npm install && npm run dev            # 必须在 client/ 目录内启动，否则 /api 代理失效

# 打印代理（装在接打印机的电脑）
cd print-agent && npm install && npm start         # 或双击 start-agent.bat；配置见 print-agent/agent.json（参考 agent.example.json）
```

- 环境变量：`PLB_PORT`（端口，默认 7801）、`PLB_DB_PATH`（库文件路径）、`PLB_HTTPS`（置位则 HTTPS，端口默认 8443）、`PLB_LOG_LEVEL`；客户端侧 `PLB_URL` / `PLB_TOKEN`（CLI、MCP 用）。
- 数据库：`server/data/resourcetrack.db`（WAL）。同目录另有 `uploads/`（附件）、`backups/`（自动备份）、`certs/`（自签名证书）、`.jwt-secret`。
- 首次启动自动建库并 seed 管理员 `admin / admin123`——登录后立即改密。
- **一键启动**：双击仓库根 `启动系统.bat` → 以 HTTPS 单端口 8443 同时托管前端/接口/WS 并自动开浏览器；首次需先以管理员运行 `首次放行防火墙.bat`。
- 单端口模式：`client/dist` 存在时 server 用 `@fastify/static` 托管 SPA，`/api`、`/ws` 之外的未命中路径回退 `index.html`。
- 测试：`cd server && npm test`（node --test，59 例）。

## 目录地图

```
server/src/db/       connection.js（tx / backupDb / WAL）、schema.js（幂等建表+种子）
server/src/routes/   fta / isolates / locations / storage / print / labels / excel /
                     stats / ai / aitokens / mcp / auth / users / dict / thresholds /
                     work-records / inspections / messages / dbadmin / theme / mapcfg
server/src/services/ fta.js(基因型规整)、isolate.js(到期计算)、label-render.js、
                     reminders.js、excel-import.js、fta-import*.js、ai-tools.js
client/src/pages/    fta/ isolate/ operator/ print/ analytics/ settings/
client/src/components/ ui.tsx（PageHeader/SectionCard/Tabs/EmptyState/SkeletonLines）
client/src/styles/theme.css（设计令牌基座，唯一颜色来源）
docs/specs/          2026-10-09-cccap-plb-design.md（权威设计文档）
docs/plans/          phase0–phase5 + phaseN 实施计划
```

## 核心领域模型

- **fta_batch 发卡批次**：`batch_no` 唯一 + 编号段 `card_no_start`–`card_no_end` + 领用人 `recipient` + 发放日期 + 快递/单号。发放以批次为单位，散卡可单独退回。
- **fta_return 回收流水**：独立表，逐次记录（寄卡人、数量、快递、日期），`batch_id` 外键 `ON DELETE SET NULL`——批次被删也不丢回收记录。
- **fta_card 卡片**：`card_no` 唯一，归属批次，`sample_count` 1–4，指向归档盒位置。
- **fta_sample 样品**：**核心单元**。`sample_no` 唯一，`card_id` + `well_no`（1–4）。挂寄主/品种/采样人/采集年月日/经纬度/国别省份；DNA 五阶段为**轻量列**（`extract_*`/`dna_location_node_id`/`pcr_*`/`seq_*`），不建流转表；`genotype_json`（多值 JSON 数组）、`result_status`、`isolate_id`（可选关联菌株）。
- **isolate 菌株**：`isolate_no` 唯一，`last_activation_date` 是**到期时钟的唯一来源**。
- **tube 冻存管**：属菌株，指向 `storage_node` 孔位，带 `medium`（水/液氮/DMSO）、`filled_date`、`status`（在存/耗完/移出）。
- **subculture_event 活化传代**：留痕不可篡改，`kind` 区分转板/转冻存管/活化；可后补业务日期。
- **storage_node 存储定位**：自引用树 `device → level（层/侧）→ box → slot`；被存物引用叶子节点，向上回溯得完整位置。
- **work_record / inspection / threshold_rule**：操作员批量补录记录、巡检异常、可配置阈值规则。

## 关键业务规则

1. **样品是核心单元，卡只是容器**：一卡 1–4 个样品（`well_no`）。所有处理、结果、关联都挂在样品上；不要以卡为粒度建模。
2. **发卡按批次**：编号段起止 + 领用人 + 日期构成一个批次。散卡不建批次也能登记。
3. **回收是独立流水**：每次回收写一条 `fta_return`，不写回批次。
4. **批次不设"全回收才结清"**：累计回收与发出长期不等是常态（跨年、部分回收、空卡不回）。不要实现结清门槛或"已回收"状态机。
5. **非实时补录（全局原则）**：所有业务日期取用户填写的业务日期，不是系统当前时间；支持事后批量补录；系统不强制流程顺序，不做审批流。
6. **基因型多值 + 伪基因型分离**：`Failed` / `存疑` / `chk` 不是基因型，须映射到 `result_status`（`chk`→`对照`），其余才是真基因型。写入样品或导入时一律走 `normalizeSample()`（`server/src/services/fta.js`），禁止直接拼 `genotype_json`。合并结果时 `Failed` 优先于 `存疑`，`存疑` 优先于 `成功`。
7. **菌到期按菌株计**：到期日 = `isolate.last_activation_date` + 当前在存管的介质周期月数（字典 `medium_cycle`：水=12、液氮=60、DMSO=60，缺省 12）。加月要夹取到当月最后一天。临期窗口硬编码 30 天。
8. **提醒双通道**：菌到期 + 阈值规则（`plate.check` 转板后 30 天、`activate.to_tube` 活化后 14 天、`tube.water` 365 天）→ 消息中心 + 列表标红；同一菌株同一标题 24h 内只投一次。
9. **巡检只报异常**：问题选项来自字典 `inspect_issue`，不手写；未解决异常在存储 3D 视图里红色高亮。
10. **operator 只见本人工作记录**：`GET /api/work-records` 对 operator 强制按 `user_id` 过滤；operator 不得编辑主数据/字典/标签/用户/设置（后端 403 是最终防线，前端隐藏不算防护）。
11. **字典写入仅 admin**（`code_value`），读取全员。
12. **AI 权限继承令牌角色**：`viewer < editor < admin`；批量导入/迁移仅 admin；令牌可加 `no-migrate` 限制。**写操作前必须向用户完整复述并取得明确确认**（SKILL 硬规则）。服务端是最终裁决者，越权一律 403。
13. **打印任务状态机**：`pending → queued → completed | error | cancelled`。代理离线时任务留 `pending`，代理重连后自动补发（`redispatch`）。代理通道用 `print.agent_token` 共享密钥鉴权（`timingSafeEqual`）。
14. **角色守卫三档**（`server/src/middleware/permissions.js`）：`adminOnly` / `canEdit`(admin,editor) / `canOperate`(admin,editor,operator)。

## 设计硬标准（§17/§18/§19）

> **【强制规约】**（v1.29.1 起，用户定稿，任何 UI 改动前必须逐条遵守）：
> 1. 所有颜色、间距、圆角、阴影、动效必须只用 `client/src/styles/theme.css` 令牌与工具类，严禁硬编码颜色或写组件内联动画；
> 2. 页面标题/区块卡/页签/弹窗/抽屉/空态/骨架屏/状态徽标必须复用 `client/src/components/ui.tsx` 原语，严禁另起炉灶；
> 3. 必须同时兼容 4 种权限（admin/editor/viewer/operator）、3 种设备（桌面/平板/手机≤640px）与亮暗双模 + 5 套主题色；
> 4. 禁止修改无关功能；完成后必须运行 `npm run verify`（含 Gate 1 安全与视觉门禁）并贴出全绿输出。

- **设计宪法**：[docs/specs/ui-design-constitution.md](docs/specs/ui-design-constitution.md)（v1.27.0 起）。令牌表、组件原语、动效表、角色×设备验收矩阵都在那里；改动任何页面/组件/主题/动效前先读它。旧的 [统一界面、动效与性能规约](docs/specs/2026-12-03-ui-motion-performance-standard.md) 仍作为性能与验收背景保留。
- **基调**：白底科研工作台（浅灰绿 `#F5F7F6` 底 + 四阶梯表面 + 深墨文字 + 苔绿 accent），不是通用后台模板。每块 UI 完成后走「截图自检 → 挑刺 → 迭代」回路。
- **颜色只能来自令牌**：`client/src/styles/theme.css` 的 CSS 变量（`--bg/--rail/--surface/--surface-2/--surface-hover/--surface-elevated/--topbar-bg/--text/--text-dim/--text-mute/--border/--border-strong`、`--accent/--accent-strong/--accent-contrast`、`--ok/--warn/--danger/--info`、`--label-*`；`--ash-0..900` 与 `--paper/--accent-2` 为兼容保留）。派生色用 `color-mix`（`--accent-soft/--accent-ring/--accent-hover-row`）。**禁止硬编码颜色**。
- 5 套 accent（moss 苔绿默认 / ocean 海青 / amber 琥珀 / plum 紫红 / graphite 石墨）+ 管理员自定义主色；亮/暗双模（`data-theme` / `data-accent`），accent 上的文字一律 `--accent-contrast`。外观切换收在顶栏「外观」弹出器（点外部 / Esc 收起）。
- 字体自托管离线（`client/public/fonts/`）：Inter（UI/标题/正文）、JetBrains Mono（编号/数字，`tabular-nums`）、Fraunces（仅拉丁展示字，中文标题不用）；`.label` 与表头 12px/600，不再大写/等宽。
- 间距只用 `--sp-1..8`；圆角只用 `--radius-xs/sm/radius/lg/pill`；动效只用 `--t-fast/base/slow` 与 `--ease-out/--ease-in/--ease-spring`（`--ease` 为旧别名）。动效只动画 `transform/opacity`；路由/页头容器 `animation-fill-mode` 必须 `backwards`（`both` 会劫持手机端 fixed 底栏，见踩坑点）。
- 组件走统一原语（`client/src/components/ui.tsx`）：`PageHeader`、`SectionCard`、`Tabs`（测宽滑块）、`Modal`/`Drawer`（进退场状态机 + Esc 只关最上层）、`Toaster`（3000ms 倒计时/悬停暂停/点击即关）、`EmptyState`、`SkeletonLines`。**一页只保留一个大标题**，不要裸 `<h1 className="page-title">`；布局用语义类 `.kpi-grid/.grid-2/.grid-auto/.stack-*/.toolbar-row/.banner-*/.row-alert-*`。
- 表格数值列加 `.num`（等宽右对齐）；操作列 `.ta-r`；空态/加载/错误三态齐全。
- **机器门禁**（`scripts/verify-gates.mjs` 第 9–12 条，`npm run verify` 必须全绿）：CSS 禁 React 驼峰属性名；页面/组件禁内联 `animation:` 与 `@keyframes`；页面禁裸 `h1.page-title`、禁新增独立 `.css`；页面/组件禁硬编码颜色（存量基线 `LEGACY_COLOR_ALLOW` 仅限指令包 C 清理前，之后收紧为空）。
- 性能：列表服务端分页 + 索引；地图点接口只回经纬度，服务端网格聚合（`bucket`）；长列表虚拟滚动尚未实现（见 `TODO-收尾.md`）。
- 打印引擎：模板存 DB 可共享可设计（`label_template`，元素带 x/y/w/h mm）；渲染双路径 HTML（bwip-js 生成条码 dataURL）/ ZPL（`^XA`…）；三类预设模板（培养物标签、寄主接种标签）；支持多代理多打印机。

## 踩坑点与隐藏约束

- **`node:sqlite` 没有 `db.transaction()`**（sql.js 才有）。用 `connection.js` 的 `tx(fn)` 包装；拷贝 brc 的 `excel-import.js` 时必须重写事务。
- **`node:sqlite` 绑定 `undefined` 会抛错**：`connection.js` 的 `bindParams()` 已统一归一为 `null`。
- **恢复必须在 `initDb()` 之前执行**：`applyPendingRestore()` 要在数据库连接打开时替换文件（Windows 打开的库文件不可覆盖，EBUSY/EPERM），流程是先留底 `backups/pre-restore-*.db` 再替换并清 `-wal/-shm`。
- **WAL 下 `copyFileSync` 备份不安全**：用 `backupDb()`（`VACUUM INTO`）生成一致性快照。
- **库路径延迟解析**：测试必须先设 `PLB_DB_PATH` 再 import 相关模块（否则连到真实库）。用 `server/test/helpers.js` 的 `makeTestApp` / `makeUserAndToken`，每个测试独立临时库。
- **上传上限在启动时注册**：改 `upload.max_mb` 必须重启后端才生效。
- **前端代理**：Vite 把 `/api`、`/ws` 代理到 `localhost:7801`，必须在 `client/` 目录内启动；局域网跑前端要用 `npm run dev:https`（`vite.https.config.ts`），因为摄像头 `getUserMedia` 需要安全上下文。
- **`renderHtml` 是异步**：取标签要 `(await renderHtml(...)).labelsHtml`，写成 `await renderHtml(...).labelsHtml` 会 await 到 undefined。
- **ECharts `geoRoam` 缩放**必须显式给视口中心，否则算出 NaN 把底图弄丢；离线 world.json 无独立台湾要素，`TW` 故意不映射。
- **上传表单不能用 `api()`**：`api()` 会加 JSON `Content-Type`，multipart 必须走裸 `fetch` + `FormData`。
- **`selfsigned` v5** 的 `generate` 是异步，且用 `notAfterDate`（不支持 `days`）。
- **字典种子分两种**：`seedDict` / `seedThresholdRules` 有 count-guard（表非空则不插），`seedStatus` / `seedExtras` 始终 `INSERT OR IGNORE`。新增字典项时选对，否则存量库升级后补不齐。
- **`subculture_event` 不可篡改但可补业务日期**：补录走 `work_record` 批量接口，不要直接改历史事件。
- **前端版本号三处同步**：`client/src/version.ts`、`client/package.json`、`CHANGELOG.md`。
- **每次合入追加一条 `CHANGELOG.md`**（Keep a Changelog 风格：新增/变更/修复/待办）；装 `sh scripts/install-git-hooks.sh` 后 git hook 会自动追加 `CHANGELOG.log.md`。
- **`operator` 角色在实现中存在但设计文档 §5 只写了三角色**——以代码与 `docs/plans/2026-10-15-phaseN-operator-workflow.md` 为准。

## 验证方式

```bash
cd server && npm test                 # 59 例必须全绿
cd client && npm run build && npx tsc --noEmit   # 前端构建 + 类型检查
```

- 新功能必须在 `server/test/` 加对应用例（`node --test`，用 `helpers.js` 建独立临时库与用户）。
- 生产冒烟：`PLB_HTTPS=1 PLB_PORT=8443 node src/index.js`，确认 `/api/health` 与 `/` 均 200。
- 手动验收：双击 `启动系统.bat`；登录 `admin/admin123`；按 `docs/plans/*` 的验收清单逐条走。

## 文档位置

- `docs/specs/2026-10-09-cccap-plb-design.md` —— **权威设计文档**。§2 顶层决策、§6 数据模型、§17 设计系统、§18 性能、§19 打印引擎、§13 借鉴清单。改动前先查这里。
- `docs/plans/` —— phase0–phase5 与 phaseN 的实施计划与验收标准。
- `CHANGELOG.md` —— 版本历史与「如何运行」；`CHANGELOG.log.md` —— git hook 自动流水。
- `TODO-收尾.md` —— 尚未完成的项与待用户确认事项。
- `skills/cccap-plb/SKILL.md` —— AI 接入的权限矩阵与硬性规则。
- `启动说明.md` —— 一键启动与防火墙配置。
