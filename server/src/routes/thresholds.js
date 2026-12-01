import crypto from 'crypto';
import { all, get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';

// 阶段N（操作员工作流）B2：阈值规则维护。读取对所有登录用户开放；写操作仅管理员。
const uuid = () => crypto.randomUUID();
const TOGGLE_ONLY_KEYS = new Set(['primer.low']);

function parseDays(v, allowZero = false) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n)) return null;
  return allowZero ? (n >= 0 ? n : null) : (n > 0 ? n : null);
}

export default async function thresholdsRoutes(fastify) {
  fastify.get('/api/thresholds', { preHandler: [authMiddleware] }, async () => ({
    rows: all('SELECT * FROM threshold_rule ORDER BY key'),
  }));

  fastify.post('/api/thresholds', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const d = req.body || {};
    const key = String(d.key || '').trim();
    if (!key) return reply.status(400).send({ error: '缺少 key' });
    const days = parseDays(d.days, TOGGLE_ONLY_KEYS.has(key));
    if (days === null) return reply.status(400).send({ error: 'days 必须为正整数' });
    if (get('SELECT id FROM threshold_rule WHERE key=?', [key]))
      return reply.status(409).send({ error: 'key 已存在' });
    const id = uuid();
    run('INSERT INTO threshold_rule (id,key,label_zh,days,ref,enabled) VALUES (?,?,?,?,?,?)',
      [id, key, d.label_zh || key, days, d.ref || '', d.enabled === 0 || d.enabled === false ? 0 : 1]);
    writeAudit({ table: 'threshold_rule', recordId: id, action: 'CREATE', req, after: { key, days, enabled: d.enabled !== 0 && d.enabled !== false } });
    return { id };
  });

  fastify.put('/api/thresholds/:id', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const cur = get('SELECT * FROM threshold_rule WHERE id=?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '未找到' });
    const d = req.body || {};
    const cols = [], params = [];
    const allowZero = TOGGLE_ONLY_KEYS.has(cur.key) || cur.days === 0;
    if ('label_zh' in d) { cols.push('label_zh=?'); params.push(d.label_zh); }
    if ('days' in d) {
      const days = parseDays(d.days, allowZero);
      if (days === null) return reply.status(400).send({ error: allowZero ? 'days 必须为非负整数' : 'days 必须为正整数' });
      cols.push('days=?'); params.push(days);
    }
    if ('ref' in d) { cols.push('ref=?'); params.push(d.ref || ''); }
    if ('enabled' in d) { cols.push('enabled=?'); params.push(d.enabled ? 1 : 0); }
    if (cols.length) run(`UPDATE threshold_rule SET ${cols.join(',')} WHERE id=?`, [...params, req.params.id]);
    const next = get('SELECT * FROM threshold_rule WHERE id=?', [req.params.id]);
    writeAudit({ table: 'threshold_rule', recordId: cur.id, action: 'UPDATE', req, before: { days: cur.days, enabled: cur.enabled }, after: { days: next.days, enabled: next.enabled } });
    return { rule: next };
  });

  fastify.delete('/api/thresholds/:id', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const cur = get('SELECT * FROM threshold_rule WHERE id=?', [req.params.id]);
    if (!cur) return reply.status(404).send({ error: '未找到' });
    run('DELETE FROM threshold_rule WHERE id=?', [req.params.id]);
    writeAudit({ table: 'threshold_rule', recordId: cur.id, action: 'DELETE', req, before: { key: cur.key, days: cur.days } });
    return { success: true };
  });
}
