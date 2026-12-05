import type { InlineContext, MarkdownConfig } from '@lezer/markdown';

/** `$…$` and `$$…$$` as syntax-tree nodes, so the Markdown parser never reads delimiters INSIDE a formula.
 *  Without it, `_` subscripts in separate formulas pair up as emphasis: in `$\hat{e}_i$ to $\vec{b}_i$, so …
 *  $M_{\mathcal{E}}$` the parser made one Emphasis from the first `_i` to `M_`, and CodeMirror's highlighter
 *  (`tags.emphasis`, which the live-preview pass's math guard never sees) set the rest of the paragraph in
 *  italics. A formula's `[`, `*` and `~` likewise opened links and strikethrough reaching past it.
 *
 *  The rules mirror `findMathRegions` / `analysisLines` (Obsidian's): `$$` takes everything up to the next
 *  unescaped `$$` with something non-blank between; `$` opens only before a non-space, closes at the FIRST `$` on
 *  the same line, and fails outright when that one follows a space or a `\` or is doubled. `\$` never reaches here
 *  (the Escape parser takes it first). The parser can only see one paragraph, so a `$$` block holding a blank
 *  line is left to the analysis, which still keeps the live-preview pass out of it. */
const DOLLAR = 36, BACKSLASH = 92, NEWLINE = 10;

function isSpace(code: number): boolean {
    return code === 32 || code === 9 || code === NEWLINE || code === 13 || code === 12 || code === 11
        || code === 160 || (code > 127 && /\s/.test(String.fromCharCode(code)));
}

function displayMathEnd(cx: InlineContext, pos: number): number {
    let blank = true;
    for (let i = pos + 2; i < cx.end - 1; i++) {
        const c = cx.char(i);
        if (c === DOLLAR && cx.char(i + 1) === DOLLAR && cx.char(i - 1) !== BACKSLASH && i > pos + 2) {
            return blank ? -1 : i + 2;
        }
        if (!isSpace(c)) blank = false;
    }
    return -1;
}

function inlineMathEnd(cx: InlineContext, pos: number): number {
    const first = cx.char(pos + 1);
    if (pos + 1 >= cx.end || isSpace(first) || first === DOLLAR) return -1;
    for (let i = pos + 1; i < cx.end; i++) {
        const c = cx.char(i);
        if (c === NEWLINE) return -1;
        if (c !== DOLLAR) continue;
        const before = cx.char(i - 1);
        if (isSpace(before) || before === BACKSLASH || cx.char(i + 1) === DOLLAR) return -1;
        return i + 1;
    }
    return -1;
}

export const markdownMath: MarkdownConfig = {
    defineNodes: [{ name: 'InlineMath' }, { name: 'DisplayMath' }],
    parseInline: [{
        name: 'Math',
        before: 'Emphasis',
        parse(cx, next, pos) {
            if (next !== DOLLAR || (pos > cx.offset && cx.char(pos - 1) === DOLLAR)) return -1;
            if (cx.char(pos + 1) === DOLLAR) {
                const end = displayMathEnd(cx, pos);
                return end < 0 ? -1 : cx.addElement(cx.elt('DisplayMath', pos, end));
            }
            const end = inlineMathEnd(cx, pos);
            return end < 0 ? -1 : cx.addElement(cx.elt('InlineMath', pos, end));
        },
    }],
};
