"""Kanade（奏）のアプリ本体。自分のウィンドウ（Edge WebView2）で開く。
pythonw.exe で起動すると黒いウィンドウは出ない。"""
import ctypes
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
APP_ID = 'local.musicplayer'
os.makedirs(DATA, exist_ok=True)

# pythonw では print やエラーの出し先がないので、ログに書く
if sys.stdout is None or sys.stderr is None:
    _log = open(os.path.join(DATA, 'app.log'), 'a', encoding='utf-8', buffering=1)
    sys.stdout = sys.stderr = _log

import webview  # noqa: E402

import server  # noqa: E402


def message(text):
    ctypes.windll.user32.MessageBoxW(None, text, 'Kanade', 0x40)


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
    自分の画面（127.0.0.1:8765）からの求めだけ、確認を出さずに許可する。録音はしない"""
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
        if form.WindowState == FormWindowState.Minimized:
            form.WindowState = FormWindowState.Normal
        form.Activate()
        form.TopMost = True   # 前に出すための小技
        form.TopMost = False
    try:
        on_ui_thread(win, apply)
    except Exception as e:
        print('前に出せませんでした:', e)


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
            data = DataObject(DataFormats.FileDrop, Array[String](paths))
            r = win.native.DoDragDrop(data, DragDropEffects.Copy)
            print('ドラッグ:', len(paths), '曲 →', r, flush=True)
        except Exception as e:
            print('ドラッグできませんでした:', e, flush=True)
        finally:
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


def setup_drop(win):
    """エクスプローラーから曲・フォルダを落とされたとき、その場所を画面へ知らせる（画面からは場所が見えないため）。
    pywebview が WebView2 から本当の場所を受け取ってくれる（pywebviewFullPath）"""
    from webview.dom import DOMEventHandler

    def on_drop(e):
        try:
            files = (e.get('dataTransfer') or {}).get('files') or []
            paths = [f.get('pywebviewFullPath') for f in files if f.get('pywebviewFullPath')]
            if paths:
                server.EVENTS.publish('drop', {'paths': paths}, to='main')
        except Exception as ex:
            print('ドロップを受け取れませんでした:', ex)
    try:
        win.dom.document.events.drop += DOMEventHandler(on_drop, prevent_default=True)
    except Exception as e:
        print('ドロップの受け取りを始められませんでした:', e)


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
        want = {'playing': bool(st.get('playing')), 'has_prev': bool(st.get('id')),
                'has_next': bool(st.get('has_next'))}
        if all(bar.state.get(k) == v for k, v in want.items()):
            return
        from System import Action
        try:
            win.native.BeginInvoke(Action(lambda: bar.update(**want)))
        except Exception as e:
            print('タスクバーのボタン:', e)
    server.hooks['remote_state'] = on_state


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


def pick_folder(win):
    kind = getattr(getattr(webview, 'FileDialog', None), 'FOLDER', None) or webview.FOLDER_DIALOG
    r = win.create_file_dialog(kind)
    if not r:
        return None
    return os.path.normpath(r[0] if isinstance(r, (list, tuple)) else r)


def main():
    # タスクバーで Python と別のアプリとして扱わせる
    try:
        ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(APP_ID)
    except Exception:
        pass

    httpd = server.create_server()
    if httpd is None:
        # もう起動している
        if not ask_running_app_to_focus():
            message('ポート 8765 をほかのソフトが使っているため起動できません。')
        return
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    server.MCP_HTTP.autostart()   # 設定で「別の PC の AI から使う」をオンにしていれば
    portable_shortcut()

    st = load_state()
    win = webview.create_window(
        'Kanade', server.URL,
        width=st.get('width', 1280), height=st.get('height', 820),
        x=st.get('x'), y=st.get('y'), min_size=(900, 560),
        background_color='#121318', text_select=False)
    server.hooks['pick_folder'] = lambda: pick_folder(win)
    server.hooks['focus'] = lambda: focus(win)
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
    win.events.shown += lambda: setup_window(win)
    win.events.shown += lambda: setup_taskbar(win)
    done = []

    def on_loaded():
        setup_drop(win)   # 読み込み直すと消えるので毎回
        if not done:  # 最初に読み込めたとき 1 回だけ（このときには WebView2 の準備ができている）
            done.append(1)
            allow_own_media(win)
    win.events.loaded += on_loaded
    win.events.closing += lambda: save_state(win)
    win.events.closing += lambda: mini.set(False)   # 本体を閉じたらミニプレイヤーも

    webview.start(gui='edgechromium', private_mode=False,
                  storage_path=os.path.join(DATA, 'webview'))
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
