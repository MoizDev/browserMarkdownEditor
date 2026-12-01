import { useState } from 'react';
import type { RecoveryEntry } from '../utils/recoveryJournal';

interface RecoveryBarProps {
    matching?: RecoveryEntry;
    copies: readonly RecoveryEntry[];
    onRecover(entry: RecoveryEntry): Promise<void>;
    onDiscard(entry: RecoveryEntry): Promise<void>;
    onSaveCopy(entry: RecoveryEntry): Promise<void>;
}

export default function RecoveryBar({ matching, copies, onRecover, onDiscard, onSaveCopy }: RecoveryBarProps) {
    // What is being done, said while it runs: a PDF's copy rebuilds its whole book (a minute for a 190 MB textbook),
    // and disabled buttons alone said nothing for all of it.
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState('');
    const run = async (action: (entry: RecoveryEntry) => Promise<void>, entry: RecoveryEntry, doing: string) => {
        if (busy) return;
        setBusy(doing);
        setError('');
        try { await action(entry); }
        catch (cause) { setError(cause instanceof Error ? cause.message : 'Could not complete recovery.'); }
        finally { setBusy(null); }
    };
    if (!matching && !copies.length) return null;
    return <section className="recovery-bar" aria-label="Recovered changes">
        {error && <div className="disk-bar" role="alert">{error}</div>}
        {busy && <div className="disk-bar" role="status"><span className="disk-bar-message">{busy}</span></div>}
        {matching && <div className="disk-bar" role="status">
            <span className="disk-bar-message">Unsaved changes were found for <strong>{matching.path}</strong>.</span>
            <span className="disk-bar-actions">
                <button type="button" className="disk-bar-btn" disabled={!!busy} onClick={() => void run(onDiscard, matching, 'Discarding the recovered changes…')}>Discard</button>
                <button type="button" className="disk-bar-btn is-primary" disabled={!!busy} onClick={() => void run(onRecover, matching, `Recovering the changes to ${matching.path}…`)}>Recover</button>
            </span>
        </div>}
        {copies.length > 0 && <details className="recovery-copies">
            <summary>Recovered changes available as copies ({copies.length})</summary>
            {copies.map(entry => <div className="recovery-copy" key={entry.journalId}>
                <span>{entry.path}</span>
                <button type="button" className="disk-bar-btn" disabled={!!busy} onClick={() => void run(onSaveCopy, entry, `Saving a copy of the changes to ${entry.path}…`)}>Save a copy</button>
            </div>)}
        </details>}
    </section>;
}
