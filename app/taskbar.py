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
gdi32 = ctypes.windll.gdi32
dwmapi = ctypes.windll.dwmapi

# タスクバーのサムネイル（マウスを乗せたときの小さい画面）を自分で描く：ジャケット・曲名・アーティスト
WM_DWMSENDICONICTHUMBNAIL, WM_DWMSENDICONICLIVEPREVIEWBITMAP = 0x0323, 0x0326
DWMWA_FORCE_ICONIC_REPRESENTATION, DWMWA_HAS_ICONIC_BITMAP = 7, 10
gdi32.CreateDIBSection.restype = wintypes.HBITMAP
dwmapi.DwmSetIconicThumbnail.argtypes = [wintypes.HWND, wintypes.HBITMAP, wintypes.DWORD]
dwmapi.DwmSetIconicLivePreviewBitmap.argtypes = [wintypes.HWND, wintypes.HBITMAP, ctypes.c_void_p, wintypes.DWORD]
FONT_DIR = os.path.join(os.environ.get('WINDIR', r'C:\Windows'), 'Fonts')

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
        # サムネイルは自分で描く（画面の縮小ではなく、ジャケットと曲名）
        self.info = {}
        on = wintypes.BOOL(1)
        for attr in (DWMWA_FORCE_ICONIC_REPRESENTATION, DWMWA_HAS_ICONIC_BITMAP):
            dwmapi.DwmSetWindowAttribute(wintypes.HWND(hwnd), attr, ctypes.byref(on), ctypes.sizeof(on))

    def set_info(self, title='', artist='', album='', art=None):
        """再生中の曲が変わったとき（art はジャケットの画像のバイト列）。次にマウスを乗せたときに描き直す"""
        self.info = {'title': title, 'artist': artist, 'album': album, 'art': art}
        dwmapi.DwmInvalidateIconicBitmaps(wintypes.HWND(self.hwnd))

    def _send_bitmap(self, w, h, live):
        hbmp = _hbitmap(render_card(self.info, w, h, big=live))
        try:
            if live:
                dwmapi.DwmSetIconicLivePreviewBitmap(wintypes.HWND(self.hwnd), hbmp, None, 0)
            else:
                dwmapi.DwmSetIconicThumbnail(wintypes.HWND(self.hwnd), hbmp, 0)
        finally:
            gdi32.DeleteObject(hbmp)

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
            elif msg == WM_DWMSENDICONICTHUMBNAIL:
                self._send_bitmap((lp >> 16) & 0xFFFF, lp & 0xFFFF, False)   # 上の 16 ビットが幅、下が高さ（いちばん大きい大きさ）
                return 0
            elif msg == WM_DWMSENDICONICLIVEPREVIEWBITMAP:
                r = wintypes.RECT()
                user32.GetClientRect(wintypes.HWND(hwnd), ctypes.byref(r))
                self._send_bitmap(max(r.right, 320), max(r.bottom, 200), True)
                return 0
            elif msg == self.msg_created:
                # エクスプローラーが起動し直したら、ボタンを付け直す
                self.added = False
                self.add()
        except Exception as e:
            print('タスクバーのボタン:', e)
        return comctl32.DefSubclassProc(hwnd, msg, wp, lp)


# ---------- サムネイルの絵 ----------

def _font(size, bold=False):
    from PIL import ImageFont
    for name in (('YuGothB.ttc', 'meiryob.ttc') if bold else ('YuGothM.ttc', 'meiryo.ttc')) + ('segoeui.ttf',):
        p = os.path.join(FONT_DIR, name)
        if os.path.isfile(p):
            try:
                return ImageFont.truetype(p, size)
            except OSError:
                pass
    return ImageFont.load_default()


def _fit(draw, text, font, width):
    """幅に収まらなければ「…」で切る"""
    if draw.textlength(text, font=font) <= width:
        return text
    while text and draw.textlength(text + '…', font=font) > width:
        text = text[:-1]
    return text + '…'


