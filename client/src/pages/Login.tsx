import { useState } from 'react';
import type { FormEvent } from 'react';
import { api, setToken } from '../api';

export default function Login({ onOk }: { onOk: (u: any) => void }) {
  const [username, setUsername] = useState(''); const [password, setPassword] = useState(''); const [err, setErr] = useState('');
  async function submit(e: FormEvent) {
    e.preventDefault(); setErr('');
    try { const r = await api('/api/auth/login', { method: 'POST', body: JSON.stringify({ username, password }) }); setToken(r.token); onOk(r.user); }
    catch (e: any) { setErr(e.message); }
  }
  return (
    <div style={{ maxWidth: 360, margin: '10vh auto', fontFamily: 'sans-serif' }}>
      <h2>CCCAP 晚疫病菌管理平台</h2>
      <form onSubmit={submit}>
        <input placeholder="用户名" value={username} onChange={e => setUsername(e.target.value)} style={{ width: '100%', padding: 8, margin: '6px 0' }} />
        <input placeholder="密码" type="password" value={password} onChange={e => setPassword(e.target.value)} style={{ width: '100%', padding: 8, margin: '6px 0' }} />
        {err && <div style={{ color: 'red', fontSize: 13 }}>{err}</div>}
        <button type="submit" style={{ width: '100%', padding: 10, marginTop: 8 }}>登录</button>
      </form>
    </div>
  );
}
