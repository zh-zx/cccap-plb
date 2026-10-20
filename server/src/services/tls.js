import selfsigned from 'selfsigned';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CERT_DIR = path.join(__dirname, '../../data/certs');
const KEY_FILE = path.join(CERT_DIR, 'plb-key.pem');
const CERT_FILE = path.join(CERT_DIR, 'plb-cert.pem');

// 自签名证书：仅用于局域网内手机访问（HTTP 下摄像头 getUserMedia 不可用，必须安全上下文）。
// 首次调用生成并落盘（server/data/certs/，已在 .gitignore 的 data/ 内），之后复用同一份。
// 注意：selfsigned v5 的 generate 为异步，且用 notAfterDate（不支持 days）；此处按 3650 天有效期生成。
export async function ensureCerts() {
  try {
    if (fs.existsSync(KEY_FILE) && fs.existsSync(CERT_FILE)) {
      return { key: fs.readFileSync(KEY_FILE), cert: fs.readFileSync(CERT_FILE) };
    }
  } catch (e) { console.warn('[tls] 读取已有证书失败，将重新生成：', e.message); }
  const pems = await selfsigned.generate(
    [{ name: 'commonName', value: 'CCCAP-PLB' }],
    { keySize: 2048, notAfterDate: new Date(Date.now() + 3650 * 86400000) },
  );
  fs.mkdirSync(CERT_DIR, { recursive: true });
  fs.writeFileSync(KEY_FILE, pems.private);
  fs.writeFileSync(CERT_FILE, pems.cert);
  console.log(`[tls] 已生成自签名证书：${CERT_DIR}`);
  return { key: pems.private, cert: pems.cert };
}

// 取第一个非内部 IPv4（局域网地址），供手机扫码访问；找不到时回退 127.0.0.1。
export function lanIp() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const ni of ifaces[name] || []) {
      if (ni.family === 'IPv4' && !ni.internal) return ni.address;
    }
  }
  return '127.0.0.1';
}
