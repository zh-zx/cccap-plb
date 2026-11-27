import { useState } from 'react';
import { PageHeader, Tabs } from '../../components/ui';
import Isolates from './Isolates';
import Due from './Due';
import Locations from './Locations';
import Todos from '../Todos';

// v1.20.14 需求 2：tab 重排——「到期/传代」改名「冻存到期」（只管冻存保存期限）；
// 新增「待办」tab（未解决异常全类别 + 传代作业窗口）。操作员只见「储存位置」
// （操作员的待办走 #/operator/todos 独立菜单项）。
const TABS: [string, string][] = [['isolates', '菌株台账'], ['due', '冻存到期'], ['todos', '待办'], ['locations', '储存位置']];
// v1.20.13 需求 1：支持 #/isolate?tab=locations 深链——3D 存储视图的「返回病菌库」直达储存位置 tab
function initialTab(): string {
  const i = location.hash.indexOf('?');
  if (i < 0) return 'isolates';
  const t = (new URLSearchParams(location.hash.slice(i + 1)).get('tab') || '').trim();
  return TABS.some(([v]) => v === t) ? t : 'isolates';
}
export default function IsolateHub({ user }: { user?: any }) {
  const isOperator = user?.role === 'operator';
  const tabs = isOperator ? TABS.filter(([v]) => v === 'locations') : TABS;
  const [tab, setTab] = useState(initialTab);
  return (
    <div className="fade-up">
      <PageHeader eyebrow="资源" title="晚疫病菌库" subtitle="菌株台账、冻存到期、待办与冻存管位置，一份可追溯的菌株保藏记录。" />
      <Tabs tabs={tabs} value={tab} onChange={setTab} />
      <div key={tab} className="anim-fade">
        {tab === 'isolates' && <Isolates />}
        {tab === 'due' && <Due />}
        {tab === 'todos' && <Todos user={user} />}
        {tab === 'locations' && <Locations />}
      </div>
    </div>
  );
}
