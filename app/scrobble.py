"""再生の記録を外のサービスへ送る（Last.fm・ListenBrainz）。設定でオンにしたときだけ。
送る決まりは再生回数と同じ（曲の半分か 4 分を聴いたら。30 秒より短い曲は送らない）。再生を始めたら「今聴いている曲」も送る。
送れなかった分は data の設定（scrobble_pending）にためて、次に送れたときにまとめて送る。"""
import hashlib
import json
import os
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

from version import VERSION

LASTFM_API = os.environ.get('KANADE_LASTFM_URL', 'https://ws.audioscrobbler.com/2.0/')   # 確かめ用に変えられる
LASTFM_AUTH = os.environ.get('KANADE_LASTFM_AUTH', 'https://www.last.fm/api/auth/')
LB_API = os.environ.get('KANADE_LB_URL', 'https://api.listenbrainz.org')
UA = f'Kanade/{VERSION} (+https://github.com/donnma777/kanade-player)'
MIN_LEN = 30
MAX_PENDING = 2000

_lock = threading.Lock()


class Scrobbler:
    def __init__(self, lib):
        self.lib = lib
        self.last_error = ''

    # ---------- 設定 ----------
    def conf(self):
        c = {'lastfm': {}, 'listenbrainz': {}, **(self.lib.get_setting('scrobble') or {})}
        c['lastfm'] = {'on': False, 'key': '', 'secret': '', 'session': '', 'user': '', 'token': '', **c['lastfm']}
        c['listenbrainz'] = {'on': False, 'token': '', 'user': '', **c['listenbrainz']}
        return c

    def save(self, c):
        self.lib.set_setting('scrobble', c)

    def public(self):
        """画面に返す（秘密の値は出さない）"""
        c = self.conf()
        lf, lb = c['lastfm'], c['listenbrainz']
        return {'lastfm': {'on': lf['on'], 'key': lf['key'], 'has_secret': bool(lf['secret']), 'user': lf['user'],
                           'linked': bool(lf['session']), 'waiting': bool(lf['token'])},
                'listenbrainz': {'on': lb['on'], 'user': lb['user'], 'has_token': bool(lb['token'])},
                'pending': len(self.lib.get_setting('scrobble_pending') or []), 'error': self.last_error}

    # ---------- Last.fm ----------
    @staticmethod
    def _sig(params, secret):
        s = ''.join(k + str(params[k]) for k in sorted(params) if k not in ('format', 'callback'))
        return hashlib.md5((s + secret).encode('utf-8')).hexdigest()

    def _lastfm(self, method, params, signed=True, post=True):
        c = self.conf()['lastfm']
        p = {'method': method, 'api_key': c['key'], **{k: v for k, v in params.items() if v not in (None, '')}}
        if signed:
            p['api_sig'] = self._sig(p, c['secret'])
        p['format'] = 'json'
        data = urllib.parse.urlencode(p).encode('utf-8')
        req = urllib.request.Request(LASTFM_API if post else LASTFM_API + '?' + data.decode(), data if post else None,
                                     {'User-Agent': UA})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                j = json.loads(r.read().decode('utf-8'))
        except urllib.error.HTTPError as e:
            try:
                j = json.loads(e.read().decode('utf-8'))
            except Exception:
                raise RuntimeError(f'Last.fm：エラー {e.code}')
        if 'error' in j:
            raise RuntimeError(f"Last.fm：{j.get('message') or j['error']}")
        return j

    def lastfm_begin(self, key, secret):
        """連携の 1 歩目：トークンをもらって、許可のページの URL を返す（ブラウザで開いてもらう）"""
        c = self.conf()
        c['lastfm'].update(key=key.strip(), secret=secret.strip(), session='', user='', token='')
        self.save(c)
        tok = self._lastfm('auth.getToken', {}, post=False)['token']
        c['lastfm']['token'] = tok
        self.save(c)
        return f"{LASTFM_AUTH}?api_key={urllib.parse.quote(c['lastfm']['key'])}&token={urllib.parse.quote(tok)}"

    def lastfm_finish(self):
        """連携の 2 歩目：ブラウザで許可したあと、セッションをもらう"""
        c = self.conf()
        tok = c['lastfm']['token']
        if not tok:
            raise RuntimeError('先に「Last.fm で許可する」を押してください')
        s = self._lastfm('auth.getSession', {'token': tok}, post=False)['session']
        c['lastfm'].update(session=s['key'], user=s.get('name', ''), token='', on=True)
        self.save(c)

    def lastfm_unlink(self):
        c = self.conf()
        c['lastfm'].update(session='', user='', token='', on=False)
        self.save(c)

    # ---------- ListenBrainz ----------
    def _lb(self, path, payload=None, token=None):
        token = token or self.conf()['listenbrainz']['token']
        req = urllib.request.Request(LB_API + path, json.dumps(payload).encode('utf-8') if payload is not None else None,
                                     {'User-Agent': UA, 'Authorization': f'Token {token}', 'Content-Type': 'application/json'})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                return json.loads(r.read().decode('utf-8') or '{}')
        except urllib.error.HTTPError as e:
            raise RuntimeError(f'ListenBrainz：エラー {e.code}')

    def listenbrainz_link(self, token):
        r = self._lb('/1/validate-token', token=token.strip())
        if not r.get('valid'):
            raise RuntimeError('ListenBrainz：トークンが正しくありません')
        c = self.conf()
        c['listenbrainz'].update(token=token.strip(), user=r.get('user_name', ''), on=True)
        self.save(c)

    def listenbrainz_unlink(self):
        c = self.conf()
        c['listenbrainz'].update(token='', user='', on=False)
        self.save(c)

    # ---------- 送る ----------
    @staticmethod
    def _item(t, started=None):
        artist = t.get('artist') or t.get('albumartist') or ''
        title = t.get('title') or os.path.splitext(t.get('file') or '')[0]
        return {'artist': artist, 'track': title, 'album': t.get('album') or '', 'albumArtist': t.get('albumartist') or '',
                'duration': int(t.get('duration') or 0), 'trackNumber': t.get('track') or '',
                'timestamp': int(started or time.time())}

    def _active(self):
        c = self.conf()
        return (c['lastfm']['on'] and c['lastfm']['session']), (c['listenbrainz']['on'] and c['listenbrainz']['token'])

    def now_playing(self, t):
        lf, lb = self._active()
        if not (lf or lb) or (t.get('duration') or 0) < MIN_LEN:
            return
        it = self._item(t)

        def run():
            try:
                if lf:
                    self._lastfm('track.updateNowPlaying', {**{k: it[k] for k in ('artist', 'track', 'album', 'albumArtist', 'duration', 'trackNumber')},
                                                             'sk': self.conf()['lastfm']['session']})
                if lb:
                    self._lb('/1/submit-listens', {'listen_type': 'playing_now', 'payload': [{'track_metadata': self._lb_meta(it)}]})
            except Exception as e:
                self.last_error = str(e)[:200]
        threading.Thread(target=run, daemon=True).start()

    @staticmethod
    def _lb_meta(it):
        return {'artist_name': it['artist'], 'track_name': it['track'], **({'release_name': it['album']} if it['album'] else {}),
                'additional_info': {'duration_ms': it['duration'] * 1000, 'submission_client': 'Kanade', 'submission_client_version': VERSION}}

    def played(self, t, started=None):
        """再生回数を数えたとき（曲の半分か 4 分）。ためてから送る"""
        lf, lb = self._active()
        if not (lf or lb) or (t.get('duration') or 0) < MIN_LEN or not (t.get('artist') or t.get('albumartist')):
            return
        it = self._item(t, started)
        it['to'] = [s for s, on in (('lastfm', lf), ('listenbrainz', lb)) if on]
        with _lock:
            pend = (self.lib.get_setting('scrobble_pending') or []) + [it]
            self.lib.set_setting('scrobble_pending', pend[-MAX_PENDING:])
        threading.Thread(target=self.flush, daemon=True).start()

    def flush(self):
        """ためた分を送る（Last.fm は 50 件ずつ）。送れなかったものは残す"""
        with _lock:
            pend = self.lib.get_setting('scrobble_pending') or []
            if not pend:
                return
            lf, lb = self._active()
            done = set()
            # Last.fm
            lf_items = [(i, p) for i, p in enumerate(pend) if 'lastfm' in p.get('to', [])]
            if lf_items and lf:
                try:
                    sk = self.conf()['lastfm']['session']
                    for n in range(0, len(lf_items), 50):
                        part = lf_items[n:n + 50]
                        params = {'sk': sk}
                        for j, (_, p) in enumerate(part):
                            for k in ('artist', 'track', 'album', 'albumArtist', 'duration', 'trackNumber', 'timestamp'):
                                if p.get(k) not in (None, ''):
                                    params[f'{k}[{j}]'] = p[k]
                        self._lastfm('track.scrobble', params)
                        for i, p in part:
                            p['to'] = [s for s in p['to'] if s != 'lastfm']
                    self.last_error = ''
                except Exception as e:
                    self.last_error = str(e)[:200]
            # ListenBrainz
            lb_items = [p for p in pend if 'listenbrainz' in p.get('to', [])]
            if lb_items and lb:
                try:
                    for n in range(0, len(lb_items), 100):
                        part = lb_items[n:n + 100]
                        self._lb('/1/submit-listens', {'listen_type': 'import' if len(part) > 1 else 'single',
                                                      'payload': [{'listened_at': p['timestamp'], 'track_metadata': self._lb_meta(p)} for p in part]})
                        for p in part:
                            p['to'] = [s for s in p['to'] if s != 'listenbrainz']
                except Exception as e:
                    self.last_error = str(e)[:200]
            # サービスを外したものは送らない
            on = {s for s, a in (('lastfm', lf), ('listenbrainz', lb)) if a}
            left = [p for p in pend if set(p.get('to', [])) & on]
            self.lib.set_setting('scrobble_pending', left)
            return len(pend) - len(left)
