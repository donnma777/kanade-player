"""CD ドライブを直接読む（Windows の DeviceIoControl を ctypes で）。
目次（TOC）・MusicBrainz のディスク ID・音のデータ（CD-DA）の読み出し・取り出し。"""
import base64
import ctypes
import hashlib
from ctypes import wintypes

k32 = ctypes.windll.kernel32
k32.CreateFileW.restype = wintypes.HANDLE
k32.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
k32.DeviceIoControl.argtypes = [wintypes.HANDLE, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD,
                                ctypes.POINTER(wintypes.DWORD), ctypes.c_void_p]
k32.CloseHandle.argtypes = [wintypes.HANDLE]
k32.GetDriveTypeW.argtypes = [wintypes.LPCWSTR]
k32.GetVolumeInformationW.argtypes = [wintypes.LPCWSTR, wintypes.LPWSTR, wintypes.DWORD, ctypes.c_void_p, ctypes.c_void_p,
                                      ctypes.c_void_p, wintypes.LPWSTR, wintypes.DWORD]

GENERIC_READ = 0x80000000
SHARE_RW = 0x1 | 0x2
OPEN_EXISTING = 3
INVALID = wintypes.HANDLE(-1).value
DRIVE_CDROM = 5

IOCTL_CDROM_READ_TOC = 0x00024000
IOCTL_CDROM_RAW_READ = 0x0002403E
IOCTL_STORAGE_CHECK_VERIFY = 0x002D4800
IOCTL_STORAGE_EJECT_MEDIA = 0x002D4808
IOCTL_STORAGE_LOAD_MEDIA = 0x002D480C

SECTOR = 2352          # CD-DA の 1 セクター（1/75 秒、44.1kHz・16bit・ステレオ 588 サンプル）
FRAMES_PER_SEC = 75
PREGAP = 150           # 最初の 2 秒（MSF の 00:02:00）


class TrackData(ctypes.Structure):
    _fields_ = [('Reserved', ctypes.c_ubyte), ('ControlAdr', ctypes.c_ubyte), ('TrackNumber', ctypes.c_ubyte),
                ('Reserved1', ctypes.c_ubyte), ('Address', ctypes.c_ubyte * 4)]


class CDROM_TOC(ctypes.Structure):
    _fields_ = [('Length', ctypes.c_ubyte * 2), ('FirstTrack', ctypes.c_ubyte), ('LastTrack', ctypes.c_ubyte),
                ('TrackData', TrackData * 100)]


class RAW_READ_INFO(ctypes.Structure):
    _fields_ = [('DiskOffset', ctypes.c_longlong), ('SectorCount', wintypes.ULONG), ('TrackMode', ctypes.c_int)]


CDDA = 2


def drives():
    """CD・DVD のドライブ（'D:' など）"""
    out = []
    mask = k32.GetLogicalDrives()
    for i in range(26):
        if mask & (1 << i):
            d = f'{chr(65 + i)}:'
            if k32.GetDriveTypeW(d + '\\') == DRIVE_CDROM:
                out.append(d)
    return out


