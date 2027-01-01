import { outdatedDefinitions, ensureColumnsTable, replayDDL } from './columns-table.js';
import { editBases } from './replica-edits.js';
import faviconPng from '../public/favicon.png';
import faviconSvg from '../public/favicon.svg';
import { deleteRow } from './delete.js';
import {archiveIndexed,enableStreamIndex,indexedRecords,repairStreamIndexes} from './stream-index.js';
// soma hub: the sync service. Speaks the narrow sync protocol over HTTP,
// keeps the canonical replica in D1, and writes tiered SQL backups to R2.
//
// Auth is deliberately behind one seam (`authenticate`): today a shared bearer
// token identifies the single tenant. Swapping in real per-user accounts means
// changing that function and nothing else — no route, no query, no sync logic
// knows how the caller was authenticated.

import { pushChecked, pushReads, queryBudget, checkedReads, readGuards } from "./write.js";
import {pushConfiguration,pushCapability,pushRegistrationRoute,handlePushRegistration} from './apple-push.js';
import {handleCreation,creationCapability,hasCreationScope,creationPolicies,creationGrant} from "./creation.js";
import {captureGateway,captureCapability} from './capture-gateway.js';
import {intake,intakeCapability,intakeHealthy,intakeSubject} from './intake.js';
import {rowsQuery} from './rows-query.js';
import {rowsTotals} from './rows-totals.js';
import {restrictedTables,restrictedColumns,restrictedRead,currentRestrictions,mentionsRestricted} from './restricted-tables.js';
import {consumerConfig, catalogProjection} from './consumer-config.js';
import {profileReferences} from './enrollment-profile.js';
import { patchChecked } from "./patch.js";
import { editAuditWriter } from "./edit-audit.js";
import { PURGES, applyPurges, markersFor, purgeIndex, uncovered } from "./purge.js";
import { deriveRows, deriveStale, sweep } from "./derive.js";
import { ident, qident, sha256hex, validatePush, validEditTimestamp, writerName } from "./validate.js";
import { TOKENS_TABLE, ensureAuthReady, hashToken, authorityStatement, readGovernanceAuthority, governanceAuthorityStatement, governanceAuthority } from "./auth.js";
import { governanceOperation, governanceFailure } from './governance-protocol.js';
import { ensureEvidenceStorage } from './governance-evidence.js';
import {assertGenericBody,assertGenericDDL,assertGenericStateBatched,schemaStamp} from './governance-isolation.js';
import {handleGovernance} from './governance.js';
import {handleChangesetGovernance,canChangeset,changesetGovernanceLimits} from './changeset-governance.js';
import {ensureChangesetStorage} from './changeset-store.js';
import {configuration as governanceConfiguration,limits as governanceLimits} from './governance-preview.js';
import {ensureProposalStorage} from './governance-proposals.js';
import { isMultipart, multipartFile, putFile, deleteFile, rehomeFile, fileHeaders, listFiles, privateStreamKey } from "./files.js";
import { ensureUsage, notify } from "./usage.js";
import { changesRoute, issueTicket, markChanged, socketTicket, socketToken, withChangeSignal } from "./changes.js";
import { backup } from "./backup.js";
import { backupsAllowed, handleBackups } from "./backups.js";
import { handleLogin, loginPath } from "./login.js";
import { applySubscriptionSchema, handleSubscription } from "./subscriptions.js";
import { hasSchemaAccess, scopedReplicaUnsupported, sessionCapabilities, broadTableAccess, authorizeTable, authorizeRead, authorizeRowPatch, authorizeEdges, edgePolicy, scopedPatchTable, scopedInsertTable, scopedTable, scopedQuery, prefetchTables, scopedRows, scopedOptions, scopedResult, ScopeDenied } from "./scopes.js";

// Must match the trigger in wrangler.jsonc.
const SCHEMA_KEYED_FROM = "2026-12-24T01:00:00.000Z";
const schemaKey = (e) => (e.applied_at < SCHEMA_KEYED_FROM ? e.ddl : `${e.applied_at}\u0000${e.ddl}`);
const SWEEP_CRON = "*/15 * * * *";

