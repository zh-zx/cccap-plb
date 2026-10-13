import { useEffect, useState } from 'react';
import type { ChangeEvent } from 'react';
import { api } from '../../api';
import { toast, EmptyState } from '../../components/ui';

type ElemType = 'text' | 'barcode';
interface Elem { type: ElemType; bind?: string; value?: string; symbology?: string; x: number; y: number; w?: number; h?: number; fontSize?: number }
interface Draft { id: string | null; name: string; type: string; width: number; height: number; shape: string; dpi: number; output_kind: string; is_preset: boolean; elements: Elem[] }
interface TemplateRow { id: string; name: string; type?: string; width?: number; height?: number; shape?: string; dpi?: number; output_kind?: string; elements_json?: string; is_preset?: number; version?: number }

// 可绑定字段（培养物）：value=引擎使用的 key，label=中文显示
const BIND_FIELDS: [string, string][] = [
  ['isolate_no', '菌株号'], ['code', '条码内容 (=菌株号)'], ['isolation_year', '分离年'], ['medium', '介质'],
  ['generation', '代数'], ['last_activation_date', '最近活化'], ['location', '库位'], ['country', '国别'],
  ['host', '寄主'], ['variety', '品种'], ['date', '日期'], ['batch', '批次'], ['处理编号', '处理编号'],
];
// 码制：显示名 -> 引擎使用的小写值（与后端 SYM 映射一致）
const SYMBOLOGIES: [string, string][] = [
  ['code128', 'Code128'], ['code39', 'Code39'], ['ean13', 'EAN13'], ['upc', 'UPC'],
  ['qr', 'QR'], ['datamatrix', 'DataMatrix'], ['pdf417', 'PDF417'],
];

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

