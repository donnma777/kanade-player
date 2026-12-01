"""時間のかかるコピーを裏で1つずつ動かす。進み具合は state を見る。"""
import os
import shutil
import threading
import time

CHUNK = 4 * 1024 * 1024

state = {'running': False, 'kind': None, 'label': '', 'done': 0, 'total': 0, 'bytes': 0, 'total_bytes': 0,
         'current': '', 'errors': [], 'result': None, 'started_at': None, 'finished_at': None, 'cancel': False,
         'dev': None, 'seq': 0}
_lock = threading.Lock()
# 順番待ち（機械への転送だけ）。いまのが終わったら、前から順に after_idle が始める
queue = []          # [{'qid', 'dev', 'label', 'body'}]
history = []        # 終わったもの（画面が「終わりました」を出すのに使う。新しい 10 件）
notes = []          # 順番待ちから始められなかったもの [{'seq', 'msg'}]
after_idle = None   # server が入れる：順番待ちの次を始める
_qid = [0]


class Cancelled(Exception):
    pass


def start(kind, label, total, total_bytes, fn, dev=None):
    """fn(job) を裏で動かす。もう動いていれば False"""
    with _lock:
        if state['running']:
            return False
        state.update(running=True, kind=kind, label=label, done=0, total=total, bytes=0, total_bytes=total_bytes,
                     current='', errors=[], result=None, started_at=time.time(), finished_at=None, cancel=False,
                     dev=dev, seq=state['seq'] + 1)

    def run():
        try:
            state['result'] = fn(state)
        except Cancelled:
            state['result'] = {'cancelled': True}
        except Exception as e:
            state['errors'].append(f'止まりました: {e}')
        finally:
            state['finished_at'] = time.time()
            history.append({k: state[k] for k in ('seq', 'kind', 'label', 'done', 'total', 'bytes', 'result', 'dev')}
                           | {'errors': state['errors'][-6:], 'error_count': len(state['errors'])})
            del history[:-10]
            state['running'] = False
            if after_idle:
                try:
                    after_idle()
                except Exception as e:  # 次を始められなくても、ここは止めない
                    note(f'順番待ちの転送を始められませんでした: {e}')

    threading.Thread(target=run, daemon=True).start()
    return True


def public():
    return {k: v for k, v in state.items() if k != 'cancel'} | {
        'errors': state['errors'][-50:], 'error_count': len(state['errors']),
        'queue': [{k: q[k] for k in ('qid', 'dev', 'label')} for q in queue],
        'history': history[-5:], 'notes': notes[-5:]}


def enqueue(dev, label, body):
    """機械への転送を順番待ちに入れる。何番目か"""
    with _lock:
        _qid[0] += 1
        queue.append({'qid': _qid[0], 'dev': dev, 'label': label, 'body': body})
        return len(queue)


def dequeue(qid=None, dev=None):
    """順番待ちから外す（qid のもの・dev の機械のもの）。外した数"""
    with _lock:
        keep = [q for q in queue if not ((qid is not None and q['qid'] == qid) or (dev is not None and q['dev'] == dev))]
        n = len(queue) - len(keep)
        queue[:] = keep
        return n


def pop_queue():
    with _lock:
        return queue.pop(0) if queue else None


_note_seq = [0]


def note(msg):
    _note_seq[0] += 1
    notes.append({'seq': _note_seq[0], 'msg': msg})
    del notes[:-10]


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
