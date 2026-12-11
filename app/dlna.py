"""DLNA（UPnP のメディアサーバー）。テレビ・ゲーム機・VLC・スマホの DLNA アプリなどから、Kanade の曲を選んで聴く。

「スマホ・ほかの PC から使う」の窓口（server.RemoteHandler）の /dlna/ で動き、設定で「テレビなどから使う」をオンにしたときだけ。
SSDP（239.255.255.250:1900）で「ここにメディアサーバーがあります」と知らせ、探しに来た機器に返事をする。
DLNA には合言葉のしくみがないので、オンのあいだは同じ家のネットの機器ならどれでも曲を聴ける（見るだけ。変えることはできない）。

フォルダの形：アルバム／アーティスト → アルバム／ジャンル → アルバム／プレイリスト／最近追加したアルバム／全曲／ミュージックビデオ（あるときだけ）
"""
import email.utils
import hashlib
import os
import re
import socket
import struct
import threading
import time
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape, quoteattr

import remote_lib
from videos import VIDEO_TYPES
import subsonic

AUDIO_TYPES = {}     # server から入れる
VIDEOS_FN = None     # server から入れる：ミュージックビデオの一覧（videos.find の形）
KINDS_FN = None      # server から入れる：出す種類 {種類: 名前}（設定で隠した種類を除く）
SSDP_ADDR = ('239.255.255.250', 1900)
DEV_TYPE = 'urn:schemas-upnp-org:device:MediaServer:1'
CDS = 'urn:schemas-upnp-org:service:ContentDirectory:1'
CMS = 'urn:schemas-upnp-org:service:ConnectionManager:1'
FLAGS = 'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000'
PN = {'mp3': 'DLNA.ORG_PN=MP3;', 'wav': 'DLNA.ORG_PN=LPCM;', 'm4a': 'DLNA.ORG_PN=AAC_ISO_320;'}


def _ver():
    try:
        from version import VERSION
        return VERSION
    except Exception:
        return '0'


SERVER_HDR = f'Windows/10 UPnP/1.0 Kanade/{_ver()}'


# ---------- 説明の XML ----------

def description(uuid, name, base):
    return f'''<?xml version="1.0" encoding="UTF-8"?>
<root xmlns="urn:schemas-upnp-org:device-1-0" xmlns:dlna="urn:schemas-dlna-org:device-1-0">
<specVersion><major>1</major><minor>0</minor></specVersion>
<device>
<deviceType>{DEV_TYPE}</deviceType>
<friendlyName>{escape(name)}</friendlyName>
<manufacturer>donnma</manufacturer>
<manufacturerURL>https://donnma.com/tool/kanade/</manufacturerURL>
<modelDescription>Kanade music player</modelDescription>
<modelName>Kanade</modelName>
<modelNumber>{_ver()}</modelNumber>
<UDN>uuid:{uuid}</UDN>
<dlna:X_DLNADOC>DMS-1.50</dlna:X_DLNADOC>
<presentationURL>{base}/remote</presentationURL>
<iconList><icon><mimetype>image/png</mimetype><width>256</width><height>256</height><depth>32</depth><url>/dlna/icon.png</url></icon></iconList>
<serviceList>
<service><serviceType>{CDS}</serviceType><serviceId>urn:upnp-org:serviceId:ContentDirectory</serviceId>
<SCPDURL>/dlna/cds.xml</SCPDURL><controlURL>/dlna/cds/control</controlURL><eventSubURL>/dlna/cds/event</eventSubURL></service>
<service><serviceType>{CMS}</serviceType><serviceId>urn:upnp-org:serviceId:ConnectionManager</serviceId>
<SCPDURL>/dlna/cm.xml</SCPDURL><controlURL>/dlna/cm/control</controlURL><eventSubURL>/dlna/cm/event</eventSubURL></service>
</serviceList>
</device>
</root>'''


