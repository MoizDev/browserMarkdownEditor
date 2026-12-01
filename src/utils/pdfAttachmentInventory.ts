// Read-only and worker-only. pdf.js's public attachment map selects a branch
// and collapses duplicate names: neither behaviour can authorize replacing pages.
import { PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream } from 'pdf-lib';
import { boundedAttachmentBytes, inventoryAttachments, type AttachmentEntry } from './pdfAttachmentTree';
import { BOARD_ATTACHMENT, NOTEBOOK_SOURCE_ATTACHMENT, ORIGINAL_ATTACHMENT, PDF_APP_MARKER_NAMESPACE, SNAPSHOT_ATTACHMENT } from './pdfFormat';
import { compatibleLegacySnapshot, PDF_EDITABLE_JSON_LIMIT, PDF_PRISTINE_LIMIT } from './pdfRole';
import type { PdfRole, PdfRoleFailure, PdfWriteSafety, RawPdfRole } from './pdfRole';
import { checkPdfWriteMark } from './pdfWriteMark';
import { inspectPdfDocumentWriteSafety, loadPdfForWriteSafety, pdfWriteSafetyLoadFailure } from './pdfWriteSafety';

type Entry = AttachmentEntry;
const key = PDFName.of;

type Parse = (bytes: Uint8Array) => Promise<PDFDocument>;
const lenient: Parse = bytes => PDFDocument.load(bytes, { parseSpeed: Infinity, updateMetadata: false });

