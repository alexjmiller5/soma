"""A link table: a relation that carries its own data, one live row per pair of ends."""

import json

import pytest

from soma import connect, create_table, execute_sql, init, insert_rows, main
from soma.catalog import ValidationError, check, doc, link_table, set_property


@pytest.fixture()
def db(tmp_path):
    path = init(tmp_path / "soma.db")
    create_table(path, "artists", ["name:text"])
    create_table(path, "events", ["name:text"])
    create_table(
        path, "event_artists", ["event_id:ref", "artist_id:ref", "role:text", "tags:multi_ref"]
    )
    set_property(path, "event_artists", "event_id", ref_table="events")
    set_property(path, "event_artists", "artist_id", ref_table="artists")
    set_property(path, "event_artists", "tags", ref_table="artists")
    insert_rows(path, "artists", [{"id": "a1"}, {"id": "a2"}])
    insert_rows(path, "events", [{"id": "e1"}])
    return path


def entry(db):
    return execute_sql(db, "SELECT kind, ends FROM catalog_tables WHERE id = 'event_artists'")[0]


def test_a_link_table_allows_one_live_row_per_pair(db):
    link_table(db, "event_artists", "event_id", "artist_id")
    assert entry(db) == {"kind": "link", "ends": '["event_id", "artist_id"]'}
    insert_rows(
        db,
        "event_artists",
        [{"id": "l1", "event_id": "e1", "artist_id": "a1", "role": "headliner"}],
    )
    insert_rows(db, "event_artists", [{"id": "l2", "event_id": "e1", "artist_id": "a2"}])
    with pytest.raises(ValidationError, match="already links"):
        insert_rows(db, "event_artists", [{"id": "l3", "event_id": "e1", "artist_id": "a1"}])
    with pytest.raises(ValidationError, match="already links"):
        execute_sql(db, "UPDATE event_artists SET artist_id = 'a1' WHERE id = 'l2'")
    # a deleted row frees its pair
    execute_sql(db, "UPDATE event_artists SET deleted_at = updated_at WHERE id = 'l1'")
    insert_rows(db, "event_artists", [{"id": "l3", "event_id": "e1", "artist_id": "a1"}])
    with pytest.raises(ValidationError, match="already links"):
        execute_sql(db, "UPDATE event_artists SET deleted_at = NULL WHERE id = 'l1'")
    assert check(db) == []
    with connect(db) as conn:
        assert "**Link table:** `event_id` → events and `artist_id` → artists" in doc(
            conn, "event_artists"
        )
    link_table(db, "event_artists", on=False)
    assert entry(db) == {"kind": "table", "ends": None}
    execute_sql(db, "UPDATE event_artists SET deleted_at = NULL WHERE id = 'l1'")


def test_link_table_needs_two_single_refs_and_no_duplicates(db):
    with pytest.raises(ValueError, match="single ref"):
        link_table(db, "event_artists", "event_id", "role")
    with pytest.raises(ValueError, match="single ref"):
        link_table(db, "event_artists", "event_id", "tags")
    with pytest.raises(ValueError, match="two different"):
        link_table(db, "event_artists", "event_id", "event_id")
    insert_rows(
        db,
        "event_artists",
        [
            {"id": "l1", "event_id": "e1", "artist_id": "a1"},
            {"id": "l2", "event_id": "e1", "artist_id": "a1"},
        ],
    )
    with pytest.raises(ValueError, match="l1, l2"):
        link_table(db, "event_artists", "event_id", "artist_id")


def test_cli_links_and_unlinks(db, monkeypatch, capsys):
    monkeypatch.setenv("SOMA_DATA_DIR", str(db.parent))
    main(["table", "link", "event_artists", "event_id", "artist_id"])
    assert json.loads(entry(db)["ends"]) == ["event_id", "artist_id"]
    main(["table", "link", "event_artists", "--off"])
    assert entry(db)["kind"] == "table"
    capsys.readouterr()
