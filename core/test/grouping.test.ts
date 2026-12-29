import { afterEach, expect, test } from 'bun:test';
import type { Database } from 'bun:sqlite';
import { groupingExpression, readGroupedRows, saveView, listViews, type GroupedRowsArgs, type TableGrouping, type Value } from '../src/index.ts';
import fixture from '../schema/saved-views.json';
import { schema, TestSql } from './support.ts';

const databases: Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
async function films() {
  const db = new TestSql(); databases.push(db.db);
  for (const ddl of schema.slice(1)) await db.run(ddl);
  await db.run('ALTER TABLE catalog_properties ADD COLUMN source TEXT');
  await db.run('ALTER TABLE catalog_properties ADD COLUMN source_ref TEXT');
  await db.run('CREATE TABLE catalog_tables(id TEXT PRIMARY KEY,kind TEXT,display TEXT,deleted_at TEXT)');
  await db.run('CREATE TABLE films(id TEXT PRIMARY KEY,title TEXT,seen TEXT,at TEXT,minutes INTEGER,price REAL,genre TEXT,liked INTEGER,text TEXT,created_at TEXT,updated_at TEXT,deleted_at TEXT,hub_at TEXT)');
  await db.run("INSERT INTO catalog_tables(id,kind,display) VALUES ('films','table','title')");
  for (const [col, type, options] of [['title', 'text'], ['seen', 'date'], ['at', 'datetime'], ['minutes', 'int'], ['price', 'number'],
    ['genre', 'select', '[{"v":"Drama"},{"v":"Action"}]'], ['liked', 'bool'], ['text', 'text']])
    await db.run('INSERT INTO catalog_properties(id,tbl,col,type,options) VALUES (?,?,?,?,?)', [`films.${col}`, 'films', col!, type!, options ?? null]);
  const rows: Value[][] = [
    ['a', 'Alpha', '2026-01-31', '2026-02-01T04:59:00.000Z', 100, 0.1, 'Drama', 1, null],
    ['b', 'Beta', '2026-01-02', '2026-02-01T05:00:00.000Z', 90, 0.3, 'Action', 0, null],
    ['c', 'Gamma', '2026-02-10', '2026-07-01T04:00:00Z', 120, 49.99, 'Drama', null, null],
    ['d', 'Alpha', '2025-12-28', '2026-07-01T00:30:00-04:00', null, -5, 'Other', 1, null],
    ['e', 'Echo', '', '2026-03-01T01:30', 60, 100, null, 0, null],
    ['z', 'Trashed', '2026-01-05', null, 999, 1, 'Drama', 1, null],
  ];
  for (const row of rows) await db.run('INSERT INTO films(id,title,seen,at,minutes,price,genre,liked,text) VALUES (?,?,?,?,?,?,?,?,?)', row);
  await db.run("UPDATE films SET deleted_at='2026-01-06' WHERE id='z'");
  return db;
}
const read = (db: TestSql, grouping: TableGrouping, rest: Partial<GroupedRowsArgs> = {}) =>
  readGroupedRows(db, { view: { table: 'films' }, grouping, ...rest });
const keys = async (db: TestSql, level: TableGrouping['levels'][number], rest: Partial<GroupedRowsArgs> = {}) =>
  (await read(db, { levels: [level] }, rest)).groups.map(g => [g.key, g.count]);

test('groups by month with totals over every row, newest first and undated rows last', async () => {
  const db = await films();
  const grouping: TableGrouping = {
    levels: [{ column: 'seen', bucket: 'month', order: { direction: 'desc' } }],
    totals: [{ column: 'minutes', show: 'sum' }, { column: 'title', show: 'list' }, { column: 'price', sql: 'sum(minutes) / 60.0' }, { column: 'genre', show: 'count' }],
  };
  const result = await read(db, grouping, { view: { table: 'films', sort: [{ column: 'seen', direction: 'asc' }], limit: 2 } });
  expect(result.groupCount).toBe(4); expect(result.rowCount).toBe(5); expect(result.rows).toEqual([]);
  expect(result.groups.map(g => [g.key, g.count])).toEqual([['2026-02-01', 1], ['2026-01-01', 2]]);
  expect(result.groups[1]!.totals).toEqual([
    { column: 'minutes', value: 190 }, { column: 'title', value: null, values: ['Beta', 'Alpha'], more: 0 },
    { column: 'price', value: 190 / 60 }, { column: 'genre', value: 2 }]);
  const rest = await read(db, grouping, { view: { table: 'films', limit: 10, offset: 2 } });
  expect(rest.groups.map(g => [g.key, g.count])).toEqual([['2025-12-01', 1], [null, 1]]);
});

test('filters apply before grouping and trashed rows never count', async () => {
  const db = await films();
  const result = await read(db, { levels: [{ column: 'genre' }] }, { view: { table: 'films', filters: [{ column: 'minutes', op: 'gte', value: 100 }] } });
  expect(result.groups.map(g => [g.key, g.count])).toEqual([['Drama', 2]]);
  expect(result.rowCount).toBe(2);
});

