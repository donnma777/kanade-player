"""CD の取り込み：MusicBrainz で CD の情報を探し、トラックを読んで FLAC で保存する。"""
import os
import time
import urllib.error
import urllib.parse
import zlib

import cdrom
import jobs
import organize
import suggest

CHUNK = 26           # 1 回に読むセクター数（約 61KB・0.35 秒分）
RETRIES = 5


# ---------- CD の情報（MusicBrainz） ----------

def _mb(url):
    for attempt in range(2):
        with suggest._mb_lock:   # 1 秒に 1 回まで（MusicBrainz の決まり）
            wait = 1.1 - (time.time() - suggest._mb_last)
            if wait > 0:
                time.sleep(wait)
            suggest._mb_last = time.time()
        try:
            return suggest._get_json(url)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            if e.code != 503 or attempt:
                raise
            time.sleep(1.5)


def _credit(ac):
    return ''.join(a.get('name', '') + a.get('joinphrase', '') for a in ac or [])


def lookup(toc):
    """ディスク ID（見つからなければ目次の近さ）で探す。候補のリスト"""
    disc_id = cdrom.musicbrainz_disc_id(toc)
    inc = 'recordings+artist-credits+labels'
    data = _mb(f'https://musicbrainz.org/ws/2/discid/{disc_id}?inc={inc}&fmt=json')
    by = 'id'
    if not data or not data.get('releases'):
        q = urllib.parse.urlencode({'toc': cdrom.toc_string(toc), 'inc': inc, 'fmt': 'json', 'cdstubs': 'no'})
        data = _mb(f'https://musicbrainz.org/ws/2/discid/-?{q}')
        by = 'toc'
    out = []
    n_audio = len([t for t in toc['tracks'] if t['audio']])
    for rel in (data or {}).get('releases', []):
        media = rel.get('media') or []
        # この CD に当たる 1 枚（ディスク ID が合うもの、なければ曲数が同じもの）
        pick = None
        for m in media:
            if any(d.get('id') == disc_id for d in m.get('discs') or []):
                pick = m
                break
        if pick is None:
            pick = next((m for m in media if m.get('track-count') == n_audio), media[0] if media else None)
        if not pick:
            continue
        album_artist = _credit(rel.get('artist-credit'))
        tracks = []
        for t in pick.get('tracks') or []:
            rec = t.get('recording') or {}
            tracks.append({'num': t.get('position'), 'title': t.get('title') or rec.get('title') or '',
                           'artist': _credit(t.get('artist-credit') or rec.get('artist-credit')) or album_artist,
                           'length': (t.get('length') or rec.get('length') or 0) / 1000,
                           'mb_track': t.get('id'), 'mb_recording': rec.get('id')})
        labels = rel.get('label-info') or []
        out.append({
            'release_id': rel.get('id'), 'album': rel.get('title') or '', 'albumartist': album_artist,
            'year': (rel.get('date') or '')[:4], 'date': rel.get('date') or '', 'country': rel.get('country') or '',
            'barcode': rel.get('barcode') or '', 'label': ((labels[0].get('label') or {}).get('name') if labels else '') or '',
            'catalog': (labels[0].get('catalog-number') if labels else '') or '',
            'disc': pick.get('position') or 1, 'disctotal': len(media) or 1, 'tracks': tracks,
            'cover_front': bool((rel.get('cover-art-archive') or {}).get('front')),
            'cover_url': f'https://coverartarchive.org/release/{rel.get("id")}/front-500',
            'thumb': f'https://coverartarchive.org/release/{rel.get("id")}/front-250',
            'by': by,
        })
    return {'disc_id': disc_id, 'candidates': out}


# ---------- 取り込み ----------

def read_track(drive, tr, job, progress):
    """1 トラックを読む（bytes）。読めないところは何度かやり直し、だめなら無音で埋めて errors に書く"""
    out = bytearray()
    lba, end = tr['lba'], tr['lba'] + tr['sectors']
    bad = 0
    while lba < end:
        if job['cancel']:
            raise jobs.Cancelled()
        n = min(CHUNK, end - lba)
        data = None
        for attempt in range(RETRIES):
            try:
                data = drive.read(lba, n)
                if len(data) == n * cdrom.SECTOR:
                    break
            except OSError:
                time.sleep(0.2 * (attempt + 1))
            data = None
        if data is None:
            # まとめて読めないときは 1 セクターずつ
            data = bytearray()
            for k in range(n):
                one = None
                for attempt in range(RETRIES):
                    try:
                        one = drive.read(lba + k, 1)
                        if len(one) == cdrom.SECTOR:
                            break
                    except OSError:
                        time.sleep(0.2)
                    one = None
                if one is None:
                    bad += 1
                    one = bytes(cdrom.SECTOR)
                data += one
        out += data
        lba += n
        progress(n)
    return bytes(out), bad


