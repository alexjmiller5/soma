"""A view that extends a table: its columns show beside that table's rows."""

import pytest

from soma import create_table, execute_sql, init, main
from soma.catalog import extend_table


@pytest.fixture()
def db(tmp_path):
    path = init(tmp_path / "soma.db")
    create_table(path, "gifts", ["name:text", "price:number"])
    create_table(path, "notes", ["name:text"])
    execute_sql(path, "CREATE VIEW gift_costs AS SELECT id, price * 2 AS doubled FROM gifts")
    execute_sql(path, "CREATE VIEW totals AS SELECT sum(price) AS total FROM gifts")
    return path


def extends(db, table="gift_costs"):
    rows = execute_sql(db, f"SELECT extends FROM catalog_tables WHERE id = '{table}'")
    return rows[0]["extends"] if rows else None


def test_a_view_extends_a_table_and_stops(db):
    extend_table(db, "gift_costs", "gifts")
    assert extends(db) == "gifts"
    extend_table(db, "gift_costs", on=False)
    assert extends(db) is None


def test_only_an_id_keyed_view_extends_a_real_table(db):
    with pytest.raises(ValueError, match="not a view"):
        extend_table(db, "notes", "gifts")
    with pytest.raises(ValueError, match="no table"):
        extend_table(db, "gift_costs", "missing")
    with pytest.raises(ValueError, match="no table"):
        extend_table(db, "gift_costs", "totals")
    with pytest.raises(ValueError, match="id column"):
        extend_table(db, "totals", "gifts")


def test_the_cli_verb(db, monkeypatch, capsys):
    monkeypatch.setenv("SOMA_DATA_DIR", str(db.parent))
    main(["table", "extend", "gift_costs", "gifts"])
    assert extends(db) == "gifts"
    main(["table", "extend", "gift_costs", "--off"])
    assert extends(db) is None
