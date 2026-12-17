import { useRef, useState } from 'react';
import './notebookControls.css';

type Translate = (key: string, values?: Readonly<Record<string, string | number>>) => string;

export interface PageNumberFieldProps {
    readonly page: number;
    readonly count: number;
    readonly t: Translate;
    readonly jump: (page: number) => void;
}

export function PageNumberField({ page, count, t, jump }: PageNumberFieldProps) {
    const [draft, setDraft] = useState<string | null>(null);
    const [initial, setInitial] = useState('');
    const cancelled = useRef(false);
    const applyPage = () => {
        if (!cancelled.current && draft !== null && draft !== initial) {
            const parsed = Number.parseInt(draft, 10);
            if (Number.isFinite(parsed) && count > 0) jump(Math.min(count, Math.max(1, parsed)) - 1);
        }
        cancelled.current = false;
        setDraft(null);
    };
    const pageLabel = t('paper.pageNumber', { page: page + 1, count });
    // Sized to the widest page number, never below two digits, so the box does not jog the strip as the pages pass 9.
    const digits = Math.max(2, String(count).length);
    return <span className="notebook-page-number"><input className="board-chrome-field" aria-label={pageLabel} inputMode="numeric" value={draft ?? String(page + 1)}
        autoComplete="off" spellCheck={false} style={{ width: `calc(${digits}ch + 14px)` }}
        data-tooltip={pageLabel} onFocus={event => { const value = String(page + 1); cancelled.current = false;
            setInitial(value); setDraft(value); event.currentTarget.select(); }}
        onChange={event => setDraft(event.currentTarget.value)} onBlur={applyPage}
        onKeyDown={event => {
            if (event.key === 'Enter') { event.preventDefault(); event.currentTarget.blur(); }
            else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelled.current = true; event.currentTarget.blur(); }
        }} /><span className="notebook-page-count">/ {count}</span></span>;
}
