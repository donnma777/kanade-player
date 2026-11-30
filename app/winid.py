"""Windows のメディア表示（音量の上に出る「再生中」）に「Kanade」と出るようにする。
音を出しているのは WebView2（msedgewebview2.exe）で、そのままだと Windows には「msedgewebview2.exe」として届き、
「不明なアプリケーション」と出る。WebView2 のウィンドウに Kanade のアプリの ID を付けておくと、その ID で届く。
（名前とアイコンは、同じ ID を書いたスタートメニューのショートカットから Windows が出す：make_shortcut.set_app_id）"""
import ctypes
import os
from ctypes import wintypes, POINTER, Structure, byref, c_ulong, c_ushort, c_void_p, WINFUNCTYPE, HRESULT

user32, shell32, ole32, kernel32 = ctypes.windll.user32, ctypes.windll.shell32, ctypes.windll.ole32, ctypes.windll.kernel32


class _GUID(Structure):
    _fields_ = [('a', c_ulong), ('b', c_ushort), ('c', c_ushort), ('d', ctypes.c_ubyte * 8)]


def _guid(s):
    import uuid
    u = uuid.UUID(s)
    g = _GUID(u.time_low, u.time_mid, u.time_hi_version)
    g.d[:] = list(u.bytes[8:])
    return g


class _PROPERTYKEY(Structure):
    _fields_ = [('fmtid', _GUID), ('pid', c_ulong)]


class _PROPVARIANT(Structure):
    _fields_ = [('vt', c_ushort), ('r1', c_ushort), ('r2', c_ushort), ('r3', c_ushort), ('p', c_void_p), ('pad', c_void_p)]


_IID_STORE = _guid('886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99')   # IPropertyStore
_KEY_APPID = _PROPERTYKEY(_guid('9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3'), 5)   # System.AppUserModel.ID


def set_window_app_id(hwnd, app_id):
    store = c_void_p()
    if shell32.SHGetPropertyStoreForWindow(wintypes.HWND(hwnd), byref(_IID_STORE), byref(store)) != 0 or not store:
        return False
    vtbl = ctypes.cast(ctypes.cast(store, POINTER(c_void_p))[0], POINTER(c_void_p))
    try:
        ole32.CoTaskMemAlloc.restype = c_void_p
        n = (len(app_id) + 1) * 2
        mem = ole32.CoTaskMemAlloc(n)
        ctypes.memmove(mem, ctypes.create_unicode_buffer(app_id), n)
        pv = _PROPVARIANT(31, 0, 0, 0, mem, None)   # VT_LPWSTR
        ok = WINFUNCTYPE(HRESULT, c_void_p, POINTER(_PROPERTYKEY), POINTER(_PROPVARIANT))(vtbl[6])(store, byref(_KEY_APPID), byref(pv)) == 0
        ole32.PropVariantClear(byref(pv))
        return ok
    except OSError:
        return False
    finally:
        WINFUNCTYPE(c_ulong, c_void_p)(vtbl[2])(store)   # Release


class _PROCESSENTRY32W(Structure):
    _fields_ = [('dwSize', wintypes.DWORD), ('cntUsage', wintypes.DWORD), ('th32ProcessID', wintypes.DWORD),
                ('th32DefaultHeapID', ctypes.c_size_t), ('th32ModuleID', wintypes.DWORD), ('cntThreads', wintypes.DWORD),
                ('th32ParentProcessID', wintypes.DWORD), ('pcPriClassBase', ctypes.c_long), ('dwFlags', wintypes.DWORD),
                ('szExeFile', ctypes.c_wchar * 260)]


def _webview_pids(root):
    """root の子・孫の msedgewebview2.exe"""
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    snap = kernel32.CreateToolhelp32Snapshot(0x2, 0)   # TH32CS_SNAPPROCESS
    rows = []
    try:
        e = _PROCESSENTRY32W()
        e.dwSize = ctypes.sizeof(e)
        ok = kernel32.Process32FirstW(snap, byref(e))
        while ok:
            rows.append((e.th32ProcessID, e.th32ParentProcessID, e.szExeFile.lower()))
            ok = kernel32.Process32NextW(snap, byref(e))
    finally:
        kernel32.CloseHandle(snap)
    kids, todo = set(), [root]
    while todo:
        p = todo.pop()
        for pid, ppid, _ in rows:
            if ppid == p and pid not in kids:
                kids.add(pid)
                todo.append(pid)
    return {pid for pid, _, name in rows if pid in kids and name == 'msedgewebview2.exe'}


def tag_webview_windows(app_id, root=None):
    """この Kanade の WebView2 のウィンドウ（メッセージ用の見えないものも）に、アプリの ID を付ける。付けた数を返す"""
    pids = _webview_pids(root or os.getpid())
    if not pids:
        return 0
    ole32.CoInitialize(None)
    hwnds = []

    @WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def cb(h, _):
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(h, byref(pid))
        if pid.value in pids:
            hwnds.append(h)
        return True
    user32.EnumWindows(cb, 0)
    user32.FindWindowExW.restype = wintypes.HWND
    h = None
    while True:   # メッセージ専用のウィンドウ（HWND_MESSAGE の下）
        h = user32.FindWindowExW(wintypes.HWND(-3), h, None, None)
        if not h:
            break
        pid = wintypes.DWORD()
        user32.GetWindowThreadProcessId(h, byref(pid))
        if pid.value in pids:
            hwnds.append(h)
    return sum(1 for h in hwnds if set_window_app_id(h, app_id))
