import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ReactNode } from 'react';

export const RESULT_TONE: Record<string, string> = { '成功': 'ok', 'Failed': 'danger', '存疑': 'warn', '对照': 'warn', '未结果': '' };
export const STAGE_TONE: Record<string, string> = { '完成': 'ok', '进行中': 'warn', '失败': 'danger', '未开始': '' };

export function StatusPill({ status }: { status?: string }) {
  if (!status) return null;
  return <span className={`pill ${RESULT_TONE[status] || ''}`}>{status}</span>;
}

export function StageRow({ label, status, date, operator }: { label: string; status?: string; date?: string; operator?: string }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
      <div>
        <div className="label">{label}</div>
        {(date || operator) && <div className="muted num" style={{ fontSize: 'var(--fs-sm)', marginTop: 2 }}>{[date, operator].filter(Boolean).join(' · ')}</div>}
      </div>
      <span className={`pill ${STAGE_TONE[status || ''] || ''}`}>{status || '未开始'}</span>
    </div>
  );
}

/* ---- 空态：柔和圆形图标（lucide 元素）+ 标题 + 说明 ---- */
export function EmptyState({ title, hint, icon }: { title: string; hint?: string; icon?: ReactNode }) {
  return (
    <div className="empty-state">
      {icon && <div className="empty-ico" aria-hidden>{icon}</div>}
      <div className="empty-title">{title}</div>
      {hint && <div className="empty-hint">{hint}</div>}
    </div>
  );
}

/* ---- 骨架：与真实内容同形（文本行 / 卡片） ---- */
export function SkeletonLines({ rows = 4 }: { rows?: number }) {
  return <div className="skeleton-rows">{Array.from({ length: rows }).map((_, i) => <div key={i} className="skeleton skeleton-line" />)}</div>;
}

export function Modal({ open, onClose, title, children, footer, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  if (!open) return null;
  // Portal 到 body：.shell 的 fade-up 动画（fill-mode both）会给 fixed 后代当包含块，
  // 遮罩会被困在页面容器里盖不满视口（半黑半亮）；挂到 body 彻底摆脱祖先影响。
  return createPortal(
    <div onClick={onClose} className="anim-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', display: 'grid', placeItems: 'center', zIndex: 50 }}>
      <div className="card anim-pop modal-panel" onClick={e => e.stopPropagation()} style={{ width: wide ? 'min(920px,94vw)' : 'min(640px,92vw)', maxHeight: '88vh', display: 'flex', flexDirection: 'column' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--sp-4) var(--sp-5)', borderBottom: '1px solid var(--border)' }}>
          <b style={{ fontSize: 'var(--fs-xl)' }}>{title}</b>
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="关闭">✕</button>
        </div>
        <div style={{ padding: 'var(--sp-5)', overflow: 'auto' }}>{children}</div>
        {footer && <div style={{ padding: 'var(--sp-4) var(--sp-5)', borderTop: '1px solid var(--border)', display: 'flex', gap: 8, justifyContent: 'flex-end' }}>{footer}</div>}
      </div>
    </div>,
    document.body
  );
}

export function Drawer({ open, onClose, title, children, footer }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode }) {
  if (!open) return null;
  // 同 Modal：Portal 到 body，遮罩真正铺满视口，也不再受底栏 z-index 牵连
  return createPortal(
    <div onClick={onClose} className="anim-overlay" style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,.4)', zIndex: 50 }}>
      <div onClick={e => e.stopPropagation()} className="anim-slide-right drawer-panel" style={{ position: 'absolute', right: 0, top: 0, height: '100vh', width: 'min(560px,94vw)', background: 'var(--surface)', borderLeft: '1px solid var(--border)', display: 'flex', flexDirection: 'column', boxShadow: 'var(--shadow-3)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--sp-4) var(--sp-5)', borderBottom: '1px solid var(--border)' }}>
          <b style={{ fontSize: 'var(--fs-xl)' }}>{title}</b>
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="关闭">✕</button>
        </div>
        <div style={{ padding: 'var(--sp-5)', overflow: 'auto', flex: 1 }}>{children}</div>
        {footer && <div style={{ padding: 'var(--sp-4) var(--sp-5)', borderTop: '1px solid var(--border)', display: 'flex', gap: 8, justifyContent: 'flex-end' }}>{footer}</div>}
      </div>
    </div>,
    document.body
  );
}

export function Toolbar({ children }: { children: ReactNode }) {
  return <div style={{ display: 'flex', gap: 'var(--sp-3)', flexWrap: 'wrap', alignItems: 'flex-end', marginBottom: 'var(--sp-4)' }}>{children}</div>;
}

