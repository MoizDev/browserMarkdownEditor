---
name: pdf-and-drawings
description: PDF and canvas documents end to end — the contained PDFium engine and pool, PDF tile layers, the PDF pane's Original/Text/Annotate routes, editable PDF ink and its saved-source rebind, old boards (.tldraw/.notebook/.tldr: read-only, editable copy) and old-annotated PDF conversion, notebook PDF export, writers, print and capture, canvas document sessions, and the lazy-chunk import rules. Load before touching src/pdf/, PdfPane/PdfTiled*/pdfPaneModule, components/whiteboard/Native*Entry, CanvasPane, whiteboard/host/ (sessions, PDF ink, notebook export), utils/paper.ts or utils/pdfBuild*.ts, or anything a PDF or canvas pane imports.
---

# PDF and canvas documents

Drawing pixels is `rendering-platform` (shared) and `board-gpu-path` (boards). Editing a board is
`whiteboard-editing`. This skill is the documents: where bytes come from, who owns them, how they are written back.

## Map

| Area | Where |
|---|---|
| PDFium engine (committed WASM build) | `src/pdf/vendor/pdfium/` (rebuilt by `build/pdfium/`), glue in `pdf/engine/` |
| Opaque frame that spawns engine workers | `pdf/contained/` (`broker.ts`, `bridge.ts`); worker side `pdf/worker/` |
| The one app-wide pool | `pdf/pool/pool.ts`, reached via `pdf/session/startup.ts` (`getSharedPdfPool`) |
| PDF page tiles (a platform layer) | `pdf/layer/` (`tileLayer.ts`, `texturePool.ts`, `tileMirror.ts`, `versionBridge.ts`) |
| Text, find, selection, links, emphasis | `pdf/text/`, `pdf/overlay/`, `pdf/emphasis/` |
| PDF+ink sessions, hosts, conversion | `pdf/session/`, `whiteboard/host/*Pdf*`, `whiteboard/host/pdfInk*` |
| Writers (save, rotate, notebook, unsigned copy) | `pdf/writing/`, `utils/pdfBuild*.ts`, `utils/pdfWrite*.ts` |
| PDF pane (React) | `components/PdfPane.tsx` → lazy `PdfTiledSurface` (Original), `PdfTiledTextSurface` (Text), `whiteboard/NativePdfEntry` (Annotate) |
| Canvas pane | `components/CanvasPane.tsx` → lazy `whiteboard/NativeCanvasEntry` |
| Board format and model | `whiteboard/format/` (binary `.drawing`, `NATIVE_VERSION`), `whiteboard/model/` |

**File kinds** (`utils/fileTypes.ts`): `.drawing` is the native binary board and must never be decoded as text;
`.tldraw`, `.tldr` and `.notebook` may hold legacy JSON, opened through the governed legacy mapping
(`whiteboard/host/legacyAcquisition.ts`) and ALWAYS read-only: an old board is never written (see Legacy boards). A PDF's role (plain, annotated,
notebook export) is read from its attachments, never its name. pdf.js and tldraw are gone; no reader or writer may
come back to either.

## Engine

- A vault that holds PDFs boots the broker frame and one render worker at idle (`pool.warm`, from
  `pdfSurfaceModules.warmPdfOpenPath`); that worker is exempt from the 60 s no-visible-document retirement until a
  document opens on it, for at most 5 min. Measured: ~77 MB (one renderer process) plus ~12 MB elsewhere.
- One engine ships: the committed from-source build, loaded the same way in dev and production.
  `build/pdfiumAssets.ts` serves/emits it at `pdfium/<buildId>/` and fails dev and build on any byte that differs from
  `manifest.json`. Swap engine files and manifest together, never edit them, never add a parser fallback: a load
  failure is `EngineBroken` with a truthful message. Its glue/WASM load only when a PDF first opens.
- Native symbols are lint-checked against `pdf/engine/pdfium/exports.json` (`bme/pdfium-boundaries`).
- The contained frame only creates and watches workers; each page talks to its worker over a direct `MessagePort`.
  Vault teardown invalidates in-flight acquisition before an old worker can publish into the next vault.
- Pool/native replies are privileged input: geometry and affines, text schema, links/outline, attachments and writer
  replies are validated fresh (`pool/validation*.ts`). Events are hints. Only definitive raster failures poison
  raster; cancellation, worker death and `FontPending` do not.
- A dead native instance (abort, e.g. the render role's 1 GiB cap, or a trap) is `WorkerDied`, never `EngineBroken`:
  the worker client crashes and respawns a worker that replies so, blaming only the culprit request (bystanders carry
  it as `cause` and are requeued unblamed). Wasm memory never shrinks, so a slot is weighed against its BASELINE, the
  worker's heap after each one-time document cost it paid (open; the structure tree, read whole at a document's first
  TEXT read; emphasis clone), which any replacement pays again (`pool/routing.ts`).
- **Drawing never reads the structure tree.** A page's language matters only to a non-embedded font whose substitute
  depends on it (`pdfFontDependsOnLanguage`), so a source is "checked" (each page's language looked up, as before) only
  once the font bridge is asked for such a font: unchecked, it maps none and the operation reruns on a checked document
  (`LanguageNeeded`, also mid-render). Emphasis reads glyphs without structure (`text(page, false)`). Measured, biology
  book: a worker that only draws holds 32 MiB after its open (was 412, its first tile 1.6 s later).
  A checked page's language (`pageLanguage`) is that of its text in NON-embedded fonts only: each such text object's
  marked-content id, up PDFium's per-page tree to the nearest /Lang (its kids on other pages are empty entries: skip
  them; reading them as damage once gave no multi-page book a language), else the catalog's /Lang (`catalogLanguage.ts`,
  read once per source, off the native chain: `PdfLanguagePendingError`, which the worker awaits and reruns). Languages
  compare by the region they pick (`pdfFontLanguage`: `ja` = `ja-JP`); only two regions conflict (English words or
  untagged text follow the page's one region); a page with no such text (`ANY_LANGUAGE`) restarts nothing. A page
  whose tags pick NO region (none, `en`, two regions) takes one from its non-embedded text's script (`pdfScriptLanguage`,
  read from a text page only then): PDFium maps an Identity-ordered CID font with a Latin charset, so Arial Unicode MS
  got Latin-only Noto Sans and every ideograph was blank; Latin-only text stays without a language. The bridge
  names each face by family AND payload (`fontBridge.ts`): PDFium caches faces by that name while any document on the
  worker uses them, so a family's first substitute stuck to every later document.
