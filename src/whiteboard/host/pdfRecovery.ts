import type { PageGeometry } from '../../platform/types';
import type { WriterSource } from '../../pdf/writing/protocol';
import type { RecoveryMediaAsset, RecoverySources } from '../../utils/recoveryCopy';
import type { TypedPdfWriter } from '../../pdf/writing/writerClient';
import { streamPageDisplayList } from '../export/streamPage';
import { writeIncrementalPdfPage } from '../export/incrementalPdf';
import type { IncrementalPdfPage } from '../export/incrementalPdf';
import type { SheetId } from '../model/ids';
import { createExportImageResolver } from '../export/exportImage';
import { boardRecoveryMedia, materializeBoardRecoveryRecipe, type BoardRecoveryRecipe } from '../format/recoveryRecipe';
import { hashMedia } from '../media/sha256';
import { MediaStore, type MediaLease } from '../media/store';
import type { BoardDoc } from '../model/doc';
import type { MediaId } from '../model/media';
import { boardPageStack } from '../model/pages';
import { createBoardRenderServices } from '../render/services';
import { acquireNativeBoard, type NativeBoardAcquisition } from './nativeAcquisition';
import { pinPdfInkAssembly } from './pdfInkAssembly';
import { inspectPdfVisualModel } from './pdfVisualPreflight';

import { validate, type PdfRecoveryRecipe } from './pdfRecoveryRecipe';
export { createPdfRecoveryRecipe, pdfRecoveryMedia, type PdfRecoveryRecipe } from './pdfRecoveryRecipe';
async function openPoolWriter(writerSignal: AbortSignal): Promise<TypedPdfWriter> {
    const [{ getSharedPdfPool }, { typedPdfWriter }] = await Promise.all([
        import('../../pdf/session/startup'), import('../../pdf/writing/writerClient'),
    ]);
    writerSignal.throwIfAborted();
    const pool = getSharedPdfPool();
    const writer = await pool.writer({ signal: writerSignal });
    if (writerSignal.aborted) { await writer.close(); writerSignal.throwIfAborted(); }
    return typedPdfWriter(writer);
}

interface ResolvedSource { readonly source: WriterSource; openWriter(signal: AbortSignal): Promise<TypedPdfWriter>; release(): Promise<void> }

/** The bytes a recipe names by content, found again in the vault: the PDF now at the entry's path, inspected and proved
 * as Annotate proves it (write safety, roles, hashes, page geometry). Its original must be the one the ink was drawn on;
 * the file around it may since have changed (another window saved its own ink), and then the copy keeps that file's
 * other attachments. Nothing else can stand in: a copy drawn on different pages would put the ink in the wrong place. */
async function resolveSource(recipe: PdfRecoveryRecipe, signal: AbortSignal, sources: RecoverySources | undefined): Promise<ResolvedSource> {
    if (recipe.version === 1) return { source: recipe.source, openWriter: openPoolWriter, release: async () => {} };
    const missing = () => new Error('The PDF these annotations were drawn on is no longer where it was, so they cannot be saved as a copy. Put that PDF back in its place, then try again.');
    const current = sources && await sources.current(signal);
    if (!sources || !current) throw missing();
    if (signal.aborted) { current.release(); signal.throwIfAborted(); }
    const [{ acquirePdfInkSource }, { inkReadOnlyText }] = await Promise.all([
        import('../../pdf/session/inkAcquisition'), import('../../pdf/session/inkReadOnlyText'),
    ]);
    const token = () => Object.freeze({ vaultEpoch: recipe.source.token.vaultEpoch, documentId: `pdf-recovery-${crypto.randomUUID()}`,
        bytesGeneration: 0, session: 0 });
    // The acquisition owns `current` from here, and releases it with its documents.
    const acquired = await acquirePdfInkSource({ outer: current.blob, outerCopy: current, outerSha256: current.sha256,
        stableCopy: sources.stableCopy, token: token(), isCurrent: () => !signal.aborted, signal });
    if (acquired.kind === 'read-only') {
        await acquired.release();
        if (acquired.reason === inkReadOnlyText('source-changed')) throw new Error('The PDF these annotations were drawn on changed while the copy was being made. Try again.');
        // A book whose Classic annotations were converted but not yet saved is still Classic on disk, and Annotate's
        // inspection calls those annotations damaged ("incomplete or damaged"), which they are not: the copy needs
        // them converted first, after which the book's original is the one these annotations were drawn on.
        let classic = false;
        try {
            const again = await sources.current(signal);
            if (again) {
                const { acquireLegacyPdfInkCandidate } = await import('../../pdf/session/legacyInkAcquisition');
                const legacy = await acquireLegacyPdfInkCandidate({ outer: again.blob, outerCopy: again, outerSha256: again.sha256,
                    stableCopy: sources.stableCopy, token: token(), isCurrent: () => !signal.aborted, signal });
                await legacy.release();
                classic = legacy.kind === 'conversion-required';
            }
        } catch { signal.throwIfAborted(); }
        if (classic) throw new Error('The PDF these annotations were drawn on still holds its Classic annotations. Open it, convert them in Annotate, then save these as a copy again.');
        throw new Error(`These annotations cannot be saved as a copy, because the PDF they were drawn on cannot be opened for annotating now. ${acquired.reason}`);
    }
    if (acquired.source.pristineFingerprint !== recipe.source.pristineFingerprint || acquired.source.pristine.size !== recipe.source.pristineSize) {
        await acquired.release();
        throw missing();
    }
    return { source: acquired.source, openWriter: writerSignal => acquired.openWriter(writerSignal), release: () => acquired.release() };
}

