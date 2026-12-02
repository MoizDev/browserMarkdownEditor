import type { Rect, Rgba, ViewState } from '../../platform/types';
import type { FrameBudget, GpuReleaseReason, Layer } from '../../platform/render/types';
import type { LayerHost } from '../../platform/render/compositor.types';
import type { ByteLease, GfxDevice, GpuPass, TextureHandle } from '../../platform/render/gfx/api';
import { QuadList } from '../layer/quadList';
import { auditCount } from '../../platform/render/renderAudit';

export interface PdfHighlightRects {
    readonly find: readonly Readonly<Rect>[];
    readonly current: readonly Readonly<Rect>[];
    readonly selection: readonly Readonly<Rect>[];
}
export interface PdfHighlightPalette {
    readonly find: Rgba;
    readonly current: Rgba;
    readonly selection: Rgba;
}

// Edges land on whole device pixels: a pixel is highlighted exactly when its centre is inside, which is what the
// GPU's quads already did. canvas2d anti-aliased the fractional edges instead, so the two backends differed there,
// and where two pieces of one highlight met mid-pixel that pixel took the colour twice (a darker seam).
function deviceRect(rect: Readonly<Rect>, view: ViewState, out: Rect): Rect {
    const scale = view.camera.z * view.viewport.dpr;
    const left = Math.round((rect.x - view.camera.x) * scale), top = Math.round((rect.y - view.camera.y) * scale);
    out.x = left;
    out.y = top;
    out.width = Math.round((rect.x + rect.width - view.camera.x) * scale) - left;
    out.height = Math.round((rect.y + rect.height - view.camera.y) * scale) - top;
    return out;
}
function visible(rect: Rect, view: ViewState): boolean {
    return rect.width > 0 && rect.height > 0 && rect.x < view.viewport.width * view.viewport.dpr &&
        rect.y < view.viewport.height * view.viewport.dpr && rect.x + rect.width > 0 && rect.y + rect.height > 0;
}
function channel(value: number): number { return Math.round(Math.max(0, Math.min(1, value)) * 255); }
// The premultiplied bytes the GPU samples; canvas2d fills with the colour they stand for, so both backends blend
// the same value (from the unquantised colour, canvas2d's selection came out 187,207,255 against WebGL2's 187,206,255).
function texel(color: Rgba): [number, number, number, number] {
    const alpha = Math.max(0, Math.min(1, color[3]));
    return [channel(color[0] * alpha), channel(color[1] * alpha), channel(color[2] * alpha), channel(alpha)];
}
function css(color: Rgba): string {
    const [r, g, b, a] = texel(color);
    return a ? `rgba(${r * 255 / a}, ${g * 255 / a}, ${b * 255 / a}, ${a / 255})` : 'transparent';
}

export class PdfTextHighlightLayer implements Layer {
    private rects: PdfHighlightRects = { find: [], current: [], selection: [] };
    private texture: { device: GfxDevice; handle: TextureHandle } | null = null;
    private disposed = false;
    private pending = false;
    private lease: ByteLease | null = null;
    private readonly scratch: Rect = { x: 0, y: 0, width: 0, height: 0 };
    private readonly quads = new QuadList();
    private paletteRefused = false;
    private awaiting = false;

    private fills: readonly string[];

    constructor(private readonly host: LayerHost, private palette: PdfHighlightPalette) {
        this.fills = [css(palette.find), css(palette.current), css(palette.selection)];
    }

