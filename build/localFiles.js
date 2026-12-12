import { Directory, File, Paths, UploadType } from "expo-file-system";
import { isSyncFileName, newSyncFileName, SYNC_FILES_DIR } from "./files";
import { DEFAULT_FILE_MAX_BYTES } from "./install";
/** `<documents>/sync-files/`, created on first use. Native code writes fetched files here too (`ios/SyncFiles.swift`). */
function directory() {
    const dir = new Directory(Paths.document, SYNC_FILES_DIR);
    if (!dir.exists)
        dir.create({ intermediates: true, idempotent: true });
    return dir;
}
function fileFor(name) {
    if (!isSyncFileName(name))
        throw new Error(`cloud-sync: ${JSON.stringify(name)} is not a sync file name`);
    return new File(directory(), name);
}
/**
 * The `file://` URI of a row's file, for an `<Image>` source. The file may not be there yet: a row arrives before
 * its file on Android, and a file over the cap never arrives. Check with `new File(uri).exists` or show a
 * placeholder on the image's error.
 */
export const syncFileUri = (name) => fileFor(name).uri;
/**
 * Copies a file into `sync-files/` under a new unique name and returns the name, to store in the row's file
 * column. Write the row after this resolves. Rejects a file over `maxBytes` (pass the table's `fileMaxBytes` if it
 * sets one): the package does not resize, so downscale first. The source's extension is kept unless one is given.
 */
export async function saveSyncFile(sourceUri, options = {}) {
    const source = new File(sourceUri);
    if (!source.exists)
        throw new Error(`cloud-sync: no file at ${sourceUri}`);
    const maxBytes = options.maxBytes ?? DEFAULT_FILE_MAX_BYTES;
    if (source.size > maxBytes)
        throw new Error(`cloud-sync: the file is ${source.size} bytes, over the ${maxBytes} byte limit`);
    const name = newSyncFileName(options.extension ?? source.extension);
    await source.copy(fileFor(name));
    return name;
}
/** Android download errors read "response has status: 404", iOS "response has status 404" (expo-file-system 58). */
const statusOf = (error) => Number(/status:? (\d{3})/.exec(error instanceof Error ? error.message : String(error))?.[1]);
/** The `sync-files/` directory over expo-file-system, which streams uploads and downloads natively. */
export function localFileStore() {
    return {
        list: async () => directory()
            .list()
            // An unreadable time counts as new, so the file is never pruned for it.
            .flatMap((entry) => (entry instanceof File ? [{ name: entry.name, size: entry.size, modifiedAt: entry.lastModified ?? Date.now() }] : [])),
        async remove(name) {
            const file = new File(directory(), name);
            if (file.exists)
                file.delete();
        },
        async send(name, url, headers) {
            const { status, body } = await fileFor(name).upload(url, {
                httpMethod: "PUT",
                uploadType: UploadType.BINARY_CONTENT,
                mimeType: "application/octet-stream",
                headers,
                sessionType: "foreground",
            });
            return { status, body };
        },
        async receive(name, url, headers) {
            const target = fileFor(name);
            // Never a sync file name (leading dot), so a download cut short is not taken for the file; pruned like any stray file.
            const part = new File(directory(), `.${name}.part`);
            try {
                await File.downloadFileAsync(url, part, { headers, idempotent: true });
            }
            catch (error) {
                if (part.exists)
                    part.delete();
                const status = statusOf(error);
                if (!status)
                    throw error;
                return { status, body: "" };
            }
            await part.move(target, { overwrite: true });
            return { status: 200, body: "" };
        },
    };
}
