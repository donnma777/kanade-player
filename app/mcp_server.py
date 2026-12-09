"""Kanade（音楽プレイヤー）の MCP サーバー（Claude Desktop・Claude Code などの AI から操作する）。
標準ライブラリだけで MCP（stdio・JSON-RPC 2.0、1 行 1 メッセージ）を話し、動いているアプリ（127.0.0.1:8765）の API を呼ぶ。

AI はタグを直接書き換えない：propose_tag_changes は「変更案」をアプリへ届けるだけで、
ユーザーが画面で承認したものだけが保存される。ファイルの削除・移動・整理の道具は出さない。

つなぎ方（Claude Desktop の claude_desktop_config.json）：
  "mcpServers": { "kanade": { "command": "<このフォルダ>\\.venv\\Scripts\\python.exe",
                                     "args": ["<このフォルダ>\\app\\mcp_server.py"] } }

HTTP（Streamable HTTP）で待つ：python app\\mcp_server.py --http 8766   → http://127.0.0.1:8766/mcp
  MP_HTTP_HOST  待つ IP（既定 127.0.0.1。Tailscale で使うときはその PC の Tailscale の IP。0.0.0.0 は勧めない）
  MP_HTTP_TOKEN 決めると「Authorization: Bearer <トークン>」が合うときだけ受け付ける（未設定なら認証なし）
"""
import json
import os
import re
import sys
import unicodedata
import urllib.error
import urllib.request

def _base_url():
    if os.environ.get('MP_URL'):   # 確かめ用・別の PC から使うとき
        return os.environ['MP_URL']
    try:
        import portconf   # 設定でポートを変えていれば、そのポート
        return f'http://127.0.0.1:{portconf.read()}'
    except Exception:
        return 'http://127.0.0.1:8765'


BASE_URL = _base_url()
PROTOCOL = '2025-06-18'
FIELDS = ['title', 'artist', 'album', 'albumartist', 'track', 'tracktotal', 'disc', 'disctotal', 'year', 'genre',
          'composer', 'lyricist', 'comment', 'grouping', 'bpm', 'copyright', 'publisher', 'originalartist',
          'titlesort', 'artistsort', 'albumsort', 'albumartistsort', 'lyrics']


class AppError(Exception):
    pass


def call(path, body=None, timeout=30):
    data = None
    headers = {}
    if body is not None:
        data = json.dumps(body, ensure_ascii=False).encode('utf-8')
        headers.update({'Content-Type': 'application/json', 'X-MP': '1'})
    req = urllib.request.Request(BASE_URL + path, data=data, headers=headers, method='POST' if body is not None else 'GET')
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode('utf-8'))
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read().decode('utf-8')).get('error')
        except Exception:
            msg = str(e)
        raise AppError(msg or str(e))
    except (urllib.error.URLError, ConnectionError, TimeoutError):
        raise AppError('Kanade（音楽プレイヤー）のアプリが開いていません。アプリを開いてから、もう一度試してください。')


def norm(s):
    return unicodedata.normalize('NFKC', str(s or '')).lower()


def brief(t):
    """一覧で返す 1 曲（短く）"""
    return {k: t.get(k) for k in ('id', 'title', 'artist', 'album', 'albumartist', 'track', 'disc', 'year', 'genre',
                                  'composer', 'format', 'duration', 'rating', 'play_count') if t.get(k) not in (None, '')}


def all_tracks():
    return call('/api/tracks')['tracks']


# ---------- 道具 ----------

def t_search_tracks(a):
    words = [norm(w) for w in re.split(r'\s+', a.get('query') or '') if w]
    filt = {k: norm(a[k]) for k in ('artist', 'album', 'albumartist', 'genre', 'title', 'composer') if a.get(k)}
    year = str(a.get('year') or '')
    missing = a.get('missing')
    if missing and missing not in FIELDS:
        raise AppError(f'missing には次のどれかを入れてください: {", ".join(FIELDS)}')
    out = []
    for t in all_tracks():
        hay = norm(' '.join(str(t.get(k) or '') for k in ('title', 'artist', 'albumartist', 'album', 'genre', 'composer', 'year', 'file')))
        if any(w not in hay for w in words):
            continue
        if any(v not in norm(t.get(k)) for k, v in filt.items()):
            continue
        if year and not str(t.get('year') or '').startswith(year):
            continue
        if missing and str(t.get(missing) or '').strip() and missing in t:
            continue
        out.append(t)
    out.sort(key=lambda t: (norm(t.get('albumartist') or t.get('artist')), norm(t.get('album')), t.get('disc') or 1, t.get('track') or 0))
    limit = max(1, min(500, int(a.get('limit') or 100)))
    note = ''
    if missing and missing not in ('title', 'artist', 'album', 'albumartist', 'genre', 'year', 'composer', 'track', 'disc'):
        note = f'「{missing}」は一覧に入っていない項目なので、絞り込めていません。get_tracks で確かめてください。'
    return {'total': len(out), 'tracks': [brief(t) for t in out[:limit]], **({'note': note} if note else {})}


