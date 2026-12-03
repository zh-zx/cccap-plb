@echo off
REM 本文件必须保存为 ANSI（GBK / CP936）编码，不要执行 chcp 65001。
echo ============================================================
echo  CCCAP 晚疫病菌管理平台 —— 首次放行防火墙（8443 端口）
echo ============================================================
echo  本脚本需要【管理员权限】。若提示需要提升，
echo  请关闭本窗口，右键本文件 -^> 以管理员身份运行。
echo ------------------------------------------------------------
netsh advfirewall firewall add rule name="CCCAP-PLB 8443" dir=in action=allow protocol=TCP localport=8443 profile=private,domain
if errorlevel 1 (
  echo.
  echo [失败] 请右键本文件 -^> 以管理员身份运行。
) else (
  echo.
  echo 完成（仅放行专用网络与域网络，公用 Wi-Fi 保持拦截）。
  echo 手机与电脑连同一局域网 Wi-Fi 后即可访问。
)
pause
