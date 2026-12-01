#!/usr/bin/env node
/**
 * CCCAP 晚疫病菌管理平台 — MCP Server (stdio)
 *
 * 通过 stdio 连接 AI 助手（Claude / Cursor 等），
 * 所有数据操作都转发到 CCCAP 的 REST AI 网关（/api/ai/invoke），
 * 鉴权使用独立的 AI 令牌（PLB_TOKEN，按角色作用域：viewer < editor < admin）。
 *
 * 环境变量：
 *   PLB_URL    CCCAP 服务器地址，默认 http://localhost:7801
 *   PLB_TOKEN  AI 令牌（系统设置 → AI 接入 创建；不同角色令牌作用域不同）
 *
 * 权限隔离：服务端是最终裁决者。本进程启动时会请求 GET /api/ai/tools，
 * 只注册该令牌作用域内允许的工具——viewer 令牌不会暴露 create_sample /
 * print_labels / import_results 等写工具（服务端仍会拒绝越权调用）。
 */
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const PLB_URL = (process.env.PLB_URL || 'http://localhost:7801').replace(/\/$/, '');
const PLB_TOKEN = process.env.PLB_TOKEN || '';
const PLB_CA_CERT = process.env.PLB_CA_CERT || '';
const PLB_TLS_INSECURE = process.env.PLB_TLS_INSECURE === '1';

function httpRequest(fullUrl, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(fullUrl);
    const isHttps = u.protocol === 'https:';
    const mod = isHttps ? https : http;
    const opts = {
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (isHttps ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers: { ...headers },
    };
    if (isHttps) {
      if (PLB_TLS_INSECURE) opts.rejectUnauthorized = false;
      else if (PLB_CA_CERT) {
        try { opts.ca = readFileSync(PLB_CA_CERT); }
        catch (e) { return reject(new Error(`读取 PLB_CA_CERT 失败：${e.message}`)); }
      }
    }
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    if (payload !== null) opts.headers['Content-Length'] = Buffer.byteLength(payload);
    const req = mod.request(opts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode || 0, ok: (res.statusCode || 0) >= 200 && (res.statusCode || 0) < 300, text });
      });
    });
    req.setTimeout(30000, () => req.destroy(new Error('请求超时 (30s)')));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

// 转发一次工具调用到 REST AI 网关；ok:false 或 HTTP 非 2xx 一律 throw（由 MCP 呈现给 AI）
async function invokeTool(name, args = {}) {
  if (!PLB_TOKEN) {
    throw new Error('未配置 PLB_TOKEN，请到 CCCAP「系统设置 → AI 接入」创建令牌并写入环境变量');
  }
  const res = await httpRequest(`${PLB_URL}/api/ai/invoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${PLB_TOKEN}`,
    },
    body: { tool: name, args },
  });
  if (!res.ok) {
    throw new Error(`CCCAP 网关错误 (${res.status}): ${(res.text || '').slice(0, 300)}`);
  }
  const json = JSON.parse(res.text);
  if (!json.ok) throw new Error(json.error || 'CCCAP 网关返回失败');
  return json.data;
}

// 包装成标准 CallToolResult，兼容所有 MCP 客户端
function toResult(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data) }] };
}

