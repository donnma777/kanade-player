"""タグの候補を出す。ファイル名・同じフォルダの曲・iTunes Search API・MusicBrainz から。"""
import json
import os
import re
import shutil
import subprocess
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from difflib import SequenceMatcher

from version import VERSION
UA = f'Kanade/{VERSION} (+https://github.com/donnma777/kanade-player)'
TIMEOUT = 8
COVER_HOSTS = ('mzstatic.com', 'coverartarchive.org', 'archive.org', 'discogs.com')
DISCOGS = os.environ.get('KANADE_DISCOGS_URL', 'https://api.discogs.com')   # 確かめのときは偽のサーバー
GENERIC_DIRS = {'music', 'ミュージック', 'download', 'downloads', 'ダウンロード', 'desktop',
                'デスクトップ', 'new folder', '新しいフォルダー', 'unknown', 'misc', 'その他'}

_mb_lock = threading.Lock()
_mb_last = 0.0


def norm(s):
    s = unicodedata.normalize('NFKC', str(s or '')).lower()
    return re.sub(r'[\s\-_・~〜!！?？.,、。\'"()\[\]（）「」『』]+', '', s)


def sim(a, b):
    a, b = norm(a), norm(b)
    if not a or not b:
        return 0.0
    if a == b:
        return 1.0
    if a in b or b in a:
        return 0.85
    return SequenceMatcher(None, a, b).ratio()


def _get_json(url, headers=None):
    req = urllib.request.Request(url, headers={'User-Agent': UA, **(headers or {})})
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
        return json.loads(r.read().decode('utf-8'))


# ---------- ファイル名から ----------

def parse_filename(path):
    stem = os.path.splitext(os.path.basename(path))[0]
    s = unicodedata.normalize('NFKC', stem).replace('_', ' ').strip()
    out = {}
    m = re.match(r'^(?:(\d{1,2})[-.])?(\d{1,3})\s*(?:[-.)]\s*|\s+)(.+)$', s)
    if m and int(m.group(2)) < 200:
        if m.group(1):
            out['disc'] = str(int(m.group(1)))
        out['track'] = str(int(m.group(2)))
        s = m.group(3).strip()
    parts = [p.strip() for p in re.split(r'\s+-\s+|\s+–\s+', s) if p.strip()]
    if len(parts) >= 2:
        out['artist'] = parts[0]
        out['title'] = ' - '.join(parts[1:])
    else:
        out['title'] = s
    return out


def _folder_guess(path, roots):
    """アーティスト/アルバム/曲 の並びならフォルダ名を使う"""
    d = os.path.dirname(os.path.abspath(path))
    roots = [os.path.normcase(os.path.abspath(r)) for r in roots]
    out = {}
    if os.path.normcase(d) in roots:
        return out
    album = os.path.basename(d)
    if album and album.lower() not in GENERIC_DIRS:
        m = re.match(r'^(.+?)\s+-\s+(.+)$', album)
        if m:
            out['albumartist'], out['album'] = m.group(1).strip(), m.group(2).strip()
        else:
            out['album'] = album
        parent = os.path.dirname(d)
        pname = os.path.basename(parent)
        if 'albumartist' not in out and os.path.normcase(parent) not in roots \
                and pname and pname.lower() not in GENERIC_DIRS:
            out['albumartist'] = pname
    return out


def local_candidate(track, siblings, roots):
    guess = parse_filename(track['path'])
    fields = {}
    for k, v in _folder_guess(track['path'], roots).items():
        fields[k] = v
    # 同じフォルダのほかの曲で多い値
    from_sib = []
    for k in ('album', 'albumartist', 'year', 'genre', 'disctotal'):
        vals = [str(s[k]) for s in siblings if s['id'] != track['id'] and s.get(k)]
        if vals:
            v, n = Counter(vals).most_common(1)[0]
            if n * 2 >= len(vals):
                fields[k] = v
                from_sib.append(k)
    artists = [s['artist'] for s in siblings if s['id'] != track['id'] and s.get('artist')]
    if artists:
        v, n = Counter(artists).most_common(1)[0]
        if n * 2 >= len(artists):
            fields['artist'] = v
    fields.update({k: v for k, v in guess.items() if v})
    if 'albumartist' in fields and 'artist' not in fields:
        fields['artist'] = fields['albumartist']
    if siblings and 'tracktotal' not in fields and len(siblings) > 1 and 'track' in fields:
        nums = [s['track'] for s in siblings if s.get('track')]
        fields['tracktotal'] = str(max([len(siblings), *nums]))
    if not fields:
        return None
    label = 'ファイル名' + ('・同じフォルダの曲' if from_sib else '') + 'から'
    return {'source': 'local', 'source_label': label, 'score': 50, 'fields': fields,
            'cover_url': None, 'thumb': None}


