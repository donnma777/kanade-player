"""USB メモリ・SD カード・音楽プレイヤー（ドライブとして出るもの）への転送。
・つながっている機械を見つける：取り外せるドライブ（USB メモリ・SD カード）と、USB でつないだ外付けの HDD・SSD
・入れるもの（曲の id）を、名前の付け方（ファイル名の整理と同じ）で、機械の「入れ先フォルダ」へ送る。形式を変えて送ることもできる
・2 回目からは足りない分だけ。同期（消す）は、Kanade が入れたファイル（.kanade-sync.json に書いたもの）だけ消す
・プレイリストは M3U（.m3u8）でも書く
機械ごとの設定は lib の devices：{ボリュームの番号: {...}}"""
import ctypes
import json
import os
import string
import subprocess
from ctypes import wintypes

import converter
import jobs
import organize
import tags

MANIFEST = '.kanade-sync.json'
DEFAULT = {'name': '', 'dest': 'Music', 'fmt': 'keep', 'kbps': 320, 'preset': 'artist_album', 'sync_delete': True,
           'playlists_m3u': True, 'select': {'all': False, 'playlists': [], 'artists': [], 'albums': []}}
FORMATS = {'keep': None, 'mp3_320': ('mp3', 320), 'mp3_256': ('mp3', 256), 'mp3_192': ('mp3', 192), 'opus_160': ('opus', 160)}
NO_DECODE = {'.m4a', '.mp4', '.aac', '.alac'}   # Kanade だけでは読み解けないので、変換せずにそのまま送る

k32 = ctypes.windll.kernel32
DRIVE_REMOVABLE, DRIVE_FIXED = 2, 3


# ---------- つながっている機械 ----------

class _STORAGE_PROPERTY_QUERY(ctypes.Structure):
    _fields_ = [('PropertyId', wintypes.DWORD), ('QueryType', wintypes.DWORD), ('Additional', ctypes.c_ubyte * 1)]


class _STORAGE_DEVICE_DESCRIPTOR(ctypes.Structure):
    _fields_ = [('Version', wintypes.DWORD), ('Size', wintypes.DWORD), ('DeviceType', ctypes.c_ubyte), ('DeviceTypeModifier', ctypes.c_ubyte),
                ('RemovableMedia', ctypes.c_ubyte), ('CommandQueueing', ctypes.c_ubyte), ('VendorIdOffset', wintypes.DWORD),
                ('ProductIdOffset', wintypes.DWORD), ('ProductRevisionOffset', wintypes.DWORD), ('SerialNumberOffset', wintypes.DWORD),
                ('BusType', wintypes.DWORD), ('RawPropertiesLength', wintypes.DWORD), ('RawDeviceProperties', ctypes.c_ubyte * 1)]


def _bus_usb(letter):
    """そのドライブが USB でつながっているか（外付けの HDD・SSD は「取り外せる」と出ないので、こちらで見る）"""
    k32.CreateFileW.restype = wintypes.HANDLE
    h = k32.CreateFileW(f'\\\\.\\{letter}:', 0, 3, None, 3, 0, None)   # 読み書きの権限なしで開く（管理者でなくても読める）
    if h in (None, wintypes.HANDLE(-1).value):
        return False
    try:
        q = _STORAGE_PROPERTY_QUERY(0, 0)
        buf = ctypes.create_string_buffer(1024)
        n = wintypes.DWORD()
        ok = k32.DeviceIoControl(h, 0x2D1400, ctypes.byref(q), ctypes.sizeof(q), buf, len(buf), ctypes.byref(n), None)   # IOCTL_STORAGE_QUERY_PROPERTY
        if not ok:
            return False
        return _STORAGE_DEVICE_DESCRIPTOR.from_buffer_copy(buf).BusType == 7   # BusTypeUsb
    finally:
        k32.CloseHandle(h)


def list_drives(skip_roots=()):
    """転送先になる機械：取り外せるドライブと、USB の外付けドライブ（Windows の入っているドライブ・読み込むフォルダのあるドライブは出さない）"""
    import shutil
    sysd = os.path.splitdrive(os.environ.get('SystemRoot', 'C:\\'))[0].upper()
    skip = {os.path.splitdrive(os.path.abspath(r))[0].upper() for r in skip_roots} | {sysd}
    mask = k32.GetLogicalDrives()
    out = []
    for i, letter in enumerate(string.ascii_uppercase):
        if not mask >> i & 1 or f'{letter}:' in skip:
            continue
        root = f'{letter}:\\'
        kind = k32.GetDriveTypeW(root)
        if kind == DRIVE_REMOVABLE or (kind == DRIVE_FIXED and _bus_usb(letter)):
            label, fsname = ctypes.create_unicode_buffer(261), ctypes.create_unicode_buffer(261)
            serial = wintypes.DWORD()
            if not k32.GetVolumeInformationW(root, label, 261, ctypes.byref(serial), None, None, fsname, 261):
                continue   # カードが入っていないカードリーダーなど
            try:
                u = shutil.disk_usage(root)
            except OSError:
                continue
            out.append({'id': f'{serial.value:08X}', 'root': root, 'letter': letter, 'label': label.value,
                        'fs': fsname.value, 'total': u.total, 'free': u.free, 'removable': kind == DRIVE_REMOVABLE})
    test = os.environ.get('KANADE_TEST_DEVICE')   # 確かめ用：このフォルダを、つながっている機械として見せる
    if test and os.path.isdir(test):
        u = shutil.disk_usage(test)
        out.append({'id': 'TEST0001', 'root': os.path.join(test, ''), 'letter': '', 'label': '確かめ用の機械', 'fs': 'NTFS',
                    'total': u.total, 'free': u.free, 'removable': True})
    return out


