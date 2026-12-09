import { parentVaultPath } from './paths';
import type { TreeDropPosition } from './treeDrag';
import type { FileTreeNode } from '../types';

export interface TreeIndex {
    byPath: Map<string, FileTreeNode>;
    childrenOf: Map<string, readonly FileTreeNode[]>;
}

export function indexTree(nodes: readonly FileTreeNode[]): TreeIndex {
    const byPath = new Map<string, FileTreeNode>();
    const childrenOf = new Map<string, readonly FileTreeNode[]>([['', nodes]]);
    const walk = (list: readonly FileTreeNode[]) => {
        for (const node of list) {
            byPath.set(node.path, node);
            if (node.kind === 'directory') {
                childrenOf.set(node.path, node.children);
                walk(node.children);
            }
        }
    };
    walk(nodes);
    return { byPath, childrenOf };
}

export type TreeDropSpot = TreeDropPosition | 'root-end';

/**
 * Whether dropping `dragged` into `folder` ('' = the vault's top level) would change anything: not
 * when it is there already, nor when it is that folder or holds it.
 */
export function movesInto(dragged: FileTreeNode, folder: string): boolean {
    return dragged.path !== folder && parentVaultPath(dragged.path) !== folder && !folder.startsWith(`${dragged.path}/`);
}

/** Whether `folder` is one of the dragged folders, or lies inside one. */
function insideDragged(dragged: readonly FileTreeNode[], folder: string): boolean {
    return dragged.some(node => node.kind === 'directory'
        && (folder === node.path || folder.startsWith(`${node.path}/`)));
}

/**
 * Whether a folder takes a drop of `dragged`, outlined and with `dropEffect: 'move'`. Never when it is
 * one of the dragged folders or inside one — the WHOLE drop is refused, not narrowed to the other rows:
 * a press on a selected folder that jittered 10 px and was let go on the same row moved the rest of the
 * selection into it with no question (measured: Unit2, g.md and h.md picked → g.md and h.md in Unit2).
 * Otherwise only when some dragged row would change folder, so the outline never promises a drop that
 * does nothing. `planTreeDrop` refuses the same drops under Custom.
 */
export function canDropInto(dragged: readonly FileTreeNode[], folder: string): boolean {
    return !insideDragged(dragged, folder) && dragged.some(node => movesInto(node, folder));
}

export interface TreeDropPlan {
    parentPath: string;
    names: string[];
    /** The dragged entries that change folder; the rest only change place. */
    moving: FileTreeNode[];
}

/**
 * Where a drop of `dragged` (one row, or a selection: outermost, in drawn order) lands, as the
 * destination folder's new Custom order. The dragged names go in together, in the order they were
 * drawn, at the drop spot. `null` = no indicator, and the drop is ignored.
 */
export function planTreeDrop(
    index: TreeIndex,
    dragged: readonly FileTreeNode[],
    targetPath: string | null,
    spot: TreeDropSpot,
): TreeDropPlan | null {
    if (!dragged.length) return null;
    let parentPath: string;
    if (spot === 'root-end') parentPath = '';
    else if (targetPath === null) return null;
    else if (spot === 'into' || spot === 'first-child') parentPath = targetPath;
    else parentPath = parentVaultPath(targetPath);

    if (insideDragged(dragged, parentPath)) return null;

    const moving = dragged.filter(node => parentVaultPath(node.path) !== parentPath);
    if (spot === 'into' && !moving.length) return null;

    const children = index.childrenOf.get(parentPath) ?? [];
    const current = children.map(n => n.name);
    const draggedPaths = new Set(dragged.map(node => node.path));
    const staying = children.filter(n => !draggedPaths.has(n.path)).map(n => n.name);
    // The names that land here. A SELECTION's move never replaces (`app/useMoveEntries.tsx`): a row
    // coming in under a name a child here already has, or one an earlier row took, stays where it is,
    // so it takes no place in this list, and the child that has the name keeps its own. Matched by
    // name, it relocated that child to the drop spot (measured: W/notes.md and W/other.md dropped
    // above Z/a1.md, then "Move the other…": Z's own notes.md jumped from second to first). One row
    // dropped alone replaces on purpose, and takes the name's place.
    const landing: string[] = [];
    for (const node of dragged) {
        if (landing.includes(node.name)) continue;
        if (dragged.length > 1 && parentVaultPath(node.path) !== parentPath && staying.includes(node.name)) continue;
        landing.push(node.name);
    }
    const others = staying.filter(name => !landing.includes(name));

    let at: number;
    if (spot === 'first-child') at = 0;
    else if (spot === 'into' || spot === 'root-end') at = others.length;
    else {
        const i = others.indexOf(targetPath!.slice(parentPath ? parentPath.length + 1 : 0));
        if (i === -1) return null;
        at = spot === 'before' ? i : i + 1;
    }

    const names = [...others.slice(0, at), ...landing, ...others.slice(at)];
    if (!moving.length && names.length === current.length && names.every((name, i) => name === current[i])) return null;
    return { parentPath, names, moving };
}
