"""曲の一覧（SQLite）とフォルダの読み込み。"""
import fnmatch
import json
import os
import re
import sqlite3
import threading
import time

import tags
import trash
import videos

COLS = ['title', 'artist', 'album', 'albumartist', 'track', 'tracktotal', 'disc',
        'disctotal', 'year', 'genre', 'duration', 'has_cover', 'rg_track', 'rg_album',
        'composer', 'lyricist', 'titlesort', 'artistsort', 'albumsort', 'albumartistsort',
        'sample_rate', 'bits', 'lossless']
# あとから足した列（古いデータベースに足す）
USER_COLS = {'rating': 'INTEGER', 'vol_adj': 'REAL', 'start_time': 'REAL', 'end_time': 'REAL',
             'no_play': 'INTEGER', 'no_shuffle': 'INTEGER', 'labels': 'TEXT',  # labels：JSON の並び
             'lyrics_offset': 'REAL', 'kind_set': 'TEXT',   # kind_set：手で選んだ種類（KINDS のどれか）
             'resume_pos': 'REAL'}   # resume_pos：続きから再生する位置（秒）
ADDED_COLS = {'rg_track': 'REAL', 'rg_album': 'REAL', 'composer': 'TEXT', 'titlesort': 'TEXT',
              'artistsort': 'TEXT', 'albumsort': 'TEXT', 'albumartistsort': 'TEXT',
              'sample_rate': 'INTEGER', 'bits': 'INTEGER', 'lossless': 'INTEGER', 'lyricist': 'TEXT'}
INT_COLS = {'track', 'tracktotal', 'disc', 'disctotal'}
# 曲の種類。ミュージックのほかは「ライブラリ」を分けて見せる（アルバム・アーティストなどがその種類の中だけになる）
KINDS = {'music': 'ミュージック', 'podcast': 'ポッドキャスト', 'asmr': 'ASMR', 'drama': 'ドラマCD', 'audiobook': 'オーディオブック'}
# ジャンルのタグから決める（フォルダにも曲にも種類を付けていないとき）
GENRE_KINDS = [
    (re.compile(r'podcast|ポッドキャスト', re.I), 'podcast'),
    (re.compile(r'\basmr\b|ＡＳＭＲ|バイノーラル|binaural', re.I), 'asmr'),
    (re.compile(r'drama\s*cd|ドラマ\s*cd|ドラマＣＤ|audio\s*drama|ボイスドラマ|音声ドラマ', re.I), 'drama'),
    (re.compile(r'audio\s*book|audiobook|オーディオブック|朗読|spoken\s*word', re.I), 'audiobook'),
]


# 作品のフォルダに見えない名前（この下のファイルは、ひとつ上のフォルダの作品にする）
WORK_SUBDIRS = re.compile(r'^(mp3|wav|flac|m4a|aac|ogg|opus|音声|本編|おまけ|特典|omake|bonus|extra|ハイレゾ|\d+\s*k(hz)?|cd\s*\d*|disc\s*\d*|disk\s*\d*)$', re.I)


def work_name(path, root=None):
    """作品の名前：種類を付けたフォルダのすぐ下のフォルダ。なければ、mp3・おまけ などを飛ばした親のフォルダ"""
    d = os.path.dirname(path)
    if root:
        r = root.rstrip('\\/')
        if os.path.normcase(d).startswith(os.path.normcase(r) + os.sep):
            return d[len(r) + 1:].split(os.sep)[0]
    parts = d.replace('/', os.sep).split(os.sep)
    while len(parts) > 1 and WORK_SUBDIRS.match(parts[-1].strip()):
        parts.pop()
    return parts[-1] or d


def genre_kind(genre):
    g = str(genre or '')
    for rx, k in GENRE_KINDS:
        if rx.search(g):
            return k
    return None


def _to_int(v):
    v = str(v or '').strip()
    return int(v) if v.isdigit() else None


def _swap_paths(v, old, new):
    """設定の中の場所（文字）で、old そのもの・old の下を new に（入れ子の list・dict もたどる）"""
    if isinstance(v, str):
        n, o = os.path.normcase(v), os.path.normcase(old)
        if n == o:
            return new
        if n.startswith(o + os.sep):
            return new + v[len(old):]
        return v
    if isinstance(v, list):
        return [_swap_paths(x, old, new) for x in v]
    if isinstance(v, dict):
        return {k: _swap_paths(x, old, new) for k, x in v.items()}
    return v