def _scpd(actions, vars_):
    acts = ''.join(f'<action><name>{n}</name><argumentList>' + ''.join(
        f'<argument><name>{a}</name><direction>{d}</direction><relatedStateVariable>{v}</relatedStateVariable></argument>' for a, d, v in args)
        + '</argumentList></action>' for n, args in actions)
    vs = ''.join(f'<stateVariable sendEvents="{"yes" if ev else "no"}"><name>{n}</name><dataType>{t}</dataType></stateVariable>' for n, t, ev in vars_)
    return ('<?xml version="1.0" encoding="UTF-8"?><scpd xmlns="urn:schemas-upnp-org:service-1-0"><specVersion><major>1</major><minor>0</minor></specVersion>'
            f'<actionList>{acts}</actionList><serviceStateTable>{vs}</serviceStateTable></scpd>')


CDS_XML = _scpd([
    ('Browse', [('ObjectID', 'in', 'A_ARG_TYPE_ObjectID'), ('BrowseFlag', 'in', 'A_ARG_TYPE_BrowseFlag'), ('Filter', 'in', 'A_ARG_TYPE_Filter'),
                ('StartingIndex', 'in', 'A_ARG_TYPE_Index'), ('RequestedCount', 'in', 'A_ARG_TYPE_Count'), ('SortCriteria', 'in', 'A_ARG_TYPE_SortCriteria'),
                ('Result', 'out', 'A_ARG_TYPE_Result'), ('NumberReturned', 'out', 'A_ARG_TYPE_Count'), ('TotalMatches', 'out', 'A_ARG_TYPE_Count'),
                ('UpdateID', 'out', 'A_ARG_TYPE_UpdateID')]),
    ('GetSearchCapabilities', [('SearchCaps', 'out', 'SearchCapabilities')]),
    ('GetSortCapabilities', [('SortCaps', 'out', 'SortCapabilities')]),
    ('GetSystemUpdateID', [('Id', 'out', 'SystemUpdateID')]),
], [('A_ARG_TYPE_ObjectID', 'string', 0), ('A_ARG_TYPE_BrowseFlag', 'string', 0), ('A_ARG_TYPE_Filter', 'string', 0),
    ('A_ARG_TYPE_Index', 'ui4', 0), ('A_ARG_TYPE_Count', 'ui4', 0), ('A_ARG_TYPE_SortCriteria', 'string', 0),
    ('A_ARG_TYPE_Result', 'string', 0), ('A_ARG_TYPE_UpdateID', 'ui4', 0), ('SearchCapabilities', 'string', 0),
    ('SortCapabilities', 'string', 0), ('SystemUpdateID', 'ui4', 1)])

CM_XML = _scpd([
    ('GetProtocolInfo', [('Source', 'out', 'SourceProtocolInfo'), ('Sink', 'out', 'SinkProtocolInfo')]),
    ('GetCurrentConnectionIDs', [('ConnectionIDs', 'out', 'CurrentConnectionIDs')]),
    ('GetCurrentConnectionInfo', [('ConnectionID', 'in', 'A_ARG_TYPE_ConnectionID'), ('RcsID', 'out', 'A_ARG_TYPE_RcsID'),
                                  ('AVTransportID', 'out', 'A_ARG_TYPE_AVTransportID'), ('ProtocolInfo', 'out', 'A_ARG_TYPE_ProtocolInfo'),
                                  ('PeerConnectionManager', 'out', 'A_ARG_TYPE_ConnectionManager'), ('PeerConnectionID', 'out', 'A_ARG_TYPE_ConnectionID'),
                                  ('Direction', 'out', 'A_ARG_TYPE_Direction'), ('Status', 'out', 'A_ARG_TYPE_ConnectionStatus')]),
], [('SourceProtocolInfo', 'string', 1), ('SinkProtocolInfo', 'string', 1), ('CurrentConnectionIDs', 'string', 1),
    ('A_ARG_TYPE_ConnectionID', 'i4', 0), ('A_ARG_TYPE_RcsID', 'i4', 0), ('A_ARG_TYPE_AVTransportID', 'i4', 0),
    ('A_ARG_TYPE_ProtocolInfo', 'string', 0), ('A_ARG_TYPE_ConnectionManager', 'string', 0), ('A_ARG_TYPE_Direction', 'string', 0),
    ('A_ARG_TYPE_ConnectionStatus', 'string', 0)])


# ---------- 中身（DIDL-Lite） ----------

def protocol(fmt):
    mime = AUDIO_TYPES.get(fmt, 'application/octet-stream')
    return f'http-get:*:{mime}:{PN.get(fmt, "")}{FLAGS}'


