import type { SqlDriver } from './driver.ts';
import { qident, validEditTimestamp, type Row } from './validate.ts';

// Separate cursors keep a partial replica from certifying or pushing full history.
// Publish all pages of each source together. A failed walk retries from its old mark.
export async function syncDateEvents(db:SqlDriver,post:(route:string,body:Row)=>Promise<any>,tables:string[],mark:string,newest:string,count:unknown) {
  await db.run('CREATE TABLE IF NOT EXISTS _core_date_sources(tbl TEXT,col TEXT,pull TEXT,n INTEGER,PRIMARY KEY(tbl,col))');
  await db.run('CREATE TABLE IF NOT EXISTS _core_date_events(id TEXT PRIMARY KEY,tbl TEXT,row_id TEXT,col TEXT,old TEXT,new TEXT,created_at TEXT,deleted_at TEXT)');
  await db.run('CREATE INDEX IF NOT EXISTS _core_date_lookup ON _core_date_events(tbl,col,row_id)');
  const sources=await db.all(`SELECT DISTINCT d.tbl,d.source_col AS col FROM catalog_history_dates d
    JOIN catalog_properties p ON p.tbl=d.tbl AND p.col=d.source_col
    WHERE d.deleted_at IS NULL AND p.deleted_at IS NULL AND p.type IN ('bool','select','text')`);
  const active=sources.filter(s=>tables.includes(String(s.tbl)));
  for(const old of await db.all('SELECT tbl,col FROM _core_date_sources')) {
    if(active.some(s=>s.tbl===old.tbl && s.col===old.col))continue;
    await db.transaction(async()=>{
      for(const table of ['_core_date_sources','_core_date_events'])
        await db.run(`DELETE FROM ${table} WHERE tbl=? AND col=?`,[String(old.tbl),String(old.col)]);
    });
  }
  for(const source of active){
    const tbl=String(source.tbl),col=String(source.col);
    qident(tbl);qident(col);
    const [prior]=await db.all('SELECT pull,n FROM _core_date_sources WHERE tbl=? AND col=?',[tbl,col]);
    const since=String(prior?.pull??'');
    if(since && (newest<since || (newest===since && Number.isSafeInteger(count) && prior?.n===count)))continue;
    const columns=['id','tbl','row_id','col','old','new','created_at','deleted_at'];
    const pages:string[]=[];
    let after:string|undefined;
    do {
      const page=await post('/v1/rows/pull',{table:'history',where:{tbl,col},columns,since,limit:200,...(after?{after}:{})});
      if(!Array.isArray(page.rows)||page.rows.some((r:Row)=>r?.tbl!==tbl||r.col!==col||
        typeof r.id!=='string'||typeof r.row_id!=='string'||!validEditTimestamp(r.created_at))||
        (page.next_cursor!=null && (typeof page.next_cursor!=='string'||page.next_cursor<=(after??'')||!page.rows.length)))
        throw Error('Invalid date history response');
      if(page.rows.length)pages.push(JSON.stringify(page.rows));
      after=page.next_cursor;
    }while(after);
    await db.transaction(async()=>{
      for(const json of pages)await db.run(`INSERT OR REPLACE INTO _core_date_events
        SELECT ${columns.map(c=>"json_extract(value,'$."+c+"')").join(',')} FROM json_each(?)`,[json]);
      await db.run('INSERT OR REPLACE INTO _core_date_sources VALUES (?,?,?,?)',[tbl,col,mark,Number.isSafeInteger(count)?Number(count):null]);
    });
  }
}
