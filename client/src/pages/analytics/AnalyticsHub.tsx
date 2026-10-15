import { useState } from 'react';
import Charts from './Charts';
import MapView from './MapView';
export default function AnalyticsHub() {
  const [tab, setTab] = useState('charts');
  return (<div className="fade-up"><h1 className="page-title">分析与地图</h1>
    <div style={{ display: 'flex', gap: 8, margin: 'var(--sp-4) 0 var(--sp-5)' }}>
      <button className={`btn ${tab === 'charts' ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setTab('charts')}>统计</button>
      <button className={`btn ${tab === 'map' ? 'btn-primary' : 'btn-ghost'}`} onClick={() => setTab('map')}>地图</button>
    </div>
    <div key={tab} className="anim-fade">{tab === 'charts' ? <Charts /> : <MapView />}</div>
  </div>);
}
