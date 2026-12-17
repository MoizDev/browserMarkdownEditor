import type { ContextMenuCommand, ContextMenuEntry } from '../../utils/contextMenu';
import { MAX_PAGES, type NotebookPaper, type PaperRuling, type PaperSize } from '../../utils/paper';
import type { HeaderToggle } from './chrome/BoardHeader';
import { openStripMenu } from './chrome/stripMenu';
import { pageIcons } from './chrome/boardIcons';

type Translate = (key: string, values?: Readonly<Record<string, string | number>>) => string;

export interface PageViewTogglesProps {
    readonly inverted: boolean;
    readonly thumbnailsOpen: boolean;
    readonly t: Translate;
    readonly toggleInversion: () => void;
    readonly toggleThumbnails: () => void;
}

/** Page thumbnails and Invert page colours, as icons in the header strip: the glyphs the PDF reader's own buttons use. */
export function pageViewToggles({ inverted, thumbnailsOpen, t, toggleInversion, toggleThumbnails }: PageViewTogglesProps): HeaderToggle[] {
    return [
        { id: 'thumbnails', label: t('paper.thumbnails'), tooltip: t(thumbnailsOpen ? 'paper.hideThumbnails' : 'paper.showThumbnails'),
            icon: pageIcons.thumbnails, pressed: thumbnailsOpen, run: toggleThumbnails },
        { id: 'invert', label: t('paper.invert'), tooltip: t(inverted ? 'paper.showColours' : 'paper.invertColours'),
            icon: pageIcons.invert, pressed: inverted, run: toggleInversion },
    ];
}

export interface NotebookPaperMenuProps {
    readonly paper: Readonly<NotebookPaper>;
    readonly readOnly: boolean;
    readonly readOnlyReason: string;
    readonly locale: string;
    readonly dir: 'ltr' | 'rtl';
    readonly t: Translate;
    readonly changePaper: (paper: Readonly<NotebookPaper>) => void;
    readonly addPage: () => void;
    readonly deleteLastPage: () => void;
}

const SIZES: readonly PaperSize[] = ['letter', 'a4', 'legal'];
const RULINGS: readonly PaperRuling[] = ['lined', 'grid', 'dotted', 'blank'];

/** A notebook's paper settings, once a row of text buttons and selects across the page, as one strip button and its menu:
 *  they are set once per notebook, so they need not take room beside the page all the time. Orientation sits in the size
 *  menu, as a printer's page setup has it. */
export function notebookPaperToggle({ paper, readOnly, readOnlyReason, locale, dir, t, changePaper, addPage, deleteLastPage }: NotebookPaperMenuProps): HeaderToggle {
    const label = t('paper.name');
    const blocked = readOnly ? { disabled: true, reason: readOnlyReason } : {};
    const pick = <K extends keyof NotebookPaper>(key: K, value: NotebookPaper[K], text: string): ContextMenuCommand =>
        ({ kind: 'command', id: `paper:${key}:${String(value)}`, label: text, checked: paper[key] === value, ...blocked,
            run: () => { if (paper[key] !== value) changePaper({ ...paper, [key]: value }); } });
    const entries = (): ContextMenuEntry[] => [
        { kind: 'submenu', id: 'paper:size', label: t('paper.size'), entries: [
            ...SIZES.map(size => pick('size', size, t(`paper.${size}`))),
            { kind: 'separator', id: 'paper:size-orientation' },
            pick('orientation', 'portrait', t('paper.portrait')),
            pick('orientation', 'landscape', t('paper.landscape')),
        ] },
        { kind: 'submenu', id: 'paper:ruling', label: t('paper.ruling'), entries: RULINGS.map(ruling => pick('ruling', ruling, t(`paper.${ruling}`))) },
        { kind: 'separator', id: 'paper:pages' },
        { kind: 'command', id: 'paper:add', label: t('paper.addPage'), run: addPage,
            ...(readOnly ? blocked : paper.pageCount >= MAX_PAGES ? { disabled: true, reason: `A notebook holds at most ${MAX_PAGES} pages` } : {}) },
        { kind: 'command', id: 'paper:delete', label: t('paper.deletePage'), run: deleteLastPage,
            ...(readOnly ? blocked : paper.pageCount <= 1 ? { disabled: true, reason: 'A notebook keeps at least one page' } : {}) },
    ];
    return { id: 'paper', label, icon: pageIcons.paper, menu: true, run: anchor => openStripMenu(anchor, entries(), label, locale, dir) };
}
