import type { Affine, Camera, Rect, Viewport, ViewState } from '../types';
import { pageAt } from './pageStack';
import type { PageStack } from './pageStack';

export interface Point { x: number; y: number }

export interface ZoomLimits { min: number; max: number }
export interface ViewportInsets { left: number; right: number; top: number; bottom: number }
export interface OriginBounds { minX: number; maxX: number; minY: number; maxY: number }
export interface CameraAnchor { world: Point; surface: Point }
export interface PagedPosition { page: number; offset: number; zoom: number }

export interface CameraConstraint {
    clampZoom(z: number, viewport: Viewport): number;
    bounds(camera: Camera, viewport: Viewport): OriginBounds;
    resize(camera: Camera, previous: Viewport, next: Viewport): Camera;
    allowsHorizontalPan(camera: Camera, viewport: Viewport): boolean;
}

const unbounded: OriginBounds = Object.freeze({ minX: -Infinity, maxX: Infinity, minY: -Infinity, maxY: Infinity });
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

function positive(value: number): boolean { return Number.isFinite(value) && value > 0; }

function validateViewport(viewport: Viewport): void {
    if (!Number.isFinite(viewport.width) || !Number.isFinite(viewport.height) ||
        viewport.width < 0 || viewport.height < 0 || !positive(viewport.dpr)) {
        throw new RangeError('Viewport dimensions must be finite/nonnegative and DPR positive');
    }
}

function validateCamera(camera: Camera, viewport: Viewport): void {
    if (!Number.isFinite(camera.x) || !Number.isFinite(camera.y) || !positive(camera.z) ||
        !positive(camera.z * viewport.dpr) || !Number.isFinite(camera.x * camera.z * viewport.dpr) ||
        !Number.isFinite(camera.y * camera.z * viewport.dpr)) {
        throw new RangeError('Camera and its device transform must be finite with positive scale');
    }
}

function validateLimits(limits: ZoomLimits): void {
    if (!positive(limits.min) || !positive(limits.max) || limits.min > limits.max) {
        throw new RangeError('Zoom limits must be positive, finite and ordered');
    }
}

export function worldToSurface(point: Point, camera: Camera): Point {
    return { x: (point.x - camera.x) * camera.z, y: (point.y - camera.y) * camera.z };
}

export function surfaceToWorld(point: Point, camera: Camera): Point {
    return { x: camera.x + point.x / camera.z, y: camera.y + point.y / camera.z };
}

export function surfaceToDevice(point: Point, viewport: Viewport): Point {
    return { x: point.x * viewport.dpr, y: point.y * viewport.dpr };
}

export function deviceToSurface(point: Point, viewport: Viewport): Point {
    return { x: point.x / viewport.dpr, y: point.y / viewport.dpr };
}

export function worldToDevice(point: Point, view: ViewState): Point {
    return surfaceToDevice(worldToSurface(point, view.camera), view.viewport);
}

export function deviceToWorld(point: Point, view: ViewState): Point {
    return surfaceToWorld(deviceToSurface(point, view.viewport), view.camera);
}

export function cameraTransform(camera: Camera): Affine {
    return [camera.z, 0, 0, camera.z, -camera.x * camera.z, -camera.y * camera.z];
}

export function cameraAtAnchor(world: Point, surface: Point, z: number): Camera {
    return { x: world.x - surface.x / z, y: world.y - surface.y / z, z };
}

export function fitWidthZ(viewport: Viewport, stack: Readonly<PageStack>, insets: ViewportInsets): number {
    return stack.width > 0 ? Math.max(0, viewport.width - insets.left - insets.right) / stack.width : 0;
}

// A position is anchored at the top of what the insets leave uncovered, both ways: Original and Annotate share one stored
// position but not their top inset (16 vs 104 px of chrome), and anchored at the camera's own top edge, a switch from
// Annotate back to Original put the line Annotate showed under its chrome at Original's top, 88 px off where it had been.
export function pagedPosition(camera: Camera, viewport: Viewport, stack: Readonly<PageStack>, insets: ViewportInsets): PagedPosition | null {
    const fit = fitWidthZ(viewport, stack, insets);
    if (!fit || !(camera.z > 0)) return null;
    const anchor = camera.y + insets.top / camera.z, page = pageAt(stack, anchor);
    if (page < 0) return null;
    const rect = stack.rects[page];
    return {
        page,
        offset: rect.height > 0 ? clamp((anchor - rect.y) / rect.height, 0, 1) : 0,
        zoom: camera.z / fit,
    };
}

