import type { Op } from '../change/ops';
import { createBoardLeafResizePlan, type BoardLeafResizePlan, type BoardLeafResizePlanOptions, type BoardLeafResizePreview } from '../geom/runtimeLeafPlan';
import { createBoardRotationPlan, type BoardRotationOptions, type BoardRotationPlan, type BoardRotationPreview } from '../geom/runtimeTransforms';
import { createBoardTranslationPlan, type BoardTranslationOptions, type BoardTranslationPreview } from '../geom/runtimeTranslation';
import { snapBoardBounds, type BoardSnapGuide } from '../geom/runtimeSnap';
import { acquireBoardGeometryScope } from '../commands/geometryScope';
import type { CancelReason, DroppedCause, FinishReason, GestureOwner, Modifiers, RealSample } from './tool';
import { PointerPace } from './pointerPace';
import { prepareFrameDrop, type FrameDropPlan } from './frameDrop';
import { createDuplicateDragPlan, type DuplicateDragPreview } from './duplicateDrag';
import { prepareNotebookTransform, prepareNotebookTranslation, type NotebookTransform, type NotebookTranslation } from './notebookTranslation';
import type { BoardDoc } from '../model/doc';
import type { BoardRuntime } from '../host/runtime';
import type { NodeId } from '../model/ids';
import { yieldToHost } from '../../platform/yieldToHost';
import { isCancellation } from '../../platform/workers/envelope';
import { LAND_ATTEMPTS, takeLanding, type ReleasedLanding, type ReleasedLandingHost } from './landing';

export interface AsyncTransformGestureHost extends ReleasedLandingHost {
    hold(): () => void;
    registerPending(cancel: () => void): () => void;
    revision(): number;
    current(): boolean;
    show(ops: readonly Op[], live?: boolean): void;
    waitUntilReady(signal: AbortSignal): Promise<void>;
    armCommit(): void;
    finishCommit(): void;
    cancelCommit(): void;
    guides?(guides: readonly BoardSnapGuide[]): void;
    clear(): void;
    error(error: unknown): void;
    /** Calls back whenever the board changes (a transaction's notice); returns its unsubscribe. */
    changed?(listener: () => void): () => void;
}
interface Plan<Preview extends { readonly ops: readonly Op[] }> {
    preview(sample: RealSample, modifiers: Modifiers, signal: AbortSignal, commit: boolean): Promise<Preview>;
    commit(preview: Preview): void;
    display?(preview: Preview): void;
    cancel(): void;
}

