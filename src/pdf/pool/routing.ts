export interface RouteWorker { pages: Set<string> }

export function poolBudget(deviceMemory: number | undefined): number {
    if (!deviceMemory || !Number.isFinite(deviceMemory)) return 512 * 1024 * 1024;
    if (deviceMemory <= 2) return 256 * 1024 * 1024;
    if (deviceMemory <= 4) return 512 * 1024 * 1024;
    return 1024 * 1024 * 1024;
}
export function maximumWorkers(hardwareConcurrency: number | undefined): number {
    if (!hardwareConcurrency || !Number.isFinite(hardwareConcurrency)) return 1;
    return Math.max(1, Math.min(4, Math.floor(hardwareConcurrency / 2)));
}
export function recycleCeiling(budget: number, live: number): number {
    return Math.min(512 * 1024 * 1024, Math.max(256 * 1024 * 1024, budget / Math.max(1, live)));
}
// Past this a slot takes on no new document cost: no document it has not opened, and no first text read (a tagged book's
// whole structure tree, 380 MiB on the 820-page biology book) of one it has. Half the render role's 1 GiB cap leaves the
// other half for that one step: a slot that admits it at 512 MiB, growing ~20% at a time, ends near 971 at worst.
export const DRAIN_HEAP_BYTES = 512 * 1024 * 1024;
// A busy slot is replaced (a fresh worker opens its documents while it draws on, then it drains: Pool.replace) when its
// heap has grown this far past its measured baseline, and drains at once at HARD_DRAIN_BYTES. Relative, because the
// baseline is the floor any replacement pays again: a fixed 512 MiB drained every worker after ONE text request on a book
// whose structure tree alone is 560 MiB (a generated 300-page tagged book: 591 MiB once read), so find crawled a page per
// fresh worker. Past the baseline only page-sized steps are left: a drawing worker's baseline is its open (32 MiB on the
// biology book; its page caches grow ~1.5 MiB a page drawn, 80-115 MiB after a 50-page fling shared by three), so it is
// replaced after ~300 pages, the text worker's is its structure tree (412 MiB). Wasm overshoots a request by at most
// 96 MiB, so a slot stops by ~864 MiB and what it still holds in flight has ~160 MiB of the cap for a page's own step.
// The replacement starts at least REPLACE_ROOM_BYTES under the hard line, so the old worker can draw on while its
// replacement opens (and, for a text worker, reads the structure tree: 1.6 s): heaps grow in ~97 MiB steps, and with the
// line at baseline + 256 a 495 MiB text worker's replacement was due at 751, one step went past 768, and the only worker
// of the 1-worker profile drained with no successor (a 1.7 s gap in a steady scroll).
export const DRAIN_GROWTH_BYTES = 256 * 1024 * 1024;
export const HARD_DRAIN_BYTES = 768 * 1024 * 1024;
export const REPLACE_ROOM_BYTES = 128 * 1024 * 1024;
export function drainHeapBytes(baselineBytes: number): number {
    return Math.min(HARD_DRAIN_BYTES - REPLACE_ROOM_BYTES, Math.max(DRAIN_HEAP_BYTES, baselineBytes + DRAIN_GROWTH_BYTES));
}
// An idle slot over its share of the budget is retired only if a fresh worker would come back this much smaller: the
// rest is its documents' baseline, which the replacement pays again (measured, 820-page biology book at the 256 MiB
// budget: its only worker, 432 MiB of which 412 was baseline, retired at every idle moment, 11 workers for one find; at
// 1 GiB with four, 30 retire-and-respawns in the 20 s after opening). A drawing worker reaches it after ~90 pages drawn.
export const RECLAIM_MIN_BYTES = 128 * 1024 * 1024;
// Whether an idle worker may draw a page its home is busy with, loading it a second time. A page whose cost is not yet
// known is weighed as the heaviest of the document's pages seen so far (unknown when none is: a page's first job goes to
// the least busy worker, never waits for a home): a first page of a book over 32 MB was never taken, so one worker drew
// the whole first screen of the 190 MB biology book while the others sat idle.
export function canSteal(pageKey: string, footprint: number | undefined, workers: readonly RouteWorker[], budget: number): boolean {
    if (footprint === undefined) return true;
    const copies = workers.filter(worker => worker.pages.has(pageKey)).length;
    return footprint * (copies + 1) <= budget / 2;
}
