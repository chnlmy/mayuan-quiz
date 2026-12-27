@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

set "PY_CMD="
py -3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 7) else 1)" >nul 2>&1
if not errorlevel 1 (
    set "PY_CMD=py -3"
    goto :run
)

python -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 7) else 1)" >nul 2>&1
if not errorlevel 1 (
    set "PY_CMD=python"
    goto :run
)

python3 -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 7) else 1)" >nul 2>&1
if not errorlevel 1 (
    set "PY_CMD=python3"
    goto :run
)

echo ========================================================
echo   未检测到可用的 Python 3 运行环境
echo ========================================================
echo.
echo 请先安装 Python 3（建议 3.8 及以上版本）：
echo   下载地址：https://www.python.org/downloads/
echo   安装时请务必勾选 "Add python.exe to PATH"
echo.
echo 安装完成后，重新双击本脚本即可启动「马原刷题单机版」。
echo ========================================================
pause
exit /b 1

:run
%PY_CMD% "server.py" %*
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
    echo.
    echo 服务异常退出（错误码：%EXIT_CODE%）。
    pause
)
exit /b %EXIT_CODE%
