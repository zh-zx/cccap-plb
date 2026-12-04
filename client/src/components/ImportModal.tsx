import { useEffect, useState } from 'react';
import { Download } from 'lucide-react';
import { api, downloadFile } from '../api';
import { Modal, toast } from './ui';

// 通用 Excel 批量导入弹窗：选 .xlsx → 客户端解析预览（前 5 行）→ 下载模板 → POST /api/excel/import。
// 由 target 决定服务端 upsert 目标（isolate / fta_batch / fta_sample …）。
// per-target 情境提示：讲清楚「已存在的记录只补本次非空列」，fta_sample 特别说明可补 GPS。
const TARGET_HINTS: Record<string, string> = {
  fta_sample: '补录旧样品信息（如经纬度 GPS、寄主、采样人）：只需「样品编号」+ 要补的列，其他列留空不会改动原值；新样品把整行填全即可创建。',
  fta_batch: '按「批次号」新增或补录批次：已存在的批次只更新本次填写的列。',
};
export default function ImportModal({ open, onClose, target, title, onDone }: {
  open: boolean; onClose: () => void; target: string; title: string; onDone?: () => void;
}) {
  const [fileName, setFileName] = useState('');
  const [headers, setHeaders] = useState<string[]>([]);
  const [rows, setRows] = useState<any[]>([]);
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<any>(null);

  function reset() { setFileName(''); setHeaders([]); setRows([]); setRes(null); }
  // 每次打开时清空上一次的状态
  useEffect(() => { if (open) reset(); }, [open]);
  function close() { reset(); onClose(); }

  async function onFile(e: any) {
    const file = e.target.files?.[0]; if (!file) return;
    setRes(null); setFileName(file.name);
    const buf = await file.arrayBuffer();
    const XLSX = await import('xlsx');
    const wb = XLSX.read(buf, { type: 'array' });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const data = XLSX.utils.sheet_to_json(ws, { defval: '' }) as any[];
    setRows(data); setHeaders(data.length ? Object.keys(data[0]) : []);
  }

  async function run() {
    setBusy(true);
    try {
      const r = await api('/api/excel/import', { method: 'POST', body: JSON.stringify({ target, rows, mapping: {} }) });
      setRes(r);
      toast(`导入完成：新增/更新 ${r.updated}，跳过 ${r.skipped}，错误 ${r.errors?.length || 0}`, 'ok');
      onDone?.();
    } catch (e: any) { setRes({ error: e.message }); }
    finally { setBusy(false); }
  }

  async function downloadTemplate() {
    try { await downloadFile(`/api/excel/template/${target}`); toast('已下载导入模板', 'ok'); }
    catch (e: any) { toast(e.message || '下载失败', 'danger'); }
  }

  return (
    <Modal open={open} onClose={close} title={title} wide
      footer={<><button className="btn btn-ghost" onClick={close} disabled={busy}>关闭</button><button className="btn btn-primary" disabled={busy || !rows.length} onClick={run}>{busy ? '导入中…' : '开始导入'}</button></>}>
      <p className="muted" style={{ marginTop: 0 }}>按关键列（批次号 / 样品编号）新增或更新：已存在则更新本次提供的字段，不存在则新增；仅覆盖本次非空列，未提供的字段保持不变。</p>
      {TARGET_HINTS[target] && (
        <div className="card card-pad" style={{ padding: '10px 14px', background: 'var(--accent-soft)', borderColor: 'transparent', marginBottom: 'var(--sp-3)' }}>
          <span style={{ fontSize: 'var(--fs-sm)' }}>{TARGET_HINTS[target]}</span>
        </div>
      )}
      <div className="field" style={{ marginBottom: 'var(--sp-4)' }}>
        <span className="label">① 选择 Excel 文件（.xlsx）</span>
        <input type="file" accept=".xlsx,.xls" onChange={onFile} style={{ marginTop: 8 }} />
        {rows.length > 0 && <div className="muted num" style={{ marginTop: 8 }}>{fileName} · {rows.length} 行 · {headers.length} 列</div>}
      </div>
      <div className="card card-pad" style={{ marginBottom: 'var(--sp-4)', display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
        <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>表头须与模板一致，关键列必填。可先下载模板按列名填写。</span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={downloadTemplate}><Download size={14} />下载模板</button>
      </div>
      {rows.length > 0 && (
        <div style={{ marginBottom: 'var(--sp-4)' }}>
          <div className="label" style={{ marginBottom: 8 }}>② 预览（前 5 行）</div>
          <div className="card table-scroll" style={{ overflow: 'auto' }}>
            <table className="table"><thead><tr>{headers.map(h => <th key={h}>{h}</th>)}</tr></thead>
            <tbody>{rows.slice(0, 5).map((r: any, i: number) => <tr key={i}>{headers.map(h => <td key={h} className="mono">{String(r[h] ?? '')}</td>)}</tr>)}</tbody></table>
          </div>
        </div>
      )}
      {res && (
        <div className="card card-pad">
          <div className="label" style={{ marginBottom: 12 }}>③ 导入结果</div>
          {res.error ? <div className="pill danger">{res.error}</div> : (
            <div style={{ display: 'flex', gap: 24 }} className="num">
              <span>新增/更新 <b>{res.updated}</b></span>
              <span>跳过 <b>{res.skipped}</b></span>
              <span>错误 <b>{res.errors?.length ?? 0}</b></span>
            </div>
          )}
          {res.errors?.length > 0 && (
            <div style={{ marginTop: 12 }}>
              <div className="label" style={{ marginBottom: 6 }}>
                出错的行（错误 {res.errors.length} 行
                {(() => { const hidden = rows.length - (res.updated || 0) - (res.skipped || 0) - res.errors.length; return hidden > 0 ? `，另有 ${hidden} 行错误未逐条列出` : ''; })()}
                ）
              </div>
              <div className="card table-scroll" style={{ overflow: 'auto', maxHeight: 240 }}>
                <table className="table">
                  <thead><tr><th style={{ width: 90 }}>Excel 行号</th><th style={{ width: 160 }}>样品/批次编号</th><th>问题</th></tr></thead>
                  <tbody>{res.errors.slice(0, 50).map((e: any, i: number) => (
                    <tr key={i}>
                      <td className="num">{e.rowNo ? `第 ${e.rowNo} 行` : '—'}</td>
                      <td className="mono">{e.row?.['样品编号'] || e.row?.['批次号'] || e.row?.['菌株号'] || '—'}</td>
                      <td>{e.error}</td>
                    </tr>
                  ))}</tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
