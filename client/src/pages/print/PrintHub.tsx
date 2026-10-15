import { useState } from 'react';
import PrintCenter from './PrintCenter';
import Designer from './Designer';
export default function PrintHub() {
  const [tab, setTab] = useState('center');
  return (<div className="fade-up"><h1 className="page-title">标签打印</h1>
    <div style={{ display:'flex', gap:8, margin:'var(--sp-4) 0 var(--sp-5)' }}>
      <button className={`btn ${tab==='center'?'btn-primary':'btn-ghost'}`} onClick={()=>setTab('center')}>打印中心</button>
      <button className={`btn ${tab==='design'?'btn-primary':'btn-ghost'}`} onClick={()=>setTab('design')}>模板设计</button>
    </div>
    <div key={tab} className="anim-fade">{tab==='center' ? <PrintCenter/> : <Designer/>}</div>
  </div>);
}
