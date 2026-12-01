// 系统通用参数：站点名称、界面语言偏好、自动备份开关/间隔/保留、上传上限、打印代理令牌。
// 读取对所有登录用户开放（前端据此设置 <title>/lang）；写入仅 admin。
// GET 绝不回传原始 print.agent_token（只回传是否已设置）。
// 生效时机：备份（backup.*）与打印令牌由 settings.js 读取，PUT 后清缓存即实时生效；
//          上传上限（upload.max_mb）在启动时注册 multipart，需重启服务器后生效。
import { get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { clearSettingsCache } from '../db/settings.js';
import { writeAudit } from '../lib/audit.js';

// 白名单：body 字段 → app_setting.key
const K_SITE_NAME = 'site_name';
const K_LANGUAGE = 'language';
const K_BACKUP_ENABLED = 'backup.enabled';
const K_BACKUP_INTERVAL = 'backup.interval_hours';
const K_BACKUP_RETENTION = 'backup.retention_days';
const K_BACKUP_SECONDARY_DIR = 'backup.secondary_dir';
const K_UPLOAD_MAX_MB = 'upload.max_mb';
const K_PRINT_TOKEN = 'print.agent_token';

const LANGUAGES = ['zh', 'en'];

function isSafeAbsoluteDir(s) {
  if (!s || s.includes('\0') || s.length > 300) return false;
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(s)) return false;
  // 允许 POSIX 绝对路径（/...）、Windows 盘符路径（C:\... 或 C:/...）或 UNC 共享路径（\\host\share）
  return s.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(s) || /^\\\\[^\\/]+[\\/][^\\/]+/.test(s);
}

function readRow(key) {
  return get('SELECT value FROM app_setting WHERE key = ?', [key])?.value ?? '';
}

// 正整数解析：非法或 <1 时回退默认值（GET 用）
function posInt(raw, def) {
  const n = parseInt(String(raw), 10);
  return Number.isInteger(n) && n >= 1 ? n : def;
}

function upsert(key, value) {
  run(
    'INSERT INTO app_setting(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    [key, value],
  );
}

export default async function generalSettingsRoutes(fastify) {
  fastify.get('/api/settings/general', { preHandler: [authMiddleware] }, async () => {
    // 直查 DB（绕过 settings.js 缓存，避免 PUT 后读到旧值）；print.agent_token 只回传存在性
    const enabledRaw = readRow(K_BACKUP_ENABLED);
    return {
      site_name: readRow(K_SITE_NAME),
      language: readRow(K_LANGUAGE) || 'zh',
      backup_enabled: enabledRaw === '' ? true : (enabledRaw === 'true' || enabledRaw === '1'),
      backup_interval_hours: posInt(readRow(K_BACKUP_INTERVAL), 24),
      backup_retention_days: posInt(readRow(K_BACKUP_RETENTION), 30),
      backup_secondary_dir: readRow(K_BACKUP_SECONDARY_DIR),
      upload_max_mb: posInt(readRow(K_UPLOAD_MAX_MB), 30),
      print_token_set: !!readRow(K_PRINT_TOKEN),
    };
  });

  fastify.put('/api/settings/general', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const b = req.body || {};
    const updates = []; // [key, value]

    // 先全部校验，任一非法即 400（避免部分写入）
    if (b.site_name !== undefined) {
      if (typeof b.site_name !== 'string') return reply.status(400).send({ error: '系统名称须为文本' });
      if (b.site_name.length > 100) return reply.status(400).send({ error: '系统名称过长（最多 100 字）' });
      updates.push([K_SITE_NAME, b.site_name]);
    }
    if (b.language !== undefined) {
      if (!LANGUAGES.includes(b.language)) return reply.status(400).send({ error: '界面语言须为 zh 或 en' });
      updates.push([K_LANGUAGE, b.language]);
    }
    if (b.backup_enabled !== undefined) {
      const norm = b.backup_enabled === true || b.backup_enabled === 'true' ? 'true'
        : b.backup_enabled === false || b.backup_enabled === 'false' ? 'false' : null;
      if (norm === null) return reply.status(400).send({ error: '备份开关须为 true 或 false' });
      updates.push([K_BACKUP_ENABLED, norm]);
    }
    if (b.backup_secondary_dir !== undefined) {
      if (typeof b.backup_secondary_dir !== 'string') return reply.status(400).send({ error: '异地备份目录须为文本' });
      const dir = b.backup_secondary_dir.trim();
      if (dir !== '' && !isSafeAbsoluteDir(dir)) {
        return reply.status(400).send({ error: '异地备份目录须为合法绝对路径（不含 ..，不超过 300 字）' });
      }
      updates.push([K_BACKUP_SECONDARY_DIR, dir]);
    }
    const intFields = [
      ['backup_interval_hours', K_BACKUP_INTERVAL, '备份间隔（小时）'],
      ['backup_retention_days', K_BACKUP_RETENTION, '备份保留（天）'],
      ['upload_max_mb', K_UPLOAD_MAX_MB, '上传上限（MB）'],
    ];
    for (const [field, key, label] of intFields) {
      if (b[field] === undefined) continue;
      const n = typeof b[field] === 'number' ? b[field] : Number(b[field]);
      if (!Number.isInteger(n) || n < 1) return reply.status(400).send({ error: `${label}须为不小于 1 的整数` });
      updates.push([key, String(n)]);
    }
    // 打印令牌：clear_print_token:true→清空；非空字符串→更新；空串/未传→保持不变
    if (b.clear_print_token === true) {
      updates.push([K_PRINT_TOKEN, '']);
    } else if (typeof b.print_agent_token === 'string' && b.print_agent_token !== '') {
      updates.push([K_PRINT_TOKEN, b.print_agent_token]);
    }

    const before = {
      site_name: readRow(K_SITE_NAME),
      language: readRow(K_LANGUAGE) || 'zh',
      backup_enabled: readRow(K_BACKUP_ENABLED) || 'true',
      backup_interval_hours: readRow(K_BACKUP_INTERVAL) || '24',
      backup_retention_days: readRow(K_BACKUP_RETENTION) || '30',
      backup_secondary_dir: readRow(K_BACKUP_SECONDARY_DIR),
      upload_max_mb: readRow(K_UPLOAD_MAX_MB) || '30',
      print_token_set: !!readRow(K_PRINT_TOKEN),
    };
    for (const [key, value] of updates) upsert(key, value);
    clearSettingsCache(); // 让备份/打印等读取方立即拿到新值
    const after = {
      site_name: readRow(K_SITE_NAME),
      language: readRow(K_LANGUAGE) || 'zh',
      backup_enabled: readRow(K_BACKUP_ENABLED) || 'true',
      backup_interval_hours: readRow(K_BACKUP_INTERVAL) || '24',
      backup_retention_days: readRow(K_BACKUP_RETENTION) || '30',
      backup_secondary_dir: readRow(K_BACKUP_SECONDARY_DIR),
      upload_max_mb: readRow(K_UPLOAD_MAX_MB) || '30',
      print_token_set: !!readRow(K_PRINT_TOKEN),
    };
    writeAudit({ table: 'app_setting', recordId: 'general', action: 'UPDATE', req, before, after });
    return { success: true };
  });
}
