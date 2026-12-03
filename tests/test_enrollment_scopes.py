import json
from pathlib import Path

import pytest

from soma.login import valid_profile_scopes

CASES = json.loads((Path(__file__).parent / "fixtures" / "enrollment-scopes.json").read_text())[
    "cases"
]


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_profile_scope_grammar_matches_core(case):
    assert valid_profile_scopes(case["scopes"]) is case["valid"]


@pytest.mark.parametrize("count", [256, 277, 512, 513])
def test_profile_scope_count_boundary_preserves_restrictions(count):
    scopes = [f"tables:read:items:{'id' if i == 0 else f'field_{i}'}" for i in range(count - 1)]
    scopes.append("catalog:read:items:field_1")
    assert valid_profile_scopes(scopes) is (count <= 512)
    for replacement in (
        "full",
        "admin",
        "tables:patch:items:field_1",
        "catalog:read:other:field_1",
        scopes[0],
    ):
        assert not valid_profile_scopes([*scopes[:-1], replacement])
