import { worldToLocal } from '../change/coordinates';
import { isLocked } from '../change/commands';
import { prepareBoardFrameFit } from '../commands/fitFrame';
import type { BoardRuntime } from '../host/runtime';
import type { LandingEdit } from '../input/landing';

export function frameBorderAxes(frame: Readonly<{ w: number; h: number }>, local: Readonly<{ x: number; y: number }>, band: number): 'both' | 'x' | 'y' | null {
    const inX = local.x >= -band && local.x <= frame.w + band, inY = local.y >= -band && local.y <= frame.h + band;
    const onLeftOrRight = inY && (Math.abs(local.x) <= band || Math.abs(local.x - frame.w) <= band);
    const onTopOrBottom = inX && (Math.abs(local.y) <= band || Math.abs(local.y - frame.h) <= band);
    if (onLeftOrRight && onTopOrBottom) return 'both';
    if (onLeftOrRight) return 'x';
    if (onTopOrBottom) return 'y';
    return null;
}

/** A double-click on a selected frame's border fits it to its children: an edit asked for, so it lands (`landEdit`). */
export function fitFrameAtBorder(options: { readonly runtime: BoardRuntime; readonly point: Readonly<{ x: number; y: number }>; readonly bandWorld: number;
    readonly land: (run: (edit: LandingEdit) => Promise<void>) => boolean }): boolean {
    const { runtime } = options, doc = runtime.session.doc, selected = runtime.selection.getSnapshot().selected;
    if (selected.length !== 1) return false;
    const frame = doc.nodes.get(selected[0]);
    if (!frame || frame.kind !== 'frame' || isLocked(doc, frame)) return false;
    const axes = frameBorderAxes(frame, worldToLocal(doc, frame, options.point), options.bandWorld);
    if (!axes) return false;
    const id = frame.id;
    return options.land(async edit => {
        const target = doc.nodes.get(id);
        if (!target || target.kind !== 'frame' || isLocked(doc, target)) return;
        const plan = await prepareBoardFrameFit({ runtime, id, axes, current: edit.active, signal: edit.signal, heldGestures: 1 });
        plan.commit(); edit.applied();
    });
}
