import { expect, test } from 'bun:test';
import * as core from '../src/index.ts';
import { coverageProblem } from '../src/coverage.ts';
import { schema, setup, T0, T1, T2 } from './support.ts';

/** Every table's certificate as replicas stored it before the schema text moved out of the rows. */
async function legacy(db: core.SqlDriver) {
  const objects = await db.all("SELECT type,name,tbl_name,sql FROM main.sqlite_master WHERE substr(name,1,1) != '_' AND substr(name,1,7) != 'sqlite_' ORDER BY type,name");
  const [log] = await db.all('SELECT count(*) AS n,coalesce(max(id),0) AS last FROM _schema_log');
  const text = JSON.stringify([objects.map(r => [r.type, r.name, r.tbl_name, r.sql]), [log.n, log.last]]);
  await db.run('UPDATE _core_coverage SET schema=?', [text]);
  await db.run("DELETE FROM _core_state WHERE key='coverage_schema'");
  return text;
}
const pulls = (requests: { route: string; body: any }[], table: string) =>
  requests.filter(r => r.route === '/v1/rows/pull' && r.body.table === table).map(r => r.body.since);
const trusted = async (db: core.SqlDriver) => await coverageProblem(db, ['items']) === null;

test('a certificate stays small however large the whole schema is', async () => {
  const { db, hub, remote } = setup();
  const ddl = `CREATE TABLE wide (id TEXT PRIMARY KEY, ${Array.from({ length: 500 }, (_, i) => `column_${i} TEXT`).join(', ')}, updated_at TEXT, hub_at TEXT)`;
  remote.db.exec(ddl);
  remote.db.query('INSERT INTO _schema_log(applied_at,ddl) VALUES (?,?)').run(T0, ddl);
  await core.sync(db, hub);
  const [{ size }] = await db.all("SELECT max(length(schema)) AS size FROM _core_coverage WHERE tbl<>'wide'");
  expect(Number(size)).toBeLessThan(1000);
  expect(await trusted(db)).toBe(true);
});

test('certificates stored with the whole schema shrink in place and keep their cursors and trust', async () => {
  const { db, hub, remote, requests } = setup();
  remote.db.query('INSERT INTO items(id,name,updated_at,hub_at) VALUES (?,?,?,?)').run('a', 'A', T0, T1);
  await core.sync(db, hub);
  const text = await legacy(db);
  await core.syncStatus(db);
  const rows = await db.all('SELECT schema FROM _core_coverage');
  expect(rows.length).toBe(schema.length);
  for (const row of rows) expect(String(row.schema).length).toBeLessThan(text.length);
  expect(await trusted(db)).toBe(true);
  remote.db.query('INSERT INTO items(id,name,updated_at,hub_at) VALUES (?,?,?,?)').run('b', 'B', T0, T2);
  requests.length = 0;
  await core.sync(db, hub);
  expect(pulls(requests, 'items')).toEqual([T1]);
});

test('a whole-schema certificate of another schema keeps its cursor but earns no trust', async () => {
  const { db, hub, remote, requests } = setup();
  remote.db.query('INSERT INTO items(id,name,updated_at,hub_at) VALUES (?,?,?,?)').run('a', 'A', T0, T1);
  await core.sync(db, hub);
  await legacy(db);
  await db.run('CREATE VIEW item_names AS SELECT id,name FROM items');
  expect(await trusted(db)).toBe(false);
  await core.syncStatus(db);
  expect(await trusted(db)).toBe(false);
  remote.db.query('INSERT INTO items(id,name,updated_at,hub_at) VALUES (?,?,?,?)').run('b', 'B', T0, T2);
  requests.length = 0;
  await core.sync(db, hub);
  expect(pulls(requests, 'items')).toEqual([T1]);
  expect(await trusted(db)).toBe(true);
});

test('a certificate whose own table changed is not carried over', async () => {
  const { db, hub, remote, requests } = setup();
  remote.db.query('INSERT INTO items(id,name,updated_at,hub_at) VALUES (?,?,?,?)').run('a', 'A', T0, T1);
  await core.sync(db, hub);
  const text = await legacy(db);
  await db.run("UPDATE _core_coverage SET schema=? WHERE tbl='items'", [text.replace('name TEXT, qty', 'title TEXT, qty')]);
  requests.length = 0;
  await core.sync(db, hub);
  expect(pulls(requests, 'items')).toEqual(['']);
});

test('trust does not return when the stored schema is lost, until a round certifies again', async () => {
  const { db, hub } = setup();
  await core.sync(db, hub);
  await db.run("DELETE FROM _core_state WHERE key='coverage_schema'");
  expect(await trusted(db)).toBe(false);
  await core.sync(db, hub);
  expect(await trusted(db)).toBe(true);
});

test('a certificate issued under an earlier schema is not trusted beside current ones', async () => {
  const { db, hub } = setup();
  await core.sync(db, hub);
  await db.run(`UPDATE _core_coverage SET schema=json_set(schema,'$[1]','earlier') WHERE tbl='items'`);
  expect(await trusted(db)).toBe(false);
  expect(await coverageProblem(db, ['history'])).toBeNull();
  await core.sync(db, hub);
  expect(await trusted(db)).toBe(true);
});
