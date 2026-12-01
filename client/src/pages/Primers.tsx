import { useEffect, useMemo, useState } from 'react';
import { Dna, Plus, Search, Trash2, PencilLine } from 'lucide-react';
import { PageHeader, SectionCard, Tabs, Toolbar, Modal, EmptyState, SkeletonLines, Pagination, toast } from '../components/ui';
import { api, qs } from '../api';

/* ---- 与 server/src/services/primer.js 同步的只读计算（前端即时预估，入库以后端为准）---- */
const SEQ_RE = /^[ACGTURYSWKMBDHVN]+$/;
function cleanSeq(s: string) { return (s || '').toUpperCase().replace(/[\s-]/g, ''); }
function gcFraction(seq: string) {
  let gc = 0, bases = 0;
  for (const c of seq.toUpperCase()) {
    if (c === 'G' || c === 'C') { gc++; bases++; }
    else if (c === 'A' || c === 'T' || c === 'U') bases++;
  }
  return bases ? gc / bases : 0;
}
function calcTm(seq: string): number | null {
  const n = (seq || '').length;
  if (!n) return null;
  return Math.round((81.5 + 16.6 * Math.log10(0.05) + 41 * gcFraction(seq) - 675 / n) * 10) / 10;
}
function calcWallace(seq: string): number | null {
  if (!seq) return null;
  let at = 0, gc = 0;
  for (const c of seq.toUpperCase()) {
    if (c === 'A' || c === 'T' || c === 'U') at++;
    else if (c === 'G' || c === 'C') gc++;
  }
  return 2 * at + 4 * gc;
}
const BASE_MW: Record<string, number> = { A: 313.21, T: 304.2, C: 289.18, G: 329.21, U: 305.2 };
function calcMW(seq: string): number | null {
  let sum = 0;
  for (const c of seq.toUpperCase()) { const m = BASE_MW[c]; if (m) sum += m; }
  if (!sum) return null;
  return Math.round((sum - 61.96) * 100) / 100;
}

const EMPTY_PRIMER = {
  name: '', sequence: '', mod_5p: '', mod_3p: '', purity: '', form: '',
  scale_nmol: '', od260: '', mw: '', tm: '', conc: '', conc_unit: '', remaining: '', remaining_unit: '',
  low_threshold: '', tubes_remaining: '', location: '', supplier: '', order_no: '', order_date: '', note: '',
};
const EMPTY_PAIR = { name: '', forward_id: '', reverse_id: '', target: '', marker: '', expected_size: '', note: '' };

const f1 = (v: number | null) => (v == null ? '—' : v.toFixed(1));
const f2 = (v: number | null) => (v == null ? '—' : v.toFixed(2));

/* ---- 序列即时计算面板（Modal 内）：非法字符红提示 + 长度/GC%/Tm/Wallace/MW ---- */
function SeqCalc({ sequence }: { sequence: string }) {
  const seq = useMemo(() => cleanSeq(sequence), [sequence]);
  const bad = seq.length > 0 && !SEQ_RE.test(seq);
  const tm = calcTm(seq), wall = calcWallace(seq), mw = calcMW(seq);
  return (
    <div className="card card-pad" style={{ padding: 'var(--sp-3)', background: 'var(--ash-50, var(--surface))' }}>
      {bad
        ? <div style={{ color: 'var(--danger)', fontSize: 'var(--fs-xs)' }}>⚠️ 序列含非法字符（只允许 ACGTU 与简并码 RYSWKMBDHVN），提交会被拦截</div>
        : seq.length === 0
          ? <div className="muted" style={{ fontSize: 'var(--fs-xs)' }}>输入序列后这里实时显示计算值</div>
          : <div style={{ display: 'flex', gap: 'var(--sp-4)', flexWrap: 'wrap', fontSize: 'var(--fs-sm)' }}>
              <span className="num">长度 <b>{seq.length}</b></span>
              <span className="num">GC% <b>{(gcFraction(seq) * 100).toFixed(0)}%</b></span>
              <span className="num">Tm ≈ <b>{f1(tm)}</b> ℃</span>
              <span className="num">Wallace ≈ <b>{wall == null ? '—' : wall}</b> ℃</span>
              <span className="num">MW ≈ <b>{f2(mw)}</b> g/mol</span>
            </div>}
      <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 4 }}>
        Tm 按 Bolton-McCarthy 公式（50mM 盐浓度）；MW 为单链 DNA 分子量。简并码（R/Y/…）不计 GC 与分子量。
      </div>
    </div>
  );
}

