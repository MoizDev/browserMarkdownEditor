import { auditCount, auditTimed } from '../../platform/render/renderAudit';
import { cameraChanged, forgetCamera } from './cameraCache';
import { inverse } from '../geom/affine';
import { commonResizeRotation } from '../geom/transforms';
import { worldPose } from '../change/coordinates';
import { worldToSurface, type CameraController } from '../../platform/render/camera';
import type { ScheduledFrame } from '../../platform/render/scheduler';
import type { RenderToken } from '../../platform/render/types';
import type { Camera, ViewState } from '../../platform/types';
import type { Op } from '../change/ops';
import type { HistoryController } from '../change/historyTypes';
import { planDelete } from '../commands/delete';
import { ApplyRefused } from '../change/errors';
import { acquireBoardGeometryScope } from '../commands/geometryScope';
import { flipBoardLeaves } from '../commands/flipLeaves';
import { stretchBoardLeaves } from '../commands/stretchLeaves';
import type { StickyDirection } from '../commands/stickyNeighbour';
import { isLocked } from '../change/commands';
import type { BoardSnapGuide } from '../geom/runtimeSnap';
import { BOARD_GRID_STEP, boardSnapGrid } from '../geom/gridSnap';
import { createBoardTranslationPlan } from '../geom/runtimeTranslation';
import { createBoardRotationPlan } from '../geom/runtimeTransforms';
import { rotationCentre } from '../geom/rotationCentre';
import { selectedRootsAsync } from '../geom/selectedRootsAsync';
import { createBoardLeafResizePlan } from '../geom/runtimeLeafPlan';
import type { Vec2 } from '../geom/path';
import type { BoardRuntime } from '../host/runtime';
import type { EraserContext } from '../input/basicTools';
import type { SweptSelectionCursor, SweepPoint, SweepQueueServices } from '../input/sweepQueue';
import type { NodeId } from '../model/ids';
import { CLICK_SLOP_CSS, sampleSurface, type DroppedCause, type GestureOwner, type InputToken, type Modifiers, type RealSample } from '../input/tool';
import { leafResizeHandleGesture, rotationHandleGesture, translationHandleGesture } from '../input/transformGestures';
import { prepareFrameDrop } from '../input/frameDrop';
import { fitFrameAtBorder } from './frameBorderFit';
import { prepareNotebookTransform, prepareNotebookTranslation } from '../input/notebookTranslation';
import { createBoardCameraCommands } from './cameraCommands';
import { createSelectionCommandDriver } from './selectionCommands';
import { createStyleShortcuts } from './styleShortcuts';
import { createBackToContent } from './backToContent';
import { createKeyboardContext, type KeyboardContextRequest } from './keyboardContext';
import type { createBoardRenderServices } from '../render/services';
import type { PressHit, SelectRegion, SelectToolContext } from '../tools/select';
import { boardSelectTool, type BoardSelectGestureContext } from '../input/selectGesture';
import { enterGroupAtPoint, leaveGroupAtPoint } from '../input/groupFocus';
import type { createBoardPointQuery } from './pointQuery';
import type { createBoardRegionQuery } from './regionQuery';
import { createBoardAttachmentResolver } from './attachments';
import { createShapeHandles } from './shapeHandles';
import { createConnectorHints } from './connectorHints';
import { createStickyHandles } from './stickyHandles';
import { createCardControls, type BoardCardActions } from './cardControls';
import { createSelectionHandles, frameLeafRotations } from './selectionHandles';
import { createBoardSelectionNavigation } from './selectionNavigation';
import type { BoardPreview } from './preview';
import { isCancellation } from '../../platform/workers/envelope';
import { yieldToHost } from '../../platform/yieldToHost';
import { LAND_ATTEMPTS, type LandingEdit } from '../input/landing';

