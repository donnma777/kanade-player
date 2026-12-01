"""USB メモリ・SD カード・音楽プレイヤー・Android のスマホへの転送。
・つながっている機械を見つける：取り外せるドライブ（USB メモリ・SD カード）と、USB でつないだ外付けの HDD・SSD、
  ドライブとして出ない MTP の機械（Android のスマホなど。mtp.py。ストレージごとに 1 台）
・機械の中の読み書きは「ストア」に任せる（FsStore：ドライブ、mtp.MtpStore：MTP）。計画・転送・同期は同じ
・入れるもの（曲の id）を、名前の付け方（ファイル名の整理と同じ）で、機械の「入れ先フォルダ」へ送る。形式を変えて送ることもできる
・2 回目からは足りない分だけ。同期（消す）は、Kanade が入れたファイル（.kanade-sync.json に書いたもの）だけ消す
・プレイリストは M3U（.m3u8）でも書く
機械ごとの設定は lib の devices：{ボリュームの番号: {...}}"""
import ctypes
import json
import os
import string
import subprocess
import tempfile
import time
from ctypes import wintypes

import converter
import jobs
import organize
import tags

MANIFEST = '.kanade-sync.json'
MV_DIR = 'MV'   # ミュージックビデオは入れ先の中の MV\アーティスト\名前.mp4 に（形式はそのまま）
DEFAULT = {'name': '', 'dest': 'Music', 'fmt': 'keep', 'kbps': 320, 'preset': 'artist_album', 'sync_delete': True,
           'playlists_m3u': True, 'mv': 'none', 'select': {'all': False, 'playlists': [], 'artists': [], 'albums': []}}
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
    test = os.environ.get('KANADE_TEST_DEVICE')   # 確かめ用：このフォルダだけを、つながっている機械として見せる（本物の機械は見ない）
    if test:   # 「;」で区切ると、いくつも（TEST0001・TEST0002…）
        out = []
        for i, t in enumerate(test.split(';'), 1):
            if os.path.isdir(t):
                u = shutil.disk_usage(t)
                out.append({'id': f'TEST{i:04d}', 'root': os.path.join(t, ''), 'letter': '', 'fs': 'NTFS',
                            'label': '確かめ用の機械' + (f' {i}' if i > 1 else ''),
                            'total': u.total, 'free': u.free, 'removable': True})
        tm = os.environ.get('KANADE_TEST_MTP')   # 確かめ用：このフォルダを「スマホ」として（MTP と同じ通り道で）見せる
        if tm and os.path.isdir(tm):
            u = shutil.disk_usage(tm)
            out.append({'id': 'MTEST001', 'root': None, 'letter': '', 'fs': 'MTP', 'label': '確かめ用のスマホ（内部ストレージ）',
                        'total': u.total, 'free': u.free, 'removable': True, 'kind': 'mtp', 'test_dir': tm})
        return out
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
    try:
        import mtp
        out += mtp.list_devices()[0]
    except Exception:
        pass   # comtypes がないなど
    return out


def mtp_waiting():
    """つながっているが、中が見えないスマホ（ロック中・「充電だけ」のとき）の名前"""
    if os.environ.get('KANADE_TEST_DEVICE'):
        return []
    try:
        import mtp
        return mtp.list_devices()[1]
    except Exception:
        return []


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
    for k in ('name', 'dest', 'fmt', 'preset', 'sync_delete', 'playlists_m3u', 'select', 'mv'):
        if k in body:
            c[k] = body[k]
    if c['fmt'] not in FORMATS:
        c['fmt'] = 'keep'
    if c.get('mv') not in ('none', 'linked', 'all'):
        c['mv'] = 'none'
    if c['preset'] not in organize.PRESETS:
        c['preset'] = 'artist_album'
    d = str(c['dest'] or '').strip().strip('\\/')
    if '..' in d.replace('\\', '/').split('/') or ':' in d:
        raise ValueError('入れ先は、機械の中のフォルダ名で書いてください（例：Music）')
    c['dest'] = d
    allc[dev_id] = c
    lib.set_setting('devices', allc)
    return c


# ---------- 機械の中の読み書き（ストア） ----------

