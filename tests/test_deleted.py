"""Deleted tables and columns: hidden and closed to writes, kept in full, restorable."""

import pytest

from soma import LocalHub, connect, create_table, execute_sql, init, insert_rows, main, sync
from soma.catalog import (
    ValidationError,
    delete_property,
    delete_table,
    doc,
    properties,
    set_property,
    set_table,
    validate_push,
)


@pytest.fixture()
def db(tmp_path):
    path = init(tmp_path / "soma.db")
    create_table(path, "widgets", ["name:text", "legacy:text"])
    insert_rows(path, "widgets", [{"id": "w1", "name": "A", "legacy": "kept"}])
    return path


@pytest.fixture()
def cli(db, monkeypatch, capsys):
    monkeypatch.setenv("SOMA_DATA_DIR", str(db.parent))

    def run(*argv):
        main(list(argv))
        return capsys.readouterr().out

    return run


def rules(excinfo):
    return [(v.tbl, v.rule) for v in excinfo.value.violations]


def flag(db, table):
    return execute_sql(db, f"SELECT deprecated FROM catalog_tables WHERE id = '{table}'")


def test_a_deleted_column_refuses_writes_until_restored(db, cli):
    cli("column", "delete", "widgets.legacy")
    with connect(db) as conn:
        assert next(p for p in properties(conn, "widgets") if p["col"] == "legacy")["deprecated"]
        assert "**deleted**" in doc(conn, "widgets")
    with pytest.raises(ValidationError, match="soma column restore widgets.legacy") as e:
        execute_sql(db, "UPDATE widgets SET legacy = 'x'")
    assert [v.rule for v in e.value.violations] == ["deprecated"]
    assert "is deleted" in str(e.value)
    execute_sql(db, "UPDATE widgets SET name = 'B'")  # the rest of the row stays writable
    cli("column", "restore", "widgets.legacy")
    execute_sql(db, "UPDATE widgets SET legacy = 'x'")
    with connect(db) as conn:
        assert "deleted" not in doc(conn, "widgets")
    # the stored flag and its option are the same switch
    cli("column", "set", "widgets.legacy", "--deprecated", "1")
    with pytest.raises(ValidationError):
        execute_sql(db, "UPDATE widgets SET legacy = 'y'")


def test_property_delete_refuses_a_column_the_table_lacks(db, capsys, monkeypatch):
    with pytest.raises(ValueError, match="no column"):
        delete_property(db, "widgets", "nope")
    monkeypatch.setenv("SOMA_DATA_DIR", str(db.parent))
    assert main(["column", "delete", "widgets.nope"]) == 1
    assert "no column" in capsys.readouterr().err


def test_a_deleted_table_refuses_every_row_write_and_keeps_everything(db, cli):
    before = execute_sql(db, "SELECT * FROM widgets")
    cli("table", "delete", "widgets")
    assert flag(db, "widgets") == [{"deprecated": 1}]
    writes = [
        lambda: insert_rows(db, "widgets", [{"id": "w2", "name": "B"}]),
        lambda: execute_sql(db, "INSERT INTO widgets (id, name) VALUES ('w3', 'C')"),
        lambda: execute_sql(db, "UPDATE widgets SET name = 'Z' WHERE id = 'w1'"),
        lambda: execute_sql(db, "UPDATE widgets SET deleted_at = updated_at WHERE id = 'w1'"),
        lambda: execute_sql(db, "DELETE FROM widgets WHERE id = 'w1'"),
    ]
    for write in writes:
        with pytest.raises(ValidationError, match="soma table restore widgets") as e:
            write()
        assert rules(e) == [("widgets", "table-deleted")]
    assert execute_sql(db, "SELECT * FROM widgets") == before  # reads work, rows untouched
    assert execute_sql(db, "PRAGMA table_info(widgets)")
    with connect(db) as conn:
        text = doc(conn, "widgets")
    assert "### widgets (deleted)" in text and "| name |" in text
    cli("table", "restore", "widgets")
    assert flag(db, "widgets") == [{"deprecated": 0}]
    for write in writes[:3]:
        write()
    with connect(db) as conn:
        assert "(deleted)" not in doc(conn, "widgets")


def test_a_write_to_another_table_is_unaffected(db, cli):
    create_table(db, "items", ["name:text", "widget:ref"])
    set_property(db, "items", "widget", ref_table="widgets")
    cli("table", "delete", "widgets")
    # a reference to a row of a deleted table still validates
    insert_rows(db, "items", [{"id": "i1", "name": "I", "widget": "w1"}])
    with pytest.raises(ValidationError) as e:
        insert_rows(db, "items", [{"id": "i2", "widget": "missing"}])
    assert [v.rule for v in e.value.violations] == ["ref"]


def test_engine_and_system_tables_cannot_be_deleted(db):
    create_table(db, "ledger", ["name:text"])
    set_table(db, "ledger", kind="system")
    for name in (
        "catalog_tables",
        "catalog_properties",
        "history",
        "provenance",
        "_schema_log",
        "ledger",
    ):
        with pytest.raises(ValueError, match="cannot be deleted"):
            delete_table(db, name)
    with pytest.raises(ValueError, match="no table"):
        delete_table(db, "nope")
    assert flag(db, "ledger") == [{"deprecated": None}]


