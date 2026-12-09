import type React from 'react';
import { useCallback } from 'react';
import type { FileSystemContextValue, FileTreeNode } from '../types';
import { canDropInto, movesInto } from '../utils/treeReorder';
import { EntryNames } from './entryNames';
import type { Ask, Tell } from './useAppDialogs';

export interface UseMoveEntriesDeps {
  trashInFlightRef: React.RefObject<boolean>;
  ask: Ask;
  tell: Tell;
  announce: (message: string) => void;
  holdStatus: (message: string) => void;
  setSaveStatus: React.Dispatch<React.SetStateAction<string>>;
  getVaultActivation: FileSystemContextValue['getVaultActivation'];
  nameTaken: FileSystemContextValue['nameTaken'];
  handleMoveFile: (sourceNode: FileTreeNode, targetDirHandle: FileSystemDirectoryHandle, targetPath?: string) => Promise<boolean>;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/**
 * Moving a tree SELECTION into a folder: each entry through `handleMoveFile`, one at a time, so every
 * open tab, style, expanded folder and index record follows it exactly as it follows a single drag.
 */
export function useMoveEntries(deps: UseMoveEntriesDeps) {
  const {
    trashInFlightRef, ask, tell, announce, holdStatus, setSaveStatus, getVaultActivation, nameTaken,
    handleMoveFile,
  } = deps;

  /**
   * Resolves to how many entries moved. `nodes` is outermost only, in drawn order.
   *
   * Unlike a one-row drag, a selection's move NEVER replaces anything. `moveFile` overwrites a taken name
   * on purpose — one row dropped on a folder names its destination — but nobody dragging five rows has
   * checked five names against the folder, and two selected `notes.md` from different folders would
   * have the second silently replace the first. So a taken name stays where it is, after a question
   * that names it, and the name is checked again right before each copy, since that question can sit
   * open while something lands there.
   *
   * Held on `trashInFlightRef`, the app's one-long-tree-operation-at-a-time gate (trash, put-back from
   * the Trash, and this): a second drop or a Delete mid-way is refused instead of copying the same
   * entries twice (measured on a single trash: two concurrent copies, one abandoned half-written).
   */
  const handleMoveEntries = useCallback(async (
    nodes: readonly FileTreeNode[], targetDirHandle: FileSystemDirectoryHandle, targetPath: string,
  ): Promise<number> => {
    // A backstop: the tree refuses such a drop before it lands (`canDropInto`), whole — a target inside
    // a dragged folder is no drop at all, not a drop of the other rows.
    if (!canDropInto(nodes, targetPath)) return 0;
    if (trashInFlightRef.current) {
      announce('Still moving the last items. Try again when they are done.');
      return 0;
    }
    trashInFlightRef.current = true;
    try {
      const activation = getVaultActivation();
      const candidates = nodes.filter(node => movesInto(node, targetPath));
      const free: FileTreeNode[] = [];
      const blocked: FileTreeNode[] = [];
      // Case-folded: on a Mac or Windows disk `Notes.md` and `notes.md` are one name.
      const claimed = new Set<string>();
      for (const node of candidates) {
        const key = node.name.toLowerCase();
        if (claimed.has(key) || await nameTaken(targetDirHandle, node.name)) blocked.push(node);
        else { claimed.add(key); free.push(node); }
      }
      if (getVaultActivation() !== activation) return 0;

      const where = targetPath ? <strong>{targetPath.slice(targetPath.lastIndexOf('/') + 1)}</strong> : 'the top of the vault';
      const clash = (
        <>
          Moving <EntryNames nodes={blocked} /> into {where} would replace something there with the same
          name, so {plural(blocked.length, 'it stays where it is', 'they stay where they are')}.
        </>
      );
      if (blocked.length && !free.length) {
        await tell({ title: 'Nothing was moved', confirmLabel: 'OK', body: <>{clash} Rename {plural(blocked.length, 'it', 'them')} first to move {plural(blocked.length, 'it', 'them')} there.</> });
        return 0;
      }
      if (blocked.length && !await ask({
        title: plural(blocked.length, 'A name is already taken', 'Some names are already taken'),
        confirmLabel: `Move the other ${free.length}`,
        body: clash,
      })) return 0;

      holdStatus(`Moving ${free.length} ${plural(free.length, 'item', 'items')}…`);
      let moved = 0;
      const stayed: FileTreeNode[] = [];
      try {
        for (const node of free) {
          // A vault switch mid-way ends the pass: the rest belong to a vault no longer open.
          if (getVaultActivation() !== activation) return moved;
          if (await nameTaken(targetDirHandle, node.name)) {
            console.warn('Not moved: the name was taken in the destination meanwhile:', node.path);
            stayed.push(node);
            continue;
          }
          if (await handleMoveFile(node, targetDirHandle, targetPath)) moved++;
          else stayed.push(node);
        }
      } finally {
        setSaveStatus('');
      }
      if (stayed.length) {
        await tell({
          title: moved ? `${stayed.length} of ${free.length} items were not moved` : 'Nothing was moved',
          confirmLabel: 'OK',
          body: (
            <>
              <EntryNames nodes={stayed} /> {plural(stayed.length, 'is still where it was', 'are still where they were')},
              and nothing was left half-done. A name there may have been taken meanwhile, or something
              inside may be in use; the details are in the browser console.
            </>
          ),
        });
      }
      return moved;
    } finally {
      trashInFlightRef.current = false;
    }
  }, [trashInFlightRef, ask, tell, announce, holdStatus, setSaveStatus, getVaultActivation, nameTaken, handleMoveFile]);

  return { handleMoveEntries };
}
