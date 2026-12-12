import type { Context } from "./apply";
import type { FileStore, SyncState, TransportFiles } from "./types";
/** Under the app's documents directory. Native code (`ios/SyncFiles.swift`) uses the same name. */
export declare const SYNC_FILES_DIR = "sync-files";
/**
 * How long a file no live row names is kept, in the cloud and on the device. It covers a file written before
 * its row is committed, one uploaded before its row reaches the cloud, and a device that has not pulled the row yet.
 */
export declare const FILE_GRACE_MS: number;
/** A file name the sync will touch: no path separators, no leading dot (temporary files start with one). */
export declare const isSyncFileName: (name: unknown) => name is string;
/** A new unique file name; `extension` with or without its dot. */
export declare function newSyncFileName(extension?: string): string;
export declare const hasFileTables: (ctx: Context) => boolean;
export type FileReference = {
    /** Tables with a live row naming the file. */
    tables: Set<string>;
    maxBytes: number;
    /** A row that syncs names it (not a seeded or excluded row, which stays on this device). */
    pushable: boolean;
};
/** Every file a live (not tombstoned) row names, by name. */
export declare function referencedFiles(ctx: Context): Promise<Map<string, FileReference>>;
/** Removes local files no live row names, once they are older than the grace period. Never throws. */
export declare function pruneLocalFiles(ctx: Context, store: FileStore, now: number): Promise<void>;
type Stop = {
    state: SyncState;
    retry?: boolean;
};
/**
 * The file half of one cycle on a cloud that keeps files beside the rows (Android). The app's database is the
 * source of truth: after a complete pull it holds every row, so the files its live rows name are the files
 * that must exist, here and in the cloud. `cloud` is absent for a transport without files (the memory cloud).
 */
export declare function createFileSync(ctx: Context, cloud: TransportFiles | undefined, store: FileStore, now: () => number): {
    /**
     * After the pull: fetches every file a live row names that is not on this device. A file that fails is
     * fetched again next cycle; nothing here fails the cycle. Tables whose files landed join `ctx.applied`.
     */
    download(): Promise<void>;
    /**
     * After a successful push: sends every file a synced live row names that the cloud lacks. A file that is not
     * on this device is skipped, never removed from the cloud: this device may simply not have fetched it yet.
     * Returns why the cycle must stop, or the message for a file left out for its size.
     */
    upload(): Promise<{
        stop?: Stop;
        fileError?: string;
    }>;
    /** After everything else went through: removes what no live row names and is past the grace period. Never throws. */
    cleanup(): Promise<void>;
};
export {};
