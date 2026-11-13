import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { ClipboardList, Package, Pencil, Plus, Trash2, Wrench } from 'lucide-react';
import { api, qs } from '../../api';
import { EmptyState, Modal, SectionCard, SkeletonLines, StatCard, toast } from '../../components/ui';

// 图表懒加载为独立 chunk：echarts 绝不能进 FtaHub 主块（主包瘦身硬约束），未就绪时骨架占位
const InventoryChart = lazy(() => import('./InventoryChart'));

// F8 库存采购统计：库存 = 采购 − 发放 − 损耗。
// 采购/损耗在本页登记（流水表）；发放 = 发卡批次 quantity 之和（存量历史散卡未挂批次，不计入，避免双算）。
// 库存可能为负 = 历史发放多于已记录采购（早期采购未登记），如实显示，补录采购后即平衡。
// 数据来自 /api/fta/purchases(/:id)、/api/fta/losses(/:id)、/api/fta/inventory-stats、/api/dict?group=card_type。

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

// 损耗原因常用建议（datalist：既能点选也能自由输入）
const LOSS_REASONS = ['破损', '过期', '写废', '丢失', '其他'];

// ---- 分表排序（纯前端，每表 ≤ 十几行）：null = 服务端默认序 ----
type SortState = { key: string; dir: 1 | -1 } | null;
// 数字列按数值、文本列按显示名（zh 拼音）；桶行（未知年份/未记类型）没有真实键，无论升降恒垫底
function sortStatRows(rows: any[], sort: SortState, textOf: (r: any) => string, bucket: (r: any) => boolean): any[] {
  if (!sort) return rows;
  return [...rows].sort((a, b) => {
    const ba = bucket(a), bb = bucket(b);
    if (ba !== bb) return ba ? 1 : -1;
    const va = a[sort.key], vb = b[sort.key];
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * sort.dir;
    return textOf(a).localeCompare(textOf(b), 'zh-Hans-CN') * sort.dir;
  });
}
// 点同列在升/降间翻转（降序 ▼）；点新列先升序（▲）
const flipSort = (cur: SortState, key: string): { key: string; dir: 1 | -1 } =>
  cur && cur.key === key ? { key, dir: cur.dir === 1 ? -1 : 1 } : { key, dir: 1 };

// 可排序列头：hover 高亮 + 「点击排序」提示，激活列带 ▲/▼ 指示
function SortTh({ label, num, col, sort, onSort }: { label: string; num?: boolean; col: string; sort: { key: string; dir: 1 | -1 } | null; onSort: (col: string) => void }) {
  const active = sort?.key === col;
  return (
    <th className={`th-sort${num ? ' num' : ''}`} title="点击排序"
      aria-sort={active ? (sort!.dir === 1 ? 'ascending' : 'descending') : 'none'}
      onClick={() => onSort(col)}>
      {label}
      {active && <span aria-hidden style={{ color: 'var(--accent)', marginLeft: 2 }}>{sort!.dir === 1 ? '▲' : '▼'}</span>}
    </th>
  );
}

type Stats = { byType: any[]; byYear: any[]; totals: { purchased: number; issued: number; lost: number; stock: number } };

