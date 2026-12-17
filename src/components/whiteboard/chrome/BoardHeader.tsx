import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import LucideGlyph from '../../LucideGlyph';
import type { ContextMenuEntry } from '../../../utils/contextMenu';
import type { IconNode } from '../../../utils/entryStyle';
import { dismissOnEscape } from '../../../utils/escapeDismiss';
import { actionCommands, type BoardCommand, type BoardCommandSource } from './boardCommands';
import { focusBoardInteraction } from './boardFocus';
import { openStripMenu } from './stripMenu';
import { actionIcons, headerCommandIcons, headerIcons } from './boardIcons';
import './chrome.css';

export interface BoardHeaderProps {
    readonly commands: BoardCommandSource;
    readonly locale: string;
    readonly direction: 'ltr' | 'rtl';
    readonly menuLabel: string;
    readonly menuEntries: ContextMenuEntry[] | ((anchor: HTMLButtonElement) => ContextMenuEntry[]);
    readonly sheetName: string;
    readonly openSheets: (anchor: HTMLButtonElement) => void;
    readonly actionsLabel: string;
    readonly pagedStrip?: HeaderPageControls;
}

/** A paged board's view buttons (thumbnails, invert, a notebook's paper menu): icons in the strip, after its ⋮. */
export interface HeaderToggle {
    readonly id: string;
    readonly label: string;
    readonly tooltip?: string;
    readonly icon: IconNode[];
    /** Set for an on/off button; a button that opens a menu leaves it out and sets `menu`. */
    readonly pressed?: boolean;
    readonly menu?: boolean;
    readonly disabled?: boolean;
    readonly reason?: string;
    /** `anchor` is the button pressed: the toggle itself, or ⋮ when a narrow strip folded it there. */
    readonly run: (anchor: HTMLButtonElement) => void;
}

/** The paged bar's controls, merged into the header strip so a notebook or annotated PDF has one bar, not two over the
 *  page (the bar under the strip took a second 46 px row across the page's top). `page` (the page box) never folds. */
export interface HeaderPageControls {
    readonly toggles: readonly HeaderToggle[];
    readonly page: ReactNode;
}

const headerCommands = ['undo', 'redo', 'delete', 'duplicate'] as const;

