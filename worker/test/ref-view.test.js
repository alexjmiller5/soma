// A reference column may point at a read-only SQL view whose rows have an id.
import { expect, test } from "bun:test";
import { D1Shim } from "./d1shim.js";
import { ROUTES } from "../src/index.js";
import worker from "../src/main.js";
import { validatePush } from "../src/validate.js";

const at = (s) => `2026-01-01T00:00:${String(s).padStart(2, "0")}.000Z`;
const sync = "created_at TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT";

function hub() {
  const db = new D1Shim();
  db.db.exec(`
    CREATE TABLE catalog_tables (id TEXT PRIMARY KEY, kind TEXT, deleted_at TEXT);
    CREATE TABLE catalog_properties (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, sort INTEGER, type TEXT, required INTEGER, default_value TEXT, options TEXT, options_sql TEXT, ref_table TEXT, derived_by TEXT, inputs TEXT, ${sync});
    CREATE TABLE history (id TEXT PRIMARY KEY, tbl TEXT, row_id TEXT, col TEXT, old TEXT, new TEXT, origin TEXT, ${sync});
    CREATE TABLE txns_bank (id TEXT PRIMARY KEY, source_id TEXT, ${sync});
    CREATE VIEW finance_txns AS SELECT 'bank:' || source_id AS id FROM txns_bank WHERE deleted_at IS NULL;
    CREATE VIEW all_txns AS SELECT 'bank:' || source_id AS id, deleted_at FROM txns_bank;
    CREATE TABLE notes (id TEXT PRIMARY KEY, txn TEXT, txns TEXT, any_txn TEXT, ${sync});
    INSERT INTO catalog_tables(id,kind) VALUES ('notes','table'),('txns_bank','table');
    INSERT INTO catalog_properties(id,tbl,col,type,ref_table) VALUES
      ('notes.txn','notes','txn','ref','finance_txns'),
      ('notes.txns','notes','txns','multi_ref','finance_txns'),
      ('notes.any_txn','notes','any_txn','ref','all_txns'),
      ('txns_bank.source_id','txns_bank','source_id','text',NULL);
    INSERT INTO txns_bank(id,source_id,updated_at,deleted_at) VALUES ('r1','1','${at(0)}',NULL),('r2','2','${at(0)}',NULL),('r3','3','${at(0)}','${at(0)}');
  `);
  return db;
}
const columns = ["id", "txn", "txns", "any_txn", "updated_at"];
const push = (db, rows) => ROUTES["/v1/rows/push"]({ table: "notes", columns, rows }, db);
const stored = (db) => db.db.query("SELECT id FROM notes ORDER BY id").all().map((r) => r.id);

test("a pushed reference is accepted when the view returns its id and rejected when it does not", async () => {
  const db = hub();
  const out = await push(db, [
    { id: "n1", txn: "bank:1", txns: '["bank:2","bank:1"]', updated_at: at(1) },
    { id: "n2", txn: "bank:9", updated_at: at(1) },
    { id: "n3", txns: '["bank:1","r1"]', updated_at: at(1) },
    { id: "n4", txn: "bank:3", updated_at: at(1) },
  ]);
  expect(out.rejected.map((r) => [r.id, r.col, r.rule])).toEqual([["n2", "txn", "ref"], ["n3", "txns", "ref"], ["n4", "txn", "ref"]]);
  expect(stored(db)).toEqual(["n1"]);
  // the view is read at commit: a row it stops returning stops being a target
  db.db.exec("UPDATE txns_bank SET deleted_at=updated_at WHERE id='r1'");
  expect((await push(db, [{ id: "n1", txn: "bank:1", updated_at: at(2) }])).rejected.map((r) => r.rule)).toEqual(["ref"]);
  expect((await push(db, [{ id: "n1", txn: "bank:2", updated_at: at(3) }])).rejected).toEqual([]);
});

