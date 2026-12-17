"""Stdlib-only candidate for the public meeting reconciliation fixture."""

import base64
import io
import json
import re
import sys
import xml.etree.ElementTree as ET
import zipfile
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path
from xml.sax.saxutils import escape

XML = '<?xml version="1.0" encoding="UTF-8"?>'
OX, AP = "http://schemas.openxmlformats.org", "application/vnd.openxmlformats-"
NS, REL, PKG = (
    f"{OX}/spreadsheetml/2006/main",
    f"{OX}/officeDocument/2006/relationships",
    f"{OX}/package/2006/relationships",
)
EPOCH = (2000, 1, 1, 0, 0, 0)
IDS = {"claims": {"claim", "ticket"}, "proofs": {"proof", "document"}}
TAGS = {"tag", "badge"}


def _text(element):
    return "".join(part.text or "" for part in element.iter(f"{{{NS}}}t"))


def read_rows(data):
    # Both public exports contain a single sheet and use A1 cell references.
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        shared = []
        if "xl/sharedStrings.xml" in archive.namelist():
            strings = ET.fromstring(archive.read("xl/sharedStrings.xml"))
            shared = [_text(item) for item in strings.findall(f"{{{NS}}}si")]
        root = ET.fromstring(archive.read("xl/worksheets/sheet1.xml"))
    rows = []
    for row in root.iter(f"{{{NS}}}row"):
        cells = {}
        for cell in row.findall(f"{{{NS}}}c"):
            column = cell.attrib["r"].rstrip("0123456789")
            kind = cell.get("t", "n")
            value = cell.findtext(f"{{{NS}}}v", "")
            if kind == "inlineStr":
                value = _text(cell)
            elif kind == "s":
                value = shared[int(value)]
            elif kind not in ("n", "str"):
                raise ValueError("Unexpected cell type")
            cells[column] = value
        if any(v.strip() for v in cells.values()):
            rows.append((int(row.attrib["r"]), cells))
    return rows


def parse_table(data, kind):
    rows = read_rows(data)
    if not rows:
        raise ValueError(kind)
    cols, unit = {}, ""
    for col, raw in rows[0][1].items():
        toks = set(re.findall(r"[a-z0-9]+", raw.lower()))
        if ({"cent", "cents"} & toks) or "\u00a2" in raw:
            role, unit = "amt", "cents"
        elif ({"usd", "dollar", "dollars"} & toks) or "$" in raw:
            role, unit = "amt", "usd"
        elif TAGS & toks:
            role = "tag"
        elif IDS[kind] & toks:
            role = "id"
        else:
            continue
        if role in cols:
            raise ValueError(role)
        cols[role] = col
    if len(cols) != 3:
        raise ValueError(kind)
    out = []
    for rn, cells in rows[1:]:
        rid, tag = (
            cells.get(cols["id"], "").strip(),
            re.sub(r"[\s-]+", "", cells.get(cols["tag"], "")).casefold(),
        )
        d = Decimal(cells.get(cols["amt"], "").strip().replace(",", ""))
        v = d * 100 if unit == "usd" else d
        r = v.to_integral_value(rounding=ROUND_HALF_UP) if d.is_finite() else None
        if not rid or not tag or r is None or abs(v - r) > Decimal("1e-9"):
            raise ValueError(rn)
        out.append((rn, rid, tag, int(r)))
    return out


def _s(ref, text):
    sp = ' xml:space="preserve"' if text != text.strip() else ""
    return f'<c r="{ref}" t="inlineStr"><is><t{sp}>{escape(text)}</t></is></c>'


def _rels(items):
    return (
        f'{XML}<Relationships xmlns="{PKG}">'
        + "".join(
            f'<Relationship Id="rId{i}" Type="{REL}/{k}" Target="{t}"/>'
            for i, (k, t) in enumerate(items, 1)
        )
        + "</Relationships>"
    )


