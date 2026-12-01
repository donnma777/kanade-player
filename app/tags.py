"""タグの読み書き。MP3・WAV（ID3）、FLAC・OGG・Opus（Vorbis コメント）、M4A（MP4）に対応する。"""
import base64
import re

from mutagen import File as MFile
from mutagen.flac import FLAC, Picture
from mutagen.id3 import APIC, TALB, TCON, TDRC, TIT2, TPE1, TPE2, TPOS, TRCK
from mutagen.mp3 import MP3
from mutagen.mp4 import MP4, MP4Cover
from mutagen.oggopus import OggOpus
from mutagen.oggvorbis import OggVorbis
from mutagen.wave import WAVE

EXTS = {'.mp3', '.flac', '.m4a', '.mp4', '.ogg', '.oga', '.opus', '.wav'}
FIELDS = ['title', 'artist', 'album', 'albumartist', 'track', 'tracktotal',
          'disc', 'disctotal', 'year', 'genre']

ID3_TEXT = {'title': TIT2, 'artist': TPE1, 'album': TALB, 'albumartist': TPE2,
            'year': TDRC, 'genre': TCON}
VORBIS_TEXT = {'title': 'title', 'artist': 'artist', 'album': 'album',
               'albumartist': 'albumartist', 'year': 'date', 'genre': 'genre'}
MP4_TEXT = {'title': '\xa9nam', 'artist': '\xa9ART', 'album': '\xa9alb',
            'albumartist': 'aART', 'year': '\xa9day', 'genre': '\xa9gen'}
# 番号は「番号」と「全体の数」の組で持つ
PAIRS = {'track': ('track', 'tracktotal'), 'disc': ('disc', 'disctotal')}


def _open(path):
    f = MFile(path)
    if f is None:
        raise ValueError('対応していない形式です')
    return f


def _kind(f):
    if isinstance(f, (MP3, WAVE)):
        return 'id3'
    if isinstance(f, (FLAC, OggVorbis, OggOpus)):
        return 'vorbis'
    if isinstance(f, MP4):
        return 'mp4'
    raise ValueError('対応していない形式です')


def _split(s):
    s = str(s or '').strip()
    if '/' in s:
        a, b = s.split('/', 1)
        return a.strip(), b.strip()
    return s, ''


def _num(s):
    s = str(s or '').strip()
    return str(int(s)) if s.isdigit() else s


def sniff_mime(data):
    if data[:8] == b'\x89PNG\r\n\x1a\n':
        return 'image/png'
    if data[:3] == b'\xff\xd8\xff':
        return 'image/jpeg'
    return None


# ---------- 読み込み ----------

def _read_fields(f):
    out = {k: '' for k in FIELDS}
    kind = _kind(f)
    t = f.tags
    if not t:
        return out
    if kind == 'id3':
        for k, cls in ID3_TEXT.items():
            fr = t.get(cls.__name__)
            if fr is not None and fr.text:
                out[k] = str(fr.text[0])
        for k, fid in (('track', 'TRCK'), ('disc', 'TPOS')):
            fr = t.get(fid)
            if fr is not None and fr.text:
                n, total = _split(fr.text[0])
                out[PAIRS[k][0]], out[PAIRS[k][1]] = _num(n), _num(total)
    elif kind == 'vorbis':
        def g(key):
            v = t.get(key)
            return str(v[0]) if v else ''
        for k, key in VORBIS_TEXT.items():
            out[k] = g(key)
        for k, (nkey, tkey) in (('track', ('tracknumber', 'tracktotal')),
                                ('disc', ('discnumber', 'disctotal'))):
            n, total = _split(g(nkey))
            out[PAIRS[k][0]] = _num(n)
            out[PAIRS[k][1]] = _num(g(tkey) or (g('totaltracks') if k == 'track' else g('totaldiscs')) or total)
    else:
        for k, key in MP4_TEXT.items():
            v = t.get(key)
            if v:
                out[k] = str(v[0])
        for k, key in (('track', 'trkn'), ('disc', 'disk')):
            v = t.get(key)
            if v:
                n, total = v[0]
                out[PAIRS[k][0]] = str(n) if n else ''
                out[PAIRS[k][1]] = str(total) if total else ''
    return out


