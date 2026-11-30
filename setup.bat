@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Kanade（音楽プレイヤー）の準備をしています...
echo.

rem ---- Python を探す（Microsoft Store を開くだけの「python」は使わない）----
set "PY="
if exist ".venv\Scripts\python.exe" goto :venv_ok
for %%V in (313 312 314 311) do (
  if not defined PY if exist "%LOCALAPPDATA%\Programs\Python\Python%%V\python.exe" set PY="%LOCALAPPDATA%\Programs\Python\Python%%V\python.exe"
)
if not defined PY (
  where py >nul 2>nul && py -3 -c "import sys" >nul 2>nul && set "PY=py -3"
)
if not defined PY (
  for /f "delims=" %%P in ('where python 2^>nul ^| findstr /v /i "WindowsApps"') do if not defined PY set PY="%%P"
)
if not defined PY goto :no_python

echo Python: %PY%
%PY% -m venv .venv || goto :err

:venv_ok
echo 必要な部品を入れています（数分かかることがあります）...
".venv\Scripts\python.exe" -m pip install -q --disable-pip-version-check --upgrade pip >nul 2>nul
".venv\Scripts\python.exe" -m pip install -q --disable-pip-version-check -r app\requirements.txt || goto :err
rem zeroconf の DLL はスマートアプリコントロールで止められることがあるので、Python だけの版に入れ替える
set SKIP_CYTHON=1
".venv\Scripts\python.exe" -m pip install -q --disable-pip-version-check --force-reinstall --no-deps --no-binary zeroconf zeroconf || goto :err
set SKIP_CYTHON=
".venv\Scripts\python.exe" app\make_shortcut.py || goto :err
echo.
echo できました。スタートメニューかデスクトップの「Kanade」から開けます。
pause
exit /b

:no_python
echo Python が見つかりません。
echo.
choice /c YN /m "Python を winget で入れますか（Y＝入れる / N＝やめる）"
if errorlevel 2 goto :manual
winget install -e --id Python.Python.3.13 --scope user --accept-package-agreements --accept-source-agreements || goto :manual
if exist "%LOCALAPPDATA%\Programs\Python\Python313\python.exe" (
  echo.
  "%LOCALAPPDATA%\Programs\Python\Python313\python.exe" -m venv .venv || goto :err
  goto :venv_ok
)
:manual
echo.
echo https://www.python.org/downloads/ から Python 3.11 以上を入れてから、もう一度 setup.bat を開いてください。
echo （入れるときに「Add python.exe to PATH」にチェック）
pause
exit /b 1

:err
echo.
echo 準備に失敗しました。上に出ているメッセージを確かめてください。
pause
exit /b 1
