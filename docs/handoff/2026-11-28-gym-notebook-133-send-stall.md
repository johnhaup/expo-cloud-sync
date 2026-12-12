# gym-notebook-133: iOS first sync stalls after a conflict batch (v0.4.3)

Found by Gym Notebook's reinstall check (gym-notebook-127). Verified on mbp-1tb, simulator "CloudSync Test", with
Gym Notebook's dev build against its Development container.

## What changed
- **Keep sending** (`ios/CloudSyncEngine.swift`): a batch with failed records (Server Record Changed, Service
  Unavailable) ends CKSyncEngine's send pass with the rest pending, and the engine often schedules nothing until
  the next foreground. On `didSendChanges` with changes pending, the host sends again: at once after a pass that
  saved or settled something, after CloudKit's `retryAfterSeconds` when it gave one, else after a 5 s backoff
  doubling to 5 min. `enqueue` also asks for a send unless one runs or a retry is waiting.
- **Batches of 400** (CloudKit's per-operation ceiling, ~1.5 MB cap), built by the host:
  `RecordZoneChangeBatch(pendingChanges:)` stopped at 250. Halved on `limitExceeded`.
- **Last synced only when nothing is pending** (`src/engineSync.ts`): `didSync` carries the engine's pending count;
  `last_synced_at` is written only when it, the rows handed over and not reported back, and the dirty count are all
  0. Status reads `syncing`, not `idle`, while any row is dirty.
- **Busy timeout** (`src/apply.ts`): `applying()` sets `PRAGMA busy_timeout = 5000` on the exclusive-transaction
  connection, and `sent` results leave `enqueued` before the transaction, so a failed settle re-sends them.
## Verified
- 12,519 rows in the zone, `cursor` and `_sync_rows` cleared, 6,250 new rows, sync on: 47 operations of ~400,
  each pass ending "failed sending changes" (Server Record Changed) and the next starting at once; 0 pending,
  then "Last synced", with no relaunch.
- 6,250 new rows, no conflicts: 16 operations of ~400, 1.7-2.8 s each (~5.5 ms a record against ~6 ms at 250),
  34.8 s of sending, 46.2 s launch to 0 dirty on a Debug build (was 37 s and 49.9 s). **Under 30 s is not reachable
  by batch size**: CloudKit's time grows with records, and the engine sends one operation at a time.
- After ~60k writes in 30 min CloudKit answered "Service Unavailable, retry after 72-74 s" to whole passes. Before
  the retry fix that stalled (4,892 pending, no activity for 5 min); after it, a pass every ~76 s until done.
## Pitfalls
- `log stream` cuts lines at ~1 KB: count batches from `Starting operation <CKModifyRecordsOperation`.
- Never `await engine.sendChanges()` inside `handleEvent`; the host does it from a detached task.
## Follow-ups
- A first sync under 30 s needs parallel uploads outside CKSyncEngine (several `CKModifyRecordsOperation`s at once).