# ---------- iTunes ----------

def search_itunes(title, artist):
    term = f'{artist} {title}'.strip()
    if not term:
        return []
    q = urllib.parse.urlencode({'term': term, 'media': 'music', 'entity': 'song',
                                'country': 'JP', 'lang': 'ja_jp', 'limit': 15})
    data = _get_json('https://itunes.apple.com/search?' + q)
    out = []
    for r in data.get('results', []):
        if r.get('kind') != 'song':
            continue
        art = r.get('artworkUrl100') or ''
        out.append({
            'source': 'itunes', 'source_label': 'iTunes',
            'fields': {
                'title': r.get('trackName', ''), 'artist': r.get('artistName', ''),
                'album': r.get('collectionName', ''),
                'albumartist': r.get('collectionArtistName') or r.get('artistName', ''),
                'track': str(r.get('trackNumber') or ''), 'tracktotal': str(r.get('trackCount') or ''),
                'disc': str(r.get('discNumber') or ''), 'disctotal': str(r.get('discCount') or ''),
                'year': (r.get('releaseDate') or '')[:4], 'genre': r.get('primaryGenreName', ''),
            },
            'length': (r.get('trackTimeMillis') or 0) / 1000,
            'thumb': art or None,
            'cover_url': art.replace('100x100bb', '600x600bb') if art else None,
        })
    return out


# ---------- MusicBrainz ----------

def _mb_quote(s):
    return '"' + re.sub(r'(["\\])', r'\\\1', s) + '"'


def search_musicbrainz(title, artist):
    global _mb_last
    if not title:
        return []
    q = f'recording:{_mb_quote(title)}'
    if artist:
        q += f' AND artist:{_mb_quote(artist)}'
    url = 'https://musicbrainz.org/ws/2/recording?' + urllib.parse.urlencode(
        {'query': q, 'fmt': 'json', 'limit': 10})
    for attempt in range(2):
        with _mb_lock:  # 1秒に1回まで
            wait = 1.1 - (time.time() - _mb_last)
            if wait > 0:
                time.sleep(wait)
            _mb_last = time.time()
        try:
            data = _get_json(url)
            break
        except urllib.error.HTTPError as e:
            # 混んでいると 503 が返るので、少し待って1回だけやり直す
            if e.code != 503 or attempt:
                raise
            time.sleep(1.5)
        except (urllib.error.URLError, OSError):
            # 途中で接続を切られた・時間切れ：少し待って1回だけやり直す
            if attempt:
                raise
            time.sleep(1.5)
    out = []
    for rec in data.get('recordings', []):
        credit = ''.join(a.get('name', '') + a.get('joinphrase', '') for a in rec.get('artist-credit', []))
        releases = rec.get('releases') or []
        releases.sort(key=lambda r: (r.get('status') != 'Official',
                                     (r.get('release-group') or {}).get('primary-type') != 'Album',
                                     r.get('date') or '9999'))
        for rel in releases[:2]:
            media = (rel.get('media') or [{}])[0]
            tr = (media.get('track') or [{}])[0]
            rel_credit = ''.join(a.get('name', '') + a.get('joinphrase', '')
                                 for a in rel.get('artist-credit', [])) or credit
            out.append({
                'source': 'musicbrainz', 'source_label': 'MusicBrainz',
                'fields': {
                    'title': rec.get('title', ''), 'artist': credit, 'album': rel.get('title', ''),
                    'albumartist': rel_credit,
                    'track': str(tr.get('number') or '') if str(tr.get('number') or '').isdigit() else '',
                    'tracktotal': str(media.get('track-count') or rel.get('track-count') or ''),
                    'disc': str(media.get('position') or ''),
                    'disctotal': '', 'year': (rel.get('date') or '')[:4], 'genre': '',
                },
                'length': (rec.get('length') or 0) / 1000,
                'thumb': f'https://coverartarchive.org/release/{rel["id"]}/front-250',
                'cover_url': f'https://coverartarchive.org/release/{rel["id"]}/front-500',
            })
    return out


