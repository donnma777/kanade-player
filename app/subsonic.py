"""Subsonic 互換の窓口（/rest/…）。Symfonium・DSub・Tempo・substreamer などのスマホのアプリから、Kanade の曲を聴く。

「スマホ・ほかの PC から使う」の窓口（server.RemoteHandler）の中で動く。設定で「音楽アプリから使う」をオンにしたときだけ。
出すのは曲の一覧・ジャケット・音・歌詞と、評価・スター・再生回数・プレイリスト（自動でないもの）の読み書きだけ。
タグの書き換え・ファイルの操作・設定はできない。

ID：曲は Kanade の曲の番号。アルバムは al-…、アーティストは ar-…（名前から作る。並べ替えても変わらない）。
"""
import hashlib
import json
import os
import random
import re
import threading
import time
import xml.sax.saxutils as sx
from datetime import datetime, timezone

import remote_lib
import tags

VERSION = '1.16.1'
AUDIO_TYPES = {}   # server から入れる（import し合わないように）
_idx = {'at': 0, 'n': -1}
_lock = threading.Lock()


class SubError(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code


# ---------- 認証 ----------

def check_auth(conf, p):
    """u と、p（そのまま／enc:16進）か t・s（md5(パスワード＋s)）。合わなければ SubError(40)"""
    user, pw = conf.get('ss_user') or 'kanade', conf.get('ss_pass') or ''
    if not pw or (p.get('u') or '') != user:
        raise SubError(40, 'Wrong username or password')
    if p.get('t') and p.get('s'):
        ok = hashlib.md5((pw + p['s']).encode('utf-8')).hexdigest() == p['t'].lower()
    else:
        given = p.get('p') or ''
        if given.startswith('enc:'):
            try:
                given = bytes.fromhex(given[4:]).decode('utf-8')
            except ValueError:
                given = ''
        import secrets
        ok = secrets.compare_digest(given.encode('utf-8'), pw.encode('utf-8'))
    if not ok:
        time.sleep(0.5)   # 総当たりを遅くする
        raise SubError(40, 'Wrong username or password')


# ---------- 返事（JSON と XML） ----------

def _xml(name, v, out):
    if isinstance(v, list):
        for x in v:
            _xml(name, x, out)
        return
    if not isinstance(v, dict):
        out.append(f'<{name}>{sx.escape(str(v))}</{name}>')
        return
    attrs = ''.join(f' {k}={sx.quoteattr(_s(x))}' for k, x in v.items() if not isinstance(x, (dict, list)) and x is not None and k != 'value')
    kids = [(k, x) for k, x in v.items() if isinstance(x, (dict, list))]
    text = sx.escape(str(v['value'])) if 'value' in v else ''
    if not kids and not text:
        out.append(f'<{name}{attrs}/>')
        return
    out.append(f'<{name}{attrs}>{text}')
    for k, x in kids:
        _xml(k, x, out)
    out.append(f'</{name}>')


def _s(x):
    return 'true' if x is True else 'false' if x is False else str(x)


def render(body, fmt, status='ok'):
    """(バイト列, Content-Type)"""
    head = {'status': status, 'version': VERSION, 'type': 'kanade', 'serverVersion': _app_version(), 'openSubsonic': True}
    if fmt in ('json', 'jsonp'):
        return json.dumps({'subsonic-response': {**head, **body}}, ensure_ascii=False).encode('utf-8'), 'application/json; charset=utf-8'
    out = ['<?xml version="1.0" encoding="UTF-8"?>']
    _xml('subsonic-response', {'xmlns': 'http://subsonic.org/restapi', **head, **body}, out)
    # XML に入れられない文字（タグに紛れ込んだ NUL など）は外す。あるとアプリが返事まるごと読めない
    return re.sub('[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]', '', ''.join(out)).encode('utf-8'), 'text/xml; charset=utf-8'


def error(code, msg, fmt):
    return render({'error': {'code': code, 'message': msg}}, fmt, 'failed')


def _app_version():
    try:
        from version import VERSION as V
        return V
    except Exception:
        return ''


# ---------- 一覧（曲 → アルバム・アーティスト） ----------

def _hid(prefix, key):
    return prefix + hashlib.sha1(key.encode('utf-8')).hexdigest()[:16]


_idxs = {}


def index(lib, kinds=('music',)):
    """曲・アルバム・アーティストの一覧（kinds の種類だけ。Subsonic はミュージックだけ。曲の一覧が変わったときだけ作り直す）"""
    src = remote_lib._all(lib)
    key = tuple(sorted(kinds))
    with _lock:
        _idx = _idxs.setdefault(key, {})
        if _idx.get('src') is src:
            return _idx
        ts = [t for t in src if t.get('kind', 'music') in kinds]
        songs = {t['id']: t for t in ts}
        albums, artists = {}, {}
        for t in ts:
            an = remote_lib.a_artist(t) or '（アーティストなし）'
            arid = _hid('ar-', remote_lib.norm(an))
            ar = artists.setdefault(arid, {'id': arid, 'name': an, 'albums': [], 'tracks': []})
            ar['tracks'].append(t)
            alname = t.get('album') or '（アルバムなし）'
            alid = _hid('al-', remote_lib.album_key(t) if t.get('album') else f'\x1e{os.path.dirname(t["path"]).lower()}')
            al = albums.get(alid)
            if not al:
                al = albums[alid] = {'id': alid, 'name': alname, 'artist': an, 'artistId': arid, 'tracks': [], 'kind': t.get('kind', 'music')}
                ar['albums'].append(al)
            al['tracks'].append(t)
        for al in albums.values():
            g = al['tracks']
            g.sort(key=remote_lib.order)
            years = [int(str(t['year'])[:4]) for t in g if str(t.get('year') or '')[:4].isdigit()]
            al.update(year=min(years) if years else None, genre=next((t['genre'] for t in g if t.get('genre')), None),
                      duration=int(sum(t.get('duration') or 0 for t in g)), added=max(t.get('added') or 0 for t in g),
                      played=max(t.get('last_played') or 0 for t in g), plays=sum(t.get('play_count') or 0 for t in g),
                      rating=max(t.get('rating') or 0 for t in g),
                      art=next((t for t in g if t.get('has_cover') or t.get('folder_cover')), g[0])['id'])
        _idx.clear()
        _idx.update(src=src, songs=songs, albums=albums, artists=artists)
        return _idx


def _iso(ts):
    return datetime.fromtimestamp(ts or 0, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z') if ts else None


def _stars(lib):
    return lib.get_setting('subsonic_starred', {}) or {}


def song(t, ix, stars):
    an = remote_lib.a_artist(t) or '（アーティストなし）'
    alid = _hid('al-', remote_lib.album_key(t) if t.get('album') else f'\x1e{os.path.dirname(t["path"]).lower()}')
    fmt = t.get('format') or ''
    try:
        size = os.path.getsize(t['path'])
    except OSError:
        size = 0
    dur = int(t.get('duration') or 0)
    out = {'id': str(t['id']), 'parent': alid, 'isDir': False, 'title': t.get('title') or os.path.splitext(t.get('file') or '')[0],
           'album': t.get('album') or '', 'artist': t.get('artist') or an, 'track': t.get('track') or None,
           'discNumber': t.get('disc') or None, 'year': int(str(t['year'])[:4]) if str(t.get('year') or '')[:4].isdigit() else None,
           'genre': t.get('genre') or None, 'coverArt': str(t['id']) if (t.get('has_cover') or t.get('folder_cover')) else alid,
           'size': size, 'contentType': AUDIO_TYPES.get(fmt, 'application/octet-stream'), 'suffix': fmt,
           'duration': dur, 'bitRate': int(size * 8 / dur / 1000) if dur and size else None,
           'path': f'{an}/{t.get("album") or "-"}/{t.get("file") or ""}', 'created': _iso(t.get('added')),
           'albumId': alid, 'artistId': _hid('ar-', remote_lib.norm(an)), 'type': 'music', 'mediaType': 'song',
           'playCount': t.get('play_count') or 0, 'played': _iso(t.get('last_played')),
           'userRating': t.get('rating') or None, 'samplingRate': t.get('sample_rate') or None, 'bitDepth': t.get('bits') or None,
           'displayComposer': t.get('composer') or None}
    st = (stars.get('song') or {}).get(str(t['id']))
    if st:
        out['starred'] = _iso(st)
    return {k: v for k, v in out.items() if v is not None}


def album(al, stars, with_songs=False, ix=None):
    out = {'id': al['id'], 'name': al['name'], 'title': al['name'], 'album': al['name'], 'artist': al['artist'], 'artistId': al['artistId'],
           'parent': al['artistId'], 'isDir': True, 'coverArt': al['id'], 'songCount': len(al['tracks']), 'duration': al['duration'],
           'created': _iso(al['added']), 'year': al['year'], 'genre': al['genre'], 'playCount': al['plays'],
           'played': _iso(al['played']), 'userRating': al['rating'] or None}
    st = (stars.get('album') or {}).get(al['id'])
    if st:
        out['starred'] = _iso(st)
    out = {k: v for k, v in out.items() if v is not None}
    if with_songs:
        out['song'] = [song(t, ix, stars) for t in al['tracks']]
    return out


def artist(ar, stars):
    out = {'id': ar['id'], 'name': ar['name'], 'albumCount': len(ar['albums']), 'coverArt': ar['id']}
    st = (stars.get('artist') or {}).get(ar['id'])
    if st:
        out['starred'] = _iso(st)
    return out


def _index_letter(name):
    c = remote_lib.norm(name)[:1].upper()
    return c if 'A' <= c <= 'Z' else '#'


def _artist_indexes(ix, stars):
    groups = {}
    for ar in sorted(ix['artists'].values(), key=lambda a: remote_lib.norm(a['name'])):
        groups.setdefault(_index_letter(ar['name']), []).append(artist(ar, stars))
    keys = sorted(groups, key=lambda k: (k == '#', k))
    return [{'name': k, 'artist': groups[k]} for k in keys]


def _int(p, k, d, lo=0, hi=None):
    try:
        v = int(p.get(k, d))
    except (TypeError, ValueError):
        v = d
    v = max(lo, v)
    return min(hi, v) if hi is not None else v


def _need(p, k):
    v = p.get(k)
    if v in (None, ''):
        raise SubError(10, f'Required parameter is missing: {k}')
    return v


def _track(ix, sid):
    try:
        t = ix['songs'].get(int(sid))
    except (TypeError, ValueError):
        t = None
    if not t:
        raise SubError(70, 'Song not found')
    return t


# ---------- 操作ごと ----------

def handle(lib, name, p, plist):
    """name：ping などの操作名。p：引数（同じ名前の最後の値）、plist：同じ名前の全部の値。返事の中身の dict。
    曲・ジャケットを返すときは ('audio', 曲) か ('art', 曲, 小さく) を返す"""
    ix = index(lib)
    stars = _stars(lib)
    n = name
    if n in ('ping',):
        return {}
    if n == 'getLicense':
        return {'license': {'valid': True, 'email': '', 'licenseExpires': '2099-12-31T00:00:00.000Z'}}
    if n == 'getOpenSubsonicExtensions':
        return {'openSubsonicExtensions': [{'name': 'songLyrics', 'versions': [1]}, {'name': 'formPost', 'versions': [1]}]}
    if n == 'getMusicFolders':
        return {'musicFolders': {'musicFolder': [{'id': 1, 'name': 'Kanade'}]}}
    if n == 'getUser':
        return {'user': {'username': p.get('username') or p.get('u') or 'kanade', 'email': '', 'scrobblingEnabled': True,
                         'adminRole': False, 'settingsRole': False, 'downloadRole': True, 'uploadRole': False, 'playlistRole': True,
                         'coverArtRole': True, 'commentRole': False, 'podcastRole': False, 'streamRole': True, 'jukeboxRole': False,
                         'shareRole': False, 'videoConversionRole': False, 'folder': [1]}}
    if n in ('getScanStatus', 'startScan'):
        return {'scanStatus': {'scanning': False, 'count': len(ix['songs'])}}
    if n == 'getArtists':
        return {'artists': {'ignoredArticles': '', 'index': _artist_indexes(ix, stars)}}
    if n == 'getIndexes':
        return {'indexes': {'ignoredArticles': '', 'lastModified': int(time.time() * 1000), 'index': _artist_indexes(ix, stars)}}
    if n == 'getArtist':
        ar = ix['artists'].get(_need(p, 'id'))
        if not ar:
            raise SubError(70, 'Artist not found')
        als = sorted(ar['albums'], key=lambda a: (a['year'] or 9999, remote_lib.norm(a['name'])))
        return {'artist': {**artist(ar, stars), 'album': [album(a, stars) for a in als]}}
    if n == 'getAlbum':
        al = ix['albums'].get(_need(p, 'id'))
        if not al:
            raise SubError(70, 'Album not found')
        return {'album': album(al, stars, True, ix)}
    if n == 'getMusicDirectory':
        # フォルダで見るアプリ（DSub など）向け：アーティスト → アルバム → 曲
        i = _need(p, 'id')
        if i in ix['artists']:
            ar = ix['artists'][i]
            return {'directory': {'id': i, 'name': ar['name'], 'child': [album(a, stars) for a in
                                                                      sorted(ar['albums'], key=lambda a: (a['year'] or 9999, remote_lib.norm(a['name'])))]}}
        if i in ix['albums']:
            al = ix['albums'][i]
            return {'directory': {'id': i, 'name': al['name'], 'parent': al['artistId'], 'child': [song(t, ix, stars) for t in al['tracks']]}}
        if str(i) == '1':
            return {'directory': {'id': '1', 'name': 'Kanade', 'child': [{**artist(a, stars), 'isDir': True, 'title': a['name']}
                                                                       for a in sorted(ix['artists'].values(), key=lambda a: remote_lib.norm(a['name']))]}}
        raise SubError(70, 'Directory not found')
    if n == 'getSong':
        return {'song': song(_track(ix, _need(p, 'id')), ix, stars)}
    if n in ('getAlbumList', 'getAlbumList2'):
        typ = p.get('type') or 'newest'
        size, off = _int(p, 'size', 10, 1, 500), _int(p, 'offset', 0)
        als = list(ix['albums'].values())
        if typ == 'random':
            random.shuffle(als)
        elif typ == 'newest':
            als.sort(key=lambda a: -a['added'])
        elif typ == 'highest':
            als = sorted([a for a in als if a['rating']], key=lambda a: -a['rating'])
        elif typ == 'frequent':
            als = sorted([a for a in als if a['plays']], key=lambda a: -a['plays'])
        elif typ == 'recent':
            als = sorted([a for a in als if a['played']], key=lambda a: -a['played'])
        elif typ == 'alphabeticalByName':
            als.sort(key=lambda a: remote_lib.norm(a['name']))
        elif typ == 'alphabeticalByArtist':
            als.sort(key=lambda a: (remote_lib.norm(a['artist']), remote_lib.norm(a['name'])))
        elif typ == 'starred':
            st = stars.get('album') or {}
            als = sorted([a for a in als if a['id'] in st], key=lambda a: -st[a['id']])
        elif typ == 'byYear':
            y1, y2 = _int(p, 'fromYear', 0), _int(p, 'toYear', 9999)
            lo, hi = min(y1, y2), max(y1, y2)
            als = sorted([a for a in als if a['year'] and lo <= a['year'] <= hi], key=lambda a: a['year'], reverse=y1 > y2)
        elif typ == 'byGenre':
            g = remote_lib.norm(_need(p, 'genre'))
            als = [a for a in als if any(remote_lib.norm(t.get('genre')) == g for t in a['tracks'])]
            als.sort(key=lambda a: remote_lib.norm(a['name']))
        else:
            raise SubError(0, f'Unknown type: {typ}')
        key = 'albumList2' if n.endswith('2') else 'albumList'
        return {key: {'album': [album(a, stars) for a in als[off:off + size]]}}
    if n == 'getRandomSongs':
        size = _int(p, 'size', 10, 1, 500)
        ts = list(ix['songs'].values())
        if p.get('genre'):
            g = remote_lib.norm(p['genre'])
            ts = [t for t in ts if remote_lib.norm(t.get('genre')) == g]
        y1, y2 = _int(p, 'fromYear', 0), _int(p, 'toYear', 9999)
        if p.get('fromYear') or p.get('toYear'):
            ts = [t for t in ts if str(t.get('year') or '')[:4].isdigit() and y1 <= int(str(t['year'])[:4]) <= y2]
        ts = [t for t in ts if not t.get('no_shuffle')]
        return {'randomSongs': {'song': [song(t, ix, stars) for t in random.sample(ts, min(size, len(ts)))]}}
    if n == 'getGenres':
        g = {}
        for al in ix['albums'].values():
            seen = set()
            for t in al['tracks']:
                name = (t.get('genre') or '').strip()
                if not name:
                    continue
                e = g.setdefault(name, {'value': name, 'songCount': 0, 'albumCount': 0})
                e['songCount'] += 1
                if name not in seen:
                    seen.add(name)
                    e['albumCount'] += 1
        return {'genres': {'genre': sorted(g.values(), key=lambda x: remote_lib.norm(x['value']))}}
    if n == 'getSongsByGenre':
        gn = remote_lib.norm(_need(p, 'genre'))
        cnt, off = _int(p, 'count', 10, 1, 500), _int(p, 'offset', 0)
        ts = sorted([t for t in ix['songs'].values() if remote_lib.norm(t.get('genre')) == gn],
                    key=lambda t: (remote_lib.norm(remote_lib.a_artist(t)), remote_lib.norm(t.get('album')), remote_lib.order(t)))
        return {'songsByGenre': {'song': [song(t, ix, stars) for t in ts[off:off + cnt]]}}
    if n in ('search2', 'search3'):
        q = remote_lib.norm((p.get('query') or '').strip().strip('"'))
        words = [w for w in q.split() if w]
        hit = lambda s: all(w in s for w in words)
        arc, aro = _int(p, 'artistCount', 20, 0, 1000), _int(p, 'artistOffset', 0)
        alc, alo = _int(p, 'albumCount', 20, 0, 1000), _int(p, 'albumOffset', 0)
        soc, soo = _int(p, 'songCount', 20, 0, 5000), _int(p, 'songOffset', 0)
        # 空の検索は「全部」（Symfonium などはこれで全曲を同期する）
        ars = sorted([a for a in ix['artists'].values() if hit(remote_lib.norm(a['name']))], key=lambda a: remote_lib.norm(a['name']))
        als = sorted([a for a in ix['albums'].values() if hit(remote_lib.norm(a['name'] + ' ' + a['artist']))],
                     key=lambda a: (remote_lib.norm(a['artist']), remote_lib.norm(a['name'])))
        if words:
            sos = [t for t in ix['songs'].values()
                   if hit(remote_lib.norm(' '.join(str(t.get(k) or '') for k in ('title', 'artist', 'albumartist', 'album', 'file'))))]
        else:
            sos = list(ix['songs'].values())
        sos.sort(key=lambda t: (remote_lib.norm(remote_lib.a_artist(t)), remote_lib.norm(t.get('album')), remote_lib.order(t)))
        key = 'searchResult3' if n == 'search3' else 'searchResult2'
        return {key: {'artist': [artist(a, stars) for a in ars[aro:aro + arc]], 'album': [album(a, stars) for a in als[alo:alo + alc]],
                      'song': [song(t, ix, stars) for t in sos[soo:soo + soc]]}}
    if n in ('getStarred', 'getStarred2'):
        st_s, st_al, st_ar = stars.get('song') or {}, stars.get('album') or {}, stars.get('artist') or {}
        key = 'starred2' if n.endswith('2') else 'starred'
        return {key: {'artist': [artist(ix['artists'][i], stars) for i in st_ar if i in ix['artists']],
                      'album': [album(ix['albums'][i], stars) for i in st_al if i in ix['albums']],
                      'song': [song(ix['songs'][int(i)], ix, stars) for i in st_s if i.isdigit() and int(i) in ix['songs']]}}
    if n in ('star', 'unstar'):
        st = {k: dict(stars.get(k) or {}) for k in ('song', 'album', 'artist')}
        now = time.time()
        for i in plist.get('id', []):
            kind = 'album' if i.startswith('al-') else 'artist' if i.startswith('ar-') else 'song'
            (st[kind].__setitem__(i, now) if n == 'star' else st[kind].pop(i, None))
        for i in plist.get('albumId', []):
            (st['album'].__setitem__(i, now) if n == 'star' else st['album'].pop(i, None))
        for i in plist.get('artistId', []):
            (st['artist'].__setitem__(i, now) if n == 'star' else st['artist'].pop(i, None))
        lib.set_setting('subsonic_starred', st)
        return {}
    if n == 'setRating':
        i, r = _need(p, 'id'), _int(p, 'rating', 0, 0, 5)
        ids = [t['id'] for t in ix['albums'][i]['tracks']] if i in ix['albums'] else [_track(ix, i)['id']]
        lib.set_user(ids, {'rating': r or None})
        remote_lib._cache['at'] = 0
        return {}
    if n == 'scrobble':
        if str(p.get('submission', 'true')).lower() != 'false':
            for i in plist.get('id', []):
                t = _track(ix, i)
                tm = plist.get('time', [])
                lib.played(t['id'], float(tm[0]) / 1000 if tm else None, t.get('duration') or 0)
            remote_lib._cache['at'] = 0
        return {}
    if n == 'getPlaylists':
        out = []
        for pl in lib.playlists():
            if pl['rule']:
                continue
            ids = [i for i in pl['ids'] if i in ix['songs']]
            out.append(_pl_head(pl, ids, ix))
        return {'playlists': {'playlist': out}}
    if n == 'getPlaylist':
        pl = _playlist(lib, _need(p, 'id'))
        ids = [i for i in pl['ids'] if i in ix['songs']]
        return {'playlist': {**_pl_head(pl, ids, ix), 'entry': [song(ix['songs'][i], ix, stars) for i in ids]}}
    if n == 'createPlaylist':
        songs = [int(_track(ix, i)['id']) for i in plist.get('songId', [])]
        if p.get('playlistId'):
            pl = _playlist(lib, p['playlistId'])
            lib.set_playlist_items(pl['id'], songs)
            if p.get('name'):
                lib.rename_playlist(pl['id'], p['name'])
            pid = pl['id']
        else:
            pid = lib.create_playlist(_need(p, 'name'), songs)
            pid = pid['id'] if isinstance(pid, dict) else pid
        pl = _playlist(lib, pid)
        return {'playlist': {**_pl_head(pl, pl['ids'], ix), 'entry': [song(ix['songs'][i], ix, stars) for i in pl['ids'] if i in ix['songs']]}}
    if n == 'updatePlaylist':
        pl = _playlist(lib, _need(p, 'playlistId'))
        if p.get('name'):
            lib.rename_playlist(pl['id'], p['name'])
        ids = list(pl['ids'])
        rm = sorted({int(x) for x in plist.get('songIndexToRemove', []) if str(x).isdigit()}, reverse=True)
        for k in rm:
            if 0 <= k < len(ids):
                ids.pop(k)
        ids += [int(_track(ix, i)['id']) for i in plist.get('songIdToAdd', [])]
        if rm or plist.get('songIdToAdd'):
            lib.set_playlist_items(pl['id'], ids)
        return {}
    if n == 'deletePlaylist':
        pl = _playlist(lib, _need(p, 'id'))
        lib.delete_playlist(pl['id'])
        return {}
    if n == 'getLyrics':
        a, ti = remote_lib.norm(p.get('artist')), remote_lib.norm(p.get('title'))
        t = next((t for t in ix['songs'].values() if remote_lib.norm(t.get('title')) == ti and (not a or a in remote_lib.norm(t.get('artist')))), None)
        text = _lyrics(t)[0] if t else ''
        return {'lyrics': {'artist': p.get('artist') or '', 'title': p.get('title') or '', **({'value': text} if text else {})}}
    if n == 'getLyricsBySongId':
        t = _track(ix, _need(p, 'id'))
        text, synced = _lyrics(t)
        if not text:
            return {'lyricsList': {'structuredLyrics': []}}
        return {'lyricsList': {'structuredLyrics': [{'displayArtist': t.get('artist') or '', 'displayTitle': t.get('title') or '',
                                                     'lang': 'und', 'synced': bool(synced), 'offset': 0, 'line': synced or [{'value': x} for x in text.splitlines()]}]}}
    if n in ('getArtistInfo', 'getArtistInfo2'):
        return {('artistInfo2' if n.endswith('2') else 'artistInfo'): {}}
    if n in ('getAlbumInfo', 'getAlbumInfo2'):
        return {'albumInfo': {}}
    if n in ('getSimilarSongs', 'getSimilarSongs2'):
        return {('similarSongs2' if n.endswith('2') else 'similarSongs'): {}}
    if n == 'getTopSongs':
        name = remote_lib.norm(p.get('artist'))
        ts = sorted([t for t in ix['songs'].values() if (t.get('play_count') or 0) > 0 and name and
                     name in (remote_lib.norm(t.get('artist')), remote_lib.norm(t.get('albumartist')))], key=lambda t: -(t.get('play_count') or 0))
        return {'topSongs': {'song': [song(t, ix, stars) for t in ts[:_int(p, 'count', 50, 1, 500)]]}}
    if n == 'getNowPlaying':
        return {'nowPlaying': {}}
    if n in ('getPlayQueue', 'savePlayQueue', 'getBookmarks', 'createBookmark', 'deleteBookmark'):
        return {'bookmarks': {}} if n == 'getBookmarks' else {}
    if n == 'getInternetRadioStations':
        return {'internetRadioStations': {}}
    if n == 'getPodcasts':
        return {'podcasts': {}}
    if n == 'getNewestPodcasts':
        return {'newestPodcasts': {}}
    if n == 'getShares':
        return {'shares': {}}
    if n == 'getVideos':
        return {'videos': {}}
    if n in ('stream', 'download'):
        return ('audio', _track(ix, _need(p, 'id')))
    if n == 'getCoverArt':
        i = _need(p, 'id')
        if i in ix['albums']:
            t = ix['songs'][ix['albums'][i]['art']]
        elif i in ix['artists']:
            al = ix['artists'][i]['albums'][0]
            t = ix['songs'][al['art']]
        else:
            t = _track(ix, i)
        return ('art', t, _int(p, 'size', 0) and _int(p, 'size', 0) <= 320)
    raise SubError(0, f'Kanade ではまだ使えない操作です: {n}')


def _pl_head(pl, ids, ix):
    return {'id': str(pl['id']), 'name': pl['name'], 'comment': pl.get('note') or '', 'owner': 'kanade', 'public': False,
            'songCount': len(ids), 'duration': int(sum(ix['songs'][i].get('duration') or 0 for i in ids if i in ix['songs'])),
            'created': _iso(pl.get('created') or time.time()), 'changed': _iso(pl.get('updated') or pl.get('created') or time.time()),
            **({'coverArt': str(ids[0])} if ids else {})}


def _playlist(lib, pid):
    pl = next((x for x in lib.playlists() if str(x['id']) == str(pid) and not x['rule']), None)
    if not pl:
        raise SubError(70, 'Playlist not found')
    return pl


def _lyrics(t):
    """(全文, 時間付きの行 [{start(ms), value}] か None)。同じ名前の .lrc → タグの歌詞"""
    import re
    text = ''
    lrc = os.path.splitext(t['path'])[0] + '.lrc'
    if os.path.isfile(lrc):
        raw = open(lrc, 'rb').read()
        for enc in ('utf-8-sig', 'cp932'):
            try:
                text = raw.decode(enc)
                break
            except UnicodeDecodeError:
                continue
    if not text:
        try:
            text = (tags.read_extra(t['path']) or {}).get('lyrics') or ''
        except Exception:
            text = ''
    lines = []
    for ln in text.splitlines():
        stamps = re.findall(r'\[(\d+):(\d+(?:\.\d+)?)\]', ln)
        body = re.sub(r'\[\d+:\d+(?:\.\d+)?\]', '', ln).strip()
        for mm, ss in stamps:
            lines.append({'start': int((int(mm) * 60 + float(ss)) * 1000), 'value': body})
    if lines:
        lines.sort(key=lambda x: x['start'])
        return '\n'.join(x['value'] for x in lines), lines
    return text.strip(), None
