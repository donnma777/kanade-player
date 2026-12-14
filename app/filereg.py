"""エクスプローラーから開けるようにする（「プログラムから開く」の一覧と、右クリックのメニュー）。
いまのユーザーの分だけ（HKEY_CURRENT_USER\\Software\\Classes）に書くので、管理者の許可は要らない。
ダブルクリックで開くアプリ（既定のアプリ）は変えない。Kasane・Kanade で同じファイルを使う（直したら両方に写す）。"""
import os

CLASSES = r'Software\Classes'
VERSION = '2'   # 登録の形を変えたら上げる（古い登録は「登録し直す」に）。2：フォルダの右クリック・たくさん選んでも出る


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
    exts：拡張子（.jpg など）、verbs：右クリックに出す [(id, 表示, 引数)]。最初の verb が「プログラムから開く」のときの動き。
    folder_verbs：フォルダの右クリックに出す [(id, 表示, 引数)]（設定で外せる）。
    MultiSelectModel=Player：これがないと、16 個以上選んだときにメニューから消える（Windows の決まり）"""
    def __init__(self, app, progid, desc, icon, launch, exts, verbs, folder_verbs=(), reg=None):
        self.app, self.progid, self.desc, self.icon, self.launch = app, progid, desc, icon, launch
        self.exts = sorted({e.lower() if e.startswith('.') else '.' + e.lower() for e in exts})
        self.verbs = verbs
        self.folder_verbs = list(folder_verbs)
        self.reg = reg or backend()

    def command(self, arg):
        return f'{self.launch} {arg} "%1"'

    def _verb_key(self, ext, vid):
        return rf'{CLASSES}\SystemFileAssociations\{ext}\shell\{self.progid}.{vid}'

    def _folder_key(self, vid):
        return rf'{CLASSES}\Directory\shell\{self.progid}.{vid}'

    def _verb(self, k, label, arg):
        r = self.reg
        r.set(k, 'MUIVerb', label)
        r.set(k, 'Icon', self.icon)
        r.set(k, 'MultiSelectModel', 'Player')
        r.set(k + r'\command', '', self.command(arg))

    def register(self, folders=None):
        """folders：フォルダの右クリックにも出すか（None は今のまま。まだ登録していなければ出す）"""
        r, base = self.reg, rf'{CLASSES}\{self.progid}'
        if folders is None:
            st = self.status()
            folders = st['folders'] or not st['registered'] or st['old']
        r.set(base, '', self.desc)
        r.set(base, 'KanadeKasaneVersion', VERSION)
        r.set(base + r'\DefaultIcon', '', self.icon)
        r.set(base + r'\Application', 'ApplicationName', self.app)
        r.set(base + r'\Application', 'ApplicationIcon', self.icon)
        r.set(base + r'\shell\open', 'FriendlyAppName', self.app)   # 「プログラムから開く」の一覧に出る名前
        r.set(base + r'\shell\open', 'MultiSelectModel', 'Player')
        r.set(base + r'\shell\open\command', '', self.command(self.verbs[0][2]))
        for ext in self.exts:
            r.set(rf'{CLASSES}\{ext}\OpenWithProgids', self.progid, '')
            for vid, label, arg in self.verbs:
                self._verb(self._verb_key(ext, vid), label, arg)
        for vid, label, arg in self.folder_verbs:
            if folders:
                self._verb(self._folder_key(vid), label, arg)
            else:
                r.delete_tree(self._folder_key(vid))
        _notify()
        return self.status()

    def unregister(self):
        r = self.reg
        r.delete_tree(rf'{CLASSES}\{self.progid}')
        for ext in self.exts:
            r.delete_value(rf'{CLASSES}\{ext}\OpenWithProgids', self.progid)
            for vid, _label, _arg in self.verbs:
                r.delete_tree(self._verb_key(ext, vid))
        for vid, _label, _arg in self.folder_verbs:
            r.delete_tree(self._folder_key(vid))
        _notify()
        return self.status()

    def status(self):
        """registered：登録してある、moved：登録はあるが別の場所のアプリを指している（フォルダを動かした）、
        old：前の版の形で登録してある、folders：フォルダの右クリックにも出している"""
        cur = self.reg.get(rf'{CLASSES}\{self.progid}\shell\open\command')
        ver = self.reg.get(rf'{CLASSES}\{self.progid}', 'KanadeKasaneVersion')
        fv = self.folder_verbs
        return {'registered': bool(cur), 'moved': bool(cur) and cur != self.command(self.verbs[0][2]),
                'old': bool(cur) and ver != VERSION,
                'folders': bool(fv) and bool(self.reg.get(self._folder_key(fv[0][0]) + r'\command')),
                'can_folders': bool(fv),
                'exts': len(self.exts), 'verbs': [v[1] for v in self.verbs]}


def launch_command(root, base, exe_name):
    """起動のコマンド：配る用（exe_name.exe）があればそれ、なければ .venv の pythonw.exe で app.py"""
    exe = os.path.join(root, exe_name)
    if os.path.isfile(exe):
        return f'"{exe}"'
    pyw = os.path.join(root, '.venv', 'Scripts', 'pythonw.exe')
    return f'"{pyw}" "{os.path.join(base, "app.py")}"'


def forward(port, body):
    """もう開いているアプリに渡す。重いものを読み込む前に 1 回だけ試す
    （たくさん選んで開くと、エクスプローラーはファイルごとにアプリを起動するので、2 つ目からは早く終わるように）"""
    import json
    import urllib.request
    req = urllib.request.Request(f'http://127.0.0.1:{port}/api/open-files', data=json.dumps(body).encode('utf-8'),
                                 method='POST', headers={'X-MP': '1', 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=10):
            return True
    except Exception:
        return False


def parse_args(argv, modes):
    """起動の引数から (mode, paths)。mode は modes の最初の言葉（なければ modes[0]）。ファイルとフォルダを拾う"""
    args = list(argv)
    mode = modes[0]
    if args and args[0] in modes:
        mode = args.pop(0)
    paths = [os.path.abspath(a) for a in args if a not in ('startup', '--startup') and os.path.exists(a)]
    return mode, paths
