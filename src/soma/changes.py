"""Local dirty-row receipts, independent of a row's conflict timestamp.

Only supported local writers install these connection-local triggers. Pulls
and hub writes do not, so remote arrivals never become local edits. This is
a bounded set. Opted-in tables retain the first pre-edit image until receipt.
"""

import re
import sqlite3


def ensure(conn: sqlite3.Connection) -> None:
    conn.execute(
        "CREATE TABLE IF NOT EXISTS _sync_dirty ("
        "seq INTEGER PRIMARY KEY AUTOINCREMENT, tbl TEXT NOT NULL, "
        "row_id TEXT NOT NULL, UNIQUE(tbl,row_id))"
    )
    # The last round's hub rejections, for agents to inspect (`soma sql`).
    conn.execute(
        "CREATE TABLE IF NOT EXISTS _sync_rejected (tbl TEXT NOT NULL, row_id TEXT NOT NULL, "
        "rule TEXT, col TEXT, message TEXT, PRIMARY KEY(tbl,row_id))"
    )


def enabled(conn):
    return {
        r[0] for r in conn.execute("SELECT substr(key,7) FROM _sync_state WHERE key GLOB 'merge:*'")
    }


def enable_merge(path, table):
    from soma import connect, qi

    with connect(path) as conn:
        conn.execute("BEGIN IMMEDIATE")
        ensure(conn)
        cols = {r[1] for r in conn.execute(f"PRAGMA table_info({qi(table)})")}
        if (
            table.startswith(("_", "catalog_"))
            or table in {"history", "provenance", "purges"}
            or not {"id", "updated_at", "deleted_at", "hub_at"} <= cols
        ):
            raise ValueError("expected an ordinary sync table")
        if table in enabled(conn):
            return
        if conn.execute("SELECT 1 FROM _sync_dirty WHERE tbl=?", (table,)).fetchone():
            raise ValueError("sync pending changes before enabling field merge")
        if not any(r[1] == "base" for r in conn.execute("PRAGMA table_info(_sync_dirty)")):
            conn.execute("ALTER TABLE _sync_dirty ADD COLUMN base TEXT")
        conn.execute("INSERT INTO _sync_state(key,value) VALUES (?, '1')", ("merge:" + table,))


def track(conn: sqlite3.Connection) -> None:
    from soma import qi

    ensure(conn)
    merge = enabled(conn)
    tables = [
        r[0]
        for r in conn.execute(
            "SELECT name FROM pragma_table_list WHERE schema='main' AND type='table'"
        )
        if not r[0].startswith(("_", "sqlite_"))
    ]
    for table in tables:
        cols = [
            r[0] for r in conn.execute("SELECT name FROM pragma_table_info(?, 'main')", (table,))
        ]
        if not {"id", "updated_at"} <= set(cols):
            continue
        if table in merge:
            fields = ", ".join(f"'{c}',OLD.{qi(c)}" for c in cols)
            conn.execute(
                f"CREATE TEMP TRIGGER {qi('_merge_' + table)} BEFORE UPDATE ON main.{qi(table)} "
                f"BEGIN INSERT INTO _sync_dirty(tbl,row_id,base) VALUES ('{table}',OLD.id,json_object({fields})) "
                "ON CONFLICT(tbl,row_id) DO NOTHING; END"
            )
        for event in ("INSERT", "UPDATE"):
            # Identifiers have already passed qi's restricted alphabet.
            conn.execute(
                f"CREATE TEMP TRIGGER {qi(f'_sync_dirty_{table}_{event}')} "
                f"AFTER {event} ON main.{qi(table)} "
                "BEGIN INSERT INTO _sync_dirty(tbl,row_id) "
                f"VALUES ('{table}',NEW.id) ON CONFLICT(tbl,row_id) "
                "DO UPDATE SET seq=excluded.seq; END"
            )


def rename(conn: sqlite3.Connection, old: str, new: str) -> None:
    ensure(conn)
    if old == new:
        return
    # A dropped table can leave receipts under the reused name. Merge those
    # identities with a fresh generation so any in-flight old receipt is stale.
    if old in enabled(conn):
        conn.execute("UPDATE _sync_state SET key=? WHERE key=?", ("merge:" + new, "merge:" + old))
        conn.execute("UPDATE _sync_dirty SET tbl=? WHERE tbl=?", (new, old))
        return
    conn.execute(
        "INSERT INTO _sync_dirty(tbl,row_id) SELECT ?,row_id FROM _sync_dirty WHERE tbl=? "
        "ON CONFLICT(tbl,row_id) DO UPDATE SET seq=excluded.seq",
        (new, old),
    )
    conn.execute("DELETE FROM _sync_dirty WHERE tbl=?", (old,))


def replay_rename(conn: sqlite3.Connection, ddl: str) -> None:
    # Called only after SQLite accepts the DDL (or its idempotent replay).
    # Synced identifiers use the same restricted alphabet as qi().
    ident = r'["`\[]?([A-Za-z_][A-Za-z0-9_]*)["`\]]?'
    match = re.fullmatch(
        rf"\s*ALTER\s+TABLE\s+{ident}\s+RENAME\s+TO\s+{ident}\s*;?\s*", ddl, re.IGNORECASE
    )
    if match:
        rename(conn, *match.groups())
