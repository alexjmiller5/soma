import type { CalendarPolicy, Catalog, ResolveViewDefinitionArgs, ResolvedViewDefinition, DeleteViewArgs, ListViewsArgs, FilterGroup, SaveViewArgs, SavedViewDefinition, SavedViewList, SavedViewRecord, TableGrouping, View } from './contract.generated.ts';
import type { SqlDriver } from './driver.ts';
import { readCatalog } from './catalog.ts';
import { qident, type Row } from './validate.ts';
import { compileView, validateView } from './view.ts';
import { compileGrouping } from './grouping.ts';
import { commitWrite, ValidationError, type WriteCapture } from './write.ts';
import { validateRowActions } from './row-actions.ts';
import storage from '../schema/saved-views.json';

// Recognition only. Ordinary replicas receive these statements via logged DDL;
// core never creates, adopts or repairs a table named views.
const normalizeDDL = (sql: unknown) => String(sql).replace(/\s+/g, ' ').trim();
const matchesMetadata = (row: Row | undefined, expected: object) =>
  row !== undefined && Object.entries(expected).every(([key, value]) => row[key] === value);

async function storageProblem(db: SqlDriver, catalog: Catalog): Promise<string | null> {
  const schema = await db.all("SELECT name,sql FROM main.sqlite_master WHERE (type='table' AND name='views') OR (type='trigger' AND name='views_updated_at') ORDER BY type");
  if (!schema.length) return 'Saved views need operator provisioning; sync the views schema and catalog first.';
  const entry = catalog.tables.find(t => t.id === storage.table.id);
  const props = catalog.properties.filter(p => p.tbl === storage.table.id);
  if (schema.length !== storage.ddl.length || schema.some((s, i) => normalizeDDL(s.sql) !== normalizeDDL(storage.ddl[i]))
    || !matchesMetadata(entry, storage.table) || props.length !== storage.properties.length
    || storage.properties.some(({ sort: _sort, ...identity }) =>
      // Sort is a seed default; users can change presentation order.
      !matchesMetadata(props.find(p => p.id === identity.id), identity))) {
    return 'Saved-view schema or marker does not match saved-views/v1; operator review is required.';
  }
  return null;
}

function object(value: unknown, keys?: string[]): asserts value is Row {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value))
    || (keys && Object.keys(value).some(k => !keys.includes(k)))) throw new Error('Invalid saved-view object.');
}

/** Copy plain finite JSON data before the first await, without invoking getters. */
function snapshot<T>(value: T): T {
  const seen = new Set<object>();
  function copy(v: unknown): unknown {
    if (v === null || typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) return v;
    if (!v || typeof v !== 'object' || seen.has(v)) throw new Error('Saved views require finite JSON data.');
    if (!Array.isArray(v)) object(v);
    seen.add(v);
    const out: Row | unknown[] = Array.isArray(v) ? [] : Object.create(null);
    for (const key of Reflect.ownKeys(v)) {
      if (Array.isArray(v) && key === 'length') continue;
      const descriptor = Object.getOwnPropertyDescriptor(v, key)!;
      if (typeof key !== 'string' || !descriptor.enumerable || !('value' in descriptor)) throw new Error('Saved views require plain JSON data.');
      // Optional argument fields may be undefined, as in ordinary TS callers.
      if (descriptor.value !== undefined) (out as Row)[key] = copy(descriptor.value);
    }
    seen.delete(v);
    return out;
  }
  return copy(value) as T;
}