def t_get_tracks(a):
    ids = [int(i) for i in (a.get('ids') or [])][:100]
    if not ids:
        raise AppError('ids を入れてください（100 曲まで）')
    res = []
    for i in ids:
        try:
            r = call(f'/api/tracks/{i}/tags')
            tg = r['tags']
            if not a.get('include_lyrics'):
                tg.pop('lyrics', None)
            res.append({'id': r['id'], 'format': r['format'], 'duration': r['duration'], 'file': r['path'].split('\\')[-1],
                        'tags': {k: v for k, v in tg.items() if v != '' or k in ('composer', 'lyricist', 'genre', 'year')}})
        except AppError as e:
            res.append({'id': i, 'error': str(e)})
    return {'tracks': res}


def t_list_albums(a):
    q = norm(a.get('query'))
    albums = {}
    for t in all_tracks():
        key = (t.get('albumartist') or t.get('artist') or '', t.get('album') or '')
        al = albums.setdefault(key, {'album': key[1], 'albumartist': key[0], 'year': '', 'genre': '', 'track_ids': []})
        al['track_ids'].append(t['id'])
        al['year'] = al['year'] or str(t.get('year') or '')[:4]
        al['genre'] = al['genre'] or (t.get('genre') or '')
    out = [al for al in albums.values() if not q or q in norm(al['album'] + ' ' + al['albumartist'])]
    out.sort(key=lambda al: (norm(al['albumartist']), norm(al['album'])))
    limit = max(1, min(500, int(a.get('limit') or 100)))
    for al in out:
        al['tracks'] = len(al['track_ids'])
    return {'total': len(out), 'albums': out[:limit]}


def t_list_playlists(a):
    pls = call('/api/playlists')['playlists']
    return {'playlists': [{'id': p['id'], 'name': p['name'], 'note': p.get('note') or '', 'auto': bool(p.get('rule')),
                           'rule': p.get('rule'), 'tracks': len(p['ids']), 'track_ids': p['ids'][:500]} for p in pls]}


def t_now_playing(a):
    st = call('/api/remote/state')
    if not st:
        return {'playing': False, 'message': '再生していません'}
    return {k: st.get(k) for k in ('id', 'title', 'artist', 'album', 'playing', 'pos', 'dur', 'volume', 'shuffle', 'repeat', 'lyric')}


def t_propose_tag_changes(a):
    changes = a.get('changes') or []
    return call('/api/ai/proposals', {'note': a.get('note') or '', 'changes': changes}, timeout=120)


def t_list_artist_aliases(a):
    """登録済みの名義と、まだどこにも入っていない名前（曲の多い順）"""
    s = call('/api/settings')
    groups = s.get('artist_aliases') or []
    ignored = {norm(x) for x in (s.get('alias_marks') or {}).get('ignored') or []}
    q = norm(a.get('query'))
    limit = max(1, min(int(a.get('limit') or 200), 2000))
    hit = lambda names: not q or any(q in norm(n) for n in names)
    inside = {norm(n) for g in groups for n in [g.get('name'), *g.get('display', []), *g.get('aliases', []), *g.get('units', [])] if n}
    counts = {}
    for t in all_tracks():
        for n in {t.get(k) for k in ('artist', 'albumartist', 'composer', 'lyricist') if t.get(k)}:
            counts[n] = counts.get(n, 0) + 1
    loose = sorted(((n, c) for n, c in counts.items() if norm(n) not in inside and norm(n) not in ignored and hit([n])),
                   key=lambda x: (-x[1], x[0]))
    out = {'groups': [g for g in groups if hit([g.get('name'), *g.get('display', []), *g.get('aliases', []), *g.get('units', [])])][:limit],
           'groups_total': len(groups)}
    if a.get('include_unregistered', True):
        out['unregistered'] = [{'name': n, 'songs': c} for n, c in loose[:limit]]
        out['unregistered_total'] = len(loose)
    return out


