"""ライブラリを別のフォルダへ丸ごとコピーする。2 回目からは増えたもの・変わったものだけ。

ライブラリから消えたファイル（removed）：keep＝先に残す・trash＝先の「_消したもの\日付」へ移す・delete＝先からも消す。
（外付けドライブ・NAS にはごみ箱がないので、ごみ箱は使わない）
自動のときは、一度にたくさん（20 件より多く、かつ先の 3 割より多く）消すことになったら、そのフォルダは消さない
（ドライブがつながっていない・中が空に見えるなどで、まとめて消してしまわないように）。
読み込むフォルダそのものが見つからないときは、そのフォルダは飛ばす（先のものも消さない）。"""
import os
import sqlite3
import time

import jobs

DATA_DIR = '_Kanade のデータ'
OLD_DATA_DIRS = ['_ミュージックプレイヤーのデータ']   # 前の名前のときのバックアップ
TRASH_DIR = '_消したもの'
GUARD_MIN, GUARD_RATE = 20, 0.3


def mode_of(removed):
    """keep・trash・delete（前の mirror の True／False も受ける）"""
    if removed is True:
        return 'trash'
    return removed if removed in ('keep', 'trash', 'delete') else 'keep'


RESERVED = {n.casefold() for n in [DATA_DIR, TRASH_DIR, *OLD_DATA_DIRS]}


def root_names(roots):
    """読み込むフォルダごとの、バックアップ先でのフォルダ名（同じ名前は番号を付けて分ける）"""
    names, used = [], set()
    for r in roots:
        base = os.path.basename(os.path.abspath(r).rstrip('\\/')) or os.path.abspath(r)[0]
        name, n = base, 2
        while name.casefold() in used or name.casefold() in RESERVED:
            name = f'{base} ({n})'
            n += 1
        used.add(name.casefold())
        names.append(name)
    return names


def plan(roots, dest, exclude_dirs, removed='keep', guard=False):
    jobs.check_dest(dest, roots)
    mode = mode_of(removed)
    ex = {os.path.normcase(os.path.abspath(p)) for p in exclude_dirs}
    copy, remove, notes = [], [], []
    for root, name in zip(roots, root_names(roots)):
        root = os.path.abspath(root)
        base = os.path.join(dest, name)
        if not os.path.isdir(root):
            notes.append(f'{root}: 見つかりません（つないでいないドライブ？）。このフォルダは飛ばしました')
            continue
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
        if mode != 'keep' and os.path.isdir(base):
            rm, total = [], 0
            for d, _, files in os.walk(base):
                for f in files:
                    p = os.path.join(d, f)
                    total += 1
                    if os.path.normcase(p) not in keep and not f.endswith('.part'):
                        rm.append(p)
            if guard and len(rm) > GUARD_MIN and len(rm) > total * GUARD_RATE:
                notes.append(f'{name}: 消すものが {len(rm)} 件と多いので、自動のときは消しませんでした（「バックアップする」を押せば消します）')
            else:
                remove += rm
    need = sum(c['size'] for c in copy)
    return {'copy': copy, 'remove': remove, 'bytes': need, 'free': jobs.free_space(dest), 'mode': mode, 'notes': notes,
            'new': sum(1 for c in copy if c['reason'] == 'new'),
            'changed': sum(1 for c in copy if c['reason'] == 'changed')}


def _prune(top, path):
    """消したあとで空になったフォルダを、top の手前まで消す"""
    d, t = os.path.dirname(path), os.path.normcase(os.path.abspath(top)).rstrip('\\/') + os.sep
    while (os.path.normcase(d).rstrip('\\/') + os.sep) != t and os.path.normcase(d).startswith(t):
        try:
            os.rmdir(d)
        except OSError:
            break
        d = os.path.dirname(d)


def run(job, p, lib, dest, auto=False):
    job['errors'] += p.get('notes') or []
    e0 = len(job['errors'])
    for c in p['copy']:
        job['current'] = c['src']
        try:
            jobs.copy_file(c['src'], c['dst'], job)
        except jobs.Cancelled:
            raise
        except OSError as e:
            job['errors'].append(f'{os.path.basename(c["src"])}: {e}')
        job['done'] += 1
    copy_err = len(job['errors']) - e0
    removed = 0
    day = time.strftime('%Y-%m-%d')
    for path in p['remove']:
        if job['cancel']:
            raise jobs.Cancelled()
        try:
            if p.get('mode') == 'delete':
                os.remove(path)
            else:   # 「_消したもの\日付」へ（あとで戻せるように、先での場所のまま）
                to = os.path.join(dest, TRASH_DIR, day, os.path.relpath(path, dest))
                os.makedirs(os.path.dirname(to), exist_ok=True)
                if os.path.exists(to):
                    b, e = os.path.splitext(to)
                    to = f'{b} ({int(time.time())}){e}'
                os.replace(path, to)
            _prune(dest, path)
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
    lib.set_setting('last_backup', {'at': now, 'dest': dest, 'copied': job['done'] - copy_err,
                                    'removed': removed, 'removed_mode': p.get('mode', 'trash'), 'errors': len(job['errors']),
                                    'notes': p.get('notes') or [], 'auto': auto})
    return {'copied': job['done'], 'removed': removed}
