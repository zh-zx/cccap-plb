#!/usr/bin/env node
// 机器强制门禁：静态安全扫描 + 全量后端测试 + 前端类型检查与生产构建。
// 任何一项不通过即返回非零退出码，可作为本地提交前 / AI 修改后 / CI 强制卡点。
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawnSync } from 'child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STATIC_ONLY = process.argv.includes('--static-only');

function walkFiles(dir, exts) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name === '.git') continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(full, exts));
    else if (!exts || exts.includes(path.extname(ent.name).toLowerCase())) out.push(full);
  }
  return out;
}

function rel(p) {
  return path.relative(ROOT, p).replace(/\\/g, '/');
}

function runStaticGates() {
  const failures = [];
  const check = (files, regex, msg) => {
    for (const f of files) {
      const content = fs.readFileSync(f, 'utf8');
      const lines = content.split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (regex.test(line)) failures.push(`${rel(f)}:${idx + 1} — ${msg}`);
      });
    }
  };

  const serverSrc = walkFiles(path.join(ROOT, 'server/src'), ['.js']);
  const clientSrc = walkFiles(path.join(ROOT, 'client/src'), ['.ts', '.tsx', '.js', '.jsx']);
  const agentFiles = walkFiles(path.join(ROOT, 'print-agent'), ['.js', '.html']);
  const rootBats = fs.readdirSync(ROOT).filter((f) => f.toLowerCase().endsWith('.bat')).map((f) => path.join(ROOT, f));

  // 1) 禁止 dangerouslySetInnerHTML / innerHTML 注入
  check(clientSrc, /dangerouslySetInnerHTML|\.innerHTML\s*[+=]/, '禁止使用 dangerouslySetInnerHTML 或 innerHTML');
  check(agentFiles, /\.innerHTML\s*[+=]/, 'print-agent 禁止使用 innerHTML（改用 textContent）');

  // 2) 禁止 Electron 危险配置与 executeJavaScript 字符串拼接
  check(agentFiles, /nodeIntegration\s*:\s*true/, 'print-agent 禁止开启 nodeIntegration: true');
  check(agentFiles, /executeJavaScript\s*\(/, 'print-agent 禁止使用 executeJavaScript（改用 preload IPC）');

  // 3) 所有带 srcDoc 的 <iframe> 必须显式带 sandbox 属性
  for (const f of clientSrc) {
    const content = fs.readFileSync(f, 'utf8');
    const matches = content.matchAll(/<iframe\b[^>]*>/gs);
    for (const m of matches) {
      const tag = m[0];
      if (/srcDoc\s*=/.test(tag) && !/\bsandbox\s*=/.test(tag)) {
        const lineNo = content.slice(0, m.index).split(/\r?\n/).length;
        failures.push(`${rel(f)}:${lineNo} — <iframe srcDoc=...> 缺少 sandbox 属性`);
      }
    }
  }

  // 4) 禁止后端通过 cmd /c start 触发 Windows shell 元字符解释
  check(serverSrc, /launcher\.run\s*\(\s*['"]cmd['"]|execFile\s*\(\s*['"]cmd['"]/, '禁止调用 cmd /c start（存在 shell 元字符注入风险）');

  // 5) 禁止 SQL LIMIT/OFFSET 直接绑定未经 clampLimit 校验的 +limit/+offset
  check(serverSrc, /LIMIT\s+\?.*\+limit|OFFSET\s+\?.*\+offset/, '禁止将 +limit/+offset 直接传入 SQL（须使用 clampLimit/clampOffset）');

  // 6) 禁止防火墙脚本对公用网络 profile=any 放行端口
  check(rootBats, /profile=any/i, '防火墙脚本禁止使用 profile=any（仅允许 private,domain）');

  // 7) 禁止在源码中硬编码个人路径
  check([...serverSrc, ...clientSrc], /Users\\zhang|OneDrive - CGIAR/i, '源码中禁止保留个人本机路径');

  // 8) 辅助脚本语法检查（watchdog / cli / mcp-server / print-agent）
  const auxScripts = [
    path.join(ROOT, 'scripts/watchdog.mjs'),
    path.join(ROOT, 'cli/src/index.js'),
    path.join(ROOT, 'mcp-server/src/index.js'),
    path.join(ROOT, 'print-agent/main.js'),
  ];
  for (const s of auxScripts) {
    if (!fs.existsSync(s)) continue;
    const chk = spawnSync(process.execPath, ['--check', s], { encoding: 'utf8' });
    if (chk.status !== 0) failures.push(`${rel(s)} — 语法检查失败：${(chk.stderr || '').trim().split('\n')[0]}`);
  }

  /* ---------- UI 风格守卫（不可回潮，见 docs/specs/ui-design-constitution.md） ---------- */
  const pageFiles = walkFiles(path.join(ROOT, 'client/src/pages'), ['.ts', '.tsx']);
  const compFiles = walkFiles(path.join(ROOT, 'client/src/components'), ['.ts', '.tsx']);
  const allCss = walkFiles(path.join(ROOT, 'client/src'), ['.css']);

  // 9) CSS 禁止 React 驼峰属性名（零容忍）
  check(allCss, /\b(flexShrink|fontSize|borderRadius|backgroundColor)\s*:/, 'CSS 中禁止 React 驼峰属性名（应写 flex-shrink / font-size 等 kebab-case）');

  // 10) 页面/组件禁止内联 animation 与自带 @keyframes（动效唯一来源 theme.css）
  check([...pageFiles, ...compFiles], /\banimation\s*:/, '页面/组件禁止内联 animation（统一挂 theme.css 动效类）');
  check([...pageFiles, ...compFiles], /@keyframes\b/, '页面/组件禁止自带 @keyframes（统一在 theme.css 定义）');

  // 11) 每页唯一大标题必须走 PageHeader；禁止新增独立 CSS 文件
  check(pageFiles, /<h1[^>]*className="[^"]*\bpage-title\b/, '页面禁止裸 <h1 className="page-title">（必须使用 PageHeader）');
  for (const f of allCss) {
    if (rel(f) !== 'client/src/styles/theme.css') {
      failures.push(`${rel(f)} — 禁止新增独立 CSS 文件（样式统一进 client/src/styles/theme.css）`);
    }
  }

  // 12) 页面/组件禁止新增硬编码颜色（颜色只来自令牌）。
  //     LEGACY_COLOR_ALLOW = 指令包 C 清理前的存量基线，清理完成后必须收紧为空。
  const LEGACY_COLOR_ALLOW = new Set([
    'client/src/pages/Login.tsx',            // 色板 swatch 需具体 hex（与 ACCENT_HEX 同步）
    'client/src/components/Scan.tsx',        // 扫码取景底色，存量
    'client/src/pages/ScanRegister.tsx',     // CSS 变量 fallback，存量
    'client/src/pages/analytics/MapView.tsx',// ECharts 地图/系列色板，存量
    'client/src/pages/print/Designer.tsx',   // 画布手柄阴影，存量
    'client/src/pages/settings/Basic.tsx',   // 管理员色板预览，存量
    'client/src/components/chart.tsx',       // 图表系列 fallback 色，存量
  ]);
  const COLOR_RE = /#[0-9a-fA-F]{3,8}(?![0-9a-zA-Z_-])|\brgba?\s*\(/;
  for (const f of [...pageFiles, ...compFiles]) {
    if (LEGACY_COLOR_ALLOW.has(rel(f))) continue;
    const lines = fs.readFileSync(f, 'utf8').split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (COLOR_RE.test(line)) failures.push(`${rel(f)}:${idx + 1} — 禁止硬编码颜色（改用 theme.css 令牌 / CSS 变量）`);
    });
  }

  if (failures.length) {
    console.error('\n[FAIL] 静态安全与 UI 风格门禁未通过：');
    for (const f of failures) console.error('  ✗ ' + f);
    process.exit(1);
  }
  console.log('[PASS] Gate 1/3 — 静态安全、UI 风格与卫生扫描全部通过');
}

function runCmd(label, cmd, args, cwd) {
  console.log(`\n[RUN ] ${label} ...`);
  const res = spawnSync(cmd, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
  if (res.status !== 0) {
    console.error(`\n[FAIL] ${label} 失败（退出码 ${res.status}）`);
    process.exit(res.status || 1);
  }
  console.log(`[PASS] ${label}`);
}

runStaticGates();
if (STATIC_ONLY) process.exit(0);

runCmd('Gate 2/3 — 后端全量测试（含安全对抗与 RBAC 矩阵）', 'npm', ['test'], path.join(ROOT, 'server'));
runCmd('Gate 3a/3 — 前端 TypeScript 类型检查', 'npx', ['tsc', '--noEmit'], path.join(ROOT, 'client'));
runCmd('Gate 3b/3 — 前端生产构建', 'npm', ['run', 'build'], path.join(ROOT, 'client'));

console.log('\n✅ 全部硬门禁验证通过（static + server tests + client tsc + client build）');
