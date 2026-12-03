import { auditCount, auditDrawnStart, auditDrawnTake, auditPresent, presentView, renderAuditEnabled } from './renderAudit';
import type { Rect, ViewState } from '../types';
import { deviceContext, imageExtent, paintCanvasIsolation, registerCanvasIsolation } from './canvas2dContext';
import { createColourGroup2d, pageInvertFilter } from './colourGroup2d';
import type { ColourGroup2d } from './colourGroup2d';
import { paintPageScope, paintWorldScope, paneCssTransform, projectPage } from './compositorProjection';
import type { Compositor2DOptions, CompositorAppearance, CompositorCoverage, CompositorLayer, CreatedCompositor2D, IsolationPaintOptions, IsolationReservation, PaneCompositor, PaneSurfaceHost, TexturedQuadOptions, TexturedQuadSpec } from './compositor.types';
import { MIRROR_PROGRESS_REASON, RENDER_CONSTANTS as POLICY } from './constants';
import type { ByteLease, DrawableImage, GfxLimits, GpuPass, RectI, TextureHandle } from './gfx/api';
import type { MemoryCacheHandle } from './memoryGovernor';
import type { BorrowedMirror } from './mirrorSet';
import type { MirrorFrame, MirrorPresentation, PreparedMirrorPresentation } from './paneLifecycle';
import type { PageStack } from './pageStack';
import type { ScheduledEncoding, ScheduledFrame, ScheduledSubmission } from './scheduler';
import { SurfaceBacking } from './surfaceBacking';
import { allocateSurfaceGeneration } from './surfaceGeneration';
import type { ReadySurfaceMetrics, SurfaceCommitTarget } from './surfaceMetrics';
import type { FrameBudget, FrameToken, GpuReleaseReason } from './types';

const benchmarkCanvas = __BME_BENCH__ ? await import('./benchmarkCanvas2D') : null;
const benchmarkDomain = __BME_BENCH__ ? await import('./benchmarkPaintDomain') : null;

export const CANVAS2D_LIMITS: Readonly<GfxLimits> = Object.freeze({
    maxTexture2D: POLICY.maxSurfaceAxisPixels, maxRenderTargetSize: POLICY.maxSurfaceAxisPixels,
    maxViewport: [POLICY.maxSurfaceAxisPixels, POLICY.maxSurfaceAxisPixels] as const,
    maxSamples: 1, uniformAlignment: 1, maxUniformBytes: 0, maxTextureBindings: 0,
});

interface Buffer2D {
    readonly canvas: HTMLCanvasElement;
    readonly native: CanvasRenderingContext2D;
    readonly context: CanvasRenderingContext2D;
    readonly origin: { x: number; y: number };
    readonly lease: ByteLease;
    readonly images: Map<CanvasImageSource, ImageUse>;
    lost: boolean;
}
interface ImageUse {
    readonly source: CanvasImageSource;
    readonly version: string;
    readonly bytes: number;
    lease: ByteLease | null;
    resident: boolean;
    admission: FrameBudget | null;
    admittedFrame?: number;
    /** The frame an urgent grant admitted it in: drawn then even past the upload deadline. */
    grantedFrame?: number;
    /** The last frame a draw asked for this image: only those are admitted ahead of their draw. */
    wantedFrame?: number;
}
interface Crop {
    readonly rect: Rect;
    image: ImageBitmap | null;
    lease: ByteLease | null;
    pending: boolean;
}
interface ImageSourceState {
    readonly source: CanvasImageSource;
    readonly version: string;
    readonly crops: Map<string, Crop>;
    error: unknown;
}
interface Snapshot {
    readonly view: ViewState;
    readonly layers: readonly CompositorLayer[];
    readonly layout: Readonly<PageStack> | null;
    readonly appearance: CompositorAppearance;
    readonly metrics: ReadySurfaceMetrics | null;
    readonly serial: number;
}
interface MirrorJob {
    readonly key: string;
    readonly token: FrameToken;
    readonly buffer: Buffer2D;
    stage: 'upload' | 'colour' | 'copy';
    colour: ColourGroup2d | null;
    timer: ReturnType<typeof setTimeout> | null;
    /** The entries the upload stage drew into `buffer`, which stops at the frame's upload allowance: what the copy shows. */
    drawn: ReadonlySet<string>;
    /** Whether this job's picture was published: it is on screen, and copying it again would only repeat it. */
    shown: boolean;
}
interface ColourJob {
    readonly key: string;
    readonly paint: string;
    readonly frame: ScheduledFrame;
    readonly back: Buffer2D;
    /** The document group as the layers drew it, whole, in `frame`: the job inverts it band by band, it never redraws a layer. */
    readonly source: Buffer2D;
    band: Buffer2D | null;
    y: number;
    stage: 'copy' | 'colour' | 'ready' | 'finished' | 'composited';
    colour: ColourGroup2d | null;
    admission: FrameBudget | null;
    timer: ReturnType<typeof setTimeout> | null;
    /** The frame whose preparation the document layers drew `source` under: the picture the job shows is theirs from it. */
    readonly drawnToken: FrameToken;
}
/** The inverted document group, drawn whole each frame the picture changes (`paintInvertedDirect`). */
const DOCUMENT = 'document-group';
const noMirror: MirrorPresentation = Object.freeze({ presented: false, complete: false, sharp: false, usedMirror: false });
const tileSize = POLICY.tileInteriorPixels;
const gutter = POLICY.tileGutterTexels;
const maxImagePixels = (tileSize + 2 * gutter) ** 2;
const wholeImagePixels = (POLICY.mediaTileInteriorPixels + 2 * gutter) ** 2;
// Per frame, images a layer's picture waits on (`imageReady(image, true)`) are admitted over the upload allowance up to this many
// bytes: at ~4 MiB a frame a resting PDF page's 30 tiles took ~480–530 ms to land on canvas2d against WebGL2's ~270, and at 8
// tiles a frame those that had landed still waited a frame. 24 at rest, as the PDF layer's rest grant on WebGL2; 8 while moving.
const URGENT_ADMIT_BYTES = 24 * maxImagePixels * 4, URGENT_MOVING_ADMIT_BYTES = 8 * maxImagePixels * 4;

