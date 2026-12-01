import { useEffect, useRef, useState } from 'react';
import type { ChangeEvent, CSSProperties, PointerEvent as RPointerEvent } from 'react';
import { LayoutTemplate } from 'lucide-react';
import { api } from '../../api';
import { toast, EmptyState } from '../../components/ui';

type ElemType = 'text' | 'barcode';
interface Elem { type: ElemType; bind?: string; value?: string; symbology?: string; x: number; y: number; w?: number; h?: number; fontSize?: number }
interface Draft { id: string | null; name: string; type: string; width: number; height: number; shape: string; dpi: number; output_kind: string; is_preset: boolean; elements: Elem[] }
interface TemplateRow { id: string; name: string; type?: string; width?: number; height?: number; shape?: string; dpi?: number; output_kind?: string; elements_json?: string; is_preset?: number; version?: number }

// 可绑定字段（培养物）：value=引擎使用的 key，label=中文显示
const BIND_FIELDS: [string, string][] = [
  ['isolate_no', '菌株号'], ['code', '条码内容 (=菌株号)'], ['isolation_year', '分离年'], ['medium', '介质'],
  ['generation', '代数'], ['last_activation_date', '最近活化'], ['location', '库位'], ['country', '地区'],
  ['host', '寄主'], ['variety', '品种'], ['date', '日期'], ['batch', '批次'], ['处理编号', '处理编号'],
];
// 码制：显示名 -> 引擎使用的小写值（与后端 SYM 映射一致）
const SYMBOLOGIES: [string, string][] = [
  ['code128', 'Code128'], ['code39', 'Code39'], ['ean13', 'EAN13'], ['upc', 'UPC'],
  ['qr', 'QR'], ['datamatrix', 'DataMatrix'], ['pdf417', 'PDF417'],
];
const bindLabel = (v?: string) => BIND_FIELDS.find(([k]) => k === v)?.[1] || v || '未选字段';
const symLabel = (v?: string) => SYMBOLOGIES.find(([k]) => k === v)?.[1] || v || 'Code128';

const R = (n: number) => Math.max(0, Math.round(n * 10) / 10); // 坐标mm：四舍五入0.1、非负

const blankDraft = (): Draft => ({
  id: null, name: '', type: 'culture', width: 50, height: 30, shape: 'rect', dpi: 203,
  output_kind: 'html', is_preset: false,
  elements: [
    { type: 'text', bind: 'isolate_no', x: 2, y: 2, fontSize: 9 },
    { type: 'barcode', bind: 'code', symbology: 'code128', x: 2, y: 18, w: 34, h: 8 },
  ],
});

function parseElements(json: string | undefined): Elem[] {
  try { const a = JSON.parse(json || '[]'); return Array.isArray(a) ? (a as Elem[]) : []; } catch { return []; }
}
function shapeRadius(shape: string): string { return shape === 'circle' ? '50%' : shape === 'rounded' ? '8px' : '0'; }

