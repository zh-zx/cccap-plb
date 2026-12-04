import { useEffect, useState } from 'react';
import { api } from '../../api';
import { Drawer, Modal, EmptyState, toast, SubHeader } from '../../components/ui';
import { ArrowLeft, Boxes, Plus, Layers, Move, Grid3x3, Trash2, Pencil, Printer } from 'lucide-react';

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

type DomainKey = 'isolate' | 'fta_dna';
// 存储分域（v1.20.10 拆分）：本组件只服务一个域——晚疫病菌菌株库页面固定「菌域」，
// FTA 卡管理页固定「FTA DNA 域」；跨域混排的页签已取消，FTA DNA 的位置树管理入口在 FTA 卡管理。
const DOMAIN_TEXT: Record<DomainKey, { title: string; hint: string; emptyHint: string }> = {
  isolate: {
    title: '储存位置',
    hint: '层级由外到内：设备（冰箱、摇床、培养箱等）→ 层/侧（可选）→ 冻存盒 → 孔位（冻存管）；冻存盒必须放在设备里，不能与设备平级。颜色即到期状态，点有菌的孔位查看菌株。',
    emptyHint: '这台设备还没有冻存盒，点右上「新建」添加（或先设置层数/双开门）',
  },
  fta_dna: {
    title: 'DNA 存放位置',
    hint: '存放 FTA 卡提取的 DNA（样品列表「DNA 保存位置」用的就是这里）。层级由外到内：设备 → 层/侧（可选）→ 盒 → 孔位；盒必须放在设备里。',
    emptyHint: '这里还没有设备，点右上「新建」添加',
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

  async function load() {
    // 树/根列表类请求带域过滤；进入具体节点后的 grid 是节点内子接口，不需要 domain 参数
    const d = current ? await api(`/api/locations/${current}/grid`) : await api(`/api/locations/grid?domain=${domain}`);
    setData(d);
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
  async function openAdd() {
    const kinds = allowedKinds();
    if (!kinds) { toast('盒内孔位由「容量/孔位」按行列自动生成，不用手工建', 'warn'); return; }
    setNf({ kind: kinds[0][0], name: '', code: '', rows: '', cols: '' });
    setAddOpen(true);
  }
  async function add() {
    const meta: any = {}; if (nf.kind === 'box' && nf.rows && nf.cols) { meta.rows = +nf.rows; meta.cols = +nf.cols; }
    // 根级建设备带上本页固定域；子节点不传——后端强制继承父域
    const topDomain = current ? null : domain;
    await api('/api/locations', { method: 'POST', body: JSON.stringify({ kind: nf.kind, name: nf.name, ...(nf.kind === 'box' && nf.code.trim() ? { code: nf.code.trim() } : {}), parent_id: current, meta, ...(topDomain ? { domain: topDomain } : {}) }) });
    setAddOpen(false); setNf({ kind: 'device', name: '', code: '', rows: '', cols: '' }); load(); toast('已创建', 'ok');
  }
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
  const newLabel = kinds?.[0]?.[1] || '';

  return (
    <div>
      <SubHeader title={text.title} hint={text.hint} actions={
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {/* v1.20.14 需求 3：3D 视图按角色分流——管理员/编辑进管理侧 #/isolate/3d（管理界面内渲染，
              返回按钮回本 tab）；操作员仍走操作员页 #/operator/storage（其返回按钮回储存位置 tab） */}
          {domain === 'isolate' && <a className="btn btn-ghost btn-sm" href={isOperator ? '#/operator/storage' : '#/isolate/3d'}><Boxes size={16} />3D 存储视图</a>}
          {trail.length > 0 && <button className="btn btn-ghost btn-sm" onClick={up}><ArrowLeft size={16} />上级</button>}
          {isAdmin && current && <button className="btn btn-ghost btn-sm" onClick={() => setDelOpen(true)} style={{ color: 'var(--danger)' }}><Trash2 size={16} />删除</button>}
          {canWrite && nodeKind === 'device' && <button className="btn btn-ghost btn-sm" onClick={() => { setLvForm({ count: 1, doubleDoor: false }); setLvOpen(true); }}><Layers size={16} />设置层数/双开门</button>}
          {canWrite && isBox && <button className="btn btn-ghost btn-sm" onClick={() => { setCapForm({ rows: data?.rows || '', cols: data?.cols || '' }); setCapOpen(true); }}><Grid3x3 size={16} />容量/孔位</button>}
          {canWrite && isBox && <button className="btn btn-ghost btn-sm" onClick={() => { setEditForm({ name: data?.node?.name || '', code: data?.node?.code || '' }); setEditOpen(true); }}><Pencil size={16} />编辑名称/编码</button>}
          {canWrite && isBox && <a className="btn btn-ghost btn-sm" href={`#/print?kind=storage_box&box_ids=${current}`}><Printer size={16} />打印盒标签</a>}
          {canWrite && isBox && <button className="btn btn-ghost btn-sm" onClick={openMove}><Move size={16} />移动到…</button>}
          {isOperator && domain === 'isolate' && isBox && <button className="btn btn-ghost btn-sm" onClick={openMove}><Move size={16} />放回设备…</button>}
          {canWrite && kinds && <button className="btn btn-primary btn-sm" onClick={openAdd}><Plus size={16} />新建{newLabel}</button>}
        </div>} />

      <div className="muted" style={{ marginBottom: 'var(--sp-4)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        <span>{trail.length ? trail.map(t => t.name).join(' / ') : '根目录 · 设备'}</span>
        {isBox && data?.node?.code && <span className="pill mono">编码 {data.node.code}</span>}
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
        ) : <div className="card"><EmptyState icon={<Boxes size={20} />} title="这里还没有设备" hint={text.emptyHint} /></div>
      ) : (
        <>
          <div className="legend">
            <span className="label">图例</span>
            <span><i style={{ background: 'var(--accent)' }} />在存</span>
            <span><i style={{ background: 'var(--warn)' }} />临期(30天)</span>
            <span><i style={{ background: 'var(--danger)' }} />逾期</span>
            <span><i style={{ background: 'var(--surface-2)' }} />空孔</span>
          </div>
          {(() => { const { mode, matrix } = layoutCells(data.cells || [], data.rows, data.cols); return (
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
      )}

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
        footer={<><button className="btn btn-ghost" onClick={() => setAddOpen(false)}>取消</button><button className="btn btn-primary" onClick={add}>创建</button></>}>
        <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
          <div className="field" title="层级固定：根级只能建设备；设备下建盒或层/侧；层/侧下建盒；盒内孔位由「容量/孔位」自动生成。">
            <span className="label">类型</span>
            <select className="select" value={nf.kind} onChange={e => setNf((s: any) => ({ ...s, kind: e.target.value }))}>
              {(kinds || []).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
            <span className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4, display: 'block' }}>
              层级由外到内：设备 → 层/侧（可选）→ 冻存盒 → 孔位；冻存盒不能与设备平级。
            </span>
          </div>
          <div className="field"><span className="label">名称</span><input className="input" value={nf.name} onChange={e => setNf((s: any) => ({ ...s, name: e.target.value }))} placeholder={nf.kind === 'box' ? '如 st001' : nf.kind === 'level' ? '如 1层·左' : '如 冰箱1 / 摇床1 / 培养箱1'} /></div>
          {nf.kind === 'box' && <div className="field" title="盒外面贴的条码编号，用来扫码放回和打印盒标签；可以留空，之后在盒页里补。">
            <span className="label">盒编码（可选，打印 / 扫码用）</span>
            <input className="input mono" value={nf.code} onChange={e => setNf((s: any) => ({ ...s, code: e.target.value }))} placeholder="如 HAAS0001；留空则条码印盒名" />
          </div>}
          {nf.kind === 'box' && <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div className="field"><span className="label">行数(rows)</span><input className="input" type="number" value={nf.rows} onChange={e => setNf((s: any) => ({ ...s, rows: e.target.value }))} placeholder="如 8" /></div>
            <div className="field"><span className="label">列数(cols)</span><input className="input" type="number" value={nf.cols} onChange={e => setNf((s: any) => ({ ...s, cols: e.target.value }))} placeholder="如 12" /></div>
            <div className="muted" style={{ gridColumn: '1 / -1', fontSize: 'var(--fs-xs)' }}>填写行列将自动生成 A1.. 孔位。</div>
          </div>}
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
    </div>
  );
}
