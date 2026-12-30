import { expect, test } from "bun:test";
import worker from "../src/main.js";
import { hashToken, ensureAuthReady } from "../src/auth.js";
import { D1Shim } from "./d1shim.js";
import { ChangeSignal } from "../src/changes.js";

// Every D1 call from a Worker is a network round trip (~45 ms from the edge to
// the database), so a replica's read requests must not re-run idempotent setup
// each time: a cold download is hundreds of them. A batch is one round trip.
class Counting extends D1Shim {
  calls = 0;
  statements = []; // every statement's SQL, batched or not
  singles = []; // the ones that travelled alone
  prepare(sql) {
    const stmt = super.prepare(sql);
    for (const name of ["all", "run", "first", "raw"]) {
      const inner = stmt[name].bind(stmt);
      // Statements inside a batch travel in the batch's one round trip.
      stmt[name] = async (...args) => { if (!stmt.batched) { this.calls++; this.singles.push(sql); } this.statements.push(sql); return inner(...args); };
    }
    return stmt;
  }
  async batch(stmts) {
    this.calls++;
    // Marked per statement: a read sent beside a batch still travels alone.
    for (const stmt of stmts) stmt.batched = true;
    return super.batch(stmts);
  }
}

async function hub() {
  const env = { HUB_TOKEN: "root", DB: new Counting(), AUTH_DB: new Counting() };
  env.DB.db.exec("CREATE TABLE people (id TEXT PRIMARY KEY, name TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT)");
  env.DB.db.exec("CREATE TABLE catalog_columns (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, type TEXT, required INTEGER, sort INTEGER, options TEXT, inputs TEXT, default_value TEXT, options_sql TEXT, ref_table TEXT, derived_by TEXT, immutable INTEGER, deprecated INTEGER, created_at TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT)");
  await ensureAuthReady(env.AUTH_DB);
  await env.AUTH_DB.prepare("INSERT INTO _tokens (hash, name, scopes) VALUES (?, ?, ?)").bind(await hashToken("t-device"), "device", "full").run();
  const call = async (path, body) => {
    const pending = [];
    const response = await worker.fetch(new Request(`https://hub.test${path}`, {
      method: "POST", headers: { Authorization: "Bearer t-device", "Content-Type": "application/json" }, body: JSON.stringify(body),
    }), env, { waitUntil: (p) => pending.push(p) });
    const text = await response.text();
    expect({ status: response.status, text: response.status === 200 ? "" : text }).toEqual({ status: 200, text: "" });
    const calls = env.DB.calls + env.AUTH_DB.calls;
    while (pending.length) await pending.shift();
    return calls;
  };
  return { env, call };
}

const columns = ["id", "name", "updated_at", "deleted_at", "hub_at"];
const reads = [
  ["/v1/schema/pull", {}],
  ["/v1/rows/pull", { table: "people", columns, since: "", limit: 200 }],
  ["/v1/cursor", { tables: ["people"] }],
  ["/v1/stats", {}],
];

for (const [path, body] of reads.slice(1)) test(`a warm ${path} answers within a few D1 round trips`, async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b); // the isolate's first requests set up storage
  env.DB.calls = env.AUTH_DB.calls = 0;
  // Before: 30-33, from re-running every CREATE IF NOT EXISTS and the write
  // path's governance setup on each read; then 8, with the generic-state audit
  // (two batches) and the cursor's column probe on every read. Two of these
  // run after the response (the token's last-use stamp and the usage flush).
  expect(await call(path, body)).toBeLessThanOrEqual(4);
});

test("a read audits afresh as soon as the schema changes, and a write audits every time", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  // A tamper only a fresh audit sees: the very next read is denied...
  env.DB.db.exec("CREATE VIEW _governance_fake AS SELECT 1");
  expect((await rawCall(env, "/v1/stats", {})).status).toBe(403);
  // ...and so is a write, which never relies on an earlier verification.
  const denied = await rawCall(env, "/v1/rows/push", { table: "people", columns, rows: [] });
  expect(denied.status).toBe(403);
  env.DB.db.exec("DROP VIEW _governance_fake");
  expect((await rawCall(env, "/v1/stats", {})).status).toBe(200);
});

test("a write's failed audit makes the next read audit afresh too", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  // Catalog contents are data, so the schema stamp reads check does not move,
  // and reads execute no catalog SQL...
  env.DB.db.exec("INSERT INTO catalog_columns (id, tbl, col, type, options_sql) VALUES ('people.x', 'people', 'x', 'select', 'SELECT * FROM _governance_heads')");
  expect((await rawCall(env, "/v1/stats", {})).status).toBe(200);
  // ...but every write audits them, and its denial drops the isolate's verification.
  expect((await rawCall(env, "/v1/rows/push", { table: "people", columns, rows: [] })).status).toBe(403);
  expect((await rawCall(env, "/v1/stats", {})).status).toBe(403);
});

const AUDIT = "SELECT name,type,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name";
const setup = (env) => env.DB.statements.filter((sql) => /\bIF NOT EXISTS\b/.test(sql) && /_governance_/.test(sql));