def eject(letter):
    """「取り出す」（エクスプローラーの右クリックと同じ）"""
    script = f"$d = (New-Object -ComObject Shell.Application).Namespace(17).ParseName('{letter}:'); if ($d) {{ $d.InvokeVerb('Eject') }}"
    subprocess.run(['powershell', '-NoProfile', '-Command', script], capture_output=True, timeout=30, creationflags=0x08000000)


# ---------- 設定 ----------

def conf(lib, dev_id):
    c = (lib.get_setting('devices') or {}).get(dev_id) or {}
    return {**DEFAULT, **c, 'select': {**DEFAULT['select'], **(c.get('select') or {})}}


def save_conf(lib, dev_id, body):
    allc = lib.get_setting('devices') or {}
    c = conf(lib, dev_id)
    for k in ('name', 'dest', 'fmt', 'preset', 'sync_delete', 'playlists_m3u', 'select'):
        if k in body:
            c[k] = body[k]
    if c['fmt'] not in FORMATS:
        c['fmt'] = 'keep'
    if c['preset'] not in organize.PRESETS:
        c['preset'] = 'artist_album'
    d = str(c['dest'] or '').strip().strip('\\/')
    if '..' in d.replace('\\', '/').split('/') or ':' in d:
        raise ValueError('入れ先は、機械の中のフォルダ名で書いてください（例：Music）')
    c['dest'] = d
    allc[dev_id] = c
    lib.set_setting('devices', allc)
    return c


# ---------- 計画 ----------

def _manifest(dest_root, key='files'):
    """Kanade が前に入れたもの（files：曲、covers：一緒に入れたジャケットの画像）"""
    try:
        with open(os.path.join(dest_root, MANIFEST), encoding='utf-8') as f:
            return set(json.load(f).get(key) or [])
    except (OSError, ValueError):
        return set()


def plan(lib, dev, c, ids, playlists=(), allow_delete=True):
    """dev：list_drives の 1 つ。ids：送る曲。playlists：[{name, ids}]（M3U に書く）。
    返す：{'copy': [...], 'same': n, 'delete': [相対パス], 'bytes': 足す大きさ（変換は見積もり）, 'free', 'dest_root', 'm3u': [...], 'errors'}"""
    dest_root = os.path.join(dev['root'], c['dest']) if c['dest'] else dev['root']
    jobs.check_dest(dev['root'], lib.folders())
    fmt = FORMATS.get(c['fmt'])
    pattern = organize.PRESETS[c['preset']]
    opts = dict(organize.DEFAULT_OPTS)
    items, errors, planned, taken = [], [], {}, set()
    same, need = 0, 0
    for tid in dict.fromkeys(ids):
        t = lib.get(int(tid))
        if not t:
            continue
        src = t['path']
        try:
            sext = os.path.splitext(src)[1].lower()
            conv = fmt is not None and sext not in NO_DECODE and converter.FORMATS[fmt[0]]['ext'] != sext
            ext = converter.FORMATS[fmt[0]]['ext'] if conv else sext
            rel = os.path.join(*organize.render(pattern, t, opts))
            base, n = rel, 2
            while os.path.normcase(rel + ext) in taken:
                rel = f'{base} ({n})'
                n += 1
            rel += ext
            taken.add(os.path.normcase(rel))
            dst = os.path.join(dest_root, rel)
            if len(dst) > organize.MAX_PATH:
                raise ValueError('場所の文字数が長すぎます')
            size = os.path.getsize(src)
            planned[os.path.normcase(rel)] = rel
            if os.path.exists(dst) and (conv or os.path.getsize(dst) == size):
                same += 1
                continue
            est = converter.estimate_size(fmt[0], t.get('duration') or 0, {'kbps': fmt[1]}) if conv else size
            fc = lib.folder_cover(os.path.dirname(src))
            items.append({'id': t['id'], 'from': src, 'to': dst, 'rel': rel, 'size': est, 'conv': conv, 'fmt': list(fmt) if conv else None,
                          'seconds': t.get('duration') or 0, 'folder_cover': fc if not t.get('has_cover') else None})
            need += est
        except FileNotFoundError:
            errors.append(f"{t.get('file')}：ファイルが見つかりません")
        except Exception as e:
            errors.append(f"{t.get('file')}：{e}")
    # 同期：前に Kanade が入れて、今回は入れないもの
    delete = []
    if allow_delete and c['sync_delete']:
        delete = sorted(r for r in _manifest(dest_root) if os.path.normcase(r) not in planned and os.path.exists(os.path.join(dest_root, r)))
    m3u = []
    if c.get('playlists_m3u'):
        relof = {}
        for it in items:
            relof[it['id']] = it['rel']
        # すでに入っている曲の行き先も知りたいので、もう一度名前を作る
        for p in playlists:
            lines = []
            for tid in p.get('ids') or []:
                t = lib.get(int(tid))
                if not t:
                    continue
                r = relof.get(t['id'])
                if not r:
                    sext = os.path.splitext(t['path'])[1].lower()
                    conv = fmt is not None and sext not in NO_DECODE and converter.FORMATS[fmt[0]]['ext'] != sext
                    r0 = os.path.join(*organize.render(pattern, t, opts)) + (converter.FORMATS[fmt[0]]['ext'] if conv else sext)
                    r = planned.get(os.path.normcase(r0))
                if r:
                    lines.append((t, r))
            if lines:
                name = organize.clean_part(p.get('name') or 'プレイリスト', 80) + '.m3u8'
                m3u.append({'name': name, 'lines': [(int(t.get('duration') or 0), f"{t.get('artist') or ''} - {t.get('title') or ''}", r) for t, r in lines]})
    try:
        free = jobs.free_space(dev['root'])
    except OSError:
        free = 0
    return {'copy': items, 'same': same, 'delete': delete, 'bytes': need, 'free': free, 'dest_root': dest_root,
            'm3u': m3u, 'errors': errors, 'planned': sorted(planned.values())}


