import type { PageGeometry } from '../../platform/types';
import { PDF_PAGE_WINDOW, PdfEngineError, PdfFontPendingError, PdfLanguagePendingError } from './types';
import type { BackendDoc, BackendEnv, BackendInfo, ByteSource, DocInfo, EngineLimits, FontProvider, PdfAttachmentInfo, PdfBackend, RenderJob, RenderRequest } from './types';
import { readCatalogLanguage } from './catalogLanguage';
import { pdfiumAttachmentInventory, readPdfiumAttachment } from './pdfium/attachments';
import { pdfiumComplexity } from './pdfium/complexity';
import { createPdfiumFileAccess, sourceUnreadable } from './pdfium/fileAccess';
import type { PdfiumFileAccess } from './pdfium/fileAccess';
import { installPdfiumFontBridge } from './pdfium/fontBridge';
import type { PdfiumFontBridge } from './pdfium/fontBridge.types';
import { createPdfiumForms } from './pdfium/forms';
import type { PdfiumForms } from './pdfium/forms';
import { pdfiumPageGeometry, pdfiumPageSize } from './pdfium/geometry';
import type { PdfiumPageSize } from './pdfium/geometry';
import { pdfiumLinks } from './pdfium/links';
import { pdfiumJbig2Regions } from './pdfium/imageRegions';
import { loadPdfiumModule } from './pdfium/loader';
import type { PdfiumLoadOptions, PdfiumRuntime } from './pdfium/loader';
import { heapView, readPdfiumUtf16, withPdfiumMemory, withPdfiumPassword } from './pdfium/memory';
import { pdfiumOutline } from './pdfium/outline';
import { createPdfiumRenderJob } from './pdfium/render';
import { pdfiumStructure } from './pdfium/structure';
import { extractPdfiumText } from './pdfium/text';

interface LoadedPage { handle: number; geometry: PageGeometry & { userUnit: 1 }; checked: boolean; languageChecked: boolean; footprint: number; pins: number; emphasisKey?: string }
const HEAVY_PAGE_BYTES = 64 * 1024 * 1024;
type OpenClone = (source: ByteSource, password: string | undefined, clone: boolean, language?: string) => PdfiumDocument;
class LanguageRestart extends Error { constructor(readonly language?: string) { super('Restart PDF with page language'); } }
class LanguageNeeded extends Error { constructor() { super('Restart PDF checking page languages'); } }
// A page's language matters only to the substitute of a non-embedded font that depends on it (a CJK region), and finding
// it reads the page's structure tree, which PDFium parses WHOLE into the document at the first page asked: 1.6 s in one
// native call and +380 MiB on the 820-page biology book, paid by every render worker at its first tile, for fonts that
// book embeds. So a source's documents are `checked` only once a font that depends on the language has been asked for
// (the font bridge refuses to map it while unchecked, and the operation runs again on a document that is); from then on
// every page is checked as before. The hints are what earlier checks found, by page; `catalog` is the document's own
// /Lang once read (null: none).
interface SourceLanguages { checked: boolean; hints: Map<number, string | null>; catalog?: string | null }
const sourceLanguages = new WeakMap<ByteSource, SourceLanguages>();
function languagesOf(source: ByteSource): SourceLanguages {
    let state = sourceLanguages.get(source);
    if (!state) { state = { checked: false, hints: new Map() }; sourceLanguages.set(source, state); }
    return state;
}
// A page with no text in a non-embedded font is drawn alike under every language: it never restarts a document.
const ANY_LANGUAGE = '*';
const LANGUAGE_TAG = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i;

interface PageLanguageInput {
    /** The language standing for all those drawn alike (`FontProvider.languageKey`). */
    key(language: string): string | undefined;
    /** The document's own language, keyed; throws `PdfLanguagePendingError` until it has been read. */
    catalog(): string | undefined;
    onStructure(): void;
}

/** The language of the page's text in non-embedded fonts, keyed: ANY_LANGUAGE when there is none, undefined when two
 * regions mix or none is known. Each such text object's language is the nearest /Lang up the structure tree from the element whose
 * marked content holds it, else the catalog's (PDF 32000 14.9.2); a /Lang inside marked content itself is not read (no
 * export reaches it). PDFium's tree for a page holds every element, but only this page's are loaded: kids on other pages
 * are empty entries, which an earlier walk took for damage, so no page of a multi-page book ever had a language. */
