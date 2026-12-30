@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "ELECTRON_RUN_AS_NODE="

if exist "%~dp0.venv\Scripts\python.exe" (
    set "VIDEOSTUDIO_PYTHON=%~dp0.venv\Scripts\python.exe"
) else (
    where python >nul 2>nul
    if errorlevel 1 (
        echo 未找到 Python，请先安装 Python 或创建 .venv 虚拟环境。
        pause
        exit /b 1
    )
)

set "ELECTRON_EXE=%~dp0node_modules\electron\dist\electron.exe"
if exist "%ELECTRON_EXE%" (
    start "" "%ELECTRON_EXE%" .
    exit /b 0
)

where npm >nul 2>nul
if errorlevel 1 (
    echo 未找到 Electron 和 npm，请先在项目目录执行 npm install。
    pause
    exit /b 1
)

echo 未找到 node_modules\electron\dist\electron.exe，尝试通过 npm start 启动...
call npm start
if errorlevel 1 pause