test('every date bucket starts on its first day', async () => {
  const db = await films();
  expect(await keys(db, { column: 'seen', bucket: 'day' })).toContainEqual(['2026-01-31', 1]);
  // 2025-12-28 is a Sunday, so its week starts on Monday the 22nd.
  expect(await keys(db, { column: 'seen', bucket: 'week' })).toEqual([['2025-12-22', 1], ['2025-12-29', 1], ['2026-01-26', 1], ['2026-02-09', 1], [null, 1]]);
  expect(await keys(db, { column: 'seen', bucket: 'quarter' })).toEqual([['2025-10-01', 1], ['2026-01-01', 3], [null, 1]]);
  expect(await keys(db, { column: 'seen', bucket: 'year' })).toEqual([['2025-01-01', 1], ['2026-01-01', 3], [null, 1]]);
});

test('timed values fall on the calendar day of the zone, across clock changes and the day start', async () => {
  const db = await films();
  const zone = { timeZone: 'America/New_York' };
  // Winter is five hours behind and summer four; a floating local time keeps its own day.
  expect(await keys(db, { column: 'at', bucket: 'day' }, zone)).toEqual([['2026-01-31', 1], ['2026-02-01', 1], ['2026-03-01', 1], ['2026-07-01', 2]]);
  expect(await keys(db, { column: 'at', bucket: 'day' }, { ...zone, dayStartMinutes: 120 })).toEqual([['2026-01-31', 2], ['2026-02-28', 1], ['2026-06-30', 2]]);
  expect(await keys(db, { column: 'at', bucket: 'month' })).toEqual([['2026-02-01', 2], ['2026-03-01', 1], ['2026-07-01', 2]]);
});

test('a Monday starts its own week, and the first days after a clock change use the new offset', async () => {
  const db = await films();
  await db.run("DELETE FROM films");
  await db.run("INSERT INTO films(id,seen,at) VALUES ('m','2026-03-09','2026-03-10T04:30:00.000Z'),('n','','2026-03-08T04:30:00.000Z')");
  expect(await keys(db, { column: 'seen', bucket: 'week' })).toEqual([['2026-03-09', 1], [null, 1]]);
  expect(await keys(db, { column: 'at', bucket: 'day' }, { timeZone: 'America/New_York' })).toEqual([['2026-03-07', 1], ['2026-03-10', 1]]);
  // An empty text cell is no value.
  expect((await read(db, { levels: [{ sql: "'all'" }], totals: [{ column: 'seen', show: 'count' }] })).groups[0]!.totals[0]!.value).toBe(1);
});

test('number steps, yes or no, select order and plain values', async () => {
  const db = await films();
  expect(await keys(db, { column: 'price', step: 50 })).toEqual([[-1, 1], [0, 3], [2, 1]]);
  expect(await keys(db, { column: 'price', step: 0.1 })).toEqual([[-50, 1], [1, 1], [3, 1], [499, 1], [1000, 1]]);
  expect(await keys(db, { column: 'liked' })).toEqual([[0, 3], [1, 2]]);
  expect(await keys(db, { column: 'genre' })).toEqual([['Drama', 2], ['Action', 1], ['Other', 1], [null, 1]]);
  expect(await keys(db, { column: 'title', order: { direction: 'desc' } })).toEqual([['Gamma', 1], ['Echo', 1], ['Beta', 1], ['Alpha', 2]]);
});

test('three levels open down to the rows of one group', async () => {
  const db = await films();
  const grouping: TableGrouping = {
    levels: [{ column: 'seen', bucket: 'year' }, { sql: "case when minutes >= 100 then 'Long' else 'Short' end", label: 'Length' }, { column: 'title' }],
    totals: [{ column: 'minutes', show: 'average' }],
  };
  expect((await read(db, grouping, { path: ['2026-01-01'] })).groups.map(g => [g.key, g.count, g.totals[0]!.value])).toEqual([['Long', 2, 110], ['Short', 1, 90]]);
  expect((await read(db, grouping, { path: ['2026-01-01', 'Long'] })).groups.map(g => g.key)).toEqual(['Alpha', 'Gamma']);
  const leaf = await read(db, grouping, { path: ['2026-01-01', 'Long', 'Alpha'] });
  expect(leaf.groups).toEqual([]);
  expect(leaf.rows.map(r => [r.label, r.record.id])).toEqual([['Alpha', 'a']]);
  // A group without a value opens too.
  expect((await read(db, { levels: [{ column: 'seen', bucket: 'month' }] }, { path: [null] })).rows.map(r => r.record.id)).toEqual(['e']);
  await expect(read(db, grouping, { path: ['a', 'b', 'c', 'd'] })).rejects.toThrow('path');
});

