import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  LayoutDashboard, BookMarked, Fingerprint, Microscope, Printer, Map, Palette, Settings as SettingsIcon, Bell, QrCode, ClipboardList, Dna, LibraryBig, ListTodo, KeyRound,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import Login from './pages/Login';
import Dashboard from './pages/Dashboard';
import Dict from './pages/Dict';
// 重量级路由按需懒加载：echarts(分析) / xlsx(FTA 导入) 拆出主块，减小首屏 JS
const Settings = lazy(() => import('./pages/Settings'));
const FtaHub = lazy(() => import('./pages/fta/FtaHub'));
// FTA DNA 的位置树管理（v1.20.10 拆分）：固定 fta_dna 域，独立于菌株库的「冻存管与位置」
const FtaLocations = lazy(() => import('./pages/isolate/Locations'));
const IsolateHub = lazy(() => import('./pages/isolate/IsolateHub'));
const AnalyticsHub = lazy(() => import('./pages/analytics/AnalyticsHub'));
const PrintHub = lazy(() => import('./pages/print/PrintHub'));
const Messages = lazy(() => import('./pages/Messages'));
const ScanRegister = lazy(() => import('./pages/ScanRegister'));
const OpLog = lazy(() => import('./pages/OpLog'));
// 阶段N：操作员极简入口（批量补录 / 巡检 / 存储总览）
const OperatorHome = lazy(() => import('./pages/operator/OperatorHome'));
const BatchRecord = lazy(() => import('./pages/operator/BatchRecord'));
const Inspection = lazy(() => import('./pages/operator/Inspection'));
const StorageOverview = lazy(() => import('./pages/operator/StorageOverview'));
// v1.20.14：统一待办页（管理员「病菌库 → 待办」tab 与操作员「待办」菜单共用）
const Todos = lazy(() => import('./pages/Todos'));
const Primers = lazy(() => import('./pages/Primers'));
const FileHub = lazy(() => import('./pages/FileHub'));
import { Modal, Toaster, toast } from './components/ui';
import { api, getToken, setToken, clearToken } from './api';
import { APP_VERSION } from './version';
import { ACCENTS, getMode, getAccent, getCustomAccent, setMode, setAccent, loadThemeAccentFromServer } from './theme';
import type { PresetAccent } from './theme';

const ACCENT_HEX: Record<PresetAccent, string> = {
  moss: '#1F7A4C', ocean: '#0E7490', amber: '#B45309', plum: '#8B3A62', graphite: '#334155',
};

// 用户 chip 头像：取显示名/用户名首字（中文取首字，英文取首字母）
const initial = (s?: string) => (s || '?').trim().charAt(0).toUpperCase() || '?';

/* ---- 外观弹出器：亮暗 + 5 套色板 + 自定义色收进弹层（点外部 / Esc 收起） ---- */
function AppearanceControls() {
  const [open, setOpen] = useState(false);
  const [mode, setM] = useState(getMode());
  const [accent, setA] = useState(getAccent());
  const boxRef = useRef<HTMLDivElement>(null);
  const customHex = getCustomAccent();
  const Dark = mode === 'dark';
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  return (
    <div className="appearance" ref={boxRef}>
      <button className="btn btn-ghost btn-sm" aria-haspopup="dialog" aria-expanded={open}
        onClick={() => setOpen(o => !o)} title="界面外观：亮暗模式与主题色">
        <Palette size={15} /> 外观
      </button>
      {open && (
        <div className="appearance-pop" role="dialog" aria-label="外观设置">
          <div className="appearance-sec">
            <span className="label">模式</span>
            <div className="seg">
              <button type="button" className={!Dark ? 'on' : ''}
                onClick={() => { setMode('light'); setM('light'); }}>亮色</button>
              <button type="button" className={Dark ? 'on' : ''}
                onClick={() => { setMode('dark'); setM('dark'); }}>暗色</button>
            </div>
          </div>
          <div className="appearance-sec">
            <span className="label">主题色</span>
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
          </div>
        </div>
      )}
    </div>
  );
}