test("a view that has deleted_at hides its trashed rows", async () => {
  const db = hub();
  const out = await push(db, [
    { id: "n1", any_txn: "bank:2", updated_at: at(1) },
    { id: "n2", any_txn: "bank:3", updated_at: at(1) },
  ]);
  expect(out.rejected.map((r) => [r.id, r.col, r.rule])).toEqual([["n2", "any_txn", "ref"]]);
  expect(stored(db)).toEqual(["n1"]);
});

test("rows/insert and rows/patch check a view target the same way", async () => {
  const db = hub();
  const insert = (rows) => ROUTES["/v1/rows/insert"]({ table: "notes", columns, rows }, db);
  expect((await insert([{ id: "n1", txn: "bank:1", updated_at: at(1) }])).rejected).toEqual([]);
  expect((await insert([{ id: "n2", txn: "bank:9", updated_at: at(1) }])).rejected.map((r) => r.rule)).toEqual(["ref"]);
  expect(stored(db)).toEqual(["n1"]);
  const env = { DB: db, HUB_TOKEN: "fixture" };
  const patch = async (values) => {
    const { updated_at, hub_at } = db.db.query("SELECT updated_at,hub_at FROM notes WHERE id='n1'").get();
    return (await worker.fetch(new Request("https://hub.test/v1/rows/patch", { method: "POST", headers: { Authorization: "Bearer fixture", "Content-Type": "application/json" },
      body: JSON.stringify({ table: "notes", id: "n1", values, expected_revision: { updated_at, hub_at } }) }), env, { waitUntil() {} })).status;
  };
  expect(await patch({ txn: "bank:9" })).toBe(422);
  expect(await patch({ txn: "bank:2" })).toBe(200);
  expect(db.db.query("SELECT txn FROM notes WHERE id='n1'").get().txn).toBe("bank:2");
});

test("the push validator resolves a view target before any storage check", async () => {
  const out = await validatePush(hub(), "notes", [
    { id: "n1", txn: "bank:1", txns: '["bank:2"]', any_txn: "bank:2", updated_at: at(1) },
    { id: "n2", txn: "bank:3", updated_at: at(1) },
    { id: "n3", any_txn: "bank:3", updated_at: at(1) },
  ]);
  expect(out.accepted.map((r) => r.id)).toEqual(["n1"]);
  expect(out.rejected.map((r) => [r.id, r.col, r.rule])).toEqual([["n2", "txn", "ref"], ["n3", "any_txn", "ref"]]);
});

test("a token scoped to one table cannot write a reference to a view, and a broad token can", async () => {
  const db = hub();
  const env = { DB: db, AUTH_DB: new D1Shim(), HUB_TOKEN: "fixture" };
  const call = async (path, body, token = "fixture") => worker.fetch(new Request("https://hub.test" + path, { method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(body) }), env, { waitUntil() {} });
  const mint = async (scopes) => (await (await call("/v1/tokens/create", { name: scopes, scopes })).json()).token;
  const body = (id, cols) => ({ table: "notes", columns: ["id", ...cols, "updated_at"], rows: [{ id, ...Object.fromEntries(cols.map((c) => [c, "bank:1"])), updated_at: at(1) }] });
  const narrow = await mint("tables:write:notes,tables:read:notes");
  expect((await call("/v1/rows/push", body("n1", ["txn"]), narrow)).status).toBe(403);
  const broad = await call("/v1/rows/push", body("n1", ["txn"]), await mint("tables:write,tables:read"));
  expect([broad.status, (await broad.json()).rejected]).toEqual([200, []]);
  expect(stored(db)).toEqual(["n1"]);
  // the same narrow token writes once every target is a table it can inspect
  db.db.exec("UPDATE catalog_properties SET ref_table='txns_bank' WHERE tbl='notes'");
  const tabled = await call("/v1/rows/push", { ...body("n2", ["txn"]), rows: [{ id: "n2", txn: "r1", updated_at: at(1) }] }, narrow);
  expect([tabled.status, (await tabled.json()).rejected]).toEqual([200, []]);
});
