import { getDb, get, run, all } from './connection.js';
import { seedCounters } from '../services/fta-numbering.js';
import { runPrintUnconfirmedBackfill } from '../services/print-dispatch-audit.js';
import crypto from 'crypto';

export function runMigrations() {
  const db = getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS user (
      id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'viewer', display_name TEXT, status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now')), last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS login_log (
      id TEXT PRIMARY KEY, user_id TEXT, username TEXT, action TEXT, ip TEXT, detail TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS login_lock (
      id TEXT PRIMARY KEY, username TEXT NOT NULL, locked_until TEXT, reason TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT, record_id TEXT, action TEXT,
      before_json TEXT, after_json TEXT, user_id TEXT, username TEXT, ip_address TEXT,
      timestamp TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS app_setting (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS sys_message (
      id TEXT PRIMARY KEY, user_id TEXT, role TEXT, type TEXT, title TEXT, body TEXT,
      ref_table TEXT, ref_id TEXT, is_read INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS sys_message_read (
      user_id TEXT NOT NULL, message_id TEXT NOT NULL, read_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, message_id)
    );
    CREATE TABLE IF NOT EXISTS ai_token (
      id TEXT PRIMARY KEY, name TEXT, role TEXT NOT NULL DEFAULT 'viewer', token_hash TEXT NOT NULL,
      scopes_json TEXT, expires_at TEXT, status TEXT DEFAULT 'active', last_used_at TEXT,
      use_count INTEGER DEFAULT 0, created_by TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS code_value (
      id TEXT PRIMARY KEY, group_code TEXT NOT NULL, code TEXT NOT NULL,
      title_zh TEXT, title_en TEXT, sort_order INTEGER DEFAULT 0, UNIQUE(group_code, code)
    );
    CREATE TABLE IF NOT EXISTS storage_node (
      id TEXT PRIMARY KEY, parent_id TEXT, kind TEXT, code TEXT, name TEXT, meta_json TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS label_template (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT, width REAL DEFAULT 50, height REAL DEFAULT 30,
      layout_json TEXT, elements_json TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS print_job (
      id TEXT PRIMARY KEY, status TEXT DEFAULT 'pending', template_id TEXT, items_json TEXT,
      printer_name TEXT, html TEXT, created_at TEXT DEFAULT (datetime('now')), completed_at TEXT, error TEXT
    );
    CREATE TABLE IF NOT EXISTS excel_upload (
      id TEXT PRIMARY KEY, filename TEXT NOT NULL, uploaded_at TEXT DEFAULT (datetime('now')),
      uploaded_by TEXT, row_count INTEGER DEFAULT 0, import_mode TEXT DEFAULT 'replace', target TEXT,
      raw_columns_json TEXT, raw_rows_json TEXT, mapping_json TEXT
    );
    CREATE TABLE IF NOT EXISTS upload_file (
      id TEXT PRIMARY KEY, original_name TEXT, stored_name TEXT, mime TEXT, size INTEGER,
      uploaded_by TEXT, ref_table TEXT, ref_id TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS fta_batch (
      id TEXT PRIMARY KEY, batch_no TEXT UNIQUE, send_date TEXT, send_year TEXT, card_type TEXT,
      quantity INTEGER DEFAULT 0, card_no_start TEXT, card_no_end TEXT, recipient TEXT, country TEXT,
      contact TEXT, address TEXT, courier TEXT, tracking_no TEXT, status TEXT DEFAULT 'issued',
      note TEXT, created_by TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS fta_return (
      id TEXT PRIMARY KEY, batch_id TEXT, return_date TEXT, return_year TEXT, sender TEXT,
      quantity INTEGER DEFAULT 0, country TEXT, province TEXT, courier TEXT, tracking_no TEXT,
      note TEXT, created_by TEXT, created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (batch_id) REFERENCES fta_batch(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS fta_card (
      id TEXT PRIMARY KEY, card_no TEXT UNIQUE, batch_id TEXT, sample_count INTEGER DEFAULT 1,
      storage_node_id TEXT, country TEXT, sample_year TEXT, province TEXT, return_date TEXT,
      note TEXT, created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (batch_id) REFERENCES fta_batch(id) ON DELETE SET NULL
    );
    CREATE TABLE IF NOT EXISTS fta_sample (
      id TEXT PRIMARY KEY, sample_no TEXT UNIQUE, card_id TEXT, well_no INTEGER,
      host TEXT, variety TEXT, sampler TEXT, collect_year TEXT, collect_month TEXT, collect_day TEXT,
      nearby_town TEXT, longitude REAL, latitude REAL, country TEXT, province TEXT, old_card_no TEXT, note TEXT,
      extract_status TEXT DEFAULT '未开始', extract_date TEXT, extract_operator TEXT, dna_location_node_id TEXT,
      pcr_status TEXT DEFAULT '未开始', pcr_date TEXT, seq_status TEXT DEFAULT '未开始', seq_date TEXT,
      result_status TEXT DEFAULT '未结果', genotype_json TEXT DEFAULT '[]', isolate_id TEXT,
      created_by TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT,
      FOREIGN KEY (card_id) REFERENCES fta_card(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sample_country ON fta_sample(country);
    CREATE INDEX IF NOT EXISTS idx_sample_result ON fta_sample(result_status);
    CREATE INDEX IF NOT EXISTS idx_sample_host ON fta_sample(host);
    CREATE INDEX IF NOT EXISTS idx_sample_year ON fta_sample(collect_year);
    CREATE INDEX IF NOT EXISTS idx_sample_card ON fta_sample(card_id);
    CREATE INDEX IF NOT EXISTS idx_card_batch ON fta_card(batch_id);
    CREATE INDEX IF NOT EXISTS idx_return_batch ON fta_return(batch_id);
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS isolate (
      id TEXT PRIMARY KEY, isolate_no TEXT UNIQUE, isolation_year TEXT, country TEXT, region TEXT,
      host TEXT, source_sample_id TEXT, source_org TEXT, note TEXT, last_activation_date TEXT,
      created_by TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS tube (
      id TEXT PRIMARY KEY, isolate_id TEXT, storage_node_id TEXT, medium TEXT DEFAULT 'water',
      filled_date TEXT, status TEXT DEFAULT '在存', note TEXT, created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (isolate_id) REFERENCES isolate(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS subculture_event (
      id TEXT PRIMARY KEY, isolate_id TEXT, operator TEXT, activation_date TEXT, result TEXT,
      return_date TEXT, new_tube_id TEXT, medium TEXT, note TEXT, created_by TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (isolate_id) REFERENCES isolate(id) ON DELETE SET NULL
    );
    CREATE INDEX IF NOT EXISTS idx_isolate_no ON isolate(isolate_no);
    CREATE INDEX IF NOT EXISTS idx_isolate_country ON isolate(country);
    CREATE INDEX IF NOT EXISTS idx_tube_isolate ON tube(isolate_id);
    CREATE INDEX IF NOT EXISTS idx_sc_isolate ON subculture_event(isolate_id);
  `);
  // 来源院所（获取来源单位，如科研院所）：存量库幂等补列（新库建表已含）
  try { db.exec('ALTER TABLE isolate ADD COLUMN source_org TEXT'); } catch (e) { /* 已存在 */ }
  // 阶段N（操作员工作流）：工作记录 / 巡检 / 阈值规则
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_record (
      id TEXT PRIMARY KEY, user_id TEXT, operator TEXT, op_date TEXT, op_type TEXT,
      count INTEGER DEFAULT 0, isolate_ids_json TEXT, note TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS inspection (
      id TEXT PRIMARY KEY, user_id TEXT, operator TEXT, inspect_date TEXT, category TEXT,
      isolate_id TEXT, isolate_no TEXT, issue TEXT, note TEXT, status TEXT DEFAULT 'open',
      batch_id TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS inspection_batch (
      id TEXT PRIMARY KEY, user_id TEXT, operator TEXT, inspect_date TEXT,
      scope_type TEXT DEFAULT 'all', scope_node_id TEXT, scope_path TEXT, category TEXT DEFAULT 'tube',
      status TEXT DEFAULT 'open', submitted_at TEXT,
      checked_count INTEGER, abnormal_count INTEGER, normal_count INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS threshold_rule (
      id TEXT PRIMARY KEY, key TEXT UNIQUE, label_zh TEXT, days INTEGER, ref TEXT,
      enabled INTEGER DEFAULT 1, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS user_pref (
      user_id TEXT, key TEXT, value TEXT,
      PRIMARY KEY (user_id, key)
    );
    CREATE INDEX IF NOT EXISTS idx_inspection_isolate ON inspection(isolate_id);
    CREATE INDEX IF NOT EXISTS idx_inspection_status ON inspection(status);
    CREATE INDEX IF NOT EXISTS idx_inspection_batch_user ON inspection_batch(user_id, status);
    CREATE INDEX IF NOT EXISTS idx_work_record_date ON work_record(op_date);
    -- v1.30.9（S4）：批量补录幂等键缓存（与业务写入同事务落库，重放直接返回首次响应，不重复写记录/审计）
    CREATE TABLE IF NOT EXISTS work_record_dedupe (
      user_id TEXT NOT NULL, request_id TEXT NOT NULL, status INTEGER NOT NULL,
      response_json TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, request_id)
    );
  `);
  // 巡检批次（v1.20.9）：inspection 关联批次 —— 批内异常上报与自动补的「正常」记录同批挂账
  try { db.exec('ALTER TABLE inspection ADD COLUMN batch_id TEXT'); } catch (e) { /* 已存在 */ }
  // 稳定性加固（v1.21.2）：巡检建批时冻结应检菌株名单，并单独记范围外异常数，避免提交前挪管导致计数矛盾
  for (const [col, ddl] of [['scope_isolate_ids_json', 'TEXT'], ['out_of_scope_abnormal_count', 'INTEGER DEFAULT 0']]) {
    try { db.exec(`ALTER TABLE inspection_batch ADD COLUMN ${col} ${ddl}`); } catch (e) { /* 已存在 */ }
  }
  // 批次索引必须在补列之后建（旧库此列刚补上，新库建表已含）
  db.exec('CREATE INDEX IF NOT EXISTS idx_inspection_batch ON inspection(batch_id)');
  // subculture_event 扩展列（幂等）：kind = 操作类型 'plate'(转平板/活化) | 'tube'(转冻存管保存)
  for (const [col, ddl] of [['kind', 'TEXT']]) {
    try { db.exec(`ALTER TABLE subculture_event ADD COLUMN ${col} ${ddl}`); } catch (e) { /* 已存在 */ }
  }
  // subculture_event 关联工作记录（幂等）
  try { db.exec('ALTER TABLE subculture_event ADD COLUMN work_record_id TEXT'); } catch (e) { /* 已存在 */ }
  // label_template 扩展列（幂等）
  for (const [col, ddl] of [
    ['shape', "TEXT DEFAULT 'rect'"], ['dpi', 'INTEGER DEFAULT 203'], ['output_kind', "TEXT DEFAULT 'html'"],
    ['is_preset', 'INTEGER DEFAULT 0'], ['created_by', 'TEXT'], ['updated_by', 'TEXT'], ['version', 'INTEGER DEFAULT 1'], ['updated_at', 'TEXT'],
  ]) { try { db.exec(`ALTER TABLE label_template ADD COLUMN ${col} ${ddl}`); } catch (e) { /* 已存在 */ } }
  // print_job 队列管理扩展列（幂等）：agent_id/transport/render_kind/dispatched + kind/data_json/bt_name/dispatched_at
  // 状态机：pending(未派发/代理离线) → queued(已派发待回执) → completed|error|cancelled
  // kind/data_json/bt_name：BarTender 渠道需代理拿到原始记录数据（CSV 喂模板）+ 选定的模板显示名，随任务快照存储以便补发。
  for (const [col, ddl] of [
    ['agent_id', 'TEXT'], ['transport', "TEXT DEFAULT 'driver'"], ['render_kind', "TEXT DEFAULT 'html'"], ['dispatched', 'INTEGER DEFAULT 0'],
    ['kind', "TEXT DEFAULT 'culture'"], ['data_json', "TEXT DEFAULT '[]'"], ['bt_name', 'TEXT'], ['dispatched_at', 'TEXT'],
  ]) { try { db.exec(`ALTER TABLE print_job ADD COLUMN ${col} ${ddl}`); } catch (e) { /* 已存在 */ } }
  // 打印设备协议档案（v1.22 安全地基）：每台代理上报的打印机一行，记录品牌识别与管理员确认的直发协议。
  // 安全规则：confirmed_at 为空 = 禁止直发原始指令；verified_at = 校准测试签已成功出纸。
  db.exec(`
    CREATE TABLE IF NOT EXISTS print_printer (
      agent_id TEXT NOT NULL, printer_name TEXT NOT NULL,
      display_name TEXT, description TEXT, raw_target TEXT,
      brand TEXT DEFAULT 'unknown', brand_label TEXT, family TEXT DEFAULT 'unknown',
      protocol TEXT DEFAULT 'driver', confirmed_at TEXT, confirmed_by TEXT, verified_at TEXT,
      sensor TEXT DEFAULT 'gap', gap_mm REAL DEFAULT 2, offset_x_mm REAL DEFAULT 0, offset_y_mm REAL DEFAULT 0,
      rotation INTEGER DEFAULT 0, dpi INTEGER DEFAULT 203, darkness INTEGER DEFAULT 10,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT,
      PRIMARY KEY (agent_id, printer_name)
    );
  `);
  // 打印代理运行时配置中心（v1.30.0）：服务端保存每台代理的 zplPrinters / bartender 运行时配置。
  // source='local' 时代理按本机 agent.json 工作；source='server' 时以本表为权威（WS 下发、免重启）。
  // applied_version/ack_* 记录代理最近一次确认（失败时 ack_error 存逐项原因）。
  // history 每代理保留最近 20 版（保存时修剪），回滚 = 历史内容复制成新版本。
  db.exec(`
    CREATE TABLE IF NOT EXISTS print_agent_config (
      agent_id TEXT PRIMARY KEY,
      source TEXT NOT NULL DEFAULT 'local',
      config_json TEXT NOT NULL DEFAULT '{}',
      version INTEGER NOT NULL DEFAULT 0,
      applied_version INTEGER NOT NULL DEFAULT 0,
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
    CREATE INDEX IF NOT EXISTS idx_agent_config_history ON print_agent_config_history(agent_id, version DESC);
  `);
  // F1 编号引擎：计数器表 + 导入档案表（fta_import 本步只建表，F2/F4 使用）
  db.exec(`
    CREATE TABLE IF NOT EXISTS fta_no_counter (
      scope TEXT PRIMARY KEY, next_no INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS fta_import (
      id TEXT PRIMARY KEY, kind TEXT, filename TEXT, stored_path TEXT, meta_json TEXT,
      total_rows INTEGER, matched_count INTEGER, unmatched_json TEXT, imported_by TEXT,
      imported_at TEXT DEFAULT (datetime('now')), note TEXT
    );
  `);
  // F1 幂等加列：样品等位明细/采样表存档字段、卡片回关联收样流水
  for (const [tbl, col] of [
    ['fta_sample', 'alleles_json'], ['fta_sample', 'sampling_json'], ['fta_card', 'return_id'],
  ]) { try { db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} TEXT`); } catch (e) { /* 已存在 */ } }
  // F6 送测批次 + 结果文件：轻量关联（一个样品同一时间只属一个送测批次，重新送测=改列+审计留痕；
  // 结果文件路径绑在样品上，可整批同一路径也可单样独立路径）
  for (const [tbl, col, ddl] of [
    ['fta_sample', 'seq_batch_id', 'TEXT'], ['fta_sample', 'result_file_path', 'TEXT'],
  ]) { try { db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${ddl}`); } catch (e) { /* 已存在 */ } }
  db.exec(`
    CREATE TABLE IF NOT EXISTS fta_seq_batch (
      id TEXT PRIMARY KEY, batch_no TEXT UNIQUE NOT NULL, sent_date TEXT, lab TEXT, note TEXT,
      created_by TEXT, created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sample_seq_batch ON fta_sample(seq_batch_id);
  `);
  // F8 库存采购统计：采购批次 + 损耗流水。库存 = 采购 − 发放 − 损耗。
  // 采购批次（fta_purchase）：每笔入库一条，card_type 可空（历史老批次可能没记类型，统计时单独归「未记类型」桶）。
  // 损耗流水（fta_loss）：独立流水（与 fta_return 同风格，逐次记录不挂采购批）——损耗可能跨采购批、
  // 且符合项目「独立流水 + 非实时补录」既有原则。quantity CHECK>0，业务日期可空（事后补录）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS fta_purchase (
      id TEXT PRIMARY KEY, card_type TEXT, quantity INTEGER NOT NULL CHECK(quantity > 0),
      purchase_date TEXT, supplier TEXT, note TEXT, created_by TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS fta_loss (
      id TEXT PRIMARY KEY, card_type TEXT, quantity INTEGER NOT NULL CHECK(quantity > 0),
      loss_date TEXT, reason TEXT, note TEXT, created_by TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_purchase_card_type ON fta_purchase(card_type);
    CREATE INDEX IF NOT EXISTS idx_loss_card_type ON fta_loss(card_type);
  `);
  // B 阶段（引物库）：引物单体 + 引物对。位置为自由文本（用户裁决：不挂存储树、不精确到孔位）。
  // MW/Tm 入库以保留手改覆盖值；自动算值在 services/primer.js，序列变更且未显式带 mw/tm 时重算。
  db.exec(`
    CREATE TABLE IF NOT EXISTS primer (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, sequence TEXT NOT NULL,
      mod_5p TEXT, mod_3p TEXT, purity TEXT, form TEXT,
      scale_nmol REAL, od260 REAL, mw REAL, tm REAL,
      conc REAL, conc_unit TEXT, remaining REAL, remaining_unit TEXT, low_threshold REAL, tubes_remaining INTEGER,
      location TEXT, supplier TEXT, order_no TEXT, order_date TEXT, note TEXT,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS primer_pair (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, forward_id TEXT, reverse_id TEXT,
      target TEXT, marker TEXT, expected_size TEXT, note TEXT,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT,
      FOREIGN KEY (forward_id) REFERENCES primer(id),
      FOREIGN KEY (reverse_id) REFERENCES primer(id)
    );
    CREATE INDEX IF NOT EXISTS idx_primer_name ON primer(name);
    CREATE INDEX IF NOT EXISTS idx_pair_forward ON primer_pair(forward_id);
    CREATE INDEX IF NOT EXISTS idx_pair_reverse ON primer_pair(reverse_id);
  `);
  // 存量库补列：v1.19.1 引物「剩余几管」（expected_size 改 TEXT 只影响新库，
  // SQLite 亲和规则下旧 INTEGER 列存范围文本值无损，无需迁移）。
  try { db.exec('ALTER TABLE primer ADD COLUMN tubes_remaining INTEGER'); } catch (e) { /* 已存在 */ }
  // C 阶段（文件库，link-first）：库根目录 + 文件索引。文件本体留在原位置（含 OneDrive 路径），
  // 系统只存索引；可选上传模式的副本存 data/uploads/files/ 目录，库里只加索引行不进 blob。
  // 唯一性只约束 link 模式（upload 记录无根目录概念，rel_path 存原始文件名仅用于展示）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS file_root (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, note TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS file_entry (
      id TEXT PRIMARY KEY, root_id TEXT, rel_path TEXT NOT NULL,
      name TEXT NOT NULL, ext TEXT, size INTEGER, mtime TEXT,
      category TEXT, note TEXT, storage TEXT DEFAULT 'link',
      upload_path TEXT, missing INTEGER DEFAULT 0, missing_at TEXT,
      cloud INTEGER DEFAULT 0, created_by TEXT,
      created_at TEXT DEFAULT (datetime('now')), updated_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_file_link_unique ON file_entry(root_id, rel_path) WHERE storage = 'link';
    CREATE INDEX IF NOT EXISTS idx_file_entry_root ON file_entry(root_id);
    CREATE INDEX IF NOT EXISTS idx_file_entry_missing ON file_entry(missing);
  `);
  // 存储树分域：菌域(isolate) 与 FTA DNA 域(fta_dna) 分开互不混用；子节点强制继承上级 domain。
  // 存量树全部归菌域——FTA DNA 此前孔位 0 使用，用户已裁决存量归菌域（UPDATE 只补 NULL，幂等）。
  try { db.exec('ALTER TABLE storage_node ADD COLUMN domain TEXT'); } catch (e) { /* 已存在 */ }
  run("UPDATE storage_node SET domain='isolate' WHERE domain IS NULL");
  // 会话令牌版本：改密 / 降权 / 停用时递增，令旧 JWT 立即失效（幂等补列，存量默认 0）。
  try { db.exec('ALTER TABLE user ADD COLUMN token_version INTEGER DEFAULT 0'); } catch (e) { /* 已存在 */ }
  // 打印任务份数持久化：离线补发（redispatch）复用原始 copies，避免丢份数。
  try { db.exec('ALTER TABLE print_job ADD COLUMN copies INTEGER DEFAULT 1'); } catch (e) { /* 已存在 */ }
  // 菌株生命周期状态：在保（默认）/ 污染淘汰 / 失活 / 移出（幂等补列，存量全归「在保」）
  try { db.exec("ALTER TABLE isolate ADD COLUMN status TEXT DEFAULT '在保'"); } catch (e) { /* 已存在 */ }
  run("UPDATE isolate SET status='在保' WHERE status IS NULL");
  // v1.29.2 补录口径：status_date 记录「当前状态生效的业务日期」。
  // 补录只能改历史，不改当前状态——除非补录日期严格晚于该日期（恢复）；
  // 存量行留 NULL，由服务层回退到历史事件里归一化后的最晚业务日期。
  try { db.exec('ALTER TABLE isolate ADD COLUMN status_date TEXT'); } catch (e) { /* 已存在 */ }
  // v1.29.2 补录只留历史：applied=0 表示该事件是「事后补录的旧事」，不参与状态/时钟/库存的现态计算。
  try { db.exec('ALTER TABLE subculture_event ADD COLUMN applied INTEGER DEFAULT 1'); } catch (e) { /* 已存在 */ }
  run('UPDATE subculture_event SET applied=1 WHERE applied IS NULL');
  // v1.30.8（H5）：事件业务日期不可变快照。写入时固化，普通编辑关联冻存管不追溯改变；
  // 存量行不回填（缺证据保持 NULL，由读取端回退自身 activation/return 或标未知）。
  for (const [col, ddl] of [['business_date', 'TEXT'], ['business_date_source', 'TEXT']]) {
    try { db.exec(`ALTER TABLE subculture_event ADD COLUMN ${col} ${ddl}`); } catch (e) { /* 已存在 */ }
  }
  // v1.30.8（H1）：人工状态更正独立来源记录（保留原 status_date 与审计，用于守卫与追溯）。
  db.exec(`
    CREATE TABLE IF NOT EXISTS isolate_status_correction (
      id TEXT PRIMARY KEY,
      isolate_id TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT,
      effective_date TEXT,
      source TEXT,
      note TEXT,
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (isolate_id) REFERENCES isolate(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_iso_status_corr_iso_date ON isolate_status_correction(isolate_id, effective_date DESC);
  `);
  // v1.29.2 打印派发幂等：每次派发递增 dispatch_attempt，代理回执必须原样带回，防止迟到/重复回执。
  try { db.exec('ALTER TABLE print_job ADD COLUMN dispatch_attempt INTEGER DEFAULT 0'); } catch (e) { /* 已存在 */ }
  run('UPDATE print_job SET dispatch_attempt=0 WHERE dispatch_attempt IS NULL');
  // v1.30.7（P2-14）未确认派发持久化：派发成功即记 unconfirmed_dispatch=1 + last_dispatched_at（出纸状态未知）；
  // 收到回执（completed/error/cancelled）、人工确认完成或取消后清零。重开改派弹窗仍能如实提示「上次派发未回执」。
  for (const [col, ddl] of [
    ['unconfirmed_dispatch', 'INTEGER DEFAULT 0'],
    ['last_dispatched_at', 'TEXT'],
    // v1.30.10（D3，第三批打印可靠性整改）：独立保存「最后一次未确认派发的实际工位与编号」，
    // 改派/发送失败回滚后仍能指向真正上次派发的代理，不再被当前排队归属（agent_id）或新编号冒充。
    ['last_dispatched_agent_id', 'TEXT'],
    ['last_dispatched_attempt', 'INTEGER'],
  ]) { try { db.exec(`ALTER TABLE print_job ADD COLUMN ${col} ${ddl}`); } catch (e) { /* 已存在 */ } }
  run('UPDATE print_job SET unconfirmed_dispatch=0 WHERE unconfirmed_dispatch IS NULL');
  // v1.30.10（D4）：升级前的未确认派发一次性回填（旧库升级后补打仍能提示「上次派发未回执」）。
  // 只对审计时间线有可靠证据且无后续完结的 pending 行写入未确认三字段；未知项只进只读报告不改；
  // 绝不改业务字段、绝不发任何打印消息；app_setting 中的 marker + COALESCE 保证重复迁移幂等。
  try {
    const bf = runPrintUnconfirmedBackfill({ all, get, run });
    if (!bf.skipped && ((bf.backfilled && bf.backfilled.length) || (bf.unknown && bf.unknown.length))) {
      console.log(`[schema] 打印未确认派发回填：回填 ${bf.backfilled?.length || 0} 条，未知待人工核对 ${bf.unknown?.length || 0} 条（只读报告：scripts/print-dispatch-audit.mjs）`);
    }
  } catch (e) {
    console.error('[schema] 打印未确认派发回填失败（不阻断启动，下次启动重试）:', e?.message || e);
  }
  // 高频查询与统计索引（幂等，存量库零破坏）
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_storage_parent ON storage_node(parent_id);
    CREATE INDEX IF NOT EXISTS idx_storage_kind_domain ON storage_node(kind, domain);
    CREATE INDEX IF NOT EXISTS idx_tube_slot_status ON tube(storage_node_id, status);
    CREATE INDEX IF NOT EXISTS idx_sample_dna_loc ON fta_sample(dna_location_node_id);
    CREATE INDEX IF NOT EXISTS idx_card_return ON fta_card(return_id);
    CREATE INDEX IF NOT EXISTS idx_card_storage ON fta_card(storage_node_id);
    CREATE INDEX IF NOT EXISTS idx_subculture_iso_kind_date ON subculture_event(isolate_id, kind, activation_date);
    CREATE INDEX IF NOT EXISTS idx_inspection_iso_date ON inspection(isolate_id, inspect_date, created_at);
    CREATE INDEX IF NOT EXISTS idx_sysmsg_dedup ON sys_message(type, ref_table, ref_id, created_at);
  `);
  // 大数据量稳定性加固（v1.25.5）：高频列表/审计/队列查询补充索引（幂等，存量库零破坏）。
  // 注意：audit_log 的时间列名是 timestamp（不是 created_at），索引按实际列建立。
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_audit_table_created ON audit_log(table_name, timestamp DESC);
    CREATE INDEX IF NOT EXISTS idx_print_job_status_created ON print_job(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_sysmsg_created ON sys_message(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_isolate_status_no ON isolate(status, isolate_no);
    CREATE INDEX IF NOT EXISTS idx_tube_status_iso_date ON tube(status, isolate_id, filled_date DESC);
    CREATE INDEX IF NOT EXISTS idx_login_log_created ON login_log(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_subculture_iso_date_desc ON subculture_event(isolate_id, activation_date DESC, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_subculture_new_tube ON subculture_event(new_tube_id);
  `);
  cleanTrailingWs(); // 脏编号清洗必须在计数器播种之前（播种按清洗后的值解析）
  seedCounters();
  seedLabelPresets();
  seedBoxLabelPreset();
  seedSettings();
  seedDict();
  seedStatus();
  seedExtras();
  seedThresholdRules();
  seedPrimerDict();
  seedFileDict();
  run("INSERT INTO app_setting (key,value) VALUES ('version','1.0.0') ON CONFLICT(key) DO UPDATE SET value=excluded.value");
}

// F1 一次性数据清洗（幂等，每次迁移执行）：样品号/卡号首尾不可见字符（\t \n \r 空格）trim。
// 冲突保护：trim 后与表内其他记录撞车（含两条脏数据互撞、与干净值撞车）的整组跳过并告警，
// 不更新——避免触发 UNIQUE 约束或错并两条记录。
function cleanTrailingWs() {
  for (const [table, col] of [['fta_sample', 'sample_no'], ['fta_card', 'card_no']]) {
    const rows = all(`SELECT id, ${col} AS v FROM ${table} WHERE ${col} IS NOT NULL AND ${col} != ''`);
    const groups = new Map();
    for (const r of rows) {
      const t = String(r.v).replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
      let g = groups.get(t);
      if (!g) { g = []; groups.set(t, g); }
      g.push(r);
    }
    for (const [t, g] of groups) {
      const dirty = g.filter(r => String(r.v) !== t);
      if (!dirty.length) continue;
      if (g.length > 1) {
        console.warn(`[migrate] ${table}.${col} 跳过清洗：trim 后 ${JSON.stringify(t)} 与其他 ${g.length - 1} 条记录冲突`);
        continue;
      }
      run(`UPDATE ${table} SET ${col}=? WHERE id=?`, [t, dirty[0].id]);
    }
  }
}

// 标签模板预设：仅当表为空时插入（不覆盖用户已有模板）
function seedLabelPresets() {
  const c = get('SELECT COUNT(*) c FROM label_template');
  if (c && c.c > 0) return;
  const put = (name, type, elements) => run('INSERT INTO label_template (id,name,type,width,height,shape,dpi,output_kind,elements_json,is_preset) VALUES (?,?,?,?,?,?,?,?,?,1)',
    [crypto.randomUUID(), name, type, 50, 30, 'rounded', 203, 'html', JSON.stringify(elements)]);
  put('培养物标签·预设', 'culture', [
    { type: 'text', bind: 'isolate_no', x: 2, y: 2, fontSize: 10 },
    { type: 'text', bind: 'location', x: 2, y: 9, fontSize: 7 },
    { type: 'text', bind: 'last_activation_date', x: 2, y: 14, fontSize: 7 },
    { type: 'barcode', symbology: 'code128', bind: 'code', x: 2, y: 19, w: 34, h: 8 },
  ]);
  put('寄主接种标签·预设', 'host', [
    { type: 'text', bind: 'isolate_no', x: 2, y: 2, fontSize: 9 },
    { type: 'text', bind: 'date', x: 2, y: 8, fontSize: 7 },
    { type: 'text', bind: 'batch', x: 2, y: 13, fontSize: 7 },
    { type: 'barcode', symbology: 'code128', bind: 'code', x: 2, y: 18, w: 34, h: 8 },
  ]);
}

// 冻存盒标签预设（v1.26.0）：独立幂等种入——存量库已有其它模板时也能补上；
// 预设不可改删（标签路由统一拦截），因此 guard 只需判断「这个类型的预设是否已存在」。
function seedBoxLabelPreset() {
  const c = get("SELECT COUNT(*) c FROM label_template WHERE is_preset=1 AND type='box'");
  if (c && c.c > 0) return;
  const elements = [
    { type: 'text', bind: 'name', x: 2, y: 1.5, fontSize: 10 },
    { type: 'text', bind: 'path', x: 2, y: 7, fontSize: 6.5 },
    { type: 'text', bind: 'capacity', x: 2, y: 11, fontSize: 6 },
    { type: 'barcode', symbology: 'code128', bind: 'code', x: 2, y: 15, w: 34, h: 8 },
  ];
  run('INSERT INTO label_template (id,name,type,width,height,shape,dpi,output_kind,elements_json,is_preset) VALUES (?,?,?,?,?,?,?,?,?,1)',
    [crypto.randomUUID(), '冻存盒标签·预设', 'box', 50, 25, 'rounded', 203, 'html', JSON.stringify(elements)]);
}

function seedSettings() {
  const c = get('SELECT COUNT(*) c FROM app_setting');
  if (c && c.c > 0) return;
  const defaults = {
    language: 'zh', version: '0.1.0',
    'auth.session_hours': '24', 'auth.lock_threshold': '5', 'auth.lock_minutes': '10',
    'backup.enabled': 'true', 'backup.interval_hours': '24', 'backup.retention_days': '30',
    'upload.max_mb': '30', 'print.agent_token': ''
  };
  for (const [k, v] of Object.entries(defaults)) run('INSERT OR IGNORE INTO app_setting (key, value) VALUES (?,?)', [k, v]);
}

function seedDict() {
  const c = get('SELECT COUNT(*) c FROM code_value');
  if (c && c.c > 0) return;
  const ins = (g, code, zh, en = '', order = 0) =>
    run('INSERT OR IGNORE INTO code_value (id, group_code, code, title_zh, title_en, sort_order) VALUES (?,?,?,?,?,?)',
      [crypto.randomUUID(), g, code, zh, en, order]);
  const countries = [['CN','中国'],['JP','日本'],['KR','韩国'],['VN','越南'],['BD','孟加拉国'],['PK','巴基斯坦'],['KZ','哈萨克斯坦'],['KG','吉尔吉斯斯坦'],['PH','菲律宾'],['NP','尼泊尔'],['BT','不丹'],['LA','老挝'],['TH','泰国'],['ID','印度尼西亚'],['GE','格鲁吉亚'],['IN','印度'],['UZ','乌兹别克斯坦'],['TW','台湾'],['MY','马来西亚'],['IR','伊朗'],['IQ','伊拉克']];
  countries.forEach(([code, zh], i) => ins('country', code, zh, code, i));
  const provinces = ['北京市','天津市','河北省','山西省','内蒙古自治区','辽宁省','吉林省','黑龙江省','上海市','江苏省','浙江省','安徽省','福建省','江西省','山东省','河南省','湖北省','湖南省','广东省','广西壮族自治区','海南省','重庆市','四川省','贵州省','云南省','西藏自治区','陕西省','甘肃省','青海省','宁夏回族自治区','新疆维吾尔自治区'];
  provinces.forEach((zh, i) => ins('province', String(i + 1), zh, '', i));
  ins('card_type', 'std4', '4样品标准卡', '', 0); ins('card_type', 'mini2', '2样品迷你卡或裁切卡', '', 1);
  ['EMS', 'FedEX', 'DHL', 'SF express', '自己带走'].forEach((s, i) => ins('courier', s, s, '', i));
  ins('host', 'potato', '马铃薯', '', 0); ins('host', 'tomato', '番茄', '', 1); ins('host', 'unknown', '未注明', '', 2);
  ins('medium', 'water', '水', '', 0); ins('medium', 'ln2', '液氮', '', 1); ins('medium', 'dmso', 'DMSO', '', 2);
  ['EU_13_A2','EU_8_A1','EU_37_A2','EU_22_A2','US_1','US-11','KR_1_A1','SIB-1_A1','Other'].forEach((g, i) => ins('genotype', g, g, '', i));
  ins('medium_cycle', 'water', '12', '', 0); ins('medium_cycle', 'ln2', '60', '', 1); ins('medium_cycle', 'dmso', '60', '', 2);
}

// 阶段状态/结果状态字典：独立于 seedDict 的 count-guard，始终 INSERT OR IGNORE，保证存量库升级后也补齐
function seedStatus() {
  const ins = (g, code, zh, order = 0) =>
    run('INSERT OR IGNORE INTO code_value (id, group_code, code, title_zh, title_en, sort_order) VALUES (?,?,?,?,?,?)',
      [crypto.randomUUID(), g, code, zh, '', order]);
  ['未开始','进行中','完成','失败'].forEach((s, i) => ins('stage_status', s, s, i));
  ['未结果','成功','Failed','存疑','对照'].forEach((s, i) => ins('result_status', s, s, i));
  ['成功','未成功'].forEach((s,i)=>ins('subculture_result', s, s, i));
  ['在存','耗完','移出'].forEach((s,i)=>ins('tube_status', s, s, i));
}

// 阶段N（操作员工作流）字典：独立于 seedDict 的 count-guard，始终 INSERT OR IGNORE，保证存量库补齐
function seedExtras() {
  const ins = (g, code, zh, order = 0) =>
    run('INSERT OR IGNORE INTO code_value (id, group_code, code, title_zh, title_en, sort_order) VALUES (?,?,?,?,?,?)',
      [crypto.randomUUID(), g, code, zh, '', order]);
  [['activate','活化'],['plate','转板(转培养皿)'],['tube','转冻存管'],['discard','淘汰/丢弃'],['medium','转接培养基']]
    .forEach(([code, zh], i) => ins('op_type', code, zh, i));
  [['contaminated','污染'],['nogrowth','未生长'],['abnormal','形态/生长异常'],['suspect','疑似染菌'],['other','其他'],['nolabel','编号缺失']]
    .forEach(([code, zh], i) => ins('inspect_issue', code, zh, i));
  // 转板/转接培养基用的「培养基」预设（v1.20.12 需求 5）：与 medium（冻存管介质：水/液氮/DMSO）是两回事
  [['pda','PDA（马铃薯葡萄糖琼脂）'],['ryea','黑麦A培养基（RYA）'],['v8','V8 汁琼脂'],['oatmeal','燕麦片琼脂'],['carrot','胡萝卜琼脂'],['other','其他']]
    .forEach(([code, zh], i) => ins('culture_medium', code, zh, i));
}

// 引物库（B 阶段）种子：三个新字典分组 + primer.low 阈值规则。
// 走「始终 INSERT OR IGNORE」而非 seedDict 的整表 count-guard——这些是新分组，要给
// 非空的存量库补种（code_value 非空时 count-guard 永不触发，见 CLAUDE.md 坑位）；
// OR IGNORE 按 (group_code,code) 去重，不覆盖用户后续改动。
function seedPrimerDict() {
  const ins = (g, code, zh, order = 0) =>
    run('INSERT OR IGNORE INTO code_value (id, group_code, code, title_zh, title_en, sort_order) VALUES (?,?,?,?,?,?)',
      [crypto.randomUUID(), g, code, zh, '', order]);
  ['无','FAM','HEX','VIC','NED','PET','BHQ1','MGB','M13 tail'].forEach((s, i) => ins('primer_mod', s, s, i));
  ['desalt','HPLC','PAGE'].forEach((s, i) => ins('primer_purity', s, s, i));
  ['干粉','液体'].forEach((s, i) => ins('primer_form', s, s, i));
  run("INSERT OR IGNORE INTO threshold_rule (id, key, label_zh, days, ref, enabled) VALUES (?, 'primer.low', '引物低量提醒', 0, '', 1)",
    [crypto.randomUUID()]);
}

// 文件库（C 阶段）种子：file_category 分组（protocol/会议PPT/文献/报告/其他，admin 可在字典管理改）。
// 同走「始终 INSERT OR IGNORE」，给非空存量库补种且不覆盖用户改动。
function seedFileDict() {
  const ins = (g, code, zh, order = 0) =>
    run('INSERT OR IGNORE INTO code_value (id, group_code, code, title_zh, title_en, sort_order) VALUES (?,?,?,?,?,?)',
      [crypto.randomUUID(), g, code, zh, '', order]);
  [['protocol', 'protocol'], ['meeting_ppt', '会议PPT'], ['literature', '文献'], ['report', '报告'], ['other', '其他']]
    .forEach(([code, zh], i) => ins('file_category', code, zh, i));
}

// 阈值规则：仅当表为空时插入（不覆盖用户已有规则）
function seedThresholdRules() {
  const c = get('SELECT COUNT(*) c FROM threshold_rule');
  if (c && c.c > 0) return;
  const ins = (key, label_zh, days, ref) =>
    run('INSERT INTO threshold_rule (id, key, label_zh, days, ref) VALUES (?,?,?,?,?)',
      [crypto.randomUUID(), key, label_zh, days, ref]);
  ins('tube.water', '水介质冻存管', 365, '');
  ins('plate.check', '转板后检查', 30, '');
  ins('activate.to_tube', '活化后转管', 14, '');
  ins('tube.ln2', '液氮管', 1825, '');
}
