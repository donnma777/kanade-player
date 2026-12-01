"""Android のスマホなど、ドライブとして出ない機械（MTP）とのやりとり。Windows の WPD（Windows Portable Devices）を使う。
・WPD は COM なので、1 本の専用スレッド（MTA）からだけ呼ぶ（call）
・機械の中は「オブジェクトの番号」で指すので、入れ先フォルダの中を一度読んで「相対パス → 番号」の表（index）を作る
・MTP には上書きがないので、同じ名前のファイルは消してから作る"""
import ctypes
import hashlib
import os
import queue
import threading
import time
from ctypes import POINTER, byref, c_ulong, c_wchar_p

import jobs

CHUNK = 256 * 1024
_api = _ty = None
_q = queue.Queue()
_thread = None


# ---------- 専用スレッド ----------

def _worker():
    import sys
    if 'comtypes' not in sys.modules:
        sys.coinit_flags = 0   # COINIT_MULTITHREADED：comtypes は読み込んだスレッドを、この形で初める
    import comtypes
    try:
        comtypes.CoInitializeEx(comtypes.COINIT_MULTITHREADED)
    except OSError:
        pass   # もう初めてある（形が違っても、このスレッドだけで使うので動く）
    while True:
        fn, a, kw, box, ev = _q.get()
        try:
            box['v'] = fn(*a, **kw)
        except BaseException as e:   # noqa: BLE001  呼んだ側で出し直す
            box['e'] = e
        ev.set()


def call(fn, *a, **kw):
    """fn を WPD のスレッドで動かして、結果を返す（例外もそのまま）"""
    global _thread
    if _thread is None or not _thread.is_alive():
        _thread = threading.Thread(target=_worker, daemon=True, name='wpd')
        _thread.start()
    if threading.current_thread() is _thread:
        return fn(*a, **kw)
    box, ev = {}, threading.Event()
    _q.put((fn, a, kw, box, ev))
    ev.wait()
    if 'e' in box:
        raise box['e']
    return box.get('v')


def available():
    try:
        return call(_load) is not None
    except Exception:
        return False


def _load():
    global _api, _ty
    if _api is None:
        import comtypes.client as cc
        _api = cc.GetModule('portabledeviceapi.dll')
        _ty = cc.GetModule('portabledevicetypes.dll')
    return _api


# ---------- 名前（PortableDevice.h の値） ----------

def _key(fmtid, pid, lib=None):
    """PROPERTYKEY。型は PortableDeviceApi のものにそろえる（Types 側にも同じ名前の別の型がある）"""
    from comtypes import GUID
    k = (lib or _api)._tagpropertykey()
    k.fmtid = GUID(fmtid)
    k.pid = pid
    return k


OBJ = '{EF6B490D-5CD8-437A-AFFC-DA8B60EE4A3C}'
DEVP = '{26D4979A-E643-4626-9E2B-736DC0C92FDC}'
STOR = '{01A3057A-74D6-4E80-BEA7-DC4C212CE50A}'
FUNC = '{8F052D93-ABCA-4FC5-A5AC-B01DF4DBE598}'
K = {'id': (OBJ, 2), 'parent': (OBJ, 3), 'name': (OBJ, 4), 'puid': (OBJ, 5), 'format': (OBJ, 6), 'ctype': (OBJ, 7),
     'size': (OBJ, 11), 'file': (OBJ, 12),
     'protocol': (DEVP, 6), 'dev_serial': (DEVP, 9), 'dev_name': (DEVP, 12), 'model': (DEVP, 8),
     'capacity': (STOR, 4), 'free': (STOR, 5), 'desc': (STOR, 7), 'stor_serial': (STOR, 8), 'category': (FUNC, 2)}
