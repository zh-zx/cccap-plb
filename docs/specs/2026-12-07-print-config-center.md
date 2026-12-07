# 打印配置中心设计（Print Config Center）

- 日期：2026-12-07
- 状态：已实施（v1.30.0，2026-12-07，P0/P1/P2 全部完成；真机端到端验收见 §7，待现场执行）
- 需求来源：用户 2026-12-07——「bartender 要到一个 json 下去调，很麻烦，没有一个可视化的便捷的调整窗口……能不能把打印的功能都融合进去，在不影响现有功能的基础上。」
- 关联文档：`docs/specs/2026-10-09-cccap-plb-design.md` §19、`docs/plans/2026-12-02-print-engine-upgrade.md`、`docs/specs/ui-design-constitution.md`

## 1. 背景与问题

### 1.1 现状（代码依据）

| 事实 | 位置 |
|---|---|
| 打印代理配置在启动时只读一次，改 `agent.json` 必须重启代理 | `print-agent/main.js:16-67`（`loadConfig()` → `const CONFIG`） |
| BarTender（enabled/exe/templates/dataDir/args）与网络直发地址（zplPrinters）只存在于本机 `agent.json` | `print-agent/main.js:22-64`、`print-agent/配置说明.md`（明写「改完配置后重启代理」） |
| 代理窗口只读（服务器/状态/打印机/日志），无任何配置控件 | `print-agent/index.html`、`print-agent/preload.js` |
| 打印中心缺 BarTender 模板时只能提示「到 agent.json 添加并重启代理」 | `client/src/pages/print/PrintCenter.tsx` 禁用原因文案 |
| 打印机队列名映射 `print.printer_aliases` 是 `app_setting` 里的裸 JSON，只能人肉编辑 | `server/src/routes/print.js:201-232` |
| 已有可复用底座：WS 鉴权通道、内存代理注册表、`profiles` 下发先例、打印设备校准页、`app_setting` 设置、本机一键启动代理 | `server/src/routes/print.js:34-99、143-164`，`client/src/pages/print/Devices.tsx` |
| 代理对未知 WS 消息类型静默忽略（新增消息对旧代理安全） | `print-agent/main.js:275-300` |

### 1.2 问题清单

1. BarTender 模板增删改必须远程到代理机器改 JSON + 重启，零基础用户不可用。
2. 网络直发打印机地址（zplPrinters）同样只能本地改。
3. 打印机队列名映射（printer_aliases）是裸 JSON。
4. 多台代理机器的配置分散，管理员无法集中查看/维护/回滚。
5. 改完配置后代理端没有任何「是否生效/为什么没生效」的反馈。

## 2. 目标与非目标

### 目标

- 服务端集中保存每台代理的**运行时打印配置**；网页可视化编辑，字段带白话说明。
- 在线代理保存即生效，**无需重启**；离线代理上线后自动应用。
- 代理端本地校验 + fail-safe：**坏配置整份拒绝、旧配置继续可用**，错误逐条回报。
- 收编三类配置：BarTender、zplPrinters 网络直发地址、`print.printer_aliases`。
- 全量兼容：旧版代理、手工编辑 `agent.json`、现有三种打印通道与协议安全门禁**零改动**。

### 非目标（明确不做）

- 不改出纸字节、不改协议门禁、不改校准测试签流程。
- 不远程修改引导配置（`serverUrl`/`token`/`agentName`/`caCert`/TLS）——连接参数必须留在本地。
- 不做 `.btw` 模板文件的跨机器分发（文件仍需存在于代理机器本地，网页只引用路径）。
- 不做 BarTender 模板内容编辑（`.btw` 用 BarTender 官方软件设计）。

## 3. 总体设计

### 3.1 架构

