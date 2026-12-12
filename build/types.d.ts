/** A row in transit, the same on both platforms. */
export type SyncRecord = {
    table: string;
    /** The row's key. */
    id: string;
    /** ms since epoch, the row's updated_at. */
    updatedAt: number;
    /** The app's SCHEMA_VERSION when it was written. */
    schemaVersion: number;
    /** JSON of the whole row, column name -> value, keys sorted. */
    payload: string;
    /** iOS only: base64 of the CKRecord system fields. */
    sys?: string;
    /** The row's file (`SyncTable.fileColumn`): its name under `sync-files/`. Absent for a row without one and for a tombstone. */
    file?: string;
};
export type SyncTable = {
    name: string;
    /** Default "id". */
    key?: string;
    /** Default "deleted_at"; null for a table without tombstones (settings). */
    tombstone?: string | null;
    /** Rows never synced (settings that belong to the phone). */
    excludeKeys?: string[];
    /**
     * A column holding the name of a file in `<documents>/sync-files/` that travels with the row. Files are
     * immutable: a new file gets a new name (`saveSyncFile`), so the row changes and syncs. Names are letters,
     * digits, `.`, `_` and `-`. Adding a file column to a table is a schema change: bump `schemaVersion`.
     */
    fileColumn?: string;
    /** Files above this are not uploaded (`SyncStatus.fileError`); the row still syncs. Default 1 MiB. */
    fileMaxBytes?: number;
};
/** `tables` lists parents before children. */
export type SyncConfig = {
    app: string;
    schemaVersion: number;
    tables: SyncTable[];
};
export type SyncState = "off" | "unavailable" | "signedOut" | "idle" | "syncing" | "accountChanged" | "quotaExceeded" | "needsAppUpdate" | "error";
export type SyncStatus = {
    state: SyncState;
    lastSyncedAt?: number;
    /** Android: the Google account's email (with `accountChanged`, the new account's). iOS: none, iCloud gives no label. */
    accountLabel?: string;
    /** Rows changed here and not yet in the cloud. */
    pending: number;
    error?: string;
    /** A row's file was left out of the cloud (over `fileMaxBytes`). The row itself synced; the state says nothing about it. */
    fileError?: string;
};
export type Account = {
    state: "available" | "none" | "restricted";
    id?: string;
    label?: string;
};
export type PullResult = {
    records: SyncRecord[];
    cursor: string;
    more: boolean;
    reset?: boolean;
};
export type PushResult = {
    table: string;
    id: string;
} & ({
    result: "saved";
    sys?: string;
} | {
    result: "conflict";
    server: SyncRecord;
} | {
    result: "failed";
    reason: "quota" | "retry" | "other";
    retryAfterMs?: number;
});
/** What a transport may need about the pushing device (the Drive transport names its files after it). */
export type PushContext = {
    deviceId: string;
    app: string;
    schemaVersion: number;
};
/** A file of the app's `sync-files/` directory. */
export type LocalFile = {
    name: string;
    size: number; /** ms since epoch. */
    modifiedAt: number;
};
/**
 * The app's `sync-files/` directory as the sync needs it. `localFiles.ts` implements it with expo-file-system;
 * tests pass a map. The two HTTP calls stream between the file and the network, so file bytes never enter JS.
 */
