/** What a pointer gesture needs from its view to land once released (`whiteboard-editing`: a released gesture lands; it is
 * not pending work). */
export interface ReleasedLandingHost {
    /** A `settling` session hold: keys wait behind it, and a press no longer finds an input gesture under way. */
    settle(): () => void;
    registerSettling(cancel: () => void, undoable: boolean): () => void;
    /** Marks a released edit as landing until called back: presses made meanwhile are queued and replayed once it has landed,
     * and the next press leaves the preview it is committing through (`selectServices` `editLanding`). */
    landing(): () => void;
}
export interface ReleasedLanding {
    readonly settle: () => void;
    readonly unregister: () => void;
    readonly landed: () => void;
}

/** Takes what a released gesture holds while it lands: the settling hold, an undoable settling entry (⌘Z while it lands cancels
 * only it) and the landing mark. Throws having taken none of them. The caller then lets go of its input hold and pending entry,
 * and on its end releases the mark no later than the hold (a press queued behind the mark is replayed once the holds are gone;
 * finding the mark still set, it would wait again for holds that no longer exist). */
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
 * writes `ui.tool`), as a key's edit is (`KEY_EDIT_ATTEMPTS`). */
export const LAND_ATTEMPTS = 32;
