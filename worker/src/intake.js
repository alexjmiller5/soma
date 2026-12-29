// Verbatim source acceptance. Configuration, grants and private receipts are
// service state; no application schema or model interpretation belongs here.
import {sha256hex,qident,validatePush,writerName} from './validate.js';
import {checkedReads,readGuards,prepareChecked,enforcedRules,queryBudget} from './write.js';
import {scopedInsertTable,scopedTable} from './scopes.js';
import {markChanged} from './changes.js';
import {enrollmentProfile} from './enrollment-profile.js';

const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const identifier=v=>typeof v==='string'&&/^[A-Za-z_][A-Za-z0-9_]*$/.test(v);
const ordinary=v=>identifier(v)&&!/^(?:_|sqlite_|catalog_)/i.test(v)&&!/^(?:history|provenance|purges)$/i.test(v);
const policyId=v=>typeof v==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(v);
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const reserved=new Set(['id','created_at','updated_at','hub_at','deleted_at']);
const reply=(value,status=200)=>Response.json(value,{status,headers:{'Cache-Control':'no-store'}});
const canonical=v=>JSON.stringify(v,(_k,value)=>object(value)?Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]])):value);
const same=(a,b)=>canonical(a)===canonical(b);
const bytes=v=>new TextEncoder().encode(v).length;
const ready=new WeakSet();
const LEDGER=`CREATE TABLE IF NOT EXISTS _capture_inbox (
 policy TEXT NOT NULL,capture_id TEXT NOT NULL,client_subject TEXT,
 source_digest TEXT NOT NULL,payload TEXT NOT NULL,plan TEXT NOT NULL,
 complete INTEGER NOT NULL DEFAULT 0,filing TEXT,legacy_client_id TEXT,
 PRIMARY KEY(policy,capture_id))`;
export const intakeSubject=hash=>sha256hex(JSON.stringify(['intake-client-v1',hash]));
const subject=intakeSubject;
async function ledger(db){if(!db)throw Error('capture unavailable');if(!ready.has(db)){await db.prepare(LEDGER).run();ready.add(db);}}

