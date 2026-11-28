@echo off
powershell -NoProfile -Command "Get-NetTCPConnection -LocalPort 3000 -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }"
start "Servidor POS" powershell -NoExit -Command "cd 'C:\Users\fredd\Downloads\Proyectos\sistema-pos-multisucursal-1.2.2 - Claude\sistema-pos-multisucursal-1.2.2'; npm run dev"
timeout /t 8 /nobreak > nul
start /max chrome --app="http://localhost:3000" --user-data-dir="%TEMP%\ChromePOS" --start-maximized --no-first-run --no-default-browser-check
exit
