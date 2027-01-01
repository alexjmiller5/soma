import type { Hub, SqlDriver } from './driver.ts';
import type { WindowRowsArgs, WindowRowsPage, WindowedTable } from './contract.generated.ts';
import { qident, validEditTimestamp, type Row } from './validate.ts';
import { upsertSql } from './sync.ts';

/** Rows fetched from the hub stay this many per table, newest fetch first, outside the window budget. */
export const WINDOW_CACHE_ROWS = 500;

// Plumbing only: never synced, never logged.
export async function initWindow(db: SqlDriver): Promise<void> {
  await db.run('CREATE TABLE IF NOT EXISTS _core_window (tbl TEXT PRIMARY KEY, budget INTEGER NOT NULL)');
  // kind 'pinned' (opened or edited: kept) or 'cache' (fetched: trimmed to WINDOW_CACHE_ROWS).
  await db.run('CREATE TABLE IF NOT EXISTS _core_window_pins (tbl TEXT NOT NULL, row_id TEXT NOT NULL, kind TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(tbl,row_id))');
}

const stamp = () => new Date().toISOString();
async function hasWindowState(db: SqlDriver) {
  return (await db.all("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='_core_window'")).length > 0;
}

export async function windowedTableNames(db: SqlDriver): Promise<string[]> {
  if (!await hasWindowState(db)) return [];
  return (await db.all('SELECT tbl FROM main._core_window ORDER BY tbl')).map(r => String(r.tbl));
}

/** Keeps a row of a windowed table when the window rolls; a no-op for other tables. */
export async function pinWindowRow(db: SqlDriver, args: { table: string; id: string }, kind: 'pinned' | 'cache' = 'pinned'): Promise<Record<string, never>> {
  if (!args || typeof args.table !== 'string' || typeof args.id !== 'string') throw new Error('Invalid window pin');
  if (!await hasWindowState(db)) return {};
  // A cache entry never downgrades a pin.
  await db.run(`INSERT INTO _core_window_pins(tbl,row_id,kind,at) SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM _core_window WHERE tbl=?)
    ON CONFLICT(tbl,row_id) DO UPDATE SET at=excluded.at, kind=CASE WHEN kind='pinned' THEN 'pinned' ELSE excluded.kind END`,
    [args.table, args.id, kind, stamp(), args.table]);
  return {};
}

/** Drops rows outside the newest `budget` by created_at, except pinned, cached, pending and rejected rows. */
export async function evictWindow(db: SqlDriver, table: string, budget: number): Promise<number> {
  const t = qident(table);
  await db.run(`DELETE FROM _core_window_pins WHERE tbl=? AND kind='cache' AND row_id NOT IN
    (SELECT row_id FROM _core_window_pins WHERE tbl=? AND kind='cache' ORDER BY at DESC LIMIT ?)`, [table, table, WINDOW_CACHE_ROWS]);
  return db.run(`DELETE FROM ${t} WHERE id IN (SELECT id FROM ${t} ORDER BY created_at DESC, id DESC LIMIT -1 OFFSET ?)
    AND id NOT IN (SELECT row_id FROM _core_window_pins WHERE tbl=?)
    AND id NOT IN (SELECT row_id FROM _core_pending WHERE tbl=?)
    AND id NOT IN (SELECT row_id FROM _core_rejected WHERE tbl=?)`, [budget, table, table, table]);
}

/** The created_at a pulled row needs to enter the window: '' while the window has room. */
export async function windowFloor(db: SqlDriver, table: string, budget: number): Promise<string> {
  const row = (await db.all(`SELECT created_at FROM ${qident(table)} ORDER BY created_at DESC, id DESC LIMIT 1 OFFSET ?`, [budget - 1]))[0];
  return row ? String(row.created_at ?? '') : '';
}

/** Counting a window reads a whole index, so only the table named in `counted` is counted. */
export async function windowedTables(db: SqlDriver, counted?: string): Promise<WindowedTable[]> {
  const names = await windowedTableNames(db);
  if (!names.length) return [];
  let counts: Record<string, unknown> = {};
  try { counts = JSON.parse(String((await db.all("SELECT value FROM _core_state WHERE key='hub_stats'"))[0]?.value ?? 'null'))?.tables ?? {}; } catch {}
  const out: WindowedTable[] = [];
  for (const table of names) {
    const local = table === counted ? Number((await db.all(`SELECT count(*) AS n FROM ${qident(table)}`))[0]?.n ?? 0) : null;
    const total = Number.isSafeInteger(counts[table]) ? counts[table] as number : null;
    out.push({ table, local, total });
  }
  return out;
}

async function columnsOf(db: SqlDriver, table: string): Promise<string[]> {
  if (!(await windowedTableNames(db)).includes(table)) throw new Error('Table is not windowed on this device');
  return (await db.all(`PRAGMA main.table_info(${qident(table)})`)).map(r => String(r.name));
}

/** Stores hub rows in the fetch cache by id: LWW, and a row with unpushed local edits keeps its copy. */
async function store(db: SqlDriver, table: string, columns: string[], rows: Row[]): Promise<void> {
  if (rows.some(r => !r || typeof r !== 'object' || typeof r.id !== 'string' || !validEditTimestamp(r.updated_at)
    || columns.some(c => !Object.hasOwn(r, c) || (r[c] !== null && typeof r[c] !== 'string' && !(typeof r[c] === 'number' && Number.isFinite(r[c])))))) {
    throw new Error('invalid hub row response');
  }
  if (!rows.length) return;
  await db.transaction(async () => {
    const pending = new Set((await db.all('SELECT row_id FROM _core_pending WHERE tbl=?', [table])).map(r => r.row_id));
    const applicable = rows.filter(r => !pending.has(r.id));
    if (applicable.length) await db.run(upsertSql(table, columns), [JSON.stringify(applicable.map(r => Object.fromEntries(columns.map(c => [c, r[c]]))))]);
    for (const row of rows) await pinWindowRow(db, { table, id: String(row.id) }, 'cache');
  });
}

export async function fetchWindowRows(db: SqlDriver, hub: Hub, args: Omit<WindowRowsArgs, 'endpoint'>): Promise<WindowRowsPage> {
  const columns = await columnsOf(db, args.table);
  const body: Row = { table: args.table, columns, limit: args.limit ?? 50 };
  if (args.filter !== undefined) body.filter = args.filter;
  if (args.order) body.order = args.order;
  if (args.cursor) body.cursor = args.cursor;
  const data = (await hub.post('/v1/rows/query', body)).data as { rows?: Row[]; next_cursor?: unknown };
  if (!data || !Array.isArray(data.rows) || (data.next_cursor !== null && typeof data.next_cursor !== 'string')) throw new Error('invalid hub row response');
  await store(db, args.table, columns, data.rows);
  return { ids: data.rows.map(r => String(r.id)), nextCursor: data.next_cursor as string | null };
}

export async function fetchWindowRow(db: SqlDriver, hub: Hub, args: { table: string; id: string }): Promise<{ found: boolean }> {
  const page = await fetchWindowRows(db, hub, { table: args.table, filter: { column: 'id', op: 'eq', value: args.id }, limit: 1 });
  return { found: page.ids.length > 0 };
}
