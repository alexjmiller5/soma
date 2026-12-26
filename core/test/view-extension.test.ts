import { expect, test } from 'bun:test';
import { readCatalog } from '../src/catalog.ts';
import { compileView, type View } from '../src/view.ts';
import { setup, T0 } from './support.ts';

// A view marked as extending a table lends that table its cataloged columns,
// joined by id: read-only, and usable in filters and sorts before pagination.
test('a table reads, filters and sorts by the columns of a view that extends it', async () => {
  const {db}=setup();
  for (const ddl of [
    'CREATE TABLE catalog_tables(id TEXT PRIMARY KEY,display TEXT,extends TEXT,updated_at TEXT,deleted_at TEXT,hub_at TEXT)',
    'CREATE TABLE catalog_properties(id TEXT PRIMARY KEY,tbl TEXT,col TEXT,label TEXT,type TEXT,options TEXT,inputs TEXT,derived_by TEXT,immutable INTEGER,deprecated INTEGER,updated_at TEXT,deleted_at TEXT,hub_at TEXT)',
    'CREATE TABLE gifts(id TEXT PRIMARY KEY,name TEXT,price REAL,deleted_at TEXT)',
    'CREATE VIEW gift_costs AS SELECT id,name,price*2 AS doubled,deleted_at FROM gifts WHERE price IS NOT NULL',
    'CREATE VIEW orphan AS SELECT id,1 AS one FROM gifts',
    "INSERT INTO gifts VALUES ('a','Kettle',10,NULL),('b','Mug',4,NULL),('c','Card',NULL,NULL)",
  ]) await db.run(ddl);
  for (const [id,ext] of [['gifts',null],['gift_costs','gifts'],['orphan','missing']])
    await db.run('INSERT INTO catalog_tables(id,extends,updated_at) VALUES (?,?,?)',[id,ext,T0]);
  for (const [tbl,col,type,label] of [['gifts','name','text',null],['gifts','price','number',null],
    ['gift_costs','name','text',null],['gift_costs','doubled','number','Doubled'],['orphan','one','int',null]])
    await db.run('INSERT INTO catalog_properties(id,tbl,col,type,label,updated_at) VALUES (?,?,?,?,?,?)',[`${tbl}.${col}`,tbl,col,type,label,T0]);

  const catalog=await readCatalog(db);
  const lent=catalog.properties.filter(p=>p.tbl==='gifts').map(p=>[p.col,p.derived_by??null,p.immutable??null]);
  // name already belongs to gifts, so only the view's own column is lent
  expect(lent).toEqual([['name',null,null],['price',null,null],['doubled','view:gift_costs',1]]);
  expect(catalog.properties.find(p=>p.tbl==='gifts'&&p.col==='doubled')).toMatchObject({type:'number',label:'Doubled'});
  // the view keeps its own properties and still opens by itself
  expect(catalog.properties.filter(p=>p.tbl==='gift_costs').map(p=>p.col)).toEqual(['doubled','name']);

  const read=async(view:Partial<View>)=>{
    const {sql,params}=compileView({table:'gifts',...view},catalog.properties);
    return db.all(sql,params);
  };
  expect(await read({})).toMatchObject([{id:'a',doubled:20},{id:'b',doubled:8},{id:'c',doubled:null}]);
  expect(await read({columns:['id','doubled'],filters:[{column:'doubled',op:'gt',value:5}],
    sort:[{column:'doubled',direction:'asc'}]})).toEqual([{id:'b',doubled:8},{id:'a',doubled:20}]);
  // an unused lent column costs no join
  expect(compileView({table:'gifts',columns:['id','name']},catalog.properties).sql).not.toContain('gift_costs');
});

test('a lent column names its view as a checked identifier, never as SQL', () => {
  expect(()=>compileView({table:'items'},[{col:'x',type:'text',derived_by:'view:a"b'}])).toThrow('unsafe identifier');
});
