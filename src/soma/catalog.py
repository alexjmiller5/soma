"""Catalog engine: typed properties, rules, derivations, provenance.

Pure over a sqlite3 connection. No CLI, no network. The CLI in __init__ calls
into this; nothing here knows about hubs or argv.
"""

import hashlib
import json
import math
import re
import socket
import sqlite3
import subprocess
from dataclasses import dataclass
from datetime import date, datetime
from pathlib import Path

CATALOG_TABLES = {
    "catalog_tables": [
        # the table's title in a UI; the id stays what SQL, grants and links use
        "label:text",
        "kind:text",
        "purpose:text",
        "id_semantics:text",
        "provenance:text",
        "owner:text",
        "consumers:text",
        "description:text",
        # the column whose value titles a row in a UI (pickers, search, links)
        "display:text",
        # deleted: hidden and closed to row writes, kept in full (`soma table restore`)
        "deprecated:integer",
        # a link table (kind link): JSON pair of its two `ref` end columns
        "ends:text",
        # a view whose rows share this table's ids: clients show its columns beside them
        "extends:text",
    ],
    "catalog_columns": [
        "tbl:text",
        "col:text",
        "label:text",
        "sort:integer",
        "type:text",
        "required:integer",
        "default_value:text",
        "options:text",
        "options_sql:text",
        "min_items:integer",
        "max_items:integer",
        "pattern:text",
        "ref_table:text",
        # the column of `ref_table` that mirrors this one (a reference pair)
        "inverse:text",
        # a multi_ref whose id order is data the owner set
        "ordered:integer",
        "derived_by:text",
        "derive_when:text",
        "inputs:text",
        "immutable:integer",
        "deprecated:integer",
        "description:text",
        "source:text",
        "source_ref:text",
    ],
    "catalog_rules": [
        "scope:text",
        "tbl:text",
        "col:text",
        "kind:text",
        "text:text",
        "sql:text",
        "cmd:text",
        "enforce:integer",
    ],
    "catalog_log": ["tbl:text", "row_id:text", "action:text", "payload:text"],
    # Every edit to every cataloged table, one row per changed cell, written in
    # the same transaction as the edit. Updates only: an insert is already
    # `created_at` plus the row, and a cell's first change records its original
    # value in `old`, so updates alone reconstruct the full timeline.
    "history": [
        "tbl:text",
        "row_id:text",
        "col:text",
        "old:text",
        "new:text",
        "origin:text",
    ],
    # ONE table for every value's origin: hub derivations (rel=derived_from,
    # id `<to_kind>:<to_ref>:<field>`) and observation edges a client writes
    # (a text, an email, a photo backing a value; id
    # `<from_kind>:<from_ref>:<to_ref>`). Engine-created so it exists from
    # birth, but cataloged and validated like a user table - it is last here
    # because cataloging it needs every other engine table to exist.
    "provenance": [
        "from_kind:select!(photo|imessage|email|manual)",
        "from_ref:text!",
        "to_kind:select!",
        "to_ref:text!",
        "rel:select!(evidence_of|mentions|imported_from|derived_from)",
        "field:text",
        "detail:json",
        "asserted_by:text!",
        "inputs_hash:text",
        "value_hash:text",
        "produced_at:text",
    ],
}
ENGINE_TABLES = set(CATALOG_TABLES) - {"provenance"}

# Indexes the engine's own query patterns need (provenance lookups by target
# row, by source observation; history by edited row). Ensured on every catalog
# op with CREATE INDEX IF NOT EXISTS and never logged to `_schema_log`: each
# replica and the hub own their indexes, exactly like the engine tables.
ENGINE_INDEXES = {
    "provenance": {
        "provenance_to": ("to_kind", "to_ref", "field"),
        "provenance_from": ("from_kind", "from_ref"),
    },
    "history": {"history_row": ("tbl", "row_id", "col")},
}


def ensure_indexes(conn: sqlite3.Connection) -> None:
    """Create every engine index whose table exists; idempotent, unlogged."""
    for tbl, indexes in ENGINE_INDEXES.items():
        if not _table_exists(conn, tbl):
            continue
        for name, cols in indexes.items():
            conn.execute(
                f"CREATE INDEX IF NOT EXISTS {qi(name)} ON {qi(tbl)} "
                f"({', '.join(qi(c) for c in cols)})"
            )


# Sync columns that move on every write and say nothing a reader wants to replay.
HISTORY_SKIP = {"updated_at", "hub_at"}

HISTORY_PROPERTIES = {
    "tbl": "The table the edited row lives in (follows the table through `soma table rename`).",
    "row_id": "The edited row's id.",
    "col": "The column that changed. `deleted_at` going from null to a stamp is the row's soft delete.",
    "old": "The cell's value before the edit, as SQLite rendered it (null for a cell that was empty).",
    "new": "The cell's value after the edit.",
    "origin": "Hostname of the machine that made the edit (a pulled row is never re-logged: the origin replica logged it).",
}
HISTORY_TABLE = {
    "purpose": "Every edit to every cataloged user table (never provenance or the catalog itself), one row per changed cell, written in the same transaction as the edit - the answer to 'when did this become X'. Engine-written; never edit by hand.",
    "id_semantics": "random; `created_at` IS the edit time (ISO-8601 UTC ms).",
    "owner": "the engine (`catalog.write`)",
}

# The parts of the provenance contract the `col:type` spec cannot say.
PROVENANCE_PROPERTIES = {
    "from_kind": {
        "options_sql": "SELECT DISTINCT derived_by FROM catalog_columns WHERE derived_by IS NOT NULL AND deleted_at IS NULL",
        "description": "What kind of thing this came from: an observation kind (photo, imessage, email, manual, or any option you add) or a hub derivation `http:<name>` - every derived_by in the catalog is allowed automatically.",
    },
    "from_ref": {
        "description": "The source's own stable id (message GUID, mail id, photo UUID, archive key). For a derivation: the endpoint's _source_ref, else the inputs hash. Never a URL - links are derived from kind + ref.",
    },
    "to_kind": {
        "options_sql": "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 1) != '_' AND name NOT LIKE 'catalog!_%' ESCAPE '!' AND name NOT LIKE 'sqlite%' AND name NOT IN ('provenance', 'history')",
        "description": "The table of the row this is about (any user table; add an option for a kind that lives outside soma).",
    },
    "to_ref": {"description": "The id of that row."},
    "rel": {
        "description": "How the source relates to the row: evidence_of (a direct observation backs it), mentions (came up; proves nothing alone), imported_from (the row was created from this source), derived_from (the hub computed the field from this derivation).",
    },
    "field": {
        "description": "The column this backs, when it backs one value rather than the row as a whole. Null for imported_from and whole-row evidence.",
    },
    "detail": {
        "description": "JSON, properties of the PAIR only: cue (the quoted fragment), confidence (high|medium|low), dist_m; no_data (true: a hub derivation's lookup completed without data for the field). Never attributes of the source - follow from_kind + from_ref for those.",
    },
    "asserted_by": {
        "description": "Who made the claim: hub (a derivation), a person's name, script:<name>, agent:<session id>.",
    },
    "inputs_hash": {
        "description": "Derivations only: hash of the inputs the hub derived from. Stale when it no longer matches the row."
    },
    "value_hash": {
        "description": "Derivations only: hash of the value the hub wrote; a hand edit no longer matches it."
    },
    "produced_at": {"description": "Derivations only: when the hub wrote the value."},
}

TYPES = {
    "text",
    "markdown",
    "number",
    "int",
    "bool",
    "date",
    "datetime",
    "date_or_datetime",
    "json",
    "select",
    "multi_select",
    "ref",
    "multi_ref",
    "url",
    "email",
    "phone",
}
STORAGE = {
    "text": "TEXT",
    "markdown": "TEXT",
    "number": "REAL",
    "int": "INTEGER",
    "bool": "INTEGER",
    "date": "TEXT",
    "datetime": "TEXT",
    "date_or_datetime": "TEXT",
    "json": "TEXT",
    "select": "TEXT",
    "multi_select": "TEXT",
    "ref": "TEXT",
    "multi_ref": "TEXT",
    "url": "TEXT",
    "email": "TEXT",
    "phone": "TEXT",
}
RULE_KINDS = {"invariant", "doctrine", "audit"}
ORIGIN = socket.gethostname()  # stamped on every history row this machine writes
ADDED_BY = ORIGIN.removesuffix(".local")  # and, as `added_by`, on every row it adds
JSON_COLS = {"options", "inputs", "consumers"}


def _pkg():
    # lazy: the package imports this module
    import soma

    return soma


def qi(name: str) -> str:
    """Quote an identifier for SQL interpolation (see soma.qi)."""
    return _pkg().qi(name)


# --- catalog tables ----------------------------------------------------------


def _table_exists(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)
    ).fetchone()
    return row is not None


def _is_view(conn: sqlite3.Connection, name: str) -> bool:
    row = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='view' AND name=?", (name,)
    ).fetchone()
    return row is not None


def has_catalog(conn: sqlite3.Connection) -> bool:
    return _table_exists(conn, "catalog_columns")


_ensuring = False


def ensure_catalog(path: Path) -> None:
    """Create the catalog tables through the logged-DDL path so they sync."""
    global _ensuring
    if _ensuring:
        return  # the outer call is mid-bootstrap; its set_* writes re-enter here
    _ensuring = True
    try:
        _ensure_catalog(path)
    finally:
        _ensuring = False


def _ensure_catalog(path: Path) -> None:
    pkg = _pkg()
    with pkg.connect(path) as conn:
        missing = [t for t in CATALOG_TABLES if not _table_exists(conn, t)]
    for t in missing:
        pkg.create_table(path, t, CATALOG_TABLES[t])
    # Columns added to an engine table after estates existed: logged DDL, so the
    # first replica to upgrade carries them to the hub and every other replica
    # (a second replica's duplicate ALTER is skipped on replay).
    for t, specs in CATALOG_TABLES.items():
        have = {r["name"] for r in pkg.execute_sql(path, f"PRAGMA table_info({qi(t)})")}
        for spec in specs:
            col, typ = spec.split(":", 1)
            if col not in have:
                storage = STORAGE.get(typ.rstrip("!").split("(", 1)[0], typ.upper())
                pkg.execute_sql(path, f"ALTER TABLE {qi(t)} ADD COLUMN {qi(col)} {storage}")
    if "provenance" in missing:
        for col, fields in PROVENANCE_PROPERTIES.items():
            set_property(path, "provenance", col, **fields)
        set_table(
            path,
            "provenance",
            purpose="Every value's origin, one table: hub derivations and the observations (a text, an email, a photo, an import) that back a row or one of its columns.",
            id_semantics="derivations: <to_kind>:<to_ref>:<field>; observation edges: <from_kind>:<from_ref>:<to_ref> - one edge per source/row pair, so re-running a pass is idempotent.",
            owner="the hub (derivations); scripts and agents (edges)",
        )
    # keyed on the description row, not on `missing`: an estate that predates
    # history gets the table lazily from the write path (see `write`) and its
    # documentation here, on the next catalog op.
    with pkg.connect(path) as conn:
        documented = conn.execute(
            "SELECT 1 FROM catalog_tables WHERE id = 'history' AND deleted_at IS NULL"
        ).fetchone()
    if not documented:
        for col, description in HISTORY_PROPERTIES.items():
            set_property(path, "history", col, description=description)
        set_table(path, "history", **HISTORY_TABLE)
    with pkg.connect(path) as conn:
        ensure_indexes(conn)


def _parse(row: dict) -> dict:
    out = dict(row)
    for c in JSON_COLS:
        if c in out and isinstance(out[c], str):
            out[c] = json.loads(out[c])
    return out


def properties(conn: sqlite3.Connection, tbl: str | None = None) -> list[dict]:
    if not has_catalog(conn):
        return []
    sql = "SELECT * FROM catalog_columns WHERE deleted_at IS NULL"
    args: tuple = ()
    if tbl:
        sql += " AND tbl = ?"
        args = (tbl,)
    sql += " ORDER BY sort, col"
    return [_parse(r) for r in conn.execute(sql, args).fetchall()]


def rules(conn: sqlite3.Connection, tbl: str | None = None, kind: str | None = None) -> list[dict]:
    if not has_catalog(conn):
        return []
    sql = "SELECT * FROM catalog_rules WHERE deleted_at IS NULL"
    args: list = []
    if tbl:
        sql += " AND (tbl = ? OR scope = 'estate')"
        args.append(tbl)
    if kind:
        sql += " AND kind = ?"
        args.append(kind)
    sql += " ORDER BY id"
    return [dict(r) for r in conn.execute(sql, args).fetchall()]


def cataloged_tables(conn: sqlite3.Connection) -> list[str]:
    if not has_catalog(conn):
        return []
    rows = conn.execute(
        "SELECT DISTINCT tbl FROM catalog_columns WHERE deleted_at IS NULL ORDER BY tbl"
    ).fetchall()
    return [r[0] for r in rows if r[0] not in ENGINE_TABLES]


def _upsert(path: Path, table: str, row_id: str, fields: dict) -> dict:
    """Upsert one catalog row and log it. JSON-encodes list/dict fields."""
    ensure_catalog(path)
    return write(path, lambda conn: _upsert_in(conn, table, row_id, fields), only={table})


def _upsert_in(conn, table: str, row_id: str, fields: dict) -> dict:
    """Catalog mutation inside its caller's checked transaction."""
    enc = {k: (json.dumps(v) if isinstance(v, (list, dict)) else v) for k, v in fields.items()}
    existing = conn.execute(f"SELECT 1 FROM {qi(table)} WHERE id = ?", (row_id,)).fetchone()
    if existing:
        sets = ", ".join([*(f"{qi(k)} = ?" for k in enc), "deleted_at = NULL"])
        conn.execute(
            f"UPDATE {qi(table)} SET {sets} WHERE id = ?",
            [*enc.values(), row_id],
        )
    else:
        if table == "catalog_columns":
            enc.setdefault("type", "text")  # a bare `--immutable 1` still yields a typed column
        cols = ["id", *enc]
        conn.execute(
            f"INSERT INTO {qi(table)} ({', '.join(qi(c) for c in cols)}) "
            f"VALUES ({', '.join('?' for _ in cols)})",
            [row_id, *enc.values()],
        )
    conn.execute(
        "INSERT INTO catalog_log (tbl, row_id, action, payload) VALUES (?, ?, 'set', ?)",
        (table, row_id, json.dumps(fields, sort_keys=True)),
    )
    row = conn.execute(f"SELECT * FROM {qi(table)} WHERE id = ?", (row_id,)).fetchone()
    return _parse(dict(row))


