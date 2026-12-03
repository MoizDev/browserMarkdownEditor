import { pageAt } from '../../platform/render';
import type { PageStack } from '../../platform/render';
import type { PaceRoutePoint } from './tileDemand';

/** What a paced wheel scroll reads of the pages it moves over. */
export interface WheelPaceSource {
    /** The page layout, in the camera's world units. */
    stack(): Readonly<PageStack>;
    /** The pages some picture of which the presenting backend can draw now (a page that cannot be drawn counts: nothing more
     * comes for it until Retry). Null when there is nothing to pace by (no layer yet, a hidden or replaced view): the scroll then
     * goes where the wheel says. */
    pictured(): { has(page: number): boolean; readonly size: number } | null;
}

/** The view a paced step is taken in, world units: the top's limits at this zoom and the viewport's height. */
export interface WheelPaceView {
    readonly height: number;
    readonly zoom: number;
    readonly minY: number;
    readonly maxY: number;
}

// Why a wheel scroll is paced at all. A hard trackpad flick moves the view ~2 pages a frame at its start and ~120 pages a second
// at its peak, while one background renderer draws 35-40 page previews a second (four draw ~150): no order of work draws every
// page the wheel passes. Moved anyway, the view crossed pages with no picture yet, one page stride a frame, so each frame showed
// a white page at the same place and the screen did not change: the student's freeze, then content 5-10 pages further on, the
// teleport (flick60, the 820-page textbook, DPR 2: 150 ms and 8.1 pages on one renderer, 84 ms and 5 pages in one run of three
// on four). Chrome's own viewer waits for its pages instead (its view trails a flick by up to 15 pages). So a wheel scroll carries
// the view only as far as it keeps a picture on screen; the rest is owed, and paid as pages land.

// At least this much of some page with a picture stays in view (and at least half of a page shorter than that).
const MARGIN_VIEWPORTS = 1 / 3;
// Short of the edge of its pictures, the view closes the distance to it with this time constant, slowing as it nears it instead
// of running into it and stopping dead: stopped, it held still until the next page landed, a freeze of its own (prototype, one
// renderer: 83 ms on a 25-page flick where the unpaced view had none).
const APPROACH_MS = 60;
// What is owed is paid at most this many viewports a frame (of 60 Hz) beyond the wheel's own step since the last frame.
const CATCH_UP_VIEWPORTS = 1;
// The view follows the wheel exactly (or pays what it owes at once) only while the pictures reach this far past where it is going,
// beyond the wheel's own step: followed right up to the edge of its pictures, the next event found no room and the view held a
// frame, then a page landed and it jumped two steps (four renderers, five 12-page swipes: 0, 939, 0, 578 px against the wheel's
// steady ~300, velocity jitter p95 16 where the unpaced view had 1.1).
const CUSHION_VIEWPORTS = 0.25;
// A paced step grows at most this much a frame (or to this much of a viewport): a page landing after a slow stretch otherwise
// threw the view a page at once.
const SPEED_GROWTH = 2, SPEED_FLOOR_VIEWPORTS = 0.1;
// The pacing is bounded in TIME: the view is never further behind the wheel than where the wheel had taken it this long before,
// so it arrives at most this long after the last wheel event, however fast the wheel ran and however few renderers draw. Past
// that, it moves on through pages with no picture yet, as the wheel moved, and the pages are drawn where it lands, as in Chrome's
// own viewer. Bounded only by the pictures, a wheel spun at 4.4 pages an event for 1.5 s (~400 pages) left the view ~300 pages
// behind, gliding on 4.5 s after the input stopped on four renderers and 8.5 s on one, where Chrome's viewer arrived 0.65-0.9 s
// after it; bounded, the view arrives 0.56-0.59 s after it on every profile (the bound, plus the resampler's frame and the last
// present). Shorter would cut into a hard flick on one renderer, whose paced view trails its wheel by up to ~0.6 s at the swipe's
// middle and still arrives 35-50 ms after its last event (flick60, 2 GB profile): the bound then carries it a few pages onto bare paper.
const MAX_LAG_MS = 500;
// Held this long with nothing landing (a renderer being replaced, a page that takes seconds), the view moves on without pictures,
// as the wheel moved from where the view is: it lags the wheel by no more than it does now. (It used to move on a viewport a
// frame, which a white page at a stride's phase shows as a still screen, then a jump.)
const MAX_HOLD_MS = 250;
const FRAME_MS = 1000 / 60;

/** The top nearest `goal` the view can reach from `from` with a picture in it all the way: through the run of pictured pages the
 *  view is on, as long as each overlaps the next by the margin. Null when the view is already on bare paper. */
