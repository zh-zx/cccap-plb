# 阶段 N（操作员工作流）实施计划

> 目标：把系统从"管理员台账"扩展为"操作人员日常实验工作流 + 管理监督"。分支 `master`，repo `C:\Users\Lenovo\cccap-plb`。逐步提交、每步 build/test 绿。

## 角色与权限（新增 operator）
- **operator（操作员）**：看 FTA/菌/存储可视化；做**批量补录**（活化/转板/转冻存管/淘汰/…）；做**巡检异常上报**；**不能**编辑主数据/字典/标签/用户/设置。
- **editor（数据管理员）**：原有主数据录入等。
- **admin（管理员）**：全部 + 字典(操作类型/巡检问题/阈值) + 用户 + 设置。
- 字典增删改为 **仅 admin**（`routes/dict.js` 的 POST/DELETE 由 canEdit → adminOnly）；新增 `requireRole('admin','editor','operator')` 之类"可操作"守卫供登记/巡检用。

## 数据模型（schema.js 幂等追加）
- `work_record`：id,user_id,operator,op_date(业务日期),op_type(code_value:op_type),count,isolate_ids_json,note,created_at。
- `subculture_event` 增列 `work_record_id TEXT`（一次补录对应一条 work_record，多条事件）。
- `inspection`：id,user_id,operator,inspect_date,category('activate'|'plate'|'tube'),isolate_id,isolate_no,issue(code_value:inspect_issue),note,status('open'|'resolved'),created_at。
- `threshold_rule`：id,key(unq),label_zh,days INTEGER(enabled),ref(可选:介质code等),enabled INTEGER,created_at。
- 字典新增组：`op_type`（活化/转板/转冻存管/淘汰丢弃/转接培养基…）、`inspect_issue`（污染/未生长/形态异常/疑似染菌/其他）。默认种子 + 管理员可增删。
- 阈值默认：`tube.water`=365天；`plate.check`=30天；`activate.to_tube`=14天；`tube.ln2`=1825天（可改/可增）。

## 后端路由
- `POST /api/work-records`（admin/editor/operator）：{op_type, op_date, isolate_ids[], note, box_id?(转冻存管时批量放入空格)} → 建 work_record + 每株一条 `subculture_event(kind=op_type, operator=登录用户, activation_date/return_date=op_date, work_record_id)`，更新 last_activation_date；转冻存管且给 box_id → 顺序占空格建 tube。返回 {id,count}。
- `GET /api/work-records?limit&operator`（本人或 admin 全部）。
- `POST /api/inspections`（admin/editor/operator）：{category, isolate_code|isolate_id, issue, note} → 解析菌株、写 inspection（operator=登录用户）。`GET /api/inspections?status&limit`（open 列表；admin 全部/本人）。
- `GET/POST/PUT/DELETE /api/thresholds`（admin）。
- `GET /api/storage/overview`（登录可见）：培养箱→冻存盒→（盒内管数/菌数/异常数）树，供 3D 可视化与操作员查看；异常来自 inspection(open)。
- 提醒：扩展 reminders：除水/介质周期外，按 threshold_rule 检查"最近一次 plate 事件超过 plate.check 天""最近 activate 超过 activate.to_tube 天"→ 给 operator 角色与 admin 投递消息（去重）。

## 前端
- **N1 操作员入口**：operator 登录后进入**精简工作台**：「FTA 卡」/「晚疫病菌」→ 病菌下：活化 / 转板 / 转冻存管 / 巡检 / 存储查看。admin/editor 保持全功能（可在导航加「操作员模式」切换）。
- **N2 批量补录页**：选操作类型(下拉，来自 op_type) + 日期 → 连续扫码/搜索加多株 → 提交（一次提交；生成工作记录+每株履历）；转冻存管可指定冻存盒批量放管。列出本人近期工作记录。
- **N3 巡检页**：选类别（活化/转板/冻存管）→ 扫/搜菌株 → 选问题(下拉 inspect_issue) + 可选备注 → 提交；列出未解决异常。
- **N4 存储 3D 可视化**：等距(iso) 3D 图标：培养箱(柜) → 冻存盒(盒) → 盒内格/管/菌/异常高亮；operator 只读、admin 同视图。数据取 `/api/storage/overview` + 既有 locations grid。
- 导航按角色裁剪（operator 只显示工作台/操作/巡检/存储） ; 管理端保留原有。

## 任务拆分（依次执行）
- N-B1 schema+角色+权限+字典组+只读约束 + 测试
- N-B2 work-records + inspections + thresholds + storage/overview + reminders 扩展 + 测试
- N-F1 操作员入口/批量补录/巡检 UI
- N-F2 3D 存储可视化（iso）+ 异常高亮
- N-F3 阈值设置 UI（系统参数/字典区）+ 提醒对象

## 验收
- operator 账号登录→只见精简工作台→批量补录(扫多株)→工作记录+每株履历；巡检验证异常；存储3D看盒/培养箱/异常。
- admin 可管操作类型/巡检问题/阈值；阈值到期提醒 operator+admin。
- 后端测试全绿；build/tsc 干净。