def build_xlsx(res, total):
    rxml = [
        f'<row r="1">{_s("A1", "Claim")}{_s("B1", "Cents")}{_s("C1", "Status")}{_s("D1", "Proofs")}</row>'
    ]
    for i, (_, cid, cents, st, ms) in enumerate(res, 2):
        pc = _s(f"D{i}", ",".join(p for _, p in ms)) if ms else ""
        rxml.append(
            f'<row r="{i}">{_s(f"A{i}", cid)}<c r="B{i}"><v>{cents}</v></c>{_s(f"C{i}", st)}{pc}</row>'
        )
    last = len(res) + 2
    rxml.append(
        f'<row r="{last}">{_s(f"A{last}", "Verified cents")}<c r="B{last}"><v>{total}</v></c></row>'
    )
    ct = f"{AP}officedocument.spreadsheetml"
    ov = "".join(
        f'<Override PartName="/xl/{p}" ContentType="{ct}.{t}+xml"/>'
        for p, t in (
            ("workbook.xml", "sheet.main"),
            ("worksheets/sheet1.xml", "worksheet"),
            ("styles.xml", "styles"),
        )
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
        for name, body in (
            (
                "[Content_Types].xml",
                f'{XML}<Types xmlns="{OX}/package/2006/content-types"><Default Extension="rels" ContentType="{AP}package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>{ov}</Types>',
            ),
            ("_rels/.rels", _rels((("officeDocument", "xl/workbook.xml"),))),
            (
                "xl/workbook.xml",
                f'{XML}<workbook xmlns="{NS}" xmlns:r="{REL}"><sheets><sheet name="Comparison" sheetId="1" state="visible" r:id="rId1"/></sheets></workbook>',
            ),
            (
                "xl/_rels/workbook.xml.rels",
                _rels((("worksheet", "worksheets/sheet1.xml"), ("styles", "styles.xml"))),
            ),
            (
                "xl/styles.xml",
                f'{XML}<styleSheet xmlns="{NS}"><fonts count="1"><font/></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellXfs></styleSheet>',
            ),
            (
                "xl/worksheets/sheet1.xml",
                f'{XML}<worksheet xmlns="{NS}"><dimension ref="A1:D{last}"/><sheetViews><sheetView workbookViewId="0"/></sheetViews><sheetData>{"".join(rxml)}</sheetData></worksheet>',
            ),
        ):
            info = zipfile.ZipInfo(name, EPOCH)
            info.compress_type, info.external_attr = zipfile.ZIP_DEFLATED, 0o644 << 16
            zf.writestr(info, body.encode())
    return buf.getvalue()


def reconcile(claims_b, proofs_b, version, deadline):
    m, dl = re.fullmatch(r"v?([1-9]\d*)", version.strip()), deadline.strip()
    if not m or not dl:
        raise ValueError("args")
    ver, by_key = f"v{m.group(1)}", {}
    for rn, pid, tag, cents in parse_table(proofs_b, "proofs"):
        by_key.setdefault((tag, cents), []).append((rn, pid))
    res, total, seen = [], 0, set()
    for rn, cid, tag, cents in parse_table(claims_b, "claims"):
        # This fixture has no rule for allocating a proof across repeated claims.
        if (tag, cents) in seen:
            raise ValueError("Repeated claim key requires review")
        seen.add((tag, cents))
        ms = by_key.get((tag, cents), [])
        st = "verified" if len(ms) == 1 else ("missing" if not ms else "ambiguous")
        total += cents if st == "verified" else 0
        res.append((rn, cid, cents, st, ms))
    lines = [
        f"# Meeting {dl}",
        *[
            f"- [{cid}]({ver}/claims.xlsx#row={rn}) {cents} cents {st}"
            + "".join(f" [{p}]({ver}/proofs.xlsx#row={pr})" for pr, p in ms)
            for rn, cid, cents, st, ms in res
        ],
        f"Verified cents: {total}",
    ]
    out = json.dumps(
        {
            "workbook": base64.b64encode(build_xlsx(res, total)).decode(),
            "report": chr(10).join(lines),
        },
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode()
    if len(out) > 16384:
        raise ValueError(len(out))
    return out


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Usage: python3 -I - <sourceVersion> <deadline>")
    Path("/stage/0").write_bytes(
        reconcile(
            Path("/input/0").read_bytes(), Path("/input/1").read_bytes(), sys.argv[1], sys.argv[2]
        )
    )
