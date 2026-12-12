import type { SQLiteDatabase } from "expo-sqlite";
import type { Account, FileStore, SyncConfig, SyncState, Transport } from "./types";
export declare const PUSH_BATCH = 200;
export type CycleOptions = {
    /** After a quota error pushes wait for the next launch or foreground; pulls go on. */
    pushPaused?: boolean;
    now?: () => number;
    /** The app's `sync-files/` directory. Without it, files of tables with a `fileColumn` are left alone. */
    files?: FileStore;
    /**
     * Called once the cycle will talk to the cloud: sync is on, signed in, the account is usable. A cycle that stops
     * at a gate (off, signed out, no account, account changed, needs an app update) never calls it.
     */
    onSyncing?: () => void;
};
export type CycleResult = {
    state: SyncState;
    /** Tables remote rows were written to, or whose rows' files arrived. */
    applied: string[];
    /** A file left out of the cloud for its size (`SyncStatus.fileError`). */
    fileError?: string;
    account?: Account;
    /** The cloud asked to be retried later (`retryAfterMs` when it said how much later). */
    retry?: boolean;
    retryAfterMs?: number;
    error?: string;
};
/**
 * One sync cycle (Android, and the memory cloud): check the account, pull every page and merge it, fetch the
 * files the rows name, push the dirty set, send the files the cloud lacks, remove the ones no row names. Never throws for a cloud error; the result carries the state to show. iOS runs `engineSync.ts`.
 */
export declare function runCycle(db: SQLiteDatabase, config: SyncConfig, transport: Transport, options?: CycleOptions): Promise<CycleResult>;