class FsStore:
    """ドライブとして出る機械：入れ先フォルダ（dest_root）の中を、ふつうのファイルとして読み書きする"""
    local = True

    def __init__(self, dest_root, drive_root=None):
        self.root = dest_root
        self.label = dest_root
        self.drive_root = drive_root or dest_root

    def path(self, rel):
        return os.path.join(self.root, rel)

    def stat(self, rel):
        try:
            p = self.path(rel)
            return os.path.getsize(p) if os.path.isfile(p) else None
        except OSError:
            return None

    def put(self, src, rel, job):
        jobs.copy_file(src, self.path(rel), job)

    def read_text(self, rel):
        try:
            with open(self.path(rel), encoding='utf-8-sig') as f:
                return f.read()
        except OSError:
            return None

    def write_text(self, rel, text, encoding='utf-8'):
        os.makedirs(os.path.dirname(self.path(rel)), exist_ok=True)
        with open(self.path(rel), 'w', encoding=encoding, newline='') as f:
            f.write(text)

    def delete(self, rels, covers, errors):
        return _delete(self.root, rels, covers, errors)

    def list_files(self, limit=20000):
        out = []
        if os.path.isdir(self.root):
            for d, dirs, fs in os.walk(self.root):
                dirs[:] = [x for x in dirs if not x.startswith(('.', '$')) and x != 'System Volume Information']
                for f in fs:
                    out.append(os.path.relpath(os.path.join(d, f), self.root))
                    if len(out) >= limit:
                        return out
        return out

    def free(self):
        try:
            return jobs.free_space(self.drive_root)
        except OSError:
            return 0


class _TestMtpStore(FsStore):
    """確かめ用のスマホ：中身はフォルダだが、MTP と同じ通り道（変換は一度この PC に作ってから送る）を通す"""
    local = False

    def __init__(self, dev, dest):
        root = os.path.join(dev['test_dir'], dest) if dest else dev['test_dir']
        super().__init__(root, dev['test_dir'])
        self.label = f"{dev['label']}\\{dest}" if dest else dev['label']


_stores = {}   # MTP は中を読むのに時間がかかるので、しばらく覚えておく：(機械, 入れ先) → (ストア, 作った時刻)


def store_for(dev, c):
    if dev.get('kind') != 'mtp':
        dest_root = os.path.join(dev['root'], c['dest']) if c['dest'] else dev['root']
        return FsStore(dest_root, dev['root'])
    key = (dev['id'], c['dest'])
    st, at = _stores.get(key, (None, 0))
    if st is None or time.time() - at > 60:
        if dev.get('test_dir'):
            st = _TestMtpStore(dev, c['dest'])
        else:
            import mtp
            st = mtp.MtpStore(dev, c['dest'])
        _stores[key] = (st, time.time())
    if isinstance(getattr(st, 'dev', None), dict):
        st.dev = dev   # 空きなどは新しいものに
    return st


def forget_store(dev_id):
    for k in [k for k in _stores if k[0] == dev_id]:
        _stores.pop(k, None)


# ---------- 計画 ----------

def _read_manifest(store):
    """Kanade が前に入れたもの：files（曲の相対パス）、ids（相対パス → ライブラリの曲の番号）、covers（一緒に入れたジャケットの画像）"""
    try:
        m = json.loads(store.read_text(MANIFEST) or '{}')
    except ValueError:
        m = {}
    return {'files': list(m.get('files') or []), 'ids': dict(m.get('ids') or {}), 'covers': list(m.get('covers') or []),
            'vids': dict(m.get('vids') or {})}


def _manifest(store, key='files'):
    return set(_read_manifest(store)[key])


def _write_manifest(store, files, ids, covers, vids=None):
    files = sorted({r for r in files if store.stat(r) is not None})
    vids = vids or {}
    store.write_text(MANIFEST, json.dumps({'by': 'Kanade', 'files': files, 'ids': {r: ids[r] for r in files if r in ids},
                                           'vids': {r: vids[r] for r in files if r in vids},
                                           'covers': sorted(c for c in covers if store.stat(c) is not None)}, ensure_ascii=False))


def _delete(dest_root, rels, covers, errors):
    """Kanade が入れた曲を消す。空になったフォルダも（入れ先の中だけ）。Kanade が入れたジャケットの画像しか残っていなければ、それも"""
    removed = []
    cover_keys = {os.path.normcase(c) for c in covers}
    for r in rels:
        f = os.path.join(dest_root, r)
        try:
            os.remove(f)
            removed.append(r)
            d = os.path.dirname(f)
            while os.path.normcase(d).startswith(os.path.normcase(dest_root) + os.sep):
                left = os.listdir(d)
                lrel = [os.path.relpath(os.path.join(d, x), dest_root) for x in left]
                if left and not all(os.path.normcase(x) in cover_keys for x in lrel):
                    break
                for x in lrel:
                    os.remove(os.path.join(dest_root, x))
                    covers.discard(x)
                os.rmdir(d)
                d = os.path.dirname(d)
        except OSError as e:
            errors.append(f'{r}：消せませんでした（{e}）')
    return removed


def _video_rel(v, lib):
    """MV の入れ先：MV\\アーティスト\\曲名.拡張子（タグ → 結び付いた曲 → ファイル名の順で）"""
    tg = v.get('tags') or {}
    t = lib.get(int(v['track_id'])) if v.get('track_id') else None
    artist = tg.get('artist') or (t or {}).get('album_artist') or (t or {}).get('artist') or '不明なアーティスト'
    title = tg.get('title') or (t or {}).get('title') or v['name']
    ext = os.path.splitext(v['path'])[1].lower()
    return os.path.join(MV_DIR, organize.clean_part(artist, 80), organize.clean_part(title, 120)), ext