function pageLanguage(runtime: PdfiumRuntime, page: number, hasForms: boolean, input: PageLanguageInput): string | undefined {
    if (hasForms || runtime.call('FPDFPage_GetAnnotCount', page) !== 0) return undefined;
    const limit = 20_000, needed = new Set<number>();
    let untagged = false, objects = 0;
    // Content in a form XObject is tagged through the form's own /StructParents, which the page's tree does not load.
    const scan = (count: number, at: (index: number) => number, inForm: boolean, depth: number): boolean => {
        if (!Number.isSafeInteger(count) || count < 0 || count > limit - objects || depth > 8) return false;
        objects += count;
        for (let i = 0; i < count; i++) {
            const object = at(i) >>> 0;
            if (!object) return false;
            const type = runtime.call('FPDFPageObj_GetType', object);
            if (type <= 0) return false;
            if (type === 5) {
                if (!scan(runtime.call('FPDFFormObj_CountObjects', object), index => runtime.call('FPDFFormObj_GetObject', object, index), true, depth + 1)) return false;
                continue;
            }
            if (type !== 1) continue;
            const font = runtime.call('FPDFTextObj_GetFont', object) >>> 0;
            if (!font) return false;
            const embedded = runtime.call('FPDFFont_GetIsEmbedded', font);
            if (embedded < 0) return false;
            if (embedded) continue;
            const mcid = runtime.call('FPDFPageObj_GetMarkedContentID', object);
            if (mcid < 0) untagged = true;
            else if (inForm) return false;
            else needed.add(mcid);
        }
        return true;
    };
    if (!scan(runtime.call('FPDFPage_CountObjects', page), index => runtime.call('FPDFPage_GetObject', page, index), false, 0)) return undefined;
    if (!needed.size && !untagged) return ANY_LANGUAGE;
    // By marked-content id: the keyed language of the element holding it, null for a /Lang that picks no region, absent
    // when nothing up the tree says (the catalog's then).
    const found = new Map<number, string | null>();
    if (needed.size) {
        const tree = runtime.call('FPDF_StructTree_GetForPage', page) >>> 0;
        input.onStructure();
        if (tree) {
            try {
                const roots = runtime.call('FPDF_StructTree_CountChildren', tree);
                if (!Number.isSafeInteger(roots) || roots < 0 || roots > 1_000_000) return undefined;
                const stack: Array<{ element: number; parent: string | null | undefined; depth: number }> = [], seen = new Set<number>();
                for (let i = 0; i < roots; i++) {
                    const element = runtime.call('FPDF_StructTree_GetChildAtIndex', tree, i) >>> 0;
                    if (element) stack.push({ element, parent: undefined, depth: 0 });
                }
                // Kids are counted, not only elements: the Document element of a long book lists every page's sections.
                let kids = roots;
                while (stack.length) {
                    const { element, parent, depth } = stack.pop()!;
                    if (depth > 64 || seen.has(element) || seen.size >= limit) return undefined;
                    seen.add(element);
                    const size = runtime.call('FPDF_StructElement_GetLang', element, 0, 0) >>> 0;
                    let own: string | null | undefined;
                    if (size) {
                        const tag = size % 2 || size > 130 ? undefined : withPdfiumMemory(runtime, size, pointer =>
                            (runtime.call('FPDF_StructElement_GetLang', element, pointer, size) >>> 0) === size ? readPdfiumUtf16(runtime, pointer, size).replace(/_/g, '-') : undefined);
                        // A tag that cannot be read still says the text is in some language: not the parent's.
                        own = tag && LANGUAGE_TAG.test(tag) ? input.key(tag) ?? null : null;
                    }
                    const language = own !== undefined ? own : parent;
                    const children = runtime.call('FPDF_StructElement_CountChildren', element);
                    if (!Number.isSafeInteger(children) || children < 0 || children > 1_000_000 - kids) return undefined;
                    kids += children;
                    for (let i = 0; i < children; i++) {
                        const child = runtime.call('FPDF_StructElement_GetChildAtIndex', element, i) >>> 0;
                        if (child) { stack.push({ element: child, parent: language, depth: depth + 1 }); continue; }
                        // An element on another page, or content there: PDFium leaves both empty, with no id.
                        const mcid = runtime.call('FPDF_StructElement_GetChildMarkedContentID', element, i);
                        if (mcid < 0 || !needed.has(mcid) || language === undefined) continue;
                        if (found.has(mcid) && found.get(mcid) !== language) return undefined;
                        found.set(mcid, language);
                    }
                }
            } finally { if (!runtime.aborted) runtime.call('FPDF_StructTree_Close', tree); }
        }
    }
    // Only two regions conflict. Text whose language picks none (English words in a Japanese paragraph) is drawn by the
    // region's font, whose Latin is complete; called mixed, the page drew its Japanese with no region at all, which for a
    // family naming none (Arial Unicode MS) is the Latin-only face: every ideograph blank.
    const regions = new Set<string>();
    const add = (language: string | null | undefined) => { if (language) regions.add(language); return regions.size < 2; };
    // A conflict in the tree is settled before the catalog is read: a mixed page never waits for it.
    for (const mcid of needed) if (!add(found.get(mcid))) return undefined;
    if ((untagged || [...needed].some(mcid => !found.has(mcid))) && !add(input.catalog())) return undefined;
    return regions.values().next().value;
}

