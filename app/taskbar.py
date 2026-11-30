"""タスクバーのボタン：アイコンにマウスを乗せたときの小さい画面に「前の曲・再生/一時停止・次の曲」を出す。
Windows の ITaskbarList3（ThumbBarAddButtons）を ctypes で直接呼ぶ。押されたら WM_COMMAND が来る。
UI のスレッド（WinForms）から呼ぶこと。"""
import ctypes
import os
from ctypes import wintypes

BASE = os.path.dirname(os.path.abspath(__file__))
ICON_DIR = os.path.join(os.path.dirname(BASE), 'data', 'taskbar')   # 一番上のフォルダの data

user32 = ctypes.windll.user32
ole32 = ctypes.windll.ole32
comctl32 = ctypes.windll.comctl32

WM_COMMAND = 0x0111
THBN_CLICKED = 0x1800
THB_ICON, THB_TOOLTIP, THB_FLAGS = 0x2, 0x4, 0x8
THBF_ENABLED, THBF_DISABLED = 0x0, 0x1
IMAGE_ICON, LR_LOADFROMFILE = 1, 0x10

LRESULT = ctypes.c_ssize_t
SUBCLASSPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM,
                                  ctypes.c_size_t, ctypes.c_size_t)
comctl32.DefSubclassProc.restype = LRESULT
comctl32.DefSubclassProc.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
comctl32.SetWindowSubclass.argtypes = [wintypes.HWND, SUBCLASSPROC, ctypes.c_size_t, ctypes.c_size_t]
user32.LoadImageW.restype = wintypes.HANDLE
user32.LoadImageW.argtypes = [wintypes.HINSTANCE, wintypes.LPCWSTR, wintypes.UINT, ctypes.c_int, ctypes.c_int, wintypes.UINT]
user32.RegisterWindowMessageW.restype = wintypes.UINT


class GUID(ctypes.Structure):
    _fields_ = [('Data1', ctypes.c_ulong), ('Data2', ctypes.c_ushort), ('Data3', ctypes.c_ushort), ('Data4', ctypes.c_ubyte * 8)]

    def __init__(self, s):
        super().__init__()
        ole32.CLSIDFromString(ctypes.c_wchar_p(s), ctypes.byref(self))


class THUMBBUTTON(ctypes.Structure):
    _fields_ = [('dwMask', wintypes.DWORD), ('iId', wintypes.UINT), ('iBitmap', wintypes.UINT),
                ('hIcon', wintypes.HICON), ('szTip', wintypes.WCHAR * 260), ('dwFlags', wintypes.DWORD)]


CLSID_TaskbarList = '{56FDF344-FD6D-11d0-958A-006097C9A090}'
# この PC では ITaskbarList3 を直接頼むと E_NOINTERFACE になる。ITaskbarList4 は ITaskbarList3 を
# そのまま受け継いでいて（関数の並びも同じ）、こちらは作れるので使う
IID_ITaskbarList3 = '{c43dc798-95d1-4bea-9030-bb99e2983a1a}'
# ITaskbarList3 の関数の並び（vtable の番号）
HR_INIT, THUMB_ADD, THUMB_UPDATE = 3, 15, 16

BTN_PREV, BTN_PLAY, BTN_NEXT = 1, 2, 3
_alive = []  # ウィンドウに付けた ThumbBar（消されると Windows から呼ばれたときに落ちる）


def make_icons():
    """白いアイコン（前・再生・一時停止・次）を作っておく（Pillow）"""
    os.makedirs(ICON_DIR, exist_ok=True)
    names = ['prev', 'play', 'pause', 'next']
    if all(os.path.isfile(os.path.join(ICON_DIR, n + '.ico')) for n in names):
        return
    from PIL import Image, ImageDraw
    S = 64

    def draw(name):
        im = Image.new('RGBA', (S, S), (0, 0, 0, 0))
        d = ImageDraw.Draw(im)
        w = (255, 255, 255, 255)
        if name == 'play':
            d.polygon([(18, 10), (18, 54), (54, 32)], fill=w)
        elif name == 'pause':
            d.rectangle([16, 11, 27, 53], fill=w)
            d.rectangle([37, 11, 48, 53], fill=w)
        elif name == 'next':
            d.polygon([(10, 12), (10, 52), (40, 32)], fill=w)
            d.rectangle([42, 12, 51, 52], fill=w)
        elif name == 'prev':
            d.polygon([(54, 12), (54, 52), (24, 32)], fill=w)
            d.rectangle([13, 12, 22, 52], fill=w)
        return im
    for n in names:
        draw(n).save(os.path.join(ICON_DIR, n + '.ico'), sizes=[(16, 16), (20, 20), (24, 24), (32, 32), (48, 48)])