test("a warm read skips the generic-state audit while the schema is unchanged", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  env.DB.statements = [];
  await call("/v1/cursor", { tables: ["people"] });
  await call("/v1/rows/pull", { table: "people", columns, since: "", limit: 200 });
  expect(env.DB.statements.filter((sql) => sql === AUDIT)).toEqual([]);
});

test("a warm write audits but skips governance setup while the schema is unchanged", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  const push = (name, at) => call("/v1/rows/push", { table: "people", columns: ["id", "name", "updated_at"], rows: [{ id: "a", name, updated_at: at }] });
  // The hub creates its history table on the first push: DDL the next write
  // sets up for, once.
  await push("A", "2026-01-01T00:00:00.000Z");
  await push("A2", "2026-01-01T00:00:00.500Z");
  env.DB.statements = [];
  env.DB.calls = env.AUTH_DB.calls = 0;
  const trips = await push("B", "2026-01-01T00:00:01.000Z");
  expect(env.DB.statements.filter((sql) => sql === AUDIT).length).toBe(1);
  expect(setup(env)).toEqual([]);
  // Before: 42, of which 19 re-ran governance setup that a fingerprint of the
  // audited schema proves unnecessary; then 25, with each schema, catalog and
  // row read of the write path its own round trip. Now those travel in two
  // batches ahead of the committing one; then 11. Now the audit is one batch,
  // the known reads are one batch and the commit reads the arrival stamp.
  expect(trips).toBeLessThanOrEqual(8);
});

test("a warm write on a full estate reads its schema, catalog, rows and references in batches", async () => {
  const { env, call } = await hub();
  env.DB.db.exec(`CREATE TABLE catalog_tables (id TEXT PRIMARY KEY, kind TEXT, deprecated INTEGER, updated_at TEXT, deleted_at TEXT, hub_at TEXT);
    CREATE TABLE catalog_rules (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, kind TEXT, enforce INTEGER, sql TEXT, text TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT);
    CREATE TABLE purges (id TEXT PRIMARY KEY, tbl TEXT, row_id TEXT, col TEXT, purged_at TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT);
    ALTER TABLE people ADD COLUMN boss TEXT; ALTER TABLE people ADD COLUMN peer TEXT; ALTER TABLE people ADD COLUMN teams TEXT;
    CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, members TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT);
    ALTER TABLE catalog_columns ADD COLUMN inverse TEXT;
    INSERT INTO people (id, name) VALUES ('z', 'Zed'); INSERT INTO teams (id, name) VALUES ('t', 'Team'), ('u', 'Other');
    INSERT INTO catalog_columns (id, tbl, col, type, ref_table, inverse) VALUES ('people.name', 'people', 'name', 'text', NULL, NULL),
      ('people.boss', 'people', 'boss', 'ref', 'people', NULL), ('people.peer', 'people', 'peer', 'ref', 'people', NULL),
      ('people.teams', 'people', 'teams', 'multi_ref', 'teams', 'members'), ('teams.members', 'teams', 'members', 'multi_ref', 'people', 'teams');
    INSERT INTO catalog_rules (id, tbl, kind, enforce, sql, text) VALUES ('named', 'people', 'invariant', 1, 'SELECT id FROM changed WHERE name IS NULL', 'A person has a name');`);
  for (const [p, b] of reads) await call(p, b);
  // As a replica pushes: the row with the original history event of its edit.
  const push = (old, name, at) => call("/v1/rows/push", { table: "people", columns: ["id", "name", "boss", "peer", "teams", "updated_at"], rows: [{ id: "a", name, boss: "z", peer: "z", teams: '["t"]', updated_at: at }],
    history: old == null ? [] : [{ id: `e-${name}`, tbl: "people", row_id: "a", col: "name", old, new: name, origin: "replica", created_at: at, updated_at: at }] });
  await push(null, "A", "2026-01-01T00:00:00.000Z");
  await push("A", "A2", "2026-01-01T00:00:00.500Z");
  env.DB.calls = env.AUTH_DB.calls = 0;
  env.DB.singles = [];
  const trips = await push("A2", "B", "2026-01-01T00:00:01.000Z");
  expect(env.DB.db.query("SELECT name FROM people WHERE id = 'a'").get().name).toBe("B");
  expect(env.DB.db.query("SELECT id FROM history WHERE id = 'e-B'").all().length).toBe(1);
  expect(env.DB.db.query("SELECT members FROM teams WHERE id = 't'").get().members).toBe('["a"]');
  // The purge index travels alone, beside the schema batch; the derivation
  // that follows the response asks for the other two.
  expect(env.DB.singles.length).toBe(3);
  // Before: 25 reads travelled alone; then 15 trips, with the audit in two
  // batches, a mirrored pair's three reads and the arrival stamp read back
  // after the commit. Now: token, audit, purge index beside one batch of
  // schema, rows and catalogs, then references and links, history, commit,
  // and the derivation's two.
  expect(trips).toBeLessThanOrEqual(9);
});

