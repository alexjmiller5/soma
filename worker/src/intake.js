// Verbatim source acceptance. Configuration, grants and private receipts are
// service state; no application schema or model interpretation belongs here.
import {sha256hex,qident,validatePush} from './validate.js';
import {checkedReads,readGuards,prepareChecked,enforcedRules,queryBudget} from './write.js';
import {scopedTable} from './scopes.js';
import {markChanged} from './changes.js';
import {enrollmentProfile} from './enrollment-profile.js';

const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const identifier=v=>typeof v==='string'&&/^[A-Za-z_][A-Za-z0-9_]*$/.test(v);
const ordinary=v=>identifier(v)&&!/^(?:_|sqlite_|catalog_)/i.test(v)&&!/^(?:history|provenance|purges)$/i.test(v);
const policyId=v=>typeof v==='string'&&/^[a-z][a-z0-9-]{0,63}$/.test(v);
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
const reserved=new Set(['id','created_at','updated_at','hub_at','deleted_at']);
const reply=(value,status=200)=>Response.json(value,{status,headers:{'Cache-Control':'no-store'}});
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const bytes=v=>new TextEncoder().encode(v).length;
const ready=new WeakSet();
const LEDGER=`CREATE TABLE IF NOT EXISTS _capture_inbox (
 policy TEXT NOT NULL,capture_id TEXT NOT NULL,client_subject TEXT,
 source_digest TEXT NOT NULL,payload TEXT NOT NULL,plan TEXT NOT NULL,
 complete INTEGER NOT NULL DEFAULT 0,filing TEXT,legacy_client_id TEXT,
 PRIMARY KEY(policy,capture_id))`;