    setRects(rects: PdfHighlightRects): void {
        // Reported bytes need a covering reservation: an unreserved report made every governor readout throw
        // 'unaccounted' once find or a selection had highlights. A refused reservation still shows the highlights,
        // which are a few rectangles, but reports nothing it does not hold.
        const bytes = (rects.find.length + rects.current.length + rects.selection.length) * 32;
        if (this.lease) { this.host.allocator.cpu.release(this.lease); this.lease = null; }
        if (bytes) this.lease = this.host.allocator.cpu.reserve(bytes);
        this.rects = rects;
        this.host.invalidate('pdf-text-highlights');
    }
    setPalette(palette: PdfHighlightPalette): void {
        this.palette = palette;
        this.fills = [css(palette.find), css(palette.current), css(palette.selection)];
        this.paletteRefused = false;
        this.releaseGpu('pressure');
        this.host.invalidate('pdf-text-highlight-colours');
    }
    prepare(_view: ViewState, budget: FrameBudget): void {
        this.pending = false;
        const device = this.host.device();
        if (!device || this.disposed || this.texture?.device === device || this.paletteRefused) return;
        if (this.texture) this.releaseGpu('pressure');
        if (budget.shouldYield()) { this.pending = true; return; }
        // Storage before budget: a claim spent on a refused reservation starves the next upload (see tileLayer uploadTile).
        const lease = this.host.allocator.gpu.reserve(12);
        if (!lease) { this.awaitCapacity(); return; }
        if (!budget.claimUpload(12)) { this.host.allocator.gpu.release(lease); this.pending = true; return; }
        let handle: TextureHandle;
        try { handle = device.createTexture(3, 1, 'rgba8', ['sample', 'copy-dst'], lease); }
        catch { this.host.allocator.gpu.release(lease); this.refusePalette(); return; }
        const colors = [this.palette.find, this.palette.current, this.palette.selection];
        const pixels = new Uint8Array(12);
        colors.forEach((color, index) => pixels.set(texel(color), index * 4));
        try {
            device.writeTexture(handle, { x: 0, y: 0, width: 3, height: 1 },
                { source: pixels, rowBytes: 12, premultiplied: true, colorSpace: 'srgb', origin: 'top-left' });
            this.texture = { device, handle };
        } catch { device.destroy(handle); this.refusePalette(); }
    }
    private refusePalette(): void {
        this.paletteRefused = true;
        auditCount('pdf-text-highlight', 'palette-refused');
    }
    private awaitCapacity(): void {
        const allocator = this.host.allocator.gpu;
        if (!allocator.whenAvailable) { this.pending = true; return; }
        if (this.awaiting) return;
        this.awaiting = true;
        allocator.whenAvailable(() => { this.awaiting = false; this.host.invalidate('pdf-text-highlight-capacity'); }, 12);
    }
    drawGpu(pass: GpuPass, view: ViewState): void {
        const texture = this.texture;
        if (!texture || texture.device !== this.host.device() || this.disposed) return;
        const quads = this.quads;
        quads.reset();
        this.addGpuGroup(quads, view, this.rects.find, 0);
        this.addGpuGroup(quads, view, this.rects.current, 1);
        this.addGpuGroup(quads, view, this.rects.selection, 2);
        quads.drawAll(batch => this.host.drawTexturedQuads(pass, texture.handle, batch, { opacity: 1, sampling: 'nearest' }));
    }
    draw2d(ctx: CanvasRenderingContext2D, view: ViewState): void {
        if (this.disposed) return;
        ctx.save();
        try {
            this.draw2dGroup(ctx, view, this.rects.find, this.fills[0]);
            this.draw2dGroup(ctx, view, this.rects.current, this.fills[1]);
            this.draw2dGroup(ctx, view, this.rects.selection, this.fills[2]);
        } finally { ctx.restore(); }
    }
    private addGpuGroup(quads: QuadList, view: ViewState, rects: readonly Readonly<Rect>[], column: number): void {
        const source = { x: column, y: 0, width: 1, height: 1 };
        for (const rect of rects) {
            deviceRect(rect, view, this.scratch);
            if (visible(this.scratch, view)) quads.add(source, this.scratch);
        }
    }
    private draw2dGroup(ctx: CanvasRenderingContext2D, view: ViewState, rects: readonly Readonly<Rect>[], fill: string): void {
        ctx.fillStyle = fill;
        for (const rect of rects) {
            deviceRect(rect, view, this.scratch);
            if (visible(this.scratch, view)) ctx.fillRect(this.scratch.x, this.scratch.y, this.scratch.width, this.scratch.height);
        }
    }
    releaseGpu(reason: GpuReleaseReason): void {
        if (this.texture && reason !== 'context-lost') this.texture.device.destroy(this.texture.handle);
        this.texture = null; this.pending = false;
    }
    memory(): { gpuBytes: number; cpuBytes: number } {
        return { gpuBytes: this.texture ? 12 : 0, cpuBytes: this.lease?.bytes ?? 0 };
    }
    needsFrame(): boolean { return this.pending; }
    dispose(): void {
        if (this.disposed) return;
        this.disposed = true; this.releaseGpu('pressure');
        this.rects = { find: [], current: [], selection: [] };
        if (this.lease) { this.host.allocator.cpu.release(this.lease); this.lease = null; }
    }
}