def t_propose_artist_aliases(a):
    return call('/api/ai/alias-proposals', {'note': a.get('note') or '', 'groups': a.get('groups') or []}, timeout=60)


def t_proposal_status(a):
    pid = int(a.get('id') or 0)
    for p in call('/api/ai/proposals')['proposals']:
        if p['id'] == pid:
            kind = p.get('kind') or 'tags'
            return {'id': pid, 'kind': kind, 'status': p['status'], ('groups' if kind == 'aliases' else 'tracks'): len(p['changes']),
                    'applied_ids': p.get('applied_ids', [])}
    raise AppError('その番号の変更案はありません')


def t_player(a):
    action = a.get('action')
    if action not in ('play', 'pause', 'toggle', 'next', 'prev', 'stop'):
        raise AppError('action は play・pause・toggle・next・prev・stop のどれか')
    r = call('/api/remote/cmd', {'cmd': action})
    if not r.get('main'):
        raise AppError('アプリの画面が開いていません')
    return {'ok': True}


def t_play_tracks(a):
    ids = [int(i) for i in (a.get('ids') or [])][:1000]
    if not ids:
        raise AppError('ids を入れてください')
    mode = a.get('mode') or 'play'
    cmd = {'play': 'play_ids', 'next': 'queue_ids', 'queue': 'queue_ids'}.get(mode)
    if not cmd:
        raise AppError('mode は play・next・queue のどれか')
    r = call('/api/remote/cmd', {'cmd': cmd, 'arg': {'ids': ids, 'next': mode == 'next'}})
    if not r.get('main'):
        raise AppError('アプリの画面が開いていません')
    return {'ok': True, 'count': len(ids)}


def t_create_playlist(a):
    name = str(a.get('name') or '').strip()
    if not name:
        raise AppError('name を入れてください')
    ids = [int(i) for i in (a.get('ids') or [])]
    r = call('/api/playlists', {'name': name, 'ids': ids})
    if a.get('note'):
        call(f'/api/playlists/{r["id"]}/note', {'note': a['note']})
    return {'id': r['id'], 'name': name, 'tracks': len(ids)}


