import { useEffect, useState } from 'react';
import {
  Sprout, ArrowRightLeft, Snowflake, ClipboardCheck, Boxes, ScanLine, ArrowRight, ListTodo,
  AlertTriangle, CheckCircle2, RefreshCw,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { api } from '../../api';
import { PageHeader, SectionCard } from '../../components/ui';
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

// Batch2：工作台「今日待办」卡片（数据来自 /api/operator/todo，与独立待办页互补——
// 这里只做首页一眼可见的摘要，详情处理走 #/operator/todos 或对应作业页）
type TodoTab = 'overdue' | 'due_soon' | 'open_inspections' | 'pending_plate' | 'pending_activate';
type TodoData = {
  date: string;
  counts: Record<TodoTab, number>;
  overdue: any[];
  due_soon: any[];
  open_inspections: any[];
  pending_plate: any[];
  pending_activate: any[];
};

const TODO_TABS: Array<{ key: TodoTab; label: string; tone: string; jump: string; jumpLabel: string }> = [
  { key: 'overdue', label: '逾期冻存管', tone: 'danger', jump: '#/operator/record?type=activate', jumpLabel: '去活化' },
  { key: 'open_inspections', label: '未解决异常', tone: 'danger', jump: '#/operator/inspection', jumpLabel: '去巡检处理' },
  { key: 'due_soon', label: '临期冻存管', tone: 'warn', jump: '#/operator/record?type=activate', jumpLabel: '去活化' },
  { key: 'pending_plate', label: '待查转板', tone: 'warn', jump: '#/operator/inspection', jumpLabel: '去巡检' },
  { key: 'pending_activate', label: '待转冻存管', tone: 'warn', jump: '#/operator/record?type=tube', jumpLabel: '去转冻存管' },
];

const chipStyle = { display: 'inline-flex', alignItems: 'center', gap: 6, padding: '7px 12px', borderRadius: 999, border: '1px solid var(--border-strong)', background: 'var(--surface-2)', color: 'inherit', textDecoration: 'none', fontSize: 'var(--fs-sm)', fontWeight: 600 } as const;

export default function OperatorHome({ user }: { user?: any }) {
  const name = user?.display_name || user?.username || '操作员';
  const [todayCount, setTodayCount] = useState<number | null>(null);
  const [todo, setTodo] = useState<TodoData | null>(null);
  const [tab, setTab] = useState<TodoTab>('overdue');
  const [todoBusy, setTodoBusy] = useState(false);

  async function loadTodo() {
    setTodoBusy(true);
    try {
      const [wr, td] = await Promise.all([
        api<{ rows: { op_date: string }[] }>('/api/work-records?limit=100').catch(() => null),
        api<TodoData>('/api/operator/todo').catch(() => null),
      ]);
      if (wr) setTodayCount((wr.rows || []).filter(x => x.op_date === todayISO()).length);
      if (td) {
        setTodo(td);
        const firstNonEmpty = TODO_TABS.find(t => (td.counts?.[t.key] || 0) > 0);
        if (firstNonEmpty) setTab(firstNonEmpty.key);
      }
    } finally {
      setTodoBusy(false);
    }
  }

  useEffect(() => { loadTodo(); }, []);

  const totalTodo = todo ? Object.values(todo.counts || {}).reduce((s, n) => s + (n || 0), 0) : 0;
  const activeTabMeta = TODO_TABS.find(t => t.key === tab) || TODO_TABS[0];
  const rows: any[] = todo ? (todo[tab] || []) : [];

  return (
    <div className="fade-up" style={{ display: 'grid', gap: 'var(--sp-5)' }}>
      <PageHeader
        eyebrow="操作员工作台"
        title="工作台"
        subtitle={<>你好，<b>{name}</b>。选择今天要处理的业务。</>}
        actions={todayCount != null ? <span className="pill ok">今天已完成 {todayCount} 次录入</span> : undefined}
      />

      <div>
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

      <SectionCard
        eyebrow="今日待办"
        title={todo ? (totalTodo > 0 ? `待处理事项（${totalTodo} 项）` : '今日暂无待处理事项') : '待处理事项'}
        actions={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            {totalTodo > 0 && <a href={activeTabMeta.jump} className="btn btn-primary btn-sm">{activeTabMeta.jumpLabel}</a>}
            <button className="btn btn-ghost btn-sm" disabled={todoBusy} onClick={loadTodo}>
              <RefreshCw size={14} /> 刷新
            </button>
          </div>
        }
      >
        {!todo ? (
          <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{todoBusy ? '加载中…' : '暂无待办数据'}</div>
        ) : totalTodo === 0 ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--ok)' }}>
            <CheckCircle2 size={18} />
            <span style={{ fontSize: 'var(--fs-sm)' }}>所有在保菌株冻存管、转板与巡检均处于正常状态。</span>
          </div>
        ) : (
          <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {TODO_TABS.map(t => {
                const cnt = todo.counts?.[t.key] || 0;
                const active = tab === t.key;
                return (
                  <button
                    key={t.key}
                    type="button"
                    className={`btn btn-sm ${active ? 'btn-primary' : 'btn-ghost'}`}
                    onClick={() => setTab(t.key)}
                  >
                    {t.label} <span className={`pill ${cnt > 0 ? t.tone : ''}`} style={{ marginLeft: 4 }}>{cnt}</span>
                  </button>
                );
              })}
            </div>

            {rows.length === 0 ? (
              <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>该分类下暂无待处理项。</div>
            ) : (
              <div style={{ overflow: 'auto', maxHeight: 340 }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>菌株号</th>
                      <th>当前库位</th>
                      <th>详情</th>
                      <th className="ta-r">日期 / 天数</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((r, idx) => (
                      <tr key={r.id || r.isolate_id || idx}>
                        <td className="mono" style={{ fontWeight: 600 }}>{r.isolate_no || '—'}</td>
                        <td style={{ fontSize: 'var(--fs-sm)' }}>{r.location || <span className="muted">未登记库位</span>}</td>
                        <td style={{ fontSize: 'var(--fs-sm)' }}>
                          {tab === 'open_inspections' ? (
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                              <AlertTriangle size={14} style={{ color: 'var(--danger)' }} />
                              {r.issue_zh || r.issue || '异常'}{r.note ? ` · ${r.note}` : ''}
                            </span>
                          ) : tab === 'overdue' || tab === 'due_soon' ? (
                            <span>介质：{r.medium || 'water'} · 应传代 {r.due_date}</span>
                          ) : tab === 'pending_plate' ? (
                            <span>转板后超 {r.threshold_days} 天未巡检</span>
                          ) : (
                            <span>活化后超 {r.threshold_days} 天未转冻存管</span>
                          )}
                        </td>
                        <td className="num ta-r">
                          {tab === 'open_inspections' ? (
                            <span className="pill danger">{r.inspect_date || '—'}</span>
                          ) : tab === 'overdue' ? (
                            <span className="pill danger">逾期 {-r.days_left} 天</span>
                          ) : tab === 'due_soon' ? (
                            <span className="pill warn">剩 {r.days_left} 天</span>
                          ) : (
                            <span className="pill warn">已 {r.days_since} 天（{r.event_date}）</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </SectionCard>
    </div>
  );
}