def plan(lib, dev, c, ids, playlists=(), allow_delete=True, vids=()):
    """dev：list_drives の 1 つ。ids：送る曲。playlists：[{name, ids}]（M3U に書く）。
    返す：{'copy': [...], 'same': n, 'delete': [相対パス], 'bytes': 足す大きさ（変換は見積もり）, 'free', 'dest_root', 'm3u': [...], 'errors'}"""
    store = store_for(dev, c)
    if dev.get('kind') != 'mtp':
        jobs.check_dest(dev['root'], lib.folders())
    fmt = FORMATS.get(c['fmt'])
    pattern = organize.PRESETS[c['preset']]
    opts = dict(organize.DEFAULT_OPTS)
    items, errors, planned, taken, planned_ids = [], [], {}, set(), {}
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
            if store.local and len(store.path(rel)) > organize.MAX_PATH:
                raise ValueError('場所の文字数が長すぎます')
            size = os.path.getsize(src)
            planned[os.path.normcase(rel)] = rel
            planned_ids[rel] = t['id']
            have = store.stat(rel)
            if have is not None and (conv or have == size):
                same += 1
                continue
            est = converter.estimate_size(fmt[0], t.get('duration') or 0, {'kbps': fmt[1]}) if conv else size
            fc = lib.folder_cover(os.path.dirname(src))
            items.append({'id': t['id'], 'from': src, 'rel': rel, 'size': est, 'conv': conv, 'fmt': list(fmt) if conv else None,
                          'seconds': t.get('duration') or 0, 'folder_cover': fc if not t.get('has_cover') else None})
            need += est
        except FileNotFoundError:
            errors.append(f"{t.get('file')}：ファイルが見つかりません")
        except Exception as e:
            errors.append(f"{t.get('file')}：{e}")
    # ミュージックビデオ（変換しない。そのまま）
    planned_vids = {}
    if vids:
        import videos as vmod
        vmap = {v['id']: v for v in vmod.apply_links(vmod.find(lib), lib.get_setting('video_links') or {})}
        for vid in dict.fromkeys(vids):
            v = vmap.get(str(vid))
            if not v:
                continue
            try:
                base, ext = _video_rel(v, lib)
                rel, n = base, 2
                while os.path.normcase(rel + ext) in taken:
                    rel = f'{base} ({n})'
                    n += 1
                rel += ext
                taken.add(os.path.normcase(rel))
                if store.local and len(store.path(rel)) > organize.MAX_PATH:
                    raise ValueError('場所の文字数が長すぎます')
                size = os.path.getsize(v['path'])
                planned[os.path.normcase(rel)] = rel
                planned_vids[rel] = v['id']
                if store.stat(rel) == size:
                    same += 1
                    continue
                items.append({'id': None, 'vid': v['id'], 'from': v['path'], 'rel': rel, 'size': size, 'conv': False, 'fmt': None,
                              'seconds': 0, 'folder_cover': None})
                need += size
            except FileNotFoundError:
                errors.append(f"{v['name']}：ファイルが見つかりません")
            except Exception as e:
                errors.append(f"{v['name']}：{e}")
    # 同期：前に Kanade が入れて、今回は入れないもの
    delete = []
    if allow_delete and c['sync_delete']:
        delete = sorted(r for r in _manifest(store) if os.path.normcase(r) not in planned and store.stat(r) is not None)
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
    return {'copy': items, 'same': same, 'delete': delete, 'bytes': need, 'free': store.free(), 'dest_root': store.label,
            'm3u': m3u, 'errors': errors, 'planned': sorted(planned.values()), 'planned_ids': planned_ids,
            'planned_vids': planned_vids, 'video_count': sum(1 for i in items if i.get('vid')), '_store': store}


