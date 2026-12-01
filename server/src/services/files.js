import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';

// 文件库（C 阶段）核心：纯文件系统逻辑。routes 只做鉴权/库操作，这里不做任何 SQL。

const isWin = process.platform === 'win32';
// FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS(0x400000) | FILE_ATTRIBUTE_OFFLINE(0x1000)
// —— OneDrive「云占位」标记：读属性不触发下载，读内容会把整个文件 hydrate 回本地。
const CLOUD_MASK = 0x400000 | 0x1000;

// 打开文件/文件夹的唯一出口。routes 经此调用，测试可替换 recorder 断言命令参数。
// 注意：explorer.exe 即便成功也常回退出码 1（Windows 怪癖），只有「进程没起来」才算失败。
export const launcher = {
  run(cmd, args, opts = {}) {
    return new Promise((resolve, reject) => {
      execFile(cmd, args, { timeout: 15000, ...opts }, (err) => {
        if (!err) return resolve();
        if (err.code === 'ENOENT' || err.code === 'EACCES') return reject(err);
        if (String(cmd).toLowerCase().includes('explorer') && typeof err.code === 'number') return resolve();
        reject(err);
      });
    });
  },
};

// rel_path 校验 + 拼接 + 越界复核（最终防线）：
// ① 拒绝绝对路径（盘符 / / 开头）与控制字符；② 拒绝 .. 穿越段；
// ③ join 后 path.resolve 再校验仍未越出根目录；④ 存在时用 realpathSync 校验不通过 symlink/junction 越界。
// rel 统一正斜杠返回（存库与展示用原样小写化不做、大小写不动）。
export function resolveEntryPath(rootPath, relPath) {
  const rel = String(relPath ?? '').replace(/\\/g, '/').trim();
  if (!rel) { const e = new Error('相对路径不能为空'); e.statusCode = 400; throw e; }
  if (/[\0\r\n]/.test(rel)) { const e = new Error('非法路径：包含控制字符'); e.statusCode = 400; throw e; }
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel) || rel.split('/').includes('..')) {
    const e = new Error('非法路径：不允许绝对路径或 .. 穿越'); e.statusCode = 400; throw e;
  }
  const base = path.resolve(rootPath);
  const full = path.resolve(base, rel);
  if (full !== base && !full.startsWith(base + path.sep)) {
    const e = new Error('路径越出库根目录'); e.statusCode = 400; throw e;
  }
  let realBase = base;
  try { realBase = fs.realpathSync(base); } catch { /* 根目录暂不存在时交由调用方处理 */ }
  try {
    const realFull = fs.realpathSync(full);
    if (realFull !== realBase && !realFull.startsWith(realBase + path.sep)) {
      const e = new Error('路径越出库根目录（禁止符号链接越界）'); e.statusCode = 400; throw e;
    }
  } catch (err) {
    if (err?.statusCode === 400) throw err;
    // 目标不存在时，逐级校验其已存在的祖先目录不经由符号链接逃出根目录
    let anc = path.dirname(full);
    while (anc && anc !== base && anc.startsWith(base + path.sep)) {
      try {
        const realAnc = fs.realpathSync(anc);
        if (realAnc !== realBase && !realAnc.startsWith(realBase + path.sep)) {
          const e = new Error('路径越出库根目录（禁止符号链接越界）'); e.statusCode = 400; throw e;
        }
        break;
      } catch (ae) {
        if (ae?.statusCode === 400) throw ae;
        anc = path.dirname(anc);
      }
    }
  }
  return { full, rel };
}

// 扫描 = 瞬间快照（不做实时 watch，Windows 网络盘 inotify 不可靠，借鉴 Paperless-ngx）：
// 递归遍历；junction/symlink 一律不跟随（Dirent 层 isSymbolicLink 即为真，防环）；
// 滤 $RECYCLE.BIN、System Volume Information、desktop.ini、~$ Office 锁文件、.tmp/.crdownload/.part 半写文件；
// 每文件连续两次 stat，size/mtime 变了说明仍在写入 → 本轮跳过（下次扫描再收）。
const SKIP_DIRS = new Set(['$RECYCLE.BIN', 'System Volume Information']);
const SKIP_FILES = new Set(['desktop.ini']);
const SKIP_EXT = new Set(['tmp', 'crdownload', 'part']);

