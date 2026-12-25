// Mirrored reference pairs on the hub: an accepted change to one side lands on
// the rows it names, and a pushed paired cell is a claim only when its writer
// edited it.
import { expect, test } from "bun:test";
import { D1Shim } from "./d1shim.js";
import { ROUTES } from "../src/index.js";
import worker from "../src/main.js";
import { LimitedD1 } from "./limited-d1.js";

const at = (s) => `2026-01-01T00:00:${String(s).padStart(2, "0")}.000Z`;
const T0 = at(0);
const sync = "created_at TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT";

function hub() {
  const db = new D1Shim();
  db.db.exec(`
    CREATE TABLE catalog_tables (id TEXT PRIMARY KEY, kind TEXT, deleted_at TEXT);
    CREATE TABLE catalog_properties (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, label TEXT, sort INTEGER, type TEXT, required INTEGER, default_value TEXT, options TEXT, options_sql TEXT, min_items INTEGER, max_items INTEGER, pattern TEXT, ref_table TEXT, inverse TEXT, derived_by TEXT, inputs TEXT, immutable INTEGER, deprecated INTEGER, ${sync});
    CREATE TABLE history (id TEXT PRIMARY KEY, tbl TEXT, row_id TEXT, col TEXT, old TEXT, new TEXT, origin TEXT, ${sync});
    CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT, item_ids TEXT, task_ids TEXT, ${sync});
    CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT, group_ids TEXT, plain_ids TEXT, ${sync});
    CREATE TABLE tasks (id TEXT PRIMARY KEY, group_id TEXT, ${sync});
    CREATE TABLE nodes (id TEXT PRIMARY KEY, up TEXT, down TEXT, ${sync});
    INSERT INTO catalog_tables(id,kind) VALUES ('groups','table'),('items','table'),('tasks','table'),('nodes','table');
    INSERT INTO catalog_properties(id,tbl,col,type,ref_table,inverse) VALUES
      ('groups.name','groups','name','text',NULL,NULL),
      ('groups.item_ids','groups','item_ids','multi_ref','items','group_ids'),
      ('groups.task_ids','groups','task_ids','multi_ref','tasks','group_id'),
      ('items.name','items','name','text',NULL,NULL),
      ('items.group_ids','items','group_ids','multi_ref','groups','item_ids'),
      ('items.plain_ids','items','plain_ids','multi_ref','groups',NULL),
      ('tasks.group_id','tasks','group_id','ref','groups','task_ids'),
      ('nodes.up','nodes','up','ref','nodes','down'),
      ('nodes.down','nodes','down','multi_ref','nodes','up');
    INSERT INTO groups(id,created_at,updated_at,hub_at) VALUES ('g1','${T0}','${T0}','${T0}'),('g2','${T0}','${T0}','${T0}'),('g3','${T0}','${T0}','${T0}');
  `);
  return db;
}
const list = (ids) => JSON.stringify(ids);
const columns = { items: ["id", "name", "group_ids", "plain_ids", "updated_at"], groups: ["id", "name", "item_ids", "task_ids", "updated_at"], tasks: ["id", "group_id", "updated_at"], nodes: ["id", "up", "down", "updated_at"] };
let serial = 0;
const event = (tbl, row_id, col, old, value, stamp) => ({ id: `e${++serial}`, tbl, row_id, col, old, new: value, origin: "replica", created_at: stamp, updated_at: stamp });
const push = (db, table, rows, history) => ROUTES["/v1/rows/push"]({ table, columns: columns[table], rows, ...(history ? { history } : {}) }, db);
const accepted = async (db, table, rows, history) => {
  const out = await push(db, table, rows, history);
  expect(out.rejected).toEqual([]);
  return out;
};
const row = (db, table, id) => db.db.query(`SELECT * FROM ${table} WHERE id=?`).get(id);
const ids = (db, table, id, col) => JSON.parse(row(db, table, id)[col] ?? "[]");

