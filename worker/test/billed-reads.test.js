import { expect, test } from "bun:test";
import { ROUTES } from "../src/index.js";
import { loadSubscription } from "../src/subscription-delivery.js";
import { currentRestrictions } from "../src/restricted-tables.js";
import { checkedReads, readGuards } from "../src/write.js";
import { D1Shim } from "./d1shim.js";

// D1 bills every row a statement reads, sqlite_master's included.
class Recording extends D1Shim {
  statements = [];
  prepare(sql) { this.statements.push(sql); return super.prepare(sql); }
}
const at = "2026-10-03T00:00:00.000Z";

const base = new Map([["secrets", new Set(["id"])]]);
function viewsDb(log = true) {
  const db = new Recording();
  db.db.exec(`CREATE TABLE secrets(id TEXT PRIMARY KEY, value TEXT); CREATE TABLE articles(id TEXT PRIMARY KEY);
    ${log ? "CREATE TABLE _schema_log(id INTEGER PRIMARY KEY, ddl TEXT);" : ""}
    CREATE VIEW reading AS SELECT id FROM articles; CREATE TABLE last(id TEXT);`);
  return db;
}
const restricted = async (db) => [...(await currentRestrictions(db, checkedReads(db), base)).keys()].sort();

for (const log of [true, false]) test(`the view list is read whole once, then by rowid (schema log: ${log})`, async () => {
  const db = viewsDb(log);
  expect(await restricted(db)).toEqual(["secrets"]);
  db.statements = [];
  expect(await restricted(db)).toEqual(["secrets"]);
  const reads = db.statements.filter((sql) => /sqlite_master/.test(sql));
  expect(reads.length).toBeGreaterThan(0);
  // Only objects added since are read beside the views.
  expect(reads[0]).toContain(`rowid>${db.db.query("SELECT max(rowid) AS n FROM sqlite_master").get().n} `);
  for (const sql of reads) expect(db.db.query(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => r.detail).join("\n")).not.toMatch(/SCAN sqlite_master/);
});

// Each leaves a view over the private table that a remembered list does not hold.
for (const [name, ddl] of [
  ["a new view", "CREATE VIEW leak AS SELECT value FROM secrets"],
  ["a view replaced under its name", "DROP VIEW reading; CREATE VIEW reading AS SELECT value AS id FROM secrets"],
  ["a view in the last object's place", "DROP TABLE last; CREATE VIEW leak AS SELECT value FROM secrets"],
  ["a view over a view", "CREATE VIEW leak AS SELECT * FROM secrets; CREATE VIEW leak2 AS SELECT * FROM leak"],
  ["a table rename that rewrites a view", "DROP VIEW reading; CREATE VIEW reading AS SELECT id FROM secrets"],
]) test(`a remembered view list never hides ${name}`, async () => {
  const db = viewsDb();
  await restricted(db);
  await restricted(db);
  db.db.exec(ddl);
  const fresh = viewsDb();
  fresh.db.exec(ddl);
  const expected = await restricted(fresh);
  expect(expected.length).toBeGreaterThan(1);
  expect(await restricted(db)).toEqual(expected);
  expect(await restricted(db)).toEqual(expected);
});

test("a view replaced as the last object, with the same rowid, is seen", async () => {
  const db = viewsDb();
  db.db.exec("CREATE VIEW tail AS SELECT id FROM articles");
  await restricted(db);
  db.db.exec("DROP VIEW tail; CREATE VIEW tail AS SELECT value FROM secrets");
  expect(await restricted(db)).toEqual(["secrets", "tail"]);
});

test("a view created between the policy read and the data read fails the guard", async () => {
  const db = viewsDb();
  await restricted(db);
  const view = checkedReads(db);
  await currentRestrictions(db, view, base);
  db.db.exec("CREATE VIEW leak AS SELECT value FROM secrets");
  await expect(db.batch(readGuards(db, view.reads))).rejects.toThrow("integer overflow");
});

test("an unrelated table or index created during a request leaves its guard intact", async () => {
  const db = viewsDb();
  for (const table of ["one", "two"]) {
    const view = checkedReads(db);
    await currentRestrictions(db, view, base);
    db.db.exec(`CREATE TABLE ${table}(id TEXT PRIMARY KEY, n INT); CREATE INDEX ${table}_n ON ${table}(n)`);
    await db.batch(readGuards(db, view.reads));
  }
});

// Rowids alone cannot tell this apart: the view takes a dropped table's place
// and the last object comes back as it was. The schema log can.
test("a view in a freed place behind an unchanged last object is seen", async () => {
  const db = viewsDb();
  db.db.exec("CREATE TABLE tail(id TEXT)");
  await restricted(db);
  db.db.exec(`DROP TABLE tail; DROP TABLE last; CREATE VIEW leak AS SELECT value FROM secrets; CREATE TABLE tail(id TEXT);
    INSERT INTO _schema_log(ddl) VALUES ('DROP TABLE last')`);
  expect(await restricted(db)).toEqual(["leak", "secrets"]);
});

test("a subscription loads without scanning the schema, and a hub without subscriptions denies", async () => {
  const db = new Recording(), tenant = { db, admin: true, scopes: ["admin"] };
  await expect(loadSubscription(tenant, "x")).rejects.toThrow("insufficient scope");
  expect(db.statements.some((sql) => /sqlite_master/.test(sql))).toBe(false);
  await expect(loadSubscription({ ...tenant, db: { prepare: () => ({ bind: () => ({ first: async () => { throw new Error("D1 DB is overloaded"); } }) }) } }, "x"))
    .rejects.toThrow("overloaded");
});

