import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, type Ref } from 'react';
import './PdfScrollbar.css';

/** Where a paged view stands along its scroll range, in the view's own document units: `offset` from the top of the range
 *  (0…`range`), and `extent`, how much of the document one screen shows. */
export interface PdfScrollState { readonly offset: number; readonly range: number; readonly extent: number }

export interface PdfScrollPort {
    /** Null while the view has no size or camera yet. */
    read(): PdfScrollState | null;
    scrollTo(offset: number): void;
    /** A thumb drag is moving the view (from its first move until it ends), as a contact on the pages is: its first step is
     *  often many pages, which the camera alone takes for a jump and holds the old picture for, a refused frame at every
     *  drag's start. A press that only jumps (Option-click) stays a jump. */
    dragging?(active: boolean): void;
    /** The page the view shows now (0-based), for the bubble beside the thumb. */
    page(): number;
    /** Keyboard focus to the view's surface, so keys scroll on from where a drag left the view. */
    focus(scrollbar: HTMLElement): void;
    /** A wheel over the scrollbar, for a view whose wheel handler is not an ancestor of it (Annotate's board): the
     *  scrollbar scrolls the view under the wheel as a native one does. */
    wheel?(event: WheelEvent): void;
}

export interface PdfScrollbarHandle {
    /** The view's camera changed: move the thumb to it (cheap; called for every camera change). */
    sync(): void;
}

const TRACK_INSET = 2;
const MIN_THUMB = 32;
// A press on the track pages once, then keeps paging while held, as a native scrollbar does (Chrome's own: ~0.3 s, then
// ~50 ms apart), until the thumb reaches the pointer.
const REPEAT_DELAY_MS = 300;
const REPEAT_MS = 50;
// A page of the track is what Page Down moves (`PdfTiledView` keys), so the track and the key agree.
const PAGE_FRACTION = 0.85;
// The bubble stays clear of the page box and zoom pills in the pane's bottom-right corner.
const CONTROLS_CLEARANCE = 56;

// `origin` is the track's top in client px, measured at the press: read on every move, it forced a style and layout
// pass after each thumb write. The track cannot move under a held pointer.
type Gesture =
    | { kind: 'drag'; pointer: number; origin: number; grab: number; moved: boolean }
    | { kind: 'page'; pointer: number; origin: number; direction: 1 | -1; y: number; timer: number };

interface Props {
    readonly port: PdfScrollPort;
    readonly pageCount: number;
    /** The id of the element the scrollbar scrolls, when it has one. */
    readonly controls?: string;
    readonly ref?: Ref<PdfScrollbarHandle>;
}

/**
 * The PDF view's vertical scrollbar, drawn by the app over its own camera rather than a native scroller's: the document is a
 * camera the platform composes, not a scroll container, and a native rail standing in for it needs a spacer as tall as the
 * book (the 4,415-page book at 200% is ~14 M CSS px, against Chrome's ~33.5 M element cap and the float precision lost on
 * such a `scrollTop`), and a guard against its own scroll events echoing back into the camera. Here the thumb is a pure
 * function of the camera, and a drag sets the camera straight from the pointer, in doubles, at any length of book.
 */