export default function Designer() {
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [draft, setDraft] = useState<Draft>(blankDraft());
  const [preview, setPreview] = useState('');
  const [dirty, setDirty] = useState(false);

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
  function changeType(i: number, type: ElemType) {
    setDraft(d => ({
      ...d,
      elements: d.elements.map((el, idx) => {
        if (idx !== i) return el;
        return type === 'barcode'
          ? { type, bind: el.bind || 'code', symbology: el.symbology || 'code128', x: el.x, y: el.y, w: el.w ?? 34, h: el.h ?? 8 }
          : { type, bind: el.bind || 'isolate_no', x: el.x, y: el.y, fontSize: el.fontSize ?? 9 };
      }),
    }));
    setDirty(true);
  }
  function addText() { setDraft(d => ({ ...d, elements: [...d.elements, { type: 'text', bind: 'isolate_no', x: 2, y: 2 + d.elements.length * 5, fontSize: 9 }] })); setDirty(true); }
  // 文本元素来源：绑定字段 vs 静态文字。选静态 → 去掉 bind（保存时 JSON.stringify 会丢弃 undefined）、写入 value；
  // 选绑定 → 恢复默认 bind、去掉 value。后端在无 bind 时渲染 e.value。
  function changeSource(i: number, src: 'bind' | 'static') {
    setDraft(d => ({
      ...d,
      elements: d.elements.map((el, idx) => idx === i
        ? (src === 'static' ? { ...el, bind: undefined, value: el.value ?? '静态文字' } : { ...el, bind: el.bind || 'isolate_no', value: undefined })
        : el),
    }));
    setDirty(true);
  }
  function addBarcode() { setDraft(d => ({ ...d, elements: [...d.elements, { type: 'barcode', bind: 'code', symbology: 'code128', x: 2, y: 18, w: 34, h: 8 }] })); setDirty(true); }
  function delElem(i: number) { setDraft(d => ({ ...d, elements: d.elements.filter((_, idx) => idx !== i) })); setDirty(true); }

  function loadTemplate(t: TemplateRow) {
    setDraft({
      id: t.id, name: t.name, type: t.type || 'culture', width: t.width ?? 50, height: t.height ?? 30,
      shape: t.shape || 'rect', dpi: t.dpi ?? 203, output_kind: t.output_kind || 'html',
      is_preset: !!t.is_preset, elements: parseElements(t.elements_json),
    });
    setPreview(''); setDirty(false);
  }
  function newDraft() { setDraft(blankDraft()); setPreview(''); setDirty(false); }

  async function save() {
    if (!draft.name.trim()) { toast('请填写模板名称', 'warn'); return; }
    const body = { name: draft.name, type: draft.type, width: draft.width, height: draft.height, shape: draft.shape, dpi: draft.dpi, output_kind: draft.output_kind, elements: draft.elements };
    try {
      if (draft.id && !draft.is_preset) {
        await api(`/api/labels/templates/${draft.id}`, { method: 'PUT', body: JSON.stringify(body) });
        toast('已保存模板', 'ok');
      } else {
        const r = await api('/api/labels/templates', { method: 'POST', body: JSON.stringify(body) });
        setDraft(d => ({ ...d, id: r.id, is_preset: false }));
        toast(draft.is_preset ? '预设已另存为新模板' : '已创建模板', 'ok');
      }
      setDirty(false);
      await loadTemplates();
    } catch (e: any) { toast(e?.message || '保存失败', 'danger'); }
  }

  async function doPreview() {
    if (!draft.id) { toast('预览基于已保存的模板，请先保存', 'warn'); return; }
    try {
      const r = await api(`/api/labels/preview?template=${encodeURIComponent(draft.id)}&kind=${encodeURIComponent(draft.type)}`);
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

  return (
    <div style={{ display: 'grid', gap: 'var(--sp-5)' }}>
      {/* 模板列表 */}
      <div className="card" style={{ overflow: 'hidden' }}>
        <div style={{ padding: 'var(--sp-4) var(--sp-5)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', borderBottom: '1px solid var(--border)' }}>
          <span className="label">模板库（{templates.length}）</span>
          <button className="btn btn-primary btn-sm" onClick={newDraft}>+ 新建模板</button>
        </div>
        <table className="table">
          <thead><tr><th>名称</th><th>类型</th><th>尺寸(mm)</th><th>输出</th><th style={{ width: 88, textAlign: 'right' }}>操作</th></tr></thead>
          <tbody>
            {templates.map(t => (
              <tr key={t.id} style={{ cursor: 'pointer' }} onClick={() => loadTemplate(t)}>
                <td style={{ fontWeight: 600 }}>{t.name}{t.is_preset ? ' ' : ''}{t.is_preset && <span className="pill">预设</span>}</td>
                <td className="muted">{t.type === 'host' ? '寄主' : '培养物'}</td>
                <td className="num">{t.width ?? 50} × {t.height ?? 30}</td>
                <td className="muted">{t.output_kind || 'html'}</td>
                <td style={{ textAlign: 'right' }}>
                  <button className="btn btn-ghost btn-sm" disabled={!!t.is_preset}
                    onClick={e => { e.stopPropagation(); del(t); }}>删除</button>
                </td>
              </tr>
            ))}
            {templates.length === 0 && <tr><td colSpan={5}><EmptyState title="还没有模板" hint="点“+ 新建模板”开始设计" /></td></tr>}
          </tbody>
        </table>
      </div>

      {/* 编辑器 */}
      <div className="card card-pad" style={{ display: 'grid', gap: 'var(--sp-4)' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <b style={{ fontSize: 'var(--fs-xl)' }}>{draft.id ? (draft.is_preset ? '编辑预设（保存将另存为新模板）' : '编辑模板') : '新模板'}{dirty ? ' ·' : ''}</b>
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-ghost" onClick={doPreview} disabled={!draft.id}>预览</button>
            <button className="btn btn-primary" onClick={save}>{draft.id && !draft.is_preset ? '保存' : '另存为新模板'}</button>
          </div>
        </div>

        {draft.is_preset && <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>预设模板不可覆盖或删除；编辑后保存会创建一份副本，可自由修改。</div>}

        {/* 元数据 */}
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(150px,1fr))', gap: 'var(--sp-4)' }}>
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
          <div className="field"><span className="label">宽 (mm)</span>
            <input className="input num" type="number" min={1} value={draft.width} onChange={e => patch('width', Number(e.target.value) || 0)} /></div>
          <div className="field"><span className="label">高 (mm)</span>
            <input className="input num" type="number" min={1} value={draft.height} onChange={e => patch('height', Number(e.target.value) || 0)} /></div>
        </div>

        {/* 元素编辑 */}
        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', margin: 'var(--sp-2) 0' }}>
            <span className="label">元素（{draft.elements.length}）— 坐标/尺寸单位 mm，字号单位 pt</span>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn btn-ghost btn-sm" onClick={addText}>+ 文本</button>
              <button className="btn btn-ghost btn-sm" onClick={addBarcode}>+ 条码</button>
            </div>
          </div>

          <div style={{ display: 'grid', gap: 'var(--sp-3)' }}>
            {draft.elements.map((el, i) => {
              const staticText = el.type === 'text' && !el.bind;
              return (
              <div key={i} className="card" style={{ padding: 'var(--sp-3) var(--sp-4)', display: 'flex', gap: 'var(--sp-3)', alignItems: 'flex-end', flexWrap: 'wrap' }}>
                <div className="field" style={{ width: 96 }}>
                  <span className="label">类型</span>
                  <select className="select" value={el.type} onChange={e => changeType(i, e.target.value as ElemType)}>
                    <option value="text">文本</option><option value="barcode">条码</option>
                  </select>
                </div>
                {el.type === 'text' && (
                  <div className="field" style={{ width: 116 }}>
                    <span className="label">来源</span>
                    <select className="select" value={staticText ? 'static' : 'bind'} onChange={e => changeSource(i, e.target.value as 'bind' | 'static')}>
                      <option value="bind">绑定字段</option><option value="static">静态文字</option>
                    </select>
                  </div>
                )}
                {el.type === 'text' && staticText ? (
                  <div className="field" style={{ width: 200 }}>
                    <span className="label">静态文字</span>
                    <input className="input" value={el.value ?? ''} placeholder="如 实验室专用" onChange={e => setElem(i, { value: e.target.value })} />
                  </div>
                ) : (
                  <div className="field" style={{ width: 160 }}>
                    <span className="label">绑定字段</span>
                    <select className="select" value={el.bind || ''} onChange={e => setElem(i, { bind: e.target.value })}>
                      <option value="">选择…</option>
                      {BIND_FIELDS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                    </select>
                  </div>
                )}
                <NumField label="X" value={el.x} on={v => setElem(i, { x: v })} />
                <NumField label="Y" value={el.y} on={v => setElem(i, { y: v })} />
                {el.type === 'text' ? (
                  <NumField label="字号 pt" value={el.fontSize ?? 9} step={0.5} on={v => setElem(i, { fontSize: v })} />
                ) : (
                  <>
                    <NumField label="宽 mm" value={el.w ?? 34} on={v => setElem(i, { w: v })} />
                    <NumField label="高 mm" value={el.h ?? 8} on={v => setElem(i, { h: v })} />
                    <div className="field" style={{ width: 130 }}>
                      <span className="label">码制</span>
                      <select className="select" value={el.symbology || 'code128'} onChange={e => setElem(i, { symbology: e.target.value })}>
                        {SYMBOLOGIES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                      </select>
                    </div>
                  </>
                )}
                <button className="btn btn-ghost btn-sm" style={{ marginLeft: 'auto' }} onClick={() => delElem(i)}>删除</button>
              </div>
              );
            })}
            {draft.elements.length === 0 && <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>还没有元素 — 点“+ 文本”或“+ 条码”添加。</div>}
          </div>
        </div>
      </div>

      {/* 预览 iframe */}
      {preview && (
        <div className="card card-pad">
          <div className="label" style={{ marginBottom: 8 }}>预览（基于已保存模板的示例记录）</div>
          <iframe title="模板预览" srcDoc={preview} style={{ width: '100%', height: 340, border: '1px solid var(--border)', borderRadius: 8, background: '#fff' }} />
        </div>
      )}
    </div>
  );
}

function NumField({ label, value, on, step = 1 }: { label: string; value: number; on: (n: number) => void; step?: number }) {
  const handle = (e: ChangeEvent<HTMLInputElement>) => on(Number(e.target.value) || 0);
  return (
    <div className="field" style={{ width: 92 }}>
      <span className="label">{label}</span>
      <input className="input num" type="number" step={step} min={0} value={Number.isFinite(value) ? value : 0} onChange={handle} />
    </div>
  );
}
