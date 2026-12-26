import { accountGate, applying, countPending, createContext, dirtyRecords, endFresh, gate, holdForNewerSchema, mergeRecords, settleConflict, settleSaved, } from "./apply";
import { pruneLocalFiles } from "./files";
import { beginFirstSync, deleteMeta, getMeta, setMeta } from "./install";
const WRITE_POLL_MS = 2_000;
/** States that need something to change (the user, the account, an app update) before sync runs again. */
const STOPPED = ["off", "signedOut", "unavailable", "accountChanged", "needsAppUpdate", "error"];
const keyOf = (record) => `${record.table}/${record.id}`;
/** A row is handed over again when its stamp or its change tag moved. */
const versionOf = (record) => `${record.updatedAt}#${record.sys ?? ""}`;
/**
 * iOS: the sync driven by CKSyncEngine. The engine decides when to fetch and send; this forwards dirty rows
 * to it and merges what it reports, with the same rules as Android's cycle (`apply.ts`). The engine's
 * serialized state lives in `_sync_meta.cursor`, so everything that clears the cursor (restore detection,
 * a first sync, sign out) also makes the next engine start from scratch.
 *
 * Every event and every database operation runs on one queue, in order: a state update is persisted only after
 * the records fetched before it were applied. The native sync call is awaited outside the queue: it returns only
 * when a whole fetch has ended (minutes on a reinstall), and the events it produces must be handled meanwhile.
 */
