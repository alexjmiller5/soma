import {test,expect} from 'bun:test';
import worker from '../src/index.js';
import {D1Shim} from './d1shim.js';
import {ensureAuthReady,hashToken} from '../src/auth.js';

const id='64723930-f57f-40e6-9e13-cefa0d7045fa';
const policy={
 tasks:{table:'work_items',columns:{title:'label',notes:'details',dispatch:'dispatch'},defaults:{dispatch:'Requested',status:'To Do'}},
 executions:{table:'capture_logs',columns:{raw_text:'input',source:'surface',created_item:'target',outcome:'result'},defaults:{result:'Success'}},
 calendar:{timeZone:'UTC',dayStartMinutes:0},targets:['work_items'],
};
async function setup(){
 const db=new D1Shim(),authDb=new D1Shim();
 db.db.exec(`
 CREATE TABLE work_items(id TEXT PRIMARY KEY,label TEXT,details TEXT,dispatch TEXT,status TEXT,created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),updated_at TEXT,hub_at TEXT,deleted_at TEXT);
 CREATE TABLE capture_logs(id TEXT PRIMARY KEY,input TEXT,surface TEXT,target TEXT,result TEXT,created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),updated_at TEXT,hub_at TEXT,deleted_at TEXT);
 CREATE TABLE history(id TEXT PRIMARY KEY,tbl TEXT,row_id TEXT,col TEXT,old TEXT,new TEXT,origin TEXT,created_at TEXT,updated_at TEXT,deleted_at TEXT,hub_at TEXT);
 CREATE TABLE purges(id TEXT PRIMARY KEY,tbl TEXT,row_id TEXT,col TEXT,deleted_at TEXT);
 CREATE TABLE catalog_tables(id TEXT PRIMARY KEY,kind TEXT,deleted_at TEXT);
 CREATE TABLE catalog_properties(id TEXT PRIMARY KEY,tbl TEXT,col TEXT,type TEXT,sort INTEGER,required INTEGER,options TEXT,options_sql TEXT,ref_table TEXT,default_value TEXT,derived_by TEXT,inputs TEXT,deleted_at TEXT);
 CREATE TABLE catalog_rules(id TEXT PRIMARY KEY,tbl TEXT,col TEXT,kind TEXT,enforce INTEGER,scope TEXT,sql TEXT,text TEXT,deleted_at TEXT);
 INSERT INTO catalog_tables VALUES('work_items','table',NULL),('capture_logs','table',NULL);
 `);
 for(const [table,cols] of Object.entries({work_items:['label','details','dispatch','status'],capture_logs:['input','surface','target','result']}))
  for(const col of cols)db.db.query('INSERT INTO catalog_properties(id,tbl,col,type,required) VALUES(?,?,?,?,?)').run(table+col,table,col,'text',Number(['label','details','input','target'].includes(col)));
 await ensureAuthReady(authDb);
 for(const [token,scopes] of [['capture-secret',['intake:submit:fixture','intake:read:fixture']],['other-secret',['intake:submit:fixture','intake:read:fixture']],['operator-secret',['intake:finalize:fixture']],['reader-secret',['intake:read:fixture']]])
  await authDb.prepare('INSERT INTO _tokens(hash,name,scopes) VALUES(?,?,?)').bind(await hashToken(token),token,scopes.join(',')).run();
 const env={DB:db,AUTH_DB:authDb,HUB_TOKEN:'root-secret',CAPTURE_INBOX_POLICIES:JSON.stringify({fixture:policy})};
 const call=(body,token='capture-secret',path='/v1/intake/fixture')=>worker.fetch(new Request('https://hub.test'+path,{method:'POST',headers:{Authorization:'Bearer '+token},body:JSON.stringify(body)}),env,{waitUntil(){}});
 return {env,call,db,authDb};
}
const input={capture_id:id,raw_text:'https://example.invalid/a@b $ next week\nOriginal second thought',source:'fixture-client'};

test('HTTP capture preserves whole input, creates rows and acknowledges exact persisted identity',async()=>{
 const {call,db}=await setup();
 const result=await call(input);expect(result.status).toBe(200);
 expect(await result.json()).toEqual({status:'accepted',capture_id:id,call_id:expect.any(String)});
 const task=db.db.query('SELECT * FROM work_items').get(),log=db.db.query('SELECT * FROM capture_logs').get();
 expect(task.details).toBe(input.raw_text);expect(task.dispatch).toBe('Requested');expect(task.status).toBe('To Do');
 expect(log.input).toBe(input.raw_text);expect(log.target).toBe('work_items/'+task.id);expect(log.surface).toBe(input.source);expect(log.result).toBe('Success');
 expect(db.db.query('SELECT count(*) n FROM history').get().n).toBe(0);
});