def run(job, p):
    """計画どおりに送る（コピー・変換）→ 消す → M3U → 一覧（.kanade-sync.json）を書く"""
    store = p['_store']
    if store.local:
        os.makedirs(store.root, exist_ok=True)
    covers_done = set()
    covers = set(_manifest(store, 'covers'))   # Kanade が入れたジャケットの画像（相対パス）
    for it in p['copy']:
        rel = it['rel']
        job['current'] = os.path.basename(rel)
        try:
            if it['conv']:
                fmt = it['fmt']   # [形式, kbps]
                before = job['bytes']
                if store.local:
                    out = store.path(rel)
                    converter.convert_one(it['from'], out, fmt[0], {'kbps': fmt[1]}, job)
                    if it.get('folder_cover'):
                        converter.copy_tags(it['from'], out, None, it['folder_cover'])
                else:   # MTP：この PC に作ってから送る
                    tmpd = tempfile.mkdtemp(prefix='kanade-dev-')
                    out = os.path.join(tmpd, os.path.basename(rel))
                    try:
                        converter.convert_one(it['from'], out, fmt[0], {'kbps': fmt[1]}, job)
                        if it.get('folder_cover'):
                            converter.copy_tags(it['from'], out, None, it['folder_cover'])
                        store.put(out, rel, job)
                    finally:
                        try:
                            os.remove(out)
                        except OSError:
                            pass
                        try:
                            os.rmdir(tmpd)
                        except OSError:
                            pass
                job['bytes'] = before + it['size']
            else:
                store.put(it['from'], rel, job)
                fc = it.get('folder_cover')   # 曲に画像が入っていなければ、フォルダの画像も一緒に
                d = os.path.dirname(rel)
                crel = os.path.join(d, os.path.basename(fc)) if fc else None
                if fc and os.path.normcase(d) not in covers_done and store.stat(crel) is None:
                    covers_done.add(os.path.normcase(d))
                    try:
                        store.put(fc, crel, {'cancel': False, 'bytes': 0})
                        covers.add(crel)
                    except OSError:
                        pass
        except jobs.Cancelled:
            raise
        except Exception as e:
            job['errors'].append(f"{os.path.basename(it['from'])}：{e}")
        job['done'] += 1
    old = _read_manifest(store)
    removed = store.delete(p['delete'], covers, job['errors'])
    job['done'] += len(p['delete'])
    for m in p['m3u']:
        try:
            sep = '\\' if store.local else '/'   # Android の音楽アプリは「/」でないと読めないことがある
            text = '#EXTM3U\r\n' + ''.join(f'#EXTINF:{dur},{title}\r\n{rel.replace(os.sep, sep)}\r\n' for dur, title, rel in m['lines'])
            store.write_text(m['name'], text, 'utf-8-sig')
        except Exception as e:
            job['errors'].append(f"{m['name']}：{e}")
    # 一覧：前に入れたもの（消したもの以外）＋今回のもの。足すだけのとき（ドラッグ）も前のものを忘れない
    gone = {os.path.normcase(r) for r in removed}
    files = [r for r in old['files'] if os.path.normcase(r) not in gone] + list(p['planned'])
    ids = {**old['ids'], **p['planned_ids']}
    vids = {**old['vids'], **p.get('planned_vids', {})}
    try:
        _write_manifest(store, files, ids, covers, vids)
    except Exception as e:
        job['errors'].append(f'{MANIFEST}：{e}')
    return {'copied': len(p['copy']), 'removed': len(removed), 'dest': store.label}


AUDIO_EXTS = {'.mp3', '.flac', '.m4a', '.mp4', '.aac', '.ogg', '.opus', '.wav', '.wma', '.aiff', '.aif', '.ape', '.wv', '.dsf'}


def contents(c, dev):
    """機械の中身：Kanade が入れた曲（ライブラリの曲の番号つき）と、ほかの音楽ファイル（入れ先の中）"""
    store = store_for(dev, c)
    m = _read_manifest(store)
    here = [r for r in m['files'] if store.stat(r) is not None]
    tracks = [{'rel': r, 'id': m['ids'].get(r)} for r in here if r not in m['vids']]
    vids = [{'rel': r, 'vid': m['vids'][r]} for r in here if r in m['vids']]
    mine = {os.path.normcase(r) for r in m['files']}
    allf = store.list_files()
    others = [r for r in allf if os.path.splitext(r)[1].lower() in AUDIO_EXTS and os.path.normcase(r) not in mine][:5000]
    m3u = sorted(r for r in allf if os.sep not in r and os.path.splitext(r)[1].lower() in ('.m3u', '.m3u8'))   # 入れ先のすぐ下のプレイリスト
    return {'dest_root': store.label, 'tracks': tracks, 'videos': vids, 'others': sorted(others), 'm3u': m3u}


def remove(c, dev, ids=(), rels=(), vids=()):
    """機械から消す（Kanade が入れた曲だけ）。ids：ライブラリの曲の番号、rels：相対パス"""
    store = store_for(dev, c)
    m = _read_manifest(store)
    want = {int(i) for i in ids}
    wantv = {str(v) for v in vids}
    rk = {os.path.normcase(r) for r in rels}
    targets = [r for r in m['files'] if m['ids'].get(r) in want or m['vids'].get(r) in wantv or os.path.normcase(r) in rk]
    errors = []
    covers = set(m['covers'])
    removed = store.delete(targets, covers, errors)
    gone = {os.path.normcase(r) for r in removed}
    _write_manifest(store, [r for r in m['files'] if os.path.normcase(r) not in gone], m['ids'], covers, m['vids'])
    return {'removed': len(removed), 'errors': errors}

