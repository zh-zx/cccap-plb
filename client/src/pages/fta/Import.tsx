import { useState } from 'react';
import type { ChangeEvent } from 'react';
import { FileSpreadsheet } from 'lucide-react';
import { api } from '../../api';
import { EmptyState } from '../../components/ui';

function ColSelect({ label, value, headers, onChange }: { label: string; value: string; headers: string[]; onChange: (v: string) => void }) {
  return (
    <div className="field" style={{ minWidth: 180 }}>
      <span className="label">{label}</span>
      <select className="select" value={value} onChange={e => onChange(e.target.value)}>
        <option value="">选择列…</option>
        {headers.map(h => <option key={h} value={h}>{h}</option>)}
      </select>
    </div>
  );
}

export default function Import() {
  const [fileName, setFileName] = useState('');
  const [headers, setHeaders] = useState<string[]>([]);
  const [rows, setRows] = useState<any[]>([]);
  const [map, setMap] = useState<any>({ key: '', genotype: '', date: '' });
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<any>(null);

  async function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]; if (!file) return;
    setRes(null); setFileName(file.name);
    const buf = await file.arrayBuffer();
    const XLSX = await import('xlsx');
    const wb = XLSX.read(buf, { type: 'array' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const data = XLSX.utils.sheet_to_json(ws, { defval: '' }) as any[];
    setRows(data);
    setHeaders(data.length ? Object.keys(data[0]) : []);
    setMap({ key: '', genotype: '', date: '' });
  }

  async function submit() {
    if (!map.key) { alert('请选择“样品编号”列'); return; }
    setBusy(true);
    try { const r = await api('/api/excel/import', { method: 'POST', body: JSON.stringify({ target: 'fta_result', mapping: map, rows }) }); setRes(r); }
    catch (e: any) { setRes({ error: e.message }); }
    finally { setBusy(false); }
  }

  return (
    <div style={{ maxWidth: 720 }}>
      <p className="muted" style={{ marginTop: 0 }}>用 Excel 按“样品编号”批量回填基因型/结果状态与测序日期（可跨年多次导入）。样本未改动的列不会被清空。</p>

      <div className="card card-pad" style={{ marginBottom: 'var(--sp-4)' }}>
        <div className="label">① 选择 Excel 文件</div>
        <input type="file" accept=".xlsx,.xls" onChange={onFile} style={{ marginTop: 8 }} />
        {rows.length > 0 && <div className="muted num" style={{ marginTop: 8 }}>{fileName} · {rows.length} 行 · {headers.length} 列</div>}
      </div>

      {rows.length > 0 && !res && (
        <div className="card card-pad" style={{ marginBottom: 'var(--sp-4)' }}>
          <div className="label" style={{ marginBottom: 12 }}>② 列映射</div>
          <div style={{ display: 'flex', gap: 'var(--sp-4)', flexWrap: 'wrap' }}>
            <ColSelect label="样品编号列（必填）" value={map.key} headers={headers} onChange={v => setMap((m: any) => ({ ...m, key: v }))} />
            <ColSelect label="基因型列（多值用逗号/分号）" value={map.genotype} headers={headers} onChange={v => setMap((m: any) => ({ ...m, genotype: v }))} />
            <ColSelect label="测序日期列（可空）" value={map.date} headers={headers} onChange={v => setMap((m: any) => ({ ...m, date: v }))} />
          </div>
          <div style={{ marginTop: 'var(--sp-5)' }}>
            <button className="btn btn-primary" disabled={busy || !map.key} onClick={submit}>{busy ? '导入中…' : '开始导入'}</button>
          </div>
        </div>
      )}

      {res && (
        <div className="card card-pad" style={{ marginBottom: 'var(--sp-4)' }}>
          <div className="label" style={{ marginBottom: 12 }}>③ 导入结果</div>
          {res.error ? <div className="pill danger">{res.error}</div> : (
            <div style={{ display: 'flex', gap: 24 }} className="num">
              <span>更新 <b>{res.updated}</b></span>
              <span>跳过(无此样品) <b>{res.skipped}</b></span>
              <span>错误 <b>{res.errors?.length ?? 0}</b></span>
            </div>
          )}
          {res.errors?.length > 0 && (
            <details style={{ marginTop: 12 }}><summary className="muted">查看错误行</summary>
              <pre className="mono" style={{ fontSize: 'var(--fs-xs)', whiteSpace: 'pre-wrap', marginTop: 8 }}>{JSON.stringify(res.errors.slice(0, 20), null, 1)}</pre>
            </details>
          )}
          <div style={{ marginTop: 'var(--sp-4)' }}><button className="btn btn-ghost btn-sm" onClick={() => { setRes(null); setRows([]); setHeaders([]); setFileName(''); }}>再来一批</button></div>
        </div>
      )}

      {!rows.length && !res && <EmptyState icon={<FileSpreadsheet size={20} />} title="尚未选择文件" hint="导出的表需含一列唯一“样品编号”" />}
    </div>
  );
}
