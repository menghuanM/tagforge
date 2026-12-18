@echo off
setlocal
set "ROOT=%~dp0.."
set "SDK=%ROOT%\.tools\dotnet\dotnet.exe"
set "TMP=%ROOT%\.tools\tmp"
set "TEMP=%ROOT%\.tools\tmp"
set "TMPDIR=%ROOT%\.tools\tmp"
set "DOTNET_CLI_HOME=%ROOT%\.tools\dotnethome"
set "NUGET_PACKAGES=%ROOT%\.tools\nuget"
set "DOTNET_CLI_TELEMETRY_OPTOUT=1"
set "DOTNET_NOLOGO=1"
if not exist "%TMP%" mkdir "%TMP%"
if defined TAGFORGE_NODE (
  set "NODE=%TAGFORGE_NODE%"
) else (
  set "NODE=node"
)
if not exist "%SDK%" (
  echo [build] local SDK not found: %SDK%
  echo [build] put the SDK under .tools\dotnet first; a missing SDK is not a project code bug.
  exit /b 1
)
"%NODE%" "%ROOT%\tools\patch-html.mjs"
if errorlevel 1 exit /b 1
cd /d "%ROOT%\desktop"
set "OUT=%ROOT%\desktop\bin\Release\net8.0-windows\win-x64"
set "LOG=%TMP%\build-publish.log"

echo Restoring NuGet assets...
if exist "%NUGET_PACKAGES%" (
  rem Prefer the in-repo offline cache; fall back to normal NuGet sources when it is incomplete.
  "%SDK%" restore TagForge.csproj -r win-x64 --packages "%NUGET_PACKAGES%" --source "%NUGET_PACKAGES%" --ignore-failed-sources
) else (
  "%SDK%" restore TagForge.csproj -r win-x64
)
if errorlevel 1 (
  echo Local package cache is incomplete; retrying with configured NuGet sources...
  "%SDK%" restore TagForge.csproj -r win-x64
)
if errorlevel 1 exit /b 1

call :publish
if not errorlevel 1 goto :verify

rem NETSDK1112 = self-contained build is missing the Microsoft.NETCore.App.Runtime.win-x64 pack.
rem When the offline cache lacks it, fetch the RID runtime pack from normal sources and retry once.
echo [build] publish failed, log: %LOG%
findstr /C:"NETSDK1112" "%LOG%" >nul
if errorlevel 1 goto :failed
echo [build] runtime pack missing; restoring win-x64 runtime pack from NuGet sources...
"%SDK%" restore TagForge.csproj -r win-x64
if errorlevel 1 goto :failed
call :publish
if errorlevel 1 goto :failed

:verify
if not exist "%OUT%\TagForge.exe" (
  echo [build] publish reported success but %OUT%\TagForge.exe is missing
  exit /b 1
)
echo.
echo Build finished.
for %%F in ("%OUT%\TagForge.exe") do echo   EXE: %%~fF
for %%F in ("%OUT%\TagForge.exe") do echo   time: %%~tF
echo   note: %OUT%\www\index.html is unpacked by the EXE at first run, not source.
exit /b 0

:failed
echo [build] build failed, log: %LOG%
exit /b 1

:publish
"%SDK%" publish TagForge.csproj -c Release --no-restore -p:PublishSingleFile=false -p:IncludeNativeLibrariesForSelfExtract=false -o "%OUT%" > "%LOG%" 2>&1
exit /b %errorlevel%