/** The page's text in non-embedded fonts from the first character a CJK font could be needed for (U+1100) up, for a page
 * whose language picks no region: what its substitutes must still be able to draw. undefined if the text cannot be read.
 * Read once per page and source (the hint is kept); measured on this engine: 0.9 ms for a 5,172-character page of Latin
 * text in a non-embedded Arial, 0.1 ms for a 560-character one, against no cost at all for a book that embeds its fonts. */
function nonEmbeddedWideText(runtime: PdfiumRuntime, page: number): string | undefined {
    const textPage = runtime.call('FPDFText_LoadPage', page) >>> 0;
    if (!textPage) return undefined;
    try {
        const count = runtime.call('FPDFText_CountChars', textPage);
        if (!Number.isSafeInteger(count) || count < 0 || count > 200_000) return undefined;
        const embedded = new Map<number, boolean>(), chars: string[] = [];
        for (let i = 0; i < count && chars.length < 65_536; i++) {
            const unicode = runtime.call('FPDFText_GetUnicode', textPage, i) >>> 0;
            if (unicode < 0x1100 || unicode > 0x10ffff) continue;
            const object = runtime.call('FPDFText_GetTextObject', textPage, i) >>> 0;
            const font = object ? runtime.call('FPDFTextObj_GetFont', object) >>> 0 : 0;
            if (!font) continue;
            let own = embedded.get(font);
            if (own === undefined) { own = runtime.call('FPDFFont_GetIsEmbedded', font) !== 0; embedded.set(font, own); }
            if (!own) chars.push(String.fromCodePoint(unicode));
        }
        return chars.join('');
    } finally { if (!runtime.aborted) runtime.call('FPDFText_ClosePage', textPage); }
}

function openFailure(runtime: PdfiumRuntime, access: PdfiumFileAccess): PdfEngineError {
    if (access.failed) return sourceUnreadable(access);
    const code = runtime.call('FPDF_GetLastError');
    if (code === 4) return new PdfEngineError('PasswordRequired', 'PDF password is required or incorrect');
    if (code === 5) return new PdfEngineError('UnsupportedSecurity', 'PDF security is unsupported');
    if (code === 2) return new PdfEngineError('FileError', 'PDF source could not be read');
    return new PdfEngineError('InvalidPdf', 'PDF document could not be opened');
}

class PdfiumDocument implements BackendDoc {
    private readonly pages = new Map<number, LoadedPage>();
    private readonly geometries = new Map<number, PageGeometry & { userUnit: 1 }>();
    private readonly jobs = new Set<RenderJob>();
    private readonly sizes: PdfiumPageSize[];
    private readonly documentInfo: DocInfo;
    private readonly forms: PdfiumForms;
    private closed = false;
    private current = -1;
    // The first page drawn reads the whole tree too, through its language check, not only the first text read: a plain
    // tile took a generated tagged book's renderer from 32 to 591 MiB.
    private structureRead = false;

