import { fitWidthZ, pageAt, pageInView, pageStack, WheelResample } from '../../platform/render';
import type { CameraController } from '../../platform/render/camera';
import type { Camera, Rect, RenderToken, ViewState } from '../../platform/render';
import type { CaptureRequest, CaptureSnapshot } from '../../platform/render/capture';
import type { CompositorBackend } from '../../platform/render/compositor.types';
import type { MemoryAllocator } from '../../platform/render/memoryGovernor';
import { awaitSessionDisposals, getSessionIdentity } from '../../utils/sessionIdentity';
import { assertPdfCaptureAllowed, assertPdfRenderAllowed, tiledPdfCapabilities } from '../../utils/pdfCapabilities';
import { getPdfFontEpoch, pdfVariantRevision, subscribePdfFontEpoch } from '../fonts/profiles';
import type { PdfEmphasisMotion } from '../emphasis/controller';
import { pdfEmphasisMotion } from '../emphasis/motion';
import { pdfMirrorRevision, pdfVersionTransitionOwner } from './versionOwner';
import type { PdfVersionBridge } from '../layer/versionBridge';
import { pdfPageLayerDefinition } from '../layer/definition';
import { createPdfCaptureSnapshot } from '../layer/captureSnapshot';
import { getPdfSessionMirrors } from '../layer/tileMirror';
import { createPdfTileProducer } from '../layer/tileProducer';
import { WheelPace, type WheelPaceView } from '../layer/wheelPace';
import { consumePdfTileArrival } from '../pool/arrivalWindow';
import type { PdfPool } from '../pool/types';
import { pdfDocKey } from '../worker/protocol';
import { PdfTiledDocumentSession, pdfGeometryDigest } from './documentSession';
import type { TiledDocumentPool } from './documentSession';
import { tiledPoolAdapter } from './poolAdapter';
import { pdfSessionCapturer } from './sessionCapture';
import { retainPdfFocus } from './startup';
import type { PdfInkBackdrop, PdfInkBackdropOptions } from './inkBackdrop.types';

const NO_INSETS = Object.freeze({ left: 0, right: 0, top: 0, bottom: 0 });

export type { PdfInkBackdrop, PdfInkBackdropOptions } from './inkBackdrop.types';
interface ViewLease { visible: boolean; focused: boolean; enabled: boolean; motion: PdfEmphasisMotion; pages: number[]; focusPage: number }
interface Owner {
    token: RenderToken;
    fingerprint: string;
    pool: PdfPool;
    session: PdfTiledDocumentSession;
    views: Set<ViewLease>;
    ready?: ReturnType<PdfTiledDocumentSession['open']>;
    adoption?: Promise<PdfVersionBridge | null>;
}
const slot = Symbol('pristine PDF ink backdrop');
const stale = () => new DOMException('PDF ink backdrop is no longer current', 'AbortError');
const sameToken = (a: RenderToken, b: RenderToken) => a.vaultEpoch === b.vaultEpoch && a.documentId === b.documentId &&
    a.bytesGeneration === b.bytesGeneration && a.session === b.session;
const currentToken = (token: RenderToken) => {
    const identity = getSessionIdentity(token.documentId);
    return !!identity && identity.serial === token.session && identity.bytesGeneration === token.bytesGeneration;
};
// What a resting view waits for before it is treated as at rest, when its tiles never all land at full quality (memory).
const REST_WAIT_MS = 400;
const sharpOn = (tiles: ReturnType<ReturnType<typeof pdfPageLayerDefinition>['current']>, view: ViewState, backend: CompositorBackend) => {
    const coverage = tiles?.coverage(view, backend !== 'canvas2d');
    return !!coverage?.complete && coverage.sharp;
};
function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(signal.reason ?? stale());
    return new Promise<T>((resolve, reject) => {
        const abort = () => { signal.removeEventListener('abort', abort); reject(signal.reason ?? stale()); };
        signal.addEventListener('abort', abort, { once: true });
        void promise.then(value => { signal.removeEventListener('abort', abort); if (!signal.aborted) resolve(value); },
            error => { signal.removeEventListener('abort', abort); if (!signal.aborted) reject(error); });
    });
}