async function inspectPdfRoleRaw(bytes: Uint8Array, generation: string, parse: Parse = lenient): Promise<RawPdfRole> {
    const unreadable = (attachment: string, reason: PdfRoleFailure, detail?: string, attachmentId?: string): RawPdfRole => ({ kind: 'unreadable', alreadyAnnotated: true, generation, attachment, attachmentId, reason, detail });
    try {
        const doc = await parse(bytes);
        if (doc.isEncrypted) return unreadable('PDF', 'encrypted');
        const all = inventoryAttachments(doc);
        const has = (entry: Entry, name: string) => entry.keys.length
            ? entry.keys.some(value => value.decodeText() === name)
            : entry.names.has(name);
        const marker = (entry: Entry, name: string, role: string, format: string) => {
            const prefix = `local-vault-pdf/v1;role=${role};format=${format}`;
            return entry.keys.length <= 1 && has(entry, name) && prefix.length <= 256 &&
                (entry.description === prefix || entry.description.startsWith(prefix + '\n'));
        };
        const newer = all.filter(entry => has(entry, BOARD_ATTACHMENT) || entry.description.startsWith(PDF_APP_MARKER_NAMESPACE) &&
            !marker(entry, NOTEBOOK_SOURCE_ATTACHMENT, 'notebook-source', 'notebook-source') &&
            !marker(entry, ORIGINAL_ATTACHMENT, 'pristine', 'tldraw-legacy') &&
            !marker(entry, SNAPSHOT_ATTACHMENT, 'editable', 'tldraw-legacy'));
        if (newer.length) return { kind: 'newer', generation, alreadyAnnotated: true, attachments: newer.flatMap(entry => entry.names.size ? [...entry.names] : [entry.id]) };
        const originals = all.filter(entry => has(entry, ORIGINAL_ATTACHMENT));
        const snapshots = all.filter(entry => has(entry, SNAPSHOT_ATTACHMENT));
        const notebooks = all.filter(entry => has(entry, NOTEBOOK_SOURCE_ATTACHMENT));
        const authority = [...originals, ...snapshots, ...notebooks];
        if (originals.length > 1 || snapshots.length > 1 || notebooks.length > 1 || new Set(authority).size !== authority.length || authority.some(entry => entry.keys.length > 1) || notebooks.length && (originals.length || snapshots.length)) {
            return { kind: 'ambiguous', alreadyAnnotated: true, generation, candidates: authority.map(entry => entry.id) };
        }
        function content(entry: Entry, limit: number): Uint8Array | RawPdfRole {
            const failure = (reason: PdfRoleFailure, detail?: string) => unreadable([...entry.names].join(', '), reason, detail, entry.id);
            try {
                const ef = entry.spec.lookup(key('EF'));
                if (!(ef instanceof PDFDict)) return failure('null');
                const unicode = ef.lookup(key('UF')), fallback = ef.lookup(key('F'));
                if (unicode !== undefined && fallback !== undefined && unicode !== fallback) return { kind: 'ambiguous', generation, alreadyAnnotated: true, candidates: [entry.id + '/EF/UF', entry.id + '/EF/F'] };
                const f = unicode ?? fallback;
                if (!(f instanceof PDFRawStream)) return failure('null');
                const params = f.dict.lookup(key('Params'));
                const declared = params instanceof PDFDict ? params.lookup(key('Size')) : undefined;
                if (declared instanceof PDFNumber && declared.asNumber() > limit) return failure('limit', `${limit} bytes`);
                return boundedAttachmentBytes(f, limit);
            } catch (error) {
                return error instanceof Error && error.message.includes('size limit') ? failure('limit', `${limit} bytes`) : failure('corrupt');
            }
        }
        if (notebooks.length) {
            const raw = content(notebooks[0], PDF_EDITABLE_JSON_LIMIT);
            if (!(raw instanceof Uint8Array)) return raw;
            try {
                const pointer = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) as { path?: unknown; exportedAt?: unknown };
                if (typeof pointer.path !== 'string' || !pointer.path || pointer.path.startsWith('/') ||
                    /^[a-z][a-z\d+.-]*:/i.test(pointer.path) || pointer.path.includes('\\') || [...pointer.path].some(c => c.charCodeAt(0) < 32) ||
                    (pointer.exportedAt !== undefined && (typeof pointer.exportedAt !== 'number' || !Number.isFinite(pointer.exportedAt)))) return unreadable(NOTEBOOK_SOURCE_ATTACHMENT, 'corrupt');
                const parts = pointer.path.split('/');
                if (parts.some(p => p === '..' || ['.Assets', '.Garbage', '.VaultAgent', '.appearance.json'].includes(p))) return unreadable(NOTEBOOK_SOURCE_ATTACHMENT, 'corrupt');
                const path = parts.filter(p => p && p !== '.').join('/');
                if (!path.toLowerCase().endsWith('.notebook')) return unreadable(NOTEBOOK_SOURCE_ATTACHMENT, 'corrupt');
                return { kind: 'notebookExport', generation, alreadyAnnotated: true, notebookSource: { path, exportedAt: typeof pointer.exportedAt === 'number' ? pointer.exportedAt : 0 } };
            } catch { return unreadable(NOTEBOOK_SOURCE_ATTACHMENT, 'corrupt'); }
        }
        if (!originals.length && !snapshots.length) return { kind: 'plain', generation, alreadyAnnotated: false, original: bytes, snapshot: '', notebookSource: null };
        if (!originals.length || !snapshots.length) return unreadable(!snapshots.length ? SNAPSHOT_ATTACHMENT : ORIGINAL_ATTACHMENT, 'missing');
        const markedOriginal = marker(originals[0], ORIGINAL_ATTACHMENT, 'pristine', 'tldraw-legacy');
        const markedSnapshot = marker(snapshots[0], SNAPSHOT_ATTACHMENT, 'editable', 'tldraw-legacy');
        if (markedOriginal !== markedSnapshot) return { kind: 'newer', generation, alreadyAnnotated: true, attachments: [ORIGINAL_ATTACHMENT, SNAPSHOT_ATTACHMENT] };
        const original = content(originals[0], PDF_PRISTINE_LIMIT);
        if (!(original instanceof Uint8Array)) return original;
        const raw = content(snapshots[0], PDF_EDITABLE_JSON_LIMIT);
        if (!(raw instanceof Uint8Array)) return raw;
        let snapshot: string;
        try {
            snapshot = new TextDecoder('utf-8', { fatal: true }).decode(raw);
            if (!compatibleLegacySnapshot(JSON.parse(snapshot))) return unreadable(SNAPSHOT_ATTACHMENT, 'schema', undefined, snapshots[0].id);
        } catch { return unreadable(SNAPSHOT_ATTACHMENT, 'corrupt', undefined, snapshots[0].id); }
        try {
            const pristine = await parse(original);
            if (!pristine.getPageCount()) return unreadable(ORIGINAL_ATTACHMENT, 'corrupt', undefined, originals[0].id);
            // A nested editable source is not pristine. Inspect just this one
            // level; recursively unwrapping would promote stamped pages.
            const nested = inventoryAttachments(pristine);
            if (nested.some(entry => [ORIGINAL_ATTACHMENT, SNAPSHOT_ATTACHMENT, BOARD_ATTACHMENT, NOTEBOOK_SOURCE_ATTACHMENT].some(name => entry.names.has(name)) ||
                entry.description.startsWith(PDF_APP_MARKER_NAMESPACE))) return unreadable(ORIGINAL_ATTACHMENT, 'corrupt', undefined, originals[0].id);
        } catch { return unreadable(ORIGINAL_ATTACHMENT, 'corrupt', undefined, originals[0].id); }
        const mark = await checkPdfWriteMark(bytes);
        const writeMark = mark.kind === 'verified' && mark.writeId
            ? { kind: 'foreign' as const, reason: 'unsupported' as const } : mark;
        return { kind: 'annotated', generation, alreadyAnnotated: true, original, snapshot, notebookSource: null, writeMark };
    } catch (error) {
        return unreadable('attachment inventory', error instanceof Error && error.message.toLowerCase().includes('encrypted') ? 'encrypted' : 'corrupt');
    }
}

export async function inspectPdfRole(bytes: Uint8Array, generation: string): Promise<PdfRole & { writeSafety: PdfWriteSafety }> {
    // Each document is parsed once and read twice, for its write safety and for its role: parsed twice, a 190 MB
    // textbook's role took 5.0 s before Annotate could start. A strict parse that succeeds is the document a lenient one
    // reads (nothing was unreadable to skip), so only a document the strict parse refuses is parsed again, leniently.
    const strict = new Map<Uint8Array, Promise<PDFDocument>>();
    const load = (source: Uint8Array) => {
        let loaded = strict.get(source);
        if (!loaded) { strict.set(source, loaded = loadPdfForWriteSafety(source)); loaded.catch(() => {}); }
        return loaded;
    };
    const safety = async (source: Uint8Array): Promise<PdfWriteSafety> => {
        let doc: PDFDocument;
        try { doc = await load(source); } catch (error) { return pdfWriteSafetyLoadFailure(error); }
        return inspectPdfDocumentWriteSafety(doc);
    };
    const outer = await safety(bytes);
    const role = await inspectPdfRoleRaw(bytes, generation, source => load(source).catch(() => lenient(source)));
    const pristine = role.kind === 'annotated' ? await safety(role.original) : outer;
    strict.clear();
    const writeSafety = outer.kind !== 'safe' ? outer : pristine;
    return { ...role, writeSafety };
}
