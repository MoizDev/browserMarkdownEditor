import type { Op } from '../change/ops';
import { prepareNotebookTransform } from './notebookTranslation';
import { prepareConnectorControl, type ConnectorControl, type ConnectorControlPreview } from '../geom/connectorControls';
import type { BoardRuntime } from '../host/runtime';
import type { NodeId } from '../model/ids';
import { CLICK_SLOP_CSS, droppedCause, type CancelReason, type DroppedCause, type FinishReason, type GestureOwner, type Modifiers, type RealSample } from './tool';
import { LAND_ATTEMPTS, takeLanding, type ReleasedLandingHost } from './landing';
import { isCancellation } from '../../platform/workers/envelope';

export const LABEL_CENTRE_SNAP_PX = 10;
const HANDLE_CENTRE_SNAP_PX = 16, HANDLE_MID_SNAP_PX = 10;

export interface ConnectorControlGestureOptions extends ReleasedLandingHost {
    readonly runtime: BoardRuntime;
    readonly zoom?: () => number;
    readonly id: NodeId;
    readonly editText?: (id: NodeId) => void | Promise<void>;
    readonly clickEdits?: boolean;
    readonly control: ConnectorControl;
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

export function connectorControlGesture(first: RealSample, _modifiers: Modifiers, options: ConnectorControlGestureOptions): GestureOwner {
    const { runtime } = options, session = runtime.session, doc = session.doc, owner = session.owner, selection = runtime.selection.getSnapshot();
    const pointerIds = new Set([first.pointerId]);
    let release = options.hold(), landed: (() => void) | undefined, revision = doc.rev, attempts = 0;
    let sample = first, sequence = 0, ended = false, cleaned = false, moved = false, shown = false;
    let controller: AbortController | undefined, preview: ConnectorControlPreview | undefined, unregister: (() => void) | undefined;
    // `attachView` clears the preview on every revision change, so a handle held at rest would show the arrow as it was until the
    // pointer next moved: the hold previews again as the board changes.
    const stopChanged = session.subscribe(() => {
        if (ended || cleaned || doc.rev === revision) return;
        if (options.current()) void render(false);
    });
    const cleanup = () => {
        if (cleaned) return; cleaned = true; controller?.abort();
        try { stopChanged(); } finally {
            try { preview?.release(); } finally { try { options.clear(); } finally { try { landed?.(); } finally { try { unregister?.(); } finally { release(); } } } }
        }
    };
    // Ends the drag without applying it. `cause` says why when the person did not end it themselves and had seen it under way.
    const cancel = (cause: DroppedCause | null = null) => {
        if (cleaned) return; ended = true; sequence++; cleanup();
        if (cause !== null && shown) { try { options.dropped?.(cause); } catch (error) { options.error(error); } }
    };
    const outrun = (): DroppedCause => options.current() ? 'stale' : 'not-writable';
    try { unregister = options.registerPending(() => cancel(droppedCause('invalidated', options.current()))); } catch (error) { stopChanged(); release(); throw error; }
    // A bend or label drag whose board moved only by revision (a tool chosen on the bar, Q, another pane's edit landing) is
    // prepared again, held or released: each attempt reads the arrow afresh, at the revision it starts on. The hold has no
    // revision fence of its own, so only a change landing while an attempt is being prepared could end it; that was not
    // reproduced (a bend held through Q was kept 2 of 2 before this rule, where an arrow's end and a line's point popped back
    // 2 of 2). It follows the same rule as they do so the three cannot drift. A changed selection or document, or
    // `LAND_ATTEMPTS` attempts in a row outrun, still ends it.
    const refit = (): boolean => !(cleaned || doc.rev === revision || ++attempts >= LAND_ATTEMPTS || !options.current()
        || session.owner !== owner || session.doc !== doc || runtime.selection.getSnapshot() !== selection);
    const render = async (commit: boolean) => {
        const turn = ++sequence, point = { x: sample.x, y: sample.y };
        revision = doc.rev;
        controller?.abort(); controller = new AbortController(); const request = controller;
        preview?.release(); preview = undefined;
        let result: ConnectorControlPreview | undefined;
        try {
            const zoom = options.zoom?.() ?? 1;
            result = await prepareConnectorControl({ runtime, id: options.id, control: options.control,
                point, signal: request.signal, current: () => !cleaned && options.current() && turn === sequence,
                cooperate: options.cooperate, labelSnapWorld: zoom > 0 ? LABEL_CENTRE_SNAP_PX / zoom : undefined,
                handleSnapWorld: zoom > 0 ? { centre: HANDLE_CENTRE_SNAP_PX / zoom, mid: HANDLE_MID_SNAP_PX / zoom } : undefined });
            if (cleaned || request.signal.aborted || turn !== sequence) return;
            if (!options.current()) { cancel('not-writable'); return; }
            if (commit) {
                const notebook = result.ops.length ? await prepareNotebookTransform({ runtime, ids: [options.id], preview: result,
                    signal: request.signal, current: () => !cleaned && options.current() && turn === sequence, cooperate: options.cooperate }) : null;
                try {
                    options.show(notebook?.ops ?? result.ops); shown = true; await options.waitUntilReady(request.signal);
                    if (cleaned || request.signal.aborted || turn !== sequence) return;
                    if (!options.current()) { cancel('not-writable'); return; }
                    options.armCommit();
                    try {
                        if (notebook) { const applied = runtime.session.apply({ origin: 'tool', label: 'Edit connector', ops: notebook.ops }); applied.release(); result.release(); }
                        else result.commit();
                        result = undefined; options.finishCommit();
                    } catch (error) { options.cancelCommit(); throw error; }
                    cleanup();
                } finally { notebook?.release(); }
            } else { preview = result; result = undefined; options.show(preview.ops); if (preview.ops.length) shown = true; attempts = 0; }
        } catch (error) {
            if (!cleaned && !request.signal.aborted && turn === sequence) {
                if (isCancellation(error) && refit()) { void render(commit); return; }
                try { options.error(error); } finally { cancel(isCancellation(error) ? outrun() : null); }
            }
        } finally { result?.release(); }
    };
    void render(false);
    return {
        kind: 'node-edit', pointerIds,
        update(samples) {
            if (ended || cleaned) return;
            if (!options.current()) { cancel('not-writable'); return; }
            for (const next of samples) if (pointerIds.has(next.pointerId)) {
                sample = next;
                if (Math.hypot(next.x - first.x, next.y - first.y) * (options.zoom?.() ?? 1) >= CLICK_SLOP_CSS) moved = true;
            }
            void render(false);
        },
        finish(reason: FinishReason) {
            if (ended || cleaned) return;
            if (reason !== 'up') { cancel(droppedCause(reason, options.current())); return; }
            if (!options.current()) { cancel('not-writable'); return; }
            ended = true;
            if ((options.control === 'label' || options.clickEdits) && !moved && options.editText) { cleanup(); void options.editText(options.id); return; }
            // Released, the drag lands; it is not pending work (a press right after letting go cancelled it, and the bend jumped back).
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
