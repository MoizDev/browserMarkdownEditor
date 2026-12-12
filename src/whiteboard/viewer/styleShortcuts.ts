import { isLocked } from '../change/commands';
import type { Op } from '../change/ops';
import { BoardStyleCommands } from '../chrome/styleCommands';
import { figureLabelGrowY } from '../text/edit/growth';
import type { BoardRuntime } from '../host/runtime';
import type { NodeId } from '../model/ids';
import type { InputToken } from '../input/tool';
import type { LandingEdit } from '../input/landing';
import type { Fill } from '../model/styles';
import { yieldToHost } from '../../platform/yieldToHost';

export interface StyleShortcutOptions {
    readonly runtime: BoardRuntime;
    readonly inputToken: InputToken;
    hit(point: Readonly<{ x: number; y: number }>, signal: AbortSignal): Promise<NodeId | null>;
    current(): boolean;
    canMutateView(): boolean;
    /** Lands a style change asked for (`selectServices` `landEdit`). */
    land(run: (edit: LandingEdit) => Promise<void>): boolean;
    error(error: unknown): void;
    toggleWhiteboardTheme?(): void;
    cooperate?(): Promise<void>;
}

export function createStyleShortcuts(options: StyleShortcutOptions) {
    const { runtime } = options, session = runtime.session, doc = session.doc, owner = session.owner;
    const cooperate = options.cooperate ?? yieldToHost;
    let disposed = false;
    const current = () => !disposed && options.current() && runtime.session === session && session.owner === owner && session.doc === doc;
    // Asked only with no input gesture under way; a key queues behind released work (`attach.ts`).
    const writable = () => current() && options.canMutateView() && !session.isReadOnly && !session.isInputGestureActive;
    const commands = new BoardStyleCommands(session, () => runtime.selection.getSnapshot().selected, () => runtime.tools.getSnapshot().active.id,
        node => figureLabelGrowY(request => runtime.render.text.layout.measure(request), runtime.render.text.fonts.epoch, node));
    // A colour or fill key is an edit asked for: it lands on the items selected and the tool chosen when it was pressed, whatever is
    // clicked meanwhile. Kept pending, the next press cancelled it.
    const change = (color: 'white' | null, fill: Fill | null): boolean => {
        if (!writable()) return false;
        const selected = [...runtime.selection.getSnapshot().selected], tool = runtime.tools.getSnapshot().active.id;
        return options.land(async edit => {
            const revision = doc.rev, active = () => edit.active() && doc.rev === revision;
            const next = { ...doc.ui.next }, key = tool === 'highlighter' ? 'highlighterColor' : 'color';
            if (color) next[key] = color;
            if (fill) next.fill = fill;
            const ops: Op[] = [];
            if ((color && next[key] !== doc.ui.next[key]) || (fill && next.fill !== doc.ui.next.fill)) ops.push({ t: 'board', key: 'ui.next', value: next });
            const stack = [...selected], seen = new Set<NodeId>();
            let work = 0, started = performance.now();
            const stale = () => new DOMException('Style change became stale', 'AbortError');
            while (stack.length) {
                if (!active()) throw stale();
                const id = stack.pop()!;
                if (seen.has(id)) continue;
                seen.add(id);
                const node = doc.nodes.get(id);
                if (node && !isLocked(doc, node)) {
                    if (node.kind === 'group') {
                        for (const child of doc.children.get(node.id) ?? []) {
                            stack.push(child.id);
                            if (++work >= 256 || performance.now() - started >= 3) { await cooperate(); if (!active()) throw stale(); work = 0; started = performance.now(); }
                        }
                    } else {
                        if (color && 'color' in node && node.color !== color) ops.push({ t: 'set', id: node.id, key: 'color', value: color });
                        if (fill && (node.kind === 'figure' || node.kind === 'connector') && node.fill !== fill) {
                            ops.push({ t: 'set', id: node.id, key: 'fill', value: fill });
                        }
                    }
                }
                if (++work >= 256 || performance.now() - started >= 3) { await cooperate(); if (!active()) throw stale(); work = 0; started = performance.now(); }
            }
            if (!active()) throw stale();
            if (!ops.length) return;
            const label = color ? 'Change colour' : 'Change fill', content = ops.some(op => op.t === 'set');
            if (content) session.history.open(label);
            try { const applied = session.apply({ origin: 'tool', label, ops }); applied.release(); edit.applied(); }
            finally { if (content) session.history.close(); }
        });
    };
    // Samples the item under the pointer where it was when the key was pressed.
    const sampleAtPointer = (): boolean => {
        if (!writable()) return false;
        const point = runtime.tools.presentedPointer(options.inputToken);
        if (!point) return false;
        const at = { x: point.x, y: point.y };
        return options.land(async edit => {
            const revision = doc.rev;
            const id = await options.hit(at, edit.signal);
            edit.signal.throwIfAborted();
            if (!edit.active() || doc.rev !== revision) throw new DOMException('Style sample became stale', 'AbortError');
            if (id && doc.nodes.has(id)) { commands.sampleStyle(id); edit.applied(); }
        });
    };
    const flag = (key: 'view.grid' | 'view.focusMode'): boolean => {
        if (!writable()) return false;
        const value = key === 'view.grid' ? !doc.view.grid : !doc.view.focusMode;
        try { const applied = session.apply({ origin: 'tool', label: key === 'view.grid' ? 'Toggle grid' : 'Toggle focus mode',
            ops: [{ t: 'board', key, value }] }); applied.release(); }
        catch (error) { options.error(error); }
        return true;
    };
    const run = (id: string): boolean => {
        const owned = id.startsWith('style.') || id === 'preferences.grid' || id === 'preferences.focus';
        if (owned && current() && (!options.canMutateView() || session.isReadOnly)) return true;
        switch (id) {
            case 'style.white': return change('white', null);
            case 'style.fill': return change(null, 'fill');
            case 'style.linedFill': return change(null, 'lined-fill');
            case 'style.sample': return sampleAtPointer();
            case 'preferences.grid': return flag('view.grid');
            case 'preferences.focus': return flag('view.focusMode');
            case 'preferences.theme':
                if (!current()) return false;
                if (doc.kind !== 'whiteboard') return true;
                if (!options.toggleWhiteboardTheme) return false;
                try { options.toggleWhiteboardTheme(); } catch (error) { options.error(error); }
                return true;
            default: return false;
        }
    };
    return { run, dispose() { disposed = true; } };
}
