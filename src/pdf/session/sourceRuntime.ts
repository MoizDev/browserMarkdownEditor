import { loadChunk } from '../../platform/chunkLoad';
import type { PdfTiledSourceFactory } from './hostTypes';

let factory: PdfTiledSourceFactory | undefined;

export function installPdfTiledSourceFactory(next: PdfTiledSourceFactory): () => void {
    if (factory && factory !== next) throw new Error('A PDF source factory is already installed');
    factory = next;
    return () => { if (factory === next) factory = undefined; };
}

export function getPdfTiledSourceFactory(): PdfTiledSourceFactory | undefined { return factory; }

export async function ensurePdfTiledSourceFactory(): Promise<PdfTiledSourceFactory> {
    if (factory) return factory;
    // Bounded like every chunk a person waits on: this one stands between "Loading PDF…" and the first document open.
    const { startPdfPool } = await loadChunk(() => import('./startup'));
    startPdfPool();
    if (!factory) throw new Error('The contained PDF engine is unavailable');
    return factory;
}
