"""AirPlay（REGZA などの AirPlay 2 のテレビ・スピーカー）へ音を送る。

しくみ：
- 機器を探す … mDNS で _airplay._tcp.local を聞く（cast.py と同じ読み方）
- 送る … pyatv の「音声を送り込む」（一時的な組み合わせなので PIN は要らない機器が多い）
  曲は soundfile で読み、44.1kHz・16bit・ステレオに直してから渡す
- 曲と曲のあいだを空けない … 1 本の流れのまま、今の曲を読み終えたら次の曲を続けて読む。
  テレビの曲名・ジャケットは、次の曲が鳴り始めるころに送り直す
- pyatv が曲を読むのに使う miniaudio は DLL がこの PC で止められるので使わない（代わりを入れておく）
- M4A は soundfile で読めないので、画面（WebView2）で読み解いた WAV を受け取って送る
- 一時停止・シークは、その位置から送り直す

わかったこと（REGZA 43Z670R）：
- pyatv は PCM をリトルエンディアンのまま送るが、それだと大きな雑音になる → ビッグエンディアンで渡す
- pyatv は音量を決めないと 100% で送る → 必ず先に音量を決める
- pyatv は PIN を使わない組み合わせでも /pair-pin-start を送り、返事に 2.5 秒かかる → 飛ばす
"""
import asyncio
import io
import ipaddress
import math
import os
import socket
import struct
import sys
import threading
import time
import warnings
from unittest import mock

warnings.filterwarnings('ignore', category=DeprecationWarning, module=r'pyatv|airplay')
for _m in ('miniaudio', '_miniaudio'):
    sys.modules.setdefault(_m, mock.MagicMock())  # 使わない部品の代わり

import numpy as np  # noqa: E402
import soundfile as sf  # noqa: E402
import pyatv  # noqa: E402
import pyatv.conf as pyatv_conf  # noqa: E402
import pyatv.protocols.raop as _raop  # noqa: E402
from pyatv.const import Protocol  # noqa: E402
from pyatv.interface import MediaMetadata  # noqa: E402
from pyatv.protocols.raop.audio_source import AudioSource  # noqa: E402
from pyatv.protocols.raop.stream_client import StreamClient  # noqa: E402
from pyatv.protocols.raop.parsers import MetadataType  # noqa: E402

import cast  # noqa: E402

SUPPORTED = {'.mp3', '.flac', '.ogg', '.oga', '.opus', '.wav'}  # soundfile で読める形式（M4A は画面で WAV にしてから）
RATE = 44100
BYTE_ORDER = '>'            # 送る PCM の並び。リトルエンディアンでは REGZA が雑音になった
FADE_IN = RATE * 3 // 10    # 流れの始まりの 0.3 秒で音を上げる
DEFAULT_VOLUME = 0.10       # 音量を決めていないときに機器へ設定する（REGZA は 25% でも大きかった）
LATENCY = 2.0               # 送ってから鳴るまで（機器の中の溜め）。表示と曲名の切り替えに使う


class AirPlayError(Exception):
    pass


def can_read(path):
    return os.path.splitext(path)[1].lower() in SUPPORTED


# ---------- 機器を探す ----------

def discover(timeout=3.0):
    q = struct.pack('>HHHHHH', 0, 0, 1, 0, 0, 0) + cast._qname('_airplay._tcp.local') + struct.pack('>HH', 12, 1)
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    s.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)
    s.settimeout(0.3)
    recs, src = [], {}
    try:
        end, sent = time.time() + timeout, 0
        while time.time() < end:
            if sent < 3 and time.time() > end - timeout + sent * 0.8:
                s.sendto(q, ('224.0.0.251', 5353))
                sent += 1
            try:
                data, addr = s.recvfrom(9000)
            except socket.timeout:
                continue
            try:
                rr = cast._parse(data)
            except Exception:
                continue
            recs += rr
            for name, _, _ in rr:
                src.setdefault(name, addr[0])
    finally:
        s.close()
    ptr = [v for n, t, v in recs if t == 'PTR' and n.startswith('_airplay')]
    srv = {n: v for n, t, v in recs if t == 'SRV'}
    txt = {n: v for n, t, v in recs if t == 'TXT'}
    a = {n: v for n, t, v in recs if t == 'A'}
    out = {}
    for inst in dict.fromkeys(ptr):
        port, target = srv.get(inst, (7000, None))
        info = txt.get(inst, {})
        host = a.get(target) or src.get(inst)
        feats = info.get('features', '0x0').split(',')
        try:
            f = int(feats[0], 16) | (int(feats[1], 16) << 32 if len(feats) > 1 else 0)
        except ValueError:
            f = 0
        if not host or not (f >> 9 & 1):  # 音声に対応していない機器は外す
            continue
        key = info.get('deviceid') or inst
        model = ' '.join(x for x in (info.get('manufacturer'), info.get('model')) if x)
        out[key] = {'kind': 'airplay', 'name': inst.split('._airplay')[0], 'model': model or 'AirPlay',
                    'host': host, 'port': port, 'id': key, 'group': False, 'txt': info}
    return sorted(out.values(), key=lambda d: d['name'])


