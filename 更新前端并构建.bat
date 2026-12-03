@echo off
REM 本文件必须保存为 ANSI（GBK / CP936）编码，不要执行 chcp 65001。
cd /d "%~dp0"
echo [CCCAP-PLB] 更新前端并构建...
pushd client
call npm run build
popd
echo [CCCAP-PLB] 构建完成。请重启「启动系统.bat」使新前端生效。
pause
