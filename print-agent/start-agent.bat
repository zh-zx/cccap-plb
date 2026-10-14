@echo off
REM CCCAP-PLB 打印代理 —— 托盘常驻启动器
REM 启动后静默驻留在系统托盘；关闭窗口不会退出，右键托盘 -> 退出 才会停止。
cd /d "%~dp0"
start "" npm start -- --start-minimized
