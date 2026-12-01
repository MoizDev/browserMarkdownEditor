import type { PageGeometry } from '../../platform/types';
import type { PdfPoolDocument } from '../pool/types';

// Requests in flight at once. One at a time, Annotate waited 9.9 s on 1,640 round trips for an 820-page textbook;
// a bounded window keeps the pool's other work (the visible pages) moving between them.
const WINDOW = 16;

function matchingGeometry(a: Readonly<PageGeometry>, b: Readonly<PageGeometry>): boolean {
    return a.index === b.index && a.width === b.width && a.height === b.height && a.rotate === b.rotate &&
        a.userUnit === b.userUnit && a.toUserSpace.length === 6 && b.toUserSpace.length === 6 &&
        a.toUserSpace.every((value, index) => value === b.toUserSpace[index]);
}

/** Every page's geometry from one document. */
export async function pageGeometries(doc: PdfPoolDocument, signal: AbortSignal, guard: () => void,
    progress?: (done: number, count: number) => void): Promise<Readonly<PageGeometry>[]> {
    const count = doc.info.pageCount, pages = new Array<Readonly<PageGeometry>>(count);
    let next = 0, done = 0;
    const lane = async () => {
        while (next < count) {
            const page = next++, geometry = await doc.resolveGeometry(page, { priority: 0, signal });
            guard();
            pages[page] = Object.freeze({ ...geometry, toUserSpace: Object.freeze([...geometry.toUserSpace]) as PageGeometry['toUserSpace'] });
            progress?.(++done, count);
        }
    };
    await Promise.all(Array.from({ length: Math.min(WINDOW, count) }, lane));
    return pages;
}

/** Every page's geometry from the pristine, each proved equal to the visible outer page's, or null at the first page
 * that differs. */
export async function provedPageGeometries(outer: PdfPoolDocument, original: PdfPoolDocument, signal: AbortSignal,
    guard: () => void, progress?: (done: number, count: number) => void): Promise<Readonly<PageGeometry>[] | null> {
    const count = original.info.pageCount, pages = new Array<Readonly<PageGeometry>>(count);
    let next = 0, done = 0, mismatch = false;
    const lane = async () => {
        while (!mismatch && next < count) {
            const page = next++;
            const [visible, pristine] = await Promise.all([outer.resolveGeometry(page, { priority: 0, signal }),
                original.resolveGeometry(page, { priority: 0, signal })]);
            guard();
            if (!matchingGeometry(visible, pristine)) { mismatch = true; return; }
            pages[page] = Object.freeze({ ...pristine, toUserSpace: Object.freeze([...pristine.toUserSpace]) as PageGeometry['toUserSpace'] });
            progress?.(++done, count);
        }
    };
    await Promise.all(Array.from({ length: Math.min(WINDOW, count) }, lane));
    return mismatch ? null : pages;
}