def with_metadata_types(txt):
    """pyatv は TXT の md（0=曲名など, 1=ジャケット, 2=進み具合）がないと曲名もジャケットも送らない。
    md は _raop の情報にしかないので、_airplay の features の印（17=曲名など, 15=ジャケット, 16=進み具合）から作る"""
    if 'md' in txt:
        return txt
    feats = txt.get('features', '0x0').split(',')
    try:
        f = int(feats[0], 16) | (int(feats[1], 16) << 32 if len(feats) > 1 else 0)
    except ValueError:
        return txt
    md = [str(k) for k, bit in ((0, 17), (1, 15), (2, 16)) if f >> bit & 1]
    return {**txt, 'md': ','.join(md)} if md else txt


# ---------- 1 曲を読む（44.1kHz・ステレオ・float） ----------

class Track:
    def __init__(self, tid, path, start, meta, end=None):
        if not can_read(path):
            raise AirPlayError('この形式は読めません')
        self.tid, self.meta, self.start = tid, meta, start
        self.f = sf.SoundFile(path)
        self.in_rate = self.f.samplerate
        if start:
            self.f.seek(min(int(start * self.in_rate), max(0, self.f.frames - 1)))
        # 終了時刻（曲ごとの再生設定）があれば、そこまでで曲の終わりにする
        self.left = int((end - start) * self.in_rate) if end and end > start else None
        self.out = np.zeros((0, 2), dtype=np.float32)
        self.prev = None
        self.pos = 0.0
        self.eof = False

    def _resample(self, x):
        """直線でつなぐ簡単な変換（続きのつなぎ目もなめらかに）"""
        if self.in_rate == RATE:
            return x
        buf = x if self.prev is None else np.concatenate([self.prev, x])
        step = self.in_rate / RATE
        last = len(buf) - 1
        if last < 1 or self.pos > last:
            self.prev = buf[-1:]
            self.pos -= len(buf) - 1
            return np.zeros((0, 2), dtype=np.float32)
        n = int(math.floor((last - self.pos) / step)) + 1
        idx = self.pos + np.arange(n) * step
        i0 = np.minimum(np.floor(idx).astype(np.int64), last - 1)
        frac = (idx - i0)[:, None].astype(np.float32)
        y = buf[i0] * (1 - frac) + buf[i0 + 1] * frac
        self.pos = idx[-1] + step - last
        self.prev = buf[-1:]
        return y

    def read(self, n):
        """n フレームまで返す。少なければ曲の終わり"""
        while len(self.out) < n and not self.eof:
            want = 4096 if self.left is None else min(4096, self.left)
            x = self.f.read(want, dtype='float32', always_2d=True) if want > 0 else []
            if not len(x):
                self.eof = True
                break
            if self.left is not None:
                self.left -= len(x)
            if x.shape[1] == 1:
                x = np.repeat(x, 2, axis=1)
            elif x.shape[1] > 2:
                x = x[:, :2]
            self.out = np.concatenate([self.out, self._resample(x)])
        chunk, self.out = self.out[:n], self.out[n:]
        return chunk

    def close(self):
        self.f.close()


# ---------- 何曲も続けて流す ----------

