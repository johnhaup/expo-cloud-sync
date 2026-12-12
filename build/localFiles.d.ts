import type { FileStore } from "./types";
/**
 * The `file://` URI of a row's file, for an `<Image>` source. The file may not be there yet: a row arrives before
 * its file on Android, and a file over the cap never arrives. Check with `new File(uri).exists` or show a
 * placeholder on the image's error.
 */
export declare const syncFileUri: (name: string) => string;
/**
 * Copies a file into `sync-files/` under a new unique name and returns the name, to store in the row's file
 * column. Write the row after this resolves. Rejects a file over `maxBytes` (pass the table's `fileMaxBytes` if it
 * sets one): the package does not resize, so downscale first. The source's extension is kept unless one is given.
 */
export declare function saveSyncFile(sourceUri: string, options?: {
    extension?: string;
    maxBytes?: number;
}): Promise<string>;
/** The `sync-files/` directory over expo-file-system, which streams uploads and downloads natively. */
export declare function localFileStore(): FileStore;