class Library:
    def __init__(self, db_path):
        os.makedirs(os.path.dirname(db_path), exist_ok=True)
        self.conn = sqlite3.connect(db_path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.lock = threading.RLock()
        self.status = {'scanning': False, 'done': 0, 'total': 0, 'errors': 0, 'finished_at': None,
                       'problems': 0, 'cleaned': 0}
        self.problems = []  # 読み込みで見つけた片付けの候補
        self._fkinds = None  # フォルダの種類（覚えておく）
        self._fkind_names = {}
        with self.lock:
            self.conn.executescript('''
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS tracks (
                    id INTEGER PRIMARY KEY,
                    path TEXT UNIQUE NOT NULL,
                    mtime REAL, size INTEGER,
                    title TEXT, artist TEXT, album TEXT, albumartist TEXT,
                    track INTEGER, tracktotal INTEGER, disc INTEGER, disctotal INTEGER,
                    year TEXT, genre TEXT, duration REAL, has_cover INTEGER,
                    added REAL, play_count INTEGER DEFAULT 0, last_played REAL
                );
                CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
                CREATE TABLE IF NOT EXISTS playlists (
                    id INTEGER PRIMARY KEY, name TEXT NOT NULL, created REAL, updated REAL);
                CREATE TABLE IF NOT EXISTS playlist_items (
                    playlist_id INTEGER NOT NULL, pos INTEGER NOT NULL, track_id INTEGER NOT NULL,
                    PRIMARY KEY (playlist_id, pos));
                CREATE TABLE IF NOT EXISTS folder_covers (dir TEXT PRIMARY KEY, path TEXT NOT NULL, mtime REAL);
                CREATE TABLE IF NOT EXISTS listening_events (
                    id INTEGER PRIMARY KEY, track_id INTEGER NOT NULL, played_at REAL NOT NULL, seconds REAL NOT NULL DEFAULT 0,
                    completed INTEGER);
                CREATE INDEX IF NOT EXISTS listening_events_time ON listening_events(played_at);
            ''')
            have = {r['name'] for r in self.conn.execute('PRAGMA table_info(tracks)')}
            event_cols = {r['name'] for r in self.conn.execute('PRAGMA table_info(listening_events)')}
            if 'completed' not in event_cols:
                # 既存履歴は完了したか判定できないので NULL のまま除外する
                self.conn.execute('ALTER TABLE listening_events ADD COLUMN completed INTEGER')
            missing = [c for c in ADDED_COLS if c not in have]
            for c in missing:
                self.conn.execute(f'ALTER TABLE tracks ADD COLUMN {c} {ADDED_COLS[c]}')
            if missing:
                # 新しい列を埋めるため、次の読み込みで全部読み直させる（プレイリスト・再生回数はそのまま）
                self.conn.execute('UPDATE tracks SET mtime=NULL')
            # このアプリだけの情報（評価・曲ごとの再生設定）。ファイルのタグには書かない
            for c, typ in USER_COLS.items():
                if c not in have:
                    self.conn.execute(f'ALTER TABLE tracks ADD COLUMN {c} {typ}')
            # 読み込むフォルダごと見つからない曲（外付けをつないでいない・別の PC に移した）。消さずに一覧から外す
            if 'missing' not in have:
                self.conn.execute('ALTER TABLE tracks ADD COLUMN missing INTEGER DEFAULT 0')
            # 自動のプレイリストの条件（JSON）
            pl_cols = {r['name'] for r in self.conn.execute('PRAGMA table_info(playlists)')}
            if 'rule' not in pl_cols:
                self.conn.execute('ALTER TABLE playlists ADD COLUMN rule TEXT')
            if 'note' not in pl_cols:   # プレイリストの説明
                self.conn.execute('ALTER TABLE playlists ADD COLUMN note TEXT')
            self.conn.commit()
            # フォルダに置いたジャケット画像（cover.jpg など）。フォルダ → (画像の場所, 更新日時)
            self.fcovers = {r['dir']: (r['path'], r['mtime'])
                            for r in self.conn.execute('SELECT * FROM folder_covers')}

    # ---------- フォルダのジャケット ----------

    def folder_cover(self, d):
        fc = self.fcovers.get(d)
        return fc[0] if fc and os.path.isfile(fc[0]) else None

    def refresh_folder_cover(self, d):
        try:
            names = os.listdir(d)
        except OSError:
            names = []
        self._store_folder_covers({d: find_folder_cover(d, names)}, partial=True)

    def _store_folder_covers(self, found, partial=False):
        """found: フォルダ → 画像の場所（None は「なし」）。partial でなければ全部入れ替える"""
        with self.lock:
            if not partial:
                self.conn.execute('DELETE FROM folder_covers')
                self.fcovers = {}
            for d, p in found.items():
                if p:
                    mt = os.path.getmtime(p)
                    self.conn.execute('INSERT OR REPLACE INTO folder_covers VALUES (?, ?, ?)', (d, p, mt))
                    self.fcovers[d] = (p, mt)
                else:
                    self.conn.execute('DELETE FROM folder_covers WHERE dir=?', (d,))
                    self.fcovers.pop(d, None)
            self.conn.commit()

    @staticmethod
    def _trash_cover(path):
        try:
            trash.to_recycle_bin(path)
        except trash.NoBin:
            raise OSError('ごみ箱がないドライブなので、前の画像を消しませんでした（エクスプローラーで消してから付け直してください）')

    def set_folder_cover(self, d, img):
        """img: (bytes, mime) で置く／None で外す（古い画像はごみ箱へ）"""
        old = self.folder_cover(d)
        if img is None:
            if old:
                self._trash_cover(old)
        else:
            data, mime = img
            ext = '.png' if mime == 'image/png' else '.jpg'
            target = old if old and os.path.splitext(old)[1].lower() in ((ext, '.jpeg') if ext == '.jpg' else (ext,)) \
                else os.path.join(d, 'cover' + ext)
            if old and os.path.normcase(old) != os.path.normcase(target):
                self._trash_cover(old)
            tmp = target + '.tmp'
            with open(tmp, 'wb') as f:
                f.write(data)
            os.replace(tmp, target)
        self.refresh_folder_cover(d)

    # ---------- 設定 ----------

    def get_setting(self, key, default=None):
        with self.lock:
            row = self.conn.execute('SELECT value FROM settings WHERE key=?', (key,)).fetchone()
        return json.loads(row['value']) if row else default

    def set_setting(self, key, value):
        with self.lock:
            self.conn.execute('INSERT OR REPLACE INTO settings VALUES (?, ?)',
                              (key, json.dumps(value, ensure_ascii=False)))
            self.conn.commit()

    def folders(self):
        return self.get_setting('folders', [])

    def excludes(self):
        return {'exclude_dirs': self.get_setting('exclude_dirs', []),
                'exclude_patterns': self.get_setting('exclude_patterns', [])}

    # ---------- 取り出し ----------

    # ---------- プレイリスト ----------

    def playlists(self):
        with self.lock:
            pls = self.conn.execute('SELECT id, name, rule, note, created, updated FROM playlists ORDER BY name COLLATE NOCASE, id').fetchall()
            items = self.conn.execute('SELECT playlist_id, track_id FROM playlist_items ORDER BY playlist_id, pos').fetchall()
        ids = {}
        for it in items:
            ids.setdefault(it['playlist_id'], []).append(it['track_id'])
        out = []
        for p in pls:
            rule = None
            if p['rule']:
                try:
                    rule = json.loads(p['rule'])
                except ValueError:
                    rule = None
            out.append({'id': p['id'], 'name': p['name'], 'ids': ids.get(p['id'], []), 'rule': rule,
                        'note': p['note'] or '', 'created': p['created'], 'updated': p['updated']})
        return out

    def set_playlist_note(self, pid, note):
        with self.lock:
            self.conn.execute('UPDATE playlists SET note=?, updated=? WHERE id=?', (note, time.time(), pid))
            self.conn.commit()

    def create_playlist(self, name, ids=(), rule=None):
        """rule があれば自動のプレイリスト（中身は画面が条件から作る）"""
        with self.lock:
            now = time.time()
            cur = self.conn.execute('INSERT INTO playlists (name, created, updated, rule) VALUES (?, ?, ?, ?)',
                                    (name, now, now, json.dumps(rule, ensure_ascii=False) if rule else None))
            pid = cur.lastrowid
            if not rule:
                self._set_items(pid, ids)
            self.conn.commit()
        return pid

    def set_playlist_rule(self, pid, rule):
        with self.lock:
            self.conn.execute('UPDATE playlists SET rule=?, updated=? WHERE id=?',
                              (json.dumps(rule, ensure_ascii=False), time.time(), pid))
            self.conn.commit()

    def rename_playlist(self, pid, name):
        with self.lock:
            self.conn.execute('UPDATE playlists SET name=?, updated=? WHERE id=?', (name, time.time(), pid))
            self.conn.commit()

    def delete_playlist(self, pid):
        with self.lock:
            self.conn.execute('DELETE FROM playlist_items WHERE playlist_id=?', (pid,))
            self.conn.execute('DELETE FROM playlists WHERE id=?', (pid,))
            self.conn.commit()

    def _set_items(self, pid, ids):
        valid = {r['id'] for r in self.conn.execute('SELECT id FROM tracks')}
        ids = [i for i in dict.fromkeys(int(i) for i in ids) if i in valid]  # 同じ曲は1回だけ
        # 見つからない曲（画面には出ていない）は、並べ替え・削除で消さず、前と同じ位置に残す
        away = {r[0] for r in self.conn.execute('SELECT id FROM tracks WHERE missing=1')}
        if away:
            old = [r[0] for r in self.conn.execute('SELECT track_id FROM playlist_items WHERE playlist_id=? ORDER BY pos', (pid,))]
            have = set(ids)
            for pos, tid in enumerate(old):
                if tid in away and tid not in have:
                    ids.insert(min(pos, len(ids)), tid)
                    have.add(tid)
        self.conn.execute('DELETE FROM playlist_items WHERE playlist_id=?', (pid,))
        self.conn.executemany('INSERT INTO playlist_items VALUES (?, ?, ?)',
                              [(pid, pos, tid) for pos, tid in enumerate(ids)])
        self.conn.execute('UPDATE playlists SET updated=? WHERE id=?', (time.time(), pid))

    def set_playlist_items(self, pid, ids):
        with self.lock:
            self._set_items(pid, ids)
            self.conn.commit()

    def add_playlist_items(self, pid, ids):
        with self.lock:
            cur = [r['track_id'] for r in self.conn.execute(
                'SELECT track_id FROM playlist_items WHERE playlist_id=? ORDER BY pos', (pid,))]
            self._set_items(pid, cur + list(ids))
            self.conn.commit()
            return len(set(int(i) for i in ids) - set(cur))

    def _row(self, r):
        d = dict(r)
        fc = self.fcovers.get(os.path.dirname(d['path']))
        d['folder_cover'] = 1 if fc else 0
        d['fc_mtime'] = int(fc[1]) if fc else 0
        d['format'] = os.path.splitext(d['path'])[1].lstrip('.').lower()
        d['file'] = os.path.basename(d['path'])
        try:
            d['labels'] = json.loads(d.get('labels') or '[]')
        except ValueError:
            d['labels'] = []
        d['kind'], root = self.kind_root(d)
        # 手で選んでいないときに決まる種類と、その理由（基本情報の「自動」の欄に出す）
        gk = genre_kind(d.get('genre'))
        d['kind_auto'] = ([dict(self.folder_kinds())[root], 'folder', self._fkind_names.get(root, '')] if root
                          else [gk, 'genre', d.get('genre') or ''] if gk else ['music', 'default', ''])
        if d['kind'] != 'music' and not d.get('album'):
            # ASMR などはタグがないことが多い。作品のフォルダの名前をアルバムの代わりにする（ファイルには書かない）
            d['album'] = work_name(d['path'], root)
            d['album_auto'] = 1
        return d

    # ---------- 種類（ミュージック・ポッドキャスト・ASMR など） ----------

    def folder_kinds(self):
        """フォルダ → 種類（ミュージック以外を付けたフォルダだけ）"""
        if self._fkinds is None:
            raw = self.get_setting('folder_kinds', {}) or {}
            self._fkinds = sorted(((os.path.normcase(os.path.join(os.path.normpath(f), '')), k)
                                   for f, k in raw.items() if k in KINDS), key=lambda x: -len(x[0]))
            # 画面に出すフォルダの名前（大文字小文字はもとのまま）
            self._fkind_names = {os.path.normcase(os.path.join(os.path.normpath(f), '')): os.path.basename(os.path.normpath(f))
                                 for f in raw}
        return self._fkinds

    def set_folder_kinds(self, kinds):
        clean = {os.path.normpath(f): k for f, k in (kinds or {}).items()
                 if isinstance(f, str) and f.strip() and k in KINDS and k != 'music'}
        self.set_setting('folder_kinds', clean)
        self._fkinds = None
        self._fkind_names = {}
        return clean

    def kind_of(self, d):
        return self.kind_root(d)[0]

    def kind_root(self, d):
        """(種類, 種類を付けたフォルダ or None)。手で選んだ種類 → フォルダの種類（いちばん奥のフォルダ） → ジャンル → ミュージック"""
        p = os.path.normcase(d.get('path') or '')
        root = next(((f, fk) for f, fk in self.folder_kinds() if p.startswith(f)), None)
        k = d.get('kind_set')
        if k in KINDS:
            return k, root[0] if root else None
        if root:
            return root[1], root[0]
        return genre_kind(d.get('genre')) or 'music', None

    def all(self):
        with self.lock:
            rows = self.conn.execute('''SELECT t.*,
                s.finish_count, s.finish_total,
                CASE WHEN s.finish_total > 0 THEN CAST(s.finish_count AS REAL) / s.finish_total END AS finish_rate
                FROM tracks t LEFT JOIN (
                    SELECT track_id, SUM(CASE WHEN completed=1 THEN 1 ELSE 0 END) AS finish_count,
                        COUNT(*) AS finish_total
                    FROM listening_events WHERE completed IS NOT NULL GROUP BY track_id
                ) s ON s.track_id=t.id
                WHERE COALESCE(t.missing, 0)=0''').fetchall()
        return [self._row(r) for r in rows]

    def get(self, tid):
        with self.lock:
            r = self.conn.execute('SELECT * FROM tracks WHERE id=?', (tid,)).fetchone()
        return self._row(r) if r else None

    def by_dir(self, directory):
        with self.lock:
            rows = self.conn.execute('SELECT * FROM tracks WHERE path LIKE ?',
                                     (directory.rstrip('\\/') + os.sep + '%',)).fetchall()
        return [self._row(r) for r in rows if os.path.dirname(r['path']) == directory]

    def played(self, tid, started=None, seconds=0):
        with self.lock:
            now = time.time()
            played_at = max(now - 86400 * 365, min(now, float(started))) if started else now
            self.conn.execute('UPDATE tracks SET play_count=play_count+1, last_played=? WHERE id=?', (now, tid))
            cur = self.conn.execute('INSERT INTO listening_events (track_id, played_at, seconds, completed) VALUES (?, ?, ?, 0)',
                                    (tid, played_at, max(0, min(86400, float(seconds or 0)))))
            self.conn.commit()
            return cur.lastrowid

    def complete_play(self, event_id, seconds):
        with self.lock:
            self.conn.execute('UPDATE listening_events SET completed=1, seconds=? WHERE id=?',
                              (max(0, min(86400, float(seconds or 0))), int(event_id)))
            self.conn.commit()

    def related(self, tid, window=1800, limit=40):
        """おすすめ用：この曲の前後（30 分以内）によく聴いた曲と、同じプレイリストに入っている曲"""
        with self.lock:
            # 2 回以上いっしょに聴いた曲だけ。よく聴く曲ばかりにならないよう、その曲の再生回数で割る
            hist = self.conn.execute('''SELECT e2.track_id AS id, COUNT(DISTINCT e1.id) AS n,
                (SELECT COUNT(*) FROM listening_events x WHERE x.track_id=e2.track_id) AS tot FROM listening_events e1
                JOIN listening_events e2 ON e2.played_at BETWEEN e1.played_at - ? AND e1.played_at + ? AND e2.track_id != e1.track_id
                WHERE e1.track_id=? GROUP BY e2.track_id HAVING n >= 2 ORDER BY n DESC LIMIT ?''', (window, window, tid, limit * 3)).fetchall()
            pl = self.conn.execute('''SELECT b.track_id AS id, COUNT(DISTINCT b.playlist_id) AS n FROM playlist_items a
                JOIN playlist_items b ON b.playlist_id=a.playlist_id AND b.track_id != a.track_id
                WHERE a.track_id=? GROUP BY b.track_id ORDER BY n DESC LIMIT ?''', (tid, limit)).fetchall()
        score = {}
        for r in hist: score[r['id']] = score.get(r['id'], 0) + 2 * r['n'] / max(1, r['tot']) ** 0.5
        for r in pl: score[r['id']] = score.get(r['id'], 0) + r['n']
        return [{'id': k, 'score': v} for k, v in sorted(score.items(), key=lambda kv: -kv[1])[:limit]]

    def listening_summary(self, start, end):
        with self.lock:
            rows = self.conn.execute('''SELECT e.played_at, e.seconds, t.id, t.title, t.artist, t.albumartist, t.album, t.genre
                FROM listening_events e LEFT JOIN tracks t ON t.id=e.track_id
                WHERE e.played_at>=? AND e.played_at<? ORDER BY e.played_at''', (start, end)).fetchall()
        import datetime
        hours = [0] * 24
        artists, albums, songs, genres, days, months = {}, {}, {}, {}, {}, {}
        ids = {}   # 項目 → その項目の曲の id（画面で曲を流す・アルバムやアーティストを開くのに使う。いちばん最近のもの）
        seconds = 0
        for r in rows:
            at = datetime.datetime.fromtimestamp(r['played_at'])
            hours[at.hour] += 1
            seconds += r['seconds'] or 0
            day = at.strftime('%Y-%m-%d')
            month = at.strftime('%Y-%m')
            days.setdefault(day, {'plays': 0, 'seconds': 0, 'songs': {}})
            days[day]['plays'] += 1
            days[day]['seconds'] += r['seconds'] or 0
            month_data = months.setdefault(month, {'plays': 0, 'seconds': 0})
            month_data['plays'] += 1
            month_data['seconds'] += r['seconds'] or 0
            artist = r['albumartist'] or r['artist'] or '不明なアーティスト'
            album = (artist, r['album'] or '不明なアルバム')
            song = (r['title'] or '不明な曲', artist)
            artists[artist] = artists.get(artist, 0) + 1
            albums[album] = albums.get(album, 0) + 1
            songs[song] = songs.get(song, 0) + 1
            genre = r['genre'] or 'ジャンルなし'
            genres[genre] = genres.get(genre, 0) + 1
            days[day]['songs'][song] = days[day]['songs'].get(song, 0) + 1
            if r['id'] is not None:
                for k in (('a', artist), ('al', album), ('s', song), ('g', genre)): ids[k] = r['id']
        top = lambda d, kind: [{'name': (k if isinstance(k, str) else k[0]), 'detail': ('' if isinstance(k, str) else k[1]), 'plays': v,
                                'id': ids.get((kind, k))}
                               for k, v in sorted(d.items(), key=lambda x: (-x[1], str(x[0])))[:10]]
        day_rows = [{'date': d, 'plays': v['plays'], 'seconds': round(v['seconds']),
                     'songs': top(v['songs'], 's')[:5]} for d, v in sorted(days.items())]
        return {'plays': len(rows), 'seconds': round(seconds), 'hours': hours,
                'artists': top(artists, 'a'), 'albums': top(albums, 'al'), 'songs': top(songs, 's'), 'genres': top(genres, 'g'),
                'days': day_rows, 'months': [{'month': m, **v} for m, v in sorted(months.items())]}

    # ---------- 読み込み ----------

    def _upsert(self, path, st):
        info = tags.read(path)
        vals = [(_to_int(info[c]) if c in INT_COLS else info[c]) for c in COLS]
        self.conn.execute(
            f'''INSERT INTO tracks (path, mtime, size, {", ".join(COLS)}, added)
                VALUES (?, ?, ?, {", ".join("?" * len(COLS))}, ?)
                ON CONFLICT(path) DO UPDATE SET mtime=excluded.mtime, size=excluded.size,
                {", ".join(f"{c}=excluded.{c}" for c in COLS)}''',
            [path, st.st_mtime, st.st_size, *vals, time.time()])
        if info.get('file_labels'):   # ファイルに書いたラベル：Kanade 側が空なら取り込む（ほかの PC・動かしたファイル）
            self.conn.execute("UPDATE tracks SET labels=? WHERE path=? AND (labels IS NULL OR labels='' OR labels='[]')",
                              (json.dumps(info['file_labels'], ensure_ascii=False), path))

    def refresh(self, path):
        with self.lock:
            self._upsert(path, os.stat(path))
            self.conn.commit()
            r = self.conn.execute('SELECT * FROM tracks WHERE path=?', (path,)).fetchone()
        return self._row(r)

    def scan(self, auto=False, wait=False):
        """auto：フォルダの見張りから（コピーの途中かもしれないので、自動の片付けはしない）"""
        with self.lock:
            if self.status['scanning']:
                return False
            self.status.update(scanning=True, done=0, total=0, errors=0, cleaned=0, changed=0, auto=auto)
        th = threading.Thread(target=self._scan, args=(auto,), daemon=True)
        th.start()
        if wait:
            th.join()
        return True

    def _scan(self, auto=False):
        try:
            ex = self.excludes()
            ex_dirs = {os.path.normcase(os.path.abspath(p)) for p in ex['exclude_dirs']}
            hidden_files = {os.path.normcase(os.path.abspath(p)) for p in self.get_setting('hidden_files', [])}
            pats = [p.strip().lower() for p in ex['exclude_patterns'] if p.strip()]

            def skip_name(name):
                n = name.lower()
                return any(fnmatch.fnmatchcase(n, p) for p in pats)

            files, seen = [], set()
            problems = []
            covers = {}
            roots = [os.path.abspath(r) for r in self.folders()]
            root_keys = {os.path.normcase(r) for r in roots}
            for root in roots:
                if os.path.normcase(root) in ex_dirs:
                    continue
                walked = {}  # フォルダ → (ファイルがあるか, 中のフォルダ全部)
                for d, dirs, names in os.walk(root):
                    walked[d] = (bool(names), [os.path.join(d, x) for x in dirs])
                    dirs[:] = [x for x in dirs if not x.startswith('.') and not skip_name(x)
                               and os.path.normcase(os.path.join(d, x)) not in ex_dirs]
                    has_audio = False
                    for n in names:
                        if os.path.splitext(n)[1].lower() in tags.EXTS and not skip_name(n):
                            p = os.path.join(d, n)
                            if os.path.normcase(os.path.abspath(p)) in hidden_files:
                                continue
                            if os.path.splitext(n)[1].lower() == '.mp4' and videos.is_video_file(p):
                                continue   # 映像のある MP4 はミュージックビデオのほう
                            has_audio = True
                            # フォルダを重ねて指定しても同じ曲は1回だけ
                            if os.path.normcase(p) not in seen:
                                seen.add(os.path.normcase(p))
                                files.append(p)
                    if has_audio:
                        covers[d] = find_folder_cover(d, names)
                problems += [{'kind': 'empty_dir', 'path': p} for p in _empty_dirs(walked, root_keys)]
            self.status['total'] = len(files)
            with self.lock:
                known = {r['path']: (r['mtime'], r['size'])
                         for r in self.conn.execute('SELECT path, mtime, size FROM tracks')}
            ok = set()
            for i, path in enumerate(files):
                try:
                    st = os.stat(path)
                    if st.st_size == 0:
                        problems.append({'kind': 'empty_file', 'path': path})
                    else:
                        if known.get(path) != (st.st_mtime, st.st_size):
                            with self.lock:
                                self._upsert(path, st)
                            self.status['changed'] += 1
                        ok.add(path)
                except Exception as e:
                    self.status['errors'] += 1
                    problems.append({'kind': 'broken', 'path': path, 'error': str(e)[:200]})
                    print(f'読めませんでした: {path} ({e})')
                self.status['done'] = i + 1
                if i % 200 == 199:
                    with self.lock:
                        self.conn.commit()
            # 読み込むフォルダそのものが見つからないとき（外付けをつないでいない・別の PC に移した）は消さない
            # （★・ラベル・プレイリスト・再生回数を残す。つなげば戻る。場所が変わったなら「場所を付け替える」）
            offline = [os.path.normcase(os.path.join(r, '')) for r in roots if not os.path.isdir(r)]
            self.status['offline'] = [r for r in roots if not os.path.isdir(r)]
            is_away = lambda p: any(os.path.normcase(p).startswith(o) for o in offline)   # noqa: E731
            with self.lock:
                away = [p for p in known if p not in ok and is_away(p)]
                was = {r[0] for r in self.conn.execute('SELECT path FROM tracks WHERE missing=1')}
                self.status['changed'] += len(was.symmetric_difference(away))   # 外れた・戻った分だけ画面を読み直す
                self.conn.execute('UPDATE tracks SET missing=0 WHERE missing=1')
                self.conn.executemany('UPDATE tracks SET missing=1 WHERE path=?', [(p,) for p in away])
                gone = [p for p in known if p not in ok and not is_away(p)]
                self.status['changed'] += len(gone)
                self.conn.executemany('DELETE FROM tracks WHERE path=?', [(p,) for p in gone])
                self.conn.execute('DELETE FROM playlist_items WHERE track_id NOT IN (SELECT id FROM tracks)')
                self.conn.commit()
            self._store_folder_covers(covers)
            self.problems = problems
            # 自動で片付ける設定なら、空のフォルダと 0 バイトのファイルをごみ箱へ
            if self.get_setting('auto_clean', False) and not auto:
                done = self.clean([p['path'] for p in problems if p['kind'] in ('empty_dir', 'empty_file')])
                self.status['cleaned'] = len(done['moved'])
        finally:
            self.status['problems'] = len(self.problems)
            self.status['scanning'] = False
            self.status['finished_at'] = time.time()

    # ---------- 片付け ----------

    def clean(self, paths, permanent=False):
        """見つけた問題のうち、指定されたものをごみ箱へ（permanent なら完全に消す）。見つけたあとで変わっていたら触らない。
        ごみ箱がないドライブのものは触らずに nobin で返す"""
        by_path = {p['path']: p for p in self.problems}
        moved, skipped, nobin = [], [], []
        for path in paths:
            p = by_path.get(path)
            reason = None
            if not p:
                reason = '片付けの候補ではありません'
            elif p['kind'] == 'empty_dir' and not _is_empty_tree(path):
                reason = '中にファイルが入りました'
            elif p['kind'] == 'empty_file' and (not os.path.isfile(path) or os.path.getsize(path) != 0):
                reason = '空ではなくなりました'
            elif p['kind'] == 'broken' and not os.path.isfile(path):
                reason = 'ファイルがありません'
            if not reason:
                try:
                    trash.remove(path, permanent)
                    moved.append(path)
                    if p['kind'] != 'empty_dir':
                        moved += self._trash_empty_parents(os.path.dirname(path), permanent)
                    continue
                except trash.NoBin:
                    nobin.append(path)
                    continue
                except OSError as e:
                    reason = str(e)
            skipped.append({'path': path, 'reason': reason, 'stale': p is not None and not reason.startswith('ごみ箱')})
        # 移したものと、もう対象ではなくなったものは候補から外す
        drop = set(moved) | {s['path'] for s in skipped if s.pop('stale')}
        self.problems = [p for p in self.problems if p['path'] not in drop]
        self.status['problems'] = len(self.problems)
        return {'moved': moved, 'skipped': skipped, 'nobin': nobin}

    def set_user(self, ids, values):
        """評価・曲ごとの再生設定を変える（values は USER_COLS のうち変えるものだけ）"""
        vals = {k: v for k, v in values.items() if k in USER_COLS}
        if not vals:
            return
        with self.lock:
            self.conn.executemany(
                f'UPDATE tracks SET {", ".join(f"{k}=?" for k in vals)} WHERE id=?',
                [(*vals.values(), int(i)) for i in ids])
            self.conn.commit()

    def labels_all(self):
        """使っているラベル → 曲の数"""
        out = {}
        with self.lock:
            for (v,) in self.conn.execute("SELECT labels FROM tracks WHERE labels IS NOT NULL AND labels NOT IN ('', '[]')"):
                try:
                    for x in json.loads(v):
                        out[x] = out.get(x, 0) + 1
                except ValueError:
                    pass
        return out

    def edit_labels(self, ids, add=(), remove=(), rename=None):
        """ids の曲のラベルを変える（add を足す・remove を外す・rename={旧: 新}）。変わった曲の (id, 新しいラベル)"""
        changed = []
        with self.lock:
            for i in ids:
                r = self.conn.execute('SELECT labels FROM tracks WHERE id=?', (int(i),)).fetchone()
                if not r:
                    continue
                try:
                    cur = json.loads(r[0] or '[]')
                except ValueError:
                    cur = []
                new = [(rename or {}).get(x, x) for x in cur if x not in remove]
                for x in add:
                    if x not in new:
                        new.append(x)
                new = list(dict.fromkeys(new))
                if new != cur:
                    self.conn.execute('UPDATE tracks SET labels=? WHERE id=?', (json.dumps(new, ensure_ascii=False) if new else None, int(i)))
                    changed.append((int(i), new))
            self.conn.commit()
        return changed

    def ids_with_label(self, name):
        with self.lock:
            rows = self.conn.execute('SELECT id, labels FROM tracks WHERE labels LIKE ?', (f'%{json.dumps(name, ensure_ascii=False)[1:-1]}%',)).fetchall()
        out = []
        for i, v in rows:
            try:
                if name in json.loads(v or '[]'):
                    out.append(i)
            except ValueError:
                pass
        return out

    def relocate(self, old, new, dry=False):
        """場所を付け替える：old の下にあった曲を new の下に（番号はそのままなので、★・ラベル・プレイリスト・
        再生回数・歌詞が残る）。new の下を先に読み込んで別の番号ができていたら、そちらを前の番号にまとめる"""
        old, new = os.path.normpath(old).rstrip('\\/'), os.path.normpath(new).rstrip('\\/')
        pre = os.path.normcase(old + os.sep)
        with self.lock:
            allp = self.conn.execute('SELECT id, path FROM tracks').fetchall()
            by_path = {os.path.normcase(r[1]): r[0] for r in allp}
            moves = [(r[0], new + r[1][len(old):]) for r in allp if os.path.normcase(r[1]).startswith(pre)]
            found = sum(1 for _tid, np in moves if os.path.exists(np))
            merged = [(tid, by_path[os.path.normcase(np)]) for tid, np in moves if os.path.normcase(np) in by_path]
            res = {'count': len(moves), 'found': found, 'merged': len(merged)}
            if dry or not moves:
                return res
            try:
                for tid, dup in merged:   # 新しく読み込んだほうの番号を前の番号へまとめて、消す
                    self.conn.execute('UPDATE playlist_items SET track_id=? WHERE track_id=?', (tid, dup))
                    self.conn.execute('UPDATE listening_events SET track_id=? WHERE track_id=?', (tid, dup))
                    self.conn.execute('UPDATE tracks SET play_count=COALESCE(play_count, 0)+(SELECT COALESCE(play_count, 0) FROM tracks WHERE id=?) WHERE id=?', (dup, tid))
                    self.conn.execute('DELETE FROM tracks WHERE id=?', (dup,))
                for tid, np in moves:
                    self.conn.execute('UPDATE tracks SET path=?, missing=0 WHERE id=?', (np, tid))
                for key, val in self.conn.execute('SELECT key, value FROM settings').fetchall():
                    try:
                        v = json.loads(val)
                    except (TypeError, ValueError):
                        continue
                    self.conn.execute('UPDATE settings SET value=? WHERE key=?',
                                      (json.dumps(_swap_paths(v, old, new), ensure_ascii=False), key))
                for d, p in self.conn.execute('SELECT dir, path FROM folder_covers').fetchall():
                    self.conn.execute('UPDATE OR REPLACE folder_covers SET dir=?, path=? WHERE dir=?',
                                      (_swap_paths(d, old, new), _swap_paths(p, old, new), d))
                self.conn.commit()
            except Exception:
                self.conn.rollback()
                raise
            self.fcovers = {r['dir']: (r['path'], r['mtime']) for r in self.conn.execute('SELECT * FROM folder_covers')}
        return res

    def update_path(self, tid, new_path):
        """ファイルを動かしたあと、id はそのまま場所だけ変える（プレイリスト・再生回数が残る）"""
        st = os.stat(new_path)
        with self.lock:
            self.conn.execute('UPDATE tracks SET path=?, mtime=?, size=? WHERE id=?',
                              (new_path, st.st_mtime, st.st_size, tid))
            self.conn.commit()

    def trash_tracks(self, ids, permanent=False):
        """曲のファイルをごみ箱へ移して（permanent なら完全に消して）、一覧からも外す。
        ごみ箱がないドライブの曲は触らずに nobin で返す"""
        removed, errors, nobin = [], [], []
        for tid in ids:
            t = self.get(int(tid))
            if not t:
                continue
            try:
                if os.path.exists(t['path']):
                    trash.remove(t['path'], permanent)
                with self.lock:
                    self.conn.execute('DELETE FROM tracks WHERE id=?', (t['id'],))
                    self.conn.execute('DELETE FROM playlist_items WHERE track_id=?', (t['id'],))
                    self.conn.commit()
                removed.append(t['id'])
                self._trash_empty_parents(os.path.dirname(t['path']), permanent)
            except trash.NoBin:
                nobin.append(t['id'])
            except OSError as e:
                errors.append(f'{t["file"]}: {e}')
        return removed, errors, nobin

    def hide_tracks(self, ids):
        """ライブラリから外し、次回スキャンでも再登録しない（ファイルは残す）"""
        removed = []
        with self.lock:
            hidden = {os.path.normpath(os.path.abspath(p)) for p in self.get_setting('hidden_files', [])}
            for tid in ids:
                row = self.conn.execute('SELECT id, path FROM tracks WHERE id=?', (int(tid),)).fetchone()
                if not row:
                    continue
                hidden.add(os.path.normpath(os.path.abspath(row['path'])))
                removed.append(row['id'])
            self.conn.execute('INSERT OR REPLACE INTO settings VALUES (?, ?)',
                              ('hidden_files', json.dumps(sorted(hidden), ensure_ascii=False)))
            if removed:
                self.conn.executemany('DELETE FROM tracks WHERE id=?', [(i,) for i in removed])
                self.conn.execute('DELETE FROM playlist_items WHERE track_id NOT IN (SELECT id FROM tracks)')
            self.conn.commit()
        return removed

    def unhide_files(self, paths):
        """非表示の指定を解除し、読み込みフォルダ内のファイルを再登録できるようにする"""
        with self.lock:
            saved = self.get_setting('hidden_files', [])
            remove = {os.path.normcase(os.path.abspath(p)) for p in paths}
            hidden = [p for p in saved if os.path.normcase(os.path.abspath(p)) not in remove]
            self.conn.execute('INSERT OR REPLACE INTO settings VALUES (?, ?)',
                              ('hidden_files', json.dumps(hidden, ensure_ascii=False)))
            self.conn.commit()
        return hidden

    def hidden_tracks(self):
        out = []
        for path in self.get_setting('hidden_files', []):
            item = {'path': path, 'title': os.path.splitext(os.path.basename(path))[0],
                    'artist': '', 'albumartist': '', 'album': '', 'track': None, 'disc': None}
            if os.path.isfile(path):
                try:
                    info = tags.read(path)
                    item.update({k: info.get(k) or '' for k in ('title', 'artist', 'albumartist', 'album')})
                    item.update({k: info.get(k) for k in ('track', 'disc')})
                except Exception:
                    pass
            out.append(item)
        return out

    def trash_hidden(self, paths, permanent=False):
        """非表示中のファイルをゴミ箱へ移し（permanent なら完全に消し）、成功したものを非表示一覧から外す。
        ごみ箱がないドライブのものは触らずに nobin で返す"""
        with self.lock:
            saved = self.get_setting('hidden_files', [])
            by_key = {os.path.normcase(os.path.abspath(p)): p for p in saved}
            remove, errors, nobin = set(), [], []
            for requested in paths:
                key = os.path.normcase(os.path.abspath(str(requested)))
                path = by_key.get(key)
                if not path:
                    continue
                try:
                    if os.path.exists(path):
                        trash.remove(path, permanent)
                    remove.add(key)
                except trash.NoBin:
                    nobin.append(path)
                except OSError as e:
                    errors.append(f'{os.path.basename(path)}: {e}')
            hidden = [p for p in saved if os.path.normcase(os.path.abspath(p)) not in remove]
            self.conn.execute('INSERT OR REPLACE INTO settings VALUES (?, ?)',
                              ('hidden_files', json.dumps(hidden, ensure_ascii=False)))
            self.conn.commit()
        return [by_key[k] for k in remove], errors, nobin

    def _trash_empty_parents(self, d, permanent=False):
        """ファイルを移して空になったフォルダも移す（読み込むフォルダそのものは残す）"""
        roots = {os.path.normcase(os.path.abspath(r)) for r in self.folders()}
        moved = []
        while d and os.path.normcase(os.path.abspath(d)) not in roots and _is_empty_tree(d):
            if not any(os.path.normcase(os.path.abspath(d)).startswith(r + os.sep) for r in roots):
                break
            try:
                trash.remove(d, permanent)
            except OSError:
                break
            moved.append(d)
            d = os.path.dirname(d)
        return moved


COVER_EXTS = {'.jpg', '.jpeg', '.png'}
COVER_NAMES = ['cover', 'folder', 'front', 'album', 'albumart', 'jacket', 'ジャケット']


def find_folder_cover(d, names):
    """フォルダの中のジャケット画像を探す。cover.jpg・folder.jpg などを先に。
    名前で分からなくても、画像が1枚だけならそれを使う"""
    imgs = [n for n in names if os.path.splitext(n)[1].lower() in COVER_EXTS]
    if not imgs:
        return None
    folder = os.path.basename(d).lower()

    def rank(n):
        stem = os.path.splitext(n)[0].lower().lstrip('.')
        for i, k in enumerate(COVER_NAMES):
            if stem == k:
                return i
        for i, k in enumerate(COVER_NAMES):
            if stem.startswith(k):   # AlbumArt_{...}_Large など
                return 10 + i
        if stem == folder:
            return 20
        return None

    ranked = sorted((r, n) for n in imgs if (r := rank(n)) is not None)
    if ranked:
        return os.path.join(d, ranked[0][1])
    return os.path.join(d, imgs[0]) if len(imgs) == 1 else None


def _is_empty_tree(path):
    if not os.path.isdir(path):
        return False
    for _, _, names in os.walk(path):
        if names:
            return False
    return True


def _empty_dirs(walked, root_keys):
    """中に何もない（空のフォルダしかない）フォルダ。親も空なら親だけを返す。
    見ていないフォルダ（隠し・除外）が中にあれば空とはみなさない"""
    memo = {}

    def empty(d):
        if d not in memo:
            has_files, subs = walked[d]
            memo[d] = not has_files and all(s in walked and empty(s) for s in subs)
        return memo[d]

    out = []
    for d in walked:
        if os.path.normcase(d) in root_keys or not empty(d):
            continue
        parent = os.path.dirname(d)
        if parent in walked and os.path.normcase(parent) not in root_keys and empty(parent):
            continue
        out.append(d)
    return out
