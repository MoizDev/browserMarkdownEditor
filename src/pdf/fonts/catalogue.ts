import type { FontSpec } from '../engine/types';

const entries = {
    'sans-regular': ['NotoSans-Regular.ttf', 569208, 'b85c38ecea8a7cfb39c24e395a4007474fa5a4fc864f6ee33309eb4948d232d5'],
    'sans-bold': ['NotoSans-Bold.ttf', 575740, 'c976e4b1b99edc88775377fcc21692ca4bfa46b6d6ca6522bfda505b28ff9d6a'],
    'sans-italic': ['NotoSans-Italic.ttf', 552776, '36cff144df01309dab648bea71baff9bb074026914afe63aeacc8bc90b67a28b'],
    'sans-bold-italic': ['NotoSans-BoldItalic.ttf', 555292, '6edf4227ef0fa846aca70e86a307804ca4401741830f5b3af0f2554abe2b8466'],
    'jp-regular': ['NotoSansJP-Regular.otf', 4533028, 'dff723ba59d57d136764a04b9b2d03205544f7cd785a711442d6d2d085ac5073'],
    'jp-bold': ['NotoSansJP-Bold.otf', 4656448, '1b0edfb500b73a4fa8a4fcaae1bbbd403994e08e73e3e0da37e70d3853f42c5f'],
    'kr-regular': ['NotoSansKR-Regular.otf', 4644748, '69975a0ac8472717870aefeab0a4d52739308d90856b9955313b2ad5e0148d68'],
    'kr-bold': ['NotoSansKR-Bold.otf', 4816044, '5a6ceb287ed2fc6cfc6213144ebea68cbd94b20fc9eb873d8486493bf02d9bda'],
    'sc-regular': ['NotoSansSC-Regular.otf', 8331336, 'faa6c9df652116dde789d351359f3d7e5d2285a2b2a1f04a2d7244df706d5ea9'],
    'sc-bold': ['NotoSansSC-Bold.otf', 8543168, 'c6cb5a93abaa9edc8ee7463b7ebb7f42d618d40e6ed2f7a5371c97b0b64767c0'],
    'tc-regular': ['NotoSansTC-Regular.otf', 5683368, '5bab0cb3c1cf89dde07c4a95a4054b195afbcfe784d69d75c340780712237537'],
    'tc-bold': ['NotoSansTC-Bold.otf', 5839972, '55420b259eb119bf5f2a0aadba10cf9d736c12d64ab93e78546d69ef5f43558b'],
    'hk-regular': ['NotoSansHK-Regular.otf', 5688384, '8a43afea92bb58dfd9027bd7ac6f5b0b2662e2ffb3e7c1edc02c62b2b21924f1'],
    'hk-bold': ['NotoSansHK-Bold.otf', 5840928, '4bce16fbed09278cbdfb4d57749500038cdda70737925a846e3f6c59327ab46e'],
} as const;
export type PdfFontId = keyof typeof entries;
export const PDF_FONT_CATALOGUE: Readonly<Record<PdfFontId, Readonly<{ path: string; bytes: number; sha256: string }>>> = Object.freeze(
    Object.fromEntries(Object.entries(entries).map(([id, [file, bytes, sha256]]) =>
        [id, Object.freeze({ path: `pdf-fonts/${file}`, bytes, sha256 })])) as Record<PdfFontId, { path: string; bytes: number; sha256: string }>,
);

type Region = 'jp' | 'kr' | 'sc' | 'tc' | 'hk';

