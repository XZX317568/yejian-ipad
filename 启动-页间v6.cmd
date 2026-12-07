@echo off
setlocal
chcp 65001 >nul
title 页间 Yejian v6

set "SCRIPT=%~dp0tools\run-yejian-v6.ps1"
if not exist "%SCRIPT%" (
    echo [错误] 找不到启动脚本：%SCRIPT%
    pause
    exit /b 1
)

set "PS_EXE=powershell.exe"
where pwsh.exe >nul 2>nul
if %errorlevel%==0 set "PS_EXE=pwsh.exe"

if "%~1"=="" (
    "%PS_EXE%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" -SeedDemo -Lan
) else (
    "%PS_EXE%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT%" %*
)

set "EXIT_CODE=%errorlevel%"
if not "%EXIT_CODE%"=="0" (
    echo.
    echo [页间 v6] 程序异常退出（退出码：%EXIT_CODE%）。
    pause
)
exit /b %EXIT_CODE%