export default function PdfScrollbar({ port, pageCount, controls, ref }: Props) {
    const root = useRef<HTMLDivElement | null>(null);
    const track = useRef<HTMLDivElement | null>(null);
    const thumb = useRef<HTMLDivElement | null>(null);
    const bubble = useRef<HTMLDivElement | null>(null);
    const latest = useRef({ port, pageCount });
    useLayoutEffect(() => { latest.current = { port, pageCount }; }, [port, pageCount]);
    // What the DOM shows now, so a camera change that moves the thumb less than a device pixel writes nothing.
    const shown = useRef({ hidden: true, top: -1, height: -1, page: -1, trackHeight: 0, bubble: '', bubbleHalf: 0 });
    const gesture = useRef<Gesture | null>(null);

    const geometry = useCallback(() => {
        const state = latest.current.port.read(), trackHeight = shown.current.trackHeight;
        if (!state || !(state.range > 0.5) || !(trackHeight > 0)) return null;
        const height = Math.min(trackHeight, Math.max(MIN_THUMB, trackHeight * state.extent / (state.range + state.extent)));
        const travel = Math.max(0, trackHeight - height);
        return { state, height, travel, top: travel * Math.max(0, Math.min(1, state.offset / state.range)) };
    }, []);

    const writeBubble = useCallback((thumbTop: number, thumbHeight: number) => {
        const element = bubble.current, current = shown.current;
        if (!element || !gesture.current) return;
        const page = Math.max(0, Math.min(latest.current.pageCount - 1, latest.current.port.page()));
        const text = `${page + 1} / ${latest.current.pageCount}`;
        if (text !== current.bubble) { element.textContent = text; current.bubble = text; }
        // Measured once per gesture: read after each text write, it forced a layout on every pointer move.
        if (!current.bubbleHalf) current.bubbleHalf = element.offsetHeight / 2;
        const half = current.bubbleHalf, limit = current.trackHeight - CONTROLS_CLEARANCE - half;
        const centre = Math.max(half, Math.min(Math.max(half, limit), thumbTop + thumbHeight / 2));
        element.style.transform = `translateY(${centre - half}px)`;
    }, []);

    const sync = useCallback(() => {
        const element = root.current, knob = thumb.current;
        if (!element || !knob) return;
        const current = shown.current, layout = geometry();
        if (!layout) {
            if (!current.hidden) { current.hidden = true; element.classList.add('is-hidden'); }
            return;
        }
        if (current.hidden) { current.hidden = false; element.classList.remove('is-hidden'); }
        const dpr = window.devicePixelRatio || 1;
        const top = Math.round(layout.top * dpr) / dpr, height = Math.round(layout.height * dpr) / dpr;
        if (top !== current.top) { current.top = top; knob.style.transform = `translateY(${top}px)`; }
        if (height !== current.height) { current.height = height; knob.style.height = `${height}px`; }
        const page = Math.max(0, Math.min(latest.current.pageCount - 1, latest.current.port.page()));
        if (page !== current.page) {
            current.page = page;
            element.setAttribute('aria-valuenow', String(page + 1));
            element.setAttribute('aria-valuetext', `Page ${page + 1} of ${latest.current.pageCount}`);
        }
        writeBubble(top, height);
    }, [geometry, writeBubble]);

    useImperativeHandle(ref, () => ({ sync }), [sync]);

    useEffect(() => {
        const element = track.current;
        if (!element) return;
        const observer = new ResizeObserver(() => { shown.current.trackHeight = element.clientHeight; sync(); });
        observer.observe(element);
        shown.current.trackHeight = element.clientHeight;
        sync();
        return () => observer.disconnect();
    }, [sync]);
    useEffect(() => { shown.current.page = -1; sync(); }, [pageCount, sync]);

    useEffect(() => {
        const element = root.current, rail = track.current;
        if (!element || !rail) return;
        // The offset that puts the thumb's top at `top`, so a dragged thumb stays under the pointer wherever the book ends.
        const scrollToThumb = (top: number) => {
            const layout = geometry();
            if (!layout || !layout.travel) return;
            latest.current.port.scrollTo(Math.max(0, Math.min(1, top / layout.travel)) * layout.state.range);
        };
        const pageOnce = (direction: 1 | -1) => {
            const state = latest.current.port.read();
            if (state) latest.current.port.scrollTo(Math.max(0, Math.min(state.range, state.offset + direction * state.extent * PAGE_FRACTION)));
        };
        // Paging stops once the thumb covers the pointer, so a held press lands the thumb under it and never oscillates.
        const reached = (direction: 1 | -1, y: number) => {
            const layout = geometry();
            return !layout || (direction > 0 ? layout.top + layout.height >= y : layout.top <= y);
        };
        const repeat = () => {
            const active = gesture.current;
            if (active?.kind !== 'page') return;
            if (reached(active.direction, active.y)) { active.timer = 0; return; }
            pageOnce(active.direction);
            active.timer = window.setTimeout(repeat, REPEAT_MS);
        };
        const end = () => {
            const active = gesture.current;
            if (!active) return;
            if (active.kind === 'page' && active.timer) window.clearTimeout(active.timer);
            gesture.current = null;
            if (active.kind === 'drag' && active.moved) latest.current.port.dragging?.(false);
            element.classList.remove('is-dragging');
            if (element.hasPointerCapture(active.pointer)) element.releasePointerCapture(active.pointer);
        };
        const begin = (next: Gesture) => {
            gesture.current = next;
            element.classList.add('is-dragging');
            shown.current.bubble = ''; shown.current.bubbleHalf = 0;
            sync();
        };
        // The scrollbar sits inside the PDF content, whose own pointer handlers select text and capture the pointer
        // (`pdf/overlay/textInput.ts`): a press here that reached them turned a thumb drag into a text selection.
        const down = (event: PointerEvent) => {
            event.stopPropagation();
            if (!event.isPrimary || event.button !== 0 || gesture.current) return;
            event.preventDefault();
            latest.current.port.focus(element);
            const layout = geometry();
            if (!layout) return;
            const origin = rail.getBoundingClientRect().top, y = event.clientY - origin;
            element.setPointerCapture(event.pointerId);
            // The thumb is grabbed across the bar's whole width, as a macOS knob is: by its 6px element alone, a press
            // in the 14px bar beside it paged a screenful instead.
            if (y >= layout.top && y <= layout.top + layout.height) {
                begin({ kind: 'drag', pointer: event.pointerId, origin, grab: y - layout.top, moved: false });
            } else if (event.altKey) {
                // Option-click jumps to the spot, as on macOS, and keeps the thumb in hand for a drag from there.
                begin({ kind: 'drag', pointer: event.pointerId, origin, grab: layout.height / 2, moved: false });
                scrollToThumb(y - layout.height / 2);
            } else {
                const direction = y < layout.top ? -1 : 1;
                const paging: Gesture = { kind: 'page', pointer: event.pointerId, origin, direction, y, timer: 0 };
                begin(paging);
                pageOnce(direction);
                paging.timer = window.setTimeout(repeat, REPEAT_DELAY_MS);
            }
        };
        const move = (event: PointerEvent) => {
            event.stopPropagation();
            const active = gesture.current;
            if (!active || active.pointer !== event.pointerId) return;
            const y = event.clientY - active.origin;
            if (active.kind === 'drag') {
                if (!active.moved) { active.moved = true; latest.current.port.dragging?.(true); }
                scrollToThumb(y - active.grab);
            } else active.y = y;
        };
        const up = (event: PointerEvent) => {
            event.stopPropagation();
            if (gesture.current?.pointer === event.pointerId) end();
        };
        const lost = (event: PointerEvent) => { if (gesture.current?.pointer === event.pointerId) end(); };
        // No copy menu over the scrollbar: it names nothing on the page.
        const menu = (event: MouseEvent) => { event.preventDefault(); event.stopPropagation(); };
        const swallow = (event: Event) => event.stopPropagation();
        const wheel = (event: WheelEvent) => latest.current.port.wheel?.(event);
        element.addEventListener('pointerdown', down);
        element.addEventListener('pointermove', move);
        element.addEventListener('pointerup', up);
        element.addEventListener('pointercancel', up);
        element.addEventListener('lostpointercapture', lost);
        element.addEventListener('contextmenu', menu);
        element.addEventListener('dblclick', swallow);
        element.addEventListener('click', swallow);
        element.addEventListener('wheel', wheel, { passive: false });
        return () => {
            end();
            element.removeEventListener('pointerdown', down);
            element.removeEventListener('pointermove', move);
            element.removeEventListener('pointerup', up);
            element.removeEventListener('pointercancel', up);
            element.removeEventListener('lostpointercapture', lost);
            element.removeEventListener('contextmenu', menu);
            element.removeEventListener('dblclick', swallow);
            element.removeEventListener('click', swallow);
            element.removeEventListener('wheel', wheel);
        };
    }, [geometry, sync]);

    // Hidden by visibility, never `display: none`: the track's height is what decides whether there is anything to show.
    return <div ref={root} className="pdf-scrollbar is-hidden" role="scrollbar" aria-label="Page position" aria-orientation="vertical" aria-controls={controls || undefined}
        aria-valuemin={1} aria-valuemax={pageCount}>
        <div ref={track} className="pdf-scrollbar-track"><div ref={thumb} className="pdf-scrollbar-thumb" /></div>
        <div ref={bubble} className="pdf-scrollbar-bubble" aria-hidden="true" />
    </div>;
}
