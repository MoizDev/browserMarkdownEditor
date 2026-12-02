import type { ViewState } from '../../platform/render';
import { FULL_RES_MAX_VIEWPORTS_PER_S } from '../layer/tileDemand';
import type { PdfEmphasisMotion } from './controller';

/** How a view holds its pages for the emphasis probes: `passing` them faster than a sharp tile is started (a fling crosses
 *  dozens), `drawing` them (moving slower, or stopped while its own tiles still land), or at `rest`. `landed`: every tile
 *  the resting view's plan asks for has been drawn. Kept apart from the controller, which the agent's text reader loads
 *  without the tile layer. */
export function pdfEmphasisMotion(view: Pick<ViewState, 'moving' | 'velocity' | 'viewport' | 'camera'>, landed: boolean): PdfEmphasisMotion {
    if (!view.moving) return landed ? 'rest' : 'drawing';
    return Math.abs(view.velocity?.y ?? 0) * view.camera.z < FULL_RES_MAX_VIEWPORTS_PER_S * view.viewport.height ? 'drawing' : 'passing';
}