class Drive:
    def __init__(self, letter):
        self.letter = letter.rstrip('\\').upper()
        self.h = k32.CreateFileW(f'\\\\.\\{self.letter}', GENERIC_READ, SHARE_RW, None, OPEN_EXISTING, 0, None)
        if self.h in (None, INVALID):
            raise OSError(f'{self.letter} を開けません（{ctypes.GetLastError()}）')

    def close(self):
        if self.h:
            k32.CloseHandle(self.h)
            self.h = None

    def __enter__(self):
        return self

    def __exit__(self, *a):
        self.close()

    def _ioctl(self, code, inbuf=None, outbuf=None):
        got = wintypes.DWORD()
        ok = k32.DeviceIoControl(self.h, code,
                                 ctypes.byref(inbuf) if inbuf is not None else None, ctypes.sizeof(inbuf) if inbuf is not None else 0,
                                 ctypes.byref(outbuf) if outbuf is not None else None, ctypes.sizeof(outbuf) if outbuf is not None else 0,
                                 ctypes.byref(got), None)
        if not ok:
            raise OSError(ctypes.GetLastError(), f'DeviceIoControl {code:#x} に失敗（{ctypes.GetLastError()}）')
        return got.value

    def has_disc(self):
        """入っていれば、入れ替えの回数（CD を替えると増える）。入っていなければ None"""
        count = wintypes.ULONG()
        try:
            self._ioctl(IOCTL_STORAGE_CHECK_VERIFY, None, count)
            return count.value
        except OSError:
            return None

    def eject(self):
        self._ioctl(IOCTL_STORAGE_EJECT_MEDIA)

    def load(self):
        self._ioctl(IOCTL_STORAGE_LOAD_MEDIA)

    def toc(self):
        """[{num, lba, audio}] と lead-out の LBA。LBA は 0 始まり（MSF から 150 を引いたもの）"""
        t = CDROM_TOC()
        self._ioctl(IOCTL_CDROM_READ_TOC, None, t)
        tracks = []
        leadout = None
        n = t.LastTrack - t.FirstTrack + 1
        for i in range(n + 1):
            d = t.TrackData[i]
            m, s, f = d.Address[1], d.Address[2], d.Address[3]
            lba = (m * 60 + s) * FRAMES_PER_SEC + f - PREGAP
            if d.TrackNumber == 0xAA:
                leadout = lba
            else:
                # TRACK_DATA の Control:4 / Adr:4 は、Windows（MSVC）では下位 4 ビットが Control。
                # Control の 0x04 が立っていればデータトラック
                control = d.ControlAdr & 0x0F
                tracks.append({'num': d.TrackNumber, 'lba': lba, 'audio': not (control & 0x04), 'control': control})
        if leadout is None:
            raise OSError('目次（TOC）が読めません')
        for i, tr in enumerate(tracks):
            end = tracks[i + 1]['lba'] if i + 1 < len(tracks) else leadout
            # データトラックの前のオーディオは、セッションの切れ目（11400 フレーム）を引く
            if i + 1 < len(tracks) and not tracks[i + 1]['audio'] and tr['audio']:
                end -= 11400
            tr['sectors'] = max(0, end - tr['lba'])
            tr['seconds'] = tr['sectors'] / FRAMES_PER_SEC
        return {'first': t.FirstTrack, 'last': t.LastTrack, 'tracks': tracks, 'leadout': leadout}

    def read(self, lba, count):
        """CD-DA を count セクター読む（bytes。リトルエンディアン 16bit ステレオ）"""
        info = RAW_READ_INFO(lba * 2048, count, CDDA)   # DiskOffset は 2048 バイト単位で数える決まり
        buf = (ctypes.c_ubyte * (SECTOR * count))()
        got = wintypes.DWORD()
        ok = k32.DeviceIoControl(self.h, IOCTL_CDROM_RAW_READ, ctypes.byref(info), ctypes.sizeof(info),
                                 buf, ctypes.sizeof(buf), ctypes.byref(got), None)
        if not ok:
            raise OSError(ctypes.GetLastError(), f'読めませんでした（LBA {lba}、{ctypes.GetLastError()}）')
        return bytes(buf)[:got.value]

    def label(self):
        name = ctypes.create_unicode_buffer(261)
        if k32.GetVolumeInformationW(self.letter + '\\', name, 261, None, None, None, None, 0):
            return name.value
        return ''


def musicbrainz_disc_id(toc):
    """MusicBrainz のディスク ID（目次から）。データトラックつきの CD は、オーディオの部分だけで数える"""
    audio = [t for t in toc['tracks'] if t['audio']]
    if not audio:
        return None
    first, last = audio[0]['num'], audio[-1]['num']
    # 最後のオーディオトラックのうしろ（データトラックがあればそこまで、なければ lead-out）
    last_t = audio[-1]
    leadout = last_t['lba'] + last_t['sectors'] + PREGAP
    if not any(not t['audio'] for t in toc['tracks'] if t['num'] > last):
        leadout = toc['leadout'] + PREGAP
    s = f'{first:02X}{last:02X}{leadout:08X}'
    offsets = {t['num']: t['lba'] + PREGAP for t in audio}
    for i in range(1, 100):
        s += f'{offsets.get(i, 0):08X}'
    d = base64.b64encode(hashlib.sha1(s.encode('ascii')).digest()).decode('ascii')
    return d.replace('+', '.').replace('/', '_').replace('=', '-')


def toc_string(toc):
    """MusicBrainz の ?toc= に渡す文字（ID で見つからないとき、目次の近さで探す）"""
    audio = [t for t in toc['tracks'] if t['audio']]
    last = audio[-1]
    leadout = last['lba'] + last['sectors'] + PREGAP
    return ' '.join(str(x) for x in [audio[0]['num'], last['num'], leadout] + [t['lba'] + PREGAP for t in audio])
