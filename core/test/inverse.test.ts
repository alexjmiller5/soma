import { afterEach, expect, test } from 'bun:test';
import { writeRow, ValidationError } from '../src/write.ts';
import { sync as syncCore } from '../src/sync.ts';
import type { Hub } from '../src/driver.ts';
import { TestSql, T0, T1 } from './support.ts';
// @ts-ignore The production Worker is JavaScript, exercised through its real HTTP interface.
import worker from '../../worker/src/index.js';
// @ts-ignore Existing D1-compatible SQLite test adapter.
import { D1Shim } from '../../worker/test/d1shim.js';

const databases: { close(): void }[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const stamps = 'created_at TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT';
const now = { now: () => new Date(T1), origin: 'test-device' };
const stamp = (name: string) => `CREATE TRIGGER ${name}_updated_at AFTER UPDATE ON ${name} FOR EACH ROW WHEN NEW.updated_at = OLD.updated_at BEGIN UPDATE ${name} SET updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE rowid = NEW.rowid; END`;

async function local() {
  const db = new TestSql();
  databases.push(db.db);
  for (const ddl of [
    `CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT, item_ids TEXT, task_ids TEXT, ${stamps})`,
    `CREATE TABLE items (id TEXT PRIMARY KEY, name TEXT, group_ids TEXT, plain_ids TEXT, ${stamps})`,
    `CREATE TABLE tasks (id TEXT PRIMARY KEY, group_id TEXT, ${stamps})`,
    `CREATE TABLE nodes (id TEXT PRIMARY KEY, up TEXT, down TEXT, ${stamps})`,
    stamp('groups'), stamp('items'), stamp('tasks'), stamp('nodes'),
    `CREATE TABLE catalog_properties (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, type TEXT, required INTEGER, sort INTEGER, options TEXT, inputs TEXT, default_value TEXT, options_sql TEXT, max_items INTEGER, ref_table TEXT, inverse TEXT, derived_by TEXT, immutable INTEGER, deprecated INTEGER, ${stamps})`,
    `CREATE TABLE catalog_rules (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, kind TEXT, enforce INTEGER, sql TEXT, text TEXT, ${stamps})`,
    `CREATE TABLE history (id TEXT PRIMARY KEY, tbl TEXT, row_id TEXT, col TEXT, old TEXT, new TEXT, origin TEXT, ${stamps})`,
  ]) await db.run(ddl);
  const property = (tbl: string, col: string, type: string, ref: string | null = null, inverse: string | null = null) =>
    db.run('INSERT INTO catalog_properties(id,tbl,col,type,ref_table,inverse) VALUES (?,?,?,?,?,?)', [`${tbl}.${col}`, tbl, col, type, ref, inverse]);
  await property('groups', 'name', 'text');
  await property('groups', 'item_ids', 'multi_ref', 'items', 'group_ids');
  await property('groups', 'task_ids', 'multi_ref', 'tasks', 'group_id');
  await property('items', 'name', 'text');
  await property('items', 'group_ids', 'multi_ref', 'groups', 'item_ids');
  await property('items', 'plain_ids', 'multi_ref', 'groups');
  await property('tasks', 'group_id', 'ref', 'groups', 'task_ids');
  await property('nodes', 'up', 'ref', 'nodes', 'down');
  await property('nodes', 'down', 'multi_ref', 'nodes', 'up');
  for (const id of ['g1', 'g2', 'g3']) await db.run('INSERT INTO groups(id,created_at,updated_at) VALUES (?,?,?)', [id, T0, T0]);
  return db;
}
const cell = async (db: TestSql, table: string, id: string, col: string) => {
  const value = (await db.all(`SELECT ${col} AS v FROM ${table} WHERE id=?`, [id]))[0]!.v as string | null;
  return value?.startsWith('[') ? JSON.parse(value) : value;
};
const create = (db: TestSql, table: string, id: string, patch: Record<string, unknown>) => writeRow(db, table, patch, { ...now, id: () => id });

test('a write adds and removes the link on the rows it names, from either side', async () => {
  const db = await local();
  await create(db, 'items', 'i1', { group_ids: ['g1'] });
  await create(db, 'items', 'i2', { group_ids: ['g1'] });
  expect(await cell(db, 'groups', 'g1', 'item_ids')).toEqual(['i1', 'i2']);
  await writeRow(db, 'items', { id: 'i1', group_ids: ['g2', 'g3'] }, now);
  expect(await cell(db, 'groups', 'g1', 'item_ids')).toEqual(['i2']);
  expect(await cell(db, 'groups', 'g2', 'item_ids')).toEqual(['i1']);
  await writeRow(db, 'groups', { id: 'g3', item_ids: ['i1', 'i2'] }, now);
  expect(await cell(db, 'items', 'i2', 'group_ids')).toEqual(['g1', 'g3']);
  await writeRow(db, 'groups', { id: 'g3', item_ids: null }, now);
  expect(await cell(db, 'items', 'i1', 'group_ids')).toEqual(['g2']);
  await writeRow(db, 'items', { id: 'i2', deleted_at: true }, now);
  expect(await cell(db, 'groups', 'g1', 'item_ids')).toEqual([]);
  expect(await cell(db, 'items', 'i2', 'group_ids')).toEqual(['g1']);
  await writeRow(db, 'items', { id: 'i2', deleted_at: null }, now);
  expect(await cell(db, 'groups', 'g1', 'item_ids')).toEqual(['i2']);
});

test('engine writes leave no history, revision or pending marker on the other row', async () => {
  const db = await local();
  await create(db, 'items', 'i1', { group_ids: ['g1'] });
  const edited = await writeRow(db, 'items', { id: 'i1', group_ids: ['g1', 'g2'] }, now);
  expect(await db.all('SELECT id,item_ids,updated_at FROM groups ORDER BY id')).toEqual([
    { id: 'g1', item_ids: '["i1"]', updated_at: T0 }, { id: 'g2', item_ids: '["i1"]', updated_at: T0 }, { id: 'g3', item_ids: null, updated_at: T0 },
  ]);
  expect(await db.all('SELECT tbl,row_id,col FROM history')).toEqual([{ tbl: 'items', row_id: 'i1', col: 'group_ids' }]);
  expect(await db.all('SELECT tbl,row_id,updated_at FROM _core_pending')).toEqual([{ tbl: 'items', row_id: 'i1', updated_at: edited.updated_at }]);
  expect(await db.all('SELECT name FROM temp.sqlite_master')).toEqual([]);
});

test('a single holder moves and the previous holder loses the link', async () => {
  const db = await local();
  await create(db, 'tasks', 't1', { group_id: 'g1' });
  await create(db, 'tasks', 't2', { group_id: 'g1' });
  expect(await cell(db, 'groups', 'g1', 'task_ids')).toEqual(['t1', 't2']);
  await writeRow(db, 'groups', { id: 'g2', task_ids: ['t1'] }, now);
  expect(await cell(db, 'tasks', 't1', 'group_id')).toBe('g2');
  expect(await cell(db, 'groups', 'g1', 'task_ids')).toEqual(['t2']);
  await writeRow(db, 'tasks', { id: 't1', group_id: 'g3' }, now);
  expect(await cell(db, 'groups', 'g2', 'task_ids')).toEqual([]);
  expect(await cell(db, 'groups', 'g3', 'task_ids')).toEqual(['t1']);
  await writeRow(db, 'tasks', { id: 't1', group_id: null }, now);
  expect(await cell(db, 'groups', 'g3', 'task_ids')).toEqual([]);
  expect(await db.all("SELECT 1 FROM history WHERE tbl='tasks' AND col='group_id' AND origin IS NOT 'test-device'")).toEqual([]);
  expect(await db.all("SELECT row_id FROM history WHERE tbl='groups'")).toEqual([{ row_id: 'g2' }]);
});

test('a one-item list holds one row like a ref', async () => {
  const db = await local();
  await db.run("UPDATE catalog_properties SET max_items=1 WHERE id='items.group_ids'");
  await create(db, 'items', 'i1', { group_ids: ['g1'] });
  await writeRow(db, 'groups', { id: 'g2', item_ids: ['i1'] }, now);
  expect(await cell(db, 'items', 'i1', 'group_ids')).toEqual(['g2']);
  expect(await cell(db, 'groups', 'g1', 'item_ids')).toEqual([]);
});

test('a table can pair two of its own columns', async () => {
  const db = await local();
  await create(db, 'nodes', 'a', {});
  await create(db, 'nodes', 'b', { up: 'a' });
  await create(db, 'nodes', 'c', { up: 'a' });
  expect(await cell(db, 'nodes', 'a', 'down')).toEqual(['b', 'c']);
  const moved = await writeRow(db, 'nodes', { id: 'c', down: ['b'] }, now);
  expect(moved.down).toBe('["b"]');
  expect(await cell(db, 'nodes', 'b', 'up')).toBe('c');
  expect(await cell(db, 'nodes', 'a', 'down')).toEqual(['c']);
  expect(await db.all('SELECT row_id,col FROM history ORDER BY rowid')).toEqual([{ row_id: 'c', col: 'down' }]);
});

test('a full counterpart list rejects the write and rolls it back', async () => {
  const db = await local();
  await db.run("UPDATE catalog_properties SET max_items=2 WHERE id='groups.item_ids'");
  await create(db, 'items', 'i1', { group_ids: ['g1'] });
  await create(db, 'items', 'i2', { group_ids: ['g1'] });
  let error: unknown;
  try { await create(db, 'items', 'i3', { group_ids: ['g2', 'g1'] }); } catch (caught) { error = caught; }
  expect((error as ValidationError).violations).toMatchObject([{ tbl: 'items', row_id: 'i3', col: 'group_ids', rule: 'max_items' }]);
  expect(await db.all("SELECT id FROM items WHERE id='i3'")).toEqual([]);
  expect(await cell(db, 'groups', 'g2', 'item_ids')).toBeNull();
  expect(await db.all('SELECT name FROM temp.sqlite_master')).toEqual([]);
});

test('unpaired and half-declared reference columns are left alone', async () => {
  const db = await local();
  await create(db, 'items', 'i1', { plain_ids: ['g1', 'g2'] });
  await writeRow(db, 'items', { id: 'i1', plain_ids: ['g3'] }, now);
  await db.run("UPDATE catalog_properties SET inverse=NULL WHERE id='groups.item_ids'");
  await writeRow(db, 'items', { id: 'i1', group_ids: ['g1'] }, now);
  expect(await db.all('SELECT id FROM groups WHERE item_ids IS NOT NULL OR updated_at<>?', [T0])).toEqual([]);
});

// Real replicas against the real hub: the edited row is pushed with its event,
// the engine-written row never is, and the hub's mirror comes back by pull.
async function fleet() {
  const remote = new D1Shim();
  databases.push(remote.db);
  const source = await local();
  remote.db.exec('CREATE TABLE _schema_log (id INTEGER PRIMARY KEY, applied_at TEXT, ddl TEXT)');
  for (const { sql } of await source.all("SELECT sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT LIKE '\\_%' ESCAPE '\\' ORDER BY rowid")) {
    remote.db.exec(String(sql));
    remote.db.query('INSERT INTO _schema_log(applied_at,ddl) VALUES (?,?)').run(T0, String(sql));
  }
  for (const table of ['catalog_properties', 'groups']) {
    for (const row of await source.all(`SELECT * FROM ${table}`)) {
      const keys = Object.keys(row);
      remote.db.query(`INSERT INTO ${table}(${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)
        .run(...keys.map(k => (k === 'hub_at' || k === 'updated_at' || k === 'created_at' ? T0 : row[k]) as string | null));
    }
  }
  const requests: { route: string; body: any }[] = [];
  const hub: Hub = { endpoint: 'https://hub.test', async post(route, body) {
    requests.push({ route, body });
    const response = await worker.fetch(new Request('https://hub.test' + route, {
      method: 'POST', headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }), { DB: remote, HUB_TOKEN: 'fixture' }, { waitUntil() {} });
    if (!response.ok) throw new Error(`hub HTTP ${response.status}`);
    return { data: await response.json(), date: new Date().toUTCString() };
  } };
  const replica = async () => { const db = new TestSql(); databases.push(db.db); await syncCore(db, hub); return db; };
  return { remote, hub, requests, replica };
}
const soon = (ms: number) => ({ now: () => new Date(Date.now() + ms), origin: 'replica' });

test('sync pushes the edited row only, and the hub mirror reaches every replica', async () => {
  const { remote, hub, requests, replica } = await fleet();
  const one = await replica(), two = await replica();
  await writeRow(one, 'items', { group_ids: ['g1'] }, { ...soon(0), id: () => 'i1' });
  expect(await cell(one, 'groups', 'g1', 'item_ids')).toEqual(['i1']);
  requests.length = 0;
  expect((await syncCore(one, hub)).rejected).toEqual([]);
  const pushed = requests.filter(r => r.route === '/v1/rows/push' && r.body.table !== 'history').map(r => [r.body.table, r.body.rows.map((row: any) => row.id)]);
  expect(pushed).toEqual([['items', ['i1']]]);
  expect(remote.db.query("SELECT item_ids,updated_at FROM groups WHERE id='g1'").get()).toEqual({ item_ids: '["i1"]', updated_at: '2026-01-01T00:00:00.001Z' });
  await syncCore(two, hub);
  expect(await cell(two, 'groups', 'g1', 'item_ids')).toEqual(['i1']);
  await syncCore(one, hub);
  expect(await one.all("SELECT item_ids,updated_at FROM groups WHERE id='g1'")).toEqual([{ item_ids: '["i1"]', updated_at: '2026-01-01T00:00:00.001Z' }]);
  expect(await one.all('SELECT * FROM _core_pending')).toEqual([]);
});

test('links added on two offline replicas both survive and both replicas converge', async () => {
  const { remote, hub, replica } = await fleet();
  const one = await replica();
  await writeRow(one, 'items', { group_ids: ['g1'] }, { ...soon(0), id: () => 'i1' });
  await syncCore(one, hub);
  const two = await replica();
  await writeRow(one, 'items', { id: 'i1', group_ids: ['g1', 'g2'] }, soon(50));
  await writeRow(two, 'items', { id: 'i1', group_ids: ['g1', 'g3'] }, soon(20));
  // the second device also drops a link the first one keeps
  await writeRow(two, 'items', { id: 'i1', group_ids: ['g3'] }, soon(30));
  expect((await syncCore(one, hub)).rejected).toEqual([]);
  expect((await syncCore(two, hub)).rejected).toEqual([]);
  expect(JSON.parse(String((remote.db.query("SELECT group_ids FROM items WHERE id='i1'").get() as any).group_ids))).toEqual(['g2', 'g3']);
  for (const db of [one, two, one, two]) await syncCore(db, hub);
  const state = async (db: TestSql) => [await db.all('SELECT id,group_ids,updated_at FROM items'), await db.all('SELECT id,item_ids,updated_at FROM groups ORDER BY id')];
  expect(await state(one)).toEqual(await state(two));
  expect((await state(one))[1]!.map(g => g.item_ids)).toEqual(['[]', '["i1"]', '["i1"]']);
  expect(remote.db.query('SELECT id,item_ids FROM groups ORDER BY id').all().map((g: any) => g.item_ids)).toEqual(['[]', '["i1"]', '["i1"]']);
});

test('a reorder of an ordered list writes nothing on the other side and survives sync beside another replica\'s added link', async () => {
  const { remote, hub, replica } = await fleet();
  const ddl = 'ALTER TABLE catalog_properties ADD COLUMN ordered INTEGER';
  remote.db.exec(ddl);
  remote.db.query('INSERT INTO _schema_log(applied_at,ddl) VALUES (?,?)').run(T0, ddl);
  remote.db.exec("UPDATE catalog_properties SET ordered=1 WHERE id='items.group_ids'");
  const one = await replica();
  await writeRow(one, 'items', { group_ids: ['g1', 'g2'] }, { ...soon(0), id: () => 'i1' });
  await syncCore(one, hub);
  const two = await replica();
  await syncCore(one, hub);
  const groups = await one.all('SELECT * FROM groups ORDER BY id');
  await writeRow(one, 'items', { id: 'i1', group_ids: ['g2', 'g1'] }, soon(50));
  expect(await cell(one, 'items', 'i1', 'group_ids')).toEqual(['g2', 'g1']);
  expect(await one.all('SELECT * FROM groups ORDER BY id')).toEqual(groups);
  await writeRow(two, 'items', { id: 'i1', group_ids: ['g1', 'g2', 'g3'] }, soon(20));
  expect((await syncCore(one, hub)).rejected).toEqual([]);
  expect((remote.db.query("SELECT group_ids FROM items WHERE id='i1'").get() as any).group_ids).toBe('["g2","g1"]');
  expect((await syncCore(two, hub)).rejected).toEqual([]);
  for (const db of [one, two, one, two]) await syncCore(db, hub);
  for (const db of [one, two]) expect(await cell(db, 'items', 'i1', 'group_ids')).toEqual(['g2', 'g1', 'g3']);
  expect(remote.db.query('SELECT id,item_ids FROM groups ORDER BY id').all().map((g: any) => g.item_ids)).toEqual(['["i1"]', '["i1"]', '["i1"]']);
});

test('deletion and restoration propagate through the hub without clearing single refs', async () => {
  const { hub, replica } = await fleet();
  const one = await replica(), two = await replica();
  await writeRow(one, 'tasks', { group_id: 'g1' }, { ...soon(0), id: () => 't' });
  await syncCore(one, hub);
  await syncCore(two, hub);
  for (const deleted_at of [true, null]) {
    await writeRow(one, 'tasks', { id: 't', deleted_at }, soon(deleted_at ? 50 : 100));
    expect((await syncCore(one, hub)).rejected).toEqual([]);
    await syncCore(two, hub);
    for (const db of [two, one]) {
      expect(await cell(db, 'groups', 'g1', 'task_ids')).toEqual(deleted_at ? [] : ['t']);
      expect(await cell(db, 'tasks', 't', 'group_id')).toBe('g1');
    }
  }
  await writeRow(one, 'groups', { id: 'g1', deleted_at: true }, soon(150));
  expect((await syncCore(one, hub)).rejected).toEqual([]);
  await syncCore(two, hub);
  expect(await cell(two, 'tasks', 't', 'group_id')).toBe('g1');
});
