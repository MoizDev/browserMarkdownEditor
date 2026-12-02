import type { Rect } from '../../platform/types';

export interface PdfHighlightGeometry {
    readonly text: string;
    readonly charU16: Uint32Array;
    readonly loose: Float32Array;
    readonly flags: Uint8Array;
    readonly lines: Uint32Array;
    readonly lineDir: Float32Array;
}
interface Glyph { index: number; from: number; to: number; rect: Rect; coordinate: number }

// Many PDFs draw no space between words (PDFium generates one, flagged and boxless): the 820-page biology textbook
// highlighted each word as its own block with white between them, where Chrome's viewer and Preview highlight the
// line. A gap along the line no wider than the smaller box is across (about one em) is a word gap and is filled;
// a column gutter is wider and stays open.
function bridgeWordGap(previous: Rect, next: Rect, horizontal: boolean): void {
    const across = horizontal
        ? Math.min(previous.y + previous.height, next.y + next.height) - Math.max(previous.y, next.y)
        : Math.min(previous.x + previous.width, next.x + next.width) - Math.max(previous.x, next.x);
    if (!(across > 0)) return;
    const limit = horizontal ? Math.min(previous.height, next.height) : Math.min(previous.width, next.width);
    const [start, size] = horizontal ? ['x', 'width'] as const : ['y', 'height'] as const;
    const previousEnd = previous[start] + previous[size], nextEnd = next[start] + next[size];
    if (next[start] >= previousEnd && next[start] - previousEnd <= limit) previous[size] = next[start] - previous[start];
    else if (previous[start] >= nextEnd && previous[start] - nextEnd <= limit) next[size] = previous[start] - next[start];
}

export function* pdfHighlightRuns(geometry: PdfHighlightGeometry, from: number, to: number,
    onePixelInPage: number): Generator<readonly Rect[]> {
    const low = Math.max(0, Math.min(from, to)), high = Math.max(low, Math.max(from, to));
    const tolerance = Number.isFinite(onePixelInPage) ? Math.max(0, onePixelInPage) : 0;
    const count = Math.min(geometry.flags.length, Math.max(0, geometry.charU16.length - 1), Math.floor(geometry.loose.length / 4));
    for (let line = 0; line + 1 < geometry.lines.length; line += 2) {
        const dx = geometry.lineDir[line] ?? 1, dy = geometry.lineDir[line + 1] ?? 0;
        const horizontal = Math.abs(dx) > 0.999, vertical = Math.abs(dy) > 0.999;
        const chunks: Glyph[][] = [];
        let chunk: Glyph[] = [], scanned = 0;
        const compare = (a: Glyph, b: Glyph) => a.coordinate - b.coordinate || a.index - b.index;
        for (let index = Math.min(count, geometry.lines[line]); index < Math.min(count, geometry.lines[line + 1]); index++) {
            if (++scanned === 256) {
                if (chunk.length) { chunk.sort(compare); chunks.push(chunk); chunk = []; }
                scanned = 0; yield [];
            }
            if (geometry.flags[index] & 16) continue;
            const x0 = geometry.loose[index * 4], y0 = geometry.loose[index * 4 + 1];
            const x1 = geometry.loose[index * 4 + 2], y1 = geometry.loose[index * 4 + 3];
            if (![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) continue;
            const from = geometry.charU16[index], cp = geometry.text.codePointAt(from);
            const to = Math.min(geometry.charU16[index + 1], from + (cp === undefined ? 0 : cp > 0xffff ? 2 : 1));
            chunk.push({ index, from, to,
                rect: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
                coordinate: (x0 + x1) * dx + (y0 + y1) * dy });
        }
        if (chunk.length) { chunk.sort(compare); chunks.push(chunk); }
        const heap: { glyph: Glyph; chunk: number; next: number }[] = [];
        const push = (item: typeof heap[number]) => {
            let i = heap.length; heap.push(item);
            while (i > 0) { const parent = (i - 1) >> 1; if (compare(heap[parent].glyph, item.glyph) <= 0) break; heap[i] = heap[parent]; i = parent; }
            heap[i] = item;
        };
        const pop = () => {
            const first = heap[0], last = heap.pop()!;
            if (heap.length) {
                let i = 0;
                while (i * 2 + 1 < heap.length) {
                    let child = i * 2 + 1;
                    if (child + 1 < heap.length && compare(heap[child + 1].glyph, heap[child].glyph) < 0) child++;
                    if (compare(last.glyph, heap[child].glyph) <= 0) break;
                    heap[i] = heap[child]; i = child;
                }
                heap[i] = last;
            }
            return first;
        };
        chunks.forEach((items, index) => push({ glyph: items[0], chunk: index, next: 1 }));
        const runs: Rect[] = [];
        let previous: Rect | undefined, processed = 0;
        while (heap.length) {
            const entry = pop(), glyph = entry.glyph, next = chunks[entry.chunk][entry.next];
            if (next) push({ glyph: next, chunk: entry.chunk, next: entry.next + 1 });
            // Runs are held to the end of their line, whose height they take below: the pause only gives the thread back.
            if (++processed === 256) { yield []; processed = 0; }
            if (glyph.to <= glyph.from || glyph.from >= high || glyph.to <= low) { previous = undefined; continue; }
            const rect = glyph.rect;
            let merge = false;
            if (previous && horizontal) {
                const gap = Math.max(0, rect.x - (previous.x + previous.width), previous.x - (rect.x + rect.width));
                merge = gap <= tolerance * 2 && Math.abs(rect.y - previous.y) <= tolerance &&
                    Math.abs(rect.y + rect.height - previous.y - previous.height) <= tolerance;
            } else if (previous && vertical) {
                const gap = Math.max(0, rect.y - (previous.y + previous.height), previous.y - (rect.y + rect.height));
                merge = gap <= tolerance * 2 && Math.abs(rect.x - previous.x) <= tolerance &&
                    Math.abs(rect.x + rect.width - previous.x - previous.width) <= tolerance;
            }
            if (previous && merge) {
                const right = Math.max(previous.x + previous.width, rect.x + rect.width);
                const bottom = Math.max(previous.y + previous.height, rect.y + rect.height);
                previous.x = Math.min(previous.x, rect.x); previous.y = Math.min(previous.y, rect.y);
                previous.width = right - previous.x; previous.height = bottom - previous.y;
            } else {
                const next = { ...rect };
                if (previous && (horizontal || vertical)) bridgeWordGap(previous, next, horizontal);
                previous = next; runs.push(previous);
            }
        }
        // Every run takes the line's full height (its width, on a vertical line), as Preview draws a line: a
        // superscript's box covers only the top of the line, and the textbook's "radioactive ²¹²Pb" left a white notch
        // beneath the "212" inside an otherwise solid line.
        if ((horizontal || vertical) && runs.length > 1) {
            const [start, size] = horizontal ? ['y', 'height'] as const : ['x', 'width'] as const;
            let low = Infinity, high = -Infinity;
            for (const run of runs) { low = Math.min(low, run[start]); high = Math.max(high, run[start] + run[size]); }
            for (const run of runs) { run[start] = low; run[size] = high - low; }
        }
        yield runs;
    }
}
