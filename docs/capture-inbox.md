# Verbatim capture inbox

The optional service accepts complete source text without classification. An
operator configures `CAPTURE_INBOX_POLICIES` and enrollment profiles. Deploying
code alone enables no consumer. Policy IDs start with a lowercase letter and
contain lowercase letters, digits and hyphens (maximum64 characters).

## Configuration and authority

Each device independently enrolls with `intake:submit:<policy>` and
`intake:read:<policy>`. A separate filing operator enrolls with
`intake:finalize:<policy>`. These imply no SQL, table, schema, replica or admin
access. Current profile revisions are checked on every operation. `/v1/session`
advertises configured rights and an opaque intake subject, never a token hash.

A policy contains `tasks`, `calendar`, `targets`, and optionally `executions`, a
per-capture log row. Without `executions` a capture writes only its task. Output bindings
contain a catalogued ordinary `table`, logical-to-physical `columns`, and scalar
physical-column `defaults`. Task columns are `title`, `notes`, `dispatch`, and
optional `due_date`. Execution columns are `raw_text`, `source`, `created_item`,
`outcome`. Defaults supply dispatch/outcome strings and cannot override other
mapped or lifecycle columns. Calendar holds IANA `timeZone` and `dayStartMinutes`
(0-1439). Targets lists at most100 ordinary tables whose exact IDs and tombstones
may be verified for filing. All are operator state, never capture input.

## Native operations

POST JSON with Bearer authentication to `/v1/intake/<policy>`. Maximum request
size is524288 bytes. Responses have `Cache-Control: no-store`.

```json
{"capture_id":"11111111-2222-3333-4444-555555555555","raw_text":"The complete original thought","source":"native-client"}
```

Persist the lowercase UUID before sending. Source is optional/null or at most64
characters. Text must be nonblank, valid Unicode, at most131072 UTF-8 bytes;
excess input is rejected, never truncated. Acceptance returns `status:accepted`,
that exact `capture_id`, and nonempty `call_id` only after every checked output
is verified. Source, output plan and calendar are frozen in the private ledger.
Retries reuse the same UUID/text/source. User edits and tombstones are never
reset. Timeout or malformed/mismatched acknowledgment means uncertain delivery.

Device receipt request: `{"action":"receipt","capture_id":"<uuid>"}`. Only the
bound device can read its digest/state or immutable filing receipt, never raw
source or another device's record.

The same bound device can request cleanup proof with
`{"action":"cleanup_receipt","capture_id":"<uuid>"}`. A `state:queued`
response includes `capture_id`, `source_digest`, and the `task` reference, plus
`execution` when the capture wrote one (each with `table` and `id`). Soma checks the full
original text in the committed task and any execution, their exact linkage, and
that the frozen plan requested dispatch for the live task. A task still
Requested qualifies during agent sign-in. Incomplete captures, archive-only
imports, and mismatched source rows return no queue proof. This operation
uses the existing intake read grant. The device independently matches its
latest native source revision before cleanup.

The separately enrolled filing operator submits:

```json
{"action":"finalize","request":{"capture_id":"11111111-2222-3333-4444-555555555555","actor":"<original-actor>","items":[{"table":"work_items","id":"<exact-target-id>"}]}}
```

Preserve original actor and complete ordered target list. Optional `client_id`
must match the imported legacy client or bound opaque subject. Full durable
inline task (and any execution) text and every live target identity are verified. Filing
never completes the underlying human task. Success returns immutable
`state:filed`, `capture_id`, `source_digest`, `actor`, and all `items`.

Before retrying an uncertain finalize, the filing operator uses
`{"action":"filing_receipt","capture_id":"<uuid>"}`. This reads only receipt
metadata without borrowing device authentication. Compare every field against
the preserved request. Absence alone does not authorize retry before source and
target reconciliation. Device submit/read grants cannot use this operation.

Invalid input422; insufficient authority403; missing/other-owner404; conflicting
payload/immutable receipt or stale profile409; unavailable/uncertain503. No error
authorizes a new UUID, substitute credential, reduced refs or source cleanup.

## Administrative history migration

POST to `/v1/intake/<policy>/migrate` through the owning administrative operator
interface. A `full` replica, device or filing scope is insufficient. Keep auth in
memory/native storage, never export files or command arguments. Exports contain
private original source text and need private storage.

- `{"action":"export","limit":5}` returns version1, policy, records and
  `next_after`. Continue with `after` until null. Limit1-20; use small pages for
  large sources. No token hashes or credentials are exported.
- `{"action":"import","records":[...]}` accepts1-20 complete records within
  the request bound. Preserve UUID, payload, SHA-256 digest, frozen bindings and
  rows, original actor, all refs and legacy client ID. Entire batches validate
  before writing only the private ledger. No captures are submitted, sessions
  dispatched or business rows recreated. Equal retries are idempotent; conflicts
  fail. Incomplete history requires separate reconciliation, never relabeling.
- Unknown devices use `client_subject:null` and stay device-unreadable. After
  independent proof of original client and new enrolled subject,
  `{"action":"bind","capture_ids":["<uuid>"],"client_subject":"<opaque-subject>"}`
  binds at most100 exact records. The subject needs a live submit grant and
  current profile. Existing ownership cannot transfer. Never infer ownership
  from source labels or device display names.

Records have exactly `capture_id`, `client_subject`, `legacy_client_id`,
`source_digest`, `payload`, `plan`, `complete:true`, `filing`. Plan has `bindings`
and `rows`: the frozen task row, then the execution row when the bindings have
`executions`, or zero rows for archive-only history.
Archive-only records cannot create filing evidence. A nonnull filing must match
capture/digest/state/actor/items and have its source rows. This administrative
trust boundary requires operators to verify old immutable receipts and complete
source evidence before import, never manufacture receipts.

Keep old service, credentials, originals and local journals until all callers
and historical receipts are reconciled and replacement runtime verified.
Migration or deployment does not authorize stop, revocation or source deletion.