function pacedTop(stack: Readonly<PageStack>, pictured: { has(page: number): boolean }, from: number, goal: number, height: number): number | null {
    const rects = stack.rects;
    const margin = (index: number) => Math.min(height * MARGIN_VIEWPORTS, rects[index].height / 2);
    // The highest top at which `margin` of the page shows at the view's bottom, and the lowest at which it shows at its top.
    const lo = (index: number) => rects[index].y + margin(index) - height;
    const hi = (index: number) => rects[index].y + rects[index].height - margin(index);
    let reach: number | null = null;
    if (goal > from) {
        for (let index = Math.max(0, pageAt(stack, from) - 1); index < rects.length; index++) {
            if (lo(index) > (reach ?? from)) break;
            if (pictured.has(index) && hi(index) >= from) reach = Math.max(reach ?? from, hi(index));
        }
        return reach === null ? null : Math.min(goal, Math.max(from, reach));
    }
    for (let index = Math.min(rects.length - 1, pageAt(stack, from + height) + 1); index >= 0; index--) {
        if (hi(index) < (reach ?? from)) break;
        if (pictured.has(index) && lo(index) <= from) reach = Math.min(reach ?? from, lo(index));
    }
    return reach === null ? null : Math.max(goal, Math.min(from, reach));
}

/** A wheel scroll paced by what the view can show (see above). Only the wheel is paced: keys, the scrollbar, links, find and zoom
 *  go where they are sent, and any of them (any move of the camera this did not make) ends what is owed. */
export class WheelPace {
    private debt = 0;
    private shown: number | null = null;
    private zoom = 0;
    private step = 0;
    private wheeled = 0;
    private frameAt: number | null = null;
    private heldAt: number | null = null;
    // While something is owed: the newest top the time bound has passed (at first where the view was when it began) and when the
    // wheel asked for it, each top asked for since with the frame time it was asked at (oldest first), which the bound reads; and
    // that bound, which a hold lowers to the lag the view had then.
    private origin = 0;
    private originAt: number | null = null;
    private asked: Array<{ readonly at: number; readonly top: number }> = [];
    private lagBound = MAX_LAG_MS;
    // Whether the time bound has carried the view in this scroll, the last frame's time, and the route read from there.
    private bound = false;
    private boundAt = 0;
    private readonly routePoints: PaceRoutePoint[] = [];

    constructor(private readonly source: WheelPaceSource) {}

    /** World distance the wheel has asked for and the view has not shown yet (signed, + down). */
    owed(): number { return this.debt; }

    /** Once the time bound has carried the view in this scroll: the tops it will show next, as far as the wheel has
     *  asked, with how long until each, soonest first; empty otherwise. Valid until the next frame. */
    route(): readonly PaceRoutePoint[] {
        const points = this.routePoints;
        points.length = 0;
        if (!this.bound || !this.debt || this.shown === null) return points;
        const sign = Math.sign(this.debt);
        for (const entry of this.asked) {
            if (sign * (entry.top - this.shown) > 0) points.push({ top: entry.top, dueMs: entry.at + this.lagBound - this.boundAt });
        }
        return points;
    }

    reset(): void {
        this.debt = 0; this.shown = null; this.step = 0; this.wheeled = 0; this.frameAt = null; this.heldAt = null;
        this.asked.length = 0; this.lagBound = MAX_LAG_MS; this.bound = false;
    }

    /** A vertical wheel scroll of `delta` world units from the top `from`, taken in the frame at `now`: the top to show now. What it
     *  cannot show yet is owed. */
    wheel(from: number, delta: number, view: WheelPaceView, now: number): number {
        this.adopt(from, view);
        // A wheel turned the other way ends what is owed where the view is, as a finger landing on the trackpad stops its momentum
        // (which no event tells a page): paid on, the view went on the old way under a swipe back, by as much as it trailed.
        if (delta && this.debt && Math.sign(delta) !== Math.sign(this.debt)) this.reset();
        const goal = Math.max(view.minY, Math.min(view.maxY, from + this.debt + delta));
        // Nothing owed and pictures all the way, with room to spare: the view follows the wheel exactly, as an unpaced one does.
        if (!this.debt && this.clear(from, goal, Math.abs(delta), view)) { this.step = Math.abs(goal - from); return this.show(goal); }
        // Only what the view owes counts as the wheel's own step at the next frame: counted always, every step the view had followed
        // exactly summed into it (a whole reading session's), and the first owed frame took that sum as its stride, so it never
        // found its cushion (eased a quarter of its step where it could have followed the wheel) and lifted its speed limit.
        this.wheeled += Math.abs(delta);
        if (!this.debt) { this.origin = from; this.originAt = null; }
        this.debt = goal - from;
        if (this.debt) this.asked.push({ at: now, top: goal });
        // An owed scroll moves on the next frame (`frame`), once per frame however many wheel events arrived meanwhile.
        return this.show(from);
    }

