"""PFCP tables from the Rel-18 TS 29.244.

Every value comes from a table of the spec document: the message types of
Table 7.3-1 with their Sxa, Sxb, Sxc, N4, and N4mb applicability, the IE
types of Table 8.1.2-1, the cause values of Table 8.2.1-1, and the IE tables
of clauses 7.4 and 7.5 ("Information Elements in a PFCP Session Establishment
Request", "Create PDR IE within PFCP Session Establishment Request"). Clause
numbers come from the document headings and table numbers.

The IE tables merge cells across the grid, so python-docx repeats some cells
and not others. Rows are read from the table XML instead, one value per
<w:tc>, which gives every row the same columns: name, P, Condition / Comment,
one column per reference point, IE Type.

TS 29.244 is not fully consistent with itself: Table 8.1.2-1 cites a few
grouped IEs' tables under the wrong number, and a few grouped tables state an
IE type value Table 8.1.2-1 gives another IE. Each grouped IE therefore takes
the table its Table 8.1.2-1 row cites only when that table names the IE or
states its value; otherwise the table that does. Table 8.1.2-1 wins for type
values. The build log lists every place where the two disagree.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from pathlib import Path

import docx

from gtp import NS, DocTable, doc_lines, doc_tables, flat, heading_index, norm, reply_name, strip_notes

DOC = "TS 29.244"
PROTOCOL = "proto/PFCP"
# The reference point columns of the message type and IE tables, in the order the spec prints them.
COLUMNS = ("Sxa", "Sxb", "Sxc", "N4", "N4mb")

# "Table 7.5.2.2-1: Create PDR IE within ...", also with a stray prefix ("T Table 7.5.4.9-1") or a
# trailing dot after the number ("Table 7.5.2.9-5.:").
CAPTION = re.compile(r"^(?:\S{1,2}\s+)?Table\s*(\d+(?:\.\d+)+(?:-\d+)?)\.?\s*:\s*(.+)$")
DECLARED_TYPE = re.compile(r"=\s*(\d+)\s*\(\s*decimal\s*\)", re.I)
CITED_TABLE = re.compile(r"[Tt]able\s*(\d+(?:\.\d+)+-\d+)")
MESSAGE_TABLE = re.compile(r"^Information Elements? in (?:an? )?(.+)$", re.I)


def pfcp_msg_id(value: int) -> str:
    return f"pfcp.msg/{value}"


def pfcp_ie_id(value: int) -> str:
    return f"pfcp.ie/{value}"


def pfcp_cause_id(value: int) -> str:
    return f"pfcp.cause/{value}"


def short_message(name: str) -> str:
    """'PFCP Session Establishment Request' -> 'Session Establishment Request'."""
    return name.removeprefix("PFCP ")


def bare_name(name: str) -> str:
    """An IE name without the message or IE it is qualified by.

    'Usage Report (Session Modification Response)', 'TSC Management Information IE within PFCP Session
    Modification Request', and 'QoS Information in GTP-U Path QoS Report' -> 'Usage Report', 'TSC
    Management Information', 'QoS Information'.
    """
    name = re.sub(r"\s*\([^()]*\)\s*$", "", name)
    name = re.split(r"\s+(?:IE\s+)?(?:within|in)\s+", name, maxsplit=1)[0]
    return flat(re.sub(r"\s+IEs?$", "", name))


def qualifier(name: str) -> str | None:
    """The message or IE an IE name is qualified by, the part bare_name drops."""
    match = re.search(r"\(([^()]*)\)\s*$", name) or re.search(r"\s(?:IE\s+)?(?:within|in)\s+(.+)$", name)
    return flat(match.group(1).removeprefix("within ")) if match else None


# --------------------------------------------------------------------------
# Raw table rows


def raw_rows(table) -> list[list[str]]:
    """One list per <w:tr>, one string per <w:tc>: merged cells appear once, at their first grid column.

    A cell merged down from the row above (<w:vMerge/> without "restart") repeats that cell's text, so a
    row that only adds a condition for another reference point ("Source IP Address", O on N4 and M on N4mb
    in Table 7.5.2.2-4) keeps its name and IE type.
    """
    out: list[list[str]] = []
    for tr in table._tbl.iterchildren(f"{NS}tr"):
        cells = []
        for index, tc in enumerate(tr.iterchildren(f"{NS}tc")):
            merge = tc.find(f"{NS}tcPr/{NS}vMerge")
            above = out[-1] if out else []
            if merge is not None and merge.get(f"{NS}val") != "restart" and index < len(above):
                cells.append(above[index])
                continue
            paragraphs = []
            for p in tc.iter(f"{NS}p"):
                parts = []
                for node in p.iter(f"{NS}t", f"{NS}tab", f"{NS}br"):
                    parts.append((node.text or "") if node.tag == f"{NS}t" else " ")
                paragraphs.append("".join(parts))
            cells.append("\n".join(paragraphs).replace("\xa0", " ").strip())
        out.append(cells)
    return out


# --------------------------------------------------------------------------
# Parsed rows


@dataclass
class MessageRow:
    type: int
    name: str
    scope: str  # node or session
    applicability: list[str]


@dataclass
class IeTypeRow:
    type: int
    name: str
    length: str | None
    reference: str  # the Comment / Reference column after the slash: "Table 7.5.2.2-1", "Clause 8.2.36"
    fixed_octets: str | None


@dataclass
class CauseRow:
    code: int
    name: str
    category: str


@dataclass
class IeRow:
    name: str
    type_text: str
    presence: str
    applicability: list[str]
    cited: list[str]  # tables the Condition / Comment cell cites: "7.5.2.2-1"


@dataclass
class IeTable:
    number: str
    title: str
    clause: str | None
    rows: list[IeRow]
    declared: int | None = None  # "Create PDR IE Type = 1 (decimal)"; None for a message's own table
    group_name: str | None = None  # "Create PDR"; None for a message's own table
    message: str | None = None  # the message the table belongs to, by its clause or caption


@dataclass
class PfcpTables:
    messages: list[MessageRow]
    ies: list[IeTypeRow]
    causes: list[CauseRow]
    tables: list[IeTable]
    message_clauses: dict[str, str]  # message name -> clause
    ie_clauses: dict[int, str]  # IE type -> the clause defining it
    type_table_clause: str
    ie_table_clause: str
    cause_table_clause: str
    log: list[str] = field(default_factory=list)


# --------------------------------------------------------------------------
# Message types, IE types, causes


def message_types(table: DocTable, names: dict[int, str]) -> list[MessageRow]:
    """Table 7.3-1, with each message's group and the reference points its X marks name."""
    header = table.rows[1]
    columns = {name: header.index(name) for name in COLUMNS}
    out = []
    scope: str | None = None
    for cells in table.rows[2:]:
        value, name = flat(cells[0]), flat(cells[1])
        if not value:
            scope = "node" if "node related" in name.lower() else "session" if "session related" in name.lower() else None
            continue
        if not value.isdigit() or re.match(r"(Reserved|For future use)", name, re.I):
            continue
        if scope is None:
            raise SystemExit(f"TS 29.244 Table 7.3-1: message {value} sits under no node or session group")
        out.append(MessageRow(
            type=int(value), name=names.get(int(value), name), scope=scope,
            applicability=[c for c, i in columns.items() if flat(cells[i]).upper() == "X"],
        ))
    return out


