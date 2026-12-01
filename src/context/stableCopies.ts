import type { StableSnapshotCopy } from '../types/reading';
import { fingerprintSnapshot } from '../utils/snapshotFingerprint';

// A copy of a document's bytes that stays readable after its file changes or goes, kept in the origin's private file
// system (never the vault) so it is DISK-backed. An in-memory copy broke large books: Chrome holds at most 500 MiB of
// Blob memory per profile (measured, CfT 157, persistent and off-the-record alike), and every `slice()` a worker reads
// from a memory-backed Blob copies its bytes into that same budget until the slice is garbage-collected. A 425 MB
// textbook's copy left 75 MiB, four render workers opening it read ~80 MB each, and every read past the cap failed with
// NotReadableError (2 runs in 4 on a busy machine: "This page could not be drawn" right after opening); a book over
// 500 MB could not be read through its copy at all. Slices of a file-backed Blob copy nothing (4 workers x 3,000 reads of
// a 406 MiB private file: no failure), and writing it took 421 ms.
const COPIES_DIR = 'stable-snapshot-copies';
const LOCK_PREFIX = 'bme-stable-copies:';
const CHUNK_BYTES = 4 * 1024 * 1024;
// Only when no private file can be written (storage full, unavailable): a memory copy this small leaves the shared
// Blob budget room for every worker's slices; a larger document reads its snapshot directly instead.
const MEMORY_FALLBACK_MAX_BYTES = 32 * 1024 * 1024;

let own: Promise<{ dir: FileSystemDirectoryHandle }> | null = null;

function abortError(): DOMException { return new DOMException('Stable copy cancelled', 'AbortError'); }

/** Each page load writes into a folder of its own, held by a Web Lock for the page's life, so a sweep in another tab
 * removes only the folders of pages that are gone (a crash leaves its copies until then). */
function ownFolder(): Promise<{ dir: FileSystemDirectoryHandle }> {
    own ??= (async () => {
        const id = crypto.randomUUID();
        await new Promise<void>((resolve, reject) => {
            navigator.locks.request(LOCK_PREFIX + id, () => { resolve(); return new Promise<never>(() => {}); }).catch(reject);
        });
        const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(COPIES_DIR, { create: true });
        void sweepFolders(root, id).catch(() => {});
        const dir = await root.getDirectoryHandle(id, { create: true });
        // Closing the tab is how most pages end, and the sweep runs only when the app starts again: a closed tab left its
        // copies on disk until then (measured: the 820-page textbook's 181 MiB), for good if the app was not opened again.
        // The removal is started as the page goes; a crash still leaves its folder to the sweep.
        addEventListener('pagehide', event => { if (!event.persisted) void root.removeEntry(id, { recursive: true }).catch(() => {}); });
        return { dir };
    })();
    const pending = own;
    void pending.catch(() => { if (own === pending) own = null; });
    return pending;
}

async function sweepFolders(root: FileSystemDirectoryHandle, keep?: string): Promise<void> {
    const names: string[] = [];
    for await (const [name] of root.entries()) if (name !== keep) names.push(name);
    for (const name of names) {
        await navigator.locks.request(LOCK_PREFIX + name, { ifAvailable: true }, async lock => {
            if (lock) await root.removeEntry(name, { recursive: true }).catch(() => {});
        }).catch(() => {});
    }
}

/** Removes copies left by pages that closed without releasing them. Cheap when there are none. */
export async function sweepStableCopies(): Promise<void> {
    try {
        const root = await (await navigator.storage.getDirectory()).getDirectoryHandle(COPIES_DIR);
        await sweepFolders(root, (await own?.catch(() => null))?.dir.name);
    } catch { /* No folder yet, or no private storage: nothing to sweep. */ }
}

class SourceReadError extends Error {
    constructor(cause: unknown) { super('The file could not be read completely.', { cause }); this.name = 'SourceReadError'; }
}

/** Bytes to copy: a Blob, or bytes a worker transferred (never wrapped in a Blob first, which would be memory). */
export type StableSource = Blob | Uint8Array<ArrayBuffer>;
const sizeOf = (source: StableSource) => source instanceof Blob ? source.size : source.byteLength;

async function readChunk(source: StableSource, offset: number, signal: AbortSignal): Promise<ArrayBuffer | Uint8Array<ArrayBuffer>> {
    const end = Math.min(sizeOf(source), offset + CHUNK_BYTES);
    if (!(source instanceof Blob)) { signal.throwIfAborted(); return source.subarray(offset, end); }
    let bytes: ArrayBuffer;
    try { bytes = await source.slice(offset, end).arrayBuffer(); } catch (error) { throw new SourceReadError(error); }
    if (signal.aborted) throw abortError();
    if (bytes.byteLength !== end - offset) throw new SourceReadError(undefined);
    return bytes;
}

async function diskCopy(source: StableSource, type: string, signal: AbortSignal): Promise<StableSnapshotCopy> {
    const { dir } = await ownFolder();
    signal.throwIfAborted();
    const name = `${crypto.randomUUID()}.bin`;
    const handle = await dir.getFileHandle(name, { create: true });
    let released = false;
    const release = () => { if (!released) { released = true; void dir.removeEntry(name).catch(() => {}); } };
    try {
        const writable = await handle.createWritable();
        try {
            for (let offset = 0; offset < sizeOf(source); offset += CHUNK_BYTES) await writable.write(await readChunk(source, offset, signal));
            signal.throwIfAborted();
            await writable.close();
        } catch (error) { await writable.abort().catch(() => {}); throw error; }
        const file = await handle.getFile();
        if (file.size !== sizeOf(source)) throw new Error('The stored copy is incomplete.');
        signal.throwIfAborted();
        // A nameless Blob: the PDF worker envelope refuses a File, whose name would reach the contained engine.
        return { blob: file.slice(0, file.size, type), durable: true, release };
    } catch (error) { release(); throw error; }
}

