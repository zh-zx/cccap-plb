import path from 'path';

// 禁止直接上传或经 /open 执行的常见可执行/脚本/快捷方式扩展名（防 RCE）。
export const DANGEROUS_EXTS = new Set([
  'exe', 'bat', 'cmd', 'com', 'msi', 'msp', 'ps1', 'psm1', 'psd1',
  'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta', 'scr', 'pif',
  'cpl', 'lnk', 'url', 'reg', 'dll', 'sys', 'drv', 'ocx', 'sh',
  'bash', 'zsh', 'jar', 'inf', 'scf', 'application', 'gadget', 'msc',
]);

export function isDangerousExt(nameOrExt) {
  const s = String(nameOrExt || '').trim().toLowerCase();
  if (!s) return false;
  const ext = s.includes('.') ? path.extname(s).slice(1) : s;
  return DANGEROUS_EXTS.has(ext);
}

// 校验并归一上传扩展名：拒绝可执行/脚本类型及含非法字符的后缀。
export function sanitizeUploadExt(filename) {
  const base = path.basename(String(filename || ''));
  const ext = path.extname(base).toLowerCase();
  if (!ext) return '';
  if (DANGEROUS_EXTS.has(ext.slice(1))) {
    const e = new Error('安全限制：不允许上传可执行文件或脚本（如 .exe/.bat/.cmd/.ps1/.js）');
    e.statusCode = 400;
    throw e;
  }
  if (!/^\.[a-z0-9]{1,12}$/.test(ext)) {
    const e = new Error('文件扩展名不合法');
    e.statusCode = 400;
    throw e;
  }
  return ext;
}

// 流式按上限读入 multipart 文件，避免在全局 500MB multipart 上限下把超大请求整块缓冲进内存。
export async function readPartWithLimit(part, maxBytes) {
  const chunks = [];
  let total = 0;
  let exceeded = false;
  for await (const chunk of part.file) {
    if (exceeded) continue; // 排空剩余流但不累积进内存
    total += chunk.length;
    if (total > maxBytes) {
      exceeded = true;
      chunks.length = 0;
      continue;
    }
    chunks.push(chunk);
  }
  if (exceeded) {
    const e = new Error('FILE_TOO_LARGE');
    e.code = 'FILE_TOO_LARGE';
    e.statusCode = 413;
    throw e;
  }
  if (part.file.truncated) {
    const e = new Error('FILE_TRUNCATED');
    e.code = 'FILE_TRUNCATED';
    e.statusCode = 413;
    throw e;
  }
  return Buffer.concat(chunks, total);
}
