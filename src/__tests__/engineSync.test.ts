import { afterEach, describe, expect, test } from "bun:test";

import { createEngineSyncWith } from "../engineSync";
import { getMeta } from "../install";
import { payloadOf } from "../merge";
import type { Account, CloudSync, EngineEvent, SyncEngine, SyncRecord } from "../types";
import { addFolder, addNote, CONFIG, dirty, editNote, note, openDevice, type Device } from "./fixtures";

/** CKSyncEngine as the driver sees it: records what it is handed; the test plays its events. */
type Fake = {
  account: Account;
  running: boolean;
  starts: { state: string | null; pending: SyncRecord[] }[];
  /** Every record handed over, in order (start's pending ones included). */
  handed: SyncRecord[];
  syncs: number;
  wipes: number;
  /** When set, `sync()` stays unresolved (a whole-zone fetch) until the test calls `finishSync` or `failSync`. */
  hold: boolean;
  finishSync?: () => void;
  failSync?: (error: Error) => void;
  emit: (event: EngineEvent) => void;
  engine: SyncEngine;
};

function fakeEngine(account: Account = { state: "available", id: "icloud-1" }): Fake {
  const listeners = new Set<(event: EngineEvent) => void>();
  const fake: Fake = {
    account,
    running: false,
    starts: [],
    handed: [],
    syncs: 0,
    wipes: 0,
    hold: false,
    emit: (event: EngineEvent) => listeners.forEach((listener) => listener(event)),
    engine: {
      account: async () => ({ ...fake.account }),
      start: async (state, pending) => {
        fake.running = true;
        fake.starts.push({ state, pending });
        fake.handed.push(...pending);
      },
      enqueue: async (records) => void fake.handed.push(...records),
      sync: () => {
        fake.syncs++;
        if (!fake.hold) return Promise.resolve();
        return new Promise<void>((resolve, reject) => {
          fake.finishSync = resolve;
          fake.failSync = reject;
        });
      },
      stop: async () => void (fake.running = false),
      wipe: async () => void fake.wipes++,
      addListener: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    },
  };
  return fake;
}

const started: CloudSync[] = [];
afterEach(() => started.splice(0).forEach((sync) => sync.stop()));

async function startSync(device: Device, fake: Fake, now = () => 1_000) {
  const sync = createEngineSyncWith(device.db, CONFIG, fake.engine, { writePollMs: 5, now });
  started.push(sync);
  const remote: string[][] = [];
  sync.onRemoteChange((tables) => remote.push(tables));
  sync.start();
  await sync.syncNow();
  return { sync, remote };
}

const fakes = new Map<CloudSync, Fake>();

/** Plays engine events (the native module emits them; the driver queues them in order) and waits until handled. */
async function play(sync: CloudSync, ...events: EngineEvent[]) {
  for (const event of events) fakes.get(sync)!.emit(event);
  await sync.syncNow();
}

async function setup(account?: Account) {
  const device = await openDevice("device-a");
  await addFolder(device.db, "f1", "inbox", 1);
  const fake = fakeEngine(account);
  const { sync, remote } = await startSync(device, fake);
  fakes.set(sync, fake);
  return { device, fake, sync, remote };
}

const remoteNote = (id: string, body: string, updatedAt: number, sys = `sys-${id}-${updatedAt}`): SyncRecord => ({
  table: "notes",
  id,
  updatedAt,
  schemaVersion: CONFIG.schemaVersion,
  payload: payloadOf({ body, deleted_at: null, folder_id: "f1", id, updated_at: updatedAt }),
  sys,
});