async function pingHealthcheck(base, check, suffix = "") {
  if (!base) return;
  try {
    const response = await fetch(base + suffix, {
      method: "POST",
      // Do not follow redirects. Older Workers reject the "error" mode.
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) console.warn(`Soma ${check} Healthchecks ping rejected`, response.status);
  } catch {
    console.warn(`Soma ${check} Healthchecks ping failed`);
  }
}

const NOW = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const RENAME_TABLE = /^\s*ALTER\s+TABLE\s+\S+\s+RENAME\s+TO\b/i;

const PLUMBING = [
  `CREATE TABLE IF NOT EXISTS _schema_log (
    id INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
    ddl TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS _sync_state (key TEXT PRIMARY KEY, value TEXT)`,
  // Cached row counts behind /v1/stats.
  `CREATE TABLE IF NOT EXISTS _table_stats (tbl TEXT PRIMARY KEY, rows INTEGER NOT NULL, computed_at TEXT NOT NULL)`,
];

// Constant-time compare so a token can't be recovered by timing the response.
function tokensMatch(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// THE AUTH SEAM. Returns a tenant handle {db, authDb, archive, scopes} or null.
// Accepts Bearer (the CLI, dashboards) and HTTP Basic with the token as the
// password (clients that only speak Basic, e.g. OwnTracks).
//
// Two tiers: the HUB_TOKEN Worker secret is the ADMIN/root credential (full
// access + token management; lives only in 1Password and on the owner's
// machines). Everything else authenticates against the _tokens table in AUTH_DB -
// scoped, individually revocable, minted via /v1/tokens/* with the admin
// token. Tokens are stored as SHA-256 hashes; a lost D1 leaks no secrets.
// Resolved once per request: the usage meter (src/usage.js) authenticates to
// attribute a request before the hub routes it, and both get the same tenant.
const tenants = new WeakMap();
const lastUseStamped = new Map();
const LAST_USE_STAMP_MS = 60_000;
function authenticate(request, env, ctx) {
  if (!tenants.has(request)) tenants.set(request, resolveTenant(request, env, ctx));
  return tenants.get(request);
}

async function resolveTenant(request, env, ctx) {
  const header = request.headers.get("Authorization") || "";
  let token = "", ticketHash = "";
  if (header.startsWith("Bearer ")) {
    token = header.slice(7);
  } else if (header.startsWith("Basic ")) {
    try {
      token = atob(header.slice(6)).split(":").slice(1).join(":");
    } catch {
      return null;
    }
  } else if (new URL(request.url).pathname === "/v1/changes") {
    if (env.HUB_TOKEN) ticketHash = await socketTicket(request, env.HUB_TOKEN);
    token = socketToken(request);
  }
  if (!(token || ticketHash) || !env.HUB_TOKEN) return null;
  if (ticketHash ? ticketHash === await hashToken(env.HUB_TOKEN) : tokensMatch(token, env.HUB_TOKEN)) {
    return { db: env.DB, authDb: env.AUTH_DB, archive: env.ARCHIVE, scopes: ["admin"], name: "admin", admin: true, governance:null, hash:env.EDIT_AUDIT_KEYS===undefined ? undefined : await hashToken(env.HUB_TOKEN) };
  }
  if (!env.AUTH_DB) return null;
  const preview=governanceOperation(request)?.preview;
  if (preview) {
    if (!await env.AUTH_DB.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_tokens'").first()) return null;
  } else await ensureAuthReady(env.AUTH_DB);
  const hash = ticketHash || await hashToken(token);
  const lookup = env.AUTH_DB.prepare("SELECT * FROM _tokens WHERE hash = ? AND revoked_at IS NULL").bind(hash);
  // An initialized registry answers the token and its governance authority in
  // one round trip; a preview may not initialize it, so it reads them apart.
  const [row, authority] = preview
    ? [await lookup.first(), undefined]
    : (await env.AUTH_DB.batch([lookup, governanceAuthorityStatement(env.AUTH_DB, hash)])).map((r) => r.results?.[0] ?? null);
  if (!row) return null;
  // One D1 write per request for a timestamp nobody reads to the second: a
  // replica polls every few seconds, so stamp a token at most once a minute.
  if (!preview && Date.now() - (lastUseStamped.get(hash) ?? 0) >= LAST_USE_STAMP_MS) {
    lastUseStamped.set(hash, Date.now());
    ctx.waitUntil(
      env.AUTH_DB.prepare(
        "UPDATE _tokens SET last_used_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE hash = ?"
      )
        .bind(hash)
        .run()
    );
  }
  const governance=row.enrollment_profile || hasCreationScope(row.scopes.split(",")) ? null
    : authority === undefined ? await readGovernanceAuthority(env.AUTH_DB,hash) : governanceAuthority(authority);
  const enrollmentProfile=row.enrollment_profile ? {id:row.enrollment_profile,revision:row.enrollment_revision} : null;
  const auditLabel=row.label ?? (row.name.startsWith("device:") ? "Enrolled device" : row.name);
  return { db: env.DB, authDb: env.AUTH_DB, archive: env.ARCHIVE, scopes: row.scopes.split(","), name: row.name, hash, admin: false, governance, enrollmentProfile, auditLabel };
}

// Decode exactly once and reject ambiguous separators/escape sequences. The same
// canonical key is used for authorization and storage, including legacy URLs.
function fileKey(pathname) {
  const encoded = pathname.replace(/^\/v1\/(files|archive)\//, "");
  if (/%2f|%5c/i.test(encoded)) throw new Error("bad key");
  const key = decodeURIComponent(encoded);
  if (!canonicalKey(key)) throw new Error("bad key");
  return key;
}

function canonicalKey(key) {
  return typeof key === "string" && !!key && !/[%\\\x00-\x1f\x7f]/.test(key) &&
    key.split("/").every((part) => part && part !== "." && part !== "..");
}

// Prefixes are literal object-key namespaces, with a mandatory boundary.
function filePrefixes(scopes, operation) {
  const grant = `files:${operation}:`;
  return scopes.filter((scope) => scope.startsWith(grant)).map((scope) => scope.slice(grant.length))
    .filter((prefix) => prefix.endsWith("/") && prefix.length > 1 &&
      !/[%\\\x00-\x1f\x7f]/.test(prefix) &&
      prefix.slice(0, -1).split("/").every((p) => p && p !== "." && p !== ".."));
}

function fileAllowed(pathname, method, scopes) {
  let key;
  try { key = fileKey(pathname); } catch { return false; }
  const operation = method === "PUT" && pathname.startsWith("/v1/files/") ? "write"
    : ["GET", "HEAD"].includes(method) ? "read" : null;
  if (!operation) return false;
  return filePrefixes(scopes, operation).some((prefix) => key.startsWith(prefix));
}

// Route family → scopes that may use it. "admin" implies everything;
// "full" implies everything except token management.
function allowed(pathname, method, scopes) {
  if (scopes.includes("admin")) return true;
  if (pathname.startsWith("/v1/tokens/")) return false; // admin only
  if (pathname.startsWith("/v1/files/") ||
      (pathname.startsWith("/v1/archive/") && !(pathname === "/v1/archive/query" && method === "POST"))) {
    return scopes.includes("full") || fileAllowed(pathname, method, scopes);
  }
  if (pathname === "/v1/backup") return scopes.includes("full");
  if (pathname === "/v1/backups" || pathname.startsWith("/v1/backups/")) return backupsAllowed(pathname, method, scopes);
  if (pathname.startsWith('/v1/streams/')) {
    const route = /^\/v1\/streams\/([A-Za-z0-9_-]{1,64})\/(append|batch|tail|records)$/.exec(pathname);
    if (route) {
      const [, stream, op] = route;
      if (method === 'POST' && ['append','batch'].includes(op) && scopes.includes(`streams:append:${stream}`)) return true;
      if (method === 'GET' && ['tail','records'].includes(op) && scopes.includes(`streams:read:${stream}`)) return true;
    }
  }
  if (pathname.match(/^\/v1\/streams\/[^/]+\/append$/)) {
    return scopes.includes("full") || scopes.includes("streams:append");
  }
  if (pathname === "/v1/rows/push" || pathname === "/v1/rows/insert" || pathname === "/v1/rows/patch" || pathname === "/v1/derive" || pathname === "/v1/derive/resolve") {
    return scopes.includes("full") || scopes.includes("tables:write");
  }
  const readOnly =
    pathname === "/v1/schema/pull" ||
    pathname === "/v1/rows/pull" ||
    pathname === "/v1/cursor" ||
    pathname === "/v1/views/snapshot" ||
    (["GET", "POST"].includes(method) && pathname === "/v1/changes") ||
    pathname === "/v1/catalog" ||
    pathname === "/v1/stats" ||
    ((method === "GET" || method === "HEAD") &&
      (pathname.startsWith("/v1/streams/") || pathname.startsWith("/v1/archive/")));
  if (readOnly) return scopes.includes("full") || scopes.includes("tables:read");
  return scopes.includes("full"); // schema/push, archive/query
}

const TOKEN_ROUTES = {
  "/v1/tokens/create": async (body, tenant, env) => {
    const scopes=typeof body.scopes==='string'?body.scopes.split(','):['full'];
    const creation=hasCreationScope(scopes);
    if(creation){
      const valid=new Set((await creationPolicies(env)).map(creationGrant));
      if(scopes.some(s=>s.startsWith('rows:create:')&&!valid.has(s)))return json({error:'invalid creation policy'},400);
    }
    const value =
      "lt_" + [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, "0")).join("");
    await ensureAuthReady(tenant.authDb);
    const hash=await hashToken(value);
    await tenant.authDb.batch([
      tenant.authDb.prepare("INSERT INTO _tokens (hash, name, scopes) VALUES (?, ?, ?)").bind(hash,body.name,body.scopes || 'full'),
      ...(creation?[]:[authorityStatement(tenant.authDb,hash,'agent')]),
    ]);
    return { name: body.name, scopes: body.scopes || "full", token: value }; // value shown ONCE
  },
  "/v1/tokens/revoke": async (body, tenant) => {
    await ensureAuthReady(tenant.authDb);
    await tenant.authDb
      .prepare(
        "UPDATE _tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE name = ?"
      )
      .bind(body.name)
      .run();
    return { revoked: body.name };
  },
  "/v1/tokens/list": async (_body, tenant) => {
    await ensureAuthReady(tenant.authDb);
    const { results } = await tenant.authDb
      .prepare("SELECT name, scopes, created_at, revoked_at, last_used_at, label FROM _tokens ORDER BY created_at")
      .all();
    return results ?? [];
  },
};

// The same sparse payload must reach validation and SQL: unlisted keys are
// not writes, and an omitted listed key is not an explicit NULL.
function pushInput(body) {
  const table = ident(body.table); // before any SQL is built from it
  const columns = body.columns.map(ident);
  const incoming = (body.rows ?? []).map((row) => Object.fromEntries(
    columns.filter((col) => Object.hasOwn(row, col)).map((col) => [col, row[col]])
  ));
  return { table, columns, incoming };
}
// Two independent reads, in flight together: the purge index and the push's known reads.
function pushKnown(db, table, incoming, history) {
  const timely = incoming.filter(row => validEditTimestamp(row.updated_at));
  return Promise.all([purgeIndex(db), timely.length ? pushReads(db, table, timely, history ?? []) : null]);
}
// Started before the audit answers. A body the route will refuse reads nothing
// here, and a failed read is simply taken again by the route.
function pushAhead(body, db) {
  try {
    const { table, incoming } = pushInput(body);
    return pushKnown(db, table, incoming, body.history).catch(() => null);
  } catch { return null; }
}

// Background derivation reports nothing to a caller, so its per-row failures
// and any thrown error are the only trace it leaves. Structured, one line.
const logDerive = (p) =>
  p
    .then((r) => {
      if (r.failed.length) console.log(JSON.stringify({ derive_failed: r.failed }));
      return r;
    })
    .catch((e) => console.log(JSON.stringify({ derive_error: String(e) })));

// Plumbing tables are never dropped, so one isolate creates them once.
const plumbed = new WeakSet();
async function ensurePlumbing(db) {
  if (plumbed.has(db)) return;
  await db.batch(PLUMBING.map((stmt) => db.prepare(stmt))); // one round trip per isolate, not one per table
  plumbed.add(db);
}

// Governance storage guards writes (continuity triggers on tables created by
// any replay, by a DDL route or by DDL from outside the hub).
async function ensureReady(db) {
  await ensurePlumbing(db);
  await ensureEvidenceStorage(db);
  await ensureProposalStorage(db);
  await ensureChangesetStorage(db);
}

// What this isolate last verified per database (assertGenericStateBatched's
// exact schema and its stamp), and the exact schema governance setup last ran
// against. A failed audit drops the verification.
const verified = new WeakMap();
const prepared = new WeakMap();
async function audit(db) {
  verified.delete(db);
  const state = await assertGenericStateBatched(db);
  verified.set(db, state);
  return state;
}

// Every non-read route audits the generic state afresh. Governance setup is a
// function of the schema, so an isolate that has run it skips it while the
// audited schema is the one it ran against. A new isolate (most writes: the
// platform spreads requests over many) and a changed or failing audit run
// setup, then the audit, the order every request used to run them in.
async function ready(db) {
  let reason = "new isolate";
  if (prepared.has(db)) {
    let state = null;
    try { state = await audit(db); } catch (e) { if (!(e instanceof ScopeDenied)) throw e; }
    if (state && state.objects === prepared.get(db)) return false;
    reason = state ? "schema changed" : "audit failed";
  }
  console.log(JSON.stringify({ governance_setup: reason }));
  await ensureColumnsTable(db);
  await ensureReady(db);
  prepared.set(db, (await audit(db)).objects);
  return true; // setup ran: reads taken before it may predate its DDL
}

// A replica read re-audits only when the schema stamp moved since this
// isolate's last passing audit: reads execute no catalog SQL, and every write
// re-checks the catalog contents.
async function readReady(db) {
  await ensurePlumbing(db);
  await ensureColumnsTable(db);
  if ((await schemaStamp(db)) !== verified.get(db)?.stamp) await audit(db);
}

// Does the HUB's own schema have hub_at? Never ask the pushed column list:
// an un-upgraded client omits it and its rows would land unstamped, invisible
// to every replica whose cursor has moved on.
async function hasHubAt(db, table) {
  return (await arrivalColumns(db, [table])).get(table) === "hub_at";
}

// Each table's arrival column ("hub_at", the legacy "updated_at", or null for
// a table the hub lacks), probed once per isolate: every cursor read and every
// page of a download asked PRAGMA table_info for its tables in a round trip of
// its own. A schema replay in this isolate clears it; one in another isolate
// surfaces as a failed statement, and the caller probes again.
const arrivalKinds = new WeakMap();
async function arrivalColumns(db, tables) {
  if (!arrivalKinds.has(db)) arrivalKinds.set(db, new Map());
  const known = arrivalKinds.get(db);
  const missing = [...new Set(tables.filter((t) => !known.has(t)))];
  if (missing.length) {
    // One table is one statement; a batch is for the many-table reads.
    const infos = missing.length === 1
      ? [await db.prepare(`PRAGMA table_info(${qident(missing[0])})`).all()]
      : await db.batch(missing.map((t) => db.prepare(`PRAGMA table_info(${qident(t)})`)));
    missing.forEach((t, i) => {
      const info = infos[i].results ?? [];
      known.set(t, !info.length ? null : info.some((c) => c.name === "hub_at") ? "hub_at" : "updated_at");
    });
  }
  return known;
}

// Every sync round reads max(hub_at) and pulls `hub_at >= since` on EVERY
// table; unindexed, each is a full scan of the table and D1 bills every row
// read (a 400k-row provenance table polled every 30s cost real money). The hub
// owns one hub_at index per user table - unlogged, like the engine indexes -
// ensured once per isolate and again after schema replay adds tables.
const indexed = new WeakSet();
async function ensureHubAtIndexes(db) {
  if (indexed.has(db)) return;
  // With the tables, the indexes the database already has: every isolate asked
  // for all of them again, a batch of hundreds of statements on its first read.
  const { results } = await db
    .prepare("SELECT name, type FROM sqlite_master WHERE type = 'index' OR (type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_%' ESCAPE '\\')")
    .all();
  const names = (results ?? []).filter((r) => r.type === "table").map((r) => r.name);
  const have = new Set((results ?? []).filter((r) => r.type === "index").map((r) => r.name));
  const index = (name, on) => have.has(name) ? [] : [db.prepare(`CREATE INDEX IF NOT EXISTS ${qident(name)} ON ${on}`)];
  // Batched: a fresh isolate runs this before its first cursor or pull, and
  // one round trip per table made that first request take ten seconds.
  if (names.length) {
    const infos = await db.batch(names.map((n) => db.prepare(`PRAGMA table_info(${qident(n)})`)));
    const stamped = names.filter((_, i) => (infos[i].results ?? []).some((c) => c.name === "hub_at"));
    const statements = stamped.flatMap((n) => index(`${n}_hub_at`, `${qident(n)} (hub_at)`));
    // Newest-first windows (`/v1/rows/query` order created_at desc) seek this
    // instead of sorting the whole table; the expression matches its null-last order.
    names.forEach((n, i) => {
      if ((infos[i].results ?? []).some((c) => c.name === "created_at"))
        statements.push(...index(`${n}_created_at`, `${qident(n)} (created_at IS NULL, created_at DESC)`));
    });
    // A write reads one table's properties and rules, then guards each read in
    // its commit: unindexed, every one of those scanned the whole catalog.
    for (const n of ["catalog_columns", "catalog_rules"]) {
      const at = names.indexOf(n);
      if (at >= 0 && (infos[at].results ?? []).some((c) => c.name === "tbl")) statements.push(...index(`${n}_tbl`, `${n} (tbl)`));
    }
    const provenance = names.indexOf("provenance");
    if (provenance >= 0) {
      const cols = new Set((infos[provenance].results ?? []).map(c => c.name));
      if (["id", "to_kind", "rel"].every(c => cols.has(c))) {
        statements.push(...index("provenance_slice_id", "provenance(to_kind,rel,id)"));
        if (["to_ref", "asserted_by"].every(c => cols.has(c))) statements.push(...index("provenance_target_id", "provenance(to_kind,to_ref,rel,asserted_by,id)"));
        if (cols.has("hub_at")) statements.push(...index("provenance_slice_hub_at", "provenance(to_kind,rel,hub_at)"));
      }
    }
    if (statements.length) await db.batch(statements);
  }
  indexed.add(db);
}

// One table page: `limit` makes it paginated (`after` row-id cursor);
// without it a legacy caller gets every matching row.
function pullError(body, maxLimit) {
  if (body.limit !== undefined && (!Number.isInteger(body.limit) || body.limit < 1 || body.limit > maxLimit)) {
    return `limit must be an integer from 1 to ${maxLimit}`;
  }
  if (body.limit !== undefined && body.after !== undefined && typeof body.after !== "string") return "after must be a string";
  // Optional equality filter so a client can pull one slice of a large table
  // instead of every row (Music Sync needs the songs slice of provenance).
  const where = body.where ?? {};
  if (typeof where !== "object" || where === null || Array.isArray(where)
      || !Object.values(where).every((v) => typeof v === "string" || typeof v === "number")) {
    return "where must map column names to string or number values";
  }
  return null;
}

function sharedRowSources(table) {
  switch (table?.toLowerCase()) {
    case "provenance": return ["from_kind", "to_kind"];
    case "history":
    case "purges": return ["tbl"];
    default: return [];
  }
}

function pullQuery(body, hubAt, restricted) {
  const paginated = body.limit !== undefined;
  const columns = body.columns ?? [];
  const includeId = paginated && !columns.includes("id");
  const cols = (includeId ? [...columns, "id"] : columns).map(qident).join(", ");
  const t = qident(body.table);
  const since = body.since ?? "";
  // arrival-time cursor, INCLUSIVE: a push stamped in the same millisecond as
  // a cursor read must not be lost. A NULL hub_at is older than everything,
  // so `since = ''` — a fresh or just-upgraded replica — pulls the lot.
  // A table predating the migration falls back to the old client stamp.
  const incremental = since !== "" && hubAt;
  let [sql, args] = incremental
    ? [`SELECT ${cols} FROM ${t} WHERE hub_at >= ?`, [since]]
    : hubAt
      ? [`SELECT ${cols} FROM ${t} WHERE true`, []]
      : [`SELECT ${cols} FROM ${t} WHERE updated_at > ?`, [since]];
  const sources = sharedRowSources(body.table);
  for (const source of restricted?.size ? sources : []) {
    sql += ` AND lower(coalesce(${qident(source)}, '')) NOT IN (SELECT value FROM json_each(?))`;
    args.push(JSON.stringify([...restricted.keys()]));
  }
  for (const [col, value] of Object.entries(body.where ?? {})) {
    sql += ` AND ${qident(col)} = ?`;
    args.push(value);
  }
  if (paginated) {
    // A full pull walks the primary key page by page. An incremental pull
    // must range-scan the hub_at index instead: the unary `+` hides `id` from
    // the planner, which otherwise walks the whole PK and filters hub_at row
    // by row - a full table scan per page (SQLite's EXPLAIN QUERY PLAN proves
    // it; the pull test asserts the plan).
    const id = incremental ? "+id" : "id";
    if (body.after !== undefined) {
      sql += ` AND ${id} > ?`;
      args.push(body.after);
    }
    sql += ` ORDER BY ${id} ASC LIMIT ?`;
    args.push(body.limit);
  }
  return { sql, args, includeId };
}

function pullPage(body, rows, includeId, nextCursor = rows.length === body.limit ? rows.at(-1).id : null) {
  if (body.limit === undefined) return { rows };
  if (includeId) for (const row of rows) delete row.id;
  return { rows, next_cursor: nextCursor };
}

// Many table pages in one request: a cold replica is mostly small tables, and
// every request pays the hub's fixed cost. The reads travel as one D1 batch.
// Rows past the byte budget wait for the next request (the first row always
// goes, so a walk never stalls); `batch` answers a prefix of the pulls asked.
const PULL_BATCH = { items: 50, rows: 5000, bytes: 4 * 1024 * 1024 };
const COMPOUND_TERMS = 5; // D1: "too many terms in compound SELECT" past five

async function pullBatch(items, db, narrow=false, restricted=new Map(), policyReads=new Map()) {
  if (!Array.isArray(items) || !items.length || items.length > PULL_BATCH.items) {
    return json({ error: `batch must list 1 to ${PULL_BATCH.items} pulls` }, 400);
  }
  for (const item of items) {
    const invalid = !item || typeof item !== "object" || typeof item.table !== "string" || typeof item.since !== "string"
      || !Array.isArray(item.columns) || !item.columns.every((c) => typeof c === "string") || item.limit === undefined
      ? "each pull needs table, columns, since and limit" : pullError(item, PULL_BATCH.rows);
    if (invalid) return json({ error: invalid }, 400);
    assertGenericBody(item);
  }
  if (items.reduce((n, item) => n + item.limit, 0) > PULL_BATCH.rows) {
    return json({ error: `a batch reads at most ${PULL_BATCH.rows} rows` }, 400);
  }
  const scoped=item=>narrow || restrictedColumns(restricted,item.table)!==undefined;
  const projected=items.filter(scoped);
  const view=checkedReads(db);
  if(projected.length) await prefetchTables(view,projected.map(item=>item.table));
  const broad=items.filter(item=>!scoped(item));
  if(broad.length) await ensureHubAtIndexes(db);
  const kinds=broad.length ? await arrivalColumns(db,broad.map(item=>item.table)) : new Map();
  const queries=[];
  for(const item of items){
    const query=scoped(item) ? await scopedQuery(view,item,PULL_BATCH.rows)
      : pullQuery(item,kinds.get(item.table)==="hub_at",restricted);
    if(!query) return json({ error:"invalid row request" },400);
    queries.push(query);
  }
  const guards=readGuards(db,new Map([...policyReads,...view.reads]));
  const pages = (await db.batch([...guards, ...queries.map(({ sql, args }) => db.prepare(sql).bind(...args))])).slice(guards.length);
  const batch = [];
  let bytes = 0;
  for (const [i, item] of items.entries()) {
    const rows = pages[i].results ?? [];
    let kept = 0;
    for (const row of rows) {
      bytes += JSON.stringify(row).length;
      if (bytes > PULL_BATCH.bytes && (kept || batch.length)) break;
      kept++;
    }
    if (kept < rows.length) {
      if (kept) batch.push(pullPage(item, rows.slice(0, kept), queries[i].includeId, rows[kept - 1].id));
      break;
    }
    batch.push(pullPage(item, rows, queries[i].includeId));
  }
  return { batch };
}

// A table the hub lacks (renamed or dropped by a replay the caller has not
// run yet) has no arrivals. With the newest arrival comes how many rows share
// that stamp (index-only): a reader whose cursor sits on it can tell a
// same-millisecond late commit from nothing new.
function markTerms(tables, kinds) {
  return tables.map((t, i) => {
    const col = kinds.get(t);
    if (!col) return `SELECT ${i} AS i, '' AS m, NULL AS n`;
    if (col !== "hub_at") return `SELECT ${i} AS i, max(${col}) AS m, NULL AS n FROM ${qident(t)}`;
    return `SELECT ${i} AS i, (SELECT max(hub_at) FROM ${qident(t)}) AS m, (SELECT count(*) FROM ${qident(t)} WHERE hub_at = (SELECT max(hub_at) FROM ${qident(t)})) AS n`;
  });
}
// D1 spends a few milliseconds per statement of a batch, whatever the
// statement reads, and refuses a compound SELECT of more than five terms:
// five tables per statement is the floor for an estate's cursor.
function compound(db, terms) {
  const statements = [];
  for (let i = 0; i < terms.length; i += COMPOUND_TERMS) statements.push(db.prepare(terms.slice(i, i + COMPOUND_TERMS).join(" UNION ALL ")));
  return statements;
}
function markRows(results) {
  const rows = [];
  for (const { results: part } of results) for (const row of part ?? []) rows[row.i] = row;
  return rows;
}
// `tables` is each table's own newest arrival: a reader pulls only the tables
// whose mark reached its cursor. `at_mark`: rows stamped with that arrival.
function cursorMarks(tables, rows) {
  let top = "";
  const marks = {};
  const at_mark = {};
  tables.forEach((t, i) => {
    const m = rows[i]?.m ?? "";
    marks[t] = m;
    const n = rows[i]?.n;
    if (m && Number.isSafeInteger(n)) at_mark[t] = n;
    if (m > top) top = m;
  });
  return { max_hub_at: top, max_updated_at: top, tables: marks, at_mark };
}

// A narrow reader's marks: only its granted tables (authorizeCursor), each
// past the narrow table check, read under that check's guards. No estate
// schema mark: a narrow reader replays no schema.
async function scopedCursor(tables, db) {
  await ensureHubAtIndexes(db);
  const view = checkedReads(db);
  await prefetchTables(view, tables);
  for (const t of tables) await scopedTable(view, t);
  const guards = readGuards(db, view.reads);
  const results = await db.batch([...guards, ...compound(db, markTerms(tables, new Map(tables.map((t) => [t, "hub_at"]))))]);
  return { ...cursorMarks(tables, markRows(results.slice(guards.length))), pull_batch: PULL_BATCH };
}

// `stampHubAt` is the hub's role: hub_at is dropped from whatever the client
// sent and re-added using the database clock in the committing batch, so
// arrival order is one clock's order and no replica skips a delayed push.
function upsertSql(table, cols, stampHubAt = false, insertOnly = false) {
  const t = qident(table);
  if (stampHubAt) cols = [...cols.filter((x) => x !== "hub_at"), "hub_at"];
  // the json path uses the RAW column name (it is a JSON key, not SQL)
  const extracts = cols
    .map((x) => (stampHubAt && x === "hub_at" ? NOW : `json_extract(value, '$.${ident(x)}')`))
    .join(", ");
  const sets = cols.filter((x) => x !== "id").map((x) => `${qident(x)} = excluded.${qident(x)}`).join(", ");
  return (
    `INSERT INTO ${t} (${cols.map(qident).join(", ")}) SELECT ${extracts} FROM json_each(?) WHERE true ` +
    (insertOnly ? 'ON CONFLICT(id) DO NOTHING RETURNING id' :
      `ON CONFLICT(id) DO UPDATE SET ${sets} WHERE excluded.updated_at > ${t}.updated_at`)
  );
}

const ROUTES = {
  // A full replacement, never a delta. D1 batches all views and the schema
  // check together so even joins and disappearing rows share one snapshot.
  "/v1/views/snapshot": async (body, db, _env, _ctx, _policy, _tenant, restricted, policyReads) => {
    const {views}=body;
    if (Object.keys(body).length!==1 || !Array.isArray(views) || !views.length || views.length>4 ||
        new Set(views).size!==views.length || views.some(v=>typeof v!=='string' || !/^[a-z][a-z0-9_]{0,63}$/.test(v))) {
      return json({error:'expected one to four named views'},400);
    }
    if (views.some(v=>restrictedColumns(restricted,v))) throw new ScopeDenied();
    const named=db.prepare("SELECT name FROM sqlite_master WHERE type='view' AND name IN (SELECT value FROM json_each(?))").bind(JSON.stringify(views));
    if ((await named.all()).results.length!==views.length) return json({error:'expected views only'},400);
    const guards=readGuards(db,policyReads);
    const [schema,...pages]=(await db.batch([...guards,named,
      ...views.map(v=>db.prepare(`SELECT * FROM ${qident(v)} LIMIT 20001`)),
    ])).slice(guards.length);
    if (schema.results.length!==views.length) return json({error:'expected views only'},400);
    const entries=[];
    for (const [i,{results}] of pages.entries()) {
      if (results.length>20000) return json({error:'snapshot too large'},413);
      const ids=new Set(results.map(r=>r.id));
      if (ids.size!==results.length || results.some(r=>typeof r.id!=='string' || !r.id)) {
        return json({error:'view requires unique text ids'},409);
      }
      entries.push([views[i],results]);
    }
    return Object.fromEntries(entries);
  },
  // mirrors _schema_key in the Python client: text identity only before SCHEMA_KEYED_FROM
  "/v1/schema/pull": async (_body, db) => {
    const { results } = await db
      .prepare("SELECT applied_at, ddl FROM _schema_log ORDER BY applied_at, id")
      .all();
    return { entries: results ?? [] };
  },

  "/v1/schema/push": async (body, db) => {
    const { results } = await db.prepare("SELECT applied_at, ddl FROM _schema_log").all();
    const known = new Set((results ?? []).map(schemaKey));
    let applied = 0;
    for (const entry of body.entries ?? []) {
      assertGenericDDL(entry.ddl);
      if (known.has(schemaKey(entry))) continue;
      try {
        await applySubscriptionSchema(db,replayDDL(db,entry.ddl));
      } catch (e) {
        if (e.code === 'subscription-schema-conflict') return json({error:'subscription_schema_conflict',message:'Retire affected subscriptions before changing watched schema.'},409);
        const msg = String(e).toLowerCase();
        // replay is idempotent-by-skip for DDL the hub already has: a CREATE that
        // exists, an ADD of a column it has, a RENAME of a column already gone, a
        // table RENAME whose source is already gone, or a DROP VIEW already absent
        const renamedAway = msg.includes("no such table") && RENAME_TABLE.test(entry.ddl);
        const droppedView = msg.includes("no such view") && /^\s*DROP\s+VIEW\b/i.test(entry.ddl);
        if (!msg.includes("already exists") && !msg.includes("duplicate column") && !msg.includes("no such column") && !renamedAway && !droppedView) throw e;
      }
      await db
        .prepare("INSERT INTO _schema_log (applied_at, ddl) VALUES (?, ?)")
        .bind(entry.applied_at, entry.ddl)
        .run();
      applied++;
    }
    if (applied) {
      await ensureColumnsTable(db);
      indexed.delete(db); // a replayed CREATE TABLE needs its index
      arrivalKinds.delete(db);
      markChanged(["_schema_log"]);
    }
    return { applied };
  },

  "/v1/rows/pull": async (body, db, _env, _ctx, _policy, _tenant, restricted, policyReads=new Map()) => {
    if (body.batch !== undefined) return pullBatch(body.batch,db,false,restricted,policyReads);
    const invalid = pullError(body, 200);
    if (invalid) return json({ error: invalid }, 400);
    await ensureHubAtIndexes(db);
    const { sql, args, includeId } = pullQuery(body,await hasHubAt(db,body.table),restricted);
    const statement = db.prepare(sql).bind(...args);
    const {results} = policyReads.size
      ? (await db.batch([...readGuards(db,policyReads),statement])).at(-1)
      : await statement.all();
    return pullPage(body, results ?? [], includeId);
  },

  "/v1/rows/push": async (body, db, env, ctx, policy, tenant, _restricted, _policyReads, ahead = null) => {
    const outdated = outdatedDefinitions(body);
    if (outdated) return outdated;
    const { table, columns, incoming } = pushInput(body);
    const bases = editBases(body.edits, incoming);
    if (!bases || (bases.size && (policy || /^(?:_|catalog_|history$|provenance$|purges$)/i.test(table))))
      return json({error: "invalid replica edit bases"}, 400);
    const [purged, reads] = policy ? [new Map(), null] : (await ahead) ?? await pushKnown(db, table, incoming, body.history);
    const rows = uncovered(purged, table, incoming);
    const stamping = await hasHubAt(db, table);
    const ordinary=table!==PURGES && !/^(?:_|catalog_|history$|provenance$)/i.test(table);
    let writer;
    const audit=tenant && ordinary && env.EDIT_AUDIT_KEYS!==undefined ? {
      async sync(target,transitions,events) {
        if (!transitions.length && !events.length) return null;
        writer ??= editAuditWriter(env,tenant);
        return (await writer).sync(target,transitions,events);
      },
    } : null;
    const { accepted, rejected, issues, stored, hubAt: committed, merged } = await pushChecked(db, table,
      rows.filter(row => validEditTimestamp(row.updated_at)), upsertSql, stamping,
      uncovered(purged, "history", body.history ?? []), false, policy, audit, bases, reads && { db, reads }, writerName(tenant));
    // The hub logs its own event for an accepted edit; a marker that covers
    // the row removes it again, old value included.
    const markers = !policy && table !== PURGES && accepted.length ? markersFor(purged, table, accepted.map((row) => row.id)) : [];
    if (!policy && table !== PURGES && accepted.length) await applyPurges(db, markers, env);
    if (table === PURGES && accepted.length) {
      const { results } = await db
        .prepare(`SELECT * FROM ${PURGES} WHERE id IN (SELECT value FROM json_each(?))`)
        .bind(JSON.stringify(accepted.map((row) => row.id))).all();
      await applyPurges(db, results ?? [],env);
    }
    // Ambiguous history rolls back the entire request, including rows filtered
    // by the timestamp gate, and supplies no committed arrival cursor.
    const ambiguity = rejected.find(r=>r.rule === "history-ambiguity");
    if (ambiguity) return {upserted:0, rejected:rows.map(row=>({...ambiguity,id:row.id})), hub_at:""};
    rejected.push(...rows.filter(row => !validEditTimestamp(row.updated_at)).map(row => ({
      id: row.id, col: "updated_at", rule: row.updated_at == null ? "required" : "type",
      message: "updated_at must be a valid UTC millisecond timestamp.",
    })));
    // Derivation happens in the background: the push response never waits on
    // an external endpoint, and a failure here is retried by the cron sweep.
    if (!policy && accepted.length && ctx && env) ctx.waitUntil(logDerive(deriveStale(queryBudget(db, 200), env, table, accepted)));
    // Report stored arrivals, never a timestamp captured before the write.
    // This diagnostic is not a pull checkpoint (another write may follow).
    // The committing batch read it, unless a later step here could have moved it.
    const hubAt = !(stamping && accepted.length) ? "" : committed !== undefined && !markers.length && table !== PURGES ? committed
      : (await db.prepare(`SELECT max(hub_at) AS t FROM ${qident(table)} WHERE id IN (SELECT value FROM json_each(?))`)
        .bind(JSON.stringify(accepted.map(row => row.id))).first()).t ?? "";
    return { upserted: accepted.length, rejected, hub_at: hubAt, ...(issues?.length ? { issues } : {}),
      ...(stored?.length ? { history_stored: stored } : {}),
      // Accepted merges as stored; absent when a purge marker applied after the commit. A replica reads back any row missing here.
      ...(merged?.length && !markers.length ? { merged } : {}) };
  },

  "/v1/rows/patch": async (body, db, env, ctx, policy, tenant) => {
    const receipt=await patchChecked(db,body,policy,tenant ? await editAuditWriter(env,tenant) : null);
    if (!(receipt instanceof Response) && !policy && ctx && env) {
      ctx.waitUntil(logDerive(deriveStale(queryBudget(db,200),env,body.table,[{id:body.id}])));
    }
    return receipt;
  },

  "/v1/rows/insert": async (body, db, env, ctx, policy, tenant) => {
    if (!body || Object.hasOwn(body, "history")) return json({error:"history attachments are not supported by rows/insert"},400);
    if (!Array.isArray(body.columns) || !body.columns.includes("id") || !Array.isArray(body.rows)) {
      return json({error:"rows/insert requires columns including id and a rows list"},400);
    }
    const ids = body.rows.map(row=>row?.id);
    if (ids.some(id=>typeof id !== 'string' || !id.trim()) || new Set(ids).size !== ids.length) {
      return json({error:"rows/insert requires unique nonempty row IDs"},400);
    }
    const table = ident(body.table), columns = body.columns.map(ident);
    const rows = body.rows.map(row=>Object.fromEntries(columns.filter(col=>Object.hasOwn(row,col)).map(col=>[col,row[col]])));
    const stamping = await hasHubAt(db,table);
    const out = await pushChecked(db,table,rows,(t,c,s)=>upsertSql(t,c,s,true),stamping,[],true,policy,tenant ? await editAuditWriter(env,tenant) : null,undefined,null,writerName(tenant));
    // A narrow insert leaves derived columns unwritten; the hub fills them as for any insert.
    if (table !== "provenance" && out.accepted.length && ctx && env) ctx.waitUntil(logDerive(deriveStale(queryBudget(db,200),env,table,out.accepted)));
    return {inserted:out.accepted.map(row=>row.id),existing:out.existing ?? [],rejected:out.rejected};
  },

  // A separate route makes older hubs fail closed instead of ignoring the
  // displayed revision. Existing bulk derive/cron behavior stays unchanged.
  "/v1/derive/resolve": async (body, db, env) => {
    if (!body || Object.keys(body).some(key => !['table','ids','col','expectedUpdatedAt'].includes(key))
      || !Array.isArray(body.ids) || body.ids.length !== 1
      || typeof body.ids[0] !== 'string' || !body.ids[0]
      || typeof body.col !== 'string' || !body.col
      || !validEditTimestamp(body.expectedUpdatedAt)) return json({error:'invalid Resolve request'},400);
    const table = ident(body.table), col = ident(body.col);
    return deriveRows(db,env,table,body.ids,{col,expectedUpdatedAt:body.expectedUpdatedAt});
  },

  // Synchronous derivation for a named set of rows: `soma derive` and the
  // migration backfill. Capped so one call stays inside a request's budget.
  "/v1/derive": async (body, db, env) => {
    const table = ident(body.table);
    const ids = body.ids ?? [];
    if (ids.length > 50) return json({ error: "at most 50 ids per call" }, 400);
    return deriveRows(db, env, table, ids, { col: body.col ?? null });
  },

  // Backups normally run on the cron; this makes the path triggerable and
  // therefore testable. Handled specially in fetch() (needs env, not just db).
  "/v1/backup": null,

  // Row counts per table, so a client can apply a size rule (skip syncing the
  // biggest tables) without counting anything itself. count(*) reads every row
  // on D1, so the answer is cached in plumbing and recounted at most daily.
  "/v1/stats": async (_body, db, _env, _ctx, _policy, _tenant, restricted=new Map()) => {
    // Counts and the current table list in one round trip: a table created
    // since the daily count is counted now, or no replica's size rule would
    // admit it until tomorrow; a dropped table leaves the answer.
    const read = async () => {
      const [stats, master] = await db.batch([
        db.prepare("SELECT tbl, rows, computed_at FROM _table_stats ORDER BY tbl"),
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_%' ESCAPE '\\'"),
      ]);
      return { rows: stats.results ?? [], names: (master.results ?? []).map((r) => r.name) };
    };
    let { rows, names } = await read();
    const dayAgo = new Date(Date.now() - 86_400_000).toISOString();
    const stale = !rows.some((r) => r.computed_at > dayAgo);
    const count = stale ? names : names.filter((n) => !rows.some((r) => r.tbl === n));
    if (count.length) {
      const counts = await db.batch(count.map((n) => db.prepare(`SELECT count(*) AS n FROM ${qident(n)}`)));
      await db.batch([
        ...(stale ? [db.prepare("DELETE FROM _table_stats")] : []),
        ...count.map((n, i) =>
          db.prepare(`INSERT OR REPLACE INTO _table_stats (tbl, rows, computed_at) VALUES (?, ?, ${NOW})`).bind(n, counts[i].results?.[0]?.n ?? 0),
        ),
      ]);
      ({ rows } = await read());
    }
    rows = rows.filter((r) => names.includes(r.tbl) && !restrictedColumns(restricted,r.tbl));
    return {
      computed_at: rows.reduce((m, r) => (r.computed_at > m ? r.computed_at : m), ""),
      tables: Object.fromEntries(rows.map((r) => [r.tbl, r.rows])),
    };
  },
  "/v1/cursor": async (body, db, _env, _ctx, _policy, _tenant, _restricted, policyReads=new Map()) => {
    await ensureHubAtIndexes(db);
    const tables = body.tables ?? [];
    // Two batches, whatever the table count: a replica reads this every round,
    // and one round trip per table made the read cost seconds on a large estate.
    // The last entry is the schema log itself: its newest id lets a replica
    // whose own log has not moved skip the whole-log pull while this has not
    // moved either.
    const read = async () => {
      const kinds = await arrivalColumns(db, [...tables, "_schema_log"]);
      const terms = markTerms(tables, kinds);
      terms.push(kinds.get("_schema_log") ? `SELECT ${tables.length} AS i, coalesce(max(id), 0) AS m, NULL AS n FROM _schema_log` : `SELECT ${tables.length} AS i, 0 AS m, NULL AS n`);
      const guards=readGuards(db,policyReads);
      return markRows((await db.batch([...guards,...compound(db,terms)])).slice(guards.length));
    };
    let rows;
    try { rows = await read(); } catch (e) {
      if (!arrivalKinds.has(db)) throw e;
      arrivalKinds.delete(db);
      rows = await read();
    }
    // max_updated_at kept for clients from before the hub_at cursor: same value, so an
    // old client keeps syncing (full-pull semantics) until it is upgraded.
    // pull_batch: this hub answers `/v1/rows/pull` with many pages per request.
    return { ...cursorMarks(tables, rows), schema: rows[tables.length]?.m ?? 0, pull_batch: PULL_BATCH, merge_push: 1 };
  },
};

const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });

async function handleSession(request, tenant, env, restricted=new Map()) {
  if (request.method === "GET") {
    const capabilities=sessionCapabilities(tenant.scopes);
    if (restricted.size) capabilities.schema="none";
    const inbox=intakeCapability(env,tenant.scopes);
    if(inbox)capabilities.intake={...inbox,subject:await intakeSubject(tenant.hash)};
    const captures=captureCapability(env,tenant.scopes);
    if(captures)capabilities.captures=captures;
    const profiles=!tenant.admin && pushConfiguration(env)?.profiles;
    if(profiles)capabilities.push_profiles=profiles.map(({id,platform})=>({id,platform}));
    const push=await pushCapability(env,tenant);
    if(push)capabilities.push_registration=push;
    const rowCreation=await creationCapability(env,tenant.scopes);
    if(rowCreation)capabilities.rowCreation=rowCreation;
    if(governanceConfiguration(env) && tenant.governance && (tenant.governance.propose||tenant.governance.approve)){
      capabilities.governance={protocol:'selected-inverse-proposals-v1',principal:tenant.governance.actor,
        deploymentId:env.GOVERNANCE_DEPLOYMENT_ID,sessionId:tenant.governance.actor.principalId,
        authority:{propose:tenant.governance.propose,approve:tenant.governance.approve},limits:governanceLimits};
    }
    if(governanceConfiguration(env) && canChangeset(tenant)){
      capabilities.changesets={protocol:'bounded-changeset-proposals-v1',principal:tenant.governance.actor,
        deploymentId:env.GOVERNANCE_DEPLOYMENT_ID,sessionId:tenant.governance.actor.principalId,
        authority:{propose:tenant.governance.propose,approve:!!canChangeset(tenant,true)},limits:changesetGovernanceLimits};
    }
    const response = json({ name: tenant.name, scopes: tenant.scopes, capabilities,
      ...(tenant.enrollmentProfile ? {enrollmentProfile:tenant.enrollmentProfile} : {}) });
    response.headers.set("Cache-Control", "no-store");
    return response;
  }
  if (request.method !== "POST") return json({ error: "method not allowed" }, 405);
  if (tenant.admin) return json({ error: "admin token cannot self-revoke" }, 403);
  await ensureAuthReady(tenant.authDb);
  await tenant.authDb.prepare(
    "UPDATE _tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE hash = ? AND revoked_at IS NULL"
  ).bind(tenant.hash).run();
  return json({ logged_out: true });
}

// --- streams: verbatim JSON landing + manifest + tail ------------------------
//
// Streams are append-only: the hub stores whatever JSON body arrives, byte for
// byte, as a landing object (raw is sacred; landing is never deleted). Keys
// are time-prefixed so lexicographic order == chronological order. The
// compactor reads landing via the S3 API and writes year=YYYY Parquet
// partitions; nothing here knows about any particular source.

const STREAM_NAME = /^[A-Za-z0-9_-]{1,64}$/;

const MAX_APPEND_BYTES = 1_000_000;

function landingKey(stream, now) {
  const ts = now.toISOString().replace(/[:]/g, "-");
  return `landing/${stream}/${ts}-${crypto.randomUUID().slice(0, 8)}.json`;
}

async function streamAppend(env, stream, body, now) {
  const key = landingKey(stream, now);
  await archiveIndexed(env, stream, body, key, now.toISOString());
  // small "latest" pointer so tail is O(1) instead of a full listing
  await env.ARCHIVE.put(`state/${stream}/latest.json`, body, {
    httpMetadata: { contentType: "application/json" },
  });
  // tee into the managed pipeline (→ Iceberg table soma.events in the data
  // catalog). Landing is the source of truth; the pipeline is the queryable
  // projection, so its failure must never fail an append — everything is
  // rebuildable from landing.
  let piped = false;
  try {
    const record = JSON.parse(new TextDecoder().decode(body));
    await env.EVENTS.send([{ stream, ingested_at: now.toISOString(), record }]);
    piped = true;
  } catch (e) {
    console.log(`pipeline tee failed for ${key}: ${e}`);
  }
  return { key, piped };
}

async function listAll(bucket, prefix) {
  const keys = [];
  let cursor;
  do {
    const page = await bucket.list({ prefix, cursor, limit: 1000 });
    for (const obj of page.objects) keys.push(obj.key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

async function streamManifest(env, stream, origin) {
  // parquet partitions + only the landing objects NOT yet covered by them
  // (the compactor records its high-water landing key per stream)
  const toUrl = (k) => `${origin}/v1/archive/${k.split("/").map(encodeURIComponent).join("/")}`;
  const parquet = (await listAll(env.ARCHIVE, `parquet/${stream}/`)).filter((k) =>
    k.endsWith(".parquet")
  );
  const watermarkObj = await env.ARCHIVE.get(`state/${stream}/compacted_through`);
  const watermark = watermarkObj ? await watermarkObj.text() : "";
  const landing = (await listAll(env.ARCHIVE, `landing/${stream}/`)).filter((k) => k > watermark);
  return { parquet: parquet.map(toUrl), landing: landing.map(toUrl) };
}

function streamDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value ?? '')) return null;
  const date = new Date(value);
  return Number.isFinite(+date) && date.toISOString() === value ? date : null;
}

async function streamRecords(env, stream, params) {
  const bad = () => json({error:'invalid stream page'},400);
  if ([...params.keys()].some(key=>!['limit','cursor','from','until'].includes(key)
    || params.getAll(key).length > 1)) return bad();
  const range = params.has('from') || params.has('until');
  const prefix = `landing/${stream}/`;
  const from = range ? streamDate(params.get('from')) : null;
  const until = range ? streamDate(params.get('until')) : null;
  if (range && (!from || !until || until <= from || until - from > 366 * 86_400_000)) return bad();
  const start = from && prefix + from.toISOString().replaceAll(':','-');
  const end = until && prefix + until.toISOString().replaceAll(':','-');
  let startAfter = start;
  const limit = params.has('limit') ? Number(params.get('limit')) : 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) return bad();
  let cursor;
  if (params.has('cursor')) {
    try {
      const encoded = params.get('cursor');
      if (encoded.length > 8192) return bad();
      const value = JSON.parse(atob(encoded));
      if (!Array.isArray(value) || value[1] !== stream) return bad();
      if (range) {
        if (value.length !== 5 || value[0] !== 'stream-range-v1' || value[2] !== start || value[3] !== end
          || typeof value[4] !== 'string' || !value[4].startsWith(prefix)
          || value[4] <= start || value[4] >= end) return bad();
        startAfter = value[4];
      } else {
        if (value.length !== 3 || value[0] !== 'stream-records-v1'
          || typeof value[2] !== 'string' || !value[2]) return bad();
        cursor = value[2];
      }
    } catch { return bad(); }
  }
  try {
    const listLimit = limit + Number(range);
    const page = await env.ARCHIVE.list(range ? {prefix, startAfter, limit:listLimit} : {prefix,cursor,limit});
    if (!Array.isArray(page.objects) || page.objects.length > listLimit || typeof page.truncated !== 'boolean'
      || (page.truncated && (typeof page.cursor !== 'string' || !page.cursor || page.cursor === cursor))) {
      return json({error:'stream page unavailable'},503);
    }
    const entries = [];
    let bytes = 0;
    let last = startAfter;
    let next = range ? page.truncated : false;
    for (const item of page.objects) {
      if (typeof item.key !== 'string' || !item.key.startsWith(prefix)) return json({error:'stream page unavailable'},503);
      if (range) {
        if (item.key <= last) return json({error:'stream page unavailable'},503);
        if (item.key >= end) { next = false; break; }
        if (entries.length === limit) { next = true; break; }
        last = item.key;
      }
      if (item.size > 2_000_000) return json({error:'stream page too large'},413);
      const object = await env.ARCHIVE.get(item.key);
      if (!object) return json({error:'stream page unavailable'},503);
      if (object.size > 2_000_000) return json({error:'stream page too large'},413);
      const raw = await object.arrayBuffer();
      if (raw.byteLength > 2_000_000) return json({error:'stream page too large'},413);
      const entry = {id:await sha256hex(item.key), body:new TextDecoder('utf-8',{fatal:true}).decode(raw)};
      bytes += new TextEncoder().encode(JSON.stringify(entry)).byteLength;
      if (bytes > 2_000_000) return json({error:'stream page too large'},413);
      entries.push(entry);
    }
    if (range && next && entries.length === 0) return json({error:'stream page unavailable'},503);
    const position = range ? (next && ['stream-range-v1',stream,start,end,last])
      : (page.truncated && ['stream-records-v1',stream,page.cursor]);
    const result = {entries, next_cursor:position ? btoa(JSON.stringify(position)) : null};
    if (new TextEncoder().encode(JSON.stringify(result)).byteLength > 2_000_000) return json({error:'stream page too large'},413);
    return Response.json(result,{headers:{'Cache-Control':'no-store'}});
  } catch { return json({error:'stream page unavailable'},503); }
}

