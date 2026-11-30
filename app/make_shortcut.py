"""スタートメニューとデスクトップにショートカットを作る（--remove で消す）。"""
import base64
import os
import subprocess
import sys

BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(BASE)   # 一番上のフォルダ
NAME = 'Kanade'
OLD_NAMES = ['ミュージックプレイヤー']   # 前の名前のショートカットは消す


def ps(script):
    enc = base64.b64encode(script.encode('utf-16-le')).decode('ascii')
    # アプリから呼ぶときに黒い窓を出さない（CREATE_NO_WINDOW）
    subprocess.run(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], check=True,
                   creationflags=0x08000000)


def q(s):
    return "'" + s.replace("'", "''") + "'"


def main():
    target = os.path.join(ROOT, 'Kanade.exe')   # 配る用の ZIP（Python ごと入り）：引数なしで開く
    args = ''
    if not os.path.isfile(target):
        target = os.path.join(ROOT, '.venv', 'Scripts', 'pythonw.exe')   # setup.bat で入れたとき
        args = '"' + os.path.join(BASE, 'app.py') + '"'
    icon = os.path.join(BASE, 'static', 'icon.ico')
    remove = '--remove' in sys.argv
    olds = ', '.join(q(n) for n in OLD_NAMES) or "''"
    script = f'''
$ProgressPreference = 'SilentlyContinue'
$ws = New-Object -ComObject WScript.Shell
foreach ($dir in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))) {{
  foreach ($old in @({olds})) {{
    $o = Join-Path $dir ($old + '.lnk')
    if ($old -and (Test-Path -LiteralPath $o)) {{
      $l = $ws.CreateShortcut($o)
      # このフォルダを指している前の名前のショートカットだけ消す
      if ($l.WorkingDirectory -eq {q(ROOT)} -or $l.WorkingDirectory -eq {q(BASE)}) {{ Remove-Item -LiteralPath $o; "前の名前のショートカットを消しました: $o" }}
    }}
  }}
  $p = Join-Path $dir ({q(NAME)} + '.lnk')
  if ({'$true' if remove else '$false'}) {{ if (Test-Path -LiteralPath $p) {{ Remove-Item -LiteralPath $p; "消しました: $p" }}; continue }}
  $s = $ws.CreateShortcut($p)
  $s.TargetPath = {q(target)}
  $s.Arguments = {q(args)}
  $s.WorkingDirectory = {q(ROOT)}
  $s.IconLocation = {q(icon)} + ',0'
  $s.Description = 'Kanade — 音楽を聴く・タグを付ける'
  $s.Save()
  "作りました: $p"
}}
'''
    ps(script)


if __name__ == '__main__':
    main()