def _read_cover(f):
    """(bytes, mime) か None"""
    kind = _kind(f)
    t = f.tags
    if kind == 'vorbis' and isinstance(f, FLAC):
        pics = f.pictures
        if pics:
            p = next((p for p in pics if p.type == 3), pics[0])
            return p.data, p.mime or sniff_mime(p.data) or 'image/jpeg'
        return None
    if not t:
        return None
    if kind == 'id3':
        apics = t.getall('APIC')
        if apics:
            a = next((a for a in apics if a.type == 3), apics[0])
            return a.data, a.mime or sniff_mime(a.data) or 'image/jpeg'
    elif kind == 'vorbis':
        for b64 in t.get('metadata_block_picture') or []:
            try:
                p = Picture(base64.b64decode(b64))
                return p.data, p.mime or sniff_mime(p.data) or 'image/jpeg'
            except Exception:
                continue
    else:
        covr = t.get('covr')
        if covr:
            c = covr[0]
            mime = 'image/png' if c.imageformat == MP4Cover.FORMAT_PNG else 'image/jpeg'
            return bytes(c), mime
    return None


def _read_replaygain(f):
    """ReplayGain（音量をそろえるための値、dB）。(曲, アルバム)、なければ None"""
    t = f.tags
    if not t:
        return None, None
    kind = _kind(f)

    def get(name):
        try:
            if kind == 'id3':
                fr = t.get(f'TXXX:{name}') or t.get(f'TXXX:{name.upper()}')
                v = fr.text[0] if fr is not None and fr.text else None
            elif kind == 'vorbis':
                v = (t.get(name) or [None])[0]
            else:
                raw = t.get(f'----:com.apple.iTunes:{name}') or t.get(f'----:com.apple.iTunes:{name.upper()}')
                v = bytes(raw[0]).decode('utf-8', 'ignore') if raw else None
            if v is None:
                return None
            m = re.search(r'[-+]?\d+(?:\.\d+)?', str(v))
            return float(m.group()) if m else None
        except Exception:
            return None
    return get('replaygain_track_gain'), get('replaygain_album_gain')


# ---------- ラベル（Kanade の自由なラベル。設定でオンにしたときだけファイルにも書く） ----------
LABEL_KEY = 'KANADE_LABELS'


def split_labels(v):
    out = []
    for x in re.split(r'[;；\n]', str(v or '')):
        x = x.strip()
        if x and x not in out:
            out.append(x[:40])
    return out


def _read_labels(f):
    t = f.tags
    if not t:
        return []
    try:
        kind = _kind(f)
        if kind == 'id3':
            fr = t.get('TXXX:' + LABEL_KEY)
            v = fr.text[0] if fr is not None and fr.text else ''
        elif kind == 'vorbis':
            v = (t.get(LABEL_KEY.lower()) or [''])[0]
        else:
            raw = t.get(FF + LABEL_KEY)
            v = bytes(raw[0]).decode('utf-8', 'ignore') if raw else ''
    except Exception:
        v = ''
    return split_labels(v)


def write_labels(path, labels):
    """ファイルにラベルを書く（空なら消す）。ほかのタグには触らない"""
    from mutagen.id3 import TXXX
    from mutagen.mp4 import MP4FreeForm
    f = _open(path)
    kind = _kind(f)
    if f.tags is None:
        f.add_tags()
    t = f.tags
    v = '; '.join(labels)
    if kind == 'id3':
        t.delall('TXXX:' + LABEL_KEY)
        if v:
            t.add(TXXX(encoding=3, desc=LABEL_KEY, text=[v]))
        f.save(v2_version=3)
        return
    if kind == 'vorbis':
        key = LABEL_KEY.lower()
        if key in t:
            del t[key]
        if v:
            t[key] = [v]
    else:
        if FF + LABEL_KEY in t:
            del t[FF + LABEL_KEY]
        if v:
            t[FF + LABEL_KEY] = [MP4FreeForm(v.encode('utf-8'))]
    f.save()