export interface BoardSelectServicesOptions {
    readonly runtime: BoardRuntime;
    readonly render: Pick<ReturnType<typeof createBoardRenderServices>, 'prepareChangeGeometry' | 'pinChangeGeometry' | 'changeGeometry'>;
    readonly camera: () => ViewState;
    readonly cameraController: CameraController;
    readonly motion: { glideTo(target: Camera, durationMs: number): void; cancel(): void };
    readonly surface: HTMLElement;
    readonly inputToken: InputToken;
    readonly cameraChanged: () => void;
    readonly sampleToSurface: (sample: RealSample) => Vec2;
    readonly point: Pick<ReturnType<typeof createBoardPointQuery>, 'hit' | 'press' | 'hitTarget' | 'hitLocked'>;
    readonly region: Pick<ReturnType<typeof createBoardRegionQuery>, 'region'>;
    readonly preview: Pick<BoardPreview, 'showOps' | 'waitUntilReady' | 'waitUntilIdle' | 'armCommit' | 'finishCommit' | 'cancelCommit' | 'committing' | 'advance' | 'withdraw' | 'clear'>;
    readonly overlay: HTMLElement;
    readonly token: RenderToken;
    current(token: RenderToken): boolean;
    canMutateView(): boolean;
    readonly inputFrames: { schedule(callback: () => void, onDrop?: () => void): () => void };
    readonly editSticky: (id: NodeId) => void | Promise<void>;
    readonly editTextAt?: (id: NodeId, point: Vec2, pointerId: number, clicks: number) => void | Promise<void>;
    readonly cards?: BoardCardActions | null;
    readonly alwaysSnap?: () => boolean;
    readonly wrapMode?: () => boolean;
    readonly cropFromHandle?: (id: NodeId, edge: { readonly dx: -1 | 0 | 1; readonly dy: -1 | 0 | 1 }, pointer: { readonly pointerId: number; readonly x: number; readonly y: number }) => boolean;
    onError(error: unknown): void;
    onKeptLocked?(ids: readonly NodeId[]): void;
    /** A gesture the person did not end was not applied: the sentence to show them. */
    onDropped?(message: string): void;
    toggleWhiteboardTheme?(): void;
    openKeyboardContextMenu?(request: KeyboardContextRequest): void;
}
const IDENTITY = [1, 0, 0, 1, 0, 0] as const;
const FRAME_BORDER_CSS = 6;
const DROPPED_WHY: Readonly<Record<Exclude<DroppedCause, 'interrupted'>, string>> = {
    stale: 'the board kept changing while you made it.',
    'not-writable': 'this board cannot be edited right now.',
    pointer: 'the pointer was interrupted.',
};
export function createBoardSelectServices(options: BoardSelectServicesOptions) {
    const { runtime, render } = options, session = runtime.session, doc = session.doc;
    const token = Object.freeze({ ...options.token });
    const pending = new Set<() => void>(), controllers = new Set<AbortController>();
    let disposed = false, regionPreview: SelectRegion | null = null, previewIds = new Set<NodeId>();
    let svg: SVGSVGElement | null = null, shape: SVGElement | null = null, guideSvg: SVGSVGElement | null = null, scheduled: (() => void) | null = null;
    let scribbleSource: readonly Vec2[] | null = null, scribbleCount = 0;
    const scribbleCamera = new Float64Array(3).fill(Number.NaN);
    let scribbleTail: SVGPolylineElement | null = null, scribblePoints: string[] = [];
    let guides: readonly BoardSnapGuide[] = [];
    let nudgeTail: Promise<void> = Promise.resolve();
    // Aborted on dispose: what waits for this view's handles (`landed`) lets go with it.
    const lifetime = new AbortController();
    const current = () => !disposed && options.current(token);
    const mutable = () => current() && options.canMutateView() && !session.isReadOnly;
    // A refused document command is consumed, not declined: a declined key falls through to the host's global route, which can promote a document change.
    const viewRefused = () => current() && !mutable();
    const report = (error: unknown) => { try { options.onError(error); } catch { /* Preserve the original operation failure. */ } };
    const requestFrame = () => {
        if (disposed || scheduled) return;
        // Both paths clear the flag: a request the input host drops (disable, cancel) would otherwise swallow every later one.
        const clear = () => { scheduled = null; };
        scheduled = options.inputFrames.schedule(clear, clear);
    };
    const registerPending = (cancel: () => void) => {
        if (!mutable()) throw new DOMException('Board input is no longer current', 'AbortError');
        pending.add(cancel); return () => { pending.delete(cancel); };
    };
    // A sweep's queries belong to the erase or lasso that made them, which cancels them itself. They were aborted here too,
    // so the next press killed a released erase's last query and the erase was lost (the drag looked done, nothing changed).
    const cancelPending = () => {
        navigation.cancel();
        const work = [...pending], had = work.length > 0;
        pending.clear(); for (const cancel of work) { try { cancel(); } catch (error) { report(error); } }
        return had;
    };
    const settling = new Map<(undo: boolean) => boolean | void, boolean>();
    const settledWaiters = new Set<{ readonly work: Set<(undo: boolean) => boolean | void>; readonly wake: () => void }>();
    const registerSettling = (cancel: (undo: boolean) => boolean | void, undoable: boolean) => {
        if (!mutable()) throw new DOMException('Board input is no longer current', 'AbortError');
        settling.set(cancel, undoable);
        return () => {
            if (!settling.delete(cancel)) return;
            for (const waiter of [...settledWaiters]) {
                if (!waiter.work.delete(cancel) || waiter.work.size) continue;
                settledWaiters.delete(waiter); waiter.wake();
            }
        };
    };
    // The settling entries of released edits (`landEdit`): the view's end does not cancel them (a tab switch unmounts the board;
    // they land on the session).
    const releasedCancels = new Set<(undo: boolean) => boolean | void>();
    // Released work still landing: a move, resize or turn let go (`AsyncTransformGesture`), an arrow or line handle drag, a creation
    // (`landingEdits`), and every released document edit (`releasedEdits`). A press made meanwhile is queued behind them
    // (`editLanding`, read by `attach.ts`'s pointer router) and replayed on the landed board.
    const landingEdits = new Set<object>(), releasedEdits = new Set<object>(), toolMarks = new Set<object>();
    // The highest revision a landing ended at: a replayed press waits for the handles measured at it (`selectionShown`).
    let landedRevision = -1;
    const landingListeners = new Set<() => void>();
    const landingChanged = () => { for (const listener of [...landingListeners]) { try { listener(); } catch (error) { report(error); } } };
    // A mark lasts until its change is applied AND the selection's handles are shown at that revision (notices arrive on the next
    // frame): a press in between found the old box (a quick corner re-grab moved the picture instead). It no longer waits for the
    // commit to be presented: on a 4,000-stroke board that held a queued click 0.3-17 s after the change was already applied.
    const endLanding = (mark: object, revision: number) => {
        landedRevision = Math.max(landedRevision, revision);
        void handlesShown(lifetime.signal, revision).then(() => {
            const ended = landingEdits.delete(mark) || releasedEdits.delete(mark);
            toolMarks.delete(mark);
            if (ended) landingChanged();
        });
    };
    // The selection's box and, for one line or arrow, its point and end handles: what a replayed press or key hit-tests.
    const handlesShown = (signal: AbortSignal, revision: number): Promise<void> =>
        Promise.all([selectionHandles.ready(signal, revision), shapeHandles.ready(signal, revision)]).then(() => {});
    const markLanding = (markOptions?: { readonly completesTool?: boolean }) => {
        const mark = {}; landingEdits.add(mark);
        if (markOptions?.completesTool) toolMarks.add(mark);
        landingChanged();
        let done = false;
        return () => { if (done) return; done = true; endLanding(mark, session.doc.rev); };
    };
    const editLanding = () => landingEdits.size > 0 || releasedEdits.size > 0;
    /** A creation still landing that will hand the tool back (`completesTool`): a press queued behind it is resolved with the tool as
     * it is once it has landed (Select, or the same tool under the tool lock). */
    const toolLanding = () => toolMarks.size > 0;
    const releasedEditsInFlight = () => releasedEdits.size > 0;
    /** Resolves once nothing lands (`editLanding` is false); woken by the marks' own changes, never polled. */
    const whenLanded = (signal: AbortSignal): Promise<void> => !editLanding() || signal.aborted ? Promise.resolve() : new Promise<void>(resolve => {
        const check = () => {
            if (editLanding() && !signal.aborted) return;
            landingListeners.delete(check); signal.removeEventListener('abort', check); resolve();
        };
        landingListeners.add(check); signal.addEventListener('abort', check, { once: true });
    });
    const onLandingChanged = (listener: () => void) => { landingListeners.add(listener); return () => { landingListeners.delete(listener); }; };
    const transformLanding = { settle: () => session.beginGesture('settling'), registerSettling, landing: markLanding, revision: () => session.doc.rev };
    // A drag the person saw under way and did not end themselves, then not applied, never goes without a trace: three
    // investigations of "the resize pops right back" had nothing to read. Counted for verify runs (`board-input:dropped:…` in the
    // render audit) and, unless the person's own key ended it (`'interrupted'`), said in a notice.
    const dropped = (kind: 'transform' | 'handle' | 'box', cause: DroppedCause) => {
        auditCount('board-input', `dropped:${kind}:${cause}`);
        if (cause === 'interrupted') return;
        try { options.onDropped?.(`${kind === 'box' ? 'That selection was not made' : 'That change was not applied'}: ${DROPPED_WHY[cause]}`); }
        catch (error) { report(error); }
    };
    // What a held move, resize or turn needs on top of landing: to hear the board change under it (it previews again) and to
    // say when it was dropped.
    const transformHost = { ...transformLanding, changed: (listener: () => void) => session.subscribe(listener),
        dropped: (cause: DroppedCause) => dropped('transform', cause) };
    const settled = (): Promise<void> => settling.size
        ? new Promise(wake => { settledWaiters.add({ work: new Set(settling.keys()), wake }); }) : Promise.resolve();
    const cancelSettling = (undo: boolean): boolean => {
        const work = [...settling].filter(([cancel, undoable]) => undo ? undoable : !releasedCancels.has(cancel));
        const chosen = undo ? work.slice(-1) : work;
        let taken = false;
        for (const [cancel] of chosen) { try { if (cancel(undo) !== false) taken = true; } catch (error) { taken = true; report(error); } }
        return taken;
    };
    const setGuides = (value: readonly BoardSnapGuide[]) => { guides = value; requestFrame(); };
    let transformPreview = false, transformOffset: Vec2 | null = null;
    const translationOf = (ops: readonly Op[]): Vec2 | null => {
        let dx = 0, dy = 0;
        for (const op of ops) {
            if (op.t !== 'set' || (op.key !== 'x' && op.key !== 'y') || typeof op.value !== 'number') return null;
            const node = runtime.session.doc.nodes.get(op.id); if (!node) return null;
            if (op.key === 'x') dx = op.value - node.x; else dy = op.value - node.y;
        }
        return ops.length ? { x: dx, y: dy } : null;
    };
    let overlaysFramed = true;
    const followMove = () => {
        const framed = overlaysFramed; overlaysFramed = false;
        if (framed || !current()) return;
        const view = options.camera();
        selectionHandles.writeLive(view, transformPreview ? transformOffset ?? 'hidden' : null);
        shapeHandles.writeLive(view, transformOffset); connectorHints.writeLive(view); stickyHandles.writeLive(view, transformOffset);
        writeGuides(view.camera);
    };
    const showTransform = (ops: readonly Op[], live = false) => { transformPreview = true; transformOffset = translationOf(ops); options.preview.showOps(ops, live); followMove(); requestFrame(); };
    const clearTransform = () => { transformPreview = false; transformOffset = null; options.preview.clear(); followMove(); requestFrame(); };
    const toSurface = (point: Vec2) => worldToSurface(point, options.camera().camera);
    const physicalSurface = (sample: RealSample) => sampleSurface(sample, options.sampleToSurface);
    const attachments = createBoardAttachmentResolver({ runtime, render: runtime.render, point: options.point, camera: options.camera, current: mutable });
    const connectorHints = createConnectorHints({ runtime, overlay: options.overlay, view: options.camera, current: mutable, invalidate: requestFrame });
    const shapeHandles = createShapeHandles({ runtime, overlay: options.overlay, view: options.camera, current: mutable, visible: mutable,
        hint: connectorHints.setTarget, binding: connectorHints.setBinding, editText: options.editSticky,
        sampleToSurface: physicalSurface, alwaysSnap: options.alwaysSnap ?? (() => false), guides: setGuides,
        invalidate: requestFrame, hold: () => session.beginGesture(), registerPending, ...transformLanding, land: run => landEdit(run),
        dropped: cause => dropped('handle', cause),
        show: ops => showTransform(ops), waitUntilReady: options.preview.waitUntilReady, waitUntilIdle: options.preview.waitUntilIdle,
        armCommit: options.preview.armCommit, finishCommit: options.preview.finishCommit, cancelCommit: options.preview.cancelCommit,
        clear: () => clearTransform(), resolveAttachment: (point, signal, request) => attachments.resolve(point, signal, request), error: report });
    const stickyHandles = createStickyHandles({ runtime, overlay: options.overlay, view: options.camera, current: mutable, visible: mutable,
        invalidate: requestFrame, edit: options.editSticky, error: report });
    const cardControls = createCardControls({ runtime, overlay: options.overlay, view: options.camera, current, invalidate: requestFrame,
        sampleToSurface: options.sampleToSurface, actions: options.cards ?? null, error: report });
    const selectionHandles = createSelectionHandles({ runtime, overlay: options.overlay, camera: options.camera, current: mutable, visible: mutable,
        invalidate: requestFrame, error: report });
    const navigation = createBoardSelectionNavigation({ runtime, camera: options.cameraController, surface: options.surface, token,
        inputToken: options.inputToken, current, changed: options.cameraChanged, error: report });
    const check = (signal?: AbortSignal) => {
        signal?.throwIfAborted();
        if (!mutable()) throw new DOMException('Board input is no longer current', 'AbortError');
    };
    // A box's or a scribble's query is asked of the view it was projected through (`at`): its region is in world units, so a camera
    // moving while it runs (a wheel, edge scrolling) cannot make the answer wrong. Checked against the live camera, it went stale.
    // Both ask for what is painted (`painted`), as the eraser does: a shape with no fill is reached by its outline, its marks or
    // its label, or by enclosing it. Counting its empty inside, a box drawn wholly inside nested default rectangles over blank
    // board selected all 3 of them, and the selection's frame then spanned the board and took the next drag as a move.
    const doRegion = async (points: readonly Vec2[], radiusCss: number, signal: AbortSignal) => {
        check(signal); const view = options.camera(), css = points.map(point => worldToSurface(point, view.camera));
        return options.region.region({ kind: 'swept', points: css, radiusCss, localToSurface: IDENTITY }, signal, { at: view, painted: true });
    };
    const beginSweep = (from: SweepPoint, to: SweepPoint, topOnly: boolean, radius: number): SweptSelectionCursor => {
        const controller = new AbortController(), revision = doc.rev;
        controllers.add(controller);
        let result: readonly NodeId[] | null = null, failure: unknown, stopped = false;
        const waiters = new Set<() => void>();
        const wake = () => { for (const callback of [...waiters]) callback(); waiters.clear(); };
        void (async () => {
            const ids = await doRegion([from, to], radius, controller.signal);
            check(controller.signal);
            const selected = topOnly && ids.length ? [ids[ids.length - 1]] : ids;
            await render.prepareChangeGeometry(selected, controller.signal);
            check(controller.signal);
            if (doc.rev !== revision) throw new DOMException('Board changed during sweep', 'AbortError');
            result = selected;
        })().catch(error => { if (!stopped) failure = error; }).finally(() => { controllers.delete(controller); wake(); });
        return {
            step() {
                if (stopped) return { status: 'cancelled', ids: [] };
                if (doc.rev !== revision) return { status: 'stale', ids: [] };
                if (failure) throw failure;
                if (!result) return { status: 'pending', ids: [] };
                return { status: 'complete', ids: result };
            },
            wait(callback) {
                if (stopped || result || failure || doc.rev !== revision) { callback(); return () => {}; }
                waiters.add(callback); return () => { waiters.delete(callback); };
            },
            cancel() { if (stopped) return; stopped = true; controller.abort(); controllers.delete(controller); waiters.clear(); },
        };
    };
    const scribble: SweepQueueServices = {
        beginSweep: (from, to, topOnly) => beginSweep(from, to, topOnly, 6),
        sceneRevision: () => doc.rev, now: () => performance.now(), schedule: (callback, onDrop) => options.inputFrames.schedule(callback, onDrop),
        preview(ids) { previewIds = new Set(ids); requestFrame(); },
    };
    const press = async (sample: RealSample, signal: AbortSignal): Promise<PressHit> => {
        check(signal); const revision = doc.rev;
        const point = { x: sample.x, y: sample.y }, input = sample.source === 'keyboard' ? 'mouse' : sample.source;
        const found = await options.point.press(point, input, signal); check(signal);
        if (doc.rev !== revision) throw new DOMException('Board changed during selection query', 'AbortError');
        return found;
    };
    const select: SelectToolContext = {
        selection: runtime.selection, dragThresholdCss: CLICK_SLOP_CSS, scribble,
        hold: () => session.beginGesture(), registerPending, toSurface, isCurrent: mutable,
        async hit(sample, signal) { return (await press(sample, signal)).id; },
        async region(region, signal) {
            check(signal); const view = options.camera();
            if (region.kind === 'scribble') return doRegion(region.points, 6, signal);
            const a = worldToSurface(region.start, view.camera), b = worldToSurface(region.end, view.camera);
            return options.region.region({ kind: 'polygon', containment: region.containment, localToSurface: IDENTITY,
                points: [{ x: a.x, y: a.y }, { x: b.x, y: a.y }, { x: b.x, y: b.y }, { x: a.x, y: b.y }] }, signal, { at: view, painted: true });
        },
        preview(value) { regionPreview = value; if (!value) previewIds.clear(); if ((!value || value.kind === 'marquee') && current()) writeRegion(options.camera().camera); requestFrame(); },
        beginTransform(sample, _hit, modifiers) {
            // The plans pin the revision themselves; pinned here too, a revision moved while a released move lands would end it for
            // good instead of preparing it again.
            check(); const ids = runtime.selection.getSnapshot().selected;
            return translationHandleGesture(sample, modifiers, { runtime, ids, current: mutable,
                zoom: () => options.camera().camera.z, alwaysSnap: options.alwaysSnap ?? (() => false) }, {
                hold: () => session.beginGesture(), registerPending, current: mutable, ...transformHost,
                show: (ops, live) => showTransform(ops, live === true), waitUntilReady: options.preview.waitUntilReady,
                armCommit: options.preview.armCommit, finishCommit: options.preview.finishCommit, cancelCommit: options.preview.cancelCommit,
                guides: setGuides, clear() { setGuides([]); clearTransform(); }, error: report,
            });
        },
        onError: report,
    };
    // A key's edit while an earlier commit's overlay still stands is drawn by that overlay (`advance`), so the picture and the
    // handles move together as it lands; only when the overlay cannot take it (the document moved since) does it wait for the
    // overlay to go. See `BoardPreview.advance` for the measurements.
    const presentAndCommit = async (ops: readonly Op[], edit: LandingEdit, active: () => boolean, commit: () => void) => {
        const signal = edit.signal;
        const stale = () => { signal.throwIfAborted(); if (!active()) throw new DOMException('Keyboard transform became stale', 'AbortError'); };
        if (!ops.length || !current()) { stale(); commit(); edit.applied(); return; }
        const advanced = options.preview.committing() && options.preview.advance(ops);
        if (advanced) {
            transformPreview = true; transformOffset = translationOf(ops); followMove(); requestFrame();
        } else {
            if (options.preview.committing()) {
                try { await options.preview.waitUntilIdle(signal); } catch (error) { signal.throwIfAborted(); if (current()) throw error; }
                stale();
                if (!current()) { commit(); edit.applied(); return; }
            }
            showTransform(ops);
        }
        try {
            try { await options.preview.waitUntilReady(signal); }
            catch (error) { signal.throwIfAborted(); if (current()) throw error; }
            stale();
            if (!current()) { commit(); edit.applied(); return; }
            options.preview.armCommit();
            try { commit(); edit.applied(); options.preview.finishCommit(); }
            catch (error) { options.preview.cancelCommit(); throw error; }
        } finally { if (advanced) options.preview.withdraw(); clearTransform(); }
    };
    /**
     * The one route for a released document edit a person asked for (a key's nudge, turn or delete, a double-click's arrowhead or
     * frame fit, a menu's align, a sticky's neighbour, a vertex delete): it lands, whatever is pressed meanwhile.
     * - Registered as undoable settling work (⌘Z while it lands cancels only it), never as pending work, and tracked (`trackEdit`):
     *   neither a press, Escape, a tool key nor the view's end cancels it. Kept pending, a click 0-10 ms after an arrowhead
     *   double-click or a Delete lost it (4 of 4, 3 of 3 on a 4,000-stroke board).
     * - Runs FIFO behind the edits asked for before it, under a `settling` hold: keys pressed meanwhile queue behind it (a second
     *   Delete waits instead of cancelling) and presses are queued until it has landed (`editLanding`).
     * - Each attempt pins `doc.rev`; a cancellation after the revision moved (a tool chosen on the bar writes `ui.tool`) prepares
     *   it again, up to `LAND_ATTEMPTS`, unless it already applied. It is dropped only when its targets are gone or locked (the
     *   run's own check) or its document ended.
     * - `applied()` ends the hold and the settling entry at once; the landing mark goes once the handles are shown at that revision.
     */
    const landEdit = (run: (edit: LandingEdit) => Promise<void>): boolean => {
        if (!mutable()) return false;
        const controller = new AbortController(), owner = session.owner, cancel = () => { controller.abort(); };
        const unregister = registerSettling(cancel, true);
        releasedCancels.add(cancel);
        const mark = {}; releasedEdits.add(mark); landingChanged();
        const active = () => !controller.signal.aborted && !session.isReadOnly && session.doc === doc && session.owner === owner
            && options.canMutateView();
        let applied = false, appliedRevision = -1, release: (() => void) | null = null, registered = true;
        const letGo = () => {
            const held = release; release = null;
            try { held?.(); } finally { if (registered) { registered = false; releasedCancels.delete(cancel); unregister(); } }
        };
        const edit: LandingEdit = { signal: controller.signal, active,
            applied() { if (applied) return; applied = true; appliedRevision = doc.rev; letGo(); } };
        const work = nudgeTail.catch(() => {}).then(async () => {
            if (!active()) return;
            // A session that ended meanwhile refuses the hold: nothing is left to land on.
            try { release = session.beginGesture('settling'); } catch { return; }
            try {
                for (let attempt = 1; ; attempt++) {
                    const prepared = doc.rev;
                    try { await run(edit); break; }
                    catch (error) {
                        if (applied || !isCancellation(error) || !active() || doc.rev === prepared || attempt >= LAND_ATTEMPTS) throw error;
                    }
                }
            } catch (error) { if (!isCancellation(error) && active()) report(error); }
        }).catch(report).finally(() => { letGo(); endLanding(mark, applied ? appliedRevision : doc.rev); });
        nudgeTail = work;
        session.trackEdit(work);
        return true;
    };
    const nudge = (key: string, coarse: boolean): boolean => {
        const direction: Record<string, Vec2> = { ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 },
            ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 } };
        const delta = direction[key], selection = runtime.selection.getSnapshot();
        if (!mutable() || !delta || !selection.selected.length) return false;
        const ids = [...selection.selected];
        const scale = doc.view.grid ? (coarse ? 50 : BOARD_GRID_STEP) : (coarse ? 10 : 1);
        landEdit(async edit => {
            const controller = edit, revision = doc.rev, active = () => edit.active() && doc.rev === revision;
            let plan: Awaited<ReturnType<typeof createBoardTranslationPlan>> | undefined;
            try {
                if (!active()) throw new DOMException('Keyboard nudge became stale', 'AbortError');
                plan = await createBoardTranslationPlan({ runtime, ids, down: { x: 0, y: 0 }, zoom: () => options.camera().camera.z,
                    alwaysSnap: () => false, current: active, signal: controller.signal, snap: false });
                const preview = await plan.preview({ x: delta.x * scale, y: delta.y * scale }, false, false, controller.signal);
                const notebook = preview.ops.length ? await prepareNotebookTranslation({ runtime, ids, preview, signal: controller.signal, current: active }) : null;
                try {
                    const drop = preview.ops.length ? await prepareFrameDrop({ runtime, ids, preview: notebook?.preview ?? preview, signal: controller.signal, current: active }) : null;
                    try {
                        if (active()) {
                            const movement = notebook?.ops ?? preview.ops, ops = drop ? [...movement, ...drop.ops] : movement;
                            await presentAndCommit(ops, edit, active, () => {
                                if (!drop && !notebook) { plan!.commit(preview); return; }
                                const applied = session.apply({ origin: 'tool', label: 'Move selection', ops }); applied.release();
                                plan!.cancel();
                            });
                        }
                    } finally { drop?.release(); }
                } finally { notebook?.release(); }
            } finally { plan?.cancel(); }
        });
        return true;
    };
    const transform = (command: string): boolean => {
        const angles: Record<string, number> = { 'rotate.clockwise': Math.PI / 12, 'rotate.counterclockwise': -Math.PI / 12,
            'rotate.fineClockwise': Math.PI / 192, 'rotate.fineCounterclockwise': -Math.PI / 192 };
        const flip = command === 'flip.horizontal' ? 'x' : command === 'flip.vertical' ? 'y' : null;
        const stretch = command === 'stretch.horizontal' ? 'x' : command === 'stretch.vertical' ? 'y' : null;
        const factor = command === 'scale.enlarge' ? 1.1 : command === 'scale.shrink' ? 1 / 1.1 : null;
        if (!(command in angles) && !flip && !stretch && factor === null) return false;
        const selection = runtime.selection.getSnapshot();
        if (!mutable()) return viewRefused();
        if (!selection.selected.length) return false;
        const ids = [...selection.selected];
        landEdit(async edit => {
            const controller = edit, revision = doc.rev, active = () => edit.active() && doc.rev === revision;
            {
                if (!active()) throw new DOMException('Keyboard transform became stale', 'AbortError');
                if (stretch) {
                    await stretchBoardLeaves({ runtime, ids, axis: stretch, current: active, signal: controller.signal, heldGestures: 1 });
                    edit.applied(); return;
                }
                if (factor !== null) {
                    const plan = await createBoardLeafResizePlan({ runtime, ids, down: { x: 0, y: 0 }, handle: { x: 1, y: 1 },
                        current: active, signal: controller.signal });
                    try {
                        const box = plan.startBox, c = Math.cos(box.rotation), s = Math.sin(box.rotation);
                        const dx = box.width * (factor - 1) / 2, dy = box.height * (factor - 1) / 2;
                        const result = await plan.preview({ x: c * dx - s * dy, y: s * dx + c * dy },
                            { shift: true, alt: true }, controller.signal);
                        const notebook = result.ops.length ? await prepareNotebookTransform({ runtime, ids, preview: result, signal: controller.signal, current: active }) : null;
                        try {
                            if (active()) await presentAndCommit(notebook?.ops ?? result.ops, edit, active, () => {
                                if (!notebook) { plan.commit(result); return; }
                                const applied = session.apply({ origin: 'tool', label: 'Resize selection', ops: notebook.ops }); applied.release();
                                plan.cancel();
                            });
                        } finally { notebook?.release(); }
                    } finally { plan.cancel(); }
                    return;
                }
                if (!active()) return;
                if (flip) {
                    const scope = await acquireBoardGeometryScope(runtime, ids, { signal: controller.signal, current: active });
                    let centre: Vec2;
                    try {
                        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, visited = 0;
                        for (const id of ids) {
                            const b = scope.logicalBounds(id); x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
                            x1 = Math.max(x1, b.x + b.width); y1 = Math.max(y1, b.y + b.height);
                            if (++visited % 128 === 0) {
                                await yieldToHost();
                                if (!active()) throw new DOMException('Keyboard transform became stale', 'AbortError');
                            }
                        }
                        centre = { x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
                    } finally { scope.release(); }
                    if (!active()) return;
                    await flipBoardLeaves({ runtime, ids, centre, axis: flip, current: active, signal: controller.signal, heldGestures: 1 }); edit.applied(); return;
                }
                const movable = (await selectedRootsAsync(doc, ids, { signal: controller.signal, current: active })).filter(node => !node.locked).map(node => node.id);
                if (!movable.length) return;
                const pivotScope = await acquireBoardGeometryScope(runtime, movable, { signal: controller.signal, current: active });
                let centre: Vec2;
                try { centre = await rotationCentre(pivotScope, movable); } finally { pivotScope.release(); }
                if (!active()) return;
                const angle = angles[command], down = { x: centre.x + 1, y: centre.y };
                const plan = await createBoardRotationPlan({ runtime, ids, centre, down, orientation: 0,
                    current: active, signal: controller.signal });
                try {
                    const preview = await plan.previewAngle(angle, controller.signal);
                    const notebook = preview.ops.length ? await prepareNotebookTransform({ runtime, ids, preview, signal: controller.signal, current: active }) : null;
                    try {
                        if (active()) await presentAndCommit(notebook?.ops ?? preview.ops, edit, active, () => {
                            if (!notebook) { plan.commit(preview); return; }
                            const applied = session.apply({ origin: 'tool', label: 'Rotate selection', ops: notebook.ops }); applied.release();
                            plan.cancel();
                        });
                    } finally { notebook?.release(); }
                } finally { plan.cancel(); }
            }
        });
        return true;
    };
    const eraseReadsGeometry = (id: NodeId): boolean => {
        const node = doc.nodes.get(id);
        if (!node) return false;
        if (node.kind === 'group' || node.kind === 'frame' || doc.attachedTo.get(id)?.size) return true;
        if (node.kind === 'connector' && (node.start.attach || node.end.attach)) return true;
        if (node.kind === 'polyline' && (node.startAttach || node.endAttach)) return true;
        return doc.nodes.get(node.parent as NodeId)?.kind === 'group';
    };
    const ERASE_PIN_ATTEMPTS = 32;
    let eraseTail: Promise<void> = Promise.resolve();
    const eraser: EraserContext = {
        hold: () => session.beginGesture(), settle: () => session.beginGesture('settling'), registerSettling,
        now: () => performance.now(), wait: ms => new Promise(resolve => { setTimeout(resolve, ms); }), error: report,
        eraseTurn() {
            const ready = eraseTail;
            let done!: () => void;
            eraseTail = new Promise<void>(resolve => { done = resolve; });
            return { ready, done };
        },
        async touched(points, radiusCss, signal) {
            check(signal);
            const view = options.camera(), css = points.map(point => worldToSurface(point, view.camera));
            const ids = await options.region.region({ kind: 'swept', points: css, radiusCss, localToSurface: IDENTITY }, signal, { at: view, painted: true });
            check(signal);
            return ids;
        },
        beginErase() {
            const sheet = runtime.selection.getSnapshot().sheet, history: HistoryController = session.history;
            let step: 'none' | 'own' | { readonly mark: number } = 'none', over = false;
            let released = false, token: number | null = null;
            const apply = (ids: readonly NodeId[]) => {
                check();
                if (runtime.selection.getSnapshot().sheet !== sheet) throw new DOMException('The erased page is no longer shown', 'AbortError');
                let reopened = false;
                if (released) {
                    if (!history.isOpen) { if (token === null || !history.reopenLast(token)) history.open('Erase'); reopened = true; }
                } else if (step === 'none') { if (history.isOpen) step = { mark: history.mark() }; else { history.open('Erase'); step = 'own'; } }
                const remove = (roots: readonly NodeId[]) => {
                    const builder = session.begin('tool', 'Erase');
                    try { planDelete(doc, builder, sheet, roots, render.changeGeometry); builder.commit().release(); }
                    catch (error) { builder.abort(); throw error; }
                };
                try {
                    try { remove(ids); }
                    catch (error) {
                        if (!(error instanceof ApplyRefused) || ids.length < 2) { if (!(error instanceof ApplyRefused)) throw error; return; }
                        for (const id of ids) { try { if (doc.nodes.has(id)) remove([id]); } catch (one) { if (!(one instanceof ApplyRefused)) throw one; } }
                    }
                } finally { if (reopened && history.isOpen) token = history.close() ?? token; }
            };
            return {
                async erase(ids, signal) {
                    if (over) return;
                    const plain: NodeId[] = [], reading: NodeId[] = [];
                    for (const id of ids) if (doc.nodes.has(id)) (eraseReadsGeometry(id) ? reading : plain).push(id);
                    if (plain.length) apply(plain);
                    for (let attempt = 1; reading.length; attempt++) {
                        check(signal);
                        const live = reading.filter(id => doc.nodes.has(id));
                        if (!live.length || over) return;
                        const revision = doc.rev, owned = session.owner;
                        const active = () => !signal.aborted && mutable() && session.owner === owned && session.doc === doc && doc.rev === revision;
                        let lease: { release(): void };
                        try { lease = await render.pinChangeGeometry(live, signal, doc, active); }
                        catch (error) {
                            if (!isCancellation(error) || signal.aborted || !mutable() || attempt >= ERASE_PIN_ATTEMPTS) throw error;
                            continue;
                        }
                        try {
                            if (over || signal.aborted) return;
                            if (active()) { apply(live); return; }
                            if (attempt >= ERASE_PIN_ATTEMPTS) throw new DOMException('The board kept changing', 'AbortError');
                        } finally { lease.release(); }
                    }
                },
                release() {
                    if (over || released) return;
                    released = true;
                    if (step === 'own' && history.isOpen) token = history.close();
                },
                latest() {
                    if (!released || token === null) return true;
                    if (history.isOpen || !history.reopenLast(token)) return false;
                    token = history.close() ?? token;
                    return true;
                },
                close() {
                    if (over) return;
                    over = true;
                    if (!released && step === 'own' && history.isOpen) history.close();
                },
                revert() {
                    if (over) return;
                    over = true;
                    if (released) { if (token !== null && !history.isOpen) history.undo(); return; }
                    if (step === 'own') { if (history.isOpen) history.cancel(); }
                    else if (step !== 'none' && history.isOpen) history.rollbackTo(step.mark);
                },
            };
        },
    };
    let gridSvg: SVGSVGElement | null = null, gridPath: SVGPathElement | null = null;
    const gridCamera = new Float64Array(5).fill(Number.NaN);
    const drawGrid = (frame: ScheduledFrame) => {
        const lattice = boardSnapGrid(runtime.session.doc);
        if (!lattice) { gridSvg?.remove(); gridSvg = null; gridPath = null; gridCamera.fill(Number.NaN); return; }
        const { camera, viewport } = frame.view;
        if (!(camera.z > 0) || !Number.isFinite(camera.z)) return;
        if (!gridSvg || !gridPath) {
            gridSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            gridSvg.setAttribute('aria-hidden', 'true');
            gridSvg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:hidden';
            gridPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            gridPath.setAttribute('fill', 'none'); gridPath.setAttribute('stroke', 'currentColor');
            gridPath.setAttribute('stroke-opacity', '0.14'); gridPath.setAttribute('shape-rendering', 'crispEdges');
            gridSvg.append(gridPath); options.overlay.prepend(gridSvg); gridCamera.fill(Number.NaN);
        }
        const seen = gridCamera;
        if (seen[0] === camera.x && seen[1] === camera.y && seen[2] === camera.z && seen[3] === viewport.width && seen[4] === viewport.height) return;
        seen[0] = camera.x; seen[1] = camera.y; seen[2] = camera.z; seen[3] = viewport.width; seen[4] = viewport.height;
        const z = camera.z;
        let period = lattice.step.x;
        while (period * z < 8) period *= 2;
        const right = camera.x + viewport.width / z, bottom = camera.y + viewport.height / z;
        let d = '';
        for (let x = lattice.origin.x + Math.floor((camera.x - lattice.origin.x) / period) * period; x <= right; x += period) {
            d += `M${(x - camera.x) * z} 0V${viewport.height}`;
        }
        for (let y = lattice.origin.y + Math.floor((camera.y - lattice.origin.y) / period) * period; y <= bottom; y += period) {
            d += `M0 ${(y - camera.y) * z}H${viewport.width}`;
        }
        gridPath.setAttribute('d', d);
    };
    let shapeMode: 'rect' | 'g' | null = null, shapeStroke = '';
    const shapeBox = new Float64Array(4).fill(Number.NaN);
    const writeRegion = (camera: ViewState['camera']) => {
        if (!regionPreview) {
            svg?.remove(); svg = null; shape = null; shapeMode = null; scribbleSource = null; scribbleCount = 0;
            scribbleTail = null; scribblePoints = []; forgetCamera(scribbleCamera); return;
        }
        if (!svg) {
            svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            svg.setAttribute('aria-hidden', 'true'); svg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible';
            options.overlay.append(svg);
        }
        const kind = regionPreview.kind === 'marquee' ? 'rect' : 'g';
        if (!shape || shape.localName !== kind) {
            shape?.remove(); shape = document.createElementNS('http://www.w3.org/2000/svg', kind); svg.append(shape);
            shapeMode = null; shapeStroke = ''; shapeBox.fill(Number.NaN);
            scribbleSource = null; scribbleCount = 0; scribbleTail = null; scribblePoints = []; forgetCamera(scribbleCamera);
        }
        const stroke = previewIds.size ? '#75b7ff' : '#6a9fff';
        if (shapeStroke !== stroke) { shapeStroke = stroke; shape.setAttribute('stroke', stroke); }
        if (shapeMode !== kind) {
            shapeMode = kind; shape.setAttribute('stroke-width', '1.5');
            if (kind === 'rect') { shape.setAttribute('fill', 'rgba(106,159,255,0.12)'); shape.setAttribute('stroke-dasharray', '4 3'); }
            else { shape.setAttribute('fill', 'none'); shape.removeAttribute('stroke-dasharray'); }
        }
        if (regionPreview.kind === 'marquee') {
            const a = worldToSurface(regionPreview.start, camera), b = worldToSurface(regionPreview.end, camera);
            const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y), width = Math.abs(a.x - b.x), height = Math.abs(a.y - b.y);
            if (shapeBox[0] !== x) { shapeBox[0] = x; shape.setAttribute('x', String(x)); }
            if (shapeBox[1] !== y) { shapeBox[1] = y; shape.setAttribute('y', String(y)); }
            if (shapeBox[2] !== width) { shapeBox[2] = width; shape.setAttribute('width', String(width)); }
            if (shapeBox[3] !== height) { shapeBox[3] = height; shape.setAttribute('height', String(height)); }
        } else {
            const source = regionPreview.points;
            const cameraMoved = cameraChanged(scribbleCamera, camera);
            if (scribbleSource !== source || cameraMoved || scribbleCount > source.length) {
                shape.replaceChildren(); scribbleSource = source; scribbleCount = 0;
                scribbleTail = null; scribblePoints = [];
            }
            const limit = Math.min(source.length, scribbleCount + 1024);
            while (scribbleCount < limit) {
                if (!scribbleTail || scribblePoints.length >= 257) {
                    scribbleTail = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
                    scribbleTail.setAttribute('stroke-linejoin', 'round'); scribbleTail.setAttribute('stroke-linecap', 'round');
                    shape.append(scribbleTail); scribblePoints = [];
                    if (scribbleCount) {
                        const previous = worldToSurface(source[scribbleCount - 1], camera); scribblePoints.push(`${previous.x},${previous.y}`);
                    }
                }
                const remaining = Math.min(limit - scribbleCount, 257 - scribblePoints.length);
                for (let i = 0; i < remaining; i++) {
                    const p = worldToSurface(source[scribbleCount++], camera); scribblePoints.push(`${p.x},${p.y}`);
                }
                scribbleTail.setAttribute('points', scribblePoints.join(' '));
            }
            if (scribbleCount < source.length) requestFrame();
        }
    };
    const writeOverlays = (frame: ScheduledFrame) => {
        if (!current() || frame.token.vaultEpoch !== token.vaultEpoch || frame.token.documentId !== token.documentId
            || frame.token.bytesGeneration !== token.bytesGeneration || frame.token.session !== token.session) return;
        overlaysFramed = true;
        drawGrid(frame);
        navigation.present(frame); selectionHandles.write(frame, transformPreview ? transformOffset ?? 'hidden' : null); shapeHandles.write(frame, transformOffset); connectorHints.write(frame); stickyHandles.write(frame, transformOffset); cardControls.write(frame); backToContent.update(frame);
        writeGuides(frame.view.camera);
        writeRegion(frame.view.camera);
        writeHover(frame.view.camera);
    };
    let guidePath: SVGPathElement | null = null, guidesDrawn: readonly BoardSnapGuide[] | undefined;
    const guideCamera = new Float64Array(3).fill(Number.NaN);
    const writeGuides = (camera: ViewState['camera']) => {
        if (!guides.length) { guideSvg?.remove(); guideSvg = null; guidePath = null; guidesDrawn = undefined; return; }
        if (!guideSvg || !guidePath) {
            guideSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            guideSvg.setAttribute('aria-hidden', 'true'); guideSvg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible';
            guidePath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            guidePath.setAttribute('fill', 'none'); guidePath.setAttribute('stroke', '#f276bd'); guidePath.setAttribute('stroke-width', '1');
            guidePath.setAttribute('shape-rendering', 'crispEdges');
            guideSvg.append(guidePath); options.overlay.append(guideSvg); guidesDrawn = undefined;
        }
        if (guidesDrawn === guides && guideCamera[0] === camera.x && guideCamera[1] === camera.y && guideCamera[2] === camera.z) return;
        guidesDrawn = guides; guideCamera[0] = camera.x; guideCamera[1] = camera.y; guideCamera[2] = camera.z;
        const arm = 4;
        let d = '';
        for (const guide of guides) {
            const from = guide.axis === 'x' ? { x: guide.value, y: guide.from } : { x: guide.from, y: guide.value };
            const to = guide.axis === 'x' ? { x: guide.value, y: guide.to } : { x: guide.to, y: guide.value };
            const a = worldToSurface(from, camera), b = worldToSurface(to, camera);
            d += `M${a.x} ${a.y}L${b.x} ${b.y}`;
            for (const point of guide.marks ?? []) {
                const p = worldToSurface(point, camera);
                d += `M${p.x - arm} ${p.y - arm}L${p.x + arm} ${p.y + arm}M${p.x + arm} ${p.y - arm}L${p.x - arm} ${p.y + arm}`;
            }
            if (guide.kind === 'equal-gap') for (const end of [a, b]) {
                d += guide.axis === 'y' ? `M${end.x} ${end.y - arm}L${end.x} ${end.y + arm}` : `M${end.x - arm} ${end.y}L${end.x + arm} ${end.y}`;
            }
        }
        guidePath.setAttribute('d', d);
    };
    let hoverNode: NodeId | null = null, hoverCorners: readonly Vec2[] | null = null, hoverController: AbortController | null = null;
    let hoverSvg: SVGSVGElement | null = null, hoverPath: SVGPathElement | null = null;
    const writeHover = (camera: ViewState['camera']) => {
        if (!hoverNode || !hoverCorners || runtime.selection.has(hoverNode)) {
            hoverSvg?.remove(); hoverSvg = null; hoverPath = null; return;
        }
        if (!hoverSvg) {
            hoverSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            hoverSvg.setAttribute('aria-hidden', 'true'); hoverSvg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;overflow:visible';
            hoverPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            hoverPath.setAttribute('fill', 'none'); hoverPath.setAttribute('stroke', '#6a9fff'); hoverPath.setAttribute('stroke-width', '1.5');
            hoverSvg.append(hoverPath); options.overlay.append(hoverSvg);
        }
        let d = '';
        hoverCorners.forEach((corner, i) => { const p = worldToSurface(corner, camera); d += `${i ? 'L' : 'M'}${p.x} ${p.y}`; });
        hoverPath!.setAttribute('d', `${d}Z`);
    };
    const measureHover = () => {
        hoverController?.abort(); hoverController = null;
        const id = hoverNode;
        if (!id || !current() || !doc.nodes.has(id)) { hoverNode = null; hoverCorners = null; writeHover(options.camera().camera); requestFrame(); return; }
        const controller = new AbortController(); hoverController = controller;
        const node = doc.nodes.get(id)!;
        const rotation = node.kind === 'group' ? commonResizeRotation(frameLeafRotations(doc, [node])) ?? 0 : worldPose(doc, id).rotation;
        const c = Math.cos(rotation), s = Math.sin(rotation), target = inverse([c, s, -s, c, 0, 0], 1e12);
        if (!target) return;
        void (async () => {
            const scope = await acquireBoardGeometryScope(runtime, [id], { signal: controller.signal, current: () => current() && hoverNode === id });
            try {
                const b = await scope.boundsInSpace(id, target);
                if (controller.signal.aborted || hoverNode !== id) return;
                const corner = (x: number, y: number): Vec2 => ({ x: c * x - s * y, y: s * x + c * y });
                hoverCorners = [corner(b[0], b[1]), corner(b[2], b[1]), corner(b[2], b[3]), corner(b[0], b[3])];
                requestFrame();
            } finally { scope.release(); }
        })().catch(error => {
            if (!controller.signal.aborted && !(error instanceof DOMException && error.name === 'AbortError')) report(error);
        });
    };
    const setHoverOutline = (id: NodeId | null) => {
        if (id === hoverNode) return;
        hoverNode = id; hoverCorners = null; measureHover();
    };
    const stopHoverNotices = session.subscribe(() => { if (hoverNode) measureHover(); });
    const beginHandle = (sample: RealSample, modifiers: Modifiers): GestureOwner | null => {
        const chip = cardControls.begin(physicalSurface(sample), sample, modifiers.accel);
        if (chip) return chip;
        if (!mutable()) return null;
        const surface = physicalSurface(sample), coarse = sample.source === 'touch' || sample.source === 'pen';
        const shapeHit = shapeHandles.hit(surface, coarse, sample.time);
        if (shapeHit) return shapeHandles.begin(shapeHit, sample, modifiers);
        const direction = stickyHandles.hit(surface, coarse, sample.time);
        if (!direction) {
            const hit = selectionHandles.hit(surface, coarse, sample.time); if (!hit) return null;
            if (modifiers.accel) {
                const selected = runtime.selection.getSnapshot().selected;
                if (hit.kind === 'resize' && selected.length === 1 && options.cropFromHandle?.(selected[0]!, { dx: hit.handle.x, dy: hit.handle.y },
                    { pointerId: sample.pointerId, x: sample.x, y: sample.y })) {
                    return { kind: 'node-edit', pointerIds: new Set([sample.pointerId]), update() {}, finish() {}, cancel() {} };
                }
                return null;
            }
            const ids = [...runtime.selection.getSnapshot().selected], host = {
                hold: () => session.beginGesture(), registerPending, current: mutable, ...transformHost,
                show: (ops: readonly Op[]) => showTransform(ops), waitUntilReady: options.preview.waitUntilReady,
                armCommit: options.preview.armCommit, finishCommit: options.preview.finishCommit, cancelCommit: options.preview.cancelCommit,
                guides: setGuides, clear: () => { setGuides([]); clearTransform(); }, error: report,
            };
            if (hit.kind === 'rotate') return rotationHandleGesture(sample, modifiers,
                { runtime, ids, centre: hit.centre, orientation: hit.orientation, current: mutable }, host);
            return leafResizeHandleGesture(sample, modifiers, { runtime, ids, handle: hit.handle, current: mutable }, host,
                { zoom: () => options.camera().camera.z, alwaysSnap: options.alwaysSnap ?? (() => false) });
        }
        // Before its release the `+` press is input (a 4 px move cancels it); once released, the neighbour is an edit asked for, and lands.
        const release = session.beginGesture(), pointerIds = new Set([sample.pointerId]), down = surface;
        let ended = false, cancelled = false, cleaned = false, unregister: (() => void) | undefined;
        const cleanup = () => { if (cleaned) return; cleaned = true; unregister?.(); unregister = undefined; release(); };
        const cancel = () => { if (cancelled) return; cancelled = true; ended = true; stickyHandles.hide(); cleanup(); };
        try { unregister = registerPending(cancel); } catch (error) { release(); throw error; }
        return { kind: 'node-edit', pointerIds,
            update(samples) { for (const next of samples) if (pointerIds.has(next.pointerId)) {
                const point = physicalSurface(next); if (Math.hypot(point.x - down.x, point.y - down.y) >= 4) cancel();
            } },
            finish(reason) {
                if (ended || cancelled) return; ended = true;
                if (reason !== 'up' || !mutable()) { cancel(); return; }
                try { landSticky(direction, sample.source === 'keyboard'); } finally { cleanup(); }
            },
            cancel,
        };
    };
    const navigate = (command: string): boolean => {
        if (!current()) return false;
        if (command === 'select.next') return navigation.navigation.next(1);
        if (command === 'select.previous') return navigation.navigation.next(-1);
        if (command === 'select.child') return navigation.navigation.child();
        if (command === 'select.parent') return navigation.navigation.parent();
        const directions = { 'select.neighbour.ArrowLeft': 'left', 'select.neighbour.ArrowRight': 'right',
            'select.neighbour.ArrowUp': 'up', 'select.neighbour.ArrowDown': 'down' } as const;
        const direction = directions[command as keyof typeof directions];
        if (!direction) return false;
        void navigation.navigation.cardinal(direction).catch(error => {
            if (!isCancellation(error)) report(error);
        });
        return true;
    };
    // The note it extends is the one selected when asked; the new note's text edit starts outside the hold and the landing mark.
    const landSticky = (direction: StickyDirection, reuse: boolean): boolean => {
        const selection = runtime.selection.getSnapshot();
        const id = selection.selected.length === 1 ? selection.selected[0] : undefined;
        return landEdit(edit => stickyHandles.activate(direction, reuse, { id, edit }).then(() => {}));
    };
    const stickyNeighbour = (direction: StickyDirection): boolean => {
        if (!mutable()) return false;
        const selection = runtime.selection.getSnapshot();
        const node = selection.selected.length === 1 ? doc.nodes.get(selection.selected[0]) : undefined;
        if (!node || node.kind !== 'sticky' || isLocked(doc, node)) return false;
        return landSticky(direction, true);
    };
    const doubleClickHandle = (surface: Vec2, world: Vec2, time?: number): boolean => {
        if (!mutable()) return false;
        const hit = shapeHandles.hit(surface, false, time);
        if (hit && shapeHandles.toggleHead(hit)) return true;
        if (fitFrameAtBorder({ runtime, point: world, bandWorld: FRAME_BORDER_CSS / options.camera().camera.z, land: landEdit })) return true;
        if (!selectionHandles.contains(world, time)) return false;
        return enterGroupAtPoint({ runtime, point: world, current: mutable, hold: () => session.beginGesture(), registerPending,
            hit: (point, signal) => options.point.hit(point, 'mouse', signal), error: report });
    };
    const secondarySelect = async (world: Vec2, signal: AbortSignal): Promise<void> => {
        if (!mutable() || runtime.tools.getSnapshot().active.id !== 'select') return;
        const before = runtime.selection.getSnapshot();
        if (before.selected.length && selectionHandles.contains(world)) return;
        // What a press there would take hold of: the empty inside of a shape with no fill is empty board here too. Selected by
        // the right-click, the shape's frame took the next drag as a move (right-click, Escape, box: the rectangle moved 3 of 3).
        const { id } = await options.point.press(world, 'mouse', signal);
        if (signal.aborted || !current() || runtime.selection.getSnapshot() !== before) return;
        if (id !== null) { if (!before.selected.includes(id)) runtime.selection.replace([id]); }
        else if (before.selected.length) runtime.selection.clear();
    };
    const handleCommand = (id: string, sample: RealSample): boolean => {
        if (id !== 'delete' || sample.source !== 'keyboard' || !mutable()) return false;
        const hit = shapeHandles.hit(physicalSurface(sample), false, sample.time);
        return hit ? shapeHandles.remove(hit) : false;
    };
    const cameraCommands = createBoardCameraCommands({ runtime, camera: options.cameraController, motion: options.motion, surface: options.surface,
        current, changed: options.cameraChanged, error: report });
    const backToContent = createBackToContent({ runtime, overlay: options.overlay, surface: options.surface, current,
        activate: () => { cameraCommands.run('camera.backToContent'); }, error: report });
    const keyboardContext = options.openKeyboardContextMenu ? createKeyboardContext({ runtime, camera: options.cameraController,
        surface: options.surface, current, open: options.openKeyboardContextMenu, error: report }) : null;
    const keyboardContextMenu = (surface: Vec2, world: Vec2) => keyboardContext?.request(surface, world) ?? false;
    const lockedAt = (world: Vec2, signal: AbortSignal) => options.point.hitLocked(world, 'mouse', signal);
    const selectionCommands = createSelectionCommandDriver({ runtime, zoom: () => options.camera().camera.z, current,
        canMutateView: options.canMutateView, registerPending, land: landEdit, error: report, keptLocked: options.onKeptLocked });
    const styleShortcuts = createStyleShortcuts({ runtime, inputToken: options.inputToken,
        hit: (point, signal) => options.point.hit(point, 'mouse', signal), current, canMutateView: options.canMutateView,
        land: landEdit, error: report, toggleWhiteboardTheme: options.toggleWhiteboardTheme });
    const command = (id: string): boolean => {
        if (cameraCommands.run(id) || selectionCommands.run(id) || styleShortcuts.run(id)) return true;
        if (id.startsWith('nudge.coarse.')) return nudge(id.slice('nudge.coarse.'.length), true) || viewRefused();
        if (id.startsWith('nudge.')) return nudge(id.slice('nudge.'.length), false) || viewRefused();
        return navigate(id) || transform(id);
    };
    const selectContext: BoardSelectGestureContext = { ...select, press, sampleToSurface: physicalSurface, beginHandle, editTextAt: options.editTextAt,
        brushOverHandle: sample => shapeHandles.isEndOrLabel(physicalSurface(sample), sample.time),
        settle: () => session.beginGesture('settling'), registerSettling, settled,
        dropped: cause => dropped('box', cause),
        frame: (callback, onDrop) => options.inputFrames.schedule(callback, onDrop),
        insideSelection: sample => selectionHandles.contains({ x: sample.x, y: sample.y }, sample.time),
        selectionHandleAt: sample => selectionHandles.hit(physicalSurface(sample), sample.source === 'touch', sample.time) !== null,
        leaveFocusAt: point => leaveGroupAtPoint({ runtime, point, zoom: () => options.camera().camera.z, current: mutable,
            hold: () => session.beginGesture(), registerPending, error: report }),
        wrapMode: options.wrapMode ?? (() => false),
        prewarm() {
            const rest: Op[] = [];
            for (const id of runtime.selection.getSnapshot().selected) { const node = runtime.session.doc.nodes.get(id); if (node) rest.push({ t: 'set', id, key: 'x', value: node.x }); }
            if (rest.length) options.preview.showOps(rest, true);
        } };
    const tool = { id: boardSelectTool.id, begin(sample: RealSample, modifiers: Modifiers) {
        setHoverOutline(null);
        return boardSelectTool.begin(sample, modifiers, selectContext);
    } };
    return { select, tool, eraser, editLanding, toolLanding, releasedEditsInFlight, whenLanded, onLandingChanged, markLanding, landEdit,
        selectionShown: (signal: AbortSignal) => handlesShown(signal, landedRevision), beginHandle, doubleClickHandle, setHover: setHoverOutline, secondarySelect, handleCommand, keyboardContextMenu, lockedAt, nudge, transform, navigate, command, stickyNeighbour, setGuides, setConnectorTarget: connectorHints.setTarget, setConnectorHover: connectorHints.setHover, setConnectorBinding: connectorHints.setBinding, navigation, writeOverlays: (frame: ScheduledFrame) => auditTimed('select-overlay', () => writeOverlays(frame)), cancelPending, cancelSettling, registerSettling,

        dispose() { if (disposed) return; cancelPending(); cancelSettling(false); lifetime.abort(); for (const controller of controllers) controller.abort(); controllers.clear(); disposed = true; stopHoverNotices(); setHoverOutline(null); hoverSvg?.remove(); hoverSvg = null; keyboardContext?.dispose(); backToContent.dispose(); cameraCommands.dispose(); selectionCommands.dispose(); styleShortcuts.dispose(); navigation.dispose(); selectionHandles.dispose(); shapeHandles.dispose(); connectorHints.dispose(); stickyHandles.dispose(); cardControls.dispose(); scheduled?.(); scheduled = null; options.preview.clear(); svg?.remove(); guideSvg?.remove(); guideSvg = null; svg = null; shape = null;
            regionPreview = null; scribbleSource = null; scribbleTail = null; scribblePoints = []; scribbleCount = 0; },
    };
}