LENGTH_KIND = {"fixed": "Fixed", "fixedlength": "Fixed", "variable": "Variable", "variablelength": "Variable",
               "extendable": "Extendable", "extendablelength": "Extendable"}


def ie_types(table: DocTable) -> list[IeTypeRow]:
    """Table 8.1.2-1."""
    out = []
    for cells in table.rows[1:]:
        value, name = flat(cells[0]), strip_notes(cells[1])
        if not value.isdigit() or re.match(r"(Reserved|Spare|For future|Used by)", name, re.I):
            continue
        kind, _, reference = flat(cells[2]).partition("/")
        octets = flat(cells[3])
        out.append(IeTypeRow(
            type=int(value), name=name, length=LENGTH_KIND.get(norm(kind)), reference=flat(reference),
            fixed_octets=None if octets.lower() in ("", "not applicable") else octets,
        ))
    return out


def causes(table: DocTable) -> list[CauseRow]:
    """Table 8.2.1-1: the category is the table's "Message Type" column."""
    out = []
    for cells in table.rows[1:]:
        value, meaning, kind = flat(cells[1]), strip_notes(cells[2]).rstrip("."), norm(cells[0])
        if not value.isdigit() or re.match(r"(Reserved|Spare)", meaning, re.I):
            continue
        category = "acceptance" if kind.startswith("acceptance") else "rejection" if kind.startswith("rejection") else None
        if category is None:
            raise SystemExit(f"TS 29.244 Table 8.2.1-1: no category for cause {value}")
        out.append(CauseRow(int(value), meaning, category))
    return out


