// A push with attached history needs each row's stored OLD/NEW cells. SQLite
// decides them (a scratch copy, one extra write trip); for plain text cells the
// hub predicts them from the rows it already read. The prediction must be
// exactly what SQLite reports, or it must decline.
import { expect, test } from "bun:test";
import { D1Shim } from "./d1shim.js";
import { predictedTransitions, storedTransitions } from "../src/history.js";
import { storedById, TABLE_INFO } from "../src/validate.js";

const upsertSql = (table, cols) =>
  `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(", ")}) SELECT ${cols.map((c) => `json_extract(value, '$.${c}')`).join(", ")} FROM json_each(?) WHERE true ` +
  `ON CONFLICT(id) DO UPDATE SET ${cols.filter((c) => c !== "id").map((c) => `"${c}" = excluded."${c}"`).join(", ")} WHERE excluded.updated_at > "${table}".updated_at`;

async function both(db, table, rows) {
  const schema = (await db.prepare(TABLE_INFO).bind(table).all()).results;
  const strict = /STRICT\s*$/.test(db.db.query("SELECT sql FROM sqlite_master WHERE name = ?").get(table).sql);
  const predicted = predictedTransitions(schema, rows, await storedById(db, table, rows));
  const actual = await storedTransitions(db, table, schema, strict, rows, upsertSql);
  return { predicted, actual };
}

const stamp = (n) => `2026-01-01T00:00:${String(n).padStart(2, "0")}.000Z`;

test("predicted text transitions equal what SQLite reports", async () => {
  for (const ddl of ["CREATE TABLE t (id TEXT PRIMARY KEY, a TEXT, b VARCHAR(20), c TEXT COLLATE NOCASE, updated_at TEXT, deleted_at TEXT, hub_at TEXT)",
    "CREATE TABLE t (id TEXT PRIMARY KEY, a TEXT, b TEXT, c TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT) STRICT"]) {
    const db = new D1Shim();
    db.db.exec(ddl);
    const values = [null, "", "x", "X", "x ", "12", "1.0", "naïve ☕ 🎉", "line\nbreak", "{\"a\":1}", "'quote\"", "a".repeat(5000)];
    let seed = 7;
    const pick = () => values[(seed = (seed * 1103515245 + 12345) % 2147483648) % values.length];
    for (let i = 0; i < 30; i++) db.db.query("INSERT INTO t (id, a, b, c, updated_at) VALUES (?, ?, ?, ?, ?)").run(`r${i}`, pick(), pick(), pick(), stamp(10 + (i % 5)));
    db.db.exec("UPDATE t SET updated_at = NULL WHERE id = 'r29'");
    let compared = 0;
    for (let round = 0; round < 40; round++) {
      const rows = [];
      for (let i = round % 3; i < 34; i += 3) {
        const row = { id: `r${i}`, updated_at: stamp(8 + ((i + round) % 9)) };
        if ((i + round) % 2) row.a = pick();
        if ((i + round) % 3) row.b = pick();
        if ((i + round) % 5) row.c = pick();
        if (i % 7 === 0) row.deleted_at = i % 2 ? stamp(20) : null;
        rows.push(row);
      }
      const { predicted, actual } = await both(db, "t", rows);
      expect(predicted).not.toBeNull();
      expect(predicted).toEqual(actual);
      compared += actual.length;
    }
    expect(compared).toBeGreaterThan(150);
  }
});

test("a transition SQLite must decide is never predicted", async () => {
  const db = new D1Shim();
  db.db.exec("CREATE TABLE t (id TEXT PRIMARY KEY, a TEXT, n INTEGER, r REAL, j, k NUMERIC, m POINT, updated_at TEXT, deleted_at TEXT)");
  db.db.query("INSERT INTO t (id, a, n, r, j, k, updated_at) VALUES ('x', 'a', 1, 1.5, 'j', 2, ?)").run(stamp(1));
  db.db.query("INSERT INTO t (id, a, updated_at) VALUES ('odd', 'a', 'yesterday')").run();
  db.db.query("INSERT INTO t (id, a, updated_at) VALUES ('blob', x'00ff', ?)").run(stamp(1));
  const declined = async (rows) => (await both(db, "t", rows)).predicted;
  const at = stamp(2);
  // Other affinities convert on store.
  for (const cell of [{ n: 2 }, { n: "2" }, { r: 2 }, { j: "x" }, { k: "3" }, { m: "p" }]) expect([cell, await declined([{ id: "x", updated_at: at, ...cell }])]).toEqual([cell, null]);
  // A number or boolean pushed into a text cell becomes text.
  for (const a of [5, 1.5, true]) expect([a, await declined([{ id: "x", updated_at: at, a }])]).toEqual([a, null]);
  // Text JSON cannot carry intact.
  for (const a of ["nul\u0000byte", "lone \ud800 surrogate"]) expect([a, await declined([{ id: "x", updated_at: at, a }])]).toEqual([a, null]);
  // Two revisions of one row build on each other; a stored blob or a stamp outside the format compares SQLite's way.
  expect(await declined([{ id: "x", updated_at: at, a: "b" }, { id: "x", updated_at: stamp(3), a: "c" }])).toBeNull();
  expect(await declined([{ id: "blob", updated_at: at, a: "b" }])).toBeNull();
  expect(await declined([{ id: "odd", updated_at: at, a: "b" }])).toBeNull();
  expect(await declined([{ id: "x", updated_at: "tomorrow", a: "b" }])).toBeNull();
  // The plain case beside them is predicted, and a new row has no transition.
  expect(await both(db, "t", [{ id: "x", updated_at: at, a: "b" }, { id: "new", updated_at: at, a: "b" }])).toEqual({
    predicted: [{ row_id: "x", col: "a", updated_at: at, old: "a", new: "b" }], actual: [{ row_id: "x", col: "a", updated_at: at, old: "a", new: "b" }] });
});
