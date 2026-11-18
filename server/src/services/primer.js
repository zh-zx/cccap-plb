// 引物序列与理化参数计算：零依赖自实现（规格 §1——npm 无靠谱独立 Tm 包，不引 primer3：重且 GPL 传染）。
// Tm：Bolton-McCarthy 盐校正近似，固定 [Na⁺]=50mM（用户裁决不做盐浓度设置）：
//   Tm = 81.5 + 16.6·log₁₀[Na⁺] + 41·GC占比 − 675/N
// MW：ssDNA 单链分子量 = Σ碱基残基 − 61.96（5' 羟基校正）；简并码（R/Y/…）无单一分子量，跳过不计。
const SEQ_RE = /^[ACGTURYSWKMBDHVN]+$/;

// 去空格/连字符、转大写；非法字符抛 400 语义错误（路由转 reply.status(400)）
export function normalizeSequence(raw) {
  const seq = String(raw || '').replace(/[\s-]/g, '').toUpperCase();
  if (!seq) { const e = new Error('序列不能为空'); e.statusCode = 400; throw e; }
  if (!SEQ_RE.test(seq)) { const e = new Error('序列含非法字符，仅允许 ACGTU 与 IUPAC 简并码（RYSWKMBDHVN）'); e.statusCode = 400; throw e; }
  return seq;
}

// GC 占比分子分母只计 ACGT（简并码排除），长度项 675/N 的 N 按全序列长度
export function gcFraction(seq) {
  let gc = 0, bases = 0;
  for (const c of String(seq || '').toUpperCase()) {
    if (c === 'G' || c === 'C') { gc++; bases++; }
    else if (c === 'A' || c === 'T' || c === 'U') bases++;
  }
  return bases ? gc / bases : 0;
}

export function calcTm(seq) {
  const n = String(seq || '').length;
  if (!n) return null;
  const tm = 81.5 + 16.6 * Math.log10(0.05) + 41 * gcFraction(seq) - 675 / n;
  return Math.round(tm * 10) / 10;
}

// Wallace 经验粗值（对照显示用）：2×(A+T) + 4×(G+C)，非 ACGTU 字符跳过
export function calcWallace(seq) {
  let at = 0, gc = 0;
  for (const c of String(seq || '').toUpperCase()) {
    if (c === 'A' || c === 'T' || c === 'U') at++;
    else if (c === 'G' || c === 'C') gc++;
  }
  return 2 * at + 4 * gc;
}

const BASE_MW = { A: 313.21, T: 304.2, C: 289.18, G: 329.21, U: 305.2 };

// ssDNA MW；全序列无 ACGTU 碱基（如纯简并码）时返回 null
export function calcMW(seq) {
  let sum = 0;
  for (const c of String(seq || '').toUpperCase()) {
    const m = BASE_MW[c];
    if (m) sum += m;
  }
  if (!sum) return null;
  return Math.round((sum - 61.96) * 100) / 100;
}
