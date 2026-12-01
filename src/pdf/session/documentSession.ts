import type { PdfPageExtent } from '../engine/types';
import type { RenderToken } from '../../platform/render';
import type { PdfPageLink } from '../pdfLinkModel';
import type { PdfTileProducer } from '../layer/tileLayer';
import type { PdfPoolDocument } from '../pool/types';
import type { PdfEmphasisController } from '../emphasis/controller';
import type { StableSnapshotCopy } from '../../types/reading';

export interface OpenTiledDocument {
    readonly pages: readonly PdfPageExtent[];
    readonly poolDocument: PdfPoolDocument;
    readonly producer: PdfTileProducer;
    readonly emphasis: PdfEmphasisController;
    links(page: number, signal: AbortSignal): Promise<readonly PdfPageLink[]>;
    close(): Promise<void>;
}

export interface TiledDocumentPool {
    open(blob: Blob, token: RenderToken, source: 'outer' | 'original', signal: AbortSignal, password?: string): Promise<OpenTiledDocument>;
}

export type PdfPasswordRequest = (token: RenderToken, incorrect: boolean, signal: AbortSignal) => Promise<string | null>;

export function pdfGeometryDigest(pages: readonly PdfPageExtent[]): string {
    return JSON.stringify(['display-extents-v1', pages.map(page => [page.index, page.width, page.height])]);
}

interface Slot { value: unknown; dispose?: () => void | Promise<void> }

export class PdfTiledDocumentSession {
    private readonly controller = new AbortController();
    private readonly slots = new Map<symbol, Slot>();
    private opening: Promise<OpenTiledDocument> | null = null;
    private document: OpenTiledDocument | null = null;
    private closing: Promise<void> | null = null;
    private closed = false;
    private password: string | undefined;
    private copy: Promise<StableSnapshotCopy> | null = null;
    private captureUsers = 0;
    private readonly captureWaiters = new Set<() => void>();

    constructor(readonly token: RenderToken, readonly source: 'outer' | 'original',
        private readonly acquireSnapshot: (signal: AbortSignal) => Promise<{ blob: Blob; stat: { lastModified: number; size: number };
            stableCopy?(signal: AbortSignal): Promise<StableSnapshotCopy>; dispose(): void }>,
        private readonly pool: TiledDocumentPool, private readonly isTokenCurrent: (token: RenderToken) => boolean,
        private readonly onStableBlob?: (copy: Promise<StableSnapshotCopy>, stat: { lastModified: number; size: number }, signal: AbortSignal) => void,
        private readonly requestPassword?: PdfPasswordRequest) {}

    open(): Promise<OpenTiledDocument> {
        if (this.closed || !this.isTokenCurrent(this.token)) return Promise.reject(new DOMException('PDF session closed', 'AbortError'));
        if (!this.opening) {
            this.opening = (async () => {
                const snapshot = await this.acquireSnapshot(this.controller.signal);
                // A nameless slice of the snapshot File: the same snapshot-checked bytes, and a Blob the worker envelope
                // admits (a File would carry its name into the contained engine).
                const disk = snapshot.blob instanceof File;
                const blob = disk ? snapshot.blob.slice(0, snapshot.blob.size, 'application/pdf') : snapshot.blob;
                const stable = disk && snapshot.stableCopy ? snapshot.stableCopy(this.controller.signal)
                    : Promise.resolve<StableSnapshotCopy>({ blob, durable: !disk, release() {} });
                void stable.catch(() => {}).finally(() => snapshot.dispose());
                this.onStableBlob?.(stable, snapshot.stat, this.controller.signal);
                // Owned from here: a failed open releases this attempt's copy (a retry makes its own), a session releases
                // its copy once its document is closed, never while a worker may still read it.
                this.copy = stable;
                let opened: OpenTiledDocument;
                try { opened = await this.openUnlocked(blob); } catch (error) {
                    if (this.copy === stable) this.copy = null;
                    void stable.then(copy => copy.release(), () => {});
                    throw error;
                }
                if (this.closed || !this.isTokenCurrent(this.token)) {
                    await opened.close();
                    throw new DOMException('PDF session replaced', 'AbortError');
                }
                this.document = opened;
                if (disk) {
                    void stable.then(copy => this.closed || !copy.durable ? undefined : opened.poolDocument.adoptSource(copy.blob)).catch(() => {});
                }
                return opened;
            })();
            const opening = this.opening;
            void opening.catch(() => { if (this.opening === opening && !this.closed) this.opening = null; });
        }
        return this.opening;
    }

    private async openUnlocked(blob: Blob): Promise<OpenTiledDocument> {
        for (;;) {
            try {
                return await this.pool.open(blob, this.token, this.source, this.controller.signal, this.password);
            } catch (error) {
                if (!(error instanceof Error) || error.name !== 'PasswordRequired' || !this.requestPassword) throw error;
                this.controller.signal.throwIfAborted();
                if (!this.isTokenCurrent(this.token)) throw new DOMException('PDF session replaced', 'AbortError');
                const answer = await this.requestPassword(this.token, this.password !== undefined, this.controller.signal);
                this.controller.signal.throwIfAborted();
                if (!this.isTokenCurrent(this.token)) throw new DOMException('PDF session replaced', 'AbortError');
                if (answer === null) {
                    this.password = undefined;
                    const cancelled = new Error('PDF unlock cancelled. Retry to enter a password.');
                    cancelled.name = 'PasswordCancelled';
                    throw cancelled;
                }
                this.password = answer;
            }
        }
    }

    async acquireCapture(): Promise<{ document: OpenTiledDocument; signal: AbortSignal; release(): void }> {
        if (this.closed) throw new DOMException('PDF session closed', 'AbortError');
        this.captureUsers++;
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            if (--this.captureUsers === 0) { for (const wake of this.captureWaiters) wake(); this.captureWaiters.clear(); }
        };
        try {
            const document = await this.open();
            if (this.closed) throw new DOMException('PDF session closed', 'AbortError');
            return { document, signal: this.controller.signal, release };
        } catch (error) { release(); throw error; }
    }

    get lifetimeSignal(): AbortSignal { return this.controller.signal; }

    isCurrent(): boolean { return !this.closed && this.isTokenCurrent(this.token); }

    getSlot<T>(key: symbol): T | undefined { return this.slots.get(key)?.value as T | undefined; }
    setSlot<T>(key: symbol, value: T, dispose?: (value: T) => void | Promise<void>): void {
        if (this.closed) throw new Error('PDF session is closed');
        if (this.slots.has(key)) throw new Error('PDF session slot is already occupied');
        this.slots.set(key, { value, dispose: dispose ? () => dispose(value) : undefined });
    }

    close(): Promise<void> {
        if (this.closing) return this.closing;
        this.closed = true;
        this.password = undefined;
        this.controller.abort();
        this.closing = (async () => {
            if (this.opening) await this.opening.catch(() => undefined);
            if (this.captureUsers) await new Promise<void>(resolve => this.captureWaiters.add(resolve));
            const document = this.document;
            this.document = null;
            const slots = [...this.slots.values()];
            this.slots.clear();
            const failures: unknown[] = [];
            for (const slot of slots) try { await slot.dispose?.(); } catch (error) { failures.push(error); }
            try { await document?.close(); } catch (error) { failures.push(error); }
            void this.copy?.then(copy => copy.release(), () => {});
            this.copy = null;
            if (failures.length) throw new AggregateError(failures, 'PDF session could not be closed cleanly');
        })();
        return this.closing;
    }
}
