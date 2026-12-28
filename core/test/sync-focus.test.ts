import { afterEach, expect, test } from 'bun:test';
import * as core from '../src/index.ts';
import { coverageProblem } from '../src/coverage.ts';
import { setup, T0, T1, T2 } from './support.ts';

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });
const day = (n: number) => `2026-02-${String(n).padStart(2, '0')}T00:00:00.000Z`;
const minute = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 60_000).toISOString();
const RULE = "SELECT p.id FROM places p WHERE NOT EXISTS (SELECT 1 FROM provenance v WHERE v.to_ref=p.id)";

/** items, places (its rule reads provenance), projects, sidebar_pins and an append-only provenance log. */
function estate({ rule = true, log = 5 } = {}) {
  const fixture = setup();
  cleanup.push(() => fixture.db.db.close(), () => fixture.remote.db.close());
  const sync = 'created_at TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT';
  for (const ddl of [
    `CREATE TABLE places (id TEXT PRIMARY KEY, name TEXT, project TEXT, ${sync})`,
    `CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT, ${sync})`,
    `CREATE TABLE zebras (id TEXT PRIMARY KEY, name TEXT, ${sync})`,
    `CREATE TABLE sidebar_pins (id TEXT PRIMARY KEY, tbl TEXT, position INTEGER, ${sync})`,
    'CREATE TABLE catalog_tables (id TEXT PRIMARY KEY, display TEXT, kind TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT)',
    `CREATE TABLE provenance (id TEXT PRIMARY KEY, to_ref TEXT, ${sync})`,
  ]) {
    fixture.remote.db.exec(ddl);
    fixture.remote.db.query('INSERT INTO _schema_log(applied_at,ddl) VALUES (?,?)').run(T0, ddl);
  }
  for (const table of ['items', 'places', 'projects', 'zebras', 'provenance']) fixture.remote.db.query('INSERT INTO catalog_tables VALUES (?,?,?,?,?,?)').run(table, 'name', 'table', T0, null, T1);
  const property = fixture.remote.db.query('INSERT INTO catalog_properties(id,tbl,col,type,ref_table,updated_at,hub_at) VALUES (?,?,?,?,?,?,?)');
  for (const table of ['items', 'places', 'projects', 'zebras']) property.run(`${table}.name`, table, 'name', 'text', null, T0, T1);
  property.run('places.project', 'places', 'project', 'ref', 'projects', T0, T1);
  if (rule) fixture.remote.db.query('INSERT INTO catalog_rules(id,tbl,kind,enforce,sql,text,updated_at,hub_at) VALUES (?,?,?,?,?,?,?,?)').run('evidence', 'places', 'invariant', 1, RULE, 'Needs evidence', T0, T1);
  const row = (table: string, id: string, hubAt = T1) => fixture.remote.db.query(`INSERT INTO ${table}(id,name,created_at,updated_at,hub_at) VALUES (?,?,?,?,?)`).run(id, id, T0, T0, hubAt);
  for (const table of ['items', 'places', 'projects', 'zebras']) row(table, `${table}-1`);
  const evidence = fixture.remote.db.query('INSERT INTO provenance(id,to_ref,created_at,updated_at,hub_at) VALUES (?,?,?,?,?)');
  // The place's evidence is the oldest row: outside any recent window.
  for (let i = 1; i <= log; i++) evidence.run(`v${i}`, i === 1 ? 'places-1' : `x${i}`, minute(i), T0, T1);
  return { ...fixture, row, evidence };
}
/** bun:sqlite cannot report reads, so name the tables the fixture's own rules use. */
function reporting(db: ReturnType<typeof estate>['db']) {
  const tables = ['places', 'projects', 'provenance', 'items', 'zebras'];
  return Object.assign(db, { readDependencies: async (statements: readonly { sql: string }[]) =>
    ({ tables: tables.filter(t => statements.some(s => new RegExp(`\\b${t}\\b`).test(s.sql))) }) });
}
const pulled = (requests: { route: string; body: any }[]) => requests
  .filter(r => r.route === '/v1/rows/pull' && !r.body.after).map(r => r.body.table).filter((t: string) => !t.startsWith('catalog_'));

test('a round pulls the focused table, then what its edits check, then the pinned tables', async () => {
  const { db, hub, remote, requests } = estate();
  remote.db.query('INSERT INTO sidebar_pins(id,tbl,position,created_at,updated_at,hub_at) VALUES (?,?,?,?,?,?)').run('p', 'zebras', 0, T0, T0, T1);
  await core.sync(db, { ...hub, focus: () => ['places'] });
  expect(pulled(requests)).toEqual(['places', 'projects', 'provenance', 'sidebar_pins', 'zebras', 'items', 'history']);
});

