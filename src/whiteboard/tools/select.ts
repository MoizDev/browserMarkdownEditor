import type { CancelReason, FinishReason, GestureOwner, Modifiers, RealSample, Tool } from '../input/tool';
import { SweepQueue } from '../input/sweepQueue';
import type { SweepQueueServices } from '../input/sweepQueue';
import type { NodeId } from '../model/ids';
import { SelectionState } from '../selection';
import type { Vec2 } from '../geom/path';

export type SelectRegion =
    | Readonly<{ kind: 'marquee'; start: Vec2; end: Vec2; containment: boolean }>
    | Readonly<{ kind: 'scribble'; points: readonly Vec2[] }>;
/** What a Select press finds under the pointer. For Select a shape with no fill is its outline, its marks and its label; its
 * empty inside is empty board: a drag from it draws a box, a click on it clears the selection (`geom/providers.ts`
 * `isHollowFigure`). Only a shape that is already selected is taken by its inside (`inside`), and only by a drag. */
export interface PressHit {
    /** What a drag from this point takes hold of, and a click selects: something painted. Null on empty board, the empty inside
     * of a shape with no fill included. */
    readonly id: NodeId | null;
    /** The shape with no fill whose empty inside holds the point, when nothing painted does: a selected one first, else the
     * innermost; never one whose box holds the whole view. */
    readonly inside: NodeId | null;
    /** Whether a click here on the sole selected item opens its text: a label, a frame's title, a text or a note. */
    readonly text: boolean;
}
export interface SelectToolContext {
    readonly selection: SelectionState;
    readonly dragThresholdCss: number;
    readonly scribble: SweepQueueServices;
    hold(): () => void;
    registerPending(cancel: () => void): () => void;
    toSurface(point: Vec2): Vec2;
    isCurrent(): boolean;
    hit(sample: RealSample, signal: AbortSignal): Promise<NodeId | null>;
    region(region: SelectRegion, signal: AbortSignal): Promise<readonly NodeId[]>;
    preview(region: SelectRegion | null): void;
    beginTransform(sample: RealSample, hit: NodeId, modifiers: Modifiers): GestureOwner;
    onError(error: unknown): void;
}
const point = (sample: RealSample): Vec2 => ({ x: sample.x, y: sample.y });

