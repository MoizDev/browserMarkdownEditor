import { OUTSIDE, strongRtl } from './types';
import { pointForCharacter } from './selection';
import type { TextPoint } from './selection';

export interface HitGeometry {
    text: string;
    charU16: Uint32Array;
    loose: Float32Array;
    flags: Uint8Array;
    lines: Uint32Array;
    lineBox: Float32Array;
    lineDir: Float32Array;
    lineBidi: Uint8Array;
    width: number;
    height: number;
}
export interface CharacterHit { charIndex: number; side: 'before' | 'after' }
const GRID = 32;
const grids = new WeakMap<HitGeometry, number[][]>();
function gridFor(g: HitGeometry): number[][] {
    const cached = grids.get(g);
    if (cached) return cached;
    const cells: number[][] = Array.from({ length: GRID * GRID }, () => []);
    if (!(g.width > 0 && g.height > 0)) return cells;
    const cell = (v: number, size: number) => Math.max(0, Math.min(GRID - 1, Math.floor(v / size * GRID)));
    let memberships = 0;
    for (let line = 0; line * 2 + 1 < g.lines.length; line++) {
        const p = line * 4, x0 = cell(g.lineBox[p], g.width), x1 = cell(g.lineBox[p + 2], g.width);
        const y0 = cell(g.lineBox[p + 1], g.height), y1 = cell(g.lineBox[p + 3], g.height);
        memberships += (x1 - x0 + 1) * (y1 - y0 + 1);
        if (memberships > 1_000_000) {
            const fallback: number[][] = Array.from({ length: GRID * GRID }, () => []);
            grids.set(g, fallback);
            return fallback;
        }
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) cells[y * GRID + x].push(line);
    }
    grids.set(g, cells);
    return cells;
}
const boundsProjection = (x0: number, y0: number, x1: number, y1: number, dx: number, dy: number): [number, number] => {
    const values = [x0 * dx + y0 * dy, x0 * dx + y1 * dy, x1 * dx + y0 * dy, x1 * dx + y1 * dy];
    return [Math.min(...values), Math.max(...values)];
};
const distanceTo = (v: number, min: number, max: number) => v < min ? min - v : v > max ? v - max : 0;

