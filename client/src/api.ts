const TOKEN_KEY = 'plb_token';
export function getToken() { return localStorage.getItem(TOKEN_KEY) || ''; }
export function setToken(t: string) { localStorage.setItem(TOKEN_KEY, t); }
export function clearToken() { localStorage.removeItem(TOKEN_KEY); }

export async function api<T = any>(path: string, opts: RequestInit = {}): Promise<T> {
  const res = await fetch(path, {
    ...opts,
    headers: { ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...(getToken() ? { Authorization: `Bearer ${getToken()}` } : {}), ...(opts.headers || {}) },
  });
  if (res.status === 401) { clearToken(); location.hash = '#/login'; throw new Error('未登录'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    // v1.30.2：错误体挂到 Error.body（并带 status），让 409「部分成功」类响应
    // （如批量录入满盒：processedIds/unplaced）能被调用方解析，而不是只剩一句 message。
    const err = new Error(data.error || `请求失败 ${res.status}`) as Error & { body?: unknown; status?: number };
    err.body = data;
    err.status = res.status;
    throw err;
  }
  return data;
}

export function qs(obj: Record<string, any>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== null && v !== '') p.append(k, String(v));
  const s = p.toString();
  return s ? '?' + s : '';
}

// 带鉴权下载文件（如 Excel 导出）：从 Content-Disposition 取文件名并触发浏览器下载
export async function downloadFile(path: string) {
  const res = await fetch(path, { headers: getToken() ? { Authorization: `Bearer ${getToken()}` } : {} });
  if (!res.ok) {
    let m = '导出失败';
    try { m = (await res.json()).error || m; } catch { /* 非 JSON 错误体，沿用默认文案 */ }
    throw new Error(m);
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const cd = res.headers.get('Content-Disposition') || '';
  const mStar = /filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(cd);
  let name = '';
  if (mStar) {
    try { name = decodeURIComponent(mStar[1].trim().replace(/^"|"$/g, '')); } catch { name = mStar[1]; }
  }
  if (!name) name = (/filename="?([^";\r\n]+)"?/i.exec(cd) || [])[1] || 'export.xlsx';
  const a = document.createElement('a');
  a.href = url; a.download = name; a.click();
  URL.revokeObjectURL(url);
}
