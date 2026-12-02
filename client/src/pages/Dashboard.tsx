import { useEffect, useState } from 'react';
import { CalendarClock, Inbox, ClipboardList, SlidersHorizontal, ArrowUp, ArrowDown, ShieldAlert, Download } from 'lucide-react';
import { api, downloadFile } from '../api';
import { PageHeader, StatCard, EmptyState, SectionCard, Modal, toast } from '../components/ui';
import { useDict, dictLabel } from './operator/shared';

type Summary = { samples_total: number; isolates_total: number; due_overdue: number; due_soon: number };
type DueRow = { id: string; isolate_no: string; due_date: string | null; overdue: boolean; due_soon: boolean; days_left: number | null };
type RiskData = {
  active_total: number;
  counts: {
    no_tube: number; single_tube: number; single_device: number; multi_device_safe: number;
    poor_health?: number; needs_resourcing?: number;
  };
  no_tube: Array<{ id: string; isolate_no: string; devices: string[] }>;
  single_tube: Array<{ id: string; isolate_no: string; devices: string[] }>;
  single_device: Array<{ id: string; isolate_no: string; tube_count: number; devices: string[] }>;
  poor_health?: Array<{ id: string; isolate_no: string; source_org?: string | null; reasons: string[] }>;
  needs_resourcing?: Array<{ id: string; isolate_no: string; status: string; source_org?: string | null }>;
  by_source_org?: Array<{ source_org: string; needs_resourcing: number; poor_health: number }>;
};
type Msg = { id: string; title: string; body?: string; created_at: string; read_flag: number; ref_table?: string | null };
type WorkRecord = { id: string; op_date: string; op_type: string; count: number; operator: string };
type DashPref = { order: string[]; hidden: string[] };

import { fmtShort as fmtTime } from '../time';

const QUICK: { label: string; href: string; adminOnly?: boolean }[] = [
  { label: '发卡批次', href: '#/fta' },
  { label: '新菌株', href: '#/isolate' },
  { label: '打印标签', href: '#/print' },
  { label: '分析地图', href: '#/stats' },
  { label: '系统设置', href: '#/settings', adminOnly: true },
];

// 工作台模块清单（v1.20.12 需求 7）：可开关 + 可排序，按用户各自保存
const MODULES: { id: string; label: string; desc: string }[] = [
  { id: 'stats', label: '数据统计', desc: '样品 / 菌株数量与到期概况' },
  { id: 'due', label: '到期 / 传代提醒', desc: '逾期与 30 天内临期的菌株' },
  { id: 'risk', label: '保藏风险与状态预警', desc: '待补引（失活/丢失）/ 状态差 / 单管单设备预警' },
  { id: 'quick', label: '快捷入口', desc: '常用页面的跳转按钮' },
  { id: 'msgs', label: '最新消息', desc: '系统提醒与通知' },
  { id: 'recent', label: '最近操作记录', desc: '工作记录的最近几条（录入/巡检）' },
];
const DEFAULT_ORDER = MODULES.map(m => m.id);

