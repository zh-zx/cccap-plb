# CCCAP 晚疫病菌管理平台（cccap-plb）设计文档

- 文档日期：2026-10-09
- 状态：已通过头脑风暴逐节确认，待用户终审
- 代码目录：`C:\Users\Lenovo\cccap-plb`
- 显示名：**CCCAP 晚疫病菌管理平台**（代码标识 `cccap-plb`）

---

## 1. 背景与目标

内部资源管理系统，独立建设，管理两类资源：

1. **FTA 卡**：卡片分发记录、卡片回收记录、卡片样品信息记录与导入、样品结果更新与导入。
2. **晚疫病菌（Phytophthora infestans）**：菌株台账、接种标签打印、保存时间与保存位置、活化传代与到期提醒。

两块业务**松耦合、可选关联**（一张卡可关联某个菌株，也可不关联）。

**设计依据（一手来源）**：用户的两份飞书多维表格导出
- `晚疫病菌保存.base`（5 张表）
- `FTA卡管理.base`（4 张表）

**与 brc-helper-v2 的关系**：本系统**独立**，不复用 brc 的数据与业务代码；仅拷贝其中**边界清晰、可复用的独立件**（详见 §13 借鉴清单），数据模型完全按本系统业务重新设计。

---

## 2. 顶层决策汇总

| 决策点 | 结论 |
|---|---|
| 落地方式 | 独立新系统（独立 server / 独立 SQLite / 独立前端），只拷贝可复用件 |
| 前端框架 | **React + Vite + TypeScript**（与 brc 一致，最大化复用其前端件） |
| 后端 | Node + Fastify 4 + node:sqlite（WAL）+ JWT + multipart + websocket + xlsx |
| 打印 | 独立 `print-agent`（Electron + ws），从 brc 拷贝后适配 |
| 部署 | 局域网多人使用 + 登录 + 角色权限；集中数据库 |
| FTA↔菌 | 松耦合，样品可【选填】关联菌株 |
| FTA 发放 | 批次为主（编号段起止 + 领用人 + 日期），散卡可退回 |
| FTA 回收 | **独立流水表 `fta_return`**；批次不设"全回收才结清"（跨年/部分回/空卡不回为常态） |
| 核心单元 | **样品**（一卡 1–4 个样品），卡片只是容器 |
| DNA 五阶段 | DNA提取→DNA保存(记位置)→PCR→测序→基因型；**轻量列**，不建独立流转表 |
| 记录留痕 | **全局原则：非实时补录**（业务日期，可事后批量补录，不强制顺序、不逼人实时点） |
| 菌到期时钟 | **按菌株计**（用户选定），冻存管仍保留位置/介质/状态明细 |
| 菌到期提醒 | 要（消息中心 + 列表标红） |
| 标签 | 两类模板：培养物标签、寄主/接种标签；支持批量打印 |
| 结果 | 结构化字段（按卡号 Excel 导入）+ 原始报告附件，两者都要 |
| 分析 | 列表检索 + 按国别/基因型/年份/寄主统计 + GPS 地图打点 |
| AI 接入 | MCP + REST 双通道；作用域令牌继承角色；迁移仅 admin，写操作先确认 |

---

## 3. 全局设计原则

1. **非实时补录（贯穿 FTA 阶段与菌活化留痕）**：所有操作记录的"时间"取自用户填写的**业务日期**，而非系统当前时间；支持事后批量补录；系统不强制流程顺序。
2. **样品是核心单元**（FTA）：卡是容器（1 卡 1–4 样品），一切处理与结果都挂在样品上。
3. **留痕可审计**：关键操作进审计日志；活化传代事件不可篡改；导入留存原始行。
4. **YAGNI**：不建审批流、不做实时台帐强制、不做超出当前需要的精细流转表。
5. **LAN 内网**：不暴露公网；打印代理通道用共享密钥鉴权。

---

## 4. 技术栈与目录结构

