// 主题设置：管理员可配置全站共享的自定义主色（app_setting.theme.custom_accent）。
// 读取对所有登录用户开放（前端色板第 6 档需要知道颜色）；写入仅 admin。
import { get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';

const KEY = 'theme.custom_accent';
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

export default async function themeRoutes(fastify) {
  fastify.get('/api/settings/theme', { preHandler: [authMiddleware] }, async () => {
    // 直查 DB（绕过 settings.js 缓存，避免 PUT 后读到旧值）
    const row = get('SELECT value FROM app_setting WHERE key = ?', [KEY]);
    return { custom_accent: row?.value || '' };
  });

  fastify.put('/api/settings/theme', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const raw = req.body?.custom_accent;
    if (raw !== '' && (typeof raw !== 'string' || !HEX_RE.test(raw))) {
      return reply.status(400).send({ error: '颜色须为 #RRGGBB 格式（如 #2F7A3A），或传空字符串清除' });
    }
    const before = get('SELECT value FROM app_setting WHERE key = ?', [KEY])?.value || '';
    run(
      "INSERT INTO app_setting(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      [KEY, raw],
    );
    writeAudit({ table: 'app_setting', recordId: KEY, action: 'UPDATE', req, before: { custom_accent: before }, after: { custom_accent: raw } });
    return { success: true };
  });
}
