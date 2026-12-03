import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChangeEvent, CSSProperties, PointerEvent as RPointerEvent } from 'react';
import {
  LayoutTemplate, Type, TextCursorInput, Barcode, QrCode, Grid3x3, Grid2x2, Trash2, Magnet,
  Plus, Minus, Search,
} from 'lucide-react';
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
const is2d = (v?: string) => v === 'qr' || v === 'datamatrix';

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
// 模板库缩略图：按模板宽高比给一个白纸比例，纯装饰，帮助快速辨认
function thumbSize(w = 50, h = 30): CSSProperties {
  const MAX = 38; const r = w / h;
  return r >= 1
    ? { width: MAX, height: Math.max(12, Math.round(MAX / r)) }
    : { width: Math.max(12, Math.round(MAX * r)), height: MAX };
}

export default function Designer() {
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [draft, setDraft] = useState<Draft>(blankDraft());
  const [preview, setPreview] = useState('');
  const [dirty, setDirty] = useState(false);
  const [sel, setSel] = useState<number | null>(null);      // 选中元素下标
  const [zoom, setZoom] = useState(4);                        // PX = px/mm
  const [snap, setSnap] = useState(false);                     // 对齐网格（吸附到整 mm）
  const [showGrid, setShowGrid] = useState(true);              // 画布网格显示
  const [mode, setMode] = useState<'design' | 'preview'>('design'); // 设计 / 真机预览
  const [tplQuery, setTplQuery] = useState('');               // 模板库按名称筛选
  const stageRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const [studioH, setStudioH] = useState<number | null>(null); // 工作室高度：填满标题/页签以下到窗口底部的可视区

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
  function onHandleDown(i: number, e: RPointerEvent<HTMLElement>) {
    e.preventDefault(); e.stopPropagation();
    const el = draft.elements[i];
    resizeRef.current = { active: true, idx: i, sx: e.clientX, sy: e.clientY, ow: el.w ?? 34, oh: el.h ?? 8, ofs: el.fontSize ?? 9 };
    e.currentTarget.setPointerCapture(e.pointerId);
  }
  function onHandleMove(i: number, e: RPointerEvent<HTMLElement>) {
    const r = resizeRef.current;
    if (!r.active || r.idx !== i) return;
    const dxmm = (e.clientX - r.sx) / zoom, dymm = (e.clientY - r.sy) / zoom;
    const el = draft.elements[i];
    if (el.type === 'barcode') setElem(i, { w: Math.max(1, q(r.ow + dxmm)), h: Math.max(1, q(r.oh + dymm)) });
    else setElem(i, { fontSize: Math.max(4, Math.round((r.ofs + (dxmm + dymm) / 0.35) * 2) / 2) });
  }
  function onHandleUp(e: RPointerEvent<HTMLElement>) {
    resizeRef.current.active = false;
    try { e.currentTarget.releasePointerCapture(e.pointerId); } catch { /* noop */ }
  }
  const handleStyle: CSSProperties = { position: 'absolute', right: -6, bottom: -6, width: 11, height: 11, background: 'var(--accent)', border: '2px solid var(--label-paper)', borderRadius: 3, cursor: 'nwse-resize', touchAction: 'none', boxShadow: '0 1px 2px rgba(0,0,0,.25)' };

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
      if (sel == null || mode !== 'design') return;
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
  }, [sel, draft.elements, mode]);

  function loadTemplate(t: TemplateRow) {
    setDraft({
      id: t.id, name: t.name, type: t.type || 'culture', width: t.width ?? 50, height: t.height ?? 30,
      shape: t.shape || 'rect', dpi: t.dpi ?? 203, output_kind: t.output_kind || 'html',
      is_preset: !!t.is_preset, elements: parseElements(t.elements_json),
    });
    setPreview(''); setDirty(false); setSel(null); setMode('design');
  }
  function newDraft() { setDraft(blankDraft()); setPreview(''); setDirty(false); setSel(null); setMode('design'); }

  // 工作室高度按实际位置测量：标题区高度随字体/主题变化，固定 calc 会让底栏掉出视口
  useLayoutEffect(() => {
    const measure = () => {
      if (window.innerWidth <= 1240) { setStudioH(null); return; } // 窄屏由 CSS 改为自适应高度
      const el = rootRef.current; if (!el) return;
      const top = el.getBoundingClientRect().top;
      setStudioH(Math.max(360, window.innerHeight - top - 24));
    };
    measure();
    const t = window.setTimeout(measure, 300);
    window.addEventListener('resize', measure);
    return () => { window.clearTimeout(t); window.removeEventListener('resize', measure); };
  }, []);

  // 画布自适应：载入模板/新建/切回设计时，按舞台尺寸算出合适缩放，避免默认白纸只占一小块
  function fitCanvas() {
    const el = stageRef.current;
    if (!el) return;
    const z = Math.max(2, Math.min(16, Math.floor(Math.min(
      (el.clientWidth - 96) / Math.max(1, draft.width),
      (el.clientHeight - 110) / Math.max(1, draft.height),
    ))));
    setZoom(z);
  }
  useEffect(() => { if (mode === 'design') fitCanvas(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [draft.id, mode, studioH]);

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

  async function saveAndPreview() {
    const id = await save();
    if (!id) return;
    setMode('preview');
    void doPreview(id);
  }

  function switchMode(m: 'design' | 'preview') {
    setMode(m);
    if (m === 'preview' && !preview) void doPreview();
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
  const pct = Math.round((zoom / 4) * 100);
  const labelStep = PX >= 3 ? 10 : 20;
  const xTicks = Array.from({ length: Math.floor(Math.max(0, draft.width) / 5) + 1 }, (_, i) => i * 5);
  const yTicks = Array.from({ length: Math.floor(Math.max(0, draft.height) / 5) + 1 }, (_, i) => i * 5);
  const search = tplQuery.trim().toLowerCase();
  const visibleTemplates = search ? templates.filter(t => (t.name || '').toLowerCase().includes(search)) : templates;
  const stateLabel = draft.id ? (dirty ? '有未保存更改' : '已保存') : '新模板（未保存）';
  const gridStyle: CSSProperties = showGrid ? {
    backgroundImage:
      'linear-gradient(to right, var(--label-grid) 1px, transparent 1px),' +
      'linear-gradient(to bottom, var(--label-grid) 1px, transparent 1px),' +
      'linear-gradient(to right, var(--label-grid-major) 1px, transparent 1px),' +
      'linear-gradient(to bottom, var(--label-grid-major) 1px, transparent 1px)',
    backgroundSize: `${PX}px ${PX}px, ${PX}px ${PX}px, ${PX * 5}px ${PX * 5}px, ${PX * 5}px ${PX * 5}px`,
  } : {};
  const barPattern = (sym?: string): CSSProperties => is2d(sym)
    ? { backgroundImage: 'conic-gradient(var(--label-ink) 25%, transparent 0 50%, var(--label-ink) 0 75%, transparent 0)', backgroundSize: '6px 6px', opacity: .8 }
    : { backgroundImage: 'repeating-linear-gradient(90deg, var(--label-ink) 0 1.2px, transparent 1.2px 3.6px)', opacity: .8 };

  return (
    <div className="studio" ref={rootRef} style={studioH ? { height: studioH } : undefined}>
      {/* 文档栏：模板名 + 元信息 + 模式 + 保存 */}
      <header className="studio-top">
        <div className="studio-doc">
          <span className="studio-doc-ico" aria-hidden><LayoutTemplate size={16} /></span>
          <div className="studio-doc-main">
            <input
              className="studio-name" value={draft.name} placeholder="未命名模板"
              onChange={e => patch('name', e.target.value)} aria-label="模板名称"
              title="模板名称：在打印中心选择模板时显示的名字，建议带上尺寸（如 培养物标签·50×30）"
            />
            <div className="studio-meta">
              <span>{draft.type === 'host' ? '寄主接种' : '培养物'}</span>
              <span className="studio-dot" aria-hidden />
              <span className="num">{draft.width}×{draft.height} mm</span>
              <span className="studio-dot" aria-hidden />
              <span className="num">{draft.dpi} dpi</span>
              <span className="studio-dot" aria-hidden />
              <span>{draft.output_kind.toUpperCase()}</span>
              {dirty && <span className="studio-dirty"><i aria-hidden />未保存</span>}
            </div>
          </div>
        </div>
        <div className="studio-actions">
          <div className="seg" role="tablist" aria-label="画布模式">
            <button className={mode === 'design' ? 'on' : ''} onClick={() => switchMode('design')} title="设计模式：拖动元素、改字号/尺寸/绑定">设计</button>
            <button className={mode === 'preview' ? 'on' : ''} onClick={() => switchMode('preview')} title="真机预览：用已保存的模板 + 示例记录渲染真实标签（含真实条码）">真机预览</button>
          </div>
          <button className="btn btn-primary btn-sm" onClick={() => void saveAndPreview()} title="保存模板并自动切到真机预览（示例记录、真实条码）">
            {!draft.id ? '保存模板' : draft.is_preset ? '另存为新模板' : '保存并预览'}
          </button>
        </div>
      </header>

      <div className="studio-body" data-mode={mode}>
        {/* 模板库 */}
        <aside className="studio-lib" aria-label="模板库">
          <div className="studio-panel-head">
            <span className="label">模板库</span>
            <span className="studio-count num">{templates.length}</span>
            <button className="studio-icon-btn" onClick={newDraft} title="新建空白模板（50×30mm，含菌株号 + 条码示例）" aria-label="新建模板">
              <Plus size={14} />
            </button>
          </div>
          <div className="studio-search">
            <Search size={13} aria-hidden />
            <input value={tplQuery} onChange={e => setTplQuery(e.target.value)} placeholder="搜索模板…" title="按模板名称筛选，清空即显示全部" />
          </div>
          <div className="studio-lib-list">
            {visibleTemplates.map(t => (
              <div
                key={t.id} className="tpl-card" role="button" tabIndex={0}
                data-active={draft.id === t.id ? 1 : 0}
                onClick={() => loadTemplate(t)}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); loadTemplate(t); } }}
                title={`载入模板「${t.name}」${t.is_preset ? '（预设模板，改动会另存为新模板）' : ''}`}
              >
                <span className="tpl-thumb" aria-hidden>
                  <span className="tpl-paper" style={thumbSize(t.width, t.height)}>
                    <i className="tp-l" /><i className="tp-l tp-s" /><i className="tp-b" />
                  </span>
                </span>
                <span className="tpl-info">
                  <b>{t.name}</b>
                  <span>{t.type === 'host' ? '寄主' : '培养物'} · {t.width ?? 50}×{t.height ?? 30}mm</span>
                </span>
                {!t.is_preset && (
                  <button
                    className="tpl-del" title={`删除模板「${t.name}」`} aria-label={`删除模板 ${t.name}`}
                    onClick={e => { e.stopPropagation(); void del(t); }}
                  ><Trash2 size={12} /></button>
                )}
              </div>
            ))}
            {visibleTemplates.length === 0 && (
              search
                ? <div className="studio-lib-empty">没有匹配「{tplQuery.trim()}」的模板</div>
                : <div className="studio-lib-empty"><EmptyState icon={<LayoutTemplate size={18} />} title="还没有模板" hint="点右上角 + 新建" /></div>
            )}
          </div>
          <div className="studio-lib-foot">预设模板可直接用；改动会另存为新模板。</div>
        </aside>

        {/* 竖向工具条（仅设计模式） */}
        {mode === 'design' && (
          <div className="studio-rail" role="toolbar" aria-label="元素工具">
            <button className="rail-btn" onClick={addText} title="文本：绑定一个数据字段（如菌株号）"><Type size={15} /><span>文本</span></button>
            <button className="rail-btn" onClick={addStatic} title="静态文字：固定内容（如实验室名称、警示语）"><TextCursorInput size={15} /><span>静态</span></button>
            <button className="rail-btn" onClick={() => addBarcode('code128')} title="一维条码（Code128，默认绑定条码内容字段）"><Barcode size={15} /><span>条码</span></button>
            <button className="rail-btn" onClick={() => addBarcode('qr')} title="二维码（QR）"><QrCode size={15} /><span>二维码</span></button>
            <button className="rail-btn" onClick={() => addBarcode('datamatrix')} title="DataMatrix 二维码（小标签常用）"><Grid3x3 size={15} /><span>DM</span></button>
            <span className="rail-sep" />
            <button className="rail-btn" onClick={delSel} disabled={sel == null} title="删除选中的元素（也可以按 Delete）"><Trash2 size={15} /><span>删除</span></button>
            <span className="rail-sep" />
            <button className={`rail-btn${showGrid ? ' on' : ''}`} onClick={() => setShowGrid(v => !v)} title="网格：在标签纸面上显示 1mm / 5mm 参考线（只影响编辑视图，不会打印出来）" aria-pressed={showGrid}><Grid2x2 size={15} /><span>网格</span></button>
            <button className={`rail-btn${snap ? ' on' : ''}`} onClick={() => setSnap(v => !v)} title="对齐网格：拖动或微调时吸附到整毫米，方便对齐" aria-pressed={snap}><Magnet size={15} /><span>吸附</span></button>
          </div>
        )}

        {/* 画布 / 真机预览 */}
        {mode === 'design' ? (
          <div className="studio-stage-wrap">
            <div className="studio-stage" ref={stageRef} onPointerDown={() => setSel(null)}>
              <div className="studio-stage-pad">
                <div className="studio-canvas-area" style={{ gridTemplateColumns: `26px ${W}px`, gridTemplateRows: `22px ${H}px` }}>
                  <div className="studio-ruler-corner" aria-hidden>mm</div>
                  <div className="studio-ruler studio-ruler-x" aria-hidden>
                    {xTicks.map(mm => (
                      <span key={mm} className={mm % 10 === 0 ? 'major' : ''} style={{ left: mm * PX }}>
                        {mm > 0 && mm % labelStep === 0 && <i>{mm}</i>}
                      </span>
                    ))}
                  </div>
                  <div className="studio-ruler studio-ruler-y" aria-hidden>
                    {yTicks.map(mm => (
                      <span key={mm} className={mm % 10 === 0 ? 'major' : ''} style={{ top: mm * PX }}>
                        {mm > 0 && mm % labelStep === 0 && <i>{mm}</i>}
                      </span>
                    ))}
                  </div>
                  <div
                    className="studio-paper" onPointerDown={() => setSel(null)}
                    style={{ width: W, height: H, borderRadius: shapeRadius(draft.shape), ...gridStyle }}
                  >
                    {draft.elements.map((el, i) => {
                      const selected = i === sel;
                      const common: CSSProperties = {
                        left: el.x * PX, top: el.y * PX, touchAction: 'none',
                        zIndex: selected ? 5 : 1,
                      };
                      if (el.type === 'barcode') {
                        const w = (el.w ?? 34) * PX, h = (el.h ?? 8) * PX;
                        return (
                          <div
                            key={i} className="studio-el studio-el-code" data-sel={selected ? 1 : 0}
                            onPointerDown={e => onElemDown(i, e)} onPointerMove={e => onElemMove(i, e)} onPointerUp={onElemUp}
                            style={{ ...common, width: w, height: h }}
                          >
                            <span className="studio-el-fill" style={barPattern(el.symbology)} aria-hidden />
                            <span className="studio-el-tag">{symLabel(el.symbology)} · {el.bind ? bindLabel(el.bind) : '未绑定'}</span>
                            {selected && <span className="studio-el-size">{Math.round(el.w ?? 34)}×{Math.round(el.h ?? 8)} mm</span>}
                            {selected && <span className="studio-el-grip" onPointerDown={e => onHandleDown(i, e)} onPointerMove={e => onHandleMove(i, e)} onPointerUp={e => onHandleUp(e)} style={handleStyle} />}
                          </div>
                        );
                      }
                      return (
                        <div
                          key={i} className="studio-el studio-el-text" data-sel={selected ? 1 : 0}
                          onPointerDown={e => onElemDown(i, e)} onPointerMove={e => onElemMove(i, e)} onPointerUp={onElemUp}
                          style={{ ...common, fontSize: (el.fontSize ?? 9) * 0.35 * PX }}
                        >
                          {el.value || (el.bind ? bindLabel(el.bind) : '文本')}
                          {selected && <span className="studio-el-size">{el.fontSize ?? 9} pt</span>}
                          {selected && <span className="studio-el-grip" onPointerDown={e => onHandleDown(i, e)} onPointerMove={e => onHandleMove(i, e)} onPointerUp={e => onHandleUp(e)} style={handleStyle} />}
                        </div>
                      );
                    })}
                    {draft.elements.length === 0 && (
                      <div className="studio-paper-empty">从左侧工具条添加文本或条码</div>
                    )}
                  </div>
                </div>
              </div>
            </div>
            <div className="studio-zoom" role="group" aria-label="画布缩放">
              <button onClick={() => setZoom(z => Math.max(2, z - 1))} disabled={zoom <= 2} title="缩小画布显示比例"><Minus size={12} /></button>
              <span className="num studio-zoom-pct">{pct}%</span>
              <button onClick={() => setZoom(z => Math.min(16, z + 1))} disabled={zoom >= 16} title="放大画布显示比例"><Plus size={12} /></button>
              <span className="studio-zoom-sep" aria-hidden />
              <input
                type="range" min={2} max={16} step={1} value={zoom}
                onChange={e => setZoom(Number(e.target.value))}
                title="画布显示比例（不影响实际打印尺寸）" aria-label="画布缩放"
              />
              <span className="studio-zoom-sep" aria-hidden />
              <button className="studio-zoom-fit" onClick={fitCanvas} title="缩放回适合窗口的大小">适应</button>
            </div>
          </div>
        ) : (
          <div className="studio-stage-wrap">
            <div className="studio-stage studio-stage-proof">
              <div className="studio-proof-head">
                <div className="studio-proof-title">
                  <span className="label">真机预览</span>
                  <span className="muted">已保存模板 + 示例记录 + 真实条码 · 1:1 实际尺寸</span>
                </div>
                <button className="btn btn-ghost btn-sm" onClick={() => void doPreview()} disabled={!draft.id} title="用当前已保存的模板重新渲染预览">重新生成</button>
              </div>
              <div className="studio-proof-body">
                {preview ? (
                  <div className="studio-proof-sheet">
                    <iframe title="模板预览" sandbox="" srcDoc={preview} style={{ width: `${Math.max(20, draft.width)}mm` }} />
                  </div>
                ) : (
                  <div className="studio-proof-empty">
                    <LayoutTemplate size={26} aria-hidden />
                    <b>还没有真机预览</b>
                    <span>真机预览使用「已保存的模板 + 示例记录」渲染，包含真实条码。</span>
                    {draft.id
                      ? <button className="btn btn-ghost btn-sm" onClick={() => void doPreview()}>生成真机预览</button>
                      : <span className="muted">请先点右上角「另存为新模板」，保存后再生成。</span>}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* 属性 / 图层（仅设计模式；预览态下编辑属性看不到效果，直接收起让校样更大） */}
        {mode === 'design' && (
        <aside className="studio-inspector" aria-label="属性面板">
          <div className="studio-panel-head">
            <span className="label">属性</span>
            <span className="studio-count">{sel == null ? '未选中元素' : `第 ${sel + 1} 个元素`}</span>
          </div>
          <div className="studio-ins-scroll">
            <section className="ins-sec">
              <div className="ins-sec-head">
                <span className="label">元素</span>
                {sel != null && draft.elements[sel] && <span className="muted">{draft.elements[sel].type === 'barcode' ? '条码' : '文本'}</span>}
              </div>
              {sel != null && draft.elements[sel] ? (
                <>
                  <PropPanel el={draft.elements[sel]} on={p => setElem(sel, p)} onType={t => changeType(sel, t)} onSource={s => changeSource(sel, s)} />
                  <button className="btn btn-ghost btn-sm ins-del" onClick={delSel} title="删除选中的元素（也可以按 Delete）"><Trash2 size={13} /> 删除元素</button>
                </>
              ) : (
                <p className="ins-empty">在画布中点选元素，或从工具条添加。选中后可改绑定字段、坐标与字号/尺寸。</p>
              )}
            </section>

            <section className="ins-sec">
              <div className="ins-sec-head">
                <span className="label">画布</span>
                <span className="muted num">{draft.width}×{draft.height}mm</span>
              </div>
              <div className="ins-grid">
                <label className="ins-field" title="类型：培养物 / 寄主接种，决定可绑定的字段与预览用的示例记录">
                  <span>类型</span>
                  <select className="select select-sm" value={draft.type} onChange={e => patch('type', e.target.value)}>
                    <option value="culture">培养物</option><option value="host">寄主接种</option>
                  </select>
                </label>
                <label className="ins-field" title="标签外形：异形标签（圆角/圆形）按实际形状选择，打印时按此裁切预览">
                  <span>形状</span>
                  <select className="select select-sm" value={draft.shape} onChange={e => patch('shape', e.target.value)}>
                    <option value="rect">矩形</option><option value="square">方形</option><option value="rounded">圆角</option><option value="circle">圆形</option>
                  </select>
                </label>
                <label className="ins-field" title="标签物理宽度（毫米），必须与整卷标签纸的单张宽度一致">
                  <span>宽 mm</span>
                  <input className="input input-sm num" type="number" min={1} value={draft.width} onChange={e => patch('width', Number(e.target.value) || 0)} />
                </label>
                <label className="ins-field" title="标签物理高度（毫米），必须与整卷标签纸的单张高度一致">
                  <span>高 mm</span>
                  <input className="input input-sm num" type="number" min={1} value={draft.height} onChange={e => patch('height', Number(e.target.value) || 0)} />
                </label>
                <label className="ins-field" title="打印分辨率：必须与标签机硬件一致（铭牌上 203/300/600dpi），影响内容按多大比例渲染">
                  <span>DPI</span>
                  <select className="select select-sm" value={String(draft.dpi)} onChange={e => patch('dpi', Number(e.target.value))}>
                    <option value="203">203 dpi</option><option value="300">300 dpi</option><option value="600">600 dpi</option>
                  </select>
                </label>
                <label className="ins-field" title="输出方式：HTML＝渲染成标签页面，系统驱动/BarTender 用；ZPL＝生成斑马指令，仅 ZPL 直发用">
                  <span>输出</span>
                  <select className="select select-sm" value={draft.output_kind} onChange={e => patch('output_kind', e.target.value)}>
                    <option value="html">HTML</option><option value="zpl">ZPL</option>
                  </select>
                </label>
              </div>
            </section>

            <section className="ins-sec ins-layers">
              <div className="ins-sec-head">
                <span className="label">图层</span>
                <span className="muted num">{draft.elements.length}</span>
              </div>
              <div className="layer-list">
                {draft.elements.map((el, i) => (
                  <button
                    type="button" key={i} className="layer-row" data-sel={i === sel ? 1 : 0}
                    onClick={() => { setSel(i); setMode('design'); }}
                    title={`选中第 ${i + 1} 个元素：${el.type === 'barcode' ? `${symLabel(el.symbology)} 条码` : '文本'}，位置 ${el.x}, ${el.y} mm`}
                  >
                    {el.type === 'barcode' ? <Barcode size={13} aria-hidden /> : <Type size={13} aria-hidden />}
                    <span className="layer-name">{el.type === 'barcode' ? `${symLabel(el.symbology)} · ${el.bind ? bindLabel(el.bind) : '未绑定'}` : (el.value || (el.bind ? bindLabel(el.bind) : '文本'))}</span>
                    <span className="layer-pos num">{el.x},{el.y}</span>
                  </button>
                ))}
                {draft.elements.length === 0 && <span className="ins-empty">还没有元素。</span>}
              </div>
            </section>
          </div>
        </aside>
        )}
      </div>

      {/* 状态栏 */}
      <footer className="studio-status">
        <span className="studio-state" data-warn={dirty || !draft.id ? 1 : 0}><i aria-hidden />{stateLabel}</span>
        <span className="studio-status-sep" aria-hidden />
        <span className="num">{draft.width}×{draft.height} mm</span>
        <span className="num">{draft.dpi} dpi · {draft.output_kind.toUpperCase()}</span>
        <span>{draft.elements.length} 个元素</span>
        <span className="studio-status-hint">{mode === 'design' ? '拖动移动 · Shift+方向键 0.1mm · Delete 删除' : '真机预览：已保存模板 + 示例记录 + 真实条码'}</span>
        {mode === 'design' && <span className="num studio-status-zoom">{pct}%</span>}
      </footer>
    </div>
  );
}

// 属性面板：文本(绑定/静态)与条码(码制/绑定/尺寸)全量编辑，实时反映到画布
function PropPanel({ el, on, onType, onSource }: {
  el: Elem; on: (p: Partial<Elem>) => void; onType: (t: ElemType) => void; onSource: (s: 'bind' | 'static') => void;
}) {
  const staticText = el.type === 'text' && !el.bind;
  return (
    <div className="prop-panel">
      <div className="field"><span className="label">类型</span>
        <select className="select select-sm" value={el.type} onChange={e => onType(e.target.value as ElemType)} title="元素类型：文本或条码；切换会补齐该类型的默认属性">
          <option value="text">文本</option><option value="barcode">条码</option>
        </select></div>

      {el.type === 'text' ? (
        <>
          <div className="field"><span className="label">来源</span>
            <select className="select select-sm" value={staticText ? 'static' : 'bind'} onChange={e => onSource(e.target.value as 'bind' | 'static')} title="绑定字段＝打印时替换成记录里的值；静态文字＝每次都印同一段文字">
              <option value="bind">绑定字段</option><option value="static">静态文字</option>
            </select></div>
          {staticText ? (
            <div className="field"><span className="label">静态文字</span>
              <input className="input input-sm" value={el.value ?? ''} placeholder="如 实验室专用" onChange={e => on({ value: e.target.value })} title="固定打印的文字内容" /></div>
          ) : (
            <div className="field"><span className="label">绑定字段</span>
              <select className="select select-sm" value={el.bind || ''} onChange={e => on({ bind: e.target.value })} title="打印时用记录中的哪个字段替换这段文字">
                <option value="">选择…</option>
                {BIND_FIELDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select></div>
          )}
          <div className="ins-grid2">
            <NumField label="X mm" value={el.x} on={v => on({ x: v })} title="距标签左边缘的距离（毫米）" />
            <NumField label="Y mm" value={el.y} on={v => on({ y: v })} title="距标签上边缘的距离（毫米）" />
          </div>
          <NumField label="字号 pt" value={el.fontSize ?? 9} step={0.5} title="字体大小（磅）；也可拖动元素右下角的方块调整" on={v => on({ fontSize: v })} />
        </>
      ) : (
        <>
          <div className="field"><span className="label">码制</span>
            <select className="select select-sm" value={el.symbology || 'code128'} onChange={e => on({ symbology: e.target.value })} title="条码类型：Code128 最通用；QR/DataMatrix 适合小标签">
              {SYMBOLOGIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select></div>
          <div className="field"><span className="label">绑定字段</span>
            <select className="select select-sm" value={el.bind || 'code'} onChange={e => on({ bind: e.target.value })} title="条码内容取自记录中的哪个字段（条码内容通常=菌株号）">
              {BIND_FIELDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select></div>
          <div className="ins-grid2">
            <NumField label="X mm" value={el.x} on={v => on({ x: v })} title="距标签左边缘的距离（毫米）" />
            <NumField label="Y mm" value={el.y} on={v => on({ y: v })} title="距标签上边缘的距离（毫米）" />
          </div>
          <div className="ins-grid2">
            <NumField label="宽 mm" value={el.w ?? 34} on={v => on({ w: v })} title="条码宽度（毫米）；也可拖动右下角方块调整" />
            <NumField label="高 mm" value={el.h ?? 8} on={v => on({ h: v })} title="条码高度（毫米）；也可拖动右下角方块调整" />
          </div>
        </>
      )}
    </div>
  );
}

function NumField({ label, value, on, step = 0.1, title }: { label: string; value: number; on: (n: number) => void; step?: number; title?: string }) {
  const handle = (e: ChangeEvent<HTMLInputElement>) => on(Math.max(0, Number(e.target.value) || 0));
  return (
    <div className="field">
      <span className="label">{label}</span>
      <input className="input input-sm num" type="number" step={step} min={0} value={Number.isFinite(value) ? value : 0} onChange={handle} title={title || label} />
    </div>
  );
}
