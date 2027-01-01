import type { SqlDriver } from './driver.ts';
import type { Row } from './validate.ts';
import { skippedTableNames } from './status.ts';
import { windowedTableNames } from './window.ts';

// Local certificates, never sync rows or an inference from a legacy cursor.
// v1 certifies a complete unfiltered pull followed by successful incremental
// walks. It says nothing about simultaneous remote snapshots or freshness.
export const COVERAGE_VERSION = 1;
// A certificate holds its own table's definition and the id of the whole schema
// it was issued under. That schema's text, hundreds of kilobytes, is stored once.
export async function initCoverage(db: SqlDriver): Promise<void> {
  await db.run('CREATE TABLE IF NOT EXISTS _core_coverage (tbl TEXT PRIMARY KEY, endpoint TEXT NOT NULL, schema TEXT NOT NULL, pull TEXT NOT NULL, version INTEGER NOT NULL)');
  await shrinkCertificates(db);
}

type Definition = [type: unknown, name: unknown, tbl: unknown, sql: unknown];
export type CoverageSchema = { tables: string[]; signature: string; definitions: Map<string, Definition> };

export async function coverageSchema(db: SqlDriver): Promise<CoverageSchema> {
  const schema = await db.all("SELECT type,name,tbl_name,sql FROM main.sqlite_master WHERE substr(name,1,1) != '_' AND substr(name,1,7) != 'sqlite_' ORDER BY type,name");
  // Logged drop/recreate cycles can leave the same physical SQL. Internal
  // search/cache DDL is deliberately absent from both pieces of this identity.
  const log = await db.all('SELECT count(*) AS count,coalesce(max(id),0) AS last FROM main._schema_log');
  // Drivers may reconstruct row objects in any key order (including native
  // JSON bridges). Only ordered SQL rows and explicit field tuples identify it.
  const objects = schema.map((r): Definition => [r.type,r.name,r.tbl_name,r.sql]);
  const own = objects.filter(o => o[0] === 'table');
  return { tables: own.map(o => String(o[1])), definitions: new Map(own.map(o => [String(o[1]), o])),
    signature: JSON.stringify([objects,[log[0].count,log[0].last]]) };
}

/** The id of the schema certificates were last issued under, or null when this is another one. */
function schemaId(stored: unknown, signature: string): string | null {
  try {
    const [id, text] = JSON.parse(String(stored ?? 'null'));
    return typeof id === 'string' && id && text === signature ? id : null;
  } catch { return null; }
}

/** The id new certificates carry. A schema seen for the first time gets a fresh one,
 * which withdraws every certificate issued under the schema before it. */
export async function certifiedSchema(db: SqlDriver, signature: string): Promise<string> {
  const known = schemaId((await db.all("SELECT value FROM _core_state WHERE key='coverage_schema'"))[0]?.value, signature);
  if (known) return known;
  const id = String((await db.all('SELECT lower(hex(randomblob(16))) AS id'))[0].id);
  await db.run("INSERT OR REPLACE INTO _core_state(key,value) VALUES ('coverage_schema',?)", [JSON.stringify([id, signature])]);
  return id;
}

export const certificate = (definition: Definition | undefined, id: string) => JSON.stringify([definition ?? null, id]);

function parts(proof: Row | undefined): { definition: string; id: string } | null {
  try {
    const [definition, id] = JSON.parse(String(proof!.schema));
    return Array.isArray(definition) && typeof definition[0] === 'string' && typeof id === 'string' ? { definition: JSON.stringify(definition), id } : null;
  } catch { return null; }
}

/** Certificates used to hold the whole schema each. Rewrites those one at a time, so an
 * interrupted pass continues at the next open, and keeps their cursors and trust. */
async function shrinkCertificates(db: SqlDriver): Promise<void> {
  let signature: string | undefined;
  while (true) {
    const old = (await db.all("SELECT tbl,schema FROM _core_coverage WHERE substr(schema,1,3)='[[[' LIMIT 1"))[0];
    if (!old) return;
    signature ??= (await coverageSchema(db)).signature;
    const { tbl, schema: text } = old;
    let definition: Definition | undefined;
    try { definition = JSON.parse(String(text))[0].find((o: unknown[]) => o[0] === 'table' && o[1] === tbl); } catch {}
    await db.run('UPDATE _core_coverage SET schema=? WHERE tbl=?',
      [certificate(definition, text === signature ? await certifiedSchema(db, signature) : ''), String(tbl)]);
  }
}

/** `id` is the current schema's, null when no certificate was issued under it. */
export function validCoverage(proof: Row | undefined, endpoint: string, id: string | null, pull: unknown): boolean {
  return !!proof && !!id && proof.version === COVERAGE_VERSION && proof.endpoint === endpoint
    && parts(proof)?.id === id && proof.pull === pull;
}