def read(path):
    """一覧に入れる情報を読む"""
    f = _open(path)
    info = _read_fields(f)
    info['duration'] = float(getattr(f.info, 'length', 0) or 0)
    info['has_cover'] = 1 if _read_cover(f) else 0
    info['rg_track'], info['rg_album'] = _read_replaygain(f)
    ex = _read_extra(f)
    for k in DB_EXTRA:  # 一覧で使うもの（作曲者・並べ替えの読み）
        info[k] = ex[k]
    # 音質（ハイレゾかどうかを一覧で見るため）
    i = f.info
    info['sample_rate'] = int(getattr(i, 'sample_rate', 0) or (48000 if isinstance(f, OggOpus) else 0)) or None
    info['bits'] = int(getattr(i, 'bits_per_sample', 0) or 0) or None
    info['lossless'] = 1 if _is_lossless(f) else 0
    info['file_labels'] = _read_labels(f)
    return info


def _is_lossless(f):
    name = type(f).__name__
    if name in ('FLAC', 'WAVE', 'AIFF', 'WavPack', 'TrueAudio', 'MonkeysAudio', 'DSF', 'DSDIFF'):
        return True
    if isinstance(f, MP4):
        return 'alac' in str(getattr(f.info, 'codec', '') or '').lower()
    return False


DB_EXTRA = ['composer', 'lyricist', 'titlesort', 'artistsort', 'albumsort', 'albumartistsort']


def read_cover(path):
    return _read_cover(_open(path))


# ---------- 書き込み ----------

def write(path, fields=None, cover=None):
    """fields: 変える項目だけ（空文字は消す）。cover: None=そのまま、False=外す、(bytes, mime)=入れる"""
    allf = {k: str(v or '').strip() for k, v in (fields or {}).items() if k in FIELDS or k in EXTRA}
    fields = {k: v for k, v in allf.items() if k in FIELDS}
    extras = {k: v for k, v in allf.items() if k in EXTRA}
    f = _open(path)
    kind = _kind(f)
    if f.tags is None:
        f.add_tags()
    t = f.tags
    cur = _read_fields(f)

    # 番号の組は片方だけ変わっても両方書く
    pairs = {}
    for k, (nk, tk) in PAIRS.items():
        if nk in fields or tk in fields:
            pairs[k] = (fields.get(nk, cur[nk]), fields.get(tk, cur[tk]))
    texts = {k: v for k, v in fields.items() if k in ID3_TEXT}

    if kind == 'id3':
        for k, v in texts.items():
            cls = ID3_TEXT[k]
            t.delall(cls.__name__)
            if v:
                t.add(cls(encoding=3, text=[v]))
        for k, (n, total) in pairs.items():
            fid = 'TRCK' if k == 'track' else 'TPOS'
            t.delall(fid)
            if n:
                frame = TRCK if k == 'track' else TPOS
                t.add(frame(encoding=3, text=[f'{n}/{total}' if total else n]))
        if cover is False:
            t.delall('APIC')
        elif cover:
            data, mime = cover
            t.delall('APIC')
            t.add(APIC(encoding=3, mime=mime, type=3, desc='Cover', data=data))
        _write_extra(f, kind, t, extras)
        f.save(v2_version=3)
    elif kind == 'vorbis':
        def put(key, v):
            if v:
                t[key] = [v]
            elif key in t:
                del t[key]
        for k, v in texts.items():
            put(VORBIS_TEXT[k], v)
        for k, (n, total) in pairs.items():
            nkey, tkey = ('tracknumber', 'tracktotal') if k == 'track' else ('discnumber', 'disctotal')
            put(nkey, n)
            put(tkey, total)
            put('totaltracks' if k == 'track' else 'totaldiscs', '')
        if cover is not None:
            if isinstance(f, FLAC):
                f.clear_pictures()
            put('metadata_block_picture', '')
            if cover:
                data, mime = cover
                p = Picture()
                p.type, p.mime, p.desc, p.data = 3, mime, 'Cover', data
                if isinstance(f, FLAC):
                    f.add_picture(p)
                else:
                    t['metadata_block_picture'] = [base64.b64encode(p.write()).decode('ascii')]
        _write_extra(f, kind, t, extras)
        f.save()
    else:
        for k, v in texts.items():
            key = MP4_TEXT[k]
            if v:
                t[key] = [v]
            elif key in t:
                del t[key]
        for k, (n, total) in pairs.items():
            key = 'trkn' if k == 'track' else 'disk'
            ni = int(n) if n.isdigit() else 0
            ti = int(total) if total.isdigit() else 0
            if ni or ti:
                t[key] = [(ni, ti)]
            elif key in t:
                del t[key]
        if cover is False:
            if 'covr' in t:
                del t['covr']
        elif cover:
            data, mime = cover
            fmt = MP4Cover.FORMAT_PNG if mime == 'image/png' else MP4Cover.FORMAT_JPEG
            t['covr'] = [MP4Cover(data, imageformat=fmt)]
        _write_extra(f, kind, t, extras)
        f.save()


