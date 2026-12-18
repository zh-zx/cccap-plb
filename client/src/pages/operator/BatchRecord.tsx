import { useEffect, useRef, useState } from 'react';
import {
  ScanLine, Search, X, ClipboardList, Sprout, ArrowRightLeft, Snowflake, FlaskConical, AlertTriangle, Plus,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { api, qs } from '../../api';
import { PageHeader, SectionCard, Modal, EmptyState, SkeletonLines, toast } from '../../components/ui';
import { ScanDialog, useUsbScan, type ScanLogEntry } from '../../components/Scan';
import { ScanCandidateModal, type ScanCandidate } from '../../components/ScanCandidateModal';
import { lookupBoxes, boxDisplayName, boxSummary, type BoxLookupRow, type BoxTrailNode } from '../../boxLookup';
import {
  useDict, useIsolateSearch, IsoSearchResults, dictLabel,
  type IsoRow, type DictItem,
} from './shared';
import { localToday as today } from '../../time';
import { createScanQueue, type ScanQueue, type ScanQueueState } from '../../scan/queue';
import {
  resolveScanCode, type ScanLookup, type ScanResolution,
  type IsoRow as ScanIsoRow, type BoxRow as ScanBoxRow,
} from '../../scan/resolve';
import {
  createBatchState, batchAddItem, batchRemoveItem, batchPendingNew,
  batchBeginSubmit, batchApplyResponse, batchApplyFailure,
  type BatchState, type SubmitInput, type SubmitOutcome,
} from '../../scan/batchSubmit';

// 地址栏 ?type=activate|plate|tube|… → 预选操作类型
function hashOpType() {
  const i = location.hash.indexOf('?');
  if (i < 0) return '';
  return (new URLSearchParams(location.hash.slice(i + 1)).get('type') || '').trim();
}

const OP_ICON: Record<string, LucideIcon> = {
  activate: Sprout, plate: ArrowRightLeft, tube: Snowflake, discard: AlertTriangle, medium: FlaskConical,
};
// 存量库 code_value 默认把 discard 写为「淘汰/丢弃」；前台改以非删除口径展示（若管理员在字典里改过别的名称则尊重原值）
const opTypeTitle = (items: DictItem[], code: string) => {
  const raw = dictLabel(items, code);
  return code === 'discard' && raw === '淘汰/丢弃' ? '状态标记 / 停保' : raw;
};

// 冻存盒选项（v1.30.6）：带编码/路径/余孔，供下拉、筛选和扫码匹配使用
// v1.30.7：盒列表改服务端搜索/分页（q/limit/offset），扫码走服务端精确优先
type BoxOption = { id: string; name: string; code: string; device: string; level: string; path: string; totalSlots: number; occupied: number; trail?: BoxTrailNode[] };
type RawBox = { id: string; name?: string; code?: string; device?: string; level?: string | null; path?: string; totalSlots?: number; occupied?: number; trail?: BoxTrailNode[] };
const mapBox = (b: RawBox): BoxOption => ({
  id: b.id,
  name: b.name || b.code || b.id,
  code: b.code || '',
  device: b.device || '',
  level: b.level || '',
  path: b.path || [b.device, b.level, b.name].filter(Boolean).join(' / '),
  totalSlots: b.totalSlots || 0,
  occupied: b.occupied || 0,
  trail: b.trail,
});
const mapLookupBox = (b: BoxLookupRow): BoxOption => mapBox(b);
const boxLabelText = (b: BoxOption) => `${b.path || b.name}${b.code ? ` · 编码 ${b.code}` : ''}${b.totalSlots ? `（余 ${Math.max(0, b.totalSlots - b.occupied)} 孔）` : '（未设容量）'}`;
const boxShortText = (b: { id: string; name?: string; code?: string }) => {
  const nm = boxDisplayName(b);
  return `${nm}${b.code && b.code !== nm ? `（编码 ${b.code}）` : ''}`;
};
const BOX_PAGE_SIZE = 100;
const boxesTotalHint = (shown: number, total: number) =>
  total > BOX_PAGE_SIZE ? `已显示 ${shown} / 共 ${total} 个冻存盒（输入关键字可从全部盒中查找）` : '';
type PickItem = { c: ScanCandidate; pick: () => void };
type WorkRecord = { id: string; op_date: string; op_type: string; count: number; operator: string };
type WorkRecordResp = {
  id: string;
  count: number;
  requested?: number;
  tubesPlaced?: number;
  statusRestored?: number;
  statusRestoreSkipped?: number;
  discardSkipped?: number;
  unplaced?: Array<{ id: string; isolate_no?: string }>;
  processedIds?: string[];
};

export default function BatchRecord() {
  const opTypes = useDict('op_type');
  const media = useDict('medium');
  const cultureMedia = useDict('culture_medium'); // 转板/转接培养基的预设培养基（管理员字典可编辑）
  const { q, setQ, results, searching, search, clearResults, scanOpen, setScanOpen } = useIsolateSearch();
  const [opType, setOpType] = useState(() => hashOpType() || 'activate');
  const [date, setDate] = useState(today());
  const [medium, setMedium] = useState('');
  const [boxId, setBoxId] = useState('');
  const [discardStatus, setDiscardStatus] = useState('长势不良');
  const [note, setNote] = useState('');
  const [boxes, setBoxes] = useState<BoxOption[]>([]);
  const [boxTotal, setBoxTotal] = useState(0);
  const [boxesLoading, setBoxesLoading] = useState(false);
  const [boxesMore, setBoxesMore] = useState(false);
  const [boxesErr, setBoxesErr] = useState('');
  const [boxFilter, setBoxFilter] = useState('');
  const [selectedBox, setSelectedBox] = useState<BoxOption | null>(null);
  const boxSeqRef = useRef(0);
  const [boxScanOpen, setBoxScanOpen] = useState(false);
  const [boxScanLog, setBoxScanLog] = useState<ScanLogEntry[]>([]);
  // 候选核对弹窗（v1.30.7）：精确冲突 / 同时命中菌株与盒 / 模糊多候选 一律人工点选
  const [pickOpen, setPickOpen] = useState(false);
  const [pickTitle, setPickTitle] = useState('');
  const [pickHint, setPickHint] = useState('');
  const [pickItems, setPickItems] = useState<PickItem[]>([]);
  // 转冻存管时「在这里直接新建冻存盒」（v1.30.6 #3）：操作员也能建，建完自动选中
  const [newBoxOpen, setNewBoxOpen] = useState(false);
  const [newBoxForm, setNewBoxForm] = useState({ parent_id: '', name: '', code: '', rows: '9', cols: '9' });
  const [newBoxBusy, setNewBoxBusy] = useState(false);
  const [locOpts, setLocOpts] = useState<{ id: string; label: string }[]>([]);
  const [locErr, setLocErr] = useState('');
  // S4（v1.30.9）：已选列表由提交状态机持有；每次提交保存独立快照，
  // 响应只移除 server 实际处理的 processedIds，提交期间新增的菌株始终保留到下次提交。
  const [batch, setBatch] = useState<BatchState<IsoRow>>(() => createBatchState<IsoRow>());
  const batchRef = useRef<BatchState<IsoRow>>(batch);
  const applyBatch = (next: BatchState<IsoRow>) => { batchRef.current = next; setBatch(next); };
  const selected = batch.items;
  const submitting = batch.submitting;
  const pendingNew = batchPendingNew(batch);
  const [searchBusy, setSearchBusy] = useState(false);
  const [recent, setRecent] = useState<WorkRecord[]>([]);
  const [recentLoading, setRecentLoading] = useState(true);
  const [scanLog, setScanLog] = useState<ScanLogEntry[]>([]); // 弹窗内回显：这支扫上没有（v1.20.13 需求 2）
  const pushScanLog = (code: string, ok: boolean, note?: string) =>
    setScanLog(l => [{ code, ok, note }, ...l].slice(0, 30));
  const pushBoxScanLog = (code: string, ok: boolean, note?: string) =>
    setBoxScanLog(l => [{ code, ok, note }, ...l].slice(0, 30));

  // S1（v1.30.9）：扫码入队顺序处理（忙时排队而不是丢弃），同码 2.5 秒防抖；
  // 候选核对弹窗打开时暂停队列，关闭/点选后恢复；每个码都有明确日志/提示。
  const [scanQState, setScanQState] = useState<ScanQueueState>({ pending: 0, active: null });
  const [boxScanQState, setBoxScanQState] = useState<ScanQueueState>({ pending: 0, active: null });
  const scanHandlerRef = useRef<(code: string) => Promise<void>>(async () => {});
  const boxScanHandlerRef = useRef<(code: string) => Promise<void>>(async () => {});
  const [scanQueue] = useState<ScanQueue<void>>(() => createScanQueue<void>({
    dedupeMs: 2500,
    handle: (code) => scanHandlerRef.current(code),
    onError: (code, err) => {
      const note = (err as any)?.message || '查询失败，请稍后重试';
      setScanLog(l => [{ code, ok: false, note }, ...l].slice(0, 30));
      toast(note, 'danger');
    },
  }));
  const [boxScanQueue] = useState<ScanQueue<void>>(() => createScanQueue<void>({
    dedupeMs: 2500,
    handle: (code) => boxScanHandlerRef.current(code),
    onError: (code, err) => {
      const note = (err as any)?.message || '查盒失败，请稍后重试';
      setBoxScanLog(l => [{ code, ok: false, note }, ...l].slice(0, 30));
      toast(note, 'danger');
    },
  }));
  useEffect(() => scanQueue.subscribe(setScanQState), [scanQueue]);
  useEffect(() => boxScanQueue.subscribe(setBoxScanQState), [boxScanQueue]);

  // 字典加载后校正预选值（防止地址栏带入无效 code）
  useEffect(() => {
    if (opTypes.length && !opTypes.some((i: DictItem) => i.code === opType)) setOpType(opTypes[0].code);
  }, [opTypes]);

  // 页面停留期间地址栏 ?type= 变化时同步操作类型
  useEffect(() => {
    const h = () => { const t = hashOpType(); if (t) setOpType(t); };
    window.addEventListener('hashchange', h);
    return () => window.removeEventListener('hashchange', h);
  }, []);

  // 转冻存管时才需要“目标冻存盒”：v1.30.6 改用 /api/storage/boxes（带盒编码、设备/层路径、余孔），
  // 可筛选、可刷新、可扫码选盒、可当场新建冻存盒（旧实现只拉一次 overview 且不含编码）
  // v1.30.7：服务端搜索（q）+ 分页（limit/offset），不再把本地过滤当作唯一来源
  async function fetchBoxesPage(offset: number, term: string): Promise<{ rows: BoxOption[]; total: number }> {
    const r = await api<{ rows?: RawBox[]; total?: number }>(
      '/api/storage/boxes' + qs({ domain: 'isolate', q: term, limit: BOX_PAGE_SIZE, offset }),
    );
    const rows = (r.rows || []).map(mapBox);
    return { rows, total: typeof r.total === 'number' ? r.total : rows.length };
  }
  async function loadBoxes(silent = false) {
    const my = ++boxSeqRef.current;
    if (!silent) setBoxesLoading(true);
    setBoxesErr('');
    try {
      const r = await fetchBoxesPage(0, boxFilter.trim());
      if (my !== boxSeqRef.current) return;
      setBoxes(r.rows);
      setBoxTotal(r.total);
    } catch (e: any) {
      if (my !== boxSeqRef.current) return;
      setBoxesErr(e?.message || '冻存盒列表加载失败');
    } finally {
      if (my === boxSeqRef.current && !silent) setBoxesLoading(false);
    }
  }
  async function loadMoreBoxes() {
    if (boxesMore || boxesLoading) return;
    const my = boxSeqRef.current;
    setBoxesMore(true);
    setBoxesErr('');
    try {
      const r = await fetchBoxesPage(boxes.length, boxFilter.trim());
      if (my !== boxSeqRef.current) return;
      setBoxes(prev => {
        const seen = new Set(prev.map(b => b.id));
        return [...prev, ...r.rows.filter(b => !seen.has(b.id))];
      });
      setBoxTotal(r.total);
    } catch (e: any) {
      setBoxesErr(e?.message || '加载更多冻存盒失败');
    } finally {
      setBoxesMore(false);
    }
  }
  useEffect(() => {
    if (opType !== 'tube') return;
    const t = window.setTimeout(() => { void loadBoxes(); }, boxFilter.trim() ? 250 : 0);
    return () => window.clearTimeout(t);
    // loadBoxes 依赖 boxFilter；此处按输入防抖即可
  }, [opType, boxFilter]);
  // 已选中的盒子即使不在当前筛选/分页结果里也要保持显示在“已选”提示中
  useEffect(() => {
    if (!boxId) { setSelectedBox(null); return; }
    const hit = boxes.find(b => b.id === boxId);
    if (hit) setSelectedBox(hit);
  }, [boxes, boxId]);
  const boxOptions = selectedBox && !boxes.some(b => b.id === boxId) ? [selectedBox, ...boxes] : boxes;

  function toBoxOption(b: BoxLookupRow | BoxOption): BoxOption {
    const o = b as BoxOption;
    return {
      id: b.id,
      name: boxDisplayName(b),
      code: b.code || '',
      device: o.device || '',
      level: o.level || '',
      path: b.path || '',
      totalSlots: b.totalSlots || 0,
      occupied: b.occupied || 0,
      trail: b.trail,
    };
  }
  function pickBox(hit: BoxLookupRow | BoxOption, how: string) {
    const opt = toBoxOption(hit);
    setBoxId(opt.id);
    setSelectedBox(opt);
    setBoxFilter('');
    toast(`${how}：${boxShortText(opt)}`, 'ok');
  }
  function onSelectBox(id: string) {
    setBoxId(id);
    if (!id) { setSelectedBox(null); return; }
    const hit = boxes.find(b => b.id === id) || (selectedBox && selectedBox.id === id ? selectedBox : null);
    if (hit) setSelectedBox(hit);
  }
  function openCandidates(title: string, hint: string, items: PickItem[]) {
    // 候选核对弹窗打开期间暂停扫码队列，避免连续扫码在人工核对前继续处理
    scanQueue.pause();
    boxScanQueue.pause();
    setPickTitle(title);
    setPickHint(hint);
    setPickItems(items);
    setPickOpen(true);
  }
  function closeCandidates() {
    setPickOpen(false);
    scanQueue.resume();
    boxScanQueue.resume();
  }
  async function handleBoxScan(raw: string) {
    const code = (raw || '').trim();
    if (!code) return;
    const pushLog = (ok: boolean, note: string) => pushBoxScanLog(code, ok, note);
    if (opType !== 'tube') {
      const note = '当前操作不是「转冻存管」，不能选冻存盒';
      pushLog(false, note);
      toast(`${note}；请先切换到转冻存管操作`, 'danger');
      return;
    }
    try {
      // 1) 服务端精确匹配（编码或盒名完全一致，大小写不敏感）
      const ex = await lookupBoxes({ domain: 'isolate', exactTerm: code, limit: 20 });
      const makeItems = (rows: BoxLookupRow[]): PickItem[] => rows.map(hit => ({
        c: {
          key: `box:${hit.id}`,
          kindLabel: '冻存盒',
          title: boxDisplayName(hit),
          subtitle: boxSummary(hit),
        },
        pick: () => {
          pickBox(hit, '已选冻存盒');
          pushLog(true, `已选冻存盒：${boxShortText(hit)}`);
        },
      }));
      if (ex.rows.length === 1) {
        const hit = ex.rows[0];
        pickBox(hit, '已选冻存盒');
        pushLog(true, `已选冻存盒：${boxShortText(hit)}`);
        setBoxScanOpen(false);
        return;
      }
      if (ex.rows.length > 1) {
        pushLog(false, `命中 ${ex.rows.length} 个同名/同码冻存盒，请核对后点选`);
        openCandidates(
          `扫到「${code}」：有 ${ex.total} 个冻存盒的编码或名称与它完全一致`,
          `可能历史数据里有重复编码/同名盒，系统不会自动选；请核对名称、编码和位置后点选。`,
          makeItems(ex.rows),
        );
        setBoxScanOpen(false);
        return;
      }
      // 2) 精确 0 条 → 服务端模糊候选（一律人工核对）
      const fz = await lookupBoxes({ domain: 'isolate', q: code, limit: 20 });
      if (fz.rows.length === 0) {
        const note = '未找到匹配冻存盒（可点「新建冻存盒」先建）';
        pushLog(false, note);
        toast(note, 'danger');
        return;
      }
      pushLog(false, `不完全匹配：${fz.rows.length} 个冻存盒候选，请核对后点选`);
      const moreHint = fz.total > fz.rows.length ? `（共 ${fz.total} 条，仅显示前 ${fz.rows.length} 条，可输入更完整的编码缩小范围）` : '';
      openCandidates(
        `扫到「${code}」：没有完全一致的盒编码/盒名`,
        `以下是模糊匹配到的 ${fz.total} 个冻存盒${moreHint}，系统不会自动选中；请核对名称、编码和位置后点选。`,
        makeItems(fz.rows),
      );
      setBoxScanOpen(false);
    } catch (e: any) {
      const note = e?.message || '查盒失败，请稍后重试';
      pushLog(false, note);
      toast(note, 'danger');
    }
  }
  boxScanHandlerRef.current = handleBoxScan;

  // 打开「新建冻存盒」弹窗：拉取菌域设备/层作为「所属位置」下拉
  async function openNewBox() {
    setNewBoxOpen(true);
    setLocErr('');
    setLocOpts([]);
    setNewBoxForm({ parent_id: '', name: '', code: '', rows: '9', cols: '9' });
    try {
      const r = await api<{ rows: any[] }>('/api/locations?kind=device,level&domain=isolate');
      const rows = r.rows || [];
      const opts: { id: string; label: string }[] = [];
      for (const d of rows.filter(x => x.kind === 'device')) {
        opts.push({ id: d.id, label: d.name || d.code || '设备' });
        for (const l of rows.filter(x => x.kind === 'level' && x.parent_id === d.id)) opts.push({ id: l.id, label: `　└ ${l.name || l.code}` });
      }
      setLocOpts(opts);
      if (!opts.length) setLocErr('还没有设备/层位置：请先让管理员在「储存位置」里新建设备（如 摇床1 / 冰箱1）');
      else setNewBoxForm(f => ({ ...f, parent_id: opts[0].id }));
    } catch (e: any) {
      setLocErr(e?.message || '设备/层列表加载失败');
    }
  }
  async function createBox() {
    const name = newBoxForm.name.trim();
    const code = newBoxForm.code.trim() || name;
    const rows = Number(newBoxForm.rows), cols = Number(newBoxForm.cols);
    if (!newBoxForm.parent_id) { toast('请选择所属位置（设备或层/侧）', 'warn'); return; }
    if (!name) { toast('请填写冻存盒名称（建议就是盒上写的编号）', 'warn'); return; }
    if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || rows > 26 || cols < 1 || cols > 60) {
      toast('行数/列数要填正整数：常见 9×9、10×10、8×12（行 1–26，列 1–60）', 'warn'); return;
    }
    setNewBoxBusy(true);
    try {
      const r = await api<{ id: string; generated: number }>('/api/locations', {
        method: 'POST',
        body: JSON.stringify({ kind: 'box', name, code, parent_id: newBoxForm.parent_id, meta: { rows, cols } }),
      });
      // 直接按 id 拉回刚建的盒（不受当前筛选/分页影响），再刷新列表
      let created: BoxOption | null = null;
      try {
        const got = await api<{ rows?: RawBox[] }>('/api/storage/boxes' + qs({ domain: 'isolate', ids: r.id, limit: 5 }));
        const row = (got.rows || []).find(b => b.id === r.id);
        if (row) created = mapBox(row);
      } catch { /* 回读失败用下面的兜底信息 */ }
      if (!created) {
        created = { id: r.id, name, code, device: '', level: '', path: name, totalSlots: rows * cols, occupied: 0 };
      }
      setBoxId(r.id);
      setSelectedBox(created);
      setBoxFilter('');
      setNewBoxOpen(false);
      toast(`已新建冻存盒「${name}」（生成 ${r.generated} 个孔位），已自动选中`, 'ok');
      void loadBoxes(true);
    } catch (e: any) {
      toast(e?.message || '新建冻存盒失败', 'danger');
    } finally {
      setNewBoxBusy(false);
    }
  }

  async function loadRecent() {
    try {
      const r = await api<{ rows: WorkRecord[] }>('/api/work-records?limit=20');
      setRecent(r.rows || []);
    } catch { /* 空态 */ } finally { setRecentLoading(false); }
  }
  useEffect(() => { void loadRecent(); }, []);

  function add(r: IsoRow, notify = false) {
    // 用 ref 同步去重：连续扫码时在同一渲染帧内也能正确累加；提交期间新增的项保留到下一次提交
    const res = batchAddItem(batchRef.current, r);
    if (!res.added) {
      toast(`${r.isolate_no} 已在列表中`, 'info');
      clearResults();
      return;
    }
    applyBatch(res.state);
    if (notify) toast(`已添加 ${r.isolate_no}`, 'ok');
    clearResults();
  }

  function remove(id: string) {
    applyBatch(batchRemoveItem(batchRef.current, id));
  }

  const isoSubtitle = (r: ScanIsoRow) =>
    [r.country, r.last_activation_date ? `最近活化 ${r.last_activation_date}` : ''].filter(Boolean).join(' · ') || '无更多信息';

  // S2（v1.30.9）：三入口（扫码 / 搜索框回车 / 搜索按钮）共用 resolveScanCode：
  // 精确命中菌株与冻存盒同时校验；冲突、模糊、查询失败一律不自动添加。
  function makeScanLookup(): ScanLookup {
    return {
      exactIsolates: async (code) =>
        (await api<{ rows?: ScanIsoRow[] }>('/api/isolates' + qs({ q: code, exact: 1, limit: 10 }))).rows || [],
      exactBoxes: async (code) =>
        ((await lookupBoxes({ domain: 'isolate', exactTerm: code, limit: 20 })).rows || []) as unknown as ScanBoxRow[],
      fuzzyIsolates: async (code) =>
        (await api<{ rows?: ScanIsoRow[] }>('/api/isolates' + qs({ q: code, limit: 10 }))).rows || [],
      fuzzyBoxes: async (code) =>
        ((await lookupBoxes({ domain: 'isolate', q: code, limit: 20 })).rows || []) as unknown as ScanBoxRow[],
    };
  }

  function handleResolution(rawCode: string, res: ScanResolution, canPickBox: boolean, opts?: { fromSearch?: boolean }) {
    const code = rawCode.trim();
    const asBox = (b: ScanBoxRow) => b as unknown as BoxLookupRow;
    const isoPick = (r: ScanIsoRow): PickItem => {
      const iso = r as IsoRow;
      return {
        c: { key: `iso:${iso.id}`, kindLabel: '菌株', title: iso.isolate_no, subtitle: isoSubtitle(iso) },
        pick: () => {
          const dup = batchRef.current.items.some(x => x.id === iso.id);
          pushScanLog(code, true, dup ? `${iso.isolate_no}（已在列表）` : iso.isolate_no);
          add(iso, true);
        },
      };
    };
    const boxPick = (raw: ScanBoxRow): PickItem => {
      const b = asBox(raw);
      return {
        c: {
          key: `box:${b.id}`,
          kindLabel: '冻存盒',
          title: boxDisplayName(b),
          subtitle: boxSummary(b),
          note: canPickBox ? undefined : '当前操作不是「转冻存管」，不能选盒',
          disabled: !canPickBox,
        },
        pick: () => {
          pickBox(b, '识别为冻存盒，已选中');
          pushScanLog(code, true, `识别为冻存盒：${boxShortText(b)}`);
        },
      };
    };
    switch (res.kind) {
      case 'add-isolate': {
        const iso = res.isolate as IsoRow;
        const dup = batchRef.current.items.some(x => x.id === iso.id);
        pushScanLog(code, true, dup ? `${iso.isolate_no}（已在列表）` : iso.isolate_no);
        add(iso, true);
        return;
      }
      case 'pick-box': {
        const b = asBox(res.box);
        pickBox(b, '识别为冻存盒，已选中');
        pushScanLog(code, true, `识别为冻存盒：${boxShortText(b)}`);
        return;
      }
      case 'box-not-selectable': {
        const b = asBox(res.box);
        const note = `扫到的是冻存盒「${boxShortText(b)}」：当前操作不是「转冻存管」，不能选盒`;
        pushScanLog(code, false, note);
        toast(`${note}；请确认是否扫错码，或切换到转冻存管后再扫`, 'danger');
        return;
      }
      case 'ambiguous': {
        const isoItems = res.isolates.map(isoPick);
        const boxItems = res.boxes.map(boxPick);
        let hint = '编码/名称完全一致，请核对后点选。';
        if (res.reason === 'both') {
          hint = '这个码与菌株号和冻存盒编码/名称完全一致（既有菌株又有冻存盒），系统不会自动选；请核对名称、编码和位置后点选。';
        } else if (res.reason === 'multi-box') {
          hint = `有 ${res.boxes.length} 个冻存盒的编码或名称与「${code}」完全一致（可能历史数据重复），系统不会自动选；请核对名称、编码和位置后点选。`;
        } else {
          hint = `有 ${res.isolates.length} 个菌株号与「${code}」完全一致（可能历史数据重复），系统不会自动选；请核对后点选。`;
        }
        const extra = res.reason === 'both'
          ? `菌株 ${res.isolates.length} 个 + 冻存盒 ${res.boxes.length} 个`
          : `${isoItems.length + boxItems.length} 个`;
        pushScanLog(code, false, `命中冲突/多个对象（${extra}），请核对后点选`);
        openCandidates(`扫到「${code}」：命中多个 / 冲突对象，请核对`, hint, [...isoItems, ...boxItems]);
        setScanOpen(false);
        if (!opts?.fromSearch) toast(`「${code}」命中冲突/多个对象，已弹出核对列表，请点选`, 'warn');
        return;
      }
      case 'fuzzy': {
        if (opts?.fromSearch) {
          void search(code);
          pushScanLog(code, false, `不完全匹配：${res.isolates.length + res.boxes.length} 条候选，请核对后点选`);
          toast(`没有完全一致的菌株号「${code}」：下方是模糊匹配结果，请核对后点选`, 'warn');
          return;
        }
        const n = res.isolates.length + res.boxes.length;
        const hint = `没有完全一致的菌株号或冻存盒编码/盒名，以下是模糊匹配到的 ${res.isolates.length} 条菌株、${res.boxes.length} 个冻存盒；系统不会自动选中，请核对后点选。`;
        pushScanLog(code, false, `不完全匹配：${n} 条候选，请核对后点选`);
        openCandidates(
          `扫到「${code}」：没有完全匹配的对象，请核对`,
          hint,
          [...res.isolates.map(isoPick), ...res.boxes.map(boxPick)],
        );
        setScanOpen(false);
        return;
      }
      case 'not-found': {
        const note = `未找到匹配菌株${canPickBox ? '或冻存盒' : ''}`;
        pushScanLog(code, false, note);
        toast(`${note}：${code}`, 'danger');
        return;
      }
      case 'error': {
        pushScanLog(code, false, res.message);
        toast(res.message || '查询失败，请稍后重试', 'danger');
        return;
      }
    }
  }

  async function processScanCode(raw: string) {
    const code = (raw || '').trim();
    if (!code) return;
    const canPickBox = opType === 'tube';
    const res = await resolveScanCode(code, makeScanLookup(), { canPickBox });
    handleResolution(code, res, canPickBox);
  }
  scanHandlerRef.current = processScanCode;

  // 弹窗开着也监听：扫码窗内无输入框（不弹平板输入法），扫码枪靠全局键盘监听；
  // 盒扫码弹窗开着时把键盘/扫码枪交给盒匹配，避免把盒码当菌株扫；候选核对弹窗打开时暂停扫码
  useUsbScan((c) => { scanQueue.enqueue(c); }, !boxScanOpen && !pickOpen);
  useUsbScan((c) => { boxScanQueue.enqueue(c); }, boxScanOpen && !pickOpen);

  async function submitSearch() {
    const term = q.trim();
    if (!term || searchBusy) return;
    setSearchBusy(true);
    try {
      const canPickBox = opType === 'tube';
      const res = await resolveScanCode(term, makeScanLookup(), { canPickBox });
      handleResolution(term, res, canPickBox, { fromSearch: true });
    } finally {
      setSearchBusy(false);
    }
  }

  function newRequestId() {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    } catch { /* fallback below */ }
    return `wr-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function reportOutcome(outcome: SubmitOutcome<IsoRow>, usedInput: SubmitInput, status: number, body: any) {
    const addedHint = outcome.addedIdsKept.length > 0
      ? `；提交期间新增的 ${outcome.addedIdsKept.length} 株已保留在列表，将随下次提交`
      : '';
    if (outcome.kind === 'success') {
      const placed = body?.tubesPlaced ?? 0;
      const restoredHint = body?.statusRestored ? `（${body.statusRestored} 株自动恢复在保）` : '';
      const skippedHint = body?.statusRestoreSkipped ? `（其中 ${body.statusRestoreSkipped} 株补录日期早于已有记录，只留历史留痕——不占孔位、不推时钟、当前状态不变）` : '';
      const discardSkipHint = body?.discardSkipped ? `（其中 ${body.discardSkipped} 株停保日期早于之后已有的作业，只留历史、当前状态不变）` : '';
      const count = typeof body?.count === 'number' ? body.count : outcome.removedIds.length;
      toast(
        usedInput.op_type === 'discard'
          ? `已留痕更新 ${count - (body?.discardSkipped || 0)} 株状态为「${usedInput.discard_status || discardStatus}」（历史记录完整保留）${discardSkipHint}${addedHint}`
          : `已记录 ${count} 株（放管 ${placed}）${restoredHint}${skippedHint}${addedHint}`,
        'ok',
      );
      setNote('');
      clearResults();
      return;
    }
    if (outcome.kind === 'partial') {
      const unplaced = Array.isArray(body?.unplaced) ? body.unplaced : [];
      const unplacedN = outcome.keptUnplacedIds.length || unplaced.length;
      if (status >= 200 && status < 300 && unplacedN > 0) {
        const placed = body?.tubesPlaced ?? 0;
        const restoredHint = body?.statusRestored ? `（${body.statusRestored} 株自动恢复在保）` : '';
        const skippedHint = body?.statusRestoreSkipped ? `（其中 ${body.statusRestoreSkipped} 株补录日期早于已有记录，只留历史留痕——不占孔位、不推时钟、当前状态不变）` : '';
        setBoxId('');
        setSelectedBox(null);
        toast(`已放管 ${placed} 株${restoredHint}${skippedHint}；剩余 ${unplacedN} 株因盒满未入库，已保留在列表中，换个空盒直接再提交即可${addedHint}`, 'warn');
      } else if (status === 409 && outcome.removedIds.length === 0) {
        toast(`${outcome.message || '冻存盒已满，无法放管'}；列表已保留，请换有空位的盒后重试${addedHint}`, 'danger');
      } else {
        const keptHint = unplacedN ? `，${unplacedN} 株未入库已保留在列表中` : '';
        toast(`${outcome.message || '提交部分成功'}${keptHint}${addedHint}`, 'warn');
      }
      clearResults();
      return;
    }
    if (outcome.uncertain) {
      toast(`${outcome.message || '提交结果未确认'}：列表已全部保留，请先核对「近期工作记录」后再重试（重试会沿用原提交编号，不会重复登记）`, 'danger');
    } else {
      toast(`${outcome.message || '提交失败'}；列表已保留，请修正后重试`, 'danger');
    }
  }

  async function submit() {
    const input: SubmitInput = {
      op_type: opType,
      op_date: date,
      isolate_ids: [],
      note: note.trim() || undefined,
      medium: medium || undefined,
      box_id: opType === 'tube' && boxId ? boxId : undefined,
      discard_status: opType === 'discard' ? discardStatus : undefined,
    };
    const begin = batchBeginSubmit(batchRef.current, { input, newRequestId });
    if (!begin.ok) {
      if (begin.reason === 'empty') toast('请先添加菌株', 'warn');
      return;
    }
    const request = begin.request;
    const requestId = request.requestId;
    applyBatch(begin.state);
    if (request.reusedKey) toast('将沿用上一次未确认提交的编号重试，不会重复登记', 'info');
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => ctrl.abort(), 30000);
    let settled = false;
    try {
      const r = await api<WorkRecordResp>('/api/work-records', {
        method: 'POST',
        body: JSON.stringify({ ...request.input, client_request_id: requestId }),
        signal: ctrl.signal,
      });
      if (!settled) {
        settled = true;
        const { state: nextState, outcome } = batchApplyResponse(batchRef.current, requestId, 200, r);
        applyBatch(nextState);
        reportOutcome(outcome, request.input, 200, r);
      }
    } catch (e: any) {
      if (!settled) {
        settled = true;
        const status = typeof e?.status === 'number' ? e.status : 0;
        if (status > 0) {
          // v1.30.2（P2-08）：满盒 409 视为「部分成功」；这里只移除 server 返回的 processedIds，
          // 未入库项与提交期间新增项都保留在列表里，换个有空位的盒直接再提交即可。
          const body = e?.body ?? { error: e?.message || '提交失败' };
          const { state: nextState, outcome } = batchApplyResponse(batchRef.current, requestId, status, body);
          applyBatch(nextState);
          reportOutcome(outcome, request.input, status, body);
        } else {
          const aborted = e?.name === 'AbortError';
          const { state: nextState, outcome } = batchApplyFailure(batchRef.current, requestId, {
            message: aborted ? '提交超时，结果未确认' : (e?.message || '网络异常，提交结果未确认'),
          });
          applyBatch(nextState);
          reportOutcome(outcome, request.input, 0, null);
        }
      }
    } finally {
      window.clearTimeout(timer);
      void loadRecent();
    }
  }

  const OpIcon = OP_ICON[opType] || FlaskConical;

  return (
    <div className="fade-up">
      <PageHeader
        eyebrow="操作员 · 晚疫病菌"
        title="批量录入"
        subtitle="做完实验后一次记录：选操作、连续扫码或搜索加多株，提交即可生成工作记录与每株履历。"
        actions={<a className="btn btn-ghost btn-sm" href="#/operator">← 返回工作台</a>}
      />

      <SectionCard
        eyebrow="本次操作"
        title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><OpIcon size={18} />{opTypeTitle(opTypes, opType)}</span>}
        actions={
          <span className="badge-group">
            <span className={`pill${selected.length ? ' ok' : ''}`}>已选 {selected.length} 株</span>
            {submitting && batch.active && (
              <span className="pill warn">提交中：本次 {batch.active.snapshotIds.length} 株</span>
            )}
            {submitting && pendingNew.length > 0 && (
              <span className="pill info">期间新增 {pendingNew.length} 株（保留下次提交）</span>
            )}
          </span>
        }
      >
        <div className="grid-auto">
          <div className="field">
            <span className="label">操作类型</span>
            <select className="select" value={opType} onChange={e => setOpType(e.target.value)}>
              {opTypes.map(i => <option key={i.code} value={i.code}>{opTypeTitle(opTypes, i.code)}</option>)}
            </select>
          </div>
          <div className="field">
            <span className="label">操作日期</span>
            <input className="input" type="date" value={date} onChange={e => setDate(e.target.value)} />
          </div>
          {opType === 'discard' ? (
            <div className="field">
              <span className="label">标记保藏状态（留痕不删数据）</span>
              <select className="select" value={discardStatus} onChange={e => setDiscardStatus(e.target.value)}>
                <option value="长势不良">长势不良（继续观察，保留现有冻存管）</option>
                <option value="失活">失活（留档进入待补引清单，释放旧孔位）</option>
                <option value="丢失">丢失（留档进入待补引清单，释放旧孔位）</option>
                <option value="污染停保">污染停保（留档进入待补引清单，释放旧孔位）</option>
                <option value="移出">移出（外借/移交留档）</option>
              </select>
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4, display: 'block' }}>
                绝不删除菌株与任何历史记录；日后从原保存单位重新引回并录活化/转管时会自动恢复「在保」。
              </span>
            </div>
          ) : (
            <div className="field">
              <span className="label">{opType === 'plate' || opType === 'medium' ? '培养基' : '介质（可选）'}</span>
              <select className="select" value={medium} onChange={e => setMedium(e.target.value)}>
                <option value="">不记录</option>
                {(opType === 'plate' || opType === 'medium' ? cultureMedia : media).map(i => <option key={i.code} value={i.code}>{i.title_zh}</option>)}
              </select>
              {opType === 'plate' || opType === 'medium' ? (
                <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4, display: 'block' }}>
                  新皿/新板用的培养基；预设列表由管理员在「系统 → 字典管理」里维护。
                </span>
              ) : opType === 'tube' ? (
                <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4, display: 'block' }}>
                  新管的保存介质（水 12 个月、液氮/DMSO 60 个月），影响到期计算。
                </span>
              ) : null}
            </div>
          )}
        </div>

        <div style={{ borderTop: '1px solid var(--border)', margin: 'var(--sp-5) 0' }} />

        <div className="toolbar-row" style={{ alignItems: 'flex-end' }}>
          <button className="btn btn-primary" onClick={() => { setScanLog([]); setScanOpen(true); }}>
            <ScanLine size={18} /> 扫码添加
          </button>
          <div className="field" style={{ flex: '1 1 260px', maxWidth: 420 }}>
            <span className="label">搜索菌株号</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                className="input mono" value={q} placeholder="输入完整菌株号 / 条码：回车精确添加；模糊匹配在下方点选"
                onChange={e => setQ(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void submitSearch(); } }}
              />
              <button className="btn btn-ghost" onClick={() => void submitSearch()} disabled={!q.trim() || searching || searchBusy}>
                <Search size={16} /> 搜索
              </button>
            </div>
          </div>
        </div>
        <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 8 }}>
          支持扫码枪 / 摄像头连续扫码；重复菌株自动去重。操作边界：输入或扫到的码与菌株号完全一致（且不是某个冻存盒的编码/盒名）才会自动添加；模糊匹配、同时命中多个对象时都会弹出核对列表，由你点选。扫码忙时会自动排队依次处理，不会丢码。</div>
        {(scanQState.pending > 0 || scanQState.active || boxScanQState.pending > 0 || boxScanQState.active) && (
          <div className="banner-info" style={{ marginTop: 'var(--sp-3)' }} role="status" aria-live="polite">
            <span>
              {scanQState.active || scanQState.pending > 0 ? (
                <>
                  菌株扫码：{scanQState.active ? <>正在查询 <span className="mono">{scanQState.active}</span></> : '等待处理'}
                  {scanQState.pending > 0 ? `；还有 ${scanQState.pending} 条排队中（不会丢码）` : ''}。
                </>
              ) : null}
              {boxScanQState.active || boxScanQState.pending > 0 ? (
                <>
                  冻存盒扫码：{boxScanQState.active ? <>正在查询 <span className="mono">{boxScanQState.active}</span></> : '等待处理'}
                  {boxScanQState.pending > 0 ? `；还有 ${boxScanQState.pending} 条排队中（不会丢码）` : ''}。
                </>
              ) : null}
            </span>
          </div>
        )}

        <IsoSearchResults rows={results} searching={searching} onPick={r => add(r)} />

        {selected.length > 0 ? (
          <div className="badge-group" style={{ marginTop: 'var(--sp-4)' }}>
            {selected.map(r => (
              <span key={r.id} className="pill ok" style={{ padding: '7px 11px', fontSize: 'var(--fs-sm)', gap: 8 }}>
                <span className="mono">{r.isolate_no}</span>
                <button type="button" aria-label={`移除 ${r.isolate_no}`} title="移除"
                  onClick={() => remove(r.id)}
                  style={{ display: 'inline-flex', border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', padding: 0, opacity: .7 }}>
                  <X size={13} />
                </button>
              </span>
            ))}
          </div>
        ) : (
          <div className="muted" style={{ marginTop: 'var(--sp-4)', fontSize: 'var(--fs-sm)' }}>
            尚未添加菌株 — 扫码或搜索后点击结果加入本批。
          </div>
        )}

        {/* 转冻存管：先加好菌株，再选盒（v1.20.12 需求 4——「冻存管入冻存盒」的操作顺序）。
            v1.30.6 #3/#4：盒选择器带编码/路径、可筛选刷新、可扫码选盒、可当场新建冻存盒并自动选中 */}
        {opType === 'tube' && (
          <div className="field" style={{ marginTop: 'var(--sp-4)' }}>
            <span className="label">放入冻存盒（可选）</span>
            <div className="toolbar-row" style={{ gap: 8, alignItems: 'center' }}>
              <select className="select" value={boxId} onChange={e => onSelectBox(e.target.value)} style={{ flex: '1 1 280px', minWidth: 0 }}>
                <option value="">不放管，仅记录</option>
                {boxOptions.map(b => <option key={b.id} value={b.id}>{boxLabelText(b)}</option>)}
              </select>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => { setBoxScanLog([]); setBoxScanOpen(true); }}>
                <ScanLine size={16} /> 扫码选盒
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void openNewBox()}>
                <Plus size={16} /> 新建冻存盒
              </button>
            </div>
            <div className="toolbar-row" style={{ gap: 8, alignItems: 'center', marginTop: 8 }}>
              <input
                className="input" value={boxFilter} onChange={e => setBoxFilter(e.target.value)}
                placeholder="筛选冻存盒：输入盒名 / 编码 / 路径关键字（如 st001、HAAS0001），在全部冻存盒里查找"
                style={{ flex: '1 1 240px', minWidth: 0 }}
              />
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void loadBoxes()} disabled={boxesLoading}>
                {boxesLoading ? '刷新中…' : '刷新盒子列表'}
              </button>
            </div>
            {selectedBox && (
              <div style={{ marginTop: 8 }}>
                <span className="pill ok" title="提交时冻存管会按这个盒子里的空孔顺序自动放入">
                  已选：{selectedBox.path || selectedBox.name}{selectedBox.code ? ` · 编码 ${selectedBox.code}` : ''}
                  {selectedBox.totalSlots ? ` · 余 ${Math.max(0, selectedBox.totalSlots - selectedBox.occupied)} 孔` : ''}
                </span>
                {selectedBox.totalSlots === 0 && (
                  <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginLeft: 8 }}>
                    这个盒子还没有孔位（未设行列）：放管前请先让管理员在「储存位置 → 容量/孔位」里设置，否则会按盒满处理
                  </span>
                )}
              </div>
            )}
            {boxesErr && (
              <div style={{ color: 'var(--danger)', fontSize: 'var(--fs-xs)', marginTop: 6 }}>
                {boxesErr}　<button type="button" className="btn btn-ghost btn-sm" onClick={() => void loadBoxes()}>重试</button>
              </div>
            )}
            {!boxesLoading && !boxesErr && boxes.length === 0 && !boxFilter.trim() && (
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 6, display: 'block' }}>
                还没有冻存盒：点上面「新建冻存盒」直接建一个；建好后会自动选中。
              </span>
            )}
            {!boxesLoading && !boxesErr && boxes.length === 0 && boxFilter.trim() !== '' && (
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 6, display: 'block' }}>
                没有找到包含「{boxFilter.trim()}」的冻存盒：清空筛选，或点「新建冻存盒」添加新盒；也可点「扫码选盒」输入完整盒编码/盒名精确查找。
              </span>
            )}
            {boxesLoading && boxes.length === 0 && (
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 6, display: 'block' }}>正在加载冻存盒列表…</span>
            )}
            {!boxesLoading && boxesTotalHint(boxes.length, boxTotal) && (
              <div className="toolbar-row" style={{ gap: 8, alignItems: 'center', marginTop: 6 }}>
                <span className="muted num" style={{ fontSize: 'var(--fs-xs)' }}>
                  {boxesTotalHint(boxes.length, boxTotal)}
                </span>
                {boxes.length < boxTotal && (
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => void loadMoreBoxes()} disabled={boxesMore}>
                    {boxesMore ? '加载中…' : '加载更多'}
                  </button>
                )}
              </div>
            )}
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 8, display: 'block' }}>
              选盒三种方式：① 下拉选择，或在上面输入关键字从全部冻存盒里筛选（最多每页 100 个，可点「加载更多」） ② 点「扫码选盒」扫盒上条码/编码（也支持摄像头和拍照识别） ③ 在菌株扫码窗里直接扫盒编码——如果扫到的不是菌株号，而是某个冻存盒的编码/盒名，会自动选盒；若同时撞上菌株号或匹配多个盒，会弹窗让你核对后点选。
              列表里没有新盒子？点「新建冻存盒」填盒名、盒编码和行列（如 9×9），创建后自动选中。提交后按盒内空格顺序自动放管，孔位不足时只放能放下的。
            </span>
          </div>
        )}

        <div className="field" style={{ marginTop: 'var(--sp-4)' }}>
          <span className="label">备注（可选）</span>
          <input className="input" value={note} onChange={e => setNote(e.target.value)} placeholder="如同一批操作的分组、异常说明…" />
        </div>

        {submitting && batch.active && (
          <div className="banner-info" style={{ marginTop: 'var(--sp-3)' }} role="status" aria-live="polite">
            <span>
              正在提交本次 {batch.active.snapshotIds.length} 株；提交期间可以继续扫码/搜索新增菌株
              {pendingNew.length > 0 ? `，当前已新增 ${pendingNew.length} 株，会完整保留到下一次提交` : '，新增的会保留到下一次提交'}。网络异常导致结果未确认时，列表不会清空，重试会沿用同一提交编号，不会重复登记。
            </span>
          </div>
        )}

        <div className="toolbar-row" style={{ justifyContent: 'space-between', marginTop: 'var(--sp-5)' }}>
          <span className="muted num" style={{ fontSize: 'var(--fs-sm)' }}>
            {opTypeTitle(opTypes, opType)} · {date} · 共 {selected.length} 株
            {submitting && batch.active ? `（提交中 ${batch.active.snapshotIds.length} 株${pendingNew.length > 0 ? `，期间新增 ${pendingNew.length} 株` : ''}）` : ''}
            {opType === 'tube' && boxId ? '（提交时自动放管）' : ''}
          </span>
          <button className="btn btn-primary" disabled={!selected.length || submitting} onClick={submit}>
            {submitting && batch.active ? `提交中（本次 ${batch.active.snapshotIds.length} 株）…` : `提交录入（${selected.length} 株）`}
          </button>
        </div>
      </SectionCard>

      <div style={{ marginTop: 'var(--sp-5)' }}>
        <SectionCard eyebrow="记录" title="近期工作记录" bleed
          actions={<button className="btn btn-ghost btn-sm" onClick={() => { setRecentLoading(true); void loadRecent(); }}>刷新</button>}>
          {recentLoading ? (
            <div style={{ padding: 'var(--sp-5)' }}><SkeletonLines rows={4} /></div>
          ) : recent.length === 0 ? (
            <EmptyState icon={<ClipboardList size={20} />} title="暂无工作记录" hint="提交本页录入后，记录会显示在这里" />
          ) : (
            <div className="table-scroll" style={{ overflow: 'auto' }}>
              <table className="table">
                <thead><tr><th>日期</th><th>操作</th><th className="num">株数</th><th>操作人</th></tr></thead>
                <tbody>
                  {recent.map(r => (
                    <tr key={r.id}>
                      <td className="num">{r.op_date}</td>
                      <td>{opTypeTitle(opTypes, r.op_type)}</td>
                      <td className="num">{r.count}</td>
                      <td>{r.operator || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </SectionCard>
      </div>

      <ScanDialog
        open={scanOpen} onClose={() => setScanOpen(false)} onCode={(c) => { scanQueue.enqueue(c); }}
        title="扫码添加菌株（可连续扫）" noInput log={scanLog}
        pending={scanQState.pending} active={scanQState.active}
      />
      <ScanDialog
        open={boxScanOpen} onClose={() => setBoxScanOpen(false)} onCode={(c) => { boxScanQueue.enqueue(c); }}
        title="扫码选择冻存盒（扫盒编码或盒名）" noInput log={boxScanLog}
        pending={boxScanQState.pending} active={boxScanQState.active}
      />
      <ScanCandidateModal
        open={pickOpen}
        onClose={() => closeCandidates()}
        title={pickTitle}
        hint={pickHint}
        candidates={pickItems.map(x => x.c)}
        onPick={(key) => {
          const it = pickItems.find(x => x.c.key === key);
          if (!it) return;
          closeCandidates();
          it.pick();
        }}
      />

      <Modal open={newBoxOpen} onClose={() => setNewBoxOpen(false)} title="新建冻存盒"
        footer={<>
          <button className="btn btn-ghost" onClick={() => setNewBoxOpen(false)}>取消</button>
          <button className="btn btn-primary" onClick={createBox} disabled={newBoxBusy}>{newBoxBusy ? '创建中…' : '创建并选中'}</button>
        </>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field" title="冻存盒必须放在某台设备或某层/侧下面；这里只列出菌域（晚疫病菌）的位置。">
            <span className="label">所属位置（设备 / 层·侧）</span>
            <select className="select" value={newBoxForm.parent_id} onChange={e => setNewBoxForm(s => ({ ...s, parent_id: e.target.value }))}>
              <option value="">请选择…</option>
              {locOpts.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
            {locErr && <span style={{ color: 'var(--danger)', fontSize: 'var(--fs-xs)', marginTop: 4, display: 'block' }}>{locErr}</span>}
          </div>
          <div className="field" title="盒名会显示在下拉列表和盒标签上；建议就填盒盖上写的编号，方便找。">
            <span className="label">盒名</span>
            <input className="input" value={newBoxForm.name} onChange={e => setNewBoxForm(s => ({ ...s, name: e.target.value }))} placeholder="如 摇床2-新盒01 / st052" />
          </div>
          <div className="field" title="贴在盒外面的条码/二维码编号，扫码选盒时用它；留空就用盒名当编码。">
            <span className="label">盒编码（扫码用，留空 = 同盒名）</span>
            <input className="input mono" value={newBoxForm.code} onChange={e => setNewBoxForm(s => ({ ...s, code: e.target.value }))} placeholder="如 HAAS0052" />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div className="field" title="盒子有几行孔位（A 行开始）；2ml 冻存盒常见 9 行或 10 行。">
              <span className="label">行数（A 开始）</span>
              <input className="input" type="number" min={1} max={26} value={newBoxForm.rows} onChange={e => setNewBoxForm(s => ({ ...s, rows: e.target.value }))} placeholder="如 9" />
            </div>
            <div className="field" title="盒子有几列孔位（数字列号）；2ml 冻存盒常见 9 列或 10 列。">
              <span className="label">列数</span>
              <input className="input" type="number" min={1} max={60} value={newBoxForm.cols} onChange={e => setNewBoxForm(s => ({ ...s, cols: e.target.value }))} placeholder="如 9" />
            </div>
          </div>
          <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>
            行列填好后会自动生成 A1、A2… 孔位（9×9 = 81 孔），转管时按空孔顺序放入。常见规格：2ml 盒 9×9 或 10×10；不确定就数一下盒里几行几列。建好后盒子列表自动刷新，并自动选中这个新盒。
          </div>
        </div>
      </Modal>
    </div>
  );
}
