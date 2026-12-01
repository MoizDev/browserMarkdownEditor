import { legacyConversionRefusalText } from './inkReadOnlyText';
import { Sha256 } from '../../utils/sha256';
import { tiledPdfCapabilities } from '../../utils/pdfCapabilities';
import { NATIVE_FORMAT_ID } from '../../whiteboard/format/identity';
import type { PdfPoolDocument } from '../pool/types';
import { pdfDocKey } from '../worker/protocol';
import type { WriterSource } from '../writing/protocol';
import { typedPdfWriter } from '../writing/writerClient';
import { getSharedPdfPool } from './startup';
import { createPdfInkBackdrop } from './inkBackdrop';
import { provedPageGeometries } from './inkPageGeometry';
import { createPdfInkPreviewHost } from './inkPreviewHost';
import type { PdfLegacyInkAcquisition, PdfLegacyInkAcquisitionOptions, PdfLegacyConversionReady, PdfLegacyPrepareOptions } from './legacyInkAcquisition.types';

const prepared = new WeakSet<PdfLegacyConversionReady>();
export function isPreparedPdfLegacyConversion(value: PdfLegacyConversionReady): boolean { return prepared.has(value); }
const stale = () => new DOMException('PDF legacy source is no longer current', 'AbortError');
const ownedBlob = (value: unknown): value is Blob => value instanceof Blob &&
    !(typeof File !== 'undefined' && value instanceof File) && value.size > 0 && value.size < 0x80000000;
