import { Fragment, lazy, Suspense, useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, Download, Filter, FlaskConical, Grid3x3, ScanLine, Send, Upload, X } from 'lucide-react';
import { api, qs, downloadFile } from '../../api';
import { StatusPill, STAGE_TONE, RESULT_TONE, Drawer, Modal, EmptyState, Pagination, toast } from '../../components/ui';
import { ScanDialog, useUsbScan } from '../../components/Scan';
import ImportModal from '../../components/ImportModal';

// 懒加载：echarts 只在地图视图按需加载（与 App 路由懒加载拆分策略一致）
const MapView = lazy(() => import('../analytics/MapView'));

const emptyAdd: any = { sample_no: '', country: '', host: '', variety: '', sampler: '', collect_year: '', genotype: '', result_status: '未结果' };
const VIEWS = [['list', '列表'], ['card', '卡片'], ['map', '地图']] as const;

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const BATCH_STAGES = [['extract', '提取'], ['pcr', 'PCR'], ['seq', '测序']] as const;
const BATCH_STATUSES = ['未开始', '进行中', '完成'];
// 进度档位（7 个）：与后端 /api/fta/samples?progress= 的枚举一致，与列表 StageProgress 的推算标签对应
const PROGRESS_STAGES = ['未开始', '进行中', '失败', '已到 PCR', '已到 测序', '待出结果', '已出结果'];

// 深链预填：#/fta?tab=samples&country=TH&year=2026（收样台账/登记成功页跳转过来）。
// FtaHub 只解析 tab，其余参数由本组件挂载时自取——侵入最小，页签内部切换不写 hash 的行为不变。
function hashPreset(): { country: string; year: string } {
  const i = location.hash.indexOf('?');
  if (i < 0) return { country: '', year: '' };
  const p = new URLSearchParams(location.hash.slice(i + 1));
  return { country: p.get('country') || '', year: p.get('year') || '' };
}

// F3 列表进度：单一「走到哪一步」指示（提取→PCR→测序→结果 四个节点），不是三个独立状态胶囊。
// 推算（历史老样品没补过阶段状态也能正确显示，日期全可空）：
//   结果已出（成功/Failed/存疑/对照）= 已出结果；某阶段进行中/失败 = 停在该步（黄/红）；
//   否则 = 最远已完成阶段的下一步（如提取完成 → 已到 PCR）；全空 = 未开始。
const RESULT_DONE = ['成功', 'Failed', '存疑', '对照'];
function StageProgress({ s }: { s: any }) {
  const names = ['提取', 'PCR', '测序', '结果'];
  const st = [s.extract_status, s.pcr_status, s.seq_status].map(x => String(x || ''));
  const hasResult = RESULT_DONE.includes(String(s.result_status || ''));
  const doingIdx = st.findIndex(x => x === '进行中');
  const failIdx = st.findIndex(x => x === '失败');
  let lastDone = -1; st.forEach((x, i) => { if (x === '完成') lastDone = i; });
  let step: number, tone: string, label: string, allFilled = false;
  if (hasResult) { step = 3; tone = 'ok'; label = '已出结果'; allFilled = true; }
  else if (failIdx >= 0) { step = failIdx; tone = 'danger'; label = `${names[failIdx]}失败`; }
  else if (doingIdx >= 0) { step = doingIdx; tone = 'warn'; label = `${names[doingIdx]}进行中`; }
  else if (lastDone >= 0) { step = Math.min(lastDone + 1, 3); tone = 'ok'; label = step === 3 ? '待出结果' : `已到 ${names[step]}`; }
  else { step = -1; tone = ''; label = '未开始'; }
  const color = tone ? `var(--${tone})` : 'var(--ash-300)';
  return (
    <div title={`流程进度（提取→PCR→测序→结果）：${label}。各阶段日期可留空，事后补录。`}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 8, whiteSpace: 'nowrap' }}>
      <span style={{ display: 'inline-flex', alignItems: 'center' }}>
        {names.map((n, i) => (
          <Fragment key={n}>
            {i > 0 && <span style={{ width: 8, height: 2, background: i <= step ? color : 'var(--border)' }} />}
            <span style={{ width: 8, height: 8, borderRadius: '50%', flexShrink: 0, boxSizing: 'border-box',
              background: (i < step || (allFilled && i === step)) ? color : 'var(--surface)',
              border: `2px solid ${i <= step ? color : 'var(--border)'}` }} />
          </Fragment>
        ))}
      </span>
      <span style={{ fontSize: 'var(--fs-xs)', color: tone ? `var(--${tone})` : 'var(--text-dim)' }}>{label}</span>
    </div>
  );
}

// F3 详情抽屉时间线：收样→提取→PCR→测序→结果。数据来自当前草稿（改了表单未保存时实时预览）。
// 收样 = 卡片回收日期（散样显示「散样 / 未知」）；各阶段有日期显示日期，没有显示「未记录日期」（历史样品日期可空）。
// 历史样品推算：结果已出但该阶段没补过状态 → 显示「完成（历史）」，与列表进度一致；不是库里真写了完成。
function StageTimeline({ d }: { d: any }) {
  const card = d.card || null;
  const geno = String(d.genotype || '').split(/[,，、]/).map((x: string) => x.trim()).filter(Boolean);
  const hasResult = RESULT_DONE.includes(String(d.result_status || ''));
  const stageNode = (label: string, st: string | undefined, date: string | null, op?: string) => {
    const s0 = st || '未开始';
    const derived = hasResult && s0 === '未开始';
    return {
      label, pill: derived ? '完成（历史）' : s0, tone: derived ? 'ok' : (STAGE_TONE[s0] ?? ''),
      line: [date || '未记录日期（可后补）', op ? `操作人 ${op}` : ''].filter(Boolean).join(' · '),
    };
  };
  const nodes = [
    { label: '收样', pill: card?.return_date || (card ? '未记录日期' : '散样 / 未知'), tone: card?.return_date ? 'ok' : '', line: card ? `卡片 ${card.card_no}` : '样品不挂卡片（散样）或来源未知' },
    stageNode('提取', d.extract_status, d.extract_date, d.extract_operator),
    stageNode('PCR', d.pcr_status, d.pcr_date),
    stageNode('测序', d.seq_status, d.seq_date),
    { label: '结果', pill: d.result_status || '未结果', tone: RESULT_TONE[d.result_status || ''] ?? '', line: geno.length ? `基因型：${geno.join('、')}` : '尚无基因型记录' },
  ];
  return (
    <div style={{ position: 'relative', paddingLeft: 26, marginTop: 6 }}>
      <div style={{ position: 'absolute', left: 5, top: 10, bottom: 14, width: 2, background: 'var(--border)', borderRadius: 2 }} />
      {nodes.map(n => (
        <div key={n.label} style={{ position: 'relative', padding: '0 0 var(--sp-3)' }}>
          <span aria-hidden style={{ position: 'absolute', left: -27, top: 5, width: 10, height: 10, borderRadius: '50%', background: n.tone ? `var(--${n.tone})` : 'var(--surface)', border: `2px solid ${n.tone ? `var(--${n.tone})` : 'var(--border)'}`, boxSizing: 'border-box' }} />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <span className="label">{n.label}</span>
            <span className={`pill ${n.tone}`}>{n.pill}</span>
          </div>
          <div className="muted num" style={{ fontSize: 'var(--fs-xs)', marginTop: 2 }}>{n.line}</div>
        </div>
      ))}
    </div>
  );
}

