"""スタートメニューとデスクトップにショートカットを作る（--remove で消す）。"""
import base64
import os
import subprocess
import sys

BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(BASE)   # 一番上のフォルダ
NAME = 'Kanade'
OLD_NAMES = ['ミュージックプレイヤー']   # 前の名前のショートカットは消す
APP_ID = 'local.musicplayer'   # アプリの ID（app.py と同じ）。ショートカットにも書くと、Windows のメディア表示・通知に「Kanade」と出る


def set_app_id(lnk, app_id=APP_ID):
    """ショートカットにアプリの ID（System.AppUserModel.ID）を書く。
    Windows は、再生中のアプリの名前とアイコンを、同じ ID のスタートメニューのショートカットから出す（ないと「不明なアプリケーション」）。
    .NET（PowerShell の Add-Type）を使わず、Windows の機能を直接呼ぶ（スマート アプリ コントロールに止められないように）"""
    import ctypes
    from ctypes import POINTER, Structure, byref, c_ulong, c_ushort, c_void_p, c_wchar_p, sizeof, WINFUNCTYPE
    from ctypes import HRESULT

    class GUID(Structure):
        _fields_ = [('a', c_ulong), ('b', c_ushort), ('c', c_ushort), ('d', ctypes.c_ubyte * 8)]

    def guid(s):
        import uuid
        u = uuid.UUID(s)
        g = GUID(u.time_low, u.time_mid, u.time_hi_version)
        g.d[:] = list(u.bytes[8:])
        return g

    class PROPERTYKEY(Structure):
        _fields_ = [('fmtid', GUID), ('pid', c_ulong)]

    class PROPVARIANT(Structure):
        _fields_ = [('vt', c_ushort), ('r1', c_ushort), ('r2', c_ushort), ('r3', c_ushort), ('p', c_void_p), ('pad', c_void_p)]

    ole32, shell32 = ctypes.windll.ole32, ctypes.windll.shell32
    ole32.CoInitialize(None)
    iid_store = guid('886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99')   # IPropertyStore
    key = PROPERTYKEY(guid('9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3'), 5)   # System.AppUserModel.ID
    store = c_void_p()
    hr = shell32.SHGetPropertyStoreFromParsingName(c_wchar_p(lnk), None, 2, byref(iid_store), byref(store))   # 2 = GPS_READWRITE
    if hr != 0 or not store:
        raise OSError(f'ショートカットを開けませんでした（{hr & 0xFFFFFFFF:#x}）：{lnk}')
    vtbl = ctypes.cast(ctypes.cast(store, POINTER(c_void_p))[0], POINTER(c_void_p))
    method = lambda i, *args: WINFUNCTYPE(HRESULT, c_void_p, *args)(vtbl[i])
    try:
        n = len(app_id) + 1
        buf = ole32.CoTaskMemAlloc
        buf.restype = c_void_p
        mem = buf(n * 2)
        ctypes.memmove(mem, ctypes.create_unicode_buffer(app_id), n * 2)
        pv = PROPVARIANT(31, 0, 0, 0, mem, None)   # 31 = VT_LPWSTR
        method(6, POINTER(PROPERTYKEY), POINTER(PROPVARIANT))(store, byref(key), byref(pv))   # SetValue
        method(7)(store)   # Commit
        ole32.PropVariantClear(byref(pv))
    finally:
        WINFUNCTYPE(c_ulong, c_void_p)(vtbl[2])(store)   # Release
    assert sizeof(PROPVARIANT) >= 16


def get_app_id(lnk):
    """ショートカットに書いてあるアプリの ID（なければ ''）"""
    r = subprocess.run(['powershell', '-NoProfile', '-Command',
                        f"$f = (New-Object -ComObject Shell.Application).Namespace({q(os.path.dirname(lnk))}); "
                        f"$i = $f.ParseName({q(os.path.basename(lnk))}); if ($i) {{ $i.ExtendedProperty('System.AppUserModel.ID') }}"],
                       capture_output=True, text=True, encoding='utf-8', errors='replace', creationflags=0x08000000)
    return r.stdout.strip()


def ensure_app_id():
    """スタートメニューの Kanade のショートカットに、アプリの ID が書いてなければ書く（前の版で作ったもの）"""
    lnk = os.path.join(os.environ.get('APPDATA', ''), 'Microsoft', 'Windows', 'Start Menu', 'Programs', NAME + '.lnk')
    if os.path.isfile(lnk) and get_app_id(lnk) != APP_ID:
        set_app_id(lnk)
        return True
    return False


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
    if not remove:
        # アプリの ID も書く（Windows のメディア表示に「Kanade」と出るように）
        import glob
        appdata = os.environ.get('APPDATA', '')
        for lnk in glob.glob(os.path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', NAME + '.lnk')):
            try:
                set_app_id(lnk)
            except OSError as e:
                print(e)


if __name__ == '__main__':
    main()
