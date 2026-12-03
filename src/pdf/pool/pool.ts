import { createWorkerClient } from '../../platform/workers/client';
import { isCancellation, WorkerHostError, type ContainedPort, type Priority, type WorkerClient } from '../../platform/workers/envelope';
import { PdfEngineError } from '../engine/types';
import type { DocInfo } from '../engine/types';
import type { PageGeometry } from '../../platform/types';
import { PDF_CONCURRENT_OPS, PDF_ENGINE_PROTOCOL, PDF_ENGINE_ROLE_VERSION, pdfDocKey, parsePdfDocKey } from '../worker/protocol';
import type { EngineInitArgs, PageTileArgs, PageTileResult, PdfArgs, PdfDocKey, PdfEngineOp, PdfResult, PdfWorkerStats } from '../worker/protocol';
import type { RenderToken } from '../../platform/render/types';
import type { WriterOperations } from '../writing/protocol';
import { validatePdfWriterReply } from '../writing/validateReply';
import { verifyPdfWriterOutput } from '../writing/verifyOutput';
import { hashNotebookOutput, notebookOutputSpec, verifyNotebookGeometry } from '../writing/verifyNotebookOutput';
import type { PdfDocumentOp, PdfOpenOptions, PdfPageBitmapOptions, PdfPool, PdfPoolDocument, PdfRequestOptions, PdfWriterSession, WithoutDocKey } from './types';
import type { PdfPoolOptions } from './broker.types';
import { TileCredits } from './credits';
import { pdfTileArrivalCount, subscribePdfTileArrivals } from './arrivalWindow';
import { beginPdfPageWork, failPdfPage, clearPdfPageFailure, releasePdfPageStatus } from './pageStatus';
import { canSteal, DRAIN_HEAP_BYTES, drainHeapBytes, HARD_DRAIN_BYTES, maximumWorkers, poolBudget, RECLAIM_MIN_BYTES, recycleCeiling } from './routing';
import { renderPdfPageBitmap } from './bitmap';
import { createPdfReplyValidators } from './validation';
import { validatePdfEngineInit, validatePdfWorkerStats, validatePdfProbe, validatePdfInkInspection, validatePdfInkMedia, validatePdfLegacyInspection } from './validateControl';
import { planEmphasisProbeGeometry } from '../emphasis/profile';
import { PDF_FONT_CATALOGUE } from '../fonts/catalogue';
import type { PdfFontId } from '../fonts/catalogue';
import { pdfFontCache } from '../fonts/cache';
import { notePdfFontProvided, releasePdfFontProfile } from '../fonts/profiles';
import { setPdfPageRegions, observePdfPageTile, releasePdfPageQuality, needsPdfPageRegions } from '../quality/store';
import type { PdfiumJbig2Regions } from '../engine/pdfium/imageRegions.types';
import { record, integer, boolean, invalidPdfReply } from './validationCommon';
import { rebuildPdfTextReply } from '../text/rebuildReply';
import type { PdfTextDetail } from '../worker/protocol';
import { reportWorkerMemory, releaseWorkerMemory } from '../../platform/render/workerMemory';
import { auditCount, auditScene } from '../../platform/render/renderAudit';
import { PDF_FRAME_WORKERS } from '../contained/protocol';

const validators = createPdfReplyValidators();
const workerOwners = new WeakMap<WorkerClient, BootstrapPort>();
const workerExtraBytes = new WeakMap<WorkerClient, number>();
const metadataPermits = new WeakMap<WorkerClient, number>();
const metadataOps = new Set<PdfEngineOp>(['doc.inspectInk', 'doc.inspectLegacyInk', 'doc.inspectNotebook', 'doc.inkMedia']);
function reportMemory(client: WorkerClient, bytes: number): void {
    const owner = workerOwners.get(client);
    if (owner) reportWorkerMemory(owner, bytes + (workerExtraBytes.get(client) ?? 0));
}

type Doc = { key: PdfDocKey; source: 'outer' | 'original'; blob: Blob; password?: string; refs: number; controller: AbortController;
    info?: DocInfo; signature?: string; opening?: Promise<DocInfo>; geometry: Map<number, Readonly<PageGeometry>>;
    pending: Set<Promise<unknown>>; leases: Set<Lease>; closing: boolean; fonts: Set<PdfFontId>; regionsReady: Set<number>;
    rasterFailures: Set<number>; rasterEpoch: number; drawn: boolean; textSlot?: Slot; textPage: number; homes: Map<number, { slot: Slot; at: number }>;
    footprint: number };
type Slot = { id: number; client: WorkerClient; generation: number; opens: Map<string, Promise<DocInfo>>;
    openRequests: Map<string, { request: Promise<unknown>; priority: Priority }>;
    pages: Set<string>; inFlight: number; heapBytes: number; baselineBytes: number; retiring: boolean; draining: boolean; idleAt: number; warmUntil: number;
    fonts: Map<PdfFontId, Promise<void>>; needed: Map<PdfDocKey, PdfFontId[]>; fontEpoch: number; read: Set<PdfDocKey>; wantedAt: number;
    spawnedAt: number; tiles: number; ready: Set<PdfDocKey>; warming: Map<PdfDocKey, Promise<unknown>>; replacement?: Slot; replaces?: Slot };
type Job = { doc: Doc; lease?: Lease; op: PdfEngineOp; args: Record<string, unknown>; priority: Priority; signal: AbortSignal;
    asked: number; timeoutMs?: number; deadline?: number; controller: AbortController; resolve: (value: unknown) => void; reject: (error: unknown) => void;
    abort: () => void; timer?: ReturnType<typeof setTimeout>; posted?: Promise<unknown>; slot?: Slot;
    attempt?: { controller: AbortController; preempted: boolean }; attempts: number; sourceRetries: number; preemptions: number; settled: boolean; rasterEpoch: number; progress?: { finish(): void } };
const abortError = () => new DOMException('PDF request cancelled', 'AbortError');
const deadlineError = () => new DOMException('PDF request deadline expired', 'TimeoutError');
const pageKey = (key: string, page: number) => `${key}\0${page}`;
function sameGeometry(a: Readonly<PageGeometry>, b: Readonly<PageGeometry>): boolean {
    return !!a && !!b && a.index === b.index && a.width === b.width && a.height === b.height &&
        a.rotate === b.rotate && a.userUnit === b.userUnit && Array.isArray(a.toUserSpace) && Array.isArray(b.toUserSpace) &&
        a.toUserSpace.length === 6 && b.toUserSpace.length === 6 &&
        [0, 1, 2, 3, 4, 5].every(index => Number.isFinite(a.toUserSpace[index]) && a.toUserSpace[index] === b.toUserSpace[index]);
}
let poolSerial = 0;
const WARM_HOLD_MS = 5 * 60_000;
// A preempted job waits for its worker to have had no wanted work (priority 0 or 1) for this long, doubling with each
// preemption up to 16x. Redispatched at once, it took the worker's free moment between two pages of a whole-book find and
// was preempted by the next ~70 ms later (820-page biology book: page 5's emphasis probe sent 62 times in one find; with
// one worker, 808 cancels and 568 tile requests where 47 do).
const PREEMPTED_QUIET_MS = 250;
// How long a page stays with the worker that last drew it (see Pool.home).
const HOME_MS = 2_000;
// A drawing worker that has said nothing this long with work sent to it is stuck in one native call: it answers every tile step
// (its page's first touch is 4-5 ms of the 820-page biology book, ~200 ms on a machine so loaded a worker took 29 s to start), and
// the host's watchdog only kills it after 20 s of silence. Meanwhile it takes no new drawing while another worker can, and the
// tiles a person waits for move to one (see Pool.moveOffStalled).
const STALL_MS = 1_000;
// The least the drawing workers may hold beside the text workers (see Pool.drawingBudget): one drawing worker and its page
// caches, which on the 820-page biology book start at 32 MiB with the open and grow ~1.3 MiB a page it draws (80 MiB
// each after a 50-page swipe shared by three; one drawing alone through a 40 s scroll went from 239 to 495 MiB).
const MIN_DRAWING_BYTES = 192 * 1024 * 1024;
// No worker is shed for memory until wanted work has paused this long; one shed while its document was wanted this
// recently is replaced at once (see Pool.maintain).
const REST_MS = 1_000, ACTIVE_MS = 5_000;
// Text and structure work, and the side work of a document: its text worker's (see Pool.textSlot).
const TEXT_OPS = new Set<PdfEngineOp>(['page.text', 'page.emphasisProbe', 'page.links', 'doc.outline', 'doc.attachment',
    'doc.inspectInk', 'doc.inspectLegacyInk', 'doc.inspectNotebook', 'doc.inkMedia', 'doc.fingerprint']);

type BootstrapPort = ContainedPort & { readonly engine: EngineInitArgs; compiled(): Promise<void> };

function pdfClient(options: PdfPoolOptions, name: string, role: 'render' | 'writer', id: number, onHeap?: (bytes: number, baselineBytes: number, settledDocs: readonly string[]) => void): WorkerClient {
    let port: BootstrapPort | null = null;
    let bootstrap: WorkerClient | undefined;
    let provision: { generation: number; promise: Promise<void> } | undefined;
    const client = createWorkerClient({ name, protocol: PDF_ENGINE_PROTOCOL,
        spawn: async () => {
            const spawned = await options.broker.spawn(role, id);
            const candidate = spawned as Partial<BootstrapPort>;
            if (!candidate.engine || typeof candidate.compiled !== 'function' || candidate.engine.role !== role ||
                candidate.engine.protocol !== PDF_ENGINE_PROTOCOL || candidate.engine.roleVersion !== PDF_ENGINE_ROLE_VERSION) {
                spawned.terminate();
                throw new PdfEngineError('EngineBroken', 'The contained PDF engine could not initialise');
            }
            port = spawned as BootstrapPort;
            const owner = port;
            const terminate = owner.terminate.bind(owner);
            owner.terminate = () => { releaseWorkerMemory(owner); terminate(); };
            workerOwners.set(client, owner); workerExtraBytes.delete(client);
            return port;
        },
        onStart: async initializing => {
            bootstrap = initializing;
            try {
                const current = port;
                if (!current) throw new PdfEngineError('EngineBroken', 'The contained PDF engine could not initialise');
                const value = await initializing.request<unknown>('engine.init', current.engine,
                    { priority: 0, cpu: 'light', deadlineMs: 10_000, terminateOnDeadline: true });
                const info = validatePdfEngineInit(value, current.engine);
                reportMemory(client, info.heapBytes);
                await current.compiled();
            } finally { if (bootstrap === initializing) bootstrap = undefined; }
        },
        absoluteMs: role === 'writer' ? 120_000 : 60_000,
        silenceMs: { 0: 20_000, 1: 20_000, 2: 60_000, 3: 60_000 },
        restartPolicy: role === 'writer' ? { delaysMs: [0], maxFailures: 1, windowMs: 60_000 } :
            { delaysMs: [0, 250, 1000, 5000], maxFailures: 4, windowMs: 60_000 },
        events: role === 'render' ? ['font.needed', 'font.profile', 'page.geometry', 'dying', 'worker.memory', 'code.needed'] : ['worker.memory', 'code.needed'],
        serial: { besides: PDF_CONCURRENT_OPS },
    });
    client.on('code.needed', value => {
        try {
            const request = record(value, ['id']);
            if (request.id !== 'metadata' || role === 'render' && metadataPermits.get(client) !== client.generation) invalidPdfReply();
            const generation = client.generation;
            if (provision?.generation === generation) return;
            const promise = (async () => {
                const asset = await import('virtual:pdf-engine-metadata');
                if (client.generation !== generation || client.state === 'disposed') return;
                if (typeof asset.source !== 'string' || !asset.source.length || asset.source.length > 8 * 1024 * 1024 ||
                    typeof asset.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(asset.sha256)) invalidPdfReply();
                const endpoint = bootstrap ?? client;
                const result = await endpoint.request('code.provide', { id: 'metadata', source: asset.source, sha256: asset.sha256 },
                    { priority: 0, cpu: 'light', deadlineMs: 60_000 });
                record(result, []);
            })();
            provision = { generation, promise };
            void promise.catch(() => { if (client.generation === generation && client.state !== 'disposed') void client.recycle('PDF metadata delivery failed').catch(() => {}); });
        } catch { void client.recycle('Invalid PDF metadata request').catch(() => {}); }
    });
    client.on('worker.memory', value => {
        try {
            const data = record(value, ['heapBytes', 'fontBytes', 'blockCacheBytes', 'textBytes', 'ownedBytes', 'baselineBytes', 'settledDocs']);
            const heap = integer(data.heapBytes, 0, role === 'writer' ? 3.5 * 1024 ** 3 : 1024 ** 3);
            const baseline = data.baselineBytes === undefined ? 0 : integer(data.baselineBytes, 0, heap);
            const settled = data.settledDocs ?? [];
            if (!Array.isArray(settled) || settled.length > 1024 || settled.some(key => typeof key !== 'string')) invalidPdfReply();
            const extra = integer(data.fontBytes, 0, 64 * 1024 ** 2) + integer(data.blockCacheBytes, 0, Number.MAX_SAFE_INTEGER) +
                integer(data.textBytes, 0, 512 * 1024 ** 2);
            if (integer(data.ownedBytes, 0, Number.MAX_SAFE_INTEGER) !== heap + extra) invalidPdfReply();
            workerExtraBytes.set(client, extra); reportMemory(client, heap); onHeap?.(heap, baseline, settled as string[]);
        } catch { void client.recycle('Invalid PDF worker memory report').catch(() => {}); }
    });
    return client;
}