/**
 * The page a person would call "the page I'm on": of the pages in the part of the view the insets leave uncovered, the one
 * that fills most of it, the earlier on a tie (Chrome's viewer compares the two topmost pages the same way). Every page
 * number shown (page box, scrollbar bubble, thumbnails) and the page the view rests on follow it, never the page under
 * the camera's top edge: Annotate's 104 px of chrome put that edge 40.6 world units into the page above the one just
 * jumped to on the textbook at fit width, so page 300 in Original read 299 in Annotate and typing 820 there read 819.
 * `pagedPosition`'s page is the anchor a position is restored from, which a sliver of the page above can still hold.
 */
export function pageInView(camera: Camera, viewport: Viewport, stack: Readonly<PageStack>, insets: ViewportInsets): number {
    if (!stack.rects.length || !(camera.z > 0)) return -1;
    const top = camera.y + insets.top / camera.z, bottom = camera.y + (viewport.height - insets.bottom) / camera.z;
    let best = pageAt(stack, top), most = 0;
    for (let page = best; page < stack.rects.length && stack.rects[page].y < bottom; page++) {
        const rect = stack.rects[page], shown = Math.min(bottom, rect.y + rect.height) - Math.max(top, rect.y);
        if (shown > most) { best = page; most = shown; }
    }
    return best;
}

export function cameraForPagedPosition(position: PagedPosition, viewport: Viewport, stack: Readonly<PageStack>,
    insets: ViewportInsets, limits: ZoomLimits, centerWorldX = stack.width / 2): Camera | null {
    validateLimits(limits);
    if (!Number.isFinite(position.page) || !Number.isFinite(position.offset) || !positive(position.zoom)) {
        throw new RangeError('Paged position must be finite with positive user zoom');
    }
    const fit = fitWidthZ(viewport, stack, insets);
    if (!fit || !stack.rects.length) return null;
    const rect = stack.rects[clamp(Math.floor(position.page), 0, stack.rects.length - 1)];
    const offset = clamp(position.offset, 0, 1);
    const z = fit * clamp(position.zoom, limits.min, limits.max);
    return {
        x: centerWorldX - (insets.left + (viewport.width - insets.left - insets.right) / 2) / z,
        y: rect.y + offset * rect.height - insets.top / z,
        z,
    };
}

export function freeConstraint(limits: ZoomLimits): CameraConstraint {
    validateLimits(limits);
    const { min, max } = limits;
    return {
        clampZoom: z => clamp(z, min, max),
        bounds: () => unbounded,
        resize: (camera, previous, next) => cameraAtAnchor(
            surfaceToWorld({ x: previous.width / 2, y: previous.height / 2 }, camera),
            { x: next.width / 2, y: next.height / 2 }, camera.z),
        allowsHorizontalPan: () => true,
    };
}

export function pagedConstraint(stack: Readonly<PageStack>, limits: ZoomLimits, insets: ViewportInsets): CameraConstraint {
    validateLimits(limits);
    if (Object.values(insets).some(value => !Number.isFinite(value) || value < 0)) {
        throw new RangeError('Viewport insets must be finite and nonnegative');
    }
    const pages: PageStack = { rects: stack.rects.map(rect => ({ ...rect })), width: stack.width, height: stack.height };
    const edges = { ...insets };
    const zoomLimits = { ...limits };
    return {
        clampZoom(z, viewport) {
            const fit = fitWidthZ(viewport, pages, edges);
            return fit > 0 ? fit * clamp(z / fit, zoomLimits.min, zoomLimits.max) : z;
        },
        bounds(camera, viewport) {
            if (!pages.rects.length || viewport.width === 0 || viewport.height === 0) {
                return { minX: camera.x, maxX: camera.x, minY: camera.y, maxY: camera.y };
            }
            const available = Math.max(0, viewport.width - edges.left - edges.right);
            const centeredX = -(edges.left + (available - pages.width * camera.z) / 2) / camera.z;
            const minY = -edges.top / camera.z;
            return {
                minX: pages.width * camera.z <= available ? centeredX : -edges.left / camera.z,
                maxX: pages.width * camera.z <= available ? centeredX : pages.width - (viewport.width - edges.right) / camera.z,
                minY,
                maxY: Math.max(minY, pages.height - (viewport.height - edges.bottom) / camera.z),
            };
        },
        resize(camera, previous, next) {
            const previousFit = fitWidthZ(previous, pages, edges);
            const nextFit = fitWidthZ(next, pages, edges);
            if (!previousFit || !nextFit) return camera;
            const z = nextFit * clamp(camera.z / previousFit, zoomLimits.min, zoomLimits.max);
            const center = surfaceToWorld({ x: (edges.left + previous.width - edges.right) / 2, y: 0 }, camera).x;
            const minY = -edges.top / camera.z;
            const pinnedTop = camera.y === minY || camera.y === snapOrigin(minY, camera.z * previous.dpr, minY, Infinity);
            return {
                x: center - (edges.left + (next.width - edges.left - edges.right) / 2) / z,
                y: pinnedTop ? -edges.top / z : camera.y,
                z,
            };
        },
        allowsHorizontalPan: (camera, viewport) => pages.width * camera.z > Math.max(0, viewport.width - edges.left - edges.right),
    };
}

