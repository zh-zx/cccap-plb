import { useState } from 'react';
import type { FormEvent } from 'react';
import { api, setToken } from '../api';

export default function Login({ onOk }: { onOk: (u: any) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault(); setErr(''); setLoading(true);
    try { const r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }); setToken(r.token); onOk(r.user); }
    catch (e: any) { setErr(e.message); setLoading(false); }
  }
  return (
    <div className="login-wrap">
      <form className="card card-pad login-card fade-up" onSubmit={submit}>
        <div className="brand" style={{ padding: '0 0 4px' }}>CCCAP</div>
        <div className="label" style={{ marginBottom: 'var(--sp-5)' }}>晚疫病菌管理平台</div>
        <div className="field" style={{ marginBottom: 'var(--sp-4)' }}>
          <span className="label">用户名</span>
          <input className="input" placeholder="username" value={username} onChange={e => setUsername(e.target.value)} autoFocus />
        </div>
        <div className="field" style={{ marginBottom: 'var(--sp-5)' }}>
          <span className="label">密码</span>
          <input className="input" type="password" placeholder="••••••" value={password} onChange={e => setPassword(e.target.value)} />
        </div>
        {err && <div className="pill danger" style={{ marginBottom: 'var(--sp-3)' }}>{err}</div>}
        <button className="btn btn-primary" type="submit" style={{ width: '100%' }} disabled={loading}>
          {loading ? '登录中…' : '登录'}
        </button>
      </form>
    </div>
  );
}
