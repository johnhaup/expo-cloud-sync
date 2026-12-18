import { afterEach, describe, expect, test } from "bun:test";

import { createContext, dirtyRecords } from "../apply";
import { createCloudSyncWith } from "../cloudSync";
import { runCycle } from "../cycle";
import { attachmentName, driveTransport } from "../drive/driveTransport";
import { createEngineSyncWith } from "../engineSync";
import { FILE_GRACE_MS, isSyncFileName, newSyncFileName, pruneLocalFiles } from "../files";
import { installSyncWith } from "../install";
import { payloadOf } from "../merge";
import { createMemoryCloud, memoryTransport } from "../testing/memoryTransport";
import type { CloudSync, EngineEvent, EngineRecord, SyncEngine, SyncRecord, Transport } from "../types";
import { createFakeDrive, type FakeDrive } from "./fakeDrive";
import { addPhoto, dirty, fakeFileStore, FILE_CONFIG, openDevice, type Device, type FakeFileStore } from "./fixtures";

const DAY = FILE_GRACE_MS;
const driveName = (name: string) => attachmentName(FILE_CONFIG.app, name);

type FileDevice = Device & { transport: Transport; store: FakeFileStore; clock: { now: number } };

/** A device with its own `sync-files/` directory on a shared fake Drive. One clock per device; Drive has its own. */
async function deviceOn(drive: FakeDrive, deviceId: string): Promise<FileDevice> {
  const device = await openDevice(deviceId, FILE_CONFIG);
  const clock = { now: 0 };
  const store = fakeFileStore((url, init) => drive.fetch(url, init));
  const transport = driveTransport({
    app: FILE_CONFIG.app,
    deviceId: async () => deviceId,
    auth: drive.auth,
    fetch: (input, init) => drive.fetch(input, init),
    sleep: drive.sleep,
    now: () => clock.now,
    files: store,
  });
  return { ...device, transport, store, clock };
}

const sync = (device: FileDevice) => runCycle(device.db, FILE_CONFIG, device.transport, { files: device.store, now: () => device.clock.now });

/** Everyone's clock, Drive's included. New local files are stamped with it. */
function setClock(ms: number, drive: FakeDrive, ...devices: FileDevice[]) {
  drive.clock = ms;
  for (const device of devices) device.clock.now = device.store.clock = ms;
}

async function twoDevices() {
  const drive = createFakeDrive();
  const a = await deviceOn(drive, "device-a");
  const b = await deviceOn(drive, "device-b");
  return { drive, a, b };
}

const attachments = (drive: FakeDrive) => drive.names().filter((name) => name.startsWith(driveName("")));
const filePuts = (device: FileDevice) => device.store.sent;

describe("file names", () => {
  test("only plain names are sync files", () => {
    for (const name of ["a.jpg", "0f8fad5b-d9cb-469f-a165-70867728950e.jpg", "A_b-c.1"]) expect(isSyncFileName(name)).toBe(true);
    for (const name of ["", ".hidden", "../a.jpg", "a/b.jpg", "a b.jpg", "a\\b", null, 3, "x".repeat(201)]) expect(isSyncFileName(name)).toBe(false);
  });

  test("a new name is unique, valid and keeps a cleaned extension", () => {
    const names = [newSyncFileName(".JPG"), newSyncFileName("jpg"), newSyncFileName(), newSyncFileName("../x")];
    expect(new Set(names).size).toBe(4);
    for (const name of names) expect(isSyncFileName(name)).toBe(true);
    expect(names[0].endsWith(".jpg")).toBe(true);
    expect(names[2]).not.toContain(".");
    expect(names[3].endsWith(".x")).toBe(true);
  });
});