export function Pagination({ page, size, total, onPage }: { page: number; size: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / size));
  return (
    <div style={{ display: 'flex', gap: 8, alignItems: 'center', justifyContent: 'space-between', marginTop: 'var(--sp-4)' }}>
      <span className="muted num" style={{ fontSize: 'var(--fs-sm)' }}>{total} 条 · 第 {page}/{pages} 页</span>
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="btn btn-ghost btn-sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>上一页</button>
        <button className="btn btn-ghost btn-sm" disabled={page >= pages} onClick={() => onPage(page + 1)}>下一页</button>
      </div>
    </div>
  );
}

/* ---- 页头：eyebrow + 展示标题 + 可选副标题 + 右侧动作（每页唯一大标题） ---- */
export function PageHeader({ eyebrow, title, subtitle, actions }: { eyebrow?: string; title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div className="page-head-main">
        {eyebrow && <span className="eyebrow">{eyebrow}</span>}
        <h1 className="page-title">{title}</h1>
        {subtitle && <p className="page-sub">{subtitle}</p>}
      </div>
      {actions && <div className="page-head-actions">{actions}</div>}
    </div>
  );
}

/* ---- 次级区块头：hub 子内容 / 设置子页（无大标题，标题用 .section-title） ---- */
export function SubHeader({ title, hint, actions }: { title: string; hint?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="subhead">
      <div className="subhead-main">
        <h2 className="section-title">{title}</h2>
        {hint && <div className="subhead-hint">{hint}</div>}
      </div>
      {actions && <div className="subhead-actions">{actions}</div>}
    </div>
  );
}

/* ---- 区块卡：小 eyebrow + 标题（+右侧动作） + 发丝分隔 + 卡体；bleed=卡体去内边距（放整宽表格） ---- */
export function SectionCard({ eyebrow, title, actions, children, id, bleed }: { eyebrow?: string; title: ReactNode; actions?: ReactNode; children: ReactNode; id?: string; bleed?: boolean }) {
  return (
    <section id={id} className="card section-card" style={id ? { scrollMarginTop: 12 } : undefined}>
      <div className="section-card-head">
        <div className="section-card-main">
          {eyebrow && <div className="eyebrow">{eyebrow}</div>}
          <h2 className="section-card-title">{title}</h2>
        </div>
        {actions && <div className="section-card-actions">{actions}</div>}
      </div>
      <div className={`section-card-body${bleed ? ' section-card-body--bleed' : ''}`}>{children}</div>
    </section>
  );
}

/* ---- 分段标签：hub 内切换 ---- */
export function Tabs({ tabs, value, onChange }: { tabs: [string, string][]; value: string; onChange: (v: string) => void }) {
  return (
    <div className="tabs" role="tablist">
      {tabs.map(([id, label]) => (
        <button key={id} type="button" role="tab" aria-selected={value === id}
          className={`tab${value === id ? ' active' : ''}`} onClick={() => onChange(id)}>{label}</button>
      ))}
    </div>
  );
}

/* ---- 统计卡：Fraunces 大数字 + 语义色 ---- */
export type StatTone = 'ok' | 'warn' | 'danger' | 'accent';
export function StatCard({ label, value, hint, tone }: { label: string; value: ReactNode; hint?: ReactNode; tone?: StatTone }) {
  return (
    <div className={`card card-pad card-hover stat-card${tone ? ` tone-${tone}` : ''}`}>
      <div className="stat-label">{label}</div>
      <div className="stat-num">{value}</div>
      {hint && <div className="stat-hint">{hint}</div>}
    </div>
  );
}

/* ---- Toast 事件总线（无外部依赖）---- */
export type ToastTone = 'ok' | 'warn' | 'danger' | 'info' | 'accent';
const TOAST_EVT = 'plb:toast';
let toastSeq = 0;
export function toast(msg: string, tone: ToastTone = 'accent') {
  const detail = { id: ++toastSeq, msg, tone };
  window.dispatchEvent(new CustomEvent(TOAST_EVT, { detail }));
}

type ToastItem = { id: number; msg: string; tone: ToastTone };
export function Toaster() {
  const [items, setItems] = useState<ToastItem[]>([]);
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent<ToastItem>).detail;
      setItems(prev => [...prev, d]);
      window.setTimeout(() => setItems(prev => prev.filter(x => x.id !== d.id)), 3000);
    };
    window.addEventListener(TOAST_EVT, h);
    return () => window.removeEventListener(TOAST_EVT, h);
  }, []);
  return (
    <div className="toaster" aria-live="polite">
      {items.map(t => (
        <div key={t.id} className={`toast ${t.tone === 'accent' ? '' : t.tone}`}>
          <span className="toast-dot" />
          <span>{t.msg}</span>
        </div>
      ))}
    </div>
  );
}