export function walkSnapshot(baseDir, startRel = '') {
  const rows = [];
  const walk = (absDir, relDir) => {
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { return; }
    for (const d of entries) {
      if (d.isSymbolicLink()) continue; // junction/symlink：不跟随、不登记
      const name = d.name;
      const rel = relDir ? `${relDir}/${name}` : name;
      if (d.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        walk(path.join(absDir, name), rel);
        continue;
      }
      if (!d.isFile()) continue;
      if (SKIP_FILES.has(name) || name.startsWith('~$')) continue;
      const ext = path.extname(name).slice(1).toLowerCase();
      if (SKIP_EXT.has(ext)) continue;
      const abs = path.join(absDir, name);
      let s1, s2;
      try { s1 = fs.statSync(abs); s2 = fs.statSync(abs); } catch { continue; }
      if (s1.size !== s2.size || s1.mtimeMs !== s2.mtimeMs) continue; // 半写文件
      rows.push({ rel_path: rel, name, ext: ext || null, size: s1.size, mtime: s1.mtime.toISOString() });
    }
  };
  walk(baseDir, startRel);
  return rows;
}

// 分类推断（规格 §3.3）：目录名优先、扩展名兜底。dictItems 来自 file_category 字典（{code, title_zh}）。
// 目录名：rel_path 各级目录段自深向浅与 code / code+s（复数目录）/ title_zh 比对（不分大小写），
//   或段（≥3 字符）是 code 的子串（覆盖 ppt→meeting_ppt 这类）；命中即返回该 code。
// 扩展名：EXT_CATEGORY 固定映射兜底（对齐种子字典）；映射结果不在当前字典里则放弃（admin 改过字典就不硬塞旧 code），
//   全部落空返回 null＝未分类，不硬猜「other」。
const EXT_CATEGORY = {
  ppt: 'meeting_ppt', pptx: 'meeting_ppt', pptm: 'meeting_ppt',
  doc: 'protocol', docx: 'protocol', md: 'protocol', txt: 'protocol',
  pdf: 'literature',
  xls: 'report', xlsx: 'report', csv: 'report',
};

export function inferCategory(relPath, dictItems) {
  const items = Array.isArray(dictItems) ? dictItems : [];
  const rel = String(relPath ?? '').replace(/\\/g, '/');
  const segs = rel.split('/').slice(0, -1);
  for (let i = segs.length - 1; i >= 0; i--) {
    const seg = segs[i].trim().toLowerCase();
    if (!seg) continue;
    const hit = items.find((d) => {
      const code = String(d.code || '').toLowerCase();
      return seg === code || seg === `${code}s` || seg === String(d.title_zh || '')
        || (seg.length >= 3 && code.includes(seg));
    });
    if (hit) return hit.code;
  }
  const dot = rel.lastIndexOf('.');
  const ext = dot >= 0 ? rel.slice(dot + 1).toLowerCase() : '';
  const mapped = EXT_CATEGORY[ext];
  if (!mapped) return null;
  return items.some((d) => d.code === mapped) ? mapped : null;
}

// 云占位批量检测（仅 Windows）：单次 PowerShell 进程 + 临时文件往返（绕开控制台 stdin 编码坑），
// [IO.File]::GetAttributes 只读目录项属性，不会触发 OneDrive hydrate。非 Windows 或任何失败 → 全 0 降级。
const psQuote = (s) => String(s).replace(/'/g, "''");
let psPath = null;
export async function readCloudFlags(absPaths) {
  if (!isWin || !absPaths.length) return absPaths.map(() => 0);
  if (!psPath) {
    psPath = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    if (!fs.existsSync(psPath)) return absPaths.map(() => 0);
  }
  const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const inF = path.join(os.tmpdir(), `plb-attrs-${tag}-in.txt`);
  const outF = path.join(os.tmpdir(), `plb-attrs-${tag}-out.txt`);
  const script = `$enc=[System.Text.Encoding]::UTF8
$lines=[System.IO.File]::ReadAllLines('${psQuote(inF)}',$enc)
$res=New-Object System.Collections.Generic.List[string]
foreach($l in $lines){ if($l -eq ''){ $res.Add('0'); continue }; try{ $res.Add([int][System.IO.File]::GetAttributes($l)) }catch{ $res.Add('0') } }
[System.IO.File]::WriteAllLines('${psQuote(outF)}',$res,$enc)`;
  try {
    fs.writeFileSync(inF, absPaths.join('\n'), 'utf8');
    await new Promise((resolve, reject) =>
      execFile(psPath, ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 60000 }, (err) => (err ? reject(err) : resolve())));
    const raw = fs.readFileSync(outF, 'utf8').replace(/^\uFEFF/, '');
    const vals = raw.split(/\r?\n/).filter((s) => s !== '').map(Number);
    return absPaths.map((_, i) => (((vals[i] || 0) & CLOUD_MASK) ? 1 : 0));
  } catch {
    return absPaths.map(() => 0);
  } finally {
    try { fs.rmSync(inF, { force: true }); fs.rmSync(outF, { force: true }); } catch { /* 清理失败忽略 */ }
  }
}
