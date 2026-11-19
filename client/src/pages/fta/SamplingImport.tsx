import { useRef, useState } from 'react';
import type { ChangeEvent } from 'react';
import { FileSpreadsheet, ShieldAlert } from 'lucide-react';
import { api, downloadFile, getToken } from '../../api';
import { EmptyState, SectionCard, toast } from '../../components/ui';

// F2 采样信息表导入：合作方寄回 FTA 卡时随附的《AsiaBlight Sampling Form》（21 列 Excel）。
// 上传 → 系统自动识别编号列并对齐样品 → 预览确认后才写入；识别不到编号时提示「前置处理」并给对照清单。
type Will = Record<string, [unknown, unknown]>;
type MatchedT = { row_index: number; sample_no: string; card_no: string | null; will_update: Will; skipped_existing: string[] };
type IdentityT = { kind: 'sample' | 'card' | 'none'; column?: string };
type PreviewT = {
  import_id: string; total_rows: number; identity: IdentityT;
  matched: MatchedT[]; unmatched: { row_index: number; reason: string }[];
  country_map: Record<string, string>;
};
type NeedsPrepT = { import_id: string; form_card_nos: string[]; system_cards: string[]; year_mode?: string | null; country_mode?: string | null; error: string };
type DetailT = { sample_no: string; card_no: string | null; updated_cols: string[]; skipped_existing: string[]; archived_sampling?: boolean };
type ResultT = { updated: number; details: DetailT[]; import_id: string; mode: string };
type Mode = 'fill_blank' | 'overwrite';

const MODE_LABEL: Record<Mode, string> = { fill_blank: '仅补空', overwrite: '覆盖' };
const FIELD_ZH: Record<string, string> = {
  collect_year: '采集年', collect_month: '采集月', collect_day: '采集日', host: '寄主', variety: '品种',
  sampler: '采样人', nearby_town: '地点', latitude: '纬度', longitude: '经度', country: '地区', old_card_no: '旧卡片编号',
};

// 字段对照「旧 → 新」的一小段文本
function WillItem({ k, pair }: { k: string; pair: [unknown, unknown] }) {
  const show = (v: unknown) => (v === null || v === undefined || String(v) === '' ? '（空）' : String(v));
  return (
    <div style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.6 }}>
      <span className="muted">{FIELD_ZH[k] || k}</span>{' '}
      <span className="mono">{show(pair[0])}</span> <span className="muted">→</span> <b className="mono">{show(pair[1])}</b>
    </div>
  );
}

