import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from 'react';
import type { PdfLinkDestination } from '../pdf/pdfLinkModel';
import type { PdfPoolDocument } from '../pdf/pool/types';
import { hasChildren, outlineAncestors, outlineEntryAt, pdfOutline, visibleOutlineRows, type PdfOutline, type PdfReadingPoint } from '../pdf/outlineModel';
import { clampPdfContentsWidth, PDF_CONTENTS_WIDTH } from '../utils/pdfViewState';
import './PdfContents.css';

/** What the sidebar reads from the page view. `subscribe` fires when the page shown changes and when the view comes to
 *  rest, never per frame of a scroll; `point` is the reading position then, null until the view has first rested. */
export interface PdfContentsPort {
    subscribe(listener: () => void): () => void;
    point(): PdfReadingPoint | null;
    /** The navigation revision (`pdfViewState`): any scroll, key or link the reader makes after an entry's jump changes it. */
    revision(): number;
}

interface Props {
    readonly document: PdfPoolDocument;
    readonly port: PdfContentsPort;
    readonly width: number;
    /** Resolves with the navigation revision of the jump once it is made, or null if it was not. */
    readonly onNavigate: (dest: PdfLinkDestination) => Promise<number | null>;
    /** A width the reader is dragging to (`done` false, every move) or has chosen (`done` true). */
    readonly onResize: (width: number, done: boolean) => void;
}

// Preview's proportions, measured on the reference screenshot of its sidebar on the biology book: small type on an airy
// row (its pitch 3.2 times the type, ours 2.5 at 11 px) in a medium weight, the top level's titles 1.55 em in from the
// card's edge, each level 1 em further, the chevron centred 0.65 em before its title and the highlight 2 px in from the
// card's sides (PdfContents.css), in a card about 18 em wide (Preview's 16) that cuts long titles short (`PDF_CONTENTS_WIDTH`).
const ROW = 28, PAD = 6, OVERSCAN = 8, INDENT = 11, BASE_INDENT = 13, CHEVRON = 12, CHEVRON_GAP = 7;
// The highlight follows the reading position at most this often while the view moves: a swipe crosses up to two pages a frame,
// and each change of the lit entry re-renders the list (a page-by-page update would be one render per frame of a hard swipe).
const FOLLOW_MS = 100;
// A wait label shows only once the wait is noticeable, as the PDF pane's own (`.is-waiting`, 400 ms).
const WAIT_LABEL_MS = 400;

type Load = { state: 'waiting' | 'loading' } | { state: 'ready'; outline: PdfOutline } | { state: 'failed' };
interface Memory { outline?: PdfOutline; expanded: Set<number>; scrollTop: number; lit: number }
// What the sidebar knows of each open document, kept while the sidebar is closed or its pane hidden: the outline (one read
// by the text worker per document; a few KB) and how the reader left the tree.
const memories = new WeakMap<PdfPoolDocument, Memory>();
function memoryOf(document: PdfPoolDocument): Memory {
    let memory = memories.get(document);
    if (!memory) { memory = { expanded: new Set(), scrollTop: 0, lit: -1 }; memories.set(document, memory); }
    return memory;
}

function Chevron() {
    return <svg viewBox="0 0 10 10" width="12" height="12" aria-hidden="true"><path d="M3.6 2 6.6 5 3.6 8" fill="none" stroke="currentColor" strokeWidth="1.15" strokeLinecap="round" strokeLinejoin="round" /></svg>;
}

