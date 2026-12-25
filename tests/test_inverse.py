"""Mirrored reference pairs: a link is stored on both rows and the engine keeps them in step."""

import json
import sqlite3

import pytest

import soma
from soma import connect, create_table, execute_sql, init, insert_rows, main, rename_column
from soma.catalog import ValidationError, check, doc, pair, properties, set_property, unpair


@pytest.fixture()
def db(tmp_path):
    path = init(tmp_path / "soma.db")
    create_table(path, "groups", ["name:text"])
    create_table(path, "items", ["name:text", "group_ids:multi_ref", "plain_ids:multi_ref"])
    set_property(path, "items", "group_ids", ref_table="groups")
    set_property(path, "items", "plain_ids", ref_table="groups")
    insert_rows(path, "groups", [{"id": "g1"}, {"id": "g2"}, {"id": "g3"}])
    return path


def cell(db, table, row_id, col):
    value = execute_sql(db, f"SELECT {col} AS v FROM {table} WHERE id = '{row_id}'")[0]["v"]
    return json.loads(value) if value and value.startswith("[") else value


def prop(db, table, col):
    with connect(db) as conn:
        return next(p for p in properties(conn, table) if p["col"] == col)


def raw(db, sql):
    """A write that bypasses the engine, as a broken client would."""
    with sqlite3.connect(db) as conn:
        conn.execute(sql)


def test_pair_creates_the_other_side_and_backfills_it(db):
    insert_rows(db, "items", [{"id": "i1", "group_ids": ["g1", "g2"]}, {"id": "i2"}])
    insert_rows(db, "items", [{"id": "i3", "group_ids": ["g1"]}])
    pair(db, "items", "group_ids", "groups", "item_ids")
    assert prop(db, "items", "group_ids")["inverse"] == "item_ids"
    other = prop(db, "groups", "item_ids")
    assert (other["type"], other["ref_table"], other["inverse"]) == (
        "multi_ref",
        "items",
        "group_ids",
    )
    assert other["description"]
    assert cell(db, "groups", "g1", "item_ids") == ["i1", "i3"]
    assert cell(db, "groups", "g2", "item_ids") == ["i1"]
    assert not cell(db, "groups", "g3", "item_ids")
    ddl = [r["ddl"] for r in execute_sql(db, "SELECT ddl FROM _schema_log")]
    assert 'ALTER TABLE "groups" ADD COLUMN "item_ids" TEXT' in ddl
    # the backfill is a real claim: history carries it to the hub
    events = execute_sql(
        db, "SELECT row_id, new FROM history WHERE tbl='groups' AND col='item_ids'"
    )
    assert {e["row_id"]: json.loads(e["new"]) for e in events} == {"g1": ["i1", "i3"], "g2": ["i1"]}
    assert check(db) == []


def test_pair_refuses_a_column_that_does_not_reference_the_other_table(db):
    with pytest.raises(ValueError, match="reference"):
        pair(db, "items", "name", "groups", "item_ids")
    create_table(db, "others", ["name:text"])
    with pytest.raises(ValueError, match="groups"):
        pair(db, "items", "group_ids", "others", "item_ids")
    create_table(db, "nodes", ["up:ref"])
    set_property(db, "nodes", "up", ref_table="nodes")
    with pytest.raises(ValueError, match="own inverse"):
        pair(db, "nodes", "up", "nodes", "up")
    with pytest.raises(ValueError, match="own inverse"):
        set_property(db, "nodes", "up", inverse="up")


def test_writes_add_and_remove_the_link_on_the_other_row(db):
    pair(db, "items", "group_ids", "groups", "item_ids")
    insert_rows(db, "items", [{"id": "i1", "group_ids": ["g1"]}, {"id": "i2", "group_ids": ["g1"]}])
    assert cell(db, "groups", "g1", "item_ids") == ["i1", "i2"]
    execute_sql(db, """UPDATE items SET group_ids = '["g2","g3"]' WHERE id = 'i1'""")
    assert cell(db, "groups", "g1", "item_ids") == ["i2"]
    assert cell(db, "groups", "g2", "item_ids") == ["i1"]
    # the mirror side is a reference column too: editing it moves the first side
    execute_sql(db, """UPDATE groups SET item_ids = '["i1","i2"]' WHERE id = 'g3'""")
    assert cell(db, "items", "i2", "group_ids") == ["g1", "g3"]
    execute_sql(db, "UPDATE groups SET item_ids = NULL WHERE id = 'g3'")
    assert cell(db, "items", "i1", "group_ids") == ["g2"]
    assert cell(db, "items", "i2", "group_ids") == ["g1"]
    execute_sql(db, "UPDATE items SET deleted_at = updated_at WHERE id = 'i2'")
    assert cell(db, "groups", "g1", "item_ids") == []
    assert cell(db, "items", "i2", "group_ids") == ["g1"]
    execute_sql(db, "UPDATE items SET deleted_at = NULL WHERE id = 'i2'")
    assert cell(db, "groups", "g1", "item_ids") == ["i2"]
    assert [v for v in check(db) if v["rule"] == "inverse"] == []