class Stream(AudioSource):
    """pyatv に渡す 1 本の流れ。今の曲が終わったら、session から次の曲をもらって続ける"""

    def __init__(self, session, first):
        self.session = session
        self.cur = first
        self.frames_out = 0
        self.segments = [(0, first)]  # (流れの中で始まるフレーム, 曲)
        self.eof = False
        self.rate, self.ch, self.size = RATE, 2, 2

    def configure(self, rate, ch, size):
        if (rate, ch, size) != (RATE, 2, 2):
            raise AirPlayError(f'思っていない形式を求められました（{rate}/{ch}/{size}）')

    async def readframes(self, nframes):
        parts, need = [], nframes
        while need > 0 and self.cur:
            c = self.cur.read(need)
            if len(c):
                parts.append(c)
                need -= len(c)
            if need > 0 and self.cur.eof:
                nxt = self.session._take_next()
                self.cur.close()
                self.cur = nxt
                if nxt:  # すき間なく次の曲へ
                    self.segments.append((self.frames_out + nframes - need, nxt))
                    self.session._on_switch(nxt, self.frames_out + nframes - need)
        if not parts:
            self.eof = True
            return self.NO_FRAMES
        chunk = np.concatenate(parts)
        if self.frames_out < FADE_IN:
            # 流れの始まりは少しずつ大きくする（いきなり大きな音を出さない）
            g = np.minimum(1.0, (self.frames_out + np.arange(len(chunk))) / FADE_IN)[:, None].astype(np.float32)
            chunk = chunk * g
        self.frames_out += len(chunk)
        return (np.clip(chunk, -1, 1) * 32767).astype(BYTE_ORDER + 'i2').tobytes()

    def at(self, frame):
        """流れの中のフレーム → (曲, 曲の中の秒)"""
        seg_start, tr = self.segments[0]
        for s, t in self.segments:
            if s <= frame:
                seg_start, tr = s, t
        return tr, tr.start + max(0, frame - seg_start) / RATE

    async def get_metadata(self):
        return self.segments[0][1].meta

    async def close(self):
        if self.cur:
            self.cur.close()
            self.cur = None

    @property
    def sample_rate(self):
        return self.rate

    @property
    def channels(self):
        return self.ch

    @property
    def sample_size(self):
        return self.size

    @property
    def duration(self):
        return int(self.segments[0][1].meta.duration or 0)


_next_source = {}
_clients = {}  # 流れ → pyatv の StreamClient（曲名などを送り直すのに使う）


async def _open_source(source, rate, ch, size):
    """pyatv が曲を開くところを差し替える（miniaudio を使わず、こちらで用意した流れを渡す）"""
    src = _next_source.pop(id(asyncio.current_task()), None)
    if src is None:
        raise AirPlayError('送る曲がありません')
    src.configure(rate, ch, size)
    return src

_raop.open_source = _open_source

_orig_send_audio = StreamClient.send_audio


async def _send_audio(self, source, *args, **kw):
    _clients[id(source)] = self
    try:
        return await _orig_send_audio(self, source, *args, **kw)
    finally:
        _clients.pop(id(source), None)

StreamClient.send_audio = _send_audio


# 一時的な組み合わせでも pyatv は毎回 /pair-pin-start を送り、REGZA はその返事に 2.5 秒かかる。
# PIN を使わないので飛ばす（断られたら元のやり方でやり直す）
from pyatv.protocols.airplay.auth import hap_transient as _hapt  # noqa: E402

_orig_verify = _hapt.AirPlayHapTransientPairVerifyProcedure.verify_credentials


async def _fast_verify(self):
    post = self.http.post

    async def skip_pin_start(path, *a, **kw):
        if path == '/pair-pin-start':
            return None
        return await post(path, *a, **kw)
    self.http.post = skip_pin_start
    try:
        return await _orig_verify(self)
    except Exception:
        self.http.post = post
        return await _orig_verify(self)
    finally:
        self.http.post = post

_hapt.AirPlayHapTransientPairVerifyProcedure.verify_credentials = _fast_verify


# pyatv の曲名などの詰め方は、長さに「文字数」を入れている（正しくはバイト数）。
# 英語は合うが、日本語（1 文字 3 バイト）だと壊れて REGZA に表示されない → バイト数にする
from pyatv.protocols.dmap import tags as _dmap_tags  # noqa: E402


def _string_tag(name, value):
    data = value.encode('utf-8')
    return name.encode('utf-8') + len(data).to_bytes(4, byteorder='big') + data

_dmap_tags.string_tag = _string_tag


# ---------- 機器とのやりとり ----------

