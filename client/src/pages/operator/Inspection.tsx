import { useEffect, useRef, useState } from 'react';
import { ScanLine, Search, X, ShieldCheck, Play, CheckCheck, Ban, ClipboardList, ArchiveRestore, Boxes, Camera, Plus } from 'lucide-react';
import { api, qs } from '../../api';
import { PageHeader, SectionCard, EmptyState, SkeletonLines, toast } from '../../components/ui';
import { ScanDialog, useUsbScan, type ScanLogEntry } from '../../components/Scan';
import { createScanQueue, type ScanQueue, type ScanQueueState } from '../../scan/queue';
import {
  resolveScanCode, type ScanLookup, type ScanResolution,
  type IsoRow as ScanIsoRow, type BoxRow as ScanBoxRow,
} from '../../scan/resolve';
import { lookupBoxes } from '../../boxLookup';
import {
  useDict, useIsolateSearch, IsoSearchResults, dictLabel, fmtDateTime, localToday,
  type IsoRow,
} from './shared';

const CATEGORIES: [string, string][] = [['activate', '活化检查'], ['plate', '转板检查'], ['tube', '冻存管检查']];
const catLabel = (code: string) => CATEGORIES.find(c => c[0] === code)?.[1] || code;

type Inspection = {
  id: string; category: string; isolate_no: string; issue: string;
  note?: string | null; operator: string; created_at: string;
};
type BatchResult = { code: string; ok: boolean; id?: string; isolate_no?: string; error?: string };

// 巡检批次（v1.20.9）：先圈范围 → 批内报异常 → 提交时范围内未上报的自动补「正常」
type InspBatch = {
  id: string; operator: string; inspect_date: string;
  scope_type: 'all' | 'location'; scope_node_id: string | null; scope_path: string | null;
  category: string; status: 'open' | 'submitted' | 'cancelled';
  created_at: string; submitted_at?: string | null;
  summary?: { checked: number; abnormal: number; normal: number } | null;
  reported_count?: number;
};
type LocNode = { id: string; name: string; kind: string };

const STATUS_PILL: Record<string, string> = { open: 'warn', submitted: 'ok', cancelled: '' };
const STATUS_LABEL: Record<string, string> = { open: '进行中', submitted: '已提交', cancelled: '已放弃' };
const scopeLabel = (b: InspBatch) => (b.scope_type === 'all' ? '全库在存' : (b.scope_path || '指定存储位置'));

