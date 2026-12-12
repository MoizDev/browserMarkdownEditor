import { worldToSurface, type CameraController, type Point } from '../../platform/render/camera';
import type { PlatformPresentation } from '../../platform/render/attachPlatformPane.types';
import type { ScheduledFrame } from '../../platform/render/scheduler';
import type { RenderToken } from '../../platform/render/types';
import type { Viewport } from '../../platform/types';
import type { BoardRuntime } from '../host/runtime';
import { attachBoardInput, type BoardInputMode, type BoardInputServices, type BoardInputView, type BoardWetLayer } from '../input/attach';
import { MappingHistory, presentedMapping } from '../input/pointer';
import type { WheelPacer } from '../input/navigation';
import type { InputToken, RealSample } from '../input/tool';
import type { BoardSession } from '../session/BoardSession';
import type { PaintSource } from '../render/paintStream';
import type { ViewerPaintPresentation } from '../render/paintPresentation';
import type { ViewerEngine, ViewerInteractionPorts } from './types';
import { createBoardWetLayer } from './wetLayer';
import { createInkRoutes, inkRouteFor } from '../render/gpu/routeInk';
import { withClips } from '../render/gpu/routePath';
import { NO_SENSITIVE_IDS } from './sensitiveTargets';

export interface BoardInputHostPorts {
    readonly mappings: MappingHistory;
    sampleToSurface(sample: RealSample): Point;
    clientToSurface(x: number, y: number): Point;
    schedule(callback: () => void, onDrop?: () => void): () => void;
}
export interface BoardInputHostOptions {
    readonly session: BoardSession;
    readonly runtime: BoardRuntime;
    readonly engine: ViewerEngine;
    readonly token: RenderToken;
    readonly inputToken: InputToken;
    readonly camera: CameraController;
    readonly viewport: () => Viewport;
    readonly current: (token: RenderToken) => boolean;
    readonly visible: () => boolean;
    readonly focused: () => boolean;
    readonly mode: BoardInputMode;
    readonly a11y: BoardInputView['a11y'];
    readonly paged: boolean;
    /** The pacer of a paged board's wheel scroll, read at each use: a PDF's backdrop is replaced on a rebind. */
    readonly wheelPace?: () => WheelPacer | null;
    services(surface: HTMLElement, overlay: HTMLElement, wet: BoardWetLayer, ports: BoardInputHostPorts): BoardInputServices;
    released?(): void;
    presented?(revision: number, token: RenderToken, frame?: PaintSource, context?: ViewerPaintPresentation): void;
    readonly framePresented?: () => boolean;
    invalidate(): void;
    onError(error: unknown): void;
    readonly overlays?: {
        write(frame: ScheduledFrame, overlay: HTMLElement): void;
        finishComposition(): void;
        captureText?: ViewerInteractionPorts['captureText'];
        restoreText?: ViewerInteractionPorts['restoreText'];
        beforeHistoryReplay?: ViewerInteractionPorts['beforeHistoryReplay'];
        sensitiveNodeIds?(): ReadonlySet<string>;
        dispose?(): void;
    };
}
// Below about 150 ms a wait is not felt, and the busy cursor flashing after every move would flicker; past it, a click queued behind a
// landing on a 4,000-stroke board had waited up to 5 s under the plain arrow.
const BUSY_CURSOR_DELAY_MS = 150;
function sameToken(a: RenderToken, b: RenderToken): boolean {
    return a.vaultEpoch === b.vaultEpoch && a.documentId === b.documentId && a.bytesGeneration === b.bytesGeneration && a.session === b.session;
}
export function createBoardInputHost(options: BoardInputHostOptions) {
    if (options.runtime.session !== options.session || options.engine.session !== options.session) throw new Error('Input host must use the existing board session');
    const token = Object.freeze({ ...options.token }), inputToken = Object.freeze({ ...options.inputToken });
    let disposed = false, enabled = false, attached: (() => void) | null = null, flush: (() => void) | null = null;
    let binding: { surface: HTMLElement; overlay: HTMLElement } | null = null, presented: PlatformPresentation | null = null;
    let presentedAt = 0;
    let pointerClient: { id: number; kind: string; x: number; y: number } | null = null;
    const contacts = new Set<number>();
    // A dropped request must tell its owner, or the owner's "already scheduled" flag stays set and every later request is ignored.
    const scheduled = new Map<() => void, (() => void) | undefined>();
    const dropScheduled = () => {
        const dropped = [...scheduled.values()];
        scheduled.clear();
        for (const onDrop of dropped) if (onDrop) safe(onDrop);
    };
    const attachmentListeners = new Set<(attached: boolean) => void>();
    const current = () => !disposed && options.visible() && options.current(token);
    const report = (error: unknown) => { try { options.onError(error); } catch { /* reporting cannot block cleanup */ } };
    const safe = (fn: () => void) => { try { fn(); } catch (error) { report(error); } };
    const notifyAttachment = () => { for (const listener of [...attachmentListeners]) safe(() => listener(attached !== null)); };
    const wet = createBoardWetLayer({ token, palette: () => options.engine.getSnapshot().palette,
        readyFrame: () => options.engine.readyPaintFrame(), current, boardDrawnInk: () => options.engine.boardDrawnInk(),
        exists: identity => options.session.doc.rev < identity.nodeRevision || options.session.doc.nodes.has(identity.nodeId as import('../model/ids').NodeId),
        invalidate: options.invalidate, onError: report, gpuRoutes: { createInkRoutes, inkRouteFor, withClips } });
    options.engine.setInteractionLayers(wet.layers);
    const mappings = new MappingHistory(undefined, () => options.framePresented?.() ?? true);
    // A press, a key or a released edit waiting on landing work (`attach.ts` `waitingChanged`), shown once it has lasted a moment.
    let busy = false, busyShown = false, busyTimer: ReturnType<typeof setTimeout> | undefined;
    const syncWaiting = () => {
        const surface = binding?.surface;
        if (!surface) return;
        // Never over another inline cursor (the zoom cursor); only our own `progress` is cleared.
        if ((attached && !mappings.ready()) || busyShown) { if (!surface.style.cursor) surface.style.cursor = 'progress'; }
        else if (surface.style.cursor === 'progress') surface.style.cursor = '';
    };
    const setBusy = (value: boolean) => {
        if (busy === value) return;
        busy = value;
        clearTimeout(busyTimer); busyTimer = undefined;
        if (value) busyTimer = setTimeout(() => { busyTimer = undefined; if (busy && !disposed) { busyShown = true; syncWaiting(); } }, BUSY_CURSOR_DELAY_MS);
        else if (busyShown) { busyShown = false; syncWaiting(); }
    };
    const interaction: ViewerInteractionPorts = {
        finishGesture: () => { if (flush) safe(flush); },
        finishComposition: () => safe(() => options.overlays?.finishComposition()),
        captureText: () => options.overlays?.captureText?.(),
        restoreText: value => options.overlays?.restoreText?.(value),
        beforeHistoryReplay: (step, direction) => options.overlays?.beforeHistoryReplay?.(step, direction) ?? true,
        presented: (revision, actual, frame, context) => {
            wet.presented(revision, actual, frame);
            if (options.presented) safe(() => options.presented?.(revision, actual, frame, context));
        },
        liveNodeIds: () => wet.liveNodeIds(),
        liveDraws: (nodeId, band, view, canvas) => wet.drawsLive(nodeId, band, view, canvas),
        paletteChanged: () => wet.invalidate(),
        sensitiveNodeIds: () => options.overlays?.sensitiveNodeIds?.() ?? NO_SENSITIVE_IDS,
        pointerDown: () => contacts.size > 0,
    };
    const stopInteraction = options.engine.bindInteractions(interaction);
    const stopAttachment = () => {
        const stop = attached; attached = null; pointerClient = null;
        if (stop) { safe(stop); notifyAttachment(); safe(() => options.released?.()); }
        contacts.clear(); flush = null; setBusy(false); syncWaiting();
    };
    const clientToSurface = (x: number, y: number): Point => {
        if (!binding) throw new Error('Input surface is not attached');
        const box = binding.surface.getBoundingClientRect(), viewport = options.viewport();
        if (box.width <= 0 || box.height <= 0 || viewport.width <= 0 || viewport.height <= 0) throw new RangeError('Input surface has no viewport');
        return presentedMapping(performance.now(), box, viewport, options.camera.camera).clientToSurface(x, y);
    };
    const sampleToSurface = (sample: RealSample): Point => {
        if (sample.source === 'keyboard') return worldToSurface(sample, options.camera.camera);
        if (typeof sample.surfaceX === 'number' && typeof sample.surfaceY === 'number'
            && Number.isFinite(sample.surfaceX) && Number.isFinite(sample.surfaceY)) return { x: sample.surfaceX, y: sample.surfaceY };
        const client = mappings.unmap(sample.time, sample);
        return mappings.surface(sample.time, client.x, client.y);
    };
    const connect = () => {
        if (!binding || attached || !enabled || !current()) return;
        const { surface, overlay } = binding;
        const services: BoardInputServices = { ...options.services(surface, overlay, wet, { mappings, sampleToSurface, clientToSurface, schedule }),
            waitingChanged: value => setBusy(value) };
        const view: BoardInputView = {
            surface, camera: options.camera, wet, token: inputToken, mappings, a11y: options.a11y, paged: options.paged,
            ...(options.wheelPace ? { wheelPace: options.wheelPace } : {}), requestFrame: options.invalidate,
            visible: () => enabled && current(), current: value => value.vaultEpoch === inputToken.vaultEpoch && value.tabId === inputToken.tabId
                && value.sessionGeneration === inputToken.sessionGeneration && value.viewGeneration === inputToken.viewGeneration && current(),
            bindFlush(callback) { flush = callback; return () => { if (flush === callback) flush = null; }; },
            sampleToSurface, clientToSurface,
        };
        const rememberPointer = (event: PointerEvent) => {
            if (!enabled || !current() || !event.isPrimary || !Number.isFinite(event.clientX) || !Number.isFinite(event.clientY)) return;
            pointerClient = { id: event.pointerId, kind: event.pointerType, x: event.clientX, y: event.clientY };
        };
        const leave = (event: PointerEvent) => { if (pointerClient?.id === event.pointerId) pointerClient = null; };
        const down = (event: PointerEvent) => { rememberPointer(event); if (enabled && current()) contacts.add(event.pointerId); };
        const end = (event: PointerEvent) => {
            if (pointerClient?.id === event.pointerId && (pointerClient.kind === 'touch' || event.type === 'pointercancel')) pointerClient = null;
            contacts.delete(event.pointerId);
        };
        surface.addEventListener('pointermove', rememberPointer); surface.addEventListener('pointerenter', rememberPointer);
        surface.addEventListener('pointerleave', leave);
        surface.addEventListener('pointerdown', down); surface.addEventListener('pointerup', end);
        surface.addEventListener('pointercancel', end); surface.addEventListener('lostpointercapture', end);
        const removeListeners = () => {
            surface.removeEventListener('pointermove', rememberPointer); surface.removeEventListener('pointerenter', rememberPointer);
            surface.removeEventListener('pointerleave', leave);
            surface.removeEventListener('pointerdown', down); surface.removeEventListener('pointerup', end);
            surface.removeEventListener('pointercancel', end); surface.removeEventListener('lostpointercapture', end);
            pointerClient = null;
        };
        let detach: () => void;
        try { detach = attachBoardInput(view, options.session, services, options.mode); }
        catch (error) { removeListeners(); throw error; }
        attached = () => { try { detach(); } finally { removeListeners(); } };
        syncWaiting();
        notifyAttachment();
    };
    const attachInput = (surface: HTMLElement, overlay: HTMLElement): (() => void) => {
        if (disposed) throw new Error('Input host disposed');
        stopAttachment(); binding = { surface, overlay }; safe(connect);
        let removed = false;
        return () => { if (removed) return; removed = true; if (binding?.surface === surface && binding.overlay === overlay) { stopAttachment(); binding = null; } };
    };
    const schedule = (callback: () => void, onDrop?: () => void): (() => void) => {
        if (disposed) return () => {};
        scheduled.set(callback, onDrop); options.invalidate();
        return () => { scheduled.delete(callback); };
    };
    return {
        attachInput, mappings, sampleToSurface, clientToSurface, schedule,
        isAttached: () => attached !== null && !disposed,
        pointerSurface(): Point | null {
            if (!current() || !enabled || !attached || !binding || !pointerClient) return null;
            const rect = binding.surface.getBoundingClientRect(), viewport = options.viewport();
            if (rect.width <= 0 || rect.height <= 0 || viewport.width <= 0 || viewport.height <= 0) return null;
            const point = clientToSurface(pointerClient.x, pointerClient.y);
            return point.x >= 0 && point.y >= 0 && point.x <= viewport.width && point.y <= viewport.height ? point : null;
        },
        subscribeAttachment(listener: (attached: boolean) => void) {
            if (disposed) return () => {};
            attachmentListeners.add(listener);
            return () => { attachmentListeners.delete(listener); };
        },
        layers: wet.layers,
        consumeInput(timestamp: number) {
            if (!current() || !enabled) { stopAttachment(); dropScheduled(); return; }
            safe(connect); safe(() => wet.consumeInput(timestamp));
            const ready = [...scheduled.keys()]; scheduled.clear();
            for (const callback of ready) safe(callback);
        },
        isInteracting() { return current() && (contacts.size > 0 || options.session.isGestureActive || !!options.wheelPace?.()?.owed()); },
        setInputEnabled(value: boolean) { if (disposed || enabled === value) return; enabled = value; if (!value) { stopAttachment(); dropScheduled(); } else safe(connect); },
        // A hidden view also lets go of a paced wheel scroll: no frame pays it while hidden, so it said "interacting" for as long as
        // the board stayed hidden (the governor's quality recovery waits for no gesture) and scrolled on by itself once shown again.
        cancelViewWork(_reason: string) { stopAttachment(); dropScheduled(); presented = null; options.wheelPace?.()?.stop(); },
        writeOverlays(frame: ScheduledFrame) {
            if (!binding || !current() || !presented || presented.frameId !== frame.frameId || !sameToken(frame.token, token)) return;
            safe(() => {
                const rect = binding!.surface.getBoundingClientRect(), viewport = frame.view.viewport, camera = { ...frame.view.camera };
                if (rect.width > 0 && rect.height > 0 && viewport.width > 0 && viewport.height > 0) {
                    mappings.present(presentedMapping(presentedAt, rect, viewport, camera));
                }
                syncWaiting();
                options.overlays?.write(frame, binding!.overlay);
            });
        },
        onPresentation(value: PlatformPresentation | null) {
            presented = value && current() && sameToken(value.token, token) ? value : null;
            if (presented) presentedAt = performance.now();
        },
        dispose() {
            if (disposed) return;
            stopAttachment(); attachmentListeners.clear(); dropScheduled(); disposed = true; binding = null; presented = null;
            safe(stopInteraction); safe(() => options.engine.setInteractionLayers(null)); safe(() => wet.dispose()); safe(() => options.overlays?.dispose?.());
        },
    };
}