TOOLS = {
    'search_tracks': (t_search_tracks, '曲を探す。query は曲名・アーティスト・アルバムなどにまとめて当てる言葉（空白区切りで全部含む）。'
                      'artist・album・genre などで列ごとに絞れる。missing に項目名（composer など）を入れると、その項目が空の曲だけ。', {
        'query': {'type': 'string', 'description': '言葉（空白区切り）'},
        'artist': {'type': 'string'}, 'album': {'type': 'string'}, 'albumartist': {'type': 'string'},
        'title': {'type': 'string'}, 'genre': {'type': 'string'}, 'composer': {'type': 'string'},
        'year': {'type': 'string', 'description': '年（前方一致。例 2016）'},
        'missing': {'type': 'string', 'description': '空の項目で探す（title・artist・album・albumartist・genre・year・composer・track・disc）'},
        'limit': {'type': 'integer', 'description': '最大件数（既定 100、最大 500）'}}, []),
    'get_tracks': (t_get_tracks, '曲のタグを全部読む（基本＋作曲者・作詞者・並べ替えの読みなど）。変更案を作る前に、今の値をここで確かめる。', {
        'ids': {'type': 'array', 'items': {'type': 'integer'}, 'description': '曲の id（100 曲まで）'},
        'include_lyrics': {'type': 'boolean', 'description': '歌詞も含める（長いので既定は含めない）'}}, ['ids']),
    'list_albums': (t_list_albums, 'アルバムの一覧（アルバムアーティスト・年・ジャンル・曲の id）。', {
        'query': {'type': 'string'}, 'limit': {'type': 'integer'}}, []),
    'list_playlists': (t_list_playlists, 'プレイリストの一覧（説明・自動のプレイリストの条件・曲の id）。', {}, []),
    'now_playing': (t_now_playing, '今再生している曲と再生の様子。', {}, []),
    'propose_tag_changes': (t_propose_tag_changes,
                            'タグの変更案をアプリへ届ける。ファイルはすぐには書き換わらず、ユーザーがアプリの画面で差分を見て承認したものだけ保存される。'
                            f'fields に使える項目: {", ".join(FIELDS)}。空文字はその項目を消す。書かない項目は変わらない。'
                            '自信のない値は入れないこと。note に、何をどう調べて変えたかを短く書く。', {
        'changes': {'type': 'array', 'description': '[{id, fields: {項目: 新しい値}}]', 'items': {'type': 'object', 'properties': {
            'id': {'type': 'integer'}, 'fields': {'type': 'object', 'additionalProperties': {'type': 'string'}}}, 'required': ['id', 'fields']}},
        'note': {'type': 'string', 'description': 'ユーザーに見せる説明（何を・なぜ）'}}, ['changes']),
    'list_artist_aliases': (t_list_artist_aliases, 'アーティスト名義（同じ人の別名義のまとまり）の登録と、まだどこにも入っていない名前（ライブラリの曲の多い順。'
                            'ユーザーが「登録しない」にした名前は除く）。名義の案を作る前に、今の登録をここで確かめる。', {
        'query': {'type': 'string', 'description': '名前で絞り込む（部分一致）'},
        'include_unregistered': {'type': 'boolean', 'description': 'まだ入っていない名前も返す（既定 true）'},
        'limit': {'type': 'integer', 'description': 'それぞれの最大件数（既定 200、最大 2000）'}}, []),
    'propose_artist_aliases': (t_propose_artist_aliases,
                               'アーティスト名義の案をアプリへ届ける。すぐには登録されず、ユーザーが画面で承認したものだけ今の登録に混ぜる（同じ名前があるまとまりには足す）。'
                               '1 つのまとまり＝1 人（または 1 組）。display：一覧に出す名前（ふつう 1 つ）、name：本名など、aliases：その人ひとりの別名義・表記ゆれ、'
                               'units：その人が加わっているユニット・合作の名前。'
                               'aliases にほかの人（共演者・ボーカル・相方）の名前を入れないこと。「A feat. B」「A & B」のようにその人の名前が書いてあるものは units にも入れない'
                               '（検索で見つかるため）。大文字・小文字だけの違いは入れなくてよい。確かに知っていることだけを書き、note に根拠を短く書く。', {
        'groups': {'type': 'array', 'description': '[{display, name, aliases, units}]', 'items': {'type': 'object', 'properties': {
            'display': {'type': 'array', 'items': {'type': 'string'}}, 'name': {'type': 'string'},
            'aliases': {'type': 'array', 'items': {'type': 'string'}}, 'units': {'type': 'array', 'items': {'type': 'string'}}}}},
        'note': {'type': 'string', 'description': 'ユーザーに見せる説明（何を・なぜ）'}}, ['groups']),
    'proposal_status': (t_proposal_status, '届けた変更案（タグ・名義）が承認されたか（pending・applied・partial・rejected）。', {
        'id': {'type': 'integer'}}, ['id']),
    'player': (t_player, '再生の操作（play・pause・toggle・next・prev・stop）。', {
        'action': {'type': 'string', 'enum': ['play', 'pause', 'toggle', 'next', 'prev', 'stop']}}, ['action']),
    'play_tracks': (t_play_tracks, '曲を再生する（play＝今のキューを置き換えて再生、next＝次に再生、queue＝キューの最後に足す）。', {
        'ids': {'type': 'array', 'items': {'type': 'integer'}}, 'mode': {'type': 'string', 'enum': ['play', 'next', 'queue']}}, ['ids']),
    'create_playlist': (t_create_playlist, 'プレイリストを作る（曲の id と説明）。', {
        'name': {'type': 'string'}, 'ids': {'type': 'array', 'items': {'type': 'integer'}}, 'note': {'type': 'string'}}, ['name']),
}


def tool_list():
    out = []
    for name, (_, desc, props, req) in TOOLS.items():
        out.append({'name': name, 'description': desc,
                    'inputSchema': {'type': 'object', 'properties': props, 'required': req}})
    return out


# ---------- MCP（JSON-RPC 2.0 over stdio） ----------