# --------------------------------------------------------------------------
# IE tables


def ie_rows(rows: list[list[str]], where: str) -> list[IeRow]:
    """The rows under the header that names the reference point columns."""
    # Two header rows: "Information elements | P | Condition / Comment | Appl. | IE Type", then the
    # reference point names under "Appl.", with the other cells merged down and so empty.
    start = next((k for k, r in enumerate(rows) if k > 0 and "Sxa" in r
                  and norm(rows[k - 1][0]).startswith("informationelement")), None)
    if start is None:
        raise SystemExit(f"TS 29.244 {where}: no header row naming the reference points")
    header = rows[start]
    if header[3:3 + len(COLUMNS)] != list(COLUMNS) or len(header) != 4 + len(COLUMNS) or norm(rows[start - 1][-1]) != "ietype":
        raise SystemExit(f"TS 29.244 {where}: unexpected columns {header}")
    out = []
    for cells in rows[start + 1:]:
        if len(cells) == 1 or norm(cells[0]).startswith("note"):
            continue
        if len(cells) != len(header):
            raise SystemExit(f"TS 29.244 {where}: a row has {len(cells)} cells, the header {len(header)}: {cells[:2]}")
        name = strip_notes(cells[0])
        if not name:
            continue
        out.append(IeRow(
            name=name,
            # Three Ethernet Inactivity Timer rows leave the IE Type cell empty; the row is named after its IE.
            type_text=strip_notes(cells[-1]) or name,
            presence=strip_notes(cells[1]),
            applicability=[c for k, c in enumerate(COLUMNS) if flat(cells[3 + k]).upper() == "X"],
            cited=CITED_TABLE.findall(cells[2]),
        ))
    return out


def group_name(title: str) -> str:
    """'Create PDR IE within PFCP Session Establishment Request' -> 'Create PDR'."""
    title = re.sub(r"^Information Elements? in (?:an? )?", "", title, flags=re.I)
    return bare_name(title)


def message_of_clause(clause: str | None, message_clauses: dict[str, str]) -> str | None:
    """The message whose clause holds `clause`: 7.5.2.2 -> PFCP Session Establishment Request (7.5.2)."""
    if clause is None:
        return None
    best = None
    for name, own in message_clauses.items():
        if clause == own or clause.startswith(own + "."):
            if best is None or len(own) > len(message_clauses[best]):
                best = name
    return best


