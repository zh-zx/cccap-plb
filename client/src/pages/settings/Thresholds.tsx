import { useCallback, useEffect, useState } from 'react';
import { Plus, Pencil, Trash2, TimerReset } from 'lucide-react';
import { api } from '../../api';
import { EmptyState, Modal, SectionCard, SkeletonLines, toast } from '../../components/ui';

/* 阈值 / 提醒规则：到期或超期时，系统向「操作员 + 管理员」发送消息（消息中心）。
   读取对所有登录用户开放；写操作仅管理员（后端 adminOnly）。 */

type Rule = {
  id: string; key: string; label_zh: string; days: number;
  ref: string | null; enabled: number; created_at: string;
};

/* 已知 key 的友好名（仅用于展示提示；允许任意新 key） */
const KNOWN_KEY_HINT: Record<string, string> = {
  'tube.water': '水介质冻存管周期',
  'plate.check': '转板后须检查',
  'activate.to_tube': '活化后须转管',
  'tube.ln2': '液氮管周期',
  'primer.low': '引物低量提醒（状态开关型，不按天数）',
};
const isToggleRule = (key: string, days?: number) => key === 'primer.low' || days === 0;

type Draft = { id?: string; key: string; label_zh: string; days: string; ref: string; enabled: boolean; toggleOnly?: boolean };

const EMPTY_DRAFT: Draft = { key: '', label_zh: '', days: '30', ref: '', enabled: true };

