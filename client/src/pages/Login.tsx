import { useState } from 'react';
import type { FormEvent } from 'react';
import { Sun, Moon } from 'lucide-react';
import { api, setToken } from '../api';
import { ACCENTS, getMode, getAccent, getCustomAccent, setMode, setAccent } from '../theme';
import type { PresetAccent } from '../theme';

// 色板色值统一来自 theme.css 的 --pal-* 令牌（禁止 JS 硬编码颜色）
const ACCENT_HEX: Record<PresetAccent, string> = {
  moss: 'var(--pal-moss)', ocean: 'var(--pal-ocean)', amber: 'var(--pal-amber)', plum: 'var(--pal-plum)', graphite: 'var(--pal-graphite)',
};

function LoginTheme() {
  const [mode, setM] = useState(getMode());
  const [accent, setA] = useState(getAccent());
  const customHex = getCustomAccent();
  const Dark = mode === 'dark';
  return (
    <div className="login-foot" style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
      <div className="swatches">
        {ACCENTS.map(a => (
          <button key={a.id} type="button" title={a.zh} aria-label={a.zh}
            className={`swatch${accent === a.id ? ' on' : ''}`}
            onClick={() => { setAccent(a.id); setA(a.id); }}
            style={{ background: ACCENT_HEX[a.id] }} />
        ))}
        {customHex && (
          <button type="button" title="自定义" aria-label="自定义"
            className={`swatch${accent === 'custom' ? ' on' : ''}`}
            onClick={() => { setAccent('custom'); setA('custom'); }}
            style={{ background: customHex }} />
        )}
      </div>
      <button type="button" className="btn btn-ghost btn-sm"
        onClick={() => { const m = Dark ? 'light' : 'dark'; setMode(m); setM(m); }}>
        {Dark ? <Moon size={15} /> : <Sun size={15} />} {Dark ? '暗色' : '亮色'}
      </button>
    </div>
  );
}

// 微孔板井格装饰：12×4，散布若干“已接种”孔位（纯 CSS，无图片）
function Microplate() {
  const on = new Set([14, 15, 16, 27, 28, 39, 40, 41, 26]);
  return (
    <div className="microplate" aria-hidden>
      {Array.from({ length: 48 }).map((_, i) => (
        <i key={i} className={on.has(i) ? 'on' : undefined} />
      ))}
    </div>
  );
}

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
      <section className="login-hero fade-up">
        <div className="hero-brand">CCCAP</div>
        <div className="hero-sub">晚疫病菌资源管理平台</div>
        <p className="hero-blurb">
          为实验室的 FTA 卡样本与晚疫病菌菌株建立一份可追溯的科学日志——
          从发卡、采集、分离到传代与冻存，每一枚编号都留在了纸页之间。
        </p>
        <div className="hero-rules">
          <div className="label" style={{ marginBottom: 12 }}>Phytophthora infestans · 内网资源管理</div>
          <Microplate />
        </div>
        <LoginTheme />
      </section>

      <div className="login-form-side">
        <form className="card card-pad login-card fade-up" onSubmit={submit}>
          <div className="section-title" style={{ fontSize: 20, marginBottom: 2 }}>登录</div>
          <div className="label" style={{ marginBottom: 'var(--sp-5)' }}>进入你的实验台</div>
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
    </div>
  );
}