CT_FOLDER = '{27E2E392-A111-48E0-AB0C-E17705A05F85}'
CT_FUNCTIONAL = '{99ED0160-17FF-4C44-9D98-1D7A6F941921}'
CT_AUDIO = '{4AD2C85E-5E2D-45E5-8864-4F229E3C6CF0}'
CT_FILE = '{0085E0A6-8D34-45D7-BC5C-447E59C73D48}'
CT_PLAYLIST = '{1A33F7E4-AF13-48F5-994E-77369DFE04A3}'
CAT_STORAGE = '{23F05BBC-15DE-4C2A-A55B-A9AF5CE412EF}'
FMT_UNSPECIFIED = '{30000000-AE6C-4804-98BA-C57B46965FE7}'
FMT_ASSOCIATION = '{30010000-AE6C-4804-98BA-C57B46965FE7}'   # フォルダ
AUDIO_EXT = {'.mp3', '.flac', '.m4a', '.aac', '.ogg', '.opus', '.wav', '.wma'}


def _values():
    import comtypes.client as cc
    import comtypes
    return cc.CreateObject(_ty.PortableDeviceValues, clsctx=comtypes.CLSCTX_INPROC_SERVER, interface=_api.IPortableDeviceValues)


def _keys(*names):
    import comtypes.client as cc
    import comtypes
    kc = cc.CreateObject(_ty.PortableDeviceKeyCollection, clsctx=comtypes.CLSCTX_INPROC_SERVER, interface=_api.IPortableDeviceKeyCollection)
    for n in names:
        kc.Add(_key(*K[n]))
    return kc


def _get(vals, name, kind='str'):
    k = _key(*K[name])
    try:
        if kind == 'str':
            return vals.GetStringValue(k)
        if kind == 'u64':
            return int(vals.GetUnsignedLargeIntegerValue(k))
        if kind == 'guid':
            return str(vals.GetGuidValue(k)).upper()
    except Exception:
        return None


# ---------- 機械を見つける ----------

_cache = {'ids': None, 'list': [], 'at': 0, 'waiting': []}
_open = {}   # PnP の ID → 開いた IPortableDevice


def _device(pnp):
    import comtypes.client as cc
    import comtypes
    d = _open.get(pnp)
    if d is None:
        d = cc.CreateObject(_api.PortableDevice, clsctx=comtypes.CLSCTX_INPROC_SERVER, interface=_api.IPortableDevice)
        d.Open(pnp, _values())
        _open[pnp] = d
    return d


def _pnp_ids():
    import comtypes.client as cc
    import comtypes
    mgr = cc.CreateObject(_api.PortableDeviceManager, clsctx=comtypes.CLSCTX_INPROC_SERVER, interface=_api.IPortableDeviceManager)
    mgr.RefreshDeviceList()
    n = c_ulong(0)
    mgr._IPortableDeviceManager__com_GetDevices(POINTER(c_wchar_p)(), byref(n))
    if not n.value:
        return mgr, []
    arr = (c_wchar_p * n.value)()
    mgr._IPortableDeviceManager__com_GetDevices(ctypes.cast(arr, POINTER(c_wchar_p)), byref(n))
    return mgr, [arr[i] for i in range(n.value)]


def _friendly(mgr, pnp):
    n = c_ulong(0)
    try:
        mgr._IPortableDeviceManager__com_GetDeviceFriendlyName(pnp, None, byref(n))
        buf = (ctypes.c_ushort * (n.value + 1))()
        mgr._IPortableDeviceManager__com_GetDeviceFriendlyName(pnp, buf, byref(n))
        return ctypes.wstring_at(ctypes.addressof(buf)).strip()
    except Exception:
        return ''


def _children(content, parent):
    """parent の中のオブジェクトの番号"""
    en = content.EnumObjects(0, parent, None)
    out = []
    while True:
        oid, got = en.Next(1)
        if not got:
            break
        out.append(oid)
    return out


