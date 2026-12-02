import type { PdfPoolDocument } from '../pool/types';
import { getPdfFontEpoch, subscribePdfFontEpoch } from '../fonts/profiles';
import { validatePdfProbe } from '../pool/validateControl';
import { auditCount } from '../../platform/render/renderAudit';
import { EMPHASIS_ALGORITHM, EMPHASIS_MAX_PROBE_PIXELS, EMPHASIS_REVISION, EMPHASIS_STROKE_EM } from './profile';
import type { EmphasisSpec, PageProbeResult } from './types';

export type PdfEmphasisCapability = { kind: 'active' | 'inactive' | 'unavailable' | 'unknown'; reason?: string };
export type PdfEmphasisVariant = { variant: 'plain'; profileKey: 'plain' } |
    { variant: 'emphasis'; profileKey: string; emphasis: EmphasisSpec };
/** How a view holds its pages (`pdfEmphasisMotion`, `./motion`). */
export type PdfEmphasisMotion = 'passing' | 'drawing' | 'rest';

export interface PdfEmphasisController {
    /** Pages `passing` the view are remembered for `capability` and never probed. With Word emphasis off only the page the
     *  view RESTS on is probed (for the toggle); on, the probe decides how a page is drawn, so the pages are probed while
     *  the view draws them too. */
    setVisiblePages(pages: readonly number[], focusedPage: number, visible: boolean, motion?: PdfEmphasisMotion): void;
    setEnabled(enabled: boolean): void;
    variant(page: number): PdfEmphasisVariant;
    capability(page: number): PdfEmphasisCapability;
    revision(): number;
    subscribe(listener: () => void): () => void;
    dispose(): void;
}

type Verdict = { result: PageProbeResult } | { error: true };
type Flight = { page: number; epoch: number; controller: AbortController; promise: Promise<PageProbeResult> };
const CACHE_LIMIT = 256, SCHEDULE_LIMIT = 256;
const PLAIN: PdfEmphasisVariant = Object.freeze({ variant: 'plain', profileKey: 'plain' });
const REASONS: Record<NonNullable<PageProbeResult['reason']>, string> = {
    'no-text': 'This page has no text to emphasize; a scanned page is a picture of its words.',
    'no-eligible-prefixes': 'No word on this page can be emphasized safely: its text is see-through, outlined, overlapping or right-to-left.',
    'ambiguous-glyphs': 'This page’s letters overlap in ways that cannot be emphasized safely.',
    'type3-glyphs': 'This page’s letters are Type 3 glyphs, small drawings rather than font outlines, which cannot be thickened.',
    'no-visible-change': 'Thickening this page’s letters changes nothing on screen: the PDF draws them in a way that cannot be thickened, such as Type 3 glyphs or text under a scanned image.',
};

