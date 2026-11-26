import { useState } from 'react';
import { PageHeader, Tabs } from '../../components/ui';
import Isolates from './Isolates';
import Due from './Due';
import Locations from './Locations';

const TABS: [string, string][] = [['isolates', '菌株台账'], ['due', '到期/传代'], ['locations', '储存位置']];
// v1.20.13 需求 1：支持 #/isolate?tab=locations 深链——3D 存储视图的「返回病菌库」直达储存位置 tab
function initialTab(): string {
  const i = location.hash.indexOf('?');
  if (i < 0) return 'isolates';
  const t = (new URLSearchParams(location.hash.slice(i + 1)).get('tab') || '').trim();
  return TABS.some(([v]) => v === t) ? t : 'isolates';
}
export default function IsolateHub() {
  const [tab, setTab] = useState(initialTab);
  return (
    <div className="fade-up">
      <PageHeader eyebrow="资源" title="晚疫病菌库" subtitle="菌株台账、到期传代提醒与冻存管位置，一份可追溯的菌株保藏记录。" />
      <Tabs tabs={TABS} value={tab} onChange={setTab} />
      <div key={tab} className="anim-fade">
        {tab === 'isolates' && <Isolates />}
        {tab === 'due' && <Due />}
        {tab === 'locations' && <Locations />}
      </div>
    </div>
  );
}
