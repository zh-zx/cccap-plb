import { useEffect, useRef, useState } from 'react';
import {
  ScanLine, Search, X, ClipboardList, Sprout, ArrowRightLeft, Snowflake, FlaskConical, AlertTriangle,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { api } from '../../api';
import { PageHeader, SectionCard, EmptyState, SkeletonLines, toast } from '../../components/ui';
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

type BoxOption = { id: string; label: string };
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

  // 转冻存管时才需要“目标冻存盒”：经 storage/overview 拉全量 设备→层/侧→盒（含余孔提示，只取菌域）
  useEffect(() => {
    if (opType !== 'tube' || boxes.length) return;
    (async () => {
      try {
        const r = await api<{ tree: any[] }>('/api/storage/overview?domain=isolate');
        const out: BoxOption[] = [];
        for (const d of r.tree || []) {
          const dName = d.device?.name || '设备';
          for (const b of d.boxes || []) {
            const free = Math.max(0, (b.totalSlots || 0) - (b.occupied || 0));
            out.push({ id: b.id, label: `${dName}${b.level ? ' / ' + b.level : ''} / ${b.name}${b.totalSlots ? `（余 ${free} 孔）` : ''}` });
          }
        }
        setBoxes(out);
      } catch { /* 位置加载失败时仍可提交，只是不放管 */ }
    })();
  }, [opType, boxes.length]);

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
    else if (rows.length === 0) { pushScanLog(code, false, '未找到匹配菌株'); toast(`未找到匹配菌株：${code}`, 'danger'); }
    else { pushScanLog(code, false, `模糊匹配 ${rows.length} 条，请在页面点选`); setQ(code); setScanOpen(false); }  // 多条 → 关掉扫码，从结果中点选
  }
  useUsbScan(onScan, true); // 弹窗开着也监听：扫码窗内无输入框（不弹平板输入法），扫码枪靠全局键盘监听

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

        {/* 转冻存管：先加好菌株，再选盒（v1.20.12 需求 4——「冻存管入冻存盒」的操作顺序） */}
        {opType === 'tube' && (
          <div className="field" style={{ marginTop: 'var(--sp-4)' }}>
            <span className="label">放入冻存盒（可选）</span>
            <select className="select" value={boxId} onChange={e => setBoxId(e.target.value)}>
              <option value="">不放管，仅记录</option>
              {boxes.map(b => <option key={b.id} value={b.id}>{b.label}</option>)}
            </select>
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4, display: 'block' }}>
              先在上面扫码或搜索把菌株加进列表，再在这里选盒子；提交后按盒内空格顺序自动放管，孔位不足时只放能放下的。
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
    </div>
  );
}
