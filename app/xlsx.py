"""Excel（.xlsx）を作る・読む。外の部品は使わない（中身は ZIP と XML）。
作る：シート（タブ）ごとに行の一覧。1 行目は見出し（太字・固定・フィルター付き）。
読む：シートの名前 → 行の一覧（文字にして返す）。"""
import io
import re
import zipfile
from xml.etree import ElementTree as ET
from xml.sax.saxutils import escape

_BAD = re.compile('[\x00-\x08\x0b\x0c\x0e-\x1f]')   # XML に入れられない文字
NS = {'m': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
R_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'


def _col(i):
    s = ''
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        s = chr(65 + r) + s
    return s


def _sheet_name(name, used):
    n = re.sub(r'[\[\]:*?/\\]', '_', str(name or 'Sheet'))[:31] or 'Sheet'
    base, k = n, 2
    while n.lower() in used:
        n = f'{base[:28]}({k})'
        k += 1
    used.add(n.lower())
    return n


def _width(rows, c):
    w = 6
    for r in rows[:500]:
        if c < len(r) and r[c] is not None:
            s = str(r[c])
            w = max(w, sum(2 if ord(ch) > 0x2e7f else 1 for ch in s[:60]) + 2)
    return min(w, 60)


def _sheet_xml(rows):
    out = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
           '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">']
    ncol = max((len(r) for r in rows), default=0)
    if rows:
        out.append('<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>')
    if ncol:
        out.append('<cols>' + ''.join(f'<col min="{c + 1}" max="{c + 1}" width="{_width(rows, c)}" customWidth="1"/>' for c in range(ncol)) + '</cols>')
    out.append('<sheetData>')
    for ri, row in enumerate(rows):
        cells = []
        for ci, v in enumerate(row):
            if v is None or v == '':
                continue
            ref = f'{_col(ci)}{ri + 1}'
            st = ' s="1"' if ri == 0 else ''
            if isinstance(v, bool):
                cells.append(f'<c r="{ref}"{st} t="inlineStr"><is><t>{"はい" if v else "いいえ"}</t></is></c>')
            elif isinstance(v, (int, float)) and ri:
                cells.append(f'<c r="{ref}"{st}><v>{v}</v></c>')
            else:
                s = _BAD.sub('', str(v))[:32767]
                cells.append(f'<c r="{ref}"{st} t="inlineStr"><is><t xml:space="preserve">{escape(s)}</t></is></c>')
        out.append(f'<row r="{ri + 1}">' + ''.join(cells) + '</row>')
    out.append('</sheetData>')
    if rows and ncol:
        out.append(f'<autoFilter ref="A1:{_col(ncol - 1)}{len(rows)}"/>')
    out.append('</worksheet>')
    return ''.join(out)


def build(sheets):
    """sheets: [{'name': 名前, 'rows': [[値, ...], ...]}] → .xlsx のバイト列"""
    used, names = set(), []
    for s in sheets:
        names.append(_sheet_name(s.get('name'), used))
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w', zipfile.ZIP_DEFLATED) as z:
        z.writestr('[Content_Types].xml',
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                   '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                   '<Default Extension="xml" ContentType="application/xml"/>'
                   '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
                   '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>'
                   + ''.join(f'<Override PartName="/xl/worksheets/sheet{i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' for i in range(len(names)))
                   + '</Types>')
        z.writestr('_rels/.rels',
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
                   '</Relationships>')
        z.writestr('xl/workbook.xml',
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   f'<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="{R_NS}"><sheets>'
                   + ''.join(f'<sheet name="{escape(n, {chr(34): "&quot;"})}" sheetId="{i + 1}" r:id="rId{i + 1}"/>' for i, n in enumerate(names))
                   + '</sheets></workbook>')
        z.writestr('xl/_rels/workbook.xml.rels',
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
                   + ''.join(f'<Relationship Id="rId{i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet{i + 1}.xml"/>' for i in range(len(names)))
                   + f'<Relationship Id="rId{len(names) + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>'
                   '</Relationships>')
        z.writestr('xl/styles.xml',
                   '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
                   '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
                   '<fonts count="2"><font><sz val="11"/><name val="Yu Gothic"/></font><font><b/><sz val="11"/><name val="Yu Gothic"/></font></fonts>'
                   '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>'
                   '<fill><patternFill patternType="solid"><fgColor rgb="FFE8EAF0"/><bgColor indexed="64"/></patternFill></fill></fills>'
                   '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>'
                   '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>'
                   '<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'
                   '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/></cellXfs>'
                   '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'
                   '</styleSheet>')
        for i, s in enumerate(sheets):
            z.writestr(f'xl/worksheets/sheet{i + 1}.xml', _sheet_xml(s.get('rows') or []))
    return buf.getvalue()


def _ref_col(ref):
    n = 0
    for ch in re.match(r'[A-Z]+', ref).group(0):
        n = n * 26 + ord(ch) - 64
    return n - 1


def _fmt_num(v):
    try:
        f = float(v)
    except ValueError:
        return v
    return str(int(f)) if f.is_integer() and abs(f) < 1e15 else repr(f)


def read(data):
    """.xlsx のバイト列 → [(シート名, [[文字, ...], ...])]（並びはブックのとおり）"""
    try:
        z = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile:
        raise ValueError('Excel（.xlsx）のファイルではありません')
    with z:
        names = set(z.namelist())
        shared = []
        if 'xl/sharedStrings.xml' in names:
            for si in ET.fromstring(z.read('xl/sharedStrings.xml')).findall('m:si', NS):
                shared.append(''.join(t.text or '' for t in si.iter(f'{{{NS["m"]}}}t')))
        wb = ET.fromstring(z.read('xl/workbook.xml'))
        rels = {}
        for r in ET.fromstring(z.read('xl/_rels/workbook.xml.rels')):
            rels[r.get('Id')] = r.get('Target')
        out = []
        for sh in wb.find('m:sheets', NS):
            target = rels.get(sh.get(f'{{{R_NS}}}id'), '')
            path = target.lstrip('/') if target.startswith('/') else 'xl/' + target
            if path not in names:
                continue
            rows = []
            for row in ET.fromstring(z.read(path)).iter(f'{{{NS["m"]}}}row'):
                cells = {}
                for c in row.findall('m:c', NS):
                    t = c.get('t')
                    if t == 'inlineStr':
                        v = ''.join(x.text or '' for x in c.iter(f'{{{NS["m"]}}}t'))
                    else:
                        ve = c.find('m:v', NS)
                        v = ve.text if ve is not None and ve.text is not None else ''
                        if t == 's' and v:
                            v = shared[int(v)] if int(v) < len(shared) else ''
                        elif t == 'b':
                            v = 'はい' if v == '1' else 'いいえ'
                        elif t in (None, 'n') and v:
                            v = _fmt_num(v)
                    cells[_ref_col(c.get('r')) if c.get('r') else len(cells)] = v
                ri = int(row.get('r') or len(rows) + 1) - 1
                while len(rows) < ri:
                    rows.append([])
                rows.append([cells.get(i, '') for i in range(max(cells) + 1)] if cells else [])
            out.append((sh.get('name'), rows))
        return out