async function hash(blob: Blob, guard: () => void): Promise<string> {
    const digest = new Sha256();
    for (let offset = 0; offset < blob.size; offset += 1024 * 1024) {
        guard(); const bytes = await blob.slice(offset, offset + 1024 * 1024).arrayBuffer(); guard(); digest.update(new Uint8Array(bytes));
    }
    guard(); return digest.digest();
}
function policy(doc: PdfPoolDocument): string | null {
    const cap = tiledPdfCapabilities(doc.info);
    if (cap.encrypted !== false) return legacyConversionRefusalText('encrypted');
    if (cap.signed !== false) return legacyConversionRefusalText('signed');
    return cap.render === true && cap.copy === true && cap.capture === true && cap.write === true ? null : legacyConversionRefusalText('permissions');
}
export async function acquireLegacyPdfInkCandidate(options: PdfLegacyInkAcquisitionOptions): Promise<PdfLegacyInkAcquisition> {
    // Released only once both documents are closed, as in acquirePdfInkSource.
    const copies: { release(): void }[] = options.outerCopy ? [options.outerCopy] : [];
    const releaseCopies = () => { for (const copy of copies.splice(0)) { try { copy.release(); } catch { /* Swept with the page's copies. */ } } };
    if (!ownedBlob(options.outer) || (options.outerSha256 !== undefined && !/^[0-9a-f]{64}$/.test(options.outerSha256))) {
        releaseCopies();
        throw new RangeError('PDF conversion requires a nonempty Blob below 2 GiB');
    }
    const token = Object.freeze({ ...options.token }), controller = new AbortController();
    const lifetime = AbortSignal.any([controller.signal, ...(options.signal ? [options.signal] : [])]);
    let outer: PdfPoolDocument | undefined, original: PdfPoolDocument | undefined, released = false, releasePromise: Promise<void> | undefined;
    const callerCurrent = () => { if (options.signal?.aborted) return false; try { return options.isCurrent(); } catch { return false; } };
    const current = () => !released && !lifetime.aborted && !outer?.closed && !original?.closed && callerCurrent();
    const guard = () => { if (!current()) throw stale(); };
    const release = (): Promise<void> => {
        if (releasePromise) return releasePromise;
        released = true; controller.abort(); options.signal?.removeEventListener('abort', onAbort);
        releasePromise = Promise.allSettled([original?.close(), outer?.close()]).then(releaseCopies); return releasePromise;
    };
    const onAbort = () => { void release(); };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const refused = async (reason: string): Promise<PdfLegacyInkAcquisition> => {
        guard(); await release(); if (!callerCurrent()) throw stale(); return { kind: 'read-only', reason, release };
    };
    try {
        guard(); const pool = options.pool ?? await getSharedPdfPool(); guard();
        const openedOuter = await pool.open({ token, source: 'outer', blob: options.outer, priority: 0, signal: lifetime });
        openedOuter.setVisible(false);
        if (released) { await openedOuter.close(); throw stale(); }
        outer = openedOuter; guard();
        if (outer.source !== 'outer' || outer.docKey !== pdfDocKey({ ...token, source: 'outer' })) throw new Error('Invalid outer PDF lease');
        // As in acquirePdfInkSource: the shared document must not go on reading a snapshot our save will replace.
        if (options.outerCopy) void outer.adoptSource(options.outer).catch(() => {});
        const inspected = await outer.request('doc.inspectLegacyInk', {}, { priority: 0, signal: lifetime }); guard();
        if (inspected.kind === 'not-legacy') { await release(); if (!callerCurrent()) throw stale(); return { kind: 'not-legacy', release }; }
        if (inspected.kind === 'read-only') return await refused(legacyConversionRefusalText(inspected.reason));
        if (inspected.writeSafety?.kind !== 'safe' || !(inspected.pristine instanceof ArrayBuffer) || inspected.pristine.byteLength < 1
            || !ownedBlob(inspected.snapshot) || inspected.snapshot.size > 32 * 1024 * 1024 ||
            !/^[0-9a-f]{64}$/.test(inspected.outerFingerprint) || !/^[0-9a-f]{64}$/.test(inspected.pristineFingerprint) ||
            inspected.writeMark.kind === 'verified' && inspected.writeMark.writeId !== undefined) return await refused(legacyConversionRefusalText('unreadable'));
        // The original arrives as transferred bytes and is moved to disk before any worker reads it (see
        // acquirePdfInkSource): `stableCopy` proves the copy, and without it the hash below does.
        let pristine: Blob, pristineProved = false;
        if (options.stableCopy) {
            const copy = await options.stableCopy(new Uint8Array(inspected.pristine), lifetime, inspected.pristineFingerprint);
            if (released) { copy.release(); throw stale(); }
            copies.push(copy); guard();
            pristine = copy.blob;
            pristineProved = true;
        } else pristine = new Blob([inspected.pristine], { type: 'application/pdf' });
        const outerHash = options.outerSha256 ?? await hash(options.outer, guard);
        const pristineHash = pristineProved ? inspected.pristineFingerprint : await hash(pristine, guard);
        if (outerHash !== inspected.outerFingerprint || pristineHash !== inspected.pristineFingerprint) return await refused(legacyConversionRefusalText('source-changed'));
        const outerPolicy = policy(outer); if (outerPolicy) return await refused(outerPolicy);
        const openedOriginal = await pool.open({ token, source: 'original', blob: pristine, priority: 0, signal: lifetime });
        openedOriginal.setVisible(false);
        if (released) { await openedOriginal.close(); throw stale(); }
        original = openedOriginal; guard();
        if (original.source !== 'original' || original.docKey !== pdfDocKey({ ...token, source: 'original' })) throw new Error('Invalid original PDF lease');
        const originalInspection = await original.request('doc.inspectInk', {}, { priority: 0, signal: lifetime }); guard();
        if (originalInspection.kind !== 'plain' || originalInspection.writeSafety?.kind !== 'safe' ||
            originalInspection.outerFingerprint !== pristineHash || originalInspection.pristineFingerprint !== pristineHash) {
            return await refused(legacyConversionRefusalText('mismatch'));
        }
        const originalPolicy = policy(original); if (originalPolicy) return await refused(originalPolicy);
        if (outer.info.pageCount !== original.info.pageCount) return await refused(legacyConversionRefusalText('mismatch'));
        // Read while a worker holds both documents (see acquirePdfInkSource).
        const geometryEngine = pool.geometryEngine;
        const pages = await provedPageGeometries(outer, original, lifetime, guard);
        if (!pages) return await refused(legacyConversionRefusalText('mismatch'));
        guard();
        const source: WriterSource = Object.freeze({ token, docKey: original.docKey, pristine, pristineFingerprint: pristineHash,
            outer: options.outer, outerFingerprint: outerHash, formatId: NATIVE_FORMAT_ID, geometryEngine });
        const frozenPages = Object.freeze(pages), mark = Object.freeze({ ...inspected.writeMark }), writeSafety = Object.freeze({ ...inspected.writeSafety });
        let preparation: Promise<PdfLegacyConversionReady> | undefined;
        const prepare = (admission: PdfLegacyPrepareOptions): Promise<PdfLegacyConversionReady> => {
            guard(); admission.assertRenderable(); guard();
            if (preparation) return preparation;
            const ready = (async () => {
                const check = () => { guard(); admission.assertRenderable(); guard(); };
                check();
                if (mark.kind === 'foreign') {
                    const accepted = await admission.confirmForeignMark(mark, lifetime); check();
                    if (accepted !== true) throw new DOMException('Legacy PDF conversion was not confirmed', 'NotAllowedError');
                }
                check();
                const backup = await admission.keepConversionBackup(options.outer, outerHash, lifetime); check();
                if (!backup || backup.kind !== 'file' || backup.handle?.kind !== 'file' || backup.parentHandle?.kind !== 'directory' ||
                    typeof backup.sourcePath !== 'string' || !backup.sourcePath.split('/').includes('.Garbage') || backup.size !== options.outer.size) {
                    throw new Error('A real legacy PDF conversion backup is required');
                }
                const result = { kind: 'legacy-conversion' as const, source, snapshot: inspected.snapshot, pages: frozenPages, writeMark: mark, writeSafety,
                    legacyOriginalSha256: outerHash, backup, isCurrent: current, release,
                    async openWriter(signal?: AbortSignal) {
                        check(); const requestSignal = AbortSignal.any([lifetime, ...(signal ? [signal] : [])]); requestSignal.throwIfAborted();
                        const writer = await pool.writer({ signal: requestSignal });
                        try { check(); requestSignal.throwIfAborted(); return typedPdfWriter(writer); }
                        catch (error) { await writer.close(); throw error; }
                    },
                    async createBackdrop(viewOptions) {
                        check(); const signal = AbortSignal.any([lifetime, ...(viewOptions.signal ? [viewOptions.signal] : [])]); signal.throwIfAborted();
                        const view = await createPdfInkBackdrop({ ...viewOptions, pool, source, isCurrent: current, signal });
                        try { check(); signal.throwIfAborted(); return view; } catch (error) { view.dispose(); throw error; }
                    } } satisfies PdfLegacyConversionReady;
                prepared.add(result);
                return Object.freeze(result);
            })();
            preparation = ready;
            void ready.catch(() => { if (preparation === ready) preparation = undefined; });
            return ready;
        };
        return { kind: 'conversion-required', snapshot: inspected.snapshot, pages: frozenPages, writeMark: mark, writeSafety,
            legacyOriginalSha256: outerHash, createPreviewHost: () => createPdfInkPreviewHost({ pristineFingerprint: source.pristineFingerprint,
                geometryEngine: source.geometryEngine, pages: frozenPages, isCurrent: current }), prepare, isCurrent: current, release };
    } catch {
        const wasCurrent = current(); await release(); if (!wasCurrent || !callerCurrent()) throw stale();
        return { kind: 'read-only', reason: 'The legacy PDF source could not be safely acquired.', release };
    }
}
