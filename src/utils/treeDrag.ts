import type { FileTreeNode } from '../types';

// What a tree drag carries: one row, or every selected row when the drag began on one of them
// (`treeSelection.ts`). Outermost first, in drawn order. Empty when no tree drag is in flight.
const NONE: readonly FileTreeNode[] = Object.freeze([]);
let draggedNodes: readonly FileTreeNode[] = NONE;

export function setDraggedNodes(nodes: readonly FileTreeNode[]): void {
    draggedNodes = nodes.length ? nodes : NONE;
}

export function takeDraggedNodes(): readonly FileTreeNode[] {
    const nodes = draggedNodes;
    draggedNodes = NONE;
    return nodes;
}

export function peekDraggedNodes(): readonly FileTreeNode[] {
    return draggedNodes;
}

let reorderMode = false;

export function setTreeReorderMode(on: boolean): void {
    reorderMode = on;
}

export function isTreeReorderMode(): boolean {
    return reorderMode;
}

export type TreeDropPosition = 'before' | 'after' | 'first-child' | 'into';

export interface TreeDropTarget {
    path: string;
    position: TreeDropPosition;
}

let dropTarget: TreeDropTarget | null = null;
const dropListeners = new Set<() => void>();

export function setTreeDropTarget(next: TreeDropTarget | null): void {
    if (next === dropTarget) return;
    if (next && dropTarget && next.path === dropTarget.path && next.position === dropTarget.position) return;
    dropTarget = next;
    for (const listener of dropListeners) listener();
}

export function subscribeTreeDropTarget(listener: () => void): () => void {
    dropListeners.add(listener);
    return () => { dropListeners.delete(listener); };
}

export function getTreeDropPosition(path: string): TreeDropPosition | null {
    return dropTarget?.path === path ? dropTarget.position : null;
}
