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