def render_card(info, w, h, big=False):
    """ジャケット（左）と曲名・アーティスト・アルバム（右）。曲がなければアイコンと「Kanade」"""
    import io
    from PIL import Image, ImageDraw
    w, h = max(int(w), 60), max(int(h), 40)
    im = Image.new('RGB', (w, h), (18, 19, 24))
    d = ImageDraw.Draw(im)
    pad = max(6, h // 14)
    side = h - pad * 2
    art = None
    if info.get('art'):
        try:
            art = Image.open(io.BytesIO(info['art'])).convert('RGB')
        except Exception:
            art = None
    if art is None:
        try:
            art = Image.open(os.path.join(BASE, 'static', 'icon.png')).convert('RGB')
        except Exception:
            art = None
    if big:   # のぞき見（大きいプレビュー）：真ん中にジャケット、下に文字
        side = min(int(h * 0.62), int(w * 0.6))
        x0, y0 = (w - side) // 2, int(h * 0.08)
        if art:
            im.paste(art.resize((side, side), Image.LANCZOS), (x0, y0))
        lines = [(info.get('title') or 'Kanade', True, max(16, h // 18)), (info.get('artist') or '', False, max(12, h // 26)),
                 (info.get('album') or '', False, max(11, h // 30))]
        y = y0 + side + max(8, h // 40)
        for text, bold, size in lines:
            if not text:
                continue
            f = _font(size, bold)
            t = _fit(d, text, f, w - pad * 4)
            d.text(((w - d.textlength(t, font=f)) / 2, y), t, font=f, fill=(240, 240, 245) if bold else (165, 170, 185))
            y += size + max(4, size // 3)
        return im
    if art:
        im.paste(art.resize((side, side), Image.LANCZOS), (pad, pad))
    x = pad * 2 + side
    tw = w - x - pad
    if tw < 30:   # 細すぎるときはジャケットだけ
        return im
    title = info.get('title') or 'Kanade'
    sub = [s for s in (info.get('artist'), info.get('album')) if s]
    ts, ss = max(11, h // 7), max(9, h // 10)
    ft, fs = _font(ts, True), _font(ss)
    # 曲名は 2 行まで（長い曲名を折り返す）
    rows, rest = [], title
    for _ in range(2):
        if not rest:
            break
        if d.textlength(rest, font=ft) <= tw or len(rows) == 1:
            rows.append(_fit(d, rest, ft, tw))
            rest = ''
            break
        n = len(rest)
        while n > 1 and d.textlength(rest[:n], font=ft) > tw:
            n -= 1
        sp = rest.rfind(' ', 0, n + 1)   # 英語などは、単語の途中で切らない（空白で折り返す）
        if sp > n // 3:
            n = sp
        rows.append(rest[:n].rstrip())
        rest = rest[n:].lstrip()
    block = len(rows) * (ts + 3) + len(sub) * (ss + 3)
    y = max(pad, (h - block) // 2)
    for r in rows:
        d.text((x, y), r, font=ft, fill=(240, 240, 245))
        y += ts + 3
    for s in sub:
        d.text((x, y), _fit(d, s, fs, tw), font=fs, fill=(165, 170, 185))
        y += ss + 3
    return im


class _BITMAPINFOHEADER(ctypes.Structure):
    _fields_ = [('biSize', wintypes.DWORD), ('biWidth', ctypes.c_long), ('biHeight', ctypes.c_long), ('biPlanes', wintypes.WORD),
                ('biBitCount', wintypes.WORD), ('biCompression', wintypes.DWORD), ('biSizeImage', wintypes.DWORD),
                ('biXPelsPerMeter', ctypes.c_long), ('biYPelsPerMeter', ctypes.c_long), ('biClrUsed', wintypes.DWORD),
                ('biClrImportant', wintypes.DWORD)]


def _hbitmap(im):
    """Pillow の画像 → 32 ビットの HBITMAP（上から下へ。不透明）"""
    im = im.convert('RGBA')
    w, h = im.size
    bi = _BITMAPINFOHEADER(ctypes.sizeof(_BITMAPINFOHEADER), w, -h, 1, 32, 0, 0, 0, 0, 0, 0)
    bits = ctypes.c_void_p()
    hbmp = gdi32.CreateDIBSection(None, ctypes.byref(bi), 0, ctypes.byref(bits), None, 0)
    data = im.tobytes('raw', 'BGRA')
    ctypes.memmove(bits, data, len(data))
    return hbmp