def handle(msg):
    method, mid = msg.get('method'), msg.get('id')
    if mid is None:   # お知らせ（notifications/initialized など）には返事しない
        return None
    if method == 'initialize':
        ver = (msg.get('params') or {}).get('protocolVersion') or PROTOCOL
        return {'protocolVersion': ver, 'capabilities': {'tools': {}},
                'serverInfo': {'name': 'kanade', 'version': '1.0.0'},
                'instructions': 'ローカルの音楽プレイヤーを操作します。タグの変更は propose_tag_changes で「変更案」として届け、'
                                'ユーザーがアプリで承認してから保存されます。値を変える前に get_tracks で今の値を確かめてください。'}
    if method == 'ping':
        return {}
    if method == 'tools/list':
        return {'tools': tool_list()}
    if method == 'tools/call':
        p = msg.get('params') or {}
        tool = TOOLS.get(p.get('name'))
        if not tool:
            raise KeyError(f'知らない道具: {p.get("name")}')
        try:
            res = tool[0](p.get('arguments') or {})
            return {'content': [{'type': 'text', 'text': json.dumps(res, ensure_ascii=False)}]}
        except AppError as e:
            return {'content': [{'type': 'text', 'text': str(e)}], 'isError': True}
        except (ValueError, TypeError) as e:
            return {'content': [{'type': 'text', 'text': f'引数がおかしいです: {e}'}], 'isError': True}
    raise NotImplementedError(method)


def respond(msg):
    """1 つのメッセージへの返事（stdio と HTTP で共通）。返事のいらないもの（お知らせ・返事）は None"""
    if not isinstance(msg, dict):
        return {'jsonrpc': '2.0', 'id': None, 'error': {'code': -32600, 'message': 'Invalid Request'}}
    if 'method' not in msg:
        return None   # クライアントからの返事（こちらからは何も頼まないので捨てる）
    try:
        result = handle(msg)
        if result is None:
            return None
        return {'jsonrpc': '2.0', 'id': msg.get('id'), 'result': result}
    except NotImplementedError as e:
        return {'jsonrpc': '2.0', 'id': msg.get('id'), 'error': {'code': -32601, 'message': f'Method not found: {e}'}}
    except KeyError as e:   # 知らない道具
        return {'jsonrpc': '2.0', 'id': msg.get('id'), 'error': {'code': -32602, 'message': str(e.args[0] if e.args else e)}}
    except Exception as e:
        return {'jsonrpc': '2.0', 'id': msg.get('id'), 'error': {'code': -32603, 'message': str(e)}}


def run_stdio():
    stdin = sys.stdin.buffer
    out = sys.stdout.buffer
    for line in stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line.decode('utf-8-sig'))   # 先頭の BOM（PowerShell から流したとき）も読む
        except ValueError:
            continue
        reply = respond(msg)
        if reply is None:
            continue
        out.write((json.dumps(reply, ensure_ascii=False) + '\n').encode('utf-8'))
        out.flush()


# ---------- MCP（Streamable HTTP、POST /mcp だけ） ----------
# 返事はいつも application/json で返す（サーバーから流すお知らせはないので、SSE の GET は 405）。
# 既定は 127.0.0.1 だけで待つ。Tailscale などで外から使うときは MP_HTTP_HOST にその IP を入れ、
# MP_HTTP_TOKEN を決めておくと「Authorization: Bearer <トークン>」が合うときだけ受け付ける。

MAX_BODY = 4 * 1024 * 1024
LOOPBACK = {'127.0.0.1', 'localhost', '::1', '[::1]'}


def _host_only(h):
    h = (h or '').strip().lower()
    if h.startswith('['):
        return h[:h.find(']') + 1]
    return h.rsplit(':', 1)[0] if h.count(':') == 1 else h


