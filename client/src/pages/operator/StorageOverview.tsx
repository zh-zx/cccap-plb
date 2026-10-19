import { useEffect, useState } from 'react';
import { Boxes, Warehouse, ScanBox } from 'lucide-react';
import { api } from '../../api';
import { PageHeader, SectionCard, EmptyState, SkeletonLines } from '../../components/ui';

type BoxRow = { id: string; name: string; totalSlots: number; occupied: number; isolates: number; abnormal: number };
type DeviceRow = { id: string; name: string; kind: string };
type TreeRow = { device: DeviceRow; boxes: BoxRow[] };

const KIND_ZH: Record<string, string> = {
  freezer: '冻存设备', incubator: '培养箱', tank: '液氮罐', cabinet: '存储柜', room: '房间', box: '冻存盒',
};

function BoxTile({ box }: { box: BoxRow }) {
  const pct = box.totalSlots > 0 ? Math.min(100, Math.round((box.occupied / box.totalSlots) * 100)) : 0;
  const bad = box.abnormal > 0;
  return (
    <div className="card card-pad card-hover" style={{ boxShadow: 'none' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{box.name}</div>
          <div className="muted num" style={{ fontSize: 'var(--fs-xs)', marginTop: 2 }}>{box.isolates} 株在存</div>
        </div>
        {bad ? <span className="pill danger">异常 {box.abnormal}</span> : <span className="pill ok">正常</span>}
      </div>
      <div style={{ marginTop: 'var(--sp-3)' }}>
        <div className="muted num" style={{ fontSize: 'var(--fs-xs)', display: 'flex', justifyContent: 'space-between', gap: 8 }}>
          <span>占用 {box.occupied}/{box.totalSlots}{box.totalSlots === 0 ? '（无孔位）' : ''}</span>
          <span>{pct}%</span>
        </div>
        <div style={{ height: 6, borderRadius: 999, background: 'var(--surface-2)', overflow: 'hidden', marginTop: 6 }}>
          <i style={{ display: 'block', height: '100%', width: `${pct}%`, background: bad ? 'var(--danger)' : 'var(--accent)', transition: 'width var(--t-slow) var(--ease)' }} />
        </div>
      </div>
    </div>
  );
}

export default function StorageOverview() {
  const [tree, setTree] = useState<TreeRow[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    (async () => {
      try {
        const r = await api<{ tree: TreeRow[] }>('/api/storage/overview');
        setTree(r.tree || []);
      } catch { /* 空态 */ } finally { setLoading(false); }
    })();
  }, []);

  const deviceCount = tree.length;
  const boxCount = tree.reduce((n, t) => n + t.boxes.length, 0);
  const abnormalBoxes = tree.reduce((n, t) => n + t.boxes.filter(b => b.abnormal > 0).length, 0);

  return (
    <div className="fade-up">
      <PageHeader
        eyebrow="操作员 · 存储"
        title="存储总览"
        subtitle="设备 → 冻存盒的占用与异常概览；异常数来自未解决的巡检记录（红色高亮）。"
        actions={!loading ? (
          <span className="muted num" style={{ fontSize: 'var(--fs-sm)' }}>
            {deviceCount} 台设备 · {boxCount} 个盒{abnormalBoxes > 0 ? ` · ${abnormalBoxes} 个盒有异常` : ''}
          </span>
        ) : undefined}
      />

      {loading ? (
        <div className="card card-pad"><SkeletonLines rows={5} /></div>
      ) : tree.length === 0 ? (
        <div className="card card-pad">
          <EmptyState icon={<Warehouse size={20} />} title="暂无存储设备" hint="在「晚疫病菌库 → 冻存管与位置」中创建设备与冻存盒后，这里会显示占用情况" />
        </div>
      ) : (
        <div style={{ display: 'grid', gap: 'var(--sp-5)' }}>
          {tree.map(t => (
            <SectionCard
              key={t.device.id}
              eyebrow={KIND_ZH[t.device.kind] || t.device.kind || '设备'}
              title={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><ScanBox size={18} />{t.device.name}</span>}
              actions={<span className="pill">{t.boxes.length} 个盒</span>}
            >
              {t.boxes.length === 0 ? (
                <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>该设备下暂无冻存盒。</div>
              ) : (
                <div className="loc-tiles">
                  {t.boxes.map(b => <BoxTile key={b.id} box={b} />)}
                </div>
              )}
            </SectionCard>
          ))}
        </div>
      )}

      <div className="card" style={{
        marginTop: 'var(--sp-5)', padding: 'var(--sp-5)', boxShadow: 'none', borderStyle: 'dashed',
        display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10,
        color: 'var(--text-dim)', fontSize: 'var(--fs-sm)', textAlign: 'center',
      }}>
        <Boxes size={18} style={{ opacity: .65, flex: '0 0 auto' }} />
        <span>3D 等距存储视图（培养箱 → 冻存盒 → 孔位，异常高亮）将在下一阶段 N-F2 上线。</span>
      </div>
    </div>
  );
}