export async function createPdfInkBackdrop(options: PdfInkBackdropOptions): Promise<PdfInkBackdrop> {
    const { source } = options, token = Object.freeze({ ...source.token });
    options.signal?.throwIfAborted();
    if (!options.isCurrent() || !currentToken(token)) throw stale();
    await waitFor(awaitSessionDisposals(token.documentId), options.signal);
    options.signal?.throwIfAborted();
    if (!options.isCurrent() || !currentToken(token)) throw stale();
    if (!(source.pristine instanceof Blob) || source.pristine.size < 1 || source.pristine.size > 0x7fffffff ||
        !/^[a-f0-9]{64}$/.test(source.pristineFingerprint) || source.docKey !== pdfDocKey({ ...token, source: 'original' })) {
        throw new Error('Invalid pristine PDF source');
    }
    const identity = getSessionIdentity(token.documentId);
    if (!identity) throw stale();
    let owner = identity.getSlot<Owner>(slot);
    if (owner) {
        const sameOwner = owner.token.vaultEpoch === token.vaultEpoch && owner.token.documentId === token.documentId && owner.token.session === token.session;
        if (!sameOwner || owner.fingerprint !== source.pristineFingerprint || owner.pool !== options.pool ||
            (!sameToken(owner.token, token) && token.bytesGeneration <= owner.token.bytesGeneration)) {
            throw new Error('The PDF ink source does not match its retained session');
        }
    }
    if (!owner || !sameToken(owner.token, token)) {
        const views = new Set<ViewLease>();
        const base = tiledPoolAdapter(options.pool, (document, emphasis) => {
            return createPdfTileProducer({ document, isCurrent: () => currentToken(token),
                isFocused: () => [...views].some(view => view.visible && view.focused),
                variant: request => request.key.contentRevision.startsWith('plain') ? { variant: 'plain', profileKey: 'plain' } : emphasis.variant(request.page),
                annotations: true, forms: true });
        });
        const pristine = source.pristine;
        const pool: TiledDocumentPool = { async open(_blob, key, role, signal, password) {
            return base.open(pristine, key, role, signal, password);
        } };
        const session = new PdfTiledDocumentSession(token, 'original', async signal => {
            signal.throwIfAborted();
            return { blob: pristine, stat: { lastModified: 0, size: pristine.size }, dispose() {} };
        }, pool, currentToken);
        owner = { token, fingerprint: source.pristineFingerprint, pool: options.pool, session, views };
        identity.setSlot(slot, owner, value => value.session.close());
    }
    const retained = owner;
    await waitFor(awaitSessionDisposals(token.documentId), options.signal);
    if (options.signal?.aborted || !options.isCurrent() || !currentToken(token) ||
        getSessionIdentity(token.documentId)?.getSlot<Owner>(slot) !== retained) throw stale();
    if (!retained.ready) {
        const ready = retained.session.open();
        retained.ready = ready;
        void ready.catch(() => { if (retained.ready === ready) retained.ready = undefined; });
    }
    const document = await waitFor(retained.ready, options.signal);
    if (!options.isCurrent() || !retained.session.isCurrent() || options.signal?.aborted) throw stale();
    const pdf = document.poolDocument, emphasis = document.emphasis;
    if (!emphasis || pdf.source !== 'original' || pdf.docKey !== source.docKey || !sameToken(pdf.token, token)) throw stale();
    const stack = pageStack(document.pages), geometryDigest = pdfGeometryDigest(document.pages);
    const mirror = getPdfSessionMirrors({ session: retained.session, token, currentToken: () => currentToken(token) ? token : null });
    const transition = pdfVersionTransitionOwner(token.documentId, 'original');
    if (!retained.adoption) {
        const adoption = transition.adopt({ session: retained.session, document, mirror },
            () => pdfMirrorRevision(options.emphasisEnabled(), pdf.docKey, emphasis.revision()), retained.session.lifetimeSignal);
        retained.adoption = adoption;
        void adoption.catch(() => { if (retained.adoption === adoption) retained.adoption = undefined; });
    }
    const bridge = await waitFor(retained.adoption, options.signal);
    if (!options.isCurrent() || !retained.session.isCurrent() || options.signal?.aborted) throw stale();
    const capturer = pdfSessionCapturer(retained.session, stack), focus = retainPdfFocus(token.documentId);
    const lease: ViewLease = { visible: options.isVisible(), focused: options.isFocused(), enabled: options.emphasisEnabled(), motion: 'rest', pages: [], focusPage: -1 };
    retained.views.add(lease);
    let disposed = false, updating = false;
    let latestView: ViewState | null = null;
    let presentedOn: CompositorBackend | undefined;
    // Annotate draws Word emphasis like Original, so its header toggle follows the same per-page verdict: without it the
    // toggle stayed disabled ("Checking original PDF text…") over a page drawn emphasized, and could not turn it off.
    // It follows the page the view RESTS on, as Original's does, and a frame that is not moving rests only once its own
    // tiles have landed (a sharp present: `notePresentation`) or REST_WAIT_MS has passed: the first wheel event of a swipe
    // moves more than half the view, which the camera frames as a jump of a resting view, and taken as rest it reported the
    // page jumped to, which nothing had checked ("Checking word emphasis…", the header's button disabled for the whole
    // five-swipe scroll, 4.8 s), and started a probe the swipe then cancelled.
    let reported = '';
    let restTimer: ReturnType<typeof setTimeout> | undefined, lastCamera: Readonly<Camera> | undefined;
    const rest = () => {
        if (restTimer) { clearTimeout(restTimer); restTimer = undefined; }
        if (disposed || lease.motion === 'rest' || !latestView || latestView.moving) return;
        lease.motion = 'rest'; sync(); reportEmphasis();
    };
    const reportEmphasis = () => {
        if (disposed || !lease.visible || lease.motion !== 'rest' || lease.focusPage < 0 || !options.onEmphasis) return;
        const capability = emphasis.capability(lease.focusPage);
        const availability = capability.kind === 'active' ? { kind: 'toggle' as const }
            : { kind: 'inactive' as const, reason: capability.reason ?? 'Word emphasis is unavailable on this page.' };
        const key = JSON.stringify(availability);
        if (key === reported) return;
        reported = key; options.onEmphasis(availability);
    };
    const sync = () => {
        const views = [...retained.views].filter(view => view.visible);
        pdf.setVisible(views.length > 0);
        emphasis.setEnabled(views.some(view => view.enabled));
        const pages = [...new Set(views.flatMap(view => view.pages))];
        const focused = views.find(view => view.focused)?.focusPage ?? views[0]?.focusPage ?? -1;
        emphasis.setVisiblePages(pages, focused, views.length > 0, views.some(view => view.motion === 'passing') ? 'passing'
            : views.some(view => view.motion === 'drawing') ? 'drawing' : 'rest');
    };
    focus.setFocused(lease.visible && lease.focused);
    sync();
    const isCurrent = () => !disposed && retained.session.isCurrent() && options.isCurrent();
    const mirrorView = (view: ViewState) => ({ token, sourceRole: 'original' as const,
        contentRevision: pdfMirrorRevision(lease.enabled, pdf.docKey, emphasis.revision()),
        colourVersion: 0, geometryDigest, nominalDpr: Math.min(view.viewport.dpr, 2), view });
    const layer = pdfPageLayerDefinition({ producer: { render(request, signal) {
        assertPdfRenderAllowed(tiledPdfCapabilities(pdf.info));
        return document.producer.render(request, signal);
    }, promote: request => document.producer.promote(request) }, isCurrent: () => isCurrent() && options.isVisible(), mirror: { store: mirror, view: view => lease.enabled ? null : mirrorView(view) }, bridge,
    onError: error => options.onError(error), demand(view) {
        latestView = view;
        lease.visible = options.isVisible(); lease.focused = options.isFocused(); lease.enabled = options.emphasisEnabled();
        const top = view.camera.y, bottom = top + view.viewport.height / view.camera.z;
        const pages: number[] = [];
        for (let page = Math.max(0, pageAt(stack, top)); page < stack.rects.length && stack.rects[page].y < bottom; page++) pages.push(page);
        lease.pages = pages;
        lease.focusPage = pages.length ? pageInView(view.camera, view.viewport, stack, options.insets ?? NO_INSETS) : -1;
        const camera = view.camera, jumped = !lastCamera || lastCamera.x !== camera.x || lastCamera.y !== camera.y || lastCamera.z !== camera.z;
        lastCamera = camera;
        if (view.moving) {
            if (restTimer) { clearTimeout(restTimer); restTimer = undefined; }
            lease.motion = pdfEmphasisMotion(view, true);
        } else if (jumped || lease.motion !== 'rest') { lease.motion = 'drawing'; restTimer ??= setTimeout(rest, REST_WAIT_MS); }
        focus.setFocused(lease.visible && lease.focused); sync(); reportEmphasis();
        return { token, source: 'original', variant: lease.enabled ? 'emphasis' : 'plain',
            pageVariant: page => emphasis.variant(page).variant, fontEpoch: getPdfFontEpoch(pdf.docKey), stack, geometryDigest,
            viewport: { x: view.camera.x, y: top, width: view.viewport.width / view.camera.z, height: view.viewport.height / view.camera.z },
            rasterScale: view.camera.z * Math.min(view.viewport.dpr, 2), fitWidthZoom: fitWidthZ(view.viewport, stack, NO_INSETS),
            nominalDpr: Math.min(view.viewport.dpr, 2), owedScroll: pace.owed() + wheelInput.pendingY() / view.camera.z, paceRoute: pace.route() };
    } });
    // The board's wheel over the PDF is resampled to frame time and paced as Original's is (`platform/render/wheelResample.ts`,
    // `wheelPace.ts`), by the pictures this backdrop has.
    const wheelInput = new WheelResample();
    const pace = new WheelPace({ stack: () => stack,
        pictured: () => layer.current()?.picturedPages(presentedOn !== 'canvas2d') ?? null });
    const paceView = (camera: CameraController): WheelPaceView => {
        const { z } = camera.camera, bounds = camera.bounds;
        return { height: camera.viewport.height / z, zoom: z, minY: bounds.minY, maxY: bounds.maxY };
    };
    const wheelPace = {
        wheel(_camera: CameraController, deltaY: number, timeStamp: number) { wheelInput.push(timeStamp, 0, deltaY); },
        frame(camera: CameraController, now: number) {
            if (!wheelInput.live(now) && !pace.owed()) return false;
            if (!isCurrent() || !lease.visible || !options.isVisible()) { wheelInput.reset(); pace.reset(); return false; }
            const step = pace.unresampled(now) ? wheelInput.flush(now) : wheelInput.take(now);
            if (step) {
                const current = camera.camera, y = pace.wheel(current.y, step.dy / current.z, paceView(camera), now);
                if (y !== current.y) camera.setCamera({ ...current, y });
            }
            if (pace.owed()) {
                const current = camera.camera, y = pace.frame(current.y, paceView(camera), now);
                if (y === null) pace.reset();
                else if (y !== current.y) camera.setCamera({ ...current, y });
            }
            return wheelInput.live(now) || pace.owed() !== 0;
        },
        live: (now: number) => wheelInput.live(now) || pace.owed() !== 0,
        owed: () => wheelInput.pending() || pace.owed() !== 0,
        stop: () => { wheelInput.reset(); pace.reset(); },
    };
    let unsubscribeTransition: (() => void) | undefined;
    const observeTransition = () => {
        unsubscribeTransition?.(); unsubscribeTransition = undefined;
        if (!lease.visible || !bridge) return;
        const refresh = () => {
            if (!isCurrent() || transition.isActive(bridge)) return;
            const tiles = layer.current();
            tiles?.expireBridge();
            if (updating || presentedOn && latestView && sharpOn(tiles, latestView, presentedOn)) return;
            updating = true; options.onUpdating?.(true);
        };
        unsubscribeTransition = transition.subscribe(refresh); refresh();
    };
    const setVisible = (visible: boolean, focused = false) => {
        if (disposed) return;
        lease.visible = visible; lease.focused = visible && focused;
        if (!visible) { lease.pages = []; lease.focusPage = -1; lease.motion = 'rest'; }
        focus.setFocused(lease.visible && lease.focused);
        sync(); observeTransition();
        if (!visible) layer.current()?.hide();
        else layer.current()?.retry();
    };
    const definition = { ...layer.definition, drawnPageRects: () => layer.drawnPageRects(), create(host: Parameters<typeof layer.definition.create>[0]) {
        const instance = layer.definition.create(host), release = instance.releaseGpu.bind(instance);
        instance.releaseGpu = reason => {
            if (reason === 'hidden') setVisible(false);
            release(reason);
        };
        return instance;
    } };
    observeTransition();
    const refresh = () => { if (isCurrent()) layer.current()?.retry(); };
    // A verdict changes this backdrop's picture only when it turns emphasis on or off for a page it shows: a retry per
    // emphasis notification cleared the layer's failed pages and re-planned its tiles for verdicts it does not draw.
    const drawnEmphasis = () => !lease.visible || !lease.enabled ? 'plain'
        : `emphasis:${lease.pages.flatMap(page => { const variant = emphasis.variant(page); return variant.variant === 'emphasis' ? [`${page}:${variant.profileKey}`] : []; }).join()}`;
    let drawn = drawnEmphasis();
    const unsubscribeFont = subscribePdfFontEpoch(pdf.docKey, refresh), unsubscribeEmphasis = emphasis.subscribe(() => {
        reportEmphasis();
        const next = drawnEmphasis();
        if (next === drawn) return;
        drawn = next; refresh();
    });
    const check = (signal?: AbortSignal) => { signal?.throwIfAborted(); if (!isCurrent() || pdf.closed) throw stale(); };
    const captureRegion = async (rect: Rect, maxSide: number, signal?: AbortSignal) => {
        check(signal); assertPdfCaptureAllowed(tiledPdfCapabilities(pdf.info));
        const bitmap = await capturer.captureRegion(rect, Math.min(maxSide, 1568), { layers: ['pdf-page'], theme: 'light', inverted: false, signal });
        try { check(signal); return bitmap; } catch (error) { bitmap.close(); throw error; }
    };
    const captureSnapshot = (request: CaptureRequest, memory: MemoryAllocator): CaptureSnapshot => {
        const epoch = getPdfFontEpoch(pdf.docKey), controller = new AbortController();
        const checkSource = () => {
            if (controller.signal.aborted || !retained.session.isCurrent() || !currentToken(token) ||
                pdf.closed || pdf.source !== 'original' || pdf.docKey !== source.docKey ||
                !sameToken(pdf.token, token) || getPdfFontEpoch(pdf.docKey) !== epoch) throw stale();
            assertPdfCaptureAllowed(tiledPdfCapabilities(pdf.info));
        };
        checkSource();
        const unsubscribe = subscribePdfFontEpoch(pdf.docKey, () => {
            if (getPdfFontEpoch(pdf.docKey) !== epoch) controller.abort(stale());
        });
        let released = false;
        const releaseFont = () => { if (!released) { released = true; unsubscribe(); } };
        try {
            const snapshot = createPdfCaptureSnapshot({ token, source: 'original', variant: 'plain', fontEpoch: epoch,
                revision: `${token.bytesGeneration}:${epoch}`, stack,
                retain: async () => {
                    const actual = await retained.session.acquireCapture();
                    try {
                        checkSource();
                        if (actual.signal.aborted || actual.document !== document) throw stale();
                        const producer = { async render(tile: Parameters<typeof document.producer.render>[0], signal: AbortSignal) {
                            checkSource();
                            if (tile.key.contentRevision !== pdfVariantRevision('plain', epoch)) throw stale();
                            const bitmap = await actual.document.producer.render(tile, AbortSignal.any([signal, controller.signal]));
                            try { signal.throwIfAborted(); checkSource(); return bitmap; }
                            catch (error) { consumePdfTileArrival(bitmap); bitmap.close(); throw error; }
                        } };
                        return { document: { producer }, signal: AbortSignal.any([actual.signal, controller.signal]), release: actual.release };
                    } catch (error) { actual.release(); throw error; }
                } }, request, memory);
            return { ...snapshot, signal: AbortSignal.any([snapshot.signal, controller.signal]),
                async prepare(capture, route, signal) {
                    checkSource();
                    const result = await snapshot.prepare(capture, route, signal);
                    checkSource(); return result;
                },
                release() { try { snapshot.release(); } finally { releaseFont(); } } };
        } catch (error) { releaseFont(); throw error; }
    };
    return { pages: document.pages.map(page => ({ width: page.width, height: page.height })), layers: [definition], setVisible, captureSnapshot, wheelPace,
        fontEpoch: () => getPdfFontEpoch(pdf.docKey),
        notePresentation(backend) {
            presentedOn = backend;
            if (lease.motion === 'drawing' && latestView && !latestView.moving && sharpOn(layer.current(), latestView, backend)) rest();
            if (!updating || !latestView || !isCurrent() || !lease.visible || !options.isVisible()) return;
            if (!sharpOn(layer.current(), latestView, backend)) return;
            updating = false; options.onUpdating?.(false);
        },
        async resolveGeometry(page, signal) {
            check(signal);
            const geometry = await pdf.resolveGeometry(page, { priority: 0, signal });
            check(signal); return { ...geometry, toUserSpace: [...geometry.toUserSpace] };
        }, capture: { captureRegion, renderPage(page, maxSide, signal) {
            if (!Number.isSafeInteger(page) || page < 0 || page >= stack.rects.length) return Promise.reject(new RangeError('Invalid PDF page'));
            return captureRegion(stack.rects[page], maxSide, signal);
        } }, dispose() {
            if (disposed) return;
            disposed = true; if (restTimer) clearTimeout(restTimer); unsubscribeTransition?.(); unsubscribeFont(); unsubscribeEmphasis(); focus.dispose();
            layer.current()?.hide(); retained.views.delete(lease); sync();
        } };
}