def _soft_delete(path: Path, table: str, row_id: str) -> None:
    def run(conn):
        conn.execute(f"UPDATE {qi(table)} SET deleted_at = updated_at WHERE id = ?", (row_id,))
        conn.execute(
            "INSERT INTO catalog_log (tbl, row_id, action, payload) VALUES (?, ?, 'rm', NULL)",
            (table, row_id),
        )

    write(path, run, only={table})


# Option chip colors: the Notion palette names, stored lowercase (core OPTION_COLORS).
OPTION_COLORS = (
    "default",
    "gray",
    "brown",
    "orange",
    "yellow",
    "green",
    "blue",
    "purple",
    "pink",
    "red",
)


def _option_colors(options: list) -> list:
    out = []
    for o in options:
        if isinstance(o, dict) and "color" in o:
            o = dict(o)
            color = o.pop("color")
            if color is not None:
                name = color.strip().lower() if isinstance(color, str) else color
                if name not in OPTION_COLORS:
                    raise ValueError(f"option color {color!r}; one of {', '.join(OPTION_COLORS)}")
                o["color"] = name
        out.append(o)
    return out


def set_property(path: Path, tbl: str, col: str, *, add: bool = False, **fields) -> dict:
    if isinstance(fields.get("options"), list):
        fields["options"] = _option_colors(fields["options"])
    if "type" in fields and fields["type"] not in TYPES:
        raise ValueError(f"unknown type {fields['type']!r}; one of {sorted(TYPES)}")
    if fields.get("derived_by") and not fields["derived_by"].startswith("http:"):
        raise ValueError("derived_by must start with 'http:' (derivations run on the hub)")
    if fields.get("required") and fields.get("derived_by"):
        raise ValueError(
            "a derived column cannot be required: it is filled by the hub after the row lands"
        )
    if fields.get("inverse"):
        with _pkg().connect(path) as conn:
            stored = next((p for p in properties(conn, tbl) if p["col"] == col), {})
        if fields.get("ref_table", stored.get("ref_table")) == tbl and fields["inverse"] == col:
            raise ValueError("a column cannot be its own inverse")
    if fields.get("ordered") or "type" in fields:
        with _pkg().connect(path) as conn:
            stored = next((p for p in properties(conn, tbl) if p["col"] == col), {})
        merged = {**stored, **fields}
        if merged.get("ordered") and merged.get("type") != "multi_ref":
            raise ValueError("ordered is a setting of a multi_ref column")
    if fields.get("ref_table"):
        with _pkg().connect(path) as conn:
            target = fields["ref_table"]
            if _is_view(conn, target) and "id" not in physical_columns(conn, target):
                raise ValueError(f"view {target} has no id column to reference")
    if "derive_when" in fields:
        gate = fields["derive_when"] or None
        fields["derive_when"] = gate
        if gate:
            with _pkg().connect(path) as conn:
                existing = {p["col"]: p for p in properties(conn, tbl)}
            derived_by = fields.get("derived_by", existing.get(col, {}).get("derived_by"))
            if not derived_by or existing.get(gate, {}).get("type") != "bool" or gate == col:
                raise ValueError(
                    "derive_when needs a derived column and a separate cataloged bool column"
                )
    ref = f"{tbl}.{col}"
    definition = {"tbl": tbl, "col": col, **fields}
    if not add:
        return _upsert(path, "catalog_columns", ref, definition)
    if not fields.get("type") or not fields.get("description", "").strip():
        raise ValueError("soma column add requires --type and a nonblank --description")
    ddl = f"ALTER TABLE {qi(tbl)} ADD COLUMN {qi(col)} {STORAGE[fields['type']]}"
    ensure_catalog(path)

    def run(conn):
        if not _table_exists(conn, tbl):
            raise ValueError(f"unknown table: {tbl}")
        if (
            col.lower() in {name.lower() for name in physical_columns(conn, tbl)}
            or conn.execute("SELECT 1 FROM catalog_columns WHERE id=?", (ref,)).fetchone()
        ):
            raise ValueError(f"{ref} already exists")
        conn.execute(ddl)
        conn.execute("INSERT INTO _schema_log (ddl) VALUES (?)", (ddl,))
        return _upsert_in(conn, "catalog_columns", ref, definition)

    return write(path, run, ddl=True, only={"catalog_columns"})


def rm_property(path: Path, tbl: str, col: str) -> None:
    _soft_delete(path, "catalog_columns", f"{tbl}.{col}")


def delete_property(path: Path, tbl: str, col: str, deleted: bool = True) -> dict:
    """Delete or restore a column: the stored `deprecated` flag closes it to
    writes and keeps its values."""
    with _pkg().connect(path) as conn:
        if col not in physical_columns(conn, tbl):
            raise ValueError(f"{tbl} has no column {col!r}")
    return set_property(path, tbl, col, deprecated=int(deleted))


def set_rule(path: Path, rule_id: str, **fields) -> dict:
    if "kind" in fields and fields["kind"] not in RULE_KINDS:
        raise ValueError(f"unknown kind {fields['kind']!r}; one of {sorted(RULE_KINDS)}")
    if fields.get("kind") == "invariant" and not fields.get("sql"):
        raise ValueError("an invariant needs sql: the SELECT whose rows are the violations")
    if fields.get("enforce") and fields.get("tbl"):
        with _pkg().connect(path) as conn:
            if _table_exists(conn, fields["tbl"]) and not _has_sync_cols(conn, fields["tbl"]):
                raise ValueError(
                    f"{fields['tbl']} cannot be enforced: it lacks the sync columns "
                    "(id, updated_at) that soma table create injects"
                )
    if fields.get("scope") == "estate" and fields.get("enforce"):
        raise ValueError(
            "an estate-scoped rule cannot be enforced: only soma check runs it. "
            "Write a per-table rule to enforce on the write path."
        )
    if fields.get("sql"):
        check_rule_sql(fields["sql"])
        with _pkg().connect(path) as conn:
            compile_sql(conn, fields["sql"], fields.get("tbl"))
    return _upsert(path, "catalog_rules", rule_id, fields)


def rm_rule(path: Path, rule_id: str) -> None:
    _soft_delete(path, "catalog_rules", rule_id)


def protect_reference(path: Path, tbl: str, col: str, on: bool = True) -> dict | None:
    """The delete switch of a reference column: while on, a target row cannot
    be trashed while a live `tbl` row links to it through `col`."""
    # shortcut: an enforced rule on the target table, which reads `tbl`, so a
    # narrow tables:write token on the target gets 403; make it a validator
    # check when a protected target needs a narrow writer.
    rule_id = f"keep-{tbl}-{col}"
    if not on:
        rm_rule(path, rule_id)
        return None
    with _pkg().connect(path) as conn:
        prop = next((p for p in properties(conn, tbl) if p["col"] == col), None)
        view = prop and prop.get("ref_table") and _is_view(conn, prop["ref_table"])
    if not prop or prop.get("type") not in ("ref", "multi_ref") or not prop.get("ref_table"):
        raise ValueError(f"{tbl}.{col} is not a reference column with a ref_table")
    if view:
        raise ValueError(f"{prop['ref_table']} is a view: its rows cannot be trashed")
    holds = (
        f"r.{qi(col)} = c.id"
        if prop["type"] == "ref"
        else f"EXISTS (SELECT 1 FROM json_each(coalesce(r.{qi(col)}, '[]')) j WHERE j.value = c.id)"
    )
    return set_rule(
        path,
        rule_id,
        scope="table",
        tbl=prop["ref_table"],
        kind="invariant",
        enforce=1,
        text=f"Cannot trash this row while a live {tbl} row links to it through {col}.",
        sql="SELECT c.id FROM changed c WHERE c.deleted_at IS NOT NULL AND EXISTS "
        f"(SELECT 1 FROM {qi(tbl)} r WHERE r.deleted_at IS NULL AND {holds})",
    )


def link_table(path: Path, table: str, a: str = "", b: str = "", on: bool = True) -> dict:
    """Mark `table` a link table: a relation carrying its own data between the rows its
    two `ref` ends point at, one live row per pair (an enforced rule, so every
    validator holds it)."""
    rule_id = f"link-{table}"
    if not on:
        rm_rule(path, rule_id)
        return set_table(path, table, kind="table", ends=None)
    if not a or not b or a == b:
        raise ValueError("a link table needs two different end columns")
    with _pkg().connect(path) as conn:
        props = {p["col"]: p for p in properties(conn, table)}
        for col in (a, b):
            p = props.get(col)
            if not p or p.get("type") != "ref" or not p.get("ref_table"):
                raise ValueError(f"{table}.{col} is not a single ref column with a ref_table")
        dupes = conn.execute(
            f"SELECT group_concat(id, ', ') AS ids FROM (SELECT id, {qi(a)} AS a, {qi(b)} AS b "
            f"FROM {qi(table)} WHERE deleted_at IS NULL AND {qi(a)} IS NOT NULL AND {qi(b)} IS NOT NULL "
            "ORDER BY id) GROUP BY a, b HAVING count(*) > 1"
        ).fetchall()
    if dupes:
        raise ValueError(
            "rows link the same pair; delete the extras first: "
            + "; ".join(r["ids"] for r in dupes)
        )
    set_rule(
        path,
        rule_id,
        scope="table",
        tbl=table,
        kind="invariant",
        enforce=1,
        text=f"A live {table} row already links this {a} and {b}.",
        sql="SELECT c.id FROM changed c WHERE c.deleted_at IS NULL AND EXISTS "
        f"(SELECT 1 FROM {qi(table)} r WHERE r.deleted_at IS NULL AND r.id <> c.id "
        f"AND r.{qi(a)} = c.{qi(a)} AND r.{qi(b)} = c.{qi(b)})",
    )
    return set_table(path, table, kind="link", ends=json.dumps([a, b]))


def extend_table(path: Path, view: str, table: str = "", on: bool = True) -> dict:
    """Mark `view` as extending `table`: one view row per table row, joined by `id`, so
    clients show the view's cataloged columns beside the table's own."""
    if not on:
        return set_table(path, view, extends=None)
    with _pkg().connect(path) as conn:
        if not _is_view(conn, view):
            raise ValueError(f"{view} is not a view")
        if not _table_exists(conn, table):
            raise ValueError(f"no table {table!r}")
        if "id" not in {r["name"] for r in conn.execute(f"PRAGMA table_info({qi(view)})")}:
            raise ValueError(f"{view} has no id column to join {table} rows by")
    return set_table(path, view, extends=table)


def set_table(path: Path, table_id: str, **fields) -> dict:
    if fields.get("display"):
        with _pkg().connect(path) as conn:
            cols = {r["name"] for r in conn.execute(f"PRAGMA table_info({qi(table_id)})")}
        if fields["display"] not in cols:
            raise ValueError(f"{table_id} has no column {fields['display']!r} to title its rows")
    return _upsert(path, "catalog_tables", table_id, fields)


def delete_table(path: Path, table: str, deleted: bool = True) -> dict:
    """Delete or restore a table: `catalog_tables.deprecated` closes it to row
    writes and keeps its rows, schema and sync."""
    with _pkg().connect(path) as conn:
        if not _table_exists(conn, table):
            raise ValueError(f"no table {table!r}")
        entry = conn.execute("SELECT kind FROM catalog_tables WHERE id = ?", (table,)).fetchone()
    if deleted and (
        table in CATALOG_TABLES
        or table.startswith(("_", "sqlite_", "catalog_"))
        or (entry and entry["kind"] == "system")
    ):
        raise ValueError(f"{table} is a system table and cannot be deleted")
    return set_table(path, table, deprecated=int(deleted))


def table_deleted_at(conn: sqlite3.Connection, table: str) -> str | None:
    """When the table was deleted ("" if unstamped), or None while it is live."""
    if not _table_exists(conn, "catalog_tables"):
        return None
    row = conn.execute(
        "SELECT * FROM catalog_tables WHERE id = ? AND deleted_at IS NULL", (table,)
    ).fetchone()
    # a replica not yet upgraded has no column
    return (dict(row).get("updated_at") or "") if row and dict(row).get("deprecated") else None


def table_deleted(conn: sqlite3.Connection, table: str) -> bool:
    return table_deleted_at(conn, table) is not None


def _table_deleted_message(table: str) -> str:
    return f"{table} is deleted. Run `soma table restore {table}` before writing its rows."


# --- row validation (pure) ---------------------------------------------------


@dataclass
class Violation:
    tbl: str
    row_id: str | None
    col: str | None
    rule: str
    message: str

    def as_dict(self) -> dict:
        return {
            "tbl": self.tbl,
            "row_id": self.row_id,
            "col": self.col,
            "rule": self.rule,
            "message": self.message,
        }


class ValidationError(Exception):
    def __init__(self, violations: list[Violation]):
        self.violations = violations
        super().__init__("\n".join(f"{v.tbl}[{v.row_id}].{v.col}: {v.message}" for v in violations))


DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
DATETIME_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
LOCAL_TIME_RE = re.compile(r"\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d")
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
PHONE_RE = re.compile(r"^\+?[0-9 ()\-.]{5,}$")


def valid_local_time(v) -> bool:
    """A floating local time, YYYY-MM-DDTHH:MM: that wall-clock time wherever
    the reader is. No seconds, no zone; the date must exist."""
    if not (isinstance(v, str) and LOCAL_TIME_RE.fullmatch(v)):
        return False
    try:
        date.fromisoformat(v[:10])
    except ValueError:
        return False
    return True


def _empty(v) -> bool:
    return v is None or v == "" or (isinstance(v, list) and len(v) == 0)


def _as_list(v):
    if isinstance(v, str):
        try:
            v = json.loads(v)
        except ValueError:
            return None
    return v if isinstance(v, list) else None


