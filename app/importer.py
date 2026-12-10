"""ドロップされた曲・フォルダを「管理フォルダ」へ取り込む（コピー。元のファイルには触らない）。
名前の付け方は「ファイル名の整理」と同じ（organize のパターン）。
ミュージックビデオ（動画）は曲と結び付けず、動画の取り込み先へコピーする（曲の管理フォルダとは別。タグの曲名があれば MV の並べ方で、なければ元の名前のまま）。"""
import os

import organize
import tags
import videos
from library import INT_COLS, _to_int, find_folder_cover

MAX_FILES = 20000


def collect(paths):
    """ドロップされたもの（ファイル・フォルダ）から曲と動画のファイルを集める。隠しフォルダは見ない。→ (曲, 動画)"""
    out, vids, seen = [], [], set()

    def add(p):
        k = os.path.normcase(os.path.abspath(p))
        if k in seen or len(out) + len(vids) >= MAX_FILES:
            return
        ext = os.path.splitext(p)[1].lower()
        if ext not in tags.EXTS and ext not in videos.VIDEO_EXTS:
            return
        seen.add(k)
        if videos.is_video_file(p):
            vids.append(os.path.abspath(p))
        elif ext in tags.EXTS:
            out.append(os.path.abspath(p))

    for p in paths:
        p = os.path.normpath(str(p).strip().strip('"'))
        if os.path.isdir(p):
            for d, dirs, names in os.walk(p):
                dirs[:] = sorted(x for x in dirs if not x.startswith('.'))
                for n in sorted(names):
                    add(os.path.join(d, n))
        elif os.path.isfile(p):
            add(p)
    return out, vids


def _under(path, root):
    p = os.path.normcase(os.path.abspath(path))
    r = os.path.normcase(os.path.abspath(root)).rstrip('\\/') + os.sep
    return p.startswith(r)


def plan(paths, dest, pattern, opts, known_paths, roots=(), video_dest=None, video_name=None):
    """取り込みの計画。
    items：[{from, to, size}]、images：フォルダのジャケット画像、
    skipped：[{from, reason}]（もうライブラリにある・同じファイルがもうある）、errors：[{from, error}]"""
    files, vids = collect(paths)
    known = {os.path.normcase(p) for p in known_paths}
    tracks, skipped, errors = [], [], []
    no_dest = 0
    for i, f in enumerate(files):
        if os.path.normcase(f) in known or (dest and _under(f, dest)):
            skipped.append({'from': f, 'reason': 'もうライブラリにあります'})
            continue
        if not dest:
            no_dest += 1
            skipped.append({'from': f, 'reason': '曲の取り込み先が決まっていません'})
            continue
        try:
            info = tags.read(f)
        except Exception as e:
            errors.append({'from': f, 'error': f'読めませんでした（{str(e)[:120]}）'})
            continue
        info = {k: (_to_int(v) if k in INT_COLS else v) for k, v in info.items()}   # 「1/12」などを数に（ライブラリと同じ）
        tracks.append({**info, 'id': i, 'path': f})
    cover_cache = {}

    def folder_cover(d):
        if d not in cover_cache:
            try:
                cover_cache[d] = find_folder_cover(d, os.listdir(d))
            except OSError:
                cover_cache[d] = None
        return cover_cache[d]

    items, errs, images, n_same = organize.plan_copy(tracks, dest, pattern, opts, folder_cover) if dest else ([], [], [], 0)
    by_id = {t['id']: t for t in tracks}
    errors += [{'from': e['from'], 'error': e['error']} for e in errs]
    if n_same:
        planned = {it['id'] for it in items} | {e['id'] for e in errs}
        skipped += [{'from': t['path'], 'reason': '同じファイルがもう取り込み先にあります'}
                    for t in tracks if t['id'] not in planned]
    for it in items:
        t = by_id[it['id']]
        it['title'] = t.get('title') or ''
        it['artist'] = t.get('albumartist') or t.get('artist') or ''
        it['album'] = t.get('album') or ''
    # ミュージックビデオ：動画の取り込み先\元の名前（読み込むフォルダの中にあるものは、もう見えているので取り込まない）
    taken = {os.path.normcase(it['to']) for it in items}
    vdir = video_dest
    no_vdest = 0
    for f in vids:
        if any(_under(f, r) for r in [*roots, dest, vdir] if r):
            skipped.append({'from': f, 'reason': 'もうライブラリにあります（ミュージックビデオ）'})
            continue
        if not vdir:
            no_vdest += 1
            skipped.append({'from': f, 'reason': 'ミュージックビデオの取り込み先が決まっていません'})
            continue
        try:
            size = os.path.getsize(f)
            # 並べ方（タグの曲名があるときだけ。なければ元の名前のまま）
            named = video_name(f) if video_name else None
            base, ext = os.path.splitext(named or os.path.join(vdir, os.path.basename(f)))
            to, n = base + ext, 2
            if os.path.exists(to) and os.path.getsize(to) == size:
                skipped.append({'from': f, 'reason': '同じファイルがもう取り込み先にあります'})
                continue
            while os.path.exists(to) or os.path.normcase(to) in taken:
                to, n = f'{base} ({n}){ext}', n + 1
            taken.add(os.path.normcase(to))
            items.append({'id': None, 'from': f, 'to': to, 'size': size, 'video': True,
                          'title': os.path.splitext(os.path.basename(f))[0], 'artist': '', 'album': 'ミュージックビデオ', 'base': vdir})
        except OSError as e:
            errors.append({'from': f, 'error': str(e)})
    return {'items': items, 'images': images, 'skipped': skipped, 'errors': errors, 'found': len(files) + len(vids),
            'no_dest': no_dest, 'no_video_dest': no_vdest}


