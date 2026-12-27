"""A view never sees a deleted row, however its author wrote it."""

import json

import pytest

from soma import create_table, execute_sql, init, insert_rows, main


@pytest.fixture()
def db(tmp_path):
    path = init(tmp_path / "soma.db")
    create_table(path, "projects", ["name:text"])
    create_table(path, "tasks", ["title:text", "n:int", "project_id:text"])
    insert_rows(path, "projects", [{"id": "p1", "name": "live"}, {"id": "p2", "name": "gone"}])
    insert_rows(
        path,
        "tasks",
        [
            {"id": "a", "title": "a", "n": 1, "project_id": "p1"},
            {"id": "b", "title": "b", "n": 10, "project_id": "p1"},
            {"id": "c", "title": "c", "n": 100, "project_id": "p2"},
        ],
    )
    execute_sql(path, "UPDATE tasks SET deleted_at = updated_at WHERE id = 'b'")
    execute_sql(path, "UPDATE projects SET deleted_at = updated_at WHERE id = 'p2'")
    return path


def ddl(db, name):
    return execute_sql(db, f"SELECT sql FROM sqlite_master WHERE name = '{name}'")[0]["sql"]


TOTALS = "FROM {} t LEFT JOIN projects p ON p.id = t.project_id GROUP BY 1 ORDER BY 2"


@pytest.mark.parametrize(
    "query",
    [
        "SELECT p.name, sum(t.n) AS s " + TOTALS.format("tasks"),
        "SELECT p.name, sum(t.n) AS s " + TOTALS.format('"Tasks"'),
        "WITH x AS (SELECT * FROM tasks) SELECT p.name, sum(t.n) AS s " + TOTALS.format("x"),
        "/* c */ WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM k WHERE i<2), "
        "x AS MATERIALIZED (SELECT * FROM tasks) SELECT p.name, sum(t.n) AS s "
        + TOTALS.format("x")
        + "; ",
        "SELECT p.name, sum(t.n) AS s " + TOTALS.format("tasks") + " -- done",
    ],
)
def test_deleted_rows_never_reach_a_total(db, query):
    execute_sql(db, f"CREATE VIEW totals AS {query}")
    assert execute_sql(db, "SELECT * FROM totals") == [
        {"name": "live", "s": 1},
        {"name": None, "s": 100},
    ]


def test_a_bare_count_skips_deleted_rows(db):
    execute_sql(db, "CREATE VIEW c AS SELECT count(*) AS n FROM tasks")
    assert execute_sql(db, "SELECT n FROM c") == [{"n": 2}]


def test_restoring_a_row_brings_it_back(db):
    execute_sql(db, "CREATE VIEW total AS SELECT sum(n) AS s FROM tasks")
    execute_sql(db, "UPDATE tasks SET deleted_at = NULL WHERE id = 'b'")
    assert execute_sql(db, "SELECT s FROM total") == [{"s": 111}]


def test_a_view_with_an_id_gets_deleted_at(db):
    execute_sql(db, "CREATE VIEW named AS SELECT id, title FROM tasks ORDER BY title DESC")
    assert execute_sql(db, "SELECT * FROM named") == [
        {"id": "c", "title": "c", "deleted_at": None},
        {"id": "a", "title": "a", "deleted_at": None},
    ]
    execute_sql(db, "CREATE VIEW total AS SELECT sum(n) AS s FROM tasks")
    assert list(execute_sql(db, "SELECT * FROM total")[0]) == ["s"]
    execute_sql(db, "CREATE VIEW own (id, x) AS SELECT id, n FROM tasks")
    assert list(execute_sql(db, "SELECT * FROM own")[0]) == ["id", "x"]


def test_a_view_over_a_view_and_a_column_named_like_a_table(db):
    execute_sql(db, "CREATE VIEW inner_v AS SELECT id, n AS projects FROM tasks")
    execute_sql(db, "CREATE VIEW outer_v AS SELECT sum(projects) AS s FROM inner_v")
    assert execute_sql(db, "SELECT s FROM outer_v") == [{"s": 101}]
    assert "main." not in ddl(db, "outer_v")
    assert 'main."projects"' not in ddl(db, "inner_v")


def test_a_stored_definition_can_be_run_again(db):
    execute_sql(db, "CREATE VIEW named AS SELECT id, title FROM tasks")
    stored = ddl(db, "named")
    execute_sql(db, "DROP VIEW named")
    execute_sql(db, stored)
    assert ddl(db, "named") == stored
    # adding a table to a stored definition shadows just the new one
    execute_sql(db, "DROP VIEW named")
    edited = stored.replace("title FROM tasks", "(SELECT count(*) FROM projects) AS k FROM tasks")
    execute_sql(db, edited)
    assert {r["k"] for r in execute_sql(db, "SELECT k FROM named")} == {1}


def test_a_view_cannot_reach_around_the_filter(db):
    with pytest.raises(ValueError, match="live rows only"):
        execute_sql(db, 'CREATE VIEW x AS SELECT * FROM main."tasks"')


def test_the_logged_statement_is_the_rewritten_one(db):
    execute_sql(db, "CREATE VIEW total AS SELECT sum(n) AS s FROM tasks")
    logged = execute_sql(db, "SELECT ddl FROM _schema_log ORDER BY id DESC LIMIT 1")[0]["ddl"]
    assert logged == ddl(db, "total")
    assert '"deleted_at" IS NULL' in logged


def test_renaming_a_table_keeps_its_views_live(db):
    from soma import rename_table

    execute_sql(db, "CREATE VIEW total AS SELECT sum(n) AS s FROM tasks")
    rename_table(db, "tasks", "todos")
    assert execute_sql(db, "SELECT s FROM total") == [{"s": 101}]


def test_indexes_survive_a_table_read_twice(db):
    execute_sql(db, "CREATE INDEX tasks_project ON tasks(project_id)")
    execute_sql(
        db,
        "CREATE VIEW pairs AS SELECT a.id, b.id AS other FROM tasks a "
        "JOIN tasks b ON b.project_id = a.project_id",
    )
    plan = " ".join(r["detail"] for r in execute_sql(db, "EXPLAIN QUERY PLAN SELECT * FROM pairs"))
    assert "tasks_project" in plan
    assert "MATERIALIZE" not in plan


def test_the_cli_builds_live_views(db, monkeypatch, capsys):
    monkeypatch.setenv("SOMA_DATA_DIR", str(db.parent))
    main(["sql", "CREATE VIEW total AS SELECT sum(n) AS s FROM tasks"])
    capsys.readouterr()
    main(["sql", "SELECT s FROM total"])
    assert json.loads(capsys.readouterr().out) == [{"s": 101}]
