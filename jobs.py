"""時間のかかるコピーを裏で1つずつ動かす。進み具合は state を見る。"""
import os
import shutil
import threading
import time

CHUNK = 4 * 1024 * 1024

state = {'running': False, 'kind': None, 'label': '', 'done': 0, 'total': 0, 'bytes': 0, 'total_bytes': 0,
         'current': '', 'errors': [], 'result': None, 'started_at': None, 'finished_at': None, 'cancel': False}
_lock = threading.Lock()


class Cancelled(Exception):
    pass


def start(kind, label, total, total_bytes, fn):
    """fn(job) を裏で動かす。もう動いていれば False"""
    with _lock:
        if state['running']:
            return False
        state.update(running=True, kind=kind, label=label, done=0, total=total, bytes=0, total_bytes=total_bytes,
                     current='', errors=[], result=None, started_at=time.time(), finished_at=None, cancel=False)

    def run():
        try:
            state['result'] = fn(state)
        except Cancelled:
            state['result'] = {'cancelled': True}
        except Exception as e:
            state['errors'].append(f'止まりました: {e}')
        finally:
            state['running'] = False
            state['finished_at'] = time.time()

    threading.Thread(target=run, daemon=True).start()
    return True


def public():
    return {k: v for k, v in state.items() if k != 'cancel'} | {'errors': state['errors'][-50:],
                                                               'error_count': len(state['errors'])}


def copy_file(src, dst, job):
    """途中で止められるコピー。書き終わるまでは .part に書くので、途中のファイルが残らない"""
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + '.part'
    try:
        with open(src, 'rb') as fi, open(tmp, 'wb') as fo:
            while True:
                if job['cancel']:
                    raise Cancelled()
                b = fi.read(CHUNK)
                if not b:
                    break
                fo.write(b)
                job['bytes'] += len(b)
        shutil.copystat(src, tmp)  # 更新日時を合わせる（次のバックアップで「変わっていない」と分かるように）
        os.replace(tmp, dst)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def check_dest(dest, roots):
    """コピー先が使えるか。読み込むフォルダの中や、読み込むフォルダを含む場所は断る"""
    if not dest or not os.path.isdir(dest):
        raise ValueError('コピー先のフォルダが見つかりません')
    d = os.path.normcase(os.path.abspath(dest)).rstrip('\\/') + os.sep
    for r in roots:
        rn = os.path.normcase(os.path.abspath(r)).rstrip('\\/') + os.sep
        if d.startswith(rn) or rn.startswith(d):
            raise ValueError('コピー先は、読み込むフォルダの外にしてください（中や、それを含むフォルダは使えません）')


def free_space(dest):
    return shutil.disk_usage(dest).free
