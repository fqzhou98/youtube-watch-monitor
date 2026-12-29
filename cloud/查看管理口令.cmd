@echo off
setlocal DisableDelayedExpansion
set "PSModulePath=%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules"
chcp 65001 >nul
title YouTube Watch Cloud
echo 仅在自己的电脑上使用。请勿截图、录屏或把口令发送给他人。
echo 按 Enter 查看网页管理口令。输入 BACKUP 再回车会同时显示恢复密钥。
set "SHOW_RECOVERY="
set /p "SHOW_RECOVERY=选择 > "
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -Command "$ErrorActionPreference='Stop'; try { $path=Join-Path $env:LOCALAPPDATA 'YouTubeWatchCloud\worker-secrets.json'; $cipher=(Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json).dpapi; $data=[System.Net.NetworkCredential]::new('',(ConvertTo-SecureString $cipher)).Password | ConvertFrom-Json; if(!$data.ADMIN_PASSWORD){throw 'missing'}; Write-Host 'ADMIN_PASSWORD' $data.ADMIN_PASSWORD; if($env:SHOW_RECOVERY -ceq 'BACKUP'){Write-Host 'DATA_KEY' $data.DATA_KEY} } catch {exit 1}"
if errorlevel 1 echo 此 Windows 用户没有本机密钥，请从自己的密码管理器恢复。
echo 只将 ADMIN_PASSWORD 后面的口令填到自己的管理页。按任意键清屏退出。
pause >nul
cls
