"""Kanade を消す（アンインストール）。この Kanade（このフォルダ）を指しているものだけを片付ける。
・スタートメニュー・デスクトップ・スタートアップのショートカット（作業フォルダがこのフォルダのもの）
・AI 連携の登録（Claude Desktop・Claude Code・Google Antigravity CLI。このフォルダの mcp_server.py を指しているもの）
・選んだときだけ：Kanade を閉じたあと、このフォルダごと（配る用の ZIP 版だけ。曲のファイルは消さない）"""
import json
import os
import subprocess

import mcp_setup
from make_shortcut import ROOT, NAME, ps, q

NO_WINDOW = 0x08000000
DETACHED = 0x00000008


def _norm(p):
    return os.path.normcase(os.path.abspath(p)) if p else ''


def _mine(entry):
    """MCP の登録がこのフォルダの mcp_server.py を指しているか"""
    args = (entry or {}).get('args') or []
    return any(_norm(a) == _norm(mcp_setup.SCRIPT) for a in args if isinstance(a, str))


def shortcut_dirs():
    """ショートカットを探すところ（スタートメニュー・デスクトップ・スタートアップ）"""
    appdata = os.environ.get('APPDATA', '')
    dirs = [os.path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs'),
            os.path.join(appdata, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup')]
    try:
        r = subprocess.run(['powershell', '-NoProfile', '-Command', "[Environment]::GetFolderPath('Desktop')"],
                           capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=30, creationflags=NO_WINDOW)
        if r.stdout.strip():
            dirs.append(r.stdout.strip())
    except Exception:
        pass
    return dirs


def _shortcuts(dirs):
    """このフォルダの Kanade を開くショートカット"""
    found = [os.path.join(d, NAME + '.lnk') for d in dirs if os.path.isfile(os.path.join(d, NAME + '.lnk'))]
    if not found:
        return []
    script = '$ws = New-Object -ComObject WScript.Shell\n' + '\n'.join(
        f"$s = $ws.CreateShortcut({q(p)}); {q(p)} + '|' + $s.WorkingDirectory" for p in found)
    import base64
    enc = base64.b64encode(script.encode('utf-16-le')).decode('ascii')
    r = subprocess.run(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
                       capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=60, creationflags=NO_WINDOW)
    out = []
    for line in r.stdout.splitlines():
        p, _, wd = line.strip().partition('|')
        if p and _norm(wd) == _norm(ROOT):
            out.append(p)
    return out


def _desktop_mine():
    out = []
    for p in mcp_setup.desktop_configs():
        try:
            if _mine((mcp_setup._read(p).get('mcpServers') or {}).get(mcp_setup.NAME)):
                out.append(p)
        except (OSError, ValueError):
            pass
    return out


def _code_mine():
    try:
        with open(os.path.join(mcp_setup.ENV['HOME'], '.claude.json'), encoding='utf-8') as f:
            return _mine((json.load(f).get('mcpServers') or {}).get(mcp_setup.NAME))
    except (OSError, ValueError):
        return False


def _antigravity_mine():
    try:
        return _mine((mcp_setup._read(mcp_setup.antigravity_config()).get('mcpServers') or {}).get(mcp_setup.NAME))
    except (OSError, ValueError):
        return False


def folder_problem(library_dirs):
    """このフォルダごと消してよいか。だめなら理由"""
    if not os.path.isfile(os.path.join(ROOT, 'Kanade.exe')) or not os.path.isfile(os.path.join(ROOT, 'app', 'app.py')):
        return '配る用の ZIP 版ではないので、フォルダは消しません（自分で消してください）'
    root = _norm(ROOT)
    if len(root) <= 3 or root in (_norm(os.path.expanduser('~')), _norm(os.environ.get('USERPROFILE', ''))):
        return 'このフォルダは消せない場所です'
    for d in library_dirs:
        nd = _norm(d)
        if nd == root or nd.startswith(root + os.sep):
            return f'曲のフォルダ（{d}）が Kanade のフォルダの中にあるので、フォルダは消しません'
    return None


def plan(library_dirs, dirs=None):
    """何を片付けるか（まだ何もしない）"""
    return {
        'root': ROOT,
        'shortcuts': _shortcuts(dirs if dirs is not None else shortcut_dirs()),
        'claude_desktop': _desktop_mine(),
        'claude_code': _code_mine(),
        'antigravity': _antigravity_mine(),
        'folder_problem': folder_problem(library_dirs),
    }


def run(library_dirs, dirs=None):
    """片付ける（フォルダはまだ消さない。remove_folder_later で、閉じたあとに消す）"""
    p = plan(library_dirs, dirs)
    done, errors = [], []
    for s in p['shortcuts']:
        try:
            os.remove(s)
            done.append(f'ショートカットを消しました：{s}')
        except OSError as e:
            errors.append(f'{s}：{e}')
    for cfg in p['claude_desktop']:
        try:
            data = mcp_setup._read(cfg)
            servers = data.get('mcpServers') or {}
            servers.pop(mcp_setup.NAME, None)
            if servers:
                data['mcpServers'] = servers
            else:
                data.pop('mcpServers', None)
            mcp_setup._write(cfg, data)   # 書く前に控えを取る
            done.append('Claude Desktop の登録を外しました')
        except Exception as e:
            errors.append(f'Claude Desktop：{e}')
    if p['claude_code']:
        try:
            cli = mcp_setup.code_cli()
            if not cli:
                raise RuntimeError('claude コマンドが見つかりません')
            subprocess.run([cli, 'mcp', 'remove', '--scope', 'user', mcp_setup.NAME], capture_output=True, timeout=60, creationflags=NO_WINDOW)
            done.append('Claude Code の登録を外しました')
        except Exception as e:
            errors.append(f'Claude Code：{e}')
    if p['antigravity']:
        try:
            mcp_setup.antigravity_set(False)
            done.append('Antigravity CLI の登録を外しました')
        except Exception as e:
            errors.append(f'Antigravity CLI：{e}')
    return {'done': done, 'errors': errors, 'folder_problem': p['folder_problem']}


def remove_folder_later():
    """Kanade が閉じたあとで、このフォルダごと消す（Windows のコマンドを別に動かして、消せるまで 60 秒ほど待つ）"""
    root = os.path.abspath(ROOT)
    parent = os.path.dirname(root)
    cmd = (f'for /l %i in (1,1,30) do @(if exist "{root}" (rmdir /s /q "{root}" 2>nul & '
           f'if exist "{root}" ping -n 3 127.0.0.1 >nul))')
    # リストで渡すと中の " が \" になって cmd が読めないので、文字列で渡す（/s：外側の " だけ外す）
    subprocess.Popen(f'cmd /d /s /c "{cmd}"', cwd=parent, creationflags=NO_WINDOW | DETACHED, close_fds=True)