def _text(v) -> str | None:
    return None if v is None else str(int(v) if isinstance(v, bool) else v)


def _same(a, b) -> bool:
    la, lb = _as_list(a), _as_list(b)
    if la is not None and lb is not None:
        return la == lb
    return a == b


def _allowed(prop: dict, extra_options) -> list[str]:
    vals = [o["v"] for o in (prop.get("options") or [])]
    if prop.get("options_sql") and extra_options:
        vals += [x for x in extra_options(prop) if x not in vals]
    return vals


def validate_row(
    props, before, after, *, in_derive=(), ref_ok=None, extra_options=None, touched=None
):
    """Spec order: deprecated, derived, immutable, required, type, options,
    cardinality, pattern, ref. First failure per column wins.

    `touched` (a set, or None for "every column") names the columns a partial
    write actually carries; `after` is then the MERGED row. Whole-row rules
    (required) still see every column, but the per-value checks only judge what
    the writer wrote - a stored value is not this write's claim."""
    tbl = props[0]["tbl"] if props else after.get("_tbl", "")
    rid = after.get("id")
    out: list[Violation] = []

    def fail(col, rule, message):
        out.append(Violation(tbl, rid, col, rule, message))

    for p in props:
        col = p["col"]
        v = after.get(col)
        was = before.get(col) if before else None
        changed = (not _empty(v)) if before is None else (not _same(v, was))
        label = p.get("label") or col

        if touched is not None and col not in touched:
            if p.get("required") and not p.get("deprecated") and _empty(v):
                fail(col, "required", f"{label} is required.")
            continue
        # Preserve retired values, including when a client tries to clear them.
        if p.get("deprecated"):
            # an insert inherits the column's default; that is not a write to it
            fresh_default = before is None and p.get("default_value") == _text(v)
            if changed and not fresh_default:
                fail(
                    col,
                    "deprecated",
                    f"{col} is deleted. Run `soma column restore {tbl}.{col}` before writing it.",
                )
            continue
        if p.get("derived_by") and changed and col not in in_derive:
            fail(
                col, "derived", f"{col} is derived by {p['derived_by']} on the hub. Never write it."
            )
            continue
        if p.get("immutable") and before is not None and changed:
            fail(col, "immutable", f"{col} is set once and never changed.")
            continue
        if p.get("required") and _empty(v):
            fail(col, "required", f"{label} is required.")
            continue
        if _empty(v):
            continue

        t = p.get("type", "text")
        if t in ("number", "int"):
            # match JS `Number(v)`: booleans and `1_000` are not numbers there
            if isinstance(v, bool) or (isinstance(v, str) and "_" in v):
                fail(col, "type", f"{label} must be a number.")
                continue
            try:
                n = float(v)
            except (TypeError, ValueError):
                fail(col, "type", f"{label} must be a number.")
                continue
            if not math.isfinite(n):
                fail(col, "type", f"{label} must be a finite number.")
                continue
            if t == "int" and n != int(n):
                fail(col, "type", f"{label} must be an integer.")
                continue
        elif t == "bool" and v not in (0, 1, True, False):
            fail(col, "type", f"{label} must be 0 or 1.")
            continue
        elif t == "date" and not (isinstance(v, str) and DATE_RE.match(v)):
            fail(col, "type", f"{label} must be YYYY-MM-DD.")
            continue
        elif t == "datetime" and not (isinstance(v, str) and DATETIME_RE.match(v)):
            fail(col, "type", f"{label} must be ISO-8601 UTC with milliseconds.")
            continue
        elif t == "date_or_datetime" and not (
            isinstance(v, str) and (DATE_RE.match(v) or DATETIME_RE.match(v) or valid_local_time(v))
        ):
            fail(
                col,
                "type",
                f"{label} must be YYYY-MM-DD, a YYYY-MM-DDTHH:MM local time"
                " or ISO-8601 UTC with milliseconds.",
            )
            continue
        elif t == "json":
            try:
                json.loads(v) if isinstance(v, str) else json.dumps(v)
            except (TypeError, ValueError):
                fail(col, "type", f"{label} must be JSON.")
                continue
        elif t == "url" and not (isinstance(v, str) and v.startswith(("http://", "https://"))):
            fail(col, "type", f"{label} must be an http(s) URL.")
            continue
        elif t == "email" and not (isinstance(v, str) and EMAIL_RE.match(v)):
            fail(col, "type", f"{label} must be an email address.")
            continue
        elif t == "phone" and not (isinstance(v, str) and PHONE_RE.match(v)):
            fail(col, "type", f"{label} must be a phone number.")
            continue
        elif t == "select":
            allowed = _allowed(p, extra_options)
            if allowed and v not in allowed:
                fail(
                    col,
                    "options",
                    f"{v!s} is not an option for {col}. Allowed: {', '.join(allowed)}",
                )
                continue
        elif t in ("multi_select", "multi_ref"):
            items = _as_list(v)
            if items is None:
                fail(col, "type", f"{label} must be a JSON array.")
                continue
            if t == "multi_select":
                allowed = _allowed(p, extra_options)
                bad = [x for x in items if allowed and x not in allowed]
                if bad:
                    fail(
                        col,
                        "options",
                        f"Not options for {col}: {', '.join(map(str, bad))}. Allowed: {', '.join(allowed)}",
                    )
                    continue
            # A relation names each target once.
            if t == "multi_ref" and len({json.dumps(x) for x in items}) != len(items):
                fail(col, "duplicate", f"{label} lists the same row twice.")
                continue
            if p.get("min_items") and len(items) < p["min_items"]:
                fail(col, "min_items", f"{label} needs at least {p['min_items']}.")
                continue
            if p.get("max_items") and len(items) > p["max_items"]:
                fail(col, "max_items", f"{label} allows at most {p['max_items']}.")
                continue

        if p.get("pattern") and isinstance(v, str) and not re.fullmatch(p["pattern"], v):
            fail(col, "pattern", f"{label} is not in the expected form.")
            continue

        if t == "ref" and ref_ok and p.get("ref_table") and not ref_ok(p["ref_table"], v):
            fail(col, "ref", f"No {p['ref_table']} row with id {v}.")
            continue
        if t == "multi_ref" and ref_ok and p.get("ref_table"):
            missing = [x for x in _as_list(v) if not ref_ok(p["ref_table"], x)]
            if missing:
                fail(col, "ref", f"No {p['ref_table']} row: {', '.join(map(str, missing))}")
                continue
    return out


# --- write path --------------------------------------------------------------


def _ref_ok(conn):
    """Is `rid` a live row of the target: a table, or a view with an `id` column?"""
    live: dict = {}

    def ok(ref_table, rid):
        if ref_table not in live:
            cols = physical_columns(conn, ref_table)
            # A target without deleted_at (a view may be one) has no trashed rows.
            live[ref_table] = "id" in cols and (
                "deleted_at IS NULL" if "deleted_at" in cols else "1"
            )
        if not live[ref_table]:
            return False
        return (
            conn.execute(
                f"SELECT 1 FROM {qi(ref_table)} WHERE id = ? AND {live[ref_table]}", (rid,)
            ).fetchone()
            is not None
        )

    return ok


def _extra_options(conn):
    def extra(prop):
        return [r[0] for r in conn.execute(prop["options_sql"]).fetchall()]

    return extra


def apply_defaults(
    conn: sqlite3.Connection, tbl: str, row: dict, *, now: datetime | None = None
) -> dict:
    from datetime import UTC, timedelta
    from zoneinfo import ZoneInfo

    out = dict(row)
    props = {p["col"]: p for p in properties(conn, tbl)}
    for p in props.values():
        d = p.get("default_value")
        if d is None or p["col"] in out:
            continue
        if d.startswith("sql:"):
            out[p["col"]] = conn.execute(f"SELECT ({d[4:]})").fetchone()[0]
        else:
            out[p["col"]] = d
    if _table_exists(conn, "catalog_date_defaults"):
        moment = now or datetime.now(UTC)
        for rule in conn.execute(
            "SELECT * FROM main.catalog_date_defaults WHERE tbl=? AND deleted_at IS NULL", (tbl,)
        ):
            col = rule["col"]
            prop = props.get(col)
            if (
                col in out
                or not prop
                or prop.get("deprecated")
                or prop.get("derived_by")
                or prop["type"] not in ("date", "date_or_datetime")
            ):
                continue
            start = rule["day_start_minutes"]
            if not isinstance(start, int) or not 0 <= start < 1440:
                raise ValueError("Invalid logical day boundary")
            tags = out.get(rule["exclude_col"])
            if isinstance(tags, str):
                tags = json.loads(tags)
            if set(tags or []) & set(json.loads(rule["exclude_values"] or "[]")):
                continue
            local = moment.astimezone(ZoneInfo(rule["time_zone"]))
            out[col] = (
                local.date() - timedelta(days=int(local.hour * 60 + local.minute < start))
            ).isoformat()
    return out


def _has_sync_cols(conn: sqlite3.Connection, tbl: str) -> bool:
    """The write path finds changed rows by `id` and `updated_at`; a table
    without them (raw `CREATE TABLE`) cannot be checked per row."""
    cols = {r[1] for r in conn.execute(f"PRAGMA main.table_info({qi(tbl)})").fetchall()}
    return {"id", "updated_at"} <= cols


def _validated_tables(conn: sqlite3.Connection) -> list[str]:
    """Tables the write path checks: those with catalog properties, plus any
    table an ENFORCED invariant names (a rule on a raw `soma sql` table still
    runs) - but only when that table can actually be checked, so a check-only
    rule on a legacy table never breaks every write in the database."""
    named = set(cataloged_tables(conn))
    if _table_exists(conn, "catalog_rules"):
        named |= {
            r["tbl"]
            for r in rules(conn, kind="invariant")
            if r.get("tbl")
            and r.get("enforce")
            and _table_exists(conn, r["tbl"])
            and _has_sync_cols(conn, r["tbl"])
        }
    if _table_exists(conn, "catalog_tables"):
        # a deleted table refuses row writes even with no property left to check
        named |= {
            r["id"]
            for r in conn.execute("SELECT * FROM catalog_tables WHERE deleted_at IS NULL")
            if dict(r).get("deprecated")
            and _table_exists(conn, r["id"])
            and _has_sync_cols(conn, r["id"])
        }
    # Table and column definitions are editable, so explicit table invariants
    # must cover their changes too. Other engine-managed rows stay excluded.
    return sorted(named - (ENGINE_TABLES - {"catalog_tables", "catalog_columns"}))


def _statement_write_tables(conn: sqlite3.Connection, statement: str) -> set[str] | None:
    """Compile known DML without running it; include SQLite's trigger/FK writes."""
    if _first(statement) not in {"INSERT", "UPDATE", "DELETE", "REPLACE", "WITH"}:
        return None
    targets: set[str] = set()

    def observe(action, table, column, database, trigger):
        if (
            action in {sqlite3.SQLITE_INSERT, sqlite3.SQLITE_UPDATE, sqlite3.SQLITE_DELETE}
            and database == "main"
        ):
            targets.add(table)
        return sqlite3.SQLITE_OK

    conn.set_authorizer(observe)
    try:
        conn.execute("EXPLAIN " + statement).fetchall()
        return targets
    except sqlite3.Error:
        return None
    finally:
        conn.set_authorizer(None)


def altered_table(conn: sqlite3.Connection, statement: str) -> str | None:
    """Let SQLite resolve the ALTER target, including quoting and schema aliases."""
    target = None

    def observe(action, schema, table, database, trigger):
        nonlocal target
        if action == sqlite3.SQLITE_ALTER_TABLE and schema == "main":
            target = table
        return sqlite3.SQLITE_OK

    conn.set_authorizer(observe)
    try:
        conn.execute("EXPLAIN " + statement).fetchall()
    finally:
        conn.set_authorizer(None)
    return target


def physical_columns(conn: sqlite3.Connection, table: str) -> set[str]:
    return {
        r["name"] for r in conn.execute("SELECT name FROM pragma_table_xinfo(?, 'main')", (table,))
    }


def _capture(conn: sqlite3.Connection, t: str) -> set[str]:
    """Start an empty `_before_<t>` that triggers fill with the stored image of
    each row this transaction updates, deletes or replaces, and `_new_<t>` with
    the rowids it inserts. Returns the trigger names."""
    before, new = qi(f"_before_{t}"), qi(f"_new_{t}")
    conn.execute(
        f"CREATE TEMP TABLE temp.{before} AS SELECT rowid AS _rowid, * FROM {qi(t)} WHERE 0"
    )
    conn.execute(f"CREATE UNIQUE INDEX temp.{qi(f'_before_{t}_rowid')} ON {before} (_rowid)")
    conn.execute(f"CREATE INDEX temp.{qi(f'_before_{t}_id')} ON {before} (id)")
    conn.execute(f"CREATE TEMP TABLE temp.{new} (_rowid INTEGER PRIMARY KEY)")
    cols = [r[1] for r in conn.execute(f"PRAGMA main.table_info({qi(t)})").fetchall()]
    old = ", ".join(["OLD.rowid", *(f"OLD.{qi(c)}" for c in cols)])

    # The first image wins, and a row this transaction inserted has none. The
    # conditions say so themselves: inside a trigger the calling statement's
    # conflict policy (an upsert, OR REPLACE) overrides OR IGNORE.
    # A row is known by its id as well as its rowid: an UPDATE can move either.
    # Indexed probes per row, so a bulk statement stays linear.
    def unseen(row: str) -> str:
        return (
            f"NOT EXISTS (SELECT 1 FROM {before} WHERE _rowid = {row}.rowid) "
            f"AND NOT EXISTS (SELECT 1 FROM {before} WHERE id = {row}.id) "
            f"AND NOT EXISTS (SELECT 1 FROM {new} WHERE _rowid = {row}.rowid)"
        )

    kept = f"INSERT INTO {before} SELECT {old} WHERE {unseen('OLD')}"
    # REPLACE removes the stored row of the incoming id without firing a
    # delete trigger, on INSERT and on an UPDATE that changes the id.
    replaced = (
        f"INSERT INTO {before} SELECT rowid, * FROM main.{qi(t)} AS stored "
        f"WHERE id = NEW.id AND {unseen('stored')}"
    )
    bodies = {
        "update": ("BEFORE UPDATE", kept),
        "rename": ("BEFORE UPDATE", f"{replaced} AND NEW.id IS NOT OLD.id"),
        "delete": ("BEFORE DELETE", kept),
        "replace": ("BEFORE INSERT", replaced),
        "insert": (
            "AFTER INSERT",
            (
                f"INSERT INTO {new} SELECT NEW.rowid "
                f"WHERE NOT EXISTS (SELECT 1 FROM {new} WHERE _rowid = NEW.rowid)"
            ),
        ),
    }
    for name, (event, body) in bodies.items():
        conn.execute(
            f"CREATE TEMP TRIGGER {qi(f'_capture_{t}_{name}')} {event} ON main.{qi(t)} "
            f"BEGIN {body}; END"
        )
    return {f"_capture_{t}_{name}" for name in bodies}


