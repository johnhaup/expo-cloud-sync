# @johnhaup/expo-cloud-sync

Record sync for apps that keep their data in `expo-sqlite`. On iOS rows sync through the user's CloudKit private
database; on Android through the app's own hidden folder in the user's Google Drive (`drive.appdata`). There is no
server: the data stays in the user's own cloud account, and the app's developer cannot read it.

This is the sync layer of my own apps. The repo is public so that every machine can install it without
credentials; it is not a supported library. Issues and pull requests from outside are not looked at, and the API
changes whenever my apps need it to.

## Install

```sh
bun add @johnhaup/expo-cloud-sync@github:johnhaup/expo-cloud-sync#v0.4.9
```

A release is a tag. `build/` is committed, because a git dependency runs no build step. An app moves to a new
version by changing the tag in its `package.json`.

Add the config plugin to `app.json` (CloudKit entitlement and container on iOS, backup rules on Android):

```json
{ "plugins": [["@johnhaup/expo-cloud-sync", { "iCloudContainer": "iCloud.com.example.app" }]] }
```

## Use

A synced table has a stable text `id`, `updated_at` in milliseconds and a `deleted_at` tombstone. Rows are never
hard-deleted, and migrations on synced tables only add.

```tsx
import { CloudSyncProvider, installSync, useCloudSync, type SyncConfig } from "@johnhaup/expo-cloud-sync";

const CONFIG: SyncConfig = { app: "my-app", schemaVersion: 1, tables: [{ name: "notes" }] };

// Once, after the app's own migrations, on the database SQLiteProvider opens. Keep the function stable.
const onInit = async (db: SQLiteDatabase) => {
  await migrate(db);
  await installSync(db, CONFIG);
};

<SQLiteProvider databaseName="app.db" onInit={onInit}>
  <CloudSyncProvider config={CONFIG}>{children}</CloudSyncProvider>
</SQLiteProvider>;

const sync = useCloudSync(); // sync.state, sync.setEnabled(on), sync.syncNow()
```

`example/` is a small app that does all of this against one `notes` table.

## How this repo is protected

- `main` cannot be force-pushed or deleted.
- Release tags (`v*`) cannot be moved or deleted once pushed: apps pin them, so a tag always means the same code.
  A fix is a new tag.
- No secrets live here: signing files, API keys and OAuth clients belong to each app, outside its repo.

## Working on it

```sh
bun install && (cd example && bun install)
bun run check    # typecheck, lint, tests, and that the committed build/ is fresh
```

The rules for changes are in `CLAUDE.md`; notes on past work are in `docs/handoff/`.
