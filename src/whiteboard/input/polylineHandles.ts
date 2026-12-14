import type { Op } from '../change/ops';
import { prepareNotebookTransform } from './notebookTranslation';
import { preparePolylineControl, type PolylineControlPreview } from '../geom/polylineControls';
import { SNAP_MAX_SPEED, snapBoardBounds, type BoardSnapGuide } from '../geom/runtimeSnap';
import { polylineMatrix } from '../geom/polylinePoints';
import type { Vec2 } from '../geom/path';
import type { BoardDoc } from '../model/doc';
import { PointerPace } from './pointerPace';
import type { BoardRuntime } from '../host/runtime';
import type { NodeId } from '../model/ids';
import { worldPose } from '../change/coordinates';
import { droppedCause, type CancelReason, type DroppedCause, type FinishReason, type GestureOwner, type Modifiers, type RealSample } from './tool';
import { isCancellation } from '../../platform/workers/envelope';
import { LAND_ATTEMPTS, takeLanding, type ReleasedLandingHost } from './landing';

export interface PolylineHandleOptions extends ReleasedLandingHost {
    readonly runtime: BoardRuntime;
    readonly id: NodeId;
    readonly index: number;
    readonly insert?: boolean;
    readonly onFinishUp?: () => void;
    readonly onCommit?: () => void;
    readonly snap?: { readonly zoom: () => number; readonly alwaysSnap: () => boolean; readonly guides: (guides: readonly BoardSnapGuide[]) => void };
    readonly angleSnap?: boolean;
    readonly current: () => boolean;
    readonly hold: () => () => void;
    readonly registerPending: (cancel: () => void) => () => void;
    readonly show: (ops: readonly Op[]) => void;
    readonly waitUntilReady: (signal: AbortSignal) => Promise<void>;
    readonly armCommit: () => void;
    readonly finishCommit: () => void;
    readonly cancelCommit: () => void;
    readonly clear: () => void;
    readonly error: (error: unknown) => void;
    readonly cooperate?: () => Promise<void>;
}

function angleFromNeighbour(runtime: BoardRuntime, id: NodeId, index: number, point: Readonly<{ x: number; y: number }>): { x: number; y: number } | null {
    const doc = runtime.session.doc, node = doc.nodes.get(id);
    if (!node || node.kind !== 'polyline') return null;
    const neighbour = index > 0 ? index - 1 : index + 1, local = node.points[neighbour];
    if (!local) return null;
    const pose = worldPose(doc, id), c = Math.cos(pose.rotation), s = Math.sin(pose.rotation);
    const anchor = { x: pose.x + c * local.x - s * local.y, y: pose.y + s * local.x + c * local.y };
    const dx = point.x - anchor.x, dy = point.y - anchor.y, length = Math.hypot(dx, dy);
    if (!(length > 0)) return null;
    const step = Math.PI / 12, angle = Math.round(Math.atan2(dy, dx) / step) * step;
    return { x: anchor.x + length * Math.cos(angle), y: anchor.y + length * Math.sin(angle) };
}

