# Capture Inbox Design

## Intent and ownership

Soma provides a generic verbatim capture and verified-filing operation. A native
client needs an endpoint and its own scoped enrollment, not a pipeline provider
credential. An independent task dispatcher consumes ordinary task rows. A media
application owns its restricted resolver behind Soma's existing capture gateway.
Soma's private capture ledger belongs to this service, never to a public user
schema, a consumer's backing store, or a client configuration file.

The current capture service remains available until consumers, history and
receipt reads are migrated and verified. Stopping it or revoking its callers is
a separate, exact operational approval. Raw originals and previous receipts are
retained. Source notes are neither reread nor deleted by this API.

## Requirements

- The service shall preserve a canonical capture UUID, full UTF-8 source and
  original caller label before creating a task. It shall perform no inference.
- The service shall accept requests at `POST /v1/intake/<policy>` using the
  existing `{capture_id,raw_text,source?}` client payload. A successful reply
  shall contain `status: accepted`, the same UUID and an opaque durable `call_id`.
- The service shall return acceptance only after the frozen output rows have
  been verified or committed. A lost response shall be retried with the same
  UUID. There is no new queue or schedule.
- When a UUID is reused with a different body or caller, the service shall
  return a conflict without changing the original operation or any user row.
- The service shall freeze operator-configured table/column bindings, defaults,
  task calendar and output identities on first submission. Retries shall not
  retarget rows or overwrite user edits or tombstones.
- The service shall use the existing checked catalog writer and invariants.
  Source task and execution rows shall remain ordinary syncable data.
- The private AUTH_DB ledger shall retain the original source and output plan.
  DATA_DB writes and the ledger receipt are separate commits: an interruption
  shall reconcile deterministic identities, never blindly overwrite a row.
- Capture devices shall have only policy-specific submit/read capabilities.
  Filing operators shall have a separate policy-specific finalize capability.
  Neither shall inherit general table access, administrative or replica access.
- Current enrollment-profile revisions shall be checked before operations.
  A capability shall be advertised only for a valid installed policy.
- `action: receipt` shall return only an owned capture's source digest and
  captured/received/filed state. It shall not return original bodies.
- `action: finalize` shall preserve the original actor and complete target list
  in an immutable receipt. Before issuing a new receipt it shall verify the
  live original task/execution and full inline source, plus exact target IDs
  and null tombstones. Missing authority or evidence shall fail closed.
- Allowed target tables and source bindings shall be operator configuration,
  not caller-selected authority. A target ID shall not expose arbitrary fields.
- An identical finalization shall return its original receipt. A conflicting
  finalization shall fail without changing it. Timeouts are uncertain outcomes.
- An administrative import shall preserve original IDs, bindings, actors,
  digests and receipts, require explicit new-caller binding, reject conflicting
  existing records and never create business rows or re-execute old captures.
- Import/export shall exclude credentials, token hashes and provider config.
  Unknown original owners and unfinished legacy operations shall remain held
  for explicit reconciliation instead of being guessed or replayed.

## Policy and wire contract

`CAPTURE_INBOX_POLICIES` is service-owned JSON keyed by policy ID. Each policy
contains mapped task and execution bindings, configurable default values, a civil
calendar and the table allowlist for identity/tombstone verification. Logical
source fields are generic; no personal schema, status vocabulary or addresses
ship in source. The service validates identifiers, ordinary catalog ownership,
required mappings, limits and configuration before any mutation.

Scopes are `intake:submit:<policy>`, `intake:read:<policy>` and
`intake:finalize:<policy>`. They are explicit enrollment grants. New profiles,
exact target allowlists and native device approvals require concrete operational
authorization; deployment alone activates none of them.

The compatibility receipt shape is `{capture_id,source_digest,state,actor,items}`
for filed sources; `items` contains exact `{table,id}` references. Finalize accepts
`{action:"finalize",request:{capture_id,actor,items,client_id?}}`; an optional
legacy source client must match its imported binding. Old receipt identities are
mapped explicitly during import, without copying credentials or disclosing raw
source through read-only receipts.

## Verification

Use real Worker HTTP tests with independent SQLite auth/data databases and
synthetic catalog bindings. Cover malformed requests, oversized UTF-8 input,
revocation and changed profiles; caller isolation; retries, configuration changes,
concurrent delivery, tombstones and lost writes; full original source retention;
filing source/target checks and immutable actor/allrefs receipts; denied raw/table
reads; and import conflicts without business effects. Mutate identity, scope,
source, tombstone and immutable-receipt checks. Retain existing gateway contracts.

Client verification uses isolated storage and a fake service before actual
migration. Verify Notes through normal scheduled cleanup only, with ID-only
source membership and protected-body exclusion.