def _dur(sec):
    sec = max(0.0, float(sec or 0))
    h, r = divmod(sec, 3600)
    m, s = divmod(r, 60)
    return f'{int(h)}:{int(m):02d}:{s:06.3f}'


# XML に入れられない文字（タグに紛れ込んだ NUL など）。1 文字でもあると、機器は一覧まるごと読めずに捨てる
BAD_XML = re.compile('[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]')


def _t(tag, v):
    v = BAD_XML.sub('', str(v)).strip() if v is not None else ''
    return f'<{tag}>{escape(v)}</{tag}>' if v else ''


def _container(oid, parent, title, count, cls='object.container.storageFolder', extra=''):
    return (f'<container id={quoteattr(oid)} parentID={quoteattr(parent)} restricted="1" searchable="0" childCount="{count}">'
            f'{_t("dc:title", title)}<upnp:class>{cls}</upnp:class>{extra}'
            f'{"<upnp:storageUsed>-1</upnp:storageUsed>" if cls.endswith("storageFolder") else ""}</container>')


def _art(base, tid):
    return f'<upnp:albumArtURI dlna:profileID="JPEG_TN">{base}/dlna/art/{tid}.jpg</upnp:albumArtURI>'


def _item(t, parent, base):
    fmt = t.get('format') or ''
    try:
        size = os.path.getsize(t['path'])
    except OSError:
        size = 0
    an = remote_lib.a_artist(t)
    y = str(t.get('year') or '')[:4]
    res_attr = f' size="{size}"' if size else ''
    res_attr += f' duration="{_dur(t.get("duration"))}"' if t.get('duration') else ''
    if t.get('sample_rate'):
        res_attr += f' sampleFrequency="{int(t["sample_rate"])}"'
    if t.get('bits'):
        res_attr += f' bitsPerSample="{int(t["bits"])}"'
    title = t.get('title') or os.path.splitext(t.get('file') or '')[0]
    art = _art(base, t['id']) if (t.get('has_cover') or t.get('folder_cover')) else ''
    return (f'<item id="t:{t["id"]}" parentID={quoteattr(parent)} restricted="1">'
            f'{_t("dc:title", title)}{_t("dc:creator", t.get("artist") or an)}{_t("upnp:artist", t.get("artist") or an)}'
            f'{_t("upnp:albumArtist", an)}{_t("upnp:album", t.get("album"))}{_t("upnp:genre", t.get("genre"))}'
            f'{_t("upnp:originalTrackNumber", t.get("track"))}{_t("dc:date", y + "-01-01" if y.isdigit() else "")}{art}'
            f'<upnp:class>object.item.audioItem.musicTrack</upnp:class>'
            f'<res protocolInfo={quoteattr(protocol(fmt))}{res_attr}>{base}/dlna/audio/{t["id"]}.{fmt or "bin"}</res></item>')


def _videos():
    try:
        vs = VIDEOS_FN() if VIDEOS_FN else []
    except Exception:
        vs = []
    vt = lambda v: (v.get('tags') or {})
    return sorted(vs, key=lambda v: (remote_lib.norm(vt(v).get('artist') or ''), remote_lib.norm(vt(v).get('title') or v['name'])))


_vlen = {}


def _vlength(v):
    """動画の長さ（秒）。MP4 の仲間だけ（長さがないと並べないテレビがある）"""
    key = (v['path'], v.get('mtime'), v.get('size'))
    if key not in _vlen:
        n = 0
        if v['format'] in ('mp4', 'm4v', 'mov'):
            try:
                from mutagen.mp4 import MP4
                n = MP4(v['path']).info.length or 0
            except Exception:
                n = 0
        _vlen[key] = n
    return _vlen[key]


def _vprofile(v):
    """テレビ向けの細かい種類（DLNA.ORG_PN）。画質まで調べないと正しい値にならず、違う値だと断る機器があるので付けない"""
    return ''