export function polylineHandleGesture(first: RealSample, modifiers: Modifiers, options: PolylineHandleOptions): GestureOwner {
    const { runtime } = options, session = runtime.session, doc = session.doc, owner = session.owner;
    const selection = runtime.selection.getSnapshot(), pointerIds = new Set([first.pointerId]);
    let release = options.hold(), revision = doc.rev, landed: (() => void) | undefined, attempts = 0;
    let sample = first, keys = modifiers, sequence = 0, ended = false, cleaned = false, shown = false;
    const pace = new PointerPace(first);
    const current = () => !cleaned && options.current() && session.owner === owner && session.doc === doc
        && doc.rev === revision && runtime.selection.getSnapshot() === selection;
    let controller: AbortController | undefined, preview: PolylineControlPreview | undefined, unregister: (() => void) | undefined;
    // `attachView` clears the preview on every revision change, so a point held at rest would show its old place until the
    // pointer next moved: the hold previews again as the board changes.
    const stopChanged = session.subscribe(() => {
        if (ended || cleaned || current()) return;
        if (refit()) void render(false); else cancel(outrun());
    });
    const cleanup = () => {
        if (cleaned) return; cleaned = true; controller?.abort();
        try { stopChanged(); } finally {
            try { preview?.release(); } finally {
                try { options.snap?.guides([]); } finally { try { options.clear(); } finally { try { landed?.(); } finally { try { unregister?.(); } finally { release(); } } } }
            }
        }
    };
    // Ends the drag without applying it. `cause` says why when the person did not end it themselves and had seen it under way.
    const cancel = (cause: DroppedCause | null = null) => {
        if (cleaned) return; ended = true; sequence++; cleanup();
        if (cause !== null && shown) { try { options.dropped?.(cause); } catch (error) { options.error(error); } }
    };
    const outrun = (): DroppedCause => options.current() ? 'stale' : 'not-writable';
    try { unregister = options.registerPending(() => cancel(droppedCause('invalidated', options.current()))); } catch (error) { stopChanged(); release(); throw error; }
    // A point whose board moved only by revision (a tool chosen on the bar, Q, another pane's edit landing) is pinned to the board
    // as it is and goes on, held or released: every attempt reads the line afresh. Taken as the end of the drag during the hold
    // (measured: a line's point held while Q wrote `view.toolLock` popped back with no sign 2 of 2 on WebGL2 and 2 of 2 on canvas2d),
    // anything that changed the board mid-drag undid it. A changed selection or document, or `LAND_ATTEMPTS` in a row, still ends it.
    const refit = (): boolean => {
        if (cleaned || doc.rev === revision || ++attempts >= LAND_ATTEMPTS || !options.current()
            || session.owner !== owner || session.doc !== doc || runtime.selection.getSnapshot() !== selection) return false;
        revision = doc.rev; return true;
    };
    const render = async (commit: boolean) => {
        const turn = ++sequence, raw = { x: sample.x, y: sample.y }, detach = keys.accel;
        controller?.abort(); controller = new AbortController(); const request = controller;
        preview?.release(); preview = undefined;
        let result: PolylineControlPreview | undefined;
        try {
            let point = raw, guides: readonly BoardSnapGuide[] = [];
            const active = () => current() && !request.signal.aborted && turn === sequence;
            const objects = !!options.snap && options.snap.alwaysSnap() !== detach && pace.speed() < SNAP_MAX_SPEED, grid = !!options.snap && !detach;
            if (options.snap && (objects || grid)) {
                const snapped = await snapBoardBounds({ runtime, bounds: { x: raw.x, y: raw.y, width: 0, height: 0 }, selected: [options.id],
                    zoom: options.snap.zoom(), current: active, signal: request.signal, cooperate: options.cooperate,
                    objects, grid, gaps: false, points: true, outline: true, ownPoints: otherVertices(doc, options.id, options.index) });
                if (!active()) throw new DOMException('Polyline snap became stale', 'AbortError');
                // A snapped axis lands on its target itself: raw + delta can miss it by an ulp.
                point = { x: snapped.landed?.x ?? raw.x + snapped.delta.x, y: snapped.landed?.y ?? raw.y + snapped.delta.y }; guides = snapped.guides;
            }
            if (keys.shift && options.angleSnap !== false) {
                const angled = angleFromNeighbour(runtime, options.id, options.index, point);
                if (angled) { point = angled; guides = []; }
            }
            result = await preparePolylineControl({ runtime, id: options.id,
                action: options.insert ? { kind: 'insert', index: options.index, point }
                    : { kind: 'move', index: options.index, point, detach }, signal: request.signal,
                current: active, cooperate: options.cooperate });
            if (cleaned || request.signal.aborted || turn !== sequence) return;
            if (!current()) { if (refit()) void render(commit); else cancel(outrun()); return; }
            options.snap?.guides(guides);
            if (commit) {
                const notebook = result.ops.length ? await prepareNotebookTransform({ runtime, ids: [options.id], preview: result,
                    signal: request.signal, current: active, cooperate: options.cooperate }) : null;
                try {
                    options.show(notebook?.ops ?? result.ops); shown = true; await options.waitUntilReady(request.signal);
                    if (cleaned || request.signal.aborted || turn !== sequence) return;
                    if (!current()) { if (refit()) void render(commit); else cancel(outrun()); return; }
                    options.armCommit();
                    try {
                        if (notebook) { const applied = runtime.session.apply({ origin: 'tool', label: 'Edit polyline', ops: notebook.ops }); applied.release(); result.release(); }
                        else result.commit();
                        result = undefined; options.finishCommit(); options.onCommit?.();
                    } catch (error) { options.cancelCommit(); throw error; }
                    cleanup();
                } finally { notebook?.release(); }
            } else { preview = result; result = undefined; options.show(preview.ops); if (preview.ops.length) shown = true; attempts = 0; }
        } catch (error) {
            if (!cleaned && !request.signal.aborted && turn === sequence) {
                if (isCancellation(error) && refit()) { void render(commit); return; }
                try { if (current() && !isCancellation(error)) options.error(error); } finally { cancel(isCancellation(error) ? outrun() : null); }
            }
        } finally { result?.release(); }
    };
    void render(false);
    return {
        kind: 'node-edit', pointerIds,
        update(samples, next) {
            if (ended || cleaned) return;
            if (!current() && !refit()) { cancel(outrun()); return; }
            keys = next;
            const following = samples.filter(value => pointerIds.has(value.pointerId));
            pace.observe(following);
            for (const value of following) sample = value;
            void render(false);
        },
        finish(reason: FinishReason) {
            if (ended || cleaned) return;
            if (reason !== 'up') { cancel(droppedCause(reason, options.current())); return; }
            if (!current() && !refit()) { cancel(outrun()); return; }
            options.onFinishUp?.(); ended = true;
            // Released, the edit lands; it is not pending work. Kept pending, a press right after letting go cancelled it and the
            // vertex jumped back (as a resize popped back).
            try {
                const taken = takeLanding(options, cancel);
                unregister?.(); unregister = taken.unregister; landed = taken.landed;
                const input = release; release = taken.settle; input();
            } catch (error) { try { if (!isCancellation(error)) options.error(error); } finally { cancel(); } return; }
            void render(true);
        },
        cancel(reason: CancelReason) { cancel(droppedCause(reason, options.current())); },
    };
}

function otherVertices(doc: BoardDoc, id: NodeId, index: number): Vec2[] {
    const node = doc.nodes.get(id);
    if (!node || node.kind !== 'polyline') return [];
    const [a, b, c, d, e, f] = polylineMatrix(doc, id);
    return node.points.flatMap((point, k) => k === index || Math.abs(k - index) === 1 ? [] : [{ x: a * point.x + c * point.y + e, y: b * point.x + d * point.y + f }]);
}
