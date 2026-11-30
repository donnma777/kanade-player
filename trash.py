"""ファイルやフォルダを Windows のごみ箱へ移す（完全には消さない）。"""
import ctypes
import os
from ctypes import wintypes

FO_DELETE = 3
FOF_SILENT = 0x0004
FOF_NOCONFIRMATION = 0x0010
FOF_ALLOWUNDO = 0x0040        # ごみ箱へ
FOF_NOERRORUI = 0x0400
FOF_WANTNUKEWARNING = 0x4000  # ごみ箱に入らない場所（ネットワークなど）なら消さずに止める


class SHFILEOPSTRUCTW(ctypes.Structure):
    _fields_ = [('hwnd', wintypes.HWND), ('wFunc', wintypes.UINT),
                ('pFrom', wintypes.LPCWSTR), ('pTo', wintypes.LPCWSTR),
                ('fFlags', ctypes.c_ushort), ('fAnyOperationsAborted', wintypes.BOOL),
                ('hNameMappings', ctypes.c_void_p), ('lpszProgressTitle', wintypes.LPCWSTR)]


def to_recycle_bin(path):
    path = os.path.abspath(path)
    if not os.path.exists(path):
        raise OSError('見つかりません')
    op = SHFILEOPSTRUCTW()
    op.wFunc = FO_DELETE
    op.pFrom = path + '\0'  # 終わりは \0 が2つ（もう1つは ctypes が付ける）
    op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI | FOF_WANTNUKEWARNING
    rc = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
    if rc != 0 or op.fAnyOperationsAborted or os.path.exists(path):
        raise OSError(f'ごみ箱へ移せませんでした（{rc}）')
