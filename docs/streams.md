
## Indexed record reads

The existing `GET /v1/streams/<name>/records` returns the same verbatim `entries`
and `next_cursor`. An enabled index adds `checkpoint`: null on intermediate pages,
and an opaque string on the final page. Pass that final checkpoint as `cursor` on
the next read to receive only new archived objects. Each walk freezes its upper
sequence, so concurrent appends are read on the next walk. Checkpoints bind the
stream and index generation. A 409 requires rebuilding the consumer projection
from zero. A consumer must commit its projection and checkpoint together after
all pages succeed. Existing R2 cursors finish their walk through the same endpoint.
Clients that depend on checkpoints must reject pages without that field immediately;
unindexed streams and metadata-unavailable initial reads retain the archive-only
response without a checkpoint. Read grants remain `streams:read:<name>`.

The owner runs `soma stream index <name>` to advance a bounded metadata-only
inventory page (up to 1,000 references), repeating until `complete` is true. Use
`--reconcile` for another inventory pass, or `--reset` once to rotate generation
and restart bootstrap. These maintenance operations require full/admin access.
Do not repeat `--reset` on each page. Bootstrap/reconciliation must finish after
old deployed writers have drained before a new consumer is activated. Scheduled
inventory also repairs late unjournaled objects with new sequence numbers, but
that eventual repair is not a proof of completed deployment drain. Backup/restore
operators must reset index generation after restoring the auth registry.

Private auth-store index rows contain only object references, byte lengths,
sequence numbers and inventory progress. Originals and pending write journals live
in R2. Append writes a journal before conditionally creating the immutable original;
index outages preserve recoverable bytes without turning successful archival into
a producer failure. Recovery is idempotent per original key; separate producer
POST retries retain the existing at-least-once semantics. Global scheduled recovery
also finds journals for streams not yet registered in the index. The private
`_stream-index/` namespace is unavailable through generic file operations, and
`landing/` originals cannot be overwritten, deleted or rehomed through those routes.
