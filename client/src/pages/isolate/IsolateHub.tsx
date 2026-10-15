import { useState } from 'react';
import Isolates from './Isolates';
import Due from './Due';
import Locations from './Locations';
const TABS: [string,string][] = [['isolates','菌株台账'], ['due','到期/传代'], ['locations','冻存管与位置']];
export default function IsolateHub() {
  const [tab, setTab] = useState('isolates');
  return (
    <div className="fade-up">
      <h1 className="page-title">晚疫病菌库</h1>
      <div style={{ display:'flex', gap:8, margin:'var(--sp-4) 0 var(--sp-5)' }}>
        {TABS.map(([id,l]) => <button key={id} className={`btn ${tab===id?'btn-primary':'btn-ghost'}`} onClick={()=>setTab(id)}>{l}</button>)}
      </div>
      <div key={tab} className="anim-fade">
        {tab==='isolates' && <Isolates/>}
        {tab==='due' && <Due/>}
        {tab==='locations' && <Locations/>}
      </div>
    </div>
  );
}
