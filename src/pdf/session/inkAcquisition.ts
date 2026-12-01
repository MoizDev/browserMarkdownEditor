import { inkReadOnlyText } from './inkReadOnlyText';
import { Sha256 } from '../../utils/sha256';
import { tiledPdfCapabilities } from '../../utils/pdfCapabilities';
import { NATIVE_FORMAT_ID } from '../../whiteboard/format/identity';
import type { PdfPoolDocument } from '../pool/types';
import { pdfDocKey } from '../worker/protocol';
import { validateBoardWriteIdentity } from '../writing/boardIdentity';
import type { PdfInkInspection } from '../writing/inkInspection.types';
import type { WriterSource } from '../writing/protocol';
import { typedPdfWriter } from '../writing/writerClient';
import { getSharedPdfPool } from './startup';
import { createPdfInkBackdrop } from './inkBackdrop';
import { pageGeometries, provedPageGeometries } from './inkPageGeometry';
import { reportPdfInkStep } from './inkProgress';
import type { PdfInkAcquisition, PdfInkAcquisitionOptions, PdfReadOnlyInkSource } from './inkAcquisition.types';

const HASH = /^[0-9a-f]{64}$/;
const MEDIA = /^board-media\/([0-9a-f]{64})\.[a-zA-Z0-9]{1,16}$/;
const stale = () => new DOMException('PDF ink source is no longer current', 'AbortError');
const ownedBlob = (value: unknown): value is Blob => value instanceof Blob &&
    !(typeof File !== 'undefined' && value instanceof File) && value.size > 0 && value.size < 0x80000000;

async function chunkedBlobSha256(blob: Blob, guard: () => void): Promise<string> {
    const hash = new Sha256();
    for (let offset = 0; offset < blob.size; offset += 1024 * 1024) {
        guard();
        const bytes = await blob.slice(offset, offset + 1024 * 1024).arrayBuffer();
        guard();
        hash.update(new Uint8Array(bytes));
    }
    guard();
    return hash.digest();
}

function policyReason(doc: PdfPoolDocument): string | null {
    const policy = tiledPdfCapabilities(doc.info);
    if (policy.encrypted !== false) return inkReadOnlyText('encrypted');
    if (policy.signed !== false) return inkReadOnlyText('signed');
    if (policy.render !== true || policy.copy !== true || policy.capture !== true || policy.write !== true) return inkReadOnlyText('permissions');
    return null;
}

export async function acquirePdfInkSource(options: PdfInkAcquisitionOptions): Promise<PdfInkAcquisition> {
    try { return await acquire(options); }
    finally { reportPdfInkStep(options.token.documentId, null); }
}

