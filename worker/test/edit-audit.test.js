import {expect,test} from 'bun:test';
import worker from '../src/index.js';
import {D1Shim} from './d1shim.js';

const stamp='2026-01-01T00:00:00.000Z';
const key=number=>Buffer.alloc(32,number).toString('base64url');
const keyring=(active,keys)=>JSON.stringify({active,keys});

function fixture() {
  const DB=new D1Shim();
  DB.db.exec(`CREATE TABLE items(id TEXT PRIMARY KEY,title TEXT,updated_at TEXT,deleted_at TEXT,hub_at TEXT);
    CREATE TABLE catalog_tables(id TEXT PRIMARY KEY,kind TEXT,deleted_at TEXT);
    CREATE TABLE catalog_properties(id TEXT PRIMARY KEY,tbl TEXT,col TEXT,type TEXT,required INTEGER,sort INTEGER,options TEXT,options_sql TEXT,ref_table TEXT,default_value TEXT,derived_by TEXT,inputs TEXT,deleted_at TEXT);
    INSERT INTO catalog_tables VALUES('items','table',NULL);
    INSERT INTO catalog_properties(id,tbl,col,type,required) VALUES('title','items','title','text',1);
    INSERT INTO items VALUES('existing-record','fixture-before','${stamp}',NULL,'${stamp}');
  `);
  const env={DB,AUTH_DB:new D1Shim(),HUB_TOKEN:'operator-fixture',LOGIN_ACCESS_AUD:'owner-browser',EDIT_AUDIT_KEYS:keyring('first',{first:key(1)})};
  const request=(path,body,token=env.HUB_TOKEN,access)=>worker.fetch(new Request('https://hub.test'+path,{
    method:body===undefined?'GET':'POST',headers:{Authorization:'Bearer '+token},body:body===undefined?undefined:JSON.stringify(body),
  }),env,{waitUntil(){},access});
  const owner=()=>request('/login/edit-audit',undefined,'',{aud:'owner-browser',getIdentity:async()=>({email:'owner@example.test'})});
  const insert=(token)=>request('/v1/rows/insert',{table:'items',columns:['id','title','updated_at'],rows:[{id:'inserted-record',title:'fixture-content',updated_at:stamp}]},token);
  const patch=(id='existing-record',token,revision=DB.db.query('SELECT updated_at,hub_at FROM items WHERE id=?').get(id))=>request('/v1/rows/patch',{table:'items',id,values:{title:'fixture-after'},expected_revision:revision},token);
  const mint=async(name)=> (await (await request('/v1/tokens/create',{name,scopes:'tables:write:items,tables:read:items'})).json()).token;
  return {DB,env,request,owner,insert,patch,mint};
}

