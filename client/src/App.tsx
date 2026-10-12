import { useEffect, useState } from 'react';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Dict from './pages/Dict';
import FtaHub from './pages/fta/FtaHub';
import IsolateHub from './pages/isolate/IsolateHub';
import { api, getToken, clearToken } from './api';
import { ACCENTS, getMode, getAccent, setMode, setAccent } from './theme';
import type { Accent } from './theme';

const ACCENT_HEX: Record<Accent, string> = {
  moss: '#2F7A3A', ocean: '#1F6F78', amber: '#B5651D', plum: '#6B2E5E', graphite: '#3A3F44',
};

function ThemeControls() {
  const [mode, setM] = useState(getMode());
  const [accent, setA] = useState(getAccent());
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
      <div style={{ display: 'flex', gap: 7 }}>
        {ACCENTS.map(a => (
          <button key={a.id} title={a.zh} aria-label={a.zh}
            onClick={() => { setAccent(a.id); setA(a.id); }}
            style={{ width: 16, height: 16, borderRadius: '50%', cursor: 'pointer',
              background: ACCENT_HEX[a.id],
              border: accent === a.id ? '2px solid var(--text)' : '2px solid transparent',
              boxShadow: '0 0 0 1px var(--border-strong) inset' }} />
        ))}
      </div>
      <button className="btn btn-ghost btn-sm"
        onClick={() => { const m = mode === 'dark' ? 'light' : 'dark'; setMode(m); setM(m); }}>
        {mode === 'dark' ? '☾ 暗色' : '☀ 亮色'}
      </button>
    </div>
  );
}

const NAV: { href: string; label: string; live?: boolean }[] = [
  { href: '#/dashboard', label: '工作台', live: true },
  { href: '#/dict', label: '字典管理', live: true },
  { href: '#/fta', label: 'FTA 卡管理', live: true },
  { href: '#/isolate', label: '晚疫病菌库', live: true },
  { href: '#/print', label: '标签打印' },
  { href: '#/stats', label: '分析 · 地图' },
];

export default function App() {
  const [user, setUser] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [route, setRoute] = useState(location.hash || '#/dashboard');
  useEffect(() => { const h = () => setRoute(location.hash || '#/dashboard'); addEventListener('hashchange', h); return () => removeEventListener('hashchange', h); }, []);
  useEffect(() => { (async () => { if (!getToken()) { setLoading(false); return; } try { const r = await api('/api/auth/me'); setUser(r.user); } catch {} setLoading(false); })(); }, []);

  if (loading) return <div className="skeleton" style={{ height: '100vh', borderRadius: 0 }} />;
  if (!user) return <Login onOk={setUser} />;

  return (
    <div className="shell fade-up">
      <aside className="navrail">
        <div className="brand">CCCAP <span className="muted" style={{ fontWeight: 400 }}>· 晚疫病菌平台</span></div>
        {NAV.map(n => n.live ? (
          <a key={n.href} href={n.href} className={`navlink${route === n.href ? ' active' : ''}`}>{n.label}</a>
        ) : (
          <span key={n.href} className="navlink" style={{ opacity: .4, cursor: 'not-allowed' }} title="阶段 1–3 加入">{n.label}</span>
        ))}
        <div style={{ marginTop: 'auto' }} className="label">v0.1 · 阶段0</div>
      </aside>
      <main className="main">
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 'var(--sp-6)' }}>
          <ThemeControls />
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <span className="muted">{user.display_name} · {user.role}</span>
            <button className="btn btn-ghost btn-sm" onClick={() => { clearToken(); setUser(null); }}>退出</button>
          </div>
        </div>
        {route.startsWith('#/isolate') ? <IsolateHub /> : route.startsWith('#/fta') ? <FtaHub /> : route === '#/dict' ? <Dict /> : <Dashboard />}
      </main>
    </div>
  );
}
