"""タグに合わせてファイルの名前と場所を整える。"""
import os
import re
import shutil

# Windows のファイル名に使えない文字の置き換え方
INVALID_CHARS = '\\/:*?"<>|'
FULLWIDTH = str.maketrans({'\\': '＼', '/': '／', ':': '：', '*': '＊', '?': '？',
                           '"': '＂', '<': '＜', '>': '＞', '|': '｜'})
REPLACE_MODES = ('space', 'fullwidth', 'underscore', 'remove')
DISC_MODES = ('always', 'multi', 'never')  # 1-01 をいつも／2 枚組以上だけ／付けない
DEFAULT_OPTS = {'disc': 'multi', 'replace': 'fullwidth'}
RESERVED = {'CON', 'PRN', 'AUX', 'NUL', *(f'COM{i}' for i in range(1, 10)), *(f'LPT{i}' for i in range(1, 10))}
TOKEN = re.compile(r'\{(\w+)\}')
PRESETS = {
    'artist_album': '{albumartist}/{album}/{no} {title}',
    'artist_album_year': '{albumartist}/{album} ({year})/{no} {title}',
    'artist_dash_album': '{albumartist} - {album}/{no} {title}',
}
MAX_PATH = 250


def replace_invalid(s, mode='fullwidth'):
    """使えない文字を1文字ずつ置き換えるだけ（空白をまとめたりはしない。今のファイル名に合わせるため）"""
    s = ''.join(ch for ch in str(s) if ord(ch) >= 32)
    if mode == 'fullwidth':
        return s.translate(FULLWIDTH)
    rep = {'space': ' ', 'underscore': '_', 'remove': ''}.get(mode, ' ')
    return ''.join(rep if ch in INVALID_CHARS else ch for ch in s)


def finish_part(s, limit=100, is_file=False):
    s = s[:limit]
    # フォルダ名の最後の点・空白は Windows で扱えない。ファイル名は後ろに拡張子が付くので残す
    s = s.rstrip('.') if is_file else s.rstrip(' .')
    if not s.strip():
        return '_'
    if s.split('.')[0].strip().upper() in RESERVED:
        s += '_'
    return s


def clean_part(s, limit=100, replace='fullwidth'):
    """名前1つ分（フォルダ名）を作る。detect でも使う"""
    return finish_part(replace_invalid(s, replace).strip(), limit)


def values(t, disc_mode='multi'):
    stem = os.path.splitext(os.path.basename(t['path']))[0]
    disc, disctotal, track = t.get('disc'), t.get('disctotal'), t.get('track')
    multi = bool((disctotal and disctotal > 1) or (disc and disc > 1))
    no = f'{track:02d}' if track else ''
    if no and (disc_mode == 'always' or (disc_mode == 'multi' and multi and disc)):
        no = f'{disc or 1}-{no}'
    return {
        'artist': t.get('artist') or t.get('albumartist') or '不明なアーティスト',
        'albumartist': t.get('albumartist') or t.get('artist') or '不明なアーティスト',
        'album': t.get('album') or '不明なアルバム',
        'title': t.get('title') or stem,
        'year': str(t.get('year') or '')[:4],
        'genre': t.get('genre') or '',
        'track': f'{track:02d}' if track else '',
        'disc': str(disc or ''),
        'no': no,
    }


def render(pattern, t, opts=DEFAULT_OPTS):
    """パターンからフォルダ名・ファイル名の並びを作る（拡張子なし）"""
    v = values(t, opts.get('disc', 'multi'))
    mode = opts.get('replace', 'fullwidth')
    raws = [r for r in re.split(r'[\\/]', pattern)]
    parts = []
    for i, raw in enumerate(raws):
        # 1) 値が空の言葉を消して、残った記号（「()」「- 」・空白の重なり）を整える。整えるのはパターンの文字だけ
        tmpl = TOKEN.sub(lambda m: '' if v.get(m.group(1), None) == '' else m.group(0), raw)
        tmpl = re.sub(r'\(\s*\)|\[\s*\]|（\s*）', '', tmpl)
        tmpl = re.sub(r'^\s*[-–]\s*|\s*[-–]\s*$', '', tmpl)
        tmpl = re.sub(r'\s{2,}', ' ', tmpl).strip()
        if not tmpl:
            continue
        # 2) 値を入れる。値の中の空白はそのまま、使えない文字だけ置き換える
        s = TOKEN.sub(lambda m: replace_invalid(v[m.group(1)], mode) if m.group(1) in v else m.group(0), tmpl)
        parts.append(finish_part(s, is_file=(i == len(raws) - 1)))
    if not parts:
        raise ValueError('パターンから名前を作れません')
    return parts


def find_root(path, roots):
    p = os.path.normcase(os.path.abspath(path))
    best = None
    for r in roots:
        rn = os.path.normcase(os.path.abspath(r))
        if p.startswith(rn.rstrip('\\/') + os.sep) and (best is None or len(rn) > len(os.path.normcase(best))):
            best = os.path.abspath(r)
    return best


