import { useState } from 'react';
import { PageHeader, Tabs } from '../../components/ui';
import Isolates from './Isolates';
import Due from './Due';
import Locations from './Locations';

const TABS: [string, string][] = [['isolates', '菌株台账'], ['due', '到期/传代'], ['locations', '冻存管与位置']];
export default function IsolateHub() {
  const [tab, setTab] = useState('isolates');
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
