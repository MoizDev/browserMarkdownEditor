// Driving a board the way a person does: tools by their buttons, drags at a human pace, and a board built through the app's
// own tools. Toolbox, not a test: a script outside the clone imports these and reads the saved file or the screen.
//
// Why this exists: two fixes for "the selection box is unreliable" were verified on boards seeded with strokes and pictures
// only, pressing on open board, 0-30 ms after a release. A person's board has shapes with no fill round the handwriting, and
// the press was on what looks like blank board inside one. Use `drawHandMadeBoard` and press anywhere that looks empty.

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The visible board's surface box in page CSS px. Board chrome floats over its edges: keep ~60 px clear of each. */
export async function boardSurface(page) {
    const box = await page.locator('.board-viewer-surface:visible').first().boundingBox();
    if (!box) throw new Error('No visible board surface');
    return box;
}

/** Chooses a tool by its bar button (which also hands the board the keyboard), as a person does. */
export async function chooseTool(page, name) {
    await page.getByRole('button', { name: new RegExp(`^${name}`) }).first().click();
}

/**
 * A drag at a human pace: a press, a move every ~16 ms along an eased path for `ms`, an optional rest, the release.
 * `during(k)` runs once the pointer is `at` (0-1) of the way, button still down (a key pressed mid-drag).
 */
export async function humanDrag(page, from, to, { ms = 700, holdMs = 0, button = 'left', during, at = 0.5 } = {}) {
    const steps = Math.max(2, Math.round(ms / 16));
    await page.mouse.move(from.x, from.y);
    await page.mouse.down({ button });
    const started = Date.now();
    let ran = !during;
    for (let i = 1; i <= steps; i++) {
        const u = i / steps, k = (1 - Math.cos(Math.PI * u)) / 2;
        await page.mouse.move(from.x + (to.x - from.x) * k, from.y + (to.y - from.y) * k);
        if (!ran && u >= at) { ran = true; await during(k); }
        const wait = started + ms * u - Date.now();
        if (wait > 0) await sleep(wait);
    }
    if (holdMs) await sleep(holdMs);
    await page.mouse.up({ button });
}

/** One short zigzag stroke from `at`, ~`width` px wide. The Draw tool must be chosen. Returns the box it covers. */
export async function drawStroke(page, at, { width = 42, height = 12 } = {}) {
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
    for (let k = 1; k <= 6; k++) { await page.mouse.move(at.x + k * width / 6, at.y + (k % 2) * height); await sleep(14); }
    await page.mouse.up();
    await sleep(140);
    return { x: at.x, y: at.y, width, height };
}

/** Pastes a `w` x `h` picture through a real `paste` event on the board (it lands in the middle of the view, selected). */
export async function pastePicture(page, w = 240, h = 180, { color = '#d33' } = {}) {
    await page.evaluate(async ({ w, h, color }) => {
        const canvas = new OffscreenCanvas(w, h), g = canvas.getContext('2d');
        g.fillStyle = color; g.fillRect(0, 0, w, h);
        g.fillStyle = '#fff'; g.fillRect(w * 0.1, h * 0.1, w * 0.3, h * 0.3);
        g.fillStyle = '#00f'; g.beginPath(); g.arc(w * 0.7, h * 0.7, Math.min(w, h) * 0.2, 0, 7); g.fill();
        const file = new File([await canvas.convertToBlob({ type: 'image/png' })], 'pic.png', { type: 'image/png' });
        const data = new DataTransfer(); data.items.add(file);
        const surface = [...document.querySelectorAll('.board-viewer-surface')].find(el => el.getClientRects().length);
        const root = surface.closest('.board-interaction-root');
        const target = document.activeElement && root?.contains(document.activeElement) ? document.activeElement : surface;
        target.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    }, { w, h, color });
}

/** `{ total, selected }` from the board's status line (the accessibility mirror), or null. */
export function boardSelection(page) {
    return page.evaluate(() => {
        for (const p of document.querySelectorAll('p')) {
            const match = /(\d+) objects?, (\d+) selected/.exec(p.textContent);
            if (match && p.closest('.board-interaction-root, .board-viewer')?.getClientRects().length !== 0) return { total: +match[1], selected: +match[2] };
        }
        return null;
    });
}