test("a push that edits a mirrored link still lands both sides", async () => {
  const { env, call } = await hub();
  env.DB.db.exec(`ALTER TABLE people ADD COLUMN teams TEXT; ALTER TABLE catalog_columns ADD COLUMN inverse TEXT;
    CREATE TABLE teams (id TEXT PRIMARY KEY, name TEXT, members TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT);
    INSERT INTO teams (id, name) VALUES ('t', 'Team'), ('u', 'Other');
    INSERT INTO catalog_columns (id, tbl, col, type, ref_table, inverse) VALUES ('people.name', 'people', 'name', 'text', NULL, NULL),
      ('people.teams', 'people', 'teams', 'multi_ref', 'teams', 'members'), ('teams.members', 'teams', 'members', 'multi_ref', 'people', 'teams');`);
  for (const [p, b] of reads) await call(p, b);
  const push = (old, teams, at) => call("/v1/rows/push", { table: "people", columns: ["id", "name", "teams", "updated_at"], rows: [{ id: "a", name: "A", teams, updated_at: at }],
    history: old == null ? [] : [{ id: `e-${at}`, tbl: "people", row_id: "a", col: "teams", old, new: teams, origin: "replica", created_at: at, updated_at: at }] });
  await push(null, '["t"]', "2026-01-01T00:00:00.000Z");
  // "ghost" names no row: the hub drops it and keeps the real link.
  await push('["t"]', '["t","u","ghost"]', "2026-01-01T00:00:01.000Z");
  expect(env.DB.db.query("SELECT teams FROM people WHERE id = 'a'").get().teams).toBe('["t","u"]');
  expect(env.DB.db.query("SELECT id, members FROM teams ORDER BY id").all()).toEqual([{ id: "t", members: '["a"]' }, { id: "u", members: '["a"]' }]);
  await push('["t","u"]', '["u"]', "2026-01-01T00:00:02.000Z");
  expect(env.DB.db.query("SELECT id, members FROM teams ORDER BY id").all()).toEqual([{ id: "t", members: "[]" }, { id: "u", members: '["a"]' }]);
});

// A new isolate over an already set-up database: production spreads requests
// over many isolates, so most writes land on one that has never written.
function newIsolate(env) {
  const fresh = new Counting();
  fresh.db.close();
  fresh.db = env.DB.db;
  env.DB = fresh;
}

test("a new isolate's first write runs governance setup, then one audit", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  const push = (name, at) => call("/v1/rows/push", { table: "people", columns: ["id", "name", "updated_at"], rows: [{ id: "a", name, updated_at: at }] });
  await push("A", "2026-01-01T00:00:00.000Z");
  await push("A2", "2026-01-01T00:00:00.500Z");
  newIsolate(env);
  env.DB.statements = [];
  await push("B", "2026-01-01T00:00:01.000Z");
  expect(env.DB.statements.filter((sql) => sql === AUDIT).length).toBe(1);
});

test("a new isolate's governance setup costs a handful of round trips", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  const push = (name, at) => call("/v1/rows/push", { table: "people", columns: ["id", "name", "updated_at"], rows: [{ id: "a", name, updated_at: at }] });
  await push("A", "2026-01-01T00:00:00.000Z");
  await push("A2", "2026-01-01T00:00:00.500Z");
  newIsolate(env);
  env.DB.calls = 0;
  await push("B", "2026-01-01T00:00:01.000Z");
  const first = env.DB.calls;
  env.DB.calls = 0;
  await push("C", "2026-01-01T00:00:02.000Z");
  // Before: 21 more than a warm write - each idempotent CREATE and continuity
  // read was its own round trip, plus a second audit. A warm audit is one
  // batch (it knows which catalog reads to send along) and so are its schema,
  // row and catalog reads (it knows the tables); a new isolate needs two of each.
  // One more checks that column definitions have their current table name.
  expect(first - env.DB.calls).toBeLessThanOrEqual(11);
});

test("a write after out-of-band DDL runs governance setup again", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  const push = (table, at) => call("/v1/rows/push", { table, columns: ["id", "name", "updated_at"], rows: [{ id: "a", name: "A", updated_at: at }] });
  await push("people", "2026-01-01T00:00:00.000Z");
  const guards = (t) => env.DB.db.query(`SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='${t}' AND name GLOB '_governance_rows_*'`).all().length;
  expect(guards("people")).toBe(3);
  // A guard removed behind the hub's back is back after the next write.
  const guard = env.DB.db.query("SELECT name FROM sqlite_master WHERE name GLOB '_governance_rows_*_update' AND tbl_name='people'").get().name;
  env.DB.db.exec(`DROP TRIGGER "${guard}"`);
  await push("people", "2026-01-01T00:00:01.000Z");
  expect(guards("people")).toBe(3);
  // So is a guard for a table another isolate's replay created.
  env.DB.db.exec("CREATE TABLE later2 (id TEXT PRIMARY KEY, name TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT)");
  await push("people", "2026-01-01T00:00:02.000Z");
  expect(guards("later2")).toBe(3);
});

test("a cursor read after a schema replay still sees the new table", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  // Asked before it exists: the isolate now remembers 'later' as missing.
  expect((await (await rawCall(env, "/v1/cursor", { tables: ["people", "later"] })).json()).tables).toEqual({ people: "", later: "" });
  await call("/v1/schema/push", { entries: [{ applied_at: "2026-01-01T00:00:00.000Z", ddl: "CREATE TABLE later (id TEXT PRIMARY KEY, name TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT)" }] });
  env.DB.db.exec("INSERT INTO later VALUES ('a','A','2026-01-02T00:00:00.000Z',NULL,'2026-01-02T00:00:00.000Z')");
  const marks = await (await rawCall(env, "/v1/cursor", { tables: ["people", "later"] })).json();
  expect(marks.tables).toEqual({ people: "", later: "2026-01-02T00:00:00.000Z" });
});

