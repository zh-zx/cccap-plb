# 打印引擎升级方案（v1.22.0）

> 依据：2026-12-02 对 `C:\Users\zhang\cccap-label-studio`（Python/Flask）与
> `C:\Users\zhang\brc-helper`（Node + C# 托盘代理）两仓库打印栈的源码级调研，
> 对照本仓库现有 `label-render.js` / `routes/print.js` / `print-agent/main.js` / `Designer.tsx`。

## 0. 结论

**保留本仓库外壳，装入两仓库的引擎能力**：

- 保留：服务端 DB 持久化队列（redispatch / stale / reprint / confirm-completed）、
  WebSocket 多代理 + token 鉴权、BarTender 渠道（用户明确要求保留）。
- 参考移植（跨语言，重写逻辑）：`cccap-label-studio` 的 ZPL `^GFA` 位图直打与 hex 压缩、
  TSPL 编码、A4 拼版数学、品牌识别与协议守卫规则、校准测试签设计、旋转/offset 模型。
- 直接复制（同机验证过的自有 C# 代码）：`brc-helper` 的 `WinSpoolRaw.cs`（USB RAW 直发 +
  PRINTER_INFO_2 状态）、`GdiLabelRenderer.cs`（GDI+ 物理 DPI 渲染）、`LocalHttpServer.cs`
  （本地 sidecar 骨架，须补 token 鉴权），做成 `print-agent` 旁挂的 `printhelper.exe`。
- 不采用：两仓库的队列/代理/设计器/Web 前端——本仓库现有实现更强。

## 1. 安全红线（用户硬性要求，贯穿所有阶段）

**任何品牌、任何阶段、任何入口，都不允许让碳带打印机进入卡死状态。**
"卡死"的成因与对应防线：

| 卡死成因 | 防线 |
|---|---|
| 协议错投：把 ZPL 发给 Brady 等自有指令集机器，机器解析未知字节流后挂起 | 品牌识别 + **协议默认拒绝**：只有被识别为斑马系（ZPL）或 TSC 系（TSPL）**且管理员显式确认**的打印机，才允许直发原始指令；Brady/办公机/未识别品牌只能走系统驱动或 BarTender |
| 帧不完整：`^XZ` 缺失、TSPL 无 `PRINT`、连接中断 | 发送前字节校验（`validateRawPayload`）：`^XA/^XZ` 配对、末行 `^XZ`/`PRINT`、禁止 NUL、≤2MB；整包一次写入，失败即断开 |
| 位图长度不符：`^GFA`/`BITMAP` 数据量与宽高不一致，机器等待剩余数据 | 构造端严格计算（P1 位图阶段），发送前校验十六进制行数与字节数 |
| 介质/传感器不匹配：连续纸当间隙纸 → 无限找缝；黑标当间隙 | 校准档案里记录介质类型（gap/blackmark/continuous），`^MN` / `GAP|BLINE` 由档案决定；测试签先行验证 |
| 指令越界：`^PW` 超宽、`~SD` 越界、`^LL` 与纸不符导致持续走纸 | 参数全部钳制在合法区间；宽度/高度来自模板或校准档案 |
| 非标签机监听 9100：办公打印机收到原始字节 → 乱码/卡队列 | 9100 直连仅限代理本地白名单地址 + 已确认协议的标签机；办公机一律走驱动 |
| 服务端/代理状态漂移 | **双端校验**：服务端在入队前校验，代理在发送前再校验（协议档案由服务端下发，未收到即拒绝，fail-closed） |

执行原则：

1. **默认拒绝**：没有协议档案 = 不允许直发；档案未确认 = 不允许直发；品牌家族不匹配 = 不允许直发。
2. **双重校验**：服务端（入队前）+ 代理（发送前）各自独立校验，任一处不通过都拒发；代理侧不信任服务端历史状态，只认当前下发的档案。
3. **失败可见**：拒绝时返回中文原因并指向「打印设备」页；任务回报 `error`，不重试直发。
4. **安全路径永不受限**：系统驱动、BarTender 不受本闸门影响，保证业务永远有出路。
5. **测试签准入**：直发协议确认后必须先打印校准测试签（管理员核对实物），完成后档案标记"已验证"。
6. 版本升级时对存量 `zplPrinters` 配置**自动降级为未确认**：未在「打印设备」页重新确认前，直发一律拒绝。

## 2. 架构

```
服务端 (8443)                          print-agent (Electron 托盘，保留)
├─ 模板/数据/预览渲染                   ├─ driver    → webContents.print（兜底，不动）
├─ print_job DB 队列（保留）            ├─ zpl       → TCP 9100（受双端闸门约束）
├─ 协议闸门：入队前校验                 ├─ bartender → CSV + .btw（原样保留）
├─ print_printer 档案（协议/校准）      ├─ 协议闸门：发送前再校验 + 字节校验
└─ WS 鉴权下发（保留）        ──WS──→  └─ localhost HTTP（token）→ printhelper.exe（P1 新增）
                                             ├─ WinSpool RAW（USB 打印机）
                                             ├─ GDI+ 物理 DPI 渲染
                                             ├─ ZPL ^GFA / TSPL BITMAP 位图字节
                                             └─ PRINTER_INFO_2 状态读取
```

传输方式（transport）语义：