test('groups order by a total, with ties and empty totals settled by the group', async () => {
  const db = await films();
  const result = await read(db, { levels: [{ column: 'title', order: { total: 'minutes', direction: 'desc' } }], totals: [{ column: 'minutes', show: 'sum' }] });
  expect(result.groups.map(g => g.key)).toEqual(['Gamma', 'Alpha', 'Beta', 'Echo']);
  await expect(read(db, { levels: [{ column: 'title', order: { total: 'title', direction: 'asc' } }], totals: [{ column: 'title', show: 'list' }] })).rejects.toThrow('not a list');
});

test('own SQL reads this table only', () => {
  const columns = new Set(['spending', 'watched_on', 'title', 'category', 'text', 'date', 'odd name']);
  for (const [sql, used] of [
    ["case when spending >= 100 then 'Big' else 'Small' end", ['spending']],
    ["strftime('%Y', watched_on) || ' Q' || ((strftime('%m', watched_on) + 2) / 3)", ['watched_on']],
    ["group_concat(Title, ', ' order by title desc)", ['title']],
    ["sum(spending) filter (where category in ('Dining', 'Bars'))", ['spending', 'category']],
    ['date(date) || cast("odd name" as text) || text', ['date', 'odd name', 'text']],
    ["'it''s; select from -- fine'", []],
  ] as const) expect(groupingExpression(sql, columns)).toEqual([...used]);
  for (const sql of ['', '(select 1)', 'title in secrets', 'title in title', 'title in "secrets"', 'title; delete from films', 'title -- x', 'title /* x */', 'load_extension(title)',
    'randomblob(9)', 'secret', '"secret"', '`title`', '[title]', '?', ':a', '@a', '$a', '(title', 'title)', 'title, date', "'open", 'main.films', 'exists(values(1))', 'title over (order by date)', 'x\'41\''])
    expect(() => groupingExpression(sql, columns), sql).toThrow();
});

test('a saved view keeps its grouping, refuses a broken one, and names the columns it needs', async () => {
  const db = await films();
  for (const ddl of fixture.ddl) await db.run(ddl);
  await db.run('INSERT INTO catalog_tables(id,kind,display) VALUES (?,?,?)', [fixture.table.id, fixture.table.kind, fixture.table.display]);
  for (const p of fixture.properties) await db.run(`INSERT INTO catalog_properties(${Object.keys(p).join(',')}) VALUES (${Object.keys(p).map(() => '?').join(',')})`, Object.values(p) as Value[]);
  const save = (grouping: unknown) => saveView(db, { table: 'films', name: 'By month', definition: { version: 2, presentation: { kind: 'table', grouping: grouping as TableGrouping } } });
  const grouping: TableGrouping = { levels: [{ column: 'seen', bucket: 'month', order: { direction: 'desc' } }], totals: [{ column: 'title', sql: 'count(distinct title)' }] };
  for (const bad of [
    { levels: [] }, { levels: [{}] }, { levels: [{ column: 'seen', sql: 'title' }] }, { levels: [{ column: 'title', bucket: 'month' }] },
    { levels: [{ column: 'seen', step: 5 }] }, { levels: [{ column: 'price', step: 0 }] }, { levels: [{ column: 'gone' }] }, { levels: [{ sql: '(select 1)' }] },
    { levels: [1, 2, 3, 4].map(() => ({ column: 'title' })) }, { ...grouping, extra: 1 }, { levels: [{ column: 'seen', order: { direction: 'up' } }] },
    { levels: grouping.levels, totals: [{ column: 'title', show: 'sum' }] }, { levels: grouping.levels, totals: [{ column: 'title', show: 'list', sql: 'title' }] },
    { levels: grouping.levels, totals: [{ column: 'title', show: 'list' }, { column: 'title', show: 'count' }] },
  ]) await expect(save(bad), JSON.stringify(bad)).rejects.toThrow();
  const saved = await save(grouping);
  expect(saved.unavailable).toBeNull(); expect(saved.definition!.presentation).toEqual({ kind: 'table', grouping });
  await db.run('ALTER TABLE films DROP COLUMN seen');
  expect((await listViews(db, { table: 'films' })).views[0]!.unavailable).toMatch(/absent/);
});

test('a large table groups by zoned day quickly', async () => {
  const db = await films();
  await db.run("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20000) INSERT INTO films(id,title,at,minutes) SELECT 'n'||i,'T'||i,strftime('%Y-%m-%dT%H:%M:%fZ','2026-06-01','-'||i||' hours'),1 FROM n");
  const start = performance.now();
  const result = await read(db, { levels: [{ column: 'at', bucket: 'quarter' }], totals: [{ column: 'title', show: 'list' }] }, { timeZone: 'America/New_York' });
  expect(result.rowCount).toBe(20005);
  expect(result.groups[1]!.totals[0]).toMatchObject({ more: result.groups[1]!.count - 200 });
  expect(performance.now() - start).toBeLessThan(3000);
});