class AsyncTransformGesture<Preview extends { readonly ops: readonly Op[] }> implements GestureOwner {
    readonly kind = 'node-edit' as const;
    readonly pointerIds: ReadonlySet<number>;
    private readonly controller = new AbortController();
    private release: () => void;
    private unregister: (() => void) | undefined;
    private landed: (() => void) | undefined;
    private stopChanged: (() => void) | undefined;
    private request: AbortController | undefined;
    private plan: Plan<Preview> | undefined;
    private sample: RealSample;
    private modifiers: Modifiers;
    private generation = 0;
    // The revision the preview on screen was last asked at: a board that moves under a resting pointer is previewed again.
    private seen: number;
    // A preview that changes something was shown: only then is an end without an apply a change the person lost (`dropped`).
    private shown = false;
    private ended = false;
    private cleaned = false;
    // Set once the commit changed the document: a cancellation thrown after the apply (a plan's `finally` cleanup) would otherwise
    // prepare and apply the change a second time.
    private applied = false;
    private ready: Promise<Plan<Preview>>;
    constructor(sample: RealSample, modifiers: Modifiers, private readonly create: (signal: AbortSignal) => Promise<Plan<Preview>>,
        private readonly host: AsyncTransformGestureHost, private readonly pace?: PointerPace) {
        this.pointerIds = new Set([sample.pointerId]); this.sample = sample; this.modifiers = modifiers;
        this.release = host.hold();
        try { this.unregister = host.registerPending(() => this.cancel('invalidated')); }
        catch (error) { this.release(); throw error; }
        this.seen = host.revision();
        // `attachView` clears the preview on every revision change (a preview computed against the old document must not outlive
        // it), so a held pointer at rest would show the old size until it next moved: the hold previews again as the board changes.
        this.stopChanged = host.changed?.(() => {
            const revision = this.host.revision();
            if (revision === this.seen) return;
            this.seen = revision;
            if (!this.ended && !this.cleaned) void this.render();
        });
        this.ready = this.prepare();
        void this.render();
    }
    /** Every plan pins `doc.rev` (and the selection snapshot and the font epoch) synchronously as it starts. */
    private prepare(): Promise<Plan<Preview>> {
        return this.create(this.controller.signal).then(plan => {
            if (this.controller.signal.aborted || !this.host.current()) { plan.cancel(); throw new DOMException('Transform view ended', 'AbortError'); }
            this.plan = plan; return plan;
        });
    }
    /**
     * A plan the board outran (its revision, selection snapshot or fonts moved under it) is prepared again from the same press,
     * ids and handle: the transform is the person's, the plan is only derived from it. The hold and the release share this rule.
     * Taken as the end of the gesture during the hold (measured: a corner held while Q wrote `view.toolLock` popped back 3 of 3,
     * drawn at its old size while the button was still down, and the release did nothing), anything else that changed the board
     * mid-drag undid the drag in silence. False when it is not staleness: applied already, a real error, a board that can no
     * longer be edited, or `LAND_ATTEMPTS` plans in a row outrun.
     */
    private replan(error: unknown, attempt: number): boolean {
        if (this.applied || !isCancellation(error) || attempt >= LAND_ATTEMPTS || !this.host.current()) return false;
        const stale = this.plan; this.plan = undefined;
        try { stale?.cancel(); } catch (failure) { this.host.error(failure); }
        this.ready = this.prepare();
        return true;
    }
    /** Ends the gesture without applying it. `cause` says why when the person did not end it themselves; null when they did
     * (Escape, undo) or when the failure is reported as an error already. */
    private end(cause: DroppedCause | null): void {
        if (this.cleaned) return;
        const lost = cause !== null && this.shown && !this.applied;
        this.ended = true; this.generation++; this.controller.abort(); this.request?.abort();
        try { this.plan?.cancel(); }
        finally { try { this.cleanup(); } finally { if (lost) { try { this.host.dropped?.(cause); } catch (error) { this.host.error(error); } } } }
    }
    /** Why a plan's failure ended the gesture: null for a real error, which is reported itself. */
    private failed(error: unknown): DroppedCause | null {
        return !isCancellation(error) ? null : this.host.current() ? 'stale' : 'not-writable';
    }
    private cleanup(): void {
        if (this.cleaned) return;
        this.cleaned = true;
        try { this.stopChanged?.(); } finally {
            try { this.host.clear(); } finally { try { this.landed?.(); } finally { try { this.unregister?.(); } finally { this.release(); } } }
        }
    }
    /** The live drag's preview: the latest sample through the current plan, prepared again when the board outran it. */
    private async render(): Promise<void> {
        const generation = ++this.generation;
        this.request?.abort(); const request = new AbortController(); this.request = request;
        const superseded = () => request.signal.aborted || this.controller.signal.aborted || generation !== this.generation;
        for (let attempt = 1; ; attempt++) {
            const sample = this.sample, modifiers = this.modifiers;
            try {
                const plan = await this.ready;
                if (superseded()) return;
                if (!this.host.current()) { this.end('not-writable'); return; }
                const value = await plan.preview(sample, modifiers, request.signal, false);
                if (superseded()) return;
                if (!this.host.current()) { this.end('not-writable'); return; }
                plan.display?.(value); this.host.show(value.ops, true);
                if (value.ops.length) this.shown = true;
                return;
            } catch (error) {
                if (superseded()) return;
                if (this.replan(error, attempt)) continue;
                try { if (!isCancellation(error)) this.host.error(error); } finally { this.end(this.failed(error)); }
                return;
            }
        }
    }
    /** One attempt at the release's commit: the final sample previewed, presented, then applied. Throws whatever stopped it. */
    private async commit(): Promise<void> {
        const generation = ++this.generation;
        this.request?.abort(); const request = new AbortController(); this.request = request;
        const check = () => {
            if (request.signal.aborted || this.controller.signal.aborted || generation !== this.generation) throw new DOMException('Transform superseded', 'AbortError');
            if (!this.host.current()) throw new DOMException('Transform view ended', 'AbortError');
        };
        const plan = await this.ready; check();
        const value = await plan.preview(this.sample, this.modifiers, request.signal, true); check();
        if (value.ops.length) {
            this.shown = true;
            this.host.show(value.ops);
            await this.host.waitUntilReady(request.signal); check();
            this.host.armCommit();
            try { this.apply(plan, value); this.host.finishCommit(); }
            catch (error) { this.host.cancelCommit(); throw error; }
        } else this.apply(plan, value);
    }
    private apply(plan: Plan<Preview>, value: Preview): void {
        const before = this.host.revision();
        try { plan.commit(value); } finally { if (this.host.revision() !== before) this.applied = true; }
    }
    private async land(): Promise<void> {
        for (let attempt = 1; ; attempt++) {
            try { await this.commit(); }
            catch (error) {
                if (this.controller.signal.aborted) return;
                // A plan made stale while the change lands (a tool chosen on the bar writes `ui.tool`; `attachView` then clears the
                // preview the commit waits on) is prepared again, as during the hold (`replan`).
                if (this.replan(error, attempt)) continue;
                try { if (!isCancellation(error)) this.host.error(error); } finally { this.end(this.failed(error)); }
                return;
            }
            // Outside the retry: once applied, nothing may prepare it a second time.
            this.cleanup(); return;
        }
    }
    private settling(): boolean {
        let taken: ReleasedLanding;
        try { taken = takeLanding(this.host, () => this.cancel('invalidated')); }
        catch (error) {
            try { if (!isCancellation(error)) this.host.error(error); } finally { this.end(isCancellation(error) ? 'not-writable' : null); }
            return false;
        }
        this.unregister?.(); this.unregister = taken.unregister; this.landed = taken.landed;
        const input = this.release;
        this.release = taken.settle; input();
        return true;
    }
    update(samples: readonly RealSample[], modifiers: Modifiers): void {
        if (this.ended || this.controller.signal.aborted) return;
        if (!this.host.current()) { this.end('not-writable'); return; }
        this.modifiers = modifiers;
        const following = samples.filter(sample => this.pointerIds.has(sample.pointerId));
        this.pace?.observe(following);
        for (const sample of following) this.sample = sample;
        void this.render();
    }
    // A released move, resize or turn lands; it is not pending work. Kept as pending input work until its commit was presented,
    // the next press cancelled it and the picture popped back to its old size: on a 4,000-stroke board a click 250 ms after
    // releasing a resize undid it 2 of 2 times (the commit was still waiting for its preview frame), and on a one-picture board
    // a click 0 ms after did the same; an I pressed meanwhile found an input hold and was dropped.
    finish(reason: FinishReason): void {
        if (this.ended || this.controller.signal.aborted) return;
        if (!this.host.current()) { this.end('not-writable'); return; }
        if (reason !== 'up') { this.end(reason === 'capture-lost' || reason === 'os-cancel' ? 'pointer' : reason === 'escape' || reason === 'undo' ? null : 'interrupted'); return; }
        this.ended = true;
        if (this.settling()) void this.land();
    }
    /** Ended by its own caller to be replaced (Alt pressed mid-move makes it a copy): nothing is lost. */
    discard(): void { this.end(null); }
    // Ended from outside. `'pointer'`: the browser took the pointer away. `'invalidated'`: something else ended it (a tool key,
    // Delete, focus leaving the board, the view going), or the board stopped being editable. Escape and undo are the person's own.
    cancel(reason: CancelReason): void {
        this.end(reason === 'pointer' ? 'pointer' : reason !== 'invalidated' ? null : this.host.current() ? 'interrupted' : 'not-writable');
    }
}

