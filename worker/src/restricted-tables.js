const canonical = name => typeof name === 'string' && /^[a-z][a-z0-9_]*$/.test(name);

export function restrictedTables(env, scopes) {
  if (env.RESTRICTED_TABLES === undefined || scopes.some(s => s === 'admin' || s === 'full')) return new Map();
  const value=JSON.parse(env.RESTRICTED_TABLES);
  if (!value || typeof value!=='object' || Array.isArray(value)) throw Error('invalid restricted tables');
  const tables=Object.entries(value);
  for (const [table,columns] of tables) {
    if (!canonical(table) || !Array.isArray(columns) || !columns.includes('id') || !columns.every(canonical)) {
      throw Error('invalid restricted tables');
    }
  }
  return new Map(tables.map(([table,columns])=>[table,new Set(columns)]));
}

export function restrictedColumns(tables,table) {
  return typeof table==='string' ? tables?.get(table.toLowerCase()) : undefined;
}

export function restrictedRead(tables,scopes,table,columns) {
  const allowed=restrictedColumns(tables,table);
  return !allowed || (table===table.toLowerCase() && Array.isArray(columns) && columns.length>0 &&
    ['id',...columns].every(column=>allowed.has(column) && scopes.includes(`tables:read:${table}:${column}`)));
}


// Treat identifier-shaped tokens conservatively, including quoted strings.
// SQLite can resolve a quoted token as a table name in a FROM clause.
export function mentionsRestricted(sql, tables) {
  const tokens = sql.match(/\/\*[\s\S]*?(?:\*\/|$)|--[^\r\n]*|"(?:[^"]|"")*"|'(?:[^']|'')*'|`(?:[^`]|``)*`|\[[^\]]*\]|[\w$\u0080-\uFFFF]+/g) ?? [];
  return tokens.some(token => {
    if (token.startsWith('--') || token.startsWith('/*')) return false;
    const quote = token[0];
    const name = '"\'`['.includes(quote)
      ? token.slice(1,-1).split(quote + quote).join(quote)
      : token;
    return tables.has(name.toLowerCase());
  });
}

const OBJECT = 'SELECT rowid AS at,type,name,sql FROM sqlite_master WHERE';
// D1 bills every schema object this scans, on each request of a limited credential.
const ALL_VIEWS = `${OBJECT} type='view' OR rowid=(SELECT max(rowid) FROM sqlite_master) ORDER BY rowid`;
const remembered = new WeakMap();
// The restricted tables plus every view over them. An isolate that has read all
// views re-reads just those by rowid, the last object, and any view added since (a
// new object takes a rowid past the last one). That read is never assumed: a
// difference, or a newer logged schema change, reads the whole list again. It also
// joins `view`'s guards, where an unrelated new table or index changes nothing.
export async function currentRestrictions(db, view, tables) {
  // A database without a schema log yet still compares its views.
  const read = async sql => {
    const [objects,log] = await db.batch([db.prepare(sql),db.prepare('SELECT max(id) AS id FROM _schema_log')])
      .catch(async () => [await db.prepare(sql).all()]);
    return {rows:objects.results,newest:log?.results[0].id};
  };
  let known = remembered.get(db);
  const now = known && await read(known.sql);
  if (!now || now.newest !== known.newest || JSON.stringify(now.rows) !== JSON.stringify(known.rows)) {
    const {rows,newest} = await read(ALL_VIEWS), last = rows.at(-1)?.at ?? 0;
    known = {rows,newest,sql:`${OBJECT} rowid IN (${rows.map(object => object.at).join(',')}) UNION ALL ${OBJECT} rowid>${last} AND type='view'`};
    remembered.set(db,known);
  }
  view.reads.set(JSON.stringify([known.sql,[]]),{sql:known.sql,args:[],rows:known.rows});
  return withRestrictedViews(tables,known.rows.filter(object => object.type === 'view'));
}

export function withRestrictedViews(tables, views) {
  const restricted = new Map(tables);
  let added;
  do {
    added = false;
    for (const {name,sql} of views) {
      const key = name.toLowerCase();
      if (!restricted.has(key) && mentionsRestricted(sql,restricted)) {
        // A view can combine columns or project computed values, so the
        // underlying table's column grants cannot authorize its output.
        restricted.set(key,new Set());
        added = true;
      }
    }
  } while (added);
  return restricted;
}
