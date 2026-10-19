import { useState } from 'react';
import { PageHeader, Tabs } from '../../components/ui';
import Charts from './Charts';
import MapView from './MapView';

const TABS: [string, string][] = [['charts', '统计'], ['map', '地图']];
export default function AnalyticsHub() {
  const [tab, setTab] = useState('charts');
  return (
    <div className="fade-up">
      <PageHeader eyebrow="系统" title="分析与地图" subtitle="按国别、寄主、基因型与年份的分布统计，以及带 GPS 点位的世界地图视图。" />
      <Tabs tabs={TABS} value={tab} onChange={setTab} />
      <div key={tab} className="anim-fade">{tab === 'charts' ? <Charts /> : <MapView />}</div>
    </div>
  );
}
