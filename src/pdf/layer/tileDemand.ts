import {
    createTileGrid, exactScale, intersectingTiles, lowCoveragePlan, makeTileKey,
    movingScale, pageAt, previewLevelScale, renderTokenKey, tileKeyString, tilePrefetchRegion, wholePageTile,
} from '../../platform/render';
import type {
    PageStack, RasterTile, Rect, RenderToken, TileContentIdentity, TileDemandClass, TileKey, TileScale,
} from '../../platform/render';
import { pdfVariantRevision } from '../fonts/profiles';

export interface PdfTileRequest {
    readonly key: TileKey;
    readonly text: string;
    readonly page: number;
    readonly tile: RasterTile;
    readonly scale: TileScale;
    readonly level: 'low' | 'motion' | 'exact';
    readonly priority: TileDemandClass;
    /** Order of issue (`PdfRequestRank`). */
    readonly rank: PdfRequestRank;
    /** Sent at the pool's wanted priority (0/1) even when off screen: a preview the motion reaches soon is the only thing that will
     * cover its page. Prefetch priority 2 is preempted and backed off by the pool. */
    readonly urgent: boolean;
    /** At rest: the preview of a page next to the view on either side (`REST_NEIGHBOURS`), which the first wheel event of a swipe
     * reaches; part of the view's working set. */
    readonly adjacent?: boolean;
    readonly distance: number;
}

export interface PdfDemandInput {
    readonly token: RenderToken;
    readonly source: 'outer' | 'original';
    readonly variant: 'plain' | 'emphasis';
    readonly pageVariant?: (page: number) => 'plain' | 'emphasis';
    readonly fontEpoch?: number;
    readonly geometryDigest: string;
    readonly stack: Readonly<PageStack>;
    readonly viewport: Readonly<Rect>;
    readonly rasterScale: number;
    readonly fitWidthZoom: number;
    readonly nominalDpr: number;
    readonly moving: boolean;
    readonly previousMotionScale?: TileScale;
    readonly motionScaleOverride?: TileScale;
    readonly velocity: Readonly<{ x: number; y: number }>;
    readonly direction: Readonly<{ x: number; y: number }>;
    /** A zoom is still changing: moving tiles take the quantized motion levels. */
    readonly zooming?: boolean;
    /** Seconds a preview asked now takes to land, as the layer has measured it (`PREVIEW_LATENCY_S` before any has). */
    readonly previewLatency?: number;
    /** Seconds between previews landing while the renderers are kept busy with them, as the layer has measured it. */
    readonly previewInterval?: number;
    /** Previews asked for, not landed yet, that will still be drawn (`PdfTileLayer` `routeQueue`): a preview asked now lands behind them. */
    readonly previewsQueued?: number;
    /** World distance a paced wheel scroll still owes the view (signed, + down; `wheelPace.ts`): it waits at the edge of its
     * pictures for the pages ahead. */
    readonly owedScroll?: number;
    /** At rest, the old picture stays on screen where this view's pages are still missing (the layer's hold rule: End, a page
     * number, a link). Only then does a visible page's preview wait for its sharp tiles. */
    readonly pictureHeld?: boolean;
    /** Once the time bound has carried a paced wheel scroll past its pictures (`WheelPace.route`): the tops the view will show
     * next, each with how long until it does (ms), soonest first (once the lag is shed under a steady wheel, read ahead off its
     * pace, each due at the last frame it may be shown). */
    readonly paceRoute?: readonly PaceRoutePoint[];
    covered(page: number, worldRegion: Readonly<Rect>): boolean;
}

/** A top a paced wheel scroll will show, and in how many ms. */
export interface PaceRoutePoint {
    readonly top: number;
    readonly dueMs: number;
    /** Read ahead off a steady wheel's pace (the lag shed), not asked for by the wheel yet: where the wheel stops instead, the view
     *  never goes. */
    readonly read?: boolean;
}

/** What a host knows of its document and view; motion is the frozen view's own (`ViewState.moving`, `velocity`, `direction`). */
export type PdfViewDemand = Omit<PdfDemandInput, 'covered' | 'previousMotionScale' | 'moving' | 'velocity' | 'direction'>;
/** One frame's demand: the host's, with the view's motion. */
export type PdfFrameDemand = Omit<PdfDemandInput, 'covered' | 'previousMotionScale'>;

