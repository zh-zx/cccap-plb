import { useCallback, useEffect, useState } from 'react';
import { Plus, RefreshCw, KeyRound, Trash2 } from 'lucide-react';
import { api } from '../../api';
import { Modal, EmptyState, toast } from '../../components/ui';
import { ROLE_WORD, ROLE_DESC, ROLE_ORDER, type User } from './shared';

const isActive = (u: User) => !u.status || u.status === 'active';

export default function Users() {
  const [users, setUsers] = useState<User[]>([]);
  const [loading, setLoading] = useState(true);
  const [meId, setMeId] = useState('');

  // 新建用户
  const [createOpen, setCreateOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState<{ username: string; display_name: string; password: string; role: string }>({ username: '', display_name: '', password: '', role: 'viewer' });

  // 改密码
  const [pwdFor, setPwdFor] = useState<User | null>(null);
  const [pwd, setPwd] = useState('');
  const [pwdSaving, setPwdSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await api('/api/users'); setUsers(r.users || []); }
    catch (e) { toast((e as Error).message || '加载用户失败', 'danger'); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => {
    load();
    api('/api/auth/me').then(r => setMeId(r.user?.id || '')).catch(() => {});
  }, [load]);

  async function changeRole(u: User, role: string) {
    if (role === u.role) return;
    try { await api(`/api/users/${u.id}`, { method: 'PATCH', body: JSON.stringify({ role }) }); await load(); toast(`已把「${u.display_name || u.username}」改为 ${ROLE_WORD[role] || role}`, 'ok'); }
    catch (e) { toast((e as Error).message || '改角色失败', 'danger'); await load(); }
  }

  async function toggleStatus(u: User) {
    const next = isActive(u) ? 'disabled' : 'active';
    try { await api(`/api/users/${u.id}`, { method: 'PATCH', body: JSON.stringify({ status: next }) }); await load(); toast(next === 'disabled' ? '已禁用' : '已启用', 'ok'); }
    catch (e) { toast((e as Error).message || '操作失败', 'danger'); await load(); }
  }

  async function remove(u: User) {
    if (!window.confirm(`确定删除用户「${u.display_name || u.username}」？此操作不可撤销。`)) return;
    try { await api(`/api/users/${u.id}`, { method: 'DELETE' }); await load(); toast('已删除用户', 'ok'); }
    catch (e) { toast((e as Error).message || '删除失败', 'danger'); }
  }

  function openCreate() { setForm({ username: '', display_name: '', password: '', role: 'viewer' }); setCreateOpen(true); }

  async function doCreate() {
    if (!form.username.trim()) { toast('请填写用户名', 'warn'); return; }
    if (!form.password) { toast('请设置初始密码', 'warn'); return; }
    setSaving(true);
    try {
      await api('/api/users', { method: 'POST', body: JSON.stringify({ username: form.username.trim(), password: form.password, role: form.role, display_name: form.display_name.trim() || form.username.trim() }) });
      setCreateOpen(false); await load(); toast('已创建用户', 'ok');
    } catch (e) { toast((e as Error).message || '创建失败', 'danger'); }
    finally { setSaving(false); }
  }

  function openPwd(u: User) { setPwd(''); setPwdFor(u); }

  async function doPwd() {
    if (!pwdFor) return;
    if (!pwd) { toast('请输入新密码', 'warn'); return; }
    setPwdSaving(true);
    try { await api(`/api/users/${pwdFor.id}/password`, { method: 'POST', body: JSON.stringify({ password: pwd }) }); setPwdFor(null); toast('已重置密码', 'ok'); }
    catch (e) { toast((e as Error).message || '改密码失败', 'danger'); }
    finally { setPwdSaving(false); }
  }

  return (
    <div>
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap', marginBottom: 'var(--sp-5)' }}>
        <p className="muted" style={{ margin: 0, maxWidth: '68ch' }}>
          账号即「谁能登录这套系统、登录后能干什么」。三种角色：<b>只看</b>（查询/统计/地图）、<b>能手</b>（可录入/改/打印）、<b>总管</b>（全部，含批量迁移）。
        </p>
        <button className="btn btn-primary btn-sm" onClick={openCreate} style={{ flex: '0 0 auto' }}><Plus size={16} /> 新建用户</button>
      </div>

      <div className="card" style={{ overflow: 'hidden' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--sp-4) var(--sp-5)', borderBottom: '1px solid var(--border)' }}>
          <b style={{ fontSize: 'var(--fs-lg)' }}>用户名单</b>
          <button className="btn btn-ghost btn-sm" onClick={load}><RefreshCw size={14} /> 刷新</button>
        </div>
        {loading ? (
          <div style={{ padding: 'var(--sp-5)', display: 'grid', gap: 10 }}>
            {Array.from({ length: 4 }).map((_, i) => <div key={i} className="skeleton" style={{ height: 22 }} />)}
          </div>
        ) : users.length === 0 ? (
          <EmptyState title="还没有用户" hint="点右上「+ 新建用户」添加第一位成员" />
        ) : (
          <table className="table">
            <thead><tr>
              <th>用户名</th><th>显示名</th><th>角色</th><th>状态</th><th>最近登录</th><th style={{ textAlign: 'right' }}>操作</th>
            </tr></thead>
            <tbody>
              {users.map(u => {
                const isMe = u.id === meId;
                return (
                  <tr key={u.id}>
                    <td className="mono">
                      {u.username}
                      {isMe && <span className="muted" style={{ marginLeft: 8, fontSize: 'var(--fs-xs)' }}>（你）</span>}
                    </td>
                    <td>{u.display_name || <span className="muted">—</span>}</td>
                    <td>
                      <select className="select" style={{ padding: '5px 10px', fontSize: 'var(--fs-sm)' }} value={u.role} onChange={e => changeRole(u, e.target.value)} disabled={isMe}>
                        {ROLE_ORDER.map(r => <option key={r} value={r}>{ROLE_WORD[r]} · {r}</option>)}
                      </select>
                    </td>
                    <td>
                      <span className={`pill ${isActive(u) ? 'ok' : ''}`} style={{ cursor: isMe ? 'not-allowed' : 'pointer' }}
                        title={isMe ? '不能改自己的状态' : '点击切换启用 / 禁用'}
                        onClick={() => { if (!isMe) toggleStatus(u); }}>
                        {isActive(u) ? '启用' : '禁用'}
                      </span>
                    </td>
                    <td className="mono" style={{ fontSize: 'var(--fs-sm)' }}>{u.last_login_at || <span className="muted">从未</span>}</td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <button className="btn btn-ghost btn-sm" onClick={() => openPwd(u)} title="重置密码"><KeyRound size={14} /> 改密码</button>
                      <button className="btn btn-ghost btn-sm" style={{ marginLeft: 6, color: isMe ? 'var(--text-dim)' : 'var(--danger)' }}
                        onClick={() => !isMe && remove(u)} disabled={isMe} title={isMe ? '不能删除自己' : '删除用户'}>
                        <Trash2 size={14} /> 删除
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <p className="muted" style={{ margin: 'var(--sp-4) 0 0', fontSize: 'var(--fs-sm)' }}>
        提示：系统会<b>至少保留一个启用的总管（管理员）</b>；若你禁用 / 改角色 / 删除的是最后一位管理员，后端会拦下并把原因以提示浮层返回。
      </p>

      {/* 新建用户 Modal */}
      <Modal open={createOpen} onClose={() => setCreateOpen(false)}
        title="新建用户"
        footer={<>
          <button className="btn btn-ghost" onClick={() => setCreateOpen(false)}>取消</button>
          <button className="btn btn-primary" disabled={saving} onClick={doCreate}><Plus size={16} /> {saving ? '创建中…' : '创建用户'}</button>
        </>}>
        <div style={{ display: 'grid', gap: 'var(--sp-5)' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-4)' }}>
            <div className="field">
              <span className="label">用户名（登录账号）</span>
              <input className="input mono" value={form.username} onChange={e => setForm(f => ({ ...f, username: e.target.value }))} placeholder="如 zhangsan" autoComplete="off" />
            </div>
            <div className="field">
              <span className="label">显示名（姓名 / 备注）</span>
              <input className="input" value={form.display_name} onChange={e => setForm(f => ({ ...f, display_name: e.target.value }))} placeholder="如 张老师" />
            </div>
          </div>
          <div className="field" style={{ maxWidth: 360 }}>
            <span className="label">初始密码</span>
            <input className="input mono" type="password" value={form.password} onChange={e => setForm(f => ({ ...f, password: e.target.value }))} placeholder="至少 6 位" autoComplete="new-password" />
          </div>
          <div>
            <span className="label" style={{ display: 'block', marginBottom: 'var(--sp-2)' }}>角色（选一档）</span>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(160px,1fr))', gap: 'var(--sp-3)' }}>
              {ROLE_ORDER.map(r => {
                const on = form.role === r;
                return (
                  <button key={r} type="button" onClick={() => setForm(f => ({ ...f, role: r }))} className="card card-hover"
                    style={{ textAlign: 'left', cursor: 'pointer', padding: 'var(--sp-4)',
                      border: on ? '2px solid var(--accent)' : '1px solid var(--border)',
                      background: on ? 'var(--accent-soft)' : 'var(--surface)' }}>
                    <div style={{ fontWeight: 700, fontSize: 'var(--fs-lg)', color: on ? 'var(--accent-strong)' : 'var(--text)' }}>{ROLE_WORD[r]}</div>
                    <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: 4 }}>{ROLE_DESC[r]}</div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </Modal>

      {/* 改密码 Modal */}
      <Modal open={!!pwdFor} onClose={() => setPwdFor(null)}
        title={`重置密码 · ${pwdFor?.display_name || pwdFor?.username || ''}`}
        footer={<>
          <button className="btn btn-ghost" onClick={() => setPwdFor(null)}>取消</button>
          <button className="btn btn-primary" disabled={pwdSaving} onClick={doPwd}><KeyRound size={16} /> {pwdSaving ? '保存中…' : '保存新密码'}</button>
        </>}>
        <div className="field" style={{ maxWidth: 360 }}>
          <span className="label">新密码</span>
          <input className="input mono" type="password" value={pwd} onChange={e => setPwd(e.target.value)} placeholder="至少 6 位" autoComplete="new-password"
            onKeyDown={e => { if (e.key === 'Enter') doPwd(); }} />
          <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>用户下次登录即用新密码。</span>
        </div>
      </Modal>
    </div>
  );
}