test('narrow and broad direct writes produce owner-only encrypted receipts and stable credential identity',async()=>{
  const {DB,env,request,owner,insert,patch,mint}=fixture();
  const agent=await mint('audit-fixture-writer');
  expect((await insert(agent)).status).toBe(200);
  expect((await insert(agent)).status).toBe(200);
  const oldRevision=DB.db.query("SELECT updated_at,hub_at FROM items WHERE id='inserted-record'").get();
  expect((await patch('inserted-record',agent,oldRevision)).status).toBe(200);
  expect((await patch('inserted-record',agent,oldRevision)).status).toBe(409);
  expect((await patch()).status).toBe(200);
  const page=await owner();
  expect(page.status).toBe(200);
  const {receipts}=await page.json();
  expect(receipts).toHaveLength(3);
  expect(receipts.map(r=>r.type).sort()).toEqual(['insert','patch','patch']);
  expect(receipts.filter(r=>r.rowId==='inserted-record').map(r=>r.credentialId)[0]).toEqual(receipts.filter(r=>r.rowId==='inserted-record').map(r=>r.credentialId)[1]);
  expect(new Set(receipts.map(r=>r.credentialId)).size).toBe(2);
  expect(receipts.filter(r=>r.rowId==='inserted-record').every(r=>r.credentialLabel==='audit-fixture-writer')).toBe(true);
  expect(receipts.every(r=>r.columns.join(',')==='title')).toBe(true);
  expect(JSON.stringify(receipts)).not.toContain('fixture-after');
  expect((await request('/login/edit-audit')).status).toBe(403);
  expect((await request('/login/edit-audit',undefined,agent)).status).toBe(403);
  expect((await request('/login/edit-audit',undefined,'',{aud:'other',getIdentity:async()=>({email:'owner@example.test'})})).status).toBe(403);
  const storage=DB.db.query('SELECT * FROM _governance_edit_audit').all();
  expect(JSON.stringify(storage)).not.toMatch(/existing-record|inserted-record|fixture|title|operator/);
  expect(JSON.stringify(storage)).not.toContain(receipts[0].credentialId);
  const patchReceipt=receipts.find(r=>r.type==='patch');
  expect(patchReceipt.historyOperation).toBeTruthy();
  expect(patchReceipt.historyOperation).not.toEqual(patchReceipt.id);
  expect((await request('/v1/rows/pull',{table:'_governance_edit_audit'})).status).toBe(403);
  env.EDIT_AUDIT_KEYS=keyring('second',{first:key(1),second:key(2)});
  const r=DB.db.query("SELECT updated_at,hub_at FROM items WHERE id='inserted-record'").get();
  expect((await request('/v1/rows/patch',{table:'items',id:'inserted-record',values:{title:'rotated-write'},expected_revision:r},agent)).status).toBe(200);
  expect((await (await owner()).json()).receipts).toHaveLength(4);
  env.DB=new D1Shim();
  env.DB.db.exec(DB.db.query("SELECT sql FROM sqlite_master WHERE name='_governance_edit_audit'").get().sql);
  const stmt=env.DB.db.query('INSERT INTO _governance_edit_audit VALUES(?,?,?,?,?,?)');
  for(const record of DB.db.query('SELECT * FROM _governance_edit_audit').all())stmt.run(...Object.values(record));
  expect((await (await owner()).json()).receipts).toHaveLength(4);
});

test('receipt storage failure rolls back the revision and generated history',async()=>{
  const {DB,patch,insert}=fixture();
  expect((await insert()).status).toBe(200);
  let encountered=false;
  const prepare=DB.prepare.bind(DB);
  DB.prepare=sql=>{
    const stmt=prepare(sql);
    if (sql.startsWith('INSERT INTO _governance_edit_audit(')) {
      const run=stmt.run.bind(stmt);
      stmt.run=async()=>{encountered=true;await run();throw Error('fixture receipt failure');};
    }
    return stmt;
  };
  expect((await patch()).status).toBe(500);
  expect(encountered).toBe(true);
  expect(DB.db.query("SELECT title FROM items WHERE id='existing-record'").get().title).toBe('fixture-before');
  expect(DB.db.query('SELECT count(*) AS n FROM _governance_edit_audit').get().n).toBe(1);
});

test('a column purge removes the covered encrypted receipt and leaves an unrelated row',async()=>{
  const {DB,env,request,owner,insert,patch}=fixture();
  DB.db.exec('CREATE TABLE purges(id TEXT PRIMARY KEY,tbl TEXT,row_id TEXT,col TEXT,purged_at TEXT,updated_at TEXT,deleted_at TEXT,hub_at TEXT)');
  expect((await insert()).status).toBe(200);
  expect((await patch()).status).toBe(200);
  env.EDIT_AUDIT_KEYS=keyring('second',{first:key(1),second:key(2)});
  const when=new Date(Date.now()+5000).toISOString();
  const values={id:'purge-fixture',tbl:'items',row_id:'existing-record',col:'title',purged_at:when,updated_at:when,deleted_at:null};
  expect((await request('/v1/rows/push',{table:'purges',columns:Object.keys(values),rows:[values]})).status).toBe(200);
  const {receipts}=await (await owner()).json();
  expect(receipts.map(r=>r.rowId)).toEqual(['inserted-record']);
});

test('an ignored insert cannot create an audit receipt',async()=>{
  const {DB,insert,owner}=fixture();
  DB.db.exec("CREATE TRIGGER ignore_item BEFORE INSERT ON items BEGIN SELECT RAISE(IGNORE); END");
  const res=await insert();
  expect(res.status).toBe(200);
  expect((await res.json()).inserted).toEqual([]);
  expect((await (await owner()).json()).receipts).toEqual([]);
});

