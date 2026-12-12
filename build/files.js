import { notExcluded, quote } from "./install";
/** Under the app's documents directory. Native code (`ios/SyncFiles.swift`) uses the same name. */
export const SYNC_FILES_DIR = "sync-files";
/**
 * How long a file no live row names is kept, in the cloud and on the device. It covers a file written before
 * its row is committed, one uploaded before its row reaches the cloud, and a device that has not pulled the row yet.
 */
export const FILE_GRACE_MS = 24 * 60 * 60 * 1000;
/** A file name the sync will touch: no path separators, no leading dot (temporary files start with one). */
export const isSyncFileName = (name) => typeof name === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(name);
const uuid = () => globalThis.crypto?.randomUUID?.() ??
    "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => ((c === "x" ? Math.random() * 16 : 8 + Math.random() * 4) | 0).toString(16));
/** A new unique file name; `extension` with or without its dot. */
export function newSyncFileName(extension = "") {
    const clean = extension.replace(/[^A-Za-z0-9]/g, "").slice(0, 10).toLowerCase();
    return clean ? `${uuid()}.${clean}` : uuid();
}
export const hasFileTables = (ctx) => [...ctx.tables.values()].some((table) => table.fileColumn);
/** Every file a live (not tombstoned) row names, by name. */
export async function referencedFiles(ctx) {
    const referenced = new Map();
    for (const table of ctx.tables.values()) {
        if (!table.fileColumn)
            continue;
        const column = quote(table.fileColumn);
        const rows = await ctx.db.getAllAsync(`SELECT ${column} AS name, MAX(updated_at > 0 AND ${notExcluded(table, quote(table.key))}) AS pushable
       FROM ${quote(table.name)}
       WHERE ${column} IS NOT NULL AND ${column} != ''${table.tombstone ? ` AND ${quote(table.tombstone)} IS NULL` : ""}
       GROUP BY ${column}`);
        for (const { name, pushable } of rows) {
            if (!isSyncFileName(name))
                continue;
            const reference = referenced.get(name) ?? { tables: new Set(), maxBytes: 0, pushable: false };
            reference.tables.add(table.name);
            reference.maxBytes = Math.max(reference.maxBytes, table.fileMaxBytes);
            reference.pushable ||= Boolean(pushable);
            referenced.set(name, reference);
        }
    }
    return referenced;
}
/** Removes local files no live row names, once they are older than the grace period. Never throws. */
export async function pruneLocalFiles(ctx, store, now) {
    if (!hasFileTables(ctx))
        return;
    try {
        const referenced = await referencedFiles(ctx);
        for (const file of await store.list()) {
            if (!referenced.has(file.name) && now - file.modifiedAt > FILE_GRACE_MS)
                await store.remove(file.name);
        }
    }
    catch {
        // Housekeeping: the next sync tries again.
    }
}
/**
 * The file half of one cycle on a cloud that keeps files beside the rows (Android). The app's database is the
 * source of truth: after a complete pull it holds every row, so the files its live rows name are the files
 * that must exist, here and in the cloud. `cloud` is absent for a transport without files (the memory cloud).
 */
export function createFileSync(ctx, cloud, store, now) {
    const active = hasFileTables(ctx);
    return {
        /**
         * After the pull: fetches every file a live row names that is not on this device. A file that fails is
         * fetched again next cycle; nothing here fails the cycle. Tables whose files landed join `ctx.applied`.
         */
        async download() {
            if (!active || !cloud)
                return;
            try {
                const referenced = await referencedFiles(ctx);
                const local = new Set((await store.list()).map((file) => file.name));
                const missing = [...referenced].filter(([name]) => !local.has(name));
                if (!missing.length)
                    return;
                const inCloud = new Set((await cloud.list()).map((file) => file.name));
                for (const [name, reference] of missing) {
                    if (!inCloud.has(name))
                        continue;
                    try {
                        if (await cloud.download(name))
                            reference.tables.forEach((table) => ctx.applied.add(table));
                    }
                    catch {
                        // Still missing next cycle, so it is tried again.
                    }
                }
            }
            catch {
                // Listing failed: the rows are in, their files follow next cycle.
            }
        },
        /**
         * After a successful push: sends every file a synced live row names that the cloud lacks. A file that is not
         * on this device is skipped, never removed from the cloud: this device may simply not have fetched it yet.
         * Returns why the cycle must stop, or the message for a file left out for its size.
         */
        async upload() {
            if (!active || !cloud)
                return {};
            const referenced = await referencedFiles(ctx);
            const local = new Map((await store.list()).map((file) => [file.name, file]));
            const inCloud = new Set((await cloud.list()).map((file) => file.name));
            let fileError;
            for (const [name, reference] of referenced) {
                const file = local.get(name);
                if (!reference.pushable || !file || inCloud.has(name))
                    continue;
                if (file.size > reference.maxBytes) {
                    fileError ??= `cloud-sync: ${[...reference.tables][0]} file ${name} is ${file.size} bytes, over the ${reference.maxBytes} byte limit; it was not uploaded`;
                    continue;
                }
                const outcome = await cloud.upload(name);
                if (outcome === "quota")
                    return { stop: { state: "quotaExceeded" }, fileError };
                if (outcome === "retry")
                    return { stop: { state: "idle", retry: true }, fileError };
            }
            return { fileError };
        },
        /** After everything else went through: removes what no live row names and is past the grace period. Never throws. */
        async cleanup() {
            if (!active)
                return;
            try {
                const referenced = await referencedFiles(ctx);
                for (const file of (await cloud?.list()) ?? []) {
                    if (!referenced.has(file.name) && now() - file.modifiedAt > FILE_GRACE_MS)
                        await cloud?.remove(file.name);
                }
            }
            catch {
                // Housekeeping: the next cycle tries again.
            }
            await pruneLocalFiles(ctx, store, now());
        },
    };
}
