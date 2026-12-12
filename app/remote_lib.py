"""スマホ・ほかの PC の画面（remote.html）でライブラリを見る・探すための一覧。
アルバム・アーティスト・プレイリスト・よく聴く・最近追加と、打ちながら探す（アーティスト・アルバム・曲に分けて。名義でも）。"""
import re
import threading
import time
import unicodedata

_cache = {'at': 0, 'tracks': []}
_lock = threading.Lock()


def norm(s):
    return unicodedata.normalize('NFKC', str(s or '')).lower().strip()


def _all(lib):
    """全部の曲（20 秒だけ覚えておく。5 万曲でも続けて探すときに重くならないように）"""
    with _lock:
        if time.time() - _cache['at'] > 20:
            _cache['tracks'] = lib.all()
            _cache['at'] = time.time()
        ts = _cache['tracks']
    hide = getattr(_local, 'hide', None)
    return [t for t in ts if t.get('kind', 'music') not in hide] if hide else ts


def forget():
    """種類を変えたときなど、すぐ読み直す"""
    with _lock:
        _cache['at'] = 0


_local = threading.local()


def use_guest(on):
    """ゲスト用の合言葉の問い合わせか（ラベルは自分のメモなので、ゲストには出さない）"""
    _local.guest = bool(on)


def use_hidden(kinds):
    """この問い合わせで見せない種類（ゲスト用の合言葉で、PC の設定で隠した種類）。どの一覧・検索にも出さない"""
    _local.hide = set(kinds or ())


def use_kind(kind):
    """この問い合わせで見る種類（ミュージック・ポッドキャスト・ASMR など）"""
    _local.kind = kind or 'music'


def tracks(lib):
    """いま見ている種類の曲だけ（プレイリスト・フォルダは種類に関係なく全部）"""
    k = getattr(_local, 'kind', 'music')
    return [t for t in _all(lib) if t.get('kind', 'music') == k]


def kinds(lib, names):
    """曲がある種類と、その曲の数（ミュージックはいつも先頭）"""
    n = {}
    for t in _all(lib):
        n[t.get('kind', 'music')] = n.get(t.get('kind', 'music'), 0) + 1
    return [{'kind': k, 'name': v, 'count': n.get(k, 0)} for k, v in names.items() if k == 'music' or n.get(k)]


def a_artist(t):
    return t.get('albumartist') or t.get('artist') or ''


def album_key(t):
    return f"{norm(a_artist(t))}\x1f{norm(t.get('album'))}"


def order(t):
    # 曲番号がない作品（ASMR など）は、フォルダ → ファイル名の順（PC の並びと同じ）
    import os
    return (t.get('disc') or 1, t.get('track') or 0, norm(os.path.dirname(t.get('path') or '')), norm(t.get('title') or t.get('file')))


RESUME_KINDS = set()   # 続きから再生する種類（server の resume_kinds()。問い合わせごとに server から入れる）


def resume_of(t):
    """続きから再生する位置（その種類で続きからがオンで、始めたばかり・終わり近くでなければ）。なければ 0"""
    pos = t.get('resume_pos') or 0
    if not pos or t.get('kind', 'music') not in RESUME_KINDS:
        return 0
    dur = t.get('duration') or 0
    return int(pos) if pos >= 5 and (not dur or pos < dur - 15) else 0


def item(t):
    import os
    return {'id': t['id'], 'title': t.get('title') or os.path.splitext(t.get('file') or '')[0],
            'artist': t.get('artist') or t.get('albumartist') or '', 'album': t.get('album') or '', 'duration': t.get('duration') or 0,
            'rating': t.get('rating') or 0, 'kind': t.get('kind', 'music'), 'resume': resume_of(t), 'size': t.get('size') or 0,
            'resume_on': t.get('kind', 'music') in RESUME_KINDS,
            'labels': [] if getattr(_local, 'guest', False) else (t.get('labels') or [])}


