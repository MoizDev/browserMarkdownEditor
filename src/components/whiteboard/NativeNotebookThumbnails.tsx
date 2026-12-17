import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import LucideGlyph from '../LucideGlyph';
import { pageIcons } from './chrome/boardIcons';
import './notebookControls.css';

type PageRect = Readonly<{ x: number; y: number; width: number; height: number }>;

interface NativeNotebookThumbnailsBaseProps {
    readonly pages: readonly PageRect[];
    readonly revision: number;
    readonly page: number;
    readonly isVisible: boolean;
    current(): boolean;
    currentRevision(): number;
    capturePage(index: number, maxSide: number, signal: AbortSignal): Promise<Blob>;
    jump(page: number): void;
    onError(error: unknown): void;
    reorder?(from: number, to: number): void;
}
export type NativeNotebookThumbnailsProps = NativeNotebookThumbnailsBaseProps & (
    | { readonly open: boolean; readonly onOpenChange: (open: boolean) => void }
    | { readonly open?: undefined; readonly onOpenChange?: never }
);

const WINDOW = 6;
type Image = { readonly page: number; readonly revision: number; readonly url: string };

export default function NativeNotebookThumbnails(props: NativeNotebookThumbnailsProps) {
    const { pages, revision, page, isVisible, current, currentRevision, capturePage, jump, onError, reorder } = props;
    const [ownOpen, setOwnOpen] = useState(false), [offset, setOffset] = useState(0);
    const controlled = props.open !== undefined, open = props.open ?? ownOpen;
    const setOpen = (value: boolean) => { if (controlled) props.onOpenChange(value); else setOwnOpen(value); };
    const pageRef = useRef(page); pageRef.current = page;
    const [images, setImages] = useState<readonly Image[]>([]), [failed, setFailed] = useState(false);
    useLayoutEffect(() => { if (open) setOffset(Math.floor(pageRef.current / WINDOW) * WINDOW); }, [open]);
    const start = Math.max(0, Math.min(offset, Math.max(0, pages.length - WINDOW)));
    useEffect(() => {
        if (!open || !isVisible || !current() || currentRevision() !== revision) { setImages([]); return; }
        const controller = new AbortController(), urls: string[] = [];
        setImages([]); setFailed(false);
        void (async () => {
            for (let index = start; index < Math.min(pages.length, start + WINDOW); index++) {
                try {
                    const blob = await capturePage(index, 192, controller.signal);
                    if (controller.signal.aborted || !current() || currentRevision() !== revision) return;
                    const url = URL.createObjectURL(blob); urls.push(url);
                    setImages(previous => [...previous, { page: index, revision, url }]);
                } catch (error) {
                    if (controller.signal.aborted || !current() || currentRevision() !== revision) return;
                    setFailed(true); onError(error);
                }
            }
        })();
        return () => { controller.abort(); for (const url of urls) URL.revokeObjectURL(url); };
    }, [open, isVisible, current, currentRevision, capturePage, pages, revision, start, onError]);
    if (!isVisible) return null;
    return <>
        {!controlled && <button type="button" aria-expanded={open} onClick={() => {
            if (!open) setOffset(Math.floor(page / WINDOW) * WINDOW);
            setOpen(!open);
        }}>Thumbnails</button>}
        {open && <div className="native-notebook-thumbnails" role="region" aria-label="Notebook page thumbnails">
            <div className="native-notebook-thumbs-head">
                <button type="button" className="board-chrome-strip-button" disabled={start === 0} aria-label="Previous pages"
                    data-tooltip="Previous pages" onClick={() => setOffset(Math.max(0, start - WINDOW))}><LucideGlyph nodes={pageIcons.up} size={16} /></button>
                <button type="button" className="board-chrome-strip-button" disabled={start + WINDOW >= pages.length} aria-label="Next pages"
                    data-tooltip="Next pages" onClick={() => setOffset(start + WINDOW)}><LucideGlyph nodes={pageIcons.down} size={16} /></button>
                {controlled && <button type="button" className="board-chrome-strip-button native-notebook-thumbs-close" aria-label="Close thumbnails"
                    data-tooltip="Close thumbnails" onClick={() => setOpen(false)}><LucideGlyph nodes={pageIcons.close} size={16} /></button>}
            </div>
            <div className="native-notebook-thumbs-list">
                {Array.from({ length: Math.min(WINDOW, pages.length - start) }, (_, index) => {
                    const number = start + index, image = images.find(item => item.page === number && item.revision === revision);
                    return <div key={number} className="native-notebook-thumb">
                        <button type="button" className="board-thumb-button" aria-label={`Go to page ${number + 1}`}
                            aria-current={page === number ? 'page' : undefined} onClick={() => { if (current()) jump(number); }}>
                            {image ? <img src={image.url} alt="" draggable={false} />
                                : <span className="board-thumb-placeholder">{failed ? 'Preview unavailable' : 'Preparing preview…'}</span>}
                            <span>{number + 1}</span>
                        </button>
                        {reorder && <div className="native-notebook-thumb-order" role="group" aria-label={`Reorder page ${number + 1}`}>
                            <button type="button" className="board-chrome-strip-button" disabled={number === 0} aria-label={`Move page ${number + 1} earlier`}
                                data-tooltip="Move earlier" onClick={() => reorder(number, number - 1)}><LucideGlyph nodes={pageIcons.up} size={14} /></button>
                            <button type="button" className="board-chrome-strip-button" disabled={number >= pages.length - 1} aria-label={`Move page ${number + 1} later`}
                                data-tooltip="Move later" onClick={() => reorder(number, number + 1)}><LucideGlyph nodes={pageIcons.down} size={14} /></button>
                        </div>}
                    </div>;
                })}
            </div>
        </div>}
    </>;
}