def _scan():
    _load()
    mgr, ids = _pnp_ids()
    out, waiting = [], []
    for pnp in ids:
        try:
            dev = _device(pnp)
            content = dev.Content()
            props = content.Properties()
            dv = props.GetValues('DEVICE', _keys('protocol', 'dev_name', 'model', 'dev_serial'))
            proto = (_get(dv, 'protocol') or '').upper()
            if not proto.startswith('MTP'):
                continue   # USB メモリなど（ドライブとしても出るもの）は、ここでは出さない
            name = _friendly(mgr, pnp) or _get(dv, 'dev_name') or _get(dv, 'model') or 'スマホ'
            found = False
            for sid in _children(content, 'DEVICE'):
                sv = props.GetValues(sid, _keys('ctype', 'category', 'capacity', 'free', 'desc', 'puid', 'name'))
                if _get(sv, 'ctype', 'guid') != CT_FUNCTIONAL or _get(sv, 'category', 'guid') != CAT_STORAGE:
                    continue
                found = True
                desc = _get(sv, 'desc') or _get(sv, 'name') or ''
                uid = hashlib.sha1(f"{pnp.lower()}|{_get(sv, 'puid') or sid}".encode()).hexdigest()[:7].upper()
                out.append({'id': 'M' + uid, 'root': None, 'letter': '', 'label': f'{name}（{desc}）' if desc else name,
                            'fs': 'MTP', 'total': _get(sv, 'capacity', 'u64') or 0, 'free': _get(sv, 'free', 'u64') or 0,
                            'removable': True, 'kind': 'mtp', 'pnp': pnp, 'sid': sid})
            if not found:
                waiting.append(name)   # ロック中・「充電だけ」のときは、中が見えない
        except Exception:
            _open.pop(pnp, None)
            continue
    for pnp in list(_open):
        if pnp not in ids:
            _open.pop(pnp, None)
    return ids, out, waiting


def list_devices(max_age=20):
    """つながっている MTP の機械（ストレージごとに 1 つ）。待っている（中が見えない）機械の名前も"""
    now = time.time()
    try:
        ids = call(lambda: (_load(), _pnp_ids()[1])[1])
    except Exception:
        return [], []
    if ids != _cache['ids'] or now - _cache['at'] > max_age:
        try:
            _cache['ids'], _cache['list'], _cache['waiting'] = call(_scan)
        except Exception:
            _cache['ids'], _cache['list'], _cache['waiting'] = ids, [], []
        _cache['at'] = now
    return [dict(d) for d in _cache['list']], list(_cache['waiting'])


def forget():
    _cache['at'] = 0


# ---------- 入れ先フォルダの中（ストア） ----------