def _albums_of(ts):
    groups = {}
    for t in ts:
        if not t.get('album'):
            continue
        groups.setdefault(album_key(t), []).append(t)
    out = []
    for k, g in groups.items():
        g.sort(key=order)
        art = next((t for t in g if t.get('has_cover') or t.get('folder_cover')), g[0])
        years = [str(t.get('year') or '')[:4] for t in g if t.get('year')]
        out.append({'key': k, 'album': g[0].get('album'), 'artist': a_artist(g[0]), 'year': min(years) if years else '',
                    'count': len(g), 'art': art['id'], 'added': max(t.get('added') or 0 for t in g)})
    return out


def albums(lib, sort='added'):
    out = _albums_of(tracks(lib))
    if sort == 'name':
        out.sort(key=lambda a: (norm(a['album']), norm(a['artist'])))
    else:
        out.sort(key=lambda a: -a['added'])
    return out[:600]


# ---------- 名義 ----------

GROUPS_FN = None   # 名義のまとまりをそろえる関数（server.alias_groups。server から入れる。import し合わないように）


def _groups(lib):
    raw = lib.get_setting('artist_aliases', [])
    return GROUPS_FN(raw) if GROUPS_FN else []


def _names(g):
    return [n for n in dict.fromkeys([*g['display'], g['name'], *g['aliases']]) if n]


def _name_in(n, w):
    """タグ n に名前 w が入っているか（英数字の名前は単語の途中では当てない。app.js の nameIn と同じ）"""
    if len(w) < 2:
        return False
    for m in re.finditer(re.escape(w), n):
        a, b = m.start(), m.end()
        if (w[0].isalnum() and w[0].isascii() and a > 0 and n[a - 1].isascii() and n[a - 1].isalnum()) or \
           (w[-1].isalnum() and w[-1].isascii() and b < len(n) and n[b].isascii() and n[b].isalnum()):
            continue
        return True
    return False


def _primary(name, groups):
    k = norm(name)
    for g in groups:
        if any(norm(x) == k for x in _names(g)):
            d = next((x for x in g['display'] if norm(x) == k), None)
            return d or (g['display'][0] if g['display'] else g['name'] or name)
    return name


ARTIST_BY = ('album', 'track', 'alias', 'composer', 'lyricist')


def _by_names(t, by, groups):
    """by の分け方での、その曲の人（名義は代表名に）。album＝アルバムアーティスト、track＝曲のアーティスト、composer・lyricist＝作曲者・作詞者"""
    v = {'album': a_artist(t), 'track': t.get('artist') or t.get('albumartist'), 'composer': t.get('composer'), 'lyricist': t.get('lyricist')}.get(by)
    return [_primary(v, groups)] if v else []


def artists(lib, by='alias'):
    """アーティストの一覧。by は PC のアーティストのタブと同じ分け方（alias＝名義ごと：曲とアルバムのアーティストの両方を名義でまとめる）"""
    groups = _groups(lib)
    m = {}
    if by in ARTIST_BY and by != 'alias':
        for t in tracks(lib):
            for p in _by_names(t, by, groups):
                e = m.setdefault(p, {'name': p, 'count': 0, 'art': t['id']})
                e['count'] += 1
        return sorted(m.values(), key=lambda a: norm(a['name']))
    for t in tracks(lib):
        # 曲のアーティストとアルバムアーティストの両方から（コンピレーション・ゲストの人も出るように）。名義は代表名にまとめる
        for p in {_primary(n, groups) for n in (t.get('artist'), t.get('albumartist')) if n}:
            e = m.setdefault(p, {'name': p, 'count': 0, 'art': t['id']})
            e['count'] += 1
    return sorted(m.values(), key=lambda a: norm(a['name']))


def _person_words(name, groups, units=True):
    k = norm(name)
    for g in groups:
        if any(norm(x) == k for x in _names(g)):
            return [norm(x) for x in _names(g) + (g['units'] if units else [])]
    return [k]


def artist(lib, name, by='alias'):
    """その人の曲。名義ごと（alias）なら登録した名義・参加しているユニットも（アーティスト・アルバムアーティスト・作曲者・作詞者）。
    ほかの分け方なら、その分け方で同じ人の曲だけ（作曲者なら作曲した曲）"""
    groups = _groups(lib)
    if by in ARTIST_BY and by != 'alias':
        hit = [t for t in tracks(lib) if name in _by_names(t, by, groups)]
    else:
        words = [w for w in _person_words(name, groups) if w]
        hit = [t for t in tracks(lib) if any(_name_in(norm(t.get(f)), w) for f in ('artist', 'albumartist', 'composer', 'lyricist') for w in words)]
    al = _albums_of(hit)
    al.sort(key=lambda a: (a['year'] or '9999', norm(a['album'])))
    hit.sort(key=lambda t: (norm(t.get('album')), order(t)))
    return {'name': name, 'albums': al, 'tracks': [item(t) for t in hit[:500]], 'count': len(hit)}


