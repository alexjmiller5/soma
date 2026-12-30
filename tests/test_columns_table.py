"""A database made before `catalog_columns` adopts that name once, on open."""

import sqlite3

import pytest

from soma import (
    LocalHub,
    _trigger_ddl,
    catalog,
    columns_table,
    create_table,
    execute_sql,
    init,
    insert_rows,
    sync,
)


def age(path):
    """Put the database back in its earlier shape."""
    with sqlite3.connect(path) as conn:
        conn.executescript(
            _trigger_ddl("catalog_rules").join(
                [
                    "DROP TRIGGER catalog_rules_updated_at;UPDATE catalog_rules SET sql=replace(sql,'catalog_columns','catalog_properties'), tbl=replace(tbl,'catalog_columns','catalog_properties');",
                    ";",
                ]
            )
        )
        conn.executescript(
            "DROP TRIGGER catalog_columns_updated_at;"
            "ALTER TABLE catalog_columns RENAME TO catalog_properties;"
            "UPDATE catalog_properties SET options_sql=replace(options_sql,'catalog_columns','catalog_properties');"
            "UPDATE _schema_log SET ddl=replace(ddl,'catalog_columns','catalog_properties');"
            "UPDATE _sync_dirty SET tbl='catalog_properties' WHERE tbl='catalog_columns';"
        )


@pytest.fixture()
def db(tmp_path):
    path = init(tmp_path / "soma.db")
    catalog.ensure_catalog(path)
    create_table(path, "people", ["name:text!", "status:select(new|met)"])
    catalog.set_property(path, "catalog_columns", "label", description="Shown name.")
    return path


def test_open_renames_the_table_and_keeps_validation(db):
    catalog.set_rule(
        db,
        "named",
        scope="table",
        tbl="people",
        kind="audit",
        text="x",
        sql="SELECT id FROM people WHERE name IN (SELECT col FROM catalog_columns)",
        enforce=0,
    )
    with sqlite3.connect(db) as conn:
        conn.execute("DELETE FROM _sync_dirty")
        rule = conn.execute("SELECT updated_at FROM catalog_rules WHERE id='named'").fetchone()[0]
    with sqlite3.connect(db) as conn:  # ALTER TABLE RENAME fails beside views this deep
        conn.execute("CREATE VIEW deep0 AS SELECT 1 AS a")
        for i in range(220):
            conn.execute(f"CREATE VIEW deep{i + 1} AS SELECT a FROM deep{i}")
    execute_sql(
        db,
        "UPDATE catalog_columns SET tbl='catalog_properties', id='catalog_properties.label' WHERE tbl='catalog_columns'",
    )
    age(db)
    names = {
        r["name"]
        for r in execute_sql(db, "SELECT name FROM sqlite_master WHERE name LIKE 'catalog_%'")
    }
    assert "catalog_columns" in names and "catalog_columns_updated_at" in names
    assert not any(n.startswith("catalog_properties") for n in names)
    aged = execute_sql(db, "SELECT sql, updated_at FROM catalog_rules WHERE id='named'")[0]
    assert "catalog_columns" in aged["sql"] and aged["updated_at"] == rule
    assert execute_sql(
        db, "SELECT id FROM catalog_columns WHERE tbl='catalog_columns' AND deleted_at IS NULL"
    ) == [{"id": "catalog_columns.label"}]
    options = execute_sql(
        db, "SELECT options_sql FROM catalog_columns WHERE id='provenance.from_kind'"
    )[0]["options_sql"]
    assert "FROM catalog_columns" in options
    with pytest.raises(catalog.ValidationError):
        insert_rows(db, "people", [{"id": "a", "name": "Ada", "status": "bogus"}])


def test_rules_about_columns_still_run_and_columns_can_be_added(db):
    catalog.set_rule(
        db,
        "described",
        scope="table",
        tbl="catalog_columns",
        kind="invariant",
        text="Say what the column holds.",
        sql="SELECT id FROM changed WHERE deleted_at IS NULL AND description = 'todo'",
        enforce=1,
    )
    age(db)
    with pytest.raises(catalog.ValidationError):
        catalog.set_property(db, "people", "bare", add=True, type="text", description="todo")
    catalog.set_property(db, "people", "nick", add=True, type="text", description="Short name.")


def test_unsent_definitions_reach_a_hub_that_also_renames(db, tmp_path):
    hub = LocalHub(tmp_path / "hub.db")
    sync(db, hub)
    catalog.set_property(db, "people", "name", description="Edited before the upgrade.")
    age(db)
    age_hub = sqlite3.connect(tmp_path / "hub.db")
    with age_hub:
        age_hub.executescript(
            "DROP TRIGGER catalog_columns_updated_at; ALTER TABLE catalog_columns RENAME TO catalog_properties;"
            "UPDATE _schema_log SET ddl=replace(ddl,'catalog_columns','catalog_properties');"
            # what a hub logs when it renames the table
            "INSERT INTO _schema_log(applied_at,ddl) SELECT '2099-01-01T00:00:00.000Z',replace(sql,'catalog_properties','catalog_columns') FROM sqlite_master WHERE name='catalog_properties';"
            "INSERT INTO _schema_log(applied_at,ddl) VALUES ('2099-01-01T00:00:00.001Z','DROP TABLE \"catalog_properties\"');"
        )
    age_hub.close()
    assert sync(db, hub)["rejected"] == []
    fresh = init(tmp_path / "fresh.db")
    sync(fresh, hub)
    query = "SELECT description FROM catalog_columns WHERE id='people.name'"
    assert execute_sql(fresh, query) == [{"description": "Edited before the upgrade."}]
    assert execute_sql(
        fresh, "SELECT count(*) AS n FROM sqlite_master WHERE name='catalog_properties'"
    ) == [{"n": 0}]
    with pytest.raises(catalog.ValidationError):
        insert_rows(fresh, "people", [{"id": "a", "name": "Ada", "status": "bogus"}])


def test_late_statements_under_the_old_name_still_apply(db):
    with sqlite3.connect(db) as conn:
        ddl = columns_table.current_ddl(
            conn, 'ALTER TABLE "catalog_properties" ADD COLUMN "note" TEXT'
        )
        conn.execute(ddl)
        assert conn.execute(
            "SELECT 1 FROM pragma_table_info('catalog_columns') WHERE name='note'"
        ).fetchone()
        assert columns_table.current_ddl(conn, "DROP TABLE catalog_properties") == "SELECT 1"


def test_a_copy_recreated_by_an_older_version_is_dropped(db):
    with sqlite3.connect(db) as conn:
        conn.execute("CREATE TABLE catalog_properties (id TEXT, updated_at TEXT)")
    assert execute_sql(db, "SELECT name FROM sqlite_master WHERE name='catalog_properties'") == []
    assert execute_sql(db, "SELECT count(*) AS n FROM catalog_columns WHERE tbl='people'") == [
        {"n": 2}
    ]
