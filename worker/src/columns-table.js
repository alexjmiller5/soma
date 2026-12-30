import { COLUMNS_TABLES, adoptColumnsTable, currentDDL } from '../../core/src/columns-table.ts';
import { markChanged } from './changes.js';

const adopted = new WeakSet();

// Column definitions live in `catalog_columns`. A hub that still holds them under
// the old name moves it in one batch, before anything validates against it.
export async function ensureColumnsTable(db) {
  if (adopted.has(db)) return false;
  const tables = async () => (await db.prepare(COLUMNS_TABLES).all()).results ?? [];
  const has = (found, name) => found.some((t) => t.name === name);
  const found = await tables();
  const { sql, ddl } = adoptColumnsTable(found, true);
  if (sql.length) {
    try {
      await db.batch([...sql.map((s) => db.prepare(s)),
        ...(has(found, '_schema_log') ? ddl.map((s) => db.prepare('INSERT INTO _schema_log (applied_at, ddl) VALUES (strftime(\'%Y-%m-%dT%H:%M:%fZ\',\'now\'),?)').bind(s)) : [])]);
      markChanged(['_schema_log']);
    } catch (error) {
      if (!has(await tables(), 'catalog_columns')) throw error; // another isolate renamed it first
    }
  }
  if (sql.length || has(found, 'catalog_columns')) adopted.add(db);
  return sql.length > 0;
}

export const replayDDL = (db, ddl) => currentDDL(ddl, adopted.has(db));

// A client from before the rename no longer sees the definitions, so one it sends
// is missing fields the hub holds. shortcut: drop this once every client is updated.
export const outdatedDefinitions = (body) => body.table !== 'catalog_properties' ? null : {
  upserted: 0, hub_at: '',
  rejected: (body.rows ?? []).map((row) => ({ id: row.id, col: null, rule: 'outdated', message: 'This version of Soma is out of date. Update it, then change the column again.' })),
};
