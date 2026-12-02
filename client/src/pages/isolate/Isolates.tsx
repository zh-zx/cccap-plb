import { useEffect, useState } from 'react';
import { Download, Microscope, ScanLine, Upload } from 'lucide-react';
import { api, qs, downloadFile } from '../../api';
import { Modal, Drawer, EmptyState, Pagination, StatusPill, SectionCard, toast } from '../../components/ui';
import { ScanDialog, useUsbScan } from '../../components/Scan';
import { localToday, fmtDateTime } from '../../time';
// 巡检类别中文标签（与 operator/Inspection 的 CATEGORIES 保持一致）
const CAT_LABEL: Record<string, string> = { activate: '活化检查', plate: '转板检查', tube: '冻存管检查' };

const emptyIso: any = { isolate_no:'', isolation_year:'', country:'', region:'', host:'', source_sample_id:'', source_org:'', status:'在保', note:'' };
const emptySc: any = { operator:'', activation_date:'', result:'成功', medium:'water', return_date:'', note:'', new_tube:{ storage_node_id:'', medium:'water', filled_date:'' } };
const VIEWS = [['list', '列表'], ['card', '卡片']] as const;
// v1.20.14 需求 1b：传代历史的类型标签补齐「活化」并写白话——转板即「转接培养基」；
// 行内随行显示培养基/介质，让每条活动一眼看清做了什么。
// Batch2 补充：淘汰/丢弃、单独转接培养基两类活动也给出中文标签；ISO_STATUSES 供状态筛选。
const SC_KIND_LABEL: Record<string, string> = { activate: '活化', plate: '转板（转接培养基）', tube: '转冻存管', discard: '状态/停保留痕', medium: '转接培养基' };
const MEDIUM_ZH: Record<string, string> = { water: '水', ln2: '液氮', dmso: 'DMSO', liquid_nitrogen: '液氮' };
const mediumZh = (m?: string | null) => (m ? (MEDIUM_ZH[m] || m) : '');
const ISO_STATUSES = ['在保', '长势不良', '失活', '丢失', '污染停保', '移出'] as const;
const STOPPED_SET = new Set(['失活', '丢失', '污染停保', '污染淘汰']);
// 批量编辑可选字段的中文名（弹层提示用）
const BATCH_LABEL: Record<string, string> = { country:'地区', host:'寄主', region:'省/州', isolation_year:'分离年份', source_org:'来源院所', status:'保藏状态', note:'备注' };

function DuePill({ due }: { due: any }) {
  if (!due || !due.due_date) return <span className="muted">—</span>;
  const cls = due.overdue ? 'pill danger' : due.due_soon ? 'pill warn' : 'pill ok';
  return <span className={cls}>{due.overdue ? `逾期 ${-due.days_left} 天` : `${due.days_left} 天后`}</span>;
}

function StatusBadge({ status }: { status?: string }) {
  const s = status || '在保';
  if (s === '在保') return <span className="pill ok">在保</span>;
  if (s === '长势不良') return <span className="pill warn" title="长势差/需优先关注抢救，仍参与提醒与待办">长势不良</span>;
  if (STOPPED_SET.has(s)) return <span className="pill danger" title="已停保（保留完整历史留痕，不删除；可导出补引清单向原保存单位重新索要，日后录活化/转管自动恢复在保）">{s}</span>;
  return <span className="pill warn">{s}</span>;
}

// 最新一次巡检状态 pill：open = 未解决异常（红）；resolved = 已处理（绿/灰）；normal = 正常（绿）；空 = 未巡检。
function InspPill({ iso }: { iso: any }) {
  if (!iso.last_insp_status) {
    if (iso.open_insp_count > 0) {
      return <span className="pill warn" title="活化/转板存在未解决巡检异常（见「待办」tab）">过程异常({iso.open_insp_count})</span>;
    }
    return <span className="muted" style={{ fontSize: 'var(--fs-xs)' }}>未巡检</span>;
  }
  const isOpen = iso.last_insp_status === 'open';
  const isResolved = iso.last_insp_status === 'resolved';
  const tip = `最新冻存管巡检（${iso.last_insp_date || '日期未填'}）：${isOpen ? (iso.last_insp_issue || '异常未解决') : isResolved ? `已解决（${iso.last_insp_issue || '异常'}）` : '正常'}`;
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
      <span className={`pill ${isOpen ? 'danger' : 'ok'}`} title={tip}>{isOpen ? '异常' : isResolved ? '已处理' : '正常'}</span>
      {!isOpen && iso.open_insp_count > 0 && (
        <span className="pill warn" title="活化/转板存在未解决巡检异常（见「待办」tab）">过程异常({iso.open_insp_count})</span>
      )}
    </span>
  );
}

