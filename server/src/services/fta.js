// 伪基因型 → 结果状态（历史 bitable 把 Failed/存疑/chk 混在基因型里）
// ASCII 键大小写不敏感：failed/FAILED/CHK 均识别；先按原文查（覆盖 '存疑' 等非 ASCII 键）。
const PSEUDO = { failed: 'Failed', '存疑': '存疑', chk: '对照' };
export function mapPseudoGenotype(g) {
  const raw = String(g).trim();
  const key = PSEUDO[raw] !== undefined ? raw : raw.toLowerCase();
  if (PSEUDO[key]) return { result_status: PSEUDO[key], genotype: null };
  // 分析师命名变体（Z_Failed / Z-Failed / zfailed 等）同为检测失败；真基因型名（EU_13_A2 等）不含 fail
  if (/fail/i.test(raw)) return { result_status: 'Failed', genotype: null };
  return { result_status: '成功', genotype: raw };
}
export function parseGenotypes(v) {
  if (Array.isArray(v)) return v.map(x => String(x).trim()).filter(Boolean);
  const s = String(v ?? '').trim();
  if (!s) return [];
  if (s.startsWith('[')) { try { return JSON.parse(s).map(x => String(x).trim()).filter(Boolean); } catch { return []; } }
  return s.split(/[,，、|;；]/).map(x => x.trim()).filter(Boolean);
}
export function serializeGenotypes(arr) { return JSON.stringify(parseGenotypes(arr)); }
// 月份规整：完整英语月份名与标准缩写（大小写不敏感，去尾点）→ 1–12 数字字符串；
// 不做盲目 slice(0,3)，避免 "maybe" / "marchant" 等非月份词误匹配。
const MONTHS = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};
export function normalizeMonth(v) {
  const s = String(v ?? '').trim();
  if (!s) return s;
  if (/^\d+$/.test(s)) { const n = Number(s); return n >= 1 && n <= 12 ? String(n) : s; }
  const key = s.toLowerCase().replace(/\.+$/, '');
  const m = MONTHS[key];
  return m ? String(m) : s;
}
// 规整一行(表单或导入)为可入库对象；genotype 可为字符串或数组
export function normalizeSample(input = {}) {
  const list = parseGenotypes(input.genotype ?? input.genotype_json);
  const p = list.map(mapPseudoGenotype);
  const genotypes = p.filter(x => x.genotype).map(x => x.genotype);
  let result_status = input.result_status || (list.length ? '成功' : '未结果');
  if (p.some(x => x.result_status === 'Failed')) result_status = 'Failed';
  else if (p.some(x => x.result_status === '存疑')) result_status = '存疑';
  else if (p.some(x => x.result_status === '对照')) result_status = '对照';
  // 数字规整：字符串先去掉全部空白（容忍 "23. 5347 " 这类中间误敲的空格）；非数值 → null
  const num = (x) => {
    const s = typeof x === 'string' ? x.replace(/\s+/g, '') : x;
    return s === '' || s == null || Number.isNaN(Number(s)) ? null : Number(s);
  };
  const rawLat = num(input.latitude);
  const rawLng = num(input.longitude);
  const latitude = rawLat !== null && rawLat >= -90 && rawLat <= 90 ? rawLat : null;
  const longitude = rawLng !== null && rawLng >= -180 && rawLng <= 180 ? rawLng : null;
  return {
    ...input,
    longitude, latitude, well_no: num(input.well_no),
    genotype_json: serializeGenotypes(genotypes), result_status,
  };
}
