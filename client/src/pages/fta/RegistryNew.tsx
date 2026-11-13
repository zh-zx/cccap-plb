import { useEffect, useState } from 'react';
import { Eye } from 'lucide-react';
import { api, qs } from '../../api';
import { SectionCard, toast } from '../../components/ui';
import Ledger from './Ledger';

// 收样登记（F1）：收到回寄卡片 → 系统自动按「国家-年份-序号」连续分配卡号/样品号。
// 中国样品特例 CN-YYYY-{省码}{序号}（如 CN-2019-5320 = 云南省 20 号）。
type PreviewT = { card_nos: string[]; sample_nos: string[]; total_samples: number };
type ResultT = { return_id: string; card_count: number; sample_count_total: number; card_nos: string[]; sample_nos: string[] };

const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const emptyForm = () => ({
  received_date: today(), year: String(new Date().getFullYear()), country: '', province: '', card_type: '',
  sample_count: '2', quantity: '', courier: '', sender: '', tracking_no: '', note: '',
});

// 单字段：标签 + 输入 + 白话说明（零基础红线：每个字段一行「这是干什么的 / 填什么 / 留空会怎样」）
function Field({ label, hint, children }: { label: string; hint: string; children: React.ReactNode }) {
  return (
    <div className="field" style={{ minWidth: 200, flex: '1 1 200px' }}>
      <span className="label">{label}</span>
      {children}
      <span className="muted" style={{ fontSize: 'var(--fs-xs)', lineHeight: 1.5 }}>{hint}</span>
    </div>
  );
}