async function handleStreams(request, env, url, scopes) {
  const parts = url.pathname.split("/").filter(Boolean); // v1 streams <name> <op>
  const [, , stream, op] = parts;
  if (parts.length !== 4 || !STREAM_NAME.test(stream ?? "")) return json({ error: "bad stream name" }, 400);

  if (op === 'records' && request.method === 'GET') {
    const params = url.searchParams;
    if (params.has('from') || params.has('until')) return streamRecords(env,stream,params);
    return await indexedRecords(env,stream,params) ?? streamRecords(env,stream,params);
  }
  if (op === 'index' && request.method === 'POST') {
    if (!scopes.some(s=>['admin','full'].includes(s))) return json({error:'forbidden'},403);
    let options;
    try {
      options=await request.json();
      if (!options || Array.isArray(options) || typeof options!=='object'
        || Object.entries(options).some(([k,v])=>!['reset','reconcile'].includes(k)||typeof v!=='boolean')) throw Error('invalid');
    } catch { return json({error:'invalid stream index options'},400); }
    try { return json(await enableStreamIndex(env,stream,options)); }
    catch { return json({error:'stream index unavailable'},503); }
  }

  if (op === "append" && request.method === "POST") {
    const body = await request.arrayBuffer();
    if (body.byteLength === 0 || body.byteLength > MAX_APPEND_BYTES) {
      return json({ error: "body must be 1..1MB of JSON" }, 400);
    }
    return json(await streamAppend(env, stream, body, new Date()));
  }
  if (op === "replay" && request.method === "POST") {
    // Projection rebuild: tee records into the pipeline WITHOUT writing
    // landing — for replaying existing landing objects into a recreated
    // table. Same enrichment as batch. Landing is never duplicated.
    // ?ingested_at= keeps the landing object's own ingest time in the rebuilt table.
    const at = url.searchParams.get("ingested_at");
    if (at !== null && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at)) {
      return json({ error: "ingested_at must be an ISO-8601 UTC timestamp with milliseconds" }, 400);
    }
    const records = await request.json();
    if (!Array.isArray(records) || records.length === 0 || records.length > 1000) {
      return json({ error: "body must be a JSON array of 1..1000 records" }, 400);
    }
    const ingested = at ?? new Date().toISOString();
    for (let i = 0; i < records.length; i += 100) {
      await env.EVENTS.send(
        records.slice(i, i + 100).map((record) => ({ stream, ingested_at: ingested, record }))
      );
    }
    return json({ replayed: records.length });
  }
  if (op === "batch" && request.method === "POST") {
    // Bulk import: ONE landing object holding the whole batch, pipeline sends
    // in chunks, and — unlike append — the latest.json pointer is left alone,
    // so historical imports never masquerade as the current position.
    let records;
    if (scopes.includes('admin') || scopes.includes('full')) {
      records = await request.json();
    } else {
      // Exact producers keep append's body bound; do not buffer an unlimited stream.
      const reader = request.body?.getReader(), chunks = [];
      let bytes = 0;
      try {
        while (reader) {
          const {done, value} = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > MAX_APPEND_BYTES) {
            await reader.cancel();
            return json({error:'batch body exceeds 1MB'}, 413);
          }
          chunks.push(value);
        }
      } finally { reader?.releaseLock(); }
      try {
        const body = await new Blob(chunks).arrayBuffer();
        records = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(body));
      } catch { return json({error:'body must be a UTF-8 JSON array of 1..1000 records'}, 400); }
    }
    if (!Array.isArray(records) || records.length === 0 || records.length > 1000) {
      return json({ error: "body must be a JSON array of 1..1000 records" }, 400);
    }
    const now = new Date();
    const key = `landing/${stream}/${now.toISOString().replace(/[:]/g, "-")}-batch-${crypto.randomUUID().slice(0, 8)}.json`;
    await archiveIndexed(env, stream, JSON.stringify(records), key, now.toISOString());
    const ingested = now.toISOString();
    for (let i = 0; i < records.length; i += 100) {
      await env.EVENTS.send(
        records.slice(i, i + 100).map((record) => ({ stream, ingested_at: ingested, record }))
      );
    }
    return json({ count: records.length, key });
  }
  if (op === "tail" && request.method === "GET") {
    const latest = await env.ARCHIVE.get(`state/${stream}/latest.json`);
    return latest
      ? new Response(latest.body, { headers: { "Content-Type": "application/json" } })
      : json(null);
  }
  if (op === "manifest" && request.method === "GET") {
    return json(await streamManifest(env, stream, url.origin));
  }
  return json({ error: "not found" }, 404);
}

