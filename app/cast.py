"""Google Cast（Chromecast・Google TV・Nest Hub など）へ送る。標準の Python だけで書いてある。

しくみ：
- 機器を探す … mDNS で _googlecast._tcp.local を聞く
- 送る … 機器の 8009 番（グループは別の番号）へ TLS でつなぎ、CastMessage（protobuf）をやりとりする
- 機器の「標準の音楽プレイヤー」（Default Media Receiver）を起動して、曲の URL を渡す。
  曲は機器のほうから、このパソコンへ取りに来る
"""
import itertools
import json
import select
import socket
import ssl
import struct
import threading
import time

NS_CONN = 'urn:x-cast:com.google.cast.tp.connection'
NS_HEART = 'urn:x-cast:com.google.cast.tp.heartbeat'
NS_RECV = 'urn:x-cast:com.google.cast.receiver'
NS_MEDIA = 'urn:x-cast:com.google.cast.media'
NS_ZONE = 'urn:x-cast:com.google.cast.multizone'  # グループの中のスピーカー
DEFAULT_APP = 'CC1AD845'  # Default Media Receiver


# ---------- 機器を探す（mDNS） ----------

def _qname(name):
    return b''.join(bytes([len(p)]) + p.encode() for p in name.split('.')) + b'\0'


def _read_name(data, i):
    labels, jumped, end = [], False, i
    for _ in range(100):
        n = data[i]
        if n == 0:
            i += 1
            break
        if n & 0xC0 == 0xC0:  # 圧縮（前に出た名前を指す）
            ptr = ((n & 0x3F) << 8) | data[i + 1]
            if not jumped:
                end = i + 2
            i, jumped = ptr, True
            continue
        labels.append(data[i + 1:i + 1 + n].decode('utf-8', 'ignore'))
        i += 1 + n
    return '.'.join(labels), (end if jumped else i)


def _parse(data):
    """DNS のパケット → [(名前, 種類, 中身)]"""
    _, _, qd, an, ns, ar = struct.unpack('>HHHHHH', data[:12])
    i = 12
    for _ in range(qd):
        _, i = _read_name(data, i)
        i += 4
    out = []
    for _ in range(an + ns + ar):
        name, i = _read_name(data, i)
        typ, _, _, ln = struct.unpack('>HHIH', data[i:i + 10])
        i += 10
        rd = data[i:i + ln]
        if typ == 12:      # PTR
            out.append((name, 'PTR', _read_name(data, i)[0]))
        elif typ == 33:    # SRV
            port = struct.unpack('>H', rd[4:6])[0]
            out.append((name, 'SRV', (port, _read_name(data, i + 6)[0])))
        elif typ == 16:    # TXT
            txt, j = {}, 0
            while j < len(rd):
                n = rd[j]
                k, _, v = rd[j + 1:j + 1 + n].decode('utf-8', 'ignore').partition('=')
                txt[k] = v
                j += 1 + n
            out.append((name, 'TXT', txt))
        elif typ == 1 and ln == 4:  # A
            out.append((name, 'A', socket.inet_ntoa(rd)))
        i += ln
    return out


def local_ipv4():
    """この PC の IPv4 の住所（アダプターごと。127.x・169.254.x は除く）"""
    ips = set()
    try:
        ips |= {ai[4][0] for ai in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET)}
    except OSError:
        pass
    try:   # 外へ出るときの住所（ふだんの家のネット）
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(('224.0.0.251', 5353))
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass
    return sorted(ip for ip in ips if not ip.startswith(('127.', '169.254.', '0.')))


