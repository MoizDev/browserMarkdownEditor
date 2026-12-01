import type { PageGeometry } from '../../platform/types';
import type { WriterSource } from '../../pdf/writing/protocol';
import type { RecoveryMediaAsset } from '../../utils/recoveryCopy';
import { boardRecoveryMedia, type BoardRecoveryRecipe } from '../format/recoveryRecipe';

/** What the ink was drawn on, named by content: never its bytes. The book is on disk already, and a recipe holding it
 * made every journal write store the whole PDF twice (measured, 190 MB textbook: 8 writes of 363 MiB per stroke, 2.9 GiB
 * of IndexedDB per stroke and 8.7 GiB after three; the 425 MB book ran the origin out of quota). A copy finds the bytes
 * again by these hashes in the vault (`materializePdfRecoveryRecipe`). */
export interface PdfRecoverySourceRef {
    readonly token: WriterSource['token'];
    readonly docKey: WriterSource['docKey'];
    readonly pristineFingerprint: string;
    readonly pristineSize: number;
    readonly outerFingerprint: string;
    readonly outerSize: number;
    readonly formatId: string;
    readonly geometryEngine: WriterSource['geometryEngine'];
}
interface PdfRecoveryFields {
    readonly board: BoardRecoveryRecipe;
    readonly pages: readonly PageGeometry[];
    readonly revision: number;
    readonly writeId: string;
}
/** Version 1 (journals written before content identities) carried the source's bytes; it is still read. */
export type PdfRecoveryRecipe = PdfRecoveryFields & ({ readonly version: 1; readonly source: WriterSource }
    | { readonly version: 2; readonly source: PdfRecoverySourceRef });

export function isCopiedBlob(value: unknown): value is Blob {
    return value instanceof Blob && !(typeof File !== 'undefined' && value instanceof File);
}
const HASH = /^[0-9a-f]{64}$/;
const validSize = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0 && (value as number) < 0x80000000;
export function validate(recipe: PdfRecoveryRecipe): void {
    if (!recipe || (recipe.version !== 1 && recipe.version !== 2) || !recipe.board || !recipe.source || !Array.isArray(recipe.pages)
        || !Number.isSafeInteger(recipe.revision) || recipe.revision < 0 || recipe.board.delta?.revision !== recipe.revision
        || typeof recipe.writeId !== 'string' || !/^[0-9a-f]{32}$/.test(recipe.writeId)
        || (recipe.version === 1 && (!isCopiedBlob(recipe.source.pristine) || !isCopiedBlob(recipe.source.outer)))
        || (recipe.version === 2 && (!HASH.test(recipe.source.pristineFingerprint) || !HASH.test(recipe.source.outerFingerprint)
            || !validSize(recipe.source.pristineSize) || !validSize(recipe.source.outerSize)))
        || !recipe.pages.length) {
        throw new TypeError('Invalid PDF recovery recipe');
    }
    for (let i = 0; i < recipe.pages.length; i++) {
        const page = recipe.pages[i];
        if (!page || page.index !== i || !Number.isFinite(page.width) || page.width <= 0
            || !Number.isFinite(page.height) || page.height <= 0 || !Number.isFinite(page.userUnit) || page.userUnit <= 0
            || ![0, 90, 180, 270].includes(page.rotate) || !Array.isArray(page.toUserSpace)
            || page.toUserSpace.length !== 6 || !page.toUserSpace.every(Number.isFinite)) throw new TypeError('Invalid PDF recovery page geometry');
    }
}

/** The board recipe is not cloned: its parts are the capture's (replaced, never changed, and cloned by the journal as
 * it records), so the entry stores the board's baseline once, shared with its payload, instead of twice. */
export function createPdfRecoveryRecipe(board: BoardRecoveryRecipe, input: { source: WriterSource; pages: readonly PageGeometry[];
    revision: number; writeId: string }): PdfRecoveryRecipe {
    const source = input.source;
    const recipe: PdfRecoveryRecipe = { version: 2, board, revision: input.revision, writeId: input.writeId,
        pages: structuredClone(input.pages),
        source: { token: { ...source.token }, docKey: source.docKey, pristineFingerprint: source.pristineFingerprint,
            pristineSize: source.pristine.size, outerFingerprint: source.outerFingerprint, outerSize: source.outer.size,
            formatId: source.formatId, geometryEngine: { ...source.geometryEngine } } };
    validate(recipe);
    return recipe;
}

export function pdfRecoveryMedia(payload: unknown): readonly RecoveryMediaAsset[] {
    const recipe = payload as PdfRecoveryRecipe;
    validate(recipe);
    return boardRecoveryMedia(recipe.board);
}