async function acquire(options: PdfInkAcquisitionOptions): Promise<PdfInkAcquisition> {
    // Every copy the acquisition reads from is released only after its documents are closed: a worker may read a
    // document's bytes until its close is processed.
    const copies: { release(): void }[] = options.outerCopy ? [options.outerCopy] : [];
    const releaseCopies = () => { for (const copy of copies.splice(0)) { try { copy.release(); } catch { /* Swept with the page's copies. */ } } };
    if (!ownedBlob(options.outer) || (options.outerSha256 !== undefined && !HASH.test(options.outerSha256))) {
        releaseCopies();
        throw new RangeError('PDF ink requires a nonempty Blob below 2 GiB');
    }
    const token = Object.freeze({ ...options.token }), controller = new AbortController();
    const lifetime = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]);
    let outer: PdfPoolDocument | undefined, original: PdfPoolDocument | undefined;
    let released = false, releasePromise: Promise<void> | undefined;
    const callerCurrent = () => {
        if (options.signal?.aborted) return false;
        try { return options.isCurrent(); } catch { return false; }
    };
    const current = () => !released && !lifetime.aborted && !outer?.closed && !original?.closed && callerCurrent();
    const guard = () => { if (!current()) throw stale(); };
    const step = (text: string) => { if (current()) reportPdfInkStep(token.documentId, text); };
    const release = (): Promise<void> => {
        if (releasePromise) return releasePromise;
        released = true;
        controller.abort();
        options.signal?.removeEventListener('abort', onAbort);
        releasePromise = Promise.allSettled([original?.close(), outer?.close()]).then(releaseCopies);
        return releasePromise;
    };
    const onAbort = () => { void release(); };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const readOnly = async (reason: string, notebook?: { notebookSource: { path: string; exportedAt?: number }; outerFingerprint: string },
        cause?: PdfReadOnlyInkSource['cause']): Promise<PdfInkAcquisition> => {
        guard();
        await release();
        if (!callerCurrent()) throw stale();
        return { kind: 'read-only', reason, ...(cause ? { cause } : {}), ...(notebook ? { ...notebook, isCurrent: callerCurrent } : {}), release };
    };
    try {
        guard();
        const pool = options.pool ?? await getSharedPdfPool();
        guard();
        const openedOuter = await pool.open({ token, source: 'outer', blob: options.outer, priority: 0, signal: lifetime });
        openedOuter.setVisible(false);
        if (released) { await openedOuter.close(); throw stale(); }
        outer = openedOuter;
        guard();
        if (outer.source !== 'outer' || outer.docKey !== pdfDocKey({ ...token, source: 'outer' })) throw new Error('Invalid outer PDF lease');
        // The pool shares this document with Original, which may still read it through a slice of its disk snapshot
        // (adopting its copy later): that slice fails once our own save replaces the file. The copy outlives it.
        if (options.outerCopy) void outer.adoptSource(options.outer).catch(() => {});
        step('Checking that this PDF can be annotated…');
        const inspection: PdfInkInspection = await outer.request('doc.inspectInk', {}, { priority: 0, signal: lifetime });
        guard();
        if (inspection.kind === 'read-only') {
            if (inspection.reason === 'inspection-failed') {
                console.warn(`PDF ink inspection failed (${inspection.phase}; ${inspection.errorClass}).`);
                return await readOnly(inkReadOnlyText('inspection-failed'), undefined, 'inspection-failed');
            }
            if (inspection.reason !== 'notebook-source') return await readOnly(inkReadOnlyText(inspection.reason), undefined, inspection.reason);
            const outerFingerprint = options.outerSha256 ?? await chunkedBlobSha256(options.outer, guard);
            guard();
            if (outerFingerprint !== inspection.outerFingerprint) return await readOnly(inkReadOnlyText('source-changed'));
            return await readOnly('This PDF was exported from a notebook.', { notebookSource: Object.freeze({ ...inspection.notebookSource }), outerFingerprint }, 'notebook-source');
        }
        if ((inspection.kind !== 'plain' && inspection.kind !== 'native') || inspection.formatId !== NATIVE_FORMAT_ID || inspection.writeSafety?.kind !== 'safe' ||
            !(ownedBlob(inspection.pristine) || inspection.kind === 'native' && inspection.pristine instanceof ArrayBuffer && inspection.pristine.byteLength > 0) ||
            !HASH.test(inspection.outerFingerprint) || !HASH.test(inspection.pristineFingerprint) ||
            (inspection.kind === 'plain' && (inspection.board !== null || inspection.media.length !== 0)) ||
            (inspection.kind === 'native' && (!ownedBlob(inspection.board) || !/^[0-9a-f]{32}$/.test(inspection.writeId)))) {
            return await readOnly(inkReadOnlyText('unreadable'));
        }
        // A plain PDF is its own pristine: the outer this acquisition owns, hashed once. The worker's pristine is a clone
        // of whatever Blob the shared pool document read (Original's copy, released with Original's session), and
        // hashing it again cost 3.9 s on a 190 MB textbook. The original inside an annotated PDF arrives as bytes (or,
        // small, a memory Blob) and is moved to disk at once: as a memory Blob the original's render workers read it
        // in slices for as long as Annotate is open (406 MiB for the 425 MB book). `stableCopy` proves the copy holds
        // the bytes the worker named before handing it over; without it, the hash below does.
        const extracted = inspection.pristine;
        let pristine: Blob, pristineProved = false;
        if (inspection.kind === 'plain') pristine = options.outer;
        else if (options.stableCopy) {
            const copy = await options.stableCopy(extracted instanceof ArrayBuffer ? new Uint8Array(extracted) : extracted, lifetime,
                inspection.pristineFingerprint);
            if (released) { copy.release(); throw stale(); }
            copies.push(copy);
            guard();
            pristine = copy.blob;
            pristineProved = true;
        } else pristine = extracted instanceof ArrayBuffer ? new Blob([extracted], { type: 'application/pdf' }) : extracted;
        const outerHash = options.outerSha256 ?? await chunkedBlobSha256(options.outer, guard);
        guard();
        const pristineHash = pristine === options.outer ? outerHash
            : pristineProved ? inspection.pristineFingerprint : await chunkedBlobSha256(pristine, guard);
        guard();
        if (outerHash !== inspection.outerFingerprint || pristineHash !== inspection.pristineFingerprint ||
            (inspection.kind === 'plain' && outerHash !== pristineHash)) {
            return await readOnly(inkReadOnlyText('source-changed'));
        }
        const media = new Map<string, string>();
        for (const entry of inspection.media) {
            const match = MEDIA.exec(entry.name);
            if (!match || entry.sha256 !== match[1] || entry.size !== null || media.has(entry.name)) {
                return await readOnly(inkReadOnlyText('mismatch'));
            }
            media.set(entry.name, entry.sha256);
        }
        if (inspection.kind === 'native') {
            try { await validateBoardWriteIdentity(inspection.board, NATIVE_FORMAT_ID, inspection.writeId, async () => guard()); }
            catch { guard(); return await readOnly(inkReadOnlyText('mismatch')); }
            guard();
        }
        const outerReason = policyReason(outer);
        if (outerReason) return await readOnly(outerReason);
        const openedOriginal = await pool.open({ token, source: 'original', blob: pristine, priority: 0, signal: lifetime });
        openedOriginal.setVisible(false);
        if (released) { await openedOriginal.close(); throw stale(); }
        original = openedOriginal;
        guard();
        if (original.source !== 'original' || original.docKey !== pdfDocKey({ ...token, source: 'original' })) throw new Error('Invalid original PDF lease');
        // A same-size original lease may already exist for this key; geometry must come from the inspected pristine
        // bytes, not merely from an equal-length snapshot. The outer's inspection already judged those bytes (a plain
        // PDF's are its own; an annotated one's original is parsed, policy-checked and searched for nested sources
        // there), so the document only has to prove it reads them: inspecting them again parsed and hashed the whole
        // book a second time (6.6 s of the 34 s Annotate took on a 190 MB textbook).
        step('Checking the original pages…');
        const read = await original.request('doc.fingerprint', {}, { priority: 0, signal: lifetime });
        guard();
        if (read.sha256 !== pristineHash || read.size !== pristine.size) return await readOnly(inkReadOnlyText('mismatch'));
        const originalReason = policyReason(original);
        if (originalReason) return await readOnly(originalReason);
        if (outer.info.pageCount !== original.info.pageCount) return await readOnly(inkReadOnlyText('mismatch'));
        // Read while a worker holds both documents: the pool names the engine from a live worker, and the geometry
        // requests below run in parallel and end together, so every worker could be idle-retired by the time they
        // resolved (measured, 12-page PDF: no worker left, "could not be safely acquired" 4 runs in 4).
        const geometryEngine = pool.geometryEngine;
        // A plain PDF's outer is the same bytes as its original (both proved above): its pages are measured once, on
        // the outer, which Original has mostly measured already, instead of 1,640 page loads for an 820-page book.
        let told = 0;
        const measured = (done: number, count: number) => {
            const now = performance.now();
            if (done === count || now - told >= 250) { told = now; step(`Measuring the pages: ${done} of ${count}…`); }
        };
        const pages = inspection.kind === 'plain' ? await pageGeometries(outer, lifetime, guard, measured)
            : await provedPageGeometries(outer, original, lifetime, guard, measured);
        if (!pages) return await readOnly(inkReadOnlyText('mismatch'));
        guard();
        const source: WriterSource = Object.freeze({ token, docKey: original.docKey, pristine,
            pristineFingerprint: pristineHash, outer: options.outer, outerFingerprint: outerHash,
            formatId: NATIVE_FORMAT_ID, geometryEngine });
        const retainedOuter = outer;
        return {
            ...(inspection.kind === 'native' ? { kind: 'native' as const, board: inspection.board, writeId: inspection.writeId } : { kind: 'plain' as const, board: null }),
            source, writeSafety: Object.freeze({ ...inspection.writeSafety }), pages: Object.freeze(pages), isCurrent: current, release,
            async readMedia(name, signal) {
                guard();
                const expected = media.get(name);
                if (!expected) throw new Error('PDF ink media is not in the inspected inventory');
                const requestSignal = AbortSignal.any([lifetime, ...(signal ? [signal] : [])]);
                requestSignal.throwIfAborted();
                const blob = await retainedOuter.request('doc.inkMedia', { name, outerFingerprint: outerHash }, { priority: 1, signal: requestSignal });
                guard(); requestSignal.throwIfAborted();
                if (!(blob instanceof Blob) || (typeof File !== 'undefined' && blob instanceof File) || blob.size >= 0x80000000) throw new Error('Invalid PDF ink media');
                const actual = await chunkedBlobSha256(blob, () => { guard(); requestSignal.throwIfAborted(); });
                guard(); requestSignal.throwIfAborted();
                if (actual !== expected) throw new Error('PDF ink media fingerprint mismatch');
                return blob;
            },
            async createBackdrop(viewOptions) {
                guard();
                const signal = AbortSignal.any([lifetime, ...(viewOptions.signal ? [viewOptions.signal] : [])]);
                signal.throwIfAborted();
                const view = await createPdfInkBackdrop({ ...viewOptions, pool, source, isCurrent: current, signal });
                try { guard(); signal.throwIfAborted(); return view; }
                catch (error) { view.dispose(); throw error; }
            },
            async openWriter(signal) {
                guard();
                const requestSignal = AbortSignal.any([lifetime, ...(signal ? [signal] : [])]);
                requestSignal.throwIfAborted();
                const writer = await pool.writer({ signal: requestSignal });
                try { guard(); requestSignal.throwIfAborted(); return typedPdfWriter(writer); }
                catch (error) { await writer.close(); throw error; }
            },
        };
    } catch (error) {
        const wasCurrent = current();
        await release();
        if (!wasCurrent || !callerCurrent()) throw stale();
        return { kind: 'read-only', reason: 'The PDF ink source could not be safely acquired.', release };
    }
}