function PdfContents({ document: pdf, port, width, onNavigate, onResize }: Props) {
    const prefix = useId().replaceAll(':', '');
    const memory = memoryOf(pdf);
    const [load, setLoad] = useState<Load>(() => memory.outline ? { state: 'ready', outline: memory.outline } : { state: 'waiting' });
    const [attempt, setAttempt] = useState(0);
    const [waitLabel, setWaitLabel] = useState(false);
    const [expanded, setExpanded] = useState<ReadonlySet<number>>(() => new Set(memory.expanded));
    const [lit, setLit] = useState(memory.lit);
    const [cursor, setCursor] = useState(-1);
    const [scroll, setScroll] = useState(memory.scrollTop), [height, setHeight] = useState(0);
    const treeRef = useRef<HTMLDivElement>(null), rootRef = useRef<HTMLElement>(null);
    const pinned = useRef<{ index: number; revision: number } | null>(null);
    const outline = load.state === 'ready' ? load.outline : null;
    const rows = useMemo(() => outline ? visibleOutlineRows(outline, expanded) : [], [outline, expanded]);
    const rowOf = useMemo(() => new Map(rows.map((entry, row) => [entry, row])), [rows]);
    useEffect(() => { memory.expanded = new Set(expanded); }, [memory, expanded]);

    // Read once the view has first rested: the outline goes to the document's text worker, which on a one-renderer machine is
    // the worker drawing the first page.
    useEffect(() => {
        if (memory.outline) return;
        const controller = new AbortController();
        let started = false;
        const start = () => {
            if (started || !port.point()) return;
            started = true;
            setLoad({ state: 'loading' });
            void pdf.outline({ priority: 1, signal: controller.signal }).then(tree => {
                if (controller.signal.aborted) return;
                const read = pdfOutline(tree);
                memory.outline = read;
                setLoad({ state: 'ready', outline: read });
            }, () => { if (!controller.signal.aborted && !pdf.closed) setLoad({ state: 'failed' }); });
        };
        const unsubscribe = port.subscribe(start);
        start();
        return () => { unsubscribe(); controller.abort(); };
    }, [pdf, port, memory, attempt]);
    useEffect(() => {
        setWaitLabel(false);
        if (load.state !== 'waiting' && load.state !== 'loading') return;
        const timer = setTimeout(() => setWaitLabel(true), WAIT_LABEL_MS);
        return () => clearTimeout(timer);
    }, [load.state]);

    const reveal = useCallback((row: number, centre: boolean) => {
        const tree = treeRef.current;
        if (!tree || row < 0) return;
        const top = PAD + row * ROW, bottom = top + ROW, view = tree.clientHeight;
        if (top >= tree.scrollTop + PAD && bottom <= tree.scrollTop + view - PAD) return;
        tree.scrollTop = centre ? Math.max(0, top - (view - ROW) / 2) : top < tree.scrollTop + PAD ? top - PAD : bottom - view + PAD;
    }, []);

    // Follow the reading position: the deepest entry at or before it is lit and its branches open; a jump to an entry keeps that
    // entry lit until the reader moves on (two entries can share a spot, and the end of a book cannot be scrolled to the top).
    const follow = useRef<() => void>(() => {});
    follow.current = () => {
        if (!outline) return;
        const point = port.point();
        if (!point) return;
        const pin = pinned.current;
        if (pin && pin.revision !== port.revision()) pinned.current = null;
        const next = pinned.current?.index ?? outlineEntryAt(outline, point);
        if (next === memory.lit) return;
        memory.lit = next;
        setLit(next);
        const ancestors = outlineAncestors(outline, next);
        if (ancestors.some(index => !expanded.has(index))) setExpanded(old => new Set([...old, ...ancestors]));
        pendingReveal.current = true;
    };
    const pendingReveal = useRef(false);
    useEffect(() => {
        if (!outline) return;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const tick = () => { timer = null; follow.current(); };
        const unsubscribe = port.subscribe(() => { timer ??= setTimeout(tick, FOLLOW_MS); });
        follow.current();
        return () => { unsubscribe(); if (timer) clearTimeout(timer); };
    }, [outline, port, memory]);

    // The lit row (or the branch it is folded into) scrolls into view, the reader's focus staying where it is.
    const shown = useMemo(() => {
        if (!outline || lit < 0) return -1;
        if (rowOf.has(lit)) return lit;
        return outlineAncestors(outline, lit).find(index => rowOf.has(index)) ?? -1;
    }, [outline, lit, rowOf]);
    useLayoutEffect(() => {
        if (treeRef.current && memory.scrollTop) treeRef.current.scrollTop = memory.scrollTop;
    }, [outline, memory]);
    useLayoutEffect(() => {
        if (!pendingReveal.current) return;
        pendingReveal.current = false;
        reveal(rowOf.get(shown) ?? -1, true);
    }, [lit, shown, rowOf, reveal]);

    useLayoutEffect(() => {
        const tree = treeRef.current;
        if (!tree) return;
        const measure = () => setHeight(tree.clientHeight);
        measure();
        const observer = new ResizeObserver(measure);
        observer.observe(tree);
        return () => observer.disconnect();
    }, [outline]);

    const toggle = useCallback((index: number) => setExpanded(old => {
        const next = new Set(old);
        if (next.has(index)) next.delete(index); else next.add(index);
        return next;
    }), []);
    const activate = useCallback((index: number) => {
        const entry = outline?.entries[index];
        if (!entry) return;
        if (!entry.dest) { if (hasChildren(outline, index)) toggle(index); return; }
        void onNavigate(entry.dest).then(revision => {
            if (revision === null) return;
            pinned.current = { index, revision };
            follow.current();
        });
    }, [outline, onNavigate, toggle]);
    const moveTo = useCallback((row: number) => {
        const entry = rows[Math.max(0, Math.min(rows.length - 1, row))];
        if (entry === undefined) return;
        setCursor(entry);
        reveal(rowOf.get(entry) ?? -1, false);
    }, [rows, rowOf, reveal]);

    const cursorRow = rowOf.get(cursor) ?? rowOf.get(shown) ?? 0;
    const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if (!outline || !rows.length || event.metaKey || event.ctrlKey || event.altKey) return;
        const entry = rows[cursorRow], page = Math.max(1, Math.floor((height - 2 * PAD) / ROW) - 1);
        switch (event.key) {
            case 'ArrowDown': moveTo(cursorRow + 1); break;
            case 'ArrowUp': moveTo(cursorRow - 1); break;
            case 'PageDown': moveTo(cursorRow + page); break;
            case 'PageUp': moveTo(cursorRow - page); break;
            case 'Home': moveTo(0); break;
            case 'End': moveTo(rows.length - 1); break;
            case 'ArrowRight':
                if (!hasChildren(outline, entry)) break;
                if (!expanded.has(entry)) { toggle(entry); setCursor(entry); } else moveTo(cursorRow + 1);
                break;
            case 'ArrowLeft':
                if (hasChildren(outline, entry) && expanded.has(entry)) { toggle(entry); setCursor(entry); }
                else if (outline.entries[entry].parent >= 0) moveTo(rowOf.get(outline.entries[entry].parent) ?? cursorRow);
                break;
            case 'Enter': case ' ': setCursor(entry); activate(entry); break;
            default: return;
        }
        event.preventDefault();
        event.stopPropagation();
    };

    // A truncated title shows in full in the app's tooltip; one that fits has none. Measured after each render of the rows
    // (a few dozen elements), never while the pages scroll unless the lit entry changes.
    useLayoutEffect(() => {
        for (const row of treeRef.current?.querySelectorAll<HTMLElement>('.pdf-contents-row') ?? []) {
            const title = row.lastElementChild as HTMLElement | null;
            if (title && title.scrollWidth > title.clientWidth) row.setAttribute('data-tooltip', title.textContent ?? '');
            else row.removeAttribute('data-tooltip');
        }
    });

    const resize = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;
        event.preventDefault();
        const handle = event.currentTarget, viewer = rootRef.current?.parentElement, start = event.clientX;
        const from = rootRef.current?.getBoundingClientRect().width ?? width;
        let next = width;
        handle.setPointerCapture(event.pointerId);
        handle.classList.add('is-resizing');
        // The width follows the pointer through the viewer's CSS variable and the view's camera, not React state: nothing
        // re-renders while the pages refit beside the edge.
        const move = (moved: PointerEvent) => {
            next = clampPdfContentsWidth(from + moved.clientX - start);
            viewer?.style.setProperty('--pdf-contents-width', `${next}px`);
            onResize(next, false);
        };
        const end = () => {
            handle.classList.remove('is-resizing');
            handle.removeEventListener('pointermove', move);
            handle.removeEventListener('pointerup', end);
            handle.removeEventListener('pointercancel', end);
            onResize(next, true);
        };
        handle.addEventListener('pointermove', move);
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
    };
    const resizeByKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        const step = event.shiftKey ? 48 : 16;
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') onResize(clampPdfContentsWidth(width + (event.key === 'ArrowLeft' ? -step : step)), true);
        else if (event.key === 'Home' || event.key === 'End') onResize(event.key === 'Home' ? PDF_CONTENTS_WIDTH.min : PDF_CONTENTS_WIDTH.max, true);
        else return;
        event.preventDefault();
        event.stopPropagation();
    };

    // Deeper levels line up at 40% of the card: a fixed cap of 160 px left a 12th level 25 px of title ("Dept…") at 200 px.
    const maxIndent = Math.max(BASE_INDENT, Math.round(width * 0.4));
    const first = Math.max(0, Math.floor((scroll - PAD) / ROW) - OVERSCAN);
    const last = Math.min(rows.length, Math.ceil((scroll + height) / ROW) + OVERSCAN);
    const message = load.state === 'failed' ? null : load.state !== 'ready' ? (waitLabel ? 'Loading contents…' : '')
        : !rows.length ? 'No table of contents.' : null;
    // Nothing to list (no contents, or they could not be read): the card fits its sentence instead of standing as an empty panel,
    // and the pages keep their place beside it.
    const compact = load.state === 'failed' || (load.state === 'ready' && !rows.length);
    return <nav ref={rootRef} className={`pdf-contents${compact ? ' is-compact' : ''}`} aria-label="Table of contents"
        onContextMenu={event => { event.preventDefault(); event.stopPropagation(); }}
        onDragOver={event => event.preventDefault()} onDrop={event => event.preventDefault()}>
        {load.state === 'failed' ? <div className="pdf-contents-message" role="status">
            <span>The table of contents could not be read.</span>
            <button type="button" className="pdf-contents-retry" onClick={() => setAttempt(value => value + 1)}>Try again</button>
        </div> : message !== null ? <div className={`pdf-contents-message${load.state === 'ready' ? '' : ' is-waiting'}`} role="status">{message}</div>
        : <div ref={treeRef} className="pdf-contents-tree" role="tree" aria-label="Table of contents" tabIndex={0}
            aria-activedescendant={rows.length ? `${prefix}-${rows[cursorRow]}` : undefined}
            onKeyDown={onKeyDown} onScroll={event => { memory.scrollTop = event.currentTarget.scrollTop; setScroll(event.currentTarget.scrollTop); }}>
            <div className="pdf-contents-rows" style={{ height: rows.length * ROW + 2 * PAD }}>
                {rows.slice(first, last).map((entry, offset) => {
                    const row = first + offset, item = outline!.entries[entry], branch = hasChildren(outline!, entry), open = expanded.has(entry);
                    const indent = Math.min(maxIndent, BASE_INDENT + item.depth * INDENT);
                    return <div key={entry} id={`${prefix}-${entry}`} role="treeitem" aria-level={item.depth + 1}
                        aria-expanded={branch ? open : undefined} aria-selected={entry === shown} aria-current={entry === shown ? 'location' : undefined}
                        data-tooltip-position="right"
                        className={`pdf-contents-row${entry === shown ? ' is-current' : ''}${row === cursorRow ? ' is-cursor' : ''}`}
                        style={{ top: PAD + row * ROW, paddingLeft: indent }}
                        onClick={() => { setCursor(entry); activate(entry); }}>
                        {branch && <span className={`pdf-contents-chevron${open ? ' is-open' : ''}`} style={{ left: indent - CHEVRON_GAP - CHEVRON / 2 }}
                            aria-hidden="true" onClick={event => { event.stopPropagation(); setCursor(entry); toggle(entry); }}><Chevron /></span>}
                        <span className="pdf-contents-title">{item.title}</span>
                    </div>;
                })}
            </div>
        </div>}
        {!compact && <div className="pdf-contents-resize" role="separator" aria-orientation="vertical" aria-label="Resize table of contents"
            aria-valuemin={PDF_CONTENTS_WIDTH.min} aria-valuemax={PDF_CONTENTS_WIDTH.max} aria-valuenow={width} tabIndex={0}
            onPointerDown={resize} onKeyDown={resizeByKey} onDoubleClick={() => onResize(PDF_CONTENTS_WIDTH.initial, true)} />}
    </nav>;
}

export default memo(PdfContents);

export function ContentsToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
    return <button type="button" className={`pdf-viewer-outline-toggle${open ? ' is-on' : ''}`} onClick={onToggle}
        data-tooltip={open ? 'Hide table of contents' : 'Show table of contents'} aria-label="Table of contents" aria-pressed={open}>
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
            <path d="M5 6h14M8 10h11M8 14h11M5 18h14" />
        </svg>
    </button>;
}
