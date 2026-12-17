import { openContextMenu, type ContextMenuEntry } from '../../../utils/contextMenu';
import { boardInteractionRoot } from './boardFocus';

/** Opens one of the strip's menus the way ☰ does: the app's menu, below the button, in the board's look. */
export function openStripMenu(anchor: HTMLButtonElement, entries: ContextMenuEntry[], label: string, locale: string, direction: 'ltr' | 'rtl'): void {
    const rect = anchor.getBoundingClientRect();
    const dark = anchor.closest('[data-board-theme="dark"]') !== null;
    openContextMenu({ x: rect.left, y: rect.bottom, entries, label, lang: locale, dir: direction,
        opener: boardInteractionRoot(anchor) ?? anchor, anchor, className: dark ? 'board-main-menu board-main-menu-dark' : 'board-main-menu' });
}