def _captured(conn: sqlite3.Connection, t: str) -> bool:
    return _table_exists_temp(conn, f"_new_{t}")


def keeps_added_by(conn: sqlite3.Connection, t: str) -> bool:
    """Whether the engine owns this table's `added_by`: a cataloged column of
    that name is the user's own."""
    return (
        t not in CATALOG_TABLES
        and "added_by" in physical_columns(conn, t)
        and not any(p["col"] == "added_by" for p in properties(conn, t))
    )


def may_add_added_by(conn: sqlite3.Connection, t: str) -> bool:
    """A synced user table without the column, whose exact DDL no client checks."""
    engine = t in CATALOG_TABLES or t.startswith("catalog_") or t == _pkg().PURGES
    cols = physical_columns(conn, t)
    return (
        not engine
        and t not in _pkg().EXACT_TABLES
        and {"id", "updated_at", "hub_at"} <= cols
        and "added_by" not in cols
    )


def _stamp_added_by(conn: sqlite3.Connection, marks: dict[str, int]) -> None:
    """Name this machine on each row the transaction added without a name. A
    REPLACE of a stored row is an edit, so it keeps what that row had."""
    for t, max_rowid in marks.items():
        if not keeps_added_by(conn, t):
            continue
        before = f"temp.{qi(f'_before_{t}')}"
        new = (
            f"rowid IN (SELECT _rowid FROM temp.{qi(f'_new_{t}')})"
            if _captured(conn, t)
            else f"rowid > {max_rowid}"
        )
        ids = [
            (r["id"],)
            for r in conn.execute(f"SELECT id FROM {qi(t)} WHERE {new} AND added_by IS NULL")
        ]
        # Two steps, so updated_at ends where the insert put it: its trigger only
        # fires on an UPDATE that leaves it unchanged.
        conn.executemany(
            f"UPDATE {qi(t)} SET updated_at = updated_at || '+', added_by = CASE WHEN EXISTS "
            f"(SELECT 1 FROM {before} b WHERE b.id = {qi(t)}.id) THEN "
            f"(SELECT b.added_by FROM {before} b WHERE b.id = {qi(t)}.id) ELSE ? END WHERE id = ?",
            [(ADDED_BY, *i) for i in ids],
        )
        conn.executemany(
            f"UPDATE {qi(t)} SET updated_at = substr(updated_at, 1, length(updated_at) - 1) "
            "WHERE id = ?",
            ids,
        )


def write(path: Path, fn, *, ddl: bool = False, statement: str | None = None, only=None):
    """Run fn(conn) in one transaction; validate every changed row in every
    cataloged table; ROLLBACK and raise ValidationError on any violation.
    `only` names the tables fn writes, so the rest of the estate is not
    snapshotted while the write lock is held."""
    pkg = _pkg()
    conn = pkg.connect(path, manual_tx=True)
    try:
        conn.execute("BEGIN IMMEDIATE")
        tables = [t for t in _validated_tables(conn) if _table_exists(conn, t)]
        if tables and not ddl and not _table_exists(conn, "history"):
            # an estate cataloged before history existed: create it here, as
            # logged DDL, so the first edit after an upgrade is not lost. Not
            # on the DDL path, where fn may be ensure_catalog creating it.
            for stmt in pkg.table_ddl("history", CATALOG_TABLES["history"]):
                conn.execute(stmt)
                conn.execute("INSERT INTO _schema_log (ddl) VALUES (?)", (stmt,))
        t0 = conn.execute(f"SELECT {pkg.NOW}").fetchone()[0]
        pkg.changes.track(conn)
        if only is not None:
            tables = [t for t in tables if t in only]
        targets = None
        if statement is not None and not ddl:
            targets = _statement_write_tables(conn, statement)
            if targets is not None:
                tables = [t for t in tables if t in targets]
        marks = {}
        # A write whose tables are declared keeps images of the rows it touches;
        # DDL and undeclared callbacks copy each table, which also covers a
        # shape the triggers could not follow.
        touched_only = not ddl and (targets is not None or only is not None)
        capturing: set[str] = set()
        for t in tables:
            if touched_only:
                capturing |= _capture(conn, t)
            else:
                conn.execute(
                    f"CREATE TEMP TABLE temp.{qi(f'_before_{t}')} AS "
                    f"SELECT rowid AS _rowid, * FROM {qi(t)}"
                )
            marks[t] = conn.execute(f"SELECT coalesce(max(rowid), 0) FROM {qi(t)}").fetchone()[0]

        # An explicit SET col=col is still a claim, even without a value diff.
        written: dict[str, set[str]] = {}

        def guard(action, table, column, database, trigger):
            if action not in {sqlite3.SQLITE_INSERT, sqlite3.SQLITE_UPDATE, sqlite3.SQLITE_DELETE}:
                return sqlite3.SQLITE_OK
            if database == "temp" and action == sqlite3.SQLITE_INSERT and trigger in capturing:
                return sqlite3.SQLITE_OK  # the capture triggers' own bookkeeping
            if database != "main" or table not in targets:
                return sqlite3.SQLITE_DENY
            if action == sqlite3.SQLITE_UPDATE and not trigger:
                written.setdefault(table, set()).add(column)
            return sqlite3.SQLITE_OK

        try:
            if targets is not None:
                conn.set_authorizer(guard)
            try:
                result = fn(conn)
            finally:
                if targets is not None:
                    conn.set_authorizer(None)
            if not ddl:
                _stamp_added_by(conn, marks)
            mirrored = _mirror(conn, marks)
            violations, changes = _validate_changed(conn, marks, t0, written)
            violations = mirrored + violations
            if ddl:
                for rid in compile_all(conn):
                    violations.append(
                        Violation(
                            "catalog",
                            rid,
                            None,
                            "compile",
                            f"{rid} no longer compiles after this DDL.",
                        )
                    )
        except Exception:
            conn.execute("ROLLBACK")
            raise
        if violations:
            conn.execute("ROLLBACK")
            raise ValidationError(violations)
        if changes and _table_exists(conn, "history"):
            conn.executemany(
                "INSERT INTO history (tbl, row_id, col, old, new, origin) VALUES (?, ?, ?, ?, ?, ?)",
                [(*c, ORIGIN) for c in changes],
            )
        conn.execute("COMMIT")
        return result
    finally:
        conn.close()


def _validate_changed(conn, marks, t0, written) -> tuple[list[Violation], list[tuple]]:
    """Validate every changed row; also return the cell diffs of UPDATEd rows
    as (tbl, row_id, col, old, new) - the history the write leaves behind."""
    out: list[Violation] = []
    changes: list[tuple] = []
    for t, max_rowid in marks.items():
        if not _table_exists(conn, t):
            continue  # fn dropped it
        # Changed rows come from the snapshot diff, never a clock comparison:
        # `updated_at >= t0` both over-reports (a legacy row written in the
        # same millisecond, or a pulled row dated ahead, is not this write's
        # business) and under-reports (an UPDATE inside that same millisecond
        # leaves updated_at untouched).
        # Only the columns both shapes have: after a DROP/RENAME COLUMN a row
        # whose sole difference is that column has not changed.
        before_t = f"temp.{qi(f'_before_{t}')}"
        snap = [
            r[1] for r in conn.execute(f"PRAGMA temp.table_info({qi(f'_before_{t}')})").fetchall()
        ]
        live = {r[1] for r in conn.execute(f"PRAGMA table_info({qi(t)})").fetchall()}
        shared_names = [c for c in snap[1:] if c in live]
        shared = [qi(c) for c in shared_names]
        # With captured images only touched rows can differ; a full copy
        # compares the whole table.
        touched = (
            f" WHERE rowid IN (SELECT _rowid FROM {before_t}) OR id IN (SELECT id FROM {before_t})"
            if _captured(conn, t)
            else ""
        )
        inserted = (
            f" OR rowid IN (SELECT _rowid FROM temp.{qi(f'_new_{t}')})"
            if _captured(conn, t)
            else ""
        )
        rows = conn.execute(
            f"SELECT * FROM {qi(t)} WHERE rowid > ?{inserted} OR rowid IN (SELECT _rowid FROM "
            f"(SELECT {', '.join(['rowid AS _rowid'] + shared)} FROM {qi(t)}{touched} "
            f"EXCEPT SELECT {', '.join(['_rowid'] + shared)} FROM {before_t}))",
            (max_rowid,),
        ).fetchall()
        if table_deleted(conn, t):
            # a hard DELETE leaves no changed row to find above
            cols = ", ".join(["_rowid", *shared])
            removed = conn.execute(
                f"SELECT 1 FROM (SELECT {cols} FROM {before_t} EXCEPT "
                f"SELECT {cols.replace('_rowid', 'rowid', 1)} FROM {qi(t)}) LIMIT 1"
            ).fetchone()
            if rows or removed:
                out.append(Violation(t, None, None, "table-deleted", _table_deleted_message(t)))
            continue
        if not rows:
            continue
        props = properties(conn, t)
        for r in rows:
            after = dict(r)
            b = conn.execute(f"SELECT * FROM {before_t} WHERE id = ?", (after["id"],)).fetchone()
            before = dict(b) if b else None
            if before:
                before.pop("_rowid", None)
            if before and t not in CATALOG_TABLES:  # user data only, never provenance
                changes += [
                    (t, after["id"], c, before[c], after[c])
                    for c in shared_names
                    if c not in HISTORY_SKIP and before[c] != after[c]
                ]
                if before.get("added_by") != after.get("added_by") and keeps_added_by(conn, t):
                    message = "added_by is set when a row is added and never changes."
                    out.append(Violation(t, after["id"], "added_by", "immutable", message))
            if after.get("deleted_at"):
                continue  # a tombstone's values are history, not a claim to check
            out += validate_row(
                props,
                before,
                after,
                ref_ok=_ref_ok(conn),
                extra_options=_extra_options(conn),
                touched=(
                    written.get(t, set()) | {c for c in after if before.get(c) != after[c]}
                    if before
                    else None
                ),
            )
        changed_ids = [r["id"] for r in rows]
        for rule in rules(conn, tbl=t, kind="invariant"):
            if not rule.get("enforce") or rule.get("tbl") != t:
                continue
            hits = run_invariant(conn, rule, changed_ids=changed_ids, now=t0)
            for h in hits:
                out.append(Violation(t, h.get("id"), rule.get("col"), rule["id"], rule["text"]))
    return out, changes


# --- mirrored reference pairs --------------------------------------------------
# `X.a` (ref_table Y, inverse b) and `Y.b` (ref_table X, inverse a) store one
# link on both rows. The write path below keeps them in step; core/src/write.ts
# and worker/src/inverse.js are the same rules for the other writers.

REFERENCES = ("ref", "multi_ref")


def _single(p: dict) -> bool:
    """Does this side hold one target at most?"""
    return p.get("type") == "ref" or p.get("max_items") == 1


def _ids(p: dict, value) -> list:
    if value is None or value == "":
        return []
    return [value] if p.get("type") == "ref" else list(_as_list(value) or [])


def _cell_value(p: dict, ids: list):
    """Stored form shared by every writer: a scalar, or compact JSON."""
    if p.get("type") == "ref":
        return ids[-1] if ids else None
    return json.dumps(ids, separators=(",", ":"), ensure_ascii=False)


def _pairs(conn) -> dict:
    """Every live paired property by (table, column); empty in an estate without pairs."""
    try:
        rows = conn.execute(
            "SELECT * FROM catalog_columns WHERE inverse IS NOT NULL AND deleted_at IS NULL"
        ).fetchall()
    except sqlite3.OperationalError:  # no catalog, or one from before pairs
        return {}
    return {(r["tbl"], r["col"]): dict(r) for r in rows}


def _partner(pairs: dict, p: dict) -> dict | None:
    q = pairs.get((p["ref_table"], p["inverse"]))
    ok = (
        q
        and p.get("type") in REFERENCES
        and q.get("type") in REFERENCES
        and q["ref_table"] == p["tbl"]
        and q["inverse"] == p["col"]
        and q is not p
    )
    return q if ok else None


def _engine_write(conn, p: dict, row_id, ids: list) -> None:
    """Set one mirrored cell as the engine: no revision, dirty receipt, validation or
    history. The hub computes the same cell from the edited side and sends it back."""
    tbl, col = p["tbl"], p["col"]
    value = _cell_value(p, ids)
    stamp = conn.execute(f"SELECT updated_at FROM {qi(tbl)} WHERE id = ?", (row_id,)).fetchone()[0]
    dirty = conn.execute(
        "SELECT 1 FROM _sync_dirty WHERE tbl = ? AND row_id = ?", (tbl, row_id)
    ).fetchone()
    # A changed stamp keeps the updated_at trigger quiet; the stored one then returns.
    conn.execute(
        f"UPDATE {qi(tbl)} SET {qi(col)} = ?, updated_at = ? WHERE id = ?",
        (value, "" if stamp else " ", row_id),
    )
    conn.execute(f"UPDATE {qi(tbl)} SET updated_at = ? WHERE id = ?", (stamp, row_id))
    if not dirty:
        conn.execute("DELETE FROM _sync_dirty WHERE tbl = ? AND row_id = ?", (tbl, row_id))
    if _table_exists_temp(conn, f"_before_{tbl}"):
        conn.execute(
            f"UPDATE temp.{qi(f'_before_{tbl}')} SET {qi(col)} = ? WHERE id = ?", (value, row_id)
        )