test('a table opened during a round moves ahead of the tables still waiting', async () => {
  const { db, hub, requests } = estate();
  let open = 'items';
  await core.sync(db, { ...hub, focus: () => [open], post(route, body) {
    if (route === '/v1/rows/pull' && body.table === 'items') open = 'zebras';
    return hub.post(route, body);
  } });
  expect(pulled(requests).slice(0, 2)).toEqual(['items', 'zebras']);
});

test('each table opens for edits when it and its references arrive, before the round ends', async () => {
  const { db, hub } = estate({ rule: false });
  const seen: Record<string, boolean> = {};
  const writable = async (table: string) => (await core.writeability(db, { table })).writable;
  await expect(core.sync(db, { ...hub, focus: () => ['places'], async post(route, body) {
    if (route === '/v1/rows/pull' && body.table === 'places') {
      seen.before = await writable('places');
      expect((await core.writeability(db, { table: 'places' })).reason?.message).toContain('still downloading');
    }
    if (route === '/v1/rows/pull' && body.table === 'projects') {
      seen.arrived = await writable('places');
      // Its project has not arrived: an unchanged reference is the hub's to check.
      await core.writeRow(db, 'places', { id: 'places-1', name: 'Edited early', project: 'projects-1' });
    }
    if (route === '/v1/rows/pull' && body.table === 'zebras') throw new Error('offline');
    return hub.post(route, body);
  } })).rejects.toThrow('offline');
  expect(seen).toEqual({ before: false, arrived: true });
  expect([await writable('places'), await writable('zebras')]).toEqual([true, false]);
  expect((await core.syncStatus(db)).lastSuccessfulSync).toBeNull();
  const done = await core.sync(db, hub);
  expect(done.rejected).toEqual([]);
  expect(await writable('zebras')).toBe(true);
  // A reference that is really missing is refused once its table has arrived.
  await expect(core.writeRow(db, 'places', { id: 'places-1', project: 'nowhere' })).rejects.toBeInstanceOf(core.ValidationError);
});

test('a table over the size rule is refused as not synced while the first round is still running', async () => {
  const { db, hub, row } = estate({ rule: false });
  for (let i = 2; i < 6; i++) row('items', `items-${i}`);
  await expect(core.sync(db, { ...hub, async post(route, body) {
    if (route === '/v1/rows/pull' && body.table === 'zebras') throw new Error('offline');
    return hub.post(route, body);
  } }, { maxRows: 2, tables: { provenance: true, catalog_properties: true } })).rejects.toThrow('offline');
  expect((await core.writeability(db, { table: 'items' })).reason?.rule).toBe('not_synced');
});

test('a table over the size rule waits at its cursor until it is focused', async () => {
  const { db, hub, evidence, row, requests } = estate();
  const options = { maxRows: 4, tables: { catalog_properties: true, provenance: true } };
  const waiting = { ...hub, focus: () => ['items'] };
  await core.sync(db, waiting, options);
  expect(await db.all('SELECT count(*) AS n FROM provenance')).toEqual([{ n: 5 }]);
  evidence.run('v6', 'x6', day(6), day(6), T2);
  row('items', 'items-2', T2);
  requests.length = 0;
  await core.sync(db, waiting, options);
  expect(pulled(requests)).toEqual(['items']);
  expect(await coverageProblem(db)).toBeNull();
  await core.sync(db, { ...hub, focus: () => ['provenance'] }, options);
  expect(await db.all("SELECT id FROM provenance WHERE id='v6'")).toEqual([{ id: 'v6' }]);
  // A host that never says what is open gets every table, whatever its size.
  evidence.run('v7', 'x7', day(7), day(7), new Date().toISOString());
  await core.sync(db, hub, options);
  expect(await db.all("SELECT id FROM provenance WHERE id='v7'")).toEqual([{ id: 'v7' }]);
});