```
cccap-plb/
  server/                 Node + Fastify
    src/db/               connection.js（✅拷 brc，含 tx()、backupDb）、schema.js（重写）
    src/routes/           fta.js isolate.js subculture.js location.js print.js
                          excel.js stats.js dict.js users.js audit.js auth.js uploads.js
    src/services/         excel-import.js（⚠️用 tx() 重写事务）
    src/middleware/       auth.js permissions.js（✅拷骨架）
    src/lib/              audit.js（✅拷）
    data/                 resourcetrack.db（单文件 SQLite，WAL）、uploads/
  client/                 React + Vite + TS SPA
    src/pages/            见 §9 页面清单
    src/lib/              labelUtil.ts（✅拷 brc 标签设计器骨架）
  print-agent/            Electron + ws（✅拷 brc，改 SERVER_URL/品牌/端口）
  mcp-server/             MCP Server（✅拷 brc brc-mcp-server 适配，stdio+HTTP，@modelcontextprotocol/sdk）
  skills/cccap-plb/       SKILL.md（AI 接入指南，拷 brc skill 模式改业务）
  docs/specs/             本设计文档
```

- **数据库**：单文件 SQLite（`node:sqlite`，WAL 模式，`busy_timeout`，外键开）。沿用 brc 的 `connection.js`：`tx()` 事务包装、`backupDb()` 用 `VACUUM INTO` 生成一致性快照。
- **认证**：JWT + bcrypt 密码；连续失败锁定（`login_lock`）。
- **可视化/地图**：Apache ECharts（Apache-2.0 宽松许可，可直接用），打包离线 GeoJSON（亚洲/世界）做地图打点，统计图表也用 ECharts。LAN 离线可用。

---

## 5. 角色与权限

| 角色 | 权限 |
|---|---|
| **admin** 管理员 | 全部；另有：用户管理、字典管理、备份/恢复、审计查看、系统设置（含 `print.agent_token`） |
| **editor** 操作员 | FTA/菌 的增删改、导入导出、打印、登记回收/活化/阶段 |
| **viewer** 只读 | 只读、可导出，不可改 |

> AI 接入令牌就绑定这三种角色，界面统一显示正式称谓：**只读**(viewer) / **编辑者**(editor) / **管理员**(admin)（见 §9.5；2026-11-18 前的旧称谓「只看/能手/总管」已废弃）。

---

## 6. 数据模型（SQLite）

> 命名沿用业务英文；下拉值进字典表 `code_value`（沿用 brc 模式）。

### 6.1 系统/通用（拷 brc 骨架）
- `user`(id, username, password_hash, role[admin/editor/viewer], display_name, created_at, last_login_at)
- `login_log`、`login_lock`、`audit_log`、`app_setting`
- `sys_message` + `sys_message_read`（消息中心 / 到期提醒）
- `ai_token`(id, name, role, token_hash, scopes_json, expires_at, status, last_used_at, use_count, created_by, created_at)（AI 作用域令牌，见 §9）
- `upload_file`(id, original_name, stored_name, mime, size, uploaded_by, ref_table, ref_id, created_at)（附件，文件存 `server/data/uploads/`）
- `code_value`(id, group_code, code, title_zh, title_en, sort_order)（字典：国家/省份/收卡人/采样人/基因型/品种/介质/寄主/卡片类型/快递公司…）

### 6.2 通用保存定位（菌与 DNA 共用，freezed 思路）
- `storage_node`(id, parent_id, kind[device|box|slot], code, name, meta_json, created_at)
  - 自引用树：设备(培养箱/摇床/冰箱/超低温/液氮，meta 存温度) → 盒(st0xx / box0xx / DNA盒) → 孔位。
  - 被存物（样品 DNA、菌冻存管、卡片实物）引用某个叶子节点；向上回溯即得完整位置。

