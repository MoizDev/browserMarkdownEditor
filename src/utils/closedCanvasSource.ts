import type { FileSystemContextValue } from '../types';
import type { RenderToken } from '../platform/render/types';
import { createJobAuthority, type JobAuthority } from '../whiteboard/security/admission';
import { hashBytes, sameStat, type DiskVersion } from './diskVersion';
import type { ContentSource, SourceOwner } from './documentBuffers';
import type { DocumentSessionStore, SessionAdapter } from './documentSessions';
import type { createClosedCanvasVersions } from './closedCanvasVersions';
import type { StableSnapshotCopy } from '../types/reading';

export interface ClosedCanvasSourceLease {
    readonly bytes: Blob;
    /** The SHA-256 of `bytes`, read from the snapshot they were copied from. */
    readonly sha256: string;
    /** Disk-backed copies for bytes a worker extracts from this PDF (its pristine), released by whoever asked. */
    stableCopy(source: Blob | Uint8Array<ArrayBuffer>, signal: AbortSignal, sha256?: string): Promise<StableSnapshotCopy>;
    readonly token: RenderToken;
    readonly diskRevision: number;
    readonly authority: JobAuthority;
    readonly signal: AbortSignal;
    isCurrent(): boolean;
    assertBaseline(signal: AbortSignal): Promise<void>;
    release(): Promise<void>;
}

export async function acquireClosedCanvasSource(options: {
    readonly root: FileSystemDirectoryHandle;
    readonly activation: number;
    readonly path: string;
    readonly handle: FileSystemFileHandle;
    readonly kind: 'drawing' | 'notebook' | 'pdf-ink';
    readonly signal: AbortSignal;
    readonly documentId: string;
    readonly sessions: DocumentSessionStore;
    readonly versions: ReturnType<typeof createClosedCanvasVersions>;
    readonly io: Pick<FileSystemContextValue, 'readFileSnapshot' | 'stableCopy' | 'verifyVaultFileIdentity' | 'statFile' | 'handleIO'>;
    isCurrent(): boolean;
}): Promise<ClosedCanvasSourceLease> {
    const { root, activation, path, handle, signal, sessions, io } = options;
    const guard = () => {
        signal.throwIfAborted();
        if (!options.isCurrent()) throw new DOMException('Closed canvas source changed', 'AbortError');
    };
    guard();
    const lock = await options.versions.acquire(root, activation, path, signal);
    let transferred = false, copy: StableSnapshotCopy | undefined;
    try {
        guard();
        if (!await io.verifyVaultFileIdentity(root, path, handle)) throw new DOMException('Closed canvas entry changed', 'AbortError');
        guard();
        const snapshot = await io.readFileSnapshot(handle, signal);
        let bytes: Blob, version: DiskVersion;
        try {
            if (options.kind === 'pdf-ink') {
                // A PDF's bytes are read by render workers in slices: a disk-backed copy, never a memory Blob of the
                // whole book. It was read from the snapshot, which refuses reads once the file changes, so the
                // snapshot's fingerprint is the copy's.
                const made = await io.stableCopy(snapshot.blob, 'application/pdf', signal);
                copy = made;
                guard();
                version = await snapshot.fingerprint(signal);
                guard();
                if (made.blob.size !== version.size) throw new DOMException('Closed canvas bytes changed', 'AbortError');
                bytes = made.blob;
            } else {
                const data = await snapshot.blob.arrayBuffer();
                guard();
                const hash = await hashBytes(data);
                guard();
                const fingerprint = await snapshot.fingerprint(signal);
                guard();
                if (hash !== fingerprint.hash || data.byteLength !== fingerprint.size) throw new DOMException('Closed canvas bytes changed', 'AbortError');
                version = fingerprint;
                bytes = new Blob([data]);
            }
        } finally { snapshot.dispose(); }
        const assertBaseline = async (requestSignal: AbortSignal) => {
            requestSignal.throwIfAborted(); guard();
            if (!await io.verifyVaultFileIdentity(root, path, handle)) throw new DOMException('Closed canvas entry changed', 'AbortError');
            guard(); requestSignal.throwIfAborted();
            const fresh = await io.readFileSnapshot(handle, requestSignal);
            try {
                const current = await fresh.fingerprint(requestSignal);
                guard(); requestSignal.throwIfAborted();
                if (!sameStat(version, current) || version.hash !== current.hash
                    || !await io.verifyVaultFileIdentity(root, path, handle) || !sameStat(version, await io.statFile(handle))) {
                    throw new DOMException('Closed canvas baseline changed', 'AbortError');
                }
                guard(); requestSignal.throwIfAborted();
            } finally { fresh.dispose(); }
        };
        await assertBaseline(signal);
        const diskRevision = await lock.observe(handle, version, io.handleIO.sameEntry, options.isCurrent);
        guard();
        if (sessions.get(options.documentId)) throw new Error('Closed canvas owner id is already in use');
        type SnapshotAdapter = SessionAdapter & { readonly authority: JobAuthority; revoke(): void };
        const entry = sessions.ensure(options.documentId, options.kind, 0, (owner: SourceOwner): SnapshotAdapter => {
            const authority = createJobAuthority(`${owner.documentId}:${owner.session}`, activation, 0);
            let live = true;
            const listeners = new Set<(source: ContentSource) => void>();
            const source: ContentSource = Object.freeze({ kind: 'deferred', owner, revision: 0,
                read: () => { if (!live) throw new DOMException('Closed canvas source released', 'AbortError'); return bytes; } });
            return {
                authority,
                revoke() { authority.dispose(); },
                hasPendingEdits: () => false,
                checkpoint: () => { if (!live) throw new DOMException('Closed canvas source released', 'AbortError'); return source; },
                acknowledge: () => { throw new Error('A read-only snapshot cannot acknowledge writes'); },
                onChange(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
                async dispose() {
                    authority.dispose();
                    try { await authority.drain(); } finally { live = false; listeners.clear(); lock.release(); }
                },
            };
        });
        transferred = true;
        const token: RenderToken = Object.freeze({ vaultEpoch: activation, documentId: entry.documentId,
            session: entry.serial, bytesGeneration: entry.bytesGeneration });
        const isCurrent = () => !signal.aborted && options.isCurrent() && sessions.get(entry.documentId) === entry
            && entry.bytesGeneration === token.bytesGeneration;
        let released: Promise<void> | undefined;
        return { bytes, sha256: version.hash, token, diskRevision, authority: entry.adapter.authority, signal, isCurrent,
            stableCopy: (source, copySignal, sha256) => io.stableCopy(source, 'application/pdf', copySignal, sha256),
            async assertBaseline(requestSignal) { if (!isCurrent()) throw new DOMException('Closed canvas owner changed', 'AbortError');
                await assertBaseline(requestSignal); if (!isCurrent()) throw new DOMException('Closed canvas owner changed', 'AbortError'); },
            release() {
                if (!released) released = (async () => {
                    try {
                        entry.adapter.revoke();
                        await entry.adapter.authority.drain();
                        if (sessions.get(entry.documentId) === entry) sessions.release(entry.documentId, 'kind-change');
                        await sessions.settled(entry.documentId);
                    } finally { copy?.release(); }
                })();
                return released;
            },
        };
    } finally { if (!transferred) { lock.release(); copy?.release(); } }
}
