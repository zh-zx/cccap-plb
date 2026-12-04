# CCCAP-PLB UI 设计宪法（v1.27.0 起，机器强制）

> 本文件是 `client/src/styles/theme.css` 的配套速查。任何页面/组件/动效改动先读这里；
> 与本文冲突的旧代码视为技术债，按「指令包 C」批次清理，不得以旧代码为由放宽本文。
> 机器门禁见 `scripts/verify-gates.mjs` 第 9–12 条（`npm run verify` 全绿才可交付）。

## 0. 不可违反的红线

1. **零功能变更**：视觉/动效改造不碰路由、按钮、表单、接口、权限与业务逻辑；
   `useUsbScan` 键盘扫码、`data-testid`、ARIA 语义、≤900px 底部导航必须原样可用。
2. **颜色/动效单一来源**：全部令牌与 `@keyframes` 只在 `client/src/styles/theme.css`；
   页面/组件禁止硬编码颜色、禁止内联 `animation:`、禁止自带 `@keyframes`、禁止新增独立 `.css`。
3. **每页唯一大标题**：标题用 `PageHeader`；禁止页面裸写 `<h1 className="page-title">`。
4. **动效只动画 `transform` / `opacity`**；路由与页头容器 `animation-fill-mode` 必须
   `backwards`（`both` 会残留 transform，把手机端 `position:fixed` 底栏劫持进页面容器——
   v1.20.13 真实事故）。
5. **全端全权限统一**：admin/editor/viewer/operator × 1440/820/390px × 亮/暗 ×
   5 套预设色板 + 自定义色 + Electron 打印代理页，共用同一套令牌与动效。

## 1. 颜色令牌（亮 / 暗）

| 令牌 | 亮 | 暗 |
|---|---|---|
| `--bg` 页面底 | `#F5F7F6` | `#0B0F0D` |
| `--rail` 侧栏 | `#FAFBFB` | `#0F1411` |
| `--surface` 一级表面 | `#FFFFFF` | `#141B17` |
| `--surface-2` 二级（表头/分段底） | `#EEF2F0` | `#1B241F` |
| `--surface-hover` | `#F2F5F3` | `#1D2722` |
| `--surface-elevated` 弹层 | `#FFFFFF` | `#1E2822` |
| `--topbar-bg` 顶栏毛玻璃 | `rgba(245,247,246,.78)` | `rgba(11,15,13,.78)` |
| `--text / --text-dim / --text-mute` | `#111815 / #526059 / #808E87` | `#EDF2EF / #9BA9A1 / #6B7A72` |
| `--border / --border-strong` | `rgba(17,24,21,.08/.15)` | `rgba(237,242,239,.08/.16)` |
| `--ok / --warn / --danger / --info` | `#15803D / #B45309 / #DC2626 / #1D4ED8` | `#4ADE80 / #FBBF24 / #F87171 / #60A5FA` |

- accent 预设（亮 / 暗）：moss `#1F7A4C/#17603B`（暗 `#3FB978/#63CE94`）、
  ocean `#0E7490/#0B5B72`（`#38BDF8/#67D2FA`）、amber `#B45309/#92400E`（`#F59E0B/#FBBF24`）、
  plum `#8B3A62/#6E2C4D`（`#D47FA6/#E29FBE`）、graphite `#334155/#1E293B`（`#94A3B8/#CBD5E1`）。
- 派生色一律 `color-mix`：`--accent-soft`(10%)、`--accent-ring`(22%)、`--accent-hover-row`(5.5%)；
  `.pill.ok/.warn/.danger/.info` 与 `.banner-*`、`.row-alert-*` 同规则（12–22%）。
- **accent 上的文字用 `--accent-contrast`**（亮=白，暗=`#0B0F0D`），深色模式下 accent 是
  浅色，写死白字会不可读。
- 标签纸面 `--label-paper/--label-ink/--label-grid/--label-dash/--label-elem-*` 不随主题
  （打印纸语义）。

## 2. 排印 / 圆角 / 控件

- 字体：`--font-ui`（Inter + 系统中文字体）承担一切 UI 与标题；`--font-mono`
  （JetBrains Mono + tabular-nums）只给编号/数字/`.mono`/`.stat-num`；`--font-display`
  （Fraunces）只给拉丁展示字（登录 hero、空态大数字除外），**中文标题不用 Fraunces**。
