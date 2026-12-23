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
async function setup(config=policy){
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
 for(const [token,scopes] of [['capture-secret',['intake:submit:fixture','intake:read:fixture']],['other-secret',['intake:submit:fixture','intake:read:fixture']],['operator-secret',['intake:finalize:fixture']],['reader-secret',['intake:read:fixture']],['full-secret',['full']]])
  await authDb.prepare('INSERT INTO _tokens(hash,name,scopes) VALUES(?,?,?)').bind(await hashToken(token),token,scopes.join(',')).run();
 const env={DB:db,AUTH_DB:authDb,HUB_TOKEN:'root-secret',CAPTURE_INBOX_POLICIES:JSON.stringify({fixture:config})};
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

test('capture and dispatch ignore an unused entity reference but cannot write it', async () => {
 const {call, db, env, authDb} = await setup();
 db.db.exec(`
   CREATE TABLE documents(id TEXT PRIMARY KEY, updated_at TEXT, deleted_at TEXT);
   INSERT INTO catalog_tables VALUES('documents','entity',NULL);
   INSERT INTO documents VALUES('fixture-document',NULL,NULL);
   ALTER TABLE work_items ADD COLUMN document_id TEXT;
   INSERT INTO catalog_properties(id,tbl,col,type,ref_table)
     VALUES('work_items-document_id','work_items','document_id','ref','documents');
 `);
 expect((await call(input)).status).toBe(200);
 const task = db.db.query('SELECT id, updated_at, hub_at, document_id FROM work_items').get();
 expect(task.document_id).toBeNull();

 await authDb.prepare('INSERT INTO _tokens(hash,name,scopes) VALUES(?,?,?)').bind(
   await hashToken('dispatch-secret'), 'dispatch-fixture',
   ['id','updated_at','hub_at','dispatch','document_id'].map(column => 'tables:read:work_items:' + column)
     .concat(['tables:patch:work_items:dispatch','tables:patch:work_items:document_id']).join(','),
 ).run();
 const patch = (values, task) => call({
   table: 'work_items', id: task.id, values,
   expected_revision: {updated_at: task.updated_at, hub_at: task.hub_at},
 }, 'dispatch-secret', '/v1/rows/patch');
 expect((await patch({dispatch: 'Started'}, task)).status).toBe(200);
 const updated = db.db.query('SELECT id, updated_at, hub_at, dispatch FROM work_items').get();
 expect(updated.dispatch).toBe('Started');
 expect((await patch({document_id: 'fixture-document'}, updated)).status).toBe(403);

 const configured = structuredClone(policy);
 configured.tasks.defaults.document_id = 'fixture-document';
 env.CAPTURE_INBOX_POLICIES = JSON.stringify({fixture: configured});
 expect((await call({...input, capture_id: crypto.randomUUID()})).status).toBe(503);
 expect(db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(1);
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

test('rows edited or tombstoned after an uncertain commit are acknowledged as delivered and never restored',async()=>{
 const {call,db,authDb}=await setup();const prepare=authDb.prepare.bind(authDb);
 authDb.prepare=sql=>{const s=prepare(sql);if(sql.startsWith('UPDATE _capture_inbox SET complete=1'))s.run=async()=>{throw Error('uncertain ledger commit');};return s;};
 expect((await call(input)).status).toBe(503);db.db.query("UPDATE work_items SET status='Done',deleted_at='2026-01-01T00:00:00.000Z',updated_at='2026-01-01T00:00:00.000Z'").run();
 authDb.prepare=prepare;expect((await call(input)).status).toBe(200);
 const row=db.db.query('SELECT status,deleted_at FROM work_items').get();expect(row.deleted_at).not.toBeNull();expect(row.status).toBe('Done');
 expect(db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(1);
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

test('administrative export excludes credential hashes; import preserves receipt and never recreates business rows',async()=>{
 const {call,db}=await setup();await call(input);const task=db.db.query('SELECT id FROM work_items').get();
 const request={capture_id:id,actor:'original-actor',items:[{table:'work_items',id:task.id}]};await call({action:'finalize',request},'operator-secret');
 const exported=await call({action:'export'},'root-secret','/v1/intake/fixture/migrate');expect(exported.status).toBe(200);
 const value=await exported.json();expect(value.records).toHaveLength(1);expect(JSON.stringify(value)).not.toContain(await hashToken('capture-secret'));expect(JSON.stringify(value)).not.toContain('capture-secret');
 const target=await setup();const record={...value.records[0],client_subject:null};
 const imported=await target.call({action:'import',records:[record]},'root-secret','/v1/intake/fixture/migrate');expect(imported.status).toBe(200);
 expect(target.db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(0);expect(target.db.db.query('SELECT count(*) n FROM capture_logs').get().n).toBe(0);
 expect((await target.call({action:'receipt',capture_id:id})).status).toBe(404);
 expect(await (await target.call({action:'finalize',request},'operator-secret')).json()).toEqual({capture_id:id,source_digest:await hashToken(input.raw_text),state:'filed',actor:'original-actor',items:request.items});
});

test('migration refuses devices, unknown owners, incomplete journals and conflicts without partial import',async()=>{
 const {call,authDb}=await setup();await call(input);
 const path='/v1/intake/fixture/migrate';expect((await call({action:'export'},'capture-secret',path)).status).toBe(403);
 expect((await call({action:'export'},'full-secret',path)).status).toBe(403);
 const {records}=await (await call({action:'export'},'root-secret',path)).json();
 expect((await call({action:'import',records:[{...records[0],client_subject:'a'.repeat(64)}]},'root-secret',path)).status).toBe(422);
 expect((await call({action:'import',records:[{...records[0],complete:false}]},'root-secret',path)).status).toBe(422);
 expect((await call({action:'import',records:[{...records[0],payload:{...records[0].payload,raw_text:'different'}}]},'root-secret',path)).status).toBe(422);
 expect(authDb.db.query('SELECT count(*) n FROM _capture_inbox').get().n).toBe(1);
});

test('explicit imported owner binding uses a live opaque subject and cannot transfer an existing owner',async()=>{
 const source=await setup();await source.call(input);const exported=await (await source.call({action:'export'},'root-secret','/v1/intake/fixture/migrate')).json();
 const target=await setup(),record={...exported.records[0],client_subject:null};
 expect((await target.call({action:'import',records:[record]},'root-secret','/v1/intake/fixture/migrate')).status).toBe(200);
 const session=async token=>{const r=await worker.fetch(new Request('https://hub.test/v1/session',{headers:{Authorization:'Bearer '+token}}),target.env,{waitUntil(){}});expect(r.status).toBe(200);return r.json();};
 const other=(await session('other-secret')).capabilities.intake.subject;
 expect(other).toMatch(/^[a-f0-9]{64}$/);expect(other).not.toBe(await hashToken('other-secret'));
 const bind={action:'bind',capture_ids:[id],client_subject:other};
 expect((await target.call(bind,'root-secret','/v1/intake/fixture/migrate')).status).toBe(200);
 expect((await target.call({action:'receipt',capture_id:id},'other-secret')).status).toBe(200);
 expect((await target.call({action:'receipt',capture_id:id})).status).toBe(404);
 const original=(await session('capture-secret')).capabilities.intake.subject;
 expect((await target.call({...bind,client_subject:original},'root-secret','/v1/intake/fixture/migrate')).status).toBe(409);
 expect(target.db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(0);
});

test('immutable filing retries ignore JSON object key order while preserving every reference',async()=>{
 const {call,db}=await setup();await call(input);const task=db.db.query('SELECT id FROM work_items').get();
 const request={capture_id:id,actor:'original-actor',items:[{table:'work_items',id:task.id}]};
 expect((await call({action:'finalize',request},'operator-secret')).status).toBe(200);
 expect((await call({action:'finalize',request:{items:[{id:task.id,table:'work_items'}],actor:request.actor,capture_id:id}},'operator-secret')).status).toBe(200);
});

test('migration will not bind history to a credential whose enrollment profile is no longer current',async()=>{
 const source=await setup();await source.call(input);const {records}=await (await source.call({action:'export'},'root-secret','/v1/intake/fixture/migrate')).json();
 const target=await setup();await target.call({action:'import',records:[{...records[0],client_subject:null}]},'root-secret','/v1/intake/fixture/migrate');
 const subject=await hashToken(JSON.stringify(['intake-client-v1',await hashToken('other-secret')]));
 target.authDb.db.query("UPDATE _tokens SET enrollment_profile='missing',enrollment_revision='stale' WHERE name='other-secret'").run();
 expect((await target.call({action:'bind',capture_ids:[id],client_subject:subject},'root-secret','/v1/intake/fixture/migrate')).status).toBe(422);
});

test('boolean defaults survive uncertain DATA commits without becoming unreconcilable',async()=>{
 const {call,env,db,authDb}=await setup();db.db.exec('ALTER TABLE work_items ADD COLUMN acknowledged INTEGER');db.db.query("INSERT INTO catalog_properties(id,tbl,col,type) VALUES('ack','work_items','acknowledged','bool')").run();
 const p=structuredClone(policy);p.tasks.defaults.acknowledged=false;env.CAPTURE_INBOX_POLICIES=JSON.stringify({fixture:p});
 const prepare=authDb.prepare.bind(authDb);let lost=false;
 authDb.prepare=sql=>{const s=prepare(sql);if(sql.startsWith('UPDATE _capture_inbox SET complete=1')){const run=s.run;s.run=async()=>{if(!lost){lost=true;throw Error('lost after DATA');}return run();};}return s;};
 expect((await call(input)).status).toBe(503);expect((await call(input)).status).toBe(200);expect(db.db.query('SELECT acknowledged FROM work_items').get().acknowledged).toBe(0);
});

test('filing operators can reconcile an uncertain outcome without reading the source or borrowing device auth',async()=>{
 const {call,db}=await setup();await call(input);const task=db.db.query('SELECT id FROM work_items').get();
 const request={capture_id:id,actor:'original-actor',items:[{table:'work_items',id:task.id}]};
 expect((await call({action:'filing_receipt',capture_id:id},'operator-secret')).status).toBe(200);
 await call({action:'finalize',request},'operator-secret');
 const response=await call({action:'filing_receipt',capture_id:id},'operator-secret');expect(response.status).toBe(200);
 expect(await response.json()).toEqual({capture_id:id,source_digest:await hashToken(input.raw_text),state:'filed',actor:request.actor,items:request.items});
 expect((await call({action:'filing_receipt',capture_id:id})).status).toBe(403);
});

test('migration conflicts leave an entire batch unchanged and exports paginate without omissions',async()=>{
 const source=await setup();await source.call(input);
 const second={...input,capture_id:'22222222-3333-4444-5555-666666666666'};await source.call(second);
 const path='/v1/intake/fixture/migrate';
 const page=await (await source.call({action:'export',limit:1},'root-secret',path)).json();
 expect(page.records).toHaveLength(1);expect(page.next_after).toBe(page.records[0].capture_id);
 const next=await (await source.call({action:'export',limit:1,after:page.next_after},'root-secret',path)).json();
 expect(next.records).toHaveLength(1);expect(next.next_after).toBeNull();expect(next.records[0].capture_id).not.toBe(page.records[0].capture_id);
 const target=await setup();const record={...page.records[0],client_subject:null};
 expect((await target.call({action:'import',records:[record]},'root-secret',path)).status).toBe(200);
 const newRecord={...next.records[0],client_subject:null};const conflict=structuredClone(record);conflict.plan.rows[0].row.id='conflicting-output';
 expect((await target.call({action:'import',records:[newRecord,conflict]},'root-secret',path)).status).toBe(409);
 expect(target.authDb.db.query('SELECT count(*) n FROM _capture_inbox').get().n).toBe(1);
 expect(target.db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(0);
});

test('an explicitly bound imported capture retries identically despite payload JSON key order',async()=>{
 const source=await setup();await source.call(input);const path='/v1/intake/fixture/migrate';
 const {records}=await (await source.call({action:'export'},'root-secret',path)).json();
 const target=await setup();const record=records[0];record.payload={source:record.payload.source,raw_text:record.payload.raw_text,capture_id:record.capture_id};
 expect((await target.call({action:'import',records:[record]},'root-secret',path)).status).toBe(200);
 expect((await target.call(input)).status).toBe(200);
 expect(target.db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(0);
});

test('cleanup proof verifies durable source and a queued task without agent filing',async()=>{
 const {call,db}=await setup();
 const read={action:'cleanup_receipt',capture_id:id};
 expect((await call(read)).status).toBe(404);
 expect((await call(input)).status).toBe(200);
 const task=db.db.query('SELECT id,dispatch FROM work_items').get();
 const log=db.db.query('SELECT id FROM capture_logs').get();
 expect(task.dispatch).toBe('Requested');
 const response=await call(read);
 expect(response.status).toBe(200);
 expect(await response.json()).toEqual({
  capture_id:id,source_digest:await hashToken(input.raw_text),state:'queued',
  task:{table:'work_items',id:task.id},execution:{table:'capture_logs',id:log.id},
 });
 expect((await call(read,'other-secret')).status).toBe(404);
 expect((await call(read,'operator-secret')).status).toBe(403);
 for(const [sql,state] of [
  ["UPDATE work_items SET dispatch='Started'",'queued'],
  ["UPDATE work_items SET dispatch=NULL",'captured'],
  ["UPDATE work_items SET dispatch='Requested',details='truncated'",'captured'],
 ]){
  db.db.exec(sql);expect((await (await call(read)).json()).state).toBe(state);
 }
 db.db.query('UPDATE work_items SET details=?').run(input.raw_text);
 expect((await (await call(read)).json()).state).toBe('queued');
 db.db.exec("UPDATE capture_logs SET target='work_items/wrong'");
 expect((await (await call(read)).json()).state).toBe('captured');

});

test('cleanup proof is absent for incomplete and archive-only captures',async()=>{
 const {call,authDb}=await setup();await call(input);
 const read={action:'cleanup_receipt',capture_id:id};
 authDb.db.exec('UPDATE _capture_inbox SET complete=0');
 expect((await (await call(read)).json()).state).toBe('received');
 authDb.db.exec("UPDATE _capture_inbox SET complete=1,plan=json_set(plan,'$.rows',json('[]'))");
 const archive=await (await call(read)).json();
 expect(archive.state).toBe('captured');expect(archive.task).toBeUndefined();
});

test('scheduled intake check reports schema failures and overdue captures without creating tasks', async () => {
 const {env, db, authDb, call} = await setup();
 const pings = [];
 const realFetch = globalThis.fetch;
 env.CAPTURE_HEALTHCHECK_URL = 'https://checks.example.invalid/intake';
 env.CAPTURE_HEALTHCHECK_FROM = '2026-12-14T11:00:00.000Z';
 env.DERIVATIONS = '{}';
 const scheduledTime = Date.parse('2026-12-14T12:15:00.000Z');
 const run = async () => {
   const tasks = [];
   await worker.scheduled({cron:'*/15 * * * *', scheduledTime}, env, {waitUntil: task => tasks.push(task)});
   await Promise.all(tasks);
 };
 try {
   globalThis.fetch = async (url, options) => {
     pings.push({url, method: options.method});
     return new Response(null, {status: 200});
   };
   await run();
   expect(pings.at(-1)).toEqual({url: env.CAPTURE_HEALTHCHECK_URL, method:'POST'});
   expect(db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(0);
   expect(db.db.query('SELECT count(*) n FROM capture_logs').get().n).toBe(0);

   db.db.exec("UPDATE catalog_tables SET kind='entity' WHERE id='capture_logs'");
   await run();
   expect(pings.at(-1).url).toBe(env.CAPTURE_HEALTHCHECK_URL + '/fail');
   db.db.exec("UPDATE catalog_tables SET kind='table' WHERE id='capture_logs'");

   expect((await call(input)).status).toBe(200);
   const withAge = time => authDb.prepare(`UPDATE _capture_inbox SET complete=0,
     plan=json_set(plan,'$.rows[0].row.created_at',?)`).bind(time).run();
   await withAge('2026-12-14T12:10:00.000Z');
   await run();
   expect(pings.at(-1).url).toBe(env.CAPTURE_HEALTHCHECK_URL);
   await withAge('2026-12-14T10:55:00.000Z');
   await run();
   expect(pings.at(-1).url).toBe(env.CAPTURE_HEALTHCHECK_URL);
   await withAge('2026-12-14T11:55:00.000Z');
   await run();
   expect(pings.at(-1).url).toBe(env.CAPTURE_HEALTHCHECK_URL + '/fail');

   await authDb.prepare('UPDATE _capture_inbox SET complete=1').run();
   await run();
   expect(pings.at(-1).url).toBe(env.CAPTURE_HEALTHCHECK_URL);
   expect(db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(1);
   expect(pings).toHaveLength(6);
 } finally {
   globalThis.fetch = realFetch;
 }
});

const {executions:_log,...taskOnly}=policy;
test('a policy without executions captures, dedupes, proves cleanup, files and migrates with the task alone',async()=>{
 const {call,db}=await setup(taskOnly);
 // The log table may be deleted from the catalog while captures continue.
 db.db.exec("ALTER TABLE catalog_tables ADD COLUMN deprecated INTEGER");
 db.db.exec("UPDATE catalog_tables SET deprecated=1 WHERE id='capture_logs'");
 expect((await call(input)).status).toBe(200);expect((await call(input)).status).toBe(200);
 expect(db.db.query('SELECT count(*) n FROM work_items').get().n).toBe(1);
 expect(db.db.query('SELECT count(*) n FROM capture_logs').get().n).toBe(0);
 const task=db.db.query('SELECT id,details FROM work_items').get();expect(task.details).toBe(input.raw_text);
 const proof=async()=>(await call({action:'cleanup_receipt',capture_id:id})).json();
 expect(await proof()).toEqual({capture_id:id,source_digest:await hashToken(input.raw_text),state:'queued',task:{table:'work_items',id:task.id}});
 const request={capture_id:id,actor:'fixture-actor',items:[{table:'work_items',id:task.id}]};
 db.db.exec("UPDATE work_items SET details='truncated'");
 expect((await proof()).state).toBe('captured');
 expect((await call({action:'finalize',request},'operator-secret')).status).toBe(422);
 db.db.query('UPDATE work_items SET details=?').run(input.raw_text);
 expect((await call({action:'finalize',request},'operator-secret')).status).toBe(200);
 const path='/v1/intake/fixture/migrate',{records}=await (await call({action:'export'},'root-secret',path)).json();
 expect(records[0].plan.rows).toHaveLength(1);
 const target=await setup(taskOnly);
 expect((await target.call({action:'import',records:[{...records[0],client_subject:null}]},'root-secret',path)).status).toBe(200);
});

test('a capture accepted with executions still files after the policy drops them',async()=>{
 const {call,db,env}=await setup();await call(input);
 env.CAPTURE_INBOX_POLICIES=JSON.stringify({fixture:taskOnly});
 const task=db.db.query('SELECT id FROM work_items').get();
 expect((await (await call({action:'cleanup_receipt',capture_id:id})).json()).execution.table).toBe('capture_logs');
 expect((await call({action:'finalize',request:{capture_id:id,actor:'a',items:[{table:'work_items',id:task.id}]}},'operator-secret')).status).toBe(200);
});