```
┌────────── Web（React，#/print/devices 新增「代理配置」页签）──────────┐
│  读取/保存/检测/导入/回滚  ── HTTP /api/print/agent-configs/*          │
└───────────────────────────────┬───────────────────────────────────────┘
                                ▼
┌────────── 服务端 Fastify ─────────────────────────────────────────────┐
│  print_agent_config / print_agent_config_history（SQLite，幂等建表）   │
│  printAgents（内存 Map，WS 会话与能力快照）                            │
└───────────────────────────────┬───────────────────────────────────────┘
                                ▼  WS
        agent_config / agent_config_validate  →（下发）
        agent_config_ack / agent_config_validate_result ←（回报）
                                ▼
┌────────── print-agent（Electron 托盘）────────────────────────────────┐
│  bootstrap：agent.json 连接参数（不可远程改）                          │
│  runtime：zplPrinters / bartender（可整份热替换，无需重启）           │
│  config-validate.js：纯函数校验（可单测）                              │
└───────────────────────────────────────────────────────────────────────┘
```

### 3.2 配置分层

| 层 | 内容 | 来源 | 是否可远程改 | 生效方式 |
|---|---|---|---|---|
| bootstrap | serverUrl、token、agentName、caCert、tlsInsecure、allowRemoteConfig、allowedExeDirs | agent.json + 环境变量 | **否** | 改后重启代理 |
| runtime | zplPrinters、bartender{enabled,exe,templates,dataDir,args} | 初始取 agent.json；连接后由服务端 `source` 决定权威 | 是 | WS 下发，内存热替换 |

- **远程配置不落盘**（不写回 `agent.json`）：代理重启后先按本地配置工作，连上服务器即应用服务端配置。理由：避免网页配置与手工 JSON 互相覆盖；「接管后」服务端始终是权威。
- `allowRemoteConfig`（agent.json，默认 `true`）：本地总开关，置 `false` 时代理拒绝一切远程配置并回报原因（安全逃生通道）。
- `allowedExeDirs`（agent.json，可选）：BarTender 自定义安装目录白名单（默认只允许 `%ProgramFiles%` 与 `%ProgramFiles(x86)%`）。

### 3.3 数据模型（幂等新增，不动已有表）

```sql
CREATE TABLE IF NOT EXISTS print_agent_config (
  agent_id TEXT PRIMARY KEY,
  source TEXT NOT NULL DEFAULT 'local',        -- local=本地 agent.json 为准；server=网页配置为准
  config_json TEXT NOT NULL DEFAULT '{}',      -- { zplPrinters, bartender }
  version INTEGER NOT NULL DEFAULT 0,
  applied_version INTEGER NOT NULL DEFAULT 0,  -- 代理 ack 成功的最新版本
  ack_at TEXT, ack_error TEXT,
  updated_by TEXT, updated_at TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS print_agent_config_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  config_json TEXT NOT NULL,
  saved_by TEXT, saved_at TEXT DEFAULT (datetime('now')),
  UNIQUE (agent_id, version)
);
```

- 每个代理一行，按 `agent_id` 隔离（BarTender 装在哪台机、模板文件在哪台机都可能不同）。
- 历史每代理保留最近 20 版（保存时修剪）；回滚 = 把历史版本内容写成新版本。
- 首次见到支持远程配置的代理时：建行 `source='local'、version=0、config_json=代理上报的 runtime 快照`，仅作展示基线，不改变代理行为。

### 3.4 WS 协议（纯增量，旧代理忽略未知类型）

**register 扩展**（代理 → 服务端，新增字段）：

```json
{
  "type": "register",
  "...": "原有字段不变",
  "configApi": 2,
  "configState": {
    "allowRemote": true,
    "source": "local|server",
    "version": 7,
    "appliedVersion": 7,
    "runtime": { "zplPrinters": {}, "bartender": {} }
  }
}
```

- `configApi` 缺省 = 旧版代理：服务端不下发任何配置消息，网页显示「升级代理后可用」。
- `configState.runtime` 是代理**当前实际生效**的配置，供网页「从代理导入」与只读展示。

**服务端 → 代理**：

| 消息 | 载荷 | 语义 |
|---|---|---|
| `agent_config` | `{ type, version, config }` | 应用配置（整份校验，失败保留旧配置） |
| `agent_config` | `{ type, version, useLocal: true, config: null }` | 恢复为本地 agent.json 配置 |
| `agent_config_validate` | `{ type, reqId, config }` | 只校验、不应用（网页「检测配置」按钮） |

**代理 → 服务端**：

