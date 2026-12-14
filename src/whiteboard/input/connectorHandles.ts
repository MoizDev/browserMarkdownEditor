import { isLocked } from '../change/commands';
import { poseInParent, worldPose, worldToLocal, type ChangeGeometry } from '../change/coordinates';
import type { NodeSetOp, Op } from '../change/ops';
import { prepareNotebookTransform } from './notebookTranslation';
import { acquireBoardGeometryScope, type BoardGeometryScope } from '../commands/geometryScope';
import { boardSnapGrid, nearestBoardGridCoordinate } from '../geom/gridSnap';
import { bindingContainer } from '../geom/connectorParent';
import { bendKeepingCurvature } from '../geom/connectorBend';
import { keyBetween } from '../model/orderKey';
import { isSheetParent } from '../model/doc';
import type { BoardRuntime } from '../host/runtime';
import type { NodeId } from '../model/ids';
import type { Attachment } from '../model/nodes';
import { projectBoardGeometrySets } from '../model/overlayDoc';
import type { AttachmentRequest } from '../viewer/attachments';
import { bindingSegments, elbowHintOf, type BindingSegment, type ElbowHint } from '../viewer/connectorHints';
import { BindingPrecision, PRECISE_HOLD_MS } from './bindingPrecision';
import { droppedCause, type CancelReason, type DroppedCause, type FinishReason, type GestureOwner, type Modifiers, type RealSample } from './tool';
import { LAND_ATTEMPTS, takeLanding, type ReleasedLandingHost } from './landing';
import { isCancellation } from '../../platform/workers/envelope';

export interface ConnectorEndHandleOptions extends ReleasedLandingHost {
    readonly runtime: BoardRuntime;
    readonly id: NodeId;
    readonly terminal: 'start' | 'end';
    readonly current: () => boolean;
    readonly sampleToSurface: (sample: RealSample) => { readonly x: number; readonly y: number };
    readonly resolveAttachment: (point: { x: number; y: number }, signal: AbortSignal, request?: AttachmentRequest) => Promise<Attachment | null>;
    readonly hint?: (target: NodeId | null, elbow?: ElbowHint | null) => void;
    readonly binding?: (segments: readonly BindingSegment[] | null) => void;
    readonly show: (ops: readonly Op[]) => void;
    readonly waitUntilReady: (signal: AbortSignal) => Promise<void>;
    readonly armCommit: () => void;
    readonly finishCommit: () => void;
    readonly cancelCommit: () => void;
    readonly clear: () => void;
    readonly hold: () => () => void;
    readonly registerPending: (cancel: () => void) => () => void;
    readonly error: (error: unknown) => void;
    readonly cooperate?: () => Promise<void>;
}

const ANGLE_STEP = Math.PI / 12;