    constructor(private readonly runtime: PdfiumRuntime, private readonly document: number,
        private readonly access: PdfiumFileAccess, private readonly limits: Readonly<EngineLimits>,
        private readonly source: ByteSource, private readonly secret: Uint8Array | undefined,
        private readonly clone: boolean, private readonly openClone: OpenClone, private readonly fonts: FontProvider,
        readonly language?: string) {
        const count = runtime.call('FPDF_GetPageCount', document);
        if (!Number.isSafeInteger(count) || count < 0 || count > limits.maxPages) throw new PdfEngineError('ResourceLimit', 'PDF page count exceeds its limit');
        this.sizes = Array.from({ length: count }, (_, index) => pdfiumPageSize(runtime, document, index, limits.maxPagePoints));
        const revision = runtime.call('FPDF_GetSecurityHandlerRevision', document);
        const signatures = runtime.call('FPDF_GetSignatureCount', document);
        if (!Number.isSafeInteger(signatures) || signatures < 0) throw new PdfEngineError('FileError', 'PDF signature inventory is unavailable');
        const type = runtime.call('FPDF_GetFormType', document);
        const formType = type === 0 ? 'none' : type === 1 ? 'acroform' : type === 2 ? 'xfa-full' : type === 3 ? 'xfa-foreground' : 'unknown';
        const version = withPdfiumMemory(runtime, 4, pointer => runtime.call('FPDF_GetFileVersion', document, pointer)
            ? heapView(runtime, pointer, 4).getInt32(0, true) : null);
        const attachments = this.inventory();
        const pages = this.sizes.map((size, index) => ({ index, ...size }));
        this.documentInfo = { pageCount: count, pages, encrypted: revision >= 0,
            permissions: runtime.call('FPDF_GetDocPermissions', document) >>> 0, signatureCount: signatures,
            tagged: runtime.call('FPDFCatalog_IsTagged', document) !== 0, hasForms: type !== 0,
            attachments, pdfVersion: version, repairStatus: 'unknown', formType,
            attachmentInventory: 'name-tree-params-only', javascript: 'unknown', actions: 'unknown' };
        this.forms = createPdfiumForms(runtime, document, index => this.pages.get(index)?.handle ?? 0,
            () => this.pages.get(this.current)?.handle ?? 0,
            handle => ([...this.pages.values()].find(page => page.handle === handle)?.geometry.rotate ?? 0) / 90);
        try { this.checkAccess(); } catch (error) { this.forms.close(); throw error; }
    }