def mdns_query(service, timeout=3.0):
    """mDNS で service（例 _googlecast._tcp.local）を探す。→ (レコード, {名前: 返事をくれた住所})
    WSL・Hyper-V・Docker・VPN などの仮想のネットワークがあると、ふつうに送るとそちらへ出てしまい
    家の機器に届かない。アダプターごとに送って、どこからの返事も受け取る"""
    q = struct.pack('>HHHHHH', 0, 0, 1, 0, 0, 0) + _qname(service) + struct.pack('>HH', 12, 1)
    socks = []
    for ip in local_ipv4() + [None]:   # None：OS に任せる（前と同じ送り方）
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
        try:
            s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)
            if ip:
                s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(ip))
                s.bind((ip, 0))
            s.setblocking(False)
            socks.append(s)
        except OSError:
            s.close()
    recs, src = [], {}
    try:
        end, sent = time.time() + timeout, 0
        while time.time() < end:
            if sent < 3 and time.time() > end - timeout + sent * 0.8:
                for s in socks:
                    try:
                        s.sendto(q, ('224.0.0.251', 5353))
                    except OSError:
                        pass
                sent += 1
            ready, _, _ = select.select(socks, [], [], 0.3) if socks else ([], [], [])
            for s in ready:
                try:
                    data, addr = s.recvfrom(9000)
                    rr = _parse(data)
                except Exception:
                    continue
                recs += rr
                for name, _, _ in rr:
                    src.setdefault(name, addr[0])
    finally:
        for s in socks:
            s.close()
    return recs, src


def discover(timeout=3.0):
    """見つかった機器 [{'name', 'model', 'host', 'port', 'id', 'group'}]"""
    recs, src = mdns_query('_googlecast._tcp.local', timeout)
    ptr = [v for n, t, v in recs if t == 'PTR' and n.startswith('_googlecast')]
    srv = {n: v for n, t, v in recs if t == 'SRV'}
    txt = {n: v for n, t, v in recs if t == 'TXT'}
    a = {n: v for n, t, v in recs if t == 'A'}
    out = {}
    for inst in dict.fromkeys(ptr):
        port, target = srv.get(inst, (8009, None))
        info = txt.get(inst, {})
        host = a.get(target) or src.get(inst)
        if not host:
            continue
        key = info.get('id') or inst
        out[key] = {'name': info.get('fn') or inst.split('.')[0], 'model': info.get('md', ''),
                    'host': host, 'port': port, 'id': key, 'group': info.get('md') == 'Google Cast Group'}
    return sorted(out.values(), key=lambda d: (d['group'], d['name']))


# ---------- CastMessage（protobuf を手で組み立てる） ----------

def _varint(n):
    out = bytearray()
    while True:
        b, n = n & 0x7F, n >> 7
        out.append(b | (0x80 if n else 0))
        if not n:
            return bytes(out)


def _str(field, s):
    b = s.encode('utf-8')
    return _varint(field << 3 | 2) + _varint(len(b)) + b


def _encode(src, dst, ns, payload):
    msg = (_varint(1 << 3) + _varint(0) + _str(2, src) + _str(3, dst) + _str(4, ns)
           + _varint(5 << 3) + _varint(0) + _str(6, json.dumps(payload)))
    return struct.pack('>I', len(msg)) + msg


def _decode(buf):
    i, f = 0, {}
    while i < len(buf):
        key, shift = 0, 0
        while True:
            b = buf[i]
            i += 1
            key |= (b & 0x7F) << shift
            shift += 7
            if not b & 0x80:
                break
        num, wt = key >> 3, key & 7
        if wt == 0:
            v, shift = 0, 0
            while True:
                b = buf[i]
                i += 1
                v |= (b & 0x7F) << shift
                shift += 7
                if not b & 0x80:
                    break
            f[num] = v
        elif wt == 2:
            ln, shift = 0, 0
            while True:
                b = buf[i]
                i += 1
                ln |= (b & 0x7F) << shift
                shift += 7
                if not b & 0x80:
                    break
            f[num] = buf[i:i + ln]
            i += ln
        else:
            break
    return {'src': f.get(2, b'').decode(), 'dst': f.get(3, b'').decode(), 'ns': f.get(4, b'').decode(),
            'payload': f.get(6, b'').decode('utf-8', 'ignore')}


# ---------- 機器とのつながり ----------

class CastError(Exception):
    pass


