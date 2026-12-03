// Why wheel motion is resampled to the frame. A trackpad makes its scroll events evenly (60 Hz, each stamped by the platform when
// it was made), but they reach the page through the browser's input queue, which hands them to the main thread just before a
// frame: an event that arrives a moment late waits for the next one. Where that moment sits near the frame boundary, frames get
// two events' motion, then none, and a view that moves by the events each frame received judders at a steady swipe (measured,
// the 820-page textbook at DPR 1 on canvas2d, five 12-page swipes: event stamps 15-18 ms apart throughout, but 11 % of them
// reached the page in the same frame as the one before and the next frame had none, steps 596 then 0 px where the wheel moved
// ~300 a frame). The same beat comes from a 120 Hz display fed 60 Hz trackpad events, or any irregular delivery.
//
// So the view does not show "what arrived since the last frame". It shows the wheel's cumulative motion as a curve over the
// events' own times (their platform stamps, steadied: see `push`), read at the frame's time less a delivery delay: equal motion
// in equal time gives equal steps. The delay is learned per swipe. It starts as the first event's own age, so that event moves
// the view in the frame it reaches, as before; it grows when an event turns up too late for a frame that needed it, by what that
// frame lacked and by at most a little over one frame, and relaxes again once no event has needed it for a while. Nothing is
// predicted: the curve is never read past the newest event that has arrived, so a swipe's end stops where the wheel did, no later
// than its last event plus that delay.
//
// The frame that lacked an event is the one that teaches the delay, so `take` must run in EVERY frame while the swipe is `live`,
// not only while some motion is still to show: run only then, a frame that had shown all it had received did not run it, the next
// arrival was compared with the frame before that, and a late event counted as late only once the steadied stamps happened to
// leave some motion pending. A swipe fed fewer events than frames (a 120 Hz screen fed 60 Hz trackpad events; measured with events
// at half the 60 Hz frame rate, five 12-page swipes through the 820-page textbook at DPR 1) began with 8-10 frames stepping 1142,
// 0, 1071, 0, 1003, 0 px, its fastest, where every frame now steps evenly from the first (573, 569, 542 ...).

/** How long a pause in the wheel's events starts a new swipe, ms: the next event then moves the view at once, never spread back
 *  over the pause (a mouse wheel's notches, a new swipe after a still one). Longer than any trackpad stream's gaps (16.7 ms). */
export const WHEEL_STREAM_GAP_MS = 50;
/** The delivery delay may grow at most this many intervals past the swipe's quickest delivery (frames or events, whichever are
 *  further apart: on a 120 Hz screen fed 60 Hz events, one late event needs a whole event interval): one late event costs one
 *  interval of smoothing; a main thread blocked for 100 ms must not add 100 ms of lag to the rest of the swipe. */
const MAX_EXTRA_INTERVALS = 1.25;
/** When the curve's read point falls behind where it should be by more than this many frames (a blocked main thread delivered a
 *  burst of events at once), it jumps there, as the unresampled view did, rather than playing the burst back late. */
const CATCH_UP_FRAMES = 3;
/** Short of that, it closes the distance at most this fast, input time per frame time: a delay that shrank does not jump. */
const CATCH_UP_RATE = 1.5;
/** A delay no event has needed for this long relaxes back to what the events since need, closing it at this rate (input time runs
 *  this much faster than the frames, too little to see in the steps): kept for the rest of the swipe, a single late event in five
 *  swipes made the view trail the wheel a frame more to their end (measured: the last move 41-50 ms after the last event against
 *  19-34 unresampled). */
const RELAX_AFTER_MS = 1000;
const RELAX_RATE = 0.1;

interface WheelSample {
    /** The platform's timestamp of the event (`event.timeStamp`), on the frame clock. */
    readonly t: number;
    /** The time over which its motion happened: since the event before it, or none at the start of a swipe. */
    readonly span: number;
    readonly dx: number;
    readonly dy: number;
    /** The frame time at which it was first taken into a frame, once it has been. */
    seen: number | null;
}

/** A frame's share of the wheel's motion, in the units the events were given in. */
export interface WheelStep {
    readonly dx: number;
    readonly dy: number;
}

/** Wheel motion resampled to frame time (see above). Feed it every scroll event with `push`; once per frame `take` returns the
 *  motion to apply in that frame. The motion is never more or less than the wheel's: only when it is shown changes. */
