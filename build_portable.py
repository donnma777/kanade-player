"""配る用の ZIP を作る：Python（python.org のインストール不要版）と部品を中に入れて、展開してすぐ使えるようにする。

  .venv\\Scripts\\python.exe build_portable.py
  → dist\\Kanade-<版>-win64.zip

Python の版は、この .venv と同じにする（部品をそのまま入れられるように）。"""
import compileall
import os
import shutil
import subprocess
import sys
import urllib.request
import zipfile

BASE = os.path.dirname(os.path.abspath(__file__))
VERSION = '0.1.0'
PY = '.'.join(map(str, sys.version_info[:3]))
PY_TAG = f'{sys.version_info[0]}{sys.version_info[1]}'
EMBED_URL = f'https://www.python.org/ftp/python/{PY}/python-{PY}-embed-amd64.zip'
CACHE = os.path.join(BASE, 'build')
OUT = os.path.join(BASE, 'dist')
APP = os.path.join(OUT, 'Kanade')
# 配らないもの（作業用・開発用）
SKIP = {'setup.bat', 'build_portable.py', 'make_icon.py', '.gitignore', '.gitattributes'}

# 起動用（コマンドプロンプトは日本語を読み違えることがあるので、英数字だけで書く）
LAUNCHER = '''@echo off
start "" "%~dp0python\\pythonw.exe" "%~dp0app.py"
'''

FIRST = '''Kanade（奏）
==========

■ 開き方
  「Kanade.cmd」をダブルクリックしてください。
  初めて開くと、スタートメニューとデスクトップに「Kanade」のショートカットができます。
  次からはそこから開けます。

■ はじめに
  開くと設定が出るので、曲の入っているフォルダを選んでください。

■ フォルダを動かしたとき
  もう一度「Kanade.cmd」から開くと、ショートカットが新しい場所に直ります。

■ やめるとき（アンインストール）
  1. 次のコマンドでショートカットを消す（または手で消す）
       python\\python.exe make_shortcut.py --remove
  2. このフォルダごと消す（曲のファイルには触りません。設定とライブラリは data フォルダの中です）

■ くわしく
  https://donnma.com/tool/kanade/
  https://github.com/donnma777/kanade-player
'''


def app_files():
    out = subprocess.run(['git', 'ls-files'], cwd=BASE, capture_output=True, text=True, check=True).stdout.split()
    return [f for f in out if f not in SKIP]


def main():
    if os.path.isdir(OUT):
        shutil.rmtree(OUT)
    os.makedirs(APP)
    os.makedirs(CACHE, exist_ok=True)
    # 1) アプリのファイル（git に入っているもの）
    for f in app_files():
        dst = os.path.join(APP, f)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy2(os.path.join(BASE, f), dst)
    # 2) Python（インストール不要版）
    z = os.path.join(CACHE, os.path.basename(EMBED_URL))
    if not os.path.isfile(z):
        print('Python を取ってきます:', EMBED_URL)
        urllib.request.urlretrieve(EMBED_URL, z)
    pydir = os.path.join(APP, 'python')
    with zipfile.ZipFile(z) as zf:
        zf.extractall(pydir)
    # 部品の場所とアプリの場所を読めるようにする（._pth に書く。import site も有効に）
    with open(os.path.join(pydir, f'python{PY_TAG}._pth'), 'w', encoding='utf-8') as f:
        f.write(f'python{PY_TAG}.zip\n.\nLib\\site-packages\n..\nimport site\n')
    # 3) 部品
    site = os.path.join(pydir, 'Lib', 'site-packages')
    pip = [sys.executable, '-m', 'pip', 'install', '-q', '--disable-pip-version-check', '--no-warn-script-location', '--target', site]
    subprocess.run(pip + ['-r', os.path.join(BASE, 'requirements.txt')], check=True)
    # zeroconf の DLL はスマートアプリコントロールで止められることがあるので、Python だけの版に入れ替える
    env = {**os.environ, 'SKIP_CYTHON': '1'}
    subprocess.run(pip + ['--upgrade', '--force-reinstall', '--no-deps', '--no-binary', 'zeroconf', 'zeroconf'], check=True, env=env)
    shutil.rmtree(os.path.join(site, 'bin'), ignore_errors=True)   # 使わない実行ファイルの入口
    # 4) 起動用・はじめに
    with open(os.path.join(APP, 'Kanade.cmd'), 'w', encoding='utf-8', newline='\r\n') as f:
        f.write(LAUNCHER)
    with open(os.path.join(APP, 'はじめにお読みください.txt'), 'w', encoding='utf-8-sig', newline='\r\n') as f:
        f.write(FIRST)
    # 5) 先に .pyc にしておく（初めて開くのが速くなる）
    compileall.compile_dir(site, quiet=1, workers=0)
    compileall.compile_dir(APP, quiet=1, maxlevels=0)
    # 6) ZIP
    name = os.path.join(OUT, f'Kanade-{VERSION}-win64.zip')
    with zipfile.ZipFile(name, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for root, _dirs, files in os.walk(APP):
            for fn in files:
                p = os.path.join(root, fn)
                zf.write(p, os.path.relpath(p, OUT))
    size = sum(os.path.getsize(os.path.join(r, f)) for r, _, fs in os.walk(APP) for f in fs)
    print(f'できました: {name}（ZIP {os.path.getsize(name) / 1e6:.0f} MB・展開すると {size / 1e6:.0f} MB）')


if __name__ == '__main__':
    main()