class Session:
    """1 台の AirPlay 機器。pyatv は asyncio なので、専用のスレッドで動かす"""

    def __init__(self, dev):
        self.dev = dev
        self.loop = asyncio.new_event_loop()
        threading.Thread(target=self.loop.run_forever, daemon=True).start()
        self.alive = True
        self.atv = None
        self.task = None
        self.stream = None
        self.stopping = False
        self.current = None   # (曲の id, ファイル, MediaMetadata) … 一時停止から戻るとき用
        self.next = None      # 次に流す曲 (id, ファイル, MediaMetadata)
        self.volume = None
        self.status = {'state': 'IDLE', 'time': 0.0, 'duration': 0.0, 'idle_reason': None,
                       'volume': None, 'muted': False, 'updated': time.time(), 'error': None, 'track_id': None}
        try:
            self.conf = self._run(self._make_conf(), 15)
        except Exception:
            self.close()
            raise

    def _run(self, coro, timeout=25):
        return asyncio.run_coroutine_threadsafe(coro, self.loop).result(timeout)

    async def _make_conf(self):
        d = self.dev
        txt = d.get('txt') or {}
        if txt:
            # 探したときの情報（TXT）から、pyatv の設定を直接組み立てる（pyatv の確かめ直しは不安定で遅いため）
            # pyatv はここで「古い書き方」の注意を必ず出すので、そのあいだだけ表示を止める
            show, warnings.showwarning = warnings.showwarning, lambda *a, **k: None
            try:
                conf = pyatv_conf.AppleTV(ipaddress.ip_address(d['host']), d['name'])
                conf.add_service(pyatv_conf.AirPlayService(txt.get('deviceid') or d['id'], int(d['port']), properties=txt))
                conf.add_service(pyatv_conf.RaopService(txt.get('deviceid') or d['id'], int(d['port']),
                                                        properties=with_metadata_types(txt)))
            finally:
                warnings.showwarning = show
            return conf
        for _ in range(3):
            confs = await pyatv.scan(self.loop, hosts=[d['host']], timeout=4)
            conf = next((c for c in confs if c.get_service(Protocol.AirPlay)), None)
            if conf:
                return conf
        raise AirPlayError(f'{d.get("name", "機器")}が見つかりません（電源が入っているか確かめてください）')

    async def _stop_stream(self):
        if self.task and not self.task.done():
            self.stopping = True
            try:
                await self.atv.remote_control.stop()
            except Exception:
                pass
            try:
                await asyncio.wait_for(asyncio.shield(self.task), 6)
            except Exception:
                self.task.cancel()
        if self.atv:
            self.atv.close()
            self.atv = None

    async def _play(self, tid, path, start, meta, end=None):
        await self._stop_stream()
        first = Track(tid, path, start, meta, end)
        self.stopping = False
        self.atv = await pyatv.connect(self.conf, self.loop, protocol=Protocol.AirPlay)
        # 必ず音量を決めてから送る。決めないと pyatv は最大音量で送ってしまう
        vol = DEFAULT_VOLUME if self.volume is None else self.volume
        self.status['volume'] = vol
        await self.atv.audio.set_volume(vol * 100)
        self.stream = Stream(self, first)
        self.status.update(state='BUFFERING', time=start, duration=meta.duration or 0, idle_reason=None,
                           updated=time.time(), error=None, track_id=tid)
        self.task = self.loop.create_task(self._run_stream(self.stream))

    async def _run_stream(self, st):
        _next_source[id(asyncio.current_task())] = st
        finished = False
        try:
            self.status['state'] = 'PLAYING'
            await self.atv.stream.stream_file(io.BytesIO(b''), metadata=st.segments[0][1].meta)
            finished = True
        except Exception as e:
            finished = st.eof  # 最後まで送ったあとに切れるのは、終わっただけ
            if not finished and not self.stopping:
                self.status['error'] = f'AirPlay で送れなくなりました（{type(e).__name__}）'
        finally:
            _next_source.pop(id(asyncio.current_task()), None)
            await st.close()
        if not self.stopping and st is self.stream:
            last, pos = st.at(st.frames_out)
            self.status.update(state='IDLE', idle_reason='FINISHED' if finished else 'ERROR',
                               time=pos, updated=time.time(), track_id=last.tid)
            self.current = None
        if self.atv:
            self.atv.close()
            self.atv = None

    # 流れの中から呼ばれる（pyatv のスレッド）

    def _take_next(self):
        nxt, self.next = self.next, None
        if not nxt:
            return None
        try:
            return Track(nxt[0], nxt[1], nxt[3] if len(nxt) > 3 else 0, nxt[2], nxt[4] if len(nxt) > 4 else None)
        except Exception as e:
            self.status['error'] = f'次の曲を読めませんでした（{e}）'
            return None

    def _on_switch(self, tr, frame):
        """次の曲を読み始めた。実際に鳴り始めるころにテレビの表示を変える"""
        self.current = (tr.tid, None, tr.meta)
        st = self.stream
        self.loop.call_later(LATENCY, lambda: self.loop.create_task(self._send_metadata(st, tr)))

    async def _send_metadata(self, st, tr):
        client = _clients.get(id(st))
        if not client or st is not self.stream:
            return
        try:
            ctx, types = client.context, client._metadata_types
            client._metadata = tr.meta
            if MetadataType.Progress in types and tr.meta.duration:
                now = ctx.rtptime
                await client.rtsp.set_parameter('progress', f'{now}/{now}/{now + int(tr.meta.duration * RATE)}')
            if MetadataType.Text in types:
                await client.rtsp.set_metadata(ctx.rtsp_session, ctx.rtpseq, ctx.rtptime, tr.meta)
            if MetadataType.Artwork in types and tr.meta.artwork:
                await client.rtsp.set_artwork(ctx.rtsp_session, ctx.rtpseq, ctx.rtptime, tr.meta.artwork)
        except Exception as e:
            print('曲名をテレビに送れませんでした:', e)

    # ---------- 外から呼ぶもの（ほかのスレッドから） ----------

    @staticmethod
    def make_meta(title, artist, album, duration, artwork=None):
        return MediaMetadata(title=title, artist=artist, album=album, artwork=artwork, duration=duration)

    def load(self, tid, path, start, meta, autoplay=True, end=None):
        self.current = (tid, path, meta, 0, end)
        self.next = None
        if not autoplay:
            self._run(self._stop_stream())
            self.status.update(state='PAUSED', time=start, duration=meta.duration or 0, idle_reason=None,
                               updated=time.time(), track_id=tid)
            return
        try:
            self._run(self._play(tid, path, start, meta, end))
        except AirPlayError:
            raise
        except Exception as e:
            raise AirPlayError(f'AirPlay で送れませんでした（{type(e).__name__}: {e}）')

    def set_next(self, tid, path, meta, start=0, end=None):
        """今の曲のあとに、すき間なく流す曲（None で取り消し）"""
        self.next = (tid, path, meta, start, end) if tid is not None else None

    def control(self, action, value=None):
        if action == 'PAUSE':
            n = self.now()
            self._run(self._stop_stream())
            if n.get('track_id') is not None and self.current and self.current[0] != n['track_id']:
                self.current = None  # 切り替えの途中で止めたら、表示中の曲で続ける
            self.status.update(state='PAUSED', time=n['time'], updated=time.time(), track_id=n.get('track_id'))
        elif action == 'PLAY':
            if self.status['state'] != 'PLAYING':
                c = self._resume_target()
                if c:
                    self._run(self._play(c[0], c[1], self.status['time'], c[2], c[4] if len(c) > 4 else None))
        elif action == 'STOP':
            self._run(self._stop_stream())
            self.status.update(state='PAUSED', time=0.0, updated=time.time())
        elif action == 'SEEK':
            sec = float(value or 0)
            n = self.now()
            if n['state'] in ('PLAYING', 'BUFFERING'):
                c = self._resume_target(n.get('track_id'))
                if c:
                    self._run(self._play(c[0], c[1], sec, c[2], c[4] if len(c) > 4 else None))
            else:
                self.status.update(time=sec, updated=time.time())
        elif action == 'VOLUME':
            self.volume = max(0.0, min(1.0, float(value)))
            self.status['volume'] = self.volume
            if self.atv:
                try:
                    self._run(self.atv.audio.set_volume(self.volume * 100), 5)
                except Exception:
                    pass

    def _resume_target(self, tid=None):
        """一時停止・シークで送り直す曲 (id, ファイル, meta)。ファイルは外（サーバー）に教えてもらう"""
        tid = tid if tid is not None else self.status.get('track_id')
        if self.current and self.current[0] == tid and self.current[1]:
            return self.current
        return self.resolver(tid) if self.resolver and tid is not None else None

    resolver = None  # 曲の id → (id, ファイル, meta)。サーバーが入れる

    def now(self):
        s = dict(self.status)
        s['volume'] = DEFAULT_VOLUME if self.volume is None else self.volume
        st = self.stream
        if s['state'] == 'PLAYING' and st and self.task and not self.task.done():
            # 送ったぶんから少し遅れて鳴る（機器の中の溜め）ので、その分を引く
            tr, pos = st.at(max(0, st.frames_out - int(LATENCY * RATE)))
            s['track_id'] = tr.tid
            s['time'] = pos if st.frames_out > LATENCY * RATE else tr.start
            s['duration'] = tr.meta.duration or 0
        s['alive'] = self.alive
        return s

    def close(self):
        try:
            self._run(self._stop_stream(), 10)
        except Exception:
            pass
        self.alive = False
        self.loop.call_soon_threadsafe(self.loop.stop)
