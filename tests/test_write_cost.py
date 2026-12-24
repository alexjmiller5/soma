"""A write costs what it touches, not the size of its table, and the validation,
history and before/changed contexts it produces do not depend on how the prior
rows were captured."""

import sqlite3
import time

import pytest

import soma
from soma import catalog


@pytest.fixture
def db(tmp_path):
    path = soma.init(tmp_path / "db.sqlite")
    soma.create_table(path, "items", ["name:text!", "status:select!(Open|Closed)", "fixed:text"])
    catalog.set_property(path, "items", "fixed", immutable=1)
    catalog.set_rule(
        path,
        "no-reopen",
        scope="table",
        tbl="items",
        kind="invariant",
        enforce=1,
        sql="SELECT c.id FROM changed c JOIN before b ON b.id = c.id "
        "WHERE b.status = 'Closed' AND c.status = 'Open'",
        text="A closed item stays closed.",
    )
    soma.insert_rows(
        path,
        "items",
        [
            {"id": "a", "name": "A", "status": "Open", "fixed": "fa"},
            {"id": "b", "name": "B", "status": "Open", "fixed": "fb"},
            {"id": "c", "name": "C", "status": "Closed", "fixed": "fc"},
        ],
    )
    return path


def history(db):
    return [
        (r["row_id"], r["col"], r["old"], r["new"])
        for r in soma.execute_sql(
            db, "SELECT row_id, col, old, new FROM history WHERE tbl = 'items' ORDER BY rowid"
        )
    ]


def names(db):
    return {r["id"]: r["name"] for r in soma.execute_sql(db, "SELECT id, name FROM items")}


def test_update_logs_only_the_cells_that_changed(db):
    soma.execute_sql(db, "UPDATE items SET name = CASE id WHEN 'a' THEN 'A2' ELSE name END")
    assert history(db) == [("a", "name", "A", "A2")]


def test_noop_update_and_insert_and_delete_leave_no_history(db):
    soma.execute_sql(db, "UPDATE items SET name = name")
    soma.execute_sql(db, "INSERT INTO items (id, name, status) VALUES ('d', 'D', 'Open')")
    soma.execute_sql(db, "DELETE FROM items WHERE id = 'b'")
    assert history(db) == []
    assert names(db) == {"a": "A", "c": "C", "d": "D"}


def test_insert_is_validated_without_a_prior_row(db):
    with pytest.raises(catalog.ValidationError):
        soma.execute_sql(db, "INSERT INTO items (id, name, status) VALUES ('d', 'D', 'Nope')")
    assert "d" not in names(db)
    # the transition rule joins `before`: a new closed-then-open row has none
    soma.execute_sql(db, "INSERT INTO items (id, name, status) VALUES ('d', 'D', 'Open')")


def test_replace_of_an_existing_row_is_judged_against_the_row_it_replaced(db):
    soma.execute_sql(
        db,
        "INSERT OR REPLACE INTO items (id, name, status, fixed) VALUES ('a', 'A2', 'Open', 'fa')",
    )
    assert ("a", "name", "A", "A2") in history(db)
    with pytest.raises(catalog.ValidationError):  # immutable needs the replaced row
        soma.execute_sql(
            db,
            "REPLACE INTO items (id, name, status, fixed) VALUES ('b', 'B', 'Open', 'changed')",
        )
    with pytest.raises(catalog.ValidationError, match="stays closed"):
        soma.execute_sql(
            db,
            "INSERT OR REPLACE INTO items (id, name, status, fixed) VALUES ('c', 'C', 'Open', 'fc')",
        )
    assert names(db) == {"a": "A2", "b": "B", "c": "C"}


def test_upsert_logs_the_update_it_became(db):
    soma.execute_sql(
        db,
        "INSERT INTO items (id, name, status) VALUES ('a', 'A2', 'Open') "
        "ON CONFLICT (id) DO UPDATE SET name = excluded.name",
    )
    assert history(db) == [("a", "name", "A", "A2")]


def test_update_or_replace_onto_another_id_is_judged_against_that_id(db):
    # the row that takes id 'b' is an edit of the stored 'b', whose fixed cell cannot change
    with pytest.raises(catalog.ValidationError, match="fixed"):
        soma.execute_sql(db, "UPDATE OR REPLACE items SET id = 'b' WHERE id = 'a'")
    assert names(db) == {"a": "A", "b": "B", "c": "C"}


def test_update_or_replace_cannot_smuggle_an_immutable_change(db):
    with pytest.raises(catalog.ValidationError):
        soma.execute_sql(db, "UPDATE OR REPLACE items SET id = 'b', status = 'Open' WHERE id = 'a'")
    assert names(db) == {"a": "A", "b": "B", "c": "C"}


def test_prior_state_is_the_transaction_start_not_the_previous_statement(db):
    def twice(conn):
        conn.execute("UPDATE items SET status = 'Closed', name = 'mid' WHERE id = 'a'")
        conn.execute("UPDATE OR FAIL items SET status = 'Open', name = 'end' WHERE id = 'a'")

    catalog.write(db, twice)  # Open -> Closed -> Open is Open -> Open
    assert history(db) == [("a", "name", "A", "end")]

    def reopen(conn):
        conn.execute("UPDATE items SET name = 'mid' WHERE id = 'c'")
        conn.execute("UPDATE items SET status = 'Open' WHERE id = 'c'")

    with pytest.raises(catalog.ValidationError, match="stays closed"):
        catalog.write(db, reopen)