def _vitem(v, parent, base):
    tg = v.get('tags') or {}
    ln = _vlength(v)
    mime = VIDEO_TYPES.get(v['format'], 'application/octet-stream')
    art = f'<upnp:albumArtURI dlna:profileID="JPEG_TN">{base}/dlna/vart/{v["id"]}.jpg</upnp:albumArtURI>' if tg.get('has_cover') else ''
    return (f'<item id="v:{v["id"]}" parentID={quoteattr(parent)} restricted="1">'
            f'{_t("dc:title", tg.get("title") or v["name"])}{_t("dc:creator", tg.get("artist"))}{_t("upnp:artist", tg.get("artist"))}'
            f'{_t("upnp:album", tg.get("album"))}{_t("upnp:genre", tg.get("genre"))}{art}'
            f'<upnp:class>object.item.videoItem</upnp:class>'   # musicVideoClip だと動画と見ないテレビがある（REGZA）
            f'<res protocolInfo={quoteattr(f"http-get:*:{mime}:{_vprofile(v)}{FLAGS}")} size="{int(v.get("size") or 0)}"'
            f'{f" duration={chr(34)}{_dur(ln)}{chr(34)}" if ln else ""}>'
            f'{base}/dlna/video/{v["id"]}.{v["format"]}</res></item>')


def _album_c(al, parent, base):
    art = _art(base, al['art'])
    return _container('al:' + al['id'], parent, al['name'], len(al['tracks']), 'object.container.album.musicAlbum',
                      f'{_t("upnp:artist", al["artist"])}{_t("dc:creator", al["artist"])}{_t("upnp:genre", al["genre"])}{art}')


ROOT = [('albums', 'アルバム'), ('artists', 'アーティスト'), ('genres', 'ジャンル'), ('playlists', 'プレイリスト'),
        ('recent', '最近追加したアルバム'), ('all', '全曲')]


def _gid(name):
    return 'g:' + hashlib.sha1(remote_lib.norm(name).encode('utf-8')).hexdigest()[:16]


def _genres(ix):
    g = {}
    for al in ix['albums'].values():
        for name in {(t.get('genre') or '').strip() for t in al['tracks']} - {''}:
            e = g.setdefault(_gid(name), {'id': _gid(name), 'name': name, 'albums': []})
            e['albums'].append(al)
    return g


def _alsort(als):
    return sorted(als, key=lambda a: (remote_lib.norm(a['name']), remote_lib.norm(a['artist'])))


def _kinds():
    """出す種類 {種類: 名前}。ミュージックはいつも"""
    try:
        ks = KINDS_FN() if KINDS_FN else {}
    except Exception:
        ks = {}
    return {'music': 'ミュージック', **ks}


def _all_ix(lib):
    """出す種類の全部（アルバム・曲・プレイリストを ID で引く用）。一覧のアルバム・アーティストなどはミュージックだけ（subsonic.index）"""
    return subsonic.index(lib, tuple(_kinds()))


def _kind_albums(lib):
    """ミュージック以外の種類ごとの作品（アルバム） {種類: [アルバム]}。曲のある種類だけ"""
    out = {}
    for al in _all_ix(lib)['albums'].values():
        if al.get('kind', 'music') != 'music':
            out.setdefault(al['kind'], []).append(al)
    return out


def _al_parent(al):
    return al['artistId'] if al.get('kind', 'music') == 'music' else 'k:' + al['kind']