async function handleArchiveGet(request, env, url) {
  let key;
  try { key = fileKey(url.pathname); } catch { return json({ error: "bad key" }, 400); }
  if(privateStreamKey(key))return json({error:'private_stream_key'},403);
  // HEAD: DuckDB's httpfs sizes files with HEAD before ranged GETs
  if (request.method === "HEAD") {
    const head = await env.ARCHIVE.head(key);
    if (!head) return new Response(null, { status: 404 });
    const headers = fileHeaders(head);
    return new Response(null, { headers });
  }
  // range: pass the Headers object only when a Range header exists — R2
  // parses it natively. No onlyIf: conditional requests aren't needed and
  // passing arbitrary headers there caused 500s.
  const rangeHeader = request.headers.get("Range");
  const obj = rangeHeader
    ? await env.ARCHIVE.get(key, { range: request.headers })
    : await env.ARCHIVE.get(key);
  if (!obj) return json({ error: "not found" }, 404);
  const headers = fileHeaders(obj);
  if (rangeHeader && obj.range) {
    const start = obj.range.offset ?? Math.max(0, obj.size - (obj.range.suffix ?? 0));
    const length = obj.range.length ?? obj.size - start;
    headers.set("Content-Length", String(length));
    headers.set("Content-Range", `bytes ${start}-${start + length - 1}/${obj.size}`);
    return new Response(obj.body, { status: 206, headers });
  }
  headers.set("Content-Length", String(obj.size));
  return new Response(obj.body, { headers });
}

