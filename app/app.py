"""Kanade（奏）のアプリ本体。自分のウィンドウ（Edge WebView2）で開く。
pythonw.exe で起動すると黒いウィンドウは出ない。"""
import ctypes
import asyncio
import json
import os
import sys
import threading
import urllib.request

BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(BASE)   # 一番上のフォルダ（data・.venv・配る用の Kanade.exe・python はここ）
DATA = os.path.join(ROOT, 'data')
ICON = os.path.join(BASE, 'static', 'icon.ico')
WIN_STATE = os.path.join(DATA, 'window.json')
from make_shortcut import APP_ID  # noqa: E402  アプリの ID（ショートカットにも同じものを書く）
os.makedirs(DATA, exist_ok=True)

# pythonw では print やエラーの出し先がないので、ログに書く
if sys.stdout is None or sys.stderr is None:
    _log = open(os.path.join(DATA, 'app.log'), 'a', encoding='utf-8', buffering=1)
    sys.stdout = sys.stderr = _log

if __name__ == '__main__':   # エクスプローラーから開いたとき、もう開いていればすぐ渡して終わる
    import filereg  # noqa: E402
    import portconf  # noqa: E402
    _mode, _paths = filereg.parse_args(sys.argv[1:], ('open', 'next'))
    if _paths and filereg.forward(portconf.read(), {'paths': _paths, 'mode': _mode}):
        sys.exit(0)

import webview  # noqa: E402

import server  # noqa: E402
import tray  # noqa: E402


def message(text):
    ctypes.windll.user32.MessageBoxW(None, text, 'Kanade', 0x40)


