import { surfaceToWorld, type CameraController, type Point } from '../../platform/render/camera'
import type { TouchPanSample } from '../../platform/render/scheduler'
import type { BoardSession } from '../session/BoardSession'
import { TOOLS } from '../model/styles'
import type { Op } from '../change/ops'
import { handTool, type HandContext } from './basicTools'
import { ToolState, type ToolStateSnapshot } from './gesture'
import { installKeyboard } from './keyboard'
import { createKeyboardCursor } from './keyboardCursor'
import { LiveInk, WetInkHandover } from './liveInk'
import { InkContinuationGesture } from './continueInkGesture'
import type { InkContinuation } from './continueInk'
import { installWheel, TouchArbiter, type ContactPoint, type WheelPacer } from './navigation'
import { MappingHistory } from './pointer'
import { PointerRouter, type PointerRoute } from './pointerRouter'
import { ChromeToolDrag } from './chromeDrag'
import { EdgeScroll } from './edgeScroll'
import { TouchDoubleTap } from './touchDoubleTap'
import { DelegatedInkBridge, type PresentedWetSample } from './delegatedBridge'
import { InputRouter } from './router'
import { sessionInkTool, type SessionInkServices } from './sessionInk'
import { zoomBrushTool, type ZoomBrushContext } from './zoomBrush'
import { QuickOverview } from './quickOverview'
import { ModifierRelease } from './modifierRelease'
import { oneFingerZoomTool, type OneFingerZoomContext } from './oneFingerZoom'
import { stepBoardZoom } from './cameraZoom'
import { CLICK_SLOP_CSS, sampleSurface, type GestureOwner, type InputToken, type Modifiers, type RealSample, type Tool } from './tool'
import type { KeyboardNavigationPriority } from './scrollKeysTypes'
import type { TextInputBridge } from '../text/edit/managerTypes'
import { isCancellation } from '../../platform/workers/envelope'
import type { ReleasedLandingHost } from './landing'

export type BoardInputMode = 'edit' | 'view'
const TOUCH_EDGE_GUARD_PX = 10
export type Detach = () => void
export interface BoardWetLayer {
  attach(handover: WetInkHandover): Detach
  /** `callback` runs once per frame before the frame's view is taken, with the frame's time (rAF's clock, as `event.timeStamp`). */
  onInputFrame(callback: (timestamp: number) => void): Detach
  onRealPresented?(callback: (sample: PresentedWetSample) => void): Detach
  invalidate(): void
}
export interface BoardInputView {
  readonly surface: HTMLElement
  readonly camera: CameraController
  readonly wet: BoardWetLayer
  readonly token: InputToken
  readonly mappings: MappingHistory
  readonly a11y: { toolState(snapshot: ToolStateSnapshot): void; bindKeyboardCursor?(activate: () => void): Detach; keyboardCursor?(point: Point | null, activeGesture: boolean): void; repeatAnnouncement?(): boolean }
  readonly bindFlush?: (flush: () => void) => Detach
  readonly sampleToSurface: (sample: RealSample) => Point
  readonly clientToSurface: (x: number, y: number) => Point
  readonly current: (token: InputToken) => boolean
  readonly visible: () => boolean
  readonly paged: boolean
  readonly wheelPace?: () => WheelPacer | null
  /** Asks the scheduler for a frame of this view, changing nothing it draws. */
  readonly requestFrame?: () => void
}
export interface BoardInputServices {
  readonly tools: ToolState
  readonly history: { clearRedo(): void; undo(): void; redo(): void }
  readonly mac: boolean
  readonly shortcutsEnabled: () => boolean
  readonly modalOpen: () => boolean
  readonly editing: () => boolean
  readonly textInput?: TextInputBridge
  readonly isDirectPen: (event: PointerEvent) => boolean
  readonly commands: { run(id: string, event: KeyboardEvent): boolean }
  ink(tool: 'pen' | 'highlighter', sample: RealSample): Omit<SessionInkServices, 'session' | 'tool' | 'clearRedoAtDown'>
  resolveTool(choice: ToolStateSnapshot['active'], sample: RealSample, modifiers: Modifiers, event: PointerEvent): PointerRoute<unknown> | null
  zoomBrush(): ZoomBrushContext
  keyboardCursorInitial?(): Point
  keyboardCursorVisible?(point: Point): Point
  resolveKeyboardTool?(choice: ToolStateSnapshot['active'], sample: RealSample, modifiers: Modifiers): PointerRoute<unknown> | null
  resolveChromeDrag?(choice: ToolStateSnapshot['active'], sample: RealSample, modifiers: Modifiers): PointerRoute<unknown> | null
  keyboardHandleCommand?(id: string, sample: RealSample): boolean
  keyboardContextMenu?(surface: Point, world: Point): boolean
  handleDoubleClick?(surface: Point, world: Point, time: number): boolean
  keyboardNavigation?(keyboardCursorActive: boolean): KeyboardNavigationPriority
  ownsWheel(event: WheelEvent): boolean
  cameraChanged(): void
  startFling?(samples: readonly TouchPanSample[]): void
  cancelMotion?(): void
  settleMotion?(): void
  edgeScrolling?(): boolean
  invertMouseZoom?(): boolean
  mouseWheel?(): boolean
  animateZoom?(zoom: number, anchor: Point): void
  error(error: unknown): void
  pointerChanged?(sample: RealSample): void
  editLanding?(): boolean
  /** Resolves once nothing lands (`editLanding` false), woken by the landings themselves. */
  whenLanded?(signal: AbortSignal): Promise<void>
  /** A landing that hands the tool back once it lands (a creation): a press queued behind it takes the tool as it is then. */
  toolLanding?(): boolean
  /** Released document edits a person asked for still landing (`landEdit`): a drag's result is already on screen in its overlay. */
  releasedEditsInFlight?(): boolean
  onLandingChanged?(listener: () => void): Detach
  /** Resolves once the selection's handles are measured and shown at the landed revision (`selectionHandles` `ready`). */
  selectionShown?(signal: AbortSignal): Promise<void>
  /** Whether a press, a key or a released edit is waiting on landing work (the input host shows the busy cursor). */
  waitingChanged?(waiting: boolean): void
  /** What a released Shift-click ink continuation holds while it lands. */
  readonly releasedLanding: ReleasedLandingHost
  pasteLanding?(): Promise<void> | null
  /** Receives (on attach; null on detach) when the presses and keys queued at a given moment have acted: a paste takes its place
   * and its target after them (`nativeClipboardController` `pasteEvent`). */
  bindInputSettled?(settled: ((signal: AbortSignal) => Promise<void> | null) | null): void
  hover?(event: PointerEvent): void
  contextMenu?(event: MouseEvent): void
  drop?(event: DragEvent): void
  linkAt?(sample: RealSample): (() => void) | null
  continueInk?(sample: RealSample): InkContinuation | null
  bindPenMode?(exit: () => void): Detach
  penModeChanged?(enabled: boolean): void
  persistToolLock?(locked: boolean): void
  clearLatches?(): void
  clearLaserTrail?(): boolean
  cancelPendingGestures(): boolean
  undoSettlingGestures?(): boolean
}

