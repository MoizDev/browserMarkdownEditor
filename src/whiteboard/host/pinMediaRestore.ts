import type { MediaLease, MediaStore } from '../media/store';
import type { MediaEntry } from '../model/media';
import type { MediaRestorePorts, PinnedMediaRestore } from './saveBuildTypes';
import { MediaLocationsChanged } from './saveBuild';

export function createMediaRestorePin(store: MediaStore, ports: MediaRestorePorts): (revision: number) => PinnedMediaRestore {
    return revision => {
        if (!ports.isCurrent(revision)) throw new DOMException('Board revision changed', 'AbortError');
        const entries: Array<{ entry: MediaEntry; blob: Blob; lease: MediaLease }> = [];
        const seen = new Set<string>();
        try {
            for (const original of ports.referenced()) {
                if (seen.has(original.id)) continue;
                seen.add(original.id);
                const blob = store.get(original.id);
                if (!blob) continue;
                const lease = store.retain(original.id, 'document');
                entries.push({ entry: { ...original }, blob, lease });
            }
        } catch (error) { for (const item of entries) item.lease.release(); throw error; }
        let released = false;
        // Pinned and leased above, revision R's pictures are R's whatever the board does while they are stored, so storing them is
        // not fenced on R still being the live revision (the session's end is, in `ports.restore`). Fenced on it, an edit applied
        // while R's pictures were being stored failed R's save 8 of 8 times, and 7 of 10 saves under steady editing every 1.25 s
        // ("Auto-save failed: AbortError: Board revision changed"). Only moving the board's file names needs R to be live.
        const current = (signal: AbortSignal) => {
            signal.throwIfAborted();
            if (released) throw new DOMException('Board media restore was released', 'AbortError');
        };
        return {
            async restore(signal) {
                const changes: Array<{ id: MediaEntry['id']; expected: string | null; next: string | null }> = [];
                for (const { entry, blob } of entries) {
                    current(signal);
                    const name = await ports.restore(entry, blob, signal);
                    current(signal);
                    if (name !== entry.file) changes.push({ id: entry.id, expected: entry.file, next: name });
                }
                current(signal);
                if (!changes.length) return 'unchanged';
                // A newer revision exists: its own save restores again and checkpoints the new names.
                if (!ports.isCurrent(revision)) throw new MediaLocationsChanged();
                if (!ports.updateFiles(changes, revision)) throw new Error('Board media locations could not be updated');
                return 'changed';
            },
            release() {
                if (released) return;
                released = true;
                for (const item of entries) item.lease.release();
            },
        };
    };
}
