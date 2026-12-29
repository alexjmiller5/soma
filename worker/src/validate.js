// Hub-side validation: the pure row validator lives in soma-core (shared with
// every UI client); this module adds what needs D1 - resolving stored rows,
// refs and options before calling it, and the provenance hashes.
import { allowed, asList, ident, qident, same, tableDeleted, validEditTimestamp, validateRow } from "../../core/src/validate.ts";

import {assertPublicSql} from './governance-isolation.js';

export { allowed, ident, qident, validEditTimestamp, validateRow };

// provenance is engine-created but validated like a user table: clients write edges into it.
const ENGINE_TABLES = new Set(["catalog_tables", "catalog_properties", "catalog_rules", "catalog_log", "history"]);

export async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const TABLE_EXISTS = "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?";
const PUSH_TABLES = "SELECT name FROM sqlite_master WHERE type='table' AND name IN (?,'catalog_properties','catalog_tables')";
const PROPERTIES = "SELECT * FROM catalog_properties WHERE deleted_at IS NULL AND tbl = ? ORDER BY sort, col";
const CATALOG_TABLE = 'SELECT * FROM catalog_tables WHERE id=? AND deleted_at IS NULL';
// Every table and trigger a write can meet, read once per attempt.
export const SCHEMA = "SELECT name, sql, type FROM sqlite_master WHERE type IN ('table','trigger') AND name NOT LIKE '_cf_%' AND name NOT GLOB '_life_write_*' ORDER BY name";
const storedRows = (table, chunk) => `SELECT * FROM ${qident(table)} WHERE id IN (${chunk.map(() => "?").join(", ")})`;
// A guarded read, so one answer serves validation, history and the commit plan.
export const TABLE_INFO = 'SELECT * FROM pragma_table_info(?) ORDER BY cid';

// What validatePush will read, as checkedReads.prefetch items: schema reads
// first (they cannot fail), then the rows and catalog of the tables `names` holds.
// An update also asks propertiesFor on its own, before validation.
export const pushSchemaReads = (table, insertOnly) => [
  [PUSH_TABLES, [table], false], [TABLE_INFO, [table], false],
  ...(insertOnly ? [] : [[TABLE_EXISTS, ['catalog_properties'], true]]),
];
export function pushRowReads(table, names, ids) {
  const list = [];
  if (names.has(table)) for (let i = 0; i < ids.length; i += 90) list.push([storedRows(table, ids.slice(i, i + 90)), ids.slice(i, i + 90), false]);
  if (ENGINE_TABLES.has(table)) return list;
  if (names.has('catalog_properties')) list.push([PROPERTIES, [table], false]);
  if (names.has('catalog_tables')) list.push([CATALOG_TABLE, [table], true]);
  return list;
}

// What propertiesFor will read for these tables, as checkedReads.prefetch items.
export const propertyReads = (tables) => tables.filter((t) => !ENGINE_TABLES.has(t)).map((t) => [PROPERTIES, [t], false]);
// Option lists read only from the schema or the property catalog, which no row
// write changes, so the guarded read before a batch holds for all its rows. One
// plain SELECT: any other table, subquery, join or comment is judged per row.
export const catalogOptions = (sql) => /^\s*SELECT\s+(?:DISTINCT\s+)?\w+\s+FROM\s+(?:sqlite_master|catalog_properties)(?:\s+WHERE\s(?:(?!--|\/\*|\b(?:SELECT|FROM|JOIN|UNION|INTERSECT|EXCEPT)\b|\bIN\b(?!\s*\())[^])*)?$/i.test(sql);
const REF_TARGET = "SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name=?";
const liveRefs = (p) => `SELECT value AS id FROM json_each(?) AS j WHERE ${liveRef(p.ref_table, 'j.value')}`;

async function tableExists(db, name) {
  return !!(await db.prepare(TABLE_EXISTS).bind(name).first());
}

// Is `x` a live row of a reference target: a table, or a view with an `id`
// column? A view may have no `deleted_at`; the name then resolves to the outer
// NULL, so every row the view returns is live. A target without `id` is an error.
export const liveRef = (table, x) => `EXISTS (SELECT 1 FROM (SELECT NULL AS deleted_at) WHERE EXISTS (
  SELECT 1 FROM ${qident(table)} WHERE ${qident(table)}.id=${x} AND deleted_at IS NULL))`;

// The stored rows a push names, read as pushRowReads lists them. One read for
// the whole push (D1 caps bind params at ~100), not one per row.
export async function storedById(db, table, rows) {
  const stored = new Map(), ids = [...new Set(rows.map((r) => r.id))];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const { results } = await db.prepare(storedRows(table, chunk)).bind(...chunk).all();
    for (const r of results ?? []) stored.set(r.id, r);
  }
  return stored;
}

