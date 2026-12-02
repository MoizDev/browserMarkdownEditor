import { PdfEngineError } from './types';
import type { ByteSource } from './types';
import { asInt, decodeStream, dictGet, keywordAt, parseObjectHeader, parseValue, PdfSyntaxError, skipSpace, streamDataStart } from '../writing/rotationReader';
import type { PdfDictValue, PdfValue } from '../writing/rotationReader';

// The document's default language is the catalog's /Lang, which no PDFium export reads, so it is read here, from the
// file's own cross-reference sections: the trailer's /Root, then that one object (from an object stream if need be).
// Only a page whose text in a non-embedded font has no language in the structure tree asks for it, so a book that embeds
// its fonts never reads it; it costs a few small reads (and one or two stream inflations) once per source.
const WINDOW = 16 * 1024, MAX_WINDOW = 4 * 1024 * 1024, MAX_STREAM = 32 * 1024 * 1024, MAX_SECTIONS = 64;
const TAG = /^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i;
type Entry = { type: 1; offset: number } | { type: 2; stream: number; index: number } | { type: 0 };
interface Section { trailer: PdfDictValue; find(num: number): Promise<Entry | undefined> }

const latin1 = (bytes: Uint8Array) => { let text = ''; for (const byte of bytes) text += String.fromCharCode(byte); return text; };

class CatalogReader {
    private readonly sections = new Map<number, Promise<Section>>();
    private start = -1;
    constructor(private readonly source: ByteSource) {}

    private read(offset: number, length: number): Uint8Array {
        if (offset < 0 || length < 0 || offset + length > this.source.size) throw new PdfSyntaxError('PDF offset is out of range');
        const out = new Uint8Array(length);
        for (let at = 0; at < length;) {
            const take = Math.min(4 * 1024 * 1024, length - at);
            out.set(this.source.read(offset + at, take), at); at += take;
        }
        return out;
    }
    /** Parses at an absolute offset, growing the window while the parse runs past it. Only delimited values (dicts,
     * strings, headers followed by a dict) are read this way, so a parse that succeeds never ended at a cut token. */
    private at<T>(offset: number, parse: (bytes: Uint8Array) => T): T {
        for (let size = WINDOW; ; size *= 4) {
            const length = Math.min(size, this.source.size - offset);
            try { return parse(this.read(offset, length)); }
            catch (error) { if (!(error instanceof PdfSyntaxError) || length === this.source.size - offset || size >= MAX_WINDOW) throw error; }
        }
    }
    private async streamData(offset: number, dict: PdfDictValue, after: number): Promise<Uint8Array> {
        const length = asInt(dictGet(dict, 'Length'));
        if (length === undefined || length < 0 || length > MAX_STREAM) throw new PdfSyntaxError('PDF stream length is unusable');
        const start = this.at(offset, bytes => {
            const at = streamDataStart(bytes, after);
            if (at < 0) throw new PdfSyntaxError('PDF stream has no data');
            return at;
        });
        return decodeStream(dict, this.read(offset + start, length));
    }

