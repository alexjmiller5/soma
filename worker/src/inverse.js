// Mirrored reference pairs on the hub, the authority for both sides of a link.
// `claimPaired` decides what a pushed paired cell claims; `mirrorPlan` carries
// every accepted change onto the rows it names, in the committing batch.
import { ident, qident, validEditTimestamp } from '../../core/src/validate.ts';
import { cellValue, linkIds, mirrorChange, mirroredIds, paired, partners, single } from '../../core/src/inverse.ts';
import { SCHEMA, propertiesFor, propertyReads, storedById } from './validate.js';
import { STORED_EVENTS } from './history.js';

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
// The tables each table's pairs pointed at on this isolate's last push, so
// their catalogs can travel with the push's own. A stale entry costs one round trip.
const partnerTables = new Map();
export const pairedReads = table => propertyReads(partnerTables.get(table) ?? []);
// The smallest revision that every replica holding `stamp` will accept.
const later = stamp => validEditTimestamp(stamp) ? new Date(Date.parse(stamp) + 1).toISOString() : new Date().toISOString();
const sameIds = (a, b) => a.length === b.length && a.every((id, i) => id === b[i]);
const mirrorOf = async (view, p) => (await propertiesFor(view, p.ref_table)).find(q => q.col === p.inverse);

// A pushed value for a paired cell is a claim only when the writer edited that
// cell. Replicas attach the original history event of every edit, and the hub
// keeps each event it applies, so an unseen event is exactly one edit: it is
// applied as a delta (what it added and removed) on top of the hub's value,
// whatever the row's revision, so links added on two offline devices both
// survive. A cell with no unseen event on a row the push does carry events
// for keeps the hub's value: it is an echo of a mirror the replica wrote
// locally, or of a stale pull. A row pushed with no events at all comes from
// a writer that keeps no history (an API client): its cell is a claim in
// full, under the row's revision. A new row claims its cell in full. Ids naming no row yet are left for that
// row's own arrival, which mirrors them back.
// `also(cols)` lists reads the caller makes next, given the columns decided
// here: they share the one round trip this needs for the linked rows.
export async function claimPaired(view, table, rows, originals, history, also = () => []) {
  if (!rows.length) return rows;
  const sides = [], pairs = (await propertiesFor(view, table)).filter(paired);
  // Every D1 call is a round trip: the push has read the schema, the stored
  // rows and its attached events, so those answers are asked for as it asked.
  const targets = [...new Set(pairs.map(p => p.ref_table))];
  partnerTables.set(table, targets);
  if (pairs.length) await view.prefetch?.(propertyReads(targets));
  for (const p of pairs) if (partners(p, await mirrorOf(view, p))) sides.push(p);
  const tables = new Set((await view.prepare(SCHEMA).all()).results.filter(object => object.type === 'table').map(object => object.name));
  if (!sides.length || !tables.has(table)) return rows;
  const stored = await storedById(view, table, rows);
  const cols = new Set(sides.map(p => p.col)), ids = new Set(rows.map(row => row.id));
  const events = history.filter(e => e && typeof e.id === 'string' && e.tbl === table && cols.has(e.col) && stored.has(e.row_id)
    && ['old', 'new'].every(c => e[c] === null || typeof e[c] === 'string'));
  const seen = new Set();
  if (events.length && tables.has('history')) {
    const {results} = await view.prepare(STORED_EVENTS).bind(JSON.stringify(history.filter(e => e && ids.has(e.row_id)).map(e => e.id))).all();
    for (const e of results) seen.add(e.id);
  }
  const fresh = events.filter(e => !seen.has(e.id));
  const replica = new Set(history.filter(e => e && e.tbl === table).map(e => e.row_id));
  const known = new Map();
  const named = new Map(sides.map(p => [p.col, new Set([
    ...rows.flatMap(row => linkIds(p, (originals.get(row.id) ?? row)[p.col])),
    ...fresh.filter(e => e.col === p.col).flatMap(e => linkIds(p, e.new)),
  ])]));
  const linked = p => [`SELECT id FROM ${qident(p.ref_table)} WHERE id IN (SELECT value FROM json_each(?))`, [JSON.stringify([...named.get(p.col)])], false];
  await view.prefetch?.([...sides.filter(p => named.get(p.col).size && tables.has(p.ref_table)).map(linked), ...also(cols)]);
  for (const p of sides) {
    if (!named.get(p.col).size || !tables.has(p.ref_table)) continue;
    const [sql, args] = linked(p);
    const {results} = await view.prepare(sql).bind(...args).all();
    // A self relation may name a row that arrives in this same push.
    known.set(p.col, new Set([...results.map(row => row.id), ...(p.ref_table === table ? rows.map(row => row.id) : [])]));
  }
  const present = (p, ids) => ids.filter(id => known.get(p.col)?.has(id) ?? true);
  return rows.map(row => {
    const live = stored.get(row.id), pushed = originals.get(row.id) ?? row, claims = {};
    let diverged = false;
    row = {...row};
    for (const p of sides) {
      const c = p.col;
      if (!live) {
        if (!Object.hasOwn(row, c)) continue;
        const ids = linkIds(p, row[c]), kept = present(p, ids);
        if (kept.length !== ids.length) { row[c] = cellValue(p, kept); diverged = true; }
        continue;
      }
      const held = linkIds(p, live[c]);
      let ids = held;
      for (const e of fresh.filter(e => e.row_id === row.id && e.col === c)) {
        const before = linkIds(p, e.old), after = linkIds(p, e.new);
        if (p.type === 'ref') {
          if (!after.length) ids = sameIds(ids, before) ? [] : ids;
          else if (present(p, after).length) ids = after;
        } else {
          const added = present(p, after).filter(id => !before.includes(id) && !ids.includes(id));
          ids = [...ids.filter(id => !before.includes(id) || after.includes(id)), ...added];
          // An ordered list takes the order an edit set: the ids the edit left
          // trade the places they hold. A plain append or removal sets none.
          const appended = [...before.filter(id => after.includes(id)), ...after.filter(id => !before.includes(id))];
          if (p.ordered && !sameIds(after, appended)) {
            const placed = after.filter(id => ids.includes(id));
            ids = ids.map(id => after.includes(id) ? placed.shift() : id);
          }
        }
      }
      const has = Object.hasOwn(pushed, c);
      if (has && !replica.has(row.id) && row.updated_at > live.updated_at) ids = present(p, linkIds(p, pushed[c]));
      const agrees = has && sameIds(linkIds(p, pushed[c]), ids);
      delete row[c];
      if (!sameIds(ids, held)) claims[c] = agrees ? pushed[c] : cellValue(p, ids);
      if (has && !agrees) diverged = true;
    }
    if (live) {
      // A delta outlives a stale revision, but only its cells do. A writer
      // whose copy now differs gets a later revision, so its next pull takes the hub's row.
      const stale = !(row.updated_at > live.updated_at);
      if (Object.keys(claims).length) {
        row = stale ? {id: row.id, updated_at: later(live.updated_at), ...claims}
          : {...row, ...claims, updated_at: diverged ? later(row.updated_at) : row.updated_at};
      } else if (diverged && !stale) row.updated_at = later(row.updated_at);
    } else if (diverged) row.updated_at = later(row.updated_at);
    stored.set(row.id, {...live, ...row});
    return row;
  });
}