def ie_tables(tables: list[DocTable], raw: list[list[list[str]]], message_clauses: dict[str, str],
              log: list[str]) -> list[IeTable]:
    """Every message IE table and grouped IE table of clauses 7.4 and 7.5."""
    names = list(message_clauses)
    out = []
    for table in tables:
        if not table.clause or not re.match(r"7\.[45]\.", table.clause):
            continue
        match = CAPTION.match(table.caption)
        rows = raw[table.index]
        if not match or not any("Sxa" in r for r in rows):
            continue
        number, title = match.group(1), flat(match.group(2))
        declared = next((int(m.group(1)) for r in rows[:2] for c in r if (m := DECLARED_TYPE.search(c))), None)
        parsed = ie_rows(rows, f"Table {number}")
        if declared is None:
            main = MESSAGE_TABLE.match(title)
            wanted = norm(short_message(main.group(1))) if main else ""
            message = next((n for n in names if norm(short_message(n)) == wanted), None)
            if message is None:
                log.append(f"TS 29.244 Table {number}: an IE table that names no message: {title}")
                continue
            out.append(IeTable(number, title, table.clause, parsed, message=message))
        else:
            message = message_of_clause(table.clause, message_clauses)
            out.append(IeTable(number, title, table.clause, parsed, declared=declared, group_name=group_name(title),
                               message=message))
    return out


# --------------------------------------------------------------------------
# Reading the spec


def titles_ie(title: str, name: str) -> bool:
    """Whether a clause title names an IE: "Packet Detection Rule ID (PDR ID)" names PDR ID, "Linked URR ID IE" Linked URR ID."""
    title = re.sub(r"\s+IE$", "", title)
    forms = {title, re.sub(r"\s*\([^()]*\)", "", title), *re.findall(r"\(([^()]*)\)", title)}
    return norm(name) in {norm(f) for f in forms}


def read(path: Path, config: dict) -> PfcpTables:
    tables = doc_tables(path)
    raw = [raw_rows(t) for t in docx.Document(str(path)).tables]
    lines = doc_lines(path)
    log: list[str] = []

    def find(title: str) -> DocTable:
        for table in tables:
            match = CAPTION.match(table.caption)
            if match and norm(match.group(2)) == norm(title):
                return table
        raise SystemExit(f"TS 29.244: no table titled {title!r}")

    type_table = find("Message Types")
    messages = message_types(type_table, {int(k): v for k, v in (config.get("messageNames") or {}).items()})
    headings = heading_index(lines, "7")
    message_clauses: dict[str, str] = {}
    for m in messages:
        clause = headings.get(norm(m.name)) or headings.get(norm(short_message(m.name)))
        if clause is None:
            raise SystemExit(f"TS 29.244: no clause 7 heading for {m.name}")
        message_clauses[m.name] = clause

    ie_table = find("Information Element Types")
    ies = ie_types(ie_table)
    cause_table = find("Cause values")
    found = ie_tables(tables, raw, message_clauses, log)

    # The clause defining each IE that is not grouped: the cited clause when its heading names the IE,
    # else the clause 8.2 heading with the IE's name.
    # Some clause 8.2 headings are not styled as headings, so titles are read from any paragraph that
    # starts with a clause 8.2 number; the last one wins over the table of contents.
    clause_titles: dict[str, str] = {}
    for text, _ in lines:
        if numbered := re.match(r"^(8\.2\.\d+)\s+(\S.*?)(?:\s+\d+)?$", text):
            clause_titles[numbered.group(1)] = numbered.group(2)
    ie_headings = heading_index(lines, "8.2")
    ie_clauses: dict[int, str] = {}
    for ie in ies:
        cited = re.search(r"(\d+(?:[.\s]\d+)+)", ie.reference)
        number = re.sub(r"(?<=\d)\s+(?=\d)", ".", cited.group(1)) if cited else None
        if number and number.startswith("7."):
            continue  # a grouped IE: its clause is its table's
        by_title = ie_headings.get(norm(ie.name))
        if number and number in clause_titles and titles_ie(clause_titles[number], ie.name):
            ie_clauses[ie.type] = number
        elif by_title:
            if number != by_title:
                log.append(f"TS 29.244 Table 8.1.2-1: IE {ie.type} {ie.name} cites {ie.reference}; its heading is {by_title}")
            ie_clauses[ie.type] = by_title
        elif number:
            log.append(f"TS 29.244 Table 8.1.2-1: IE {ie.type} {ie.name}: no heading names it; using the cited {number}")
            ie_clauses[ie.type] = number
    return PfcpTables(
        messages=messages, ies=ies, causes=causes(cause_table), tables=found, message_clauses=message_clauses,
        ie_clauses=ie_clauses, type_table_clause=type_table.clause or "7.3", ie_table_clause=ie_table.clause or "8.1.2",
        cause_table_clause=cause_table.clause or "8.2.1", log=log,
    )