def info(lib, tid):
    """基本情報（スマホの画面に出す [見出し, 値] の並び）"""
    import os
    from datetime import datetime
    import library
    t = next((x for x in _all(lib) if x['id'] == tid), None) or (None if getattr(_local, 'hide', None) else lib.get(tid))
    if not t:
        return {'title': '', 'rows': []}
    day = lambda s: datetime.fromtimestamp(s).strftime('%Y/%m/%d %H:%M') if s else ''
    mmss = lambda s: f'{int(s) // 3600}:{int(s) % 3600 // 60:02d}:{int(s) % 60:02d}' if s >= 3600 else f'{int(s) // 60}:{int(s) % 60:02d}'
    size = t.get('size') or 0
    dur = t.get('duration') or 0
    fmt = (t.get('format') or os.path.splitext(t['path'])[1].lstrip('.')).upper()
    sound = ' · '.join(x for x in [fmt, f"{round(size * 8 / dur / 1000)} kbps" if size and dur else '',
                                   f"{(t.get('sample_rate') or 0) / 1000:g} kHz" if t.get('sample_rate') else '',
                                   f"{t['bits']} bit" if t.get('bits') else ''] if x)
    no = lambda n, tot: f'{n}' + (f' / {tot}' if tot else '') if n else ''
    rows = [('タイトル', t.get('title') or os.path.splitext(t.get('file') or '')[0]), ('アーティスト', t.get('artist')),
            ('アルバム', t.get('album') + ('（フォルダの名前）' if t.get('album_auto') else '') if t.get('album') else ''),
            ('アルバムアーティスト', t.get('albumartist')), ('作曲者', t.get('composer')), ('作詞者', t.get('lyricist')),
            ('ジャンル', t.get('genre')), ('年', str(t.get('year') or '')[:10]),
            ('曲番号', no(t.get('track'), t.get('tracktotal'))), ('ディスク', no(t.get('disc'), t.get('disctotal'))),
            ('種類', library.KINDS.get(t.get('kind', 'music'), t.get('kind'))), ('長さ', mmss(dur) if dur else ''), ('音', sound),
            ('大きさ', (f'{size / 1e6:.1f} MB' if size >= 1e6 else f'{max(1, round(size / 1e3))} KB') if size else ''), ('評価', '★' * (t.get('rating') or 0)),
            ('ラベル', '・'.join(t.get('labels') or [])), ('再生回数', f"{t.get('play_count') or 0}回"),
            ('最後に再生', day(t.get('last_played'))), ('追加した日', day(t.get('added'))),
            ('続きの位置', mmss(resume_of(t)) if resume_of(t) else ''),
            ('ファイル', os.path.basename(t['path'])), ('フォルダ', os.path.dirname(t['path']))]
    return {'title': rows[0][1], 'rows': [[k, str(v)] for k, v in rows if v]}


def album(lib, key):
    g = sorted([t for t in tracks(lib) if album_key(t) == key], key=order)
    if not g:
        return {'album': '', 'artist': '', 'tracks': []}
    return {'album': g[0].get('album'), 'artist': a_artist(g[0]), 'year': str(g[0].get('year') or '')[:4],
            'art': next((t['id'] for t in g if t.get('has_cover') or t.get('folder_cover')), g[0]['id']), 'tracks': [item(t) for t in g]}


def playlists(lib):
    out = []
    for p in lib.playlists():
        if p['rule']:
            continue   # 自動のプレイリストは条件を画面で解くので、ここでは出さない
        out.append({'id': p['id'], 'name': p['name'], 'count': len(p['ids']), 'art': p['ids'][0] if p['ids'] else None})
    return out


