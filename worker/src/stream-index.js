// Stream bodies stay in R2. D1 holds only references, sequence numbers and progress.
import {sha256hex} from './validate.js';

const pendingPrefix='_stream-index/pending/';
const schemas=[
  `CREATE TABLE IF NOT EXISTS _stream_records (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, stream TEXT NOT NULL,
    object_key TEXT NOT NULL UNIQUE, entry_id TEXT NOT NULL, byte_length INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS _stream_records_sequence ON _stream_records(stream,seq)`,
  `CREATE TABLE IF NOT EXISTS _stream_indexes (
    stream TEXT PRIMARY KEY, generation TEXT NOT NULL, cursor TEXT,
    ready INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
    last_step TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE TABLE IF NOT EXISTS _stream_maintenance (name TEXT PRIMARY KEY,cursor TEXT)`,
];
const ready=new WeakMap();
const reply=(value,status=200)=>Response.json(value,{status,headers:{'Cache-Control':'no-store'}});
const encode=value=>btoa(JSON.stringify(value));

async function ensure(db){
  if(!db)throw Error('stream index unavailable');
  if(!ready.has(db))ready.set(db,db.batch(schemas.map(sql=>db.prepare(sql))).catch(e=>{ready.delete(db);throw e;}));
  await ready.get(db);
}
async function indexObject(env,stream,key,size){
  await ensure(env.AUTH_DB);
  await env.AUTH_DB.prepare('INSERT OR IGNORE INTO _stream_records(stream,object_key,entry_id,byte_length) VALUES (?,?,?,?)')
    .bind(stream,key,await sha256hex(key),size).run();
}
function metadata(value){
  if(!value || !/^[A-Za-z0-9_-]{1,64}$/.test(value.stream??'')
    || !value.key?.startsWith(`landing/${value.stream}/`) || value.key.slice(`landing/${value.stream}/`.length).includes('/')
    || !/^[0-9a-f]{64}$/.test(value.sha256??''))throw Error('invalid stream journal');
  return value;
}
async function putOriginal(env,raw,m){
  const stored=await env.ARCHIVE.put(m.key,raw,{onlyIf:{etagDoesNotMatch:'*'},
    httpMetadata:{contentType:'application/json'}});
  if(stored===null){
    const existing=await env.ARCHIVE.get(m.key);
    if(!existing || await digest(await existing.arrayBuffer())!==m.sha256)throw Error('stream original conflict');
  }
}
async function digest(raw){
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256',raw))].map(b=>b.toString(16).padStart(2,'0')).join('');
}
async function finishJournal(env,key,object){
  const m=metadata(object.customMetadata),raw=await object.arrayBuffer();
  if(await digest(raw)!==m.sha256)throw Error('invalid stream journal bytes');
  await putOriginal(env,raw,m);
  await indexObject(env,m.stream,m.key,raw.byteLength);
  try{await env.ARCHIVE.delete(key);}catch{console.warn('stream journal cleanup pending');}
}
export async function archiveIndexed(env,stream,body,key,ingested){
  const raw=body instanceof ArrayBuffer ? body : await new Response(body).arrayBuffer();
  const journal=pendingPrefix+stream+'/'+crypto.randomUUID()+'.json';
  const m={stream,key,sha256:await digest(raw),ingested};
  await env.ARCHIVE.put(journal,raw,{customMetadata:m,httpMetadata:{contentType:'application/json'}});
  // A failed archive write leaves a recoverable journal and remains a producer error.
  await putOriginal(env,raw,m);
  // The original is already retained. Metadata/cleanup failures must not invite a producer retry.
  try{
    await indexObject(env,stream,key,raw.byteLength);
    try{await env.ARCHIVE.delete(journal);}catch{console.warn('stream journal cleanup pending');}
  }catch{console.warn('stream index recovery pending');}
}
async function repairPending(env,stream=null,cursor=undefined){
  const prefix=pendingPrefix+(stream===null?'':stream+'/');
  const page=await env.ARCHIVE.list({prefix,cursor,limit:8});
  if(!Array.isArray(page.objects) || typeof page.truncated!=='boolean'
    || (page.truncated && (typeof page.cursor!=='string'||!page.cursor||page.cursor===cursor)))throw Error('invalid journal inventory');
  let failed=false;
  for(const item of page.objects){
    try{
      if(!item.key?.startsWith(prefix))throw Error('invalid journal namespace');
      const object=await env.ARCHIVE.get(item.key);
      if(!object)continue; // A concurrent successful repair removed it.
      const m=metadata(object.customMetadata);
      if(stream!==null && m.stream!==stream)throw Error('invalid journal stream');
      if(!item.key.startsWith(pendingPrefix+m.stream+'/'))throw Error('invalid journal identity');
      await finishJournal(env,item.key,object);
    }catch{failed=true;console.warn('stream journal repair pending');}
  }
  return {complete:!page.truncated&&!failed,cursor:page.truncated?page.cursor:null};
}
async function advanceInventory(env,stream){
  const db=env.AUTH_DB;
  const state=await db.prepare('SELECT * FROM _stream_indexes WHERE stream=?').bind(stream).first();
  const prefix=`landing/${stream}/`;
  const page=await env.ARCHIVE.list({prefix,cursor:state.cursor??undefined,limit:1000});
  if(!Array.isArray(page.objects) || page.objects.length>1000 || typeof page.truncated!=='boolean'
    || (page.truncated && (typeof page.cursor!=='string'||!page.cursor||page.cursor===state.cursor)))throw Error('invalid archive inventory');
  const rows=await Promise.all(page.objects.map(async o=>{
    if(!o.key?.startsWith(prefix)||!Number.isSafeInteger(o.size)||o.size<0)throw Error('invalid archive object');
    return {key:o.key,id:await sha256hex(o.key),size:o.size};
  }));
  await db.batch([
    db.prepare('SELECT CASE WHEN EXISTS (SELECT 1 FROM _stream_indexes WHERE stream=? AND generation=? AND revision=?) THEN 1 ELSE abs(-9223372036854775808) END').bind(stream,state.generation,state.revision),
    db.prepare(`INSERT OR IGNORE INTO _stream_records(stream,object_key,entry_id,byte_length)
      SELECT ?,json_extract(value,'$.key'),json_extract(value,'$.id'),json_extract(value,'$.size') FROM json_each(?)`).bind(stream,JSON.stringify(rows)),
    db.prepare("UPDATE _stream_indexes SET cursor=?,ready=CASE WHEN ?=1 THEN ready ELSE 1 END,revision=revision+1,last_step=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE stream=?")
      .bind(page.truncated?page.cursor:null,page.truncated?1:0,stream),
  ]);
  return {state:state.ready||!page.truncated?'ready':'building',complete:!page.truncated,generation:state.generation};
}
export async function enableStreamIndex(env,stream,{reconcile=false,reset=false}={}){
  await ensure(env.AUTH_DB);
  await env.AUTH_DB.prepare('INSERT OR IGNORE INTO _stream_indexes(stream,generation) VALUES (?,?)').bind(stream,crypto.randomUUID()).run();
  if(reset)await env.AUTH_DB.prepare('UPDATE _stream_indexes SET generation=?,cursor=NULL,ready=0,revision=revision+1 WHERE stream=?').bind(crypto.randomUUID(),stream).run();
  const state=await env.AUTH_DB.prepare('SELECT * FROM _stream_indexes WHERE stream=?').bind(stream).first();
  if(state.ready&&!reconcile)return {state:'ready',complete:true,generation:state.generation};
  if(!(await repairPending(env,stream)).complete)return {state:'repairing',complete:false,generation:state.generation};
  return advanceInventory(env,stream);
}
export async function repairStreamIndexes(env){
  await ensure(env.AUTH_DB);
  const old=await env.AUTH_DB.prepare("SELECT cursor FROM _stream_maintenance WHERE name='pending'").first();
  const pending=await repairPending(env,null,old?.cursor??undefined);
  await env.AUTH_DB.prepare("INSERT INTO _stream_maintenance(name,cursor) VALUES ('pending',?) ON CONFLICT(name) DO UPDATE SET cursor=excluded.cursor").bind(pending.cursor).run();
  const previous=await env.AUTH_DB.prepare("SELECT cursor FROM _stream_maintenance WHERE name='inventory'").first();
  const state=await env.AUTH_DB.prepare('SELECT stream FROM _stream_indexes ORDER BY CASE WHEN stream>? THEN 0 ELSE 1 END,stream LIMIT 1').bind(previous?.cursor??'').first();
  if(state){
    // Rotate on attempted work too, so one broken stream cannot starve the others.
    await env.AUTH_DB.prepare("INSERT INTO _stream_maintenance(name,cursor) VALUES ('inventory',?) ON CONFLICT(name) DO UPDATE SET cursor=excluded.cursor").bind(state.stream).run();
    await advanceInventory(env,state.stream);
  }
}
function parseParams(params,stream){
  if([...params.keys()].some(k=>!['limit','cursor'].includes(k)) || params.getAll('limit').length>1||params.getAll('cursor').length>1)throw Error('bad');
  const limit=params.has('limit')?Number(params.get('limit')):20;
  if(!Number.isInteger(limit)||limit<1||limit>20)throw Error('bad');
  let value=null;
  if(params.has('cursor')){
    const raw=params.get('cursor');if(raw.length>8192)throw Error('bad');
    value=JSON.parse(atob(raw));
    if(!Array.isArray(value)||value[1]!==stream)throw Error('bad');
  }
  return {limit,value};
}
const integer=v=>typeof v==='string' && /^(0|[1-9][0-9]*)$/.test(v) && Number.isSafeInteger(Number(v));
export async function indexedRecords(env,stream,params){
  let input;try{input=parseParams(params,stream);}catch{return reply({error:'invalid stream page'},400);}
  const {limit,value}=input;
  // Continue an already-started opaque storage walk on this same endpoint until it ends.
  if(value?.[0]==='stream-records-v1')return null;
  try{
    let state;
    try {
      await ensure(env.AUTH_DB);
      state=await env.AUTH_DB.prepare('SELECT * FROM _stream_indexes WHERE stream=?').bind(stream).first();
    } catch(error) { if(!value)return null;throw error; }
    if(!state?.ready)return value ? reply({error:'stream checkpoint reset'},409) : null;
    let last=0,high=null;
    if(value){
      const checkpoint=value[0]==='stream-checkpoint-v1'&&value.length===4;
      const page=value[0]==='stream-index-page-v1'&&value.length===5;
      if((!checkpoint&&!page)||typeof value[2]!=='string'||!integer(value[3])||(page&&!integer(value[4])))return reply({error:'invalid stream page'},400);
      if(value[2]!==state.generation)return reply({error:'stream checkpoint reset'},409);
      last=Number(value[3]);high=page?Number(value[4]):null;
    }
    if(!(await repairPending(env,stream)).complete)return reply({error:'stream index recovering'},503);
    const maximum=(await env.AUTH_DB.prepare('SELECT COALESCE(max(seq),0) AS high FROM _stream_records WHERE stream=?').bind(stream).first()).high;
    if(last>maximum||high!==null&&(high>maximum||last>high))return reply({error:'stream checkpoint reset'},409);
    high??=maximum;
    const {results:rows}=await env.AUTH_DB.prepare('SELECT seq,object_key,entry_id,byte_length FROM _stream_records WHERE stream=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?').bind(stream,last,high,limit+1).all();
    const selected=rows.slice(0,limit),entries=[];
    if(selected.reduce((n,row)=>n+row.byte_length,0)>2_000_000)throw Object.assign(Error('large'),{status:413});
    let encodedBytes=0;
    for(let i=0;i<selected.length;i+=4){
      const group=await Promise.all(selected.slice(i,i+4).map(async row=>{
        if(row.byte_length>2_000_000)throw Object.assign(Error('large'),{status:413});
        const object=await env.ARCHIVE.get(row.object_key);
        if(!object)throw Error('missing');
        if(object.size>2_000_000)throw Object.assign(Error('large'),{status:413});
        const raw=await object.arrayBuffer();
        if(raw.byteLength>2_000_000)throw Object.assign(Error('large'),{status:413});
        return {id:row.entry_id,body:new TextDecoder('utf-8',{fatal:true}).decode(raw)};
      }));
      for(const entry of group){
        encodedBytes+=new TextEncoder().encode(JSON.stringify(entry)).byteLength;
        if(encodedBytes>2_000_000)throw Object.assign(Error('large'),{status:413});
        entries.push(entry);
      }
    }
    const current=await env.AUTH_DB.prepare('SELECT generation,ready FROM _stream_indexes WHERE stream=?').bind(stream).first();
    if(!current?.ready||current.generation!==state.generation)return reply({error:'stream checkpoint reset'},409);
    const more=rows.length>limit;
    const result={entries,next_cursor:more?encode(['stream-index-page-v1',stream,state.generation,String(selected.at(-1).seq),String(high)]):null,
      checkpoint:more?null:encode(['stream-checkpoint-v1',stream,state.generation,String(high)])};
    if(new TextEncoder().encode(JSON.stringify(result)).byteLength>2_000_000)return reply({error:'stream page too large'},413);
    return reply(result);
  }catch(error){return reply({error:error.status===413?'stream page too large':'stream page unavailable'},error.status===413?413:503);}
}