export default function Inspection() {
  const issues = useDict('inspect_issue');
  const { q, setQ, results, searching, search, clearResults, scanOpen, setScanOpen } = useIsolateSearch();
  const [category, setCategory] = useState('activate');
  const [items, setItems] = useState<IsoRow[]>([]);
  const itemsRef = useRef<IsoRow[]>([]); // 与 items 同步：扫码回调（可能持旧闭包）也能读到最新列表
  const [issue, setIssue] = useState('');
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [rows, setRows] = useState<Inspection[]>([]);
  const [loading, setLoading] = useState(true);
  const [resolving, setResolving] = useState('');
  const [scanLog, setScanLog] = useState<ScanLogEntry[]>([]); // 弹窗内回显：这支扫上没有（v1.20.13 需求 2）
  const pushScanLog = (code: string, ok: boolean, note?: string) =>
    setScanLog(l => [{ code, ok, note }, ...l].slice(0, 30));

  // —— 巡检批次状态 ——
  const [batch, setBatch] = useState<InspBatch | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [scopeType, setScopeType] = useState<'all' | 'location'>('all');
  const [batchCategory, setBatchCategory] = useState('tube');
  const [batchDate, setBatchDate] = useState(localToday());
  // 位置级联：设备 → 层 → 盒（选到任意一级都行，范围含其下全部）
  const [devs, setDevs] = useState<LocNode[]>([]);
  const [levels, setLevels] = useState<LocNode[]>([]);
  const [boxes, setBoxes] = useState<LocNode[]>([]);
  const [dev, setDev] = useState(''); const [lvl, setLvl] = useState(''); const [box, setBox] = useState('');
  const [hist, setHist] = useState<InspBatch[]>([]);

  // —— 巡检后放回冻存盒（v1.20.11 窄特例；v1.26.0 支持批量 + 扫码）——
  // 两种模式共用「先选放回位置」：collect = 扫/勾收集多个后一次批量放回；
  // live = 选好位置后，扫一个立刻放回一个（也可以点列表里的「放回」）。
  type PutBackBoxOpt = { id: string; name: string; code: string; device: string; current: string };
  type PutBackTargetOpt = { id: string; label: string };
  const [pbBoxOpts, setPbBoxOpts] = useState<PutBackBoxOpt[]>([]);
  const [pbTargets, setPbTargets] = useState<PutBackTargetOpt[]>([]);
  const [pbMode, setPbMode] = useState<'collect' | 'live'>('collect');
  const [pbSel, setPbSel] = useState<Set<string>>(new Set());
  const [pbTarget, setPbTarget] = useState('');
  const [pbFilter, setPbFilter] = useState('');
  const [pbScan, setPbScan] = useState('');
  const [pbBusy, setPbBusy] = useState(false);
  const [boxScanOpen, setBoxScanOpen] = useState(false);
  const [boxScanLog, setBoxScanLog] = useState<ScanLogEntry[]>([]);
  const [pbMoves, setPbMoves] = useState<{ name: string; ok: boolean; note: string }[]>([]); // 连续扫放回记录

  const pushBoxScanLog = (code: string, ok: boolean, note?: string) =>
    setBoxScanLog(l => [{ code, ok, note }, ...l].slice(0, 30));

  // S1/S2（v1.30.9）：菌株扫码与放回冻存盒扫码各自入队顺序处理（忙时排队而不是丢弃），
  // 同码 2.5 秒防抖；每个码都有明确日志/提示；连续扫放回时前一个放回完成才处理下一个。
  const [scanQState, setScanQState] = useState<ScanQueueState>({ pending: 0, active: null });
  const [boxScanQState, setBoxScanQState] = useState<ScanQueueState>({ pending: 0, active: null });
  const scanHandlerRef = useRef<(code: string) => Promise<void>>(async () => {});
  const boxScanHandlerRef = useRef<(code: string) => Promise<void>>(async () => {});
  const [scanQueue] = useState<ScanQueue<void>>(() => createScanQueue<void>({
    dedupeMs: 2500,
    handle: (code) => scanHandlerRef.current(code),
    onError: (code, err) => {
      const note = (err as any)?.message || '查询失败，请稍后重试';
      pushScanLog(code, false, note);
      toast(note, 'danger');
    },
  }));
  const [boxScanQueue] = useState<ScanQueue<void>>(() => createScanQueue<void>({
    dedupeMs: 2500,
    handle: (code) => boxScanHandlerRef.current(code),
    onError: (code, err) => {
      const note = (err as any)?.message || '处理冻存盒扫码失败，请稍后重试';
      pushBoxScanLog(code, false, note);
      toast(note, 'danger');
    },
  }));
  useEffect(() => scanQueue.subscribe(setScanQState), [scanQueue]);
  useEffect(() => boxScanQueue.subscribe(setBoxScanQState), [boxScanQueue]);

  async function loadPutBack() {
    try {
      const r = await api<{ tree: any[] }>('/api/storage/overview?domain=isolate');
      const boxOpts: PutBackBoxOpt[] = [];
      const targets: PutBackTargetOpt[] = [];
      for (const t of r.tree || []) {
        const devName = t.device?.name || '设备';
        targets.push({ id: t.device.id, label: devName });
        for (const lv of t.levels || []) targets.push({ id: lv.id, label: `${devName} └ ${lv.label}` });
        for (const b of t.boxes || []) {
          const current = b.level ? `${devName} · ${b.level}` : devName;
          boxOpts.push({ id: b.id, name: b.name, code: b.code || '', device: devName, current });
        }
      }
      setPbBoxOpts(boxOpts); setPbTargets(targets);
      // 放回后选项会刷新：把已不存在的盒从待放回集合里剔掉，避免批量按钮带着幽灵 id
      setPbSel(prev => {
        const alive = new Set(boxOpts.map(b => b.id));
        return new Set([...prev].filter(id => alive.has(id)));
      });
      // 目标位置被删掉时清空选择
      setPbTarget(prev => (prev && !targets.some(t => t.id === prev) ? '' : prev));
    } catch { /* 下拉为空态即可 */ }
  }
  useEffect(() => { void loadPutBack(); }, []);

  // 扫码/输入匹配：盒编码、盒名、id 三选一，精确匹配（不区分大小写）。
  function matchBoxes(term: string): PutBackBoxOpt[] {
    const t = term.trim().toLowerCase();
    if (!t) return [];
    return pbBoxOpts.filter(b =>
      b.id.toLowerCase() === t || (b.code || '').toLowerCase() === t || b.name.toLowerCase() === t);
  }

  async function moveBoxes(ids: string[], live: boolean): Promise<boolean> {
    if (!ids.length) { toast('请先选择冻存盒', 'warn'); return false; }
    if (!pbTarget) { toast('请先选择放回位置（设备 / 层·侧）', 'warn'); return false; }
    const targetLabel = pbTargets.find(t => t.id === pbTarget)?.label || '';
    const names = ids.map(id => pbBoxOpts.find(b => b.id === id)?.name || id).join('、');
    setPbBusy(true);
    try {
      const r = await api<{ moved: number; unchanged: number; total: number }>('/api/locations/put-back', {
        method: 'POST',
        body: JSON.stringify({ box_ids: ids, parent_id: pbTarget }),
      });
      const suffix = r.unchanged ? `，${r.unchanged} 个原本就在该位置` : '';
      toast(`已放回 ${r.moved} 个冻存盒${suffix}`, 'ok');
      if (live) setPbMoves(l => [{ name: names, ok: true, note: `→ ${targetLabel}` }, ...l].slice(0, 8));
      else setPbSel(new Set());
      await loadPutBack(); // 选项里的「当前位置」恢复最新
      return true;
    } catch (e: any) {
      if (live) setPbMoves(l => [{ name: names, ok: false, note: e.message || '放回失败' }, ...l].slice(0, 8));
      toast(e.message || '放回失败', 'danger');
      return false;
    } finally { setPbBusy(false); }
  }

  async function processBoxScan(raw: string) {
    const term = (raw || '').trim();
    if (!term) return;
    const found = matchBoxes(term);
    if (found.length === 0) {
      pushBoxScanLog(term, false, '未找到这个盒（按盒名 / 编码精确匹配）');
      toast(`未找到冻存盒：${term}`, 'danger');
      return;
    }
    if (found.length > 1) {
      pushBoxScanLog(term, false, `匹配到 ${found.length} 个同编号的盒，请在列表里点选`);
      setPbFilter(term);
      toast(`「${term}」匹配到 ${found.length} 个盒（可能在不同设备），请在列表里点选`, 'warn');
      return;
    }
    const b = found[0];
    if (pbMode === 'collect') {
      const already = pbSel.has(b.id);
      setPbSel(prev => new Set(prev).add(b.id));
      pushBoxScanLog(term, true, already ? `${b.name}（已在待放回列表）` : `已加入：${b.name}`);
      toast(already ? `${b.name} 已在待放回列表` : `已加入：${b.name}`, already ? 'info' : 'ok');
      return;
    }
    // 连续扫放回：必须先选好位置，扫到即放回（入队串行处理，放回完成前后续码排队等待）
    if (!pbTarget) {
      pushBoxScanLog(term, false, '请先选择放回位置');
      toast('连续扫放回：请先在上方选择放回位置', 'warn');
      return;
    }
    pushBoxScanLog(term, true, `${b.name} 识别成功，正在放回…`);
    const ok = await moveBoxes([b.id], true);
    pushBoxScanLog(term, ok, `${b.name} ${ok ? '已放回' : '放回失败'}`);
  }
  boxScanHandlerRef.current = processBoxScan;
  function handleBoxScan(raw: string) { boxScanQueue.enqueue(raw); }

  function submitBoxScan() {
    const term = pbScan.trim();
    if (!term) return;
    handleBoxScan(term);
    setPbScan('');
  }

  function toggleBox(id: string) {
    setPbSel(prev => {
      const n = new Set(prev);
      if (n.has(id)) n.delete(id); else n.add(id);
      return n;
    });
  }

  const pbFilterTerm = pbFilter.trim().toLowerCase();
  const pbFiltered = pbBoxOpts.filter(b => !pbFilterTerm
    || b.name.toLowerCase().includes(pbFilterTerm)
    || (b.code || '').toLowerCase().includes(pbFilterTerm)
    || b.device.toLowerCase().includes(pbFilterTerm)
    || b.current.toLowerCase().includes(pbFilterTerm));
  const pbDevices = Array.from(new Set(pbFiltered.map(b => b.device)));
  const pbAllSelected = pbFiltered.length > 0 && pbFiltered.every(b => pbSel.has(b.id));
  function toggleAllBoxes() {
    setPbSel(prev => {
      const n = new Set(prev);
      if (pbAllSelected) pbFiltered.forEach(b => n.delete(b.id));
      else pbFiltered.forEach(b => n.add(b.id));
      return n;
    });
  }
  const pbTargetLabel = pbTargets.find(t => t.id === pbTarget)?.label || '';

  async function load() {
    try {
      const r = await api<{ rows: Inspection[] }>('/api/inspections?status=open&limit=100');
      setRows(r.rows || []);
    } catch { /* 空态 */ } finally { setLoading(false); }
  }
  async function loadHist() {
    try {
      const r = await api<{ rows: InspBatch[] }>(`/api/inspection-batches${qs({ limit: 30 })}`);
      setHist(r.rows || []);
    } catch { /* 历史加载失败不阻断 */ }
  }
  async function loadBatch() {
    try {
      const r = await api<{ rows: InspBatch[] }>(`/api/inspection-batches${qs({ status: 'open', mine: 1, limit: 1 })}`);
      const b = r.rows?.[0] || null;
      if (!b) { setBatch(null); return; }
      const d = await api<InspBatch>(`/api/inspection-batches/${b.id}`);
      setBatch({ ...b, reported_count: d.reported_count });
      setCategory(b.category); // 批内上报默认沿用批次的检查类别
    } catch { /* 未恢复批次也可手动开始 */ }
  }
  useEffect(() => { void load(); void loadBatch(); void loadHist(); }, []);

  async function loadChildren(parent: string, slot: 'lvl' | 'box') {
    try {
      const r = await api<{ rows: LocNode[] }>(`/api/locations${qs({ parent })}`);
      const rows = (r.rows || []).filter(n => n.kind !== 'slot'); // 批次圈到盒就够了，不必选孔位
      if (slot === 'lvl') { setLevels(rows); setBoxes([]); } else setBoxes(rows);
    } catch { /* 级联加载失败时下拉为空 */ }
  }
  function pickDev(id: string) { setDev(id); setLvl(''); setBox(''); setLevels([]); setBoxes([]); if (id) void loadChildren(id, 'lvl'); }
  function pickLvl(id: string) { setLvl(id); setBox(''); setBoxes([]); if (id) void loadChildren(id, 'box'); }
  function pickBox(id: string) { setBox(id); }

  async function startBatch() {
    const scopeNodeId = box || lvl || dev;
    if (scopeType === 'location' && !scopeNodeId) { toast('按位置巡检请先选存储位置（设备 / 层 / 盒选到任意一级即可）', 'warn'); return; }
    setBatchBusy(true);
    try {
      const b = await api<InspBatch>('/api/inspection-batches', {
        method: 'POST',
        body: JSON.stringify({
          scope_type: scopeType,
          scope_node_id: scopeType === 'location' ? scopeNodeId : undefined,
          category: batchCategory,
          inspect_date: batchDate,
        }),
      });
      setBatch(b); setCategory(b.category);
      toast('巡检批次已开始：扫码 / 输入编号上报异常，完成后点「完成巡检」', 'ok');
      void loadHist();
    } catch (e: any) {
      toast(e.message || '开始巡检失败', 'danger');
    } finally { setBatchBusy(false); }
  }

  async function refreshReported(id: string) {
    try {
      const d = await api<InspBatch>(`/api/inspection-batches/${id}`);
      setBatch(prev => (prev && prev.id === id ? { ...prev, reported_count: d.reported_count } : prev));
    } catch { /* 忽略 */ }
  }

  async function finishBatch() {
    if (!batch) return;
    setBatchBusy(true);
    try {
      const r = await api<{ checked: number; abnormal: number; normal: number; out_of_scope_abnormal?: number }>(`/api/inspection-batches/${batch.id}/submit`, { method: 'POST' });
      const extra = r.out_of_scope_abnormal ? `（另留档范围外异常 ${r.out_of_scope_abnormal} 条）` : '';
      toast(`巡检完成：共检查 ${r.checked} 支 · 异常 ${r.abnormal} · 正常 ${r.normal}${extra}`, 'ok');
      setBatch(null); void loadHist(); void load();
    } catch (e: any) {
      toast(e.message || '提交失败', 'danger');
    } finally { setBatchBusy(false); }
  }

  async function cancelBatch() {
    if (!batch) return;
    if (!window.confirm('放弃后，本次已上报的异常记录仍会保留，但不会为其他菌株自动补「正常」记录。确定放弃本次巡检？')) return;
    setBatchBusy(true);
    try {
      await api(`/api/inspection-batches/${batch.id}/cancel`, { method: 'POST' });
      toast('已放弃本次巡检', 'warn');
      setBatch(null); void loadHist();
    } catch (e: any) {
      toast(e.message || '操作失败', 'danger');
    } finally { setBatchBusy(false); }
  }

  function addRow(r: IsoRow): boolean {
    if (itemsRef.current.some(i => i.id === r.id)) return false;
    const next = [...itemsRef.current, r];
    itemsRef.current = next;
    setItems(next);
    return true;
  }
  function removeRow(id: string) {
    const next = itemsRef.current.filter(i => i.id !== id);
    itemsRef.current = next;
    setItems(next);
  }
  function clearItems() { itemsRef.current = []; setItems([]); }

  // S2（v1.30.9）：扫码 / 搜索框回车 / 「加入」按钮共用 resolveScanCode：
  // 精确命中菌株与冻存盒同时校验；冲突、模糊、查询失败一律只给候选/提示，不自动加入。
  function makeScanLookup(): ScanLookup {
    return {
      exactIsolates: async (c) =>
        (await api<{ rows?: ScanIsoRow[] }>('/api/isolates' + qs({ q: c, exact: 1, limit: 10 }))).rows || [],
      exactBoxes: async (c) =>
        ((await lookupBoxes({ domain: 'isolate', exactTerm: c, limit: 20 })).rows || []) as unknown as ScanBoxRow[],
      fuzzyIsolates: async (c) =>
        (await api<{ rows?: ScanIsoRow[] }>('/api/isolates' + qs({ q: c, limit: 10 }))).rows || [],
      fuzzyBoxes: async () => [],
    };
  }
  // 扫码 / 扫码枪：精确唯一命中且不是冻存盒编号才加入本批；弹窗保持打开，可连续扫多个。
  async function processIsolateScan(raw: string) {
    const code = (raw || '').trim();
    if (!code) return;
    try {
      const res: ScanResolution = await resolveScanCode(code, makeScanLookup(), { canPickBox: false });
      switch (res.kind) {
        case 'add-isolate': {
          const exact = res.isolate as IsoRow;
          const added = addRow(exact);
          pushScanLog(code, true, added ? exact.isolate_no : `${exact.isolate_no}（已在列表）`);
          toast(added ? `已加入：${exact.isolate_no}` : `${exact.isolate_no} 已在列表中`, added ? 'ok' : 'info');
          return;
        }
        case 'box-not-selectable': {
          const b = res.box as any;
          const nm = b?.name || b?.code || code;
          pushScanLog(code, false, `扫到的是冻存盒「${nm}」，不是菌株号`);
          toast(`「${code}」是冻存盒的编码/名称，不是菌株号，不能加入异常上报`, 'danger');
          return;
        }
        case 'ambiguous': {
          const isoRows = res.isolates as any[];
          if (isoRows.length) {
            let hint = '';
            if (res.reason === 'both') hint = `「${code}」同时命中菌株和冻存盒（可能历史数据重名），系统不会自动选择`;
            else if (res.reason === 'multi-box') hint = `「${code}」命中 ${res.boxes.length} 个同名/同码冻存盒，不是唯一菌株号，系统不会自动选择`;
            else hint = `有 ${res.isolates.length} 个菌株号与「${code}」完全一致（可能历史数据重复），系统不会自动选择`;
            pushScanLog(code, false, '命中冲突/多个对象，请在页面点选');
            setQ(code); setScanOpen(false);
            toast(`${hint}；请在下方结果点选加入`, 'warn');
          } else {
            const hint = res.reason === 'multi-box'
              ? `「${code}」命中 ${res.boxes.length} 个同名/同码冻存盒，不是菌株号`
              : `「${code}」命中冲突对象，未找到对应菌株`;
            pushScanLog(code, false, hint);
            toast(hint, 'danger');
          }
          return;
        }
        case 'fuzzy': {
          const n = res.isolates.length;
          pushScanLog(code, false, `模糊匹配 ${n} 条，请在页面点选`);
          setQ(code); setScanOpen(false);
          toast(`「${code}」模糊匹配 ${n} 条，从下方点选加入`, 'warn');
          return;
        }
        case 'not-found': {
          pushScanLog(code, false, '未找到匹配菌株');
          toast(`未找到匹配菌株：${code}`, 'danger');
          return;
        }
        case 'error': {
          pushScanLog(code, false, `查询失败：${res.message || '请稍后重试'}`);
          toast(`查询「${code}」失败：${res.message || '请稍后重试'}`, 'danger');
          return;
        }
        default:
          return;
      }
    } catch (e: any) {
      const note = e?.message || '查询失败，请稍后重试';
      pushScanLog(code, false, note);
      toast(note, 'danger');
    }
  }
  scanHandlerRef.current = processIsolateScan;
  function onScan(c: string) { scanQueue.enqueue(c); }
  // 两个扫码枪监听互斥：盒扫码弹窗打开时键盘扫码归「放回冻存盒」，否则归菌株上报。
  // 页面上的盒输入框聚焦时由 useUsbScan 自动忽略键盘输入、交给输入框自己的回车处理。
  useUsbScan(onScan, !boxScanOpen);
  useUsbScan(handleBoxScan, boxScanOpen);

  const searchBusyRef = useRef(false);
  async function submitSearch() {
    const term = q.trim();
    if (!term || searchBusyRef.current) return;
    searchBusyRef.current = true;
    try {
      const res: ScanResolution = await resolveScanCode(term, makeScanLookup(), { canPickBox: false });
      switch (res.kind) {
        case 'add-isolate': {
          const exact = res.isolate as IsoRow;
          const added = addRow(exact);
          clearResults();
          toast(added ? `已加入：${exact.isolate_no}` : `${exact.isolate_no} 已在列表中`, added ? 'ok' : 'info');
          return;
        }
        case 'ambiguous': {
          const isoRows = res.isolates as any[];
          if (isoRows.length) {
            let hint = '';
            if (res.reason === 'both') hint = `「${term}」同时命中菌株和冻存盒（可能历史数据重名），系统不会自动选择`;
            else if (res.reason === 'multi-box') hint = `「${term}」命中 ${res.boxes.length} 个同名/同码冻存盒，不是唯一菌株号，系统不会自动选择`;
            else hint = `有 ${res.isolates.length} 个菌株号与「${term}」完全一致（可能历史数据重复），系统不会自动选择`;
            void search(term);
            toast(`${hint}；请在下方结果中核对后点选`, 'warn');
          } else {
            toast(`「${term}」是冻存盒的编码/名称，不是菌株号`, 'danger');
          }
          return;
        }
        case 'fuzzy': {
          void search(term);
          toast(`没有完全一致的菌株号「${term}」：下方是模糊匹配结果，请核对后点选`, 'warn');
          return;
        }
        case 'box-not-selectable': {
          toast(`「${term}」是冻存盒的编码/名称，不是菌株号`, 'danger');
          return;
        }
        case 'not-found': {
          toast(`未找到匹配菌株：${term}`, 'danger');
          return;
        }
        case 'error': {
          toast(`查询「${term}」失败：${res.message || '请稍后重试'}`, 'danger');
          return;
        }
        default:
          return;
      }
    } catch (e: any) {
      toast(e?.message || '查询失败', 'danger');
    } finally {
      searchBusyRef.current = false;
    }
  }

  function pick(r: IsoRow) { addRow(r); clearResults(); }

  async function submit() {
    if (!items.length) { toast('请先扫码或搜索加入编号', 'warn'); return; }
    if (!issue) { toast('请选择问题类型', 'warn'); return; }
    setSubmitting(true);
    try {
      const r = await api<{ results: BatchResult[]; inserted: number }>('/api/inspections/batch', {
        method: 'POST',
        body: JSON.stringify({
          category, issue, note: note.trim() || undefined,
          items: items.map(i => i.isolate_no),
          batch_id: batch?.id || undefined, // 有进行中的批次时挂到批次下
        }),
      });
      const bad = r.results.filter(x => !x.ok);
      if (!bad.length) toast(`已统一上报 ${r.inserted} 条异常`, 'warn');
      else toast(`成功 ${r.inserted} 条、失败 ${bad.length} 条：${bad.slice(0, 2).map(b => `${b.code}（${b.error}）`).join('；')}${bad.length > 2 ? '…' : ''}`, 'danger');
      setItems([]); itemsRef.current = []; setIssue(''); setNote(''); clearResults();
      if (batch) void refreshReported(batch.id);
      void load();
    } catch (e: any) {
      toast(e.message || '上报失败', 'danger');
    } finally {
      setSubmitting(false);
    }
  }

  async function resolve(r: Inspection) {
    setResolving(r.id);
    try {
      await api(`/api/inspections/${r.id}/resolve`, { method: 'PATCH' }); // 无 body / 无 content-type
      toast(`已标记解决：${r.isolate_no}`, 'ok');
      void load();
    } catch (e: any) {
      toast(e.message || '操作失败', 'danger');
    } finally {
      setResolving('');
    }
  }

  return (
    <div className="fade-up">
      <PageHeader
        eyebrow="操作员 · 晚疫病菌"
        title="巡检异常"
        subtitle="先开始一个巡检批次，再连续扫 / 输入编号上报异常；提交后批次内其余菌株自动记为「正常」，每次巡检都有迹可循。"
        actions={<a className="btn btn-ghost btn-sm" href="#/operator">← 返回工作台</a>}
      />

      <SectionCard eyebrow="巡检批次" title={batch ? '巡检进行中' : '开始一次巡检'}
        actions={batch && <span className="pill warn">{STATUS_LABEL.open}</span>}>
        {batch ? (
          /* ② 有进行中的批次：横幅 + 提交 / 放弃 */
          <div>
            <div className="toolbar-row">
              <div>
                <div className="label">检查范围</div>
                <div style={{ fontWeight: 600 }}>{scopeLabel(batch)}</div>
              </div>
              <div>
                <div className="label">检查类别</div>
                <div style={{ fontWeight: 600 }}>{catLabel(batch.category)}</div>
              </div>
              <div>
                <div className="label">巡检日期</div>
                <div className="num" style={{ fontWeight: 600 }}>{batch.inspect_date}</div>
              </div>
              <div>
                <div className="label">已上报异常</div>
                <div className="num" style={{ fontWeight: 600 }}>{batch.reported_count ?? 0} 条</div>
              </div>
            </div>
            <div className="muted" style={{ marginTop: 'var(--sp-3)', fontSize: 'var(--fs-sm)' }}>
              巡检中只上报异常菌株；完成「上报异常 → 放回冻存盒」后，到下方「巡检收尾」点「完成巡检」——范围内没有上报异常的菌株会自动记为「正常」。
            </div>
          </div>
        ) : (
          /* ① 无进行中的批次：圈范围 → 开始 */
          <div>
            <div className="muted" style={{ marginBottom: 'var(--sp-3)', fontSize: 'var(--fs-sm)' }}>
              巡检批次 = 一次巡检的完整记录：先圈定这次要检查哪些菌株，巡检中只上报发现的异常；点「完成巡检」后其余菌株自动记为「正常」。
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 'var(--sp-4)' }}>
              <div className="field" title="「全库在存」= 这次把库里有在存冻存管的菌株都查一遍（最常用）；「按存储位置」= 只查某个冰箱 / 层 / 盒里的菌株。">
                <span className="label">检查范围</span>
                <select className="select" value={scopeType} onChange={e => {
                  const t = e.target.value === 'location' ? 'location' : 'all';
                  setScopeType(t);
                  if (t === 'location' && devs.length === 0) {
                    void api<{ rows: LocNode[] }>(`/api/locations${qs({ root: 1, domain: 'isolate' })}`)
                      .then(r => setDevs(r.rows || [])).catch(() => {});
                  }
                }}>
                  <option value="all">全库在存（推荐）</option>
                  <option value="location">按存储位置…</option>
                </select>
                <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4, display: 'block' }}>
                  全库在存 = 库里有在存冻存管的菌株都算这次要查的
                </span>
              </div>
              <div className="field" title="本次巡检主要以什么形式查看菌株，默认是清点冻存管。">
                <span className="label">检查类别</span>
                <select className="select" value={batchCategory} onChange={e => setBatchCategory(e.target.value)}>
                  {CATEGORIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </div>
              <div className="field" title="这次巡检是哪天做的，默认今天；补记历史巡检时改成实际日期。">
                <span className="label">巡检日期</span>
                <input type="date" className="input" value={batchDate} onChange={e => setBatchDate(e.target.value)} />
              </div>
            </div>

            {scopeType === 'location' && (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 'var(--sp-4)', marginTop: 'var(--sp-4)' }}>
                <div className="field" title="只查这台设备（冰箱 / 冰柜）里的菌株。">
                  <span className="label">设备（冰箱 / 冰柜）</span>
                  <select className="select" value={dev} onChange={e => pickDev(e.target.value)}>
                    <option value="">请选择…</option>
                    {devs.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
                  </select>
                </div>
                {levels.length > 0 && (
                  <div className="field" title="只查这一层 / 这一侧；不需要可以留空。">
                    <span className="label">层 / 侧（可选）</span>
                    <select className="select" value={lvl} onChange={e => pickLvl(e.target.value)}>
                      <option value="">全部层</option>
                      {levels.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
                    </select>
                  </div>
                )}
                {boxes.length > 0 && (
                  <div className="field" title="只查这一盒；不需要可以留空。">
                    <span className="label">盒（可选）</span>
                    <select className="select" value={box} onChange={e => pickBox(e.target.value)}>
                      <option value="">全部盒</option>
                      {boxes.map(n => <option key={n.id} value={n.id}>{n.name}</option>)}
                    </select>
                  </div>
                )}
              </div>
            )}

            <div className="toolbar-row" style={{ justifyContent: 'flex-end', marginTop: 'var(--sp-4)' }}>
              <button className="btn btn-primary" disabled={batchBusy} onClick={startBatch}>
                <Play size={16} /> {batchBusy ? '创建中…' : '开始巡检'}
              </button>
            </div>
          </div>
        )}
      </SectionCard>

      <div style={{ marginTop: 'var(--sp-5)' }}>
        <SectionCard eyebrow="上报" title="登记异常（支持批量）"
          actions={batch && <span className="pill ok">记入本次巡检批次</span>}>
          {/* ① 收集编号（双模式，v1.20.13 需求 4）：
              扫码模式 = 纯摄像头弹窗（无输入框、不弹平板输入法），收集后在页面列表确认/修改/删除再统一提交；
              手动模式 = 下面这个输入框（键盘打字或扫码枪打码+回车），两种模式最终都汇入同一个列表 */}
          <div className="toolbar-row" style={{ alignItems: 'flex-end' }}>
            <button className="btn btn-primary" onClick={() => { setScanLog([]); setScanOpen(true); }}>
              <ScanLine size={18} /> 扫码模式
            </button>
            <div className="field" style={{ flex: '1 1 260px', maxWidth: 460 }}>
              <span className="label">手动输入：菌株号 / 条码，回车加入本批（扫码枪可用）</span>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  className="input mono" value={q} placeholder="如 PI-2024-001"
                  onChange={e => setQ(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') submitSearch(); }}
                />
                <button className="btn btn-ghost" onClick={submitSearch} disabled={!q.trim() || searching}>
                  <Search size={16} /> 加入
                </button>
              </div>
            </div>
          </div>

          {(scanQState.pending > 0 || scanQState.active) && (
            <div className="banner-info" role="status" aria-live="polite" style={{ marginTop: 'var(--sp-3)' }}>
              扫码处理中：{scanQState.active ? <span className="mono">{scanQState.active}</span> : '…'}
              {scanQState.pending > 0 ? `；还有 ${scanQState.pending} 条排队中，会按顺序处理，不会丢码` : ''}
            </div>
          )}

          <IsoSearchResults rows={results} searching={searching} onPick={pick} />

          {/* ② 已收集编号（chips，可单个移除 / 一键清空） */}
          {items.length > 0 ? (
            <div className="card" style={{ marginTop: 'var(--sp-3)', padding: 'var(--sp-3) var(--sp-4)' }}>
              <div className="label" style={{ marginBottom: 8 }}>已收集 {items.length} 个编号（重复自动去重）</div>
              <div className="badge-group">
                {items.map(i => (
                  <span key={i.id} className="pill" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 8px 6px 12px' }}>
                    <span className="mono" style={{ fontWeight: 600 }}>{i.isolate_no}</span>
                    <button type="button" title="从本批移除" aria-label={`移除 ${i.isolate_no}`}
                      onClick={() => removeRow(i.id)}
                      style={{ display: 'inline-flex', alignItems: 'center', background: 'transparent', border: 0, color: 'inherit', cursor: 'pointer', padding: 0, lineHeight: 1 }}>
                      <X size={13} />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          ) : (
            <div className="muted" style={{ marginTop: 'var(--sp-3)', fontSize: 'var(--fs-sm)' }}>
              尚未收集编号 — 连续扫码或逐个输入后回车，都会加入同一个列表，最后统一提交。
            </div>
          )}

          {/* ③ 类别 + 问题 + 共用备注 */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 'var(--sp-4)', marginTop: 'var(--sp-4)' }}>
            <div className="field" title="这次发现的异常是在什么检查环节看到的（活化 / 转板 / 冻存管）。">
              <span className="label">检查类别（本批统一）</span>
              {batch ? (
                /* v1.20.13 需求 5：批次进行中自动锁定为开始巡检时选的类别，操作员不可改 */
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 38, flexWrap: 'wrap' }}>
                  <span className="pill ok">{catLabel(batch.category)}</span>
                  <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>自动跟随本次巡检批次，无需选择</span>
                </div>
              ) : (
                <select className="select" value={category} onChange={e => setCategory(e.target.value)}>
                  {CATEGORIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              )}
            </div>
            <div className="field" title="从字典里选一个最接近的现象，不能手写。">
              <span className="label">问题类型（本批统一）</span>
              <select className="select" value={issue} onChange={e => setIssue(e.target.value)}>
                <option value="">请选择…</option>
                {issues.map(i => <option key={i.code} value={i.code}>{i.title_zh}</option>)}
              </select>
            </div>
          </div>

          <div className="field" style={{ marginTop: 'var(--sp-4)' }}>
            <span className="label">备注（可选，对本批每一条生效）</span>
            <input className="input" value={note} onChange={e => setNote(e.target.value)} placeholder="现象描述、孔位等补充信息…" />
          </div>

          {/* ④ 统一提交 */}
          <div className="toolbar-row" style={{ justifyContent: 'flex-end', marginTop: 'var(--sp-5)' }}>
            {items.length > 0 && (
              <button className="btn btn-ghost" disabled={submitting} onClick={clearItems}>清空列表</button>
            )}
            <button className="btn btn-primary" disabled={!items.length || !issue || submitting} onClick={submit}>
              {submitting ? '提交中…' : items.length ? `统一提交 ${items.length} 条异常` : '统一提交'}
            </button>
          </div>
        </SectionCard>
      </div>

      {/* v1.20.13 需求 3：巡检收尾移到上报之后、待办之前——按操作顺序排（报异常 → 放回盒 → 完成巡检），
          「完成巡检 / 放弃巡检」按钮也从批次横幅移到这里 */}
      <div style={{ marginTop: 'var(--sp-5)' }}>
        <SectionCard eyebrow="巡检收尾" title="放回冻存盒并结束巡检"
          actions={pbBoxOpts.length > 0 && <button className="btn btn-ghost btn-sm" onClick={() => void loadPutBack()}>刷新</button>}>
          {pbBoxOpts.length === 0 ? (
            <EmptyState icon={<Boxes size={20} />} title="暂无冻存盒" hint="管理员建好设备和冻存盒后，这里可以把巡检取出的盒子放回去" />
          ) : (
            <>
              <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginBottom: 'var(--sp-4)' }}>
                巡检时取出的冻存盒可以一次放回多个：先选好「放回到」，再勾选 / 扫码收集，最后点「批量放回」；
                也可以切到「连续扫放回」，扫一个立刻放回一个。放回原位置等于重新确认位置；改名、新建设备等请联系管理员。
              </div>

              {/* 模式 + 放回位置 */}
              <div className="toolbar-row" style={{ alignItems: 'flex-end', gap: 'var(--sp-4)', marginBottom: 'var(--sp-4)' }}>
                <div className="field" style={{ flex: '0 0 auto' }}>
                  <span className="label">放回方式</span>
                  <div className="seg" role="tablist" aria-label="放回方式">
                    <button type="button" role="tab" aria-selected={pbMode === 'collect'} className={pbMode === 'collect' ? 'on' : ''}
                      onClick={() => setPbMode('collect')} title="扫 / 勾选多个盒，最后一次性放回">
                      收集后批量放回
                    </button>
                    <button type="button" role="tab" aria-selected={pbMode === 'live'} className={pbMode === 'live' ? 'on' : ''}
                      onClick={() => setPbMode('live')} title="先选放回位置，之后每扫一个盒立刻放回">
                      连续扫放回
                    </button>
                  </div>
                </div>
                <div className="field" style={{ flex: '1 1 280px', minWidth: 230 }} title="所有盒都会放回到这里；批量模式先选它再勾选/扫码，连续模式必须先选它才能扫。">
                  <span className="label">放回到（设备 / 层·侧）{pbMode === 'live' && <span style={{ color: 'var(--accent)' }}> · 连续模式必选</span>}</span>
                  <select className="select" value={pbTarget} onChange={e => setPbTarget(e.target.value)}>
                    <option value="">请选择位置…</option>
                    {pbTargets.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
                  </select>
                </div>
              </div>

              {/* 扫码输入 + 摄像头 */}
              <div className="toolbar-row" style={{ alignItems: 'flex-end' }}>
                <div className="field" style={{ flex: '1 1 320px', minWidth: 240 }}
                  title="扫码枪对准盒上的条码打码后回车；没有条码就直接输入盒名。精确匹配，重复扫码自动去重。">
                  <span className="label">扫码 / 输入盒名或编码，回车{pbMode === 'collect' ? '加入待放回' : '立即放回'}</span>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input className="input mono" value={pbScan} placeholder="扫码枪打码，或输入盒名 / 编码"
                      onChange={e => setPbScan(e.target.value)}
                      onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); submitBoxScan(); } }} />
                    <button className="btn btn-ghost" disabled={!pbScan.trim() || pbBusy} onClick={submitBoxScan}>
                      {pbMode === 'collect' ? <Plus size={16} /> : <ArchiveRestore size={16} />}
                      {pbMode === 'collect' ? '加入' : '放回'}
                    </button>
                    <button className="btn btn-ghost" onClick={() => { setBoxScanLog([]); setBoxScanOpen(true); }}
                      title="用平板 / 手机摄像头连续扫盒标签">
                      <Camera size={16} /> 摄像头
                    </button>
                  </div>
                  <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4, display: 'block' }}>
                    盒上没有条码时，直接扫/输盒名也可以；管理员可在「储存位置」给盒补编码并打印盒标签。
                  </span>
                </div>
              </div>

              {/* 筛选 / 全选 / 已选计数 */}
              <div className="toolbar-row" style={{ margin: 'var(--sp-4) 0 var(--sp-2)' }}>
                <input className="input" style={{ flex: '1 1 200px', maxWidth: 320 }} placeholder="筛选：盒名 / 编码 / 设备"
                  value={pbFilter} onChange={e => setPbFilter(e.target.value)} aria-label="筛选冻存盒" />
                {pbMode === 'collect' ? (
                  <>
                    <button className="btn btn-ghost btn-sm" onClick={toggleAllBoxes} disabled={pbFiltered.length === 0}>
                      {pbAllSelected ? '取消全选' : '全选当前'}
                    </button>
                    <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>已选 {pbSel.size} 个 · 列表共 {pbBoxOpts.length} 个</span>
                  </>
                ) : (
                  <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>
                    {pbTarget ? `扫到盒立即放回到：${pbTargetLabel}` : '请先选放回位置；也可以点列表里单个盒的「放回」'}
                  </span>
                )}
              </div>

              {/* 待放回 chips（批量模式） */}
              {pbMode === 'collect' && pbSel.size > 0 && (
                <div className="card" style={{ padding: 'var(--sp-3) var(--sp-4)', marginBottom: 'var(--sp-2)' }}>
                  <div className="label" style={{ marginBottom: 8 }}>待放回 {pbSel.size} 个（重复扫码自动去重）</div>
                  <div className="badge-group">
                    {[...pbSel].map(id => {
                      const b = pbBoxOpts.find(x => x.id === id);
                      return (
                        <span key={id} className="pill" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '6px 8px 6px 12px' }}>
                          <span className="mono" style={{ fontWeight: 600 }}>{b?.name || id}</span>
                          {b?.code && b.code !== b.name && <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>{b.code}</span>}
                          <button type="button" title="从待放回列表移除" aria-label={`移除 ${b?.name || id}`}
                            onClick={() => toggleBox(id)}
                            style={{ display: 'inline-flex', alignItems: 'center', background: 'transparent', border: 0, color: 'inherit', cursor: 'pointer', padding: 0, lineHeight: 1 }}>
                            <X size={13} />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* 盒列表：按设备分组；批量模式勾选，连续模式逐行放回 */}
              <div className="pick-list" style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)' }}>
                {pbFiltered.length === 0 ? (
                  <div className="muted" style={{ padding: 'var(--sp-4)', fontSize: 'var(--fs-sm)' }}>
                    没有匹配的冻存盒 — 清空筛选或换个关键词；列表为空说明管理员还没建盒。
                  </div>
                ) : pbDevices.map(d => (
                  <div key={d}>
                    <div className="label" style={{ padding: '8px 14px 4px', background: 'var(--surface-2)' }}>{d}</div>
                    {pbFiltered.filter(b => b.device === d).map(b => {
                      const sel = pbSel.has(b.id);
                      return (
                        <div key={b.id} className="pick-row" data-sel={sel ? '1' : '0'}
                          style={{ cursor: pbMode === 'collect' ? 'pointer' : 'default' }}
                          onClick={pbMode === 'collect' ? () => toggleBox(b.id) : undefined}>
                          {pbMode === 'collect' ? (
                            <input type="checkbox" checked={sel} onChange={() => toggleBox(b.id)} onClick={e => e.stopPropagation()}
                              aria-label={`选择 ${b.name}`} style={{ cursor: 'pointer' }} />
                          ) : (
                            <button className="btn btn-ghost btn-sm" disabled={pbBusy || !pbTarget}
                              title={pbTarget ? `放回到 ${pbTargetLabel}` : '请先选择放回位置'}
                              onClick={e => { e.stopPropagation(); void moveBoxes([b.id], true); }}>放回</button>
                          )}
                          <span className="mono" style={{ fontWeight: 600 }}>{b.name}</span>
                          {b.code && b.code !== b.name && <span className="muted mono" style={{ fontSize: 'var(--fs-xs)', whiteSpace: 'nowrap' }}>编码 {b.code}</span>}
                          <span className="pick-meta">当前：{b.current}</span>
                        </div>
                      );
                    })}
                  </div>
                ))}
              </div>

              {/* 连续模式记录 */}
              {pbMode === 'live' && pbMoves.length > 0 && (
                <div className="card" style={{ marginTop: 'var(--sp-3)', padding: 'var(--sp-3) var(--sp-4)' }}>
                  <div className="label" style={{ marginBottom: 6 }}>最近放回（连续扫描记录，新的在上）</div>
                  <div style={{ display: 'grid', gap: 4 }}>
                    {pbMoves.map((m, i) => (
                      <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'baseline', fontSize: 'var(--fs-sm)' }}>
                        <span style={{ color: m.ok ? 'var(--ok)' : 'var(--danger)', fontWeight: 700, flex: '0 0 auto' }}>{m.ok ? '✓' : '✗'}</span>
                        <span className="mono" style={{ fontWeight: 600 }}>{m.name}</span>
                        <span className="muted">{m.note}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 批量放回 */}
              {pbMode === 'collect' && (
                <div className="toolbar-row" style={{ justifyContent: 'space-between', marginTop: 'var(--sp-4)' }}>
                  <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
                    {pbTarget ? `放回到：${pbTargetLabel}` : '还没选放回位置 — 选好后才能批量放回'}
                  </span>
                  <span style={{ display: 'inline-flex', gap: 8, flex: '0 0 auto' }}>
                    {pbSel.size > 0 && (
                      <button className="btn btn-ghost" disabled={pbBusy} onClick={() => setPbSel(new Set())}>清空已选</button>
                    )}
                    <button className="btn btn-primary" disabled={pbBusy || pbSel.size === 0 || !pbTarget}
                      onClick={() => void moveBoxes([...pbSel], false)}>
                      <ArchiveRestore size={16} /> {pbBusy ? '放回中…' : `批量放回 ${pbSel.size} 个`}
                    </button>
                  </span>
                </div>
              )}
            </>
          )}
          {batch && (
            <div className="toolbar-row" style={{ borderTop: '1px solid var(--border)', marginTop: 'var(--sp-4)', paddingTop: 'var(--sp-4)', justifyContent: 'space-between' }}>
              <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
                异常上报完、盒子放回后，点「完成巡检」收尾——范围内未上报异常的菌株会自动记为「正常」。
              </span>
              <span style={{ display: 'inline-flex', gap: 8, flex: '0 0 auto' }}>
                <button className="btn btn-ghost" disabled={batchBusy} onClick={cancelBatch}>
                  <Ban size={16} /> {batchBusy ? '处理中…' : '放弃巡检'}
                </button>
                <button className="btn btn-primary" disabled={batchBusy} onClick={finishBatch}>
                  <CheckCheck size={16} /> {batchBusy ? '提交中…' : '完成巡检（提交）'}
                </button>
              </span>
            </div>
          )}
        </SectionCard>
      </div>

      <div style={{ marginTop: 'var(--sp-5)' }}>
        <SectionCard eyebrow="待办" title={<>未解决异常 {rows.length > 0 && <span className="pill danger">{rows.length}</span>}</>} bleed
          actions={<button className="btn btn-ghost btn-sm" onClick={() => { setLoading(true); void load(); }}>刷新</button>}>
          {loading ? (
            <div style={{ padding: 'var(--sp-5)' }}><SkeletonLines rows={4} /></div>
          ) : rows.length === 0 ? (
            <EmptyState icon={<ShieldCheck size={20} />} title="暂无未解决异常" hint="上报的异常解决后会从此列表移除" />
          ) : (
            <div className="table-scroll" style={{ overflow: 'auto' }}>
              <table className="table">
                <thead><tr><th>菌株号</th><th>类别</th><th>问题</th><th>操作人</th><th className="num">时间</th><th className="ta-r" style={{ width: 100 }}>操作</th></tr></thead>
                <tbody>
                  {rows.map(r => (
                    <tr key={r.id}>
                      <td className="mono" style={{ fontWeight: 600 }}>{r.isolate_no}</td>
                      <td>{catLabel(r.category)}</td>
                      <td>
                        <span className="pill danger">{dictLabel(issues, r.issue)}</span>
                        {r.note && <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4 }}>{r.note}</div>}
                      </td>
                      <td>{r.operator || '—'}</td>
                      <td className="num">{fmtDateTime(r.created_at)}</td>
                      <td className="ta-r">
                        <button className="btn btn-ghost btn-sm" disabled={resolving === r.id} onClick={() => resolve(r)}>
                          {resolving === r.id ? '处理中…' : '标记解决'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </SectionCard>
      </div>

      <div style={{ marginTop: 'var(--sp-5)' }}>
        <SectionCard eyebrow="历史" title="最近巡检批次" bleed
          actions={<button className="btn btn-ghost btn-sm" onClick={() => void loadHist()}>刷新</button>}>
          {hist.length === 0 ? (
            <EmptyState icon={<ClipboardList size={20} />} title="还没有巡检批次"
              hint="点上方「开始巡检」创建第一批：之后每次巡检（含自动补记的正常菌株）都会在这里留一条记录" />
          ) : (
            <div className="table-scroll" style={{ overflow: 'auto' }}>
              <table className="table">
                <thead><tr><th>巡检日期</th><th>范围</th><th>类别</th><th>状态</th><th>汇总</th><th>操作人</th><th className="num">提交时间</th></tr></thead>
                <tbody>
                  {hist.map(b => (
                    <tr key={b.id}>
                      <td className="num">{b.inspect_date}</td>
                      <td>{scopeLabel(b)}</td>
                      <td>{catLabel(b.category)}</td>
                      <td><span className={`pill ${STATUS_PILL[b.status] || ''}`}>{STATUS_LABEL[b.status] || b.status}</span></td>
                      <td>
                        {b.status === 'submitted' && b.summary ? (
                          <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>
                            共查 {b.summary.checked} · 异常 {b.summary.abnormal} · 正常 {b.summary.normal}
                          </span>
                        ) : b.status === 'open' ? (
                          <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>已报异常 {b.reported_count ?? '—'} 条</span>
                        ) : '—'}
                      </td>
                      <td>{b.operator || '—'}</td>
                      <td className="num">{fmtDateTime(b.submitted_at || b.created_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </SectionCard>
      </div>

      <ScanDialog open={scanOpen} onClose={() => setScanOpen(false)} onCode={onScan} title="扫码模式：连续扫码收集编号" noInput log={scanLog}
        pending={scanQState.pending} active={scanQState.active} />
      <ScanDialog open={boxScanOpen} onClose={() => setBoxScanOpen(false)} onCode={handleBoxScan}
        title={pbMode === 'collect' ? '扫码冻存盒：连续扫，加入待放回列表' : '扫码冻存盒：扫一个立即放回'} noInput log={boxScanLog}
        pending={boxScanQState.pending} active={boxScanQState.active} />
    </div>
  );
}