def run(job, p):
    """計画どおりに送る（コピー・変換）→ 消す → M3U → 一覧（.kanade-sync.json）を書く"""
    dest_root = p['dest_root']
    os.makedirs(dest_root, exist_ok=True)
    covers_done = set()
    covers = set(_manifest(dest_root, 'covers'))   # Kanade が入れたジャケットの画像（相対パス）
    for it in p['copy']:
        job['current'] = os.path.basename(it['to'])
        try:
            if it['conv']:
                fmt = it['fmt']   # [形式, kbps]
                before = job['bytes']
                converter.convert_one(it['from'], it['to'], fmt[0], {'kbps': fmt[1]}, job)
                if it.get('folder_cover'):
                    converter.copy_tags(it['from'], it['to'], None, it['folder_cover'])
                job['bytes'] = before + it['size']
            else:
                jobs.copy_file(it['from'], it['to'], job)
                fc = it.get('folder_cover')   # 曲に画像が入っていなければ、フォルダの画像も一緒に
                d = os.path.dirname(it['to'])
                if fc and d not in covers_done and not os.path.exists(os.path.join(d, os.path.basename(fc))):
                    covers_done.add(d)
                    try:
                        jobs.copy_file(fc, os.path.join(d, os.path.basename(fc)), {'cancel': False, 'bytes': 0})
                        covers.add(os.path.relpath(os.path.join(d, os.path.basename(fc)), dest_root))
                    except OSError:
                        pass
        except jobs.Cancelled:
            raise
        except Exception as e:
            job['errors'].append(f"{os.path.basename(it['from'])}：{e}")
        job['done'] += 1
    removed = 0
    cover_keys = {os.path.normcase(c) for c in covers}
    for r in p['delete']:
        f = os.path.join(dest_root, r)
        try:
            os.remove(f)
            removed += 1
            # 空になったフォルダも（入れ先フォルダの中だけ）。Kanade が入れたジャケットの画像しか残っていなければ、それも
            d = os.path.dirname(f)
            while os.path.normcase(d).startswith(os.path.normcase(dest_root) + os.sep):
                left = os.listdir(d)
                rels = [os.path.relpath(os.path.join(d, x), dest_root) for x in left]
                if left and not all(os.path.normcase(x) in cover_keys for x in rels):
                    break
                for x in rels:
                    os.remove(os.path.join(dest_root, x))
                    covers.discard(x)
                os.rmdir(d)
                d = os.path.dirname(d)
        except OSError as e:
            job['errors'].append(f'{r}：消せませんでした（{e}）')
        job['done'] += 1
    for m in p['m3u']:
        try:
            with open(os.path.join(dest_root, m['name']), 'w', encoding='utf-8-sig', newline='\r\n') as f:
                f.write('#EXTM3U\n')
                for dur, title, rel in m['lines']:
                    f.write(f'#EXTINF:{dur},{title}\n{rel}\n')
        except OSError as e:
            job['errors'].append(f"{m['name']}：{e}")
    have = [r for r in p['planned'] if os.path.exists(os.path.join(dest_root, r))]
    try:
        with open(os.path.join(dest_root, MANIFEST), 'w', encoding='utf-8') as f:
            json.dump({'by': 'Kanade', 'files': have, 'covers': sorted(c for c in covers if os.path.exists(os.path.join(dest_root, c)))}, f, ensure_ascii=False)
    except OSError as e:
        job['errors'].append(f'{MANIFEST}：{e}')
    return {'copied': len(p['copy']), 'removed': removed, 'dest': dest_root}

