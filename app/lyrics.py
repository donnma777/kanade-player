"""歌詞がない曲の歌詞を LRCLIB（lrclib.net、無料・登録不要）で探す。
見つけた歌詞（と「見つからなかった」こと）は data/lyrics に取っておく。"""
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request

import suggest

API = 'https://lrclib.net/api'
from version import VERSION
UA = f'Kanade/{VERSION} (+https://github.com/donnma777/kanade-player)'
MISS_DAYS = 7  # 見つからなかった曲は、この日数は探し直さない


def _get(path, params):
    req = urllib.request.Request(f'{API}/{path}?' + urllib.parse.urlencode(params), headers={'User-Agent': UA})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.loads(r.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise


def _pick(item):
    return {'synced': item.get('syncedLyrics') or '', 'plain': item.get('plainLyrics') or '',
            'source': 'LRCLIB', 'source_id': item.get('id'),
            'matched': f'{item.get("artistName", "")} - {item.get("trackName", "")}'}


def search(title, artist, album, duration):
    if not title:
        return None
    # まずはぴったりの曲を
    if artist and duration:
        item = _get('get', {'track_name': title, 'artist_name': artist, 'album_name': album or '',
                            'duration': int(round(duration))})
        if item and (item.get('syncedLyrics') or item.get('plainLyrics')):
            return _pick(item)
    # なければ探して、長さと名前が近いものを選ぶ
    params = {'track_name': title}
    if artist:
        params['artist_name'] = artist
    best, score = None, 0.0
    for item in (_get('search', params) or [])[:20]:
        if not (item.get('syncedLyrics') or item.get('plainLyrics')) or item.get('instrumental'):
            continue
        if duration and item.get('duration') and abs(item['duration'] - duration) > 3:
            continue  # 長さが違うのは別の曲（ライブ版など）
        s = suggest.sim(title, item.get('trackName')) * 0.6 + (suggest.sim(artist, item.get('artistName')) * 0.4 if artist else 0.2)
        s += 0.05 if item.get('syncedLyrics') else 0  # 時刻つきを少し優先
        if s > score:
            best, score = item, s
    return _pick(best) if best and score >= 0.6 else None


class Cache:
    def __init__(self, folder):
        self.folder = folder

    def _path(self, tid):
        return os.path.join(self.folder, f'{int(tid)}.json')

    def get(self, tid):
        try:
            with open(self._path(tid), encoding='utf-8') as f:
                return json.load(f)
        except (OSError, ValueError):
            return None

    def put(self, tid, data):
        os.makedirs(self.folder, exist_ok=True)
        with open(self._path(tid), 'w', encoding='utf-8') as f:
            json.dump({**data, 'at': time.time()}, f, ensure_ascii=False)

    def lookup(self, t):
        """{found, synced, plain, source, matched} を返す。取っておいたものがあればそれを"""
        c = self.get(t['id'])
        if c and (c.get('found') or time.time() - c.get('at', 0) < MISS_DAYS * 86400):
            return c
        try:
            r = search(t.get('title') or os.path.splitext(t['file'])[0], t.get('artist') or t.get('albumartist') or '',
                       t.get('album') or '', t.get('duration') or 0)
        except Exception as e:
            return {'found': False, 'error': f'歌詞を探せませんでした（{e}）'}
        data = {'found': True, **r} if r else {'found': False}
        self.put(t['id'], data)
        return data