def detect(tracks):
    """今のファイル名・フォルダ名から、ディスク番号の付け方と使えない文字の置き換え方を推し量る"""
    disc_votes = {'always': 0, 'multi': 0, 'never': 0}
    rep_votes = dict.fromkeys(REPLACE_MODES, 0)
    for t in tracks:
        name = os.path.basename(t['path'])
        disc, disctotal, track = t.get('disc'), t.get('disctotal'), t.get('track')
        if track:
            # その名前になる付け方それぞれに 1 票
            multi = bool((disctotal and disctotal > 1) or (disc and disc > 1))
            if re.match(rf'^0*{disc or 1}-0*{track}\D', name):      # 1-01 の形
                disc_votes['always'] += 1
                if multi:
                    disc_votes['multi'] += 1
            elif re.match(rf'^0*{track}\D', name):                   # 01 の形
                disc_votes['never'] += 1
                if not multi:
                    disc_votes['multi'] += 1
        # 使えない文字を含む名前と、実際のフォルダ名を比べる
        parent = os.path.dirname(t['path'])
        dirs = {os.path.basename(parent).casefold(), os.path.basename(os.path.dirname(parent)).casefold()}
        for v in (t.get('albumartist'), t.get('artist'), t.get('album')):
            if v and any(ch in INVALID_CHARS for ch in v):
                for mode in REPLACE_MODES:
                    if clean_part(v, replace=mode).casefold() in dirs:
                        rep_votes[mode] += 1
    out = dict(DEFAULT_OPTS)
    if any(disc_votes.values()):
        out['disc'] = max(DISC_MODES, key=lambda m: (disc_votes[m], m == 'multi'))
    if any(rep_votes.values()):
        out['replace'] = max(REPLACE_MODES, key=lambda m: rep_votes[m])
    return out


def plan(tracks, roots, pattern, opts=DEFAULT_OPTS):
    """変わるものだけ [{'id', 'from', 'to'}] と、作れなかったもの [{'id', 'from', 'error'}]"""
    items, errors = [], []
    taken = set()
    for t in tracks:
        src = t['path']
        try:
            root = find_root(src, roots)
            if not root:
                raise ValueError('読み込むフォルダの外にあります')
            ext = os.path.splitext(src)[1]
            base = os.path.join(root, *render(pattern, t, opts))
            dst = base + ext
            n = 2
            # 同じ名前がもうある（ほかのファイル）か、ほかの曲の行き先と重なるなら番号を付ける
            while (os.path.normcase(dst) != os.path.normcase(src)
                   and (os.path.exists(dst) or os.path.normcase(dst) in taken)):
                dst = f'{base} ({n}){ext}'
                n += 1
            if len(dst) > MAX_PATH:
                raise ValueError('場所の文字数が長すぎます')
            if os.path.normcase(dst) == os.path.normcase(src):
                continue
            taken.add(os.path.normcase(dst))
            items.append({'id': t['id'], 'from': src, 'to': dst})
        except Exception as e:
            errors.append({'id': t['id'], 'from': src, 'error': str(e)})
    return items, errors


def plan_copy(tracks, dest, pattern, opts, folder_cover):
    """別のフォルダへコピーしながら整理する計画。同じ大きさのファイルがもうあれば、コピー済みとみなして飛ばす。
    folder_cover(フォルダ) → そのフォルダのジャケット画像（なければ None）"""
    items, errors, skipped = [], [], 0
    taken = set()
    covers = {}  # 行き先のフォルダ → 元の画像
    for t in tracks:
        src = t['path']
        try:
            ext = os.path.splitext(src)[1]
            base = os.path.join(dest, *render(pattern, t, opts))
            dst, n = base + ext, 2
            size = os.path.getsize(src)
            if os.path.exists(dst) and os.path.getsize(dst) == size and os.path.normcase(dst) not in taken:
                skipped += 1
                continue
            while os.path.exists(dst) or os.path.normcase(dst) in taken:
                dst = f'{base} ({n}){ext}'
                n += 1
            if len(dst) > MAX_PATH:
                raise ValueError('場所の文字数が長すぎます')
            taken.add(os.path.normcase(dst))
            items.append({'id': t['id'], 'from': src, 'to': dst, 'size': size})
            fc = folder_cover(os.path.dirname(src))
            if fc:
                covers.setdefault(os.path.dirname(dst), fc)
        except FileNotFoundError:
            errors.append({'id': t['id'], 'from': src, 'error': 'ファイルが見つかりません（設定の「読み直す」で一覧を新しくしてください）'})
        except Exception as e:
            errors.append({'id': t['id'], 'from': src, 'error': str(e)})
    images = [{'from': fc, 'to': os.path.join(d, os.path.basename(fc))}
              for d, fc in covers.items() if not os.path.exists(os.path.join(d, os.path.basename(fc)))]
    return items, errors, images, skipped


def move(src, dst):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if os.path.exists(dst):
        raise FileExistsError('行き先に同じ名前のファイルがあります')
    try:
        os.rename(src, dst)
    except OSError as e:
        if getattr(e, 'winerror', None) == 17:  # ドライブが違う
            shutil.move(src, dst)
        else:
            raise
