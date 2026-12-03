import type { PageGeometry } from '../../platform/types';
import type { PlatformLayerDefinition, Rect } from '../../platform/render';
import type { CompositorBackend } from '../../platform/render/compositor.types';
import type { CaptureRequest, CaptureSnapshot } from '../../platform/render/capture';
import type { ViewportInsets } from '../../platform/render/camera';
import type { MemoryAllocator } from '../../platform/render/memoryGovernor';
import type { PdfPool } from '../pool/types';
import type { WriterSource } from '../writing/protocol';
import type { EmphasisAvailability } from '../../types/reading';
import type { WheelPacer } from '../../whiteboard/input/navigation';

export interface PdfInkBackdropOptions {
    pool: PdfPool;
    source: WriterSource;
    readOnly: boolean;
    isCurrent(): boolean;
    isVisible(): boolean;
    isFocused(): boolean;
    emphasisEnabled(): boolean;
    onError(error: unknown): void;
    onUpdating?(updating: boolean): void;
    /** What the board's chrome covers of the view, so the page the view rests on is the one its page box names (`pageInView`). */
    insets?: ViewportInsets;
    /** The Word emphasis toggle's availability on the page the view rests on, each time it changes. */
    onEmphasis?(availability: EmphasisAvailability): void;
    signal?: AbortSignal;
}
export interface PdfInkBackdrop {
    pages: readonly { width: number; height: number }[];
    layers: readonly PlatformLayerDefinition[];
    resolveGeometry(page: number, signal: AbortSignal): Promise<PageGeometry>;
    captureSnapshot(request: CaptureRequest, memory: MemoryAllocator): CaptureSnapshot;
    capture: {
        renderPage(page: number, maxSide: number, signal?: AbortSignal): Promise<ImageBitmap>;
        captureRegion(rect: Rect, maxSide: number, signal?: AbortSignal): Promise<ImageBitmap>;
    };
    setVisible(visible: boolean, focused?: boolean): void;
    /** Paces the board's wheel scroll over the PDF by the pages it has pictures of (`pdf/layer/wheelPace.ts`). */
    readonly wheelPace: WheelPacer;
    fontEpoch(): number;
    notePresentation(backend: CompositorBackend): void;
    dispose(): void;
}
