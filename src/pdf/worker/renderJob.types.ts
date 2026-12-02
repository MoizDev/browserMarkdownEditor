import type { DeviceRect } from '../engine/types';

export interface RenderSliceHooks {
    readonly signal: AbortSignal;
    heartbeat(): void;
    cooperate?(): Promise<void>;
}
export interface CopiedTile {
    readonly pixels: ArrayBuffer;
    readonly w: number;
    readonly h: number;
    readonly originX: number;
    readonly originY: number;
    /** Time spent drawing (the job's steps) and copying the tile out of the engine. */
    readonly renderMs: number;
    readonly copyMs: number;
}
export interface RenderTileBounds { readonly rect: DeviceRect; readonly maxTileEdge: number; readonly maxTileBytes: number }
