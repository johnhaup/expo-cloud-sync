import { NativeModule } from "expo";
import type { DriveAuth } from "./drive/driveApi";
import type { Account, EngineEvent, EngineRecord, SyncEngine } from "./types";
declare class CloudSyncNative extends NativeModule<{
    onEngineEvent: (event: EngineEvent) => void;
}> {
    /** This install's id, kept where no backup reaches. */
    deviceIdAsync(): Promise<string>;
    accountAsync(): Promise<Account>;
    startAsync(state: string | null, pending: EngineRecord[]): Promise<void>;
    enqueueAsync(records: EngineRecord[]): Promise<void>;
    syncAsync(): Promise<void>;
    stopAsync(): Promise<void>;
    wipeAsync(): Promise<void>;
    authorizeAsync(interactive: boolean): Promise<string | null>;
    clearTokenAsync(token: string): Promise<void>;
    revokeAccessAsync(email: string): Promise<void>;
}
/** Loaded on first use, so importing the package does not need the native module (tests, web). */
export declare const cloudSyncNative: () => CloudSyncNative;
export declare const getDeviceIdAsync: () => Promise<string>;
/** iOS: CKSyncEngine in the module's native code. */
export declare function nativeSyncEngine(): SyncEngine;
/** Android: AuthorizationClient (drive.appdata) in the module's native code. */
export declare function nativeGoogleAuth(): DriveAuth;
export {};
