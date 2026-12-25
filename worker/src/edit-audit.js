import { qident } from './validate.js';

export const EDIT_AUDIT_DDL = `CREATE TABLE IF NOT EXISTS _governance_edit_audit (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  key_id TEXT NOT NULL,
  row_tag TEXT NOT NULL,
  iv TEXT NOT NULL,
  ciphertext TEXT NOT NULL
)`;
const indexDDL = 'CREATE INDEX IF NOT EXISTS _governance_edit_audit_target ON _governance_edit_audit(key_id,row_tag)';
export const EDIT_AUDIT_SCHEMA = [EDIT_AUDIT_DDL,indexDDL];
const encode=new TextEncoder();
const decode=new TextDecoder('utf-8',{fatal:true});
const bytes=value=>encode.encode(JSON.stringify(value));
const b64=value=>btoa(String.fromCharCode(...value)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'');
const unb64=value=>Uint8Array.from(atob(value.replaceAll('-','+').replaceAll('_','/')),c=>c.charCodeAt(0));
const hasReceipts=async db=>!!await db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_governance_edit_audit'").first();
const unavailable=()=>new Error('edit audit unavailable');
const authReady=new WeakSet(), dataReady=new WeakSet();
const ignoredFields=new Set(['id','created_at','updated_at','hub_at','deleted_at']);

async function keyring(value) {
  if (value===undefined) return null;
  let setting;
  try { setting=JSON.parse(value); } catch { throw unavailable(); }
  const {active,keys}=setting ?? {};
  const entries=Object.entries(keys ?? {});
  if (typeof active!=='string' || !keys || typeof keys!=='object' || Array.isArray(keys) || !Object.hasOwn(keys,active) || entries.length>16
    || entries.some(([id,key])=>!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id) || typeof key!=='string' || !/^[A-Za-z0-9_-]{43}$/.test(key))) throw unavailable();
  const output=new Map();
  for (const [id,key] of entries) {
    const data=unb64(key);
    if (data.length!==32 || b64(data)!==key) throw unavailable();
    const base=await crypto.subtle.importKey('raw',data,'HKDF',false,['deriveKey']);
    const derive=(purpose,type,usages)=>crypto.subtle.deriveKey({name:'HKDF',hash:'SHA-256',salt:encode.encode('soma-edit-audit-v1'),info:encode.encode(purpose)},base,type,false,usages);
    output.set(id,{
      cipher:await derive('receipt',{name:'AES-GCM',length:256},['encrypt','decrypt']),
      index:await derive('lookup',{name:'HMAC',hash:'SHA-256',length:256},['sign']),
    });
  }
  return {active,keys:output};
}

const associated=(id,keyId,tag)=>bytes(['soma-edit-audit-v1',id,keyId,tag]);
const lookup=async(key,table,id)=>b64(new Uint8Array(await crypto.subtle.sign('HMAC',key.index,bytes([table,id]))));

async function open(ring,row) {
  const key=ring?.keys.get(row.key_id);
  if (!key) throw unavailable();
  try {
    const data=await crypto.subtle.decrypt({name:'AES-GCM',iv:unb64(row.iv),additionalData:associated(row.id,row.key_id,row.row_tag)},key.cipher,unb64(row.ciphertext));
    return JSON.parse(decode.decode(data));
  } catch { throw unavailable(); }
}

const actors=new WeakMap();
async function credentialId(db,hash) {
  if (!db || !hash) throw unavailable();
  if (!authReady.has(db)) {
    await db.prepare('CREATE TABLE IF NOT EXISTS _edit_audit_credentials (hash TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE)').run();
    authReady.add(db);
  }
  // A hash keeps the id it was first given, so one isolate asks once per credential.
  if (!actors.has(db)) actors.set(db,new Map());
  if (actors.get(db).has(hash)) return actors.get(db).get(hash);
  const [,result]=await db.batch([
    db.prepare('INSERT OR IGNORE INTO _edit_audit_credentials(hash,id) VALUES (?,?)').bind(hash,crypto.randomUUID()),
    db.prepare('SELECT id FROM _edit_audit_credentials WHERE hash=?').bind(hash),
  ]);
  if (!result.results?.[0]?.id) throw unavailable();
  actors.get(db).set(hash,result.results[0].id);
  return result.results[0].id;
}