    /** Once per frame while something is owed: the top to show, or null when nothing is owed. */
    frame(from: number, view: WheelPaceView, now: number): number | null {
        this.adopt(from, view);
        if (!this.debt) return null;
        const elapsed = this.frameAt === null ? FRAME_MS : Math.min(4 * FRAME_MS, Math.max(1, now - this.frameAt));
        this.frameAt = now;
        const frames = elapsed / FRAME_MS, wheeled = this.wheeled, sign = Math.sign(this.debt);
        this.wheeled = 0;
        const goal = from + this.debt, reach = this.reach(from, goal, view.height);
        let step: number;
        // On bare paper (the time bound or a hold moved it past its pictures, or they were let go) the view keeps the wheel's own
        // pace and pays nothing: paying a viewport a frame there crossed white pages a stride a frame, the still screen this pacing
        // exists to avoid; the time bound carries it on, and pictures landing under it take over.
        if (reach === null) step = Math.min(Math.abs(this.debt), wheeled);
        else if (this.clear(from, goal, wheeled, view)) step = Math.min(Math.abs(this.debt), wheeled + view.height * CATCH_UP_VIEWPORTS * frames);
        else step = Math.abs(reach - from) * (1 - Math.exp(-elapsed / APPROACH_MS));
        step = Math.min(step, Math.max(this.step * SPEED_GROWTH ** frames, wheeled, view.height * SPEED_FLOOR_VIEWPORTS * frames));
        const floor = this.floor(now), bound = sign * (floor - from);
        // Once the bound has carried the view (or it is on bare paper), its route stays for the rest of this scroll: read frame by
        // frame, it came and went whenever the view's own pace won by a pixel (on bare paper the wheel's pace, on a steady sweep the
        // bound's own), and the previews asked on it were cancelled (306 of 386, after 26 ms each).
        if (reach === null || bound > 0 && bound >= step) this.bound = true;
        this.boundAt = now;
        step = Math.max(step, bound);
        const top = this.bound ? this.rest(from + sign * step, floor, from, goal, view, now) : from + sign * step;
        // Held is the view standing still, judged after the bound: judged on its own pace, a view the bound carried over bare paper
        // after the wheel's last event (its own pace nothing) counted as held, and the bound was cut short under it each frame.
        if (Math.abs(top - from) * view.zoom < 1) {
            this.heldAt ??= now;
            if (now - this.heldAt > MAX_HOLD_MS) this.lagBound = Math.min(this.lagBound, now - this.askedAt(from, now));
        } else this.heldAt = null;
        this.step = Math.abs(top - from);
        this.debt = goal - top;
        if (Math.abs(this.debt) * view.zoom < 0.5) { this.debt = 0; return this.show(goal); }
        return this.show(top);
    }

    /** Where the wheel had taken the view `lagBound` before `now`: the view is never short of it. Read along the wheel's path between
     *  the frames it asked at, not frame by frame: 500 ms is 30 frames at 60 Hz, so the read point fell on an older frame's own
     *  time and vsync jitter of a fraction of a millisecond decided whether that frame's step counted now or a frame later, a
     *  step of nothing then a double one (a sweep on one renderer, canvas2d: 55 units then 5,417 against a steady ~2,700, which
     *  the screen showed as an 84 ms freeze and a 13-page jump). What is older is let go (the bound only ever shortens). */
    private floor(now: number): number {
        const before = now - this.lagBound;
        while (this.asked.length && this.asked[0].at <= before) {
            const entry = this.asked.shift()!;
            this.origin = entry.top; this.originAt = entry.at;
        }
        return this.along(before);
    }

    /** Where the wheel had taken the view at `at` (no earlier than the bound's last read), along its path between the frames it
     *  asked at; nothing is let go. */
    private along(at: number): number {
        let top = this.origin, time = this.originAt;
        for (const entry of this.asked) {
            if (entry.at > at) return time === null || entry.at <= time ? top : top + (entry.top - top) * (at - time) / (entry.at - time);
            top = entry.top; time = entry.at;
        }
        return top;
    }