def test_an_older_replica_gains_the_flag_column_as_logged_ddl(db):
    with connect(db) as conn:
        conn.execute("ALTER TABLE catalog_tables DROP COLUMN deprecated")
        conn.execute("DELETE FROM _schema_log WHERE ddl LIKE '%catalog_tables%deprecated%'")
    set_table(db, "widgets", purpose="p")  # any catalog op upgrades the replica
    assert flag(db, "widgets") == [{"deprecated": None}]
    assert execute_sql(
        db,
        "SELECT count(*) AS n FROM _schema_log WHERE ddl LIKE 'ALTER TABLE%catalog_tables%deprecated%'",
    ) == [{"n": 1}]


def test_the_hub_refuses_pushes_and_sync_still_carries_the_table(db, cli, tmp_path):
    hub = LocalHub(tmp_path / "hub.db")
    other = init(tmp_path / "other" / "soma.db")
    sync(db, hub)
    sync(other, hub)
    execute_sql(other, "UPDATE widgets SET name = 'late' WHERE id = 'w1'")  # not yet pushed
    cli("table", "delete", "widgets")
    sync(db, hub)
    for row in (
        {"id": "w1", "name": "X"},
        {"id": "w1", "deleted_at": "2999-01-01T00:00:00.000Z"},
        {"id": "new", "name": "N"},
    ):
        with connect(hub.path) as conn:
            accepted, rejected = validate_push(
                conn, "widgets", [{**row, "updated_at": "2999-01-01T00:00:00.000Z"}]
            )
        assert accepted == [] and [r["rule"] for r in rejected] == ["table-deleted"]
        assert "soma table restore widgets" in rejected[0]["message"]
    # the edit made before the delete still lands, so no replica's queue sticks
    assert sync(other, hub)["rejected"] == []
    assert flag(other, "widgets") == [{"deprecated": 1}]
    with pytest.raises(ValidationError):
        execute_sql(other, "UPDATE widgets SET name = 'again'")
    # a fresh replica still receives the table and its rows
    fresh = init(tmp_path / "fresh" / "soma.db")
    sync(fresh, hub)
    assert execute_sql(fresh, "SELECT id, name, legacy FROM widgets") == [
        {"id": "w1", "name": "late", "legacy": "kept"}
    ]
    cli("table", "restore", "widgets")
    sync(db, hub)
    assert sync(other, hub)["rejected"] == []
    assert hub.rows_pull("widgets", ["id", "name"], "") == [{"id": "w1", "name": "late"}]


def test_a_deleted_table_stays_deleted_through_a_rename(db, cli):
    cli("table", "delete", "widgets")
    cli("table", "rename", "widgets", "gadgets")
    with pytest.raises(ValidationError, match="soma table restore gadgets"):
        execute_sql(db, "UPDATE gadgets SET name = 'Z'")
    cli("table", "restore", "gadgets")
    execute_sql(db, "UPDATE gadgets SET name = 'Z'")


def test_property_still_works_as_the_earlier_name_for_column(db, cli):
    cli("property", "delete", "widgets.legacy")
    with pytest.raises(ValidationError, match="soma column restore widgets.legacy"):
        execute_sql(db, "UPDATE widgets SET legacy = 'changed'")
    cli("property", "restore", "widgets.legacy")
    assert cli("property", "list", "widgets") == cli("column", "list", "widgets")


def test_column_set_never_adds_a_physical_column(db, cli):
    cli("column", "set", "widgets.extra", "--type", "text", "--description", "Extra.")
    assert "extra" not in execute_sql(db, "SELECT * FROM widgets")[0]
    cli("column", "add", "widgets.more", "--type", "text", "--description", "More.")
    assert "more" in execute_sql(db, "SELECT * FROM widgets")[0]


def test_a_deleted_table_with_no_cataloged_column_still_refuses_writes(db, cli):
    cli("column", "rm", "widgets.name")
    cli("column", "rm", "widgets.legacy")
    cli("table", "delete", "widgets")
    with pytest.raises(ValidationError, match="soma table restore widgets"):
        execute_sql(db, "UPDATE widgets SET name = 'Z'")


def test_a_write_made_before_its_table_was_deleted_still_lands(db):
    delete_table(db, "widgets")
    with connect(db) as conn:
        cut = conn.execute("SELECT updated_at FROM catalog_tables WHERE id='widgets'").fetchone()[0]
        early = {"id": "w2", "name": "B", "updated_at": "2000-01-01T00:00:00.000Z"}
        late = {"id": "w3", "name": "C", "updated_at": "2999-01-01T00:00:00.000Z"}
        accepted, rejected = validate_push(conn, "widgets", [early, late])
    assert cut and [r["id"] for r in accepted] == ["w2"]
    assert [(r["id"], r["rule"]) for r in rejected] == [("w3", "table-deleted")]
