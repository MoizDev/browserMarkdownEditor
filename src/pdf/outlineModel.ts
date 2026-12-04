import type { RawOutlineNode } from './engine/types';
import type { PdfLinkDestination } from './pdfLinkModel';

/** One outline entry, flattened in document (preorder) order: an entry's subtree is the entries after it up to `end`. */
export interface PdfOutlineEntry {
    readonly title: string;
    readonly depth: number;
    readonly parent: number;
    readonly end: number;
    readonly dest?: PdfLinkDestination;
}

/** Where an entry points, in the order a reader meets it: its page, then its top on that page (page units, top-down). */
interface Anchor { readonly page: number; readonly top: number; readonly index: number }

export interface PdfOutline {
    readonly entries: readonly PdfOutlineEntry[];
    readonly anchors: readonly Anchor[];
}

/** A reading position: the page shown and how far down it the reader is (page units, top-down). */
export interface PdfReadingPoint { readonly page: number; readonly y: number }

const MAX_ENTRIES = 20_000;

function destinationTop(dest: PdfLinkDestination): number {
    const [a, b, , d] = dest.params;
    switch (dest.view) {
        case 'XYZ': return dest.params.length === 2 ? b : 0;
        case 'FitH': case 'FitBH': return dest.params.length === 1 ? a : 0;
        case 'FitR': return dest.params.length === 4 ? Math.min(b, d) : 0;
        default: return 0;
    }
}

export function pdfOutline(tree: readonly RawOutlineNode[]): PdfOutline {
    const entries: PdfOutlineEntry[] = [];
    const visit = (nodes: readonly RawOutlineNode[], depth: number, parent: number) => {
        for (const node of nodes) {
            if (entries.length >= MAX_ENTRIES) return;
            const index = entries.length;
            const entry = { title: node.title.trim() || 'Untitled', depth, parent, end: index + 1, ...(node.dest ? { dest: node.dest } : {}) };
            entries.push(entry);
            visit(node.children, depth + 1, index);
            entry.end = entries.length;
        }
    };
    visit(tree, 0, -1);
    const anchors: Anchor[] = [];
    for (let index = 0; index < entries.length; index++) {
        const dest = entries[index].dest;
        if (dest) anchors.push({ page: dest.page, top: Math.max(0, destinationTop(dest)), index });
    }
    // Ties keep document order, so of a chapter and its first section on one spot the section (later, deeper) wins.
    anchors.sort((a, b) => a.page - b.page || a.top - b.top || a.index - b.index);
    return { entries, anchors };
}

/** The deepest entry at or before the reading point (Preview's highlight), or -1 before the first. */
export function outlineEntryAt(outline: PdfOutline, point: PdfReadingPoint): number {
    const { anchors } = outline;
    let lo = 0, hi = anchors.length;
    while (lo < hi) {
        const mid = (lo + hi) >> 1, anchor = anchors[mid];
        // One point of slack: a destination the view was sent to lands exactly on the reading line, give or take rounding.
        if (anchor.page < point.page || (anchor.page === point.page && anchor.top <= point.y + 1)) lo = mid + 1;
        else hi = mid;
    }
    return lo ? anchors[lo - 1].index : -1;
}

export function hasChildren(outline: PdfOutline, index: number): boolean {
    const entry = outline.entries[index];
    return !!entry && entry.end > index + 1;
}

/** The entries shown with these branches expanded, in order. */
export function visibleOutlineRows(outline: PdfOutline, expanded: ReadonlySet<number>): number[] {
    const rows: number[] = [], { entries } = outline;
    for (let index = 0; index < entries.length;) {
        rows.push(index);
        index = expanded.has(index) ? index + 1 : entries[index].end;
    }
    return rows;
}

export function outlineAncestors(outline: PdfOutline, index: number): number[] {
    const result: number[] = [];
    for (let at = outline.entries[index]?.parent ?? -1; at >= 0; at = outline.entries[at].parent) result.push(at);
    return result;
}
