import pytest

from soma import LocalHub, catalog, connect, db_path, init, main, sync


@pytest.fixture
def items(tmp_path, monkeypatch):
    monkeypatch.setenv("SOMA_DATA_DIR", str(tmp_path / "local"))
    assert main(["table", "create", "items", "name:text"]) == 0
    return db_path()


def test_add_and_replay(items, tmp_path):
    hub = LocalHub(tmp_path / "hub.db")
    other = init(tmp_path / "other.db")
    sync(items, hub)
    sync(other, hub)
    args = ["column", "add", "items.rank", "--type", "int", "--description", "Rank."]
    assert main(args) == 0
    assert main(args) == 1
    assert main(["sql", "INSERT INTO items(rank) VALUES ('bad')"]) == 1
    assert not sync(items, hub)["rejected"]
    sync(other, hub)
    for db in (items, other):
        with connect(db) as conn:
            assert (
                conn.execute(
                    "SELECT type FROM pragma_table_info('items') WHERE name='rank'"
                ).fetchone()[0]
                == "INTEGER"
            )
            prop = next(p for p in catalog.properties(conn, "items") if p["col"] == "rank")
            assert (prop["description"], prop["type"]) == ("Rank.", "int")


def test_definition_failure_rolls_back_ddl_and_logs(items):
    catalog.set_rule(
        items,
        "blocked",
        scope="table",
        tbl="catalog_properties",
        kind="invariant",
        enforce=1,
        text="Reserved.",
        sql="SELECT id FROM changed WHERE col='reserved'",
    )
    assert (
        main(["column", "add", "items.reserved", "--type", "text", "--description", "Reserved."])
        == 1
    )
    with connect(items) as conn:
        assert "reserved" not in catalog.physical_columns(conn, "items")
        assert not conn.execute("SELECT 1 FROM _schema_log WHERE ddl LIKE '%reserved%'").fetchone()
        assert not conn.execute(
            "SELECT 1 FROM catalog_log WHERE row_id='items.reserved'"
        ).fetchone()
        assert not conn.execute(
            "SELECT 1 FROM catalog_properties WHERE id='items.reserved'"
        ).fetchone()


@pytest.mark.parametrize(
    "sql",
    [
        "ALTER TABLE items ADD COLUMN extra TEXT",
        '; -- leading\n /* note */ ALTER/**/TABLE main."items" ADD extra TEXT',
    ],
)
def test_raw_add_refused(items, sql, capsys):
    assert main(["sql", sql]) == 1
    assert "soma column add" in capsys.readouterr().err
    with connect(items) as conn:
        assert "extra" not in catalog.physical_columns(conn, "items")


@pytest.mark.parametrize(
    "flags",
    [
        [],
        ["--type", "int"],
        ["--description", "Title."],
        ["--type", "text", "--description", "  "],
        ["--type", "custom", "--description", "Title."],
    ],
)
def test_add_requires_valid_definition(items, flags):
    assert main(["column", "add", "items.invalid", *flags]) == 1
    with connect(items) as conn:
        assert "invalid" not in catalog.physical_columns(conn, "items")


def test_add_options(items):
    assert (
        main(
            [
                "column",
                "add",
                "items.status",
                "--type",
                "select",
                "--options",
                "open,closed",
                "--description",
                "Status.",
            ]
        )
        == 0
    )
    assert main(["sql", "INSERT INTO items(status) VALUES ('open')"]) == 0
    assert main(["sql", "INSERT INTO items(status) VALUES ('unknown')"]) == 1