def children(lib, oid, base):
    """(親の ID, その中身の XML 片の並び)。中身は作ったときにまとめて作らず、関数で返す（ページの分だけ作る）"""
    ix = subsonic.index(lib)
    tr = lambda parent: (lambda t: _item(t, parent, base))
    if oid == '0':
        counts = {'albums': len(ix['albums']), 'artists': len(ix['artists']), 'genres': len(_genres(ix)),
                  'playlists': len([p for p in lib.playlists() if not p['rule']]), 'recent': min(100, len(ix['albums'])), 'all': len(ix['songs'])}
        vs = _videos()
        # ポッドキャスト・ASMR など（曲があって、隠していない種類）は、種類ごとのフォルダ（中は作品）
        names, kal = _kinds(), _kind_albums(lib)
        kinds = [('k:' + k, n) for k, n in names.items() if k in kal]
        for k, n in kinds:
            counts[k] = len(kal[k[2:]])
        root = ROOT + kinds + ([('videos', 'ミュージックビデオ')] if vs else [])
        counts['videos'] = len(vs)
        return '-1', [(lambda k=k, n=n: _container(k, '0', n, counts[k])) for k, n in root]
    if oid.startswith('k:'):
        als = _kind_albums(lib).get(oid[2:])
        if als is None:
            return None
        return '0', [(lambda a=a: _album_c(a, oid, base)) for a in _alsort(als)]
    if oid == 'videos':
        return '0', [(lambda v=v: _vitem(v, 'videos', base)) for v in _videos()]
    if oid == 'albums':
        return '0', [(lambda a=a: _album_c(a, 'albums', base)) for a in _alsort(ix['albums'].values())]
    if oid == 'recent':
        als = sorted(ix['albums'].values(), key=lambda a: -a['added'])[:100]
        return '0', [(lambda a=a: _album_c(a, 'recent', base)) for a in als]
    if oid == 'artists':
        ars = sorted(ix['artists'].values(), key=lambda a: remote_lib.norm(a['name']))
        return '0', [(lambda a=a: _container('ar:' + a['id'], 'artists', a['name'], len(a['albums']), 'object.container.person.musicArtist'))
                     for a in ars]
    if oid == 'genres':
        gs = sorted(_genres(ix).values(), key=lambda g: remote_lib.norm(g['name']))
        return '0', [(lambda g=g: _container(g['id'], 'genres', g['name'], len(g['albums']), 'object.container.genre.musicGenre')) for g in gs]
    if oid == 'playlists':
        pls = [p for p in lib.playlists() if not p['rule']]
        return '0', [(lambda p=p: _container(f'pl:{p["id"]}', 'playlists', p['name'], len(p['ids']), 'object.container.playlistContainer'))
                     for p in pls]
    if oid == 'all':
        ts = sorted(ix['songs'].values(), key=lambda t: (remote_lib.norm(remote_lib.a_artist(t)), remote_lib.norm(t.get('album')), remote_lib.order(t)))
        return '0', [(lambda t=t: _item(t, 'all', base)) for t in ts]
    if oid.startswith('ar:'):
        ar = ix['artists'].get(oid[3:])
        if not ar:
            return None
        als = sorted(ar['albums'], key=lambda a: (a['year'] or 9999, remote_lib.norm(a['name'])))
        return 'artists', [(lambda a=a: _album_c(a, oid, base)) for a in als]
    if oid.startswith('g:'):
        g = _genres(ix).get(oid)
        if not g:
            return None
        return 'genres', [(lambda a=a: _album_c(a, oid, base)) for a in _alsort(g['albums'])]
    if oid.startswith('al:'):
        al = _all_ix(lib)['albums'].get(oid[3:])
        if not al:
            return None
        return _al_parent(al), [(lambda t=t: tr(oid)(t)) for t in al['tracks']]
    if oid.startswith('pl:'):
        p = next((p for p in lib.playlists() if f'pl:{p["id"]}' == oid and not p['rule']), None)
        if not p:
            return None
        songs = _all_ix(lib)['songs']
        return 'playlists', [(lambda t=t: tr(oid)(t)) for t in (songs.get(i) for i in p['ids']) if t]
    return None


def metadata(lib, oid, base):
    """その 1 つ（BrowseMetadata）"""
    ix = _all_ix(lib)
    if oid.startswith('t:'):
        t = ix['songs'].get(int(oid[2:])) if oid[2:].isdigit() else None
        if not t:
            return None
        return _item(t, 'al:' + subsonic._hid('al-', remote_lib.album_key(t) if t.get('album') else f'\x1e{os.path.dirname(t["path"]).lower()}'), base)
    if oid.startswith('v:'):
        v = next((v for v in _videos() if v['id'] == oid[2:]), None)
        return _vitem(v, 'videos', base) if v else None
    if oid.startswith('al:') and oid[3:] in ix['albums']:
        al = ix['albums'][oid[3:]]
        return _album_c(al, 'ar:' + al['artistId'] if al.get('kind', 'music') == 'music' else 'k:' + al['kind'], base)
    c = children(lib, oid, base)
    if c is None:
        return None
    parent, kids = c
    title = dict(ROOT + [('videos', 'ミュージックビデオ')]).get(oid) or ('Kanade' if oid == '0' else '')
    if oid.startswith('k:'):
        title = _kinds().get(oid[2:], oid[2:])
    if oid.startswith('ar:'):
        title = subsonic.index(lib)['artists'][oid[3:]]['name']
    elif oid.startswith('g:'):
        title = _genres(subsonic.index(lib))[oid]['name']
    elif oid.startswith('pl:'):
        title = next(p['name'] for p in lib.playlists() if f'pl:{p["id"]}' == oid)
    return _container(oid, parent, title, len(kids))


