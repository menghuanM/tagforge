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
"%NODE%" "%ROOT%\tools\patch-html.mjs"
if errorlevel 1 exit /b 1
cd /d "%ROOT%\desktop"
"%SDK%" publish -c Release --no-restore -p:PublishSingleFile=false -p:IncludeNativeLibrariesForSelfExtract=false -o "%ROOT%\desktop\bin\Release\net8.0-windows\win-x64"
if errorlevel 1 exit /b 1
echo.
echo Build finished. EXE: %ROOT%\desktop\bin\Release\net8.0-windows\win-x64\TagForge.exe