async function rawCall(env, path, body) {
  return worker.fetch(new Request(`https://hub.test${path}`, {
    method: "POST", headers: { Authorization: "Bearer t-device", "Content-Type": "application/json" }, body: JSON.stringify(body),
  }), env, { waitUntil() {} });
}

test("write routes still install governance storage for tables created after the isolate warmed up", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  env.DB.db.exec("CREATE TABLE later (id TEXT PRIMARY KEY, name TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT)");
  await call("/v1/rows/push", { table: "later", columns: ["id", "name", "updated_at"], rows: [{ id: "a", name: "A", updated_at: "2026-01-01T00:00:00.000Z" }] });
  const triggers = env.DB.db.query("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='later' AND name GLOB '_governance_rows_*'").all();
  expect(triggers.length).toBeGreaterThan(0);
});

// --- subscription long polls -------------------------------------------------
// Page Archiver and Media Center's offline job each hold ~120 polls an hour.
// Re-reading the subscription and its events every second cost three D1
// statements per held second; a held poll waits on the change signal instead.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function changeSignal() {
  const data = new Map(), loading = [];
  const signal = new ChangeSignal({
    storage: { get: async (k) => data.get(k), put: async (k, v) => void data.set(k, v) },
    blockConcurrencyWhile: (fn) => loading.push(fn()),
    getWebSockets: () => [],
  });
  await Promise.all(loading);
  return { idFromName: (name) => name, get: () => ({ fetch: (url, init) => signal.fetch(new Request(url, init)) }) };
}

async function subscribed() {
  const { env, call } = await hub();
  env.CHANGES = await changeSignal();
  env.DB.db.exec("CREATE TABLE catalog_tables (id TEXT PRIMARY KEY, kind TEXT, deleted_at TEXT); INSERT INTO catalog_tables VALUES ('people', 'table', NULL)");
  const created = await worker.fetch(new Request("https://hub.test/v1/subscriptions", {
    method: "POST", headers: { Authorization: "Bearer root" },
    body: JSON.stringify({ label: "Cost", start: "now", sources: [{ table: "people", columns: ["name"] }] }),
  }), env, { waitUntil() {} });
  const { id } = await created.json();
  await env.AUTH_DB.prepare("INSERT INTO _tokens (hash, name, scopes) VALUES (?, ?, ?)")
    .bind(await hashToken("t-consumer"), "consumer", `subscriptions:consume:${id},tables:read:people`).run();
  const poll = (wait, signal) => worker.fetch(new Request(`https://hub.test/v1/subscriptions/${id}/events?wait=${wait}`, {
    headers: { Authorization: "Bearer t-consumer" }, signal,
  }), env, { waitUntil() {} });
  const bump = (tables) => env.CHANGES.get().fetch("https://change-signal/", { method: "POST", body: JSON.stringify({ tables }) });
  expect((await poll(0)).status).toBe(200); // the isolate's first poll
  return { env, id, poll, bump, call };
}

test("an idle subscription long poll reads D1 a constant number of times, not three a second", async () => {
  const { env, id, poll } = await subscribed();
  env.DB.statements = [];
  const started = Date.now();
  const response = await poll(3);
  expect(await response.json()).toEqual({ subscription_id: id, delivery_id: null, through_seq: "0", events: [] });
  expect(Date.now() - started).toBeGreaterThanOrEqual(2900);
  console.log(`idle 3 s subscription poll: statements=${env.DB.statements.length}`);
  // Before: 14 - the route's own load, then the subscription and its events
  // re-read at 0, 1, 2 and 3 s. Now: the load, a check at the start and one at
  // the deadline.
  expect(env.DB.statements.length).toBeLessThanOrEqual(8);
});

test("commits to unwatched tables do not wake a held subscription poll", async () => {
  const { env, poll, bump } = await subscribed();
  env.DB.statements = [];
  const held = poll(2);
  for (let i = 0; i < 5; i++) { await sleep(200); await bump(["notes"]); }
  expect((await (await held).json()).events).toEqual([]);
  expect(env.DB.statements.length).toBeLessThanOrEqual(8);
});

test("a commit to a watched table wakes a held subscription poll at once", async () => {
  const { poll, call } = await subscribed();
  const started = Date.now();
  const held = poll(5);
  await sleep(200);
  await call("/v1/rows/push", { table: "people", columns: ["id", "name", "updated_at"], rows: [{ id: "a", name: "Ada", updated_at: "2026-01-01T00:00:00.000Z" }] });
  const body = await (await held).json();
  expect(body.events.map((e) => e.changes)).toEqual([[{ column: "name", old_value: null, new_value: "Ada" }]]);
  // Before: the next once-a-second re-read found it, about 1 s in.
  expect(Date.now() - started).toBeLessThan(800);
});

