import React, { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { BookOpen, ChevronRight, ChevronDown, FileText, FolderIcon, FilePlus, FolderPlus, Trash2, Edit2, PenTool, Notebook } from './icons';
import { isCanvasFile, isEpubFile, isNativeDrawingFile, isNotebookFile, isPdfFile, noteDisplayName } from '../utils/fileTypes';
import { requestConversionRestore } from '../utils/conversionRestore';
import { boardRowOrigin, makeEditableCopyOf, type BoardRowOrigin } from '../utils/oldBoards';
import {
    clearCreateRequest, getCreateKindFor, nameForKind, placeholderFor, requestCreate,
    subscribeCreateRequest, type CreateKind,
} from '../utils/createRequest';
import {
    getTreeDropPosition, isTreeReorderMode, peekDraggedNodes, setDraggedNodes, setTreeDropTarget,
    subscribeTreeDropTarget, takeDraggedNodes,
} from '../utils/treeDrag';
import { rowSelection, subscribeRowSelection, TRASH_SHORTCUT, type SelectedEntries } from '../utils/treeSelection';
import { canDropInto } from '../utils/treeReorder';
import { isTabDrag } from '../utils/tabDrag';
import { getContextMenu, openContextMenu } from '../utils/contextMenu';
import { isActiveFilePath, subscribeActiveFile } from '../utils/activeFile';
import { isExpanded, subscribeExpanded } from '../utils/expandedPaths';
import LucideGlyph from './LucideGlyph';
import { getEntryStyle, getEntryStyles, subscribeEntryStyles } from '../utils/entryStyleStore';
import { entryColorVar, type EntryStylePart, type IconNode } from '../utils/entryStyle';
import type { ContextMenuEntry } from '../utils/contextMenu';
import type { FileTreeNode } from '../types';

interface TreeNodeProps {
    node: FileTreeNode;
    onFileClick: (node: FileTreeNode) => void;
    onCreateFile: (handle: FileSystemDirectoryHandle, name: string, path: string) => void | Promise<void>;
    onCreateFolder: (handle: FileSystemDirectoryHandle, name: string) => void | Promise<void>;
    onTrash: (node: FileTreeNode) => void;
    onTrashEntries: (nodes: readonly FileTreeNode[]) => void;
    /** True when the click was a selection gesture (⌘/Ctrl or Shift), which the row must not also act on. */
    onRowClick: (node: FileTreeNode, e: React.MouseEvent) => boolean;
    /** The selection to act on when this row is part of one of two or more rows, else null. */
    selectionFor: (node: FileTreeNode) => SelectedEntries | null;
    onOpenAsVault: (node: FileTreeNode) => void | Promise<void>;
    onStyleEntry: (paths: string | readonly string[], icon: string | undefined, color: string | undefined, nodes?: IconNode[], part?: EntryStylePart) => void;
    onToggleExpand: (path: string) => void;
    onMoveFile: (sourceNode: FileTreeNode, targetDirHandle: FileSystemDirectoryHandle, targetPath?: string) => Promise<boolean>;
    onMoveEntries: (nodes: readonly FileTreeNode[], targetDirHandle: FileSystemDirectoryHandle, targetPath: string) => Promise<number>;
    onRenameFile: (node: FileTreeNode, newName: string) => unknown;
    onImportFiles: (files: FileList | File[], targetDir: FileSystemDirectoryHandle) => Promise<string[]>;
    depth?: number;
    createRow?: boolean;
}


/**
 * A drag of several rows shows how many are going, as Finder's stack does: the browser's own image is
 * the one row the pointer pressed, which reads as moving just that row. Kept in the document only for
 * the snapshot `setDragImage` takes as `dragstart` returns.
 */
function dragCountImage(count: number): HTMLElement {
    const badge = document.createElement('div');
    badge.className = 'tree-drag-count';
    badge.textContent = `${count} items`;
    document.body.appendChild(badge);
    requestAnimationFrame(() => badge.remove());
    return badge;
}

function TreeNode({ node, onFileClick, onCreateFile, onCreateFolder, onTrash, onTrashEntries, onRowClick, selectionFor, onOpenAsVault, onStyleEntry, onToggleExpand, onMoveFile, onMoveEntries, onRenameFile, onImportFiles, depth = 0, createRow = false }: TreeNodeProps) {
    const style = useSyncExternalStore(
        subscribeEntryStyles,
        useCallback(() => getEntryStyle(node.path), [node.path]),
    );
    const customIconNodes = style?.icon ? getEntryStyles().icons[style.icon] : undefined;
    const isActive = useSyncExternalStore(
        subscribeActiveFile,
        useCallback(() => node.kind === 'file' && isActiveFilePath(node.path), [node.kind, node.path]),
    );
    const selection = useSyncExternalStore(
        useCallback(listener => subscribeRowSelection(node.path, listener), [node.path]),
        useCallback(() => rowSelection(node.path), [node.path]),
    );
    const dropPosition = useSyncExternalStore(
        subscribeTreeDropTarget,
        useCallback(() => getTreeDropPosition(node.path), [node.path]),
    );
    const paddingLeft = 12 + depth * 20;
    const rowStyle = { paddingLeft, ['--tree-indent' as string]: `${paddingLeft}px` };
    const dropClass = dropPosition === 'before' ? ' drop-before'
        : dropPosition === 'after' ? ' drop-after'
            : dropPosition === 'first-child' ? ' drop-first-child' : '';
    const expanded = useSyncExternalStore(
        useCallback(listener => subscribeExpanded(node.path, listener), [node.path]),
        useCallback(() => isExpanded(node.path), [node.path]),
    );
    const [dragOver, setDragOver] = useState(false);
    const [isRenaming, setIsRenaming] = useState(false);
    const [renameValue, setRenameValue] = useState(node.name);
    const renameInputRef = useRef<HTMLInputElement | null>(null);

    const [marked, setMarked] = useState(false);

    const creating = useSyncExternalStore(
        subscribeCreateRequest,
        useCallback(() => getCreateKindFor(node.path), [node.path]),
    );
    const createInputRef = useRef<HTMLInputElement | null>(null);

    useEffect(() => {
        if (creating) createInputRef.current?.focus();
    }, [creating]);

    useEffect(() => {
        if (creating && !expanded) onToggleExpand(node.path);
    }, [creating, expanded, node.path, onToggleExpand]);

    useEffect(() => {
        if (isRenaming && renameInputRef.current) {
            renameInputRef.current.focus();
            if (node.kind === 'file') {
                const lastDotIdx = node.name.lastIndexOf('.');
                if (lastDotIdx > 0) {
                    renameInputRef.current.setSelectionRange(0, lastDotIdx);
                } else {
                    renameInputRef.current.select();
                }
            } else {
                renameInputRef.current.select();
            }
        }
    }, [isRenaming, node.kind, node.name]);

    const handleRenameSubmit = async () => {
        const newName = renameValue.trim();
        if (newName && newName !== node.name) {
            await onRenameFile(node, newName);
        } else {
            setRenameValue(node.name);
        }
        setIsRenaming(false);
    };

    const handleRenameKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') {
            handleRenameSubmit();
        } else if (e.key === 'Escape') {
            e.preventDefault();
            setRenameValue(node.name);
            setIsRenaming(false);
        }
    };

    const handleRenameBlur = () => {
        handleRenameSubmit();
    };

    const startCreate = (kind: CreateKind) => requestCreate(node.path, kind);

    const handleCreateKeyDown = async (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.key === 'Enter') {
            const name = (e.target as HTMLInputElement).value.trim();
            const kind = creating;
            clearCreateRequest();
            if (!name) return;
            if (node.kind !== 'directory') return;
            if (kind === 'folder') await onCreateFolder(node.handle, name);
            else await onCreateFile(node.handle, nameForKind(kind, name), node.path);
        } else if (e.key === 'Escape') {
            e.preventDefault();
            clearCreateRequest();
        }
    };

    const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
        if (isRenaming) return;
        e.preventDefault();
        e.stopPropagation();
        const row = e.currentTarget;

        const rename: ContextMenuEntry = {
            kind: 'command',
            id: 'rename',
            label: 'Rename',
            run: () => setIsRenaming(true),
        };
        const trash: ContextMenuEntry[] = [
            { kind: 'separator', id: 'sep-trash' },
            { kind: 'command', id: 'trash', label: 'Move to Trash', shortcut: TRASH_SHORTCUT, danger: true, run: () => onTrash(node) },
        ];

        const styleRow: ContextMenuEntry = {
            kind: 'entry-style', id: 'entry-style', label: 'Choose icon / colour',
            icon: style?.icon,
            color: style?.color,
            pick: (icon, color, nodes) =>
                onStyleEntry(node.path, icon, color, nodes as IconNode[] | undefined),
        };

        const editableCopy: ContextMenuEntry[] = [{ kind: 'command', id: 'make-editable-copy', label: 'Make an editable copy',
            run: () => makeEditableCopyOf(node) }];
        const fileEntries = (origin: BoardRowOrigin): ContextMenuEntry[] => [rename, ...(origin === 'old' ? editableCopy : []),
            ...(origin === 'converted' || isPdfFile(node.name)
                ? [{ kind: 'command' as const, id: 'restore-before-conversion', label: 'Restore the copy from before conversion', run: () => requestConversionRestore(node) }]
                : []), { kind: 'separator', id: 'sep-style' }, styleRow, ...trash];
        const entries: ContextMenuEntry[] = node.kind === 'file'
            ? fileEntries('other')
            : [
                { kind: 'command', id: 'new-note', label: 'New note', run: () => startCreate('file') },
                { kind: 'command', id: 'new-folder', label: 'New folder', run: () => startCreate('folder') },
                {
                    kind: 'command', id: 'open-as-vault', label: 'Open as Vault',
                    run: () => { void onOpenAsVault(node); },
                },
                { kind: 'separator', id: 'sep-style' },
                styleRow,
                { kind: 'separator', id: 'sep-rename' },
                rename,
                ...trash,
            ];

        const x = e.clientX, y = e.clientY;
        const raise = (menu: ContextMenuEntry[], label = node.kind === 'file' ? 'File actions' : 'Folder actions') => {
            openContextMenu({
                x,
                y,
                entries: menu,
                label,
                opener: row,
                onClose: () => setMarked(false),
            });
            setMarked(true);
        };
        // A row of a selection speaks for the selection; what only makes sense for one entry (rename,
        // new note, open as vault) is not offered, as in Finder. An unselected row's menu is its own.
        const selected = selectionFor(node);
        if (selected) {
            // The header and a look count every highlighted row: a folder and a note inside it are two
            // rows to colour. Trash takes the outermost (the folder carries the note), so its row names
            // no number — "Move 1 item to Trash" under "2 items selected" contradicts itself — and its
            // question names each entry it moves.
            const paths = selected.rows.map(entry => entry.path);
            const looks = paths.map(path => getEntryStyle(path));
            const agree = (half: 'icon' | 'color') => looks.every(look => look?.[half] === looks[0]?.[half]);
            const count = selected.rows.length;
            raise([
                { kind: 'label', id: 'selection', label: `${count} ${count === 1 ? 'item' : 'items'} selected` },
                { kind: 'separator', id: 'sep-selection' },
                {
                    ...styleRow,
                    icon: agree('icon') ? looks[0]?.icon : undefined,
                    color: agree('color') ? looks[0]?.color : undefined,
                    mixed: { icon: !agree('icon'), color: !agree('color') },
                    pick: (icon, color, nodes, part) => onStyleEntry(paths, icon, color, nodes as IconNode[] | undefined, part),
                },
                { kind: 'separator', id: 'sep-trash' },
                {
                    kind: 'command', id: 'trash', label: 'Move to Trash',
                    shortcut: TRASH_SHORTCUT, danger: true, run: () => onTrashEntries(selected.outermost),
                },
            ], 'Selection actions');
        } else if (node.kind === 'file' && isCanvasFile(node.name) && !isNativeDrawingFile(node.name)) {
            const shown = getContextMenu();
            void boardRowOrigin(node).then(origin => { if (getContextMenu() === shown) raise(fileEntries(origin)); });
        } else raise(entries);
    };

    const handleDragStart = (e: React.DragEvent<HTMLDivElement>) => {
        e.stopPropagation();
        // Dragging a selected row carries the whole selection; any other row goes alone.
        const dragged = selectionFor(node)?.outermost ?? [node];
        e.dataTransfer.setData('text/plain', dragged.map(entry => entry.path).join('\n'));
        e.dataTransfer.effectAllowed = 'move';
        if (dragged.length > 1) e.dataTransfer.setDragImage(dragCountImage(dragged.length), -10, -10);
        setDraggedNodes(dragged);
    };

    const reorderOwnsDrag = () => isTreeReorderMode() && peekDraggedNodes().length > 0;

    const handleDragOver = (e: React.DragEvent<HTMLDivElement>) => {
        if (node.kind !== 'directory') return;
        if (reorderOwnsDrag()) return;
        if (isTabDrag(e.dataTransfer)) return;
        e.preventDefault();
        e.stopPropagation();
        const dragged = peekDraggedNodes();
        if (dragged.length && !canDropInto(dragged, node.path)) {
            e.dataTransfer.dropEffect = 'none';
            setDragOver(false);
            return;
        }
        e.dataTransfer.dropEffect = Array.from(e.dataTransfer.types).includes('Files') ? 'copy' : 'move';
        setDragOver(true);
    };

    const handleDragLeave = (e: React.DragEvent<HTMLDivElement>) => {
        if (reorderOwnsDrag()) return;
        e.stopPropagation();
        setDragOver(false);
    };

    const handleDrop = async (e: React.DragEvent<HTMLDivElement>) => {
        if (reorderOwnsDrag()) return;
        e.preventDefault();
        e.stopPropagation();
        setDragOver(false);

        if (node.kind === 'directory' && e.dataTransfer.files?.length) {
            await onImportFiles(e.dataTransfer.files, node.handle);
            if (!expanded) onToggleExpand(node.path);
            return;
        }

        // The same rule as the outline: a drop that does nothing, or that lands in a dragged folder,
        // is no drop at all.
        const dragged = takeDraggedNodes();
        if (node.kind !== 'directory' || !dragged.length || !canDropInto(dragged, node.path)) return;
        if (dragged.length > 1) await onMoveEntries(dragged, node.handle, node.path);
        else await onMoveFile(dragged[0], node.handle, node.path);
    };

    const handleDragEnd = () => {
        setDraggedNodes([]);
        setTreeDropTarget(null);
    };

    const selectedClass = selection === 'none' ? '' : ' is-selected';
    // On a row that is part of a selection, the trash button takes the selection, as a drag of the row
    // and its menu do; Rename and the folder's New buttons stay about the row itself.
    const inSelection = selection === 'many';
    const trashLabel = inSelection ? 'Move selected items to Trash' : 'Move to Trash';
    const trashRow = (e: React.MouseEvent) => {
        e.stopPropagation();
        const selected = inSelection ? selectionFor(node) : null;
        if (selected) onTrashEntries(selected.outermost);
        else onTrash(node);
    };

    if (createRow) {
        return creating && node.kind === 'directory' ? (
            <div className="tree-item tree-inline-input" style={{ paddingLeft: 12 + (depth + 1) * 20 }}>
                <input ref={createInputRef} className="inline-rename-input" type="text"
                    placeholder={placeholderFor(creating)} onKeyDown={handleCreateKeyDown}
                    onBlur={() => clearCreateRequest()} onClick={e => e.stopPropagation()} />
            </div>
        ) : null;
    }

    if (node.kind === 'file') {
        return (
            <div
                className={`tree-item tree-file${isActive ? ' is-active' : ''}${selectedClass}${marked ? ' is-context-target' : ''}${dropClass}`}
                role="treeitem" aria-level={depth + 1} aria-selected={selection !== 'none'}
                aria-current={isActive || undefined} tabIndex={-1}
                data-path={node.path}
                style={rowStyle}
                onClick={e => { if (!isRenaming && !onRowClick(node, e)) onFileClick(node); }}
                onContextMenu={handleContextMenu}
                draggable={!isRenaming}
                onDragStart={!isRenaming ? handleDragStart : undefined}
                onDragEnd={!isRenaming ? handleDragEnd : undefined}
            >
                <span
                    className="tree-item-icon file-icon"
                    style={style?.color ? { ['--entry-color' as string]: entryColorVar(style.color) } : undefined}
                >
                    {style?.icon && customIconNodes ? <LucideGlyph nodes={customIconNodes} size={14} />
                        : isEpubFile(node.name) ? <BookOpen size={14} />
                            : isNotebookFile(node.name) ? <Notebook size={14} />
                            : isCanvasFile(node.name) ? <PenTool size={14} />
                                : <FileText size={14} />}
                </span>
                {isRenaming ? (
                    <div className="tree-inline-input" style={{ flex: 1, paddingRight: 0 }}>
                        <input
                            ref={renameInputRef}
                            className="inline-rename-input"
                            type="text"
                            // `renameValue` reaches FileSystemContext.renameFile
                            // VERBATIM, and that is one of the documented
                            // freeEntryName exceptions: it overwrites. So the box
                            // shows the real name, extension and all — a display
                            // name here would rename "A.md" to an extensionless
                            // "A" and removeEntry the original. The extension is
                            // already hidden presentationally: the effect above
                            // pre-selects everything before the last dot.
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onKeyDown={handleRenameKeyDown}
                            onBlur={handleRenameBlur}
                            onClick={(e) => e.stopPropagation()}
                        />
                    </div>
                ) : (
                    <span
                        className="tree-item-label"
                        data-tooltip={node.path}
                    >{noteDisplayName(node.name)}</span>
                )}
                {!isRenaming && (
                    <span className="tree-item-actions">
                        <button
                            className="tree-action-btn"
                            data-tooltip="Rename"
                            aria-label="Rename"
                            onClick={(e) => { e.stopPropagation(); setIsRenaming(true); }}
                        >
                            <Edit2 size={13} />
                        </button>
                        <button
                            className="tree-action-btn trash-btn"
                            data-tooltip={trashLabel}
                            aria-label={trashLabel}
                            onClick={trashRow}
                        >
                            <Trash2 size={13} />
                        </button>
                    </span>
                )}
            </div>
        );
    }

    return (
        <div
                className={`tree-item tree-folder${dragOver || dropPosition === 'into' ? ' drag-over' : ''}${selectedClass}${marked ? ' is-context-target' : ''}${dropClass}`}
                role="treeitem" aria-level={depth + 1} aria-expanded={expanded} aria-selected={selection !== 'none'} tabIndex={-1}
                data-path={node.path}
                style={rowStyle}
                onClick={e => { if (!isRenaming && !onRowClick(node, e)) onToggleExpand(node.path); }}
                onContextMenu={handleContextMenu}
                draggable={!isRenaming}
                onDragStart={!isRenaming ? handleDragStart : undefined}
                onDragEnd={!isRenaming ? handleDragEnd : undefined}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
            >
                {/* A disclosure control, not part of the row's drag handle or its selection: a click only
                    folds, whatever the modifiers, and FileExplorer refuses a drag that starts here. */}
                <span
                    className="tree-item-chevron"
                    aria-hidden="true"
                    onClick={e => { e.stopPropagation(); if (!isRenaming) onToggleExpand(node.path); }}
                >
                    {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
                </span>
                <span
                    className="tree-item-icon folder-icon"
                    style={style?.color
                        ? { ['--entry-color' as string]: entryColorVar(style.color) }
                        : undefined}
                >
                    {style?.icon && customIconNodes
                        ? <LucideGlyph nodes={customIconNodes} size={14} />
                        : <FolderIcon size={14} />}
                </span>
                {isRenaming ? (
                    <div className="tree-inline-input" style={{ flex: 1, paddingRight: 0 }}>
                        <input
                            ref={renameInputRef}
                            className="inline-rename-input"
                            type="text"
                            value={renameValue}
                            onChange={(e) => setRenameValue(e.target.value)}
                            onKeyDown={handleRenameKeyDown}
                            onBlur={handleRenameBlur}
                            onClick={(e) => e.stopPropagation()}
                        />
                    </div>
                ) : (
                    <span className="tree-item-label">{node.name}</span>
                )}
                {!isRenaming && (
                    <span className="tree-item-actions">
                        <button
                            className="tree-action-btn"
                            data-tooltip="Rename folder"
                            aria-label="Rename folder"
                            onClick={(e) => { e.stopPropagation(); setIsRenaming(true); }}
                        >
                            <Edit2 size={13} />
                        </button>
                        <button
                            className="tree-action-btn"
                            data-tooltip="New file"
                            aria-label="New file"
                            onClick={(e) => { e.stopPropagation(); startCreate('file'); }}
                        >
                            <FilePlus size={14} />
                        </button>
                        <button
                            className="tree-action-btn"
                            data-tooltip="New folder"
                            aria-label="New folder"
                            onClick={(e) => { e.stopPropagation(); startCreate('folder'); }}
                        >
                            <FolderPlus size={14} />
                        </button>
                        <button
                            className="tree-action-btn trash-btn"
                            data-tooltip={trashLabel}
                            aria-label={trashLabel}
                            onClick={trashRow}
                        >
                            <Trash2 size={13} />
                        </button>
                    </span>
                )}
        </div>
    );
}

const MemoTreeNode = React.memo(TreeNode);
export default MemoTreeNode;