function validInfo(value: unknown): value is DocInfo {
    if (!value || typeof value !== 'object') return false;
    const info = value as DocInfo;
    return Number.isSafeInteger(info.pageCount) && info.pageCount > 0 && info.pageCount <= 100_000 &&
        Array.isArray(info.pages) && info.pages.length === info.pageCount && info.pages.every((page, index) =>
            page.index === index && Number.isFinite(page.width) && page.width >= 1 && page.width <= 14_400 &&
            Number.isFinite(page.height) && page.height >= 1 && page.height <= 14_400) &&
        Array.isArray(info.attachments) && typeof info.encrypted === 'boolean' && Number.isSafeInteger(info.signatureCount);
}
function validGeometry(value: unknown, page: number): value is PageGeometry {
    if (!value || typeof value !== 'object') return false;
    const geometry = value as PageGeometry, matrix = geometry.toUserSpace;
    return geometry.index === page && Number.isFinite(geometry.width) && geometry.width >= 1 && geometry.width <= 14_400 &&
        Number.isFinite(geometry.height) && geometry.height >= 1 && geometry.height <= 14_400 &&
        [0, 90, 180, 270].includes(geometry.rotate) && Number.isFinite(geometry.userUnit) && geometry.userUnit > 0 &&
        Array.isArray(matrix) && matrix.length === 6 && matrix.every(Number.isFinite) &&
        Number.isFinite(matrix[0] * matrix[3] - matrix[1] * matrix[2]) && matrix[0] * matrix[3] - matrix[1] * matrix[2] !== 0;
}

function rememberGeometry(doc: Doc, value: unknown, page: number): Readonly<PageGeometry> {
    value = validators.geometry(value, page);
    if (!validGeometry(value, page)) throw new PdfEngineError('EngineBroken', 'Invalid PDF page geometry');
    const previous = doc.geometry.get(page);
    if (previous && JSON.stringify(previous) !== JSON.stringify(value)) {
        throw new PdfEngineError('EngineBroken', 'PDF workers disagree about page geometry');
    }
    if (previous) return previous;
    const result = Object.freeze({ ...value, toUserSpace: Object.freeze([...value.toUserSpace]) as PageGeometry['toUserSpace'] });
    doc.geometry.set(page, result);
    return result;
}

function validTile(value: unknown, args: PageTileArgs): value is PageTileResult {
    if (!value || typeof value !== 'object') return false;
    const tile = value as PageTileResult;
    return tile.docKey === args.docKey && tile.page === args.page && tile.reqId === args.reqId && tile.scale === args.scale &&
        tile.variant === args.variant && tile.profileKey === args.profileKey && tile.annotations === args.annotations && tile.forms === args.forms &&
        !!tile.rect && tile.rect.x === args.rect.x && tile.rect.y === args.rect.y && tile.rect.w === args.rect.w && tile.rect.h === args.rect.h &&
        tile.w === args.rect.w + 2 && tile.h === args.rect.h + 2 && tile.pixels instanceof ArrayBuffer && tile.pixels.byteLength === tile.w * tile.h * 4 &&
        Number.isFinite(tile.heapBytes) && tile.heapBytes >= 0 && JSON.stringify(tile.emphasis) === JSON.stringify(args.emphasis);
}
function imageRegions(value: unknown): PdfiumJbig2Regions {
    const data = record(value, ['regions', 'partial']);
    if (!Array.isArray(data.regions) || data.regions.length > 20_000) invalidPdfReply();
    return { partial: boolean(data.partial), regions: data.regions.map(item => {
        const region = record(item, ['id', 'box']);
        if (!Array.isArray(region.box) || region.box.length !== 4 || region.box.some(n => typeof n !== 'number' || !Number.isFinite(n) || Math.abs(n) > 14_400)) invalidPdfReply();
        if (region.box[0] > region.box[2] || region.box[1] > region.box[3]) invalidPdfReply();
        return { id: integer(region.id, 0, 0x7fffffff), box: [...region.box] as [number, number, number, number] };
    }) };
}
// In flight beside the request that killed its worker's engine: requeued as often as that happens, never blamed. Blamed,
// two such deaths quarantined a page that never failed, and three failed the whole document.
function bystander(error: unknown): boolean {
    return error instanceof Error && error.name === 'WorkerCrashed' && error.cause instanceof Error && error.cause.name === 'WorkerDied';
}
// Nothing ran: the request was bound to a worker generation that ended before it was sent.
function restarted(error: unknown): boolean { return error instanceof Error && error.name === 'WorkerRestarted'; }
function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise<T>((resolve, reject) => {
        const abort = () => { signal.removeEventListener('abort', abort); reject(abortError()); };
        signal.addEventListener('abort', abort, { once: true });
        void promise.then(value => { signal.removeEventListener('abort', abort); resolve(value); }, error => { signal.removeEventListener('abort', abort); reject(error); });
    });
}

class Pool implements PdfPool {
    private readonly serial = ++poolSerial;
    private nextSlot = 0;
    private readonly maxWorkers: number;
    private readonly budget: number;
    private readonly docs = new Map<string, Doc>();
    private readonly slots: Slot[] = [];
    private readonly queue: Job[] = [];
    private readonly jobs = new WeakMap<Promise<unknown>, Job>();
    private readonly footprints = new Map<string, number>();
    private readonly deaths = new Map<string, number[]>();
    private readonly pageDeaths = new Map<string, number>();
    private readonly quarantined = new Set<string>();
    private readonly failedDocs = new Set<string>();
    private readonly blamed = new WeakSet<Error>();
    private readonly credits = new TileCredits(() => this.pump());
    private readonly unsubscribeArrivals = subscribePdfTileArrivals(() => this.pump());
    private readonly writers = new Set<WorkerClient>();
    private writerTail: Promise<void> = Promise.resolve();
    private timer?: ReturnType<typeof setInterval>;
    private growth?: ReturnType<typeof setTimeout>;
    private quietTimer?: ReturnType<typeof setTimeout>;
    private quietAt = 0;
    // When wanted work (priority 0 or 1) or a tile ahead of a moving view (2) was last sent: a person is waiting on the
    // picture, so no worker is shed for memory.
    private wantedAt = 0;
    private disposed = false;
    private pumping = false;
    private repump = false;