test("a cancelled subscription poll stops waiting and answers 499", async () => {
  const { poll } = await subscribed();
  const controller = new AbortController(), started = Date.now();
  const held = poll(5, controller.signal);
  await sleep(100);
  controller.abort();
  const response = await held;
  expect(response.status).toBe(499);
  expect(await response.json()).toEqual({ error: "request_cancelled" });
  expect(Date.now() - started).toBeLessThan(1000);
});

test("a prefetch never replaces a read the write already relied on", async () => {
  const { checkedReads } = await import("../src/write.js");
  const db = new D1Shim();
  db.db.exec("CREATE TABLE t (id TEXT); INSERT INTO t VALUES ('a')");
  const view = checkedReads(db);
  expect((await view.prepare("SELECT id FROM t").all()).results).toEqual([{ id: "a" }]);
  db.db.exec("INSERT INTO t VALUES ('b')");
  await view.prefetch([["SELECT id FROM t", [], false], ["SELECT count(*) AS n FROM t", [], true]]);
  expect((await view.prepare("SELECT id FROM t").all()).results).toEqual([{ id: "a" }]);
  expect(await view.prepare("SELECT count(*) AS n FROM t").first()).toEqual({ n: 2 });
  await view.prefetch([]); // nothing to ask is no round trip
});