function binding(value,required,optional=[]){
 if(!object(value)||Object.keys(value).some(k=>!['table','columns','defaults'].includes(k))||!ordinary(value.table)||!object(value.columns)||!object(value.defaults))return false;
 const columns=Object.values(value.columns);
 return required.every(k=>Object.hasOwn(value.columns,k))&&Object.keys(value.columns).every(k=>[...required,...optional].includes(k))
  &&columns.every(c=>identifier(c)&&!reserved.has(c.toLowerCase()))&&new Set(columns).size===columns.length
  &&Object.entries(value.defaults).every(([k,v])=>identifier(k)&&!reserved.has(k.toLowerCase())&&(v===null||['string','number','boolean'].includes(typeof v)))
  &&!Object.keys(value.defaults).some(c=>columns.includes(c)&&!['dispatch','outcome'].some(k=>value.columns[k]===c));
}
export function inboxPolicies(env){
 try{
  if(typeof env.CAPTURE_INBOX_POLICIES!=='string'||bytes(env.CAPTURE_INBOX_POLICIES)>65536)return {};
  const configs=JSON.parse(env.CAPTURE_INBOX_POLICIES);if(!object(configs)||Object.keys(configs).length>32)return {};
  for(const [id,p] of Object.entries(configs)){
   if(!policyId(id)||!object(p)||Object.keys(p).filter(k=>k!=='executions').sort().join(',')!=='calendar,targets,tasks'
    ||!binding(p.tasks,['title','notes','dispatch'],['due_date'])||(p.executions!==undefined&&(!binding(p.executions,['raw_text','source','created_item','outcome'])
     ||p.tasks.table===p.executions.table||typeof p.executions.defaults[p.executions.columns.outcome]!=='string'||!p.executions.defaults[p.executions.columns.outcome]))
    ||typeof p.tasks.defaults[p.tasks.columns.dispatch]!=='string'||!p.tasks.defaults[p.tasks.columns.dispatch]
    ||!object(p.calendar)||Object.keys(p.calendar).sort().join(',')!=='dayStartMinutes,timeZone'
    ||typeof p.calendar.timeZone!=='string'||!Number.isInteger(p.calendar.dayStartMinutes)||p.calendar.dayStartMinutes<0||p.calendar.dayStartMinutes>1439
    ||!Array.isArray(p.targets)||!p.targets.length||p.targets.length>100||p.targets.some(t=>!ordinary(t))||new Set(p.targets).size!==p.targets.length)return {};
   new Intl.DateTimeFormat('en-CA',{timeZone:p.calendar.timeZone}).format();
  }
  return configs;
 }catch{return {};}
}
export function intakeCapability(env,scopes){
 const policies=Object.keys(inboxPolicies(env)).sort().flatMap(id=>{
  const rights=Object.fromEntries(['submit','read','finalize'].map(k=>[k,scopes.includes(`intake:${k}:${id}`)]));
  return Object.values(rights).some(Boolean)?[{id,...rights}]:[];
 });
 return policies.length?{protocol:'source-filing-v1',policies}:undefined;
}
async function bodyJSON(request){
 const reader=request.body?.getReader();if(!reader)throw Error('invalid');let size=0,parts=[];
 for(;;){const {done,value}=await reader.read();if(done)break;size+=value.length;if(size>524288){await reader.cancel();throw Error('large');}parts.push(value);}
 const raw=new Uint8Array(size);let at=0;for(const p of parts){raw.set(p,at);at+=p.length;}
 return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
}
function day(stamp,calendar){
 const values=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:calendar.timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(new Date(stamp)).map(p=>[p.type,p.value]));
 const date=new Date(`${values.year}-${values.month}-${values.day}T12:00:00.000Z`);
 if(Number(values.hour)*60+Number(values.minute)<calendar.dayStartMinutes)date.setUTCDate(date.getUTCDate()-1);
 return date.toISOString().slice(0,10);
}
async function planFor(policy,id,input){
 const stamp=new Date().toISOString(),rows=[];
 const taskId=(await sha256hex(JSON.stringify(['intake-v1',id,input.capture_id,'task']))).slice(0,32);
 for(const [role,binding] of [['task',policy.tasks],['execution',policy.executions]]){
  if(!binding)continue;
  const row={...Object.fromEntries(Object.entries(binding.defaults).map(([k,v])=>[k,typeof v==='boolean'?Number(v):v])),id:role==='task'?taskId:(await sha256hex(JSON.stringify(['intake-v1',id,input.capture_id,'execution']))).slice(0,32),created_at:stamp,updated_at:stamp,deleted_at:null};
  const values=role==='task'?{title:Array.from(input.raw_text.trim().replace(/\s+/gu,' ')).slice(0,120).join(''),notes:input.raw_text,...(binding.columns.due_date?{due_date:day(stamp,policy.calendar)}:{})}
   :{raw_text:input.raw_text,source:input.source??null,created_item:policy.tasks.table+'/'+taskId};
  for(const [key,value] of Object.entries(values))row[binding.columns[key]]=value;
  rows.push({table:binding.table,row});
 }
 return {bindings:policy,rows};
}
export async function intakeHealthy(env, scheduledTime) {
 const policies = Object.entries(inboxPolicies(env));
 if (!policies.length) return false;
 for (const [id, policy] of policies) {
  const view = checkedReads(queryBudget(env.DB, 750));
  // Exercise the same policy and table checks as a submission without writing a row.
  const plan = await planFor(policy, id, {capture_id: crypto.randomUUID(), raw_text: 'Capture check'});
  for (const {table, row} of plan.rows) {
   await scopedInsertTable(Object.keys(row))(view, table, true, [row.id]);
  }
 }
 await ledger(env.AUTH_DB);
 const cutoff = new Date(scheduledTime - 10 * 60_000).toISOString();
 const from = env.CAPTURE_HEALTHCHECK_FROM ? new Date(env.CAPTURE_HEALTHCHECK_FROM).toISOString() : '';
 const stalled = await env.AUTH_DB.prepare(`SELECT 1 FROM _capture_inbox
  WHERE complete=0 AND policy IN (SELECT value FROM json_each(?))
    AND json_extract(plan,'$.rows[0].row.created_at') BETWEEN ? AND ?
  LIMIT 1`).bind(JSON.stringify(policies.map(([id]) => id)), from, cutoff).first();
 return !stalled;
}
// The execution log is optional; a frozen plan keeps the shape its policy had.
const planRows=bindings=>bindings.executions?2:1;
async function deliver(tenant,plan){
 const db=queryBudget(tenant.db,750),view=checkedReads(db),prepared=[];
 for(const {table,row} of plan.rows){
  await scopedInsertTable(Object.keys(row))(view,table,true,[row.id]);
  const existing=await view.prepare(`SELECT * FROM ${qident(table)} WHERE id=?`).bind(row.id).first();
  // Same id + immutable created_at = this capture already landed; later edits or tombstones are kept, not compared.
  if(existing){if(String(existing.id)!==row.id||!Object.is(existing.created_at,row.created_at))throw Error('capture conflict');continue;}
  if(await view.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='purges'").first()
   &&await view.prepare('SELECT id FROM purges WHERE tbl=? AND row_id=? AND deleted_at IS NULL').bind(table,row.id).first())throw Error('capture conflict');
  const validation=await validatePush(view,table,[row],db,true,writerName(tenant));
  if(validation.rejected.length||validation.accepted.length!==1||validation.expected.length!==1)throw Error('capture rejected');
  const output=validation.accepted[0],cols=Object.keys(output).filter(c=>c!=='hub_at');
  const statement=db.prepare(`INSERT INTO ${qident(table)} (${cols.map(qident).join(',')},hub_at) VALUES (${cols.map(()=>'?').join(',')},strftime('%Y-%m-%dT%H:%M:%fZ','now'))`).bind(...cols.map(c=>typeof output[c]==='boolean'?Number(output[c]):output[c]));
  const p=await prepareChecked(db,table,await enforcedRules(view,table),[statement],row.updated_at,null,validation.expected,validation.props,validation.transitions);
  const assertion=db.prepare(`SELECT CASE WHEN EXISTS(SELECT 1 FROM ${qident(table)} WHERE id=? AND updated_at=?) THEN 1 ELSE abs(-9223372036854775808) END AS life_write_conflict`).bind(row.id,row.updated_at);
  prepared.push({...p,assertion});
 }
 // Schema and validation reads are guarded in the same DATA transaction.
 await db.batch([...readGuards(db,view.reads),...prepared.flatMap(p=>p.begin),...prepared.flatMap(p=>p.statements),...prepared.map(p=>p.assertion),...prepared.toReversed().flatMap(p=>p.end)]);
 if(prepared.length)markChanged(plan.rows.map(p=>p.table));
}