// The reference targets and option lists validatePush reads for these rows.
const refsOf = (props, rows) => props.filter((p) => (p.type === "ref" || p.type === "multi_ref") && p.ref_table).map((p) => {
  const ids = new Set();
  for (const r of rows) for (const x of asList(r[p.col]) ?? [r[p.col]]) if (x != null) ids.add(x);
  return { p, ids: JSON.stringify([...ids]), any: ids.size > 0 };
});
export const dependencyReads = (props, rows) => [
  ...refsOf(props, rows).flatMap(({ p, ids, any }) => [[REF_TARGET, [p.ref_table], true], ...(any ? [[liveRefs(p), [ids], false]] : [])]),
  ...props.filter((p) => p.options_sql).map((p) => [p.options_sql, [], false]),
];

export async function propertiesFor(db, table, cataloged = null) {
  if (ENGINE_TABLES.has(table) || !(cataloged ?? await tableExists(db, "catalog_properties"))) return [];
  const { results } = await db
    .prepare(PROPERTIES)
    .bind(table).all();
  for(const p of results ?? [])for(const field of ['options_sql','ref_table','default_value'])assertPublicSql(p[field]);
  return (results ?? []).map((p) => ({
    ...p,
    options: p.options ? JSON.parse(p.options) : null,
    inputs: p.inputs ? JSON.parse(p.inputs) : [],
  }));
}

// How a cell is rendered for hashing, typed by the catalog and identical for a
// stored column and a bound value (src/soma/catalog.py `canonical_text` mirrors
// it). D1 binds every JS number as a REAL, so a stored INTEGER 1999 read back
// and rebound arrives as 1999.0: a `number` is always REAL text (4 -> "4.0"),
// every other type renders an integral REAL as an integer ("1999"). This is why
// a derivation's inputs must themselves be cataloged columns.
export function canonicalSql(expr, type) {
  if (type === "number") return `CAST(CAST(${expr} AS REAL) AS TEXT)`;
  return `CASE WHEN typeof(${expr}) = 'real' AND ${expr} = CAST(${expr} AS INTEGER) THEN CAST(CAST(${expr} AS INTEGER) AS TEXT) ELSE CAST(${expr} AS TEXT) END`;
}

// Proofs hubs wrote before the typed rendering hashed every bound number as
// REAL text ("1999.0"), and external writers matched that. Readers accept both
// forms, so existing proofs stay fresh without re-fetching their providers.
export function legacySql(expr, type) {
  if (type === "number") return canonicalSql(expr, type);
  return `CASE WHEN typeof(${expr}) IN ('integer', 'real') THEN CAST(CAST(${expr} AS REAL) AS TEXT) ELSE CAST(${expr} AS TEXT) END`;
}

// The hashes provenance is made of, in ONE statement: the inputs and each of
// `cols`' values, each as [canonical, legacy]. `typeOf` is a {col: type}
// object from the catalog.
export async function proofHashes(db, typeOf, inputs, row, cols = []) {
  const cells = [...inputs, ...cols];
  const arg = (i) => `a${i}`;
  const array = (render) => `json_array(${inputs.map((c, i) => render(arg(i), typeOf[c])).join(", ") || "NULL"})`;
  const value = (render, c, i) => `coalesce(${render(arg(inputs.length + i), typeOf[c])}, '')`;
  const source = cells.length ? `(SELECT ${cells.map((_, i) => `? AS ${arg(i)}`).join(", ")})` : "(SELECT 1)";
  const sql = [array(canonicalSql), array(legacySql), ...cols.flatMap((c, i) => [value(canonicalSql, c, i), value(legacySql, c, i)])];
  const texts = await db.prepare(`SELECT ${sql.map((s, i) => `${s} AS h${i}`).join(", ")} FROM ${source}`)
    .bind(...cells.map((c) => row[c] ?? null)).first();
  const hashes = await Promise.all(sql.map((_, i) => sha256hex(texts[`h${i}`])));
  return { inputs: hashes.slice(0, 2), values: Object.fromEntries(cols.map((c, i) => [c, hashes.slice(2 + 2 * i, 4 + 2 * i)])) };
}


