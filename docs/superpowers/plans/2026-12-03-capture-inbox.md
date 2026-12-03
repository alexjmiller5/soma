# Capture Inbox Implementation Plan

> For agentic workers: use superpowers:executing-plans in the retained session. No delegation or additional worker sessions.

**Goal:** Provide the approved verbatim capture, scoped receipts and migration
interface so native clients can leave the previous pipeline safely.

**Architecture:** A private service ledger freezes input and output plans;
checked catalog writes deliver ordinary task/execution rows. Narrow device and
operator grants select validated policies. The old service remains live during
explicit import, device enrollment and verification.

**Tech Stack:** Existing JavaScript Worker, D1, TypeScript core, Python CLI.

**Spec:** `docs/superpowers/specs/2026-12-03-capture-inbox-design.md`.

## Global Constraints

- No personal schema or content in source, fixtures or commit messages.
- No unspecified live grants, credential reuse, source replay or retirement.
- Preserve existing media receipt and restricted gateway behavior.
- One native test/build process at a time; no new agent sessions.

## Review Focus

- A timeout after a DATA commit must not duplicate or reset a user-edited task.
- A changed policy or profile must not change an existing frozen output plan.
- A valid-looking receipt from a different capture must not authorize cleanup.
- An imported source with an unknown owner must not become device-readable.
- A missing metadata grant or tombstoned target must not produce filing success.

## 1. Verbatim acceptance

Files: new `worker/src/intake.js`, `worker/test/intake.test.js`; modify
`worker/src/index.js`, `worker/src/enrollment-profile.js`, scope grammar and
portable scope fixtures.

- [x] Write HTTP tests for configured acceptance and caller isolation; run red.
- [x] Validate policies and bounded requests, freeze a private ledger plan, then
  use existing checked writes for insert-only output and verified acceptance.
- [x] Cover lost responses, existing user edits, tombstones, profile changes,
  policy changes, malformed/oversized requests and concurrent submissions.
- [x] Run Worker and portable scope tests, mutate guards, commit/push/verify CI.

## 2. Filing and migration

Files: extend `worker/src/intake.js` and its tests; document supported administrative HTTP operations in `docs/capture-inbox.md`.
The existing operator HTTP interface avoids a separate CLI installation step.

- [x] Write failing whole-source/target and immutable-finalization tests.
- [x] Add separate scoped finalization and device-only receipt reads, preserving
  original actor, digest and complete references. Reject missing source evidence.
- [x] Write import/export conflict tests before the administrative migration
  interface. Require explicit caller mapping and complete source evidence.
- [ ] Prove import changes no business rows and no general credential can forge
  private receipts. Run full checks and CI; document current public interfaces.

## 3. Runtime integration

- [ ] Prepare the exact policy/profile grant differences and enrollment steps
  for operational approval. No source code enables a personal policy.
- [ ] Export old history through the owning operator interface without secrets;
  audit unfinished operations and unknown owners before migration.
- [ ] After exact approval, enroll each actual caller, import verified history
  with explicit mappings and install through supported secure native interfaces.
- [ ] Verify real acceptance, original identity, denied operations, filing and
  normal Notes cleanup. Keep original service and credentials until the complete
  media/client cutover and separate exact retirement approval are verified.
