# gym-notebook-149: the native sync call no longer holds the event queue (v0.4.6)

## Cause
`syncNow` awaited `engine.sync()` inside the one serial queue. On iOS that call is `fetchChanges()` then
`sendChanges()`, and on a reinstall the first fetch downloads the whole zone (minutes). Every `sent`, `fetched`,
`stateUpdate` and `didSync` event queued behind it, so `_sync_changes` and `_sync_rows` stood still until the
fetch ended and then drained at once. Fetched batches being expensive was not the cause.

## What changed (`src/engineSync.ts`, `src/apply.ts`; JS only, no Swift)
- `syncNow`: boot and flush on the queue, then await `engine.sync()` outside it, then one queued task that
  settles the result. Events are handled while the native call runs.
- "Last synced" (`settle`) needs no native sync call in flight (`syncsInFlight`), nothing the engine reported
  pending at its last `didSync`, no handed-over row outstanding and no dirty row. Without the first, a `didSync
  {pending: 0}` from a send pass mid-fetch would mark it synced before the fetch brought everything down.
- `session` (bumped on each engine start): a sync call from an engine since stopped (sync off, sign out, adopt
  account) is ignored, so its cancellation does not show "error".
- `mergeRecords` returns how many local rows won; a `fetched` batch calls `flush()` only then (it read every
  dirty row on every batch, ~200 batches on a reinstall).
- Not built: a `sent` lane that jumps queued `fetched` batches, skipping same-version records, native
  back-pressure. Measured unnecessary: with the queue free, fetched batches keep up with the fetch.

## Verified
- `bun run check`; 5 new tests in `engineSync.test.ts` (3 fail on v0.4.5).
- Gym Notebook, mbp-1tb "CloudSync Test", Debug dev build: numbers in the app's
  `docs/handoff/2026-11-28-gym-notebook-149.md`.

## Pitfalls
- Two 6k-row runs within ~6 min draw CloudKit's "Service Unavailable, retry after 60-78 s". Space runs ~10 min.
