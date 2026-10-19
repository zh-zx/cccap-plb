import { useEffect, useRef, useState } from 'react';
import {
  Fingerprint, Microscope, Sprout, ArrowRightLeft, Snowflake, ClipboardCheck, Boxes,
  ArrowRight, ChevronRight, ChevronDown,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { api } from '../../api';
import { PageHeader } from '../../components/ui';

const todayISO = () => new Date().toISOString().slice(0, 10);

type OpAction = { href: string; label: string; desc: string; icon: LucideIcon };

const ACTIONS: OpAction[] = [
  { href: '#/operator/record?type=activate', label: '活化', desc: '批量记录活化菌株', icon: Sprout },
  { href: '#/operator/record?type=plate', label: '转板', desc: '批量记录转培养皿', icon: ArrowRightLeft },
  { href: '#/operator/record?type=tube', label: '转冻存管', desc: '记录并自动放管入盒', icon: Snowflake },
  { href: '#/operator/inspection', label: '巡检', desc: '异常上报与解决', icon: ClipboardCheck },
  { href: '#/operator/storage', label: '存储查看', desc: '设备 / 冻存盒占用', icon: Boxes },
];

export default function OperatorHome({ user }: { user?: any }) {
  const name = user?.display_name || user?.username || '操作员';
  const [showBacteria, setShowBacteria] = useState(false);
  const [todayCount, setTodayCount] = useState<number | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const r = await api<{ rows: { op_date: string }[] }>('/api/work-records?limit=100');
        setTodayCount((r.rows || []).filter(x => x.op_date === todayISO()).length);
      } catch { setTodayCount(null); }
    })();
  }, []);

  function toggleBacteria() {
    const next = !showBacteria;
    setShowBacteria(next);
    if (next) window.setTimeout(() => menuRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }), 80);
  }

  return (
    <div className="fade-up">
      <PageHeader
        eyebrow="操作员工作台"
        title="工作台"
        subtitle={<>你好，<b>{name}</b>。选择今天要处理的业务。</>}
        actions={todayCount != null ? <span className="pill ok">今天已完成 {todayCount} 次补录</span> : undefined}
      />

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 'var(--sp-5)' }}>
        <a href="#/fta" className="card card-pad card-hover"
          style={{ minHeight: 190, display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)', color: 'inherit', textDecoration: 'none', position: 'relative', overflow: 'hidden' }}>
          <Fingerprint size={124} aria-hidden style={{ position: 'absolute', right: -22, bottom: -28, opacity: .06 }} />
          <span className="empty-ico" style={{ margin: 0 }}><Fingerprint size={26} /></span>
          <div>
            <div className="eyebrow">样品资源</div>
            <div className="h-display" style={{ fontSize: 'var(--fs-2xl)', marginTop: 6 }}>FTA 卡</div>
            <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: 6 }}>查看 FTA 样品与发卡批次（以只读为主）</div>
          </div>
          <span className="btn btn-ghost btn-sm" style={{ alignSelf: 'flex-start', marginTop: 'auto', pointerEvents: 'none' }}>
            进入 FTA <ArrowRight size={15} />
          </span>
        </a>

        <button type="button" onClick={toggleBacteria} aria-expanded={showBacteria}
          className="card card-pad card-hover"
          style={{
            minHeight: 190, display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)', textAlign: 'left',
            font: 'inherit', color: 'inherit', cursor: 'pointer', position: 'relative', overflow: 'hidden',
            borderColor: showBacteria ? 'var(--accent)' : undefined,
          }}>
          <Microscope size={124} aria-hidden style={{ position: 'absolute', right: -22, bottom: -28, opacity: .06 }} />
          <span className="empty-ico" style={{ margin: 0 }}><Microscope size={26} /></span>
          <div>
            <div className="eyebrow">日常实验</div>
            <div className="h-display" style={{ fontSize: 'var(--fs-2xl)', marginTop: 6 }}>晚疫病菌</div>
            <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: 6 }}>活化 · 转板 · 转冻存管 · 巡检 · 存储</div>
          </div>
          <span style={{ marginTop: 'auto', display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--fs-sm)', fontWeight: 600, color: 'var(--accent-strong)' }}>
            {showBacteria ? <>收起功能 <ChevronDown size={15} /></> : <>选择操作 <ChevronRight size={15} /></>}
          </span>
        </button>
      </div>

      {showBacteria && (
        <div ref={menuRef} className="anim-fade" style={{ marginTop: 'var(--sp-6)' }}>
          <div className="subhead">
            <div className="subhead-main">
              <h2 className="section-title">晚疫病菌功能</h2>
              <div className="subhead-hint">扫码 / 搜索菌株后批量或单株记录</div>
            </div>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(176px, 1fr))', gap: 'var(--sp-4)' }}>
            {ACTIONS.map(a => {
              const Icon = a.icon;
              return (
                <a key={a.href} href={a.href} className="card card-pad card-hover"
                  style={{ display: 'flex', flexDirection: 'column', gap: 10, color: 'inherit', textDecoration: 'none', minHeight: 138 }}>
                  <span className="empty-ico" style={{ margin: 0, width: 38, height: 38, flex: '0 0 38px' }}><Icon size={19} /></span>
                  <div style={{ marginTop: 'auto' }}>
                    <div style={{ fontWeight: 700 }}>{a.label}</div>
                    <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 2 }}>{a.desc}</div>
                  </div>
                </a>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
