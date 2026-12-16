import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { compileReadQuery, compileView, type View } from '../src/view.ts';
import type { Property } from '../src/validate.ts';

const properties: Property[] = [
  {col:'state',type:'select'},
  {col:'finished',type:'date_or_datetime',derived_by:'history:entered:["done","canceled"]',inputs:['state']},
  {col:'reviewed',type:'date_or_datetime',derived_by:'history:left:["pending"]',inputs:['state']},
];
test('virtual dates follow the current episode, sort and filter before pagination', () => {
  using db = new Database(':memory:');
  db.exec(`
    CREATE TABLE items(id TEXT, state TEXT, deleted_at TEXT);
    CREATE TABLE history(tbl TEXT,row_id TEXT,col TEXT,old TEXT,new TEXT,created_at TEXT,deleted_at TEXT);
    INSERT INTO items VALUES ('a','done',NULL),('b','pending',NULL),('c','done',NULL),('d','canceled',NULL);
    INSERT INTO history VALUES
      ('items','a','state','pending','done','2026-01-01',NULL),
      ('items','a','state','done','pending','2026-01-02',NULL),
      ('items','a','state','pending','done','2026-01-03',NULL),
      ('items','b','state','pending','done','2026-01-01',NULL),
      ('items','d','state','pending','done','2026-01-02',NULL),
      ('items','d','state','done','canceled','2026-01-04',NULL),
      ('other','a','state','pending','done','2026-01-06',NULL),
      ('items','a','state','pending','done','2026-01-07','x');`);
  function read(view: Partial<View>) {
    const {sql,params}=compileView({table:'items',...view},properties);
    return db.query(sql).all(...params);
  }
  expect(read({})).toMatchObject([
    {id:'a',finished:'2026-01-03',reviewed:'2026-01-03'},
    {id:'b',finished:null,reviewed:null},
    {id:'c',finished:null,reviewed:null},
    {id:'d',finished:'2026-01-02',reviewed:'2026-01-02'},
  ]);
  expect(read({columns:['id','finished'],filters:[{column:'finished',op:'gte',value:'2026-01-01'}],
    sort:[{column:'finished',direction:'asc'}],limit:1})).toEqual([{id:'d',finished:'2026-01-02'}]);
});

test('checkbox stamps clear on uncheck and never match an unrelated record', () => {
  using db = new Database(':memory:');
  db.exec(`CREATE TABLE items(id TEXT, flag INTEGER, deleted_at TEXT);
    CREATE TABLE history(tbl TEXT,row_id TEXT,col TEXT,old TEXT,new TEXT,created_at TEXT,deleted_at TEXT);
    INSERT INTO items VALUES ('a',1,NULL),('b',0,NULL),('c',1,NULL);
    INSERT INTO history VALUES
      ('items','a','flag',NULL,'1','2026-01-01',NULL),
      ('items','b','flag','0','1','2026-01-02',NULL),
      ('items','c','other','0','1','2026-01-02',NULL);`);
  const {sql,params}=compileView({table:'items',columns:['stamp']},[
    {col:'flag',type:'bool'},
    {col:'stamp',type:'date_or_datetime',derived_by:'history:entered:["1"]',inputs:['flag']},
  ]);
  expect(db.query(sql).all(...params)).toEqual([{stamp:'2026-01-01'},{stamp:null},{stamp:null}]);
});

test('history definitions cannot read another table or inject SQL through values', () => {
  const value="an'other";
  const {sql,params}=compileView({table:'items'},[properties[0]!,{...properties[1]!,derived_by:'history:entered:'+JSON.stringify([value])}]);
  expect(sql).not.toContain(value);
  expect(params).toContain(value);
  expect(()=>compileView({table:'items'},[{...properties[1]!,inputs:['other.state']}])).toThrow();
  expect(()=>compileView({table:'items'},[properties[0]!,{...properties[1]!,derived_by:'history:entered:[]'}])).toThrow();
});

test('ordinary projections stay independent of history and portable plans fail closed', () => {
  const view={table:'items',columns:['id','state']};
  expect(compileView(view,properties).sql).not.toContain('main.history');
  expect(compileReadQuery(view,properties,'list').sql).not.toContain('main.history');
  expect(()=>compileReadQuery({...view,columns:['finished']},properties,'list')).toThrow(/history/i);
  expect(()=>compileReadQuery({...view,filters:[{column:'finished',op:'gte',value:'2026-01-01'}]},properties,'count')).toThrow(/history/i);
});