const REGIONAL_FAMILIES: Readonly<Record<string, Region | 'zh'>> = Object.freeze(Object.fromEntries([
    ...['notosansjp', 'notosanscjkjp', 'notoserifjp', 'notoserifcjkjp', 'sourcehansansjp', 'msgothic', 'mspgothic', 'msmincho', 'mspmincho',
        'meiryo', 'meiryoui', 'yugothic', 'yumincho', 'hiraginokakugothic', 'hiraginokakugothicpro',
        'hiraginokakugothicpron', 'hiraginomincho', 'hiraginominchopro', 'hiraginominchopron',
        'heiseikakugo', 'heiseikakugow5', 'heiseimin', 'heiseiminw3', 'kozukagothic', 'kozukagothicpro', 'kozukamincho', 'kozukaminchopro', 'kozminproregular',
        'kozgoproregular', '小塚ゴシック', '小塚明朝', 'ＭＳゴシック', 'ＭＳ明朝'].map(name => [name, 'jp']),
    ...['notosanskr', 'notosanscjkkr', 'notoserifkr', 'notoserifcjkkr', 'sourcehansanskr', 'malgungothic', 'batang', 'batangche', 'dotum',
        'dotumche', 'gulim', 'gulimche', 'gungsuh', 'gungsuhche', '바탕', '돋움', '굴림', '맑은고딕'].map(name => [name, 'kr']),
    ...['notosanssc', 'notosanscjksc', 'notoserifsc', 'notoserifcjksc', 'sourcehansanssc', 'sourcehansanscn', 'simsun', 'nsimsun', 'simhei', 'yahei', 'stsong', 'stheiti', 'fangsong',
        'fangsonggb2312', 'kaiti', 'kaitigb2312', 'microsoftyahei', 'microsoftyaheiui', '宋体', '新宋体',
        '黑体', '仿宋', '楷体', '微软雅黑'].map(name => [name, 'sc']),
    ...['notosanstc', 'notosanscjktc', 'notoseriftc', 'notoserifcjktc', 'sourcehansanstc', 'sourcehansanstw', 'mingliu', 'pmingliu', 'mingliuextb', 'pmingliuextb', 'jhenghei',
        'microsoftjhenghei', 'microsoftjhengheiui', 'dfkai-sb', '新細明體', '細明體', '微軟正黑體', '標楷體'].map(name => [name.replace(/[-_ ]/g, ''), 'tc']),
    ...['notosanshk', 'notosanscjkhk', 'notoserifhk', 'notoserifcjkhk', 'sourcehansanshk', 'microsoftjhengheihk'].map(name => [name, 'hk']),
    ...['notosanscjk', 'notoserifcjk', 'sourcehansans', 'chinesesans', 'chineseserif'].map(name => [name, 'zh']),
].map(([name, region]) => [name.toLowerCase(), region])) as Record<string, Region | 'zh'>);

function languageRegion(language: string | undefined): Region | undefined {
    if (!language || !/^[a-z]{2,8}(?:-[a-z0-9]{1,8})*$/i.test(language)) return undefined;
    const parts = language.toLowerCase().split('-');
    if (parts[0] === 'ja') return 'jp';
    if (parts[0] === 'ko') return 'kr';
    if (parts[0] !== 'zh') return undefined;
    const end = parts.findIndex((part, index) => index > 0 && part.length === 1);
    const tags = parts.slice(1, end < 0 ? undefined : end);
    if (tags.includes('hk')) return 'hk';
    if (tags.includes('tw') || tags.includes('hant')) return 'tc';
    return 'sc';
}

