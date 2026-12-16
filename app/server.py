"""Kanade（音楽プレイヤー）のローカルサーバー。127.0.0.1 だけで待ち受ける。"""
import base64
import glob
import hashlib
import io
import json
import mimetypes
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import threading
import uuid as uuid_mod
import time
import wave
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import urllib.error
from urllib.parse import parse_qs, urlparse

import backup
import cast
import jobs
import lyrics as lyrics_mod
import organize
import suggest
import tags
import library
from library import Library

import portconf  # noqa: E402
HOST, PORT = '127.0.0.1', portconf.read()   # ふだんは 8765。設定で変えると data\\port.json（KANADE_PORT は確かめ用）
BASE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(BASE)   # 一番上のフォルダ（data はここ）
DATA = os.path.join(ROOT, 'data')
STATIC = os.path.join(BASE, 'static')
THUMBS = os.path.join(DATA, 'thumbs')
PCM_DIR = os.path.join(DATA, 'pcm')  # AirPlay 用に画面で読み解いた M4A（WAV）
LYRICS = lyrics_mod.Cache(os.path.join(DATA, 'lyrics'))  # ネットで見つけた歌詞


def pcm_path(t):
    return os.path.join(PCM_DIR, f'{t["id"]}_{int(t["mtime"] or 0)}.wav')


CONV_DIR = os.path.join(DATA, 'convtmp')   # 変換のために画面で読み解いた M4A


def conv_pcm_path(t):
    return os.path.join(CONV_DIR, f'{t["id"]}_{int(t["mtime"] or 0)}.wav')
AUDIO_TYPES = {'mp3': 'audio/mpeg', 'flac': 'audio/flac', 'm4a': 'audio/mp4', 'mp4': 'audio/mp4',
               'ogg': 'audio/ogg', 'oga': 'audio/ogg', 'opus': 'audio/ogg', 'wav': 'audio/wav'}
ALLOWED_HOSTS = {f'{HOST}:{PORT}', f'localhost:{PORT}'}

lib = Library(os.path.join(DATA, 'library.db'))
import scrobble  # noqa: E402
SCROBBLER = scrobble.Scrobbler(lib)   # 再生の記録（Last.fm・ListenBrainz。設定でオンにしたときだけ）
# アプリ（app.py）から差し替える：フォルダ選択、ウィンドウを前に出す、全画面
hooks = {'pick_folder': None, 'save_file': None, 'focus': None, 'fullscreen': None,
         'mini': None,        # ミニプレイヤーを開く・閉じる
         'remote_state': None,  # 再生の様子が変わったとき（タスクバーのボタンを変える）
         'drag_files': None,    # 曲のファイルを Windows のドラッグで外へ（コピーだけ）
         'clipboard_files': None,  # 曲のファイルをクリップボードへ
         'share_files': None,   # Windows の共有画面へ曲のファイルを渡す
         'quit': None}          # アプリを閉じる（アンインストールのあと）


class Events:
    """画面へのお知らせ（Server-Sent Events）。ミニプレイヤー・タスクバーのボタン・スマホから本体の画面へ操作を送る。
    本体の画面がアプリのウィンドウとブラウザの両方で開いていても、操作を受けて鳴らす画面（controller）は 1 つだけにする：
    アプリのウィンドウがあればそれ、なければいちばん新しく開いた画面"""
    def __init__(self):
        self.lock = threading.Lock()
        self.subs = []  # [(who, queue, {'cid', 'app'})]

    def subscribe(self, who, cid='', app=False):
        import queue
        q = queue.Queue(maxsize=200)
        with self.lock:
            self.subs.append((who, q, {'cid': cid, 'app': bool(app)}))
        if who == 'main':
            self.announce()
        return q

    def unsubscribe(self, q):
        with self.lock:
            gone = [s for s in self.subs if s[1] is q]
            self.subs = [s for s in self.subs if s[1] is not q]
        if any(s[0] == 'main' for s in gone):
            self.announce()

    def mark_app(self, cid):
        """画面が「アプリのウィンドウ」だとわかったとき（pywebview の準備ができてから知らせてくる）"""
        with self.lock:
            for who, _, meta in self.subs:
                if meta['cid'] == cid:
                    meta['app'] = True
        self.announce()

    def controller(self):
        with self.lock:
            mains = [m for w, _, m in self.subs if w == 'main' and m['cid']]
        apps = [m for m in mains if m['app']]
        pick = (apps or mains)[-1] if (apps or mains) else None
        return pick['cid'] if pick else ''

    def announce(self):
        self.publish('controller', {'cid': self.controller()}, to='main')

    def publish(self, event, data, to=None, cid=None):
        with self.lock:
            subs = list(self.subs)
        for who, q, meta in subs:
            if (to is None or who == to) and (not cid or meta['cid'] == cid):
                try:
                    q.put_nowait((event, data))
                except Exception:
                    pass

    def count(self, who):
        with self.lock:
            return sum(1 for w, _, _ in self.subs if w == who)


EVENTS = Events()
REMOTE = {'state': {}}  # 本体の画面が知らせてくる再生の様子（曲名・再生中か・位置など）
# スマホで流している曲（スマホの自動化アプリが家のネット経由で知らせてくる）。古いものは出さない
PHONE = {'title': '', 'artist': '', 'app': '', 'at': 0}
PHONE_FRESH = 20 * 60
DLNA_LOG = []   # DLNA の機器からの問い合わせ（最近のもの）


def phone_now():
    return dict(PHONE) if PHONE['title'] and time.time() - PHONE['at'] < PHONE_FRESH else None


def phone_set(title='', artist='', app=''):
    clip = lambda v: re.sub(r'\s+', ' ', str(v or '')).strip()[:300]
    PHONE.update(title=clip(title), artist=clip(artist), app=clip(app)[:60], at=time.time() if title else 0)
    EVENTS.publish('phone', phone_now(), to='main')
    EVENTS.publish('phone', phone_now(), to='obs')
REMOTE_CMDS = {'play', 'pause', 'toggle', 'next', 'prev', 'stop', 'seek', 'volume', 'open_main', 'lyrics', 'sleep', 'shuffle', 'repeat', 'mute',
               'play_ids', 'queue_ids',   # play_ids・queue_ids：AI（MCP）・スマホから曲を再生・キューへ
               'play_video',              # スマホのフォルダから MV を PC で流す
               'eq',                      # スマホからイコライザー
               'queue_remove', 'queue_move', 'queue_clear_after',   # スマホからキューを外す・動かす・次からを消す
               'play_at', 'time_display', # play_at：キューのその場所から再生 / time_display：時間表示を切替
               'rate',                    # rate：再生の速さ（0.5〜2）
               'karaoke'}                 # karaoke：ボーカルを消す（arg が true / false、なければ切り替え）


# ---------- CD ----------
CD_CACHE = {}   # ドライブ → (目次, ディスク ID)


def cd_toc(letter):
    import cdrom
    letter = str(letter or '').strip().rstrip('\\').upper()
    if letter not in cdrom.drives():
        raise ApiError(404, 'CD ドライブが見つかりません')
    if jobs.state['running'] and jobs.state['kind'] == 'cd' and letter in CD_CACHE:
        return letter, CD_CACHE[letter]['toc']
    with cdrom.Drive(letter) as d:
        change = d.has_disc()
        if change is None:
            CD_CACHE.pop(letter, None)
            raise ApiError(404, 'CD が入っていません')
        c = CD_CACHE.get(letter)
        if c and c.get('change') == change:
            return letter, c['toc']
        toc = d.toc()
        CD_CACHE[letter] = {'toc': toc, 'disc_id': cdrom.musicbrainz_disc_id(toc), 'change': change, 'label': d.label()}
    return letter, toc


def cd_status():
    """ドライブと、入っている CD の目次"""
    import cdrom
    out = []
    for letter in cdrom.drives():
        item = {'drive': letter, 'disc': False}
        busy = jobs.state['running'] and jobs.state['kind'] == 'cd'
        try:
            if not (busy and letter in CD_CACHE):
                cd_toc(letter)   # 入れ替えていなければ、前に読んだ目次を使う
            item.update(disc=True, **{k: v for k, v in CD_CACHE[letter].items() if k != 'change'})
        except ApiError:
            pass   # 入っていない
        except (OSError, KeyError) as e:
            item['error'] = str(e)
        out.append(item)
    import ripper
    return {'drives': out, **cd_defaults(),
            'formats': [[k, v[3]] for k, v in ripper.FORMATS.items()],
            'pattern': lib.get_setting('organize_pattern', organize.PRESETS['artist_album'])}


CD_INSERT = ('notify', 'open', 'auto', 'none')


def cd_defaults():
    """CD の取り込みの既定値（設定の「ライブラリ」→「CD の取り込み」で決める）。
    保存先は、決めていなければ曲の管理フォルダ → 読み込むフォルダの1つめ"""
    folders = lib.folders()
    m = managed_conf()
    return {'dest': lib.get_setting('cd_dest', '') or (m['dir'] if m['dir'] and not m.get('missing') else '') or (folders[0] if folders else ''),
            'format': lib.get_setting('cd_format', 'flac'),
            'verify': bool(lib.get_setting('cd_verify', False)),
            'on_insert': lib.get_setting('cd_on_insert', 'notify'),
            'eject_after': bool(lib.get_setting('cd_eject_after', False)),
            'skip_owned': bool(lib.get_setting('cd_skip_owned', True)),
            'gnudb': bool(lib.get_setting('cd_gnudb', False)), 'gnudb_email': lib.get_setting('cd_gnudb_email', '')}


def clean_cd_meta(m):
    s = lambda v, n=300: str(v or '').strip()[:n]
    tracks = []
    for t in m.get('tracks') or []:
        try:
            num = int(t.get('num'))
        except (TypeError, ValueError):
            continue
        tracks.append({'num': num, 'title': s(t.get('title')), 'artist': s(t.get('artist')),
                       'mb_track': s(t.get('mb_track'), 64), 'mb_recording': s(t.get('mb_recording'), 64)})

    def num(v, d):
        try:
            return max(1, min(99, int(v)))
        except (TypeError, ValueError):
            return d
    return {'album': s(m.get('album')), 'albumartist': s(m.get('albumartist')), 'year': s(m.get('year'), 10),
            'genre': s(m.get('genre'), 100), 'disc': num(m.get('disc'), 1), 'disctotal': num(m.get('disctotal'), 1),
            'release_id': s(m.get('release_id'), 64), 'label': s(m.get('label')), 'catalog': s(m.get('catalog'), 100),
            'barcode': s(m.get('barcode'), 40), 'tracks': tracks}


def cd_dest(body):
    dest = os.path.normpath(str(body.get('dest') or '').strip().strip('"')) if body.get('dest') else ''
    if not dest or not os.path.isdir(dest):
        raise ApiError(400, '保存先のフォルダが見つかりません')
    pattern = lib.get_setting('organize_pattern', organize.PRESETS['artist_album'])
    opts = lib.get_setting('organize_opts') or organize.detect(lib.all())
    return dest, pattern, opts


# ---------- AI からの変更案（MCP サーバー mcp_server.py から） ----------
# AI はタグを直接書き換えない。変更案として預かり、画面でユーザーが承認したものだけ保存する
AI_FILE = os.path.join(DATA, 'ai_proposals.json')
AI_LOCK = threading.Lock()