def _mirror(conn, marks) -> list[Violation]:
    """Carry this transaction's changes to paired cells onto the rows they name."""
    pairs = _pairs(conn)
    changed = []
    for (tbl, col), p in pairs.items():
        q = _partner(pairs, p)
        if not q or tbl not in marks or not _table_exists(conn, tbl):
            continue
        before = f"temp.{qi(f'_before_{tbl}')}"
        # Captured images cover touched rows only: a row with none is unchanged
        # unless this transaction inserted it.
        scope = (
            f"(a.rowid > {int(marks[tbl])} OR a.rowid IN (SELECT _rowid FROM {before}) "
            f"OR a.id IN (SELECT id FROM {before}) "
            f"OR a.rowid IN (SELECT _rowid FROM temp.{qi(f'_new_{tbl}')})) AND "
            if _captured(conn, tbl)
            else ""
        )
        # List membership follows liveness. A scalar pointing at a deleted
        # target remains intact, as do the deleted row's own stored cells.
        old, new = f"b.{qi(col)}", f"a.{qi(col)}"
        if q["type"] == "multi_ref":
            old = f"CASE WHEN b.deleted_at IS NULL THEN {old} END"
            new = f"CASE WHEN a.deleted_at IS NULL THEN {new} END"
        try:
            rows = conn.execute(
                f"SELECT a.id, {old} AS old, {new} AS new, "
                f"b.deleted_at IS NOT NULL AND a.deleted_at IS NULL AS restoring FROM {qi(tbl)} a "
                f"LEFT JOIN {before} b ON b.id = a.id "
                f"WHERE {scope}{old} IS NOT {new} ORDER BY a.rowid"
            ).fetchall()
        except sqlite3.OperationalError:
            continue  # this transaction's DDL added or renamed the column
        changed += [
            (p, q, r["id"], _ids(p, r["old"]), _ids(p, r["new"]), r["restoring"]) for r in rows
        ]

    def cell(p, row_id):
        try:
            row = conn.execute(
                f"SELECT {qi(p['col'])} FROM {qi(p['tbl'])} WHERE id = ?", (row_id,)
            ).fetchone()
        except sqlite3.OperationalError:
            return None
        return None if row is None else _ids(p, row[0])  # None: no such row, not mirrored

    out = []
    for p, q, x, old, new, restoring in changed:
        for y in old:
            held = None if y in new else cell(q, y)
            if held and x in held:
                _engine_write(conn, q, y, [i for i in held if i != x])
        for y in new:
            held = None if y in old else cell(q, y)
            if held is None or x in held:
                continue
            if _single(q) and not (restoring and q["type"] == "multi_ref"):
                for previous in held:  # the row that held y until now lets go
                    theirs = cell(p, previous)
                    if theirs and y in theirs:
                        _engine_write(conn, p, previous, [i for i in theirs if i != y])
                _engine_write(conn, q, y, [x])
            elif q.get("max_items") and len(held) >= q["max_items"]:
                out.append(
                    Violation(
                        p["tbl"],
                        x,
                        p["col"],
                        "max_items",
                        f"{q['tbl']}.{q['col']} of {y} allows at most {q['max_items']}.",
                    )
                )
            else:
                _engine_write(conn, q, y, [*held, x])
    return out


def _rebuild(conn, a: dict, b: dict) -> int:
    """Make `b` say exactly what the live rows of `a` say. Each changed cell is a
    claim: it leaves a history event, which is what carries it to the hub."""
    want: dict = {}
    for r in conn.execute(
        f"SELECT id, {qi(a['col'])} AS v FROM {qi(a['tbl'])} WHERE deleted_at IS NULL ORDER BY rowid"
    ).fetchall():
        for y in _ids(a, r["v"]):
            want.setdefault(y, []).append(r["id"])
    tbl, col, changed = b["tbl"], b["col"], 0
    for r in conn.execute(f"SELECT id, {qi(col)} AS v FROM {qi(tbl)}").fetchall():
        held, target = _ids(b, r["v"]), want.get(r["id"], [])
        ids = [i for i in held if i in target] + [i for i in target if i not in held]
        if ids == held:
            continue
        limit = 1 if _single(b) else b.get("max_items")
        if limit and len(ids) > limit:
            raise ValueError(
                f"{tbl}.{col} holds at most {limit}, but {len(ids)} {a['tbl']} rows link {r['id']}"
            )
        value = _cell_value(b, ids)
        conn.execute(f"UPDATE {qi(tbl)} SET {qi(col)} = ? WHERE id = ?", (value, r["id"]))
        # Engine data, not a row edit: keep it out of this write's validation diff.
        conn.execute(
            f"UPDATE temp.{qi(f'_before_{tbl}')} SET {qi(col)} = ?, updated_at = "
            f"(SELECT updated_at FROM {qi(tbl)} WHERE id = ?) WHERE id = ?",
            (value, r["id"], r["id"]),
        )
        conn.execute(
            "INSERT INTO history (tbl, row_id, col, old, new, origin) VALUES (?, ?, ?, ?, ?, ?)",
            (tbl, r["id"], col, r["v"], value, ORIGIN),
        )
        changed += 1
    return changed


def pair(
    path: Path,
    tbl: str,
    col: str,
    other_tbl: str,
    other_col: str,
    *,
    type: str | None = None,
    description: str | None = None,
) -> dict:
    """Pair `tbl.col` with `other_tbl.other_col` and rebuild the second from the
    first. Creates the second column when it does not exist; running it again
    on a pair repairs it."""
    pkg = _pkg()
    ensure_catalog(path)
    if type is not None and type not in REFERENCES:
        raise ValueError("--type is ref or multi_ref")
    if (tbl, col) == (other_tbl, other_col):
        raise ValueError("a column cannot be its own inverse")
    with pkg.connect(path) as conn:
        a = next((p for p in properties(conn, tbl) if p["col"] == col), None)
        b = next((p for p in properties(conn, other_tbl) if p["col"] == other_col), None)
        physical = _table_exists(conn, other_tbl) and other_col in physical_columns(conn, other_tbl)
        view = _is_view(conn, other_tbl)
    if not a or a.get("type") not in REFERENCES or not a.get("ref_table"):
        raise ValueError(f"{tbl}.{col} is not a reference column")
    if a["ref_table"] != other_tbl:
        raise ValueError(f"{tbl}.{col} references {a['ref_table']}, not {other_tbl}")
    if view:
        raise ValueError(f"{other_tbl} is a view: a pair needs a table to store its side of a link")
    if b and (b.get("type") not in REFERENCES or b.get("ref_table") != tbl):
        raise ValueError(f"{other_tbl}.{other_col} is not a reference to {tbl}")
    if b and type and b["type"] != type:
        raise ValueError(f"{other_tbl}.{other_col} is already a {b['type']} column")
    for p, mate in ((a, other_col), (b or {}, col)):
        if p.get("inverse") and p["inverse"] != mate:
            raise ValueError(f"{p['tbl']}.{p['col']} is already paired with {p['inverse']}")
    if not b:
        set_property(
            path,
            other_tbl,
            other_col,
            add=not physical,
            type=type or "multi_ref",
            ref_table=tbl,
            description=description
            or f"The {tbl} rows whose {col} names this row. Soma keeps both sides in step.",
        )

    def run(conn):
        _upsert_in(conn, "catalog_columns", f"{tbl}.{col}", {"inverse": other_col})
        _upsert_in(conn, "catalog_columns", f"{other_tbl}.{other_col}", {"inverse": col})
        pairs = _pairs(conn)
        return _rebuild(conn, pairs[(tbl, col)], pairs[(other_tbl, other_col)])

    rebuilt = write(path, run, only={tbl, other_tbl, "catalog_columns"})
    return {"pair": [f"{tbl}.{col}", f"{other_tbl}.{other_col}"], "rebuilt": rebuilt}


def unpair(path: Path, tbl: str, col: str) -> dict:
    """Stop mirroring a pair. Both columns keep their data."""
    ensure_catalog(path)
    with _pkg().connect(path) as conn:
        a = next((p for p in properties(conn, tbl) if p["col"] == col), None)
        mate = a and a.get("inverse") and (a["ref_table"], a["inverse"])
        other = mate and next((p for p in properties(conn, mate[0]) if p["col"] == mate[1]), None)
    if not mate:
        raise ValueError(f"{tbl}.{col} is not paired")

    def run(conn):
        _upsert_in(conn, "catalog_columns", f"{tbl}.{col}", {"inverse": None})
        if other and other.get("inverse") == col:
            _upsert_in(conn, "catalog_columns", other["id"], {"inverse": None})

    write(path, run, only={"catalog_columns"})
    return {"unpaired": [f"{tbl}.{col}", f"{mate[0]}.{mate[1]}"]}


def _links(p: dict, live: str = "deleted_at IS NULL") -> str:
    """(src, dst) for every link a reference column holds, on live rows unless told otherwise."""
    tbl, col = qi(p["tbl"]), qi(p["col"])
    if p.get("type") == "ref":
        return (
            f"SELECT id AS src, {col} AS dst FROM {tbl} "
            f"WHERE {live} AND {col} IS NOT NULL AND {col} != ''"
        )
    return (
        f"SELECT t.id AS src, j.value AS dst FROM {tbl} t, "
        f"json_each(CASE WHEN json_valid(t.{col}) AND json_type(t.{col}) = 'array' "
        f"THEN t.{col} ELSE '[]' END) j WHERE {live}"
    )


def unmirrored(conn) -> list[Violation]:
    """Pairs whose sides disagree: a live row names a row that does not name it back."""
    pairs, out = _pairs(conn), []
    for p in pairs.values():
        q = _partner(pairs, p)
        mate = f"{p['ref_table']}.{p['inverse']}"
        if not q:
            out.append(
                Violation(p["tbl"], None, p["col"], "inverse", f"{mate} does not pair back.")
            )
            continue
        try:
            rows = conn.execute(
                f"SELECT src, dst FROM ({_links(p)}) WHERE dst IN (SELECT id FROM {qi(q['tbl'])}) "
                f"EXCEPT SELECT dst, src FROM ({_links(q, '1')})"
            ).fetchall()
        except sqlite3.OperationalError as e:
            out.append(Violation(p["tbl"], None, p["col"], "inverse", f"cannot check {mate}: {e}"))
            continue
        out += [
            Violation(p["tbl"], r["src"], p["col"], "inverse", f"{mate} of {r['dst']} lacks it.")
            for r in rows
        ]
    return out


# --- rename -------------------------------------------------------------------


def _rekey(conn, table: str, old_id: str, new_id: str, **changes) -> None:
    """Move a row to a new id the sync-safe way: insert the copy, soft-delete
    the original (an in-place id change would leave the hub's copy alive and
    pull it straight back)."""
    row = dict(conn.execute(f"SELECT * FROM {qi(table)} WHERE id = ?", (old_id,)).fetchone())
    row.update(changes, id=new_id, hub_at=None)
    row.pop("updated_at")  # fresh stamp: the copy must be newer than the push cursor
    row["deleted_at"] = None
    cols = list(row)
    # The target id may be a tombstone of an earlier rename (A->B->A): revive it in place.
    conn.execute(
        f"INSERT INTO {qi(table)} ({', '.join(qi(c) for c in cols)}) "
        f"VALUES ({', '.join('?' for _ in cols)}) ON CONFLICT(id) DO UPDATE SET "
        + ", ".join(f"{qi(c)} = excluded.{qi(c)}" for c in cols if c != "id"),
        list(row.values()),
    )
    conn.execute(f"UPDATE {qi(table)} SET deleted_at = updated_at WHERE id = ?", (old_id,))


def _has_shared_views(conn) -> bool:
    """Recognize operator-provisioned v1 storage; never adopt by table name alone."""
    schema = conn.execute(
        "SELECT sql FROM main.sqlite_master WHERE (type='table' AND name='views') "
        "OR (type='trigger' AND name='views_updated_at') ORDER BY type"
    ).fetchall()
    expected = _pkg().table_ddl("views", ["name:text!", "tbl:ref!", "definition:json!"])
    if [re.sub(r"\s+", " ", r["sql"]).strip() for r in schema] != [
        re.sub(r"\s+", " ", sql).strip() for sql in expected
    ]:
        return False
    entry = conn.execute(
        "SELECT kind,display FROM catalog_tables WHERE id='views' AND deleted_at IS NULL"
    ).fetchone()
    props = conn.execute(
        "SELECT * FROM catalog_columns WHERE tbl='views' AND deleted_at IS NULL"
    ).fetchall()
    required = {"name": "text", "tbl": "ref", "definition": "json"}
    if not entry or dict(entry) != {"kind": "table", "display": "name"} or len(props) != 3:
        return False
    by_col = {p["col"]: p for p in props}
    if set(by_col) != set(required) or any(
        p["id"] != f"views.{col}" or p["type"] != required[col] or p["required"] != 1
        for col, p in by_col.items()
    ):
        return False
    return (
        by_col["tbl"]["ref_table"] == "catalog_tables"
        and by_col["definition"]["source"] == "life-core"
        and by_col["definition"]["source_ref"] == "saved-views/v1"
    )


def _has_view_defaults(conn, table="view_defaults", marker="view-defaults/v1") -> bool:
    """Recognize the canonical optional preference store, without adopting collisions."""
    schema = conn.execute(
        "SELECT sql FROM main.sqlite_master WHERE (type='table' AND name=?) "
        "OR (type='trigger' AND name=?) ORDER BY type",
        (table, table + "_updated_at"),
    ).fetchall()
    expected = _pkg().table_ddl(table, ["tbl:ref!", "view_id:ref"])
    if [re.sub(r"\s+", " ", row["sql"]).strip() for row in schema] != [
        re.sub(r"\s+", " ", sql).strip() for sql in expected
    ]:
        return False
    entry = conn.execute(
        "SELECT kind,display FROM catalog_tables WHERE id=? AND deleted_at IS NULL", (table,)
    ).fetchone()
    props = conn.execute(
        "SELECT * FROM catalog_columns WHERE tbl=? AND deleted_at IS NULL", (table,)
    ).fetchall()
    if not entry or dict(entry) != {"kind": "table", "display": "tbl"} or len(props) != 2:
        return False
    by_col = {p["col"]: p for p in props}
    if set(by_col) != {"tbl", "view_id"}:
        return False
    return all(
        p["id"] == f"{table}.{col}" and p["type"] == "ref" and p["ref_table"] == target
        for col, target in (("tbl", "catalog_tables"), ("view_id", "views"))
        for p in [by_col[col]]
    ) and (
        by_col["tbl"]["required"] == 1
        and by_col["view_id"]["source"] == "life-core"
        and by_col["view_id"]["source_ref"] == marker
    )


