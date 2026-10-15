import { useEffect, useState } from 'react';
import { api } from '../api';
import { PageHeader, StatCard, EmptyState } from '../components/ui';

type Summary = { samples_total: number; isolates_total: number; due_overdue: number; due_soon: number };
type DueRow = { id: string; isolate_no: string; due_date: string | null; overdue: boolean; due_soon: boolean; days_left: number | null };
type Msg = { id: string; title: string; body?: string; created_at: string; read_flag: number; ref_table?: string | null };

// created_at 为 'YYYY-MM-DD HH:MM:SS'(UTC)，截取 MM-DD HH:MM
const fmtTime = (s?: string) => (s || '').replace('T', ' ').slice(5, 16);

const QUICK: { label: string; href: string; adminOnly?: boolean }[] = [
  { label: '发卡批次', href: '#/fta' },
  { label: '新菌株', href: '#/isolate' },
  { label: '打印标签', href: '#/print' },
  { label: '分析地图', href: '#/stats' },
  { label: '系统设置', href: '#/settings', adminOnly: true },
];

export default function Dashboard({ user }: { user?: any }) {
  const [sum, setSum] = useState<Summary | null>(null);
  const [due, setDue] = useState<DueRow[]>([]);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    (async () => {
      try {
        const [s, d, m] = await Promise.all([api('/api/stats/summary'), api('/api/isolates/due'), api('/api/messages')]);
        setSum(s); setDue(d.rows || []); setMsgs((m.items || []).slice(0, 5)); setUnread(m.unread || 0);
      } catch { /* 无数据/未登录时保持空态 */ } finally { setLoading(false); }
    })();
  }, []);

  const val = (n?: number) => (n == null ? (loading ? '…' : '—') : n);
  const top = due.slice(0, 6);

  return (
    <div className="fade-up">
      <PageHeader eyebrow="概览" title="工作台" />

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))', gap: 'var(--sp-4)' }}>
        <StatCard label="FTA 样品" value={val(sum?.samples_total)} hint="全部样品" />
        <StatCard label="菌株" value={val(sum?.isolates_total)} hint="在册菌株" />
        <StatCard label="逾期传代" value={val(sum?.due_overdue)} hint="已超保存周期" tone="danger" />
        <StatCard label="临期" value={val(sum?.due_soon)} hint="30 天内到期" tone="warn" />
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: 'var(--sp-4)', marginTop: 'var(--sp-5)' }}>
        <div className="card card-pad">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--sp-3)' }}>
            <b>到期 / 传代提醒</b>
            <a className="btn btn-ghost btn-sm" href="#/isolate">查看全部 →</a>
          </div>
          {top.length === 0 ? <EmptyState title="暂无到期菌株" hint="没有逾期或 30 天内临期的菌株" /> : (
            <div>
              {top.map(r => (
                <div key={r.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '9px 0', borderBottom: '1px solid var(--border)' }}>
                  <div>
                    <div className="mono" style={{ fontWeight: 600 }}>{r.isolate_no}</div>
                    <div className="muted num" style={{ fontSize: 'var(--fs-sm)', marginTop: 2 }}>到期 {r.due_date || '—'}</div>
                  </div>
                  <span className={`pill ${r.overdue ? 'danger' : 'warn'}`}>{r.overdue ? `逾期 ${Math.abs(r.days_left ?? 0)} 天` : `${r.days_left ?? 0} 天后`}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="card card-pad">
          <b style={{ display: 'block', marginBottom: 'var(--sp-3)' }}>快捷入口</b>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {QUICK.filter(q => !q.adminOnly || user?.role === 'admin').map(q => (
              <a key={q.href} className="btn btn-ghost" href={q.href}>{q.label}</a>
            ))}
          </div>
        </div>

        <div className="card card-pad">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--sp-3)' }}>
            <b>最新消息 {unread > 0 && <span className="pill danger">{unread} 未读</span>}</b>
            <a className="btn btn-ghost btn-sm" href="#/messages">进入消息中心 →</a>
          </div>
          {msgs.length === 0 ? <EmptyState title="暂无消息" hint="系统提醒与通知会出现在这里" /> : (
            <div>
              {msgs.map(m => (
                <a key={m.id} href="#/messages" style={{ display: 'block', padding: '9px 0', borderBottom: '1px solid var(--border)', color: 'inherit', textDecoration: 'none' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                    <span style={{ fontWeight: m.read_flag ? 400 : 600 }}>{m.title}</span>
                    <span className="muted num" style={{ fontSize: 'var(--fs-sm)', flex: '0 0 auto' }}>{fmtTime(m.created_at)}</span>
                  </div>
                </a>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