DIDL_HEAD = ('<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" '
             'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" xmlns:dlna="urn:schemas-dlna-org:metadata-1-0/">')


class SoapError(Exception):
    def __init__(self, code, msg):
        super().__init__(msg)
        self.code = code


def _envelope(service, action, out):
    body = ''.join(f'<{k}>{escape(str(v))}</{k}>' for k, v in out)
    return ('<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
            's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>'
            f'<u:{action}Response xmlns:u="{service}">{body}</u:{action}Response></s:Body></s:Envelope>').encode('utf-8')


def fault(code, msg):
    return ('<?xml version="1.0" encoding="UTF-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
            's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><s:Fault><faultcode>s:Client</faultcode>'
            '<faultstring>UPnPError</faultstring><detail><UPnPError xmlns="urn:schemas-upnp-org:control-1-0">'
            f'<errorCode>{code}</errorCode><errorDescription>{escape(msg)}</errorDescription></UPnPError></detail></s:Fault>'
            '</s:Body></s:Envelope>').encode('utf-8')


def soap(lib, which, action_hdr, body, base):
    """SOAP の操作。返り値は XML（バイト列）。だめなら SoapError"""
    service = CDS if which == 'cds' else CMS
    action = (action_hdr or '').strip('"').rsplit('#', 1)[-1]
    try:
        root = ET.fromstring(body)
    except ET.ParseError:
        raise SoapError(402, 'Invalid Args')
    args = {}
    for el in root.iter():
        if el.tag.rsplit('}', 1)[-1] == action:
            args = {c.tag.rsplit('}', 1)[-1]: (c.text or '') for c in el}
            break
    if which == 'cm':
        if action == 'GetProtocolInfo':
            # 動画の形式も並べる（ここに video/ がないと「動画はない」とみなすテレビがある）
            src = ','.join([protocol(f) for f in sorted(set(AUDIO_TYPES))] +
                           [f'http-get:*:{m}:{FLAGS}' for m in sorted(set(VIDEO_TYPES.values()))])
            return _envelope(service, action, [('Source', src), ('Sink', '')])
        if action == 'GetCurrentConnectionIDs':
            return _envelope(service, action, [('ConnectionIDs', '0')])
        if action == 'GetCurrentConnectionInfo':
            return _envelope(service, action, [('RcsID', '-1'), ('AVTransportID', '-1'), ('ProtocolInfo', ''), ('PeerConnectionManager', ''),
                                               ('PeerConnectionID', '-1'), ('Direction', 'Output'), ('Status', 'OK')])
        raise SoapError(401, 'Invalid Action')
    if action == 'GetSearchCapabilities':
        return _envelope(service, action, [('SearchCaps', '')])
    if action == 'GetSortCapabilities':
        return _envelope(service, action, [('SortCaps', '')])
    if action == 'GetSystemUpdateID':
        return _envelope(service, action, [('Id', update_id(lib))])
    if action != 'Browse':
        raise SoapError(401, 'Invalid Action')
    oid = args.get('ObjectID') or '0'
    flag = args.get('BrowseFlag') or 'BrowseDirectChildren'
    try:
        start = max(0, int(args.get('StartingIndex') or 0))
        count = max(0, int(args.get('RequestedCount') or 0))
    except ValueError:
        raise SoapError(402, 'Invalid Args')
    if flag == 'BrowseMetadata':
        x = metadata(lib, oid, base)
        if x is None:
            raise SoapError(701, 'No such object')
        parts, total = [x], 1
    else:
        c = children(lib, oid, base)
        if c is None:
            raise SoapError(701, 'No such object')
        kids = c[1]
        total = len(kids)
        page = kids[start:start + count] if count else kids[start:start + 5000]
        parts = [f() for f in page]
    result = BAD_XML.sub('', DIDL_HEAD + ''.join(parts) + '</DIDL-Lite>')
    return _envelope(service, action, [('Result', result), ('NumberReturned', len(parts)), ('TotalMatches', total), ('UpdateID', update_id(lib))])


