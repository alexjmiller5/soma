"""Column definitions live in `catalog_columns`.

Databases, schema logs and backups made earlier name the table
`catalog_properties`. Each database adopts the current name once, on first
open. Only the hub logs the rename, so replicas may upgrade in any order.
Mirrors core/src/columns-table.ts.
"""

import re
import sqlite3

OLD = "catalog_properties"
NEW = "catalog_columns"


def _has(conn: sqlite3.Connection, name: str) -> bool:
    sql = "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?"
    return conn.execute(sql, (name,)).fetchone() is not None


def pending(conn: sqlite3.Connection) -> bool:
    return _has(conn, OLD)


def adopt(conn: sqlite3.Connection) -> None:
    """Rename the table and everything that names it. Commits its own transaction."""
    from soma import _trigger_ddl, changes

    conn.execute("BEGIN IMMEDIATE")
    try:
        if _has(conn, OLD) and _has(conn, NEW):
            # An older version recreated it, empty of what it could no longer see.
            conn.execute(f"DROP TABLE {OLD}")
            changes.ensure(conn)
            conn.execute("DELETE FROM _sync_dirty WHERE tbl=?", (OLD,))
        elif _has(conn, OLD):  # another process may have won
            # A copy, not ALTER TABLE RENAME: that re-parses every view, and SQLite
            # refuses it on deeply nested ones.
            sql = conn.execute("SELECT sql FROM sqlite_master WHERE name=?", (OLD,)).fetchone()[0]
            conn.execute(sql.replace(OLD, NEW))
            conn.execute(f"INSERT INTO {NEW} SELECT * FROM {OLD}")
            conn.execute(f"DROP TABLE {OLD}")
            conn.execute(
                f"UPDATE {NEW} SET id=replace(id,'{OLD}.','{NEW}.'),tbl='{NEW}' WHERE tbl='{OLD}'"
            )
            # Without a new timestamp: every database makes this change itself, and a
            # stale replica must not outrank newer definitions on the hub.
            for table, col in (
                (NEW, "options_sql"),
                ("catalog_rules", "sql"),
                ("catalog_rules", "tbl"),
            ):
                if _has(conn, table):
                    conn.execute(f"DROP TRIGGER IF EXISTS {table}_updated_at")
                    conn.execute(
                        f"UPDATE {table} SET {col}=replace({col},'{OLD}','{NEW}') WHERE {col} LIKE '%{OLD}%'"
                    )
                    conn.execute(_trigger_ddl(table))
            changes.rename(conn, OLD, NEW)
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise


def current_ddl(conn: sqlite3.Connection, ddl: str) -> str:
    """A logged statement as this database must run it: under the current name once adopted."""
    if OLD not in ddl or _has(conn, OLD) or not _has(conn, NEW):
        return ddl
    if re.match(r"\s*DROP\s+TABLE\b", ddl, re.IGNORECASE):
        return "SELECT 1"
    return ddl.replace(OLD, NEW)