export default function Samples() {
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1); const size = 25;
  const [filters, setFilters] = useState<any>({ q: '', country: '', host: '', collect_year: '', result_status: '', progress: '', year: '', sort: 'sample_no', dir: 'asc' });
  // 进度计数（7 档全量，含 0，便于看到各档还剩多少）与样品年份下拉选项（来自响应）
  const [progressCounts, setProgressCounts] = useState<Record<string, number> | null>(null);
  const [yearOptions, setYearOptions] = useState<string[]>([]);
  const [collectYearOptions, setCollectYearOptions] = useState<string[]>([]);
  const [dict, setDict] = useState<any>({});
  const [sel, setSel] = useState<any>(null);
  const [draft, setDraft] = useState<any>({});
  const [addOpen, setAddOpen] = useState(false);
  const [impOpen, setImpOpen] = useState(false);
  const [add, setAdd] = useState<any>({ ...emptyAdd });
  const [scan, setScan] = useState(false);
  const [view, setView] = useState<'list' | 'card' | 'map'>('list');
  const [cardRows, setCardRows] = useState<any[]>([]);
  const [locOpts, setLocOpts] = useState<any[]>([]);
  const [dnaPath, setDnaPath] = useState('');
  const [isoQuery, setIsoQuery] = useState('');
  const [isoMatches, setIsoMatches] = useState<any[]>([]);
  const [isoBusy, setIsoBusy] = useState(false);
  const [isoLabel, setIsoLabel] = useState('');
  // F3 批量阶段更新：列表勾选 + 批量条（阶段/状态/业务日期/操作人）
  const [checked, setChecked] = useState<any[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [bs, setBs] = useState<any>({ stage: 'extract', status: '完成', date: today(), operator: '' });
  // F5 批量入 DNA 盒：勾选样品 → 选盒（下拉带剩余空孔）→ 可选起始孔 → 确认（系统自动找空孔连续排）
  const [role, setRole] = useState('');
  const [dnaOpen, setDnaOpen] = useState(false);
  const [dnaBoxes, setDnaBoxes] = useState<any[]>([]);
  const [dnaBoxId, setDnaBoxId] = useState('');
  const [dnaGrid, setDnaGrid] = useState<any>(null); // 选中盒的孔位网格（算第一个空孔 / 剩余数）
  const [dnaStart, setDnaStart] = useState('');
  const [dnaBusy, setDnaBusy] = useState(false);
  // F6 批量送测：勾选样品 → 选送测批次 → 确认（已属其他批的样品会改挂到选中批次，原批次留审计）
  const [seqOpen, setSeqOpen] = useState(false);
  const [seqBatches, setSeqBatches] = useState<any[]>([]);
  const [seqBatchId, setSeqBatchId] = useState('');
  const [seqBusy, setSeqBusy] = useState(false);
  // F6 详情抽屉只读展示：样品所属送测批次号（按 id 从批次清单换算）
  const [seqBatchLabel, setSeqBatchLabel] = useState('');

  async function load() {
    const r = await api('/api/fta/samples' + qs({ ...filters, limit: size, offset: (page - 1) * size }));
    setRows(r.rows); setTotal(r.total); setChecked([]);
    // progress/year 为空时 qs 自动不带参；计数与年份选项随每次筛选响应刷新（计数 = 当前其他筛选下各档数量）
    if (r.progress_counts) setProgressCounts(r.progress_counts);
    if (Array.isArray(r.year_options)) setYearOptions(r.year_options);
    if (Array.isArray(r.collect_year_options)) setCollectYearOptions(r.collect_year_options);
  }
  async function loadCards() { const r = await api('/api/fta/samples' + qs({ ...filters, limit: 200, offset: 0 })); setCardRows(r.rows); }
  useEffect(() => { load(); }, [page, filters]);
  // 深链预填：挂载时读一次 hash 里的 country/year（台账、登记成功页跳转过来时预填筛选）
  useEffect(() => {
    const pre = hashPreset();
    if (pre.country || pre.year) setFilters((s: any) => ({ ...s, ...(pre.country ? { country: pre.country } : {}), ...(pre.year ? { year: pre.year } : {}) }));
  }, []);
  // 已在本页时 hash 参数变化（如台账里连点两个「查看样品」）也同步预填
  useEffect(() => {
    const h = () => {
      const pre = hashPreset();
      if (!pre.country && !pre.year) return;
      setPage(1);
      setFilters((s: any) => ({ ...s, ...(pre.country ? { country: pre.country } : {}), ...(pre.year ? { year: pre.year } : {}) }));
    };
    addEventListener('hashchange', h);
    return () => removeEventListener('hashchange', h);
  }, []);
  useEffect(() => { if (view === 'card') loadCards(); }, [view, filters]);
  useEffect(() => { (async () => { const [country, host, result_status] = await Promise.all([api('/api/dict?group=country'), api('/api/dict?group=host'), api('/api/dict?group=result_status')]); setDict({ country: country.items, host: host.items, result_status: result_status.items }); })(); }, []);
  // 操作人默认当前登录用户（display_name，退回 username）；角色用于「入 DNA 盒」按钮可见性（editor/admin，后端 403 兜底）
  useEffect(() => { api('/api/auth/me').then((r: any) => { const n = r.user?.display_name || r.user?.username || ''; setRole(r.user?.role || ''); setBs((s: any) => (s.operator ? s : { ...s, operator: n })); }).catch(() => {}); }, []);
  const upd = (k: string, v: string) => { setPage(1); setFilters((s: any) => ({ ...s, [k]: v })); };
  // 列头排序：点同列切升降序，点新列回升序；sort/dir 走同一 filters（随请求传后端，白名单键）
  const toggleSort = (k: string) => setFilters((s: any) => (s.sort === k ? { ...s, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { ...s, sort: k, dir: 'asc' }));
  const thSort = (k: string, label: string, title?: string) => (
    <th title={title || `按${label}排序，再点一次切换升/降序`} style={{ cursor: 'pointer', userSelect: 'none', whiteSpace: 'nowrap' }} onClick={() => { setPage(1); toggleSort(k); }}>
      {label}{filters.sort === k ? <span style={{ color: 'var(--accent-strong)' }}>{filters.dir === 'asc' ? ' ▲' : ' ▼'}</span> : null}
    </th>
  );
  async function exportXlsx() {
    try { await downloadFile('/api/export/samples' + qs(filters)); toast('已按当前筛选导出样品 Excel', 'ok'); }
    catch (e: any) { toast(e.message || '导出失败', 'danger'); }
  }
  async function exportSsrMatrix() {
    try { await downloadFile('/api/export/ssr-matrix' + qs(filters)); toast('已导出 SSR 基因型矩阵 CSV（GenAlEx / R poppr 兼容）', 'ok'); }
    catch (e: any) { toast(e.message || '导出失败', 'danger'); }
  }
  function applyScan(code: string) { setFilters((s: any) => ({ ...s, q: code })); setPage(1); setScan(false); }
  useUsbScan(applyScan, !scan && view !== 'map');

  // F3 勾选与批量提交（勾选只对当前列表页生效；翻页/改筛选/成功后自动清空）
  const pageIds = rows.map(r => r.id);
  const allChecked = pageIds.length > 0 && pageIds.every(id => checked.includes(id));
  const toggleOne = (id: any) => setChecked(s => (s.includes(id) ? s.filter(x => x !== id) : [...s, id]));
  const toggleAll = () => setChecked(allChecked ? checked.filter(id => !pageIds.includes(id)) : [...new Set([...checked, ...pageIds])]);
  async function submitBatch() {
    if (!checked.length) return;
    setBatchBusy(true);
    try {
      const r = await api('/api/fta/samples/batch-stage', { method: 'POST', body: JSON.stringify({
        ids: checked, stage: bs.stage, status: bs.status, date: bs.date || null,
        operator: bs.stage === 'extract' ? (String(bs.operator || '').trim() || null) : null, // pcr/seq 不记操作人
      }) });
      toast(`已更新 ${r.updated} 个样品`, 'ok');
      setChecked([]);
      load(); if (view === 'card') loadCards();
    } catch (e: any) { toast(e.message || '批量更新失败', 'danger'); }
    finally { setBatchBusy(false); }
  }

  // F5 入 DNA 盒：打开弹层拉盒清单；选中盒后拉网格算「第一个空孔」与剩余数（确认前给足信息）
  const firstFreeWell: string | null = dnaGrid?.cells?.find((c: any) => c && !c.sample && !c.tube)?.well || null;
  async function openDnaModal() {
    setDnaOpen(true); setDnaStart(''); setDnaGrid(null); setDnaBoxId('');
    try {
      const r = await api('/api/fta/dna-boxes');
      const list: any[] = r.rows || [];
      setDnaBoxes(list);
      // 默认选一个装得下的盒（剩余空孔 ≥ 勾选数），否则选第一个
      const fit = list.find(b => b.free >= checked.length) || list[0];
      setDnaBoxId(fit ? fit.node_id : '');
    } catch (e: any) { toast(e.message || '读取 DNA 盒清单失败', 'danger'); }
  }
  useEffect(() => {
    if (!dnaOpen || !dnaBoxId) { setDnaGrid(null); return; }
    let alive = true;
    api(`/api/fta/dna-boxes/${dnaBoxId}`).then((g: any) => { if (alive) setDnaGrid(g); }).catch(() => { if (alive) setDnaGrid(null); });
    return () => { alive = false; };
  }, [dnaOpen, dnaBoxId]);
  async function submitDnaLoad() {
    if (!checked.length || !dnaBoxId) return;
    setDnaBusy(true);
    try {
      const r = await api('/api/fta/samples/batch-dna-load', { method: 'POST', body: JSON.stringify({
        ids: checked, box_node_id: dnaBoxId, start_well: dnaStart.trim() || undefined,
      }) });
      const wells = (r.loaded || []).map((l: any) => l.well).join('、');
      const skipped = (r.skipped_wells || []).length ? `（已占孔 ${r.skipped_wells.join('、')} 自动跳过）` : '';
      toast(`已入盒 ${r.loaded.length} 个样品：${wells}${skipped}`, 'ok');
      setDnaOpen(false); setChecked([]);
      load(); if (view === 'card') loadCards();
    } catch (e: any) { toast(e.message || '入盒失败', 'danger'); }
    finally { setDnaBusy(false); }
  }

  // F6 批量送测：拉批次清单（默认选第一个），确认后勾选样品全部挂到选中批次
  async function openSeqModal() {
    setSeqOpen(true); setSeqBatchId('');
    try {
      const r = await api('/api/fta/seq-batches' + qs({ limit: 500 }));
      const list: any[] = r.rows || [];
      setSeqBatches(list);
      setSeqBatchId(list[0] ? list[0].id : '');
    } catch (e: any) { toast(e.message || '读取送测批次失败', 'danger'); }
  }
  async function submitSeqAdd() {
    if (!checked.length || !seqBatchId) return;
    setSeqBusy(true);
    try {
      const r = await api(`/api/fta/seq-batches/${seqBatchId}/samples`, { method: 'POST', body: JSON.stringify({ ids: checked }) });
      const moved = (r.moved || []).length;
      toast(`已把 ${r.added} 个样品加入批次 ${r.batch_no}${moved ? `（其中 ${moved} 个原属其他批次，已改挂本批）` : ''}`, 'ok');
      setSeqOpen(false); setChecked([]);
      load(); if (view === 'card') loadCards();
    } catch (e: any) { toast(e.message || '送测入批失败', 'danger'); }
    finally { setSeqBusy(false); }
  }

  // 位置树扁平化（设备 / 盒 / 孔位，最多 3 层）——只取 FTA DNA 域，与菌（冻存管）的存放位置分开
  async function flatLocsDeep() {
    const roots = (await api('/api/locations?root=1&domain=fta_dna')).rows; const out: any[] = [];
    for (const r of roots) {
      out.push({ id: r.id, label: r.name });
      const kids = (await api('/api/locations?parent=' + r.id + '&domain=fta_dna')).rows;
      for (const k of kids) {
        out.push({ id: k.id, label: `${r.name} / ${k.name}` });
        const slots = (await api('/api/locations?parent=' + k.id + '&domain=fta_dna')).rows;
        for (const s of slots) out.push({ id: s.id, label: `${r.name} / ${k.name} / ${s.name}` });
      }
    }
    return out;
  }
  async function open(s: any) {
    const full = await api(`/api/fta/samples/${s.id}`);
    setSel(full);
    setDraft({ ...full, genotype: (JSON.parse(full.genotype_json || '[]')).join(', ') });
    setIsoQuery(''); setIsoMatches([]); setIsoLabel('');
    if (full.isolate_id) { try { const r = await api(`/api/isolates/${full.isolate_id}`); setIsoLabel(r.isolate?.isolate_no || ''); } catch { setIsoLabel(''); } }
    setDnaPath(full.dna_location?.path || '');
    // 兜底：老客户端/异常情况没有 dna_location.path 时仍走原 path 接口
    if (!full.dna_location?.path && full.dna_location_node_id) { try { const p = await api(`/api/locations/${full.dna_location_node_id}/path`); setDnaPath(p.path || ''); } catch { setDnaPath(''); } }
    // F6 只读展示：按批次详情换算批次号（批次被删时提示）
    if (full.seq_batch_id) {
      try { const r = await api(`/api/fta/seq-batches/${full.seq_batch_id}`); setSeqBatchLabel(r.batch?.batch_no || ''); }
      catch { setSeqBatchLabel('批次已删除'); }
    } else setSeqBatchLabel('');
    setLocOpts(await flatLocsDeep());
  }
  // 关联菌株搜索（防抖）
  useEffect(() => {
    if (!sel) return;
    const q = isoQuery.trim();
    if (!q) { setIsoMatches([]); setIsoBusy(false); return; }
    setIsoBusy(true);
    const t = setTimeout(async () => {
      try { const r = await api('/api/isolates' + qs({ q, limit: 50 })); setIsoMatches(r.rows); } catch { setIsoMatches([]); }
      finally { setIsoBusy(false); }
    }, 250);
    return () => clearTimeout(t);
  }, [isoQuery, sel]);
  const d = (k: string, v: any) => setDraft((s: any) => ({ ...s, [k]: v }));
  async function save() {
    await api(`/api/fta/samples/${sel.id}`, { method: 'PATCH', body: JSON.stringify({ genotype: draft.genotype, result_status: draft.result_status, extract_status: draft.extract_status, extract_date: draft.extract_date, extract_operator: draft.extract_operator, pcr_status: draft.pcr_status, pcr_date: draft.pcr_date, seq_status: draft.seq_status, seq_date: draft.seq_date, dna_location_node_id: draft.dna_location_node_id || null, isolate_id: draft.isolate_id || null }) });
    setSel(null); load(); if (view === 'card') loadCards();
  }
  async function create() { await api('/api/fta/samples', { method: 'POST', body: JSON.stringify(add) }); setAddOpen(false); setAdd({ ...emptyAdd }); setPage(1); load(); if (view === 'card') loadCards(); }

  const Genes = ({ j }: { j: string }) => { const arr = JSON.parse(j || '[]'); return arr.length ? <span className="mono" style={{ fontSize: 'var(--fs-sm)' }}>{arr.join(', ')}</span> : <span className="muted">—</span>; };

  const GenoChips = ({ j }: { j?: string }) => {
    let arr: any[] = [];
    try { const p = JSON.parse(j || '[]'); if (Array.isArray(p)) arr = p; } catch { arr = []; }
    if (!arr.length) return <span className="pill">未测</span>;
    return <>{arr.map((g: any, i: number) => <span key={i} className="pill">{String(g)}</span>)}</>;
  };

  // SSR 结果导入自动记录的各位点峰位（0=无峰），详情抽屉只读展示
  const AlleleChips = ({ j }: { j?: string | null }) => {
    let arr: any[] = [];
    try { const p = JSON.parse(j || 'null'); if (Array.isArray(p)) arr = p; } catch { arr = []; }
    if (!arr.length) return null;
    return <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>{arr.map((g: any, i: number) => <span key={i} className="pill mono" style={{ fontSize: 'var(--fs-xs)' }}>{g.marker}: {(g.alleles || []).join(',')}</span>)}</div>;
  };

  // F2 采样信息导入时把原表整行（21+ 列）原值无损存进 sampling_json——这里对照中文标签只读展示，
  // 覆盖 AsiaBlight 21 列与 ABN 总表（Sample code 等）两种表头；未收录的键直接用原名。
  const SAMPLING_COL_LABELS: Record<string, string> = {
    'No.': '表内序号', 'Owner': '归属', 'Sample code': '样品编号', 'FTA Card No.': 'FTA 卡编号（表内原值）',
    'Submitter': '提交人', 'email address': '邮箱', 'Sample type': '样品类型',
    'Collection year': '采集年', 'Collection month': '采集月', 'Collection day': '采集日',
    'Collector': '采集人', 'Institution': '所属机构', 'Host': '寄主', 'Cultivar': '品种',
    'Growth stage': '生长阶段', 'Country': '地区', 'Region': '省/州', 'Location': '具体地点',
    'Latitude': '纬度', 'Longitude': '经度', 'Altitude': '海拔', 'Site': '采样场所',
    'Comment': '备注', 'Comment: Disease level at sampling': '备注：采样时病害程度',
    'Fungicide used or none': '杀菌剂使用情况', 'Products used': '用药情况',
  };
  const SamplingArchive = ({ j }: { j?: string | null }) => {
    let sj: Record<string, any> | null = null;
    try { const p = JSON.parse(j || 'null'); if (p && typeof p === 'object' && !Array.isArray(p)) sj = p; } catch { sj = null; }
    if (!sj) return null;
    const entries = Object.entries(sj).filter(([, v]) => v !== null && v !== undefined && String(v).trim() !== '');
    if (!entries.length) return null;
    return (
      <div className="card" style={{ padding: '10px 14px', overflow: 'auto', maxHeight: 260 }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(170px, 1fr))', gap: '8px 16px' }}>
          {entries.map(([k, v]) => (
            <div key={k}>
              <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>{SAMPLING_COL_LABELS[k] || k}</div>
              <div className="mono" style={{ fontSize: 'var(--fs-sm)', wordBreak: 'break-all' }}>{String(v)}</div>
            </div>
          ))}
        </div>
      </div>
    );
  };

  // 抽屉底部折叠块：默认收起，点按钮动画展开整表；展开/收起偏好记入 localStorage（展开过一次=默认全展开，再点收起）。
  const SAMPLING_ARCHIVE_OPEN_KEY = 'plb_fta_sampling_archive_open';
  const SamplingArchiveSection = ({ j }: { j?: string | null }) => {
    const [open, setOpen] = useState(() => { try { return localStorage.getItem(SAMPLING_ARCHIVE_OPEN_KEY) === '1'; } catch { return false; } });
    let has = false;
    try {
      const p = JSON.parse(j || 'null');
      has = !!p && typeof p === 'object' && !Array.isArray(p) &&
        Object.values(p).some(v => v !== null && v !== undefined && String(v).trim() !== '');
    } catch { has = false; }
    if (!has) return null;
    const toggle = () => {
      const next = !open;
      setOpen(next);
      try { localStorage.setItem(SAMPLING_ARCHIVE_OPEN_KEY, next ? '1' : '0'); } catch { /* 隐私模式等存不上就只当次生效 */ }
    };
    return (
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-ghost btn-sm" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
            onClick={toggle} aria-expanded={open}
            title={open ? '收起原始采样表（下次打开默认收起）' : '展开原始采样表（下次打开默认展开）'}>
            {open ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
            {open ? '收起原始采样表' : '查看原始采样表（整行存档）'}
          </button>
          <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>
            导入 Excel 时每个样品把原表整行留档——含没进主字段的列（所属机构/地区/病害程度/用药等）；要改数据请在原表改后重新导入。
          </span>
        </div>
        <div style={{ display: 'grid', gridTemplateRows: open ? '1fr' : '0fr', opacity: open ? 1 : 0, transition: 'grid-template-rows var(--t-base) var(--ease), opacity var(--t-base) var(--ease)' }}>
          <div style={{ overflow: 'hidden', minHeight: 0 }}>
            <div style={{ paddingTop: open ? 'var(--sp-2)' : 0 }}>
              <SamplingArchive j={j} />
            </div>
          </div>
        </div>
      </div>
    );
  };

  return (
    <div>
      {/* 工具栏：行1 = 视图 + 搜索 + 高频动作；行2 = 胶囊筛选带（ghost 筛选器，激活亮起为 accent chip） */}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 'var(--sp-2)' }}>
        <div style={{ display: 'inline-flex', border: '1px solid var(--border)', borderRadius: 'var(--radius-pill)', overflow: 'hidden', background: 'var(--surface)' }}>
          {VIEWS.map(([v, label]) => {
            const on = view === v;
            return <button key={v} onClick={() => setView(v)} title={v === 'map' ? '世界地图（全部样品 GPS 点位）' : v === 'card' ? '卡片画廊（最多显示 200 条）' : '列表表格'}
              style={{ font: 'inherit', fontSize: 'var(--fs-sm)', cursor: 'pointer', padding: '5px 14px', border: 'none', background: on ? 'var(--accent)' : 'transparent', color: on ? 'var(--accent-contrast)' : 'var(--text-dim)' }}>{label}</button>;
          })}
        </div>
        {view !== 'map' && (<>
          <input className="input" style={{ width: 220 }} placeholder="搜索 样品号/品种/采样人" value={filters.q} onChange={e => upd('q', e.target.value)} />
          <button className="btn btn-ghost" title="摄像头 / 扫码枪 / 手动输入" onClick={() => setScan(true)}><ScanLine size={16} />扫码</button>
          <button className="btn btn-ghost btn-sm" title="按当前筛选导出全部匹配样品（Excel）" onClick={exportXlsx}><Download size={16} />导出</button>
          <button className="btn btn-ghost btn-sm" title="按当前筛选导出 SSR 等位基因矩阵（GenAlEx / R poppr 兼容 CSV）" onClick={exportSsrMatrix}><Download size={16} />SSR 矩阵</button>
          <button className="btn btn-ghost btn-sm" title="Excel 批量导入 / 补录样品信息：新样品批量建，旧样品可只填编号+要补的列（如经纬度 GPS），其他列留空不动原值" onClick={() => setImpOpen(true)}><Upload size={16} />批量导入</button>
          <button className="btn btn-primary" style={{ marginLeft: 'auto' }} onClick={() => setAddOpen(true)}>+ 新增样品</button>
        </>)}
      </div>
      {view !== 'map' && (
        <div className="fbar" style={{ marginBottom: 'var(--sp-4)' }}>
          <span className="fbar-label"><Filter size={12} />筛选</span>
          <span className="fbar-sep" />
          <span className="fsel" data-on={filters.country ? '1' : undefined}>
            <select className="fsel-in" style={{ width: 96 }} value={filters.country} onChange={e => upd('country', e.target.value)}>
              <option value="">地区 · 全部</option>
              {(dict.country || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}
            </select>
          </span>
          <span className="fsel" data-on={filters.year ? '1' : undefined} title="样品年份：挂卡样品=所属卡片的采样年份；无卡散样=自身采集年份">
            <select className="fsel-in" style={{ width: 104 }} value={filters.year} onChange={e => upd('year', e.target.value)}>
              <option value="">样品年份 · 全部</option>
              {yearOptions.map(y => <option key={y} value={y}>{y}</option>)}
            </select>
          </span>
          <span className="fsel" data-on={filters.progress ? '1' : undefined} title="按工作流进度筛选：提取→PCR→测序→结果 走到哪一步了">
            <select className="fsel-in" style={{ width: 148 }} value={filters.progress} onChange={e => upd('progress', e.target.value)}>
              <option value="">进度 · 全部</option>
              {PROGRESS_STAGES.map(p => <option key={p} value={p}>{p}{progressCounts ? ` (${progressCounts[p] ?? 0})` : ''}</option>)}
            </select>
          </span>
          <span className="fsel" data-on={filters.result_status ? '1' : undefined}>
            <select className="fsel-in" style={{ width: 106 }} value={filters.result_status} onChange={e => upd('result_status', e.target.value)}>
              <option value="">结果 · 全部</option>
              {(dict.result_status || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}
            </select>
          </span>
          <span className="fsel" data-on={filters.host ? '1' : undefined}>
            <select className="fsel-in" style={{ width: 96 }} value={filters.host} onChange={e => upd('host', e.target.value)}>
              <option value="">寄主 · 全部</option>
              {(dict.host || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}
            </select>
          </span>
          <span className="fsel" data-on={filters.collect_year ? '1' : undefined} title="样品实际采集的年份（Excel 里的采集日期；挂卡样品的采集年可能与卡批次年份不同）">
            <select className="fsel-in" style={{ width: 104 }} value={filters.collect_year} onChange={e => upd('collect_year', e.target.value)}>
              <option value="">采集年份 · 全部</option>
              {collectYearOptions.map(y => <option key={y} value={y}>{y}</option>)}
            </select>
          </span>
          {['country', 'host', 'collect_year', 'result_status', 'progress', 'year'].some(k => filters[k]) && (
            <button className="btn btn-ghost btn-sm" style={{ borderRadius: 999 }} title="清空以上筛选条件（保留搜索框里的词）" onClick={() => ['country', 'host', 'collect_year', 'result_status', 'progress', 'year'].forEach(k => upd(k, ''))}>
              <X size={13} />清空
            </button>
          )}
          <span className="fbar-count">共 {total} 条</span>
        </div>
      )}

      {view === 'list' && <>
        {checked.length > 0 && (
          <div className="card card-pad" style={{ marginBottom: 'var(--sp-4)', borderLeft: '3px solid var(--accent)' }}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap', marginBottom: 'var(--sp-3)' }}>
              <b>批量更新 {checked.length} 个样品</b>
              <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>勾选只对当前列表页生效；翻页、改筛选或更新成功后自动清空。</span>
            </div>
            <div style={{ display: 'flex', gap: 'var(--sp-4)', flexWrap: 'wrap', alignItems: 'flex-start' }}>
              <div className="field" style={{ minWidth: 200 }}>
                <span className="label">阶段</span>
                <div style={{ display: 'inline-flex', border: '1px solid var(--border)', borderRadius: 'var(--radius-pill)', overflow: 'hidden', background: 'var(--surface)' }}>
                  {BATCH_STAGES.map(([v, label]) => (
                    <button key={v} type="button" onClick={() => setBs((s: any) => ({ ...s, stage: v }))}
                      style={{ font: 'inherit', fontSize: 'var(--fs-sm)', cursor: 'pointer', padding: '7px 14px', border: 'none', background: bs.stage === v ? 'var(--accent)' : 'transparent', color: bs.stage === v ? 'var(--accent-contrast)' : 'var(--text-dim)' }}>{label}</button>
                  ))}
                </div>
                <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>要更新哪个实验环节：提取 DNA / PCR 扩增 / 送测序。</span>
              </div>
              <div className="field" style={{ minWidth: 170 }}>
                <span className="label">状态</span>
                <select className="select" value={bs.status} onChange={e => setBs((s: any) => ({ ...s, status: e.target.value }))}>
                  {BATCH_STATUSES.map(x => <option key={x} value={x}>{x}</option>)}
                </select>
                <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>把勾选样品的这一环节统一改成该状态。</span>
              </div>
              <div className="field" style={{ minWidth: 230 }}>
                <span className="label">业务日期</span>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <input className="input" type="date" value={bs.date} onChange={e => setBs((s: any) => ({ ...s, date: e.target.value }))} />
                  {bs.date && <button type="button" className="btn btn-ghost btn-sm" title="各样品已有的日期保持不变" onClick={() => setBs((s: any) => ({ ...s, date: '' }))}>清空</button>}
                </div>
                <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>做实验那天的日期，可以事后补填；清空则只改状态、不动日期（操作人也一并跳过）。</span>
              </div>
              {bs.stage === 'extract' ? (
                <div className="field" style={{ minWidth: 200 }}>
                  <span className="label">操作人</span>
                  <input className="input" value={bs.operator} placeholder="谁做的实验" onChange={e => setBs((s: any) => ({ ...s, operator: e.target.value }))} />
                  <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>默认是你自己，可改可留空；PCR / 测序阶段不记操作人。</span>
                </div>
              ) : (
                <div className="field" style={{ minWidth: 200 }}>
                  <span className="label">操作人</span>
                  <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>该阶段不记操作人。</span>
                  <span />
                </div>
              )}
              <div style={{ marginLeft: 'auto', alignSelf: 'flex-end', display: 'flex', gap: 8 }}>
                {(role === 'admin' || role === 'editor') && (
                  <>
                    <button className="btn btn-ghost" onClick={openSeqModal} title="把勾选样品编入一个送测批次（结果回来后在「送测」页绑结果文件路径）">
                      <Send size={16} />送测
                    </button>
                    <button className="btn btn-ghost" onClick={openDnaModal} title="把勾选样品批量放进 DNA 盒的空孔里（提取完成与否都可以入盒占位）">
                      <Grid3x3 size={16} />入 DNA 盒
                    </button>
                  </>
                )}
                <button className="btn btn-primary" onClick={submitBatch} disabled={batchBusy}>{batchBusy ? '更新中…' : `更新 ${checked.length} 个样品`}</button>
              </div>
            </div>
          </div>
        )}
        <div className="muted" style={{ fontSize: 'var(--fs-sm)', margin: '0 0 var(--sp-2) 2px' }}>
          看某个样品的完整信息：<b>点它那一行</b>（或行尾「详情」）——寄主 / 采样人 / 检测进度 / 基因型与结果 / DNA 保存位置都在详情里。
        </div>
        <div className="card" style={{ overflow: 'auto' }}>
          <table className="table">
            <thead><tr>
              <th style={{ width: 36 }}><input type="checkbox" style={{ accentColor: 'var(--accent)', cursor: 'pointer' }} checked={allChecked} onChange={toggleAll} title="全选 / 取消本页" /></th>
              {thSort('sample_no', '样品号', '按样品号自然排序（BD-2024-10 排在 BD-2024-100 前面），再点一次切升降序')}
              {thSort('country', '地区')}{thSort('host', '寄主')}
              <th>品种</th><th>采样人</th>
              {thSort('collect_year', '采集', '按采集年份排序，再点一次切换升/降序')}
              <th>进度</th><th>基因型</th>
              {thSort('result_status', '结果')}
              <th title="DNA 在 96 孔盒里的孔位（入盒后才有）">孔位</th><th className="ta-r">操作</th>
            </tr></thead>
            <tbody>
              {rows.map(s => (
                <tr key={s.id} style={{ cursor: 'pointer' }} onClick={() => open(s)}>
                  <td onClick={e => e.stopPropagation()}><input type="checkbox" style={{ accentColor: 'var(--accent)', cursor: 'pointer' }} checked={checked.includes(s.id)} onChange={() => toggleOne(s.id)} title="勾选后可批量更新该样品" /></td>
                  <td className="mono" style={{ color: 'var(--accent)', fontWeight: 600 }} title="点击行查看样品完整信息（寄主、采样人、检测进度、基因型与结果、DNA 保存位置）">{s.sample_no}</td>
                  <td className="mono">{s.country}</td>
                  <td>{s.host || '—'}</td>
                  <td>{s.variety || '—'}</td>
                  <td>{s.sampler || '—'}</td>
                  <td className="num">{[s.collect_year, s.collect_month, s.collect_day].filter(Boolean).join('-') || '—'}</td>
                  <td><StageProgress s={s} /></td>
                  <td><Genes j={s.genotype_json} /></td>
                  <td><StatusPill status={s.result_status} /></td>
                  <td className="mono num" title={s.dna_box ? `${s.dna_box} / ${s.dna_well}` : undefined}>{s.dna_well || '—'}</td>
                  <td className="ta-r" onClick={e => e.stopPropagation()}>
                    <button className="btn btn-ghost btn-sm" title="打开样品详情（与点整行相同）：补录提取/PCR/测序进度、基因型与 DNA 位置" onClick={() => open(s)}>详情</button>
                  </td>
                </tr>
              ))}
              {rows.length === 0 && <tr><td colSpan={12}><EmptyState icon={<FlaskConical size={20} />} title="没有匹配的样品" hint="调整筛选，或点“新增样品”/等待回收录入" /></td></tr>}
            </tbody>
          </table>
        </div>
        <Pagination page={page} size={size} total={total} onPage={setPage} />
      </>}

      {view === 'card' && (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill,minmax(240px,1fr))', gap: 'var(--sp-4)' }}>
          {cardRows.map(s => (
            <div key={s.id} className="card card-pad card-hover" style={{ cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }} onClick={() => open(s)}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span className="mono" style={{ fontWeight: 700 }}>{s.sample_no}</span>
                <StatusPill status={s.result_status} />
              </div>
              <div style={{ display: 'grid', gap: 3, fontSize: 'var(--fs-sm)' }}>
                <div><span className="muted">地区</span> <span className="mono">{s.country || '—'}</span></div>
                <div><span className="muted">寄主·品种</span> {s.host || '—'} · {s.variety || '—'}</div>
                <div><span className="muted">采样人</span> {s.sampler || '—'}</div>
                <div><span className="muted">采集年份</span> <span className="num">{s.collect_year || '—'}</span></div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <span className="label">基因型</span>
                <GenoChips j={s.genotype_json} />
              </div>
              {(s.latitude != null || s.longitude != null) && (
                <div className="muted mono" style={{ fontSize: 'var(--fs-xs)' }}>{s.latitude ?? '—'}, {s.longitude ?? '—'}</div>
              )}
            </div>
          ))}
          {cardRows.length === 0 && <div className="card card-pad"><EmptyState icon={<FlaskConical size={20} />} title="没有匹配的样品" hint="调整筛选，或点“新增样品”/等待回收录入" /></div>}
        </div>
      )}

      {view === 'map' && (
        <Suspense fallback={<div className="card card-pad"><div className="skeleton" style={{ height: '62vh' }} /></div>}>
          <MapView />
        </Suspense>
      )}

      <Drawer open={!!sel} onClose={() => setSel(null)} title={`样品 ${sel?.sample_no || ''}`}
        footer={<><button className="btn btn-ghost" onClick={() => setSel(null)}>关闭</button><button className="btn btn-primary" onClick={save}>保存补录</button></>}>
        {sel && (
          <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
            {/* 样品档案卡：先一眼看清这份样品是什么、在哪；检测进度与补录在下方 */}
            <div className="card card-pad" style={{ background: 'var(--surface-2)' }}>
              <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
                <span className="mono" style={{ fontSize: 'var(--fs-lg)', fontWeight: 700, letterSpacing: '-.02em', color: 'var(--accent-strong)' }}>{sel.sample_no}</span>
                <span className="pill">{sel.country || '地区未填'}</span>
                <StatusPill status={sel.result_status} />
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(150px, 1fr))', gap: '10px 18px', marginTop: 'var(--sp-3)' }}>
                {([
                  ['寄主', sel.host], ['品种', sel.variety], ['采样人', sel.sampler],
                  ['采集日期', [sel.collect_year, sel.collect_month, sel.collect_day].filter(Boolean).join('-')],
                  ['省份', sel.province], ['邻近城镇', sel.nearby_town],
                  ['经纬度（GPS）', sel.latitude != null || sel.longitude != null ? `${sel.latitude ?? '—'}, ${sel.longitude ?? '—'}` : ''],
                  ['旧卡片编号', sel.old_card_no],
                ] as any[]).map(([k, v]) => (
                  <div key={k}>
                    <div className="label" style={{ marginBottom: 2 }}>{k}</div>
                    <div style={{ fontSize: 'var(--fs-sm)' }}>{v || '—'}</div>
                  </div>
                ))}
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginTop: 'var(--sp-3)' }}>
                {draft.card && <span className="pill">卡 {draft.card.card_no}{sel.well_no ? ` · 孔 ${sel.well_no}` : ''}</span>}
                {sel.dna_location_node_id && <span className="pill ok">DNA 保存 {dnaPath || `${sel.dna_box || ''}${sel.dna_well ? ' / ' + sel.dna_well : ''}` || '已入盒'}</span>}
                {seqBatchLabel && <span className="pill">送测 {seqBatchLabel}</span>}
                {isoLabel && <span className="pill">菌株 {isoLabel}</span>}
              </div>
              {!sel.host && !sel.sampler && sel.latitude == null && (
                <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 'var(--sp-2)' }}>
                  这份样品还没有采样信息（寄主/采样人/经纬度都是空的）。用工具栏「批量导入」上传 Excel（模板里有经度/纬度列）即可一次补全。
                </div>
              )}
            </div>
            <div>
              <span className="label">流程时间线</span>
              <span className="muted" style={{ display: 'block', fontSize: 'var(--fs-xs)', lineHeight: 1.5, margin: '2px 0 4px' }}>收样→提取→PCR→测序→结果，按业务日期回看；收样日期来自卡片回收登记，其余环节在下方补录后点「保存补录」。</span>
              <StageTimeline d={draft} />
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div className="field"><span className="label">基因型（逗号分隔，可多值）</span><input className="input mono" value={draft.genotype} onChange={e => d('genotype', e.target.value)} /></div>
              <div className="field"><span className="label">结果状态</span>
                <select className="select" value={draft.result_status} onChange={e => d('result_status', e.target.value)}>{(dict.result_status || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}</select></div>
            </div>
            {draft.alleles_json && (
              <div>
                <span className="label">等位数据（SSR · 只读，共 {(() => { try { const a = JSON.parse(draft.alleles_json); return Array.isArray(a) ? a.length : 0; } catch { return 0; } })()} 个位点）</span>
                <span className="muted" style={{ display: 'block', fontSize: 'var(--fs-xs)', lineHeight: 1.5, margin: '2px 0 4px' }}>「SSR 结果」页导入时自动记录的各位点峰位明细（0=无峰）。想改基因型用上面的输入框，这里不用动。</span>
                <AlleleChips j={draft.alleles_json} />
              </div>
            )}
            <div>
              <span className="label">送测批次 / 结果文件路径（只读）</span>
              <span className="muted" style={{ display: 'block', fontSize: 'var(--fs-xs)', lineHeight: 1.5, margin: '2px 0 4px' }}>该样品编入的送测批次、测序结果文件在本机的保存路径。绑定/修改到「送测」页做（整批绑或单个绑，这里只看）。</span>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                <span className="pill mono">{seqBatchLabel || '未入送测批次'}</span>
                {sel.result_file_path
                  ? <span className="mono" style={{ fontSize: 'var(--fs-xs)', wordBreak: 'break-all' }}>{sel.result_file_path}</span>
                  : <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>未绑定结果文件路径</span>}
              </div>
            </div>
            <div className="label" style={{ marginTop: 'var(--sp-3)' }}>DNA 五阶段（业务日期，可后补）</div>
            {[
              ['提取', 'extract_status', 'extract_date', 'extract_operator'],
              ['PCR', 'pcr_status', 'pcr_date', null],
              ['测序', 'seq_status', 'seq_date', null],
            ].map(([name, st, dt, op]: any) => (
              <div key={name} style={{ display: 'grid', gridTemplateColumns: '84px 1fr 1fr 1fr', gap: 8, alignItems: 'center' }}>
                <span className="muted">{name}</span>
                <select className="select" value={draft[st] || '未开始'} onChange={e => d(st, e.target.value)}>{['未开始', '进行中', '完成', '失败'].map(x => <option key={x} value={x}>{x}</option>)}</select>
                <input className="input" type="date" value={draft[dt] || ''} onChange={e => d(dt, e.target.value)} />
                {op ? <input className="input" placeholder="操作人" value={draft[op] || ''} onChange={e => d(op, e.target.value)} /> : <span />}
              </div>
            ))}
            <div className="field"><span className="label">DNA 保存位置（FTA DNA 域）</span>
              <select className="select" value={draft.dna_location_node_id || ''} onChange={e => d('dna_location_node_id', e.target.value)}>
                <option value="">— 未指定 / 清除 —</option>
                {draft.dna_location_node_id && !locOpts.some(o => o.id === draft.dna_location_node_id) && (
                  <option value={draft.dna_location_node_id}>{dnaPath || `${String(draft.dna_location_node_id).slice(0, 8)}…`}</option>
                )}
                {locOpts.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
              </select>
              {draft.dna_location_node_id && <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4 }}>当前：{dnaPath || `${String(draft.dna_location_node_id).slice(0, 8)}…（路径未知）`}</span>}
              {locOpts.length === 0 && (
                <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4 }}>
                  还没有 FTA DNA 保存设备。到 FTA 卡管理的「位置树管理」（#/fta/locations）新建设备与盒。
                </span>
              )}
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4 }}>这里选的是 FTA 卡提取的 DNA 存放孔位，与菌（冻存管）的存放位置分开管理。批量入盒更快：回到列表勾选样品点「入 DNA 盒」，系统自动找空孔连续排（没提取完也能先入盒占位）。</span>
            </div>
            <div className="field"><span className="label">关联菌株（可选）</span>
              {draft.isolate_id && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                  <span className="pill mono">{isoLabel || `${String(draft.isolate_id).slice(0, 8)}…`}</span>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => { d('isolate_id', ''); setIsoLabel(''); }}>清除</button>
                </div>
              )}
              <input className="input" placeholder="搜索菌株号…" value={isoQuery} onChange={e => setIsoQuery(e.target.value)} />
              {isoMatches.length > 0 && (
                <div className="card" style={{ marginTop: 4, maxHeight: 180, overflow: 'auto' }}>
                  {isoMatches.map((m: any) => (
                    <div key={m.id} style={{ padding: '6px 10px', cursor: 'pointer', fontSize: 'var(--fs-sm)' }}
                      onClick={() => { d('isolate_id', m.id); setIsoLabel(m.isolate_no); setIsoQuery(''); setIsoMatches([]); }}>
                      <span className="mono">{m.isolate_no}</span>{m.country && <span className="muted"> · {m.country}</span>}
                    </div>
                  ))}
                </div>
              )}
              {!isoBusy && isoQuery.trim() && isoMatches.length === 0 && <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4 }}>无匹配菌株</span>}
            </div>
            <SamplingArchiveSection j={draft.sampling_json} />
          </div>
        )}
      </Drawer>

      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="新增样品"
        footer={<><button className="btn btn-ghost" onClick={() => setAddOpen(false)}>取消</button><button className="btn btn-primary" onClick={create}>保存</button></>}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-4)' }}>
          <div className="field"><span className="label">样品编号</span><input className="input" value={add.sample_no} onChange={e => setAdd((s: any) => ({ ...s, sample_no: e.target.value }))} /></div>
          <div className="field"><span className="label">地区</span><select className="select" value={add.country} onChange={e => setAdd((s: any) => ({ ...s, country: e.target.value }))}><option value="">选择…</option>{(dict.country || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh} {o.code}</option>)}</select></div>
          <div className="field"><span className="label">寄主</span><select className="select" value={add.host} onChange={e => setAdd((s: any) => ({ ...s, host: e.target.value }))}><option value="">选择…</option>{(dict.host || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}</select></div>
          <div className="field"><span className="label">品种</span><input className="input" value={add.variety} onChange={e => setAdd((s: any) => ({ ...s, variety: e.target.value }))} /></div>
          <div className="field"><span className="label">采样人</span><input className="input" value={add.sampler} onChange={e => setAdd((s: any) => ({ ...s, sampler: e.target.value }))} /></div>
          <div className="field"><span className="label">采集年份</span><input className="input" value={add.collect_year} onChange={e => setAdd((s: any) => ({ ...s, collect_year: e.target.value }))} /></div>
          <div className="field"><span className="label">基因型（逗号分隔）</span><input className="input mono" value={add.genotype} onChange={e => setAdd((s: any) => ({ ...s, genotype: e.target.value }))} /></div>
          <div className="field"><span className="label">结果状态</span><select className="select" value={add.result_status} onChange={e => setAdd((s: any) => ({ ...s, result_status: e.target.value }))}>{(dict.result_status || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}</select></div>
        </div>
      </Modal>

      {/* F5 批量入 DNA 盒：选盒（带剩余空孔）→ 可选起始孔 → 确认；服务端自动找空孔连续排、占用孔跳过 */}
      <Modal open={dnaOpen} onClose={() => setDnaOpen(false)} title={`入 DNA 盒（${checked.length} 个样品）`}
        footer={<><button className="btn btn-ghost" onClick={() => setDnaOpen(false)}>取消</button><button className="btn btn-primary" onClick={submitDnaLoad} disabled={dnaBusy || !dnaBoxId || !dnaGrid || (dnaGrid.free ?? 0) < checked.length}>{dnaBusy ? '入盒中…' : `确认入盒 ${checked.length} 个`}</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.6 }}>
            入盒：把提取好的 DNA 放进 96 孔盒的一个孔里，系统自动从所选盒里找空孔连续排；没提取完的样品也能先入盒占位。
          </div>
          {dnaBoxes.length === 0 ? (
            <EmptyState icon={<Grid3x3 size={20} />} title="还没有 FTA DNA 保存盒"
              hint="DNA 与菌株分开存放：到 FTA 卡管理的「位置树管理」新建设备（可设层），在设备/层下新建保存盒并填行列数（如 8×12 自动生成 96 个孔位）；建好后回来这里入盒。" />
          ) : (
            <>
              <div className="field" style={{ minWidth: 320 }}>
                <span className="label">放入哪个盒</span>
                <select className="select" value={dnaBoxId} onChange={e => setDnaBoxId(e.target.value)}>
                  {dnaBoxes.map((b: any) => <option key={b.node_id} value={b.node_id}>{b.name}（{b.title}）· 剩 {b.free} 孔</option>)}
                </select>
                <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>括号里是盒所在的设备/层位置；「剩 N 孔」= 还能放 DNA 的空孔数。空孔不够时确认键不可点，换一个剩得多的盒。</span>
              </div>
              <div className="field" style={{ minWidth: 220 }}>
                <span className="label">起始孔（可不填）</span>
                <input className="input mono" style={{ maxWidth: 180 }} placeholder={`默认 ${firstFreeWell || '第一个空孔'}`} value={dnaStart} onChange={e => setDnaStart(e.target.value)} />
                <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>想让这批从某个孔开始排才填（如 B1）；留空 = 从第一个空孔自动往后排。填了盒里没有的孔名会提示可用的孔。</span>
              </div>
              {dnaGrid && (
                <div className="card card-pad" style={{ background: 'var(--surface-2)' }}>
                  {(dnaGrid.free ?? 0) >= checked.length ? (
                    <span>将入盒 <b className="num">{checked.length}</b> 个样品，从 <b className="mono">{dnaStart.trim().toUpperCase() || firstFreeWell || '第一个空孔'}</b> 起{dnaStart.trim() ? '' : '（路上被占的孔自动跳过）'}。</span>
                  ) : (
                    <span style={{ color: 'var(--danger)' }}>该盒空孔只剩 {dnaGrid.free} 个，装不下 {checked.length} 个样品 —— 换一个盒，或分两批入。</span>
                  )}
                  <div className="muted num" style={{ fontSize: 'var(--fs-xs)', marginTop: 6 }}>
                    该盒已占 {dnaGrid.used ?? 0} 孔（DNA {dnaGrid.fta_used ?? 0} + 冻存管 {dnaGrid.tube_used ?? 0}），空孔 {dnaGrid.free ?? 0}。
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </Modal>

      {/* F6 批量送测：选批次 → 确认入批；无批次时空态引导先去「送测」页建批 */}
      <Modal open={seqOpen} onClose={() => setSeqOpen(false)} title={`送测（${checked.length} 个样品）`}
        footer={<><button className="btn btn-ghost" onClick={() => setSeqOpen(false)}>取消</button><button className="btn btn-primary" onClick={submitSeqAdd} disabled={seqBusy || !seqBatchId}>{seqBusy ? '入批中…' : `加入批次 ${checked.length} 个`}</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.6 }}>
            送测：把勾选样品编入同一个送测批次（一次寄出测序的样品组）。已属其他批次的样品会改挂到本批，原批次号保留在审计日志里可追溯。
          </div>
          {seqBatches.length === 0 ? (
            <EmptyState icon={<Send size={20} />} title="还没有送测批次"
              hint="先到「FTA 卡管理 → 送测」页点「新建批次」建一个批次（批次号自动生成，如 SEQ-2026-001），再回来这里勾选样品入批。" />
          ) : (
            <div className="field" style={{ minWidth: 320 }}>
              <span className="label">加入哪个批次</span>
              <select className="select" value={seqBatchId} onChange={e => setSeqBatchId(e.target.value)}>
                {seqBatches.map((b: any) => <option key={b.id} value={b.id}>{b.batch_no}（送测 {b.sent_date || '未记日期'} · 已有 {b.sample_count} 个样品）</option>)}
              </select>
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>括号里是送测日期与该批已有样品数；没有合适的批次就到「送测」页新建一个。结果文件回来后在「送测」页绑路径。</span>
            </div>
          )}
        </div>
      </Modal>

      <ImportModal open={impOpen} onClose={() => setImpOpen(false)} target="fta_sample" title="批量导入样品（Excel）" onDone={() => { setPage(1); load(); if (view === 'card') loadCards(); }} />

      <ScanDialog open={scan} onClose={() => setScan(false)} onCode={applyScan} />
    </div>
  );
}