export default function Dashboard({ user }: { user?: any }) {
  const [sum, setSum] = useState<Summary | null>(null);
  const [due, setDue] = useState<DueRow[]>([]);
  const [risk, setRisk] = useState<RiskData | null>(null);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [unread, setUnread] = useState(0);
  const [recent, setRecent] = useState<WorkRecord[]>([]);
  const [loading, setLoading] = useState(true);

  // 布局偏好：默认全开、默认顺序；GET 到用户的偏好后覆盖（仅影响本人）
  const [order, setOrder] = useState<string[]>(DEFAULT_ORDER);
  const [hidden, setHidden] = useState<string[]>([]);
  const [custOpen, setCustOpen] = useState(false);

  const opTypes = useDict('op_type');

  useEffect(() => {
    (async () => {
      try {
        const [s, d, m, rk] = await Promise.all([
          api('/api/stats/summary'),
          api('/api/isolates/due'),
          api('/api/messages'),
          api<RiskData>('/api/stats/preservation-risk').catch(() => null),
        ]);
        setSum(s); setDue(d.rows || []); setMsgs((m.items || []).slice(0, 5)); setUnread(m.unread || 0);
        if (rk) setRisk(rk);
      } catch { /* 无数据/未登录时保持空态 */ } finally { setLoading(false); }
    })();
    (async () => {
      try {
        const r = await api<{ rows: WorkRecord[] }>('/api/work-records?limit=6');
        setRecent(r.rows || []);
      } catch { /* 空态 */ }
    })();
    (async () => {
      try {
        const p = await api<{ value: DashPref | null }>('/api/prefs/dashboard');
        if (p.value) {
          // 只认认识的模块 id，防止未来模块增删后布局失效
          const ord = (p.value.order || []).filter(id => DEFAULT_ORDER.includes(id));
          const hid = (p.value.hidden || []).filter(id => DEFAULT_ORDER.includes(id));
          for (const id of DEFAULT_ORDER) if (!ord.includes(id)) ord.push(id); // 补齐新模块
          setOrder(ord); setHidden(hid);
        }
      } catch { /* 用默认布局 */ }
    })();
  }, []);

  const val = (n?: number) => (n == null ? (loading ? '…' : '—') : n);
  const top = due.slice(0, 6);

  async function exportResourcing() {
    try { await downloadFile('/api/export/resourcing'); toast('已导出补引与状态预警清单（按来源院所排序）', 'ok'); }
    catch (e: any) { toast(e?.message || '导出失败', 'danger'); }
  }

  async function savePrefs(ord: string[], hid: string[]) {
    try { await api('/api/prefs/dashboard', { method: 'PUT', body: JSON.stringify({ value: { order: ord, hidden: hid } }) }); }
    catch { toast('保存布局失败，稍后再试', 'danger'); }
  }
  function applyLayout(ord: string[], hid: string[]) { setOrder(ord); setHidden(hid); savePrefs(ord, hid); }
  function move(id: string, dir: -1 | 1) {
    const i = order.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= order.length) return;
    const next = [...order]; [next[i], next[j]] = [next[j], next[i]];
    applyLayout(next, hidden);
  }
  function toggle(id: string) {
    const hid = hidden.includes(id) ? hidden.filter(x => x !== id) : [...hidden, id];
    applyLayout(order, hid);
  }

  // 渲染模块卡片（按 order 排序、hidden 过滤）；stats 独占一行，其余进卡片栅格
  const section = (id: string) => {
    switch (id) {
      case 'due': return (
        <SectionCard key={id} eyebrow="保藏" title="到期 / 传代提醒" actions={<a className="btn btn-ghost btn-sm" href="#/isolate">查看全部 →</a>}>
          {top.length === 0 ? <EmptyState icon={<CalendarClock size={20} />} title="暂无到期菌株" hint="没有逾期或 30 天内临期的菌株" /> : (
            <div>
              {top.map(r => (
                <div key={r.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '9px 0', borderBottom: '1px solid var(--border)' }}>
                  <div>
                    <div className="mono" style={{ fontWeight: 600 }}>{r.isolate_no}</div>
                    <div className="muted num" style={{ fontSize: 'var(--fs-sm)', marginTop: 2 }}>到期 {r.due_date || '—'}</div>
                  </div>
                  <span className={`pill ${r.overdue ? 'danger' : 'warn'}`}>{r.overdue ? `逾期 ${Math.abs(r.days_left ?? 0)} 天` : `${r.days_left ?? 0} 天后`}</span>
                </div>
              ))}
            </div>
          )}
        </SectionCard>
      );
      case 'risk': {
        const c = risk?.counts;
        const poorN = c?.poor_health || 0;
        const resN = c?.needs_resourcing || 0;
        const riskyCount = poorN + resN + (c?.no_tube || 0) + (c?.single_tube || 0) + (c?.single_device || 0);
        const examples = [
          ...(risk?.needs_resourcing || []).slice(0, 2).map(x => ({ id: x.id, isolate_no: x.isolate_no, sub: x.source_org || '未填来源院所', tag: `待补引·${x.status}`, tone: 'danger' })),
          ...(risk?.poor_health || []).slice(0, 2).map(x => ({ id: x.id, isolate_no: x.isolate_no, sub: x.reasons[0] || '状态不良', tag: '状态差', tone: 'warn' })),
          ...(risk?.no_tube || []).slice(0, 2).map(x => ({ id: x.id, isolate_no: x.isolate_no, sub: '在保但无在存冻存管', tag: '无在存管', tone: 'danger' })),
          ...(risk?.single_tube || []).slice(0, 2).map(x => ({ id: x.id, isolate_no: x.isolate_no, sub: x.devices[0] || '未分设备', tag: '仅 1 支管', tone: 'warn' })),
        ].slice(0, 5);
        const topOrgs = (risk?.by_source_org || []).slice(0, 3);
        return (
          <SectionCard key={id} eyebrow="质控" title="保藏风险与菌株状态" actions={
            <div style={{ display: 'flex', gap: 6 }}>
              {(poorN > 0 || resN > 0) && (
                <button className="btn btn-ghost btn-sm" onClick={exportResourcing} title="按来源院所导出失活/丢失待补引与状态不良清单（Excel）">
                  <Download size={14} /> 补引清单
                </button>
              )}
              <a className="btn btn-ghost btn-sm" href="#/isolate?tab=todos">查看详情 →</a>
            </div>
          }>
            {!risk || (risk.active_total === 0 && resN === 0) ? (
              <EmptyState icon={<ShieldAlert size={20} />} title="暂无菌株数据" hint="录入菌株后自动评估健康预警、待补引与双设备冗余" />
            ) : (
              <div style={{ display: 'grid', gap: 'var(--sp-3)' }}>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <span className={`pill ${resN > 0 ? 'danger' : 'ok'}`}>待补引 {resN}</span>
                  <span className={`pill ${poorN > 0 ? 'warn' : 'ok'}`}>状态差 {poorN}</span>
                  <span className={`pill ${c!.no_tube > 0 ? 'danger' : 'ok'}`}>无管 {c!.no_tube}</span>
                  <span className={`pill ${c!.single_tube > 0 ? 'warn' : 'ok'}`}>单管 {c!.single_tube}</span>
                  <span className={`pill ${c!.single_device > 0 ? 'warn' : 'ok'}`}>单设备 {c!.single_device}</span>
                  <span className="pill ok">跨设备安全 {c!.multi_device_safe}</span>
                </div>
                {topOrgs.length > 0 && (
                  <div className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.6 }}>
                    按原保存单位统计：{topOrgs.map(o => `${o.source_org}（待补引 ${o.needs_resourcing} / 状态差 ${o.poor_health}）`).join('；')}
                  </div>
                )}
                {riskyCount === 0 ? (
                  <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>所有在保菌株（{risk.active_total} 株）状态良好且均已跨设备多管保藏。</div>
                ) : (
                  <div>
                    {examples.map(r => (
                      <div key={r.id + r.tag} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '8px 0', borderBottom: '1px solid var(--border)' }}>
                        <div style={{ minWidth: 0 }}>
                          <div className="mono" style={{ fontWeight: 600 }}>{r.isolate_no}</div>
                          <div className="muted" style={{ fontSize: 'var(--fs-xs)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.sub}</div>
                        </div>
                        <span className={`pill ${r.tone}`} style={{ flex: '0 0 auto' }}>{r.tag}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </SectionCard>
        );
      }
      case 'quick': return (
        <SectionCard key={id} eyebrow="导航" title="快捷入口">
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {QUICK.filter(q => !q.adminOnly || user?.role === 'admin').map(q => (
              <a key={q.href} className="btn btn-ghost" href={q.href}>{q.label}</a>
            ))}
          </div>
        </SectionCard>
      );
      case 'msgs': return (
        <SectionCard key={id} eyebrow="通知" title={<>最新消息 {unread > 0 && <span className="pill danger">{unread} 未读</span>}</>} actions={<a className="btn btn-ghost btn-sm" href="#/messages">进入消息中心 →</a>}>
          {msgs.length === 0 ? <EmptyState icon={<Inbox size={20} />} title="暂无消息" hint="系统提醒与通知会出现在这里" /> : (
            <div>
              {msgs.map(m => (
                <a key={m.id} href="#/messages" style={{ display: 'block', padding: '9px 0', borderBottom: '1px solid var(--border)', color: 'inherit', textDecoration: 'none' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                    <span style={{ fontWeight: m.read_flag ? 400 : 600 }}>{m.title}</span>
                    <span className="muted num" style={{ fontSize: 'var(--fs-sm)', flex: '0 0 auto' }}>{fmtTime(m.created_at)}</span>
                  </div>
                </a>
              ))}
            </div>
          )}
        </SectionCard>
      );
      case 'recent': return (
        <SectionCard key={id} eyebrow="作业" title="最近操作记录" actions={<a className="btn btn-ghost btn-sm" href="#/oplog">全部记录 →</a>}>
          {recent.length === 0 ? <EmptyState icon={<ClipboardList size={20} />} title="暂无操作记录" hint="批量录入提交后，最近几条会显示在这里" /> : (
            <div>
              {recent.map(r => (
                <div key={r.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '9px 0', borderBottom: '1px solid var(--border)' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 600 }}>{dictLabel(opTypes, r.op_type)}</span>
                    <span className="muted num" style={{ fontSize: 'var(--fs-sm)' }}>{r.op_date}</span>
                    {r.operator && <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{r.operator}</span>}
                  </div>
                  <span className="num">{r.count} 株</span>
                </div>
              ))}
            </div>
          )}
        </SectionCard>
      );
      default: return null;
    }
  };

  const visible = order.filter(id => !hidden.includes(id));
  const gridIds = visible.filter(id => id !== 'stats');

  return (
    <div className="fade-up">
      <PageHeader
        eyebrow="概览" title="工作台"
        actions={<button className="btn btn-ghost btn-sm" onClick={() => setCustOpen(true)}><SlidersHorizontal size={15} /> 自定义</button>}
      />

      {visible.includes('stats') && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))', gap: 'var(--sp-4)' }}>
          <StatCard label="FTA 样品" value={val(sum?.samples_total)} hint="全部样品" />
          <StatCard label="菌株" value={val(sum?.isolates_total)} hint="在册菌株" />
          <StatCard label="逾期传代" value={val(sum?.due_overdue)} hint="已超保存周期" tone="danger" />
          <StatCard label="临期" value={val(sum?.due_soon)} hint="30 天内到期" tone="warn" />
        </div>
      )}

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(320px, 1fr))', gap: 'var(--sp-4)', marginTop: visible.includes('stats') ? 'var(--sp-5)' : 0 }}>
        {gridIds.map(section)}
      </div>

      {/* 自定义弹层：开关 + 排序，按用户各自保存（user_pref 表，仅影响本人） */}
      <Modal open={custOpen} onClose={() => setCustOpen(false)} title="自定义工作台"
        footer={<>
          <button className="btn btn-ghost" onClick={() => { applyLayout(DEFAULT_ORDER, []); toast('已恢复默认布局', 'ok'); }}>恢复默认</button>
          <button className="btn btn-primary" onClick={() => { setCustOpen(false); toast('布局已保存', 'ok'); }}>完成</button>
        </>}>
        <div style={{ display: 'grid', gap: 'var(--sp-3)' }}>
          {order.map((id, i) => {
            const meta = MODULES.find(m => m.id === id);
            if (!meta) return null;
            const on = !hidden.includes(id);
            return (
              <div key={id} style={{ display: 'flex', alignItems: 'center', gap: 10, padding: '9px 0', borderBottom: '1px solid var(--border)' }}>
                <span className="muted" style={{ display: 'inline-flex', gap: 4 }}>
                  <button type="button" className="btn btn-ghost btn-sm" aria-label={`上移 ${meta.label}`} title="上移"
                    disabled={i === 0} onClick={() => move(id, -1)} style={{ padding: '2px 6px' }}><ArrowUp size={14} /></button>
                  <button type="button" className="btn btn-ghost btn-sm" aria-label={`下移 ${meta.label}`} title="下移"
                    disabled={i === order.length - 1} onClick={() => move(id, 1)} style={{ padding: '2px 6px' }}><ArrowDown size={14} /></button>
                </span>
                <label style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
                  <input type="checkbox" checked={on} onChange={() => toggle(id)} />
                  <span>
                    <span style={{ fontWeight: 600 }}>{meta.label}</span>
                    <span className="muted" style={{ fontSize: 'var(--fs-xs)', display: 'block' }}>{meta.desc}</span>
                  </span>
                </label>
              </div>
            );
          })}
          <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>
            这里决定你看到哪些板块、按什么顺序排。改动立即保存，只影响你自己，不影响其他人。
          </div>
        </div>
      </Modal>
    </div>
  );
}