class MtpStore:
    """devices.py から使う：stat・put・read_text・write_text・delete・list_files・free。相対パスは「\\」区切り"""
    local = False

    def __init__(self, dev, dest):
        self.dev, self.dest = dev, dest.strip('\\/')
        self.label = f"{dev['label']}\\{self.dest}" if self.dest else dev['label']
        self.ix = None   # normcase(相対パス) → {'id', 'size', 'folder', 'name', 'parent'}

    # 中を読む
    def _index(self):
        if self.ix is not None:
            return self.ix
        self.ix = call(self._build)
        return self.ix

    def _build(self):
        _load()
        content = _device(self.dev['pnp']).Content()
        props = content.Properties()
        keys = _keys('name', 'file', 'size', 'ctype')
        ix = {'': {'id': None, 'folder': True, 'name': '', 'parent': None}}
        root = self.dev['sid']
        # 入れ先フォルダ（Music など）をたどる。なければ None（書くときに作る）
        cur = root
        for part in [p for p in self.dest.split('\\') if p]:
            nxt = None
            for oid in _children(content, cur):
                v = props.GetValues(oid, keys)
                if _get(v, 'ctype', 'guid') == CT_FOLDER and ((_get(v, 'file') or _get(v, 'name') or '').lower() == part.lower()):
                    nxt = oid
                    break
            if nxt is None:
                ix['']['id'] = None
                self._root_parent = cur
                return ix
            cur = nxt
        ix['']['id'] = cur
        stack = [('', cur)]
        while stack:
            rel, oid = stack.pop()
            for c in _children(content, oid):
                v = props.GetValues(c, keys)
                name = _get(v, 'file') or _get(v, 'name') or ''
                if not name:
                    continue
                r = os.path.join(rel, name) if rel else name
                folder = _get(v, 'ctype', 'guid') == CT_FOLDER
                ix[os.path.normcase(r)] = {'id': c, 'size': _get(v, 'size', 'u64') or 0, 'folder': folder, 'name': name, 'parent': rel}
                if folder:
                    stack.append((r, c))
        return ix

    def stat(self, rel):
        e = self._index().get(os.path.normcase(rel))
        return None if not e or e['folder'] else e['size']

    def list_files(self):
        return [os.path.join(e['parent'], e['name']) if e['parent'] else e['name'] for k, e in self._index().items() if k and not e['folder']]

    def free(self):
        return self.dev.get('free') or 0

    # 書く
    def _folder(self, rel_dir):
        """相対パスのフォルダの番号（なければ作る）。WPD のスレッドで呼ぶ"""
        ix = self._index()
        content = _device(self.dev['pnp']).Content()
        if ix['']['id'] is None:   # 入れ先フォルダそのものがない
            cur = self.dev['sid']
            for part in [p for p in self.dest.split('\\') if p]:
                cur = self._find_or_make(content, cur, part)
            ix['']['id'] = cur
        cur, path = ix['']['id'], ''
        for part in [p for p in rel_dir.split('\\') if p]:
            path = os.path.join(path, part) if path else part
            e = ix.get(os.path.normcase(path))
            if e and e['folder']:
                cur = e['id']
                continue
            parent = os.path.dirname(path)
            cur = self._make_folder(content, cur, part)
            ix[os.path.normcase(path)] = {'id': cur, 'size': 0, 'folder': True, 'name': part, 'parent': parent}
        return cur

    def _find_or_make(self, content, parent, name):
        props = content.Properties()
        for oid in _children(content, parent):
            v = props.GetValues(oid, _keys('name', 'file', 'ctype'))
            if _get(v, 'ctype', 'guid') == CT_FOLDER and (_get(v, 'file') or _get(v, 'name') or '').lower() == name.lower():
                return oid
        return self._make_folder(content, parent, name)

    @staticmethod
    def _make_folder(content, parent, name):
        from comtypes import GUID
        v = _values()
        v.SetStringValue(_key(*K['parent']), parent)
        v.SetStringValue(_key(*K['name']), name)
        v.SetStringValue(_key(*K['file']), name)
        v.SetGuidValue(_key(*K['ctype']), GUID(CT_FOLDER))
        v.SetGuidValue(_key(*K['format']), GUID(FMT_ASSOCIATION))
        return content.CreateObjectWithPropertiesOnly(v)

    def put(self, src, rel, job):
        """src（この PC のファイル）を rel に書く。同じ名前があれば消してから"""
        call(self._put, src, rel, job)

    def _put(self, src, rel, job):
        from comtypes import GUID
        size = os.path.getsize(src)
        ix = self._index()
        old = ix.get(os.path.normcase(rel))
        if old and not old['folder']:
            self._delete_ids([old['id']])
            ix.pop(os.path.normcase(rel), None)
        parent = self._folder(os.path.dirname(rel))
        name = os.path.basename(rel)
        ext = os.path.splitext(name)[1].lower()
        content = _device(self.dev['pnp']).Content()
        v = _values()
        v.SetStringValue(_key(*K['parent']), parent)
        v.SetStringValue(_key(*K['name']), os.path.splitext(name)[0] if ext in AUDIO_EXT else name)
        v.SetStringValue(_key(*K['file']), name)
        v.SetUnsignedLargeIntegerValue(_key(*K['size']), size)
        v.SetGuidValue(_key(*K['ctype']), GUID(CT_AUDIO if ext in AUDIO_EXT else CT_PLAYLIST if ext in ('.m3u', '.m3u8') else CT_FILE))
        v.SetGuidValue(_key(*K['format']), GUID(FMT_UNSPECIFIED))
        stream = POINTER(_api.IStream)()
        bufsize = c_ulong(0)
        content._IPortableDeviceContent__com_CreateObjectWithPropertiesAndData(v, byref(stream), byref(bufsize), None)
        try:
            with open(src, 'rb') as f:
                while True:
                    if job.get('cancel'):
                        raise jobs.Cancelled()
                    b = f.read(max(CHUNK, bufsize.value))
                    if not b:
                        break
                    buf = (ctypes.c_ubyte * len(b)).from_buffer_copy(b)
                    stream.RemoteWrite(buf, len(b))
                    job['bytes'] = job.get('bytes', 0) + len(b)
            stream.Commit(0)
        except BaseException:
            try:
                stream.Revert()
            except Exception:
                pass
            raise
        # できたものの番号は、名前で探し直す（IPortableDeviceDataStream が型ライブラリにないため）
        props = content.Properties()
        for oid in _children(content, parent):
            vv = props.GetValues(oid, _keys('file', 'name', 'size'))
            if (_get(vv, 'file') or _get(vv, 'name') or '') == name:
                ix[os.path.normcase(rel)] = {'id': oid, 'size': _get(vv, 'size', 'u64') or size, 'folder': False,
                                             'name': name, 'parent': os.path.dirname(rel)}
                break

    def read_text(self, rel):
        e = self._index().get(os.path.normcase(rel))
        if not e or e['folder']:
            return None
        return call(self._read, e['id'])

    def _read(self, oid):
        content = _device(self.dev['pnp']).Content()
        res = content.Transfer()
        key = _key('{E81E79BE-34F0-41BF-B53F-F1A06AE87842}', 0, _api)   # WPD_RESOURCE_DEFAULT
        stream = POINTER(_api.IStream)()
        bufsize = c_ulong(0)
        res._IPortableDeviceResources__com_GetStream(oid, byref(key), 0, byref(bufsize), byref(stream))   # STGM_READ
        data = bytearray()
        while True:
            n = max(bufsize.value, CHUNK)
            buf = (ctypes.c_ubyte * n)()
            got = c_ulong(0)
            stream._ISequentialStream__com_RemoteRead(buf, n, byref(got))
            if not got.value:
                break
            data += bytes(buf[:got.value])
        return data.decode('utf-8-sig', errors='replace')

    def write_text(self, rel, text, encoding='utf-8'):
        import tempfile
        fd, tmp = tempfile.mkstemp(suffix=os.path.splitext(rel)[1])
        try:
            with os.fdopen(fd, 'wb') as f:
                f.write(text.encode(encoding))
            self.put(tmp, rel, {'cancel': False, 'bytes': 0})
        finally:
            os.remove(tmp)

    def _delete_ids(self, oids):
        import comtypes.client as cc
        import comtypes
        content = _device(self.dev['pnp']).Content()
        coll = cc.CreateObject(_ty.PortableDevicePropVariantCollection, clsctx=comtypes.CLSCTX_INPROC_SERVER,
                               interface=_api.IPortableDevicePropVariantCollection)
        keep = []
        for oid in oids:
            pv = _api.tag_inner_PROPVARIANT()
            pv.vt = 31   # VT_LPWSTR
            s = ctypes.create_unicode_buffer(oid)
            keep.append(s)
            setattr(getattr(pv, pv._fields_[4][0]), 'pwszVal', ctypes.cast(s, c_wchar_p))
            coll.Add(byref(pv))
        content._IPortableDeviceContent__com_Delete(0, coll, None)   # PORTABLE_DEVICE_DELETE_NO_RECURSION

    def delete(self, rels, covers, errors):
        """Kanade が入れた曲を消す。空になったフォルダも（入れ先の中だけ）。Kanade が入れたジャケットだけ残ったら、それも"""
        return call(self._delete, rels, covers, errors)

    def _delete(self, rels, covers, errors):
        ix = self._index()
        cover_keys = {os.path.normcase(c) for c in covers}
        removed = []
        for r in rels:
            e = ix.get(os.path.normcase(r))
            if not e or e['folder']:
                continue
            try:
                self._delete_ids([e['id']])
                ix.pop(os.path.normcase(r), None)
                removed.append(r)
                d = os.path.dirname(r)
                while d:
                    left = [k for k, x in ix.items() if k and os.path.normcase(x['parent']) == os.path.normcase(d)]
                    if left and not all(k in cover_keys for k in left):
                        break
                    for k in left:
                        self._delete_ids([ix[k]['id']])
                        covers.discard(next((c for c in covers if os.path.normcase(c) == k), k))
                        ix.pop(k, None)
                    fe = ix.get(os.path.normcase(d))
                    if fe:
                        self._delete_ids([fe['id']])
                        ix.pop(os.path.normcase(d), None)
                    d = os.path.dirname(d)
            except Exception as ex:
                errors.append(f'{r}：消せませんでした（{ex}）')
        return removed