def plan_keep(paths, dest, known_paths):
    """ポッドキャスト・ASMR・ドラマCD など：落としたフォルダの形のまま dest へコピーする計画（タグから名前を付け直さない。
    こうした作品はタグが足りないことが多く、フォルダ名・ファイル名のほうが分かりやすいため）。
    動画は取り込まない（音声だけ）。フォルダのジャケット画像も一緒に。形は plan と同じ"""
    known = {os.path.normcase(p) for p in known_paths}
    items, images, skipped, errors = [], [], [], []
    taken, found, dirs_done = set(), 0, set()
    for p in paths:
        p = os.path.normpath(str(p).strip().strip('"'))
        if os.path.isdir(p):
            base = os.path.dirname(p.rstrip('\\/'))
            files = []
            for d, dirs, names in os.walk(p):
                dirs[:] = sorted(x for x in dirs if not x.startswith('.'))
                files += [os.path.join(d, n) for n in sorted(names)]
        elif os.path.isfile(p):
            base, files = os.path.dirname(p), [p]
        else:
            continue
        for f in files:
            if os.path.splitext(f)[1].lower() not in tags.EXTS or len(items) >= MAX_FILES:
                continue
            if videos.is_video_file(f):
                skipped.append({'from': f, 'reason': '動画はここには取り込みません（ミュージックとして取り込むと MV の取り込み先へ）'})
                continue
            found += 1
            if os.path.normcase(f) in known or _under(f, dest):
                skipped.append({'from': f, 'reason': 'もうライブラリにあります'})
                continue
            try:
                size = os.path.getsize(f)
                to = os.path.join(dest, os.path.relpath(f, base))
                if os.path.exists(to) and os.path.getsize(to) == size:
                    skipped.append({'from': f, 'reason': '同じファイルがもう取り込み先にあります'})
                    continue
                stem, ext = os.path.splitext(to)
                n = 2
                while os.path.exists(to) or os.path.normcase(to) in taken:
                    to, n = f'{stem} ({n}){ext}', n + 1
                taken.add(os.path.normcase(to))
                items.append({'id': None, 'from': f, 'to': to, 'size': size, 'title': os.path.splitext(os.path.basename(f))[0],
                              'artist': '', 'album': os.path.basename(os.path.dirname(f))})
                d = os.path.dirname(f)
                if d not in dirs_done:
                    dirs_done.add(d)
                    try:
                        fc = find_folder_cover(d, os.listdir(d))
                    except OSError:
                        fc = None
                    if fc:
                        tc = os.path.join(os.path.dirname(to), os.path.basename(fc))
                        if not os.path.exists(tc):
                            images.append({'from': fc, 'to': tc})
            except OSError as e:
                errors.append({'from': f, 'error': str(e)})
    return {'items': items, 'images': images, 'skipped': skipped, 'errors': errors, 'found': found,
            'no_dest': 0, 'no_video_dest': 0}
