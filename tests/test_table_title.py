"""A table's title: stored beside its id, set at creation, and open to enforced rules."""

import pytest

from soma import connect, create_table, execute_sql, init, main
from soma.catalog import ValidationError, doc, set_rule, set_table


@pytest.fixture
def db(tmp_path):
    return init(tmp_path / "soma.db")


def title(db, table):
    rows = execute_sql(db, f"SELECT label FROM catalog_tables WHERE id='{table}'")
    return rows[0]["label"] if rows else None


def tables(db):
    return {r["name"] for r in execute_sql(db, "SELECT name FROM sqlite_master WHERE type='table'")}


def test_a_new_table_gets_a_title(db, monkeypatch):
    create_table(db, "grocery_trips", ["name:text"])
    assert title(db, "grocery_trips") == "Grocery Trips"
    monkeypatch.setenv("SOMA_DATA_DIR", str(db.parent))
    assert main(["table", "create", "tv_shows", "name:text", "--label", "TV Shows"]) == 0
    assert title(db, "tv_shows") == "TV Shows"
    assert main(["table", "set", "tv_shows", "--label", "Shows"]) == 0
    assert title(db, "tv_shows") == "Shows"


def test_describing_a_table_keeps_its_title_and_the_map_shows_it(db):
    create_table(db, "dj_sets", ["name:text"], label="DJ Sets")
    set_table(db, "dj_sets", purpose="One DJ set.")
    assert title(db, "dj_sets") == "DJ Sets"
    with connect(db) as conn:
        assert "- **Title:** DJ Sets" in doc(conn, "dj_sets")


def test_an_enforced_title_rule_refuses_the_table_and_the_edit(db):
    create_table(db, "books", ["name:text"])
    set_rule(
        db,
        "titles",
        scope="table",
        tbl="catalog_tables",
        kind="invariant",
        enforce=1,
        text="Write TV in capitals.",
        sql="SELECT id FROM changed WHERE deleted_at IS NULL AND (' '||label||' ') GLOB '* Tv *'",
    )
    with pytest.raises(ValidationError):
        create_table(db, "tv_shows", ["name:text"])
    assert "tv_shows" not in tables(db)
    create_table(db, "tv_shows", ["name:text"], label="TV Shows")
    with pytest.raises(ValidationError):
        execute_sql(db, "UPDATE catalog_tables SET label='Tv Shows' WHERE id='tv_shows'")
    assert title(db, "tv_shows") == "TV Shows"