const saved = (table: string, id: string, updatedAt: number) => ({ table, id, result: "saved" as const, sys: `s-${id}`, updatedAt });
const handedKeys = (fake: Fake) => fake.handed.map((record) => `${record.table}/${record.id}@${record.updatedAt}${record.sys ? `#${record.sys}` : ""}`);
const sysOf = (device: Device, id: string) =>
  device.db.getFirstAsync<{ sys: string }>("SELECT sys FROM _sync_rows WHERE table_name = 'notes' AND row_id = ?", id).then((row) => row?.sys);

describe("CKSyncEngine driver", () => {
  test("starts the engine with no state and every dirty row pending", async () => {
    const { fake, sync } = await setup();
    expect(fake.starts).toEqual([{ state: null, pending: [expect.objectContaining({ table: "folders", id: "f1", updatedAt: 1 })] }]);
    expect(fake.syncs).toBeGreaterThan(0);
    expect(sync.getStatus()).toMatchObject({ state: "syncing", pending: 1 });
  });

  test("the engine's state is persisted and handed back on the next start", async () => {
    const { device, fake, sync } = await setup();
    await play(sync, { type: "stateUpdate", state: "c3RhdGUtMQ==" });
    expect(await getMeta(device.db, "cursor")).toBe("c3RhdGUtMQ==");
    sync.stop();
    await Bun.sleep(5); // the stop is queued
    expect(fake.running).toBe(false);

    const again = fakeEngine();
    await startSync(device, again);
    expect(again.starts[0].state).toBe("c3RhdGUtMQ==");
  });

  test("a local write is handed to the engine by the write timer", async () => {
    const { device, fake } = await setup();
    await addNote(device.db, "n1", "hello", 10);
    await Bun.sleep(30);
    expect(handedKeys(fake)).toEqual(["folders/f1@1", "notes/n1@10"]);
    // Handed once: nothing new on the next ticks.
    await Bun.sleep(30);
    expect(handedKeys(fake)).toHaveLength(2);
  });

  test("fetched records merge through decide", async () => {
    const { device, fake, sync, remote } = await setup();
    await addNote(device.db, "local-newer", "mine at 50", 50);
    await addNote(device.db, "local-older", "mine at 5", 5);
    await sync.syncNow();
    fake.handed.length = 0;
    await play(
      sync,
      { type: "fetched", records: [remoteNote("new", "from B", 20), remoteNote("local-newer", "B at 40", 40), remoteNote("local-older", "B at 30", 30)] },
    );
    expect((await note(device.db, "new"))?.body).toBe("from B");
    expect((await note(device.db, "local-newer"))?.body).toBe("mine at 50");
    expect((await note(device.db, "local-older"))?.body).toBe("B at 30");
    expect(remote).toEqual([["notes"]]);
    // Applied rows are clean; the local winner stays dirty and keeps the server's tag for its next save.
    expect(await dirty(device.db)).toEqual(["folders/f1", "notes/local-newer"]);
    expect(await sysOf(device, "local-older")).toBe("sys-local-older-30");
    expect(await sysOf(device, "local-newer")).toBe("sys-local-newer-40");
    expect(handedKeys(fake)).toEqual(["notes/local-newer@50#sys-local-newer-40"]);
  });

  test("a saved record stops being dirty unless it was edited while in flight", async () => {
    const { device, fake, sync } = await setup();
    await addNote(device.db, "n1", "one", 10);
    await addNote(device.db, "n2", "two", 10);
    await sync.syncNow();
    await editNote(device.db, "n2", "two again", 20);
    fake.handed.length = 0;
    await play(sync, {
      type: "sent",
      results: [
        { table: "folders", id: "f1", result: "saved", sys: "s-f1", updatedAt: 1 },
        { table: "notes", id: "n1", result: "saved", sys: "s-n1", updatedAt: 10 },
        { table: "notes", id: "n2", result: "saved", sys: "s-n2", updatedAt: 10 },
      ],
    });
    expect(await dirty(device.db)).toEqual(["notes/n2"]);
    expect(await sysOf(device, "n1")).toBe("s-n1");
    expect(handedKeys(fake)).toEqual(["notes/n2@20#s-n2"]);
    expect(sync.getStatus()).toMatchObject({ state: "syncing", pending: 1 });
  });

  test("serverRecordChanged: the newer server record is applied, an older one is overwritten", async () => {
    const { device, fake, sync, remote } = await setup();
    await addNote(device.db, "lose", "mine at 10", 10);
    await addNote(device.db, "win", "mine at 50", 50);
    await sync.syncNow();
    fake.handed.length = 0;
    await play(sync, {
      type: "sent",
      results: [
        { table: "notes", id: "lose", result: "conflict", server: remoteNote("lose", "server at 20", 20, "srv-lose") },
        { table: "notes", id: "win", result: "conflict", server: remoteNote("win", "server at 40", 40, "srv-win") },
      ],
    });
    expect((await note(device.db, "lose"))?.body).toBe("server at 20");
    expect((await note(device.db, "win"))?.body).toBe("mine at 50");
    expect(remote).toEqual([["notes"]]);
    expect(await dirty(device.db)).toEqual(["folders/f1", "notes/win"]);
    // Sent again on top of the server's change tag.
    expect(handedKeys(fake)).toEqual(["notes/win@50#srv-win"]);
  });

  test("quota stops handing rows over until the app is foregrounded", async () => {
    const device = await openDevice("device-a");
    await addFolder(device.db, "f1", "inbox", 1);
    const fake = fakeEngine();
    let setState: (state: string) => void = () => undefined;
    const sync = createEngineSyncWith(device.db, CONFIG, fake.engine, {
      writePollMs: 5,
      appState: { current: () => "active", listen: (listener) => ((setState = listener), () => undefined) },
    });
    started.push(sync);
    fakes.set(sync, fake);
    sync.start();
    await sync.syncNow();
    await play(sync, { type: "sent", results: [{ table: "folders", id: "f1", result: "failed", reason: "quota" }] });
    expect(sync.getStatus().state).toBe("quotaExceeded");
    fake.handed.length = 0;
    await addNote(device.db, "n1", "hello", 10);
    await Bun.sleep(30);
    expect(fake.handed).toEqual([]);

    setState("active");
    await sync.syncNow();
    expect(sync.getStatus().state).toBe("syncing");
    expect(handedKeys(fake)).toEqual(["folders/f1@1", "notes/n1@10"]);
  });

  test("another iCloud account: accountChanged and the engine stops; adopting starts over in the new account", async () => {
    const { device, fake, sync } = await setup();
    await play(sync, { type: "stateUpdate", state: "old-account-state" });
    fake.account = { state: "available", id: "icloud-2" };
    await play(sync, { type: "accountChange" });
    expect(sync.getStatus().state).toBe("accountChanged");
    expect(fake.running).toBe(false);

    await addNote(device.db, "n1", "hello", 10);
    await sync.adoptAccount();
    expect(await getMeta(device.db, "account_id")).toBe("icloud-2");
    expect(fake.starts.at(-1)).toEqual({
      state: null,
      pending: [expect.objectContaining({ id: "f1" }), expect.objectContaining({ id: "n1" })],
    });
    expect(sync.getStatus().state).toBe("syncing");
  });

  test("iCloud sign-out keeps the data and shows signedOut; signing back in resumes", async () => {
    const { device, fake, sync } = await setup();
    await addNote(device.db, "n1", "hello", 10);
    fake.account = { state: "none" };
    await play(sync, { type: "accountChange" });
    expect(sync.getStatus().state).toBe("signedOut");
    expect(fake.running).toBe(false);
    expect((await note(device.db, "n1"))?.body).toBe("hello");

    fake.account = { state: "available", id: "icloud-1" };
    await sync.syncNow();
    expect(sync.getStatus().state).toBe("syncing");
    expect(fake.running).toBe(true);
  });

  test("an account check that fails shows unavailable, not an error; a later readable account starts sync", async () => {
    const device = await openDevice("device-a");
    await addFolder(device.db, "f1", "inbox", 1);
    const fake = fakeEngine();
    const readable = fake.engine.account;
    fake.engine.account = () => Promise.reject(new Error("CKErrorDomain 'Missing entitlement'"));
    const { sync } = await startSync(device, fake);
    expect(sync.getStatus().state).toBe("unavailable");
    expect(sync.getStatus().error).toBeUndefined();
    expect(fake.running).toBe(false);
    expect(fake.starts).toEqual([]);

    fake.engine.account = readable;
    await sync.syncNow();
    expect(sync.getStatus().state).toBe("syncing");
    expect(fake.running).toBe(true);
  });

  test("zone deleted: forget the change tags and the state, send every row again", async () => {
    const { device, fake, sync } = await setup();
    await addNote(device.db, "n1", "hello", 10);
    await sync.syncNow();
    await play(
      sync,
      { type: "sent", results: [
        { table: "folders", id: "f1", result: "saved", sys: "s-f1", updatedAt: 1 },
        { table: "notes", id: "n1", result: "saved", sys: "s-n1", updatedAt: 10 },
      ] },
      { type: "stateUpdate", state: "before-delete" },
    );
    expect(await dirty(device.db)).toEqual([]);
    fake.handed.length = 0;

    await play(sync, { type: "zoneDeleted" });
    expect(await getMeta(device.db, "cursor")).toBeNull();
    expect(await sysOf(device, "n1")).toBeUndefined();
    expect(handedKeys(fake)).toEqual(["folders/f1@1", "notes/n1@10"]);
  });

  test("a record from a newer app version holds sync without applying it or persisting the engine's state", async () => {
    const { device, fake, sync } = await setup();
    await play(sync, { type: "stateUpdate", state: "before" });
    await play(
      sync,
      { type: "fetched", records: [{ ...remoteNote("n9", "from the future", 20), schemaVersion: CONFIG.schemaVersion + 1 }] },
      { type: "stateUpdate", state: "after" },
    );
    expect(sync.getStatus().state).toBe("needsAppUpdate");
    expect(await note(device.db, "n9")).toBeNull();
    expect(await getMeta(device.db, "cursor")).toBe("before");
    expect(fake.running).toBe(false);
    const starts = fake.starts.length;
    await sync.syncNow();
    expect(fake.starts).toHaveLength(starts);
  });

  test("a newer schema in a conflict holds the whole batch before an old app can overwrite the server", async () => {
    const { device, fake, sync } = await setup();
    await addNote(device.db, "n1", "local", 40);
    await play(sync, { type: "stateUpdate", state: "before" });
    fake.handed.length = 0;
    const server = { ...remoteNote("n1", "server", 30), schemaVersion: CONFIG.schemaVersion + 1 };
    await play(
      sync,
      { type: "sent", results: [saved("folders", "f1", 1), { table: "notes", id: "n1", result: "conflict", server }] },
      { type: "stateUpdate", state: "after" },
    );
    expect(fake.handed).toEqual([]);
    expect(fake.running).toBe(false);
    expect(sync.getStatus().state).toBe("needsAppUpdate");
    expect(await getMeta(device.db, "cursor")).toBe("before");
    expect(await dirty(device.db)).toEqual(["folders/f1", "notes/n1"]);
    expect(await sysOf(device, "n1")).toBeUndefined();
  });

  test("a rolled-back fetch stops before the next cursor and replays from the last good state", async () => {
    const { device, fake, sync, remote } = await setup();
    await play(sync, { type: "stateUpdate", state: "before" });
    device.file.exec("CREATE TRIGGER refuse BEFORE INSERT ON notes WHEN NEW.id = 'n2' BEGIN SELECT RAISE(ABORT, 'write failed'); END");
    fake.engine.sync = async () => {
      fake.emit({ type: "fetched", records: [remoteNote("n1", "one", 10), remoteNote("n2", "two", 20)] });
      fake.emit({ type: "stateUpdate", state: "after" });
      fake.emit({ type: "sent", results: [saved("folders", "f1", 1)] });
      fake.emit({ type: "didSync", fetched: true, pending: 0 });
    };
    await sync.syncNow();
    expect(await getMeta(device.db, "cursor")).toBe("before");
    expect(await getMeta(device.db, "last_synced_at")).toBeNull();
    expect(sync.getStatus()).toMatchObject({ state: "error", pending: 1 });
    expect(await note(device.db, "n1")).toBeNull();
    expect(remote).toEqual([]);

    device.file.exec("DROP TRIGGER refuse");
    await sync.syncNow();
    expect(fake.starts.at(-1)?.state).toBe("before");
    expect((await note(device.db, "n2"))?.body).toBe("two");
    expect(remote).toEqual([["notes"]]);
    expect(await getMeta(device.db, "cursor")).toBe("after");
    expect(sync.getStatus()).toMatchObject({ state: "idle", pending: 0 });
  });

  test("a retry queued before old events ignores them but handles events emitted during start", async () => {
    const { device, fake, sync } = await setup();
    await play(sync, { type: "stateUpdate", state: "before" });
    const start = fake.engine.start;
    fake.engine.start = async (state, pending) => {
      await start(state, pending);
      fake.emit({ type: "fetched", records: [remoteNote("new", "replayed", 20)] });
    };
    fake.emit({ type: "fetched", records: [{ ...remoteNote("bad", "bad", 10), payload: "{" }] });
    const retry = sync.syncNow();
    fake.emit({ type: "stateUpdate", state: "stale" });
    fake.emit({ type: "fetched", records: [remoteNote("old", "stale", 10)] });
    await retry;
    expect(await getMeta(device.db, "cursor")).toBe("before");
    expect(await note(device.db, "old")).toBeNull();
    expect((await note(device.db, "new"))?.body).toBe("replayed");
  });

  test("an old native call still unwinding cannot keep its replacement syncing", async () => {
    const { fake, sync } = await setup();
    const entered = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const nativeSync = fake.engine.sync;
    fake.engine.sync = () => {
      fake.engine.sync = nativeSync;
      entered.resolve();
      return held.promise;
    };
    const old = sync.syncNow();
    await entered.promise;
    fake.emit({ type: "fetched", records: [{ ...remoteNote("bad", "bad", 10), payload: "{" }] });
    await sync.syncNow();
    await play(sync, { type: "sent", results: [saved("folders", "f1", 1)] });
    expect(sync.getStatus().state).toBe("idle");
    held.resolve();
    await old;
    expect((await sync.syncNow()).state).toBe("idle");
  });

  test("the engine's will/did events drive syncing and idle", async () => {
    const { device, sync } = await setup();
    const states: string[] = [];
    sync.subscribe((status) => states.push(status.state));
    await play(sync, { type: "willSync" }, { type: "sent", results: [saved("folders", "f1", 1)] }, { type: "didSync", pending: 0 });
    expect(states).toContain("syncing");
    expect(sync.getStatus()).toMatchObject({ state: "idle", lastSyncedAt: 1_000 });
    expect(await getMeta(device.db, "last_synced_at")).toBe("1000");
  });

  test("not synced while the engine still has changes to send (gym-notebook-133)", async () => {
    const { device, sync } = await setup();
    await play(sync, { type: "willSync" }, { type: "sent", results: [saved("folders", "f1", 1)] }, { type: "didSync", pending: 1519 });
    expect(sync.getStatus().state).toBe("syncing");
    expect(await getMeta(device.db, "last_synced_at")).toBeNull();
    await play(sync, { type: "didSync", fetched: true, pending: 3 });
    expect(await getMeta(device.db, "last_synced_at")).toBeNull();
    await play(sync, { type: "didSync", pending: 0 });
    expect(sync.getStatus()).toMatchObject({ state: "idle", lastSyncedAt: 1_000 });
  });

  test("a sent batch settles while the native sync call is still running (gym-notebook-149)", async () => {
    const { device, fake, sync } = await setup();
    fake.hold = true;
    const running = sync.syncNow();
    await Bun.sleep(10);
    fake.emit({ type: "sent", results: [saved("folders", "f1", 1)] });
    await Bun.sleep(30);
    expect(fake.finishSync).toBeDefined();
    expect(await dirty(device.db)).toEqual([]);
    fake.finishSync!();
    await running;
  });

  test("not synced until the native sync call returns, though the engine reports nothing pending", async () => {
    const { device, fake, sync } = await setup();
    fake.hold = true;
    const running = sync.syncNow();
    await Bun.sleep(10);
    fake.emit({ type: "sent", results: [saved("folders", "f1", 1)] });
    fake.emit({ type: "didSync", pending: 0 });
    await Bun.sleep(30);
    expect(sync.getStatus()).toMatchObject({ state: "syncing", pending: 0 });
    expect(await getMeta(device.db, "last_synced_at")).toBeNull();
    fake.finishSync!();
    await running;
    expect(sync.getStatus()).toMatchObject({ state: "idle", lastSyncedAt: 1_000 });
  });

  test("a native sync call cancelled by turning sync off shows off, not error", async () => {
    const { fake, sync } = await setup();
    fake.hold = true;
    const running = sync.syncNow();
    await Bun.sleep(10);
    await sync.setEnabled(false);
    fake.failSync!(new Error("cancelled"));
    await running;
    expect(sync.getStatus().state).toBe("off");
  });

  test("a native sync call that fails shows the error", async () => {
    const { fake, sync } = await setup();
    fake.hold = true;
    const running = sync.syncNow();
    await Bun.sleep(10);
    fake.failSync!(new Error("network"));
    await running;
    expect(sync.getStatus()).toMatchObject({ state: "error", error: "network" });
  });

  test("a fetched batch in which no local row wins hands nothing over", async () => {
    const { device, fake, sync } = await setup();
    await addNote(device.db, "n1", "mine at 10", 10);
    await sync.syncNow();
    fake.handed.length = 0;
    await play(sync, { type: "fetched", records: [remoteNote("new", "from B", 20), remoteNote("n1", "B at 30", 30)] });
    expect((await note(device.db, "n1"))?.body).toBe("B at 30");
    expect(fake.handed).toEqual([]);
  });

  test("not synced while a row handed over has not come back, such as a conflict's winner sent again", async () => {
    const { device, fake, sync } = await setup();
    await addNote(device.db, "win", "mine at 50", 50);
    await sync.syncNow();
    fake.handed.length = 0;
    await play(
      sync,
      { type: "willSync" },
      { type: "sent", results: [saved("folders", "f1", 1), { table: "notes", id: "win", result: "conflict", server: remoteNote("win", "server at 40", 40, "srv-win") }] },
      { type: "didSync", pending: 0 },
    );
    expect(handedKeys(fake)).toEqual(["notes/win@50#srv-win"]);
    expect(sync.getStatus().state).toBe("syncing");
    expect(await getMeta(device.db, "last_synced_at")).toBeNull();
    await play(sync, { type: "sent", results: [saved("notes", "win", 50)] }, { type: "didSync", pending: 0 });
    expect(sync.getStatus()).toMatchObject({ state: "idle", pending: 0, lastSyncedAt: 1_000 });
  });

  test("a sent batch that cannot be settled is handed over again", async () => {
    const { device, fake, sync } = await setup();
    await addNote(device.db, "n1", "one", 10);
    await sync.syncNow();
    fake.handed.length = 0;
    // The settle fails (SQLITE_BUSY at BEGIN before the busy timeout): the rows stay dirty and go out again.
    const real = device.db.withExclusiveTransactionAsync;
    device.db.withExclusiveTransactionAsync = async () => {
      throw new Error("database is locked");
    };
    await play(sync, { type: "sent", results: [saved("folders", "f1", 1), saved("notes", "n1", 10)] });
    device.db.withExclusiveTransactionAsync = real;
    await sync.syncNow();
    expect(handedKeys(fake)).toEqual(["folders/f1@1", "notes/n1@10"]);
  });

  test("turning sync off stops the engine", async () => {
    const { fake, sync } = await setup();
    await sync.setEnabled(false);
    expect(sync.getStatus().state).toBe("off");
    expect(fake.running).toBe(false);
    await sync.setEnabled(true);
    expect(fake.running).toBe(true);
  });

  test("delete iCloud copy: wipes the zone, turns sync off here, and turning it on sends every row again", async () => {
    const { device, fake, sync } = await setup();
    await play(sync, { type: "stateUpdate", state: "engine-state" });
    await sync.signOut({ deleteCloudCopy: true });
    expect(fake.wipes).toBe(1);
    expect(fake.running).toBe(false);
    expect(sync.getStatus().state).toBe("off");
    expect(await getMeta(device.db, "cursor")).toBeNull();
    expect(await getMeta(device.db, "account_id")).toBe("icloud-1");

    await sync.setEnabled(true);
    expect(fake.starts.at(-1)).toEqual({ state: null, pending: [expect.objectContaining({ id: "f1" })] });
    expect(sync.getStatus().state).toBe("syncing");
  });

  test("after turning sync off, another iCloud account still asks before merging", async () => {
    const { device, fake, sync } = await setup();
    await addNote(device.db, "n1", "mine", 10);
    await sync.signOut({ deleteCloudCopy: false });
    fake.account = { state: "available", id: "icloud-2" };
    await sync.setEnabled(true);
    expect(sync.getStatus().state).toBe("accountChanged");
    expect(fake.running).toBe(false);
    await sync.adoptAccount();
    expect(await getMeta(device.db, "account_id")).toBe("icloud-2");
    expect(fake.starts.at(-1)?.pending.map((record) => record.id)).toEqual(["f1", "n1"]);
  });

  test("a new install: the cloud wins until the engine's first fetch finishes (HAU-792)", async () => {
    const device = await openDevice("device-a", CONFIG, { fresh: true });
    await addFolder(device.db, "f1", "inbox", 1);
    await addNote(device.db, "n1", "default at 50", 50);
    await addNote(device.db, "n2", "default at 50", 50);
    const fake = fakeEngine();
    const { sync } = await startSync(device, fake);
    fakes.set(sync, fake);

    await play(sync, { type: "fetched", records: [remoteNote("n1", "cloud at 40", 40)] });
    expect((await note(device.db, "n1"))?.body).toBe("cloud at 40");
    // A save that reached a newer server copy settles to the server's, too.
    await play(sync, { type: "sent", results: [{ table: "notes", id: "n2", result: "conflict", server: remoteNote("n2", "cloud at 30", 30) }] });
    expect((await note(device.db, "n2"))?.body).toBe("cloud at 30");

    // A send finishing is not the end of the first fetch.
    await play(sync, { type: "didSync" });
    expect(await getMeta(device.db, "fresh")).toBe("1");
    await play(sync, { type: "didSync", fetched: true });
    expect(await getMeta(device.db, "fresh")).toBeNull();

    // From now on the newer row wins.
    await editNote(device.db, "n1", "mine at 60", 60);
    await play(sync, { type: "fetched", records: [remoteNote("n1", "cloud at 55", 55)] });
    expect((await note(device.db, "n1"))?.body).toBe("mine at 60");
  });
});
