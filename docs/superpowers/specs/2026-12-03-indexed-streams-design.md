# Indexed stream reads

## Outcome

Upgrade the existing `GET /v1/streams/<name>/records` endpoint so callers can resume from a durable checkpoint. Existing `{entries:[{id,body}],next_cursor}` pages remain usable. Add `checkpoint` on indexed pages. There is one stream-reading endpoint, not a parallel API for consumers to choose.

The client selects observations by producer event time, not arrival or ingestion time. Phone clocks ahead of the server are not permanently discarded; future observations become eligible when the evaluation clock reaches them. Missing data or incomplete recovery holds automatic work. No age cutoff is imposed on the last known valid observation.

## Ownership and storage

Soma owns its archive and internal stream index. Use its existing private operational database, `AUTH_DB`, for object references, sequence numbers and bootstrap state. No record bodies or blobs go in D1. Raw originals stay byte-verbatim in R2. Agent Dispatch owns its checkpoint/reducer cache under its own XDG state directory. Credentials stay in native secure storage.

No new provider resource or grant is needed. Existing exact stream read grants authorize reads of that stream only; full owner/operator access configures indexing. Automatic task dispatch remains disabled until initial candidate/date-cutoff approval.

## Durable append and recovery

For an append or import, create an R2 journal object containing the original bytes and generated target metadata, then archive the original under its permanent landing key. Insert an idempotent index row with a monotonic sequence; delete only the temporary journal copy after indexing succeeds. Existing retained originals are never deleted. A database failure after archival leaves the journal for recovery and preserves the existing producer availability contract. Archive failures remain errors and leave recoverable journal state. Recovery never replays captures or tees historical entries into the analytical pipeline.

Every indexed read first reconciles a bounded batch of pending journals. Incomplete/error recovery cannot advertise an empty completed snapshot. Index insertion is unique by permanent landing key, so retries and concurrent recovery do not duplicate a record or replace its sequence. An uncertain archive write verifies the already-present bytes instead of overwriting different data.

## Existing archive

An owner invokes `soma stream index <name>` through the supported interface. Each bounded call lists a metadata-only archive page and inserts missing object references in a transaction guarded by the bootstrap revision. No history bodies are fetched for this step. Normal appends are indexed concurrently. Bootstrap must finish before incremental checkpoints are published.

The service also repairs its archive inventory periodically using the existing scheduled sweep, so late unjournaled keys from a pre-index in-flight writer receive a new index sequence instead of being permanently hidden by a checkpoint. This repair does not modify originals. Initial rollout completes bootstrap and final reconciliation after old deployed writers drain; two inventory passes alone do not prove drain.

## Read contract

Indexed sequence cursors bind stream, index generation and sequence. Complete pages return a checkpoint even when there is no next page, so a quiet poll reads only new metadata and fetches no old bodies. Generation mismatch forces a reset. Opaque pre-index cursors finish their existing archive walk on the same endpoint; new callers use the same endpoint and its sequence checkpoints.

Keep page count and byte limits, exact authorization, UTF-8 validation and whole-page failures. Fetch bodies with bounded concurrency. No source-specific predicates or personal stream names belong in service code.

## Dispatcher reducer

Persist checkpoint, last selected valid observation and pending future observations atomically in one private state file, bound to endpoint/stream/index generation. Every fresh pass drains complete pages before advancing state. Partial failures retain the previous state. Future observations are retained for later evaluation. A backward clock adjustment that makes the selected observation future invalidates the cache and replays to find the correct earlier state.

Explicit request scheduling and task receipt locks remain unchanged. Only automatic due work consumes the location calendar. Preview stays read-only for tasks and cannot report missing service readiness/access as an empty candidate list.

## Verification and rollout

TDD covers append/archive/index/delete failures, duplicate/concurrent recovery, bootstrap races, late keys, empty polls, cursor isolation, byte/UTF-8 limits, page failure, clock skew and rollback, restart cache and future observations. Mutation-check the durability boundary, checkpoint advancement and authorization. Review the source independently.

Deploy service through CI, verify it, complete index bootstrap/reconciliation through the installed interface, then install the dispatcher with automatic dispatch disabled. Measure cold bootstrap once and warm/startup/fresh-poll timings. Present the initial candidate IDs and date cutoff for activation approval. Do not create native agent test sessions or revoke existing credentials.