export function resolvePdfFont(spec: FontSpec, language: string | undefined = spec.language): PdfFontId | null {
    if (typeof spec.family !== 'string' || !spec.family.length || spec.family.length > 128 ||
        !Number.isFinite(spec.weight) || spec.weight < 1 || spec.weight > 1000 || typeof spec.italic !== 'boolean' ||
        (spec.charset !== undefined && (!Number.isInteger(spec.charset) || spec.charset < 0 || spec.charset > 255)) ||
        (language !== undefined && (typeof language !== 'string' || language.length > 64))) return null;
    const family = spec.family.trim().replace(/^[A-Z]{6}\+/, '');
    if (!family) return null;
    if (/^(?:Helvetica(?:-(?:Bold|Oblique|BoldOblique))?|Times-(?:Roman|Bold|Italic|BoldItalic)|Courier(?:-(?:Bold|Oblique|BoldOblique))?|Symbol|ZapfDingbats)$/i.test(family)) return null;
    const bold = spec.weight >= 600;
    const sans: PdfFontId = bold ? (spec.italic ? 'sans-bold-italic' : 'sans-bold') : (spec.italic ? 'sans-italic' : 'sans-regular');
    let region: Region | undefined;
    switch (spec.charset) {
        case 128: region = 'jp'; break;
        case 129: case 130: region = 'kr'; break;
        case 134: region = 'sc'; break;
        case 136: region = 'tc'; break;
        case undefined: case 0: case 1: break;
        case 2: case 161: case 162: case 163: case 186: case 204: case 238: return sans;
        default: return null;
    }
    const familyKey = family.toLowerCase().replace(/[-_ ]/g, '');
    const familyRegion = Object.hasOwn(REGIONAL_FAMILIES, familyKey) ? REGIONAL_FAMILIES[familyKey] : undefined;
    const languageHint = languageRegion(language);
    if (region === 'tc' && (familyRegion === 'hk' || languageHint === 'hk' && familyRegion !== 'tc')) region = 'hk';
    if (!region) region = familyRegion === 'zh'
        ? languageHint === 'hk' || languageHint === 'tc' ? languageHint : 'sc'
        : familyRegion ?? languageHint;
    if (region) return `${region}-${bold ? 'bold' : 'regular'}`;
    return sans;
}

const REGION_LANGUAGE: Readonly<Record<Region, string>> = Object.freeze({ jp: 'ja', kr: 'ko', sc: 'zh', tc: 'zh-hant', hk: 'zh-hk' });
/** The one language standing for every language a substitute cannot tell apart from `language` (undefined: those that
 * pick no region, like `en` or none), so pages in `ja` and `ja-JP`, or `en` and none, are drawn by one document. */
export function pdfFontLanguage(language: string): string | undefined {
    const region = languageRegion(language);
    return region && REGION_LANGUAGE[region];
}

const HANGUL = /[\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\uac00-\ud7ff\uffa0-\uffdc]/u;
const KANA = /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f\u{1b000}-\u{1b16f}]/u;
const CJK = /[\u2e80-\u2fdf\u3000-\u303f\u3100-\u312f\u31a0-\u31bf\u3200-\u4dbf\u4e00-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff65\u{20000}-\u{3ffff}]/u;
/** The language, keyed as `pdfFontLanguage`'s, that text in non-embedded fonts reads as by its script alone, for a page
 * whose tags pick no region (none, `en`, or two regions): undefined when it holds no CJK. PDFium maps a font of an
 * Identity-ordered CID font with the charset it gives a Latin one, so a family naming no region (Arial Unicode MS) got the
 * Latin-only Noto Sans there and every ideograph, kana and hangul was drawn blank. Hangul picks Korean, the one payload
 * that has it (and kana, and 8,138 ideographs); kana Japanese; anything else CJK is ambiguous Chinese: Simplified,
 * whose payload holds 20,976 of the 20,992 URO ideographs and the kana as well. */
export function pdfScriptLanguage(text: string): string | undefined {
    if (HANGUL.test(text)) return 'ko';
    if (KANA.test(text)) return 'ja';
    return CJK.test(text) ? 'zh' : undefined;
}

// One language of each kind `languageRegion` tells apart (none, Japanese, Korean, Simplified, Traditional, Hong Kong):
// resolvePdfFont reads the language only through that region, so a font resolving alike under all six resolves alike
// under every language a page can carry.
const LANGUAGE_PROBES = [undefined, 'ja', 'ko', 'zh', 'zh-hant', 'zh-hk'] as const;
/** Whether the substitute for this non-embedded font depends on the language of the page that draws it. */
export function pdfFontDependsOnLanguage(spec: FontSpec): boolean {
    const first = resolvePdfFont(spec, LANGUAGE_PROBES[0]);
    return LANGUAGE_PROBES.some(language => resolvePdfFont(spec, language) !== first);
}