describe("file on records", () => {
  test("a dirty row carries its file; a row without one, a tombstone and an unusable name do not", async () => {
    const device = await openDevice("device-a", FILE_CONFIG);
    await addPhoto(device.db, "p1", "one.jpg", 10);
    await addPhoto(device.db, "p2", null, 10);
    await addPhoto(device.db, "p3", "", 10);
    await addPhoto(device.db, "p4", "gone.jpg", 10);
    await addPhoto(device.db, "p5", "../escape.jpg", 10);
    await device.db.runAsync("UPDATE photos SET deleted_at = 20, updated_at = 20 WHERE id = 'p4'");
    await device.db.runAsync("INSERT INTO folders (id, name, updated_at) VALUES ('f1', 'inbox', 1)");
    const records = await dirtyRecords(await createContext(device.db, FILE_CONFIG));
    expect(Object.fromEntries(records.map((record) => [record.id, record.file]))).toEqual({
      f1: undefined,
      p1: "one.jpg",
      p2: undefined,
      p3: undefined,
      p4: undefined,
      p5: undefined,
    });
    expect("file" in records.find((record) => record.id === "p2")!).toBe(false);
  });

  test("installSync refuses a file column the table does not have", async () => {
    const device = await openDevice("device-a");
    const config = { ...FILE_CONFIG, tables: [{ name: "photos", fileColumn: "image" }] };
    await expect(installSyncWith(device.db, config, "device-a")).rejects.toThrow("photos has no column image");
  });

  test("the memory cloud keeps the file on the records it copies", async () => {
    const cloud = createMemoryCloud();
    const a = await openDevice("device-a", FILE_CONFIG);
    await addPhoto(a.db, "p1", "one.jpg", 10);
    await runCycle(a.db, FILE_CONFIG, memoryTransport(cloud));
    expect(cloud.records().map((record) => record.file)).toEqual(["one.jpg"]);
    expect((await memoryTransport(cloud).pull(null)).records[0].file).toBe("one.jpg");
  });

  test("Drive's device files keep the file on their records", async () => {
    const { drive, a } = await twoDevices();
    a.store.put("one.jpg");
    await addPhoto(a.db, "p1", "one.jpg", 10);
    await sync(a);
    const base = JSON.parse(drive.byName("test.device-a.base.json")!.content) as { records: { file?: string }[] };
    expect(base.records.map((record) => record.file)).toEqual(["one.jpg"]);
  });
});

