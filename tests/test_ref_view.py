"""A reference column may point at a read-only SQL view whose rows have an id."""

import pytest

from soma import connect, create_table, execute_sql, init, insert_rows
from soma.catalog import ValidationError, check, doc, pair, protect_reference, set_property


@pytest.fixture()
def db(tmp_path):
    path = init(tmp_path / "soma.db")
    create_table(path, "txns_bank", ["source_id:text!", "amount:number"])
    insert_rows(path, "txns_bank", [{"id": "r1", "source_id": "1"}, {"id": "r2", "source_id": "2"}])
    execute_sql(
        path,
        "CREATE VIEW finance_txns AS SELECT 'bank:' || source_id AS id, amount "
        "FROM txns_bank WHERE deleted_at IS NULL",
    )
    create_table(path, "notes", ["txn:ref", "txns:multi_ref"])
    set_property(path, "notes", "txn", ref_table="finance_txns")
    set_property(path, "notes", "txns", ref_table="finance_txns")
    return path


def rules_of(error):
    return [(v.col, v.rule) for v in error.value.violations]


def test_a_reference_names_a_row_the_view_returns(db):
    insert_rows(db, "notes", [{"id": "n1", "txn": "bank:1", "txns": ["bank:2", "bank:1"]}])
    with pytest.raises(ValidationError) as single:
        insert_rows(db, "notes", [{"id": "n2", "txn": "bank:9"}])
    assert rules_of(single) == [("txn", "ref")]
    with pytest.raises(ValidationError) as many:
        insert_rows(db, "notes", [{"id": "n2", "txns": ["bank:1", "r1"]}])
    assert rules_of(many) == [("txns", "ref")]
    assert execute_sql(db, "SELECT id FROM notes") == [{"id": "n1"}]


def test_check_reports_a_reference_the_view_no_longer_returns(db):
    insert_rows(db, "notes", [{"id": "n1", "txn": "bank:1", "txns": ["bank:2"]}])
    assert check(db) == []
    execute_sql(db, "UPDATE txns_bank SET deleted_at = updated_at WHERE id = 'r2'")
    assert [(v["tbl"], v["row_id"], v["col"], v["rule"]) for v in check(db)] == [
        ("notes", "n1", "txns", "ref")
    ]


def test_a_view_with_deleted_at_hides_its_trashed_rows(db):
    execute_sql(
        db, "CREATE VIEW all_txns AS SELECT 'bank:' || source_id AS id, deleted_at FROM txns_bank"
    )
    set_property(db, "notes", "txn", ref_table="all_txns")
    insert_rows(db, "notes", [{"id": "n1", "txn": "bank:1"}])
    execute_sql(db, "UPDATE txns_bank SET deleted_at = updated_at WHERE id = 'r2'")
    with pytest.raises(ValidationError) as trashed:
        insert_rows(db, "notes", [{"id": "n2", "txn": "bank:2"}])
    assert rules_of(trashed) == [("txn", "ref")]


def test_a_view_without_an_id_column_is_not_a_reference_target(db):
    execute_sql(db, "CREATE VIEW totals AS SELECT sum(amount) AS total FROM txns_bank")
    with pytest.raises(ValueError, match="id column"):
        set_property(db, "notes", "txn", ref_table="totals")


def test_pairing_and_the_delete_switch_refuse_a_view_target(db):
    with pytest.raises(ValueError, match="finance_txns is a view"):
        pair(db, "notes", "txns", "finance_txns", "note_ids")
    with pytest.raises(ValueError, match="finance_txns is a view"):
        protect_reference(db, "notes", "txn")
    assert execute_sql(db, "SELECT id FROM catalog_rules") == []


def test_doc_names_the_view(db):
    with connect(db) as conn:
        assert "→ finance_txns" in doc(conn, "notes")
