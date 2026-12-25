// Mirrored reference pairs: `X.a` (ref_table Y, inverse b) and `Y.b` (ref_table
// X, inverse a) store one link on both rows. This is the one rule every
// JavaScript writer applies (core's local writer, the hub); the Python writer's
// `catalog._mirror` is its mirror image.

import { asList, type Property, type Row } from './validate.ts';

const REFERENCES = ['ref', 'multi_ref'];

/** A cataloged reference column that names a mirror column. */
export const paired = (p: Property): boolean =>
  typeof p.inverse === 'string' && !!p.inverse && typeof p.ref_table === 'string' && !!p.ref_table && REFERENCES.includes(p.type ?? '');

/** q is p's mirror only when it points straight back. */
export const partners = (p: Property, q: Property | null | undefined): q is Property =>
  !!q && paired(p) && paired(q) && q.tbl === p.ref_table && q.col === p.inverse
  && q.ref_table === p.tbl && q.inverse === p.col && !(q.tbl === p.tbl && q.col === p.col);

/** Does this side hold one target at most? */
export const single = (p: Property): boolean => p.type === 'ref' || p.max_items === 1;

export function linkIds(p: Property, value: unknown): string[] {
  if (value === null || value === undefined || value === '') return [];
  if (p.type === 'ref') return [String(value)];
  return (asList(value) ?? []).filter((id): id is string => typeof id === 'string');
}

/** Only live rows contribute list entries. Scalar pointers survive target deletion. */
export function mirroredIds(p: Property, q: Property, row: Row | null): string[] {
  return q.type === 'multi_ref' && row?.deleted_at != null ? [] : linkIds(p, row?.[p.col]);
}

/** Stored form shared by every writer: a scalar, or compact JSON. */
export function cellValue(p: Property, ids: string[]): string | null {
  if (p.type === 'ref') return ids.at(-1) ?? null;
  return JSON.stringify(ids);
}

export type LinkStore = {
  /** The ids a row's cell holds; null when the row does not exist (never mirrored). */
  get(p: Property, id: string): Promise<string[] | null>;
  /** An engine write: no history, no new claim by the writer. */
  set(p: Property, id: string, ids: string[]): Promise<void>;
};

/** Carry one cell's change (row x of p, before -> after) onto the rows it names.
 * A list appends; a single holder is replaced and its previous holder lets go.
 * Returns a message when a counterpart list is full, else null. */
export async function mirrorChange(store: LinkStore, p: Property, q: Property, x: string, before: string[], after: string[], restoring = false): Promise<string | null> {
  for (const y of before) {
    if (after.includes(y)) continue;
    const held = await store.get(q, y);
    if (held?.includes(x)) await store.set(q, y, held.filter(id => id !== x));
  }
  for (const y of after) {
    if (before.includes(y)) continue;
    const held = await store.get(q, y);
    if (!held || held.includes(x)) continue;
    if (single(q) && !(restoring && q.type === 'multi_ref')) {
      for (const previous of held) {
        const theirs = await store.get(p, previous);
        if (theirs?.includes(y)) await store.set(p, previous, theirs.filter(id => id !== y));
      }
      await store.set(q, y, [x]);
    } else if (q.max_items && held.length >= q.max_items) {
      return `${q.tbl}.${q.col} of ${y} allows at most ${q.max_items}.`;
    } else await store.set(q, y, [...held, x]);
  }
  return null;
}