def _rename_view_default(
    conn, old: str, new: str, table="view_defaults", prefix="default:v1:", marker="view-defaults/v1"
) -> None:
    if not _has_view_defaults(conn, table, marker):
        return
    old_id, new_id = (prefix + value.encode("ascii").hex() for value in (old, new))
    rows = conn.execute(f"SELECT * FROM {qi(table)} WHERE tbl=? OR id=?", (old, old_id)).fetchall()
    if not rows:
        return
    if len(rows) != 1 or rows[0]["id"] != old_id or rows[0]["tbl"] != old:
        raise ValueError("Stored view default is invalid; rename was not applied")
    row = dict(rows[0])
    stamp = conn.execute(
        f"SELECT max({_pkg().NOW}, strftime('%Y-%m-%dT%H:%M:%fZ',?,'+0.001 seconds'))",
        (row["updated_at"],),
    ).fetchone()[0]
    if stamp is None:
        raise ValueError("Stored view default revision is invalid")
    row.update(id=new_id, tbl=new, updated_at=stamp, hub_at=None)
    cols = list(row)
    conn.execute(
        f"INSERT INTO {qi(table)} ({', '.join(qi(c) for c in cols)}) "
        f"VALUES ({', '.join('?' for _ in cols)})",
        list(row.values()),
    )
    conn.execute(
        f"UPDATE {qi(table)} SET deleted_at=?,updated_at=? WHERE id=?", (stamp, stamp, old_id)
    )


def rename_refs(conn, old: str, new: str) -> None:
    """Point every catalog, provenance and history reference at the new name.
    Runs inside the rename's transaction; the caller has already renamed the
    table itself."""
    # ponytail: rule/options SQL is rewritten by word boundary; the DDL
    # recompile in `write` rejects the rename if anything still fails to compile
    word = re.compile(rf"\b{re.escape(old)}\b")
    for p in conn.execute(
        "SELECT id, col FROM catalog_columns WHERE tbl = ? AND deleted_at IS NULL", (old,)
    ).fetchall():
        _rekey(conn, "catalog_columns", p["id"], f"{new}.{p['col']}", tbl=new)
    conn.execute(
        "UPDATE catalog_columns SET ref_table = ? WHERE ref_table = ? AND deleted_at IS NULL",
        (new, old),
    )
    for p in conn.execute(
        "SELECT id, options_sql FROM catalog_columns WHERE options_sql IS NOT NULL AND deleted_at IS NULL"
    ).fetchall():
        conn.execute(
            "UPDATE catalog_columns SET options_sql = ? WHERE id = ?",
            (word.sub(new, p["options_sql"]), p["id"]),
        )
    if conn.execute("SELECT 1 FROM catalog_tables WHERE id = ?", (old,)).fetchone():
        _rekey(conn, "catalog_tables", old, new)
    from .sidebar_pins import rename as rename_sidebar_pins

    rename_sidebar_pins(conn, old, new)
    if _has_shared_views(conn):
        # Definitions contain layout/query state, never a repeated table name.
        # Keep tombstones pointed at the renamed target for later restoration.
        # catalog.write validates and journals this with the rest of the rename.
        # A synced revision can be ahead of this device's clock. The timestamp
        # trigger alone could lower it, causing LWW to discard the rename.
        conn.execute(
            f"UPDATE views SET tbl = ?, updated_at = max({_pkg().NOW}, "
            "strftime('%Y-%m-%dT%H:%M:%fZ',updated_at,'+0.001 seconds')) WHERE tbl = ?",
            (new, old),
        )
    _rename_view_default(conn, old, new)
    _rename_view_default(
        conn, old, new, "related_view_defaults", "related:v1:", "related-view-defaults/v1"
    )
    conn.execute(
        "UPDATE catalog_rules SET tbl = ? WHERE tbl = ? AND deleted_at IS NULL", (new, old)
    )
    for r in conn.execute(
        "SELECT id, sql FROM catalog_rules WHERE sql IS NOT NULL AND deleted_at IS NULL"
    ).fetchall():
        conn.execute(
            "UPDATE catalog_rules SET sql = ? WHERE id = ?", (word.sub(new, r["sql"]), r["id"])
        )
    if _table_exists(conn, "provenance"):
        # derivation ids embed the table (`<to_kind>:<to_ref>:<field>`); edges do not
        for r in conn.execute(
            "SELECT id FROM provenance WHERE to_kind = ? AND rel = 'derived_from' "
            "AND id LIKE ? AND deleted_at IS NULL",
            (old, f"{old}:%"),
        ).fetchall():
            _rekey(conn, "provenance", r["id"], new + r["id"][len(old) :], to_kind=new)
        conn.execute(
            "UPDATE provenance SET to_kind = ? WHERE to_kind = ? AND deleted_at IS NULL", (new, old)
        )
    if _table_exists(conn, "history"):
        conn.execute("UPDATE history SET tbl = ? WHERE tbl = ?", (new, old))


# Saved-view definition places that name a column (core/src/saved-views.ts).
_VIEW_LISTS = ("columns", "wrap")
_VIEW_PRESENTATION = (
    "dateColumn",
    "endDateColumn",
    "coverColumn",
    "groupColumn",
    "xColumn",
    "valueColumn",
    "seriesColumn",
    "endColumn",
)


def _rename_view_column(definition: dict, old: str, new: str) -> dict:
    def col(c):
        return new if c == old else c

    def filters(items):
        return [{**f, "column": col(f.get("column"))} if isinstance(f, dict) else f for f in items]

    def grouped(items):
        return [
            {
                **g,
                "filters": filters(g["filters"]),
                **({"groups": grouped(g["groups"])} if isinstance(g.get("groups"), list) else {}),
            }
            if isinstance(g, dict) and isinstance(g.get("filters"), list)
            else g
            for g in items
        ]

    d = dict(definition)
    for key in _VIEW_LISTS:
        if isinstance(d.get(key), list):
            d[key] = [col(c) for c in d[key]]
    if isinstance(d.get("filters"), list):
        d["filters"] = filters(d["filters"])
    if isinstance(d.get("groups"), list):
        d["groups"] = grouped(d["groups"])
    if isinstance(d.get("sort"), list):
        d["sort"] = [
            {**s, "column": col(s.get("column"))} if isinstance(s, dict) else s for s in d["sort"]
        ]
    if isinstance(d.get("widths"), dict):
        d["widths"] = {col(k): v for k, v in d["widths"].items()}
    if isinstance(d.get("actions"), list):
        d["actions"] = [
            {**a, "values": {col(k): v for k, v in a["values"].items()}}
            if isinstance(a, dict) and isinstance(a.get("values"), dict)
            else a
            for a in d["actions"]
        ]
    if isinstance(d.get("layout"), list):
        d["layout"] = [
            {**i, "id": col(i.get("id"))}
            if isinstance(i, dict) and i.get("kind") == "column"
            else i
            for i in d["layout"]
        ]
    if isinstance(d.get("presentation"), dict):
        d["presentation"] = {
            k: col(v) if k in _VIEW_PRESENTATION else v for k, v in d["presentation"].items()
        }
    return d


def rename_column_refs(conn, table: str, old: str, new: str) -> None:
    """Point every catalog, provenance, history and saved-view reference to
    `table.old` at `table.new`. Runs inside the rename's transaction; the caller
    has already renamed the column itself."""
    # ponytail: only the table's own rule/options SQL is rewritten, by word
    # boundary; SQL on other tables naming the column fails the DDL recompile
    # in `write`, which rejects the rename until that rule is changed by hand
    word = re.compile(rf"\b{re.escape(old)}\b")
    if conn.execute(
        "SELECT 1 FROM catalog_columns WHERE id = ? AND deleted_at IS NULL", (f"{table}.{old}",)
    ).fetchone():
        _rekey(conn, "catalog_columns", f"{table}.{old}", f"{table}.{new}", col=new)
    for p in conn.execute(
        "SELECT id, options_sql, inputs FROM catalog_columns WHERE tbl = ? AND deleted_at IS NULL",
        (table,),
    ).fetchall():
        if p["options_sql"]:
            conn.execute(
                "UPDATE catalog_columns SET options_sql = ? WHERE id = ?",
                (word.sub(new, p["options_sql"]), p["id"]),
            )
        inputs = json.loads(p["inputs"]) if p["inputs"] else None
        if isinstance(inputs, list) and old in inputs:
            conn.execute(
                "UPDATE catalog_columns SET inputs = ? WHERE id = ?",
                (json.dumps([new if c == old else c for c in inputs]), p["id"]),
            )
    conn.execute(
        "UPDATE catalog_columns SET inverse = ? WHERE ref_table = ? AND inverse = ? "
        "AND deleted_at IS NULL",
        (new, table, old),
    )
    conn.execute(
        "UPDATE catalog_tables SET display = ? WHERE id = ? AND display = ?", (new, table, old)
    )
    conn.execute(
        "UPDATE catalog_rules SET col = ? WHERE tbl = ? AND col = ? AND deleted_at IS NULL",
        (new, table, old),
    )
    for r in conn.execute(
        "SELECT id, sql FROM catalog_rules WHERE tbl = ? AND sql IS NOT NULL AND deleted_at IS NULL",
        (table,),
    ).fetchall():
        conn.execute(
            "UPDATE catalog_rules SET sql = ? WHERE id = ?", (word.sub(new, r["sql"]), r["id"])
        )
    if _table_exists(conn, "provenance"):
        # derivation proof ids embed the field (`<to_kind>:<to_ref>:<field>`); edges do not
        for r in conn.execute(
            "SELECT id, to_ref FROM provenance WHERE to_kind = ? AND field = ? "
            "AND rel = 'derived_from' AND id = to_kind || ':' || to_ref || ':' || field "
            "AND deleted_at IS NULL",
            (table, old),
        ).fetchall():
            _rekey(conn, "provenance", r["id"], f"{table}:{r['to_ref']}:{new}", field=new)
        conn.execute(
            "UPDATE provenance SET field = ? WHERE to_kind = ? AND field = ? AND deleted_at IS NULL",
            (new, table, old),
        )
    _rewrite_view_definitions(
        conn, table, lambda definition: _rename_view_column(definition, old, new)
    )
    if _table_exists(conn, "history"):
        conn.execute("UPDATE history SET col = ? WHERE tbl = ? AND col = ?", (new, table, old))


def _rewrite_view_definitions(conn, table: str, rewrite) -> None:
    if not _has_shared_views(conn):
        return
    for row in conn.execute("SELECT id, definition FROM views WHERE tbl = ?", (table,)).fetchall():
        try:
            definition = json.loads(row["definition"])
        except (TypeError, ValueError):
            continue  # an invalid definition is already unavailable
        if not isinstance(definition, dict):
            continue
        revised = rewrite(definition)
        if revised != definition:
            # Advance past a synced revision that may be ahead of this clock.
            conn.execute(
                f"UPDATE views SET definition = ?, updated_at = max({_pkg().NOW}, "
                "strftime('%Y-%m-%dT%H:%M:%fZ',updated_at,'+0.001 seconds')) WHERE id = ?",
                (json.dumps(revised), row["id"]),
            )


def drop_view_filters(conn, table: str, removed: set[str]) -> None:
    def prune(filters):
        return [
            rule
            for rule in filters
            if not (
                isinstance(rule, dict)
                and isinstance(col := rule.get("column"), str)
                and col in removed
            )
        ]

    def prune_groups(groups):
        kept = []
        for group in groups:
            if isinstance(group, dict) and isinstance(filters := group.get("filters"), list):
                filtered = prune(filters)
                inner = group.get("groups")
                nested = prune_groups(inner) if isinstance(inner, list) else inner
                if (filters or inner) and not filtered and not nested:
                    continue
                group = {**group, "filters": filtered}
                if isinstance(nested, list):
                    group["groups"] = nested
            kept.append(group)
        return kept

    def rewrite(definition):
        revised = dict(definition)
        if isinstance(filters := revised.get("filters"), list):
            revised["filters"] = prune(filters)
        if isinstance(groups := revised.get("groups"), list):
            revised["groups"] = prune_groups(groups)
        return revised

    _rewrite_view_definitions(conn, table, rewrite)


# --- invariants --------------------------------------------------------------

# Mirror core/src/rule-sql.ts; shared rule-sql-cases.json is the contract.
# This conservative text screen is not a parser or a transitive purity proof.
_RULE_FUNCTIONS = (
    "random|randomblob|date|time|datetime|julianday|unixepoch|strftime|timediff|"
    "changes|total_changes|last_insert_rowid|sqlite_version|sqlite_source_id"
)
_RULE_TRIVIA = r"(?:\s|/\*[\s\S]*?\*/|--[^\n]*(?:\n|$))*"
FORBIDDEN = re.compile(
    rf"\b(?:{_RULE_FUNCTIONS})[\"'`\]]?{_RULE_TRIVIA}\("
    r"|\bcurrent_(?:timestamp|date|time)\b|localtime|'now'",
    re.IGNORECASE,
)


def check_rule_sql(sql: str) -> None:
    if not sql or not re.match(r"^\s*SELECT\b", sql, re.IGNORECASE):
        raise ValueError("rule sql must be a single SELECT")
    if FORBIDDEN.search(sql):
        raise ValueError(
            "rule sql may not use clock, date/time, randomness or connection-state "
            "functions (compare or slice (SELECT ts FROM now) directly)"
        )


def _first(sql: str) -> str:
    return sql.lstrip().split(None, 1)[0].upper() if sql.strip() else ""


def _uses(sql: str, name: str) -> bool:
    return re.search(rf"\b{name}\b", sql, re.IGNORECASE) is not None


