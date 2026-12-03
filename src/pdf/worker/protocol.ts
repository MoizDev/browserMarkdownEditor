import type { PageGeometry } from '../../platform/types';
import type { MainMessage, WorkerMessage } from '../../platform/workers/envelope';
import type { PdfFontId } from '../fonts/catalogue';
import type { PdfInkInspection } from '../writing/inkInspection.types';
import type { PdfLegacyInspection } from '../writing/legacyInkInspection.types';
import type { BackendInfo, DocInfo, EngineLimits, PageComplexity, RawOutlineNode, RawPdfLink, DeviceRect, PdfEngineRole } from '../engine/types';
import type { FigureTag, Schema2PageText, LineTable } from '../text/types';
import type { TileEmphasisArgs, PageProbeArgs, PageProbeResult } from '../emphasis/types';
export type { EmphasisSpec, PageProbeArgs, PageProbeResult } from '../emphasis/types';

export const PDF_ENGINE_PROTOCOL = 1;
export const PDF_ENGINE_ROLE_VERSION = 1;
// The only requests a PDF worker runs beside its native serial chain (`runtime.ts`); it runs every other one alone, in order.
export const PDF_CONCURRENT_OPS: readonly string[] = ['code.provide', 'doc.fingerprint'];
export type PdfDocKey = string;
export type PdfTextDetail = 'text' | 'model' | 'select';
export interface PdfDocumentIdentity {
    vaultEpoch: number;
    documentId: string;
    bytesGeneration: number;
    source: 'outer' | 'original';
}

export function pdfDocKey(identity: PdfDocumentIdentity): PdfDocKey {
    if (!Number.isSafeInteger(identity.vaultEpoch) || identity.vaultEpoch < 0 ||
        !Number.isSafeInteger(identity.bytesGeneration) || identity.bytesGeneration < 0 ||
        typeof identity.documentId !== 'string' || !identity.documentId.length || identity.documentId.length > 1024 ||
        identity.documentId.includes(':') || [...identity.documentId].some(char => char.charCodeAt(0) < 32) ||
        !['outer', 'original'].includes(identity.source)) {
        throw new RangeError('Invalid PDF document identity');
    }
    return `${identity.vaultEpoch}:${identity.documentId}:${identity.bytesGeneration}:${identity.source}`;
}
export function parsePdfDocKey(value: string): PdfDocumentIdentity {
    if (typeof value !== 'string') throw new RangeError('Invalid PDF document key');
    const fields = value.split(':');
    if (fields.length !== 4) throw new RangeError('Invalid PDF document key');
    const identity = { vaultEpoch: Number(fields[0]), documentId: fields[1], bytesGeneration: Number(fields[2]),
        source: fields[3] as PdfDocumentIdentity['source'] };
    if (pdfDocKey(identity) !== value) throw new RangeError('Noncanonical PDF document key');
    return identity;
}

export interface EngineInitArgs {
    engineUrl: string;
    wasmBytes: number;
    buildId: string;
    artifactSha256: string;
    assetBase: string;
    role: PdfEngineRole;
    protocol: typeof PDF_ENGINE_PROTOCOL;
    roleVersion: typeof PDF_ENGINE_ROLE_VERSION;
    limits: Readonly<EngineLimits>;
}
export interface DocOpenArgs { docKey: PdfDocKey; source: Blob; size: number; password?: string }
export interface PageArgs { docKey: PdfDocKey; page: number }
export type TileVariant = TileEmphasisArgs;
export type PageTileArgs = PageArgs & TileVariant & {
    reqId: number;
    scale: number;
    rect: DeviceRect;
    profileKey: string;
    annotations: boolean;
    forms: boolean;
    /** Set by the pool only: the reply also carries the page's image regions (`imageRegions`), read before drawing. */
    withRegions?: true;
};
export type PageTileResult = PageTileArgs & {
    pixels: ArrayBuffer;
    w: number;
    h: number;
    heapBytes: number;
    ms: { load: number; render: number; copy: number };
    emphasisResult?: { eligibleGlyphs: number; changedPixels: number };
};

export interface PageSelectionModel extends Omit<LineTable, 'headingLevels' | 'figures'> {
    charU16: Uint32Array;
    loose: Float32Array;
    flags: Uint8Array;
    headingLevels?: Array<[line: number, level: 1 | 2 | 3 | 4 | 5 | 6]>;
    figures: readonly FigureTag[];
}
export interface PageTextReply {
    docKey: PdfDocKey;
    page: number;
    schema: 2;
    text: string;
    tokenBreaks: Uint32Array;
    quality: 'available' | 'partial' | 'none';
    reasons: string[];
    model?: Schema2PageText;
    digest?: string;
    sel?: PageSelectionModel;
}
export interface PdfWorkerStats { heapBytes: number; docs: number; pagesLoaded: number; blockCacheBytes: number }

export interface PdfEngineOps {
    'engine.init': { args: EngineInitArgs; result: BackendInfo & { initMs: number; heapBytes: number } };
    'doc.open': { args: DocOpenArgs; result: DocInfo };
    'doc.close': { args: { docKey: PdfDocKey }; result: Record<string, never> };
    'doc.adoptSource': { args: { docKey: PdfDocKey; source: Blob; size: number }; result: Record<string, never> };
    'page.tile': { args: PageTileArgs; result: PageTileResult };
    'page.text': { args: PageArgs & { detail: PdfTextDetail }; result: PageTextReply };
    'page.geometry': { args: PageArgs; result: PageGeometry };
    'page.links': { args: PageArgs; result: RawPdfLink[] };
    'page.emphasisProbe': { args: PageProbeArgs; result: PageProbeResult };
    'page.complexity': { args: PageArgs; result: PageComplexity };
    'page.release': { args: PageArgs; result: Record<string, never> };
    'doc.outline': { args: { docKey: PdfDocKey }; result: RawOutlineNode[] };
    'doc.attachment': { args: { docKey: PdfDocKey; index: number; maxBytes: number }; result: ArrayBuffer };
    'doc.inspectInk': { args: { docKey: PdfDocKey }; result: PdfInkInspection };
    'doc.inspectLegacyInk': { args: { docKey: PdfDocKey }; result: PdfLegacyInspection };
    'doc.inspectNotebook': { args: { docKey: PdfDocKey; expectedPath: string }; result: { path: string; pageCount: number } };
    'doc.inkMedia': { args: { docKey: PdfDocKey; name: string; outerFingerprint: string }; result: Blob };
    'doc.fingerprint': { args: { docKey: PdfDocKey }; result: { sha256: string; size: number } };
    'font.provide': { args: { id: PdfFontId; bytes: ArrayBuffer }; result: { fontEpoch: number } };
    'worker.stats': { args: Record<string, never>; result: PdfWorkerStats };
}
export type PdfEngineOp = keyof PdfEngineOps;
export type PdfArgs<K extends PdfEngineOp> = PdfEngineOps[K]['args'];
export type PdfResult<K extends PdfEngineOp> = PdfEngineOps[K]['result'];
export type PdfMainMessage = MainMessage;
export type PdfWorkerMessage = WorkerMessage;
export interface PdfEngineEvents {
    'font.needed': { ids: PdfFontId[]; docKey: PdfDocKey; page?: number };
    'page.geometry': { docKey: PdfDocKey; geometry: PageGeometry };
}