### 6.3 FTA 卡
- `fta_batch` 发卡批次：id, batch_no, send_date, send_year, card_type, quantity, card_no_start, card_no_end, recipient, country, contact, address, courier, tracking_no, status, note, created_by, created_at
- `fta_return` 回收流水：id, batch_id→fta_batch, return_date, return_year, sender, quantity, country, province, courier, tracking_no, note, created_by, created_at
- `fta_card` 卡片：id, card_no UNIQUE, batch_id→fta_batch, sample_count(1–4), storage_node_id→storage_node（卡片实物归档盒）, country, sample_year, province, return_date, note
- `fta_sample` 样品（核心）：id, sample_no UNIQUE, card_id→fta_card, well_no(1–4),
  host, variety, sampler, collect_year, collect_month, collect_day, nearby_town,
  longitude, latitude, country, province, old_card_no, note,
  —— DNA 五阶段（轻量列，业务日期）——
  extract_status, extract_date, extract_operator,
  dna_location_node_id→storage_node（DNA 保存位置）,
  pcr_status, pcr_date, seq_status, seq_date,
  result_status[成功/Failed/存疑], genotype_json（多值，JSON 数组；统计用 `json_each` 展开）,
  isolate_id→isolate（可选关联）, created_by, created_at, updated_at
  - 附件：`upload_file.ref_table='fta_sample'`

### 6.4 晚疫病菌
- `isolate` 菌株台账：id, isolate_no UNIQUE, isolation_year, country, region, host, source_sample_id→fta_sample(可选), note, last_activation_date（冗余，由最新活化推算）, created_by, created_at
- `tube` 冻存管：id, isolate_id→isolate, storage_node_id→storage_node, medium（水/液氮/DMSO…）, filled_date, status[在存/耗完/移出], note
- `subculture_event` 活化传代（不可篡改）：id, isolate_id→isolate, operator, activation_date, result[成功/未成功], return_date（转回冻存管）, new_tube_id→tube, medium, note, created_by, created_at
- 介质周期配置：`code_value(group='medium_cycle', code=介质, title_zh=周期月数)`（水=12，液氮另设更长）

### 6.5 标签 / 导入
- `label_template`(id, name, type[培养物|寄主], width, height, layout_json, elements_json, created_at)（拷 brc）
- `print_job`(id, status, template_id, items_json, printer_name, html, created_at, completed_at, error)（拷 brc）
- `excel_upload`(id, filename, uploaded_at, uploaded_by, row_count, import_mode, target, raw_columns_json, raw_rows_json, mapping_json)（拷 brc 骨架；`target` 区分导入类别）

---

## 7. 模块行为

### 7.1 FTA 卡
- **发放**：建批次（编号段起止 + 领用人 + 国别 + 快递 + 数量）。
- **回收**：独立 `fta_return` 逐次记（寄卡人/数量/快递/日期）；批次累计回收可与发出长期不等（不设结清门槛）。
- **样品登记/导入**：按卡片编号生成/更新样品；每样品带寄主/品种/采样人/采集日期/邻近城镇/经纬度/国别/省份。
- **五阶段与结果**：提取、DNA 保存位置、PCR、测序、基因型(多值)+结果状态；**日期均为业务日期，可补录**；结果可 Excel 回填 + 附件。
  - 注意：历史 bitable 的"基因型"字段里混有 `Failed / 存疑 / chk(对照)` 这类**非基因型**标记。新模型把它们拆到 `result_status`（失败/存疑/对照）；做历史迁移时按此映射（`Failed→Failed`、`存疑→存疑`、`chk→对照`），其余才是真实基因型。

### 7.2 晚疫病菌
- **菌株台账**：编号唯一；记分离年份/来源/寄主/可选关联样品。
- **保存定位**：设备→盒→装箱→孔位；冻存管挂位置 + 介质 + 装管日期 + 状态。
- **活化传代**："冻存管(水,16–18℃)→培养皿活化→转回新冻存管"，一个周期 = 一条 `subculture_event`，产生新管，时钟重计。留痕不可篡改，但**可后补业务日期**。
- **到期提醒**：到期日 = 菌株最近活化日 + 介质周期（**介质取最近一次活化/装管所用介质**，即当前管 `tube.medium`；水=12 个月）；到期前 N 天（N 可在设置里配，默认 30）进消息中心 + 列表标红。