# ---------- 詳細・並べ替え・歌詞 ----------

EXTRA = ['composer', 'lyricist', 'comment', 'grouping', 'bpm', 'copyright', 'publisher', 'originalartist',
         'titlesort', 'artistsort', 'albumsort', 'albumartistsort', 'composersort', 'lyrics']
ID3_EXTRA = {'composer': 'TCOM', 'lyricist': 'TEXT', 'grouping': 'TIT1', 'bpm': 'TBPM', 'copyright': 'TCOP',
             'publisher': 'TPUB', 'originalartist': 'TOPE', 'titlesort': 'TSOT', 'artistsort': 'TSOP',
             'albumsort': 'TSOA', 'albumartistsort': 'TSO2', 'composersort': 'TSOC'}  # comment=COMM, lyrics=USLT
VORBIS_EXTRA = {'composer': 'composer', 'lyricist': 'lyricist', 'comment': 'comment', 'grouping': 'grouping',
                'bpm': 'bpm', 'copyright': 'copyright', 'publisher': 'label', 'originalartist': 'originalartist',
                'titlesort': 'titlesort', 'artistsort': 'artistsort', 'albumsort': 'albumsort',
                'albumartistsort': 'albumartistsort', 'composersort': 'composersort', 'lyrics': 'lyrics'}
VORBIS_ALT = {'comment': 'description', 'lyrics': 'unsyncedlyrics', 'publisher': 'organization'}
FF = '----:com.apple.iTunes:'
MP4_EXTRA = {'composer': '\xa9wrt', 'comment': '\xa9cmt', 'grouping': '\xa9grp', 'copyright': 'cprt',
             'lyrics': '\xa9lyr', 'titlesort': 'sonm', 'artistsort': 'soar', 'albumsort': 'soal',
             'albumartistsort': 'soaa', 'composersort': 'soco', 'lyricist': FF + 'LYRICIST',
             'publisher': FF + 'LABEL', 'originalartist': FF + 'ORIGINALARTIST'}  # bpm=tmpo（数）