export function translationHandleGesture(sample: RealSample, modifiers: Modifiers, options: Omit<BoardTranslationOptions, 'down' | 'signal'>,
    host: AsyncTransformGestureHost): GestureOwner {
    const pace = new PointerPace(sample);
    if (modifiers.alt) return new AsyncTransformGesture<DuplicateDragPreview>(sample, modifiers, async signal => {
        const plan = await createDuplicateDragPlan({ ...options, down: sample, signal });
        return { preview: (point, keys, request, commit) => plan.preview(point, keys.shift, keys.accel, request, commit, pace.speed()),
            display: value => host.guides?.(value.guides), commit: value => plan.commit(value), cancel: () => plan.cancel() };
    }, host, pace);
    type Preview = { readonly ops: readonly Op[]; readonly base: BoardTranslationPreview;
        readonly drop: FrameDropPlan | null; readonly notebook: NotebookTranslation | null };
    return new AsyncTransformGesture<Preview>(sample, modifiers, async signal => {
        const plan = await createBoardTranslationPlan({ ...options, down: sample, signal });
        let drop: FrameDropPlan | null = null, notebook: NotebookTranslation | null = null;
        const clear = () => { try { drop?.release(); } finally { drop = null; notebook?.release(); notebook = null; } };
        return {
            async preview(point, keys, request, commit) {
                clear(); const base = await plan.preview(point, keys.shift, keys.accel, request, pace.speed());
                const active = () => !signal.aborted && options.current() && host.current();
                if (commit && base.ops.length) {
                    const grown = await prepareNotebookTranslation({ runtime: options.runtime, ids: options.ids, preview: base,
                        signal: request, current: active, cooperate: options.cooperate });
                    if (request.aborted || signal.aborted) { grown?.release(); throw new DOMException('Notebook move cancelled', 'AbortError'); }
                    notebook = grown;
                }
                if (commit && base.ops.length) {
                    const prepared = await prepareFrameDrop({ runtime: options.runtime, ids: options.ids, preview: notebook?.preview ?? base,
                        signal: request, current: active, cooperate: options.cooperate });
                    if (request.aborted || signal.aborted) { prepared?.release(); throw new DOMException('Frame drop cancelled', 'AbortError'); }
                    drop = prepared;
                }
                const ops = notebook?.ops ?? base.ops;
                return { base, drop, notebook, ops: drop ? [...ops, ...drop.ops] : ops };
            },
            display: value => host.guides?.(value.base.guides),
            commit(value) {
                if (!value.drop && !value.notebook) { plan.commit(value.base); return; }
                try {
                    if (value.drop !== drop || value.notebook !== notebook || signal.aborted || !options.current() || !host.current()) throw new DOMException('Translation became stale', 'AbortError');
                    const applied = options.runtime.session.apply({ origin: 'tool', label: 'Move selection', ops: value.ops }); applied.release();
                } finally { clear(); plan.cancel(); }
            },
            cancel() { clear(); plan.cancel(); },
        };
    }, host, pace);
}

