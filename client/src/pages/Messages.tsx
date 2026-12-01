import { useEffect, useState } from 'react';
import { Inbox } from 'lucide-react';
import { api } from '../api';
import { PageHeader, EmptyState, toast } from '../components/ui';

type Msg = {
  id: string; title: string; body?: string; type?: string;
  created_at: string; read_flag: number; ref_table?: string | null; ref_id?: string | null;
};

import { fmtDateTime as fmtTime } from '../time';
// 消息来源 → 前端路由（未知来源仅标已读，不跳转）
const REF_ROUTE: Record<string, string> = { isolate: '#/isolate', primer: '#/primers' };

function broadcastUnread(n: number) {
  window.dispatchEvent(new CustomEvent('plb:unread', { detail: n }));
}

export default function Messages({ user }: { user?: any }) {
  const [items, setItems] = useState<Msg[]>([]);
  const [unread, setUnread] = useState(0);
  const [loading, setLoading] = useState(true);
  // v1.20.13 需求 7：操作员点消息只标已读、不跳转——消息可能指向管理员界面（如病菌库台账），不允许越权进入
  const isOperator = user?.role === 'operator';

  async function load() {
    try {
      const r = await api('/api/messages');
      setItems(r.items || []); setUnread(r.unread || 0); broadcastUnread(r.unread || 0);
    } catch { /* 未登录等：保持空态 */ } finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);

  async function open(m: Msg) {
    if (!m.read_flag) {
      try { await api(`/api/messages/${m.id}/read`, { method: 'POST' }); } catch { /* 标记失败不阻塞跳转 */ }
      const n = Math.max(0, unread - 1);
      setUnread(n); broadcastUnread(n);
      setItems(prev => prev.map(x => (x.id === m.id ? { ...x, read_flag: 1 } : x)));
    }
    if (!isOperator && m.ref_table && REF_ROUTE[m.ref_table]) location.hash = REF_ROUTE[m.ref_table];
  }

  async function readAll() {
    try {
      const r = await api('/api/messages/read-all', { method: 'POST' });
      toast(`已标记 ${r.marked ?? 0} 条为已读`);
      await load();
    } catch (e: any) { toast(e.message || '操作失败', 'danger'); }
  }

  return (
    <div className="fade-up">
      <PageHeader eyebrow="概览" title="消息中心" actions={
        <>
          {/* v1.20.13 需求 7：长列表下不用滑到底找底部导航——顶部就有返回工作台 */}
          {isOperator && <a className="btn btn-ghost btn-sm" href="#/operator">← 返回工作台</a>}
          <span className="muted num" style={{ fontSize: 'var(--fs-sm)' }}>{unread} 条未读</span>
          <button className="btn btn-ghost btn-sm" disabled={unread === 0 || loading} onClick={readAll}>全部标为已读</button>
        </>
      } />
      <div className="card" style={{ overflow: 'hidden' }}>
        {loading ? <div style={{ padding: 'var(--sp-4) var(--sp-5)' }}><div className="skeleton-rows">{Array.from({ length: 4 }).map((_, i) => <div key={i} className="skeleton" style={{ height: 40 }} />)}</div></div> :
          items.length === 0 ? <EmptyState icon={<Inbox size={20} />} title="暂无消息" hint="系统提醒与通知会出现在这里" /> : (
            <div>
              {items.map(m => (
                <button key={m.id} onClick={() => open(m)} title={isOperator ? '操作员：点击仅标记已读，不跳转' : undefined}
                  style={{ display: 'block', width: '100%', textAlign: 'left', background: 'transparent', border: 0, borderBottom: '1px solid var(--border)', padding: 'var(--sp-4) var(--sp-5)', cursor: 'pointer', color: 'inherit', font: 'inherit' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      {!m.read_flag && <span style={{ width: 8, height: 8, borderRadius: '50%', background: 'var(--accent)', flex: '0 0 8px' }} />}
                      <span style={{ fontWeight: m.read_flag ? 400 : 600 }}>{m.title}</span>
                    </div>
                    <span className="muted num" style={{ fontSize: 'var(--fs-sm)', flex: '0 0 auto' }}>{fmtTime(m.created_at)}</span>
                  </div>
                  {m.body && <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: 4, paddingLeft: m.read_flag ? 0 : 16 }}>{m.body}</div>}
                </button>
              ))}
            </div>
          )}
      </div>
    </div>
  );
}
