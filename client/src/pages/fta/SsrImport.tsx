import { useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { FileSpreadsheet, ShieldAlert } from 'lucide-react';
import { api, getToken } from '../../api';
import { EmptyState, SectionCard, toast } from '../../components/ui';

// F4 SSR 结果 xlsx 自动导入：分析师基因型分型表（12 位点 × 等位）上传 → 自动识别列/位点 → 预览确认后才写入。
// 与 F2 同款三段式；解析失败（表头识别不出 Genotype 列）时展示探测到的表头，手动指定「样品列/基因型列」重传。
type Override = { sample_col?: number | null; genotype_col?: number | null } | null;
type IdentityT = {
  sample_col: number; sample_column: string; genotype_col: number; genotype_column: string;
  sample_col_fallback: boolean; marker_row: boolean; markers: string[]; allele_columns: number;
};
type AlleleGroup = { marker: string; alleles: (number | string | null)[] };
type MatchedT = {
  row_index: number; sample_id: string; sample_no: string; card_no: string | null;
  genotype_old: string[] | null; genotype_new: string[] | null; result_status_new: string | null;
  alleles_old: AlleleGroup[] | null; alleles_new: AlleleGroup[] | null;
  duplicates: number; writes: string[];
};
type PreviewT = {
  import_id: string; headers: string[]; total_rows: number; identity: IdentityT; mode: string;
  matched: MatchedT[]; unmatched: { row_index: number; raw: string; reason: string }[];
  genotype_dist: Record<string, number>;
};
type FailT = { import_id: string; error: string; headers: string[]; mode: string; override: Override };
type DetailT = { sample_no: string; card_no: string | null; duplicates: number; updated_cols: string[]; skipped_existing: string[] };
type ResultT = { import_id: string; mode: string; filename: string; updated: number; details: DetailT[] };
type Mode = 'fill_blank' | 'overwrite';

const MODE_LABEL: Record<Mode, string> = { fill_blank: '仅补空', overwrite: '覆盖' };
const COL_ZH: Record<string, string> = { genotype_json: '基因型', result_status: '结果状态', alleles_json: '等位数据' };
const STATUS_ZH: Record<string, string> = { 成功: '成功', Failed: '检测失败', 存疑: '存疑', 对照: '对照', 未结果: '未结果' };

// 等位组摘要：最多 3 个位点，其余收进「…等 N 个位点」（0=无峰照原样显示）
function AlleleSummary({ groups }: { groups: AlleleGroup[] | null }) {
  if (!groups || !groups.length) return <span className="muted">—</span>;
  const fmt = (g: AlleleGroup) => `${g.marker}:${g.alleles.map(v => (v === null ? '' : v)).join(',')}`;
  const head = groups.slice(0, 3).map(fmt).join(' · ');
  return (
    <span className="mono" style={{ fontSize: 'var(--fs-xs)' }}>
      {head}
      {groups.length > 3 && <span className="muted"> …等 {groups.length} 个位点</span>}
    </span>
  );
}

function GenoPair({ m }: { m: MatchedT }) {
  const show = (v: string[] | null) => (v && v.length ? v.join(', ') : '（空）');
  return (
    <div style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.6 }}>
      <span className="mono">{show(m.genotype_old)}</span> <span className="muted">→</span>{' '}
      <b className="mono">{show(m.genotype_new)}</b>
      {m.result_status_new && (
        <span className="muted" style={{ marginLeft: 6 }}>结果状态 → {STATUS_ZH[m.result_status_new] || m.result_status_new}</span>
      )}
    </div>
  );
}