function filingRequest(value){
 return object(value)&&Object.keys(value).every(k=>['capture_id','actor','items','client_id'].includes(k))&&uuid(value.capture_id)
  &&typeof value.actor==='string'&&value.actor.trim().length>0&&bytes(value.actor)<=256
  &&(value.client_id===undefined||(typeof value.client_id==='string'&&value.client_id.length>0&&value.client_id.length<=128))
  &&Array.isArray(value.items)&&value.items.length>0&&value.items.length<=100
  &&value.items.every(i=>object(i)&&Object.keys(i).sort().join(',')==='id,table'&&ordinary(i.table)&&typeof i.id==='string'&&i.id.trim().length>0&&bytes(i.id)<=512);
}
async function filingOperation(input,operation,id,tenant,policy){
 const receipt=operation==='read'||input.action==='filing_receipt',cleanup=input.action==='cleanup_receipt';
 const valid=receipt?Object.keys(input).sort().join(',')==='action,capture_id'&&uuid(input.capture_id)
  :Object.keys(input).sort().join(',')==='action,request'&&filingRequest(input.request);
 if(!valid)return reply({error:'invalid filing request'},422);
 await ledger(tenant.authDb);
 const captureId=receipt?input.capture_id:input.request.capture_id;
 const saved=await tenant.authDb.prepare('SELECT * FROM _capture_inbox WHERE policy=? AND capture_id=?').bind(id,captureId).first();
 if(!saved||(operation==='read'&&saved.client_subject!==await subject(tenant.hash)))return reply({error:'capture not found'},404);
 const base={capture_id:captureId,source_digest:saved.source_digest,state:saved.complete?'captured':'received'};
 if(receipt&&!cleanup)return reply(saved.filing?JSON.parse(saved.filing):base);
 const request=input.request;
 let result;
 if(cleanup){
  if(!saved.complete)return reply(base);
 }else{
  if(request.client_id!==undefined&&request.client_id!==saved.legacy_client_id&&request.client_id!==saved.client_subject)return reply({error:'capture owner differs'},422);
  result={...base,state:'filed',actor:request.actor,items:request.items};
  if(saved.filing)return same(JSON.parse(saved.filing),result)?reply(JSON.parse(saved.filing)):reply({error:'filing receipt is immutable'},409);
  if(!saved.complete)return reply({error:'capture incomplete'},422);
  if(request.items.some(i=>!policy.targets.includes(i.table)))return reply({error:'target verification not permitted'},403);
 }
 const plan=JSON.parse(saved.plan),payload=JSON.parse(saved.payload);
 if(plan.rows.length!==planRows(plan.bindings))return cleanup?reply(base):reply({error:'legacy source requires explicit reconciliation'},422);
 const [taskPlan,logPlan]=plan.rows;
 const db=queryBudget(tenant.db,750),view=checkedReads(db);
 const read=async(table,key,columns)=>{
  const schema=await scopedTable(view,table);
  if(!['id','deleted_at',...columns].every(c=>schema.some(p=>p.name===c)))throw Error('missing source metadata');
  const row=await view.prepare(`SELECT ${['id','deleted_at',...columns].map(qident).join(',')} FROM ${qident(table)} WHERE id=?`).bind(key).first();
  return row&&String(row.id)===key&&row.deleted_at===null?row:null;
 };
 const {notes,dispatch}=plan.bindings.tasks.columns;
 const task=await read(taskPlan.table,taskPlan.row.id,cleanup?[notes,dispatch]:[notes]);
 const c=plan.bindings.executions?.columns,log=c&&await read(logPlan.table,logPlan.row.id,[c.raw_text,c.created_item,c.outcome]);
 if(!task||typeof task[notes]!=='string'||!task[notes].includes(payload.raw_text)
  ||(c&&(!log||log[c.raw_text]!==payload.raw_text||log[c.created_item]!==taskPlan.table+'/'+taskPlan.row.id||log[c.outcome]!==logPlan.row[c.outcome]))
  ||await sha256hex(payload.raw_text)!==saved.source_digest)return cleanup?reply(base):reply({error:'durable source verification failed'},422);
 if(cleanup){
  if(taskPlan.row[dispatch]!=='Requested'||!['Requested','Started','Failed'].includes(task[dispatch]))return reply(base);
  await db.batch(readGuards(db,view.reads));
  return reply({...base,state:'queued',task:{table:taskPlan.table,id:task.id},...(log?{execution:{table:logPlan.table,id:log.id}}:{})});
 }
 for(const item of request.items)if(!await read(item.table,item.id,[]))return reply({error:'filed target is not live'},422);
 await db.batch(readGuards(db,view.reads));
 await tenant.authDb.prepare('UPDATE _capture_inbox SET filing=? WHERE policy=? AND capture_id=? AND filing IS NULL').bind(JSON.stringify(result),id,captureId).run();
 const actual=await tenant.authDb.prepare('SELECT filing FROM _capture_inbox WHERE policy=? AND capture_id=?').bind(id,captureId).first();
 return actual?.filing&&same(JSON.parse(actual.filing),result)?reply(JSON.parse(actual.filing)):reply({error:'filing receipt is immutable'},409);
}


