"""CD の情報を MusicBrainz 以外からも探す。
- GnuDB（freedb を引き継いだ無料の CD データベース）：設定でオンにして、連絡先のメールアドレスを入れた人だけ使う
  （GnuDB の決まりで、問い合わせのたびに連絡のつくアドレスを送るため）。https://gnudb.org/howtognudb.php
- 名前で探す：アルバム名・アーティストで iTunes と MusicBrainz を探し、曲数が CD と同じものを、曲の長さが近い順に
候補の形は ripper.lookup と同じ（by に 'gnudb'・'itunes'・'musicbrainz' を入れる）。"""
import os
import re
import urllib.parse
import urllib.request

import suggest

APP = 'KanadeMusicPlayer'   # GnuDB の決まり：短い・ありふれた名前は使わない
from version import VERSION
GNUDB = os.environ.get('KANADE_GNUDB_URL', 'https://gnudb.gnudb.org/~cddb/cddb.cgi')   # 確かめのときは偽のサーバー
EMAIL_RE = re.compile(r'^[^@\s+]+@[^@\s+]+\.[^@\s+]+$')


# ---------- GnuDB ----------

def freedb_id(toc):
    """freedb（CDDB）のディスク ID と、問い合わせに要るオフセット・秒数（データトラックも数える決まり）"""
    tracks = toc['tracks']
    offsets = [t['lba'] + 150 for t in tracks]
    leadout = toc['leadout'] + 150

    def digits(n):
        return sum(int(c) for c in str(n))
    n = sum(digits(o // 75) for o in offsets)
    total = leadout // 75 - offsets[0] // 75
    disc = ((n % 0xff) << 24) | (total << 8) | len(tracks)
    return f'{disc:08x}', offsets, leadout // 75


def _gnudb(cmd, email):
    user, host = email.split('@', 1)
    q = urllib.parse.urlencode({'cmd': cmd, 'hello': f'{user} {host} {APP} {VERSION}', 'proto': '6'})
    req = urllib.request.Request(f'{GNUDB}?{q}', headers={'User-Agent': suggest.UA})
    with urllib.request.urlopen(req, timeout=20) as r:
        return r.read().decode('utf-8', 'replace').replace('\r', '').split('\n')


def gnudb_lookup(toc, email, limit=5):
    if not EMAIL_RE.match(email or ''):
        raise ValueError('GnuDB の連絡先のメールアドレスが正しくありません（設定の「CD の取り込み」）')
    disc, offsets, secs = freedb_id(toc)
    lines = _gnudb(f'cddb query {disc} {len(offsets)} {" ".join(map(str, offsets))} {secs}', email)
    code = lines[0][:3] if lines else ''
    matches = []
    if code == '200':
        p = lines[0].split(' ', 3)
        matches.append((p[1], p[2]))
    elif code in ('210', '211'):
        for ln in lines[1:]:
            if ln.strip() == '.':
                break
            p = ln.split(' ', 2)
            if len(p) >= 2:
                matches.append((p[0], p[1]))
    elif code not in ('202', ''):
        raise ValueError(f'GnuDB：{lines[0][:120]}')
    out = []
    audio = [t for t in toc['tracks'] if t['audio']]
    for cat, did in matches[:limit]:
        rec = _gnudb(f'cddb read {cat} {did}', email)
        if not rec or not rec[0].startswith('210'):
            continue
        f = {}
        for ln in rec[1:]:
            if ln.strip() == '.':
                break
            if '=' in ln and not ln.startswith('#'):
                k, v = ln.split('=', 1)
                f[k] = f.get(k, '') + v   # 長いものは何行かに分かれている
        artist, _, album = f.get('DTITLE', '').partition(' / ')
        if not album:
            album, artist = artist, ''
        various = artist.strip().lower() in ('various', 'various artists', 'v.a.', 'va', 'オムニバス')
        tracks = []
        for i, t in enumerate(toc['tracks']):
            title = f.get(f'TTITLE{i}', '')
            ta = ''
            if ' / ' in title and (various or not artist):
                ta, _, title = title.partition(' / ')
            tracks.append({'num': t['num'], 'title': title.strip(), 'artist': (ta or artist).strip(),
                           'length': t['sectors'] / 75, 'mb_track': '', 'mb_recording': ''})
        out.append({'release_id': '', 'album': album.strip(), 'albumartist': artist.strip(), 'year': f.get('DYEAR', '').strip()[:4],
                    'date': '', 'country': '', 'barcode': '', 'label': '', 'catalog': '', 'genre': f.get('DGENRE', '').strip(),
                    'disc': 1, 'disctotal': 1, 'tracks': [t for t in tracks if any(a['num'] == t['num'] for a in audio)],
                    'cover_front': False, 'cover_url': '', 'thumb': '', 'by': 'gnudb'})
    return out


def toc_from_lengths(seconds):
    """取り込んだ曲の長さ（秒）から CD の目次を組み立てる（1 秒 = 75 フレーム。CD から取り込んだ FLAC・WAV ならほぼ同じになる）"""
    tracks, lba = [], 0
    for i, s in enumerate(seconds):
        n = max(1, round((s or 0) * 75))
        tracks.append({'num': i + 1, 'lba': lba, 'audio': True, 'sectors': n})
        lba += n
    return {'tracks': tracks, 'leadout': lba}


# ---------- 名前で探す（iTunes・MusicBrainz） ----------

def _score(cand_lengths, cd_lengths):
    """曲の長さの差（秒）の平均。小さいほど近い"""
    pairs = [(a, b) for a, b in zip(cand_lengths, cd_lengths) if a]
    if not pairs:
        return 999
    return sum(abs(a - b) for a, b in pairs) / len(pairs)


def search_itunes(q, n, cd_lengths):
    out = []
    data = suggest._get_json('https://itunes.apple.com/search?' + urllib.parse.urlencode(
        {'term': q, 'entity': 'album', 'country': 'JP', 'lang': 'ja_jp', 'limit': 15}))
    for a in (data or {}).get('results', [])[:15]:
        if (a.get('trackCount') or 0) < n:   # 曲数が足りないアルバムは合わない（何枚組は多くてよい）
            continue
        songs = suggest._get_json('https://itunes.apple.com/lookup?' + urllib.parse.urlencode(
            {'id': a['collectionId'], 'entity': 'song', 'country': 'JP', 'lang': 'ja_jp'}))
        items = [s for s in (songs or {}).get('results', []) if s.get('wrapperType') == 'track']
        # 何枚組なら、曲数が合う 1 枚を選ぶ
        discs = {}
        for s in items:
            discs.setdefault(s.get('discNumber') or 1, []).append(s)
        for dn, ss in sorted(discs.items()):
            ss.sort(key=lambda s: s.get('trackNumber') or 0)
            if len(ss) != n:
                continue
            art = a.get('artworkUrl100') or ''
            out.append({'release_id': '', 'album': a.get('collectionName') or '', 'albumartist': a.get('artistName') or '',
                        'year': (a.get('releaseDate') or '')[:4], 'date': '', 'country': a.get('country') or '', 'barcode': '',
                        'label': '', 'catalog': '', 'genre': a.get('primaryGenreName') or '', 'disc': dn, 'disctotal': len(discs),
                        'tracks': [{'num': i + 1, 'title': s.get('trackName') or '', 'artist': s.get('artistName') or '',
                                    'length': (s.get('trackTimeMillis') or 0) / 1000, 'mb_track': '', 'mb_recording': ''}
                                   for i, s in enumerate(ss)],
                        'cover_front': bool(art), 'cover_url': art.replace('100x100bb', '600x600bb'),
                        'thumb': art.replace('100x100bb', '250x250bb'), 'by': 'itunes',
                        'score': _score([(s.get('trackTimeMillis') or 0) / 1000 for s in ss], cd_lengths)})
        if len(out) >= 6:
            break
    return out


def search_musicbrainz(q, n, cd_lengths):
    import ripper
    data = ripper._mb('https://musicbrainz.org/ws/2/release?' + urllib.parse.urlencode({'query': q, 'fmt': 'json', 'limit': 15}))
    out = []
    for rel in (data or {}).get('releases', []):
        if not any(m.get('track-count') == n for m in rel.get('media') or []):
            continue
        full = ripper._mb(f'https://musicbrainz.org/ws/2/release/{rel["id"]}?inc=recordings+artist-credits+labels&fmt=json')
        if not full:
            continue
        media = full.get('media') or []
        pick = next((m for m in media if m.get('track-count') == n), None)
        if not pick:
            continue
        aa = ripper._credit(full.get('artist-credit'))
        tracks = []
        for t in pick.get('tracks') or []:
            rec = t.get('recording') or {}
            tracks.append({'num': t.get('position'), 'title': t.get('title') or rec.get('title') or '',
                           'artist': ripper._credit(t.get('artist-credit') or rec.get('artist-credit')) or aa,
                           'length': (t.get('length') or rec.get('length') or 0) / 1000,
                           'mb_track': t.get('id'), 'mb_recording': rec.get('id')})
        labels = full.get('label-info') or []
        out.append({'release_id': full.get('id'), 'album': full.get('title') or '', 'albumartist': aa,
                    'year': (full.get('date') or '')[:4], 'date': full.get('date') or '', 'country': full.get('country') or '',
                    'barcode': full.get('barcode') or '', 'label': ((labels[0].get('label') or {}).get('name') if labels else '') or '',
                    'catalog': (labels[0].get('catalog-number') if labels else '') or '', 'genre': '',
                    'disc': pick.get('position') or 1, 'disctotal': len(media) or 1, 'tracks': tracks,
                    'cover_front': bool((full.get('cover-art-archive') or {}).get('front')),
                    'cover_url': f'https://coverartarchive.org/release/{full.get("id")}/front-500',
                    'thumb': f'https://coverartarchive.org/release/{full.get("id")}/front-250',
                    'by': 'musicbrainz', 'score': _score([t['length'] for t in tracks], cd_lengths)})
        if len(out) >= 4:   # MusicBrainz は 1 秒に 1 回なので、たくさんは調べない
            break
    return out


def search_discogs(q, n, cd_lengths, token):
    """Discogs（各自のトークン）。CD のものを探して、曲数が同じ 1 枚を選ぶ"""
    res = suggest._dc_get('/database/search', token, {'q': q, 'type': 'release', 'format': 'CD', 'per_page': 10}).get('results') or []
    out = []
    for r in res[:6]:   # 1 分に 60 回までなので、中身を見るのは 6 つまで
        rel = suggest._dc_get(f"/releases/{r['id']}", token)
        discs = {}
        for t in rel.get('tracklist') or []:
            if t.get('type_', 'track') != 'track':
                continue
            d, no = suggest._dc_pos(t.get('position'))
            if no:
                discs.setdefault(int(d or 1), []).append(t)
        aa = suggest._dc_artists(rel.get('artists'))
        labels = rel.get('labels') or [{}]
        img = (rel.get('images') or [{}])[0]
        barcode = next((i.get('value') for i in rel.get('identifiers') or [] if i.get('type') == 'Barcode'), '') or ''
        for dn, ts in sorted(discs.items()):
            if len(ts) != n:
                continue
            tracks = [{'num': i + 1, 'title': t.get('title') or '', 'artist': suggest._dc_artists(t.get('artists')) or aa,
                       'length': suggest._dc_secs(t.get('duration')), 'mb_track': '', 'mb_recording': ''} for i, t in enumerate(ts)]
            out.append({'release_id': '', 'album': rel.get('title') or '', 'albumartist': aa,
                        'year': str(rel.get('year') or '') if rel.get('year') else (rel.get('released') or '')[:4],
                        'date': rel.get('released') or '', 'country': rel.get('country') or '', 'barcode': re.sub(r'\D', '', barcode),
                        'label': suggest._dc_name(labels[0].get('name')), 'catalog': labels[0].get('catno') or '',
                        'genre': ((rel.get('styles') or []) + (rel.get('genres') or []) or [''])[0],
                        'disc': dn, 'disctotal': len(discs), 'tracks': tracks,
                        'cover_front': bool(img.get('uri')), 'cover_url': img.get('uri') or '', 'thumb': img.get('uri150') or r.get('thumb') or '',
                        'by': 'discogs', 'score': _score([t['length'] for t in tracks], cd_lengths)})
    return out


def search_by_name(q, toc, discogs_token=''):
    """名前で探す。曲数が同じものだけ、曲の長さが近い順"""
    q = (q or '').strip()
    if not q:
        raise ValueError('アルバム名やアーティストを入れてください')
    audio = [t for t in toc['tracks'] if t['audio']]
    n, cd_lengths = len(audio), [t['sectors'] / 75 for t in audio]
    out, errors = [], []
    # iTunes と MusicBrainz（と Discogs）を同時に（MusicBrainz は 1 秒に 1 回なので遅い）
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(3) as ex:
        futs = {fn.__name__.replace('search_', ''): ex.submit(fn, q, n, cd_lengths) for fn in (search_itunes, search_musicbrainz)}
        if discogs_token:
            futs['Discogs'] = ex.submit(search_discogs, q, n, cd_lengths, discogs_token)
        for name, f in futs.items():
            try:
                out += f.result(timeout=60)
            except Exception as e:
                if name == 'Discogs' and getattr(e, 'code', 0) == 401:
                    errors.append('Discogs のトークンが使えませんでした（設定の「ライブラリ」→「タグの候補」で確かめてください）')
                else:
                    errors.append(f'{name}: {e}')
    # CD のトラック番号に合わせる（候補は 1 始まりの通し番号）
    nums = [t['num'] for t in audio]
    for c in out:
        for t, num in zip(c['tracks'], nums):
            t['num'] = num
    out.sort(key=lambda c: c.get('score', 999))
    return {'candidates': out[:10], 'errors': errors}