### 7.3 标签打印中心
- 两类模板：**培养物标签**（菌株号/活化或接种日期/代数/介质/操作人/位置/条码QR）、**寄主·接种标签**（菌株号/接种日期/批次/寄主或品种/处理编号/条码）。
- 机制：可视化模板设计器（拷 brc WYSIWYG 标签）→ 生成 `print_job` → WebSocket 推给 `print-agent` → 打印到 Zebra/BarTender。
- 支持**批量**（勾一批菌株/一盒管，一次打多张）。
- 代理通道共享密钥 `print.agent_token` 鉴权（沿用 brc v2.19 做法）。

### 7.4 导入 / 导出 / 结果更新
- 三处 Excel 导入（同一骨架、可配列映射）：①发卡批次 ②样品信息(按卡号) ③结果回填(按样品号)。
- 每次导入留存原始行 + 操作人 + 时间，可回溯；行级错误收集、部分成功、清晰错误报告。
- 导出：任意列表按当前筛选导 xlsx；统计表可导。
- 结果回填的日期用表里业务日期（正是补录场景）。

### 7.5 分析与可视化
- 列表检索/筛选（样品、卡片、菌株、冻存管）。
- 统计：按国别/基因型/年份/寄主的样品数量与结果分布（ECharts）。
- 地图：按经纬度打点，按基因型/国别着色（ECharts + 离线 GeoJSON）。

---

## 8. 通用能力
- **字典管理**：国家/省份/收卡人/采样人/基因型/品种/介质/寄主/卡片类型/快递公司/设备/位置（预置用户 bitable 里的下拉值）。
- **审计**：关键写操作进 `audit_log`。
- **消息中心**：到期/传代提醒。
- **备份恢复**：`backupDb()` 一致性快照；恢复先留底快照（沿用 brc `restore.js` 思路）。

---

## 9. AI 接入（MCP + Skill，权限继承）

照搬 brc-helper-v2 已验证架构（`brc-mcp-server` + REST AI 网关 + 作用域令牌 + SKILL.md），让 Claude / Cursor / ChatGPT / 豆包办公 / 千问办公 / WorkBuddy 等 AI agent 能安全地查询、搜索、统计、地图、迁移、打印——**几乎全部功能开放给 AI，但严格按接入者角色限权**。

### 9.1 三层结构
1. **REST AI 网关**（server 内）：`GET /api/ai/tools` 返回**当前令牌角色范围内**的工具清单；`POST /api/ai/invoke` 执行工具。**每次调用服务端强制 RBAC 校验**（服务端是最终裁决者，越权一律 403）。它同时是带鉴权的 HTTP API + OpenAPI 描述——**不支持 MCP 的平台（部分国产办公 AI）可直接调 REST**。
2. **MCP Server**（独立进程 `mcp-server/`，用 `@modelcontextprotocol/sdk` + zod）：读 `PLB_URL` + `PLB_TOKEN`；启动时仅注册范围内工具。支持 **stdio**（Claude/Cursor 用 `npx` 接）与 **HTTP transport**（`/mcp` 端点 + Bearer），覆盖 Claude、Cursor、ChatGPT 及任何 MCP 兼容 agent。
3. **SKILL.md**（`cccap-plb` skill）：教 AI 使用工具的工作流程、权限矩阵、硬性规则。
4. **CLI**（`cli/` 包，命令 `plb`）：同一网关的瘦客户端，供**有 shell 能力的 AI**（Claude Code/Cursor/本地 agent）或人使用；用同一作用域令牌、同套角色、同写审计（source=cli）。非独立权限体系。命令面与 AI 工具 1:1。

> 说明：MCP-HTTP 需服务端 `/mcp` 端点（当前已实现 stdio MCP + REST + CLI；`/mcp` HTTP 为待办）。

### 9.2 权限模型（"不同人不同权限"的落地）
- 管理员在「系统设置 → AI 接入」为**每个人**创建**作用域令牌**，绑定角色（admin/editor/viewer），**明文仅显示一次**，可吊销。
- AI 以某人的令牌接入 = **以那个人的角色**操作。
- 每次 AI 调用进**审计日志**（谁、哪个令牌、哪个工具、参数、时间）。