export class WheelResample {
    // Events not yet wholly shown, oldest first, and how much of the oldest has been.
    private samples: WheelSample[] = [];
    private shownX = 0;
    private shownY = 0;
    // The input time the view shows, the delay it is read at behind the frame, the swipe's quickest delivery, the last frame.
    private clock: number | null = null;
    private delay = 0;
    private floor = 0;
    // The delay each recent event asked for, with the frame time it was asked at, oldest first.
    private needs: Array<{ readonly at: number; readonly delay: number }> = [];
    private lastFrame: number | null = null;
    private interval = 1000 / 60;
    // The newest raw stamp, the stream's steady clock at its newest event, and the stream's event interval.
    private lastEvent = Number.NEGATIVE_INFINITY;
    private lastTime: number | null = null;
    private eventInterval = 1000 / 60;

    /** True while some of the wheel's motion has not been shown yet. */
    pending(): boolean { return this.samples.length > 0; }

    /** Vertical motion not shown yet, signed. */
    pendingY(): number {
        let total = -this.shownY;
        for (const sample of this.samples) total += sample.dy;
        return total;
    }

    /** True while a swipe is live: some of its motion is not shown yet, or its last event is so recent that the next one would
     *  continue it. Every frame while live calls `take` (see above). `now` is the frame's time. */
    live(now: number): boolean { return this.samples.length > 0 || now - this.lastEvent <= WHEEL_STREAM_GAP_MS; }

    /** Forgets what has not been shown (a press stopped the motion, the view went away): the next event starts a new swipe. */
    reset(): void {
        this.samples = []; this.shownX = 0; this.shownY = 0; this.clock = null; this.lastFrame = null;
        this.lastEvent = Number.NEGATIVE_INFINITY; this.lastTime = null;
    }

    push(timeStamp: number, dx: number, dy: number): void {
        if (!Number.isFinite(dx) || !Number.isFinite(dy) || (!dx && !dy)) return;
        // No event was made after it was handled: a stamp from the future (another clock) would keep the swipe `live`, and the pane
        // asking for frames, for as long as it stayed ahead.
        const stamp = Number.isFinite(timeStamp) ? Math.min(timeStamp, performance.now()) : performance.now(), gap = stamp - this.lastEvent;
        this.lastEvent = Math.max(stamp, this.lastEvent);
        if (!(gap <= WHEEL_STREAM_GAP_MS) || this.lastTime === null) {
            this.lastTime = stamp;
            this.samples.push({ t: stamp, span: 0, dx, dy, seen: null });
            return;
        }
        // The curve runs on the stream's own steady clock, not the raw stamps: a device makes its events at a fixed rate, but the stamp
        // is taken where the event entered the browser, which a busy machine shifts by a few ms either way. Read raw, that jitter
        // became uneven steps where delivery was even, one event a frame (measured: stamps 18.3, 16.2, 13.6, 17.4 ms apart gave steps
        // 544, 597, 601, 522 px where the wheel's own decreased steadily 600 → 527). So each event's time is the stream's last time plus
        // its interval (counted twice or more for events the browser merged into one), pulled a fifth of the way toward its stamp and
        // never more than half an interval from it, which follows a real change of phase within a few events.
        if (gap > 2 && gap < this.eventInterval * 1.5) this.eventInterval += (gap - this.eventInterval) * 0.1;
        const steps = Math.max(1, Math.round((stamp - this.lastTime) / this.eventInterval));
        const predicted = this.lastTime + steps * this.eventInterval, half = this.eventInterval / 2;
        const t = Math.max(this.lastTime, Math.min(stamp + half, Math.max(stamp - half, predicted + (stamp - predicted) * 0.2)));
        this.samples.push({ t, span: t - this.lastTime, dx, dy, seen: null });
        this.lastTime = t;
    }

