import { invertPageImageData, PAGE_INVERT_SRGB } from './colour';

const PAGE_INVERT_FILTER_ID = 'bme-page-invert-2d';

/**
 * A canvas `filter` applying the page inversion natively in one draw: `PAGE_INVERT_SRGB` on 1 − c as an sRGB
 * `feColorMatrix`, unpremultiplied and clamped like `invertPageImageData` and the WebGL2 shader. Measured over all 16.7 M
 * opaque colours: 0.1% of channel values 1 off (rounding ties), none further. CSS `invert(1) hue-rotate(180deg)` is the
 * same matrix on paper but uses its own coefficients: 21% of channel values 1–2 off.
 */
export function pageInvertFilter(): string {
    if (!document.getElementById(PAGE_INVERT_FILTER_ID)) {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('width', '0'); svg.setAttribute('height', '0');
        svg.style.position = 'fixed'; svg.style.width = '0'; svg.style.height = '0'; svg.style.pointerEvents = 'none';
        const filter = document.createElementNS(ns, 'filter');
        filter.id = PAGE_INVERT_FILTER_ID;
        filter.setAttribute('color-interpolation-filters', 'sRGB');
        const matrix = document.createElementNS(ns, 'feColorMatrix');
        matrix.setAttribute('type', 'matrix');
        matrix.setAttribute('values', [...PAGE_INVERT_SRGB.map(row => [...row.map(value => -value), 0, row.reduce((a, b) => a + b, 0)]),
            [0, 0, 0, 1, 0]].flat().join(' '));
        filter.append(matrix); svg.append(filter); document.body.append(svg);
    }
    return `url(#${PAGE_INVERT_FILTER_ID})`;
}

export interface ColourGroupRegion {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
}

export interface ColourGroupBudget {
    shouldYield(): boolean;
    claim(bytes: number): boolean;
}

export interface ColourGroup2d {
    step(budget: ColourGroupBudget): boolean;
}

const CORE_SIZE = 256;
const MAX_GUARD = 8;

type GroupContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;

export function createColourGroup2d(ctx: GroupContext, region: ColourGroupRegion, guard = 1): ColourGroup2d {
    const { x, y, width, height } = region;
    if (![x, y, width, height, guard].every(Number.isSafeInteger) || x < 0 || y < 0 ||
        width < 0 || height < 0 || guard < 0 || guard > MAX_GUARD ||
        x + width > ctx.canvas.width || y + height > ctx.canvas.height) {
        throw new RangeError('Invalid offscreen colour group region');
    }
    if (typeof HTMLCanvasElement !== 'undefined' && ctx.canvas instanceof HTMLCanvasElement && ctx.canvas.isConnected) {
        throw new Error('Page inversion requires an offscreen group canvas');
    }
    let left = 0;
    let top = 0;
    return {
        step(budget): boolean {
            while (top < height && width > 0) {
                if (budget.shouldYield()) return false;
                const coreWidth = Math.min(CORE_SIZE, width - left);
                const coreHeight = Math.min(CORE_SIZE, height - top);
                const readX = Math.max(x, x + left - guard);
                const readY = Math.max(y, y + top - guard);
                const readRight = Math.min(x + width, x + left + coreWidth + guard);
                const readBottom = Math.min(y + height, y + top + coreHeight + guard);
                const readWidth = readRight - readX;
                const readHeight = readBottom - readY;
                if (!budget.claim(readWidth * readHeight * 4)) return false;
                const image = ctx.getImageData(readX, readY, readWidth, readHeight);
                invertPageImageData(image);
                // Write only the core: adjacent bands must not transform guard pixels twice (design §4.2:400).
                ctx.putImageData(image, readX, readY, x + left - readX, y + top - readY, coreWidth, coreHeight);
                left += coreWidth;
                if (left === width) {
                    left = 0;
                    top += coreHeight;
                }
            }
            return true;
        },
    };
}
