"""エクスプローラーから開けるようにする（「プログラムから開く」の一覧と、右クリックのメニュー）。
いまのユーザーの分だけ（HKEY_CURRENT_USER\\Software\\Classes）に書くので、管理者の許可は要らない。
ダブルクリックで開くアプリ（既定のアプリ）は変えない。Kasane・Kanade で同じファイルを使う（直したら両方に写す）。"""
import os

CLASSES = r'Software\Classes'


class WinReg:
    """本物の登録（レジストリ）。テストでは同じ形の作り物に差し替える"""
    def __init__(self):
        import winreg
        self.w = winreg

    def set(self, key, name, value):
        with self.w.CreateKeyEx(self.w.HKEY_CURRENT_USER, key, 0, self.w.KEY_SET_VALUE) as k:
            self.w.SetValueEx(k, name, 0, self.w.REG_SZ, value)

    def get(self, key, name=''):
        try:
            with self.w.OpenKey(self.w.HKEY_CURRENT_USER, key) as k:
                return self.w.QueryValueEx(k, name)[0]
        except OSError:
            return None

    def delete_value(self, key, name):
        try:
            with self.w.OpenKey(self.w.HKEY_CURRENT_USER, key, 0, self.w.KEY_SET_VALUE) as k:
                self.w.DeleteValue(k, name)
        except OSError:
            pass

    def delete_tree(self, key):
        try:
            with self.w.OpenKey(self.w.HKEY_CURRENT_USER, key, 0, self.w.KEY_ALL_ACCESS) as k:
                while True:
                    try:
                        sub = self.w.EnumKey(k, 0)
                    except OSError:
                        break
                    self.delete_tree(key + '\\' + sub)
            self.w.DeleteKey(self.w.HKEY_CURRENT_USER, key)
        except OSError:
            pass


class JsonReg:
    """確かめ用の作り物（本物の登録には書かない）。環境変数 FILEREG_FAKE に JSON ファイルの場所を入れると使う"""
    def __init__(self, path):
        self.path = path

    def _load(self):
        import json
        try:
            with open(self.path, encoding='utf-8') as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}

    def _save(self, d):
        import json
        with open(self.path, 'w', encoding='utf-8') as f:
            json.dump(d, f, ensure_ascii=False, indent=1)

    def set(self, key, name, value):
        d = self._load()
        d.setdefault(key.lower(), {})[name] = value
        self._save(d)

    def get(self, key, name=''):
        return self._load().get(key.lower(), {}).get(name)

    def delete_value(self, key, name):
        d = self._load()
        d.get(key.lower(), {}).pop(name, None)
        self._save(d)

    def delete_tree(self, key):
        d, k = self._load(), key.lower()
        self._save({x: v for x, v in d.items() if x != k and not x.startswith(k + '\\')})


def backend():
    fake = os.environ.get('FILEREG_FAKE')
    return JsonReg(fake) if fake else WinReg()


def _notify():
    """エクスプローラーに「関連付けが変わった」と知らせる（すぐメニューに出るように）"""
    if os.environ.get('FILEREG_FAKE'):
        return
    try:
        import ctypes
        ctypes.windll.shell32.SHChangeNotify(0x08000000, 0, None, None)   # SHCNE_ASSOCCHANGED
    except Exception:
        pass


class FileReg:
    """app：表示名（Kasane）、progid：登録の名前（Kasane.Media）、launch：起動のコマンド（引数の前まで）、
    exts：拡張子（.jpg など）、verbs：右クリックに出す [(id, 表示, 引数)]。最初の verb が「プログラムから開く」のときの動き"""
    def __init__(self, app, progid, desc, icon, launch, exts, verbs, reg=None):
        self.app, self.progid, self.desc, self.icon, self.launch = app, progid, desc, icon, launch
        self.exts = sorted({e.lower() if e.startswith('.') else '.' + e.lower() for e in exts})
        self.verbs = verbs
        self.reg = reg or backend()

    def command(self, arg):
        return f'{self.launch} {arg} "%1"'

    def _verb_key(self, ext, vid):
        return rf'{CLASSES}\SystemFileAssociations\{ext}\shell\{self.progid}.{vid}'

    def register(self):
        r, base = self.reg, rf'{CLASSES}\{self.progid}'
        r.set(base, '', self.desc)
        r.set(base + r'\DefaultIcon', '', self.icon)
        r.set(base + r'\Application', 'ApplicationName', self.app)
        r.set(base + r'\Application', 'ApplicationIcon', self.icon)
        r.set(base + r'\shell\open', 'FriendlyAppName', self.app)   # 「プログラムから開く」の一覧に出る名前
        r.set(base + r'\shell\open\command', '', self.command(self.verbs[0][2]))
        for ext in self.exts:
            r.set(rf'{CLASSES}\{ext}\OpenWithProgids', self.progid, '')
            for vid, label, arg in self.verbs:
                k = self._verb_key(ext, vid)
                r.set(k, 'MUIVerb', label)
                r.set(k, 'Icon', self.icon)
                r.set(k + r'\command', '', self.command(arg))
        _notify()
        return self.status()

    def unregister(self):
        r = self.reg
        r.delete_tree(rf'{CLASSES}\{self.progid}')
        for ext in self.exts:
            r.delete_value(rf'{CLASSES}\{ext}\OpenWithProgids', self.progid)
            for vid, _label, _arg in self.verbs:
                r.delete_tree(self._verb_key(ext, vid))
        _notify()
        return self.status()

    def status(self):
        """registered：登録してある、moved：登録はあるが別の場所のアプリを指している（フォルダを動かした）"""
        cur = self.reg.get(rf'{CLASSES}\{self.progid}\shell\open\command')
        return {'registered': bool(cur), 'moved': bool(cur) and cur != self.command(self.verbs[0][2]),
                'exts': len(self.exts), 'verbs': [v[1] for v in self.verbs]}


def launch_command(root, base, exe_name):
    """起動のコマンド：配る用（exe_name.exe）があればそれ、なければ .venv の pythonw.exe で app.py"""
    exe = os.path.join(root, exe_name)
    if os.path.isfile(exe):
        return f'"{exe}"'
    pyw = os.path.join(root, '.venv', 'Scripts', 'pythonw.exe')
    return f'"{pyw}" "{os.path.join(base, "app.py")}"'


def parse_args(argv, modes):
    """起動の引数から (mode, paths)。mode は modes の最初の言葉（なければ modes[0]）。ファイルだけ拾う"""
    args = list(argv)
    mode = modes[0]
    if args and args[0] in modes:
        mode = args.pop(0)
    paths = [os.path.abspath(a) for a in args if a not in ('startup', '--startup') and os.path.isfile(a)]
    return mode, paths
