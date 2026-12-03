@echo off
REM 本文件必须保存为 ANSI（GBK / CP936）编码，不要执行 chcp 65001。
powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $desktop = [Environment]::GetFolderPath('Desktop'); $lnk = $ws.CreateShortcut((Join-Path $desktop 'CCCAP 晚疫病菌平台.lnk')); $lnk.TargetPath = '%~dp0启动系统.bat'; $lnk.WorkingDirectory = '%~dp0'; $lnk.IconLocation = '%~dp0app.ico'; $lnk.Save(); Write-Host '已创建桌面快捷方式: CCCAP 晚疫病菌平台'"
echo.
echo 已在桌面创建「CCCAP 晚疫病菌平台」快捷方式，双击即可启动系统。
pause
