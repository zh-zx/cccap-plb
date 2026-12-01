// F1 编号引擎：样品号解析/归一化/计数器分配/存量播种
// 通用格式 {国家码}-{YYYY}-{序号}（序号从 01 起，不足两位补零，满 99 自然进位三位）。
// 中国特例 CN-YYYY-{GB省码2位}{省内序号}，如 CN-2019-5320 = 云南省 序号 20；序号按「年+省」各自计数。
import { all, get, run, tx } from '../db/connection.js';

// 省名 → GB/T 2260 两位码（字典 province 的 code 是 1..31 顺序号、不是国标码，故内置此映射，不动字典）
export const PROVINCE_CODE = {
  北京市: '11', 天津市: '12', 河北省: '13', 山西省: '14', 内蒙古自治区: '15',
  辽宁省: '21', 吉林省: '22', 黑龙江省: '23', 上海市: '31', 江苏省: '32', 浙江省: '33',
  安徽省: '34', 福建省: '35', 江西省: '36', 山东省: '37', 河南省: '41', 湖北省: '42',
  湖南省: '43', 广东省: '44', 广西壮族自治区: '45', 海南省: '46', 重庆市: '50',
  四川省: '51', 贵州省: '52', 云南省: '53', 西藏自治区: '54', 陕西省: '61',
  甘肃省: '62', 青海省: '63', 宁夏回族自治区: '64', 新疆维吾尔自治区: '65',
};
export const PROVINCE_NAME = Object.fromEntries(Object.entries(PROVINCE_CODE).map(([n, c]) => [c, n]));

// 导入匹配统一走归一化：去连字符/空格/下划线/句点并大写（测序仪/分析师系统常无连字符）；F2/F4 复用。
// 兼容中文输入法的全角横线/破折号/全角句点/全角下划线（TH—2026—02、TH－2026－03 这类手输形态）——
// 只影响匹配环节，从不用于写库，放宽不会污染数据。
const NO_STRIP = /[-\s_.．＿－—–‐−]/g;
export function normalizeNo(s) {
  return String(s ?? '').replace(NO_STRIP, '').toUpperCase();
}

// 解析样品号 → { cc, year, prov?(仅CN), serial }；不匹配返回 null
export function parseSampleNo(no) {
  const s = String(no ?? '').trim().toUpperCase();
  const m = /^([A-Z0-9]+)-(\d{4})-(\d+)$/.exec(s);
  if (!m) return null;
  const [, cc, year, rest] = m;
  if (cc === 'CN') {
    if (rest.length < 3) return null; // 省码 2 位 + 序号至少 1 位
    const serial = rest.slice(2);
    if (+serial < 1) return null; // 序号必须 ≥1
    return { cc, year, prov: rest.slice(0, 2), serial: +serial };
  }
  if (+rest < 1) return null;
  return { cc, year, serial: +rest };
}

function scopeKey(cc, year, code) { return cc === 'CN' ? `CN-${year}-${code}` : `${cc}-${year}`; }
function formatNo(cc, year, code, serial) {
  const pad = String(serial).padStart(2, '0'); // 100 自然进位成三位（如 CN-2026-53100）
  return cc === 'CN' ? `CN-${year}-${code}${pad}` : `${cc}-${year}-${pad}`;
}
function provCodeOf(province) {
  const code = province ? PROVINCE_CODE[province] : null;
  if (!code) throw new Error('中国编号必须提供省码映射表内的省份名称');
  return code;
}

function existsNo(handle, no) {
  return !!(
    handle.get('SELECT 1 FROM fta_sample WHERE sample_no=?', [no])
    || handle.get('SELECT 1 FROM fta_card WHERE card_no=?', [no])
  );
}

// 在给定执行句柄（tx 的 {run,get} 或全局）上对 scope 生成 count 个不撞车的编号并推进计数器
function allocateIn(handle, { country, year, province, count }) {
  const cc = String(country).toUpperCase();
  const code = cc === 'CN' ? provCodeOf(province) : null;
  const scope = scopeKey(cc, year, code);
  const row = handle.get('SELECT next_no FROM fta_no_counter WHERE scope=?', [scope]);
  let cur = row ? row.next_no : 1;
  if (!row) handle.run('INSERT INTO fta_no_counter (scope, next_no) VALUES (?,?)', [scope, cur]);
  const nos = [];
  let guard = 0;
  while (nos.length < count) {
    if (++guard > count + 10000) throw new Error(`编号段 ${scope} 冲突过多，无法分配`);
    const candidate = formatNo(cc, year, code, cur++);
    if (existsNo(handle, candidate)) continue;
    nos.push(candidate);
  }
  handle.run('UPDATE fta_no_counter SET next_no=? WHERE scope=?', [cur, scope]);
  return nos;
}

// 批量分配；独立调用自开事务，路由大事务传 handle 复用（node:sqlite 无嵌套 BEGIN）
export function allocateMany(opts, handle = null) {
  if (handle) return allocateIn(handle, opts);
  return tx(h => allocateIn(h, opts));
}

// 预览：按当前计数器跳过已有撞车号计算、不落库不推进
export function previewAllocation({ country, year, province, count }) {
  const cc = String(country).toUpperCase();
  const code = cc === 'CN' ? provCodeOf(province) : null;
  const scope = scopeKey(cc, year, code);
  const row = get('SELECT next_no FROM fta_no_counter WHERE scope=?', [scope]);
  let cur = row ? row.next_no : 1;
  const handle = { get };
  const nos = [];
  let guard = 0;
  while (nos.length < count) {
    if (++guard > count + 10000) break;
    const candidate = formatNo(cc, year, code, cur++);
    if (existsNo(handle, candidate)) continue;
    nos.push(candidate);
  }
  return nos;
}

// 存量播种：从 fta_sample.sample_no 与 fta_card.card_no 解析各 scope 的 max 序号，next_no = max+1。
// 仅在 scope 不存在时插入（INSERT OR IGNORE）：已分配过的计数器绝不回退。返回播种的 scope 数。
export function seedCounters() {
  const maxes = new Map();
  const track = (raw) => {
    const p = parseSampleNo(raw);
    if (!p) return;
    const scope = scopeKey(p.cc, p.year, p.prov);
    const cur = maxes.get(scope);
    if (cur === undefined || p.serial > cur) maxes.set(scope, p.serial);
  };
  for (const r of all("SELECT sample_no FROM fta_sample WHERE sample_no IS NOT NULL AND sample_no != ''")) track(r.sample_no);
  for (const r of all("SELECT card_no FROM fta_card WHERE card_no IS NOT NULL AND card_no != ''")) track(r.card_no);
  let seeded = 0;
  for (const [scope, max] of maxes) {
    const res = run('INSERT INTO fta_no_counter (scope, next_no) VALUES (?,?) ON CONFLICT(scope) DO NOTHING', [scope, max + 1]);
    if (res.changes > 0) seeded++;
  }
  return seeded;
}
