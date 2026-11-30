"""Kanade のサーバーが待つポート（ふだんは 8765）。設定で変えると data\\port.json に書き、次に開いたときから使う。
KANADE_PORT（確かめ用）があればそちらを使う。サーバー（server.py）と AI 連携（mcp_server.py）の両方がここから読む"""
import json
import os

DEFAULT = 8765
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))   # 一番上のフォルダ（data はここ）
PATH = os.path.join(ROOT, 'data', 'port.json')


def saved():
    try:
        with open(PATH, encoding='utf-8') as f:
            p = int(json.load(f).get('port') or 0)
        return p if 1024 <= p <= 65535 else None
    except (OSError, ValueError, AttributeError):
        return None


def read():
    env = os.environ.get('KANADE_PORT')
    if env:
        return int(env)
    return saved() or DEFAULT


def write(port):
    os.makedirs(os.path.dirname(PATH), exist_ok=True)
    if port == DEFAULT:
        try:
            os.remove(PATH)
        except OSError:
            pass
        return
    with open(PATH, 'w', encoding='utf-8') as f:
        json.dump({'port': port}, f)


def free(port):
    """そのポートで待てるか（ほかのソフトが使っていないか）"""
    import socket
    s = socket.socket()
    try:
        s.bind(('127.0.0.1', port))
        return True
    except OSError:
        return False
    finally:
        s.close()
