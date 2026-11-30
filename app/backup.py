"""ライブラリを別のフォルダへ丸ごとコピーする。2 回目からは増えたもの・変わったものだけ。"""
import os
import sqlite3
import time

import jobs
import trash

DATA_DIR = '_Kanade のデータ'
OLD_DATA_DIRS = ['_ミュージックプレイヤーのデータ']   # 前の名前のときのバックアップ


def root_names(roots):
    """読み込むフォルダごとの、バックアップ先でのフォルダ名（同じ名前は番号を付けて分ける）"""
    names, used = [], set()
    for r in roots:
        base = os.path.basename(os.path.abspath(r).rstrip('\\/')) or os.path.abspath(r)[0]
        name, n = base, 2
        while name.casefold() in used:
            name = f'{base} ({n})'
            n += 1
        used.add(name.casefold())
        names.append(name)
    return names


def plan(roots, dest, exclude_dirs, mirror):
    jobs.check_dest(dest, roots)
    ex = {os.path.normcase(os.path.abspath(p)) for p in exclude_dirs}
    copy, remove = [], []
    for root, name in zip(roots, root_names(roots)):
        root = os.path.abspath(root)
        base = os.path.join(dest, name)
        keep = set()
        for d, dirs, files in os.walk(root):
            dirs[:] = [x for x in dirs if os.path.normcase(os.path.join(d, x)) not in ex]
            for f in files:
                if f.endswith('.part'):
                    continue
                src = os.path.join(d, f)
                dst = os.path.join(base, os.path.relpath(src, root))
                keep.add(os.path.normcase(dst))
                try:
                    st = os.stat(src)
                except OSError:
                    continue
                reason = 'new'
                if os.path.exists(dst):
                    ds = os.stat(dst)
                    # 大きさと更新日時が同じなら同じものとみなす（FAT などは 2 秒単位なので少し余裕を見る）
                    if ds.st_size == st.st_size and abs(ds.st_mtime - st.st_mtime) < 2.5:
                        continue
                    reason = 'changed'
                copy.append({'src': src, 'dst': dst, 'size': st.st_size, 'reason': reason})
        if mirror and os.path.isdir(base):
            for d, _, files in os.walk(base):
                for f in files:
                    p = os.path.join(d, f)
                    if os.path.normcase(p) not in keep:
                        remove.append(p)
    need = sum(c['size'] for c in copy)
    return {'copy': copy, 'remove': remove, 'bytes': need, 'free': jobs.free_space(dest),
            'new': sum(1 for c in copy if c['reason'] == 'new'),
            'changed': sum(1 for c in copy if c['reason'] == 'changed')}


def run(job, p, lib, dest):
    for c in p['copy']:
        job['current'] = c['src']
        try:
            jobs.copy_file(c['src'], c['dst'], job)
        except jobs.Cancelled:
            raise
        except OSError as e:
            job['errors'].append(f'{os.path.basename(c["src"])}: {e}')
        job['done'] += 1
    removed = 0
    for path in p['remove']:
        if job['cancel']:
            raise jobs.Cancelled()
        try:
            trash.to_recycle_bin(path)
            removed += 1
        except OSError as e:
            job['errors'].append(f'{os.path.basename(path)}: {e}')
    # プレイリスト・再生回数などのデータも一緒に
    job['current'] = 'プレイリスト・再生回数のデータ'
    for old in OLD_DATA_DIRS:   # 前の名前のフォルダがあれば、名前だけ変えて使い続ける
        if os.path.isdir(os.path.join(dest, old)) and not os.path.exists(os.path.join(dest, DATA_DIR)):
            try:
                os.rename(os.path.join(dest, old), os.path.join(dest, DATA_DIR))
            except OSError:
                pass
    os.makedirs(os.path.join(dest, DATA_DIR), exist_ok=True)
    out = sqlite3.connect(os.path.join(dest, DATA_DIR, 'library.db'))
    try:
        with lib.lock:
            lib.conn.backup(out)
    finally:
        out.close()
    now = time.time()
    lib.set_setting('last_backup', {'at': now, 'dest': dest, 'copied': job['done'] - len(job['errors']),
                                    'removed': removed, 'errors': len(job['errors'])})
    return {'copied': job['done'], 'removed': removed}
