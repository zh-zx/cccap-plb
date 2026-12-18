import { useEffect, useState } from 'react';
import { ClipboardList, RefreshCw } from 'lucide-react';
import { api, qs } from '../api';
import { EmptyState, PageHeader, toast } from '../components/ui';
import { fmtDateTime } from '../time';

// 业务日期优先取写入时固化的不可变快照；旧事件没有快照时回退自身业务日期，
// 仍无任何可信日期则明确提示人工核对，不再用可变管记录或默认值假装已知。
function eventDate(r: any) {
  return r.business_date || r.activation_date || r.return_date || '';
}

const KIND_LABEL: Record<string, string> = {
  plate: '转平板',
  tube: '转冻存管',
  activate: '活化',
  discard: '状态/停保留痕',
  medium: '转接培养基',
};

// 操作记录：最近传代事件（谁在何时对哪株做了什么）
export default function OpLog() {
  const [rows, setRows] = useState<any[]>([]);
  const [operator, setOperator] = useState('');
  const [busy, setBusy] = useState(false);

  async function load() {
    setBusy(true);
    try { const r = await api('/api/isolate-events' + qs({ limit: 200, operator })); setRows(r.rows || []); }
    catch (e: any) { toast(e.message || '加载失败', 'danger'); }
    finally { setBusy(false); }
  }
  useEffect(() => { load(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);

  return (
    <div className="fade-up">
      <PageHeader eyebrow="系统" title="操作记录" subtitle="扫码/批量登记的操作（活化 / 转平板 / 转冻存管 / 状态标记）按时间倒序，操作人自动归属登录用户。" />

      <div className="toolbar-row" style={{ marginBottom: 'var(--sp-4)' }}>
        <input className="input" style={{ width: 220 }} placeholder="按操作人筛选" value={operator}
          onChange={e => setOperator(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') load(); }} />
        <button className="btn btn-ghost" onClick={load} disabled={busy}><RefreshCw size={16} /> 查询</button>
        <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>共 {rows.length} 条</span>
      </div>

      <div className="card table-scroll" style={{ overflow: 'auto' }}>
        <table className="table">
          <thead><tr><th className="num">时间</th><th>菌株号</th><th>操作</th><th>操作人</th><th className="num">日期</th></tr></thead>
          <tbody>
            {rows.map(r => (
              <tr key={r.id}>
                <td className="num">{fmtDateTime(r.created_at)}</td>
                <td className="mono" style={{ fontWeight: 600 }}>{r.isolate_no || '—'}</td>
                <td><span className={`pill ${r.kind === 'discard' ? 'danger' : r.kind === 'tube' ? 'warn' : 'ok'}`}>{KIND_LABEL[r.kind] || (r.kind || '—')}</span></td>
                <td>{r.operator || '—'}</td>
                <td className="num" title={eventDate(r) ? undefined : '历史事件缺少可信业务日期快照，需要人工核对'}>{eventDate(r) || <span className="muted">未知/待人工核对</span>}</td>
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={5}><EmptyState icon={<ClipboardList size={20} />} title="暂无操作记录" hint="在「扫码登记」页登记后，这里会显示记录" /></td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
}