export default function Isolates() {
  const [rows,setRows]=useState<any[]>([]); const [total,setTotal]=useState(0);
  const [page,setPage]=useState(1); const size=25; const [q,setQ]=useState(''); const [country,setCountry]=useState(''); const [statusFilter,setStatusFilter]=useState(''); const [attentionOnly,setAttentionOnly]=useState(false);
  const [dict,setDict]=useState<any>({});
  const [addOpen,setAddOpen]=useState(false); const [add,setAdd]=useState<any>({...emptyIso});
  const [sel,setSel]=useState<any>(null); const [detail,setDetail]=useState<any>(null);
  const [scOpen,setScOpen]=useState(false); const [sc,setSc]=useState<any>(JSON.parse(JSON.stringify(emptySc)));
  const [scan,setScan]=useState(false);
  const [locs,setLocs]=useState<any[]>([]);
  const [view,setView]=useState<'list'|'card'>('list');
  const [cardRows,setCardRows]=useState<any[]>([]);
  const [smpQuery,setSmpQuery]=useState(''); const [smpMatches,setSmpMatches]=useState<any[]>([]);
  const [smpBusy,setSmpBusy]=useState(false); const [srcLabel,setSrcLabel]=useState('');
  const [editMode,setEditMode]=useState(false); const [editForm,setEditForm]=useState<any>({}); const [editSaving,setEditSaving]=useState(false);
  const [selected,setSelected]=useState<Set<string>>(new Set());
  const [batchOpen,setBatchOpen]=useState(false); const [batchField,setBatchField]=useState('country'); const [batchValue,setBatchValue]=useState(''); const [batchSaving,setBatchSaving]=useState(false);
  const [impOpen,setImpOpen]=useState(false); const [impFileName,setImpFileName]=useState(''); const [impHeaders,setImpHeaders]=useState<string[]>([]); const [impRows,setImpRows]=useState<any[]>([]); const [impBusy,setImpBusy]=useState(false); const [impRes,setImpRes]=useState<any>(null);

  async function load(){ const r=await api('/api/isolates'+qs({q,country,status:statusFilter,attention:attentionOnly?'1':'',limit:size,offset:(page-1)*size})); setRows(r.rows); setTotal(r.total); }
  async function loadCards(){ const r=await api('/api/isolates'+qs({q,country,status:statusFilter,attention:attentionOnly?'1':'',limit:200,offset:0})); setCardRows(r.rows); }
  useEffect(()=>{load();},[page,q,country,statusFilter,attentionOnly]);
  useEffect(()=>{ if(view==='card') loadCards(); },[view,q,country,statusFilter,attentionOnly]);
  useEffect(()=>{ (async()=>{ const [c,h,m,sr]=await Promise.all([api('/api/dict?group=country'),api('/api/dict?group=host'),api('/api/dict?group=medium'),api('/api/dict?group=subculture_result')]); setDict({country:c.items,host:h.items,medium:m.items,sr:sr.items}); })(); },[]);
  async function openIso(iso:any){ const d=await api(`/api/isolates/${iso.id}`); setDetail(d); setSel(iso); setEditMode(false); setSmpQuery(''); setSmpMatches([]); setSrcLabel(''); if(d.isolate.source_sample_id){ try{ const s=await api(`/api/fta/samples/${d.isolate.source_sample_id}`); setSrcLabel(s.sample_no||''); }catch{ setSrcLabel(''); } } }
  // ── 菌株可编辑（分离年份/国别/地区/寄主/状态/备注）──
  function startEdit(){ const i=detail.isolate; setEditForm({ isolation_year:i.isolation_year||'', country:i.country||'', region:i.region||'', host:i.host||'', source_org:i.source_org||'', status:i.status||'在保', note:i.note||'' }); setEditMode(true); }
  function cancelEdit(){ setEditMode(false); }
  const ei=(k:string)=>(e:any)=>setEditForm((s:any)=>({...s,[k]:e.target.value}));
  async function saveEdit(){
    setEditSaving(true);
    try{
      await api(`/api/isolates/${detail.isolate.id}`,{method:'PATCH',body:JSON.stringify(editForm)});
      const d=await api(`/api/isolates/${detail.isolate.id}`); setDetail(d); setEditMode(false);
      await load(); if(view==='card') loadCards(); toast('已保存','ok');
    }catch(e:any){ toast(e.message||'保存失败','danger'); }
    finally{ setEditSaving(false); }
  }
  // ── 批量选择 + 批量编辑 ──
  const pageIds = rows.map((r:any)=>r.id);
  const allSel = pageIds.length>0 && pageIds.every((id:string)=>selected.has(id));
  function toggleSel(id:string){ setSelected(s=>{ const n=new Set(s); n.has(id)?n.delete(id):n.add(id); return n; }); }
  function toggleAll(){ setSelected(s=>{ const n=new Set(s); if(pageIds.every((id:string)=>n.has(id))) pageIds.forEach((id:string)=>n.delete(id)); else pageIds.forEach((id:string)=>n.add(id)); return n; }); }
  function openBatch(){ setBatchField('country'); setBatchValue(''); setBatchOpen(true); }
  async function saveBatch(){
    setBatchSaving(true);
    try{
      const r=await api('/api/isolates/batch',{method:'POST',body:JSON.stringify({ ids:[...selected], patch:{ [batchField]:batchValue } })});
      toast(`已更新 ${r.updated} 条`,'ok'); setBatchOpen(false); setSelected(new Set());
      await load(); if(view==='card') loadCards();
    }catch(e:any){ toast(e.message||'批量更新失败','danger'); }
    finally{ setBatchSaving(false); }
  }
  async function pickSource(id:string,label:string){ await api(`/api/isolates/${detail.isolate.id}`,{method:'PATCH',body:JSON.stringify({source_sample_id:id||null})}); const d=await api(`/api/isolates/${detail.isolate.id}`); setDetail(d); setSrcLabel(label); setSmpQuery(''); setSmpMatches([]); }
  useEffect(()=>{
    if(!sel) return;
    const q=smpQuery.trim();
    if(!q){ setSmpMatches([]); setSmpBusy(false); return; }
    setSmpBusy(true);
    const t=setTimeout(async()=>{
      try{ const r=await api('/api/fta/samples'+qs({q,limit:50})); setSmpMatches(r.rows); }catch{ setSmpMatches([]); }
      finally{ setSmpBusy(false); }
    },250);
    return ()=>clearTimeout(t);
  },[smpQuery,sel]);
  async function flatLocs(){ // 菌管挂载选择器：经 storage/overview 拉全量 设备→层/侧→冻存盒（只取菌域）
    const r = await api<{ tree: any[] }>('/api/storage/overview?domain=isolate');
    const out: any[] = [];
    for (const d of r.tree || []) {
      const dName = d.device?.name || '设备';
      out.push({ id: d.device.id, label: dName });
      for (const b of d.boxes || []) {
        const free = Math.max(0, (b.totalSlots || 0) - (b.occupied || 0));
        out.push({ id: b.id, label: `${dName}${b.level ? ' / ' + b.level : ''} / ${b.name}${b.totalSlots ? `（余 ${free} 孔）` : ''}` });
      }
    }
    setLocs(out);
  }
  async function openSubculture(){ await flatLocs(); setSc(JSON.parse(JSON.stringify(emptySc))); if(detail?.isolate?.last_activation_date) setSc((s:any)=>({...s, activation_date:localToday()})); setScOpen(true); }
  async function create(){ await api('/api/isolates',{method:'POST',body:JSON.stringify(add)}); setAddOpen(false); setAdd({...emptyIso}); setPage(1); load(); if(view==='card') loadCards(); }
  async function saveSc(){ await api(`/api/isolates/${detail.isolate.id}/subcultures`,{method:'POST',body:JSON.stringify({ ...sc, new_tube:{ ...sc.new_tube, medium:sc.medium, filled_date:sc.return_date } })}); setScOpen(false); const d=await api(`/api/isolates/${detail.isolate.id}`); setDetail(d); load(); if(view==='card') loadCards(); }
  async function printIso(){
    if(!detail) return;
    try {
      const t = await api<{ templates: any[] }>('/api/labels/templates');
      const list = t.templates || [];
      const tpl = list.find((x: any) => x.type === 'culture') || list[0];
      if (!tpl) { toast('未找到可用标签模板，请先到「标签打印」配置', 'warn'); return; }
      const r = await api('/api/print', { method: 'POST', body: JSON.stringify({ templateId: tpl.id, kind: 'culture', ids: [detail.isolate.id], copies: 1 }) });
      toast(r.delivered ? '已发送至打印代理' : '已加入打印队列（等待打印代理在线领取）', r.delivered ? 'ok' : 'warn');
    } catch (e: any) { toast(e?.message || '提交打印失败', 'danger'); }
  }
  const ai=(k:string)=>(e:any)=>setAdd((s:any)=>({...s,[k]:e.target.value}));
  const cs=(k:string)=>(e:any)=>setSc((s:any)=>({...s,[k]:e.target.value}));
  function applyScan(code:string){ setQ(code); setPage(1); setScan(false); }
  async function exportXlsx(){
    try { await downloadFile('/api/export/isolates'+qs({q,country,status:statusFilter})); toast('已按当前筛选导出菌株 Excel','ok'); }
    catch(e:any){ toast(e.message||'导出失败','danger'); }
  }
  async function exportResourcing(){
    try { await downloadFile('/api/export/resourcing'); toast('已导出补引与状态预警清单（按来源院所排序）','ok'); }
    catch(e:any){ toast(e.message||'导出失败','danger'); }
  }
  // ── 批量导入（Excel，按菌株号新增/更新）──
  function openImport(){ setImpFileName(''); setImpHeaders([]); setImpRows([]); setImpRes(null); setImpOpen(true); }
  async function onImpFile(e:any){
    const file=e.target.files?.[0]; if(!file) return;
    setImpRes(null); setImpFileName(file.name);
    const buf=await file.arrayBuffer();
    const XLSX=await import('xlsx');
    const wb=XLSX.read(buf,{type:'array'});
    const ws=wb.Sheets[wb.SheetNames[0]];
    const data=XLSX.utils.sheet_to_json(ws,{defval:''}) as any[];
    setImpRows(data); setImpHeaders(data.length?Object.keys(data[0]):[]);
  }
  async function runImport(){
    setImpBusy(true);
    try{
      const r=await api('/api/excel/import',{method:'POST',body:JSON.stringify({target:'isolate',rows:impRows,mapping:{}})});
      setImpRes(r); await load(); if(view==='card') loadCards();
      toast(`导入完成：新增/更新 ${r.updated}，跳过 ${r.skipped}，错误 ${r.errors?.length||0}`,'ok');
    }catch(e:any){ setImpRes({error:e.message}); }
    finally{ setImpBusy(false); }
  }
  async function downloadTemplate(){
    try{ await downloadFile('/api/excel/template/isolate'); toast('已下载导入模板','ok'); }
    catch(e:any){ toast(e.message||'下载失败','danger'); }
  }
  useUsbScan(applyScan, !scan);

  return (
    <div>
      <div style={{display:'flex',gap:8,alignItems:'center',flexWrap:'wrap',marginBottom:'var(--sp-4)'}}>
        <div style={{display:'inline-flex',border:'1px solid var(--border)',borderRadius:'var(--radius-pill)',overflow:'hidden',background:'var(--surface)'}}>
          {VIEWS.map(([v,label])=>{
            const on=view===v;
            return <button key={v} onClick={()=>setView(v)} title={v==='card'?'卡片画廊（最多显示 200 条）':'列表表格'}
              style={{font:'inherit',fontSize:'var(--fs-sm)',cursor:'pointer',padding:'5px 14px',border:'none',background:on?'var(--accent)':'transparent',color:on?'var(--accent-contrast)':'var(--text-dim)'}}>{label}</button>;
          })}
        </div>
        <input className="input" style={{width:200}} placeholder="搜索 菌株号/地区/来源院所" value={q} onChange={e=>{setPage(1);setQ(e.target.value);}}/>
        <select className="select" style={{width:120}} value={country} onChange={e=>{setPage(1);setCountry(e.target.value);}}><option value="">地区 全部</option>{(dict.country||[]).map((o:any)=><option key={o.id} value={o.code}>{o.title_zh}</option>)}</select>
        <select className="select" style={{width:120}} value={statusFilter} onChange={e=>{setPage(1);setStatusFilter(e.target.value);}}><option value="">状态 全部</option>{ISO_STATUSES.map(s=><option key={s} value={s}>{s}</option>)}</select>
        <button className={`btn btn-sm ${attentionOnly?'btn-primary':'btn-ghost'}`} title="筛选状态不良、存在未解决异常、传代未成功或失活/丢失待补引的菌株"
          onClick={()=>{setPage(1);setAttentionOnly(v=>!v);}}>{attentionOnly?'✓ 仅看预警/待补引':'仅看预警/待补引'}</button>
        <button className="btn btn-ghost" title="摄像头 / 扫码枪 / 手动输入" onClick={()=>setScan(true)}><ScanLine size={16}/>扫码</button>
        <button className="btn btn-ghost btn-sm" title="按当前筛选导出全部匹配菌株（Excel）" onClick={exportXlsx}><Download size={16}/>导出</button>
        <button className="btn btn-ghost btn-sm" title="导出失活/丢失待补引与状态不良预警清单（按来源院所排序，方便联系原保存单位）" onClick={exportResourcing}><Download size={16}/>补引清单</button>
        <button className="btn btn-ghost btn-sm" title="从 Excel 批量导入菌株（按菌株号新增/更新）" onClick={openImport}><Upload size={16}/>导入</button>
        {selected.size>0 && <button className="btn btn-primary btn-sm" title="批量修改所选菌株字段" onClick={openBatch}>批量编辑({selected.size})</button>}
        {view==='card' && <span className="muted" style={{fontSize:'var(--fs-sm)'}}>共 {total} 条{cardRows.length<total?` · 显示前 ${cardRows.length} 条`:''}</span>}
        <button className="btn btn-primary" style={{marginLeft:'auto'}} onClick={()=>setAddOpen(true)}>+ 新菌株</button>
      </div>
      {view==='list' && <>
      <div className="card" style={{overflow:'auto'}}>
        <table className="table"><thead><tr><th style={{width:36}}><input type="checkbox" checked={allSel} onChange={toggleAll} title="全选本页"/></th><th>菌株号</th><th>状态</th><th className="num">分离年</th><th>地区</th><th>省/州</th><th>寄主</th><th>来源院所</th><th className="num">最近活化</th><th>巡检</th><th>到期</th></tr></thead>
        <tbody>{rows.map(iso=>{
          const isStopped = STOPPED_SET.has(iso.status||'');
          const isPoor = iso.status==='长势不良' || iso.last_insp_status==='open' || iso.open_insp_count>0;
          const rowTint = isStopped ? { background:'color-mix(in srgb, var(--danger) 5%, transparent)' }
            : isPoor ? { background:'color-mix(in srgb, var(--warn) 6%, transparent)' } : {};
          return (
          <tr key={iso.id} style={{cursor:'pointer',...rowTint}} onClick={()=>openIso(iso)}>
            <td onClick={e=>e.stopPropagation()}><input type="checkbox" checked={selected.has(iso.id)} onChange={()=>toggleSel(iso.id)}/></td>
            <td className="mono" style={{fontWeight:600}}>{iso.isolate_no}</td>
            <td><StatusBadge status={iso.status}/></td>
            <td className="num">{iso.isolation_year||'—'}</td><td className="mono">{iso.country||'—'}</td>
            <td>{iso.region||'—'}</td><td>{iso.host||'—'}</td><td>{iso.source_org||'—'}</td><td className="num">{iso.last_activation_date||'—'}</td>
            <td><InspPill iso={iso}/></td>
            <td><span className="muted" style={{fontSize:'var(--fs-xs)'}}>打开详情查看到期</span></td>
          </tr> ); })}
        {rows.length===0 && <tr><td colSpan={11}><EmptyState icon={<Microscope size={20}/>} title="还没有菌株" hint="点“+ 新菌株”录入，或从 Excel 批量导入"/></td></tr>}</tbody></table>
      </div>
      <Pagination page={page} size={size} total={total} onPage={setPage}/>
      </>}
      {view==='card' && (
        <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fill,minmax(220px,1fr))',gap:'var(--sp-4)'}}>
          {cardRows.map(iso=>(
            (()=>{
              const isDanger = iso.last_insp_status==='open' || STOPPED_SET.has(iso.status||'');
              const isWarn = !isDanger && (iso.status==='长势不良' || iso.open_insp_count>0);
              return (
              <div key={iso.id} className="card card-pad card-hover" style={{cursor:'pointer',display:'flex',flexDirection:'column',gap:'var(--sp-3)',
                ...(isDanger ? { background:'color-mix(in srgb, var(--danger) 8%, transparent)', borderLeft:'3px solid var(--danger)' }
                  : isWarn ? { background:'color-mix(in srgb, var(--warn) 8%, transparent)', borderLeft:'3px solid var(--warn)' } : {})}} onClick={()=>openIso(iso)}
                title={isDanger?'已停保（待补引）或存在冻存管异常':isWarn?'长势不良或存在过程异常，需重点关注':'最新巡检结果见「巡检」一行'}>
                <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:6}}>
                  <span className="mono" style={{fontWeight:700}}>{iso.isolate_no}</span>
                  <StatusBadge status={iso.status}/>
                </div>
                <div style={{display:'grid',gap:3,fontSize:'var(--fs-sm)'}}>
                  <div><span className="muted">巡检</span> <InspPill iso={iso}/></div>
                  <div><span className="muted">地区</span> <span className="mono">{iso.country||'—'}</span></div>
                  <div><span className="muted">分离年</span> <span className="num">{iso.isolation_year||'—'}</span></div>
                  <div><span className="muted">最近活化</span> <span className="num">{iso.last_activation_date||'—'}</span></div>
                  <div><span className="muted">省/州</span> {iso.region||'—'} · <span className="muted">寄主</span> {iso.host||'—'}</div>
                  <div><span className="muted">来源院所</span> {iso.source_org||'—'}</div>
                </div>
              </div>
            ); })()
          ))}
          {cardRows.length===0 && <div className="card card-pad"><EmptyState icon={<Microscope size={20}/>} title="没有匹配的菌株" hint="调整筛选，或点“+ 新菌株”录入"/></div>}
        </div>
      )}

      <Modal open={addOpen} onClose={()=>setAddOpen(false)} title="新菌株"
        footer={<><button className="btn btn-ghost" onClick={()=>setAddOpen(false)}>取消</button><button className="btn btn-primary" onClick={create}>保存</button></>}>
        <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:'var(--sp-4)'}}>
          <div className="field"><span className="label">菌株号 *</span><input className="input mono" value={add.isolate_no} onChange={ai('isolate_no')}/></div>
          <div className="field"><span className="label">分离年份</span><input className="input" value={add.isolation_year} onChange={ai('isolation_year')}/></div>
          <div className="field"><span className="label">地区</span><select className="select" value={add.country} onChange={ai('country')}><option value="">选择…</option>{(dict.country||[]).map((o:any)=><option key={o.id} value={o.code}>{o.title_zh} {o.code}</option>)}</select></div>
          <div className="field"><span className="label">省/州</span><input className="input" value={add.region} onChange={ai('region')}/></div>
          <div className="field"><span className="label">寄主</span><select className="select" value={add.host} onChange={ai('host')}><option value="">选择…</option>{(dict.host||[]).map((o:any)=><option key={o.id} value={o.code}>{o.title_zh}</option>)}</select></div>
          <div className="field"><span className="label" title="这个菌株是从哪家单位要来的，如：中国农业科学院。留空也可以。">来源院所</span><input className="input" value={add.source_org} onChange={ai('source_org')} placeholder="如 中国农业科学院"/></div>
          <div className="field"><span className="label" title="样品管理里登记的 FTA 样品编号。这个菌株从哪个样品分离出来就填哪个；不知道就留空。">来源样品号(可选)</span><input className="input mono" value={add.source_sample_id} onChange={ai('source_sample_id')}/></div>
          <div style={{gridColumn:'1/-1'}} className="field"><span className="label">备注</span><input className="input" value={add.note} onChange={ai('note')}/></div>
        </div>
      </Modal>

      <Drawer open={!!sel} onClose={()=>setSel(null)} title={`菌株 ${sel?.isolate_no||''}`}
        footer={<><button className="btn btn-ghost" onClick={()=>setSel(null)}>关闭</button><button className="btn btn-ghost" onClick={printIso}>打印标签</button><button className="btn btn-primary" onClick={openSubculture}>登记传代</button></>}>
        {detail && (<>
          {editMode ? (
            <div className="card card-pad" style={{marginBottom:'var(--sp-4)'}}>
              <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:'var(--sp-4)'}}>
                <div className="field"><span className="label">保藏状态</span><select className="select" value={editForm.status||'在保'} onChange={ei('status')}>{editForm.status && !(ISO_STATUSES as readonly string[]).includes(editForm.status) && <option value={editForm.status}>{editForm.status}</option>}{ISO_STATUSES.map(s=><option key={s} value={s}>{s}</option>)}</select></div>
                <div className="field"><span className="label">分离年份</span><input className="input" value={editForm.isolation_year} onChange={ei('isolation_year')}/></div>
                <div className="field"><span className="label">地区</span><select className="select" value={editForm.country} onChange={ei('country')}><option value="">选择…</option>{(dict.country||[]).map((o:any)=><option key={o.id} value={o.code}>{o.title_zh} {o.code}</option>)}</select></div>
                <div className="field"><span className="label">省/州</span><input className="input" value={editForm.region} onChange={ei('region')}/></div>
                <div className="field"><span className="label">寄主</span><select className="select" value={editForm.host} onChange={ei('host')}><option value="">选择…</option>{(dict.host||[]).map((o:any)=><option key={o.id} value={o.code}>{o.title_zh}</option>)}</select></div>
                <div className="field"><span className="label" title="这个菌株是从哪家单位要来的，如：中国农业科学院。">来源院所</span><input className="input" value={editForm.source_org} onChange={ei('source_org')}/></div>
                <div style={{gridColumn:'1/-1'}} className="field"><span className="label">备注</span><input className="input" value={editForm.note} onChange={ei('note')}/></div>
              </div>
              <div style={{display:'flex',gap:8,justifyContent:'flex-end',marginTop:'var(--sp-3)'}}>
                <button className="btn btn-ghost" onClick={cancelEdit} disabled={editSaving}>取消</button>
                <button className="btn btn-primary" onClick={saveEdit} disabled={editSaving}>{editSaving?'保存中…':'保存'}</button>
              </div>
            </div>
          ) : (
          <div className="card card-pad" style={{marginBottom:'var(--sp-4)'}}>
            <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',marginBottom:'var(--sp-4)'}}>
              <span className="eyebrow">综述</span>
              <button className="btn btn-ghost btn-sm" onClick={startEdit}>编辑</button>
            </div>
            <div style={{display:'grid',gridTemplateColumns:'repeat(auto-fit, minmax(150px, 1fr))',gap:'var(--sp-4) var(--sp-5)'}}>
              <div><div className="label">保藏状态</div><div style={{marginTop:6}}><StatusBadge status={detail.isolate.status}/></div></div>
              <div><div className="label">当前到期</div><div style={{marginTop:6}}><DuePill due={detail.due}/></div></div>
              <div><div className="label" title="未解决异常=红，已处理/正常=绿">最近巡检</div>
                <div style={{marginTop:6}}>{detail.lastInspection ? (
                  <span className={`pill ${detail.lastInspection.status==='open'?'danger':'ok'}`}
                    title={`${detail.lastInspection.inspect_date||'日期未填'} · ${detail.lastInspection.status==='normal'?'正常':(detail.lastInspection.issue_zh||detail.lastInspection.issue||'异常')}`}>
                    {detail.lastInspection.status==='open'?'异常':detail.lastInspection.status==='resolved'?'已处理':'正常'}
                  </span>
                ) : <span className="muted">未巡检</span>}
                {detail.lastInspection && detail.lastInspection.status!=='normal' && (
                  <div className="muted" style={{fontSize:'var(--fs-xs)',marginTop:4}}>{detail.lastInspection.issue_zh||detail.lastInspection.issue||'异常'} · {detail.lastInspection.inspect_date||'日期未填'}</div>
                )}</div></div>
              <div><div className="label">最近活化</div><div className="num" style={{marginTop:6,fontSize:'var(--fs-md)'}}>{detail.isolate.last_activation_date||'—'}</div></div>
              <div><div className="label">分离年份 / 国别</div><div className="num" style={{marginTop:6,fontSize:'var(--fs-md)'}}>{detail.isolate.isolation_year||'—'} · {detail.isolate.country||'—'}</div></div>
              <div><div className="label">省/州 · 寄主</div><div style={{marginTop:6,fontSize:'var(--fs-md)'}}>{detail.isolate.region||'—'} · {detail.isolate.host||'—'}</div></div>
              <div><div className="label" title="这个菌株是从哪家单位要来的">来源院所</div><div style={{marginTop:6,fontSize:'var(--fs-md)'}}>{detail.isolate.source_org||'—'}</div></div>
            </div>
            {detail.isolate.note && (
              <div style={{marginTop:'var(--sp-4)',paddingTop:'var(--sp-3)',borderTop:'1px solid var(--border)',fontSize:'var(--fs-sm)'}}>{detail.isolate.note}</div>
            )}
          </div>
          )}
          <SectionCard eyebrow="存储" title={`冻存管（${detail.tubes.length}）`} bleed>
            {detail.tubes.length === 0 ? (
              <div style={{ padding: 'var(--sp-5)' }}><EmptyState title="尚无冻存管" hint="登记传代并转回冻存管后会出现在这里" /></div>
            ) : (
              <div style={{ overflow: 'auto' }}>
                <table className="table"><thead><tr><th>介质</th><th>装管日期</th><th>状态</th><th style={{ minWidth: 160 }}>位置</th></tr></thead>
                <tbody>{detail.tubes.map((t:any)=><tr key={t.id}><td>{t.medium||'—'}</td><td className="num">{t.filled_date||'—'}</td><td><span className={`pill ${t.status==='在存'?'ok':''}`}>{t.status}</span></td><td className="muted" style={{ fontSize:'var(--fs-sm)' }}>{t.storage_path||'—'}</td></tr>)}</tbody></table>
              </div>
            )}
          </SectionCard>
          <div style={{marginTop:'var(--sp-4)'}}>
          <SectionCard eyebrow="巡检" title={<>巡检记录（{detail.inspections?.length||0}）{(detail.inspections||[]).some((x:any)=>x.status==='open') && <span className="pill danger">未解决</span>}</>} bleed>
            {(detail.inspections||[]).length === 0 ? (
              <div style={{ padding: 'var(--sp-5)' }}><EmptyState title="本菌株暂无巡检记录" hint="操作员巡检后，异常与自动补记的「正常」都会显示在这里" /></div>
            ) : (
              (detail.inspections||[]).map((x:any)=>
                  (()=>{ // v1.20.10 口径：除 normal（自动补记的正常）外，open/resolved 的异常记录一律红色醒目
                    const abnormal = x.status!=='normal';
                    return (
                  <div key={x.id} style={{display:'flex',alignItems:'center',gap:'var(--sp-3)',padding:'10px var(--sp-5)',borderBottom:'1px solid var(--border)',fontSize:'var(--fs-sm)',flexWrap:'wrap',
                    ...(abnormal?{borderLeft:'3px solid var(--danger)',background:'color-mix(in srgb, var(--danger) 6%, transparent)'}:{})}}>
                    <span className="num" style={{minWidth:88}}>{x.inspect_date||'—'}</span>
                    <span className={`pill ${abnormal?'danger':'ok'}`}>{x.status==='normal'?'正常':(x.issue_zh||x.issue||'—')}</span>
                    <span className="muted">{CAT_LABEL[x.category]||x.category}</span>
                    {x.note && <span className="muted" style={{flex:'1 1 120px',overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}}>{x.note}</span>}
                    <span className="muted" style={{marginLeft:'auto'}}>{x.operator||'—'}</span>
                    <span className="muted num" style={{fontSize:'var(--fs-xs)'}}>{fmtDateTime(x.created_at)}</span>
                  </div>
                  ); })()
              ))}
          </SectionCard>
          </div>
          <div style={{marginTop:'var(--sp-4)'}}>
          <SectionCard eyebrow="活动" title={`传代历史（${detail.events.length}）`} bleed>
            {detail.events.length === 0 ? (
              <div style={{ padding: 'var(--sp-5)' }}><EmptyState title="尚无传代记录" hint="登记活化 / 转板 / 转管后按时间倒序展示" /></div>
            ) : (
              detail.events.map((e:any)=>
                  <div key={e.id} style={{display:'flex',alignItems:'center',gap:'var(--sp-3)',padding:'10px var(--sp-5)',borderBottom:'1px solid var(--border)',fontSize:'var(--fs-sm)',flexWrap:'wrap'}}>
                    <span className="num" style={{minWidth:88}}>{e.activation_date||'—'}</span>
                    {/* v1.20.14 需求 1b：醒目类型标签（活化/转板/转冻存管）+ 培养基/介质随行；discard 给红标 */}
                    <span className={`pill ${e.kind==='discard'?'danger':e.kind==='tube'?'warn':e.kind==='activate'?'ok':''}`} style={{fontWeight:700}}>{SC_KIND_LABEL[e.kind]||'传代'}</span>
                    {e.medium && <span className="muted" style={{fontSize:'var(--fs-xs)'}}>{e.kind==='tube' ? '介质' : '培养基'}：{mediumZh(e.medium)}</span>}
                    {e.note && <span className="muted" style={{fontSize:'var(--fs-xs)',maxWidth:220,overflow:'hidden',textOverflow:'ellipsis',whiteSpace:'nowrap'}} title={e.note}>{e.note}</span>}
                    <span className="muted" style={{marginLeft:'auto'}}>{e.operator||'—'}</span>
                    <StatusPill status={e.result}/>
                  </div>)
            )}
          </SectionCard>
          </div>
          <div style={{marginTop:'var(--sp-4)'}}>
            <div className="eyebrow" style={{marginBottom:'var(--sp-2)'}}>来源样品</div>
            <div className="muted" style={{fontSize:'var(--fs-xs)',marginBottom:'var(--sp-2)'}}>说明这个菌株是从哪张 FTA 卡上的哪个样品分离出来的，下面搜索的是「样品管理」里登记的样品编号（也支持按品种、采样人搜索）；不知道或不填不影响使用。</div>
            <div className="field">
            {detail.isolate.source_sample_id && (
              <div style={{display:'flex',alignItems:'center',gap:8,marginBottom:6}}>
                <span className="pill mono">{srcLabel||`${String(detail.isolate.source_sample_id).slice(0,8)}…`}</span>
                <button type="button" className="btn btn-ghost btn-sm" onClick={()=>pickSource('','')}>清除</button>
              </div>
            )}
            <input className="input" placeholder="搜索样品编号 / 品种 / 采样人…" value={smpQuery} onChange={e=>setSmpQuery(e.target.value)}/>
            {smpMatches.length>0 && (
              <div className="card" style={{marginTop:4,maxHeight:180,overflow:'auto'}}>
                {smpMatches.map((m:any)=>(
                  <div key={m.id} style={{padding:'6px 10px',cursor:'pointer',fontSize:'var(--fs-sm)'}} onClick={()=>pickSource(m.id,m.sample_no)}>
                    <span className="mono">{m.sample_no}</span>{m.host && <span className="muted"> · {m.host}</span>}
                  </div>
                ))}
              </div>
            )}
            {!smpBusy && smpQuery.trim() && smpMatches.length===0 && <span className="muted" style={{fontSize:'var(--fs-xs)',marginTop:4}}>无匹配样品</span>}
            </div>
          </div>
        </>)}
      </Drawer>

      <Modal open={scOpen} onClose={()=>setScOpen(false)} title="登记传代（活化→转回新管）"
        footer={<><button className="btn btn-ghost" onClick={()=>setScOpen(false)}>取消</button><button className="btn btn-primary" onClick={saveSc}>提交</button></>}>
        <div style={{display:'grid',gridTemplateColumns:'1fr 1fr',gap:'var(--sp-4)'}}>
          <div className="field"><span className="label">操作人</span><div className="input" style={{display:'flex',alignItems:'center',background:'var(--surface-2)',color:'var(--text-dim)'}}>当前登录用户（自动记录）</div></div>
          <div className="field"><span className="label">活化日期</span><input className="input" type="date" value={sc.activation_date} onChange={cs('activation_date')}/></div>
          <div className="field"><span className="label">转回冻存管日期</span><input className="input" type="date" value={sc.return_date} onChange={cs('return_date')}/></div>
          <div className="field"><span className="label">活化结果</span><select className="select" value={sc.result} onChange={cs('result')}>{(dict.sr||[]).map((o:any)=><option key={o.id} value={o.code}>{o.title_zh}</option>)}</select></div>
          <div className="field"><span className="label">介质</span><select className="select" value={sc.medium} onChange={cs('medium')}>{(dict.medium||[]).map((o:any)=><option key={o.id} value={o.code}>{o.title_zh}</option>)}</select></div>
          <div className="field"><span className="label">新管位置</span><select className="select" value={sc.new_tube.storage_node_id} onChange={e=>setSc((s:any)=>({...s,new_tube:{...s.new_tube,storage_node_id:e.target.value}}))}><option value="">选择位置…</option>{locs.map(l=><option key={l.id} value={l.id}>{l.label}</option>)}</select></div>
          <div style={{gridColumn:'1/-1'}} className="field"><span className="label">备注</span><input className="input" value={sc.note} onChange={cs('note')}/></div>
        </div>
      </Modal>

      <Modal open={batchOpen} onClose={()=>setBatchOpen(false)} title={`批量编辑（${selected.size} 条）`}
        footer={<><button className="btn btn-ghost" onClick={()=>setBatchOpen(false)} disabled={batchSaving}>取消</button><button className="btn btn-primary" onClick={saveBatch} disabled={batchSaving}>{batchSaving?'保存中…':'保存'}</button></>}>
        <div style={{display:'grid',gap:'var(--sp-4)'}}>
          <div className="field"><span className="label">字段</span>
            <select className="select" value={batchField} onChange={e=>{setBatchField(e.target.value); setBatchValue('');}}>
              <option value="country">地区</option>
              <option value="host">寄主</option>
              <option value="region">省/州</option>
              <option value="isolation_year">分离年份</option>
              <option value="source_org">来源院所</option>
              <option value="status">保藏状态</option>
              <option value="note">备注</option>
            </select>
          </div>
          <div className="field"><span className="label">值</span>
            {batchField==='country' ? (
              <select className="select" value={batchValue} onChange={e=>setBatchValue(e.target.value)}><option value="">选择…</option>{(dict.country||[]).map((o:any)=><option key={o.id} value={o.code}>{o.title_zh} {o.code}</option>)}</select>
            ) : batchField==='host' ? (
              <select className="select" value={batchValue} onChange={e=>setBatchValue(e.target.value)}><option value="">选择…</option>{(dict.host||[]).map((o:any)=><option key={o.id} value={o.code}>{o.title_zh}</option>)}</select>
            ) : batchField==='status' ? (
              <select className="select" value={batchValue} onChange={e=>setBatchValue(e.target.value)}><option value="">选择…</option>{ISO_STATUSES.map(st=><option key={st} value={st}>{st}</option>)}</select>
            ) : (
              <input className="input" value={batchValue} onChange={e=>setBatchValue(e.target.value)} placeholder={batchField==='isolation_year'?'如 2023':batchField==='source_org'?'如 中国农业科学院':batchField==='note'?'备注内容':'省/州名称'}/>
            )}
          </div>
          <div className="muted" style={{fontSize:'var(--fs-xs)'}}>
            将把所选 {selected.size} 条菌株的「{BATCH_LABEL[batchField]}」统一改为上面的值；留空 = 清空该字段。
            {batchField==='note' && ' 注意：备注会被替换成同一个内容，各菌株原有的备注将被覆盖。'}
          </div>
        </div>
      </Modal>

      <Modal open={impOpen} onClose={()=>setImpOpen(false)} title="批量导入菌株（Excel）"
        footer={<><button className="btn btn-ghost" onClick={()=>setImpOpen(false)} disabled={impBusy}>关闭</button><button className="btn btn-primary" disabled={impBusy||!impRows.length} onClick={runImport}>{impBusy?'导入中…':'开始导入'}</button></>}>
        <p className="muted" style={{marginTop:0}}>按「菌株号」新增或更新：已存在则更新本次提供的字段，不存在则新增；仅覆盖本次非空列，未提供的字段保持不变。</p>
        <div className="field" style={{marginBottom:'var(--sp-4)'}}>
          <span className="label">① 选择 Excel 文件（.xlsx）</span>
          <input type="file" accept=".xlsx,.xls" onChange={onImpFile} style={{marginTop:8}}/>
          {impRows.length>0 && <div className="muted num" style={{marginTop:8}}>{impFileName} · {impRows.length} 行 · {impHeaders.length} 列</div>}
        </div>
        <div className="card card-pad" style={{marginBottom:'var(--sp-4)',display:'flex',gap:12,alignItems:'center',flexWrap:'wrap'}}>
          <span className="muted" style={{fontSize:'var(--fs-sm)'}}>表头需为「菌株号 / 分离年份 / 地区 / 省/州 / 寄主 / 最近活化日期 / 备注」（菌株号必填；旧模板列头「国别 / 地区」也能导入）</span>
          <button type="button" className="btn btn-ghost btn-sm" onClick={downloadTemplate}><Download size={14}/>下载模板</button>
        </div>
        {impRows.length>0 && (
          <div style={{marginBottom:'var(--sp-4)'}}>
            <div className="label" style={{marginBottom:8}}>② 预览（前 5 行）</div>
            <div className="card" style={{overflow:'auto'}}>
              <table className="table"><thead><tr>{impHeaders.map(h=><th key={h}>{h}</th>)}</tr></thead>
              <tbody>{impRows.slice(0,5).map((r:any,i:number)=><tr key={i}>{impHeaders.map(h=><td key={h} className="mono">{String(r[h]??'')}</td>)}</tr>)}</tbody></table>
            </div>
          </div>
        )}
        {impRes && (
          <div className="card card-pad">
            <div className="label" style={{marginBottom:12}}>③ 导入结果</div>
            {impRes.error ? <div className="pill danger">{impRes.error}</div> : (
              <div style={{display:'flex',gap:24}} className="num">
                <span>新增/更新 <b>{impRes.updated}</b></span>
                <span>跳过 <b>{impRes.skipped}</b></span>
                <span>错误 <b>{impRes.errors?.length??0}</b></span>
              </div>
            )}
            {impRes.errors?.length>0 && (
              <details style={{marginTop:12}}><summary className="muted">查看错误行</summary>
                <pre className="mono" style={{fontSize:'var(--fs-xs)',whiteSpace:'pre-wrap',marginTop:8}}>{JSON.stringify(impRes.errors.slice(0,20),null,1)}</pre>
              </details>
            )}
          </div>
        )}
      </Modal>

      <ScanDialog open={scan} onClose={()=>setScan(false)} onCode={applyScan} title="扫码定位菌株"/>
    </div>
  );
}