class Connection:
    def __init__(self, host, port):
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE  # 機器は自分で作った証明書を使う
        raw = socket.create_connection((host, port), timeout=8)
        self.sock = ctx.wrap_socket(raw)
        self.sock.settimeout(None)
        self.host = host
        self.wlock = threading.Lock()
        self.ids = itertools.count(1)
        self.waiting = {}   # requestId → [Event, 返事]
        self.alive = True
        self.transport = None
        self.session = None
        self.media_session = None
        self.zone = None    # グループのときの中のスピーカー [{deviceId, name, volume}]
        self.status = {'state': 'IDLE', 'time': 0.0, 'duration': 0.0, 'idle_reason': None,
                       'volume': None, 'muted': False, 'updated': time.time(), 'error': None, 'content': None}
        self.send(NS_CONN, {'type': 'CONNECT'}, 'receiver-0')
        threading.Thread(target=self._reader, daemon=True).start()
        threading.Thread(target=self._heartbeat, daemon=True).start()

    def send(self, ns, payload, dst):
        with self.wlock:
            self.sock.sendall(_encode('sender-0', dst, ns, payload))

    def request(self, ns, payload, dst, timeout=10):
        rid = next(self.ids)
        payload = {**payload, 'requestId': rid}
        ev = threading.Event()
        self.waiting[rid] = [ev, None]
        self.send(ns, payload, dst)
        if not ev.wait(timeout):
            self.waiting.pop(rid, None)
            raise CastError('機器から返事がありません')
        return self.waiting.pop(rid)[1]

    def _recv_exact(self, n):
        buf = b''
        while len(buf) < n:
            chunk = self.sock.recv(n - len(buf))
            if not chunk:
                raise ConnectionError('切れました')
            buf += chunk
        return buf

    def _reader(self):
        try:
            while self.alive:
                ln = struct.unpack('>I', self._recv_exact(4))[0]
                m = _decode(self._recv_exact(ln))
                try:
                    p = json.loads(m['payload']) if m['payload'] else {}
                except ValueError:
                    continue
                self._handle(m, p)
        except Exception as e:
            if self.alive:
                self.status['error'] = f'機器とのつながりが切れました（{e}）'
            self.alive = False
            for w in list(self.waiting.values()):
                w[0].set()

    def _handle(self, m, p):
        typ = p.get('type')
        if m['ns'] == NS_HEART and typ == 'PING':
            self.send(NS_HEART, {'type': 'PONG'}, m['src'])
            return
        if m['ns'] == NS_CONN and typ == 'CLOSE' and m['src'] != 'receiver-0':
            self.transport = None  # ほかの人が機器で別のものを流した、など
            self.status['state'] = 'IDLE'
            self.status['idle_reason'] = 'CLOSED'
        if m['ns'] == NS_ZONE:
            if typ == 'MULTIZONE_STATUS':
                self.zone = (p.get('status') or {}).get('devices') or []
            elif typ in ('DEVICE_UPDATED', 'DEVICE_ADDED') and self.zone is not None and p.get('device'):
                d = p['device']
                self.zone = [x for x in self.zone if x.get('deviceId') != d.get('deviceId')] + [d]
            elif typ == 'DEVICE_REMOVED' and self.zone is not None:
                self.zone = [x for x in self.zone if x.get('deviceId') != p.get('deviceId')]
        if typ == 'RECEIVER_STATUS':
            st = p.get('status', {})
            vol = st.get('volume') or {}
            self.status['volume'] = vol.get('level')
            self.status['muted'] = vol.get('muted', False)
            apps = st.get('applications') or []
            mine = next((a for a in apps if a.get('appId') == DEFAULT_APP), None)
            if not mine and self.transport:
                self.transport = None
                self.status['state'] = 'IDLE'
                self.status['idle_reason'] = 'CLOSED'
        if typ == 'MEDIA_STATUS':
            for s in p.get('status') or []:
                self.media_session = s.get('mediaSessionId', self.media_session)
                self.status['state'] = s.get('playerState', self.status['state'])
                self.status['time'] = float(s.get('currentTime') or 0)
                self.status['updated'] = time.time()
                self.status['idle_reason'] = s.get('idleReason')
                media = s.get('media') or {}
                if media.get('duration'):
                    self.status['duration'] = float(media['duration'])
                if media.get('contentId'):
                    self.status['content'] = media['contentId']
        if typ in ('LOAD_FAILED', 'LOAD_CANCELLED', 'INVALID_REQUEST', 'LAUNCH_ERROR'):
            self.status['error'] = {'LOAD_FAILED': '機器が曲を読み込めませんでした（ファイアウォールで止められているかもしれません）',
                                    'LAUNCH_ERROR': '機器でプレイヤーを起動できませんでした'}.get(typ, f'機器に断られました（{typ}）')
        rid = p.get('requestId')
        if rid in self.waiting:
            self.waiting[rid][1] = p
            self.waiting[rid][0].set()

    def _heartbeat(self):
        while self.alive:
            time.sleep(5)
            try:
                self.send(NS_HEART, {'type': 'PING'}, 'receiver-0')
            except OSError:
                self.alive = False

    # ---------- 操作 ----------

    def launch(self):
        st = self.request(NS_RECV, {'type': 'GET_STATUS'}, 'receiver-0')
        app = next((a for a in ((st or {}).get('status', {}).get('applications') or []) if a.get('appId') == DEFAULT_APP), None)
        if not app:
            st = self.request(NS_RECV, {'type': 'LAUNCH', 'appId': DEFAULT_APP}, 'receiver-0', timeout=20)
            if not st or st.get('type') != 'RECEIVER_STATUS':
                raise CastError('機器でプレイヤーを起動できませんでした')
            app = next((a for a in (st.get('status', {}).get('applications') or []) if a.get('appId') == DEFAULT_APP), None)
        if not app:
            raise CastError('機器でプレイヤーを起動できませんでした')
        self.transport, self.session = app['transportId'], app.get('sessionId')
        self.send(NS_CONN, {'type': 'CONNECT'}, self.transport)

    def load(self, url, content_type, meta, start=0.0, autoplay=True):
        if not self.transport:
            self.launch()
        self.status.update(error=None, idle_reason=None, state='BUFFERING', time=start, duration=meta.get('duration') or 0,
                           updated=time.time(), content=url)
        r = self.request(NS_MEDIA, {
            'type': 'LOAD', 'autoplay': autoplay, 'currentTime': start,
            'media': {'contentId': url, 'contentType': content_type, 'streamType': 'BUFFERED',
                      'duration': meta.get('duration') or None,
                      'metadata': {'metadataType': 3, 'title': meta.get('title', ''), 'artist': meta.get('artist', ''),
                                   'albumName': meta.get('album', ''), 'albumArtist': meta.get('albumartist', ''),
                                   'images': [{'url': meta['image']}] if meta.get('image') else []}},
        }, self.transport, timeout=20)
        if not r or r.get('type') != 'MEDIA_STATUS':
            raise CastError(self.status['error'] or '機器が曲を読み込めませんでした')

    def media(self, typ, **kw):
        if not (self.transport and self.media_session):
            return
        self.send(NS_MEDIA, {'type': typ, 'mediaSessionId': self.media_session, 'requestId': next(self.ids), **kw},
                  self.transport)

    def set_volume(self, level):
        self.send(NS_RECV, {'type': 'SET_VOLUME', 'volume': {'level': max(0.0, min(1.0, level))},
                            'requestId': next(self.ids)}, 'receiver-0')

    def set_mute(self, muted):
        self.send(NS_RECV, {'type': 'SET_VOLUME', 'volume': {'muted': bool(muted)}, 'requestId': next(self.ids)}, 'receiver-0')

    def members(self, timeout=4):
        """グループの中のスピーカー（グループでなければ []）"""
        try:
            self.request(NS_ZONE, {'type': 'GET_STATUS'}, 'receiver-0', timeout)
        except CastError:
            pass
        return list(self.zone or [])

    def close(self, stop_app=True):
        try:
            if stop_app and self.session:
                self.send(NS_RECV, {'type': 'STOP', 'sessionId': self.session, 'requestId': next(self.ids)}, 'receiver-0')
                time.sleep(0.2)
        except OSError:
            pass
        self.alive = False
        try:
            self.sock.close()
        except OSError:
            pass

    def now(self):
        """今の位置（返事のあいだも進めて見せる）"""
        s = dict(self.status)
        if s['state'] == 'PLAYING':
            s['time'] = s['time'] + (time.time() - s['updated'])
        s['alive'] = self.alive
        return s