### 9.3 工具权限矩阵（迁移仅 admin，用户已定）

| AI 工具 | admin | editor | viewer |
|---|---|---|---|
| 查询/搜索（卡/样品/菌株/管/批次/回收）、get_stats、地图点位、到期提醒 | ✅ | ✅ | ✅ |
| 导出数据 | ✅ | ✅ | — |
| 新增/改单条（卡/样品/菌株/管）、登记回收/活化 | ✅ | ✅ | — |
| 触发打印 | ✅ | ✅ | — |
| **Excel 导入 / 批量迁移** | ✅ | — | — |
| 用户/令牌/字典管理、备份恢复、看审计 | ✅ | — | — |

### 9.4 硬性规则
- **写操作前必须向用户展示并征得确认**（SKILL 强制）。
- 不得越权请求；越权一律 403。
- viewer 令牌永远无法获得写/管理能力。

### 9.5 「AI 接入」设置界面（第一性原理 redesign，小白友好）

> 背景：brc 的 AI 设置页太技术化（堆"MCP/网关/令牌/作用域"等术语），管理员看不懂。本系统按第一性原理重做——管理员来这页只为三件事：**给谁用、怎么接、干了啥**，术语全部藏在背后，界面只讲大白话。

**页面 = 三个区块：**

**① 谁能用 AI（"钥匙"列表）**
- 表格列：给谁(姓名备注) / 权限 / 状态(启用·禁用) / 最近使用 / 调用次数 / 操作(禁用·吊销·复制接入方法)。
- 发钥匙流程：填"给谁" → 选权限（大白话三档） → 生成钥匙（大字+复制按钮+⚠️明文仅显示一次） → 紧接着自动弹出"怎么接入"向导（URL 与钥匙已自动填好）。
- **权限映射**（背后仍映射到 admin/editor/viewer）：
  - **只读**(viewer)：只能查和看，改不了任何东西。
  - **编辑者**(editor)：能查、能录入/修改、能打印；**不能批量迁移**。
  - **管理员**(admin)：什么都能，含批量迁移、管别人。

**② 怎么接入（按"接入方式"给，不按平台罗列）**
> 不硬编码平台品牌（品牌数不完、会漏），因为所有 AI 归结起来只有三种接法。界面按**接入方式**组织，品牌只作示例提及。

- 顶部显示：服务器地址/端口（**一键复制**）、当前服务在线状态。
- 给出 **3 种通用接入方式**，每种一段"**一键复制**"的配置（URL 与该人钥匙已自动填好）：
  1. **MCP（网络 / HTTP）**：AI 里若有"MCP / 连接器 / 自定义连接器"设置就用它——粘贴一个网址 + 钥匙。（示例：Claude、ChatGPT 支持）
  2. **MCP（本机命令 / stdio）**：AI 能在本机跑命令就用它——复制一段 `mcpServers` JSON。（示例：Claude Desktop、Cursor）
  3. **REST / OpenAPI**：AI 只能调网页接口就用它——复制接口地址 + OpenAPI 描述 + 钥匙。（示例：多数国产办公 AI）
- 配一个 **"帮我选"小向导**：不知道用哪种时点它，回答一两个问题（你的 AI 有没有"MCP/连接器"设置？能不能在本机跑命令？），自动推荐并跳到对应方式。

**③ AI 干了什么（审计）**
- 日志表：时间 / 谁(钥匙) / 平台 / 做了什么（大白话描述，如"查了 12 个样品""导入 1 个 Excel(35 行)""打印 8 张标签"）/ 结果(成功 / 被拒 403)。可筛选。

