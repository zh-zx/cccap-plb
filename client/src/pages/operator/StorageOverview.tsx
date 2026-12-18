import { useEffect, useRef, useState } from 'react';
import type { ReactNode, CSSProperties } from 'react';
import { Boxes, Warehouse, ScanBox, ScanLine, ChevronRight, ArrowLeft } from 'lucide-react';
import { api } from '../../api';
import { PageHeader, EmptyState, SkeletonLines, Drawer, toast } from '../../components/ui';
import { ScanDialog, useUsbScan, type ScanLogEntry } from '../../components/Scan';
import { ScanCandidateModal, type ScanCandidate } from '../../components/ScanCandidateModal';
import { createScanQueue, type ScanQueue, type ScanQueueState } from '../../scan/queue';
import { lookupBoxes, boxDisplayName, boxSummary, type BoxLookupRow } from '../../boxLookup';

/* ---- 类型 ---- */
type BoxRow = { id: string; name: string; code?: string | null; totalSlots: number; occupied: number; isolates: number; abnormal: number; level?: string | null };
type CandItem = { c: ScanCandidate; row: BoxLookupRow; code: string };
type LevelRow = { id: string; name: string; code?: string; label: string; side: string | null; level: number | null; boxes: BoxRow[] };
type DeviceRow = { id: string; name: string; kind: string };
type TreeRow = { device: DeviceRow; boxes: BoxRow[]; levels?: LevelRow[] };
type Occ = {
  tubeId: string | null; medium?: string; isolateId: string | null; isolate_no: string | null;
  country: string | null; overdue: boolean; due_soon: boolean; abnormal: boolean;
  // F5：FTA DNA 占用（无冻存管的孔由样品 DNA 占位）
  kind?: string; sampleId?: string | null; sample_no?: string | null; result_status?: string | null;
};
type Cell = { slotId: string; name: string; code?: string; occupancy: Occ | null };
type GridData = { view: string; rows?: number | null; cols?: number | null; cells?: Cell[]; node?: { id: string; name: string; kind: string }; tiles?: any[] };

const KIND_ZH: Record<string, string> = {
  freezer: '冻存设备', incubator: '培养箱', tank: '液氮罐', cabinet: '存储柜', room: '房间', box: '冻存盒',
};
const kindZh = (k?: string) => (k && KIND_ZH[k]) || k || '设备';

/* ---- 盒内网格：矩阵 / 流式（与 Locations 页同规则）---- */
function layoutCells(cells: Cell[], rows?: number | null, cols?: number | null) {
  if (!rows || !cols) return { mode: 'flow' as const, matrix: [cells] as (Cell | null)[][], cols: cells.length };
  const map = new Map<string, Cell>();
  for (const c of cells) {
    const m = /^([A-Za-z]+)(\d+)$/.exec(c.name || c.code || '');
    if (m) {
      const r = m[1].toUpperCase().charCodeAt(0) - 65;
      const col = parseInt(m[2], 10) - 1;
      if (r >= 0 && r < rows && col >= 0 && col < cols) map.set(`${r}-${col}`, c);
    }
  }
  const matrix: (Cell | null)[][] = [];
  for (let r = 0; r < rows; r++) {
    const row: (Cell | null)[] = [];
    for (let col = 0; col < cols; col++) row.push(map.get(`${r}-${col}`) || null);
    matrix.push(row);
  }
  return { mode: 'matrix' as const, matrix, cols };
}

const wellClass = (c: Cell | null) => {
  if (!c || !c.occupancy) return 'iso-well empty';
  const o = c.occupancy;
  return `iso-well occupied ${o.overdue ? 'overdue' : o.due_soon ? 'soon' : 'ok'}${o.abnormal ? ' abn' : ''}`;
};
const wellTip = (c: Cell | null) => {
  if (!c || !c.occupancy) return c?.name || '空孔';
  const o = c.occupancy;
  // F5：FTA DNA 占用的孔（不是冻存管），提示样品号 + 结果状态
  if (o.kind === 'fta_dna') return [o.sample_no, o.result_status || 'FTA DNA 样品'].filter(Boolean).join(' · ');
  return [o.isolate_no, o.overdue ? '逾期' : o.due_soon ? '临期' : '在存', o.abnormal ? '异常' : null, o.country]
    .filter(Boolean).join(' · ');
};

