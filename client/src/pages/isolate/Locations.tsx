import { useEffect, useRef, useState } from 'react';
import { api } from '../../api';
import { Drawer, Modal, EmptyState, toast, SubHeader } from '../../components/ui';
import { ScanDialog, useUsbScan, type ScanLogEntry } from '../../components/Scan';
import { ScanCandidateModal, type ScanCandidate } from '../../components/ScanCandidateModal';
import { createScanQueue, type ScanQueue, type ScanQueueState } from '../../scan/queue';
import { lookupBoxes, boxTrail, boxDisplayName, boxSummary, type BoxLookupRow } from '../../boxLookup';
import { ArrowLeft, Boxes, Plus, Layers, Move, Grid3x3, Trash2, Pencil, Printer, ScanLine } from 'lucide-react';

type Cell = { slotId: string; name: string; code?: string; occupancy: any };
function layoutCells(cells: Cell[], rows?: number | null, cols?: number | null) {
  if (!rows || !cols) return { mode: 'flow' as const, matrix: [cells] as (Cell | null)[][] };
  const map = new Map<string, Cell>();
  for (const c of cells) {
    const m = /^([A-Za-z]+)(\d+)$/.exec(c.name || c.code || '');
    if (m) { const r = m[1].toUpperCase().charCodeAt(0) - 65; const col = parseInt(m[2], 10) - 1; if (r >= 0 && r < rows && col >= 0 && col < cols) map.set(`${r}-${col}`, c); }
  }
  const matrix: (Cell | null)[][] = [];
  for (let r = 0; r < rows; r++) { const row: (Cell | null)[] = []; for (let col = 0; col < cols; col++) row.push(map.get(`${r}-${col}`) || null); matrix.push(row); }
  return { mode: 'matrix' as const, matrix };
}
const cellClass = (c: Cell | null) => (!c || !c.occupancy ? 'well empty' : c.occupancy.overdue ? 'well occupied overdue' : c.occupancy.due_soon ? 'well occupied soon' : 'well occupied ok');
const coord = (r: number, c: number) => `${String.fromCharCode(65 + r)}${c + 1}`;
const kindZh = (k?: string) => k === 'device' ? '设备' : k === 'box' ? '冻存盒' : k === 'level' ? '层/侧' : '子节点';
const capText = (meta: any) => (meta?.rows && meta?.cols) ? `${meta.rows}×${meta.cols}` : null;

// v1.30.7：扫盒定位改走服务端精确优先（/api/storage/boxes?code=），模糊/多候选一律弹窗人工核对
const validDims = (rows: number, cols: number) => Number.isInteger(rows) && Number.isInteger(cols) && rows >= 1 && rows <= 26 && cols >= 1 && cols <= 60;
type CandItem = { c: ScanCandidate; row: BoxLookupRow; code: string };

type DomainKey = 'isolate' | 'fta_dna';
// 存储分域（v1.20.10 拆分）：本组件只服务一个域——晚疫病菌菌株库页面固定「菌域」，
// FTA 卡管理页固定「FTA DNA 域」；跨域混排的页签已取消，FTA DNA 的位置树管理入口在 FTA 卡管理。
const DOMAIN_TEXT: Record<DomainKey, { title: string; hint: string; emptyHint: string }> = {
  isolate: {
    title: '储存位置',
    hint: '层级由外到内：设备（冰箱、摇床、培养箱等）→ 层/侧（可选）→ 冻存盒 → 孔位（冻存管）；冻存盒必须放在设备里，不能与设备平级。颜色即到期状态，点有菌的孔位查看菌株。找不到盒子？点「扫码找盒」扫盒上的编码/条码或输入盒名；新盒子点「新建冻存盒」直接建（单个或批量）。',
    emptyHint: '这台设备还没有冻存盒，点右上「新建冻存盒」添加（或先设置层数/双开门）',
  },
  fta_dna: {
    title: 'DNA 存放位置',
    hint: '存放 FTA 卡提取的 DNA（样品列表「DNA 保存位置」用的就是这里）。层级由外到内：设备 → 层/侧（可选）→ 盒 → 孔位；盒必须放在设备里。点「扫码找盒」可直接定位到某个盒。',
    emptyHint: '这里还没有设备，点右上「新建设备」添加',
  },
};