export function createPdfEmphasisController(document: PdfPoolDocument): PdfEmphasisController {
    const locale = new Intl.Segmenter(undefined, { granularity: 'word' }).resolvedOptions().locale;
    const emphasis: EmphasisSpec = Object.freeze({ algorithm: EMPHASIS_ALGORITHM, revision: EMPHASIS_REVISION,
        strokeEm: EMPHASIS_STROKE_EM, locale });
    const listeners = new Set<() => void>(), verdicts = new Map<number, Verdict>();
    let epoch = getPdfFontEpoch(document.docKey), enabled = false, visible = false, disposed = false;
    let pages: number[] = [], scheduled: number[] = [], focused = -1, flight: Flight | undefined, revision = 0;
    let motion: PdfEmphasisMotion = 'rest';
    const canCopy = () => !document.info.encrypted || (document.info.permissions !== null &&
        Number.isSafeInteger(document.info.permissions) && (document.info.permissions & 16) !== 0);
    const validPage = (page: number) => Number.isSafeInteger(page) && page >= 0 && page < document.info.pageCount;
    const key = (value: number) => JSON.stringify(['pdf-emphasis-v1', EMPHASIS_ALGORITHM, EMPHASIS_REVISION,
        EMPHASIS_STROKE_EM, locale, 'page-probe-v1', 'annotations-forms', 'opaque-white', value]);
    const notify = () => {
        revision++;
        for (const listener of [...listeners]) { try { listener(); } catch { /* Other subscribers still need the new state. */ } }
    };
    const cancel = () => { const old = flight; flight = undefined; old?.controller.abort(); };
    const remember = (page: number, verdict: Verdict) => {
        verdicts.delete(page); verdicts.set(page, verdict);
        while (verdicts.size > CACHE_LIMIT) verdicts.delete(verdicts.keys().next().value!);
    };
    const priority = (page: number): 0 | 3 => enabled && page === focused ? 0 : 3;
    // Off, only the page the view rests on is probed, for the Word emphasis toggle's availability and reason: each probe
    // is a render on the document's emphasis clone (~83 MB of a worker's baseline on the 190 MB textbook), and probing
    // every visible page while the toggle was off cost 45–71 probes per 50-page fling, 2–3 of which ever finished.
    const reschedule = () => {
        const anchor = focused >= 0 ? focused : pages[0];
        scheduled = !enabled ? anchor === undefined ? [] : [anchor] : pages.length <= SCHEDULE_LIMIT ? pages : [...pages]
            .sort((a, b) => Math.abs(a - focused) - Math.abs(b - focused) || a - b).slice(0, SCHEDULE_LIMIT);
        if (flight && (!scheduled.includes(flight.page) ||
            (scheduled.includes(focused) && focused !== flight.page && !verdicts.has(focused)))) cancel();
        if (flight) document.reprioritise(flight.promise, priority(flight.page));
    };
    // On, the probe decides how a page is drawn, so a page the view draws is probed: probed only at rest, every page a
    // reading-pace scroll brought in (OpenStax Biology 2e, 3 pages in 7.5 s) stayed plain while it scrolled in, and after
    // a 4-page fling the page turned bold 0.5-0.6 s after the stop (now emphasized in the first picture, 0.16 s after it).
    const probing = () => motion === 'rest' || enabled && motion === 'drawing';
    const pump = () => {
        if (disposed || document.closed || !visible || !probing() || !canCopy() || flight) return;
        const ordered = scheduled.includes(focused) ? [focused, ...scheduled.filter(page => page !== focused)] : scheduled;
        const page = ordered.find(item => !verdicts.has(item));
        if (page === undefined) return;
        const controller = new AbortController(), currentEpoch = epoch;
        const args = { page, ...emphasis, profileKey: key(currentEpoch), maxPixels: EMPHASIS_MAX_PROBE_PIXELS };
        let promise: Promise<PageProbeResult>;
        try { promise = document.probe(args, { priority: priority(page), signal: controller.signal }); }
        catch { remember(page, { error: true }); notify(); queueMicrotask(pump); return; }
        const current: Flight = { page, epoch: currentEpoch, controller, promise }, started = performance.now();
        flight = current;
        void promise.then(value => {
            if (flight !== current || controller.signal.aborted || disposed || document.closed || epoch !== currentEpoch) return;
            try {
                const result = validatePdfProbe(value, { ...args, docKey: document.docKey });
                // A rendered probe is three full-page renders; one decided from the page's text renders nothing.
                auditCount('pdf-emphasis', result.probe.rendered ? 'probe:rendered' : 'probe:from-text', 1, { ms: Math.round(performance.now() - started) });
                remember(page, { result });
            }
            catch { remember(page, { error: true }); }
        }, () => {
            if (flight === current && !controller.signal.aborted && !disposed && !document.closed && epoch === currentEpoch) remember(page, { error: true });
        }).finally(() => {
            if (flight !== current) return;
            flight = undefined;
            if (!disposed) { notify(); pump(); }
        });
    };
    const unsubscribeFont = subscribePdfFontEpoch(document.docKey, () => {
        if (disposed) return;
        const next = getPdfFontEpoch(document.docKey);
        if (next === epoch) return;
        epoch = next; cancel(); verdicts.clear(); notify(); pump();
    });
    return {
        setVisiblePages(next, focusedPage, isVisible, nextMotion = 'rest') {
            if (disposed) return;
            if (!Array.isArray(next) || next.length > document.info.pageCount || next.some(page => !validPage(page)) ||
                !Number.isSafeInteger(focusedPage) || focusedPage < -1 || focusedPage >= document.info.pageCount || typeof isVisible !== 'boolean' ||
                (nextMotion !== 'passing' && nextMotion !== 'drawing' && nextMotion !== 'rest')) {
                throw new RangeError('Invalid PDF emphasis visibility');
            }
            const unique = [...new Set(next)];
            const could = probing();
            motion = nextMotion;
            if (focused === focusedPage && visible === isVisible && pages.length === unique.length &&
                pages.every((page, index) => page === unique[index])) { if (!could && probing()) pump(); return; }
            const wasVisible = visible;
            pages = unique; focused = focusedPage; visible = isVisible;
            reschedule();
            // Only a verdict, the switch or the font epoch changes what a page draws or what its toggle says, so only those
            // notify: one per visible-page change (and per probe started) re-rendered the PDF view 637 times and App 111
            // times in one 4.6 s fling, through the capabilities it pushes to the tab.
            if (!visible && wasVisible) {
                cancel();
                let forgot = false;
                for (const [page, verdict] of verdicts) if ('error' in verdict) { verdicts.delete(page); forgot = true; }
                if (forgot) notify();
            }
            pump();
        },
        setEnabled(next) {
            if (disposed || enabled === next) return;
            enabled = next;
            reschedule();
            notify(); pump();
        },
        variant(page) {
            if (disposed || document.closed || !enabled || !validPage(page) || !canCopy()) return PLAIN;
            const verdict = verdicts.get(page);
            return verdict && 'result' in verdict && verdict.result.capability === 'supported' && verdict.result.changedPixels > 0
                ? { variant: 'emphasis', profileKey: key(epoch), emphasis } : PLAIN;
        },
        capability(page) {
            if (disposed || document.closed) return { kind: 'unavailable', reason: 'PDF session is closed.' };
            if (!validPage(page)) return { kind: 'unavailable', reason: 'PDF page is unavailable.' };
            if (!canCopy()) return { kind: 'unavailable', reason: 'This PDF does not permit text extraction.' };
            const verdict = verdicts.get(page);
            if (!verdict) return { kind: 'unknown', reason: visible && scheduled.includes(page) ? 'Checking word emphasis…'
                : visible && enabled && pages.includes(page) ? 'This page is too far from the one in view to be checked.'
                    : 'Word emphasis has not been checked on this page.' };
            if ('error' in verdict) return { kind: 'unavailable', reason: 'Word emphasis could not be verified. Retry when the page is available.' };
            if (verdict.result.capability === 'supported' && verdict.result.changedPixels > 0) return { kind: 'active' };
            return { kind: 'inactive', reason: verdict.result.reason ? REASONS[verdict.result.reason] : 'Word emphasis is unavailable on this page.' };
        },
        revision: () => revision,
        subscribe(listener) { if (disposed) return () => {}; listeners.add(listener); return () => { listeners.delete(listener); }; },
        dispose() { if (disposed) return; disposed = true; cancel(); unsubscribeFont(); verdicts.clear(); pages = []; scheduled = []; notify(); listeners.clear(); },
    };
}
