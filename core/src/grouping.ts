import type { GroupedRows, GroupedRowsArgs, GroupKey, GroupLevel, GroupTotal, TableGrouping, ViewGroup } from './contract.generated.ts';
import { readCatalog } from './catalog.ts';
import type { SqlDriver, Value } from './driver.ts';
import { openSearchIndex } from './search.ts';
import { qident, type Property } from './validate.ts';
import { compileGroups, displayName } from './view.ts';

const DATES = ['date', 'datetime', 'date_or_datetime'], NUMBERS = ['number', 'int'];
const SYSTEM_DATES = new Set(['created_at', 'updated_at']);
/** A list keeps this many distinct values; the result counts the rest. */
const LIST_VALUES = 200;

// Own SQL is one expression over the row. Only listed words and functions pass, so it
// cannot start a query, name another table or change anything, on any host.
const WORDS = new Set(`and as asc between binary blob case cast collate current_date current_time current_timestamp desc distinct
  else end escape false filter glob in integer is isnull like nocase not notnull null numeric or order by real rtrim text then true when where`.split(/\s+/));
const FUNCTIONS = new Set(`abs avg ceil ceiling char coalesce concat concat_ws count date datetime exp floor format glob group_concat hex ifnull iif instr
  json json_array json_array_length json_extract json_group_array json_group_object json_object json_type json_valid julianday length like ln log log10 log2
  lower ltrim max min mod nullif pow power printf quote replace round rtrim sign sqrt string_agg strftime substr substring sum time timediff total trim trunc
  typeof unicode unixepoch upper`.split(/\s+/));

/** Check one SQL expression and name the columns it reads. */
export function groupingExpression(sql: unknown, columns: ReadonlySet<string>): string[] {
  if (typeof sql !== 'string' || !sql.trim()) throw new Error('Enter an SQL expression.');
  if (sql.length > 2000) throw new Error('The SQL is longer than 2,000 characters.');
  const known = new Map([...columns].map(name => [name.toLowerCase(), name]));
  const used = new Set<string>();
  const token = /\s+|'(?:[^']|'')*'|"(?:[^"]|"")*"|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?![A-Za-z_0-9])|[A-Za-z_][A-Za-z_0-9]*|\|\||<<|>>|<=|>=|<>|!=|==|->>|->|[-+*\/%&|~<>=(),]/y;
  let depth = 0;
  while (token.lastIndex < sql.length) {
    const start = token.lastIndex, match = token.exec(sql);
    if (!match) throw new Error(`The SQL has an unexpected character: ${sql[start]}`);
    const text = match[0], word = text.toLowerCase(), rest = sql.slice(token.lastIndex);
    if (text === '-' && rest.startsWith('-') || text === '/' && rest.startsWith('*')) throw new Error('Comments are not allowed in this SQL.');
    if (text === '(') depth++;
    if (text === ')' && --depth < 0) throw new Error('The SQL has an extra closing parenthesis.');
    if (text === ',' && !depth) throw new Error('Enter one SQL expression, without a comma outside parentheses.');
    if (text[0] === '"') {
      const name = text.slice(1, -1).replaceAll('""', '"');
      if (!known.has(name.toLowerCase())) throw new Error(`This table has no column named ${name}.`);
      used.add(known.get(name.toLowerCase())!);
    } else if (/^[A-Za-z_]/.test(text)) {
      const called = /^\s*\(/.test(rest);
      if (word === 'in' && !called) throw new Error('IN needs a list of values in parentheses.');
      if (called && FUNCTIONS.has(word) || WORDS.has(word) && !(known.has(word) && !called && !['and', 'or', 'not', 'null'].includes(word))) continue;
      if (called) throw new Error(`${text}() is not available here.`);
      if (['select', 'with', 'from'].includes(word) && !known.has(word)) throw new Error(`This SQL can only use this table's columns, so ${text} is not available here.`);
      if (!known.has(word)) throw new Error(`This table has no column named ${text}.`);
      used.add(known.get(word)!);
    }
  }
  if (depth) throw new Error('The SQL is missing a closing parenthesis.');
  return [...used];
}

/** Every UTC instant (seconds) at which a zone's offset changes, with the offset from then on. */
const offsets = new Map<string, [number, number][]>();
function zoneOffsets(timeZone: string): [number, number][] {
  const known = offsets.get(timeZone);
  if (known) return known;
  const clock = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' });
  const at = (seconds: number) => {
    const part = Object.fromEntries(clock.formatToParts(seconds * 1000).map(p => [p.type, Number(p.value)]));
    return Date.UTC(part.year!, part.month! - 1, part.day!, part.hour!, part.minute!, part.second!) / 1000 - seconds;
  };
  const step = 30 * 86400, end = Date.UTC(new Date().getUTCFullYear() + 10, 0) / 1000;
  let offset = at(0);
  const found: [number, number][] = [[0, offset]];
  for (let from = 0; from < end; from += step) {
    if (at(from + step) === offset) continue;
    let low = from, high = from + step;
    while (high - low > 1) { const middle = Math.floor((low + high) / 2); if (at(middle) === offset) low = middle; else high = middle; }
    offset = at(high);
    found.push([high, offset]);
  }
  offsets.set(timeZone, found);
  return found;
}