export default function Designer() {
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [draft, setDraft] = useState<Draft>(blankDraft());
  const [preview, setPreview] = useState('');
  const [dirty, setDirty] = useState(false);
  const [sel, setSel] = useState<number | null>(null);      // 选中元素下标
  const [zoom, setZoom] = useState(4);                        // PX = px/mm
  const [snap, setSnap] = useState(false);                     // 对齐网格（吸附到整 mm）

  // 拖拽态（用 ref 避免每次 pointerdown 触发额外渲染）
  const dragRef = useRef<{ active: boolean; idx: number; sx: number; sy: number; ox: number; oy: number }>({ active: false, idx: -1, sx: 0, sy: 0, ox: 0, oy: 0 });
  const resizeRef = useRef<{ active: boolean; idx: number; sx: number; sy: number; ow: number; oh: number; ofs: number }>({ active: false, idx: -1, sx: 0, sy: 0, ow: 0, oh: 0, ofs: 0 });

  async function loadTemplates() {
    try { const r = await api('/api/labels/templates'); setTemplates(r.templates || []); }
    catch (e: any) { toast(e?.message || '加载模板失败', 'danger'); }
  }
  useEffect(() => { loadTemplates(); }, []);

  function patch<K extends keyof Draft>(k: K, v: Draft[K]) { setDraft(d => ({ ...d, [k]: v })); setDirty(true); }
  function setElem(i: number, p: Partial<Elem>) {
    setDraft(d => ({ ...d, elements: d.elements.map((el, idx) => idx === i ? { ...el, ...p } : el) }));
    setDirty(true);
  }

  // ---- 画布交互：选中 + 指针拖拽移动 + 角点缩放 ----
  const q = (n: number) => (snap ? Math.max(0, Math.round(n)) : R(n)); // 坐标取整：对齐网格=1mm，否则0.1mm
  function onElemDown(i: number, e: RPointerEvent<HTMLDivElement>) {
    e.preventDefault(); e.stopPropagation();
    setSel(i);
    const el = draft.elements[i];
    dragRef.current = { active: true, idx: i, sx: e.clientX, sy: e.clientY, ox: el.x, oy: el.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function onElemMove(i: number, e: RPointerEvent<HTMLDivElement>) {
    const d = dragRef.current;
    if (!d.active || d.idx !== i) return;
    setElem(i, { x: q(d.ox + (e.clientX - d.sx) / zoom), y: q(d.oy + (e.clientY - d.sy) / zoom) });
  }
  function onElemUp(e: RPointerEvent<HTMLDivElement>) {
    dragRef.current.active = false;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* noop */ }
  }
  // 角点缩放手柄：条码改 w/h(mm)，文本改字号(pt)
  function onHandleDown(i: number, e: RPointerEvent<HTMLDivElement>) {
    e.preventDefault(); e.stopPropagation();
    const el = draft.elements[i];
    resizeRef.current = { active: true, idx: i, sx: e.clientX, sy: e.clientY, ow: el.w ?? 34, oh: el.h ?? 8, ofs: el.fontSize ?? 9 };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function onHandleMove(i: number, e: RPointerEvent<HTMLDivElement>) {
    const r = resizeRef.current;
    if (!r.active || r.idx !== i) return;
    const dxmm = (e.clientX - r.sx) / zoom, dymm = (e.clientY - r.sy) / zoom;
    const el = draft.elements[i];
    if (el.type === 'barcode') setElem(i, { w: Math.max(1, q(r.ow + dxmm)), h: Math.max(1, q(r.oh + dymm)) });
    else setElem(i, { fontSize: Math.max(4, Math.round((r.ofs + (dxmm + dymm) / 0.35) * 2) / 2) });
  }
  function onHandleUp(e: RPointerEvent<HTMLDivElement>) {
    resizeRef.current.active = false;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* noop */ }
  }
  const handleStyle: CSSProperties = { position: 'absolute', right: -6, bottom: -6, width: 11, height: 11, background: 'var(--accent)', border: '1.5px solid #fff', borderRadius: 3, cursor: 'nwse-resize', touchAction: 'none', boxShadow: '0 1px 3px rgba(0,0,0,.3)' };

  // ---- 添加元素（错开默认位置）----
  function stagger(): [number, number] {
    const n = draft.elements.length; return [2 + (n % 6) * 2, 2 + (n % 6) * 3];
  }
  function addElem(el: Elem) { setDraft(d => ({ ...d, elements: [...d.elements, el] })); setSel(draft.elements.length); setDirty(true); }
  function addText() { const [x, y] = stagger(); addElem({ type: 'text', bind: 'isolate_no', x, y, fontSize: 9 }); }
  function addStatic() { const [x, y] = stagger(); addElem({ type: 'text', value: '静态文字', x, y, fontSize: 9 }); }
  function addBarcode(sym = 'code128') { const [x, y] = stagger(); addElem({ type: 'barcode', bind: 'code', symbology: sym, x, y, w: sym === 'qr' || sym === 'datamatrix' ? 12 : 34, h: sym === 'qr' || sym === 'datamatrix' ? 12 : 8 }); }
  function delSel() { if (sel == null) return; setDraft(d => ({ ...d, elements: d.elements.filter((_, idx) => idx !== sel) })); setSel(null); setDirty(true); }

  // 类型切换 / 文本来源切换（绑定 ↔ 静态），补全属性面板编辑
  function changeType(i: number, type: ElemType) {
    setDraft(d => ({ ...d, elements: d.elements.map((el, idx) => idx !== i ? el
      : type === 'barcode'
        ? { type, bind: el.bind || 'code', symbology: el.symbology || 'code128', x: el.x, y: el.y, w: el.w ?? 34, h: el.h ?? 8 }
        : { type, bind: el.bind || 'isolate_no', x: el.x, y: el.y, fontSize: el.fontSize ?? 9 }) }));
    setDirty(true);
  }
  function changeSource(i: number, src: 'bind' | 'static') {
    setDraft(d => ({ ...d, elements: d.elements.map((el, idx) => idx !== i ? el
      : src === 'static' ? { ...el, bind: undefined, value: el.value ?? '静态文字' } : { ...el, bind: el.bind || 'isolate_no', value: undefined }) }));
    setDirty(true);
  }

  // 方向键微调选中元素（默认 0.5mm，Shift 0.1mm）；输入框聚焦时不拦截
  useEffect(() => {
    function h(e: KeyboardEvent) {
      if (sel == null) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag && /INPUT|TEXTAREA|SELECT/.test(tag)) return;
      const el = draft.elements[sel]; if (!el) return;
      const step = e.shiftKey ? 0.1 : 0.5;
      let dx = 0, dy = 0;
      if (e.key === 'ArrowLeft') dx = -step; else if (e.key === 'ArrowRight') dx = step;
      else if (e.key === 'ArrowUp') dy = -step; else if (e.key === 'ArrowDown') dy = step;
      else if (e.key === 'Delete' || e.key === 'Backspace') { delSel(); return; }
      else return;
      e.preventDefault();
      setElem(sel, { x: Math.max(0, Math.round((el.x + dx) * 10) / 10), y: Math.max(0, Math.round((el.y + dy) * 10) / 10) });
    }
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [sel, draft.elements]);

  function loadTemplate(t: TemplateRow) {
    setDraft({
      id: t.id, name: t.name, type: t.type || 'culture', width: t.width ?? 50, height: t.height ?? 30,
      shape: t.shape || 'rect', dpi: t.dpi ?? 203, output_kind: t.output_kind || 'html',
      is_preset: !!t.is_preset, elements: parseElements(t.elements_json),
    });
    setPreview(''); setDirty(false); setSel(null);
  }
  function newDraft() { setDraft(blankDraft()); setPreview(''); setDirty(false); setSel(null); }

  async function save(): Promise<string | null> {
    if (!draft.name.trim()) { toast('请填写模板名称', 'warn'); return null; }
    const body = { name: draft.name, type: draft.type, width: draft.width, height: draft.height, shape: draft.shape, dpi: draft.dpi, output_kind: draft.output_kind, elements: draft.elements };
    try {
      if (draft.id && !draft.is_preset) {
        await api(`/api/labels/templates/${draft.id}`, { method: 'PUT', body: JSON.stringify(body) });
        toast('已保存模板', 'ok');
        setDirty(false); await loadTemplates();
        return draft.id;
      }
      const r = await api('/api/labels/templates', { method: 'POST', body: JSON.stringify(body) });
      setDraft(d => ({ ...d, id: r.id, is_preset: false }));
      toast(draft.is_preset ? '预设已另存为新模板' : '已创建模板', 'ok');
      setDirty(false); await loadTemplates();
      return r.id as string;
    } catch (e: any) { toast(e?.message || '保存失败', 'danger'); return null; }
  }

  // 真机预览：用已保存模板 id 请求后端渲染（示例记录 + 真实条码）
  async function doPreview(id?: string) {
    const tid = id || draft.id;
    if (!tid) { toast('请先保存模板再预览', 'warn'); return; }
    try {
      const r = await api(`/api/labels/preview?template=${encodeURIComponent(tid)}&kind=${encodeURIComponent(draft.type)}`);
      setPreview(r.labelsHtml || '');
      if (r.count === 0) toast('没有可用示例记录', 'info');
    } catch (e: any) { toast(e?.message || '预览失败', 'danger'); }
  }

  async function del(t: TemplateRow) {
    if (t.is_preset) { toast('预设模板不可删除', 'warn'); return; }
    if (!confirm(`删除模板「${t.name}」？`)) return;
    try {
      await api(`/api/labels/templates/${t.id}`, { method: 'DELETE' });
      toast('已删除', 'ok');
      if (draft.id === t.id) newDraft();
      await loadTemplates();
    } catch (e: any) { toast(e?.message || '删除失败', 'danger'); }
  }

  const PX = zoom;
  const W = Math.max(1, draft.width) * PX;
  const H = Math.max(1, draft.height) * PX;
  const gridStyle: CSSProperties = {
    backgroundColor: '#fff',
    backgroundImage:
      'linear-gradient(to right, rgba(0,0,0,.05) 1px, transparent 1px),' +
      'linear-gradient(to bottom, rgba(0,0,0,.05) 1px, transparent 1px),' +
      'linear-gradient(to right, rgba(47,122,58,.16) 1px, transparent 1px),' +
      'linear-gradient(to bottom, rgba(47,122,58,.16) 1px, transparent 1px)',
    backgroundSize: `${PX}px ${PX}px, ${PX}px ${PX}px, ${PX * 5}px ${PX * 5}px, ${PX * 5}px ${PX * 5}px`,
  };

  return (
    <div style={{ display: 'grid', gridTemplateColumns: '260px minmax(0,1fr) 300px', gap: 'var(--sp-5)', alignItems: 'start' }}>
      {/* 左：模板库 */}
      <div className="card" style={{ display: 'flex', flexDirection: 'column', maxHeight: 'calc(100vh - 140px)' }}>
        <div style={{ padding: 'var(--sp-4) var(--sp-4)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, borderBottom: '1px solid var(--border)' }}>
          <span className="label">模板库 · {templates.length}</span>
          <button className="btn btn-ghost btn-sm" onClick={newDraft}>+ 新建</button>
        </div>
        <div style={{ overflow: 'auto', padding: 'var(--sp-2)' }}>
          {templates.map(t => (
            <div key={t.id} onClick={() => loadTemplate(t)}
              style={{ cursor: 'pointer', padding: '10px 12px', borderRadius: 'var(--radius-sm)', marginBottom: 4,
                border: '1px solid ' + (draft.id === t.id && !draft.is_preset && draft.id ? 'var(--accent)' : 'transparent'),
                background: draft.id === t.id ? 'var(--accent-soft)' : 'transparent' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <b style={{ fontSize: 'var(--fs-md)' }}>{t.name}</b>
                {!!t.is_preset && <span className="pill">预设</span>}
              </div>
              <div className="muted num" style={{ fontSize: 'var(--fs-xs)', marginTop: 2 }}>
                {t.type === 'host' ? '寄主' : '培养物'} · {t.width ?? 50}×{t.height ?? 30}mm
              </div>
            </div>
          ))}
          {templates.length === 0 && <EmptyState icon={<LayoutTemplate size={20} />} title="还没有模板" hint="点“+ 新建”开始设计" />}
        </div>
      </div>

      {/* 中：元数据 + 工具栏 + 画布 + 预览 */}
      <div style={{ display: 'grid', gap: 'var(--sp-4)', minWidth: 0 }}>
        {/* 元数据 */}
        <div className="card card-pad" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(120px,1fr))', gap: 'var(--sp-3)' }}>
          <div className="field" style={{ gridColumn: 'span 2' }}>
            <span className="label">名称</span>
            <input className="input" value={draft.name} placeholder="如 培养物标签·50×30" onChange={e => patch('name', e.target.value)} />
          </div>
          <div className="field"><span className="label">类型</span>
            <select className="select" value={draft.type} onChange={e => patch('type', e.target.value)}>
              <option value="culture">培养物</option><option value="host">寄主接种</option>
            </select></div>
          <div className="field"><span className="label">形状</span>
            <select className="select" value={draft.shape} onChange={e => patch('shape', e.target.value)}>
              <option value="rect">矩形</option><option value="square">方形</option><option value="rounded">圆角</option><option value="circle">圆形</option>
            </select></div>
          <div className="field"><span className="label">DPI</span>
            <select className="select" value={String(draft.dpi)} onChange={e => patch('dpi', Number(e.target.value))}>
              <option value="203">203</option><option value="300">300</option><option value="600">600</option>
            </select></div>
          <div className="field"><span className="label">输出</span>
            <select className="select" value={draft.output_kind} onChange={e => patch('output_kind', e.target.value)}>
              <option value="html">HTML</option><option value="zpl">ZPL</option>
            </select></div>
          <div className="field"><span className="label">宽 mm</span>
            <input className="input num" type="number" min={1} value={draft.width} onChange={e => patch('width', Number(e.target.value) || 0)} /></div>
          <div className="field"><span className="label">高 mm</span>
            <input className="input num" type="number" min={1} value={draft.height} onChange={e => patch('height', Number(e.target.value) || 0)} /></div>
        </div>

        {/* 工具栏 */}
        <div className="card" style={{ padding: 'var(--sp-3) var(--sp-4)', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <button className="btn btn-ghost btn-sm" onClick={addText}>+ 文本</button>
          <button className="btn btn-ghost btn-sm" onClick={addStatic}>+ 静态文字</button>
          <button className="btn btn-ghost btn-sm" onClick={() => addBarcode('code128')}>+ 条码</button>
          <button className="btn btn-ghost btn-sm" onClick={() => addBarcode('qr')}>+ 二维码</button>
          <button className="btn btn-ghost btn-sm" onClick={() => addBarcode('datamatrix')}>+ DataMatrix</button>
          <button className="btn btn-ghost btn-sm" onClick={delSel} disabled={sel == null}>删除</button>
          <span style={{ marginLeft: 'auto' }} className="muted" />
          <label className="muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 'var(--fs-sm)', cursor: 'pointer' }}>
            <input type="checkbox" checked={snap} onChange={e => setSnap(e.target.checked)} /> 对齐网格
          </label>
          <div className="field" style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <span className="label">缩放</span>
            <input type="range" min={2} max={10} step={1} value={zoom} onChange={e => setZoom(Number(e.target.value))} style={{ width: 90 }} />
            <span className="num muted" style={{ fontSize: 'var(--fs-xs)' }}>{zoom}×</span>
          </div>
          <button className="btn btn-ghost btn-sm" onClick={() => void doPreview()} disabled={!draft.id}>预览</button>
          <button className="btn btn-primary btn-sm" onClick={() => { void save().then(id => { if (id) void doPreview(id); }); }}>{draft.id && !draft.is_preset ? '保存并预览' : '另存并预览'}</button>
        </div>

        {/* 画布 */}
        <div className="card card-pad" style={{ overflow: 'auto' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 'var(--sp-3)' }}>
            <span className="label">{draft.id ? (draft.is_preset ? '编辑预设（保存将另存为新模板）' : '编辑模板') : '新模板'}{dirty ? ' · 未保存' : ''} · 单位 mm，拖动元素调整位置</span>
            <span className="muted num" style={{ fontSize: 'var(--fs-xs)' }}>{draft.width}×{draft.height}mm</span>
          </div>
          <div onPointerDown={() => setSel(null)} style={{ display: 'flex', justifyContent: 'center', padding: 'var(--sp-4)', background: 'var(--surface-2)', borderRadius: 'var(--radius)' }}>
            <div style={{ position: 'relative', width: W, height: H, borderRadius: shapeRadius(draft.shape), overflow: 'hidden', boxShadow: 'var(--shadow-2)', flex: '0 0 auto', userSelect: 'none', ...gridStyle }}>
              {draft.elements.map((el, i) => {
                const selected = i === sel;
                const common: CSSProperties = { position: 'absolute', left: el.x * PX, top: el.y * PX, cursor: 'move', touchAction: 'none',
                  outline: selected ? '2px solid var(--accent)' : undefined, outlineOffset: 1, zIndex: selected ? 5 : 1 };
                if (el.type === 'barcode') {
                  const w = (el.w ?? 34) * PX, h = (el.h ?? 8) * PX;
                  return (
                    <div key={i} onPointerDown={e => onElemDown(i, e)} onPointerMove={e => onElemMove(i, e)} onPointerUp={onElemUp}
                      style={{ ...common, width: w, height: h, border: '1px dashed #9a9a9a', background: selected ? 'rgba(47,122,58,.08)' : 'rgba(0,0,0,.02)',
                        display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#555', fontSize: Math.min(12, Math.max(8, h * 0.3)), textAlign: 'center', lineHeight: 1.1, padding: 2 }}>
                      {symLabel(el.symbology)} · {el.bind ? bindLabel(el.bind) : 'code'}
                      {selected && <div onPointerDown={e => onHandleDown(i, e)} onPointerMove={e => onHandleMove(i, e)} onPointerUp={onHandleUp} style={handleStyle} />}
                    </div>
                  );
                }
                return (
                  <div key={i} onPointerDown={e => onElemDown(i, e)} onPointerMove={e => onElemMove(i, e)} onPointerUp={onElemUp}
                    style={{ ...common, fontSize: (el.fontSize ?? 9) * 0.35 * PX, lineHeight: 1.1, whiteSpace: 'nowrap', color: '#000',
                      background: selected ? 'rgba(47,122,58,.08)' : 'transparent', padding: '0 2px', borderRadius: 3 }}>
                    {el.value || el.bind || '文本'}
                    {selected && <div onPointerDown={e => onHandleDown(i, e)} onPointerMove={e => onHandleMove(i, e)} onPointerUp={onHandleUp} style={handleStyle} />}
                  </div>
                );
              })}
              {draft.elements.length === 0 && (
                <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#bbb', fontSize: 13 }}>用上方工具栏添加元素</div>
              )}
            </div>
          </div>
        </div>

        {/* 预览 */}
        {preview && (
          <div className="card card-pad">
            <div className="label" style={{ marginBottom: 8 }}>真机预览（示例记录·真实条码）</div>
            <iframe title="模板预览" sandbox="" srcDoc={preview} style={{ width: '100%', height: 340, border: '1px solid var(--border)', borderRadius: 8, background: '#fff' }} />
          </div>
        )}
      </div>

      {/* 右：属性面板 */}
      <div className="card card-pad" style={{ display: 'grid', gap: 'var(--sp-3)' }}>
        <span className="label">属性 · {sel == null ? '未选中元素' : `第 ${sel + 1} 个`}</span>
        {sel != null && draft.elements[sel] ? (
          <PropPanel el={draft.elements[sel]} on={p => setElem(sel, p)} onType={t => changeType(sel, t)} onSource={s => changeSource(sel, s)} />
        ) : (
          <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>点击画布中的元素以编辑其坐标、字号/尺寸与绑定内容。</div>
        )}
      </div>
    </div>
  );
}

// 属性面板：文本(绑定/静态)与条码(码制/绑定/尺寸)全量编辑，实时反映到画布
function PropPanel({ el, on, onType, onSource }: {
  el: Elem; on: (p: Partial<Elem>) => void; onType: (t: ElemType) => void; onSource: (s: 'bind' | 'static') => void;
}) {
  const staticText = el.type === 'text' && !el.bind;
  return (
    <>
      <div className="field"><span className="label">类型</span>
        <select className="select" value={el.type} onChange={e => onType(e.target.value as ElemType)}>
          <option value="text">文本</option><option value="barcode">条码</option>
        </select></div>

      {el.type === 'text' ? (
        <>
          <div className="field"><span className="label">来源</span>
            <select className="select" value={staticText ? 'static' : 'bind'} onChange={e => onSource(e.target.value as 'bind' | 'static')}>
              <option value="bind">绑定字段</option><option value="static">静态文字</option>
            </select></div>
          {staticText ? (
            <div className="field"><span className="label">静态文字</span>
              <input className="input" value={el.value ?? ''} placeholder="如 实验室专用" onChange={e => on({ value: e.target.value })} /></div>
          ) : (
            <div className="field"><span className="label">绑定字段</span>
              <select className="select" value={el.bind || ''} onChange={e => on({ bind: e.target.value })}>
                <option value="">选择…</option>
                {BIND_FIELDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select></div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-3)' }}>
            <NumField label="X mm" value={el.x} on={v => on({ x: v })} />
            <NumField label="Y mm" value={el.y} on={v => on({ y: v })} />
          </div>
          <NumField label="字号 pt" value={el.fontSize ?? 9} step={0.5} on={v => on({ fontSize: v })} />
        </>
      ) : (
        <>
          <div className="field"><span className="label">码制</span>
            <select className="select" value={el.symbology || 'code128'} onChange={e => on({ symbology: e.target.value })}>
              {SYMBOLOGIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select></div>
          <div className="field"><span className="label">绑定字段</span>
            <select className="select" value={el.bind || 'code'} onChange={e => on({ bind: e.target.value })}>
              {BIND_FIELDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select></div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-3)' }}>
            <NumField label="X mm" value={el.x} on={v => on({ x: v })} />
            <NumField label="Y mm" value={el.y} on={v => on({ y: v })} />
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-3)' }}>
            <NumField label="宽 mm" value={el.w ?? 34} on={v => on({ w: v })} />
            <NumField label="高 mm" value={el.h ?? 8} on={v => on({ h: v })} />
          </div>
        </>
      )}
    </>
  );
}

function NumField({ label, value, on, step = 0.1 }: { label: string; value: number; on: (n: number) => void; step?: number }) {
  const handle = (e: ChangeEvent<HTMLInputElement>) => on(Math.max(0, Number(e.target.value) || 0));
  return (
    <div className="field">
      <span className="label">{label}</span>
      <input className="input num" type="number" step={step} min={0} value={Number.isFinite(value) ? value : 0} onChange={handle} />
    </div>
  );
}