function edgesDb() {
  const db = new Recording();
  db.db.exec(`CREATE TABLE catalog_properties(id TEXT PRIMARY KEY, tbl TEXT, col TEXT, type TEXT, sort INTEGER, required INTEGER, options TEXT, options_sql TEXT, ref_table TEXT, default_value TEXT, derived_by TEXT, inputs TEXT, deleted_at TEXT);
    CREATE TABLE people(id TEXT PRIMARY KEY, bank TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT);
    CREATE TABLE provenance(id TEXT PRIMARY KEY, from_kind TEXT, to_kind TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT);`);
  const add = db.db.prepare("INSERT INTO catalog_properties(id,tbl,col,type,options,options_sql,derived_by) VALUES (?,?,?,?,?,?,?)");
  add.run("provenance.from_kind", "provenance", "from_kind", "select", '[{"v":"photo"}]', "SELECT DISTINCT derived_by FROM catalog_properties WHERE derived_by IS NOT NULL AND deleted_at IS NULL", null);
  add.run("provenance.to_kind", "provenance", "to_kind", "select", '[{"v":"trip"}]', "SELECT name FROM sqlite_master WHERE type = 'table' AND substr(name, 1, 1) != '_' AND name NOT LIKE 'catalog!_%' ESCAPE '!' AND name NOT IN ('provenance', 'history')", null);
  add.run("people.bank", "people", "bank", "select", null, "SELECT id FROM people UNION SELECT 'Seed'", null);
  add.run("people.x", "people", "x", "text", null, null, "http:lookup");
  return db;
}
const push = (db, table, rows) => ROUTES["/v1/rows/push"]({ table, columns: Object.keys(rows[0]), rows }, db, {}, { waitUntil() {} });
const edge = (id, from_kind, to_kind) => ({ id, from_kind, to_kind, updated_at: at });

test("an edge's option lists are read once per batch, not once per row", async () => {
  const db = edgesDb();
  const out = await push(db, "provenance", [edge("a", "photo", "people"), edge("b", "http:lookup", "trip"), edge("c", null, "people")]);
  expect(out.rejected).toEqual([]);
  expect(db.db.query("SELECT count(*) AS n FROM provenance").get().n).toBe(3);
  const triggers = db.statements.filter((sql) => /CREATE TRIGGER "_life_write_/.test(sql));
  expect(triggers.length).toBeGreaterThan(0);
  expect(triggers.filter((sql) => /life_property_\d+_options/.test(sql)).length).toBeGreaterThan(0);
  expect(triggers.filter((sql) => /FROM (sqlite_master|catalog_properties)/.test(sql))).toEqual([]);
});

test("a value outside a once-read list is still refused, alone", async () => {
  const db = edgesDb();
  const out = await push(db, "provenance", [edge("a", "photo", "people"), edge("b", "photo", "nowhere"), edge("c", "it's", "people"), edge("d", "photo", "provenance")]);
  expect(out.rejected.map((r) => [r.id, r.col, r.rule])).toEqual([["b", "to_kind", "options"], ["c", "from_kind", "options"], ["d", "to_kind", "options"]]);
  expect(db.db.query("SELECT id FROM provenance").all()).toEqual([{ id: "a" }]);
});

test("a list with no values still allows any", async () => {
  const db = edgesDb();
  db.db.exec("UPDATE catalog_properties SET options=NULL, options_sql='SELECT name FROM sqlite_master WHERE name = ''none''' WHERE id='provenance.to_kind'");
  expect((await push(db, "provenance", [edge("a", "photo", "anything")])).rejected).toEqual([]);
});

test("options a batch can change are still judged row by row", async () => {
  const db = edgesDb();
  const out = await push(db, "people", [{ id: "a", bank: "Seed", updated_at: at }, { id: "b", bank: "a", updated_at: at }, { id: "c", bank: "Other", updated_at: at }]);
  expect(out.rejected.map((r) => r.id)).toEqual(["c"]);
  expect(db.statements.some((sql) => /CREATE TRIGGER/.test(sql) && /FROM people/.test(sql))).toBe(true);
});

for (const sql of [
  "SELECT name FROM sqlite_master WHERE name IN (SELECT bank FROM people)",
  "SELECT name FROM sqlite_master WHERE name IN people",
  "SELECT name FROM sqlite_master, people",
  "SELECT derived_by FROM catalog_properties UNION SELECT bank FROM people",
  "SELECT name FROM sqlite_master WHERE name IN/**/people",
]) test(`not a once-read list: ${sql}`, async () => {
  const { catalogOptions } = await import("../src/validate.js");
  expect(catalogOptions(sql)).toBe(false);
});

test("a list that changes before the commit cannot approve a stale value", async () => {
  const db = edgesDb(), batch = db.batch.bind(db);
  let changed = false;
  db.batch = (stmts) => {
    if (!changed && stmts.some((s) => /CREATE TRIGGER "_life_write_/.test(s.sql))) { changed = true; db.db.exec("UPDATE catalog_properties SET deleted_at='x' WHERE id='people.x'"); }
    return batch(stmts);
  };
  let out;
  try { out = await push(db, "provenance", [edge("a", "http:lookup", "people")]); } catch (e) { out = e; }
  expect(changed).toBe(true);
  expect(db.db.query("SELECT count(*) AS n FROM provenance").get().n).toBe(0);
});
