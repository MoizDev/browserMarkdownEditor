import { serve } from '../../platform/workers/serve';
import type { WorkerContext } from '../../platform/workers/serve';
import { PDF_PAGE_WINDOW, PdfEngineError, PdfFontPendingError, PdfLanguagePendingError } from '../engine/types';
import { PDF_FONT_CATALOGUE, pdfFontDependsOnLanguage, pdfFontLanguage, pdfScriptLanguage, resolvePdfFont } from '../fonts/catalogue';
import type { PdfFontId } from '../fonts/catalogue';
import type { BackendDoc, PdfBackend, RawPageText } from '../engine/types';
import { loadPdfiumBackend } from '../engine/pdfiumBackend';
import { buildEmphasisPlan } from '../emphasis/plan';
import { compositeEmphasis } from '../emphasis/composite';
import { planEmphasisProbeGeometry } from '../emphasis/profile';
import { compilePdfEngine } from './compileEngine';
import { createPdfMetadataLoader } from './metadataLoader';
import { PdfBlobSource } from './rangeSource';
import { pdfWorkerOwnedMemory } from './ownedMemory';
import { runPdfRenderJob } from './renderJob';
import { buildWorkerPageText } from './text';
import { PDF_ENGINE_PROTOCOL, PDF_ENGINE_ROLE_VERSION, parsePdfDocKey } from './protocol';
import type { EngineInitArgs, PageTileArgs, PageTextReply } from './protocol';
import type { PdfWorkerBinding } from '../contained/protocol';
import type { PdfWriterRuntime } from '../writing/nativeHandlers.types';
import type { WriterOperations } from '../writing/protocol';
import type { PdfInkInspector } from '../writing/inkInspection';
import type { PdfInkInspection } from '../writing/inkInspection.types';
import { Sha256 } from '../../utils/sha256';

type OpenDoc = { doc: BackendDoc; source: PdfBlobSource; sourceBlob: Blob; raw: Map<number, { text: RawPageText; structure: boolean }>; clone?: BackendDoc;
    geometry: Map<number, string>; loaded: Map<number, number>; password?: string; needsReopen: boolean; structureRead?: boolean; cloneRead?: boolean };
