@echo off
REM 本文件必须保存为 ANSI（GBK / CP936）编码，且不要执行 chcp 65001。
REM 否则 cmd 会按字节偏移错位续读批处理，出现 "'B]' 不是内部或外部命令" 之类碎片报错。
cd /d "%~dp0"

REM ===== CCCAP 晚疫病菌管理平台 一键启动（HTTPS 单端口 8443） =====

REM 1) 首次运行：前端未构建则安装依赖并构建
if not exist "client\dist\index.html" (
  echo [CCCAP-PLB] 首次运行，正在准备前端（约需 1-2 分钟）...
  if not exist "client\node_modules" (
    echo [CCCAP-PLB] 安装前端依赖...
    pushd client
    call npm install
    popd
  )
  echo [CCCAP-PLB] 构建前端...
  pushd client
  call npm run build
  popd
)

REM 2) 首次运行：后端依赖缺失则安装
if not exist "server\node_modules" (
  echo [CCCAP-PLB] 安装后端依赖...
  pushd server
  call npm install
  popd
)

REM 3) 最小化窗口启动服务器：HTTPS + 8443（加引号防路径含空格，env 无尾随空格，异常退出暂停显示报错）
REM    PLB_AUTOSTART_AGENT=1：同一台电脑部署时，服务端启动后自动拉起打印代理（托盘常驻）。
echo [CCCAP-PLB] 启动服务器（https://localhost:8443）...
start "CCCAP-PLB Server" /min /d "%~dp0server" cmd /c "set PLB_HTTPS=1&& set PLB_PORT=8443&& set PLB_AUTOSTART_AGENT=1&& node src/index.js || pause"

REM 4) 稍候片刻，自动打开浏览器
timeout /t 5 >nul
start "" "https://localhost:8443"
