"""ミュージックビデオ：読み込むフォルダの中の動画を探し、曲と結び付ける（同じフォルダで名前が合うもの）。
動画はデータベースに入れず、そのつど探す（数が少ない前提。結果は少しのあいだ覚えておく）。"""
import fnmatch
import hashlib
import os
import re
import threading
import time
import unicodedata

VIDEO_EXTS = {'.mp4', '.m4v', '.webm', '.mov', '.mkv'}
VIDEO_TYPES = {'mp4': 'video/mp4', 'm4v': 'video/mp4', 'webm': 'video/webm', 'mov': 'video/quicktime', 'mkv': 'video/x-matroska'}
_cache = {'at': 0, 'key': None, 'list': []}
_lock = threading.Lock()


_kind_cache = {}


def is_video_file(path):
    """動画か（.mp4 などは音だけのこともあるので、MP4 は中に映像（vide）があるかを見る）"""
    ext = os.path.splitext(path)[1].lower()
    if ext not in VIDEO_EXTS:
        return False
    if ext not in ('.mp4', '.m4v', '.mov'):
        return True
    try:
        st = os.stat(path)
    except OSError:
        return False
    key = (os.path.normcase(path), st.st_mtime, st.st_size)
    if key in _kind_cache:
        return _kind_cache[key]
    r = _mp4_has_video(path, st.st_size)
    _kind_cache[key] = r
    return r


def _mp4_has_video(path, size):
    """MP4 の moov の中に、映像のトラック（hdlr が vide）があるか"""
    import struct
    try:
        with open(path, 'rb') as f:
            pos = 0
            while pos + 8 <= size:
                f.seek(pos)
                h = f.read(16)
                n, typ = struct.unpack('>I4s', h[:8])
                hdr = 8
                if n == 1:
                    n, hdr = struct.unpack('>Q', h[8:16])[0], 16
                elif n == 0:
                    n = size - pos
                if n < hdr:
                    return False
                if typ == b'moov':
                    f.seek(pos + hdr)
                    data = f.read(min(n - hdr, 64 * 1024 * 1024))
                    i = 0
                    while True:
                        i = data.find(b'hdlr', i)
                        if i < 0:
                            return False
                        if data[i + 12:i + 16] == b'vide':
                            return True
                        i += 4
                pos += n
    except (OSError, struct.error):
        return False
    return False


TAGGABLE = {'.mp4', '.m4v', '.mov'}   # タグを書ける動画（MP4 の作り）。WebM・MKV は読み書きしない
_tag_cache = {}


def read_tags(path):
    """動画のタグ（曲名・アーティスト・アルバム・年・ジャンル・ジャケットがあるか）。書けない形式は {}"""
    if os.path.splitext(path)[1].lower() not in TAGGABLE:
        return {}
    try:
        st = os.stat(path)
    except OSError:
        return {}
    key = (os.path.normcase(path), st.st_mtime, st.st_size)
    if key in _tag_cache:
        return _tag_cache[key]
    out = {}
    try:
        from mutagen.mp4 import MP4
        t = MP4(path).tags or {}
        for k, a in (('title', '\xa9nam'), ('artist', '\xa9ART'), ('album', '\xa9alb'), ('albumartist', 'aART'),
                     ('year', '\xa9day'), ('genre', '\xa9gen')):
            v = str(t[a][0]).replace('\x00', '').strip() if t.get(a) else ''   # 中身が NUL だけのタグがある
            if v:
                out[k] = v
        out['has_cover'] = bool(t.get('covr'))
    except Exception:
        out = {}
    _tag_cache[key] = out
    return out


def forget():
    """タグを書き換えたあと：次は探し直す"""
    with _lock:
        _cache['at'] = 0


def vid(path):
    return hashlib.sha1(os.path.normcase(os.path.abspath(path)).encode('utf-8')).hexdigest()[:16]


def _norm(s):
    s = unicodedata.normalize('NFKC', str(s or '')).lower()
    s = re.sub(r'\b(official|music video|mv|pv|video|full|hd|4k|1080p|720p)\b', '', s)
    s = re.sub(r'[\s\-_・~〜!！?？.,、。\'"()\[\]（）「」『』【】／/|｜:：]+', '', s)
    return s


def _stem_no(s):
    """「01 曲名」「1-01 曲名」の頭の番号を外す"""
    return re.sub(r'^\s*(\d+-)?\d+[\s.\-_]+', '', s)