export default function Thresholds() {
  const [rules, setRules] = useState<Rule[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await api<{ rows: Rule[] }>('/api/thresholds');
      setRules(r.rows || []);
    } catch (e) { toast((e as Error).message || '加载阈值规则失败', 'danger'); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { load(); }, [load]);

  async function save() {
    if (!draft) return;
    const key = draft.key.trim();
    const toggleOnly = !!draft.toggleOnly || key === 'primer.low';
    const days = toggleOnly ? 0 : Math.floor(Number(draft.days));
    if (!draft.id && !key) { toast('请填写规则 key', 'danger'); return; }
    if (!toggleOnly && (!Number.isFinite(days) || days <= 0)) { toast('周期（天）必须为正整数', 'danger'); return; }
    setSaving(true);
    try {
      if (draft.id) {
        await api(`/api/thresholds/${draft.id}`, {
          method: 'PUT',
          body: JSON.stringify({ label_zh: draft.label_zh || key, days, ref: draft.ref, enabled: draft.enabled }),
        });
        toast('已保存规则', 'ok');
      } else {
        await api('/api/thresholds', {
          method: 'POST',
          body: JSON.stringify({ key, label_zh: draft.label_zh || key, days, ref: draft.ref, enabled: draft.enabled }),
        });
        toast('已新增规则', 'ok');
      }
      setDraft(null);
      await load();
    } catch (e) { toast((e as Error).message || '保存失败', 'danger'); }
    finally { setSaving(false); }
  }

  async function del(r: Rule) {
    if (!window.confirm(`删除规则「${r.label_zh || r.key}」？此操作不可撤销。`)) return;
    try { await api(`/api/thresholds/${r.id}`, { method: 'DELETE' }); toast('已删除规则', 'ok'); await load(); }
    catch (e) { toast((e as Error).message || '删除失败', 'danger'); }
  }

  const editing = !!draft?.id;

  return (
    <SectionCard
      eyebrow="操作员工作流"
      title="阈值 / 提醒规则"
      actions={<button className="btn btn-primary btn-sm" onClick={() => setDraft({ ...EMPTY_DRAFT })}><Plus size={15} /> 新增规则</button>}
    >
      <div className="muted" style={{ fontSize: 'var(--fs-sm)', lineHeight: 1.7, marginBottom: 'var(--sp-4)' }}>
        每条规则为一个「周期（天）」阈值（或状态开关型规则，如引物低量）。到期或超期时，系统会向 <b>操作员与管理员</b> 发送消息（见「消息中心」）。
        可编辑既有规则的周期 / 名称 / 启用，或新增任意 key 的规则。
      </div>

      {loading ? (
        <SkeletonLines rows={4} />
      ) : rules.length === 0 ? (
        <EmptyState icon={<TimerReset size={20} />} title="还没有阈值规则" hint="点右上「新增规则」创建第一条" />
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>规则（key）</th>
              <th>名称</th>
              <th className="num">周期（天）</th>
              <th>参考（ref）</th>
              <th style={{ width: 80 }}>启用</th>
              <th className="ta-r" style={{ width: 150 }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {rules.map(r => (
              <tr key={r.id}>
                <td>
                  <div className="mono" style={{ fontSize: 'var(--fs-sm)' }}>{r.key}</div>
                  {KNOWN_KEY_HINT[r.key] && <div className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{KNOWN_KEY_HINT[r.key]}</div>}
                </td>
                <td>{r.label_zh || r.key}</td>
                <td className="num">{isToggleRule(r.key, r.days) ? <span className="muted">开关型</span> : r.days}</td>
                <td className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{r.ref || '—'}</td>
                <td>{r.enabled ? <span className="pill ok">启用</span> : <span className="pill">停用</span>}</td>
                <td className="ta-r">
                  <button className="btn btn-ghost btn-sm" onClick={() => setDraft({ id: r.id, key: r.key, label_zh: r.label_zh || '', days: String(r.days), ref: r.ref || '', enabled: !!r.enabled, toggleOnly: isToggleRule(r.key, r.days) })}>
                    <Pencil size={13} /> 编辑
                  </button>
                  <button className="btn btn-ghost btn-sm" onClick={() => del(r)}><Trash2 size={13} /> 删除</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <Modal
        open={!!draft}
        onClose={() => setDraft(null)}
        title={editing ? '编辑规则' : '新增规则'}
        footer={<>
          <button className="btn btn-ghost" onClick={() => setDraft(null)}>取消</button>
          <button className="btn btn-primary" disabled={saving} onClick={save}>{saving ? '保存中…' : '保存'}</button>
        </>}
      >
        {draft && (
          <div style={{ display: 'grid', gap: 'var(--sp-4)' }}>
            <div className="field">
              <span className="label">规则 key</span>
              <input className="input mono" value={draft.key} disabled={editing}
                onChange={e => setDraft({ ...draft, key: e.target.value })}
                placeholder="如 tube.water（唯一，创建后不可改）" autoComplete="off" />
              {KNOWN_KEY_HINT[draft.key] && <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>已知规则：{KNOWN_KEY_HINT[draft.key]}</span>}
            </div>
            <div className="field">
              <span className="label">名称</span>
              <input className="input" value={draft.label_zh} onChange={e => setDraft({ ...draft, label_zh: e.target.value })}
                placeholder="如 水介质冻存管周期（留空用 key）" maxLength={100} autoComplete="off" />
            </div>
            {!(draft.toggleOnly || draft.key.trim() === 'primer.low') && (
              <div className="field">
                <span className="label">周期（天）</span>
                <input className="input" type="number" min={1} value={draft.days}
                  onChange={e => setDraft({ ...draft, days: e.target.value })} />
                <span className="muted" style={{ fontSize: 'var(--fs-sm)' }}>必须为正整数；到期/超期即触发提醒。</span>
              </div>
            )}
            <div className="field">
              <span className="label">参考（ref，可选）</span>
              <input className="input" value={draft.ref} onChange={e => setDraft({ ...draft, ref: e.target.value })}
                placeholder="如 SOP 编号 / 说明（可留空）" autoComplete="off" />
            </div>
            <div className="field">
              <span className="label">启用</span>
              <select className="select" value={draft.enabled ? 'true' : 'false'} onChange={e => setDraft({ ...draft, enabled: e.target.value === 'true' })}>
                <option value="true">开</option>
                <option value="false">关</option>
              </select>
            </div>
          </div>
        )}
      </Modal>
    </SectionCard>
  );
}
