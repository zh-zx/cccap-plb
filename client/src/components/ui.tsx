import { useEffect, useLayoutEffect, useRef, useState } from 'react';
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

/* =========================================================================
   弹层原语：Modal / Drawer
   - Portal 到 body：避免 .shell 等祖先的 transform 给 fixed 后代当包含块
   - 进场/退场状态机：mounted → closing → unmounted，退场动画结束才卸载
   - Esc 只关最上层：全局栈序 = 挂载序
   - prefers-reduced-motion 时跳过退场延迟，直接卸载
   ========================================================================= */
const REDUCED = () =>
  typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

const overlayStack: Array<() => void> = [];
let escBound = false;
function bindEscOnce() {
  if (escBound || typeof document === 'undefined') return;
  escBound = true;
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || overlayStack.length === 0) return;
    e.preventDefault();
    overlayStack[overlayStack.length - 1]();
  });
}

/* 退场保留：open 变 false 后先挂着播完退场动画（closing=true），再卸载 */
function usePresence(open: boolean, exitMs: number) {
  const [removed, setRemoved] = useState(!open);
  useEffect(() => {
    if (open) { setRemoved(false); return; }
    if (REDUCED()) { setRemoved(true); return; }
    const t = window.setTimeout(() => setRemoved(true), exitMs);
    return () => window.clearTimeout(t);
  }, [open, exitMs]);
  return { show: open || !removed, closing: !open && !removed };
}

/* 注册到 Esc 栈（只在完全打开时注册；退场中不再响应 Esc） */
function useEscClose(open: boolean, onClose: () => void) {
  const cb = useRef(onClose);
  cb.current = onClose;
  useEffect(() => {
    if (!open) return;
    const fn = () => cb.current();
    overlayStack.push(fn);
    bindEscOnce();
    return () => {
      const i = overlayStack.indexOf(fn);
      if (i >= 0) overlayStack.splice(i, 1);
    };
  }, [open]);
}

export function Modal({ open, onClose, title, children, footer, wide }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const { show, closing } = usePresence(open, 150);
  useEscClose(open, onClose);
  if (!show) return null;
  return createPortal(
    <div className={`modal-overlay ${closing ? 'out' : 'in'}`} onClick={() => { if (!closing) onClose(); }}>
      <div
        className={`modal-panel${wide ? ' wide' : ''} ${closing ? 'out' : 'in'}`}
        role="dialog" aria-modal="true" aria-label={title}
        onClick={e => e.stopPropagation()}
      >
        <div className="modal-head">
          <b className="modal-title">{title}</b>
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="关闭">✕</button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body
  );
}

export function Drawer({ open, onClose, title, children, footer }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode }) {
  const { show, closing } = usePresence(open, 180);
  useEscClose(open, onClose);
  if (!show) return null;
  return createPortal(
    <div className={`modal-overlay ${closing ? 'out' : 'in'}`} onClick={() => { if (!closing) onClose(); }}>
      <div
        className={`drawer-panel ${closing ? 'out' : 'in'}`}
        role="dialog" aria-modal="true" aria-label={title}
        onClick={e => e.stopPropagation()}
      >
        <div className="drawer-head">
          <b className="modal-title">{title}</b>
          <button className="btn btn-ghost btn-sm" onClick={onClose} aria-label="关闭">✕</button>
        </div>
        <div className="drawer-body">{children}</div>
        {footer && <div className="drawer-foot">{footer}</div>}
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

/* ---- 分段标签：hub 内切换；滑块由测宽驱动（transform/width 过渡） ---- */
export function Tabs({ tabs, value, onChange }: { tabs: [string, string][]; value: string; onChange: (v: string) => void }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [ind, setInd] = useState<{ x: number; w: number } | null>(null);

  const measure = () => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const el = wrap.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]');
    if (!el) { setInd(null); return; }
    setInd(prev => (prev && prev.x === el.offsetLeft && prev.w === el.offsetWidth ? prev : { x: el.offsetLeft, w: el.offsetWidth }));
    // Narrow screens: the tab strip scrolls inside .tabs; keep the active tab in view.
    if (wrap.scrollWidth > wrap.clientWidth + 1) {
      const left = el.offsetLeft - 3;
      const right = left + el.offsetWidth;
      if (left < wrap.scrollLeft || right > wrap.scrollLeft + wrap.clientWidth) {
        const max = wrap.scrollWidth - wrap.clientWidth;
        const target = Math.max(0, Math.min(left - (wrap.clientWidth - el.offsetWidth) / 2, max));
        const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
        wrap.scrollTo({ left: target, behavior: reduce ? 'auto' : 'smooth' });
      }
    }
  };

  useLayoutEffect(() => { measure(); }, [value, tabs.length]);
  useEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    window.addEventListener('resize', measure);
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(wrap);
    }
    return () => {
      window.removeEventListener('resize', measure);
      ro?.disconnect();
    };
  }, []);

  return (
    <div className="tabs" role="tablist" ref={wrapRef}>
      {ind && <span className="tab-indicator" aria-hidden style={{ transform: `translateX(${ind.x}px)`, width: ind.w }} />}
      {tabs.map(([id, label]) => (
        <button key={id} type="button" role="tab" aria-selected={value === id}
          className={`tab${value === id ? ' active' : ''}`} onClick={() => onChange(id)}>{label}</button>
      ))}
    </div>
  );
}