**额外增强（主动加入的未提点）：**
1. **测试连接**按钮：自检某把钥匙能否连通、返回其角色，用于排查"连不上"。
2. **钥匙有效期 + 一键禁用/吊销**：人员变动或泄露可即时关闭。
3. **每钥匙能力开关**（高级选项，默认跟随角色）：可单独关掉某能力（如"此钥匙不许导出"）。
4. **异常调用提醒**：同一钥匙短时高频调用时，消息中心提醒管理员（防滥用/防泄露）。
5. **批量双保险**：迁移/大批量导入仅管理员可做，且 AI 执行前必须复述条数并等用户确认。
6. **示例提问**：页面给出"接上后你可以这样问 AI"的示例句。
7. **服务器信息一键复制**：直接显示并复制服务器 IP/端口，免去用户查询。

**数据/表**：`ai_token`(id, name, role, token_hash, scopes_json(可选能力覆盖), expires_at, status, last_used_at, use_count, created_by, created_at)；AI 调用复用 `audit_log`（记录令牌名+平台+工具+参数+结果）。

---

## 10. 页面清单（前端）
- 登录
- **工作台**：到期提醒卡片、待办、快捷入口、统计概览
- FTA 卡：发卡批次 / 回收记录 / 卡片 / **样品**（核心）/ 结果导入 / 分析(统计+地图)
- 晚疫病菌：菌株台账 / 冻存管与位置(盒格可视化) / 活化传代登记 / 到期提醒 / 接种标签打印
- 标签打印中心：模板设计器 + 打印队列
- 导入导出中心
- 字典管理
- 系统：用户 / 审计日志 / 备份恢复 / 设置

---

## 11. 错误处理
- 导入：行级错误收集、部分成功、原始行留痕、清晰报告。
- 打印：代理离线→任务留 pending、队列可见、30s 超时；代理通道共享密钥鉴权。
- 登录：JWT + 连续失败锁定。
- DB：WAL + busy_timeout；`tx()` 保证多步写原子；备份=VACUUM INTO；恢复先留底。
- 校验只在边界（导入行、表单输入），内部信任。

---

## 12. 测试策略
- 单元：列映射、基因型多值解析、按介质周期算到期日、位置路径解析。
- API 集成：Fastify inject 跑 登录/CRUD/导入/打印队列/到期计算。
- E2E：沿用用户 `verify_ui_vXXX.py` 习惯——Python 脚本打服务端跑关键链路；UI 黄金路径用浏览器实测。
- 打印：真实 Zebra/BarTender 实测。

---

## 13. 部署
- Windows；server 以 Node 常驻（PM2 或开机脚本）；`print-agent` 装在接打印机的那台 PC。
- 单文件 SQLite 便于备份；局域网访问，不暴露公网。

---

## 14. 借鉴 / 拷贝清单（含许可）

| 能力 | 来源 | 许可 | 处置 |
|---|---|---|---|
| `connection.js`（tx/backupDb/WAL） | brc-helper-v2（自有） | 自有 | ✅直接拷 |
| auth/audit/ipLimit 中间件 | brc-helper-v2 | 自有 | ✅拷骨架改字段 |
| `print-agent`（Electron+ws） | brc-helper-v2 | 自有 | ✅拷 + 适配 |
| 标签设计器 `labelUtil.ts` + 设计页 | brc-helper-v2 | 自有 | ✅拷骨架 |
| `excel_upload` 表 + 列映射思路 | brc-helper-v2 | 自有 | ✅拷骨架 |
| `excel-import.js` 事务 | brc-helper-v2 | 自有 | ⚠️**用 `tx()` 重写**（其 `db.transaction()` 在 node:sqlite 不存在，原样拷会崩） |
| MCP Server + REST AI 网关 + 作用域令牌 | brc-helper-v2 | 自有 | ✅拷架构适配（`/api/ai/tools`+`/api/ai/invoke`+`mcp-server/`） |
| SKILL.md 模式（AI 接入指南/权限矩阵/硬规则） | brc-helper-v2 | 自有 | ✅拷模式，改业务 |
| 样本接收→处理→结果回写 生命周期 | Senaite / Baobab LIMS | GPL/AGPL | ⚠️只借思路，不并代码 |
| 盒-架-格 多级定位模型 | OBF/freezed | GPL | ⚠️只借数据模型思路 |
| ZPL/条码打印备选 | openlabel/zebra_day/labelforge | 多为宽松 | ⚠️对照，主用 brc print-agent |
| 统计图表 + 地图 | Apache ECharts | Apache-2.0 | ✅可直接用（打包离线 GeoJSON） |