// A slanted line (neither horizontal nor vertical) is measured by its own glyphs' boxes, never by its line box: the
// axis-aligned box of a diagonal line covers the whole area it crosses. The biology textbook's diagonal "Oxford
// University Press" watermark has a box over most of each page, so a press in the margin beside a paragraph or in the
// leading between two lines landed in the watermark: dragged 150 px from the margin, the selection ran from the
// pointer to the end of the page's text (2,157 characters, the watermark's giant letters highlighted at the end), and
// a press between two lines selected "Pr".
function slanted(g: HitGeometry, line: number): boolean {
    const dx = g.lineDir[line * 2] || 0, dy = g.lineDir[line * 2 + 1] || 0, norm = Math.hypot(dx, dy);
    return norm > 0 && Math.abs(dx) / norm <= 0.999 && Math.abs(dy) / norm <= 0.999;
}
/** The distance from the point to the line's nearest glyph box, and that box's smaller side (the size of its letters). */
function nearestGlyph(g: HitGeometry, line: number, x: number, y: number): { distance: number; size: number } {
    let distance = Infinity, size = Infinity;
    for (let i = g.lines[line * 2], end = Math.min(g.lines[line * 2 + 1], g.flags.length); i < end; i++) {
        const p = i * 4, x0 = g.loose[p], y0 = g.loose[p + 1], x1 = g.loose[p + 2], y1 = g.loose[p + 3];
        if ((g.flags[i] & OUTSIDE) || ![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) continue;
        const d = Math.hypot(distanceTo(x, x0, x1), distanceTo(y, y0, y1)), s = Math.min(x1 - x0, y1 - y0);
        if (d < distance || d === distance && s < size) { distance = d; size = s; }
    }
    return { distance, size };
}
function lineDistances(g: HitGeometry, line: number, x: number, y: number): { across: number; along: number; thickness: number } {
    const p = line * 4, q = line * 2, dx = g.lineDir[q] || 0, dy = g.lineDir[q + 1] || 0;
    const norm = Math.hypot(dx, dy) || 1, ux = (dx || (dy ? 0 : 1)) / norm, uy = dy / norm;
    const along = boundsProjection(g.lineBox[p], g.lineBox[p + 1], g.lineBox[p + 2], g.lineBox[p + 3], ux, uy);
    const across = boundsProjection(g.lineBox[p], g.lineBox[p + 1], g.lineBox[p + 2], g.lineBox[p + 3], -uy, ux);
    return { across: distanceTo(-uy * x + ux * y, across[0], across[1]), along: distanceTo(ux * x + uy * y, along[0], along[1]),
        thickness: across[1] - across[0] };
}

export function positionAt(g: HitGeometry, x: number, y: number): CharacterHit | null {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !(g.width > 0 && g.height > 0)) return null;
    const count = Math.floor(g.lines.length / 2);
    if (!count) return null;
    const cx = Math.max(0, Math.min(GRID - 1, Math.floor(x / g.width * GRID)));
    const cy = Math.max(0, Math.min(GRID - 1, Math.floor(y / g.height * GRID)));
    const nearby = gridFor(g)[cy * GRID + cx];
    let chosen = -1;
    // 1. A straight line whose box holds the point.
    for (const i of nearby) {
        const p = i * 4;
        if (!slanted(g, i) && x >= g.lineBox[p] && x <= g.lineBox[p + 2] && y >= g.lineBox[p + 1] && y <= g.lineBox[p + 3]) { chosen = i; break; }
    }
    // 2. A straight line the point is level with, in the leading within half a line of it: the nearest.
    if (chosen < 0) {
        let best = Infinity;
        for (let i = 0; i < count; i++) {
            if (slanted(g, i)) continue;
            const d = lineDistances(g, i, x, y);
            if (d.along === 0 && d.across <= d.thickness / 2 && d.across < best) { chosen = i; best = d.across; }
        }
    }
    // 3. A slanted line with a glyph box under the point: the one with the smallest letters.
    if (chosen < 0) {
        let size = Infinity;
        for (let i = 0; i < count; i++) {
            if (!slanted(g, i)) continue;
            const glyph = nearestGlyph(g, i, x, y);
            if (glyph.distance === 0 && glyph.size < size) { chosen = i; size = glyph.size; }
        }
    }
    // 4. Otherwise the line nearest across, then along (a slanted one by the distance to its nearest glyph).
    if (chosen < 0) {
        let bestAcross = Infinity, bestAlong = Infinity;
        for (let i = 0; i < count; i++) {
            const d = slanted(g, i) ? { across: nearestGlyph(g, i, x, y).distance, along: 0 } : lineDistances(g, i, x, y);
            if (d.across < bestAcross || d.across === bestAcross && d.along < bestAlong) { chosen = i; bestAcross = d.across; bestAlong = d.along; }
        }
    }
    if (chosen < 0) return null;
    const q = chosen * 2, dx = g.lineDir[q] || 0, dy = g.lineDir[q + 1] || 0;
    const norm = Math.hypot(dx, dy) || 1, ux = (dx || (dy ? 0 : 1)) / norm, uy = dy / norm;
    const coordinate = ux * x + uy * y, first = g.lines[q], end = Math.min(g.lines[q + 1], g.flags.length);
    let nearest: CharacterHit | null = null, nearestDistance = Infinity;
    for (let i = first; i < end;) {
        const p = i * 4, x0 = g.loose[p], y0 = g.loose[p + 1], x1 = g.loose[p + 2], y1 = g.loose[p + 3];
        if ((g.flags[i] & OUTSIDE) || ![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) { i++; continue; }
        let last = i + 1;
        while (last < end && !(g.flags[last] & OUTSIDE)) {
            const k = last * 4, a = g.loose[k], b = g.loose[k + 1], c = g.loose[k + 2], d = g.loose[k + 3];
            const same = a === x0 && b === y0 && c === x1 && d === y1;
            const empty = Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c) && Number.isFinite(d) && (c <= a || d <= b);
            if (!same && !empty) break;
            last++;
        }
        const [min, max] = boundsProjection(x0, y0, x1, y1, ux, uy), width = (max - min) / (last - i);
        for (let j = i; j < last; j++) {
            const center = min + (j - i + .5) * width, dist = Math.abs(coordinate - center);
            if (dist < nearestDistance) {
                const cp = g.text.codePointAt(g.charU16[j]) ?? 0;
                const char = cp ? String.fromCodePoint(cp) : '';
                const rtl = strongRtl(cp) || (!/\p{Letter}/u.test(char) && !!g.lineBidi[chosen]);
                const after = coordinate >= center;
                nearestDistance = dist;
                const reverse = rtl !== !!g.lineBidi[chosen];
                nearest = { charIndex: j, side: after !== reverse ? 'after' : 'before' };
            }
        }
        i = last;
    }
    return nearest;
}
export function hitTextPoint(g: HitGeometry, page: number, x: number, y: number): TextPoint | null {
    const hit = positionAt(g, x, y);
    return hit ? pointForCharacter(page, g.charU16, hit.charIndex, hit.side, g.text) : null;
}
export function characterRange(charU16: Uint32Array, from: number, to: number): { first: number; end: number } {
    const find = (value: number, upper: boolean) => {
        let lo = 0, hi = charU16.length;
        while (lo < hi) { const mid = (lo + hi) >>> 1; if (charU16[mid] < value || upper && charU16[mid] === value) lo = mid + 1; else hi = mid; }
        return lo;
    };
    const n = Math.max(0, charU16.length - 1);
    return { first: Math.min(n, Math.max(0, find(from, true) - 1)), end: Math.min(n, find(Math.max(from, to), false)) };
}