test("a push names the attached history events the hub now holds", async () => {
  const { env } = await hub();
  env.DB.db.exec(`CREATE TABLE catalog_rules (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, kind TEXT, enforce INTEGER, sql TEXT, text TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT);
    INSERT INTO catalog_rules (id, tbl, kind, enforce, sql, text) VALUES ('short', 'people', 'invariant', 1, 'SELECT id FROM changed WHERE length(name) > 5', 'Names are short');`);
  const event = (id, row_id, old, name, at) => ({ id, tbl: "people", row_id, col: "name", old, new: name, origin: "replica", created_at: at, updated_at: at });
  const push = async (rows, history) => (await rawCall(env, "/v1/rows/push", { table: "people", columns: ["id", "name", "updated_at"], rows, history })).json();
  const at = (s) => `2026-01-01T00:00:0${s}.000Z`;
  expect((await push([{ id: "a", name: "A", updated_at: at(0) }, { id: "b", name: "B", updated_at: at(0) }], [])).history_stored).toBeUndefined();
  // The rejected row's event is not stored, so the replica keeps it.
  const out = await push([{ id: "a", name: "A2", updated_at: at(1) }, { id: "b", name: "too long", updated_at: at(1) }],
    [event("e1", "a", "A", "A2", at(1)), event("e2", "b", "B", "too long", at(1))]);
  expect(out.rejected.map((r) => r.id)).toEqual(["b"]);
  expect(out.history_stored).toEqual(["e1"]);
  expect(env.DB.db.query("SELECT id FROM history WHERE id IN ('e1','e2')").all()).toEqual([{ id: "e1" }]);
  // Text cells need no scratch copy to compare an event with the stored change: that was a write trip of its own.
  env.DB.statements = [];
  expect((await push([{ id: "a", name: "A3", updated_at: at(2) }], [event("e3", "a", "A2", "A3", at(2))])).history_stored).toEqual(["e3"]);
  expect(env.DB.statements.filter((sql) => /_changes"? \(row_id/.test(sql))).toEqual([]);
  expect(env.DB.db.query("SELECT origin, old, new FROM history WHERE row_id = 'a' AND new = 'A3'").all()).toEqual([{ origin: "replica", old: "A2", new: "A3" }]);
});

test("a warm write audits in one round trip and still reads the catalog's SQL", async () => {
  const { env, call } = await hub();
  env.DB.db.exec("CREATE TABLE catalog_rules (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, kind TEXT, enforce INTEGER, sql TEXT, text TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT)");
  for (const [p, b] of reads) await call(p, b);
  const push = (name, at) => rawCall(env, "/v1/rows/push", { table: "people", columns: ["id", "name", "updated_at"], rows: [{ id: "a", name, updated_at: at }] });
  const at = (s) => `2026-01-01T00:00:0${s}.000Z`;
  expect((await push("A", at(0))).status).toBe(200);
  expect((await push("B", at(1))).status).toBe(200);
  let batches = [];
  const batch = env.DB.batch.bind(env.DB);
  env.DB.batch = (stmts) => { batches.push(stmts.map((s) => s.sql)); return batch(stmts); };
  expect((await push("C", at(2))).status).toBe(200);
  const audits = () => batches.filter((sqls) => sqls.some((sql) => sql === AUDIT || /^SELECT sql FROM catalog_rules$/.test(sql)));
  expect(audits().length).toBe(1);
  expect(audits()[0]).toContain("SELECT sql FROM catalog_rules");
  // Catalog SQL that names private storage is still refused, on that one batch.
  env.DB.db.exec("INSERT INTO catalog_rules (id, tbl, kind, enforce, sql) VALUES ('bad', 'people', 'invariant', 1, 'SELECT id FROM _governance_history')");
  expect((await push("D", at(3))).status).toBe(403);
  env.DB.db.exec("DELETE FROM catalog_rules");
  expect((await push("D", at(3))).status).toBe(200);
  // A catalog table dropped since the last audit: the audit asks again without it.
  env.DB.db.exec("DROP TABLE catalog_rules");
  batches = [];
  expect((await push("E", at(4))).status).toBe(200);
  expect(audits().at(-1)).not.toContain("SELECT sql FROM catalog_rules");
  expect(env.DB.db.query("SELECT name FROM people WHERE id = 'a'").get().name).toBe("E");
});

test("a push reports the arrival stamp its commit stored, without reading it back", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  const push = async (rows) => (await rawCall(env, "/v1/rows/push", { table: "people", columns: ["id", "name", "updated_at"], rows })).json();
  const first = await push([{ id: "a", name: "A", updated_at: "2026-01-01T00:00:01.000Z" }]);
  env.DB.singles = [];
  // A stale row is accepted and changes nothing: it reports the stamp already stored.
  const stale = await push([{ id: "a", name: "old", updated_at: "2026-01-01T00:00:00.000Z" }]);
  expect(stale.hub_at).toBe(first.hub_at);
  const out = await push([{ id: "a", name: "A2", updated_at: "2026-01-01T00:00:02.000Z" }, { id: "b", name: "B", updated_at: "2026-01-01T00:00:02.000Z" }]);
  expect(out.hub_at).toBe(env.DB.db.query("SELECT max(hub_at) AS t FROM people").get().t);
  expect(out.hub_at > first.hub_at).toBe(true);
  expect(env.DB.singles.filter((sql) => /max\(hub_at\)/.test(sql))).toEqual([]);
});

test("X-Timing asks for a Server-Timing header with one entry per D1 round trip", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  const post = (headers) => worker.fetch(new Request("https://hub.test/v1/cursor", {
    method: "POST", headers: { Authorization: "Bearer t-device", "Content-Type": "application/json", ...headers }, body: JSON.stringify({ tables: ["people"] }),
  }), env, { waitUntil() {} });
  expect((await post({})).headers.get("Server-Timing")).toBeNull();
  env.DB.calls = env.AUTH_DB.calls = 0;
  const timed = await post({ "X-Timing": "1" });
  expect(timed.status).toBe(200);
  const entries = timed.headers.get("Server-Timing").split(", ");
  expect(entries[0]).toMatch(/^total;dur=\d+$/);
  expect(entries[1]).toMatch(/^d1;dur=\d+;desc="\d+ trips"$/);
  expect(entries.slice(2).every((e) => /^t\d+;dur=\d+;desc="(DB|AUTH_DB) x\d+ @\d+ [A-Za-z0-9_ *().=:\/]*"$/.test(e))).toBe(true);
  expect(entries.slice(2).some((e) => e.includes(":SELECT "))).toBe(true);
  // At least the token lookup and the cursor read; the usage flush follows the response.
  expect(entries.length - 2).toBeGreaterThanOrEqual(2);
  expect(entries.length - 2).toBeLessThanOrEqual(env.DB.calls + env.AUTH_DB.calls);
  // It names SQL, so a narrower token gets none.
  await env.AUTH_DB.prepare("INSERT INTO _tokens (hash, name, scopes) VALUES (?, ?, ?)").bind(await hashToken("t-narrow"), "narrow", "tables:read").run();
  const narrow = await worker.fetch(new Request("https://hub.test/v1/cursor", { method: "POST", headers: { Authorization: "Bearer t-narrow", "X-Timing": "1" }, body: JSON.stringify({ tables: ["people"] }) }), env, { waitUntil() {} });
  expect([narrow.status, narrow.headers.get("Server-Timing")]).toEqual([200, null]);
  // Never without a valid token.
  const anonymous = await worker.fetch(new Request("https://hub.test/v1/cursor", { method: "POST", headers: { "X-Timing": "1" }, body: "{}" }), env, { waitUntil() {} });
  expect(anonymous.headers.get("Server-Timing")).toBeNull();
});

test("a new isolate creates only the arrival indexes the database lacks", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  expect(env.DB.db.query("SELECT name FROM sqlite_master WHERE name = 'people_hub_at'").all().length).toBe(1);
  newIsolate(env);
  await call("/v1/cursor", { tables: ["people"] });
  expect(env.DB.statements.filter((sql) => /^CREATE INDEX/.test(sql))).toEqual([]);
  // A table that arrived since still gets its index from the next new isolate.
  env.DB.db.exec("CREATE TABLE notes (id TEXT PRIMARY KEY, updated_at TEXT, deleted_at TEXT, hub_at TEXT)");
  newIsolate(env);
  await call("/v1/cursor", { tables: ["people"] });
  expect(env.DB.statements.filter((sql) => /^CREATE INDEX/.test(sql))).toEqual(['CREATE INDEX IF NOT EXISTS "notes_hub_at" ON "notes" (hub_at)']);
});