def make_http_handler(token):
    import hmac
    from http.server import BaseHTTPRequestHandler
    from urllib.parse import urlparse

    class Handler(BaseHTTPRequestHandler):
        server_version = 'kanade-mcp'
        sys_version = ''
        protocol_version = 'HTTP/1.1'

        def log_message(self, fmt, *args):   # トークンなどは出さない
            sys.stderr.write(f'{self.client_address[0]} {self.command} {self.path.split("?")[0]} {args[1] if len(args) > 1 else ""}\n')

        def _send(self, code, body=None, headers=None):
            data = b'' if body is None else json.dumps(body, ensure_ascii=False).encode('utf-8')
            self.send_response(code)
            if body is not None:
                self.send_header('Content-Type', 'application/json; charset=utf-8')
            for k, v in (headers or {}).items():
                self.send_header(k, v)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()
            self.wfile.write(data)

        def _error(self, code, message, headers=None):
            self._send(code, {'jsonrpc': '2.0', 'id': None, 'error': {'code': -32000, 'message': message}}, headers)

        def _check(self):
            """パス・Origin（DNS リバインディング対策）・トークン。だめなら返事を送って False"""
            if urlparse(self.path).path.rstrip('/') != '/mcp':
                self._error(404, 'Not Found（エンドポイントは /mcp）')
                return False
            origin = self.headers.get('Origin')
            if origin and origin != 'null':
                oh = _host_only(urlparse(origin).netloc)
                if oh not in LOOPBACK and oh != _host_only(self.headers.get('Host')):
                    self._error(403, 'Forbidden origin')
                    return False
            if token:
                got = self.headers.get('Authorization') or ''
                ok = got[:7].lower() == 'bearer ' and hmac.compare_digest(got[7:].strip().encode('utf-8'), token.encode('utf-8'))
                if not ok:
                    self._error(401, 'Unauthorized', {'WWW-Authenticate': 'Bearer'})
                    return False
            return True

        def do_POST(self):
            if not self._check():
                return
            try:
                n = int(self.headers.get('Content-Length') or 0)
            except ValueError:
                n = -1
            if n < 0 or n > MAX_BODY:
                self.close_connection = True
                return self._error(413 if n > MAX_BODY else 400, 'Content-Length がおかしいです')
            try:
                msg = json.loads(self.rfile.read(n).decode('utf-8'))
            except (ValueError, UnicodeDecodeError):
                return self._send(400, {'jsonrpc': '2.0', 'id': None, 'error': {'code': -32700, 'message': 'Parse error'}})
            if isinstance(msg, list):   # まとめて送られたとき（古い版の書き方）
                if not msg:
                    return self._send(400, {'jsonrpc': '2.0', 'id': None, 'error': {'code': -32600, 'message': 'Invalid Request'}})
                replies = [r for r in (respond(m) for m in msg[:100]) if r is not None]
                return self._send(200, replies) if replies else self._send(202)
            reply = respond(msg)
            if reply is None:            # お知らせ・返事だけ → 202（中身なし）
                return self._send(202)
            self._send(200, reply)

        def do_GET(self):
            if self._check():
                self._send(405, None, {'Allow': 'POST'})   # サーバーから流すものはない

        def do_DELETE(self):
            if self._check():
                self._send(405, None, {'Allow': 'POST'})   # セッションは使わない

    return Handler


def watch_parent(httpd):
    """アプリから起動されたとき（MP_PARENT_PID）：アプリが終わったら一緒に終わる"""
    pid = int(os.environ.get('MP_PARENT_PID') or 0)
    if not pid or os.name != 'nt':
        return
    import ctypes
    import threading
    k32 = ctypes.windll.kernel32
    k32.OpenProcess.restype = ctypes.c_void_p
    h = k32.OpenProcess(0x00100000, False, pid)   # SYNCHRONIZE
    if not h:
        return

    def wait():
        k32.WaitForSingleObject(ctypes.c_void_p(h), 0xFFFFFFFF)
        os._exit(0)
    threading.Thread(target=wait, daemon=True).start()


def run_http(port):
    from http.server import ThreadingHTTPServer
    host = os.environ.get('MP_HTTP_HOST', '127.0.0.1').strip() or '127.0.0.1'
    token = os.environ.get('MP_HTTP_TOKEN', '').strip()

    class Server(ThreadingHTTPServer):
        daemon_threads = True
        allow_reuse_address = False   # ほかのソフトが使っているポートに重ねない
        if ':' in host:
            import socket
            address_family = socket.AF_INET6

    httpd = Server((host.strip('[]'), port), make_http_handler(token))
    watch_parent(httpd)
    shown = f'[{host.strip("[]")}]' if ':' in host else host
    sys.stderr.write(f'MCP (HTTP) を http://{shown}:{port}/mcp で待っています'
                     f'（認証: {"Bearer トークン" if token else "なし"}）\n')
    if host not in LOOPBACK and not token:
        sys.stderr.write('注意: 127.0.0.1 以外で待っているのに MP_HTTP_TOKEN がありません。'
                         '同じネットワークのだれでも操作できます。MP_HTTP_TOKEN を決めてください。\n')
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    if '--http' in argv:
        i = argv.index('--http')
        port = 8766
        if i + 1 < len(argv) and not argv[i + 1].startswith('-'):
            try:
                port = int(argv[i + 1])
            except ValueError:
                sys.exit('使い方: python mcp_server.py --http <ポート>')
        if not 1 <= port <= 65535:
            sys.exit('ポートは 1〜65535')
        run_http(port)
    else:
        run_stdio()


if __name__ == '__main__':
    main()
