export interface RouteWorker { id: number; inFlight: number; heapBytes: number; retiring: boolean; pages: Set<string> }

export function homeWorker<T extends RouteWorker>(workers: readonly T[], docKey: string, page: number): T | undefined {
    let best: T | undefined, score = -1;
    for (const worker of workers) {
        if (worker.retiring) continue;
        let h = 2166136261;
        const key = `${docKey}\0${page}\0${worker.id}`;
        for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
        const value = h >>> 0;
        if (!best || value > score) { best = worker; score = value; }
    }
    return best;
}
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
// A busy slot drains (takes no new work, retired once idle) when its heap has grown this far past its measured baseline,
// never past HARD_DRAIN_BYTES. Relative, because the baseline is the floor any replacement pays again: a fixed 512 MiB
// drained every worker after ONE text request on a book whose structure tree alone is 560 MiB (a generated 300-page
// tagged book: 591 MiB once read), so find crawled a page per fresh worker. Past the baseline only page-sized steps are
// left (the document costs are paid): wasm overshoots a request by at most 96 MiB, so a slot drains by ~864 MiB and
// what it still holds in flight has ~160 MiB of the cap for a page's own step.
export const DRAIN_GROWTH_BYTES = 256 * 1024 * 1024;
export const HARD_DRAIN_BYTES = 768 * 1024 * 1024;
export function drainHeapBytes(baselineBytes: number): number {
    return Math.min(HARD_DRAIN_BYTES, Math.max(DRAIN_HEAP_BYTES, baselineBytes + DRAIN_GROWTH_BYTES));
}
// An idle slot over its share of the budget is retired only if a fresh worker would come back this much smaller: the
// rest is its documents' baseline, which the replacement pays again at the next page asked (measured, 820-page biology
// book at the 256 MiB budget: its only worker, 432 MiB of which 412 was baseline, retired at every idle moment, 11
// workers for one find; at 1 GiB with four, 30 retire-and-respawns in the 20 s after opening).
export const RECLAIM_MIN_BYTES = 128 * 1024 * 1024;
export function canSteal(pageKey: string, footprint: number | undefined, sourceBytes: number,
    workers: readonly RouteWorker[], budget: number): boolean {
    const copies = workers.filter(worker => worker.pages.has(pageKey)).length;
    if (footprint === undefined) return sourceBytes < 32 * 1024 * 1024;
    return footprint * (copies + 1) <= budget / 2;
}