type NavItem = { href: string; label: string; live?: boolean; adminOnly?: boolean; icon: LucideIcon };
const NAV: { section: string; items: NavItem[] }[] = [
  { section: '总览', items: [
    { href: '#/dashboard', label: '工作台', live: true, icon: LayoutDashboard },
    { href: '#/stats', label: '分析 · 地图', live: true, icon: Map },
    { href: '#/messages', label: '消息中心', live: true, icon: Bell },
  ]},
  { section: '资源', items: [
    { href: '#/fta', label: 'FTA 卡管理', live: true, icon: Fingerprint },
    { href: '#/isolate', label: '晚疫病菌库', live: true, icon: Microscope },
  ]},
  { section: '引物库', items: [
    { href: '#/primers', label: '引物库', live: true, icon: Dna },
  ]},
  { section: '文件库', items: [
    { href: '#/files', label: '文件库', live: true, icon: LibraryBig },
  ]},
  { section: '作业', items: [
    { href: '#/scan', label: '扫码登记', live: true, icon: QrCode },
    { href: '#/oplog', label: '操作记录', live: true, icon: ClipboardList },
    { href: '#/print', label: '标签打印', live: true, icon: Printer },
  ]},
  { section: '系统', items: [
    { href: '#/dict', label: '字典管理', live: true, icon: BookMarked },
    { href: '#/settings', label: '系统设置', live: true, adminOnly: true, icon: SettingsIcon },
  ]},
];

// 操作员：极简导航（待办单列菜单项 v1.20.14——异常与传代窗口一眼可见，不用进巡检页找）
const OPERATOR_NAV: { section: string; items: NavItem[] }[] = [
  { section: '工作', items: [
    { href: '#/operator', label: '工作台', live: true, icon: LayoutDashboard },
    { href: '#/operator/todos', label: '待办', live: true, icon: ListTodo },
    { href: '#/messages', label: '消息中心', live: true, icon: Bell },
  ]},
];