export interface PdfDemandSet {
    readonly requests: readonly PdfTileRequest[];
    readonly motionScale?: TileScale;
}

function intersection(a: Readonly<Rect>, b: Readonly<Rect>): Rect | null {
    const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
    const right = Math.min(a.x + a.width, b.x + b.width);
    const bottom = Math.min(a.y + a.height, b.y + b.height);
    return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

// Page previews: one engine request per page at about a quarter of the exact scale, longest side at most PREVIEW_MAX_EDGE. Measured
// on the 820-page book: a whole page at exact/4 costs the same 13–23 ms cold as the old 512-px preview (the page's first touch,
// its load and JPEG, is the cost) and is ~3x sharper, against 87 ms for its 30 exact tiles.
const PREVIEW_DIVISOR = 4;
export const PREVIEW_MAX_EDGE = 1024;
// The pages the camera reaches within PREVIEW_LOOKAHEAD_S at its own velocity are planned; those within PREVIEW_URGENT_S outrank the
// sharp tiles on screen. Planned only a viewport ahead, a preview landed a median 123 ms after its page was already on screen.
export const PREVIEW_LOOKAHEAD_S = 0.6;
const PREVIEW_URGENT_S = 0.4;
// A page the view will have left before a preview could land is not asked for: asked anyway, most of a one-worker pool's previews
// arrived for pages already gone (30 of 53 cancelled). How long one takes is the layer's own measure (`previewLatency`): a fixed
// 0.1 s skipped the page entering the screen at a swipe's start on four workers, whose previews landed in 31-53 ms, and that
// page crossed the screen as paper (canvas2d, flings50: 58-74% of the view blank for three frames).
export const PREVIEW_LATENCY_S = 0.05;
const PREVIEW_AHEAD_REST_VIEWPORTS = 1.5, PREVIEW_BEHIND_VIEWPORTS = 0.5, PREVIEW_URGENT_MIN_VIEWPORTS = 0.5;
// A view at rest keeps ready the previews of the pages a hard flick's first wheel event reaches, either way (the next motion's way is
// unknown: the last one's said up after a page jump up, and the page below had no picture at the swipe's first frame), as part of
// its working set: that event alone moves ~3.4 viewports at fit width (2,791 px of an 823 px view, DPR 2), past the next page, and
// asked as prefetch on a low-memory profile the page after it was refused at rest (90 refusals) and the swipe began by waiting
// ~100 ms for it. At most two pages each way: zoomed out, those viewports hold many.
const REST_NEIGHBOUR_VIEWPORTS = 3.5, REST_NEIGHBOURS = 2;
export const PREVIEW_AHEAD_MAX_VIEWPORTS = 12;
const PREVIEW_MAX_PAGES = 16;
// How much sooner than the time bound a paced view may show a page on its route: one 60 Hz frame (`wheelPace.ts` `rest`).
const ROUTE_LEAD_MS = 1000 / 60;
// No sharp tile is started while the view crosses more than this many viewports a second: nothing drawn at that speed is seen
// sharp, and each start takes a worker from the previews that are (flings50: ~48 tiles a page were rastered and thrown away).
export const FULL_RES_MAX_VIEWPORTS_PER_S = 3;

/** Ranks, lowest first: a visible page with nothing on it, then the previews the motion reaches soon, then the sharp tiles on
 * screen, then the other previews, then sharp tiles ahead. */
export type PdfRequestRank = 0 | 1 | 2 | 3 | 4;

export function planPdfTileDemand(input: PdfDemandInput): PdfDemandSet {
    const { stack, viewport } = input;
    if (!stack.rects.length || viewport.width <= 0 || viewport.height <= 0) return { requests: [] };
    // A pure scroll rasters at the exact scale, so the tiles it draws are the ones the rest keeps; only a zoom still changing takes
    // the quantized motion levels (exact scale for pans: sharp at the stop 267–301 → 0–117 ms, and 1.22x fewer pixels per tile).
    const motionScale = input.moving && input.zooming
        ? input.motionScaleOverride ?? movingScale(input.rasterScale, input.previousMotionScale) : undefined;
    // The key encodes the scale's float bits, and one zoom recomputes it with noise (1.4379084967320261 vs ...255):
    // each variant keyed a new tile and re-rastered identical pixels. Twelve significant digits is far below a texel.
    const scale = motionScale ?? exactScale(Number(input.rasterScale.toPrecision(12)));
    const speed = input.moving ? Math.abs(input.velocity.y) : 0;
    const owed = input.owedScroll ?? 0;
    const down = input.direction.y >= 0;
    const documentToken = renderTokenKey(input.token);
    const centreX = viewport.x + viewport.width / 2, centreY = viewport.y + viewport.height / 2;
    const requests: PdfTileRequest[] = [];
    const contentOf = (page: number): TileContentIdentity => ({
        documentToken, sourceRole: input.source, pageOrRegion: String(page),
        contentRevision: pdfVariantRevision(input.variant === 'plain' ? 'plain' : input.pageVariant?.(page) ?? input.variant,
            input.fontEpoch ?? 0), colourVersion: 0, tileSchema: 1,
    });
    const classOf = (page: number, world: Readonly<Rect>): TileDemandClass => {
        const visible = intersection(world, viewport);
        return !visible ? 'prefetch' : input.covered(page, visible) ? 'visible-exact' : 'visible-hole';
    };
    const add = (page: number, region: Readonly<Rect>, levelScale: TileScale, level: PdfTileRequest['level'], rankOf: (priority: TileDemandClass) => PdfRequestRank) => {
        const rect = stack.rects[page];
        const grid = createTileGrid(rect, levelScale);
        const content = contentOf(page);
        for (const tile of intersectingTiles(grid, region)) {
            const worldTile = { x: tile.clip.left, y: tile.clip.top,
                width: tile.clip.right - tile.clip.left, height: tile.clip.bottom - tile.clip.top };
            const priority = classOf(page, worldTile);
            const key = makeTileKey(content, grid, tile);
            const rank = rankOf(priority);
            requests.push({ key, text: tileKeyString(key), page, tile, scale: levelScale, level, priority, rank, urgent: rank <= 1,
                distance: Math.hypot(worldTile.x + worldTile.width / 2 - centreX, worldTile.y + worldTile.height / 2 - centreY) });
        }
    };

    // Previews along the camera's path.
    // A view that owes a paced scroll waits for the pages it owes, in order, whatever its own speed says: planned by its speed alone
    // (or skipping the pages it would leave before a preview landed), the one renderer drew the shown page's sharp tiles or pages
    // past the debt, and the view stood at the edge of its pictures (prototype, flick60 on one renderer: a page every 133-184 ms).
    const ahead = Math.min(viewport.height * PREVIEW_AHEAD_MAX_VIEWPORTS, Math.max(viewport.height *
        (input.moving ? PREVIEW_AHEAD_REST_VIEWPORTS : REST_NEIGHBOUR_VIEWPORTS), speed * PREVIEW_LOOKAHEAD_S, Math.abs(owed) + viewport.height));
    const behind = viewport.height * (input.moving ? PREVIEW_BEHIND_VIEWPORTS : REST_NEIGHBOUR_VIEWPORTS);
    const urgent = Math.max(viewport.height * PREVIEW_URGENT_MIN_VIEWPORTS, speed * PREVIEW_URGENT_S, Math.min(Math.abs(owed), viewport.height * 2));
    const top = down ? viewport.y - behind : viewport.y - ahead;
    const bottom = down ? viewport.y + viewport.height + ahead : viewport.y + viewport.height + behind;
    const lowRegion = { x: viewport.x, y: top, width: viewport.width, height: bottom - top };
    const previewPages: Array<{ index: number; gap: number }> = [];
    const route = input.paceRoute;
    // A view the time bound carries moves as the wheel did, several pages a frame, along a route known for the bound's length:
    // the pages next in order were passed before their previews landed, so only the pages it will STOP on in some frame are
    // asked, soonest first, from the first it can still reach in time (a 4.4-page-a-frame sweep shows about one page of every
    // three it crosses). Ordered by when they are due; `gap` (a count, far inside `urgent`) keeps that order and makes them all urgent.
    if (route?.length) {
        // Pages due sooner than a preview lands are not asked (one asked earlier is kept by the layer while the route still
        // shows its page, `stillAhead`): asked, a renderer freed a moment before took them up and the view passed them ~20 ms
        // later (68 of 270 route previews). Then the page filling most of each frame, then the others: the renderers cannot draw
        // every page a frame shows, and a frame mostly drawn reads as a page going by where one with a sliver drawn does not.
        // A preview asked now lands no sooner than the measured latency, nor before the ones already queued have landed at the
        // measured interval: the route's first frame queues eight on one renderer, which then took 200-250 ms where the latency
        // measured before it said ~140, and its pages landed 5-17 ms after their frame or were let go unlanded (white from 0.9 to
        // 1.3 s of a 400-page sweep; counted, 40-41 of 47-48 route previews land in time where 28-32 of 46-48 did). And a frame
        // more: the view may rest on a route page a frame before the bound reaches it (`WheelPace` `rest`), so a page that lands
        // a frame early is shown in two frames.
        const interval = (input.previewInterval ?? 0) * 1000;
        const soonest = Math.max((input.previewLatency ?? PREVIEW_LATENCY_S) * 1000, ((input.previewsQueued ?? 0) + 1) * interval) + ROUTE_LEAD_MS;
        const seen = new Set<number>(), main: number[] = [], rest: number[] = [];
        for (const point of route) {
            if (point.dueMs < soonest) continue;
            const first = Math.max(0, pageAt(stack, point.top)), shown: Array<{ index: number; area: number }> = [];
            for (let index = first; index < stack.rects.length && stack.rects[index].y < point.top + viewport.height; index++) {
                const rect = stack.rects[index];
                const area = Math.min(rect.y + rect.height, point.top + viewport.height) - Math.max(rect.y, point.top);
                if (area > 0 && rect.width > 0) shown.push({ index, area });
            }
            shown.sort((a, b) => b.area - a.area);
            shown.forEach(({ index }, order) => {
                if (seen.has(index)) return;
                seen.add(index);
                // The n-th page asked lands about n intervals after the first: one due sooner is skipped for a later one, or one
                // renderer queued eight, landed the later ones after the view had passed them (61 of 90 cancelled after 166 ms
                // each) and left 1.09 blank·s.
                if (point.dueMs >= soonest + (main.length + rest.length) * interval) (order === 0 ? main : rest).push(index);
            });
            if (main.length >= PREVIEW_MAX_PAGES) break;
        }
        for (const index of [...main, ...rest].slice(0, PREVIEW_MAX_PAGES)) previewPages.push({ index, gap: previewPages.length });
    }
    for (let index = Math.max(0, pageAt(stack, top)); !route?.length && index < stack.rects.length; index++) {
        const rect = stack.rects[index];
        if (rect.y >= bottom) break;
        if (rect.y + rect.height <= top || rect.width <= 0 || rect.height <= 0) continue;
        const remaining = down ? rect.y + rect.height - viewport.y : viewport.y + viewport.height - rect.y;
        if (!owed && speed > 0 && remaining < speed * (input.previewLatency ?? PREVIEW_LATENCY_S)) continue;
        const onScreen = rect.y < viewport.y + viewport.height && rect.y + rect.height > viewport.y;
        const gap = onScreen ? 0 : down ? rect.y - (viewport.y + viewport.height) : viewport.y - (rect.y + rect.height);
        previewPages.push({ index, gap: gap < 0 ? viewport.height * PREVIEW_AHEAD_MAX_VIEWPORTS - gap : gap });
    }
    previewPages.sort((a, b) => a.gap - b.gap || a.index - b.index);
    const previewRank = (priority: TileDemandClass, gap: number): PdfRequestRank =>
        priority === 'visible-hole' ? 0 : priority === 'prefetch' && gap <= urgent ? 1 : 3;
    let neighboursBelow = 0, neighboursAbove = 0;
    for (const { index, gap } of previewPages.slice(0, PREVIEW_MAX_PAGES)) {
        const rect = stack.rects[index];
        const low = lowCoveragePlan(rect.width, rect.height, input.fitWidthZoom, input.nominalDpr);
        if (low.tiledRegions) {
            // A page far longer than wide (a receipt, a scroll) previews only the part near the view, in tiles.
            const area = intersection(rect, lowRegion);
            if (area && low.scale.scale < scale.scale) add(index, area, low.scale, 'low', priority => previewRank(priority, gap));
            continue;
        }
        const previewScale = previewLevelScale(scale.scale, Math.max(rect.width, rect.height), PREVIEW_DIVISOR, PREVIEW_MAX_EDGE);
        if (previewScale.scale >= scale.scale) continue;
        const tile = wholePageTile(rect, previewScale);
        const key: TileKey = Object.freeze({ ...contentOf(index), rasterScaleToken: `${previewScale.token}:page`, ...tile.interior });
        const priority = classOf(index, rect);
        const rank = previewRank(priority, gap);
        const below = rect.y >= viewport.y + viewport.height, above = rect.y + rect.height <= viewport.y;
        const adjacent = !input.moving && priority === 'prefetch' &&
            (below && neighboursBelow < REST_NEIGHBOURS || above && neighboursAbove < REST_NEIGHBOURS);
        if (adjacent && below) neighboursBelow++;
        if (adjacent && above) neighboursAbove++;
        requests.push({ key, text: tileKeyString(key), page: index, tile, scale: previewScale, level: 'low', priority, rank,
            urgent: rank <= 1, adjacent, distance: gap });
    }

    // Sharp tiles: on screen and a little ahead, unless the view moves too fast for them to be seen.
    if (!owed && speed < FULL_RES_MAX_VIEWPORTS_PER_S * viewport.height) {
        const prefetch = tilePrefetchRegion(viewport, input.velocity, false, input.direction);
        const pages: Array<{ index: number; distance: number }> = [];
        for (let index = Math.max(0, pageAt(stack, prefetch.y)); index < stack.rects.length; index++) {
            const rect = stack.rects[index];
            if (rect.y >= prefetch.y + prefetch.height) break;
            if (!intersection(rect, prefetch) || rect.width <= 0 || rect.height <= 0) continue;
            pages.push({ index, distance: Math.abs(rect.y + rect.height / 2 - centreY) });
        }
        pages.sort((a, b) => a.distance - b.distance || a.index - b.index);
        for (const { index } of pages) {
            const area = intersection(stack.rects[index], prefetch);
            if (area) add(index, area, scale, motionScale ? 'motion' : 'exact', priority => priority === 'prefetch' ? 4 : 2);
        }
    }
    // At a stop (no velocity), the order is the one that finishes the view soonest, all of which the layer then asks at once
    // (`tileLayer.ts` settling). The view's sharp tiles go page by page in turn: a page's first tile on a worker pays its load and
    // first render (10-15 + 13-19 ms) and its later tiles follow it to that worker (`pool.ts` homes), so nearest-first sent every
    // tile of the central page before the next page's first, and a neighbouring heavy page started last. A visible page with no
    // picture yet has its preview asked after them while the resting view's hold keeps the old picture over it (`pictureHeld`,
    // `HOLD_MAX_MS`): there it held a worker 35-41 ms and never made the view complete sooner than its sharp tiles did. Measured
    // (investigator S's prototype, 820-page book, DPR 2, four workers): End sharp 90 → 78-81 ms after the press. Where paper is on
    // screen already (a scrollbar drag's release), the preview still goes first: asked after the sharp tiles, the released page
    // stayed paper, then a patchwork of sharp tiles over paper, for 108 ms on one renderer (canvas2d 278, four renderers 76), where
    // first it covers the page in 57 ms (58, 51).
    const resting = speed === 0 && !owed;
    const turn = resting ? restingTurns(requests) : null;
    const previewLast = resting && !!input.pictureHeld;
    const order = (request: PdfTileRequest): number => previewLast && request.rank === 0 && request.level === 'low' ? 2.5 : request.rank;
    requests.sort((a, b) => order(a) - order(b) || (turn ? (turn.get(a) ?? 0) - (turn.get(b) ?? 0) : 0) ||
        a.distance - b.distance || a.page - b.page || a.tile.row - b.tile.row || a.tile.column - b.tile.column);
    return { requests, motionScale };
}

/** Each visible sharp tile's turn within its page, nearest the view's centre first: the resting order takes every page's first
 * tile, then every page's second, and so on. */
function restingTurns(requests: readonly PdfTileRequest[]): Map<PdfTileRequest, number> {
    const visible = requests.filter(request => request.rank === 2)
        .sort((a, b) => a.distance - b.distance || a.tile.row - b.tile.row || a.tile.column - b.tile.column);
    const turns = new Map<PdfTileRequest, number>(), taken = new Map<number, number>();
    for (const request of visible) {
        const next = taken.get(request.page) ?? 0;
        turns.set(request, next);
        taken.set(request.page, next + 1);
    }
    return turns;
}