def send_to_running_app(paths, mode):
    """もう開いている Kanade に、エクスプローラーで開いた曲を渡す（起動の途中かもしれないので少し待つ）"""
    import time
    body = json.dumps({'paths': paths, 'mode': mode}).encode('utf-8')
    for _ in range(30):
        req = urllib.request.Request(server.URL + 'api/open-files', data=body, method='POST',
                                     headers={'X-MP': '1', 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(req, timeout=5):
                return True
        except Exception:
            time.sleep(0.5)
    return False


def ask_running_app_to_focus():
    req = urllib.request.Request(server.URL + 'api/focus', data=b'{}', method='POST',
                                 headers={'X-MP': '1', 'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=3):
            return True
    except Exception:
        return False


def load_state():
    try:
        with open(WIN_STATE, encoding='utf-8') as f:
            st = json.load(f)
        # 画面の外に出ていたら使わない
        sw, sh = ctypes.windll.user32.GetSystemMetrics(78), ctypes.windll.user32.GetSystemMetrics(79)
        vx, vy = ctypes.windll.user32.GetSystemMetrics(76), ctypes.windll.user32.GetSystemMetrics(77)
        if not (vx - 100 <= st['x'] < vx + sw - 100 and vy - 10 <= st['y'] < vy + sh - 100):
            st.pop('x'), st.pop('y')
        return st
    except Exception:
        return {}


def save_state(win):
    try:
        st = {'width': win.width, 'height': win.height, 'x': win.x, 'y': win.y}
        if st['width'] > 300 and st['height'] > 200 and st['x'] > -10000:
            try:
                with open(WIN_STATE, encoding='utf-8') as f:
                    old = json.load(f)
                if 'mini' in old:
                    st['mini'] = old['mini']   # ミニプレイヤーの位置は残す
            except Exception:
                pass
            with open(WIN_STATE, 'w', encoding='utf-8') as f:
                json.dump(st, f)
    except Exception:
        pass


def on_ui_thread(win, fn):
    from System import Action
    form = win.native
    if form is not None:
        form.Invoke(Action(fn))


def setup_window(win):
    """ウィンドウが出たあと：アイコンを付けて、タイトルバーを暗くする"""
    def apply():
        from System.Drawing import Icon
        win.native.Icon = Icon(ICON)
        hwnd = ctypes.c_void_p(win.native.Handle.ToInt64())
        dwm = ctypes.windll.dwmapi
        for attr, value in ((20, 1),               # 暗いタイトルバー
                            (35, 0x00221B19)):     # タイトルバーの色（#191b22、BGR の順）
            v = ctypes.c_int(value)
            dwm.DwmSetWindowAttribute(hwnd, attr, ctypes.byref(v), ctypes.sizeof(v))
    try:
        on_ui_thread(win, apply)
    except Exception as e:
        print('アイコンを付けられませんでした:', e)


_keep = []  # .NET に渡した関数が消されないように持っておく


def allow_own_media(win):
    """再生機器の名前を出すには、ブラウザの決まりで「マイクの許可」が要る。
    自分の画面（127.0.0.1:ポート）からの求めだけ、確認を出さずに許可する。録音はしない"""
    def apply():
        from Microsoft.Web.WebView2.Core import CoreWebView2PermissionKind, CoreWebView2PermissionState
        core = win.native.browser.webview.CoreWebView2

        def on_permission(sender, args):
            if args.Uri.startswith(server.URL) and args.PermissionKind == CoreWebView2PermissionKind.Microphone:
                args.State = CoreWebView2PermissionState.Allow
                try:
                    args.SavesInProfile = True  # 覚えておけば、次からはマイクを開かずに機器の名前が読める
                except Exception:
                    pass
        _keep.append(on_permission)
        core.PermissionRequested += on_permission
    try:
        on_ui_thread(win, apply)
    except Exception as e:
        print('マイクの許可の設定ができませんでした:', e)


def focus(win):
    def apply():
        from System.Windows.Forms import FormWindowState
        form = win.native
        if not form.Visible:   # タスクトレイにしまってある
            form.Show()
        if form.WindowState == FormWindowState.Minimized:
            form.WindowState = FormWindowState.Normal
        form.Activate()
        form.TopMost = True   # 前に出すための小技
        form.TopMost = False
    try:
        on_ui_thread(win, apply)
    except Exception as e:
        print('前に出せませんでした:', e)


# このアプリから始めたドラッグ（並べ替え・プレイリストへ足すなど）。自分の窓に落ちたときは取り込みにしない
_own_drag = {'paths': set(), 'until': 0.0}


def own_drop(paths, now=None):
    """落とされたファイルが、このアプリからドラッグし始めた曲か（ドラッグ中か、終わって 5 秒以内）"""
    import time
    now = time.time() if now is None else now
    norm = {os.path.normcase(os.path.normpath(p)) for p in paths}
    return bool(norm) and now <= _own_drag['until'] and norm <= _own_drag['paths']


def drag_files(win, paths):
    """曲のファイルを、Windows のドラッグで外（デスクトップ・エクスプローラーなど）へ渡す。
    外へは必ずコピーだけ（移動にすると、ライブラリから曲が消えてしまうため）。終わったら画面に知らせる"""
    from System import Action, Array, String
    from System.Windows.Forms import DataFormats, DataObject, DragDropEffects

    def button_down():
        u = ctypes.windll.user32
        vk = 0x02 if u.GetSystemMetrics(23) else 0x01   # 左右を入れ替えている人は右ボタン
        return bool(u.GetAsyncKeyState(vk) & 0x8000)

    def apply():
        try:
            # もうボタンを離していたら始めない（離したあとに始めると、次にマウスを動かした場所へ落ちてしまう）
            if not button_down():
                return
            import time
            _own_drag['paths'] = {os.path.normcase(os.path.normpath(p)) for p in paths}
            _own_drag['until'] = float('inf')   # ドラッグのあいだはずっと
            data = DataObject(DataFormats.FileDrop, Array[String](paths))
            r = win.native.DoDragDrop(data, DragDropEffects.Copy)
            print('ドラッグ:', len(paths), '曲 →', r, flush=True)
        except Exception as e:
            print('ドラッグできませんでした:', e, flush=True)
        finally:
            if _own_drag['until'] == float('inf'):
                import time
                _own_drag['until'] = time.time() + 5   # 窓の「落とされた」の知らせは少し遅れて届くことがある
            server.EVENTS.publish('dragend', {}, to='main')
    win.native.BeginInvoke(Action(apply))   # 待たない（ドラッグが終わるまで戻らないため）


def clipboard_files(win, paths):
    """曲のファイルをクリップボードへ（エクスプローラーで Ctrl+V するとコピーされる）"""
    def apply():
        from System.Collections.Specialized import StringCollection
        from System.Windows.Forms import Clipboard
        sc = StringCollection()
        for p in paths:
            sc.Add(p)
        Clipboard.SetFileDropList(sc)
    on_ui_thread(win, apply)


_share_state = {'manager': None, 'handler': None, 'items': [], 'title': '', 'apartment_initialized': False}


def share_files(win, paths, title):
    """選んだ音源ファイルを Windows の共有画面へ渡す。"""
    try:
        from winrt.windows.storage import StorageFile
        from winrt.windows.applicationmodel.datatransfer.interop import get_for_window, show_share_ui_for_window
    except ImportError as e:
        raise RuntimeError('共有機能の部品を読み込めませんでした。開発版は setup.bat を再実行してください。') from e

    async def load_items():
        items = []
        for path in paths:
            items.append(await StorageFile.get_file_from_path_async(path))
        return items

    items = asyncio.run(load_items())
    _share_state['items'] = items
    _share_state['title'] = title[:200]

    def apply():
        if not _share_state['apartment_initialized']:
            from winrt.runtime import ApartmentType, init_apartment
            init_apartment(ApartmentType.SINGLE_THREADED)
            _share_state['apartment_initialized'] = True
        hwnd = win.native.Handle.ToInt64()
        manager = _share_state['manager']
        if manager is None:
            manager = get_for_window(hwnd)

            def on_data_requested(_sender, args):
                data = args.request.data
                data.properties.title = _share_state['title'] or 'Kanade から共有'
                data.properties.description = 'Kanade のライブラリから共有した音楽ファイル'
                data.set_storage_items(_share_state['items'])

            _share_state['manager'] = manager
            _share_state['handler'] = on_data_requested
            manager.add_data_requested(on_data_requested)
        show_share_ui_for_window(hwnd)

    on_ui_thread(win, apply)


def setup_drop(win):
    """エクスプローラーから曲・フォルダを落とされたとき、その場所を画面へ知らせる（画面からは場所が見えないため）。
    pywebview が WebView2 から本当の場所を受け取ってくれる（pywebviewFullPath）"""
    from webview.dom import DOMEventHandler

    def on_drop(e):
        try:
            files = (e.get('dataTransfer') or {}).get('files') or []
            paths = [f.get('pywebviewFullPath') for f in files if f.get('pywebviewFullPath')]
            if paths and not own_drop(paths):   # 自分の曲を窓の中で動かしただけなら取り込まない
                server.EVENTS.publish('drop', {'paths': paths}, to='main')
        except Exception as ex:
            print('ドロップを受け取れませんでした:', ex)
    try:
        win.dom.document.events.drop += DOMEventHandler(on_drop, prevent_default=True)
    except Exception as e:
        print('ドロップの受け取りを始められませんでした:', e)


STATE_LISTENERS = []   # 再生の様子が変わったとき（タスクバーのボタン・タスクトレイの文字）


def setup_taskbar(win):
    """タスクバーのアイコンにマウスを乗せたときの「前・再生/一時停止・次」のボタン"""
    import taskbar
    holder = {}

    def apply():
        hwnd = win.native.Handle.ToInt64()
        holder['bar'] = taskbar.ThumbBar(hwnd, lambda cmd: server.remote_command(cmd))
    try:
        on_ui_thread(win, apply)
    except Exception as e:
        print('タスクバーのボタンを付けられませんでした:', e)
        return

    def on_state(st):
        bar = holder.get('bar')
        if not bar:
            return
        # サムネイルの絵（ジャケット・曲名・アーティスト）：曲が変わったときだけ、ジャケットを読んで描き直す
        key = (st.get('id'), st.get('title'), st.get('artist'), st.get('album'), st.get('art'))
        if key != holder.get('card'):
            holder['card'] = key

            def load_card():
                art = None
                if st.get('art'):
                    try:
                        # 大きいほうのジャケット（のぞき見で大きく出すので）
                        with urllib.request.urlopen(server.URL + st['art'].lstrip('/').replace('thumb/', 'cover/', 1), timeout=5) as r:
                            art = r.read()
                    except Exception:
                        pass
                from System import Action
                info = dict(title=st.get('title') or '', artist=st.get('artist') or '', album=st.get('album') or '', art=art)
                try:
                    win.native.BeginInvoke(Action(lambda: bar.set_info(**info)))
                except Exception as e:
                    print('タスクバーのサムネイル:', e)
            threading.Thread(target=load_card, daemon=True).start()
        want = {'playing': bool(st.get('playing')), 'has_prev': bool(st.get('id')),
                'has_next': bool(st.get('has_next'))}
        if all(bar.state.get(k) == v for k, v in want.items()):
            return
        from System import Action
        try:
            win.native.BeginInvoke(Action(lambda: bar.update(**want)))
        except Exception as e:
            print('タスクバーのボタン:', e)
    STATE_LISTENERS.append(on_state)


class Mini:
    """ミニプレイヤーのウィンドウ（いつも前に出る小さいウィンドウ）"""
    def __init__(self, main):
        self.main = main
        self.win = None
        self.lock = threading.RLock()   # destroy() の中から closing が呼ばれても止まらないように

    def set(self, on):
        if not on:
            # 閉じる：鍵は持ったまま destroy しない（closing の処理が鍵を待って止まるため）
            with self.lock:
                w, self.win = self.win, None
            if w is not None:
                self._save(w)
                try:
                    w.destroy()
                except Exception as e:
                    print('ミニプレイヤーを閉じられませんでした:', e)
            return
        with self.lock:
            if self.win is None:
                st = load_state().get('mini', {})
                # 歌詞の 1 行が入る高さ（前の版で小さく覚えていても、ここまでは広げる）
                self.win = webview.create_window(
                    'ミニプレイヤー', server.URL + 'static/mini.html', width=max(st.get('width', 420), 360),
                    height=max(st.get('height', 180), 170),
                    x=st.get('x'), y=st.get('y'), min_size=(340, 165), on_top=True,
                    background_color='#121318', text_select=False)
                w = self.win
                w.events.shown += lambda: setup_window(w)
                w.events.closing += lambda: self._closing(w)
                minimize(self.main)
            else:
                focus(self.win)

    def _save(self, w):
        try:
            st = load_state()
            st['mini'] = {'width': w.width, 'height': w.height, 'x': w.x, 'y': w.y}
            if st['mini']['x'] > -10000:
                with open(WIN_STATE, 'w', encoding='utf-8') as f:
                    json.dump(st, f)
        except Exception:
            pass

    def _closing(self, w):
        # ミニプレイヤーの × で閉じたら、本体を出す
        with self.lock:
            mine = self.win is w
            if mine:
                self.win = None
        if mine:
            self._save(w)
        focus(self.main)


def minimize(win):
    def apply():
        from System.Windows.Forms import FormWindowState
        win.native.WindowState = FormWindowState.Minimized
    try:
        on_ui_thread(win, apply)
    except Exception as e:
        print('しまえませんでした:', e)


def portable_shortcut():
    """配る用の ZIP（Python ごと入り）で初めて開いたとき・フォルダを動かしたとき：ショートカットを作る（作り直す）"""
    if not os.path.isfile(os.path.join(ROOT, 'Kanade.exe')):
        return
    flag = os.path.join(DATA, 'shortcut.txt')
    try:
        with open(flag, encoding='utf-8') as f:
            if f.read().strip() == ROOT:
                return
    except OSError:
        pass

    def run():
        try:
            import make_shortcut
            make_shortcut.main()
            with open(flag, 'w', encoding='utf-8') as f:
                f.write(ROOT)
        except Exception as e:
            print('ショートカットを作れませんでした:', e)
    threading.Thread(target=run, daemon=True).start()


def tag_media_windows():
    """WebView2 のウィンドウに Kanade のアプリの ID を付け続ける（Windows のメディア表示に「Kanade」と出るように）。
    後から作られるウィンドウもあるので、20 秒ごとに付け直す"""
    import time
    import winid
    while True:
        try:
            winid.tag_webview_windows(APP_ID)
        except Exception as e:
            print('WebView2 のウィンドウにアプリの ID を付けられませんでした:', e)
            return
        time.sleep(20)


def pick_folder(win):
    kind = getattr(getattr(webview, 'FileDialog', None), 'FOLDER', None) or webview.FOLDER_DIALOG
    r = win.create_file_dialog(kind)
    if not r:
        return None
    return os.path.normpath(r[0] if isinstance(r, (list, tuple)) else r)


def save_file(win, filename, types=('CSV Files (*.csv)',)):
    kind = getattr(webview, 'SAVE_DIALOG', None) or webview.FileDialog.SAVE
    result = win.create_file_dialog(kind, save_filename=filename, file_types=types)
    if not result:
        return None
    return os.path.normpath(result[0] if isinstance(result, (list, tuple)) else result)


def main():
    # タスクバーで Python と別のアプリとして扱わせる
    try:
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(APP_ID)
    except Exception:
        pass

    # Windows にサインインしたときに開いた（スタートアップのショートカット。Kanade.exe からは「startup」）
    startup = '--startup' in sys.argv or sys.argv[1:] == ['startup']
    import filereg
    mode, paths = filereg.parse_args(sys.argv[1:], ('open', 'next'))   # エクスプローラーの「プログラムから開く」・右クリックから
    httpd = server.create_server()
    if httpd is None:
        if paths and send_to_running_app(paths, mode):
            return
        # もう起動している（サインインのときなら、前に出さずにそのまま終わる）
        if startup:
            return
        if not ask_running_app_to_focus():
            message(f'ポート {server.PORT} をほかのソフトが使っているため起動できません。'
                    f'（data フォルダの port.json を消すと 8765 に戻ります）')
        return
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    threading.Thread(target=server.filereg_refresh, daemon=True).start()
    if paths:
        server.open_files(paths, mode)   # 画面ができたら、画面のほうから取りに来る
    server.MCP_HTTP.autostart()   # 設定で「別の PC の AI から使う」をオンにしていれば
    portable_shortcut()

    def app_id_on_shortcut():
        try:
            import make_shortcut
            if make_shortcut.ensure_app_id():
                print('スタートメニューのショートカットにアプリの ID を書きました')
        except Exception as e:
            print('ショートカットにアプリの ID を書けませんでした:', e)
    threading.Thread(target=app_id_on_shortcut, daemon=True).start()   # Windows のメディア表示に「Kanade」と出るように
    try:
        import autostart
        autostart.refresh()   # 自動で開く設定がオンなら、行き先を今の場所に合わせる（フォルダを動かしたとき）
    except Exception as e:
        print('自動で開く設定を確かめられませんでした:', e)

    st = load_state()
    quiet = startup and bool(server.lib.get_setting('autostart_minimized', False))   # サインインのとき、選んでいれば開かずにしまっておく
    to_tray = lambda: bool(server.lib.get_setting('tray_close', True))
    win = webview.create_window(
        'Kanade', server.URL,
        width=st.get('width', 1280), height=st.get('height', 820),
        x=st.get('x'), y=st.get('y'), min_size=(900, 560),
        background_color='#121318', text_select=False,
        hidden=quiet and to_tray(), minimized=quiet and not to_tray())   # トレイを使うならトレイに、使わないなら最小化で
    server.hooks['pick_folder'] = lambda: pick_folder(win)
    server.hooks['save_file'] = lambda filename, types=('CSV Files (*.csv)',): save_file(win, filename, types)
    server.hooks['focus'] = lambda: focus(win)   # タスクトレイにしまってあっても出す
    full = {'on': False}

    def fullscreen(on):
        if on != full['on']:
            full['on'] = on
            win.toggle_fullscreen()
    server.hooks['fullscreen'] = fullscreen
    mini = Mini(win)
    server.hooks['mini'] = mini.set
    server.hooks['drag_files'] = lambda paths: drag_files(win, paths)
    server.hooks['clipboard_files'] = lambda paths: clipboard_files(win, paths)
    server.hooks['share_files'] = lambda paths, title: share_files(win, paths, title)

    def first_hide():
        if not server.lib.get_setting('tray_told', False):
            server.lib.set_setting('tray_told', True)
            tr.notify('タスクトレイにしまいました。曲はこのまま流れます。終わるときは、ここを右クリック →「終了」')

    def tray_menu():
        s = server.remote_state_lean() or {}
        items = [('Kanade を開く', tr.open, {'bold': True}), None]
        if s.get('title'):
            items.append(('♪ ' + s['title'] + (f" — {s['artist']}" if s.get('artist') else ''), None, {}))
        items += [('一時停止' if s.get('playing') else '再生', lambda: server.remote_command('toggle'), {'enabled': bool(s.get('id'))}),
                  ('次の曲', lambda: server.remote_command('next'), {'enabled': bool(s.get('has_next'))}),
                  ('前の曲', lambda: server.remote_command('prev'), {'enabled': bool(s.get('id'))}),
                  None, ('ミニプレイヤー', lambda: mini.set(True), {})]
        return items
    tr = tray.Tray(win, 'Kanade', ICON, tray_menu, close_to_tray=to_tray, on_first_hide=first_hide)
    tip = {}

    def tray_tip(s):
        t = ('Kanade ♪ ' + (s.get('title') or '') + (f" — {s['artist']}" if s.get('artist') else '')) if s.get('id') else 'Kanade'
        if tip.get('t') != t:
            tip['t'] = t
            tr.set_tip(t)
    STATE_LISTENERS.append(tray_tip)
    server.hooks['remote_state'] = lambda s: [f(s) for f in list(STATE_LISTENERS)]
    server.hooks['quit'] = tr.quit   # アンインストールのあと
    win.events.shown += lambda: setup_window(win)
    win.events.shown += lambda: setup_taskbar(win)
    done = []

    def on_loaded():
        setup_drop(win)   # 読み込み直すと消えるので毎回
        if not done:  # 最初に読み込めたとき 1 回だけ（このときには WebView2 の準備ができている）
            done.append(1)
            allow_own_media(win)
            threading.Thread(target=tag_media_windows, daemon=True).start()
    win.events.loaded += on_loaded
    win.events.shown += tr.start

    def on_closing():
        if tr.on_closing() is False:   # タスクトレイにしまった（閉じない。曲は流れたまま）
            return False
        save_state(win)
        mini.set(False)   # 本体を閉じたらミニプレイヤーも
    win.events.closing += on_closing

    webview.start(gui='edgechromium', private_mode=False,
                  storage_path=os.path.join(DATA, 'webview'))
    tr.dispose()
    try:
        server.CAST.disconnect()  # キャストしていたら機器のほうも止める
    except Exception:
        pass
    server.MCP_HTTP.stop()
    httpd.shutdown()


if __name__ == '__main__':
    try:
        main()
    except Exception:
        import traceback
        traceback.print_exc()
        message('起動できませんでした。\n' + os.path.join(DATA, 'app.log') + ' を見てください。')
