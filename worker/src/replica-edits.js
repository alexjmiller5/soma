import { asList, qident, same, validEditTimestamp } from '../../core/src/validate.ts';
import { liveRef, propertiesFor } from './validate.js';

const managed = new Set(['id', 'created_at', 'updated_at', 'hub_at', 'deleted_at']);
const cell = value => value === null || typeof value === 'string' ||
  (typeof value === 'number' && Number.isFinite(value));

/** A merge request carries exactly the changed fields and their original values. */
export function editBases(value, rows) {
  if (value === undefined) return new Map();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const byId = new Map(rows.map(row => [row.id, row]));
  if (byId.size !== rows.length) return null;
  const bases = new Map(Object.entries(value));
  for (const [id, base] of bases) {
    const row = byId.get(id);
    if (!row || !base || typeof base !== 'object' || Object.keys(base).length !== (base.strict === true ? 3 : 2) ||
      !validEditTimestamp(base.updated_at) ||
      !base.fields || typeof base.fields !== 'object' || Array.isArray(base.fields) ||
      Object.keys(row).length !== Object.keys(base.fields).length + 2 ||
      Object.entries(base.fields).some(([col, value]) =>
        managed.has(col) || !cell(value) || !Object.hasOwn(row, col) || !cell(row[col]))) return null;
  }
  return bases;
}

/** Run against the same guarded reads as validation and the D1 committing batch. */
export async function reconcileEdits(view, table, rows, bases, history) {
  const ids = rows.filter(row => bases.has(row.id)).map(row => row.id);
  if (!ids.length) return {rows, rejected: [], issues: []};
  const {results} = await view.prepare(`SELECT * FROM ${qident(table)}
    WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).all();
  const current = new Map(results.map(row => [row.id, row]));
  const properties = new Map((await propertiesFor(view, table)).map(property => [property.col, property]));
  const proposed = [], rejected = [], issues = [];
  async function alreadyReceived(row, col, value) {
    // A successful older send may have lost its acknowledgment. A matching
    // original history receipt lets the newer local edit build on that send.
    const expected = value == null ? null : String(value);
    const candidates = history.filter(event => event.tbl === table && event.row_id === row.id &&
      event.col === col && event.hub_at == null && event.new === expected &&
      event.updated_at < row.updated_at).map(event => event.id);
    if (!candidates.length || !await view.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='history'").first())
      return false;
    return !!await view.prepare(`SELECT 1 FROM history WHERE tbl=? AND row_id=? AND col=? AND new IS ?
      AND id IN (SELECT value FROM json_each(?))`).bind(table,row.id,col,expected,JSON.stringify(candidates)).first();
  }
  for (const row of rows) {
    const base = bases.get(row.id);
    if (!base) { proposed.push(row); continue; }
    const live = current.get(row.id);
    if (!live || live.deleted_at !== null || !validEditTimestamp(live.updated_at)) {
      rejected.push({id: row.id, col: null, rule: 'deleted', message: 'This record was deleted or is unavailable.'});
      continue;
    }
    const patch = {id: row.id, updated_at: row.updated_at};
    for (const [col, previous] of Object.entries(base.fields)) {
      if (!Object.hasOwn(live, col)) {
        rejected.push({id: row.id, col, rule: 'column', message: 'This field is unavailable.'});
        continue;
      }
      // Preserve a concurrent authoritative edit to the same field. The
      // original offline attempt is still committed to edit history.
      if (same(live[col], row[col])) continue;
      if (!same(live[col], previous) && (base.strict || !await alreadyReceived(row,col,live[col]))) {
        if (base.strict) rejected.push({id:row.id, col, rule:'field-conflict',
          message:'Both replicas edited this field. Review the pending local change.'});
        continue;
      }
      const property = properties.get(col);
      let next = row[col];
      if (property?.ref_table && ['ref','multi_ref'].includes(property.type) && next != null && next !== '') {
        const references = property.type === 'multi_ref' ? asList(next) : [next];
        if (references?.length) {
          const {results: liveRefs} = await view.prepare(`SELECT value AS id FROM json_each(?) AS j
            WHERE ${liveRef(property.ref_table, 'j.value')}`).bind(JSON.stringify(references)).all();
          const liveIds = new Set(liveRefs.map(ref => ref.id));
          const available = references.filter(id => liveIds.has(id));
          if (available.length !== references.length) {
            const message = 'The linked record was deleted or is unavailable.';
            if (base.strict) {
              rejected.push({id:row.id, col, rule:'field-conflict', message});
              continue;
            }
            issues.push({id: row.id, col, message: property.required ? message + ' Choose another record.' : message});
            if (property.type === 'ref' || available.length < (property.min_items || Number(Boolean(property.required)))) continue;
            next = JSON.stringify(available);
          }
        }
      }
      patch[col] = next;
    }
    if (rejected.some(failure => failure.id === row.id)) continue;
    // Preserve arrival ordering after incorporating a remote change. A retry
    // of an already applied edit with a newer hub revision can remain a no-op.
    const changed = Object.keys(patch).length > 2;
    const rebased = (base.strict && changed && live.updated_at >= row.updated_at) || live.updated_at !== base.updated_at ||
      Object.keys(patch).length !== Object.keys(base.fields).length + 2;
    if (rebased && (changed || live.updated_at <= row.updated_at)) {
      const revision = Math.max(Date.parse(live.updated_at), Date.parse(row.updated_at));
      const stamped = new Date(revision + 1).toISOString();
      if (!validEditTimestamp(stamped)) {
        rejected.push({id: row.id, col: null, rule: 'type', message: 'Invalid reconciled edit revision.'});
        continue;
      }
      patch.updated_at = stamped;
    }
    proposed.push(patch);
  }
  return {rows: proposed, rejected, issues};
}
