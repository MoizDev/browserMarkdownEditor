import { isLocked } from '../change/commands';
import { poseInParent, worldPose, type ChangeGeometry } from '../change/coordinates';
import type { NodeSetOp } from '../change/ops';
import { acquireBoardGeometryScope } from '../commands/geometryScope';
import { notebookGrowthOp } from '../commands/pagesAndSheets';
import type { BoardRuntime } from '../host/runtime';
import { sheetOf } from '../model/doc';
import type { NodeId } from '../model/ids';
import { projectBoardGeometrySets } from '../model/overlayDoc';
import type { LandingEdit } from './landing';

export interface ConnectorHeadOptions {
    readonly runtime: BoardRuntime;
    readonly id: NodeId;
    readonly terminal: 'start' | 'end';
    /** `selectServices` `landEdit`: the toggle is an edit asked for, so it lands whatever is pressed meanwhile. */
    readonly land: (run: (edit: LandingEdit) => Promise<void>) => boolean;
    /** Whether the view can show the change first; out of sight it commits without its preview frame. */
    readonly showing: () => boolean;
    readonly show: (ops: readonly NodeSetOp[]) => void;
    readonly waitUntilIdle: (signal: AbortSignal) => Promise<void>;
    readonly waitUntilReady: (signal: AbortSignal) => Promise<void>;
    readonly armCommit: () => void;
    readonly finishCommit: () => void;
    readonly cancelCommit: () => void;
    readonly clear: () => void;
    readonly error: (error: unknown) => void;
    readonly cooperate?: () => Promise<void>;
}

/** Toggles an arrow's head at one end. Kept pending, a click 0-10 ms after the double-click cancelled it (4 of 4). Each attempt
 * reads the arrow as it is then and toggles from its current head, so two double-clicks landing in order toggle twice; an arrow
 * gone, locked or moved to another sheet meanwhile drops it. */
export function toggleConnectorHead(options: ConnectorHeadOptions): boolean {
    const { runtime } = options, session = runtime.session, doc = session.doc;
    const selection = runtime.selection.getSnapshot(), start = doc.nodes.get(options.id), sheet = selection.sheet;
    if (session.isReadOnly || !start || start.kind !== 'connector' || isLocked(doc, start)
        || sheetOf(doc, start.id) !== sheet || selection.selected.length !== 1 || selection.selected[0] !== start.id) return false;
    return options.land(async edit => {
        const target = () => {
            const node = doc.nodes.get(options.id);
            return node?.kind === 'connector' && !isLocked(doc, node) && sheetOf(doc, node.id) === sheet ? node : null;
        };
        const revision = doc.rev;
        let font: number | undefined;
        const current = () => edit.active() && doc.rev === revision && target() !== null
            && (font === undefined || runtime.render.text.fonts.epoch === font);
        const check = () => { edit.signal.throwIfAborted(); if (!current()) throw new DOMException('Connector head source changed', 'AbortError'); };
        if (!target()) return;
        try {
            await options.waitUntilIdle(edit.signal); check();
            const node = target()!;
            const source = await acquireBoardGeometryScope(runtime, [node.id], { signal: edit.signal, current, cooperate: options.cooperate });
            try {
                check(); font = runtime.render.text.fonts.epoch;
                const key = options.terminal === 'start' ? 'headStart' : 'headEnd';
                const ops: NodeSetOp[] = [{ t: 'set', id: node.id, key, value: node[key] === 'none' ? 'arrow' : 'none' }];
                const project = (value: readonly NodeSetOp[]) => projectBoardGeometrySets(doc, value,
                    { signal: edit.signal, current, cooperate: options.cooperate });
                const candidate = await project(ops); check();
                const staged = await acquireBoardGeometryScope(runtime, [node.id], { doc: candidate, signal: edit.signal, current, cooperate: options.cooperate });
                try {
                    check(); const b = staged.logicalBounds(node.id), pose = worldPose(candidate, node.id);
                    const geometry: ChangeGeometry = { resolvedTip: (d, connector, terminal) => runtime.render.changeGeometry.resolvedTip(d, connector, terminal),
                        worldBoundsCenter: () => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 }) };
                    const placement = poseInParent(doc, node, node.parent, pose, geometry);
                    if (placement.page !== node.page) ops.push({ t: 'set', id: node.id, key: 'page', value: placement.page });
                    if (placement.x !== node.x) ops.push({ t: 'set', id: node.id, key: 'x', value: placement.x });
                    if (placement.y !== node.y) ops.push({ t: 'set', id: node.id, key: 'y', value: placement.y });
                } finally { staged.release(); }
                const finalDoc = await project(ops); check();
                const final = await acquireBoardGeometryScope(runtime, [node.id], { doc: finalDoc, signal: edit.signal, current, cooperate: options.cooperate });
                try {
                    check(); const b = final.logicalBounds(node.id), growth = notebookGrowthOp(doc, b.y + b.height);
                    const showing = options.showing();
                    if (showing) { options.show(ops); await options.waitUntilReady(edit.signal); check(); options.armCommit(); }
                    try {
                        const applied = session.apply({ origin: 'tool', label: 'Toggle connector head', ops: [...(growth ? [growth] : []), ...ops] });
                        applied.release(); edit.applied(); if (showing) options.finishCommit();
                    } catch (error) { if (showing) options.cancelCommit(); throw error; }
                } finally { final.release(); }
            } finally { source.release(); }
        } finally { options.clear(); }
    });
}