const bad = (name: 'EngineBroken' | 'RangeError' | 'NotFoundError', message: string) => new PdfEngineError(name, message);
const record = (value: unknown): Record<string, unknown> => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad('RangeError', 'Invalid PDF request');
    return value as Record<string, unknown>;
};
export function startPdfWorker(binding: PdfWorkerBinding): () => void {
    let backend: PdfBackend | undefined;
    let writer: PdfWriterRuntime | undefined;
    let chain: Promise<unknown> = Promise.resolve();
    let closed = false;
    const docs = new Map<string, OpenDoc>();
    const metadata = createPdfMetadataLoader();
    let inspector: PdfInkInspector | undefined;
    type CachedInspection = { result: Extract<PdfInkInspection, { kind: 'plain' | 'native' }>; bytes: number };
    const inspections = new Map<string, CachedInspection>();
    let inspectionBytes = 0;
    const dropInspection = (key: string) => {
        const entry = inspections.get(key);
        if (!entry) return;
        inspections.delete(key); inspectionBytes -= entry.bytes; inspector?.release(entry.result.id);
    };
    const fonts = new Map<PdfFontId, Uint8Array>();
    const fontProfiles = new Map<string, string>();
    let fontEpoch = 0;
    let geometryEventAt = -Infinity;
    let memoryEventAt = -Infinity;
    // What this engine had to reach to serve its open documents at all: its heap just after each one-time document cost
    // (an open; the structure tree, a tagged book's whole tree read at the first text read; the emphasis clone),
    // and which documents have paid theirs (settledDocs). The pool weighs a worker's heap against this, since a
    // replacement pays it again: 412 of the 432 MiB a worker holds on the 820-page biology book, where a retire-and-respawn
    // returned nothing and reparsed the tree (11 workers for one find).
    let initBytes = 0, baselineBytes = 0;
    const settle = () => {
        const heap = backend?.heapBytes() ?? 0;
        if (heap > baselineBytes) { baselineBytes = heap; memoryEventAt = -Infinity; }
    };
    const channel = new MessageChannel();
    const turns: Array<() => void> = [];
    channel.port1.onmessage = () => { turns.shift()?.(); };
    const yieldTurn = () => new Promise<void>(resolve => { turns.push(resolve); channel.port2.postMessage(0); });
    const serial = (fn: (value: unknown, context: WorkerContext) => unknown | Promise<unknown>) =>
        (value: unknown, context: WorkerContext) => {
            const next = chain.then(async () => {
                if (closed || context.cancelled) throw new DOMException('Cancelled', 'AbortError');
                try {
                    // A page's language may need the document's own, read here off the native chain's synchronous calls
                    // (its cross-reference may be compressed); the operation then runs again, finding it known.
                    for (let reads = 0; ; reads++) {
                        try { return await fn(value, context); }
                        catch (error) {
                            if (!(error instanceof PdfLanguagePendingError) || reads >= 2 || closed || context.cancelled) throw error;
                            await error.read();
                        }
                    }
                }
                catch (error) {
                    // Once the instance is dead, whatever surfaced (a heap view, a tile check, a font teardown, an
                    // abort) is that death: the reply must say so, or the client keeps this worker and its dead engine.
                    if (backend?.aborted() || writer?.aborted()) throw new PdfEngineError('WorkerDied', 'The PDF engine stopped');
                    if (!(error instanceof PdfFontPendingError)) throw error;
                    const args = record(value), key = args.docKey;
                    if (typeof key !== 'string') throw new PdfEngineError('NotSupported', 'A font needed by this PDF is unavailable');
                    const ids = [...new Set(error.specs.map(spec => resolvePdfFont(spec)))];
                    const item = docs.get(key);
                    if (item) {
                        item.clone?.close(); item.clone = undefined; item.doc.close();
                        item.raw.clear(); item.loaded.clear(); item.needsReopen = true;
                    }
                    if (ids.some(id => id === null) || !ids.length) throw new PdfEngineError('NotSupported', 'A font needed by this page is unavailable');
                    context.emit('font.needed', { ids, docKey: key, ...(typeof args.page === 'number' ? { page: args.page } : {}) });
                    throw new PdfEngineError('FontPending', 'PDF fonts are being installed');
                } finally {
                    const key = value && typeof value === 'object' ? (value as { docKey?: unknown }).docKey : undefined;
                    if (!closed && typeof key === 'string' && docs.has(key)) {
                        const ids = [...fonts.keys()].sort(), mask = JSON.stringify(ids);
                        if (fontProfiles.get(key) !== mask) {
                            context.emit('font.profile', { docKey: key, ids });
                            fontProfiles.set(key, mask);
                        }
                        const item = docs.get(key)!;
                        try { if (!item.structureRead && item.doc.structureLoaded()) { item.structureRead = true; settle(); } }
                        catch { /* A failed native instance reads nothing more; its death is the operation's error. */ }
                    }
                    if (!closed && performance.now() - memoryEventAt >= 500) {
                        memoryEventAt = performance.now();
                        try {
                            const memory = pdfWorkerOwnedMemory(backend?.heapBytes() ?? writer?.heapBytes() ?? 0, fonts.values(), docs.values());
                            const metadata = inspector?.memoryBytes() ?? 0;
                            context.emit('worker.memory', { ...memory, textBytes: memory.textBytes + metadata, ownedBytes: memory.ownedBytes + metadata,
                                baselineBytes: Math.min(baselineBytes, memory.heapBytes),
                                settledDocs: [...docs].filter(([, item]) => item.structureRead).map(([docKey]) => docKey) });
                        }
                        catch { /* A failed native instance cannot replace the operation's actual error with telemetry. */ }
                    }
                }
            });
            chain = next.catch(() => {}); return next;
        };
    const lookup = (value: unknown) => {
        const args = record(value), key = args.docKey;
        if (typeof key !== 'string') throw bad('RangeError', 'Invalid PDF document key');
        parsePdfDocKey(key);
        const item = docs.get(key);
        if (!item) throw bad('NotFoundError', 'PDF document is not open');
        if (item.needsReopen) {
            if (!backend) throw bad('EngineBroken', 'PDF engine is unavailable');
            item.doc = backend.open(item.source, { password: item.password });
            item.needsReopen = false; item.structureRead = false; item.cloneRead = false; settle();
        }
        return { args, key, item };
    };
    const pageNumber = (value: unknown, item: OpenDoc): number => {
        if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value >= item.doc.pageCount()) throw bad('RangeError', 'Invalid PDF page');
        return value;
    };
    // Word emphasis reads a page's glyphs, never its tags: read with its structure, a render worker drawing emphasised
    // tiles parsed the whole structure tree of a tagged book (+380 MiB, 1.6 s on the 820-page biology book).
    const rawPage = (item: OpenDoc, page: number, structure: boolean): RawPageText => {
        let raw = item.raw.get(page);
        if (raw) item.raw.delete(page);
        if (!raw || structure && !raw.structure) raw = { text: item.doc.text(page, structure), structure };
        item.raw.set(page, raw);
        while (item.raw.size > 4) item.raw.delete(item.raw.keys().next().value!);
        return raw.text;
    };
    const verifyClone = (plain: RawPageText, clone: RawPageText): void => {
        const arrays: Array<[ArrayLike<number>, ArrayLike<number>]> = [
            [plain.codepoints, clone.codepoints], [plain.flags, clone.flags], [plain.object, clone.object],
            [plain.origin, clone.origin], [plain.tight, clone.tight], [plain.matrix, clone.matrix],
            [plain.textMatrix, clone.textMatrix], [plain.fontSize, clone.fontSize],
            [plain.objects.renderMode, clone.objects.renderMode], [plain.objects.fill, clone.objects.fill],
            [plain.objects.font, clone.objects.font], [plain.objects.sourceFontSize, clone.objects.sourceFontSize],
            [plain.objects.opacity, clone.objects.opacity], [plain.objects.hasTransparency, clone.objects.hasTransparency],
            [plain.objects.type3, clone.objects.type3],
            [plain.fontAscent, clone.fontAscent], [plain.fontDescent, clone.fontDescent],
        ];
        if (plain.n !== clone.n || plain.truncated || clone.truncated ||
            JSON.stringify(plain.fontNames) !== JSON.stringify(clone.fontNames) || arrays.some(([a, b]) => {
                if (a.length !== b.length) return true;
                for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return true;
                return false;
            })) throw bad('EngineBroken', 'PDF emphasis clone metadata mismatch');
    };
    const geometry = (key: string, item: OpenDoc, page: number, ctx: WorkerContext) => {
        const before = backend?.heapBytes() ?? 0;
        const result = item.doc.page(page), signature = JSON.stringify(result), previous = item.geometry.get(page);
        if (previous !== undefined && previous !== signature) throw bad('EngineBroken', 'PDF page geometry changed');
        if (previous === undefined) {
            item.geometry.set(page, signature);
            if (performance.now() - geometryEventAt >= 500) {
                geometryEventAt = performance.now(); ctx.emit('page.geometry', { docKey: key, geometry: result });
            }
        }
        item.loaded.set(page, Math.max(item.loaded.get(page) ?? 0, (backend?.heapBytes() ?? before) - before));
        for (const [index, bytes] of item.loaded) if (Math.abs(index - page) > (bytes > 64 * 1024 * 1024 ? 1 : PDF_PAGE_WINDOW)) {
            item.raw.delete(index); item.doc.releasePage(index); item.clone?.releasePage(index); item.loaded.delete(index);
        }
        return result;
    };
    const ensureInspection = async (key: string, item: OpenDoc, ctx: WorkerContext): Promise<{
        result: PdfInkInspection; release(): void;
    }> => {
        const check = () => { if (closed || ctx.cancelled || docs.get(key) !== item) throw new DOMException('PDF inspection cancelled', 'AbortError'); };
        check();
        const cached = inspections.get(key);
        if (cached) { inspections.delete(key); inspections.set(key, cached); return { result: cached.result, release() {} }; }
        inspector ??= new (await metadata.get(ctx)).PdfInkInspector();
        check();
        // Too large to cache, an inspection is sent once, so its pristine goes as transferred bytes: a Blob of a 406 MiB
        // original made here stayed in Chrome's Blob memory until this worker collected garbage, which an idle worker
        // may not do for minutes. A cached one is resent, so it keeps a Blob, as small as the cache.
        const uncached = item.sourceBlob.size * 2 > 64 * 1024 * 1024;
        const result = await inspector.inspect(item.sourceBlob, () => ctx.slice(), { pristineBytes: uncached });
        try { check(); } catch (error) { if (result.kind !== 'read-only') inspector.release(result.id); throw error; }
        if (result.kind === 'read-only') return { result, release() {} };
        const pristineSize = result.pristine instanceof Blob ? result.pristine.size : result.pristine.byteLength;
        const bytes = item.sourceBlob.size * 2 + pristineSize + (result.board?.size ?? 0);
        if (uncached || bytes > 64 * 1024 * 1024) return { result, release: () => inspector?.release(result.id) };
        while (inspections.size >= 8 || inspectionBytes + bytes > 64 * 1024 * 1024) dropInspection(inspections.keys().next().value!);
        inspections.set(key, { result, bytes }); inspectionBytes += bytes;
        return { result, release() {} };
    };
    const writerHandlers = Object.fromEntries((['writer.prepareSource', 'writer.emitInk', 'writer.stageAnnotated',
        'writer.finishAnnotated', 'writer.buildNotebook', 'writer.verifyNotebookOutput', 'writer.prepareUnsignedCopy', 'writer.verifyUnsignedCopy', 'writer.rotate', 'writer.verifyRotation', 'writer.inspect', 'writer.release'] as const).map(op =>
        [op, serial((value, ctx) => {
            if (!writer || binding.engine.role !== 'writer') throw bad('EngineBroken', 'PDF writer is unavailable');
            return writer.handlers[op as keyof WriterOperations](value, ctx);
        })]));
    const stop = serve({ endpoint: binding.port, protocol: PDF_ENGINE_PROTOCOL, buildId: binding.engine.buildId, yield: yieldTurn,
        handlers: {
            ...writerHandlers,
            // This control request must bypass the native serial chain: that chain may be waiting for the module (PDF_CONCURRENT_OPS).
            'code.provide': value => metadata.provide(value),
            'engine.init': serial(async (value, ctx) => {
                const args = record(value) as unknown as EngineInitArgs;
                if (backend || writer || args.role !== binding.engine.role || args.protocol !== PDF_ENGINE_PROTOCOL || args.roleVersion !== PDF_ENGINE_ROLE_VERSION ||
                    JSON.stringify(args) !== JSON.stringify(binding.engine)) throw bad('EngineBroken', 'PDF engine initialization mismatch');
                const started = performance.now(), wasm = await compilePdfEngine(args, ctx.signal);
                if (args.role === 'writer') {
                    const { createPdfWriterRuntime } = await metadata.get(ctx);
                    writer = await createPdfWriterRuntime({ wasm, glueUrl: binding.glueUrl, abi: binding.abi, role: 'writer',
                        buildId: args.buildId, artifactSha256: args.artifactSha256 });
                    return { ...writer.info, initMs: performance.now() - started, heapBytes: writer.heapBytes() };
                }
                backend = await loadPdfiumBackend({ wasm, glueUrl: binding.glueUrl, abi: binding.abi, role: args.role,
                    buildId: args.buildId, artifactSha256: args.artifactSha256 });
                const info = backend.init({ wasm, assetBase: args.assetBase, limits: args.limits, fonts: { request: spec => { const id = resolvePdfFont(spec); return id ? fonts.get(id) : undefined; },
                    dependsOnLanguage: pdfFontDependsOnLanguage, languageKey: pdfFontLanguage, scriptLanguage: pdfScriptLanguage } });
                initBytes = baselineBytes = backend.heapBytes();
                return { ...info, initMs: performance.now() - started, heapBytes: backend.heapBytes() };
            }),
            'doc.open': serial((value) => {
                const args = record(value); if (!backend || typeof args.docKey !== 'string' || !(args.source instanceof Blob) || args.source.size !== args.size ||
                    (args.password !== undefined && typeof args.password !== 'string')) throw bad('RangeError', 'Invalid PDF open');
                parsePdfDocKey(args.docKey); const existing = docs.get(args.docKey); if (existing) return existing.doc.info();
                const source = new PdfBlobSource(args.source);
                try { const doc = backend.open(source, { password: args.password as string | undefined }); docs.set(args.docKey, { doc, source, sourceBlob: args.source, raw: new Map(), geometry: new Map(), loaded: new Map(), password: args.password as string | undefined, needsReopen: false }); settle(); return doc.info(); }
                catch (error) { source.close(); throw error; }
            }),
            'doc.adoptSource': serial(value => {
                const args = record(value);
                if (typeof args.docKey !== 'string' || !(args.source instanceof Blob) || args.source instanceof File || args.source.size !== args.size) throw bad('RangeError', 'Invalid PDF source copy');
                const item = docs.get(args.docKey);
                if (item && item.sourceBlob.size === args.source.size) { item.source.adopt(args.source); item.sourceBlob = args.source; }
                return {};
            }),
            'doc.close': serial(value => { const args = record(value); if (typeof args.docKey !== 'string') throw bad('RangeError', 'Invalid PDF document key');
                fontProfiles.delete(args.docKey);
                const item = docs.get(args.docKey); if (item) { docs.delete(args.docKey); dropInspection(args.docKey); item.clone?.close(); item.doc.close(); item.source.close(); }
                // With nothing left open, everything above the bare engine is reclaimable by a fresh worker.
                if (!docs.size) { baselineBytes = initBytes; memoryEventAt = -Infinity; }
                return {}; }),
            'page.text': serial(async (value, ctx): Promise<PageTextReply> => {
                const { args, key, item } = lookup(value), page = pageNumber(args.page, item), info = item.doc.info();
                if (info.encrypted && (info.permissions === null || (info.permissions & 16) === 0)) throw new PdfEngineError('NotSupported', 'PDF text extraction is not permitted');
                if (args.detail !== 'text' && args.detail !== 'model' && args.detail !== 'select') throw bad('RangeError', 'Invalid PDF text detail');
                return buildWorkerPageText(rawPage(item, page, true), geometry(key, item, page, ctx), { docKey: key, page, detail: args.detail }, ctx);
            }),
            'page.tile': serial(async (value, ctx) => {
                const { args, key, item } = lookup(value), page = pageNumber(args.page, item), request = args as unknown as PageTileArgs;
                if (!backend || (request.variant !== 'plain' && request.variant !== 'emphasis') || typeof request.profileKey !== 'string') throw bad('RangeError', 'Invalid PDF tile');
                const start = performance.now(), pageGeometry = geometry(key, item, page, ctx);
                const req = { page, scale: request.scale, rect: request.rect, annotations: request.annotations, forms: request.forms };
                const bounds = { rect: req.rect, maxTileEdge: binding.engine.limits.maxTileEdge, maxTileBytes: binding.engine.limits.maxTileBytes };
                const hooks = { signal: ctx.signal, heartbeat: () => ctx.heartbeat(), cooperate: () => ctx.slice() };
                if (request.withRegions !== undefined && request.withRegions !== true) throw bad('RangeError', 'Invalid PDF tile');
                const regions = request.withRegions ? item.doc.imageRegions(page) : undefined;
                // load: the page made ready to draw (loaded, its regions, geometry and complexity read): a page's first touch.
                const job = item.doc.render(req), loadMs = performance.now() - start;
                const off = await runPdfRenderJob(job, bounds, hooks);
                let pixels = off.pixels, emphasisResult: { eligibleGlyphs: number; changedPixels: number } | undefined;
                if (request.variant === 'emphasis') {
                    const raw = rawPage(item, page, false);
                    const plan = buildEmphasisPlan(raw, { locale: request.emphasis.locale ?? 'en', deviceScale: request.scale });
                    let changedPixels = 0;
                    if (plan.eligibleGlyphs) {
                        item.clone ??= item.doc.openEmphasisClone?.();
                        if (!item.clone?.emphasisStroked) throw new PdfEngineError('NotSupported', 'PDF emphasis is unavailable');
                        item.clone.releasePage(page);
                        const cloneGeometry = item.clone.page(page);
                        if (JSON.stringify(cloneGeometry) !== JSON.stringify(pageGeometry)) throw bad('EngineBroken', 'PDF clone geometry mismatch');
                        verifyClone(raw, item.clone.text(page));
                        if (!item.cloneRead) { item.cloneRead = true; settle(); }
                        const on = await runPdfRenderJob(item.clone.emphasisStroked(req, plan.objectIndexes, request.emphasis.strokeEm), bounds, hooks);
                        const composed = compositeEmphasis(new Uint8Array(off.pixels), new Uint8Array(on.pixels), plan,
                            { x: off.originX, y: off.originY, width: off.w, height: off.h, pageX: 0, pageY: 0, scale: req.scale });
                        pixels = composed.pixels.buffer as ArrayBuffer; changedPixels = composed.changedPixels;
                    }
                    emphasisResult = { eligibleGlyphs: plan.eligibleGlyphs, changedPixels };
                }
                ctx.transfer(pixels); return { ...request, pixels, w: off.w, h: off.h, heapBytes: backend.heapBytes(),
                    ms: { load: loadMs, render: off.renderMs, copy: off.copyMs }, ...(emphasisResult ? { emphasisResult } : {}), ...(regions ? { imageRegions: regions } : {}) };
            }),
            'page.emphasisProbe': serial(async (value, ctx) => {
                const { args, key, item } = lookup(value), page = pageNumber(args.page, item);
                if (args.algorithm !== 'latin-prefix-v1' || args.revision !== 'pdf-prefix-cells-v1' || args.strokeEm !== 0.035 ||
                    typeof args.profileKey !== 'string' || typeof args.maxPixels !== 'number' || !Number.isSafeInteger(args.maxPixels) ||
                    args.maxPixels < 1 || args.maxPixels > 1_048_576) throw bad('RangeError', 'Invalid emphasis probe');
                const g = geometry(key, item, page, ctx);
                const planned = planEmphasisProbeGeometry(g.width, g.height, Math.max(1, Math.min(args.maxPixels, 1_000_000)), binding.engine.limits.maxTileEdge - 2);
                if (!planned.ok) throw new PdfEngineError(planned.error.name, planned.error.message);
                const p = planned.geometry, raw = rawPage(item, page, false);
                const plan = buildEmphasisPlan(raw, { locale: typeof args.locale === 'string' ? args.locale : 'en', deviceScale: p.scale });
                if (!plan.eligibleGlyphs) return { complete: true, candidates: plan.candidates, eligibleGlyphs: 0, changedPixels: 0,
                    capability: 'unavailable', reason: raw.n ? 'no-eligible-prefixes' : 'no-text', probe: { ...p, rendered: false } };
                // A page whose every thickened word is Type 3 glyphs is decided from its text: the proof's three renders
                // (plain, the clone's check, stroked) can only find no change there, and on the Oxford textbook, all Type 3,
                // they were ~3 full-page renders per page the view rests on, emphasis on or off, sharing the 1-worker
                // profile's only worker with drawing, and the first opened the ~83 MB emphasis clone. Any other page still
                // proves its change by rendering: "unavailable" is the only answer read from fonts.
                if (plan.objectIndexes.every(object => raw.objects.type3[object] === 1)) return { complete: true, candidates: plan.candidates,
                    eligibleGlyphs: plan.eligibleGlyphs, changedPixels: 0, capability: 'unavailable', reason: 'type3-glyphs', probe: { ...p, rendered: false } };
                const probe = { ...p, rendered: true };
                const req = { page, scale: p.scale, rect: { x: 0, y: 0, w: p.w, h: p.h }, annotations: true, forms: true };
                const bounds = { rect: req.rect, maxTileEdge: binding.engine.limits.maxTileEdge, maxTileBytes: binding.engine.limits.maxTileBytes };
                const hooks = { signal: ctx.signal, heartbeat: () => ctx.heartbeat(), cooperate: () => ctx.slice() };
                const off = await runPdfRenderJob(item.doc.render(req), bounds, hooks);
                item.clone ??= item.doc.openEmphasisClone?.();
                if (!item.clone?.emphasisStroked) throw bad('EngineBroken', 'PDF emphasis clone unavailable');
                item.clone.releasePage(page);
                if (JSON.stringify(item.clone.page(page)) !== JSON.stringify(g)) throw bad('EngineBroken', 'PDF emphasis clone mismatch');
                verifyClone(raw, item.clone.text(page));
                if (!item.cloneRead) { item.cloneRead = true; settle(); }
                const cloneOff = await runPdfRenderJob(item.clone.render(req), bounds, hooks);
                const plainPixels = new Uint8Array(off.pixels), clonePixels = new Uint8Array(cloneOff.pixels);
                if (plainPixels.length !== clonePixels.length || off.w !== cloneOff.w || off.h !== cloneOff.h) throw bad('EngineBroken', 'PDF emphasis clone raster mismatch');
                for (let i = 0; i < plainPixels.length; i++) {
                    if ((i & 0x3ffff) === 0) await ctx.slice();
                    if (plainPixels[i] !== clonePixels[i]) throw bad('EngineBroken', 'PDF emphasis clone raster mismatch');
                }
                const on = await runPdfRenderJob(item.clone.emphasisStroked(req, plan.objectIndexes, 0.035), bounds, hooks);
                const composed = compositeEmphasis(new Uint8Array(off.pixels), new Uint8Array(on.pixels), plan,
                    { x: -1, y: -1, width: off.w, height: off.h, pageX: 0, pageY: 0, scale: p.scale });
                let changedPixels = 0; const before = new Uint8Array(off.pixels);
                for (let y = 1; y <= p.h; y++) for (let x = 1; x <= p.w; x++) {
                    const i = (y * off.w + x) * 4;
                    if (before[i] !== composed.pixels[i] || before[i + 1] !== composed.pixels[i + 1] || before[i + 2] !== composed.pixels[i + 2]) changedPixels++;
                }
                return { complete: true, candidates: plan.candidates, eligibleGlyphs: plan.eligibleGlyphs, changedPixels,
                    capability: changedPixels ? 'supported' : 'unavailable', ...(changedPixels ? {} : { reason: 'no-visible-change' }), probe };
            }),
            'page.geometry': serial((value, ctx) => { const { args, key, item } = lookup(value); return geometry(key, item, pageNumber(args.page, item), ctx); }),
            'page.links': serial((value, ctx) => { const { args, key, item } = lookup(value), page = pageNumber(args.page, item); geometry(key, item, page, ctx); return item.doc.links(page); }),
            'page.complexity': serial(value => { const { args, item } = lookup(value); return item.doc.complexity(pageNumber(args.page, item)); }),
            'page.release': serial(value => { const { args, item } = lookup(value), page = pageNumber(args.page, item); item.raw.delete(page); item.loaded.delete(page); item.doc.releasePage(page); item.clone?.releasePage(page); return {}; }),
            'doc.outline': serial(value => { const { item } = lookup(value); return item.doc.outline({ maxDepth: 64, maxNodes: 20_000 }); }),
            'doc.inspectNotebook': serial(async (value, ctx) => {
                const { args, key, item } = lookup(value);
                if (typeof args.expectedPath !== 'string' || args.expectedPath.length > 4096) throw bad('RangeError', 'Invalid notebook source path');
                const { inspectPdfNotebook } = await metadata.get(ctx);
                const result = await inspectPdfNotebook(item.sourceBlob, args.expectedPath, () => ctx.slice());
                if (closed || ctx.cancelled || docs.get(key) !== item) throw new DOMException('PDF inspection cancelled', 'AbortError');
                return result;
            }),
            'doc.inspectLegacyInk': serial(async (value, ctx) => {
                const { key, item } = lookup(value), info = item.doc.info();
                if (info.encrypted) return { kind: 'read-only', reason: 'encrypted' };
                if (info.signatureCount !== 0) return { kind: 'read-only', reason: 'signed' };
                const { inspectLegacyPdfInk } = await metadata.get(ctx);
                const result = await inspectLegacyPdfInk(item.sourceBlob, () => ctx.slice());
                if (closed || ctx.cancelled || docs.get(key) !== item) throw new DOMException('PDF inspection cancelled', 'AbortError');
                if (result.kind === 'legacy') ctx.transfer(result.pristine);
                return result;
            }),
            'doc.inspectInk': serial(async (value, ctx) => {
                const { key, item } = lookup(value), inspection = await ensureInspection(key, item, ctx);
                try {
                    if (ctx.cancelled || docs.get(key) !== item) throw new DOMException('PDF inspection cancelled', 'AbortError');
                    const { result } = inspection;
                    if (result.kind !== 'read-only' && result.pristine instanceof ArrayBuffer) ctx.transfer(result.pristine);
                    return result;
                }
                finally { inspection.release(); }
            }),
            // The SHA-256 of the bytes this document reads, streamed: proof that a document opened on bytes already
            // inspected reads those bytes, without inspecting them again (6.6 s on a 190 MB textbook, a whole parse and
            // policy walk). It never touches the engine, so it does not hold up the pages being drawn (PDF_CONCURRENT_OPS).
            'doc.fingerprint': async (value: unknown, ctx: WorkerContext) => {
                const { key, item } = lookup(value), blob = item.sourceBlob, hash = new Sha256(), step = 4 * 1024 * 1024;
                for (let at = 0; at < blob.size; at += step) {
                    const part = new Uint8Array(await blob.slice(at, at + step).arrayBuffer());
                    if (closed || ctx.cancelled || docs.get(key) !== item) throw new DOMException('PDF fingerprint cancelled', 'AbortError');
                    hash.update(part);
                    await ctx.slice();
                }
                return { sha256: hash.digest(), size: blob.size };
            },
            'doc.inkMedia': serial(async (value, ctx) => {
                const { args, key, item } = lookup(value);
                if (typeof args.name !== 'string' || !/^board-media\/[0-9a-f]{64}\.[a-zA-Z0-9]{1,16}$/.test(args.name) ||
                    typeof args.outerFingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(args.outerFingerprint)) throw bad('RangeError', 'Invalid PDF media request');
                const inspection = await ensureInspection(key, item, ctx);
                try {
                    const result = inspection.result;
                    if (result.kind !== 'native' || result.outerFingerprint !== args.outerFingerprint || !result.media.some(media => media.name === args.name)) {
                        throw bad('NotFoundError', 'PDF media is unavailable');
                    }
                    const data = await inspector!.readMedia(result.id, args.name, () => ctx.slice());
                    if (closed || ctx.cancelled || docs.get(key) !== item) throw new DOMException('PDF media cancelled', 'AbortError');
                    return data;
                } finally { inspection.release(); }
            }),
            'doc.attachment': serial((value, ctx) => { const { args, item } = lookup(value); if (!Number.isSafeInteger(args.index) || !Number.isSafeInteger(args.maxBytes) || (args.maxBytes as number) < 0 || (args.maxBytes as number) > 0x7fffffff) throw bad('RangeError', 'Invalid attachment request'); const data = item.doc.attachment(args.index as number, args.maxBytes as number); const buffer = data.slice().buffer as ArrayBuffer; ctx.transfer(buffer); return buffer; }),
            'font.provide': serial((value) => {
                const args = record(value);
                if (typeof args.id !== 'string' || !Object.hasOwn(PDF_FONT_CATALOGUE, args.id) || !(args.bytes instanceof ArrayBuffer)) throw bad('RangeError', 'Invalid PDF font asset');
                const id = args.id as PdfFontId;
                if (args.bytes.byteLength !== PDF_FONT_CATALOGUE[id].bytes) throw bad('RangeError', 'Invalid PDF font asset length');
                if (!fonts.has(id)) { fonts.set(id, new Uint8Array(args.bytes)); fontEpoch++; }
                return { fontEpoch };
            }),
            'worker.stats': serial(() => ({ heapBytes: backend?.heapBytes() ?? writer?.heapBytes() ?? 0, docs: docs.size, pagesLoaded: [...docs.values()].reduce((sum, item) => sum + item.doc.residentPages() + (item.clone?.residentPages() ?? 0), 0), blockCacheBytes: [...docs.values()].reduce((sum, item) => sum + item.source.cachedBytes, 0) })),
        } });
    return () => { if (closed) return; closed = true; stop(); for (const item of docs.values()) { item.clone?.close(); item.doc.close(); item.source.close(); } docs.clear(); fontProfiles.clear(); inspections.clear(); inspectionBytes = 0; inspector?.dispose(); metadata.dispose(); fonts.clear(); backend?.close?.(); void writer?.close(); channel.port1.close(); channel.port2.close(); for (const resolve of turns.splice(0)) resolve(); };
}