# --------------------------------------------------------------------------
# Resolving IE type names and grouped IE tables


class IeIndex:
    """IE type text as the IE tables print it to the IE type value, in the context of one message."""

    def __init__(self, ies: list[IeTypeRow], aliases: dict[str, str]):
        self.ies = {ie.type: ie for ie in ies}
        self.full: dict[str, int] = {}
        self.bare: dict[str, list[int]] = {}
        for ie in ies:
            self.full.setdefault(norm(ie.name), ie.type)
            self.bare.setdefault(norm(bare_name(ie.name)), []).append(ie.type)
        self.aliases = {norm(k): norm(v) for k, v in aliases.items()}

    def candidates(self, text: str) -> list[int]:
        key = self.aliases.get(norm(text), norm(text))
        if key in self.full:
            exact = self.full[key]
            # A bare name shared by several IEs ("Usage Report") names whichever the context picks.
            shared = self.bare.get(key, [])
            return shared if len(shared) > 1 else [exact]
        return self.bare.get(norm(bare_name(text)), [])

    def resolve(self, text: str, message: str | None, declared: set[int]) -> int | None:
        """The one IE `text` names in `message`, using the qualified names and any tables the row cites."""
        found = self.candidates(text)
        if len(found) <= 1:
            return found[0] if found else None
        typed = [t for t in found if t in declared]
        if len(typed) == 1:
            return typed[0]
        if message:
            here = norm(short_message(message))
            qualified = [t for t in found if (q := qualifier(self.ies[t].name)) and norm(short_message(q)) in here]
            if len(qualified) == 1:
                return qualified[0]
        plain = [t for t in found if qualifier(self.ies[t].name) is None]
        return plain[0] if len(plain) == 1 else None

    def names(self, value: int) -> set[str]:
        ie = self.ies.get(value)
        return {norm(ie.name), norm(bare_name(ie.name))} if ie else set()


def names_ie(table: IeTable, value: int, index: IeIndex) -> bool:
    """Whether a grouped table describes IE `value`: it states the value or is named like the IE."""
    return table.declared == value or norm(table.group_name or "") in index.names(value)


def definition_tables(data: PfcpTables, index: IeIndex) -> dict[int, IeTable]:
    """Each grouped IE's own table: the one Table 8.1.2-1 cites when it describes the IE, else one that does."""
    by_number = {t.number: t for t in data.tables if t.group_name is not None}
    out: dict[int, IeTable] = {}
    for ie in data.ies:
        numbers = re.findall(r"(\d+(?:\.\d+)+(?:-\d+)?)", ie.reference)
        if not numbers or not numbers[0].startswith("7."):
            continue
        cited = [by_number.get(n) or by_number.get(f"{n}-1") for n in numbers]
        chosen = next((t for t in cited if t and names_ie(t, ie.type, index)), None)
        if chosen is None:
            stated = [t for t in by_number.values() if t.declared == ie.type and norm(t.group_name or "") in index.names(ie.type)]
            stated = stated or [t for t in by_number.values() if norm(t.group_name or "") in index.names(ie.type)]
            chosen = stated[0] if stated else None
            data.log.append(f"TS 29.244 Table 8.1.2-1: IE {ie.type} {ie.name} cites {ie.reference}, which does not describe it; "
                            + (f"using Table {chosen.number}" if chosen else "no table describes it"))
        if chosen is not None:
            if chosen.declared != ie.type:
                data.log.append(f"TS 29.244 Table {chosen.number} states IE type {chosen.declared} for {chosen.group_name}; "
                                f"Table 8.1.2-1 gives {ie.type}")
            out[ie.type] = chosen
    return out