def find(lib, max_age=30):
    """[{id, path, name, folder, size, mtime, track_id}]"""
    roots = lib.folders()
    ex = lib.excludes()
    key = (tuple(roots), tuple(ex['exclude_dirs']), tuple(ex['exclude_patterns']), lib.status.get('finished_at'))
    with _lock:
        if _cache['key'] == key and time.time() - _cache['at'] < max_age:
            return _cache['list']
    ex_dirs = {os.path.normcase(os.path.abspath(p)) for p in ex['exclude_dirs']}
    pats = [p.strip().lower() for p in ex['exclude_patterns'] if p.strip()]
    skip = lambda n: any(fnmatch.fnmatchcase(n.lower(), p) for p in pats)
    found, seen = [], set()
    for root in roots:
        for d, dirs, names in os.walk(root):
            dirs[:] = [x for x in dirs if not x.startswith('.') and not skip(x)
                       and os.path.normcase(os.path.join(d, x)) not in ex_dirs]
            for n in names:
                if os.path.splitext(n)[1].lower() in VIDEO_EXTS and not skip(n):
                    p = os.path.join(d, n)
                    if not is_video_file(p):
                        continue   # 音だけの MP4 は曲のほう
                    k = os.path.normcase(p)
                    if k in seen:
                        continue
                    seen.add(k)
                    try:
                        st = os.stat(p)
                    except OSError:
                        continue
                    found.append({'id': vid(p), 'path': p, 'name': os.path.splitext(n)[0], 'folder': d,
                                  'format': os.path.splitext(n)[1][1:].lower(), 'size': st.st_size, 'mtime': st.st_mtime,
                                  'tags': read_tags(p), 'taggable': os.path.splitext(n)[1].lower() in TAGGABLE})
    link(found, lib.all())
    with _lock:
        _cache.update(at=time.time(), key=key, list=found)
    return found


def link(videos, tracks):
    """動画と曲を結び付ける：①同じフォルダで同じ名前 ②名前に曲名が入っている（同じフォルダか、アーティスト名も入っている）"""
    by_dir = {}
    for t in tracks:
        by_dir.setdefault(os.path.normcase(os.path.dirname(t['path'])), []).append(t)
    for v in videos:
        v['track_id'] = None
        same = by_dir.get(os.path.normcase(v['folder']), [])
        # ⓪ タグがあれば先に：曲名が同じで、アーティストも同じか同じフォルダ
        tg = v.get('tags') or {}
        if tg.get('title'):
            ttl, art = _norm(tg['title']), _norm(tg.get('artist') or tg.get('albumartist'))
            for t in same + [t for t in tracks if t not in same]:
                if _norm(t.get('title')) == ttl and (t in same or (art and art in (_norm(t.get('artist')), _norm(t.get('albumartist'))))):
                    v['track_id'] = t['id']
                    break
            if v['track_id']:
                continue
        fn = _norm(_stem_no(v['name']))   # ① はファイル名どうし
        vn = _norm(_stem_no(_label(v)))   # ② はタグ（あれば）
        for t in same:
            if _norm(_stem_no(os.path.splitext(os.path.basename(t['path']))[0])) == fn:
                v['track_id'] = t['id']
                break
        if v['track_id'] is None and vn:
            best = None
            for t in same + [t for t in tracks if t not in same]:
                tn = _norm(t.get('title'))
                if len(tn) < 2 or tn not in vn:
                    continue
                artist = _norm(t.get('artist') or t.get('albumartist'))
                in_dir = t in same
                if not in_dir and (not artist or artist not in vn):
                    continue
                score = len(tn) + (5 if in_dir else 0)
                if not best or score > best[0]:
                    best = (score, t['id'])
            if best:
                v['track_id'] = best[1]
    suggest(videos, tracks)


def _label(v):
    """結び付けに使う名前：タグ（アーティスト 曲名）があればそれ、なければファイル名"""
    tg = v.get('tags') or {}
    if tg.get('title'):
        return f"{tg.get('artist') or ''} {tg['title']}"
    return v['name']


def _similar(a, b):
    import difflib
    m = difflib.SequenceMatcher(None, a, b)
    if m.real_quick_ratio() < 0.5 or m.quick_ratio() < 0.5:
        return 0
    return m.ratio()


def suggest(videos, tracks, n=3):
    """結び付かなかった動画に「この曲かも」の候補（似ている曲名。アーティスト名も入っていれば上に）。
    自動では結び付けない（ユーザーが選ぶ）"""
    prepared = None
    for v in videos:
        v['candidates'] = []
        if v.get('track_id'):
            continue
        vn = _norm(_stem_no(_label(v)))
        if len(vn) < 2:
            continue
        if prepared is None:
            prepared = [(t['id'], _norm(t.get('title')), _norm(t.get('artist') or t.get('albumartist'))) for t in tracks]
        scored = []
        for tid, tn, an in prepared:
            if len(tn) < 2:
                continue
            rest = vn.replace(an, '') if an and an in vn else vn   # アーティスト名を除いて比べる
            s = 1.0 if tn in rest else _similar(tn, rest)
            if s < 0.6:
                continue
            if an and an in vn:
                s += 0.3
            scored.append((s, tid))
        scored.sort(reverse=True)
        seen = set()
        for s, tid in scored:
            if tid not in seen:
                seen.add(tid)
                v['candidates'].append({'track_id': tid, 'score': round(min(s, 1.3) / 1.3, 2)})
            if len(v['candidates']) >= n:
                break


def apply_links(videos, links):
    """手で決めた結び付け（links：動画の id → 曲の id。0 は「結び付けない」）を上から当てる"""
    out = []
    for v in videos:
        v = dict(v)
        if v['id'] in links:
            v['track_id'] = links[v['id']] or None
            v['manual'] = True
            if v['track_id']:
                v['candidates'] = []
        out.append(v)
    return out