| 消息 | 载荷 | 语义 |
|---|---|---|
| `agent_config_ack` | `{ type, version, ok, errors:[{field,message}], warnings:[], runtime, transports, rawTargets, bartenderTemplates }` | 应用结果；`ok=false` 时 runtime 不变。成功时**附带刷新后的能力字段**，服务端据此更新内存 meta（**不触发再注册**，避免下发回环） |
| `agent_config_validate_result` | `{ type, reqId, ok, errors, warnings }` | 校验结果，服务端按 reqId 匹配，5s 超时 |

**时序（保存）**：

1. 管理员保存 → 服务端结构校验 → `version+1` 写库 + 历史 → 在线则立即下发。
2. 代理收到 `agent_config` → 同步整份校验：
   - 失败：`ack ok=false` + 逐项错误，runtime 保持不变（旧配置继续打印）；
   - 成功：同步替换 runtime → `ack ok=true` 并带新能力字段。
3. 服务端收到 ack：更新 `applied_version/ack_at/ack_error`，刷新 `printAgents` meta。
4. 前端显示「已生效 vN」或「校验失败：…」。

**时序（注册）**：设备档案落库 → 下发 `profiles` → 若 `source='server'` 且 `allowRemote` 为真则下发 `agent_config` → 补发积压任务。
WS 消息有序且代理在消息处理器内**同步**应用配置，因此其后的任何 `print` 消息一定使用新配置。

**时序（检测）**：前端 POST 草稿配置 → 服务端下发 `agent_config_validate` → 代理只校验 → 结果回传 → 前端逐项展示。代理离线时按钮禁用并提示「离线无法检测，保存后上线自动校验」。

### 3.5 代理端改造

- 新增 `print-agent/config-validate.js`（纯 CommonJS，无 Electron 依赖，可 `node --test`）：
  `validateRuntimeConfig(config, { platform, allowedExeDirs, fs })` → `{ ok, errors[], warnings[], normalized }`。
- `main.js`：`CONFIG` 拆为 `BOOTSTRAP`（连接参数，只读）+ `let RUNTIME`（可替换）。
  现有引用 `CONFIG.zplPrinters` / `CONFIG.bartender` 的位置全部改读 `RUNTIME`：
  `hasZpl()`、`hasBartender()`、register 载荷（rawTargets/bartenderTemplates）、`printRaw`、`buildBtArgs`、`printBartender`、托盘/窗口信息、启动日志。
- `agent_config` 到达时：**先校验，全部通过才替换**；`useLocal:true` 时恢复为 bootstrap 携带的本地 runtime（启动时从 agent.json 解析出的那份）。
- 能力函数 `hasZpl()/hasBartender()` 基于 `RUNTIME`，因此 ack 后上报的 transports/templates 自动反映新配置。

**校验规则（代理端为最终裁决）**：

| 字段 | 规则 | 违反 |
|---|---|---|
| `bartender.enabled` | 布尔（可强转） | error |
| `bartender.exe` | enabled 时必填；绝对路径；存在且为文件；扩展名 `.exe`；`realpath` 必须位于允许目录内（默认 Program Files / Program Files (x86)，可用 agent.json `allowedExeDirs` 追加） | error |
| `bartender.templates` | 数组；`name` 非空且唯一；`btw` 绝对路径、存在、扩展名 `.btw`（大小写不敏感） | error |
| `bartender.templates` | 数量上限 50；字段长度上限 300 | error |
| `bartender.templates` | enabled 但模板为 0：允许，warning（渠道无可用模板） | warning |
| `bartender.dataDir` | 可选；设置时必须可创建/可写（`mkdir -p` + `W_OK`） | error |
| `bartender.args` | 可选字符串数组，≤12 项；占位符只允许 `{template}` `{csv}` `{printer}`；禁止换行 | error |
| `zplPrinters` | 对象；键=打印机 ID（非空，≤200）；值须匹配 `^[^:/]+:\d+$`（现有 `printRaw` 的解析格式），端口 1–65535；数量 ≤50 | error |
| `zplPrinters` | 地址不在私网段（10/8、172.16/12、192.168/16、127/8）：允许但 warning | warning |