- `driver`：系统驱动打印 HTML（默认、最安全，任何品牌可用）
- `zpl`：ZPL 原始字节，TCP 9100，仅限已确认的斑马系打印机
- `tspl`：TSPL 原始字节（P0 第二阶段），仅限已确认的 TSC 系打印机
- `bartender`：调用代理机 BarTender，原样保留
- `gdi`（P2）：GDI 物理 DPI 直打，替代 `webContents.print` 成为驱动路径升级项

## 3. 数据模型

新表 `print_printer`（`agent_id + printer_name` 复合主键）：

| 列 | 说明 |
|---|---|
| brand / brand_label / family | 自动识别的品牌与指令家族（zpl/tspl/brady/office/unknown） |
| protocol | 管理员确认的协议：driver / zpl / tspl |
| confirmed_at / confirmed_by | 协议确认时间与确认人（空 = 未确认，禁止直发） |
| verified_at | 校准测试签成功出纸时间 |
| sensor / gap_mm / offset_x_mm / offset_y_mm / rotation / dpi / darkness | 校准参数（P0 第二阶段接入渲染） |

代理注册时上报系统打印机清单（含驱动描述）与 `agent.json` 里的网络直发目标；
服务端自动识别品牌并落档（不覆盖已确认行）。协议/校准变更实时通过 WS 下发代理。

## 4. 分阶段待办

### P0-1 安全闸门（本次交付）
- [x] `printer-safety.js`：品牌识别、家族/协议规则、原始字节校验、校准测试签（ZPL）
- [x] `print_printer` 表与发现/确认接口
- [x] 服务端入队前校验；代理发送前校验（fail-closed）
- [x] 校准测试签任务（kind=calibration），完成即标记 verified
- [x] 「打印设备」前端页面（协议确认、测试签、白话说明）
- [x] 单元/接口测试

### P0-2 出纸质量（本次交付 v1.23.0）
- [x] ZPL 增强：`^PW/^CI28/^LH/~SD/^MN/^PQ`，按校准档案输出 offset
- [x] TSPL 矢量编码器 + transport `tspl`（同一闸门）
- [x] 校准参数接入渲染（offset/rotation/dpi/darkness/sensor）
- [x] ZPL/TSPL 字节 golden tests

交付备注（实机验证前的事实边界）：
- 整张旋转方案：90° = 布局旋转（字段方向 R + 锚点变换 + 物理宽高互换），180° = 固件整张翻转（ZPL `^POI` / TSPL `DIRECTION 0`），270° = 两者组合；offset 在翻转时预镜像。ZPL 组合已用 Labelary 逐像素比对（diff 0，含 offset）。
- `^BQ` 的方位参数 Labelary 未实现，QR 旋转后位置以实机为准；`^BX` 参数（`h`=方点尺寸，`s`=质量 200=ECC200）依 Zebra 文档；PDF417 用 `^B7`。
- TSPL `DIRECTION 0/1` 的 180° 语义、字段旋转（顺时针 90° 用 rot=270）与锚点公式按 TSPL2 手册实现，**待实机核对**（校准测试签已带 ROT/OFF 文本行可对照）。
- 校准测试签文本行：`ROT: n` 与 `OFF: dx,dy dot` 替代原 `PROTOCOL OK`，作为方向/偏移配置的实物证明。

### P1 设备覆盖（C# sidecar）
- [ ] `printhelper.exe`：复制 WinSpoolRaw / LocalHttpServer（补 token）/ RawCommandBuilder
- [ ] transport `raw`（USB 打印机）
- [ ] ZPL `^GFA` 位图 + TSPL BITMAP 模式（中文兜底）
- [ ] PRINTER_INFO_2 状态展示（缺纸/卡纸/开盖/脱机）

### P2 批量与驱动升级
- [ ] GDI 物理 DPI 静默直打（复制 GdiLabelRenderer，修 RAW/GDI 一致性问题）
- [ ] A4 拼版 + skip cells
- [ ] 清空 Windows 后台队列；PrintCenter 状态面板

### P3 可选
- [ ] Designer flow/free 模式
- [ ] 扫码防错（当日重复提示 + 蜂鸣）
- [ ] 打印统计报表

## 5. 验收标准

- `cd server && npm test` 全绿；新增用例覆盖：品牌识别、家族规则、字节校验、
  未确认/不匹配拒绝、确认后可直发、测试签完成置 verified、viewer 越权 403。
- `cd client && npm run build && npx tsc --noEmit` 通过。
- 真机场景（需现场配合）：Brady 打印机在「打印设备」中只能选系统驱动；强行调接口
  直发返回 400 且无字节发出；Zebra 网络机确认协议后测试签可出纸并标记已验证。

## 6. 风险与我可能忽略的地方

- 品牌关键词可能误判（如第三方驱动名不含品牌）：未识别即禁止直发，属保守失败；
  UI 会提示安装官方驱动或把打印机名改为含型号。
- 现场打印机型号/连接方式清单未知：影响 P1/P2 排序，建议提供。
- 位图模式的 1-bit 阈值需真机测试签验证（P1）。
- 代理升级与服务器不同步时：代理未收到协议档案即拒发（fail-closed），需同时升级。
- sidecar 分发（安装包、杀软误报）与 csc 编译产物入库策略需在 P1 前定案。