test("a push's subscription trigger checks travel with its other reads, and the audit overlaps them", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  const push = (name, at) => call("/v1/rows/push", { table: "people", columns: ["id", "name", "updated_at"], rows: [{ id: "a", name, updated_at: at }] });
  await push("A", "2026-01-01T00:00:00.000Z");
  env.DB.db.exec("CREATE TABLE catalog_tables (id TEXT PRIMARY KEY, kind TEXT, deleted_at TEXT); INSERT INTO catalog_tables VALUES ('people', 'table', NULL)");
  const created = await worker.fetch(new Request("https://hub.test/v1/subscriptions", {
    method: "POST", headers: { Authorization: "Bearer root" },
    body: JSON.stringify({ label: "Cost", start: "now", sources: [{ table: "people", columns: ["name"] }] }),
  }), env, { waitUntil() {} });
  expect(created.status).toBe(201);
  await push("A2", "2026-01-01T00:00:01.000Z");
  await push("A3", "2026-01-01T00:00:02.000Z");
  env.DB.singles = [];
  const order = [], batch = env.DB.batch.bind(env.DB);
  env.DB.batch = async (stmts) => { const sqls = stmts.map((s) => s.sql); order.push(["start", sqls]); const out = await batch(stmts); order.push(["end", sqls]); return out; };
  await push("B", "2026-01-01T00:00:03.000Z");
  expect(env.DB.db.query("SELECT name FROM people WHERE id = 'a'").get().name).toBe("B");
  expect(env.DB.db.query("SELECT count(*) AS n FROM _change_events").get().n).toBeGreaterThan(0);
  // Only the purge index travels alone on the response path (the derivation's two follow it).
  expect(env.DB.singles.filter((sql) => /_change_subscriptions/.test(sql))).toEqual([]);
  // The known reads are in flight before the audit has answered.
  const at = (kind, test) => order.findIndex(([k, sqls]) => k === kind && sqls.some(test));
  expect(at("start", (sql) => sql.startsWith("SELECT name, sql, type FROM sqlite_master"))).toBeLessThan(at("end", (sql) => sql === AUDIT));
  expect(at("start", (sql) => sql.startsWith("SELECT name, sql, type FROM sqlite_master"))).toBeGreaterThan(-1);
});

