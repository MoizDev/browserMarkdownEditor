import type { PageGeometry } from '../../platform/types';
import type { StableSnapshotCopy } from '../../types/reading';
import type { RenderToken } from '../../platform/render/types';
import type { PdfPool } from '../pool/types';
import type { WriterSource } from '../writing/protocol';
import type { PdfInkInspectionFailure } from '../writing/inkInspection.types';
import type { TypedPdfWriter } from '../writing/writerClient';
import type { PdfInkBackdrop, PdfInkBackdropOptions } from './inkBackdrop.types';

export interface PdfInkAcquisitionOptions {
    outer: Blob;
    /** The outer's disk-backed copy (`NativeCanvasHost.acquirePdfSource`): owned by the acquisition from the call, and
     * released with it, or at once when it refuses or fails. */
    outerCopy?: { release(): void };
    /** The SHA-256 of `outer` as the caller read it (the fingerprint of the snapshot its copy was made from), spared
     * from being hashed again here; the inspection still hashes what it reads and must agree. */
    outerSha256?: string;
    /** Makes a disk-backed copy of a pristine the worker extracted from an annotated PDF, resolving only once the
     * bytes are proved to hash to `sha256`; without it the pristine stays the worker's memory Blob. */
    stableCopy?(source: Blob | Uint8Array<ArrayBuffer>, signal: AbortSignal, sha256?: string): Promise<StableSnapshotCopy>;
    token: RenderToken;
    isCurrent(): boolean;
    signal?: AbortSignal;
    pool?: PdfPool;
}

export type PdfEditableInkSource = {
    source: WriterSource;
    readonly writeSafety: { readonly kind: 'safe' };
    pages: readonly Readonly<PageGeometry>[];
    readMedia(name: string, signal?: AbortSignal): Promise<Blob>;
    openWriter(signal?: AbortSignal): Promise<TypedPdfWriter>;
    createBackdrop(options: Omit<PdfInkBackdropOptions, 'pool' | 'source' | 'isCurrent'>): Promise<PdfInkBackdrop>;
    isCurrent(): boolean;
    release(): Promise<void>;
} & ({ kind: 'plain'; board: null } | { kind: 'native'; board: Blob; writeId: string });

export interface PdfReadOnlyInkSource {
    kind: 'read-only';
    reason: string;
    cause?: PdfInkInspectionFailure | 'inspection-failed' | 'notebook-source';
    notebookSource?: { readonly path: string; readonly exportedAt?: number };
    outerFingerprint?: string;
    isCurrent?(): boolean;
    release(): Promise<void>;
}

export type PdfInkAcquisition = PdfEditableInkSource | PdfReadOnlyInkSource;
