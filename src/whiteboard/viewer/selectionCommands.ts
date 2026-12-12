import { selectableAtFocus } from '../selection';
import { childrenOf } from '../model/doc';
import { planDelete } from '../commands/delete';
import { createBoardSelectionCommands, ungroupEligibility, type SelectionOrder } from '../commands/selection';
import { createBoardArrangementCommands } from '../commands/arrangement';
import { arrangeNotebook } from '../input/notebookArrange';
import type { Align, Axis } from '../geom/arrange';
import type { BoardRuntime } from '../host/runtime';
import type { NodeId, SheetId } from '../model/ids';
import type { LandingEdit } from '../input/landing';
import { yieldToHost } from '../../platform/yieldToHost';

export interface SelectionCommandDriverOptions {
    readonly runtime: BoardRuntime;
    readonly zoom: () => number;
    current(): boolean;
    canMutateView(): boolean;
    /** Selection-only work that the next press may cancel (select all). */
    registerPending(cancel: () => void): () => void;
    /** Lands a document command asked for (`selectServices` `landEdit`). */
    land(run: (edit: LandingEdit) => Promise<void>): boolean;
    error(error: unknown): void;
    keptLocked?(ids: readonly NodeId[]): void;
    cooperate?(): Promise<void>;
}

export function createSelectionCommandDriver(options: SelectionCommandDriverOptions) {
    const { runtime } = options, session = runtime.session, doc = session.doc, owner = session.owner;
    const cooperate = options.cooperate ?? yieldToHost;
    const live = () => !disposed && options.current() && runtime.session === session && session.owner === owner && session.doc === doc;
    // Asked only with no input gesture under way: a key queues behind released work (`attach.ts`), and while it lands its own
    // settling hold is the one the commands run under (`heldGestures: 1`).
    const writable = () => live() && options.canMutateView() && !session.isReadOnly && !session.isInputGestureActive;
    const controllers = new Set<AbortController>();
    let disposed = false, epoch = 0;
    // Only select all is cancelled by the next press; a document command, once asked for, lands (`land`).
    const cancel = () => { epoch++; for (const controller of controllers) controller.abort(); controllers.clear(); };
    type Work = (ids: readonly NodeId[], edit: LandingEdit, active: () => boolean, commands: {
        readonly selection: ReturnType<typeof createBoardSelectionCommands>; readonly arrangement: ReturnType<typeof createBoardArrangementCommands> }) => Promise<void>;
    // The command's targets are the selection when it was asked for; whatever happens to the selection meanwhile (a click queued
    // behind it), it acts on them, and once applied it is one undo step like a nudge. Each attempt fences its own revision.
    const schedule = (work: Work): boolean => {
        if (!writable()) return false;
        const ids = [...runtime.selection.getSnapshot().selected];
        return options.land(async edit => {
            const revision = doc.rev, active = () => edit.active() && doc.rev === revision;
            const commands = { selection: createBoardSelectionCommands({ runtime, current: edit.active, zoom: options.zoom, cooperate, heldGestures: 1 }),
                arrangement: createBoardArrangementCommands({ runtime, current: edit.active, cooperate, heldGestures: 1 }) };
            const targets = ids.filter(id => doc.nodes.has(id));
            if (!targets.length) return;
            await work(targets, edit, active, commands);
            edit.applied();
        });
    };
    const selectAll = (): boolean => {
        if (!live() || session.isGestureActive) return false;
        const snapshot = runtime.selection.getSnapshot(), revision = doc.rev, turn = epoch, controller = new AbortController();
        controllers.add(controller);
        let unregister: (() => void) | undefined;
        try { unregister = options.registerPending(() => controller.abort()); }
        catch (error) { controllers.delete(controller); options.error(error); return false; }
        const active = () => live() && !controller.signal.aborted && epoch === turn && doc.rev === revision
            && !session.isGestureActive && runtime.selection.getSnapshot() === snapshot;
        void (async () => {
            const children = doc.children.get(snapshot.focus) ?? [], ids: NodeId[] = [];
            for (let i = 0; i < children.length; i++) {
                if (!active()) return;
                const id = children[i].id;
                if (selectableAtFocus(doc, id, snapshot.focus, snapshot.sheet) === id) ids.push(id);
                if ((i & 255) === 255) { await cooperate(); if (!active()) return; }
            }
            if (active()) runtime.selection.replace(ids);
        })().catch(error => { if (active()) options.error(error); })
            .finally(() => { controllers.delete(controller); unregister?.(); });
        return true;
    };
    const removeOn = (sheet: SheetId): Work => async (ids, edit, active) => {
        const signal = edit.signal;
        const lease = await runtime.render.pinChangeGeometry(ids, signal, doc, active);
        try {
            signal.throwIfAborted();
            if (!active()) throw new DOMException('Delete target changed', 'AbortError');
            session.history.open('Delete');
            let builder: ReturnType<typeof session.begin> | undefined, open = true;
            try {
                builder = session.begin('tool', 'Delete');
                const result = planDelete(doc, builder, sheet, ids, runtime.render.changeGeometry);
                const applied = builder.commit(); builder = undefined; edit.applied();
                try { runtime.selection.reconcile(doc); } finally { applied.release(); }
                session.history.close(); open = false;
                if (result.kept.length) options.keptLocked?.(result.kept);
            } catch (error) {
                try { builder?.abort(); } finally { if (open) session.history.cancel(); }
                throw error;
            }
        } finally { lease.release(); }
    };
    const alignments: Readonly<Record<string, Align>> = { 'align.left': 'left', 'align.center': 'center', 'align.right': 'right',
        'align.top': 'top', 'align.middle': 'middle', 'align.bottom': 'bottom' };
    const orders: Readonly<Record<string, SelectionOrder>> = { 'arrange.back': 'back', 'arrange.backward': 'backward',
        'arrange.forward': 'forward', 'arrange.front': 'front' };
    const enterGroup = (): boolean => {
        if (!live() || session.isGestureActive) return false;
        const state = runtime.selection.getSnapshot();
        const group = state.selected.length === 1 ? doc.nodes.get(state.selected[0]) : undefined;
        if (!group || group.kind !== 'group') return false;
        const children = childrenOf(doc, group.id).filter(child => selectableAtFocus(doc, child.id, group.id, state.sheet) === child.id).map(child => child.id);
        if (!children.length) return false;
        runtime.selection.setScope(group.id, children);
        return true;
    };
    const owned = (id: string): boolean => id === 'delete' || id === 'group' || id === 'ungroup' || id === 'lock' || id === 'frame.toggle' || id === 'frame.remove'
        || id === 'distribute.horizontal' || id === 'distribute.vertical' || Object.hasOwn(alignments, id) || Object.hasOwn(orders, id);
    const run = (id: string): boolean => {
        if (id === 'select.all') return selectAll();
        if (id === 'edit.start') return enterGroup();
        if (id === 'escape') {
            const state = runtime.selection.getSnapshot();
            const focus = doc.nodes.get(state.focus as NodeId);
            if (focus?.kind === 'group' && state.selected.length) {
                if (selectableAtFocus(doc, focus.id, focus.parent, state.sheet) === focus.id) runtime.selection.setScope(focus.parent, [focus.id]);
                else runtime.selection.setFocus(focus.parent);
                return true;
            }
            if (!state.selected.length) return false;
            runtime.selection.clear();
            return true;
        }
        // A view that refuses edits consumes these document commands so the host's global route cannot promote them.
        if (!writable()) return owned(id) && live() && (!options.canMutateView() || session.isReadOnly);
        const count = runtime.selection.getSnapshot().selected.length;
        if (!count) return false;
        if (id === 'delete') return schedule(removeOn(runtime.selection.getSnapshot().sheet));
        if (id === 'group') {
            if (count >= 2) return schedule((ids, edit, _active, { selection }) => selection.group(ids, edit.signal).then(() => {}));
            return doc.nodes.get(runtime.selection.getSnapshot().selected[0])?.kind === 'group'
                ? schedule((ids, edit, _active, { selection }) => selection.ungroup(ids, edit.signal).then(() => {})) : false;
        }
        if (id === 'ungroup') {
            const state = runtime.selection.getSnapshot(), reason = ungroupEligibility(doc, state.selected, state).reason;
            if (reason === 'not-groups' || reason === 'no-selection') return false;
            return schedule((ids, edit, _active, { selection }) => selection.ungroup(ids, edit.signal).then(() => {}));
        }
        if (id === 'lock') return schedule((ids, edit, _active, { selection }) => selection.toggleLocked(ids, edit.signal));
        if (id === 'frame.toggle') return schedule((ids, edit, _active, { selection }) => {
            const allFrames = ids.every(value => doc.nodes.get(value)?.kind === 'frame');
            return allFrames ? selection.removeFrames(ids, edit.signal).then(() => {}) : selection.frameSelection(ids, '', edit.signal).then(() => {});
        });
        if (id === 'frame.remove') {
            const ids = runtime.selection.getSnapshot().selected;
            if (!ids.every(value => doc.nodes.get(value)?.kind === 'frame')) return false;
            return schedule((target, edit, _active, { selection }) => selection.removeFrames(target, edit.signal).then(() => {}));
        }
        if (Object.hasOwn(orders, id)) return schedule((ids, edit, _active, { selection }) => selection.reorderSelection(ids, orders[id], edit.signal));
        if (Object.hasOwn(alignments, id)) return count < 2 ? false : schedule((ids, edit, active, { arrangement }) => doc.kind === 'notebook'
            ? arrangeNotebook({ runtime, ids, action: { kind: 'align', mode: alignments[id] }, signal: edit.signal, current: active, cooperate, heldGestures: 1 })
            : arrangement.align(ids, alignments[id], edit.signal));
        if (id === 'distribute.horizontal' || id === 'distribute.vertical') {
            const axis: Axis = id.endsWith('horizontal') ? 'horizontal' : 'vertical';
            return count < 3 ? false : schedule((ids, edit, active, { arrangement }) => doc.kind === 'notebook'
                ? arrangeNotebook({ runtime, ids, action: { kind: 'distribute', axis }, signal: edit.signal, current: active, cooperate, heldGestures: 1 })
                : arrangement.distribute(ids, axis, edit.signal));
        }
        return false;
    };
    return { run, cancel, dispose() { if (!disposed) { disposed = true; cancel(); } } };
}