test('policy-bound direct creation records the original writer and does not attribute replay',async()=>{
  const {DB,env,request,owner}=fixture();
  const {creationPolicies,creationId,creationGrant}=await import('../src/creation.js');
  const config={namespace:'11111111-2222-4333-8444-555555555555',sourceKind:'fixture',occurrenceType:'integer',table:'items',
    columns:['title'],origin:{kind:'fixture',table:null,relation:'imported_from'}};
  env.ROW_CREATION_POLICIES=JSON.stringify({fixture:config});
  DB.db.exec(`CREATE TABLE provenance(id TEXT PRIMARY KEY,from_kind TEXT,from_ref TEXT,to_kind TEXT,to_ref TEXT,field TEXT,rel TEXT,asserted_by TEXT,updated_at TEXT,deleted_at TEXT,hub_at TEXT);
    INSERT INTO catalog_tables VALUES('provenance','table',NULL);
    INSERT INTO catalog_properties(id,tbl,col,type,required) VALUES ('origin-ref','provenance','from_ref','text',1);`);
  const [policy]=await creationPolicies(env);
  const mint=async name=>(await (await request('/v1/tokens/create',{name,scopes:creationGrant(policy)})).json()).token;
  const first=await mint('first-create-token'), second=await mint('second-create-token');
  const id=await creationId(config,'fixture-source',1);
  const input={policy:{id:policy.id,revision:policy.revision},sourceId:'fixture-source',occurrenceKey:1,
    target:{kind:'generated',id},updatedAt:stamp,values:{title:'fixture-title'}};
  expect((await (await request('/v1/rows/create',input,first)).json()).kind).toBe('created');
  expect((await (await request('/v1/rows/create',input,second)).json()).kind).toBe('existing');
  const {receipts}=await (await owner()).json();
  expect(receipts).toEqual([expect.objectContaining({type:'create',columns:['title'],rowId:id})]);
});

test('sync uploader receipts distinguish committed revisions from stale acknowledgments',async()=>{
  const {DB,request,owner,mint}=fixture();
  const uploader=await mint('replica-uploader');
  const other=await mint('replay-uploader');
  const first='2026-01-02T00:00:00.000Z',second='2026-01-03T00:00:00.000Z';
  const rows=[{id:'existing-record',title:'first',updated_at:first},
    {id:'existing-record',title:'second',updated_at:second},
    {id:'new-from-sync',title:'created',updated_at:second}];
  const body={table:'items',columns:['id','title','updated_at'],rows};
  expect((await request('/v1/rows/push',body,uploader)).status).toBe(200);
  expect((await request('/v1/rows/push',body,other)).status).toBe(200);
  const {receipts}=await (await owner()).json();
  expect(receipts).toHaveLength(3);
  expect(receipts.filter(r=>r.rowId==='existing-record').map(r=>r.updatedAt).sort()).toEqual([first,second]);
  expect(receipts.every(r=>r.type==='sync-upload' && r.credentialLabel==='replica-uploader')).toBe(true);
  expect(DB.db.query("SELECT count(*) AS n FROM sqlite_master WHERE name GLOB '_life_write_*'").get().n).toBe(0);
});

test('a sync receipt failure rolls back the entire row batch',async()=>{
  const {DB,request,owner,insert}=fixture();
  expect((await insert()).status).toBe(200);
  let attemptedReceipt=false;
  const batch=DB.batch.bind(DB);
  DB.batch=async statements=>{
    try { return await batch(statements); }
    catch (error) {
      attemptedReceipt ||= String(error).includes('fixture receipt failure');
      throw error;
    }
  };
  const prepare=DB.prepare.bind(DB);
  DB.prepare=sql=>prepare(sql.startsWith('CREATE TRIGGER "_life_write_audit_')
    ? sql.replace('DELETE FROM', "SELECT RAISE(ABORT,'fixture receipt failure'); DELETE FROM")
    : sql);
  const rows=[{id:'existing-record',title:'attempted update',updated_at:'2026-01-02T00:00:00.000Z'},
    {id:'new-from-sync',title:'attempted insert',updated_at:stamp}];
  const body={table:'items',columns:['id','title','updated_at'],rows};
  expect((await request('/v1/rows/push',body)).status).toBe(500);
  expect(attemptedReceipt).toBe(true);
  expect(DB.db.query("SELECT title FROM items WHERE id='existing-record'").get().title).toBe('fixture-before');
  expect(DB.db.query("SELECT id FROM items WHERE id='new-from-sync'").get()).toBeNull();
  expect((await (await owner()).json()).receipts).toHaveLength(1);
  expect(DB.db.query("SELECT count(*) AS n FROM sqlite_master WHERE name GLOB '_life_write_*'").get().n).toBe(0);
});