/* ---- 等距 3D 卡片：顶面 + 右侧面 + 正面（可读内容）---- */
function IsoCard({ onClick, children }: { onClick?: () => void; children: ReactNode }) {
  return (
    <button type="button" className="iso3d" onClick={onClick}>
      <span className="iso3d-top" aria-hidden />
      <span className="iso3d-side" aria-hidden />
      <div className="iso3d-front">{children}</div>
    </button>
  );
}

function Bar({ pct, danger }: { pct: number; danger?: boolean }) {
  return <div className="iso-bar"><i style={{ width: `${pct}%`, background: danger ? 'var(--danger)' : undefined }} /></div>;
}

// v1.20.14 需求 3：同一 3D 视图按角色分两个入口——
//  operator（默认）：操作员工作台「存储查看」→ #/operator/storage，页头回病菌库储存位置 tab；
//  admin：管理员从病菌库点「3D 存储视图」→ #/isolate/3d（管理界面内渲染），页头回「储存位置」，
//  抽屉可跳台账（管理员本来就有病菌库权限，v1.20.13 误删的入口在管理侧恢复）。
export default function StorageOverview({ variant = 'operator' }: { variant?: 'operator' | 'admin' }) {
  const isAdminVariant = variant === 'admin';
  const [tree, setTree] = useState<TreeRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [device, setDevice] = useState<TreeRow | null>(null); // L2
  const [lv, setLv] = useState<LevelRow | null>(null);        // L2.5（层/侧，可空）
  const [box, setBox] = useState<BoxRow | null>(null);        // L3
  const [grid, setGrid] = useState<GridData | null>(null);
  const [gridLoading, setGridLoading] = useState(false);
  const [sel, setSel] = useState<{ occ: Occ; detail: any } | null>(null);
  // 扫码找盒（v1.30.6 #4）：扫盒编码/盒名 → 直接下钻到该盒的盒内孔位网格
  // v1.30.7：改服务端精确优先，模糊/多候选一律弹窗人工核对
  const [scanOpen, setScanOpen] = useState(false);
  const [scanLog, setScanLog] = useState<ScanLogEntry[]>([]);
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
      setScanLog(l => [{ code, ok: false, note }, ...l].slice(0, 30));
      toast(note, 'danger');
    },
  }));
  useEffect(() => scanQueue.subscribe(setScanQState), [scanQueue]);

  function loadTree(): Promise<TreeRow[]> {
    return api<{ tree: TreeRow[] }>('/api/storage/overview?domain=isolate').then(r => {
      const t = r.tree || []; setTree(t); return t;
    });
  }

  useEffect(() => {
    (async () => {
      try {
        // v1.20.10 存储分域：操作员 3D 视图只展示菌域（FTA DNA 的位置在 FTA 卡管理→DNA 存放位置）
        const r = await api<{ tree: TreeRow[] }>('/api/storage/overview?domain=isolate');
        setTree(r.tree || []);
      } catch { /* 空态 */ } finally { setLoading(false); }
    })();
  }, []);

  function openScan() {
    setScanLog([]); setScanOpen(true);
  }
  async function locateBox(hit: BoxLookupRow, code: string) {
    // 定位到设备/层/盒，并直接打开盒内孔位
    let treeNow: TreeRow[] = tree;
    try { treeNow = await loadTree(); } catch { /* 用旧树兜底 */ }
    const dev = treeNow.find(d => d.boxes.some(b => b.id === hit.id)) || treeNow.find(d => (d.levels || []).some(l => l.boxes.some(b => b.id === hit.id))) || null;
    const lv = dev ? (dev.levels || []).find(l => l.boxes.some(b => b.id === hit.id)) || null : null;
    const row = dev ? (dev.boxes.find(b => b.id === hit.id) || (lv ? lv.boxes.find(b => b.id === hit.id) : null)) : null;
    const nm = boxDisplayName(hit);
    const label = `${nm}${hit.code && hit.code !== nm ? `（编码 ${hit.code}）` : ''}${hit.path ? ` · ${hit.path}` : ''}`;
    setScanLog(l => [{ code, ok: true, note: `已定位：${label}` }, ...l].slice(0, 30));
    setDevice(dev); setLv(lv);
    setBox(row || {
      id: hit.id, name: nm, code: hit.code || '',
      totalSlots: hit.totalSlots || 0, occupied: hit.occupied || 0,
      isolates: hit.isolates || 0, abnormal: hit.abnormal || 0,
    });
    setScanOpen(false);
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
  function openScanCandidates(hint: string, items: CandItem[]) {
    scanQueue.pause();
    setCandHint(hint);
    setCandItems(items);
    setCandOpen(true);
    setScanOpen(false);
  }
  function closeScanCandidates() {
    setCandOpen(false);
    scanQueue.resume();
  }
  async function handleScanCode(raw: string) {
    const code = (raw || '').trim(); if (!code) return;
    try {
      // 1) 服务端精确匹配（盒编码 / 盒名完全一致，大小写不敏感）
      const ex = await lookupBoxes({ domain: 'isolate', exactTerm: code, limit: 20 });
      if (ex.rows.length === 1) { await locateBox(ex.rows[0], code); return; }
      if (ex.rows.length > 1) {
        setScanLog(l => [{ code, ok: false, note: `命中 ${ex.total || ex.rows.length} 个同名/同码冻存盒，请核对后点选` }, ...l].slice(0, 30));
        openScanCandidates(
          `有 ${ex.total} 个冻存盒的编码或名称与「${code}」完全一致（可能历史数据重复），系统不会自动定位；请核对名称、编码和位置后点选。`,
          ex.rows.map(r => boxCandItem(r, code)),
        );
        return;
      }
      // 2) 精确 0 条 → 模糊候选（一律人工核对）
      const fz = await lookupBoxes({ domain: 'isolate', q: code, limit: 20 });
      if (fz.rows.length === 0) {
        const note = '未找到匹配的冻存盒（请确认扫的是盒上的编码/条码/盒名）';
        setScanLog(l => [{ code, ok: false, note }, ...l].slice(0, 30));
        toast(note, 'danger');
        return;
      }
      const more = fz.total > fz.rows.length ? `（共 ${fz.total} 条，仅显示前 ${fz.rows.length} 条，可输入更完整的编码缩小范围）` : '';
      setScanLog(l => [{ code, ok: false, note: `模糊匹配到 ${fz.total} 个冻存盒，请核对后点选` }, ...l].slice(0, 30));
      openScanCandidates(
        `没有完全一致的盒编码/盒名，以下是模糊匹配到的 ${fz.total} 个冻存盒${more}，系统不会自动定位；请核对名称、编码和位置后点选。`,
        fz.rows.map(r => boxCandItem(r, code)),
      );
    } catch (e: any) {
      const note = e?.message || '查盒失败，请稍后重试';
      setScanLog(l => [{ code, ok: false, note }, ...l].slice(0, 30));
      toast(note, 'danger');
    }
  }
  scanHandlerRef.current = handleScanCode;
  useUsbScan((c) => { scanQueue.enqueue(c); }, scanOpen && !candOpen);

  // L3：拉取盒内孔位网格
  useEffect(() => {
    if (!box) { setGrid(null); return; }
    let alive = true;
    setGridLoading(true);
    (async () => {
      try {
        const d = await api<GridData>(`/api/locations/${box.id}/grid`);
        if (alive) setGrid(d);
      } catch { if (alive) setGrid(null); } finally { if (alive) setGridLoading(false); }
    })();
    return () => { alive = false; };
  }, [box]);

  async function openWell(o: Occ) {
    if (!o.isolateId) return;
    setSel({ occ: o, detail: null });
    try { const d = await api(`/api/isolates/${o.isolateId}`); setSel({ occ: o, detail: d }); } catch { /* 保留概要 */ }
  }

  const deviceCount = tree.length;
  const boxCount = tree.reduce((n, t) => n + t.boxes.length, 0);
  const occupiedTotal = tree.reduce((n, t) => n + t.boxes.reduce((m, b) => m + b.occupied, 0), 0);
  const slotTotal = tree.reduce((n, t) => n + t.boxes.reduce((m, b) => m + b.totalSlots, 0), 0);
  const abnormalBoxes = tree.reduce((n, t) => n + t.boxes.filter(b => b.abnormal > 0).length, 0);

  // 层级：devices → (levels) → boxes → grid。旧结构（盒直接挂设备）跳过 levels。
  const hasLevels = !!(device?.levels && device.levels.length > 0);
  const stage: 'devices' | 'levels' | 'boxes' | 'grid' =
    box ? 'grid' : lv ? 'boxes' : device ? (hasLevels ? 'levels' : 'boxes') : 'devices';
  const boxesToShow = lv ? lv.boxes : (device?.boxes || []);

  // 返回上一级：盒内 → 盒列表 →（层 →）设备列表。盒直接挂设备时跳过层。
  function goBack() {
    if (box) setBox(null);
    else if (lv) setLv(null);
    else if (device) setDevice(null);
  }

  return (
    <div className="fade-up">
      <PageHeader
        eyebrow={isAdminVariant ? '资源 · 存储' : '操作员 · 存储'}
        title="存储等距视图"
        subtitle="培养箱 → 冻存盒 → 盒内孔位；颜色即到期状态，红环为异常（未解决的巡检）。点任意层级逐级下钻。"
        actions={!loading ? (
          <div className="badge-group">
            <button className="btn btn-ghost btn-sm" onClick={() => void openScan()} title="扫盒上的条码/二维码或输入盒编码、盒名，直接跳到该盒的盒内孔位"><ScanLine size={16} />扫码找盒</button>
            {/* v1.20.14 需求 3：按入口角色给对应的返回目标——管理侧回「储存位置」tab，操作员侧回病菌库储存位置 */}
            {isAdminVariant
              ? <a className="btn btn-ghost btn-sm" href="#/isolate?tab=locations">← 返回储存位置</a>
              : <a className="btn btn-ghost btn-sm" href="#/isolate?tab=locations">← 返回病菌库</a>}
            <span className="muted num" style={{ fontSize: 'var(--fs-sm)' }}>
              {deviceCount} 台设备 · {boxCount} 个盒 · 占用 {occupiedTotal}/{slotTotal}{abnormalBoxes > 0 ? ` · ${abnormalBoxes} 盒异常` : ''}
            </span>
          </div>
        ) : undefined}
      />

      {loading ? (
        <div className="card card-pad"><SkeletonLines rows={5} /></div>
      ) : tree.length === 0 ? (
        <div className="card card-pad">
          <EmptyState icon={<Warehouse size={20} />} title="暂无存储设备"
            hint="还没有设备：请到「病菌库 → 储存位置」新建设备（如 摇床1 / 冰箱1），再点那里的「新建冻存盒」；建好后这里会显示等距占用视图，也可以用上面的「扫码找盒」直接定位。" />
        </div>
      ) : (
        <>
          {/* 返回上一级：醒目按钮，任何非顶层层级都显示（v1.20.12 需求 1——面包屑太淡，用户感知不到返回功能） */}
          <div className="iso-crumbs">
            {stage !== 'devices' && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={goBack}
                style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600, background: 'var(--surface-2)', border: '1px solid var(--border-strong)' }}>
                <ArrowLeft size={15} /> 返回上一级
              </button>
            )}
            <button type="button" className={`iso-crumb${stage === 'devices' ? ' current' : ''}`}
              onClick={() => { setDevice(null); setLv(null); setBox(null); }}>培养箱</button>
            {device && <span className="iso-sep">/</span>}
            {device && (
              <button type="button" className={`iso-crumb${stage === 'levels' || (stage === 'boxes' && !lv) ? ' current' : ''}`}
                onClick={() => { setLv(null); setBox(null); }}>{device.device.name}</button>
            )}
            {lv && <span className="iso-sep">/</span>}
            {lv && (
              <button type="button" className={`iso-crumb${stage === 'boxes' ? ' current' : ''}`}
                onClick={() => setBox(null)}>{lv.label}</button>
            )}
            {box && <span className="iso-sep">/</span>}
            {box && <span className="iso-crumb current">盒内 · {box.name}</span>}
          </div>

          <div key={stage} className="fade-up">
            {/* L1 — 培养箱（设备） */}
            {stage === 'devices' && (
              <div className="iso-grid">
                {tree.map((t, i) => {
                  const occ = t.boxes.reduce((m, b) => m + b.occupied, 0);
                  const tot = t.boxes.reduce((m, b) => m + b.totalSlots, 0);
                  const abn = t.boxes.reduce((m, b) => m + b.abnormal, 0);
                  const pct = tot > 0 ? Math.min(100, Math.round((occ / tot) * 100)) : 0;
                  return (
                    <div key={t.device.id} className="reveal" style={{ '--i': i } as CSSProperties}>
                      <IsoCard onClick={() => { setDevice(t); setLv(null); setBox(null); }}>
                        {abn > 0 && <span className="iso3d-dot" title={`${abn} 处异常`} aria-hidden />}
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <ScanBox size={17} style={{ color: 'var(--accent-strong)', flex: '0 0 auto' }} />
                          <span className="eyebrow" style={{ margin: 0 }}>{kindZh(t.device.kind)}</span>
                        </div>
                        <div style={{ fontWeight: 700, fontSize: 'var(--fs-lg)', lineHeight: 1.25, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {t.device.name}
                        </div>
                        <div style={{ marginTop: 'auto', display: 'grid', gap: 6 }}>
                          <div className="muted num" style={{ fontSize: 'var(--fs-xs)', display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                            <span>{t.boxes.length} 个盒 · 占用 {occ}/{tot}</span>
                            <span>{pct}%</span>
                          </div>
                          <Bar pct={pct} danger={abn > 0} />
                        </div>
                      </IsoCard>
                    </div>
                  );
                })}
              </div>
            )}

            {/* L2 — 层/侧 */}
            {stage === 'levels' && device && (
              <div className="iso-grid">
                {device.levels!.map((l, i) => {
                  const occ = l.boxes.reduce((m, b) => m + b.occupied, 0);
                  const tot = l.boxes.reduce((m, b) => m + b.totalSlots, 0);
                  const abn = l.boxes.reduce((m, b) => m + b.abnormal, 0);
                  const pct = tot > 0 ? Math.min(100, Math.round((occ / tot) * 100)) : 0;
                  return (
                    <div key={l.id} className="reveal" style={{ '--i': i } as CSSProperties}>
                      <IsoCard onClick={() => { setLv(l); setBox(null); }}>
                        {abn > 0 && <span className="iso3d-dot" title={`${abn} 处异常`} aria-hidden />}
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                          <span className="eyebrow" style={{ margin: 0 }}>{l.side ? `层/侧 · ${l.side === 'L' ? '左' : '右'}` : '层'}</span>
                          {abn > 0 ? <span className="pill danger">异常 {abn}</span> : <span className="pill ok">正常</span>}
                        </div>
                        <div style={{ fontWeight: 700, fontSize: 'var(--fs-lg)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {l.label}
                        </div>
                        <div style={{ marginTop: 'auto', display: 'grid', gap: 6 }}>
                          <div className="muted num" style={{ fontSize: 'var(--fs-xs)', display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                            <span>{l.boxes.length} 个盒 · 占用 {occ}/{tot}</span>
                            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>{pct}% <ChevronRight size={13} /></span>
                          </div>
                          <Bar pct={pct} danger={abn > 0} />
                        </div>
                      </IsoCard>
                    </div>
                  );
                })}
              </div>
            )}

            {/* L3 — 冻存盒 */}
            {stage === 'boxes' && device && (
              boxesToShow.length === 0 ? (
                <div className="card card-pad"><EmptyState icon={<Boxes size={20} />} title="这里暂无冻存盒"
                  hint="还没有盒子：到「病菌库 → 储存位置」点「新建冻存盒」添加（转冻存管页也能直接新建）；点上方面包屑可返回上一层。" /></div>
              ) : (
                <div className="iso-grid">
                  {boxesToShow.map((b, i) => {
                    const pct = b.totalSlots > 0 ? Math.min(100, Math.round((b.occupied / b.totalSlots) * 100)) : 0;
                    const bad = b.abnormal > 0;
                    return (
                      <div key={b.id} className="reveal" style={{ '--i': i } as CSSProperties}>
                        <IsoCard onClick={() => setBox(b)}>
                          {bad && <span className="iso3d-dot" title={`${b.abnormal} 处异常`} aria-hidden />}
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                            <span className="eyebrow" style={{ margin: 0 }}>{!lv && b.level ? `冻存盒 · ${b.level}` : '冻存盒'}</span>
                            {bad ? <span className="pill danger">异常 {b.abnormal}</span> : <span className="pill ok">正常</span>}
                          </div>
                          <div style={{ fontWeight: 700, fontSize: 'var(--fs-lg)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {b.name}
                          </div>
                          {b.code && b.code !== b.name && (
                            <div className="muted mono" style={{ fontSize: 'var(--fs-xs)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>编码 {b.code}</div>
                          )}
                          <div style={{ marginTop: 'auto', display: 'grid', gap: 6 }}>
                            <div className="muted num" style={{ fontSize: 'var(--fs-xs)', display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                              <span>{b.isolates} 株在存 · {b.occupied}/{b.totalSlots}{b.totalSlots === 0 ? '（无孔位）' : ''}</span>
                              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>{pct}% <ChevronRight size={13} /></span>
                            </div>
                            <Bar pct={pct} danger={bad} />
                          </div>
                        </IsoCard>
                      </div>
                    );
                  })}
                </div>
              )
            )}

            {/* L4 — 盒内孔位（等距平面） */}
            {stage === 'grid' && box && (
              <div className="card card-pad">
                {gridLoading || !grid ? (
                  <SkeletonLines rows={4} />
                ) : grid.view !== 'cells' ? (
                  <EmptyState icon={<Boxes size={20} />} title="该节点不是冻存盒" hint="返回上一层重新选择" />
                ) : (grid.cells?.length ?? 0) === 0 ? (
                  <EmptyState icon={<Boxes size={20} />} title="盒内暂无孔位" hint="该冻存盒还没设置行列：请管理员或编辑在「病菌库 → 储存位置」进入这个盒，点「容量/孔位」填行列（如 9×9）后就会自动生成孔位。" />
                ) : (
                  <>
                    <div className="legend">
                      <span className="label">图例</span>
                      <span><i style={{ background: 'var(--surface-2)' }} />空</span>
                      <span><i style={{ background: 'var(--accent)' }} />在存</span>
                      <span><i style={{ background: 'var(--warn)' }} />临期</span>
                      <span><i style={{ background: 'var(--danger)' }} />逾期</span>
                      <span><i style={{ background: 'var(--surface)', boxShadow: '0 0 0 2px var(--danger)' }} />异常</span>
                    </div>
                    {(() => {
                      const { mode, matrix, cols } = layoutCells(grid.cells || [], grid.rows, grid.cols);
                      const dispCols = mode === 'matrix' ? cols : Math.min(Math.max(1, grid.cells?.length || 1), 12);
                      return (
                        <div className="iso-scene">
                          <div className="iso-plane" style={{ gridTemplateColumns: `repeat(${Math.max(1, dispCols)}, 30px)` }}>
                            {matrix.flatMap((row, ri) => row.map((c, ci) => (
                              <div
                                key={c?.slotId || `${ri}-${ci}`}
                                className={wellClass(c)}
                                title={wellTip(c)}
                                onClick={() => c?.occupancy && openWell(c.occupancy)}
                              />
                            )))}
                          </div>
                        </div>
                      );
                    })()}
                  </>
                )}
              </div>
            )}
          </div>
        </>
      )}

      {/* 扫码找盒（v1.30.6 #4） */}
      <ScanDialog open={scanOpen} onClose={() => setScanOpen(false)} onCode={(c) => { scanQueue.enqueue(c); }}
        title="扫码找冻存盒（扫盒编码 / 条码 / 盒名）" noInput log={scanLog}
        pending={scanQState.pending} active={scanQState.active} />
      <ScanCandidateModal
        open={candOpen}
        onClose={() => closeScanCandidates()}
        title="扫码找冻存盒：请核对后点选"
        hint={candHint}
        candidates={candItems.map(x => x.c)}
        onPick={(key) => {
          const it = candItems.find(x => x.c.key === key);
          if (it) { closeScanCandidates(); void locateBox(it.row, it.code); }
        }}
      />

      {/* 孔位详情 */}
      <Drawer
        open={!!sel}
        onClose={() => setSel(null)}
        title={`菌株 ${sel?.occ.isolate_no || ''}`}
        footer={
          // v1.20.14 需求 3：管理侧恢复「去病菌库台账」入口（管理员有病菌库权限，落到台账后搜菌株号）；
          // 操作员侧维持只有「关闭」——操作员路由白名单不含病菌库台账，跳了也会被弹回
          <div className="badge-group">
            {isAdminVariant && <a className="btn btn-ghost" href="#/isolate">去病菌库台账 →</a>}
            <button className="btn btn-ghost" onClick={() => setSel(null)}>关闭</button>
          </div>
        }
      >
        {sel && (
          <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
            {sel.occ.abnormal && (
              <div className="card card-pad" style={{ borderColor: 'var(--danger)', boxShadow: 'none', display: 'flex', alignItems: 'center', gap: 10 }}>
                <span className="iso3d-dot" style={{ position: 'static', boxShadow: 'none' }} aria-hidden />
                <span style={{ color: 'var(--danger)', fontWeight: 600 }}>该菌株有未解决的巡检异常</span>
              </div>
            )}
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div><div className="label">菌株号</div><div className="num">{sel.occ.isolate_no || '—'}</div></div>
              <div><div className="label">地区</div><div>{sel.occ.country || sel.detail?.isolate?.country || '—'}</div></div>
              <div><div className="label">介质</div><div>{sel.occ.medium || '—'}</div></div>
              <div><div className="label">状态</div>
                <div><span className={`pill ${sel.occ.overdue ? 'danger' : sel.occ.due_soon ? 'warn' : 'ok'}`}>
                  {sel.occ.overdue ? '逾期' : sel.occ.due_soon ? '临期' : '在存'}
                </span></div>
              </div>
              <div><div className="label">最近活化</div><div className="num">{sel.detail?.isolate?.last_activation_date || '—'}</div></div>
              <div><div className="label">到期</div><div className="num">{sel.detail?.due?.due_date || '—'}</div></div>
            </div>
          </div>
        )}
      </Drawer>
    </div>
  );
}
