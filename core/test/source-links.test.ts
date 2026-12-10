import { afterEach, expect, test } from 'bun:test';
import * as core from '../src/index.ts';
import { TestSql, schema } from './support.ts';
const databases: TestSql[]=[];
afterEach(()=>{for(const db of databases.splice(0))db.db.close();});
const source='11111111222233334444555555555555';
async function local() {
  const db=new TestSql();databases.push(db);
  for(const ddl of schema)await db.run(ddl);
  await db.run('CREATE TABLE catalog_tables (id TEXT PRIMARY KEY,display TEXT,deleted_at TEXT)');
  await db.run("INSERT INTO catalog_tables(id,display) VALUES ('items','name'),('provenance',NULL)");
  await db.run('CREATE TABLE provenance (id TEXT PRIMARY KEY,from_kind TEXT,from_ref TEXT,to_kind TEXT,to_ref TEXT,rel TEXT,field TEXT,deleted_at TEXT)');
  await db.run("INSERT INTO items(id,name) VALUES ('local-id','Local record')");
  await db.run("INSERT INTO provenance(id,from_kind,from_ref,to_kind,to_ref,rel) VALUES ('edge','notion',?,'items','local-id','imported_from')",[source]);
  return db;
}
async function resolve(db:TestSql,url:string) {
  const handlers:any=core.createCoreHandlers(db,()=>{throw Error('Source links must resolve locally');});
  expect(typeof handlers.resolveSourceLink).toBe('function');
  return handlers.resolveSourceLink({url});
}
test('an external URL stays external even when its record was imported', async () => {
  const db = await local();
  expect(await resolve(db, `https://notion.so/${source}`)).toEqual({});
  expect(await resolve(db, `https://app.notion.com/p/Name-${source}`)).toEqual({});
});

test('explicit table/record links resolve locally without provenance, preserving exact identity', async () => {
  const db = await local();
  await db.run('DROP TABLE provenance');
  expect(await resolve(db, 'items/local-id')).toEqual({destination:{table:'items',row:'local-id'}});
  await db.run("INSERT INTO items(id,name) VALUES ('MiXeD-雪','Unicode identity')");
  expect(await resolve(db, 'items/MiXeD-雪')).toEqual({destination:{table:'items',row:'MiXeD-雪'}});
  expect(await resolve(db, 'items/mixed-雪')).toEqual({});
  await db.run("UPDATE items SET deleted_at='deleted' WHERE id='local-id'");
  expect(await resolve(db, 'items/local-id')).toEqual({destination:{table:'items',row:'local-id'}});
});
test('explicit links require a current catalog table and existing exact record', async () => {
  const db = await local();
  for (const link of ['items/missing','Items/local-id','sqlite_master/items','items/local-id/extra','items/','/items/local-id','items/local-id?x=y','items/local-id#x','items/ local-id','items\\local-id',"items;DROP TABLE items/local-id"])
    expect(await resolve(db, link)).toEqual({});
  await db.run("UPDATE catalog_tables SET deleted_at='deleted' WHERE id='items'");
  expect(await resolve(db, 'items/local-id')).toEqual({});
});

test('record links never discard trailing line terminators from the input identity', async () => {
  const db = await local();
  for (const suffix of ['\n', '\r', '\r\n', '\u2028', '\u2029']) {
    expect(await resolve(db, `items/local-id${suffix}`)).toEqual({});
  }
});

test('explicit redirects keep old record paths working after a move', async () => {
  const db=await local();
  await db.run('CREATE TABLE archive (id TEXT PRIMARY KEY, name TEXT, deleted_at TEXT)');
  await db.run("INSERT INTO archive VALUES ('moved-id','Moved',NULL)");
  await db.run("INSERT INTO catalog_tables(id,display) VALUES ('archive','name'),('record_redirects',NULL)");
  await db.run('CREATE TABLE record_redirects (id TEXT PRIMARY KEY, source_table TEXT, source_row TEXT, target_table TEXT, target_row TEXT, deleted_at TEXT)');
  await db.run("INSERT INTO record_redirects VALUES ('redirect','items','local-id','archive','moved-id',NULL)");
  expect(await resolve(db,'items/local-id')).toEqual({destination:{table:'items',row:'local-id'}});
  await db.run("UPDATE items SET deleted_at='trash' WHERE id='local-id'");
  for (const link of ['items/local-id', 'iris://table/items/row/local-id']) {
    expect(await resolve(db,link)).toEqual({destination:{table:'archive',row:'moved-id'}});
  }
  await db.run("UPDATE archive SET deleted_at='trash' WHERE id='moved-id'");
  expect(await resolve(db,'items/local-id')).toEqual({});
  await db.run("UPDATE record_redirects SET deleted_at='trash'");
  expect(await resolve(db,'items/local-id')).toEqual({destination:{table:'items',row:'local-id'}});
});

test('conflicting redirects fail without selecting a coincidental destination', async () => {
  const db=await local();
  await db.run("INSERT INTO catalog_tables(id,display) VALUES ('record_redirects',NULL)");
  await db.run('CREATE TABLE record_redirects (id TEXT PRIMARY KEY, source_table TEXT, source_row TEXT, target_table TEXT, target_row TEXT, deleted_at TEXT)');
  await db.run("INSERT INTO record_redirects VALUES ('one','items','gone','items','local-id',NULL),('two','items','gone','items','other',NULL)");
  await expect(resolve(db,'items/gone')).rejects.toThrow(/multiple/i);
});