test('a full replica batch seals every committed row revision',async()=>{
  const {DB,request}=fixture();
  const rows=Array.from({length:500},(_,index)=>({id:`sync-${index}`,title:'fixture',updated_at:stamp}));
  const response=await request('/v1/rows/push',{table:'items',columns:['id','title','updated_at'],rows});
  expect(response.status).toBe(200);
  expect((await response.json()).upserted).toBe(500);
  expect(DB.db.query('SELECT count(*) AS n FROM _governance_edit_audit').get().n).toBe(500);
});

const importedEvent={id:'original-replica-event',tbl:'items',row_id:'existing-record',col:'title',
  old:'fixture-old',new:'fixture-offline',origin:'claimed-offline-writer',
  created_at:'2025-12-30T00:00:00.000Z',updated_at:'2025-12-30T00:00:00.000Z'};
const historyPush={table:'items',columns:['id','title','updated_at'],
  rows:[{id:'existing-record',title:'fixture-offline',updated_at:importedEvent.updated_at}],
  history:[importedEvent]};

test('a stale push records a newly imported history event once and a purge removes its receipt',async()=>{
  const {DB,request,owner,insert}=fixture();
  expect((await insert()).status).toBe(200);
  DB.db.exec('CREATE TABLE purges(id TEXT PRIMARY KEY,tbl TEXT,row_id TEXT,col TEXT,purged_at TEXT,updated_at TEXT,deleted_at TEXT,hub_at TEXT)');
  for(let attempt=0;attempt<2;attempt++){
    const response=await request('/v1/rows/push',historyPush);
    expect(response.status).toBe(200);
    expect((await response.json()).rejected).toEqual([]);
  }
  expect(DB.db.query("SELECT title FROM items WHERE id='existing-record'").get().title).toBe('fixture-before');
  expect(DB.db.query('SELECT id FROM history').all()).toEqual([{id:importedEvent.id}]);
  const {receipts}=await (await owner()).json();
  expect(receipts).toHaveLength(2);
  expect(receipts[0]).toMatchObject({type:'history-import',table:'items',rowId:'existing-record',
    historyEventId:importedEvent.id,columns:['title'],credentialLabel:'Soma operator',updatedAt:importedEvent.updated_at});
  expect(JSON.stringify(receipts[0])).not.toMatch(/fixture-old|fixture-offline|claimed-offline-writer/);
  expect(JSON.stringify(DB.db.query('SELECT * FROM _governance_edit_audit').all())).not.toContain(importedEvent.id);
  const when=new Date(Date.now()+5000).toISOString();
  const marker={id:'history-purge',tbl:'items',row_id:'existing-record',col:'title',purged_at:when,updated_at:when,deleted_at:null};
  expect((await request('/v1/rows/push',{table:'purges',columns:Object.keys(marker),rows:[marker]})).status).toBe(200);
  expect(DB.db.query('SELECT id FROM history WHERE id=?').get(importedEvent.id)).toBeNull();
  expect((await request('/v1/rows/push',historyPush)).status).toBe(200);
  expect((await (await owner()).json()).receipts.map(r=>r.rowId)).toEqual(['inserted-record']);
});

test('history receipt failure rolls back a newly imported event',async()=>{
  const {DB,request,owner,insert}=fixture();
  expect((await insert()).status).toBe(200);
  const prepare=DB.prepare.bind(DB);
  let receiptAttempted=false;
  DB.prepare=sql=>{
    const stmt=prepare(sql);
    if(sql.startsWith('INSERT INTO _governance_edit_audit(')){
      const run=stmt.run.bind(stmt);
      stmt.run=async()=>{await run();receiptAttempted=true;throw Error('fixture history receipt failure');};
    }
    return stmt;
  };
  expect((await request('/v1/rows/push',historyPush)).status).toBe(500);
  expect(receiptAttempted).toBe(true);
  expect(DB.db.query("SELECT title FROM items WHERE id='existing-record'").get().title).toBe('fixture-before');
  const exists=DB.db.query("SELECT 1 FROM sqlite_master WHERE name='history'").get();
  expect(exists ? DB.db.query('SELECT id FROM history WHERE id=?').get(importedEvent.id) : null).toBeNull();
  expect((await (await owner()).json()).receipts).toHaveLength(1);
});