**fail-safe 铁律**：任一 error → **整份拒绝**，runtime 不变，旧配置继续打印；错误逐条带字段名回报，网页白话展示。校验函数不得因异常崩溃（任何异常按 error 处理）。

**不变项**：CSV 生成、UTF-8 BOM、`spawn(exe, argv, {windowsHide:true})`（无 shell）、60s 超时杀进程、按模板名精确匹配、打印时刻的 `existsSync(.btw)` 复核，全部原样保留。

### 3.6 服务端接口

| 方法与路径 | 权限 | 说明 |
|---|---|---|
| `GET /api/print/agent-configs` | admin/editor/viewer（`notOperator`） | 合并「在线代理 meta」+「库中配置」：agentId、name、online、configApi、remoteAllowed、transports、rawTargets、bartenderTemplates、reportedRuntime、stored{source,version,appliedVersion,ackAt,ackError,updatedBy,updatedAt,config}、history[{version,savedBy,savedAt}] |
| `POST /api/print/agent-configs/:agentId/validate` | **adminOnly** | 下发草稿校验；在线返回逐项 errors/warnings，离线返回 `{online:false}` |
| `POST /api/print/agent-configs/:agentId/save` | **adminOnly** | 服务端结构校验 → `version+1` + 历史 + `source='server'` → 在线即下发；返回 `{version, delivered}` |
| `POST /api/print/agent-configs/:agentId/import` | **adminOnly** | 取代理上报的 `configState.runtime` 作为新配置保存（source=server）；代理离线返回 400 |
| `POST /api/print/agent-configs/:agentId/rollback` | **adminOnly** | `{version}` 从历史复制为新版本并下发 |
| `POST /api/print/agent-configs/:agentId/use-local` | **adminOnly** | `source='local'`，在线则下发 `useLocal:true` |
| `GET/PUT /api/print/aliases` | GET 全员可读（notOperator）、PUT **adminOnly** | 读写 `print.printer_aliases`；PUT 校验键格式 `agentId::printerName`、值非空、条目 ≤200 |

- 保存写 `writeAudit`：`SAVE_AGENT_CONFIG` / `ROLLBACK_AGENT_CONFIG` / `IMPORT_AGENT_CONFIG` / `RESET_AGENT_CONFIG`。
- WS 消息处理逻辑抽成可导出函数（如 `handleAgentMessage(fastify, meta, m)`），便于单测 ack / validate 分支。
- 服务端只做**结构校验**（形状、长度、数量、类型）防脏数据入库；**文件存在性等本机事实一律由代理裁决**。

### 3.7 前端 UI（`client/src/pages/print/Devices.tsx`）

页面顶部用现有 `Tabs` 原语分两个页签：

1. **打印机校准**：现有内容原样保留。
2. **代理配置**（新）：
   - 每个代理一张 `SectionCard`，头部：名称、在线徽标、传输能力、配置模式徽标（网页配置 / 本地文件 / 旧版代理 / 本机禁用远程）。
   - **BarTender 通道**：启用开关；exe 路径；模板表格（名称 / .btw 路径 / 绑定打印机，可增删行）；数据目录；高级 args（折叠，每行一个参数，占位符说明）。每项带 tooltip。
   - **网络直发地址**：打印机 ID → `IP:端口` 行编辑。
   - **状态条**：当前版本 / 已生效版本 / 最后确认时间 / 错误原因（失败时红色逐条列出）。
   - 按钮：`检测配置`（下发草稿校验）、`保存并下发`、`从代理导入`、`恢复本地配置`、`历史版本回滚`（下拉选版本）。
   - **打印机队列名映射**（P1）：键值表格，示例 `agent-B::Zebra1 → HP-Office`，保存走 `PUT /api/print/aliases`。
   - 权限：viewer/editor 只读；保存/检测/导入/回滚/aliases 仅 admin（涉及 exe 路径，收紧到 admin）。
   - 旧版代理（无 `configApi`）：整卡只读 + 「请升级 print-agent 后可在网页配置」。
   - 本机 `allowRemoteConfig=false`：只读 + 「该代理本机已禁用远程配置」。

UI 必须遵守设计宪法：只用 theme.css 令牌与 `ui.tsx` 原语，字段全部有白话说明，兼容 4 权限 / 3 设备 / 双模 5 主题。