def _read_extra(f):
    out = {k: '' for k in EXTRA}
    t, kind = f.tags, _kind(f)
    if not t:
        return out
    if kind == 'id3':
        for k, fid in ID3_EXTRA.items():
            fr = t.get(fid)
            if fr is not None and fr.text:
                out[k] = str(fr.text[0])
        for k, fid in (('comment', 'COMM'), ('lyrics', 'USLT')):
            frames = [fr for fr in t.getall(fid) if not str(getattr(fr, 'desc', '')).startswith('iTun')]
            if frames:
                fr = next((x for x in frames if not x.desc), frames[0])
                out[k] = str(fr.text if fid == 'USLT' else (fr.text[0] if fr.text else ''))
    elif kind == 'vorbis':
        for k, key in VORBIS_EXTRA.items():
            v = t.get(key) or (t.get(VORBIS_ALT[k]) if k in VORBIS_ALT else None)
            if v:
                out[k] = str(v[0])
    else:
        for k, key in MP4_EXTRA.items():
            v = t.get(key)
            if v:
                out[k] = bytes(v[0]).decode('utf-8', 'ignore') if key.startswith(FF) else str(v[0])
        if t.get('tmpo'):
            out['bpm'] = str(t['tmpo'][0])
    return out


def _write_extra(f, kind, t, extras):
    from mutagen.id3 import COMM, USLT, Frames
    from mutagen.mp4 import MP4FreeForm
    for k, v in extras.items():
        if kind == 'id3':
            if k in ('comment', 'lyrics'):
                fid = 'COMM' if k == 'comment' else 'USLT'
                # 説明のない（ふつうの）コメント・歌詞だけ消す。iTunNORM などは残す
                for key in [key for key in t.keys() if key.startswith(fid + '::')]:
                    del t[key]
                if v:
                    t.add(COMM(encoding=3, lang='jpn', desc='', text=[v]) if k == 'comment'
                          else USLT(encoding=3, lang='jpn', desc='', text=v))
            else:
                fid = ID3_EXTRA[k]
                t.delall(fid)
                if v:
                    t.add(Frames[fid](encoding=3, text=[v]))
        elif kind == 'vorbis':
            for key in (VORBIS_EXTRA[k], VORBIS_ALT.get(k)):
                if key and key in t:
                    del t[key]
            if v:
                t[VORBIS_EXTRA[k]] = [v]
        else:
            if k == 'bpm':
                if 'tmpo' in t:
                    del t['tmpo']
                if v.isdigit():
                    t['tmpo'] = [int(v)]
                continue
            key = MP4_EXTRA[k]
            if key in t:
                del t[key]
            if v:
                t[key] = [MP4FreeForm(v.encode('utf-8'))] if key.startswith(FF) else [v]


def read_extra(path):
    return _read_extra(_open(path))


# ---------- ファイルの情報 ----------

def audio_info(path):
    f = _open(path)
    i = f.info
    codec = getattr(i, 'codec_description', None) or getattr(i, 'codec', None)
    if not codec:
        codec = {'MP3': 'MP3', 'FLAC': 'FLAC', 'OggVorbis': 'Vorbis', 'OggOpus': 'Opus', 'WAVE': 'PCM'}.get(type(f).__name__, type(f).__name__)
    return {
        'codec': str(codec), 'length': float(getattr(i, 'length', 0) or 0),
        'bitrate': int(getattr(i, 'bitrate', 0) or 0),
        'sample_rate': int(getattr(i, 'sample_rate', 0) or (48000 if isinstance(f, OggOpus) else 0)),
        'bits': int(getattr(i, 'bits_per_sample', 0) or 0), 'channels': int(getattr(i, 'channels', 0) or 0),
        'encoder': str(getattr(i, 'encoder_info', '') or ''), 'tag_type': _kind(f),
    }


# ---------- 曲に入っている画像（何枚でも） ----------

PIC_TYPES = {3: '表紙（フロント）', 4: '裏表紙', 5: 'ブックレット', 6: 'CD・メディア', 8: 'アーティスト',
             7: 'リードアーティスト', 0: 'その他'}