function presentationColumns(value: unknown, catalog: Catalog, table: string): string[] {
  if (value === undefined) return [];
  object(value);
  const keys: Record<string,string[]> = {
    table: ['kind','grouping'], calendar: ['kind','dateColumn','endDateColumn'],
    gallery: ['kind','coverColumn'], board: ['kind','groupColumn'],
    chart: ['kind','xColumn','bucket','measure','valueColumn','seriesColumn','chartKind',
      'endColumn','range','rangeStart','rangeEnd','percent','runningTotal','runningFromFirst','trailingAverage','hideAmounts','hiddenSeries','markerTopics'],
  };
  if (typeof value.kind !== 'string' || !Object.hasOwn(keys,value.kind)) throw new Error('Invalid view presentation kind.');
  object(value,keys[value.kind]);
  const config = value;
  const columns: string[] = [];
  // Every stored row carries these times, so they work without a catalog row.
  const typeOf = (column: unknown) => column === 'created_at' || column === 'updated_at' ? 'datetime'
    : catalog.properties.find(p => p.tbl === table && p.col === column && !p.deprecated)?.type ?? '';
  function property(key: string, types: string[], required: boolean) {
    const column = config[key];
    if (column === undefined && !required) return;
    if (typeof column !== 'string' || !types.includes(typeOf(column))) throw new Error('View presentation column is unavailable or has the wrong type.');
    columns.push(column);
  }
  if (value.kind === 'table' && value.grouping !== undefined)
    columns.push(...compileGrouping(value.grouping as TableGrouping, catalog.properties, table).columns);
  if (value.kind === 'calendar') {
    property('dateColumn',['date','datetime','date_or_datetime'],true);
    property('endDateColumn',['date','datetime','date_or_datetime'],false);
  }
  if (value.kind === 'gallery') property('coverColumn',['text','url','json'],false);
  if (value.kind === 'board') property('groupColumn',['select'],true);
  if (value.kind === 'chart') {
    const dates = ['date','datetime','date_or_datetime'], labels = ['select','text','bool'];
    property('xColumn',[...dates,...labels,'number','int'],true);
    const dated = dates.includes(typeOf(value.xColumn));
    // A timeline draws each row from its start to its end on a 24-hour clock, so it measures nothing.
    const timeline = value.chartKind === 'timeline';
    if (timeline && (typeOf(value.xColumn) === 'date' || !dated || value.measure !== 'count'
      || [value.percent,value.runningTotal,value.trailingAverage].some(v => v !== undefined))) throw new Error('A timeline needs a start time and an end time.');
    const counting = value.measure === 'count' || value.measure === 'open';
    if (!['count','sum','average','closing','open'].includes(value.measure as string) || !['bar','area','line','timeline'].includes(value.chartKind as string)
      || dated !== ['day','week','month','year'].includes(value.bucket as string) || (!dated && value.bucket !== undefined)
      || counting !== (value.valueColumn === undefined)) throw new Error('Invalid chart presentation.');
    property('valueColumn',['number','int'],!counting);
    property('seriesColumn',labels,false);
    property('endColumn',timeline ? ['datetime','date_or_datetime'] : dates,timeline || value.measure === 'open');
    if (value.measure !== 'open' && !timeline && value.endColumn !== undefined) throw new Error('Invalid chart presentation.');
    const day = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
      && new Date(v+'T00:00:00Z').toJSON()?.slice(0,10) === v;
    const { range, rangeStart, rangeEnd, hiddenSeries, markerTopics } = value;
    const flags = ['percent','runningTotal','runningFromFirst','trailingAverage','hideAmounts'];
    if (flags.some(k => value[k] !== undefined && typeof value[k] !== 'boolean')) throw new Error('Invalid chart options.');
    // Only a date axis has a range, a running total, a trailing average or a last day.
    if (!dated && (value.measure === 'closing' || value.measure === 'open' || [range,rangeStart,rangeEnd,value.runningTotal,value.trailingAverage,markerTopics].some(v => v !== undefined)))
      throw new Error('This chart option needs a date axis.');
    // An average or a closing level cannot be added up over time.
    if (value.runningTotal && !['count','sum'].includes(value.measure as string)) throw new Error('A running total needs a count or a sum.');
    if (value.runningFromFirst && !value.runningTotal) throw new Error('Counting from the first record needs a running total.');
    if (range !== undefined && (rangeStart !== undefined || rangeEnd !== undefined
      || !['last_7_days','last_30_days','last_90_days','last_year','month_to_date','year_to_date'].includes(range as string))) throw new Error('Invalid chart range.');
    if ((rangeStart === undefined) !== (rangeEnd === undefined)
      || (rangeStart !== undefined && (!day(rangeStart) || !day(rangeEnd) || (rangeStart as string) > (rangeEnd as string)))) throw new Error('Invalid chart range.');
    const names = (v: unknown) => Array.isArray(v) && v.every(n => typeof n === 'string') && new Set(v).size === v.length;
    if (hiddenSeries !== undefined && (value.seriesColumn === undefined || !names(hiddenSeries))) throw new Error('Invalid hidden chart series.');
    if (markerTopics !== undefined && !names(markerTopics)) throw new Error('Invalid chart marker topics.');
  }
  return columns;
}

class UnavailableView extends Error {}