async function memoryCopy(source: StableSource, type: string, signal: AbortSignal): Promise<StableSnapshotCopy> {
    let result = new Blob([], { type });
    for (let offset = 0; offset < sizeOf(source); offset += CHUNK_BYTES) result = new Blob([result, await readChunk(source, offset, signal)], { type });
    return { blob: result, durable: true, release() {} };
}

/** Copies `source` (a snapshot File, or bytes a worker made) to stable storage. Rejects with the read error when the
 * source itself cannot be read (its file changed): no stable bytes exist then, and the caller rechecks the file.
 * `durable` asks for bytes that outlive the file at any size: an annotated PDF's sources must, since its own save
 * replaces the file they came from, so without a private file even a large one is copied into memory as before. */
export async function makeStableCopy(source: StableSource, type: string, signal: AbortSignal, options?: { durable?: boolean }): Promise<StableSnapshotCopy> {
    signal.throwIfAborted();
    try { return await diskCopy(source, type, signal); }
    catch (error) {
        if (signal.aborted) throw abortError();
        if (error instanceof SourceReadError) throw error.cause ?? error;
    }
    if (options?.durable || sizeOf(source) <= MEMORY_FALLBACK_MAX_BYTES || !(source instanceof Blob)) {
        try { return await memoryCopy(source, type, signal); }
        catch (error) { throw error instanceof SourceReadError ? error.cause ?? error : error; }
    }
    return { blob: source.slice(0, source.size, type), durable: false, release() {} };
}

interface SharedCopy { readonly made: Promise<StableSnapshotCopy>; readonly controller: AbortController; refs: number }
const shared = new WeakMap<object, Map<string, SharedCopy>>();

/** One copy per file version, shared by everyone who asks for it and removed only when the last of them releases it.
 * The PDF pool keeps one document per (document, generation, role) and reads it through the Blob its FIRST opener gave:
 * Annotate's outer is Original's document, so with a copy each, Original's session closing (a save moves the
 * generation on) would remove the file that Annotate's outer, and a plain PDF's pristine cloned from it, still read.
 * `owner` is the file's handle and `version` its (lastModified, size), the identity the vault index trusts as well. A
 * copy that cannot outlive the file is not shared with a caller that needs one that does. */
export function sharedStableCopy(owner: object, version: string, source: StableSource, type: string, signal: AbortSignal,
    options?: { durable?: boolean; prove?: (signal: AbortSignal) => Promise<void> }): Promise<StableSnapshotCopy> {
    signal.throwIfAborted();
    let versions = shared.get(owner);
    if (!versions) shared.set(owner, versions = new Map());
    const key = `${version}\0${type}`, table = versions;
    let entry = table.get(key);
    if (!entry) {
        const controller = new AbortController();
        const made = (options?.prove ? options.prove(controller.signal) : Promise.resolve())
            .then(() => makeStableCopy(source, type, controller.signal, { durable: options?.durable }));
        const created: SharedCopy = { made, controller, refs: 0 };
        entry = created;
        table.set(key, created);
        void made.catch(() => { if (table.get(key) === created) table.delete(key); });
    }
    const current = entry;
    current.refs++;
    let settled = false;
    const drop = () => {
        if (--current.refs > 0) return;
        if (table.get(key) === current) table.delete(key);
        current.controller.abort();
        void current.made.then(copy => copy.release(), () => {});
    };
    return new Promise<StableSnapshotCopy>((resolve, reject) => {
        const abort = () => { if (settled) return; settled = true; drop(); reject(abortError()); };
        signal.addEventListener('abort', abort, { once: true });
        current.made.then(copy => {
            signal.removeEventListener('abort', abort);
            if (settled) return;
            settled = true;
            if (options?.durable && !copy.durable) {
                // The shared copy reads the file itself (no private storage): this caller gets bytes of its own.
                drop();
                (options.prove ? options.prove(signal) : Promise.resolve())
                    .then(() => makeStableCopy(source, type, signal, { durable: true })).then(resolve, reject);
                return;
            }
            let released = false;
            resolve({ blob: copy.blob, durable: copy.durable, release() { if (!released) { released = true; drop(); } } });
        }, error => {
            signal.removeEventListener('abort', abort);
            if (settled) return;
            settled = true; drop(); reject(error);
        });
    });
}

const byContent = {};

const hex = (digest: ArrayBuffer) => Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');

/** A durable copy of bytes a worker made (an annotated PDF's pristine), shared by everyone holding the same content:
 * two acquisitions of one generation open the same pool document, which reads the first one's copy. `sha256` is the
 * hash the bytes are claimed to have, proved before the copy is made, so no copy under it holds anything else: here the
 * bytes are in memory and the browser's own digest takes 0.1 s, where a caller proving the copy afterwards read it back
 * through JavaScript's (3.6 s for the original inside an annotated 190 MB textbook, on every Annotate). */
export function stableCopyOfContent(sha256: string, source: StableSource, type: string, signal: AbortSignal): Promise<StableSnapshotCopy> {
    const prove = async (proofSignal: AbortSignal) => {
        const actual = source instanceof Blob ? await fingerprintSnapshot(source, proofSignal) : hex(await crypto.subtle.digest('SHA-256', source));
        proofSignal.throwIfAborted();
        if (actual !== sha256) throw new Error('The copied bytes do not match their fingerprint.');
    };
    return sharedStableCopy(byContent, sha256, source, type, signal, { durable: true, prove });
}