/** The selection once it has stopped changing (a released box's query lands a little after the release). */
export async function settledSelection(page, { quietMs = 450, timeoutMs = 4000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last = await boardSelection(page), since = Date.now();
    while (Date.now() < deadline) {
        await sleep(50);
        const now = await boardSelection(page);
        if (now?.selected !== last?.selected || now?.total !== last?.total) { last = now; since = Date.now(); }
        else if (Date.now() - since >= quietMs) break;
    }
    return last;
}

/** The node records of a saved board's text (one JSON record per line). The save trails the change (up to 3.4 s measured on a real
 * folder): poll the file until it holds what the screen shows instead of reading it once after a fixed wait. */
export function boardNodes(text) {
    return text.split('\n').filter(line => line.startsWith('{"type":"node"')).map(line => JSON.parse(line.replace(/,$/, '')));
}

/** The selection frame's handles in page px: `{ rotate, resize: [8 centres] }`, or null when nothing shows handles (also during
 * a live resize or turn, which hides them). */
export function selectionHandles(page) {
    return page.evaluate(() => {
        const svg = [...document.querySelectorAll('svg')].find(el => el.querySelector('polygon') && el.querySelectorAll('circle').length >= 9
            && el.style.display !== 'none' && el.getClientRects().length);
        if (!svg) return null;
        // The rotate grip is the first circle, the eight resize handles follow it.
        const [rotate, ...resize] = [...svg.querySelectorAll('circle')].map(circle => { const r = circle.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; });
        return { rotate, resize };
    });
}

/** The selection frame as `{ x0, y0, x1, y1, w, h, corner, rotate }` (`corner`: its bottom-right resize handle), or null. */
export async function selectionBox(page) {
    const handles = await selectionHandles(page);
    if (!handles) return null;
    const xs = handles.resize.map(p => p.x), ys = handles.resize.map(p => p.y);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    return { x0, y0, x1, y1, w: Math.round(x1 - x0), h: Math.round(y1 - y0), rotate: handles.rotate,
        corner: handles.resize.reduce((a, b) => (b.x + b.y > a.x + a.y ? b : a)) };
}

/** The board's notices on screen, oldest first (each stays until its Dismiss is pressed). */
export function boardNotices(page) {
    return page.evaluate(() => [...document.querySelectorAll('.board-viewer-notice-dismissible > span')]
        .filter(el => el.getClientRects().length).map(el => el.textContent.trim()));
}

/** The render audit's counters whose name starts with `prefix` (the page needs `localStorage['bme.renderAudit'] = '1'`). */
export function auditCounters(page, prefix = '') {
    return page.evaluate(prefix => Object.fromEntries(Object.entries(window.__bmeRenderAudit?.snapshot().counters ?? {})
        .filter(([key]) => key.startsWith(prefix))), prefix);
}

/**
 * Builds, through the app's own tools, the board a person makes: handwriting with shapes that have no fill drawn round it.
 * Needs a fresh whiteboard open at 100% in a pane at least 900 x 700. Returns where everything is, in page px:
 *
 * - `page`: a default rectangle larger than the view (drawn zoomed out), so the whole board lies on its empty inside;
 * - `outer`: a default rectangle round six strokes; `inner`: a second one nested in it round four of them;
 * - `strokes`: the six, `strokes.slice(0, 4)` inside `inner`;
 * - `picture`: a pasted picture, `pictureRect`: a default rectangle drawn round it;
 * - `emptied`: a default rectangle whose label was typed and deleted again. It looks like any other, and its saved label is
 *   the empty paragraph a shape converted from an old board carries;
 * - `labelled`: a default rectangle labelled "label" in its middle, `labelText`: about where that text is written;
 * - `frame`: a frame, `frameStroke`: a stroke inside it;
 * - `blank`: points that look empty: `open` (on the page rectangle's inside only), `inOuter` (between `outer` and `inner`),
 *   `inInner`, `inPictureRect` (the gap between the rectangle and its picture), `inEmptied` (the middle of `emptied`, where a
 *   label would be), `inLabelled` (inside `labelled`, clear of its text).
 *
 * `picture` and `labelText` are within a few px (snapping; the text's width is an estimate); every other box is exact.
 *
 * Why the two labelled shapes: a fix verified on this board without them passed 30 of 30 boxes and still moved a rectangle on
 * 18 of 25 on a copy of a person's board, whose rectangles all carried the empty label. A label's pick area used to be its
 * layout box, the shape's whole inside.
 *
 * The tool is left on Select with nothing selected.
 */
export async function drawHandMadeBoard(page) {
    const s = await boardSurface(page);
    if (s.width < 900 || s.height < 700) throw new Error(`drawHandMadeBoard needs a 900 x 700 pane; this one is ${s.width} x ${s.height}`);
    const at = (x, y) => ({ x: s.x + x, y: s.y + y });
    const rect = (x, y, width, height) => ({ ...at(x, y), width, height });
    const corners = r => [{ x: r.x, y: r.y }, { x: r.x + r.width, y: r.y + r.height }];
    const figure = async r => { await chooseTool(page, 'Rectangle'); await humanDrag(page, ...corners(r), { ms: 450 }); await sleep(450); };

    // The picture first, while the view's middle is empty, then dragged to its place by its body. Snapping may shift it a few
    // px: `picture` is where it was aimed; the saved file has its exact box (on a fresh board at 100% a node's x,y are its
    // offset from the surface's top-left corner).
    await chooseTool(page, 'Select');
    await pastePicture(page, 160, 120);
    for (let i = 0; i < 100 && !(await selectionHandles(page)); i++) await sleep(50);
    await sleep(900);
    const pasted = await selectionBox(page);
    if (!pasted) throw new Error('The pasted picture never showed its handles');
    await humanDrag(page, { x: (pasted.x0 + pasted.x1) / 2, y: (pasted.y0 + pasted.y1) / 2 }, at(596, 210), { ms: 500 });
    await sleep(900);
    const picture = rect(516, 150, 160, 120);
    await page.keyboard.press('Escape');

    // The page: drawn at a quarter of the size, so at 100% its box holds the whole view.
    await page.keyboard.press('-'); await sleep(350); await page.keyboard.press('-'); await sleep(450);
    const sheet = rect(60, 130, s.width - 260, s.height - 250);
    await figure(sheet);
    await page.keyboard.press('Escape');
    await page.keyboard.press('='); await sleep(350); await page.keyboard.press('='); await sleep(450);

    const outer = rect(40, 120, 400, 330), inner = rect(70, 215, 340, 205);
    await figure(outer);
    await figure(inner);
    const pictureRect = rect(486, 120, 220, 180);
    await figure(pictureRect);
    // Labels as a person makes them: a double-click inside the shape, typing, Escape. The first is deleted again before leaving.
    const emptied = rect(486, 315, 220, 70), labelled = rect(486, 395, 220, 70);
    const middle = r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
    const label = async (r, text, erase = 0) => {
        await figure(r);
        await page.mouse.dblclick(middle(r).x, middle(r).y); await sleep(900);
        await page.keyboard.type(text, { delay: 40 });
        for (let i = 0; i < erase; i++) await page.keyboard.press('Backspace');
        await sleep(250); await page.keyboard.press('Escape'); await sleep(450); await page.keyboard.press('Escape'); await sleep(350);
    };
    await label(emptied, 'ab', 2);
    await label(labelled, 'label');
    const labelText = { x: middle(labelled).x - 30, y: middle(labelled).y - 16, width: 60, height: 32 };

    await chooseTool(page, 'Draw');
    const strokes = [];
    for (const [x, y] of [[130, 265], [290, 265], [130, 355], [290, 355], [130, 160], [290, 160]]) strokes.push(await drawStroke(page, at(x, y)));
    // The frame is drawn round a stroke that is already there: a new frame takes in what it encloses.
    const frameStroke = await drawStroke(page, at(140, 550));
    const frame = rect(60, 490, 220, 140);
    await chooseTool(page, 'Select');
    await page.keyboard.press('f');
    await humanDrag(page, ...corners(frame), { ms: 450 });
    await sleep(450);

    await chooseTool(page, 'Select');
    await page.keyboard.press('Escape');
    await sleep(300);
    return { surface: s, page: sheet, outer, inner, strokes, picture, pictureRect, emptied, labelled, labelText, frame, frameStroke,
        blank: { open: at(520, 520), inOuter: at(55, 190), inInner: at(240, 320), inPictureRect: { x: pictureRect.x + 14, y: pictureRect.y + 14 },
            inEmptied: middle(emptied), inLabelled: { x: labelled.x + 22, y: labelled.y + 16 } } };
}