    get geometryEngine(): Readonly<WriterOperations['writer.stageAnnotated']['result']['geometryEngine']> {
        const slot = this.slots.find(candidate => candidate.client.state === 'ready' && candidate.client.generation === candidate.generation &&
            [...candidate.opens.keys()].some(key => this.docs.get(key)?.info));
        const engine = slot && workerOwners.get(slot.client)?.engine;
        if (!engine || engine.role !== 'render' || !engine.buildId || !engine.artifactSha256) throw new PdfEngineError('EngineBroken', 'PDF geometry engine is not ready');
        return Object.freeze({ id: 'pdfium', build: `${engine.buildId}/${engine.artifactSha256}`, generation: 1 });
    }
    private readonly unsubscribeAudit = auditScene('pdf-pool', () => ({ budget: this.budget, maxWorkers: this.maxWorkers,
        queued: this.queue.filter(job => !job.posted).length, slots: this.slots.map(slot => ({ id: slot.id, inFlight: slot.inFlight,
            heap: slot.heapBytes, baseline: slot.baselineBytes, draining: slot.draining, retiring: slot.retiring, opens: slot.opens.size,
            pages: slot.pages.size, tiles: slot.tiles, role: [...this.docs.values()].some(doc => doc.textSlot === slot) ? 'text' : '' })) }));
    constructor(private readonly options: PdfPoolOptions) {
        this.maxWorkers = maximumWorkers(options.hardwareConcurrency ?? (typeof navigator === 'undefined' ? undefined : navigator.hardwareConcurrency));
        this.budget = poolBudget(options.deviceMemory ?? (typeof navigator === 'undefined' ? undefined : (navigator as Navigator & { deviceMemory?: number }).deviceMemory));
    }
    private slot(): Slot {
        const id = ++this.nextSlot;
        const client = pdfClient(this.options, `pdf-render-${this.serial}-${id}`, 'render', id, (heap, baseline, settled) => {
            slot.heapBytes = heap; slot.baselineBytes = baseline; slot.read = new Set(settled.filter(key => slot.opens.has(key)));
            this.drainOver(slot);
        });
        const slot: Slot = { id, client, generation: 0, opens: new Map(), openRequests: new Map(), pages: new Set(), inFlight: 0, heapBytes: 0, baselineBytes: 0, retiring: false, draining: false, idleAt: Date.now(), warmUntil: 0, fonts: new Map(), needed: new Map(), fontEpoch: 0, read: new Set(), wantedAt: 0, spawnedAt: performance.now(), tiles: 0, ready: new Set(), warming: new Map() };
        auditCount('pdf-pool', 'spawn');
        client.on('font.needed', value => {
            try {
                const data = record(value, ['ids', 'docKey', 'page']);
                if (typeof data.docKey !== 'string' || !this.docs.has(data.docKey) || !slot.opens.has(data.docKey) ||
                    !Array.isArray(data.ids) || !data.ids.length || data.ids.length > 14 ||
                    data.ids.some(id => typeof id !== 'string' || !Object.hasOwn(PDF_FONT_CATALOGUE, id))) invalidPdfReply();
                if (data.page !== undefined) integer(data.page, 0, this.docs.get(data.docKey)!.info!.pageCount - 1);
                slot.needed.set(data.docKey, [...new Set(data.ids as PdfFontId[])]);
            } catch { slot.openRequests.clear(); void client.recycle('Invalid PDF font request').catch(() => {}); }
        });
        client.on('font.profile', value => {
            try {
                const data = record(value, ['docKey', 'ids']);
                if (typeof data.docKey !== 'string') invalidPdfReply();
                parsePdfDocKey(data.docKey);
                if (!Array.isArray(data.ids) || data.ids.length > 14 ||
                    data.ids.some(id => typeof id !== 'string' || !Object.hasOwn(PDF_FONT_CATALOGUE, id)) ||
                    new Set(data.ids).size !== data.ids.length) invalidPdfReply();
                const doc = this.docs.get(data.docKey);
                if (!doc || doc.closing) return;
                if (!slot.opens.has(data.docKey)) invalidPdfReply();
                for (const id of data.ids as PdfFontId[]) doc.fonts.add(id);
                for (const id of data.ids as PdfFontId[]) notePdfFontProvided(doc.key, id);
            } catch { slot.openRequests.clear(); void client.recycle('Invalid PDF font profile').catch(() => {}); }
        });
        client.on('page.geometry', value => {
            if (!value || typeof value !== 'object') return;
            const event = value as { docKey?: string; geometry?: PageGeometry }, doc = event.docKey ? this.docs.get(event.docKey) : undefined;
            const page = event.geometry;
            if (!doc?.info || !page || !Number.isSafeInteger(page.index) || page.index < 0 || page.index >= doc.info.pageCount ||
                !slot.opens.has(doc.key)) {
                slot.openRequests.clear(); void client.recycle('Invalid PDF geometry event').catch(() => {});
                return;
            }
            try { rememberGeometry(doc, page, page.index); }
            catch (error) {
                this.failedDocs.add(doc.key);
                for (const job of [...this.queue]) if (job.doc === doc) this.finish(job, error);
                slot.openRequests.clear(); void client.recycle('Invalid PDF geometry event').catch(() => {});
            }
        });
        this.slots.push(slot);
        this.timer ??= setInterval(() => this.maintain(), 1000);
        return slot;
    }
    // slot.generation is the worker generation its opens, fonts and pages live in, and every request that relies on them is
    // bound to it (RequestOptions.generation): a worker replaced since then never receives one. Assigned from the client's
    // generation after an open (and replayed queued requests), a page request reached the fresh worker before any open:
    // "PDF document is not open" after a death on scan.pdf, a Retry or a reopen.
    // A changed generation also means the engine the slot's figures describe is gone. Kept, the dead engine's heap (past the
    // drain line or the slot's share of the budget) retired the slot at its next idle moment, and with it the worker just
    // started for it. Judged by the generation, never by an error's name: a request that expired while still queued in the
    // client ('Deadline', nothing sent) leaves its engine running, and forgetting that engine's heap and drain made a
    // draining worker near the cap look empty and take new work.
    private syncGeneration(slot: Slot): void {
        if (slot.client.servingGeneration !== slot.generation) {
            slot.generation = slot.client.servingGeneration; slot.opens.clear(); slot.openRequests.clear(); slot.pages.clear(); slot.fonts.clear(); slot.needed.clear(); slot.fontEpoch = 0; slot.read.clear(); slot.ready.clear();
            slot.heapBytes = 0; slot.baselineBytes = 0; slot.draining = false; workerExtraBytes.delete(slot.client);
        }
    }
    private promoteOpen(slot: Slot, key: string, priority: Priority): void {
        const open = slot.openRequests.get(key);
        if (!open || priority >= open.priority) return;
        open.priority = priority;
        slot.client.reprioritise(open.request, priority);
    }
    // Resolves with the generation the document is open in, which the caller binds its requests to.
    private async openOn(slot: Slot, doc: Doc, priority: () => Priority, signal: AbortSignal): Promise<{ info: DocInfo; generation: number }> {
        slot.warmUntil = 0;
        this.syncGeneration(slot);
        this.promoteOpen(slot, doc.key, priority());
        for (const id of doc.fonts) await this.provideFont(slot, id, signal);
        this.syncGeneration(slot);
        const generation = slot.generation;
        let pending = slot.opens.get(doc.key);
        if (!pending) {
            const currentPriority = priority();
            const request = slot.client.request<unknown>('doc.open', { docKey: doc.key, source: doc.blob, size: doc.blob.size, ...(doc.password ? { password: doc.password } : {}) },
                { priority: currentPriority, signal: doc.controller.signal, cpu: 'governed', key: doc.key, deadlineMs: 60_000, terminateOnDeadline: true, generation });
            slot.openRequests.set(doc.key, { request, priority: currentPriority });
            pending = request.then(value => validators.document(value));
            slot.opens.set(doc.key, pending);
            const promise = pending;
            void promise.then(info => {
                if (!validInfo(info)) throw new PdfEngineError('EngineBroken', 'Invalid PDF document information');
                if (doc.signature && doc.signature !== JSON.stringify(info)) throw new PdfEngineError('EngineBroken', 'PDF workers disagree about this document');
                doc.signature ??= JSON.stringify(info);
                doc.info ??= info;
            }).catch(() => {
                if (slot.opens.get(doc.key) === promise) { slot.opens.delete(doc.key); slot.openRequests.delete(doc.key); }
            });
        } else this.promoteOpen(slot, doc.key, priority());
        const info = await waitFor(pending, signal);
        if (!validInfo(info)) throw new PdfEngineError('EngineBroken', 'Invalid PDF document information');
        if (doc.signature && doc.signature !== JSON.stringify(info)) throw new PdfEngineError('EngineBroken', 'PDF workers disagree about this document');
        doc.signature ??= JSON.stringify(info);
        doc.info ??= info;
        if (slot.generation === generation && slot.opens.get(doc.key) === pending && !slot.ready.has(doc.key)) {
            slot.ready.add(doc.key);
            if (slot.ready.size === 1) auditCount('pdf-pool', 'spawn-to-ready', 1, { ms: Math.round(performance.now() - slot.spawnedAt) });
        }
        return { info, generation };
    }
    async open(options: PdfOpenOptions): Promise<PdfPoolDocument> {
        if (this.disposed) throw new PdfEngineError('EngineBroken', 'PDF pool is closed');
        if (!(options.blob instanceof Blob) || (typeof File !== 'undefined' && options.blob instanceof File) || !options.blob.size || options.blob.size >= 0x80000000) throw new PdfEngineError('ResourceLimit', 'Invalid PDF snapshot');
        const key = pdfDocKey({ vaultEpoch: options.token.vaultEpoch, documentId: options.token.documentId,
            bytesGeneration: options.token.bytesGeneration, source: options.source });
        let doc = this.docs.get(key);
        if (doc && (doc.blob.size !== options.blob.size || doc.password !== options.password || doc.closing)) throw new PdfEngineError('EngineBroken', 'Conflicting PDF source identity');
        if (!doc) { doc = { key, source: options.source, blob: options.blob, password: options.password, refs: 0, controller: new AbortController(), geometry: new Map(), pending: new Set(), leases: new Set(), closing: false, fonts: new Set(), regionsReady: new Set(), rasterFailures: new Set(), rasterEpoch: 0, drawn: false, textPage: 0, homes: new Map(), footprint: 0 }; this.docs.set(key, doc); }
        doc.refs++;
        const lease = new Lease(this, doc, options.token); doc.leases.add(lease);
        try {
            doc.opening ??= this.enqueue<DocInfo>(doc, undefined, 'doc.open', {}, { priority: options.priority });
            const openingJob = this.jobs.get(doc.opening);
            if (openingJob && options.priority < openingJob.priority) this.reprioritise(doc.opening, options.priority);
            await waitFor(doc.opening, options.signal);
            if (options.signal?.aborted || lease.closed) throw abortError();
            return lease;
        } catch (error) { await lease.close(); throw error; }
    }
    enqueue<T>(doc: Doc, lease: Lease | undefined, op: PdfEngineOp, args: Record<string, unknown>, options: PdfRequestOptions): Promise<T> {
        if (this.disposed || doc.closing || lease?.closed) return Promise.reject(abortError());
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, doc.controller.signal, ...(lease ? [lease.signal] : []), ...(options.signal ? [options.signal] : [])]);
        if (signal.aborted) return Promise.reject(abortError());
        let resolve!: (value: T) => void, reject!: (error: unknown) => void;
        const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
        if (options.deadlineMs !== undefined && (!Number.isFinite(options.deadlineMs) || options.deadlineMs < 0)) {
            return Promise.reject(new RangeError('Invalid PDF request deadline'));
        }
        const asked = Date.now();
        const job: Job = { doc, lease, op, args, priority: options.priority, signal, asked, timeoutMs: options.deadlineMs, controller, resolve: value => resolve(value as T), reject,
            abort: () => this.cancel(job, abortError()), attempts: 0, sourceRetries: 0, preemptions: 0, settled: false, rasterEpoch: doc.rasterEpoch };
        this.jobs.set(promise, job); this.queue.push(job); doc.pending.add(promise);
        const cleanup = () => { doc.pending.delete(promise); };
        void promise.then(cleanup, cleanup);
        signal.addEventListener('abort', job.abort, { once: true });
        this.pump();
        return promise;
    }
    private cancel(job: Job, error: unknown): void {
        if (job.settled) return;
        job.controller.abort();
        this.finish(job, error);
    }
    private finish(job: Job, error?: unknown, value?: unknown): void {
        if (job.settled) return;
        job.settled = true; job.signal.removeEventListener('abort', job.abort);
        job.progress?.finish();
        if (error instanceof Error && job.op === 'page.tile' && job.rasterEpoch === job.doc.rasterEpoch && Number.isSafeInteger(job.args.page) &&
            !isCancellation(error)) failPdfPage(job.doc.key, job.args.page as number, 'failed', 'This page could not be drawn.');
        if (job.timer) clearTimeout(job.timer);
        const index = this.queue.indexOf(job); if (index >= 0) this.queue.splice(index, 1);
        if (error !== undefined) job.reject(error); else job.resolve(value);
        this.pump();
    }
    // Past DRAIN_HEAP_BYTES a slot takes on no new document cost: no document it has not opened, and no first text read of
    // one whose structure it has not paid, as its worker reports it (settledDocs, in the same report as the heap it raised):
    // judged by the op that seemed to read text, a book whose tree the first tile read (591 MiB) never looked paid, and its
    // worker was drained and replaced every 2 s while it sat open. Drawing reads no structure, so an open pays for it.
    private admits(slot: Slot, job: Job): boolean {
        if (slot.heapBytes <= DRAIN_HEAP_BYTES || slot.read.has(job.doc.key)) return true;
        return !TEXT_OPS.has(job.op) && slot.opens.has(job.doc.key);
    }
    // One worker per document does its text and structure work (text, find, links, emphasis probes, Annotate's inspections):
    // a tagged book's structure tree is read whole at the first text read, 1.6 s in one native call that cannot be
    // interrupted and +380 MiB on the 820-page biology book, so a worker that also drew pages held their tiles behind it
    // (a 415 ms stall when the text role moved onto a page's home), and every worker that read text paid the tree again.
    // Chosen at the document's first text work, it keeps the role while it lives: a worker that has paid the structure
    // already, else the least busy, else the newest (the fewest pages it is drawing move elsewhere).
    private textSlot(doc: Doc, live: readonly Slot[]): Slot | undefined {
        if (doc.textSlot && live.includes(doc.textSlot)) return doc.textSlot;
        // Never a stalled worker (see STALL_MS) while another can take the role: it looks idle once what was moved off it is
        // settled, and Annotate's check of a book's original pages, the first text work of that document, waited on one for the
        // watchdog's kill (one of four workers held: Annotate ready 23.4-24.2 s after the press; passed over, 11.8 as with none held).
        const responsive = live.filter(slot => !this.stalled(slot));
        const chosen = [...(responsive.length ? responsive : live)].sort((a, b) => Number(b.read.has(doc.key)) - Number(a.read.has(doc.key)) ||
            a.inFlight - b.inFlight || b.id - a.id)[0];
        if (chosen) doc.textSlot = chosen;
        return chosen;
    }
    // The workers that draw a document's pages: every live one but the text workers (any document's: Annotate's two
    // documents of one book each have one), while there is another. Of those, a worker that has not yet opened the document
    // takes nothing a person waits for while one that has can (a pane waiting on a fresh worker shows nothing until it has
    // started and opened the book), and while none has, the document's text worker draws (it is never a page's home).
    private renderSlots(job: Job, live: readonly Slot[]): { slots: Slot[]; overflow?: Slot } {
        const texts = this.textSlots(), others = live.filter(slot => !texts.has(slot) && !(slot.replaces && texts.has(slot.replaces)));
        const drawing = others.length ? others : [...live];
        const own = job.doc.textSlot && live.includes(job.doc.textSlot) ? job.doc.textSlot : undefined;
        const text = own && !drawing.includes(own) ? own : undefined;
        const ready = drawing.filter(slot => slot.ready.has(job.doc.key));
        if (ready.length) return { slots: ready, overflow: text };
        // None has opened it yet: they all open it now, whatever asked.
        for (const slot of drawing) this.preopen(slot, job.doc);
        if (job.priority > 1 || !text?.ready.has(job.doc.key)) return { slots: drawing, overflow: text };
        return { slots: [], overflow: text };
    }
    // A page whose work went to a worker in the last HOME_MS stays with it: that worker still has the page loaded (it keeps
    // PDF_PAGE_WINDOW pages either side of the last), and a page's first touch (its content and images) is 13-23 ms of the
    // 820-page biology book where each further 512 px tile is 2.5-3.4 ms. A new page goes to the least busy worker: hashed
    // to a fixed home, one worker drew 90-97% of a fling's tiles while the others sat idle.
    private home(doc: Doc, page: number, slots: readonly Slot[]): Slot | undefined {
        const entry = doc.homes.get(page);
        return entry && Date.now() - entry.at < HOME_MS && slots.includes(entry.slot) ? entry.slot : undefined;
    }
    private leastBusy(slots: readonly Slot[]): Slot | undefined {
        return slots.filter(slot => slot.inFlight < 2).sort((a, b) => a.inFlight - b.inFlight || a.heapBytes - b.heapBytes)[0];
    }
    private pick(job: Job): Slot | undefined {
        const live = this.live().filter(slot => this.admits(slot, job)), page = job.args.page;
        if (TEXT_OPS.has(job.op)) {
            const text = this.textSlot(job.doc, live);
            return text && text.inFlight < 2 ? text : undefined;
        }
        const { slots, overflow } = this.answering(job, live);
        // Wanted drawing goes to an idle text worker when every drawing worker is full: never as the page's home, and a text
        // request that comes meanwhile waits for one tile (2.5-23 ms), never for a structure read.
        const spill = () => job.priority <= 1 && overflow && overflow.inFlight < (slots.length ? 1 : 2) &&
            job.op === 'page.tile' ? overflow : undefined;
        if (Number.isSafeInteger(page) && (page as number) >= 0) {
            const home = this.home(job.doc, page as number, slots);
            if (home) {
                if (home.inFlight < 2) return home;
                if (job.priority === 0) {
                    const key = pageKey(job.doc.key, page as number);
                    const idle = slots.find(slot => slot !== home && slot.inFlight === 0);
                    if (idle && canSteal(key, this.footprints.get(key) ?? (job.doc.footprint || undefined), live, this.budget)) return idle;
                }
                return spill();
            }
        }
        return this.leastBusy(slots) ?? spill();
    }
    private preemptLower(slot: Slot, wanted: Job): void {
        if (wanted.priority > 1) return;
        for (const job of this.queue) {
            const attempt = job.attempt;
            if (job === wanted || job.slot !== slot || job.priority < 2 || job.settled || !job.posted || !attempt || attempt.preempted) continue;
            attempt.preempted = true;
            attempt.controller.abort();
            // The slot is claimed for wanted work from now, so what was preempted waits for it to be quiet (`quiet`) on a timer, even
            // when the wanted job does not land here at once. Judged by the slot's last wanted dispatch alone, a slot idle for 4 s let
            // it straight back, the next pump preempted it again, and as each turn is a microtask the main thread never ran another
            // task: the page froze for good (a tile preempted 58,680 times; 4 of 7 runs after a worker hang).
            slot.wantedAt = Date.now();
        }
    }
    // Only on a slot the wanted job can go to: text work goes to its document's text worker alone, so preempting the drawing worker
    // that is its page's home freed nothing for it (the livelock described in preemptLower began there: page links waiting on a full
    // text worker preempted a prefetch tile on the page's home, again and again).
    private preemptForWanted(wanted: Job): void {
        if (wanted.priority > 1) return;
        const live = this.live().filter(slot => this.admits(slot, wanted)), page = wanted.args.page;
        if (TEXT_OPS.has(wanted.op)) {
            const text = this.textSlot(wanted.doc, live);
            if (text) this.preemptLower(text, wanted);
            return;
        }
        const home = Number.isSafeInteger(page) && (page as number) >= 0 ? this.home(wanted.doc, page as number, live) : undefined;
        const slot = home && !this.stalled(home) ? home
            : live.find(candidate => !this.stalled(candidate) && this.queue.some(job => job.slot === candidate && job.priority >= 2 && job.attempt));
        if (slot) this.preemptLower(slot, wanted);
    }
    private stalled(slot: Slot): boolean { return slot.client.silence >= STALL_MS; }
    // The slots a drawing job may go to, and the text worker it may spill to, leaving out stalled ones while another can draw. A
    // stalled worker (see STALL_MS) looks idle once what was cancelled on it is settled, and took tile after tile it never drew: a
    // 60-page swipe left a page blank wherever one landed on it, and the view at rest blurred until the watchdog killed it.
    private answering(job: Job, live: readonly Slot[]): { slots: Slot[]; overflow?: Slot } {
        const rendering = this.renderSlots(job, live), slots = rendering.slots.filter(slot => !this.stalled(slot));
        const overflow = rendering.overflow && !this.stalled(rendering.overflow) ? rendering.overflow : undefined;
        if (slots.length < rendering.slots.length) auditCount('pdf-pool', 'stall:routed-around');
        // With every one stalled, the work waits for them, or, where a stand-in is starting (`standIn`), for it.
        return slots.length || overflow ? { slots, overflow } : { slots: rendering.slots.filter(slot => !slot.replacement) };
    }
    // The tiles a person waits for that were sent to a stalled worker go to one that answers, when one is ready to draw the document.
    // Left there, a page on screen stayed blurred under "Still drawing" for the 20 s until the watchdog killed the worker (with one of
    // four workers hung: blurred 16 s after a 60-page swipe stopped). The stalled worker keeps one CPU permit for what it is stuck in
    // (`WorkerClient` cancel) and takes nothing new while another can draw (`pick`). A draining one also gives up the drawing it holds
    // ahead of the view, so it retires (and its stuck engine with it) without waiting for the watchdog.
    private moveOffStalled(): void {
        const live = this.live();
        for (const slot of this.slots) {
            if (slot.retiring || !this.stalled(slot)) continue;
            if (this.moveOff(slot, live) && this.standIn(slot)) this.moveOff(slot, live);
        }
    }
    // Moves what may go off a stalled slot; true when a tile a person waits for has nowhere else to go.
    private moveOff(slot: Slot, live: readonly Slot[]): boolean {
        const answered = (job: Job): boolean => {
            const { slots, overflow } = this.answering(job, live.filter(other => this.admits(other, job)));
            return slots.some(other => other !== slot && !this.stalled(other)) || !!overflow && overflow !== slot;
        };
        let stranded = false;
        for (const job of this.queue) {
            const attempt = job.attempt, wanted = job.op === 'page.tile' && job.priority <= 1;
            if (job.settled) continue;
            if (job.slot !== slot) {
                if (wanted && !job.posted && slot.ready.has(job.doc.key) && !answered(job)) stranded = true;
                continue;
            }
            if (!attempt || attempt.preempted || !wanted && !(slot.draining && !TEXT_OPS.has(job.op))) continue;
            // With a stand-in starting, what waits on the stalled worker goes back to wait for it: left there, its requests kept their
            // CPU permits, and on 2 cores (2 permits above priority 0) the stand-in could not open the book until the watchdog's kill.
            if (!slot.replacement && !answered(job)) { stranded ||= wanted; continue; }
            attempt.preempted = true;
            attempt.controller.abort();
            auditCount('pdf-pool', 'stall:moved');
        }
        return stranded;
    }
    // The only drawing worker, stalled in a tile with the tiles a person waits for stranded behind it: a fresh worker opens what it
    // serves and takes its drawing, and it drains (make before break, `replace`). On the 1-worker profile, with the worker held 25 s
    // in a tile during a 60-page swipe through the 820-page biology book (a test build), the page stayed blank until the watchdog's
    // kill: sharp 20.2-20.5 s after the swipe stopped, 17.9-18.1 area·s of blank paper; with the stand-in (ready 59-65 ms after it
    // started) 134-135 ms and 0.74-0.76. Once per page in a minute (`stoodIn`): a page that stalls the fresh worker too is left to the
    // watchdog, whose kill blames it (`WorkerClient`), so a page that hangs every worker does not start one after another, and a
    // heavy page is drawn by the fresh one, however slowly.
    private readonly stoodIn = new Map<string, number>();
    private standIn(slot: Slot): boolean {
        const running = slot.client.running, now = Date.now();
        if (running?.op !== 'page.tile' || running.key === undefined || this.width() > 1) return false;
        for (const [key, at] of this.stoodIn) if (now - at >= 60_000) this.stoodIn.delete(key);
        if (this.stoodIn.has(running.key) || !this.replace(slot)) return false;
        this.stoodIn.set(running.key, now);
        auditCount('pdf-pool', 'stall:stand-in');
        return true;
    }
    private pump(): void {
        if (this.disposed) return;
        if (this.pumping) { this.repump = true; return; }
        this.pumping = true;
        do {
            this.repump = false;
            if (this.queue.some(job => !job.settled && !job.posted) && !this.live().length && (!this.slots.length ||
                (this.slots.length < this.maxWorkers && this.totalHeap() < this.budget))) this.slot();
            const candidates = this.queue.filter(job => !job.settled && !job.posted).sort((a, b) => a.priority - b.priority || a.asked - b.asked);
            let held = false;
            for (const job of candidates) {
                if (job.signal.aborted) { this.finish(job, abortError()); continue; }
                const page = job.args.page;
                if (this.failedDocs.has(job.doc.key)) { this.finish(job, new PdfEngineError('EngineBroken', 'This PDF could not be displayed')); continue; }
                if (Number.isSafeInteger(page) && this.quarantined.has(pageKey(job.doc.key, page as number))) { this.finish(job, new PdfEngineError('PageError', 'This page could not be drawn')); continue; }
                if (job.op === 'page.tile') {
                    if (Number.isSafeInteger(page) && job.doc.rasterFailures.has(page as number)) {
                        this.finish(job, new PdfEngineError('PageError', 'This page could not be drawn. Retry to try it again.')); continue;
                    }
                    const arrived = pdfTileArrivalCount();
                    if (arrived >= 64 || (arrived > 32 && job.priority >= 2)) { if (!held) { held = true; auditCount('pdf-pool', `held-arrivals:p${job.priority}`); } continue; }
                }
                const slot = this.pick(job);
                if (!slot) {
                    if (this.live().length && !this.live().some(candidate => this.admits(candidate, job))) this.makeRoom(job);
                    else { this.preemptForWanted(job); this.grow(job); }
                    continue;
                }
                if (job.priority >= 2 && job.preemptions && !this.quiet(slot, job)) continue;
                this.preemptLower(slot, job);
                let release: (() => void) | null = null;
                try { if (job.op === 'page.tile') { release = this.credits.reserve({ ...job.args, docKey: job.doc.key } as PageTileArgs); if (!release) continue; } }
                catch (error) { this.finish(job, error); continue; }
                this.dispatch(slot, job, release);
            }
        } while (this.repump);
        this.pumping = false;
    }
    private grow(job: Job): void {
        if (job.priority > 1 || this.growth || !this.roomFor(job.doc)) return;
        this.growth = setTimeout(() => {
            this.growth = undefined;
            const wanted = this.queue.find(item => !item.settled && !item.posted && item.priority <= 1);
            if (!this.disposed && wanted && this.roomFor(wanted.doc)) { this.preopen(this.slot(), wanted.doc); this.pump(); }
        }, 16);
    }
    // Opens a document on a slot before anything asks it to draw, so a new worker comes into service already holding it.
    private preopen(slot: Slot, doc: Doc): Promise<unknown> {
        const pending = slot.warming.get(doc.key) ?? slot.opens.get(doc.key);
        if (pending || slot.retiring || doc.closing || this.disposed) return pending ?? Promise.resolve();
        const warming = this.openOn(slot, doc, () => 1, doc.controller.signal).catch(() => {})
            .finally(() => { slot.warming.delete(doc.key); this.pump(); });
        slot.warming.set(doc.key, warming);
        return warming;
    }
    // The workers that count against maxWorkers: a slot being replaced is counted once, as its replacement.
    private width(): number { return this.slots.filter(slot => !slot.retiring && !slot.draining && !slot.replacement).length; }
    // The workers holding a document's text role, and those kept from drawing: the same, while another worker can draw.
    private textWorkers(): Set<Slot> {
        const slots = new Set<Slot>();
        for (const doc of this.docs.values()) if (doc.textSlot && this.slots.includes(doc.textSlot)) slots.add(doc.textSlot);
        return slots;
    }
    private textSlots(): Set<Slot> { return this.width() > 1 ? this.textWorkers() : new Set(); }
    private held(slot: Slot): number { return slot.heapBytes + (workerExtraBytes.get(slot.client) ?? 0); }
    // What the drawing workers may hold: the budget less what the text workers hold, but always room for one drawing worker
    // beside them. A tagged book's text worker holds its whole structure tree (412 MiB on the 820-page biology book), which
    // alone fills a 512 MiB pool: weighed against the whole budget, no worker could draw beside it, and the text worker drew
    // every page again, waiting behind its own 1.6 s structure reads.
    // A text worker drawing alone (its drawing workers retired after 20 s idle) still counts as a text worker: counted as
    // the drawing worker a new one would come to, its 495 MiB tree kept the 512 MiB pool at that one worker for good (a
    // 50-page swipe after 25 s of reading: all its tiles on the text worker, blank 0.93 area·s, a 117 ms stall).
    private drawingBudget(): { budget: number; held: number } {
        const text = this.textWorkers();
        let textHeld = 0, held = 0;
        for (const slot of this.slots) if (text.has(slot)) textHeld += this.held(slot); else held += this.held(slot);
        return { budget: Math.max(this.budget - textHeld, MIN_DRAWING_BYTES), held };
    }
    // A new drawing worker is expected to come to what this document's drawing workers hold now (their baseline at least).
    // Only workers that have finished a page of the document count, and while none has, there is no room: what a worker
    // holds just after the open says nothing of what its first page costs. Weighed from the open (when the first page drawn
    // read the whole structure tree), a 256 MiB pool on 4 cores started all 4 workers for the biology book at once, each
    // going on to 412 MiB (1.6 GiB, measured), and shed 3 of them a few seconds later. Spawned past the budget, a worker is
    // shed at the next rest (Pool.maintain), so growth does not wait for headroom beyond what it is expected to hold.
    private roomFor(doc: Doc): boolean {
        if (this.width() >= this.maxWorkers || !this.canSpawn()) return false;
        const prefix = doc.key + '\0', text = this.textWorkers();
        const opened = this.slots.filter(slot => slot.opens.has(doc.key) && !slot.retiring && !text.has(slot));
        const serving = opened.filter(slot => [...slot.pages].some(key => key.startsWith(prefix)));
        if (opened.length && !serving.length) return false;
        const expected = serving.length ? Math.max(serving.reduce((sum, slot) => sum + slot.heapBytes, 0) / serving.length,
            ...serving.map(slot => slot.baselineBytes)) : 0;
        const { budget, held } = this.drawingBudget();
        return held + expected <= budget;
    }
    // Every live slot is past DRAIN_HEAP_BYTES and this job would add a document cost to it: a new worker takes it, or, with
    // no room for one, the slot it would have gone to is replaced by a fresh worker that opens the document first.
    private makeRoom(job: Job): void {
        if (this.roomFor(job.doc)) { this.preopen(this.slot(), job.doc); this.repump = true; return; }
        const live = this.live(), page = job.args.page;
        const home = Number.isSafeInteger(page) && (page as number) >= 0 ? job.doc.homes.get(page as number)?.slot : undefined;
        const slot = home && live.includes(home) ? home : live.sort((a, b) => b.heapBytes - a.heapBytes)[0];
        if (slot && this.replace(slot, job.doc)) this.repump = true;
    }
    // Render workers alive (draining ones too, until they retire) stay one under the frame's capacity, so a save's writer
    // always has its place (PDF_FRAME_WORKERS): every spawn but the pool's first goes through here or roomFor.
    private canSpawn(): boolean { return this.slots.length < PDF_FRAME_WORKERS - 1; }
    // Make before break: the fresh worker opens what the old one serves while the old one goes on drawing, and only then
    // does the old one drain (no new work, retired once idle). Drained first, the worker drawing a fling stopped and its
    // replacement took 1.9-3.6 s to its first tile (an open and a structure read on the biology book): the 2 s frozen
    // pictures and 22-28-page jumps of the 1- and 2-worker profiles. A replacement may run beside maxWorkers for that moment.
    // A text worker's replacement also reads the structure of the documents it does text for before it takes the role
    // over (and draws nothing meanwhile): a whole-book find on the biology book replaced its text worker 4 times, and each
    // new one stopped the find for the 1.6 s of its first structure read.
    // With no other worker to draw (the 1-worker profile), the fresh one draws as soon as it holds the book, so its structure
    // read held the tiles behind it (a steady 40 s scroll went 3.6 s without a tile, twice, 29 pages behind the input) and
    // put a second 412 MiB tree beside the first on the smallest machines: the tree is read when text is next asked for.
    // Without a place for the fresh worker (another replacement is under way), it waits: drainOver asks again at the next
    // report, and past the hard line the slot drains at once.
    private replace(slot: Slot, extra?: Doc): boolean {
        if (slot.replacement || slot.draining || slot.retiring || this.disposed || !this.canSpawn()) return false;
        const alone = this.width() <= 1;
        const fresh = this.slot();
        slot.replacement = fresh; fresh.replaces = slot;
        auditCount('pdf-pool', 'replace');
        const docs = [...new Set([...slot.opens.keys(), ...(extra ? [extra.key] : [])])]
            .map(key => this.docs.get(key)).filter((doc): doc is Doc => !!doc && !doc.closing);
        const texts = alone ? [] : docs.filter(doc => doc.textSlot === slot && slot.read.has(doc.key));
        void Promise.allSettled(docs.map(async doc => {
            await this.preopen(fresh, doc);
            if (!texts.includes(doc) || !fresh.ready.has(doc.key) || doc.closing) return;
            await fresh.client.request('page.text', { docKey: doc.key, page: doc.textPage, detail: 'text' },
                { priority: 2, signal: doc.controller.signal, cpu: 'governed', deadlineMs: 60_000, terminateOnDeadline: true, generation: fresh.generation });
        })).then(() => {
            fresh.replaces = undefined;
            for (const doc of texts) if (doc.textSlot === slot && !fresh.retiring) doc.textSlot = fresh;
            if (slot.replacement === fresh) this.drain(slot);
        });
        return true;
    }
    private drain(slot: Slot): void {
        if (slot.draining || slot.retiring) return;
        slot.draining = true; auditCount('pdf-pool', 'drain');
        this.maintain(); this.pump();
    }
    // Whether a preempted job may go back to this slot yet; when not, a pump is scheduled for when it may.
    private quiet(slot: Slot, job: Job): boolean {
        if (this.queue.some(item => item.slot === slot && item.attempt && !item.settled && item.priority <= 1)) return false;
        const wait = slot.wantedAt + PREEMPTED_QUIET_MS * 2 ** Math.min(job.preemptions - 1, 4) - Date.now();
        if (wait <= 0) return true;
        if (!this.quietTimer || this.quietAt > Date.now() + wait) {
            if (this.quietTimer) clearTimeout(this.quietTimer);
            this.quietAt = Date.now() + wait;
            this.quietTimer = setTimeout(() => { this.quietTimer = undefined; this.pump(); }, wait);
        }
        return false;
    }
    private live(): Slot[] { return this.slots.filter(slot => !slot.retiring && !slot.draining); }
    // PDFium's per-document caches grow ~1.1 MB a page and wasm memory never shrinks: one worker searching the 820-page
    // biology book reached its 1 GiB cap and aborted (measured: 286 MB at page 250, 592 MB at 500, 926 MB at 820). Retiring
    // only IDLE slots never caught it, because a whole-book find never lets its slot go idle. A draining slot takes no
    // new work; it is retired the moment what it already holds ends, and the work goes to a fresh worker.
    private drainOver(slot: Slot): void {
        if (slot.draining || slot.retiring || slot.heapBytes <= drainHeapBytes(slot.baselineBytes)) return;
        // Past the hard line nothing more may land on it; below, it draws on until its replacement holds its documents.
        if (slot.heapBytes >= HARD_DRAIN_BYTES) this.drain(slot); else this.replace(slot);
    }
    private totalHeap(): number { return this.slots.reduce((sum, slot) => sum + slot.heapBytes + (workerExtraBytes.get(slot.client) ?? 0), 0); }
    private dispatch(slot: Slot, job: Job, release: (() => void) | null): void {
        // A deadline starts at dispatch, not while a reader waits behind other work (security §5).
        if (job.deadline === undefined) {
            job.deadline = Date.now() + Math.min(job.timeoutMs ?? 60_000, 60_000);
            job.timer = setTimeout(() => this.cancel(job, deadlineError()), Math.max(0, job.deadline - Date.now()));
        }
        if (!job.progress && job.op === 'page.tile' && job.priority <= 1 && Number.isSafeInteger(job.args.page)) {
            job.progress = beginPdfPageWork(job.doc.key, job.args.page as number);
        }
        if (job.op === 'page.tile') auditCount('pdf-pool', `tile:p${job.priority}:w${this.slots.indexOf(slot)}`);
        const page = job.args.page;
        if (job.op === 'page.text' && Number.isSafeInteger(page)) job.doc.textPage = page as number;
        if (!TEXT_OPS.has(job.op) && Number.isSafeInteger(page) && !this.textSlots().has(slot)) {
            // A page's work that an idle worker took while its home was busy leaves the home where it is.
            const entry = job.doc.homes.get(page as number), now = Date.now();
            if (!entry || entry.slot === slot || now - entry.at >= HOME_MS || !this.live().includes(entry.slot)) {
                job.doc.homes.delete(page as number); job.doc.homes.set(page as number, { slot, at: now });
                if (job.doc.homes.size > 256) for (const [key, value] of job.doc.homes) if (now - value.at >= HOME_MS) job.doc.homes.delete(key);
            }
        }
        const attempt = { controller: new AbortController(), preempted: false };
        const signal = AbortSignal.any([job.signal, attempt.controller.signal]);
        let rasterFailurePage: number | undefined, usedOpen: Promise<DocInfo> | undefined;
        slot.inFlight++; job.slot = slot; job.attempt = attempt;
        if (job.priority <= 1) slot.wantedAt = Date.now();
        // A view in motion asks for most of its tiles ahead of itself, at priority 2: weighed on wanted work alone, a steady
        // 15-page/s scroll looked at rest every few seconds (541 of 664 tiles at 2 on the 1-worker profile, 613 of 637 on
        // the 1 GiB one), and the pool shed workers drawing it: two of three, and on the 1-worker profile its only worker
        // the moment a replacement had opened the book.
        if (job.priority <= 1 || job.op === 'page.tile' && job.priority === 2) this.wantedAt = Date.now();
        const task = (async () => {
            const { info, generation } = await this.openOn(slot, job.doc, () => job.priority, signal);
            usedOpen = slot.opens.get(job.doc.key);
            if (job.op === 'doc.open') return info;
            if (signal.aborted || job.settled) throw abortError();
            const payload = { ...job.args, docKey: job.doc.key };
            const page = job.args.page;
            const remaining = job.deadline === undefined ? 60_000 : Math.max(0, Math.min(60_000, job.deadline - Date.now()));
            let result: unknown;
            const installed = new Set<PdfFontId>();
            let withRegions = false;
            for (;;) {
                try {
                    // A page's image regions come with its tiles until one has brought them, read by the worker just
                    // before it draws (the page is loaded for that anyway). Asked for on their own, they cost every page a
                    // round trip before its first tile (p50 10-11 ms, p90 20-50 ms on the biology book), and a tile that
                    // waited for another to bring them held the layer's request slots (200% zoom: 2.07 -> 2.36 blank area·s).
                    if (job.op === 'page.tile' && job.doc.regionsReady.has(page as number) && needsPdfPageRegions(job.doc.key, page as number)) {
                        job.doc.regionsReady.delete(page as number);
                    }
                    withRegions = job.op === 'page.tile' && !job.doc.regionsReady.has(page as number);
                    if (Number.isSafeInteger(page) && !job.doc.geometry.has(page as number) &&
                        (job.op === 'page.links' || job.op === 'page.emphasisProbe' || (job.op === 'page.text' && job.args.detail !== 'text'))) {
                        const geometryRequest = slot.client.request<unknown>('page.geometry', { docKey: job.doc.key, page },
                            { priority: job.priority, signal, cpu: 'governed', deadlineMs: remaining, terminateOnDeadline: true, generation });
                        job.posted = geometryRequest;
                        rememberGeometry(job.doc, await geometryRequest, page as number);
                    }
                    if (metadataOps.has(job.op)) metadataPermits.set(slot.client, slot.client.generation);
                    const posted = slot.client.request<unknown>(job.op, withRegions ? { ...payload, withRegions: true } : payload, { priority: job.priority, signal, deadlineMs: remaining,
                        terminateOnDeadline: true, cpu: 'governed', generation, key: Number.isSafeInteger(page) ? pageKey(job.doc.key, page as number) : job.doc.key });
                    job.posted = posted;
                    try { result = await posted; }
                    catch (error) {
                        if (job.op === 'page.tile' && !job.settled && !signal.aborted && job.rasterEpoch === job.doc.rasterEpoch &&
                            Number.isSafeInteger(page) && (page as number) >= 0 && (page as number) < info.pageCount && error instanceof Error &&
                            ['PageError', 'ResourceLimit', 'NotSupported'].includes(error.name)) rasterFailurePage = page as number;
                        throw error;
                    }
                    break;
                } catch (error) {
                    if (!(error instanceof Error) || error.name !== 'FontPending') throw error;
                    const ids = slot.needed.get(job.doc.key);
                    if (!ids?.length || ids.some(id => installed.has(id))) throw new PdfEngineError('NotSupported', 'A font needed by this page is unavailable');
                    for (const id of ids) {
                        installed.add(id); job.doc.fonts.add(id);
                        try { await this.provideFont(slot, id, signal, generation); notePdfFontProvided(job.doc.key, id); }
                        catch {
                            if (signal.aborted) throw abortError();
                            throw new PdfEngineError('NotSupported', 'A font needed by this page is unavailable');
                        }
                    }
                    signal.throwIfAborted();
                }
            }
            if (job.settled || signal.aborted) throw abortError();
            if (job.op === 'page.tile') {
                const args = payload as PageTileArgs;
                if (job.doc.rasterFailures.has(args.page)) throw new PdfEngineError('PageError', 'This page could not be drawn. Retry to try it again.');
                const { imageRegions: regionReply, withRegions: _asked, ...reply } = record(result, Object.keys(result as object));
                if (withRegions) {
                    if (regionReply === undefined) invalidPdfReply();
                    const regions = imageRegions(regionReply);
                    if (!job.doc.regionsReady.has(args.page)) { setPdfPageRegions(job.doc.key, args.page, regions); job.doc.regionsReady.add(args.page); }
                } else if (regionReply !== undefined) invalidPdfReply();
                result = validators.tile(reply, args);
                if (!validTile(result, args)) throw new PdfEngineError('EngineBroken', 'Invalid PDF tile reply');
                reportMemory(slot.client, result.heapBytes);
                auditCount('pdf-pool', 'tile-ms', 1, { load: Math.round(result.ms.load), render: Math.round(result.ms.render), copy: Math.round(result.ms.copy) });
                observePdfPageTile(job.doc.key, args.page, result);
                const before = slot.heapBytes; slot.heapBytes = Math.max(slot.heapBytes, result.heapBytes); this.drainOver(slot);
                const key = pageKey(job.doc.key, args.page);
                const footprint = Math.max(this.footprints.get(key) ?? 0, result.heapBytes - before);
                this.footprints.set(key, footprint); job.doc.footprint = Math.max(job.doc.footprint, footprint);
                slot.pages.add(key);
                if (!slot.tiles++) auditCount('pdf-pool', 'spawn-to-first-tile', 1, { ms: Math.round(performance.now() - slot.spawnedAt) });
                if (job.settled || signal.aborted) throw abortError();
                this.credits.publish(result, release!); release = null;
            } else {
                result = await this.validateResult(slot, job, result, signal);
                if (signal.aborted || job.settled) throw abortError();
                if (Number.isSafeInteger(page)) {
                    const key = pageKey(job.doc.key, page as number);
                    if (job.op === 'page.release') slot.pages.delete(key); else slot.pages.add(key);
                }
            }
            return result;
        })();
        job.posted = task;
        let requeue = false;
        void task.then(value => {
            if (attempt.preempted || job.settled || job.signal.aborted) {
                if (job.op === 'page.tile') this.credits.release(value as PageTileResult);
                if (attempt.preempted && !job.settled && !job.signal.aborted) requeue = true;
                else if (!job.settled) this.finish(job, abortError());
            } else {
                if (job.op === 'page.tile') job.doc.drawn = true;
                this.finish(job, undefined, value);
            }
        }, error => {
            if (!attempt.preempted && !job.settled && !job.signal.aborted && rasterFailurePage !== undefined && job.rasterEpoch === job.doc.rasterEpoch) {
                job.doc.rasterFailures.add(rasterFailurePage);
            }
            this.syncGeneration(slot);
            if (attempt.preempted && !job.settled && !job.signal.aborted) requeue = true;
            else if (!job.settled && this.workerFailure(error) && (this.blameless(error) || (this.recordDeath(job, error) && job.attempts++ < 1))) {
                requeue = true;
                if (slot.client.state === 'failed') slot.client.reset();
            } else if (!job.settled && error instanceof Error && error.name === 'SourceUnreadable' && job.sourceRetries++ < 1) {
                requeue = true; this.dropFailedOpen(slot, job.doc, usedOpen);
            } else this.finish(job, error);
        }).finally(() => {
            release?.(); slot.inFlight--; if (!slot.inFlight) slot.idleAt = Date.now();
            if (job.priority <= 1) slot.wantedAt = Date.now();
            if (job.attempt === attempt) job.attempt = undefined;
            if (requeue && !job.settled && !job.signal.aborted) {
                job.posted = undefined; job.slot = undefined;
                // Preempted, it waits again, so its deadline starts again at its next dispatch. Kept, a page's emphasis
                // probe preempted ~720 times by a whole-book find ran out of time, and that Deadline, counted as a worker
                // death twice, quarantined the page ("This page could not be drawn") with nothing wrong with it.
                if (attempt.preempted) { clearTimeout(job.timer); job.timer = undefined; job.deadline = undefined; job.preemptions++; }
            }
            this.maintain(); this.pump();
        });
    }
    // A worker's source that failed a read stays failed (it cannot tell a refused read from bytes that changed), so that
    // worker's open of the document is closed and the job runs once more on a fresh open of the document's current bytes:
    // the stable copy once adopted. Failed for good, a helper worker's open made every page routed to it "could not be
    // drawn" until Retry (measured, 425 MB book: 7 helper opens failed within 1 s, each failing the page it was opened for).
    private dropFailedOpen(slot: Slot, doc: Doc, used: Promise<DocInfo> | undefined): void {
        if (!used || slot.opens.get(doc.key) !== used) return;
        slot.opens.delete(doc.key); slot.openRequests.delete(doc.key); slot.needed.delete(doc.key); slot.read.delete(doc.key); slot.ready.delete(doc.key);
        for (const key of slot.pages) if (key.startsWith(doc.key + '\0')) slot.pages.delete(key);
        // Posted now, before the requeued job can post its open: requests reach the worker in order.
        void slot.client.request('doc.close', { docKey: doc.key }, { priority: 0, cpu: 'light', deadlineMs: 60_000, generation: slot.generation }).catch(() => {});
    }
    private provideFont(slot: Slot, id: PdfFontId, signal: AbortSignal, generation = slot.generation): Promise<void> {
        if (generation !== slot.generation) return Promise.reject(new WorkerHostError('WorkerRestarted', 'The PDF worker restarted'));
        let pending = slot.fonts.get(id);
        if (!pending) {
            pending = (async () => {
                const blob = await pdfFontCache.load(id, signal);
                const bytes = await blob.arrayBuffer(); signal.throwIfAborted();
                const result = await slot.client.request('font.provide', { id, bytes },
                    { priority: 0, signal, transfer: [bytes], cpu: 'light', deadlineMs: 60_000, generation });
                const reply = record(result, ['fontEpoch']);
                const epoch = integer(reply.fontEpoch, 1, 14);
                if (epoch < slot.fontEpoch) invalidPdfReply();
                slot.fontEpoch = epoch;
            })();
            slot.fonts.set(id, pending);
            const installed = pending;
            void pending.catch(() => { if (slot.fonts.get(id) === installed) slot.fonts.delete(id); });
        }
        const shared = pending;
        return waitFor(shared, signal).catch(error => {
            if (!signal.aborted && isCancellation(error)) {
                if (slot.fonts.get(id) === shared) slot.fonts.delete(id);
                return this.provideFont(slot, id, signal, generation);
            }
            throw error;
        });
    }
    private async validateResult(slot: Slot, job: Job, value: unknown, signal: AbortSignal): Promise<unknown> {
        const page = job.args.page as number;
        switch (job.op) {
            case 'page.geometry': return rememberGeometry(job.doc, value, page);
            case 'page.text': {
                return rebuildPdfTextReply(value, { docKey: job.doc.key, page, detail: job.args.detail as PdfTextDetail,
                    geometry: job.doc.geometry.get(page) }, signal);
            }
            case 'page.links': {
                const geometry = job.doc.geometry.get(page);
                if (!geometry) invalidPdfReply();
                return validators.links(value, geometry, job.doc.info!.pageCount);
            }
            case 'doc.outline': return validators.outline(value, job.doc.info!.pageCount);
            case 'doc.inspectInk': return validatePdfInkInspection(value);
            case 'doc.inspectLegacyInk': return validatePdfLegacyInspection(value);
            case 'doc.inkMedia': return validatePdfInkMedia(value);
            case 'doc.fingerprint': {
                const data = record(value, ['sha256', 'size']);
                if (typeof data.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(data.sha256)) invalidPdfReply();
                return { sha256: data.sha256, size: integer(data.size, 1, 0x7fffffff) };
            }
            case 'doc.attachment': return validators.attachmentBytes(value, job.args.maxBytes as number);
            case 'page.release': return record(value, []);
            case 'page.complexity': {
                const keys = ['objects', 'textObjects', 'imageObjects', 'imagePixels', 'pathObjects', 'formObjects'] as const;
                const data = record(value, keys);
                return Object.fromEntries(keys.map(key => [key, integer(data[key], 0, Number.MAX_SAFE_INTEGER)]));
            }
            case 'worker.stats': {
                const data = record(value, ['heapBytes', 'docs', 'pagesLoaded', 'blockCacheBytes']);
                const heapBytes = integer(data.heapBytes, 0, 1024 ** 3);
                slot.heapBytes = heapBytes; reportMemory(slot.client, heapBytes);
                return { heapBytes, docs: integer(data.docs, 0, 100_000), pagesLoaded: integer(data.pagesLoaded, 0, 100_000),
                    blockCacheBytes: integer(data.blockCacheBytes, 0, 1024 ** 3) };
            }
            case 'page.emphasisProbe': {
                const args = { ...job.args, docKey: job.doc.key } as PdfArgs<'page.emphasisProbe'>;
                const result = validatePdfProbe(value, args), geometry = job.doc.geometry.get(page);
                if (!geometry) invalidPdfReply();
                const planned = planEmphasisProbeGeometry(geometry.width, geometry.height, Math.min(args.maxPixels, 1_000_000), 2046);
                if (!planned.ok || result.probe.scale !== planned.geometry.scale || result.probe.w !== planned.geometry.w ||
                    result.probe.h !== planned.geometry.h) invalidPdfReply();
                return result;
            }
            default: invalidPdfReply();
        }
    }
    private workerFailure(error: unknown): boolean { return error instanceof Error && ['WorkerCrashed', 'WorkerDied', 'WorkerFailed', 'Deadline', 'WorkerRestarted'].includes(error.name); }
    // One death is blamed once, and a page's deaths are its own. Every waiter on a shared request (a document's open, a
    // page's image regions, a font) gets that request's one error, and a page's other jobs were already in flight when it
    // was quarantined: counted each time, one page too heavy to load cost 4 deaths in 4 s, and a second one three pages on
    // failed the whole document (measured, 12-page book: every page after the second "could not be drawn"). A page's
    // deaths quarantine that page; the document fails on deaths of its own work, or on three pages dying before any drew.
    // One crash is also one death of each page and document it took down, however many of their requests it was carrying: a
    // worker killed as hung with two tiles of the page on screen in flight quarantined that page at once, blank under "Page 160
    // could not be drawn" with Retry, after the 1-worker profile's renderer was held 25 s (2 of 2 runs), and three requests of a
    // book not yet drawn failed the whole document.
    private blameless(error: unknown): boolean { return bystander(error) || restarted(error) || (error instanceof Error && this.blamed.has(error)); }
    private readonly crashDeaths = new WeakMap<Error, Set<string>>();
    private firstOfCrash(error: unknown, key: string): boolean {
        const crash = error instanceof Error && error.name === 'WorkerCrashed' && error.cause instanceof Error ? error.cause : undefined;
        if (!crash) return true;
        let counted = this.crashDeaths.get(crash);
        if (!counted) this.crashDeaths.set(crash, counted = new Set());
        if (counted.has(key)) return false;
        counted.add(key);
        return true;
    }
    private recordDeath(job: Job, error: unknown): boolean {
        if (error instanceof Error) this.blamed.add(error);
        const page = job.args.page;
        if (Number.isSafeInteger(page)) {
            const key = pageKey(job.doc.key, page as number);
            if (this.quarantined.has(key)) return false;
            if (!this.firstOfCrash(error, key)) return true;
            const count = (this.pageDeaths.get(key) ?? 0) + 1;
            this.pageDeaths.set(key, count); if (count >= 2) { this.quarantined.add(key); failPdfPage(job.doc.key, page as number, 'quarantined', 'This page could not be drawn. Retry to try it once more.'); return false; }
            if (job.doc.drawn) return true;
        }
        if (!this.firstOfCrash(error, job.doc.key)) return true;
        const now = Date.now(), failures = (this.deaths.get(job.doc.key) ?? []).filter(t => now - t < 60_000); failures.push(now); this.deaths.set(job.doc.key, failures);
        if (failures.length >= 3) { this.failedDocs.add(job.doc.key); return false; }
        return true;
    }
    reprioritise(promise: Promise<unknown>, priority: Priority): void {
        const job = this.jobs.get(promise); if (!job || job.settled) return;
        job.priority = priority;
        if (job.slot) {
            this.promoteOpen(job.slot, job.doc.key, priority);
            if (job.posted) job.slot.client.reprioritise(job.posted, priority);
            const wanted = priority <= 1 ? job : this.queue.find(item => item.slot === job.slot && !item.settled && item.priority <= 1);
            if (wanted) this.preemptLower(job.slot, wanted);
        }
        this.pump();
    }
    releaseTile(result: PageTileResult): void { this.credits.release(result); }
    async adoptSource(doc: Doc, blob: Blob): Promise<void> {
        if (!(blob instanceof Blob) || (typeof File !== 'undefined' && blob instanceof File) || blob.size !== doc.blob.size) throw new PdfEngineError('RangeError', 'Invalid PDF source copy');
        if (doc.closing || doc.blob === blob || this.disposed) return;
        doc.blob = blob;
        await Promise.allSettled(this.slots.filter(slot => slot.opens.has(doc.key)).map(async slot => {
            const generation = slot.generation;
            await slot.opens.get(doc.key);
            if (slot.generation !== generation || !slot.opens.has(doc.key) || doc.closing) return;
            record(await slot.client.request<unknown>('doc.adoptSource', { docKey: doc.key, source: blob, size: blob.size },
                { priority: 1, cpu: 'light', signal: doc.controller.signal, deadlineMs: 60_000, generation }), []);
        }));
    }
    async release(lease: Lease): Promise<void> {
        const doc = lease.doc; doc.leases.delete(lease); doc.refs--;
        if (doc.refs > 0) return;
        // A StrictMode cleanup may reacquire the same immutable document in the
        // next effect; only final ownership loss is a native doc.close.
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        if (doc.refs > 0 || this.docs.get(doc.key) !== doc) return;
        doc.closing = true;
        doc.controller.abort();
        await Promise.allSettled([...doc.pending]);
        await Promise.allSettled(this.slots.map(async slot => {
            slot.needed.delete(doc.key);
            slot.openRequests.delete(doc.key); slot.read.delete(doc.key); slot.ready.delete(doc.key);
            for (const key of slot.pages) if (key.startsWith(doc.key + '\0')) slot.pages.delete(key);
            const opening = slot.opens.get(doc.key), generation = slot.generation;
            if (!opening) return;
            await opening.catch(() => undefined);
            if (slot.opens.get(doc.key) !== opening || slot.generation !== generation) return;
            slot.opens.delete(doc.key); slot.ready.delete(doc.key);
            slot.openRequests.delete(doc.key);
            slot.needed.delete(doc.key);
            await slot.client.request('doc.close', { docKey: doc.key }, { priority: 0, cpu: 'light', deadlineMs: 60_000, generation });
        }));
        if (this.docs.get(doc.key) === doc) {
            this.docs.delete(doc.key);
            this.deaths.delete(doc.key); this.failedDocs.delete(doc.key);
            for (const key of this.footprints.keys()) if (key.startsWith(doc.key + '\0')) this.footprints.delete(key);
            for (const key of this.pageDeaths.keys()) if (key.startsWith(doc.key + '\0')) this.pageDeaths.delete(key);
            for (const key of this.quarantined) if (key.startsWith(doc.key + '\0')) this.quarantined.delete(key);
            releasePdfFontProfile(doc.key); releasePdfPageQuality(doc.key); releasePdfPageStatus(doc.key);
        }
        this.maintain();
    }
    // Idle workers are shed for memory only at rest: no wanted work for REST_MS. Shed while a person scrolls, the worker
    // drawing the fling went at the moment its pages were wanted (at 1 GiB the second worker was retired 0.43-0.8 s into
    // a fling and never regrown). Shed first: drawing workers before text workers (a text worker comes back only by reading
    // the structure tree again), and of those the one a fresh worker would come back smallest from. A drawing worker shed
    // for memory while its document is in use is replaced by a fresh one that opens it at once. The text worker of a
    // document on screen is kept through rests and over the budget: shed, the next text read (the text mirror after every
    // scroll) paid the whole tree again on a worker that was drawing (412 MiB alone fills a 512 MiB pool, so it went at
    // every rest); it still goes when it has grown past its share by RECLAIM_MIN_BYTES of page caches, or drains.
    private maintain(): void {
        if (this.disposed) return;
        this.moveOffStalled();
        const now = Date.now(), visible = [...this.docs.values()].some(doc => [...doc.leases].some(lease => lease.visible && !lease.closed));
        const resting = now - this.wantedAt >= REST_MS, active = now - this.wantedAt < ACTIVE_MS;
        const ceiling = recycleCeiling(this.budget, this.width()), text = this.textSlots();
        const reclaimable = (slot: Slot) => this.held(slot) - slot.baselineBytes;
        const idle = this.slots.filter(slot => !slot.inFlight && !slot.replaces && !slot.warming.size)
            .sort((a, b) => Number(text.has(a)) - Number(text.has(b)) || reclaimable(b) - reclaimable(a));
        const replenish = new Set<Doc>(), shown = new Set<Slot>();
        for (const doc of this.docs.values()) if (doc.textSlot && text.has(doc.textSlot) && [...doc.leases].some(lease => lease.visible && !lease.closed)) shown.add(doc.textSlot);
        for (const slot of idle) {
            // Over its share, a slot goes only once it has rested (a sequential find leaves it idle between every two pages)
            // and only for what a fresh worker would not pay again; over the budget, the pool sheds workers but keeps one.
            const textHeld = [...text].reduce((sum, item) => sum + (this.slots.includes(item) ? this.held(item) : 0), 0);
            const over = text.has(slot) ? textHeld > this.budget : this.totalHeap() > textHeld + this.drawingBudget().budget;
            const reason = slot.draining ? 'drained'
                : resting && this.held(slot) > ceiling && reclaimable(slot) >= RECLAIM_MIN_BYTES && now - slot.idleAt >= 2_000 ? 'ceiling'
                : resting && this.slots.length > 1 && over && !shown.has(slot) ? 'budget'
                : this.slots.length > 1 && now - slot.idleAt >= 20_000 && !shown.has(slot) ? 'idle'
                : !visible && now - slot.idleAt >= 60_000 && now >= slot.warmUntil ? 'hidden' : undefined;
            if (!reason) continue;
            auditCount('pdf-pool', `retire:${reason}`);
            if (reason !== 'idle' && reason !== 'hidden' && active && !text.has(slot)) {
                for (const key of slot.opens.keys()) { const doc = this.docs.get(key); if (doc && !doc.closing && [...doc.leases].some(lease => lease.visible && !lease.closed)) replenish.add(doc); }
            }
            this.retire(slot);
        }
        for (const doc of replenish) if (this.roomFor(doc)) this.preopen(this.slot(), doc);
        if (!this.slots.length && this.timer) { clearInterval(this.timer); this.timer = undefined; }
    }
    private retire(slot: Slot): void {
        slot.retiring = true; const at = this.slots.indexOf(slot); if (at >= 0) this.slots.splice(at, 1);
        if (slot.replaces?.replacement === slot) slot.replaces.replacement = undefined;
        for (const doc of this.docs.values()) {
            if (doc.textSlot === slot) doc.textSlot = undefined;
            for (const [page, entry] of doc.homes) if (entry.slot === slot) doc.homes.delete(page);
        }
        slot.client.dispose();
    }
    async writer(options: { signal?: AbortSignal } = {}): Promise<PdfWriterSession> {
        if (this.disposed || options.signal?.aborted) throw abortError();
        const previous = this.writerTail;
        let releaseTurn!: () => void;
        const turn = new Promise<void>(resolve => { releaseTurn = resolve; });
        this.writerTail = previous.then(() => turn);
        try { await waitFor(previous, options.signal); }
        catch (error) { releaseTurn(); throw error; }
        if (this.disposed || options.signal?.aborted) { releaseTurn(); throw abortError(); }
        const id = ++this.nextSlot;
        const client = pdfClient(this.options, `pdf-writer-${this.serial}-${id}`, 'writer', id);
        this.writers.add(client);
        let closed = false, nativeReleased = false;
        const lifetime = new AbortController();
        const sources = new Map<string, WriterOperations['writer.prepareSource']['result'] & { source: WriterOperations['writer.prepareSource']['args']['source'] }>();
        const stages = new Map<string, { sourceFingerprint: string; pageCount: number; revision: number; formatId: string }>();
        const releaseNative = () => {
            if (nativeReleased) return;
            nativeReleased = true;
            this.writers.delete(client); client.dispose(); sources.clear(); stages.clear(); releaseTurn();
        };
        const close = async () => {
            if (closed) return;
            closed = true; lifetime.abort(); options.signal?.removeEventListener('abort', abort); releaseNative();
        };
        const abort = () => { void close(); };
        options.signal?.addEventListener('abort', abort, { once: true });
        return {
            request: async <K extends keyof WriterOperations>(op: K, args: WriterOperations[K]['args'], requestOptions: PdfRequestOptions) => {
                if (closed || nativeReleased || this.disposed) throw abortError();
                const signal = AbortSignal.any([lifetime.signal, ...(options.signal ? [options.signal] : []), ...(requestOptions.signal ? [requestOptions.signal] : [])]);
                const notebookInput = op === 'writer.buildNotebook' ? args as WriterOperations['writer.buildNotebook']['args'] : undefined;
                const notebookSpec = notebookInput ? notebookOutputSpec(notebookInput) : undefined;
                const notebookIdentity = notebookInput ? notebookInput.kind === 'pre-emitted'
                    ? { ...notebookInput, notebookSource: { path: notebookSpec!.path }, pages: notebookInput.pages.map(page => ({ ...page })) }
                    : { ...notebookInput, notebookSource: { path: notebookSpec!.path }, pages: notebookInput.pages.map(page => ({ ...page })) } : undefined;
                const verifyInput = op === 'writer.verifyNotebookOutput' ? args as WriterOperations['writer.verifyNotebookOutput']['args'] :
                    op === 'writer.verifyUnsignedCopy' ? args as WriterOperations['writer.verifyUnsignedCopy']['args'] :
                        op === 'writer.verifyRotation' ? args as WriterOperations['writer.verifyRotation']['args'] : undefined;
                if (verifyInput && (!(verifyInput.bytes instanceof ArrayBuffer) || !verifyInput.bytes.byteLength)) throw new Error('Invalid notebook verification bytes');
                const verifyLength = verifyInput?.bytes.byteLength;
                const value = await client.request<unknown>(op, args, { ...requestOptions, signal, cpu: 'governed',
                    ...(verifyInput ? { transfer: [verifyInput.bytes] } : {}),
                    deadlineMs: Math.min(requestOptions.deadlineMs ?? 120_000, 120_000), terminateOnDeadline: true });
                if (closed || nativeReleased || this.disposed) throw abortError();
                signal.throwIfAborted();
                const result = validatePdfWriterReply(op, value, args);
                if (op === 'writer.prepareSource') {
                    const output = result as WriterOperations['writer.prepareSource']['result'];
                    sources.set(output.writerSession, { ...output, source: (args as WriterOperations['writer.prepareSource']['args']).source });
                } else if (op === 'writer.stageAnnotated') {
                    const input = args as WriterOperations['writer.stageAnnotated']['args'];
                    const output = result as WriterOperations['writer.stageAnnotated']['result'];
                    const prepared = sources.get(input.writerSession);
                    const engine = prepared?.source.geometryEngine, actual = output.geometryEngine;
                    if (!prepared || !engine || output.sourceFingerprint !== prepared.sourceFingerprint ||
                        actual.id !== engine.id || actual.build !== engine.build || actual.generation !== engine.generation ||
                        !Array.isArray(input.geometries) || input.geometries.length !== prepared.inspection.geometries.length ||
                        !prepared.inspection.geometries.every((page, index) => sameGeometry(input.geometries[index], page))) invalidPdfReply();
                    stages.set(output.stageId, { sourceFingerprint: prepared.sourceFingerprint, pageCount: prepared.inspection.pageCount, revision: input.revision, formatId: prepared.source.formatId });
                } else if (op === 'writer.finishAnnotated') {
                    const input = args as WriterOperations['writer.finishAnnotated']['args'];
                    const output = result as WriterOperations['writer.finishAnnotated']['result'];
                    const staged = stages.get(input.stageId); stages.delete(input.stageId);
                    if (!staged || staged.sourceFingerprint !== output.sourceFingerprint || staged.pageCount !== output.verification.pageCount || staged.revision !== output.revision ||
                        input.attachments.some(entry => entry.role === 'editable' && entry.format !== staged.formatId)) invalidPdfReply();
                } else if (op === 'writer.verifyNotebookOutput' || op === 'writer.verifyUnsignedCopy' || op === 'writer.verifyRotation') {
                    if ((result as WriterOperations['writer.verifyNotebookOutput']['result'] | WriterOperations['writer.verifyUnsignedCopy']['result'] | WriterOperations['writer.verifyRotation']['result']).bytes.byteLength !== verifyLength) invalidPdfReply();
                } else if (op === 'writer.release') sources.delete((args as WriterOperations['writer.release']['args']).writerSession);
                if (op === 'writer.finishAnnotated') await verifyPdfWriterOutput(op,
                    args as WriterOperations['writer.finishAnnotated']['args'], result as WriterOperations['writer.finishAnnotated']['result'], signal);
                else if (op === 'writer.buildNotebook') {
                    const output = result as WriterOperations['writer.buildNotebook']['result'];
                    await verifyPdfWriterOutput(op, notebookIdentity!, output, signal);
                    const length = output.bytes.byteLength, hash = await hashNotebookOutput(output.bytes, signal);
                    signal.throwIfAborted();
                    if (closed || this.disposed) throw abortError();
                    releaseNative();
                    const verifier = await this.writer({ signal });
                    try {
                        signal.throwIfAborted();
                        const proof = await verifier.request('writer.verifyNotebookOutput',
                            { bytes: output.bytes, notebookSource: { path: notebookSpec!.path } }, { priority: requestOptions.priority, signal });
                        signal.throwIfAborted();
                        if (proof.bytes.byteLength !== length || proof.path !== notebookSpec!.path || proof.sha256 !== hash) invalidPdfReply();
                        verifyNotebookGeometry(notebookSpec!, proof.geometries);
                        if (await hashNotebookOutput(proof.bytes, signal) !== hash) invalidPdfReply();
                        signal.throwIfAborted();
                        if (closed || this.disposed) throw abortError();
                        output.bytes = proof.bytes;
                    } finally { await verifier.close(); }
                }
                signal.throwIfAborted();
                if (closed || this.disposed) throw abortError();
                return result;
            },
            reprioritise: (promise, priority) => client.reprioritise(promise, priority), close,
        };
    }
    warm(): void {
        if (this.disposed || this.slots.some(slot => !slot.retiring)) return;
        const slot = this.slot();
        slot.warmUntil = Date.now() + WARM_HOLD_MS;
        void slot.client.request<unknown>('worker.stats', {}, { priority: 3, deadlineMs: 60_000 }).then(value => {
            const stats = validatePdfWorkerStats(value);
            slot.heapBytes = stats.heapBytes; reportMemory(slot.client, stats.heapBytes);
        }).catch(() => {});
    }
    async stats(): Promise<readonly PdfWorkerStats[]> {
        return Promise.all(this.slots.map(async slot => {
            const value = await slot.client.request<unknown>('worker.stats', {}, { priority: 3, deadlineMs: 60_000 });
            const stats = validatePdfWorkerStats(value);
            slot.heapBytes = stats.heapBytes; reportMemory(slot.client, stats.heapBytes);
            return stats;
        }));
    }
    async retry(docKey: PdfDocKey): Promise<void> {
        this.options.broker.reset?.();
        const doc = this.docs.get(docKey);
        if (doc) { doc.rasterEpoch++; doc.rasterFailures.clear(); }
        clearPdfPageFailure(docKey);
        this.deaths.delete(docKey);
        this.failedDocs.delete(docKey);
        for (const key of this.quarantined) if (key.startsWith(docKey + '\0')) this.quarantined.delete(key);
        for (const key of this.pageDeaths.keys()) if (key.startsWith(docKey + '\0')) this.pageDeaths.delete(key);
        for (const slot of this.slots) if (slot.client.state === 'failed') slot.client.reset();
    }
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.unsubscribeArrivals(); this.unsubscribeAudit();
        if (this.timer) clearInterval(this.timer); if (this.growth) clearTimeout(this.growth); if (this.quietTimer) clearTimeout(this.quietTimer);
        for (const job of [...this.queue]) this.finish(job, abortError());
        for (const doc of this.docs.values()) { for (const lease of doc.leases) lease.invalidate(); releasePdfFontProfile(doc.key); releasePdfPageQuality(doc.key); releasePdfPageStatus(doc.key); }
        for (const slot of this.slots) slot.client.dispose();
        for (const writer of this.writers) writer.dispose();
        this.options.broker.dispose(); this.slots.length = 0; this.docs.clear(); this.writers.clear();
    }
}

