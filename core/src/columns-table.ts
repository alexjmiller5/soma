import type { SqlDriver } from './driver.ts';

// Databases, schema logs and backups made before column definitions moved to
// `catalog_columns` name the table `catalog_properties`. Each database adopts the
// current name once. Only the hub logs it, so replicas in any order converge.
const OLD = 'catalog_properties';
const NEW = 'catalog_columns';
const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
export const COLUMNS_TABLES = `SELECT name, sql FROM sqlite_master WHERE type IN ('table','trigger') AND name IN ('${OLD}','${NEW}','catalog_rules','catalog_rules_updated_at','_schema_log')`;

/** The statements that adopt the name, from the rows of COLUMNS_TABLES; empty when there is nothing to do.
 * `ddl` alone belongs in a schema log. `stamp` marks every row as a new arrival (the hub), so replicas pull them.
 * A copy, not ALTER TABLE RENAME: that re-parses every view, and SQLite refuses it on deeply nested ones. */
export function adoptColumnsTable(tables: Record<string, unknown>[], stamp: boolean): { sql: string[]; ddl: string[] } {
  const found = new Map(tables.map(t => [String(t.name), String(t.sql)]));
  if (!found.has(OLD) || found.has(NEW)) return { sql: [], ddl: [] };
  const create = found.get(OLD)!.replaceAll(OLD, NEW);
  // Byte-identical to the Python client's _trigger_ddl.
  const trigger = `CREATE TRIGGER "${NEW}_updated_at" AFTER UPDATE ON "${NEW}" FOR EACH ROW\nWHEN NEW.updated_at = OLD.updated_at\nBEGIN\n    UPDATE "${NEW}" SET updated_at = (${NOW}) WHERE rowid = NEW.rowid;\nEND`;
  const drop = `DROP TABLE "${OLD}"`;
  const rewrite = (table: string, column: string) =>
    `UPDATE ${table} SET ${column}=replace(${column},'${OLD}','${NEW}')${stamp ? `,updated_at=${NOW},hub_at=${NOW}` : ''} WHERE ${column} LIKE '%${OLD}%'`;
  // A replica keeps its stored timestamps: it makes the hub's change by itself, and must not
  // outrank newer definitions there. So the timestamp triggers stay out of the way.
  const stamper = found.get('catalog_rules_updated_at');
  const rules = !found.has('catalog_rules') ? [] : [
    ...(stamper ? ['DROP TRIGGER catalog_rules_updated_at'] : []),
    rewrite('catalog_rules', 'sql'), rewrite('catalog_rules', 'tbl'),
    ...(stamper ? [stamper] : [])];
  return {
    ddl: [create, trigger, drop],
    sql: [create, `INSERT INTO ${NEW} SELECT * FROM ${OLD}`,
      `UPDATE ${NEW} SET id=replace(id,'${OLD}.','${NEW}.'),tbl='${NEW}' WHERE tbl='${OLD}'`, ...(stamp ? [`UPDATE ${NEW} SET hub_at=${NOW}`] : []),
      rewrite(NEW, 'options_sql'), ...rules, trigger, drop],
  };
}

/** A logged statement as this database must run it: under the current name once adopted. */
export function currentDDL(ddl: string, adopted: boolean): string {
  if (!adopted || !ddl.includes(OLD)) return ddl;
  return /^\s*DROP\s+TABLE\b/i.test(ddl) ? 'SELECT 1' : ddl.replaceAll(OLD, NEW);
}

/** Adopts the name in a replica, keeping its unsent edits. A savepoint also works inside a write. */
export async function adoptReplica(db: SqlDriver): Promise<void> {
  const { sql } = adoptColumnsTable(await db.all(COLUMNS_TABLES), false);
  if (!sql.length) return;
  await db.run('SAVEPOINT adopt_columns');
  try {
    for (const statement of sql) await db.run(statement);
    for (const table of ['_core_pending', '_core_edit_base', '_core_rejected', '_core_sync_issues', '_core_history_hold'])
      await db.run(`UPDATE ${table} SET tbl='${NEW}' WHERE tbl='${OLD}'`);
    for (const table of ['_core_sync', '_core_coverage', '_core_pull_progress', '_core_pull_marks'])
      await db.run(`DELETE FROM ${table} WHERE tbl='${OLD}'`);
  } catch (error) {
    await db.run('ROLLBACK TO adopt_columns');
    throw error;
  } finally { await db.run('RELEASE adopt_columns'); }
}
