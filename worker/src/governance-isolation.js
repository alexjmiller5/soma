// Generic data credentials may edit rows/schema, but cannot manufacture user
// approval or erase original-operation exclusion keys through another route.
import {CONTINUITY_COLUMN_NAMES,continuitySchemas,continuityTables,trustedContinuityTrigger} from './governance-continuity.js';
import {ScopeDenied} from './scopes.js';
import {trustedEvidenceTrigger,EVIDENCE_DDL} from './governance-evidence.js';
import {PROPOSAL_DDL} from './governance-proposals.js';
import {RECEIPTS_DDL} from './governance-store.js';
import {CHANGESET_DDL} from './changeset-store.js';
import {EDIT_AUDIT_SCHEMA} from './edit-audit.js';
export const ROW_DELETE_RECEIPTS_DDL = `CREATE TABLE IF NOT EXISTS _governance_row_deletes (
  receipt_key TEXT PRIMARY KEY, request_hash TEXT NOT NULL, updated_at TEXT NOT NULL, hub_at TEXT NOT NULL
)`;
const reserved=value=>typeof value==='string' && /_governance_/i.test(value);
const deny=()=>{throw new ScopeDenied('insufficient scope');};
const normalized=sql=>sql.replace(/IF NOT EXISTS /g,'').replace(/\s+/g,' ').trim();
export function assertPublicSql(value){if(reserved(value))deny();}
export function assertGenericBody(body){
  if(reserved(body?.table) || /^sqlite_/i.test(body?.table ?? ''))deny();
  if(typeof body?.table==='string' && body.table.toLowerCase()==='purges' && ((body.rows ?? []).some(row=>reserved(row.tbl)) || reserved(body.values?.tbl)))deny();
  if(/^catalog_/i.test(body?.table ?? '')){
    for(const row of body.rows ?? [])
      for(const key of ['sql','options_sql','default_value','ref_table','derived_by'])if(reserved(row[key]))deny();
    for(const key of ['sql','options_sql','default_value','ref_table','derived_by'])if(reserved(body.values?.[key]))deny();
  }
}
export function assertGenericDDL(ddl){
  // Schema replay accepts DDL only. Checking the entire statement also covers
  // quoted identifiers, trigger bodies, virtual-table content and later SQL.
  // Reject reserved text conservatively, including inside SQL string literals.
  if(typeof ddl!=='string' || reserved(ddl) || /\bsqlite_(?:master|schema|temp_master|temp_schema)\b/i.test(ddl))deny();
  const stripped=ddl.replace(/\/\*[\s\S]*?\*\//g,' ').replace(/--[^\r\n]*/g,' ').trim();
  if(!/^(?:CREATE\s+(?:(?:UNIQUE|VIRTUAL)\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\b|ALTER\s+TABLE\b|DROP\s+(?:TABLE|INDEX|VIEW|TRIGGER)\b)/i.test(stripped))deny();
}
export async function assertGenericState(view){
  const {results:objects}=await view.prepare(OBJECTS).all();
  checkObjects(objects,await continuitySchemas(view));
  for(const [table,columns] of CATALOG_SQL){
    if(!objects.some(o=>o.type==='table' && o.name===table))continue;
    const {results:schema}=await view.prepare('SELECT name FROM pragma_table_info(?)').bind(table).all();
    const selected=columns.filter(c=>schema.some(s=>s.name===c));
    if(!selected.length)continue;
    const {results}=await view.prepare(`SELECT ${selected.join(',')} FROM ${table}`).all();
    if(results.some(row=>Object.values(row).some(reserved)))deny();
  }
}
// The same check in two batched round trips, for the generic routes that run it
// on every request (each page of a replica download). Callers that capture reads
// for a later write guard use assertGenericState.
// Returns what it verified: `objects`, the exact schema, and `stamp`, the
// cheap SCHEMA_STAMP fingerprint of it, read in the same round trip.
// The catalog statements this database's last audit asked for. Sent with the
// schema reads they make the audit one round trip; their answers count only
// when this audit's own schema asks for exactly those statements.
const lastCatalog=new WeakMap();
// The schema a database's last passing object check read. The check is a pure
// function of it and costs tens of milliseconds of CPU on a large estate,
// which every write would otherwise pay again.
const lastChecked=new WeakMap();
let checks=0;
export const checkedObjects=()=>checks;
export async function assertGenericStateBatched(db){
  const head=[OBJECTS,CONTINUITY_COLUMN_NAMES,SCHEMA_STAMP];
  let guess=lastCatalog.get(db) ?? [],out;
  try{out=await db.batch([...head,...guess].map(sql=>db.prepare(sql)));}
  catch(e){if(!guess.length)throw e;guess=[];out=await db.batch(head.map(sql=>db.prepare(sql)));} // a catalog table or column has gone
  const [{results:objects},{results:columns},{results:[stamp]},...guessed]=out;
  const read=JSON.stringify(objects),key=read+'\n'+JSON.stringify(columns);
  if(lastChecked.get(db)!==key){
    checks++;
    checkObjects(objects,continuityTables(columns));
    lastChecked.set(db,key);
  }
  const catalog=CATALOG_SQL.map(([table,checked])=>[table,checked.filter(c=>columns.some(r=>r.tbl===table && r.col===c))])
    .filter(([table,selected])=>selected.length && objects.some(o=>o.type==='table' && o.name===table))
    .map(([table,selected])=>`SELECT ${selected.join(',')} FROM ${table}`);
  if(catalog.length){
    const contents=catalog.join('\n')===guess.join('\n') ? guessed : await db.batch(catalog.map(sql=>db.prepare(sql)));
    if(contents.some(({results})=>results.some(row=>Object.values(row).some(reserved))))deny();
  }
  lastCatalog.set(db,catalog);
  return {objects:read,stamp:stampKey(stamp)};
}
// One row: any added, dropped or resized schema object moves it.
// ponytail: a rewrite that keeps both the object count and the total SQL length
// passes a stamp check; only the exact audit (every write) sees it.
const SCHEMA_STAMP="SELECT count(*) AS n,total(length(sql)) AS l FROM sqlite_master WHERE sql IS NOT NULL";
const stampKey=row=>`${row?.n}:${row?.l}`;
export const schemaStamp=async db=>stampKey(await db.prepare(SCHEMA_STAMP).first());
const OBJECTS="SELECT name,type,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name";
const CATALOG_SQL=[['catalog_properties',['options_sql','default_value','ref_table','derived_by']],['catalog_rules',['sql']]];
function checkObjects(objects,schemas){
  for(const object of objects){
    if(!reserved(object.sql))continue;
    if([...EVIDENCE_DDL,...PROPOSAL_DDL,...CHANGESET_DDL,...EDIT_AUDIT_SCHEMA,RECEIPTS_DDL,ROW_DELETE_RECEIPTS_DDL].some(sql=>normalized(sql)===normalized(object.sql)))continue;
    if(trustedEvidenceTrigger(object) || trustedContinuityTrigger(object,schemas.get(object.tbl_name) ?? []))continue;
    deny();
  }
}
