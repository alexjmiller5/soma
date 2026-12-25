import { literal, qident } from './validate.js';

export const MAX_DELIVERY_BYTES = 1_048_576;
export const MAX_EVENT_BYTES = MAX_DELIVERY_BYTES - 4096;
const now = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const revision = (alias, hasHubAt, updated=`${alias}.updated_at`) => `json_object('updated_at',${updated},'hub_at',${hasHubAt ? `${alias}.hub_at` : 'NULL'})`;

// Persisted triggers use only literal selectors and OLD/NEW. They run in every
// writing transaction, including derives, direct SQL and physical deletions.
export function subscriptionTriggers(id, sources) {
  return sources.flatMap((source, index) => ['INSERT','UPDATE','DELETE'].map(operation => {
    if (source.version!==undefined && source.version!==2 && source.version!==3) throw new Error('invalid subscription trigger version');
    const lifecycle=source.version>=2 && source.lifecycle===true;
    const row = operation === 'DELETE' ? 'OLD' : 'NEW';
    const oldValue = column => operation === 'INSERT' ? 'NULL'
      : `CASE WHEN OLD.deleted_at IS NULL THEN OLD.${qident(column)} END`;
    const newValue = column => operation === 'DELETE' ? 'NULL' : `CASE WHEN NEW.deleted_at IS NULL THEN NEW.${qident(column)} END`;
    const changed = source.columns.map(column => `${oldValue(column)} IS NOT ${newValue(column)}`).join(' OR ');
    const transition=operation==='INSERT'?'NEW.deleted_at IS NULL':operation==='DELETE'?'OLD.deleted_at IS NULL'
      :'(OLD.deleted_at IS NULL) IS NOT (NEW.deleted_at IS NULL)';
    const observed=lifecycle?`${changed} OR (${transition})`:changed;
    const item = column => `json_object('column',${literal(column)},'old_value',${oldValue(column)},'new_value',${newValue(column)})`;
    // Version 3 avoids one compound-SELECT term per column: D1 allows five.
    // Versions 2 and earlier keep their persisted SQL byte for byte.
    const changes = source.version===3
      ? `(SELECT json_group_array(json(value)) FROM json_each(json_array(${source.columns.map(column =>
        `CASE WHEN ${oldValue(column)} IS NOT ${newValue(column)} THEN ${item(column)} END`).join(',')})) WHERE type<>'null')`
      : `(SELECT json_group_array(json(item)) FROM (${source.columns.map(column =>
        `SELECT ${item(column)} AS item WHERE ${oldValue(column)} IS NOT ${newValue(column)}`
      ).join(' UNION ALL ')}))`;
    const kind = operation === 'UPDATE'
      ? (lifecycle?"CASE WHEN NEW.deleted_at IS NOT NULL THEN 'delete' WHEN OLD.deleted_at IS NOT NULL THEN 'restore' ELSE 'update' END"
        :"CASE WHEN NEW.deleted_at IS NOT NULL THEN 'delete' ELSE 'update' END")
      : literal(operation.toLowerCase());
    const before = operation === 'INSERT' ? 'NULL' : revision('OLD', source.hasHubAt);
    // The canonical clock runs before or after this AFTER trigger. NEW remains
    // the outer row image in either order. SQLite 'now' is stable for the entire
    // sqlite3_step(), so project that clock's exact final value without changing
    // source data or relying on undocumented trigger creation order.
    const updated=operation==='UPDATE' && source.hasClock
      ? `CASE WHEN NEW.updated_at=OLD.updated_at THEN ${now} ELSE NEW.updated_at END` : 'NEW.updated_at';
    const after = operation === 'DELETE' ? 'NULL' : `CASE WHEN NEW.deleted_at IS NULL THEN ${revision('NEW', source.hasHubAt, updated)} END`;
    const payload = `json_object('operation',${kind},'source',json_object('table',${literal(source.table)},'row_id',CAST(${row}.id AS TEXT),'before_revision',${before},'after_revision',${after}),'changes',json(${changes}))`;
    // Conservatively account for ID/sequence/time fields and delivery punctuation.
    const bytes = `(length(CAST(${payload} AS BLOB)) + 256)`;
    const active = `id=${literal(id)} AND state IN ('active','paused')`;
    const name = `_change_${id.replaceAll('-','')}_${index}_${operation.toLowerCase()}`;
    const sql = `CREATE TRIGGER ${qident(name)} AFTER ${operation} ON ${qident(source.table)}
      WHEN (${observed}) AND EXISTS (SELECT 1 FROM _change_subscriptions WHERE ${active})
      BEGIN
        SELECT RAISE(ABORT,'life_outbox_event_size') WHERE ${bytes} > ${MAX_EVENT_BYTES};
        SELECT RAISE(ABORT,'life_outbox_capacity') WHERE EXISTS (
          SELECT 1 FROM _change_subscriptions WHERE ${active} AND
          (pending_event_count >= max_pending_events OR pending_byte_count + ${bytes} > max_pending_bytes OR last_seq >= 9223372036854775807));
        UPDATE _change_subscriptions SET last_seq=last_seq+1,
          pending_event_count=pending_event_count+1,pending_byte_count=pending_byte_count+${bytes}
          WHERE ${active};
        INSERT INTO _change_events(subscription_id,seq,event_id,recorded_at,payload_json,accounted_bytes)
          SELECT id,last_seq,lower(hex(randomblob(16))),${now},${payload},${bytes}
          FROM _change_subscriptions WHERE ${active};
      END`;
    return {name,table:source.table,sql};
  }));
}

const RECORDING = /^_change_([0-9a-f]{32})_\d+_(insert|update|delete)$/;
const SUBSCRIPTIONS = "SELECT 1 FROM sqlite_master WHERE type='table' AND name='_change_subscriptions'";
const SUBSCRIPTION = "SELECT id,trigger_sources_json FROM _change_subscriptions WHERE replace(id,'-','')=?";
// What trustedSubscriptionTrigger reads for the recording triggers among these
// schema object names, as checkedReads.prefetch items.
export const subscriptionReads = (names) => {
  const ids = new Set([...names].map((name) => RECORDING.exec(name)?.[1]).filter(Boolean));
  return ids.size && names.has('_change_subscriptions') ? [[SUBSCRIPTIONS, [], true], ...[...ids].map((id) => [SUBSCRIPTION, [id], true])] : [];
};

export async function trustedSubscriptionTrigger(db, trigger) {
  const match = RECORDING.exec(trigger.name);
  if (!match) return false;
  if (!await db.prepare(SUBSCRIPTIONS).first()) return false;
  const row = await db.prepare(SUBSCRIPTION).bind(match[1]).first();
  if (!row) return false;
  const expected=subscriptionTriggers(row.id,JSON.parse(row.trigger_sources_json)).find(t=>t.name===trigger.name);
  return expected?.table===trigger.tbl_name && expected.sql===trigger.sql;
}
