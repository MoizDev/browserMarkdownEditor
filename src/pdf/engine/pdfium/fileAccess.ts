import type { ByteSource } from '../types';
import { PdfEngineError } from '../types';
import type { PdfiumRuntime } from './loader';

export interface PdfiumFileAccess {
    readonly pointer: number;
    /** A callback failure is sticky: a short read must never become a plain PDF. */
    readonly failed: boolean;
    /** Why the first failed read failed, for the error that reports it. */
    readonly failure: string | undefined;
    /** Call only after PDFium has closed every document using this source. */
    dispose(): void;
}

// Every check of `failed` reports through here, so a failed read is never reported as the PDF's fault. Unchecked, PDFium's
// failed page-tree lookup surfaced as PageError "PDF page size is unavailable" (and as "invalid or damaged" in the Classic
// health check), which hid that the browser had refused the read.
export function sourceUnreadable(access: PdfiumFileAccess): PdfEngineError {
    return new PdfEngineError('SourceUnreadable', `The PDF file could not be read: ${access.failure ?? 'read failed'}`);
}

export function createPdfiumFileAccess(runtime: PdfiumRuntime, source: ByteSource): PdfiumFileAccess {
    if (!Number.isSafeInteger(source.size) || source.size < 0 || source.size >= 0x80000000) {
        throw new PdfEngineError('ResourceLimit', 'PDF source exceeds the supported byte range');
    }
    const layout = runtime.abi.structs.fileAccess;
    const pointer = runtime.malloc(layout.size);
    let callback = 0;
    let failed = false, failure: string | undefined;
    let disposed = false;
    try {
        callback = runtime.addFunction((_param, rawPosition, rawDestination, rawSize) => {
            try {
                const position = rawPosition >>> 0, destination = rawDestination >>> 0, size = rawSize >>> 0;
                const heap = runtime.HEAPU8;
                if (disposed || position > source.size || size > source.size - position ||
                    destination > heap.byteLength || size > heap.byteLength - destination) throw new Error('Invalid PDFium source range');
                // PDFium may ask for more than the source cache's bounded read.
                // Reacquire the heap after every read, which may grow memory.
                for (let offset = 0; offset < size;) {
                    const length = Math.min(4 * 1024 * 1024, size - offset);
                    const bytes = source.read(position + offset, length);
                    if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length) throw new Error('Short PDF source read');
                    const current = runtime.HEAPU8;
                    if (destination + offset > current.byteLength || length > current.byteLength - destination - offset) throw new Error('Invalid PDFium destination');
                    current.set(bytes, destination + offset);
                    offset += length;
                }
                return 1;
            } catch (error) {
                failed = true;
                failure ??= error instanceof Error ? error.message : String(error);
                return 0;
            }
        }, 'iiiii');
        const heap = runtime.HEAPU8;
        if (pointer % 4 || pointer + layout.size > heap.byteLength) throw new PdfEngineError('EngineBroken', 'Invalid PDFium file-access allocation');
        heap.fill(0, pointer, pointer + layout.size);
        const view = new DataView(heap.buffer, heap.byteOffset + pointer, layout.size);
        view.setUint32(layout.offsets.m_FileLen, source.size, true);
        view.setUint32(layout.offsets.m_GetBlock, callback, true);
        view.setUint32(layout.offsets.m_Param, 0, true);
    } catch (error) {
        if (callback) runtime.removeFunction(callback);
        runtime.free(pointer);
        throw error;
    }
    return {
        pointer,
        get failed() { return failed; },
        get failure() { return failure; },
        dispose() {
            if (disposed) return;
            disposed = true;
            runtime.removeFunction(callback);
            runtime.free(pointer);
        },
    };
}