export function connectorEndHandleGesture(first: RealSample, modifiers: Modifiers, options: ConnectorEndHandleOptions): GestureOwner {
    const { runtime } = options, session = runtime.session, doc = session.doc, owner = session.owner;
    let revision = doc.rev, landed: (() => void) | undefined, attempts = 0, pin = 0, shown = false;
    const selection = runtime.selection.getSnapshot(), node = doc.nodes.get(options.id), controller = new AbortController();
    if (!node || node.kind !== 'connector' || isLocked(doc, node) || session.isReadOnly) throw new Error('Connector endpoint is not editable');
    const otherTerminal = options.terminal === 'start' ? 'end' : 'start', otherEnd = node[otherTerminal].attach;
    let sample = first, keys = modifiers, generation = 0, ended = false, cleaned = false;
    let lastSurface = options.sampleToSurface(first), moved = false, lastAt = performance.now(), speed = Number.POSITIVE_INFINITY;
    const downSurface = lastSurface;
    const precision = new BindingPrecision(PRECISE_HOLD_MS, lastAt);
    let request: AbortController | undefined, scope: BoardGeometryScope | undefined, unregister: (() => void) | undefined;
    let font: number | undefined, wake: ReturnType<typeof setTimeout> | undefined;
    const releasing = node[options.terminal].attach !== null;
    let freeBend: number | undefined;
    let release = options.hold();
    const current = () => !controller.signal.aborted && options.current() && session.owner === owner && session.doc === doc && doc.rev === revision
        && !session.isReadOnly && runtime.selection.getSnapshot() === selection && (font === undefined || runtime.render.text.fonts.epoch === font);
    // `attachView` clears the preview on every revision change, so an end held at rest would show its old place until the pointer
    // next moved: the hold previews again as the board changes.
    const stopChanged = session.subscribe(() => {
        if (ended || cleaned || current()) return;
        if (refit()) void render(false); else cancel(outrun());
    });
    const cleanup = () => {
        if (cleaned) return; cleaned = true; clearTimeout(wake); wake = undefined; options.hint?.(null); options.binding?.(null);
        try { stopChanged(); } finally {
            try { options.clear(); } finally { try { scope?.release(); } finally { try { landed?.(); } finally { try { unregister?.(); } finally { release(); } } } }
        }
    };
    // Ends the drag without applying it. `cause` says why when the person did not end it themselves and had seen it under way.
    const cancel = (cause: DroppedCause | null = null) => {
        if (cleaned) return; ended = true; generation++; controller.abort(); request?.abort(); cleanup();
        if (cause !== null && shown) { try { options.dropped?.(cause); } catch (error) { options.error(error); } }
    };
    const outrun = (): DroppedCause => options.current() && !session.isReadOnly ? 'stale' : 'not-writable';
    try { unregister = options.registerPending(() => cancel(droppedCause('invalidated', options.current()))); } catch (error) { stopChanged(); release(); throw error; }
    // Only the latest pin may become the scope: one a newer pin replaced lets go of what it prepared.
    const acquire = () => {
        const mine = ++pin;
        return acquireBoardGeometryScope(runtime, [node.id], { signal: controller.signal, current }).then(prepared => {
            if (controller.signal.aborted || mine !== pin) { prepared.release(); throw new DOMException('Connector handle ended', 'AbortError'); }
            scope = prepared; font = runtime.render.text.fonts.epoch; return prepared;
        });
    };
    let source = acquire();
    // An end whose board moved only by revision or fonts (a tool chosen on the bar, Q, another pane's edit landing) while the arrow
    // itself stayed as it was is pinned to the board as it is and goes on, held or released: the drag is the person's, the pin is
    // only derived from it. Taken as the end of the drag during the hold (measured: an arrow's end held while Q wrote
    // `view.toolLock` popped back with no sign 2 of 2 on WebGL2 and 2 of 2 on canvas2d), anything that changed the board mid-drag undid
    // it. A changed arrow, selection or document, or `LAND_ATTEMPTS` pins in a row outrun, still ends it.
    const refit = (): boolean => {
        const moved = doc.rev !== revision || (font !== undefined && runtime.render.text.fonts.epoch !== font);
        if (!moved || cleaned || controller.signal.aborted || ++attempts >= LAND_ATTEMPTS || !options.current() || session.isReadOnly
            || session.owner !== owner || session.doc !== doc || doc.nodes.get(node.id) !== node || runtime.selection.getSnapshot() !== selection) return false;
        const stale = scope; scope = undefined; font = undefined; revision = doc.rev;
        stale?.release();
        source.catch(() => undefined);
        source = acquire(); return true;
    };
    const render = async (commit: boolean) => {
        const turn = ++generation; request?.abort(); const localRequest = new AbortController(); request = localRequest;
        const point = sample, input = keys, now = performance.now();
        const active = () => current() && !localRequest.signal.aborted && turn === generation;
        const check = () => { localRequest.signal.throwIfAborted(); if (!active()) throw new DOMException('Connector handle became stale', 'AbortError'); };
        let preview: BoardGeometryScope | undefined, final: BoardGeometryScope | undefined;
        try {
            if (!scope) await source;
            check();
            const bindable = !input.accel && !input.control;
            const attachment = bindable ? await options.resolveAttachment(point, localRequest.signal,
                { precise: target => precision.decide(target, now, speed, otherEnd?.target === target && otherEnd.precise),
                    exact: input.alt, route: node.route, input: point.source === 'keyboard' ? 'mouse' : point.source }) : null;
            check();
            if (!attachment) precision.leave(now);
            options.hint?.(attachment?.target ?? null, elbowHintOf(node.route, attachment));
            const duplicate = !!attachment && otherEnd?.target === attachment.target && otherEnd.anchor.x === attachment.anchor.x && otherEnd.anchor.y === attachment.anchor.y;
            const bound = duplicate ? { ...attachment!, precise: true, anchor: { x: attachment!.anchor.x + 0.05 <= 1 ? attachment!.anchor.x + 0.05 : attachment!.anchor.x - 0.05, y: attachment!.anchor.y } } : attachment;
            let target = { x: point.x, y: point.y };
            if (!bound) {
                if (input.shift) {
                    const reference = runtime.render.changeGeometry.resolvedTip(doc, node, otherTerminal);
                    const dx = target.x - reference.x, dy = target.y - reference.y, length = Math.hypot(dx, dy);
                    const angle = Math.round(Math.atan2(dy, dx) / ANGLE_STEP) * ANGLE_STEP;
                    target = { x: reference.x + length * Math.cos(angle), y: reference.y + length * Math.sin(angle) };
                }
                const grid = boardSnapGrid(doc);
                if (grid) {
                    const gx = nearestBoardGridCoordinate(target.x, grid.origin.x, grid.step.x), gy = nearestBoardGridCoordinate(target.y, grid.origin.y, grid.step.y);
                    target = { x: gx.coordinateRepresentable ? gx.coordinate : target.x, y: gy.coordinateRepresentable ? gy.coordinate : target.y };
                }
            }
            const local = worldToLocal(doc, node, target), terminal = options.terminal;
            const ops: NodeSetOp[] = [{ t: 'set', id: node.id, key: terminal, value: { x: local.x, y: local.y, attach: bound ?? null } }];
            if (!bound && releasing && node.route === 'arc') {
                const other = node[otherTerminal], committed = node[terminal];
                freeBend ??= bendKeepingCurvature(node.bend, Math.hypot(committed.x - other.x, committed.y - other.y), Math.hypot(local.x - other.x, local.y - other.y));
                ops.push({ t: 'set', id: node.id, key: 'bend', value: freeBend });
            }
            const candidate = await projectBoardGeometrySets(doc, ops, { signal: localRequest.signal, current: active, cooperate: options.cooperate }); check();
            preview = await acquireBoardGeometryScope(runtime, [node.id], { doc: candidate, signal: localRequest.signal, current: active, cooperate: options.cooperate }); check();
            const live = candidate.nodes.get(node.id);
            if (live?.kind === 'connector') {
                const prepared = await runtime.render.prepareForPick(live, localRequest.signal, candidate).catch(() => null); check();
                if (prepared?.connector) options.binding?.(bindingSegments(live, prepared.connector));
            }
            const bounds = preview.logicalBounds(node.id), pose = worldPose(candidate, node.id);
            const geometry: ChangeGeometry = { resolvedTip: (d, connector, side) => runtime.render.changeGeometry.resolvedTip(d, connector, side),
                worldBoundsCenter: () => ({ x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 }) };
            const startAttach = terminal === 'start' ? bound : otherEnd, endAttach = terminal === 'end' ? bound : otherEnd;
            const container = bindingContainer(doc, startAttach, endAttach);
            const holder = container !== null && !isSheetParent(doc, container) ? doc.nodes.get(container as NodeId) : undefined;
            const reparent = container !== null && container !== node.parent && (isSheetParent(doc, container) || (!!holder && !isLocked(doc, holder)));
            const parent = reparent ? container : node.parent;
            const placement = poseInParent(doc, node, parent, pose, geometry);
            if (reparent) {
                ops.push({ t: 'set', id: node.id, key: 'parent', value: parent });
                ops.push({ t: 'set', id: node.id, key: 'order', value: keyBetween((doc.children.get(parent) ?? []).at(-1)?.order ?? null, null) });
            }
            if (placement.page !== node.page) ops.push({ t: 'set', id: node.id, key: 'page', value: placement.page });
            if (placement.x !== node.x) ops.push({ t: 'set', id: node.id, key: 'x', value: placement.x });
            if (placement.y !== node.y) ops.push({ t: 'set', id: node.id, key: 'y', value: placement.y });
            const finalDoc = await projectBoardGeometrySets(doc, ops, { signal: localRequest.signal, current: active, cooperate: options.cooperate }); check();
            final = await acquireBoardGeometryScope(runtime, [node.id], { doc: finalDoc, signal: localRequest.signal, current: active, cooperate: options.cooperate }); check();
            const wait = commit ? null : precision.wakeIn(now);
            if (wait !== null) {
                clearTimeout(wake);
                wake = setTimeout(() => { wake = undefined; if (!ended && !cleaned && current()) void render(false); }, wait);
            }
            if (commit) {
                const notebook = await prepareNotebookTransform({ runtime, ids: [node.id], preview: { doc: finalDoc, ops },
                    signal: localRequest.signal, current: active, cooperate: options.cooperate });
                try {
                    const finalOps = notebook?.ops ?? ops;
                    options.show(finalOps); shown = true; await options.waitUntilReady(localRequest.signal); check();
                    options.armCommit();
                    try { const applied = session.apply({ origin: 'tool', label: 'Move connector endpoint', ops: finalOps }); applied.release(); options.finishCommit(); }
                    catch (error) { options.cancelCommit(); throw error; }
                    ended = true; controller.abort(); cleanup();
                } finally { notebook?.release(); }
            } else { options.show(ops); shown = true; attempts = 0; }
        } catch (error) {
            if (!cleaned && !localRequest.signal.aborted && turn === generation) {
                if (isCancellation(error) && commit === ended && refit()) { void render(commit); return; }
                try { if (current()) options.error(error); } finally { cancel(isCancellation(error) ? outrun() : null); }
            }
        } finally { try { final?.release(); } finally { preview?.release(); } }
    };
    void render(false);
    return {
        kind: 'node-edit', pointerIds: new Set([first.pointerId]),
        update(samples, next) {
            if (ended) return;
            if (!current() && !refit()) { cancel(outrun()); return; }
            keys = next;
            const before = lastSurface;
            for (const value of samples) if (value.pointerId === first.pointerId) {
                const surface = options.sampleToSurface(value);
                if (Math.hypot(surface.x - downSurface.x, surface.y - downSurface.y) >= 4) moved = true;
                lastSurface = surface; sample = value;
            }
            if (lastSurface.x !== before.x || lastSurface.y !== before.y) {
                const at = performance.now();
                speed = Math.hypot(lastSurface.x - before.x, lastSurface.y - before.y) / Math.max(1, at - lastAt); lastAt = at;
            }
            void render(false);
        },
        finish(reason: FinishReason) {
            if (ended) return;
            if (reason !== 'up') { cancel(droppedCause(reason, options.current())); return; }
            if (!moved) { cancel(); return; }
            if (!current() && !refit()) { cancel(outrun()); return; }
            ended = true;
            // Released, the end lands; it is not pending work (a press right after letting go cancelled it, and the end jumped back).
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
