import crypto from 'crypto';
import { verifyToken } from '../services/ai-token.js';
import { toolsFor, invoke } from '../services/ai-tools.js';
import { writeAudit } from '../lib/audit.js';
import { getSettingInt } from '../db/settings.js';

// 阶段6：MCP (Model Context Protocol) 服务端 —— HTTP-MCP 前端，复用 /api/ai 同一套
// toolsFor/invoke 与 ai_token 作用域体系。让远程 MCP 客户端（Claude web、ChatGPT
// connector、其他 HTTP-MCP agent）以受限令牌连接。
// 传输：streamable HTTP（无状态，请求/响应均为 JSON-RPC，响应 application/json，不开 SSE）。
// 鉴权：Bearer token → verifyToken（sha256 查 ai_token，同时累计 use_count/last_used）。
// 限流：mcp.rate_limit_per_min（内存滑动窗口，按令牌），缺省 120/分钟。
// 安全：工具作用域沿用 ai-tools 角色顺序（viewer<editor<admin）；每次 tools/call 审计。

const SERVER_NAME = 'cccap-plb';
const SERVER_VERSION = '1.0';
// 与 brc 保持一致的 MCP 协议版本协商（便于同一批客户端兼容）。
const SUPPORTED_PROTOCOLS = new Set(['2025-03-26', '2024-11-05']);
const PROTOCOL_DEFAULT = '2025-03-26';

// ---- 限流（内存滑动窗口，按令牌） ----
const rateBuckets = new Map();
function checkRateLimit(tokenId) {
  const limit = getSettingInt('mcp.rate_limit_per_min', 120);
  const now = Date.now();
  const b = rateBuckets.get(tokenId);
  if (!b || now > b.resetAt) {
    rateBuckets.set(tokenId, { count: 1, resetAt: now + 60000 });
    return { ok: true };
  }
  b.count += 1;
  if (b.count > limit) return { ok: false, retryAfter: Math.ceil((b.resetAt - now) / 1000) };
  return { ok: true };
}
// 定期清理过期桶，防内存膨胀
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateBuckets) if (now > v.resetAt) rateBuckets.delete(k);
}, 300000).unref();

// ---- 参数映射 → JSON Schema ----
// ai-tools 的 params 值形如 'string' | 'string?' | 'number' | 'number?' | 'array' | 'object'，
// 尾部 '?' 表示可选。转换为 MCP inputSchema。
function toJsonSchema(params) {
  const typeMap = { string: 'string', number: 'number', array: 'array', object: 'object' };
  const properties = {};
  const required = [];
  for (const [key, spec] of Object.entries(params || {})) {
    const s = String(spec);
    const optional = s.endsWith('?');
    const base = optional ? s.slice(0, -1) : s;
    properties[key] = { type: typeMap[base] || 'string', description: key };
    if (!optional) required.push(key);
  }
  const schema = { type: 'object', properties, additionalProperties: true };
  if (required.length) schema.required = required;
  return schema;
}

// ---- JSON-RPC 处理 ----
function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

async function handleRpc(request, ctx, body) {
  const { id, method, params } = body || {};

  if (method === 'initialize') {
    const requested = String(params?.protocolVersion || '');
    return {
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: SUPPORTED_PROTOCOLS.has(requested) ? requested : PROTOCOL_DEFAULT,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      },
    };
  }
  if ((method || '').startsWith('notifications/')) {
    return { status: 202, body: null };
  }
  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }
  if (method === 'tools/list') {
    const tools = toolsFor(ctx.role).map(t => ({
      name: t.name,
      description: t.desc,
      inputSchema: toJsonSchema(t.params),
    }));
    return { jsonrpc: '2.0', id, result: { tools } };
  }
  if (method === 'tools/call') {
    const name = String(params?.name || '');
    const args = params?.arguments || {};
    // 审计：每次工具调用（成功/失败均记录，参数不入审计以免膨胀）
    const res = invoke(name, args, ctx);
    writeAudit({
      table: 'mcp',
      recordId: ctx.id,
      action: 'MCP_CALL',
      req: request,
      after: { method, tool: name, name: ctx.name, ok: res.ok },
    });
    if (res.ok) {
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(res.data, null, 2) }], isError: false } };
    }
    return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: res.error || '工具执行失败' }], isError: true } };
  }
  return rpcError(id, -32601, `未知方法: ${method}`);
}

export default async function mcpRoutes(fastify) {
  fastify.post('/mcp', async (request, reply) => {
    // 鉴权：Bearer token → verifyToken
    const header = String(request.headers.authorization || '');
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) return reply.status(401).send(rpcError(null, -32000, '缺少或无效令牌（向管理员索取 API 令牌）'));
    const ctx = verifyToken(token);
    if (!ctx) return reply.status(401).send(rpcError(null, -32000, '缺少或无效令牌'));
    // 限流
    const rl = checkRateLimit(ctx.id);
    if (!rl.ok) {
      reply.header('Retry-After', String(rl.retryAfter || 60));
      return reply.status(429).send(rpcError(null, -32000, `请求过于频繁（限流 ${getSettingInt('mcp.rate_limit_per_min', 120)}/分钟），请 ${rl.retryAfter}s 后重试`));
    }

    // JSON-RPC 分发
    let body = request.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch { return reply.status(400).send(rpcError(null, -32700, 'JSON 解析失败')); }
    }
    if (!body || typeof body.method !== 'string') {
      return reply.status(400).send(rpcError(body?.id ?? null, -32600, '无效的 JSON-RPC 请求'));
    }
    const res = await handleRpc(request, ctx, body);
    if (res.status === 202) return reply.status(202).send();
    return reply.send(res);
  });

  // MCP streamable HTTP 允许服务器拒绝 GET（无服务器主动推送需求）
  fastify.get('/mcp', async (_request, reply) => {
    return reply.status(405).send({ error: 'Method Not Allowed. 使用 POST 发送 JSON-RPC 请求。' });
  });
}
