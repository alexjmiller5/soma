import { expect, test } from 'bun:test';
import worker from '../src/index.js';
import { D1Shim } from './d1shim.js';

const initial = '2025-01-01T00:00:00.000Z';
const changed = '2025-01-02T00:00:00.000Z';
const revision = {updated_at:initial,hub_at:initial};
const reads = ['id','updated_at','hub_at'].map(column=>`tables:read:events:${column}`);
const grants = ['tables:delete:events',...reads];
const request = {table:'events',id:'a',expected_revision:revision,idempotency_key:'delete-one'};

async function fixture(settings={}) {
  const db=new D1Shim();
  db.db.exec(`
    CREATE TABLE events(id TEXT PRIMARY KEY,title TEXT,date TEXT,end TEXT,updated_at TEXT,deleted_at TEXT,hub_at TEXT);
    CREATE TABLE catalog_tables(id TEXT PRIMARY KEY,kind TEXT,deleted_at TEXT);
    CREATE TABLE catalog_properties(id TEXT PRIMARY KEY,tbl TEXT,col TEXT,type TEXT,required INTEGER,sort INTEGER,options TEXT,options_sql TEXT,ref_table TEXT,default_value TEXT,derived_by TEXT,inputs TEXT,deleted_at TEXT);
    CREATE TABLE catalog_rules(id TEXT PRIMARY KEY,tbl TEXT,col TEXT,kind TEXT,enforce INTEGER,scope TEXT,sql TEXT,text TEXT,deleted_at TEXT);
    CREATE TABLE history(id TEXT PRIMARY KEY,tbl TEXT,row_id TEXT,col TEXT,old TEXT,new TEXT,origin TEXT,created_at TEXT,updated_at TEXT,deleted_at TEXT,hub_at TEXT);
    INSERT INTO catalog_tables VALUES ('events','table',NULL);
    INSERT INTO catalog_properties(id,tbl,col,type,required) VALUES ('title','events','title','text',1);
    INSERT INTO catalog_rules(id,tbl,kind,enforce,scope,sql) VALUES
      ('live-shape','events','invariant',1,'table','SELECT id FROM changed WHERE deleted_at IS NULL AND (date IS NULL OR title IS NULL OR length(trim(title)) NOT BETWEEN 1 AND 200 OR (end IS NOT NULL AND end < date))');
    INSERT INTO events VALUES ('a','Original','2025-01-01',NULL,'${initial}',NULL,'${initial}');
    INSERT INTO events VALUES ('b','Other','2025-01-01',NULL,'${initial}',NULL,'${initial}');
  `);
  const env={DB:db,AUTH_DB:new D1Shim(),HUB_TOKEN:'operator-fixture',...settings};
  const call=(path,body,token=env.HUB_TOKEN,access)=>worker.fetch(new Request('https://hub.test'+path,{
    method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+token},body:body===undefined?undefined:JSON.stringify(body),
  }),env,{waitUntil(){},access});
  const mint=async (name,scopes)=>{
    const response=await call('/v1/tokens/create',{name,scopes:scopes.join(',')});
    expect(response.status).toBe(200);
    return (await response.json()).token;
  };
  const token=await mint('editor',grants);
  const remove=(extra={},credential=token)=>call('/v1/rows/delete',{...request,...extra},credential);
  const row=()=>db.db.query("SELECT * FROM events WHERE id='a'").get();
  const history=()=>db.db.query("SELECT col,old,new FROM history WHERE tbl='events' AND row_id='a' ORDER BY col").all();
  return {db,call,remove,row,history,mint};
}

test('a deleted table refuses a row delete until restored',async()=>{
  const {db,remove,row,history}=await fixture();
  db.db.exec("ALTER TABLE catalog_tables ADD COLUMN deprecated INTEGER; UPDATE catalog_tables SET deprecated=1");
  expect((await remove()).status).toBe(422);
  expect(row().deleted_at).toBe(null);
  expect(history()).toEqual([]);
  db.db.exec("UPDATE catalog_tables SET deprecated=0");
  expect((await remove()).status).toBe(200);
});

test('scoped deletion commits the tombstone, normal history and a replayable receipt',async()=>{
  const {call,remove,row,history,mint}=await fixture();
  const first=await remove();
  expect(first.status).toBe(200);
  const receipt=await first.json();
  const deleted=row();
  expect(deleted.updated_at>initial).toBe(true);
  expect(deleted).toMatchObject({title:'Original',date:'2025-01-01',deleted_at:deleted.updated_at});
  expect(receipt).toEqual({id:'a',deleted_at:deleted.deleted_at,revision:{updated_at:deleted.updated_at,hub_at:deleted.hub_at}});
  const replay=await remove({expected_revision:{hub_at:initial,updated_at:initial}});
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(receipt);
  const reused=await remove({id:'b'});
  expect(reused.status).toBe(409);
  expect(await reused.json()).toEqual({error:'idempotency_conflict'});
  expect((await remove({idempotency_key:'delete-again',expected_revision:receipt.revision})).status).toBe(409);
  const other=await mint('other-editor',grants);
  expect((await remove({},other)).status).toBe(409);
  expect((await remove({id:'b'},other)).status).toBe(200);
  const staleCreate={table:'events',columns:['id','title','date','updated_at','deleted_at'],
    rows:[{id:'a',title:'Stale',date:'2025-01-01',updated_at:initial,deleted_at:null}]};
  expect(await (await call('/v1/rows/insert',staleCreate)).json()).toEqual({inserted:[],existing:['a'],rejected:[]});
  expect((await call('/v1/rows/push',staleCreate)).status).toBe(200);
  expect(row()).toEqual(deleted);
  expect(history()).toEqual([{col:'deleted_at',old:null,new:deleted.deleted_at}]);
});

