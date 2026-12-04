import { useEffect, useState } from 'react';
import { CalendarClock } from 'lucide-react';
import { api } from '../../api';
import { EmptyState } from '../../components/ui';
export default function Due() {
  const [rows, setRows] = useState<any[]>([]);
  useEffect(() => { (async () => { const r = await api('/api/isolates/due'); setRows(r.rows); })(); }, []);
  return (
    <div>
      {/* v1.20.14 需求 2：本 tab 只管冻存保存到期；副标题写白话并指路「待办」tab */}
      <p className="muted" style={{ marginTop: 0 }}>只管「冻存保存」的到期：菌株在冰箱里能放多久 = 最近一次活化日期 + 当前在存冻存管的介质周期（水 12 个月 / 液氮 60 个月 / DMSO 60 个月）。转板、活化的作业窗口不在这里，见「待办」tab。</p>
      <div className="card table-scroll" style={{ overflow: 'auto' }}>
        <table className="table"><thead><tr><th>菌株号</th><th>地区</th><th className="num">最近活化</th><th className="num">到期日</th><th>状态</th></tr></thead>
          <tbody>{rows.map(r => (
            <tr key={r.id}>
              <td className="mono" style={{ fontWeight: 600 }}>{r.isolate_no}</td>
              <td className="mono">{r.country || '—'}</td>
              <td className="num">{r.last_activation_date || '—'}</td>
              <td className="num">{r.due_date || '—'}</td>
              <td><span className={`pill ${r.overdue ? 'danger' : 'warn'}`}>{r.overdue ? `逾期 ${-r.days_left} 天` : `${r.days_left} 天后`}</span></td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan={5}><EmptyState icon={<CalendarClock size={20} />} title="暂无到期菌株" hint="没有逾期或 30 天内临期的菌株" /></td></tr>}</tbody>
        </table>
      </div>
    </div>
  );
}
