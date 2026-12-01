#!/usr/bin/env node
/**
 * cccap-plb CLI — CCCAP 晚疫病菌管理平台命令行（AI 网关瘦客户端）
 *
 * 与 MCP Server / REST 走同一条鉴权链路：同一个 /api/ai/invoke 网关、
 * 同一把作用域令牌、同一套角色（viewer < editor < admin）、同一份审计。
 * 服务端是最终裁决者，越权调用一律被拒绝——本 CLI 不做任何权限判断。
 *
 * 环境变量：
 *   PLB_URL    服务器地址（默认 http://localhost:7801）
 *   PLB_TOKEN  AI 令牌（在「系统设置 → AI 接入」创建）
 * 全局选项：--url <地址>  --token <令牌>（优先于环境变量）
 *
 * 仅使用 Node 内置模块（node:util / node:fs + 全局 fetch），要求 Node ≥ 18。
 */
import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';

const DEFAULT_URL = 'http://localhost:7801';

const USAGE = `cccap-plb — CCCAP 晚疫病菌管理平台命令行（AI 网关瘦客户端）

用法：plb <命令> [选项]

环境变量：
  PLB_URL          服务器地址（默认 http://localhost:7801）
  PLB_TOKEN        AI 令牌（在「系统设置 → AI 接入」创建；与网页端同权限、同审计）
  PLB_CA_CERT      自签名 HTTPS 证书路径（如 server/data/certs/plb-cert.pem）
  PLB_TLS_INSECURE 设为 1 时跳过自签名证书校验（仅建议受控内网临时调试）
  全局选项：       --url <地址>  --token <令牌>  --ca-cert <路径>（优先于环境变量）

命令（括号内为所需最低角色）：
  tools                         列出当前令牌可见的工具（viewer）
  stats                         总体统计：KPI / 国别 / 基因型 / 结果 / 年份 / 寄主（viewer）
  preservation-risk             保藏单点风险评估：无管 / 单管 / 单设备 / 跨设备安全（viewer）
  map-points [--bucket N]       地图点位；N=网格聚合边长，省略=原始点位（viewer）
  search-samples [--country 国别] [--result 结果] [--year 年份] [--q 关键词] [--limit N]
                                检索样品（viewer）
  search-isolates [--q 关键词] [--country 国别] [--limit N]
                                检索菌株（viewer）
  search-primers [--q 关键词] [--target 靶标] [--low-stock] [--limit N]
                                检索引物库存（viewer）
  due                           到期 / 传代提醒（viewer）
  create-sample --sample-no 编号 [--country 国别] [--host 寄主] [--variety 品种]
                [--sampler 采集人] [--year 年份] [--genotype 基因型] [--result 结果]
                [--lat 纬度] [--lng 经度]
                                新增样品（editor）
  print --ids "id=code,id=code" 提交标签打印任务（editor）
  import-results --file rows.json [--key 样品编号] [--genotype 基因型] [--date 测序日期]
                                按样品号批量回填结果；rows.json 为 JSON 数组，每行一个对象（admin）

示例：
  plb tools
  plb stats
  plb preservation-risk
  plb search-samples --country CN --limit 10
  plb search-primers --low-stock
  plb create-sample --sample-no CLI-1 --country CN --genotype "US_1"
  plb print --ids "id1=FTA-2026-0001,id2=FTA-2026-0002"
  plb import-results --file rows.json --key 样品编号 --genotype 基因型 --date 测序日期

输出：成功时打印格式化 JSON（stdout）；失败信息在 stderr。
退出码：0 成功；1 网关 / 调用失败；2 用法或令牌配置错误。
`;

/* ---------- 参数解析（一次解析全部选项；全局 --url/--token/--ca-cert 出现在任意位置均可） ---------- */
const OPTIONS = {
  url: { type: 'string' }, token: { type: 'string' }, 'ca-cert': { type: 'string' },
  help: { type: 'boolean' }, h: { type: 'boolean' },
  bucket: { type: 'string' },
  country: { type: 'string' }, result: { type: 'string' }, year: { type: 'string' },
  q: { type: 'string' }, limit: { type: 'string' },
  target: { type: 'string' }, 'low-stock': { type: 'boolean' },
  'sample-no': { type: 'string' }, host: { type: 'string' }, variety: { type: 'string' },
  sampler: { type: 'string' }, genotype: { type: 'string' }, lat: { type: 'string' }, lng: { type: 'string' },
  ids: { type: 'string' },
  file: { type: 'string' }, key: { type: 'string' }, date: { type: 'string' },
};

let parsed;
try {
  parsed = parseArgs({ args: process.argv.slice(2), options: OPTIONS, allowPositionals: true });
} catch (e) {
  console.error(`参数错误：${e.message}`);
  console.log(USAGE);
  process.exit(2);
}

const V = parsed.values;
const BASE = (V.url || process.env.PLB_URL || DEFAULT_URL).replace(/\/+$/, '');
const TOKEN = V.token || process.env.PLB_TOKEN || '';
const CA_CERT_PATH = V['ca-cert'] || process.env.PLB_CA_CERT || '';
const TLS_INSECURE = process.env.PLB_TLS_INSECURE === '1';

function printUsage(code) { console.log(USAGE); process.exit(code); }
function print(data) { console.log(JSON.stringify(data, null, 2)); }

