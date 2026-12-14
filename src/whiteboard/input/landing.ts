import type { DroppedCause } from './tool';

/** What a pointer gesture needs from its view to land once released (`whiteboard-editing`: a released gesture lands; it is
 * not pending work). */
export interface ReleasedLandingHost {
    /** A `settling` session hold: keys wait behind it, and a press no longer finds an input gesture under way. */
    settle(): () => void;
    registerSettling(cancel: () => void, undoable: boolean): () => void;
    /** Marks a released edit as landing until called back, and then until the selection's handles are shown at the revision it
     * ended at: presses made meanwhile are queued and replayed on the landed board, and the next press leaves the preview it is
     * committing through (`selectServices` `editLanding`). `completesTool`: the work hands the tool back once it lands, so a press
     * queued behind it is resolved with the tool as it is then. */
    landing(options?: { readonly completesTool?: boolean }): () => void;
    /** A drag the person saw under way that then was not applied, and why (`selectServices` `dropped`). */
    dropped?(cause: DroppedCause): void;
}
export interface ReleasedLanding {
    readonly settle: () => void;
    readonly unregister: () => void;
    readonly landed: () => void;
}

/** What a released document edit (`selectServices` `landEdit`) is handed for each attempt. */
export interface LandingEdit {
    /** Aborted only by ⌘Z while it lands (`cancelSettling(true)`) or by its document's end. */
    readonly signal: AbortSignal;
    /** Same document and owner, writable, and the view may mutate; never the revision, the selection or `isGestureActive` (its own
     * settling hold makes that true). An attempt fences its own revision on top. */
    active(): boolean;
    /** Called synchronously right after the apply that made the change: the hold ends, ⌘Z is a plain undo from here, and nothing
     * prepares the change again. */
    applied(): void;
}

/** Takes what a released gesture holds while it lands: the settling hold, an undoable settling entry (⌘Z while it lands cancels
 * only it) and the landing mark. Throws having taken none of them. The caller then lets go of its input hold and pending entry,
 * and on its end releases the hold and the mark. The mark may outlive the hold (it waits for the handles at the landed revision):
 * the press queue wakes on the marks' own changes (`whenLanded`), never on a re-polled predicate, so it cannot spin. */
export function takeLanding(host: ReleasedLandingHost, cancel: () => void): ReleasedLanding {
    let settle: (() => void) | undefined, unregister: (() => void) | undefined;
    try {
        settle = host.settle();
        unregister = host.registerSettling(() => { cancel(); }, true);
        return { settle, unregister, landed: host.landing() };
    } catch (error) {
        try { unregister?.(); } finally { settle?.(); }
        throw error;
    }
}

/** How often released work is prepared again when the board's revision moves under it while it lands (a tool chosen on the bar
 * writes `ui.tool`): a released gesture's commit and every released document edit (`landEdit`). */
export const LAND_ATTEMPTS = 32;
