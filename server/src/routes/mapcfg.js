// 地图底图配置（app_setting.map.*）：地图页据此选择在线瓦片底图（v1.29.0 起已接通）。
// 读取对所有登录用户开放；写入仅 admin。
// GET 回传 api_key 明文：瓦片由浏览器端 <img> 直连服务商，无法带鉴权头，页面必须拿到 key；
// 天地图 tk 可域名白名单+额度限流，HERE 为前端可见 key，敏感度可接受（有意安全降级）。
import { get, run } from '../db/connection.js';
import { authMiddleware } from '../middleware/auth.js';
import { adminOnly } from '../middleware/permissions.js';
import { writeAudit } from '../lib/audit.js';

const K_PROVIDER = 'map.provider';
const K_API_URL = 'map.api_url';
const K_API_KEY = 'map.api_key';
const K_EXTRA = 'map.extra';

const PROVIDERS = ['offline', 'osm', 'carto', 'tianditu', 'here', 'google', 'baidu', 'gaode', 'esri', 'esri_sat', 'other'];

function readRow(key) {
  return get('SELECT value FROM app_setting WHERE key = ?', [key])?.value || '';
}

function upsert(key, value) {
  run(
    "INSERT INTO app_setting(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    [key, value],
  );
}

export default async function mapCfgRoutes(fastify) {
  fastify.get('/api/settings/map', { preHandler: [authMiddleware] }, async () => {
    // 直查 DB（绕过 settings.js 缓存，避免 PUT 后读到旧值）；api_key 明文回传（见文件头说明）
    const key = readRow(K_API_KEY);
    return {
      provider: readRow(K_PROVIDER) || 'offline',
      api_url: readRow(K_API_URL),
      api_key: key,
      api_key_set: !!key,
      extra: readRow(K_EXTRA),
    };
  });

  fastify.put('/api/settings/map', { preHandler: [authMiddleware, adminOnly] }, async (req, reply) => {
    const { provider, api_url, api_key, extra, clear_api_key } = req.body || {};
    const prov = provider === undefined || provider === null || provider === '' ? 'offline' : provider;
    if (!PROVIDERS.includes(prov)) {
      return reply.status(400).send({ error: `服务商须为以下之一：${PROVIDERS.join(', ')}` });
    }
    const before = {
      provider: readRow(K_PROVIDER) || 'offline',
      api_url: readRow(K_API_URL),
      api_key_set: !!readRow(K_API_KEY),
      extra: readRow(K_EXTRA),
    };
    upsert(K_PROVIDER, prov);
    upsert(K_API_URL, typeof api_url === 'string' ? api_url : '');
    upsert(K_EXTRA, typeof extra === 'string' ? extra : '');
    // api_key：传非空字符串→更新；传空串/未传→保持不变（管理员可只改其他项而不动 key）；clear_api_key:true→清空
    if (clear_api_key === true) {
      upsert(K_API_KEY, '');
    } else if (typeof api_key === 'string' && api_key !== '') {
      upsert(K_API_KEY, api_key);
    }
    const after = {
      provider: prov,
      api_url: typeof api_url === 'string' ? api_url : '',
      api_key_set: !!readRow(K_API_KEY),
      extra: typeof extra === 'string' ? extra : '',
    };
    writeAudit({ table: 'app_setting', recordId: K_PROVIDER, action: 'UPDATE', req, before, after });
    return { success: true };
  });
}
