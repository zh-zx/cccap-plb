import selfsigned from 'selfsigned';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CERT_DIR = path.join(__dirname, '../../data/certs');
const CERT_VALID_DAYS = 398; // 符合 Apple iOS 13+ / Chrome / Safari 最长 398 天 TLS 证书规范
const RENEW_BEFORE_MS = 30 * 86400000;
const VIRTUAL_IFACE_RE = /vEthernet|WSL|Docker|VMware|VirtualBox|Tailscale|ZeroTier|Hyper-V|Loopback|utun|tun\d|tap\d|br-|virbr/i;

function isCertReusable(certPem, expectedIp = '') {
  try {
    const x509 = new crypto.X509Certificate(certPem);
    const expMs = Date.parse(x509.validTo);
    if (!Number.isFinite(expMs) || expMs - Date.now() < RENEW_BEFORE_MS) return false;
    // 旧版无 SAN 的证书需要升级一次，以便现代浏览器/Node HTTPS 严格校验通过
    const san = String(x509.subjectAltName || '');
    if (!san) return false;
    // 主机局域网 DHCP 换 IP 后，旧证书 SAN 不再匹配当前访问地址 → 自动续签
    if (expectedIp && /^\d+\.\d+\.\d+\.\d+$/.test(expectedIp)) {
      const entries = san.split(',').map(s => s.trim());
      if (!entries.includes(`IP Address:${expectedIp}`)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

// 取最可能是真实局域网网卡的 IPv4（跳过虚拟网卡），支持 PLB_LAN_IP 显式覆盖；找不到时回退任意非内环 IPv4 或 127.0.0.1。
export function lanIp() {
  const override = String(process.env.PLB_LAN_IP || '').trim();
  if (override) return override;
  const ifaces = os.networkInterfaces();
  let fallback = null;
  for (const name of Object.keys(ifaces)) {
    const isVirtual = VIRTUAL_IFACE_RE.test(name);
    for (const ni of ifaces[name] || []) {
      if (ni.family !== 'IPv4' || ni.internal) continue;
      if (!isVirtual) return ni.address;
      if (!fallback) fallback = ni.address;
    }
  }
  return fallback || '127.0.0.1';
}

// 自签名证书：用于局域网内手机扫码（摄像头 getUserMedia 需要 HTTPS 安全上下文）及内网加密通信。
// 首次调用生成含 SAN（localhost / 127.0.0.1 / 局域网 IP）的 398 天证书并落盘；剩余 <30 天、局域网 IP 变化或设 PLB_REGEN_CERT=1 时自动续签。
export async function ensureCerts({ certDir = DEFAULT_CERT_DIR, forceRegen = false } = {}) {
  const keyFile = path.join(certDir, 'plb-key.pem');
  const certFile = path.join(certDir, 'plb-cert.pem');
  const shouldRegen = forceRegen || process.env.PLB_REGEN_CERT === '1';
  const ip = lanIp();

  if (!shouldRegen) {
    try {
      if (fs.existsSync(keyFile) && fs.existsSync(certFile)) {
        const key = fs.readFileSync(keyFile);
        const cert = fs.readFileSync(certFile);
        if (isCertReusable(cert, ip)) return { key, cert };
        console.log(`[tls] 现有证书临近过期、缺少 SAN 或局域网 IP(${ip}) 已变更，正在自动续签…`);
      }
    } catch (e) { console.warn('[tls] 读取已有证书失败，将重新生成：', e.message); }
  }

  const ips = [...new Set(['127.0.0.1', ...(ip && /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? [ip] : [])])];
  const altNames = [
    { type: 2, value: 'localhost' },
    ...ips.map(addr => ({ type: 7, ip: addr })),
  ];
  const pems = await selfsigned.generate(
    [{ name: 'commonName', value: 'CCCAP-PLB' }],
    {
      keySize: 2048,
      algorithm: 'sha256',
      notAfterDate: new Date(Date.now() + CERT_VALID_DAYS * 86400000),
      extensions: [{ name: 'subjectAltName', altNames }],
    },
  );
  fs.mkdirSync(certDir, { recursive: true });
  fs.writeFileSync(keyFile, pems.private, { mode: 0o600 });
  fs.writeFileSync(certFile, pems.cert);
  console.log(`[tls] 已生成自签名证书（${CERT_VALID_DAYS} 天，SAN: localhost / ${ips.join(' / ')}）：${certDir}`);
  return { key: pems.private, cert: pems.cert };
}