function constrainCamera(camera: Camera, viewport: Viewport, constraint: CameraConstraint): Camera {
    const next = { ...camera, z: constraint.clampZoom(camera.z, viewport) };
    const bounds = constraint.bounds(next, viewport);
    return { x: clamp(next.x, bounds.minX, bounds.maxX), y: clamp(next.y, bounds.minY, bounds.maxY), z: next.z };
}

function snapOrigin(value: number, scale: number, min: number, max: number): number {
    const device = value * scale;
    let nearest = Math.round(device);
    if (device - Math.floor(device) === 0.5) {
        const lower = Math.floor(device);
        const upper = lower + 1;
        const lowerInside = lower / scale >= min && lower / scale <= max;
        const upperInside = upper / scale >= min && upper / scale <= max;
        if (lowerInside !== upperInside) nearest = lowerInside ? lower : upper;
    }
    return nearest / scale;
}

export function snapCamera(camera: Camera, viewport: Viewport, bounds: OriginBounds = unbounded): Camera {
    const scale = camera.z * viewport.dpr;
    return {
        x: snapOrigin(camera.x, scale, bounds.minX, bounds.maxX),
        y: snapOrigin(camera.y, scale, bounds.minY, bounds.maxY),
        z: camera.z,
    };
}

export interface PagePresentation {
    surface: Affine;
    device: Affine;
    restOffsetDevice: Point;
}

export function pagePresentation(page: Rect, view: ViewState): PagePresentation {
    const origin = worldToDevice(page, view);
    const offset = view.moving ? { x: 0, y: 0 } : { x: Math.round(origin.x) - origin.x, y: Math.round(origin.y) - origin.y };
    const z = view.camera.z;
    const dpr = view.viewport.dpr;
    const deviceX = view.moving ? origin.x : Math.round(origin.x);
    const deviceY = view.moving ? origin.y : Math.round(origin.y);
    return {
        surface: [z, 0, 0, z, deviceX / dpr, deviceY / dpr],
        device: [z * dpr, 0, 0, z * dpr, deviceX, deviceY],
        restOffsetDevice: offset,
    };
}

export function pageLocalToSurface(point: Point, presentation: PagePresentation): Point {
    return { x: point.x * presentation.surface[0] + presentation.surface[4], y: point.y * presentation.surface[3] + presentation.surface[5] };
}

export function surfaceToPageLocal(point: Point, presentation: PagePresentation): Point {
    return { x: (point.x - presentation.surface[4]) / presentation.surface[0], y: (point.y - presentation.surface[5]) / presentation.surface[3] };
}

export interface WheelSample {
    deltaX: number;
    deltaY: number;
    deltaMode: 'pixel' | 'line' | 'page';
    shift: boolean;
}

export function wheelDelta(sample: WheelSample, viewport: Viewport): Point {
    if (!Number.isFinite(sample.deltaX) || !Number.isFinite(sample.deltaY)) throw new RangeError('Wheel deltas must be finite');
    const unit = sample.deltaMode === 'line' ? 16 : sample.deltaMode === 'page' ? viewport.height : 1;
    // Chrome on macOS often shifts a wheel to deltaX already; adding deltaY would double the pan.
    return sample.shift
        ? { x: (sample.deltaX !== 0 ? sample.deltaX : sample.deltaY) * unit, y: 0 }
        : { x: sample.deltaX * unit, y: sample.deltaY * unit };
}

/** How long a camera that changed in two frames counts as moving after its last change: a trackpad momentum fling and held keys
 * (33 ms repeat) move it every frame or two, so a gap under this is still the same motion. */