@dataclass
class Assembly:
    """Turns IE tables into JSON, resolving each row's IE and the grouped table it is detailed by."""

    data: PfcpTables
    index: IeIndex
    definitions: dict[int, IeTable]
    ref: object
    unresolved: dict[str, int] = field(default_factory=dict)
    unattached: set[str] = field(default_factory=set)
    # (IE id, carrying message id) and (IE id, parent IE id) pairs, collected as rows are written.
    carried: set[tuple[str, str]] = field(default_factory=set)
    parents: set[tuple[str, str]] = field(default_factory=set)
    applicable: dict[str, set[str]] = field(default_factory=dict)

    def group_for(self, row: IeRow, value: int, message: str | None) -> IeTable | None:
        grouped = [t for t in self.data.tables if t.group_name is not None]
        by_number = {t.number: t for t in grouped}
        cited = [by_number[n] for n in row.cited if n in by_number and names_ie(by_number[n], value, self.index)]
        if cited:
            return cited[0]
        local = [t for t in grouped if t.message == message and names_ie(t, value, self.index)]
        if len(local) == 1:
            return local[0]
        return self.definitions.get(value)

    def row_json(self, row: IeRow, message: str | None, carrier: str | None, parent: str | None, path: tuple[str, ...]) -> dict:
        grouped = {t.declared for t in self.data.tables if t.declared is not None and t.number in row.cited}
        value = self.index.resolve(row.type_text, message, grouped)
        target = pfcp_ie_id(value) if value is not None else None
        group = None
        if value is None:
            self.unresolved[row.type_text] = self.unresolved.get(row.type_text, 0) + 1
        else:
            if carrier:
                self.carried.add((target, carrier))
            if parent:
                self.parents.add((target, parent))
            self.applicable.setdefault(target, set()).update(row.applicability)
            if value in self.definitions or row.cited:
                table = self.group_for(row, value, message)
                if table is not None and table.number not in path:
                    group = self.table_json(table, message, carrier, target, path)
                elif value in self.definitions:
                    self.unattached.add(f"{row.name} ({value})")
        return {
            "ie": target, "name": row.name, "type": row.type_text, "presence": row.presence,
            "applicability": row.applicability, "group": group,
        }

    def table_json(self, table: IeTable, message: str | None, carrier: str | None, parent: str | None,
                   path: tuple[str, ...] = ()) -> dict:
        path = (*path, table.number)
        return {
            "title": table.title,
            "table": table.number,
            "spec": self.ref(DOC, table.clause),
            "rows": [self.row_json(r, message, carrier, parent, path) for r in table.rows],
        }


