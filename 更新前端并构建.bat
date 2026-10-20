@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo [CCCAP-PLB] 更新前端并构建...
pushd client
call npm run build
popd
echo [CCCAP-PLB] 构建完成。请重启「启动系统.bat」使新前端生效。
pause
