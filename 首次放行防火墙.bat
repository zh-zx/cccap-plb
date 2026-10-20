@echo off
chcp 65001 >nul
echo ============================================================
echo  CCCAP 晚疫病菌管理平台 —— 首次放行防火墙（8443 端口）
echo ============================================================
echo  本脚本需要【管理员权限】。若提示需要提升，
echo  请关闭本窗口，右键本文件 -^> 以管理员身份运行。
echo ------------------------------------------------------------
netsh advfirewall firewall add rule name="CCCAP-PLB 8443" dir=in action=allow protocol=TCP localport=8443 profile=any
echo.
echo 完成。手机与电脑连同一 Wi-Fi 后即可通过局域网地址访问。
pause
