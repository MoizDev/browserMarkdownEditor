// What a PDF's Annotate is doing while a person waits for it, by document: a textbook's checks take seconds each (an
// 820-page book measured 1,640 page geometries alone), and one unchanging "Preparing PDF annotations…" for all of them
// read as a hang.
const steps = new Map<string, string>();
const listeners = new Set<() => void>();
const changed = () => { for (const listener of [...listeners]) listener(); };

export function reportPdfInkStep(documentId: string, text: string | null): void {
    if ((steps.get(documentId) ?? null) === text) return;
    if (text === null) steps.delete(documentId); else steps.set(documentId, text);
    changed();
}
export function pdfInkStep(documentId: string): string | null { return steps.get(documentId) ?? null; }
export function subscribePdfInkSteps(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