def test_delete_and_reinsert_in_one_write_is_an_edit_of_that_id(db):
    def swap(conn):
        conn.execute("DELETE FROM items WHERE id = 'a'")
        conn.execute("INSERT INTO items (id, name, status, fixed) VALUES ('a', 'A2', 'Open', 'fa')")
        conn.execute("UPDATE items SET name = 'A3' WHERE id = 'a'")

    catalog.write(db, swap)
    assert ("a", "name", "A", "A3") in history(db)


def test_moved_rowid_keeps_its_prior_row(db):
    soma.execute_sql(db, "UPDATE items SET rowid = rowid + 1000, name = 'A2' WHERE id = 'a'")
    assert ("a", "name", "A", "A2") in history(db)

    def move_then_edit(conn):
        conn.execute("UPDATE items SET rowid = rowid + 1000 WHERE id = 'b'")
        conn.execute("UPDATE items SET name = 'B2' WHERE id = 'b'")
        conn.execute("UPDATE items SET name = 'B3' WHERE id = 'b'")

    catalog.write(db, move_then_edit)
    assert [h for h in history(db) if h[0] == "b"] == [("b", "name", "B", "B3")]


def test_changed_id_is_a_new_row(db):
    soma.execute_sql(db, "UPDATE items SET id = 'z', name = 'Z' WHERE id = 'a'")
    assert history(db) == []
    assert names(db) == {"z": "Z", "b": "B", "c": "C"}


def test_violation_rolls_back_every_statement_of_the_write(db):
    def run(conn):
        conn.execute("UPDATE items SET name = 'A2' WHERE id = 'a'")
        conn.execute("DELETE FROM items WHERE id = 'b'")
        conn.execute("UPDATE items SET status = 'Open' WHERE id = 'c'")

    with pytest.raises(catalog.ValidationError, match="stays closed"):
        catalog.write(db, run)
    assert names(db) == {"a": "A", "b": "B", "c": "C"}
    assert history(db) == []


def test_trigger_writes_to_another_table_log_their_own_history(db):
    soma.create_table(db, "logs", ["note:text"])
    soma.insert_rows(db, "logs", [{"id": "l", "note": "old"}])
    soma.execute_sql(
        db,
        "CREATE TRIGGER touch_log AFTER UPDATE OF name ON items "
        "BEGIN UPDATE logs SET note = NEW.name WHERE id = 'l'; END",
    )
    soma.execute_sql(db, "UPDATE items SET name = 'A2' WHERE id = 'a'")
    assert soma.execute_sql(db, "SELECT tbl, row_id, col, old, new FROM history ORDER BY tbl") == [
        {"tbl": "items", "row_id": "a", "col": "name", "old": "A", "new": "A2"},
        {"tbl": "logs", "row_id": "l", "col": "note", "old": "old", "new": "A2"},
    ]


def test_hard_delete_in_a_deleted_table_is_refused(db):
    catalog.delete_table(db, "items")
    with pytest.raises(catalog.ValidationError):
        soma.execute_sql(db, "DELETE FROM items WHERE id = 'a'")
    assert "a" in names(db)


def test_schema_change_inside_a_plain_write_keeps_the_diff(db):
    def run(conn):
        conn.execute("ALTER TABLE items ADD COLUMN extra TEXT")
        conn.execute("UPDATE items SET extra = 'x', name = 'A2' WHERE id = 'a'")

    catalog.write(db, run)
    assert history(db) == [("a", "name", "A", "A2")]


def _fill(path, table, rows):
    with sqlite3.connect(path) as conn:
        conn.execute(
            f"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < {rows}) "
            f"INSERT INTO {table} (id, body) SELECT 'r' || i, hex(randomblob(50)) FROM n"
        )


def _cost(path, table):
    best = float("inf")
    for i in range(3):
        start = time.perf_counter()
        soma.execute_sql(path, f"UPDATE {table} SET body = 'edit {i}' WHERE id = 'r7'")
        best = min(best, time.perf_counter() - start)
    return best


def test_single_row_update_cost_does_not_scale_with_table_size(tmp_path):
    path = soma.init(tmp_path / "db.sqlite")
    soma.create_table(path, "small", ["body:text"])
    soma.create_table(path, "large", ["body:text"])
    _fill(path, "small", 3_000)
    _fill(path, "large", 90_000)
    small, large = _cost(path, "small"), _cost(path, "large")
    print(f"single-row update: 3k rows {small * 1000:.1f} ms, 90k rows {large * 1000:.1f} ms")
    # 30x the rows of ~100 bytes: a per-write table copy costs ~30x, a scoped write ~1x
    assert large < small * 5 + 0.05
    assert soma.execute_sql(
        path, "SELECT old, new FROM history WHERE tbl = 'large' ORDER BY rowid DESC LIMIT 1"
    ) == [{"old": "edit 1", "new": "edit 2"}]