def _with_context(conn, sql, changed_ids, now, tbl):
    """Create the temp tables a rule may reference; return a cleanup fn."""
    made = []
    # every temp DDL/DML below is schema-qualified `temp.`: unqualified names
    # resolve temp-first but fall through to main, so an unqualified DROP would
    # destroy a USER table named `now`/`changed`/`before` on the first run
    if _uses(sql, "now"):
        conn.execute("CREATE TEMP TABLE IF NOT EXISTS temp.now (ts TEXT)")
        conn.execute("DELETE FROM temp.now")
        conn.execute(
            "INSERT INTO temp.now (ts) VALUES (?)",
            (now or conn.execute(f"SELECT {_pkg().NOW}").fetchone()[0],),
        )
        made.append("now")
    if tbl and (_uses(sql, "changed") or _uses(sql, "before")):
        ids = list(changed_ids or [])
        ph = ", ".join("?" for _ in ids) or "NULL"
        conn.execute("DROP TABLE IF EXISTS temp.changed")
        predicate = "" if changed_ids is None else f" WHERE id IN ({ph})"
        conn.execute(
            f"CREATE TEMP TABLE temp.changed AS SELECT * FROM main.{qi(tbl)}{predicate}",
            ids,
        )
        conn.execute("DROP TABLE IF EXISTS temp.before")
        if _table_exists_temp(conn, f"_before_{tbl}"):
            # explicit column list, not `*`: _before_{tbl} carries an extra
            # _rowid bookkeeping column that would break shape-sensitive
            # queries (EXCEPT/UNION) against `changed`, which has tbl's shape
            cols = ", ".join(
                qi(r[1]) for r in conn.execute(f"PRAGMA main.table_info({qi(tbl)})").fetchall()
            )
            conn.execute(
                f"CREATE TEMP TABLE temp.before AS SELECT {cols} "
                f"FROM temp.{qi(f'_before_{tbl}')} WHERE id IN ({ph})",
                ids,
            )
        else:
            # A whole-estate check observes existing state, not fresh inserts.
            predicate = "" if changed_ids is None else " WHERE 0"
            conn.execute(
                f"CREATE TEMP TABLE temp.before AS SELECT * FROM main.{qi(tbl)}{predicate}"
            )
        made += ["changed", "before"]

    def cleanup():
        for t in made:
            conn.execute(f"DROP TABLE IF EXISTS temp.{t}")

    return cleanup


def _table_exists_temp(conn, name) -> bool:
    return (
        conn.execute("SELECT 1 FROM sqlite_temp_master WHERE name = ?", (name,)).fetchone()
        is not None
    )


def compile_sql(conn: sqlite3.Connection, sql: str, tbl: str | None = None) -> None:
    def cleanup():
        pass

    try:
        cleanup = _with_context(conn, sql, [], None, tbl)
        conn.execute(f"SELECT * FROM ({sql}) LIMIT 0")
    except sqlite3.Error as e:
        raise ValueError(f"sql does not compile: {e}") from e
    finally:
        cleanup()


def run_invariant(conn, rule: dict, changed_ids=None, now=None) -> list[dict]:
    # Existing/synced catalog rows also pass the boundary, not only set_rule.
    check_rule_sql(rule["sql"])

    def cleanup():
        pass

    try:
        cleanup = _with_context(conn, rule["sql"], changed_ids, now, rule.get("tbl"))
        return [dict(r) for r in conn.execute(rule["sql"]).fetchall()]
    finally:
        cleanup()


# --- derivations & provenance -------------------------------------------------


def canonical_text(expr: str, type_: str | None = None) -> str:
    """How a value is rendered for hashing, typed by the catalog and identical
    for a stored column and a bound value (worker/src/validate.js
    `canonicalSql` mirrors it). The hub's D1 binds every number as a REAL, so a
    stored INTEGER 1999 comes back to it as 1999.0: a `number` is always REAL
    text (4 -> '4.0'), every other type renders an integral REAL as an integer
    ('1999')."""
    if type_ == "number":
        return f"CAST(CAST({expr} AS REAL) AS TEXT)"
    return (
        f"CASE WHEN typeof({expr}) = 'real' AND {expr} = CAST({expr} AS INTEGER) "
        f"THEN CAST(CAST({expr} AS INTEGER) AS TEXT) ELSE CAST({expr} AS TEXT) END"
    )


def legacy_text(expr: str, type_: str | None = None) -> str:
    """The rendering hubs hashed before the typed one: every bound number as
    REAL text ('1999.0'). Proofs in that form are still accepted, so they stay
    fresh without re-fetching their providers."""
    if type_ == "number":
        return canonical_text(expr, type_)
    return (
        f"CASE WHEN typeof({expr}) IN ('integer', 'real') "
        f"THEN CAST(CAST({expr} AS REAL) AS TEXT) ELSE CAST({expr} AS TEXT) END"
    )


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def _types(conn, tbl: str) -> dict:
    return {p["col"]: p.get("type") for p in properties(conn, tbl)}


def _inputs_hashes(conn, tbl: str, row_id: str, inputs: list[str]) -> tuple[str, str] | None:
    """(canonical, legacy) hashes of a stored row's inputs; None when the row is
    gone (hard-deleted out from under its provenance)."""
    type_of = _types(conn, tbl)
    texts = [
        ", ".join(render(qi(c), type_of.get(c)) for c in inputs) or "NULL"
        for render in (canonical_text, legacy_text)
    ]
    row = conn.execute(
        f"SELECT json_array({texts[0]}), json_array({texts[1]}) FROM {qi(tbl)} WHERE id = ?",
        (row_id,),
    ).fetchone()
    return (_sha(row[0]), _sha(row[1])) if row else None


def inputs_hash(conn, tbl: str, row_id: str, inputs: list[str]) -> str | None:
    """Hash the inputs as SQLite renders them, so Python and the hub agree byte
    for byte. None when the row is gone."""
    hashes = _inputs_hashes(conn, tbl, row_id, inputs)
    return hashes[0] if hashes else None


def value_hash(conn, tbl: str, row_id: str, col: str) -> str | None:
    text = canonical_text(qi(col), _types(conn, tbl).get(col))
    row = conn.execute(
        f"SELECT coalesce({text}, '') FROM {qi(tbl)} WHERE id = ?", (row_id,)
    ).fetchone()
    return _sha(row[0]) if row else None


def stale(conn) -> list[Violation]:
    out = []
    for p in properties(conn):
        if not p.get("derived_by") or not _table_exists(conn, p["tbl"]):
            continue
        rows = conn.execute(
            "SELECT pr.to_ref AS row_id, pr.inputs_hash FROM provenance pr WHERE pr.to_kind = ? AND pr.field = ? AND pr.deleted_at IS NULL",
            (p["tbl"], p["col"]),
        ).fetchall()
        gate = p.get("derive_when")
        for r in rows:
            if gate:
                row = conn.execute(
                    f"SELECT {qi(gate)} = 1, deleted_at IS NULL FROM {qi(p['tbl'])} WHERE id = ?",
                    (r["row_id"],),
                ).fetchone()
                if row and not (row[0] and row[1]):
                    continue
            h = _inputs_hashes(conn, p["tbl"], r["row_id"], p.get("inputs") or [])
            if h is None:
                out.append(
                    Violation(
                        p["tbl"],
                        r["row_id"],
                        p["col"],
                        "orphan",
                        "provenance exists for a row that no longer exists",
                    )
                )
            elif r["inputs_hash"] not in h:
                out.append(
                    Violation(
                        p["tbl"],
                        r["row_id"],
                        p["col"],
                        "stale",
                        f"{p['col']} was derived from inputs that have since changed.",
                    )
                )
    return out


def underived(conn) -> list[Violation]:
    out = []
    for p in properties(conn):
        if not p.get("derived_by") or not _table_exists(conn, p["tbl"]):
            continue
        gate = p.get("derive_when")
        enrolled = f"AND t.{qi(gate)} = 1 " if gate else ""
        rows = conn.execute(
            f"SELECT t.id FROM {qi(p['tbl'])} t WHERE t.deleted_at IS NULL {enrolled}AND NOT EXISTS "
            "(SELECT 1 FROM provenance pr WHERE pr.to_kind = ? AND pr.field = ? AND pr.to_ref = t.id AND pr.deleted_at IS NULL)",
            (p["tbl"], p["col"]),
        ).fetchall()
        for r in rows:
            out.append(
                Violation(
                    p["tbl"], r["id"], p["col"], "underived", f"{p['col']} has not been derived."
                )
            )
    return out


# --- check -------------------------------------------------------------------


def check(path: Path, as_of: str | None = None) -> list[dict]:
    """Whole-estate, read-only report: every property violation (whole-table
    state, not just changed rows) and every invariant regardless of enforce."""
    pkg = _pkg()
    out: list[Violation] = []
    with pkg.connect(path) as conn:
        for t in cataloged_tables(conn):
            if not _table_exists(conn, t):
                continue
            props = properties(conn, t)
            for r in conn.execute(f"SELECT * FROM {qi(t)} WHERE deleted_at IS NULL").fetchall():
                out += validate_row(
                    props,
                    dict(r),
                    dict(r),
                    in_derive={p["col"] for p in props},
                    ref_ok=_ref_ok(conn),
                    extra_options=_extra_options(conn),
                )
        for rule in rules(conn, kind="invariant"):
            try:
                hits = run_invariant(conn, rule, changed_ids=None, now=as_of)
            except (sqlite3.Error, ValueError, TypeError) as e:
                out.append(
                    Violation(
                        rule.get("tbl") or "estate",
                        None,
                        rule.get("col"),
                        "rule-error",
                        f"{rule['id']} failed to run: {e}",
                    )
                )
                continue
            for h in hits:
                out.append(
                    Violation(
                        rule.get("tbl") or "estate",
                        h.get("id"),
                        rule.get("col"),
                        rule["id"],
                        rule["text"],
                    )
                )
        out += stale(conn) + underived(conn) + unmirrored(conn)
    return [v.as_dict() for v in out]


def history_trail(events, old, new) -> bool:
    """Linear Euler-trail check; timestamps and random IDs imply no ordering."""
    degree, neighbors = {}, {}
    for event in events:
        a, b = event["old"], event["new"]
        degree[a] = degree.get(a, 0) + 1
        degree[b] = degree.get(b, 0) - 1
        neighbors.setdefault(a, set()).add(b)
        neighbors.setdefault(b, set()).add(a)
    if old not in neighbors or new not in neighbors:
        return False
    if any(n != int(v == old) - int(v == new) for v, n in degree.items()):
        return False
    seen, todo = set(), [old]
    while todo:
        v = todo.pop()
        if v not in seen:
            seen.add(v)
            todo.extend(neighbors[v] - seen)
    return len(seen) == len(neighbors)


_HISTORY_SEARCH_LIMIT = 10_000


class _HistoryAmbiguity(Exception):
    """The bounded matcher could neither prove nor disprove a history match."""


def _history_segments(events, transitions):
    """Match ordered edits to disjoint paths, revisiting ambiguous earlier choices."""
    if len(transitions) == 1 and history_trail(events, *transitions[0]):
        return True
    edges = {}
    for event in events:
        edges.setdefault(event["old"], []).append(event)
    start = transitions[0][0]
    todo = [(0, start, frozenset(), frozenset({start}))]
    # Bound generated states; exhausting the search is not proof of divergence.
    budget = _HISTORY_SEARCH_LIMIT
    while todo:
        step, value, used, visited = todo.pop()
        target = transitions[step][1]
        if value == target:
            if step + 1 == len(transitions):
                return True
            if not budget:
                raise _HistoryAmbiguity
            start = transitions[step + 1][0]
            todo.append((step + 1, start, used, frozenset({start})))
            budget -= 1
            continue
        # Prefer direct events before considering a coalesced path.
        for event in sorted(edges.get(value, []), key=lambda e: e["new"] == target):
            if event["id"] not in used and event["new"] not in visited:
                if not budget:
                    raise _HistoryAmbiguity
                todo.append((step, event["new"], used | {event["id"]}, visited | {event["new"]}))
                budget -= 1
    return False


def push_history(conn, table, row, before, events, now, batch=None):
    """Import original facts by ID and log only the unexplained hub transition."""
    if table in CATALOG_TABLES:
        if events:
            raise ValueError("history cannot describe engine tables")
        return
    after = dict(conn.execute(f"SELECT * FROM {qi(table)} WHERE id=?", (row["id"],)).fetchone())
    changed = [c for c in after if c not in HISTORY_SKIP and before and before[c] != after[c]]
    if not changed and not events:
        return
    if not _table_exists(conn, "history"):
        for ddl in _pkg().table_ddl("history", CATALOG_TABLES["history"]):
            conn.execute(ddl)
            conn.execute("INSERT INTO _schema_log (ddl) VALUES (?)", (ddl,))
    fields = ("id", "tbl", "row_id", "col", "old", "new", "origin", "created_at", "updated_at")
    unseen, seen = [], {}
    for event in events:
        if (
            any(c not in event for c in fields)
            or not event["id"]
            or event["tbl"] != table
            or event["row_id"] != row["id"]
            or event["col"] not in after
            or event["col"] in HISTORY_SKIP
            or any(event[c] is not None and not isinstance(event[c], str) for c in ("old", "new"))
            or not valid_edit_timestamp(event["created_at"])
            or not valid_edit_timestamp(event["updated_at"])
        ):
            raise ValueError("invalid attached history event")
        existing = conn.execute("SELECT * FROM history WHERE id=?", (event["id"],)).fetchone()
        previous = dict(existing) if existing else seen.get(event["id"])
        if previous:
            if any(previous[c] != event[c] for c in fields):
                raise ValueError("history ID reused for a different event")
        else:
            unseen.append(event)
            seen[event["id"]] = event
    available = unseen if batch is None else batch["events"]
    for col in changed:
        old, new = [
            conn.execute("SELECT CAST(? AS TEXT)", (r[col],)).fetchone()[0] for r in (before, after)
        ]
        related = [e for e in available if e.get("row_id") == row["id"] and e.get("col") == col]
        key = (row["id"], col)
        transitions = (batch["matched"].get(key, []) if batch is not None else []) + [(old, new)]
        if _history_segments(related, transitions):
            if batch is not None:
                batch["matched"][key] = transitions
            continue
        conn.execute(
            "INSERT INTO history (tbl,row_id,col,old,new,origin,created_at,updated_at,hub_at) "
            "VALUES (?,?,?,?,?,?,?,?,?)",
            (
                table,
                row["id"],
                col,
                old,
                new,
                "hub:reconcile" if related else "hub",
                row["updated_at"],
                now,
                now,
            ),
        )
    for event in unseen:
        cols = list(fields) + ["hub_at"]
        conn.execute(
            f"INSERT INTO history ({','.join(qi(c) for c in cols)}) VALUES ({','.join('?' for _ in cols)})",
            [event[c] for c in fields] + [now],
        )


