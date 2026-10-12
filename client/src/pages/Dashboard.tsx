export default function Dashboard() {
  const cards = [
    { k: '到期传代', v: '—', note: '晚疫病菌 · 阶段2' },
    { k: 'FTA 样品', v: '—', note: '总数 · 阶段1' },
    { k: '菌株台账', v: '—', note: '在存 · 阶段2' },
    { k: '待办提醒', v: '—', note: '消息中心 · 阶段1' },
  ];
  return (
    <div>
      <h1 className="page-title">工作台</h1>
      <p className="muted" style={{ marginTop: 6, marginBottom: 'var(--sp-6)' }}>
        阶段 0 设计系统基座已就绪；统计与到期提醒卡片将在阶段 1–3 接入真实数据。
      </p>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(210px, 1fr))', gap: 'var(--sp-4)' }}>
        {cards.map(c => (
          <div key={c.k} className="card card-pad card-hover">
            <div className="label">{c.k}</div>
            <div className="num" style={{ fontSize: 'var(--fs-3xl)', fontWeight: 700, marginTop: 6 }}>{c.v}</div>
            <div className="pill" style={{ marginTop: 'var(--sp-3)' }}>{c.note}</div>
          </div>
        ))}
      </div>
    </div>
  );
}