const attached = new WeakMap<HTMLElement, Detach>()

export function attachBoardInput(view: BoardInputView, session: BoardSession, services: BoardInputServices, mode: BoardInputMode): Detach {
  attached.get(view.surface)?.()
  const owner = Symbol('board-input-view')
  let live = true
  const current = () => live && view.visible() && view.current(view.token)
  const editable = () => mode === 'edit' && !session.isReadOnly
  const handover = new WetInkHandover()
  const router = new InputRouter<unknown>(() => session.beginGesture())
  let start: ToolStateSnapshot | null = null
  let activeSource: RealSample['source'] | null = null
  let completeTool = false
  let restoreTool: string | null = null
  /** Set while the displaced tool is put back: that change must not cancel the erase it follows, which is still committing. */
  let restoringTool = false
  let spaceHeld = false
  let zoomHeld = false
  let shiftHeld = false
  const overview = new QuickOverview(() => services.zoomBrush())
  let cursorBeforeZoom: string | null = null, altHeld = false
  const showZoomCursor = (): void => {
    const surface = view.surface
    if (!zoomHeld) { if (cursorBeforeZoom !== null) { surface.style.cursor = cursorBeforeZoom; cursorBeforeZoom = null } return }
    if (cursorBeforeZoom === null) cursorBeforeZoom = surface.style.cursor
    surface.style.cursor = overview.active ? 'default' : altHeld ? 'zoom-out' : 'zoom-in'
  }
  const trackShift = (held: boolean) => {
    if (held === shiftHeld) return
    shiftHeld = held
    if (!zoomHeld) return
    if (held) { if (!router.activeOwner) overview.enter() } else overview.leave()
    showZoomCursor()
  }
  let keysWaiting = 0, keysQueued = 0, keysActed = 0
  const keysIdle: (() => void)[] = []
  const keysActedWaiters = new Set<{ readonly upTo: number; resolve(): void }>()
  // Nothing waits silently: a queued press, a queued key or a released edit still landing is reported to the input host, which
  // shows the busy cursor once it has lasted a moment (`inputHost.ts`).
  let waiting = false
  const syncWaiting = () => {
    const now = live && (pointer.hasQueued() || keysWaiting > 0 || services.releasedEditsInFlight?.() === true)
    if (now === waiting) return
    waiting = now
    try { services.waitingChanged?.(now) } catch (error) { services.error(error) }
  }
  // Keys pressed after a ⌘V that still waits for the input queued before it (`inputSettled`) wait for that paste, so the presses
  // that paste waits for must not wait for them: counted, they closed a cycle (queued click → key → paste → queued click), and on a
  // 1,500-stroke canvas2d board a click queued behind a resize, ⌘V, then Shift+1 left the busy cursor up and the paste unlanded for
  // 90 s and more (it landed at 22 s without the key). Once no paste waits for input they count again, in their order.
  let pastesAwaitingInput = 0
  const keysBehindPaste = new Set<object>()
  const keysAhead = () => keysWaiting - keysBehindPaste.size
  const keyQueued = (behindPaste?: object) => { keysWaiting++; keysQueued++; if (behindPaste) keysBehindPaste.add(behindPaste); syncWaiting() }
  const keyActed = (behindPaste?: object) => {
    keysActed++
    if (behindPaste) keysBehindPaste.delete(behindPaste)
    for (const waiter of [...keysActedWaiters]) if (keysActed >= waiter.upTo) { keysActedWaiters.delete(waiter); waiter.resolve() }
    keysWaiting--
    if (keysAhead() === 0) for (const resolve of keysIdle.splice(0)) resolve()
    syncWaiting()
  }
  /** Once the keys still waiting have acted and every hold has let go: a press queued behind a key is replayed after it. A key
   * that waits for a paste is in no queue the gesture FIFO knows of, and the FIFO's empty task alone resolved at once while it
   * still waited: the router asked again, at once, for ever, and the page hung in microtasks. */
  const afterKeys = (signal: AbortSignal): Promise<void> => keysAhead() === 0 ? session.enqueueAfterGesture(signal, () => undefined)
    : new Promise<void>((resolve, reject) => {
      if (signal.aborted) { reject(new DOMException('Cancelled', 'AbortError')); return }
      keysIdle.push(resolve)
      signal.addEventListener('abort', () => reject(new DOMException('Cancelled', 'AbortError')), { once: true })
    }).then(() => afterKeys(signal))
  let accelHeld = false, accelTool: string | null = null, accelReturn = false
  const releaseAccelEraser = () => {
    const back = accelTool
    accelTool = null; accelReturn = false
    if (back && services.tools.getRegistration(back) && services.tools.getSnapshot().active.id === 'eraser') {
      restoringTool = true
      try { services.tools.setTool(back) } finally { restoringTool = false }
    }
  }
  const holdAccelEraser = (modifiers: Modifiers) => {
    accelHeld = modifiers.accel
    if (!modifiers.accel) {
      if (accelTool === null) return
      if (router.activeOwner) accelReturn = true
      else releaseAccelEraser()
      return
    }
    if (!editable() || !services.tools.getRegistration('eraser')) return
    const active = services.tools.getSnapshot().active.id
    if (accelTool === null && !router.activeOwner && (active === 'pen' || active === 'highlighter')) { accelTool = active; services.tools.setTool('eraser') }
  }
  const modifierRelease = new ModifierRelease(modifiers => { trackShift(modifiers.shift); altHeld = modifiers.alt; showZoomCursor(); holdAccelEraser(modifiers); pointer.modifiersChanged(modifiers) })
  const wholeItems = (owner: GestureOwner): GestureOwner => ({
    kind: owner.kind, pointerIds: owner.pointerIds,
    update: (samples, modifiers) => owner.update(samples, { ...modifiers, accel: false }),
    suspend: owner.suspend ? () => owner.suspend!() : undefined,
    discard: owner.discard ? () => owner.discard!() : undefined,
    finish: reason => owner.finish(reason), cancel: reason => owner.cancel(reason),
  })
  const wholeItemsRoute = <C,>(route: PointerRoute<C> | null): PointerRoute<C> | null => route && { ...route, tool: {
    id: route.tool.id, holdsNoGesture: route.tool.holdsNoGesture,
    begin: (sample, modifiers, context) => { const owner = route.tool.begin(sample, { ...modifiers, accel: false }, context); return owner && wholeItems(owner) },
  } }
  let temporaryPan = false
  let rightPressActive = false
  const touchAdmission = new Map<number, boolean>()
  const pendingContinuations = new Set<() => void>()
  const cancelContinuations = (): boolean => {
    const pending = [...pendingContinuations]
    for (const cancel of pending) {
      try { cancel() } catch (error) { try { services.error(error) } catch { /* Keep cancelling the remaining work. */ } }
    }
    return pending.length > 0
  }
  const physicalSurface = (sample: RealSample) => sampleSurface(sample, view.sampleToSurface)
  const handContext: HandContext = {
    toSurface: physicalSurface,
    panBy: delta => view.camera.panBy(delta),
    invalidate: services.cameraChanged,
    startFling: services.startFling,
    flingEnabled: true,
  }
  const zoomInOneStep = (point: Point) => {
    const target = stepBoardZoom(session.doc, view.camera, 1)
    if (services.animateZoom) services.animateZoom(target, point)
    else view.camera.zoomTo(target, point)
    services.cameraChanged()
  }
  const oneFingerContext: OneFingerZoomContext = {
    toSurface: physicalSurface,
    zoomNow: () => view.camera.camera.z,
    zoomTo: (zoom, anchor) => { view.camera.zoomTo(zoom, anchor); services.cameraChanged() },
    zoomIn: zoomInOneStep,
    clamp: zoom => view.camera.clampZoom(zoom),
  }
  const fingerZoom: Tool<unknown> = oneFingerZoomTool(oneFingerContext)
  const hand: Tool<unknown> = { id: handTool.id, begin: (sample, modifiers) => handTool.begin(sample, modifiers, handContext) }
  const secondaryPan: Tool<PointerEvent | undefined> = {
    id: 'secondary-pan', holdsNoGesture: true,
    begin(sample, modifiers, press) {
      const origin = physicalSurface(sample)
      const slop = sample.source === 'pen' ? CLICK_SLOP_CSS : 4
      const pan = handTool.begin(sample, modifiers, { ...handContext, flingEnabled: true })
      if (!pan) return null
      rightPressActive = true
      let dragging = false
      const release = () => { rightPressActive = false }
      const owner: GestureOwner = {
        kind: 'pan', pointerIds: pan.pointerIds,
        update(samples, nextModifiers) {
          for (const point of samples) {
            const surface = physicalSurface(point)
            if (!dragging && Math.hypot(surface.x - origin.x, surface.y - origin.y) >= slop) dragging = true
            if (dragging) pan.update([point], nextModifiers)
          }
        },
        finish(reason) {
          pan.finish(reason); release()
          if (reason === 'up' && !dragging && press) {
            if (editable() && services.tools.getSnapshot().active.id !== 'select') services.tools.setTool('select')
            services.contextMenu?.(press)
          }
        },
        cancel(reason) { pan.cancel(reason); release() },
      }
      return owner
    },
  }
  const ink = (id: 'pen' | 'highlighter'): Tool<unknown> => {
    const tool = sessionInkTool(id, handover)
    return { id, begin: (sample, modifiers) => tool.begin(sample, modifiers, { ...services.ink(id, sample), session, tool: id, clearRedoAtDown: () => services.history.clearRedo() }) }
  }
  const continuationTool = (sample: RealSample, plan: InkContinuation): Tool<unknown> => ({
    id: 'continue-ink', begin: () => new InkContinuationGesture(sample, plan, {
      session, handover, invalidate: () => view.wet.invalidate(), error: services.error,
      registerPending(cancel) { pendingContinuations.add(cancel); return () => { pendingContinuations.delete(cancel) } },
      landing: services.releasedLanding,
    }),
  })
  const claim = (): boolean => services.tools.claimInput(owner, session.isInputGestureActive)
  const releaseClaim = (): void => { services.tools.releaseInput(owner) }
  const delegated = session.doc.kind === 'whiteboard' && view.wet.onRealPresented ? new DelegatedInkBridge({
    surface: view.surface, mappings: view.mappings, camera: () => view.camera.camera, current,
    onRealPresented: callback => view.wet.onRealPresented!(callback),
  }) : null
  const edgeScroll = new EdgeScroll({ surface: view.surface, camera: view.camera, mappings: view.mappings, router, token: view.token,
    mac: services.mac, current, enabled: () => services.edgeScrolling?.() ?? true, cameraChanged: services.cameraChanged,
    onInputFrame: callback => view.wet.onInputFrame(callback), invalidate: () => view.wet.invalidate() })
  const pointer = new PointerRouter<unknown, ToolStateSnapshot>({
    root: view.surface, mappings: view.mappings, token: view.token, router, mac: services.mac, current,
    sampleChanged: sample => { edgeScroll.sample(sample); services.pointerChanged?.(sample) },
    realEvent: (sample, event) => delegated?.observe(event, sample),
    penTransitions: () => { const id = services.tools.getSnapshot().active.id; return id === 'pen' || id === 'highlighter' },
    settled: afterKeys,
    // A press made while a released edit lands (a key's, or a move, resize, turn or handle drag let go) is queued and replayed on
    // the landed board: admitted, it hit-tested the old, hidden selection box, so a quick second grab of a corner moved the
    // picture instead...
    landing: () => services.editLanding?.() === true || keysAhead() > 0,
    // ...and replayed only once the change is applied and the selection's handles are back on screen at its revision, so it hits
    // the corner the person aimed at. Each wait is woken by its own event (a landing's end, a key acting), never polled.
    afterLanding: signal => (services.whenLanded?.(signal) ?? Promise.resolve()).then(() => afterKeys(signal)).then(() => services.selectionShown?.(signal)),
    queueChanged: syncWaiting,
    cancelPending: services.cancelPendingGestures,
    hover: services.hover,
    claim, releaseClaim,
    // A press queued behind a key, or behind a creation that hands the tool back, is resolved with the tool as it is once that
    // has acted: drawn 0 ms after a rectangle, a drag inside it moves it (Select) rather than drawing another.
    pressed: () => keysAhead() > 0 || services.toolLanding?.() === true ? undefined : services.tools.getSnapshot(),
    resolve(sample, modifiers, event, pressed) {
      if (!current() || (sample.source === 'touch' && !touchAdmission.get(sample.pointerId))) return null
      if (touch.penMode && sample.source === 'touch') return null
      start = pressed ?? services.tools.getSnapshot()
      activeSource = sample.source
      const choice = start.active
      completeTool = false
      if (sample.source === 'pen' && ((event.type === 'pointerdown' && event.button === 5) || (sample.buttons & 32) !== 0)) {
        if (!editable()) return null
        if (event.type === 'pointerdown' && start.active.id !== 'eraser' && services.tools.getRegistration('eraser')) {
          restoreTool = start.active.id; services.tools.setTool('eraser')
        }
        return services.resolveTool({ id: 'eraser' }, sample, modifiers, event)
      }
      if (event.type === 'pointerdown' && event.button === 1) { event.preventDefault(); return { tool: hand, context: undefined } }
      if (event.type === 'pointerdown' && (event.button === 2 || (services.mac && event.button === 0 && event.ctrlKey))) {
        return { tool: secondaryPan, context: event }
      }
      if (event.type === 'pointerdown' && event.button !== 0) return null
      if (spaceHeld) { temporaryPan = true; return { tool: hand, context: undefined } }
      if (zoomHeld) {
        if (overview.active) { overview.leave(); zoomHeld = false; showZoomCursor(); return null }
        const source = services.zoomBrush()
        const context = { ...source, toSurface: (point: RealSample) => sampleSurface(point, source.toSurface) }
        return { tool: { id: zoomBrushTool.id, begin: (point, keys) => zoomBrushTool.begin(point, keys, context) }, context: undefined }
      }
      if (editable() && services.editing() && services.textInput) {
        const textRoute = services.textInput.pointer(sample, modifiers, event, sample.clicks ?? 1)
        if (textRoute) return textRoute
      }
      if ((mode === 'view' || (editable() && choice.id === 'select')) && !modifiers.accel && !modifiers.alt && !modifiers.shift) {
        const open = services.linkAt?.(sample)
        if (open) {
          const origin = physicalSurface(sample)
          const fallback = mode === 'view' ? { tool: hand, context: undefined } : services.resolveTool(choice, sample, modifiers, event)
          const link: Tool<unknown> = { id: 'view-link', begin: (_point, keys) => {
            let dragged = false
            let owner: GestureOwner | null = null
            return {
              kind: mode === 'view' ? 'pan' : 'node-edit', pointerIds: new Set([sample.pointerId]),
              update: (samples, nextKeys) => { for (const point of samples) {
                const next = physicalSurface(point)
                if (!dragged && Math.hypot(next.x - origin.x, next.y - origin.y) >= 4) {
                  dragged = true
                  owner = fallback?.tool.begin(sample, keys, fallback.context) ?? null
                }
                if (dragged) owner?.update([point], nextKeys)
              } },
              finish: reason => { if (reason === 'up' && !dragged) open(); owner?.finish(reason) }, cancel: reason => owner?.cancel(reason),
            }
          } }
          return { tool: link, context: undefined }
        }
      }
      if (sample.source === 'touch' && choice.id === 'hand' && doubleTap.claimHold(sample.pointerId)) return { tool: fingerZoom, context: undefined }
      if (mode === 'view' || choice.id === 'hand') return { tool: hand, context: undefined }
      if (!editable()) return null
      if ((choice.id === 'pen' || choice.id === 'highlighter') && modifiers.accel && services.tools.getRegistration('eraser')) {
        return wholeItemsRoute(services.resolveTool({ id: 'eraser' }, sample, modifiers, event))
      }
      completeTool = true
      if (choice.id === 'pen' && modifiers.shift) {
        const commit = services.continueInk?.(sample)
        if (commit) return { tool: continuationTool(sample, commit), context: undefined }
      }
      if (choice.id === 'pen' || choice.id === 'highlighter') return { tool: ink(choice.id), context: undefined }
      const routed = accelTool !== null && choice.id === 'eraser' ? wholeItemsRoute(services.resolveTool(choice, sample, modifiers, event))
        : services.resolveTool(choice, sample, modifiers, event)
      // A creation's commit is still running after up; the single-use return to Select writes ui.tool,
      // which bumps the revision and cancels pending gestures, so it would abort that commit.
      if (routed?.completesTool) completeTool = false
      return routed
    },
    ended(reason) {
      delegated?.clear()
      if (accelReturn && !accelHeld) releaseAccelEraser()
      if (reason === 'up' && start && completeTool && editable()) services.tools.complete(start)
      completeTool = false
      if (restoreTool !== null && editable() && services.tools.getRegistration(restoreTool)) {
        restoringTool = true
        try { services.tools.setTool(restoreTool) } finally { restoringTool = false }
      }
      restoreTool = null
      temporaryPan = false
      start = null
      activeSource = null
    },
    contextMenu: event => { event.preventDefault(); if (!rightPressActive && event.button !== 2 && !event.ctrlKey) services.contextMenu?.(event) },
    error: services.error,
  })
  const chromeDrag = new ChromeToolDrag<unknown>({ token: view.token, router, mappings: view.mappings, mac: services.mac, current, editable,
    claim, releaseClaim,
    resolve: (choice, sample, modifiers) => touch.penMode && sample.source === 'touch' ? null : services.resolveChromeDrag?.(choice, sample, modifiers) ?? null,
    select: choice => services.tools.setTool(choice.id, choice.variant), snapshot: () => services.tools.getSnapshot(),
    complete: start => services.tools.complete(start),
    focus: () => view.surface.closest<HTMLElement>('.board-interaction-root')?.focus({ preventScroll: true }), error: services.error })
  const unbindChromeDrag = services.tools.bindChromeDrag(view.token, (choice, event, bar) => chromeDrag.begin(choice, event, bar))
  let cancelKeyboardGesture = () => false
  let dismissKeyboardCursor = () => {}
  const cancelForCamera = () => {
    const active = router.activeOwner
    // A box, move, resize or turn held by a mouse or pen follows the camera, as it always did under edge scrolling: the held
    // contact is placed again through the next presented frame. Ended instead, one 2 px wheel event mid-resize dropped the resize
    // and mid-box ended the box, on both backends. Its own pending entry is in the set cancelPendingGestures clears, so that
    // stays untouched too. A finger's gesture (a second finger makes it a pinch), the keyboard cursor's, and the zoom brush still end.
    if (active && (active.kind === 'node-edit' || active.kind === 'marquee') && !active.pointerIds.has(-1) && activeSource !== 'touch') {
      edgeScroll.cameraMoved(); return
    }
    cancelContinuations(); services.cancelPendingGestures()
    if (!active || !['node-edit', 'marquee', 'zoom-brush'].includes(active.kind)) return
    if (active.pointerIds.has(-1)) cancelKeyboardGesture()
    else pointer.interrupt('os-cancel')
  }
  const touch = new TouchArbiter(view.camera, {
    cancelTouchPreview: () => { if (activeSource === 'touch') pointer.discardPreview() },
    endTouchCamera: services.cameraChanged,
    changed: () => { cancelForCamera(); services.cameraChanged() },
    penModeChanged: enabled => services.tools.setPenMode(enabled),
  }, services.tools.penMode)
  const onPenMode = (enabled: boolean) => {
    try { touch.setPenMode(enabled); services.penModeChanged?.(enabled) }
    catch (error) { try { services.error(error) } catch { /* Other views must still receive the state. */ } }
  }
  const stopSharedPenMode = services.tools.subscribePenMode(onPenMode)
  services.penModeChanged?.(touch.penMode)
  const stopPenContacts = services.tools.subscribePenContacts((id, down, direct, time) => {
    try { if (down) touch.penDown(id, direct); else touch.penUp(id) }
    catch (error) { try { services.error(error) } catch { /* Other views must still receive the contact. */ } }
  })
  const stopPenMode = services.bindPenMode?.(() => touch.exitPenMode())
  let pointerClient: Point | null = null
  const unbindPointer = services.tools.bindPresentedPointer(view.token, () => {
    if (!current()) return null
    const virtual = cursor.active ? cursor.currentSample() : null
    if (virtual) return { x: virtual.x, y: virtual.y }
    if (!pointerClient) return null
    const mapping = view.mappings.latest()
    return mapping ? mapping.clientToWorld(pointerClient.x, pointerClient.y) : null
  })
  const rememberPointer = (event: PointerEvent) => {
    if (event.pointerType !== 'touch' && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) pointerClient = { x: event.clientX, y: event.clientY }
  }
  const forgetPointer = () => { pointerClient = null; overview.track(null) }
  let press: { readonly id: number; readonly x: number; readonly y: number; dragged: boolean } | null = null
  const trackPress = (event: PointerEvent) => {
    if (event.type === 'pointerdown') { if (event.button === 0) press = { id: event.pointerId, x: event.clientX, y: event.clientY, dragged: false }; return }
    if (press && !press.dragged && press.id === event.pointerId && event.buttons
      && Math.hypot(event.clientX - press.x, event.clientY - press.y) >= CLICK_SLOP_CSS) press.dragged = true
  }
  const doubleTap = new TouchDoubleTap({
    eligible: () => current() && !touch.penMode && !services.editing() && !services.modalOpen() && services.tools.getSnapshot().active.id === 'hand',
    zoomIn: zoomInOneStep, changed: services.cameraChanged })
  const contact = (event: PointerEvent): ContactPoint => ({ ...view.mappings.surface(event.timeStamp, event.clientX, event.clientY),
    id: event.pointerId, time: event.timeStamp, width: event.width, height: event.height })
  const modifiersOf = (event: KeyboardEvent | MouseEvent): Modifiers => ({ shift: event.shiftKey, alt: event.altKey, control: event.ctrlKey, accel: services.mac ? event.metaKey : event.ctrlKey })
  const reconcileModifiers = (event: PointerEvent) => { if (current()) modifierRelease.update(modifiersOf(event)) }
  const down = (event: PointerEvent) => {
    rememberPointer(event)
    trackPress(event)
    services.textInput?.cancelPending()
    if (!current()) return
    services.cancelMotion?.()
    reconcileModifiers(event)
    modifierRelease.flush()
    if (!router.activeOwner) { dismissKeyboardCursor(); cancelContinuations(); services.cancelPendingGestures() }
    let focusSurface = event.pointerType !== 'touch'
    if (event.pointerType === 'pen') { doubleTap.clear(); services.tools.penDown(owner, event.pointerId, services.isDirectPen(event), event.timeStamp) }
    else if (event.pointerType === 'touch') {
      // A touch, like any press, waits for a presented frame of this showing (pointer.ts `down`): mapped through none, it threw
      // "No presented input mapping" out of this listener on a touch the moment a board was shown.
      if (!view.mappings.ready()) return
      const point = contact(event)
      const edge = event.clientX < TOUCH_EDGE_GUARD_PX || event.clientX > window.innerWidth - TOUCH_EDGE_GUARD_PX
      const admitted = !edge && touch.touchDown(point); touchAdmission.set(event.pointerId, admitted); focusSurface = admitted
      const target = event.target
      const control = target instanceof Element && !!target.closest('button, input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="menu"], [role="dialog"], [role="listbox"]')
      doubleTap.down(event.pointerId, point, event.timeStamp, admitted && !control)
      try { view.surface.setPointerCapture(event.pointerId) }
      catch { doubleTap.up(event.pointerId, point, event.timeStamp, true); touch.touchUp(event.pointerId); touchAdmission.delete(event.pointerId); return }
    }
    const target = event.target
    if (focusSurface && !services.editing() && target instanceof Element && view.surface.contains(target)
      && !target.closest('button, input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="menu"], [role="dialog"], [role="listbox"]')) {
      view.surface.focus({ preventScroll: true })
    }
  }
  const move = (event: PointerEvent) => {
    rememberPointer(event)
    trackPress(event)
    if (event.pointerType !== 'touch' && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) overview.track(view.clientToSurface(event.clientX, event.clientY))
    services.textInput?.cancelPending()
    if (!current()) return
    reconcileModifiers(event)
    if (event.pointerType === 'touch' && view.mappings.latest()) { const point = contact(event); doubleTap.move(event.pointerId, point); touch.touchMove(point) }
    else if (event.pointerType === 'pen' && event.buttons === 0) touch.penHover()
  }
  const up = (event: PointerEvent) => {
    if (event.pointerType === 'pen') services.tools.penUp(owner, event.pointerId, event.timeStamp)
    else if (event.pointerType === 'touch') {
      if (view.mappings.latest()) doubleTap.up(event.pointerId, contact(event), event.timeStamp, event.type !== 'pointerup')
      touch.touchUp(event.pointerId); touchAdmission.delete(event.pointerId)
    }
  }
  const keyActivity = (event: KeyboardEvent) => {
    const cancelled = services.textInput?.cancelPending()
    if (cancelled && event.key === 'Escape') { event.preventDefault(); event.stopPropagation() }
  }
  const wheelActivity = () => { services.textInput?.cancelPending(); services.cancelMotion?.() }
  const auxclick = (event: MouseEvent) => { if (event.button === 1 || event.button === 2) event.preventDefault() }
  const doubleClick = (event: MouseEvent) => {
    if (!current() || !editable() || event.button !== 0 || event.shiftKey || event.ctrlKey || event.metaKey || !view.mappings.ready()) return
    let handled = false
    try {
      if (services.handleDoubleClick) handled = services.handleDoubleClick(
        view.mappings.surface(event.timeStamp, event.clientX, event.clientY), view.mappings.map(event.timeStamp, event.clientX, event.clientY), event.timeStamp)
      if (!handled) handled = services.textInput?.doubleClick(event.clientX, event.clientY) ?? false
    } catch (error) { services.error(error) }
    if (handled) { event.preventDefault(); event.stopPropagation() }
  }
  const draggedDoubleClick = (event: MouseEvent) => {
    if (press && (press.dragged || Math.hypot(event.clientX - press.x, event.clientY - press.y) >= CLICK_SLOP_CSS)) event.stopImmediatePropagation()
  }
  const dragover = (event: DragEvent) => { event.preventDefault(); event.stopPropagation() }
  const drop = (event: DragEvent) => { event.preventDefault(); event.stopPropagation(); if (current() && editable()) services.drop?.(event) }
  view.surface.addEventListener('keydown', keyActivity, true)
  view.surface.addEventListener('wheel', wheelActivity, { capture: true, passive: true })
  view.surface.addEventListener('dragover', dragover)
  view.surface.addEventListener('drop', drop)
  view.surface.addEventListener('auxclick', auxclick)
  view.surface.addEventListener('dblclick', draggedDoubleClick, true)
  view.surface.addEventListener('dblclick', doubleClick)
  view.surface.addEventListener('pointerdown', down, true)
  view.surface.addEventListener('pointermove', move, true)
  view.surface.addEventListener('pointerleave', forgetPointer, true)
  view.surface.addEventListener('pointerup', up, true)
  view.surface.addEventListener('pointercancel', up, true)
  view.surface.addEventListener('lostpointercapture', up, true)
  const stopWet = view.wet.attach(handover)
  const stopFrame = view.wet.onInputFrame(() => {
    if (current()) {
      try { if (pointer.publishPendingInk()) view.wet.invalidate() }
      catch (error) { pointer.interrupt('os-cancel'); services.error(error) }
    }
    if (current() && router.activeOwner instanceof LiveInk) {
      const owner = router.activeOwner
      owner.publish(!!delegated?.wantsExclusive(owner.delegatedState))
      delegated?.submittedCurve(owner.delegatedCandidate)
    } else if (current() && router.activeOwner instanceof InkContinuationGesture) {
      const owner = router.activeOwner
      try { owner.publish() }
      catch (error) {
        if (owner.pointerIds.has(-1)) cancelKeyboardGesture(); else pointer.interrupt('os-cancel')
        services.error(error)
      }
    }
  })
  // A paced wheel scroll (a PDF in Annotate) pays what it owes once per input frame, as pages land.
  // A press ends it where the view is, as a touch on the trackpad stops its momentum: paid on, the catch-up moved the board under
  // the new gesture and cancelled a marquee or a drag at every frame.
  const stopPaceFrames = view.wheelPace ? view.wet.onInputFrame(timestamp => {
    const pacer = view.wheelPace?.()
    if (!current() || !pacer?.live(timestamp)) return
    pacer.frame(view.camera, timestamp)
    cancelForCamera()
    services.cameraChanged()
  }) : null
  const pressEndsPace = () => view.wheelPace?.()?.stop()
  if (view.wheelPace) view.surface.addEventListener('pointerdown', pressEndsPace, true)
  const stopPace = () => { stopPaceFrames?.(); view.surface.removeEventListener('pointerdown', pressEndsPace, true) }
  const stopWheel = installWheel(view.surface, {
    camera: view.camera, paged: view.paged, pacer: () => view.wheelPace?.() ?? null, toSurface: view.clientToSurface, invertZoom: () => services.invertMouseZoom?.() ?? false, mouseWheel: () => services.mouseWheel?.() ?? false,
    owns: event => current() && services.ownsWheel(event),
    changed: () => {
      cancelForCamera()
      services.cameraChanged()
      // A paced wheel event only records its motion and the frame shows it (`onInputFrame` above), so the event asks for that
      // frame itself: it no longer changes the camera, whose change asked for it before.
      if (view.wheelPace?.()?.owed()) view.requestFrame?.()
    },
  })
  let keyboardStart: ToolStateSnapshot | null = null
  let keyboardCompletes = false
  let commaHeld = false
  const cursor = createKeyboardCursor({
    token: view.token, current: () => current(),
    toWorld: point => surfaceToWorld(point, view.camera.camera),
    ensureVisible(point) {
      if (services.keyboardCursorVisible) return services.keyboardCursorVisible(point)
      const viewport = view.camera.viewport
      const x = Math.max(0, Math.min(viewport.width, point.x)), y = Math.max(0, Math.min(viewport.height, point.y))
      if (point.x !== x || point.y !== y) { view.camera.panBy({ x: point.x - x, y: point.y - y }); services.cameraChanged() }
      return { x, y }
    },
    show: (point, active) => view.a11y.keyboardCursor?.(point, active),
    begin(sample, modifiers) {
      if (!current() || !editable() || !claim()) return false
      keyboardStart = services.tools.getSnapshot()
      try {
        const choice = keyboardStart.active
        const continued = choice.id === 'pen' && modifiers.shift ? services.continueInk?.(sample) : null
        const route = continued ? { tool: continuationTool(sample, continued), context: undefined }
          : choice.id === 'pen' || choice.id === 'highlighter'
            ? { tool: ink(choice.id), context: undefined }
            : services.resolveKeyboardTool?.(choice, sample, modifiers)
        if (!route || !router.begin(view.token, route.tool, sample, modifiers, route.context)) { keyboardStart = null; releaseClaim(); return false }
        keyboardCompletes = route.completesTool === true
        return true
      } catch (error) { keyboardStart = null; releaseClaim(); services.error(error); return false }
    },
    update: (sample, modifiers) => router.update(view.token, sample.pointerId, [sample], modifiers),
    finish() {
      try { router.finish(view.token, -1, 'up'); if (keyboardStart && editable() && !keyboardCompletes) services.tools.complete(keyboardStart) }
      finally { keyboardStart = null; keyboardCompletes = false; releaseClaim() }
    },
    escape() { try { router.interrupt(view.token, 'escape') } finally { keyboardStart = null; releaseClaim() } },
    undo() { try { router.interrupt(view.token, 'undo') } finally { keyboardStart = null; releaseClaim() } },
  })
  cancelKeyboardGesture = () => cursor.active && cursor.escape()
  dismissKeyboardCursor = () => { if (cursor.active) cursor.escape() }
  const flush = () => {
    cancelContinuations()
    services.cancelPendingGestures()
    cursor.escape()
    pointer.interrupt('flush')
    services.textInput?.flush()
  }
  const stopFlush = view.bindFlush?.(flush)
  const pagehide = () => { if (current()) flush() }
  window.addEventListener('pagehide', pagehide)
  const stopCursor = view.a11y.bindKeyboardCursor?.(() => {
    if (!current()) return
    const viewport = view.camera.viewport
    cursor.activate(services.keyboardCursorInitial?.() ?? { x: viewport.width / 2, y: viewport.height / 2 })
    view.surface.focus()
  })
  const stopKeys = installKeyboard(view.surface, {
    visible: current, enabled: editable, shortcutsEnabled: services.shortcutsEnabled,
    modalOpen: services.modalOpen, editing: services.editing,
    cursor, navigation: services.keyboardNavigation ? navigationNow : undefined, gestureActive: () => router.activeOwner !== null || zoomHeld,
    typeText: text => !!services.textInput?.type(text),
    modifierChanged: modifiers => modifierRelease.update(modifiers),
    // Focus leaving the board ends what is held, not what the person already did: with no gesture in the router, a change
    // still landing (a key's nudge, delete, style or turn of many items under a hold; a paste or a duplicate) is left to
    // land. Cancelled, a nudge of 220 PDF annotations followed by a click on the vault switcher was dropped and the switch
    // found nothing to save (aborted 57 ms after the key), and a paste followed by a click on Reload was lost.
    navigationReleased: () => services.settleMotion?.(),
    clearLatches: () => { services.textInput?.cancelPending(); cancelContinuations(); if (router.activeOwner || !session.isEditLanding) services.cancelPendingGestures(); spaceHeld = false; zoomHeld = false; shiftHeld = false; overview.leave(); showZoomCursor(); cursor.escape(); pointer.interrupt('flush'); modifierRelease.releaseAll(); services.clearLatches?.() },
    run: runBound,
  }, services.mac)
  function runBound(id: string, event: KeyboardEvent): boolean {
      if (!current()) return false
      const pasting = !router.activeOwner && !holdsMode(id) ? services.pasteLanding?.() ?? null : null
      if (pasting) {
        const behindPaste = pastesAwaitingInput > 0 ? {} : undefined
        keyQueued(behindPaste)
        void pasting.then(() => { keyActed(behindPaste); if (current()) runBound(id, event) })
          .catch(error => { if (!isCancellation(error)) services.error(error) })
        return true
      }
      const settlingHold = session.isGestureActive && !session.isInputGestureActive
      if (!router.activeOwner && (settlingHold || services.editLanding?.() === true)) {
        if (id === 'undo' && editable() && settlingHold && services.undoSettlingGestures?.()) return true
        if (!holdsMode(id)) {
          // A key made while released work lands acts on the landed board, as a press does: after the holds, once the change is
          // applied and the selection's handles are shown at its revision. Run on the old handles, a quick second Delete on a line's
          // vertex removed the vertex that had moved into the first one's index, not the one under the cursor. It is asked again
          // (`runBound`), so work that began meanwhile (a key queued before it) is waited for too, in order.
          let pending = true
          const acted = () => { if (pending) { pending = false; keyActed() } }
          const signal = new AbortController().signal
          keyQueued()
          void session.enqueueAfterGesture(signal, () => undefined)
            .then(() => services.whenLanded?.(signal)).then(() => services.selectionShown?.(signal))
            .then(() => { acted(); if (current()) runBound(id, event) })
            .catch(error => { acted(); if (!isCancellation(error)) services.error(error) })
          return true
        }
      }
      return runKey(id, event)
  }
  function navigationNow(): KeyboardNavigationPriority {
    const now = services.keyboardNavigation!(cursor.active)
    if (router.activeOwner || !session.isGestureActive || session.isInputGestureActive) return now
    const later = (direction: string, coarse: boolean): boolean => {
      void session.enqueueAfterGesture(new AbortController().signal, () => {
        if (!current()) return
        const then = services.keyboardNavigation!(cursor.active)
        if (then.hasSelection && editable()) then.nudge(direction, coarse); else then.pan(direction, coarse)
      }).catch(error => { if (!isCancellation(error)) services.error(error) })
      return true
    }
    return { ...now, hasSelection: true, nudge: later, pan: later }
  }
  function holdsMode(id: string): boolean {
    return id === 'pan.hold' || id === 'pan.release' || id === 'zoom.hold' || id === 'zoom.release' || id.startsWith('accessibility.')
  }
  function runKey(id: string, event: KeyboardEvent): boolean {
    if (id === 'accessibility.repeat' && view.a11y.repeatAnnouncement?.()) return true
    if (id === 'accessibility.contextMenu' && services.keyboardContextMenu) {
      const sample = cursor.active ? cursor.currentSample() : null
      const viewport = view.camera.viewport
      const surface = sample ? view.sampleToSurface(sample) : services.keyboardCursorInitial?.() ?? { x: viewport.width / 2, y: viewport.height / 2 }
      if (![surface.x, surface.y, viewport.width, viewport.height].every(Number.isFinite) || viewport.width <= 0 || viewport.height <= 0) return false
      const point = { x: Math.max(0, Math.min(viewport.width, surface.x)), y: Math.max(0, Math.min(viewport.height, surface.y)) }
      return services.keyboardContextMenu(point, surfaceToWorld(point, view.camera.camera))
    }
    if (id === 'escape') {
      if (overview.active) { overview.escape(); zoomHeld = false; showZoomCursor(); return true }
      const laserCleared = services.clearLaserTrail?.() ?? false
      const continuationCancelled = cancelContinuations(), cancelled = services.cancelPendingGestures()
      const interrupted = pointer.interrupt('escape')
      if (laserCleared || interrupted || cancelled || continuationCancelled) return true
      if (editable() && services.tools.getSnapshot().active.id !== 'select') { services.tools.escape(); return true }
    }
    if (id === 'undo') {
      const continuationCancelled = cancelContinuations(), cancelled = services.cancelPendingGestures()
      if (pointer.interrupt('undo') || cancelled || continuationCancelled) return true
      if (editable()) { services.history.undo(); return true }
    }
    if (id === 'redo' && editable()) {
      const continuationCancelled = cancelContinuations(), cancelled = services.cancelPendingGestures()
      if (cursor.active && router.activeOwner) { cursor.escape(); return true }
      if (pointer.interrupt('flush') || cancelled || continuationCancelled) return true
      services.history.redo(); return true
    }
    if (id === 'delete' && editable()) {
      const continuationCancelled = cancelContinuations(), cancelled = services.cancelPendingGestures()
      if (router.activeOwner) {
        if (cursor.active && router.activeOwner.pointerIds.has(-1)) cursor.escape(); else pointer.interrupt('os-cancel')
        return true
      }
      if (cancelled || continuationCancelled) return true
      const sample = cursor.currentSample()
      if (sample && services.keyboardHandleCommand?.(id, sample)) return true
    }
    if (id === 'edit.start' && editable() && services.textInput?.enter()) return true
    if (id.startsWith('style.')) flush()
    if (id === 'tool.lock' && editable()) { services.tools.toggleLocked(); return true }
    if (id === 'pan.hold') {
      spaceHeld = true
      if (!(router.activeOwner instanceof LiveInk)) return true
      let previous: Point
      return router.suspendInk(view.token, {
        begin: sample => { previous = physicalSurface(sample) },
        update: samples => { for (const sample of samples) { const point = physicalSurface(sample); view.camera.panBy({ x: previous.x - point.x, y: previous.y - point.y }); previous = point }; services.cameraChanged() },
        end: () => {},
      })
    }
    if (id === 'pan.release') {
      spaceHeld = false
      router.resumeInk(view.token)
      if (temporaryPan) pointer.interrupt('flush')
      return true
    }
    if (id === 'pointer.hold') {
      if (cursor.gesture) return true;
      if (!cursor.active) cursor.activate(services.keyboardCursorInitial?.() ?? { x: view.camera.viewport.width / 2, y: view.camera.viewport.height / 2 });
      commaHeld = cursor.enter(modifiersOf(event));
      return commaHeld;
    }
    if (id === 'pointer.release') {
      if (!commaHeld) return false;
      commaHeld = false;
      if (cursor.gesture) cursor.enter(modifiersOf(event));
      return true;
    }
    if (id === 'zoom.hold') { zoomHeld = true; services.zoomBrush().prepareOverview?.(); showZoomCursor(); return true }
    if (id === 'zoom.release') { overview.leave(); zoomHeld = false; showZoomCursor(); return true }
    if (id.startsWith('tool.bar.') && editable()) {
      const choice = services.tools.barTool(Number(id.slice('tool.bar.'.length)) - 1)
      if (!choice) return false
      if (choice.id === 'media') return services.commands.run('media.insert', event)
      cancelContinuations(); services.cancelPendingGestures()
      services.tools.setTool(choice.id, choice.variant); return true
    }
    if (id.startsWith('tool.') && editable()) {
      cancelContinuations(); services.cancelPendingGestures()
      const tool = id.slice(5)
      if (services.tools.getRegistration(tool)) { services.tools.setTool(tool); return true }
    }
    return services.commands.run(id, event)
  }
  let toolEpoch = services.tools.getSnapshot().selectionEpoch
  const updateMirror = () => {
    const snapshot = services.tools.getSnapshot()
    if (snapshot.selectionEpoch !== toolEpoch) {
      toolEpoch = snapshot.selectionEpoch
      if (!restoringTool) {
        services.textInput?.cancelPending()
        cancelContinuations(); services.cancelPendingGestures()
        if (cursor.gesture) cursor.escape()
        pointer.interrupt('flush')
      }
    }
    if (current() && editable() && !services.tools.syncingDocument) {
      const ops: Op[] = []
      const tool = TOOLS.find(id => id === snapshot.active.id)
      // A displaced tool is not the person's choice: writing the eraser into the document would bump its revision, and the
      // erase starting from that press would find the scene not ready. Restoring the tool writes nothing either way.
      if (tool && restoreTool === null && accelTool === null && session.doc.ui.tool !== tool) ops.push({ t: 'board', key: 'ui.tool', value: tool })
      const lockChanged = session.doc.view.toolLock !== snapshot.locked
      if (lockChanged) ops.push({ t: 'board', key: 'view.toolLock', value: snapshot.locked })
      try {
        if (ops.length) session.apply({ origin: 'host', label: 'Tool state', ops }).release()
        if (lockChanged) services.persistToolLock?.(snapshot.locked)
      } catch (error) { services.error(error) }
    }
    if (current()) view.a11y.toolState(snapshot)
    if (editable() && snapshot.active.id === 'eraser') view.surface.dataset.boardCursor = 'eraser'
    else delete view.surface.dataset.boardCursor
  }
  const stopMirror = services.tools.subscribe(updateMirror)
  const stopLanding = services.onLandingChanged?.(syncWaiting)
  // A paste takes its place behind the presses and keys made before it: once they have acted, and the gestures they began have
  // let go, its target (selection, view) is read (`nativeClipboardController` `pasteEvent`).
  const inputSettled = (signal: AbortSignal): Promise<void> | null => {
    const presses = pointer.whenReplayed(signal), upTo = keysQueued
    if (!presses && keysActed >= upTo) return null
    const keys = () => keysActed >= upTo ? undefined : new Promise<void>((resolve, reject) => {
      const waiter = { upTo, resolve: () => { signal.removeEventListener('abort', abort); resolve() } }
      const abort = () => { if (keysActedWaiters.delete(waiter)) reject(new DOMException('Cancelled', 'AbortError')) }
      keysActedWaiters.add(waiter); signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) abort()
    })
    const settled = (presses ?? Promise.resolve()).then(keys).then(() => session.enqueueAfterGesture(signal, () => undefined))
    pastesAwaitingInput++
    const done = () => { if (--pastesAwaitingInput === 0) keysBehindPaste.clear() }
    void settled.then(done, done)
    return settled
  }
  services.bindInputSettled?.(inputSettled)
  const stopSession = session.subscribe(() => {
    if (!current() || !editable()) return
    const snapshot = services.tools.getSnapshot()
    services.tools.withDocumentSync(() => {
      if (snapshot.locked !== session.doc.view.toolLock) {
        services.tools.setLocked(session.doc.view.toolLock)
        services.persistToolLock?.(session.doc.view.toolLock)
      }
      const tool = session.doc.ui.tool
      services.tools.adoptTool(tool)
    })
  })
  updateMirror()
  const detach = () => {
    if (!live) return
    flush()
    if (accelTool !== null) releaseAccelEraser()
    delete view.surface.dataset.boardCursor
    window.removeEventListener('pagehide', pagehide)
    stopFlush?.(); delegated?.dispose(); unbindPointer(); unbindChromeDrag(); doubleTap.dispose(); edgeScroll.dispose(); cursor.dispose(); stopCursor?.(); modifierRelease.dispose()
    pointer.dispose()
    live = false
    stopLanding?.(); syncWaiting(); services.bindInputSettled?.(null)
    for (const waiter of [...keysActedWaiters]) { keysActedWaiters.delete(waiter); waiter.resolve() }
    view.surface.removeEventListener('keydown', keyActivity, true)
    view.surface.removeEventListener('wheel', wheelActivity, true)
    view.surface.removeEventListener('dragover', dragover)
    view.surface.removeEventListener('drop', drop)
    view.surface.removeEventListener('auxclick', auxclick)
    view.surface.removeEventListener('dblclick', draggedDoubleClick, true)
    view.surface.removeEventListener('dblclick', doubleClick)
    view.surface.removeEventListener('pointerdown', down, true)
    view.surface.removeEventListener('pointermove', move, true)
    view.surface.removeEventListener('pointerleave', forgetPointer, true)
    view.surface.removeEventListener('pointerup', up, true)
    view.surface.removeEventListener('pointercancel', up, true)
    view.surface.removeEventListener('lostpointercapture', up, true)
    services.tools.releasePenOwner(owner, performance.now()); stopPenContacts(); stopSharedPenMode()
    stopPenMode?.(); stopKeys(); stopWheel(); stopPace(); stopFrame(); stopSession(); stopMirror()
    try { stopWet() } finally { handover.dispose() }
    if (attached.get(view.surface) === detach) attached.delete(view.surface)
    services.tools.releaseInput(owner)
  }
  attached.set(view.surface, detach)
  return detach
}
