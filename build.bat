@echo off
cd /d "%~dp0"
if exist "D:\IA\tools\node\node.exe" set "PATH=D:\IA\tools\node;%PATH%"
call npm install
call npm run dist
echo.
echo Pronto: veja a pasta dist\
pause