def ai_load():
    try:
        with open(AI_FILE, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return []


def ai_save(items):
    os.makedirs(os.path.dirname(AI_FILE), exist_ok=True)
    tmp = AI_FILE + '.part'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(items[-200:], f, ensure_ascii=False)   # 古いものは 200 件まで
    os.replace(tmp, AI_FILE)


def ai_current_tags(t):
    """今ファイルに入っているタグ（基本＋詳細）"""
    cur = {k: '' for k in tags.FIELDS + tags.EXTRA}
    try:
        info = tags.read(t['path'])
        cur.update({k: info.get(k) for k in tags.FIELDS if k in info})
        cur.update(tags.read_extra(t['path']))
    except Exception:
        cur.update({k: t.get(k) for k in tags.FIELDS})
    return {k: '' if v is None else str(v) for k, v in cur.items()}


def ai_propose(body):
    note = str(body.get('note') or '').strip()[:1000]
    changes = body.get('changes')
    if not isinstance(changes, list) or not changes:
        raise ApiError(400, 'changes（[{id, fields}]）を入れてください')
    if len(changes) > 2000:
        raise ApiError(400, '一度に出せる変更案は 2000 曲までです')
    allowed = set(tags.FIELDS + tags.EXTRA)
    out, skipped = [], []
    for c in changes:
        try:
            tid = int(c.get('id'))
        except (TypeError, ValueError, AttributeError):
            skipped.append({'id': c.get('id') if isinstance(c, dict) else None, 'reason': 'id がない'})
            continue
        t = lib.get(tid)
        if not t:
            skipped.append({'id': tid, 'reason': '曲が見つからない'})
            continue
        fields = c.get('fields') or {}
        bad = [k for k in fields if k not in allowed]
        cur = ai_current_tags(t)
        diff = {}
        for k, v in fields.items():
            if k not in allowed:
                continue
            v = '' if v is None else str(v).strip()[:5000]
            if v != cur.get(k, ''):
                diff[k] = {'from': cur.get(k, ''), 'to': v}
        if bad:
            skipped.append({'id': tid, 'reason': '変えられない項目: ' + ', '.join(bad)})
        if diff:
            out.append({'id': tid, 'title': t.get('title') or t.get('file'), 'artist': t.get('artist') or '', 'album': t.get('album') or '',
                        'diff': diff})
    if not out:
        return {'id': None, 'count': 0, 'skipped': skipped, 'message': '今のタグと同じなので、変更案はありません'}
    with AI_LOCK:
        items = ai_load()
        pid = (max([p['id'] for p in items] or [0]) + 1)
        items.append({'id': pid, 'at': time.time(), 'note': note, 'status': 'pending', 'changes': out})
        ai_save(items)
    EVENTS.publish('proposal', {'id': pid, 'count': len(out)}, to='main')
    return {'id': pid, 'count': len(out), 'skipped': skipped,
            'message': 'アプリに変更案として届けました。ユーザーが画面で承認するまで、ファイルは書き換わりません。'}


def ai_propose_aliases(body):
    """AI からの名義の案。すぐには登録せず、画面でユーザーが承認したものだけ登録する（今の登録に混ぜる）"""
    note = str(body.get('note') or '').strip()[:1000]
    raw = body.get('groups')
    if not isinstance(raw, list) or not raw:
        raise ApiError(400, 'groups（[{display, name, aliases, units}]）を入れてください')
    if len(raw) > 2000:
        raise ApiError(400, '一度に出せる名義の案は 2000 件までです')
    incoming = alias_groups(raw)
    existing = alias_groups(lib.get_setting('artist_aliases', []))
    ident = lambda g: {x.casefold() for x in [g['name'], *g['display'], *g['aliases']] if x}
    out, skipped = [], len(raw) - len(incoming)
    for g in incoming:
        hit = next((e for e in existing if ident(e) & ident(g)), None)
        if hit:
            known = ident(hit) | {u.casefold() for u in hit['units']}
            if not [x for x in [g['name'], *g['display'], *g['aliases'], *g['units']] if x and x.casefold() not in known]:
                skipped += 1   # 今の登録と同じ
                continue
        out.append({'id': len(out) + 1, 'group': g, 'current': hit})
    if not out:
        return {'id': None, 'count': 0, 'skipped': skipped, 'message': '今の登録と同じか、名前が 1 つだけなので、名義の案はありません'}
    with AI_LOCK:
        items = ai_load()
        pid = (max([p['id'] for p in items] or [0]) + 1)
        items.append({'id': pid, 'at': time.time(), 'note': note, 'status': 'pending', 'kind': 'aliases', 'changes': out})
        ai_save(items)
    EVENTS.publish('proposal', {'id': pid, 'count': len(out)}, to='main')
    return {'id': pid, 'count': len(out), 'skipped': skipped,
            'message': 'アプリに名義の案として届けました。ユーザーが画面で承認するまで、登録は変わりません。'}


def ai_resolve(pid, body):
    status = body.get('status')
    if status not in ('applied', 'rejected', 'partial'):
        raise ApiError(400, 'status は applied・rejected・partial')
    with AI_LOCK:
        items = ai_load()
        p = next((x for x in items if x['id'] == pid), None)
        if not p:
            raise ApiError(404, '変更案が見つかりません')
        p['status'] = status
        p['resolved_at'] = time.time()
        p['applied_ids'] = [int(i) for i in body.get('applied_ids') or []]
        ai_save(items)
    return {'ok': True}


# ---------- 形式の変換 ----------

def convert_plan(body):
    """変換先のパス。dest_mode：same＝元と同じフォルダ（拡張子だけ変える）／folder＝別のフォルダへ（名前の付け方は整理と同じ）"""
    import converter
    fmt = str(body.get('fmt') or '')
    if fmt not in converter.FORMATS:
        raise ApiError(400, '変換先の形式を選んでください')
    o = body.get('opts') or {}
    opts = {'kbps': int(o.get('kbps') or 0) or None, 'vbr': bool(o.get('vbr')), 'quality': o.get('quality') if o.get('quality') in ('high', 'normal', 'small') else 'normal',
            'bits': 24 if o.get('bits') == 24 else 'keep' if o.get('bits') == 'keep' else 16,
            'max_rate': int(o.get('max_rate') or 0) or None}
    dest_mode = 'folder' if body.get('dest_mode') == 'folder' else 'same'
    dest = os.path.normpath(str(body.get('dest') or '').strip().strip('"')) if body.get('dest') else ''
    if dest_mode == 'folder' and (not dest or not os.path.isdir(dest)):
        raise ApiError(400, '保存先のフォルダが見つかりません')
    ext = converter.FORMATS[fmt]['ext']
    pattern = lib.get_setting('organize_pattern', organize.PRESETS['artist_album'])
    oopts = lib.get_setting('organize_opts') or organize.detect(lib.all())
    items, seen = [], set()
    for tid in body.get('ids') or []:
        t = lib.get(int(tid))
        if not t:
            continue
        same_fmt = (t['format'] == fmt) or (fmt == 'ogg' and t['format'] == 'oga')
        if dest_mode == 'same':
            dst = os.path.splitext(t['path'])[0] + ext
        else:
            dst = os.path.join(dest, *organize.render(pattern, t, oopts)) + ext
        key = os.path.normcase(dst)
        skip = '同じ形式' if same_fmt and dest_mode == 'same' else '同じ名前が重なる' if key in seen else None
        seen.add(key)
        items.append({'id': t['id'], 'src': t['path'], 'dst': dst, 'exists': os.path.exists(dst), 'skip': skip,
                      'm4a': t['format'] in ('m4a', 'mp4'), 'seconds': t['duration'] or 0})
    secs = sum(i['seconds'] for i in items if not i['skip'])
    return {'fmt': fmt, 'opts': opts, 'dest_mode': dest_mode, 'dest': dest, 'items': items,
            'size': int(converter.estimate_size(fmt, secs, opts)), 'seconds': secs}


RULE_SORTS = {'added', 'plays', 'last_played', 'not_played', 'rating', 'finish_rate', 'random', 'album', 'title', 'year'}


def clean_rule(r):
    """自動のプレイリストの条件：検索の書き方（q）・並べ方・何曲まで"""
    if not isinstance(r, dict):
        raise ApiError(400, '条件が正しくありません')
    q = str(r.get('q') or '').strip()[:500]
    sort = r.get('sort') if r.get('sort') in RULE_SORTS else 'album'
    try:
        limit = max(0, min(10000, int(r.get('limit') or 0)))
    except (TypeError, ValueError):
        limit = 0
    return {'q': q, 'sort': sort, 'limit': limit}


def apply_moves(items, auto=False):
    """整理の計画（[{id, from, to}]）どおりにファイルを動かす。ジャケット画像も一緒に、空になったフォルダはごみ箱へ。
    元に戻すための記録（organize_undo）を残す。auto（管理フォルダの自動の付け直し）のときは、
    手で整理した記録を消さないように、前の記録も auto のときだけ書き足す。→ (動かした id, できなかったもの)"""
    moved, failed = {}, []
    log = {'at': time.time(), 'moves': [], 'images': [], 'videos': [], 'auto': auto}
    dests = {}  # 元のフォルダ → 行き先のフォルダ
    for it in items:
        try:
            organize.move(it['from'], it['to'])
            lib.update_path(it['id'], it['to'])
            moved[it['id']] = None
            log['moves'].append(it)
            dests.setdefault(os.path.dirname(it['from']), set()).add(os.path.dirname(it['to']))
        except PermissionError:
            failed.append(f'{os.path.basename(it["from"])}: ほかのソフトが使っています（再生中の曲は止めてから）')
        except Exception as e:
            failed.append(f'{os.path.basename(it["from"])}: {e}')
    # フォルダのジャケット画像も、曲が全部同じ行き先へ移ったなら一緒に動かす
    for old, news in dests.items():
        fc = lib.folder_cover(old)
        new = next(iter(news))
        if fc and len(news) == 1 and not lib.by_dir(old) and not lib.folder_cover(new):
            to = os.path.join(new, os.path.basename(fc))
            try:
                organize.move(fc, to)
                log['images'].append({'from': fc, 'to': to})
            except Exception as e:
                failed.append(f'{os.path.basename(fc)}: {e}')
        lib.refresh_folder_cover(old)
        for n in news:
            lib.refresh_folder_cover(n)
    # 曲がいなくなって空になったフォルダはごみ箱へ（画像などが残っていれば残す）
    for d in sorted(dests, key=len, reverse=True):
        lib._trash_empty_parents(d)
    if log['moves']:
        old = lib.get_setting('organize_undo')
        if auto and old:
            if not old.get('auto'):
                return list(moved), failed   # 手で整理した記録を残す（自動のぶんは戻せない）
            log['moves'] = (old['moves'] + log['moves'])[-2000:]
            log['images'] = old['images'] + log['images']
            log['videos'] = old.get('videos') or []
        lib.set_setting('organize_undo', log)
    return list(moved), failed


# ---------- 管理フォルダ・取り込み ----------
# 管理フォルダ：ドロップした曲の取り込み先。auto がオンなら、タグを直した曲（管理フォルダの中だけ）の
# ファイル名とフォルダを、タグに合わせて自動で付け直す。名前の付け方は「ファイル名の整理」と同じ。

# ミュージックビデオの並べ方（タグの曲名がない動画は、元の名前のまま）
VIDEO_PRESETS = {
    'artist_title': '{artist}/{title}',
    'artist_dash_title': '{artist} - {title}',
    'title': '{title}',
    'keep': '',   # 元の名前のまま
}


def library_dirs():
    """曲・MV の置き場所（アンインストールでフォルダを消すとき、この中にあれば止める）"""
    c = lib.get_setting('managed') or {}
    return [*lib.folders(), *(lib.get_setting('video_folders', []) or []), c.get('dir') or '', c.get('video_dir') or '']


def hidden_kinds():
    """画面に出さない種類（ミュージックは隠せない）"""
    return [k for k in lib.get_setting('hidden_kinds', []) or [] if k in library.KINDS and k != 'music']


def resume_kinds():
    """続きから再生する種類（はじめはミュージック以外の全部）"""
    v = lib.get_setting('resume_kinds')
    return [k for k in library.KINDS if k != 'music'] if v is None else v


def managed_conf():
    c = {'dir': '', 'video_dir': '', 'auto': False, 'video_pattern': 'artist_title', 'video_auto': False,
         'kind_dirs': {},   # ポッドキャスト・ASMR など、種類ごとの取り込み先（種類 → フォルダ）
         **(lib.get_setting('managed') or {})}
    c['missing_kinds'] = [k for k, d in c['kind_dirs'].items() if d and not os.path.isdir(d)]
    if c['dir'] and not os.path.isdir(c['dir']):
        c['missing'] = True
    if c['video_dir'] and not os.path.isdir(c['video_dir']):
        c['missing_video'] = True
    return c


def video_target(path, tg, vdir, c=None, pattern=None):
    """動画の行き先（タグと並べ方から）。曲名のタグがない・「元の名前のまま」なら None。
    vdir：置く場所の元（管理フォルダ、または読み込むフォルダ）。pattern：VIDEO_PRESETS の名前（なければ設定のもの）"""
    c = c or managed_conf()
    pattern = VIDEO_PRESETS.get(pattern or c.get('video_pattern'), '')
    if not pattern or not (tg or {}).get('title'):
        return None
    t = {'path': path, **{k: tg.get(k) or '' for k in ('title', 'artist', 'albumartist', 'album', 'year', 'genre')}}
    if not t['artist']:
        t['artist'] = t['albumartist']
    opts = {'disc': 'never', 'replace': name_rule()[1].get('replace', 'fullwidth')}
    return os.path.join(vdir, *organize.render(pattern, t, opts)) + os.path.splitext(path)[1]


def name_rule():
    pattern = lib.get_setting('organize_pattern', organize.PRESETS['artist_album'])
    opts = lib.get_setting('organize_opts') or organize.detect(lib.all())
    return pattern, opts


def in_managed(path, c=None):
    c = c or managed_conf()
    if not c['dir'] or c.get('missing'):
        return False
    return os.path.normcase(os.path.abspath(path)).startswith(os.path.normcase(os.path.abspath(c['dir'])).rstrip('\\/') + os.sep)


def _under(path, root):
    return bool(root) and os.path.normcase(os.path.abspath(path)).startswith(os.path.normcase(os.path.abspath(root)).rstrip('\\/') + os.sep)


def relink_video(old_id, new_id):
    """動画の id（場所から作る）が変わったとき、手で決めた曲との結び付け・いちばんの MV を付け替える"""
    links = dict(lib.get_setting('video_links') or {})
    if old_id in links:
        links[new_id] = links.pop(old_id)
        lib.set_setting('video_links', links)
    prim = dict(lib.get_setting('video_primary') or {})
    if old_id in prim.values():
        lib.set_setting('video_primary', {k: (new_id if x == old_id else x) for k, x in prim.items()})


def move_video(src, dst):
    """動画を動かして、結び付けを付け替え、空になったフォルダを片付ける"""
    import videos
    organize.move(src, dst)
    relink_video(videos.vid(src), videos.vid(dst))
    lib._trash_empty_parents(os.path.dirname(src))


def free_name(dst, taken=None):
    """同じ名前のファイルがあれば「名前 (2)」にする"""
    base, ext = os.path.splitext(dst)
    n = 2
    while os.path.exists(dst) or (taken is not None and os.path.normcase(dst) in taken):
        dst, n = f'{base} ({n}){ext}', n + 1
    return dst


def log_video_moves(moves, auto):
    """動画の移動も「元に戻す」の記録（organize_undo）に入れる。auto のときは、手で整理した記録を消さない"""
    if not moves:
        return
    old = lib.get_setting('organize_undo')
    if auto and old:
        if not old.get('auto'):
            return
        old = {**old, 'videos': (old.get('videos') or []) + moves}
        lib.set_setting('organize_undo', old)
        return
    lib.set_setting('organize_undo', {'at': time.time(), 'moves': [], 'images': [], 'videos': moves, 'auto': auto})


def video_auto_root(path, c=None):
    """タグを直したとき、この動画を付け直すなら置く場所の元。付け直さないなら None。
    動画の管理フォルダ（設定でオンのとき）か、「タグを直したら付け直す」を選んだ読み込むフォルダ"""
    c = c or managed_conf()
    vdir = c['video_dir']
    if vdir and not c.get('missing_video') and _under(path, vdir):
        return vdir if c['video_auto'] else None
    if in_managed(path, c):
        return None   # 曲の管理フォルダの中は、そちらの設定に従う
    root = organize.find_root(path, lib.folders())
    return root if root and os.path.normcase(root) in auto_folders() else None


def video_rename(v):
    """MV の自動の付け直し（タグを保存したあと）。→ 新しい場所か None"""
    c = managed_conf()
    root = video_auto_root(v['path'], c)
    if not root:
        return None
    import videos
    dst = video_target(v['path'], videos.read_tags(v['path']), root, c)
    if not dst or os.path.normcase(dst) == os.path.normcase(v['path']):
        return None
    dst = free_name(dst)
    if len(dst) > organize.MAX_PATH:
        raise ApiError(400, '場所の文字数が長すぎます')
    move_video(v['path'], dst)
    log_video_moves([{'from': v['path'], 'to': dst}], auto=True)
    videos.forget()
    return dst


def video_plan(ids, pattern):
    """「ファイル名の整理」の MV 版。→ (動かすもの [{id, from, to}], 作れなかったもの, 曲名のタグがなくて飛ばす数)"""
    import videos
    if pattern not in VIDEO_PRESETS or not VIDEO_PRESETS[pattern]:
        raise ApiError(400, '並べ方を選んでください')
    c = managed_conf()
    roots = lib.folders()
    want = set(ids) if ids is not None else None
    items, errors, skipped, taken = [], [], 0, set()
    for v in videos.find(lib, 0):
        if want is not None and v['id'] not in want:
            continue
        root = organize.find_root(v['path'], roots)
        if not root:
            continue
        if not v.get('taggable'):
            skipped += 1
            continue
        dst = video_target(v['path'], v.get('tags') or {}, root, c, pattern)
        if not dst:
            skipped += 1
            continue
        if os.path.normcase(dst) == os.path.normcase(v['path']):
            continue
        dst = free_name(dst, taken)
        if os.path.normcase(dst) == os.path.normcase(v['path']):
            continue
        if len(dst) > organize.MAX_PATH:
            errors.append({'id': v['id'], 'from': v['path'], 'error': '場所の文字数が長すぎます'})
            continue
        taken.add(os.path.normcase(dst))
        items.append({'id': v['id'], 'from': v['path'], 'to': dst})
    return items, errors, skipped


def auto_folders():
    """タグを直したら付け直す、と選んだ読み込むフォルダ（今も読み込むフォルダにあるものだけ。normcase した形）"""
    want = {os.path.normcase(os.path.abspath(f)) for f in (lib.get_setting('auto_rename_folders', []) or [])}
    return {os.path.normcase(os.path.abspath(f)) for f in lib.folders()} & want


def managed_rename(tracks):
    """自動の付け直し（タグを保存したあと）。管理フォルダ（設定でオンのとき）と、
    「タグを直したら付け直す」を選んだ読み込むフォルダの曲。→ (新しい曲の情報, できなかったもの)"""
    c = managed_conf()
    autos = auto_folders()
    if not c['auto'] and not autos:
        return [], []
    tracks = [t for t in tracks if t]
    ts = [t for t in tracks if in_managed(t['path'], c)] if c['auto'] else []
    roots = lib.folders()
    # 管理フォルダの中の曲は管理フォルダの設定に従う（読み込むフォルダのチェックでは動かさない）
    fs = [t for t in tracks if not in_managed(t['path'], c)
          and os.path.normcase(organize.find_root(t['path'], roots) or '') in autos] if autos else []
    if not (ts or fs) or lib.status['scanning'] or jobs.state['running']:
        return [], []
    pattern, opts = name_rule()
    items, errors = organize.plan(ts, [c['dir']], pattern, opts) if ts else ([], [])
    if fs:
        i2, e2 = organize.plan(fs, roots, pattern, opts)
        items, errors = items + i2, errors + e2
    if not items:
        return [], [f'{os.path.basename(e["from"])}: {e["error"]}' for e in errors]
    moved, failed = apply_moves(items, auto=True)
    return [lib.get(i) for i in moved], failed + [f'{os.path.basename(e["from"])}: {e["error"]}' for e in errors]


def import_plan(paths, kind=None):
    c = managed_conf()
    import importer
    pattern, opts = name_rule()
    if kind and kind != 'music':
        # ポッドキャスト・ASMR など：その種類の取り込み先へ、落としたフォルダの形のまま
        kdir = c['kind_dirs'].get(kind) if kind not in c['missing_kinds'] else None
        if kdir:
            p = importer.plan_keep(paths, kdir, [t['path'] for t in lib.all()])
        else:
            files, _ = importer.collect(paths)
            p = {'items': [], 'images': [], 'skipped': [{'from': f, 'reason': f'{library.KINDS.get(kind, kind)}の取り込み先が決まっていません'} for f in files],
                 'errors': [], 'found': len(files), 'no_dest': len(files), 'no_video_dest': 0}
        p['bytes'] = sum(i['size'] for i in p['items']) + sum(os.path.getsize(im['from']) for im in p['images'])
        p['free'] = jobs.free_space(kdir) if kdir and p['items'] else 0
        p['dest'], p['video_dest'], p['pattern'], p['kind'], p['keep'] = kdir or '', '', '', kind, True
        return p
    mdir = c['dir'] if c['dir'] and not c.get('missing') else None
    vdir = c['video_dir'] if c['video_dir'] and not c.get('missing_video') else None
    import videos
    p = importer.plan(paths, mdir, pattern, opts, [t['path'] for t in lib.all()], lib.folders(), vdir,
                      lambda f: video_target(f, videos.read_tags(f), vdir, c))
    p['bytes'] = sum(i['size'] for i in p['items']) + sum(os.path.getsize(im['from']) for im in p['images'])
    # 空き：曲と動画で別のドライブのこともあるので、行き先ごとに見る
    need = {}
    for i in p['items'] + p['images']:
        d = vdir if i.get('video') else mdir
        need[d] = need.get(d, 0) + (i.get('size') or os.path.getsize(i['from']))
    p['free'] = min([jobs.free_space(d) - n + p['bytes'] for d, n in need.items()] or [0])
    p['dest'] = mdir or ''
    p['video_dest'] = vdir or ''
    p['pattern'] = pattern
    return p


def import_start(paths, kind=None):
    if jobs.state['running']:
        raise ApiError(409, 'ほかのコピーが終わってからにしてください')
    p = import_plan(paths, kind)
    if not p['items']:
        raise ApiError(400, '取り込む曲がありません')
    if p['bytes'] > p['free']:
        raise ApiError(400, '取り込み先の空きが足りません')
    items, images = p['items'], p['images']

    def run(job):
        done = nvid = 0
        for it in items + images:
            job['current'] = it['from']
            try:
                jobs.copy_file(it['from'], it['to'], job)
                done += 'size' in it and not it.get('video')
                nvid += bool(it.get('video'))
            except jobs.Cancelled:
                raise
            except OSError as e:
                job['errors'].append(f'{os.path.basename(it["from"])}: {e}')
            job['done'] += 1
        lib.scan()   # 取り込んだ曲を一覧へ
        return {'imported': done, 'videos': nvid, 'dest': p['dest']}

    jobs.start('import', '取り込み', len(items) + len(images), p['bytes'], run)
    return jobs.public()


DRAG_DIR = os.path.join(DATA, 'dragout')


def _safe_name(s):
    s = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', s).strip().rstrip('. ')
    return s[:120]


def album_out_folder(name, artist, files):
    """アルバムを外へ出すときのフォルダ。
    ① 曲の入っているフォルダに、そのアルバムの曲しかなければ、そのフォルダをそのまま（ジャケット画像なども一緒に）
    ② ほかの曲と同じフォルダなら、アルバム名のフォルダを data/dragout に作り、ハードリンクで曲を並べる
       （ハードリンクは場所を取らず、元のファイルには触らない）
    作れないとき（名前がない・別のドライブ）は None → 曲のファイルをそのまま渡す"""
    if not files:
        return None
    want = {os.path.normcase(os.path.abspath(p)) for p in files}
    try:
        common = os.path.commonpath([os.path.dirname(p) for p in files])
    except ValueError:   # ドライブがまたがっている
        common = None
    roots = {os.path.normcase(os.path.abspath(r)) for r in lib.folders()}
    if common and os.path.dirname(common) != common:
        nc = os.path.normcase(os.path.abspath(common))
        # ライブラリのフォルダそのものやその上は出さない（全部の曲になってしまう）
        if not any(nc == r or r.startswith(nc + os.sep) for r in roots):
            import tags
            import videos
            clean = True
            for dp, _dn, fn in os.walk(common):
                for f in fn:
                    p = os.path.join(dp, f)
                    if os.path.splitext(f)[1].lower() not in tags.EXTS:
                        continue
                    if os.path.normcase(os.path.abspath(p)) in want:
                        continue
                    if f.lower().endswith('.mp4') and videos.is_video_file(p):
                        continue   # ミュージックビデオは一緒でよい
                    clean = False
                    break
                if not clean:
                    break
            if clean:
                return common
    # ② ハードリンクでまとめる
    folder = _safe_name(name)
    if not folder:
        return None
    os.makedirs(DRAG_DIR, exist_ok=True)
    import shutil
    for d in os.listdir(DRAG_DIR):   # 前のぶん（1日たったもの。コピーの途中かもしれないので、すぐには消さない）
        p = os.path.join(DRAG_DIR, d)
        try:
            if time.time() - os.path.getmtime(p) > 86400:
                shutil.rmtree(p, ignore_errors=True)
        except OSError:
            pass
    base = os.path.join(DRAG_DIR, f'{time.time():.6f}'.replace('.', ''))
    dest = os.path.join(base, folder)
    try:
        os.makedirs(dest)
        for p in files:
            rel = os.path.relpath(p, common) if common else os.path.basename(p)
            if rel.startswith('..'):
                rel = os.path.basename(p)
            q = os.path.join(dest, rel)
            os.makedirs(os.path.dirname(q), exist_ok=True)
            n = 2
            while os.path.exists(q):
                s, e = os.path.splitext(os.path.join(dest, rel))
                q, n = f'{s} ({n}){e}', n + 1
            os.link(p, q)
        return dest
    except OSError as e:
        print('アルバムのフォルダを作れませんでした:', e)
        shutil.rmtree(base, ignore_errors=True)
        return None


# ---------- エクスプローラーから開く（「プログラムから開く」・右クリックの「Kanade で再生」「Kanade で次に再生」） ----------
# ライブラリの外の曲は、マイナスの番号で一時的に流す（ライブラリには入れない。アプリを閉じれば消える）
OPEN_EXTS = {'.mp3', '.flac', '.m4a', '.ogg', '.oga', '.opus', '.wav'}   # 動画（.mp4）は登録しない
EXT = {}
EXT_BY_PATH = {}
OPEN = {'queue': [], 'last': 0.0, 'lock': threading.Lock()}
OPEN_DIR_LIMIT = 3000   # フォルダを開いたときに入れる曲の数の上限


def ext_track(path):
    key = os.path.normcase(path)
    mid = EXT_BY_PATH.get(key)
    if mid is None:
        mid = EXT_BY_PATH[key] = -(len(EXT_BY_PATH) + 1)
    st = os.stat(path)
    old = EXT.get(mid)
    if old and old['mtime'] == st.st_mtime:
        return old
    info = tags.read(path)
    d = {c: (library._to_int(info.get(c)) if c in library.INT_COLS else info.get(c)) for c in library.COLS}
    d.update({c: None for c in library.USER_COLS})
    d.update(id=mid, path=path, mtime=st.st_mtime, size=st.st_size, added=None, play_count=0, last_played=None, labels=[],
             folder_cover=0, fc_mtime=0, format=os.path.splitext(path)[1].lstrip('.').lower(), file=os.path.basename(path),
             kind='music', kind_auto=['music', 'default', ''], outside=1)
    if not d.get('title'):
        d['title'] = os.path.splitext(os.path.basename(path))[0]
    EXT[mid] = d
    return d


def open_files(paths, mode='open'):
    """エクスプローラーから開かれた曲。mode：open（今すぐ再生）・next（次に再生）。
    エクスプローラーは選んだファイルごとに別々にアプリを起動するので、2 秒以内に続いて来た「再生」は、さっきの曲のうしろに続ける"""
    is_song = lambda p: os.path.splitext(p)[1].lower() in tags.EXTS   # noqa: E731
    paths = [os.path.abspath(p) for p in paths if os.path.isdir(p) or (os.path.isfile(p) and is_song(p))]
    if not paths:
        return {'ok': False, 'error': '曲のファイルではありません'}
    ids, ext = [], []
    by_dir = {}

    def track_of(p):
        d = os.path.dirname(p)
        if d not in by_dir:
            by_dir[d] = {os.path.normcase(t['path']): t for t in lib.by_dir(d)}
        t = by_dir[d].get(os.path.normcase(p))
        if not t:
            try:
                t = ext_track(p)
            except Exception as e:
                print('曲を読めませんでした:', p, e)
                return None
            ext.append(t)
        return t

    for p in paths:
        if not os.path.isdir(p):
            t = track_of(p)
            if t:
                ids.append(t['id'])
            continue
        # フォルダ：中のフォルダの分も。フォルダごとに、ディスク・曲番号・名前の順
        got = []
        for d, subs, files in os.walk(p):
            subs.sort(key=lambda s: s.lower())
            for n in sorted(files, key=lambda s: s.lower()):
                if is_song(n) and len(got) < OPEN_DIR_LIMIT:
                    t = track_of(os.path.join(d, n))
                    if t:
                        got.append(t)
        got.sort(key=lambda t: (os.path.normcase(os.path.dirname(t['path'])), t.get('disc') or 0, t.get('track') or 0,
                                os.path.basename(t['path']).lower()))
        ids += [t['id'] for t in got]
    if not ids:
        return {'ok': False, 'error': '曲を読めませんでした'}
    with OPEN['lock']:
        now = time.time()
        follow = mode == 'open' and now - OPEN['last'] < 2
        if mode == 'open':
            OPEN['last'] = now
        OPEN['queue'].append({'mode': mode, 'ids': ids, 'ext': ext, 'follow': follow})
    EVENTS.publish('open-files', {}, to='main')
    if hooks['focus'] and mode == 'open' and not follow:
        hooks['focus']()
    return {'ok': True, 'count': len(ids)}


def filereg_conf():
    import filereg
    return filereg.FileReg('Kanade', 'Kanade.Audio', 'Kanade の曲', os.path.join(STATIC, 'icon.ico'),
                           filereg.launch_command(ROOT, BASE, 'Kanade.exe'), OPEN_EXTS,
                           [('play', 'Kanade で再生', 'open'), ('next', 'Kanade で次に再生', 'next')],
                           folder_verbs=[('play', 'Kanade で再生', 'open'), ('next', 'Kanade で次に再生', 'next')])


def filereg_refresh():
    """前の版の形で登録してあれば、起動したときに今の形へ直す（フォルダを動かしたときは触らない）"""
    try:
        fr = filereg_conf()
        st = fr.status()
        if st['registered'] and st['old'] and not st['moved']:
            fr.register()
    except Exception as e:
        print('エクスプローラーの登録を直せませんでした:', e)


def remote_command(cmd, arg=None):
    """ミニプレイヤー・タスクバーのボタンから本体の画面へ"""
    if cmd not in REMOTE_CMDS:
        raise ApiError(400, '知らない操作です')
    if cmd == 'open_main':
        if hooks['mini']:
            hooks['mini'](False)
        if hooks['focus']:
            hooks['focus']()
        return
    # 鳴らしている 1 つの画面だけへ（アプリのウィンドウとブラウザの両方で開いていても、片方だけが動くように）
    EVENTS.publish('cmd', {'cmd': cmd, 'arg': arg}, to='main', cid=EVENTS.controller() or None)

# 外のサイトで探す（右クリックの「YouTube で探す」など）。ここに無いところは開かない
SEARCH_SITES = {
    'youtube': 'https://www.youtube.com/results?search_query={q}',
    'niconico': 'https://www.nicovideo.jp/search/{q}',
    'seiga': 'https://seiga.nicovideo.jp/search/{q}',
    'google': 'https://www.google.com/search?q={q}',
    'googleimg': 'https://www.google.com/search?tbm=isch&q={q}',
    'amazon': 'https://www.amazon.co.jp/s?k={q}&i=popular',   # ミュージックの売り場で
}


def alias_marks():
    m = lib.get_setting('alias_marks') or {}
    return {'ignored': list(m.get('ignored') or []), 'dismissed': list(m.get('dismissed') or [])}


def alias_groups(raw):
    """名義のまとまりをそろえる。1 つのまとまり＝{display: 代表名（複数可）, name: 名前（本名など）, aliases: 名義,
    units: 参加しているユニット・合作の名前（片方向：その人で探すと出るが、ユニット名で探してもその人のほかの曲は出ない）}。
    前の形（{まとめる名前: [名義, …]}）は、まとめる名前を name にして読む"""
    if isinstance(raw, dict):
        raw = [{'name': k, 'aliases': v} for k, v in raw.items()]
    out = []

    def names(v):
        if isinstance(v, str):
            v = [v]
        if not isinstance(v, list):
            return []
        return list(dict.fromkeys(str(x).strip()[:200] for x in v if str(x or '').strip()))
    for g in raw if isinstance(raw, list) else []:
        if not isinstance(g, dict):
            continue
        name = str(g.get('name') or '').strip()[:200]
        display = names(g.get('display'))
        seen = {name.casefold()} | {d.casefold() for d in display}
        aliases = [a for a in names(g.get('aliases')) if a.casefold() not in seen]
        seen |= {a.casefold() for a in aliases}
        units = [u for u in names(g.get('units')) if u.casefold() not in seen]
        ident = {x.casefold() for x in [name, *display, *aliases] if x}
        if len(ident) >= 2 or (ident and units):
            out.append({'display': display, 'name': name, 'aliases': aliases, 'units': units})
    return out


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def pick_folder():
    """Windows のフォルダ選択ダイアログ"""
    result = {}

    def run():
        import tkinter
        from tkinter import filedialog
        root = tkinter.Tk()
        root.withdraw()
        root.attributes('-topmost', True)
        result['path'] = filedialog.askdirectory(title='音楽のフォルダを選ぶ', mustexist=True)
        root.destroy()

    t = threading.Thread(target=run)
    t.start()
    t.join()
    p = result.get('path')
    return os.path.normpath(p) if p else None


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        pass

    # ---------- 共通 ----------

    def _send(self, status, body=b'', ctype='application/json; charset=utf-8', headers=None):
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('X-Content-Type-Options', 'nosniff')
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def _json(self, obj, status=200):
        self._send(status, json.dumps(obj, ensure_ascii=False).encode('utf-8'))

    def _body(self, limit=30):
        n = int(self.headers.get('Content-Length') or 0)
        if n > limit * 1024 * 1024:
            raise ApiError(413, '送る内容が大きすぎます')
        raw = self.rfile.read(n) if n else b''
        return json.loads(raw.decode('utf-8')) if raw else {}

    def _check(self, write):
        # DNS リバインディングと、ほかのサイトからの書き換えを防ぐ
        if self.headers.get('Host') not in ALLOWED_HOSTS:
            raise ApiError(403, 'forbidden')
        if write:
            origin = self.headers.get('Origin')
            if self.headers.get('X-MP') != '1' or (origin and origin.split('//', 1)[-1] not in ALLOWED_HOSTS):
                raise ApiError(403, 'forbidden')

    def _dispatch(self, write):
        try:
            self._check(write)
            url = urlparse(self.path)
            route = self.route_post if write else self.route_get
            route(url.path, parse_qs(url.query))
        except ApiError as e:
            self._json({'error': str(e)}, e.status)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as e:
            import traceback
            traceback.print_exc()
            try:
                self._json({'error': f'{type(e).__name__}: {e}'}, 500)
            except Exception:
                pass

    def do_GET(self):
        self._dispatch(False)

    def do_HEAD(self):
        self._dispatch(False)

    def do_POST(self):
        self._dispatch(True)

    def convert_start(self, body):
        import converter
        plan = convert_plan(body)
        if not plan['items']:
            raise ApiError(400, '変換できる曲がありません')
        fmt, opts = plan['fmt'], plan['opts']
        items, missing = [], []
        for it in plan['items']:
            if it.get('skip'):
                continue
            t = lib.get(it['id'])
            src, tag_src = t['path'], None
            if t['format'] in ('m4a', 'mp4'):
                # M4A は画面で読み解いた WAV から（先に /api/convert/pcm へ送ってもらう）
                src, tag_src = conv_pcm_path(t), t['path']
                if not os.path.isfile(src):
                    missing.append(t['id'])
                    continue
            items.append({'src': src, 'dst': it['dst'], 'tag_src': tag_src, 'seconds': t['duration'] or 0,
                          'folder_cover': None if t.get('has_cover') else lib.folder_cover(os.path.dirname(t['path']))})
        if missing:
            raise ApiError(409, 'M4A の読み込みが終わっていません')
        if not items:
            raise ApiError(400, '変換できる曲がありません（同じ形式の曲は飛ばします）')
        lib.set_setting('convert_opts', {'fmt': fmt, 'opts': opts, 'dest_mode': plan['dest_mode'], 'dest': plan['dest']})
        roots = [os.path.normcase(os.path.abspath(r)) for r in lib.folders()]
        in_lib = any(os.path.normcase(os.path.abspath(i['dst'])).startswith(tuple(r + os.sep for r in roots)) for i in items)

        def run(job):
            if WATCH:
                WATCH.pause(3600)
            try:
                r = converter.run(job, items, fmt, {**opts, 'overwrite': bool(body.get('overwrite'))})
            finally:
                if WATCH:
                    WATCH.paused_until = 0
                for i in items:   # 読み解いた M4A の WAV は消す
                    if i.get('tag_src'):
                        try:
                            os.remove(i['src'])
                        except OSError:
                            pass
            if in_lib:
                lib.scan()
            return r
        total = sum(int(i['seconds'] * 1000) for i in items)
        label = f'{converter.FORMATS[fmt]["label"].split("（")[0]} への変換'
        if not jobs.start('convert', label, len(items), total, run):
            raise ApiError(409, 'ほかのコピーや取り込みが動いています。終わってから試してください')
        return self._json({'ok': True, 'count': len(items)})

    def cd_rip(self, body):
        import cdrom
        import ripper
        letter, toc = cd_toc(body.get('drive'))
        meta = clean_cd_meta(body.get('meta') or {})
        dest, pattern, opts = cd_dest(body)
        audio = {t['num']: t for t in toc['tracks'] if t['audio']}
        nums = [int(n) for n in body.get('tracks') or [] if int(n) in audio]
        if not nums:
            raise ApiError(400, '取り込むトラックを選んでください')
        fmt = body.get('format') if body.get('format') in ripper.FORMATS else 'flac'
        paths = ripper.plan_paths(meta, nums, dest, pattern, opts, ripper.FORMATS[fmt][2])
        verify = bool(body.get('verify'))
        # 既定値は設定でだけ変える（取り込みの画面で変えたものは、その CD のあいだだけ）
        cover = None
        url = str(body.get('cover_url') or '')
        if url:
            try:
                cover = suggest.fetch_cover(url)
            except Exception as e:
                print('ジャケットを取れませんでした:', e)
        total_bytes = sum(audio[n]['sectors'] for n in nums) * cdrom.SECTOR * (2 if verify else 1)

        def run(job):
            if WATCH:
                WATCH.pause(3600)   # 書いている途中で読み込まないように（終わったら自分で読み込む）
            try:
                r = ripper.rip(job, letter, toc, meta, nums, paths, verify, cover, fmt=fmt)
            finally:
                if WATCH:
                    WATCH.paused_until = 0
            lib.scan()
            # 取り込みが終わったら CD を取り出す（設定でオンのとき）
            if lib.get_setting('cd_eject_after', False) and not job.get('cancel'):
                try:
                    with cdrom.Drive(letter) as d:
                        d.eject()
                    CD_CACHE.clear()
                    r['ejected'] = True
                except Exception as e:
                    print('取り出せませんでした:', e)
            return r
        if not jobs.start('cd', f'CD の取り込み（{meta.get("album") or letter}）', len(nums), total_bytes, run):
            raise ApiError(409, 'ほかのコピーや取り込みが動いています。終わってから試してください')
        return self._json({'ok': True, 'items': [{'num': n, 'path': p} for n, p in paths.items()]})

    def event_stream(self, who, cid='', app=False):
        """Server-Sent Events：つながっているあいだ、お知らせを流し続ける"""
        import queue
        if who not in ('main', 'mini', 'obs'):   # obs：配信用の「再生中」のページ（/obs）
            raise ApiError(400, 'who は main か mini か obs')
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
        self.send_header('Cache-Control', 'no-cache')
        self.send_header('Connection', 'close')
        self.end_headers()
        self.close_connection = True
        q = EVENTS.subscribe(who, cid, app)
        if who == 'mini':
            EVENTS.publish('mini', {'count': EVENTS.count('mini')}, to='main')
        try:
            if who in ('mini', 'obs') and REMOTE['state']:
                q.put_nowait(('state', remote_state_lean()))
            if who == 'obs' and phone_now():
                q.put_nowait(('phone', phone_now()))
            self.wfile.write(b': hello\n\n')
            self.wfile.flush()
            while True:
                try:
                    ev, data = q.get(timeout=20)
                    msg = f'event: {ev}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n'
                except queue.Empty:
                    msg = ': ping\n\n'   # つながっているかの確かめ
                self.wfile.write(msg.encode('utf-8'))
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
            pass
        finally:
            EVENTS.unsubscribe(q)
            if who == 'mini':
                EVENTS.publish('mini', {'count': EVENTS.count('mini')}, to='main')

    def device_api(self, dev_id, op, body):
        """機械への転送：設定を保存・確かめる（計画）・送る・取り出す"""
        import devices
        dev = next((d for d in devices.list_drives(lib.folders()) if d['id'] == dev_id), None)
        if not dev:
            raise ApiError(404, 'その機械が見つかりません（外されたかもしれません）')
        busy_here = jobs.state['running'] and jobs.state.get('dev') == dev_id
        if op == 'eject':
            if busy_here:
                raise ApiError(409, '転送が終わってから取り出してください')
            if dev['letter']:
                devices.eject(dev['letter'])
            jobs.dequeue(dev=dev_id)   # 順番待ちにあれば外す
            return self._json({'ok': True})
        try:
            c = devices.save_conf(lib, dev_id, body.get('conf') or {}) if op == 'conf' or body.get('conf') else devices.conf(lib, dev_id)
        except ValueError as e:
            raise ApiError(400, str(e))
        if op == 'conf':
            return self._json({'conf': c})
        if op == 'contents':
            return self._json(devices.contents(c, dev))
        if op == 'remove':
            if busy_here or any(q['dev'] == dev_id for q in jobs.queue):
                raise ApiError(409, 'この機械への転送が終わってからにしてください')
            return self._json(devices.remove(c, dev, body.get('ids') or [], body.get('rels') or [], body.get('vids') or []))
        if lib.status['scanning']:
            raise ApiError(409, '読み込みが終わってからにしてください')
        body = {k: body.get(k) for k in ('ids', 'playlists', 'only_add', 'vids')}
        if op == 'plan':
            p = self._device_plan(dev, c, body)
            return self._json({**{k: v for k, v in p.items() if k not in ('copy', 'planned') and not k.startswith('_')},
                               'copy_count': len(p['copy']) - p['video_count'], 'convert_count': sum(1 for i in p['copy'] if i['conv']),
                               'copy_sample': [i['rel'] for i in p['copy'][:30]], 'm3u': [m['name'] for m in p['m3u']],
                               'busy': jobs.state['running'], 'queue_len': len(jobs.queue)})
        label = f"{dev['label'] or dev['letter'] + ':'} へ転送"
        if jobs.state['running'] or jobs.queue:
            # ほかのコピー（ほかの機械への転送など）が動いている：順番待ちに入れて、終わったら続けて送る
            # 中身はそのときに確かめ直す（前の転送で入った曲は飛ばす）
            n = jobs.enqueue(dev_id, label, body)
            if not jobs.state['running']:
                device_queue_next()
            return self._json(jobs.public() | {'queued': n})
        if not device_start(dev, c, body, label):
            n = jobs.enqueue(dev_id, label, body)
            return self._json(jobs.public() | {'queued': n})
        return self._json(jobs.public())

    @staticmethod
    def _device_plan(dev, c, body):
        import devices
        ids = [int(i) for i in body.get('ids') or []]
        try:
            return devices.plan(lib, dev, c, ids, body.get('playlists') or [], allow_delete=not body.get('only_add'),
                                vids=[str(v) for v in body.get('vids') or []])
        except ValueError as e:
            raise ApiError(400, str(e))

    @staticmethod
    def suggest_album(body):
        """アルバムの候補：選んだ曲（CD 1 枚分）の長さから目次を組み立てて GnuDB に聞く。曲ごとの曲名・番号もつける"""
        import cdinfo
        if not lib.get_setting('cd_gnudb', False) or not lib.get_setting('cd_gnudb_email', ''):
            return {'candidates': [], 'off': True, 'errors': []}
        ts = [t for t in (lib.get(int(i)) for i in body.get('ids') or []) if t]
        if len(ts) < 2:
            return {'candidates': [], 'errors': []}
        if len({t.get('disc') or 1 for t in ts}) > 1:
            return {'candidates': [], 'errors': ['GnuDB：CD 1 枚分ずつ選んでください（ディスク番号の違う曲が入っています）']}
        ts.sort(key=lambda t: (t.get('track') or 999, t.get('file') or ''))
        toc = cdinfo.toc_from_lengths([t.get('duration') or 0 for t in ts])
        try:
            cands = cdinfo.gnudb_lookup(toc, lib.get_setting('cd_gnudb_email', ''))
        except Exception as e:
            return {'candidates': [], 'errors': [f'GnuDB：{e}']}
        n = len(ts)
        out = []
        for c in cands:
            per = {}
            for t, ct in zip(ts, c['tracks']):
                f = {'title': ct['title'], 'track': str(ct['num']), 'tracktotal': str(n)}
                if ct.get('artist'):
                    f['artist'] = ct['artist']
                per[t['id']] = {k: v for k, v in f.items() if v}
            out.append({'source': 'gnudb', 'source_label': 'GnuDB（曲の長さで）', 'score': None,
                        'fields': {'album': c['album'], 'albumartist': c['albumartist'], 'year': c['year'], 'genre': c['genre'],
                                   'tracktotal': str(n)},
                        'per_track': per, 'titles': [ct['title'] for ct in c['tracks']], 'thumb': None, 'cover_url': None})
        return {'candidates': out, 'errors': []}

    def labels_api(self, body):
        """ラベル：ids に足す・外す（add/remove）、名前を変える（rename: [旧, 新]）・消す（delete: 名前）、
        ファイルにも書くか（to_file）、全部をファイルに書き出す（export）、一覧（list）"""
        clean = lambda xs: [x for x in (tags.split_labels(';'.join(str(y) for y in xs or [])))]
        if 'to_file' in body:
            lib.set_setting('labels_to_file', bool(body['to_file']))
        if body.get('export'):
            if jobs.state['running']:
                raise ApiError(409, 'ほかのコピーが終わってからにしてください')
            ts = [t for t in lib.all() if t.get('labels')]

            def run(job):
                for t in ts:
                    job['current'] = t['path']
                    try:
                        tags.write_labels(t['path'], t['labels'])
                        lib.refresh(t['path'])
                    except Exception as e:
                        job['errors'].append(f"{os.path.basename(t['path'])}：{e}")
                    job['done'] += 1
                return {'written': len(ts)}
            jobs.start('labels', 'ラベルをファイルに書き出し', len(ts), 0, run)
            return self._json(jobs.public())
        changed = []
        if body.get('rename'):
            old, new = (str(x).strip()[:40] for x in body['rename'][:2])
            if old and new:
                changed = lib.edit_labels(lib.ids_with_label(old), rename={old: new})
        elif body.get('delete'):
            name = str(body['delete'])
            changed = lib.edit_labels(lib.ids_with_label(name), remove=[name])
        elif body.get('ids'):
            changed = lib.edit_labels([int(i) for i in body['ids']], add=clean(body.get('add')), remove=[str(x) for x in body.get('remove') or []])
        errors = []
        if changed and lib.get_setting('labels_to_file', False):
            for i, labels in changed:
                t = lib.get(i)
                try:
                    tags.write_labels(t['path'], labels)
                    lib.refresh(t['path'])
                except Exception as e:
                    errors.append(f"{t['file']}：{e}")
        return self._json({'tracks': [lib.get(i) for i, _ in changed], 'labels': lib.labels_all(),
                           'to_file': bool(lib.get_setting('labels_to_file', False)), 'errors': errors})

    def scrobble_api(self, op, body):
        """設定の「再生の記録」：Last.fm・ListenBrainz とつなぐ・外す・オンオフ・ためた分を送る"""
        try:
            if op == 'lastfm/begin':
                if not body.get('key') or not body.get('secret'):
                    raise ApiError(400, 'API キーと共有シークレットを入れてください')
                url = SCROBBLER.lastfm_begin(body['key'], body['secret'])
                if not os.environ.get('KANADE_NO_BROWSER'):   # 確かめのときは開かない
                    webbrowser.open(url)
                return self._json({**SCROBBLER.public(), 'url': url})
            if op == 'lastfm/finish':
                SCROBBLER.lastfm_finish()
            elif op == 'lastfm/unlink':
                SCROBBLER.lastfm_unlink()
            elif op == 'listenbrainz/link':
                SCROBBLER.listenbrainz_link(str(body.get('token') or ''))
            elif op == 'listenbrainz/unlink':
                SCROBBLER.listenbrainz_unlink()
            elif op == 'toggle':
                c = SCROBBLER.conf()
                if body.get('service') in ('lastfm', 'listenbrainz'):
                    c[body['service']]['on'] = bool(body.get('on'))
                    SCROBBLER.save(c)
            elif op == 'flush':
                sent = SCROBBLER.flush() or 0   # 送ってから、残りの数を返す
                return self._json({**SCROBBLER.public(), 'sent': sent})
            else:
                raise ApiError(404, 'ありません')
        except RuntimeError as e:
            raise ApiError(400, str(e))
        return self._json(SCROBBLER.public())

    def _track(self, tid):
        if int(tid) < 0:   # エクスプローラーから開いた、ライブラリの外の曲
            t = EXT.get(int(tid))
            if not t:
                raise ApiError(404, '曲が見つかりません')
            return t
        t = lib.get(int(tid))
        if not t:
            raise ApiError(404, '曲が見つかりません')
        return t

    # ---------- GET ----------

    def route_get(self, path, q):
        if path == '/' or path.startswith('/static/'):
            return self.static('index.html' if path == '/' else path[len('/static/'):])
        if path == '/obs':   # 配信用の「再生中」（OBS のブラウザソースに URL を貼る）
            return self.static('obs.html')
        if path == '/obs-audio':   # 配信に音を入れる（OBS のブラウザソースで、Kanade と同じ曲・同じ位置を鳴らす）
            return self.static('obs-audio.html')
        if path == '/api/tracks':
            return self._json({'tracks': lib.all()})
        if path == '/api/listening-summary':
            try:
                start = float((q.get('from') or [''])[0])
                end = float((q.get('to') or [''])[0])
            except ValueError:
                raise ApiError(400, '期間が正しくありません')
            if end <= start or end - start > 366 * 86400:
                raise ApiError(400, '期間は1年以内にしてください')
            return self._json(lib.listening_summary(start, end))
        if path == '/api/filereg':
            return self._json(filereg_conf().status())
        if path == '/api/status':
            return self._json(lib.status)
        if path == '/api/events':
            return self.event_stream((q.get('who') or ['main'])[0], (q.get('cid') or [''])[0][:40], (q.get('app') or ['0'])[0] == '1')
        if path == '/api/remote/state':
            return self._json(remote_state_lean())
        if path == '/api/settings':
            return self._json({'folders': lib.folders(), **lib.excludes(),
                               'offline': [f for f in lib.folders() if not os.path.isdir(f)],
                               'auto_folders': lib.get_setting('auto_rename_folders', []) or [],
                               'hidden_files': lib.get_setting('hidden_files', []),
                               'folder_kinds': lib.get_setting('folder_kinds', {}) or {}, 'kinds': library.KINDS,
                               'resume_kinds': resume_kinds(), 'hidden_kinds': hidden_kinds(),
                               'artist_aliases': alias_groups(lib.get_setting('artist_aliases', [])),
                               'alias_marks': alias_marks()})
        if path == '/api/hidden':
            return self._json({'tracks': lib.hidden_tracks()})
        if path == '/api/acoustid/status':
            fpcalc = str(lib.get_setting('fpcalc_path', '') or '').strip() or shutil.which('fpcalc') or ''
            return self._json({'fpcalc': fpcalc if fpcalc and os.path.isfile(fpcalc) else '',
                               'has_app_key': bool(lib.get_setting('acoustid_app_key', '')),
                               'has_user_key': bool(lib.get_setting('acoustid_user_key', ''))})
        if path == '/api/replaygain/status':
            configured = str(lib.get_setting('rsgain_path', '') or '').strip()
            executable = configured if configured and os.path.isfile(configured) else shutil.which(configured or 'rsgain')
            return self._json({'path': configured, 'available': bool(executable), 'executable': executable or ''})
        m = re.fullmatch(r'/audio/(-?\d+)', path)
        if m:
            return self.audio(self._track(m.group(1)))
        m = re.fullmatch(r'/(cover|thumb)/(-?\d+)', path)
        if m:
            src = (q.get('src') or ['auto'])[0]
            return self.art(self._track(m.group(2)), src, small=m.group(1) == 'thumb')
        if path == '/api/playlists':
            return self._json({'playlists': lib.playlists()})
        if path == '/api/cleanup':
            return self._json({'problems': lib.problems, 'auto_clean': lib.get_setting('auto_clean', False)})
        if path == '/api/organize':
            saved = lib.get_setting('organize_opts')
            detected = organize.detect(lib.all())
            undo = lib.get_setting('organize_undo')
            return self._json({'presets': organize.PRESETS,
                               'pattern': lib.get_setting('organize_pattern', organize.PRESETS['artist_album']),
                               'opts': saved or detected, 'detected': detected, 'saved': bool(saved),
                               'undo': {'at': undo['at'], 'count': len(undo['moves']) + len(undo.get('videos') or []),
                                        'videos': len(undo.get('videos') or [])} if undo else None,
                               'video_pattern': managed_conf().get('video_pattern') or 'artist_title',
                               'copy_dest': lib.get_setting('organize_copy_dest', '')})
        if path == '/api/backup':
            return self._json({**backup_conf(), 'last': lib.get_setting('last_backup'), 'state': BK_AUTO['msg']})
        if path == '/api/job':
            return self._json(jobs.public())
        if path == '/api/cd':
            return self._json(cd_status())
        if path == '/api/uninstall':
            import uninstall
            return self._json({**uninstall.plan(library_dirs()), 'app': bool(hooks['quit'])})
        if path == '/api/scrobble':
            return self._json(SCROBBLER.public())
        if path == '/api/lan-remote':
            return self._json(LAN_REMOTE.status())
        if path == '/api/dlna-log':
            return self._json({'log': DLNA_LOG})
        if path == '/api/phone':
            return self._json({'phone': phone_now()})
        if path == '/api/btsink':
            import btsink
            c = LAN_REMOTE.conf()
            send = f"http://{c['host']}:{c['port']}/r/phone?k={c['token']}" if c['on'] and c['host'] and c['token'] else ''
            return self._json({**btsink.SINK.status(), 'phone': phone_now(), 'phone_url': send,
                               'lan_on': bool(c['on']), 'lan_running': LAN_REMOTE.server is not None})
        if path == '/api/devices':
            # つながっている USB メモリ・SD カード・音楽プレイヤーなど（とそれぞれの転送の設定）
            import devices
            ds = devices.list_drives(lib.folders())
            return self._json({'devices': [{**d, 'conf': devices.conf(lib, d['id'])} for d in ds], 'waiting': devices.mtp_waiting(),
                               'presets': organize.PRESETS})
        if path == '/api/port':
            return self._json({'port': PORT, 'next': portconf.read(), 'default': portconf.DEFAULT})
        if path == '/api/ui-state':
            # ポートを変える前に控えた画面の設定（色・タブなど。ブラウザの保存場所はポートごとに分かれるため）
            try:
                with open(os.path.join(DATA, 'ui_state.json'), encoding='utf-8') as f:
                    return self._json(json.load(f))
            except (OSError, ValueError):
                return self._json({})
        if path == '/api/tray':   # ✕ で閉じたらタスクトレイにしまう
            return self._json({'close': bool(lib.get_setting('tray_close', True))})
        if path == '/api/autostart':
            import autostart
            return self._json({**autostart.status(), 'minimized': bool(lib.get_setting('autostart_minimized', False))})
        if path == '/api/app-info':
            # アプリのウィンドウで開いているか（外へのドラッグ・クリップボードが使えるか）
            from version import VERSION
            return self._json({'app': bool(hooks['drag_files']), 'version': VERSION, 'data': DATA})
        if path == '/api/mcp/status':
            import mcp_setup
            return self._json(mcp_setup.status())
        if path == '/api/mcp/http':
            return self._json(MCP_HTTP.status())
        if path == '/api/managed':
            return self._json({**managed_conf(), 'pattern': name_rule()[0]})
        if path == '/api/ai/proposals':
            items = ai_load()
            if q.get('status'):
                items = [p for p in items if p['status'] == q['status'][0]]
            return self._json({'proposals': items[::-1]})
        m = re.fullmatch(r'/api/tracks/(\d+)/tags', path)
        if m:
            # 1 曲のタグ全部（基本＋詳細）。AI 用（MCP の get_tracks）
            t = self._track(m.group(1))
            return self._json({'id': t['id'], 'path': t['path'], 'format': t['format'], 'duration': t['duration'],
                               'tags': ai_current_tags(t)})
        if path == '/api/convert/opts':
            folders = lib.folders()
            return self._json(lib.get_setting('convert_opts') or {'fmt': 'mp3', 'opts': {'kbps': 256}, 'dest_mode': 'same', 'dest': ''})
        if path == '/api/videos':
            import videos
            vs = videos.apply_links(videos.find(lib, 0 if q.get('fresh') else 30), lib.get_setting('video_links') or {})
            prim = lib.get_setting('video_primary') or {}   # 曲 → いちばんの MV（1つの曲に MV がいくつかあるとき）
            for v in vs:
                v['primary'] = bool(v.get('track_id')) and prim.get(str(v['track_id'])) == v['id']
            return self._json({'videos': vs})
        m = re.fullmatch(r'/video-cover/([0-9a-f]{16})', path)
        if m:
            # ミュージックビデオのタグのジャケット（一覧のサムネイル）
            import videos
            v = next((x for x in videos.find(lib) if x['id'] == m.group(1)), None)
            c = None
            if v and v['taggable']:
                try:
                    c = tags.read_cover(v['path'])
                except Exception:
                    c = None
            if not c:
                raise ApiError(404, 'ジャケットがありません')
            data, mime = c
            self.send_response(200)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-cache')
            self.end_headers()
            self.wfile.write(data)
            return
        m = re.fullmatch(r'/video/([0-9a-f]{16})', path)
        if m:
            import videos
            v = next((x for x in videos.find(lib) if x['id'] == m.group(1)), None)
            if not v:
                raise ApiError(404, '動画が見つかりません')
            return self.audio({'path': v['path'], 'format': v['format']})
        if path == '/api/cast/devices':
            return self._json({'devices': discover_all()})
        if path == '/api/cast/status':
            return self._json(CAST.status())
        if path == '/api/cast/members':
            return self._json({'members': CAST.members()})
        m = re.fullmatch(r'/api/related/(\d+)', path)   # 再生中の「おすすめ」
        if m:
            return self._json({'together': lib.related(int(m.group(1)))})
        m = re.fullmatch(r'/api/tracks/(-?\d+)/info', path)
        if m:
            t = self._track(m.group(1))
            if not os.path.isfile(t['path']):
                raise ApiError(404, 'ファイルが見つかりません')
            st = os.stat(t['path'])
            # 曲と同じ名前の .lrc（歌詞のファイル）もあれば読む
            lrc, lrc_path = None, os.path.splitext(t['path'])[0] + '.lrc'
            if os.path.isfile(lrc_path):
                raw = open(lrc_path, 'rb').read()
                for enc in ('utf-8-sig', 'cp932'):
                    try:
                        lrc = raw.decode(enc)
                        break
                    except UnicodeDecodeError:
                        continue
            return self._json({'lrc': lrc, 'extra': tags.read_extra(t['path']), 'audio': tags.audio_info(t['path']),
                               'pictures': tags.list_pictures(t['path']),
                               'file': {'size': st.st_size, 'created': st.st_ctime, 'modified': st.st_mtime}})
        m = re.fullmatch(r'/api/tracks/(-?\d+)/lyrics-online', path)
        if m:
            return self._json(LYRICS.lookup(self._track(m.group(1))))
        m = re.fullmatch(r'/api/tracks/(\d+)/picture/(\d+)', path)
        if m:
            t = self._track(m.group(1))
            p = tags.get_picture(t['path'], int(m.group(2)))
            if not p:
                raise ApiError(404, '画像がありません')
            return self._send(200, p['data'], p['mime'], {'Cache-Control': 'no-cache'})
        m = re.fullmatch(r'/api/suggest/(\d+)', path)
        if m:
            t = self._track(m.group(1))
            return self._json(suggest.suggest(t, lib.by_dir(os.path.dirname(t['path'])), lib.folders(),
                                              lib.get_setting('discogs_token', '')))
        raise ApiError(404, 'not found')

    def static(self, rel):
        full = os.path.normpath(os.path.join(STATIC, rel))
        if not full.startswith(STATIC + os.sep) or not os.path.isfile(full):
            raise ApiError(404, 'not found')
        ctype = mimetypes.guess_type(full)[0] or 'application/octet-stream'
        if ctype.startswith('text/') or ctype.endswith('javascript'):
            ctype += '; charset=utf-8'
        with open(full, 'rb') as f:
            self._send(200, f.read(), ctype, {'Cache-Control': 'no-cache'})

    def audio(self, t):
        path = t['path']
        if not os.path.isfile(path):
            raise ApiError(404, 'ファイルが見つかりません')
        size = os.path.getsize(path)
        import videos
        ctype = AUDIO_TYPES.get(t['format']) or videos.VIDEO_TYPES.get(t['format'], 'application/octet-stream')
        start, end = 0, size - 1
        rng = self.headers.get('Range')
        status = 200
        if rng:
            m = re.fullmatch(r'bytes=(\d*)-(\d*)', rng.strip())
            if not m or (not m.group(1) and not m.group(2)):
                return self._send(416, headers={'Content-Range': f'bytes */{size}'})
            if m.group(1):
                start = int(m.group(1))
                if m.group(2):
                    end = min(int(m.group(2)), size - 1)
            else:
                start = max(0, size - int(m.group(2)))
            if start > end:
                return self._send(416, headers={'Content-Range': f'bytes */{size}'})
            status = 206
        length = end - start + 1
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Content-Length', str(length))
        if status == 206:
            self.send_header('Content-Range', f'bytes {start}-{end}/{size}')
        self.end_headers()
        if self.command == 'HEAD':
            return
        with open(path, 'rb') as f:
            f.seek(start)
            left = length
            while left > 0:
                chunk = f.read(min(256 * 1024, left))
                if not chunk:
                    break
                self.wfile.write(chunk)
                left -= len(chunk)

    def _art_source(self, t, src):
        """ジャケットの元。src: embed（曲に埋め込み）／folder（フォルダの画像）／auto（埋め込み→フォルダ）
        返り値: (読み出す関数, サムネイルの名前の元)"""
        d = os.path.dirname(t['path'])
        if src in ('embed', 'auto') and t['has_cover'] and os.path.isfile(t['path']):
            tid = t['id'] if t['id'] > 0 else 'x' + hashlib.md5(os.path.normcase(t['path']).encode('utf-8')).hexdigest()[:12]   # 外の曲は番号が毎回変わるので場所で
            return (lambda: tags.read_cover(t['path'])), f'{tid}_{int(t["mtime"] or 0)}'
        fc = lib.folder_cover(d) if src in ('folder', 'auto') else None
        if fc:
            def read():
                with open(fc, 'rb') as f:
                    data = f.read()
                return data, tags.sniff_mime(data) or 'image/jpeg'
            key = hashlib.md5(os.path.normcase(fc).encode('utf-8')).hexdigest()[:16]
            return read, f'f{key}_{int(os.path.getmtime(fc))}'
        raise ApiError(404, 'ジャケットがありません')

    def art(self, t, src, small):
        read, key = self._art_source(t, src)
        cache = {'Cache-Control': 'private, max-age=31536000'}
        if not small:
            data, mime = read()
            return self._send(200, data, mime, cache)
        # 一覧用の小さいジャケット（320px の JPEG）。作ったものは data/thumbs に取っておく
        full = os.path.join(THUMBS, key + '.jpg')
        if not os.path.isfile(full):
            data, mime = read()
            try:
                from PIL import Image
            except ImportError:
                return self._send(200, data, mime, cache)
            os.makedirs(THUMBS, exist_ok=True)
            im = Image.open(io.BytesIO(data))
            im.draft('RGB', (640, 640))  # 大きい JPEG は縮めながら読む
            im = im.convert('RGB')
            im.thumbnail((320, 320), Image.LANCZOS)
            tmp = full + f'.{threading.get_ident()}.tmp'
            im.save(tmp, 'JPEG', quality=86)
            os.replace(tmp, full)
            prefix = key.rsplit('_', 1)[0] + '_'
            for old in glob.glob(os.path.join(THUMBS, prefix + '*.jpg')):
                if old != full:
                    try:
                        os.remove(old)
                    except OSError:
                        pass
        with open(full, 'rb') as f:
            self._send(200, f.read(), 'image/jpeg', cache)

    # ---------- POST ----------

    def route_post(self, path, q):
        m = re.fullmatch(r'/api/cast/pcm/(\d+)', path)
        if m:
            return self.receive_pcm(self._track(m.group(1)))
        m = re.fullmatch(r'/api/convert/pcm/(\d+)', path)
        if m:
            return self.receive_pcm(self._track(m.group(1)), convert=True)
        # Excel の書き出し・読み込みは大きくなる（3万曲で数十 MB）
        body = self._body(120 if path in ('/api/save-xlsx', '/api/read-xlsx') else 30)
        if path == '/api/replaygain/settings':
            configured = str(body.get('path') or '').strip()[:1000]
            lib.set_setting('rsgain_path', configured)
            executable = configured if configured and os.path.isfile(configured) else shutil.which(configured or 'rsgain')
            return self._json({'path': configured, 'available': bool(executable), 'executable': executable or ''})
        if path == '/api/replaygain/scan':
            configured = str(lib.get_setting('rsgain_path', '') or '').strip()
            executable = configured if configured and os.path.isfile(configured) else shutil.which(configured or 'rsgain')
            if not executable:
                raise ApiError(400, 'rsgain が見つかりません。公式配布版を入れて、設定で場所を指定してください')
            tracks = [t for t in lib.all() if os.path.isfile(t['path'])]
            albums = {}
            for t in tracks:
                album = (t.get('album') or '').strip()
                artist = (t.get('albumartist') or t.get('artist') or '').strip()
                year = str(t.get('year') or '')[:4]
                key = (artist.casefold(), album.casefold(), year) if album else ('dir', os.path.dirname(t['path']).casefold())
                albums.setdefault(key, {'name': album or os.path.basename(os.path.dirname(t['path'])), 'tracks': []})['tracks'].append(t)
            albums = {k: a for k, a in albums.items() if any(t.get('rg_track') is None for t in a['tracks'])}
            if not albums:
                raise ApiError(400, 'ReplayGain がない曲はありません')

            def run(job):
                done = set()
                if WATCH:
                    WATCH.pause(3600)
                try:
                    for album in albums.values():
                        if job['cancel']:
                            break
                        title = album['name']
                        job['current'] = title
                        paths = [t['path'] for t in album['tracks']]
                        try:
                            result = subprocess.run([executable, 'custom', '-a', '-s', 'i', *paths],
                                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=3600)
                            if result.returncode:
                                detail = (result.stderr or result.stdout).decode('utf-8', 'replace').strip().splitlines()
                                raise RuntimeError(detail[-1][:300] if detail else f'exit {result.returncode}')
                            done.update(paths)
                        except Exception as e:
                            job['errors'].append(f'{title}: {e}')
                        job['done'] += 1
                finally:
                    if WATCH:
                        WATCH.paused_until = 0
                for path in done:
                    try:
                        lib.refresh(path)
                    except OSError as e:
                        job['errors'].append(f'{os.path.basename(path)}: タグを読み直せませんでした: {e}')
                return {'albums': len(albums), 'updated_files': len(done)}

            if not jobs.start('replaygain', 'ReplayGain の測定', len(albums), 0, run):
                raise ApiError(409, 'ほかの処理が終わってから測定してください')
            return self._json({'ok': True, 'albums': len(albums), 'files': sum(len(a['tracks']) for a in albums.values())})
        if path == '/api/acoustid/settings':
            for key, setting, limit in (('app_key', 'acoustid_app_key', 200),
                                         ('user_key', 'acoustid_user_key', 200),
                                         ('fpcalc_path', 'fpcalc_path', 1000)):
                value = str(body.get(key) or '').strip()[:limit]
                if value:
                    lib.set_setting(setting, value)
            if body.get('clear'):
                for setting in ('acoustid_app_key', 'acoustid_user_key', 'fpcalc_path'):
                    lib.set_setting(setting, '')
            fpcalc = str(lib.get_setting('fpcalc_path', '') or '').strip() or shutil.which('fpcalc') or ''
            return self._json({'fpcalc': fpcalc if fpcalc and os.path.isfile(fpcalc) else '',
                               'has_app_key': bool(lib.get_setting('acoustid_app_key', '')),
                               'has_user_key': bool(lib.get_setting('acoustid_user_key', ''))})
        if path == '/api/suggest/acoustid':
            track = self._track(int(body.get('id') or 0))
            if not os.path.isfile(track['path']):
                raise ApiError(404, 'ファイルが見つかりません')
            try:
                candidates = suggest.search_acoustid(
                    track['path'], lib.get_setting('acoustid_app_key', ''),
                    lib.get_setting('acoustid_user_key', ''), lib.get_setting('fpcalc_path', ''))
            except (ValueError, urllib.error.URLError, urllib.error.HTTPError, OSError) as e:
                raise ApiError(400, str(e))
            return self._json({'candidates': candidates})
        if path == '/api/alias-marks':
            # 名義の整理の印：ignored＝「登録しない」名前、dismissed＝「違う」と言った候補
            kind = body.get('kind')
            if kind not in ('ignored', 'dismissed'):
                raise ApiError(400, '印の種類が正しくありません')
            m = alias_marks()
            cur = m[kind]
            rm = {str(x) for x in body.get('remove') or []}
            cur = [x for x in cur if x not in rm]
            have = set(cur)
            for x in body.get('add') or []:
                x = str(x).strip()[:400]
                if x and x not in have:
                    cur.append(x)
                    have.add(x)
            m[kind] = cur[-50000:]
            lib.set_setting('alias_marks', m)
            return self._json({'marks': m})
        if path == '/api/artist-aliases':
            raw = body.get('groups', body.get('aliases'))
            if not isinstance(raw, (list, dict)):
                raise ApiError(400, '名義の一覧が正しくありません')
            groups = alias_groups(raw)
            lib.set_setting('artist_aliases', groups)
            return self._json({'groups': groups})
        if path == '/api/scan':
            lib.scan()
            return self._json(lib.status)
        if path == '/api/settings':
            def dirs(key):
                return list(dict.fromkeys(os.path.normpath(f.strip()) for f in body.get(key, []) if f.strip()))
            folders, ex_dirs = dirs('folders'), dirs('exclude_dirs')
            # 前から入っている読み込むフォルダは、見つからなくても残せる（外付けをつないでいない・付け替える前）
            was = {os.path.normcase(os.path.normpath(f)) for f in lib.folders()}
            bad = [f for f in folders + ex_dirs if not os.path.isdir(f) and not (f in folders and os.path.normcase(f) in was)]
            if bad:
                raise ApiError(400, 'フォルダが見つかりません: ' + ', '.join(bad))
            patterns = list(dict.fromkeys(p.strip() for p in body.get('exclude_patterns', []) if p.strip()))
            lib.set_setting('folders', folders)
            lib.set_setting('exclude_dirs', ex_dirs)
            lib.set_setting('exclude_patterns', patterns)
            if 'auto_folders' in body:
                keep = {os.path.normcase(f) for f in folders}
                lib.set_setting('auto_rename_folders', [os.path.normpath(f) for f in body.get('auto_folders') or []
                                                        if isinstance(f, str) and os.path.normcase(os.path.normpath(f)) in keep])
            lib.scan()
            if WATCH:
                WATCH.set_roots(lib.folders())
            return self._json({'folders': lib.folders(), **lib.excludes(), 'auto_folders': lib.get_setting('auto_rename_folders', []) or []})
        if path == '/api/settings/folder-kinds':
            # フォルダの種類（ポッドキャスト・ASMR など）。読み直しはいらない（曲の種類は取り出すときに決める）
            kinds = lib.set_folder_kinds(body.get('kinds') or {})
            import remote_lib
            remote_lib.forget()
            return self._json({'folder_kinds': kinds})
        if path == '/api/settings/hidden-kinds':
            # 画面に出さない種類（PC とスマホの画面の両方。曲はライブラリに残る）
            lib.set_setting('hidden_kinds', [k for k in body.get('kinds') or [] if k in library.KINDS and k != 'music'])
            return self._json({'hidden_kinds': hidden_kinds()})
        if path == '/api/settings/resume-kinds':
            # 続きから再生する種類
            lib.set_setting('resume_kinds', [k for k in body.get('kinds') or [] if k in library.KINDS])
            return self._json({'resume_kinds': resume_kinds()})
        if path == '/api/settings/auto-folders':
            # 読み込むフォルダの「タグを直したら付け直す」だけを保存（読み直しはしない）
            lib.set_setting('auto_rename_folders', list(dict.fromkeys(os.path.normpath(f) for f in body.get('folders') or [] if isinstance(f, str) and f.strip())))
            return self._json({'auto_folders': lib.get_setting('auto_rename_folders', [])})
        if path == '/api/pick-folder':
            return self._json({'path': (hooks['pick_folder'] or pick_folder)()})
        if path == '/api/relocate':   # 場所を付け替える（別の PC に移した・ドライブの文字が変わった）
            old = str(body.get('old') or '').strip()
            if not old or not any(os.path.normcase(os.path.normpath(old)) == os.path.normcase(os.path.normpath(f)) for f in lib.folders()):
                raise ApiError(400, '付け替える前の場所は、読み込むフォルダから選んでください')
            new = str(body.get('new') or '').strip()
            if not new:
                new = (hooks['pick_folder'] or pick_folder)() or ''
                if not new:
                    return self._json({'ok': False})
            new = os.path.abspath(new)
            if not os.path.isdir(new):
                raise ApiError(400, '新しい場所のフォルダが見つかりません')
            if os.path.normcase(new) == os.path.normcase(os.path.normpath(old)):
                raise ApiError(400, '前と同じ場所です')
            if lib.status.get('scanning'):
                raise ApiError(409, 'いま読み込んでいるところです。終わってからもう一度押してください')
            r = lib.relocate(old, new, dry=bool(body.get('dry')))
            if not body.get('dry'):
                fs = list(dict.fromkeys(lib.folders()))
                seen, out = set(), []
                for f in fs:   # 新しい場所をもう足していたら 1 つに
                    if os.path.normcase(f) not in seen:
                        seen.add(os.path.normcase(f))
                        out.append(f)
                lib.set_setting('folders', out)
                import remote_lib
                remote_lib.forget()
                lib.scan()
                if WATCH:
                    WATCH.set_roots(lib.folders())
            return self._json({'ok': True, 'new': new, **r})
        if path == '/api/save-csv':
            name = os.path.basename(str(body.get('filename') or 'Kanade.csv'))[:160]
            if not name.lower().endswith('.csv'):
                name += '.csv'
            text = body.get('text')
            if not isinstance(text, str):
                raise ApiError(400, '保存する CSV の内容がありません')
            if not hooks['save_file']:
                raise ApiError(400, 'アプリの保存ダイアログを使えません')
            target = hooks['save_file'](name)
            if not target:
                return self._json({'cancelled': True})
            with open(target, 'w', encoding='utf-8', newline='') as f:
                f.write(text)
            return self._json({'saved': True})
        if path == '/api/save-xlsx':
            # シート（タブ）ごとの一覧を Excel にして保存。ブラウザで開いているときは中身を返す（画面でダウンロード）
            import xlsx
            name = os.path.basename(str(body.get('filename') or 'Kanade.xlsx'))[:160]
            if not name.lower().endswith('.xlsx'):
                name += '.xlsx'
            sheets = body.get('sheets')
            if not isinstance(sheets, list) or not sheets:
                raise ApiError(400, '書き出すものがありません')
            data = xlsx.build([{'name': str(s.get('name') or ''), 'rows': [list(r) for r in (s.get('rows') or []) if isinstance(r, list)]}
                               for s in sheets if isinstance(s, dict)])
            if not hooks['save_file']:
                return self._json({'data': base64.b64encode(data).decode('ascii')})
            target = hooks['save_file'](name, ('Excel ブック (*.xlsx)',))
            if not target:
                return self._json({'cancelled': True})
            with open(target, 'wb') as f:
                f.write(data)
            return self._json({'saved': True})
        if path == '/api/read-xlsx':
            # 「表からタグを反映」「プレイリストを読み込む」で Excel を選んだとき：シートごとの行にして返す
            import xlsx
            try:
                data = base64.b64decode(str(body.get('data') or ''))
            except ValueError:
                raise ApiError(400, 'ファイルを読めませんでした')
            if len(data) > 40 * 1024 * 1024:
                raise ApiError(400, 'Excel は 40 MB 以下のものを選んでください')
            try:
                return self._json({'sheets': [{'name': n, 'rows': r} for n, r in xlsx.read(data)]})
            except Exception as e:   # 壊れた ZIP・XML など
                raise ApiError(400, f'Excel を読めませんでした: {e}')
        if path == '/api/window/fullscreen':
            if not hooks['fullscreen']:
                return self._json({'ok': False})  # ブラウザで開いているとき
            hooks['fullscreen'](bool(body.get('on')))
            return self._json({'ok': True})
        if path == '/api/open-files':   # 2 つ目に起動された Kanade から（エクスプローラーで開いた曲）
            return self._json(open_files([str(x) for x in (body.get('paths') or [])][:500], 'next' if body.get('mode') == 'next' else 'open'))
        if path == '/api/open-files/take':
            with OPEN['lock']:
                q_, OPEN['queue'] = OPEN['queue'], []
            return self._json({'requests': q_})
        if path == '/api/filereg':
            fr = filereg_conf()
            return self._json(fr.register(body.get('folders')) if body.get('on') else fr.unregister())
        if path == '/api/focus':
            if hooks['focus']:
                hooks['focus']()
            return self._json({'ok': bool(hooks['focus'])})
        if path == '/api/remote/state':
            # 本体の画面から：今の再生の様子。ミニプレイヤーへ知らせ、タスクバーのボタンを変える
            # （鳴らしていない画面〈ブラウザで別に開いたものなど〉からの様子は使わない）
            ctl = EVENTS.controller()
            if body.get('cid') and ctl and body['cid'] != ctl:
                return self._json({'ok': True, 'ignored': True})
            st = {k: body.get(k) for k in ('id', 'title', 'artist', 'album', 'art', 'playing', 'pos', 'dur',
                                            'volume', 'has_prev', 'has_next', 'casting', 'timeDisplay', 'lyric', 'lyric_next', 'has_lyrics', 'sleep_at', 'sleep_track', 'shuffle', 'repeat', 'rate', 'karaoke',
                                            'eq_on', 'eq_preset', 'eq_name', 'eq_presets', 'lyrics_online')}
            st['at'] = time.time()
            # キュー（スマホ・ほかの PC の画面で出す）。ミニプレイヤーには送らない
            q = body.get('queue')
            REMOTE['state'] = {**st, 'queue': q[:2000] if isinstance(q, list) else [], 'qi': body.get('qi', -1)}
            EVENTS.publish('state', st, to='mini')
            EVENTS.publish('state', {k: st[k] for k in ('id', 'title', 'artist', 'album', 'art', 'playing', 'pos', 'dur', 'rate', 'at')}, to='obs')
            if hooks['remote_state']:
                try:
                    hooks['remote_state'](st)
                except Exception as e:
                    print('タスクバーのボタン:', e)
            return self._json({'ok': True})
        if path == '/api/remote/cmd':
            remote_command(str(body.get('cmd') or ''), body.get('arg'))
            return self._json({'ok': True, 'main': EVENTS.count('main')})
        if path == '/api/mini':
            # ミニプレイヤーを開く（on=true）・閉じる
            if not hooks['mini']:
                return self._json({'ok': False})  # ブラウザで開いているとき
            hooks['mini'](bool(body.get('on')))
            return self._json({'ok': True})
        if path == '/api/cd/lookup':
            import ripper
            letter, toc = cd_toc(body.get('drive'))
            r, errors = {'candidates': []}, []
            try:
                r = ripper.lookup(toc)
            except Exception as e:
                errors.append(f'MusicBrainz：{e}')
            # GnuDB も（設定でオンにして連絡先を入れたときだけ）。MusicBrainz で目次がぴったり合ったもの（by='id'）を先頭のまま、その次に並べる
            # （CD を入れたら自動で取り込むときは先頭を使うので、MusicBrainz で当たればそちら）
            if lib.get_setting('cd_gnudb', False):
                import cdinfo
                try:
                    g = cdinfo.gnudb_lookup(toc, lib.get_setting('cd_gnudb_email', ''))
                    ids = [c for c in r['candidates'] if c.get('by') == 'id']
                    r['candidates'] = ids + g + [c for c in r['candidates'] if c.get('by') != 'id']
                except Exception as e:
                    errors.append(f'GnuDB：{e}')
            if errors and not r['candidates']:
                raise ApiError(502, '調べられませんでした（' + '／'.join(errors) + '）')
            return self._json({**r, 'errors': errors})
        if path == '/api/cd/search':
            # 名前で探す（iTunes・MusicBrainz）。曲数が CD と同じものだけ
            import cdinfo
            letter, toc = cd_toc(body.get('drive'))
            try:
                return self._json(cdinfo.search_by_name(str(body.get('q') or '')[:200], toc, lib.get_setting('discogs_token', '')))
            except ValueError as e:
                raise ApiError(400, str(e))
        if path == '/api/cd/defaults':
            # 設定の「CD の取り込み」：既定の保存先・形式・2 回読む・入れたとき・終わったら取り出す・ある曲は外す
            import ripper
            if 'dest' in body:
                d = os.path.normpath(str(body.get('dest') or '').strip().strip('"')) if body.get('dest') else ''
                if d and not os.path.isdir(d):
                    raise ApiError(400, '保存先のフォルダが見つかりません')
                lib.set_setting('cd_dest', d)
            if body.get('format') in ripper.FORMATS:
                lib.set_setting('cd_format', body['format'])
            if body.get('on_insert') in CD_INSERT:
                lib.set_setting('cd_on_insert', body['on_insert'])
            for k in ('verify', 'eject_after', 'skip_owned'):
                if k in body:
                    lib.set_setting('cd_' + k, bool(body[k]))
            if 'gnudb_email' in body:
                import cdinfo
                em = str(body.get('gnudb_email') or '').strip()
                if em and not cdinfo.EMAIL_RE.match(em):
                    raise ApiError(400, 'メールアドレスの形が正しくありません')
                lib.set_setting('cd_gnudb_email', em)
                if not em:
                    lib.set_setting('cd_gnudb', False)
            if 'gnudb' in body:
                if body['gnudb'] and not lib.get_setting('cd_gnudb_email', ''):
                    raise ApiError(400, '先に連絡先のメールアドレスを入れてください')
                lib.set_setting('cd_gnudb', bool(body['gnudb']))
            return self._json(cd_defaults())
        if path == '/api/cd/eject':
            import cdrom
            if jobs.state['running'] and jobs.state['kind'] == 'cd':
                raise ApiError(409, '取り込み中です')
            with cdrom.Drive(str(body.get('drive') or '')) as d:
                d.eject()
            CD_CACHE.clear()
            return self._json({'ok': True})
        if path == '/api/cd/plan':
            import ripper
            meta = clean_cd_meta(body.get('meta') or {})
            dest, pattern, opts = cd_dest(body)
            nums = [int(n) for n in body.get('tracks') or []]
            fmt = body.get('format') if body.get('format') in ripper.FORMATS else 'flac'
            paths = ripper.plan_paths(meta, nums, dest, pattern, opts, ripper.FORMATS[fmt][2])
            return self._json({'dest': dest, 'pattern': pattern,
                               'items': [{'num': n, 'path': p, 'exists': os.path.exists(p)} for n, p in paths.items()]})
        if path == '/api/cd/rip':
            return self.cd_rip(body)
        if path in ('/api/drag-out', '/api/clipboard-files'):
            # 曲のファイルを外へ（ドラッグ・コピー）。ライブラリの曲のファイルだけ
            hook = hooks['drag_files' if path == '/api/drag-out' else 'clipboard_files']
            if not hook:
                return self._json({'ok': False})   # ブラウザで開いているとき
            def files(ids):
                out = []
                for i in ids or []:
                    t = lib.get(int(i))
                    if t and os.path.isfile(t['path']):
                        out.append(t['path'])
                return out
            groups = body.get('groups')
            if groups:
                # アルバムごと：フォルダにして渡す
                paths, folders, count = [], 0, 0
                for g in groups[:500]:
                    fs = files(g.get('ids'))
                    count += len(fs)
                    d = album_out_folder(g.get('name') or '', g.get('artist') or '', fs)
                    if d:
                        paths.append(d)
                        folders += 1
                    else:
                        paths += fs
            else:
                paths = files(body.get('ids'))
                folders, count = 0, len(paths)
            if not paths:
                raise ApiError(404, 'ファイルが見つかりません')
            hook(paths[:5000])
            return self._json({'ok': True, 'count': count, 'folders': folders})
        if path == '/api/share-files':
            raw_ids = body.get('ids')
            if not isinstance(raw_ids, list) or not raw_ids or len(raw_ids) > 100:
                raise ApiError(400, '共有する曲を 1〜100 曲選んでください')
            if not hooks['share_files']:
                raise ApiError(400, '共有は Kanade アプリのウィンドウで使えます')
            try:
                ids = list(dict.fromkeys(int(i) for i in raw_ids))
            except (TypeError, ValueError):
                raise ApiError(400, '共有する曲の指定が正しくありません')
            tracks = [lib.get(i) for i in ids]
            if not tracks or any(not t or not os.path.isfile(t['path']) for t in tracks):
                raise ApiError(404, '選んだ曲の一部が見つかりません')
            title = tracks[0].get('title') or os.path.basename(tracks[0]['path'])
            if len(tracks) > 1:
                title += f' ほか {len(tracks) - 1} 曲'
            hooks['share_files']([t['path'] for t in tracks], title)
            return self._json({'ok': True, 'count': len(tracks)})
        if path == '/api/port':
            # 起動するポートを変える（次に開いたときから）
            try:
                p = int(body.get('port'))
            except (TypeError, ValueError):
                raise ApiError(400, 'ポートは数字で入れてください')
            if not 1024 <= p <= 65535:
                raise ApiError(400, 'ポートは 1024〜65535 で選んでください')
            if p == MCP_HTTP.conf().get('port') and p != PORT:
                raise ApiError(400, 'そのポートは「別の PC の AI から使う」で使っています')
            if p != PORT and not portconf.free(p):
                raise ApiError(400, f'ポート {p} はほかのソフトが使っています')
            portconf.write(p)
            # Antigravity CLI の登録は場所（URL）を書き込んでいるので、新しいポートに直す
            try:
                import mcp_setup
                if p != PORT and mcp_setup.antigravity_status()['registered']:
                    mcp_setup.antigravity_set(True, f'http://{HOST}:{p}')
            except Exception as e:
                print('Antigravity CLI の登録を直せませんでした:', e)
            return self._json({'port': PORT, 'next': portconf.read()})
        if path == '/api/ui-state':
            data = body.get('data') if isinstance(body.get('data'), dict) else {}
            with open(os.path.join(DATA, 'ui_state.json'), 'w', encoding='utf-8') as f:
                json.dump({'data': {k: str(v) for k, v in data.items() if str(k).startswith('mp.')}, 'from': URL}, f, ensure_ascii=False)
            return self._json({'ok': True})
        if path == '/api/uninstall':
            # Kanade を消す：この Kanade を指すショートカット・AI 連携の登録を外す。remove_folder なら、閉じたあとフォルダごと
            import uninstall
            r = uninstall.run(library_dirs())
            later = bool(body.get('remove_folder')) and not r['folder_problem']
            if later:
                def bye():
                    try:
                        MCP_HTTP.stop()
                    except Exception:
                        pass
                    uninstall.remove_folder_later()
                    if hooks['quit']:
                        hooks['quit']()
                    else:
                        os._exit(0)   # ブラウザで開いているとき（python server.py）
                threading.Timer(1.0, bye).start()
            return self._json({**r, 'removing_folder': later})
        if path == '/api/tray':
            if 'close' in body:
                lib.set_setting('tray_close', bool(body['close']))
            return self._json({'close': bool(lib.get_setting('tray_close', True))})
        if path == '/api/autostart':
            # Windows にサインインしたら開く（スタートアップのフォルダにショートカット）。minimized：そのときは最小化で開く
            import autostart
            if 'minimized' in body:
                lib.set_setting('autostart_minimized', bool(body['minimized']))
            try:
                st = autostart.set_on(bool(body['on'])) if 'on' in body else autostart.status()
            except Exception as e:
                raise ApiError(500, f'自動で開く設定を変えられませんでした：{e}')
            return self._json({**st, 'minimized': bool(lib.get_setting('autostart_minimized', False))})
        if path == '/api/open-browser':
            # 設定の「ブラウザで開く」：いつものブラウザでこの画面を開く
            webbrowser.open(URL)
            return self._json({'ok': True})
        if path == '/api/videos/primary':
            # この曲のいちばんの MV にする（id が空なら決めない）
            tid = int(body.get('track_id') or 0)
            if not lib.get(tid):
                raise ApiError(404, '曲が見つかりません')
            prim = dict(lib.get_setting('video_primary') or {})
            vid_ = str(body.get('id') or '')
            if vid_:
                if not re.fullmatch(r'[0-9a-f]{16}', vid_):
                    raise ApiError(400, '動画の id が正しくありません')
                prim[str(tid)] = vid_
            else:
                prim.pop(str(tid), None)
            lib.set_setting('video_primary', prim)
            return self._json({'ok': True})
        if path == '/api/videos/link':
            # ミュージックビデオと曲を手で結び付ける（track_id: 曲 / 0: 結び付けない / null: 自動に戻す）
            vid_ = str(body.get('id') or '')
            if not re.fullmatch(r'[0-9a-f]{16}', vid_):
                raise ApiError(400, '動画の id が正しくありません')
            links = dict(lib.get_setting('video_links') or {})
            tid = body.get('track_id')
            if tid is None:
                links.pop(vid_, None)
            else:
                tid = int(tid)
                if tid and not lib.get(tid):
                    raise ApiError(404, '曲が見つかりません')
                links[vid_] = tid
            lib.set_setting('video_links', links)
            return self._json({'ok': True})
        if path == '/api/managed':
            # 設定のライブラリ：管理フォルダ（取り込み先）と、タグに合わせた自動の付け直し
            c = managed_conf()
            c.pop('missing', None)
            added = False
            c.pop('missing_video', None)
            for key in ('dir', 'video_dir'):
                if key not in body:
                    continue
                d = os.path.normpath(str(body.get(key) or '').strip().strip('"')) if body.get(key) else ''
                if d:
                    if not os.path.isdir(d):
                        raise ApiError(400, 'フォルダが見つかりません')
                    if os.path.dirname(d.rstrip('\\/')) == d.rstrip('\\/') or len(d.rstrip('\\/')) <= 3:
                        raise ApiError(400, 'ドライブそのもの（D:\\ など）は選べません。中にフォルダを作って選んでください')
                    # 読み込むフォルダの外なら、読み込むフォルダに足す（取り込んだ曲が一覧に出るように）
                    if not organize.find_root(os.path.join(d, 'x'), lib.folders()):
                        lib.set_setting('folders', lib.folders() + [d])
                        if WATCH:
                            WATCH.set_roots(lib.folders())
                        lib.scan()
                        added = True
                c[key] = d
            c.pop('missing_kinds', None)
            for k, d in (body.get('kind_dirs') or {}).items():
                if k not in library.KINDS or k == 'music':
                    continue
                d = os.path.normpath(str(d or '').strip().strip('"')) if d else ''
                if d:
                    if not os.path.isdir(d):
                        raise ApiError(400, 'フォルダが見つかりません')
                    if os.path.dirname(d.rstrip('\\/')) == d.rstrip('\\/') or len(d.rstrip('\\/')) <= 3:
                        raise ApiError(400, 'ドライブそのもの（D:\\ など）は選べません。中にフォルダを作って選んでください')
                    for other in (c['dir'], c['video_dir']):
                        if other and (organize.find_root(os.path.join(d, 'x'), [other]) or os.path.normcase(d) == os.path.normcase(other)):
                            raise ApiError(400, '曲・ミュージックビデオの取り込み先の中は選べません（タグを直したときの自動の付け直しで動いてしまうため）。別のフォルダを選んでください')
                    if not organize.find_root(os.path.join(d, 'x'), lib.folders()):
                        lib.set_setting('folders', lib.folders() + [d])
                        if WATCH:
                            WATCH.set_roots(lib.folders())
                        added = True
                    # このフォルダの曲はその種類に
                    lib.set_folder_kinds({**(lib.get_setting('folder_kinds', {}) or {}), d: k})
                    import remote_lib
                    remote_lib.forget()
                c['kind_dirs'] = {**c.get('kind_dirs', {}), k: d}
                if not d:
                    c['kind_dirs'].pop(k)
            if added:
                lib.scan()
            if 'auto' in body:
                c['auto'] = bool(body['auto'])
            if 'video_auto' in body:
                c['video_auto'] = bool(body['video_auto'])
            if body.get('video_pattern') in VIDEO_PRESETS:
                c['video_pattern'] = body['video_pattern']
            lib.set_setting('managed', c)
            return self._json({**managed_conf(), 'pattern': name_rule()[0], 'added': added})
        if path in ('/api/import/preview', '/api/import/start'):
            # ドロップした曲を管理フォルダへ取り込む（コピー）
            paths = [str(p) for p in (body.get('paths') or [])][:2000]
            if not paths:
                raise ApiError(400, '取り込むものがありません')
            kind = body.get('kind') if body.get('kind') in library.KINDS else None
            if path.endswith('preview'):
                p = import_plan(paths, kind)
                nv = sum(1 for i in p['items'] if i.get('video'))
                return self._json({**p, 'items': p['items'][:500], 'count': len(p['items']) - nv, 'videos': nv,
                                   'skipped': p['skipped'][:200], 'skipped_count': len(p['skipped'])})
            return self._json(import_start(paths, kind))
        if path == '/api/mcp/http':
            # 設定の「AI 連携」：別の PC から使う HTTP の入口を開く・閉じる・場所を変える・トークンを作り直す
            c = MCP_HTTP.conf()
            if 'host' in body:
                h = str(body['host'])
                if h != '127.0.0.1' and h not in [a['host'] for a in MCP_HTTP.addresses()]:
                    raise ApiError(400, 'その場所では待てません')
                c['host'] = h
            if 'port' in body:
                p = int(body['port'])
                if not 1024 <= p <= 65535 or p == PORT:
                    raise ApiError(400, f'ポートは 1024〜65535（Kanade の {PORT} 以外）')
                c['port'] = p
            if body.get('new_token'):
                c['token'] = secrets.token_urlsafe(32)
            if 'require_token' in body:
                c['require_token'] = body['require_token'] is True
            if 'on' in body:
                c['on'] = bool(body['on'])
            lib.set_setting('mcp_http', c)
            if c['on']:
                MCP_HTTP.start()   # 場所・トークンが変わったときも開き直す
            else:
                MCP_HTTP.stop()
                MCP_HTTP.error = ''
            return self._json(MCP_HTTP.status())
        if path == '/api/mcp/register':
            # 設定画面の「AI 連携」から：Claude Desktop・Claude Code に登録する・外す
            import mcp_setup
            target, on = body.get('target'), bool(body.get('on'))
            try:
                if target == 'desktop':
                    mcp_setup.desktop_set(on)
                elif target == 'code':
                    mcp_setup.code_set(on)
                elif target == 'antigravity':
                    mcp_setup.antigravity_set(on, URL)
                else:
                    raise ApiError(400, 'target は desktop・code・antigravity のどれか')
            except RuntimeError as e:
                raise ApiError(400, str(e))
            return self._json(mcp_setup.status())
        if path == '/api/ai/proposals':
            return self._json(ai_propose(body))
        if path == '/api/ai/alias-proposals':
            return self._json(ai_propose_aliases(body))
        m = re.fullmatch(r'/api/ai/proposals/(\d+)/resolve', path)
        if m:
            return self._json(ai_resolve(int(m.group(1)), body))
        if path == '/api/convert/plan':
            return self._json(convert_plan(body))
        if path == '/api/convert':
            return self.convert_start(body)
        if path == '/api/search-web':
            site = SEARCH_SITES.get(str(body.get('site') or ''))
            words = str(body.get('q') or '').strip()[:300]
            if not site or not words:
                raise ApiError(400, '探すところと言葉を指定してください')
            from urllib.parse import quote
            webbrowser.open(site.format(q=quote(words)))
            return self._json({'ok': True})
        m = re.fullmatch(r'/api/(play|now-playing)/-\d+', path)
        if m:   # ライブラリの外の曲は記録しない
            return self._json({'ok': True, 'event_id': None})
        m = re.fullmatch(r'/api/play/(\d+)', path)
        if m:
            try:
                started = float(body.get('started') or 0)
                listened = float(body.get('listened_seconds') or 0)
            except (TypeError, ValueError):
                started, listened = 0, 0
            event_id = lib.played(int(m.group(1)), started, listened)
            t = lib.get(int(m.group(1)))
            if t:
                SCROBBLER.played(t, body.get('started'))   # 記録をオンにしていれば送る
            return self._json({'ok': True, 'event_id': event_id})
        if path == '/api/play-complete':
            try:
                event_id = int(body.get('event_id'))
                listened = float(body.get('listened_seconds') or 0)
            except (TypeError, ValueError):
                raise ApiError(400, '再生履歴が正しくありません')
            lib.complete_play(event_id, listened)
            return self._json({'ok': True})
        m = re.fullmatch(r'/api/now-playing/(\d+)', path)
        if m:
            t = lib.get(int(m.group(1)))
            if t:
                SCROBBLER.now_playing(t)
            return self._json({'ok': True})
        if path == '/api/lan-remote':
            return self._json(LAN_REMOTE.set(body))
        if path == '/api/btsink':
            # スマホの音をこの PC で鳴らす：つなぐ・やめる
            import btsink
            dev = str(body.get('id') or '')
            if not dev:
                raise ApiError(400, '機器を選んでください')
            r = btsink.SINK.open(dev) if body.get('action') == 'open' else btsink.SINK.close(dev)
            if not r.get('ok'):
                raise ApiError(502, r.get('error') or 'つなげませんでした')
            if body.get('action') != 'open':
                phone_set()   # やめたら、スマホの曲名も消す
            return self._json({**btsink.SINK.status(), 'phone': phone_now()})
        m = re.fullmatch(r'/api/devices/([0-9A-Z]{8})/(conf|plan|run|eject|contents|remove)', path)
        if m:
            return self.device_api(m.group(1), m.group(2), body)
        if path == '/api/client':
            if body.get('app') and body.get('cid'):
                EVENTS.mark_app(str(body['cid']))
            return self._json({'controller': EVENTS.controller()})
        if path.startswith('/api/scrobble/'):
            return self.scrobble_api(path[len('/api/scrobble/'):], body)
        m = re.fullmatch(r'/api/videos/([0-9a-f]{16})/tags', path)
        if m:
            # ミュージックビデオのタグを書く（MP4・M4V・MOV だけ）。cover は曲と同じ書き方
            import videos
            v = next((x for x in videos.find(lib, 0) if x['id'] == m.group(1)), None)
            if not v or not os.path.isfile(v['path']):
                raise ApiError(404, '動画が見つかりません')
            if not v['taggable']:
                raise ApiError(400, 'この形式（WebM・MKV など）にはタグを書けません')
            fields = {k: str(val or '') for k, val in (body.get('fields') or {}).items()
                      if k in ('title', 'artist', 'album', 'albumartist', 'year', 'genre')}
            try:
                tags.write(v['path'], fields, self._image(body.get('cover')))
            except PermissionError:
                raise ApiError(409, 'ほかのソフトが使っているか、書き込めません（再生中なら閉じてから）')
            except ApiError:
                raise
            except Exception as e:
                raise ApiError(400, f'書けませんでした: {e}')
            videos.forget()
            # 動画の管理フォルダの中なら、タグに合わせてファイル名も付け直す（設定でオンのとき）
            moved = None
            try:
                moved = video_rename(v)
            except PermissionError:
                raise ApiError(409, 'タグは保存しましたが、ファイル名は変えられませんでした（ほかのソフトが使っています）')
            except ApiError:
                raise
            except Exception as e:
                raise ApiError(400, f'タグは保存しましたが、ファイル名は変えられませんでした: {e}')
            return self._json({'ok': True, 'moved': moved, 'id': videos.vid(moved) if moved else v['id']})
        m = re.fullmatch(r'/api/reveal-video/([0-9a-f]{16})', path)
        if m:
            import videos
            v = next((x for x in videos.find(lib) if x['id'] == m.group(1)), None)
            if not v or not os.path.isfile(v['path']):
                raise ApiError(404, '動画が見つかりません')
            subprocess.Popen(f'explorer /select,"{v["path"]}"')
            return self._json({'ok': True})
        if path == '/api/reveal-folder':
            # フォルダをたどる：そのフォルダをエクスプローラーで開く（読み込むフォルダの中だけ）
            p = os.path.abspath(str(body.get('path') or ''))
            roots = [os.path.normcase(os.path.join(os.path.abspath(f), '')) for f in lib.folders()]
            if not any(os.path.normcase(os.path.join(p, '')).startswith(r) for r in roots) or not os.path.isdir(p):
                raise ApiError(404, 'フォルダが見つかりません')
            subprocess.Popen(['explorer', p])
            return self._json({'ok': True})
        m = re.fullmatch(r'/api/reveal/(-?\d+)', path)
        if m:
            p = self._track(m.group(1))['path']
            if not os.path.isfile(p):
                raise ApiError(404, 'ファイルが見つかりません')
            subprocess.Popen(f'explorer /select,"{p}"')
            return self._json({'ok': True})
        if path == '/api/playlists':
            name = str(body.get('name') or '').strip()[:200]
            if not name:
                raise ApiError(400, '名前を入れてください')
            rule = clean_rule(body['rule']) if body.get('rule') else None
            pid = lib.create_playlist(name, body.get('ids') or [], rule)
            return self._json({'id': pid, 'playlists': lib.playlists()})
        m = re.fullmatch(r'/api/playlists/(\d+)/note', path)
        if m:
            lib.set_playlist_note(int(m.group(1)), str(body.get('note') or '').strip()[:1000])
            return self._json({'playlists': lib.playlists()})
        m = re.fullmatch(r'/api/playlists/(\d+)/rule', path)
        if m:
            lib.set_playlist_rule(int(m.group(1)), clean_rule(body.get('rule') or {}))
            return self._json({'playlists': lib.playlists()})
        m = re.fullmatch(r'/api/playlists/(\d+)/(rename|delete|add|set)', path)
        if m:
            pid, act = int(m.group(1)), m.group(2)
            added = None
            if act == 'rename':
                name = str(body.get('name') or '').strip()[:200]
                if not name:
                    raise ApiError(400, '名前を入れてください')
                lib.rename_playlist(pid, name)
            elif act == 'delete':
                lib.delete_playlist(pid)
            elif act == 'add':
                added = lib.add_playlist_items(pid, body.get('ids') or [])
            else:
                lib.set_playlist_items(pid, body.get('ids') or [])
            return self._json({'added': added, 'playlists': lib.playlists()})
        if path == '/api/tags':
            return self.save_tags(body)
        if path == '/api/tags/import':
            return self.import_tags(body)
        if path == '/api/tracks/resume':
            # 続きから再生する位置（再生中に何度も呼ぶので、曲の情報は返さない）
            pos = float(body.get('pos') or 0)
            lib.set_user([int(body.get('id') or 0)], {'resume_pos': pos if pos > 0 else None})
            return self._json({'ok': True})
        if path == '/api/tracks/settings':
            v = body.get('values') or {}
            clean = {}
            for k, x in v.items():
                if k == 'rating':
                    clean[k] = max(0, min(5, int(x or 0)))
                elif k == 'vol_adj':
                    clean[k] = max(-12.0, min(12.0, float(x or 0)))
                elif k == 'lyrics_offset':
                    clean[k] = max(-30.0, min(30.0, float(x or 0)))
                elif k in ('start_time', 'end_time'):
                    clean[k] = float(x) if x not in (None, '') and float(x) > 0 else None
                elif k in ('no_play', 'no_shuffle'):
                    clean[k] = 1 if x else 0
                elif k == 'kind_set':
                    clean[k] = x if x in library.KINDS else None   # None：フォルダ・ジャンルから決める
                elif k == 'resume_pos':
                    clean[k] = float(x) if x and float(x) > 0 else None
            ids = [int(i) for i in body.get('ids') or []]
            lib.set_user(ids, clean)
            if 'kind_set' in clean:
                import remote_lib
                remote_lib.forget()
            return self._json({'tracks': [lib.get(i) for i in ids]})
        if path == '/api/suggest/album':
            return self._json(self.suggest_album(body))
        if path == '/api/discogs':
            # タグの候補に Discogs も使う：各自のトークン（https://www.discogs.com/settings/developers）
            if 'token' in body:
                lib.set_setting('discogs_token', str(body.get('token') or '').strip()[:100])
            tok = lib.get_setting('discogs_token', '')
            out = {'has_token': bool(tok), 'hint': (tok[:3] + '…' + tok[-3:]) if len(tok) > 8 else ''}
            if body.get('test') and tok:
                try:
                    out['user'] = suggest.identity_discogs(tok)
                except Exception as e:
                    out['error'] = 'トークンが使えませんでした' if getattr(e, 'code', 0) == 401 else f'つながりませんでした（{e}）'
            return self._json(out)
        if path == '/api/labels':
            return self.labels_api(body)
        if path == '/api/tracks/extra':
            out = {}
            for i in (body.get('ids') or [])[:500]:
                t = lib.get(int(i))
                if t and os.path.isfile(t['path']):
                    try:
                        out[t['id']] = tags.read_extra(t['path'])
                    except Exception:
                        pass
            return self._json({'extra': out})
        m = re.fullmatch(r'/api/tracks/(\d+)/pictures', path)
        if m:
            t = self._track(m.group(1))
            data = base64.b64decode(body['data']) if body.get('data') else None
            mime = tags.sniff_mime(data) if data else None
            if body.get('op') == 'add' and not mime:
                raise ApiError(400, '画像は JPEG か PNG にしてください')
            try:
                tags.edit_pictures(t['path'], body.get('op'), body.get('index'), body.get('type'), data, mime)
            except PermissionError:
                raise ApiError(409, 'ほかのソフトが使っているか、書き込めません')
            return self._json({'pictures': tags.list_pictures(t['path']), 'track': lib.refresh(t['path'])})
        if path == '/api/trash':
            removed, errors, nobin = lib.trash_tracks(body.get('ids') or [], body.get('permanent') is True)
            return self._json({'removed': removed, 'errors': errors, 'nobin': nobin})
        if path == '/api/hide':
            removed = lib.hide_tracks(body.get('ids') or [])
            return self._json({'removed': removed})
        if path == '/api/unhide':
            hidden = lib.unhide_files(body.get('paths') or [])
            lib.scan()
            return self._json({'hidden_files': hidden, 'status': lib.status})
        if path == '/api/trash-hidden':
            removed, errors, nobin = lib.trash_hidden(body.get('paths') or [], body.get('permanent') is True)
            return self._json({'removed': removed, 'errors': errors, 'nobin': nobin})
        if path in ('/api/organize/preview', '/api/organize/apply'):
            return self.organize(body, apply=path.endswith('apply'))
        if path == '/api/organize/undo':
            return self.organize_undo()
        if path in ('/api/organize/video-preview', '/api/organize/video-apply'):
            return self.organize_videos(body, path.endswith('apply'))
        if path in ('/api/organize/copy-preview', '/api/organize/copy'):
            return self.organize_copy(body, start=path.endswith('/copy'))
        if path == '/api/backup/config':   # {removed, when, at}：保存だけ
            c = backup_conf()
            if 'removed' in body:
                if body['removed'] not in ('keep', 'trash', 'delete'):
                    raise ApiError(400, 'removed')
                lib.set_setting('backup_removed', body['removed'])
            if 'when' in body:
                if body['when'] not in BK_WHEN:
                    raise ApiError(400, 'when')
                lib.set_setting('backup_when', body['when'])
            if 'at' in body:
                m = re.fullmatch(r'(\d{1,2}):(\d{2})', str(body['at']).strip())
                if not m or int(m[1]) > 23 or int(m[2]) > 59:
                    raise ApiError(400, '時刻は 3:00 のように入れてください')
                lib.set_setting('backup_at', f'{int(m[1]):02d}:{m[2]}')
            if 'dest' in body:
                d = str(body['dest'] or '').strip().strip('"')
                lib.set_setting('backup_dest', os.path.abspath(d) if d else '')
            return self._json({**backup_conf(), 'last': lib.get_setting('last_backup'), 'state': BK_AUTO['msg']})
        if path in ('/api/backup/preview', '/api/backup/run'):
            return self.backup(body, start=path.endswith('run'))
        if path == '/api/cast/connect':
            CAST.connect(body.get('device') or {})
            return self._json(CAST.status())
        if path == '/api/cast/load':
            CAST.load(self._track(body.get('id')), float(body.get('start') or 0), bool(body.get('autoplay', True)))
            return self._json(CAST.status())
        if path == '/api/cast/next':
            nid = body.get('id')
            return self._json(CAST.set_next(self._track(nid) if nid is not None else None))
        if path == '/api/cast/control':
            CAST.control(str(body.get('action') or '').upper(), body.get('value'))
            return self._json(CAST.status())
        if path == '/api/cast/member-volume':
            lv = body.get('level')
            CAST.member_volume(body.get('id'), None if lv is None else max(0.0, min(1.0, float(lv))),
                               None if body.get('muted') is None else bool(body.get('muted')))
            return self._json({'members': CAST.members(fresh=False)})
        if path == '/api/cast/disconnect':
            CAST.disconnect()
            return self._json(CAST.status())
        if path == '/api/job/cancel':
            jobs.state['cancel'] = True
            return self._json(jobs.public())
        if path == '/api/job/dequeue':
            jobs.dequeue(qid=int(body.get('qid') or 0))
            return self._json(jobs.public())
        if path == '/api/cleanup':
            if 'auto_clean' in body:
                lib.set_setting('auto_clean', bool(body['auto_clean']))
            result = lib.clean([str(p) for p in body.get('paths') or []], body.get('permanent') is True)
            return self._json({**result, 'problems': lib.problems})
        raise ApiError(404, 'not found')

    def receive_pcm(self, t, convert=False):
        """画面（WebView2）で読み解いた M4A の音（44.1kHz・16bit・ステレオ、リトルエンディアン）を WAV にしておく。
        convert：形式の変換に使う分（変換が終わったら消す。数で間引かない）"""
        n = int(self.headers.get('Content-Length') or 0)
        if not n or n > 2 * 1024 ** 3 or n % 4:
            raise ApiError(400, '音のデータがおかしいです')
        os.makedirs(CONV_DIR if convert else PCM_DIR, exist_ok=True)
        dst = conv_pcm_path(t) if convert else pcm_path(t)
        tmp = dst + '.part'
        with wave.open(tmp, 'wb') as w:
            w.setnchannels(2)
            w.setsampwidth(2)
            w.setframerate(44100)
            left = n
            while left:
                chunk = self.rfile.read(min(4 * 1024 * 1024, left))
                if not chunk:
                    raise ApiError(400, '途中で切れました')
                w.writeframesraw(chunk)
                left -= len(chunk)
        os.replace(tmp, dst)
        if convert:
            return self._json({'ok': True})
        # 古いものは消す（最近の 12 曲分だけ残す）
        files = sorted(glob.glob(os.path.join(PCM_DIR, '*.wav')), key=os.path.getmtime, reverse=True)
        for old in files[12:]:
            try:
                os.remove(old)
            except OSError:
                pass
        return self._json({'ok': True})

    def _organize_args(self, body):
        pattern = organize.PRESETS.get(body.get('preset')) or str(body.get('pattern') or '').strip()
        if not pattern or '{' not in pattern:
            raise ApiError(400, 'パターンを選んでください')
        if lib.status['scanning']:
            raise ApiError(409, '読み込みが終わってからにしてください')
        if jobs.state['running']:
            raise ApiError(409, 'コピーが終わってからにしてください')
        opts = {'disc': body.get('disc') if body.get('disc') in organize.DISC_MODES else 'multi',
                'replace': body.get('replace') if body.get('replace') in organize.REPLACE_MODES else 'fullwidth'}
        lib.set_setting('organize_pattern', pattern)
        ids = body.get('ids')
        tracks = [lib.get(int(i)) for i in ids] if ids is not None else lib.all()
        return pattern, opts, [t for t in tracks if t]

    def organize(self, body, apply):
        pattern, opts, tracks = self._organize_args(body)
        if apply:
            lib.set_setting('organize_opts', opts)  # 実際に動かしたときの付け方を覚えておく
        items, errors = organize.plan(tracks, lib.folders(), pattern, opts)
        if not apply:
            return self._json({'pattern': pattern, 'items': items, 'errors': errors})
        moved, failed = apply_moves(items)
        failed = [f'{os.path.basename(e["from"])}: {e["error"]}' for e in errors] + failed
        return self._json({'tracks': [lib.get(i) for i in moved], 'errors': failed})

    def organize_videos(self, body, apply):
        """「ファイル名の整理」の MV 版。読み込むフォルダの中で、タグに合わせて名前と場所を変える"""
        import videos
        if lib.status['scanning'] or jobs.state['running']:
            raise ApiError(409, '読み込み・コピーが終わってからにしてください')
        ids = body.get('ids')
        items, errors, skipped = video_plan([str(i) for i in ids] if ids is not None else None, str(body.get('pattern') or ''))
        if not apply:
            return self._json({'items': items, 'errors': errors, 'skipped': skipped})
        moved, failed = [], [f'{os.path.basename(e["from"])}: {e["error"]}' for e in errors]
        for it in items:
            try:
                move_video(it['from'], it['to'])
                moved.append({'from': it['from'], 'to': it['to']})
            except PermissionError:
                failed.append(f'{os.path.basename(it["from"])}: ほかのソフトが使っています（再生中なら止めてから）')
            except Exception as e:
                failed.append(f'{os.path.basename(it["from"])}: {e}')
        log_video_moves(moved, auto=False)
        videos.forget()
        return self._json({'moved': len(moved), 'errors': failed})

    def organize_undo(self):
        """前回の整理をそっくり戻す。そのあとでまた動いたファイルには触らない"""
        log = lib.get_setting('organize_undo')
        if not log:
            raise ApiError(400, '元に戻せる整理がありません')
        if jobs.state['running'] or lib.status['scanning']:
            raise ApiError(409, '読み込み・コピーが終わってからにしてください')
        back, failed, dirs = [], [], set()
        for it in reversed(log['moves']):
            t = lib.get(it['id'])
            if not t or os.path.normcase(t['path']) != os.path.normcase(it['to']):
                failed.append(f'{os.path.basename(it["to"])}: 整理のあとで動いたので戻しません')
                continue
            try:
                organize.move(it['to'], it['from'])
                lib.update_path(it['id'], it['from'])
                back.append(it['id'])
                dirs.update({os.path.dirname(it['to']), os.path.dirname(it['from'])})
            except Exception as e:
                failed.append(f'{os.path.basename(it["to"])}: {e}')
        nvid = 0
        for it in reversed(log.get('videos') or []):
            if not os.path.isfile(it['to']):
                failed.append(f'{os.path.basename(it["to"])}: 整理のあとで動いたので戻しません')
                continue
            if os.path.exists(it['from']):
                failed.append(f'{os.path.basename(it["from"])}: 元の場所に同じ名前のファイルがあるので戻しません')
                continue
            try:
                move_video(it['to'], it['from'])
                nvid += 1
                dirs.update({os.path.dirname(it['to']), os.path.dirname(it['from'])})
            except Exception as e:
                failed.append(f'{os.path.basename(it["to"])}: {e}')
        if log.get('videos'):
            import videos
            videos.forget()
        for im in log['images']:
            try:
                if os.path.exists(im['to']) and not os.path.exists(im['from']):
                    organize.move(im['to'], im['from'])
                    dirs.update({os.path.dirname(im['to']), os.path.dirname(im['from'])})
            except Exception as e:
                failed.append(f'{os.path.basename(im["to"])}: {e}')
        for d in dirs:
            lib.refresh_folder_cover(d)
        for d in sorted(dirs, key=len, reverse=True):
            lib._trash_empty_parents(d)
        lib.set_setting('organize_undo', None)
        return self._json({'tracks': [lib.get(i) for i in back], 'videos': nvid, 'errors': failed})

    def organize_copy(self, body, start):
        """別のフォルダへコピーしながら整理する。元のファイルには触らない"""
        pattern, opts, tracks = self._organize_args(body)
        dest = str(body.get('dest') or '').strip()
        try:
            jobs.check_dest(dest, lib.folders())
        except ValueError as e:
            raise ApiError(400, str(e))
        items, errors, images, skipped = organize.plan_copy(tracks, dest, pattern, opts, lib.folder_cover)
        need = sum(i['size'] for i in items) + sum(os.path.getsize(im['from']) for im in images)
        free = jobs.free_space(dest)
        if not start:
            return self._json({'pattern': pattern, 'items': items, 'errors': errors, 'images': images,
                               'skipped': skipped, 'bytes': need, 'free': free})
        if need > free:
            raise ApiError(400, 'コピー先の空きが足りません')
        lib.set_setting('organize_copy_dest', dest)

        def run(job):
            for it in items + images:
                job['current'] = it['from']
                try:
                    jobs.copy_file(it['from'], it['to'], job)
                except jobs.Cancelled:
                    raise
                except OSError as e:
                    job['errors'].append(f'{os.path.basename(it["from"])}: {e}')
                job['done'] += 1
            return {'copied': len(items), 'dest': dest}

        jobs.start('organize_copy', '整理しながらコピー', len(items) + len(images), need, run)
        return self._json(jobs.public())

    def backup(self, body, start):
        dest = str(body.get('dest') or '').strip()
        if 'removed' in body:
            removed = body['removed'] if body['removed'] in ('keep', 'trash', 'delete') else 'keep'
        elif 'mirror' in body:   # 前の形（True＝ごみ箱へ）
            removed = 'trash' if body['mirror'] else 'keep'
        else:
            removed = backup_conf()['removed']
        if jobs.state['running']:
            raise ApiError(409, 'ほかのコピーが終わってからにしてください')
        try:
            p = backup.plan(lib.folders(), dest, lib.excludes()['exclude_dirs'], removed)
        except ValueError as e:
            raise ApiError(400, str(e))
        lib.set_setting('backup_dest', dest)
        lib.set_setting('backup_removed', removed)
        summary = {k: p[k] for k in ('bytes', 'free', 'new', 'changed')} | {
            'remove': len(p['remove']), 'remove_sample': p['remove'][:30], 'mode': p['mode'], 'notes': p['notes'],
            'sample': [{'src': c['src'], 'reason': c['reason']} for c in p['copy'][:30]], 'count': len(p['copy'])}
        if not start:
            return self._json(summary)
        if p['bytes'] > p['free']:
            raise ApiError(400, 'バックアップ先の空きが足りません')
        jobs.start('backup', 'バックアップ', len(p['copy']), p['bytes'], lambda job: backup.run(job, p, lib, dest))
        return self._json(jobs.public())

    @staticmethod
    def _image(c):
        """画面から来たジャケットの指定 → None（そのまま）／False（外す）／(bytes, mime)"""
        if c is None:
            return None
        if c == 'remove':
            return False
        if isinstance(c, dict) and c.get('data'):
            data = base64.b64decode(c['data'])
        elif isinstance(c, dict) and c.get('url'):
            try:
                # user：自分で貼った URL（どのサイトでも。この PC・家の中は断る）／ほか：タグの候補（決まったサイトだけ）
                data = (suggest.fetch_user_image if c.get('user') else suggest.fetch_cover)(c['url'])
            except Exception as e:
                raise ApiError(400, f'ジャケットを取れませんでした: {e}')
        else:
            return None
        mime = tags.sniff_mime(data)
        if not mime:
            raise ApiError(400, 'ジャケットは JPEG か PNG にしてください')
        return data, mime

    def save_tags(self, body):
        """fields と cover（曲に埋め込む）は ids の曲へ。folder_cover は ids の曲が入っているフォルダへ"""
        ids = [int(i) for i in body.get('ids', [])]
        fields = {k: v for k, v in (body.get('fields') or {}).items() if k in tags.FIELDS or k in tags.EXTRA}
        cover = self._image(body.get('cover'))
        folder_img = self._image(body.get('folder_cover'))
        # URL のジャケットを両方に使うときに2回取りに行かない
        if body.get('cover') == body.get('folder_cover') and cover:
            folder_img = cover
        tracks = [t for t in (lib.get(i) for i in ids) if t]
        updated, errors = {}, []
        if fields or cover is not None:
            for t in tracks:
                try:
                    tags.write(t['path'], fields, cover)
                    updated[t['id']] = lib.refresh(t['path'])
                except PermissionError:
                    errors.append(f'{t["file"]}: ほかのソフトが使っているか、書き込めません')
                except Exception as e:
                    errors.append(f'{t["file"]}: {e}')
        if folder_img is not None:
            for d in dict.fromkeys(os.path.dirname(t['path']) for t in tracks):
                try:
                    lib.set_folder_cover(d, folder_img or None)
                except OSError as e:
                    errors.append(f'{os.path.basename(d)} のフォルダの画像: {e}')
                # 同じフォルダの曲は全部ジャケットの表示が変わる
                for t in lib.by_dir(d):
                    updated[t['id']] = t
        renamed = 0
        if fields:
            # 管理フォルダの曲は、タグに合わせてファイル名・フォルダも付け直す（設定でオンのとき）
            moved, errs = managed_rename([updated.get(t['id']) for t in tracks])
            for t in moved:
                updated[t['id']] = t
            renamed = len(moved)
            errors += errs
        return self._json({'tracks': list(updated.values()), 'errors': errors, 'renamed': renamed})

    def import_tags(self, body):
        items = body.get('items')
        if not isinstance(items, list) or len(items) > 100:
            raise ApiError(400, '一度に反映できるのは 100 曲までです')
        updated, errors = {}, []
        allowed = set(tags.FIELDS) | set(tags.EXTRA)
        for item in items:
            label = item.get('title') or item.get('id') if isinstance(item, dict) else 'CSV 行'
            try:
                tid = int(item.get('id'))
                track = lib.get(tid)
                if not track or not os.path.isfile(track['path']):
                    raise ValueError('曲が見つかりません')
                fields = {k: str(v or '')[:20000] for k, v in (item.get('fields') or {}).items() if k in allowed}
                if not fields:
                    continue
                tags.write(track['path'], fields)
                updated[tid] = lib.refresh(track['path'])
            except Exception as e:
                errors.append(f'{label}: {e}')
        moved, rename_errors = managed_rename(list(updated.values()))
        for track in moved:
            updated[track['id']] = track
        errors.extend(rename_errors)
        return self._json({'tracks': list(updated.values()), 'errors': errors})


# ---------- キャスト ----------
# 機器（テレビなど）が曲を取りに来るための入口。キャストしている間だけ家のネットワークに開く。
# 入れるのは「合言葉付きの、曲とジャケットだけ」。合言葉は起動のたびに変わる。

class LanHandler(Handler):
    def _check(self, write):
        if write or not self.path.startswith(f'/c/{CAST.token}/'):
            raise ApiError(404, 'not found')

    def end_headers(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        super().end_headers()

    def route_get(self, path, q):
        m = re.fullmatch(rf'/c/{CAST.token}/(audio|art)/(\d+)', path)
        if not m:
            raise ApiError(404, 'not found')
        t = self._track(m.group(2))
        return self.audio(t) if m.group(1) == 'audio' else self.art(t, 'auto', small=False)


class CastManager:
    def __init__(self):
        self.token = secrets.token_urlsafe(24)
        self.conn = None
        self.ap = None
        self.device = None
        self.track_id = None
        self.lan = None
        self.lock = threading.Lock()
        self.zconn = {}     # グループの中のスピーカーへの、音量を変えるためだけのつながり {id: Connection}
        self.hosts = {}     # 見つけた Google Cast の機器 {id: (host, port)}

    def _lan_url(self, host):
        # 機器から見たこのパソコンの住所
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        try:
            s.connect((host, 9))
            ip = s.getsockname()[0]
        finally:
            s.close()
        if not self.lan:
            for port in (8770, 0):
                try:
                    self.lan = Server(('0.0.0.0', port), LanHandler)
                    break
                except OSError:
                    continue
            threading.Thread(target=self.lan.serve_forever, daemon=True).start()
        return f'http://{ip}:{self.lan.server_address[1]}/c/{self.token}/'

    def connect(self, dev):
        with self.lock:
            self._close()
            try:
                if dev.get('kind') == 'airplay':
                    # AirPlay はこちらから音を送り込むので、家のネットワーク向けの入口は要らない
                    self.ap = airplay_mod().Session(dev)
                    # 前にこの機器で使った音量から始める（はじめては控えめに）
                    self.ap.volume = (lib.get_setting('airplay_volumes', {}) or {}).get(dev.get('id'))
                    # 曲が自動で切り替わったあとの一時停止・シークで、曲のファイルを引けるように
                    self.ap.resolver = lambda tid: (lambda t: self._ap_source(t) if t else None)(lib.get(int(tid)))
                else:
                    self.conn = cast.Connection(dev['host'], int(dev['port']))
                    self.conn.launch()
                    self.base = self._lan_url(dev['host'])
            except Exception as e:
                self._close()
                raise ApiError(502, f'{dev.get("name", "機器")}につなげませんでした（{e}）')
            self.device = {k: dev.get(k) for k in ('kind', 'name', 'model', 'host', 'port', 'id')}

    def _artwork(self, t):
        """AirPlay の機器に見せるジャケット（600px の JPEG）"""
        c = tags.read_cover(t['path']) if t['has_cover'] else None
        if not c and t.get('folder_cover'):
            fc = lib.folder_cover(os.path.dirname(t['path']))
            if fc:
                with open(fc, 'rb') as f:
                    c = (f.read(), None)
        if not c:
            return None
        try:
            from PIL import Image
            im = Image.open(io.BytesIO(c[0])).convert('RGB')
            im.thumbnail((600, 600))
            out = io.BytesIO()
            im.save(out, 'JPEG', quality=88)
            return out.getvalue()
        except Exception:
            return c[0]

    def _ap_source(self, t):
        """AirPlay で読むファイルとメタデータ。M4A などは画面で読み解いた WAV がなければ None"""
        ap = airplay_mod()
        path = t['path'] if ap.can_read(t['path']) else pcm_path(t)
        if not os.path.isfile(path):
            return None
        meta = ap.Session.make_meta(t['title'] or os.path.splitext(t['file'])[0], t['artist'] or t['albumartist'] or '',
                                    t['album'] or '', t['duration'], self._artwork(t))
        return t['id'], path, meta, t.get('start_time') or 0, t.get('end_time')

    def load(self, t, start=0.0, autoplay=True):
        if self.ap:
            src = self._ap_source(t)
            if not src:
                raise ApiError(409, 'need_pcm')  # 画面で読み解いてから、もう一度
            try:
                self.ap.load(src[0], src[1], start, src[2], autoplay, end=src[4])
            except Exception as e:
                raise ApiError(502, str(e))
            self.track_id = t['id']
            return
        if not self.conn or not self.conn.alive:
            raise ApiError(409, 'キャストしていません')
        base = self.base
        art = f'{base}art/{t["id"]}?v={int(t["mtime"] or 0)}' if (t['has_cover'] or t.get('folder_cover')) else None
        meta = {'title': t['title'] or os.path.splitext(t['file'])[0], 'artist': t['artist'] or t['albumartist'] or '',
                'album': t['album'] or '', 'albumartist': t['albumartist'] or '', 'image': art, 'duration': t['duration']}
        try:
            self.conn.load(f'{base}audio/{t["id"]}', AUDIO_TYPES.get(t['format'], 'audio/mpeg'), meta, start, autoplay)
        except cast.CastError as e:
            raise ApiError(502, str(e))
        self.track_id = t['id']

    def set_next(self, t):
        """次に流す曲（AirPlay は曲のあいだを空けずにつなぐ）。Google Cast は今は使わない"""
        if not self.ap:
            return {'ok': True}
        if t is None:
            self.ap.set_next(None, None, None)
            return {'ok': True}
        src = self._ap_source(t)
        if not src:
            return {'ok': False, 'need_pcm': True}
        self.ap.set_next(*src)
        return {'ok': True}

    def control(self, action, value=None):
        if self.ap:
            try:
                self.ap.control(action, value)
            except Exception as e:
                raise ApiError(502, f'AirPlay の操作ができませんでした（{e}）')
            if action == 'VOLUME' and self.device:
                # 機器ごとの音量を覚えておく
                vols = lib.get_setting('airplay_volumes', {}) or {}
                vols[self.device['id']] = self.ap.volume
                lib.set_setting('airplay_volumes', vols)
            return
        c = self.conn
        if not c or not c.alive:
            raise ApiError(409, 'キャストしていません')
        if action in ('PLAY', 'PAUSE', 'STOP'):
            c.media(action)
        elif action == 'SEEK':
            c.media('SEEK', currentTime=float(value or 0))  # 再生中なら再生のまま、止めていれば止めたまま
        elif action == 'VOLUME':
            c.set_volume(float(value))

    # ---------- グループの中のスピーカー（1 台ずつの音量） ----------

    @staticmethod
    def _zid(x):
        return str(x or '').replace('-', '').lower()

    def members(self, fresh=True):
        c = self.conn
        if not c or not c.alive or self.ap:
            return []
        out = []
        for d in (c.members() if fresh else list(c.zone or [])):
            v = d.get('volume') or {}
            out.append({'id': self._zid(d.get('deviceId')), 'name': d.get('name') or '', 'level': v.get('level'),
                        'muted': bool(v.get('muted'))})
        return sorted(out, key=lambda d: d['name'])

    def member_volume(self, mid, level=None, muted=None):
        """グループの中の 1 台の音量。その機器に直接つないで変える（グループ全体の音量は control の VOLUME）"""
        mid = self._zid(mid)
        c = self.zconn.get(mid)
        if not c or not c.alive:
            if mid not in self.hosts:
                for d in cast.discover(2.5):
                    self.hosts[self._zid(d['id'])] = (d['host'], d['port'])
            if mid not in self.hosts:
                raise ApiError(404, 'そのスピーカーが見つかりませんでした')
            try:
                c = self.zconn[mid] = cast.Connection(*self.hosts[mid])
            except OSError as e:
                raise ApiError(502, f'スピーカーにつなげませんでした（{e}）')
        if level is not None:
            c.set_volume(float(level))
        if muted is not None:
            c.set_mute(muted)
        # グループのつながりにも、すぐ新しい値を見せる（返事の DEVICE_UPDATED を待たずに）
        g = self.conn
        if g and g.zone:
            for d in g.zone:
                if self._zid(d.get('deviceId')) == mid:
                    v = d.setdefault('volume', {})
                    if level is not None:
                        v['level'] = float(level)
                    if muted is not None:
                        v['muted'] = bool(muted)

    def status(self):
        c = self.ap or self.conn
        if not c:
            return {'connected': False}
        zone = self.members(fresh=False) if c is self.conn else []
        return {'connected': c.alive, 'device': self.device, 'track_id': self.track_id, 'zone': zone, **c.now()}

    def _close(self, stop_app=True):
        for z in self.zconn.values():
            z.close(stop_app=False)
        self.zconn = {}
        if self.conn:
            self.conn.close(stop_app)
        if self.ap:
            self.ap.close()
        self.conn = None
        self.ap = None
        self.device = None
        self.track_id = None
        if self.lan:
            self.lan.shutdown()
            self.lan.server_close()
            self.lan = None

    def disconnect(self):
        with self.lock:
            self._close()


CAST = CastManager()
_airplay = []


def airplay_mod():
    """AirPlay の部品は重い（pyatv）ので、はじめて使うときに読む"""
    if not _airplay:
        import airplay
        _airplay.append(airplay)
    return _airplay[0]


def discover_all():
    """Google Cast と AirPlay を同時に探す"""
    found = {}

    def run(key, fn):
        try:
            found[key] = fn(3.0)
        except Exception as e:
            print('機器を探せませんでした:', key, e)
            found[key] = []
    ts = [threading.Thread(target=run, args=('cast', cast.discover)),
          threading.Thread(target=run, args=('airplay', lambda t: airplay_mod().discover(t)))]
    for t in ts:
        t.start()
    for t in ts:
        t.join()
    for d in found.get('cast') or []:
        CAST.hosts[CastManager._zid(d['id'])] = (d['host'], d['port'])
    for d in found.get('cast', []):
        d['kind'] = 'cast'
    return found.get('cast', []) + found.get('airplay', [])


class Server(ThreadingHTTPServer):
    # Windows ではこれが有効だと、使用中のポートにもう1つ立ってしまう
    allow_reuse_address = False
    daemon_threads = True

    def handle_error(self, request, client_address):
        # 画面を閉じたときなどに接続が切れるのはよくあることなので、記録しない
        if isinstance(sys.exc_info()[1], (ConnectionResetError, ConnectionAbortedError, BrokenPipeError)):
            return
        super().handle_error(request, client_address)


URL = f'http://{HOST}:{PORT}/'


WATCH = None   # フォルダの見張り（create_server で始める）


def rescan_from_watch():
    """見張りから：読み込み直して、曲が増えた・変わったら画面へ知らせる"""
    if not lib.scan(auto=True, wait=True):
        return False
    n = lib.status.get('changed') or 0
    if n:
        EVENTS.publish('library', {'changed': n}, to='main')
    return True


BK_WHEN = ('off', 'daily', 'time', 'change')
BK_AUTO = {'seen': None, 'dirty': 0.0, 'msg': ''}   # change：最後に見た読み込みの終わり・変わった時刻、画面に出す一言


def backup_conf():
    removed = lib.get_setting('backup_removed')
    if removed not in ('keep', 'trash', 'delete'):   # 前の設定（backup_mirror：True＝ごみ箱へ）から引き継ぐ
        removed = 'trash' if lib.get_setting('backup_mirror', False) else 'keep'
    when = lib.get_setting('backup_when', 'off')
    return {'dest': lib.get_setting('backup_dest', ''), 'removed': removed, 'mirror': removed != 'keep',
            'when': when if when in BK_WHEN else 'off', 'at': lib.get_setting('backup_at', '03:00')}


def backup_due(c, now=None):
    """いま自動で始めるか（daily＝前から 20 時間・time＝毎日決めた時刻を過ぎて、その時刻からまだしていない・change＝曲が変わって少したった）"""
    now = time.time() if now is None else now
    last = (lib.get_setting('last_backup') or {}).get('at') or 0
    w = c['when']
    if w == 'daily':
        return now - last > 20 * 3600
    if w == 'time':
        try:
            hh, mm = (int(x) for x in str(c['at']).split(':'))
        except ValueError:
            hh, mm = 3, 0
        t = time.localtime(now)
        target = time.mktime((t.tm_year, t.tm_mon, t.tm_mday, hh, mm, 0, 0, 0, -1))
        if target > now:
            target -= 86400
        return last < target
    if w == 'change':
        if not last:
            return True
        return bool(BK_AUTO['dirty']) and now - BK_AUTO['dirty'] >= int(os.environ.get('MP_BACKUP_QUIET', '90'))
    return False


def backup_auto_loop():
    """自動のバックアップ：バックアップ先がつながっていて、決めたときになったら（読み込み・ほかのコピー中は待つ）"""
    time.sleep(int(os.environ.get('MP_BACKUP_FIRST', '120')))
    while True:
        try:
            st = lib.status
            if st.get('finished_at') and st['finished_at'] != BK_AUTO['seen']:   # 読み込みが終わった：曲が増えた・消えた・変わった
                if BK_AUTO['seen'] is not None and st.get('changed'):
                    BK_AUTO['dirty'] = time.time()
                BK_AUTO['seen'] = st['finished_at']
            c = backup_conf()
            if c['when'] != 'off' and c['dest'] and os.path.isdir(c['dest']) and lib.folders() \
                    and not st['scanning'] and not jobs.state['running'] and backup_due(c):
                p = backup.plan(lib.folders(), c['dest'], lib.excludes()['exclude_dirs'], c['removed'], guard=True)
                if p['bytes'] > p['free']:
                    BK_AUTO['msg'] = '自動のバックアップ：バックアップ先の空きが足りません'
                else:
                    print('自動のバックアップを始めます', flush=True)
                    BK_AUTO['dirty'] = 0.0
                    BK_AUTO['msg'] = ''
                    jobs.start('backup', 'バックアップ（自動）', len(p['copy']), p['bytes'],
                               lambda job, p=p, d=c['dest']: backup.run(job, p, lib, d, auto=True))
        except Exception as e:
            BK_AUTO['msg'] = f'自動のバックアップ：{e}'
            print('自動のバックアップ:', e, flush=True)
        time.sleep(int(os.environ.get('MP_BACKUP_EVERY', '30')))


def start_watch():
    global WATCH
    try:
        import watcher
        WATCH = watcher.Watcher(rescan_from_watch)
        WATCH.set_roots(lib.folders())
    except Exception as e:
        print('フォルダを見張れません:', e)


class McpHttp:
    """別の PC の AI（Tailscale など）から使う MCP の HTTP サーバー（mcp_server.py --http）を、アプリから動かす。
    設定は lib の mcp_http：{on, host, port, token, require_token}。127.0.0.1 以外ではトークンを必ず付ける。
    require_token：127.0.0.1 でもトークンを付ける（Tailscale Serve など https の中継は 127.0.0.1 からに見えるため）
    アプリが終われば一緒に終わる（MP_PARENT_PID で親を見張る）"""
    LOG = os.path.join(DATA, 'mcp_http.log')

    def __init__(self):
        self.proc = None
        self.error = ''
        self.lock = threading.Lock()

    def conf(self):
        c = {'on': False, 'host': '127.0.0.1', 'port': 8766, 'token': '', 'require_token': False,
             **(lib.get_setting('mcp_http') or {})}
        if not c['token']:
            c['token'] = secrets.token_urlsafe(32)
            lib.set_setting('mcp_http', c)
        return c

    @staticmethod
    def addresses():
        """待てる場所：この PC だけ＋Tailscale の IP（100.64.0.0/10）。0.0.0.0 は出さない"""
        ips = set()
        try:
            for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
                ips.add(info[4][0])
        except OSError:
            pass
        ts = sorted(ip for ip in ips if ip.startswith('100.') and 64 <= int(ip.split('.')[1]) <= 127)
        return [{'host': '127.0.0.1', 'label': 'この PC だけ（127.0.0.1）'}] + \
               [{'host': ip, 'label': f'Tailscale（{ip}）'} for ip in ts]

    def running(self):
        return self.proc is not None and self.proc.poll() is None

    def status(self):
        c = self.conf()
        host = c['host']
        return {**c, 'running': self.running(), 'error': self.error, 'addresses': self.addresses(),
                'url': f'http://{host}:{c["port"]}/mcp', 'auth': self.auth(c)}

    @staticmethod
    def auth(c):
        return c['host'] != '127.0.0.1' or c.get('require_token') is True

    def stop(self):
        with self.lock:
            p, self.proc = self.proc, None
        if p and p.poll() is None:
            p.terminate()
            try:
                p.wait(5)
            except Exception:
                p.kill()

    def start(self):
        self.stop()
        c = self.conf()
        self.error = ''
        if c['host'] != '127.0.0.1' and c['host'] not in [a['host'] for a in self.addresses()]:
            self.error = f'{c["host"]} がこの PC に見つかりません（Tailscale がつながっていないかも）'
            return False
        env = {**os.environ, 'MP_HTTP_HOST': c['host'], 'MP_URL': URL.rstrip('/'), 'MP_PARENT_PID': str(os.getpid())}
        env.pop('MP_HTTP_TOKEN', None)
        if self.auth(c):
            env['MP_HTTP_TOKEN'] = c['token']   # 外へ出すとき・付けると決めたときはトークンあり
        log = open(self.LOG, 'w', encoding='utf-8')
        try:
            p = subprocess.Popen([sys.executable, os.path.join(BASE, 'mcp_server.py'), '--http', str(int(c['port']))],
                                 env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log, cwd=BASE,
                                 creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        finally:
            log.close()
        try:
            p.wait(1.2)   # すぐ終わったら失敗（ポートが使われているなど）
        except subprocess.TimeoutExpired:
            with self.lock:
                self.proc = p
            return True
        try:
            with open(self.LOG, encoding='utf-8') as f:
                lines = [ln.strip() for ln in f if ln.strip()]
        except OSError:
            lines = []
        msg = lines[-1] if lines else ''
        if 'WinError 10048' in msg or 'Address already in use' in msg:
            msg = f'ポート {c["port"]} はほかのソフトが使っています。別の番号にしてください'
        self.error = msg or '起動できませんでした'
        return False

    def autostart(self):
        if self.conf()['on']:
            threading.Thread(target=self.start, daemon=True).start()


MCP_HTTP = McpHttp()


# ---------- スマホ・ほかの PC から使う（家のネットの窓口） ----------

def device_start(dev, c, body, label):
    """機械への転送を始める（確かめ直してから）。始めたら True、ほかが動いていたら False"""
    import devices
    p = Handler._device_plan(dev, c, body)
    if p['bytes'] > p['free']:
        raise ApiError(400, f"空きが足りません（要る {p['bytes'] / 1e9:.1f}GB・空き {p['free'] / 1e9:.1f}GB）")
    return jobs.start('device', label, len(p['copy']) + len(p['delete']), sum(i['size'] for i in p['copy']),
                      lambda job: devices.run(job, p), dev=dev['id'])


_queue_lock = threading.Lock()


def device_queue_next():
    """順番待ちの転送を前から始める（始められないものは知らせて飛ばす）。前の転送が終わったときに呼ばれる"""
    import devices
    if not _queue_lock.acquire(blocking=False):
        return
    try:
        while not jobs.state['running']:
            q = jobs.pop_queue()
            if not q:
                return
            try:
                while lib.status['scanning']:   # 読み込み中は待つ
                    time.sleep(2)
                dev = next((d for d in devices.list_drives(lib.folders()) if d['id'] == q['dev']), None)
                if not dev:
                    raise ApiError(404, '機械が見つかりません（外されたかもしれません）')
                if not device_start(dev, devices.conf(lib, q['dev']), q['body'], q['label']):
                    with jobs._lock:   # ほかのコピーが先に始まった：前に戻して、それが終わるのを待つ
                        jobs.queue.insert(0, q)
                    return
            except Exception as e:
                jobs.note(f"{q['label']}：{e}")
    finally:
        _queue_lock.release()


jobs.after_idle = lambda: threading.Thread(target=device_queue_next, daemon=True).start()


class RemoteHandler(Handler):
    """家のネット（とTailscale）から使う窓口。出すのは操作の画面・再生の様子・操作・検索・曲の音・ジャケットだけ。
    操作の画面のほかは、合言葉（k）がないと何も返さない。Kanade のふつうの画面・API は出さない"""
    def _check(self, write):
        self._dlna_media = self._dlna_server = False   # 同じつながりで続けて来るので、毎回もどす
        self._role, self._perms, self._hide = '', {}, set()
        import remote_lib
        remote_lib.use_hidden(())   # 同じつながり（スレッド）で続けて来るので、毎回もどす
        remote_lib.use_guest(False)
        url = urlparse(self.path)
        if not write and url.path in ('/', '/remote', '/remote.webmanifest', '/static/icon.png'):
            return
        if url.path.startswith('/rest/'):
            return   # Subsonic 互換：中で自分の合言葉（ユーザー名・パスワード）を確かめる。オフなら 404
        if url.path.startswith('/dlna/'):
            return   # DLNA：合言葉のしくみがない。オンのときだけ（中で確かめる）。見るだけで変えることはできない
        key = str(self.headers.get('X-Kanade-Key') or (parse_qs(url.query).get('k') or [''])[0])
        c = LAN_REMOTE.conf()
        if c['token'] and secrets.compare_digest(key, c['token']):
            self._role, self._perms = 'owner', dict.fromkeys(GUEST_PERMS, True)
        elif c.get('guest_on') and c.get('guest_token') and secrets.compare_digest(key, c['guest_token']):
            self._role, self._perms = 'guest', LanRemote.guest_perms(c)
            self._hide = set(LanRemote.guest_hide(c))
            remote_lib.use_hidden(self._hide)
            remote_lib.use_guest(True)
        else:
            raise ApiError(403, '合言葉が違います（QR コードを読み直してください）')

    def _shown(self, tid):
        """ゲストに見せない種類の曲なら断る（見つからないことにする）"""
        if self._hide:
            t = lib.get(int(tid))
            if not t or t.get('kind', 'music') in self._hide:
                raise ApiError(404, '曲が見つかりません')

    def _need(self, *perms):
        """ゲストの合言葉なら、許可されている操作か確かめる（どれか一つでも許可されていればよい）"""
        if getattr(self, '_role', '') == 'owner':
            return
        if getattr(self, '_role', '') != 'guest' or not any(self._perms.get(p) for p in perms):
            raise ApiError(403, 'ゲストではこの操作はできません')

    def route_get(self, path, q):
        if path == '/':
            self.send_response(302)
            self.send_header('Location', '/remote')
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        if path in ('/remote', '/static/icon.png'):
            fn = 'remote.html' if path == '/remote' else 'icon.png'
            with open(os.path.join(STATIC, fn), 'rb') as f:
                return self._send(200, f.read(), 'text/html; charset=utf-8' if fn.endswith('html') else 'image/png',
                                  {'Cache-Control': 'no-cache'})
        if path == '/r/whoami':
            return self._json({'role': self._role, 'perms': self._perms})
        if path == '/r/state':
            self._need('pc', 'queue')
            return self._json(remote_view_state())
        if path.startswith('/r/lib/'):
            # ライブラリを見る・探す（アルバム・アーティスト・プレイリスト・よく聴く・最近追加・検索）
            import remote_lib
            remote_lib.GROUPS_FN = alias_groups
            remote_lib.RESUME_KINDS = set(resume_kinds())
            remote_lib.VIDEOS_FN = lambda: __import__('videos').find(lib)
            arg = lambda k, d='': (q.get(k) or [d])[0]
            what = path[len('/r/lib/'):]
            remote_lib.use_kind(arg('kind', 'music'))
            if what == 'kinds':
                hk = hidden_kinds()
                return self._json({'kinds': remote_lib.kinds(lib, {k: v for k, v in library.KINDS.items() if k not in hk and k not in self._hide})})
            if what == 'search':
                return self._json(remote_lib.search(lib, arg('q')))
            if what == 'albums':
                return self._json({'albums': remote_lib.albums(lib, arg('sort', 'added'))})
            if what == 'album':
                return self._json(remote_lib.album(lib, arg('key')))
            if what == 'artists':
                return self._json({'artists': remote_lib.artists(lib, arg('by', 'alias'))})
            if what == 'artist':
                return self._json(remote_lib.artist(lib, arg('name'), arg('by', 'alias')))
            if what == 'info':
                o = remote_lib.info(lib, int(arg('id', '0') or 0))
                if self._role != 'owner' and isinstance(o, dict) and o.get('rows'):   # ゲストには PC のフォルダの場所・ラベル（自分のメモ）を見せない
                    o['rows'] = [r for r in o['rows'] if r[0] not in ('フォルダ', 'ラベル')]
                return self._json(o)
            if what == 'labels':
                self._need()
                return self._json({'labels': remote_lib.labels(lib)})
            if what == 'label':
                self._need()
                return self._json(remote_lib.label(lib, arg('name')))
            if what == 'rated':
                return self._json({'tracks': remote_lib.rated(lib)})
            if what == 'playlists':
                return self._json({'playlists': remote_lib.playlists(lib)})
            if what == 'playlist':
                return self._json(remote_lib.playlist(lib, int(arg('id', '0') or 0)))
            if what == 'top':
                return self._json({'tracks': remote_lib.top(lib)})
            if what == 'recent':
                return self._json({'tracks': remote_lib.recent(lib)})
            if what == 'songs':
                return self._json(remote_lib.songs(lib, int(arg('offset', '0') or 0)))
            if what == 'genres':
                return self._json({'genres': remote_lib.genres(lib)})
            if what == 'genre':
                return self._json(remote_lib.genre(lib, arg('name')))
            if what == 'years':
                return self._json({'years': remote_lib.years(lib)})
            if what == 'year':
                return self._json(remote_lib.year(lib, arg('y')))
            if what == 'folder':
                p = arg('path')
                roots = [os.path.normcase(os.path.join(f, '')) for f in lib.get_setting('folders', []) if f]
                if p and ('..' in p.replace('\\', '/').split('/') or not any(os.path.normcase(os.path.join(p, '')).startswith(r) for r in roots)):
                    return self._json({'error': '読み込むフォルダの外は見られません'}, 403)
                return self._json(remote_lib.folder(lib, p))
        if path.startswith('/rest/'):
            return self.subsonic(path, q)
        if path.startswith('/dlna/'):
            return self.dlna_get(path)
        if path == '/r/search':
            return self._json({'tracks': remote_search((q.get('q') or [''])[0])})
        m = re.fullmatch(r'/r/lyrics/(\d+)', path)
        if m:
            self._shown(m.group(1))
            return self._json(remote_lyrics(m.group(1)))
        if path == '/r/phone':
            self._need()
            return self.phone(q)
        m = re.fullmatch(r'/r/dl/(\d+)', path)
        if m:
            self._need('save')
            self._shown(m.group(1))
            return self.download(self._track(m.group(1)))
        if path == '/r/dlzip':
            self._need('save')
            return self.download_zip(q)
        if re.fullmatch(r'/audio/\d+', path):
            self._need('local', 'save')
            self._shown(path.rsplit('/', 1)[1])
            return Handler.route_get(self, path, q)
        if re.fullmatch(r'/(cover|thumb)/\d+', path):
            self._shown(path.rsplit('/', 1)[1])
            return Handler.route_get(self, path, q)
        raise ApiError(404, 'not found')

    @staticmethod
    def _disposition(name):
        """保存するときのファイル名（日本語の名前も。古いブラウザ向けに英数字だけの名前も付ける）"""
        from urllib.parse import quote
        name = re.sub(r'[\\/:*?"<>|\r\n]+', '_', name).strip() or 'kanade'
        ascii_name = re.sub(r'[^A-Za-z0-9._-]+', '_', name).strip('_') or 'kanade'
        return f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}"

    def download(self, t):
        """スマホに保存する（元のファイルそのまま）"""
        path = t['path']
        if not os.path.isfile(path):
            raise ApiError(404, 'ファイルが見つかりません')
        size = os.path.getsize(path)
        self.send_response(200)
        self.send_header('Content-Type', AUDIO_TYPES.get(t['format']) or 'application/octet-stream')
        self.send_header('Content-Length', str(size))
        self.send_header('Content-Disposition', self._disposition(os.path.basename(path)))
        self.end_headers()
        try:
            with open(path, 'rb') as f:
                shutil.copyfileobj(f, self.wfile, 256 * 1024)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def download_zip(self, q):
        """まとめてスマホに保存する（ZIP。縮めない。作りながら送るので、大きさは先に分からない → 送り終えたらつながりを閉じる）"""
        import zipfile
        ids = [int(i) for i in (q.get('ids') or [''])[0].split(',') if i.isdigit()][:3000]
        ts = [t for t in (lib.get(i) for i in ids) if t and os.path.isfile(t['path']) and t.get('kind', 'music') not in self._hide]
        if not ts:
            raise ApiError(404, '曲が見つかりません')
        name = (q.get('name') or ['Kanade'])[0][:120] or 'Kanade'
        # ZIP の中の名前：ファイル名。同じ名前がぶつかったら、フォルダの名前を前に付ける
        base = [os.path.basename(t['path']) for t in ts]
        dup = {b for b in base if base.count(b) > 1}
        arcs, seen = [], set()
        for t, b in zip(ts, base):
            a = f"{os.path.basename(os.path.dirname(t['path']))}/{b}" if b in dup else b
            n = 2
            while a in seen:
                stem, ext = os.path.splitext(b)
                a = f'{stem} ({n}){ext}'
                n += 1
            seen.add(a)
            arcs.append(a)
        self.send_response(200)
        self.send_header('Content-Type', 'application/zip')
        self.send_header('Content-Disposition', self._disposition(name + '.zip'))
        self.send_header('Connection', 'close')
        self.end_headers()
        self.close_connection = True
        try:
            with zipfile.ZipFile(self.wfile, 'w', zipfile.ZIP_STORED, allowZip64=True) as z:
                for t, a in zip(ts, arcs):
                    z.write(t['path'], a)
            self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def subsonic(self, path, q):
        """Subsonic 互換（Symfonium・DSub などのアプリ）。引数は URL と、POST なら application/x-www-form-urlencoded の本文"""
        import subsonic
        subsonic.AUDIO_TYPES = AUDIO_TYPES
        c = LAN_REMOTE.conf()
        if not c.get('subsonic'):
            raise ApiError(404, 'not found')
        plist = {k: list(v) for k, v in q.items()}
        if self.command == 'POST' and 'form-urlencoded' in (self.headers.get('Content-Type') or ''):
            n = int(self.headers.get('Content-Length') or 0)
            if n > 2 * 1024 * 1024:
                raise ApiError(413, 'too large')
            for k, v in parse_qs(self.rfile.read(n).decode('utf-8', 'replace'), keep_blank_values=True).items():
                plist.setdefault(k, []).extend(v)
        p = {k: v[-1] for k, v in plist.items() if v}
        fmt = p.get('f') or 'xml'
        name = path[len('/rest/'):].strip('/')
        if name.endswith('.view'):
            name = name[:-5]

        def send(pair):
            body, ctype = pair
            return self._send(200, body, ctype, {'Access-Control-Allow-Origin': '*'})
        try:
            subsonic.check_auth(c, p)
            out = subsonic.handle(lib, name, p, plist)
        except subsonic.SubError as e:
            return send(subsonic.error(e.code, str(e), fmt))
        except ApiError as e:
            return send(subsonic.error(70 if e.status == 404 else 0, str(e), fmt))
        if isinstance(out, tuple):
            if out[0] == 'audio':
                return self.audio(out[1])
            try:
                return self.art(out[1], 'auto', small=bool(out[2]))
            except ApiError:
                return send(subsonic.error(70, 'Cover art not found', fmt))
        if name in ('setRating', 'scrobble', 'createPlaylist', 'updatePlaylist', 'deletePlaylist'):
            EVENTS.publish('subsonic', {'what': name}, to='main')   # 本体の画面に読み直してもらう
        return send(subsonic.render(out, fmt))

    # ---------- DLNA（テレビなどから） ----------

    def _dlna_on(self):
        import dlna
        import videos
        dlna.AUDIO_TYPES = AUDIO_TYPES
        dlna.VIDEOS_FN = lambda: videos.find(lib)
        dlna.KINDS_FN = lambda: {k: v for k, v in library.KINDS.items() if k != 'music' and k not in hidden_kinds()}
        c = LAN_REMOTE.conf()
        if not c.get('dlna'):
            raise ApiError(404, 'not found')
        return dlna, c

    def end_headers(self):
        if getattr(self, '_dlna_media', False):
            self.send_header('transferMode.dlna.org', 'Streaming')
            self.send_header('contentFeatures.dlna.org', self._dlna_media)
        if getattr(self, '_dlna_server', False):
            import dlna
            self.send_header('Server', dlna.SERVER_HDR)
        super().end_headers()

    def _dlna_log(self, extra=''):
        # 機器がどう聞いてきたか（うまく見えないときに調べる用。本体の /api/dlna-log で見る。覚えるのは最近の 80 件だけ）
        DLNA_LOG.append({'at': time.strftime('%H:%M:%S'), 'from': self.client_address[0], 'm': self.command, 'path': self.path.split('?')[0],
                         'ua': (self.headers.get('User-Agent') or '')[:120], 'x': extra[:300]})
        del DLNA_LOG[:-80]

    def dlna_get(self, path):
        dlna, c = self._dlna_on()
        self._dlna_log(self.headers.get('Range') or '')
        self._dlna_server = True
        xml = 'text/xml; charset="utf-8"'
        if path == '/dlna/desc.xml':
            return self._send(200, dlna.description(c['dlna_uuid'], LAN_REMOTE.dlna_name(), f"http://{c['host']}:{c['port']}").encode('utf-8'), xml)
        if path == '/dlna/cds.xml':
            return self._send(200, dlna.CDS_XML.encode('utf-8'), xml)
        if path == '/dlna/cm.xml':
            return self._send(200, dlna.CM_XML.encode('utf-8'), xml)
        if path == '/dlna/icon.png':
            with open(os.path.join(STATIC, 'icon.png'), 'rb') as f:
                return self._send(200, f.read(), 'image/png')
        m = re.fullmatch(r'/dlna/(video|vart)/([0-9a-f]{16})\.(\w+)', path)
        if m:
            # ミュージックビデオ（動画そのもの・タグのジャケット）
            import videos
            v = next((x for x in videos.find(lib) if x['id'] == m.group(2)), None)
            if not v:
                raise ApiError(404, 'not found')
            if m.group(1) == 'video':
                self._dlna_media = dlna._vprofile(v) + dlna.FLAGS
                return self.audio({'path': v['path'], 'format': v['format']})
            c = tags.read_cover(v['path']) if v.get('taggable') else None
            if not c:
                raise ApiError(404, 'not found')
            return self._send(200, c[0], c[1] or 'image/jpeg')
        m = re.fullmatch(r'/dlna/(audio|art)/(\d+)\.(\w+)', path)
        if m:
            t = self._track(m.group(2))
            if m.group(1) == 'audio':
                self._dlna_media = dlna.protocol(t['format']).split(':', 3)[3]
                return self.audio(t)
            self._dlna_media = 'DLNA.ORG_PN=JPEG_TN;DLNA.ORG_OP=01;DLNA.ORG_FLAGS=00f00000000000000000000000000000'
            return self.art(t, 'auto', small=True)
        raise ApiError(404, 'not found')

    def dlna_post(self, path):
        dlna, c = self._dlna_on()
        self._dlna_server = True
        m = re.fullmatch(r'/dlna/(cds|cm)/control', path)
        if not m:
            raise ApiError(404, 'not found')
        n = int(self.headers.get('Content-Length') or 0)
        if n > 256 * 1024:
            raise ApiError(413, 'too large')
        body = self.rfile.read(n)
        xml = 'text/xml; charset="utf-8"'
        act = (self.headers.get('SOAPACTION') or self.headers.get('SOAPAction') or '').strip('"').rsplit('#', 1)[-1]
        args = re.findall(rb'<(ObjectID|BrowseFlag|ContainerID|SearchCriteria|StartingIndex|RequestedCount)>([^<]*)<', body)
        self._dlna_log(act + ' ' + ' '.join(f'{k.decode()}={v.decode("utf-8", "replace")}' for k, v in args))
        try:
            out = dlna.soap(lib, m.group(1), self.headers.get('SOAPACTION') or self.headers.get('SOAPAction'), body,
                            f"http://{c['host']}:{c['port']}")
        except dlna.SoapError as e:
            return self._send(500, dlna.fault(e.code, str(e)), xml)
        return self._send(200, out, xml)

    def do_SUBSCRIBE(self):
        # 変化のお知らせ（イベント）は送らないが、断ると止まる機器があるので受けたことにする
        try:
            self._dlna_on()
        except ApiError:
            return self._send(404)
        sid = self.headers.get('SID') or f'uuid:{uuid_mod.uuid4()}'
        self._send(200, b'', 'text/plain', {'SID': sid, 'TIMEOUT': 'Second-1800'})

    def do_UNSUBSCRIBE(self):
        self._send(200, b'', 'text/plain')

    def phone(self, q):
        """スマホで流している曲を知らせてもらう（MacroDroid などの「HTTP リクエスト」から）。
        title・artist・app を URL か本文（フォーム・JSON）で。clear=1 か title が空なら消す"""
        p = {k: v[-1] for k, v in q.items() if v}
        if self.command == 'POST':
            n = int(self.headers.get('Content-Length') or 0)
            if n > 64 * 1024:
                raise ApiError(413, 'too large')
            raw = self.rfile.read(n).decode('utf-8', 'replace') if n else ''
            if raw.lstrip().startswith('{'):
                try:
                    b = json.loads(raw)
                    p.update({k: v for k, v in b.items() if isinstance(v, (str, int, float))} if isinstance(b, dict) else {})
                except ValueError:
                    raise ApiError(400, 'JSON が読めません')
            elif raw:
                p.update({k: v[-1] for k, v in parse_qs(raw, keep_blank_values=True).items()})
        title = '' if str(p.get('clear') or '') in ('1', 'true') else p.get('title')
        # MacroDroid で値が入らなかったときの「[not_title]」などはそのまま来るので捨てる
        bad = lambda v: re.fullmatch(r'\[[a-z_]+\]', str(v or '').strip()) is not None
        phone_set('' if bad(title) else title, '' if bad(p.get('artist')) else p.get('artist'), p.get('app'))
        return self._json({'ok': True, 'phone': phone_now()})

    def route_post(self, path, q):
        if path == '/r/phone':
            self._need()
            return self.phone(q)
        if path.startswith('/dlna/'):
            return self.dlna_post(path)
        if path.startswith('/rest/'):
            return self.subsonic(path, q)
        if path == '/r/rate':
            # 評価（★0〜5）。PC の画面にも知らせて読み直してもらう
            self._need('rate')
            b = self._body()
            tid = int(b.get('id') or 0)
            if not lib.get(tid):
                raise ApiError(404, '曲が見つかりません')
            self._shown(tid)
            lib.set_user([tid], {'rating': max(0, min(5, int(b.get('rating') or 0)))})
            EVENTS.publish('subsonic', {}, to='main')
            return self._json({'ok': True})
        if path == '/r/labels':
            # ラベルを足す・外す（自分用の合言葉だけ。名前を変える・消すは PC で）
            self._need()
            b = self._body()
            ids = [int(i) for i in (b.get('ids') or []) if str(i).isdigit() and lib.get(int(i))][:5000]
            if not ids:
                raise ApiError(400, '曲がありません')
            self.labels_api({'ids': ids, 'add': [str(x) for x in b.get('add') or []][:20], 'remove': [str(x) for x in b.get('remove') or []][:20]})
            import remote_lib
            remote_lib.forget()
            EVENTS.publish('subsonic', {}, to='main')
            return
        if path == '/r/resume':
            # この機械で聴いたときの、続きから再生する位置（pos 0 で消す。ids でまとめて消す）。ゲストは残さない
            self._need()
            b = self._body()
            ids = [int(i) for i in (b.get('ids') or [b.get('id')]) if str(i).isdigit()][:5000]
            pos = float(b.get('pos') or 0)
            lib.set_user(ids, {'resume_pos': pos if pos > 0 else None})
            if b.get('final') or not pos:   # 止めた・曲を変えた・消したとき：PC の画面にも読み直してもらう（再生中の 10 秒ごとは知らせない）
                import remote_lib
                remote_lib.forget()
                EVENTS.publish('subsonic', {}, to='main')
            return self._json({'ok': True})
        if path == '/r/playlist-add':
            # プレイリストに足す（name があれば新しく作る）
            self._need('playlist')
            b = self._body()
            ids = [int(i) for i in (b.get('ids') or []) if str(i).isdigit() and lib.get(int(i))][:5000]
            if self._hide:
                ids = [i for i in ids if lib.get(i).get('kind', 'music') not in self._hide]
            if not ids:
                raise ApiError(400, '曲がありません')
            name = str(b.get('name') or '').strip()[:200]
            if name:
                lib.create_playlist(name, ids)
                added = len(ids)
            else:
                p = next((p for p in lib.playlists() if p['id'] == int(b.get('pid') or 0) and not p['rule']), None)
                if not p:
                    raise ApiError(404, 'プレイリストが見つかりません')
                added = lib.add_playlist_items(p['id'], ids)
            EVENTS.publish('subsonic', {}, to='main')
            return self._json({'ok': True, 'added': added})
        if path == '/r/cmd':
            b = self._body()
            cmd = b.get('cmd')
            if cmd not in REMOTE_CMDS - {'open_main', 'lyrics'}:
                raise ApiError(400, '知らない操作です')
            self._need('queue' if cmd in ('queue_ids', 'queue_remove', 'queue_move', 'queue_clear_after') else 'pc')
            arg = b.get('arg')
            if cmd in ('play_ids', 'queue_ids'):
                arg = {**(arg if isinstance(arg, dict) else {}), 'from': 'remote'}
                if self._hide:   # ゲストに見せない種類の曲は流さない
                    ids = [i for i in (arg.get('ids') or []) if str(i).isdigit() and (t := lib.get(int(i))) and t.get('kind', 'music') not in self._hide]
                    if not ids:
                        raise ApiError(404, '曲が見つかりません')
                    arg['ids'] = ids
            remote_command(cmd, arg)
            return self._json({'ok': True})
        raise ApiError(404, 'not found')


def remote_state_lean():
    """再生の様子（キューを除く。ミニプレイヤー・AI 向け）"""
    return {k: v for k, v in (REMOTE['state'] or {}).items() if k not in ('queue', 'qi')} if REMOTE['state'] else REMOTE['state']


def _remote_track(t):
    return {'id': t['id'], 'title': t.get('title') or os.path.splitext(t.get('file') or '')[0], 'artist': t.get('artist') or t.get('albumartist') or '',
            'album': t.get('album') or '', 'duration': t.get('duration') or 0, 'rating': t.get('rating') or 0}


def remote_lyrics(tid):
    """スマホの画面の歌詞：タグの歌詞・同じ名前の .lrc（時刻つきを先に）。なければ、PC でネットを使う設定ならネットから"""
    t = lib.get(int(tid))
    if not t or not os.path.isfile(t['path']):
        return {'text': ''}
    cands = []
    try:
        cands.append(tags.read_extra(t['path']).get('lyrics') or '')
    except Exception:
        pass
    p = os.path.splitext(t['path'])[0] + '.lrc'
    if os.path.isfile(p):
        raw = open(p, 'rb').read()
        for enc in ('utf-8-sig', 'cp932'):
            try:
                cands.append(raw.decode(enc))
                break
            except UnicodeDecodeError:
                continue
    cands = [c for c in cands if c.strip()]
    synced = [c for c in cands if re.search(r'\[\d+:\d+', c)]
    text = (synced or cands or [''])[0]
    if not text and (REMOTE['state'] or {}).get('lyrics_online') is not False:
        try:
            o = LYRICS.lookup(t)
            if o.get('found'):
                text = o.get('synced') or o.get('plain') or ''
        except Exception:
            pass
    offset = float(t.get('lyrics_offset') or 0)
    return {'text': text, 'offset': offset}


def remote_view_state():
    """スマホの画面に出す：再生の様子と、キュー（今の曲のまわり）"""
    st = dict(REMOTE['state'] or {})
    ids = st.pop('queue', None) or []
    qi = st.get('qi', -1)
    lo = max(0, qi - 30) if isinstance(qi, int) else 0
    items = []
    for n, tid in enumerate(ids[lo:lo + 200], start=lo):
        t = lib.get(int(tid)) if str(tid).isdigit() else None
        items.append({'i': n, **(_remote_track(t) if t else {'id': None, 'title': 'ミュージックビデオ', 'artist': '', 'album': '', 'duration': 0})})
    for k in ('lyric', 'lyric_next', 'has_lyrics'):
        st.pop(k, None)
    st['now'] = time.time()   # 位置（pos）を測った時刻 at からの経過を、スマホの時計に関係なく数えられるように
    cur = lib.get(int(st['id'])) if str(st.get('id') or '').isdigit() else None
    st['rating'] = (cur or {}).get('rating') or 0
    # スリープタイマー：あと何秒か（スマホの時計がずれていても合うように、この PC の時計で数える）
    st['sleep_left'] = max(0, round((st.pop('sleep_at', 0) or 0) - time.time())) if st.get('sleep_at') else 0
    return {**st, 'queue': items, 'queue_len': len(ids)}


def remote_search(q):
    """曲名・アーティスト・アルバムで探す（空白で区切ると全部含む）。80 曲まで"""
    import unicodedata
    norm = lambda s: unicodedata.normalize('NFKC', str(s or '')).lower()
    words = [w for w in norm(q).split() if w]
    if not words:
        return []
    out = []
    for t in lib.all():
        hay = norm(' '.join(str(t.get(k) or '') for k in ('title', 'artist', 'albumartist', 'album', 'composer', 'file')))
        if all(w in hay for w in words):
            out.append(t)
    out.sort(key=lambda t: (norm(t.get('albumartist') or t.get('artist')), norm(t.get('album')), t.get('disc') or 1, t.get('track') or 0))
    return [_remote_track(t) for t in out[:80]]


GUEST_PERMS = ('local', 'pc', 'queue', 'playlist', 'rate', 'save')
GUEST_DEFAULT = {'local': True, 'pc': True, 'queue': True, 'playlist': False, 'rate': False, 'save': False}


class LanRemote:
    """設定でオンにしたときだけ、家のネットの住所で RemoteHandler を待つ。設定は lib の lan_remote：{on, host, port, token}
    ゲスト用（guest_on・guest_token・guest_perms）は友だちなどに渡す別の合言葉。できることを guest_perms で選ぶ"""
    def __init__(self):
        self.server = None
        self.error = ''
        self.ssdp = None
        self.dlna_error = ''
        self.lock = threading.Lock()

    def conf(self):
        return {'on': False, 'host': '', 'port': 8767, 'token': '', 'subsonic': False, 'ss_user': 'kanade', 'ss_pass': '',
                'dlna': False, 'dlna_uuid': '', 'guest_on': False, 'guest_token': '', 'guest_perms': {},
                **(lib.get_setting('lan_remote') or {})}

    @staticmethod
    def guest_hide(c):
        return [k for k in (c.get('guest_hide') or []) if k in library.KINDS and k != 'music']

    @staticmethod
    def guest_perms(c):
        g = c.get('guest_perms') if isinstance(c.get('guest_perms'), dict) else {}
        return {k: bool(g.get(k, GUEST_DEFAULT[k])) for k in GUEST_PERMS}

    @staticmethod
    def dlna_name():
        return f'Kanade（{socket.gethostname()}）'

    def sync_dlna(self):
        """DLNA の「見つけてもらう」を、設定と窓口に合わせて始める・止める"""
        import dlna
        c = self.conf()
        want = bool(self.server and c.get('dlna') and c.get('dlna_uuid'))
        cur = self.ssdp
        if cur and (not want or (cur.host, cur.port) != (c['host'], int(c['port']))):
            cur.stop()
            self.ssdp = cur = None
        if want and not cur:
            sd = dlna.Ssdp(c['host'], int(c['port']), c['dlna_uuid'])
            self.dlna_error = '' if sd.start() else sd.error
            self.ssdp = sd if sd.alive else None
        if not want:
            self.dlna_error = ''

    @staticmethod
    def addresses():
        """待てる場所：家のネット（192.168.・10.・172.16〜31.）と Tailscale（100.64〜127.）。外のネットの住所は出さない"""
        ips = set()
        try:
            for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
                ips.add(info[4][0])
        except OSError:
            pass
        out = []
        for ip in sorted(ips):
            a, b = (int(x) for x in ip.split('.')[:2])
            if a == 192 and b == 168 or a == 10 or a == 172 and 16 <= b <= 31:
                out.append({'host': ip, 'label': f'家のネット（{ip}）'})
            elif a == 100 and 64 <= b <= 127:
                out.append({'host': ip, 'label': f'Tailscale（{ip}）'})
        if os.environ.get('KANADE_LAN_LOOPBACK'):   # 確かめ用（ファイアウォールの確認を出さない）
            out.insert(0, {'host': '127.0.0.1', 'label': '確かめ用（127.0.0.1）'})
        return out

    def status(self):
        c = self.conf()
        url = f"http://{c['host']}:{c['port']}/remote?k={c['token']}" if c['host'] and c['token'] else ''
        gurl = f"http://{c['host']}:{c['port']}/remote?k={c['guest_token']}" if c['host'] and c['guest_token'] and c['guest_on'] else ''
        return {'on': c['on'], 'host': c['host'], 'port': c['port'], 'running': self.server is not None, 'error': self.error,
                'addresses': self.addresses(), 'url': url,
                'guest_on': bool(c['guest_on']), 'guest_url': gurl, 'guest_perms': self.guest_perms(c),
                'guest_hide': self.guest_hide(c), 'kinds': [[k, v] for k, v in library.KINDS.items() if k != 'music'],
                'subsonic': c['subsonic'], 'ss_user': c['ss_user'], 'ss_pass': c['ss_pass'],
                'ss_url': f"http://{c['host']}:{c['port']}" if c['host'] else '',
                'dlna': c['dlna'], 'dlna_name': self.dlna_name(), 'dlna_running': bool(self.ssdp), 'dlna_error': self.dlna_error}

    def start(self):
        with self.lock:
            self.stop_locked()
            c = self.conf()
            if not c['on']:
                return
            hosts = [a['host'] for a in self.addresses()]
            if c['host'] not in hosts:
                self.error = 'この PC の家のネットの住所が見つかりません（Wi-Fi・有線につないでから、住所を選び直してください）'
                return
            if not c['token']:
                c['token'] = secrets.token_urlsafe(18)
                lib.set_setting('lan_remote', c)
            try:
                self.server = Server((c['host'], int(c['port'])), RemoteHandler)
            except OSError as e:
                self.error = f"ポート {c['port']} で待てません（{e.strerror or e}）"
                return
            self.error = ''
            threading.Thread(target=self.server.serve_forever, daemon=True).start()
            self.sync_dlna()

    def stop_locked(self):
        if self.ssdp:
            self.ssdp.stop()
            self.ssdp = None
        if self.server:
            s, self.server = self.server, None
            threading.Thread(target=lambda: (s.shutdown(), s.server_close()), daemon=True).start()

    def stop(self):
        with self.lock:
            self.stop_locked()

    def set(self, body):
        c = self.conf()
        before = (c['on'], c['host'], c['port'], c['token'])
        if 'host' in body:
            if body['host'] and body['host'] not in [a['host'] for a in self.addresses()]:
                raise ApiError(400, 'その場所では待てません')
            c['host'] = body['host']
        if 'port' in body:
            p = int(body['port'])
            if not 1024 <= p <= 65535 or p in (PORT, MCP_HTTP.conf().get('port')):
                raise ApiError(400, f'ポートは 1024〜65535（Kanade の {PORT}・AI 連携のポート以外）')
            c['port'] = p
        if body.get('new_token') or not c['token']:
            c['token'] = secrets.token_urlsafe(18)
        if 'guest_on' in body:
            c['guest_on'] = bool(body['guest_on'])
        if body.get('guest_new_token') or (c['guest_on'] and not c['guest_token']):
            c['guest_token'] = secrets.token_urlsafe(18)   # 作り直すと前のゲスト用 QR コードは使えなくなる
        if isinstance(body.get('guest_hide'), list):
            c['guest_hide'] = self.guest_hide({'guest_hide': body['guest_hide']})
        if isinstance(body.get('guest_perms'), dict):
            g = self.guest_perms(c)
            g.update({k: bool(v) for k, v in body['guest_perms'].items() if k in GUEST_PERMS})
            c['guest_perms'] = g
        if 'subsonic' in body:
            c['subsonic'] = bool(body['subsonic'])
        if 'dlna' in body:
            c['dlna'] = bool(body['dlna'])
        if c['dlna'] and not c['dlna_uuid']:
            c['dlna_uuid'] = str(uuid_mod.uuid4())
        if body.get('ss_new_pass') or (c['subsonic'] and not c['ss_pass']):
            # 打ちやすいように、まぎらわしい字（0・O・1・l など）を使わない 12 文字
            abc = 'abcdefghjkmnpqrstuvwxyz23456789'
            c['ss_pass'] = ''.join(secrets.choice(abc) for _ in range(12))
        if 'on' in body:
            c['on'] = bool(body['on'])
        if c['on'] and not c['host']:
            addrs = self.addresses()
            c['host'] = addrs[0]['host'] if addrs else ''
        lib.set_setting('lan_remote', c)
        # 窓口を開き直すのは、場所・ポートなどが変わったときだけ（Subsonic のオン・オフやパスワードは、そのまま次の問い合わせから効く）
        if not c['on']:
            self.stop()
        elif (c['on'], c['host'], c['port'], c['token']) != before or not self.server:
            self.start()
        else:
            with self.lock:
                self.sync_dlna()
        return self.status()


LAN_REMOTE = LanRemote()


def create_server():
    """サーバーを作る。もう動いていれば None"""
    try:
        server = Server((HOST, PORT), Handler)
    except OSError:
        return None
    if lib.folders():
        lib.scan()
    start_watch()
    threading.Thread(target=backup_auto_loop, daemon=True, name='backup-auto').start()
    threading.Timer(30, SCROBBLER.flush).start()   # 前に送れなかった再生の記録を送る
    LAN_REMOTE.start()   # 設定で「スマホ・ほかの PC から使う」をオンにしていれば
    return server


def main():
    """開発用：ブラウザで開く。ふだんは app.py（アプリのウィンドウ）を使う"""
    server = create_server()
    if not server:
        webbrowser.open(URL)
        return
    print(f'Kanade: {URL}')
    if '--no-browser' not in sys.argv:
        webbrowser.open(URL)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == '__main__':
    main()
