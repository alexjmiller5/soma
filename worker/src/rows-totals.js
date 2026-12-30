import {compileView} from '../../core/src/view.ts';
import {readCatalog} from '../../core/src/catalog.ts';
import {qident} from '../../core/src/validate.ts';
import {broadTableAccess} from './scopes.js';

const reply=(data,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'no-store'}});
const GROUPS=50000;

// Every row of a view, added up into one row per combination of the `by` columns. A device
// that holds part of a table cannot do this itself. `hours` names the timed columns to cut
// to the hour (in the stored zone), which is as fine as a chart of days needs.
export async function rowsTotals(request,tenant,restricted=new Map()){
 if(request.method!=='POST')return reply({error:'method not allowed'},405);
 // The view may read lent columns and nested filters, so only a whole-estate reader may ask.
 if(!broadTableAccess(tenant.scopes,'read')||restricted.size)return reply({error:'insufficient scope'},403);
 let body;
 try{
  body=await request.json();
  const {view,by,hours=[],sum,...rest}=body;
  if(Object.keys(rest).length||typeof view?.table!=='string'||/^(?:_|sqlite_)/i.test(view.table)||view.search
   ||!Array.isArray(by)||!by.length||by.length>4||new Set(by).size!==by.length||!by.every(c=>typeof c==='string')
   ||!Array.isArray(hours)||!hours.every(c=>by.includes(c))||(sum!==undefined&&(typeof sum!=='string'||by.includes(sum))))throw Error();
 }catch{return reply({error:'invalid totals request'},400);}
 const {view,by,hours=[],sum}=body;
 let query;
 try{
  const driver={all:async(sql,params=[])=>(await tenant.db.prepare(sql).bind(...params).all()).results};
  const {properties}=await readCatalog(driver,[view.table]);
  const rows=Number.MAX_SAFE_INTEGER;
  query=compileView({table:view.table,filters:view.filters,groups:view.groups,calendar:view.calendar,
   columns:[...by,...(sum?[sum]:[])],limit:rows},properties,rows);
 }catch(error){return reply({error:`invalid view: ${error.message}`},400);}
 const key=c=>hours.includes(c)?`CASE WHEN length(${qident(c)})>13 AND substr(${qident(c)},-1)='Z' THEN substr(${qident(c)},1,13)||':00:00.000Z' ELSE ${qident(c)} END AS ${qident(c)}`:qident(c);
 const sql=`SELECT ${by.map(key).join(',')},count(*) AS "_rows"${sum?`,sum(${qident(sum)}) AS "_sum",count(${qident(sum)}) AS "_values"`:''} FROM (${query.sql}) GROUP BY ${by.map((_,i)=>i+1).join(',')} LIMIT ${GROUPS+1}`;
 const {results}=await tenant.db.prepare(sql).bind(...query.params).all();
 return results.length>GROUPS?reply({error:'too many groups'},413):reply({rows:results});
}