export interface FileStore {
    list(): Promise<LocalFile[]>;
    /** A file already gone counts as removed. */
    remove(name: string): Promise<void>;
    /** PUTs the file as the request body. Resolves for any HTTP status. */
    send(name: string, url: string, headers: Record<string, string>): Promise<{
        status: number;
        body: string;
    }>;
    /** GETs `url` into the file, which appears (or is replaced) only once the whole body arrived. Resolves for any HTTP status. */
    receive(name: string, url: string, headers: Record<string, string>): Promise<{
        status: number;
        body: string;
    }>;
}
/** A file in the cloud, by the name its row holds. */
export type CloudFile = {
    name: string; /** ms since epoch. */
    modifiedAt: number;
};
/** A cloud that keeps files beside the rows (Google Drive). CloudKit carries them on the row's record instead. */
export interface TransportFiles {
    /** The cloud's files as of this cycle's pull, plus what this device uploaded since. */
    list(): Promise<CloudFile[]>;
    /** Sends the local file. Quota and "try later" come back as values; anything else throws. */
    upload(name: string): Promise<"saved" | "quota" | "retry">;
    /** Fetches the file into `sync-files/`. False when the cloud does not have it. */
    download(name: string): Promise<boolean>;
    remove(name: string): Promise<void>;
}
export interface Transport {
    account(): Promise<Account>;
    pull(cursor: string | null): Promise<PullResult>;
    push(records: SyncRecord[], context: PushContext): Promise<PushResult[]>;
    /** Delete the cloud copy. */
    wipe(): Promise<void>;
    /** Android: the consent UI. Without it, signing in means an account is available. */
    signIn?(): Promise<boolean>;
    /** Android: revoke access. */
    signOut?(): Promise<void>;
    /** Android: the rows' files. */
    files?: TransportFiles;
}
/** iOS: what CKSyncEngine reports about one record it tried to save. */
export type EngineSaveResult = {
    table: string;
    id: string;
} & ({
    result: "saved";
    sys: string;
    updatedAt: number;
} | {
    result: "conflict";
    server: SyncRecord;
} | {
    result: "failed";
    reason: "quota" | "other";
    message?: string;
});
/** iOS: CKSyncEngine's events as the native module forwards them, in order. */
export type EngineEvent = 
/** The engine's serialized `State` changed: persist it (it replaces the cursor on iOS). */
{
    type: "stateUpdate";
    state: string;
}
/** `fetchedRecordZoneChanges`: records another device saved. */
 | {
    type: "fetched";
    records: SyncRecord[];
}
/** `sentRecordZoneChanges`: what happened to the records handed over with `enqueue`. Transient errors never show up here. */
 | {
    type: "sent";
    results: EngineSaveResult[];
}
/** `fetchedDatabaseChanges` deleted the zone (user deleted iCloud data, reset): native recreates it, JS re-sends everything. */
 | {
    type: "zoneDeleted";
}
/** `accountChange`: sign in, sign out or another account. */
 | {
    type: "accountChange";
}
/** A failure that belongs to no record (saving the zone). */
 | {
    type: "error";
    reason: "quota" | "other";
    message?: string;
}
/** A row went up without its file, which is over the table's `fileMaxBytes`. */
 | {
    type: "error";
    reason: "file";
    table: string;
    id: string;
    message: string;
}
/** `willFetchChanges` / `willSendChanges`. */
 | {
    type: "willSync";
}
/** `didFetchChanges` (`fetched: true`) / `didSendChanges`, with the changes the engine still has to send. */
 | {
    type: "didSync";
    fetched?: boolean;
    pending?: number;
};
/**
 * iOS: the native CKSyncEngine host. It owns scheduling, change tokens, retries and push; JS owns the database,
 * the merge and the engine's persisted state. Implemented by `native.ts` and by a fake in tests.
 */
/**
 * iOS: a row handed to the engine. `fileMaxBytes` is set for every row of a table with a file column, and tells
 * native to manage the record's asset: `file` present and on disk within the cap is attached, `file` absent
 * clears it, a file that is missing or too big leaves the cloud's asset as it is.
 */
export type EngineRecord = SyncRecord & {
    fileMaxBytes?: number;
};
export interface SyncEngine {
    account(): Promise<Account>;
    /** Creates the engine from its persisted state (null: a first sync) with the dirty rows already pending. */
    start(state: string | null, pending: EngineRecord[]): Promise<void>;
    /** Hands over rows to save: native keeps their payloads, so building a batch never waits on JS. */
    enqueue(records: EngineRecord[]): Promise<void>;
    /** Fetch, then send, now. */
    sync(): Promise<void>;
    /** Cancels and drops the engine; its last persisted state stays with JS. */
    stop(): Promise<void>;
    /** Delete the cloud copy (the zone). */
    wipe(): Promise<void>;
    addListener(listener: (event: EngineEvent) => void): () => void;
}
export interface CloudSync {
    /** AppState listener, the write timer, the remote-notification listener. */
    start(): void;
    stop(): void;
    /** One cycle; calls made while one runs share its promise. */
    syncNow(): Promise<SyncStatus>;
    getStatus(): SyncStatus;
    subscribe(listener: (status: SyncStatus) => void): () => void;
    /** Called after remote rows were written, with the tables touched. */
    onRemoteChange(listener: (tables: string[]) => void): () => void;
    setEnabled(enabled: boolean): Promise<void>;
    /** Android: consent UI. iOS: resolves true when an iCloud account exists. */
    signIn(): Promise<boolean>;
    /**
     * Android: revoke Google access and stop syncing (`signedOut`). iOS: turn sync off on this device (`off`).
     * Local data is always kept, and so is the account's id: signing in to a different account later shows
     * `accountChanged` instead of merging.
     *
     * `deleteCloudCopy` deletes this app's synced copy from the account (every device's files in the Drive
     * appDataFolder; the iCloud zone). It is not permanent while another device is still signed in to the same
     * account with sync on: that device notices the copy is gone and uploads all of its rows again on its next
     * sync. The app's Settings copy must say so, e.g. "Deletes the synced copy from your Google Drive. Other
     * devices still signed in will upload their data again; sign out on them first."
     */
    signOut(options: {
        deleteCloudCopy: boolean;
    }): Promise<void>;
    /**
     * After `accountChanged`: merge this device's data into the new account (the app asks first: "Merge this
     * phone's data into <accountLabel>?"). Until it is called nothing syncs, in either direction.
     */
    adoptAccount(): Promise<void>;
}
