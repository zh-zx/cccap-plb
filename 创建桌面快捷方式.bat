@echo off
chcp 65001 >nul
powershell -NoProfile -Command "$ws = New-Object -ComObject WScript.Shell; $desktop = [Environment]::GetFolderPath('Desktop'); $lnk = $ws.CreateShortcut((Join-Path $desktop 'CCCAP 晚疫病菌平台.lnk')); $lnk.TargetPath = '%~dp0启动系统.bat'; $lnk.WorkingDirectory = '%~dp0'; $lnk.IconLocation = 'shell32.dll,21'; $lnk.Save(); Write-Host '已创建桌面快捷方式: CCCAP 晚疫病菌平台'"
echo.
echo 已在桌面创建「CCCAP 晚疫病菌平台」快捷方式，双击即可启动系统。
pause