def test_engine_writes_leave_no_history_revision_or_dirty_receipt(db):
    pair(db, "items", "group_ids", "groups", "item_ids")
    before = execute_sql(db, "SELECT updated_at FROM groups WHERE id='g1'")[0]["updated_at"]
    with connect(db) as conn:
        conn.execute("DELETE FROM _sync_dirty")
    insert_rows(db, "items", [{"id": "i1", "group_ids": ["g1"]}])
    execute_sql(db, """UPDATE items SET group_ids = '["g1","g2"]' WHERE id = 'i1'""")
    assert cell(db, "groups", "g2", "item_ids") == ["i1"]
    assert execute_sql(db, "SELECT updated_at FROM groups WHERE id='g1'")[0]["updated_at"] == before
    history = execute_sql(db, "SELECT tbl, col FROM history WHERE tbl IN ('groups','items')")
    assert history == [{"tbl": "items", "col": "group_ids"}]
    dirty = execute_sql(db, "SELECT tbl, row_id FROM _sync_dirty WHERE tbl IN ('groups','items')")
    assert dirty == [{"tbl": "items", "row_id": "i1"}]


def test_a_single_holder_moves_and_the_previous_holder_loses_the_link(db):
    create_table(db, "tasks", ["name:text", "group_id:ref"])
    set_property(db, "tasks", "group_id", ref_table="groups")
    insert_rows(db, "tasks", [{"id": "t1", "group_id": "g1"}, {"id": "t2", "group_id": "g1"}])
    pair(db, "tasks", "group_id", "groups", "task_ids")
    assert cell(db, "groups", "g1", "task_ids") == ["t1", "t2"]
    backfill = execute_sql(db, "SELECT id FROM history WHERE tbl='groups'")
    # moving the child from the parent's side: the old parent lets go
    execute_sql(db, """UPDATE groups SET task_ids = '["t1"]' WHERE id = 'g2'""")
    assert cell(db, "tasks", "t1", "group_id") == "g2"
    assert cell(db, "groups", "g1", "task_ids") == ["t2"]
    execute_sql(db, "UPDATE tasks SET group_id = 'g3' WHERE id = 't1'")
    assert cell(db, "groups", "g2", "task_ids") == []
    assert cell(db, "groups", "g3", "task_ids") == ["t1"]
    execute_sql(db, "UPDATE tasks SET group_id = NULL WHERE id = 't1'")
    assert cell(db, "groups", "g3", "task_ids") == []
    edits = execute_sql(db, "SELECT row_id FROM history WHERE tbl='groups' ORDER BY rowid")
    assert [e["row_id"] for e in edits[len(backfill) :]] == ["g2"]  # the one cell a writer edited
    assert check(db) == []


def test_a_one_item_list_holds_one_row_like_a_ref(db):
    set_property(db, "items", "group_ids", max_items=1)
    pair(db, "items", "group_ids", "groups", "item_ids")
    insert_rows(db, "items", [{"id": "i1", "group_ids": ["g1"]}])
    execute_sql(db, """UPDATE groups SET item_ids = '["i1"]' WHERE id = 'g2'""")
    assert cell(db, "items", "i1", "group_ids") == ["g2"]
    assert cell(db, "groups", "g1", "item_ids") == []


def test_a_table_can_pair_two_of_its_own_columns(db):
    create_table(db, "nodes", ["up:ref"])
    set_property(db, "nodes", "up", ref_table="nodes")
    insert_rows(db, "nodes", [{"id": "a"}, {"id": "b", "up": "a"}, {"id": "c"}])
    pair(db, "nodes", "up", "nodes", "down")
    assert cell(db, "nodes", "a", "down") == ["b"]
    execute_sql(db, "UPDATE nodes SET up = 'a' WHERE id = 'c'")
    assert cell(db, "nodes", "a", "down") == ["b", "c"]
    execute_sql(db, """UPDATE nodes SET down = '["b"]' WHERE id = 'c'""")
    assert cell(db, "nodes", "b", "up") == "c"
    assert cell(db, "nodes", "a", "down") == ["c"]
    assert check(db) == []