describe("files on Drive", () => {
  test("a row's file is uploaded once and reaches the other device with its row", async () => {
    const { drive, a, b } = await twoDevices();
    a.store.put("one.jpg", "pixels");
    await addPhoto(a.db, "p1", "one.jpg", 10);
    expect((await sync(a)).state).toBe("idle");
    expect(attachments(drive)).toEqual([driveName("one.jpg")]);
    expect(drive.byName(driveName("one.jpg"))!.content).toBe("pixels");

    const result = await sync(b);
    expect(result).toMatchObject({ state: "idle", applied: ["photos"] });
    expect(b.store.files.get("one.jpg")?.content).toBe("pixels");

    // Quiet cycles: nothing is sent or fetched again, and the file steps list nothing on top of the pull's listing.
    const lists = () => drive.requests.filter((request) => request === "GET /drive/v3/files").length;
    const before = lists();
    for (const device of [a, b, a, b]) expect((await sync(device)).applied).toEqual([]);
    expect(lists() - before).toBe(4);
    expect(filePuts(a)).toEqual(["one.jpg"]);
    expect(filePuts(b)).toEqual([]);
    expect(b.store.received).toEqual(["one.jpg"]);
  });

  test("a relaunched device does not upload a file Drive already has", async () => {
    const { drive, a } = await twoDevices();
    a.store.put("one.jpg");
    await addPhoto(a.db, "p1", "one.jpg", 10);
    await sync(a);
    const transport = driveTransport({ app: FILE_CONFIG.app, deviceId: async () => "device-a", auth: drive.auth, fetch: (input, init) => drive.fetch(input, init), sleep: drive.sleep, files: a.store });
    const relaunched = { ...a, transport };
    expect((await sync(relaunched)).state).toBe("idle");
    expect(filePuts(a)).toEqual(["one.jpg"]);
    expect(attachments(drive)).toHaveLength(1);
  });

  test("a file landing later reports its table, so screens refresh", async () => {
    const { drive, a, b } = await twoDevices();
    a.store.put("one.jpg");
    await addPhoto(a.db, "p1", "one.jpg", 10);
    await sync(a);
    b.store.failReceives = 1;
    // The row is in and usable; the file is not.
    expect(await sync(b)).toMatchObject({ state: "idle", applied: ["photos"] });
    expect(b.store.names()).toEqual([]);
    // Retried on the next cycle; the cycle that lands it reports the table though no row changed.
    expect(await sync(b)).toMatchObject({ state: "idle", applied: ["photos"] });
    expect(b.store.names()).toEqual(["one.jpg"]);
    expect((await sync(b)).applied).toEqual([]);
    expect(b.store.received).toEqual(["one.jpg", "one.jpg"]);
    expect(drive.names()).toContain(driveName("one.jpg"));
  });

  test("a download Drive refuses does not fail the cycle and is retried", async () => {
    const { drive, a, b } = await twoDevices();
    a.store.put("one.jpg");
    await addPhoto(a.db, "p1", "one.jpg", 10);
    await sync(a);
    const fetchFile = b.store.receive;
    b.store.receive = async (name, url, headers) => {
      b.store.receive = fetchFile;
      drive.failures.push({ status: 403, reason: "forbidden", method: "GET", path: "/drive/v3/files/" });
      return fetchFile(name, url, headers);
    };
    expect((await sync(b)).state).toBe("idle");
    expect(b.store.names()).toEqual([]);
    expect((await sync(b)).state).toBe("idle");
    expect(b.store.names()).toEqual(["one.jpg"]);
  });

  test("an expired token during a file call is refreshed and the call retried", async () => {
    const { drive, a, b } = await twoDevices();
    a.store.put("one.jpg", "pixels");
    await addPhoto(a.db, "p1", "one.jpg", 10);
    await sync(a);
    await sync(b);
    b.store.files.clear();
    const fetchFile = b.store.receive;
    b.store.receive = async (name, url, headers) => {
      if (b.store.received.length === 0) drive.expireToken();
      return fetchFile(name, url, headers);
    };
    b.store.received = [];
    expect((await sync(b)).state).toBe("idle");
    expect(b.store.files.get("one.jpg")?.content).toBe("pixels");
    expect(b.store.received).toEqual(["one.jpg", "one.jpg"]);
  });

  test("a device that never had the file edits the row: the cloud's copy stays, and it is fetched later", async () => {
    const { drive, a, b } = await twoDevices();
    a.store.put("one.jpg");
    await addPhoto(a.db, "p1", "one.jpg", 10);
    await sync(a);
    b.store.failReceives = 1;
    await sync(b);
    await b.db.runAsync("UPDATE photos SET updated_at = 20 WHERE id = 'p1'");
    b.store.failReceives = 1;
    setClock(2 * DAY, drive, a, b);
    expect((await sync(b)).state).toBe("idle");
    expect(await dirty(b.db)).toEqual([]);
    expect(filePuts(b)).toEqual([]);
    expect(attachments(drive)).toEqual([driveName("one.jpg")]);
    await sync(b);
    expect(b.store.names()).toEqual(["one.jpg"]);
  });

  test("a file over the cap is not uploaded, the row still syncs and the status says so", async () => {
    const { drive, a, b } = await twoDevices();
    a.store.put("big.jpg", "x".repeat(101));
    a.store.put("fits.jpg", "x".repeat(100));
    await addPhoto(a.db, "p1", "big.jpg", 10);
    await addPhoto(a.db, "p2", "fits.jpg", 10);
    const result = await sync(a);
    expect(result.state).toBe("idle");
    expect(result.fileError).toBe("cloud-sync: photos file big.jpg is 101 bytes, over the 100 byte limit; it was not uploaded");
    expect(attachments(drive)).toEqual([driveName("fits.jpg")]);
    expect(await dirty(a.db)).toEqual([]);

    await sync(b);
    expect(await b.db.getAllAsync("SELECT id, file FROM photos ORDER BY id")).toEqual([
      { id: "p1", file: "big.jpg" },
      { id: "p2", file: "fits.jpg" },
    ]);
    expect(b.store.names()).toEqual(["fits.jpg"]);

    // Shown through the status for as long as it holds, and gone once the row names a file that fits.
    const cloudSync = createCloudSyncWith(a.db, FILE_CONFIG, a.transport, { files: a.store, now: () => a.clock.now });
    expect(await cloudSync.syncNow()).toMatchObject({ state: "idle", fileError: result.fileError });
    await a.db.runAsync("UPDATE photos SET file = 'fits.jpg', updated_at = 20 WHERE id = 'p1'");
    expect((await cloudSync.syncNow()).fileError).toBeUndefined();
  });

  test("the default cap is 1 MiB", async () => {
    const drive = createFakeDrive();
    const config = { ...FILE_CONFIG, tables: [{ name: "photos", fileColumn: "file" }] };
    const device = await openDevice("device-a", config);
    const store = fakeFileStore((url, init) => drive.fetch(url, init));
    const transport = driveTransport({ app: config.app, deviceId: async () => "device-a", auth: drive.auth, fetch: (input, init) => drive.fetch(input, init), files: store });
    store.put("at.bin", "x".repeat(1024 * 1024));
    store.put("over.bin", "x".repeat(1024 * 1024 + 1));
    await addPhoto(device.db, "p1", "at.bin", 10);
    await addPhoto(device.db, "p2", "over.bin", 10);
    const result = await runCycle(device.db, config, transport, { files: store });
    expect(result.fileError).toContain("over.bin is 1048577 bytes, over the 1048576 byte limit");
    expect(drive.names().filter((name) => name.includes(".f."))).toEqual(["test.f.at.bin"]);
  });

  test("a full Drive stops at the file with quotaExceeded; a rate limit asks for a retry", async () => {
    const { drive, a } = await twoDevices();
    await sync(a);
    a.store.put("one.jpg");
    await addPhoto(a.db, "p1", "one.jpg", 10);
    drive.failures.push({ status: 403, reason: "storageQuotaExceeded", method: "PUT", path: "/upload/session/" });
    drive.failures.push({ status: 403, reason: "storageQuotaExceeded", method: "PUT", path: "/upload/session/" });
    // The first refusal is the row push itself.
    expect((await sync(a)).state).toBe("quotaExceeded");
    expect((await sync(a)).state).toBe("quotaExceeded");
    expect(attachments(drive)).toEqual([]);
    for (let i = 0; i < 4; i++) drive.failures.push({ status: 429, method: "PUT", path: "/upload/session/" });
    drive.failures.push({ status: 429, method: "PUT", path: "/upload/session/" });
    const result = await sync(a);
    expect(result).toMatchObject({ state: "idle", retry: true });
    expect((await sync(a)).retry).toBeUndefined();
    expect(attachments(drive)).toEqual([driveName("one.jpg")]);
  });

  test("a seeded or excluded row's file stays on the device", async () => {
    const { drive, a } = await twoDevices();
    a.store.put("seed.jpg");
    await addPhoto(a.db, "seed", "seed.jpg", 0);
    setClock(3 * DAY, drive, a);
    expect((await sync(a)).state).toBe("idle");
    expect(attachments(drive)).toEqual([]);
    // Still named by a live row here: never pruned.
    expect(a.store.names()).toEqual(["seed.jpg"]);
  });
});