function sameToken(a: FrameToken | null, b: FrameToken): boolean {
    return !!a && a.vaultEpoch === b.vaultEpoch && a.documentId === b.documentId && a.bytesGeneration === b.bytesGeneration &&
        a.session === b.session && a.viewLease === b.viewLease && a.deviceGeneration === b.deviceGeneration;
}
function validRect(rect: Readonly<Rect>): boolean {
    return [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width >= 0 && rect.height >= 0;
}
function opaque(ctx: CanvasRenderingContext2D, appearance: CompositorAppearance): void {
    const [r, g, b] = appearance.background;
    ctx.save();
    try {
        ctx.resetTransform(); ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'copy';
        ctx.fillStyle = `rgb(${r * 255} ${g * 255} ${b * 255})`;
        ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    } finally { ctx.restore(); }
}

export class Canvas2DCompositor<T extends object> implements PaneCompositor {
    readonly backend = 'canvas2d' as const;
    readonly surface = document.createElement('canvas');
    readonly target: SurfaceCommitTarget;
    readonly resources: PaneCompositor['resources'];
    private readonly display: CanvasRenderingContext2D;
    private backing: SurfaceBacking | null = null;
    private displayReserved = 0;
    private working: MemoryCacheHandle | null = null;
    private capacityWait: number | null = null;
    private cropCapacityWait = false;
    private cpu: MemoryCacheHandle | null = null;
    private readonly gpuLeases = new Set<ByteLease>();
    private readonly cpuLeases = new Set<ByteLease>();
    private gpuBytes = 0;
    private cpuBytes = 0;
    private readonly buffers = new Map<string, Buffer2D>();
    private readonly requests = new Map<string, { width: number; height: number; read: boolean }>();
    private readonly sources = new Map<CanvasImageSource, ImageSourceState>();
    private retained = new Set<CanvasImageSource>();
    private pendingSources = new Set<CanvasImageSource>();
    private priorAttempt = new Set<CanvasImageSource>();
    private readonly encodedSources = new Set<Set<CanvasImageSource>>();
    private retainedCrops = new Set<Crop>();
    private pendingCrops = new Set<Crop>();
    private priorCrops = new Set<Crop>();
    private readonly encodedCrops = new Set<Set<Crop>>();
    private sourceKey = '';
    private readonly contexts = new WeakMap<CanvasRenderingContext2D, Buffer2D>();
    private isolationBounds: Rect | null = null;
    private isolationDepth = 0;
    private maskDepth = 0;
    private externalTargets = 0;
    private multiply = false;
    private shortfall: { key: string; depth: number; bounds: Rect; multiply: boolean } | null = null;
    private admittedDepth = 0;
    private borrowedDepth = 0;
    private host: PaneSurfaceHost | null = null;
    private layers: readonly CompositorLayer[] = [];
    private layout: Readonly<PageStack> | null = null;
    private appearance: CompositorAppearance = { background: [0, 0, 0, 1], inverted: false };
    private metrics: ReadySurfaceMetrics | null = null;
    private scene: Snapshot | null = null;
    private budget: FrameBudget | null = null;
    private nativeUploadUsed = false;
    private urgentBytes = 0;
    private activeKey = '';
    private serial = 0;
    private generation = allocateSurfaceGeneration();
    private job: ColourJob | null = null;
    private mirrorJob: MirrorJob | null = null;
    private lastFrame: ScheduledFrame | null = null;
    private lastScale: number | null = null;
    private report: CompositorCoverage | null = null;
    private presentedKey = '';
    private drawn = 0;
    private documentWork = false;
    private missing = false;
    private busy = 0;
    private cropsPending = 0;
    private disposed = false;
    private asyncEpoch = 0;

    constructor(private readonly options: Compositor2DOptions<T>) {
        this.surface.width = 0; this.surface.height = 0;
        this.surface.style.width = '0px'; this.surface.style.height = '0px'; this.surface.style.display = 'block';
        const display = this.surface.getContext('2d', { alpha: true, colorSpace: 'srgb', desynchronized: false, willReadFrequently: false });
        if (!display) throw new Error('Canvas 2D is unavailable');
        this.display = display;
        this.surface.addEventListener('contextlost', () => { this.presentedKey = ''; this.report = null; });
        this.surface.addEventListener('contextrestored', () => { if (!this.disposed) this.options.invalidate('geometry'); });
        const resizeSurface = (width: number, height: number) => this.resize(width, height);
        this.target = Object.freeze({
            get generation() { return options.currentToken()?.deviceGeneration ?? 0; },
            limits: CANVAS2D_LIMITS,
            resizeSurface,
        });
        this.resources = Object.freeze({ owner: this, device: null,
            reserveIsolation: (request: IsolationReservation) => this.reserveIsolation(request),
            paintIsolation: paintCanvasIsolation,
            uniforms: () => { throw new Error('Uniforms require an active GPU draw scope'); },
            uniformsInto: () => { throw new Error('Uniforms require an active GPU draw scope'); },
            markIncomplete: () => undefined,
            drawTexturedQuad: this.quad.bind(this) as PaneCompositor['resources']['drawTexturedQuad'],
            drawTexturedQuads: this.quads.bind(this) as PaneCompositor['resources']['drawTexturedQuads'],
            imageReady: (image: DrawableImage, urgent?: boolean) => this.imageReady(image, urgent) });
    }

    get surfaceGeneration(): number { return this.generation; }
    holdsSurface(): boolean { return this.surface.width > 0 || this.surface.height > 0 || this.gpuBytes > 0 || this.displayReserved > 0; }

    promoteSurface(): boolean { return this.backing?.promote(true) ?? true; }

    attach(host: PaneSurfaceHost): void {
        this.check();
        if (this.host && this.host !== host) this.detach();
        this.host = host; host.attach(this.surface);
    }
    detach(): void { const host = this.host; this.host = null; host?.detach(this.surface); }

    setLayers(layers: readonly CompositorLayer[]): void {
        this.check();
        const ids = new Set<string>();
        const objects = new Set<CompositorLayer['layer']>();
        let chrome = false;
        this.layers = Object.freeze(layers.map(binding => {
            if (!binding.id || ids.has(binding.id) || objects.has(binding.layer) ||
                !['document', 'chrome'].includes(binding.group) || chrome && binding.group === 'document') throw new TypeError('Invalid layer order');
            const effect = binding.isolation;
            if (effect && (!Number.isFinite(effect.opacity) || effect.opacity < 0 || effect.opacity > 1 ||
                !['normal', 'multiply'].includes(effect.blend))) throw new TypeError('Invalid isolation');
            ids.add(binding.id); objects.add(binding.layer); chrome ||= binding.group === 'chrome';
            return Object.freeze({ id: binding.id, layer: binding.layer, group: binding.group,
                isolation: effect ? Object.freeze({ ...effect }) : undefined, coverage: binding.coverage.bind(binding),
                // Dropped here, every incomplete layer held canvas2d's frame: a moving PDF froze for 550 ms and jumped 7 pages.
                ...(binding.holdsFrame ? { holdsFrame: binding.holdsFrame.bind(binding) } : {}),
                ...(__BME_BENCH__ && binding.benchmarkDomain ? { benchmarkDomain: binding.benchmarkDomain.bind(binding) } : {}) });
        }));
        this.changed();
    }
    setLayout(stack: Readonly<PageStack> | null): void {
        this.check();
        if (stack && (!Number.isFinite(stack.width) || !Number.isFinite(stack.height) || stack.width < 0 || stack.height < 0 ||
            stack.rects.some(rect => !validRect(rect)))) throw new TypeError('Invalid page layout');
        this.layout = stack ? Object.freeze({ width: stack.width, height: stack.height,
            rects: Object.freeze(stack.rects.map(rect => Object.freeze({ ...rect }))) as unknown as PageStack['rects'] }) : null;
        this.changed();
    }
    setAppearance(appearance: CompositorAppearance): void {
        this.check();
        if (appearance.background.length !== 4 || appearance.background.some(value => !Number.isFinite(value) || value < 0 || value > 1) ||
            appearance.background[3] !== 1) throw new TypeError('Surrounding clear must be opaque');
        if (appearance.inverted === this.appearance.inverted && appearance.background.every((value, i) => value === this.appearance.background[i])) return;
        this.appearance = Object.freeze({ background: Object.freeze([...appearance.background]) as CompositorAppearance['background'], inverted: appearance.inverted });
        this.changed();
        if (!appearance.inverted) for (const key of ['document', DOCUMENT]) {
            const buffer = this.buffers.get(key);
            if (buffer) this.closeBuffer(key, buffer);
        }
    }

    setMetrics(metrics: ReadySurfaceMetrics): void {
        this.check();
        const back = this.buffers.get('back');
        if (metrics.limits !== CANVAS2D_LIMITS || !back || back.canvas.width !== metrics.backingWidth || back.canvas.height !== metrics.backingHeight) {
            throw new Error('Uncommitted Canvas 2D metrics');
        }
        if (this.metrics?.backingWidth !== metrics.backingWidth || this.metrics?.backingHeight !== metrics.backingHeight ||
            this.metrics?.renderDpr !== metrics.renderDpr) this.changed();
        this.metrics = metrics;
    }
    snapshot(view: ViewState): void {
        this.check();
        if (this.scene && this.scene.view.epoch !== view.epoch) this.cancelJob();
        this.scene = { view, layers: this.layers, layout: this.layout, appearance: this.appearance, metrics: this.metrics, serial: this.serial };
        this.budget = null;
        this.documentWork = this.layers.some(binding => binding.group === 'document' && binding.layer.needsFrame());
    }
    prepareFrame(frame: ScheduledFrame, budget: FrameBudget): void {
        this.check();
        const view = frame.view;
        if (this.scene?.view !== view || budget.cameraEpoch !== view.epoch || !sameToken(this.options.currentToken(), budget.token)) return;
        if (!this.healthy()) return;
        this.budget = budget; this.nativeUploadUsed = false; this.urgentBytes = view.moving ? URGENT_MOVING_ADMIT_BYTES : URGENT_ADMIT_BYTES;
        this.isolationBounds = null; this.isolationDepth = 0; this.maskDepth = 0;
        this.externalTargets = 0; this.multiply = false; this.admittedDepth = 0;
        const key = this.key(this.scene!, frame);
        if (this.shortfall?.key !== key) this.shortfall = null;
        if (this.shortfall) this.reserveIsolation({ ...this.shortfall, maskDepth: 0 });
        this.busy++;
        try {
            this.init();
            // Asked for here, before the layers prepare: they admit their images against the buffer they will draw into.
            const back = this.buffers.get('back');
            if (this.appearance.inverted && back && this.layers.some(binding => binding.group === 'document')) {
                this.requested(DOCUMENT, back.canvas.width, back.canvas.height);
            }
            for (const [key, request] of this.requests) {
                if (budget.shouldYield()) break;
                if (this.allocate(key, request.width, request.height, request.read)) this.requests.delete(key);
            }
            this.prepareCrops(budget);
            const job = this.job;
            if (job?.stage === 'colour' && job.timer === null) this.scheduleColour(job);
            if (this.mirrorJob?.stage === 'colour' && this.mirrorJob.timer === null) this.scheduleMirrorColour(this.mirrorJob);
            if (job?.stage === 'ready' && job.band && !budget.shouldYield() && budget.claimUpload(job.band.canvas.width * job.band.canvas.height * 4)) {
                job.admission = budget;
            }
            const waiting: Array<[Buffer2D, ImageUse]> = [];
            for (const buffer of this.buffers.values()) for (let use of buffer.images.values()) {
                if (!(use.source instanceof ImageBitmap) && use.version !== key) {
                    use = { ...use, version: key, resident: false, admission: null };
                    buffer.images.set(use.source, use);
                }
                // Only what the last frames drew: a tile scrolled past stays in the buffer's uses until pruned, and each was asked
                // again every frame (measured: ~7,500 refused upload claims in one 50-page fling).
                if (!use.resident && use.wantedFrame !== undefined && use.wantedFrame >= budget.frameId - 2) waiting.push([buffer, use]);
            }
            waiting.sort((a, b) => (a[1].admittedFrame ?? -1) - (b[1].admittedFrame ?? -1));
            for (const [, use] of waiting) {
                if (budget.shouldYield()) break;
                if (!use.lease) use.lease = this.reserveGpu(use.bytes);
                if (!use.lease && this.releaseStaleUses()) use.lease = this.reserveGpu(use.bytes);
                if (!use.lease) continue;
                if (!budget.claimUpload(use.bytes)) break;
                use.admission = budget; use.admittedFrame = budget.frameId;
            }
        } finally { this.busy--; }
    }

    finishPrepareFrame(frame: ScheduledFrame, budget: FrameBudget): void {
        this.check();
        if (frame.view !== this.scene?.view || frame.frameId !== budget.frameId || !sameToken(this.options.currentToken(), frame.token)) return;
        this.busy++;
        try { this.admitIsolation(frame, budget, true); }
        finally { this.busy--; }
    }

    reserveIsolation(request: IsolationReservation): void {
        const counts = [request.depth, request.maskDepth, request.targets?.count ?? 0];
        if (counts.some(value => !Number.isSafeInteger(value) || value < 0) || !validRect(request.bounds) ||
            request.targets && !validRect(request.targets.bounds) || request.samples !== undefined && ![1, 4].includes(request.samples) ||
            request.format !== undefined && !['rgba8', 'r8'].includes(request.format)) throw new TypeError('Invalid isolation inventory');
        this.isolationDepth = Math.max(this.isolationDepth, request.depth);
        this.maskDepth = Math.max(this.maskDepth, request.maskDepth);
        this.externalTargets = Math.max(this.externalTargets, request.targets?.count ?? 0);
        this.multiply ||= !!request.multiply;
        const union = (bounds: Readonly<Rect>) => {
            const old = this.isolationBounds;
            if (!old) { this.isolationBounds = { ...bounds }; return; }
            const x = Math.min(old.x, bounds.x), y = Math.min(old.y, bounds.y);
            this.isolationBounds = { x, y, width: Math.max(old.x + old.width, bounds.x + bounds.width) - x,
                height: Math.max(old.y + old.height, bounds.y + bounds.height) - y };
        };
        union(request.bounds);
        if (request.targets) union(request.targets.bounds);
    }

    private admitIsolation(frame: ScheduledFrame, budget: FrameBudget, reconcile = false): void {
        const snapshot = this.scene;
        if (!snapshot?.metrics) return;
        if (this.borrowedDepth || this.encodedSources.size) { this.options.invalidate('2d-isolation-admission-deferred'); return; }
        const own = snapshot.layers.filter(binding => binding.isolation && binding.isolation.opacity > 0);
        for (const binding of own) this.reserveIsolation({ depth: 0, maskDepth: 0,
            bounds: binding.isolation!.bounds?.(frame) ?? { x: 0, y: 0, width: snapshot.metrics.backingWidth, height: snapshot.metrics.backingHeight },
            multiply: binding.isolation!.blend === 'multiply' });
        const bounds = this.isolationBounds;
        const left = bounds ? Math.max(0, Math.floor(bounds.x)) : 0, top = bounds ? Math.max(0, Math.floor(bounds.y)) : 0;
        const right = bounds ? Math.min(snapshot.metrics.backingWidth, Math.ceil(bounds.x + bounds.width)) : 0;
        const bottom = bounds ? Math.min(snapshot.metrics.backingHeight, Math.ceil(bounds.y + bounds.height)) : 0;
        const count = right > left && bottom > top
            ? this.isolationDepth + this.maskDepth + this.externalTargets + Number(own.length > 0) + Number(this.multiply) : 0;
        if (!Number.isSafeInteger(count)) throw new RangeError('Isolation depth exceeds safe accounting');
        const mayShrink = reconcile && !this.borrowedDepth && !this.encodedSources.size;
        if (mayShrink) for (const [key, buffer] of this.buffers) {
            if (key.startsWith('isolation-pool:') && Number(key.slice('isolation-pool:'.length)) >= count) this.closeBuffer(key, buffer);
        }
        this.admittedDepth = 0;
        for (let i = 0; i < count; i++) {
            const key = `isolation-pool:${i}`;
            const old = this.buffers.get(key);
            const width = mayShrink ? right - left : Math.max(old?.canvas.width ?? 0, right - left);
            const height = mayShrink ? bottom - top : Math.max(old?.canvas.height ?? 0, bottom - top);
            if (old && old.canvas.width === width && old.canvas.height === height) { this.admittedDepth++; continue; }
            if (budget.shouldYield() && old && old.canvas.width >= width && old.canvas.height >= height) {
                this.admittedDepth++; this.options.invalidate('2d-isolation-shrink-deferred'); continue;
            }
            if (budget.shouldYield() || !this.allocate(key, width, height, false)) {
                this.options.invalidate('2d-isolation-admission-deferred'); return;
            }
            this.admittedDepth++;
        }
    }

    paintIsolation(ctx: CanvasRenderingContext2D, bounds: Readonly<RectI>, options: IsolationPaintOptions,
        paint: (isolatedCtx: CanvasRenderingContext2D) => void): void {
        const target = this.contexts.get(ctx);
        if (!target || !validRect(bounds) || !Number.isFinite(options.opacity) || options.opacity < 0 || options.opacity > 1 ||
            !['normal', 'multiply'].includes(options.blend)) throw new TypeError('Invalid 2D isolation scope');
        if (options.opacity === 0) return;
        const left = Math.max(target.origin.x, Math.floor(bounds.x)), top = Math.max(target.origin.y, Math.floor(bounds.y));
        const right = Math.min(target.origin.x + target.canvas.width, Math.ceil(bounds.x + bounds.width));
        const bottom = Math.min(target.origin.y + target.canvas.height, Math.ceil(bounds.y + bounds.height));
        if (right <= left || bottom <= top) return;
        const index = this.borrowedDepth;
        const buffer = this.buffers.get(`isolation-pool:${index}`);
        if (index >= this.admittedDepth || !buffer || buffer.canvas.width < right - left || buffer.canvas.height < bottom - top) {
            const own = Number(!!this.scene?.layers.some(binding => binding.isolation && binding.isolation.opacity > 0));
            const depth = Math.max(0, index + 1 - own), multiply = options.blend === 'multiply';
            const previous = this.shortfall?.key === this.activeKey ? this.shortfall : null;
            const x = Math.min(previous?.bounds.x ?? bounds.x, bounds.x), y = Math.min(previous?.bounds.y ?? bounds.y, bounds.y);
            this.shortfall = { key: this.activeKey, depth: Math.max(previous?.depth ?? 0, depth), multiply: !!previous?.multiply || multiply,
                bounds: { x, y, width: Math.max((previous?.bounds.x ?? bounds.x) + (previous?.bounds.width ?? bounds.width), bounds.x + bounds.width) - x,
                    height: Math.max((previous?.bounds.y ?? bounds.y) + (previous?.bounds.height ?? bounds.height), bounds.y + bounds.height) - y } };
            this.missing = true; this.options.invalidate('2d-isolation-shortfall'); return;
        }
        this.borrowedDepth++;
        this.clear(buffer, left, top);
        const lease = Proxy.revocable(buffer.context, {});
        this.contexts.set(lease.proxy, buffer);
        registerCanvasIsolation(lease.proxy, this.paintIsolation.bind(this));
        buffer.native.save();
        if (__BME_BENCH__) benchmarkCanvas?.managers.get(this)?.push(buffer.native, { x: 0, y: 0, width: right - left, height: bottom - top });
        try {
            buffer.native.resetTransform(); buffer.native.beginPath();
            buffer.native.rect(0, 0, right - left, bottom - top); buffer.native.clip();
            const properties = ['fillStyle', 'strokeStyle', 'lineWidth', 'lineCap', 'lineJoin', 'miterLimit', 'lineDashOffset',
                'font', 'fontKerning', 'fontStretch', 'fontVariantCaps', 'textRendering', 'textAlign', 'textBaseline', 'direction',
                'shadowBlur', 'shadowColor', 'shadowOffsetX', 'shadowOffsetY', 'filter', 'imageSmoothingEnabled', 'imageSmoothingQuality',
                'globalAlpha', 'globalCompositeOperation'] as const;
            for (const property of properties) Reflect.set(lease.proxy, property, Reflect.get(ctx, property));
            lease.proxy.setLineDash(ctx.getLineDash());
            lease.proxy.setTransform(ctx.getTransform());
            lease.proxy.beginPath(); paint(lease.proxy);
        } finally { buffer.native.restore(); if (__BME_BENCH__) benchmarkCanvas?.managers.get(this)?.pop(buffer.native); lease.revoke(); this.borrowedDepth--; }
        target.native.save();
        try {
            target.native.resetTransform(); target.native.globalAlpha = options.opacity;
            target.native.globalCompositeOperation = options.blend === 'multiply' ? 'multiply' : 'source-over';
            const start = performance.now();
            try {
                target.native.drawImage(buffer.canvas, 0, 0, right - left, bottom - top,
                    left - target.origin.x, top - target.origin.y, right - left, bottom - top);
                if (__BME_BENCH__) benchmarkCanvas?.managers.get(this)?.copy(target.native, buffer.native, { x: 0, y: 0, width: right - left, height: bottom - top },
                    { x: left - target.origin.x, y: top - target.origin.y, width: right - left, height: bottom - top });
            }
            finally { this.options.recordUpload(0, performance.now() - start); }
        } finally { target.native.restore(); }
    }

    encode(frame: ScheduledFrame, changed: boolean): ScheduledEncoding | null {
        this.check();
        // The scheduler's 'presentation-deferred' is the job's own frame too: it re-asks for a frame the pane did not present, which
        // with session mirrors is every frame of a job (the pane's encoding submits nothing). Counted as a change, every job was
        // superseded by its own frames and a resting inverted PDF repainted forever (measured, canvas2d DPR 2: a new job every
        // 14 frames, 7,500 frames in two minutes at rest).
        // A session mirror's progress is never the layers' picture either: the mirror stands in only while no job runs. Counted as
        // a change, each copy that arrived restarted the job (running or composited), the restarted job's scratch trimmed the
        // mirror, which was copied again, for good (measured, canvas2d inverted, DPR 2: 170 presents in 3 s at rest, the
        // governor trimming 52 MB/s of mirrors, against 0-1 presents with pages not inverted).
        const mirrorProgress = (reason: string) => reason.startsWith(MIRROR_PROGRESS_REASON);
        const continuation = !!this.job && this.job.stage !== 'composited' && frame.reasons.length > 0
            && frame.reasons.every(reason => reason.startsWith('2d-') || reason === 'presentation-deferred' || mirrorProgress(reason)) && !this.documentWork;
        const mirrorOnly = !!this.job && frame.reasons.length > 0 && frame.reasons.every(mirrorProgress);
        if (changed && !continuation && !mirrorOnly) this.drawn++;
        this.lastFrame = frame;
        const snapshot = this.scene;
        const budget = this.budget;
        const back = this.buffers.get('back');
        if (this.encodedSources.size || !snapshot?.metrics || snapshot.view !== frame.view || !back || !budget || budget.frameId !== frame.frameId ||
            back.canvas.width !== snapshot.metrics.backingWidth || back.canvas.height !== snapshot.metrics.backingHeight ||
            !sameToken(this.options.currentToken(), frame.token) || !this.healthy()) return null;
        const key = this.key(snapshot, frame);
        const paint = `${key}#${this.drawn}`;
        this.activeKey = key;
        this.beginSources(key);
        const availability = snapshot.layers.map(binding => binding.coverage(frame, this.backend));
        const zooming = renderAuditEnabled() && this.zoomStep(frame.view.camera.z);
        if (availability.some((item, index) => !item.complete && snapshot.layers[index].holdsFrame?.(frame) !== false)) {
            this.refused(frame, zooming, 'availability');
            return null;
        }
        this.missing = false;
        if (renderAuditEnabled()) auditDrawnStart();
        this.busy++;
        try {
            if (this.job && (this.job.key !== key || this.job.paint !== paint)) this.cancelJob();
            let shown = paint;
            let documentToken: FrameToken | null = null;
            if (this.presentedKey !== paint) {
                if (snapshot.appearance.inverted && snapshot.layers.some(layer => layer.group === 'document')) {
                    if (this.job) {
                        if (!this.paintInverted(snapshot, frame, back)) { this.refused(frame, zooming, '2d-inverting'); return null; }
                        documentToken = this.job.drawnToken;
                    } else {
                        if (!this.paintInvertedDirect(snapshot, frame, back, key, paint)) { this.refused(frame, zooming, '2d-prepare-required'); return null; }
                        // Not yet the exact picture: the next frames assemble it (at rest), and a picture named so never stops them.
                        shown = `${paint}~filtered`;
                    }
                } else {
                    opaque(back.native, snapshot.appearance);
                    if (__BME_BENCH__ && benchmarkDomain) benchmarkCanvas?.managers.get(this)?.begin(back.native, benchmarkDomain.benchmarkPaintDomain(snapshot, frame));
                    this.paintBindings(snapshot.layers, back, snapshot, frame);
                    if (this.missing) { this.options.invalidate('2d-prepare-required'); this.refused(frame, zooming, '2d-prepare-required'); return null; }
                }
            }
            if (!this.healthy()) return null;
            // Another pane's admission may trim caches between encode and submit. Pin this complete
            // detached frame until consumed; eviction must not turn it into a zero-size display copy.
            this.busy++;
            const encodedSources = new Set(this.pendingSources), encodedCrops = new Set(this.pendingCrops);
            this.encodedSources.add(encodedSources); this.encodedCrops.add(encodedCrops);
            const tally = renderAuditEnabled() ? auditDrawnTake() : null;
            let done = false;
            const release = () => { done = true; this.busy--; this.encodedSources.delete(encodedSources);
                this.encodedCrops.delete(encodedCrops); this.pruneSources(); };
            return {
                submit: () => {
                    if (done) throw new Error('Canvas encoding already consumed');
                    try {
                    if (this.disposed || this.scene !== snapshot || !sameToken(this.options.currentToken(), frame.token) || !this.healthy()) return null;
                    if (this.presentedKey !== shown && !this.publish(back, snapshot.metrics!)) return null;
                    this.presentedKey = shown;
                    this.retained = encodedSources; this.retainedCrops = encodedCrops;
                    this.report = Object.freeze({ frameId: frame.frameId, token: frame.token, presented: true,
                        complete: true, layersComplete: availability.every(item => item.complete),
                        sharp: availability.every(item => item.sharp && !item.staleVersion),
                        staleVersion: availability.some(item => item.staleVersion), qualityScale: snapshot.metrics!.qualityScale });
                    if (tally) auditPresent({ pane: this.options.paneId, frame: frame.frameId, rawTick: frame.timestamp, view: presentView(frame.view), backend: 'canvas2d',
                        layersComplete: availability.every(item => item.complete), canvas: this.surface, standIns: tally.standIns,
                        standInsRaster: tally.standInsRaster, holes: tally.holes, zooming, refusal: null });
                    const earlier = documentToken ? { token: documentToken,
                        layers: new Set(snapshot.layers.filter(binding => binding.group === 'document').map(binding => binding.layer)) } : null;
                    return { drawn: frame.layers.map(item => earlier?.layers.has(item.layer)
                        ? { layer: item.layer, sceneRevision: item.sceneRevision, token: earlier.token }
                        : { layer: item.layer, sceneRevision: item.sceneRevision }),
                        ...(__BME_BENCH__ ? { commitObservation: () => {
                            if (__BME_BENCH__ && benchmarkDomain) benchmarkCanvas?.managers.get(this)?.observe(back.native, frame, benchmarkDomain.benchmarkPaintDomain(snapshot, frame));
                        } } : {}) } satisfies ScheduledSubmission;
                    } finally { release(); }
                },
                discard: () => { if (!done) release(); },
            };
        } finally { this.busy--; }
    }

    // canvas2d cancels a frame for its own reasons too (an image the frame could not admit, an inverted picture still being
    // painted band by band): each is a refused present, or a kit counting refusals saw a stall with nothing refused.
    private refused(frame: ScheduledFrame, zooming: boolean, refusal: string): void {
        if (renderAuditEnabled()) auditPresent({ pane: this.options.paneId, frame: frame.frameId, rawTick: frame.timestamp, view: presentView(frame.view),
            backend: 'canvas2d', layersComplete: false, canvas: null, standIns: 0, standInsRaster: 0, holes: 0, zooming, refusal });
    }

    private zoomStep(scale: number): boolean {
        const zooming = this.lastScale !== null && scale !== this.lastScale;
        this.lastScale = scale;
        return zooming;
    }

    coverage(frame: ScheduledFrame): CompositorCoverage {
        if (this.healthy() && this.report?.frameId === frame.frameId && sameToken(this.report.token, frame.token)) return this.report;
        return { frameId: frame.frameId, token: frame.token, presented: false, complete: false, layersComplete: false, sharp: false,
            qualityScale: this.scene?.metrics?.qualityScale ?? 0 };
    }
    page(view: ViewState, index: number) { return projectPage(this.scene ? this.scene.layout : this.layout, view, index); }
    paneTransform(view: ViewState, frameId: number) {
        if (!this.scene || !this.budget || this.budget.frameId !== frameId || this.budget.cameraEpoch !== this.scene.view.epoch
            || !sameToken(this.options.currentToken(), this.budget.token)) return null;
        return paneCssTransform(view, this.scene.view, this.scene.metrics);
    }
    paintWorld(ctx: CanvasRenderingContext2D, view: ViewState, paint: () => void): void { paintWorldScope(ctx, view, paint); }
    paintPage(ctx: CanvasRenderingContext2D, view: ViewState, index: number, paint: () => void): void { paintPageScope(ctx, this.page(view, index), paint); }

    prepareMirror(frame: MirrorFrame<T>): PreparedMirrorPresentation {
        if (this.job && this.job.stage !== 'composited') return { submit: () => noMirror, discard: () => {} };
        const back = this.buffers.get('back');
        const generation = this.generation;
        const key = JSON.stringify([frame.revision, frame.view, this.serial, generation]);
        if (this.mirrorJob?.key !== key) this.cancelMirror();
        const buffer = back ? this.requested('mirror', back.canvas.width, back.canvas.height, true) : null;
        if (!buffer) this.options.invalidate('2d-mirror-buffer');
        if (buffer && !this.mirrorJob) this.mirrorJob = { key, token: frame.budget.token, buffer, stage: 'upload', colour: null, timer: null,
            drawn: new Set(), shown: false };
        const job = this.mirrorJob;
        const selected: { entry: BorrowedMirror<T>; quad: NonNullable<ReturnType<Compositor2DOptions<T>['mirrorQuad']>> }[] = [];
        if (job?.stage === 'upload') for (const entry of frame.entries) {
            const quad = this.options.mirrorQuad(entry, frame.view);
            if (quad && validRect(quad.sourceRect) && validRect(quad.destRect) && frame.claimImplicit(entry.entry.id)) selected.push({ entry, quad });
        }
        let done = false;
        return {
            discard: () => { done = true; },
            submit: () => {
                if (done) throw new Error('Mirror preparation already consumed');
                done = true;
                if (this.encodedSources.size || !back || !job || this.mirrorJob !== job || this.disposed || this.generation !== generation ||
                    !sameToken(this.options.currentToken(), frame.budget.token) || !this.healthy()) return noMirror;
                this.busy++;
                try {
                    if (job.stage === 'upload') {
                        this.clear(job.buffer, 0, 0);
                        const drawn: BorrowedMirror<T>[] = [];
                        for (const { entry, quad } of selected) {
                            if (!frame.mayDrawImplicit(entry.entry.id)) break;
                            const start = performance.now();
                            let succeeded = false;
                            try {
                                const s = quad.sourceRect, d = quad.destRect;
                                this.nativeUploadUsed = true;
                                job.buffer.native.drawImage(quad.image, s.x, s.y, s.width, s.height, d.x, d.y, d.width, d.height);
                                if (__BME_BENCH__) benchmarkCanvas?.managers.get(this)?.mark(job.buffer.native, d, 'standin', 1,
                                    Math.min(1, s.width / d.width, s.height / d.height));
                                succeeded = true; drawn.push(entry);
                            } finally { frame.recordImplicit(entry.entry.id, performance.now() - start, succeeded); }
                        }
                        const actual = this.options.mirrorCoverage(frame.view, drawn);
                        if (!actual.complete) { this.options.invalidate('2d-mirror-upload-deferred'); return noMirror; }
                        job.drawn = new Set(drawn.map(item => item.entry.id));
                        if (this.appearance.inverted) {
                            job.colour = createColourGroup2d(job.buffer.native, { x: 0, y: 0, width: job.buffer.canvas.width, height: job.buffer.canvas.height });
                            job.stage = 'colour'; this.scheduleMirrorColour(job); return noMirror;
                        }
                        job.stage = 'copy';
                    }
                    if (job.stage !== 'copy' || job.shown || !this.metrics) return noMirror;
                    // An inversion job this frame's encode started (after the prepare above let the mirror run) draws the current
                    // picture: the mirror only stands in while none runs. Cancelled here, the job restarted in every frame and the
                    // mirror's picture was what stayed (measured, canvas2d inverted, DPR 2: 17 frames of jobs cancelled at their
                    // first band, then the mirror's half-uploaded copy on screen for good).
                    if (this.job && this.job.stage !== 'composited') return noMirror;
                    const current = this.lastFrame;
                    const scene = this.scene;
                    if (!current || current.frameId !== frame.budget.frameId || !scene) return noMirror;
                    // What the buffer holds, never every entry borrowed: the upload stops at the frame's allowance, previews first,
                    // so the copy can be previews with a few sharp tiles over them. Judged on all entries, that patchwork was
                    // reported sharp and no frame ever replaced it (canvas2d inverted, DPR 2: blurred text for good, audit sharp).
                    const actual = this.options.mirrorCoverage(frame.view, frame.entries.filter(item => job.drawn.has(item.entry.id)));
                    if (!actual.complete) return noMirror;
                    this.activeKey = `mirror:${key}`;
                    this.beginSources(this.key(scene, current)); this.missing = false;
                    // A composited inversion job also owns back's pixels.
                    this.cancelJob();
                    opaque(back.native, this.appearance);
                    if (__BME_BENCH__ && benchmarkDomain && this.scene && this.lastFrame) benchmarkCanvas?.managers.get(this)?.begin(back.native,
                        benchmarkDomain.benchmarkPaintDomain(this.scene, this.lastFrame));
                    const full = { x: 0, y: 0, width: back.canvas.width, height: back.canvas.height };
                    this.image(back, job.buffer.canvas, full, full);
                    if (__BME_BENCH__) benchmarkCanvas?.managers.get(this)?.copy(back.native, job.buffer.native, full, full);
                    const chrome = scene.layers.filter(layer => layer.group === 'chrome');
                    if (chrome.some(layer => !layer.coverage(current, this.backend).complete)) return noMirror;
                    this.paintBindings(chrome, back, scene, current);
                    if (this.missing) { this.options.invalidate('2d-mirror-copy-prepare'); return noMirror; }
                    if (!this.publish(back, this.metrics)) return noMirror;
                    this.presentedKey = '';
                    job.shown = true;
                    // The layers' own picture follows a stand-in: they count their last prepared picture as presented and ask for
                    // no frame of their own.
                    if (!actual.sharp || actual.staleVersion) this.options.invalidate('2d-mirror-stand-in');
                    this.retained = new Set(this.pendingSources); this.retainedCrops = new Set(this.pendingCrops); this.pruneSources();
                    return { presented: true, complete: true, sharp: actual.sharp && !actual.staleVersion, staleVersion: actual.staleVersion, usedMirror: true,
                        ...(__BME_BENCH__ ? { commitObservation: () => {
                            if (__BME_BENCH__ && benchmarkDomain) benchmarkCanvas?.managers.get(this)?.observe(back.native, current, benchmarkDomain.benchmarkPaintDomain(scene, current));
                        } } : {}) };
                } finally { this.busy--; }
            },
        };
    }

    releaseGpu(_reason: GpuReleaseReason): void {
        if (this.disposed) return;
        this.dropWork();
        if (__BME_BENCH__) { benchmarkCanvas?.managers.get(this)?.dispose(); benchmarkCanvas?.managers.delete(this); benchmarkCanvas?.coverageKinds.delete(this); benchmarkCanvas?.scaleRatios.delete(this); }
        this.surface.width = 0; this.surface.height = 0;
        this.backing?.releaseZeroed(); this.displayReserved = 0;
        this.metrics = null; this.scene = null; this.report = null; this.presentedKey = '';
        this.generation = allocateSurfaceGeneration();
    }
    dispose(): void {
        if (this.disposed) return;
        const manager = __BME_BENCH__ ? benchmarkCanvas?.managers.get(this) : undefined;
        this.detach(); this.releaseGpu('hidden');
        this.backing?.close(); this.working?.close();
        this.disposed = true;
        if (!__BME_BENCH__ || ((!manager || manager.drained) && !benchmarkCanvas?.retiringManagers.get(this)?.size)) this.cpu?.close();
    }

    private check(): void { if (this.disposed) throw new Error('Canvas compositor is disposed'); }
    private healthy(): boolean {
        if (this.display.isContextLost()) { this.presentedKey = ''; this.report = null; return false; }
        for (const buffer of this.buffers.values()) if (buffer.lost || buffer.native.isContextLost()) {
            this.presentedKey = ''; this.report = null;
            if (!this.encodedSources.size && !this.borrowedDepth) this.dropWork();
            this.options.invalidate('geometry');
            return false;
        }
        return true;
    }
    private changed(): void { this.serial++; this.cancelJob(); this.cancelMirror(); this.report = null; }
    private key(snapshot: Snapshot, frame: ScheduledFrame): string {
        const t = frame.token, v = frame.view;
        return JSON.stringify([t.vaultEpoch, t.documentId, t.bytesGeneration, t.session, t.viewLease, t.deviceGeneration,
            v.epoch, v.camera.x, v.camera.y, v.camera.z, v.viewport.width, v.viewport.height, v.viewport.dpr,
            snapshot.serial, frame.layers.map(item => item.sceneRevision)]);
    }
    private init(): boolean {
        if (__BME_BENCH__ && benchmarkCanvas && !benchmarkCanvas.managers.has(this)) {
            const pending = benchmarkCanvas.retiringManagers.get(this) ?? new Set<import('./benchmarkCanvas2D').BenchmarkCanvas2D>();
            benchmarkCanvas.retiringManagers.set(this, pending);
            const manager = new benchmarkCanvas.BenchmarkCanvas2D({
                paneId: this.options.paneId,
                working: { reserve: bytes => this.reserveGpu(bytes), release: lease => this.releaseGpuLease(lease) },
                cpu: { reserve: bytes => this.reserveCpu(bytes), release: lease => this.releaseCpuLease(lease) },
                onDrained: () => {
                    pending.delete(manager);
                    if (!pending.size) {
                        benchmarkCanvas.retiringManagers.delete(this);
                        if (this.disposed) this.cpu?.close();
                    }
                },
            });
            pending.add(manager); benchmarkCanvas.managers.set(this, manager);
        }
        if (this.working && this.cpu && this.backing) return true;
        const owner = this.options.currentToken();
        if (!owner) return false;
        const now = performance.now();
        const id = `canvas2d:${this.options.paneId}:${this.generation}`;
        const common = { paneId: this.options.paneId, owner, class: 'critical' as const, hiddenAt: null, lastUsedAt: now, lastVisibleAt: now };
        this.working ??= this.options.governor.register({ ...common, id: `${id}:working`, pool: 'gpu', kind: 'canvas-working',
            memory: () => ({ live: this.gpuBytes, retiring: 0 }),
            evict: () => { if (!this.busy) { this.dropWork(); this.options.invalidate('geometry'); } } });
        this.cpu ??= this.options.governor.register({ ...common, id: `${id}:cpu`, pool: 'cpu', kind: 'working', foreground: true,
            memory: () => ({ live: this.cpuBytes, retiring: 0 }),
            evict: () => { if (!this.busy) { this.dropWork(); this.options.invalidate('geometry'); } } });
        this.backing ??= new SurfaceBacking({ governor: this.options.governor, paneId: this.options.paneId,
            owner, id: `${id}:surface`, canvas: this.surface, displayed: true, now });
        return true;
    }
    cpuWorkingBytes(): number { return this.cpuBytes; }
    progressUploadBytes(): number { return wholeImagePixels * POLICY.decodedRgbaBytesPerPixel; }
    private reserveGpu(bytes: number): ByteLease | null {
        const lease = this.working?.reserve(bytes) ?? null;
        if (lease) { this.gpuLeases.add(lease); this.gpuBytes += lease.bytes; }
        return lease;
    }
    private releaseGpuLease(lease: ByteLease | null): void {
        if (lease && this.gpuLeases.delete(lease)) { this.gpuBytes -= lease.bytes; this.working!.release(lease); }
    }
    private reserveCpu(bytes: number): ByteLease | null {
        const lease = this.cpu?.reserve(bytes) ?? null;
        if (lease) { this.cpuLeases.add(lease); this.cpuBytes += lease.bytes; }
        return lease;
    }
    private releaseCpuLease(lease: ByteLease | null): void {
        if (lease && this.cpuLeases.delete(lease)) { this.cpuBytes -= lease.bytes; this.cpu!.release(lease); }
    }
    private awaitCapacity(bytes: number): void {
        const pool = this.working;
        if (this.capacityWait !== null || !pool?.whenAvailable || this.disposed) return;
        this.capacityWait = bytes;
        pool.whenAvailable(() => { this.capacityWait = null; if (!this.disposed) this.options.invalidate('2d-raise-capacity'); }, bytes);
    }
    private awaitCropCapacity(bytes: number): void {
        const pool = this.cpu;
        if (this.cropCapacityWait || !pool?.whenAvailable || this.disposed) return;
        this.cropCapacityWait = true;
        pool.whenAvailable(() => { this.cropCapacityWait = false; if (!this.disposed) this.options.invalidate('2d-crop-capacity'); }, bytes);
    }
    private resize(width: number, height: number) {
        this.check();
        const token = this.options.currentToken();
        const result = (complete: boolean) => ({ width, height, generation: token?.deviceGeneration ?? 0, complete });
        const refused = () => ({ ...result(false), refused: true });
        if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 0 || height < 0 ||
            width > POLICY.maxSurfaceAxisPixels || height > POLICY.maxSurfaceAxisPixels || width * height > POLICY.maxSurfacePixels) throw new RangeError('Invalid CPU backing');
        if (this.encodedSources.size) return result(false);
        this.busy++;
        try {
            if (!this.init()) return result(false);
            if (!this.host && !this.surface.width && !this.surface.height && !this.displayReserved) this.backing!.stage();
            const old = this.buffers.get('back');
            if (old && (old.canvas.width !== width || old.canvas.height !== height)) this.dropWork();
            if (!this.allocate('back', width, height, false)) { this.awaitCapacity(width * height * POLICY.surfaceReserveBytesPerPixel); return refused(); }
            if (old !== this.buffers.get('back')) { this.cancelJob(); this.generation = allocateSurfaceGeneration(); }
            const bytes = width * height * POLICY.surfaceReserveBytesPerPixel;
            if (bytes > this.displayReserved) {
                if (!this.backing!.reserve(bytes - this.displayReserved)) { this.awaitCapacity(bytes - this.displayReserved); return refused(); }
                this.displayReserved = bytes;
            }
            return result(true);
        } finally { this.busy--; }
    }
    private allocate(key: string, width: number, height: number, read: boolean): Buffer2D | null {
        const existing = this.buffers.get(key);
        if (existing?.canvas.width === width && existing.canvas.height === height) return existing;
        if (existing) this.closeBuffer(key, existing);
        const lease = this.reserveGpu(width * height * POLICY.surfaceReserveBytesPerPixel);
        if (!lease) return null;
        const canvas = document.createElement('canvas');
        let buffer: Buffer2D | null = null;
        try {
            canvas.width = width; canvas.height = height;
            const native = canvas.getContext('2d', { alpha: true, colorSpace: 'srgb', willReadFrequently: read });
            if (!native || native.isContextLost()) throw new Error('CPU working surface allocation failed');
            const origin = { x: 0, y: 0 };
            const image = (source: CanvasImageSource, src: Rect, dst: Rect) => this.image(buffer!, source, src, dst);
            const context = __BME_BENCH__ ? benchmarkCanvas?.managers.get(this)?.createContext(native, origin, image) ?? deviceContext(native, origin, image)
                : deviceContext(native, origin, image);
            buffer = { canvas, native, context, origin, lease, images: new Map(), lost: false };
            const owned = buffer;
            canvas.addEventListener('contextlost', () => {
                owned.lost = true;
                if (this.buffers.get(key) === owned && !this.disposed) {
                    this.presentedKey = ''; this.report = null; this.options.invalidate('geometry');
                }
            });
            this.buffers.set(key, buffer);
            this.contexts.set(context, buffer); this.contexts.set(native, buffer);
            registerCanvasIsolation(context, this.paintIsolation.bind(this));
            registerCanvasIsolation(native, this.paintIsolation.bind(this));
            return buffer;
        } catch (error) { canvas.width = 0; canvas.height = 0; this.releaseGpuLease(lease); throw error; }
    }
    private requested(key: string, width: number, height: number, read = false): Buffer2D | null {
        const buffer = this.buffers.get(key);
        if (buffer?.canvas.width === width && buffer.canvas.height === height) return buffer;
        this.requests.set(key, { width, height, read }); this.missing = true;
        return null;
    }
    private closeBuffer(key: string, buffer: Buffer2D): void {
        // A colour job owns both its accumulated back pixels and its current band.
        // Retiring either must prevent a later frame from acknowledging the cleared canvas.
        if (this.job && (this.job.back === buffer || this.job.band === buffer || this.job.source === buffer)) this.cancelJob();
        if (this.mirrorJob?.buffer === buffer) this.cancelMirror();
        if (key === 'back') { this.presentedKey = ''; this.report = null; }
        if (__BME_BENCH__) benchmarkCanvas?.managers.get(this)?.close(buffer.native);
        buffer.canvas.width = 0; buffer.canvas.height = 0;
        for (const use of buffer.images.values()) this.releaseGpuLease(use.lease);
        this.releaseGpuLease(buffer.lease); this.buffers.delete(key);
    }
    private clear(buffer: Buffer2D, x: number, y: number): void {
        buffer.origin.x = x; buffer.origin.y = y;
        buffer.native.resetTransform(); buffer.native.clearRect(0, 0, buffer.canvas.width, buffer.canvas.height);
        if (__BME_BENCH__) benchmarkCanvas?.managers.get(this)?.clear(buffer.native);
        buffer.context.resetTransform();
    }
    private paintBindings(bindings: readonly CompositorLayer[], target: Buffer2D, snapshot: Snapshot, frame: ScheduledFrame): void {
        for (const binding of bindings) {
            auditCount(binding.id, 'canvas2d-layer');
            const effect = binding.isolation;
            if (!effect) {
                target.context.save();
                try { target.context.resetTransform(); target.context.beginPath(); binding.layer.draw2d(target.context, snapshot.view); }
                finally { target.context.restore(); }
                continue;
            }
            const bounds = effect.bounds?.(frame) ?? { x: 0, y: 0, width: snapshot.metrics!.backingWidth, height: snapshot.metrics!.backingHeight };
            this.paintIsolation(target.context, bounds, effect, isolated => {
                isolated.resetTransform(); isolated.beginPath(); binding.layer.draw2d(isolated, snapshot.view);
            });
        }
    }
    /**
     * The inverted picture, whole in one frame: the document layers draw into one full-size buffer, laid on back through the
     * native inversion filter, so a moving view is inverted in every frame it shows. Drawn into 256-row bands over several
     * frames instead, every camera move restarted the picture: an inverted PDF on canvas2d presented nothing for the whole
     * of a scroll (measured, flings50 at DPR 2: 293 of 293 frames refused, the picture frozen 4.6 s), and at rest each tile
     * that landed took ~280 ms to show. The filter rounds ties differently (0.1% of channel values 1 off), so at rest a job
     * then inverts the same pixels exactly, band by band, and its picture, identical to WebGL2's, replaces this one.
     * The buffer is kept while pages are inverted: made afresh, every tile was admitted into it again (5 frames refused).
     */
    private paintInvertedDirect(snapshot: Snapshot, frame: ScheduledFrame, back: Buffer2D, key: string, paint: string): boolean {
        const buffer = this.requested(DOCUMENT, back.canvas.width, back.canvas.height);
        if (!buffer) { this.options.invalidate('2d-document-buffer'); return false; }
        this.clear(buffer, 0, 0);
        this.paintBindings(snapshot.layers.filter(layer => layer.group === 'document'), buffer, snapshot, frame);
        if (this.missing) { this.options.invalidate('2d-document-prepare'); return false; }
        opaque(back.native, snapshot.appearance);
        if (__BME_BENCH__ && benchmarkDomain) benchmarkCanvas?.managers.get(this)?.begin(back.native, benchmarkDomain.benchmarkPaintDomain(snapshot, frame));
        back.native.save();
        try {
            back.native.resetTransform(); back.native.globalAlpha = 1; back.native.globalCompositeOperation = 'source-over';
            back.native.filter = pageInvertFilter();
            this.blit(back.native, buffer.canvas, 0, 0);
            if (__BME_BENCH__) benchmarkCanvas?.managers.get(this)?.copy(back.native, buffer.native,
                { x: 0, y: 0, width: buffer.canvas.width, height: buffer.canvas.height }, { x: 0, y: 0, width: buffer.canvas.width, height: buffer.canvas.height });
        } finally { back.native.restore(); }
        this.paintBindings(snapshot.layers.filter(layer => layer.group === 'chrome'), back, snapshot, frame);
        if (this.missing) { this.options.invalidate('2d-chrome-prepare'); return false; }
        if (!frame.view.moving) {
            this.job = { key, paint, frame, back, source: buffer, band: null, y: 0, stage: 'copy', colour: null, admission: null, timer: null,
                drawnToken: frame.token };
            this.options.invalidate('2d-inverting-exact');
        }
        return true;
    }
    private paintInverted(snapshot: Snapshot, frame: ScheduledFrame, back: Buffer2D): boolean {
        const job = this.job!;
        if (!job.band) {
            const rows = Math.max(1, Math.min(256, back.canvas.height, Math.floor(maxImagePixels / back.canvas.width)));
            job.band = this.requested('document', back.canvas.width, rows, true);
            if (!job.band) { this.options.invalidate('2d-document-buffer'); return false; }
        }
        const band = job.band;
        if (job.stage === 'colour') return false;
        if (job.stage === 'ready') {
            const admission = job.admission;
            if (!admission || admission.frameId !== frame.frameId || !this.mayUpload(admission)) {
                this.options.invalidate('2d-colour-upload-deferred'); return false;
            }
            const bytes = band.canvas.width * band.canvas.height * 4;
            this.nativeUploadUsed = true;
            // Back holds the filtered picture and its chrome under these rows: covered with the (opaque) surround, the band's
            // transparency shows it, not the chrome twice. Never 'copy', which clears all of back outside the rectangle.
            const [r, g, b] = snapshot.appearance.background;
            back.native.save();
            try {
                back.native.resetTransform(); back.native.globalAlpha = 1; back.native.globalCompositeOperation = 'source-over';
                back.native.fillStyle = `rgb(${r * 255} ${g * 255} ${b * 255})`;
                back.native.fillRect(0, job.y, band.canvas.width, band.canvas.height);
            } finally { back.native.restore(); }
            this.blit(back.native, band.canvas, 0, job.y, bytes);
            if (__BME_BENCH__) benchmarkCanvas?.managers.get(this)?.copy(back.native, band.native,
                { x: 0, y: 0, width: band.canvas.width, height: band.canvas.height },
                { x: 0, y: job.y, width: band.canvas.width, height: band.canvas.height });
            job.y += band.canvas.height; job.stage = job.y < back.canvas.height ? 'copy' : 'finished'; job.admission = null;
        }
        if (job.stage === 'copy') {
            const rows = Math.min(band.canvas.height, back.canvas.height - job.y);
            band.native.save();
            try {
                band.native.resetTransform(); band.native.globalAlpha = 1; band.native.globalCompositeOperation = 'copy';
                band.native.clearRect(0, 0, band.canvas.width, band.canvas.height);
                band.native.drawImage(job.source.canvas, 0, job.y, band.canvas.width, rows, 0, 0, band.canvas.width, rows);
            } finally { band.native.restore(); }
            job.colour = createColourGroup2d(band.native, { x: 0, y: 0, width: band.canvas.width, height: rows });
            job.stage = 'colour'; this.scheduleColour(job);
            return false;
        }
        if (job.stage === 'finished') {
            this.paintBindings(snapshot.layers.filter(layer => layer.group === 'chrome'), back, snapshot, frame);
            if (this.missing) {
                // Retry from clean document pixels rather than replay translucent chrome.
                this.cancelJob(); this.options.invalidate('2d-chrome-prepare'); return false;
            }
            job.stage = 'composited';
        }
        return true;
    }
    private scheduleColour(job: ColourJob): void {
        if (job.timer !== null) return;
        job.timer = setTimeout(() => {
            job.timer = null;
            if (this.disposed || this.job !== job || !sameToken(this.options.currentToken(), job.frame.token) || !this.healthy()) return;
            const deadline = performance.now() + POLICY.frameTargetMaxMs;
            let scratch: ByteLease | null = null;
            let denied = false;
            this.busy++;
            try {
                const complete = job.colour!.step({ shouldYield: () => performance.now() >= deadline,
                    claim: bytes => {
                        this.releaseCpuLease(scratch); scratch = this.reserveCpu(bytes);
                        denied ||= !scratch; return !!scratch;
                    } });
                if (complete) { job.stage = 'ready'; this.options.invalidate('2d-colour-ready'); }
                else if (denied) { job.stage = 'colour'; this.options.invalidate('2d-colour-memory'); }
                else this.scheduleColour(job);
            } finally { this.releaseCpuLease(scratch); this.busy--; }
        }, 0);
    }
    private scheduleMirrorColour(job: MirrorJob): void {
        if (job.timer !== null) return;
        job.timer = setTimeout(() => {
            job.timer = null;
            if (this.disposed || this.mirrorJob !== job || !sameToken(this.options.currentToken(), job.token) || !this.healthy()) return;
            const deadline = performance.now() + POLICY.frameTargetMaxMs;
            let scratch: ByteLease | null = null;
            let denied = false;
            this.busy++;
            try {
                const complete = job.colour!.step({ shouldYield: () => performance.now() >= deadline,
                    claim: bytes => { this.releaseCpuLease(scratch); scratch = this.reserveCpu(bytes); denied ||= !scratch; return !!scratch; } });
                if (complete) { job.stage = 'copy'; this.options.invalidate('2d-mirror-colour-ready'); }
                else if (denied) this.options.invalidate('2d-mirror-colour-memory');
                else this.scheduleMirrorColour(job);
            } finally { this.releaseCpuLease(scratch); this.busy--; }
        }, 0);
    }
    private cancelMirror(): void {
        if (this.mirrorJob?.timer !== null && this.mirrorJob?.timer !== undefined) clearTimeout(this.mirrorJob.timer);
        this.mirrorJob = null;
    }
    private cancelJob(): void {
        if (this.job?.timer !== null && this.job?.timer !== undefined) clearTimeout(this.job.timer);
        this.job = null;
    }
    private blit(ctx: CanvasRenderingContext2D, source: HTMLCanvasElement, x: number, y: number, bytes = 0): void {
        const start = performance.now();
        try { ctx.drawImage(source, x, y); }
        finally { this.options.recordUpload(bytes, performance.now() - start); }
    }
    private publish(back: Buffer2D, metrics: ReadySurfaceMetrics): boolean {
        if (back.canvas.width !== metrics.backingWidth || back.canvas.height !== metrics.backingHeight ||
            back.native.isContextLost() || this.display.isContextLost() || !this.backing ||
            this.displayReserved < back.canvas.width * back.canvas.height * POLICY.surfaceReserveBytesPerPixel) return false;
        const actual = this.backing.resize(back.canvas.width, back.canvas.height, (width, height) => {
            if (this.surface.width !== width) this.surface.width = width;
            if (this.surface.height !== height) this.surface.height = height;
            return { width: this.surface.width, height: this.surface.height, complete: true, generation: this.target.generation };
        });
        if (!actual?.complete || !this.healthy() || metrics.backingWidth !== this.surface.width || metrics.backingHeight !== this.surface.height) return false;
        this.display.save();
        try { this.display.resetTransform(); this.display.globalAlpha = 1; this.display.globalCompositeOperation = 'copy'; this.blit(this.display, back.canvas, 0, 0); }
        finally { this.display.restore(); }
        this.displayReserved = this.backing.reservedBytes;
        if (!this.healthy()) return false;
        this.surface.style.width = `${metrics.viewport.width}px`;
        this.surface.style.height = `${metrics.viewport.height}px`;
        return true;
    }

    private quads(ctx: CanvasRenderingContext2D | GpuPass, image: DrawableImage | TextureHandle,
        quads: readonly TexturedQuadSpec[], options: TexturedQuadOptions): void {
        for (const quad of quads) this.quad(ctx, image, quad.sourceRect, quad.destRect, options);
    }
    private quad(ctx: CanvasRenderingContext2D | GpuPass, image: DrawableImage | TextureHandle,
        sourceRect: Readonly<Rect>, destRect: Readonly<Rect>, options: TexturedQuadOptions): void {
        if (!('drawImage' in ctx) || !(image instanceof ImageBitmap || typeof VideoFrame !== 'undefined' && image instanceof VideoFrame)) {
            throw new TypeError('A CPU quad needs a 2D context and an ImageBitmap or VideoFrame');
        }
        if (!validRect(sourceRect) || !validRect(destRect) || !Number.isFinite(options.opacity) || options.opacity < 0 || options.opacity > 1) throw new TypeError('Invalid image quad');
        const previousCoverage = __BME_BENCH__ ? benchmarkCanvas?.coverageKinds.get(this) : undefined;
        const previousRatio = __BME_BENCH__ ? benchmarkCanvas?.scaleRatios.get(this) : undefined;
        if (__BME_BENCH__) {
            benchmarkCanvas?.coverageKinds.set(this, options.coverage ?? 'none');
            const ratio = (options as TexturedQuadOptions & { standInRatio?: number }).standInRatio;
            benchmarkCanvas?.scaleRatios.set(this, options.coverage === 'standin'
                ? ratio ?? Math.min(1, sourceRect.width / destRect.width, sourceRect.height / destRect.height) : 1);
        }
        ctx.save();
        try {
            ctx.resetTransform(); ctx.globalAlpha *= options.opacity; ctx.imageSmoothingEnabled = options.sampling === 'linear';
            ctx.imageSmoothingQuality = 'low';
            ctx.drawImage(image, sourceRect.x, sourceRect.y, sourceRect.width, sourceRect.height, destRect.x, destRect.y, destRect.width, destRect.height);
        } finally { ctx.restore(); if (__BME_BENCH__) {
            if (previousCoverage) benchmarkCanvas?.coverageKinds.set(this, previousCoverage);
            else benchmarkCanvas?.coverageKinds.delete(this);
            if (previousRatio !== undefined) benchmarkCanvas?.scaleRatios.set(this, previousRatio);
            else benchmarkCanvas?.scaleRatios.delete(this);
        } }
    }
    private intersectsBuffer(buffer: Buffer2D, rect: Rect): boolean {
        if (![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || !rect.width || !rect.height) return false;
        const matrix = buffer.native.getTransform();
        const corners = [[rect.x, rect.y], [rect.x + rect.width, rect.y],
            [rect.x, rect.y + rect.height], [rect.x + rect.width, rect.y + rect.height]]
            .map(([x, y]) => matrix.transformPoint({ x, y }));
        if (corners.some(point => !Number.isFinite(point.x) || !Number.isFinite(point.y))) return true;
        return Math.max(...corners.map(point => point.x)) > 0 && Math.min(...corners.map(point => point.x)) < buffer.canvas.width &&
            Math.max(...corners.map(point => point.y)) > 0 && Math.min(...corners.map(point => point.y)) < buffer.canvas.height;
    }
    private image(buffer: Buffer2D, source: CanvasImageSource, src: Rect, dst: Rect): void {
        if (![src.x, src.y, src.width, src.height].every(Number.isFinite) || !src.width || !src.height ||
            !this.intersectsBuffer(buffer, dst)) return;
        this.pendingSources.add(source);
        const extent = imageExtent(source);
        if (extent.width * extent.height <= wholeImagePixels) {
            this.drawImage(buffer, source, src, dst);
            return;
        }
        const version = source instanceof ImageBitmap ? '' : this.activeKey;
        let state = this.sources.get(source);
        if (state && state.version !== version) { this.closeSource(state); this.sources.delete(source); state = undefined; }
        if (!state) { state = { source, version, crops: new Map(), error: null }; this.sources.set(source, state); }
        if (state.error) throw state.error;
        const x0 = Math.max(0, src.x), y0 = Math.max(0, src.y);
        const x1 = Math.min(extent.width, src.x + src.width), y1 = Math.min(extent.height, src.y + src.height);
        for (let y = Math.floor(y0 / tileSize) * tileSize; y < y1; y += tileSize) for (let x = Math.floor(x0 / tileSize) * tileSize; x < x1; x += tileSize) {
            const left = Math.max(x0, x), top = Math.max(y0, y);
            const right = Math.min(x1, x + tileSize), bottom = Math.min(y1, y + tileSize);
            const dest = { x: dst.x + (left - src.x) / src.width * dst.width, y: dst.y + (top - src.y) / src.height * dst.height,
                width: (right - left) / src.width * dst.width, height: (bottom - top) / src.height * dst.height };
            if (!this.intersectsBuffer(buffer, dest)) continue;
            const id = `${x}:${y}`;
            let crop = state.crops.get(id);
            if (!crop) {
                const sx = Math.max(0, x - gutter), sy = Math.max(0, y - gutter);
                crop = { rect: { x: sx, y: sy, width: Math.min(extent.width, x + tileSize + gutter) - sx,
                    height: Math.min(extent.height, y + tileSize + gutter) - sy }, image: null, lease: null, pending: false };
                state.crops.set(id, crop);
            }
            this.pendingCrops.add(crop);
            if (!crop.image) { this.missing = true; continue; }
            this.drawImage(buffer, crop.image, { x: left - crop.rect.x, y: top - crop.rect.y, width: right - left, height: bottom - top }, dest);
        }
    }
    private imageReady(image: DrawableImage, urgent = false): boolean {
        const back = this.buffers.get('back');
        if (!back || !(image instanceof ImageBitmap)) return !!back;
        if (image.width * image.height > wholeImagePixels) return true;
        const target = this.scene?.appearance.inverted ? this.buffers.get(DOCUMENT) ?? back : back;
        this.pendingSources.add(image);
        let use = target.images.get(image);
        const made = !use;
        if (!use) {
            use = { source: image, version: '', bytes: image.width * image.height * 4, resident: false, lease: null, admission: null };
            target.images.set(image, use);
        }
        if (this.budget) use.wantedFrame = this.budget.frameId;
        if (use.resident || use.admission !== null && use.admission.frameId === this.budget?.frameId) return true;
        const budget = this.budget;
        if (budget && !budget.shouldYield()) {
            this.busy++;
            try {
                if (!use.lease) use.lease = this.reserveGpu(use.bytes);
                // Refused, the uses no frame is drawing give their room back first (as `prepareFrame` does), and still refused, the
                // pane waits for room, sized. Before, a refusal returned unasked: after a flick at a 256 MiB budget, a sharp tile's
                // reservation was refused 65 times and nothing framed the pane again, its blurred stand-in on screen for good.
                if (!use.lease && this.releaseStaleUses()) use.lease = this.reserveGpu(use.bytes);
                if (!use.lease) { auditCount('compositor2d', 'image:lease-refused', 1, { bytes: use.bytes }); this.awaitCapacity(use.bytes); }
                if (use.lease && budget.claimUpload(use.bytes)) { use.admission = budget; return true; }
                if (use.lease && urgent && this.urgentBytes >= use.bytes) {
                    this.urgentBytes -= use.bytes; use.admission = budget; use.grantedFrame = budget.frameId;
                    auditCount('compositor2d', 'image:urgent-grant');
                    return true;
                }
            } finally { this.busy--; }
        }
        if (made || use.lease) this.options.invalidate('2d-image-admission');
        return false;
    }
    private mayUpload(admission: FrameBudget): boolean {
        return !this.nativeUploadUsed || performance.now() < admission.upload.deadline;
    }
    private drawImage(buffer: Buffer2D, source: CanvasImageSource, src: Rect, dst: Rect): void {
        this.pendingSources.add(source);
        const version = source instanceof ImageBitmap ? '' : this.activeKey;
        let use = buffer.images.get(source);
        if (use && use.version !== version) { this.releaseGpuLease(use.lease); buffer.images.delete(source); use = undefined; }
        if (!use) {
            const extent = imageExtent(source);
            use = { source, version, bytes: extent.width * extent.height * 4, resident: false, lease: null, admission: null };
            buffer.images.set(source, use);
        }
        if (this.budget) use.wantedFrame = this.budget.frameId;
        if (!use.resident && (!use.admission || use.admission.frameId !== this.budget?.frameId ||
            !this.mayUpload(use.admission) && use.grantedFrame !== use.admission.frameId)) {
            this.missing = true; return;
        }
        const bytes = use.resident ? 0 : use.bytes;
        if (!use.resident) this.nativeUploadUsed = true;
        const start = performance.now();
        try {
            buffer.native.drawImage(source, src.x, src.y, src.width, src.height, dst.x, dst.y, dst.width, dst.height);
            if (__BME_BENCH__) benchmarkCanvas?.managers.get(this)?.mark(buffer.native, dst, benchmarkCanvas.coverageKinds.get(this) ?? 'none', buffer.native.globalAlpha, benchmarkCanvas.scaleRatios.get(this) ?? 1);
            use.resident = true; use.admission = null;
        } finally { this.options.recordUpload(bytes, performance.now() - start); }
    }
    private prepareCrops(budget: FrameBudget): void {
        for (const state of this.sources.values()) for (const [id, crop] of state.crops) {
            if (budget.shouldYield() || this.cropsPending >= 2) return;
            if (crop.image || crop.pending || state.error) continue;
            const bytes = crop.rect.width * crop.rect.height * 4, lease = this.reserveCpu(bytes);
            if (!lease) { this.awaitCropCapacity(bytes); return; }
            crop.lease = lease; crop.pending = true; this.cropsPending++;
            const epoch = this.asyncEpoch;
            const token = budget.token;
            const r = crop.rect;
            void createImageBitmap(state.source, r.x, r.y, r.width, r.height, { colorSpaceConversion: 'none', premultiplyAlpha: 'premultiply' }).then(image => {
                const current = this.options.currentToken();
                if (this.disposed || epoch !== this.asyncEpoch || this.sources.get(state.source) !== state || !current ||
                    current.vaultEpoch !== token.vaultEpoch || current.documentId !== token.documentId ||
                    current.bytesGeneration !== token.bytesGeneration || current.session !== token.session || state.crops.get(id) !== crop) {
                    image.close(); this.releaseCpuLease(lease); crop.lease = null; crop.pending = false; return;
                }
                crop.image = image; crop.pending = false;
                this.options.invalidate('2d-image-crop-ready');
            }, error => {
                this.releaseCpuLease(lease); crop.lease = null; crop.pending = false;
                if (!this.disposed && epoch === this.asyncEpoch && this.sources.get(state.source) === state && state.crops.get(id) === crop) { state.error = error; this.options.invalidate('2d-image-crop-failed'); }
            }).finally(() => { this.cropsPending--; });
        }
    }
    private beginSources(key: string): void {
        if (this.sourceKey === key) return;
        this.sourceKey = key;
        this.priorAttempt = this.pendingSources; this.priorCrops = this.pendingCrops;
        this.pendingSources = new Set(); this.pendingCrops = new Set();
        this.pruneSources();
    }
    private pruneSources(): void {
        const pinned = (source: CanvasImageSource) => {
            if (this.retained.has(source) || this.pendingSources.has(source) || this.priorAttempt.has(source)) return true;
            for (const sources of this.encodedSources) if (sources.has(source)) return true;
            return false;
        };
        const cropPinned = (crop: Crop) => {
            if (this.retainedCrops.has(crop) || this.pendingCrops.has(crop) || this.priorCrops.has(crop)) return true;
            for (const crops of this.encodedCrops) if (crops.has(crop)) return true;
            return false;
        };
        for (const [source, state] of this.sources) {
            if (!pinned(source)) { this.sources.delete(source); this.closeSource(state); continue; }
            for (const [id, crop] of state.crops) if (!cropPinned(crop)) {
                state.crops.delete(id); this.closeCrop(crop);
            }
        }
        for (const buffer of this.buffers.values()) for (const [source, use] of buffer.images) if (!pinned(source)) {
            this.releaseGpuLease(use.lease); buffer.images.delete(source);
        }
    }
    private releaseStaleUses(): boolean {
        let released = false;
        for (const buffer of this.buffers.values()) for (const [source, use] of buffer.images) {
            if (!use.lease || this.pendingSources.has(source)) continue;
            let encoded = false;
            for (const sources of this.encodedSources) if (sources.has(source)) { encoded = true; break; }
            if (encoded) continue;
            this.releaseGpuLease(use.lease); buffer.images.delete(source); released = true;
        }
        if (released) auditCount('2d', 'stale-uses-released');
        return released;
    }
    private closeSource(state: ImageSourceState): void {
        for (const crop of state.crops.values()) this.closeCrop(crop);
    }
    private closeCrop(crop: Crop): void {
        if (crop.image) {
            for (const buffer of this.buffers.values()) {
                const use = buffer.images.get(crop.image);
                if (use) { this.releaseGpuLease(use.lease); buffer.images.delete(crop.image); }
            }
            crop.image.close();
        }
        if (!crop.pending) this.releaseCpuLease(crop.lease);
    }
    private dropWork(): void {
        this.asyncEpoch++; this.cancelJob(); this.cancelMirror();
        for (const [key, buffer] of this.buffers) this.closeBuffer(key, buffer);
        for (const source of this.sources.values()) this.closeSource(source);
        this.sources.clear(); this.requests.clear(); this.budget = null; this.presentedKey = ''; this.shortfall = null;
        this.retained.clear(); this.pendingSources.clear(); this.priorAttempt.clear(); this.retainedCrops.clear(); this.pendingCrops.clear(); this.priorCrops.clear(); this.sourceKey = '';
    }
}

export function createCompositor2D<T extends object>(options: Compositor2DOptions<T>): CreatedCompositor2D<T> {
    const compositor = new Canvas2DCompositor(options);
    return { compositor, presenter: {
        generation: () => compositor.surfaceGeneration,
        prepare: frame => compositor.prepareMirror(frame),
        select2D: () => options.select2D(compositor),
        selectGpu: grant => options.selectGpu(grant),
        releaseSurface: () => compositor.releaseGpu('hidden'),
        holdsSurface: () => compositor.holdsSurface(),
    } };
}