    section(offset: number): Promise<Section> {
        let section = this.sections.get(offset);
        if (!section) { section = this.load(offset); this.sections.set(offset, section); }
        return section;
    }
    private async load(offset: number): Promise<Section> {
        if (offset < 0 || offset >= this.source.size) throw new PdfSyntaxError('PDF xref offset is out of range');
        const head = this.read(offset, Math.min(64, this.source.size - offset));
        return keywordAt(head, 0, 'xref') >= 0 ? this.table(offset) : this.stream(offset);
    }
    // A table's entries are 20 bytes each, so its subsections are skipped by arithmetic and only the entry asked for is read.
    private table(offset: number): Section {
        const subsections: Array<{ first: number; count: number; start: number }> = [];
        let at = offset + keywordAt(this.read(offset, 8), 0, 'xref');
        for (;;) {
            if (subsections.length > 4096) throw new PdfSyntaxError('PDF xref table has too many subsections');
            const head = this.read(at, Math.min(128, this.source.size - at));
            const text = latin1(head.subarray(skipSpace(head, 0)));
            if (text.startsWith('trailer')) { at += skipSpace(head, 0) + 7; break; }
            const match = /^(\d{1,10})[ \t]+(\d{1,10})[ \t]*(?:\r\n|\r|\n|[ \t]+(?=\d))/.exec(text);
            if (!match) throw new PdfSyntaxError('Malformed PDF xref subsection');
            const first = Number(match[1]), count = Number(match[2]), start = at + skipSpace(head, 0) + match[0].length;
            subsections.push({ first, count, start });
            at = start + count * 20;
            if (at > this.source.size) throw new PdfSyntaxError('PDF xref table is truncated');
        }
        const trailer = this.at(at, bytes => parseValue(bytes, 0).value);
        if (trailer.kind !== 'dict') throw new PdfSyntaxError('PDF trailer is not a dictionary');
        const hybrid = asInt(dictGet(trailer, 'XRefStm'));
        return {
            trailer,
            find: async num => {
                for (const { first, count, start } of subsections) {
                    if (num < first || num >= first + count) continue;
                    const entry = /^(\d{10}) (\d{5}) ([nf])/.exec(latin1(this.read(start + (num - first) * 20, 18)));
                    if (!entry) throw new PdfSyntaxError('Malformed PDF xref entry');
                    return entry[3] === 'n' ? { type: 1, offset: Number(entry[1]) } : { type: 0 };
                }
                return hybrid === undefined ? undefined : (await this.section(hybrid)).find(num);
            },
        };
    }
    private async stream(offset: number): Promise<Section> {
        const { dict, after } = this.at(offset, bytes => {
            const head = parseObjectHeader(bytes, 0), parsed = parseValue(bytes, head.end);
            if (parsed.value.kind !== 'dict') throw new PdfSyntaxError('PDF xref stream has no dictionary');
            return { dict: parsed.value, after: parsed.end };
        });
        const type = dictGet(dict, 'Type');
        if (type?.kind !== 'name' || type.value !== 'XRef') throw new PdfSyntaxError('PDF xref offset does not point at an xref section');
        const data = await this.streamData(offset, dict, after);
        const w = dictGet(dict, 'W'), size = asInt(dictGet(dict, 'Size'));
        const widths = w?.kind === 'array' && w.items.length === 3 ? w.items.map(item => asInt(item)) : [];
        if (widths.length !== 3 || widths.some(width => width === undefined || width < 0 || width > 8) || size === undefined) throw new PdfSyntaxError('PDF xref stream fields are invalid');
        const [w0, w1, w2] = widths as number[], row = w0 + w1 + w2, index = dictGet(dict, 'Index');
        const ranges = index?.kind === 'array' ? index.items.map(item => asInt(item)) : [0, size];
        if (ranges.length % 2 || ranges.some(value => value === undefined || value < 0)) throw new PdfSyntaxError('PDF xref stream index is invalid');
        const field = (at: number, width: number, fallback: number) => {
            if (!width) return fallback;
            let value = 0;
            for (let i = 0; i < width; i++) value = value * 256 + data[at + i];
            return value;
        };
        return {
            trailer: dict,
            find: async num => {
                for (let r = 0, base = 0; r < ranges.length; r += 2) {
                    const first = ranges[r] as number, count = ranges[r + 1] as number;
                    if (num >= first && num < first + count) {
                        const at = base + (num - first) * row;
                        if (at + row > data.length) throw new PdfSyntaxError('PDF xref stream is truncated');
                        const kind = field(at, w0, 1), a = field(at + w0, w1, 0), b = field(at + w0 + w1, w2, 0);
                        return kind === 1 ? { type: 1, offset: a } : kind === 2 ? { type: 2, stream: a, index: b } : { type: 0 };
                    }
                    base += count * row;
                }
                return undefined;
            },
        };
    }