test('a waiting window far behind refills with its newest rows instead of every change', async () => {
  const { db, hub, evidence, requests } = estate({ log: 260 });
  const options = { maxRows: 250, windowRows: 200 };
  await core.sync(db, { ...hub, focus: () => [] }, options);
  for (let i = 0; i < 1000; i++) evidence.run(`w${String(i).padStart(4, '0')}`, 'x', new Date(Date.UTC(2026, 5, 1) + i * 1000).toISOString(), T0, T2);
  requests.length = 0;
  await core.sync(db, { ...hub, focus: () => ['provenance'] }, options);
  const routes = requests.filter(r => r.body.table === 'provenance').map(r => r.route);
  expect(routes).toEqual(['/v1/rows/pull', '/v1/rows/query']);
  expect((await db.all('SELECT id FROM provenance ORDER BY id')).map(r => r.id)).toEqual(Array.from({ length: 200 }, (_, i) => `w${String(i + 800).padStart(4, '0')}`));
  requests.length = 0;
  await core.sync(db, { ...hub, focus: () => ['provenance'] }, options);
  expect(requests.map(r => r.route)).toEqual(['/v1/cursor']);
});

test.each([
  ['a recent-row window', { maxRows: 3, windowRows: 2 }],
  ['a waiting table', { maxRows: 3, tables: { provenance: true } }],
])('a rule that reads %s is left to the hub, which still enforces it', async (_name, options) => {
  const { db, remote, row, evidence, ...fixture } = estate();
  const hub = { ...fixture.hub, focus: () => ['places'] };
  reporting(db);
  await core.sync(db, hub, options);
  // The place has evidence on the hub; this device may not hold it.
  await core.writeRow(db, 'places', { id: 'places-1', name: 'Edited' });
  expect((await core.sync(db, hub, options)).rejected).toEqual([]);
  expect(remote.db.query("SELECT name FROM places WHERE id='places-1'").get()).toEqual({ name: 'Edited' });
  const created = await core.writeRow(db, 'places', { name: 'No evidence anywhere' });
  const { rejected } = await core.sync(db, hub, options);
  expect(rejected.map(r => [r.id, r.rule])).toEqual([[created.id, 'evidence']]);
});

test('a rule over complete tables is still checked before the write', async () => {
  const { db, hub } = estate();
  reporting(db);
  await core.sync(db, hub);
  await core.writeRow(db, 'places', { id: 'places-1', name: 'Edited' });
  await expect(core.writeRow(db, 'places', { name: 'No evidence anywhere' })).rejects.toBeInstanceOf(core.ValidationError);
});

test('opening a view brings the waiting tables it reads up to date, through other views', async () => {
  const { db, hub, evidence } = estate();
  const options = { maxRows: 4, tables: { catalog_properties: true, provenance: true } };
  await core.sync(db, { ...hub, focus: () => [] }, options);
  await db.run('CREATE VIEW feed AS SELECT id,to_ref FROM provenance');
  await db.run('CREATE VIEW recent_feed AS SELECT * FROM feed');
  evidence.run('v6', 'x6', day(6), day(6), T2);
  await core.sync(db, { ...hub, focus: () => ['items'] }, options);
  expect(await db.all("SELECT id FROM provenance WHERE id='v6'")).toEqual([]);
  await core.sync(db, { ...hub, focus: () => ['recent_feed'] }, options);
  expect(await db.all("SELECT id FROM provenance WHERE id='v6'")).toEqual([{ id: 'v6' }]);
});

test('a round with no updates asks one question and leaves every table alone', async () => {
  const { db, hub, row, requests } = estate();
  await core.sync(db, hub);
  await core.sync(db, hub);
  const run = db.run.bind(db), touched: string[] = [];
  db.run = async (sql, params) => {
    if (/_core_(sync|coverage|pull_progress|pull_marks)\b/.test(sql) && params?.length) touched.push(String(params[0]));
    return run(sql, params);
  };
  requests.length = 0;
  expect(await core.sync(db, hub)).toMatchObject({ pulled: 0, pushed: 0 });
  expect(requests.map(r => r.route)).toEqual(['/v1/cursor']);
  expect(touched.filter(t => !/^\d{4}-/.test(t))).toEqual([]);
  expect(await coverageProblem(db)).toBeNull();
  // A later change on either side still travels, once.
  row('items', 'items-2', new Date().toISOString());
  await core.writeRow(db, 'zebras', { id: 'zebras-1', name: 'Local edit' });
  await Bun.sleep(2); // the push cursor is inclusive: an edit in its own millisecond is sent twice
  expect(await core.sync(db, hub)).toMatchObject({ pulled: 1, rejected: [] });
  requests.length = 0;
  await core.sync(db, hub);
  await core.sync(db, hub);
  expect(requests.filter(r => r.route === '/v1/rows/push')).toEqual([]);
});