function withoutFilters<T extends Pick<View, 'filters' | 'groups'>>(definition: T, remove: (column: string) => boolean): T {
  const keep = (filter: NonNullable<View['filters']>[number]) =>
    typeof filter?.column !== 'string' || !remove(filter.column);
  const prune = (groups: FilterGroup[]): FilterGroup[] => groups.flatMap(group => {
    if (!Array.isArray(group?.filters)) return [group];
    const inner = Array.isArray(group.groups) ? prune(group.groups) : group.groups;
    if (!group.filters.length && !group.groups?.length) return [group];
    const remaining = group.filters.filter(keep);
    return remaining.length || inner?.length ? [{ ...group, filters: remaining, ...(inner ? { groups: inner } : {}) }] : [];
  });
  const { filters, groups } = definition;
  return {
    ...definition,
    ...(Array.isArray(filters) ? { filters: filters.filter(keep) } : {}),
    ...(Array.isArray(groups) ? { groups: prune(groups) } : {}),
  };
}
/** Every condition of a view, however deeply grouped. */
const allFilters = ({ filters, groups }: { filters?: View['filters']; groups?: FilterGroup[] }): NonNullable<View['filters']> =>
  [...(filters ?? []), ...(groups ?? []).flatMap(allFilters)];

async function availableColumns(db: SqlDriver, catalog: Catalog, table: string): Promise<Set<unknown>> {
  const columns = new Set((await db.all(`PRAGMA main.table_info(${qident(table)})`)).map(c => c.name));
  for (const p of catalog.properties) {
    if (p.tbl===table && p.derived_by?.startsWith('history:cached:') && p.inputs?.length===1 && columns.has(p.inputs[0])) columns.add(p.col);
    if (p.tbl===table && p.derived_by?.startsWith('view:')) columns.add(p.col);
  }
  return columns;
}

async function definitionView(db: SqlDriver, catalog: Catalog, table: string, value: unknown, knownColumns?: Set<unknown>): Promise<View> {
  let view: View;
  let referenced: string[];
  try {
    object(value);
    if (value.version !== 1 && value.version !== 2) throw new Error('Unsupported saved-view definition version.');
    object(value, ['version', 'columns', 'filters', 'sort', 'search', 'trash', 'widths', ...(value.version===2?['groups','timeZone','dayStartMinutes','actions','layout','presentation','wrap']:[])]);
    if (!catalog.tables.some(t => t.id === table)) throw new Error('Saved-view target is absent from the catalog.');
    const { version, widths, wrap, timeZone, dayStartMinutes, actions: _actions, layout: _layout, presentation, ...query } = value;
    view = { table, ...query } as View;
    validateView(view, catalog.properties);
    const filters=allFilters(view);
    if (version===1 && (filters.some(f=>f.relative!==undefined) || view.sort?.some(s=>s.mode!==undefined))) throw new Error('View extensions require version 2.');
    if (timeZone!==undefined && (typeof timeZone!=='string' || timeZone.length>100 || !/^[A-Za-z_]+(?:\/[A-Za-z0-9_+.-]+)*$/.test(timeZone))) throw new Error('Invalid saved-view timezone.');
    if (dayStartMinutes!==undefined && (typeof dayStartMinutes!=='number' || !Number.isInteger(dayStartMinutes)
      || dayStartMinutes<0 || dayStartMinutes>1439)) throw new Error('Invalid saved-view day boundary.');
    if (view.columns && new Set(view.columns).size !== view.columns.length) throw new Error('Duplicate saved-view columns.');
    referenced = [...(view.columns ?? []), ...filters.map(f => f.column), ...(view.sort ?? []).map(s => s.column)];
    referenced.push(...validateRowActions(value,catalog,table));
    referenced.push(...presentationColumns(presentation,catalog,table));
    if (widths !== undefined) {
      object(widths);
      for (const [column, width] of Object.entries(widths)) {
        if (typeof width !== 'number' || !Number.isFinite(width) || width <= 0) throw new Error('Invalid saved-view column width.');
        compileView({ table, columns: [column] }, catalog.properties);
        referenced.push(column);
      }
    }
    // Presentation only: the columns whose cells wrap instead of truncating.
    if (wrap !== undefined) {
      if (!Array.isArray(wrap) || wrap.some(c => typeof c !== 'string') || new Set(wrap).size !== wrap.length) throw new Error('Invalid saved-view wrapped columns.');
      for (const column of wrap as string[]) compileView({ table, columns: [column] }, catalog.properties);
      referenced.push(...wrap as string[]);
    }
  } catch (error) {
    throw new UnavailableView(error instanceof Error ? error.message : 'Invalid saved-view definition.');
  }
  // Keep driver errors outside the validation catch. No partial list or write
  // succeeds after a failed schema read.
  const physical = knownColumns ?? await availableColumns(db, catalog, table);
  if (!physical.has('id') || !physical.has('deleted_at')) throw new UnavailableView('Saved-view target schema is unavailable.');
  if (referenced.some(c => !physical.has(c))) throw new UnavailableView('Saved-view column is absent from the local schema.');
  return view;
}