// --- CORS: browser clients on the origins the owner lists in CORS_ORIGINS -----
//
// The API authenticates with a bearer token, never cookies, so CORS only has to
// let a listed app origin read responses. Unlisted origins get nothing; the
// Access-protected /login pages are same-origin forms and never get CORS.
function corsOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return null;
  const listed = (env.CORS_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return listed.includes(origin) ? origin : null;
}

function withCors(response, origin) {
  const out = new Response(response.body, response);
  out.headers.set("Access-Control-Allow-Origin", origin);
  out.headers.append("Vary", "Origin");
  out.headers.set("Access-Control-Expose-Headers", "ETag, Content-Range, Date, Retry-After, X-Content-SHA256");
  return out;
}

function preflight(request, env) {
  const origin = corsOrigin(request, env);
  if (!origin) return json({ error: "origin not allowed" }, 403);
  return withCors(new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, If-None-Match, Range, X-Content-SHA256",
      "Access-Control-Max-Age": "86400",
    },
  }), origin);
}

export default {
  // Every commit inside a request or cron run wakes the replicas (changes.js).
  fetch(request, env, ctx) {
    return withChangeSignal(env, ctx, async () => {
      const url = new URL(request.url);
      if (loginPath(url.pathname)) return handle(request, env, ctx, url);
      if (request.method === "OPTIONS") return preflight(request, env);
      const response = await handle(request, env, ctx, url);
      const origin = corsOrigin(request, env);
      // A copied 101 loses its WebSocket, and CORS does not apply to one.
      return origin && response.status !== 101 ? withCors(response, origin) : response;
    });
  },

  scheduled(event, env, ctx) {
    return withChangeSignal(env, ctx, async () => {
      // One Worker, two schedules — dispatch on which trigger fired.
      if (event.cron === SWEEP_CRON) {
        if (env.CAPTURE_HEALTHCHECK_URL) {
          ctx.waitUntil(intakeHealthy(env, event.scheduledTime).catch(() => false).then(healthy =>
            pingHealthcheck(env.CAPTURE_HEALTHCHECK_URL, "capture intake", healthy ? "" : "/fail")));
        }
        ctx.waitUntil(ensureColumnsTable(env.DB).then(() => logDerive(sweep(env.DB, env))));
        ctx.waitUntil(repairStreamIndexes(env).catch(()=>console.warn('stream index maintenance pending')));
      }
      // Awaited, not waitUntil: a failed backup fails the cron run, so the
      // provider's cron history shows it (backup.js also notifies).
      else {
        try {
          await backup(env, new Date(event.scheduledTime));
        } catch (error) {
          await pingHealthcheck(env.BACKUP_HEALTHCHECK_URL, "backup", "/fail");
          throw error;
        }
        await pingHealthcheck(env.BACKUP_HEALTHCHECK_URL, "backup");
      }
    });
  },
};

