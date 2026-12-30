import { expect, test } from 'bun:test';
import { readCatalog } from '../src/catalog.ts';
import { initCore, sync } from '../src/sync.ts';
import { schema, setup, T0, T1, TestSql } from './support.ts';

const old = (db: TestSql) => db.db.exec(`ALTER TABLE catalog_columns RENAME TO catalog_properties;
  UPDATE _schema_log SET ddl=replace(ddl,'catalog_columns','catalog_properties')`);

test('a replica from before the rename adopts the name and sends its unsent definitions', async () => {
  const { db, remote, hub } = setup();
  await initCore(db);
  for (const ddl of schema) {
    db.db.exec(ddl);
    await db.run('INSERT INTO _schema_log(applied_at,ddl) VALUES (?,?)', [T0, ddl]);
  }
  await db.run("INSERT INTO catalog_columns(id,tbl,col,type,created_at,updated_at) VALUES ('items.name','items','name','text',?,?)", [T0, T1]);
  await db.run("INSERT INTO _core_pending(tbl,row_id,updated_at) VALUES ('catalog_properties','items.name',?)", [T1]);
  await db.run("INSERT INTO catalog_rules(id,tbl,kind,enforce,sql,updated_at) VALUES ('r','catalog_properties','audit',0,'SELECT id FROM catalog_properties',?)", [T1]);
  db.db.exec("CREATE TRIGGER catalog_rules_updated_at AFTER UPDATE ON catalog_rules WHEN NEW.updated_at=OLD.updated_at BEGIN UPDATE catalog_rules SET updated_at='bumped' WHERE id=NEW.id; END");
  old(db);
  old(remote as unknown as TestSql);
  await initCore(db); // the app opens
  expect((await readCatalog(db)).properties.map(p => p.id)).toEqual(['items.name']);
  expect(await db.all('SELECT tbl,sql,updated_at FROM catalog_rules')).toEqual([{ tbl: 'catalog_columns', sql: 'SELECT id FROM catalog_columns', updated_at: T1 }]);
  expect((await sync(db, hub)).rejected).toEqual([]);
  expect(remote.db.query("SELECT id FROM catalog_columns").all()).toEqual([{ id: 'items.name' }]);
  const fresh = new TestSql();
  await sync(fresh, hub);
  expect((await readCatalog(fresh)).properties.map(p => p.id)).toEqual(['items.name']);
  expect(await fresh.all("SELECT name FROM sqlite_master WHERE name='catalog_properties'")).toEqual([]);
  await sync(db, hub);
  expect(await db.all("SELECT name FROM sqlite_master WHERE name='catalog_properties'")).toEqual([]);
});

test('columns follow their saved order, and those without one come last by age', async () => {
  const db = new TestSql();
  db.db.exec(schema.join(';'));
  for (const [col, sort, at] of [['a', null, T1], ['b', 20, T1], ['z', null, T0], ['c', 10, T1]] as const)
    await db.run("INSERT INTO catalog_columns(id,tbl,col,type,sort,created_at) VALUES (?,'items',?,'text',?,?)", [`items.${col}`, col, sort, at]);
  expect((await readCatalog(db)).properties.map(p => p.col)).toEqual(['c', 'b', 'z', 'a']);
});
