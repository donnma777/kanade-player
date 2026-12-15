"""ファイルやフォルダを Windows のごみ箱へ移す（完全には消さない）。

USB メモリ・SD カード・NAS などにはごみ箱がない。そこでごみ箱へ移そうとすると
Windows はそのまま消してしまうことがあるので、先に調べて NoBin を出す（消さない）。
完全に消してよいと決まったら remove(path, permanent=True) で消す。"""
import ctypes
import os
import shutil
import stat
from ctypes import wintypes

FO_DELETE = 3
FOF_SILENT = 0x0004
FOF_NOCONFIRMATION = 0x0010
FOF_ALLOWUNDO = 0x0040        # ごみ箱へ
FOF_NOERRORUI = 0x0400
FOF_WANTNUKEWARNING = 0x4000  # ごみ箱に入らないときは消さずに知らせる
DRIVE_FIXED = 3


class NoBin(OSError):
    """ごみ箱がないドライブ（USB メモリ・SD カード・ネットワークなど）"""

    def __init__(self, msg='ごみ箱がないドライブです'):
        super().__init__(msg)


class SHFILEOPSTRUCTW(ctypes.Structure):
    _fields_ = [('hwnd', wintypes.HWND), ('wFunc', wintypes.UINT),
                ('pFrom', wintypes.LPCWSTR), ('pTo', wintypes.LPCWSTR),
                ('fFlags', ctypes.c_ushort), ('fAnyOperationsAborted', wintypes.BOOL),
                ('hNameMappings', ctypes.c_void_p), ('lpszProgressTitle', wintypes.LPCWSTR)]


def has_bin(path):
    """そのファイルのドライブにごみ箱があるか（内蔵・外付けの HDD／SSD はある。USB メモリ・SD カード・ネットワークはない）"""
    path = os.path.normcase(os.path.abspath(path))
    for p in filter(None, os.environ.get('TRASH_NOBIN', '').split(';')):   # 確かめ用：このフォルダの下はごみ箱がないことにする
        p = os.path.normcase(os.path.abspath(p))
        if path == p or path.startswith(p.rstrip('\\/') + os.sep):
            return False
    drive = os.path.splitdrive(path)[0]
    if not drive or drive.startswith('\\\\'):
        return False
    try:
        return ctypes.windll.kernel32.GetDriveTypeW(drive + '\\') == DRIVE_FIXED
    except (AttributeError, OSError):
        return False


def to_recycle_bin(path):
    path = os.path.abspath(path)
    if not os.path.exists(path):
        raise OSError('見つかりません')
    if not has_bin(path):
        raise NoBin()
    op = SHFILEOPSTRUCTW()
    op.wFunc = FO_DELETE
    op.pFrom = path + '\0'  # 終わりは \0 が2つ（もう1つは ctypes が付ける）
    op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI | FOF_WANTNUKEWARNING
    rc = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
    if rc != 0 or op.fAnyOperationsAborted or os.path.exists(path):
        raise OSError(f'ごみ箱へ移せませんでした（{rc}）')


def _writable(func, p, _exc):
    os.chmod(p, stat.S_IWRITE)
    func(p)


def remove(path, permanent=False):
    """permanent=False：ごみ箱へ（ないドライブなら NoBin）／True：完全に消す"""
    if not permanent:
        return to_recycle_bin(path)
    path = os.path.abspath(path)
    if os.path.isdir(path) and not os.path.islink(path):
        shutil.rmtree(path, onerror=_writable)
    elif os.path.lexists(path):
        try:
            os.remove(path)
        except PermissionError:
            os.chmod(path, stat.S_IWRITE)
            os.remove(path)
    else:
        raise OSError('見つかりません')