## 4. 安全设计

### 4.1 新增攻击面分析

本次把「服务器→代理」的指令权限从「派发打印任务」扩展到「指定 BarTender 可执行文件路径」。这是唯一新增攻击面：服务器/管理员账号被攻破时，理论上可让代理执行任意 exe。

**缓解（纵深防御）**：

1. 保存/检测/导入/回滚仅 **admin**；每次写审计日志。
2. exe 必须是 `.exe` 文件，且 realpath 落在 `%ProgramFiles%` / `%ProgramFiles(x86)%`（或管理员在代理本机 `agent.json` 的 `allowedExeDirs` 显式追加的目录）。
3. 代理本机总开关 `allowRemoteConfig`，置 `false` 即彻底拒绝远程配置（不经服务器即可生效的本地否决权）。
4. `spawn` 无 shell、参数数组传递；args 占位符白名单，杜绝拼接注入。
5. .btw 只读引用（存在性 + 扩展名校验），不上传、不执行。

### 4.2 「碳带打印机卡死」红线核对

| 风险点 | 是否变化 |
|---|---|
| ZPL/TSPL 协议门禁（档案未确认/家族不符即拒发） | **不变** |
| `safety.js` 原始指令字节校验 | **不变** |
| 校准测试签流程与 verified 标记 | **不变** |
| driver/BarTender 安全路径永不被门禁拦截 | **不变** |
| zplPrinters 地址可远程改 | 新增；但地址只决定「发到哪」，错误地址仅连接失败/超时，且仍受上述门禁与本地白名单结构约束，**不会向打印机发送不匹配协议字节** |
| 坏配置 | 整份拒绝，旧配置继续用，打印不中断 |

### 4.3 其它

- 远程配置不落盘，不写 `agent.json`。
- `print.printer_aliases` 仅影响队列名映射，不改变协议选择。
- 错误信息不回传敏感路径以外内容（exe/.btw 路径本身是管理员填写的，可回显）。

## 5. 兼容性与迁移

| 场景 | 行为 |
|---|---|
| 旧版代理（register 无 `configApi`） | 不下发、不改变任何行为；网页显示升级提示 |
| 首次见到新版代理 | 建 `source='local'` 行，快照其 runtime 仅作展示，不改变行为 |
| 现有手工改 `agent.json` | `source='local'` 时完全照旧 |
| 存量数据库 | 新表幂等创建，无数据迁移 |
| 服务端重启 | 内存 meta 丢失，代理自动重连并重新注册，`source='server'` 配置自动重下发 |
| 代理机器重启 | 先按本地配置工作，连上后应用服务端配置 |

版本号：v1.30.0（`client/src/version.ts`、`client/package.json`、`CHANGELOG.md` 三处同步）。

部署顺序：先升级服务端（兼容旧代理），再逐个升级代理（重启一次即完成）。

## 6. 回滚与降级

1. **配置级**：历史版本一键回滚（写入新版本号，审计留痕）。
2. **功能级**：网页「恢复本地配置」（agent 回到 agent.json）；代理本机 `allowRemoteConfig:false`。
3. **发布级**：回退 v1.29.2，新表闲置不影响旧逻辑。

## 7. 测试计划

### 服务端（`server/test/print-config.test.js`，node:test）

- 权限：editor 保存/检测/导入/回滚 → 403；GET 正常。
- 保存：version 递增、历史落库、source 切换、审计写入。
- 在线下发：假 socket 收到 `agent_config`；离线保存返回 `delivered:false`，注册时补发。
- ack：成功更新 applied_version/ack_at；失败记录 ack_error 且 version 不前进。
- validate：reqId 匹配、超时（代理无响应）返回明确错误。
- import：在线代理快照导入；离线 400。
- use-local：source 置 local 并下发 `useLocal`。
- rollback：历史复制为新版本。
- aliases：读写、键格式校验、上限。
- 旧代理注册不收到任何新消息。

### 代理端（`print-agent/test/config-validate.test.js`，node:test）