def _call(obj, index, *args, argtypes=()):
    """COM の関数を vtable の番号で呼ぶ"""
    vtbl = ctypes.cast(obj, ctypes.POINTER(ctypes.POINTER(ctypes.c_void_p))).contents
    fn = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_void_p, *argtypes)(vtbl[index])
    return fn(obj, *args)


class ThumbBar:
    def __init__(self, hwnd, on_click):
        self.hwnd = hwnd
        self.on_click = on_click  # on_click('prev' | 'toggle' | 'next')
        self.tb = None
        self.added = False
        self.state = {'playing': False, 'has_prev': True, 'has_next': True}
        make_icons()
        self.icons = {n: user32.LoadImageW(None, os.path.join(ICON_DIR, n + '.ico'), IMAGE_ICON, 0, 0, LR_LOADFROMFILE)
                      for n in ('prev', 'play', 'pause', 'next')}
        self.msg_created = user32.RegisterWindowMessageW('TaskbarButtonCreated')
        self._create()   # 失敗したらここで止まる（ウィンドウには何もしない）
        self._proc = SUBCLASSPROC(self._wndproc)  # 消されないように持っておく
        _alive.append(self)
        comctl32.SetWindowSubclass(hwnd, self._proc, 0x4D50, 0)
        self.add()

    def _create(self):
        p = ctypes.c_void_p()
        hr = ole32.CoCreateInstance(ctypes.byref(GUID(CLSID_TaskbarList)), None, 1,  # CLSCTX_INPROC_SERVER
                                    ctypes.byref(GUID(IID_ITaskbarList3)), ctypes.byref(p))
        if hr != 0:
            raise OSError(f'CoCreateInstance: {hr & 0xFFFFFFFF:#x}')
        self.tb = p
        _call(self.tb, HR_INIT)

    def _buttons(self):
        s = self.state
        arr = (THUMBBUTTON * 3)()
        spec = [(BTN_PREV, 'prev', '前の曲', s['has_prev']),
                (BTN_PLAY, 'pause' if s['playing'] else 'play', '一時停止' if s['playing'] else '再生', True),
                (BTN_NEXT, 'next', '次の曲', s['has_next'])]
        for b, (i, icon, tip, on) in zip(arr, spec):
            b.dwMask = THB_ICON | THB_TOOLTIP | THB_FLAGS
            b.iId = i
            b.hIcon = self.icons[icon]
            b.szTip = tip
            b.dwFlags = THBF_ENABLED if on else THBF_DISABLED
        return arr

    def add(self):
        arr = self._buttons()
        hr = _call(self.tb, THUMB_ADD, wintypes.HWND(self.hwnd), wintypes.UINT(3), arr,
                   argtypes=(wintypes.HWND, wintypes.UINT, ctypes.POINTER(THUMBBUTTON)))
        self.added = hr == 0
        return hr

    def update(self, **state):
        changed = any(self.state.get(k) != v for k, v in state.items())
        self.state.update(state)
        if not changed:
            return 0
        if not self.added:
            return self.add()
        arr = self._buttons()
        return _call(self.tb, THUMB_UPDATE, wintypes.HWND(self.hwnd), wintypes.UINT(3), arr,
                     argtypes=(wintypes.HWND, wintypes.UINT, ctypes.POINTER(THUMBBUTTON)))

    def _wndproc(self, hwnd, msg, wp, lp, uid, ref):
        try:
            if msg == WM_COMMAND and (wp >> 16) & 0xFFFF == THBN_CLICKED:
                cmd = {BTN_PREV: 'prev', BTN_PLAY: 'toggle', BTN_NEXT: 'next'}.get(wp & 0xFFFF)
                if cmd:
                    self.on_click(cmd)
                    return 0
            elif msg == self.msg_created:
                # エクスプローラーが起動し直したら、ボタンを付け直す
                self.added = False
                self.add()
        except Exception as e:
            print('タスクバーのボタン:', e)
        return comctl32.DefSubclassProc(hwnd, msg, wp, lp)