test('history purge uses the original creation cutoff even when event revisions straddle it',async()=>{
  const {DB,request,owner}=fixture();
  DB.db.exec('CREATE TABLE purges(id TEXT PRIMARY KEY,tbl TEXT,row_id TEXT,col TEXT,purged_at TEXT,updated_at TEXT,deleted_at TEXT,hub_at TEXT)');
  const older={...importedEvent,created_at:'2025-12-27T00:00:00.000Z'};
  const newer={...importedEvent,id:'later-replica-event'};
  const input={...historyPush,history:[older,newer]};
  expect((await request('/v1/rows/push',input)).status).toBe(200);
  expect((await (await owner()).json()).receipts).toHaveLength(2);
  const cutoff='2025-12-28T00:00:00.000Z';
  const marker={id:'history-purge',tbl:'items',row_id:'existing-record',col:'title',
    purged_at:cutoff,updated_at:stamp,deleted_at:null};
  expect((await request('/v1/rows/push',{table:'purges',columns:Object.keys(marker),rows:[marker]})).status).toBe(200);
  expect((await request('/v1/rows/push',input)).status).toBe(200);
  expect(DB.db.query('SELECT id FROM history').all()).toEqual([{id:newer.id}]);
  expect((await (await owner()).json()).receipts.map(r=>r.historyEventId)).toEqual([newer.id]);
});

test('D1 overload answers 503 with Retry-After so clients back off', async () => {
  const {DB,request,insert}=fixture();
  expect((await insert()).status).toBe(200);
  DB.batch=async()=>{throw new Error('D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.');};
  const body={table:'items',columns:['id','title','updated_at'],rows:[{id:'x',title:'t',updated_at:'2026-01-03T00:00:00.000Z'}]};
  const response=await request('/v1/rows/push',body);
  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('10');
});

test('a running D1 export answers 503 with a longer Retry-After', async () => {
  const {DB,request,insert}=fixture();
  expect((await insert()).status).toBe(200);
  DB.batch=async()=>{throw new Error('D1_ERROR: Currently processing a long-running export.');};
  const body={table:'items',columns:['id','title','updated_at'],rows:[{id:'x',title:'t',updated_at:'2026-01-03T00:00:00.000Z'}]};
  const response=await request('/v1/rows/push',body);
  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('60');
  expect((await response.json()).error).toBe('hub backup running');
});

test('a credential identity is looked up once per isolate, not on every write',async()=>{
  const {env,request,owner,mint}=fixture();
  const lookups=[],prepare=env.AUTH_DB.prepare.bind(env.AUTH_DB);
  env.AUTH_DB.prepare=sql=>{if(sql.includes('_edit_audit_credentials') && sql.startsWith('SELECT'))lookups.push(sql);return prepare(sql);};
  const first=await mint('first-uploader'),second=await mint('second-uploader');
  const push=(token,title,at)=>request('/v1/rows/push',{table:'items',columns:['id','title','updated_at'],rows:[{id:'existing-record',title,updated_at:at}]},token);
  // The first write ever creates the receipt storage, which its own schema guard refuses once.
  await push(first,'zero','2026-01-01T12:00:00.000Z');
  lookups.length=0;
  expect((await push(first,'one','2026-01-02T00:00:00.000Z')).status).toBe(200);
  expect((await push(first,'two','2026-01-03T00:00:00.000Z')).status).toBe(200);
  expect(lookups).toHaveLength(0);
  expect((await push(second,'three','2026-01-04T00:00:00.000Z')).status).toBe(200);
  expect(lookups).toHaveLength(1);
  const {receipts}=await (await owner()).json();
  expect(receipts.map(r=>r.credentialLabel).sort()).toEqual(['first-uploader','first-uploader','second-uploader']);
  expect(new Set(receipts.map(r=>r.credentialId)).size).toBe(2);
});
