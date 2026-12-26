import { qident, type Property } from './validate.ts';

// Values are parameters, never SQL from the catalog. Only the source cell
// of this same record can contribute a transition.
export function historySource(table:string, props:Map<string,Property>, used: Set<string> | undefined, bind:(value:string)=>string) {
  const expressions:string[]=[];
  // A column lent by a view that extends this table (readCatalog): one join per view, by id.
  const lenders=new Map<string,string>();
  for (const p of props.values()) {
    if ((used && !used.has(p.col)) || p.deprecated) continue;
    if (p.derived_by?.startsWith('view:')) {
      const view=p.derived_by.slice(5);
      if (!lenders.has(view)) lenders.set(view,qident(`_lender_${lenders.size}`));
      expressions.push(`${lenders.get(view)}.${qident(p.col)} AS ${qident(p.col)}`);
      continue;
    }
    if (!p.derived_by?.startsWith('history:')) continue;
    const match=/^history:(?:cached:)?(entered|left):(.+)$/.exec(p.derived_by);
    const source=p.inputs?.[0];
    const input=source && props.get(source);
    if (!match || !source || !input || input.derived_by || input.deprecated || p.inputs?.length!==1 ||
        p.type!=='date_or_datetime' || p.required || p.default_value!=null ||
        !['bool','select','text'].includes(input.type??'') ||
        ['id','created_at','updated_at','deleted_at','hub_at'].includes(p.col))
      throw Error('Invalid history date property');
    const values:unknown=JSON.parse(match[2]!);
    if (!Array.isArray(values) || !values.length || values.length>100 ||
        values.some(v=>typeof v!=='string'||!v.length||v.length>512))
      throw Error('Invalid history date values');
    const list=()=>values.map(bind).join(',');
    const inside=(col:string)=>`COALESCE(CAST(${col} AS TEXT) IN (${list()}),0)`;
    const entered=match[1]==='entered';
    const current=`base.${qident(source)}`;
    const active=`${current} IS NOT NULL AND ${entered?'':'NOT '}${inside(current)}`;
    const events=p.derived_by.startsWith('history:cached:')
      ? '(SELECT tbl,row_id,col,old,new,created_at,deleted_at FROM main._core_date_events UNION ALL SELECT tbl,row_id,col,old,new,created_at,deleted_at FROM main.history WHERE hub_at IS NULL AND NOT EXISTS (SELECT 1 FROM main._core_date_events e WHERE e.id=history.id))'
      : 'main.history';
    const scope=`h.tbl=${bind(table)} AND h.row_id=base.id AND h.col=${bind(source)} AND h.deleted_at IS NULL`;
    const change=entered ? `NOT ${inside('h.old')} AND ${inside('h.new')}`
      : `${inside('h.old')} AND h.new IS NOT NULL AND NOT ${inside('h.new')}`;
    expressions.push(`CASE WHEN ${active} THEN (SELECT MAX(h.created_at) FROM ${events} h WHERE ${scope} AND ${change}) END AS ${qident(p.col)}`);
  }
  const joins=[...lenders].map(([view,alias])=>` LEFT JOIN main.${qident(view)} AS ${alias} ON ${alias}."id"=base."id"`).join('');
  return expressions.length ? `(SELECT base.*, ${expressions.join(', ')} FROM main.${qident(table)} AS base${joins})` : qident(table);
}
