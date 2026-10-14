# CCCAP-PLB Print Agent（托盘常驻打印代理）

Electron 后台代理：经 WebSocket 接收服务端下发的标签打印任务，驱动本机打印机
（driver 驱动打印 / zpl 网络 RAW9100 直投）。现已改为**系统托盘常驻**：关闭状态
窗口只会隐藏到托盘，代理与连接持续运行；右键托盘 → **退出** 才会停止。

## 运行

```bash
cd print-agent
npm install
npm start                      # 显示状态窗口
npm start -- --start-minimized # 静默启动，仅驻留托盘
```

或直接双击 `start-agent.bat`（内部执行上面的静默启动）。

## 配置 `agent.json`

在 `print-agent/agent.json` 放置配置（可从 `agent.example.json` 复制）。缺失则用默认值。

| 键 | 默认 | 说明 |
|----|------|------|
| `serverUrl` | `http://localhost:7801` | 服务端地址（WS + REST 均据此） |
| `token` | `''` | 与服务端 `print.agent_token` 一致的鉴权令牌 |
| `agentName` | 本机 hostname | 注册到服务端展示的代理名称 |
| `zplPrinters` | `{}` | printerId → `"host:port"`，用于 zpl 网络透传 |

**优先级**：环境变量 `PLB_SERVER_URL` / `PLB_AGENT_TOKEN` / `PLB_AGENT_ID`
覆盖 `agent.json`，`agent.json` 覆盖默认值。

代理身份 `agent-id.txt`（与本文件同目录）自动持久化，重启保持不变。

## 开机自启（Windows）

1. 右键 `start-agent.bat` → **创建快捷方式**。
2. `Win + R` 输入 `shell:startup` 回车，打开启动文件夹。
3. 把该快捷方式剪切进启动文件夹。下次登录即静默驻留托盘。

## 托盘菜单

- **显示状态窗口** — 打开/聚焦状态与活动日志。
- **重新连接** — 立即断开并重连服务端（重发完整 register 刷新打印机列表）。
- **退出** — 真正停止代理进程。

左键单击托盘图标可切换状态窗口显隐。