test("an accepted link lands on the row it names, stamped for every replica's next pull", async () => {
  const db = hub();
  await accepted(db, "items", [{ id: "i1", name: "One", group_ids: list(["g1"]), updated_at: at(1) }]);
  const g1 = row(db, "groups", "g1");
  expect(g1.item_ids).toBe('["i1"]');
  expect(g1.updated_at).toBe("2026-01-01T00:00:00.001Z");
  expect(g1.hub_at > T0).toBe(true);
  expect(row(db, "groups", "g2")).toMatchObject({ item_ids: null, updated_at: T0, hub_at: T0 });
  const pulled = await ROUTES["/v1/rows/pull"]({ table: "groups", columns: ["id", "item_ids"], since: g1.hub_at, limit: 10 }, db);
  expect(pulled.rows).toEqual([{ id: "g1", item_ids: '["i1"]' }]);
  // the edited cell is the record of the change; the mirror writes none
  expect(db.db.query("SELECT count(*) AS n FROM history WHERE tbl='groups'").get()).toEqual({ n: 0 });
});

test("an edit with its history event moves both sides, and removals reach the other row", async () => {
  const db = hub();
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g1", "g2"]), updated_at: at(1) }]);
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g2", "g3"]), updated_at: at(2) }],
    [event("items", "i1", "group_ids", list(["g1", "g2"]), list(["g2", "g3"]), at(2))]);
  expect(ids(db, "items", "i1", "group_ids")).toEqual(["g2", "g3"]);
  expect([ids(db, "groups", "g1", "item_ids"), ids(db, "groups", "g2", "item_ids"), ids(db, "groups", "g3", "item_ids")]).toEqual([[], ["i1"], ["i1"]]);
  expect(row(db, "items", "i1").updated_at).toBe(at(2));
});

test("a stale mirror cell pushed without a history event never clobbers the hub's", async () => {
  const db = hub();
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g1"]), updated_at: at(1) }]);
  // a replica that never saw the link pushes g1 for its own edit, full row
  await accepted(db, "groups", [{ id: "g1", name: "Renamed", item_ids: null, task_ids: null, updated_at: at(5) }],
    [event("groups", "g1", "name", null, "Renamed", at(5))]);
  const g1 = row(db, "groups", "g1");
  expect(g1).toMatchObject({ name: "Renamed", item_ids: '["i1"]' });
  // its copy differs from the hub's, so the hub's row is the later revision
  expect(g1.updated_at).toBe("2026-01-01T00:00:05.001Z");
  expect(ids(db, "items", "i1", "group_ids")).toEqual(["g1"]);
  // an echo that already agrees changes nothing
  await accepted(db, "groups", [{ id: "g2", name: "Two", item_ids: null, task_ids: null, updated_at: at(6) }]);
  expect(row(db, "groups", "g2")).toMatchObject({ name: "Two", item_ids: null, updated_at: at(6) });
});

test("a writer that sends no history for a row claims its paired cell in full", async () => {
  const db = hub();
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g1"]), updated_at: at(1) }]);
  // an API client carries no events: its cell is the value it means
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g2"]), updated_at: at(2) }]);
  expect(ids(db, "items", "i1", "group_ids")).toEqual(["g2"]);
  expect([ids(db, "groups", "g1", "item_ids"), ids(db, "groups", "g2", "item_ids")]).toEqual([[], ["i1"]]);
  // an older revision of it changes nothing
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g3"]), updated_at: at(1) }]);
  expect(ids(db, "items", "i1", "group_ids")).toEqual(["g2"]);
});

test("a stored row pushed beside a new one keeps the links its history-less writer sent", async () => {
  const db = hub();
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g1"]), updated_at: at(1) }]);
  // the new row names only g3: g1, g2 and the unknown g9 are i1's own claim
  await accepted(db, "items", [
    { id: "i2", group_ids: list(["g3"]), updated_at: at(2) },
    { id: "i1", group_ids: list(["g1", "g2", "g9"]), updated_at: at(2) },
  ]);
  expect(ids(db, "items", "i1", "group_ids")).toEqual(["g1", "g2"]);
  expect(ids(db, "items", "i2", "group_ids")).toEqual(["g3"]);
  expect([ids(db, "groups", "g1", "item_ids"), ids(db, "groups", "g2", "item_ids")]).toEqual([["i1"], ["i1"]]);
});