# ---------- AcoustID（音の指紋） ----------

def search_acoustid(path, app_key, user_key, fpcalc_path=''):
    """Chromaprint で曲の指紋を作り、AcoustID 経由で MusicBrainz の候補を得る。"""
    exe = fpcalc_path.strip() if fpcalc_path else (shutil.which('fpcalc') or '')
    if not exe or not os.path.isfile(exe):
        raise ValueError('fpcalc が見つかりません。設定の「ライブラリ」→「音から曲を調べる」で場所を指定してください')
    if not app_key or not user_key:
        raise ValueError('AcoustID のアプリキーとユーザーキーを設定してください')
    try:
        p = subprocess.run([exe, '-json', path], capture_output=True, text=True, timeout=90,
                           check=True, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        fp = json.loads(p.stdout)
    except subprocess.TimeoutExpired as e:
        raise ValueError('音の解析が時間切れになりました') from e
    except (OSError, subprocess.CalledProcessError, json.JSONDecodeError) as e:
        raise ValueError('音の指紋を作れませんでした（fpcalc の場所とファイル形式を確認してください）') from e
    duration = int(float(fp.get('duration') or 0))
    fingerprint = str(fp.get('fingerprint') or '')
    if duration < 5 or not fingerprint:
        raise ValueError('曲の長さが短すぎるか、音の指紋を作れませんでした')

    payload = urllib.parse.urlencode({'format': 'json', 'duration': duration, 'fingerprint': fingerprint,
                                      'meta': 'recordings+releasegroups+compress'}).encode('utf-8')
    req = urllib.request.Request('https://api.acoustid.org/v2/lookup', data=payload, method='POST', headers={
        'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded',
        'Acoustid-App-Key': app_key, 'Acoustid-User-Key': user_key,
    })
    with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
        data = json.loads(r.read().decode('utf-8'))
    if data.get('status') != 'ok':
        err = data.get('error') or {}
        raise ValueError(f'AcoustID: {err.get("description") or err.get("message") or "検索できませんでした"}')

    out, seen = [], set()
    for result in sorted(data.get('results') or [], key=lambda x: -float(x.get('score') or 0)):
        for rec in result.get('recordings') or []:
            artists = rec.get('artists') or []
            artist = ' & '.join(a.get('name', '') for a in artists if a.get('name'))
            releases = rec.get('releasegroups') or []
            album = releases[0].get('title', '') if releases else ''
            title = rec.get('title') or ''
            if not title:
                continue
            key = (norm(title), norm(artist), norm(album))
            if key in seen:
                continue
            seen.add(key)
            out.append({'source': 'acoustid', 'source_label': '音（AcoustID）',
                        'score': round(float(result.get('score') or 0) * 100),
                        'fields': {'title': title, 'artist': artist, 'album': album,
                                   'albumartist': artist, 'track': '', 'tracktotal': '', 'disc': '',
                                   'disctotal': '', 'year': '', 'genre': ''},
                        'thumb': None, 'cover_url': None})
            if len(out) >= 12:
                return out
    return out


# ---------- Discogs（各自のトークンで。1 分に 60 回まで） ----------

def _dc_get(path, token, params=None):
    url = DISCOGS + path + ('?' + urllib.parse.urlencode(params) if params else '')
    return _get_json(url, {'Authorization': f'Discogs token={token}'})


def _dc_name(s):
    """Discogs の名前の飾り（同じ名前の人を分ける「 (2)」、表記違いの「*」）を外す"""
    return re.sub(r'\s*\(\d+\)$', '', str(s or '').strip()).rstrip('*').strip()


def _dc_artists(lst):
    out = ''
    for a in lst or []:
        out += _dc_name(a.get('anv') or a.get('name')) + (f" {a['join'].strip()} " if (a.get('join') or '').strip() not in ('', ',') else ', ' if a.get('join') == ',' else '')
    return re.sub(r'(, )+$', '', out.strip())


def _dc_secs(s):
    m = re.fullmatch(r'(?:(\d+):)?(\d+):(\d{2})', str(s or '').strip())
    return (int(m.group(1) or 0) * 3600 + int(m.group(2)) * 60 + int(m.group(3))) if m else 0


def _dc_pos(pos):
    """曲の位置（「3」「1-02」「CD2-5」「2.07」）→ (ディスク, 番号)。レコードの「A1」などは ('', '')"""
    m = re.fullmatch(r'(?:(?:CD)?(\d+)[-.])?(\d+)', str(pos or '').strip())
    return (m.group(1) or '', m.group(2)) if m else ('', '')


def identity_discogs(token):
    """トークンが使えるか（使える人の名前）"""
    return _dc_get('/oauth/identity', token).get('username') or ''


def search_discogs(title, artist, token):
    if not title or not token:
        return []
    params = {'type': 'release', 'track': title, 'per_page': 8}
    if artist:
        params['artist'] = artist
    res = _dc_get('/database/search', token, params).get('results') or []
    if not res and artist:   # アーティストの書き方が違うと出ないので、曲名だけでも
        params.pop('artist')
        res = _dc_get('/database/search', token, params).get('results') or []
    out = []
    for r in res[:3]:   # 曲の番号・長さは中身を見ないと分からないので、上の 3 つだけ
        rel = _dc_get(f"/releases/{r['id']}", token)
        tracks = [t for t in rel.get('tracklist') or [] if t.get('type_', 'track') == 'track']
        if not tracks:
            continue
        best = max(tracks, key=lambda t: sim(title, t.get('title', '')))
        if sim(title, best.get('title', '')) < 0.5:
            continue
        disc, no = _dc_pos(best.get('position'))
        poss = [_dc_pos(t.get('position')) for t in tracks]
        same_disc = [p for p in poss if p[1] and p[0] == disc]
        discs = {p[0] for p in poss if p[0]}
        aa = _dc_artists(rel.get('artists'))
        img = (rel.get('images') or [{}])[0]
        out.append({
            'source': 'discogs', 'source_label': 'Discogs',
            'fields': {
                'title': best.get('title', ''), 'artist': _dc_artists(best.get('artists')) or aa,
                'album': rel.get('title', ''), 'albumartist': aa,
                'track': str(int(no)) if no else '', 'tracktotal': str(len(same_disc)) if no else '',
                'disc': str(int(disc)) if disc else '', 'disctotal': str(len({d for d in discs if d})) if disc else '',
                'year': str(rel.get('year') or '') if rel.get('year') else (rel.get('released') or '')[:4],
                'genre': ((rel.get('styles') or []) + (rel.get('genres') or []) or [''])[0],
            },
            'length': _dc_secs(best.get('duration')),
            'thumb': img.get('uri150') or r.get('thumb') or None,
            'cover_url': img.get('uri') or r.get('cover_image') or None,
            'url': rel.get('uri') or '',
        })
    return out


# ---------- まとめ ----------

def _score(c, title, artist, duration):
    f = c['fields']
    s = 0.55 * sim(title, f['title'])
    s += 0.25 * sim(artist, f['artist']) if artist else 0.12
    if duration and c.get('length'):
        diff = abs(duration - c['length'])
        s += 0.2 * max(0.0, 1 - max(0.0, diff - 2) / 15)
    else:
        s += 0.08
    return round(s * 100)


def _friendly_error(fn, e):
    name = {'search_itunes': 'iTunes', 'search_musicbrainz': 'MusicBrainz', 'discogs': 'Discogs'}.get(fn.__name__, fn.__name__)
    if isinstance(e, urllib.error.HTTPError) and e.code == 401 and name == 'Discogs':
        return 'Discogs のトークンが使えませんでした（設定の「ライブラリ」→「タグの候補」で確かめてください）'
    if isinstance(e, urllib.error.HTTPError):
        why = '混んでいるようです' if e.code in (429, 503) else f'エラー {e.code}'
    elif isinstance(e, (urllib.error.URLError, OSError)):
        why = 'つながりませんでした'
    else:
        why = '答えを読めませんでした'
    return f'{name} は{why}。もう一度探すと出ることがあります'


def suggest(track, siblings, roots, discogs_token=''):
    guess = parse_filename(track['path'])
    title = track.get('title') or guess.get('title', '')
    artist = track.get('artist') or guess.get('artist', '') or track.get('albumartist') or ''
    results, errors = [], []
    local = local_candidate(track, siblings, roots)

    def run(fn):
        try:
            return fn(title, artist)
        except Exception as e:
            errors.append(_friendly_error(fn, e))
            return []

    fns = [search_itunes, search_musicbrainz]
    if discogs_token:
        def discogs(t, a):
            return search_discogs(t, a, discogs_token)
        fns.append(discogs)
    with ThreadPoolExecutor(len(fns)) as ex:
        for rs in ex.map(run, fns):
            results.extend(rs)
    # アーティストつきで見つからなければ曲名だけで
    if artist and not results and title:
        try:
            results.extend(search_itunes(title, ''))
        except Exception:
            pass
    for c in results:
        c['score'] = _score(c, title, artist, track.get('duration'))
        c.pop('length', None)
    seen, uniq = set(), []
    for c in sorted(results, key=lambda c: -c['score']):
        key = (c['source'], norm(c['fields']['title']), norm(c['fields']['artist']), norm(c['fields']['album']))
        if key not in seen:
            seen.add(key)
            uniq.append(c)
    out = uniq[:12]
    if local:
        out.append(local)
    return {'query': {'title': title, 'artist': artist}, 'candidates': out, 'errors': errors}


def _public_host(host):
    """ネットの向こうの場所か（この PC・家の中のネットワーク・特別な番地は断る）"""
    import ipaddress
    import socket
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        return False
    for info in infos:
        ip = ipaddress.ip_address(info[4][0].split('%')[0])
        if not ip.is_global or ip.is_multicast:
            return False
    return bool(infos)


def fetch_user_image(url):
    """自分で貼った URL の画像（どのサイトでもよいが、この PC や家の中を指すものは断る。10MB まで）"""
    u = urllib.parse.urlparse(url)
    if u.scheme not in ('http', 'https') or not u.hostname:
        raise ValueError('http か https の URL にしてください')
    if not _public_host(u.hostname):
        raise ValueError('この場所の画像は使えません（この PC や家の中のネットワークを指しています）')

    class NoPrivateRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            h = urllib.parse.urlparse(newurl).hostname or ''
            if not _public_host(h):
                raise ValueError('この場所の画像は使えません')
            return super().redirect_request(req, fp, code, msg, headers, newurl)
    opener = urllib.request.build_opener(NoPrivateRedirect)
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with opener.open(req, timeout=15) as r:
        data = r.read(10 * 1024 * 1024 + 1)
    if len(data) > 10 * 1024 * 1024:
        raise ValueError('画像が大きすぎます（10MB まで）')
    return data


def fetch_cover(url):
    host = urllib.parse.urlparse(url).hostname or ''
    if not any(host == h or host.endswith('.' + h) for h in COVER_HOSTS):
        raise ValueError('この場所の画像は使えません')
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with urllib.request.urlopen(req, timeout=15) as r:
        final = urllib.parse.urlparse(r.geturl()).hostname or ''
        if not any(final == h or final.endswith('.' + h) for h in COVER_HOSTS):
            raise ValueError('この場所の画像は使えません')
        data = r.read(10 * 1024 * 1024 + 1)
    if len(data) > 10 * 1024 * 1024:
        raise ValueError('画像が大きすぎます')
    return data