// About 30,000 row ids, well inside D1's 2 MB value limit.
const CELL_BYTES = 1_100_000;
const LINK_BUDGET = 30_000;

// Counterpart writes for the accepted transitions of one checked write: system
// writes that run after the write's own triggers are gone (no history, no
// approval), stamped so every replica pulls them. Their reads join the write's
// read guards. Null when nothing paired changed.
export async function mirrorPlan(view, db, table, props, transitions, jsonChunks) {
  const final = new Map(transitions.filter(t => t.after).map(t => [t.after.id, t.after]));
  const catalog = new Map([[table, props]]);
  const propsOf = async name => {
    if (!catalog.has(name)) catalog.set(name, await propertiesFor(view, name));
    return catalog.get(name);
  };
  const deltas = [];
  for (const t of transitions) for (const p of props) {
    if (!t.after || !paired(p)) continue;
    const lifecycle = (t.before?.deleted_at != null) !== (t.after.deleted_at != null);
    if (!lifecycle && (t.before?.[p.col] ?? null) === (t.after[p.col] ?? null)) continue;
    if (t.before?.[p.col] == null && t.after[p.col] == null) continue;
    const q = (await propsOf(p.ref_table)).find(o => o.col === p.inverse);
    if (!partners(p, q)) continue;
    const before = mirroredIds(p, q, t.before), after = mirroredIds(p, q, t.after);
    if (!sameIds(before, after)) deltas.push({p, q, x: t.after.id, before, after,
      restoring: lifecycle && t.after.deleted_at == null});
  }
  if (!deltas.length) return null;
  // Every linked row is read; past the budget the client retries in halves.
  if (deltas.reduce((n, d) => n + d.before.length + d.after.length, 0) > LINK_BUDGET) throw new Error('life_write_budget');
  const physical = new Map();
  const columnsOf = async name => {
    if (!physical.has(name)) physical.set(name, new Set((await view.prepare('SELECT name FROM pragma_table_info(?)').bind(name).all()).results.map(c => c.name)));
    return physical.get(name);
  };
  // Each row as it stands once this write's own statements have run.
  const rows = new Map(), key = (name, id) => JSON.stringify([name, id]);
  const load = async (name, ids) => {
    const need = [...new Set(ids)].filter(id => !rows.has(key(name, id)));
    if (!need.length) return;
    const columns = await columnsOf(name), found = new Map();
    if (columns.has('id') && columns.has('updated_at')) {
      const cols = (await propsOf(name)).filter(p => paired(p) && columns.has(p.col)).map(p => p.col);
      const {results} = await view.prepare(`SELECT id,updated_at${cols.map(c => ',' + qident(c)).join('')} FROM ${qident(name)}
        WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(need)).all();
      for (const row of results) found.set(row.id, row);
    }
    for (const id of need) {
      const written = name === table ? final.get(id) : null;
      rows.set(key(name, id), found.has(id) || written ? {...found.get(id), ...written} : null);
    }
  };
  const dirty = new Map();
  const store = {
    async get(p, id) {
      await load(p.tbl, [id]);
      const row = rows.get(key(p.tbl, id));
      return row && Object.hasOwn(row, p.col) ? linkIds(p, row[p.col]) : null;
    },
    async set(p, id, ids) {
      const k = key(p.tbl, id);
      rows.get(k)[p.col] = cellValue(p, ids);
      if (!dirty.has(k)) dirty.set(k, {name: p.tbl, id, cols: new Set()});
      dirty.get(k).cols.add(p.col);
    },
  };
  // Two bulk reads cover the usual write; the store loads any row they miss.
  for (const name of new Set(deltas.map(d => d.q.tbl))) {
    await load(name, deltas.filter(d => d.q.tbl === name).flatMap(d => [...d.before, ...d.after]));
  }
  // Only a single-valued counterpart can displace a previous holder.
  // Appending to a list must not read and guard every sibling row.
  const replacements = deltas.filter(d => single(d.q));
  for (const name of new Set(replacements.map(d => d.p.tbl))) {
    const holders = [];
    for (const d of replacements) if (d.p.tbl === name) for (const y of d.after) holders.push(...(await store.get(d.q, y) ?? []));
    await load(name, holders);
  }
  for (const d of deltas) {
    const full = await mirrorChange(store, d.p, d.q, d.x, d.before, d.after, d.restoring);
    if (full) throw Object.assign(new Error('life_inverse_max'), {inverse: {col: d.p.col, message: full}});
  }
  const shapes = new Map();
  for (const {name, id, cols} of dirty.values()) {
    const row = rows.get(key(name, id)), list = [...cols].sort(), shape = key(name, list);
    if (!shapes.has(shape)) shapes.set(shape, {name, cols: list, rows: []});
    shapes.get(shape).rows.push({id, updated_at: later(row.updated_at), ...Object.fromEntries(list.map(c => [c, row[c]]))});
  }
  const statements = [];
  for (const {name, cols, rows: list} of shapes.values()) {
    // A list too long for one JSON chunk binds its cells directly, up to the cell limit.
    const long = list.filter(r => !jsonChunks([r])), chunks = jsonChunks(list.filter(r => !long.includes(r)));
    if (long.some(r => cols.some(c => String(r[c] ?? '').length > CELL_BYTES))) throw new Error('life_write_budget');
    const stamp = (await columnsOf(name)).has('hub_at') ? `,"hub_at"=${NOW}` : '';
    for (const r of long) statements.push(db.prepare(`UPDATE ${qident(name)} SET ${[...cols, 'updated_at'].map(c => `${qident(c)}=?`).join(',')}${stamp} WHERE id=?`)
      .bind(...cols.map(c => r[c]), r.updated_at, r.id));
    const sets = [...cols, 'updated_at'].map(c => `${qident(c)}=json_extract(j.value,'$.${ident(c)}')`);
    if (stamp) sets.push(stamp.slice(1));
    for (const chunk of chunks) statements.push(db.prepare(`UPDATE ${qident(name)} SET ${sets.join(',')}
      FROM json_each(?) AS j WHERE ${qident(name)}.id=json_extract(j.value,'$.id')`).bind(chunk));
  }
  return {statements, tables: [...new Set([...shapes.values()].map(s => s.name))]};
}
