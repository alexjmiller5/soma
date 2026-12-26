"""A quiet `soma sync` costs one hub request and little else."""

import json
import os
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

import soma
from soma import HttpHub, LocalHub, background, execute_sql, init, sync


def _hub(drop_after_reply=False):
    """An HTTP/1.1 hub that answers /v1/cursor and records each request's socket."""
    sockets = []

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):
            self.rfile.read(int(self.headers["Content-Length"]))
            sockets.append(self.client_address)
            payload = json.dumps({"max_hub_at": "", "tables": {}, "schema": 0}).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
            # closes without saying so, as a server does to a connection it kept too long
            self.close_connection = drop_after_reply

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return HttpHub(f"http://127.0.0.1:{server.server_port}"), sockets, server


def test_repeatable_requests_share_one_connection():
    hub, sockets, server = _hub()
    try:
        hub.marks([])
        hub.marks([])
    finally:
        server.shutdown()
    assert len(sockets) == 2 and len(set(sockets)) == 1


def test_a_kept_connection_the_hub_closed_is_replaced_within_the_request():
    hub, sockets, server = _hub(drop_after_reply=True)
    try:
        hub.marks([])
        time.sleep(0.1)  # the server's close reaches this side
        assert hub.marks([])[0] == ""
    finally:
        server.shutdown()
    assert len(set(sockets)) == 2


def test_a_long_idle_connection_is_not_trusted(monkeypatch):
    hub, sockets, server = _hub()
    try:
        hub.marks([])
        monkeypatch.setattr(soma, "KEEP_SECONDS", 0)
        hub.marks([])
    finally:
        server.shutdown()
    assert len(set(sockets)) == 2


def test_a_quiet_round_skips_the_whole_table_reads(tmp_path, monkeypatch):
    path = tmp_path / "soma.db"
    init(path)
    execute_sql(path, "CREATE TABLE t (id TEXT PRIMARY KEY, updated_at TEXT, deleted_at TEXT)")
    execute_sql(path, "INSERT INTO t (id, updated_at) VALUES ('a', '2026-01-01T00:00:00.000Z')")
    hub = LocalHub(tmp_path / "hub.db")
    sync(path, hub)
    sync(path, hub)  # the echo of our own push

    def boom(*args, **kwargs):
        raise AssertionError("a quiet round read a whole table")

    monkeypatch.setattr(soma, "_push_order", boom)
    monkeypatch.setattr(soma, "_purge_index", boom)
    monkeypatch.setattr(hub, "rows_pull", boom)  # not even the table at the cursor
    assert sync(path, hub) == {"pushed": 0, "pulled": 0, "ddl_applied": 0, "rejected": []}

    monkeypatch.undo()
    # another replica's row lands in the very millisecond of our cursor
    mark = execute_sql(tmp_path / "hub.db", "SELECT max(hub_at) AS m FROM t")[0]["m"]
    with soma.connect(tmp_path / "hub.db") as conn:
        conn.execute(
            "INSERT INTO t (id, updated_at, hub_at) VALUES ('late', '2026-01-02T00:00:00.000Z', ?)",
            (mark,),
        )
    assert sync(path, hub)["pulled"] == 1
    assert sync(path, hub)["pulled"] == 0
    execute_sql(path, "UPDATE t SET updated_at = '2030-01-01T00:00:00.000Z' WHERE id = 'a'")
    assert sync(path, hub)["pushed"] == 1


@pytest.fixture
def delegated_runner(tmp_path, request):
    from test_background import delegated_runner as fixture

    yield from fixture.__wrapped__(tmp_path, request)


def test_a_requested_sync_does_not_wait_for_the_runner_tick(delegated_runner):
    data, _, _ = delegated_runner
    background.request_sync(data)
    start = time.monotonic()
    for _ in range(4):
        background.request_sync(data)
    assert time.monotonic() - start < 2  # four ticks alone would be about 4 s