export function BoardHeader({ commands, locale, direction, menuLabel, menuEntries, sheetName, openSheets, actionsLabel, pagedStrip }: BoardHeaderProps) {
    const [actionsOpen, setActionsOpen] = useState(false);
    const strip = useRef<HTMLDivElement>(null);
    // A narrow strip folds into ⋮ what has a key or a menu row first (the edit commands, from the end), then the view toggles;
    // the page box stays.
    const toggles = pagedStrip?.toggles ?? [];
    const fit = useFittingCommands(strip, toggles.length + headerCommands.length);
    const shownToggles = toggles.slice(0, fit), overflowToggles = toggles.slice(fit);
    const commandFit = Math.max(0, fit - toggles.length);
    const shownCommands = headerCommands.slice(0, commandFit), overflowCommands = headerCommands.slice(commandFit);
    const actionButton = useRef<HTMLButtonElement>(null);
    const actions = useRef<HTMLDivElement>(null);
    const closeActions = useCallback(() => {
        setActionsOpen(false);
        focusBoardInteraction(actionButton.current);
    }, []);
    useEffect(() => {
        if (!actionsOpen) return;
        actions.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
        const removeEscape = dismissOnEscape(closeActions);
        const onPointerDown = (event: PointerEvent) => {
            if (event.target instanceof Node && !actions.current?.contains(event.target)
                && !actionButton.current?.contains(event.target)) setActionsOpen(false);
        };
        document.addEventListener('pointerdown', onPointerDown);
        return () => { removeEscape(); document.removeEventListener('pointerdown', onPointerDown); };
    }, [actionsOpen, closeActions]);

    const actionSlots: readonly BoardCommand[] = actionCommands.map(id =>
        id === 'group' && commands.state('ungroup').enabled ? 'ungroup' : id);

    return <div className="board-chrome-header">
        <div ref={strip} className="board-chrome-strip" role="toolbar" aria-label={menuLabel}>
            <button type="button" className="board-chrome-strip-button" aria-label={menuLabel} data-tooltip={menuLabel}
                onClick={event => {
                    const anchor = event.currentTarget;
                    openStripMenu(anchor, typeof menuEntries === 'function' ? menuEntries(anchor) : menuEntries, menuLabel, locale, direction);
                }}><LucideGlyph nodes={headerIcons.menu} size={16} /></button>
            <button type="button" className="board-chrome-sheet" onClick={event => openSheets(event.currentTarget)}>
                <span>{sheetName}</span><LucideGlyph nodes={headerIcons.chevronDown} size={16} />
            </button>
            {shownCommands.map(id => {
                const state = commands.state(id);
                const label = commands.label(id);
                const chord = commands.shortcut(id);
                const accessibleLabel = chord ? `${label} — ${chord}` : label;
                return <button key={id} type="button" className="board-chrome-strip-button" data-header-command={id} aria-label={accessibleLabel}
                    aria-disabled={!state.enabled} disabled={!state.enabled} data-tooltip={state.enabled ? accessibleLabel : state.reason}
                    onClick={() => void commands.run(id)}><LucideGlyph nodes={headerCommandIcons[id]} size={16} /></button>;
            })}
            <div className="board-chrome-actions">
                <button type="button" ref={actionButton} className="board-chrome-strip-button" aria-label={actionsLabel}
                    aria-haspopup="dialog" aria-expanded={actionsOpen} data-tooltip={actionsLabel}
                    onClick={() => setActionsOpen(value => !value)}><LucideGlyph nodes={headerIcons.actions} size={16} /></button>
                {actionsOpen && <div ref={actions} className="board-chrome-action-popup" role="dialog" aria-label={actionsLabel}>
                    <div role="toolbar" aria-label={actionsLabel}>
                        {overflowToggles.map(toggle => <button key={toggle.id} type="button" className="board-chrome-action"
                            disabled={toggle.disabled} aria-disabled={toggle.disabled} aria-label={toggle.label} aria-pressed={toggle.pressed}
                            aria-haspopup={toggle.menu ? 'menu' : undefined} data-tooltip={toggle.disabled ? toggle.reason : toggle.tooltip ?? toggle.label}
                            onClick={() => { setActionsOpen(false); if (actionButton.current) toggle.run(actionButton.current); }}>
                            <LucideGlyph nodes={toggle.icon} size={18} />
                        </button>)}
                        {[...overflowCommands, ...actionSlots].map(id => {
                            const state = commands.state(id);
                            const label = commands.label(id);
                            const glyph = id in headerCommandIcons ? headerCommandIcons[id as typeof headerCommands[number]] : actionIcons[id];
                            return <button key={id} type="button" className="board-chrome-action" disabled={!state.enabled}
                                aria-disabled={!state.enabled} aria-label={label} data-tooltip={state.enabled ? label : state.reason}
                                onClick={() => { setActionsOpen(false); void commands.run(id); }}>
                                {glyph && <LucideGlyph nodes={glyph} size={18} />}
                            </button>;
                        })}
                    </div>
                </div>}
            </div>
            {pagedStrip && <>
                <span className="board-chrome-strip-divider" aria-hidden="true" />
                {shownToggles.map(toggle => <button key={toggle.id} type="button" className="board-chrome-strip-button" data-header-toggle={toggle.id}
                    disabled={toggle.disabled} aria-disabled={toggle.disabled} aria-label={toggle.label} aria-pressed={toggle.pressed}
                    aria-haspopup={toggle.menu ? 'menu' : undefined} data-tooltip={toggle.disabled ? toggle.reason : toggle.tooltip ?? toggle.label}
                    onClick={event => toggle.run(event.currentTarget)}><LucideGlyph nodes={toggle.icon} size={16} /></button>)}
                {pagedStrip.page}
            </>}
        </div>
    </div>;
}

function useFittingCommands(strip: RefObject<HTMLDivElement | null>, count: number): number {
    const [fit, setFit] = useState(count);
    useLayoutEffect(() => {
        const element = strip.current, column = element?.closest<HTMLElement>('.board-chrome-top');
        if (!element || !column) return;
        const measure = () => {
            const button = element.querySelector<HTMLElement>('.board-chrome-strip-button');
            if (!button || !column.clientWidth) return;
            const gap = parseFloat(getComputedStyle(element).columnGap) || 0, step = button.offsetWidth + gap;
            const others = element.scrollWidth - element.querySelectorAll('[data-header-command], [data-header-toggle]').length * step;
            if (step > 0) setFit(Math.max(0, Math.min(count, Math.floor((column.clientWidth + 8 - others) / step))));
        };
        const observer = new ResizeObserver(measure);
        observer.observe(column);
        measure();
        return () => observer.disconnect();
    }, [strip, count]);
    return fit;
}
