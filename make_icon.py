"""アプリのアイコン（static/icon.ico・static/icon.png）を作る。Python だけで描く。"""
import math
import os
import struct
import zlib

BASE = os.path.dirname(os.path.abspath(__file__))
C1, C2 = (124, 156, 255), (92, 60, 230)  # 左上 → 右下のグラデーション


def in_rounded(x, y, r=0.22):
    cx = min(max(x, r), 1 - r)
    cy = min(max(y, r), 1 - r)
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r


def in_ellipse(x, y, hx, hy, a=0.105, b=0.075, ang=-0.38):
    dx, dy = x - hx, y - hy
    c, s = math.cos(ang), math.sin(ang)
    return ((dx * c + dy * s) / a) ** 2 + ((-dx * s + dy * c) / b) ** 2 <= 1


# 2つの音符（♫）
H1, H2 = (0.355, 0.715), (0.655, 0.655)
STEM_W, TOP1, TOP2 = 0.052, 0.285, 0.225
S1 = H1[0] + 0.088
S2 = H2[0] + 0.088


def in_note(x, y):
    if in_ellipse(x, y, *H1) or in_ellipse(x, y, *H2):
        return True
    if S1 - STEM_W <= x <= S1 and TOP1 <= y <= H1[1]:
        return True
    if S2 - STEM_W <= x <= S2 and TOP2 <= y <= H2[1]:
        return True
    if S1 - STEM_W <= x <= S2:
        t = (x - (S1 - STEM_W)) / (S2 - (S1 - STEM_W))
        top = TOP1 + (TOP2 - TOP1) * t
        if top <= y <= top + 0.095:
            return True
    return False


def render(size, ss=4):
    rows = []
    for py in range(size):
        row = bytearray(b'\x00')
        for px in range(size):
            bg = note = 0
            for sy in range(ss):
                for sx in range(ss):
                    x = (px + (sx + 0.5) / ss) / size
                    y = (py + (sy + 0.5) / ss) / size
                    if in_rounded(x, y):
                        bg += 1
                        if in_note(x, y):
                            note += 1
            n = ss * ss
            t = (px + py) / (2 * size)
            base = [C1[i] + (C2[i] - C1[i]) * t for i in range(3)]
            f = note / bg if bg else 0
            rgb = [round(base[i] * (1 - f) + 255 * f) for i in range(3)]
            row += bytes(rgb + [round(255 * bg / n)])
        rows.append(bytes(row))
    raw = b''.join(rows)

    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xffffffff)
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))


def main():
    sizes = [16, 24, 32, 48, 64, 256]
    pngs = [render(s) for s in sizes]
    head = struct.pack('<HHH', 0, 1, len(sizes))
    offset = 6 + 16 * len(sizes)
    entries = b''
    for s, p in zip(sizes, pngs):
        entries += struct.pack('<BBBBHHII', s % 256, s % 256, 0, 0, 1, 32, len(p), offset)
        offset += len(p)
    with open(os.path.join(BASE, 'static', 'icon.ico'), 'wb') as f:
        f.write(head + entries + b''.join(pngs))
    with open(os.path.join(BASE, 'static', 'icon.png'), 'wb') as f:
        f.write(pngs[-1])
    print('static/icon.ico と static/icon.png を作りました')


if __name__ == '__main__':
    main()