describe("cleanup", () => {
  test("a file no row names is removed from Drive and the device only after the grace period", async () => {
    const { drive, a, b } = await twoDevices();
    a.store.put("old.jpg");
    await addPhoto(a.db, "p1", "old.jpg", 10);
    await sync(a);
    await sync(b);

    setClock(DAY, drive, a, b);
    a.store.put("new.jpg");
    await a.db.runAsync("UPDATE photos SET file = 'new.jpg', updated_at = 20 WHERE id = 'p1'");
    await sync(a);
    await sync(b);
    // old.jpg is exactly a day old: still inside the grace period, everywhere.
    expect(attachments(drive)).toEqual([driveName("new.jpg"), driveName("old.jpg")]);
    expect(a.store.names()).toEqual(["new.jpg", "old.jpg"]);
    expect(b.store.names()).toEqual(["new.jpg", "old.jpg"]);

    setClock(DAY + 1, drive, a, b);
    await sync(b);
    expect(attachments(drive)).toEqual([driveName("new.jpg")]);
    expect(b.store.names()).toEqual(["new.jpg"]);
    await sync(a);
    expect(a.store.names()).toEqual(["new.jpg"]);
    expect(filePuts(a)).toEqual(["old.jpg", "new.jpg"]);
  });

  test("a file written before its row, and one uploaded before the other device has its row, survive", async () => {
    const { drive, a, b } = await twoDevices();
    setClock(10 * DAY, drive, a, b);
    // The app copied the file; the row is not committed yet.
    a.store.put("early.jpg");
    await sync(a);
    expect(a.store.names()).toEqual(["early.jpg"]);
    await addPhoto(a.db, "p1", "early.jpg", 10);

    // B finished its pull before A pushed, and reaches its cleanup after A's upload.
    const pull = b.transport.pull.bind(b.transport);
    b.transport.pull = async (cursor) => {
      const page = await pull(cursor);
      if (!page.more) {
        b.transport.pull = pull;
        await sync(a);
        await pull(cursor); // B's listing now shows A's file, with no row for it on B
      }
      return page;
    };
    await sync(b);
    expect(attachments(drive)).toEqual([driveName("early.jpg")]);
    expect(await b.db.getAllAsync("SELECT id FROM photos")).toEqual([]);
    await sync(b);
    expect(b.store.names()).toEqual(["early.jpg"]);
  });

  test("a tombstoned row's file is removed everywhere after the grace period, and never fetched", async () => {
    const { drive, a, b } = await twoDevices();
    const c = await deviceOn(drive, "device-c");
    a.store.put("one.jpg");
    await addPhoto(a.db, "p1", "one.jpg", 10);
    await sync(a);
    await sync(b);
    await a.db.runAsync("UPDATE photos SET deleted_at = 20, updated_at = 20 WHERE id = 'p1'");
    await sync(a);
    // A device that first syncs now gets the tombstone and does not fetch its file.
    await sync(c);
    expect(c.store.received).toEqual([]);

    setClock(DAY + 1, drive, a, b, c);
    await sync(b);
    expect(attachments(drive)).toEqual([]);
    expect(b.store.names()).toEqual([]);
    await sync(a);
    expect(a.store.names()).toEqual([]);
    // The tombstone itself stays, as every row does.
    expect(await b.db.getAllAsync("SELECT id, file FROM photos WHERE deleted_at IS NOT NULL")).toEqual([{ id: "p1", file: "one.jpg" }]);
  });

  test("a row that names a pruned file again gets it back from a device that kept it", async () => {
    const { drive, a, b } = await twoDevices();
    a.store.put("one.jpg");
    await addPhoto(a.db, "p1", "one.jpg", 10);
    await sync(a);
    await sync(b);
    // B is offline and still shows the photo; A clears it and a day later Drive's copy and A's are pruned.
    await a.db.runAsync("UPDATE photos SET file = NULL, updated_at = 20 WHERE id = 'p1'");
    setClock(DAY + 1, drive, a);
    await sync(a);
    expect(attachments(drive)).toEqual([]);
    expect(a.store.names()).toEqual([]);
    // B edits the row later: its version wins, and B still has the file.
    await b.db.runAsync("UPDATE photos SET updated_at = 30 WHERE id = 'p1'");
    await sync(b);
    expect(attachments(drive)).toEqual([driveName("one.jpg")]);
    await sync(a);
    expect(a.store.names()).toEqual(["one.jpg"]);
  });

  test("nothing is cleaned up when the cycle did not finish", async () => {
    const { drive, a } = await twoDevices();
    a.store.put("stray.jpg");
    await sync(a);
    setClock(5 * DAY, drive, a);
    drive.quotaFull = true;
    await addPhoto(a.db, "p1", null, 10);
    expect((await sync(a)).state).toBe("quotaExceeded");
    expect(a.store.names()).toEqual(["stray.jpg"]);
    drive.quotaFull = false;
    expect((await sync(a)).state).toBe("idle");
    expect(a.store.names()).toEqual([]);
  });

  test("an app without file tables never touches the directory or other files in Drive", async () => {
    const { drive, a } = await twoDevices();
    a.store.put("one.jpg");
    await addPhoto(a.db, "p1", "one.jpg", 10);
    await sync(a);
    setClock(5 * DAY, drive, a);
    const plain = { ...FILE_CONFIG, tables: FILE_CONFIG.tables.filter((table) => !table.fileColumn) };
    a.store.put("mine.txt");
    a.store.clock = 0;
    a.store.put("ancient.txt");
    expect((await runCycle(a.db, plain, a.transport, { files: a.store, now: () => a.clock.now })).state).toBe("idle");
    expect(a.store.names()).toEqual(["ancient.txt", "mine.txt", "one.jpg"]);
    expect(attachments(drive)).toEqual([driveName("one.jpg")]);
  });

  test("local pruning ignores what it cannot name and never throws", async () => {
    const device = await openDevice("device-a", FILE_CONFIG);
    const ctx = await createContext(device.db, FILE_CONFIG);
    const store = fakeFileStore();
    store.put(".one.jpg.part");
    store.put("kept.jpg");
    await addPhoto(device.db, "p1", "kept.jpg", 10);
    await pruneLocalFiles(ctx, store, DAY + 1);
    // A download cut short is a stray file like any other.
    expect(store.names()).toEqual(["kept.jpg"]);
    store.put("stray.jpg");
    store.remove = async () => {
      throw new Error("read-only");
    };
    await pruneLocalFiles(ctx, store, 3 * DAY);
    expect(store.names()).toEqual(["kept.jpg", "stray.jpg"]);
  });
});