def save_flac(path, pcm, tags, cover=None):
    import numpy as np
    import soundfile as sf
    from mutagen.flac import FLAC, Picture
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.part'
    a = np.frombuffer(pcm, dtype='<i2').reshape(-1, 2)
    try:
        with sf.SoundFile(tmp, 'w', 44100, 2, 'PCM_16', format='FLAC') as f:
            for i in range(0, len(a), 44100):   # 一度に書くと落ちることがあるので少しずつ
                f.write(a[i:i + 44100])
        m = FLAC(tmp)
        for k, v in tags.items():
            if v not in (None, ''):
                m[k] = str(v)
        if cover:
            p = Picture()
            p.type, p.mime, p.desc, p.data = 3, suggest_mime(cover), '', cover
            m.add_picture(p)
        m.save()
        os.replace(tmp, path)
    except BaseException:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise


def suggest_mime(b):
    return 'image/png' if b[:8] == b'\x89PNG\r\n\x1a\n' else 'image/jpeg'


def plan_paths(meta, nums, dest_root, pattern, opts):
    """保存先のパス（トラック番号 → パス）。organize と同じ名前の付け方"""
    out = {}
    names = {t['num']: t for t in meta['tracks']}
    for n in nums:
        t = names.get(n, {})
        info = {'path': f'Track {n:02d}.flac', 'title': t.get('title') or f'Track {n:02d}',
                'artist': t.get('artist') or meta.get('albumartist'), 'albumartist': meta.get('albumartist'),
                'album': meta.get('album'), 'year': meta.get('year'), 'genre': meta.get('genre'),
                'track': n, 'disc': meta.get('disc') or 1, 'disctotal': meta.get('disctotal') or 1}
        parts = organize.render(pattern, info, opts)
        out[n] = os.path.join(dest_root, *parts) + '.flac'
    return out


def rip(job, letter, toc, meta, nums, paths, verify=False, cover=None, overwrite=False):
    """job：jobs.state。nums：取り込むトラック番号。paths：トラック番号 → 保存先"""
    tracks = {t['num']: t for t in toc['tracks'] if t['audio']}
    names = {t['num']: t for t in meta['tracks']}
    done_files, report = [], []

    def progress(n):
        job['bytes'] += n * cdrom.SECTOR

    with cdrom.Drive(letter) as drive:
        for i, n in enumerate(nums):
            tr = tracks[n]
            dst = paths[n]
            job['current'] = os.path.basename(dst)
            if os.path.exists(dst) and not overwrite:
                job['errors'].append(f'{os.path.basename(dst)}：同じ名前のファイルがあるので飛ばしました')
                job['done'] = i + 1
                job['bytes'] += tr['sectors'] * cdrom.SECTOR * (2 if verify else 1)
                continue
            pcm, bad = read_track(drive, tr, job, progress)
            crc = zlib.crc32(pcm)
            same = None
            if verify:
                job['current'] = os.path.basename(dst) + '（確かめのため、もう一度読んでいます）'
                pcm2, bad2 = read_track(drive, tr, job, progress)
                same = zlib.crc32(pcm2) == crc
                bad = max(bad, bad2)
            t = names.get(n, {})
            tags = {
                'title': t.get('title') or f'Track {n:02d}', 'artist': t.get('artist') or meta.get('albumartist'),
                'album': meta.get('album'), 'albumartist': meta.get('albumartist'), 'date': meta.get('year'),
                'genre': meta.get('genre'), 'tracknumber': n, 'tracktotal': len(tracks),
                'discnumber': meta.get('disc') or 1, 'disctotal': meta.get('disctotal') or 1,
                'musicbrainz_albumid': meta.get('release_id'), 'musicbrainz_releasetrackid': t.get('mb_track'),
                'musicbrainz_trackid': t.get('mb_recording'), 'label': meta.get('label'),
                'catalognumber': meta.get('catalog'), 'barcode': meta.get('barcode'),
            }
            save_flac(dst, pcm, tags, cover)
            done_files.append(dst)
            report.append({'num': n, 'path': dst, 'crc': f'{crc:08X}', 'bad_sectors': bad, 'verified': same})
            if bad:
                job['errors'].append(f'トラック {n}：読めないところが {bad} か所（無音で埋めました）')
            if same is False:
                job['errors'].append(f'トラック {n}：2 回読んだ中身が違いました（傷や汚れがあるかもしれません）')
            job['done'] = i + 1
    return {'files': done_files, 'report': report}
