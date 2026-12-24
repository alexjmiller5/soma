"""Planned writes keep before-images of only the rows they touch.

Copying a whole table under the write lock took minutes on a million-row
table and locked every other writer out. These tests pin the cost and the
validation semantics the copy used to provide.
"""

import sqlite3

import pytest

import soma
from soma import catalog


@pytest.fixture
def db(tmp_path, monkeypatch):
    monkeypatch.setenv("XDG_DATA_HOME", str(tmp_path / "isolated"))
    path = soma.init(tmp_path / "db.sqlite")
    soma.create_table(path, "items", ["name:text!", "status:select!(Open|Closed)", "fixed:text"])
    catalog.set_property(path, "items", "fixed", immutable=1)
    soma.insert_rows(
        path,
        "items",
        [{"id": str(i), "name": f"n{i}", "status": "Open", "fixed": "f"} for i in range(50)],
    )
    return path


def held(db, fn, **kwargs):
    """Run a write and report how many before-images it held at the end."""
    seen = {}

    def run(conn):
        fn(conn)
        seen["n"] = conn.execute("SELECT count(*) FROM temp._before_items").fetchone()[0]

    catalog.write(db, run, **kwargs)
    return seen["n"]


def history(db):
    return soma.execute_sql(db, "SELECT row_id,col,old,new FROM history WHERE tbl='items'")


def test_statement_update_holds_one_before_image(db):
    sql = "UPDATE items SET name='Changed' WHERE id='7'"
    assert held(db, lambda c: c.execute(sql), statement=sql) == 1
    assert history(db) == [{"row_id": "7", "col": "name", "old": "n7", "new": "Changed"}]


def test_insert_holds_no_before_image_and_is_validated(db):
    assert (
        held(
            db,
            lambda c: c.execute("INSERT INTO items(id,name,status) VALUES('new','N','Open')"),
            only={"items"},
        )
        == 0
    )
    with pytest.raises(catalog.ValidationError):
        soma.insert_rows(db, "items", [{"id": "bad", "name": "N", "status": "Bogus"}])
    assert soma.execute_sql(db, "SELECT count(*) n FROM items") == [{"n": 51}]
    assert history(db) == []


def test_untouched_rows_are_never_reported_changed(db):
    catalog.set_rule(
        db,
        "only-three",
        scope="table",
        tbl="items",
        kind="invariant",
        enforce=1,
        sql="SELECT id FROM changed WHERE id != '3'",
        text="Only row 3 may change",
    )
    soma.execute_sql(db, "UPDATE items SET status='Closed' WHERE id='3'")
    assert history(db) == [{"row_id": "3", "col": "status", "old": "Open", "new": "Closed"}]


def test_repeated_updates_diff_against_the_first_image(db):
    def run(conn):
        conn.execute("UPDATE items SET name='Middle' WHERE id='1'")
        conn.execute("UPDATE items SET name='Final' WHERE id='1'")

    catalog.write(db, run, only={"items"})
    assert history(db) == [{"row_id": "1", "col": "name", "old": "n1", "new": "Final"}]


def test_row_inserted_then_updated_is_still_an_insert(db):
    def run(conn):
        conn.execute("INSERT INTO items(id,name,status,fixed) VALUES('new','N','Open','a')")
        conn.execute("UPDATE items SET fixed='b' WHERE id='new'")

    catalog.write(db, run, only={"items"})
    assert soma.execute_sql(db, "SELECT fixed FROM items WHERE id='new'") == [{"fixed": "b"}]
    assert history(db) == []


def test_replace_is_checked_against_the_row_it_replaced(db):
    with pytest.raises(catalog.ValidationError):
        soma.execute_sql(
            db, "INSERT OR REPLACE INTO items(id,name,status,fixed) VALUES('2','n2','Open','x')"
        )
    assert soma.execute_sql(db, "SELECT fixed FROM items WHERE id='2'") == [{"fixed": "f"}]


