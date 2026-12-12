/** Google Drive v3 REST over `fetch`, limited to the app's hidden appDataFolder (scope drive.appdata). */
const API = "https://www.googleapis.com/drive/v3";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3";
const RETRIES = 3;
const BACKOFF_MS = 1_000;
export class DriveError extends Error {
    kind;
    constructor(kind, message) {
        super(message);
        this.kind = kind;
        this.name = "DriveError";
    }
}
const RATE_LIMITS = new Set(["userRateLimitExceeded", "rateLimitExceeded", "sharingRateLimitExceeded"]);
function failure(status, text, what) {
    let reason = "";
    try {
        const body = JSON.parse(text);
        reason = body.error?.errors?.[0]?.reason ?? body.error?.message ?? "";
    }
    catch {
        // Not JSON: the status says enough.
    }
    const kind = status === 401
        ? "unauthorized"
        : status === 403 && (reason === "storageQuotaExceeded" || reason === "quotaExceeded")
            ? "quota"
            : status === 429 || status >= 500 || (status === 403 && RATE_LIMITS.has(reason))
                ? "retry"
                : status === 404
                    ? "notFound"
                    : "other";
    return new DriveError(kind, `cloud-sync: Drive ${what} failed: ${status}${reason ? ` ${reason}` : ""}`);
}
export function driveApi({ auth, fetch: fetchFn = (url, init) => fetch(url, init), sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
    let token = null;
    /**
     * One call. A 401 clears the token, fetches a fresh one silently and tries once more; rate limits and 5xx are
     * retried with backoff (1 s, 2 s, 4 s). Throws a `DriveError` for anything else or when retries run out.
     */
    async function call(what, run, retries = RETRIES) {
        let refreshed = false;
        for (let attempt = 0;;) {
            token ??= await auth.token(false);
            if (!token)
                throw new DriveError("unauthorized", "cloud-sync: not signed in to Google");
            const outcome = await run({ Authorization: `Bearer ${token}` });
            if (outcome.status >= 200 && outcome.status < 300)
                return outcome.value;
            const error = failure(outcome.status, await outcome.text().catch(() => ""), what);
            if (error.kind === "unauthorized" && !refreshed) {
                refreshed = true;
                await auth.clearToken(token);
                token = null;
                continue;
            }
            if (error.kind === "unauthorized")
                token = null;
            if (error.kind !== "retry" || attempt >= retries)
                throw error;
            await sleep(BACKOFF_MS * 2 ** attempt++);
        }
    }
    const send = (what, url, init = {}, retries = RETRIES) => call(what, async (authorization) => {
        const response = await fetchFn(url, { ...init, headers: { ...init.headers, ...authorization } });
        return { status: response.status, value: response, text: () => response.text() };
    }, retries);
    /** The same token handling and retries for a call that streams a file instead of going through `fetch`. */
    const sendFile = (what, url, file, headers, retries = RETRIES) => call(what, async (authorization) => {
        const { status, body } = await file(url, { ...headers, ...authorization });
        return { status, value: body, text: async () => body };
    }, retries);
    const json = async (response) => (await response.json());
    /**
     * Creates (no `id`) or replaces a file with a resumable upload (multipart stops at 5 MB). `put` sends the
     * content to the session URL. A session that fails or expires is started over, as a whole, up to the retry count.
     */
    async function resumable(name, contentType, put, id) {
        const fields = encodeURIComponent("id,name,version,modifiedTime");
        const url = id
            ? `${UPLOAD}/files/${encodeURIComponent(id)}?uploadType=resumable&fields=${fields}`
            : `${UPLOAD}/files?uploadType=resumable&fields=${fields}`;
        for (let attempt = 0;; attempt++) {
            const session = await send("upload", url, {
                method: id ? "PATCH" : "POST",
                headers: { "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Type": contentType },
                body: JSON.stringify(id ? {} : { name, parents: ["appDataFolder"] }),
            });
            const location = session.headers.get("Location");
            if (!location)
                throw new DriveError("other", "cloud-sync: Drive upload failed: no session URL");
            try {
                return await put(location);
            }
            catch (error) {
                // The session URL itself answers 404 once it expires: start a new session, never treat it as a missing file.
                const restart = error instanceof DriveError && (error.kind === "retry" || error.kind === "notFound");
                if (!restart || attempt >= RETRIES)
                    throw error instanceof DriveError && error.kind === "notFound" ? new DriveError("retry", error.message) : error;
                await sleep(BACKOFF_MS * 2 ** attempt);
            }
        }
    }
    return {
        /** Asks for a token (and consent when `interactive`); null when the user has not granted drive.appdata. */
        async authorize(interactive) {
            token = await auth.token(interactive);
            return token;
        },
        /** Forgets the token held here (sign out). */
        forget() {
            token = null;
        },
        /** Every file in appDataFolder, all pages. */
        async list() {
            const files = [];
            let pageToken;
            do {
                const url = `${API}/files?spaces=appDataFolder&pageSize=1000&fields=${encodeURIComponent("nextPageToken,files(id,name,version,modifiedTime)")}` +
                    (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
                const page = await json(await send("list", url));
                files.push(...(page.files ?? []));
                pageToken = page.nextPageToken;
            } while (pageToken);
            return files;
        },
        async download(id) {
            return (await send("download", `${API}/files/${encodeURIComponent(id)}?alt=media`)).text();
        },
        /** Creates (no `id`) or replaces a JSON file. */
        upload: (name, body, id) => resumable(name, "application/json", async (location) => json(await send("upload", location, { method: "PUT", headers: { "Content-Type": "application/json" }, body }, 0)), id),
        /** Creates a file from a local one, streamed by `put`. */
        uploadFile: (name, put) => resumable(name, "application/octet-stream", async (location) => JSON.parse(await sendFile("upload", location, put, { "Content-Type": "application/octet-stream" }, 0))),
        /** Streams a file's content into a local file through `get`. */
        async downloadFile(id, get) {
            await sendFile("download", `${API}/files/${encodeURIComponent(id)}?alt=media`, get, {});
        },
        /** Deletes a file; one already gone counts as deleted. */
        async remove(id) {
            try {
                await send("delete", `${API}/files/${encodeURIComponent(id)}`, { method: "DELETE" });
            }
            catch (error) {
                if (!(error instanceof DriveError && error.kind === "notFound"))
                    throw error;
            }
        },
        /** The signed-in user: `permissionId` is stable per account, `emailAddress` labels it. Works with drive.appdata. */
        async about() {
            const url = `${API}/about?fields=${encodeURIComponent("user(permissionId,emailAddress)")}`;
            return (await json(await send("about", url))).user;
        },
    };
}