def _pictures(f):
    """[{type, mime, desc, data}]（曲に入っている順）"""
    t, kind = f.tags, _kind(f)
    out = []
    if kind == 'vorbis' and isinstance(f, FLAC):
        out = [{'type': p.type, 'mime': p.mime, 'desc': p.desc, 'data': p.data} for p in f.pictures]
    elif not t:
        return []
    elif kind == 'id3':
        out = [{'type': a.type, 'mime': a.mime, 'desc': a.desc, 'data': a.data} for a in t.getall('APIC')]
    elif kind == 'vorbis':
        for b64 in t.get('metadata_block_picture') or []:
            try:
                p = Picture(base64.b64decode(b64))
                out.append({'type': p.type, 'mime': p.mime, 'desc': p.desc, 'data': p.data})
            except Exception:
                pass
    else:  # MP4 は種類を持てないので、1 枚目を表紙とみなす
        for n, c in enumerate(t.get('covr') or []):
            out.append({'type': 3 if n == 0 else 0, 'desc': '', 'data': bytes(c),
                        'mime': 'image/png' if c.imageformat == MP4Cover.FORMAT_PNG else 'image/jpeg'})
    for p in out:
        p['mime'] = p['mime'] or sniff_mime(p['data']) or 'image/jpeg'
    return out


def _save_pictures(f, pics):
    kind = _kind(f)
    if f.tags is None:
        f.add_tags()
    t = f.tags
    if kind == 'id3':
        t.delall('APIC')
        used = set()
        for n, p in enumerate(pics):
            desc = p.get('desc') or ''
            while desc in used:  # ID3 は説明が同じ画像を 2 枚持てない
                desc = f'{desc} ({n})'
            used.add(desc)
            t.add(APIC(encoding=3, mime=p['mime'], type=int(p['type']), desc=desc, data=p['data']))
        f.save(v2_version=3)
    elif kind == 'vorbis':
        if isinstance(f, FLAC):
            f.clear_pictures()
        if 'metadata_block_picture' in t:
            del t['metadata_block_picture']
        blocks = []
        for p in pics:
            pic = Picture()
            pic.type, pic.mime, pic.desc, pic.data = int(p['type']), p['mime'], p.get('desc') or '', p['data']
            if isinstance(f, FLAC):
                f.add_picture(pic)
            else:
                blocks.append(base64.b64encode(pic.write()).decode('ascii'))
        if blocks:
            t['metadata_block_picture'] = blocks
        f.save()
    else:
        # 表紙を 1 枚目に
        pics = sorted(pics, key=lambda p: p['type'] != 3)
        if pics:
            t['covr'] = [MP4Cover(p['data'], imageformat=MP4Cover.FORMAT_PNG if p['mime'] == 'image/png'
                                  else MP4Cover.FORMAT_JPEG) for p in pics]
        elif 'covr' in t:
            del t['covr']
        f.save()


def list_pictures(path):
    return [{'index': n, 'type': int(p['type']), 'type_name': PIC_TYPES.get(int(p['type']), f'種類 {int(p["type"])}'),
             'mime': p['mime'], 'desc': p['desc'], 'size': len(p['data'])} for n, p in enumerate(_pictures(_open(path)))]


def get_picture(path, index):
    pics = _pictures(_open(path))
    return pics[index] if 0 <= index < len(pics) else None


def edit_pictures(path, op, index=None, type_=None, data=None, mime=None):
    """op: add（type_・data）／delete（index）／main（index を表紙に、ほかの表紙は「その他」へ）／type（index の種類を変える）"""
    f = _open(path)
    pics = _pictures(f)
    if op == 'add':
        pics.append({'type': int(type_ if type_ is not None else 3), 'mime': mime, 'desc': '', 'data': data})
        if int(type_ if type_ is not None else 3) == 3:
            for p in pics[:-1]:
                if p['type'] == 3:
                    p['type'] = 0
    elif op == 'delete':
        pics.pop(index)
    elif op == 'main':
        for n, p in enumerate(pics):
            if n == index:
                p['type'] = 3
            elif p['type'] == 3:
                p['type'] = 0
        pics.insert(0, pics.pop(index))  # 表紙を先頭にしておく（読む側の多くは 1 枚目を使う）
    elif op == 'type':
        pics[index]['type'] = int(type_)
    else:
        raise ValueError('知らない操作です')
    _save_pictures(f, pics)