async function record(db: SqlDriver, catalog: Catalog, row: Row): Promise<SavedViewRecord> {
  const result: SavedViewRecord = {
    id: String(row.id), name: typeof row.name === 'string' ? row.name : String(row.id), tbl: String(row.tbl),
    updated_at: typeof row.updated_at === 'string' ? row.updated_at : null,
    deleted_at: typeof row.deleted_at === 'string' ? row.deleted_at : null,
    definition: null, view: null, unavailable: null,
  };
  let definition: unknown;
  try { definition = JSON.parse(String(row.definition)); }
  catch { result.unavailable = 'Saved-view definition is not valid JSON.'; return result; }
  // Only definition/schema validation is per-view. Driver failures must abort
  // the whole operation, especially after a write inside its transaction.
  try {
    if (definition && typeof definition === 'object' && !Array.isArray(definition)
      && catalog.tables.some(t => t.id === result.tbl)) {
      const physical = await availableColumns(db, catalog, result.tbl);
      const stored = definition as SavedViewDefinition;
      const saved = withoutFilters(stored, column => !physical.has(column));
      const query = await definitionView(db, catalog, result.tbl, saved, physical);
      const deprecated = new Set(catalog.properties
        .filter(property => property.tbl === result.tbl && property.deprecated)
        .map(property => property.col));
      result.definition = saved;
      result.view = withoutFilters(query, column => deprecated.has(column));
    } else {
      await definitionView(db, catalog, result.tbl, definition);
    }
  } catch (error) {
    if (!(error instanceof UnavailableView)) throw error;
    result.unavailable = error.message;
  }
  return result;
}

/** Validate ephemeral UI configuration using the same compiler as stored views.
 * No saved-view storage, history or write reservation is required. */
export async function resolveViewDefinition(db: SqlDriver, args: ResolveViewDefinitionArgs): Promise<ResolvedViewDefinition> {
  args = snapshot(args);
  object(args, ['table', 'definition']);
  if (typeof args.table !== 'string') throw new Error('Invalid view target.');
  qident(args.table);
  return db.transaction(async () => ({
    definition: args.definition,
    view: await definitionView(db, await readCatalog(db), args.table, args.definition),
  }));
}

/** Internal action lookup; the caller holds the writer transaction. */
/** The host calendar a saved view needs: its pinned zone, or the reading device's zone when it has none. */
export function calendarPolicy(definition: SavedViewDefinition): CalendarPolicy | null {
  const relative=allFilters(definition).some(f=>f.relative!==undefined);
  if (definition.version!==2 || (!definition.timeZone && !relative)) return null;
  return {...(definition.timeZone ? {timeZone:definition.timeZone} : {}),dayStartMinutes:definition.dayStartMinutes ?? 0};
}

export async function loadSavedView(db: SqlDriver, id: string): Promise<SavedViewRecord> {
  const catalog=await readCatalog(db),problem=await storageProblem(db,catalog);
  if(problem)throw new Error(problem);
  const row=(await db.all('SELECT * FROM main.views WHERE id=? AND deleted_at IS NULL',[id]))[0];
  if(!row)throw new Error('Saved view is unavailable.');
  return record(db,catalog,row);
}

/** Lists shared definitions only. Returned view.columns is SQL projection and
 * may omit id, updated_at and hidden fields. For editing, query without columns
 * or fetch a full row by id; never treat a projected row as a complete record. */
export async function listViews(db: SqlDriver, args: ListViewsArgs): Promise<SavedViewList> {
  args = snapshot(args);
  object(args, ['table', 'trash']);
  if ((args.table !== undefined && typeof args.table !== 'string') || (args.trash !== undefined && typeof args.trash !== 'boolean')) throw new Error('Invalid saved-view list arguments.');
  if (args.table !== undefined) qident(args.table);
  return db.transaction(async () => {
    const catalog = await readCatalog(db, args.table === undefined ? undefined : [storage.table.id, args.table]);
    const unavailable = await storageProblem(db, catalog);
    if (unavailable) return { views: [], unavailable };
    const rows = await db.all(`SELECT * FROM main.views WHERE ${args.table === undefined ? '' : 'tbl=? AND '}deleted_at IS ${args.trash ? 'NOT ' : ''}NULL ORDER BY tbl,name,id`, args.table === undefined ? [] : [args.table]);
    const views: SavedViewRecord[] = [];
    for (const row of rows) views.push(await record(db, catalog, row));
    return { views, unavailable: null };
  });
}

