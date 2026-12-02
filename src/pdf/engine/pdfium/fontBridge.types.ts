import type { FontSpec } from '../types';

/** Only one native operation may own the synchronous callback scope at a time. */
export interface PdfiumFontBridge {
    /** `lazy`: the document has not yet looked up its pages' languages, so a font whose substitute depends on one is not
     * mapped; `end` reports `languageNeeded` instead and the operation is run again on a document that does. */
    begin(language: string | undefined, lazy: boolean): void;
    end(): { missing: FontSpec[]; failure?: Error; languageNeeded: boolean };
    close(): void;
}
