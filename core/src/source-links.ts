import type { SourceLinkArgs, SourceLinkResult } from './contract.generated.ts';
import type { SqlDriver } from './driver.ts';
import { readCatalog } from './catalog.ts';
import { qident } from './validate.ts';
import { parseIrisHref } from './mentions.ts';
import { loadSavedView } from './saved-views.ts';

/** A narrow source parser also works in hosts without the URL global. */
function notionPage(url: string): string | undefined {
  if (url.length > 4096 || /[\s\\\u0000-\u001f\u007f]/.test(url)) return;
  const path = /^https:\/\/(?:notion\.so|www\.notion\.so|app\.notion\.com)\/([^?#]*)(?:[?#].*)?$/i.exec(url)?.[1];
  const last = path?.split('/').at(-1);
  return last?.match(/(?:^|-)([a-f0-9]{32}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i)?.[1].replaceAll('-', '').toLowerCase();
}

// A move may retain a tombstone for history, but live rows always keep their identity.
async function resolveRecord(db: SqlDriver, table: string, row: string): Promise<SourceLinkResult> {
  const catalog = await readCatalog(db);
  const listed = (name: string) => catalog.tables.some(candidate => candidate.id === name);
  const supportsMoves = listed('record_redirects');
  const record = listed(table) && (await db.all(
    `SELECT id${supportsMoves ? ',deleted_at' : ''} FROM ${qident(table)} WHERE id COLLATE BINARY = ? LIMIT 1`, [row]
  ))[0];
  const original = record && record.id === row ? { destination: { table, row } } : {};
  if ((record && record.deleted_at == null) || !supportsMoves) return original;
  const fields = new Set((await db.all("SELECT name FROM pragma_table_info('record_redirects')")).map(column => column.name));
  if (!['source_table','source_row','target_table','target_row','deleted_at'].every(field => fields.has(field))) return original;
  const redirects = await db.all(`SELECT DISTINCT target_table,target_row FROM record_redirects
    WHERE source_table COLLATE BINARY = ? AND source_row COLLATE BINARY = ? AND deleted_at IS NULL LIMIT 2`, [table,row]);
  if (!redirects.length) return original;
  if (redirects.length > 1) throw Error('This record has multiple move destinations.');
  const { target_table, target_row } = redirects[0];
  if (typeof target_table !== 'string' || typeof target_row !== 'string' || !listed(target_table)) return {};
  const target = (await db.all(`SELECT id FROM ${qident(target_table)}
    WHERE id COLLATE BINARY = ? AND deleted_at IS NULL LIMIT 1`, [target_row]))[0];
  return target?.id === target_row ? { destination: { table: target_table, row: target_row } } : {};
}

export async function resolveSourceLink(db: SqlDriver, args: SourceLinkArgs): Promise<SourceLinkResult> {
  if (!args || typeof args !== 'object' || Array.isArray(args) || typeof args.url !== 'string' || Object.keys(args).some(key => key !== 'url')) throw Error('Invalid source link');
  // An explicit local identity is not a URL or a provenance inference. Keep
  // the row ID byte-exact; never decode escapes or normalize case/Unicode.
  // iris:// mention and embed links carry the same identity, percent-encoded.
  const iris = parseIrisHref(args.url);
  if (iris?.kind === 'view') return db.transaction(async () => {
    try {
      const saved = await loadSavedView(db, iris.id);
      return saved.tbl === iris.table && saved.id === iris.id ? { view: { table: iris.table, view: iris.id } } : {};
    } catch { return {}; }
  });
  const direct = iris ? [args.url, iris.table, iris.id] : args.url.length <= 4096
    ? /^([A-Za-z_][A-Za-z0-9_]*)\/([^\s/\\?#\u0000-\u001f\u007f]+)$/.exec(args.url)
    : null;
  if (direct) return db.transaction(async () => {
    const [, table, row] = direct;
    return resolveRecord(db, table, row);
  });
  const page = notionPage(args.url);
  if (!page) return {};
  return db.transaction(async () => {
    const exists = await db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='provenance'");
    if (!exists.length) return {};
    const columns = new Set((await db.all("SELECT name FROM pragma_table_info('provenance')")).map(row=>row.name));
    if (!['from_kind','from_ref','to_kind','to_ref','rel','field','deleted_at'].every(col=>columns.has(col))) throw Error('Source identity metadata is unavailable.');
    const edges = await db.all(`SELECT DISTINCT to_kind,to_ref FROM provenance
      WHERE from_kind IN ('notion','notion_media') AND lower(replace(from_ref,'-',''))=?
      AND rel='imported_from' AND field IS NULL AND deleted_at IS NULL LIMIT 2`, [page]);
    if (edges.length > 1) throw Error('This source has multiple imported destinations. Open the original link or review its source mappings.');
    const edge=edges[0];
    if (!edge || typeof edge.to_kind !== 'string' || typeof edge.to_ref !== 'string') return {};
    return resolveRecord(db, edge.to_kind, edge.to_ref);
  });
}
