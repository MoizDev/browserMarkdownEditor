import { RotateCcw, RotateCw } from './icons';

interface Props {
    /** Read at the press: the page on screen changes during a scroll without re-rendering these buttons. */
    page: () => number;
    onRotate: (delta: number, pageIndex?: number) => void;
    disabledReason?: string;
}

export default function PdfTiledRotateControls({ page, onRotate, disabledReason }: Props) {
    return <>
        <button className="pdf-viewer-rotate-btn" disabled={!!disabledReason} aria-label="Rotate the document left"
            data-tooltip={disabledReason ?? 'Rotate left ([) — hold ⌥ for this page only'}
            onClick={event => onRotate(-90, event.altKey ? page() : undefined)}><RotateCcw size={15} /></button>
        <button className="pdf-viewer-rotate-btn" disabled={!!disabledReason} aria-label="Rotate the document right"
            data-tooltip={disabledReason ?? 'Rotate right (]) — hold ⌥ for this page only'}
            onClick={event => onRotate(90, event.altKey ? page() : undefined)}><RotateCw size={15} /></button>
    </>;
}