def update_id(lib):
    # 中身が変わったら数字を変える（同じ数字だと、前に読んだ一覧をそのまま使うテレビがある）
    ix = _all_ix(lib)
    return (len(ix['songs']) * 1009 + len(_videos())) % 2147483647


# ---------- SSDP（見つけてもらう） ----------

class Ssdp:
    """host の住所で、M-SEARCH に返事をし、ときどき NOTIFY で知らせる"""
    TYPES = ['upnp:rootdevice', DEV_TYPE, CDS, CMS]

    def __init__(self, host, port, uuid):
        self.host, self.port, self.uuid = host, port, uuid
        self.loc = f'http://{host}:{port}/dlna/desc.xml'
        self.alive = False
        self.sock = None
        self.out = None
        self.error = ''

    def _usn(self, st):
        return f'uuid:{self.uuid}' if st == f'uuid:{self.uuid}' else f'uuid:{self.uuid}::{st}'

    def start(self):
        try:
            s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind(('', 1900))
            try:
                s.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, struct.pack('4s4s', socket.inet_aton(SSDP_ADDR[0]), socket.inet_aton(self.host)))
            except OSError:
                pass   # 127.0.0.1（確かめ用）などでは入れない。M-SEARCH を直接送られたときは返事できる
            s.settimeout(1.0)
            o = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
            o.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 2)
            try:
                o.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(self.host))
            except OSError:
                pass
            o.bind((self.host, 0))
        except OSError as e:
            self.error = f'機器探しの返事（UDP 1900）を待てません（{e.strerror or e}）'
            return False
        self.sock, self.out, self.alive = s, o, True
        threading.Thread(target=self._listen, daemon=True).start()
        threading.Thread(target=self._announce, daemon=True).start()
        return True

    def stop(self):
        if not self.alive:
            return
        self.alive = False
        try:
            self._notify('ssdp:byebye')
        except OSError:
            pass
        for s in (self.sock, self.out):
            try:
                s.close()
            except OSError:
                pass

    def _notify(self, nts):
        for st in [f'uuid:{self.uuid}'] + self.TYPES:
            msg = ('NOTIFY * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nCACHE-CONTROL: max-age=1800\r\n'
                   f'LOCATION: {self.loc}\r\nNT: {st}\r\nNTS: {nts}\r\nSERVER: {SERVER_HDR}\r\nUSN: {self._usn(st)}\r\n\r\n')
            self.out.sendto(msg.encode(), SSDP_ADDR)

    def _announce(self):
        n = 0
        while self.alive:
            try:
                self._notify('ssdp:alive')
            except OSError:
                pass
            n += 1
            # はじめは少し続けて（取りこぼし対策）、そのあとは 15 分ごと
            wait = 3 if n < 3 else 900
            for _ in range(wait):
                if not self.alive:
                    return
                time.sleep(1)

    def _listen(self):
        while self.alive:
            try:
                data, addr = self.sock.recvfrom(4096)
            except socket.timeout:
                continue
            except OSError:
                return
            try:
                self._reply(data, addr)
            except Exception:
                pass

    def _reply(self, data, addr):
        text = data.decode('utf-8', 'replace')
        if not text.startswith('M-SEARCH'):
            return
        h = {}
        for ln in text.split('\r\n')[1:]:
            if ':' in ln:
                k, v = ln.split(':', 1)
                h[k.strip().upper()] = v.strip()
        if 'ssdp:discover' not in h.get('MAN', ''):
            return
        st = h.get('ST', '')
        if st == 'ssdp:all':
            sts = [f'uuid:{self.uuid}'] + self.TYPES
        elif st in self.TYPES or st == f'uuid:{self.uuid}':
            sts = [st]
        else:
            return
        try:
            mx = max(0.0, min(3.0, float(h.get('MX') or 1)))
        except ValueError:
            mx = 1.0
        time.sleep(min(mx, 0.3) * 0.5)
        for s in sts:
            msg = ('HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=1800\r\n'
                   f'DATE: {email.utils.formatdate(usegmt=True)}\r\nEXT:\r\nLOCATION: {self.loc}\r\n'
                   f'SERVER: {SERVER_HDR}\r\nST: {s}\r\nUSN: {self._usn(s)}\r\nContent-Length: 0\r\n\r\n')
            self.out.sendto(msg.encode(), addr)