- **Routing** (`pool.ts` `pick`): text and side work (`TEXT_OPS`: text, find, links, probes, outline, attachments,
  Annotate's inspections) goes to ONE text worker per document, never a page's home while another worker is live (idle,
  it may take a wanted tile when every drawing worker is full). A page's first job goes to the least busy drawing worker
  that has OPENED the document (warm-first: a new worker is pre-opened, `preopen`), its later jobs to that worker for
  `HOME_MS` (it still has the page loaded: `PDF_PAGE_WINDOW` = 3 pages either side). A page's image regions come with its
  tiles until one has brought them (`withRegions`; no separate round trip, no tile waits for another's). Hashed homes made one worker draw 90-97% of a fling's tiles.
- **Replacement is make-before-break** (`replace`): busy past baseline + 256 MiB (min 512, max 640: 128 under the hard
  line, room for the replacement to open), a fresh worker opens what the old one serves (a text worker's also reads the
  structure, unless no other worker draws: on the 1-worker profile the fresh one draws at once) while the old one draws
  on, then the old one drains (no new work, retired once idle); past 768 it drains at once; past 512 it takes on no new
  document cost (`admits`). It may run beside maxWorkers, one at a time: the frame runs at most `PDF_FRAME_WORKERS`
  (4 render, 1 replacement, 1 writer) and render workers stay one under it (`canSpawn`), or a save's writer is refused.
  Drained first, a replacement took 1.9-3.6 s to its first tile: the 2 s frozen pictures of the 1- and 2-worker profiles.
  Idle workers are shed for memory only at REST (for 1 s no wanted work and no priority-2 tile: a moving view asks for
  most of its tiles ahead of itself), drawing workers first and most reclaimable first, replaced at once while their
  document is in use; a shown document's text worker is kept through rests and the budget (re-reading the tree is 1.6 s).
  Drawing workers (80-115 MiB each after a 50-page fling) get the budget less the text workers' heap (a text worker
  drawing alone after the 20 s idle retirement still counts as one), never under 192 MiB (`drawingBudget`); a worker is
  grown only if what the document's drawing workers hold fits that, and not before one has finished a page (`roomFor`).
  A slot's engine figures (heap, baseline, drain) are forgotten only when its generation changes (`syncGeneration`), never on an error's name: a request that expired still queued leaves its engine running.
  A preempted job waits for its worker to rest before it goes back, timed from the preemption (`preemptLower` claims the slot),
  and a wanted job preempts only on a slot it can go to (text work: its document's text worker). Preempted for a text request
  that could never use that slot and let straight back, a tile was preempted 58,680 times in microtasks after a worker hang
  and the page froze for good (4 of 7 runs).
- **A stalled worker is routed around.** `WorkerClient.silence` is how long a worker with work sent to it has said nothing; a
  drawing worker answers every tile step (a page's first touch 4-5 ms, ~200 ms on a machine too loaded to start a worker in
  29 s), so past `STALL_MS` (1 s) it is stuck in one native call: it takes no new drawing while another worker can, and the
  tiles a person waits for move off it (`moveOffStalled`); the host's watchdog kills it at 20 s. A text worker is not so quick
  (a structure read is 1.6 s in one call, Annotate's inspection says nothing for up to 2.1 s), so text work never moves; but a
  stalled worker never takes a NEW text role (`textSlot`): its tiles moved, it looked idle, and Annotate waited 12 s on it. With
  ONE drawing worker, a stall in a tile with wanted tiles stranded behind it starts a stand-in (`standIn` → `replace`, once per
  page a minute): what waits on the stalled one goes back to wait for the stand-in (left there, its requests held the 2-core
  governor's permits and the stand-in could not open the book), and the stalled one drains and retires without the watchdog
  (1-worker profile, one held 25 s in a 60-page swipe: sharp 134 ms after the stop instead of 20 s). A cancelled request gives
  its CPU permit back at once when its worker holds another (`platform/workers/client.ts`: a worker runs one thing at a time).
  Before, one hung worker of four took 8 permits (the governor gives 6), every other worker waited 16 s, and a 60-page swipe
  arrived 3.7 s late (42 pages behind), blurred under "Still drawing" until the watchdog; now sharp 101-118 ms after the stop,
  with no freeze over 50 ms on the screen (the paced wheel's time bound, `MAX_LAG_MS`, moves on past the page that stuck).
  The watchdog's kill of a serial worker (`WorkerSpec.serial`: a PDF worker runs all but `PDF_CONCURRENT_OPS` in order)
  blames only the request it was running (`WorkerClient.running`); the rest waited behind it, bystanders: blamed, a page that
  hung every worker failed the page on screen queued behind it ("Page 200 could not be drawn"). Any other crash with no culprit
  gives what it settles one shared cause and counts once per page and per document (`firstOfCrash`): counted per request, two
  tiles of the page on screen quarantined it at once after a hang on the 1-worker profile.
  A worker is stateful: every request relying on its open documents is bound to the generation they were opened in
  (`RequestOptions.generation`, `slot.generation`), so a replacement never receives one: it settles `WorkerRestarted` and
  is requeued through `openOn`.
- Share opens, font and region work across waiters; keep priority-zero close and bounded page windows. Recovery is
  bounded; Retry is source-scoped (`retryPdfPool`). Never inflate credits/caps to hide a refusal.
- Fonts are the 14 pinned payloads in `vendor/pdf-fonts` (`pdf/fonts/catalogue.ts`). Profiles hash approved ids plus
  actual SHAs; a font epoch change revokes models, tiles, find, selection and capture. Known charset beats a
  conflicting language, a CJK family beats both; with no region known, hangul picks KR (the only payload with it),
  kana JP, other CJK (ambiguous Chinese) SC; a page with no CJK text in non-embedded fonts stays without a region.
- `pdf-lib` is allowed only in lazy metadata/writer work, never reader startup.

## PDF tiles (`pdf/layer/`)

- **What is asked, in what order** (`tileDemand.ts` `planPdfTileDemand`). Two tiers: **page previews**, ONE engine request per
  page at about exact/4 (longest side ≤ `PREVIEW_MAX_EDGE` 1024; `wholePageTile`, key `level:N:page`; a page longer than 16:1
  keeps tiled low previews), and **sharp tiles** at the exact scale. A pure scroll rasters at the exact scale; the quantized
  motion levels are only for a zoom still changing (`zooming`, 300 ms after its last step): at a motion level every tile was
  re-rastered at rest. Previews are planned for the visible pages and the pages the camera reaches within 0.6 s at its own
  velocity (`ViewState.velocity`; 1.5 viewports ahead at rest, 12 at most), skipping a page that leaves before a preview could
  land (by the layer's measured preview latency, `previewLatency`: a fixed 0.1 s skipped the page entering the screen at a
  swipe's start, whose preview lands in 31-53 ms on four workers; a preview let go before it landed counts as taking at least
  its age, or the measure kept only the quick ones). Ranks: a visible page with nothing on it (under a held picture at rest, after the visible sharp tiles: Issuing) → previews reached within 0.4 s → visible sharp tiles → other previews → sharp
  tiles ahead. A preview the motion reaches soon is `urgent`: sent at priority 0/1, never the pool's preempted priority 2, and
  its CPU bytes asked as need, not prefetch. No sharp tile starts above `FULL_RES_MAX_VIEWPORTS_PER_S` (3). Measured on the
  820-page book: a whole page at exact/4 costs the same 13–23 ms cold as the old 512-px preview and is ~3x sharper.
- **A wheel scroll moves in the frame, resampled to frame time** (`platform/render/wheelResample.ts` `WheelResample`, both views):
  the event records its delta at its time; each frame shows the wheel's cumulative curve read at the frame's rAF time less a delivery
  delay learned per swipe, interpolated between events and never read past the newest one (nothing is predicted). The delay starts as
  the first event's age (it moves the view in the frame it reaches), grows when an event turns up too late for a frame (by at most
  1.25 frames past the swipe's quickest delivery, a cap that binds the start's own age too: a swipe that began behind a busy main
  thread shows its burst at once instead of trailing by the wait) and relaxes after 1 s with no such event; under a pixel left is
  shown at once. `take` runs in EVERY frame while the swipe is `live` (motion not shown, or its last event under 50 ms old) and the
  view asks for those frames: the frame that lacked an event is what teaches the delay, and run only while motion was pending it
  missed the late events whenever a frame had shown all it had. Event times are the stamps steadied to the
  stream's own interval: raw, a busy machine's ±3 ms stamp jitter turned even one-a-frame delivery into uneven steps. Why: events made
  16.7 ms apart reach the page rAF-aligned, and where their arrival straddles a frame boundary a frame gets two and the next none
  (596 / 0 px at a steady ~300 on canvas2d, 11 % of a swipe's events; a 120 Hz screen fed 60 Hz events beats the same way). It costs
  at most a frame at a swipe's end, only where delivery was late. Then:
- **A wheel scroll is paced by the pictures** (`wheelPace.ts` `WheelPace`; Original's `PdfTiledView` wheel and Annotate's board
  wheel through the backdrop's `WheelPacer`, `attach.ts`): it carries the view only as far as at least a third of a viewport of
  some page with a picture (`picturedPages`, failed pages count) stays in view, slowing as it nears that edge rather than stopping
  dead; the rest is OWED and paid per frame as pages land (at most a viewport a frame beyond the wheel's own step). The pacing is
  BOUNDED IN TIME (`MAX_LAG_MS`, 500): the view is never short of where the wheel had asked it to be that long before (read
  along the wheel's path between the frames it asked at: 500 ms is 30 frames, and read frame by frame vsync jitter made every
  second step nothing or double, 10-34 of 71 frames of a sweep), so it
  arrives at most that long after the last wheel event, whatever the renderers manage; past it, the view moves as the wheel did,
  through pages with no picture yet, and draws where it lands, as Chrome's viewer does (bounded by pictures alone, a 400-page
  sweep glided on 4.5 s after the input on four renderers, 8.5 s on one; then 0.56-0.59 s; shed, below). Held 250 ms with nothing landing
  (held = the step actually taken, after the bound: a view the bound carries is never held), the bound shortens to
  the lag the view has then, read along the wheel's path (`askedAt`): it moves on along the wheel's own path, never a viewport a frame (white pages a stride a frame read
  as a still screen). On bare paper (no pictured page under the view) it keeps the wheel's own pace and pays nothing. Once the
  bound has carried the view, the pacer's `route()` (the bound's next 500 ms of tops, each with when it is due) replaces the
  preview plan (`paceRoute`, `tileDemand.ts`): only the pages the view will stop on in some frame, the one filling most of each
  frame first, from the first a preview asked NOW can still reach: no sooner than `previewLatency`, nor than the previews already
  queued take to land at `previewInterval` each (`previewsQueued`; the latency measured before the route's first frame queued
  eight said ~140 ms where they took 200-250), plus a frame (`ROUTE_LEAD_MS`, the view may show it a frame early), the n-th no
  sooner than n landing intervals later (`previewInterval`, measured while the renderers are busy); a queued preview is kept only
  while it can still land, in ask order, before the route's last frame on its page (`routeQueue`; else it only delays the rest),
  and a landed one while the route still shows its page (`stillAhead`). And while the bound moves the view a viewport or more a
  frame (no two frames share a page, so a page is on screen ONE frame, and a preview a few ms late is never seen), the view
  RESTS on a page that has a picture (`rest`): the nearest top at which such a page fills the view, never short of the bound and
  at most a frame ahead of it, so a drawn page shows in up to two frames, never a still screen longer (slower, frames share what
  they show and resting would stutter). A frame there with NO picture in view never repeats the last one's screen (`unstill`):
  wholly inside an undrawn page (1.9 viewports tall at fit width) every such frame is the same white pane, and a step near a whole
  number of strides (the shed's ~8.8) kept that phase for 3-4 frames, a still screen then a 22-31-page jump (one renderer, DPR 1,
  canvas2d, 2 of 9 sweeps; Chrome's worst 17.6), so within the same window it shows a page gap a sixth of a viewport from where the
  last frame showed one; any other frame moving a viewport or more over white (the wheel's pace on bare paper, the lag growing
  back, a view its own pace carried past the rest window: kept to it, a spin-down repeated a white pane once a run) holds back
  by up to half its step to do the same, never short of the bound (a spin-down's ~2 strides a frame: 67 ms, 6 pages, 5 of 28),
  never ahead (carried past the first page drawn under it, the view stayed on bare paper to the end), and pays
  it back the next frame (`heldBack`: kept, bare paper never pays it, ~25 ms later arrival); never on the frame that arrives.
  One renderer, 400-page sweep: a drawn page in 58-74 of ~89 frames instead of 13-41, blank·s
  0.23-0.44 instead of 0.69-1.05 (four renderers 0.06-0.12 instead of 0.15-0.21; DPR 1 and 2, both backends), arriving as before;
  velocity jitter p95 1.0 there (0.2-0.4 before; Chrome's viewer 12-30, which shows its pages at ~10 fps in 9-26-page jumps). Without the route the sweep was
  white from 0.8 s to 2.1 s (blank·s 1.19 on four renderers, 1.16 on one).
  **The lag is SHED under a steady wheel** (`SHED_RATE`, `steady`): once the bound carries the view and the wheel moves a viewport
  or more a frame without slowing or speeding up (over the last 150 ms it went 0.9-1/0.9 as far as over the 150 ms before, and
  for a whole 150 ms, counted off the wheel's own motion from before the bound carries the view: a constant spin ~1.0, a flick's
  momentum ~0.77, never more than 0.86 measured; one frame with no upper limit read a hard swipe landing on the last one's
  momentum as steady, its fast start against the old tail, and counted only once the bound carried, a steady sweep shed ~150 ms
  later and its catch-up whited out, 3 of 26 on one renderer), `lagBound` falls by a ms a ms (the view at twice the wheel's pace) to
  NOTHING: the bound is the wheel, and the view rests a frame BEHIND it, on a drawn page between where the bound was a frame ago
  and where it is (never ahead: it would overshoot the stop), else shows the wheel's top. Trailing there buys no pictures (the
  renderers' rate, not the lag, sets how many frames show a drawn page); it only arrived late: 0.55-0.58 s after the last wheel
  event at DPR 1, where Chrome's viewer arrives 0.03-0.09 s after it. The route's lead then comes from the wheel's pace
  (`route` reads tops a frame apart off its last 150 ms for the bound's old 500 ms, each due at the LAST frame it may show, as
  a top ahead of the bound was), and only while the wheel stepped this frame or the last (`performance.now()`): the view, caught
  up, often owes nothing, and with no route the layer let go of every routed preview (blank·s 0.55-0.63 instead of 0.3-0.4);
  past the stop it held the renderer from the page the view stopped on. So the layer lets go of an unlanded preview asked while
  the route was read ahead (`PaceRoutePoint.read` → `Entry.routed`) once no route keeps it, unless its page is on screen (kept
  for the motion's look-ahead, those past the stop left the arrival page paper 100-118 ms on one renderer); one a route of asked
  tops planned keeps the look-ahead (that route ends with the debt while a flick goes on). A shed scroll survives a frame with nothing owed (`show`) until the wheel
  pauses 50 ms (`WHEEL_STREAM_GAP_MS`): restarted, it crawled at the pictures' pace again. Every shed step goes through `frame` (never
  the follow-exactly path: that skipped `frame`, whose time the route's dues read, and once previews landed past the wheel the
  route ran 70-230 ms late and one renderer's sweep went by as paper, blank·s 0.65); a wheel turned back ends it even owing nothing. And shed, the wheel is not resampled
  (`unresampled()` → `WheelResample.flush`): even steps are invisible at several pages a frame, and the resampler held the last
  event (or 2-3 % of it) a frame. A flick keeps the full bound (on one renderer its paced view trails ~0.4-0.6 s and the
  renderers catch up as it slows; shorter, it went onto bare paper). **A shed scroll ENDS when the wheel slows** (`unshed`: its
  300 ms pace under 0.8 of its fastest 300 ms since shedding, or under a viewport a frame) and the lag GROWS BACK at 0.5 ms a ms
  (`REGROW_RATE`; the bound reads the path at half pace, the scroll kept like a shed one): shed through the slowdown of a
  free-spinning wheel left to spin down, the view sat on the wheel as it passed whole page strides a frame, white at one place
  (66-67 ms freeze, 6.1-page jump, 3 of 3 runs, one renderer); the full bound back at once left the view standing at its pictures'
  edge (233 ms). 300 ms windows because one late event moves a 150 ms window ~11 %. `rest` applies only while the bound LEADS
  the view (regrowing, the view starts at the wheel and its pictures can carry it past the bound: resting on its own top, it
  stood still at their edge instead of easing toward it). `unresampled(now)` holds only while the wheel
  goes on (a caught-up shed scroll lasts until the next event). Measured, 400-page sweep, 36 runs (DPR 1 and 2, both
  backends, 4 renderers / 8 GB / 1 renderer): arrives 33-62 ms after the last wheel event instead of 551-575 (Chrome's viewer
  27-93 at DPR 1, 770-905 at DPR 2), sharp 121-161 ms after it instead of 623-652; back to back, blank·s the same or lower (one
  renderer 0.17-0.35 vs 0.21-0.33, four 0.076-0.086 vs 0.078-0.090) and as many frames show a drawn page. The cost: shown
  unresampled, a frame the input skipped repeats (one screen-measured 67 ms hold in 36 runs; Chrome's viewer holds 67-100).
  With pictures all the way, and a quarter viewport beyond the wheel's step to spare, it
  follows the wheel exactly (followed right to the edge, it held a frame and jumped two: jitter p95 16 on four renderers). Keys, the scrollbar, links,
  find and zoom are never paced, and any camera move it did not make ends the debt, as do a press and a wheel turned the other way
  (a finger on the trackpad stops momentum, and no event says so: paid on, a swipe back went on the old way by what the view
  trailed), and so does the pane's `cancelViewWork` (hidden: unpaid, it said interacting while hidden, which holds the governor's
  recovery, and scrolled 17-19 pages by itself once shown). Only owed wheel steps count as the wheel's own step at the next frame. Why: a hard flick asks ~120 pages/s and one
  renderer draws 35-40 previews/s; moved anyway, the view crossed white pages one stride a frame, which the screen shows as a
  freeze then a 5-10-page teleport (Chrome's viewer trails its flick by up to 15 pages instead). The owed scroll is motion for the
  plan (`owedScroll`): previews as far ahead as the debt, in order, no "leaves before it lands" skip, no sharp tiles; and a wheel
  is motion from its first event (`isInteracting`, 34 ms).
- **Issuing** (`tileLayer.ts` `prepare`): `RASTERS_IN_FLIGHT` (8) moving or not (3/4 left the layer full in ~90% of prepares),
  except a SETTLING view's (at rest, or under 1 viewport/s) visible sharp tiles: all asked at once, off-view work yielding to them
  (a slow tail keeps its wanted previews ahead), never on the frame of a jump (`ViewState.jumped`: the rest go a frame later, unless
  the next input moves on; issued on it, a sweep's first event left 25 tiles holding every worker from the previews ahead). At rest
  (no velocity) the plan orders the view's sharp tiles page by page in turn (a page's first tile pays its load on a worker, later
  ones follow it there), and a visible page's preview goes after them only while the hold keeps the old picture over the view
  (`pictureHeld`: End, a page number, a link); where paper shows already (a scrollbar drag's release) it goes first (after them,
  the page stayed paper, then a patchwork of sharp tiles over paper, for 108 ms on one renderer, 278 on canvas2d, 76 on four;
  first, it covers the page in 51-58 ms);
  an in-flight preview whose page is on screen or still ahead is never cancelled by a window that flapped, and one that LANDED
  for such a page is uploaded first, never dropped unuploaded (left out of the plan as "leaving soon", it was thrown away as
  `fallback:raster-unused` and its page crossed the screen as paper: 82% of the view blank at a swipe's start), and so is one
  already RESIDENT for such a page while moving; an in-flight prefetch the plan now wants is PROMOTED to the wanted priority
  (`PdfTileProducer.promote`, required so no wrapper drops it: preempted at priority 2, a job waits for its worker to be quiet,
  which a fling never is; ~73% of one renderer's excess blank); a refused upload
  stops the frame's uploads, never its raster requests; previews get an upload grant (2 a frame) and visible sharp tiles the
  rest grant (`REST_EXACT_UPLOAD_BYTES`: 24 tiles at rest, 8 below 1 viewport/s, so no frame of a motion carries more), which
  also covers a tile whose claim the frame refused for room, never for time (`budget.upload.remainingBytes` is live: it counts
  what the device reported, a grant's uploads too). canvas2d gets the same through `host.imageReady(image, urgent)` (24 tiles
  at rest, 8 moving, `rendering-platform`). While moving, a page shows ONE level: its preview until its visible
  sharp tiles are all in (no sharp/soft checkerboard); canvas2d draws the admitted ones BENEATH the opaque preview meanwhile,
  because it makes an image resident only by drawing it (hidden, the same 8 were admitted every frame and none stuck: sharp 134 ms
  after a fling's stop against WebGL2's 0). A view is sharp once every visible exact tile is drawn, moving or not.
- **Memory**: previews not planned are kept least recently used first up to `PREVIEW_KEEP_GPU_BYTES` (48 MiB) /
  `PREVIEW_KEEP_CPU_BYTES` (12 MiB, canvas2d: its whole CPU pool is ~70 MB), so a page seen this session comes back at once; previews are page visits for
  PDFium (~1.1 MB each until the document closes), so look-ahead stays short. They are the layer's own idle room: a preview AHEAD
  whose prefetch upload is refused releases kept ones first (a 64 MB pool refused 95 such uploads in one fling while 48 MiB of
  pages passed stayed resident). A texture the picture waits on asks quietly, then takes only the bytes it needs from the layer's
  own room (`reclaimFor`: kept previews LRU, unplanned sharp tiles, then planned ones farthest first), and only then asks as need:
  dropping every off-view texture at once threw away the landed previews of the next pages (one renderer, flings50: 19 drawn
  twice). At rest the previews of the pages a swipe's first wheel event reaches, two each way (`REST_NEIGHBOURS`, 3.5 viewports),
  are in the working set (`adjacent`, asked as need): the next motion's direction is unknown, that event alone moves ~3.4 viewports,
  and asked as prefetch on a low-memory profile the second page was refused and the paced swipe waited ~100 ms for it. At rest,
  sharp tiles no plan wants and more than a viewport from the view are dropped (`trimAtRest`; a fling left ~162 MB resident at rest).
- A tile owns a GPU texture taken from the layer's pool (`texturePool.ts` `take`/`release`, at most 8 free, cleared at rest);
  its CPU bitmap lease is released once GPU-resident.
  `evictGpu` clears the free pool, then off-view and other-scale tiles, farthest first; a tile on screen or drawn by
  the last prepared frame stays. `releaseGpu` releases every page texture at once.
- An opaque one-colour tile (blank page: the producer scans every raster, `pdfTileUniformColour`) is, on a device, a
  1x1 texture of its own bytes (`Entry.solid`, `tile-upload:solid`): no tile-sized texture or upload (doc12 zoom:
  34.9 → 19.6 Mpx). Opaque only, so it samples what a textured neighbour does; canvas2d, mirrors and bridges keep the bitmap.
- A visible tile reserves its CPU bytes `{ quiet: true }` first, frees the layer's own idle tiles, prefetch and covered
  stand-ins (`evictUnneeded`), and only then asks as need: the governor cannot evict a pane mid-frame, so a first ask
  as need counted the layer's own room as pool pressure and stepped canvas2d quality down on a fast scroll.
- A bitmap waits for the view's mirror only while the mirror can be made: a mirror trimmed and waiting for room
  (`mirrorTrimmed`) releases the uploaded bitmaps, which were that room (the view keeps its older mirror).
- A tile rejected by a cancellation (`isCancellation`: the pool's `'Cancelled'`, e.g. a recycled worker, or an
  `AbortError`) is removed unmarked and asked for again, never failed with "could not be rendered".
- The pane's notice bar offers **Retry** (reloads the document) only for a failed page or an error notice, and the
  post-retry note clears on the next sharp frame (`clearRetryNotice`). Render status (memory, canvas2d, pinned) and a
  degraded page (`pageQuality`, e.g. a missing JBIG2 image) are never shown: `PdfTiledView` passes no `onNotice`
  (`rendering-platform`), and `pageQuality` reaches only the reader status. Failed pages are those ON SCREEN (`failedPagesOnScreen`, read per present), never a sticky session notice; "Still drawing" (no
  progress for 2 s, `pageStatus.ts`) passes by itself and has no button.
- A failed tile the current plan still asks for is settled coverage (`failedBoxes`): counted as missing, a page that
  could not be drawn held back every present (a scan of 12 OOM pages never showed paper). Links and mirror text load in
  the background and never raise a dialog; only text a person focused may.
- **A moving view asks the workers for pixels only.** Everything else a page needs (links, mirror text, Word emphasis
  probes, thumbnails) is asked for once the view rests: the frame's `moving` is false, which the scheduler frames 100 ms
  after the camera's last change (`PdfTiledView` `pageWork`), and its own tiles have landed (or 0.4 s). The one
  exception is Word emphasis ON, where the probe decides the pixels: pages are probed while the view draws them
  (`pdfEmphasisMotion`: slower than `FULL_RES_MAX_VIEWPORTS_PER_S`, or stopped), never while it passes them; probed
  only at rest, every page a reading-pace scroll reached was drawn plain and turned bold after the stop. Annotate's
  backdrop passes the same motion and, like Original, rests only once its tiles land (`notePresentation`) or 0.4 s:
  a swipe's first wheel event moves over half a view, which the camera frames as a resting jump. A moving view only
  places what is loaded. Measured,
  50-page fling: 135 such dispatches against 451 tiles, almost all preempted. What depends on the page and goes to the
  pane or App (status, quality, capabilities) follows the page the view RESTS on (`settledPage`); the page box and zoom
  percentage read stores (`pdfLiveValue.ts`), not view state (the view rendered 701 times and App 123 in that fling).
  "The page" is `pageInView` (`platform/render/camera.ts`) in every view and indicator (page box, bubble, thumbnails, the
  agent's page, the resting page): the page filling most of the view below its insets. `pagedPosition` is only the anchor
  a position restores from, read and placed at the top of the uncovered area both ways (Original's 16 px inset, Annotate's
  104 px, one shared stored position); read at the camera's edge, Annotate named the page above the one jumped to.
- The emphasis controller notifies only when a verdict, `enabled` or the font epoch changes (never per visible-page
  change or probe start), and while Word emphasis is off probes only the page the view rests on, for the toggle's
  availability and reason; Annotate's backdrop reports that toggle only at rest too. Each probe renders on the emphasis clone (~83 MB of worker baseline on the 190 MB textbook).
- Zoom deliberately holds rasters during the gesture (`ZOOM_GESTURE_HOLD_MAX_MS`, 48 ms): rastering through it cost
  about 10x the PDFium CPU.
- Tiles mirror into the session (`tileMirror.ts`): pixels belong to the document session, not the layer. After a
  byte-generation change, `versionBridge.ts` shows old mirrors as non-current stand-ins; cover "Updating" until a
  current, complete, sharp frame presents (sharp at the governor's granted quality, `rendering-platform`; the same for
  Annotate's own cover, `nativeViewLease.ts` `certifyPresentation`, and the rotation stand-in). Never replay a raw frame
  or accept a stale geometry proof. That frame is proved on the backend that presented it (`coverage(view, backend !== 'canvas2d')`): a WebGL2 tile drops its bitmap
  once uploaded, so a canvas2d proof never passes there, and a board covered at a bridge's expiry stayed under
  "Updating PDF view…" for good. An expiry over pages already shown sharp covers nothing (`inkBackdrop.ts`).
- Until its first present, `PdfTiledView` lays blank paper (`.pdf-tiled-paper`, `pagePresentation` boxes) under the
  canvas, so the picture lands in place; PDF wait labels (`.is-waiting`) fade in only after 400 ms.
- The wheel (and ctrl+wheel pinch) is taken on `.pdf-tiled-content`, not the surface: links are overlay buttons.
- The vertical scrollbar (`PdfScrollbar`, Original and Annotate) is drawn by the app over the camera, never a native
  scroller: a spacer as tall as the 4,415-page book at 200% (~14 M CSS px) nears Chrome's element cap and loses
  `scrollTop` precision, and a rail's scroll events echo into the camera. Its thumb is a function of the camera (Original:
  `persist`; Annotate: `lease.subscribeFrame`), a drag sets the camera from the pointer, and its pointer events stop at it
  (`textInput.ts` captures the content's pointer). Annotate forwards a wheel over it to the board's interaction root.
  The thumb is hit across the bar's whole width; while held the bar stacks above the find bar and the board chrome (its
  page bubble), and Annotate's board chrome sits 16px from the edge beside it, as Original's controls do.
- **The table of contents** (`PdfContents`, Original only) lies OVER the left of `.pdf-tiled-content` and widens the camera's
  left inset (`PdfTiledView` `contentsInset`/`applyInset`, a mutable `insets` behind a stable constraint, so the pane's services
  never change); it never resizes the content. Resized, the canvas went through the platform's resize bridge: the old-size canvas
  stayed ~5 frames (80 ms) and closing the sidebar showed a 258 px strip of empty pane; as an inset a toggle or a drag is one
  camera step drawn in the frame that shows the sidebar move (sharp 66-79 ms after, both backends). Anything else docked beside
  the pages should do the same. The outline is read once per document by its text worker, only after the view first rests;
  the highlight is re-read when `livePage` changes and at rest (`contentsRest`), at most every 100 ms, never per frame, at the
  page under the reading line (`contentsPort.point`), never `livePage` itself: the page filling most of the view is often not it.
- `drawnPageRects()` lists pages painted at least once at the current source and layout; a board over the PDF claims
  only those as opaque (`board-gpu-path`).
- PDF Text uses the same source and pool without mounting Original's compositor. Word emphasis stays in the original
  page view; Text is an explicit separate action, never OCR.
- **Word emphasis** (`pdf/emphasis/`) strokes the prefix words' whole text objects on a disposable clone and copies that
  raster only inside the prefix glyphs' cells, minus GUARDS: every other glyph's ink near a cell, grown by its stroke
  and one device pixel at the plan's own scale (`plan.ts`, `collision.ts`; the composite refuses another scale). Never
  reject a word because a neighbour reaches its cell: a cell runs to the next glyph's origin, so that rejected 327 of
  327 words on a Times page and left every page of OpenStax Biology unavailable. Text the stroke cannot thicken (Type 3
  glyphs, as in the Oxford textbook; text under a scan) changes no pixel, and the probe says so (`no-visible-change`).
  A page whose every thickened object is Type 3 (`objects.type3`: embedded, no /BaseFont, no /Flags, `pdfium/text.ts`) is
  answered `type3-glyphs` from its text, unrendered (it was ~3 full-page renders per resting page there); fonts may only
  ever answer "unavailable": "supported" always needs the render proof. `pdf-emphasis:probe:*` audit counters count both.
  Annotate's header toggle reads the same per-page verdict, reported by its backdrop (`onEmphasis`).

## Source, authority and lifetime

- The first page is drawn from a nameless `slice()` of the disk snapshot File (the worker envelope refuses a `File`)
  while the snapshot's `stableCopy` (`context/stableCopies.ts`) copies it beside the open; every worker then adopts the
  copy (`doc.adoptSource`). A snapshot read after the file changed fails rather than returning new bytes, so nothing is
  ever mixed. The version hashes the COPY (one disk read); a copy that fails tells App (`onReaderSourceLost`), which
  rechecks the file and reloads or raises the DiskBar. App also rechecks once when a PDF's late version first sets its baseline.
- **A document's bytes are never a large in-memory Blob read by workers.** Chrome caps Blob memory per profile (measured
  500 MiB to ~2 GiB, varying with time and machine) and every worker `slice()` of a memory-backed Blob copies into that
  cap: past it, reads fail with NotReadableError. The stable copy is an origin-private file (OPFS, per page load, released
  when the session closes, removed at `pagehide`, swept from crashed pages); only when none can be written is it a memory copy (≤ 32 MiB) or,
  larger, the snapshot itself (`durable: false`: no DiskBar restore from it). A failed source read is `SourceUnreadable`,
  never PageError; the pool closes that worker's open and runs the job once more on a fresh open.
- **Copies are shared, never one per reader.** The pool reads a document through its FIRST opener's Blob (Annotate's
  outer IS Original's document), so a copy is refcounted per file version (`sharedStableCopy`: handle + lastModified +
  size) and removed only when its last holder releases it, after closing its pool lease. Annotate's sources follow the
  same rule (`NativeCanvasHost.acquirePdfSource`, durable: its own save replaces the file); `acquirePdfInkSource` owns
  the outer copy and the pristine's, and releases them with itself. A plain PDF's pristine IS that outer. An annotated
  PDF's original crosses from the worker as transferred bytes (too large to cache; an OLD annotated PDF's too, from
  `doc.inspectLegacyInk`) and goes straight to a copy shared by its hash (`stableCopy(…, sha256)`, which proves the bytes
  natively before the copy exists); `acquireBytes` refuses a PDF. A Blob made in a worker is memory until that worker
  collects garbage, which an idle one may not do for minutes.
- **Annotate proves each fact about the bytes once.** The outer's SHA-256 is the fingerprint of the snapshot its copy
  came from (`acquirePdfSource().sha256` → `outerSha256`), a content copy is proved as it is made, and the `original`
  pool document proves it reads the inspected bytes with `doc.fingerprint` (streamed, off the engine chain), never a
  second `doc.inspectInk`; a plain PDF's pages are measured once, on the outer. The worker's inspection still hashes
  what it reads and must agree. Measured, 190 MB textbook: Annotate 34 s → 16 s (annotated, 56 s → 24 s), where seven whole-book hashes
  had been 31 s on an annotated one. The pane names each step (`pdf/session/inkProgress.ts`).
- A long synchronous native step in a writer (PDFium's save, hashing the output) must `heartbeat()`: the pool kills a
  job silent for 20 s, and a 190 MB textbook's save was cancelled every time.

- The App-owned source/session outlives views. Hiding, graph trips and view aborts release view work, not source
  ownership (`pdf/session/ownedInkAcquisition.ts`). Retain actual bytes and full tokens.
- `acquirePdfInkSource` admits plain/native or explicit read-only. Plain has `board: null`; only a positive plain
  admission permits a canonical empty board. A refusal must never become an empty canvas.
- Roles come from the complete AF/EmbeddedFiles union and Filespec `/Desc`, not a filename, attachment count or
  partial inventory (`utils/pdfRole.ts`, `utils/pdfRoleRead.ts` for lazy inspection). Unknown attachments survive
  every write.
- BOTH the outer and pristine PDFs need write-safety proof (`pdf/writing/` via `pdfWriteSafety`): signatures,
  ByteRange/certification, encryption and unknown policy are refused. Consent, a raw role or a signature count cannot
  mint that proof. Mutation, worker assembly, post-await publication and App's versioned IO all recheck it.
- Render, copy, capture, write, print and high-quality print are independent permissions; unknown is not permission.
- `canWriteSource` excludes ONLY the hosted board's own read-only flag; `canWrite` includes it. Calling full write
  eligibility from the board's read-only predicate recurses.
- A saved byte generation changes a source, not its retained document/undo owner. Later editing checks the live
  owner/session serial, not equality with an old `getSessionIdentity()` object.
- Physical PDF pages cannot be added, deleted, resized or reflowed as notebook sheets.

## Editing a PDF (Annotate) and the saved-source rebind

- `NativeCanvasEditing` promotes only after input, chrome, styles, shortcuts, commands, context menu and paired embed
  presentation all attach. An API existing is not editing readiness.
- Tool/embed services belong to the DOM view, not each platform enable/disable pulse: recreating their layers during
  a topology seal causes a synchronous attach/remove/render loop.
- `PdfPane` keeps an admitted native child mounted through dirty ink and rebind using the actual source slot
  (`whiteboard/host/pdfInkSourceState.ts`). A role refresh, dirty bit or temporary write revocation must not unmount
  it and lose camera, history or unsaved work.
- PDF HOST metadata belongs to `pdf/session/inkHost.ts`: one write id before frozen serialization; preserve opaque
  HOST ext. Every save goes through App's versioned IO (`useSaveFunnel`), never directly from a worker.
- The pane's own autosave does not rebind: the writer builds from pristine + full ink, so the new bytes are what the
  pane already paints, and `pdfInkRebind` skips a same-generation write. A rebind covers with input detached
  (~150 ms of dropped presses), so with a board on screen only outside changes may cause one. The skipped write is
  remembered (`writtenAhead`): once Original/Text shows the document, App advances the generation over it
  (`usePdfActions.adoptSavedPdfInk`, keeping the retained owner) and the owner follows (`adoptWritten`) with no board
  on screen — otherwise Original keeps drawing the generation from before the ink.
- Rebind only to freshly inspected saved bytes with a forward generation and the same pristine. The caller invokes
  `runtime.adoptPaintSource` before publishing ready. Pins retain the WHOLE `capturePaintBinding()` bundle (token,
  factories, retainer); `scene.setPaintBinding` installs it atomically. Updating a token alone retags old work.
- Platform document tokens are immutable: detach old input/platform, transfer the camera, attach a new platform with
  the new token. There is no token-update API.

## Legacy boards (`.tldraw`, `.tldr`, old-app `.notebook`): never written, edited through a copy

- Old is decided from the bytes of EACH load (`sniffCanvas` for a text buffer, the engine's admission for the pane;
  `utils/oldBoards.ts`), never a name or a remembered flag. Every write seam refuses one: the funnel
  (`canUpdateTabContent`/`canFlushTab`/`flushTab` on `representation.oldBoard`/`policy.oldBoard`), the host's
  `writeBlockSource`, `activateEditing` and the agent (`oldBoardReadOnlyReason`, which names the gesture). There is no
  board conversion code left, dormant or otherwise; `conversionPending`/`acceptConvertedSource`/`keepConversionBackup`
  are PDF ink only and throw for a board.
- `prepareNativeRuntime` seals the runtime read-only, makes `pinMedia` a no-op restore (a build's media restore wrote
  pictures beside the board and refused on a sealed session: "Board session ended"), and exposes `oldBoard.copySource`.
  The pane routes to `NativeViewer` (view lease, no editing chunk) with `ReadOnlyBoardChrome`.
- The copy is built from the board ALREADY in memory, never a second read or a second trip through the legacy queue:
  `copySource(signal, view)` → `build(files)` checkpoints the serializer with `encodeMedia` overrides naming each
  picture's stored file (a picture with `file: null` failed its first save with `MediaLocationsChanged`) and, for a
  drawing, an `encodeView` override carrying the camera. App's `writeBoardCopy` (vault-filesystem) writes it under a
  free name; `useEditableCopy` swaps the tab in place (one commit: release, `setTabs`, `renamePath`). Requests (dialog,
  strip, tree row) go through the store in `oldBoards.ts` and are run by the pane that holds the board.

## Legacy conversion (old annotated PDFs only)

- `acquireLegacyPdfInkCandidate().prepare` needs the C5/visual gate, the app's own confirmation, foreign-mark consent
  when applicable, and `NativeCanvasHost.keepConversionBackup` of the EXACT outer bytes; App enforces the backup
  before the first overwrite. A JSON hash is not the outer disk hash.
- `createPreviewHost()` is non-saveable. The final host is `createPdfInkConversionHost(ready, previousFrames)`; pass
  that exact object, the native board and media to `createConvertedPdfInkSource` (branded
  `kind: 'legacy-converted'`). Ownership transfers only on success; the first verified native write and reopen
  completes migration; cancellation leaves the original untouched.
- The legacy importer (`whiteboard/import/`) reads every tldraw generation by each record's own layout and version
  (`records/versions.ts`; stroke layouts in `segments.ts`). An item it cannot represent is left out, preserved raw as a
  `legacy-*` record in the native file, and reported with an `item` noun; it never makes the board read-only. Only a
  file with no readable board fails, through `importFailure`. Items left out and repairs (the report's `item`/`notice`
  fields) are recorded in the report but never shown to the person (the user's decision); float16 pressure drift below 0 is silent. Never join issue reasons
  raw: use `groupIssueText`. Its `legacy-*` records and node fields are provenance or bookkeeping, never an undrawn visual
  (`format/legacyRecords.ts`, every family's meaning), so the print/PDF/thumbnail/minimap preflight (`host/pdfVisualPreflight.ts`)
  passes them and refuses only what a NEWER app version wrote; a new family is added there, or every old board's export breaks. A legacy load (board, notebook or old annotated PDF) is admitted by `host/legacyLoadQueue.ts`:
  one at a time, a document a visible pane shows first, its working memory the heap of a parse worker of its own
  (`dedicatedBoardWorker`: scan, then import, then ended, so the heap goes back at once) and never the render raster pool;
  only a file over 256 MB is refused, at once. The import never holds a whole board's geometry: bounds are read node by node
  through the renderer's bounded idle cache after the faces are loaded (`loadLegacyFaces`), never under a change-geometry pin. The pane says "Opening drawing…" (or notebook) while it waits or runs, and
  every canvas error offers Try again. Its worker requests use `LEGACY_LOAD_DEADLINE_MS` (a stall is the host watchdog's).
- The importer's own media fields (`IMPORTED_LEGACY_MEDIA_FIELDS`, `format/legacyRecords.ts`) never name the stored
  file, so a paste may store such a picture under another name (inside a PDF); unknown ext still refuses that, in words.
- HOST media projection excludes only validated bookkeeping fields (`pdf/session/inkHostMedia.ts`). Never invent
  media receipts or fall back to the folder's `.Assets` for embedded PDF media.

## Writers, exports, print, capture

- Writers are isolated, serialized, role-sealed and never replay a failed write. Rebuild from pristine + current ink +
  preserved attachments, never from already-stamped pages (`whiteboard/host/pdfInkAssembly.ts` for recovery).
- A page's output never depends on when the save ran. The page writers (`export/incrementalPdf.ts`, `streamPage.ts`)
  keep only items whose own envelope meets the page (`export/pageReach.ts`): the scene's cull trusts only bounds its idle
  cache has certified, so a stroke drawn just before a save that does not wait (Reload, a close) passed it on EVERY page
  (one stroke, 120-page PDF: 109 KB → 6 MB). The annotated save places only pages something paints
  (`pdfInkExport.ts`); an unplaced page keeps the original's content.
- Opaque workers have no WebCrypto digest: marks use the pure SHA-256 in `utils/pdfWriteArtifacts.ts`.
- Live ink/notebook export uses the incremental sink: one path start, bounded command pieces, one path end/paint.
  Painting each chunk changes joins, winding, fill and alpha.
- Export to PDF pressed while an old notebook's editable copy is being made waits for it (`oldBoards.ts`
  `editableCopyOutcome`) and exports the copy; an export the document changed under says so, never nothing.
- Native notebook output is `buildNativeNotebookFromEmittedPdf` with one frozen write id, then independent
  geometry/pointer/union/hash verification. `finishGeneratedNotebookPdf` (`pdf/writing/client.ts`) is the
  generated-only no-engine route, chosen BEFORE work, never a fallback after a failed native one.
- Ruled paper is defined in three places that must agree: geometry and hex colours in `utils/paper.ts`, the board's
  `Rgba` values in `whiteboard/host/notebookPaper.ts` (shared with `proceduralPaper.ts`), and pdf-lib `rgb` in
  `utils/pdfBuild.ts` (main-bundle `paper.ts` must stay free of pdf-lib).
- **Rotation is an incremental update** (`pdf/writing/rotationUpdate.ts`, reader `rotationReader.ts`): the turned
  page dictionaries (copies with a new `/Rotate`) and a new xref section of the file's own kind (table or stream) are
  APPENDED, so the original stays a byte-exact prefix. A section the file still ends with that this writer appended
  (marked `%local-vault-pdf/v1;rotation;base=N`) is REPLACED, not stacked: four turns restore the exact original
  bytes. The planner runs the usual role/write-safety gates; a fresh writer verifies (exact prefix, section shape,
  pdf-lib vs. our reader page by page, PDFium count and a sample of sizes/angles) before App's versioned write.
  Never decode or hash streams to "prove" preservation again: the old inventory took ~9s on a scan and refused 8 of
  11 real files. A notebook's export turns like a plain PDF (its pointer is untouched; re-export asks to replace).
- **An annotated PDF turns with its marks** (`pdf/writing/inkRotation.ts`), as ONE appended section
  (`%local-vault-pdf/v1;ink-rotation;base=N`) redefining the turned page dicts AND the stream objects of
  `original.pdf` (the pristine, turned by `planRotation` over its own bytes), `board.json` and `.vault-write-mark`
  (new write id, sealed over the whole file). The stamped ink is in user space, so `/Rotate` turns it with the page:
  nothing is re-stamped; the next save rebuilds from the turned pristine as always. Every turn is computed FROM THE
  BASE (the prefix before our section) with each page's total quarter turn, so marks go through one transform and
  four turns drop the section (exact original bytes). The board is spliced record by record (`inkBoardTurn.ts`):
  only page-root `x`/`y`/`rot` and every node's `b` change, by exact quarter-turn maps (`quarterTurn.ts`: values
  snapped once onto a grid where `side − v` is exact, ≤ 1 ulp of the page size); the HOST record gets PDFium's
  geometry of the turned pristine (what `inkHost.ts` validHost compares) and swapped `migration.previousFrames`.
  Refused: opaque nodes on a turned page (`newer-annotations`), another geometry engine (`other-engine`), a foreign
  write mark (`foreign-change`), Classic annotations (`legacy-annotations`; converted-but-unsaved asks for one change).
  An inspection that could not decide (too large, ambiguous, nested, failed) is `unverified`, never `missing-attachment`:
  that one tells the person their annotations are damaged.
  The verifier re-inspects the result as acquisition will and recomputes board and pristine byte for byte. App
  saves pending ink first (`saveInkBeforeTurn`), and a retained Annotate owner is replaced (history starts afresh).
- A turn shows at the press (`utils/pdfRotationStandIn.ts`): the view draws its mirrored tiles turned into the turned
  layout (a whole-page thumbnail fills what was off screen), writes the position the turned view opens on, and holds
  its camera. App coalesces presses on the tab's chain and adopts the bytes with a new byte generation (no `diskRev`
  remount); the picture leaves on the pane's first sharp frame of the written hash, or rolls back on failure.
  From press to settle the turn is HELD (`utils/pdfTurnHold.ts`): the pane stays Original, a switch to Annotate is
  queued until release, and the native host refuses writers — the turn replaces the owner, so ink taken meanwhile was lost.
- `prepareUnsignedPdfCopy` is copy-only: a distinct collision-free target, the signed original untouched, no claim of
  signature validation.
- PDF-pane print hands the exact saved bytes to the browser after flushing pending ink, not a raster spool.
- Board print/export share one focused pin in `components/whiteboard/useNativeClipboard.ts`: drawings use
  `whiteboard/export/whiteboardPrint.ts`, notebooks `notebookPrint.ts`, PDF-backed boards `pagedPrintSnapshot`;
  `components/whiteboard/printBoard.ts` is the only print surface. A whiteboard with a selection asks Selection or Sheet in the
  app's dialog (`NativeCanvasEditing` `runPrint` → `clipboard.print(wholeSheet)` → `nativeExport` `wholeSheet`); paged boards
  print all pages. JSON copy/export share
  `whiteboard/clipboard/copyJson.ts` (`buildBoardJson`) and `exportDelivery.ts`.
- PDF+ink PNG composes `PdfInkBackdrop.captureSnapshot` with the board snapshot under ONE parent capture
  (`rendering-platform`, Capture).

## Canvas document sessions

- App owns each canvas document's session (`utils/canvasSessionBridge.ts`, `NativeCanvasHost` in
  `types/nativeCanvas.ts`); StrictMode and extra panes attach to the same engine session. The board runtime (model,
  scene, history, journal) outlives every view (`attachView` attaches view resources only).
- A content source pins one revision synchronously (`whiteboard/session/BoardSession.ts`); a build job never reads
  the live document.

## Module boundaries

- PDF and canvas panes reach the engines only through lazy chunks, rendered through module slots
  (`components/moduleSlot.ts`: `pdfSurfaceModules.ts`, `paneModules.ts`), never `React.lazy` + `Suspense`, whose
  reveal React 19 holds until its fallback has been up 300 ms however early the chunk lands. `prefetchPanes.ts` warms
  them at idle by the kinds the vault holds (markdown-only fetches none); `loadPdfPane` also warms the whole open path
  (surface, source runtime, passwords, startup, `cpuEntry`) and pre-boots the engine. Every `import()` a person waits
  on goes through `platform/chunkLoad.ts` `loadChunk` (bounded, retried once, a 404 = `gone` → the update notice),
  and a slot's failure is thrown to the pane's `ErrorBoundary`, whose Try again re-imports. A static engine import from App or a non-listed component defeats the split; the lint dark zone
  (`rendering-platform`, Boundaries) catches most of them. Filesystem access stays in context; saves in App.
- No PDF or board may depend on a CDN to draw a line: engine, fonts and renderer assets are local and
  integrity-checked.
