// The relative `tomorrow` operand: the policy day after today, including across DST.
import { Database } from 'bun:sqlite';
import { afterEach, expect, test } from 'bun:test';
import { compileReadQuery, compileView, validateCalendarContext, validateView, type View } from '../src/view.ts';

const dbs: Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
function fixture(rows: [string, string | null][]) {
  const db = new Database(':memory:'); dbs.push(db);
  db.exec('CREATE TABLE items(id TEXT PRIMARY KEY,due TEXT,deleted_at TEXT)');
  for (const [id, due] of rows) db.query('INSERT INTO items VALUES (?,?,NULL)').run(id, due);
  return (view: Partial<View>) => {
    const q = compileView({ table: 'items', ...view } as View, [{ col: 'due', type: 'date_or_datetime' }]);
    return (db.query(q.sql).all(...q.params) as { id: string }[]).map(r => r.id).sort();
  };
}
const properties = [{ col: 'due', type: 'date_or_datetime' }];

// New York, a 03:00 day start; Nov 1 2026 is the 25-hour fall-back day.
const calendar = {
  today: '2026-10-31', start: '2026-10-31T07:00:00.000Z', end: '2026-11-01T07:00:00.000Z',
  tomorrowEnd: '2026-11-02T08:00:00.000Z', localStart: '2026-10-31T03:00', localEnd: '2026-11-01T03:00',
};
const rows: [string, string | null][] = [
  ['today', '2026-10-31'], ['tomorrow', '2026-11-01'], ['after', '2026-11-02'],
  ['local-today', '2026-11-01T02:00'], ['local-tomorrow', '2026-11-01T03:00'], ['local-late', '2026-11-02T02:59'],
  ['local-after', '2026-11-02T03:00'], ['instant-today', '2026-11-01T06:59:00.000Z'],
  ['instant-tomorrow', '2026-11-01T07:00:00.000Z'], ['instant-last', '2026-11-02T07:59:00.000Z'],
  ['instant-after', '2026-11-02T08:00:00.000Z'], ['month-end', null],
];

test('relative tomorrow matches the next policy day, 25 hours across fall back', () => {
  const ids = fixture(rows);
  const tomorrow = (op: string) => ids({ calendar, filters: [{ column: 'due', op, relative: 'tomorrow' }] as View['filters'] });
  expect(tomorrow('eq')).toEqual(['instant-last', 'instant-tomorrow', 'local-late', 'local-tomorrow', 'tomorrow']);
  expect(tomorrow('lt')).toEqual(['instant-today', 'local-today', 'today']);
  expect(tomorrow('gt')).toEqual(['after', 'instant-after', 'local-after']);
  expect(tomorrow('lte')).toEqual(['instant-last', 'instant-today', 'instant-tomorrow', 'local-late', 'local-today', 'local-tomorrow', 'today', 'tomorrow']);
  expect(tomorrow('ne')).toEqual(['after', 'instant-after', 'instant-today', 'local-after', 'local-today', 'today']);
});

test('relative tomorrow crosses a month end in date-only and local values', () => {
  const ids = fixture([['first', '2032-11-01'], ['local', '2032-11-01T09:00'], ['next', '2032-11-02']]);
  const c = { today: '2032-10-31', start: '2032-10-31T07:00:00.000Z', end: '2032-11-01T07:00:00.000Z',
    tomorrowEnd: '2032-11-02T08:00:00.000Z', localStart: '2032-10-31T03:00', localEnd: '2032-11-01T03:00' };
  expect(ids({ calendar: c, filters: [{ column: 'due', op: 'eq', relative: 'tomorrow' }] as View['filters'] })).toEqual(['first', 'local']);
});

test('relative tomorrow needs the host to say where tomorrow ends', () => {
  const { tomorrowEnd: _, ...older } = calendar;
  expect(() => compileView({ table: 'items', calendar: older, filters: [{ column: 'due', op: 'eq', relative: 'tomorrow' }] } as View, properties))
    .toThrow('Relative tomorrow query requires tomorrowEnd');
  expect(() => validateView({ table: 'items', filters: [{ column: 'due', op: 'eq', relative: 'tomorrow' }] } as View, properties)).not.toThrow();
  expect(() => validateCalendarContext({ ...calendar, tomorrowEnd: calendar.end })).toThrow('Invalid calendar context');
  expect(() => validateCalendarContext({ ...calendar, tomorrowEnd: '2026-11-03T08:00:00.000Z' })).toThrow('Invalid calendar context');
});

test('read plans bind tomorrow as named calendar slots in SQL order', () => {
  const plan = compileReadQuery({ table: 'items', columns: ['id'], filters: [{ column: 'due', op: 'eq', relative: 'tomorrow' }] } as View, properties, 'list');
  expect(plan.parameters.filter(p => p.kind === 'calendar').map(p => (p as { slot: string }).slot))
    .toEqual(['today', 'localEnd', 'localEnd', 'localEnd', 'end', 'tomorrowEnd']);
});