for(const field of ['updated_at','hub_at','deleted_at']) {
  test('a concurrent '+field+' change prevents deletion at commit',async()=>{
    const {db,remove,row,history}=await fixture();
    const batch=db.batch.bind(db);
    db.batch=async statements=>{
      if(statements.length>4){
        db.batch=batch;
        db.db.query(`UPDATE events SET ${field}=? WHERE id='a'`).run(changed);
      }
      return batch(statements);
    };
    const rejected=await remove();
    expect(rejected.status).toBe(409);
    expect(await rejected.json()).toEqual({error:'revision_conflict'});
    expect(row()[field]).toBe(changed);
    expect(history()).toEqual([]);
    if(field!=='deleted_at'){
      expect((await remove({expected_revision:{...revision,[field]:changed}})).status).toBe(200);
    }
  });
}

test('a blocking deletion invariant rolls back history and leaves the key retryable',async()=>{
  const {db,remove,row,history}=await fixture();
  db.db.exec("INSERT INTO catalog_rules(id,tbl,kind,enforce,scope,sql) VALUES ('keep','events','invariant',1,'table','SELECT id FROM changed WHERE deleted_at IS NOT NULL')");
  const rejected=await remove();
  expect(rejected.status).toBe(422);
  expect(await rejected.json()).toEqual({error:'validation_failed'});
  expect(row().deleted_at).toBeNull();
  expect(history()).toEqual([]);
  db.db.exec("DELETE FROM catalog_rules WHERE id='keep'");
  expect((await remove()).status).toBe(200);
});

test('exact delete scope and revision reads are required before addressing any row',async()=>{
  const {call,remove,row,mint}=await fixture();
  const insufficient=[reads,['tables:write:events',...reads],['tables:delete:events',...reads.slice(1)]];
  for(const [index,scopes] of insufficient.entries()) {
    expect((await remove({},await mint('insufficient-'+index,scopes))).status).toBe(403);
  }
  for(const table of ['other','Events','history','_governance_row_deletes']) {
    expect((await remove({table})).status).toBe(403);
  }
  expect((await remove({values:{title:'changed'}})).status).toBe(400);
  expect((await remove({expected_revision:{updated_at:initial,hub_at:null}})).status).toBe(409);
  expect((await remove({id:'missing'})).status).toBe(409);
  const token=await mint('deletion-only',grants);
  for(const path of ['patch','insert','push']) {
    expect((await call('/v1/rows/'+path,{...request,values:{title:'changed'}},token)).status).toBe(403);
  }
  expect(row().deleted_at).toBeNull();
});

test('same-key requests racing at commit return one receipt and one history event',async()=>{
  const {db,remove,history}=await fixture();
  const batch=db.batch.bind(db);
  let winner;
  db.batch=async statements=>{
    if(statements.length>4){
      db.batch=batch;
      winner=await remove();
    }
    return batch(statements);
  };
  const loser=await remove();
  expect(winner.status).toBe(200);
  expect(loser.status).toBe(200);
  expect(await loser.json()).toEqual(await winner.json());
  expect(history()).toHaveLength(1);
});

test('a delete receipt failure rolls back the tombstone, history and owner audit',async()=>{
  const {db,call,remove,row,history}=await fixture({
    LOGIN_ACCESS_AUD:'fixture',
    EDIT_AUDIT_KEYS:JSON.stringify({active:'fixture',keys:{fixture:Buffer.alloc(32,1).toString('base64url')}}),
  });
  const prepare=db.prepare.bind(db);
  db.prepare=sql=>{
    const stmt=prepare(sql);
    if(sql.startsWith('INSERT INTO _governance_row_deletes')){
      const run=stmt.run.bind(stmt);
      stmt.run=async()=>{await run();throw Error('fixture receipt failure');};
    }
    return stmt;
  };
  expect((await remove()).status).toBe(503);
  expect(row().deleted_at).toBeNull();
  expect(history()).toEqual([]);
  db.prepare=prepare;
  expect((await remove()).status).toBe(200);
  expect((await remove()).status).toBe(200);
  const audit=await call('/login/edit-audit',undefined,'',{aud:'fixture',getIdentity:async()=>({email:'owner@example.test'})});
  expect(audit.status).toBe(200);
  const {receipts}=await audit.json();
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({type:'soft-delete',rowId:'a',columns:['deleted_at'],credentialLabel:'editor',updatedAt:row().updated_at});
  expect(receipts[0].historyOperation).toBeTruthy();
});