const exported=row=>({capture_id:row.capture_id,client_subject:row.client_subject,legacy_client_id:row.legacy_client_id,
 source_digest:row.source_digest,payload:JSON.parse(row.payload),plan:JSON.parse(row.plan),complete:!!row.complete,filing:row.filing?JSON.parse(row.filing):null});
async function validSubject(authDb,id,value,env){
 if(typeof value!=='string'||!/^[0-9a-f]{64}$/.test(value))return false;
 const {results}=await authDb.prepare('SELECT hash,scopes,enrollment_profile,enrollment_revision FROM _tokens WHERE revoked_at IS NULL').all();
 for(const row of results){
  if(!row.scopes.split(',').includes(`intake:submit:${id}`)||await subject(row.hash)!==value)continue;
  if(row.enrollment_profile){const p=await enrollmentProfile(env,row.enrollment_profile);if(!p||p.revision!==row.enrollment_revision||!same(p.scopes,row.scopes.split(',').sort()))continue;}
  return true;
 }
 return false;
}
async function migration(input,id,tenant,env){
 if(!tenant.admin)return reply({error:'administrative migration required'},403);
 await ledger(tenant.authDb);
 if(input.action==='export'){
  if(Object.keys(input).some(k=>!['action','after','limit'].includes(k))||(input.after!==undefined&&!uuid(input.after))
   ||(input.limit!==undefined&&(!Number.isInteger(input.limit)||input.limit<1||input.limit>20)))return reply({error:'invalid export'},422);
  const limit=input.limit??5,{results}=await tenant.authDb.prepare('SELECT * FROM _capture_inbox WHERE policy=? AND capture_id>? ORDER BY capture_id LIMIT ?').bind(id,input.after??'',limit+1).all();
  return reply({version:1,policy:id,records:results.slice(0,limit).map(exported),next_after:results.length>limit?results[limit-1].capture_id:null});
 }
 if(!inboxPolicies(env)[id])return reply({error:'intake unavailable'},503);
 if(input.action==='bind'){
  if(Object.keys(input).sort().join(',')!=='action,capture_ids,client_subject'||!Array.isArray(input.capture_ids)||!input.capture_ids.length||input.capture_ids.length>100
   ||input.capture_ids.some(v=>!uuid(v))||new Set(input.capture_ids).size!==input.capture_ids.length||!await validSubject(tenant.authDb,id,input.client_subject,env))return reply({error:'invalid explicit binding'},422);
  const plans=[];
  for(const cid of input.capture_ids){
   const row=await tenant.authDb.prepare('SELECT client_subject FROM _capture_inbox WHERE policy=? AND capture_id=?').bind(id,cid).first();
   if(!row||(row.client_subject!==null&&row.client_subject!==input.client_subject))return reply({error:'binding conflict'},409);
   plans.push(tenant.authDb.prepare(`UPDATE _capture_inbox SET client_subject=? WHERE policy=? AND capture_id=? AND (client_subject IS NULL OR client_subject=?)`)
    .bind(input.client_subject,id,cid,input.client_subject));
  }
  // A concurrent binding must not be overwritten; each conditional update is
  // asserted inside the same batch and the entire batch rolls back on conflict.
  const stmts=plans.flatMap((p,i)=>[p,tenant.authDb.prepare(`SELECT CASE WHEN EXISTS(SELECT 1 FROM _capture_inbox WHERE policy=? AND capture_id=? AND client_subject=?) THEN 1 ELSE abs(-9223372036854775808) END`).bind(id,input.capture_ids[i],input.client_subject)]);
  await tenant.authDb.batch(stmts);return reply({bound:input.capture_ids.length});
 }
 if(input.action!=='import'||Object.keys(input).sort().join(',')!=='action,records'||!Array.isArray(input.records)||!input.records.length||input.records.length>20)return reply({error:'invalid import'},422);
 const seen=new Set(),statements=[];let existing=0;
 for(const record of input.records){
  if(!object(record)||Object.keys(record).sort().join(',')!=='capture_id,client_subject,complete,filing,legacy_client_id,payload,plan,source_digest'
   ||!uuid(record.capture_id)||seen.has(record.capture_id)||record.complete!==true
   ||!object(record.payload)||Object.keys(record.payload).sort().join(',')!=='capture_id,raw_text,source'
   ||record.payload.capture_id!==record.capture_id||typeof record.payload.raw_text!=='string'||!record.payload.raw_text.trim()
   ||bytes(record.payload.raw_text)>131072||new TextDecoder().decode(new TextEncoder().encode(record.payload.raw_text))!==record.payload.raw_text
   ||(record.payload.source!==null&&(typeof record.payload.source!=='string'||Array.from(record.payload.source).length>64))
   ||await sha256hex(record.payload.raw_text)!==record.source_digest
   ||(record.legacy_client_id!==null&&(typeof record.legacy_client_id!=='string'||!record.legacy_client_id||record.legacy_client_id.length>128))
   ||(record.client_subject!==null&&!await validSubject(tenant.authDb,id,record.client_subject,env))
   ||!object(record.plan)||Object.keys(record.plan).sort().join(',')!=='bindings,rows'
   ||!inboxPolicies({CAPTURE_INBOX_POLICIES:JSON.stringify({[id]:record.plan.bindings})})[id]
   ||!Array.isArray(record.plan.rows)||![0,planRows(record.plan.bindings)].includes(record.plan.rows.length)
   ||record.plan.rows.some((r,i)=>!object(r)||Object.keys(r).sort().join(',')!=='row,table'||!object(r.row)||typeof r.row.id!=='string'||!r.row.id||r.table!==(i?record.plan.bindings.executions.table:record.plan.bindings.tasks.table)))return reply({error:'invalid migration evidence'},422);
  if(record.filing!==null){
   const f=record.filing;
   if(!object(f)||Object.keys(f).sort().join(',')!=='actor,capture_id,items,source_digest,state'||f.state!=='filed'||f.capture_id!==record.capture_id||f.source_digest!==record.source_digest
    ||!filingRequest({capture_id:f.capture_id,actor:f.actor,items:f.items})||!record.plan.rows.length)return reply({error:'invalid filing evidence'},422);
  }
  seen.add(record.capture_id);
  const before=await tenant.authDb.prepare('SELECT * FROM _capture_inbox WHERE policy=? AND capture_id=?').bind(id,record.capture_id).first();
  if(before){if(!same(exported(before),record))return reply({error:'migration conflict'},409);existing++;continue;}
  statements.push(tenant.authDb.prepare('INSERT INTO _capture_inbox(policy,capture_id,client_subject,legacy_client_id,source_digest,payload,plan,complete,filing) VALUES(?,?,?,?,?,?,?,?,?)')
   .bind(id,record.capture_id,record.client_subject,record.legacy_client_id,record.source_digest,JSON.stringify(record.payload),JSON.stringify(record.plan),1,record.filing===null?null:JSON.stringify(record.filing)));
 }
 if(statements.length)await tenant.authDb.batch(statements);
 return reply({imported:statements.length,existing});
}