test("a table's STRICT option is read from its stored statement", async () => {
  const { strictTable } = await import("../src/history.js");
  const db = new D1Shim().db;
  const cases = [
    "CREATE TABLE a (id TEXT PRIMARY KEY, n INTEGER) STRICT",
    "CREATE TABLE b (id TEXT PRIMARY KEY, n INTEGER)",
    "CREATE TABLE c (id TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID, strict",
    "CREATE TABLE d (id TEXT PRIMARY KEY, n INTEGER) WITHOUT ROWID",
    'CREATE TABLE e (id TEXT PRIMARY KEY, "strict" TEXT, [x) STRICT] TEXT DEFAULT \') STRICT\', y TEXT CHECK (y <> \'it\'\'s) STRICT\'))',
    "CREATE TABLE f (id TEXT PRIMARY KEY -- ) STRICT\n, n INTEGER /* ) STRICT */) /* not STRICT */ -- STRICT",
    "CREATE TABLE g (id TEXT PRIMARY KEY, n INT) /* ) */ STRICT -- (yes)",
  ];
  for (const sql of cases) db.exec(sql);
  for (const { name, sql } of db.query("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all())
    expect([name, strictTable(sql)]).toEqual([name, !!db.query("SELECT strict FROM pragma_table_list(?) WHERE schema = 'main'").get(name).strict]);
  expect(db.query("SELECT count(*) AS n FROM pragma_table_list WHERE schema = 'main' AND strict AND name <> 'sqlite_schema'").get().n).toBe(3);
});

test("the write audit does not download every table's statement once per column", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  const push = (name, s) => call("/v1/rows/push", { table: "people", columns: ["id", "name", "updated_at"], rows: [{ id: "a", name, updated_at: `2026-01-01T00:00:0${s}.000Z` }] });
  await push("A", 0); // creates the history table, which setup follows once
  await push("B", 1);
  env.DB.statements = [];
  await push("C", 2);
  expect(env.DB.statements.filter((sql) => /SELECT m\.name AS tbl,m\.sql,p\.name AS col/.test(sql))).toEqual([]);
  expect(env.DB.statements.some((sql) => sql.includes("substr(m.sql,1,64) AS sql,p.name AS col"))).toBe(true);
});

test("the hub indexes the catalog by table, so a write's catalog reads seek instead of scanning", async () => {
  const { env, call } = await hub();
  env.DB.db.exec("CREATE TABLE catalog_rules (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, kind TEXT, enforce INTEGER, sql TEXT, text TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT)");
  for (const [p, b] of reads) await call(p, b);
  const plan = (sql) => env.DB.db.query(`EXPLAIN QUERY PLAN ${sql}`).all("people").map((r) => r.detail).join("; ");
  expect(plan("SELECT * FROM catalog_columns WHERE deleted_at IS NULL AND tbl = ? ORDER BY sort, col")).toContain("USING INDEX catalog_columns_tbl");
  expect(plan("SELECT * FROM catalog_rules WHERE deleted_at IS NULL AND tbl=? AND kind='invariant' AND enforce=1 ORDER BY id")).toContain("USING INDEX catalog_rules_tbl");
});

test("read guards share statements: D1 spends milliseconds on each statement of a batch", async () => {
  const { readGuards, checkedReads } = await import("../src/write.js");
  const db = new D1Shim();
  db.db.exec("CREATE TABLE t (id TEXT PRIMARY KEY, n REAL, body TEXT)");
  for (let i = 0; i < 40; i++) db.db.query("INSERT INTO t VALUES (?, ?, ?)").run(`r${i}`, i === 7 ? 7.5 : i, "x".repeat(50));
  const view = checkedReads(db, new Map());
  for (let i = 0; i < 40; i++) await view.prepare("SELECT * FROM t WHERE id = ?").bind(`r${i}`).all();
  await view.prepare("SELECT * FROM t WHERE id = ?").bind("absent").all();
  await view.prepare("SELECT * FROM t ORDER BY id").all();
  const guards = readGuards(db, view.reads);
  expect(guards.length).toBeLessThanOrEqual(9);
  await db.batch(guards);
  // Any one read moving fails the batch, wherever its guard was packed.
  for (const [change, undo] of [["UPDATE t SET n = 5 WHERE id = 'r0'", "UPDATE t SET n = 0 WHERE id = 'r0'"], ["UPDATE t SET n = 7.25 WHERE id = 'r7'", "UPDATE t SET n = 7.5 WHERE id = 'r7'"],
    ["UPDATE t SET body = 'y' WHERE id = 'r39'", `UPDATE t SET body = '${"x".repeat(50)}' WHERE id = 'r39'`],
    ["INSERT INTO t VALUES ('absent', 1, '')", "DELETE FROM t WHERE id = 'absent'"],
    // A lost row leaves only expected rows the result lacks: the count catches it.
    ["DELETE FROM t WHERE id = 'r20'", `INSERT INTO t VALUES ('r20', 20, '${"x".repeat(50)}')`],
    ["INSERT INTO t VALUES ('r99', 99, 'new')", "DELETE FROM t WHERE id = 'r99'"]]) {
    db.db.exec(change);
    let error = null;
    try { await db.batch(readGuards(db, view.reads)); } catch (e) { error = e; }
    db.db.exec(undo);
    expect([change, /integer overflow/.test(String(error))]).toEqual([change, true]);
    await db.batch(readGuards(db, view.reads));
  }
  // Bound parameters stay within D1's 100 a statement.
  const wide = checkedReads(db, new Map());
  for (let i = 0; i < 60; i++) await wide.prepare(`SELECT ${Array(13).fill("?").join("+")} AS a, id FROM t WHERE id = ?`).bind(...Array(13).fill(i), `r${i % 40}`).all();
  const bound = [], prepare = db.prepare.bind(db);
  db.prepare = (sql) => { const stmt = prepare(sql), bind = stmt.bind.bind(stmt); stmt.bind = (...args) => { bound.push(args.length); return bind(...args); }; return stmt; };
  const packed = readGuards(db, wide.reads);
  expect(packed.length).toBeLessThanOrEqual(12);
  expect(Math.max(...bound)).toBeLessThanOrEqual(99);
  expect(Math.max(...bound)).toBeGreaterThan(50);
  await db.batch(packed);
});

test("a field merge reads its stored rows with the push's other reads, not on a trip of its own", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  const push = async (body) => (await rawCall(env, "/v1/rows/push", { table: "people", columns: ["id", "name", "updated_at"], ...body })).json();
  await push({ rows: [{ id: "a", name: "A", updated_at: "2026-01-01T00:00:01.000Z" }] });
  await push({ rows: [{ id: "a", name: "A1", updated_at: "2026-01-01T00:00:02.000Z" }] });
  env.DB.singles = [];
  const out = await push({ rows: [{ id: "a", name: "B", updated_at: "2026-01-01T00:00:03.000Z" }],
    edits: { a: { strict: true, updated_at: "2026-01-01T00:00:02.000Z", fields: { name: "A1" } } } });
  expect(out).toMatchObject({ upserted: 1, rejected: [], merged: [{ id: "a", name: "B" }] });
  expect(env.DB.singles.filter((sql) => /FROM "people"/.test(sql))).toEqual([]);
});

test("an unchanged schema is not checked object by object again, and any change is", async () => {
  const { env, call } = await hub();
  for (const [p, b] of reads) await call(p, b);
  const push = () => rawCall(env, "/v1/rows/push", { table: "people", columns, rows: [] });
  expect((await push()).status).toBe(200);
  expect((await push()).status).toBe(200);
  // The check is a pure function of the schema it read; out-of-band DDL is a different schema.
  env.DB.db.exec("CREATE TRIGGER sneaky AFTER INSERT ON people BEGIN DELETE FROM _governance_history; END");
  expect((await push()).status).toBe(403);
  expect((await push()).status).toBe(403);
  env.DB.db.exec("DROP TRIGGER sneaky");
  expect((await push()).status).toBe(200);
  // A column added to a guarded table changes what its triggers must be.
  env.DB.db.exec("ALTER TABLE people ADD COLUMN extra TEXT");
  expect([200, 403]).toContain((await push()).status);
  const { checkedObjects } = await import("../src/governance-isolation.js");
  const before = checkedObjects();
  expect((await push()).status).toBe(200);
  expect((await push()).status).toBe(200);
  expect(checkedObjects()).toBe(before);
});