test("two replicas that each add a link while offline both keep it", async () => {
  const db = hub();
  await accepted(db, "items", [{ id: "i1", name: "One", group_ids: list(["g1"]), updated_at: at(1) }]);
  await accepted(db, "items", [{ id: "i1", name: "One", group_ids: list(["g1", "g2"]), updated_at: at(9) }],
    [event("items", "i1", "group_ids", list(["g1"]), list(["g1", "g2"]), at(9))]);
  // the second replica's edit is older than the hub's row: its link still counts
  await accepted(db, "items", [{ id: "i1", name: "Older", group_ids: list(["g1", "g3"]), updated_at: at(4) }],
    [event("items", "i1", "group_ids", list(["g1"]), list(["g1", "g3"]), at(4))]);
  const i1 = row(db, "items", "i1");
  expect(JSON.parse(i1.group_ids)).toEqual(["g1", "g2", "g3"]);
  expect(i1.name).toBe("One"); // only the link outlives the stale revision
  expect(i1.updated_at).toBe("2026-01-01T00:00:09.001Z");
  expect([ids(db, "groups", "g2", "item_ids"), ids(db, "groups", "g3", "item_ids")]).toEqual([["i1"], ["i1"]]);
});

test("a removal on one device and an addition on another both take effect", async () => {
  const db = hub();
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g1"]), updated_at: at(1) }]);
  await accepted(db, "items", [{ id: "i1", group_ids: list([]), updated_at: at(3) }],
    [event("items", "i1", "group_ids", list(["g1"]), list([]), at(3))]);
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g1", "g2"]), updated_at: at(7) }],
    [event("items", "i1", "group_ids", list(["g1"]), list(["g1", "g2"]), at(7))]);
  expect(ids(db, "items", "i1", "group_ids")).toEqual(["g2"]);
  expect([ids(db, "groups", "g1", "item_ids"), ids(db, "groups", "g2", "item_ids")]).toEqual([[], ["i1"]]);
  // the adding device pushed ["g1","g2"]: the hub's row must replace its copy
  expect(row(db, "items", "i1").updated_at).toBe("2026-01-01T00:00:07.001Z");
});

test("an event the hub already applied is not a claim again", async () => {
  const db = hub();
  await accepted(db, "items", [{ id: "i1", group_ids: null, updated_at: at(1) }]);
  const added = event("items", "i1", "group_ids", null, list(["g1"]), at(2));
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g1"]), updated_at: at(2) }], [added]);
  await accepted(db, "items", [{ id: "i1", group_ids: list([]), updated_at: at(3) }],
    [event("items", "i1", "group_ids", list(["g1"]), list([]), at(3))]);
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g1"]), updated_at: at(2) }], [added]);
  expect(ids(db, "items", "i1", "group_ids")).toEqual([]);
  expect(ids(db, "groups", "g1", "item_ids")).toEqual([]);
});

test("a single holder moves and the previous holder loses the link", async () => {
  const db = hub();
  await accepted(db, "tasks", [{ id: "t1", group_id: "g1", updated_at: at(1) }, { id: "t2", group_id: "g1", updated_at: at(1) }]);
  expect(ids(db, "groups", "g1", "task_ids")).toEqual(["t1", "t2"]);
  await accepted(db, "groups", [{ id: "g2", task_ids: list(["t1"]), updated_at: at(2) }],
    [event("groups", "g2", "task_ids", null, list(["t1"]), at(2))]);
  expect(row(db, "tasks", "t1")).toMatchObject({ group_id: "g2", updated_at: "2026-01-01T00:00:01.001Z" });
  expect(ids(db, "groups", "g1", "task_ids")).toEqual(["t2"]);
  await accepted(db, "tasks", [{ id: "t2", group_id: null, updated_at: at(3) }], [event("tasks", "t2", "group_id", "g1", null, at(3))]);
  expect(ids(db, "groups", "g1", "task_ids")).toEqual([]);
});