def test_repeated_replace_diffs_against_the_first_image(db):
    replace = "INSERT OR REPLACE INTO items(id,name,status,fixed) VALUES('2','{}','Open','f')"

    def run(conn):
        conn.execute(replace.format("Middle"))
        conn.execute(replace.format("Final"))

    catalog.write(db, run, only={"items"})
    assert [h for h in history(db) if h["col"] == "name"] == [
        {"row_id": "2", "col": "name", "old": "n2", "new": "Final"}
    ]


def test_upsert_update_is_checked_against_the_stored_row(db):
    upsert = (
        "INSERT INTO items(id,name,status) VALUES('2','n2','Open') ON CONFLICT(id) DO UPDATE SET {}"
    )
    with pytest.raises(catalog.ValidationError):
        soma.execute_sql(db, upsert.format("fixed='x'"))
    soma.execute_sql(db, upsert.format("name='Upserted'"))
    assert history(db) == [{"row_id": "2", "col": "name", "old": "n2", "new": "Upserted"}]


def test_delete_then_reinsert_is_checked_against_the_deleted_row(db):
    def run(conn):
        conn.execute("DELETE FROM items WHERE id='2'")
        conn.execute("INSERT INTO items(id,name,status,fixed) VALUES('2','n2','Open','x')")

    with pytest.raises(catalog.ValidationError):
        catalog.write(db, run, only={"items"})
    assert soma.execute_sql(db, "SELECT fixed FROM items WHERE id='2'") == [{"fixed": "f"}]


def test_insert_below_the_highest_rowid_is_validated(db):
    with pytest.raises(catalog.ValidationError):
        soma.execute_sql(db, "INSERT INTO items(rowid,id,name,status) VALUES(-5,'low','N','Bogus')")
    assert soma.execute_sql(db, "SELECT count(*) n FROM items") == [{"n": 50}]


def test_changed_id_is_validated(db):
    with pytest.raises(catalog.ValidationError):
        soma.execute_sql(db, "UPDATE items SET id='moved', status='Bogus' WHERE id='4'")
    assert soma.execute_sql(db, "SELECT count(*) n FROM items WHERE id='4'") == [{"n": 1}]


def test_hard_delete_on_a_deleted_table_is_refused(db):
    catalog.delete_table(db, "items")
    with pytest.raises(catalog.ValidationError):
        soma.execute_sql(db, "DELETE FROM items WHERE id='5'")
    assert soma.execute_sql(db, "SELECT count(*) n FROM items") == [{"n": 50}]


def test_paired_references_mirror_only_touched_rows(db):
    soma.create_table(db, "boxes", ["label:text"])
    soma.create_table(db, "things", ["box:ref"])
    catalog.set_property(db, "things", "box", type="ref", ref_table="boxes")
    catalog.pair(db, "things", "box", "boxes", "items")
    soma.insert_rows(db, "boxes", [{"id": "b1"}, {"id": "b2"}])
    soma.insert_rows(db, "things", [{"id": "t1", "box": "b1"}, {"id": "t2", "box": "b1"}])
    soma.execute_sql(db, "UPDATE things SET box='b2' WHERE id='t2'")
    assert soma.execute_sql(db, "SELECT id, items FROM boxes ORDER BY id") == [
        {"id": "b1", "items": '["t1"]'},
        {"id": "b2", "items": '["t2"]'},
    ]
    # A link nobody touched is left as stored, even where its pair disagrees.
    with sqlite3.connect(db) as raw:
        raw.execute("UPDATE boxes SET items='[]' WHERE id='b1'")
    soma.execute_sql(db, "UPDATE things SET box='b1' WHERE id='t2'")
    assert soma.execute_sql(db, "SELECT items FROM boxes WHERE id='b1'") == [{"items": '["t2"]'}]


def test_undeclared_callback_still_copies_the_table(db):
    assert held(db, lambda c: c.execute("UPDATE items SET name='Any' WHERE id='7'")) == 50
