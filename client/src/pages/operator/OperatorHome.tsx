import { useEffect, useState } from 'react';
import {
  Sprout, ArrowRightLeft, Snowflake, ClipboardCheck, Boxes, ScanLine,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { api } from '../../api';
import { PageHeader } from '../../components/ui';
import { localToday as todayISO } from '../../time';

type OpAction = { href: string; label: string; desc: string; icon: LucideIcon };

// v1.20.12 需求 6：工作台大改——去掉 FTA 卡入口（对 operator 全面关闭），
// 不再折叠展开，常用操作直接平铺；「批量录入」是统一入口（页面内可切换操作类型）。
const ACTIONS: OpAction[] = [
  { href: '#/operator/record', label: '批量录入', desc: '扫码/搜索一次录多株', icon: ScanLine },
  { href: '#/operator/record?type=activate', label: '活化', desc: '批量记录活化菌株', icon: Sprout },
  { href: '#/operator/record?type=plate', label: '转板', desc: '批量记录转培养皿', icon: ArrowRightLeft },
  { href: '#/operator/record?type=tube', label: '转冻存管', desc: '记录并自动放管入盒', icon: Snowflake },
  { href: '#/operator/inspection', label: '巡检', desc: '异常上报与解决', icon: ClipboardCheck },
  { href: '#/operator/storage', label: '存储查看', desc: '设备 / 冻存盒占用', icon: Boxes },
];

export default function OperatorHome({ user }: { user?: any }) {
  const name = user?.display_name || user?.username || '操作员';
  const [todayCount, setTodayCount] = useState<number | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const r = await api<{ rows: { op_date: string }[] }>('/api/work-records?limit=100');
        setTodayCount((r.rows || []).filter(x => x.op_date === todayISO()).length);
      } catch { setTodayCount(null); }
    })();
  }, []);

  return (
    <div className="fade-up">
      <PageHeader
        eyebrow="操作员工作台"
        title="工作台"
        subtitle={<>你好，<b>{name}</b>。选择今天要处理的业务。</>}
        actions={todayCount != null ? <span className="pill ok">今天已完成 {todayCount} 次录入</span> : undefined}
      />

      <div className="subhead">
        <div className="subhead-main">
          <h2 className="section-title">常用操作</h2>
          <div className="subhead-hint">扫码 / 搜索菌株后批量或单株录入</div>
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(176px, 1fr))', gap: 'var(--sp-4)' }}>
        {ACTIONS.map(a => {
          const Icon = a.icon;
          return (
            <a key={a.href} href={a.href} className="card card-pad card-hover"
              style={{ display: 'flex', flexDirection: 'column', gap: 10, color: 'inherit', textDecoration: 'none', minHeight: 138 }}>
              <span className="empty-ico" style={{ margin: 0, width: 38, height: 38, flex: '0 0 38px' }}><Icon size={19} /></span>
              <div style={{ marginTop: 'auto' }}>
                <div style={{ fontWeight: 700 }}>{a.label}</div>
                <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 2 }}>{a.desc}</div>
              </div>
            </a>
          );
        })}
      </div>
    </div>
  );
}