export default function Inventory() {
  const [stats, setStats] = useState<Stats | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);
  const [statsError, setStatsError] = useState('');
  const [typeFilter, setTypeFilter] = useState(''); // '' = 全部类型
  const [role, setRole] = useState('');
  const canWrite = role === 'admin' || role === 'editor';
  // 两张分表（按卡类型/按年份）的排序状态：null = 服务端默认序（年份升序未知垫底 / 字典序未记类型垫底）
  const [typeSort, setTypeSort] = useState<SortState>(null);
  const [yearSort, setYearSort] = useState<SortState>(null);

  // 卡类型字典（下拉选项：title_zh）
  const [types, setTypes] = useState<any[]>([]);

  // 采购批次列表
  const [pRows, setPRows] = useState<any[]>([]);
  const [pTotal, setPTotal] = useState(0);
  const [pLoading, setPLoading] = useState(true);
  // 损耗列表
  const [lRows, setLRows] = useState<any[]>([]);
  const [lTotal, setLTotal] = useState(0);
  const [lLoading, setLLoading] = useState(true);

  // 新建弹层（purchase / loss 共用结构）
  const [addOpen, setAddOpen] = useState<'' | 'purchase' | 'loss'>('');
  const [addForm, setAddForm] = useState<any>({});
  const [addBusy, setAddBusy] = useState(false);
  // 行内编辑：正在编辑的行 id + 表单值
  const [editId, setEditId] = useState<string | null>(null);
  const [editForm, setEditForm] = useState<any>({});
  const [editBusy, setEditBusy] = useState(false);

  useEffect(() => { api('/api/auth/me').then((r: any) => setRole(r.user?.role || '')).catch(() => {}); }, []);
  useEffect(() => { api('/api/dict?group=card_type').then((r: any) => setTypes(r.items || [])).catch(() => {}); }, []);

  async function loadStats() {
    setStatsLoading(true); setStatsError('');
    try { setStats(await api('/api/fta/inventory-stats')); }
    catch (e: any) { setStatsError(e.message || '读取库存统计失败'); }
    finally { setStatsLoading(false); }
  }
  async function loadPurchases() {
    setPLoading(true);
    try { const r = await api('/api/fta/purchases' + qs({ limit: 500 })); setPRows(r.rows); setPTotal(r.total); }
    catch (e: any) { toast(e.message || '读取采购记录失败', 'danger'); }
    finally { setPLoading(false); }
  }
  async function loadLosses() {
    setLLoading(true);
    try { const r = await api('/api/fta/losses' + qs({ limit: 500 })); setLRows(r.rows); setLTotal(r.total); }
    catch (e: any) { toast(e.message || '读取损耗记录失败', 'danger'); }
    finally { setLLoading(false); }
  }
  useEffect(() => { loadStats(); loadPurchases(); loadLosses(); }, []);

  const refreshAll = () => { loadStats(); loadPurchases(); loadLosses(); };

  const typeTitle = (code: string | null) => {
    if (code == null) return '未记类型';
    const t = types.find(x => x.code === code);
    return t?.title_zh || code;
  };
  const typeOptions = [...types.map(t => ({ code: t.code, title: t.title_zh || t.code })), { code: '', title: '未记类型（不知道规格选这个）' }];

  // 排序后的分表行：未排序时保持服务端序（年份升序/未知垫底；卡类型字典序/未记类型垫底）
  const typeRows = useMemo(
    () => sortStatRows(stats?.byType ?? [], typeSort, (r: any) => r.title_zh || String(r.card_type ?? ''), (r: any) => r.card_type == null),
    [stats, typeSort]);
  const yearRows = useMemo(
    () => sortStatRows(stats?.byYear ?? [], yearSort, (r: any) => r.year, (r: any) => r.year === '未知年份'),
    [stats, yearSort]);
  const sortType = (col: string) => setTypeSort(flipSort(typeSort, col));
  const sortYear = (col: string) => setYearSort(flipSort(yearSort, col));

  // 概览数字：全部 → totals；单类型 → byType 对应行（无记录行给全 0）
  const filteredCell = (): { purchased: number; issued: number; lost: number; stock: number } => {
    if (!stats) return { purchased: 0, issued: 0, lost: 0, stock: 0 };
    if (!typeFilter) return stats.totals;
    return stats.byType.find(t => t.card_type === typeFilter) || { purchased: 0, issued: 0, lost: 0, stock: 0 };
  };
  const cell = filteredCell();
  const stockNegative = cell.stock < 0;

  function openAdd(kind: 'purchase' | 'loss') {
    setAddForm(kind === 'purchase'
      ? { card_type: '', quantity: '', purchase_date: today(), supplier: '', note: '' }
      : { card_type: '', quantity: '', loss_date: today(), reason: '', note: '' });
    setAddOpen(kind);
  }

  async function submitAdd() {
    if (!addOpen) return;
    const f = { ...addForm, quantity: Number(addForm.quantity) };
    setAddBusy(true);
    try {
      const url = addOpen === 'purchase' ? '/api/fta/purchases' : '/api/fta/losses';
      await api(url, { method: 'POST', body: JSON.stringify(f) });
      toast(addOpen === 'purchase' ? '已登记一笔采购' : '已登记一笔损耗', 'ok');
      setAddOpen(''); setAddForm({});
      refreshAll();
    } catch (e: any) { toast(e.message || '保存失败', 'danger'); }
    finally { setAddBusy(false); }
  }

  function startEdit(kind: 'p' | 'l', row: any) {
    setEditId(kind + row.id);
    setEditForm(kind === 'p'
      ? { card_type: row.card_type || '', quantity: row.quantity, purchase_date: row.purchase_date || '', supplier: row.supplier || '', note: row.note || '' }
      : { card_type: row.card_type || '', quantity: row.quantity, loss_date: row.loss_date || '', reason: row.reason || '', note: row.note || '' });
  }

  async function saveEdit(kind: 'p' | 'l', id: string) {
    const url = kind === 'p' ? `/api/fta/purchases/${id}` : `/api/fta/losses/${id}`;
    const body = kind === 'p'
      ? { card_type: editForm.card_type || null, quantity: Number(editForm.quantity), purchase_date: editForm.purchase_date || null, supplier: editForm.supplier, note: editForm.note }
      : { card_type: editForm.card_type || null, quantity: Number(editForm.quantity), loss_date: editForm.loss_date || null, reason: editForm.reason, note: editForm.note };
    setEditBusy(true);
    try {
      await api(url, { method: 'PUT', body: JSON.stringify(body) });
      toast('已保存修改', 'ok');
      setEditId(null); setEditForm({});
      refreshAll();
    } catch (e: any) { toast(e.message || '保存失败', 'danger'); }
    finally { setEditBusy(false); }
  }

  async function removeRow(kind: 'p' | 'l', row: any) {
    const url = kind === 'p' ? `/api/fta/purchases/${row.id}` : `/api/fta/losses/${row.id}`;
    try {
      await api(url, { method: 'DELETE' });
      toast(kind === 'p' ? '已删除该采购记录（审计留痕）' : '已删除该损耗记录（审计留痕）', 'ok');
      refreshAll();
    } catch (e: any) { toast(e.message || '删除失败', 'danger'); }
  }

  const numCell = (v: number) => <span className="num" style={v < 0 ? { color: 'var(--danger)', fontWeight: 600 } : undefined}>{v}</span>;

  return (
    <div>
      <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.6, marginBottom: 'var(--sp-4)' }}>
        库存公式：<b>库存 = 采购 − 发放 − 损耗</b>。发放按发卡批次记录统计（每批次的发放数量）；存量历史散卡未挂批次，不计入发放。
        库存出现负数 = 历史发放多于已记录采购，说明早期采购未登记，补录采购后即平衡。
      </div>

      {/* 顶部总览：四个大数字 + 卡类型筛选 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(160px, 1fr))', gap: 'var(--sp-3)', marginBottom: 'var(--sp-4)', alignItems: 'start' }}>
        {statsLoading ? (
          <div className="card card-pad" style={{ gridColumn: '1 / -1' }}><SkeletonLines rows={3} /></div>
        ) : statsError ? (
          <div className="card card-pad" style={{ gridColumn: '1 / -1' }}>
            <EmptyState title="库存统计读取失败" hint={statsError}
              icon={<Package size={20} />} />
            <div style={{ textAlign: 'center' }}><button className="btn btn-ghost btn-sm" onClick={loadStats}>重试</button></div>
          </div>
        ) : (
          <>
            <div className="field" style={{ margin: 0 }}>
              <span className="label">看哪种卡</span>
              <select className="input" value={typeFilter} onChange={e => setTypeFilter(e.target.value)}>
                <option value="">全部类型</option>
                {types.map(t => <option key={t.code} value={t.code}>{t.title_zh || t.code}</option>)}
              </select>
              <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>总览数字按所选卡类型切换；下方两张分表明细不受影响。</span>
            </div>
            <StatCard label="总采购" value={cell.purchased} hint="登记的入库卡数之和" />
            <StatCard label="总发放" value={cell.issued} hint="发卡批次数量之和" />
            <StatCard label="总损耗" value={cell.lost} hint="破损/过期/写废之和" />
            <StatCard label="当前库存" value={cell.stock} tone={stockNegative ? 'danger' : 'accent'}
              hint={stockNegative ? '负数=历史发放多于已记录采购，说明早期采购未登记，补录采购后即平衡' : '采购 − 发放 − 损耗'} />
          </>
        )}
      </div>

      {/* 按卡类型 */}
      <SectionCard eyebrow="统计" title="按卡类型">
        {statsLoading ? <SkeletonLines rows={4} /> : (
          stats && typeRows.length > 0 ? (
            <>
              <div className="muted" style={{ fontSize: 'var(--fs-xs)', padding: '0 0 var(--sp-3)' }}>点列头可按该列排序（多维表格用法）。</div>
              <div style={{ overflow: 'auto' }}>
                <table className="table">
                  <thead><tr>
                    <SortTh label="卡类型" col="title_zh" sort={typeSort} onSort={sortType} />
                    <SortTh label="采购" num col="purchased" sort={typeSort} onSort={sortType} />
                    <SortTh label="发放" num col="issued" sort={typeSort} onSort={sortType} />
                    <SortTh label="损耗" num col="lost" sort={typeSort} onSort={sortType} />
                    <SortTh label="剩余库存" num col="stock" sort={typeSort} onSort={sortType} />
                  </tr></thead>
                  <tbody>
                    {typeRows.map(t => (
                      <tr key={t.card_type ?? '__unset'}>
                        <td>{t.title_zh}{t.card_type == null && <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>（card_type 空的历史记录）</span>}</td>
                        <td className="num">{t.purchased}</td>
                        <td className="num">{t.issued}</td>
                        <td className="num">{t.lost}</td>
                        <td className="num">{t.stock < 0 ? <span style={{ color: 'var(--danger)', fontWeight: 600 }}>{t.stock}</span> : t.stock}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <EmptyState icon={<Package size={20} />} title="还没有任何采购/发放记录"
              hint="先在下方「采购批次」补录历史采购、在「发卡批次」确认历史发放，这里就会出现按卡类型的库存表。" />
          )
        )}
      </SectionCard>

      {/* 按年份：年份图（独立懒加载 chunk，传服务端原始序保持时间轴升序）+ 可排序分表 */}
      <SectionCard eyebrow="统计" title="按年份">
        {statsLoading ? <SkeletonLines rows={4} /> : (
          stats && yearRows.length > 0 ? (
            <>
              <div className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.6, padding: '0 0 var(--sp-3)' }}>
                图为全部卡类型合计；上方『看哪种卡』筛选只切换总览数字。
              </div>
              <Suspense fallback={<SkeletonLines rows={5} />}>
                <InventoryChart byYear={stats.byYear} />
              </Suspense>
              <div className="muted" style={{ fontSize: 'var(--fs-xs)', padding: 'var(--sp-3) 0 var(--sp-2)' }}>点列头可按该列排序（多维表格用法）。</div>
              <div style={{ overflow: 'auto' }}>
                <table className="table">
                  <thead><tr>
                    <SortTh label="年份" col="year" sort={yearSort} onSort={sortYear} />
                    <SortTh label="采购" num col="purchased" sort={yearSort} onSort={sortYear} />
                    <SortTh label="发放" num col="issued" sort={yearSort} onSort={sortYear} />
                    <SortTh label="损耗" num col="lost" sort={yearSort} onSort={sortYear} />
                    <SortTh label="剩余库存" num col="stock" sort={yearSort} onSort={sortYear} />
                  </tr></thead>
                  <tbody>
                    {yearRows.map(y => (
                      <tr key={y.year}>
                        <td>{y.year === '未知年份' ? <span className="muted">未知年份（日期没填的记录）</span> : <span className="num">{y.year}</span>}</td>
                        <td className="num">{y.purchased}</td>
                        <td className="num">{y.issued}</td>
                        <td className="num">{y.lost}</td>
                        <td className="num">{y.stock < 0 ? <span style={{ color: 'var(--danger)', fontWeight: 600 }}>{y.stock}</span> : y.stock}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
            <EmptyState icon={<ClipboardList size={20} />} title="还没有可按年份统计的记录"
              hint="采购/损耗登记时填了日期、发卡批次带发放年份后，这里会按年汇总。" />
          )
        )}
      </SectionCard>

      {/* 采购批次管理 */}
      <SectionCard eyebrow="台账" title="采购批次"
        actions={canWrite && <button className="btn btn-primary btn-sm" onClick={() => openAdd('purchase')}><Plus size={15} style={{ verticalAlign: -3 }} /> 新建采购</button>}>
        <div className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.6, padding: '0 0 var(--sp-3)' }}>
          采购批次 = 一笔入库记录（一次买的卡）。<b>采购数量</b>是库存公式「采购」的直接来源；
          历史采购没登记的话库存会是负数——先在这里补录历史采购，库存数字才能对上。
        </div>
        {pLoading ? <SkeletonLines rows={5} /> : (
          pRows.length === 0 ? (
            <EmptyState icon={<Package size={20} />} title="还没有采购记录"
              hint={canWrite ? '先补录历史采购，库存数字才能对上。点右上「新建采购」开始；不知道规格可选「未记类型」。' : '采购记录由管理员/编辑登记，登记后这里可查看。'} />
          ) : (
            <div style={{ overflow: 'auto' }}>
              <table className="table">
                <thead><tr>
                  <th>卡类型</th><th className="num">数量</th><th>采购日期</th><th>供应商</th><th>备注</th>
                  {canWrite && <th className="ta-r">操作</th>}
                </tr></thead>
                <tbody>
                  {pRows.map(r => editId === 'p' + r.id ? (
                    <tr key={r.id}>
                      <td>
                        <select className="input" style={{ minWidth: 130 }} title="这批卡是什么规格；不知道选「未记类型」" value={editForm.card_type} onChange={e => setEditForm((s: any) => ({ ...s, card_type: e.target.value }))}>
                          {typeOptions.map(o => <option key={o.code} value={o.code}>{o.title}</option>)}
                        </select>
                      </td>
                      <td><input className="input num" type="number" min={1} style={{ width: 80 }} title="这批实际入库的张数，至少 1" value={editForm.quantity} onChange={e => setEditForm((s: any) => ({ ...s, quantity: e.target.value }))} /></td>
                      <td><input className="input" type="date" title="入库/到货那天，可事后补录；留空按未知年份统计" value={editForm.purchase_date} onChange={e => setEditForm((s: any) => ({ ...s, purchase_date: e.target.value }))} /></td>
                      <td><input className="input" style={{ minWidth: 110 }} title="从哪家买的，用于检索；可空" value={editForm.supplier} onChange={e => setEditForm((s: any) => ({ ...s, supplier: e.target.value }))} /></td>
                      <td><input className="input" style={{ minWidth: 130 }} title="批次说明，可空" value={editForm.note} onChange={e => setEditForm((s: any) => ({ ...s, note: e.target.value }))} /></td>
                      <td className="ta-r" style={{ whiteSpace: 'nowrap' }}>
                        <button className="btn btn-primary btn-sm" disabled={editBusy} onClick={() => saveEdit('p', r.id)}>{editBusy ? '保存中…' : '保存'}</button>{' '}
                        <button className="btn btn-ghost btn-sm" disabled={editBusy} onClick={() => { setEditId(null); setEditForm({}); }}>取消</button>
                      </td>
                    </tr>
                  ) : (
                    <tr key={r.id}>
                      <td>{typeTitle(r.card_type)}</td>
                      <td className="num">{r.quantity}</td>
                      <td className="num">{r.purchase_date || <span className="muted">—</span>}</td>
                      <td>{r.supplier || <span className="muted">—</span>}</td>
                      <td style={{ maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.note || ''}>{r.note || <span className="muted">—</span>}</td>
                      {canWrite && (
                        <td className="ta-r" style={{ whiteSpace: 'nowrap' }}>
                          <button className="btn btn-ghost btn-sm" title="修改这条采购记录" onClick={() => startEdit('p', r)}><Pencil size={14} />编辑</button>{' '}
                          <button className="btn btn-ghost btn-sm" title="内部采购记录可纠错删除；删除有审计留痕，库存随之重算" onClick={() => removeRow('p', r)}><Trash2 size={14} />删除</button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="muted num" style={{ fontSize: 'var(--fs-xs)', padding: 'var(--sp-2) var(--sp-4)' }}>共 {pTotal} 笔采购（新日期在前）</div>
            </div>
          )
        )}
      </SectionCard>

      {/* 损耗登记 */}
      <SectionCard eyebrow="台账" title="损耗登记"
        actions={canWrite && <button className="btn btn-primary btn-sm" onClick={() => openAdd('loss')}><Wrench size={15} style={{ verticalAlign: -3 }} /> 登记损耗</button>}>
        <div className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.6, padding: '0 0 var(--sp-3)' }}>
          破损、过期、写废的卡记这里，一笔一条；正常发出去的卡不记损耗（走「发卡批次」）。损耗直接从库存里扣。
        </div>
        {lLoading ? <SkeletonLines rows={4} /> : (
          lRows.length === 0 ? (
            <EmptyState icon={<Wrench size={20} />} title="还没有损耗记录"
              hint={canWrite ? '没有损耗就不用登记，库存不受影响；发生破损/过期/写废时点右上「登记损耗」记一笔。' : '损耗记录由管理员/编辑登记，登记后这里可查看。'} />
          ) : (
            <div style={{ overflow: 'auto' }}>
              <table className="table">
                <thead><tr>
                  <th>卡类型</th><th className="num">数量</th><th>损耗日期</th><th>原因</th><th>备注</th>
                  {canWrite && <th className="ta-r">操作</th>}
                </tr></thead>
                <tbody>
                  {lRows.map(r => editId === 'l' + r.id ? (
                    <tr key={r.id}>
                      <td>
                        <select className="input" style={{ minWidth: 130 }} title="这批损耗卡是什么规格；不知道选「未记类型」" value={editForm.card_type} onChange={e => setEditForm((s: any) => ({ ...s, card_type: e.target.value }))}>
                          {typeOptions.map(o => <option key={o.code} value={o.code}>{o.title}</option>)}
                        </select>
                      </td>
                      <td><input className="input num" type="number" min={1} style={{ width: 80 }} title="损耗的张数，至少 1" value={editForm.quantity} onChange={e => setEditForm((s: any) => ({ ...s, quantity: e.target.value }))} /></td>
                      <td><input className="input" type="date" title="发现损耗那天，可事后补录；留空按未知年份统计" value={editForm.loss_date} onChange={e => setEditForm((s: any) => ({ ...s, loss_date: e.target.value }))} /></td>
                      <td>
                        <input className="input" style={{ minWidth: 120 }} list="loss-reasons" title="破损/过期/写废等，可选建议或直接输入" value={editForm.reason} onChange={e => setEditForm((s: any) => ({ ...s, reason: e.target.value }))} />
                        <datalist id="loss-reasons">{LOSS_REASONS.map(x => <option key={x} value={x} />)}</datalist>
                      </td>
                      <td><input className="input" style={{ minWidth: 130 }} title="补充说明，可空" value={editForm.note} onChange={e => setEditForm((s: any) => ({ ...s, note: e.target.value }))} /></td>
                      <td className="ta-r" style={{ whiteSpace: 'nowrap' }}>
                        <button className="btn btn-primary btn-sm" disabled={editBusy} onClick={() => saveEdit('l', r.id)}>{editBusy ? '保存中…' : '保存'}</button>{' '}
                        <button className="btn btn-ghost btn-sm" disabled={editBusy} onClick={() => { setEditId(null); setEditForm({}); }}>取消</button>
                      </td>
                    </tr>
                  ) : (
                    <tr key={r.id}>
                      <td>{typeTitle(r.card_type)}</td>
                      <td className="num">{r.quantity}</td>
                      <td className="num">{r.loss_date || <span className="muted">—</span>}</td>
                      <td>{r.reason || <span className="muted">—</span>}</td>
                      <td style={{ maxWidth: 240, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.note || ''}>{r.note || <span className="muted">—</span>}</td>
                      {canWrite && (
                        <td className="ta-r" style={{ whiteSpace: 'nowrap' }}>
                          <button className="btn btn-ghost btn-sm" title="修改这条损耗记录" onClick={() => startEdit('l', r)}><Pencil size={14} />编辑</button>{' '}
                          <button className="btn btn-ghost btn-sm" title="纠错删除；有审计留痕，库存随之重算" onClick={() => removeRow('l', r)}><Trash2 size={14} />删除</button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="muted num" style={{ fontSize: 'var(--fs-xs)', padding: 'var(--sp-2) var(--sp-4)' }}>共 {lTotal} 笔损耗（新日期在前）</div>
            </div>
          )
        )}
      </SectionCard>

      {/* 新建采购弹层：每个字段白话说明 */}
      <Modal open={addOpen === 'purchase'} onClose={() => setAddOpen('')} title="新建采购"
        footer={<><button className="btn btn-ghost" onClick={() => setAddOpen('')}>取消</button>
          <button className="btn btn-primary" onClick={submitAdd} disabled={addBusy || !String(addForm.quantity || '').trim()}>{addBusy ? '保存中…' : '保存'}</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.6 }}>
            一次买卡 = 一笔采购记录。登记后「当前库存」立即重算；历史买的卡也在这里补录。
          </div>
          <div className="field">
            <span className="label">卡类型</span>
            <select className="input" value={addForm.card_type ?? ''} onChange={e => setAddForm((s: any) => ({ ...s, card_type: e.target.value }))}>
              {typeOptions.map(o => <option key={o.code} value={o.code}>{o.title}</option>)}
            </select>
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>这批卡是什么规格（4 样品标准卡 / 2 样品迷你卡）。不知道就选「未记类型」，统计会单独归类，不影响数量。</span>
          </div>
          <div className="field" style={{ maxWidth: 220 }}>
            <span className="label">采购数量</span>
            <input className="input num" type="number" min={1} placeholder="如 500" value={addForm.quantity} onChange={e => setAddForm((s: any) => ({ ...s, quantity: e.target.value }))} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>这批实际入库多少张卡，必填、至少 1。这是库存公式里「采购」的直接来源；留空无法保存。</span>
          </div>
          <div className="field" style={{ maxWidth: 220 }}>
            <span className="label">采购日期</span>
            <input className="input" type="date" value={addForm.purchase_date ?? ''} onChange={e => setAddForm((s: any) => ({ ...s, purchase_date: e.target.value }))} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>到货/入库那天，可事后补录；留空这笔会归到「未知年份」，建议尽量填，按年份统计才准。</span>
          </div>
          <div className="field">
            <span className="label">供应商（可选）</span>
            <input className="input" placeholder="如 Biorad" value={addForm.supplier ?? ''} onChange={e => setAddForm((s: any) => ({ ...s, supplier: e.target.value }))} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>从哪家买的；留空无妨，以后能按关键词搜。</span>
          </div>
          <div className="field">
            <span className="label">备注（可选）</span>
            <input className="input" placeholder="如 发票号 2026-0712" value={addForm.note ?? ''} onChange={e => setAddForm((s: any) => ({ ...s, note: e.target.value }))} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>这批的补充说明；留空无妨。</span>
          </div>
        </div>
      </Modal>

      {/* 登记损耗弹层 */}
      <Modal open={addOpen === 'loss'} onClose={() => setAddOpen('')} title="登记损耗"
        footer={<><button className="btn btn-ghost" onClick={() => setAddOpen('')}>取消</button>
          <button className="btn btn-primary" onClick={submitAdd} disabled={addBusy || !String(addForm.quantity || '').trim()}>{addBusy ? '保存中…' : '保存'}</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.6 }}>
            破损、过期、写废的卡记这里，一笔一条；这些卡从库存里扣掉。正常发出去的卡不算损耗。
          </div>
          <div className="field">
            <span className="label">卡类型</span>
            <select className="input" value={addForm.card_type ?? ''} onChange={e => setAddForm((s: any) => ({ ...s, card_type: e.target.value }))}>
              {typeOptions.map(o => <option key={o.code} value={o.code}>{o.title}</option>)}
            </select>
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>损耗的是哪种卡；不知道就选「未记类型」。</span>
          </div>
          <div className="field" style={{ maxWidth: 220 }}>
            <span className="label">损耗数量</span>
            <input className="input num" type="number" min={1} placeholder="如 12" value={addForm.quantity} onChange={e => setAddForm((s: any) => ({ ...s, quantity: e.target.value }))} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>这次损耗多少张，必填、至少 1；库存会相应减少。</span>
          </div>
          <div className="field" style={{ maxWidth: 220 }}>
            <span className="label">损耗日期</span>
            <input className="input" type="date" value={addForm.loss_date ?? ''} onChange={e => setAddForm((s: any) => ({ ...s, loss_date: e.target.value }))} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>发现损耗那天，可事后补录；留空归到「未知年份」。</span>
          </div>
          <div className="field">
            <span className="label">原因（可选）</span>
            <input className="input" list="loss-reasons-add" placeholder="如 破损" value={addForm.reason ?? ''} onChange={e => setAddForm((s: any) => ({ ...s, reason: e.target.value }))} />
            <datalist id="loss-reasons-add">{LOSS_REASONS.map(x => <option key={x} value={x} />)}</datalist>
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>选个常用原因或直接输入；留空无妨。</span>
          </div>
          <div className="field">
            <span className="label">备注（可选）</span>
            <input className="input" value={addForm.note ?? ''} onChange={e => setAddForm((s: any) => ({ ...s, note: e.target.value }))} />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>补充说明；留空无妨。</span>
          </div>
        </div>
      </Modal>
    </div>
  );
}