test('retry after lost reply preserves edited user rows and rejects conflicting input or caller',async()=>{
 const {call,db}=await setup();expect((await call(input)).status).toBe(200);
 db.db.query("UPDATE work_items SET status='Done',details='user-edited' ").run();
 expect((await call(input)).status).toBe(200);expect(db.db.query('SELECT status,details FROM work_items').get()).toEqual({status:'Done',details:'user-edited'});
 expect((await call({...input,raw_text:'different'})).status).toBe(409);
 expect((await call(input,'other-secret')).status).toBe(409);
 expect(db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(1);
});

test('read/finalize credentials cannot submit and capture scope does not grant raw SQL reads',async()=>{
 const {call}=await setup();
 for(const token of ['reader-secret','operator-secret'])expect((await call(input,token)).status).toBe(403);
 expect((await call({sql:'SELECT * FROM work_items'},'capture-secret','/v1/sql')).status).toBe(403);
});

test('device receipt is digest-only and another device cannot read or finalize it',async()=>{
 const {call}=await setup();await call(input);
 const response=await call({action:'receipt',capture_id:id});expect(response.status).toBe(200);
 expect(await response.json()).toEqual({capture_id:id,source_digest:await hashToken(input.raw_text),state:'captured'});
 expect((await call({action:'receipt',capture_id:id},'other-secret')).status).toBe(404);
 expect((await call({action:'finalize',request:{capture_id:id,actor:'fixture-actor',items:[{table:'work_items',id:'missing'}]}})).status).toBe(403);
});

test('filing verifies full inline source and live target then preserves actor and all refs immutably',async()=>{
 const {call,db}=await setup();await call(input);const task=db.db.query('SELECT id FROM work_items').get();
 db.db.query("INSERT INTO work_items(id,deleted_at) VALUES('another-target',NULL)").run();
 const request={capture_id:id,actor:'fixture-actor',items:[{table:'work_items',id:task.id},{table:'work_items',id:'another-target'}]};
 const response=await call({action:'finalize',request},'operator-secret');expect(response.status).toBe(200);
 const expected={capture_id:id,source_digest:await hashToken(input.raw_text),state:'filed',actor:request.actor,items:request.items};expect(await response.json()).toEqual(expected);
 expect(await (await call({action:'receipt',capture_id:id})).json()).toEqual(expected);
 db.db.query("UPDATE work_items SET deleted_at='2026-01-01T00:00:00.000Z'").run();
 expect(await (await call({action:'finalize',request},'operator-secret')).json()).toEqual(expected);
 expect((await call({action:'finalize',request:{...request,actor:'other-actor'}},'operator-secret')).status).toBe(409);
});

for(const failure of ['source-text','log-text','log-target','source-deleted','target-deleted','unapproved-table'])test('filing fails closed: '+failure,async()=>{
 const {call,db}=await setup();await call(input);const task=db.db.query('SELECT id FROM work_items').get();
 db.db.query("INSERT INTO work_items(id,label,details,dispatch,status,updated_at,deleted_at) VALUES('target','item','saved','Requested','To Do','2026-01-01T00:00:00.000Z',NULL)").run();
 let ref={table:'work_items',id:'target'};
 if(failure==='source-text')db.db.query("UPDATE work_items SET details='truncated' WHERE id=?").run(task.id);
 if(failure==='log-text')db.db.query("UPDATE capture_logs SET input='truncated'").run();
 if(failure==='log-target')db.db.query("UPDATE capture_logs SET target='work_items/wrong'").run();
 if(failure==='source-deleted')db.db.query("UPDATE work_items SET deleted_at='2026-01-01T00:00:00.000Z' WHERE id=?").run(task.id);
 if(failure==='target-deleted')db.db.query("UPDATE work_items SET deleted_at='2026-01-01T00:00:00.000Z' WHERE id='target'").run();
 if(failure==='unapproved-table')ref={table:'capture_logs',id:db.db.query('SELECT id FROM capture_logs').get().id};
 expect((await call({action:'finalize',request:{capture_id:id,actor:'fixture-actor',items:[ref]}},'operator-secret')).status).toBe(failure==='unapproved-table'?403:422);
 expect((await (await call({action:'receipt',capture_id:id})).json()).state).toBe('captured');
});

test('DATA commit followed by lost ledger response reconciles the frozen rows without duplicates',async()=>{
 const {call,db,authDb,env}=await setup();const prepare=authDb.prepare.bind(authDb);let lost=false;
 authDb.prepare=sql=>{const statement=prepare(sql);if(sql.startsWith('UPDATE _capture_inbox SET complete=1')){const run=statement.run;statement.run=async()=>{if(!lost){lost=true;throw Error('lost before receipt commit');}return run();};}return statement;};
 expect((await call(input)).status).toBe(503);expect(db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(1);
 const changed=structuredClone(policy);changed.tasks.defaults.status='Changed default';env.CAPTURE_INBOX_POLICIES=JSON.stringify({fixture:changed});
 expect((await call(input)).status).toBe(200);expect(db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(1);
 expect(db.db.query('SELECT status FROM work_items').get().status).toBe('To Do');expect(db.db.query('SELECT count(*) n FROM capture_logs').get().n).toBe(1);
});

test('catalog rejection rolls back both outputs and does not acknowledge acceptance',async()=>{
 const {call,db}=await setup();db.db.query("UPDATE catalog_properties SET type='select',options='[\"Different\"]' WHERE tbl='capture_logs' AND col='result'").run();
 expect((await call(input)).status).toBe(503);expect(db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(0);expect(db.db.query('SELECT count(*) n FROM capture_logs').get().n).toBe(0);
});

test('tombstones are never restored and source changes after an uncertain commit stay held',async()=>{
 const {call,db,authDb}=await setup();const prepare=authDb.prepare.bind(authDb);
 authDb.prepare=sql=>{const s=prepare(sql);if(sql.startsWith('UPDATE _capture_inbox SET complete=1'))s.run=async()=>{throw Error('uncertain ledger commit');};return s;};
 expect((await call(input)).status).toBe(503);db.db.query("UPDATE work_items SET deleted_at='2026-01-01T00:00:00.000Z'").run();
 authDb.prepare=prepare;expect((await call(input)).status).toBe(503);expect(db.db.query('SELECT deleted_at FROM work_items').get().deleted_at).not.toBeNull();
 expect((await (await call({action:'receipt',capture_id:id})).json()).state).toBe('received');
});

test('malformed requests, source override, excess text and unrelated policy are refused before rows',async()=>{
 const {call,db}=await setup();
 for(const body of [{...input,capture_id:'wrong'},{...input,workspace:'other'},{...input,raw_text:' '},{...input,raw_text:'x'.repeat(131073)},{...input,raw_text:'\ud800'},{...input,source:'x'.repeat(65)}])expect((await call(body)).status).toBe(422);
 expect((await call(input,'capture-secret','/v1/intake/other')).status).toBe(403);
 expect(db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(0);
});

test('null caller label remains compatible and policy calendar freezes original task day',async()=>{
 const {call,env,db}=await setup();const p=structuredClone(policy);p.tasks.columns.due_date='due';db.db.exec('ALTER TABLE work_items ADD COLUMN due TEXT');db.db.query("INSERT INTO catalog_properties(id,tbl,col,type) VALUES('due','work_items','due','text')").run();
 env.CAPTURE_INBOX_POLICIES=JSON.stringify({fixture:p});expect((await call({...input,source:null})).status).toBe(200);
 expect(db.db.query('SELECT due FROM work_items').get().due).toMatch(/^\d{4}-\d{2}-\d{2}$/);
});

test('profile revision changes and revoked callers cannot use a previously configured capture policy',async()=>{
 const {call,authDb,env}=await setup();const {enrollmentProfile}=await import('../src/enrollment-profile.js');
 env.ENROLLMENT_PROFILES=JSON.stringify({fixture:{label:'Capture device',scopes:['intake:submit:fixture','intake:read:fixture']}});
 const p=await enrollmentProfile(env,'fixture');expect(p).not.toBeNull();
 authDb.db.query('UPDATE _tokens SET enrollment_profile=?,enrollment_revision=? WHERE hash=?').run('fixture',p.revision,await hashToken('capture-secret'));
 expect((await call(input)).status).toBe(200);
 env.ENROLLMENT_PROFILES=JSON.stringify({fixture:{label:'Changed authority',scopes:['intake:submit:fixture','intake:read:fixture']}});
 expect((await call({...input,capture_id:'d6df5b50-1c39-4df4-81bc-2a8fb9547b1e'})).status).toBe(409);
 authDb.db.query("UPDATE _tokens SET revoked_at='2026-01-01T00:00:00.000Z'").run();
 expect((await call(input)).status).toBe(403);
});