/** The calendar day a stored date, floating local time or instant falls on; NULL when unreadable. */
function daySQL(col: string, type: string, timeZone: string, dayStart: number): string {
  const plain = `date(${col})`;
  if (type === 'date') return plain;
  const seconds = `CAST(strftime('%s',${col}) AS INTEGER)`;
  // Newest first: most rows stop at the first comparisons.
  const zone = zoneOffsets(timeZone).slice(1).reverse().map(([from, offset]) => ` WHEN ${seconds}>=${from} THEN ${offset}`).join('');
  const offset = zone ? `(CASE${zone} ELSE ${zoneOffsets(timeZone)[0]![1]} END)` : String(zoneOffsets(timeZone)[0]![1]);
  return `(CASE WHEN length(${col})=10 THEN ${plain} WHEN ${col} GLOB '*Z' OR ${col} GLOB '*T*[+-]??:??'`
    + ` THEN date(${seconds}+${offset}-${dayStart * 60},'unixepoch') ELSE date(${col},'-${dayStart} minutes') END)`;
}
function bucketSQL(day: string, bucket: NonNullable<GroupLevel['bucket']>): string {
  switch (bucket) {
    case 'day': return day;
    // Weeks start on Monday, as on charts and calendars.
    case 'week': return `date(${day},'weekday 0','-6 days')`;
    case 'month': return `date(${day},'start of month')`;
    case 'quarter': return `date(${day},'start of month','-'||((CAST(strftime('%m',${day}) AS INTEGER)-1)%3)||' months')`;
    default: return `date(${day},'start of year')`;
  }
}

function object(value: unknown, keys: string[], label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !keys.includes(k))) throw new Error(`Invalid ${label}.`);
}
export interface CompiledLevel { key: string; options?: string[]; order: { total?: number; direction: 'asc' | 'desc' } }
export interface CompiledGrouping { levels: CompiledLevel[]; totals: { column: string; sql: string; list: boolean }[]; columns: string[] }