def playlist(lib, pid):
    p = next((p for p in lib.playlists() if p['id'] == pid), None)
    if not p:
        return {'name': '', 'tracks': []}
    by = {t['id']: t for t in _all(lib)}
    return {'name': p['name'], 'tracks': [item(by[i]) for i in p['ids'] if i in by]}


def labels(lib):
    """ラベルの一覧（種類に関係なく全部。曲の数と、ジャケットに使う曲）"""
    out = {}
    for t in _all(lib):
        for n in t.get('labels') or []:
            e = out.setdefault(n, {'name': n, 'count': 0, 'art': t['id']})
            e['count'] += 1
    return sorted(out.values(), key=lambda e: norm(e['name']))


def label(lib, name):
    ts = [t for t in _all(lib) if name in (t.get('labels') or [])]
    ts.sort(key=lambda t: (norm(a_artist(t)), norm(t.get('album')), order(t)))
    return {'name': name, 'tracks': [item(t) for t in ts]}


def rated(lib):
    """★を付けた曲（いま見ている種類。★の多い順）"""
    ts = sorted([t for t in tracks(lib) if t.get('rating')], key=lambda t: (-(t.get('rating') or 0), norm(a_artist(t)), norm(t.get('album')), order(t)))
    return [item(t) for t in ts]


def top(lib):
    ts = sorted([t for t in tracks(lib) if t.get('play_count')], key=lambda t: (-(t.get('play_count') or 0), -(t.get('last_played') or 0)))
    return [dict(item(t), plays=t.get('play_count')) for t in ts[:200]]


def recent(lib):
    ts = sorted(tracks(lib), key=lambda t: -(t.get('added') or 0))
    return [item(t) for t in ts[:200]]


def search(lib, q):
    """アーティスト・アルバム・曲に分けて探す。空白で区切ると全部含む。名義を登録していれば、ほかの名義の曲も"""
    words = [w for w in norm(q).split() if w]
    if not words:
        return {'artists': [], 'albums': [], 'tracks': []}
    groups = _groups(lib)
    # 打った言葉が名義に当たれば、その人の名前（全部の名義・ユニット）も当たりにする
    whole = norm(q)
    people = [g for g in groups if any(whole in norm(x) for x in _names(g))]
    person_words = [norm(x) for g in people for x in _names(g) + g['units']]
    kind = getattr(_local, 'kind', 'music')
    hits, others = [], {}

    def hit(t):
        hay = norm(' '.join(str(t.get(k) or '') for k in ('title', 'artist', 'albumartist', 'album', 'composer', 'lyricist', 'genre', 'file')))
        return all(w in hay for w in words) or (person_words and any(_name_in(norm(t.get(f)), w) for f in ('artist', 'albumartist', 'composer', 'lyricist') for w in person_words))
    for t in _all(lib):
        if not hit(t):
            continue
        k = t.get('kind', 'music')
        if k == kind:
            hits.append(t)
        else:
            others[k] = others.get(k, 0) + 1   # ほかの種類にも見つかった数（押すとその種類で探す）
    # アーティスト：名前に言葉が入っている人（名義はまとめて）
    arts = {}
    for t in hits:
        for n in {a_artist(t), t.get('artist') or ''}:
            if n and (all(w in norm(n) for w in words) or any(_name_in(norm(n), w) for w in person_words)):
                p = _primary(n, groups)
                e = arts.setdefault(p, {'name': p, 'count': 0, 'art': t['id']})
                e['count'] += 1
    al = [a for a in _albums_of(hits) if all(w in norm(a['album'] + ' ' + a['artist']) for w in words) or
          any(_name_in(norm(a['artist']), w) for w in person_words)]
    hits.sort(key=lambda t: (0 if all(w in norm(t.get('title')) for w in words) else 1, norm(a_artist(t)), norm(t.get('album')), order(t)))
    return {'artists': sorted(arts.values(), key=lambda a: -a['count'])[:12], 'albums': al[:24],
            'tracks': [item(t) for t in hits[:100]], 'count': len(hits), 'others': others}


# ---------- 曲・ジャンル・年・フォルダ（PC の左のメニューと同じ並び） ----------

