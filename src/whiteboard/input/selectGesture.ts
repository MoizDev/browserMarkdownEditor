import type { Vec2 } from '../geom/path';
import type { NodeId } from '../model/ids';
import type { PressHit, SelectRegion, SelectToolContext } from '../tools/select';
import { SweepQueue, type SweepQueueServices } from './sweepQueue';
import { sampleSurface, type CancelReason, type DroppedCause, type FinishReason, type GestureOwner, type Modifiers, type RealSample, type Tool } from './tool';
import { isCancellation } from '../../platform/workers/envelope';

export interface BoardSelectGestureContext extends SelectToolContext {
    readonly sampleToSurface: (sample: RealSample) => Vec2;
    /** What the press takes hold of and what a click there selects; `hit` is its `id` alone. */
    press(sample: RealSample, signal: AbortSignal): Promise<PressHit>;
    beginHandle(sample: RealSample, modifiers: Modifiers): GestureOwner | null;
    insideSelection(sample: RealSample): boolean;
    prewarm?(): void;
    readonly wrapMode?: () => boolean;
    selectionHandleAt?(sample: RealSample): boolean;
    leaveFocusAt?(point: Vec2): void;
    brushOverHandle?(sample: RealSample): boolean;
    editTextAt?(node: NodeId, point: Vec2, pointerId: number, clicks: number): void | Promise<void>;
    settle(): () => void;
    registerSettling(cancel: () => void, undoable: boolean): () => void;
    settled(): Promise<void>;
    /** Runs the callback on the next input frame (or `onDrop` if that frame is dropped); returns its cancel. */
    frame(callback: () => void, onDrop: () => void): () => void;
    /** A box or free path the person was drawing that then selected nothing, and why (`DroppedCause`). */
    dropped?(cause: DroppedCause): void;
}
const REGION_ATTEMPTS = 32;
// A released box asks for at most this many answers (in bursts of `REGION_ATTEMPTS`, one burst per input frame: ~10 s at 60 Hz).
const RELEASED_ATTEMPTS = REGION_ATTEMPTS * 600;

class BoardSelectGesture implements GestureOwner {
    readonly kind = 'marquee' as const;
    readonly pointerIds: ReadonlySet<number>;
    private readonly controller = new AbortController();
    private release: () => void;
    private unregister: (() => void) | undefined;
    private readonly downSurface: Vec2;
    private initial: readonly NodeId[] = [];
    private readonly startKeys: Modifiers;
    private selectionFence: ReturnType<SelectToolContext['selection']['getSnapshot']> | null = null;
    private last: RealSample;
    private keys: Modifiers;
    // What the press takes hold of: null on empty board, undefined until the press is decided.
    private hit: NodeId | null | undefined;
    private onText = false;
    // The press took hold of a selected shape by its empty inside: a drag moves it, a click is a click on empty board.
    private byInside = false;
    // The shape with no fill whose empty inside the press is on, selected or not: a double-click there opens its label.
    private inside: NodeId | null = null;
    private body = false;
    private dragging = false;
    private ended = false;
    // Let go (`finish('up')`): from then on the box selects what it covers, and nothing puts the old selection back.
    private released = false;
    private finishing = false;
    private cleaned = false;
    private transform: GestureOwner | null = null;
    private transformAlt = false;
    private sweep: SweepQueue | null = null;
    private sweepLast: Vec2;
    private sweepPreview: ReadonlySet<NodeId> = new Set();
    private readonly points: Vec2[];
    private shown: readonly NodeId[] | null = null;
    private liveBusy = false;
    private liveDirty = false;
    private liveRetry: (() => void) | null = null;

    constructor(private readonly down: RealSample, keys: Modifiers, private readonly context: BoardSelectGestureContext, private readonly brushOnly = false) {
        this.pointerIds = new Set([down.pointerId]); this.last = down; this.keys = keys; this.startKeys = keys;
        this.downSurface = sampleSurface(down, context.sampleToSurface);
        this.sweepLast = { x: down.x, y: down.y }; this.points = [this.sweepLast];
        this.release = context.hold();
        try {
            this.unregister = context.registerPending(() => this.cancel('invalidated'));
            if (keys.alt) this.startSweep();
            void this.decide().catch(error => this.fail(error));
        } catch (error) { this.end(null); throw error; }
    }

    private startSweep(): void {
        const services: SweepQueueServices = { ...this.context.scribble,
            preview: ids => {
                this.sweepPreview = ids;
                if (this.hit === null && this.dragging && this.valid()) this.context.scribble.preview(ids);
                if (this.hit === null && this.dragging) this.showSelection([...ids]);
            } };
        this.sweep = new SweepQueue(services);
        this.sweep.add(this.sweepLast, this.sweepLast, false);
    }