> 许可说明：brc 件为自有可直接拷；Senaite/Baobab/freezed 为 GPL/AGPL 传染性许可，**只读思路、自行实现**，以保持本系统许可宽松/私有。

---

## 15. 非目标（YAGNI）
- 不接 GGCE / GRIN-Global。
- 不做引进/分发审批流（那是 brc 的领域）。
- 不强制实时台帐（遵循非实时补录）。
- DNA 五阶段不建独立流转表（轻量列）。
- 不暴露公网、不做多租户。

---

## 16. 待定项（不阻塞设计，可在实施期确认）
1. **打印机型号与标签纸尺寸**、走 Zebra 还是 BarTender 通道（机器上有 `Documents\BarTender`、`Documents\Zebra`，需确认）。
2. **地图底图**：LAN 离线方案默认用 ECharts + 打包 GeoJSON；若需真实街道瓦片另议。
3. **历史数据迁移（可选）**：把两份 `.base` 里的既有记录一次性导入新库（解析代码已验证可行），是否纳入首期。
4. 到期提醒阈值 N 天（默认 30）与介质周期表的具体值。
5. **AI 平台连通性实测**：三种接法已通用提供（MCP-HTTP / MCP-stdio / REST+OpenAPI），实施期逐个实测主流 AI（Claude/Cursor/ChatGPT/国产办公 AI）实际表现即可，无需为每个平台定制界面。

---

## 17. 设计系统与品质基线（Awwwards 级，项目硬标准）

> 原则：本项目**整体按 Awwwards 级品质打造**——不是通用后台模板，而是一套有辨识度的"编辑 × 精密仪器"设计系统。每块 UI 完成后走**截图自检→挑刺→迭代**回路。起点参考并优化 brc-helper-v2 的设计令牌（自有项目，可自由复用改进）。

**基调**：苔绿(moss)主 accent + acid 高亮 + 墨/纸底；强字重层次、等宽 tabular 数字、克制留白、专业耐看。

**设计令牌（CSS 变量 + `data-theme`）**
- 色：`--ink`、`--paper`、`--accent`(苔绿默认)、`--accent-2`(acid)、语义 `--ok/--warn/--danger/--info`；中性 `ash-0..900`。
- 字：自托管 **Inter**(UI/正文) + **JetBrains Mono**(代码/编号/数字) woff2（放 `client/public/fonts/`，离线）；中文系统栈 `"PingFang SC","Microsoft YaHei","Noto Sans SC"`；`font-variant-numeric: tabular-nums`；标签用 uppercase + 字距。
- 间距 4/8/12/16/24/32/48/64；圆角令牌（brutalist=0 与 soft=可配）；分层阴影；栅格。
- 动效：时长 120/200/320ms，缓动 `cubic-bezier(.2,.8,.2,1)`；hover/focus/route 过渡；骨架屏。

**主题**：亮/暗双模 + 多 accent 预设（苔绿/海青/琥珀/紫红/石墨）+ 管理员自定义主色；用户选择存 localStorage 按人记忆。

**组件质感**：统一 Button/Card/Input/Select/Modal/Toast/Badge/NavRail/PageHeader/表格/空态/加载态/错误态，均按上述令牌实现，杜绝默认样式。

**数据可视化与地图**：ECharts 定制主题（取自令牌、含暗色）；地图定制分区着色（按基因型/国别）、点位聚类。

## 18. 性能与大数据量（万级→数十万级）
- 后端：分页（limit/offset 或 keyset）+ 排序/筛选走查询参数；对 `sample_no/card_no/country/genotype/isolate_no/到期日期` 建索引；统计用 SQL 聚合；地图点接口只回经纬度+最小字段，必要时服务端网格聚合。
- 前端：表格/长列表**虚拟滚动**(react-window)；地图点位**聚类/抽稀**；路由懒加载；骨架屏。
- DB：WAL（已具备）+ 新增索引。

