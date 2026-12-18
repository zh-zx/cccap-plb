import { Modal } from './ui';

// Candidate picker for scan / search results (v1.30.7 batch ②).
// Never auto-selects ambiguous or fuzzy matches: every candidate shows its
// kind (isolate / box), code/name, location and remaining capacity so the
// operator can verify before picking.

export type ScanCandidate = {
  key: string;
  kindLabel: string;
  title: string;
  subtitle?: string;
  note?: string;
  disabled?: boolean;
};

export function ScanCandidateModal({ open, onClose, title, hint, candidates, onPick }: {
  open: boolean;
  onClose: () => void;
  title: string;
  hint?: string;
  candidates: ScanCandidate[];
  onPick: (key: string) => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title={title}
      footer={<button className="btn btn-ghost" onClick={onClose}>关闭</button>}
    >
      {hint && (
        <div className="banner-warn" style={{ marginBottom: 'var(--sp-3)' }}>
          <span>{hint}</span>
        </div>
      )}
      <div className="card" style={{ maxHeight: 360, overflow: 'auto' }}>
        {candidates.map(c => (
          <div
            key={c.key}
            style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 12px', borderBottom: '1px solid var(--border)' }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <span className="pill">{c.kindLabel}</span>
                <span className="mono" style={{ fontWeight: 600, overflowWrap: 'anywhere' }}>{c.title}</span>
              </div>
              {c.subtitle && (
                <div className="muted" style={{ fontSize: 'var(--fs-sm)', marginTop: 4 }}>{c.subtitle}</div>
              )}
              {c.note && (
                <div style={{ color: 'var(--warn)', fontSize: 'var(--fs-xs)', marginTop: 4 }}>{c.note}</div>
              )}
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={c.disabled}
              onClick={() => onPick(c.key)}
            >
              {c.disabled ? '不可选' : '选这个'}
            </button>
          </div>
        ))}
      </div>
      <div className="muted" style={{ fontSize: 'var(--fs-xs)', marginTop: 'var(--sp-3)', lineHeight: 1.6 }}>
        系统不会自动选中模糊匹配或同时命中多个结果的对象；请核对名称、编码和位置后点选。
      </div>
    </Modal>
  );
}
