import { expect, test } from 'bun:test';
import worker from '../src/index.js';
import { D1Shim } from './d1shim.js';

const T0='2025-01-01T00:00:00.000Z',T1='2025-01-02T00:00:00.000Z';
async function fresh(){
  const db=new D1Shim();
  db.db.exec(`CREATE TABLE items(id TEXT PRIMARY KEY,name TEXT,updated_at TEXT,deleted_at TEXT,hub_at TEXT,"added_by" TEXT);
    CREATE TABLE plain(id TEXT PRIMARY KEY,name TEXT,updated_at TEXT,deleted_at TEXT,hub_at TEXT);
    CREATE TABLE catalog_tables(id TEXT PRIMARY KEY,kind TEXT,deleted_at TEXT);
    CREATE TABLE catalog_properties(id TEXT PRIMARY KEY,tbl TEXT,col TEXT,type TEXT,required INTEGER,sort INTEGER,options TEXT,options_sql TEXT,ref_table TEXT,default_value TEXT,derived_by TEXT,inputs TEXT,deleted_at TEXT);
    CREATE TABLE catalog_rules(id TEXT PRIMARY KEY,tbl TEXT,col TEXT,kind TEXT,enforce INTEGER,scope TEXT,sql TEXT,text TEXT,deleted_at TEXT);
    CREATE TABLE history(id TEXT PRIMARY KEY,tbl TEXT,row_id TEXT,col TEXT,old TEXT,new TEXT,origin TEXT,created_at TEXT,updated_at TEXT,deleted_at TEXT,hub_at TEXT);
    INSERT INTO catalog_tables VALUES ('items','table',NULL),('plain','table',NULL);
    INSERT INTO catalog_properties(id,tbl,col,type) VALUES ('name','items','name','text'),('plain','plain','name','text');`);
  const env={DB:db,AUTH_DB:new D1Shim(),HUB_TOKEN:'operator-fixture'};
  const call=async(path,body,token='operator-fixture')=>{
    const reply=await worker.fetch(new Request('https://hub.test'+path,{method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify(body)}),env,{waitUntil(){}});
    return {status:reply.status,body:await reply.json()};
  };
  const {body:{token}}=await call('/v1/tokens/create',{name:'music-sync',scopes:'tables:read,tables:write'});
  const send=(route,rows,table='items')=>call('/v1/rows/'+route,{table,columns:[...new Set(rows.flatMap(Object.keys))],rows},token);
  const added=()=>Object.fromEntries(db.db.query('SELECT id,added_by FROM items ORDER BY id').all().map(r=>[r.id,r.added_by]));
  return {db,call,token,send,added};
}

for(const route of ['push','insert'])test(`rows/${route} names the caller on a new row that says nothing, and keeps a name it brings`,async()=>{
  const {send,added,db}=await fresh();
  const out=await send(route,[{id:'a',name:'A',updated_at:T0},{id:'b',name:'B',added_by:null,updated_at:T0},{id:'c',name:'C',added_by:'mac-mini',updated_at:T0}]);
  expect(out.body.rejected).toEqual([]);
  expect(added()).toEqual({a:'music-sync',b:'music-sync',c:'mac-mini'});
  expect(db.db.query('SELECT * FROM history').all()).toEqual([]);
});

test('an edit never changes who added a row, whatever an older replica echoes',async()=>{
  const {send,added,db,call,token}=await fresh();
  db.db.exec(`INSERT INTO items(id,name,updated_at,hub_at) VALUES ('old','A','${T0}','${T0}')`);
  await send('push',[{id:'a',name:'A',updated_at:T0}]);
  const out=await send('push',[{id:'a',name:'B',added_by:null,updated_at:T1},{id:'old',name:'B',added_by:'forged',updated_at:T1}]);
  expect(out.body).toMatchObject({upserted:2,rejected:[]});
  expect(added()).toEqual({a:'music-sync',old:null});
  expect(db.db.query('SELECT DISTINCT col FROM history').all()).toEqual([{col:'name'}]);
  const row=db.db.query("SELECT updated_at,hub_at FROM items WHERE id='a'").get();
  expect((await call('/v1/rows/patch',{table:'items',id:'a',values:{added_by:'me'},expected_revision:row},token)).status).toBe(400);
});

test('a table without the column, or with a cataloged one of its own, is untouched',async()=>{
  const {send,added,db}=await fresh();
  expect((await send('push',[{id:'p',name:'P',updated_at:T0}],'plain')).body).toMatchObject({upserted:1,rejected:[]});
  db.db.exec("INSERT INTO catalog_properties(id,tbl,col,type) VALUES ('own','items','added_by','text')");
  await send('push',[{id:'a',name:'A',updated_at:T0}]);
  expect(added()).toEqual({a:null});
  await send('push',[{id:'a',added_by:'me',updated_at:T1}]);
  expect(added()).toEqual({a:'me'});
});
