"""An ordered reference list: the order of its ids is data the owner set."""

import json

import pytest

from soma import connect, create_table, execute_sql, init, insert_rows, main
from soma.catalog import check, doc, pair, properties, set_property


@pytest.fixture()
def db(tmp_path):
    path = init(tmp_path / "soma.db")
    create_table(path, "groups", ["name:text"])
    create_table(path, "items", ["name:text", "group_ids:multi_ref", "lead:ref"])
    set_property(path, "items", "group_ids", ref_table="groups")
    set_property(path, "items", "lead", ref_table="groups")
    insert_rows(path, "groups", [{"id": "g1"}, {"id": "g2"}, {"id": "g3"}])
    return path


def cell(db, table, row_id, col):
    value = execute_sql(db, f"SELECT {col} AS v FROM {table} WHERE id = '{row_id}'")[0]["v"]
    return json.loads(value) if value else value


def prop(db, table, col):
    with connect(db) as conn:
        return next(p for p in properties(conn, table) if p["col"] == col)


def test_ordered_is_a_setting_of_a_reference_list_only(db):
    assert set_property(db, "items", "group_ids", ordered=1)["ordered"] == 1
    with pytest.raises(ValueError, match="multi_ref"):
        set_property(db, "items", "lead", ordered=1)
    with pytest.raises(ValueError, match="multi_ref"):
        set_property(db, "items", "name", ordered=1)
    with pytest.raises(ValueError, match="multi_ref"):
        set_property(db, "items", "group_ids", type="multi_select")
    # turning it off is always allowed
    assert set_property(db, "items", "lead", ordered=0)["ordered"] == 0
    assert set_property(db, "items", "group_ids", ordered=0)["ordered"] == 0


def test_cli_sets_ordered_and_doc_shows_it(db, monkeypatch, capsys):
    monkeypatch.setenv("SOMA_DATA_DIR", str(db.parent))
    with connect(db) as conn:
        assert "ordered" not in doc(conn, "items")
    main(["property", "set", "items.group_ids", "--ordered", "1"])
    assert prop(db, "items", "group_ids")["ordered"] == 1
    with connect(db) as conn:
        assert "→ groups; ordered |" in doc(conn, "items")
    main(["property", "set", "items.group_ids", "--ordered", "0"])
    with connect(db) as conn:
        assert "ordered" not in doc(conn, "items")
    capsys.readouterr()


def test_a_reorder_stays_as_written_and_leaves_the_mirror_side_untouched(db):
    set_property(db, "items", "group_ids", ordered=1)
    pair(db, "items", "group_ids", "groups", "item_ids")
    insert_rows(db, "items", [{"id": "i1", "group_ids": ["g1", "g2"]}, {"id": "i2"}])
    execute_sql(db, """UPDATE items SET group_ids = '["g2","g1"]' WHERE id = 'i2'""")
    assert cell(db, "groups", "g1", "item_ids") == ["i1", "i2"]
    stamp = execute_sql(db, "SELECT updated_at FROM groups WHERE id = 'g1'")[0]["updated_at"]
    execute_sql(db, """UPDATE items SET group_ids = '["g2","g1"]' WHERE id = 'i1'""")
    assert cell(db, "items", "i1", "group_ids") == ["g2", "g1"]
    assert cell(db, "groups", "g1", "item_ids") == ["i1", "i2"]
    assert cell(db, "groups", "g2", "item_ids") == ["i1", "i2"]
    assert (
        execute_sql(db, "SELECT updated_at FROM groups WHERE id = 'g1'")[0]["updated_at"] == stamp
    )
    # mirroring a change made on the other side appends and keeps the set order
    execute_sql(db, """UPDATE groups SET item_ids = '["i1"]' WHERE id = 'g3'""")
    assert cell(db, "items", "i1", "group_ids") == ["g2", "g1", "g3"]
    execute_sql(db, """UPDATE groups SET item_ids = '["i2"]' WHERE id = 'g2'""")
    assert cell(db, "items", "i1", "group_ids") == ["g1", "g3"]
    # a rebuild keeps the order each cell holds
    pair(db, "items", "group_ids", "groups", "item_ids")
    assert cell(db, "items", "i1", "group_ids") == ["g1", "g3"]
    assert cell(db, "groups", "g1", "item_ids") == ["i1", "i2"]
    assert check(db) == []