/* ---- 统计卡：等宽大数字 + 语义色 ---- */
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
const TOAST_MS = 3000;   // 与 theme.css 的 .toast-bar>i 动画时长保持一致
const TOAST_EXIT_MS = 160;
let toastSeq = 0;
export function toast(msg: string, tone: ToastTone = 'accent') {
  const detail = { id: ++toastSeq, msg, tone };
  window.dispatchEvent(new CustomEvent(TOAST_EVT, { detail }));
}

type ToastItem = { id: number; msg: string; tone: ToastTone };

function ToastCard({ item, onDone }: { item: ToastItem; onDone: (id: number) => void }) {
  const [leaving, setLeaving] = useState(false);
  const leavingRef = useRef(false);
  const paused = useRef(false);
  const remaining = useRef(TOAST_MS);
  const startedAt = useRef(0);
  const timer = useRef(0);

  const dismiss = () => {
    if (leavingRef.current) return;
    leavingRef.current = true;
    window.clearTimeout(timer.current);
    if (REDUCED()) { onDone(item.id); return; }
    setLeaving(true);
    window.setTimeout(() => onDone(item.id), TOAST_EXIT_MS);
  };
  const arm = (ms: number) => {
    startedAt.current = Date.now();
    timer.current = window.setTimeout(dismiss, ms);
  };

  useEffect(() => {
    arm(TOAST_MS);
    return () => window.clearTimeout(timer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onEnter = () => {
    if (leavingRef.current || paused.current) return;
    paused.current = true;
    window.clearTimeout(timer.current);
    remaining.current -= Date.now() - startedAt.current;
  };
  const onLeave = () => {
    if (leavingRef.current || !paused.current) return;
    paused.current = false;
    arm(Math.max(remaining.current, 400));
  };

  return (
    <div
      className={`toast ${item.tone === 'accent' ? '' : item.tone}${leaving ? ' leaving' : ''}`}
      role="status"
      onClick={dismiss}
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
    >
      <span className="toast-dot" aria-hidden />
      <span>{item.msg}</span>
      <span className="toast-bar" aria-hidden><i className={item.tone === 'accent' ? '' : item.tone} /></span>
    </div>
  );
}

export function Toaster() {
  const [items, setItems] = useState<ToastItem[]>([]);
  useEffect(() => {
    const h = (e: Event) => {
      const d = (e as CustomEvent<ToastItem>).detail;
      setItems(prev => [...prev, d]);
    };
    window.addEventListener(TOAST_EVT, h);
    return () => window.removeEventListener(TOAST_EVT, h);
  }, []);
  const done = (id: number) => setItems(prev => prev.filter(x => x.id !== id));
  return (
    <div className="toaster" aria-live="polite">
      {items.map(t => <ToastCard key={t.id} item={t} onDone={done} />)}
    </div>
  );
}