const subject=hash=>sha256hex(JSON.stringify(['intake-client-v1',hash]));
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
   if(!policyId(id)||!object(p)||Object.keys(p).sort().join(',')!=='calendar,executions,targets,tasks'
    ||!binding(p.tasks,['title','notes','dispatch'],['due_date'])||!binding(p.executions,['raw_text','source','created_item','outcome'])
    ||p.tasks.table===p.executions.table||typeof p.tasks.defaults[p.tasks.columns.dispatch]!=='string'||!p.tasks.defaults[p.tasks.columns.dispatch]
    ||typeof p.executions.defaults[p.executions.columns.outcome]!=='string'||!p.executions.defaults[p.executions.columns.outcome]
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
  const row={...binding.defaults,id:role==='task'?taskId:(await sha256hex(JSON.stringify(['intake-v1',id,input.capture_id,'execution']))).slice(0,32),created_at:stamp,updated_at:stamp,deleted_at:null};
  const values=role==='task'?{title:Array.from(input.raw_text.trim().replace(/\s+/gu,' ')).slice(0,120).join(''),notes:input.raw_text,...(binding.columns.due_date?{due_date:day(stamp,policy.calendar)}:{})}
   :{raw_text:input.raw_text,source:input.source??null,created_item:policy.tasks.table+'/'+taskId};
  for(const [key,value] of Object.entries(values))row[binding.columns[key]]=value;
  rows.push({table:binding.table,row});
 }
 return {bindings:policy,rows};
}
async function deliver(tenant,plan){
 const db=queryBudget(tenant.db,750),view=checkedReads(db),prepared=[];
 for(const {table,row} of plan.rows){
  await scopedTable(view,table,true,[row.id]);
  const existing=await view.prepare(`SELECT * FROM ${qident(table)} WHERE id=?`).bind(row.id).first();
  if(existing){if(String(existing.id)!==row.id||Object.entries(row).some(([k,v])=>!Object.is(existing[k],v)))throw Error('capture conflict');continue;}
  if(await view.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='purges'").first()
   &&await view.prepare('SELECT id FROM purges WHERE tbl=? AND row_id=? AND deleted_at IS NULL').bind(table,row.id).first())throw Error('capture conflict');
  const validation=await validatePush(view,table,[row],db,true);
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
 const valid=operation==='read'?Object.keys(input).sort().join(',')==='action,capture_id'&&uuid(input.capture_id)
  :Object.keys(input).sort().join(',')==='action,request'&&filingRequest(input.request);
 if(!valid)return reply({error:'invalid filing request'},422);
 await ledger(tenant.authDb);
 const captureId=operation==='read'?input.capture_id:input.request.capture_id;
 const saved=await tenant.authDb.prepare('SELECT * FROM _capture_inbox WHERE policy=? AND capture_id=?').bind(id,captureId).first();
 if(!saved||(operation==='read'&&saved.client_subject!==await subject(tenant.hash)))return reply({error:'capture not found'},404);
 if(operation==='read')return reply(saved.filing?JSON.parse(saved.filing):{capture_id:captureId,source_digest:saved.source_digest,state:saved.complete?'captured':'received'});
 const request=input.request;
 if(request.client_id!==undefined&&request.client_id!==saved.legacy_client_id&&request.client_id!==saved.client_subject)return reply({error:'capture owner differs'},422);
 const result={capture_id:captureId,source_digest:saved.source_digest,state:'filed',actor:request.actor,items:request.items};
 if(saved.filing)return same(JSON.parse(saved.filing),result)?reply(JSON.parse(saved.filing)):reply({error:'filing receipt is immutable'},409);
 if(!saved.complete)return reply({error:'capture incomplete'},422);
 if(request.items.some(i=>!policy.targets.includes(i.table)))return reply({error:'target verification not permitted'},403);
 const plan=JSON.parse(saved.plan),payload=JSON.parse(saved.payload),[taskPlan,logPlan]=plan.rows;
 const db=queryBudget(tenant.db,750),view=checkedReads(db);
 const read=async(table,key,columns)=>{
  const schema=await scopedTable(view,table);
  if(!['id','deleted_at',...columns].every(c=>schema.some(p=>p.name===c)))throw Error('missing source metadata');
  const row=await view.prepare(`SELECT ${['id','deleted_at',...columns].map(qident).join(',')} FROM ${qident(table)} WHERE id=?`).bind(key).first();
  return row&&String(row.id)===key&&row.deleted_at===null?row:null;
 };
 const task=await read(taskPlan.table,taskPlan.row.id,[plan.bindings.tasks.columns.notes]);
 const c=plan.bindings.executions.columns,log=await read(logPlan.table,logPlan.row.id,[c.raw_text,c.created_item,c.outcome]);
 if(!task||!log||typeof task[plan.bindings.tasks.columns.notes]!=='string'||!task[plan.bindings.tasks.columns.notes].includes(payload.raw_text)
  ||log[c.raw_text]!==payload.raw_text||log[c.created_item]!==taskPlan.table+'/'+taskPlan.row.id||log[c.outcome]!==logPlan.row[c.outcome]
  ||await sha256hex(payload.raw_text)!==saved.source_digest)return reply({error:'durable source verification failed'},422);
 for(const item of request.items)if(!await read(item.table,item.id,[]))return reply({error:'filed target is not live'},422);
 await db.batch(readGuards(db,view.reads));
 await tenant.authDb.prepare('UPDATE _capture_inbox SET filing=? WHERE policy=? AND capture_id=? AND filing IS NULL').bind(JSON.stringify(result),id,captureId).run();
 const actual=await tenant.authDb.prepare('SELECT filing FROM _capture_inbox WHERE policy=? AND capture_id=?').bind(id,captureId).first();
 return actual?.filing&&same(JSON.parse(actual.filing),result)?reply(JSON.parse(actual.filing)):reply({error:'filing receipt is immutable'},409);
}

export async function intake(request,tenant,env){
 const url=new URL(request.url),match=/^\/v1\/intake\/([a-z][a-z0-9-]{0,63})$/.exec(url.pathname);
 if(!match||url.search||request.method!=='POST')return reply({error:'invalid intake route'},400);
 const id=match[1];let input;try{input=await bodyJSON(request);}catch{return reply({error:'invalid capture'},400);}
 if(!object(input))return reply({error:'invalid capture'},400);
 const operation=input.action==='receipt'?'read':input.action==='finalize'?'finalize':'submit';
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
  if(!saved||saved.client_subject!==await subject(tenant.hash)||saved.payload!==payload)return reply({error:'capture conflict'},409);
  if(!saved.complete){await deliver(tenant,JSON.parse(saved.plan));await tenant.authDb.prepare('UPDATE _capture_inbox SET complete=1 WHERE policy=? AND capture_id=? AND client_subject=?').bind(id,input.capture_id,await subject(tenant.hash)).run();}
  return reply({status:'accepted',capture_id:input.capture_id,call_id:`intake:${id}:${input.capture_id}`});
 }catch{return reply({error:'capture unavailable; retry the same capture identity'},503);}
}
