import json

from soma import HttpHub, main


def test_stream_index_uses_owner_interface_and_preserves_reset_option(
    tmp_path, monkeypatch, capsys
):
    monkeypatch.setenv("SOMA_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("SOMA_HUB_URL", "https://hub.example")
    monkeypatch.setenv("SOMA_HUB_TOKEN", "fixture")
    calls = []

    def post(self, route, body):
        calls.append((route, body))
        return {"state": "building", "complete": False, "generation": "opaque"}

    monkeypatch.setattr(HttpHub, "_post", post)
    assert main(["stream", "index", "sample", "--reconcile", "--reset"]) == 0
    assert calls == [("/v1/streams/sample/index", {"reconcile": True, "reset": True})]
    assert json.loads(capsys.readouterr().out)["complete"] is False
