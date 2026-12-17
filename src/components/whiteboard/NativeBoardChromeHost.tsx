import { useCallback, useMemo, useSyncExternalStore } from 'react';
import { translateBoard } from '../../whiteboard/chrome/language';
import type { BoardQuestion } from './useNativeBoardDialogs';
import { NativeBoardChrome, type NativeBoardChromeProps } from './NativeBoardChrome';
import type { NativeViewLease } from './nativeViewLease';
import { boardPageStack } from '../../whiteboard/model/pages';
import { notebookPaperToggle, pageViewToggles } from './pagedStrip';
import { PageNumberField } from './PagedNavigation';
import type { HeaderPageControls } from './chrome/BoardHeader';
import NativeNotebookThumbnails from './NativeNotebookThumbnails';
import { useNativeSheetControls } from './useNativeSheetControls';

export interface NativeBoardChromeHostProps extends Omit<NativeBoardChromeProps, 'sheetName' | 'openSheets' | 'pageControls' | 'pagedStrip'> {
    readonly lease: NativeViewLease;
    readonly confirm: (question: BoardQuestion) => Promise<boolean>;
    readonly canWrite: () => boolean;
    readonly capturePage: (index: number, maxSide: number, signal: AbortSignal) => Promise<Blob>;
    readonly notebook?: {
        readonly inverted: boolean;
        readonly setInverted: (value: boolean) => void;
        readonly thumbnailsOpen: boolean;
        readonly setThumbnailsOpen: (value: boolean) => void;
    };
}

export function NativeBoardChromeHost({ lease, confirm, canWrite, capturePage, notebook, ...props }: NativeBoardChromeHostProps) {
    const lang = useSyncExternalStore(props.language.subscribe, props.language.getSnapshot, props.language.getSnapshot);
    const { currentOwner } = props;
    const styleOwner = useCallback(() => currentOwner() && canWrite(), [currentOwner, canWrite]);
    const sheets = useNativeSheetControls({ runtime: props.runtime, lease, current: currentOwner, canWrite,
        readOnly: props.readOnly, isVisible: props.isVisible, direction: lang.table.dir,
        translate: (key, values) => translateBoard(lang.table, key, values), confirm, onError: props.reportError });
    const navigation = useSyncExternalStore(lease.subscribe, lease.getNavigationSnapshot, lease.getNavigationSnapshot);
    const getRevision = useCallback(() => props.runtime.session.doc.rev, [props.runtime]);
    const jump = useCallback((page: number) => lease.jump(page), [lease]);
    const host = props.runtime.session.doc.host;
    const stack = useMemo(() => boardPageStack(host), [host]);
    if (host.kind !== 'whiteboard' && (!notebook || !stack)) throw new Error('Paged board controls need the actual page view');
    const t = (key: string, values?: Readonly<Record<string, string | number>>) => translateBoard(lang.table, key, values);
    const paged = host.kind !== 'whiteboard' && notebook && stack ? notebook : null;
    const pagedStrip: HeaderPageControls | undefined = paged && stack ? {
        toggles: [
            ...pageViewToggles({ inverted: paged.inverted, thumbnailsOpen: paged.thumbnailsOpen, t,
                toggleInversion: () => paged.setInverted(!paged.inverted), toggleThumbnails: () => paged.setThumbnailsOpen(!paged.thumbnailsOpen) }),
            ...(host.kind === 'notebook' ? [notebookPaperToggle({ paper: host.paper, readOnly: props.readOnly, readOnlyReason: props.readOnlyReason,
                locale: lang.locale, dir: lang.table.dir, t, changePaper: sheets.controls.changePaper, addPage: sheets.controls.addPage,
                deleteLastPage: () => { void sheets.controls.deleteLastPage(); } })] : []),
        ],
        page: <PageNumberField page={navigation.page} count={host.kind === 'notebook' ? host.paper.pageCount : stack.rects.length} t={t} jump={jump} />,
    } : undefined;
    const thumbnails = paged && stack ? <div className="board-paper-thumbs">
        <NativeNotebookThumbnails pages={stack.rects} revision={getRevision()} page={navigation.page} isVisible={props.isVisible}
            current={props.currentOwner} currentRevision={getRevision} capturePage={capturePage} jump={jump} onError={props.reportError}
            open={paged.thumbnailsOpen} onOpenChange={paged.setThumbnailsOpen}
            reorder={props.readOnly || host.kind !== 'notebook' ? undefined : (from, to) => {
                try { sheets.controls.reorderPage(from, to); } catch (error) { props.reportError(error); }
            }} />
    </div> : undefined;
    return <><NativeBoardChrome {...props} currentOwner={styleOwner} sheetName={sheets.sheetName} openSheets={sheets.openSheets}
        pageControls={thumbnails} pagedStrip={pagedStrip} paletteSheets={sheets.controls} />{sheets.menu}</>;
}
