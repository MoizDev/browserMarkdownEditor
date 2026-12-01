import type { createRecoveryJournal } from './recoveryJournalCoordinator';
import { newJournalId, type RecoveryCopy } from './recoveryJournal';

export interface JournalCapture {
    payload: unknown;
    copy: RecoveryCopy;
    mediaRefs: string[];
}
export type JournalEvent =
    | { type: 'change'; documentId: string; vaultId: string; path: string; fingerprint: string; kind: string; revision: number; capture(): JournalCapture | undefined }
    | { type: 'written'; documentId: string; revision: number; fingerprint: string }
    | { type: 'checkpoint'; documentId?: string }
    | { type: 'retarget'; vaultId: string; from: string; to: string; folder: boolean }
    | { type: 'release'; documentId: string };

type Change = Extract<JournalEvent, { type: 'change' }>;
// `journaled`: the revision last handed to the journal, against the disk baseline it was recorded on. A revision on
// one baseline pins its content (and a move re-points the stored entry itself), so recording it again only rewrote
// the same entry: a PDF's board was re-put about four times a second while its book saved (126 writes of 0.3 MiB for
// three strokes on a 190 MB textbook). The same revision on a new baseline (a save of an older one landed) is recorded.
interface Session { journalId: string; saved: number; journaled?: { revision: number; fingerprint: string }; change?: Change }

export function createRecoveryFunnel(journal: ReturnType<typeof createRecoveryJournal>, failed: (error: unknown) => void) {
    const sessions = new Map<string, Session>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const checkpoint = (onlyDocumentId?: string) => {
        if (onlyDocumentId === undefined) {
            if (timer !== undefined) clearTimeout(timer);
            timer = undefined;
        }
        for (const [documentId, session] of [...sessions]) {
            if (onlyDocumentId !== undefined && documentId !== onlyDocumentId) continue;
            let settled = false;
            for (let attempt = 0; attempt < 8; attempt++) {
                const change = session.change;
                const journaled = session.journaled;
                if (sessions.get(documentId) !== session || !change || change.revision <= session.saved || journaled
                    && (change.revision < journaled.revision || change.revision === journaled.revision && change.fingerprint === journaled.fingerprint)) {
                    settled = true; break;
                }
                let data: JournalCapture | undefined;
                try { data = change.capture(); }
                catch (error) {
                    if (sessions.get(documentId) !== session || session.change !== change) continue;
                    failed(error); settled = true; break;
                }
                if (sessions.get(documentId) !== session || session.change !== change) continue;
                if (change.revision <= session.saved) { settled = true; break; }
                if (!data) { settled = true; break; }
                try {
                    journal.record({ vaultId: change.vaultId, journalId: session.journalId, path: change.path,
                        fingerprint: change.fingerprint, kind: change.kind, revision: change.revision,
                        updatedAt: Date.now(), ...data });
                    session.journaled = { revision: change.revision, fingerprint: change.fingerprint };
                } catch (error) { failed(error); }
                settled = true; break;
            }
            if (!settled && sessions.get(documentId) === session && session.change && session.change.revision > session.saved) {
                failed(new Error(`Recovery checkpoint kept changing for ${documentId}`));
                if (timer === undefined) timer = setTimeout(checkpoint, 500);
            }
        }
        if (onlyDocumentId === undefined) void journal.flush().catch(() => {});
    };
    return (event: JournalEvent): void | Promise<void> => {
        if (event.type === 'checkpoint') { checkpoint(event.documentId); return; }
        if (event.type === 'retarget') {
            const move = (path: string) => path === event.from ? event.to : event.folder && path.startsWith(`${event.from}/`) ? event.to + path.slice(event.from.length) : path;
            for (const session of sessions.values()) {
                const change = session.change;
                if (!change || change.vaultId !== event.vaultId) continue;
                const capture = change.capture;
                session.change = { ...change, path: move(change.path), capture: () => {
                    const data = capture();
                    return data && { ...data, mediaRefs: data.mediaRefs.map(move) };
                } };
            }
            return journal.retarget(event.vaultId, event.from, event.to, event.folder);
        }
        if (event.type === 'release') {
            sessions.delete(event.documentId);
            return;
        }
        if (event.type === 'change') {
            let session = sessions.get(event.documentId);
            if (!session) { session = { journalId: newJournalId(), saved: -1 }; sessions.set(event.documentId, session); }
            if (event.revision <= session.saved || (session.change && session.change.revision > event.revision)) return;
            session.change = event;
            if (timer === undefined) timer = setTimeout(checkpoint, 500);
            return;
        }
        const session = sessions.get(event.documentId);
        if (!session) return;
        session.saved = Math.max(session.saved, event.revision);
        const change = session.change;
        if (change) void journal.acknowledge(change.vaultId, session.journalId, event.revision).catch(() => {});
    };
}