export default function SamplingImport() {
  const [mode, setMode] = useState<Mode>('fill_blank');
  const [fileName, setFileName] = useState('');
  const [preview, setPreview] = useState<PreviewT | null>(null);
  const [needsPrep, setNeedsPrep] = useState<NeedsPrepT | null>(null);
  const [result, setResult] = useState<ResultT | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<File | null>(null);

  async function uploadFile(file: File, m: Mode) {
    setPreview(null); setNeedsPrep(null); setResult(null);
    setFileName(file.name); setBusy(true);
    try {
      // multipart 上传必须裸 fetch + FormData（api() 会带 JSON Content-Type，已知坑）
      const fd = new FormData();
      fd.append('file', file);
      fd.append('mode', m);
      const res = await fetch('/api/fta/sampling-import', { method: 'POST', headers: { Authorization: `Bearer ${getToken()}` }, body: fd });
      const data = await res.json().catch(() => ({}));
      if (res.status === 422 && data.needs_prep) setNeedsPrep(data as NeedsPrepT);
      else if (!res.ok) throw new Error(data.error || `请求失败 ${res.status}`);
      else setPreview(data as PreviewT);
    } catch (e: any) { toast(e.message || '上传失败', 'danger'); }
    finally { setBusy(false); }
  }

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    fileRef.current = file;
    await uploadFile(file, mode);
    e.target.value = '';
  }

  // 模式切换后自动用同一文件重新解析，保证预览与写入模式一致
  async function changeMode(m: Mode) {
    setMode(m);
    if (fileRef.current && (preview || needsPrep)) await uploadFile(fileRef.current, m);
  }

  async function confirmWrite() {
    if (!preview) return;
    setBusy(true);
    try {
      const r = await api<ResultT>(`/api/fta/sampling-import/${preview.import_id}/confirm`, { method: 'POST', body: JSON.stringify({ mode }) });
      setResult(r); setPreview(null);
      toast(`已更新 ${r.updated} 个样品`, 'ok');
    } catch (e: any) { toast(e.message || '确认失败', 'danger'); }
    finally { setBusy(false); }
  }

  const pairs = needsPrep ? Math.max(needsPrep.form_card_nos.length, needsPrep.system_cards.length) : 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
      <SectionCard eyebrow="采样信息" title="上传采样信息表（AsiaBlight Sampling Form）">
        <p className="muted" style={{ margin: '0 0 var(--sp-4)', fontSize: 'var(--fs-sm)' }}>
          合作方随 FTA 卡寄回的 21 列采样 Excel（开头几行是列名/类型/示例说明，系统自动跳过）。
          上传后系统先识别编号、对齐样品并给出对照预览——<b>点确认之前不会改动任何样品</b>。
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--sp-5)', alignItems: 'flex-start' }}>
          <div className="field" style={{ minWidth: 260 }}>
            <span className="label">Excel 文件（.xlsx）</span>
            <input type="file" accept=".xlsx,.xls" onChange={onFile} disabled={busy} style={{ marginTop: 4 }} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>
              表里需要有一列能对上系统：样品编号（TH-2026-01…）或系统卡号；都没有时会提示先做前置处理。
            </span>
          </div>
          <div className="field" style={{ minWidth: 260 }}>
            <span className="label">没有现成表格？下载空白模板</span>
            <button className="btn btn-ghost btn-sm" style={{ marginTop: 4 }}
              title="下载 21 列空白模板（含「System Sample No.」系统样品编号列和示例行）。填好真实数据、删掉示例行后上传。"
              onClick={async () => { try { await downloadFile('/api/fta/sampling-template'); toast('已下载采样信息模板', 'ok'); } catch (e: any) { toast(e.message || '下载失败', 'danger'); } }}>
              <FileSpreadsheet size={15} />下载空白模板
            </button>
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>
              模板最后加了一列「System Sample No.」：每行填系统样品编号（TH-2026-01…，注意别少前导零、别用中文输入法的全角横线「—」，系统认的是半角「-」）。开头写着 example 的示例行系统会自动跳过，上传前请删掉。
            </span>
          </div>
          <div className="field" style={{ minWidth: 260 }}>
            <span className="label">写入模式</span>
            {(['fill_blank', 'overwrite'] as Mode[]).map(m => (
              <label key={m} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', fontSize: 'var(--fs-sm)', cursor: 'pointer', marginTop: 4 }}>
                <input type="radio" name="sampling-mode" checked={mode === m} onChange={() => changeMode(m)} style={{ marginTop: 3 }} />
                <span>
                  <b>{MODE_LABEL[m]}</b>
                  <span className="muted" style={{ display: 'block', fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>
                    {m === 'fill_blank' ? '只填系统里还空着的字段，已填过的不动（推荐、稳妥）。' : '用表里的值无条件替换系统已有值，请确认后再用。'}
                  </span>
                </span>
              </label>
            ))}
            <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>切换模式会自动重新解析当前文件。</span>
          </div>
        </div>
        {busy && !preview && !needsPrep && <p className="muted" style={{ marginTop: 'var(--sp-3)' }}>正在解析与对齐…</p>}
      </SectionCard>

      {!preview && !needsPrep && !result && !busy && (
        <EmptyState icon={<FileSpreadsheet size={20} />} title="尚未上传采样信息表"
          hint="选一份 AsiaBlight Sampling Form Excel；识别与预览都是只读的，确认后才写入。" />
      )}

      {needsPrep && (
        <SectionCard eyebrow="识别结果" title="需要前置处理：表里没有系统编号列"
          actions={<span className="pill danger"><ShieldAlert size={13} />未写入任何样品</span>}>
          <div className="pill danger" style={{ marginBottom: 'var(--sp-3)', whiteSpace: 'normal', lineHeight: 1.6 }}>{needsPrep.error}</div>
          <p className="muted" style={{ margin: '0 0 var(--sp-3)', fontSize: 'var(--fs-sm)' }}>
            表里的「FTA Card No.」是合作方自己的编号（纯序号或时间戳），系统认不出来。
            <b>请在 Excel 里加一列</b>（列名随意，如 System Sample No.），每行填入对应的系统样品编号（或直接填系统卡号，系统会把信息下发给该卡上全部样品），保存后重新上传。
            {needsPrep.year_mode || needsPrep.country_mode ? ` 本次对照范围：样品年份 ${needsPrep.year_mode || '—'} · 地区 ${needsPrep.country_mode || '—'}。` : ''}
          </p>
          <div className="card" style={{ overflow: 'auto' }}>
            <table className="table">
              <thead><tr><th>表内「FTA Card No.」原值</th><th>系统现有卡号（同国同年）</th></tr></thead>
              <tbody>
                {Array.from({ length: pairs }, (_, i) => (
                  <tr key={i}>
                    <td className="mono">{needsPrep.form_card_nos[i] ?? '—'}</td>
                    <td className="mono">{needsPrep.system_cards[i] ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="muted" style={{ fontSize: 'var(--fs-xs)', margin: 'var(--sp-2) 0 0' }}>
            右列为系统卡号（卡号 = 该卡第一个样品的编号）。两侧顺序仅作对照参考，请按实际样品逐行填编号。
          </p>
        </SectionCard>
      )}

      {preview && (
        <SectionCard eyebrow="识别结果" title={`已对齐 ${preview.matched.length} 个样品（共 ${preview.total_rows} 行，未匹配 ${preview.unmatched.length} 行）`}>
          <p className="muted" style={{ margin: '0 0 var(--sp-3)', fontSize: 'var(--fs-sm)' }}>
            身份识别：{preview.identity.kind === 'sample'
              ? <>按<b>样品编号</b>直配（列「{preview.identity.column}」）</>
              : <>按<b>系统卡号</b>对齐（列「{preview.identity.column}」），信息下发给该卡上全部样品</>}
            。写入模式：<b>{MODE_LABEL[mode]}</b>。
          </p>
          {preview.matched.length > 0 && (
            <div className="card" style={{ overflow: 'auto', marginBottom: 'var(--sp-4)' }}>
              <table className="table">
                <thead><tr><th>样品号</th><th>卡号</th><th>Excel 行</th><th>将更新（旧 → 新）</th></tr></thead>
                <tbody>
                  {preview.matched.map((m, i) => (
                    <tr key={`${m.sample_no}-${m.row_index}-${i}`}>
                      <td className="mono">{m.sample_no}</td>
                      <td className="mono">{m.card_no || '—'}</td>
                      <td className="num">{m.row_index}</td>
                      <td>
                        {Object.entries(m.will_update).length === 0 && <span className="muted">无变化</span>}
                        {Object.entries(m.will_update).map(([k, pair]) => <WillItem key={k} k={k} pair={pair as [unknown, unknown]} />)}
                        {m.skipped_existing.length > 0 && (
                          <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 2 }}>
                            仅补空跳过（系统已有值）：{m.skipped_existing.map(c => FIELD_ZH[c] || c).join('、')}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {preview.unmatched.length > 0 && (
            <div className="card card-pad" style={{ marginBottom: 'var(--sp-4)' }}>
              <div className="label" style={{ marginBottom: 8 }}>未匹配行（本次不会写入）</div>
              {preview.unmatched.map(u => (
                <div key={u.row_index} style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.8 }}>
                  第 <span className="mono">{u.row_index}</span> 行 · <span className="mono">{u.reason}</span>
                </div>
              ))}
            </div>
          )}
          {Object.keys(preview.country_map).length > 0 && (
            <div style={{ marginBottom: 'var(--sp-3)' }}>
              <span className="label">地区代码自动归一</span>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 6 }}>
                {Object.entries(preview.country_map).map(([from, to]) => (
                  <span key={from} className="pill ok mono">{from} → {to}</span>
                ))}
              </div>
            </div>
          )}
          <p className="muted" style={{ fontSize: 'var(--fs-xs)' }}>
            预览只是对照演算；点「确认写入」才更新样品，同时整行 21 列原值会存档到样品的采样信息存档（sampling_json）。
          </p>
          <div style={{ display: 'flex', gap: 8, marginTop: 'var(--sp-4)', alignItems: 'center' }}>
            <button className="btn btn-primary" onClick={confirmWrite} disabled={busy || preview.matched.length === 0}>
              {busy ? '写入中…' : `确认写入（${MODE_LABEL[mode]}）`}
            </button>
            {preview.matched.length === 0 && <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>没有可写入的匹配行。</span>}
          </div>
        </SectionCard>
      )}

      {result && (
        <SectionCard eyebrow="写入结果" title={`已更新 ${result.updated} 个样品`} actions={<span className="pill ok">完成</span>}>
          <p className="muted" style={{ margin: '0 0 var(--sp-3)', fontSize: 'var(--fs-sm)' }}>
            写入模式 {MODE_LABEL[(result.mode as Mode)] || result.mode}；原表已归档（导入档案 <span className="mono">{result.import_id}</span>）。
            每个样品整行原值已存入采样信息存档。
          </p>
          <div className="card" style={{ overflow: 'auto' }}>
            <table className="table">
              <thead><tr><th>样品号</th><th>卡号</th><th>更新的字段</th><th>仅补空跳过</th></tr></thead>
              <tbody>
                {result.details.map(d => (
                  <tr key={d.sample_no}>
                    <td className="mono">{d.sample_no}</td>
                    <td className="mono">{d.card_no || '—'}</td>
                    <td>{d.updated_cols.length ? d.updated_cols.map(c => FIELD_ZH[c] || c).join('、') : <span className="muted">仅更新存档</span>}</td>
                    <td>{d.skipped_existing.length ? d.skipped_existing.map(c => FIELD_ZH[c] || c).join('、') : <span className="muted">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div style={{ marginTop: 'var(--sp-4)' }}>
            <button className="btn btn-ghost btn-sm" onClick={() => { setResult(null); fileRef.current = null; setFileName(''); }}>再导入一份</button>
          </div>
        </SectionCard>
      )}
      <span hidden>{fileName}</span>
    </div>
  );
}