// ---- 工具定义表（启动时按令牌作用域过滤注册；输入校验用 zod） ----
const TOOL_DEFS = {
  search_samples: {
    description: '检索样品（FTA 卡），可按国别/结果状态/采集年份/关键词过滤',
    shape: {
      country: z.string().optional().describe('国别，如 秘鲁、厄瓜多尔'),
      result_status: z.string().optional().describe('结果状态：未结果/成功/Failed/存疑/对照'),
      collect_year: z.string().optional().describe('采集年份，如 2025'),
      q: z.string().optional().describe('关键词（匹配样品编号/品种/采集人）'),
      limit: z.number().int().min(1).max(200).optional().describe('返回条数上限，默认 50，最大 200'),
    },
  },
  stats_summary: {
    description: '总体统计：KPI 概览、国别分布、基因型构成、结果状态、年份、寄主',
    shape: {},
  },
  preservation_risk: {
    description: '菌株保藏单点风险评估：统计无在存管、仅单管、仅单设备以及跨设备安全保藏的在保菌株清单',
    shape: {},
  },
  map_points: {
    description: '地图点位（可网格聚合：bucket 为网格边长，单位“度”）',
    shape: {
      bucket: z.number().min(0).optional().describe('网格聚合边长（度），如 0.5；省略或 0 = 返回原始点位'),
    },
  },
  search_isolates: {
    description: '检索菌株（隔离物），可按关键词/国别过滤',
    shape: {
      q: z.string().optional().describe('关键词（匹配菌株编号/地区）'),
      country: z.string().optional().describe('国别'),
      limit: z.number().int().min(1).max(200).optional().describe('返回条数上限，默认 50，最大 200'),
    },
  },
  search_primers: {
    description: '检索引物库（编号/名称/序列/靶标/低库存筛选）',
    shape: {
      q: z.string().optional().describe('关键词（匹配引物名/序列/靶标）'),
      target: z.string().optional().describe('靶标基因或位点，如 SSR / Pi04'),
      low_stock: z.string().optional().describe('设为 "1" 时仅返回低库存引物'),
      limit: z.number().int().min(1).max(200).optional().describe('返回条数上限，默认 50，最大 200'),
    },
  },
  due_list: {
    description: '到期/传代提醒：返回临近到期或已逾期的菌株列表',
    shape: {},
  },
  create_sample: {
    description: '新增样品（FTA 卡）；genotype 为逗号分隔多值。写操作，务必先与用户确认',
    shape: {
      sample_no: z.string().describe('样品编号（必填，唯一，如 FTA-2026-0001）'),
      country: z.string().optional().describe('国别'),
      host: z.string().optional().describe('寄主，如 马铃薯、番茄'),
      variety: z.string().optional().describe('品种'),
      sampler: z.string().optional().describe('采集人'),
      collect_year: z.string().optional().describe('采集年份，如 2025'),
      genotype: z.string().optional().describe('基因型（逗号分隔多值，如 “US-23,US-8”；伪值 Failed=检测失败，存疑=结果存疑，chk=对照）'),
      result_status: z.string().optional().describe('结果状态：未结果/成功/Failed/存疑/对照'),
      latitude: z.number().optional().describe('纬度'),
      longitude: z.number().optional().describe('经度'),
    },
  },
  print_labels: {
    description: '提交标签打印任务（items:[{id,code}]）。写操作，务必先与用户确认',
    shape: {
      items: z.array(z.object({
        id: z.string().describe('样品/对象 ID'),
        code: z.string().describe('标签编码（打印内容）'),
      })).min(1).describe('打印条目列表，至少 1 条'),
    },
  },
  import_results: {
    description: '按样品号批量回填基因型/结果（admin）；rows 为数据行，mapping 指定列含义 {key,genotype,date}。批量迁移，务必先与用户确认',
    shape: {
      rows: z.array(z.record(z.string())).min(1).describe('数据行数组（每条为 列名→值 对象）'),
      mapping: z.object({
        key: z.string().describe('样品号所在列名'),
        genotype: z.string().describe('基因型所在列名（逗号分隔多值）'),
        date: z.string().optional().describe('测序日期所在列名（可选）'),
      }).describe('列映射：哪一列是样品号、基因型、日期'),
    },
  },
};

// 启动时拉取当前令牌作用域（服务端按角色返回可见工具）；401/网络异常给出中文提示
async function scopedToolNames() {
  if (!PLB_TOKEN) {
    throw new Error('未配置 PLB_TOKEN：请到 CCCAP「系统设置 → AI 接入」创建令牌，并写入环境变量 PLB_TOKEN');
  }
  let res;
  try {
    res = await httpRequest(`${PLB_URL}/api/ai/tools`, {
      headers: { Authorization: `Bearer ${PLB_TOKEN}` },
    });
  } catch (e) {
    throw new Error(`无法连接 CCCAP 服务器 ${PLB_URL}（${e.code || e.message}）。请确认服务已启动、PLB_URL/PLB_CA_CERT 正确`);
  }
  if (res.status === 401) {
    throw new Error('令牌无效或已被吊销（401）。请到「系统设置 → AI 接入」重新创建令牌并更新 PLB_TOKEN');
  }
  if (!res.ok) {
    throw new Error(`获取工具作用域失败 (${res.status}): ${(res.text || '').slice(0, 300)}`);
  }
  const json = JSON.parse(res.text);
  return (json.tools || []).map((t) => t.name);
}

// ---- 启动：缺少令牌或获取作用域失败时，给出清晰的中文错误并退出（不抛堆栈） ----
if (!PLB_TOKEN) {
  console.error('[CCCAP MCP] 启动失败：未配置 PLB_TOKEN。');
  console.error('请到 CCCAP「系统设置 → AI 接入」创建令牌，并在 MCP 配置的 env 中设置 PLB_TOKEN（以及 PLB_URL）。');
  process.exit(1);
}

let scopedNames;
try {
  scopedNames = await scopedToolNames();
} catch (e) {
  console.error(`[CCCAP MCP] 启动失败：${e.message}`);
  process.exit(1);
}

const server = new McpServer({ name: 'cccap-plb', version: '1.0.0' });

let registered = 0;
let skipped = 0;
for (const [name, def] of Object.entries(TOOL_DEFS)) {
  if (!scopedNames.includes(name)) {
    console.error(`[CCCAP MCP] 跳过工具 ${name}（当前令牌无此权限）`);
    skipped++;
    continue;
  }
  server.tool(name, def.description, def.shape, async (args) => {
    return toResult(await invokeTool(name, args || {}));
  });
  registered++;
}

// 启动 stdio 传输
const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`CCCAP MCP Server 已启动 → ${PLB_URL}（注册工具 ${registered} 个，跳过 ${skipped} 个）`);
