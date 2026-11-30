"""曲の形式を変える（MP3・FLAC・WAV・OGG Vorbis・Opus）。soundfile（libsndfile）で読み書きし、タグとジャケットを写す。
MP3 は 48kHz まで、Opus は 48kHz だけなので、必要ならサンプルレートも変える（自前のポリフェーズ）。"""
import math
import os
from fractions import Fraction

import numpy as np
import soundfile as sf

import jobs
import tags

BLOCK = 65536
FORMATS = {
    'mp3': {'ext': '.mp3', 'format': 'MP3', 'subtype': 'MPEG_LAYER_III', 'label': 'MP3'},
    'flac': {'ext': '.flac', 'format': 'FLAC', 'label': 'FLAC（ロスレス）'},
    'wav': {'ext': '.wav', 'format': 'WAV', 'label': 'WAV（ロスレス・圧縮なし）'},
    'ogg': {'ext': '.ogg', 'format': 'OGG', 'subtype': 'VORBIS', 'label': 'OGG Vorbis'},
    'opus': {'ext': '.opus', 'format': 'OGG', 'subtype': 'OPUS', 'label': 'Opus'},
}
MP3_RATES = (8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000)


def target_rate(fmt, sr, max_rate=None):
    """書き出すサンプルレート"""
    if fmt == 'opus':
        return 48000
    if max_rate and sr > max_rate:
        sr = max_rate
    if fmt == 'mp3' and sr not in MP3_RATES:
        return 44100 if sr % 44100 == 0 else 48000   # 88.2・176.4kHz は 44.1kHz、96・192kHz は 48kHz へ
    return sr


