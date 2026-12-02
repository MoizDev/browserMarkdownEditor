/** A value on the PDF view's controls that follows the camera (the page on screen, the zoom percentage), kept out of the
 *  view's React state: the page changes for every page a fling crosses and the zoom on every pinch frame, and as state
 *  each re-rendered the whole PDF view (about 50 times in a 4.6 s fling) where only one control shows it. */
export interface PdfLiveValue<T> {
    get(): T;
    set(value: T): void;
    subscribe(listener: () => void): () => void;
}

export function createPdfLiveValue<T>(initial: T): PdfLiveValue<T> {
    let value = initial;
    const listeners = new Set<() => void>();
    return {
        get: () => value,
        set(next) { if (Object.is(next, value)) return; value = next; for (const listener of [...listeners]) listener(); },
        subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    };
}
