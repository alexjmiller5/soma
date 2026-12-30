import type { Catalog, CatalogRevision } from './contract.generated.ts';
import type { SqlDriver } from './driver.ts';
import { qident, type Property, type Row } from './validate.ts';

export function decodeProperty(row: Row): Property {
  if(typeof row.col!=='string') throw new Error('catalog entry has no column name');
  const decoded={...row} as Property;
  for(const key of ['options','inputs'] as const) {
    const value=row[key];
    const parsed=typeof value==='string' ? JSON.parse(value) : value;
    if(parsed!=null&&!Array.isArray(parsed)) throw new Error(`invalid catalog ${key}`);
    Object.assign(decoded,{[key]:parsed??null});
  }
  return decoded;
}

/** Columns as their table saves them. One without a saved place comes last, newest at the end. */
const savedOrder=(a:Property,b:Property):number=>{
  const text=(x:unknown,y:unknown)=>String(x ?? '')<String(y ?? '') ? -1 : String(x ?? '')>String(y ?? '') ? 1 : 0;
  return text(a.tbl,b.tbl) || Number(a.sort==null)-Number(b.sort==null) || Number(a.sort ?? 0)-Number(b.sort ?? 0) || text((a as Row).created_at,(b as Row).created_at);
};

const ADDED_BY_TABLES=`SELECT m.name FROM main.sqlite_master AS m JOIN pragma_table_info(m.name) AS p
  WHERE m.type='table' AND m.sql LIKE '%added_by%' AND substr(m.name,1,1)!='_' AND p.name='added_by' ORDER BY m.name`;

/** tables limits the read to those tables' entries, properties and rules, for operations
 * that involve only them; the whole catalog is about a megabyte on a large estate. */
export async function readCatalog(db: SqlDriver, tables?: readonly string[]): Promise<Catalog> {
  const existing=new Set((await db.all("SELECT name FROM sqlite_master WHERE type='table'")).map(r=>r.name));
  const scope=tables===undefined ? [] : [JSON.stringify([...new Set(tables)])];
  const read=(table:string,key:string)=>existing.has(table) ? db.all(`SELECT * FROM ${qident(table)} WHERE deleted_at IS NULL${scope.length?` AND ${key} IN (SELECT value FROM json_each(?))`:''} ORDER BY id`,scope) : Promise.resolve([]);
  const properties=(await read('catalog_columns','tbl')).map(decodeProperty).sort(savedOrder);
  if(existing.has('catalog_history_dates') && existing.has('_core_date_sources') && existing.has('_core_date_events')){
    const ready=await db.all('SELECT tbl,col FROM _core_date_sources');
    for(const d of await read('catalog_history_dates','tbl')){
      if(!ready.some(s=>s.tbl===d.tbl && s.col===d.source_col) || properties.some(p=>p.tbl===d.tbl && p.col===d.col))continue;
      properties.push(decodeProperty({...d,type:'date_or_datetime',immutable:1,inputs:[d.source_col],
        derived_by:`history:cached:${d.transition}:${d.match_values}`}));
    }
  }
  // A cataloged view marked as extending a table lends it the view's own columns, joined by
  // id at read time (historySource). The table's stored and cataloged columns win a name clash.
  if(existing.has('catalog_tables') && (await db.all("SELECT 1 FROM pragma_table_info('catalog_tables') WHERE name='extends'")).length){
    const names=async(table:string)=>new Set((await db.all(`PRAGMA main.table_info(${qident(table)})`)).map(c=>c.name));
    const views=new Set((await db.all("SELECT name FROM sqlite_master WHERE type='view'")).map(r=>r.name));
    const lenders=await db.all(`SELECT * FROM catalog_tables WHERE deleted_at IS NULL AND extends IS NOT NULL${scope.length?' AND extends IN (SELECT value FROM json_each(?))':''} ORDER BY id`,scope);
    for(const lender of lenders){
      const view=String(lender.id), table=String(lender.extends);
      if(lender.deprecated || !views.has(view) || !existing.has(table))continue;
      const taken=await names(table), offered=await names(view);
      if(!offered.has('id'))continue;
      const own=(await db.all('SELECT * FROM catalog_columns WHERE deleted_at IS NULL AND tbl=? ORDER BY id',[view])).map(decodeProperty);
      for(const p of own){
        if(p.deprecated || !offered.has(p.col) || taken.has(p.col) || properties.some(q=>q.tbl===table && q.col===p.col))continue;
        properties.push({...p,id:`${table}.${p.col}`,tbl:table,immutable:1,derived_by:`view:${view}`});
      }
    }
  }
  // Every writer names itself in added_by on the rows it adds, so no table catalogs it.
  for(const {name} of await db.all(ADDED_BY_TABLES)){
    const tbl=String(name);
    if((tables===undefined || tables.includes(tbl)) && !properties.some(p=>p.tbl===tbl && p.col==='added_by'))
      properties.push({id:`${tbl}.added_by`,tbl,col:'added_by',label:'Added by',type:'text',immutable:1,source:'soma',source_ref:'added-by/v1',description:'The app or machine that added this row.'});
  }
  return {tables:await read('catalog_tables','id'), properties, rules:await read('catalog_rules','tbl')};
}

/** Changes whenever a catalog row is added, edited, retired, pulled or removed. Every soma
 * write moves updated_at (its timestamp trigger stamps raw edits too); the length of the whole
 * row also separates edits that keep it, such as two in one millisecond. Hosts compare it
 * before re-reading the whole catalog. */
export async function catalogRevision(db: SqlDriver): Promise<CatalogRevision> {
  const [row]=await db.all(`SELECT ${await catalogRevisionSQL(db)} AS rows`);
  return {revision:fingerprint(String(row!.rows))};
}

/** The SQL expression behind catalogRevision, so callers can compare it inside SQLite. */
export async function catalogRevisionSQL(db: SqlDriver): Promise<string> {
  const names=['catalog_tables','catalog_columns','catalog_rules','catalog_history_dates'];
  const columns=new Map<string,string[]>();
  for(const r of await db.all(`SELECT m.name AS tbl,p.name AS col FROM sqlite_master AS m JOIN pragma_table_info(m.name) AS p
    WHERE m.type='table' AND m.name IN ('${names.join("','")}')`)) columns.set(String(r.tbl),[...columns.get(String(r.tbl))??[],String(r.col)]);
  return names.map(table=>{
    const all=columns.get(table);
    if(!all)return "'-'";
    const row=`json_array(id,${all.includes('updated_at')?'updated_at':'NULL'},length(json_array(${all.map(qident).join(',')})))`;
    return `(SELECT ifnull(group_concat(r,''),'') FROM (SELECT ${row} AS r FROM ${qident(table)} ORDER BY id))`;
  }).join("||'|'||")+`||'|'||(SELECT ifnull(group_concat(name),'') FROM (${ADDED_BY_TABLES}))`;
}

/** 64-bit FNV-1a style digest for cache keys; never a security boundary. */
export function fingerprint(text: string): string {
  let a=0x811c9dc5,b=0x01000193;
  for(let i=0;i<text.length;i++){const c=text.charCodeAt(i);a=Math.imul(a^c,0x01000193)>>>0;b=Math.imul(b^c,0x5bd1e995)>>>0;}
  return a.toString(16).padStart(8,'0')+b.toString(16).padStart(8,'0');
}
