import { useState } from 'react';
import { PageHeader, Tabs } from '../../components/ui';
import PrintCenter from './PrintCenter';
import Designer from './Designer';
import Devices from './Devices';

const TABS: [string, string][] = [['center', '打印中心'], ['design', '模板设计'], ['devices', '打印设备']];
export default function PrintHub() {
  const [tab, setTab] = useState('center');
  return (
    <div className="fade-up">
      <PageHeader eyebrow="系统" title="标签打印" subtitle="经打印代理输出菌株与样品标签，支持系统驱动、BarTender 与 ZPL 三种渠道。" />
      <Tabs tabs={TABS} value={tab} onChange={setTab} />
      <div key={tab} className="anim-fade">
        {tab === 'center' ? <PrintCenter /> : tab === 'design' ? <Designer /> : <Devices />}
      </div>
    </div>
  );
}
