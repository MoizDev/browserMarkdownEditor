import { pageAt, WHEEL_STREAM_GAP_MS } from '../../platform/render';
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
// present), and under a steady wheel the bound is shed (below). Shorter would cut into a hard flick on one renderer, whose paced
// view trails its wheel by up to ~0.6 s at the swipe's middle and still arrives 35-50 ms after its last event (flick60, 2 GB
// profile): the bound then carries it a few pages onto bare paper.
const MAX_LAG_MS = 500;
// Once the bound carries the view under a wheel that is not slowing down (`steady`) and moves a viewport or more a frame, the lag
// is shed entirely, at this many ms of lag per ms (the view runs at twice the wheel's pace meanwhile), and the view then trails the
// wheel by at most a frame, only to rest on a drawn page (`frame`). Why: there, trailing buys no pictures. The renderers draw a
// fixed number of pages a second (one: 35-40 previews; four: ~150) while a steady wheel passes ~260 (a free-spinning wheel, the
// kit's 400-page sweep), so the share of frames that show a drawn page is set by how fast pictures land and the rest rule, not by
// how far behind the view is; the lag only made the view arrive late (0.55-0.58 s after the last wheel event on every profile, at
// DPR 1 where Chrome's viewer arrives 0.03-0.09 s after it). What the lag did buy, a known route for the renderers to draw ahead
// on, comes from the steady wheel's own pace instead (`route`). A flick's momentum slows (its events shrink ~16 % every 100 ms),
// and there the lag DOES buy pictures, the renderers catching up as it slows: on one renderer the paced view trails a 60-page flick
// by up to ~0.4-0.6 s and still arrives 35-50 ms after its last event, and a shorter bound carried it onto bare paper; such a wheel
// keeps the full bound.
const SHED_RATE = 1;
// The wheel is steady while it moved between this share and its inverse of the distance over the last `STEADY_WINDOW_MS` that it
// moved over the same time before: a flick's momentum moves ~0.77 of it (its events shrink ~16 % per 100 ms), a constant spin 1.0
// (± a few %). And the lag is shed only once the wheel has been steady for a whole window. Why both: judged on one frame and with
// no upper limit, a hard swipe landing on the last one's momentum read as steady for up to 300 ms (its fast start against the old
// momentum's tail, then its own first window), and the lag was shed under a swipe that then slowed (three 60-page swipes 600 ms
// apart, one renderer, DPR 2: shed in 3 of 3 runs, white paper 0.43-0.48 area·s where the trailing view had 0.31-0.35).
const STEADY_RATIO = 0.9, STEADY_WINDOW_MS = 150;
// A shed scroll ends once the wheel moves slower than this share of its fastest two windows since the lag was shed, or less than a
// viewport a frame, and the lag then grows back to the bound at `REGROW_RATE` ms per ms (the bound reads the wheel's path at half
// its pace meanwhile, so the view, paced by its pictures again, never stands still for them). Why: shed, the view is where the wheel
// is, and a wheel that slows passes through whole page strides a frame (3, 2, 1), where every frame shows a white page at the same
// place: a free-spinning wheel spun for 0.8 s and left to spin down (one renderer, DPR 2) froze 66-67 ms and jumped 6.1 pages in 3
// of 3 runs, where the trailing view had no freeze. Why not the full bound at once: the view, then paced only by its pictures,
// stood at their edge until a page landed (a sweep whose events came unevenly on one renderer, DPR 1: a 233 ms freeze). Two
// windows, not one: one event a frame late moves a 150 ms window's pace by ~11 % each way, and against the fastest such window a
// steady sweep's next one read 0.8 of it (one run of six, which then arrived 267 ms after its last event instead of 36-41).
const SHED_KEEP_RATIO = 0.8, REGROW_RATE = 0.5;
// Held this long with nothing landing (a renderer being replaced, a page that takes seconds), the view moves on without pictures,
// as the wheel moved from where the view is: it lags the wheel by no more than it does now. (It used to move on a viewport a
// frame, which a white page at a stride's phase shows as a still screen, then a jump.)
const MAX_HOLD_MS = 250;
const FRAME_MS = 1000 / 60;
// A frame carried a viewport or more over pages with no picture shows them as plain white, and where the view is wholly inside one
// page (a page is 1.9 viewports tall at the textbook's fit width) every such frame is the same white pane: a still screen while the
// wheel goes on, then a jump to the next drawn page. It happened whenever the step was near a whole number of page strides, as the
// shed catch-up's ~8.8 strides a frame is (the phase drifting 0.1-0.2 of a page a frame): one renderer, DPR 1, canvas2d, a 400-page
// sweep through the 820-page biology book, 2 of 9 runs still for 66-67 ms and then 22-31 pages beyond the wheel (Chrome's own
// viewer at worst 17.6; on WebGL2 1 of 5, 100 ms and 22 pages). So such a frame never repeats the last one's screen (`unstill`): it
// shows a page gap at least this share of the viewport from where the last frame showed one, and this share clear of the view's
// edges, where the gap is plain to see.
const GAP_MOVE_VIEWPORTS = 1 / 6, GAP_EDGE_VIEWPORTS = 1 / 8;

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
    // Whether the lag is being shed under a steady wheel (`SHED_RATE`), the wheel's path over the last few hundred ms (every top it
    // asked for, with the frame time; `steady` and the route's prediction read it), when it last asked, and the view's limits.
    private shedding = false;
    private lastFloor: number | null = null;
    private readonly path: Array<{ readonly at: number; readonly top: number }> = [];
    private wheelAt = Number.NEGATIVE_INFINITY;
    private heading = 0;
    private steadySince: number | null = null;
    private shedPeak = 0;
    // Whether the lag grows back after a shed scroll ended (`REGROW_RATE`): the scroll is kept, caught up or not, as when shedding.
    private regrowing = false;
    // Where the last frame showed page gaps (world units from the view's top) when it showed no picture, else null (see `unstill`).
    private lastGaps: number[] | null = null;
    // How far the last frame was held back over bare paper (`unstill`), paid back in the next.
    private heldBack = 0;
    private minY = Number.NEGATIVE_INFINITY;
    private maxY = Number.POSITIVE_INFINITY;

    constructor(private readonly source: WheelPaceSource) {}

    /** World distance the wheel has asked for and the view has not shown yet (signed, + down). */
    owed(): number { return this.debt; }

    /** Whether the wheel's motion is shown as it arrives (`WheelResample.flush`) instead of resampled to even steps: once the lag is
     *  shed (see `SHED_RATE`) the view moves a viewport or more a frame and the rest rule sets its steps, and the resampler only
     *  held the last event a frame: the sweep arrived 50-68 ms after it, now 33-62 (Chrome's viewer 27-93). The cost: a frame the
     *  input skipped repeats (one screen-measured 67 ms hold in 36 sweeps; Chrome's viewer holds 67-100 ms in every one). Only
     *  while the wheel goes on (`now`, the frame's time): a shed scroll the view caught up with lasts until the next wheel event,
     *  which would otherwise begin the next swipe, however much later, unresampled. */
    unresampled(now: number): boolean { return this.shedding && now - this.wheelAt <= WHEEL_STREAM_GAP_MS; }

    /** Once the time bound has carried the view in this scroll: the tops it will show next, as far as the wheel has
     *  asked, with how long until each, soonest first, and while the lag is shed under a steady wheel, on along the wheel's own
     *  pace for as long as the bound used to trail it; empty otherwise. Valid until the next frame. */
    route(): readonly PaceRoutePoint[] {
        const points = this.routePoints;
        points.length = 0;
        if (!this.bound || this.shown === null) return points;
        if (!this.shedding) {
            // Regrowing, the bound reads the path slower than it will once the lag is back (`dueIn`), so the dues are its own.
            if (!this.debt) return points;
            const sign = Math.sign(this.debt);
            for (const entry of this.asked) {
                if (sign * (entry.top - this.shown) > 0) points.push({ top: entry.top, dueMs: this.dueIn(entry.at) });
            }
            return points;
        }
        // Shedding, a top is on screen from when the bound reaches it until a frame later (the view may rest a frame behind the
        // bound, `frame`): its due is that last frame, as a top a frame ahead of the bound was before (`tileDemand.ts` asks a
        // preview only if it lands a frame before its due). And with the lag shed, the bound knows no more of the route than the
        // wheel has asked, and the renderers could not draw ahead of it: every page went by as paper. A steady wheel goes on at
        // its pace, so the tops it will ask for are read off that pace, a frame apart, for as long as the full bound knew them;
        // where it stops or slows instead, they are only previews not shown. Shed, the view is often exactly where the wheel is,
        // owing nothing: the route goes on while the wheel moved this frame or the last (its frames read `performance.now`, the
        // frame clock), and ends with it, or the previews read past where it stopped held the renderers from the page it stopped on.
        const live = performance.now() - this.wheelAt <= 2 * FRAME_MS;
        if (!this.debt && !live) return points;
        for (const entry of this.asked) {
            const dueMs = this.dueIn(entry.at) + FRAME_MS;
            if (dueMs > 0) points.push({ top: entry.top, dueMs });
        }
        const newest = this.path[this.path.length - 1], rate = newest ? this.rate(newest.at) : 0;
        if (!live || !newest || !rate || this.debt && Math.sign(rate) !== Math.sign(this.debt)) return points;
        for (let frames = 1; ; frames++) {
            const at = newest.at + frames * FRAME_MS, dueMs = this.dueIn(at) + FRAME_MS;
            if (dueMs > MAX_LAG_MS) break;
            const top = Math.max(this.minY, Math.min(this.maxY, newest.top + rate * frames * FRAME_MS));
            points.push({ top, dueMs, read: true });
            if (top === this.minY || top === this.maxY) break;
        }
        return points;
    }

    reset(): void {
        this.debt = 0; this.shown = null; this.step = 0; this.wheeled = 0; this.frameAt = null; this.heldAt = null;
        this.asked.length = 0; this.lagBound = MAX_LAG_MS; this.bound = false; this.shedding = false; this.path.length = 0;
        this.lastFloor = null; this.steadySince = null; this.shedPeak = 0; this.regrowing = false;
        this.lastGaps = null; this.heldBack = 0;
    }

    /** A vertical wheel scroll of `delta` world units from the top `from`, taken in the frame at `now`: the top to show now. What it
     *  cannot show yet is owed. */
    wheel(from: number, delta: number, view: WheelPaceView, now: number): number {
        this.adopt(from, view);
        // A view that caught up with a shedding (or regrowing) scroll keeps its state (`show`) only while the wheel goes on: a pause
        // ends it.
        const kept = this.shedding || this.regrowing;
        if (kept && !this.debt && now - this.wheelAt > WHEEL_STREAM_GAP_MS) this.reset();
        // A wheel turned the other way ends what is owed where the view is, as a finger landing on the trackpad stops its momentum
        // (which no event tells a page): paid on, the view went on the old way under a swipe back, by as much as it trailed.
        // So does one turned the other way under a shed scroll that has caught up with it (owing nothing, `show`).
        if (delta && (this.debt ? Math.sign(delta) !== Math.sign(this.debt) : kept && Math.sign(delta) !== this.heading)) this.reset();
        if (delta) this.heading = Math.sign(delta);
        const goal = Math.max(view.minY, Math.min(view.maxY, from + this.debt + delta));
        this.wheelAt = now; this.minY = view.minY; this.maxY = view.maxY;
        this.path.push({ at: now, top: goal });
        while (this.path.length > 2 && this.path[1].at <= now - 2 * STEADY_WINDOW_MS) this.path.shift();
        // How long the wheel has been steady is read off its own motion, from before the bound carries the view: counted from then, a
        // steady sweep shed ~150 ms later, and its catch-up at twice its pace fell where the one renderer had nothing drawn ahead
        // (3 of 26 sweeps through the biology book on one renderer went white for 66-100 ms and jumped 31-44 pages; 0 of 15 shed at
        // once, with no such count).
        if (!this.shedding) this.steadySince = this.steady(view.height) ? this.steadySince ?? now : null;
        else {
            const pace = Math.abs(this.pathAt(now) - this.pathAt(now - 2 * STEADY_WINDOW_MS)) / (2 * STEADY_WINDOW_MS);
            this.shedPeak = Math.max(this.shedPeak, pace);
            if (pace * FRAME_MS < view.height || pace < SHED_KEEP_RATIO * this.shedPeak) this.unshed();
        }
        // Nothing owed and pictures all the way, with room to spare: the view follows the wheel exactly, as an unpaced one does. Not
        // once shedding (the view at the wheel already): that skipped `frame`, whose time the route's dues are read from, and with
        // the previews read ahead landed past the wheel the route ran 70-230 ms late, asked for pages the view had passed, and the
        // 400-page sweep on one renderer went by as paper from 1.1 s to its end (blank·s 0.65 where 0.26-0.29 otherwise).
        if (!this.debt && !this.shedding && !this.regrowing && this.clear(from, goal, Math.abs(delta), view)) {
            // Pictures all the way: what `unstill` compares the next owed frame with is no longer on screen.
            this.step = Math.abs(goal - from); this.lastGaps = null;
            return this.show(goal);
        }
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
        if (this.shedding) this.lagBound = Math.max(0, this.lagBound - SHED_RATE * elapsed);
        else if (this.regrowing) {
            this.lagBound = Math.min(MAX_LAG_MS, this.lagBound + REGROW_RATE * elapsed);
            this.regrowing = this.lagBound < MAX_LAG_MS;
        }
        const frames = elapsed / FRAME_MS, wheeled = this.wheeled, sign = Math.sign(this.debt), heldBack = this.heldBack;
        this.wheeled = 0; this.heldBack = 0;
        const goal = from + this.debt, reach = this.reach(from, goal, view.height);
        let step: number;
        // On bare paper (the time bound or a hold moved it past its pictures, or they were let go) the view keeps the wheel's own
        // pace and pays nothing: paying a viewport a frame there crossed white pages a stride a frame, the still screen this pacing
        // exists to avoid; the time bound carries it on, and pictures landing under it take over.
        // What `unstill` held back last frame is paid now: kept, it was lag that bare paper never pays (a spin-down arrived a median
        // 213 ms after its last event instead of 189).
        if (reach === null) step = Math.min(Math.abs(this.debt), wheeled + heldBack);
        else if (this.clear(from, goal, wheeled, view)) step = Math.min(Math.abs(this.debt), wheeled + view.height * CATCH_UP_VIEWPORTS * frames);
        else step = Math.abs(reach - from) * (1 - Math.exp(-elapsed / APPROACH_MS));
        const limit = Math.max(this.step * SPEED_GROWTH ** frames, wheeled + heldBack, view.height * SPEED_FLOOR_VIEWPORTS * frames);
        step = Math.min(step, limit);
        const floor = this.floor(now), bound = sign * (floor - from);
        // Once the bound has carried the view (or it is on bare paper), its route stays for the rest of this scroll: read frame by
        // frame, it came and went whenever the view's own pace won by a pixel (on bare paper the wheel's pace, on a steady sweep the
        // bound's own), and the previews asked on it were cancelled (306 of 386, after 26 ms each).
        if (reach === null || bound > 0 && bound >= step) this.bound = true;
        if (this.bound && !this.shedding && this.steadySince !== null && now - this.steadySince >= STEADY_WINDOW_MS) {
            this.shedding = true; this.regrowing = false;
        }
        this.boundAt = now;
        step = Math.max(step, bound);
        let top = from + sign * step;
        // The tops the view may rest on (see `rest`): from the bound to where it will be a frame from now, or, shedding, from where
        // it was a frame ago to the bound. Shed, the bound IS the wheel, and the view stays a frame behind it only on a page with a
        // picture: rested a frame ahead of a bound kept a frame behind the wheel, it arrived a frame after the wheel did (a frame
        // more where the resampler had held the last event a frame), and resting a frame AHEAD of a bound at the wheel would
        // overshoot where the wheel stops. Slower than a viewport a frame, frames share what they show and resting would stutter:
        // the view keeps the bound's pace (shed: the wheel's).
        const [restFrom, restTo] = this.shedding ? [this.lastFloor ?? floor, floor] : [floor, this.along(now + FRAME_MS - this.lagBound)];
        // Only while the bound leads the view: one its pictures carried past where the bound will be (the lag growing back, `unshed`,
        // the view starts at the wheel) rested on its own top, standing still at the edge of its pictures where it would have eased
        // toward it, until the bound caught up (a wheel left to spin down, one renderer: 66-67 ms still in 2 of 3 runs).
        let placed = false;
        if (this.bound && sign * (restTo - restFrom) >= view.height && sign * (restTo - from) > 0) {
            const [low, high] = this.window(restFrom, restTo, from, goal), rested = this.rest(top, low, high, view);
            // With no picture to rest on, a view its own pace carried past the rest window (the lag growing back) is placed as
            // elsewhere: kept to that window, it could not move at all there and showed the same white pane as the frame before
            // (a wheel left to spin down, one renderer, DPR 2: once in nearly every run, the view 3.3-3.9 viewports past a window
            // 0.1-0.5 viewports wide).
            if (rested !== top || top >= low && top <= high) { top = this.unstill(rested, low, high, from, goal, view); placed = true; }
        }
        if (!placed) {
            // Elsewhere (the wheel's own pace over bare paper, the lag growing back) a frame that would repeat a white screen holds
            // back by up to half its step, never short of the bound: a wheel left to spin down crossed bare paper at 2.3, 2.2, 2.1,
            // 1.9 page strides a frame, the same white page for 67 ms, then 6 pages on (one renderer, DPR 2, 5 of 28 runs). Never
            // ahead: carried past the first page drawn under it, the view stayed on bare paper at the wheel's pace to the end of
            // the spin-down instead of easing onto its pictures (white paper 0.8 area·s instead of 0.5, 3 of 7 runs). On bare paper
            // the next frame pays back what this one held (`heldBack`).
            const half = Math.abs(top - from) / 2;
            const [low, high] = this.window(sign > 0 ? Math.max(floor, top - half) : Math.min(floor, top + half), top, from, goal);
            const natural = top;
            top = this.unstill(top, low, high, from, goal, view);
            if (reach === null) this.heldBack = Math.abs(natural - top);
        }
        this.lastFloor = this.shedding ? floor : null;
        // Held is the view standing still, judged after the bound: judged on its own pace, a view the bound carried over bare paper
        // after the wheel's last event (its own pace nothing) counted as held, and the bound was cut short under it each frame.
        if (Math.abs(top - from) * view.zoom < 1) {
            this.heldAt ??= now;
            if (now - this.heldAt > MAX_HOLD_MS) { this.lagBound = Math.min(this.lagBound, now - this.askedAt(from, now)); this.regrowing = false; }
        } else this.heldAt = null;
        this.step = Math.abs(top - from);
        this.debt = goal - top;
        if (Math.abs(this.debt) * view.zoom < 0.5) { this.debt = 0; return this.show(goal); }
        return this.show(top);
    }

    /** Ends a shed scroll under a wheel that slowed (see `SHED_KEEP_RATIO`): the lag grows back from what is left of it. */
    private unshed(): void {
        this.shedding = false; this.steadySince = null; this.shedPeak = 0; this.lastFloor = null; this.regrowing = true;
    }

    /** How long until the bound reads the wheel's path at the frame time `at`: the bound reads a frame's worth of it a frame, while
     *  shedding the lag (1 + `SHED_RATE`) of it until the lag is gone, and while regrowing it (1 - `REGROW_RATE`) until it is back. */
    private dueIn(at: number): number {
        const ahead = at - (this.boundAt - this.lagBound);
        if (!this.shedding && !this.regrowing) return ahead;
        const rate = this.shedding ? SHED_RATE : -REGROW_RATE;
        const changeFor = (this.shedding ? this.lagBound : MAX_LAG_MS - this.lagBound) / Math.abs(rate), read = (1 + rate) * changeFor;
        return ahead <= read ? ahead / (1 + rate) : changeFor + ahead - read;
    }

    /** The wheel's top on its path at the frame time `at`, between the frames it asked at (its first top before them). */
    private pathAt(at: number): number {
        const path = this.path;
        let index = path.length - 1;
        while (index > 0 && path[index - 1].at >= at) index--;
        const after = path[index], before = path[index - 1];
        if (!before || at >= after.at) return after.top;
        return before.top + (after.top - before.top) * Math.max(0, Math.min(1, (at - before.at) / (after.at - before.at)));
    }

    /** The wheel's pace (world units a ms) over the last `STEADY_WINDOW_MS` before `at`. */
    private rate(at: number): number {
        return (this.pathAt(at) - this.pathAt(at - STEADY_WINDOW_MS)) / STEADY_WINDOW_MS;
    }

    /** Whether the wheel moves a viewport or more a frame and is neither slowing down nor speeding up (see `SHED_RATE`): its path
     *  reaches back two windows, and it went between `STEADY_RATIO` and its inverse as far, the same way, over the last as over the
     *  one before. */
    private steady(height: number): boolean {
        const newest = this.path[this.path.length - 1];
        if (!newest || this.path[0].at > newest.at - 2 * STEADY_WINDOW_MS) return false;
        const last = this.rate(newest.at), before = this.rate(newest.at - STEADY_WINDOW_MS);
        return Math.abs(last) * FRAME_MS >= height && Math.sign(last) === Math.sign(before) && Math.abs(last) >= STEADY_RATIO * Math.abs(before) &&
            STEADY_RATIO * Math.abs(last) <= Math.abs(before);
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

    /** Where the view shows this frame once the bound carries it faster than a viewport a frame: `top`, or, where a page between
     *  `low` and `high` (`window`) has a picture, the nearest top at which such a page fills the view: from the bound to where it
     *  will be a frame from now, or, with the lag shed, from where the bound was a frame ago to the bound (so the view shows each
     *  such page in up to two frames and stays within a frame of the bound).
     *  Why: at that pace no two frames show the same page, so a page is on screen for ONE frame, and on one renderer the
     *  route's previews landed 4-16 ms after their frame (11 of 49 in a 400-page sweep through the 820-page biology book, 15 more
     *  cancelled unlanded): the view crossed white pages in all but 13-41 of its ~89 frames; resting (with the route plan's
     *  queue and lead, `tileDemand.ts`), a drawn page is on screen in 58-74 of them, and on four renderers in 84-88 instead of 72-80.
     *  Slower than a viewport a frame, frames share what they show, and resting there would be seen as a stutter: the view keeps
     *  the bound's own pace. */
    private rest(top: number, low: number, high: number, view: WheelPaceView): number {
        const pictured = this.source.pictured(), stack = this.source.stack();
        if (!pictured?.size || !stack.rects.length) return top;
        const rects = stack.rects;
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

    /** The tops a frame may show between `back` and `ahead` (see `rest`), low to high: never short of `back` or behind where the view
     *  is, never past the goal or `ahead`. */
    private window(back: number, ahead: number, from: number, goal: number): [number, number] {
        const sign = Math.sign(goal - from) || 1;
        const near = sign > 0 ? Math.max(back, from) : Math.min(back, from);
        const far = sign > 0 ? Math.max(near, Math.min(goal, ahead)) : Math.min(near, Math.max(goal, ahead));
        return [Math.min(near, far), Math.max(near, far)];
    }

    /** The page gaps a view at `top` shows clear of its edges (world units from its top, top to bottom), or null when it shows a
     *  page with a picture (or there is nothing to pace by). */
    private gapsAt(top: number, view: WheelPaceView): number[] | null {
        const pictured = this.source.pictured(), stack = this.source.stack(), rects = stack.rects;
        if (!pictured || !rects.length) return null;
        const edge = view.height * GAP_EDGE_VIEWPORTS, gaps: number[] = [];
        const first = pageAt(stack, Math.max(0, top)), last = pageAt(stack, Math.max(0, top + view.height));
        for (let index = first; index <= last; index++) {
            const rect = rects[index];
            if (rect.y < top + view.height && rect.y + rect.height > top && pictured.has(index)) return null;
            if (index > first) {
                const offset = (rects[index - 1].y + rects[index - 1].height + rect.y) / 2 - top;
                if (offset >= edge && offset <= view.height - edge) gaps.push(offset);
            }
        }
        return gaps;
    }

    /** Where a frame moved a viewport or more shows: `top`, or, when that shows no picture and the same screen as the last frame
     *  (no page gap in either, or each gap within `GAP_MOVE_VIEWPORTS` of where it was), the nearest top between `low` and `high` at
     *  which it does not (see `GAP_MOVE_VIEWPORTS`). */
    private unstill(top: number, low: number, high: number, from: number, goal: number, view: WheelPaceView): number {
        const last = this.lastGaps, gaps = this.gapsAt(top, view);
        this.lastGaps = gaps;
        // A view held where it was (resting on a picture, or the wheel sent nothing this frame) shows what it showed: that is no
        // freeze. Nor is the view arriving where the wheel stopped, which it would only reach a frame later (a sweep arrived a median
        // 44 ms after its last event instead of 37).
        if (!gaps || !last || Math.abs(top - from) < view.height || Math.abs(goal - top) * view.zoom < 0.5) return top;
        if (!this.sameScreen(gaps, last, view)) return top;
        const stack = this.source.stack(), rects = stack.rects;
        // A pixel past each limit `gapsAt` and `sameScreen` read: a top placed exactly on one (a gap on the view's edge band, or
        // exactly a move from where the last frame showed it) passed or failed it by float rounding, half the time each (measured:
        // 50 % of such tops), and every candidate is such a top.
        const edge = view.height * GAP_EDGE_VIEWPORTS + 1 / view.zoom, move = view.height * GAP_MOVE_VIEWPORTS + 1 / view.zoom;
        let best = top, distance = Infinity;
        const firstPage = Math.max(1, pageAt(stack, Math.max(0, low))), lastPage = pageAt(stack, Math.max(0, high + view.height));
        for (let index = firstPage; index <= lastPage; index++) {
            // The tops at which this gap shows clear of the view's edges, and of where the last frame showed one.
            const gap = (rects[index - 1].y + rects[index - 1].height + rects[index].y) / 2;
            const lo = Math.max(low, gap - view.height + edge), hi = Math.min(high, gap - edge);
            if (lo > hi) continue;
            for (const want of [top, ...last.flatMap(offset => [gap - offset - move, gap - offset + move])]) {
                const candidate = Math.max(lo, Math.min(hi, want));
                if (Math.abs(candidate - top) >= distance) continue;
                const shown = this.gapsAt(candidate, view);
                if (shown && this.sameScreen(shown, last, view)) continue;
                best = candidate; distance = Math.abs(candidate - top);
            }
        }
        if (best !== top) this.lastGaps = this.gapsAt(best, view);
        return best;
    }

    /** Whether two frames with no picture look the same: no gap in either, or each gap within `GAP_MOVE_VIEWPORTS` of the other's. */
    private sameScreen(a: readonly number[], b: readonly number[], view: WheelPaceView): boolean {
        const move = view.height * GAP_MOVE_VIEWPORTS;
        return a.length === b.length && a.every((offset, index) => Math.abs(offset - b[index]) < move);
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
        if (!this.debt) {
            this.frameAt = null; this.heldAt = null;
            // Shed to a frame, the view shows where the wheel is in any frame in which it moved less than a viewport, and the next
            // frame's motion must not start a new scroll (paced again by the pictures, half a second of crawling to rebuild a lag
            // that buys nothing): the scroll goes on until the wheel pauses (`wheel`) or anything else moves the view (`adopt`). So
            // does one whose lag grows back (`unshed`): started anew, it stood at the edge of its pictures, as the full bound did.
            if (!this.shedding && !this.regrowing) { this.asked.length = 0; this.lagBound = MAX_LAG_MS; this.bound = false; }
        }
        return top;
    }
}