class Lease implements PdfPoolDocument {
    private readonly controller = new AbortController();
    closed = false;
    visible = true;
    constructor(private readonly pool: Pool, readonly doc: Doc, readonly token: RenderToken) {}
    get signal(): AbortSignal { return this.controller.signal; }
    get docKey(): PdfDocKey { return this.doc.key; }
    get source(): 'outer' | 'original' { return this.doc.source; }
    peekGeometry(page: number): Readonly<PageGeometry> | undefined { return this.closed ? undefined : this.doc.geometry.get(page); }
    get info(): Readonly<DocInfo> { if (!this.doc.info) throw new PdfEngineError('NotFoundError', 'PDF is not open'); return this.doc.info; }
    async resolveGeometry(page: number, options: PdfRequestOptions): Promise<Readonly<PageGeometry>> {
        if (!Number.isSafeInteger(page) || page < 0 || page >= this.info.pageCount) throw new RangeError('Invalid PDF page');
        const cached = this.doc.geometry.get(page);
        if (cached) return cached;
        const result = await this.request('page.geometry', { page }, options);
        return rememberGeometry(this.doc, result, page);
    }
    request<K extends PdfDocumentOp>(op: K, args: WithoutDocKey<PdfArgs<K>>, options: PdfRequestOptions): Promise<PdfResult<K>> {
        return this.pool.enqueue<PdfResult<K>>(this.doc, this, op, args as Record<string, unknown>, options);
    }
    text(page: number, detail: PdfArgs<'page.text'>['detail'], options: PdfRequestOptions) { return this.request('page.text', { page, detail }, options); }
    tile(args: WithoutDocKey<PageTileArgs>, options: PdfRequestOptions) { return this.request('page.tile', args, options); }
    releaseTile(result: PageTileResult): void { this.pool.releaseTile(result); }
    retry(): Promise<void> { return this.closed ? Promise.reject(abortError()) : this.pool.retry(this.docKey); }
    adoptSource(blob: Blob): Promise<void> { return this.closed ? Promise.reject(abortError()) : this.pool.adoptSource(this.doc, blob); }
    renderPage(page: number, scale: number, options: PdfPageBitmapOptions): Promise<ImageBitmap> { return renderPdfPageBitmap(this, page, scale, options); }
    thumbnail(page: number, maxSidePx: number, options: Omit<PdfPageBitmapOptions, 'priority' | 'maxPixels'>): Promise<ImageBitmap> {
        const geometry = this.info.pages[page];
        if (!geometry) return Promise.reject(new RangeError('Invalid PDF page'));
        if (!Number.isFinite(maxSidePx) || maxSidePx <= 0) return Promise.reject(new RangeError('Invalid PDF thumbnail size'));
        const scale = maxSidePx / Math.max(geometry.width, geometry.height), maxPixels = Math.ceil(maxSidePx) ** 2;
        if (options.variant === 'emphasis') {
            if (!options.emphasis) return Promise.reject(new RangeError('Missing PDF emphasis profile'));
            return this.renderPage(page, scale, { ...options, variant: 'emphasis', emphasis: options.emphasis, priority: 3, maxPixels });
        }
        return this.renderPage(page, scale, { ...options, variant: 'plain', emphasis: undefined, priority: 3, maxPixels });
    }
    links(page: number, options: PdfRequestOptions) { return this.request('page.links', { page }, options); }
    outline(options: PdfRequestOptions) { return this.request('doc.outline', {}, options); }
    complexity(page: number, options: PdfRequestOptions) { return this.request('page.complexity', { page }, options); }
    probe(args: Omit<PdfArgs<'page.emphasisProbe'>, 'docKey'>, options: PdfRequestOptions) { return this.request('page.emphasisProbe', args, options); }
    attachment(index: number, maxBytes: number, options: PdfRequestOptions) { return this.request('doc.attachment', { index, maxBytes }, options); }
    releasePage(page: number): void { void this.request('page.release', { page }, { priority: 3 }).catch(() => {}); }
    reprioritise(promise: Promise<unknown>, priority: Priority): void { this.pool.reprioritise(promise, priority); }
    setVisible(visible: boolean): void { this.visible = visible; }
    invalidate(): void { if (!this.closed) { this.closed = true; this.controller.abort(); } }
    async close(): Promise<void> { if (this.closed) return; this.invalidate(); await this.pool.release(this); }
}

export function createPdfPool(options: PdfPoolOptions): PdfPool { return new Pool(options); }
