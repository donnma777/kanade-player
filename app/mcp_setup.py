"""AI（Claude Desktop・Claude Code・Google Antigravity CLI）へ、このアプリの MCP サーバーを登録する・外す。
Claude Desktop：設定ファイル claude_desktop_config.json の mcpServers に 1 項目足す（ほかの設定はそのまま、書く前に控え）。
  ストア版は %LOCALAPPDATA%\\Claude-Data\\claude_*\\、ふつうの版は %APPDATA%\\Claude\\ にある。
Claude Code：claude コマンドの `claude mcp add --scope user` を使う（~/.claude.json は Claude Code が使用中に書き換えるので直接触らない）。"""
import glob
import json
import os
import shutil
import subprocess
import sys
import time

BASE = os.path.dirname(os.path.abspath(__file__))
NAME = 'kanade'
OLD_NAMES = ['music-player']   # 前の名前で登録していたら、登録し直すときに外す
SCRIPT = os.path.join(BASE, 'mcp_server.py')
NO_WINDOW = 0x08000000   # CREATE_NO_WINDOW（黒い窓を出さない）

# 確かめ用に差し替えられる
ENV = {'LOCALAPPDATA': os.environ.get('LOCALAPPDATA', ''), 'APPDATA': os.environ.get('APPDATA', ''),
       'HOME': os.path.expanduser('~'), 'CLAUDE_CLI': None}


def python_exe():
    root = os.path.dirname(BASE)   # 一番上のフォルダ
    for p in (os.path.join(root, 'python', 'python.exe'),            # 配る用の ZIP（Python ごと入り）
              os.path.join(root, '.venv', 'Scripts', 'python.exe')):   # setup.bat で入れたとき
        if os.path.isfile(p):
            return p
    exe = sys.executable
    return exe[:-len('pythonw.exe')] + 'python.exe' if exe.lower().endswith('pythonw.exe') else exe


def entry():
    return {'command': python_exe(), 'args': [SCRIPT]}


# ---------- Claude Desktop ----------

def desktop_configs():
    """読まれている（はずの）設定ファイル。フォルダはあるがファイルがないものも返す"""
    out = []
    for d in glob.glob(os.path.join(ENV['LOCALAPPDATA'], 'Claude-Data', 'claude_*')):   # ストア版
        if os.path.isdir(d):
            out.append(os.path.join(d, 'claude_desktop_config.json'))
    d = os.path.join(ENV['APPDATA'], 'Claude')   # ふつうの版
    if os.path.isdir(d):
        out.append(os.path.join(d, 'claude_desktop_config.json'))
    return out


def _read(path):
    if not os.path.isfile(path):
        return {}
    with open(path, encoding='utf-8-sig') as f:
        text = f.read()
    return json.loads(text) if text.strip() else {}


def _write(path, data):
    if os.path.isfile(path):
        bak = f'{path}.bak-{time.strftime("%Y%m%d-%H%M%S")}'
        shutil.copy2(path, bak)
        # 控えは新しい 3 つだけ残す
        for old in sorted(glob.glob(path + '.bak-*'))[:-3]:
            try:
                os.remove(old)
            except OSError:
                pass
    tmp = path + '.part'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def desktop_status():
    cfgs = desktop_configs()
    reg = []
    for p in cfgs:
        try:
            if any(n in (_read(p).get('mcpServers') or {}) for n in [NAME, *OLD_NAMES]):
                reg.append(p)
        except (OSError, ValueError):
            pass
    return {'found': bool(cfgs), 'registered': bool(reg), 'paths': cfgs, 'registered_paths': reg}


def desktop_set(on):
    cfgs = desktop_configs()
    if not cfgs:
        raise RuntimeError('Claude Desktop が見つかりません（入れて一度開いてから、もう一度試してください）')
    done = []
    for p in cfgs:
        try:
            data = _read(p)
        except ValueError:
            raise RuntimeError(f'Claude Desktop の設定ファイルが読めません（JSON がこわれています）：{p}')
        servers = data.get('mcpServers') or {}
        for n in OLD_NAMES:
            servers.pop(n, None)
        if on:
            servers[NAME] = entry()
        else:
            servers.pop(NAME, None)
        if servers:
            data['mcpServers'] = servers
        else:
            data.pop('mcpServers', None)
        # mcpServers は先頭に置く（人が見たときに分かりやすいように）
        if 'mcpServers' in data:
            data = {'mcpServers': data['mcpServers'], **{k: v for k, v in data.items() if k != 'mcpServers'}}
        _write(p, data)
        done.append(p)
    return done


