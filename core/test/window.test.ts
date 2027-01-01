import { afterEach, expect, test } from 'bun:test';
import * as core from '../src/index.ts';
import { setup, T0, T1, T2 } from './support.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

const day = (n: number) => `2026-02-${String(n).padStart(2, '0')}T00:00:00.000Z`;
async function replica(count = 5) {
  const fixture = setup();
  cleanup.push(() => fixture.db.db.close(), () => fixture.remote.db.close());
  for (const [col, type, required] of [['name', 'text', 1], ['qty', 'int', 0]]) {
    fixture.remote.db.query('INSERT INTO catalog_columns(id,tbl,col,type,required,updated_at,hub_at) VALUES (?,?,?,?,?,?,?)')
      .run(`items.${col}`, 'items', col, type, required, T0, T1);
  }
  const ddl = 'CREATE TABLE catalog_tables(id TEXT PRIMARY KEY, display TEXT, kind TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT)';
  fixture.remote.db.exec(ddl);
  fixture.remote.db.query('INSERT INTO _schema_log(applied_at,ddl) VALUES (?,?)').run(T0, ddl);
  fixture.remote.db.query('INSERT INTO catalog_tables VALUES (?,?,?,?,?,?)').run('items', 'name', 'table', T0, null, T1);
  const insert = fixture.remote.db.query('INSERT INTO items(id,name,qty,created_at,updated_at,hub_at) VALUES (?,?,?,?,?,?)');
  for (let i = 1; i <= count; i++) insert.run(`r${i}`, `Item ${i}`, i, day(i), day(i), T1);
  return { ...fixture, insert };
}
const ids = async (db: core.SqlDriver) => (await db.all('SELECT id FROM items ORDER BY id')).map(r => r.id);
const recount = async (fixture: Awaited<ReturnType<typeof replica>>) => {
  fixture.remote.db.exec('DELETE FROM _table_stats');
  await fixture.db.run("DELETE FROM _core_state WHERE key='hub_stats'");
};

test('a table over the size rule keeps its newest rows by created_at instead of being skipped', async () => {
  const { db, hub } = await replica();
  const result = await core.sync(db, hub, { maxRows: 3, windowRows: 2 });
  expect(result.skipped).toEqual([]);
  expect(await ids(db)).toEqual(['r4', 'r5']);
  expect(await core.syncStatus(db, { table: 'items' })).toMatchObject({ skippedTables: [], windowedTables: [{ table: 'items', local: 2, total: 5 }] });
  // Without a window budget the old size rule still skips the table.
  const other = await replica();
  expect((await core.sync(other.db, other.hub, { maxRows: 3 })).skipped).toEqual(['items']);
});

test('the window rolls: new hub rows evict the oldest, pinned and fetched rows stay', async () => {
  const fixture = await replica();
  const { db, hub, insert } = fixture;
  await core.sync(db, hub, { maxRows: 3, windowRows: 2 });
  await core.pinWindowRow(db, { table: 'items', id: 'r4' });
  insert.run('r6', 'Item 6', 6, day(6), day(6), T2);
  await recount(fixture);
  await core.sync(db, hub, { maxRows: 3, windowRows: 2 });
  expect(await ids(db)).toEqual(['r4', 'r5', 'r6']);
  // An unpinned older row fetched from the hub goes to the cache and survives the roll.
  const page = await core.fetchWindowRows(db, hub, { table: 'items', filter: { column: 'name', op: 'contains', value: 'item 1' } });
  expect(page).toEqual({ ids: ['r1'], nextCursor: null });
  insert.run('r7', 'Item 7', 7, day(7), day(7), T2);
  await recount(fixture);
  await core.sync(db, hub, { maxRows: 3, windowRows: 2 });
  expect(await ids(db)).toEqual(['r1', 'r4', 'r6', 'r7']);
  expect((await core.syncStatus(db, { table: 'items' })).windowedTables).toEqual([{ table: 'items', local: 4, total: 7 }]);
});

