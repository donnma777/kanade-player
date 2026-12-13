"""配る用の ZIP を作る：Python（python.org のインストール不要版）と部品を中に入れて、展開してすぐ使えるようにする。

  .venv\\Scripts\\python.exe app\\build_portable.py
  → dist\\Kanade-<版>-win64.zip

Python の版は、この .venv と同じにする（部品をそのまま入れられるように）。"""
import compileall
import os
import shutil
import subprocess
import sys
import urllib.request
import zipfile

BASE = os.path.dirname(os.path.abspath(__file__))   # app フォルダ
REPO = os.path.dirname(BASE)                          # リポジトリの一番上
from version import VERSION   # 版は version.py で決める
PY = '.'.join(map(str, sys.version_info[:3]))
PY_TAG = f'{sys.version_info[0]}{sys.version_info[1]}'
EMBED_URL = f'https://www.python.org/ftp/python/{PY}/python-{PY}-embed-amd64.zip'
CACHE = os.path.join(REPO, 'build')
OUT = os.path.join(REPO, 'dist')
APP = os.path.join(OUT, 'Kanade')
# 配らないもの（作業用・開発用）
SKIP = {'app/build_portable.py', 'app/make_icon.py'}

# 起動用：Kanade.exe は python.org の署名つき pythonw.exe を名前だけ変えたもの
# （スマートアプリコントロールは、ネットから落とした .bat・.cmd を実行させないため。署名は名前を変えても有効）。
# 引数なしで起動されたときだけ、site-packages の sitecustomize.py（Python が起動のたびに読む）が app.py を動かす。
BOOT_PY = """\"\"\"Kanade.exe（名前を変えた pythonw.exe）を引数なし（か startup だけ）で開いたとき、app.py を動かす。
ほかの起動（python.exe・ほかの引数つき）では何もしない。\"\"\"
import os
import sys


def _unblock(base):
    # 初めて開いたとき：このフォルダの中のファイルから「ネットから落とした」印（Zone.Identifier）を外す
    # （エクスプローラーの「許可する」と同じ。付いたままだと .NET が部品の DLL を読み込まない）
    flag = os.path.join(base, 'data', 'unblocked.txt')
    if os.path.isfile(flag):
        return
    for root, _dirs, files in os.walk(base):
        for fn in files:
            try:
                os.remove(os.path.join(root, fn) + ':Zone.Identifier')
            except OSError:
                pass
    try:
        os.makedirs(os.path.dirname(flag), exist_ok=True)
        open(flag, 'w').close()
    except OSError:
        pass


def _boot():
    # 引数なし、か「startup」（Windows にサインインしたときに開く）だけのとき
    # （「--startup」は Python がオプションとして止めてしまうので使わない。「startup」はファイル名とみなされるが、ここで先に動かして終わる）
    args = getattr(sys, 'orig_argv', [])[1:]
    if os.path.basename(sys.executable).lower() != 'kanade.exe' or not (args in ([], ['startup']) or args[0] in ('open', 'next')):
        return
    base = os.path.dirname(os.path.abspath(sys.executable))
    app = os.path.join(base, 'app', 'app.py')
    sys.argv = [app, *args]
    os.chdir(base)
    _unblock(base)
    import runpy
    try:
        runpy.run_path(app, run_name='__main__')
    finally:
        os._exit(0)


_boot()
"""
# 起動のときに Python 本体を探すのに要るもの（Kanade.exe と同じ場所に置く）
ROOT_DLLS = ['python3.dll', 'vcruntime140.dll', 'vcruntime140_1.dll']
FIRST = '''Kanade（奏）
==========

■ 開き方
  「Kanade.exe」をダブルクリックしてください。
  初めて開くと、スタートメニューとデスクトップに「Kanade」のショートカットができます。
  次からはそこから開けます。

■ はじめに
  開くと設定が出るので、曲の入っているフォルダを選んでください。

■ フォルダを動かしたとき
  もう一度「Kanade.exe」から開くと、ショートカットが新しい場所に直ります。

■ やめるとき（アンインストール）
  1. 次のコマンドでショートカットを消す（または手で消す）
       python\\python.exe app\\make_shortcut.py --remove
  2. このフォルダごと消す（曲のファイルには触りません。設定とライブラリは data フォルダの中です）

■ くわしく
  https://donnma.com/tool/kanade/
  https://github.com/donnma777/kanade-player
'''


def app_files():
    out = subprocess.run(['git', 'ls-files', 'app', 'README.md'], cwd=REPO, capture_output=True, text=True, check=True).stdout.split()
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
        shutil.copy2(os.path.join(REPO, f), dst)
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
        f.write(f'python{PY_TAG}.zip\n.\nLib\\site-packages\n..\\app\nimport site\n')
    # 3) 部品
    site = os.path.join(pydir, 'Lib', 'site-packages')
    pip = [sys.executable, '-m', 'pip', 'install', '-q', '--disable-pip-version-check', '--no-warn-script-location', '--target', site]
    subprocess.run(pip + ['-r', os.path.join(BASE, 'requirements.txt')], check=True)
    # zeroconf の DLL はスマートアプリコントロールで止められることがあるので、Python だけの版に入れ替える
    env = {**os.environ, 'SKIP_CYTHON': '1'}
    subprocess.run(pip + ['--upgrade', '--force-reinstall', '--no-deps', '--no-binary', 'zeroconf', 'zeroconf'], check=True, env=env)
    shutil.rmtree(os.path.join(site, 'bin'), ignore_errors=True)   # 使わない実行ファイルの入口
    # 4) 起動用（Kanade.exe ＋ Python 本体の DLL ＋ Kanade._pth）・はじめに
    shutil.copy2(os.path.join(pydir, 'pythonw.exe'), os.path.join(APP, 'Kanade.exe'))
    for dll in [f'python{PY_TAG}.dll', *ROOT_DLLS]:
        if os.path.isfile(os.path.join(pydir, dll)):
            shutil.copy2(os.path.join(pydir, dll), os.path.join(APP, dll))
    with open(os.path.join(APP, 'Kanade._pth'), 'w', encoding='utf-8') as f:
        f.write(f'python\\python{PY_TAG}.zip\npython\npython\\Lib\\site-packages\napp\nimport site\n')
    with open(os.path.join(site, 'sitecustomize.py'), 'w', encoding='utf-8') as f:
        f.write(BOOT_PY)
    with open(os.path.join(APP, 'はじめにお読みください.txt'), 'w', encoding='utf-8-sig', newline='\r\n') as f:
        f.write(FIRST)
    # 5) 先に .pyc にしておく（初めて開くのが速くなる）
    compileall.compile_dir(site, quiet=1, workers=0)
    compileall.compile_dir(os.path.join(APP, 'app'), quiet=1, maxlevels=0)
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