    /** The motion to show in the frame at `now` (the frame's timestamp, on the events' clock), or null when there is none. */
    take(now: number): WheelStep | null {
        const previous = this.lastFrame;
        this.lastFrame = now;
        if (previous !== null && now - previous > 4 && now - previous < 50) this.interval += (now - previous - this.interval) * 0.25;
        if (!this.samples.length) return null;
        // The start of a swipe among the events this frame takes in: shown in this very frame, whatever the delay.
        let startAt: number | null = null;
        for (const sample of this.samples) {
            if (sample.seen !== null) continue;
            sample.seen = now;
            const age = now - sample.t;
            if (!sample.span || this.clock === null) {
                startAt = sample.t; this.floor = age; this.delay = age; this.clock = sample.t - sample.span; this.needs = [];
                continue;
            }
            this.floor = Math.min(this.floor, age);
            // The frame before this one read the curve at `previous - delay`; had that been past the start of this event's motion,
            // it lacked this event. The delay this asks for keeps the next such frame from lacking it.
            if (previous !== null) this.needs.push({ at: now, delay: previous - (sample.t - sample.span) });
        }
        while (this.needs.length && now - this.needs[0].at > RELAX_AFTER_MS) this.needs.shift();
        const cap = this.floor + MAX_EXTRA_INTERVALS * Math.max(this.interval, this.eventInterval);
        let need = this.floor;
        for (const entry of this.needs) need = Math.max(need, entry.delay);
        need = Math.min(need, cap);
        if (need >= this.delay) this.delay = need;
        else if (startAt === null && previous !== null) this.delay = Math.max(need, this.delay - RELAX_RATE * (now - previous));
        // The cap holds for the start's own age too: a swipe whose first events waited behind a busy main thread arrives as a burst,
        // and with that wait as its delay the burst played back late and the rest of the swipe trailed by it, relaxing over seconds
        // (measured: a 25-page flick begun behind a 150 ms task trailed the wheel by 4.0 pages 400 ms in and 0.8 at 900 ms, and
        // arrived 60-65 ms after its last event; capped, 2.2 and 0.3 pages, arriving 45-46 ms after it).
        // Capped, the burst is shown at once less a frame or so, as the unresampled view showed it.
        this.delay = Math.min(this.delay, cap);
        const newest = this.samples[this.samples.length - 1].t, clock = this.clock ?? newest;
        let read = now - this.delay;
        if (startAt !== null) read = Math.max(read, startAt);
        else if (previous !== null && read - clock < CATCH_UP_FRAMES * this.interval) read = Math.min(read, clock + CATCH_UP_RATE * (now - previous));
        read = Math.max(clock, Math.min(read, newest));
        // Less than a pixel left behind the read point is shown now: a swipe's last event, timed a hair past the frame, otherwise left
        // ~1 px for the next frame, and its motion ended a frame late for nothing anyone could see (measured: 0.9 px, 17 ms).
        let restX = -this.shownX, restY = -this.shownY;
        for (const sample of this.samples) { restX += sample.dx; restY += sample.dy; }
        const step = this.advance(read);
        if (Math.abs(restX - (step?.dx ?? 0)) < 1 && Math.abs(restY - (step?.dy ?? 0)) < 1) {
            this.samples = []; this.shownX = 0; this.shownY = 0; this.clock = newest;
            return restX || restY ? { dx: restX, dy: restY } : null;
        }
        this.clock = read;
        return step;
    }

    /** All the motion received and not shown yet, for the frame at `now`, or null when there is none: for a view that moves faster
     *  than even steps can be seen, a viewport or more a frame (a paced wheel that has shed its lag, `pdf/layer/wheelPace.ts`). There
     *  the resampler only held the wheel's last event, or a few % of it, a frame past it, and the view arrived a frame late. */
    flush(now: number): WheelStep | null {
        this.lastFrame = now;
        if (!this.samples.length) return null;
        let x = -this.shownX, y = -this.shownY;
        for (const sample of this.samples) { x += sample.dx; y += sample.dy; }
        this.clock = this.samples[this.samples.length - 1].t;
        this.samples = []; this.shownX = 0; this.shownY = 0;
        return x || y ? { dx: x, dy: y } : null;
    }

    // Shows the curve up to input time `read`: every event wholly before it, and the part of the next one that its span reached.
    private advance(read: number): WheelStep | null {
        const reached = (sample: WheelSample) => {
            if (read >= sample.t) return 1;
            const begin = sample.t - sample.span;
            return sample.span > 0 && read > begin ? (read - begin) / sample.span : 0;
        };
        let x = -this.shownX, y = -this.shownY, done = 0;
        for (const sample of this.samples) {
            const fraction = reached(sample);
            x += sample.dx * fraction; y += sample.dy * fraction;
            if (fraction < 1) break;
            done++;
        }
        this.samples.splice(0, done);
        const first = this.samples[0], fraction = first ? reached(first) : 0;
        this.shownX = first ? first.dx * fraction : 0; this.shownY = first ? first.dy * fraction : 0;
        return x || y ? { dx: x, dy: y } : null;
    }
}