def test_http_push_reports_the_history_the_hub_stored(monkeypatch):
    hub = HttpHub("https://hub.test")
    replies = iter([{"upserted": 1, "rejected": [], "history_stored": ["e1"]}])
    monkeypatch.setattr(hub, "_post", lambda route, body: next(replies))
    out = hub.rows_push("t", ["id"], [{"id": "a"}], history=[{"id": "e1", "row_id": "a"}])
    assert out == {"upserted": 1, "rejected": [], "history_stored": ["e1"]}


def test_history_the_hub_stored_from_an_attachment_is_not_pushed_again(tmp_path):
    hub = LocalHub(init(tmp_path / "hub.db"))
    soma.create_table(hub.path, "items", ["name:text!"])
    path = init(tmp_path / "soma.db")
    hub.rows_push(
        "items",
        ["id", "name", "updated_at"],
        [{"id": i, "name": "A", "updated_at": "2025-01-01T00:00:00.000Z"} for i in "ab"],
    )
    sync(path, hub)
    execute_sql(path, "UPDATE items SET name='B' WHERE id='a'")
    execute_sql(path, "UPDATE items SET name='C' WHERE id='b'")
    first, second = (
        execute_sql(path, f"SELECT id FROM history WHERE row_id='{i}'")[0]["id"] for i in "ab"
    )
    real, sent = hub.rows_push, []

    def rows_push(table, columns, rows, *, history=None):
        sent.append((table, sorted(r["id"] for r in rows)))
        out = real(table, columns, rows, history=history)
        # this hub answers for only one of the two attached events
        return {**out, "history_stored": [first]} if history else out

    hub.rows_push = rows_push
    assert sync(path, hub)["rejected"] == []
    assert ("items", ["a", "b"]) in sent and ("history", [second]) in sent
    assert len(execute_sql(hub.path, "SELECT id FROM history")) == 2


def test_a_delegated_round_is_handed_over_without_waiting_on_a_timer(tmp_path, monkeypatch):
    """Timers in a launchd job or an agent's shell fire tens to hundreds of
    milliseconds late, so the request and its reply are announced through FIFOs."""
    import select
    import threading

    data = tmp_path
    background.write_json(data / "background.json", {"enabled": True})
    monkeypatch.setattr(
        background, "status", lambda _: {"enabled": True, "running": True, "state": "idle"}
    )
    background.write_json(data / "background-status.json", {"sync_requests": 1})
    wake = background._listen(data / "sync-wake.fifo")
    assert wake is not None
    served = []

    def runner():
        # Blocks on the wake FIFO alone: no polling of the request file.
        ready, _, _ = select.select([wake], [], [], 10)
        served.append(bool(ready))
        request_id = background._sync_request(data)
        background._reply(data, request_id, {"stats": {"pushed": 0}})

    thread = threading.Thread(target=runner)
    thread.start()
    real = select.select
    # Every short timer fires late, as it does under launchd.
    monkeypatch.setattr(
        background.select, "select", lambda r, w, x, t: real(r, w, x, t if t >= 1 else 1.5)
    )
    start = time.monotonic()
    assert background.request_sync(data, timeout=10) == {"pushed": 0}
    assert time.monotonic() - start < 1
    thread.join()
    os.close(wake)
    assert served == [True]
    # Neither side leaves a request behind, and a missing listener is not an error.
    assert not (data / "sync-request.json").exists()
    background._wake(data / "absent.fifo")
    (data / "plain").write_text("")
    background._wake(data / "plain")
    assert (data / "plain").read_text() == ""


def test_a_nudge_ends_a_listener_wait_without_reporting_a_change():
    listener = soma.RemoteChanges(object())
    listener.nudge()
    start = time.monotonic()
    assert listener.wait(5) is False
    assert time.monotonic() - start < 1
    assert listener.take() is False
    listener._changed.set()
    assert listener.wait(5) is True