export const CAMERA_MOTION_WINDOW_MS = 100;
/** A camera still this long has no velocity, though it counts as moving for the rest of the window, and the pane is framed then
 * (`stillAt`) so its layers plan for the stop: a pan that stopped dead (a scrollbar drag, a sweep, the fast tail of a swipe at
 * twice zoom) was not framed again until the window ended, and a PDF kept planning for the last speed, no sharp tile asked and
 * its rasters busy with pages ahead, for those 100 ms (sharp 200-218 ms after the stop). Longer than held keys' 33 ms repeat.
 * 45, not 50: the timer fires, then waits for a frame, so at 50 the stop was framed at the fourth vsync after the last change
 * (65-67 ms) and at 45 at the third (~16 ms off every trackpad stop: flick25 sharp 118 → 101 ms after it, flick60 118 → 102),
 * with no false stop in a swipe at 60 Hz or under 4x CPU throttling. Not adaptive: a window taken from the input's own cadence
 * stopped flick25 51 ms into the swipe. An input that knows it ended says so instead (`settle`). */
const CAMERA_STOPPED_MS = 45;
const STILL: Readonly<Point> = Object.freeze({ x: 0, y: 0 });

export class CameraController {
    private cameraValue: Readonly<Camera>;
    private viewportValue: Readonly<Viewport>;
    private snapDpr: number | null = null;
    private lastIdeal: Camera | null = null;
    private resizeReference: Readonly<Viewport>;
    private constraint: CameraConstraint;
    private epoch = 0;
    private hostMoving = false;
    private moving = false;
    private frameId = -1;
    private frameState: ViewState | null = null;
    private readonly trail: { t: number; x: number; y: number }[] = [];
    private changedAt = -Infinity;
    private steps = 0;
    private stepSmall = false;
    private directionValue: Readonly<Point> = Object.freeze({ x: 0, y: 0 });
    private settledAt: Readonly<Camera> | null = null;

    constructor(camera: Camera, viewport: Viewport, constraint: CameraConstraint) {
        validateViewport(viewport);
        validateCamera(camera, viewport);
        this.constraint = constraint;
        this.viewportValue = Object.freeze({ ...viewport });
        this.resizeReference = this.viewportValue;
        const constrained = constrainCamera(camera, viewport, constraint);
        validateCamera(constrained, viewport);
        this.cameraValue = Object.freeze(constrained);
    }

    get camera(): Readonly<Camera> { return this.cameraValue; }
    get viewport(): Readonly<Viewport> { return this.viewportValue; }
    /** Where the camera may travel at its zoom and viewport: what a scrollbar over the view spans. */
    get bounds(): OriginBounds { return this.constraint.bounds(this.cameraValue, this.viewportValue); }

    setCamera(camera: Camera): void {
        validateCamera(camera, this.viewportValue);
        const next = constrainCamera(camera, this.viewportValue, this.constraint);
        validateCamera(next, this.viewportValue);
        this.publishCamera(next);
    }

    setConstraint(constraint: CameraConstraint): void {
        const next = constrainCamera(this.cameraValue, this.viewportValue, constraint);
        validateCamera(next, this.viewportValue);
        this.constraint = constraint;
        this.publishCamera(next);
    }

    setViewport(viewport: Viewport, anchor?: CameraAnchor, geometryChanged = false, snapDpr?: number): void {
        validateViewport(viewport);
        if (snapDpr !== undefined && Number.isFinite(snapDpr) && snapDpr > 0) this.snapDpr = snapDpr;
        const previous = this.viewportValue;
        if (previous.width === viewport.width && previous.height === viewport.height && previous.dpr === viewport.dpr) {
            if (geometryChanged) this.epoch++;
            return;
        }
        const reference = previous.width > 0 && previous.height > 0 ? previous : this.resizeReference;
        const visibleSize = viewport.width > 0 && viewport.height > 0;
        const resized = !visibleSize || (reference.width === viewport.width && reference.height === viewport.height)
            ? this.cameraValue : this.constraint.resize(this.cameraValue, reference, viewport);
        const next = constrainCamera(anchor ? cameraAtAnchor(anchor.world, anchor.surface, resized.z) : resized, viewport, this.constraint);
        validateCamera(next, viewport);
        this.viewportValue = Object.freeze({ ...viewport });
        if (visibleSize) this.resizeReference = this.viewportValue;
        this.epoch++;
        this.publishCamera(next);
    }