class Resampler:
    """ポリフェーズ（窓付き sinc）でサンプルレートを変える。少しずつ流し込める"""
    def __init__(self, sr_in, sr_out, channels, taps=64):
        fr = Fraction(sr_out, sr_in).limit_denominator(1000)
        self.L, self.M = fr.numerator, fr.denominator
        self.ch = channels
        cutoff = min(1.0, self.L / self.M) * 0.9   # 折り返しを防ぐため少し手前で切る
        n = taps * self.L
        k = np.arange(n) - (n - 1) / 2
        h = cutoff * np.sinc(cutoff * k / self.L) * np.kaiser(n, 8.6)
        h *= self.L / h.sum()
        # 位相ごとに並べ替え：bank[p] は位相 p の係数（taps 個）
        self.taps = taps
        self.bank = np.stack([h[p::self.L][:taps] for p in range(self.L)]).astype(np.float32)
        self.hist = np.zeros((taps, channels), dtype=np.float32)
        self.t = 0          # 次の出力の、入力側の位置（L 倍した整数）
        self.consumed = 0   # これまでに受け取った入力の数（hist より前）

    def process(self, x, final=False):
        x = np.asarray(x, dtype=np.float32).reshape(-1, self.ch)
        buf = np.concatenate([self.hist, x])
        base0 = self.consumed - self.taps   # buf[0] の入力番号
        total = self.consumed + len(x)
        if final:
            buf = np.concatenate([buf, np.zeros((self.taps, self.ch), dtype=np.float32)])
            last = total + self.taps // 2
        else:
            last = total
        # 出力 n の中心 = t / L。必要な入力 i = center - k（k = 0..taps-1）が buf にある分だけ出す
        out_n = max(0, (last * self.L - self.t) // self.M)
        if out_n <= 0:
            self._keep(buf, base0, total, final)
            return np.zeros((0, self.ch), dtype=np.float32)
        pos = self.t + np.arange(out_n) * self.M
        idx = pos // self.L
        phase = pos % self.L
        ok = idx - base0 < len(buf)
        idx, phase = idx[ok], phase[ok]
        gather = (idx - base0)[:, None] - np.arange(self.taps)[None, :]   # (n, taps)
        gather = np.clip(gather, 0, len(buf) - 1)
        coef = self.bank[phase]   # (n, taps)
        y = np.stack([(coef * buf[:, c][gather]).sum(1) for c in range(self.ch)], 1)
        self.t += len(idx) * self.M
        self._keep(buf, base0, total, final)
        return y.astype(np.float32)

    def _keep(self, buf, base0, total, final):
        if final:
            return
        self.hist = buf[-self.taps:] if len(buf) >= self.taps else np.concatenate([np.zeros((self.taps - len(buf), self.ch)), buf])
        self.consumed = total


def open_writer(dst, fmt, sr, ch, opts):
    f = FORMATS[fmt]
    kw = {'format': f['format']}
    if fmt in ('flac', 'wav'):
        kw['subtype'] = 'PCM_24' if opts.get('bits') == 24 else 'PCM_16'
    else:
        kw['subtype'] = f['subtype']
    if fmt == 'mp3':
        kbps = int(opts.get('kbps') or 256)
        kw['compression_level'] = max(0.0, min(0.95, 1 - kbps / 320))   # 320kbps＝0、128kbps＝0.6
        kw['bitrate_mode'] = 'VARIABLE' if opts.get('vbr') else 'CONSTANT'
    elif fmt == 'opus':
        kbps = int(opts.get('kbps') or 160)
        kw['compression_level'] = max(0.0, min(0.97, 1 - kbps / 512))
    elif fmt == 'ogg':
        kw['compression_level'] = {'high': 0.1, 'normal': 0.4, 'small': 0.7}.get(opts.get('quality'), 0.4)
    elif fmt == 'flac':
        kw['compression_level'] = 0.6
    return sf.SoundFile(dst, 'w', sr, ch, **kw)


def convert_one(src, dst, fmt, opts, job=None, progress=None):
    """1 曲を変える。書き終わるまでは .part に書く"""
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = dst + '.part' + FORMATS[fmt]['ext']   # 拡張子で形式を見る道具のために、最後は本来の拡張子
    try:
        with sf.SoundFile(src) as fin:
            sr, ch = fin.samplerate, min(fin.channels, 2)
            out_sr = target_rate(fmt, sr, opts.get('max_rate'))
            if opts.get('bits') == 'keep':
                opts = {**opts, 'bits': 24 if (fin.subtype or '').endswith('24') or 'FLOAT' in (fin.subtype or '') or (fin.subtype or '').endswith('32') else 16}
            rs = Resampler(sr, out_sr, ch) if out_sr != sr else None
            with open_writer(tmp, fmt, out_sr, ch, opts) as fout:
                while True:
                    if job and job['cancel']:
                        raise jobs.Cancelled()
                    blk = fin.read(BLOCK, dtype='float32', always_2d=True)
                    if fin.channels > 2:
                        blk = blk[:, :2]
                    last = len(blk) < BLOCK
                    y = rs.process(blk, final=last) if rs else blk
                    for i in range(0, len(y), 4096):   # 一度に書くと落ちることがある（Vorbis）
                        fout.write(np.clip(y[i:i + 4096], -1, 1))
                    if progress:
                        progress(len(blk) / sr)
                    if last:
                        break
        copy_tags(src, tmp)
        os.replace(tmp, dst)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def copy_tags(src, dst, tag_src=None, folder_cover=None):
    """タグとジャケットを写す（tag_src：M4A のように、音は別の WAV から読んだときの元の曲）。
    folder_cover：曲に画像が入っていないときに埋め込む、フォルダの画像（cover.jpg など）"""
    s = tag_src or src
    try:
        f = tags._open(s)
        fields = tags._read_fields(f)
        extra = tags.read_extra(s)
        pics = tags._pictures(f)
    except Exception as e:
        print('タグを読めませんでした:', s, e)
        return
    if not pics and folder_cover and os.path.isfile(folder_cover):
        try:
            with open(folder_cover, 'rb') as fc:
                data = fc.read(10 * 1024 * 1024)
            pics = [{'type': 3, 'mime': tags.sniff_mime(data) or 'image/jpeg', 'desc': '', 'data': data}]
        except OSError:
            pass
    vals = {k: v for k, v in {**fields, **extra}.items() if v not in (None, '')}
    try:
        tags.write(dst, vals)
        if pics:
            g = tags._open(dst)
            tags._save_pictures(g, pics)
    except Exception as e:
        print('タグを書けませんでした:', dst, e)


def run(job, items, fmt, opts):
    """items: [{'src', 'dst', 'tag_src'?, 'seconds'}]"""
    done = []

    def progress(sec):
        job['bytes'] += int(sec * 1000)   # 進み具合は「秒×1000」で数える
    for i, it in enumerate(items):
        job['current'] = os.path.basename(it['dst'])
        if os.path.exists(it['dst']) and not opts.get('overwrite'):
            job['errors'].append(f'{os.path.basename(it["dst"])}：同じ名前のファイルがあるので飛ばしました')
            job['bytes'] += int(it['seconds'] * 1000)
            job['done'] = i + 1
            continue
        try:
            before = job['bytes']
            convert_one(it['src'], it['dst'], fmt, opts, job, progress)
            if it.get('tag_src') or it.get('folder_cover'):
                copy_tags(it['src'], it['dst'], it.get('tag_src'), it.get('folder_cover'))
            job['bytes'] = before + int(it['seconds'] * 1000)
            done.append(it['dst'])
        except jobs.Cancelled:
            raise
        except Exception as e:
            job['errors'].append(f'{os.path.basename(it["src"])}：{e}')
        job['done'] = i + 1
    return {'files': done}


def estimate_size(fmt, seconds, opts, sr=44100, ch=2):
    """だいたいの大きさ（バイト）"""
    if fmt in ('mp3', 'opus'):
        return seconds * int(opts.get('kbps') or (256 if fmt == 'mp3' else 160)) * 125
    if fmt == 'ogg':
        return seconds * {'high': 256, 'normal': 160, 'small': 96}.get(opts.get('quality'), 160) * 125
    bits = 24 if opts.get('bits') == 24 else 16
    raw = seconds * sr * ch * bits / 8
    return raw * (0.6 if fmt == 'flac' else 1)