export async function intake(request,tenant,env){
 const url=new URL(request.url),match=/^\/v1\/intake\/([a-z][a-z0-9-]{0,63})(\/migrate)?$/.exec(url.pathname);
 if(!match||url.search||request.method!=='POST')return reply({error:'invalid intake route'},400);
 const id=match[1];let input;try{input=await bodyJSON(request);}catch{return reply({error:'invalid capture'},400);}
 if(!object(input))return reply({error:'invalid capture'},400);
 if(match[2]){try{return await migration(input,id,tenant,env);}catch{return reply({error:'migration unavailable; reconcile before retry'},503);}}
 const operation=['receipt','cleanup_receipt'].includes(input.action)?'read':['finalize','filing_receipt'].includes(input.action)?'finalize':'submit';
 if(!tenant.hash||!tenant.scopes.includes(`intake:${operation}:${id}`))return reply({error:'insufficient scope'},403);
 if(tenant.enrollmentProfile){const current=await enrollmentProfile(env,tenant.enrollmentProfile.id);if(!current||current.revision!==tenant.enrollmentProfile.revision||!same(current.scopes,[...tenant.scopes].sort()))return reply({error:'profile_changed'},409);}
 const policy=inboxPolicies(env)[id];if(!policy)return reply({error:'intake unavailable'},503);
 if(operation!=='submit'){try{return await filingOperation(input,operation,id,tenant,policy);}catch{return reply({error:'filing unavailable; reconcile receipt before retry'},503);}}
 if(Object.keys(input).some(k=>!['raw_text','capture_id','source'].includes(k))||!uuid(input.capture_id)||typeof input.raw_text!=='string'||!input.raw_text.trim()
  ||bytes(input.raw_text)>131072||new TextDecoder().decode(new TextEncoder().encode(input.raw_text))!==input.raw_text||(input.source!==undefined&&input.source!==null&&(typeof input.source!=='string'||Array.from(input.source).length>64)))return reply({error:'invalid capture'},422);
 const payload=JSON.stringify({capture_id:input.capture_id,raw_text:input.raw_text,source:input.source??null});
 try{
  await ledger(tenant.authDb);
  const plan=await planFor(policy,id,input),digest=await sha256hex(input.raw_text);
  await tenant.authDb.prepare('INSERT INTO _capture_inbox(policy,capture_id,client_subject,source_digest,payload,plan) VALUES(?,?,?,?,?,?) ON CONFLICT(policy,capture_id) DO NOTHING').bind(id,input.capture_id,await subject(tenant.hash),digest,payload,JSON.stringify(plan)).run();
  const saved=await tenant.authDb.prepare('SELECT * FROM _capture_inbox WHERE policy=? AND capture_id=?').bind(id,input.capture_id).first();
  if(!saved||saved.client_subject!==await subject(tenant.hash)||!same(JSON.parse(saved.payload),JSON.parse(payload)))return reply({error:'capture conflict'},409);
  if(!saved.complete){await deliver(tenant,JSON.parse(saved.plan));await tenant.authDb.prepare('UPDATE _capture_inbox SET complete=1 WHERE policy=? AND capture_id=? AND client_subject=?').bind(id,input.capture_id,await subject(tenant.hash)).run();}
  return reply({status:'accepted',capture_id:input.capture_id,call_id:`intake:${id}:${input.capture_id}`});
 }catch(e){console.error('intake',id,input.capture_id,String(e));return reply({error:'capture unavailable; retry the same capture identity'},503);}
}
