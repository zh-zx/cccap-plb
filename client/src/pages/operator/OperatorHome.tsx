import { useEffect, useState } from 'react';
import {
  Sprout, ArrowRightLeft, Snowflake, ClipboardCheck, Boxes, ScanLine, ArrowRight, ListTodo,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { api } from '../../api';
import { PageHeader } from '../../components/ui';
import { localToday as todayISO } from '../../time';

// v1.20.13 需求 6：批量录入已包含活化 / 转板 / 转冻存管（页面内可切换类型），
// 独立卡是赘余——改为「批量录入」一张主卡，内嵌常用类型的快捷跳转；功能一个不少。
type QuickType = { href: string; label: string; icon: LucideIcon };
const QUICK_TYPES: QuickType[] = [
  { href: '#/operator/record?type=activate', label: '活化', icon: Sprout },
  { href: '#/operator/record?type=plate', label: '转板', icon: ArrowRightLeft },
  { href: '#/operator/record?type=tube', label: '转冻存管', icon: Snowflake },
];
type OpAction = { href: string; label: string; desc: string; icon: LucideIcon };
// v1.20.14：待办单列（用户确认——操作员的异常待办要覆盖全类别，且不藏在巡检页里）
const SECONDARY: OpAction[] = [
  { href: '#/operator/todos', label: '待办', desc: '未解决异常与该办的传代活儿', icon: ListTodo },
  { href: '#/operator/inspection', label: '巡检', desc: '异常上报与解决', icon: ClipboardCheck },
  { href: '#/operator/storage', label: '存储查看', desc: '设备 / 冻存盒占用（3D）', icon: Boxes },
];

const chipStyle = { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 999, border: '1px solid var(--border-strong)', background: 'var(--surface-2)', color: 'inherit', textDecoration: 'none', fontSize: 'var(--fs-sm)', fontWeight: 600 } as const;

export default function OperatorHome({ user }: { user?: any }) {
  const name = user?.display_name || user?.username || '操作员';
  const [todayCount, setTodayCount] = useState<number | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const r = await api<{ rows: { op_date: string }[] }>('/api/work-records?limit=100');
        setTodayCount((r.rows || []).filter(x => x.op_date === todayISO()).length);
      } catch { setTodayCount(null); }
    })();
  }, []);

  return (
    <div className="fade-up">
      <PageHeader
        eyebrow="操作员工作台"
        title="工作台"
        subtitle={<>你好，<b>{name}</b>。选择今天要处理的业务。</>}
        actions={todayCount != null ? <span className="pill ok">今天已完成 {todayCount} 次录入</span> : undefined}
      />

      <div className="subhead">
        <div className="subhead-main">
          <h2 className="section-title">常用操作</h2>
          <div className="subhead-hint">扫码 / 搜索菌株后批量或单株录入</div>
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))', gap: 'var(--sp-4)' }}>
        {/* 主卡：批量录入（含全部操作类型；常用类型给快捷跳转，点卡片进入后可任意切换） */}
        <div className="card card-pad card-hover" style={{ gridColumn: '1 / -1', display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span className="empty-ico" style={{ margin: 0, width: 38, height: 38, flex: '0 0 38px' }}><ScanLine size={19} /></span>
            <div style={{ flex: '1 1 200px', minWidth: 0 }}>
              <div style={{ fontWeight: 700 }}>批量录入</div>
              <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 2 }}>活化 / 转板 / 转冻存管等全部类型都在这里：连续扫码或搜索，一次录多株</div>
            </div>
            <a className="btn btn-primary btn-sm" href="#/operator/record" style={{ flex: '0 0 auto' }}>进入录入 <ArrowRight size={14} /></a>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>常用类型直达：</span>
            {QUICK_TYPES.map(c => {
              const Icon = c.icon;
              return (
                <a key={c.href} href={c.href} className="pill" style={chipStyle} title={`直接以「${c.label}」开始批量录入`}>
                  <Icon size={14} /> {c.label}
                </a>
              );
            })}
            <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>其他类型进入后可选</span>
          </div>
        </div>
        {SECONDARY.map(a => {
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
  );
}
