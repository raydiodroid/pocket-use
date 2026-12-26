@echo off
setlocal enabledelayedexpansion

set "SCRIPT_DIR=%~dp0"
set "NATIVE_DIR=%SCRIPT_DIR%native"
set "OUT_EXE=%~1"
if "%OUT_EXE%"=="" (
    if not "%POCKET_USE_WIN_HELPER%"=="" (
        set "OUT_EXE=%POCKET_USE_WIN_HELPER%"
    ) else (
        set "OUT_EXE=%LOCALAPPDATA%\PocketUse\bin\pocket-use-win.exe"
    )
)

for %%I in ("%OUT_EXE%") do set "OUT_DIR=%%~dpI"
if not exist "%OUT_DIR%" mkdir "%OUT_DIR%" || exit /b 1

where cl >nul 2>nul
if errorlevel 1 (
    set "VSWHERE=%ProgramFiles(x86)%\Microsoft Visual Studio\Installer\vswhere.exe"
    if not exist "!VSWHERE!" (
        echo [pocket-use] cl.exe not found and vswhere.exe missing. Install Visual Studio C++ x64 Build Tools. >&2
        exit /b 1
    )
    for /f "usebackq delims=" %%P in (`"!VSWHERE!" -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath`) do set "VS_INSTALL=%%P"
    if "!VS_INSTALL!"=="" (
        echo [pocket-use] Visual Studio C++ x64 Build Tools not found. >&2
        exit /b 1
    )
    set "VCVARS=!VS_INSTALL!\VC\Auxiliary\Build\vcvars64.bat"
    if not exist "!VCVARS!" (
        echo [pocket-use] vcvars64.bat not found at !VCVARS!. >&2
        exit /b 1
    )
    call "!VCVARS!" >nul || exit /b 1
)

set "OBJ_DIR=%TEMP%\pocket-use-win-build-%RANDOM%-%RANDOM%"
mkdir "%OBJ_DIR%" || exit /b 1

cl /nologo /std:c++17 /D_SILENCE_EXPERIMENTAL_COROUTINE_DEPRECATION_WARNINGS /O2 /MT /EHsc /utf-8 /W4 /external:anglebrackets /external:W0 ^
    /I"%NATIVE_DIR%" ^
    "%NATIVE_DIR%\win_common.cpp" ^
    "%NATIVE_DIR%\win_ble.cpp" ^
    "%NATIVE_DIR%\win_wifi.cpp" ^
    "%NATIVE_DIR%\win_saved_wifi.cpp" ^
    "%NATIVE_DIR%\win_wic.cpp" ^
    "%NATIVE_DIR%\win_audio.cpp" ^
    "%NATIVE_DIR%\win_mf_decoder.cpp" ^
    "%NATIVE_DIR%\win_rtmp.cpp" ^
    "%NATIVE_DIR%\win_webcam.cpp" ^
    "%NATIVE_DIR%\win_main.cpp" ^
    "/Fo%OBJ_DIR%\\" "/Fe:%OUT_EXE%" ^
    windowsapp.lib ws2_32.lib mfplat.lib mf.lib mfreadwrite.lib mfuuid.lib wmcodecdspuuid.lib ^
    cfgmgr32.lib strmiids.lib uuid.lib windowscodecs.lib ole32.lib bcrypt.lib advapi32.lib
set "RC=%ERRORLEVEL%"

rmdir /s /q "%OBJ_DIR%" 2>nul
if not "%RC%"=="0" exit /b %RC%

echo %OUT_EXE%
exit /b 0