def assemble(data: PfcpTables, config: dict, ref, interfaces_out: dict[str, dict], protocols_out: dict[str, dict],
             log: list[str]) -> dict[str, list[dict]]:
    """PFCP message, IE, and cause entities, linked to the PFCP protocol entity and its reference points."""
    if PROTOCOL not in protocols_out:
        raise SystemExit(f"protocols.yaml has no {PROTOCOL}")
    index = IeIndex(data.ies, config.get("ieTypeAliases") or {})
    definitions = definition_tables(data, index)
    log += data.log
    assembly = Assembly(data, index, definitions, ref)

    iface_config = config.get("interfaces") or {}
    columns: dict[str, str] = iface_config.get("columns") or {c: c for c in COLUMNS}
    combined: dict[str, list[str]] = iface_config.get("combined") or {}

    def interface_ids(names: list[str] | set[str]) -> list[str]:
        out = [f"if/{columns[n]}" for n in COLUMNS if n in names]
        out += [f"if/{c}" for c, parts in combined.items() if any(p in names for p in parts)]
        for iid in out:
            if iid not in interfaces_out:
                raise SystemExit(f"pfcp.yaml: no interface entry {iid}")
        return sorted(out, key=lambda i: interfaces_out[i]["name"].lower())

    names = {m.name for m in data.messages}
    by_name = {m.name: m for m in data.messages}
    replies = {m.name: reply_name(m.name, names) for m in data.messages}
    reply_to: dict[str, list[str]] = {}
    for name, reply in replies.items():
        if reply:
            reply_to.setdefault(reply, []).append(name)

    mains: dict[str, list[IeTable]] = {}
    for table in data.tables:
        if table.group_name is None:
            mains.setdefault(table.message, []).append(table)

    messages_out: dict[str, dict] = {}
    for m in data.messages:
        mid = pfcp_msg_id(m.type)
        ifaces = interface_ids(m.applicability)
        messages_out[mid] = {
            "id": mid, "kind": "pfcpmsg", "protocol": PROTOCOL, "type": m.type, "name": m.name, "scope": m.scope,
            "reply": pfcp_msg_id(by_name[replies[m.name]].type) if replies[m.name] else None,
            "replyTo": [pfcp_msg_id(by_name[n].type) for n in reply_to.get(m.name, [])],
            "ieTables": [assembly.table_json(t, m.name, mid, None) for t in mains.get(m.name, [])],
            "description": None,
            "spec": [ref(DOC, data.message_clauses[m.name]), ref(DOC, data.type_table_clause)],
            "interfaces": ifaces,
        }
        for iid in ifaces:
            interfaces_out[iid]["pfcpMessages"].append(mid)
        protocols_out[PROTOCOL]["messages"].append(mid)

    ies_out: dict[str, dict] = {}
    for ie in data.ies:
        iid = pfcp_ie_id(ie.type)
        if iid in ies_out:
            raise SystemExit(f"TS 29.244 Table 8.1.2-1: IE type {ie.type} listed twice")
        table = definitions.get(ie.type)
        grouped = bool(re.match(r"\D*7\.", ie.reference))
        clause = table.clause if table else data.ie_clauses.get(ie.type) or data.ie_table_clause
        ies_out[iid] = {
            "id": iid, "kind": "pfcpie", "protocol": PROTOCOL, "type": ie.type, "name": ie.name, "grouped": grouped,
            "length": ie.length, "fixedOctets": ie.fixed_octets,
            "table": assembly.table_json(table, table.message, None, iid) if table else None,
            "carriedIn": [], "parents": [], "description": None, "spec": [ref(DOC, clause)], "interfaces": [],
        }
        if grouped and table is None:
            log.append(f"TS 29.244: grouped IE {ie.type} {ie.name} has no table")

    for target, carrier in assembly.carried:
        ies_out[target]["carriedIn"].append(carrier)
    for target, parent in assembly.parents:
        if parent != target:
            ies_out[target]["parents"].append(parent)
    for ie in ies_out.values():
        ie["carriedIn"].sort(key=lambda m: messages_out[m]["type"])
        ie["parents"].sort(key=lambda p: ies_out[p]["type"])
        ie["interfaces"] = interface_ids(assembly.applicable.get(ie["id"], set()))

    causes_out = [{
        "id": pfcp_cause_id(c.code), "kind": "pfcpcause", "protocol": PROTOCOL, "code": c.code, "name": c.name,
        "category": c.category, "description": None, "spec": [ref(DOC, data.cause_table_clause)], "interfaces": [],
    } for c in data.causes]

    if assembly.unresolved:
        raise SystemExit(f"TS 29.244: IE types no Table 8.1.2-1 row names (add them to pfcp.yaml ieTypeAliases): "
                         f"{sorted(assembly.unresolved.items())}")
    if assembly.unattached:
        log.append(f"TS 29.244: grouped IE rows no table details: {sorted(assembly.unattached)}")
    for iid in interfaces_out:
        interfaces_out[iid]["pfcpMessages"].sort(key=lambda m: messages_out[m]["type"])
    protocols_out[PROTOCOL]["messages"].sort(key=lambda m: messages_out[m]["type"])
    return {
        "pfcpMessages": sorted(messages_out.values(), key=lambda e: e["type"]),
        "pfcpIes": sorted(ies_out.values(), key=lambda e: e["type"]),
        "pfcpCauses": sorted(causes_out, key=lambda e: e["code"]),
    }