class SelectGesture implements GestureOwner {
    readonly pointerIds: ReadonlySet<number>;
    readonly kind = 'marquee' as const;
    private readonly controller = new AbortController();
    private readonly release: () => void;
    private unregister: (() => void) | null = null;
    private released = false;
    private readonly initial: readonly NodeId[];
    private readonly scribbleIntent: boolean;
    private readonly startModifiers: Modifiers;
    private readonly samples: RealSample[] = [];
    private hitId: NodeId | null | undefined;
    private modifiers: Modifiers;
    private dragging = false;
    private transform: GestureOwner | null = null;
    private sweep: SweepQueue | null = null;
    private sweepLast: Vec2;
    private ended: FinishReason | null = null;
    private cancelled = false;
    constructor(private readonly down: RealSample, modifiers: Modifiers, private readonly context: SelectToolContext) {
        this.pointerIds = new Set([down.pointerId]); this.modifiers = modifiers; this.sweepLast = point(down);
        this.release = context.hold();
        this.initial = context.selection.getSnapshot().selected; this.scribbleIntent = modifiers.alt; this.startModifiers = modifiers;
        let hit: Promise<NodeId | null>;
        try { hit = context.hit(down, this.controller.signal); }
        catch (error) { this.releaseLifetime(); throw error; }
        hit.then(id => {
            if (!this.valid()) { this.cancel('invalidated'); return; }
            this.hitId = id;
            if (this.dragging) this.activateDrag();
            if (this.ended) this.complete(this.ended);
        }).catch(error => { if (!this.controller.signal.aborted) { this.cancel('invalidated'); context.onError(error); } });
    }
    private valid(): boolean { return !this.cancelled && this.context.isCurrent() && !this.controller.signal.aborted; }
    private releaseLifetime(): void {
        if (this.released) return;
        this.released = true; this.unregister?.(); this.unregister = null; this.release();
    }
    private currentRegion(): SelectRegion {
        const last = this.samples[this.samples.length - 1] ?? this.down;
        return this.scribbleIntent && this.hitId === null
            ? { kind: 'scribble', points: [point(this.down), ...this.samples.map(point)] }
            : { kind: 'marquee', start: point(this.down), end: point(last), containment: this.modifiers.control };
    }
    private activateDrag(): void {
        if (!this.valid() || this.hitId === undefined || this.transform) return;
        if (this.hitId !== null) {
            if (!this.context.selection.getSnapshot().selected.includes(this.hitId)) this.context.selection.replace([this.hitId]);
            try {
                this.transform = this.context.beginTransform(this.down, this.hitId, this.startModifiers);
                if (this.samples.length) this.transform.update(this.samples, this.modifiers);
            } catch (error) { this.cancel('invalidated'); this.context.onError(error); }
        } else {
            if (this.scribbleIntent && !this.sweep) {
                this.sweep = new SweepQueue(this.context.scribble);
                this.sweepSamples(this.samples);
            }
            this.context.preview(this.currentRegion());
        }
    }
    private sweepSamples(samples: readonly RealSample[]): void {
        if (!this.sweep) return;
        for (const sample of samples) {
            if (sample.pointerId !== this.down.pointerId) continue;
            const next = point(sample);
            this.sweep.add(this.sweepLast, next, false); this.sweepLast = next;
        }
    }
    update(samples: readonly RealSample[], modifiers: Modifiers): void {
        if (!this.valid()) { this.cancel('invalidated'); return; }
        if (this.ended) return;
        this.modifiers = modifiers;
        for (const sample of samples) if (sample.pointerId === this.down.pointerId) this.samples.push(sample);
        this.sweepSamples(samples);
        const last = this.samples[this.samples.length - 1];
        if (last && !this.dragging) {
            const a = this.context.toSurface(point(this.down)), b = this.context.toSurface(point(last));
            this.dragging = Math.hypot(a.x - b.x, a.y - b.y) >= this.context.dragThresholdCss;
        }
        if (this.transform) this.transform.update(samples, modifiers);
        else if (this.dragging) this.activateDrag();
    }
    finish(reason: FinishReason): void {
        if (!this.valid()) { this.cancel('invalidated'); return; }
        if (this.ended) return;
        if (reason !== 'up' && !this.transform) { this.cancel(reason === 'undo' ? 'undo' : reason === 'escape' ? 'escape' : 'invalidated'); return; }
        this.ended = reason;
        try { this.unregister = this.context.registerPending(() => this.cancel('invalidated')); }
        catch (error) { this.cancel('invalidated'); throw error; }
        if (this.hitId !== undefined) this.complete(reason);
    }
    private complete(reason: FinishReason): void {
        if (!this.valid()) return;
        this.context.preview(null);
        if (this.transform) {
            try { this.transform.finish(reason); }
            finally { this.cancelled = true; this.controller.abort(); this.releaseLifetime(); }
            return;
        }
        if (!this.dragging) {
            if (this.hitId === null) { if (!this.modifiers.shift) this.context.selection.clear(); }
            else if (this.hitId !== undefined) {
                if (this.modifiers.shift) this.context.selection.toggle(this.hitId);
                else this.context.selection.replace([this.hitId]);
            }
            this.cancelled = true; this.controller.abort(); this.releaseLifetime(); return;
        }
        const region = this.currentRegion();
        const result = this.sweep ? this.sweep.finish().then(ids => [...ids]) : this.context.region(region, this.controller.signal);
        result.then(ids => {
            if (!this.valid()) { this.cancel('invalidated'); return; }
            this.context.selection.replace(this.modifiers.shift ? [...this.initial, ...ids] : ids);
            if (this.sweep) this.context.scribble.preview(new Set());
            this.cancelled = true; this.controller.abort(); this.releaseLifetime();
        }).catch(error => { if (!this.controller.signal.aborted) { this.cancel('invalidated'); this.context.onError(error); } });
    }
    cancel(reason: CancelReason): void {
        if (this.cancelled) return;
        this.cancelled = true; this.controller.abort(); this.sweep?.cancel(); this.context.preview(null);
        if (this.sweep) this.context.scribble.preview(new Set());
        try { this.transform?.cancel(reason); } finally { this.releaseLifetime(); }
    }
}
export const selectTool: Tool<SelectToolContext> = {
    id: 'select',
    begin(sample, modifiers, context) { return new SelectGesture(sample, modifiers, context); },
};
