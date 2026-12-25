// Minimal D1-shaped wrapper over bun:sqlite, so hub logic (validate.js,
// index.js routes) can be tested locally without a real D1 binding.
import { Database } from "bun:sqlite";

export class D1Shim {
  constructor(path = ":memory:") {
    this.db = new Database(path);
  }
  prepare(sql) {
    const query = () => this.db.query(sql);
    let args = [];
    return {
      sql, // lets a test pick out one batch by its statements
      bind(...a) { args = a; return this; },
      async all() { return { results: query().all(...args) }; },
      async first() { return query().get(...args) ?? null; },
      async raw({columnNames=false} = {}) {
        const stmt=query(), rows=stmt.values(...args);
        return columnNames ? [stmt.columnNames,...rows] : rows;
      },
      async run() { return { results: query().all(...args) }; },
    };
  }
  // D1's batch: every statement in one transaction, in order. D1 runs one
  // batch at a time, so batches sent together wait their turn here too.
  batch(stmts) {
    const run = () => this.transaction(stmts);
    return (this.turn = (this.turn ?? Promise.resolve()).then(run, run));
  }
  async transaction(stmts) {
    this.db.exec("BEGIN");
    try {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
}
