// Worker-only, conservative write safety. pdf-lib never runs in the privileged UI.
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef } from 'pdf-lib';
import type { PDFObject } from 'pdf-lib';
import type { PdfWriteSafety } from './pdfRole';
const key = PDFName.of, MAX = 1_000_000, DEPTH = 128, MAX_VISITS = 16_000_000;
const unknown = (reason: string): PdfWriteSafety => ({ kind: 'unknown', reason });

/** Refuse uncertain policies rather than treating an unrecognized field as unsigned. */
export function inspectPdfDocumentWriteSafety(doc: PDFDocument): PdfWriteSafety {
    try {
        if (doc.isEncrypted) return { kind: 'encrypted', reason: 'The PDF is encrypted.' };
        const perms = doc.catalog.lookup(key('Perms'));
        if (perms !== undefined) {
            if (!(perms instanceof PDFDict)) return unknown('The PDF permissions dictionary is unreadable.');
            if (perms.has(key('DocMDP')) || perms.has(key('UR')) || perms.has(key('UR3'))) return { kind: 'signed', reason: 'The PDF carries certification or usage rights.' };
            if (perms.entries().length) return unknown('The PDF contains an unsupported permissions policy.');
        }
        const form = doc.catalog.lookup(key('AcroForm'));
        if (form !== undefined) {
            if (!(form instanceof PDFDict)) return unknown('The PDF form dictionary is unreadable.');
            if (form.has(key('XFA'))) return unknown('XFA form policy cannot be safely rewritten.');
            const flags = form.lookup(key('SigFlags'));
            if (flags !== undefined && (!(flags instanceof PDFNumber) || !Number.isSafeInteger(flags.asNumber()) || flags.asNumber() < 0)) return unknown('The PDF signature flags are unreadable.');
            if (flags instanceof PDFNumber && flags.asNumber() !== 0) return { kind: 'signed', reason: 'The PDF carries signature flags.' };
            const roots = form.lookup(key('Fields'));
            if (!(roots instanceof PDFArray) || roots.size() > MAX) return unknown('The PDF field tree is unreadable.');
            const seen = new Set<PDFDict>(), stack: Array<{ raw: PDFObject; inherited?: PDFName; parent?: PDFDict; depth: number }> = [];
            for (let i = 0; i < roots.size(); i++) stack.push({ raw: roots.get(i), depth: 0 });
            while (stack.length) {
                const { raw, inherited, parent, depth } = stack.pop()!, field = doc.context.lookup(raw);
                if (!(field instanceof PDFDict) || depth > DEPTH || seen.has(field) || seen.size >= MAX) return unknown('The PDF field tree is ambiguous.');
                seen.add(field);
                const declaredParent = field.lookup(key('Parent'));
                if (declaredParent !== undefined && declaredParent !== parent) return unknown('The PDF field parent is ambiguous.');
                const declared = field.lookup(key('FT'));
                if (declared !== undefined && !(declared instanceof PDFName)) return unknown('The PDF field type is unreadable.');
                const type = declared ?? inherited;
                if (type === key('Sig')) return { kind: 'signed', reason: 'The PDF contains a signature field.' };
                if (type && ![key('Btn'), key('Tx'), key('Ch')].includes(type)) return unknown('The PDF field type is unsupported.');
                const kids = field.lookup(key('Kids'));
                if (kids !== undefined) {
                    if (!(kids instanceof PDFArray) || kids.size() > MAX - seen.size - stack.length) return unknown('The PDF field tree is unreadable.');
                    for (let i = 0; i < kids.size(); i++) stack.push({ raw: kids.get(i), inherited: type, parent: field, depth: depth + 1 });
                } else if (!type) return unknown('The PDF field type cannot be established.');
            }
        }
        // Only containers and references are walked: a number, name or string holds no signature, and counting them
        // refused real books (measured, 820-page IB Biology textbook: 4.0M values of which 1.9M containers, against a
        // bound of 1M, so Annotate was read-only). Every indirect object is a root and references are never followed,
        // so each parsed container is reached once; the visit bound only stops a pathological shared-object graph.
        // The full walk of that textbook takes 0.7 s, after the 2.8 s pdf-lib parse it follows.
        const stack: Array<{ raw: PDFObject; depth: number }> = doc.context.enumerateIndirectObjects().map(([, raw]) => ({ raw, depth: 0 }));
        let visits = 0;
        const push = (raw: PDFObject, depth: number) => {
            if (raw instanceof PDFRef || raw instanceof PDFDict || raw instanceof PDFArray || raw instanceof PDFRawStream) stack.push({ raw, depth });
        };
        while (stack.length) {
            const { raw, depth } = stack.pop()!;
            if (raw instanceof PDFRef) {
                if (!doc.context.lookup(raw)) return unknown('A PDF object reference is unreadable.');
                if (depth > 0) continue;
            }
            const value = raw instanceof PDFRef ? doc.context.lookup(raw) : raw;
            if (!value) return unknown('A PDF object reference is unreadable.');
            if (depth > DEPTH || ++visits > MAX_VISITS) return unknown('The PDF object inventory exceeds its safety bound.');
            const dict = value instanceof PDFRawStream ? value.dict : value instanceof PDFDict ? value : undefined;
            if (dict) {
                if (dict.has(key('ByteRange')) || dict.lookup(key('Type')) === key('Sig') || dict.lookup(key('FT')) === key('Sig')) {
                    return { kind: 'signed', reason: 'The PDF contains signature data.' };
                }
                for (const [, child] of dict.entries()) push(child, depth + 1);
            } else if (value instanceof PDFArray) {
                for (let i = 0; i < value.size(); i++) push(value.get(i), depth + 1);
            }
            if (stack.length > MAX_VISITS) return unknown('The PDF object inventory exceeds its safety bound.');
        }
        return { kind: 'safe' };
    } catch { return unknown('The PDF write policy could not be established.'); }
}

/** The parse write safety is judged on: strict, so an object that cannot be read refuses instead of being skipped. */
export function loadPdfForWriteSafety(bytes: Uint8Array): Promise<PDFDocument> {
    return PDFDocument.load(bytes, { parseSpeed: Infinity, updateMetadata: false, throwOnInvalidObject: true });
}
export function pdfWriteSafetyLoadFailure(error: unknown): PdfWriteSafety {
    return error instanceof Error && /encrypt/i.test(error.message)
        ? { kind: 'encrypted', reason: 'The PDF is encrypted.' }
        : unknown('The PDF write policy could not be established.');
}

export async function inspectPdfBytesWriteSafety(bytes: Uint8Array): Promise<PdfWriteSafety> {
    let doc: PDFDocument;
    try { doc = await loadPdfForWriteSafety(bytes); } catch (error) { return pdfWriteSafetyLoadFailure(error); }
    return inspectPdfDocumentWriteSafety(doc);
}