# ---------- Claude Code ----------

def code_cli():
    if ENV['CLAUDE_CLI'] is not None:
        return ENV['CLAUDE_CLI'] or None
    p = shutil.which('claude')
    if p:
        return p
    # VS Code の拡張機能に入っているもの（いちばん新しい版）
    found = glob.glob(os.path.join(ENV['HOME'], '.vscode', 'extensions', 'anthropic.claude-code-*', 'resources', 'native-binary', 'claude.exe'))
    found.sort(key=os.path.getmtime)
    return found[-1] if found else None


def code_status():
    cli = code_cli()
    reg = False
    try:
        with open(os.path.join(ENV['HOME'], '.claude.json'), encoding='utf-8') as f:
            ms = json.load(f).get('mcpServers') or {}
            reg = any(n in ms for n in [NAME, *OLD_NAMES])
    except (OSError, ValueError):
        pass
    return {'found': bool(cli), 'registered': reg, 'cli': cli}


def code_set(on):
    cli = code_cli()
    if not cli:
        raise RuntimeError('Claude Code（claude コマンド）が見つかりません')
    # 一度外してから足す（前の登録が古い場所を指していても直るように）
    for n in [NAME, *OLD_NAMES]:
        subprocess.run([cli, 'mcp', 'remove', '--scope', 'user', n], capture_output=True, timeout=60, creationflags=NO_WINDOW)
    if not on:
        return True
    e = entry()
    r = subprocess.run([cli, 'mcp', 'add', '--scope', 'user', NAME, '--', e['command'], *e['args']],
                       capture_output=True, timeout=60, creationflags=NO_WINDOW)
    if r.returncode != 0:
        msg = (r.stderr or r.stdout or b'').decode('utf-8', 'replace').strip()
        raise RuntimeError('Claude Code に登録できませんでした：' + (msg[:300] or f'終了コード {r.returncode}'))
    return True


# ---------- Google Antigravity CLI ----------

def antigravity_config():
    return os.path.join(ENV['HOME'], '.gemini', 'config', 'mcp_config.json')


def antigravity_cli():
    cli = shutil.which('agy')
    if cli:
        return cli
    # インストーラーの既定場所も調べる。PATH を更新していないアプリ起動中でも検出できる。
    candidate = os.path.join(ENV['LOCALAPPDATA'], 'agy', 'bin', 'agy.exe')
    return candidate if os.path.isfile(candidate) else None


def antigravity_status():
    path = antigravity_config()
    try:
        servers = _read(path).get('mcpServers') or {}
        registered = any(n in servers for n in [NAME, *OLD_NAMES])
    except (OSError, ValueError):
        registered = False
    cli = antigravity_cli()
    app = os.path.join(ENV['LOCALAPPDATA'], 'Programs', 'antigravity', 'Antigravity.exe')
    return {'found': bool(cli), 'registered': registered, 'cli': cli,
            'app_found': os.path.isfile(app), 'app': app if os.path.isfile(app) else None, 'path': path}


def antigravity_set(on, server_url='http://127.0.0.1:8765'):
    """ユーザー共通の mcp_config.json に stdio 接続を追加する。既存のサーバー設定は残す。"""
    path = antigravity_config()
    try:
        data = _read(path)
    except (OSError, ValueError) as e:
        raise RuntimeError(f'Antigravity CLI の MCP 設定を読めません: {path} ({e})')
    servers = data.get('mcpServers') or {}
    for name in OLD_NAMES:
        servers.pop(name, None)
    if on:
        servers[NAME] = {'command': python_exe(), 'args': [SCRIPT],
                         'env': {'MP_URL': server_url.rstrip('/')}}
    else:
        servers.pop(NAME, None)
    if servers:
        data['mcpServers'] = servers
    else:
        data.pop('mcpServers', None)
    if not on and not os.path.isfile(path):
        return antigravity_status()
    os.makedirs(os.path.dirname(path), exist_ok=True)
    _write(path, data)
    return antigravity_status()


def status():
    return {'desktop': desktop_status(), 'code': code_status(),
            'antigravity': antigravity_status(), 'command': entry()}