// Called every round or page. schema/pull (once per schema change) keeps the
// full setup: it is what initializes governance storage on a fresh hub.
const REPLICA_READS = new Set(["/v1/views/snapshot", "/v1/rows/pull", "/v1/cursor", "/v1/stats"]);

async function handle(request, env, ctx, url) {
  if (url.pathname === "/health") return json({ ok: true });

  if (request.method === "GET" || request.method === "HEAD") {
    const icon = url.pathname === "/favicon.svg" ? [faviconSvg,"image/svg+xml"]
      : url.pathname === "/favicon.png" ? [faviconPng,"image/png"] : null;
    if (icon) {
      const [bytes, contentType] = icon;
      return new Response(request.method === "HEAD" ? null : bytes, {
        headers: {"Content-Type":contentType,"Cache-Control":"public, max-age=3600","X-Content-Type-Options":"nosniff"},
      });
    }
  }

  if (loginPath(url.pathname)) {
    try {
      return await handleLogin(request, env, ctx, url);
    } catch {
      return json({ error: "login unavailable" }, 500);
    }
  }

  const tenant = await authenticate(request, env, ctx);
  if(pushRegistrationRoute(request))return handlePushRegistration(request,tenant,env);
  let restricted;
  const policyView=tenant && checkedReads(tenant.db);
  try {
    restricted = tenant ? restrictedTables(env,tenant.scopes) : new Map();
    if (tenant && restricted.size) {
      restricted = await currentRestrictions(tenant.db,policyView,restricted);
    }
  } catch {
    return json({error:'policy unavailable'},503);
  }
  const governance=governanceOperation(request);
  if (governance) {
    if (!tenant) return governanceFailure(governance,401,'permission_denied');
    if (!tenant.governance || (governance.name==='approveProposal'||governance.approve ? !tenant.governance.approve : governance.read ? !tenant.governance.propose&&!tenant.governance.approve : !tenant.governance.propose))
      return governanceFailure(governance,governance.read?200:403,'permission_denied');
    if(governance.changeset)return handleChangesetGovernance(request,{...tenant,restricted},env,governance);
    return handleGovernance(request,{...tenant,restricted},env,governance);
  }
  if (!tenant) {
    const session = url.pathname.startsWith("/v1/session");
    return json({ error: session ? "unauthorized" : "forbidden" }, session ? 401 : 403);
  }
  if (url.pathname === "/v1/session") return handleSession(request, tenant, env, restricted);
  if (url.pathname === "/v1/files") {
    const broad = ["admin", "full"].some((scope) => tenant.scopes.includes(scope));
    return listFiles(request, tenant.archive, url, broad ? [""] : filePrefixes(tenant.scopes, "read"));
  }
  if (url.pathname.startsWith('/v1/intake/')) return intake(request,tenant,env);
  if (url.pathname.startsWith('/v1/captures/')) return captureGateway(request,tenant,env);
  if (url.pathname === '/v1/rows/query') return rowsQuery(request,tenant,env,restricted);
  if (url.pathname === '/v1/rows/totals') return rowsTotals(request,tenant,restricted);
  if (url.pathname === "/v1/derive/online") {
    const reply = (body, status) => new Response(JSON.stringify(body), {
      status, headers: {"Content-Type": "application/json", "Cache-Control": "no-store"},
    });
    if (request.method !== "POST") return reply({error: "method not allowed"}, 405);
    try {
      const body = await request.json();
      const {table, id, col} = body ?? {};
      const identifier = value => typeof value === "string" && /^[a-z][a-z0-9_]{0,79}$/.test(value);
      if (!identifier(table) || !identifier(col) || typeof id !== "string" || !id || id.length > 128
        || Object.keys(body).some(key => !["table","id","col"].includes(key))) {
        return reply({error: "invalid online derivation request"}, 400);
      }
      if ((!broadTableAccess(tenant.scopes, "read") && !authorizeTable(tenant.scopes, "read", table))
        || restrictedColumns(restricted, table)) return reply({error: "insufficient scope"}, 403);
      const result = await deriveRows(tenant.db, env, table, [id], {col, online: true});
      if (result.failed.length) return reply({error: "online derivation unavailable"}, 503);
      return result.view ? reply(result.view, 200) : reply({error: "not found"}, 404);
    } catch {
      return reply({error: "online derivation unavailable"}, 503);
    }
  }
  if (url.pathname === '/v1/profiles/references' && request.method === 'GET') {
    if (!tenant.scopes.includes('full') && !tenant.scopes.includes('admin')) return json({error: 'insufficient scope'}, 403);
    const table=url.searchParams.get('table'),column=url.searchParams.get('column');
    if (!table || !column) return json({error: 'table and column required'}, 400);
    const profiles=await profileReferences(env,table,column);
    return profiles ? json({profiles}, 200) : json({error: 'profiles unreadable'}, 503);
  }
  if (url.pathname === '/v1/consumer/config') return consumerConfig(request,tenant,env);
  if (url.pathname === '/v1/catalog/projection') return catalogProjection(request,tenant,restricted);
  if (url.pathname === '/v1/rows/delete') {
    try { return await deleteRow(request,tenant,env,restricted); }
    catch (error) {
      if (error instanceof ScopeDenied) return json({error:'insufficient scope'},403);
      if (String(error).includes('life_write_budget')) return json({error:'write_capacity'},503);
      return json({error:'delete_unavailable'},503);
    }
  }
  if (url.pathname === "/v1/rows/create") return handleCreation(request,tenant,env,restricted);
  if (url.pathname === "/v1/subscriptions" || url.pathname.startsWith("/v1/subscriptions/")) return handleSubscription(request,tenant,restricted);
  if (["/v1/schema/pull", "/v1/schema/push"].includes(url.pathname) && (restricted.size || !hasSchemaAccess(tenant.scopes))) {
    return json(scopedReplicaUnsupported, 403);
  }
  const rowOperation = request.method === "POST"
    ? ({"/v1/rows/pull":"read","/v1/cursor":"read","/v1/rows/push":"write","/v1/rows/insert":"write","/v1/rows/patch":"write"})[url.pathname] : null;
  const narrowRows = rowOperation && !broadTableAccess(tenant.scopes,rowOperation);
  const optionsRequest = url.pathname === '/v1/catalog/options' && request.method === 'GET';
  if (!narrowRows && !optionsRequest && !allowed(url.pathname, request.method, tenant.scopes)) {
    return json({ error: "insufficient scope" }, 403);
  }

  try {
    if (optionsRequest) {
      if (url.searchParams.getAll('table').some(table=>restrictedColumns(restricted,table))) throw new ScopeDenied();
      return json(await scopedOptions(url.searchParams,tenant.db,tenant.scopes));
    }
    const direct=restricted.size && request.method==='POST' &&
      (rowOperation || url.pathname==='/v1/derive' || url.pathname==='/v1/derive/resolve');
    const directBody=direct ? await request.json() : undefined;
    if (directBody && typeof directBody.table==='string' && /^catalog_/i.test(directBody.table)) throw new ScopeDenied();
    if (directBody) {
      if (url.pathname==='/v1/rows/pull') {
        const targets = Array.isArray(directBody.batch) ? directBody.batch : [directBody];
        if (targets.some(item=>typeof item?.table!=='string' || /^(?:_|catalog_)/i.test(item.table))) {
          throw new ScopeDenied();
        }
        const batch=Array.isArray(directBody.batch), items=batch ? directBody.batch : [directBody];
        const projected=items.filter(item=>restrictedColumns(restricted,item?.table));
        if (projected.some(item=>!restrictedRead(restricted,tenant.scopes,item.table,item.columns)
          || (item.since!==undefined && item.since!=='')
          || !restrictedRead(restricted,tenant.scopes,item.table,['id',...Object.keys(item.where ?? {})]))) {
          throw new ScopeDenied();
        }
        if (projected.length && !narrowRows) {
          const out=batch ? await pullBatch(items,tenant.db,false,restricted,policyView.reads) : await scopedRows(directBody,tenant.db);
          return out instanceof Response ? out : json(out);
        }
      } else if (restrictedColumns(restricted,directBody.table) ||
        /^(?:_|history$|purges$)/i.test(directBody.table) ||
        (Array.isArray(directBody.history) && directBody.history.some(row=>restrictedColumns(restricted,row?.tbl))) ||
        (directBody.table?.toLowerCase?.()==='provenance' &&
          [directBody.values,...(Array.isArray(directBody.rows)?directBody.rows:[])].some(row=>
            restrictedColumns(restricted,row?.from_kind) || restrictedColumns(restricted,row?.to_kind))) ||
        (Array.isArray(directBody.tables) && directBody.tables.some(table=>
          restrictedColumns(restricted,table) || /^(?:_|catalog_)/i.test(table)))) {
        throw new ScopeDenied();
      }
    }
    if (narrowRows) {
      const body = direct ? directBody : await request.json();
      if (!body || !(rowOperation === 'read' ? authorizeRead(tenant.scopes,url.pathname,body)
        : authorizeTable(tenant.scopes,rowOperation,body.table)
          || (url.pathname === '/v1/rows/patch' && authorizeRowPatch(tenant.scopes,body))
          || (url.pathname === '/v1/rows/insert' && authorizeEdges(tenant.scopes,body))) || Object.hasOwn(body,"history")) {
        return json({error:"insufficient scope"},403);
      }
      if (rowOperation === "read") {
        const out = url.pathname === "/v1/cursor" ? await scopedCursor(body.tables,tenant.db)
          : body.batch !== undefined ? await pullBatch(body.batch,tenant.db,true) : await scopedRows(body,tenant.db);
        return out instanceof Response ? out : json(out);
      }
      if (url.pathname === '/v1/rows/patch') {
        assertGenericBody(body);
        const out=await patchChecked(tenant.db,body,scopedPatchTable,await editAuditWriter(env,tenant));
        return out instanceof Response ? out : json(out);
      }
      if (!Array.isArray(body.columns) || !body.columns.includes('id') || !Array.isArray(body.rows)) {
        return json({error:"insufficient scope"},403);
      }
      // Only authorizeEdges admits provenance here (never an ordinary table grant).
      const policy = body.table === 'provenance' ? edgePolicy(body.rows)
        : url.pathname === '/v1/rows/insert' ? scopedInsertTable(body.columns) : scopedTable;
      await policy(tenant.db,body.table,true,body.rows.map(row=>row?.id));
      const out = await ROUTES[url.pathname](body,tenant.db,env,ctx,policy,tenant);
      return out instanceof Response ? out : json(scopedResult(out));
    }
    if (url.pathname.startsWith("/v1/files/")) {
      if (url.pathname === "/v1/files/rehome" && request.method === "POST") {
        if (!tenant.admin) return json({ error: "insufficient scope" }, 403);
        await ensureUsage(tenant.authDb);
        return await rehomeFile(request, tenant.archive, canonicalKey, (n) => notify(tenant.authDb, n), tenant.name);
      }
      if (["GET", "HEAD"].includes(request.method)) return await handleArchiveGet(request, env, url);
      if (isMultipart(url)) {
        if (!["admin", "full"].some((scope) => tenant.scopes.includes(scope))) return json({ error: "insufficient scope" }, 403);
        let key;
        try { key = fileKey(url.pathname); } catch { return json({ error: "bad key" }, 400); }
        return await multipartFile(request, tenant.archive, url, key);
      }
      if (!["PUT", "DELETE"].includes(request.method)) return json({ error: "method not allowed" }, 405);
      let key;
      try { key = fileKey(url.pathname); } catch { return json({ error: "bad key" }, 400); }
      if (request.method === "PUT") return await putFile(request, tenant.archive, key);
      await ensureUsage(tenant.authDb);
      return await deleteFile(url, tenant.archive, key, (n) => notify(tenant.authDb, n), tenant.name);
    }
    if (url.pathname.startsWith("/v1/tokens/") && request.method === "POST") {
      const route = TOKEN_ROUTES[url.pathname];
      if (!route) return json({ error: "not found" }, 404);
      const out=await route(await request.json(), tenant, env);
      return out instanceof Response?out:json(out);
    }
    if (url.pathname === "/v1/archive/query" && request.method === "POST") {
      // proxy to R2 SQL with the hub's own service credential, so clients
      // never hold a provider token. Table: soma.events (stream, ingested_at, record.*)
      const { sql } = await request.json();
      const resp = await fetch(
        `https://api.sql.cloudflarestorage.com/api/v1/accounts/${env.ACCOUNT_ID}/r2-sql/query/${env.ARCHIVE_BUCKET}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${env.R2_SQL_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ query: sql }),
        }
      );
      return new Response(resp.body, {
        status: resp.status,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname === "/v1/catalog" && request.method === "GET") {
      await ready(tenant.db);
      const out = {};
      for (const [key, t] of [["tables", "catalog_tables"], ["properties", "catalog_columns"], ["rules", "catalog_rules"]]) {
        const exists = await tenant.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").bind(t).first();
        const { results } = exists ? await tenant.db.prepare(`SELECT * FROM ${qident(t)} WHERE deleted_at IS NULL ORDER BY id`).all() : { results: [] };
        out[key] = (results ?? []).filter(row=>
          !restrictedColumns(restricted,t==="catalog_tables" ? row.id : row.tbl)
          && !restrictedColumns(restricted,row.ref_table)
          && !['sql','options_sql','default_value','derived_by'].some(key=>
            typeof row[key]==='string' && mentionsRestricted(row[key],restricted)));
      }
      const text = JSON.stringify(out);
      const etag = `"${(await sha256hex(text)).slice(0, 32)}"`;
      if (request.headers.get("If-None-Match") === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
      return new Response(text, { headers: { "Content-Type": "application/json", ETag: etag } });
    }
    if (url.pathname === "/v1/backups" || url.pathname.startsWith("/v1/backups/")) {
      if (restricted.size && url.pathname.startsWith("/v1/backups/")) throw new ScopeDenied();
      return await handleBackups(request,env,url);
    }
    if (url.pathname.startsWith("/v1/streams/")) return await handleStreams(request, env, url, tenant.scopes);
    if (url.pathname === "/v1/changes" && request.method === "GET") {
      if (url.searchParams.getAll('table').some(table=>restrictedColumns(restricted,table))) throw new ScopeDenied();
      return await changesRoute(env, url, request, [...restricted.keys()]);
    }
    if (url.pathname === "/v1/changes" && request.method === "POST")
      return json({ ticket: await issueTicket(env.HUB_TOKEN, tenant.hash ?? await hashToken(env.HUB_TOKEN)) });
    if (
      url.pathname.startsWith("/v1/archive/") &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      return await handleArchiveGet(request, env, url);
    }
    if (!(url.pathname in ROUTES) || request.method !== "POST") {
      return json({ error: "not found" }, 404);
    }
    if (url.pathname === "/v1/backup") {
      return json({ keys: await backup(env, new Date()) });
    }
    // Replica reads (each page of a cold download is one) skip the write path's
    // governance setup and the audit while the schema is unchanged.
    const body=direct ? directBody : await request.json();
    assertGenericBody(body);
    // A push's known reads need nothing from the audit: on an isolate that is
    // set up they are in flight while it runs, and dropped unless it passes.
    const ahead = url.pathname === "/v1/rows/push" && prepared.has(tenant.db) ? pushAhead(body, tenant.db) : null;
    const setup = await (REPLICA_READS.has(url.pathname) ? readReady(tenant.db) : ready(tenant.db));
    const out = await ROUTES[url.pathname](body, tenant.db, env, ctx, null, tenant, restricted, policyView.reads, setup ? null : ahead);
    return out instanceof Response ? out : json(out);
  } catch (e) {
    if (e instanceof ScopeDenied) return json({error:"insufficient scope"},403);
    if (narrowRows || optionsRequest) return json({error:"row request failed"},400);
    // D1 sheds load per 10 s window; a 503 + Retry-After lets clients back off.
    if (String(e).includes('D1 DB is overloaded')) return new Response(JSON.stringify({error:'hub overloaded'}),{status:503,headers:{'content-type':'application/json','retry-after':'10'}});
    // The daily backup's D1 export blocks every query for its duration (about a minute).
    if (String(e).includes('long-running export')) return new Response(JSON.stringify({error:'hub backup running'}),{status:503,headers:{'content-type':'application/json','retry-after':'60'}});
    return json({ error: String(e) }, 500);
  }
}

export { ROUTES, SWEEP_CRON, allowed, authenticate, validatePush, TOKENS_TABLE };
