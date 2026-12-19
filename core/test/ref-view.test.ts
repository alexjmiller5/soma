// A reference column may point at a read-only SQL view whose rows have an id.
import { afterEach, expect, test } from 'bun:test';
import { writeRow, ValidationError } from '../src/write.ts';
import { TestSql, T0, T1 } from './support.ts';

const databases: { close(): void }[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const stamps = 'created_at TEXT, updated_at TEXT, deleted_at TEXT, hub_at TEXT';
const now = { now: () => new Date(T1), origin: 'test-device' };

async function local() {
  const db = new TestSql();
  databases.push(db.db);
  for (const ddl of [
    `CREATE TABLE txns_bank (id TEXT PRIMARY KEY, source_id TEXT, ${stamps})`,
    "CREATE VIEW finance_txns AS SELECT 'bank:' || source_id AS id FROM txns_bank WHERE deleted_at IS NULL",
    "CREATE VIEW all_txns AS SELECT 'bank:' || source_id AS id, deleted_at FROM txns_bank",
    'CREATE VIEW totals AS SELECT count(*) AS total FROM txns_bank',
    `CREATE TABLE notes (id TEXT PRIMARY KEY, txn TEXT, txns TEXT, any_txn TEXT, total TEXT, gone TEXT, ${stamps})`,
    `CREATE TABLE catalog_properties (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, type TEXT, required INTEGER, sort INTEGER, options TEXT, inputs TEXT, default_value TEXT, options_sql TEXT, max_items INTEGER, ref_table TEXT, inverse TEXT, derived_by TEXT, immutable INTEGER, deprecated INTEGER, ${stamps})`,
    `CREATE TABLE catalog_rules (id TEXT PRIMARY KEY, tbl TEXT, col TEXT, kind TEXT, enforce INTEGER, sql TEXT, text TEXT, ${stamps})`,
    `CREATE TABLE history (id TEXT PRIMARY KEY, tbl TEXT, row_id TEXT, col TEXT, old TEXT, new TEXT, origin TEXT, ${stamps})`,
  ]) await db.run(ddl);
  for (const [col, type, ref] of [['txn', 'ref', 'finance_txns'], ['txns', 'multi_ref', 'finance_txns'], ['any_txn', 'ref', 'all_txns'], ['total', 'ref', 'totals'], ['gone', 'ref', 'missing']]) {
    await db.run('INSERT INTO catalog_properties(id,tbl,col,type,ref_table) VALUES (?,?,?,?,?)', [`notes.${col}`, 'notes', col, type, ref]);
  }
  for (const [id, source, deleted] of [['r1', '1', null], ['r2', '2', null], ['r3', '3', T0]]) {
    await db.run('INSERT INTO txns_bank(id,source_id,created_at,updated_at,deleted_at) VALUES (?,?,?,?,?)', [id, source, T0, T0, deleted]);
  }
  return db;
}
const create = (db: TestSql, id: string, patch: Record<string, unknown>) => writeRow(db, 'notes', patch, { ...now, id: () => id });
const refused = async (db: TestSql, id: string, patch: Record<string, unknown>) => {
  try { await create(db, id, patch); } catch (error) {
    expect(error).toBeInstanceOf(ValidationError);
    return (error as ValidationError).violations.map(v => [v.col, v.rule]);
  }
  throw new Error('write should reject');
};

test('a reference names a row the view returns', async () => {
  const db = await local();
  await create(db, 'n1', { txn: 'bank:1', txns: ['bank:2', 'bank:1'] });
  expect(await refused(db, 'n2', { txn: 'bank:9' })).toEqual([['txn', 'ref']]);
  expect(await refused(db, 'n2', { txn: 'bank:3' })).toEqual([['txn', 'ref']]);
  expect(await refused(db, 'n2', { txns: ['bank:1', 'r1'] })).toEqual([['txns', 'ref']]);
  expect(await db.all('SELECT id,txn,txns FROM notes')).toEqual([{ id: 'n1', txn: 'bank:1', txns: '["bank:2","bank:1"]' }]);
});

test('a view that has deleted_at hides its trashed rows', async () => {
  const db = await local();
  await create(db, 'n1', { any_txn: 'bank:2' });
  expect(await refused(db, 'n2', { any_txn: 'bank:3' })).toEqual([['any_txn', 'ref']]);
});

test('a view without an id column, or a target that does not exist, has no row to name', async () => {
  const db = await local();
  expect(await refused(db, 'n1', { total: '3' })).toEqual([['total', 'ref']]);
  expect(await refused(db, 'n1', { gone: 'x' })).toEqual([['gone', 'ref']]);
  await expect(create(db, 'n1', { gone: 'x' })).rejects.toThrow('missing is absent from this replica');
  expect(await db.all('SELECT id FROM notes')).toEqual([]);
});
