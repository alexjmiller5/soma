"""SQL views never see deleted rows.

Every synced table marks deletion with `deleted_at`, and a view that aggregates
has already mixed a deleted row in by the time anyone could filter its output.
So the filter goes inside, at creation: each table a view reads is shadowed by
a CTE of the same name holding only its live rows. The rewritten statement is
what gets logged, so the hub and every replica run the same definition.
"""

import re
import sqlite3

_TOKEN = re.compile(
    r"""(?P<skip>\s+|--[^\n]*|/\*.*?\*/)|(?P<string>'(?:[^']|'')*')"""
    r"""|(?P<quoted>"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\])|(?P<word>[^\W\d]\w*)|(?P<other>.)""",
    re.DOTALL,
)
_CREATE_VIEW = re.compile(r"\s*CREATE\s+VIEW\b", re.IGNORECASE)
_LIVE = re.compile(
    r'"(\w+)" AS NOT MATERIALIZED \(SELECT \* FROM main\."\w+" WHERE "deleted_at" IS NULL\)'
)


def _tokens(sql: str) -> list[tuple[str, str, int, int]]:
    """(kind, text, start, end) without whitespace and comments. Identifiers
    come back unquoted; a double-quoted string is an identifier to SQLite."""
    out = []
    for m in _TOKEN.finditer(sql):
        kind = m.lastgroup
        if kind == "skip":
            continue
        text = m[0]
        if kind == "quoted":
            quote = text[-1]
            text = text[1:-1].replace(quote * 2, quote)
        out.append((kind, text, m.start(), m.end()))
    return out


def _body_start(sql: str) -> int | None:
    """Offset just past the AS that opens the view's query."""
    depth = 0
    for kind, text, _start, end in _tokens(sql):
        if kind == "other":
            depth += (text == "(") - (text == ")")
        elif kind == "word" and depth == 0 and text.upper() == "AS":
            return end
    return None


def _read_tables(conn: sqlite3.Connection, query: str) -> set[str]:
    seen: set[str] = set()

    def note(action, table, _column, database, _source):
        # A bare count(*) reads no column, and SQLite then reports no database.
        if action == sqlite3.SQLITE_READ and database in ("main", None):
            seen.add(table)
        return sqlite3.SQLITE_OK

    conn.set_authorizer(note)
    try:
        conn.execute(f"EXPLAIN {query}")
    finally:
        conn.set_authorizer(None)
    return seen


def live_view_ddl(conn: sqlite3.Connection, sql: str) -> str:
    """`sql` unchanged unless it creates a view; then the same view over live
    rows only. A view with an `id` also gets the `deleted_at` column every
    reader of a synced table expects, always NULL."""
    if not _CREATE_VIEW.match(sql) or (start := _body_start(sql)) is None:
        return sql
    head, body = sql[:start], sql[start:].strip().rstrip(";").rstrip()

    synced = {
        name.lower(): name
        for (name,) in conn.execute(
            "SELECT m.name FROM main.sqlite_master m JOIN pragma_table_info(m.name) c "
            "WHERE m.type = 'table' AND c.name = 'deleted_at'"
        )
    }
    already = {name.lower() for name in _LIVE.findall(body)}
    tokens = _tokens(_LIVE.sub("", body))
    for (_, schema, _, _), (_, dot, _, _), (_, table, _, _) in zip(tokens, tokens[1:], tokens[2:]):
        if schema.lower() == "main" and dot == "." and table.lower() in synced:
            raise ValueError(
                f"a view reads live rows only - write {table}, not main.{table} "
                "(restore a deleted row to see it in a view)"
            )

    # Tables behind another view are read too, but that view filters them.
    named = {text.lower() for kind, text, _, _ in tokens if kind in ("word", "quoted")}
    read = {t.lower() for t in _read_tables(conn, body)}
    live = sorted(synced[t] for t in (read & named & synced.keys()) - already)
    if live:
        # NOT MATERIALIZED: a table read twice keeps its indexes.
        ctes = ", ".join(
            f'"{t}" AS NOT MATERIALIZED (SELECT * FROM main."{t}" WHERE "deleted_at" IS NULL)'
            for t in live
        )
        first = _tokens(body)
        if first[0][1].upper() != "WITH":
            body = f"WITH {ctes} {body}"
        else:
            recursive = first[1][1].upper() == "RECURSIVE"
            at = first[1 if recursive else 0][3]
            body = f"{body[:at]} {ctes}, {body[at:].lstrip()}"

    explicit = _tokens(head)[-2][1] == ")"  # CREATE VIEW v(a, b) AS names its own columns
    cursor = conn.execute(f"SELECT * FROM (\n{body}\n) LIMIT 0")
    columns = {c[0].lower() for c in cursor.description}
    if not explicit and "id" in columns and "deleted_at" not in columns:
        body = f"SELECT v.*, NULL AS deleted_at FROM (\n{body}\n) AS v"
    return f"{head} {body}"