- exe：缺失/非 .exe/不存在/白名单外 → error；Program Files 内 → ok。
- .btw：缺失/扩展名错 → error；正常 → ok。
- zplPrinters：格式错/端口越界 → error；私网/公网 → warning 差异。
- args：非法占位符/换行/超长 → error。
- 坏配置整份拒绝语义（normalized 不产生部分结果）。
- 异常输入不崩溃。

### 前端手测

- 4 权限（operator 不显示页签；viewer/editor 只读；admin 可编辑）。
- 3 设备宽度 + 双模 5 主题。
- 离线代理卡片、旧版代理卡片、allowRemote=false 卡片。
- 检测按钮：在线逐项错误；离线禁用提示。

### 端到端（真机）

1. 网页新增一个 BarTender 模板 → 代理日志显示已应用、无需重启 → 打印中心下拉出现新模板 → 实际出纸一张。
2. 故意填错 `.btw` → 检测/保存被拒绝且明确指错 → 旧配置仍可正常打印。
3. 关闭代理 → 网页改配置 → 启动代理 → 自动应用并显示已生效。
4. `npm run verify` 全绿；`cd server && npm test` 全绿。

## 8. 实施清单（按序）

### P0（v1.30.0 核心闭环） ✅

1. ✅ **代理端**：新增 `config-validate.js` + `test/config-validate.test.cjs`；`main.js` 拆 bootstrap/runtime、热替换、ack/validate 消息、`allowRemoteConfig`、fail-safe。
2. ✅ **服务端**：建表（`print_agent_config` + `print_agent_config_history`）+ 8 个接口 + WS ack/validate 处理 + 审计 + `server/test/print-config.test.js`（13 例）。
3. ✅ **前端**：打印设备页加双页签与代理配置卡（BarTender/直发地址/检测/保存/导入/回滚/状态）。

### P1（配置全部收进网页） ✅

4. ✅ zplPrinters 可视化编辑（「网络直发地址」行编辑）。
5. ✅ `print.printer_aliases` 键值表格（GET/PUT 接口 + UI，支持 `agentId::printer` 与裸键两种形态）。
6. ✅ 配置回滚 + 从代理导入（UI 已接 `/rollback`、`/import`）。

### P2（体验打磨） ✅

7. ✅ 代理窗口显示「配置来源 + 最近一次下发结果」（`index.html`/`preload.js` 新增只读区块与 `agent:config` 通道）。
8. ✅ 保存后打印中心/设备页提示文案与自动刷新（`AGENT_ONLINE_EVENT`，文案改指「打印设备 → 代理配置」）。
9. ✅ 旧版代理升级引导文案（整卡只读 + 升级提示徽标）。

## 9. 风险与开放问题

1. **BarTender 版本差异**：Starter 版不支持命令行；`/PRN=` 行为随版本不同。UI 需提示「按现场版本用高级 args 覆盖」，并提供检测/实测路径。
2. **中文/空格路径**：命令行参数需引号包裹，Windows 中文路径需真机实测。
3. **自定义安装目录**：BarTender 不在 Program Files 时，需先在该代理 `agent.json` 配 `allowedExeDirs`（首次部署时确认现场路径）。
4. **多管理员并发保存**：last-write-wins（version 递增），UI 保存后强制刷新。
5. **模板重命名**：排队中引用旧模板名的任务会失败（错误可读），需在 UI 提示。
6. **服务端库丢失/回滚**：`print_agent_config` 随数据库备份；库回退后 source 信息可能变旧，代理按当前库配置工作。
7. ~~**范围外发现（不在本次修）**：`hasZpl()` 会因环境变量 `PLB_ZPL_HOST`/`PLB_ZPL_PRINTER_ID` 上报直发能力，但 `printRaw` 只读 `CONFIG.zplPrinters`，仅设环境变量时会「上报能力却发不出」。建议后续统一（本次不扩大改动，单独记录）。~~ **已修（v1.30.1 / 代理 v2.2.1）**：启动时把两个环境变量按「env > agent.json」并入 runtime 的 `zplPrinters`（缺省标识 `zebra-1`），上报能力与实际可发地址一致。
8. **首次部署需要现场信息**：本机 BarTender 安装路径、`.btw` 模板目录清单（由用户在代理机器上确认后填入网页）。