    /** When the wheel's path reached `top`, the way the debt points (no later than the bound allows), read along it as `floor`
     *  reads it: the first frame that asked for a top at or past it moved the bound on by up to a frame more once a hold ended. */
    private askedAt(top: number, now: number): number {
        const sign = Math.sign(this.debt);
        let before = this.origin, time = this.originAt;
        for (const entry of this.asked) {
            if (sign * (entry.top - top) >= 0) {
                return time === null || sign * (entry.top - before) <= 0 ? entry.at
                    : time + (entry.at - time) * Math.max(0, Math.min(1, (top - before) / (entry.top - before)));
            }
            before = entry.top; time = entry.at;
        }
        return now - this.lagBound;
    }

    /** Where the view shows this frame once the bound carries it faster than a viewport a frame: `top` (never short of `floor`),
     *  or, where a page there has a picture, the nearest top at which such a page fills the view, no further ahead than the bound
     *  will be a frame from now (so the view shows each such page in up to two frames and stays within a frame of the bound).
     *  Why: at that pace no two frames show the same page, so a page is on screen for ONE frame, and on one renderer the
     *  route's previews landed 4-16 ms after their frame (11 of 49 in a 400-page sweep through the 820-page biology book, 15 more
     *  cancelled unlanded): the view crossed white pages in all but 13-41 of its ~89 frames; resting (with the route plan's
     *  queue and lead, `tileDemand.ts`), a drawn page is on screen in 58-74 of them, and on four renderers in 84-88 instead of 72-80.
     *  Slower than a viewport a frame, frames share what they show, and resting there would be seen as a stutter: the view keeps
     *  the bound's own pace. */
    private rest(top: number, floor: number, from: number, goal: number, view: WheelPaceView, now: number): number {
        const sign = Math.sign(goal - from), next = this.along(now + FRAME_MS - this.lagBound);
        if (!sign || sign * (next - floor) < view.height) return top;
        const pictured = this.source.pictured(), stack = this.source.stack();
        if (!pictured?.size || !stack.rects.length) return top;
        // The tops allowed this frame: never short of the bound or behind where the view is, never past the goal or a frame ahead.
        const near = sign > 0 ? Math.max(floor, from) : Math.min(floor, from);
        const far = sign > 0 ? Math.max(near, Math.min(goal, next)) : Math.min(near, Math.max(goal, next));
        const low = Math.min(near, far), high = Math.max(near, far), rects = stack.rects;
        const first = Math.max(0, pageAt(stack, low) - 1), last = Math.min(rects.length - 1, pageAt(stack, high + view.height) + 1);
        let best = top, distance = Infinity;
        for (let index = first; index <= last; index++) {
            if (!pictured.has(index)) continue;
            // The tops at which this page fills as much of the view as it can.
            const rect = rects[index], a = Math.min(rect.y, rect.y + rect.height - view.height), b = Math.max(rect.y, rect.y + rect.height - view.height);
            const lo = Math.max(a, low), hi = Math.min(b, high);
            if (lo > hi) continue;
            // The nearest to where the bound puts the view: it strays from the wheel's path only as far as a drawn page needs.
            const candidate = Math.max(lo, Math.min(hi, top));
            if (Math.abs(candidate - top) < distance) { best = candidate; distance = Math.abs(candidate - top); }
        }
        return best;
    }

    /** Whether the pictures reach past `goal` by the cushion (or to the end of the document), or the view is on bare paper. */
    private clear(from: number, goal: number, stride: number, view: WheelPaceView): boolean {
        if (goal === from) return true;
        const sign = Math.sign(goal - from), cushion = stride + view.height * CUSHION_VIEWPORTS;
        const beyond = Math.max(view.minY, Math.min(view.maxY, goal + sign * cushion));
        const reach = this.reach(from, beyond, view.height);
        return reach === null || reach === beyond;
    }

    /** How far the pictures carry the view toward `goal` (`goal` itself when there is nothing to pace by), or null on bare paper. */
    private reach(from: number, goal: number, height: number): number | null {
        if (goal === from) return goal;
        const pictured = this.source.pictured(), stack = this.source.stack();
        return pictured && pictured.size && stack.rects.length ? pacedTop(stack, pictured, from, goal, height) : goal;
    }

    // A view moved by anything else since this last placed it (a key, the scrollbar, a link, a zoom) owes nothing.
    private adopt(from: number, view: WheelPaceView): void {
        if (this.shown !== null && (Math.abs(from - this.shown) * view.zoom > 0.5 || view.zoom !== this.zoom)) this.reset();
        this.zoom = view.zoom;
    }

    private show(top: number): number {
        this.shown = top;
        if (!this.debt) { this.frameAt = null; this.heldAt = null; this.asked.length = 0; this.lagBound = MAX_LAG_MS; this.bound = false; }
        return top;
    }
}