export function createEngineSyncWith(db, config, engine, env = {}) {
    let status = { state: "idle", pending: 0 };
    const listeners = new Set();
    const remoteListeners = new Set();
    let ctx;
    let running = false;
    let pushPaused = false;
    /** Rows handed to the engine and not yet reported back, with the version they were handed over at. */
    let enqueued = new Map();
    /** Rows that went up without their file (over the cap), by row key. A row handed over again starts clean. */
    let fileErrors = new Map();
    let lastPending = -1;
    let queue = Promise.resolve();
    /** Queued events and native calls from an engine since stopped cannot affect a new session. */
    let session = 0;
    /** Native sync calls not yet returned. Not synced while one runs: its fetch may still bring records. */
    let syncsInFlight = 0;
    /** Changes the engine reported still pending at its last `didSync`. */
    let enginePending = 0;
    let timers = [];
    let unsubscribers = [];
    const serial = (task) => {
        const next = queue.then(task);
        queue = next.catch(() => undefined);
        return next;
    };
    const emit = async (state, error) => {
        const lastSyncedAt = await getMeta(db, "last_synced_at");
        const pending = await countPending(db);
        // Not idle while rows wait to go up: "Last synced" would read as if they had.
        if (state === "idle" && pending > 0)
            state = "syncing";
        const [fileError] = fileErrors.values();
        status = { state, pending, lastSyncedAt: lastSyncedAt ? Number(lastSyncedAt) : undefined, error, fileError };
        listeners.forEach((listener) => listener(status));
    };
    const fail = (error) => emit("error", error instanceof Error ? error.message : String(error));
    const notifyApplied = () => {
        if (!ctx?.applied.size)
            return;
        const tables = [...ctx.applied];
        ctx.applied.clear();
        remoteListeners.forEach((listener) => listener(tables));
    };
    const stopEngine = async () => {
        if (!running)
            return;
        running = false;
        enqueued = new Map();
        fileErrors = new Map();
        await engine.stop();
    };
    /** A table with a file column tells native to manage the record's asset (`EngineRecord`). */
    const toEngine = (records) => records.map((record) => {
        const table = ctx?.tables.get(record.table);
        return table?.fileColumn ? { ...record, fileMaxBytes: table.fileMaxBytes } : record;
    });
    /**
     * The files on this device, when one of `records` belongs to a table with a file column: a row whose file the
     * cloud's record lacks goes up again (`owesFile`). Native stored a record's file before the record got here.
     */
    const heldFiles = async (records) => {
        if (!env.files || !records.some((record) => ctx?.tables.get(record.table)?.fileColumn))
            return undefined;
        try {
            return new Map((await env.files.list()).map((file) => [file.name, file.size]));
        }
        catch {
            return undefined;
        }
    };
    /** Starts the engine when sync may run; otherwise stops it and shows why. Returns whether it runs. */
    const boot = async () => {
        // An account that cannot be read (no CloudKit entitlement or container in this build, CloudKit refusing the
        // check) is iCloud being unavailable here, not a sync error: no retry, no cloud copy to delete.
        const blocked = (await gate(db, config)) ??
            (await engine.account().then((account) => accountGate(db, account), () => "unavailable"));
        if (blocked) {
            await stopEngine();
            await emit(blocked);
            return false;
        }
        if (!running) {
            ctx = await createContext(db, config);
            const pending = pushPaused ? [] : await dirtyRecords(ctx);
            const cursor = await getMeta(db, "cursor");
            // Events can arrive before start resolves.
            session++;
            await engine.start(cursor, toEngine(pending));
            running = true;
            syncsInFlight = 0;
            enginePending = 0;
            enqueued = new Map(pending.map((record) => [keyOf(record), versionOf(record)]));
            lastPending = await countPending(db);
            await emit(STOPPED.includes(status.state) ? "idle" : status.state);
        }
        else if (STOPPED.includes(status.state) || (status.state === "quotaExceeded" && !pushPaused)) {
            await emit("idle");
        }
        return true;
    };
    /** Hands the engine every dirty row it does not hold at its current version. */
    const flush = async () => {
        if (!running || pushPaused || !ctx)
            return;
        lastPending = await countPending(db);
        const records = (await dirtyRecords(ctx)).filter((record) => enqueued.get(keyOf(record)) !== versionOf(record));
        if (!records.length)
            return;
        for (const record of records) {
            enqueued.set(keyOf(record), versionOf(record));
            fileErrors.delete(keyOf(record));
        }
        await engine.enqueue(toEngine(records));
    };
    /** Synced only once no sync call runs, the engine has nothing left to send and every row handed over came back. */
    const settle = async () => {
        if (status.state !== "idle" && status.state !== "syncing" && status.state !== "error")
            return;
        if (syncsInFlight || enginePending || enqueued.size || (await countPending(db)))
            return emit("syncing");
        const now = (env.now ?? Date.now)();
        await setMeta(db, "last_synced_at", String(now));
        // The cloud's copy of a file goes with its record's asset; the local one is removed here, as on Android.
        if (ctx && env.files)
            await pruneLocalFiles(ctx, env.files, now);
        await emit("idle");
    };
    const needsUpdate = async (context, records) => {
        if (!(await holdForNewerSchema(context, records)))
            return false;
        // Drop the engine before its next state is persisted or an older payload is sent on a newer change tag.
        await stopEngine();
        await emit("needsAppUpdate");
        return true;
    };
    const handle = async (event) => {
        if (!running || !ctx)
            return;
        const context = ctx;
        switch (event.type) {
            case "stateUpdate":
                await setMeta(db, "cursor", event.state);
                return;
            case "fetched":
                if (await needsUpdate(context, event.records))
                    return;
                // Only a local row that must go up makes a new dirty row; other writes are picked up by `lookForWrites`.
                let kept = 0;
                const held = await heldFiles(event.records);
                await applying(db, async (txn) => void (kept = await mergeRecords(context, txn, event.records, held)));
                notifyApplied();
                if (kept)
                    await flush();
                await emit(status.state, status.error);
                return;
            case "sent": {
                const conflicts = event.results.flatMap((result) => (result.result === "conflict" ? [result.server] : []));
                if (await needsUpdate(context, conflicts))
                    return;
                let stop;
                // Forgotten before the transaction: if it fails, the next flush hands these rows over again.
                for (const result of event.results)
                    enqueued.delete(keyOf(result));
                const held = await heldFiles(conflicts);
                await applying(db, async (txn) => {
                    for (const result of event.results) {
                        if (result.result === "saved")
                            await settleSaved(context, txn, result);
                        else if (result.result === "conflict")
                            await settleConflict(context, txn, result.server, held);
                        else if (result.reason === "quota")
                            stop = { state: "quotaExceeded" };
                        else
                            stop ??= { state: "error", error: result.message ?? `cloud-sync: iCloud refused ${keyOf(result)}` };
                    }
                });
                notifyApplied();
                if (stop?.state === "quotaExceeded")
                    pushPaused = true;
                if (stop)
                    return emit(stop.state, stop.error);
                // Rows that won a conflict, or were edited while in flight, go out again.
                await flush();
                await emit(status.state, status.error);
                return;
            }
            case "zoneDeleted":
                // The cloud copy is gone (deleted in Settings, or reset): native recreates the zone, everything goes up again.
                await db.withTransactionAsync(() => beginFirstSync(db, config));
                enqueued = new Map();
                await flush();
                await emit(status.state, status.error);
                return;
            case "accountChange":
                if (await boot())
                    await flush();
                return;
            case "error":
                if (event.reason === "file") {
                    // The row itself went up; only its file stayed behind.
                    fileErrors.set(keyOf(event), event.message);
                    await emit(status.state, status.error);
                    return;
                }
                if (event.reason === "quota")
                    pushPaused = true;
                await emit(event.reason === "quota" ? "quotaExceeded" : "error", event.message);
                return;
            case "willSync":
                if (status.state === "idle")
                    await emit("syncing");
                return;
            case "didSync":
                if (event.fetched)
                    await endFresh(db);
                enginePending = event.pending ?? 0;
                await settle();
                return;
        }
    };
    const receive = (event) => {
        const mine = session;
        void serial(async () => {
            if (session !== mine)
                return;
            try {
                await handle(event);
            }
            catch (error) {
                // Stop inside the queue: the next stateUpdate may already point past a rolled-back fetch.
                await stopEngine();
                await fail(error);
            }
        });
    };
    const syncNow = async () => {
        try {
            let mine = 0;
            await serial(async () => {
                if (!(await boot()))
                    return;
                await flush();
                mine = session;
                syncsInFlight++;
            });
            if (!mine)
                return status;
            let failed;
            try {
                await engine.sync();
            }
            catch (error) {
                failed = { error };
            }
            // Queued behind the events the sync produced.
            await serial(async () => {
                // Stopped meanwhile (sync off, sign out, another account): the call was cancelled, not failed.
                if (!running || session !== mine)
                    return;
                syncsInFlight--;
                if (failed)
                    await fail(failed.error);
                else
                    await settle();
            });
        }
        catch (error) {
            await serial(() => fail(error));
        }
        return status;
    };
    /** The 2 s look for local writes: a change in the dirty count hands the new rows to the engine. */
    const lookForWrites = () => serial(async () => {
        if (running && (await countPending(db)) !== lastPending)
            await flush();
    }).catch(fail);
    const stopTimers = () => {
        timers.forEach(clearInterval);
        timers = [];
    };
    const startTimers = () => {
        stopTimers();
        timers.push(setInterval(() => void lookForWrites(), env.writePollMs ?? WRITE_POLL_MS));
    };
    const sync = {
        start() {
            sync.stop();
            unsubscribers.push(engine.addListener(receive));
            const appState = env.appState;
            if (appState) {
                unsubscribers.push(appState.listen((state) => {
                    if (state === "active") {
                        pushPaused = false;
                        startTimers();
                        void syncNow();
                    }
                    else if (state === "background") {
                        stopTimers();
                        void syncNow().then(() => db.execAsync("PRAGMA wal_checkpoint(TRUNCATE)").catch(() => undefined));
                    }
                }));
            }
            if (!appState || appState.current() === "active")
                startTimers();
            void syncNow();
        },
        stop() {
            stopTimers();
            unsubscribers.forEach((unsubscribe) => unsubscribe());
            unsubscribers = [];
            void serial(stopEngine).catch(fail);
        },
        syncNow,
        getStatus: () => status,
        subscribe(listener) {
            listeners.add(listener);
            return () => void listeners.delete(listener);
        },
        onRemoteChange(listener) {
            remoteListeners.add(listener);
            return () => void remoteListeners.delete(listener);
        },
        async setEnabled(enabled) {
            await serial(async () => {
                await setMeta(db, "enabled", enabled ? "1" : "0");
                if (enabled && (await getMeta(db, "cursor")) === null)
                    await db.withTransactionAsync(() => beginFirstSync(db, config));
            });
            await syncNow();
        },
        async signIn() {
            const signedIn = (await engine.account()).state === "available";
            if (signedIn)
                await sync.setEnabled(true);
            return signedIn;
        },
        /**
         * iOS has no sign-out of its own (that is iCloud's, in Settings): this turns sync off on this device and
         * forgets the engine's state, so turning it on again is a first sync that sends every row. `account_id`
         * stays, so another iCloud account later still asks before merging.
         */
        async signOut({ deleteCloudCopy }) {
            await serial(async () => {
                await stopEngine();
                if (deleteCloudCopy)
                    await engine.wipe();
                await db.withTransactionAsync(async () => {
                    await setMeta(db, "enabled", "0");
                    await deleteMeta(db, "cursor");
                    await db.runAsync("DELETE FROM _sync_rows");
                });
            });
            await syncNow();
        },
        async adoptAccount() {
            await serial(async () => {
                await stopEngine();
                const account = await engine.account();
                await db.withTransactionAsync(async () => {
                    if (account.id)
                        await setMeta(db, "account_id", account.id);
                    await beginFirstSync(db, config);
                });
            });
            await syncNow();
        },
    };
    return sync;
}
