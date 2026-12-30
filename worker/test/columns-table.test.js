// A hub from before `catalog_columns` renames its table on the first request.
import { expect, test } from "bun:test";
import worker from "../src/index.js";
import { D1Shim } from "./d1shim.js";

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const cols = "created_at TEXT DEFAULT (" + NOW + "), updated_at TEXT DEFAULT (" + NOW + "), deleted_at TEXT, hub_at TEXT";
function old() {
  const db = new D1Shim();
  db.db.exec(`CREATE TABLE _schema_log (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (${NOW}), ddl TEXT NOT NULL);
    CREATE TABLE catalog_properties (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, sort INTEGER, type TEXT, required INTEGER, options TEXT, options_sql TEXT, inputs TEXT, default_value TEXT, ref_table TEXT, derived_by TEXT, ${cols});
    CREATE INDEX catalog_properties_hub_at ON catalog_properties(hub_at);
    CREATE TRIGGER catalog_properties_updated_at AFTER UPDATE ON catalog_properties FOR EACH ROW WHEN NEW.updated_at = OLD.updated_at BEGIN UPDATE catalog_properties SET updated_at = (${NOW}) WHERE rowid = NEW.rowid; END;
    CREATE VIEW deep0 AS SELECT 1 AS a;
    ${Array.from({ length: 220 }, (_, i) => `CREATE VIEW deep${i + 1} AS SELECT a FROM deep${i};`).join("")}
    CREATE TABLE catalog_rules (id TEXT PRIMARY KEY, scope TEXT, tbl TEXT, col TEXT, kind TEXT, enforce INTEGER, sql TEXT, text TEXT, ${cols});
    INSERT INTO catalog_rules(id,scope,tbl,kind,enforce,sql,text,updated_at) VALUES ('names','table','catalog_properties','invariant',1,'SELECT id FROM changed WHERE col=''''','x','2026-01-01T00:00:00.000Z');
    CREATE TABLE people (id TEXT PRIMARY KEY, status TEXT, ${cols});
    INSERT INTO catalog_properties(id,tbl,col,type,options) VALUES ('people.status','people','status','select','[{"v":"new"}]');
    INSERT INTO catalog_properties(id,tbl,col,type,options_sql,updated_at) VALUES ('people.kind','people','kind','text','SELECT DISTINCT derived_by FROM catalog_properties','2026-01-01T00:00:00.000Z');`);
  return db;
}
const call = async (db, route, body) => (await worker.fetch(new Request("https://hub.test" + route, {
  method: "POST", headers: { Authorization: "Bearer t" }, body: JSON.stringify(body),
}), { DB: db, HUB_TOKEN: "t" }, { waitUntil() {} })).json();
const person = (id, status) => ({ table: "people", columns: ["id", "status", "updated_at"], rows: [{ id, status, updated_at: "2026-09-04T00:00:00.000Z" }] });

test("the first request renames the table, logs it and still validates", async () => {
  const db = old();
  expect((await call(db, "/v1/rows/push", person("a", "bogus"))).rejected[0].col).toBe("status");
  expect((await call(db, "/v1/rows/push", person("b", "new"))).upserted).toBe(1);
  const names = db.db.query("SELECT name FROM sqlite_master WHERE name LIKE 'catalog_%'").all().map((r) => r.name);
  expect(names).toContain("catalog_columns_updated_at");
  expect(names.filter((n) => n.startsWith("catalog_properties"))).toEqual([]);
  const kind = db.db.query("SELECT options_sql, updated_at > '2026-06' AS moved, hub_at IS NOT NULL AS arrived FROM catalog_columns WHERE id='people.kind'").get();
  expect(kind).toEqual({ options_sql: "SELECT DISTINCT derived_by FROM catalog_columns", moved: 1, arrived: 1 });
  expect(db.db.query("SELECT tbl, sql, updated_at > '2026-06' AS moved, hub_at IS NOT NULL AS arrived FROM catalog_rules").get()).toEqual({ tbl: "catalog_columns", sql: "SELECT id FROM changed WHERE col=''", moved: 1, arrived: 1 });
  const { entries } = await call(db, "/v1/schema/pull", {});
  expect(entries.filter((e) => e.ddl.includes("catalog_")).map((e) => e.ddl.split(" ").slice(0, 2).join(" "))).toEqual(["CREATE TABLE", "CREATE TRIGGER", "DROP TABLE"]);
});

test("two isolates racing rename it once", async () => {
  const db = old();
  await Promise.all([call(db, "/v1/rows/push", person("a", "new")), call(db, "/v1/rows/push", person("b", "new"))]);
  expect((await call(db, "/v1/schema/pull", {})).entries.filter((e) => e.ddl.includes("catalog_")).length).toBe(3);
});

test("a client from before the rename recreates nothing and cannot overwrite definitions", async () => {
  const db = old();
  await call(db, "/v1/cursor", { tables: [] });
  await call(db, "/v1/schema/push", { entries: [{ applied_at: "2026-12-30T00:00:00.000Z", ddl: "CREATE TABLE catalog_properties (id TEXT)" }] });
  const out = await call(db, "/v1/rows/push", { table: "catalog_properties", columns: ["id", "tbl", "col", "type", "updated_at"], rows: [{ id: "people.name", tbl: "people", col: "name", type: "text", updated_at: "2026-09-04T00:00:00.000Z" }] });
  expect(out.upserted).toBe(0);
  expect(out.rejected[0].message).toContain("out of date");
  expect(db.db.query("SELECT name FROM sqlite_master WHERE name='catalog_properties'").all()).toEqual([]);
});

test("a fresh hub receiving an old schema log ends with the current name", async () => {
  const db = new D1Shim();
  await call(db, "/v1/schema/pull", {});
  const create = `CREATE TABLE "catalog_properties" (id TEXT PRIMARY KEY, tbl TEXT, options_sql TEXT, ${cols})`;
  await call(db, "/v1/schema/push", { entries: [{ applied_at: "2026-01-01T00:00:00.000Z", ddl: create }] });
  expect(db.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'catalog_%'").all()).toEqual([{ name: "catalog_columns" }]);
});
