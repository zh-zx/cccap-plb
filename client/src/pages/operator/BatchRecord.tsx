import { useEffect, useRef, useState } from 'react';
import {
  ScanLine, Search, X, ClipboardList, Sprout, ArrowRightLeft, Snowflake, FlaskConical, AlertTriangle, Plus,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { api } from '../../api';
import { PageHeader, SectionCard, Modal, EmptyState, SkeletonLines, toast } from '../../components/ui';
import { ScanDialog, useUsbScan, type ScanLogEntry } from '../../components/Scan';
import {
  useDict, useIsolateSearch, IsoSearchResults, dictLabel,
  type IsoRow, type DictItem,
} from './shared';
import { localToday as today } from '../../time';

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
type BoxOption = { id: string; name: string; code: string; device: string; level: string; path: string; totalSlots: number; occupied: number };
type RawBox = { id: string; name?: string; code?: string; device?: string; level?: string | null; path?: string; totalSlots?: number; occupied?: number };
const mapBox = (b: RawBox): BoxOption => ({
  id: b.id,
  name: b.name || b.code || b.id,
  code: b.code || '',
  device: b.device || '',
  level: b.level || '',
  path: b.path || [b.device, b.level, b.name].filter(Boolean).join(' / '),
  totalSlots: b.totalSlots || 0,
  occupied: b.occupied || 0,
});
const boxLabelText = (b: BoxOption) => `${b.path || b.name}${b.code ? ` · 编码 ${b.code}` : ''}${b.totalSlots ? `（余 ${Math.max(0, b.totalSlots - b.occupied)} 孔）` : '（未设容量）'}`;
const boxMatchesTerm = (b: BoxOption, term: string) => {
  const t = term.trim().toLowerCase();
  if (!t) return true;
  return [b.name, b.code, b.path, b.device, b.level].some(x => (x || '').toLowerCase().includes(t));
};
type WorkRecord = { id: string; op_date: string; op_type: string; count: number; operator: string };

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
  const [boxesLoading, setBoxesLoading] = useState(false);
  const [boxesErr, setBoxesErr] = useState('');
  const [boxFilter, setBoxFilter] = useState('');
  const [boxScanOpen, setBoxScanOpen] = useState(false);
  const [boxScanLog, setBoxScanLog] = useState<ScanLogEntry[]>([]);
  // 转冻存管时「在这里直接新建冻存盒」（v1.30.6 #3）：操作员也能建，建完自动选中
  const [newBoxOpen, setNewBoxOpen] = useState(false);
  const [newBoxForm, setNewBoxForm] = useState({ parent_id: '', name: '', code: '', rows: '9', cols: '9' });
  const [newBoxBusy, setNewBoxBusy] = useState(false);
  const [locOpts, setLocOpts] = useState<{ id: string; label: string }[]>([]);
  const [locErr, setLocErr] = useState('');
  const [selected, setSelected] = useState<IsoRow[]>([]);
  const selectedRef = useRef<IsoRow[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [recent, setRecent] = useState<WorkRecord[]>([]);
  const [recentLoading, setRecentLoading] = useState(true);
  const lastScan = useRef({ code: '', at: 0 });
  const [scanLog, setScanLog] = useState<ScanLogEntry[]>([]); // 弹窗内回显：这支扫上没有（v1.20.13 需求 2）
  const pushScanLog = (code: string, ok: boolean, note?: string) =>
    setScanLog(l => [{ code, ok, note }, ...l].slice(0, 30));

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
  async function loadBoxes(silent = false) {
    if (!silent) setBoxesLoading(true);
    setBoxesErr('');
    try {
      const r = await api<{ rows: RawBox[] }>('/api/storage/boxes?domain=isolate&limit=500');
      setBoxes((r.rows || []).map(mapBox));
    } catch (e: any) {
      setBoxesErr(e?.message || '冻存盒列表加载失败');
    } finally {
      if (!silent) setBoxesLoading(false);
    }
  }
  useEffect(() => {
    if (opType === 'tube') void loadBoxes();
  }, [opType]);

  // 按盒编码 / 盒名 / 路径匹配冻存盒：编码或盒名精确命中优先，其次唯一模糊命中
  function matchBox(raw: string): { hit: BoxOption | null; ambiguous: boolean } {
    const t = (raw || '').trim().toLowerCase();
    if (!t) return { hit: null, ambiguous: false };
    const exact = boxes.filter(b => (b.code || '').trim().toLowerCase() === t || (b.name || '').trim().toLowerCase() === t);
    if (exact.length === 1) return { hit: exact[0], ambiguous: false };
    if (exact.length > 1) return { hit: null, ambiguous: true };
    const part = boxes.filter(b => boxMatchesTerm(b, t));
    if (part.length === 1) return { hit: part[0], ambiguous: false };
    return { hit: null, ambiguous: part.length > 1 };
  }
  const selectedBox = boxes.find(b => b.id === boxId) || null;
  const visibleBoxes = boxes.filter(b => b.id === boxId || boxMatchesTerm(b, boxFilter));

  function pickBox(hit: BoxOption, how: string) {
    setBoxId(hit.id);
    setBoxFilter('');
    const short = `${hit.name}${hit.code && hit.code !== hit.name ? `（编码 ${hit.code}）` : ''}`;
    toast(`${how}：${short}`, 'ok');
  }
  function handleBoxScan(raw: string) {
    const code = (raw || '').trim();
    if (!code) return;
    const { hit, ambiguous } = matchBox(code);
    if (hit) {
      pickBox(hit, '已选冻存盒');
      setBoxScanLog(l => [{ code, ok: true, note: `已选冻存盒：${hit.name}${hit.code ? `（编码 ${hit.code}）` : ''}` }, ...l].slice(0, 30));
      setBoxScanOpen(false);
    } else {
      const note = ambiguous ? '匹配到多个冻存盒，请在列表里筛选后点选' : '未找到匹配冻存盒（可点「新建冻存盒」先建）';
      setBoxScanLog(l => [{ code, ok: false, note }, ...l].slice(0, 30));
      toast(note, 'danger');
    }
  }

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
      await loadBoxes(true);
      setBoxId(r.id);
      setBoxFilter('');
      setNewBoxOpen(false);
      toast(`已新建冻存盒「${name}」（生成 ${r.generated} 个孔位），已自动选中`, 'ok');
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
    // 用 ref 同步去重：连续扫码时在同一渲染帧内也能正确累加
    if (selectedRef.current.some(x => x.id === r.id)) {
      toast(`${r.isolate_no} 已在列表中`, 'info');
      clearResults();
      return;
    }
    const next = [...selectedRef.current, r];
    selectedRef.current = next;
    setSelected(next);
    if (notify) toast(`已添加 ${r.isolate_no}`, 'ok');
    clearResults();
  }

  function remove(id: string) {
    const next = selectedRef.current.filter(x => x.id !== id);
    selectedRef.current = next;
    setSelected(next);
  }

  async function onScan(raw: string) {
    const code = (raw || '').trim();
    if (!code) return;
    const now = Date.now();
    // 摄像头会连续回调同一码：2.5 秒内忽略重复
    if (lastScan.current.code === code && now - lastScan.current.at < 2500) return;
    lastScan.current = { code, at: now };
    const rows = await search(code);
    if (rows.length === 1) {
      const dup = selectedRef.current.some(x => x.id === rows[0].id);
      pushScanLog(code, true, dup ? `${rows[0].isolate_no}（已在列表）` : rows[0].isolate_no);
      add(rows[0], true);           // 扫码命中唯一 → 直接入列，可继续扫下一支
    }
    else if (rows.length === 0) {
      // v1.30.6：转冻存管时扫到盒编码/盒名 → 自动当作「选择冻存盒」，不用再切换扫码窗
      const mb = opType === 'tube' ? matchBox(code) : { hit: null, ambiguous: false };
      if (mb.hit) {
        pickBox(mb.hit, '识别为冻存盒，已选中');
        pushScanLog(code, true, `识别为冻存盒：${mb.hit.name}${mb.hit.code ? `（编码 ${mb.hit.code}）` : ''}`);
      } else {
        pushScanLog(code, false, '未找到匹配菌株'); toast(`未找到匹配菌株：${code}`, 'danger');
      }
    }
    else { pushScanLog(code, false, `模糊匹配 ${rows.length} 条，请在页面点选`); setQ(code); setScanOpen(false); }  // 多条 → 关掉扫码，从结果中点选
  }
  // 弹窗开着也监听：扫码窗内无输入框（不弹平板输入法），扫码枪靠全局键盘监听；
  // 盒扫码弹窗开着时把键盘/扫码枪交给盒匹配，避免把盒码当菌株扫
  useUsbScan(onScan, !boxScanOpen);
  useUsbScan(handleBoxScan, boxScanOpen);

  function submitSearch() {
    if (!q.trim()) return;
    void search(q).then(rows => {
      if (rows.length === 1) add(rows[0]);
      else if (rows.length === 0) toast(`未找到匹配菌株：${q.trim()}`, 'danger');
    });
  }

  async function submit() {
    if (!selected.length) { toast('请先添加菌株', 'warn'); return; }
    setSubmitting(true);
    try {
      const r = await api<{
        id: string;
        count: number;
        requested?: number;
        tubesPlaced: number;
        statusRestored?: number;
        statusRestoreSkipped?: number;
        discardSkipped?: number;
        unplaced?: Array<{ id: string; isolate_no: string }>;
      }>('/api/work-records', {
        method: 'POST',
        body: JSON.stringify({
          op_type: opType,
          op_date: date,
          isolate_ids: selected.map(x => x.id),
          note: note.trim() || undefined,
          medium: medium || undefined,
          box_id: opType === 'tube' && boxId ? boxId : undefined,
          discard_status: opType === 'discard' ? discardStatus : undefined,
        }),
      });
      const placed = r.tubesPlaced ?? 0;
      const unplaced = Array.isArray(r.unplaced) ? r.unplaced : [];
      const restoredHint = r.statusRestored ? `（${r.statusRestored} 株自动恢复在保）` : '';
      const skippedHint = r.statusRestoreSkipped ? `（其中 ${r.statusRestoreSkipped} 株补录日期早于已有记录，只留历史留痕——不占孔位、不推时钟、当前状态不变）` : '';
      if (unplaced.length > 0) {
        const unplacedIds = new Set(unplaced.map(u => u.id));
        const remaining = selectedRef.current.filter(x => unplacedIds.has(x.id));
        selectedRef.current = remaining;
        setSelected(remaining);
        setBoxId('');
        toast(`已放管 ${placed} 株${restoredHint}${skippedHint}；剩余 ${unplaced.length} 株因盒满未入库，已保留在列表中，换个空盒直接再提交即可`, 'warn');
      } else {
        const discardSkipHint = r.discardSkipped
          ? `（其中 ${r.discardSkipped} 株停保日期早于之后已有的作业，只留历史、当前状态不变）`
          : '';
        toast(opType === 'discard'
          ? `已留痕更新 ${r.count - (r.discardSkipped || 0)} 株状态为「${discardStatus}」（历史记录完整保留）${discardSkipHint}`
          : `已记录 ${r.count} 株（放管 ${placed}）${restoredHint}${skippedHint}`, 'ok');
        selectedRef.current = [];
        setSelected([]); setNote('');
      }
      clearResults();
      void loadRecent();
    } catch (e: any) {
      // v1.30.2（P2-08）：满盒 409 现在是「部分成功」——历史补录项已在服务端正常留痕
      // （processedIds），只有需要落槽的菌株被拒（unplaced）。把已处理项从列表移除、
      // 未入库项保留，换个有空位的盒直接再提交即可；其余错误维持原样提示。
      const body = e?.body as { processedIds?: string[]; unplaced?: Array<{ id: string }> } | undefined;
      if (body && Array.isArray(body.processedIds) && body.processedIds.length) {
        const doneIds = new Set<string>(body.processedIds);
        const remaining = selectedRef.current.filter(x => !doneIds.has(x.id));
        selectedRef.current = remaining;
        setSelected(remaining);
        const unplacedN = Array.isArray(body.unplaced) ? body.unplaced.length : 0;
        const keptHint = unplacedN ? `，${unplacedN} 株未入库已保留在列表中` : '';
        toast(`${e.message}${keptHint}`, 'warn');
      } else {
        toast(e.message || '提交失败', 'danger');
      }
    } finally {
      setSubmitting(false);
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
        actions={<span className={`pill${selected.length ? ' ok' : ''}`}>已选 {selected.length} 株</span>}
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
                className="input mono" value={q} placeholder="输入菌株号 / 条码，回车添加"
                onChange={e => setQ(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') submitSearch(); }}
              />
              <button className="btn btn-ghost" onClick={submitSearch} disabled={!q.trim() || searching}>
                <Search size={16} /> 搜索
              </button>
            </div>
          </div>
        </div>
        <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 8 }}>
          支持扫码枪 / 摄像头连续扫码；重复菌株自动去重。
        </div>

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
              <select className="select" value={boxId} onChange={e => setBoxId(e.target.value)} style={{ flex: '1 1 280px', minWidth: 0 }}>
                <option value="">不放管，仅记录</option>
                {visibleBoxes.map(b => <option key={b.id} value={b.id}>{boxLabelText(b)}</option>)}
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
                placeholder="筛选冻存盒：输入盒名 / 编码 / 设备 / 层（如 st001、HAAS0001）"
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
            {!boxesLoading && !boxesErr && boxes.length === 0 && (
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 6, display: 'block' }}>
                还没有冻存盒：点上面「新建冻存盒」直接建一个；建好后会出现在列表里并自动选中。
              </span>
            )}
            {boxes.length > 0 && visibleBoxes.length === 0 && (
              <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 6, display: 'block' }}>
                没有筛选到「{boxFilter}」匹配的冻存盒：清空筛选，或点「新建冻存盒」添加新盒。
              </span>
            )}
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 8, display: 'block' }}>
              选盒三种方式：① 下拉或输入筛选 ② 点「扫码选盒」扫盒上条码/编码（也支持摄像头和拍照识别） ③ 在菌株扫码窗里直接扫盒编码——如果扫到的不是菌株号，会自动当成冻存盒编码选盒。
              列表里没有新盒子？点「新建冻存盒」填盒名、盒编码和行列（如 9×9），创建后自动选中。提交后按盒内空格顺序自动放管，孔位不足时只放能放下的。
            </span>
          </div>
        )}

        <div className="field" style={{ marginTop: 'var(--sp-4)' }}>
          <span className="label">备注（可选）</span>
          <input className="input" value={note} onChange={e => setNote(e.target.value)} placeholder="如同一批操作的分组、异常说明…" />
        </div>

        <div className="toolbar-row" style={{ justifyContent: 'space-between', marginTop: 'var(--sp-5)' }}>
          <span className="muted num" style={{ fontSize: 'var(--fs-sm)' }}>
            {opTypeTitle(opTypes, opType)} · {date} · 共 {selected.length} 株{opType === 'tube' && boxId ? '（提交时自动放管）' : ''}
          </span>
          <button className="btn btn-primary" disabled={!selected.length || submitting} onClick={submit}>
            {submitting ? '提交中…' : `提交录入（${selected.length} 株）`}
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

      <ScanDialog open={scanOpen} onClose={() => setScanOpen(false)} onCode={onScan} title="扫码添加菌株（可连续扫）" noInput log={scanLog} />
      <ScanDialog
        open={boxScanOpen} onClose={() => setBoxScanOpen(false)} onCode={handleBoxScan}
        title="扫码选择冻存盒（扫盒编码或盒名）" noInput log={boxScanLog}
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
