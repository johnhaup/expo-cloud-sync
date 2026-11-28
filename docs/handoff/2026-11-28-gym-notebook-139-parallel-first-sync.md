# gym-notebook-139: parallel first upload on iOS (v0.4.4)

Follow-up to gym-notebook-133: a 6,250-row first sync sent for 34.8 s because CKSyncEngine runs one
`CKModifyRecordsOperation` at a time and CloudKit's time per operation grows with its record count.

## What changed (`ios/CloudSyncEngine.swift` only; JS unchanged)
- `start` with no saved engine state and more than `RecordCoding.bulkThreshold` (2,000) rows pending keeps the rows
  out of the engine (`bulk`) and runs `runBulk`: save the zone, then batches built like the engine's (400 records,
  1.5 MB) with up to `bulkConcurrency` (4) `modifyRecords(... .ifServerRecordUnchanged, atomically: false)` in flight.
- Each batch settles through `settle` (was `handleSent`, now shared): the same `sent` event, conflicts included.
- A whole-operation failure (Service Unavailable, rate limit, network), a record the engine must retry
  (`unknownItem`, `limitExceeded`, a transient code) or a missing zone stops new batches; batches in flight finish.
- At the end every row still held (`outgoing`, including rows JS handed over again mid-upload) goes to the
  engine's pending changes, a send runs after CloudKit's retry-after (or at once), and `didSync` reports the engine's
  pending count. JS writes "Last synced" only once every handed-over row came back, so an early engine `didSync`
  does not count. `enqueue` leaves rows the upload owns with it. `stop` cancels it.
- Logs `expo-cloud-sync: parallel first upload of N rows, K operations, T s; L left for the engine` (NSLog).
- Smaller first syncs and every later sync go through CKSyncEngine alone, as before.

## Verified
- `bun run check` (92 tests, one new: out-of-order batches, synced only after the last). Swift type-checks with
  `swiftc -typecheck -strict-concurrency=complete` against the iOS 17 simulator SDK with no warnings.
- **Not yet measured against CloudKit**: the job ran on mbp-512, whose simulators have no iCloud account. The
  6,250-row timing, the conflict run and a throttle need mbp-1tb's "CloudSync Test" (filed as a Gym Notebook ticket).

## Pitfalls
- A first sync killed mid-upload restarts with saved engine state, so it goes engine-only; rows already saved come
  back as Server Record Changed and settle as the same version.
- Do not raise `bulkConcurrency`: ~60k writes in 30 min drew a 72 s throttle in Development.
