# gym-notebook-148: parallel first upload removed, iOS back to CKSyncEngine only (v0.4.5)

## Decision
Removed v0.4.4's parallel first upload (`runBulk`, `bulk`/`bulkTask`, `BulkResult`, `RecordCoding.bulkThreshold`,
`RecordCoding.bulkConcurrency`, the shared `settle`). It gave no speedup and only added code.

## Why (gym-notebook-145, mbp-1tb "CloudSync Test", Debug dev build, v0.4.4)
- 6,250 new rows: the 4 `CKModifyRecordsOperation`s were released within 17 ms of each other (the
  `container throttle queue` log shows all 4 invoked together), but CloudKit finished them one after another,
  ~2 s apart (2.6, 4.5, 6.5, 8.4 s from the same start). `parallel first upload of 6250 rows, 16 operations,
  36.8 s` against **34.8 s engine-only** (gym-notebook-133). Conflict run: 18,750 rows, 47 operations, 76.6 s.
- The batches are serialized downstream (cloudd or the server, probably per zone). Raising the concurrency would
  only draw CloudKit's throttle sooner. Splitting rows over several zones or a second container was not tried:
  it would change the record layout every app depends on, for a speedup nobody has shown.

## What changed
- `ios/CloudSyncEngine.swift`, `CLAUDE.md` and `src/__tests__/engineSync.test.ts` are back to v0.4.3 exactly
  (`git diff v0.4.3 -- ios src CLAUDE.md` is empty). `handleSent` is the engine's own handler again.
- Version 0.4.5. v0.4.4's note stays as the record of what was tried.

## Verified
- `bun run check`; Swift type-check. In Gym Notebook (gym-notebook-148): v0.4.5 installed, dev build rebuilt.

## Follow-ups
- Launch → 0 dirty on a reinstall is decided by the first full-zone fetch, not by sending: gym-notebook-149.
- Merge PRs in order: #2 (v0.4.3), #3 (v0.4.4), then this one.
