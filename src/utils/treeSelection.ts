/**
 * Which rows of the file tree are selected — the ⌘/Ctrl-click and Shift-click selection that a drag,
 * the trash button, Delete and the row menu act on together.
 *
 * An external store, like the active-file and expanded-folder stores, for the same reason: `FileExplorer`
 * and `TreeNode` are memoized, and a selection threaded through as a prop would re-render every visible
 * row on each click. A row subscribes to its OWN state ({@link rowSelection}), a three-way string, so a
 * click wakes only the rows whose state changes: adding a third row wakes one, going from one to two
 * wakes both (their buttons start acting on the selection).
 *
 * The selection holds only rows the person can see. `FileExplorer` prunes it to the drawn rows whenever
 * they change, so collapsing a folder deselects what it hides, and a rename, move or trash takes the old
 * path out — Delete never reaches something scrolled into a closed folder.
 */

import type { FileTreeNode } from '../types';

export type RowSelection = 'none' | 'one' | 'many';

/**
 * What an action on a row of a selection takes. `rows` is every highlighted row, in drawn order: a
 * look is set on each, and the menu counts them. `outermost` drops a row whose folder is also
 * selected: a move or trash of the folder takes it along, and moving it too would move it twice.
 */
export interface SelectedEntries {
    rows: FileTreeNode[];
    outermost: FileTreeNode[];
}

const EMPTY: ReadonlySet<string> = new Set();
let selected: ReadonlySet<string> = EMPTY;
let anchor: string | null = null;
const rowListeners = new Map<string, Set<() => void>>();

const stateOf = (set: ReadonlySet<string>, path: string): RowSelection =>
    !set.has(path) ? 'none' : set.size > 1 ? 'many' : 'one';

export function getTreeSelection(): ReadonlySet<string> {
    return selected;
}

/** Where a Shift-click or Shift+arrow measures its range from; null when nothing is selected. */
export function getSelectionAnchor(): string | null {
    return anchor;
}

export function rowSelection(path: string): RowSelection {
    return stateOf(selected, path);
}

export function subscribeRowSelection(path: string, listener: () => void): () => void {
    let set = rowListeners.get(path);
    if (!set) rowListeners.set(path, (set = new Set()));
    set.add(listener);
    return () => {
        set.delete(listener);
        if (!set.size) rowListeners.delete(path);
    };
}

export function setTreeSelection(paths: Iterable<string>, nextAnchor: string | null): void {
    const next: ReadonlySet<string> = new Set(paths);
    const nextAnchorOrNull = next.size ? nextAnchor : null;
    if (next.size === selected.size && [...next].every(p => selected.has(p)) && nextAnchorOrNull === anchor) return;
    const woken = new Set<() => void>();
    for (const path of new Set([...selected, ...next])) {
        if (stateOf(selected, path) === stateOf(next, path)) continue;
        const rows = rowListeners.get(path);
        if (rows) for (const row of rows) woken.add(row);
    }
    selected = next.size ? next : EMPTY;
    anchor = nextAnchorOrNull;
    for (const row of woken) row();
}

export function clearTreeSelection(): void {
    setTreeSelection(EMPTY, null);
}

/** Drops every selected path `keep` refuses; the anchor goes too when it is dropped. */
export function pruneTreeSelection(keep: (path: string) => boolean): void {
    if ([...selected].every(keep)) return;
    const kept = [...selected].filter(keep);
    setTreeSelection(kept, anchor !== null && keep(anchor) ? anchor : null);
}

/** ⌘ on macOS, Ctrl elsewhere — Ctrl-click on a Mac is the right-click, and raises the menu instead. */
const MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
export function isToggleModifier(e: { metaKey: boolean; ctrlKey: boolean }): boolean {
    return MAC ? e.metaKey : e.ctrlKey;
}

/** Move to Trash from the tree: Delete, or ⌘⌫ on a Mac (its keyboards have no Delete key; Finder's). */
export function isTrashShortcut(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }): boolean {
    if (e.altKey || e.shiftKey) return false;
    if (e.key === 'Delete') return !e.metaKey && !e.ctrlKey;
    return MAC && e.key === 'Backspace' && e.metaKey && !e.ctrlKey;
}
export const TRASH_SHORTCUT = MAC ? '⌘⌫' : 'Delete';

/**
 * The selection a ⌘/Ctrl-click on `target` leaves. Starting from nothing, the open file's row joins it
 * when it is on screen, because it is the row already highlighted: "click A, ⌘-click B" selects both,
 * as in Finder, VS Code and Obsidian, and what is highlighted is always what an action will take.
 */
export function toggledSelection(
    current: ReadonlySet<string>, target: string, visible: readonly string[], active: string | null,
): Set<string> {
    const next = new Set(current);
    if (!next.size && active !== null && active !== target && visible.includes(active)) next.add(active);
    if (next.has(target)) next.delete(target); else next.add(target);
    return next;
}

/** The visible rows from `from` to `to`, both included, in the order they are drawn. */
export function rowRange(visible: readonly string[], from: string, to: string): string[] {
    const a = visible.indexOf(from), b = visible.indexOf(to);
    if (b < 0) return [];
    if (a < 0) return [to];
    return visible.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/**
 * The selected paths an action takes, outermost first: a path whose folder is also selected goes with
 * that folder (moving `Unit1` and `Unit1/x.md` is moving `Unit1`), in the order the rows are drawn.
 */
export function outermostPaths(paths: Iterable<string>, visible: readonly string[]): string[] {
    const set = new Set(paths);
    const order = new Map(visible.map((path, i) => [path, i]));
    return [...set]
        .filter(path => {
            for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
                if (set.has(path.slice(0, slash))) return false;
            }
            return true;
        })
        .sort((a, b) => (order.get(a) ?? Infinity) - (order.get(b) ?? Infinity));
}
