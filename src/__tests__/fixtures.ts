import { Database } from "bun:sqlite";
import type { SQLiteDatabase } from "expo-sqlite";

import { runCycle } from "../cycle";
import { deleteMeta, installSyncWith } from "../install";
import { memoryTransport, type MemoryCloud } from "../testing/memoryTransport";
import { openTestDatabase } from "../testing/testDatabase";
import type { SyncConfig } from "../types";

export const SCHEMA = `
  PRAGMA foreign_keys = ON;
  CREATE TABLE settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
  CREATE TABLE folders (id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER);
  CREATE TABLE notes (
    id TEXT PRIMARY KEY NOT NULL,
    folder_id TEXT NOT NULL REFERENCES folders (id),
    body TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER
  );
  CREATE TABLE photos (id TEXT PRIMARY KEY NOT NULL, file TEXT, updated_at INTEGER NOT NULL, deleted_at INTEGER);
`;

export const CONFIG: SyncConfig = {
  app: "test",
  schemaVersion: 1,
  tables: [{ name: "settings", key: "key", tombstone: null, excludeKeys: ["pro"] }, { name: "folders" }, { name: "notes" }],
};

/** `CONFIG` plus a table whose rows carry a file. */
export const FILE_CONFIG: SyncConfig = { ...CONFIG, tables: [...CONFIG.tables, { name: "photos", fileColumn: "file", fileMaxBytes: 100 }] };

type Call = (url: string, init?: RequestInit) => Promise<Response>;

/** A device's `sync-files/` directory in memory: a file is its content as a string. `fetch` serves the two HTTP calls. */
export function fakeFileStore(fetch: Call = async () => new Response(null, { status: 500 })) {
  const store = {
    files: new Map<string, { content: string; modifiedAt: number }>(),
    clock: 0,
    /** The next downloads throw (the network dropped), this many times. */
    failReceives: 0,
    sent: [] as string[],
    received: [] as string[],
    put(name: string, content = name) {
      store.files.set(name, { content, modifiedAt: store.clock });
    },
    names: () => [...store.files.keys()].sort(),
    list: async () => [...store.files].map(([name, file]) => ({ name, size: file.content.length, modifiedAt: file.modifiedAt })),
    remove: async (name: string) => void store.files.delete(name),
    async send(name: string, url: string, headers: Record<string, string>) {
      store.sent.push(name);
      const response = await fetch(url, { method: "PUT", headers, body: store.files.get(name)!.content });
      return { status: response.status, body: await response.text() };
    },
    async receive(name: string, url: string, headers: Record<string, string>) {
      store.received.push(name);
      if (store.failReceives > 0) {
        store.failReceives--;
        throw new Error("network down");
      }
      const response = await fetch(url, { headers });
      const body = await response.text();
      if (!response.ok) return { status: response.status, body };
      store.put(name, body);
      return { status: response.status, body: "" };
    },
  };
  return store;
}

export type FakeFileStore = ReturnType<typeof fakeFileStore>;

export const addPhoto = (db: SQLiteDatabase, id: string, file: string | null, at: number) =>
  db.runAsync("INSERT INTO photos (id, file, updated_at) VALUES (?, ?, ?)", id, file, at);

/**
 * A device on a new database. Unless `fresh`, it is treated as one whose first download already finished
 * (most tests are about devices that have synced before); `fresh` keeps the new-install state (`decide`).
 */
export async function openDevice(deviceId = "device-a", config = CONFIG, { fresh = false } = {}) {
  const file = new Database(":memory:");
  const db = openTestDatabase(file);
  await db.execAsync(SCHEMA);
  await installSyncWith(db, config, deviceId);
  if (!fresh) await deleteMeta(db, "fresh");
  return { db, file, deviceId };
}

export type Device = Awaited<ReturnType<typeof openDevice>>;

export const dirty = async (db: SQLiteDatabase) =>
  (await db.getAllAsync<{ table_name: string; row_id: string }>("SELECT table_name, row_id FROM _sync_changes ORDER BY table_name, row_id")).map(
    (row) => `${row.table_name}/${row.row_id}`,
  );

export const addFolder = (db: SQLiteDatabase, id: string, name: string, at: number) =>
  db.runAsync("INSERT INTO folders (id, name, updated_at) VALUES (?, ?, ?)", id, name, at);

export const addNote = (db: SQLiteDatabase, id: string, body: string, at: number, folder = "f1") =>
  db.runAsync("INSERT INTO notes (id, folder_id, body, updated_at) VALUES (?, ?, ?, ?)", id, folder, body, at);

export const editNote = (db: SQLiteDatabase, id: string, body: string, at: number) =>
  db.runAsync("UPDATE notes SET body = ?, updated_at = ? WHERE id = ?", body, at, id);

export const note = (db: SQLiteDatabase, id: string) =>
  db.getFirstAsync<{ id: string; body: string; updated_at: number; deleted_at: number | null }>("SELECT * FROM notes WHERE id = ?", id);

export const sync = (device: Device, cloud: MemoryCloud, options?: Parameters<typeof runCycle>[3], config = CONFIG) =>
  runCycle(device.db, config, memoryTransport(cloud), options);
