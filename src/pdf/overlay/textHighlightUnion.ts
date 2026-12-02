import type { Rect } from '../../platform/types';

// The area a set of highlight rectangles covers, as rectangles that never overlap: each highlight colour is
// translucent, so a pixel two rectangles share is painted twice and shows darker. A band is the stretch between two
// consecutive horizontal edges; inside one the covered spans are merged, and a band whose spans equal the band above
// extends those rectangles instead of starting new ones. Every edge out is a copy of an edge in, so two pieces that
// meet share the exact coordinate and snap to the same device pixel.
export function highlightUnion(rects: readonly Readonly<Rect>[]): Rect[] {
    const items = rects.filter(rect => rect.width > 0 && rect.height > 0 &&
        Number.isFinite(rect.x + rect.y + rect.width + rect.height));
    if (items.length < 2) return items.map(rect => ({ ...rect }));
    items.sort((a, b) => a.y - b.y);
    const edges = new Float64Array(items.length * 2);
    items.forEach((rect, index) => { edges[index * 2] = rect.y; edges[index * 2 + 1] = rect.y + rect.height; });
    edges.sort();
    const out: { x0: number; x1: number; y0: number; y1: number }[] = [];
    let open: typeof out = [], active: Readonly<Rect>[] = [], next = 0;
    const spans: number[] = [];
    for (let edge = 0; edge + 1 < edges.length; edge++) {
        const top = edges[edge], bottom = edges[edge + 1];
        if (bottom <= top) continue;
        while (next < items.length && items[next].y <= top) active.push(items[next++]);
        active = active.filter(rect => rect.y + rect.height > top);
        active.sort((a, b) => a.x - b.x);
        spans.length = 0;
        for (const rect of active) {
            const right = rect.x + rect.width;
            if (spans.length && rect.x <= spans[spans.length - 1]) spans[spans.length - 1] = Math.max(spans[spans.length - 1], right);
            else spans.push(rect.x, right);
        }
        if (open.length * 2 === spans.length && open.every((piece, index) =>
            piece.y1 === top && piece.x0 === spans[index * 2] && piece.x1 === spans[index * 2 + 1])) {
            for (const piece of open) piece.y1 = bottom;
            continue;
        }
        open = [];
        for (let index = 0; index < spans.length; index += 2) {
            const piece = { x0: spans[index], x1: spans[index + 1], y0: top, y1: bottom };
            open.push(piece); out.push(piece);
        }
    }
    return out.map(piece => ({ x: piece.x0, y: piece.y0, width: piece.x1 - piece.x0, height: piece.y1 - piece.y0 }));
}

type Axis = { readonly start: 'x' | 'y'; readonly size: 'width' | 'height'; readonly crossStart: 'x' | 'y'; readonly crossSize: 'width' | 'height' };
const ALONG_X: Axis = { start: 'x', size: 'width', crossStart: 'y', crossSize: 'height' };
const ALONG_Y: Axis = { start: 'y', size: 'height', crossStart: 'x', crossSize: 'width' };
const crossOverlap = (a: Readonly<Rect>, b: Readonly<Rect>, axis: Axis) =>
    Math.min(a[axis.crossStart] + a[axis.crossSize], b[axis.crossStart] + b[axis.crossSize]) - Math.max(a[axis.crossStart], b[axis.crossStart]);

// Stretches `rect` along `axis` to the start of the first box of `sorted` (sorted on that axis) beyond it that
// `accept` takes, looking no further than `maxGap`.
function reach(rect: Rect, sorted: readonly Readonly<Rect>[], axis: Axis, maxGap: number,
    accept: (next: Readonly<Rect>, gap: number) => boolean): void {
    const end = rect[axis.start] + rect[axis.size];
    let low = 0, high = sorted.length;
    while (low < high) { const mid = (low + high) >> 1; if (sorted[mid][axis.start] <= end) low = mid + 1; else high = mid; }
    for (let index = low; index < sorted.length; index++) {
        const next = sorted[index], gap = next[axis.start] - end;
        if (gap > maxGap) return;
        if (accept(next, gap)) { rect[axis.size] = next[axis.start] - rect[axis.start]; return; }
    }
}
// The same backwards: stretches `rect`'s start to the end of the nearest box of `sortedByEnd` before it.
function reachBack(rect: Rect, sortedByEnd: readonly Readonly<Rect>[], axis: Axis, maxGap: number,
    accept: (previous: Readonly<Rect>, gap: number) => boolean): void {
    const start = rect[axis.start], end = (box: Readonly<Rect>) => box[axis.start] + box[axis.size];
    let low = 0, high = sortedByEnd.length;
    while (low < high) { const mid = (low + high) >> 1; if (end(sortedByEnd[mid]) < start) low = mid + 1; else high = mid; }
    for (let index = low - 1; index >= 0; index--) {
        const previous = sortedByEnd[index], gap = start - end(previous);
        if (gap > maxGap) return;
        if (accept(previous, gap)) { rect[axis.size] += gap; rect[axis.start] = end(previous); return; }
    }
}

// A selection reads as one block, as in the notes editor and Preview. A run longer across than down is part of a
// horizontal line; a taller one is a line of a page turned a quarter (or vertical text), and the axes swap.
// - Along the line, a run reaches the next run of about its size on the same line within one line height, passing
//   over anything smaller. The runs of one PDFium text line are already joined (`textHighlightRuns`), but a
//   superscript can be a text line of its own, and the line around it then stopped either side of it: the textbook's
//   "radioactive ²¹²Pb" left a white hole beneath the "212".
// - Across, a line reaches the next line when the gap is under half the smaller line. Left open, ordinary leading
//   showed a 1–2 device px white hairline between every pair of selected lines (Helvetica 11/13.2 at DPR 2), the
//   striping a uniform selection should not have; a paragraph break is wider and stays open. It reaches back to the
//   line before it too: the runs of one printed line need not share a top, and a line reaching only the nearest of
//   them left a 1 px hairline above the others ("Pb" in the textbook).
export function bridgeLineGaps(rects: readonly Readonly<Rect>[]): Rect[] {
    const out = rects.map(rect => ({ ...rect }));
    const byTop = [...rects].sort((a, b) => a.y - b.y), byLeft = [...rects].sort((a, b) => a.x - b.x);
    const byBottom = [...rects].sort((a, b) => a.y + a.height - b.y - b.height);
    const byRight = [...rects].sort((a, b) => a.x + a.width - b.x - b.width);
    for (const rect of out) {
        const horizontal = rect.width >= rect.height;
        const along = horizontal ? ALONG_X : ALONG_Y, across = horizontal ? ALONG_Y : ALONG_X;
        const line = rect[across.size];
        reach(rect, horizontal ? byLeft : byTop, along, line, next =>
            next[across.size] >= line * 0.75 && crossOverlap(rect, next, along) >= line / 2);
        const nextLine = (other: Readonly<Rect>, gap: number) =>
            gap <= Math.min(line, other[across.size]) / 2 && crossOverlap(rect, other, across) > 0;
        reach(rect, horizontal ? byTop : byLeft, across, line / 2, nextLine);
        reachBack(rect, horizontal ? byBottom : byRight, across, line / 2, nextLine);
    }
    return out;
}
