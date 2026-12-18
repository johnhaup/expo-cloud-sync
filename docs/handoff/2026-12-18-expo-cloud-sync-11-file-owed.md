# expo-cloud-sync-11: a file the cloud's record lacks goes up from the device that holds it (v0.5.1)

Found in knit-wit#313, read from the code. TypeScript only; `bun run check` passes. **Not run on a device.**

## The fault (iOS only)
- An app gives a table that already synced as rows a `fileColumn` and re-queues its rows with the same `updated_at`
  (Knit Wit `files`). A device that has the row but not the file can save first, without `f` and `n`.
- The device with the file then fetches that record, or its own save is refused (`serverRecordChanged`). `decide`
  answers "same" (or "apply" when the other stamp is newer), the dirty entry is cleaned, and the row is never sent
  again. The file stays out of iCloud for good.
- Android is not affected: `createFileSync().upload()` sends every file Drive lacks.

## The fix
- `apply.ts` `owesFile`: after the merge, the local row is live and names a file, the cloud's record does not carry
  that file (`record.file`), and this device holds it within `fileMaxBytes`. Then the row is marked dirty, in
  `mergeRecords` and `settleConflict`, and goes up on the server's change tag with its file.
- Only the engine path passes `held` (the local files, name to size, listed once per event that has a record of a
  file table). The Android cycle calls `mergeRecords` without it and is unchanged.
- It settles: a device's own save is not fetched back, and once a record carries the file no device sends again. A
  device without the file, a file over the cap, a tombstone and a row without a file send nothing.

## Tests (`src/__tests__/files.test.ts`, "files with CKSyncEngine")
- Sent again with the file in all three orders: the other save fetched first, a refused save with the same stamp,
  a refused save against a newer stamp. The test fails with `owesFile` switched off.
- Not sent again in the five cases above.

## To verify on a device
- knit-wit#313 on `CloudSync Test`: install the build without file sync, import a pattern, sync; update to the build
  with it as a second install that lacks the file and let it sync first; then the first. The record must gain `f`.