/** A table's live views keep distinct names (trimmed, ASCII case-insensitive). Only a new,
 * renamed or restored view is checked, so duplicates synced from another device keep saving. */
async function requireUniqueName(db: SqlDriver, table: string, name: string, id: string | null): Promise<void> {
  const [clash] = await db.all('SELECT id FROM main.views WHERE tbl=? AND deleted_at IS NULL AND lower(trim(name))=lower(trim(?)) AND id IS NOT ?', [table, name, id]);
  if (clash) throw new ValidationError([{ tbl: 'views', row_id: id, col: 'name', rule: 'unique', message: `Another view on this table is already named "${name.trim()}".` }]);
}

// writeRow retains every guard/history/outbox step under our existing writer
// reservation. Only its inner transaction wrapper is elided, never the outer.
function inTransaction(db: SqlDriver): SqlDriver {
  return { all: db.all.bind(db), run: db.run.bind(db), transaction: body => body(),
    ...(db.readDependencies ? { readDependencies: db.readDependencies.bind(db) } : {}) };
}

export async function saveView(db: SqlDriver, args: SaveViewArgs, options: { origin?: string } = {}, capture?: (value: WriteCapture) => void): Promise<SavedViewRecord> {
  args = snapshot(args); options = snapshot(options);
  object(args, ['table', 'name', 'definition', 'id', 'expectedUpdatedAt']);
  if (typeof args.table !== 'string' || typeof args.name !== 'string' || !args.name.trim()) throw new Error('Invalid saved-view name or table.');
  if (args.id !== undefined && args.expectedUpdatedAt === undefined) throw new Error('Editing a saved view requires expectedUpdatedAt.');
  return db.transaction(async () => {
    const catalog = await readCatalog(db);
    const problem = await storageProblem(db, catalog);
    if (problem) throw new Error(problem);
    await definitionView(db, catalog, args.table, args.definition);
    const [stored] = args.id === undefined ? [] : await db.all('SELECT name,tbl,deleted_at FROM main.views WHERE id=?', [args.id]);
    if (!stored || stored.name !== args.name || stored.tbl !== args.table || stored.deleted_at !== null)
      await requireUniqueName(db, args.table, args.name, args.id ?? null);
    const result = await commitWrite(inTransaction(db), 'views', {
      ...(args.id === undefined ? {} : { id: args.id }), name: args.name, tbl: args.table, definition: args.definition,
    }, { ...options, expectedUpdatedAt: args.expectedUpdatedAt }, !!capture);
    if (result.capture) capture?.(result.capture);
    return record(db, catalog, result.row);
  });
}

/** Tombstone through writeRow without requiring a readable definition. */
export async function deleteView(db: SqlDriver, args: DeleteViewArgs, options: { origin?: string } = {}, capture?: (value: WriteCapture) => void): Promise<SavedViewRecord> {
  args = snapshot(args); options = snapshot(options);
  object(args, ['id', 'expectedUpdatedAt']);
  if (typeof args.id !== 'string' || !args.id) throw new Error('Invalid saved-view id.');
  if (args.expectedUpdatedAt === undefined) throw new Error('Deleting a saved view requires expectedUpdatedAt.');
  return db.transaction(async () => {
    const catalog = await readCatalog(db);
    const problem = await storageProblem(db, catalog);
    if (problem) throw new Error(problem);
    const result = await commitWrite(inTransaction(db), 'views', { id: args.id, deleted_at: true }, { ...options, expectedUpdatedAt: args.expectedUpdatedAt }, !!capture);
    if (result.capture) capture?.(result.capture);
    return record(db, catalog, result.row);
  });
}

/** Revalidate a saved-view inverse inside the same transaction as its write. */
export async function validateViewUndo(db: SqlDriver, before: Row, patch: Row): Promise<void> {
  const catalog = await readCatalog(db);
  const problem = await storageProblem(db, catalog);
  if (problem) throw new Error(problem);
  if (patch.deleted_at === true) return;
  const next = {...before, ...patch};
  if (next.deleted_at != null) return;
  if (typeof next.name !== 'string' || !next.name.trim() || typeof next.tbl !== 'string') throw new Error('Invalid saved view.');
  if (before.deleted_at != null || before.name !== next.name || before.tbl !== next.tbl)
    await requireUniqueName(db, next.tbl, next.name, String(before.id));
  const definition = typeof next.definition === 'string' ? JSON.parse(next.definition) : next.definition;
  await definitionView(db, catalog, next.tbl, definition);
}