export async function editAuditWriter(env,tenant,{deferSchema=false}={}) {
  if (env?.EDIT_AUDIT_KEYS===undefined) return null;
  const ring=await keyring(env.EDIT_AUDIT_KEYS);
  if (!deferSchema && !dataReady.has(tenant.db)) {
    await tenant.db.batch(EDIT_AUDIT_SCHEMA.map(sql=>tenant.db.prepare(sql)));
    dataReady.add(tenant.db);
  }
  const actor=await credentialId(tenant.authDb,tenant.hash);
  const key=ring.keys.get(ring.active);
  const sealReceipt=async ({type,table,rowId,columns,updatedAt,...history})=>{
    const id=crypto.randomUUID();
    const rowTag=await lookup(key,table,rowId);
    const iv=crypto.getRandomValues(new Uint8Array(12));
    const receipt={id,type,table,rowId,columns,credentialId:actor,credentialLabel:tenant.admin ? 'Soma operator' : tenant.auditLabel,
      updatedAt,recordedAt:new Date().toISOString(),...history};
    const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:associated(id,ring.active,rowTag)},key.cipher,bytes(receipt));
    return {id,rowId,revision:updatedAt,keyId:ring.active,rowTag,iv:b64(iv),ciphertext:b64(new Uint8Array(ciphertext))};
  };
  const sealTransitions=async (table,transitions,input,type,operationId=null)=>{
    const changeset=type==='governed-changeset';
    const writable=new Map(input.map(row=>[row.id,Object.keys(row)]));
    const records=[];
    for (const {before,after,touched} of transitions) {
      const supplied=type==='sync-upload' || type==='governed-approval' || changeset ? touched : writable.get(after.id) ?? [];
      const columns=supplied.filter(col=>(!ignoredFields.has(col) || (type==='sync-upload' || type==='soft-delete' || changeset) && col==='deleted_at') &&
        (before ? !Object.is(before[col],after[col]) : after[col]!=null)).sort();
      if ((type==='patch' || type==='governed-approval' || changeset && before) && !columns.length) continue;
      records.push(await sealReceipt({type,table,rowId:after.id,columns,updatedAt:after.updated_at,
        ...(operationId ? {historyOperation:operationId} : {})}));
    }
    return records;
  };
  return {
    async sync(table,transitions,events) {
      const rows=await sealTransitions(table,transitions,[],'sync-upload');
      const history=[];
      for (const event of events) {
        const record=await sealReceipt({type:'history-import',table,rowId:event.row_id,columns:[event.col],
          historyEventId:event.id,updatedAt:event.updated_at});
        history.push({...record,eventId:event.id});
      }
      return {rows,history};
    },
    direct:async (db,table,transitions,input,type,operationId=null)=>{
      const records=await sealTransitions(table,transitions,input,type,operationId);
      // A governed preview binds the schema. Initialize only inside its checked commit.
      const setup=deferSchema && records.length ? EDIT_AUDIT_SCHEMA.map(sql=>db.prepare(sql)) : [];
      return [...setup,...records.map(r=>db.prepare(`INSERT INTO _governance_edit_audit(id,key_id,row_tag,iv,ciphertext)
        SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM ${qident(table)} WHERE id=? AND updated_at=?)`)
        .bind(r.id,r.keyId,r.rowTag,r.iv,r.ciphertext,r.rowId,r.revision))];
    },
  };
}

export async function readEditAudit(env,url) {
  const ring=await keyring(env.EDIT_AUDIT_KEYS);
  if (!ring) return Response.json({error:'edit audit unavailable'},{status:503});
  const cursor=url.searchParams.get('before');
  if (cursor!==null && (!/^[1-9][0-9]*$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))) return Response.json({error:'invalid cursor'},{status:400});
  const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'};
  if (!await hasReceipts(env.DB)) return Response.json({receipts:[],next:null},{headers});
  const statement=cursor===null
    ? env.DB.prepare('SELECT * FROM _governance_edit_audit ORDER BY seq DESC LIMIT 51')
    : env.DB.prepare('SELECT * FROM _governance_edit_audit WHERE seq<? ORDER BY seq DESC LIMIT 51').bind(Number(cursor));
  const {results}=await statement.all();
  const receipts=await Promise.all(results.slice(0,50).map(row=>open(ring,row)));
  return Response.json({receipts,next:results.length>50 ? String(results[49].seq) : null},{headers});
}

export async function purgeEditAudit(db,env,markers,hasHistory) {
  if (!await hasReceipts(db)) return [];
  const ring=await keyring(env?.EDIT_AUDIT_KEYS);
  if (!ring) throw unavailable();
  const versionIds=await db.prepare('SELECT DISTINCT key_id FROM _governance_edit_audit').all();
  if (versionIds.results.some(row=>!ring.keys.has(row.key_id))) throw unavailable();
  const ids=new Set(), historyChecks=[];
  for (const {tbl,row_id,col,purged_at} of markers) {
    for (const [keyId,key] of ring.keys) {
      const {results}=await db.prepare('SELECT * FROM _governance_edit_audit WHERE key_id=? AND row_tag=?').bind(keyId,await lookup(key,tbl,row_id)).all();
      for (const row of results) {
        const receipt=await open(ring,row);
        if (receipt.table!==tbl || receipt.rowId!==row_id ||
          (col!=null && !receipt.columns.includes(col))) continue;
        if (receipt.type==='history-import') {
          if (hasHistory) historyChecks.push({id:row.id,eventId:receipt.historyEventId,cutoff:purged_at});
          else ids.add(row.id);
        } else if (receipt.updatedAt<=purged_at) ids.add(row.id);
      }
    }
  }
  const statements=[];
  if (ids.size) statements.push(db.prepare('DELETE FROM _governance_edit_audit WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify([...ids])));
  // In the same purge batch, the original history event is deleted by its
  // creation time. Missing events may have been removed by an earlier purge.
  if (historyChecks.length) statements.push(db.prepare(`DELETE FROM _governance_edit_audit WHERE id IN (
    SELECT json_extract(candidate.value,'$.id') FROM json_each(?) candidate WHERE NOT EXISTS (
      SELECT 1 FROM history WHERE id=json_extract(candidate.value,'$.eventId')
        AND created_at>json_extract(candidate.value,'$.cutoff')
    )
  )`).bind(JSON.stringify(historyChecks)));
  return statements;
}