    /** The newest entry for an object, through every section the newest one leads to by /Prev. */
    private async entry(num: number): Promise<Entry | undefined> {
        let offset: number | undefined = this.start;
        for (let hops = 0; offset !== undefined; hops++) {
            if (hops >= MAX_SECTIONS) throw new PdfSyntaxError('PDF xref chain is too long');
            const section = await this.section(offset), found = await section.find(num);
            if (found) return found;
            offset = asInt(dictGet(section.trailer, 'Prev'));
        }
        return undefined;
    }
    async object(num: number): Promise<PdfValue | undefined> {
        const entry = await this.entry(num);
        if (!entry || entry.type === 0) return undefined;
        if (entry.type === 1) {
            return this.at(entry.offset, bytes => {
                const header = parseObjectHeader(bytes, 0);
                if (header.num !== num) throw new PdfSyntaxError('PDF object is not where its xref says');
                return parseValue(bytes, header.end).value;
            });
        }
        const holder = await this.entry(entry.stream);
        if (holder?.type !== 1) return undefined;
        const { dict, after } = this.at(holder.offset, bytes => {
            const head = parseObjectHeader(bytes, 0), parsed = parseValue(bytes, head.end);
            if (head.num !== entry.stream || parsed.value.kind !== 'dict') throw new PdfSyntaxError('PDF object stream is malformed');
            return { dict: parsed.value, after: parsed.end };
        });
        const data = await this.streamData(holder.offset, dict, after);
        const count = asInt(dictGet(dict, 'N')), first = asInt(dictGet(dict, 'First'));
        if (count === undefined || first === undefined || entry.index >= count) return undefined;
        let at = 0;
        for (let i = 0; i < count; i++) {
            const n = parseValue(data, at), o = parseValue(data, n.end);
            at = o.end;
            if (i === entry.index) return asInt(n.value) === num && asInt(o.value) !== undefined ? parseValue(data, first + asInt(o.value)!).value : undefined;
        }
        return undefined;
    }
    async resolve(value: PdfValue | undefined): Promise<PdfValue | undefined> {
        for (let hops = 0; value?.kind === 'ref'; hops++) {
            if (hops > 8) return undefined;
            value = await this.object(value.num);
        }
        return value;
    }
    async language(): Promise<string | null> {
        const tail = Math.max(0, this.source.size - 2048), bytes = this.read(tail, this.source.size - tail);
        const at = latin1(bytes).lastIndexOf('startxref');
        if (at < 0) return null;
        const start = asInt(parseValue(bytes, at + 9).value);
        if (start === undefined) return null;
        this.start = start;
        const trailer = (await this.section(start)).trailer;
        // An encrypted file's strings are encrypted too, and only PDFium holds the key.
        if (dictGet(trailer, 'Encrypt')) return null;
        const root = await this.resolve(dictGet(trailer, 'Root'));
        const lang = root?.kind === 'dict' ? await this.resolve(dictGet(root, 'Lang')) : undefined;
        if (lang?.kind !== 'string') return null;
        const raw = lang.bytes;
        const text = raw[0] === 0xfe && raw[1] === 0xff ? new TextDecoder('utf-16be').decode(raw.subarray(2))
            : raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf ? new TextDecoder().decode(raw.subarray(3)) : latin1(raw);
        // Seen in the wild: `en_GB`, an underscore where BCP 47 has a hyphen.
        const tag = text.trim().replace(/_/g, '-');
        return TAG.test(tag) ? tag : null;
    }
}

/** The catalog's /Lang, or null when it has none or it cannot be read (a damaged file PDFium repaired, an encrypted one).
 * A source the browser cannot read is not "no language": that failure is the operation's. */
export async function readCatalogLanguage(source: ByteSource): Promise<string | null> {
    try { return await new CatalogReader(source).language(); }
    catch (error) { if (error instanceof PdfEngineError) throw error; return null; }
}
