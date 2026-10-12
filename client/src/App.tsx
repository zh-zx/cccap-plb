import { useEffect, useState } from 'react';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Dict from './pages/Dict';
import { api, getToken, clearToken } from './api';

export default function App() {
  const [user, setUser] = useState<any>(null); const [loading, setLoading] = useState(true);
  const [route, setRoute] = useState(location.hash || '#/dashboard');
  useEffect(() => { const h = () => setRoute(location.hash || '#/dashboard'); addEventListener('hashchange', h); return () => removeEventListener('hashchange', h); }, []);
  useEffect(() => { (async () => { if (!getToken()) { setLoading(false); return; } try { const r = await api('/api/auth/me'); setUser(r.user); } catch {} setLoading(false); })(); }, []);
  if (loading) return <div style={{ padding: 40 }}>加载中…</div>;
  if (!user) return <Login onOk={setUser} />;
  const nav = [['#/dashboard', '工作台'], ['#/dict', '字典管理']];
  return (
    <div style={{ fontFamily: 'sans-serif' }}>
      <header style={{ display: 'flex', gap: 16, padding: '10px 16px', borderBottom: '1px solid #ddd', alignItems: 'center' }}>
        <b>CCCAP 晚疫病菌管理平台</b>
        {nav.map(([h, t]) => <a key={h} href={h} style={{ color: route === h ? '#1976d2' : '#333' }}>{t}</a>)}
        <span style={{ marginLeft: 'auto' }}>{user.display_name}（{user.role}）</span>
        <button onClick={() => { clearToken(); setUser(null); }}>退出</button>
      </header>
      <main style={{ padding: 16 }}>
        {route === '#/dict' ? <Dict /> : <Dashboard />}
      </main>
    </div>
  );
}
