import { Sha256 } from './sha256';

// Worker-local immutable payloads, never PDFRefs or mutable document graphs.
// Idle expiry also covers hidden panes; a failed build is never cached.
const LIMIT = 128 * 1024 * 1024;
const IDLE_MS = 30_000;
const cache = new Map<string, Uint8Array>();
const inFlight = new Map<string, Promise<Uint8Array>>();
let size = 0;
let idle: ReturnType<typeof setTimeout> | undefined;
function touch(): void {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => { cache.clear(); size = 0; idle = undefined; }, IDLE_MS);
}
/** `beat` tells a worker's watchdog the hash is still going: yielding alone says nothing to it. `fill` hashes the bytes
 * as if `[start, end)` held `value`, without copying them: the write mark's check zeroed a copy of the whole file to
 * hash it (265 MiB more for an annotated 190 MB textbook). */
export async function artifactHash(bytes: Uint8Array, beat?: () => void, fill?: { start: number; end: number; value: number }): Promise<string> {
    const hash = new Sha256(), step = 1024 * 1024;
    const turn = () => new Promise<void>(resolve => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => { channel.port1.close(); channel.port2.close(); resolve(); };
        channel.port2.postMessage(null);
    });
    const feed = async (from: number, to: number) => {
        for (let at = from; at < to; at += step) {
            hash.update(bytes.subarray(at, Math.min(at + step, to)));
            beat?.();
            if (at + step < bytes.length) await turn();
        }
    };
    if (!fill) await feed(0, bytes.length);
    else {
        await feed(0, fill.start);
        hash.update(new Uint8Array(fill.end - fill.start).fill(fill.value));
        await feed(fill.end, bytes.length);
    }
    return hash.digest();
}
export async function immutableArtifact(key: string, create: () => Promise<Uint8Array> | Uint8Array): Promise<Uint8Array> {
    touch();
    const hit = cache.get(key);
    if (hit) { cache.delete(key); cache.set(key, hit); return hit; }
    const existing = inFlight.get(key);
    if (existing) return existing;
    const task = Promise.resolve().then(create).then(bytes => {
        if (bytes.length <= LIMIT) {
            while (size + bytes.length > LIMIT && cache.size) {
                const oldest = cache.keys().next().value!;
                size -= cache.get(oldest)!.length;
                cache.delete(oldest);
            }
            cache.set(key, bytes);
            size += bytes.length;
            touch();
        }
        return bytes;
    }).finally(() => { if (inFlight.get(key) === task) inFlight.delete(key); });
    inFlight.set(key, task);
    return task;
}