export default function SsrImport() {
  const [mode, setMode] = useState<Mode>('fill_blank');
  const [preview, setPreview] = useState<PreviewT | null>(null);
  const [fail, setFail] = useState<FailT | null>(null); // 422：列识别失败，手动指定列
  const [result, setResult] = useState<ResultT | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<File | null>(null);
  const overrideRef = useRef<Override>(null); // 模式切换重传时带上同一次手动指定的列

  async function uploadFile(file: File, m: Mode, override: Override = overrideRef.current) {
    setPreview(null); setFail(null); setResult(null);
    setBusy(true);
    try {
      // multipart 上传必须裸 fetch + FormData（api() 会带 JSON Content-Type，已知坑）
      const fd = new FormData();
      fd.append('file', file);
      fd.append('mode', m);
      if (override) fd.append('override', JSON.stringify(override));
      const res = await fetch('/api/fta/ssr-import', { method: 'POST', headers: { Authorization: `Bearer ${getToken()}` }, body: fd });
      const data = await res.json().catch(() => ({}));
      if (res.status === 422 && data.headers) setFail(data as FailT);
      else if (!res.ok) throw new Error(data.error || `请求失败 ${res.status}`);
      else setPreview(data as PreviewT);
    } catch (e: any) { toast(e.message || '上传失败', 'danger'); }
    finally { setBusy(false); }
  }

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    fileRef.current = file;
    overrideRef.current = null; // 换新文件清掉上一次手动指定
    await uploadFile(file, mode, null);
    e.target.value = '';
  }

  // 模式切换后自动用同一文件（含手动指定的列）重新解析，保证预览与写入模式一致
  async function changeMode(m: Mode) {
    setMode(m);
    if (fileRef.current && (preview || fail)) await uploadFile(fileRef.current, m);
  }

  async function confirmWrite() {
    if (!preview) return;
    setBusy(true);
    try {
      const r = await api<ResultT>(`/api/fta/ssr-import/${preview.import_id}/confirm`, { method: 'POST', body: JSON.stringify({ mode }) });
      setResult(r); setPreview(null);
      toast(`已更新 ${r.updated} 个样品`, 'ok');
    } catch (e: any) { toast(e.message || '确认失败', 'danger'); }
    finally { setBusy(false); }
  }

  // 手动指定列后重传（422 面板的两个下拉）
  const [pickSample, setPickSample] = useState<number | null>(null);
  const [pickGeno, setPickGeno] = useState<number | null>(null);
  async function retryWithCols() {
    if (!fileRef.current) return;
    const override: Override = pickSample == null && pickGeno == null ? null : { sample_col: pickSample, genotype_col: pickGeno };
    overrideRef.current = override;
    await uploadFile(fileRef.current, mode, override);
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
      <SectionCard eyebrow="基因型结果" title="上传 SSR 基因型结果表（xlsx）">
        <p className="muted" style={{ margin: '0 0 var(--sp-4)', fontSize: 'var(--fs-sm)' }}>
          实验室发回的 SSR 分型 Excel（样品号 / 基因型 / 各位点等位值）。上传后系统自动认列、按样品编号对齐并给出对照预览——
          <b>点确认之前不会改动任何样品</b>。编号有没有连字符都能对上（BD202401 ≡ BD-2024-01）。
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--sp-5)', alignItems: 'flex-start' }}>
          <div className="field" style={{ minWidth: 260 }}>
            <span className="label">Excel 文件（.xlsx）</span>
            <input type="file" accept=".xlsx,.xls" onChange={onFile} disabled={busy} style={{ marginTop: 4 }} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>
              表里需要有一列「Sample Name」（样品编号）和一列「Genotype」（基因型）；各位点等位列（Pi02、Pi4B…）系统按列名或第二行位点行自动分组。
            </span>
          </div>
          <div className="field" style={{ minWidth: 260 }}>
            <span className="label">写入模式</span>
            {(['fill_blank', 'overwrite'] as Mode[]).map(m => (
              <label key={m} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 'var(--fs-sm)', cursor: 'pointer', marginTop: 4 }}>
                <input type="radio" name="ssr-mode" checked={mode === m} onChange={() => changeMode(m)} style={{ marginTop: 3 }} />
                <span>
                  <b>{MODE_LABEL[m]}</b>
                  <span className="muted" style={{ display: 'block', fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>
                    {m === 'fill_blank' ? '只填系统里还空着的基因型/等位，已有结果不动（推荐、稳妥）。' : '用表里的值替换系统已有基因型/等位（编号为空的行不会拿来清空系统）。'}
                  </span>
                </span>
              </label>
            ))}
            <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>切换模式会自动重新解析当前文件。</span>
          </div>
        </div>
        {busy && !preview && !fail && <p className="muted" style={{ marginTop: 'var(--sp-3)' }}>正在解析与对齐…</p>}
      </SectionCard>

      {!preview && !fail && !result && !busy && (
        <EmptyState icon={<FileSpreadsheet size={20} />} title="尚未上传基因型结果表"
          hint="选一份 SSR 分型 Excel；识别与预览都是只读的，确认后才写入。" />
      )}

      {fail && (
        <SectionCard eyebrow="识别结果" title="自动识别失败：请手动指定列"
          actions={<span className="pill danger"><ShieldAlert size={13} />未写入任何样品</span>}>
          <p className="muted" style={{ margin: '0 0 var(--sp-3)', fontSize: 'var(--fs-sm)' }}>{fail.error}</p>
          <p className="muted" style={{ margin: '0 0 var(--sp-3)', fontSize: 'var(--fs-sm)' }}>
            下面是系统从表里读到的列名。请在两个下拉里指出：<b>哪一列是样品编号</b>、<b>哪一列是基因型</b>，然后点「按指定列重新解析」。
            选错了随时可以重选；这一步同样只是重新读表，不会写入。
          </p>
          <div className="card card-pad" style={{ marginBottom: 'var(--sp-3)' }}>
            <div className="label" style={{ marginBottom: 8 }}>系统读到的表头（共 {fail.headers.length} 列）</div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {fail.headers.map((h, i) => <span key={i} className="pill mono">{`第${i + 1}列 ${h || '（空）'}`}</span>)}
            </div>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--sp-4)', alignItems: 'flex-end' }}>
            <div className="field" style={{ minWidth: 220 }}>
              <span className="label">样品编号列</span>
              <select className="input" value={pickSample ?? ''} onChange={e => setPickSample(e.target.value === '' ? null : Number(e.target.value))}>
                <option value="">（自动识别）</option>
                {fail.headers.map((h, i) => <option key={i} value={i}>{`第${i + 1}列 ${h || '（空列名）'}`}</option>)}
              </select>
            </div>
            <div className="field" style={{ minWidth: 220 }}>
              <span className="label">基因型列</span>
              <select className="input" value={pickGeno ?? ''} onChange={e => setPickGeno(e.target.value === '' ? null : Number(e.target.value))}>
                <option value="">（自动识别）</option>
                {fail.headers.map((h, i) => <option key={i} value={i}>{`第${i + 1}列 ${h || '（空列名）'}`}</option>)}
              </select>
            </div>
            <button className="btn btn-primary" onClick={retryWithCols} disabled={busy}>{busy ? '解析中…' : '按指定列重新解析'}</button>
          </div>
        </SectionCard>
      )}

      {preview && (
        <SectionCard eyebrow="识别结果" title={`已对齐 ${preview.matched.length} 个样品（共 ${preview.total_rows} 行，未匹配 ${preview.unmatched.length} 行）`}>
          <p className="muted" style={{ margin: '0 0 var(--sp-3)', fontSize: 'var(--fs-sm)' }}>
            身份识别：按<b>样品编号</b>直配（列「{preview.identity.sample_column}」{preview.identity.sample_col_fallback ? '，表头没有 Sample Name，用的是第 1 列' : ''}）；
            基因型列「{preview.identity.genotype_column}」；
            {preview.identity.marker_row ? '位点按第二行分组：' : '位点按列名分组：'}
            <span className="mono">{preview.identity.markers.join('、')}</span>
            （共 {preview.identity.markers.length} 个位点 / {preview.identity.allele_columns} 个等位列）。
            写入模式：<b>{MODE_LABEL[mode]}</b>。
          </p>
          {Object.keys(preview.genotype_dist).length > 0 && (
            <div style={{ marginBottom: 'var(--sp-3)' }}>
              <span className="label">基因型分布（表内原值）</span>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
                {Object.entries(preview.genotype_dist).map(([g, n]) => <span key={g} className="pill mono">{g} × {n}</span>)}
              </div>
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', display: 'block', marginTop: 4 }}>
                Z_Failed 一类是表内原文，会原样入系统基因型（不属于系统认的 Failed/存疑/对照 伪值）。
              </span>
            </div>
          )}
          {preview.matched.length > 0 && (
            <div className="card" style={{ overflow: 'auto', marginBottom: 'var(--sp-4)' }}>
              <table className="table">
                <thead><tr><th>样品号</th><th>卡号</th><th>Excel 行</th><th>基因型（旧 → 新）</th><th>等位数据</th><th>将写入</th></tr></thead>
                <tbody>
                  {preview.matched.map((m, i) => (
                    <tr key={`${m.sample_no}-${m.row_index}-${i}`}>
                      <td className="mono">{m.sample_no}{m.duplicates > 1 && <span className="pill warn" style={{ marginLeft: 6 }}>表内重复 {m.duplicates} 行</span>}</td>
                      <td className="mono">{m.card_no || '—'}</td>
                      <td className="num">{m.row_index}</td>
                      <td><GenoPair m={m} /></td>
                      <td><AlleleSummary groups={m.alleles_new} /></td>
                      <td style={{ fontSize: 'var(--fs-sm)' }}>
                        {m.writes.length ? m.writes.map(c => COL_ZH[c] || c).join('、') : <span className="muted">无变化</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {preview.unmatched.length > 0 && (
            <div className="card card-pad" style={{ marginBottom: 'var(--sp-4)' }}>
              <div className="label" style={{ marginBottom: 8 }}>未匹配行（本次不会写入，共 {preview.unmatched.length} 行）</div>
              <div style={{ maxHeight: 180, overflow: 'auto' }}>
                {preview.unmatched.map((u, i) => (
                  <div key={`${u.row_index}-${i}`} style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.8 }}>
                    第 <span className="mono">{u.row_index}</span> 行 · <span className="mono">{u.raw || '（编号为空）'}</span> · <span className="muted">{u.reason}</span>
                  </div>
                ))}
              </div>
              <p className="muted" style={{ fontSize: 'var(--fs-xs)', margin: 'var(--sp-2) 0 0' }}>
                大多是系统里还没登记的样品号——先在「收样登记 / 样品」里建号，或核对编号写法后再传。
              </p>
            </div>
          )}
          <p className="muted" style={{ fontSize: 'var(--fs-xs)' }}>
            预览只是对照演算；点「确认写入」才更新样品。Failed/存疑/对照 是状态不是基因型，会写进「结果状态」；0 表示无峰，照原样保留。
          </p>
          <div style={{ display: 'flex', gap: 8, marginTop: 'var(--sp-4)', alignItems: 'center' }}>
            <button className="btn btn-primary" onClick={confirmWrite} disabled={busy || preview.matched.length === 0}>
              {busy ? '写入中…' : `确认写入（${MODE_LABEL[mode]}）`}
            </button>
            {preview.matched.length === 0 && <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>没有能对上系统样品号的行。</span>}
          </div>
        </SectionCard>
      )}

      {result && (
        <SectionCard eyebrow="写入结果" title={`已更新 ${result.updated} 个样品`} actions={<span className="pill ok">完成</span>}>
          <p className="muted" style={{ margin: '0 0 var(--sp-3)', fontSize: 'var(--fs-sm)' }}>
            写入模式 {MODE_LABEL[(result.mode as Mode)] || result.mode}；原表已归档（导入档案 <span className="mono">{result.import_id}</span>）。
          </p>
          <div className="card" style={{ overflow: 'auto' }}>
            <table className="table">
              <thead><tr><th>样品号</th><th>卡号</th><th>更新的字段</th><th>仅补空跳过</th></tr></thead>
              <tbody>
                {result.details.map(d => (
                  <tr key={d.sample_no}>
                    <td className="mono">{d.sample_no}</td>
                    <td className="mono">{d.card_no || '—'}</td>
                    <td>{d.updated_cols.length ? d.updated_cols.map(c => COL_ZH[c] || c).join('、') : <span className="muted">无变化</span>}</td>
                    <td>{d.skipped_existing.length ? d.skipped_existing.map(c => COL_ZH[c] || c).join('、') : <span className="muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ marginTop: 'var(--sp-4)' }}>
            <button className="btn btn-ghost btn-sm" onClick={() => { setResult(null); fileRef.current = null; overrideRef.current = null; }}>再导入一份</button>
          </div>
        </SectionCard>
      )}
    </div>
  );
}