    /** What the host and the scheduler know is moving the camera (a contact, a fling, a glide, a zoom animation). The frame's
     * `moving` also counts the camera's own recent motion (`beginFrame`), so a host that moves the camera without saying so
     * (a wheel, keys, the board's wheel pan) still moves. */
    setMoving(moving: boolean): void { this.hostMoving = moving; }

    /** When the camera's own motion next changes if nothing moves it again (it stops, `CAMERA_STOPPED_MS` after its last change, then
     * ends with the window): the scheduler frames the pane then, so the layers see it. Null while the camera is not moving by itself. */
    stillAt(now = performance.now()): number | null {
        if (!this.cameraMoving(now)) return null;
        if (this.settledAt) return this.changedAt;
        const stopped = this.changedAt + CAMERA_STOPPED_MS;
        return now < stopped ? stopped : this.changedAt + CAMERA_MOTION_WINDOW_MS;
    }

    /** The input that moved the camera ended and nothing follows it (a released scrollbar thumb or navigation key, the end of a
     * glide, zoom animation or find reveal): the next frame is at rest, where waiting out `CAMERA_STOPPED_MS` framed the stop
     * 65-67 ms after the release (a scrollbar drag sharp 50 ms after it instead of ~67-118). `at` is where it ended (the host's
     * camera, when the host owns one; else this camera): a move after the release is new motion, and cancels it. */
    settle(at: Camera = this.cameraValue): void {
        this.settledAt = Object.freeze(constrainCamera(at, this.viewportValue, this.constraint));
    }

    private cameraMoving(now: number): boolean {
        return (this.steps >= 2 || this.stepSmall) && now - this.changedAt < CAMERA_MOTION_WINDOW_MS;
    }

    panBy(delta: Point): void {
        this.setCamera({ x: this.cameraValue.x + delta.x / this.cameraValue.z, y: this.cameraValue.y + delta.y / this.cameraValue.z, z: this.cameraValue.z });
    }

    panWheel(sample: WheelSample): void {
        const delta = wheelDelta(sample, this.viewportValue);
        if (!this.constraint.allowsHorizontalPan(this.cameraValue, this.viewportValue)) delta.x = 0;
        this.panBy(delta);
    }

    clampZoom(z: number): number {
        if (!positive(z)) throw new RangeError('Camera zoom must be finite and positive');
        const clamped = this.constraint.clampZoom(z, this.viewportValue);
        if (!positive(clamped)) throw new RangeError('Camera constraint returned an invalid zoom');
        return clamped;
    }

    zoomTo(z: number, anchor: Point = { x: this.viewportValue.width / 2, y: this.viewportValue.height / 2 }): void {
        const clampedZ = this.clampZoom(z);
        this.setCamera(cameraAtAnchor(surfaceToWorld(anchor, this.cameraValue), anchor, clampedZ));
    }

    zoomWheel(deltaY: number, anchor: Point): void {
        if (!Number.isFinite(deltaY)) throw new RangeError('Pinch delta must be finite');
        this.zoomTo(this.cameraValue.z * Math.exp(-clamp(deltaY, -50, 50) * 0.01), anchor);
    }

    bringIntoView(rect: Rect, marginCss = 0): void {
        if (![rect.x, rect.y, rect.width, rect.height, marginCss].every(Number.isFinite) || rect.width < 0 || rect.height < 0 || marginCss < 0) {
            throw new RangeError('Reveal rectangle and margin must be finite and nonnegative in size');
        }
        const margin = Math.min(marginCss, this.viewportValue.width / 2, this.viewportValue.height / 2) / this.cameraValue.z;
        const width = this.viewportValue.width / this.cameraValue.z;
        const height = this.viewportValue.height / this.cameraValue.z;
        let { x, y } = this.cameraValue;
        if (rect.x < x + margin || rect.width > width - 2 * margin) x = rect.x - margin;
        else if (rect.x + rect.width > x + width - margin) x = rect.x + rect.width - width + margin;
        if (rect.y < y + margin || rect.height > height - 2 * margin) y = rect.y - margin;
        else if (rect.y + rect.height > y + height - margin) y = rect.y + rect.height - height + margin;
        this.setCamera({ x, y, z: this.cameraValue.z });
    }

    private snapViewport(): Readonly<Viewport> {
        return this.snapDpr === null || this.snapDpr === this.viewportValue.dpr ? this.viewportValue : { ...this.viewportValue, dpr: this.snapDpr };
    }