export async function materializePdfRecoveryRecipe(payload: unknown, signal: AbortSignal,
    mediaFiles?: ReadonlyMap<string, string>, sources?: RecoverySources): Promise<Blob> {
    signal.throwIfAborted();
    const recipe = payload as PdfRecoveryRecipe;
    validate(recipe);
    const board = await materializeBoardRecoveryRecipe(recipe.board, signal, mediaFiles);
    signal.throwIfAborted();
    const resolved = await resolveSource(recipe, signal, sources);
    try { return await materialize(recipe, resolved, board, signal, mediaFiles); }
    finally { await resolved.release(); }
}

async function materialize(recipe: PdfRecoveryRecipe, resolved: ResolvedSource, board: Awaited<ReturnType<typeof materializeBoardRecoveryRecipe>>,
    signal: AbortSignal, mediaFiles: ReadonlyMap<string, string> | undefined): Promise<Blob> {
    const media = new MediaStore(), leases: MediaLease[] = [];
    let acquisition: NativeBoardAcquisition | undefined;
    let services: ReturnType<typeof createBoardRenderServices> | undefined;
    let images: ReturnType<typeof import('../media/hostImages').createBoardHostImages> | undefined;
    let alive = true;
    try {
        const assets = boardRecoveryMedia(recipe.board);
        for (const asset of assets) {
            signal.throwIfAborted();
            const id = asset.id as MediaId;
            leases.push(media.retain(id, 'snapshot'));
            media.put(id, asset.blob);
            media.setFile(id, mediaFiles?.get(id) ?? asset.file);
        }
        acquisition = await acquireNativeBoard({ bytes: board, kind: 'pdf-ink',
            identity: { session: `pdf-recovery-${crypto.randomUUID()}`, epoch: 0, generation: 0 },
            pdfPages: recipe.pages.map(page => [page.width, page.height] as const), signal, deadlineMs: 120_000 });
        if (acquisition.status !== 'editable' || acquisition.report.repaired?.repairs.length || acquisition.load.unmapped.length) {
            throw new Error('Recovered PDF board cannot be rendered without repair or data loss');
        }
        const visual = await inspectPdfVisualModel(acquisition.load, { signal });
        if (visual.status !== 'known') throw new Error('Recovered PDF contains uninterpreted visual content; flattening would lose it');
        const doc: BoardDoc = Object.freeze({ ...acquisition.load.doc, rev: recipe.revision });
        if (doc.kind !== 'pdf-ink' || doc.host.kind !== 'pdf-ink') throw new Error('Recovered board is not PDF ink');
        const stack = boardPageStack(doc.host);
        if (!stack || stack.rects.length !== recipe.pages.length) throw new Error('Recovered PDF page stack differs from source');
        for (let i = 0; i < recipe.pages.length; i++) {
            const page = recipe.pages[i], box = stack.rects[i];
            if (box.width !== page.width || box.height !== page.height) throw new Error('Recovered PDF page dimensions differ from source');
        }
        for (const entry of doc.media.values()) {
            signal.throwIfAborted();
            const blob = media.get(entry.id);
            if (!blob || blob.size !== entry.bytes || await hashMedia(blob, signal) !== entry.id) {
                throw new Error(`Recovered PDF media is missing or corrupt: ${entry.id}`);
            }
        }
        for (const [id, count] of doc.preservedMediaRefs) {
            if (count > 0 && !doc.media.has(id)) throw new Error(`Recovered PDF preserved media has no metadata: ${id}`);
        }
        const token = Object.freeze({ ...resolved.source.token });
        services = createBoardRenderServices({ doc, samples: acquisition.samples, media, token });
        const ownedServices = services;
        const { createBoardHostImages } = await import('../media/hostImages');
        images = createBoardHostImages({ identity: { session: `pdf-recovery-${crypto.randomUUID()}`, epoch: 0, revision: recipe.revision },
            token, media, entry: id => doc.media.get(id),
            readBlob: async (id, readSignal) => {
                readSignal.throwIfAborted();
                const blob = media.get(id);
                if (!blob) throw new Error(`Recovered PDF media is unavailable: ${id}`);
                return blob;
            }, current: candidate => alive && candidate.vaultEpoch === token.vaultEpoch && candidate.documentId === token.documentId
                && candidate.bytesGeneration === token.bytesGeneration && candidate.session === token.session,
            onError: error => console.error('PDF recovery image:', error), signal });
        const ownedImages = images;
        let released = false;
        const prepareSheet = async (sheet: SheetId, page: number, pageSignal: AbortSignal) => {
            pageSignal.throwIfAborted();
            const box = stack.rects[page];
            if (!box) throw new RangeError('PDF recovery page is unavailable');
            const source = await ownedServices.preparePaint(doc, { sheetId: sheet, page, world: box, theme: 'light' }, pageSignal);
            const image = createExportImageResolver(token, ownedImages, async (key, readSignal) => {
                readSignal.throwIfAborted();
                const match = /^(?:sha256:([0-9a-f]{64})(?::0)?|media:([0-9a-f]{64}):0)$/.exec(key);
                if (!match) throw new TypeError('Invalid recovered PDF image key');
                const blob = media.get(`sha256:${match[1] ?? match[2]}` as MediaId);
                if (!blob) throw new Error('Recovered PDF image bytes are unavailable');
                return blob;
            }, pageSignal);
            return { source, box, image };
        };
        const assembly = pinPdfInkAssembly({ revision: recipe.revision, source: resolved.source, writeId: recipe.writeId,
            media: [...doc.media.values()], mediaBlob: id => media.get(id), isCurrent: () => !released,
            release() { released = true; },
            ink: { pages: recipe.pages, sheets: doc.sheetOrder.map(sheet => sheet.id),
                async readSheetPage(sheet, page, pageSignal) {
                    const { source, box, image } = await prepareSheet(sheet, page, pageSignal);
                    return streamPageDisplayList(source, page, box, 1, image, pageSignal);
                },
                async writeSheetPage(sheet: SheetId, page: number, sink: IncrementalPdfPage, pageSignal: AbortSignal) {
                    const { source, box, image } = await prepareSheet(sheet, page, pageSignal);
                    await writeIncrementalPdfPage({ source, world: box }, page, 1, image, sink, pageSignal);
                } },
        }, writerSignal => resolved.openWriter(writerSignal));
        try {
            const bytes = await assembly.assemble(board, signal);
            signal.throwIfAborted();
            return bytes instanceof Blob ? bytes.slice(0, bytes.size, 'application/pdf')
                : new Blob([Uint8Array.from(bytes)], { type: 'application/pdf' });
        } finally { assembly.release(); }
    } finally {
        alive = false;
        try { images?.dispose(); } finally {
            try { services?.dispose(); } finally {
                try { for (const lease of leases) lease.release(); } finally {
                    try { media.clear(); } finally { acquisition?.dispose(); }
                }
            }
        }
    }
}