describe("wipe", () => {
  test("delete synced copy removes the files from Drive, keeps them on the device, and leaves other apps alone", async () => {
    const { drive, a } = await twoDevices();
    a.store.put("one.jpg");
    await addPhoto(a.db, "p1", "one.jpg", 10);
    await sync(a);
    const other = driveTransport({ app: "other", deviceId: async () => "device-x", auth: drive.auth, fetch: (input, init) => drive.fetch(input, init), files: fakeFileStore() });
    await other.push([], { deviceId: "device-x", app: "other", schemaVersion: 1 });
    expect(drive.names()).toEqual(["other.device-x.base.json", "other.device-x.delta.json", "test.device-a.base.json", "test.device-a.delta.json", "test.f.one.jpg"]);

    await a.transport.wipe();
    expect(drive.names()).toEqual(["other.device-x.base.json", "other.device-x.delta.json"]);
    expect(a.store.names()).toEqual(["one.jpg"]);

    // Still signed in: the device notices and uploads rows and files again.
    expect((await sync(a)).state).toBe("idle");
    expect((await sync(a)).state).toBe("idle");
    expect(drive.names()).toContain("test.f.one.jpg");
  });

  test("a file named like a device file is not taken for one", async () => {
    const { drive, a, b } = await twoDevices();
    a.store.put("x.base.json", "not json");
    await addPhoto(a.db, "p1", "x.base.json", 10);
    expect((await sync(a)).state).toBe("idle");
    expect((await sync(b)).state).toBe("idle");
    expect(b.store.files.get("x.base.json")?.content).toBe("not json");
    expect(drive.names()).toContain("test.f.x.base.json");
  });
});