    private ensure(): void {
        if (this.runtime.aborted) throw new PdfEngineError('WorkerDied', 'The PDF engine stopped');
        if (this.closed) throw new PdfEngineError('EngineBroken', 'PDF document is closed');
        this.checkAccess();
    }
    private checkAccess(): void {
        if (this.access.failed) throw sourceUnreadable(this.access);
    }
    private stopJobs(): void { for (const job of [...this.jobs]) job.abort(); }
    private account(page: LoadedPage, before: number): void {
        page.footprint += Math.max(0, this.runtime.HEAPU8.byteLength - before);
    }
    private trim(anchor: number): void {
        if (anchor < 0) return;
        for (const [index, page] of this.pages) {
            const distance = Math.abs(index - anchor);
            if (!page.pins && (distance > PDF_PAGE_WINDOW || page.footprint > HEAVY_PAGE_BYTES && distance > 1)) this.closePage(index, page);
        }
    }
    private closePage(index: number, page: LoadedPage): void {
        this.pages.delete(index);
        if (this.current === index) this.current = -1;
        if (!this.runtime.aborted) {
            try { this.runtime.call('FORM_OnBeforeClosePage', page.handle, this.forms.handle); } finally { this.runtime.call('FPDF_ClosePage', page.handle); }
        }
    }
    private destinationGeometry(index: number): PageGeometry & { userUnit: 1 } {
        return this.geometries.get(index) ?? this.load(index).geometry;
    }
    // Unchecked, the document never maps a font whose substitute depends on the language: the font bridge's `lazy`.
    get checksLanguage(): boolean { return languagesOf(this.source).checked; }
    restartInfo(): { source: ByteSource; password?: string; clone: boolean } {
        return { source: this.source, password: this.secret ? new TextDecoder().decode(this.secret) : undefined, clone: this.clone };
    }
    private admitLanguage(index: number, page: LoadedPage): void {
        const state = languagesOf(this.source), { hints } = state;
        if (!hints.has(index)) {
            let language = pageLanguage(this.runtime, page.handle, this.documentInfo.hasForms, {
                key: tag => this.fonts.languageKey(tag),
                catalog: () => {
                    if (state.catalog === undefined) throw new PdfLanguagePendingError(async () => { state.catalog ??= await readCatalogLanguage(this.source); });
                    return state.catalog === null ? undefined : this.fonts.languageKey(state.catalog);
                },
                onStructure: () => { this.structureRead = true; },
            });
            // With no region known, the text's own script picks one: drawn with none, CJK in a family naming no region
            // (Arial Unicode MS) got the Latin-only face and every ideograph was blank, on untagged pages, `en` ones and
            // pages mixing two regions alike. Latin-only text keeps no language, so its pixels never change.
            if (language === undefined) {
                const text = nonEmbeddedWideText(this.runtime, page.handle);
                language = text ? this.fonts.scriptLanguage(text) : undefined;
            }
            this.checkAccess(); hints.set(index, language ?? null);
            while (hints.size > 256) hints.delete(hints.keys().next().value!);
        }
        const expected = hints.get(index) ?? undefined;
        if (expected !== ANY_LANGUAGE && expected !== this.language) throw new LanguageRestart(expected);
        page.languageChecked = true;
    }
    private load(index: number, drawn = false): LoadedPage {
        this.ensure();
        if (!Number.isSafeInteger(index) || index < 0 || index >= this.sizes.length) throw new PdfEngineError('RangeError', 'Invalid PDF page index');
        const { checked, hints } = languagesOf(this.source), checkLanguage = drawn && checked;
        const cached = this.pages.get(index);
        if (cached) { if (checkLanguage && !cached.languageChecked) this.admitLanguage(index, cached); this.current = index; this.trim(index); return cached; }
        const hint = hints.get(index) ?? undefined;
        if (checkLanguage && hints.has(index) && hint !== ANY_LANGUAGE && hint !== this.language) throw new LanguageRestart(hint);
        const before = this.runtime.HEAPU8.byteLength;
        const handle = this.runtime.call('FPDF_LoadPage', this.document, index) >>> 0;
        if (!handle) { this.checkAccess(); throw new PdfEngineError('PageError', 'PDF page could not be loaded'); }
        let attached = false;
        try {
            const geometry = pdfiumPageGeometry(this.runtime, handle, index, this.sizes[index]);
            const result: LoadedPage = { handle, geometry, checked: false, languageChecked: false, footprint: 0, pins: 0 };
            this.pages.set(index, result); this.current = index;
            attached = true;
            this.runtime.call('FORM_OnAfterLoadPage', handle, this.forms.handle);
            this.checkAccess();
            if (checkLanguage) this.admitLanguage(index, result);
            this.account(result, before);
            this.geometries.set(index, geometry);
            this.trim(index);
            return result;
        } catch (error) {
            this.pages.delete(index);
            if (!this.runtime.aborted) {
                if (attached) this.runtime.call('FORM_OnBeforeClosePage', handle, this.forms.handle);
                this.runtime.call('FPDF_ClosePage', handle);
            }
            this.checkAccess();
            throw error;
        }
    }
    private inventory(): PdfAttachmentInfo[] {
        return pdfiumAttachmentInventory(this.runtime, this.document).map(item => {
            const descMarker = item.description?.startsWith('local-vault-pdf/') ? item.description.split('\n', 1)[0] : undefined;
            // Filespec /Desc is the sole app role marker. Legacy /Params text
            // is foreign metadata, never a second source of edit authority.
            const marker = descMarker && descMarker.length <= 256 ? descMarker : undefined;
            return { index: item.index, name: item.name, size: null, ...(item.description ? { desc: item.description.slice(0, 1024) } : {}),
                ...(marker ? { localVaultMarker: marker } : {}) };
        });
    }
    info(): DocInfo { this.ensure(); return this.documentInfo; }
    pageCount(): number { this.ensure(); return this.sizes.length; }
    page(index: number): PageGeometry & { userUnit: 1 } { this.stopJobs(); return this.load(index).geometry; }
    complexity(index: number) {
        this.stopJobs(); const page = this.load(index, true), before = this.runtime.HEAPU8.byteLength;
        try { const value = pdfiumComplexity(this.runtime, page.handle, this.limits); page.checked = true; this.checkAccess(); return value; }
        finally { this.account(page, before); }
    }
    render(request: RenderRequest): RenderJob {
        this.stopJobs();
        const page = this.load(request.page, true);
        if (!page.checked) {
            const before = this.runtime.HEAPU8.byteLength;
            try { pdfiumComplexity(this.runtime, page.handle, this.limits); page.checked = true; }
            finally { this.account(page, before); }
        }
        this.checkAccess();
        const holder: { job?: RenderJob; pinned: boolean } = { pinned: true };
        page.pins++;
        const before = this.runtime.HEAPU8.byteLength;
        let native: RenderJob;
        try {
            native = createPdfiumRenderJob(this.runtime, page.handle, this.forms.handle, page.geometry, request, this.limits,
                () => {
                    if (holder.job) this.jobs.delete(holder.job);
                    if (holder.pinned) { holder.pinned = false; page.pins--; }
                    this.trim(this.current);
                });
        } catch (error) {
            if (holder.pinned) { holder.pinned = false; page.pins--; }
            throw error;
        } finally { this.account(page, before); }
        const job: RenderJob = {
            step: budget => {
                const before = this.runtime.HEAPU8.byteLength;
                try { const state = native.step(budget); this.checkAccess(); return state; }
                catch (error) { native.abort(); throw error; }
                finally { this.account(page, before); }
            },
            result: () => { this.checkAccess(); return native.result(); },
            abort: () => native.abort(),
        };
        holder.job = job;
        this.jobs.add(job);
        return job;
    }
    structureLoaded(): boolean { return this.structureRead; }
    text(index: number, structure = true) {
        this.stopJobs();
        const page = this.load(index, true), text = this.runtime.call('FPDFText_LoadPage', page.handle) >>> 0;
        if (!text) { this.checkAccess(); throw new PdfEngineError('PageError', 'PDF text page is unavailable'); }
        try {
            const result = extractPdfiumText(this.runtime, page.handle, text, page.geometry, this.limits).raw;
            // An emphasis clone's text is only compared glyph by glyph with the plain document's (worker verifyClone),
            // never its structure, and PDFium parses a tagged book's whole structure tree into the document at the first
            // page asked: 380 MiB of the render role's 1 GiB on the 820-page biology book (1.6 s, 67 MB read), which the
            // clone paid a second time (measured: 32 → 412 MiB, then 495 → 879 MiB for the second copy).
            if (!this.clone && structure) {
                const structure = pdfiumStructure(this.runtime, page.handle, page.geometry, this.documentInfo.tagged, this.limits);
                this.structureRead = true;
                if (structure.struct) result.struct = structure.struct;
                if (structure.partial) result.truncated = true;
            }
            this.checkAccess();
            return result;
        } finally { if (!this.runtime.aborted) this.runtime.call('FPDFText_ClosePage', text); }
    }
    openEmphasisClone(): BackendDoc {
        this.ensure();
        if (this.clone) throw new PdfEngineError('NotSupported', 'Cannot clone an emphasis document');
        const password = this.secret ? new TextDecoder().decode(this.secret) : undefined;
        return this.openClone(this.source, password, true, this.language);
    }
    emphasisStroked(request: RenderRequest, objectIndexes: Int32Array, strokeEm: number): RenderJob {
        if (!this.clone) throw new PdfEngineError('NotSupported', 'Only a disposable PDF clone may be changed');
        if (!(objectIndexes instanceof Int32Array) || objectIndexes.length > this.limits.maxTextObjects || strokeEm !== 0.035) {
            throw new PdfEngineError('RangeError', 'Invalid PDF emphasis request');
        }
        this.stopJobs();
        let page = this.load(request.page, true);
        const ids = [...objectIndexes];
        if (new Set(ids).size !== ids.length || ids.some(id => id < 0)) throw new PdfEngineError('RangeError', 'Invalid PDF emphasis object list');
        const key = `${strokeEm}:${ids.join(',')}`;
        if (page.emphasisKey !== undefined && page.emphasisKey !== key) {
            this.releasePage(request.page);
            page = this.load(request.page, true);
        }
        if (page.emphasisKey === undefined) {
            const text = this.runtime.call('FPDFText_LoadPage', page.handle) >>> 0;
            if (!text) throw new PdfEngineError('PageError', 'PDF emphasis text is unavailable');
            let complete = false;
            try {
                const extracted = extractPdfiumText(this.runtime, page.handle, text, page.geometry, this.limits);
                const { raw, objectHandles } = extracted;
                if (raw.truncated) throw new PdfEngineError('ResourceLimit', 'PDF emphasis text is incomplete');
                for (const id of ids) {
                    const size = raw.objects.sourceFontSize[id], fill = raw.objects.fill[id];
                    if (id >= objectHandles.length || raw.objects.renderMode[id] !== 0 || raw.objects.opacity[id] !== 1 ||
                        raw.objects.hasTransparency[id] !== 0 || !Number.isFinite(size) || size <= 0) {
                        throw new PdfEngineError('NotSupported', 'PDF emphasis object is not safely drawable');
                    }
                    const object = objectHandles[id];
                    if (!this.runtime.call('FPDFPageObj_SetStrokeColor', object, fill >>> 24, (fill >>> 16) & 255, (fill >>> 8) & 255, fill & 255) ||
                        !this.runtime.call('FPDFPageObj_SetStrokeWidth', object, size * strokeEm) ||
                        !this.runtime.call('FPDFTextObj_SetTextRenderMode', object, 2)) {
                        throw new PdfEngineError('PageError', 'PDF emphasis configuration failed');
                    }
                }
                this.checkAccess();
                page.emphasisKey = key;
                complete = true;
            } finally {
                try { if (!this.runtime.aborted) this.runtime.call('FPDFText_ClosePage', text); }
                finally { if (!complete) this.releasePage(request.page); }
            }
        }
        return this.render(request);
    }
    imageRegions(index: number) {
        this.stopJobs();
        const page = this.load(index, true);
        const result = pdfiumJbig2Regions(this.runtime, page.handle, page.geometry, this.limits);
        this.checkAccess();
        return result;
    }
    links(index: number) {
        this.stopJobs(); const page = this.load(index);
        page.pins++;
        try {
            const result = pdfiumLinks(this.runtime, this.document, page.handle, page.geometry, this.sizes.length,
                target => this.destinationGeometry(target), this.limits);
            this.checkAccess(); return result;
        } finally { page.pins--; this.current = index; this.trim(index); }
    }
    outline(limits: { maxDepth: number; maxNodes: number }) {
        this.stopJobs(); this.ensure();
        const anchor = this.current;
        try {
            const result = pdfiumOutline(this.runtime, this.document, this.sizes.length, index => this.destinationGeometry(index), limits);
            this.checkAccess(); return result;
        } finally { if (anchor >= 0 && this.pages.has(anchor)) this.current = anchor; this.trim(this.current); }
    }
    attachments(): PdfAttachmentInfo[] { this.stopJobs(); this.ensure(); const result = this.inventory(); this.checkAccess(); return result; }
    attachment(index: number, maxBytes: number): Uint8Array { this.stopJobs(); this.ensure(); const result = readPdfiumAttachment(this.runtime, this.document, index, maxBytes); this.checkAccess(); return result; }
    residentPages(): number { return this.pages.size; }
    releasePage(index: number): void {
        this.stopJobs();
        const page = this.pages.get(index);
        if (page && !page.pins) this.closePage(index, page);
    }
    close(): void {
        if (this.closed) return;
        this.closed = true;
        try { this.stopJobs(); } catch { /* teardown continues */ }
        for (const index of [...this.pages.keys()]) { try { this.releasePage(index); } catch { /* teardown continues */ } }
        try { this.forms.close(); } catch { /* teardown continues */ }
        if (!this.runtime.aborted) { try { this.runtime.call('FPDF_CloseDocument', this.document); } catch { /* teardown continues */ } }
        try { this.access.dispose(); } catch { /* teardown continues */ }
        this.secret?.fill(0);
    }
}