test("a table can pair two of its own columns, even within one push", async () => {
  const db = hub();
  await accepted(db, "nodes", [{ id: "a", updated_at: at(1) }, { id: "b", up: "a", updated_at: at(1) }, { id: "c", up: "a", updated_at: at(1) }]);
  expect(ids(db, "nodes", "a", "down")).toEqual(["b", "c"]);
  await accepted(db, "nodes", [{ id: "c", down: list(["b"]), updated_at: at(2) }], [event("nodes", "c", "down", null, list(["b"]), at(2))]);
  expect(row(db, "nodes", "b").up).toBe("c");
  expect(ids(db, "nodes", "a", "down")).toEqual(["c"]);
  expect(db.db.query("SELECT row_id,col FROM history WHERE tbl='nodes'").all()).toEqual([{ row_id: "c", col: "down" }]);
});

test("new rows that name each other land in either order", async () => {
  const db = hub();
  // the mirror side arrives first, naming an item the hub does not have yet
  await accepted(db, "groups", [{ id: "g9", item_ids: list(["i9"]), updated_at: at(1) }]);
  expect(ids(db, "groups", "g9", "item_ids")).toEqual([]);
  await accepted(db, "items", [{ id: "i9", group_ids: list(["g9"]), updated_at: at(1) }]);
  expect(ids(db, "groups", "g9", "item_ids")).toEqual(["i9"]);
});

test("a full counterpart list rejects that row alone", async () => {
  const db = hub();
  db.db.exec("UPDATE catalog_properties SET max_items=1 WHERE id='groups.item_ids'; UPDATE catalog_properties SET max_items=2 WHERE id='groups.task_ids'");
  await accepted(db, "tasks", [{ id: "t1", group_id: "g1", updated_at: at(1) }, { id: "t2", group_id: "g1", updated_at: at(1) }]);
  const out = await push(db, "tasks", [{ id: "t3", group_id: "g1", updated_at: at(2) }, { id: "t4", group_id: "g2", updated_at: at(2) }]);
  expect(out.upserted).toBe(1);
  expect(out.rejected).toMatchObject([{ id: "t3", col: "group_id", rule: "max_items" }]);
  expect(row(db, "tasks", "t3")).toBeNull();
  expect([ids(db, "groups", "g1", "task_ids"), ids(db, "groups", "g2", "task_ids")]).toEqual([["t1", "t2"], ["t4"]]);
});

test("a conditional patch is a claim and mirrors like a push", async () => {
  const db = hub();
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g1"]), updated_at: at(1) }]);
  const before = row(db, "items", "i1");
  const receipt = await ROUTES["/v1/rows/patch"]({ table: "items", id: "i1", values: { group_ids: list(["g2"]) },
    expected_revision: { updated_at: before.updated_at, hub_at: before.hub_at } }, db);
  expect(receipt.id).toBe("i1");
  expect([ids(db, "groups", "g1", "item_ids"), ids(db, "groups", "g2", "item_ids")]).toEqual([[], ["i1"]]);
});

test("unpaired and half-declared columns write nothing else", async () => {
  const db = hub();
  await accepted(db, "items", [{ id: "i1", plain_ids: list(["g1"]), updated_at: at(1) }]);
  db.db.exec("UPDATE catalog_properties SET inverse=NULL WHERE id='groups.item_ids'");
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g1"]), updated_at: at(2) }]);
  expect(row(db, "items", "i1").group_ids).toBe('["g1"]'); // an ordinary column again: a plain claim
  expect(db.db.query("SELECT id FROM groups WHERE item_ids IS NOT NULL OR updated_at<>? OR hub_at<>?").all(T0, T0)).toEqual([]);
});

