# expo-cloud-sync-9: files next to rows (plan ticket M7)

Not tagged. TypeScript is covered by `bun run check`; **the Swift is uncompiled and nothing here has run on a
device**. First user: Gym Notebook (a user's own photo of an exercise).

## What it does
- `SyncTable.fileColumn` names a column holding a file name under `<documents>/sync-files/`. Files are immutable and
  named by the app (`saveSyncFile` returns a uuid plus extension); a new picture is a new name, so the row changes
  and syncs like any row. Names: letters, digits, `.`, `_`, `-`, no leading dot (`isSyncFileName`, the same rule in
  `ios/SyncFiles.swift`). Anything else in the column is ignored, since a name from the cloud becomes a path.
- `SyncRecord.file`: the column's value for a live row. A tombstone carries none.
- `SyncTable.fileMaxBytes`, default 1 MiB. Over it: not uploaded, `SyncStatus.fileError` names the table and file,
  the row syncs.
- Public: `saveSyncFile(sourceUri, { extension?, maxBytes? })`, `syncFileUri(name)`, `fileError` on the status.

## iOS (`ios/SyncFiles.swift`, `CloudSyncEngine.swift`)
- Record type `Row` gains `f` (Asset) and `n` (String, the file name).
- JS hands rows of a file table over with `fileMaxBytes` (`EngineRecord`); native touches `f`/`n` only then, so apps
  without files send exactly what they did. File on disk within the cap: set both. Row names no file: both nil
  (only on a record built on known system fields; a new record has nothing to clear). File missing here or over the
  cap: neither key is set.
- Why leaving a key unset is safe: `RecordCoding.record` builds on `decodeSystemFields`, which restores no values, or
  on a new `CKRecord`; CKSyncEngine saves a record's changed keys under `ifServerRecordUnchanged`, so the server
  keeps the fields that were not set. A new record against an existing server record is refused
  (`serverRecordChanged`) and re-sent on the server's system fields, so it cannot wipe `f` either. This is read
  from the API's documented behaviour, not observed: check it on the simulator (below).
- Fetched records and the server record of a conflict: the asset is copied to `sync-files/<n>` (temp file, then
  `rename(2)`, stamped now) before the event goes to JS.
- Over the cap: event `{ type: "error", reason: "file", table, id, message }`; JS keeps it as `fileError` until the
  row is handed over again or the engine stops (memory only: after a relaunch it shows again only when the row is
  next sent).
- Wipe: the zone delete takes the assets with their records. Unchanged.

## Android (`src/drive/`, `src/files.ts`, no Kotlin change)
- One Drive file per attachment, `<app>.f.<name>`, in appDataFolder.
- Cycle: pull, **download** every file a live row names that is missing locally, push, **upload** every file a synced
  live row names that Drive lacks and this device has, **cleanup**. A failed download is swallowed and tried next
  cycle; a landed file puts its table in `applied`, so `onRemoteChange` fires. Upload failures follow the push:
  quota stops with `quotaExceeded`, a rate limit asks for a retry, anything else ends the cycle in `error`.
- A file missing locally is never a reason to remove or replace Drive's copy.
- File bytes never enter JS: `FileStore.send` / `receive` (`src/localFiles.ts`) use expo-file-system's
  `File.upload` (binary PUT to the resumable session URL) and `File.downloadFileAsync` (to `.<name>.part`, then
  move). `driveApi` runs them through the same 401 refresh and backoff as `fetch` calls.
- The file steps read the listing the pull already made, so a quiet cycle is still one list call.
- `wipe` did not cover the new files (it filtered on base/delta names): fixed.

## Cleanup (both platforms, `src/files.ts`)
- A file no live row names is removed once it is 24 h old (`FILE_GRACE_MS`; Drive's `modifiedTime`, the local
  file's modification time). Only after a cycle that got through pull and push (Android) or when the engine settles
  to idle (iOS). On iOS the cloud copy goes when the row's record is saved with `f` nil.
- The reference set is the local database: after a complete pull it holds every row. A device on an older schema is
  held by `needsAppUpdate` before it reaches cleanup, which is why adding a `fileColumn` must bump `schemaVersion`.
- Seeded (`updated_at = 0`) and excluded rows keep their files locally and never upload them.

## Decisions
- Config plugin: no change. CKAsset needs no entitlement; Android needs no permission.
- Android Auto Backup: `sync-files/` stays out (the rules include only `SQLite/`). The plan's "exclude when over
  20 MB" cannot be written as a static rule, and a backup over 25 MB fails whole, database included. Files return
  through Drive; a restore without Google sign-in shows placeholders.
- `expo-file-system` is a peer dependency. It is a dependency of `expo`, so every app has it linked.
- The memory transport has no files (`-cloudSyncMock` is one process, the files are already local).

## Not done / open
- iOS has no second chance for a file: if an asset has no `fileURL` at fetch or the copy fails, the row shows its
  placeholder until the record changes again. Android retries every cycle. A native "fetch these records' assets"
  call would close it.
- Two devices that upload the same new name in the same minute leave two Drive files of that name; both are kept
  while a row names it and removed together after.
- The example app's platform card has "Attach file" per note (a small text file) and shows `name (N bytes)` or
  `(not here yet)`; its metro config now blocks the root copy of expo-file-system. Not run.

## To verify on devices
- **CloudKit schema first (Development creates fields on first save; Production does not)**: record type `Row`, add
  `f` Asset and `n` String, deploy to Production for each app that sets a `fileColumn`, before its release.
- iOS, mbp-1tb, `CloudSync Test` simulator, example app Release build as in `2026-11-23-HAU-760-icloud-device-test.md`:
  1. Add a note, Attach file, wait for "Last synced". CloudKit Console (Development, zone `Sync`): the record has `f` and `n`.
  2. Uninstall, reinstall: the note shows `name (N bytes)`, not "(not here yet)".
  3. No-erase: remove the file from the app container's `Documents/sync-files/`, edit the note's text, sync: the
     record still has `f` in the Console. This is the check of the unset-key claim.
  4. Attach again (new name), sync: `f` is the new file. Delete the note: `f` and `n` are gone from the record.
  5. "Turn off and delete iCloud copy", then on: the file is uploaded again.
- Android, Linux worker, emulator signed in to the test Google account, example app:
  1. Attach, sync; `pm clear`, sign in: the note comes back, then its file (the card re-renders when it lands).
  2. "Sign out and delete synced copy" empties appDataFolder, attachment included.
  3. Watch for: `File.upload` sending the PUT body as raw bytes with the Authorization header, and the download
     error text still matching `status:? NNN` (`statusOf` in `localFiles.ts`).
