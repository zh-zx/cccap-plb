#!/usr/bin/env node
/**
 * CCCAP-PLB 无人值守巡检看门狗（零外部依赖，支持 Windows 计划任务 / cron 定时调用）
 *
 * 环境变量：
 *   PLB_URL                   服务地址（默认 http://127.0.0.1:7801）
 *   PLB_CA_CERT               自签名 HTTPS 证书路径（如 server/data/certs/plb-cert.pem）
 *   PLB_TLS_INSECURE          设为 1 时忽略自签名证书校验（仅建议内网）
 *   PLB_WATCHDOG_DEEP         设为 1 时请求 /api/health?deep=1（执行 PRAGMA quick_check 与磁盘空间检查）
 *   PLB_MAX_BACKUP_AGE_HOURS  备份最久允许间隔小时数（默认 26；设 0 关闭检查）
 *   PLB_REQUIRE_BACKUP        设为 1 时若从未产生备份也告警
 *   PLB_MIN_DISK_FREE_MB      最小可用磁盘 MB（默认 500；仅 deep 模式生效）
 *   PLB_ALERT_WEBHOOK         告警 Webhook URL（兼容飞书 / 企业微信 / 钉钉自定义机器人）
 *
 * 退出码：0 健康；1 发现异常（已输出原因并按需推送 Webhook）。
 */
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = (process.env.PLB_URL || 'http://127.0.0.1:7801').replace(/\/+$/, '');
const DEEP = process.env.PLB_WATCHDOG_DEEP === '1';
const MAX_BACKUP_AGE = Number(process.env.PLB_MAX_BACKUP_AGE_HOURS ?? 26);
const REQUIRE_BACKUP = process.env.PLB_REQUIRE_BACKUP === '1';
const MIN_DISK_MB = Number(process.env.PLB_MIN_DISK_FREE_MB ?? 500);
const WEBHOOK = (process.env.PLB_ALERT_WEBHOOK || '').trim();
const TLS_INSECURE = process.env.PLB_TLS_INSECURE === '1';

function resolveCaCert() {
  if (process.env.PLB_CA_CERT) return process.env.PLB_CA_CERT;
  if (/^https:\/\//i.test(BASE)) {
    const fallback = path.resolve(__dirname, '../server/data/certs/plb-cert.pem');
    if (fs.existsSync(fallback)) return fallback;
  }
  return '';
}

function request(fullUrl, { method = 'GET', headers = {}, body = null, caPath = '', insecure = false } = {}) {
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
      if (insecure) opts.rejectUnauthorized = false;
      else if (caPath) opts.ca = fs.readFileSync(caPath);
    }
    const payload = body == null ? null : (typeof body === 'string' ? body : JSON.stringify(body));
    if (payload !== null) opts.headers['Content-Length'] = Buffer.byteLength(payload);
    const req = mod.request(opts, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode || 0, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.setTimeout(15000, () => req.destroy(new Error('健康检查超时 (15s)')));
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function sendWebhook(text) {
  if (!WEBHOOK) return;
  try {
    // 同时提供 msg_type/content（飞书）与 msgtype/text（企微/钉钉）字段，主流群机器人均可直接识别
    const body = {
      msg_type: 'text',
      msgtype: 'text',
      content: { text },
      text: { content: text },
    };
    await request(WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
  } catch (e) {
    console.error('[watchdog] Webhook 推送失败：', e.message);
  }
}

async function run() {
  const url = `${BASE}/api/health${DEEP ? '?deep=1' : ''}`;
  const issues = [];
  let data = null;

  try {
    const res = await request(url, { caPath: resolveCaCert(), insecure: TLS_INSECURE });
    try { data = JSON.parse(res.text); } catch { data = null; }
    if (res.status !== 200) issues.push(`HTTP 状态异常 (${res.status})`);
    if (!data || !data.ok) issues.push(`服务健康状态 ok=false${data?.integrity_detail ? ` (${data.integrity_detail})` : ''}`);
    if (data && data.db_ok === false) issues.push('数据库读探针失败 (db_ok=false)');
    if (DEEP && data && data.integrity_ok === false) issues.push(`SQLite 完整性异常：${data.integrity_detail || 'unknown'}`);
    if (data && Number.isFinite(MAX_BACKUP_AGE) && MAX_BACKUP_AGE > 0) {
      if (data.last_backup_age_hours == null) {
        if (REQUIRE_BACKUP) issues.push('未检测到任何自动备份文件');
      } else if (data.last_backup_age_hours > MAX_BACKUP_AGE) {
        issues.push(`最新备份已超期：${data.last_backup_age_hours} 小时前（阈值 ${MAX_BACKUP_AGE}h）`);
      }
    }
    if (data && data.mirror_configured && data.mirror_ok === false) {
      issues.push(`异地镜像备份失败：${data.mirror_error || '请检查目标磁盘/NAS 是否在线'}`);
    }
    if (DEEP && data && typeof data.disk_free_mb === 'number' && Number.isFinite(MIN_DISK_MB) && data.disk_free_mb < MIN_DISK_MB) {
      issues.push(`磁盘剩余空间不足：${data.disk_free_mb} MB（阈值 ${MIN_DISK_MB} MB）`);
    }
  } catch (e) {
    issues.push(`无法连接服务 ${url}：${e.message}`);
  }

  if (issues.length === 0) {
    const extra = [
      `db_ok=${data.db_ok}`,
      `backup_age=${data.last_backup_age_hours ?? 'none'}h`,
      `agents=${data.print_agents_online ?? 0}`,
      ...(typeof data.disk_free_mb === 'number' ? [`disk_free=${data.disk_free_mb}MB`] : []),
    ].join(' ');
    console.log(`[watchdog] OK ${BASE} (${extra})`);
    process.exit(0);
  }

  const msg = `[CCCAP-PLB 巡检告警] ${new Date().toLocaleString()}\n地址：${BASE}\n问题：\n- ${issues.join('\n- ')}`;
  console.error(msg);
  await sendWebhook(msg);
  process.exit(1);
}

await run();
