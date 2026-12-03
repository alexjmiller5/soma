# Indexed Streams Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans to implement task by task.

**Goal:** Efficient incremental reads through the existing stream endpoint, preserving event-time semantics and archival durability.

**Architecture:** R2 journal/original bytes plus private D1 metadata index, metadata-only bootstrap and bounded pending recovery. Existing record pages gain a durable checkpoint. Dispatcher state atomically combines that checkpoint and its location reducer.

**Tech Stack:** Existing Worker JavaScript, D1/R2, Bun tests; existing Python/httpx/pytest dispatcher and CLI.

**Spec:** `docs/superpowers/specs/2026-12-03-indexed-streams-design.md`

## Global Constraints

- No blobs in D1; no credentials in caches; no personal data in source.
- One existing stream read endpoint and existing exact read grants.
- R2 originals remain unchanged; temporary journals are operational copies only.
- No native agent test launches, token revocation or automatic activation.
- Explicit task/calendar behavior, blockers and durable task receipts stay intact.

## Review Focus

- Archive succeeds while index fails: retry must discover the original exactly once.
- Concurrent append/recovery/bootstrap cannot lose or duplicate a checkpointed entry.
- Old in-flight writers may insert behind an archive cursor; inventory repair must eventually surface them with new sequences.
- Slightly ahead phone time and backward host clock changes must not choose an incorrect zone.
- Restart/partial reads must not advance the checkpoint without the reducer.

### Task 1: Durable service index

**Files:** Create `worker/src/stream-index.js`, `worker/test/stream-index.test.js`; modify `worker/src/index.js`, `worker/test/streams.test.js`.
**Interfaces:** `archiveIndexed(env,stream,body,key,ingested)`, `enableStreamIndex(env,stream)`, `indexedRecords(env,stream,params)` and scheduled `repairStreamIndexes(env)`.

- [ ] Write failing real D1/R2-fake tests for journal recovery, exact bytes, unique sequences, bootstrap and late inventory.
- [ ] Run failing tests, implement metadata-only schema and R2 journal protocol, then make tests pass.
- [ ] Add same-endpoint indexed pages/checkpoints, bounded concurrency and pre-index cursor compatibility; test scope/cursor/byte guards.
- [ ] Run full Worker suite and focused mutation probes. Update current service contract docs.

### Task 2: User interface and client reducer

**Files:** Modify `src/soma/__init__.py`, CLI tests; dispatcher `hub.py`, `schedule.py`, `handoffs.py` only if atomic-write helper is shared; add reducer/cache integration tests.
**Interfaces:** `soma stream index <name>` returns bounded progress; existing stream-page client drains sequence checkpoints. `LocationCalendar` receives a state file and commits complete snapshots atomically.

- [ ] Write failing CLI tests and fake-hub-to-dispatcher tests for incremental polls, futures, restart, partial failure and rollback.
- [ ] Implement supported CLI operation, reducer/cache with strict state validation and atomic persistence.
- [ ] Run complete affected suites and mutations; preserve disabled scheduling and task preview behavior.

### Task 3: Review and verified rollout

- [ ] Independent whole-change review; fix important findings with failing regressions.
- [ ] Commit/push all safe source changes, verify service CI at exact head.
- [ ] Build product packages, bootstrap/reconcile index using native owner CLI, measure cold/warm reads with the dedicated consumer credential.
- [ ] Pin/install dispatcher via Nix with automatic false; verify loaded code, credential and cache behavior.
- [ ] Close the consumed design review, publish exact activation candidates/cutoff, keep task open until actual requested runtime outcome is verified.

## Rulings

- Existing source implementation and indexed-reader design are explicitly approved. Implement inline without another routine permission round.
- User clarified the API should be improved in place. Preserve the existing record endpoint and response fields, adding checkpoints rather than exposing a parallel reader API.
- Durable bodies are journaled in R2, not D1, to honor the data-at-rest contract.
