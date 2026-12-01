# CCCAP-PLB 无人值守生产运维手册（Windows）

本文面向实验室本地主机 / 迷你主机，目标是在**无人日常干预**的前提下实现：开机自启、崩溃自拉起、每日自动校验备份 + 异地同步、安全 HTTPS 与异常自动告警。

---

## 1. 首次投产前必做清单

1. **修改默认管理员密码**：首次登录 `admin / admin123` 后，立即点击右上角「**改密码**」设置 12 位以上强密码（修改后其他旧会话自动失效）。
2. **设置打印代理令牌（若使用标签打印）**：进入「系统设置 → 基础设置 → 系统参数 → 打印代理令牌」，填入 24 位以上随机字符串并保存；同时在 `print-agent/agent.json` 的 `"token"` 字段填入完全一致的值。
   > 安全策略（fail-closed）：未设置令牌时，服务端会拒绝所有打印代理接入。
3. **配置异地备份目录**：在「系统设置 → 基础设置 → 系统参数 → 异地 / 网盘同步备份目录」填入本机 OneDrive / 坚果云同步文件夹或 NAS 共享目录（如 `D:\OneDrive\CCCAP-Backups`）。每次自动/手动备份完成 `PRAGMA integrity_check` 后都会额外镜像一份过去。
4. **建议固定服务端环境变量**（系统环境变量或启动脚本中配置）：
   - `PLB_PORT=7801`（开启 HTTPS 时默认 `8443`）
   - `PLB_HTTPS=1`（需要手机局域网扫码调用摄像头时必须开启）
   - `PLB_LAN_IP=192.168.x.x`（仅在宿主机装有 WSL / Docker / VPN 多网卡且自动识别错了局域网 IP 时设置）
   - `JWT_SECRET=<随机64字符>`（可选；不设时系统会自动生成并保存在 `server/data/.jwt-secret`）

---

## 2. 开机自启 + 崩溃自动重启（推荐 NSSM Windows 服务）

相比手动双击 `start.bat`，使用 **NSSM** 注册为 Windows 服务后，电脑无人登录也能开机自启，进程异常退出后 5 秒内自动拉起：

1. 下载 [NSSM](https://nssm.cc/) 并解压 `nssm.exe` 到 `C:\tools\nssm\nssm.exe`。
2. 以**管理员身份**打开 PowerShell，假设仓库位于 `D:\cccap-plb`、Node 位于 `C:\Program Files\nodejs\node.exe`：

```powershell
C:\tools\nssm\nssm.exe install CCCAP-PLB "C:\Program Files\nodejs\node.exe" "D:\cccap-plb\server\src\index.js"
C:\tools\nssm\nssm.exe set CCCAP-PLB AppDirectory "D:\cccap-plb"
C:\tools\nssm\nssm.exe set CCCAP-PLB AppEnvironmentExtra "PLB_HTTPS=1" "PLB_PORT=8443"
C:\tools\nssm\nssm.exe set CCCAP-PLB AppStdout "D:\cccap-plb\server\data\server.out.log"
C:\tools\nssm\nssm.exe set CCCAP-PLB AppStderr "D:\cccap-plb\server\data\server.err.log"
C:\tools\nssm\nssm.exe set CCCAP-PLB AppRotateFiles 1
C:\tools\nssm\nssm.exe set CCCAP-PLB AppRotateBytes 10485760
C:\tools\nssm\nssm.exe set CCCAP-PLB Start SERVICE_AUTO_START
C:\tools\nssm\nssm.exe start CCCAP-PLB
```

3. **Windows 防火墙放行端口**（仅限专用网络/局域网）：

```powershell
New-NetFirewallRule -DisplayName "CCCAP-PLB LAN" -Direction Inbound -Protocol TCP -LocalPort 7801,8443 -Profile Private -Action Allow
```

> 若不便安装 NSSM，也可用 Windows「任务计划程序」创建触发器为「计算机启动时」、操作为 `node.exe D:\cccap-plb\server\src\index.js`、勾上「如果任务失败，按以下频率重新启动：1 分钟」。

---

## 3. HTTPS 自签名证书与各客户端信任

启用 `PLB_HTTPS=1` 后，服务端会在 `server/data/certs/` 自动生成符合现代浏览器及 iOS 规范的 **398 天含 SAN 证书**（覆盖 `localhost`、`127.0.0.1` 与局域网 IP），并在剩余不足 30 天时自动续签。

- **同机运行的 `print-agent` / `watchdog.mjs`**：自动探测 `server/data/certs/plb-cert.pem`，零配置即可通过严格证书校验。
- **跨电脑运行的 `print-agent` / `cli` / `mcp-server` / `watchdog`**：将 `server/data/certs/plb-cert.pem` 拷贝到客户端机器，然后：
  - `print-agent`：在 `agent.json` 设置 `"caCert": "C:/path/to/plb-cert.pem"`（或环境变量 `PLB_CA_CERT`）。
  - `cli` / `mcp-server` / `watchdog`：设置环境变量 `PLB_CA_CERT=C:\path\to\plb-cert.pem`。
- **手机扫码**：首次打开 `https://<局域网IP>:8443` 信任证书即可开启摄像头扫码。

---

## 4. 自动健康巡检与群机器人告警（Watchdog）

仓库内置零依赖巡检脚本 [`scripts/watchdog.mjs`](../scripts/watchdog.mjs)，调用 `/api/health?deep=1` 检查：
- HTTP 存活与 SQLite 读写探针（`db_ok`）
- SQLite `PRAGMA quick_check` 完整性（`integrity_ok`）
- 最近每日备份是否在 26 小时内（`last_backup_age_hours`）
- 磁盘剩余空间是否大于 500 MB（`disk_free_mb`）

用 Windows 任务计划程序每 5 分钟执行一次：

```powershell
$env:PLB_URL = "https://127.0.0.1:8443"
$env:PLB_WATCHDOG_DEEP = "1"
$env:PLB_ALERT_WEBHOOK = "https://open.feishu.cn/open-apis/bot/v2/hook/你的机器人ID"
node D:\cccap-plb\scripts\watchdog.mjs
```

也可在「系统设置 → 基础设置 → 数据质量巡检」中定期点击「立即扫描」，只读检查历史数据中的非法日期、越界坐标、单孔多管、无管在保菌株与断链关联。

---

## 5. 升级与灾难恢复（保护真实生产数据）

**生产数据全部位于 `server/data/`（已被 `.gitignore` 忽略）**，代码更新不会覆盖该目录，且所有数据库迁移均为**只增不删（additive）**。

标准升级步骤：
1. 先在网页端「系统设置 → 基础设置」点击「**立即备份**」（或手工拷贝 `server/data/resourcetrack.db` 及同名 `-wal` / `-shm` 文件到外部目录留底）。
2. 停止服务：`nssm stop CCCAP-PLB`（进程会收到 `SIGTERM`，先执行 WAL checkpoint 再关闭数据库）。
3. 更新代码并在有变动时重新构建前端：
   ```powershell
   git pull
   npm --prefix client run build
   npm run verify
   ```
4. 重新启动服务：`nssm start CCCAP-PLB`。

数据库回滚：
- 在线安全回滚：在「系统设置 → 基础设置 → 从备份恢复」上传 `.db` 快照后重启服务；启动前会自动对旧库留底、清除残留 `-wal`/`-shm` 并原子替换。