test("a token for one table gets the other side mirrored and cannot write it otherwise", async () => {
  const db = hub();
  const env = { HUB_TOKEN: "operator-fixture", AUTH_DB: new D1Shim(), DB: db };
  const call = async (token, path, body) => worker.fetch(new Request(`https://hub.test${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), env, { waitUntil() {} });
  const { token } = await (await call("operator-fixture", "/v1/tokens/create", { name: "consumer", scopes: "tables:write:items" })).json();
  const pushed = await call(token, "/v1/rows/push", { table: "items", columns: columns.items, rows: [{ id: "i1", group_ids: list(["g1"]), updated_at: at(1) }] });
  expect(pushed.status).toBe(200);
  expect(await pushed.json()).toMatchObject({ upserted: 1, rejected: [] });
  expect(row(db, "groups", "g1")).toMatchObject({ item_ids: '["i1"]', name: null });
  const denied = await call(token, "/v1/rows/push", { table: "groups", columns: columns.groups, rows: [{ id: "g1", name: "Mine", updated_at: at(9) }] });
  expect(denied.status).toBe(403);
  expect(row(db, "groups", "g1").name).toBeNull();
});

test("a wide push mirrors within D1's statement, parameter and compound limits", async () => {
  const db = new LimitedD1();
  try {
    for (const sql of [
      `CREATE TABLE catalog_properties (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, sort INTEGER, type TEXT, options TEXT, options_sql TEXT, max_items INTEGER, ref_table TEXT, inverse TEXT, derived_by TEXT, default_value TEXT, inputs TEXT, ${sync})`,
      `CREATE TABLE groups (id TEXT PRIMARY KEY, item_ids TEXT, ${sync})`,
      `CREATE TABLE items (id TEXT PRIMARY KEY, group_ids TEXT, ${sync})`,
      "INSERT INTO catalog_properties(id,tbl,col,type,ref_table,inverse) VALUES ('groups.item_ids','groups','item_ids','multi_ref','items','group_ids'),('items.group_ids','items','group_ids','multi_ref','groups','item_ids')",
      `INSERT INTO groups(id,updated_at,hub_at) SELECT 'g' || value,'${T0}','${T0}' FROM json_each('${JSON.stringify([...Array(120).keys()])}')`,
    ]) await db.prepare(sql).run();
    const rows = [...Array(300).keys()].map((i) => ({ id: `i${i}`, group_ids: list([`g${i % 120}`, `g${(i + 1) % 120}`, `g${(i + 7) % 120}`]), updated_at: at(1) }));
    const out = await ROUTES["/v1/rows/push"]({ table: "items", columns: ["id", "group_ids", "updated_at"], rows }, db);
    expect(out).toMatchObject({ upserted: 300, rejected: [] });
    const { results } = await db.prepare("SELECT id,item_ids,updated_at FROM groups WHERE id IN ('g0','g119') ORDER BY id").all();
    expect(JSON.parse(results[0].item_ids)).toEqual(["i0", "i113", "i119", "i120", "i233", "i239", "i240"]);
    expect(JSON.parse(results[1].item_ids)).toEqual(["i112", "i118", "i119", "i232", "i238", "i239"]);
    expect(results[0].updated_at).toBe("2026-01-01T00:00:00.001Z");
  } finally { await db.close(); }
}, 60000);

test("a counterpart list far past one JSON chunk still takes a link, up to the cell limit", async () => {
  const db = new LimitedD1();
  try {
    for (const sql of [
      `CREATE TABLE catalog_properties (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, sort INTEGER, type TEXT, options TEXT, options_sql TEXT, max_items INTEGER, ref_table TEXT, inverse TEXT, derived_by TEXT, default_value TEXT, inputs TEXT, ${sync})`,
      `CREATE TABLE groups (id TEXT PRIMARY KEY, item_ids TEXT, ${sync})`,
      `CREATE TABLE items (id TEXT PRIMARY KEY, group_ids TEXT, ${sync})`,
      "INSERT INTO catalog_properties(id,tbl,col,type,ref_table,inverse) VALUES ('groups.item_ids','groups','item_ids','multi_ref','items','group_ids'),('items.group_ids','items','group_ids','multi_ref','groups','item_ids')",
    ]) await db.prepare(sql).run();
    const held = (n) => list([...Array(n).keys()].map((i) => String(i).padStart(32, "0")));
    await db.prepare(`INSERT INTO groups(id,item_ids,updated_at,hub_at) VALUES ('g0',?,'${T0}','${T0}'),('g1',?,'${T0}','${T0}')`).bind(held(20000), held(31500)).run();
    const send = (id, g) => ROUTES["/v1/rows/push"]({ table: "items", columns: ["id", "group_ids", "updated_at"], rows: [{ id, group_ids: list([g]), updated_at: at(1) }] }, db);
    expect(await send("new", "g0")).toMatchObject({ upserted: 1, rejected: [] });
    const g0 = await db.prepare("SELECT json_array_length(item_ids) AS n, item_ids LIKE '%\"new\"]' AS last, updated_at FROM groups WHERE id='g0'").first();
    expect(g0).toEqual({ n: 20001, last: 1, updated_at: "2026-01-01T00:00:00.001Z" });
    expect(await send("over", "g1")).toMatchObject({ upserted: 0, rejected: [{ id: "over", rule: "write-budget" }] });
    expect(await db.prepare("SELECT json_array_length(item_ids) AS n FROM groups WHERE id='g1'").first()).toEqual({ n: 31500 });
  } finally { await db.close(); }
}, 60000);

test("a push whose links span too many rows asks for a smaller batch, and one long row still lands", async () => {
  const db = hub();
  db.db.exec(`INSERT INTO items(id,updated_at,hub_at) WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<31999) SELECT 'n' || i,'${T0}','${T0}' FROM n`);
  const half = (from) => list([...Array(16000).keys()].map((i) => `n${from + i}`));
  const rows = [{ id: "g1", item_ids: half(0), updated_at: at(1) }, { id: "g2", item_ids: half(16000), updated_at: at(1) }];
  const out = await push(db, "groups", rows);
  expect(out.upserted).toBe(0);
  expect(out.rejected.map((r) => [r.id, r.rule])).toEqual([["g1", "write-budget"], ["g2", "write-budget"]]);
  await accepted(db, "groups", [rows[0]]);
  expect(ids(db, "items", "n15999", "group_ids")).toEqual(["g1"]);
  expect(ids(db, "items", "n16000", "group_ids")).toEqual([]);
}, 60000);

// An ordered list: the order of its ids is the owner's data.
function ordered() {
  const db = hub();
  db.db.exec("ALTER TABLE catalog_properties ADD COLUMN ordered INTEGER; UPDATE catalog_properties SET ordered=1 WHERE id='items.group_ids'");
  return db;
}
const reorder = (stamp) => [[{ id: "i1", group_ids: list(["g2", "g1"]), updated_at: stamp }],
  [event("items", "i1", "group_ids", list(["g1", "g2"]), list(["g2", "g1"]), stamp)]];

test("a reorder of an ordered list survives the push that carries its event", async () => {
  const db = ordered();
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g1", "g2"]), updated_at: at(1) }]);
  const g1 = row(db, "groups", "g1");
  await accepted(db, "items", ...reorder(at(5)));
  // the writer's copy agrees with the hub's, so its revision stands
  expect(row(db, "items", "i1")).toMatchObject({ group_ids: '["g2","g1"]', updated_at: at(5) });
  // a reorder adds and removes no link: the mirror side is untouched
  expect(row(db, "groups", "g1")).toEqual(g1);
  expect(ids(db, "groups", "g2", "item_ids")).toEqual(["i1"]);
});

test("a reorder and a link added on another device both survive, in either arrival order", async () => {
  const add = (stamp) => [[{ id: "i1", group_ids: list(["g1", "g2", "g3"]), updated_at: stamp }],
    [event("items", "i1", "group_ids", list(["g1", "g2"]), list(["g1", "g2", "g3"]), stamp)]];
  for (const [first, second] of [[add, reorder], [reorder, add]]) {
    const db = ordered();
    await accepted(db, "items", [{ id: "i1", group_ids: list(["g1", "g2"]), updated_at: at(1) }]);
    await accepted(db, "items", ...first(at(9)));
    // the second device's edit is older than the hub's row
    await accepted(db, "items", ...second(at(4)));
    const i1 = row(db, "items", "i1");
    expect(JSON.parse(i1.group_ids)).toEqual(["g2", "g1", "g3"]);
    expect(i1.updated_at).toBe("2026-01-01T00:00:09.001Z");
    expect(ids(db, "groups", "g3", "item_ids")).toEqual(["i1"]);
  }
});

test("a link placed inside an ordered list keeps its place", async () => {
  const db = ordered();
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g1", "g2"]), updated_at: at(1) }]);
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g3", "g1", "g2"]), updated_at: at(5) }],
    [event("items", "i1", "group_ids", list(["g1", "g2"]), list(["g3", "g1", "g2"]), at(5))]);
  expect(row(db, "items", "i1")).toMatchObject({ group_ids: '["g3","g1","g2"]', updated_at: at(5) });
  expect(ids(db, "groups", "g3", "item_ids")).toEqual(["i1"]);
});

test("a list that is not ordered keeps the hub's order when a push only reorders it", async () => {
  const db = hub();
  await accepted(db, "items", [{ id: "i1", group_ids: list(["g1", "g2"]), updated_at: at(1) }]);
  await accepted(db, "items", ...reorder(at(5)));
  expect(row(db, "items", "i1")).toMatchObject({ group_ids: '["g1","g2"]', updated_at: "2026-01-01T00:00:05.001Z" });
});

test("a new task mirrors its project and parent in one D1 push", async () => {
  const db = new LimitedD1();
  try {
    for (const sql of [
      `CREATE TABLE catalog_properties (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, sort INTEGER, type TEXT, options TEXT, options_sql TEXT, max_items INTEGER, ref_table TEXT, inverse TEXT, derived_by TEXT, default_value TEXT, inputs TEXT, ${sync})`,
      `CREATE TABLE projects (id TEXT PRIMARY KEY, task_ids TEXT, ${sync})`,
      `CREATE TABLE tasks (id TEXT PRIMARY KEY, project_ids TEXT, parent_task_ids TEXT, child_task_ids TEXT, ${sync})`,
      `CREATE TABLE history (id TEXT PRIMARY KEY, tbl TEXT, row_id TEXT, col TEXT, old TEXT, new TEXT, origin TEXT, ${sync})`,
      "INSERT INTO catalog_properties(id,tbl,col,type,ref_table,inverse) VALUES ('projects.task_ids','projects','task_ids','multi_ref','tasks','project_ids'),('tasks.project_ids','tasks','project_ids','multi_ref','projects','task_ids'),('tasks.parent_task_ids','tasks','parent_task_ids','multi_ref','tasks','child_task_ids'),('tasks.child_task_ids','tasks','child_task_ids','multi_ref','tasks','parent_task_ids')",
      `INSERT INTO projects(id,updated_at,hub_at) VALUES ('p','${T0}','${T0}')`,
      `INSERT INTO tasks(id,updated_at,hub_at) VALUES ('parent','${T0}','${T0}')`,
    ]) await db.prepare(sql).run();
    const siblings = Array.from({length: 12}, (_, i) => "sibling" + i);
    await db.prepare("UPDATE projects SET task_ids=?").bind(list(siblings)).run();
    await db.prepare("UPDATE tasks SET child_task_ids=?").bind(list(siblings)).run();
    const request = db.request.bind(db);
    const siblingReads = [];
    db.request = statement => {
      if (statement.sql?.startsWith("SELECT") && statement.args.includes(list(siblings))) siblingReads.push(statement.sql);
      return request(statement);
    };
    const task = {id: "child", project_ids: list(["p"]), parent_task_ids: list(["parent"]), updated_at: at(1)};
    const history = ["project_ids", "parent_task_ids"].map(col => event("tasks", task.id, col, null, task[col], at(1)));
    const out = await ROUTES["/v1/rows/push"]({table: "tasks", columns: Object.keys(task), rows: [task], history}, db);
    expect(out).toMatchObject({upserted: 1, rejected: []});
    expect(await db.prepare("SELECT task_ids FROM projects WHERE id='p'").first()).toEqual({task_ids: list([...siblings, "child"])});
    expect(await db.prepare("SELECT child_task_ids FROM tasks WHERE id='parent'").first()).toEqual({child_task_ids: list([...siblings, "child"])});
    expect(siblingReads).toEqual([]);
  } finally { await db.close(); }
});

test("a D1 compound limit leaves the failed push retryable and the mirrors untouched", async () => {
  const db = hub();
  const prepare = db.prepare.bind(db);
  db.prepare = sql => Object.assign(prepare(sql), {sql});
  const batch = db.batch.bind(db);
  db.batch = async statements => {
    if (statements.some(s => s.sql.includes("life_write_conflict"))) {
      throw new Error("D1_ERROR: too many terms in compound SELECT: SQLITE_ERROR");
    }
    return batch(statements);
  };
  const item = {id: "new", group_ids: list(["g1"]), updated_at: at(1)};
  for (const events of [[], [event("items", item.id, "group_ids", null, item.group_ids, at(1))]]) {
    expect(await push(db, "items", [item], events)).toMatchObject({
      upserted: 0, rejected: [{id: "new", rule: "write-budget", retryable: true}],
    });
    expect(row(db, "groups", "g1").item_ids).toBeNull();
  }
  db.batch = batch;
  expect(await accepted(db, "items", [item])).toMatchObject({upserted: 1});
  expect(row(db, "groups", "g1").item_ids).toBe(list(["new"]));
});

test("restoring a deleted link cannot evict the new holder of a full list", async () => {
  const db = hub();
  db.db.exec("UPDATE catalog_properties SET max_items=1 WHERE id='groups.task_ids'");
  const send = (id, n, deleted_at) => ROUTES["/v1/rows/push"]({
    table: "tasks", columns: ["id", "group_id", "deleted_at", "updated_at"],
    rows: [{ id, group_id: "g1", deleted_at, updated_at: at(n) }],
  }, db);
  await send("first", 1, null);
  await send("first", 2, at(2));
  expect(ids(db, "groups", "g1", "task_ids")).toEqual([]);
  await send("next", 3, null);
  expect((await send("first", 4, null)).rejected).toMatchObject([{rule: "max_items"}]);
  expect(row(db, "tasks", "first").deleted_at).toBe(at(2));
  expect(ids(db, "groups", "g1", "task_ids")).toEqual(["next"]);
});

test("sparse delete keeps membership cells and restores only the current links once", async () => {
  const db = hub();
  const send = async (n, values) => {
    const item = { id: "i", updated_at: at(n), ...values };
    const result = await ROUTES["/v1/rows/push"]({ table: "items", columns: Object.keys(item), rows: [item] }, db);
    expect(result.rejected).toEqual([]);
  };
  await send(1, { group_ids: list(["g1", "g2"]) });
  await send(2, { deleted_at: at(2) });
  expect(ids(db, "items", "i", "group_ids")).toEqual(["g1", "g2"]);
  expect(ids(db, "groups", "g1", "item_ids")).toEqual([]);
  await send(3, { group_ids: list(["g2", "g3"]) });
  expect(ids(db, "groups", "g3", "item_ids")).toEqual([]);
  await accepted(db, "items", [{ id: "other", group_ids: list(["g2"]), updated_at: at(4) }]);
  await send(5, { deleted_at: null });
  await send(6, { deleted_at: null });
  expect(ids(db, "groups", "g1", "item_ids")).toEqual([]);
  expect(ids(db, "groups", "g2", "item_ids")).toEqual(["other", "i"]);
  expect(ids(db, "groups", "g3", "item_ids")).toEqual(["i"]);
});