type GrowthValue<T extends { readonly doc: BoardDoc; readonly ops: readonly Op[] }> = {
    readonly base: T; readonly notebook: NotebookTransform<T> | null; readonly ops: readonly Op[];
};
function withNotebookGrowth<T extends { readonly doc: BoardDoc; readonly ops: readonly Op[] }>(plan: Plan<T>, options: {
    readonly runtime: BoardRuntime; readonly ids: readonly NodeId[]; readonly current: () => boolean; readonly cooperate?: () => Promise<void>;
}, signal: AbortSignal, host: AsyncTransformGestureHost, label: string): Plan<GrowthValue<T>> {
    let notebook: NotebookTransform<T> | null = null;
    const clear = () => { notebook?.release(); notebook = null; };
    return {
        async preview(point, keys, request, commit) {
            clear(); const base = await plan.preview(point, keys, request, commit);
            if (commit && base.ops.length) {
                const prepared = await prepareNotebookTransform({ runtime: options.runtime, ids: options.ids, preview: base,
                    signal: request, current: () => !signal.aborted && options.current() && host.current(), cooperate: options.cooperate });
                if (request.aborted || signal.aborted) { prepared?.release(); throw new DOMException('Notebook transform cancelled', 'AbortError'); }
                notebook = prepared;
            }
            return { base, notebook, ops: notebook?.ops ?? base.ops };
        },
        display(value) { plan.display?.(value.base); },
        commit(value) {
            if (!value.notebook) { plan.commit(value.base); return; }
            try {
                if (value.notebook !== notebook || signal.aborted || !options.current() || !host.current()) throw new DOMException('Notebook transform became stale', 'AbortError');
                const applied = options.runtime.session.apply({ origin: 'tool', label, ops: value.ops }); applied.release();
            } finally { clear(); plan.cancel(); }
        },
        cancel() { clear(); plan.cancel(); },
    };
}