/* ---------- HTTP(S) 客户端（原生支持自签名 CA 证书，零外部依赖） ---------- */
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
      if (TLS_INSECURE) opts.rejectUnauthorized = false;
      else if (CA_CERT_PATH) {
        try { opts.ca = readFileSync(CA_CERT_PATH); }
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

/* ---------- 网关调用 ---------- */
function requireToken() {
  if (!TOKEN) {
    console.error('未配置令牌：请设置环境变量 PLB_TOKEN（或传 --token <令牌>）。令牌在 CCCAP「系统设置 → AI 接入」创建。');
    process.exit(2);
  }
}

function gatewayError(res) {
  let hint = (res.text || '').slice(0, 300);
  try { const j = JSON.parse(res.text || ''); if (j && j.error) hint = j.error; } catch { /* 非 JSON 响应用原文 */ }
  return `网关错误（HTTP ${res.status}）：${hint || '无响应内容'}`;
}

// 转发一次工具调用到 REST AI 网关；成功返回 body.data，失败按约定退出
async function invoke(tool, args = {}) {
  requireToken();
  let res;
  try {
    res = await httpRequest(`${BASE}/api/ai/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: { tool, args },
    });
  } catch (e) {
    console.error(`无法连接 CCCAP 服务器 ${BASE}：${e.message}`);
    process.exit(1);
  }
  if (!res.ok) { console.error(gatewayError(res)); process.exit(1); }
  let body = null;
  try { body = JSON.parse(res.text); } catch { body = null; }
  if (body && body.ok) return body.data;
  console.error(body && body.error ? body.error : '网关返回了无法解析的内容');
  process.exit(1);
}

function num(value, name) {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) { console.error(`--${name} 需要数字，收到：${value}`); process.exit(2); }
  return n;
}

/* ---------- 各命令 ---------- */
// tools 是另一形状（{role, tools}），不套 ok 信封
async function cmdTools() {
  requireToken();
  let res;
  try {
    res = await httpRequest(`${BASE}/api/ai/tools`, { headers: { Authorization: `Bearer ${TOKEN}` } });
  } catch (e) {
    console.error(`无法连接 CCCAP 服务器 ${BASE}：${e.message}`);
    process.exit(1);
  }
  if (!res.ok) { console.error(gatewayError(res)); process.exit(1); }
  let data = null;
  try { data = JSON.parse(res.text); } catch { data = null; }
  if (!data) { console.error('网关返回了无法解析的内容'); process.exit(1); }
  print({ role: data.role, tools: data.tools || [] });
}

async function cmdCreateSample() {
  const sample_no = V['sample-no'];
  if (!sample_no) { console.error('缺少 --sample-no 参数（样品编号必填）。用 plb --help 查看用法。'); process.exit(2); }
  print(await invoke('create_sample', {
    sample_no,
    country: V.country,
    host: V.host,
    variety: V.variety,
    sampler: V.sampler,
    collect_year: V.year,
    genotype: V.genotype,
    result_status: V.result,
    latitude: num(V.lat, 'lat'),
    longitude: num(V.lng, 'lng'),
  }));
}

function parseItems(ids) {
  if (!ids) { console.error('缺少 --ids 参数，格式："id=code,id=code"（多组用逗号分隔）。'); process.exit(2); }
  const items = [];
  for (const seg of ids.split(',')) {
    const s = seg.trim();
    if (!s) continue;
    const eq = s.indexOf('=');
    if (eq <= 0 || eq === s.length - 1) { console.error(`无法解析 --ids 片段「${s}」，应形如 id=code`); process.exit(2); }
    items.push({ id: s.slice(0, eq).trim(), code: s.slice(eq + 1).trim() });
  }
  if (!items.length) { console.error('--ids 为空'); process.exit(2); }
  return items;
}

async function cmdImportResults() {
  if (!V.file) { console.error('缺少 --file 参数（rows.json，JSON 数组）。用 plb --help 查看用法。'); process.exit(2); }
  let rows;
  try {
    rows = JSON.parse(readFileSync(V.file, 'utf8'));
  } catch (e) {
    console.error(`读取文件失败：${e.message}`);
    process.exit(1);
  }
  if (!Array.isArray(rows)) { console.error('文件内容必须是 JSON 数组（每个元素一行结果对象）'); process.exit(1); }
  const mapping = { key: V.key || '样品编号', genotype: V.genotype || '基因型', date: V.date || '测序日期' };
  print(await invoke('import_results', { rows, mapping }));
}

const COMMANDS = {
  tools: cmdTools,
  stats: async () => print(await invoke('stats_summary', {})),
  'preservation-risk': async () => print(await invoke('preservation_risk', {})),
  'map-points': async () => print(await invoke('map_points', { bucket: num(V.bucket, 'bucket') })),
  'search-samples': async () => print(await invoke('search_samples', {
    country: V.country, result_status: V.result, collect_year: V.year, q: V.q, limit: num(V.limit, 'limit'),
  })),
  'search-isolates': async () => print(await invoke('search_isolates', {
    q: V.q, country: V.country, limit: num(V.limit, 'limit'),
  })),
  'search-primers': async () => print(await invoke('search_primers', {
    q: V.q, target: V.target, low_stock: V['low-stock'] ? '1' : undefined, limit: num(V.limit, 'limit'),
  })),
  due: async () => print(await invoke('due_list', {})),
  'create-sample': cmdCreateSample,
  print: async () => print(await invoke('print_labels', { items: parseItems(V.ids) })),
  'import-results': cmdImportResults,
};

/* ---------- 分发 ---------- */
if (V.help || V.h) printUsage(0);

const cmd = parsed.positionals[0];
if (!cmd) printUsage(2);
const handler = COMMANDS[cmd];
if (!handler) { console.error(`未知命令：${cmd}`); printUsage(2); }

await handler();