export default function Locations({ fixedDomain = 'isolate' }: { fixedDomain?: DomainKey }) {
  const domain = fixedDomain;
  const text = DOMAIN_TEXT[domain];
  const [trail, setTrail] = useState<{ id: string; name: string }[]>([]); // last = current, empty = root
  const [data, setData] = useState<any>(null);
  const [openIso, setOpenIso] = useState<any>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [nf, setNf] = useState<any>({ kind: 'device', name: '', code: '', rows: '', cols: '' });
  // 角色感知（v1.20.11）：admin/editor 可管理；operator 只能「放回设备…」（后端窄特例），其余按钮隐藏
  const [role, setRole] = useState('');
  const canWrite = role === 'admin' || role === 'editor';
  const isOperator = role === 'operator';
  const isAdmin = role === 'admin';
  // 删除仅 admin（v1.20.12 需求 3）：后端要求先删空（无子节点、无冻存管）
  const [delOpen, setDelOpen] = useState(false);
  useEffect(() => { api('/api/auth/me').then((r: any) => setRole(r.user?.role || '')).catch(() => {}); }, []);
  // 层数/双开门（设备）
  const [lvOpen, setLvOpen] = useState(false);
  const [lvForm, setLvForm] = useState<any>({ count: 1, doubleDoor: false });
  // 容量（冻存盒）
  const [capOpen, setCapOpen] = useState(false);
  const [capForm, setCapForm] = useState<any>({ rows: '', cols: '' });
  // 移动（盒 → 设备/层）
  const [moveOpen, setMoveOpen] = useState(false);
  const [moveOpts, setMoveOpts] = useState<{ id: string; label: string }[]>([]);
  const [moveTarget, setMoveTarget] = useState('');
  // 编辑冻存盒名称/编码（v1.26.0）：盒编码进冻存盒标签与扫码放回
  const [editOpen, setEditOpen] = useState(false);
  const [editForm, setEditForm] = useState<any>({ name: '', code: '' });
  const current = trail.length ? trail[trail.length - 1].id : null;
  // 新建冻存盒（v1.30.6 #3）：admin/editor 可管全部；operator 仅菌域可新建冻存盒（后端 canCreateBox 窄特例）
  const canMakeBox = canWrite || (isOperator && domain === 'isolate');
  const [addBusy, setAddBusy] = useState(false);
  const [boxOpen, setBoxOpen] = useState(false);
  const [boxOpts, setBoxOpts] = useState<{ id: string; label: string; trail: { id: string; name: string }[] }[]>([]);
  const [boxForm, setBoxForm] = useState({ parent_id: '', name: '', code: '', rows: '9', cols: '9' });
  const [boxBatch, setBoxBatch] = useState(false);
  const [boxBatchForm, setBoxBatchForm] = useState({ prefix: '', start: '1', count: '5', pad: '2' });
  const [boxErr, setBoxErr] = useState('');
  const [boxBusy, setBoxBusy] = useState(false);
  // 扫盒定位（v1.30.6 #4）：所有角色可用；v1.30.7 改服务端精确优先 + 候选核对
  const [boxScanOpen, setBoxScanOpen] = useState(false);
  const [boxScanLog, setBoxScanLog] = useState<ScanLogEntry[]>([]);
  const [candOpen, setCandOpen] = useState(false);
  const [candHint, setCandHint] = useState('');
  const [candItems, setCandItems] = useState<CandItem[]>([]);
  // S1（v1.30.9）：扫盒入队顺序处理（忙时排队而不是丢弃），同码 2.5 秒防抖；
  // 候选核对弹窗打开时暂停队列，关闭/点选后恢复；每个码都有明确日志/提示。
  const [scanQState, setScanQState] = useState<ScanQueueState>({ pending: 0, active: null });
  const scanHandlerRef = useRef<(code: string) => Promise<void>>(async () => {});
  const [scanQueue] = useState<ScanQueue<void>>(() => createScanQueue<void>({
    dedupeMs: 2500,
    handle: (code) => scanHandlerRef.current(code),
    onError: (code, err) => {
      const note = (err as any)?.message || '查盒失败，请稍后重试';
      setBoxScanLog(l => [{ code, ok: false, note }, ...l].slice(0, 30));
      toast(note, 'danger');
    },
  }));
  useEffect(() => scanQueue.subscribe(setScanQState), [scanQueue]);

  async function load(nodeId: string | null = current) {
    // 树/根列表类请求带域过滤；进入具体节点后的 grid 是节点内子接口，不需要 domain 参数
    try {
      const d = nodeId ? await api(`/api/locations/${nodeId}/grid`) : await api(`/api/locations/grid?domain=${domain}`);
      setData(d);
    } catch (e: any) { toast(e?.message || '加载失败', 'danger'); }
  }
  useEffect(() => { load(); }, [current, domain]);
  const enter = (t: any) => setTrail(s => [...s, { id: t.id, name: t.name || t.code }]);
  const up = () => setTrail(s => s.slice(0, -1));
  async function doDelete() {
    try {
      await api(`/api/locations/${current}`, { method: 'DELETE' });
      setDelOpen(false); toast('已删除', 'ok'); setTrail(s => s.slice(0, -1)); // 返回上级刷新
    } catch (e: any) { setDelOpen(false); toast(e.message || '删除失败', 'danger'); }
  }

  async function viewIso(id: string) { const d = await api(`/api/isolates/${id}`); setOpenIso(d); }
  // 层级规则（与后端一致）：根级只能建设备；设备下可建盒或层/侧；层/侧下只能建盒；盒下不手工建（孔位由容量生成）。
  function allowedKinds(): [string, string][] | null {
    const parentKind = data?.node?.kind || null; // null = 根级
    if (!parentKind) return [['device', '设备']];
    if (parentKind === 'device') return [['box', '冻存盒'], ['level', '层/侧']];
    if (parentKind === 'level') return [['box', '冻存盒']];
    return null; // 盒下：孔位走「容量/孔位」生成
  }
  async function openAdd(prefer?: string) {
    const kinds = allowedKinds();
    if (!kinds) { toast('盒内孔位由「容量/孔位」按行列自动生成，不用手工建', 'warn'); return; }
    const kind = prefer && kinds.some(([v]) => v === prefer) ? prefer : kinds[0][0];
    setNf({ kind, name: '', code: '', rows: kind === 'box' ? '9' : '', cols: kind === 'box' ? '9' : '' });
    setAddOpen(true);
  }
  async function add() {
    // v1.30.6：加 try/catch + 防重复提交 + 校验（旧实现失败时静默、弹窗无反馈）
    if (addBusy) return;
    const name = String(nf.name || '').trim(); const code = String(nf.code || '').trim();
    if (nf.kind !== 'box' && !name && !code) {
      toast(nf.kind === 'device' ? '请填写设备名称（如 摇床1 / 冰箱1）' : '请填写层/侧名称（如 1层·左）', 'warn'); return;
    }
    if (nf.kind === 'box' && !name && !code) { toast('盒名和盒编码至少填一个', 'warn'); return; }
    let meta: any = {};
    if (nf.kind === 'box') {
      const hasR = String(nf.rows ?? '').trim() !== '', hasC = String(nf.cols ?? '').trim() !== '';
      if (hasR || hasC) {
        const rows = Number(nf.rows), cols = Number(nf.cols);
        if (!hasR || !hasC || !validDims(rows, cols)) { toast('行数/列数要同时填正整数：常见 9×9、10×10（行 1–26，列 1–60）', 'warn'); return; }
        meta = { rows, cols };
      }
    }
    // 根级建设备带上本页固定域；子节点不传——后端强制继承父域
    const topDomain = current ? null : domain;
    setAddBusy(true);
    try {
      const r = await api<{ id: string; generated?: number }>('/api/locations', {
        method: 'POST',
        body: JSON.stringify({
          kind: nf.kind, name: name || undefined,
          ...(nf.kind === 'box' && code ? { code } : {}),
          parent_id: current, ...(meta.rows ? { meta } : {}), ...(topDomain ? { domain: topDomain } : {}),
        }),
      });
      setAddOpen(false); setNf({ kind: 'device', name: '', code: '', rows: '', cols: '' }); await load();
      toast(nf.kind === 'box' ? `已新建冻存盒${r?.generated ? `（生成 ${r.generated} 个孔位）` : ''}` : '已创建', 'ok');
    } catch (e: any) { toast(e?.message || '创建失败', 'danger'); }
    finally { setAddBusy(false); }
  }

  // 打开「新建冻存盒」弹窗：拉取本域设备/层作为「所属位置」下拉（带 trail 便于建完直接进入父节点）
  async function openNewBox() {
    setBoxErr(''); setBoxOpts([]); setBoxBatch(false);
    setBoxForm({ parent_id: '', name: '', code: '', rows: '9', cols: '9' });
    setBoxBatchForm({ prefix: '', start: '1', count: '5', pad: '2' });
    setBoxOpen(true);
    try {
      const r = await api<{ rows: any[] }>(`/api/locations?kind=device,level&domain=${domain}`);
      const rows = r.rows || [];
      const opts: { id: string; label: string; trail: { id: string; name: string }[] }[] = [];
      for (const d of rows.filter(x => x.kind === 'device')) {
        const dName = d.name || d.code || '设备';
        opts.push({ id: d.id, label: dName, trail: [{ id: d.id, name: dName }] });
        for (const l of rows.filter(x => x.kind === 'level' && x.parent_id === d.id)) {
          const lName = l.name || l.code || '层';
          opts.push({ id: l.id, label: `　└ ${lName}`, trail: [{ id: d.id, name: dName }, { id: l.id, name: lName }] });
        }
      }
      setBoxOpts(opts);
      const curNodeId = data?.node && (data.node.kind === 'device' || data.node.kind === 'level') ? data.node.id : '';
      const pick = opts.find(o => o.id === curNodeId) || opts[0];
      if (!pick) {
        setBoxErr(canWrite
          ? '还没有设备/层位置：请先关掉本窗口，在根页点「新建设备」建一台（如 摇床1 / 冰箱1），再回来新建冻存盒。'
          : '还没有设备/层位置：请联系管理员或编辑在「储存位置」根页新建设备（如 摇床1 / 冰箱1），建好后你再回来新建冻存盒。');
      } else setBoxForm(f => ({ ...f, parent_id: pick.id }));
    } catch (e: any) { setBoxErr(e?.message || '设备/层列表加载失败'); }
  }
  function batchNames(): string[] {
    const prefix = boxBatchForm.prefix.trim();
    const start = Number(boxBatchForm.start), count = Number(boxBatchForm.count), pad = Number(boxBatchForm.pad);
    if (!prefix || !Number.isInteger(start) || start < 0 || !Number.isInteger(count) || count < 1 || count > 100 || !Number.isInteger(pad) || pad < 0 || pad > 6) return [];
    return Array.from({ length: count }, (_, i) => `${prefix}${String(start + i).padStart(pad, '0')}`);
  }
  async function createBoxes() {
    if (boxBusy) return;
    const opt = boxOpts.find(o => o.id === boxForm.parent_id);
    if (!opt) { toast('请选择所属位置（设备或层/侧）', 'warn'); return; }
    const rows = Number(boxForm.rows), cols = Number(boxForm.cols);
    if (String(boxForm.rows).trim() === '' || String(boxForm.cols).trim() === '' || !validDims(rows, cols)) {
      toast('行数/列数要填正整数：2ml 冻存盒常见 9×9 或 10×10（行 1–26，列 1–60）', 'warn'); return;
    }
    let items: { name: string; code: string }[] = [];
    if (boxBatch) {
      const names = batchNames();
      if (!names.length) { toast('批量建盒请填：名称前缀、起始序号（≥0）、数量（1–100）、补零位数（0–6）', 'warn'); return; }
      items = names.map(n => ({ name: n, code: n }));
    } else {
      const name = boxForm.name.trim();
      if (!name) { toast('请填写盒名（建议就填盒盖上写的编号，如 st052）', 'warn'); return; }
      items = [{ name, code: boxForm.code.trim() || name }];
    }
    setBoxBusy(true);
    let okCount = 0; let lastErr = ''; let slotsEach = 0;
    try {
      for (const it of items) {
        try {
          const r = await api<{ id: string; generated: number }>('/api/locations', {
            method: 'POST',
            body: JSON.stringify({ kind: 'box', name: it.name, code: it.code, parent_id: opt.id, meta: { rows, cols } }),
          });
          okCount++; slotsEach = r.generated || 0;
        } catch (e: any) { lastErr = e?.message || '创建失败'; break; }
      }
    } finally { setBoxBusy(false); }
    if (okCount === 0) { toast(lastErr || '新建冻存盒失败', 'danger'); return; }
    setBoxOpen(false);
    setTrail(opt.trail);
    await load(opt.trail[opt.trail.length - 1].id);
    if (okCount < items.length) toast(`已新建 ${okCount} 个冻存盒，第 ${okCount + 1} 个失败：${lastErr}`, 'warn');
    else if (items.length === 1) toast(`已新建冻存盒「${items[0].name}」（生成 ${slotsEach} 个孔位）`, 'ok');
    else toast(`已新建 ${okCount} 个冻存盒（每个 ${rows}×${cols}，各生成 ${slotsEach} 个孔位）`, 'ok');
  }

  function openScanBox() {
    setBoxScanLog([]); setBoxScanOpen(true);
  }
  function locateBox(row: BoxLookupRow, code: string) {
    const nm = boxDisplayName(row);
    const trail = boxTrail(row); // ancestors... , box itself
    const note = `已定位：${nm}${row.code && row.code !== nm ? `（编码 ${row.code}）` : ''}${row.path ? ` · ${row.path}` : ''}`;
    setBoxScanLog(l => [{ code, ok: true, note }, ...l].slice(0, 30));
    setTrail(trail);
    setBoxScanOpen(false);
    setCandOpen(false);
    toast(`已定位冻存盒：${nm}`, 'ok');
  }
  function boxCandItem(row: BoxLookupRow, code: string): CandItem {
    return {
      c: { key: `box:${row.id}`, kindLabel: '冻存盒', title: boxDisplayName(row), subtitle: boxSummary(row) },
      row,
      code,
    };
  }
  function openBoxCandidates(hint: string, items: CandItem[]) {
    scanQueue.pause();
    setCandHint(hint);
    setCandItems(items);
    setCandOpen(true);
    setBoxScanOpen(false);
  }
  function closeBoxCandidates() {
    setCandOpen(false);
    scanQueue.resume();
  }
  async function handleScanCode(raw: string) {
    const code = (raw || '').trim(); if (!code) return;
    try {
      // 1) 服务端精确匹配（盒编码 / 盒名完全一致，大小写不敏感）
      const ex = await lookupBoxes({ domain, exactTerm: code, limit: 20 });
      if (ex.rows.length === 1) { locateBox(ex.rows[0], code); return; }
      if (ex.rows.length > 1) {
        setBoxScanLog(l => [{ code, ok: false, note: `命中 ${ex.total || ex.rows.length} 个同名/同码冻存盒，请核对后点选` }, ...l].slice(0, 30));
        openBoxCandidates(
          `有 ${ex.total} 个冻存盒的编码或名称与「${code}」完全一致（可能历史数据重复），系统不会自动定位；请核对名称、编码和位置后点选。`,
          ex.rows.map(r => boxCandItem(r, code)),
        );
        return;
      }
      // 2) 精确 0 条 → 模糊候选（一律人工核对）
      const fz = await lookupBoxes({ domain, q: code, limit: 20 });
      if (fz.rows.length === 0) {
        const note = '未找到匹配的冻存盒（请确认扫的是盒上的编码/条码/盒名，或到列表里逐级进入）';
        setBoxScanLog(l => [{ code, ok: false, note }, ...l].slice(0, 30));
        toast(note, 'danger');
        return;
      }
      const more = fz.total > fz.rows.length ? `（共 ${fz.total} 条，仅显示前 ${fz.rows.length} 条，可输入更完整的编码缩小范围）` : '';
      setBoxScanLog(l => [{ code, ok: false, note: `模糊匹配到 ${fz.total} 个冻存盒，请核对后点选` }, ...l].slice(0, 30));
      openBoxCandidates(
        `没有完全一致的盒编码/盒名，以下是模糊匹配到的 ${fz.total} 个冻存盒${more}，系统不会自动定位；请核对名称、编码和位置后点选。`,
        fz.rows.map(r => boxCandItem(r, code)),
      );
    } catch (e: any) {
      const note = e?.message || '查盒失败，请稍后重试';
      setBoxScanLog(l => [{ code, ok: false, note }, ...l].slice(0, 30));
      toast(note, 'danger');
    }
  }
  scanHandlerRef.current = handleScanCode;
  useUsbScan((c) => { scanQueue.enqueue(c); }, boxScanOpen && !candOpen);
  async function saveBoxInfo() {
    if (!editForm.name.trim()) { toast('盒名不能为空', 'warn'); return; }
    try {
      await api(`/api/locations/${current}`, { method: 'PATCH', body: JSON.stringify({ name: editForm.name.trim(), code: editForm.code.trim() || null }) });
      setEditOpen(false); load(); toast('已保存', 'ok');
    } catch (e: any) { toast(e.message || '保存失败', 'danger'); }
  }
  async function saveLevels() {
    try {
      const r = await api<{ created: number }>(`/api/locations/${current}/levels`, { method: 'POST', body: JSON.stringify({ count: +lvForm.count || 0, doubleDoor: !!lvForm.doubleDoor }) });
      setLvOpen(false); load(); toast(r.created ? `已生成 ${r.created} 个层/侧` : '层已存在，未新增', 'ok');
    } catch (e: any) { toast(e.message || '生成失败', 'danger'); }
  }
  async function saveCapacity(genOnly = false) {
    const meta = (capForm.rows && capForm.cols) ? { rows: +capForm.rows, cols: +capForm.cols } : undefined;
    try {
      const r = await api<{ generatedSlots: number }>(`/api/locations/${current}`, { method: 'PATCH', body: JSON.stringify(genOnly ? { generate_slots: true } : { meta, generate_slots: true }) });
      setCapOpen(false); load(); toast(r.generatedSlots ? `已生成/补齐 ${r.generatedSlots} 个孔位` : '容量已保存', 'ok');
    } catch (e: any) { toast(e.message || '保存失败', 'danger'); }
  }
  async function openMove() {
    try {
      // 移动目标设备/层列表：仅拉 device/level（防止大量 slot 挤占 LIMIT 500 截断设备列表）
      const r = await api<{ rows: any[] }>(`/api/locations?kind=device,level&domain=${domain}`);
      const rows = r.rows || [];
      const opts: { id: string; label: string }[] = [];
      for (const d of rows.filter(x => x.kind === 'device')) {
        opts.push({ id: d.id, label: d.name || d.code || '设备' });
        for (const l of rows.filter(x => x.kind === 'level' && x.parent_id === d.id)) opts.push({ id: l.id, label: `　└ ${l.name || l.code}` });
      }
      setMoveOpts(opts); setMoveTarget(''); setMoveOpen(true);
    } catch (e: any) { toast(e.message || '加载失败', 'danger'); }
  }
  async function doMove() {
    if (!moveTarget) return;
    try {
      await api(`/api/locations/${current}`, { method: 'PATCH', body: JSON.stringify({ parent_id: moveTarget }) });
      setMoveOpen(false); toast('已移动', 'ok'); setTrail(s => s.slice(0, -1)); // 返回上级刷新
    } catch (e: any) { toast(e.message || '移动失败', 'danger'); }
  }
  const nodeKind = data?.node?.kind;
  const isBox = data?.view === 'cells';
  const kinds = allowedKinds();
  const genericKinds = (kinds || []).filter(([v]) => v !== 'box');

  return (
    <div>
      <SubHeader title={text.title} hint={text.hint} actions={
        <div className="badge-group">
          {/* v1.20.14 需求 3：3D 视图按角色分流——管理员/编辑进管理侧 #/isolate/3d（管理界面内渲染，
              返回按钮回本 tab）；操作员仍走操作员页 #/operator/storage（其返回按钮回储存位置 tab） */}
          {domain === 'isolate' && <a className="btn btn-ghost btn-sm" href={isOperator ? '#/operator/storage' : '#/isolate/3d'}><Boxes size={16} />3D 存储视图</a>}
          <button className="btn btn-ghost btn-sm" onClick={() => void openScanBox()} title="扫盒上的条码/二维码或输入盒编码、盒名，直接定位到盒内孔位"><ScanLine size={16} />扫码找盒</button>
          {trail.length > 0 && <button className="btn btn-ghost btn-sm" onClick={up}><ArrowLeft size={16} />上级</button>}
          {isAdmin && current && <button className="btn btn-ghost btn-sm" onClick={() => setDelOpen(true)} style={{ color: 'var(--danger)' }}><Trash2 size={16} />删除</button>}
          {canWrite && nodeKind === 'device' && <button className="btn btn-ghost btn-sm" onClick={() => { setLvForm({ count: 1, doubleDoor: false }); setLvOpen(true); }}><Layers size={16} />设置层数/双开门</button>}
          {canWrite && isBox && <button className="btn btn-ghost btn-sm" onClick={() => { setCapForm({ rows: data?.rows || '', cols: data?.cols || '' }); setCapOpen(true); }}><Grid3x3 size={16} />容量/孔位</button>}
          {canWrite && isBox && <button className="btn btn-ghost btn-sm" onClick={() => { setEditForm({ name: data?.node?.name || '', code: data?.node?.code || '' }); setEditOpen(true); }}><Pencil size={16} />编辑名称/编码</button>}
          {canWrite && isBox && <a className="btn btn-ghost btn-sm" href={`#/print?kind=storage_box&box_ids=${current}`}><Printer size={16} />打印盒标签</a>}
          {canWrite && isBox && <button className="btn btn-ghost btn-sm" onClick={openMove}><Move size={16} />移动到…</button>}
          {isOperator && domain === 'isolate' && isBox && <button className="btn btn-ghost btn-sm" onClick={openMove}><Move size={16} />放回设备…</button>}
          {canWrite && genericKinds.map(([v, l]) => (
            <button key={v} className="btn btn-ghost btn-sm" onClick={() => openAdd(v)}><Plus size={16} />新建{l}</button>
          ))}
          {canMakeBox && !isBox && (
            <button className="btn btn-primary btn-sm" onClick={() => void openNewBox()} title="新建冻存盒：填盒名、盒编码和行列（如 9×9），自动生成孔位并可批量建">
              <Plus size={16} />新建冻存盒
            </button>
          )}
        </div>} />

      <div className="muted toolbar-row" style={{ marginBottom: 'var(--sp-4)', gap: 8, flexWrap: 'wrap' }}>
        <span>{trail.length ? trail.map(t => t.name).join(' / ') : '根目录 · 设备'}</span>
        {isBox && data?.node?.code && <span className="pill mono">编码 {data.node.code}</span>}
        {isBox && !data?.node?.code && (
          <span style={{ color: 'var(--warn)', fontSize: 'var(--fs-xs)' }}>
            这个盒还没有盒编码：{canWrite
              ? '点「编辑名称/编码」补上编码，扫码选盒/放回和打印盒标签都能用；补完可点「打印盒标签」打一张贴到盒上。'
              : (isOperator ? '请联系管理员或编辑补上编码后，才能按编码扫码选盒/放回。' : '管理员尚未给它设置编码。')}
          </span>
        )}
      </div>

      {!data ? <div className="skeleton skeleton-card" style={{ height: 200 }} /> : data.view === 'tiles' ? (
        data.tiles && data.tiles.length > 0 ? (
          <div className="loc-tiles">
            {data.tiles.map((t: any) => {
              const pct = t.total ? Math.min(100, Math.round((t.occupied / t.total) * 100)) : 0;
              const cap = capText(t.meta);
              return (
                <div key={t.id} className="card card-pad loc-tile" onClick={() => enter(t)}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <span className="label">{kindZh(t.kind)}</span>
                  </div>
                  <div style={{ fontWeight: 600, fontSize: 'var(--fs-lg)', marginTop: 4 }}>{t.name || t.code}</div>
                  {t.code && t.code !== t.name && <div className="muted mono" style={{ fontSize: 'var(--fs-xs)', marginTop: 2 }}>编码 {t.code}</div>}
                  {cap && <div className="muted num" style={{ fontSize: 'var(--fs-xs)', marginTop: 4 }}>容量 {cap}</div>}
                  {typeof t.occupied === 'number' && <>
                    <div className="muted num" style={{ fontSize: 'var(--fs-sm)', marginTop: 6 }}>{t.occupied}/{t.total || 0} 占用</div>
                    <div className="bar"><i style={{ width: `${pct}%` }} /></div>
                  </>}
                  {t.meta?.temp && <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 6 }}>{t.meta.temp}</div>}
                </div>
              );
            })}
          </div>
        ) : (
          <div className="card"><EmptyState icon={<Boxes size={20} />}
            title={trail.length === 0 ? '这里还没有设备' : '这里还没有冻存盒'}
            hint={trail.length === 0
              ? (canWrite
                ? '点右上「新建设备」添加（如 摇床1 / 冰箱1）；也可以直接点「新建冻存盒」选一台所属设备把盒子放进去。'
                : (isOperator
                  ? '还没有设备：请联系管理员或编辑在「储存位置」根页新建设备（如 摇床1 / 冰箱1）；设备建好后，你就能点右上「新建冻存盒」把新盒放进去。'
                  : text.emptyHint))
              : (canMakeBox
                ? '点右上「新建冻存盒」：填盒名、盒编码和行列（如 9×9）就自动生成孔位，还能批量建（如 st051 起建 5 个）。'
                : text.emptyHint)} />
          </div>
        )
      ) : (() => {
        const cells: Cell[] = data.cells || [];
        if (cells.length === 0) {
          return (
            <div className="card">
              <EmptyState icon={<Grid3x3 size={20} />} title="盒内暂无孔位"
                hint={canWrite
                  ? '这个盒子还没设置行列：点右上「容量/孔位」填行数、列数（如 9×9）保存，就会自动生成 A1、A2… 孔位。'
                  : (isOperator
                    ? '这个盒子还没设置行列/孔位：请联系管理员或编辑在盒子里点「容量/孔位」设置后，才能往里面放管。'
                    : '管理员尚未设置这个盒子的行列/孔位。')} />
            </div>
          );
        }
        return (
        <>
          <div className="legend">
            <span className="label">图例</span>
            <span><i style={{ background: 'var(--accent)' }} />在存</span>
            <span><i style={{ background: 'var(--warn)' }} />临期(30天)</span>
            <span><i style={{ background: 'var(--danger)' }} />逾期</span>
            <span><i style={{ background: 'var(--surface-2)' }} />空孔</span>
          </div>
          {(() => { const { mode, matrix } = layoutCells(cells, data.rows, data.cols); return (
            <div style={{ display: 'grid', gap: 8, gridTemplateColumns: `repeat(${mode === 'matrix' ? (data.cols || 1) : 'auto-fill'}, minmax(46px, 1fr))` }}>
              {matrix.flatMap((row, ri) => row.map((c, ci) => (
                <div key={c?.slotId || `${ri}-${ci}`} className={cellClass(c)} title={c?.occupancy ? `${c.occupancy.isolate_no} · ${c.occupancy.overdue ? '逾期' : c.occupancy.due_soon ? '临期' : '在存'}` : (mode === 'matrix' ? coord(ri, ci) : (c?.name || ''))}
                  onClick={() => c?.occupancy?.isolateId && viewIso(c.occupancy.isolateId)}>
                  {mode === 'matrix' ? coord(ri, ci) : (c?.name || '')}
                </div>
              )))}
            </div>
          ); })()}
        </>
        );
      })()}

      <Drawer open={!!openIso} onClose={() => setOpenIso(null)} title={`菌株 ${openIso?.isolate?.isolate_no || ''}`}
        footer={<button className="btn btn-ghost" onClick={() => setOpenIso(null)}>关闭</button>}>
        {openIso && (
          <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div><div className="label">地区</div><div>{openIso.isolate.country || '—'}</div></div>
              <div><div className="label">最近活化</div><div className="num">{openIso.isolate.last_activation_date || '—'}</div></div>
              <div><div className="label">到期</div><div className="num">{openIso.due?.due_date || '—'}</div></div>
              <div><div className="label">状态</div><div><span className={`pill ${openIso.due?.overdue ? 'danger' : openIso.due?.due_soon ? 'warn' : 'ok'}`}>{openIso.due?.overdue ? '逾期' : openIso.due?.due_soon ? '临期' : '正常'}</span></div></div>
            </div>
            <button className="btn btn-primary btn-sm" onClick={() => { location.hash = '#/isolate'; }}>到菌株台账打开 →</button>
          </div>
        )}
      </Drawer>

      <Modal open={addOpen} onClose={() => setAddOpen(false)} title="新建位置节点"
        footer={<><button className="btn btn-ghost" onClick={() => setAddOpen(false)}>取消</button><button className="btn btn-primary" onClick={add} disabled={addBusy}>{addBusy ? '创建中…' : '创建'}</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field" title="层级固定：根级只能建设备；设备下建盒或层/侧；层/侧下建盒；盒内孔位由「容量/孔位」自动生成。">
            <span className="label">类型</span>
            <select className="select" value={nf.kind} onChange={e => setNf((s: any) => { const k = e.target.value; return { ...s, kind: k, ...(k === 'box' && !s.rows && !s.cols ? { rows: '9', cols: '9' } : {}) }; })}>
              {(kinds || []).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4, display: 'block' }}>
              层级由外到内：设备 → 层/侧（可选）→ 冻存盒 → 孔位；冻存盒不能与设备平级。建冻存盒推荐用右上「新建冻存盒」，有行列默认值也可批量建。
            </span>
          </div>
          <div className="field" title="列表和瓦片上显示的名字：设备如 摇床1 / 冰箱1；层/侧如 1层·左；冻存盒建议填盒盖上写的编号。">
            <span className="label">名称</span><input className="input" value={nf.name} onChange={e => setNf((s: any) => ({ ...s, name: e.target.value }))} placeholder={nf.kind === 'box' ? '如 st001' : nf.kind === 'level' ? '如 1层·左' : '如 冰箱1 / 摇床1 / 培养箱1'} /></div>
          {nf.kind === 'box' && <div className="field" title="盒外面贴的条码编号，用来扫码选盒/放回和打印盒标签；可以留空，之后在盒页里补。同一归属域内不能重复。">
            <span className="label">盒编码（可选，打印 / 扫码用）</span>
            <input className="input mono" value={nf.code} onChange={e => setNf((s: any) => ({ ...s, code: e.target.value }))} placeholder="如 HAAS0001；留空则条码印盒名" />
          </div>}
          {nf.kind === 'box' && <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div className="field" title="盒子有几行孔位（A 行开始），1–26；2ml 冻存盒常见 9 行。"><span className="label">行数(rows)</span><input className="input" type="number" min={1} max={26} value={nf.rows} onChange={e => setNf((s: any) => ({ ...s, rows: e.target.value }))} placeholder="如 9" /></div>
            <div className="field" title="盒子有几列孔位（数字列号），1–60；2ml 冻存盒常见 9 列。"><span className="label">列数(cols)</span><input className="input" type="number" min={1} max={60} value={nf.cols} onChange={e => setNf((s: any) => ({ ...s, cols: e.target.value }))} placeholder="如 9" /></div>
            <div className="muted" style={{ gridColumn: '1 / -1', fontSize: 'var(--fs-xs)' }}>填写行列将自动生成 A1.. 孔位；两格要么都填（正整数），要么都留空（之后在盒页「容量/孔位」里再设）。</div>
          </div>}
        </div>
      </Modal>

      <Modal open={boxOpen} onClose={() => setBoxOpen(false)} title="新建冻存盒"
        footer={<><button className="btn btn-ghost" onClick={() => setBoxOpen(false)}>取消</button>
          <button className="btn btn-primary" onClick={() => void createBoxes()} disabled={boxBusy}>
            {boxBusy ? '创建中…' : (boxBatch ? `批量创建${boxBatch ? `（${batchNames().length || '?'} 个）` : ''}` : '创建')}
          </button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field" title="冻存盒必须放在某台设备或某层/侧下面；这里只列出本页归属域的位置。">
            <span className="label">所属位置（设备 / 层·侧）</span>
            <select className="select" value={boxForm.parent_id} onChange={e => setBoxForm(s => ({ ...s, parent_id: e.target.value }))}>
              <option value="">请选择…</option>
              {boxOpts.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
            {boxErr && <span style={{ color: 'var(--danger)', fontSize: 'var(--fs-xs)', marginTop: 4, display: 'block' }}>{boxErr}</span>}
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={boxBatch} onChange={e => setBoxBatch(e.target.checked)} />
            <span>批量建盒（一次建多个：前缀 + 连续序号，如 st051、st052、st053…）</span>
          </label>
          {boxBatch ? (
            <div style={{ display: 'grid', gridTemplateColumns: '1.4fr 1fr 1fr 1fr', gap: 10 }}>
              <div className="field" title="新盒名字的公共前缀，如 st 或 HAAS。">
                <span className="label">名称前缀</span>
                <input className="input mono" value={boxBatchForm.prefix} onChange={e => setBoxBatchForm(s => ({ ...s, prefix: e.target.value }))} placeholder="如 st 或 HAAS" />
              </div>
              <div className="field" title="第一个盒子的序号，从 0 或 1 开始都行。">
                <span className="label">起始序号</span>
                <input className="input" type="number" min={0} value={boxBatchForm.start} onChange={e => setBoxBatchForm(s => ({ ...s, start: e.target.value }))} placeholder="1" />
              </div>
              <div className="field" title="一次建几个盒子，1–100。">
                <span className="label">数量</span>
                <input className="input" type="number" min={1} max={100} value={boxBatchForm.count} onChange={e => setBoxBatchForm(s => ({ ...s, count: e.target.value }))} placeholder="5" />
              </div>
              <div className="field" title="序号补零到几位：2 → 01、02；3 → 001。0 = 不补零。">
                <span className="label">补零位数</span>
                <input className="input" type="number" min={0} max={6} value={boxBatchForm.pad} onChange={e => setBoxBatchForm(s => ({ ...s, pad: e.target.value }))} placeholder="2" />
              </div>
              <div className="muted" style={{ gridColumn: '1 / -1', fontSize: 'var(--fs-xs)' }}>
                盒编码 = 盒名。{(() => { const ns = batchNames(); return ns.length ? `将创建：${ns.slice(0, 3).join('、')}${ns.length > 3 ? ` … ${ns[ns.length - 1]}` : ''}（共 ${ns.length} 个）` : '请填好前缀、序号、数量和补零位数后这里会预览名称。'; })()}
              </div>
            </div>
          ) : (
            <>
              <div className="field" title="盒名会显示在列表、下拉和打印的盒标签上；建议就填盒盖上写的编号，方便找。">
                <span className="label">盒名</span>
                <input className="input" value={boxForm.name} onChange={e => setBoxForm(s => ({ ...s, name: e.target.value }))} placeholder="如 st052 / 摇床2-新盒01" />
              </div>
              <div className="field" title="贴在盒外面的条码/二维码编号，扫码选盒、放回、打印盒标签都用它；留空就用盒名当编码。同一归属域内不能重复。">
                <span className="label">盒编码（可选，留空 = 同盒名）</span>
                <input className="input mono" value={boxForm.code} onChange={e => setBoxForm(s => ({ ...s, code: e.target.value }))} placeholder="如 HAAS0052" />
              </div>
            </>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div className="field" title="盒子有几行孔位（A 行开始，1–26）；2ml 冻存盒常见 9 行或 10 行。">
              <span className="label">行数</span>
              <input className="input" type="number" min={1} max={26} value={boxForm.rows} onChange={e => setBoxForm(s => ({ ...s, rows: e.target.value }))} placeholder="如 9" />
            </div>
            <div className="field" title="盒子有几列孔位（数字列号，1–60）；2ml 冻存盒常见 9 列或 10 列。">
              <span className="label">列数</span>
              <input className="input" type="number" min={1} max={60} value={boxForm.cols} onChange={e => setBoxForm(s => ({ ...s, cols: e.target.value }))} placeholder="如 9" />
            </div>
          </div>
          <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>
            行列保存后会立即生成 A1、A2… 孔位（9×9 = 81 孔），转管/放管时按空孔顺序放入。常见规格：2ml 盒 9×9 或 10×10；不确定就数一下盒里几行几列。建好会自动进入所属位置刷新列表。
          </div>
        </div>
      </Modal>

      <Modal open={editOpen} onClose={() => setEditOpen(false)} title="编辑冻存盒名称 / 编码"
        footer={<><button className="btn btn-ghost" onClick={() => setEditOpen(false)}>取消</button><button className="btn btn-primary" onClick={saveBoxInfo}>保存</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field" title="列表、放回、标签上显示的盒名；改名不影响盒里的冻存管。">
            <span className="label">盒名</span>
            <input className="input" value={editForm.name} onChange={e => setEditForm((s: any) => ({ ...s, name: e.target.value }))} placeholder="如 st001" />
          </div>
          <div className="field" title="贴在盒外面的条码编号：扫码枪扫它就能在巡检收尾里直接放回；打印盒标签时条码也用它。留空则条码印盒名。">
            <span className="label">盒编码（扫码 / 打印用）</span>
            <input className="input mono" value={editForm.code} onChange={e => setEditForm((s: any) => ({ ...s, code: e.target.value }))} placeholder="如 HAAS0001；留空则条码印盒名" />
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4, display: 'block' }}>
              建议和盒名一致或按实验室规则编号（字母+数字）；改完可在右上「打印盒标签」打一张贴到盒上。
            </span>
          </div>
        </div>
      </Modal>

      <Modal open={lvOpen} onClose={() => setLvOpen(false)} title="设置层数 / 双开门"
        footer={<><button className="btn btn-ghost" onClick={() => setLvOpen(false)}>取消</button><button className="btn btn-primary" onClick={saveLevels}>生成</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field"><span className="label">层数</span><input className="input" type="number" min={1} value={lvForm.count} onChange={e => setLvForm((s: any) => ({ ...s, count: e.target.value }))} placeholder="如 4" /></div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input type="checkbox" checked={!!lvForm.doubleDoor} onChange={e => setLvForm((s: any) => ({ ...s, doubleDoor: e.target.checked }))} />
            <span>双开门（每层分左/右两侧）</span>
          </label>
          <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>已存在的层/侧会被跳过（幂等），可在层/侧下新建冻存盒。不需要分层也可以直接在设备下建盒。</div>
        </div>
      </Modal>

      <Modal open={capOpen} onClose={() => setCapOpen(false)} title="冻存盒容量 / 孔位"
        footer={<>
          <button className="btn btn-ghost" onClick={() => setCapOpen(false)}>取消</button>
          <button className="btn btn-ghost" onClick={() => saveCapacity(true)}>仅补齐孔位</button>
          <button className="btn btn-primary" onClick={() => saveCapacity(false)}>保存并生成孔位</button>
        </>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div className="field"><span className="label">行数(rows)</span><input className="input" type="number" value={capForm.rows} onChange={e => setCapForm((s: any) => ({ ...s, rows: e.target.value }))} placeholder="如 8" /></div>
            <div className="field"><span className="label">列数(cols)</span><input className="input" type="number" value={capForm.cols} onChange={e => setCapForm((s: any) => ({ ...s, cols: e.target.value }))} placeholder="如 12" /></div>
          </div>
          <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>保存会按行列幂等生成 A1.. 孔位；「仅补齐孔位」按现有容量补齐，不删除任何孔位。</div>
        </div>
      </Modal>

      <Modal open={moveOpen} onClose={() => setMoveOpen(false)} title={isOperator ? '放回设备…' : '移动到…'}
        footer={<><button className="btn btn-ghost" onClick={() => setMoveOpen(false)}>取消</button><button className="btn btn-primary" onClick={doMove} disabled={!moveTarget}>{isOperator ? '放回' : '移动'}</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field" title="冻存盒只能放进设备或设备下的层/侧，不能与设备平级。">
            <span className="label">目标位置（设备 / 层·侧）</span>
            <select className="select" value={moveTarget} onChange={e => setMoveTarget(e.target.value)}>
              <option value="">请选择…</option>
              {moveOpts.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
            </select>
          </div>
          {isOperator ? (
            <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>巡检完成后，把当前冻存盒放回所选设备或层/侧之下。改名、新建等请联系管理员。</div>
          ) : (
            <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>把当前冻存盒移动到所选设备或层/侧之下。</div>
          )}
        </div>
      </Modal>
      <Modal open={delOpen} onClose={() => setDelOpen(false)} title="删除这个位置？"
        footer={<><button className="btn btn-ghost" onClick={() => setDelOpen(false)}>取消</button>
          <button className="btn btn-ghost" onClick={doDelete} style={{ color: 'var(--danger)', borderColor: 'var(--danger)' }}>确认删除</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-3)' }}>
          <div>要删除的是：<b>{trail.length ? trail[trail.length - 1].name : ''}</b>{nodeKind ? `（${kindZh(nodeKind)}）` : ''}</div>
          <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>
            只能删除「空」的位置：里面还有冻存盒或层/侧的会要求先删里面的；盒内的孔位会随盒一起删除；
            有冻存管（或 DNA 盒里有样品）的会被系统拒绝。删除后不可恢复。仅管理员可用此功能。
          </div>
        </div>
      </Modal>
      <ScanDialog open={boxScanOpen} onClose={() => setBoxScanOpen(false)} onCode={(c) => { scanQueue.enqueue(c); }}
        title="扫码找冻存盒（扫盒编码 / 条码 / 盒名）" noInput log={boxScanLog}
        pending={scanQState.pending} active={scanQState.active} />
      <ScanCandidateModal
        open={candOpen}
        onClose={() => closeBoxCandidates()}
        title="扫码找冻存盒：请核对后点选"
        hint={candHint}
        candidates={candItems.map(x => x.c)}
        onPick={(key) => {
          const it = candItems.find(x => x.c.key === key);
          if (it) { closeBoxCandidates(); locateBox(it.row, it.code); }
        }}
      />
    </div>
  );
}
