import { pageAt, pagePresentation, renderTokenKey } from '../../platform/render';
import type { ByteLease, FrameBudget, GfxDevice, GpuPass, GpuReleaseReason, Layer, LayerHost, MirrorView, PageStack, Rect, TextureHandle, ViewState } from '../../platform/render';
import type { PdfMirrorPixels, PdfSessionMirrors } from './tileMirror';
import type { PdfVersionBridge } from './versionBridge';
import type { BorrowedMirror } from '../../platform/render';
import { covers, intersects } from './coverage';
import { PdfTileCache } from './tileCache';
import { createTileTexture, PdfTexturePool, type PooledTexture } from './texturePool';
import { planPdfTileDemand, PREVIEW_AHEAD_MAX_VIEWPORTS, PREVIEW_LATENCY_S, PREVIEW_LOOKAHEAD_S, PREVIEW_MAX_EDGE } from './tileDemand';
import type { PdfDemandInput, PdfFrameDemand, PdfTileRequest, PdfViewDemand } from './tileDemand';
import { getPdfFontEpoch, pdfMirrorProfilePrefix, pdfVariantRevision } from '../fonts/profiles';
import { pdfDocKey } from '../worker/protocol';
import { consumePdfTileArrival, forgetPdfTileArrival, isPdfTileUniform, pdfTileUniformColour } from '../pool/arrivalWindow';
import { auditCount, auditDrawn, auditTape, renderAuditEnabled } from '../../platform/render/renderAudit';
import { MIRROR_PROGRESS_REASON } from '../../platform/render/constants';
import { QuadList } from './quadList';
import { isCancellation } from '../../platform/workers/envelope';

/** The pool returns the requested cell plus its one-pixel apron. Ownership of
 * every returned bitmap transfers to this layer, including cancelled replies. */
export interface PdfTileProducer {
    render(request: PdfTileRequest, signal: AbortSignal): Promise<ImageBitmap>;
    /** The request, still in flight, is now wanted (its page is on screen or the motion reaches it soon): send it at the
     * wanted priority if it went at prefetch's. Required, so a wrapper cannot drop it: one that forwarded only `render` left every
     * promotion short of the pool. */
    promote(request: PdfTileRequest): void;
}

export interface PdfLayerMirror {
    readonly store: PdfSessionMirrors;
    view(view: ViewState): MirrorView | null;
}

interface MirrorJob {
    readonly key: string;
    readonly view: MirrorView;
    readonly entries: readonly Entry[];
    readonly ids: string[];
    readonly lowIds: Set<string>;
    index: number;
    pending: boolean;
}

interface Entry {
    readonly request: PdfTileRequest;
    lease: ByteLease | null;
    readonly controller: AbortController;
    /** When it was asked for (performance.now()). */
    readonly asked: number;
    settled?: boolean;
    bitmap?: ImageBitmap;
    texture?: PooledTexture;
    drawnFrame?: number;
    /** Sent at the pool's wanted priority (0/1), at its ask or since a later plan promoted it. */
    wanted?: boolean;
    /** A preview asked while a paced wheel scroll's route was read ahead off the wheel's pace (`PaceRoutePoint.read`): kept unlanded
     *  only while a route keeps it (`routeQueue`). */
    routed?: boolean;
    auditDrawnAt?: number;
    auditUniform?: boolean;
    solid?: Uint8Array;
    used: number;
}

const SOLID_SOURCE: Readonly<Rect> = Object.freeze({ x: 0, y: 0, width: 1, height: 1 });

const NO_BOXES: readonly Readonly<Rect>[] = [];

const MIRROR_VERSION_LIMIT = 256;

function mirrorVersionKey(view: MirrorView, request: PdfTileRequest): string {
    return JSON.stringify([view.geometryDigest, view.contentRevision, request.text]);
}