export default function RegistryNew() {
  // 页内双视图：收样登记（表单）/ 收样台账。深链 #/fta?tab=registry&v=ledger 时默认打开台账
  // （FtaHub 只解析 tab 参数，v 由本组件挂载时自取，页签内部切换不写 hash 的行为不变）
  const [view, setView] = useState<'form' | 'ledger'>(() => {
    const i = location.hash.indexOf('?');
    return i >= 0 && new URLSearchParams(location.hash.slice(i + 1)).get('v') === 'ledger' ? 'ledger' : 'form';
  });
  const [form, setForm] = useState<any>(emptyForm());
  const [dict, setDict] = useState<any>({});
  const [preview, setPreview] = useState<PreviewT | null>(null);
  const [result, setResult] = useState<ResultT | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => { (async () => {
    const [country, province, card_type, courier] = await Promise.all([
      api('/api/dict?group=country'), api('/api/dict?group=province'),
      api('/api/dict?group=card_type'), api('/api/dict?group=courier'),
    ]);
    setDict({ country: country.items, province: province.items, card_type: card_type.items, courier: courier.items });
  })(); }, []);

  const set = (k: string) => (e: any) => { setForm((f: any) => ({ ...f, [k]: e.target.value })); setPreview(null); }; // 表单改动使预览失效
  const isCN = String(form.country).toUpperCase() === 'CN';

  function validate(): string {
    if (!form.country) return '请先选择来源国家';
    if (!/^\d{4}$/.test(String(form.year || ''))) return '样品年份必须是 4 位数字（如 2026）';
    if (isCN && !form.province) return '来源国家为中国时必须选择省份';
    const sc = Number(form.sample_count), qt = Number(form.quantity);
    if (!Number.isInteger(sc) || sc < 1 || sc > 4) return '每卡样品数必须是 1–4 的整数';
    if (!Number.isInteger(qt) || qt < 1 || qt > 200) return '卡片数量必须是 1–200 的整数';
    return '';
  }

  async function doPreview() {
    const err = validate();
    if (err) { toast(err, 'warn'); return; }
    try {
      const r = await api<PreviewT>('/api/fta/numbering/preview' + qs({
        country: form.country, year: form.year, province: form.province, sample_count: form.sample_count, quantity: form.quantity,
      }));
      setPreview(r);
    } catch (e: any) { toast(e.message || '预览失败', 'danger'); }
  }

  async function submit() {
    const err = validate();
    if (err) { toast(err, 'warn'); return; }
    setBusy(true);
    try {
      const r = await api<ResultT>('/api/fta/registries', {
        method: 'POST', body: JSON.stringify({ ...form, sample_count: Number(form.sample_count), quantity: Number(form.quantity) }),
      });
      setResult(r); setPreview(null);
      toast(`已登记 ${r.card_count} 张卡 / ${r.sample_count_total} 个样品`, 'ok');
    } catch (e: any) { toast(e.message || '登记失败', 'danger'); }
    finally { setBusy(false); }
  }

  // 登记成功的样品目前只有编号——跳样品管理时带上本次登记的国家/样品年份预填筛选
  function samplesLink() {
    const p = new URLSearchParams({ tab: 'samples' });
    if (form.country) p.set('country', String(form.country));
    if (form.year) p.set('year', String(form.year));
    return `#/fta?${p.toString()}`;
  }

  // 成功页：列出全部新编号 + 两个去向（收样台账 / 样品管理）
  if (result) {
    const perCard = result.sample_count_total / result.card_count;
    return (
      <SectionCard eyebrow="收样登记" title="登记完成"
        actions={<button className="btn btn-ghost btn-sm" onClick={() => { setResult(null); setForm(emptyForm()); }}>再登记一批</button>}>
        <p style={{ margin: '0 0 var(--sp-3)' }}>
          本次共登记 <b className="num">{result.card_count}</b> 张卡、<b className="num">{result.sample_count_total}</b> 个样品，编号已连续分配：
        </p>
        <div className="card" style={{ overflow: 'auto' }}>
          <table className="table">
            <thead><tr><th>卡号</th><th>该卡的样品编号</th></tr></thead>
            <tbody>
              {result.card_nos.map((cn, i) => (
                <tr key={cn}>
                  <td className="mono">{cn}</td>
                  <td className="mono">{result.sample_nos.slice(i * perCard, (i + 1) * perCard).join('　')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted" style={{ fontSize: 'var(--fs-sm)', margin: 'var(--sp-3) 0 0' }}>
          回收流水号 <span className="mono">{result.return_id}</span>。
          样品目前只有编号——下一步补采样信息（寄主、地点、采样人等），可去样品管理逐个补录，或在「收样 → 采样信息」页按 Excel 批量导入。
        </p>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 'var(--sp-3)' }}>
          <button className="btn btn-primary" title="打开收样台账：这批登记会作为一行出现在台账里，可查看编号段与补采样进度"
            onClick={() => { setResult(null); setView('ledger'); }}>查看收样台账</button>
          <a className="btn btn-ghost" href={samplesLink()} title="打开样品列表，并按本次登记的国家 / 样品年份预填筛选">去样品管理</a>
        </div>
      </SectionCard>
    );
  }

  const per = Number(form.sample_count) || 2;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
      {/* 登记表单 / 收样台账 页内切换（样式与 FtaHub 组签一致，带白话 title） */}
      <div className="tabs" role="tablist" aria-label="收样登记 / 收样台账切换">
        <button type="button" role="tab" aria-selected={view === 'form'} className={`tab${view === 'form' ? ' active' : ''}`}
          title="收样登记：填写回收信息，系统自动按「国家-年份-序号」连续分配卡号与样品号"
          onClick={() => setView('form')}>收样登记</button>
        <button type="button" role="tab" aria-selected={view === 'ledger'} className={`tab${view === 'ledger' ? ' active' : ''}`}
          title="收样台账：今年收了哪些地方、各收了多少，可筛选、可编辑，可跳样品管理与补采样"
          onClick={() => setView('ledger')}>收样台账</button>
      </div>

      {view === 'ledger' ? (
        <Ledger onGoRegister={() => setView('form')} />
      ) : (<>
      <SectionCard eyebrow="收样登记" title="收到一批回寄的 FTA 卡">
        <p className="muted" style={{ margin: '0 0 var(--sp-4)', fontSize: 'var(--fs-sm)' }}>
          在这里登记寄回的卡片，系统会自动、连续地分配样品编号。规则：国家码-年份-序号（如 TH-2026-01）；
          中国样品带省码（如 CN-2019-5320 = 云南 20 号）。
        </p>
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--sp-4)' }}>
          <Field label="收样日期" hint="卡片寄到的日期，会记入回收流水；留空不影响编号。">
            <input className="input" type="date" value={form.received_date} onChange={set('received_date')} />
          </Field>
          <Field label="样品年份" hint="编号里的年份，一般填样品的采集年份（例如 2019 年采的样就填 2019）。">
            <input className="input" type="number" min={1990} max={2100} value={form.year} onChange={set('year')} />
          </Field>
          <Field label="来源国家" hint="样品来自哪个国家/地区，决定编号前缀（TH=泰国、CN=中国）。必填。">
            <select className="select" value={form.country} onChange={set('country')}>
              <option value="">选择…</option>
              {(dict.country || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh} {o.code}</option>)}
            </select>
          </Field>
          {isCN && (
            <Field label="省份" hint="中国样品必选。编号会带上省码（如云南=53、黑龙江=23）。其他国家不显示这一项。">
              <select className="select" value={form.province} onChange={set('province')}>
                <option value="">选择…</option>
                {(dict.province || []).map((o: any) => <option key={o.id} value={o.title_zh}>{o.title_zh}</option>)}
              </select>
            </Field>
          )}
          <Field label="卡片类型" hint="收到的是哪种卡。没特别需求选「2样品迷你卡或裁切卡」；可留空。">
            <select className="select" value={form.card_type} onChange={set('card_type')}>
              <option value="">选择…</option>
              {(dict.card_type || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}
            </select>
          </Field>
          <Field label="每卡样品数" hint="一张卡上采了几个样：标准卡 4、迷你卡 2。系统按这个数给每张卡连号。">
            <select className="select" value={form.sample_count} onChange={set('sample_count')}>
              {[1, 2, 3, 4].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </Field>
          <Field label="卡片数量" hint={`这次一共收到几张卡（1–200）。系统会按每卡 ${per} 个样品连续分配 ${per}×数量 个编号。`}>
            <input className="input" type="number" min={1} max={200} value={form.quantity} onChange={set('quantity')} />
          </Field>
          <Field label="快递公司" hint="选填。填了会记入回收流水，方便日后查件。">
            <select className="select" value={form.courier} onChange={set('courier')}>
              <option value="">选择…</option>
              {(dict.courier || []).map((o: any) => <option key={o.id} value={o.code}>{o.title_zh}</option>)}
            </select>
          </Field>
          <Field label="寄件人" hint="选填。卡片是谁寄来的（同行、合作方姓名）。">
            <input className="input" value={form.sender} onChange={set('sender')} />
          </Field>
          <Field label="快递单号" hint="选填。物流单号，用于对账与追踪包裹。">
            <input className="input" value={form.tracking_no} onChange={set('tracking_no')} />
          </Field>
          <Field label="备注" hint="选填。其他需要记住的事（如卡片破损、少了一张）。">
            <input className="input" value={form.note} onChange={set('note')} />
          </Field>
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 'var(--sp-4)', alignItems: 'center', flexWrap: 'wrap' }}>
          <button className="btn btn-ghost" onClick={doPreview}><Eye size={16} />预览编号</button>
          <button className="btn btn-primary" onClick={submit} disabled={busy}>{busy ? '登记中…' : '确认登记'}</button>
          <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>建议先「预览编号」核对无误，再「确认登记」写入系统。</span>
        </div>
      </SectionCard>

      {preview && (
        <SectionCard eyebrow="编号预览" title={`将生成 ${preview.card_nos.length} 张卡 · ${preview.total_samples} 个样品`}>
          <div style={{ display: 'flex', gap: 'var(--sp-5)', flexWrap: 'wrap', marginBottom: 'var(--sp-3)' }}>
            <div><span className="label">首卡号</span><div className="mono" style={{ fontSize: 'var(--fs-lg)' }}>{preview.card_nos[0]}</div></div>
            <div><span className="label">末卡号</span><div className="mono" style={{ fontSize: 'var(--fs-lg)' }}>{preview.card_nos[preview.card_nos.length - 1]}</div></div>
            <div><span className="label">样品总数</span><div className="num" style={{ fontSize: 'var(--fs-lg)' }}>{preview.total_samples}</div></div>
          </div>
          <details>
            <summary style={{ cursor: 'pointer', fontSize: 'var(--fs-sm)', color: 'var(--text-dim)' }}>
              展开全部编号（{preview.sample_nos.length} 个）
            </summary>
            <div className="mono" style={{ marginTop: 'var(--sp-2)', fontSize: 'var(--fs-sm)', lineHeight: 1.9, wordBreak: 'break-all' }}>
              {preview.sample_nos.join('　')}
            </div>
          </details>
          <p className="muted" style={{ fontSize: 'var(--fs-xs)', margin: 'var(--sp-3) 0 0' }}>
            预览只是演算、不会占用编号；点「确认登记」才真正写入。表单有任何改动后预览自动失效，请重新预览。
          </p>
        </SectionCard>
      )}
      </>)}
    </div>
  );
}
