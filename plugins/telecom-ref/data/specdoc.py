"""Paragraphs and tables of a 3GPP spec, in document order, with the clause each sits under.

Reads .docx with python-docx and Word 97 .doc files directly (the piece table of the
WordDocument stream, MS-DOC §2.4.1), so stage-3 specs that 3GPP still ships as .doc
can be read on any OS without a converter. Only text is read: no formatting.
"""

from __future__ import annotations

import re
import struct
from dataclasses import dataclass, field
from pathlib import Path

import docx
import olefile

# "5.2.2.3<TAB>Title", "A.2<TAB>Title"; a trailing "<TAB>12" is a table of contents entry.
HEADING = re.compile(r"^((?:\d+|[A-H])(?:\.\d+)*)\t(?!.*\t\d+$)\S")
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


@dataclass
class Table:
    clause: str | None
    rows: list[list[str]]


@dataclass
class SpecDoc:
    # (paragraph text, clause) for body paragraphs outside tables.
    lines: list[tuple[str, str | None]] = field(default_factory=list)
    tables: list[Table] = field(default_factory=list)
    headings: dict[str, str] = field(default_factory=dict)

    def heading(self, clause: str | None, text: str) -> str | None:
        number = HEADING.match(text)
        if not number:
            return clause
        self.headings.setdefault(number.group(1), text[len(number.group(1)):].strip())
        return number.group(1)


def clean(text: str) -> str:
    return re.sub(r"[ \t]+", " ", text.replace("\xa0", " ").replace("\u2011", "-")).strip()


def read_spec(paths: list[Path]) -> SpecDoc:
    """One spec from its document parts in order (TS 29.522 ships a cover, a main body, and annexes)."""
    out = SpecDoc()
    for path in paths:
        if path.suffix.lower() == ".doc":
            _read_doc(path, out)
        else:
            _read_docx(path, out)
    return out


# --------------------------------------------------------------------------
# .docx


def _docx_text(element) -> str:
    pieces = []
    for node in element.iter():
        if node.tag == f"{W}t":
            pieces.append(node.text or "")
        elif node.tag == f"{W}tab":
            pieces.append("\t")
        elif node.tag in (f"{W}br", f"{W}cr"):
            pieces.append("\n")
    return "".join(pieces).replace("\xa0", " ")


def _read_docx(path: Path, out: SpecDoc) -> None:
    document = docx.Document(str(path))
    clause: str | None = None
    for child in document.element.body.iterchildren():
        if child.tag == f"{W}p":
            text = _docx_text(child)
            clause = out.heading(clause, text) if text.strip() else clause
            out.lines.append((text, clause))
        elif child.tag == f"{W}tbl":
            rows = []
            for tr in child.iter(f"{W}tr"):
                cells = []
                for tc in tr.iterchildren(f"{W}tc"):
                    cells.append(clean("\n".join(_docx_text(p) for p in tc.iter(f"{W}p"))))
                rows.append(cells)
            out.tables.append(Table(clause, rows))


# --------------------------------------------------------------------------
# Word 97 .doc


def _doc_text(path: Path) -> str:
    """The document's characters in CP order, from the piece table (MS-DOC §2.8.35 Clx)."""
    with olefile.OleFileIO(str(path)) as ole:
        word = ole.openstream("WordDocument").read()
        flags = struct.unpack_from("<H", word, 0x0A)[0]
        table = ole.openstream("1Table" if flags & 0x0200 else "0Table").read()
    fc_clx, lcb_clx = struct.unpack_from("<II", word, 0x01A2)  # FibRgFcLcb97.fcClx
    clx = table[fc_clx:fc_clx + lcb_clx]
    i = 0
    while clx[i] == 0x01:  # Prc entries come before the Pcdt
        i += 3 + struct.unpack_from("<H", clx, i + 1)[0]
    if clx[i] != 0x02:
        raise ValueError(f"{path.name}: no piece table")
    lcb = struct.unpack_from("<I", clx, i + 1)[0]
    plc = clx[i + 5:i + 5 + lcb]
    n = (lcb - 4) // 12
    cps = struct.unpack_from(f"<{n + 1}I", plc, 0)
    parts = []
    for k in range(n):
        fc = struct.unpack_from("<I", plc, 4 * (n + 1) + 8 * k + 2)[0]
        length = cps[k + 1] - cps[k]
        if fc & 0x40000000:
            offset = (fc & ~0x40000000) // 2
            parts.append(word[offset:offset + length].decode("cp1252", "replace"))
        else:
            parts.append(word[fc:fc + 2 * length].decode("utf-16-le", "replace"))
    return "".join(parts)


def _strip_fields(text: str) -> str:
    """Field instructions (between 0x13 and 0x14) dropped, results kept."""
    out = []
    depth_instr: list[bool] = []
    for ch in text:
        if ch == "\x13":
            depth_instr.append(True)
        elif ch == "\x14":
            if depth_instr:
                depth_instr[-1] = False
        elif ch == "\x15":
            if depth_instr:
                depth_instr.pop()
        elif not (depth_instr and depth_instr[-1]):
            out.append(ch)
    return "".join(out)


def _read_doc(path: Path, out: SpecDoc) -> None:
    text = _strip_fields(_doc_text(path))
    text = text.replace("\x1e", "-").replace("\x1f", "").replace("\x0b", "\n").replace("\x0c", "\r")
    text = re.sub(r"[\x01\x08]", "", text)
    clause: str | None = None
    pos = 0
    while pos < len(text):
        para_end = text.find("\r", pos)
        if para_end == -1:
            para_end = len(text)
        cell_end = text.find("\x07", pos, para_end)
        if cell_end == -1:
            line = text[pos:para_end]
            clause = out.heading(clause, line) if line.strip() else clause
            out.lines.append((line, clause))
            pos = para_end + 1
            continue
        # A table whose first cell is one paragraph: cells end at 0x07, each row with an extra 0x07 mark.
        pos = _read_doc_table(text, pos, clause, out)


def _read_doc_table(text: str, pos: int, clause: str | None, out: SpecDoc) -> int:
    """Rows of the table at pos, as many cells per row as the first row has; ends at a row mark before a paragraph mark."""
    def cell_at(start: int) -> tuple[str, int]:
        end = text.find("\x07", start)
        if end == -1:
            return text[start:], len(text)
        return text[start:end], end + 1

    header: list[str] = []
    while True:
        cell, pos = cell_at(pos)
        if cell == "" or pos >= len(text):
            break
        header.append(clean(cell.replace("\r", "\n")))
    rows = [header]
    while pos < len(text) and text[pos] != "\r" and header:
        row = []
        for _ in header:
            cell, pos = cell_at(pos)
            row.append(clean(cell.replace("\r", "\n")))
        mark, after = cell_at(pos)
        if mark != "":
            # Rows with merged or extra cells: keep the cells up to the next row mark.
            while mark != "" and after < len(text):
                row.append(clean(mark.replace("\r", "\n")))
                mark, after = cell_at(after)
        pos = after
        rows.append(row)
    out.tables.append(Table(clause, rows))
    return pos + 1 if pos < len(text) and text[pos] == "\r" else pos