/** Validate a grouping against the table's properties and turn it into SQL expressions. */
export function compileGrouping(grouping: TableGrouping, properties: Property[], table: string, timeZone = 'UTC', dayStart = 0): CompiledGrouping {
  object(grouping, ['levels', 'totals'], 'grouping');
  const props = new Map(properties.filter(p => p.tbl === undefined || p.tbl === table).map(p => [p.col, p]));
  const names = new Set([...props.keys(), 'id', 'created_at', 'updated_at']);
  const used = new Set<string>();
  const typeOf = (column: unknown) => {
    if (typeof column !== 'string' || !names.has(column)) throw new Error('A grouped column is unavailable.');
    used.add(column);
    return SYSTEM_DATES.has(column) ? 'datetime' : props.get(column)?.type ?? 'text';
  };
  const cell = (column: string) => `"_view_row".${qident(column)}`;
  const own = (sql: unknown) => {
    for (const column of groupingExpression(sql, names)) used.add(column);
    return `(${sql as string})`;
  };
  const totals = grouping.totals ?? [];
  if (!Array.isArray(totals) || totals.length > 64) throw new Error('Invalid group totals.');
  const compiled = totals.map((total: GroupTotal) => {
    object(total, ['column', 'show', 'sql'], 'group total');
    const type = typeOf(total.column);
    if ((total.show === undefined) === (total.sql === undefined)) throw new Error('A total needs one calculation or SQL.');
    if (total.sql !== undefined) return { column: total.column, sql: own(total.sql), list: false };
    const col = cell(total.column), filled = `NULLIF(${col},'')`;
    switch (total.show) {
      case 'count': return { column: total.column, sql: `count(${filled})`, list: false };
      case 'sum': case 'average':
        if (!NUMBERS.includes(type)) throw new Error('A sum or average needs a number column.');
        return { column: total.column, sql: `${total.show === 'sum' ? 'sum' : 'avg'}(${filled})`, list: false };
      case 'min': case 'max': return { column: total.column, sql: `${total.show}(${filled})`, list: false };
      case 'list': return { column: total.column, sql: filled, list: true };
      default: throw new Error('Unknown group total.');
    }
  });
  if (new Set(compiled.map(t => t.column)).size !== compiled.length) throw new Error('A column can show one total.');
  if (!Array.isArray(grouping.levels) || !grouping.levels.length || grouping.levels.length > 3) throw new Error('A table groups by one to three levels.');
  const levels = grouping.levels.map((level: GroupLevel): CompiledLevel => {
    object(level, ['column', 'bucket', 'step', 'sql', 'label', 'order'], 'group level');
    if ((level.column === undefined) === (level.sql === undefined)) throw new Error('Group by a column or by SQL.');
    if (level.label !== undefined && (typeof level.label !== 'string' || level.label.length > 100)) throw new Error('Invalid group label.');
    let key: string, options: string[] | undefined;
    if (level.sql !== undefined) {
      if (level.bucket !== undefined || level.step !== undefined) throw new Error('SQL groups take no date or number steps.');
      key = `NULLIF(${own(level.sql)},'')`;
    } else {
      const type = typeOf(level.column), col = cell(level.column!);
      if (level.bucket !== undefined) {
        if (!DATES.includes(type) || !['day', 'week', 'month', 'quarter', 'year'].includes(level.bucket)) throw new Error('Only a date column groups by day, week, month, quarter or year.');
        key = bucketSQL(daySQL(col, type, timeZone, dayStart), level.bucket);
      } else if (level.step !== undefined) {
        if (!NUMBERS.includes(type) || typeof level.step !== 'number' || !Number.isFinite(level.step) || level.step <= 0) throw new Error('Number steps need a number column and a size above zero.');
        // The key counts steps, so a fraction such as 0.1 never drifts. Rounding hides binary noise.
        const steps = `round(NULLIF(${col},'')/${Number.isInteger(level.step) ? level.step + '.0' : level.step},9)`;
        key = `CAST(${steps} AS INTEGER)-(${steps}<CAST(${steps} AS INTEGER))`;
      } else {
        key = type === 'bool' ? `COALESCE(${col},0)` : `NULLIF(${col},'')`;
        if (type === 'select') options = (props.get(level.column!)?.options ?? []).map(o => String(o.v));
      }
    }
    const order = level.order ?? { direction: 'asc' };
    object(order, ['total', 'direction'], 'group order');
    if (!['asc', 'desc'].includes(order.direction as string)) throw new Error('Invalid group order.');
    const total = order.total === undefined ? undefined : compiled.findIndex(t => t.column === order.total);
    if (total !== undefined && (total < 0 || compiled[total]!.list)) throw new Error('Groups can only be ordered by a total they show that is not a list.');
    return { key, options, order: { total, direction: order.direction as 'asc' | 'desc' } };
  });
  return { levels, totals: compiled, columns: [...used] };
}

/** One level of a grouped view: the groups under `path`, or its rows once the path names every
 * level. Counts and totals cover every local row of the view, not only the page returned. */
export async function readGroupedRows(db: SqlDriver, args: GroupedRowsArgs): Promise<GroupedRows> {
  const { view, grouping, path = [], timeZone, dayStartMinutes } = args;
  if (!Array.isArray(path) || path.length > 3 || path.some(key => key !== null && !['string', 'number'].includes(typeof key))) throw new Error('Invalid group path.');
  if (dayStartMinutes !== undefined && (!Number.isInteger(dayStartMinutes) || dayStartMinutes < 0 || dayStartMinutes > 1439)) throw new Error('Invalid day boundary.');
  const read = async (): Promise<GroupedRows> => {
    const catalog = await readCatalog(db, view.search ? undefined : [view.table]);
    const table = catalog.tables.find(t => t.id === view.table);
    if (!table) throw new Error('Table is not in the catalog');
    const compiled = compileGrouping(grouping, catalog.properties, view.table, timeZone, dayStartMinutes);
    const query = compileGroups(view, catalog.properties, compiled, path);
    if (view.search) await openSearchIndex(db);
    const rows = await db.all(query.sql, query.params as Value[]);
    if (path.length === compiled.levels.length)
      return { groups: [], groupCount: 0, rowCount: 0, rows: rows.map(record => ({ record, label: displayName(record, typeof table.display === 'string' ? table.display : undefined) })) };
    const groups = rows.map((row): ViewGroup => ({
      key: row._key as GroupKey, count: Number(row._count),
      totals: compiled.totals.map(({ column, list }, i) => {
        const value = row[`_total_${i}`];
        if (!list) return { column, value: (value ?? null) as GroupKey };
        const values = [...new Set(JSON.parse(String(value)) as unknown[])].filter(v => v !== null).map(String);
        return { column, value: null, values: values.slice(0, LIST_VALUES), more: Math.max(0, values.length - LIST_VALUES) };
      }),
    }));
    return { groups, groupCount: Number(rows[0]?._groups ?? 0), rowCount: Number(rows[0]?._rows ?? 0), rows: [] };
  };
  return view.search ? db.transaction(read) : read();
}