    private async decide(): Promise<void> {
        await this.context.settled();
        if (!this.valid()) { this.invalid(); return; }
        this.selectionFence = this.context.selection.getSnapshot(); this.initial = this.selectionFence.selected;
        // A revision moved by other work while the press is hit-tested asks again, as the release's query does: it is not the press failing.
        let press: PressHit;
        for (let attempt = 1; ; attempt++) {
            try { press = await this.context.press(this.down, this.controller.signal); break; }
            catch (error) {
                if (!isCancellation(error) || this.controller.signal.aborted || !this.valid() || attempt >= REGION_ATTEMPTS) throw error;
            }
        }
        if (!this.valid()) { this.invalid(); return; }
        // The empty inside of a shape with no fill is empty board: a drag from it draws the box and a click on it clears the
        // selection. Taken as a hit, a box pressed on the empty inside of a default rectangle moved it 10 of 10 (Brave, real
        // disk) and 6 of 6 (Chrome for Testing, OPFS), and on a copy of a person's board 4 of 5 plain boxes moved a rectangle.
        // Selected by a click there, the rectangle's frame took the next drag as a move: click (to clear), then box, moved it
        // 3 of 3. A shape that is already selected is still taken by its inside when DRAGGED (its frame moves it anyway, and
        // Alt-drag from inside it must still copy it); a click there clears the selection, as a click on empty board inside any
        // selection's frame does. Kept selected by that click, a box that had taken the rectangle with its strokes could not be
        // cleared from inside it: box, click inside, box moved the rectangle (2 of 60 gestures in a mixed run, both this).
        const id = press.id ?? (press.inside !== null && this.initial.includes(press.inside) ? press.inside : null);
        this.hit = this.brushOnly ? null : id;
        this.byInside = this.hit !== null && press.id === null;
        this.inside = this.brushOnly ? null : press.inside;
        this.onText = press.id !== null && press.text;
        this.body = !this.brushOnly && id === null && !this.startKeys.shift && !this.startKeys.alt && this.initial.length > 0
            && this.context.insideSelection(this.down) && !(this.startKeys.accel && this.context.selectionHandleAt?.(this.down));
        if (this.body || (id !== null && this.initial.includes(id))) this.context.prewarm?.();
        if (id !== null && this.sweep) { this.sweep.cancel(); this.sweep = null; this.points.length = 1; }
        if (this.dragging) this.activateDrag();
        if (this.ended) this.complete();
    }
    private valid(): boolean {
        return this.alive() && (this.transform !== null || this.selectionFence === null || this.context.selection.getSnapshot() === this.selectionFence);
    }
    /** Still this board's, editable, and not ended. A released box needs only this: what it was drawn over is what it selects, even
     * when something else changed the selection meanwhile (`valid` also asks that nothing did, which only a held box needs). */
    private alive(): boolean { return !this.cleaned && !this.controller.signal.aborted && this.context.isCurrent(); }
    private cleanup(): void {
        if (this.cleaned) return;
        this.cleaned = true; this.controller.abort();
        this.liveRetry?.(); this.liveRetry = null;
        try { this.context.preview(null); }
        finally {
            try { if (this.sweep) this.context.scribble.preview(new Set()); }
            finally { try { this.unregister?.(); } finally { this.unregister = undefined; this.release(); } }
        }
    }
    // A query the board outran `REGION_ATTEMPTS` times in a row is staleness; anything else is an error, reported itself.
    private fail(error: unknown): void {
        if (this.cleaned || this.controller.signal.aborted) return;
        try { this.end(!isCancellation(error) ? null : this.context.isCurrent() ? 'stale' : 'not-writable'); }
        finally { if (!isCancellation(error)) this.context.onError(error); }
    }
    /** `valid()` failed: the board stopped being editable, or something else changed the selection under the box. */
    private invalid(): void { this.end(this.context.isCurrent() ? 'interrupted' : 'not-writable'); }
    private region(): SelectRegion {
        return this.keys.alt && this.hit === null
            ? { kind: 'scribble', points: this.points }
            : { kind: 'marquee', start: { x: this.down.x, y: this.down.y }, end: { x: this.last.x, y: this.last.y }, containment: this.containment() };
    }
    private containment(): boolean {
        return (this.context.wrapMode?.() ?? false) !== this.keys.accel;
    }
    private activateDrag(): void {
        if (!this.valid() || this.hit === undefined || this.transform) return;
        if (this.body) this.beginMove(this.initial[0]);
        else if (this.hit !== null && !this.startKeys.accel) {
            if (!this.context.selection.getSnapshot().selected.includes(this.hit)) {
                this.context.selection.replace(this.startKeys.shift ? [...this.initial, this.hit] : [this.hit]);
                this.selectionFence = this.context.selection.getSnapshot();
            }
            this.beginMove(this.hit);
        } else {
            if (this.sweep) this.context.scribble.preview(this.sweepPreview);
            this.context.preview(this.region());
            this.refreshMarquee();
        }
    }
    private showSelection(ids: readonly NodeId[]): void {
        if (this.ended || this.cleaned || !this.valid() || !this.selectionFence) return;
        const next = [...new Set(this.keys.shift ? [...this.initial, ...ids] : ids)];
        const current = this.selectionFence.selected;
        if (current.length === next.length && next.every(id => current.includes(id))) return;
        this.context.selection.replace(next);
        this.selectionFence = this.context.selection.getSnapshot();
        this.shown = this.selectionFence.selected;
    }
    private refreshMarquee(): void {
        if (this.sweep || this.transform || this.ended || !this.dragging || this.hit === undefined) return;
        if (this.liveBusy || this.liveRetry) { this.liveDirty = true; return; }
        this.liveBusy = true; this.liveDirty = false;
        void this.context.region(this.region(), this.controller.signal).then(ids => {
            this.liveBusy = false;
            this.showSelection(ids);
            if (this.liveDirty) this.refreshMarquee();
        }).catch(error => {
            this.liveBusy = false;
            // A live answer the board outran (its revision, scene or fonts moved while it ran) is asked again on the next input
            // frame; it is never the end of the box. Taken as a failure, a box held at the pane's edge vanished 200-400 ms in, as
            // edge scrolling began, and the selection went back to what it was.
            if (isCancellation(error) && !this.controller.signal.aborted && this.valid()) { this.askAgain(); return; }
            this.fail(error);
        });
    }
    private askAgain(): void {
        if (this.liveRetry) return;
        const done = () => { this.liveRetry = null; };
        this.liveRetry = this.context.frame(() => { done(); this.refreshMarquee(); }, done);
    }
    private restoreShown(): void {
        const shown = this.shown;
        this.shown = null;
        if (!shown) return;
        const current = this.context.selection.getSnapshot().selected;
        if (current.length === shown.length && shown.every(id => current.includes(id))) this.context.selection.replace(this.initial);
    }
    private beginMove(hit: NodeId): void {
        this.transformAlt = this.keys.alt;
        this.transform = this.context.beginTransform(this.down, hit, { ...this.startKeys, alt: this.keys.alt });
        this.transform.update([this.last], this.keys);
    }
    update(samples: readonly RealSample[], keys: Modifiers): void {
        if (this.ended || this.cleaned) return;
        if (!this.valid()) { this.invalid(); return; }
        try {
            this.keys = keys;
            for (const sample of samples) {
                if (!this.pointerIds.has(sample.pointerId)) continue;
                this.last = sample;
                if (this.sweep) {
                    const next = { x: sample.x, y: sample.y };
                    this.sweep.add(this.sweepLast, next, false); this.sweepLast = next; this.points.push(next);
                }
            }
            if (!this.dragging) {
                const surface = sampleSurface(this.last, this.context.sampleToSurface);
                this.dragging = Math.hypot(surface.x - this.downSurface.x, surface.y - this.downSurface.y) >= this.context.dragThresholdCss;
            }
            if (this.transform && keys.alt !== this.transformAlt) {
                const previous = this.transform; this.transform = null;
                if (previous.discard) previous.discard(); else previous.cancel('invalidated');
                if (this.dragging) this.activateDrag();
            }
            else if (this.transform) this.transform.update(samples, keys);
            else if (this.dragging) this.activateDrag();
            if (!this.transform && (this.hit === null || this.hit === undefined)) {
                if (keys.alt && !this.sweep) { this.startSweep(); this.points.length = 0; this.points.push(this.sweepLast); }
                else if (!keys.alt && this.sweep) { this.sweep.cancel(); this.sweep = null; this.context.scribble.preview(new Set()); }
            }
        } catch (error) { this.fail(error); }
    }
    finish(reason: FinishReason): void {
        if (this.ended || this.cleaned) return;
        if (reason === 'up' ? !this.alive() : !this.valid()) { this.invalid(); return; }
        if (reason !== 'up') { this.end(reason === 'capture-lost' || reason === 'os-cancel' ? 'pointer' : reason === 'escape' || reason === 'undo' ? null : 'interrupted'); return; }
        this.ended = true; this.released = true;
        if (!this.settling()) return;
        if (this.hit !== undefined) this.complete();
    }
    private settling(): boolean {
        let settle: (() => void) | null = null;
        try {
            settle = this.context.settle();
            const unregister = this.context.registerSettling(() => this.cancel('invalidated'), false);
            this.unregister?.(); this.unregister = unregister;
        } catch (error) {
            settle?.(); this.end(isCancellation(error) ? 'not-writable' : null);
            if (!isCancellation(error)) this.context.onError(error);
            return false;
        }
        const input = this.release;
        this.release = settle;
        input();
        return true;
    }
    private complete(): void {
        if (this.finishing || this.cleaned) return;
        if (this.released ? !this.alive() : !this.valid()) { this.invalid(); return; }
        this.finishing = true;
        try {
            this.context.preview(null);
            if (this.transform) {
                const transform = this.transform; this.transform = null;
                try { transform.finish('up'); } finally { this.cleanup(); }
                return;
            }
            if (!this.dragging) {
                this.sweep?.cancel(); this.sweep = null;
                const additive = (this.keys.shift || this.keys.accel) && !this.keys.alt;
                const hit = this.byInside ? null : this.hit;
                if (hit === null) {
                    // A double-click on the empty inside of a shape with no fill opens its label (the text bridge's `dblclick`,
                    // which asks `hit`), so its second click selects the shape, as anything else being edited is selected. Cleared
                    // like a single click, the label was typed into a shape with no frame round it, the style panel had no font
                    // or alignment rows for it, and nothing was selected once the edit ended.
                    if (!additive && this.inside !== null && (this.down.clicks ?? 1) >= 2) this.context.selection.replace([this.inside]);
                    else if (!additive) { this.context.selection.clear(); this.context.leaveFocusAt?.({ x: this.down.x, y: this.down.y }); }
                }
                else if (hit !== undefined) {
                    if (additive) this.context.selection.toggle(hit);
                    else {
                        const sole = !this.keys.alt && this.initial.length === 1 && this.initial[0] === hit;
                        this.context.selection.replace([hit]);
                        // A second click opens the text only where there is text (a label, a frame's title, a text or a note);
                        // anywhere else on the item it takes a double-click or Enter. Opened by any click, a second click on the
                        // empty inside of a selected rectangle started a label edit whose caret was nowhere near the pointer: the
                        // next two boxes did nothing 3 of 3 and V was typed into the label 3 of 3.
                        if (sole && (this.onText || (this.down.clicks ?? 1) >= 2)) {
                            void this.context.editTextAt?.(hit, { x: this.down.x, y: this.down.y }, this.down.pointerId, this.down.clicks ?? 1);
                        }
                    }
                }
                this.cleanup(); return;
            }
            const region = this.region();
            // A released box's answer the board outran (its revision, scene or fonts moved while it ran) is asked again, a burst per
            // input frame, until one holds: work still landing can outrun a whole burst made on one turn, and given up then, the box
            // the person let go of selected nothing.
            const nextFrame = () => new Promise<void>((resolve, reject) => {
                this.liveRetry?.();
                this.liveRetry = this.context.frame(() => { this.liveRetry = null; resolve(); },
                    () => { this.liveRetry = null; reject(new DOMException('Box frame dropped', 'AbortError')); });
            });
            const query = async (): Promise<readonly NodeId[]> => {
                if (this.sweep) return [...await this.sweep.finish()];
                for (let attempt = 1; ; attempt++) {
                    try { return await this.context.region(region, this.controller.signal); }
                    catch (error) {
                        if (!isCancellation(error) || this.controller.signal.aborted || !this.alive() || attempt >= RELEASED_ATTEMPTS) throw error;
                        if (attempt % REGION_ATTEMPTS === 0) await nextFrame();
                    }
                }
            };
            void query().then(ids => {
                if (!this.alive()) { this.invalid(); return; }
                this.context.selection.replace(this.keys.shift ? [...this.initial, ...ids] : ids);
                this.cleanup();
            }).catch(error => this.fail(error));
        } catch (error) { this.fail(error); }
    }
    // Ended from outside: see `AsyncTransformGesture.cancel` for the reasons.
    cancel(reason: CancelReason): void {
        this.end(reason === 'pointer' ? 'pointer' : reason !== 'invalidated' ? null : this.context.isCurrent() ? 'interrupted' : 'not-writable', reason);
    }
    /** Ends the gesture with nothing selected. `cause` says why when the person did not end it themselves; null when they did
     * (Escape, undo) or when the failure is reported as an error already. A move under way reports itself (`transform`). */
    private end(cause: DroppedCause | null, reason: CancelReason = 'invalidated'): void {
        if (this.cleaned) return;
        const lost = cause !== null && this.dragging && this.transform === null;
        this.ended = true;
        if (!this.released) this.restoreShown();
        try { this.sweep?.cancel(); }
        finally {
            try { this.transform?.cancel(reason); }
            finally {
                this.transform = null;
                try { this.cleanup(); } finally { if (lost) { try { this.context.dropped?.(cause); } catch (error) { this.context.onError(error); } } }
            }
        }
    }
}

export const boardSelectTool: Tool<BoardSelectGestureContext> = {
    id: 'select',
    begin(sample, modifiers, context) {
        return context.beginHandle(sample, modifiers) ?? new BoardSelectGesture(sample, modifiers, context,
            modifiers.accel && !!context.brushOverHandle?.(sample));
    },
};