function clipped(box: Readonly<Rect>, viewport: Readonly<Rect>): Rect | null {
    const x = Math.max(box.x, viewport.x), y = Math.max(box.y, viewport.y);
    const right = Math.min(box.x + box.width, viewport.x + viewport.width);
    const bottom = Math.min(box.y + box.height, viewport.y + viewport.height);
    return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

const identities = new WeakMap<object, number>();
let nextIdentity = 1;
function identityOf(value: object | string): number {
    if (typeof value === 'string') { let hash = 7; for (let i = 0; i < value.length; i++) hash = Math.imul(hash, 31) + value.charCodeAt(i) | 0; return hash >>> 0; }
    let id = identities.get(value);
    if (id === undefined) { id = nextIdentity++; identities.set(value, id); }
    return id;
}
function scaleDiffers(scale: number, frame: number): boolean { return Math.abs(scale / frame - 1) > 1e-6; }
function coarserThan(scale: number, frame: number): boolean { return scale / frame < 1 - 1e-6; }

interface QuadMark { readonly x: number; readonly y: number; readonly width: number; readonly height: number; readonly stand: boolean }
const SLIVER = 1e-6;
const PIECE_LIMIT = 64;

/** The parts of `area` no rect of `cover` reaches, or null past PIECE_LIMIT pieces (the caller then takes the whole area). */
function uncoveredPieces(area: Readonly<Rect>, cover: readonly Readonly<Rect>[]): Rect[] | null {
    let pieces: Rect[] = [{ x: area.x, y: area.y, width: area.width, height: area.height }];
    for (const c of cover) {
        const next: Rect[] = [];
        for (const p of pieces) {
            const right = p.x + p.width, bottom = p.y + p.height;
            const x0 = Math.max(p.x, c.x), y0 = Math.max(p.y, c.y);
            const x1 = Math.min(right, c.x + c.width), y1 = Math.min(bottom, c.y + c.height);
            if (x1 - x0 <= SLIVER || y1 - y0 <= SLIVER) { next.push(p); continue; }
            if (y0 - p.y > SLIVER) next.push({ x: p.x, y: p.y, width: p.width, height: y0 - p.y });
            if (bottom - y1 > SLIVER) next.push({ x: p.x, y: y1, width: p.width, height: bottom - y1 });
            if (x0 - p.x > SLIVER) next.push({ x: p.x, y: y0, width: x0 - p.x, height: y1 - y0 });
            if (right - x1 > SLIVER) next.push({ x: x1, y: y0, width: right - x1, height: y1 - y0 });
        }
        pieces = next;
        if (!pieces.length) return pieces;
        if (pieces.length > PIECE_LIMIT) return null;
    }
    return pieces;
}

function leavesUncovered(area: Readonly<Rect>, cover: readonly Readonly<Rect>[]): boolean {
    const pieces = uncoveredPieces(area, cover);
    return pieces === null || pieces.length > 0;
}

const TILE_EDGE = 514;

const ZOOM_GESTURE_GAP_MS = 150;
/** The longest a resting view keeps its old picture while the new one's pages are still missing (End, a page jump, a zoom key):
 * long enough for a warm worker's first tiles, never so long that a worker being replaced leaves the old page up for seconds. */
const HOLD_MAX_MS = 150;
const STILL: Readonly<{ x: number; y: number }> = Object.freeze({ x: 0, y: 0 });
const ZOOM_GESTURE_HOLD = 1;
const ZOOM_GESTURE_HOLD_MAX_MS = 48;
const ZOOM_GESTURE_HOLD_FROM_STEP = 3;
// Rasters in flight from one layer, moving or not: at 3 moving / 4 resting the layer was full in ~90% of prepares while four wasm
// workers scale linearly (11.6 / 22.5 / 43.8 full DPR-2 pages/s on 1/2/4 workers); the pool queues what its workers cannot take.
const RASTERS_IN_FLIGHT = 8;
// A zoom counts as still changing this long after its last step: moving tiles take the quantized motion levels meanwhile.
const ZOOM_ACTIVE_MS = 300;
// Under this speed a moving view's visible sharp tiles get the rest upload grant: the end of a decaying fling sharpens before it stops.
const SLOW_VIEWPORTS_PER_S = 1;
const PREVIEW_UPLOADS_PER_FRAME = 2;
// The measured preview latency moves a quarter of the way to each landed preview's, inside these bounds (seconds).
const PREVIEW_LATENCY_WEIGHT = 0.25, PREVIEW_LATENCY_MIN_S = 0.03, PREVIEW_LATENCY_MAX_S = 0.3;
// How often previews land while the renderers are kept busy with them (the next was already asked when one landed): their
// throughput, which a paced wheel scroll's route plan spaces its pages by (`tileDemand.ts`).
const PREVIEW_INTERVAL_S = 0.01, PREVIEW_INTERVAL_MAX_S = 0.2;
// Previews of pages left behind are kept, least recently used first out, up to these bytes (GPU textures / canvas2d bitmaps): a
// return to a page seen this session shows it at once, and a worker replaced meanwhile costs nothing to the picture.
const PREVIEW_KEEP_GPU_BYTES = 48 * 1024 * 1024, PREVIEW_KEEP_CPU_BYTES = 12 * 1024 * 1024;
const STANDIN_RELEASES_PER_TILE = 4;
// Uploads granted to visible sharp tiles at rest (or slow), above the frame's allowance: 30 tiles at ~1 a frame took ~500 ms. At
// rest 24 a frame, where at 8 tiles that had landed waited a frame more (a sweep sharp 100 → 86 ms after the stop; prepare stayed
// ≤ 2.9 ms a frame with 17 uploads in one); still moving (the slow end of a swipe), 8, so no frame of the motion carries more.
const REST_EXACT_UPLOAD_BYTES = 24 * TILE_EDGE * TILE_EDGE * 4, SLOW_EXACT_UPLOAD_BYTES = 8 * TILE_EDGE * TILE_EDGE * 4;

function drawableOn(entry: Entry, device: GfxDevice | null): boolean {
    return device ? entry.texture?.device === device || !!entry.bitmap : !!entry.bitmap;
}

function contentFamily(input: PdfFrameDemand): string {
    const { vaultEpoch, documentId, session } = input.token;
    return JSON.stringify([vaultEpoch, documentId, session, input.source, pdfVariantRevision(input.variant, input.fontEpoch ?? 0), input.geometryDigest]);
}

function mirrorViewKey(snapshot: MirrorView): string {
    return JSON.stringify([snapshot.token, snapshot.sourceRole, snapshot.contentRevision, snapshot.colourVersion,
        snapshot.geometryDigest, snapshot.nominalDpr, snapshot.view.camera, snapshot.view.viewport]);
}

function rect(request: PdfTileRequest): Rect {
    const c = request.tile.clip;
    return { x: c.left, y: c.top, width: c.right - c.left, height: c.bottom - c.top };
}

function project(box: Readonly<Rect>, page: Readonly<Rect>, view: ViewState): Rect {
    return projectInto(box, page, view, { x: 0, y: 0, width: 0, height: 0 });
}

function projectInto(box: Readonly<Rect>, page: Readonly<Rect>, view: ViewState, out: Rect): Rect {
    const scale = view.camera.z * view.viewport.dpr;
    const offset = pagePresentation(page, view).restOffsetDevice;
    out.x = (box.x - view.camera.x) * scale + offset.x;
    out.y = (box.y - view.camera.y) * scale + offset.y;
    out.width = box.width * scale;
    out.height = box.height * scale;
    return out;
}

function budgetRefusal(error: unknown): boolean {
    const code = (error as { code?: unknown } | null)?.code;
    return code === 'out-of-budget' || code === 'allocation';
}

export class PdfTileLayer implements Layer {
    declare readonly benchmarkRaster?: boolean;
    private readonly entries = new PdfTileCache<Entry>();
    private readonly failed = new Map<string, PdfTileRequest>();
    private readonly bridgeFailed = new Set<string>();
    private settledOrder: Entry[] | null = null;
    private readonly drawScratch: Entry[] = [];
    private readonly drawScratchRest: Entry[] = [];
    private drawMemo: { view: ViewState; order: Entry[] | null; device: GfxDevice | null; rasterScale: number; revision: number; version: number; exactLast: boolean;
        unready: boolean } | null = null;
    private readonly coverScratch = new Map<number, Rect[]>();
    private readonly hiddenScratch: boolean[] = [];
    private readonly readyScratch: boolean[] = [];
    private readonly pageScratch: number[] = [];
    private readonly retiring = new Set<Entry>();
    private readonly texturePool: PdfTexturePool;
    private tileBytes = 0;
    private readonly bridgeTextures = new Map<string, PooledTexture>();
    private bridgeReady = new Set<string>();
    private desired = new Set<string>();
    private framePlan: { readonly view: ViewState; readonly exactKeys: readonly string[] } | null = null;
    private preparedFrame = -1;
    private auditFrame: number | undefined;
    private sequence = 0;
    private contentRevision = 0;
    private pendingFrame = false;
    private frameTexture: { device: GfxDevice; handle: TextureHandle } | null = null;
    private disposed = false;
    private contentIdentity = '';
    private lastMotionScale: PdfDemandInput['previousMotionScale'];
    private motionScaleAt = 0;
    private lastRasterScale = 0;
    private scaleChangedAt = 0;
    private restGrant = 0;
    private previewLatency = PREVIEW_LATENCY_S;
    private previewInterval = PREVIEW_INTERVAL_S;
    private previewLandedAt: number | null = null;
    private slotWaiting = false;
    private zoomCadence = 0;
    private gestureSteps = 0;
    private drawVersion = 0;
    private presented = { version: -1, view: '', picture: 0, epoch: -1 };
    private latestDemand: PdfFrameDemand | null = null;
    private latestView: ViewState | null = null;
    private mirrorJob: MirrorJob | null = null;
    private mirrorKey = '';
    private criticalMemo: { view: ViewState; revision: number; value: boolean } | null = null;
    private mirrorSkipped = '';
    private mirrorTrimmed = '';
    private mirrorWaiting = false;
    private readonly drawnPages = new Map<number, Readonly<Rect>>();
    private drawnStack: Readonly<PageStack> | null = null;
    private standInMarks: QuadMark[] | null = null;
    private readonly mirrorIds = new Map<string, string>();
    private awaitingGpu = false;
    private awaitingCpu = false;
    private readonly paper = new QuadList();
    private readonly paperRect: Rect = { x: 0, y: 0, width: 0, height: 0 };
    private readonly tileQuad: { source: Rect; destination: Rect } = {
        source: { x: 0, y: 0, width: 0, height: 0 }, destination: { x: 0, y: 0, width: 0, height: 0 } };
    private coverCache: { readonly device: GfxDevice | null; readonly boxes: ReadonlyMap<number, readonly Readonly<Rect>[]> } | null = null;
    private holdSince: number | null = null;
    private shownRects: readonly Readonly<Rect>[] = NO_BOXES;
    /** canvas2d: the last `drawable` left in a bitmap this frame could not admit, because the hold rule still held it: that
     * frame is refused ('2d-prepare-required'), so it is not a shown picture. */
    private drewUnadmitted = false;
    /** canvas2d: how many of the last `drawable`'s entries, at its start, are sharp tiles drawn beneath their page's preview. */
    private underlay = 0;
    private readonly underScratch: boolean[] = [];

    // Motion is the frozen view's: the platform derives it from the camera itself, whatever moved it (wheel, keys, a glide, the
    // board's wheel pan), so every host and backend agrees on when a view moves and how fast.
    // A view that owes a paced wheel scroll (`wheelPace.ts`) moves, the way the debt points, though it may wait at the edge of its
    // pictures for a frame or two: read as resting, it planned the shown page's sharp tiles before the next page's preview.
    private demand(view: ViewState): PdfFrameDemand {
        const host = this.viewDemand(view), owed = host.owedScroll ?? 0;
        return { ...host, moving: view.moving || owed !== 0, velocity: view.velocity ?? STILL,
            direction: owed ? { x: 0, y: Math.sign(owed) } : view.direction ?? STILL };
    }

    constructor(private readonly host: LayerHost, private readonly producer: PdfTileProducer,
        private readonly viewDemand: (view: ViewState) => PdfViewDemand,
        private readonly isCurrent: () => boolean,
        private readonly onError: (error: unknown, request: PdfTileRequest | null) => void,
        private readonly mirror?: PdfLayerMirror, private readonly bridge?: PdfVersionBridge | null) {
        if (__BME_BENCH__) this.benchmarkRaster = true;
        this.texturePool = new PdfTexturePool(host.allocator.gpu);
    }

    prepare(view: ViewState, budget: FrameBudget): boolean {
        this.pendingFrame = false;
        this.framePlan = null;
        this.preparedFrame = budget.frameId;
        if (this.disposed || !this.isCurrent()) return true;
        const device = this.host.device();
        if (device && this.frameTexture?.device !== device) {
            this.drawVersion++;
            if (this.frameTexture) { this.frameTexture.device.destroy(this.frameTexture.handle); this.frameTexture = null; }
            if (budget.shouldYield()) { this.pendingFrame = true; return true; }
            const lease = this.host.allocator.gpu.reserve(8);
            if (!lease) this.awaitGpuCapacity(8);
            else if (!budget.claimUpload(8)) { this.host.allocator.gpu.release(lease); this.pendingFrame = true; return true; }
            else {
                let handle: TextureHandle;
                try { handle = device.createTexture(2, 1, 'rgba8', ['sample', 'copy-dst'], lease); }
                catch (error) { this.host.allocator.gpu.release(lease); throw error; }
                try {
                    device.writeTexture(handle, { x: 0, y: 0, width: 2, height: 1 },
                        { source: new Uint8Array([190, 190, 190, 255, 255, 255, 255, 255]), rowBytes: 8,
                            premultiplied: true, colorSpace: 'srgb', origin: 'top-left' });
                    this.frameTexture = { device, handle };
                } catch (error) { device.destroy(handle); throw error; }
            }
        }
        if (device) this.dropForeignTiles(device);
        const input = this.demand(view);
        this.latestDemand = input;
        this.latestView = view;
        const identity = contentFamily(input);
        if (identity !== this.contentIdentity) {
            this.drawVersion++;
            this.mirrorJob = null;
            for (const [key, entry] of this.entries) this.remove(key, entry);
            this.failed.clear();
            this.bridgeFailed.clear();
            this.contentIdentity = identity;
            this.drawnPages.clear();
            this.drawnStack = null;
            this.mirrorIds.clear();
            this.lastMotionScale = undefined;
            this.motionScaleAt = 0;
        }
        this.prepareBridge(view, budget, device);
        const now = performance.now();
        const scaleChanged = this.lastRasterScale !== 0 && Math.abs(input.rasterScale / this.lastRasterScale - 1) > 1e-6;
        const zooming = !!device && scaleChanged;
        this.lastRasterScale = input.rasterScale;
        if (scaleChanged) {
            const since = now - this.scaleChangedAt;
            this.zoomCadence = this.scaleChangedAt > 0 && since < ZOOM_GESTURE_GAP_MS ? since : 0;
            this.gestureSteps = this.zoomCadence > 0 ? this.gestureSteps + 1 : 1;
            this.scaleChangedAt = now;
        }
        const holdMotionScale = input.moving && this.lastMotionScale && now - this.motionScaleAt < 50;
        // Whether the hold rule keeps the old picture over this view's missing pages (`holdsFrame`), as the plan orders by it.
        const pictureHeld = !input.moving && (this.holdSince === null || now - this.holdSince < HOLD_MAX_MS) && this.replacesShown(view, input);
        const routeQueue = this.routeQueue(input);
        const planned = planPdfTileDemand({ ...input, previousMotionScale: this.lastMotionScale,
            zooming: now - this.scaleChangedAt < ZOOM_ACTIVE_MS, previewLatency: this.previewLatency, previewInterval: this.previewInterval, previewsQueued: routeQueue?.size ?? 0,
            motionScaleOverride: holdMotionScale ? this.lastMotionScale : undefined, pictureHeld,
            covered: (page, area) => this.covered(page, area, device) });
        if (input.moving && !holdMotionScale) this.motionScaleAt = now;
        if (renderAuditEnabled()) this.auditPlan(planned.requests, input);
        const holdUntil = !device || this.zoomCadence === 0 || this.gestureSteps < ZOOM_GESTURE_HOLD_FROM_STEP ? 0
            : this.scaleChangedAt + Math.min(ZOOM_GESTURE_HOLD_MAX_MS, this.zoomCadence * ZOOM_GESTURE_HOLD);
        const holding = holdUntil > now;
        this.lastMotionScale = planned.motionScale;
        this.desired = new Set(planned.requests.map(request => request.text));
        // A view is sharp once every visible tile of the exact scale is drawn, moving or not: a scroll rasters at the exact scale, so
        // the end of a fling is usually sharp before the camera has been still for the motion window. A moving view whose sharp
        // tiles are not planned (too fast, or a zoom on its motion levels) is never sharp.
        const exactKeys = planned.requests.filter(request => request.level === 'exact' && intersects(rect(request), input.viewport))
            .map(request => request.text);
        if (!input.moving || exactKeys.length) this.framePlan = { view, exactKeys };
        const exactScale = planned.requests.find(request => request.level === 'exact')?.scale.scale;
        let planBoxes: Map<number, Readonly<Rect>[]> | null = null;
        const replaceable = (entry: Entry): boolean => {
            const area = clipped(rect(entry.request), input.viewport);
            if (!area) return true;
            planBoxes ??= this.drawablePlanBoxes(device);
            return covers(area, planBoxes.get(entry.request.page) ?? []);
        };
        let landed: Entry[] | null = null;
        for (const [key, entry] of this.entries) {
            // A preview already asked for whose page is on screen or still ahead is kept when this frame's window leaves it out:
            // cancelled and asked again as the window flapped, a one-worker pool drew almost nothing for 1.8 s. So is one that has
            // landed but is not yet on this device: the plan leaves out a page the view leaves sooner than a preview lands, which is
            // where a preview asked a moment earlier does land, and dropped there unuploaded ('fallback:raster-unused') the page crossed
            // the screen as paper (flings50: page 102's preview landed 97 ms in and the view was 65-87% blank at 161-211 ms).
            // So is one already resident: the plan also leaves out a page it expects the view to leave before a preview could land,
            // by a latency that queueing inflates on one worker (~0.3 s), and a preview that had landed for it was taken back as
            // unwanted room just before its page came on screen (1-worker profile: pages 104 and 105 landed, never drawn, blank).
            // Unlanded, one asked while the route was read ahead off a steady wheel's pace goes with the route (`routeQueue`), and
            // with no route left (the wheel stopped), it stays only for a page on screen: kept for the motion's look-ahead, the pages
            // read past where the wheel stopped held the one renderer ahead of the page the view stopped on, which then stood as
            // paper for 100-118 ms (a 400-page sweep through the 820-page biology book, DPR 1). One a route of asked tops planned
            // keeps the look-ahead: such a route ends with the debt while a flick goes on (one renderer, a 60-page flick at DPR 2),
            // and the pages it asked are the ones the flick still reaches.
            if (!this.desired.has(key) && entry.request.level === 'low' && (!entry.settled && (routeQueue || entry.routed)
                ? routeQueue?.has(entry) ?? this.pageOnScreen(entry.request.page, input) : this.stillAhead(entry.request.page, input))) {
                this.desired.add(key);
                if (entry.settled && device && entry.bitmap && entry.texture?.device !== device) (landed ??= []).push(entry);
                continue;
            }
            if (!entry.settled && !this.desired.has(key)) {
                // A preview let go unlanded took at least this long: counted only when one lands, the measure kept only the quick
                // ones, and a paced route asked its pages too close ahead on one renderer (53 of 82 passed before they landed,
                // asked 186 ms before against a measured 166 ms).
                const age = (now - entry.asked) / 1000;
                if (entry.request.level === 'low' && age > this.previewLatency) {
                    this.previewLatency += (Math.min(PREVIEW_LATENCY_MAX_S, age) - this.previewLatency) * PREVIEW_LATENCY_WEIGHT;
                }
                this.remove(key, entry);
            }
            else if (device && entry.settled && entry.texture?.device !== device && !this.desired.has(key)) {
                auditCount('pdf-page', 'fallback:raster-unused');
                this.remove(key, entry);
            }
            else if (!input.moving && entry.settled && !this.desired.has(key) && exactScale !== undefined &&
                entry.request.level === 'exact' && Math.abs(entry.request.scale.scale / exactScale - 1) > 1e-6) {
                if (replaceable(entry)) {
                    auditCount('pdf-page', 'evict-other-scale');
                    this.remove(key, entry);
                } else auditCount('pdf-page', 'stand-in-held');
            }
        }
        const slow = Math.abs(input.velocity.y) < SLOW_VIEWPORTS_PER_S * input.viewport.height;
        const settling = !holding && !zooming && (!input.moving || slow);
        if (!input.moving && !holding) this.trimAtRest(input, device);
        this.trimPreviews(input, device);
        if (device) {
            this.restGrant = !settling ? 0 : input.moving ? SLOW_EXACT_UPLOAD_BYTES : REST_EXACT_UPLOAD_BYTES;
            for (const request of planned.requests) {
                if (request.level !== 'exact' || request.priority === 'prefetch') continue;
                const landed = this.entries.get(request.text);
                if (!landed?.bitmap || landed.texture?.device === device || this.failed.has(request.text)) continue;
                if (budget.shouldYield() && this.restGrant <= 0) { this.pendingFrame = true; break; }
                if (this.uploadTile(device, request.text, landed, budget) === 'budget') { this.pendingFrame = true; break; }
            }
            this.restGrant = 0;
        }
        const resting = !input.moving && !holding && !zooming;
        const rasterCap = RASTERS_IN_FLIGHT;
        // A settling view asks for every visible sharp tile at once, past the in-flight cap, and off-view work yields to them: asked
        // eight a frame, a drag's 25 tiles left in four batches (66 → 119 ms after the stop) though each takes 0.1-5 ms on a warm
        // worker, and the pool queues what its workers cannot take yet, in the plan's resting order (`tileDemand.ts`). Never on the
        // frame of a jump: the next input may move on at once (a sweep's first wheel event read as one), and 25 tiles of a page
        // left behind held every worker from the previews ahead (investigator S: a first jump of 8.8 pages instead of 4.4 in two of
        // three sweeps). Their CPU bytes are the view's own floor (`cpuWorkingSet`), so nothing is asked beyond it.
        const allVisible = settling && !view.jumped;
        if ((resting || allVisible) && device) this.yieldOffViewRasters(planned.requests, input.viewport, rasterCap, !resting);
        let previewGrants = PREVIEW_UPLOADS_PER_FRAME, uploadsBlocked = false;
        // Landed previews of pages the plan let go of first: those pages are on screen or next, nearest first.
        if (device && landed) {
            const viewport = input.viewport, down = input.direction.y >= 0;
            const gap = (entry: Entry) => { const box = rect(entry.request);
                return down ? Math.max(0, box.y - (viewport.y + viewport.height)) : Math.max(0, viewport.y - (box.y + box.height)); };
            landed.sort((a, b) => gap(a) - gap(b));
            for (const entry of landed) {
                if (previewGrants <= 0) break;
                if (this.failed.has(entry.request.text)) continue;
                const result = this.uploadPreview(device, entry.request.text, entry, budget, true);
                if (result === 'done') previewGrants--;
                else if (result === 'budget') { uploadsBlocked = true; break; }
            }
        }
        let running = 0;
        for (const entry of this.entries.values()) if (!entry.settled) running++;
        let zoomHeld = false, jumpCapped = false;
        let aheadRefused = false;
        for (const request of planned.requests) {
            const key = request.text;
            let existing = this.entries.get(key);
            if (existing?.settled && device && !drawableOn(existing, device)) {
                auditCount('pdf-page', 'fallback:re-raster-after-release');
                this.remove(key, existing); existing = undefined;
            }
            if (existing) {
                if (device && existing.texture?.device === device) auditCount('pdf-page', 'cache-hit');
                existing.used = ++this.sequence;
                // A request asked as prefetch (priority 2) that the plan now wants (its page is on screen or the motion reaches it
                // soon) goes at the wanted priority: left at 2, a job preempted by wanted work waits for its worker to be quiet,
                // which a fling never is, and its page crossed the screen as paper.
                if (!existing.settled && !existing.wanted && (request.priority !== 'prefetch' || request.urgent)) {
                    existing.wanted = true;
                    auditCount('pdf-page', 'promoted');
                    this.producer.promote(request);
                }
                if (device && existing.bitmap && existing.texture?.device !== device && !this.failed.has(key) && !uploadsBlocked) {
                    const preview = existing.request.level === 'low' && previewGrants > 0;
                    if (!preview && budget.shouldYield()) { this.pendingFrame = true; uploadsBlocked = true; continue; }
                    const result = preview ? this.uploadPreview(device, key, existing, budget, request.urgent) : this.uploadTile(device, key, existing, budget, request.urgent);
                    if (preview && result === 'done') previewGrants--;
                    // A refused upload stops this frame's uploads, never its raster requests: breaking out here left the
                    // workers idle behind a full upload budget (~1 tile uploaded a frame while moving).
                    if (result === 'budget') uploadsBlocked = true;
                }
                continue;
            }
            if (this.failed.has(key)) continue;
            const visibleSharp = request.level === 'exact' && request.priority !== 'prefetch';
            if (running >= rasterCap && !(allVisible && visibleSharp)) { this.slotWaiting = true; jumpCapped ||= visibleSharp; continue; }
            if (holding && this.covered(request.page, rect(request), device)) { auditCount('pdf-page', zooming ? 'zoom-deferred' : 'zoom-deferred:gesture'); zoomHeld = true; continue; }
            if (budget.shouldYield()) { this.pendingFrame = true; break; }
            const bytes = request.tile.textureWidth * request.tile.textureHeight * 4;
            const ahead = request.priority === 'prefetch' && !request.urgent && !request.adjacent ? { prefetch: true } : undefined;
            if (ahead && aheadRefused) continue;
            // A preview the motion reaches soon asks first as quiet need, after the layer's own idle tiles as prefetch: its refusal
            // is never memory pressure (asked as need, a canvas2d fling stepped the pane's quality down mid-swipe).
            const offscreenUrgent = request.priority === 'prefetch' && request.urgent;
            let lease = this.host.allocator.cpu.reserve(bytes, ahead ?? { quiet: true });
            if (!lease) {
                this.evictUnneeded(input.viewport, bytes, !ahead);
                lease = this.host.allocator.cpu.reserve(bytes, offscreenUrgent ? { prefetch: true } : ahead);
            }
            if (!lease) { if (ahead) aheadRefused = true; else if (!offscreenUrgent) this.awaitCpuCapacity(bytes); continue; }
            const entry: Entry = { request, lease, controller: new AbortController(), asked: now, used: ++this.sequence,
                wanted: request.priority !== 'prefetch' || request.urgent, routed: request.level === 'low' && !!input.paceRoute?.some(point => point.read) };
            this.entries.set(key, entry); running++;
            void Promise.resolve().then(() => this.producer.render(request, entry.controller.signal)).then(bitmap => {
                this.slotFreed();
                const current = !this.disposed && this.isCurrent() && this.entries.get(key) === entry && !entry.controller.signal.aborted;
                if (!current || bitmap.width !== request.tile.textureWidth || bitmap.height !== request.tile.textureHeight) {
                    forgetPdfTileArrival(bitmap);
                    bitmap.close();
                    if (this.entries.get(key) === entry) this.remove(key, entry);
                    this.finishRetiring(entry);
                    if (current) { this.failed.set(key, request); this.onError(new Error('PDF tile has unexpected dimensions'), request); this.host.invalidate('pdf-tile-invalid'); }
                    return;
                }
                entry.bitmap = bitmap;
                entry.settled = true;
                if (request.level === 'low') {
                    const latency = Math.min(PREVIEW_LATENCY_MAX_S, Math.max(PREVIEW_LATENCY_MIN_S, (performance.now() - entry.asked) / 1000));
                    this.previewLatency += (latency - this.previewLatency) * PREVIEW_LATENCY_WEIGHT;
                    const landed = performance.now();
                    if (this.previewLandedAt !== null) {
                        const interval = Math.min(PREVIEW_INTERVAL_MAX_S, (landed - this.previewLandedAt) / 1000);
                        this.previewInterval += (interval - this.previewInterval) * PREVIEW_LATENCY_WEIGHT;
                    }
                    // Only an interval over which the renderers had previews to draw measures how fast they draw them.
                    this.previewLandedAt = null;
                    for (const other of this.entries.values()) if (!other.settled && other.request.level === 'low') { this.previewLandedAt = landed; break; }
                }
                if (renderAuditEnabled()) entry.auditUniform = isPdfTileUniform(bitmap);
                const colour = pdfTileUniformColour(bitmap);
                if (colour && colour[3] === 255) entry.solid = colour;
                this.drawVersion++;
                this.settledOrder = null;
                this.coverCache = null;
                auditCount('pdf-page', 'cpu-raster', 1, { px: bitmap.width * bitmap.height });
                this.contentRevision++;
                if (this.onScreen(entry.request)) this.host.invalidate('pdf-tile-arrived');
            }, error => {
                this.slotFreed();
                const current = this.entries.get(key) === entry;
                const cancelled = entry.controller.signal.aborted || isCancellation(error);
                if (current) this.remove(key, entry);
                this.finishRetiring(entry);
                if (!current) return;
                if (!cancelled && this.isCurrent()) { this.failed.set(key, request); this.onError(error, request); }
                this.host.invalidate('pdf-tile-finished');
            });
        }
        if (zoomHeld) this.host.wakeAt(holdUntil);
        // The rest of a jump's sharp tiles go in the next frame, unless an input moves the view on first.
        if (jumpCapped && settling) this.host.invalidate('pdf-jump-rest');
        this.prepareMirror(view, input, planned.requests, budget);
        if (device) this.releaseUploadedBitmaps(view, input.viewport, device);
        return this.answer(view, budget);
    }

    /** While moving: on screen, or ahead within the motion's current look-ahead (with margin). At rest nothing is kept beyond the
     * plan: previews kept for pages a stopped fling never reached held the worker ahead of the visible sharp tiles (flings50: sharp
     * 185–201 ms after the stop instead of ~50). */
    private stillAhead(page: number, input: PdfFrameDemand): boolean {
        const box = input.stack.rects[page], viewport = input.viewport;
        if (!box || !input.moving) return false;
        if (this.pageOnScreen(page, input)) return true;
        // A page a paced wheel scroll's route still stops on (`tileDemand.ts` asks only those it can reach in time).
        if (input.paceRoute?.some(point => point.dueMs > 0 && box.y < point.top + viewport.height && box.y + box.height > point.top)) return true;
        const reach = 1.5 * Math.min(viewport.height * PREVIEW_AHEAD_MAX_VIEWPORTS, Math.max(viewport.height, Math.abs(input.velocity.y) * PREVIEW_LOOKAHEAD_S));
        return input.direction.y >= 0 ? box.y >= viewport.y + viewport.height && box.y < viewport.y + viewport.height + reach
            : box.y + box.height <= viewport.y && box.y + box.height > viewport.y - reach;
    }

    private pageOnScreen(page: number, input: PdfFrameDemand): boolean {
        const box = input.stack.rects[page], viewport = input.viewport;
        return !!box && box.y < viewport.y + viewport.height && box.y + box.height > viewport.y;
    }

    /** At rest, sharp tiles no plan wants and nowhere near the view go: a fling left ~162 MB of passed tiles resident at rest. */
    private trimAtRest(input: PdfFrameDemand, device: GfxDevice | null): void {
        const viewport = input.viewport;
        const near = { x: viewport.x - viewport.width, y: viewport.y - viewport.height, width: viewport.width * 3, height: viewport.height * 3 };
        let freed = 0;
        for (const [key, entry] of this.entries) {
            if (!entry.settled || entry.request.level === 'low' || this.desired.has(key) || intersects(rect(entry.request), near)) continue;
            freed += (entry.texture?.bytes ?? 0) + (entry.lease?.bytes ?? 0);
            this.remove(key, entry);
        }
        if (freed) auditCount('pdf-page', 'rest-trim', 1, { bytes: freed });
        if (device && this.texturePool.memory() > 0) this.texturePool.clear(false);
    }

    /** Previews not planned now are kept, most recently used first, up to the backend's budget. */
    private trimPreviews(input: PdfFrameDemand, device: GfxDevice | null): void {
        let kept: Array<[string, Entry]> | null = null;
        for (const item of this.entries) {
            const [key, entry] = item;
            if (entry.settled && entry.request.level === 'low' && !this.desired.has(key) && !intersects(rect(entry.request), input.viewport)) (kept ??= []).push(item);
        }
        if (!kept) return;
        kept.sort((a, b) => b[1].used - a[1].used);
        const budget = device ? PREVIEW_KEEP_GPU_BYTES : PREVIEW_KEEP_CPU_BYTES;
        let bytes = 0;
        for (const [key, entry] of kept) {
            bytes += device ? entry.texture?.bytes ?? entry.lease?.bytes ?? 0 : entry.lease?.bytes ?? 0;
            if (bytes <= budget) continue;
            auditCount('pdf-page', 'preview-dropped');
            this.remove(key, entry);
        }
    }

    private auditPlan(requests: readonly PdfTileRequest[], input: PdfFrameDemand): void {
        let previews = 0, sharp = 0;
        for (const request of requests) if (request.level === 'low') previews++; else sharp++;
        auditCount('pdf-page', input.moving ? sharp ? 'plan:moving' : 'plan:moving-previews-only' : 'plan:rest', 1, { previews, sharp });
    }

    private answer(view: ViewState, budget: FrameBudget): boolean {
        const shown = `${view.camera.x}|${view.camera.y}|${view.camera.z}|${view.viewport.width}|${view.viewport.height}|${view.viewport.dpr}`;
        const epoch = budget.cameraEpoch;
        const picture = this.pictureKey(view);
        if (this.presented.view === shown && (picture !== 0 ? picture === this.presented.picture
            : !this.pendingFrame && this.presented.version === this.drawVersion && this.presented.epoch === epoch)) {
            auditCount('pdf-page', 'prepare-unchanged');
            return false;
        }
        this.presented = { version: this.drawVersion, view: shown, picture, epoch };
        return true;
    }

    private pictureKey(view: ViewState): number {
        const input = this.latestDemand;
        if (!input || this.latestView !== view) return 0;
        const current = contentFamily(input) === this.contentIdentity;
        if (!current) return 0;
        const device = this.host.device();
        let hash = 0x811c9dc5;
        const mix = (value: number): void => { hash = Math.imul(hash ^ value, 0x01000193) >>> 0; };
        mix(device && this.frameTexture?.device === device ? identityOf(this.frameTexture.handle) : 1);
        if (device) { for (const texture of this.bridgeTextures.values()) if (texture.device === device) mix(identityOf(texture.handle)); }
        else for (const id of this.bridgeReady) mix(identityOf(id));
        for (const entry of this.drawable(view, current, device, input.rasterScale, true)) {
            const pixels = device ? entry.texture?.device === device ? entry.texture.handle : null : entry.bitmap ?? null;
            mix(pixels ? identityOf(pixels) : 2);
            const key = entry.request.text;
            for (let i = 0; i < key.length; i++) mix(key.charCodeAt(i));
        }
        return hash || 1;
    }

    private releaseUploadedBitmaps(view: ViewState, viewport: Readonly<Rect>, device: GfxDevice): void {
        const snapshot = this.mirror?.view(view);
        const snapshotKey = snapshot ? mirrorViewKey(snapshot) : '';
        const mirrored = !snapshot || snapshotKey === this.mirrorKey || snapshotKey === this.mirrorSkipped || snapshotKey === this.mirrorTrimmed;
        for (const [key, entry] of this.entries) {
            if (!entry.bitmap || entry.texture?.device !== device) continue;
            if (!mirrored && this.desired.has(key) && intersects(rect(entry.request), viewport)) continue;
            forgetPdfTileArrival(entry.bitmap);
            entry.bitmap.close();
            entry.bitmap = undefined;
            this.coverCache = null;
            if (entry.lease) { this.host.allocator.cpu.release(entry.lease); entry.lease = null; }
        }
    }

    coverage(view: ViewState, gpu: boolean): { complete: boolean; sharp: boolean } {
        if (this.disposed || !this.isCurrent()) return { complete: false, sharp: false };
        const input = this.demand(view);
        if (contentFamily(input) !== this.contentIdentity) {
            return { complete: false, sharp: false };
        }
        const device = gpu ? this.host.device() : null;
        if (gpu && !device) return { complete: false, sharp: false };
        const bridge = this.currentBridge(view).filter(item => device ?
            this.bridgeTextures.get(item.entry.id)?.device === device : this.bridgeReady.has(item.entry.id));
        let usedBridge = false;
        for (let page = Math.max(0, pageAt(input.stack, input.viewport.y)); page < input.stack.rects.length; page++) {
            const box = input.stack.rects[page];
            if (box.y >= input.viewport.y + input.viewport.height) break;
            const x = Math.max(box.x, input.viewport.x), y = Math.max(box.y, input.viewport.y);
            const right = Math.min(box.x + box.width, input.viewport.x + input.viewport.width);
            const bottom = Math.min(box.y + box.height, input.viewport.y + input.viewport.height);
            if (right <= x || bottom <= y) continue;
            const area = { x, y, width: right - x, height: bottom - y };
            // A failed tile is settled: nothing more comes for it until Retry, so its blank paper is the page's picture.
            // Counted as missing, a page that could not be drawn held every frame back: a scan whose 12 pages each abort
            // PDFium never presented, leaving the pane with no paper at all and paper placeholders that did not scroll.
            const failed = this.failedBoxes(page);
            if (!this.covered(page, area, device, failed)) {
                const fallback = bridge.filter(item => item.entry.key.pageOrRegion === String(page)).map(item => item.pixels.world);
                if (!this.covered(page, area, device, [...failed, ...fallback])) return { complete: false, sharp: false };
                usedBridge = true;
            }
        }
        if (usedBridge) return { complete: true, sharp: false };
        const plan = this.framePlan;
        if (!plan || plan.view !== view) return { complete: true, sharp: false };
        for (const key of plan.exactKeys) {
            const entry = this.entries.get(key);
            if (this.failed.has(key)) continue;
            if (!entry || !drawableOn(entry, device) || (device && entry.texture?.device !== device)) return { complete: true, sharp: false };
        }
        return { complete: true, sharp: true };
    }

    /** While a paced wheel scroll's route plans the previews (`paceRoute`): the previews asked and not landed yet that can still land
     *  before the view has passed their page, in the order they were asked (the order they are drawn in), each a landing interval
     *  after the one before; the rest are let go, and the route plan counts only these as queued ahead of what it asks (`tileDemand.ts`).
     *  Why: one that lands after the view's last frame on its page is never seen and only delays the ones behind it; kept because its
     *  page is on the route, a 400-page sweep on one renderer was white paper for 0.31-0.40 s, 0.25-0.36 s once let go (4 runs each). */
    private routeQueue(input: PdfFrameDemand): Set<Entry> | null {
        const route = input.paceRoute;
        if (!route?.length || !input.moving) return null;
        const keep = new Set<Entry>(), interval = this.previewInterval * 1000, viewport = input.viewport;
        for (const entry of this.entries.values()) {
            if (entry.settled || entry.request.level !== 'low') continue;
            const box = input.stack.rects[entry.request.page];
            if (!box) continue;
            // When the view shows the page for the last time: never, past the route, if it is not on screen now.
            let last = box.y < viewport.y + viewport.height && box.y + box.height > viewport.y ? Infinity : -Infinity;
            for (const point of route) if (box.y < point.top + viewport.height && box.y + box.height > point.top) last = Math.max(last, point.dueMs);
            if (last >= (keep.size + 1) * interval) keep.add(entry);
        }
        return keep;
    }

    /** Each page some picture of which (its preview or any sharp tile) the given backend can draw now: what a paced wheel scroll
     *  may carry the view over. A page that could not be drawn counts (see `coverage`): a pace waiting for it would stop at it. */
    picturedPages(gpu: boolean): ReadonlyMap<number, unknown> | null {
        if (this.disposed || !this.isCurrent()) return null;
        const device = gpu ? this.host.device() : null;
        if (gpu && !device) return null;
        const boxes = this.coverBoxes(device);
        if (!this.failed.size) return boxes;
        const merged = new Map<number, unknown>(boxes);
        for (const request of this.failed.values()) merged.set(request.page, true);
        return merged;
    }

    drawGpu(pass: GpuPass, view: ViewState): void {
        if (this.disposed || !this.isCurrent()) return;
        this.standInMarks = renderAuditEnabled() ? [] : null;
        const input = this.demand(view);
        const { stack, rasterScale } = input;
        const texture = this.frameTexture;
        const current = contentFamily(input) === this.contentIdentity;
        if (texture && texture.device === this.host.device()) {
            const paper = this.paper;
            paper.reset();
            for (const index of this.visiblePageIndices(input)) {
                const page = stack.rects[index];
                const destination = projectInto(page, page, view, this.paperRect);
                paper.add({ x: 0, y: 0, width: 1, height: 1 },
                    { x: destination.x - 1, y: destination.y - 1, width: destination.width + 2, height: destination.height + 2 });
                paper.add({ x: 1, y: 0, width: 1, height: 1 }, destination);
                if (current) this.notePaper(stack, index);
            }
            paper.drawAll(quads => this.host.drawTexturedQuads(pass, texture.handle, quads, { opacity: 1, sampling: 'nearest' }));
        }
        for (const item of this.currentBridge(view)) {
            const texture = this.bridgeTextures.get(item.entry.id);
            const snapshot = this.mirror?.view(view);
            if (!texture || texture.device !== this.host.device() || !snapshot) continue;
            const quad = this.mirror!.store.mirrorQuad(item, snapshot);
            this.markQuad(quad.destRect, coarserThan(item.pixels.source.width / item.pixels.world.width, rasterScale));
            this.host.drawTexturedQuad(pass, texture.handle, quad.sourceRect, quad.destRect, { opacity: 1, sampling: 'linear',
                ...(__BME_BENCH__ ? { coverage: 'standin' as const, standInRatio: item.pixels.source.width / item.pixels.world.width / rasterScale } : {}) });
        }
        const device = this.host.device();
        const tiles = this.drawable(view, current, device, rasterScale, true);
        for (const entry of tiles) entry.drawnFrame = this.preparedFrame;
        this.tapeFinerReplaced(tiles, rasterScale);
        let start = 0;
        while (start < tiles.length) {
            const scale = tiles[start].request.scale.scale;
            let end = start + 1;
            while (end < tiles.length && tiles[end].request.scale.scale === scale) end++;
            this.drawTileGroup(pass, tiles, start, end, stack, rasterScale, view, device);
            start = end;
        }
        this.countStandIns(view);
        this.noteShown(view, device);
    }

    private onScreen(request: PdfTileRequest): boolean {
        const demand = this.latestDemand;
        return !!demand && intersects(rect(request), demand.viewport);
    }

    private tapeFinerReplaced(tiles: readonly Entry[], rasterScale: number): void {
        if (!renderAuditEnabled()) return;
        const frame = this.preparedFrame, previous = this.auditFrame;
        if (frame === previous) return;
        this.auditFrame = frame;
        let fresh: Entry[] | null = null;
        for (const entry of tiles) if (entry.auditDrawnAt === undefined && !scaleDiffers(entry.request.scale.scale, rasterScale)) (fresh ??= []).push(entry);
        if (fresh && fresh.every(entry => entry.auditUniform)) auditTape('pdf:uniform-replaced');
        if (fresh && previous !== undefined) {
            const drawn = new Set(tiles);
            for (const [, entry] of this.entries) {
                if (entry.auditDrawnAt !== previous || drawn.has(entry) || !(entry.request.scale.scale / rasterScale > 1 + 1e-6)) continue;
                if (fresh.some(tile => tile.request.page === entry.request.page && intersects(rect(tile.request), rect(entry.request)))) {
                    auditTape('pdf:finer-replaced');
                    break;
                }
            }
        }
        for (const entry of tiles) entry.auditDrawnAt = frame;
    }

    private markQuad(destination: Readonly<Rect>, stand: boolean): void {
        this.standInMarks?.push({ x: destination.x, y: destination.y, width: destination.width, height: destination.height, stand });
    }

    private countStandIns(view: ViewState): void {
        const marks = this.standInMarks;
        this.standInMarks = null;
        if (!marks) return;
        const surface = { x: 0, y: 0, width: view.viewport.width * view.viewport.dpr, height: view.viewport.height * view.viewport.dpr };
        const cover = marks.filter(mark => !mark.stand);
        for (const mark of marks) {
            if (!mark.stand) continue;
            const area = clipped(mark, surface);
            if (area && leavesUncovered(area, cover)) auditDrawn('stand-in', 1, 'raster', 'pdf-tile');
        }
    }

    private drawTileGroup(pass: GpuPass, tiles: readonly Entry[], start: number, end: number, stack: Readonly<PageStack>,
        rasterScale: number, view: ViewState, device: GfxDevice | null): void {
        for (let index = start; index < end; index++) {
            const entry = tiles[index];
            const texture = entry.texture;
            if (!texture || texture.device !== device) continue;
            const { source, destination } = this.quad(entry.request, stack.rects[entry.request.page], view);
            const stand = scaleDiffers(entry.request.scale.scale, rasterScale);
            if (stand && renderAuditEnabled()) auditTape(`pdf-standin-ratio:${(entry.request.scale.scale / rasterScale).toPrecision(9)}`);
            this.markQuad(destination, coarserThan(entry.request.scale.scale, rasterScale));
            this.host.drawTexturedQuad(pass, texture.handle, entry.solid && texture.width === 1 ? SOLID_SOURCE : source, destination, { opacity: 1, sampling: 'linear',
                ...(__BME_BENCH__ ? {
                    coverage: stand ? 'standin' as const : 'current' as const,
                    standInRatio: entry.request.scale.scale / rasterScale,
                } : {}) });
        }
    }

    draw2d(ctx: CanvasRenderingContext2D, view: ViewState): void {
        if (this.disposed || !this.isCurrent()) return;
        this.standInMarks = renderAuditEnabled() ? [] : null;
        const input = this.demand(view);
        const { stack, rasterScale } = input;
        const current = contentFamily(input) === this.contentIdentity;
        for (const index of this.visiblePageIndices(input)) {
            const page = stack.rects[index];
            const box = project(page, page, view);
            ctx.fillStyle = '#bebebe'; ctx.fillRect(box.x - 1, box.y - 1, box.width + 2, box.height + 2);
            ctx.fillStyle = '#fff'; ctx.fillRect(box.x, box.y, box.width, box.height);
            if (current) this.notePaper(stack, index);
        }
        for (const item of this.currentBridge(view)) {
            const snapshot = this.mirror?.view(view);
            if (!snapshot || !this.bridgeReady.has(item.entry.id)) continue;
            const quad = this.mirror!.store.mirrorQuad(item, snapshot);
            this.markQuad(quad.destRect, coarserThan(item.pixels.source.width / item.pixels.world.width, rasterScale));
            this.host.drawTexturedQuad(ctx, item.pixels.bitmap, quad.sourceRect, quad.destRect, { opacity: 1, sampling: 'linear',
                ...(__BME_BENCH__ ? { coverage: 'standin' as const, standInRatio: item.pixels.source.width / item.pixels.world.width / rasterScale } : {}) });
        }
        const tiles = this.drawable(view, current, null, rasterScale, true);
        this.tapeFinerReplaced(tiles, rasterScale);
        for (let index = 0; index < tiles.length; index++) {
            const entry = tiles[index];
            if (!entry.bitmap) continue;
            const { source, destination } = this.quad(entry.request, stack.rects[entry.request.page], view);
            // Beneath the page's preview, a sharp tile is not what the picture shows.
            if (index >= this.underlay) this.markQuad(destination, coarserThan(entry.request.scale.scale, rasterScale));
            this.host.drawTexturedQuad(ctx, entry.bitmap, source, destination,
                { opacity: 1, sampling: 'linear', ...(__BME_BENCH__ ? {
                    coverage: scaleDiffers(entry.request.scale.scale, rasterScale) ? 'standin' as const : 'current' as const,
                    standInRatio: entry.request.scale.scale / rasterScale,
                } : {}) });
            consumePdfTileArrival(entry.bitmap);
        }
        this.countStandIns(view);
        // A frame that drew an image it could not admit is refused, not shown: noting it restarted the hold every frame, so
        // HOLD_MAX_MS never expired and a page whose image canvas2d kept refusing held the old picture for good.
        if (!this.drewUnadmitted) this.noteShown(view, null);
    }

    drawnPageRects(): readonly Rect[] {
        if (!this.drawnStack || this.drawnStack !== this.latestDemand?.stack) return [];
        return [...this.drawnPages].sort((a, b) => a[0] - b[0]).map(([, rect]) => rect);
    }

    releaseGpu(reason: GpuReleaseReason): void {
        this.drawVersion++;
        this.drawnPages.clear();
        this.drawnStack = null;
        if (this.frameTexture && reason !== 'context-lost') this.frameTexture.device.destroy(this.frameTexture.handle);
        this.frameTexture = null;
        this.dropAllTiles(reason === 'context-lost');
        for (const texture of this.bridgeTextures.values()) {
            if (reason !== 'context-lost') texture.device.destroy(texture.handle);
        }
        this.bridgeTextures.clear();
        this.bridgeReady.clear();
        this.coverCache = null;
        this.texturePool.clear(reason === 'context-lost');
        this.pendingFrame = false;
        if (reason === 'hidden') this.hide();
    }

    private acquireTexture(device: GfxDevice, width: number, height: number): PooledTexture | null {
        const texture = this.texturePool.acquire(device, width, height);
        if (texture || (!this.releaseUnneededGpu(true) && !this.releaseStandinLastResort())) return texture;
        auditCount('pdf-page', 'self-reclaim');
        return this.texturePool.acquire(device, width, height);
    }

    private releaseStandinLastResort(): boolean {
        const input = this.latestDemand;
        if (!input) return false;
        let victim: { key: string; entry: Entry } | null = null, rank = -Infinity;
        for (const [key, entry] of this.entries) {
            if (!entry.texture || !intersects(rect(entry.request), input.viewport) || !scaleDiffers(entry.request.scale.scale, input.rasterScale) ||
                entry.drawnFrame === this.preparedFrame) continue;
            const value = this.evictionRank(entry, input);
            if (value > rank) { rank = value; victim = { key, entry }; }
        }
        if (!victim) return false;
        auditCount('pdf-page', 'standin-last-resort');
        this.remove(victim.key, victim.entry);
        return true;
    }

    private releaseStandinUnder(area: Readonly<Rect>): boolean {
        const input = this.latestDemand;
        if (!input || !intersects(area, input.viewport)) return false;
        let victim: { key: string; entry: Entry } | null = null, best = 0;
        for (const [key, entry] of this.entries) {
            if (!entry.texture || !scaleDiffers(entry.request.scale.scale, input.rasterScale) || entry.request.level === 'low') continue;
            const under = rect(entry.request);
            const overlap = Math.max(0, Math.min(under.x + under.width, area.x + area.width) - Math.max(under.x, area.x))
                * Math.max(0, Math.min(under.y + under.height, area.y + area.height) - Math.max(under.y, area.y));
            if (overlap > best) { best = overlap; victim = { key, entry }; }
        }
        if (!victim) return false;
        auditCount('pdf-page', 'standin-replaced');
        this.remove(victim.key, victim.entry);
        return true;
    }

    evictGpu(bytes: number, _frameId: number): number {
        const input = this.latestDemand;
        if (this.disposed || !input) return 0;
        let freed = 0;
        const pooled = this.texturePool.memory();
        if (pooled > 0) {
            this.texturePool.clear(false);
            freed += pooled;
        }
        if (freed < bytes) freed += this.evictTiles(bytes - freed, input);
        if (freed < bytes) freed += this.evictHiddenTextures(bytes - freed, input);
        if (freed) auditCount('pdf-page', 'evict-gpu', 1, { bytes: freed });
        return freed;
    }

    private evictHiddenTextures(bytes: number, input: PdfFrameDemand): number {
        const device = this.host.device();
        if (!device) return 0;
        const covered: Entry[] = [], idle: Entry[] = [];
        let plan: Map<number, Readonly<Rect>[]> | null = null;
        for (const [key, entry] of this.entries) {
            if (!entry.texture || entry.drawnFrame === this.preparedFrame || this.desired.has(key)) continue;
            const box = rect(entry.request);
            if (!intersects(box, input.viewport)) { if (!entry.bitmap) idle.push(entry); continue; }
            if (!scaleDiffers(entry.request.scale.scale, input.rasterScale)) continue;
            const area = clipped(box, input.viewport);
            plan ??= this.drawablePlanBoxes(device);
            if (!area || covers(area, plan.get(entry.request.page) ?? [])) covered.push(entry);
        }
        idle.sort((a, b) => a.used - b.used);
        let freed = 0;
        for (const entry of [...covered, ...idle]) {
            if (freed >= bytes) break;
            freed += entry.texture!.bytes;
            auditCount('pdf-page', covered.includes(entry) ? 'evict-gpu:covered' : 'evict-gpu:gpu-only', 1, { bytes: entry.texture!.bytes });
            this.releaseTile(entry);
        }
        if (freed) { this.drawVersion++; this.coverCache = null; }
        return freed;
    }

    private evictionRank(entry: Entry, input: PdfFrameDemand): number {
        const box = rect(entry.request), view = input.viewport;
        const offView = intersects(box, view) ? 0 : 1;
        const otherScale = scaleDiffers(entry.request.scale.scale, input.rasterScale) ? 1 : 0;
        const dx = box.x + box.width / 2 - (view.x + view.width / 2), dy = box.y + box.height / 2 - (view.y + view.height / 2);
        return offView * 1e12 + otherScale * 1e9 + Math.hypot(dx, dy);
    }

    private evictableTile(entry: Entry, input: PdfFrameDemand): boolean {
        return !!entry.bitmap && !intersects(rect(entry.request), input.viewport) && entry.drawnFrame !== this.preparedFrame;
    }

    /** Room for a texture the picture waits on, taken from what the view needs least and only as much as it needs: previews
     * kept of pages passed (least recently used first), then sharp tiles no plan wants, then what the plan wants ahead, the
     * farthest (and what lies behind the motion) first. Released whole, every off-view texture went, the landed previews of the
     * next pages with them, and each was drawn again (1-worker profile, flings50: 19 previews twice, bursts of 10-29 at a time). */
    private reclaimFor(device: GfxDevice, width: number, height: number, bytes: number): PooledTexture | null {
        const input = this.latestDemand;
        if (!input) return null;
        const view = input.viewport, down = input.direction.y >= 0;
        const victims: Array<{ key: string; entry: Entry; rank: number }> = [];
        for (const [key, entry] of this.entries) {
            const box = rect(entry.request);
            if (!entry.texture || entry.drawnFrame === this.preparedFrame || intersects(box, view)) continue;
            const desired = this.desired.has(key), preview = entry.request.level === 'low';
            const behind = down ? box.y + box.height <= view.y : box.y >= view.y + view.height;
            const gap = down ? (behind ? view.y - (box.y + box.height) : box.y - (view.y + view.height))
                : (behind ? box.y - (view.y + view.height) : view.y - (box.y + box.height));
            const tier = !desired && preview ? 0 : !desired ? 1 : behind ? 2 : preview ? 4 : 3;
            // Ascending: kept previews by last use (oldest out first, as every other release here), the rest farthest first.
            victims.push({ key, entry, rank: tier * 1e12 + (tier === 0 ? entry.used : -gap) });
        }
        victims.sort((a, b) => a.rank - b.rank);
        let freed = 0;
        for (const victim of victims) {
            if (freed >= bytes) break;
            freed += victim.entry.texture!.bytes;
            auditCount('pdf-page', 'reclaim-for-view', 1, { bytes: victim.entry.texture!.bytes });
            this.remove(victim.key, victim.entry);
        }
        if (!freed) return this.releaseStandinLastResort() ? createTileTexture(this.host.allocator.gpu, device, width, height) : null;
        const pooled = this.texturePool.take(device, width, height);
        if (pooled) return pooled;
        this.texturePool.clear(false);
        return createTileTexture(this.host.allocator.gpu, device, width, height);
    }

    private releaseUnneededGpu(keepPool = false): boolean {
        const input = this.latestDemand;
        if (!input) return false;
        let freed = false;
        for (const [key, entry] of this.entries) {
            if (!entry.texture || intersects(rect(entry.request), input.viewport)) continue;
            auditCount('pdf-page', 'pressure-evict');
            this.remove(key, entry);
            freed = true;
        }
        if (keepPool) return freed;
        freed = this.texturePool.memory() > 0 || freed;
        this.texturePool.clear(false);
        return freed;
    }

    cpuEvict(bytes: number): void {
        const input = this.latestDemand;
        if (!input) return;
        const viewport = input.viewport;
        const centre = { x: viewport.x + viewport.width / 2, y: viewport.y + viewport.height / 2 };
        const distance = (entry: Entry): number => { const box = rect(entry.request);
            return Math.hypot(box.x + box.width / 2 - centre.x, box.y + box.height / 2 - centre.y); };
        const idle: Array<[string, Entry]> = [], prefetch: Array<[string, Entry]> = [], standIns: Array<[string, Entry]> = [];
        let planBoxes: Map<number, Readonly<Rect>[]> | null = null;
        for (const item of this.entries) {
            const [key, entry] = item;
            if (!entry.bitmap) continue;
            const onView = intersects(rect(entry.request), viewport);
            if (!onView) { (this.desired.has(key) ? prefetch : idle).push(item); continue; }
            if (this.desired.has(key)) continue;
            const area = clipped(rect(entry.request), viewport);
            planBoxes ??= this.drawablePlanBoxes(this.host.device());
            if (!area || covers(area, planBoxes.get(entry.request.page) ?? [])) standIns.push(item);
        }
        idle.sort((a, b) => a[1].used - b[1].used);
        prefetch.sort((a, b) => distance(b[1]) - distance(a[1]));
        standIns.sort((a, b) => a[1].used - b[1].used);
        let freed = 0;
        for (const [key, entry] of [...idle, ...prefetch, ...standIns]) {
            if (freed >= bytes) break;
            freed += entry.lease?.bytes ?? 0;
            this.remove(key, entry);
        }
        if (freed) { auditCount('pdf-page', 'cpu-evict', 1, { bytes: freed }); this.host.invalidate('pdf-tile-evicted'); }
    }

    critical(view: ViewState): boolean {
        if (this.criticalMemo?.view === view && this.criticalMemo.revision === this.contentRevision) return this.criticalMemo.value;
        const value = !this.coverage(view, !!this.host.device()).complete;
        this.criticalMemo = { view, revision: this.contentRevision, value };
        return value;
    }

    /** Whether a frame missing some of this layer's pages is held back (the last picture stays). A moving view never is: what has
     * no tile yet shows as paper and the next frame fills it, where holding let the camera run on behind a frozen picture
     * (measured, flings50 on the 820-page book: 138 of 276 frames refused, up to 2.3 s frozen, then a jump of 4 to 28 pages).
     * At rest a frame is held only where it would put paper over pages the last picture showed (End, a page jump, a zoom key),
     * and for at most HOLD_MAX_MS from the first frame held: then it presents with paper where nothing has landed. */
    holdsFrame(view: ViewState): boolean {
        if (this.disposed || !this.isCurrent()) return true;
        if (!this.critical(view)) return false;
        if (view.moving) { auditCount('pdf-page', 'hold:never-moving'); return false; }
        if (!this.replacesShown(view)) { auditCount('pdf-page', 'hold:nothing-shown'); return false; }
        return this.holding();
    }

    private holding(): boolean {
        const now = performance.now();
        if (this.holdSince === null) { this.holdSince = now; this.host.wakeAt(now + HOLD_MAX_MS); }
        if (now - this.holdSince >= HOLD_MAX_MS) { auditCount('pdf-page', 'hold:expired'); return false; }
        auditCount('pdf-page', 'hold');
        return true;
    }

    /** Whether this view's paper (page area no tile covers) falls on screen where the last presented frame showed page content. */
    private replacesShown(view: ViewState, input?: PdfFrameDemand): boolean {
        const shown = this.shownRects;
        if (!shown.length) return false;
        input ??= this.demand(view);
        const device = this.host.device();
        const scratch: Rect = { x: 0, y: 0, width: 0, height: 0 };
        for (const index of this.visiblePageIndices(input)) {
            const page = input.stack.rects[index];
            const area = clipped(page, input.viewport);
            if (!area) continue;
            const pieces = uncoveredPieces(area, this.pageCover(index, view, device)) ?? [area];
            for (const piece of pieces) {
                const box = projectInto(piece, page, view, scratch);
                for (const rect of shown) {
                    const width = Math.min(box.x + box.width, rect.x + rect.width) - Math.max(box.x, rect.x);
                    const height = Math.min(box.y + box.height, rect.y + rect.height) - Math.max(box.y, rect.y);
                    if (width > 1 && height > 1) return true;
                }
            }
        }
        return false;
    }

    /** What covers a page in this view: drawable tiles, settled failures and the version bridge (as `coverage` counts them). */
    private pageCover(page: number, view: ViewState, device: GfxDevice | null): readonly Readonly<Rect>[] {
        const own = this.coverBoxes(device).get(page) ?? NO_BOXES;
        const failed = this.failedBoxes(page);
        const bridge = this.currentBridge(view).filter(item => item.entry.key.pageOrRegion === String(page) &&
            (device ? this.bridgeTextures.get(item.entry.id)?.device === device : this.bridgeReady.has(item.entry.id))).map(item => item.pixels.world);
        return failed.length || bridge.length ? [...own, ...failed, ...bridge] : own;
    }

    /** Remembers, in device pixels, the page content a presented frame showed (the frame's own view, never a capture's). */
    private noteShown(view: ViewState, device: GfxDevice | null): void {
        if (view !== this.latestView) return;
        if (this.holdSince !== null) { this.holdSince = null; this.host.wakeAt(null); }
        const input = this.latestDemand;
        if (!input) { this.shownRects = NO_BOXES; return; }
        const rects: Rect[] = [];
        for (const index of this.visiblePageIndices(input)) {
            const page = input.stack.rects[index];
            const area = clipped(page, input.viewport);
            if (!area) continue;
            const cover = this.pageCover(index, view, device);
            if (covers(area, cover)) { rects.push(project(area, page, view)); continue; }
            for (const box of cover) {
                const part = clipped(box, area);
                if (part) rects.push(project(part, page, view));
            }
        }
        this.shownRects = rects;
    }

    cpuWorkingSet(physical: Readonly<{ width: number; height: number }>): { mandatoryBytes: number; prefetchBytes: number } {
        if (!Number.isFinite(physical.width) || !Number.isFinite(physical.height) || physical.width <= 0 || physical.height <= 0) {
            return { mandatoryBytes: 0, prefetchBytes: 0 };
        }
        const q = Math.min(1, 8192 / physical.width, 8192 / physical.height,
            Math.sqrt(16777216 / (physical.width * physical.height)));
        const width = Math.ceil(physical.width * q), height = Math.ceil(physical.height * q);
        const input = this.latestDemand, view = this.latestView;
        if (!input || !view) {
            const columns = Math.ceil(width / 512) + 1, rows = Math.ceil(height / 512) + 1;
            const mandatoryBytes = columns * rows * 514 * 514 * 4 + (this.mirror ? (width + 2 * columns) * (height + 2 * rows) * 4 : 0);
            const outer = (Math.ceil(2 * width / 512) + 1) * (Math.ceil(2 * height / 512) + 1);
            return { mandatoryBytes, prefetchBytes: Math.max(0, outer - columns * rows) * 514 * 514 * 4 };
        }
        const factor = view.camera.z * view.viewport.dpr;
        const viewport = { x: input.viewport.x, y: input.viewport.y, width: width / factor, height: height / factor };
        const requests = planPdfTileDemand({ ...input, viewport, moving: false, covered: () => false }).requests;
        const seen = new Set<string>();
        let mandatoryBytes = 0, prefetchBytes = 0;
        for (const request of requests) {
            const key = request.text;
            if (seen.has(key)) continue;
            seen.add(key);
            const bounds = rect(request);
            const bytes = request.tile.textureWidth * request.tile.textureHeight * 4;
            if (request.adjacent) { mandatoryBytes += bytes; continue; }
            if (!intersects(bounds, viewport)) { prefetchBytes += bytes; continue; }
            mandatoryBytes += bytes;
            if (this.mirror) {
                const left = Math.max(bounds.x, viewport.x), top = Math.max(bounds.y, viewport.y);
                const right = Math.min(bounds.x + bounds.width, viewport.x + viewport.width);
                const bottom = Math.min(bounds.y + bounds.height, viewport.y + viewport.height);
                const scale = request.scale.scale;
                const w = Math.min(request.tile.textureWidth, Math.ceil((right - left) * scale) + 3);
                const h = Math.min(request.tile.textureHeight, Math.ceil((bottom - top) * scale) + 3);
                mandatoryBytes += w * h * 4;
            }
        }
        return { mandatoryBytes, prefetchBytes };
    }

    expireBridge(): void {
        for (const texture of this.bridgeTextures.values()) texture.device.destroy(texture.handle);
        this.bridgeTextures.clear();
        this.bridgeReady.clear();
        this.host.invalidate('pdf-bridge-expired');
    }

    retry(): void { this.failed.clear(); this.bridgeFailed.clear(); this.host.invalidate('pdf-tile-retry'); }

    hide(): void {
        this.mirrorJob = null;
        for (const [key, entry] of this.entries) this.remove(key, entry);
        this.desired.clear();
        // A hidden pane's canvas is zeroed: nothing it showed is on screen to keep, so a shown pane never holds for it.
        this.shownRects = NO_BOXES;
        this.holdSince = null;
    }

    memory(): { gpuBytes: number; cpuBytes: number } {
        let gpuBytes = (this.frameTexture ? 8 : 0) + this.texturePool.memory() + this.tileBytes, cpuBytes = 0;
        for (const texture of this.bridgeTextures.values()) gpuBytes += texture.bytes;
        for (const entry of this.entries.values()) {
            cpuBytes += entry.lease?.bytes ?? 0;
        }
        for (const entry of this.retiring) cpuBytes += entry.lease?.bytes ?? 0;
        return { gpuBytes, cpuBytes };
    }
    revision(): number { return this.contentRevision; }
    needsFrame(): boolean { return this.pendingFrame; }
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.mirrorJob = null;
        this.hide();
        this.failed.clear();
        this.releaseGpu(this.host.device() ? 'pressure' : 'context-lost');
        this.drawnPages.clear();
        this.drawnStack = null;
    }

    private currentBridge(view: ViewState): readonly BorrowedMirror<PdfMirrorPixels>[] {
        const snapshot = this.mirror?.view(view);
        return snapshot ? this.bridge?.pixels.read(snapshot)?.entries ?? [] : [];
    }

    private prepareBridge(view: ViewState, budget: FrameBudget, device: GfxDevice | null): void {
        const entries = this.currentBridge(view);
        const valid = new Set(entries.map(item => item.entry.id));
        if (this.bridgeReady.size) this.drawVersion++;
        for (const id of this.bridgeFailed) if (!valid.has(id)) this.bridgeFailed.delete(id);
        this.bridgeReady = new Set();
        for (const [id, texture] of this.bridgeTextures) {
            if (!valid.has(id) || texture.device !== device) {
                this.drawVersion++;
                this.bridgeTextures.delete(id);
                texture.device.destroy(texture.handle);
            }
        }
        for (const item of entries) {
            if (budget.shouldYield()) { this.pendingFrame = true; break; }
            if (this.bridgeFailed.has(item.entry.id)) continue;
            const bitmap = item.pixels.bitmap;
            const existing = this.bridgeTextures.get(item.entry.id);
            if (device && existing?.device === device) continue;
            if (!device) {
                if (!budget.claimUpload(bitmap.width * bitmap.height * 4)) { this.pendingFrame = true; break; }
                this.drawVersion++; this.bridgeReady.add(item.entry.id); continue;
            }
            const texture = this.acquireTexture(device, bitmap.width, bitmap.height);
            if (!texture) { this.awaitGpuCapacity(bitmap.width * bitmap.height * 4); break; }
            if (!budget.claimUpload(bitmap.width * bitmap.height * 4)) { this.texturePool.release(texture); this.pendingFrame = true; break; }
            try {
                device.writeTexture(texture.handle, { x: 0, y: 0, width: bitmap.width, height: bitmap.height },
                    { source: bitmap, premultiplied: true, colorSpace: 'srgb', origin: 'top-left' });
                this.drawVersion++;
                this.bridgeTextures.set(item.entry.id, texture);
            } catch (error) {
                device.destroy(texture.handle);
                this.bridgeFailed.add(item.entry.id);
                auditCount('pdf-page', 'bridge-upload-failed');
                this.onError(error, null);
            }
        }
    }

    private mirrorJobCurrent(job: MirrorJob): boolean {
        if (this.disposed || !this.isCurrent() || !this.latestView || !this.mirror) return false;
        const current = this.mirror.view(this.latestView);
        if (!current || mirrorViewKey(current) !== job.key) return false;
        const input = this.demand(this.latestView), token = renderTokenKey(input.token);
        const docKey = pdfDocKey({ ...input.token, source: input.source });
        if (renderTokenKey(current.token) !== token || current.sourceRole !== input.source ||
            current.geometryDigest !== input.geometryDigest || current.colourVersion !== 0 ||
            getPdfFontEpoch(docKey) !== (input.fontEpoch ?? 0) ||
            !current.contentRevision.startsWith(pdfMirrorProfilePrefix(input.variant, docKey))) return false;
        return job.entries.every(({ request }) => request.key.documentToken === token && request.key.sourceRole === input.source &&
            request.key.colourVersion === current.colourVersion && request.key.contentRevision === pdfVariantRevision(
                input.variant === 'plain' ? 'plain' : input.pageVariant?.(request.page) ?? input.variant, input.fontEpoch ?? 0));
    }

    /** `moving`: the slow tail of a motion, whose wanted previews ahead are kept (the view still reaches them). */
    private yieldOffViewRasters(requests: readonly PdfTileRequest[], viewport: Readonly<Rect>, cap: number, moving: boolean): void {
        let running = 0, waiting = 0;
        for (const entry of this.entries.values()) if (!entry.settled) running++;
        if (running < cap) return;
        for (const request of requests) {
            if (request.level !== 'exact' || !intersects(rect(request), viewport)) continue;
            if (!this.entries.get(request.text) && !this.failed.has(request.text)) waiting++;
        }
        if (waiting === 0) return;
        for (const [key, entry] of this.entries) {
            if (waiting <= cap - running) break;
            if (entry.settled || intersects(rect(entry.request), viewport) || moving && entry.wanted) continue;
            auditCount('pdf-page', 'raster-yielded');
            this.remove(key, entry); running--;
        }
    }

    private slotFreed(): void {
        if (!this.slotWaiting || this.disposed) return;
        this.slotWaiting = false;
        this.host.invalidate('pdf-tile-slot');
    }

    /** `urgent`: what this frame's plan says of the tile (an entry keeps the request it was asked with, and a preview asked as
     * prefetch far ahead is urgent once its page is near). */
    private uploadTile(device: GfxDevice, key: string, entry: Entry, budget: FrameBudget, urgent = entry.request.urgent): 'done' | 'capacity' | 'budget' {
        const bitmap = entry.bitmap!;
        const solid = entry.solid ?? null;
        const width = solid ? 1 : bitmap.width, height = solid ? 1 : bitmap.height, bytes = width * height * 4;
        const edge = entry.request.level === 'low' ? PREVIEW_MAX_EDGE + 2 : TILE_EDGE;
        if (width > edge || height > edge) {
            this.failed.set(key, entry.request);
            this.onError(new RangeError('PDF tile is larger than a tile texture'), entry.request);
            return 'done';
        }
        let granted = budget.upload.remainingBytes < bytes && this.restGrant >= bytes;
        if (budget.upload.remainingBytes < bytes && !granted) { this.pendingFrame = true; return 'budget'; }
        const again = !!entry.texture;
        this.dropTexture(entry);
        let texture: PooledTexture | null;
        try {
            const view = this.latestDemand?.viewport;
            // A texture let go by an earlier tile of the same size is reused: every upload used to create a texture of its own.
            texture = this.texturePool.take(device, width, height);
            if (texture) auditCount('pdf-page', 'texture-reused');
            else if (view && !intersects(rect(entry.request), view) && !urgent && !entry.request.adjacent) {
                texture = createTileTexture(this.host.allocator.gpu, device, width, height, { prefetch: true });
                // Previews kept from pages passed are the layer's own idle room: a page ahead outranks them. Refused while they
                // held it, a 1-worker, 64 MB-pool fling had 95 preview uploads refused (0.72 blank area·s against 0.28).
                if (!texture && entry.request.level === 'low' && this.releaseKeptPreviews(bytes)) {
                    // A page of the same size gives its texture straight over; any other goes back to the allocator first.
                    texture = this.texturePool.take(device, width, height);
                    if (!texture) {
                        this.texturePool.clear(false);
                        texture = createTileTexture(this.host.allocator.gpu, device, width, height, { prefetch: true });
                    }
                }
                if (!texture) { auditCount('pdf-page', 'upload:prefetch-refused'); return 'capacity'; }
            } else {
                // Asked quietly first and then from the layer's own room: asked as need at once, a texture the layer could have made
                // room for was the governor's pressure, which degraded the whole pane (128 MiB class, a 50-page fling: quality 0.8).
                texture = createTileTexture(this.host.allocator.gpu, device, width, height, { quiet: true });
                if (!texture) texture = this.reclaimFor(device, width, height, bytes);
                if (!texture) texture = createTileTexture(this.host.allocator.gpu, device, width, height);
            }
            for (let attempt = 0; !texture && attempt < STANDIN_RELEASES_PER_TILE && this.releaseStandinUnder(rect(entry.request)); attempt++) {
                texture = createTileTexture(this.host.allocator.gpu, device, width, height);
            }
        } catch (error) {
            if (budgetRefusal(error)) { this.awaitGpuCapacity(bytes); return 'capacity'; }
            this.failed.set(key, entry.request); this.onError(error, entry.request); return 'done';
        }
        if (!texture) { this.awaitGpuCapacity(bytes); return 'capacity'; }
        if (this.entries.get(key) !== entry || !entry.bitmap) { this.texturePool.release(texture); return 'done'; }
        // A claim the frame refuses for room (the progress upload taken, an optional layer's share) falls back to the grant, which
        // is above the frame's allowance; one refused for time never does, or a moving frame would upload past its deadline.
        if (!granted && !budget.claimUpload(bytes)) {
            if (this.restGrant < bytes || budget.shouldYield() || performance.now() >= budget.upload.deadline) {
                this.texturePool.release(texture); this.pendingFrame = true; return 'budget';
            }
            granted = true;
        }
        if (granted) { this.restGrant -= bytes; auditCount('pdf-page', 'upload:rest-grant'); }
        try {
            device.writeTexture(texture.handle, { x: 0, y: 0, width, height }, solid
                ? { source: solid, rowBytes: 4, premultiplied: true, colorSpace: 'srgb', origin: 'top-left' }
                : { source: bitmap, premultiplied: true, colorSpace: 'srgb', origin: 'top-left' });
        } catch (error) {
            texture.device.destroy(texture.handle);
            if (budgetRefusal(error)) { this.awaitGpuCapacity(bytes); return 'capacity'; }
            this.failed.set(key, entry.request); this.onError(error, entry.request); return 'done';
        }
        entry.texture = texture;
        this.drawVersion++;
        this.tileBytes += bytes;
        this.coverCache = null;
        if (again) auditCount('pdf-page', 're-upload');
        auditCount('pdf-page', solid ? 'tile-upload:solid' : 'tile-upload', 1, { px: width * height });
        consumePdfTileArrival(bitmap);
        return 'done';
    }

    /** A preview is the only thing that covers its page: it is granted its own upload (one texture of up to ~4 MB, over a frame's
     * ~1 MB allowance), PREVIEW_UPLOADS_PER_FRAME a frame. */
    private uploadPreview(device: GfxDevice, key: string, entry: Entry, budget: FrameBudget, urgent: boolean): 'done' | 'capacity' | 'budget' {
        this.restGrant = entry.request.tile.textureWidth * entry.request.tile.textureHeight * 4;
        try { return this.uploadTile(device, key, entry, budget, urgent); } finally { this.restGrant = 0; }
    }

    /** Lets go of previews no plan wants and off screen, least recently used first, until `bytes` are free. */
    private releaseKeptPreviews(bytes: number): boolean {
        const viewport = this.latestDemand?.viewport;
        if (!viewport) return false;
        let kept: Array<[string, Entry]> | null = null;
        for (const item of this.entries) {
            const [key, entry] = item;
            if (entry.texture && entry.request.level === 'low' && !this.desired.has(key) && entry.drawnFrame !== this.preparedFrame &&
                !intersects(rect(entry.request), viewport)) (kept ??= []).push(item);
        }
        if (!kept) return false;
        kept.sort((a, b) => a[1].used - b[1].used);
        let freed = 0;
        for (const [key, entry] of kept) {
            if (freed >= bytes) break;
            freed += entry.texture!.bytes;
            this.remove(key, entry);
        }
        auditCount('pdf-page', 'preview-released-for-ahead', 1, { bytes: freed });
        return true;
    }

    private dropTexture(entry: Entry, lost = false): void {
        const texture = entry.texture;
        if (!texture) return;
        entry.texture = undefined;
        this.drawVersion++;
        this.tileBytes -= texture.bytes;
        this.coverCache = null;
        if (!lost) this.texturePool.release(texture);
    }

    private releaseTile(entry: Entry, lost = false): void {
        this.dropTexture(entry, lost);
        if (entry.bitmap || !entry.settled) return;
        this.remove(entry.request.text, entry);
    }

    private dropAllTiles(lost: boolean): void {
        for (const entry of this.entries.values()) this.releaseTile(entry, lost);
    }

    private dropForeignTiles(device: GfxDevice): void {
        for (const entry of this.entries.values()) if (entry.texture && entry.texture.device !== device) this.releaseTile(entry);
    }

    private evictTiles(bytes: number, input: PdfFrameDemand): number {
        const candidates = [...this.entries.values()].filter(entry => entry.texture && this.evictableTile(entry, input))
            .map(entry => ({ entry, rank: this.evictionRank(entry, input) }))
            .sort((a, b) => b.rank - a.rank);
        let freed = 0;
        for (const { entry } of candidates) {
            if (freed >= bytes) break;
            const size = entry.texture!.bytes;
            this.releaseTile(entry);
            freed += size;
        }
        return freed;
    }

    private awaitGpuCapacity(bytes: number): void {
        const allocator = this.host.allocator.gpu;
        if (this.awaitingGpu || !allocator.whenAvailable) return;
        this.awaitingGpu = true;
        allocator.whenAvailable(() => { this.awaitingGpu = false; this.host.invalidate('pdf-gpu-capacity'); }, bytes);
    }

    private mirrorCrop(entry: Entry): { left: number; top: number; right: number; bottom: number; sx: number; sy: number;
        width: number; height: number; bytes: number } | null {
        const bitmap = entry.bitmap;
        if (!bitmap) return null;
        const bounds = rect(entry.request);
        const left = bounds.x, top = bounds.y, right = bounds.x + bounds.width, bottom = bounds.y + bounds.height;
        const scale = entry.request.scale.scale, edges = entry.request.tile.edges;
        const sx = Math.max(0, Math.floor(1 + (left - edges.left) * scale) - 1);
        const sy = Math.max(0, Math.floor(1 + (top - edges.top) * scale) - 1);
        const ex = Math.min(bitmap.width, Math.ceil(1 + (right - edges.left) * scale) + 1);
        const ey = Math.min(bitmap.height, Math.ceil(1 + (bottom - edges.top) * scale) + 1);
        const width = ex - sx, height = ey - sy;
        return width > 0 && height > 0 ? { left, top, right, bottom, sx, sy, width, height, bytes: width * height * 4 } : null;
    }

    private awaitMirrorCapacity(bytes: number): boolean {
        const allocator = this.host.allocator.cpu;
        if (!allocator.whenAvailable) return false;
        if (this.mirrorWaiting) return true;
        this.mirrorWaiting = true;
        allocator.whenAvailable(() => { this.mirrorWaiting = false; this.host.invalidate(`${MIRROR_PROGRESS_REASON}pdf-capacity`); }, bytes);
        return true;
    }

    private awaitCpuCapacity(bytes: number): void {
        const allocator = this.host.allocator.cpu;
        if (this.awaitingCpu || !allocator.whenAvailable) return;
        this.awaitingCpu = true;
        allocator.whenAvailable(() => { this.awaitingCpu = false; this.host.invalidate('pdf-cpu-capacity'); }, bytes);
    }

    private heldMirrorId(entry: Entry | undefined, view: MirrorView): string | null {
        if (!entry || !this.mirror) return null;
        const id = this.mirrorIds.get(mirrorVersionKey(view, entry.request));
        return id && this.mirror.store.holds(id) ? id : null;
    }

    private mirrorHeld(entry: Entry | undefined, view: MirrorView): boolean {
        return this.heldMirrorId(entry, view) !== null;
    }

    private reuseHeldMirrors(job: MirrorJob): void {
        while (job.index < job.entries.length) {
            const entry = job.entries[job.index];
            const id = this.heldMirrorId(entry, job.view);
            if (!id) return;
            job.ids.push(id);
            if (entry.request.level === 'low') job.lowIds.add(id);
            job.index++;
        }
    }

    private pruneMirrorIds(): void {
        for (const [version, id] of this.mirrorIds) {
            if (!this.mirror?.store.holds(id)) this.mirrorIds.delete(version);
        }
    }

    private prepareMirror(view: ViewState, input: PdfFrameDemand,
        requests: readonly PdfTileRequest[], budget: FrameBudget): void {
        const mirror = this.mirror;
        const snapshot = mirror?.view(view);
        if (!mirror || !snapshot || input.moving || this.disposed) { this.mirrorJob = null; return; }
        const key = mirrorViewKey(snapshot);
        if (key === this.mirrorKey) return;
        if (key === this.mirrorTrimmed && (this.mirrorWaiting || this.mirrorSkipped === key)) return;
        if (this.mirrorJob?.key !== key) {
            const exact = requests.filter(request => request.level === 'exact' && intersects(rect(request), input.viewport));
            const entries = exact.map(request => this.entries.get(request.text));
            if (!entries.length || entries.some(entry => !entry?.settled)) { this.mirrorJob = null; return; }
            if (entries.some(entry => !entry?.bitmap && !this.mirrorHeld(entry, snapshot))) {
                if (this.mirrorSkipped !== key) auditCount('pdf-page', 'fallback:mirror-kept-older');
                this.mirrorSkipped = key; this.mirrorJob = null; return;
            }
            const low = requests.filter(request => request.level === 'low' && intersects(rect(request), input.viewport))
                .map(request => this.entries.get(request.text))
                .filter((entry): entry is Entry => !!entry?.bitmap);
            this.mirrorJob = { key, view: snapshot, entries: [...low, ...entries as Entry[]], ids: [],
                lowIds: new Set(), index: 0, pending: false };
        }
        const job = this.mirrorJob;
        if (!job || job.pending || budget.shouldYield()) return;
        if (!this.mirrorJobCurrent(job)) { this.mirrorJob = null; return; }
        this.reuseHeldMirrors(job);
        if (job.index === job.entries.length) {
            const mirrors = mirror.store.mirrors;
            mirrors.commitFrame(job.view, job.ids, true, job.lowIds);
            const borrow = mirrors.borrow(job.view, performance.now());
            const sharp = borrow.sharpEligible(job.view);
            borrow.release();
            if (sharp) {
                mirrors.retainViewport(new Set(job.ids));
                mirror.store.remember(job.view);
                this.mirrorKey = job.key;
                this.mirrorTrimmed = '';
            } else {
                let missing = 0;
                job.ids.forEach((id, index) => { if (!mirrors.holds(id)) missing += this.mirrorCrop(job.entries[index])?.bytes ?? 0; });
                auditCount('pdf-page', 'mirror:trimmed-wait', 1, { bytes: missing });
                if (!this.awaitMirrorCapacity(missing)) this.mirrorSkipped = key;
                this.mirrorTrimmed = key;
            }
            this.mirrorJob = null;
            return;
        }
        const entry = job.entries[job.index];
        const bitmap = entry.bitmap;
        if (!bitmap || this.entries.get(entry.request.text) !== entry) { this.mirrorJob = null; return; }
        const crop = this.mirrorCrop(entry);
        if (!crop) { this.mirrorJob = null; return; }
        const { left, top, right, bottom, sx, sy, width, height } = crop;
        const scale = entry.request.scale.scale, edges = entry.request.tile.edges;
        const lease = this.host.allocator.cpu.reserve(width * height * 4);
        if (!lease) { this.awaitCpuCapacity(width * height * 4); return; }
        job.pending = true;
        void createImageBitmap(bitmap, sx, sy, width, height).then(copy => {
            if (this.mirrorJob !== job || !this.mirrorJobCurrent(job)) {
                copy.close(); this.host.allocator.cpu.release(lease); return;
            }
            const world = { x: left, y: top, width: right - left, height: bottom - top };
            const page = input.stack.rects[entry.request.page];
            const source = { x: 1 + (left - edges.left) * scale - sx, y: 1 + (top - edges.top) * scale - sy,
                width: world.width * scale, height: world.height * scale };
            let id: string | null;
            try {
                id = mirror.store.publish({ token: job.view.token, key: { ...entry.request.key, contentRevision: job.view.contentRevision },
                    geometryDigest: job.view.geometryDigest, tier: entry.request.level === 'low' ? 'low' : 'exact', neededByCurrentFrame: true,
                    pixels: { bitmap: copy, world, source, page }, lease });
            } catch (error) {
                copy.close(); this.host.allocator.cpu.release(lease); this.mirrorJob = null;
                this.onError(error, entry.request); return;
            }
            if (!id) { copy.close(); this.host.allocator.cpu.release(lease); this.mirrorJob = null; return; }
            job.ids.push(id);
            if (entry.request.level === 'low') job.lowIds.add(id);
            this.mirrorIds.set(mirrorVersionKey(job.view, entry.request), id);
            if (this.mirrorIds.size > MIRROR_VERSION_LIMIT) this.pruneMirrorIds();
            job.index++;
            job.pending = false;
            if (this.onScreen(entry.request)) this.host.invalidate(`${MIRROR_PROGRESS_REASON}pdf-arrived`);
        }, error => {
            this.host.allocator.cpu.release(lease);
            if (this.mirrorJob === job) { this.mirrorJob = null; this.onError(error, entry.request); }
        });
    }

    private covered(page: number, area: Readonly<Rect>, device: GfxDevice | null,
        additional: readonly Readonly<Rect>[] = []): boolean {
        const own = this.coverBoxes(device).get(page) ?? NO_BOXES;
        return covers(area, additional.length ? [...additional, ...own] : own);
    }

    // Only tiles the current plan still asks for: a tile that failed at another scale says nothing about the page as drawn
    // now (a page too heavy at 299% may draw at 100%).
    private failedBoxes(page: number): readonly Readonly<Rect>[] {
        if (!this.failed.size) return NO_BOXES;
        let boxes: Readonly<Rect>[] | null = null;
        for (const [key, request] of this.failed) if (request.page === page && this.desired.has(key)) (boxes ??= []).push(rect(request));
        return boxes ?? NO_BOXES;
    }

    /** Pages on screen with a tile that could not be drawn, in page order. */
    failedPagesOnScreen(): readonly number[] {
        const demand = this.latestDemand;
        if (!this.failed.size || !demand || this.disposed) return [];
        const pages = new Set<number>();
        for (const [key, request] of this.failed) if (this.desired.has(key) && intersects(rect(request), demand.viewport)) pages.add(request.page);
        return [...pages].sort((a, b) => a - b);
    }

    private drawablePlanBoxes(device: GfxDevice | null): Map<number, Readonly<Rect>[]> {
        const boxes = new Map<number, Readonly<Rect>[]>();
        for (const [key, entry] of this.entries) {
            if (!this.desired.has(key) || !drawableOn(entry, device) || (device && entry.texture?.device !== device)) continue;
            const list = boxes.get(entry.request.page) ?? [];
            list.push(rect(entry.request));
            boxes.set(entry.request.page, list);
        }
        return boxes;
    }

    private coverBoxes(device: GfxDevice | null): ReadonlyMap<number, readonly Readonly<Rect>[]> {
        const cached = this.coverCache;
        if (cached && cached.device === device) return cached.boxes;
        const boxes = new Map<number, Readonly<Rect>[]>();
        for (const entry of this.entries.values()) {
            if (!drawableOn(entry, device) || (device && entry.texture?.device !== device)) continue;
            const list = boxes.get(entry.request.page) ?? [];
            list.push(rect(entry.request));
            boxes.set(entry.request.page, list);
        }
        this.coverCache = { device, boxes };
        return boxes;
    }

    private visiblePageIndices(input: PdfFrameDemand): readonly number[] {
        const result = this.pageScratch;
        result.length = 0;
        for (let index = Math.max(0, pageAt(input.stack, input.viewport.y)); index < input.stack.rects.length; index++) {
            const page = input.stack.rects[index];
            if (page.y >= input.viewport.y + input.viewport.height) break;
            if (intersects(page, input.viewport)) result.push(index);
        }
        return result;
    }

    private notePaper(stack: Readonly<PageStack>, index: number): void {
        if (this.drawnStack !== stack) {
            this.drawnPages.clear();
            this.drawnStack = stack;
        }
        if (this.drawnPages.has(index)) return;
        const page = stack.rects[index];
        this.drawnPages.set(index, Object.freeze({ x: page.x, y: page.y, width: page.width, height: page.height }));
    }

    private drawable(view: ViewState, current: boolean, device: GfxDevice | null = null, rasterScale = 0, exactLast = false): Entry[] {
        const out = this.drawScratch;
        // A reused memo had no unready entry, so this is also its answer.
        this.drewUnadmitted = false;
        if (!current) { out.length = 0; this.underlay = 0; return out; }
        const memo = this.drawMemo;
        if (memo && memo.view === view && memo.order === this.settledOrder && memo.device === device && memo.rasterScale === rasterScale &&
            memo.revision === this.contentRevision && memo.version === this.drawVersion && memo.exactLast === exactLast && !memo.unready) return out;
        out.length = 0;
        this.underlay = 0;
        const viewport = { x: view.camera.x, y: view.camera.y, width: view.viewport.width / view.camera.z, height: view.viewport.height / view.camera.z };
        this.settledOrder ??= [...this.entries.values()].filter(entry => entry.settled)
            .sort((a, b) => a.request.scale.scale - b.request.scale.scale);
        const previous = memo?.view.camera, camera = view.camera;
        const travelling = view.moving && (!previous || previous.x !== camera.x || previous.y !== camera.y || previous.z !== camera.z);
        const exact = exactLast && rasterScale > 0 ? rasterScale : undefined;
        for (const entry of this.settledOrder) {
            if (intersects(rect(entry.request), viewport) && (exact === undefined || scaleDiffers(entry.request.scale.scale, exact))) out.push(entry);
        }
        if (exact !== undefined) {
            for (const entry of this.settledOrder) {
                if (intersects(rect(entry.request), viewport) && !scaleDiffers(entry.request.scale.scale, exact)) out.push(entry);
            }
        }
        const hidden = this.hiddenScratch;
        hidden.length = out.length;
        hidden.fill(false);
        const ready = this.readyScratch;
        ready.length = out.length;
        let unready = false;
        // canvas2d: a page's preview and, at rest or slow, its visible sharp tiles are what the picture waits on, admitted over the
        // frame's upload allowance (`imageReady` urgent).
        const settling = !view.moving || Math.abs(view.velocity?.y ?? 0) < SLOW_VIEWPORTS_PER_S * viewport.height;
        const drawableNow = (entry: Entry): boolean => device ? entry.texture?.device === device : !!entry.bitmap &&
            this.host.imageReady(entry.bitmap, entry.request.level === 'low' || settling && exact !== undefined && !scaleDiffers(entry.request.scale.scale, exact));
        if (!travelling && out.length > 1) {
            const cover = this.coverScratch;
            cover.clear();
            for (let i = out.length - 1; i >= 0; i--) {
                const entry = out[i], box = rect(entry.request), boxes = cover.get(entry.request.page);
                const area = clipped(box, viewport);
                hidden[i] = !!area && !!boxes && covers(area, boxes);
                if (hidden[i]) { auditCount('pdf-page', 'draw-culled'); continue; }
                ready[i] = drawableNow(entry);
                if (!ready[i]) continue;
                if (boxes) boxes.push(box); else cover.set(entry.request.page, [box]);
            }
        } else for (let i = 0; i < out.length; i++) ready[i] = drawableNow(out[i]);
        if (!device) {
            const below = this.coverScratch;
            below.clear();
            for (let i = 0; i < out.length; i++) {
                if (hidden[i]) continue;
                const entry = out[i], box = rect(entry.request), boxes = below.get(entry.request.page);
                if (ready[i]) { if (boxes) boxes.push(box); else below.set(entry.request.page, [box]); continue; }
                if (!entry.bitmap) continue;
                unready = true;
                const area = clipped(box, viewport);
                if (area && boxes && covers(area, boxes)) { hidden[i] = true; auditCount('pdf-page', 'draw-unready-covered'); }
                // A bitmap this frame could not admit cancels canvas2d's whole frame when drawn: that is a hold, so it follows the
                // hold rule. Moving, or held past HOLD_MAX_MS, it is left out and paper (or a coarser tile) shows for a frame.
                else if (view.moving || !this.holding()) { hidden[i] = true; auditCount('pdf-page', 'draw-unready-skipped'); }
                else this.drewUnadmitted = true;
            }
        }
        // While moving, a page shows one level: its preview until its visible sharp tiles are all in, then the sharp tiles. Mixed, a
        // page swept past as a checkerboard of sharp and soft squares.
        const stack = this.latestView === view ? this.latestDemand?.stack : undefined;
        const under = this.underScratch;
        under.length = out.length;
        under.fill(false);
        let underlay = 0;
        if (view.moving && exact !== undefined && stack) {
            let previewed: Set<number> | null = null;
            for (let i = 0; i < out.length; i++) if (!hidden[i] && ready[i] && out[i].request.level === 'low') (previewed ??= new Set()).add(out[i].request.page);
            if (previewed) for (const page of previewed) {
                const area = stack.rects[page] && clipped(stack.rects[page], viewport);
                if (!area) continue;
                const sharp: Rect[] = [];
                for (let i = 0; i < out.length; i++) {
                    const entry = out[i];
                    if (!hidden[i] && ready[i] && entry.request.page === page && !scaleDiffers(entry.request.scale.scale, exact)) sharp.push(rect(entry.request));
                }
                if (!sharp.length || covers(area, sharp)) continue;
                let previews: Rect[] | null = null;
                for (let i = 0; i < out.length; i++) {
                    const entry = out[i];
                    if (entry.request.page !== page || scaleDiffers(entry.request.scale.scale, exact)) continue;
                    // canvas2d makes an image resident only by drawing it, and admits ~8 a frame: hidden here, the same few
                    // were admitted every frame and never stuck, so a page could not turn sharp until the view rested (sharp
                    // 134 ms after a fling's stop, 0 on WebGL2, which uploads in prepare). An admitted tile is drawn beneath
                    // the page's opaque preview instead: uploaded, not shown.
                    if (!device && !hidden[i] && ready[i]) {
                        previews ??= out.filter((other, k) => !hidden[k] && ready[k] && other.request.page === page && other.request.level === 'low')
                            .map(other => rect(other.request));
                        const box = clipped(rect(entry.request), viewport);
                        if (box && covers(box, previews)) { under[i] = true; underlay++; auditCount('pdf-page', 'draw:page-level-under'); continue; }
                    }
                    hidden[i] = true; auditCount('pdf-page', 'draw:page-level-held');
                }
            }
        }
        let j = 0;
        if (underlay) {
            // Beneath every other tile, so the page's preview covers them; the rest keep their order.
            const rest = this.drawScratchRest;
            rest.length = 0;
            for (let i = 0; i < out.length; i++) if (under[i]) out[j++] = out[i]; else if (!hidden[i]) rest.push(out[i]);
            for (const entry of rest) out[j++] = entry;
            this.underlay = underlay;
        } else for (let i = 0; i < out.length; i++) if (!hidden[i]) out[j++] = out[i];
        out.length = j;
        this.drawMemo = { view, order: this.settledOrder, device, rasterScale, revision: this.contentRevision, version: this.drawVersion, exactLast, unready };
        return out;
    }

    private quad(request: PdfTileRequest, page: Readonly<Rect>, view: ViewState): { source: Rect; destination: Rect } {
        const bounds = rect(request), edges = request.tile.edges, scale = request.scale.scale, out = this.tileQuad;
        out.source.x = 1 + (bounds.x - edges.left) * scale;
        out.source.y = 1 + (bounds.y - edges.top) * scale;
        out.source.width = bounds.width * scale;
        out.source.height = bounds.height * scale;
        projectInto(bounds, page, view, out.destination);
        return out;
    }

    private evictUnneeded(viewport: Readonly<Rect>, neededBytes: number, visibleNeed: boolean): void {
        const candidates = this.entries.evictable(this.desired, viewport, entry => rect(entry.request), entry => !!entry.bitmap);
        candidates.sort((a, b) => Number(a[1].request.level === 'low') - Number(b[1].request.level === 'low') ||
            a[1].used - b[1].used);
        if (visibleNeed) {
            const centre = { x: viewport.x + viewport.width / 2, y: viewport.y + viewport.height / 2 };
            const distance = (entry: Entry): number => { const box = rect(entry.request);
                return Math.hypot(box.x + box.width / 2 - centre.x, box.y + box.height / 2 - centre.y); };
            const prefetch: Array<[string, Entry]> = [], standIns: Array<[string, Entry]> = [];
            for (const item of this.entries) {
                const [key, entry] = item;
                if (!entry.bitmap) continue;
                const onView = intersects(rect(entry.request), viewport);
                if (this.desired.has(key) && !onView) prefetch.push(item);
                else if (!this.desired.has(key) && onView) standIns.push(item);
            }
            prefetch.sort((a, b) => distance(b[1]) - distance(a[1]));
            standIns.sort((a, b) => a[1].used - b[1].used);
            candidates.push(...prefetch, ...standIns);
        }
        let freed = 0;
        for (const [key, entry] of candidates) {
            if (freed >= neededBytes) break;
            freed += entry.lease?.bytes ?? 0;
            this.remove(key, entry);
        }
        if (freed && visibleNeed) auditCount('pdf-page', 'evict-for-view', 1, { bytes: freed });
    }

    private remove(key: string, entry: Entry): void {
        this.coverCache = null;
        if (this.entries.get(key) !== entry) return;
        if (entry.settled || entry.texture) this.drawVersion++;
        this.entries.delete(key);
        entry.controller.abort();
        this.dropTexture(entry);
        if (entry.settled) {
            this.contentRevision++;
            this.settledOrder = null;
            if (entry.bitmap) { forgetPdfTileArrival(entry.bitmap); entry.bitmap.close(); }
            if (entry.lease) this.host.allocator.cpu.release(entry.lease);
        } else {
            // Cancellation is best effort: the transferred bitmap and its CPU
            // reservation remain owned until the producer actually settles.
            this.retiring.add(entry);
        }
    }

    private finishRetiring(entry: Entry): void {
        if (!this.retiring.delete(entry)) return;
        if (entry.lease) this.host.allocator.cpu.release(entry.lease);
    }
}