// The caller as added_by names it on a row that brings no name.
export const writerName = (tenant) => tenant?.auditLabel ?? tenant?.name ?? null;

// Pre-resolve every lookup the pure validator needs (D1 is async), then validate.
export async function validatePush(db, table, rows, storageDb = null, insertOnly = false, writer = null) {
  // One schema read answers all three questions below.
  const names = new Set((await db.prepare(PUSH_TABLES)
    .bind(table).all()).results?.map((r) => r.name));
  const exists = names.has(table);
  // One read for the whole push (D1 caps bind params at ~100), not one per row:
  // a push of 500 rows must not cost 500 round trips.
  const stored = exists ? await storedById(db, table, rows) : new Map();

  const existing = [], rejected = [];
  if (insertOnly) {
    rows = rows.filter(row => {
      if (stored.has(row.id)) { existing.push(row.id); return false; }
      if (validEditTimestamp(row.updated_at)) return true;
      rejected.push({id:row.id,col:'updated_at',rule:row.updated_at == null ? 'required' : 'type',
        message:'updated_at must be a valid UTC millisecond timestamp.'});
      return false;
    });
    // Ignored content must not reach catalog lookups, validation or defaults.
    if (!rows.length) return {accepted:[],rejected,existing,expected:[],transitions:[],props:[]};
  }
  const props = await propertiesFor(db, table, names.has("catalog_properties"));
  // Read as scopes.js reads it, so a scoped write shares the guarded read.
  const deleted = !ENGINE_TABLES.has(table) && names.has("catalog_tables")
    && (await db.prepare(CATALOG_TABLE).bind(table).first());
  const typeOf = Object.fromEntries(props.map((p) => [p.col, p.type]));
  const derivedCols = new Set(props.filter((p) => p.derived_by).map((p) => p.col));

  const refSet = new Set();
  const refs = refsOf(props, rows);
  // One round trip for every target and option list; a failing one is read alone below.
  await db.prefetch?.(dependencyReads(props, rows));
  for (const { p, ids, any } of refs) {
    if (!(await db.prepare(REF_TARGET).bind(p.ref_table).first())) continue;
    if (any) {
      const { results } = await db.prepare(liveRefs(p)).bind(ids).all();
      for (const hit of results ?? []) refSet.add(`${p.ref_table}:${hit.id}`);
    }
  }
  const extra = {};
  for (const p of props.filter((p) => p.options_sql)) {
    const { results } = await db.prepare(p.options_sql).all();
    extra[p.col] = (results ?? []).map((r) => Object.values(r)[0]);
    p.optionColumn = results?.length ? Object.keys(results[0])[0] : null;
  }

  // Resolve INSERT defaults once, then explicitly store the approved values.
  // Re-evaluating a clock/random default in a read guard would self-conflict.
  let schema = [];
  const defaults = new Map();
  if (storageDb) {
    schema = (await db.prepare(TABLE_INFO).bind(table).all()).results;
    const fresh = [...new Set(rows.filter(r=>!stored.has(r.id)).map(r=>r.id))];
    if (fresh.length) {
      const fields = schema.filter(c=>c.dflt_value != null && !['id','updated_at','hub_at'].includes(c.name));
      const {results} = await storageDb.prepare(`SELECT value AS id${fields.map(c=>`, (${c.dflt_value}) AS ${qident(c.name)}`).join('')} FROM json_each(?)`)
        .bind(JSON.stringify(fresh)).all();
      for (const r of results) defaults.set(r.id, Object.fromEntries(schema.map(c=>[c.name,r[c.name] ?? null])));
    }
  }
  // A cataloged added_by is the user's own column.
  const named = schema.some(c=>c.name === 'added_by') && !props.some(p=>p.col === 'added_by');
  const accepted = [], expected = [], transitions = [];
  for (let row of rows) {
    // A push carries only the columns it writes. Required (and the derived
    // provenance check below) judge the row as it will BE - stored columns
    // plus this write - so a partial update need not echo the whole row.
    const before = stored.get(row.id) ?? null;
    if (before && row.updated_at <= before.updated_at) {
      accepted.push(row);
      continue;
    }
    // A write stamped before the delete is still owed to the hub.
    if (deleted?.deprecated && !(row.updated_at <= deleted.updated_at)) {
      rejected.push({ id: row.id, ...tableDeleted(table), col: null });
      continue;
    }
    if (storageDb) row = storageRow(schema, before ? row : {...defaults.get(row.id), ...row});
    // Who added a row is settled when it arrives; an older replica may echo a blank later.
    if (named && before) delete row.added_by;
    else if (named) row.added_by ??= writer;
    const merged = before ? { ...before, ...row } : row;
    const approve = () => {
      accepted.push(row); stored.set(row.id, merged); expected.push(merged);
      transitions.push({before, after:merged, touched:Object.keys(row)});
    };
    if (merged.deleted_at) {
      approve();
      continue;
    }
    const viol = validateRow(storageDb ? props.map(p=>p.options_sql ? {...p,options:null,options_sql:null} : p) : props, before, merged, {
      inDerive: derivedCols,
      refOk: storageDb ? null : (t, id) => refSet.has(`${t}:${id}`),
      extraOptions: (p) => extra[p.col] ?? [],
      touched: before ? new Set(Object.keys(row)) : null,
    });
    for (const p of props.filter((p) => p.derived_by)) {
      const changed = before == null ? merged[p.col] != null : !same(merged[p.col], before[p.col]);
      if (!changed) continue;
      const prov = await db.prepare("SELECT inputs_hash, value_hash FROM provenance WHERE id = ? AND deleted_at IS NULL")
        .bind(`${table}:${row.id}:${p.col}`).first();
      const hashes = prov && await proofHashes(db, typeOf, p.inputs, merged, [p.col]);
      const ok = prov && hashes.inputs.includes(prov.inputs_hash) && hashes.values[p.col].includes(prov.value_hash);
      if (!ok) {
        viol.push({ col: p.col, rule: "provenance", message: `${p.col} changed without a matching provenance record.` });
      }
    }
    if (viol.length) rejected.push(...viol.map((v) => ({ id: row.id, ...v })));
    else approve();
  }
  for (const p of props.filter((p) => p.type === "select" && p.options_sql && catalogOptions(p.options_sql))) {
    const values = [...new Set(expected.map((r) => r[p.col]).filter((v) => v != null && v !== ""))];
    const allowed = [...extra[p.col], ...(p.options ?? []).map((o) => o.v)];
    if ([...values, ...allowed].every((v) => typeof v === "string")) p.permitted = allowed.length ? values.filter((v) => allowed.includes(v)) : values;
  }
  return { accepted, rejected, expected, transitions, props, existing };
}

export const literal = (v) => v == null ? "NULL" : "'" + String(v).replaceAll("'", "''") + "'";

// SQLite column affinity, applied before validation and approval comparison.
// Non-numeric text in a numeric column remains text (CAST alone would turn it 0).
export function storageRow(schema, row) {
  const out = {...row};
  for (const c of schema) {
    let v = out[c.name];
    if (v == null || typeof v === 'object' || typeof v === 'boolean') continue;
    const type = c.type.toUpperCase();
    if (/INT/.test(type)) {
      if(typeof v==='string' && /^-?(0|[1-9][0-9]*)$/.test(v) && v.length<=20
        && BigInt(v)>=-9223372036854775808n && BigInt(v)<=9223372036854775807n
        && !Number.isSafeInteger(Number(v))) continue;
      if (typeof v === 'string' && /^[\t\n\r ]*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[\t\n\r ]*$/.test(v)) v = Number(v);
    } else if (/CHAR|CLOB|TEXT/.test(type)) v = String(v);
    else if (type && !/BLOB/.test(type) && typeof v === 'string' && /^[\t\n\r ]*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?[\t\n\r ]*$/.test(v)) v = Number(v);
    out[c.name] = v;
  }
  return out;
}
