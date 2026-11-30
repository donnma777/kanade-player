"""フォルダの見張り：読み込むフォルダの中でファイルが増えた・消えた・変わったら、少し待ってから読み込み直す。
Windows の ReadDirectoryChangesW を ctypes で使う（中のフォルダも全部）。"""
import ctypes
import os
import threading
import time
from ctypes import wintypes

k32 = ctypes.windll.kernel32
k32.CreateFileW.restype = wintypes.HANDLE
k32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
k32.ReadDirectoryChangesW.argtypes = [wintypes.HANDLE, ctypes.c_void_p, wintypes.DWORD, wintypes.BOOL, wintypes.DWORD,
                                      ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p, ctypes.c_void_p]
k32.CancelIoEx.argtypes = [wintypes.HANDLE, ctypes.c_void_p]
k32.CloseHandle.argtypes = [wintypes.HANDLE]

FILE_LIST_DIRECTORY = 0x1
SHARE_ALL = 0x1 | 0x2 | 0x4
OPEN_EXISTING = 3
FILE_FLAG_BACKUP_SEMANTICS = 0x02000000
INVALID = wintypes.HANDLE(-1).value
# 名前（ファイル・フォルダ）・大きさ・更新日時が変わったとき
NOTIFY = 0x1 | 0x2 | 0x8 | 0x10

QUIET = 8      # 最後に変わってから、この秒数なにも起きなければ読み込む（コピーの途中で読まないように）


class Watcher:
    def __init__(self, on_change):
        self.on_change = on_change   # 落ち着いたら呼ぶ（読み込み）
        self.lock = threading.Lock()
        self.handles = {}            # フォルダ → ハンドル
        self.last = 0.0              # 最後に変わった時刻
        self.pending = False
        self.paused_until = 0.0      # このアプリ自身が書き換えている間は気にしない
        threading.Thread(target=self._settle, daemon=True).start()

    def set_roots(self, roots):
        roots = {os.path.normcase(os.path.abspath(r)): r for r in roots if os.path.isdir(r)}
        with self.lock:
            for key in list(self.handles):
                if key not in roots:
                    self._stop(key)
            for key, r in roots.items():
                if key not in self.handles:
                    self._start(key, r)

    def pause(self, seconds=5):
        """アプリ自身がファイルを書き換えるとき（タグの保存・名前の整理など）は見張りを少し止める"""
        self.paused_until = max(self.paused_until, time.time() + seconds)

    def _start(self, key, root):
        h = k32.CreateFileW(root, FILE_LIST_DIRECTORY, SHARE_ALL, None, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, None)
        if h in (None, INVALID):
            print('フォルダを見張れません:', root)
            return
        self.handles[key] = h
        threading.Thread(target=self._loop, args=(key, h), daemon=True).start()

    def _stop(self, key):
        h = self.handles.pop(key, None)
        if h:
            k32.CancelIoEx(h, None)
            k32.CloseHandle(h)

    def _loop(self, key, h):
        buf = ctypes.create_string_buffer(64 * 1024)
        got = wintypes.DWORD()
        while self.handles.get(key) == h:
            ok = k32.ReadDirectoryChangesW(h, buf, len(buf), True, NOTIFY, ctypes.byref(got), None, None)
            if not ok:
                break   # 止めた・フォルダが消えた
            if time.time() < self.paused_until:
                continue
            with self.lock:
                self.last = time.time()
                self.pending = True

    def _settle(self):
        while True:
            time.sleep(2)
            if self.pending and time.time() - self.last >= QUIET and time.time() >= self.paused_until:
                self.pending = False
                try:
                    if self.on_change() is False:   # ほかの読み込み中：あとでもう一度
                        self.pending = True
                        self.last = time.time()
                except Exception as e:
                    print('読み込み直せませんでした:', e)
