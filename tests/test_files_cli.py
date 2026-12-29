import json
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from soma import HttpHub, main

LISTING = json.loads((Path(__file__).parent / "fixtures" / "hub-files-contract.json").read_text())[
    "listing"
]["body"]


def test_files_list_follows_every_cursor_and_prints_all_objects(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("SOMA_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("SOMA_HUB_URL", "https://hub.example")
    monkeypatch.setenv("SOMA_HUB_TOKEN", "lt_fixture")
    second = {**LISTING["objects"][0], "key": "captures/later.html"}
    pages = [{**LISTING, "cursor": "opaque/1"}, {"objects": [second], "cursor": None}]
    routes = []

    def get(self, route):
        routes.append(route)
        return pages[len(routes) - 1]

    monkeypatch.setattr(HttpHub, "_get", get)
    assert main(["files", "list", "captures/"]) == 0
    assert json.loads(capsys.readouterr().out) == [LISTING["objects"][0], second]
    queries = [parse_qs(urlparse(r).query) for r in routes]
    assert [urlparse(r).path for r in routes] == ["/v1/files", "/v1/files"]
    assert queries == [
        {"prefix": ["captures/"], "limit": ["1000"]},
        {"prefix": ["captures/"], "limit": ["1000"], "cursor": ["opaque/1"]},
    ]


def test_files_rm_needs_yes_and_sends_one_encoded_delete(tmp_path, monkeypatch, capsys):
    import io

    import soma

    monkeypatch.setenv("SOMA_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("SOMA_HUB_URL", "https://hub.example")
    monkeypatch.setenv("SOMA_HUB_TOKEN", "lt_fixture")
    calls = []

    def fake_open(url, headers, *, opener, timeout, data=None, method=None):
        calls.append((method, url))
        return io.BytesIO(b'{"key": "k", "bytes": 4, "etag": "\\"e\\""}')

    monkeypatch.setattr(soma, "_open_hub_request", fake_open)
    assert main(["files", "rm", "raw/a b.json"]) == 1
    assert "--yes" in capsys.readouterr().err
    assert calls == []
    assert main(["files", "rm", "raw/a b.json", "--yes"]) == 0
    assert json.loads(capsys.readouterr().out) == {"key": "k", "bytes": 4, "etag": '"e"'}
    assert main(["files", "rm", "__r2_data_catalog/ns/t/m.json", "--yes", "--catalog"]) == 0
    assert calls == [
        ("DELETE", "https://hub.example/v1/files/raw/a%20b.json"),
        ("DELETE", "https://hub.example/v1/files/__r2_data_catalog/ns/t/m.json?catalog=1"),
    ]


class FakeStore:
    """The hub's file routes over a dict, with R2's etag rules."""

    def __init__(self):
        self.objects, self.uploads, self.calls, self.spoil = {}, {}, [], None

    def __call__(self, url, headers, *, opener, timeout, data=None, method=None):
        import hashlib
        import io
        import urllib.error
        from email.message import Message
        from urllib.parse import unquote

        parsed = urlparse(url)
        key, query = unquote(parsed.path.removeprefix("/v1/files/")), parse_qs(parsed.query, True)
        self.calls.append((method, parsed.query))

        def md5(raw):
            return hashlib.md5(raw, usedforsecurity=False)

        def answer(body, head=()):
            out = io.BytesIO(body if isinstance(body, bytes) else json.dumps(body).encode())
            out.headers = Message()
            for name, value in head:
                out.headers[name] = value
            return out

        def refuse(code):
            raise urllib.error.HTTPError(url, code, "no", Message(), io.BytesIO(b"{}"))

        if method in ("GET", "HEAD"):
            if key not in self.objects:
                refuse(404)
            body, sha, etag = self.objects[key]
            head = [("ETag", f'"{etag}"'), ("Content-Length", str(len(body)))]
            head += [("X-Content-SHA256", sha)] if sha else []
            return answer(b"" if method == "HEAD" else body, head)
        if method == "PUT" and not query:
            if key in self.objects:
                refuse(412)
            sha = hashlib.sha256(data).hexdigest()
            assert headers["X-Content-SHA256"] == sha
            self.objects[key] = (data, sha, md5(data).hexdigest())
            return answer({"key": key, "bytes": len(data), "sha256": sha})
        if method == "POST" and "uploads" in query:
            if key in self.objects:
                refuse(412)
            self.uploads["u/1"] = {}
            return answer({"key": key, "upload_id": "u/1"})
        parts = self.uploads[query["upload_id"][0]]
        if method == "PUT":
            n = int(query["part"][0])
            parts[n] = b"damaged" if n == self.spoil else data
            return answer({"part": n, "etag": md5(parts[n]).hexdigest()})
        if method == "DELETE":
            self.uploads.clear()
            return answer({"aborted": True})
        assert [p["part"] for p in json.loads(data)] == sorted(parts)
        body = b"".join(parts[n] for n in sorted(parts))
        etag = md5(b"".join(md5(parts[n]).digest() for n in sorted(parts))).hexdigest()
        self.objects[key] = (body, None, f"{etag}-{len(parts)}")
        return answer({"key": key, "bytes": len(body), "etag": f'"{etag}-{len(parts)}"'})


def fake_store(tmp_path, monkeypatch):
    import soma

    monkeypatch.setenv("SOMA_DATA_DIR", str(tmp_path))
    monkeypatch.setenv("SOMA_HUB_URL", "https://hub.example")
    monkeypatch.setenv("SOMA_HUB_TOKEN", "lt_fixture")
    monkeypatch.setattr(soma, "FILE_PART_BYTES", 4)
    store = FakeStore()
    monkeypatch.setattr(soma, "_open_hub_request", store)
    return store


def test_files_put_stores_small_and_large_files_and_get_returns_them(tmp_path, monkeypatch, capsys):
    store = fake_store(tmp_path, monkeypatch)
    for name, body in {"empty": b"", "small": b"abcd", "large": b"0123456789"}.items():
        local, back = tmp_path / f"{name}.bin", tmp_path / f"{name}.back"
        local.write_bytes(body)
        key = f"raw/a b/{name}.bin"
        assert main(["files", "put", key, str(local)]) == 0
        first = json.loads(capsys.readouterr().out)
        assert store.objects[key][0] == body and "existing" not in first
        assert main(["files", "put", key, str(local)]) == 0
        assert json.loads(capsys.readouterr().out) == {**first, "existing": True}
        assert main(["files", "get", key, str(back)]) == 0
        assert json.loads(capsys.readouterr().out)["sha256"] == first["sha256"]
        assert back.read_bytes() == body
        assert main(["files", "get", key, str(back)]) == 1
        capsys.readouterr()


def test_files_put_never_replaces_other_bytes(tmp_path, monkeypatch, capsys):
    store = fake_store(tmp_path, monkeypatch)
    local = tmp_path / "f"
    for before, after in ((b"abcd", b"abce"), (b"0123456789", b"0123456780")):
        local.write_bytes(before)
        key = f"raw/{len(before)}"
        assert main(["files", "put", key, str(local)]) == 0
        local.write_bytes(after)
        assert main(["files", "put", key, str(local)]) == 1
        assert "different bytes" in capsys.readouterr().err
        assert store.objects[key][0] == before


def test_files_put_aborts_a_damaged_large_upload(tmp_path, monkeypatch, capsys):
    store = fake_store(tmp_path, monkeypatch)
    store.spoil = 2
    local = tmp_path / "f"
    local.write_bytes(b"0123456789")
    assert main(["files", "put", "raw/f", str(local)]) == 1
    assert "does not match" in capsys.readouterr().err
    assert store.objects == {} and store.uploads == {}


def test_files_get_leaves_nothing_after_a_short_download(tmp_path, monkeypatch, capsys):
    store = fake_store(tmp_path, monkeypatch)
    store.objects["raw/f"] = (b"abcd", "0" * 64, "x")
    assert main(["files", "get", "raw/f", str(tmp_path / "out")]) == 1
    assert "damaged" in capsys.readouterr().err
    assert not list(tmp_path.glob("out*"))
