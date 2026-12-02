import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { PdfLiveValue } from './pdfLiveValue';

interface Props {
    livePage: PdfLiveValue<number>;
    pageCount: number;
    onNavigate: (page: number) => void;
}

export default function PdfTiledPageField({ livePage, pageCount, onNavigate }: Props) {
    const page = useSyncExternalStore(livePage.subscribe, livePage.get, livePage.get);
    const [draft, setDraft] = useState(String(page + 1));
    const editing = useRef(false);
    const current = useRef(page);
    useEffect(() => {
        current.current = page;
        if (!editing.current) setDraft(String(page + 1));
    }, [page]);
    const restore = () => setDraft(String(current.current + 1));
    return <div className="pdf-viewer-pill pdf-viewer-pages">
        <input className="pdf-viewer-page-input" aria-label="Current page" type="text" inputMode="numeric" value={draft}
            style={{ width: `${Math.max(2, String(pageCount).length)}ch` }} data-tooltip="Current page: type a number and press Enter to jump"
            onFocus={() => { editing.current = true; }}
            onChange={event => setDraft(event.target.value)}
            onBlur={() => { editing.current = false; restore(); }}
            onKeyDown={event => {
                if (event.key === 'Escape') { event.preventDefault(); restore(); event.currentTarget.blur(); return; }
                if (event.key !== 'Enter') return;
                event.preventDefault();
                const text = draft.trim();
                const value = Number(text);
                if (!text || !Number.isSafeInteger(value) || pageCount < 1) { restore(); return; }
                const target = Math.min(pageCount, Math.max(1, value));
                current.current = target - 1;
                setDraft(String(target));
                onNavigate(target - 1);
                event.currentTarget.blur();
            }} />
        <span className="pdf-viewer-page-total">/ {pageCount}</span>
    </div>;
}

/** The zoom percentage between − and +: re-renders only when the rounded percentage changes. */
export function PdfTiledZoomValue({ percent }: { percent: PdfLiveValue<number> }) {
    const value = useSyncExternalStore(percent.subscribe, percent.get, percent.get);
    return <span className="pdf-viewer-zoom-value">{value}%</span>;
}