export default function Primers() {
  const [tab, setTab] = useState<'primers' | 'pairs'>('primers');
  const [dicts, setDicts] = useState<Record<string, { code: string; title_zh: string }[]>>({});

  // 引物列表
  const [rows, setRows] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [q, setQ] = useState('');
  const [lowOnly, setLowOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const SIZE = 50;

  // 引物对列表
  const [pairs, setPairs] = useState<any[]>([]);
  const [pairQ, setPairQ] = useState('');
  const [primerOptions, setPrimerOptions] = useState<any[]>([]);
  const [pairLoading, setPairLoading] = useState(true);

  const [editing, setEditing] = useState<any | null>(null); // 'new' | row
  const [form, setForm] = useState<any>({ ...EMPTY_PRIMER });
  const [saving, setSaving] = useState(false);

  const [editingPair, setEditingPair] = useState<any | null>(null); // 'new' | pair
  const [pairForm, setPairForm] = useState<any>({ ...EMPTY_PAIR });

  useEffect(() => { (async () => {
    for (const g of ['primer_mod', 'primer_purity', 'primer_form']) {
      try { const r = await api<{ items: { code: string; title_zh: string }[] }>(`/api/dict?group=${g}`); setDicts((d) => ({ ...d, [g]: r.items || [] })); } catch {}
    }
  })(); }, []);

  const loadPrimers = async () => {
    setLoading(true);
    try {
      const r = await api(`/api/primers${qs({ q, low: lowOnly ? '1' : '', limit: SIZE, offset: (page - 1) * SIZE })}`);
      setRows(r.rows || []); setTotal(r.total || 0);
    } catch (e: any) { toast(e.message || '加载失败', 'danger'); }
    setLoading(false);
  };
  useEffect(() => { loadPrimers(); }, [q, lowOnly, page]);

  const loadPairs = async () => {
    setPairLoading(true);
    try {
      const r = await api(`/api/primer-pairs${qs({ q: pairQ })}`);
      setPairs(r.rows || []);
    } catch (e: any) { toast(e.message || '加载失败', 'danger'); }
    setPairLoading(false);
  };
  useEffect(() => { loadPairs(); }, [pairQ]);

  const isLow = (r: any) => r.remaining != null && r.low_threshold != null && r.remaining < r.low_threshold;
  const isManual = (r: any, col: 'tm' | 'mw', calc: (s: string) => number | null) => {
    const c = calc(r.sequence);
    return r[col] != null && c != null && Math.abs(r[col] - c) > 0.05;
  };

  const openNew = () => { setForm({ ...EMPTY_PRIMER }); setEditing('new'); };
  const openEdit = (r: any) => {
    const f: any = { ...EMPTY_PRIMER };
    for (const k of Object.keys(EMPTY_PRIMER)) f[k] = r[k] == null ? '' : String(r[k]);
    setForm(f); setEditing(r);
  };
  const save = async () => {
    if (!form.name.trim()) return toast('名称不能为空', 'warn');
    setSaving(true);
    try {
      if (editing === 'new') {
        await api('/api/primers', { method: 'POST', body: JSON.stringify(form) });
        toast('已新增引物');
      } else {
        // 修改序列且用户未手动改 tm/mw 时，省略未改动的 tm/mw 让后端按新序列重算（避免回传旧值锁死手改）
        const payload: any = { ...form };
        const seqChanged = cleanSeq(form.sequence) !== cleanSeq(editing.sequence || '');
        if (seqChanged) {
          if (String(form.tm ?? '') === String(editing.tm ?? '')) delete payload.tm;
          if (String(form.mw ?? '') === String(editing.mw ?? '')) delete payload.mw;
        }
        await api(`/api/primers/${editing.id}`, { method: 'PATCH', body: JSON.stringify(payload) });
        toast('已保存');
      }
      setEditing(null); loadPrimers();
    } catch (e: any) { toast(e.message || '保存失败', 'danger'); }
    setSaving(false);
  };
  const del = async (r: any) => {
    if (!confirm(`删除引物「${r.name}」？被引物对引用的引物需先删除对应引物对。`)) return;
    try { await api(`/api/primers/${r.id}`, { method: 'DELETE' }); toast('已删除'); loadPrimers(); loadPairs(); }
    catch (e: any) { toast(e.message || '删除失败', 'danger'); }
  };

  const openPairNew = async () => { setPairForm({ ...EMPTY_PAIR }); setEditingPair('new'); await ensureOptions(); };
  const openPairEdit = async (p: any) => {
    setPairForm({
      name: p.name || '', forward_id: p.forward_id || '', reverse_id: p.reverse_id || '',
      target: p.target || '', marker: p.marker || '', expected_size: p.expected_size == null ? '' : String(p.expected_size), note: p.note || '',
    });
    setEditingPair(p); await ensureOptions();
  };
  const ensureOptions = async () => {
    // 每次打开弹层都重拉：新建/编辑引物后下拉要能看到最新数据（不能只拉一次）
    try { const r = await api(`/api/primers${qs({ limit: 500, offset: 0 })}`); setPrimerOptions(r.rows || []); } catch {}
  };
  const savePair = async () => {
    if (!pairForm.name.trim()) return toast('名称不能为空', 'warn');
    if (!pairForm.forward_id || !pairForm.reverse_id) return toast('请选择正向与反向引物', 'warn');
    setSaving(true);
    try {
      if (editingPair === 'new') { await api('/api/primer-pairs', { method: 'POST', body: JSON.stringify(pairForm) }); toast('已新增引物对'); }
      else { await api(`/api/primer-pairs/${editingPair.id}`, { method: 'PATCH', body: JSON.stringify(pairForm) }); toast('已保存'); }
      setEditingPair(null); loadPairs();
    } catch (e: any) { toast(e.message || '保存失败', 'danger'); }
    setSaving(false);
  };
  const delPair = async (p: any) => {
    if (!confirm(`删除引物对「${p.name}」？`)) return;
    try { await api(`/api/primer-pairs/${p.id}`, { method: 'DELETE' }); toast('已删除'); loadPairs(); }
    catch (e: any) { toast(e.message || '删除失败', 'danger'); }
  };

  const opts = (g: string) => (dicts[g] || []).map((d) => <option key={d.code} value={d.code}>{d.title_zh}</option>);
  const ef = (k: string) => (e: any) => setForm((f: any) => ({ ...f, [k]: e.target.value }));
  const pf = (k: string) => (e: any) => setPairForm((f: any) => ({ ...f, [k]: e.target.value }));
  const primerOptionLabel = (p: any) => `${p.name}（${(p.sequence || '').slice(0, 10)}…，Tm ${p.tm == null ? '—' : p.tm}）`;
  const hintStyle = { fontSize: 'var(--fs-xs)', lineHeight: 1.5 } as const;

  return (
    <div>
      <PageHeader eyebrow="引物库" title="引物管理"
        subtitle="登记引物单体与引物对。序列保存后自动计算 Tm / 分子量 / GC%，剩余量低于阈值会自动提醒补订。" />
      <Tabs tabs={[['primers', '引物'], ['pairs', '引物对']]} value={tab} onChange={(v) => setTab(v as 'primers' | 'pairs')} />

      {tab === 'primers' && (
        <div style={{ marginTop: 'var(--sp-4)' }}>
          <Toolbar>
            <div className="field" style={{ minWidth: 260 }}>
              <span className="label">搜索</span>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <Search size={15} className="muted" />
                <input className="input" placeholder="名称 / 序列 / 位置 / 供应商 / 备注" value={q}
                  onChange={(e) => { setQ(e.target.value); setPage(1); }} />
              </div>
            </div>
            <div className="field">
              <span className="label">低量</span>
              <button className={`btn btn-sm ${lowOnly ? 'btn-primary' : 'btn-ghost'}`} onClick={() => { setLowOnly(!lowOnly); setPage(1); }}>
                {lowOnly ? '● 仅看低量' : '○ 仅看低量'}
              </button>
            </div>
            <div className="field">
              <span className="label">&nbsp;</span>
              <button className="btn btn-primary" onClick={openNew}><Plus size={15} /> 新增引物</button>
            </div>
          </Toolbar>
          <SectionCard title={`引物台账（${total}）`} bleed>
            {loading ? <SkeletonLines rows={6} /> : (
              <table className="table">
                <thead><tr>
                  <th>名称</th><th>序列</th><th>5' 修饰</th><th>3' 修饰</th><th>纯度</th>
                  <th className="num">Tm ℃</th><th className="num">余量</th><th>位置</th><th>供应商</th><th className="ta-r">操作</th>
                </tr></thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id}>
                      <td>{r.name}</td>
                      <td className="mono muted" style={{ maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={r.sequence}>{r.sequence}</td>
                      <td>{r.mod_5p || '—'}</td>
                      <td>{r.mod_3p || '—'}</td>
                      <td>{r.purity || '—'}</td>
                      <td className="num">{r.tm == null ? '—' : r.tm}{isManual(r, 'tm', calcTm) && <span title="此值手动修改过，未跟随序列自动计算" style={{ color: 'var(--warn)' }}> ✎</span>}</td>
                      <td className="num" style={isLow(r) ? { color: 'var(--danger)', fontWeight: 700 } : undefined}>
                        {r.remaining == null ? '—' : `${r.remaining}${r.remaining_unit || ''}`}{r.tubes_remaining != null && ` / 剩${r.tubes_remaining}管`}{isLow(r) && ' ⚠'}
                      </td>
                      <td>{r.location || '—'}</td>
                      <td>{r.supplier || '—'}</td>
                      <td className="ta-r">
                        <button className="btn btn-ghost btn-sm" onClick={() => openEdit(r)}><PencilLine size={14} /></button>
                        <button className="btn btn-ghost btn-sm" onClick={() => del(r)} title="删除"><Trash2 size={14} /></button>
                      </td>
                    </tr>
                  ))}
                  {rows.length === 0 && <tr><td colSpan={10}><EmptyState icon={<Dna size={22} />} title="还没有登记引物" hint="点右上角「新增引物」，填名称和序列即可；其余字段（修饰、余量、位置等）都可以之后补。" /></td></tr>}
                  {rows.length > 0 && total > SIZE && <tr><td colSpan={10}><Pagination page={page} size={SIZE} total={total} onPage={setPage} /></td></tr>}
                </tbody>
              </table>
            )}
          </SectionCard>
        </div>
      )}

      {tab === 'pairs' && (
        <div style={{ marginTop: 'var(--sp-4)' }}>
          <Toolbar>
            <div className="field" style={{ minWidth: 240 }}>
              <span className="label">搜索</span>
              <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                <Search size={15} className="muted" />
                <input className="input" placeholder="名称 / 目标 / marker" value={pairQ} onChange={(e) => setPairQ(e.target.value)} />
              </div>
            </div>
            <div className="field">
              <span className="label">&nbsp;</span>
              <button className="btn btn-primary" onClick={openPairNew}><Plus size={15} /> 新增引物对</button>
            </div>
          </Toolbar>
          <SectionCard title={`引物对（${pairs.length}）`} bleed>
            {pairLoading ? <SkeletonLines rows={4} /> : (
              <table className="table">
                <thead><tr>
                  <th>名称</th><th>正向 → 反向</th><th>目标</th><th>Marker</th><th className="num">预期产物 bp</th><th className="ta-r">操作</th>
                </tr></thead>
                <tbody>
                  {pairs.map((p) => {
                    const fMods = [p.forward_mod, p.forward_mod_3p].filter(Boolean).join('/');
                    const rMods = [p.reverse_mod_5p, p.reverse_mod].filter(Boolean).join('/');
                    return (
                    <tr key={p.id}>
                      <td>{p.name}</td>
                      <td className="num" style={{ fontSize: 'var(--fs-sm)' }}>
                        <b>{p.forward_name || '（已删除）'}</b>{fMods ? `（${fMods}）` : ''}{p.forward_tm != null ? ` Tm ${p.forward_tm}` : ''}
                        {' → '}
                        <b>{p.reverse_name || '（已删除）'}</b>{rMods ? `（${rMods}）` : ''}{p.reverse_tm != null ? ` Tm ${p.reverse_tm}` : ''}
                      </td>
                      <td>{p.target || '—'}</td>
                      <td>{p.marker || '—'}</td>
                      <td className="num">{p.expected_size == null ? '—' : p.expected_size}</td>
                      <td className="ta-r">
                        <button className="btn btn-ghost btn-sm" onClick={() => openPairEdit(p)}><PencilLine size={14} /></button>
                        <button className="btn btn-ghost btn-sm" onClick={() => delPair(p)} title="删除"><Trash2 size={14} /></button>
                      </td>
                    </tr>
                    );
                  })}
                  {pairs.length === 0 && <tr><td colSpan={6}><EmptyState icon={<Dna size={22} />} title="还没有引物对" hint="先在「引物」页签登记正、反向引物，再点「新增引物对」把它们组成一对。" /></td></tr>}
                </tbody>
              </table>
            )}
          </SectionCard>
        </div>
      )}

      {/* ---- 引物编辑 Modal：两列网格 + 白话说明 + 序列即时计算 ---- */}
      <Modal open={!!editing} onClose={() => setEditing(null)} title={editing === 'new' ? '新增引物' : `编辑引物：${editing?.name}`} wide
        footer={<><button className="btn btn-ghost" onClick={() => setEditing(null)}>取消</button><button className="btn btn-primary" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button></>}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-3)' }}>
          <div className="field"><span className="label">名称 *</span>
            <input className="input" value={form.name} onChange={ef('name')} placeholder="如 Pi02_1_F" />
            <span className="muted" style={hintStyle}>给这条引物起个名字。建议格式：位点编号_序号_F/R（F=正向、R=反向），方便跟引物对对应。</span>
          </div>
          <div className="field"><span className="label">序列 *</span>
            <input className="input mono" value={form.sequence} onChange={ef('sequence')} placeholder="如 ACGTACGTACGTACGTACGT" />
            <span className="muted" style={hintStyle}>碱基序列。粘贴时夹带的空格、连字符会自动去掉，小写自动转大写；允许简并码 RYSWKMBDHVN。</span>
          </div>
          <div style={{ gridColumn: '1 / -1' }}><SeqCalc sequence={form.sequence} /></div>
          <div className="field"><span className="label">5' 修饰</span>
            <select className="input" value={form.mod_5p} onChange={ef('mod_5p')}>
              <option value="">— 不修饰 —</option>{opts('primer_mod')}
            </select>
            <span className="muted" style={hintStyle}>加在引物头部的修饰（如荧光基团 FAM / HEX）。没有就留空。选项可在「字典管理」的 primer_mod 分组里增删。</span>
          </div>
          <div className="field"><span className="label">3' 修饰</span>
            <select className="input" value={form.mod_3p} onChange={ef('mod_3p')}>
              <option value="">— 不修饰 —</option>{opts('primer_mod')}
            </select>
            <span className="muted" style={hintStyle}>加在引物尾部的修饰（如 BHQ1 淬灭基团、MGB）。没有就留空。</span>
          </div>
          <div className="field"><span className="label">纯度</span>
            <select className="input" value={form.purity} onChange={ef('purity')}>
              <option value="">— 未填 —</option>{opts('primer_purity')}
            </select>
            <span className="muted" style={hintStyle}>合成订单上的纯度档次：desalt（脱盐，常规实验够用）/ HPLC / PAGE（高纯，用于测序或定量）。看供应商订单单。</span>
          </div>
          <div className="field"><span className="label">形态</span>
            <select className="input" value={form.form} onChange={ef('form')}>
              <option value="">— 未填 —</option>{opts('primer_form')}
            </select>
            <span className="muted" style={hintStyle}>到货形态：干粉（需自己溶解）或液体（直接用）。</span>
          </div>
          <div className="field"><span className="label">合成规模 nmol</span>
            <input className="input" type="number" value={form.scale_nmol} onChange={ef('scale_nmol')} placeholder="如 20" />
            <span className="muted" style={hintStyle}>下单时的合成量（纳摩尔）。一般 20 就够。</span>
          </div>
          <div className="field"><span className="label">OD260</span>
            <input className="input" type="number" value={form.od260} onChange={ef('od260')} />
            <span className="muted" style={hintStyle}>紫外吸光实测值，用来精确定浓度。没有仪器或没测就留空，之后补。</span>
          </div>
          <div className="field"><span className="label">Tm ℃</span>
            <input className="input" type="number" value={form.tm} onChange={ef('tm')} placeholder="留空 = 自动按序列计算" />
            <span className="muted" style={hintStyle}>退火温度估算。留空自动算（Bolton-McCarthy 公式）；填了数字就按你填的算手改值；清空再保存可恢复自动计算。</span>
          </div>
          <div className="field"><span className="label">分子量 MW g/mol</span>
            <input className="input" type="number" value={form.mw} onChange={ef('mw')} placeholder="留空 = 自动按序列计算" />
            <span className="muted" style={hintStyle}>单链 DNA 分子量。同 Tm：留空自动算，填数=手改，清空=回自动。</span>
          </div>
          <div className="field"><span className="label">溶解浓度 + 单位</span>
            <div style={{ display: 'flex', gap: 6 }}>
              <input className="input" type="number" value={form.conc} onChange={ef('conc')} placeholder="如 100" />
              <input className="input" value={form.conc_unit} onChange={ef('conc_unit')} placeholder="μM" style={{ width: 90 }} />
            </div>
            <span className="muted" style={hintStyle}>引物干粉溶解后的工作液浓度。</span>
          </div>
          <div className="field"><span className="label">剩余量 + 单位</span>
            <div style={{ display: 'flex', gap: 6 }}>
              <input className="input" type="number" value={form.remaining} onChange={ef('remaining')} placeholder="如 45" />
              <input className="input" value={form.remaining_unit} onChange={ef('remaining_unit')} placeholder="μl" style={{ width: 90 }} />
            </div>
            <span className="muted" style={hintStyle}>现在还剩多少。每次用掉记得更新，低于下面的阈值系统会提醒补订。</span>
          </div>
          <div className="field"><span className="label">低量阈值</span>
            <input className="input" type="number" value={form.low_threshold} onChange={ef('low_threshold')} placeholder="如 10" />
            <span className="muted" style={hintStyle}>剩余量低于这个数 → 消息中心自动提醒「引物低量」。留空 = 这条引物不参与低量提醒。</span>
          </div>
          <div className="field"><span className="label">剩余几管（可选）</span>
            <input className="input" type="number" value={form.tubes_remaining} onChange={ef('tubes_remaining')} placeholder="如 3" />
            <span className="muted" style={hintStyle}>引物常分装成好几管（母液 + 工作液）。填还剩几管，心里有数；留空不填也行。</span>
          </div>
          <div className="field"><span className="label">存放位置</span>
            <input className="input" value={form.location} onChange={ef('location')} placeholder="如 2号冰箱-上层-抽屉3" />
            <span className="muted" style={hintStyle}>自由填写，不用从系统里选，写清楚能找到就行。</span>
          </div>
          <div className="field"><span className="label">供应商</span>
            <input className="input" value={form.supplier} onChange={ef('supplier')} placeholder="如 生工 / 华大" />
          </div>
          <div className="field"><span className="label">订单号</span>
            <input className="input" value={form.order_no} onChange={ef('order_no')} />
          </div>
          <div className="field"><span className="label">订单日期</span>
            <input className="input" type="date" value={form.order_date} onChange={ef('order_date')} />
          </div>
          <div className="field" style={{ gridColumn: '1 / -1' }}><span className="label">备注</span>
            <input className="input" value={form.note} onChange={ef('note')} />
          </div>
        </div>
      </Modal>

      {/* ---- 引物对编辑 Modal ---- */}
      <Modal open={!!editingPair} onClose={() => setEditingPair(null)} title={editingPair === 'new' ? '新增引物对' : `编辑引物对：${editingPair?.name}`}
        footer={<><button className="btn btn-ghost" onClick={() => setEditingPair(null)}>取消</button><button className="btn btn-primary" disabled={saving} onClick={savePair}>{saving ? '保存中…' : '保存'}</button></>}>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 'var(--sp-3)' }}>
          <div className="field"><span className="label">名称 *</span>
            <input className="input" value={pairForm.name} onChange={pf('name')} placeholder="如 Pi02_1" />
            <span className="muted" style={hintStyle}>这对引物扩哪个目标的编号，一般取位点编号。</span>
          </div>
          <div className="field"><span className="label">预期产物 bp</span>
            <input className="input" inputMode="decimal" value={pairForm.expected_size} onChange={pf('expected_size')} placeholder="如 180，范围可写 450-500" />
            <span className="muted" style={hintStyle}>产物大小可能是个范围，直接写 450-500 即可；单个值写 180。</span>
          </div>
          <div className="field"><span className="label">正向引物 *</span>
            <select className="input" value={pairForm.forward_id} onChange={pf('forward_id')}>
              <option value="">— 请选择 —</option>
              {primerOptions.map((p) => <option key={p.id} value={p.id}>{primerOptionLabel(p)}</option>)}
            </select>
            <span className="muted" style={hintStyle}>下拉里显示 名称（序列前 10 碱基，Tm）。先在「引物」页签登记好。</span>
          </div>
          <div className="field"><span className="label">反向引物 *</span>
            <select className="input" value={pairForm.reverse_id} onChange={pf('reverse_id')}>
              <option value="">— 请选择 —</option>
              {primerOptions.map((p) => <option key={p.id} value={p.id}>{primerOptionLabel(p)}</option>)}
            </select>
            <span className="muted" style={hintStyle}>不能与正向选同一条。</span>
          </div>
          <div className="field"><span className="label">目标</span>
            <input className="input" value={pairForm.target} onChange={pf('target')} placeholder="如 Pi02 位点 SSR 扩增" />
            <span className="muted" style={hintStyle}>这对引物扩增的目标/用途，一句话。</span>
          </div>
          <div className="field"><span className="label">Marker</span>
            <input className="input" value={pairForm.marker} onChange={pf('marker')} />
            <span className="muted" style={hintStyle}>关联的分子标记名（如有）。没有就留空。</span>
          </div>
          <div className="field" style={{ gridColumn: '1 / -1' }}><span className="label">备注</span>
            <input className="input" value={pairForm.note} onChange={pf('note')} />
          </div>
        </div>
      </Modal>
    </div>
  );
}