/** Whether a table's pull may continue from its cursor. Unlike validCoverage,
 * only the table's own definition must match: a schema change elsewhere keeps
 * the cursor; replay deletes the proof of every table it touches. */
export function incrementalProof(proof: Row | undefined, endpoint: string, definitions: CoverageSchema['definitions'], pull: unknown): boolean {
  if (!proof || proof.version !== COVERAGE_VERSION || proof.endpoint !== endpoint || proof.pull !== pull) return false;
  const current = definitions.get(String(proof.tbl));
  return !!current && parts(proof)?.definition === JSON.stringify(current);
}

/** Carries a table's certificate across a replayed column change. Only a certificate for
 * exactly the old definition moves, and without a schema id: it stays stale for
 * validation until this round walks the table. */
export async function redefineCoverage(db: SqlDriver, table: string, before: string, after: string): Promise<void> {
  const proof = (await db.all('SELECT schema FROM _core_coverage WHERE tbl=?', [table]))[0];
  if (!proof) return;
  const definition = JSON.parse(parts(proof)?.definition ?? 'null') as Definition | null;
  if (definition?.[3] === before) await db.run('UPDATE _core_coverage SET schema=? WHERE tbl=?', [certificate([...definition.slice(0, 3), after] as Definition, ''), table]);
  else await db.run('DELETE FROM _core_coverage WHERE tbl=?', [table]);
}

/** Tables that may lack rows the hub holds: recent-row windows and tables pulled on demand. */
export async function partialTableNames(db: SqlDriver): Promise<string[]> {
  let onDemand: unknown = [];
  try { onDemand = JSON.parse(String((await db.all("SELECT value FROM main._core_state WHERE key='on_demand_tables'"))[0]?.value ?? '[]')); } catch {}
  return [...new Set([...await windowedTableNames(db), ...(Array.isArray(onDemand) ? onDemand.map(String) : [])])];
}

/** Tables a bound replica has not finished downloading, and did not exclude. */
export async function awaitedTableNames(db: SqlDriver): Promise<string[]> {
  const { tables } = await coverageSchema(db);
  const arrived = new Set([...(await db.all('SELECT tbl FROM main._core_coverage')).map(r => String(r.tbl)), ...await skippedTableNames(db)]);
  return tables.filter(t => !arrived.has(t));
}

/** Read-only, transaction-scoped check. Missing metadata never grants trust. */
export async function coverageProblem(db: SqlDriver, required?: readonly string[]): Promise<string | null> {
  const scope = required ? 'the tables used by validation' : 'every table, including history and provenance';
  const names = new Set((await db.all("SELECT name FROM main.sqlite_master WHERE type='table'")).map(r => r.name));
  if (['_core_state','_sync_state','_core_sync','_core_coverage','_schema_log'].some(t => !names.has(t))) {
    return `Replication coverage is unverified. Complete an unfiltered sync of ${scope}, or use the CLI writer.`;
  }
  const state = new Map((await db.all('SELECT key,value FROM main._core_state')).map(r => [r.key,r.value]));
  const endpoint = state.get('hub');
  const cli = (await db.all("SELECT value FROM main._sync_state WHERE key='hub_url'"))[0]?.value;
  if (typeof endpoint !== 'string' || !endpoint || cli !== endpoint || state.get('coverage_phase') !== 'ready') {
    return `Replication coverage is unverified or a sync is incomplete. Finish a full sync of ${scope} before editing, or use the CLI writer; unbound/imported files are not assumed complete.`;
  }
  const { tables, signature } = await coverageSchema(db);
  if (required?.some(t => !tables.includes(t))) {
    return 'Validation dependencies include an unknown or unsupported table. Sync its schema or use the CLI writer.';
  }
  // Catalog completeness establishes the active rules/properties, including
  // estate guards. History/provenance need proof only when validation reads them.
  const id = schemaId(state.get('coverage_schema'), signature);
  const checked = required ? tables.filter(t => /^catalog_/i.test(t) || required.includes(t)) : tables;
  const proofs = new Map((await db.all('SELECT * FROM main._core_coverage')).map(r => [r.tbl,r]));
  const cursors = new Map((await db.all('SELECT tbl,pull FROM main._core_sync')).map(r => [r.tbl,r.pull]));
  const missing = checked.filter(t => !validCoverage(proofs.get(t),endpoint,id,cursors.get(t)));
  return missing.length ? `Invariant checks require full coverage of ${scope}. Include and fully sync: ${missing.join(', ')}. Coverage is not a current or simultaneous remote snapshot.` : null;
}