def songs(lib, offset=0, limit=300):
    """全部の曲（アルバムアーティスト・アルバム・曲順）。多いので少しずつ"""
    ts = sorted(tracks(lib), key=lambda t: (norm(a_artist(t)), norm(t.get('album')), order(t)))
    return {'tracks': [item(t) for t in ts[offset:offset + limit]], 'count': len(ts), 'offset': offset}


def _groups_by(lib, key):
    m = {}
    for t in tracks(lib):
        for v in key(t):
            e = m.setdefault(v, {'name': v, 'count': 0, 'art': t['id']})
            e['count'] += 1
            if not (t.get('has_cover') or t.get('folder_cover')):
                continue
            e.setdefault('_cov', t['id'])
    out = []
    for e in m.values():
        e['art'] = e.pop('_cov', e['art'])
        out.append(e)
    return out


def _genres_of(t):
    return [g.strip() for g in re.split(r'[;/、]', t.get('genre') or '') if g.strip()]


def genres(lib):
    return sorted(_groups_by(lib, _genres_of), key=lambda g: norm(g['name']))


def years(lib):
    return sorted(_groups_by(lib, lambda t: [str(t.get('year') or '')[:4]] if t.get('year') else []), key=lambda g: g['name'], reverse=True)


def _albums_and_tracks(name, hit):
    al = _albums_of(hit)
    al.sort(key=lambda a: (norm(a['artist']), a['year'] or '9999', norm(a['album'])))
    hit.sort(key=lambda t: (norm(a_artist(t)), norm(t.get('album')), order(t)))
    return {'name': name, 'albums': al, 'tracks': [item(t) for t in hit[:500]], 'count': len(hit)}


def genre(lib, name):
    k = norm(name)
    return _albums_and_tracks(name, [t for t in tracks(lib) if any(norm(g) == k for g in _genres_of(t))])


def year(lib, y):
    return _albums_and_tracks(y, [t for t in tracks(lib) if str(t.get('year') or '')[:4] == y])


VIDEOS_FN = None   # MV の一覧（server から入れる）


def _videos():
    try:
        return VIDEOS_FN() if VIDEOS_FN else []
    except Exception:
        return []


def _drive_label(path):
    """「C ドライブ」のように、どこにあるかを短く"""
    import os
    d = os.path.splitdrive(path)[0]
    if d.startswith('\\\\'):
        return 'ネットワーク'
    return f'{d[0].upper()} ドライブ' if d[:1].isalpha() else ''


def folder(lib, path=''):
    """フォルダをたどる。path が空なら、読み込むフォルダ（いちばん上）の一覧。曲と MV の数も"""
    import os
    ts, vs = _all(lib), _videos()
    if not path:
        out = []
        for r in [f for f in lib.get_setting('folders', []) if f]:
            pre = os.path.normcase(os.path.join(r, ''))
            out.append({'path': r, 'name': os.path.basename(r.rstrip('\\/')) or r, 'where': r, 'drive': _drive_label(r),
                        'count': sum(1 for t in ts if os.path.normcase(t['path']).startswith(pre)),
                        'videos': sum(1 for v in vs if os.path.normcase(v['path']).startswith(pre))})
        return {'path': '', 'name': 'フォルダ', 'folders': out, 'tracks': [], 'videos': []}
    pre = os.path.normcase(os.path.join(path, ''))
    subs, here, vhere = {}, [], []

    def walk(items, key):
        for x in items:
            p = x['path']
            if not os.path.normcase(p).startswith(pre):
                continue
            parts = re.split(r'[\\/]', p[len(pre):])
            if len(parts) == 1:
                (here if key == 'count' else vhere).append(x)
            else:
                e = subs.setdefault(parts[0], {'path': os.path.join(path, parts[0]), 'name': parts[0], 'count': 0, 'videos': 0})
                e[key] += 1
    walk(ts, 'count')
    walk(vs, 'videos')
    here.sort(key=lambda t: (t.get('disc') or 1, t.get('track') or 0, norm(os.path.basename(t['path']))))
    vhere.sort(key=lambda v: norm(v['name']))
    return {'path': path, 'name': os.path.basename(path.rstrip('\\/')) or path,
            'folders': sorted(subs.values(), key=lambda f: norm(f['name'])), 'tracks': [item(t) for t in here],
            'videos': [{'id': v['id'], 'name': v['name']} for v in vhere]}