export default function App() {
  const [user, setUser] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [unread, setUnread] = useState(0);
  const [siteName, setSiteName] = useState('');
  const [route, setRoute] = useState(location.hash);
  const [pwdOpen, setPwdOpen] = useState(false);
  const [oldPwd, setOldPwd] = useState('');
  const [newPwd, setNewPwd] = useState('');
  const [confirmPwd, setConfirmPwd] = useState('');
  const [pwdSaving, setPwdSaving] = useState(false);
  useEffect(() => { const h = () => setRoute(location.hash); addEventListener('hashchange', h); return () => removeEventListener('hashchange', h); }, []);
  useEffect(() => { (async () => {
    if (!getToken()) { setLoading(false); return; }
    try { const r = await api('/api/auth/me'); setUser(r.user); await loadThemeAccentFromServer(); } catch {}
    // 系统参数：设置浏览器标题与文档语言（轻量；完整界面翻译尚未实现）
    try {
      const g = await api<{ site_name: string; language: string }>('/api/settings/general');
      const sn = g.site_name || '';
      setSiteName(sn);
      document.title = sn || 'CCCAP 晚疫病菌管理平台';
      document.documentElement.lang = g.language === 'en' ? 'en' : 'zh';
    } catch {}
    setLoading(false);
  })(); }, []);
  // 未读消息数：登录后拉取一次，之后由消息中心页面通过 plb:unread 事件实时刷新
  useEffect(() => {
    if (!user) { setUnread(0); return; }
    (async () => { try { const r = await api('/api/messages'); setUnread(r.unread || 0); } catch {} })();
    const h = (e: Event) => setUnread((e as CustomEvent<number>).detail);
    window.addEventListener('plb:unread', h);
    return () => window.removeEventListener('plb:unread', h);
  }, [user]);
  // 角色感知默认路由：operator 的空 hash、以及上一会话遗留的 #/dashboard（换账号登录时
  // 登录页不改 hash）都归位到极简工作台；其余角色空 hash 进入管理概览。
  // v1.20.12 需求 6：operator 也不再进 FTA 卡管理——手输 URL 一律归位工作台。
  // v1.20.13 需求 7：operator 路由白名单——只放行工作台子页、消息中心、
  // 以及病菌库「储存位置」tab 深链（3D 存储视图的「返回病菌库」用，需求 1）；
  // 其余（#/isolate 默认台账、#/fta、#/dashboard、#/dict……）一律归位，防止消息/手输 URL 进入管理员界面。
  useEffect(() => {
    if (!user) return;
    const h = location.hash;
    if (user.role === 'operator') {
      const allowed = !h || h === '#/'
        || h.startsWith('#/operator') || h.startsWith('#/messages')
        || h.startsWith('#/isolate?tab=locations');
      if (!allowed) location.hash = '#/operator';
    } else if (!h) {
      location.hash = '#/dashboard';
    }
  }, [user, route]);

  async function submitPasswordChange() {
    if (!oldPwd || !newPwd) { toast('请填写原密码和新密码', 'warn'); return; }
    if (newPwd.length < 8) { toast('新密码至少 8 位', 'warn'); return; }
    if (newPwd !== confirmPwd) { toast('两次输入的新密码不一致', 'warn'); return; }
    setPwdSaving(true);
    try {
      // 直接 fetch 避免原密码输错返回 401 时被 api() 误清登录态
      const res = await fetch('/api/auth/change-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getToken()}` },
        body: JSON.stringify({ old_password: oldPwd, new_password: newPwd }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { toast(data.error || `修改失败 (${res.status})`, 'danger'); return; }
      if (data.token) setToken(data.token);
      setPwdOpen(false);
      setOldPwd(''); setNewPwd(''); setConfirmPwd('');
      toast('密码已修改，其他终端旧会话已自动失效', 'ok');
    } catch (e: any) {
      toast(e?.message || '修改密码失败', 'danger');
    } finally {
      setPwdSaving(false);
    }
  }

  if (loading) return <div className="skeleton" style={{ height: '100vh', borderRadius: 0 }} />;
  if (!user) return <Login onOk={setUser} />;

  const isOperator = user.role === 'operator';
  const effectiveRoute = route || (isOperator ? '#/operator' : '#/dashboard');
  const navGroups = isOperator ? OPERATOR_NAV : NAV;
  // 切页过渡只按一级路由重建（#/fta -> #/isolate）；同模块子页切换不重放动画
  const routeKey = effectiveRoute.replace(/^#\/?/, '').split(/[?/]/)[0] || 'root';

  return (
    <div className="shell fade-up">
      <aside className="navrail">
        <div className="brand">
          <span className="brand-mark" aria-hidden>{initial(siteName || 'CCCAP')}</span>
          <span className="brand-name">{siteName || 'CCCAP'}</span>
          <span className="brand-sub">晚疫病菌管理平台</span>
        </div>
        {navGroups.map(group => {
          const items = group.items.filter(n => !n.adminOnly || user.role === 'admin');
          if (items.length === 0) return null;
          return (
          <div key={group.section}>
            <div className="navsection">{group.section}</div>
            {items.map(n => {
              const Icon = n.icon;
              const active = effectiveRoute === n.href
                || (n.href === '#/operator' && effectiveRoute.startsWith('#/operator') && !effectiveRoute.startsWith('#/operator/todos'));
              const cls = `navlink${active ? ' active' : ''}`;
              const inner = <><span className="nav-ico"><Icon size={18} strokeWidth={1.9} /></span><span>{n.label}</span>{n.href === '#/messages' && unread > 0 && <span className="nav-badge">{unread > 99 ? '99+' : unread}</span>}</>;
              return n.live ? (
                <a key={n.href} href={n.href} className={cls}>{inner}</a>
              ) : (
                <span key={n.href} className="navlink" style={{ opacity: .4, cursor: 'not-allowed' }} title="阶段 1–3 加入">{inner}</span>
              );
            })}
          </div>
          );
        })}
        <div className="nav-meta"><span className="label">v{APP_VERSION}</span></div>
      </aside>
      <main className="main">
        <div className="topbar">
          <AppearanceControls />
          <div className="topbar-right">
            <div className="user-chip" title={`${user.display_name || user.username} · ${user.role}`}>
              <span className="user-avatar" aria-hidden>{initial(user.display_name || user.username)}</span>
              <span className="user-name">{user.display_name || user.username}<span className="muted" style={{ fontWeight: 400 }}>· {user.role}</span></span>
            </div>
            <button className="btn btn-ghost btn-sm" onClick={() => { setOldPwd(''); setNewPwd(''); setConfirmPwd(''); setPwdOpen(true); }} title="修改当前账号密码">
              <KeyRound size={14} /> 改密码
            </button>
            <button className="btn btn-ghost btn-sm" onClick={() => { clearToken(); setUser(null); }} title="退出登录">退出</button>
          </div>
        </div>
        <div className="page-wrap">
          <div className="route-enter" key={routeKey}>
            <Suspense fallback={<div className="skeleton skeleton-card" style={{ height: 160 }} />}>
              {effectiveRoute.startsWith('#/operator/record') ? <BatchRecord /> : effectiveRoute.startsWith('#/operator/inspection') ? <Inspection /> : effectiveRoute.startsWith('#/operator/storage') ? <StorageOverview /> : effectiveRoute.startsWith('#/operator/todos') ? <Todos user={user} /> : effectiveRoute === '#/operator' ? <OperatorHome user={user} /> : effectiveRoute.startsWith('#/print') ? <PrintHub /> : effectiveRoute.startsWith('#/stats') ? <AnalyticsHub /> : effectiveRoute.startsWith('#/scan') ? <ScanRegister user={user} /> : effectiveRoute.startsWith('#/oplog') ? <OpLog /> : effectiveRoute.startsWith('#/isolate/3d') ? <StorageOverview variant="admin" /> : effectiveRoute.startsWith('#/isolate') ? <IsolateHub user={user} /> : isOperator && effectiveRoute.startsWith('#/fta') ? <Dashboard user={user} /> : effectiveRoute.startsWith('#/fta/locations') ? <FtaLocations fixedDomain="fta_dna" /> : effectiveRoute.startsWith('#/fta') ? <FtaHub /> : effectiveRoute.startsWith('#/primers') ? <Primers /> : effectiveRoute.startsWith('#/files') ? <FileHub /> : effectiveRoute.startsWith('#/messages') ? <Messages user={user} /> : effectiveRoute === '#/dict' ? <Dict /> : effectiveRoute === '#/settings' && user.role === 'admin' ? <Settings /> : <Dashboard user={user} />}
            </Suspense>
          </div>
        </div>
      </main>
      <Modal open={pwdOpen} onClose={() => setPwdOpen(false)} title="修改登录密码"
        footer={<>
          <button className="btn btn-ghost" onClick={() => setPwdOpen(false)} disabled={pwdSaving}>取消</button>
          <button className="btn btn-primary" onClick={submitPasswordChange} disabled={pwdSaving}>{pwdSaving ? '保存中…' : '确认修改'}</button>
        </>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field">
            <span className="label">原密码</span>
            <input className="input" type="password" value={oldPwd} onChange={e => setOldPwd(e.target.value)} autoComplete="current-password" />
          </div>
          <div className="field">
            <span className="label">新密码（至少 8 位）</span>
            <input className="input" type="password" value={newPwd} onChange={e => setNewPwd(e.target.value)} autoComplete="new-password" />
          </div>
          <div className="field">
            <span className="label">确认新密码</span>
            <input className="input" type="password" value={confirmPwd} onChange={e => setConfirmPwd(e.target.value)} autoComplete="new-password"
              onKeyDown={e => { if (e.key === 'Enter' && !pwdSaving) submitPasswordChange(); }} />
          </div>
        </div>
      </Modal>
      <Toaster />
    </div>
  );
}
