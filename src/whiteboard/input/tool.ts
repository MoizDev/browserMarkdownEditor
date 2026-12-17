export interface InputToken {
  readonly vaultEpoch: number
  readonly tabId: string
  readonly sessionGeneration: number
  readonly viewGeneration: number
}

export interface RealSample {
  readonly pointerId: number
  readonly sequence: number
  readonly source: 'pen' | 'touch' | 'mouse' | 'keyboard'
  readonly x: number
  readonly y: number
  readonly surfaceX?: number
  readonly surfaceY?: number
  readonly pressure: number
  readonly pressureKnown: boolean
  readonly time: number
  readonly buttons: number
  readonly tiltX: number
  readonly tiltY: number
  readonly twist: number
  readonly clicks?: number
}

export function sampleSurface(sample: RealSample, keyboard: (sample: RealSample) => { readonly x: number; readonly y: number }): { readonly x: number; readonly y: number } {
  if (sample.source === 'keyboard') return keyboard(sample)
  if (!Number.isFinite(sample.surfaceX) || !Number.isFinite(sample.surfaceY)) throw new Error('Physical sample has no presented surface mapping')
  return { x: sample.surfaceX!, y: sample.surfaceY! }
}

export interface Modifiers {
  readonly shift: boolean
  readonly alt: boolean
  readonly accel: boolean
  readonly control: boolean
}

export type GestureKind = 'ink' | 'erase' | 'laser' | 'node-edit' | 'pan' | 'pinch' | 'zoom-brush' | 'marquee'
export type FinishReason = 'up' | 'flush' | 'capture-lost' | 'os-cancel' | 'tool-change' | 'escape' | 'undo'
/** `'pointer'`: the browser took a finger's pointer away mid-gesture (`pointercancel`, a lost capture); a mouse's or a pen's ends
 * as a release (`pointer.ts` `cancel`). */
export type CancelReason = 'undo' | 'escape' | 'invalidated' | 'pointer'
/**
 * Why a gesture the person did not end was not applied (`selectServices` `dropped`, counted as `board-input:dropped:…`, never
 * shown to the person):
 * - `'stale'`: the board kept changing under it (`LAND_ATTEMPTS` plans or queries in a row outrun);
 * - `'not-writable'`: the board stopped being editable (read-only, hidden, its session ended);
 * - `'pointer'`: the browser took the pointer away;
 * - `'interrupted'`: something else ended it: a tool key or Delete pressed mid-drag, focus leaving the board, the view going.
 */
export type DroppedCause = 'stale' | 'not-writable' | 'pointer' | 'interrupted'
/** Why a gesture ended from outside (`finish` without an up, or `cancel`), as a `DroppedCause`: null when the person ended it. */
export function droppedCause(reason: FinishReason | CancelReason, writable: boolean): DroppedCause | null {
  if (reason === 'escape' || reason === 'undo') return null
  if (reason === 'pointer' || reason === 'capture-lost' || reason === 'os-cancel') return 'pointer'
  return writable ? 'interrupted' : 'not-writable'
}

export interface GestureOwner {
  readonly pointerIds: ReadonlySet<number>
  readonly kind: GestureKind
  update(samples: readonly RealSample[], modifiers: Modifiers): void
  suspend?(): void
  discard?(): void
  finish(reason: FinishReason): void
  cancel(reason: CancelReason): void
}

export interface Tool<Context = unknown> {
  readonly id: string
  readonly holdsNoGesture?: boolean
  begin(sample: RealSample, modifiers: Modifiers, context: Context): GestureOwner | null
}

export function sameInputToken(a: InputToken, b: InputToken): boolean {
  return a.vaultEpoch === b.vaultEpoch && a.tabId === b.tabId &&
    a.sessionGeneration === b.sessionGeneration && a.viewGeneration === b.viewGeneration
}

export const CLICK_SLOP_CSS = 8
export const MULTI_CLICK_MS = 500
export const MULTI_CLICK_CSS: Readonly<Record<RealSample['source'], number>> = { mouse: CLICK_SLOP_CSS, pen: 16, touch: 24, keyboard: 0 }
