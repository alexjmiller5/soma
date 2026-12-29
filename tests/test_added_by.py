"""`added_by`: which app or machine added a row. Set once, on insert."""

import sqlite3

import pytest

from soma import LocalHub, add_added_by, catalog, create_table, execute_sql, init, insert_rows, sync
from soma.catalog import ValidationError


@pytest.fixture()
def db(tmp_path, monkeypatch):
    monkeypatch.setattr(catalog, "ADDED_BY", "this-machine")
    path = tmp_path / "soma.db"
    create_table(path, "people", ["name:text"])
    return path


def rows(path):
    return {r["id"]: r["added_by"] for r in execute_sql(path, "SELECT id, added_by FROM people")}


def test_every_insert_form_is_stamped_without_moving_the_revision(db):
    stamp = "2020-01-01T00:00:00.000Z"
    insert_rows(db, "people", [{"id": "a", "name": "A", "updated_at": stamp}])
    execute_sql(db, f"INSERT INTO people (id, name, updated_at) VALUES ('b', 'B', '{stamp}')")
    insert_rows(db, "people", [{"id": "c", "name": "C", "added_by": "Importer"}])
    assert rows(db) == {"a": "this-machine", "b": "this-machine", "c": "Importer"}
    revisions = execute_sql(db, "SELECT updated_at u FROM people WHERE id IN ('a', 'b')")
    assert {r["u"] for r in revisions} == {stamp}
    assert execute_sql(db, "SELECT * FROM history") == []


def test_an_edit_keeps_it_and_cannot_change_it(db, monkeypatch):
    insert_rows(db, "people", [{"id": "a", "name": "A"}])
    monkeypatch.setattr(catalog, "ADDED_BY", "another-machine")
    execute_sql(db, "UPDATE people SET name = 'B'")
    execute_sql(db, "INSERT OR REPLACE INTO people (id, name) VALUES ('a', 'C')")
    execute_sql(
        db,
        "INSERT INTO people (id, name) VALUES ('a', 'D') "
        "ON CONFLICT(id) DO UPDATE SET name = excluded.name",
    )
    assert rows(db) == {"a": "this-machine"}
    with pytest.raises(ValidationError):
        execute_sql(db, "UPDATE people SET added_by = 'me'")


def test_a_row_from_before_the_column_stays_blank_when_edited(db):
    insert_rows(db, "people", [{"id": "old", "name": "A"}])
    with sqlite3.connect(db) as conn:
        conn.execute("UPDATE people SET added_by = NULL")
    execute_sql(db, "UPDATE people SET name = 'B'")
    execute_sql(db, "INSERT OR REPLACE INTO people (id, name) VALUES ('old', 'C')")
    assert rows(db) == {"old": None}


def test_a_table_without_the_column_or_with_its_own_is_left_alone(db):
    execute_sql(db, "ALTER TABLE people DROP COLUMN added_by")
    insert_rows(db, "people", [{"id": "a", "name": "A"}])
    execute_sql(db, 'ALTER TABLE people ADD COLUMN "added_by" TEXT')
    catalog.set_property(db, "people", "added_by", type="text")
    insert_rows(db, "people", [{"id": "b", "name": "B"}])
    execute_sql(db, "UPDATE people SET added_by = 'mine' WHERE id = 'b'")
    assert rows(db) == {"a": None, "b": "mine"}


def test_it_syncs_and_the_hub_never_lets_an_edit_change_it(db, tmp_path):
    hub = LocalHub(tmp_path / "hub.db")
    insert_rows(db, "people", [{"id": "a", "name": "A"}])
    sync(db, hub)
    other = tmp_path / "other.db"
    init(other)
    sync(other, hub)
    assert rows(other) == {"a": "this-machine"}
    hub.rows_push(
        "people",
        ["id", "name", "added_by", "updated_at"],
        [{"id": "a", "name": "B", "added_by": None, "updated_at": "2099-01-01T00:00:00.000Z"}],
    )
    assert rows(hub.path) == {"a": "this-machine"}


def test_a_table_clients_recognize_by_its_exact_shape_gains_nothing(db):
    create_table(db, "views", ["name:text!", "tbl:ref!", "definition:json!"])
    columns = {r["name"] for r in execute_sql(db, "PRAGMA table_info(views)")}
    assert "added_by" not in columns and "hub_at" in columns


def test_older_tables_gain_the_column_once_and_everywhere(db, tmp_path):
    create_table(db, "views", ["name:text!", "tbl:ref!", "definition:json!"])
    create_table(db, "places", ["name:text"])
    for table in ("people", "places"):
        execute_sql(db, f"ALTER TABLE {table} DROP COLUMN added_by")
    insert_rows(db, "people", [{"id": "old", "name": "A"}])
    hub = LocalHub(tmp_path / "hub.db")
    sync(db, hub)
    with pytest.raises(ValueError, match="no such table"):
        add_added_by(db, ["nope"])
    assert add_added_by(db, ["people"]) == ["people"]
    assert add_added_by(db) == ["places"]
    assert add_added_by(db) == []
    insert_rows(db, "people", [{"id": "new", "name": "B"}])
    sync(db, hub)
    assert rows(hub.path) == {"old": None, "new": "this-machine"}