def test_a_full_counterpart_rejects_the_write(db):
    pair(db, "items", "group_ids", "groups", "item_ids")
    set_property(db, "groups", "item_ids", max_items=2)
    insert_rows(db, "items", [{"id": "i1", "group_ids": ["g1"]}, {"id": "i2", "group_ids": ["g1"]}])
    with pytest.raises(ValidationError) as failure:
        insert_rows(db, "items", [{"id": "i3", "group_ids": ["g1"]}])
    assert [(v.tbl, v.row_id, v.col, v.rule) for v in failure.value.violations] == [
        ("items", "i3", "group_ids", "max_items")
    ]
    assert execute_sql(db, "SELECT 1 FROM items WHERE id='i3'") == []
    assert cell(db, "groups", "g1", "item_ids") == ["i1", "i2"]


def test_unpaired_reference_columns_are_left_alone(db):
    insert_rows(db, "items", [{"id": "i0", "plain_ids": ["g1"]}])
    pair(db, "items", "group_ids", "groups", "item_ids")
    insert_rows(db, "items", [{"id": "i1", "plain_ids": ["g1", "g2"]}])
    execute_sql(db, """UPDATE items SET plain_ids = '["g3"]' WHERE id = 'i0'""")
    assert execute_sql(db, "SELECT 1 FROM groups WHERE item_ids IS NOT NULL") == []
    assert prop(db, "items", "plain_ids")["inverse"] is None


def test_check_reports_a_broken_pair_and_rebuild_repairs_it(db):
    insert_rows(db, "items", [{"id": "i1", "group_ids": ["g1"]}, {"id": "i2", "group_ids": ["g2"]}])
    pair(db, "items", "group_ids", "groups", "item_ids")
    raw(db, """UPDATE groups SET item_ids = '["i2","i1"]' WHERE id = 'g2'""")
    raw(db, "UPDATE groups SET item_ids = NULL WHERE id = 'g1'")
    found = {(v["tbl"], v["row_id"], v["col"], v["rule"]) for v in check(db)}
    assert found == {
        ("items", "i1", "group_ids", "inverse"),
        ("groups", "g2", "item_ids", "inverse"),
    }
    out = pair(db, "items", "group_ids", "groups", "item_ids")
    assert out["rebuilt"] == 2
    assert cell(db, "groups", "g1", "item_ids") == ["i1"]
    assert cell(db, "groups", "g2", "item_ids") == ["i2"]
    assert check(db) == []
    # a half-declared pair is reported too
    raw(db, "UPDATE catalog_properties SET inverse = NULL WHERE id = 'groups.item_ids'")
    assert [(v["tbl"], v["col"], v["rule"]) for v in check(db)] == [
        ("items", "group_ids", "inverse")
    ]


def test_unpair_clears_both_sides_and_keeps_the_data(db):
    insert_rows(db, "items", [{"id": "i1", "group_ids": ["g1"]}])
    pair(db, "items", "group_ids", "groups", "item_ids")
    unpair(db, "groups", "item_ids")
    assert prop(db, "items", "group_ids")["inverse"] is None
    assert prop(db, "groups", "item_ids")["inverse"] is None
    assert cell(db, "groups", "g1", "item_ids") == ["i1"]
    execute_sql(db, "UPDATE items SET group_ids = NULL WHERE id = 'i1'")
    assert cell(db, "groups", "g1", "item_ids") == ["i1"]
    with pytest.raises(ValueError, match="not paired"):
        unpair(db, "items", "group_ids")


def test_renames_keep_the_pair(db):
    pair(db, "items", "group_ids", "groups", "item_ids")
    rename_column(db, "groups", "item_ids", "members")
    assert prop(db, "items", "group_ids")["inverse"] == "members"
    assert prop(db, "groups", "members")["inverse"] == "group_ids"
    soma.rename_table(db, "groups", "teams")
    assert prop(db, "items", "group_ids")["ref_table"] == "teams"
    insert_rows(db, "items", [{"id": "i1", "group_ids": ["g1"]}])
    assert cell(db, "teams", "g1", "members") == ["i1"]
    assert check(db) == []


def test_doc_shows_the_pair(db):
    pair(db, "items", "group_ids", "groups", "item_ids")
    with connect(db) as conn:
        text = doc(conn)
    assert "mirrors `groups.item_ids`" in text
    assert "mirrors `items.group_ids`" in text


