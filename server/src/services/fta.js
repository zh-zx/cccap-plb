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
  return s.split(/[,，、|]/).map(x => x.trim()).filter(Boolean);
}
export function serializeGenotypes(arr) { return JSON.stringify(parseGenotypes(arr)); }
// 规整一行(表单或导入)为可入库对象；genotype 可为字符串或数组
export function normalizeSample(input = {}) {
  const list = parseGenotypes(input.genotype ?? input.genotype_json);
  const p = list.map(mapPseudoGenotype);
  const genotypes = p.filter(x => x.genotype).map(x => x.genotype);
  let result_status = input.result_status || (list.length ? '成功' : '未结果');
  if (p.some(x => x.result_status === 'Failed')) result_status = 'Failed';
  else if (p.some(x => x.result_status === '存疑')) result_status = '存疑';
  const num = (x) => (x === '' || x == null || Number.isNaN(Number(x)) ? null : Number(x));
  return {
    ...input,
    longitude: num(input.longitude), latitude: num(input.latitude), well_no: num(input.well_no),
    genotype_json: serializeGenotypes(genotypes), result_status,
  };
}