describe("files with CKSyncEngine", () => {
  const started: CloudSync[] = [];
  afterEach(() => started.splice(0).forEach((sync) => sync.stop()));

  async function start(clock = { now: 0 }) {
    const device = await openDevice("device-a", FILE_CONFIG);
    const listeners = new Set<(event: EngineEvent) => void>();
    const handed: EngineRecord[] = [];
    let wipes = 0;
    const engine: SyncEngine = {
      account: async () => ({ state: "available", id: "icloud-1" }),
      start: async (_state, pending) => void handed.push(...pending),
      enqueue: async (records) => void handed.push(...records),
      sync: async () => undefined,
      stop: async () => undefined,
      wipe: async () => void wipes++,
      addListener: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    };
    const store = fakeFileStore();
    const sync = createEngineSyncWith(device.db, FILE_CONFIG, engine, { writePollMs: 5, now: () => clock.now, files: store });
    started.push(sync);
    sync.start();
    await sync.syncNow();
    const play = async (...events: EngineEvent[]) => {
      events.forEach((event) => listeners.forEach((listener) => listener(event)));
      await sync.syncNow();
    };
    return { device, handed, store, sync, play, clock, wipes: () => wipes };
  }

  const saved = (id: string, updatedAt: number, table = "photos") => ({ table, id, result: "saved" as const, sys: `s-${id}-${updatedAt}`, updatedAt });

  test("rows of a file table are handed over with the cap, with or without a file; other tables are not", async () => {
    const { device, handed, sync } = await start();
    await addPhoto(device.db, "p1", "one.jpg", 10);
    await addPhoto(device.db, "p2", null, 10);
    await device.db.runAsync("INSERT INTO folders (id, name, updated_at) VALUES ('f1', 'inbox', 1)");
    await sync.syncNow();
    const byId = Object.fromEntries(handed.map((record) => [record.id, record]));
    expect(byId.p1).toMatchObject({ file: "one.jpg", fileMaxBytes: 100 });
    expect(byId.p2.fileMaxBytes).toBe(100);
    expect("file" in byId.p2).toBe(false);
    expect("fileMaxBytes" in byId.f1).toBe(false);
  });

  test("a tombstone is handed over without its file, so native clears the asset", async () => {
    const { device, handed, sync, play } = await start();
    await addPhoto(device.db, "p1", "one.jpg", 10);
    await sync.syncNow();
    await play({ type: "sent", results: [saved("p1", 10)] });
    await device.db.runAsync("UPDATE photos SET deleted_at = 20, updated_at = 20 WHERE id = 'p1'");
    await sync.syncNow();
    const last = handed[handed.length - 1];
    expect(last).toMatchObject({ id: "p1", updatedAt: 20, fileMaxBytes: 100, sys: "s-p1-10" });
    expect("file" in last).toBe(false);
  });

  test("a file over the cap shows as fileError without changing the state, until the row is handed over again", async () => {
    const { device, sync, play } = await start();
    await addPhoto(device.db, "p1", "big.jpg", 10);
    await sync.syncNow();
    await play(
      { type: "error", reason: "file", table: "photos", id: "p1", message: "cloud-sync: photos file big.jpg is 101 bytes, over the 100 byte limit; it was not uploaded" },
      { type: "sent", results: [saved("p1", 10)] },
      { type: "didSync", pending: 0 },
    );
    expect(sync.getStatus()).toMatchObject({ state: "idle", pending: 0, fileError: expect.stringContaining("big.jpg") });
    await device.db.runAsync("UPDATE photos SET file = 'small.jpg', updated_at = 20 WHERE id = 'p1'");
    await sync.syncNow();
    expect(sync.getStatus().fileError).toBeUndefined();
  });

  test("local files no row names are pruned once synced, after the grace period", async () => {
    const { device, store, play, clock } = await start();
    store.put("kept.jpg");
    store.put("stray.jpg");
    await addPhoto(device.db, "p1", "kept.jpg", 10);
    const done: EngineEvent[] = [{ type: "sent", results: [saved("p1", 10)] }, { type: "didSync", fetched: true, pending: 0 }];
    await play(...done);
    expect(store.names()).toEqual(["kept.jpg", "stray.jpg"]);
    clock.now = DAY + 1;
    await play({ type: "didSync", pending: 0 });
    expect(store.names()).toEqual(["kept.jpg"]);
  });

  test("nothing is pruned while rows are still on their way up", async () => {
    const { device, store, play, clock } = await start();
    store.put("stray.jpg");
    await addPhoto(device.db, "p1", null, 10);
    clock.now = DAY + 1;
    await play({ type: "didSync", pending: 1 });
    expect(store.names()).toEqual(["stray.jpg"]);
  });

  /** The cloud's record of a photo, as fetched or as the server's side of a conflict; `carried` is the file on the record. */
  const cloudPhoto = (id: string, file: string | null, updatedAt: number, sys: string, carried?: string, deletedAt: number | null = null): SyncRecord => ({
    table: "photos",
    id,
    updatedAt,
    schemaVersion: FILE_CONFIG.schemaVersion,
    payload: payloadOf({ deleted_at: deletedAt, file, id, updated_at: updatedAt }),
    sys,
    ...(carried ? { file: carried } : {}),
  });
  const conflict = (server: SyncRecord) => ({ table: server.table, id: server.id, result: "conflict" as const, server });

  test("a row goes up again with its file when a device without the file saved it first (expo-cloud-sync#11)", async () => {
    const { device, handed, store, sync, play } = await start();
    for (const id of ["fetched", "conflict", "newer"]) {
      store.put(`${id}.jpg`);
      await addPhoto(device.db, id, `${id}.jpg`, 10);
    }
    await sync.syncNow();
    await play({ type: "sent", results: [saved("fetched", 10)] });
    handed.length = 0;

    // The other device's save, the same row without the file, is fetched before this device sends its own.
    await play({ type: "fetched", records: [cloudPhoto("fetched", "fetched.jpg", 10, "srv-fetched")] });
    // It lands first and this device's save is refused, with the same stamp or with a newer one.
    await play({
      type: "sent",
      results: [conflict(cloudPhoto("conflict", "conflict.jpg", 10, "srv-conflict")), conflict(cloudPhoto("newer", "newer.jpg", 20, "srv-newer"))],
    });

    expect(await dirty(device.db)).toEqual(["photos/conflict", "photos/fetched", "photos/newer"]);
    expect(handed.map(({ id, file, sys, updatedAt }) => ({ id, file, sys, updatedAt }))).toEqual([
      { id: "fetched", file: "fetched.jpg", sys: "srv-fetched", updatedAt: 10 },
      { id: "conflict", file: "conflict.jpg", sys: "srv-conflict", updatedAt: 10 },
      { id: "newer", file: "newer.jpg", sys: "srv-newer", updatedAt: 20 },
    ]);

    // Saved with the file: done.
    await play({ type: "sent", results: [saved("fetched", 10), saved("conflict", 10), saved("newer", 20)] }, { type: "didSync", pending: 0 });
    expect(await dirty(device.db)).toEqual([]);
    expect(sync.getStatus().state).toBe("idle");
  });

  test("a row is not sent again when the cloud has its file, or this device cannot give it", async () => {
    const { device, handed, store, sync, play } = await start();
    store.put("carried.jpg");
    store.put("big.jpg", "x".repeat(101));
    store.put("gone.jpg");
    await addPhoto(device.db, "carried", "carried.jpg", 10);
    await addPhoto(device.db, "absent", "absent.jpg", 10);
    await addPhoto(device.db, "big", "big.jpg", 10);
    await addPhoto(device.db, "gone", "gone.jpg", 10);
    await addPhoto(device.db, "none", null, 10);
    await device.db.runAsync("UPDATE photos SET deleted_at = 20, updated_at = 20 WHERE id = 'gone'");
    await sync.syncNow();
    const ids = ["carried", "absent", "big", "gone", "none"];
    await play({ type: "sent", results: ids.map((id) => saved(id, id === "gone" ? 20 : 10)) });
    handed.length = 0;

    await play({
      type: "fetched",
      records: [
        cloudPhoto("carried", "carried.jpg", 10, "srv-1", "carried.jpg"),
        // The file is not on this device, is over the cap, belongs to a deleted row, or there is none.
        cloudPhoto("absent", "absent.jpg", 10, "srv-2"),
        cloudPhoto("big", "big.jpg", 10, "srv-3"),
        cloudPhoto("gone", "gone.jpg", 20, "srv-4", undefined, 20),
        cloudPhoto("none", null, 10, "srv-5"),
      ],
    });
    expect(handed).toEqual([]);
    expect(await dirty(device.db)).toEqual([]);
  });

  test("delete synced copy deletes the zone, which holds the assets, and keeps local files", async () => {
    const { store, sync, wipes } = await start();
    store.put("one.jpg");
    await sync.signOut({ deleteCloudCopy: true });
    expect(wipes()).toBe(1);
    expect(store.names()).toEqual(["one.jpg"]);
  });
});