def test_cli_pairs_rebuilds_and_unpairs(db, monkeypatch, capsys):
    monkeypatch.setenv("SOMA_DATA_DIR", str(db.parent))
    create_table(db, "tasks", ["group_id:ref"])
    set_property(db, "tasks", "group_id", ref_table="groups")
    insert_rows(db, "tasks", [{"id": "t1", "group_id": "g1"}])
    main(
        ["property", "pair", "tasks.group_id", "groups.lead", "--type", "ref", "--description", "x"]
    )
    assert prop(db, "groups", "lead")["type"] == "ref"
    assert prop(db, "groups", "lead")["description"] == "x"
    assert cell(db, "groups", "g1", "lead") == "t1"
    raw(db, "UPDATE groups SET lead = NULL")
    assert main(["check"]) == 1
    main(["property", "pair", "tasks.group_id", "groups.lead", "--rebuild"])
    assert main(["check"]) == 0
    main(["property", "unpair", "tasks.group_id"])
    assert prop(db, "groups", "lead")["inverse"] is None
    capsys.readouterr()


class Recording(soma.LocalHub):
    def __init__(self, path):
        super().__init__(path)
        self.pushed = []

    def rows_push(self, table, columns, rows, **kwargs):
        events = kwargs.get("history") or []
        for r in rows:
            cols = sorted(e["col"] for e in events if e["row_id"] == r["id"])
            self.pushed.append((table, r["id"], cols))
        return super().rows_push(table, columns, rows, **kwargs)


def test_sync_pushes_the_edited_row_and_never_the_engine_written_one(db, tmp_path):
    pair(db, "items", "group_ids", "groups", "item_ids")
    hub = Recording(tmp_path / "hub.db")
    soma.sync(db, hub)
    hub.pushed.clear()
    insert_rows(db, "items", [{"id": "i1", "group_ids": ["g1"]}])
    execute_sql(db, """UPDATE items SET group_ids = '["g1","g2"]' WHERE id = 'i1'""")
    soma.sync(db, hub)
    data = [p for p in hub.pushed if p[0] in ("items", "groups")]
    assert data == [("items", "i1", ["group_ids"])]
    # a counterpart row pushed for its own edit carries no claim on the mirrored cell
    hub.pushed.clear()
    execute_sql(db, "UPDATE groups SET name = 'One' WHERE id = 'g1'")
    execute_sql(db, """UPDATE items SET group_ids = '["g2"]' WHERE id = 'i1'""")
    soma.sync(db, hub)
    assert ("groups", "g1", ["name"]) in hub.pushed
    assert not [p for p in hub.pushed if p[:2] == ("groups", "g2")]


def test_cli_validates_written_fields_but_check_still_finds_stale_refs(db, monkeypatch):
    monkeypatch.setenv("SOMA_DATA_DIR", str(db.parent))
    insert_rows(db, "items", [{"id": "i", "plain_ids": ["g1"]}])
    execute_sql(db, "UPDATE groups SET deleted_at=updated_at WHERE id='g1'")
    main(["sql", "UPDATE items SET name='edited' WHERE id='i'"])
    assert cell(db, "items", "i", "name") == "edited"
    assert any(v["rule"] == "ref" for v in check(db))
    with pytest.raises(ValidationError):
        execute_sql(db, "UPDATE items SET plain_ids=plain_ids, name='bad' WHERE id='i'")
    with pytest.raises(ValidationError):
        insert_rows(db, "items", [{"id": "bad", "plain_ids": ["g1"]}])


def test_deleted_membership_leaves_both_lists_and_restore_respects_capacity(db):
    create_table(db, "members", ["group_id:ref", "item_id:ref"])
    insert_rows(db, "items", [{"id": "i"}])
    for col, table in [("group_id", "groups"), ("item_id", "items")]:
        set_property(db, "members", col, ref_table=table)
        pair(db, "members", col, table, "member_ids")
    set_property(db, "items", "member_ids", max_items=1)
    insert_rows(db, "members", [{"id": "m", "group_id": "g1", "item_id": "i"}])
    execute_sql(db, "UPDATE members SET deleted_at=updated_at WHERE id='m'")
    assert cell(db, "groups", "g1", "member_ids") == []
    assert cell(db, "items", "i", "member_ids") == []
    insert_rows(db, "members", [{"id": "other", "item_id": "i"}])
    with pytest.raises(ValidationError):
        execute_sql(db, "UPDATE members SET deleted_at=NULL WHERE id='m'")
    assert cell(db, "items", "i", "member_ids") == ["other"]
    assert cell(db, "groups", "g1", "member_ids") == []
    execute_sql(db, "UPDATE members SET deleted_at=updated_at WHERE id='other'")
    execute_sql(db, "UPDATE members SET deleted_at=NULL WHERE id='m'")
    assert cell(db, "groups", "g1", "member_ids") == ["m"]
    assert cell(db, "items", "i", "member_ids") == ["m"]
    execute_sql(db, "UPDATE groups SET deleted_at=updated_at WHERE id='g1'")
    assert cell(db, "members", "m", "group_id") == "g1"