export function rotationHandleGesture(sample: RealSample, modifiers: Modifiers, options: Omit<BoardRotationOptions, 'down' | 'signal'>,
    host: AsyncTransformGestureHost): GestureOwner {
    const coarse = sample.source === 'touch';
    return new AsyncTransformGesture<GrowthValue<BoardRotationPreview>>(sample, modifiers, async signal => {
        const plan: BoardRotationPlan = await createBoardRotationPlan({ ...options, down: sample, signal });
        return withNotebookGrowth({ preview: (point, keys, request, commit) => plan.preview(point, keys.shift, request, commit ? { coarse } : undefined),
            commit: value => plan.commit(value), cancel: () => plan.cancel() }, options, signal, host, 'Rotate selection');
    }, host);
}
export interface ResizeSnapOptions {
    readonly zoom: () => number;
    readonly alwaysSnap: () => boolean;
}
export function leafResizeHandleGesture(sample: RealSample, modifiers: Modifiers, options: Omit<BoardLeafResizePlanOptions, 'down' | 'signal'>,
    host: AsyncTransformGestureHost, snap?: ResizeSnapOptions): GestureOwner {
    return new AsyncTransformGesture<GrowthValue<BoardLeafResizePreview>>(sample, modifiers, async signal => {
        const plan: BoardLeafResizePlan = await createBoardLeafResizePlan({ ...options, down: sample, signal });
        const { runtime, ids } = options, session = runtime.session, doc = session.doc, owner = session.owner, revision = doc.rev;
        const selection = runtime.selection.getSnapshot(), font = runtime.render.text.fonts.epoch;
        const guides = new WeakMap<BoardLeafResizePreview, readonly BoardSnapGuide[]>();
        let signX: -1 | 1 = 1, signY: -1 | 1 = 1;
        const remember = (value: BoardLeafResizePreview) => {
            if (value.frame.scaleX !== 0) signX = value.frame.scaleX < 0 ? -1 : 1;
            if (value.frame.scaleY !== 0) signY = value.frame.scaleY < 0 ? -1 : 1;
        };
        return withNotebookGrowth<BoardLeafResizePreview>({
            async preview(point, keys, request) {
                let result = await plan.preview(point, { shift: keys.shift, alt: keys.alt }, request, signX, signY);
                remember(result);
                const active = () => !signal.aborted && !request.aborted && options.current() && session.owner === owner
                    && session.doc === doc && doc.rev === revision && runtime.selection.getSnapshot() === selection
                    && runtime.render.text.fonts.epoch === font;
                const quarter = plan.startBox.rotation / (Math.PI / 2), rightAngle = Math.abs(quarter - Math.round(quarter)) < 1e-9;
                const objects = !!snap && snap.alwaysSnap() !== keys.accel && rightAngle, grid = !!snap && !keys.accel;
                if (!snap || (!objects && !grid) || Math.hypot(point.x - sample.x, point.y - sample.y) * snap.zoom() < 1) {
                    guides.set(result, []); return result;
                }
                const scope = await acquireBoardGeometryScope(runtime, ids, { doc: result.doc, signal: request, current: active, cooperate: options.cooperate });
                let bounds: { x: number; y: number; width: number; height: number };
                try {
                    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, visited = 0;
                    for (const id of ids) {
                        const b = scope.logicalBounds(id); x0 = Math.min(x0, b.x); y0 = Math.min(y0, b.y);
                        x1 = Math.max(x1, b.x + b.width); y1 = Math.max(y1, b.y + b.height);
                        if (++visited % 128 === 0) {
                            await (options.cooperate?.() ?? yieldToHost());
                            if (!active()) throw new DOMException('Resize snapping became stale', 'AbortError');
                        }
                    }
                    bounds = { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
                } finally { scope.release(); }
                if (!active()) throw new DOMException('Resize snapping became stale', 'AbortError');
                const target = await snapBoardBounds({ runtime, bounds, selected: ids, zoom: snap.zoom(), current: active, signal: request, cooperate: options.cooperate, objects, grid });
                if (!active()) throw new DOMException('Resize snapping became stale', 'AbortError');
                const angle = plan.startBox.rotation, c = Math.cos(angle), s = Math.sin(angle), factor = keys.alt ? 2 : 1;
                const localX = options.handle.x ? (c * target.delta.x + s * target.delta.y) / factor : 0;
                const localY = options.handle.y ? (-s * target.delta.x + c * target.delta.y) / factor : 0;
                const dx = c * localX - s * localY, dy = s * localX + c * localY;
                if (dx || dy) {
                    result = await plan.preview({ x: point.x + dx, y: point.y + dy }, { shift: keys.shift, alt: keys.alt }, request, signX, signY);
                    remember(result);
                }
                const actualX = (c * localX - s * localY) * factor, actualY = (s * localX + c * localY) * factor;
                guides.set(result, target.guides.filter(guide => Math.abs((guide.axis === 'x' ? actualX - target.delta.x : actualY - target.delta.y) * snap.zoom()) <= 0.5));
                return result;
            },
            display: value => host.guides?.(guides.get(value) ?? []),
            commit: value => plan.commit(value), cancel: () => plan.cancel(),
        }, options, signal, host, 'Resize selection');
    }, host);
}