def valid_edit_timestamp(value) -> bool:
    """Protocol metadata, even for a table with no catalog."""
    if not isinstance(value, str) or not re.fullmatch(
        r"[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\.[0-9]{3}Z",
        value,
    ):
        return False
    try:
        datetime.fromisoformat(value)
        return True
    except ValueError:
        return False


def validate_push(
    conn: sqlite3.Connection, table: str, rows: list[dict], *, before_rows=None, after_rows=None
) -> tuple[list[dict], list[dict]]:
    """Split pushed rows into (accepted, rejected). Property checks plus provenance
    for derived columns. Pure over the hub's own db; never runs a derivation."""
    props = properties(conn, table) if table not in ENGINE_TABLES else []
    accepted, rejected = [], []
    cut = table_deleted_at(conn, table)
    if cut is not None:
        # A write stamped before the delete is still owed to the hub.
        late = [r for r in rows if not (r.get("updated_at") or "~") <= cut]
        message = _table_deleted_message(table)
        rejected = [
            {"id": r["id"], "col": None, "rule": "table-deleted", "message": message} for r in late
        ]
        rows = [r for r in rows if r not in late]
    for row in rows:
        existing = (
            conn.execute(f"SELECT * FROM {qi(table)} WHERE id = ?", (row["id"],)).fetchone()
            if _table_exists(conn, table)
            else None
        )
        before = (
            before_rows[row["id"]]
            if before_rows is not None
            else (dict(existing) if existing else None)
        )
        # A push carries only the columns it writes: validate the row as it
        # will BE (stored columns plus this write), so a partial update need
        # not echo required columns the stored row already has.
        merged = (
            after_rows[row["id"]]
            if after_rows is not None
            else ({**before, **row} if before else row)
        )
        if merged.get("deleted_at"):
            accepted.append(row)
            continue
        derived = {p["col"] for p in props if p.get("derived_by")}
        viol = validate_row(
            props,
            before,
            merged,
            in_derive=derived,
            ref_ok=_ref_ok(conn),
            extra_options=_extra_options(conn),
            touched=set(row) if before else None,
        )
        type_of = {q["col"]: q.get("type") for q in props}
        for p in props:
            if not p.get("derived_by"):
                continue
            col = p["col"]
            changed = (
                (merged.get(col) is not None)
                if before is None
                else not _same(merged.get(col), before.get(col))
            )
            if not changed:
                continue
            prov = conn.execute(
                "SELECT inputs_hash, value_hash FROM provenance WHERE id = ? AND deleted_at IS NULL",
                (f"{table}:{row['id']}:{col}",),
            ).fetchone()
            # bound values, typed like the stored columns; either rendering proves it
            inputs = p.get("inputs") or []
            cells = [*inputs, col]
            arrays = [
                f"json_array({', '.join(render(f'a{i}', type_of.get(c)) for i, c in enumerate(inputs)) or 'NULL'})"
                for render in (canonical_text, legacy_text)
            ]
            values = [
                f"coalesce({render(f'a{len(inputs)}', p.get('type'))}, '')"
                for render in (canonical_text, legacy_text)
            ]
            source = ", ".join(f"? AS a{i}" for i in range(len(cells)))
            texts = conn.execute(
                f"SELECT {', '.join(arrays + values)} FROM (SELECT {source})",
                [merged.get(c) for c in cells],
            ).fetchone()
            ok = (
                prov
                and prov["inputs_hash"] in {_sha(texts[0]), _sha(texts[1])}
                and prov["value_hash"] in {_sha(texts[2]), _sha(texts[3])}
            )
            if not ok:
                viol.append(
                    Violation(
                        table,
                        row["id"],
                        col,
                        "provenance",
                        f"{col} changed without a matching provenance record.",
                    )
                )
        if viol:
            rejected += [
                {
                    "id": row["id"],
                    **{k: v for k, v in x.as_dict().items() if k in ("col", "rule", "message")},
                }
                for x in viol
            ]
        else:
            accepted.append(row)
    return accepted, rejected


# --- audit -------------------------------------------------------------------


def audit(path: Path, rule_id: str | None = None, commands: dict | None = None) -> list[dict]:
    out = []
    with _pkg().connect(path) as conn:
        todo = [r for r in rules(conn, kind="audit") if not rule_id or r["id"] == rule_id]
    for r in todo:
        cmd = (commands or {}).get(r.get("cmd") or "")
        if not cmd:
            raise RuntimeError(
                f"no command configured for audit {r['id']!r} (config.json: commands)"
            )
        res = subprocess.run(
            cmd,
            shell=True,
            input=json.dumps({"rule": r["id"], "tbl": r.get("tbl")}),
            capture_output=True,
            text=True,
            check=False,
        )
        if res.returncode != 0:
            raise RuntimeError(f"audit {r['id']} failed: {res.stderr.strip()[:500]}")
        for f in json.loads(res.stdout or "[]"):
            out.append(
                {
                    "tbl": f.get("tbl", r.get("tbl")),
                    "row_id": f.get("row_id"),
                    "col": f.get("col"),
                    "rule": r["id"],
                    "message": f.get("message", r["text"]),
                }
            )
    return out


# --- infer -------------------------------------------------------------------

SYNC_COLS = {"id", "created_at", "updated_at", "deleted_at", "hub_at", "added_by"}


def _is_stub_property(p: dict) -> bool:
    """True for a bare `text` property carrying no refinement beyond what
    `create_table` seeds by default (col:type with no `!`/options/etc) —
    `infer` should still be free to propose a tighter type for these."""
    return p.get("type") in (None, "text") and not any(
        p.get(k)
        for k in (
            "required",
            "options",
            "derived_by",
            "pattern",
            "ref_table",
            "description",
            "immutable",
            "deprecated",
            "default_value",
        )
    )


def infer(path: Path, tbl: str | None = None, min_rows: int = 20) -> list[dict]:
    pkg = _pkg()
    out = []
    with pkg.connect(path) as conn:
        all_tables = [
            r[0]
            for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
            if not r[0].startswith(("_", "sqlite_")) and r[0] not in ENGINE_TABLES
        ]
        tables = [tbl] if tbl else all_tables
        id_sets = {}
        for t in tables:
            n = conn.execute(f"SELECT count(*) FROM {qi(t)} WHERE deleted_at IS NULL").fetchone()[0]
            if n < min_rows:
                continue
            known = {p["col"] for p in properties(conn, t) if not _is_stub_property(p)}
            cols = [r[1] for r in conn.execute(f"PRAGMA table_info({qi(t)})").fetchall()]
            for c in cols:
                if c in SYNC_COLS or c in known:
                    continue
                vals = [
                    r[0]
                    for r in conn.execute(
                        f"SELECT {qi(c)} FROM {qi(t)} WHERE deleted_at IS NULL "
                        f"AND {qi(c)} IS NOT NULL AND {qi(c)} != ''"
                    ).fetchall()
                ]
                prop = {"tbl": t, "col": c, "type": "text"}
                if len(vals) == n:
                    prop["required"] = 1
                if not vals:
                    out.append(prop)
                    continue
                strs = [v for v in vals if isinstance(v, str)]
                lists = [_as_list(v) for v in strs]
                if strs and all(l is not None for l in lists):
                    flat = sorted({x for l in lists for x in l})
                    if len(flat) <= 30:
                        prop.update(type="multi_select", options=[{"v": x} for x in flat])
                        out.append(prop)
                        continue
                if strs and all(DATE_RE.match(v) for v in strs):
                    prop["type"] = "date"
                elif strs and all(v.startswith(("http://", "https://")) for v in strs):
                    prop.update(
                        type="url",
                        pattern="^https://.+"
                        if all(v.startswith("https://") for v in strs)
                        else "^https?://.+",
                    )
                else:
                    ref = _ref_target(conn, all_tables, vals, id_sets, exclude=t)
                    if ref:
                        prop.update(type="ref", ref_table=ref)
                    else:
                        distinct = sorted(set(map(str, vals)))
                        if len(distinct) <= 20 and len(distinct) / len(vals) < 0.5:
                            prop.update(type="select", options=[{"v": v} for v in distinct])
                out.append(prop)
    return out


def _ref_target(conn, tables, vals, id_sets, exclude):
    fits = []
    for t in sorted(tables):
        if t == exclude:
            continue
        if t not in id_sets:
            id_sets[t] = {r[0] for r in conn.execute(f"SELECT id FROM {qi(t)}").fetchall()}
        if id_sets[t] and all(v in id_sets[t] for v in vals):
            fits.append(t)
    return min(fits, key=lambda t: (len(id_sets[t]), t), default=None)


# --- doc ---------------------------------------------------------------------


def _cell(s: str) -> str:
    """Escape a value for a markdown table cell: pipes break columns, newlines break rows."""
    return str(s).replace("|", "\\|").replace("\n", " ")


def _constraint(p: dict) -> str:
    parts = []
    if p.get("options"):
        parts.append(
            ", ".join(f"`{o['v']}`" + (f" ({o['d']})" if o.get("d") else "") for o in p["options"])
        )
    if p.get("options_sql"):
        parts.append(f"plus `{p['options_sql']}`")
    if p.get("min_items") or p.get("max_items"):
        parts.append(f"{p.get('min_items') or 0}..{p.get('max_items') or '∞'} items")
    if p.get("pattern"):
        parts.append(f"matches `{p['pattern']}`")
    if p.get("ref_table"):
        parts.append(f"→ {p['ref_table']}")
    if p.get("inverse"):
        parts.append(f"mirrors `{p['ref_table']}.{p['inverse']}`")
    if p.get("ordered"):
        parts.append("ordered")
    if p.get("derived_by"):
        parts.append(f"derived by `{p['derived_by']}` from {', '.join(p.get('inputs') or [])}")
        if p.get("derive_when"):
            parts.append(f"when `{p['derive_when']}` is true")
    if p.get("default_value") is not None:
        parts.append(f"default `{p['default_value']}`")
    if p.get("immutable"):
        parts.append("immutable")
    if p.get("deprecated"):
        parts.append("**deleted**")
    return "; ".join(parts)


def doc(conn: sqlite3.Connection, tbl: str | None = None) -> str:
    lines = ["# Estate map", "", "_Generated by `soma doc`. Do not edit by hand._", ""]
    described = (
        {
            r["id"]: dict(r)
            for r in conn.execute(
                "SELECT * FROM catalog_tables WHERE deleted_at IS NULL ORDER BY id"
            ).fetchall()
        }
        if has_catalog(conn)
        else {}
    )
    names = sorted(set(described) | set(cataloged_tables(conn)))
    for t in names:
        if tbl and t != tbl:
            continue
        meta = described.get(t, {})
        lines += [f"### {t}{' (deleted)' if meta.get('deprecated') else ''}", ""]
        if meta.get("purpose"):
            lines += [meta["purpose"], ""]
        if meta.get("label"):
            lines.append(f"- **Title:** {meta['label']}")
        for k, label in (
            ("id_semantics", "Row id"),
            ("provenance", "From"),
            ("owner", "Written by"),
        ):
            if meta.get(k):
                lines.append(f"- **{label}:** {meta[k]}")
        if meta.get("consumers"):
            lines.append(f"- **Read by:** {', '.join(json.loads(meta['consumers']))}")
        if meta.get("display"):
            lines.append(f"- **Row title:** `{meta['display']}`")
        if meta.get("kind") == "link" and meta.get("ends"):
            refs = {p["col"]: p.get("ref_table") for p in properties(conn, t)}
            a, b = json.loads(meta["ends"])
            lines.append(f"- **Link table:** `{a}` → {refs.get(a)} and `{b}` → {refs.get(b)}")
        if meta.get("description"):
            lines += ["", meta["description"]]
        props = properties(conn, t)
        if props:
            lines += [
                "",
                "| col | type | required | constraint | description |",
                "|---|---|---|---|---|",
            ]
            for p in props:
                lines.append(
                    f"| {_cell(p['col'])} | {_cell(p.get('type', 'text'))} | "
                    f"{'yes' if p.get('required') else ''} | {_cell(_constraint(p))} | "
                    f"{_cell(p.get('description') or '')} |"
                )
        trules = [r for r in rules(conn, tbl=t) if r.get("tbl") == t]
        if trules:
            lines += ["", "**Rules**", ""]
            for r in trules:
                flag = " (enforced)" if r.get("enforce") else ""
                lines.append(f"- `{r['kind']}` **{r['id']}**{flag}: {r['text']}")
                if r.get("sql"):
                    lines += ["", "  ```sql", f"  {r['sql']}", "  ```", ""]
        lines.append("")
    estate = [r for r in rules(conn) if r.get("scope") == "estate"]
    if estate and not tbl:
        lines += ["## Estate rules", ""]
        for r in estate:
            lines.append(f"- `{r['kind']}` **{r['id']}**: {r['text']}")
        lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def compile_all(conn: sqlite3.Connection) -> list[str]:
    """Compile every invariant. Returns the ids that fail."""
    bad = []
    # ponytail: catalog tables come up one CREATE TABLE at a time during
    # ensure_catalog's own bootstrap DDL, so a sibling catalog table (e.g.
    # catalog_rules) may not exist yet even though catalog_columns does.
    if _table_exists(conn, "catalog_rules"):
        for r in rules(conn, kind="invariant"):
            try:
                compile_sql(conn, r["sql"], r.get("tbl"))
            except ValueError:
                bad.append(r["id"])
    return bad