- 字阶：`.page-title` 24/700/-0.025em；`.section-title` 17/700；`.label` 与 `.table thead th`
  12/600（无大写、无等宽）；正文 14；辅助 12–13。
- 圆角：`--radius-xs 6 / --radius-sm 8 / --radius 14 / --radius-lg 18 / --radius-pill 999`。
- 控件：`.btn`/`.input`/`.select` 高 36px；`.btn-sm`/`.input-sm`/`.select-sm` 30px；
  ≤640px 触控目标 ≥40px（输入字号 16px 防 iOS 聚焦缩放）。
- `.select` 用内联 SVG 箭头（亮/暗两套 data-URI），不要恢复原生箭头。
- 表格：`thead` 吸顶 `top:56px`、底色 `--surface-2`；行 hover `--accent-hover-row`；
  数值列 `.num`，操作列 `.ta-r`。

## 3. 布局语义类（新页面直接用，别再写内联布局）

`.kpi-grid`（自适应 KPI 行）、`.grid-2`、`.grid-auto`、`.stack-sm/md/lg`、`.toolbar-row`、
`.badge-group`、`.list-row`、`.row-alert-warn / .row-alert-danger`（3px 左色条 + 4% 底）、
`.banner-info / .banner-warn / .banner-danger`。

外壳：侧栏 236px（`.brand-mark` 28×28、激活项 3px 左指示条）+ 顶栏 56px 毛玻璃吸顶
（`backdrop-filter: blur(10px)`），内容区 `.page-wrap`（32px，≤900 20px，≤640 16px+底栏安全区）。
「亮暗 + 5 色板 + 自定义色」收在顶栏「外观」弹出器（点外部 / Esc 收起）。
≤900px 导航为毛玻璃底部条（z-index 40，低于弹层 50），`.print-side` 等粘性元素
`top` 需避开 56px 顶栏。

## 4. 动效表（`--t-fast 140ms / --t-base 200ms / --t-slow 260ms`）

| 原语 | 进场 | 退场 | 曲线 |
|---|---|---|---|
| Modal（`.modal-*`） | 200ms `scale(.96) translateY(8px)`→none | 150ms →`scale(.97) translateY(4px)` 后卸载 | out / in |
| Drawer（`.drawer-*`） | 240ms `translateX(100%)`→0 | 180ms →100% 后卸载 | out / in |
| Toast（`.toast`） | 220ms spring `translateY(10px) scale(.96)`→none | 160ms →`translateX(16px)` 透明 | spring / in |
| Tabs 滑块（`.tab-indicator`） | 测宽驱动，220ms 滑动 | — | out |
| 路由切页（`.route-enter`） | 200ms 淡入 + 6px 上浮 | 无 | out |
| 页头/区块（`.fade-up`/`.reveal`） | 260ms，子项按 `--i` 40–50ms 交错 | 无 | out |

- Esc 只关**最上层**弹层（ui.tsx 全局栈）；Toast 3000ms 倒计时条、悬停暂停、点击即关。
- `@media (prefers-reduced-motion: reduce)`：全部动效中和为 0.01ms，弹层直接卸载、
  倒计时条隐藏；JS 状态机用 `matchMedia` 同步跳过退场等待。
- 禁止：紫黑霓虹/发光描边/网格背景/粒子/闪烁 pill/渐变文字/超过两层的卡片阴影。

## 5. 验收矩阵（每次改公共样式必跑）

| 角色 | 1440 | 820 | 390 | 亮/暗 | 5 色板 + 自定义 |
|---|---|---|---|---|---|
| admin | ✓ | ✓ | ✓ | ✓ | ✓ |
| editor | ✓ | ✓ | ✓ | ✓ | ✓ |
| viewer | ✓ | ✓ | ✓ | ✓ | ✓ |
| operator | ✓ | ✓ | ✓ | ✓ | ✓ |
| print-agent `index.html` | — | — | — | 亮 | accent 固定 moss |

逐项过：Modal/Drawer 进退场流畅且 Esc 生效、Tabs 滑块无跳变、底部导航不被弹层压住、
扫码枪输入不受影响、`npm run verify` 全绿（含 0 CSS warning）。
