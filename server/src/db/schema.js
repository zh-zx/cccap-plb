import { getDb, get, run } from './connection.js';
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
  seedSettings();
  seedDict();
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
  const countries = [['CN','中国'],['JP','日本'],['KR','韩国'],['VN','越南'],['BD','孟加拉国'],['PK','巴基斯坦'],['KZ','哈萨克斯坦'],['KG','吉尔吉斯斯坦'],['PH','菲律宾'],['NP','尼泊尔'],['BT','不丹'],['LA','老挝'],['TH','泰国'],['IDN','印度尼西亚'],['GEO','格鲁吉亚'],['IND','印度'],['UZ','乌兹别克斯坦'],['TW','台湾'],['MY','马来西亚'],['IR','伊朗'],['IQ','伊拉克']];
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