export async function loadPdfiumBackend(options: PdfiumLoadOptions): Promise<PdfBackend> {
    const runtime = await loadPdfiumModule(options);
    let environment: BackendEnv | undefined, bridge: PdfiumFontBridge | undefined, closed = false;
    const documents = new Set<BackendDoc>();
    // A font callback can occur in any synchronous native call, including a
    // progressive-render step. Never publish its provisional result.
    const scoped = <T,>(run: () => T, discard: ((result: T | undefined) => void) | undefined, language: string | undefined, lazy: boolean): T => {
        if (closed || !bridge) throw new PdfEngineError('EngineBroken', 'PDF backend is closed');
        bridge.begin(language, lazy);
        let result: T | undefined, error: unknown, failed = false;
        try { result = run(); } catch (cause) { failed = true; error = cause; }
        const status = bridge.end();
        if (status.failure || status.languageNeeded || status.missing.length) {
            try { discard?.(result); } catch { /* preserve the font error */ }
            if (status.failure) throw status.failure;
            // Before any font is fetched: under the page's language the substitute may be another font.
            if (status.languageNeeded) throw new LanguageNeeded();
            throw new PdfFontPendingError(status.missing);
        }
        if (failed) throw error;
        return result as T;
    };
    // A document is reopened from what it was opened with, read before anything closes it (a close wipes its password).
    type Restart = ReturnType<PdfiumDocument['restartInfo']>;
    const reopen = (info: Restart, language: string | undefined): PdfiumDocument =>
        scoped(() => openDocument(info.source, info.password, info.clone, language), value => value?.close(), language, false);
    // A document that maps a font depending on the language is closed (PDFium keeps what it mapped), and its source is
    // checked from then on: the same operation runs again on a fresh document that reads each page's language first.
    const reopenChecked = (info: Restart, language: string | undefined): PdfiumDocument => {
        languagesOf(info.source).checked = true;
        return reopen(info, language);
    };
    const wrap = (initial: PdfiumDocument): BackendDoc => {
        let doc = initial;
        const restart = initial.restartInfo();
        documents.add(doc);
        const discard = () => { documents.delete(doc); doc.close(); };
        return new Proxy(initial, {
            get(_target, property) {
                if (property === 'close') return discard;
                const value: unknown = Reflect.get(doc, property, doc);
                if (typeof value !== 'function') return value;
                const invoke = (args: unknown[]): unknown => {
                    for (let restarts = 0, needed = false; ;) {
                        try {
                            const current = doc, method: unknown = Reflect.get(current, property, current);
                            if (typeof method !== 'function') throw new PdfEngineError('EngineBroken', 'PDF operation is unavailable');
                            return scoped(() => Reflect.apply(method, current, args) as unknown, provisional => {
                                if (property === 'openEmphasisClone' && provisional) {
                                    try { (provisional as BackendDoc).close(); } catch { /* discard both native documents */ }
                                }
                                discard();
                            }, current.language, !current.checksLanguage);
                        } catch (error) {
                            if (error instanceof LanguageNeeded && !needed) {
                                needed = true;
                                const language = doc.language;
                                discard(); doc = reopenChecked(restart, language); documents.add(doc);
                                continue;
                            }
                            if (!(error instanceof LanguageRestart) || restarts++ >= 2) throw error;
                            discard(); doc = reopen(restart, error.language); documents.add(doc);
                        }
                    }
                };
                return (...args: unknown[]) => {
                    const result = invoke(args);
                    if (property === 'openEmphasisClone') return wrap(result as PdfiumDocument);
                    if (property !== 'render' && property !== 'emphasisStroked') return result;
                    // A step can map a font too (a fallback for a glyph the page's font lacks): one that depends on the
                    // language closes the document, and the job starts over on its checked replacement.
                    let job = result as RenderJob, language = doc.language, lazy = !doc.checksLanguage, restarted = false;
                    const step = (budget: number): 'more' | 'done' => {
                        try { return scoped(() => job.step(budget), discard, language, lazy); }
                        catch (error) {
                            if (!(error instanceof LanguageNeeded) || restarted) throw error;
                            restarted = true;
                            discard(); doc = reopenChecked(restart, language); documents.add(doc);
                            job = invoke(args) as RenderJob; language = doc.language; lazy = false;
                            return 'more';
                        }
                    };
                    return {
                        step,
                        result: () => scoped(() => job.result(), discard, language, lazy),
                        abort: () => job.abort(),
                    } satisfies RenderJob;
                };
            },
        });
    };
    const info: BackendInfo = { engine: 'pdfium', version: '6688c576fd851f4159c6fae39396da50939de110',
        artifactSha256: runtime.artifactSha256, buildId: runtime.buildId,
        features: ['forms', 'emphasis', 'structTree', 'outline', 'attachments'] };
    const openDocument = (source: ByteSource, password: string | undefined, clone: boolean, language?: string): PdfiumDocument => {
        if (!environment) throw new PdfEngineError('EngineBroken', 'PDFium backend is not initialized');
        const access = createPdfiumFileAccess(runtime, source);
        let document = 0, secret: Uint8Array | undefined;
        try {
            document = withPdfiumPassword(runtime, password,
                pointer => runtime.call('FPDF_LoadCustomDocument', access.pointer, pointer) >>> 0);
            if (!document) throw openFailure(runtime, access);
            if (access.failed) throw sourceUnreadable(access);
            secret = password === undefined ? undefined : new TextEncoder().encode(password);
            return new PdfiumDocument(runtime, document, access, environment.limits, source, secret, clone, openDocument, environment.fonts, language);
        } catch (error) {
            secret?.fill(0);
            if (document && !runtime.aborted) { try { runtime.call('FPDF_CloseDocument', document); } catch { /* worker unusable */ } }
            const failure = access.failed && !runtime.aborted ? sourceUnreadable(access) : error;
            access.dispose();
            throw failure;
        }
    };
    return {
        id: 'pdfium',
        init(env) {
            if (environment || closed) throw new PdfEngineError('EngineBroken', 'PDFium backend is already initialized or closed');
            try {
                withPdfiumMemory(runtime, runtime.abi.structs.libraryConfig.size, pointer => {
                    heapView(runtime, pointer, runtime.abi.structs.libraryConfig.size).setInt32(runtime.abi.structs.libraryConfig.offsets.version, 2, true);
                    runtime.initLibrary(pointer);
                });
                bridge = installPdfiumFontBridge(runtime, env.fonts);
                environment = env;
                return info;
            } catch (error) { closed = true; runtime.dispose(); throw error; }
        },
        open(source: ByteSource, openOptions: { password?: string }) {
            const opened = (lazy: boolean) => scoped(() => openDocument(source, openOptions.password, false), doc => doc?.close(), undefined, lazy);
            try { return wrap(opened(!languagesOf(source).checked)); }
            catch (error) {
                if (!(error instanceof LanguageNeeded)) throw error;
                languagesOf(source).checked = true;
                return wrap(opened(false));
            }
        },
        heapBytes() { return closed ? 0 : runtime.HEAPU8.byteLength; },
        aborted: () => runtime.aborted,
        close() {
            if (closed) return;
            for (const doc of documents) { try { doc.close(); } catch { /* continue teardown */ } }
            documents.clear();
            try { bridge?.close(); } finally { closed = true; runtime.dispose(); }
        },
    };
}