    beginFrame(frameId: number): ViewState {
        if (!Number.isSafeInteger(frameId) || frameId < 0 || frameId < this.frameId) throw new RangeError('Frame ids must be monotonic nonnegative integers');
        if (frameId === this.frameId && this.frameState) return this.frameState;
        const ideal = constrainCamera(this.cameraValue, this.viewportValue, this.constraint);
        this.publishCamera(ideal);
        const now = performance.now();
        const previous = this.lastIdeal;
        const changed = previous !== null && (ideal.x !== previous.x || ideal.y !== previous.y || ideal.z !== previous.z);
        if (changed) {
            this.steps = now - this.changedAt < CAMERA_MOTION_WINDOW_MS ? this.steps + 1 : 1;
            // A move after a rest starts a new trail one frame back: the rest sample may be seconds old, and a velocity taken
            // across it would read the start of a fling as almost still.
            if (this.steps === 1) { this.trail.length = 0; this.trail.push({ t: now - 1000 / 60, x: previous.x, y: previous.y }); }
            this.changedAt = now;
            const viewport = this.viewportValue;
            this.stepSmall = ideal.z === previous.z && Math.abs(ideal.x - previous.x) * ideal.z < viewport.width / 2 &&
                Math.abs(ideal.y - previous.y) * ideal.z < viewport.height / 2;
            const dx = Math.sign(ideal.x - previous.x), dy = Math.sign(ideal.y - previous.y);
            if (dx || dy) this.directionValue = Object.freeze({ x: dx || this.directionValue.x, y: dy || this.directionValue.y });
        }
        // Two camera changes within the window are motion, whatever made them, and so is one step of under half a viewport (the
        // first wheel event of a fling: held as a jump, canvas2d's first frame of every swipe stalled 56 ms). A larger single
        // change is a jump (End, a page link, PageDown, a zoom key), which stays a resting view so it may hold its old picture
        // briefly instead of flashing paper. Measured (flings50 in
        // Annotate, the 820-page book): the board's wheel pan never said it was moving, so every frame with a page not yet drawn
        // was held back and the picture froze for 2.2 s, then jumped 23 pages.
        // A settle rests the frame after the camera's last change, never the frame that makes it: a resting frame that moved is a
        // jump, which may hold the old picture up to 150 ms (the PDF layer's hold rule) where the motion's own frame shows its
        // stand-ins. A move since the settle was asked is new motion and cancels it.
        const settled = this.settledAt;
        this.settledAt = null;
        if (settled && settled.x === ideal.x && settled.y === ideal.y && settled.z === ideal.z) {
            if (changed) this.settledAt = settled;
            else { this.steps = 0; this.stepSmall = false; this.changedAt = -Infinity; }
        }
        const moving = this.hostMoving || this.cameraMoving(now);
        if (moving !== this.moving) { this.moving = moving; this.epoch++; }
        const trail = this.trail;
        if (changed || trail.length === 0 || trail[trail.length - 1].t !== now) trail.push({ t: now, x: ideal.x, y: ideal.y });
        while (trail.length > 2 && now - trail[1].t >= CAMERA_MOTION_WINDOW_MS) trail.shift();
        const first = trail[0], span = now - first.t;
        const velocity = moving && span > 0 && span <= 2 * CAMERA_MOTION_WINDOW_MS && now - this.changedAt < CAMERA_STOPPED_MS
            ? Object.freeze({ x: (ideal.x - first.x) / span * 1000, y: (ideal.y - first.y) / span * 1000 }) : STILL;
        const travelling = this.moving && changed;
        this.lastIdeal = ideal;
        const next = travelling ? ideal : snapCamera(ideal, this.snapViewport(), this.constraint.bounds(ideal, this.viewportValue));
        validateCamera(next, this.viewportValue);
        // Rest snapping is presentation, not a new semantic input. Writing it back made a
        // fractional scroll alternate raw→snapped every frame (epoch +2), cancelling CPU bands
        // forever after quality reduction changed the device-pixel phase.
        this.frameId = frameId;
        this.frameState = Object.freeze({ camera: Object.freeze({ ...next }), viewport: this.viewportValue, epoch: this.epoch, moving: this.moving,
            velocity, direction: this.directionValue, jumped: changed && !this.moving });
        return this.frameState;
    }

    private publishCamera(camera: Camera): void {
        if (camera.x !== this.cameraValue.x || camera.y !== this.cameraValue.y || camera.z !== this.cameraValue.z) {
            this.cameraValue = Object.freeze({ ...camera });
            this.epoch++;
        }
    }
}