## 19. 打印引擎（完整版，修订 §7.3）

> 打印是实验室核心工作流，作为**阶段 5** 完整实现。

**模板 = 可设计、可共享**
- `label_template` 扩展：`shape`(rect/square/rounded/circle)、`width/height`(mm)、`dpi`、`elements_json`(元素数组)、`output_kind`(html/zpl 提示)、`is_preset`、`created_by/updated_by`、`version`。
- 元素：文本(绑定字段或静态)、条码、二维码、DataMatrix、一维码(EAN/UPC/Code39)、线条、矩形；每元素 x/y/w/h(mm)+字号+绑定字段。
- **可视化设计器**：选尺寸/形状 + 元素列表 + **实时预览**（数值定位；拖拽为增强）。
- **权限**：admin **和 editor 都能**新建/编辑模板；**所有登录用户可见**（viewer 只读+可打印预览）。存 DB、共享。

**两类预设模板（字段绑定）**
- 培养物标签：菌株号 / 分离年份 / 介质 / 代数(传代次数) / 最近活化日 / 位置(盒-孔) / 条码或二维码(绑菌株号)。
- 寄主接种标签：菌株号 / 接种日期 / 批次 / 寄主·品种 / 处理编号 / 条码。

**渲染双路径 + 连接方式（用户自选）**
- **HTML 渲染**（bwip-js 生成各类条码为 dataURL 嵌入）→ **系统驱动打印机**（Electron 静默打印，适用热敏/热转印/激光/喷墨，含 USB 本地）。
- **ZPL 渲染**（由元素生成 ^XA… 含 ^BY/^BC/^BQ/^BX 等）→ **网络直发 IP:端口(9100)**（Zebra 等，小标签精度/速度最佳）。
- **BarTender**：代理侧调用 BarTender 自动化（高级，可选；无则回退驱动）。
- `@page` 按每标签实际尺寸；一批可按尺寸/形状混排。

**多代理 / 多打印机 / 多终端**
- 每个 print-agent 启动时注册 `agentId + 名称 + 打印机列表 + 传输能力(driver/zpl/barcode types)` 到服务器；服务器持有**多连接 Map**（现 `fastify.printAgent` 单一，需改）。
- 打印中心选：对象(菌株/管/寄主接种) → 勾选记录(批量) → 模板 → 目标代理/打印机 + 传输方式 → **预览(HTML)** → 打印；作业按目标 agent 路由；队列状态回写。
- 任意终端可发起；代理不直连数据库，数据由服务器渲染层提供。

**码制（尽量全）**：bwip-js 覆盖 Code128/Code39/EAN13/EAN8/UPC/ITF/…；QR；DataMatrix；PDF417。HTML 用 bwip-js；ZPL 用对应原生 ^B* 指令。

**与扫码闭环**：接种/取样时扫码枪/摄像头（阶段2-C 已建）定位记录，再一键打印对应标签。

---

## 20. 在线地图底图（已定方案，暂缓实现）

地图默认仍为**离线矢量世界图**（ECharts geo + 自托管 world.json，100% 内网可用）。实验室"偶尔能上外网"，故在线瓦片作为**可选模式**排到最后做：

- 实现：新增 Leaflet "在线瓦片"模式（复用同一套 `/api/stats/map` 数据 + 基因型着色/图例/缩放逻辑）；联网可选在线，断网回退离线。
- 底图（均 **WGS-84、国内不纠偏**，符合用户要求）：
  - **OSM + CARTO(Positron)**：免 key，零配置默认；
  - **天地图**：免费 key（设置页留输入框），境内最稳；
  - **HERE / MapTiler**：免费额度 key，境外好。
- 需一个"地图设置"处填各服务商 key（天地图/HERE）。Google/高德/百度**不采用**（前者境内不可用、后者需纠偏）。
- 另需一张 **code→国家名映射** 才能做"按国家填色 choropleth"，一并排在最后。