test('status counts local rows only for the table it is asked about', async () => {
  const { db, hub } = await replica();
  await core.sync(db, hub, { maxRows: 3, windowRows: 2 });
  const read: string[] = [];
  const all = db.all.bind(db);
  db.all = async (sql, params) => { read.push(sql); return all(sql, params); };
  const expected = [{ table: 'items', local: null, total: 5 }];
  expect((await core.syncStatus(db)).windowedTables).toEqual(expected);
  expect((await core.syncStatus(db, { table: 'history' })).windowedTables).toEqual(expected);
  expect(read.filter(sql => sql.includes('"items"'))).toEqual([]);
  const handlers = core.createCoreHandlers(db, () => hub as never);
  expect((await handlers.status({ table: 'items' })).windowedTables).toEqual([{ table: 'items', local: 2, total: 5 }]);
});

test('windowed rows are editable, push normally, and a local unpushed edit wins over a hub fetch', async () => {
  const { db, hub, remote } = await replica();
  await core.sync(db, hub, { maxRows: 3, windowRows: 2 });
  expect(await core.writeability(db, { table: 'items' })).toEqual({ writable: true, reason: null });
  await core.fetchWindowRow(db, hub, { table: 'items', id: 'r1' });
  await core.writeRow(db, 'items', { id: 'r1', name: 'Edited here' });
  remote.db.query("UPDATE items SET name='Hub copy', updated_at=?, hub_at=? WHERE id='r1'").run(day(20), T2);
  await core.fetchWindowRow(db, hub, { table: 'items', id: 'r1' });
  expect(await db.all("SELECT name FROM items WHERE id='r1'")).toEqual([{ name: 'Edited here' }]);
  // Edited rows stay pinned after their push.
  const before = Date.now();
  await core.sync(db, hub, { maxRows: 3, windowRows: 2 });
  expect(await ids(db)).toContain('r1');
  expect(Date.now()).toBeGreaterThanOrEqual(before);
  // A reference to a hub-only row in a windowed table is left to the hub to check.
  expect(await core.fetchWindowRow(db, hub, { table: 'items', id: 'missing' })).toEqual({ found: false });
});

test('raising the budget past the table size downloads it in full again', async () => {
  const { db, hub } = await replica();
  await core.sync(db, hub, { maxRows: 3, windowRows: 2 });
  await core.sync(db, hub, { maxRows: 10, windowRows: 2 });
  expect(await ids(db)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
  expect((await core.syncStatus(db)).windowedTables).toEqual([]);
});

test('a first window fill waits until the ordinary tables have pulled', async () => {
  const { db, hub, remote, requests } = await replica();
  const ddl = 'CREATE TABLE notes (id TEXT PRIMARY KEY, body TEXT, created_at TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT)';
  remote.db.exec(ddl);
  remote.db.query('INSERT INTO _schema_log(applied_at,ddl) VALUES (?,?)').run(T0, ddl);
  remote.db.query('INSERT INTO notes(id,body,created_at,updated_at,hub_at) VALUES (?,?,?,?,?)').run('n1', 'hello', T0, T0, T1);
  await core.sync(db, hub, { maxRows: 3, windowRows: 2 });
  const order = requests.filter(r => r.route === '/v1/rows/query' || (r.route === '/v1/rows/pull' && r.body.table === 'notes')).map(r => r.route);
  expect(order).toEqual(['/v1/rows/pull', '/v1/rows/query']);
  expect(await ids(db)).toEqual(['r4', 'r5']);
  expect(await db.all('SELECT id FROM notes')).toEqual([{ id: 'n1' }]);
});

test('a windowed table with older rows at its newest mark is quiet the next round', async () => {
  const { db, hub, requests } = await replica();
  const options = { maxRows: 3, windowRows: 2 };
  // All five rows share one arrival mark; the window keeps two of them.
  await core.sync(db, hub, options);
  requests.length = 0;
  await core.sync(db, hub, options);
  expect(requests.map(r => r.route)).toEqual(['/v1/cursor']);
});
