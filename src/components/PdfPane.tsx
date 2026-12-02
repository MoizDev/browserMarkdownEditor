import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReactNode } from 'react';
import { useFileSystem } from '../context/FileSystemContext';
import { readPdfRole } from '../utils/pdfRoleRead';
import { dropPdfStandInFrame, pdfStandInFrame, presentedPdfRotation, subscribePdfRotationStandIn, type PdfStandInFrame } from '../utils/pdfRotationStandIn';
import { ClassicPdfError, classicPdfFailureIsFatal, createClassicPdfHealth } from '../utils/pdfClassicHealth';
import PdfRenderNotice from './PdfRenderNotice';
import { PartFailureBox } from './ErrorBoundary';
import { isAppReplaced } from '../platform/chunkLoad';
import ConfirmDialog from './ConfirmDialog';
import { USER_TEXT_NAVIGATION_CAUSES } from '../utils/pdfReadingText';
import type { PdfTextAnchor, PdfTextReader, PdfTextTypography } from '../utils/pdfReadingText';
import { readPdfNavigationRevision, readPdfViewPos, writePdfViewPos } from '../utils/pdfViewState';
import type { PdfViewPos } from '../utils/pdfViewState';
import { canRebuildAnnotatedPdf, isEditablePdfRole, pdfRoleNotice, revokePdfRole, revokePdfSource } from '../utils/pdfRole';
import { getPdfRenderData } from '../utils/pdfRenderCache';
import type { PdfAnnotationPreflight, PdfRole } from '../utils/pdfRole';

import { peekPdfFindMemory, retainPdfFindMemory } from '../utils/pdfFindHighlight';
import type { PdfFindMemory } from '../utils/pdfFindHighlight';
import DiskBar from './DiskBar';
import { useActivated, useFloatingSlot } from './floatingSlot';
import { saveFailed, subscribeSaveNotices } from '../utils/saveNotices';
import { pdfTurnHeld, pdfTurnQueued, subscribePdfTurnHolds } from '../utils/pdfTurnHold';
import type { ActiveFile, DiskAction, EditorMode, PdfRebuildNotice } from '../types';
import type { LocationCause, PdfReadingBinding, ReaderCapabilities, ReaderIdentity, ReaderToken } from '../types/reading';
import type { DiskVersion } from '../utils/diskVersion';
import { registerReadingSurface } from '../utils/documentReading';
import { flushPdfTextViewState } from '../utils/readerViewState';
import { pdfNativeEmphasisAvailability } from '../utils/pdfEmphasisAvailability';
import { getSessionIdentity, subscribeSessionIdentity } from '../utils/sessionIdentity';
import { readPdfSessionRoute, subscribePdfSessionRoute } from '../utils/pdfSessionRoute';
import { assertPdfPrintAllowed, PDF_PRINT_UNKNOWN, tiledPdfCapabilities } from '../utils/pdfCapabilities';
import { requestVaultSearch } from '../utils/searchRequest';
import { pdfEngineAvailableInBuild } from '../utils/pdfEngineAvailability';
import { routeEngines } from '../utils/engineRouting';
import type { PdfTiledTextSurfaceProps } from './PdfTiledTextSurface.types';
import type { PdfTiledPresentation } from './PdfTiledView';
import type { EmphasisAvailability } from '../types/reading';
import './PdfPane.css';

import { getPdfInkSourceState } from '../whiteboard/host/pdfInkSourceState';

import { nativePdfEntrySlot, pdfTiledSurfaceSlot, pdfTiledTextSurfaceSlot } from './pdfSurfaceModules';
import { PAGED_TOP_INSET } from '../utils/pagedChrome';

const PdfTiledSurface = pdfTiledSurfaceSlot.View;
const PdfTiledTextSurface = pdfTiledTextSurfaceSlot.View;
const NativePdfEntry = nativePdfEntrySlot.View;
const NATIVE_PDF_ZOOM = Object.freeze({ min: 0.4, max: 4 });
const NATIVE_PDF_INSETS = Object.freeze({ left: 28, right: 28, top: PAGED_TOP_INSET, bottom: 0 });
const noSubscription = () => () => {};

export interface PdfPaneProps {
    documentId: string;
    onNativeCanvasReady: import('../types/reading').NativeCanvasReady;
    attachCanvasSession?: import('../utils/canvasSessionBridge').AttachCanvasSession;
    reading?: PdfReadingBinding;
    nativeCanvasHost?: import('../types/nativeCanvas').NativeCanvasHost;
    file: ActiveFile;
    theme: import('../types').Theme;
    onToggleMode(path: string): void;
    isVisible: boolean;
    isFocused: boolean;
    slotIndex: number;
    slotLeft: number;
    slotWidth: number;
    onFocusPane: (path: string) => void;
    mode: EditorMode;
    onPreparePrint: (path: string) => Promise<{ bytes: Uint8Array; valid: () => boolean; validate: () => Promise<boolean> }>;
    onUnsignedPdfCopy?: (identity: ReaderIdentity, version: DiskVersion) => Promise<void>;
    onOpenNotebookSource: (pdfPath: string, notebookPath: string) => void | Promise<void>;
    onRotate: (path: string, delta: number, pageIndex?: number) => void;
    onAdoptSavedInk?: (path: string) => Promise<boolean>;
    isDirty: boolean;
    disk?: 'conflict' | 'deleted';
    diskMineLost?: boolean;
    onDiskAction: (path: string, action: DiskAction) => Promise<void>;
    onAnnotationPreflight?: (identity: ReaderIdentity, value: PdfAnnotationPreflight) => void;
    pdfRebuild?: PdfRebuildNotice;
    pdfRebuildApproval?: { generation: string };
}

interface PdfSource {
    entry: object;
    role: PdfRole;
    handle: FileSystemFileHandle;
    path: string;
}


function shownError(error: unknown, fallback: string): string {
    const message = error instanceof Error ? error.message.trim() : '';
    if (/^[A-Z“][^:]*[.!?…]$/.test(message) && (!(error instanceof Error) || error.name === 'Error' || error.name === 'AbortError')) return message;
    console.error(error);
    return fallback;
}
const DEFAULT_TEXT_TYPOGRAPHY: PdfTextTypography = { family: 'serif', size: 18, leading: 1.6, measure: 'comfortable', margins: 'medium', theme: 'follow-app' };

function PdfPane({ documentId, reading, file, theme, nativeCanvasHost, attachCanvasSession, onNativeCanvasReady, onToggleMode, isVisible, isFocused, slotIndex, slotLeft, slotWidth, onFocusPane, mode: requestedMode, onPreparePrint, onUnsignedPdfCopy, onOpenNotebookSource, onRotate, onAdoptSavedInk, isDirty, disk, diskMineLost, onDiskAction, onAnnotationPreflight, pdfRebuildApproval, pdfRebuild }: PdfPaneProps) {
    const { readBytesVersioned } = useFileSystem();
    const turnHeld = useSyncExternalStore(subscribePdfTurnHolds, () => pdfTurnHeld(documentId), () => false);
    const annotateQueued = useSyncExternalStore(subscribePdfTurnHolds, () => pdfTurnQueued(documentId), () => false);
    const mode: EditorMode = turnHeld ? 'read' : requestedMode;
    const appSession = useSyncExternalStore(subscribeSessionIdentity,
        () => getSessionIdentity(documentId), () => undefined);
    const pdfRoute = useSyncExternalStore(subscribePdfSessionRoute,
        () => reading ? (appSession ? readPdfSessionRoute(appSession) : undefined) : 'tiled', () => undefined);
    const tiled = pdfRoute === 'tiled';
    const [tiledSource, setTiledSource] = useState<PdfTiledTextSurfaceProps['source'] | null>(null);
    const currentTiledSource = tiledSource && appSession && tiledSource.session.token.vaultEpoch === reading?.identity.vaultEpoch &&
        tiledSource.session.token.documentId === documentId && tiledSource.session.token.session === appSession.serial &&
        tiledSource.session.token.bytesGeneration === appSession.bytesGeneration ? tiledSource : null;
    const printOwner = useRef({ tiled, mode, source: currentTiledSource, identity: reading?.identity });
    printOwner.current = { tiled, mode, source: currentTiledSource, identity: reading?.identity };
    const root = useRef<HTMLDivElement>(null), viewerActions = useRef<{ openFind(): void }>(null);
    const [print, setPrint] = useState<'closed' | 'confirm' | 'preparing' | 'ready'>('closed');
    const [printError, setPrintError] = useState('');
    const printEpoch = useRef(0), printPending = useRef<number | null>(null), printExpiry = useRef<number | null>(null);
    const printReady = useRef<{ url: string; valid: () => boolean; validate: () => Promise<boolean> } | null>(null);
    const printPopup = useRef<Window | null>(null);
    const cancelPrint = useCallback(() => {
        ++printEpoch.current; printPending.current = null;
        if (printExpiry.current !== null) window.clearTimeout(printExpiry.current);
        printExpiry.current = null;
        printPopup.current?.close(); printPopup.current = null;
        if (printReady.current) URL.revokeObjectURL(printReady.current.url);
        printReady.current = null;
        setPrint('closed'); setPrintError('');
    }, []);
    useEffect(() => { if (!isVisible || !isFocused) cancelPrint(); }, [isVisible, isFocused, cancelPrint]);
    useLayoutEffect(() => { cancelPrint(); }, [file.path, file.handle, mode, reading?.identity.vaultId, reading?.identity.vaultEpoch, reading?.identity.documentId, reading?.identity.diskRev, cancelPrint]);
    useEffect(() => () => { ++printEpoch.current; if (printExpiry.current !== null) window.clearTimeout(printExpiry.current); printPopup.current?.close(); if (printReady.current) URL.revokeObjectURL(printReady.current.url); }, []);
    const preparePrint = async () => {
        if (print === 'preparing' || printPending.current !== null || printPopup.current) return;
        const epoch = ++printEpoch.current;
        printPending.current = epoch;
        setPrint('preparing'); setPrintError('');
        try {
            const source = tiled ? currentTiledSource : null, identity = reading?.identity;
            const nativeIdentity = mode === 'edit' ? nativeCanvasHost?.identity(documentId) : undefined;
            const checkPolicy = () => {
                const live = printOwner.current;
                if (live.tiled !== tiled || live.mode !== mode) throw new Error('The PDF viewer changed. Prepare it again before printing.');
                if (!tiled) return;
                if (mode === 'edit') {
                    if (!nativeIdentity || !nativeCanvasHost?.canWrite(nativeIdentity)) throw new Error('Print this PDF from its Original view; annotation printing needs an editable, verified copy.');
                    return;
                }
                const current = live.identity;
                if (!source || !identity || !live.tiled || live.source !== source || !current ||
                    current.vaultId !== identity.vaultId || current.vaultEpoch !== identity.vaultEpoch ||
                    current.documentId !== identity.documentId || current.byteGeneration !== identity.byteGeneration ||
                    !source.session.isCurrent() || source.document.poolDocument.closed) throw new Error(PDF_PRINT_UNKNOWN);
                assertPdfPrintAllowed(tiledPdfCapabilities(source.document.poolDocument.info));
            };
            checkPolicy();
            const result = await onPreparePrint(file.path);
            if (printEpoch.current !== epoch) return;
            checkPolicy();
            if (!result.valid()) throw new Error('The document changed while preparing to print.');
            const url = URL.createObjectURL(new Blob([result.bytes.slice().buffer], { type: 'application/pdf' }));
            printReady.current = { url,
                valid: () => { try { checkPolicy(); return result.valid(); } catch { return false; } },
                validate: async () => { try { checkPolicy(); const valid = await result.validate(); checkPolicy(); return valid; } catch { return false; } } };
            printExpiry.current = window.setTimeout(() => {
                if (printReady.current?.url !== url) return;
                ++printEpoch.current; printPopup.current?.close(); printPopup.current = null;
                URL.revokeObjectURL(url); printReady.current = null; printExpiry.current = null;
                setPrintError('The prepared PDF expired. Prepare it again to print.'); setPrint('confirm');
            }, 60_000);
            setPrint('ready');
        } catch (error) {
            if (printEpoch.current !== epoch) return;
            setPrintError(shownError(error, 'This PDF could not be prepared for printing. Try again in a moment; nothing was changed.')); setPrint('confirm');
        } finally { if (printPending.current === epoch) printPending.current = null; }
    };
    const openPrint = async () => {
        if (printPopup.current) return;
        const ready = printReady.current;
        if (!ready?.valid()) { setPrintError('The document changed. Prepare it again before printing.'); if (ready) URL.revokeObjectURL(ready.url); printReady.current = null; setPrint('confirm'); return; }
        const opened = window.open('', '_blank');
        if (!opened) { setPrintError('The browser blocked the new tab. Allow pop-ups and try again.'); return; }
        opened.opener = null; printPopup.current = opened;
        const epoch = ++printEpoch.current;
        setPrint('preparing');
        if (!await ready.validate() || printEpoch.current !== epoch || opened.closed) {
            if (printEpoch.current !== epoch) return;
            opened.close(); printPopup.current = null;
            URL.revokeObjectURL(ready.url); printReady.current = null;
            setPrintError('The saved PDF changed or the new tab closed. Prepare it again.'); setPrint('confirm'); return;
        }
        try { opened.location.replace(ready.url); }
        catch { opened.close(); printPopup.current = null; setPrintError('Could not open the PDF tab. Please try again.'); setPrint('ready'); return; }
        window.setTimeout(() => URL.revokeObjectURL(ready.url), 60_000);
        printPopup.current = null; printReady.current = null; cancelPrint();
    };
    useEffect(() => {
        if (!isVisible || !isFocused) return;
        const key = (event: KeyboardEvent) => {
            const target = event.target as HTMLElement | null;
            const paneOwns = !target || target === document.body || target === document.documentElement || !!root.current?.contains(target);
            if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== 'p' ||
                !paneOwns || target?.closest('input, textarea, [contenteditable="true"], [role="dialog"]')) return;
            event.preventDefault(); event.stopPropagation();
            setPrint(value => value === 'closed' ? 'confirm' : value);
        };
        window.addEventListener('keydown', key, true);
        return () => window.removeEventListener('keydown', key, true);
    }, [isVisible, isFocused]);
    const findVault = reading?.identity.vaultId, findEpoch = reading?.identity.vaultEpoch, findDocument = reading?.identity.documentId;
    const findIdentity = useMemo(() => findVault !== undefined && findEpoch !== undefined && findDocument !== undefined
        ? { vaultId: findVault, vaultEpoch: findEpoch, documentId: findDocument } : undefined, [findVault, findEpoch, findDocument]);
    const findMemory = useMemo<PdfFindMemory>(() => findIdentity ? peekPdfFindMemory(findIdentity) ?? { open: false, query: '' } : { open: false, query: '' }, [findIdentity]);
    useLayoutEffect(() => findIdentity ? retainPdfFindMemory(findIdentity, findMemory) : undefined, [findIdentity, findMemory]);
    const binding = useRef(reading);
    const writeState = useRef({ isDirty, disk, onAnnotationPreflight });
    useLayoutEffect(() => { binding.current = reading; writeState.current = { isDirty, disk, onAnnotationPreflight }; });
    const displayedVersion = useRef<DiskVersion | undefined>(undefined);
    const displayedVersionOwner = useRef<ReaderToken | undefined>(undefined);
    const [tiledVersion, setTiledVersion] = useState<DiskVersion>();
    const tiledCapabilities = useRef<{ source: NonNullable<PdfTiledTextSurfaceProps['source']>; capabilities: ReaderCapabilities } | null>(null);
    const tiledCapabilityAllowed = useRef(false);
    const reportTiledCapabilities = useCallback((source: NonNullable<PdfTiledTextSurfaceProps['source']>, capabilities: ReaderCapabilities) => {
        const identity = binding.current?.identity, live = getSessionIdentity(documentId), token = source.session.token;
        if (!identity || !live || capabilities.surface !== 'pdf-original' || !source.session.isCurrent() || source.document.poolDocument.closed ||
            token.vaultEpoch !== identity.vaultEpoch || token.documentId !== identity.documentId || token.session !== live.serial ||
            token.bytesGeneration !== live.bytesGeneration) return;
        tiledCapabilities.current = { source, capabilities };
    }, [documentId]);
    const tiledNotify = useCallback((message: string) => binding.current?.onNotify(message), []);
    const [unsignedPending, setUnsignedPending] = useState(false);
    const unsignedInFlight = useRef(false), unsignedMounted = useRef(true);
    useEffect(() => { unsignedMounted.current = true; return () => { unsignedMounted.current = false; }; }, []);
    const tiledReading = useMemo<PdfReadingBinding | undefined>(() => reading ? {
        ...reading,
        onReaderVersion(token, version) {
            const current = binding.current;
            if (current && token.vaultEpoch === current.identity.vaultEpoch && token.documentId === current.identity.documentId &&
                token.vaultId === current.identity.vaultId && token.byteGeneration === current.identity.byteGeneration) {
                displayedVersion.current = version; displayedVersionOwner.current = token; setTiledVersion(version);
            }
            current?.onReaderVersion(token, version);
        },
    } : undefined, [reading]);
    const pageDigest = useRef<string | undefined>(undefined);
    const restoredRecord = useRef(false);
    const [roleRetry, setRoleRetry] = useState(0);
    const [annotateReplaced, setAnnotateReplaced] = useState<unknown>(null);
    const readerIdentity = reading?.identity;
    const annotateEntry = useMemo(() => ({ mode, handle: file.handle, path: file.path, attempt: roleRetry, readerIdentity,
        session: appSession?.serial, generation: appSession?.bytesGeneration }),
    [mode, file.handle, file.path, roleRetry, readerIdentity, appSession?.serial, appSession?.bytesGeneration]);
    const [legacyConversionEntry, setLegacyConversionEntry] = useState<typeof annotateEntry | null>(null);
    const [flushing, setFlushing] = useState(false);
    const lastSaveFailed = useSyncExternalStore(subscribeSaveNotices, () => saveFailed(documentId), () => false);
    const currentEntry = useRef(annotateEntry);
    useLayoutEffect(() => { currentEntry.current = annotateEntry; }, [annotateEntry]);
    const [loadedSource, setSource] = useState<PdfSource | null>(null);
    const source = loadedSource && loadedSource.entry === annotateEntry && loadedSource.handle === file.handle && loadedSource.path === file.path ? loadedSource.role : null;
    const foreignHeld = source?.kind === 'annotated' && source.writeMark.kind === 'foreign' &&
        (!source.generation || pdfRebuildApproval?.generation !== source.generation || !canRebuildAnnotatedPdf(source.original));
    const inspectedWriteRefused = !!(tiled && currentTiledSource && tiledPdfCapabilities(currentTiledSource.document.poolDocument.info).write === false);
    const editableSource = source && !inspectedWriteRefused && isEditablePdfRole(source) && !foreignHeld && canRebuildAnnotatedPdf(source.original) ? source : null;
    useLayoutEffect(() => {
        if (!inspectedWriteRefused) return;
        if (source) revokePdfRole(source);
        const parked = getPdfRenderData(file.path);
        if (parked) revokePdfSource(parked.original);
    }, [inspectedWriteRefused, source, file.path]);
    const foreignNotice = !foreignHeld ? undefined : source.writeMark.kind === 'foreign' && source.writeMark.reason === 'mismatch'
        ? 'This PDF was changed by another program after this app saved it. Annotate is read-only so rebuilding its pages does not discard those changes. You can still read the PDF.'
        : 'The PDF write mark cannot be verified by this version. Annotate is read-only so rebuilding its pages does not discard changes. You can still read the PDF.';
    const legacyOffer = tiled && mode === 'edit' && source?.kind === 'annotated';
    const plainNativeOffer = tiled && mode === 'edit' && source?.kind === 'plain';
    const liveNativeIdentity = nativeCanvasHost?.identity(documentId);
    // The bytes are pinned by the native identity's bytesGeneration. `reading.identity.byteGeneration` is the tab's
    // reload counter, a different count that only agrees with the session's at 0: requiring them equal kept Annotate
    // on the Original view for good after a plain PDF was turned (measured: reader 0, session 1, 90 s with no board).
    const canConvertLegacy = !!(legacyOffer && source.writeSafety.kind === 'safe' && !disk && !isDirty && !flushing
        && pdfEngineAvailableInBuild() && nativeCanvasHost && attachCanvasSession && reading && appSession && liveNativeIdentity
        && liveNativeIdentity.kind === 'pdfInk' && liveNativeIdentity.documentId === documentId
        && liveNativeIdentity.session === appSession.serial && liveNativeIdentity.bytesGeneration === appSession.bytesGeneration
        && liveNativeIdentity.vaultActivation === reading.identity.vaultEpoch && reading.identity.documentId === documentId
        && reading.identity.path === file.path && nativeCanvasHost.isCurrent(liveNativeIdentity));
    const legacyConversion = legacyConversionEntry === annotateEntry && canConvertLegacy;
    const nativePlain = !!(plainNativeOffer && source.writeSafety.kind === 'safe' && !disk && !isDirty && !flushing
        && appSession && reading && liveNativeIdentity && nativeCanvasHost && liveNativeIdentity.kind === 'pdfInk'
        && liveNativeIdentity.documentId === documentId && liveNativeIdentity.session === appSession.serial
        && liveNativeIdentity.bytesGeneration === appSession.bytesGeneration && liveNativeIdentity.vaultActivation === reading.identity.vaultEpoch
        && reading.identity.documentId === documentId && reading.identity.path === file.path
        && nativeCanvasHost.isCurrent(liveNativeIdentity));
    const retainedIdentity = nativeCanvasHost?.identity(documentId), retainedSource = getPdfInkSourceState(documentId);
    const retainedState = useSyncExternalStore(retainedSource?.subscribe ?? noSubscription,
        () => retainedSource?.getSnapshot(), () => undefined);
    const retainedToken = retainedState?.token;
    const retainedNative = !!(mode === 'edit' && retainedIdentity && retainedToken && nativeCanvasHost && appSession && reading
        && retainedIdentity.kind === 'pdfInk' && retainedIdentity.session === appSession.serial
        && retainedIdentity.vaultActivation === reading.identity.vaultEpoch && nativeCanvasHost.isCurrent(retainedIdentity)
        && retainedToken.documentId === documentId && retainedToken.session === retainedIdentity.session
        && retainedToken.vaultEpoch === retainedIdentity.vaultActivation && nativeCanvasHost.session(documentId));
    const nativeCandidate = mode === 'edit' && (retainedNative || !disk && (source?.kind === 'notebookExport' ||
        source?.kind === 'newer' && source.attachments.includes('board.json') || legacyConversion || nativePlain)) &&
        pdfEngineAvailableInBuild() && !!nativeCanvasHost && !!attachCanvasSession && !!reading;
    const roleNotice = (source && !nativeCandidate && pdfRoleNotice(source)) || (!disk && !pdfRebuild ? foreignNotice : undefined)
        || (inspectedWriteRefused ? 'This PDF’s inspected permissions require read-only annotation. The original has not been changed.' : undefined);
    const readOnly = mode === 'edit' && (legacyOffer || plainNativeOffer || nativeCandidate || inspectedWriteRefused || !!roleNotice || foreignHeld || !!disk || source !== null && !editableSource && isEditablePdfRole(source));
    const annotationMode = mode === 'edit' && !readOnly;
    // Annotate is the native board (`nativeCandidate`, which counts as readOnly here) or the classic annotator: reading
    // only `annotationMode`, the header kept Original's Word emphasis state, or "loading", over a board drawing emphasis.
    const annotating = annotationMode || nativeCandidate;
    const [idleHealth] = useState(createClassicPdfHealth);
    const [, setRetryEpoch] = useState(0);
    const [retryBusy, setRetryBusy] = useState(false);
    const retryInFlight = useRef(false);
    const renderHealth = idleHealth;
    const renderDiagnostics = useSyncExternalStore(renderHealth.subscribe, renderHealth.getSnapshot);
    const renderDelayIssue = renderDiagnostics.find(issue => issue.code === 'render-delayed');
    const fatalRenderIssue = renderDiagnostics.find(classicPdfFailureIsFatal);
    const documentRenderIssue = renderDiagnostics.find(issue => issue.incomplete && (annotationMode || issue.pageIndex === undefined));
    const returnEpoch = useRef(0);
    useEffect(() => () => { ++returnEpoch.current; flushPdfTextViewState(); }, []);
    const [textReader, setTextReader] = useState<PdfTextReader | null>(null);
    useLayoutEffect(() => { textReader?.setVisible(isVisible); }, [textReader, isVisible]);
    const [textSurface, setTextSurface] = useState(false);
    const previousMode = useRef(mode);
    useLayoutEffect(() => {
        previousMode.current = mode;
    }, [mode, isVisible, file.path]);
    const lastReturnRevision = useRef<number | undefined>(undefined);
    const textAnchor = useRef<PdfTextAnchor | undefined>(undefined);
    const [initialTextAnchor, setInitialTextAnchor] = useState<PdfTextAnchor>();
    const originalCheckpoint = useRef<(PdfViewPos & { navigationRevision: number }) | undefined>(undefined);
    const textNavigationRevision = useRef(0);
    const textCheckpointRevision = useRef(0);
    const savedAtMount = reading?.initialRecord;
    const protectedRestore = useRef<{ textRevision: number; originalRevision: number } | undefined>(
        savedAtMount && (!savedAtMount.anchorUsable || savedAtMount.storedV !== 1 || savedAtMount.storedSchema !== 1)
            ? { textRevision: 0, originalRevision: readPdfNavigationRevision(file.path) } : undefined);
    const [sameTextSchema, setSameTextSchema] = useState(true);
    const [restoreNotice, setRestoreNotice] = useState('');
    const textPage = useRef(0);
    const [, setMappingNotice] = useState('');
    const [nativeReader, setNativeReader] = useState<EmphasisAvailability>(() => pdfNativeEmphasisAvailability());
    const [nativeAnnotation, setNativeAnnotation] = useState<EmphasisAvailability>(() => pdfNativeEmphasisAvailability());
    useLayoutEffect(() => { setNativeReader(pdfNativeEmphasisAvailability()); }, [mode, textSurface]);
    // A new source or mode means a new Annotate backdrop, which reports its page's verdict afresh (`onEmphasis`).
    useLayoutEffect(() => { setNativeAnnotation(pdfNativeEmphasisAvailability()); }, [source, mode]);
    const [textQuality, setTextQuality] = useState<'available' | 'partial' | 'none'>('partial');
    const textSurfaceRef = useRef(false);
    function publishLocation(cause: LocationCause, surface = textSurfaceRef.current) {
        const b = binding.current, version = displayedVersion.current;
        if (!b || !version) return;
        const held = protectedRestore.current;
        if (held) {
            if (textNavigationRevision.current <= held.textRevision && readPdfNavigationRevision(file.path) <= held.originalRevision) return;
            protectedRestore.current = undefined;
        }
        const pos = surface ? originalCheckpoint.current : readPdfViewPos(file.path);
        b.onReaderLocation(b.identity, { kind: 'pdf-text', value: {
            v: 1, surface: surface ? 'text' : 'original', rawFingerprint: version.hash, extractionSchema: tiled ? 2 : 1,
            pageDigest: pageDigest.current, textAnchor: textAnchor.current,
            originalCheckpoint: { page: pos?.page ?? 0, offset: pos?.offset ?? 0, zoom: pos?.zoom ?? 1,
                navigationRevision: surface ? originalCheckpoint.current?.navigationRevision ?? 0 : readPdfNavigationRevision(file.path) },
            textNavigationRevision: textNavigationRevision.current,
        } }, cause);
    }
    useEffect(() => {
        if (!tiled || !tiledVersion || restoredRecord.current) return;
        restoredRecord.current = true;
        const saved = binding.current?.initialRecord, record = saved?.record;
        if (!saved || !record || record.rawFingerprint !== tiledVersion.hash) return;
        const sameSchema = saved.anchorUsable && saved.storedSchema === 2 && saved.storedV === 1;
        originalCheckpoint.current = record.originalCheckpoint;
        textNavigationRevision.current = record.textNavigationRevision;
        textCheckpointRevision.current = record.textNavigationRevision;
        protectedRestore.current = sameSchema ? undefined : {
            textRevision: textNavigationRevision.current, originalRevision: readPdfNavigationRevision(file.path),
        };
        setSameTextSchema(sameSchema);
        const notice = saved.anchorUsable ? '' : 'Restored to the page; the saved text position was made by a newer version of the app.';
        setRestoreNotice(notice); setMappingNotice(notice);
        const anchor = record.textAnchor ?? { physicalPageIndex: record.originalCheckpoint.page,
            offsetUTF16: 0, affinity: 'after' as const, quote: '', before: '', after: '' };
        textAnchor.current = anchor; textPage.current = anchor.physicalPageIndex;
        pageDigest.current = sameSchema ? record.pageDigest : undefined;
        writePdfViewPos(file.path, record.originalCheckpoint);
        if (record.surface === 'text') { setInitialTextAnchor(anchor); textSurfaceRef.current = true; setTextSurface(true); }
    }, [tiled, tiledVersion, file.path]);
    async function showText() {
        if (tiled && currentTiledSource && mode === 'read' && !isDirty && !flushing && !disk) {
            const checkpoint = readPdfViewPos(file.path) ?? { page: 0, offset: 0, zoom: 1 };
            originalCheckpoint.current = { ...checkpoint, navigationRevision: readPdfNavigationRevision(file.path) };
            textCheckpointRevision.current = textNavigationRevision.current;
            textPage.current = checkpoint.page;
            setInitialTextAnchor(undefined);
            textSurfaceRef.current = true;
            setTextSurface(true);
            publishLocation('user-navigation', true);
            return;
        }
        throw new Error('Wait for the native PDF source and pending annotations before opening extracted text.');
    }

    async function showOriginal(pageIndex?: number) {
        const epoch = ++returnEpoch.current;
        if (!textSurfaceRef.current) { focusReading(); return; }
        const checkpoint = originalCheckpoint.current ?? { page: 0, offset: 0, zoom: 1 };
        let target = checkpoint;
        if (pageIndex !== undefined || textNavigationRevision.current > textCheckpointRevision.current) {
            const page = pageIndex ?? textPage.current;
            target = { ...checkpoint, page, offset: 0 };
            const anchor = textAnchor.current;
            if (textReader && anchor?.physicalPageIndex === page) {
                try {
                    const model = await textReader.getPage(page);
                    if (returnEpoch.current !== epoch) return;
                    const item = model.intervals.find(i => !i.syntheticLF && i.from <= anchor.offsetUTF16 && i.to > anchor.offsetUTF16);
                    if (item && item.transform.length >= 6 && item.role !== 'ambiguous') {
                        const [, b, , d, , f] = model.geometry.viewportTransform;
                        const x = item.transform[4], y = item.transform[5];
                        const top = b * x + d * y + f;
                        target.offset = Math.max(0, Math.min(1, top / model.geometry.height));
                        setMappingNotice('Returned near the extracted word. PDF glyph geometry is approximate.');
                    } else setMappingNotice('Returned to the physical page; precise word geometry was unavailable.');
                } catch { if (returnEpoch.current !== epoch) return; setMappingNotice('Returned to the physical page; precise word geometry was unavailable.'); }
            } else setMappingNotice('Returned to the physical page.');
        }
        if (returnEpoch.current !== epoch) return;
        writePdfViewPos(file.path, target);
        lastReturnRevision.current = readPdfNavigationRevision(file.path);
        textSurfaceRef.current = false;
        setTextSurface(false);
        publishLocation('user-navigation', false);
    }
    const [viewError, setViewError] = useState<string | null>(null);
    const error = mode === 'read' || readOnly ? viewError : null;

    const activated = useActivated(isVisible);

    const slotStyle = useFloatingSlot(isVisible, slotIndex, slotLeft, slotWidth);

    useEffect(() => { if (!isDirty) setFlushing(false); }, [isDirty]);

    useEffect(() => {
        if (!flushing) return;
        const timer = setTimeout(() => {
            console.warn('PDF save did not complete in time; showing the file as it stands on disk.');
            setFlushing(false);
        }, 15000);
        return () => clearTimeout(timer);
    }, [flushing]);

    const viewStaleRef = useRef(false);
    useEffect(() => { if (isDirty) viewStaleRef.current = true; }, [isDirty]);

    const retryRendering = useCallback(() => {
        if (annotationMode || isDirty || flushing || disk || retryInFlight.current) return;
        retryInFlight.current = true;
        setRetryBusy(true);
        viewStaleRef.current = true;
        setViewError(null);
        setRetryEpoch(epoch => epoch + 1);
    }, [annotationMode, isDirty, flushing, disk]);

    const [needsSource, setNeedsSource] = useState(mode === 'edit');
    useEffect(() => { if (mode === 'edit') { ++returnEpoch.current; restoredRecord.current = true; setNeedsSource(true); textSurfaceRef.current = false; setTextSurface(false); } }, [mode]);

    useEffect(() => {
        if (!activated || !needsSource || mode !== 'edit') return;
        let cancelled = false;
        const isCurrent = () => !cancelled && currentEntry.current === annotateEntry;
        let inspected: PdfRole | undefined;
        if (loadedSource) revokePdfRole(loadedSource.role);
        const parked = getPdfRenderData(file.path);
        if (parked) revokePdfSource(parked.original);
        setSource(null);
        setAnnotateReplaced(null);

        (async () => {
            try {
                if (!file.handle) return;

                const handle = file.handle as FileSystemFileHandle;
                const { bytes, version } = await readBytesVersioned(handle);
                if (!isCurrent()) return;
                const role = inspected = await readPdfRole(bytes, version.hash);
                if (!isCurrent()) { revokePdfRole(role); return; }
                const current = await readBytesVersioned(handle);
                if (!isCurrent() || current.version.hash !== version.hash) {
                    revokePdfRole(role);
                    if (isCurrent()) {
                        viewStaleRef.current = true;
                        setRoleRetry(value => value + 1);
                    }
                    return;
                }
                const b = binding.current;
                if (b && isEditablePdfRole(role) && writeState.current.onAnnotationPreflight) {
                    writeState.current.onAnnotationPreflight(b.identity, { role, version: current.version });
                } else if (!writeState.current.isDirty && !writeState.current.disk) {
                    if (displayedVersion.current && displayedVersion.current.hash !== current.version.hash) {
                        viewStaleRef.current = true;
                    }
                    b?.onReaderVersion(b.identity, current.version);
                }
                if (binding.current?.initialRecord?.record.rawFingerprint !== current.version.hash) protectedRestore.current = undefined;
                displayedVersion.current = current.version;
                setSource({ role, handle, path: file.path, entry: annotateEntry });
            } catch (err) {
                if (inspected) revokePdfRole(inspected);
                console.error('Could not open PDF:', err);
                if (isAppReplaced(err)) { if (isCurrent()) setAnnotateReplaced(err); return; }
                if (isCurrent()) setSource({ role: { kind: 'unreadable', alreadyAnnotated: true, generation: '', attachment: 'PDF', reason: 'corrupt' }, handle: file.handle as FileSystemFileHandle, path: file.path, entry: annotateEntry });
            }
        })();

        return () => { cancelled = true; };
    // loadedSource is the result, not an input: adding it would inspect forever.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activated, needsSource, mode, file.path, file.handle, file.name, readBytesVersioned, roleRetry, annotateEntry]);

    function focusReading() {
        const target = mode === 'edit' && !readOnly ? '.board-interaction-root' : textSurfaceRef.current ? '.pdf-reading-scroll' : '.pdf-tiled-surface';
        focusWait.current?.();
        const host = root.current, element = host?.querySelector<HTMLElement>(target);
        if (element) { element.focus({ preventScroll: true }); return; }
        if (!host) return;
        const holder = document.activeElement;
        const stop = () => { observer.disconnect(); clearTimeout(timer); if (focusWait.current === stop) focusWait.current = null; };
        const observer = new MutationObserver(() => {
            const found = host.querySelector<HTMLElement>(target);
            if (!found) return;
            stop();
            if (document.activeElement === holder || document.activeElement === document.body) found.focus({ preventScroll: true });
        });
        const timer = setTimeout(stop, 15_000);
        focusWait.current = stop;
        observer.observe(host, { childList: true, subtree: true });
    }
    const focusWait = useRef<(() => void) | null>(null);
    useEffect(() => () => focusWait.current?.(), []);
    useLayoutEffect(() => {
        tiledCapabilityAllowed.current = tiled && !annotating && !textSurface && !disk && !isDirty && !flushing;
    }, [tiled, annotating, textSurface, disk, isDirty, flushing]);
    const capabilities: ReaderCapabilities = {
        surface: annotating ? 'pdf-annotation' : textSurface ? 'pdf-text' : 'pdf-original',
        emphasis: fatalRenderIssue ? { kind: 'inactive', reason: 'Try again to restart PDF rendering' }
            : disk ? { kind: 'inactive', reason: 'Resolve the PDF disk change to refresh Word emphasis' }
            : annotating ? nativeAnnotation
            : isDirty || flushing ? { kind: 'inactive', reason: 'Waiting for the PDF to finish loading or saving' }
            : textSurface ? { kind: 'inactive', reason: 'Word emphasis applies to Original PDF pages. Choose Original PDF to use it.' }
            : nativeReader,
        text: textSurface ? textQuality : 'partial', find: mode === 'read' || readOnly, copy: mode === 'read' || readOnly, appearance: textSurface ? 'reflow' : 'none',
    };
    function findReading() {
        if (mode !== 'read' && !readOnly) return;
        if (textSurfaceRef.current) { const input = root.current?.querySelector<HTMLInputElement>('.pdf-reading-find input'); input?.focus(); input?.select(); }
        else { findMemory.open = true; viewerActions.current?.openFind(); }
    }
    const requestPrint = () => { if (mode === 'read') setPrint(value => value === 'closed' ? 'confirm' : value); };
    const actions = useRef({ showText, showOriginal, focusReading, findReading, capabilities, publishLocation, requestPrint });
    useLayoutEffect(() => { actions.current = { showText, showOriginal, focusReading, findReading, capabilities, publishLocation, requestPrint }; });
    const identity = reading?.identity;
    const registerKeyboardTarget = reading?.registerKeyboardTarget;
    useEffect(() => {
        if (!identity) return;
        const unregister = registerReadingSurface(identity, {
            capabilities: () => {
                const native = tiledCapabilities.current, identity = binding.current?.identity, live = getSessionIdentity(documentId);
                const token = native?.source.session.token;
                if (tiledCapabilityAllowed.current && native && identity && live && token && native.source.session.isCurrent() &&
                    !native.source.document.poolDocument.closed && token.vaultEpoch === identity.vaultEpoch && token.documentId === identity.documentId &&
                    token.session === live.serial && token.bytesGeneration === live.bytesGeneration) return native.capabilities;
                return actions.current.capabilities;
            },
            showPdfText: () => actions.current.showText(),
            showPdfOriginal: () => actions.current.showOriginal(),
            printPdf: () => actions.current.requestPrint(),
            findReading: () => actions.current.findReading(),
            focusReading: () => actions.current.focusReading(),
        });
        const unregisterKeyboard = registerKeyboardTarget?.(file.path, () => actions.current.focusReading());
        return () => { actions.current.publishLocation('layout'); flushPdfTextViewState(); unregisterKeyboard?.(); unregister(); };
    }, [identity, file.path, registerKeyboardTarget, documentId]);
    const capabilityKey = JSON.stringify(capabilities);
    useEffect(() => {
        if (tiled && !textSurface && !annotating) return;
        const b = binding.current;
        b?.onReaderCapabilities(b.identity, actions.current.capabilities);
        b?.onReaderStatus(b.identity, fatalRenderIssue ? { phase: 'error', message: new ClassicPdfError(fatalRenderIssue).message }
            : error ? { phase: 'error', message: error }
            // Text was reported loading for as long as it was shown, so the header gave "Reading content is unavailable"
            // in place of its own reasons (Word emphasis: "choose Original PDF") and disabled Read extracted text.
            : { phase: !renderDelayIssue && (mode === 'edit' && (source || nativeCandidate) || textSurface) ? 'ready' : 'loading' });
    }, [capabilityKey, error, fatalRenderIssue, renderDelayIssue, mode, source, tiled, textSurface, annotating, nativeCandidate]);
    useEffect(() => {
        if (!isVisible) { actions.current.publishLocation('layout'); flushPdfTextViewState(); }
    }, [isVisible]);

    const standIn = useSyncExternalStore(subscribePdfRotationStandIn,
        () => documentId ? pdfStandInFrame(documentId, root.current) : undefined, () => undefined);
    const standInShown = !!standIn && isVisible && mode === 'read' && !textSurface;
    useEffect(() => {
        const pane = root.current;
        if (documentId && pane && standIn && (!isVisible || mode !== 'read' || textSurface)) dropPdfStandInFrame(documentId, pane);
    }, [documentId, standIn, isVisible, mode, textSurface]);
    const adoptInk = !!retainedState?.writtenAhead && requestedMode === 'read' && !turnHeld && isVisible && !!onAdoptSavedInk && !isDirty && !flushing && !disk;
    const adopting = useRef(false);
    useEffect(() => {
        const state = retainedSource, ahead = retainedState;
        if (!adoptInk || !onAdoptSavedInk || !state || !ahead || adopting.current) return;
        adopting.current = true;
        const advance = appSession && ahead.token.bytesGeneration < appSession.bytesGeneration ? Promise.resolve(true) : onAdoptSavedInk(file.path);
        void advance.then(advanced => advanced && getPdfInkSourceState(documentId) === state ? state.adoptWritten() : undefined)
            .catch(() => { /* The owner reports a failed rebind itself, as editing paused. */ })
            .finally(() => { adopting.current = false; });
    }, [adoptInk, onAdoptSavedInk, file.path, documentId, retainedSource, retainedState, appSession]);
    const rotateThis = useCallback((delta: number, pageIndex?: number) => onRotate(file.path, delta, pageIndex), [onRotate, file.path]);
    const presentationOwner = useRef({ source: currentTiledSource, appSession, documentId });
    presentationOwner.current = { source: currentTiledSource, appSession, documentId };
    const tiledPresented = useCallback((report: PdfTiledPresentation) => {
        const { source, appSession: app, documentId: id } = presentationOwner.current, pane = root.current;
        if (!pane || !source || !app || report.complete !== true || report.sharp !== true || report.staleVersion !== false ||
            !source.session.isCurrent() || source.document.poolDocument.closed || getSessionIdentity(id) !== app) return;
        const token = source.session.token, frame = report.token;
        if (app.serial !== token.session || app.bytesGeneration !== token.bytesGeneration || frame.documentId !== token.documentId ||
            frame.bytesGeneration !== token.bytesGeneration || frame.session !== token.session) return;
        presentedPdfRotation(id, pane, report.resultHash);
    }, []);

    let body: ReactNode = null;
    if (activated) {
        if (fatalRenderIssue && !retainedNative) {
            body = <div className="pdf-render-failed"><PdfRenderNotice issue={fatalRenderIssue} annotation={annotationMode}
                onRetry={retryRendering} retryDisabled={retryBusy || isDirty || flushing || !!disk} /></div>;
        } else if (error && !retainedNative) {
            body = documentRenderIssue ? <div className="pdf-render-failed"><PdfRenderNotice issue={documentRenderIssue} annotation={annotationMode}
                onRetry={retryRendering} retryDisabled={retryBusy || isDirty || flushing || !!disk} /></div>
                : <div className="pdf-pane-message">Could not open this PDF: {error}</div>;
        } else if (mode === 'edit' && !source && !retainedNative && annotateReplaced) {
            body = <PartFailureBox error={annotateReplaced} retry={() => setRoleRetry(value => value + 1)} what={<>Annotate for <strong>{file.name}</strong></>} />;
        } else if (mode === 'edit' && !source && !retainedNative) {
            body = <div className="pdf-pane-message is-waiting" role="status">Checking the PDF before annotating…</div>;
        } else if (mode === 'edit' && source?.kind === 'notebookExport' && !nativeCandidate) {
            body = (
                <div className="pdf-pane-message">
                    This PDF was exported from <strong>{source.notebookSource.path}</strong>.
                    <button
                        className="pdf-pane-action"
                        onClick={() => onOpenNotebookSource(file.path, source.notebookSource.path)}
                    >
                        Open the notebook
                    </button>
                </div>
            );
        } else if (nativeCandidate && nativeCanvasHost && attachCanvasSession && reading) {
            const nativeIdentity = nativeCanvasHost.identity(documentId);
            body = nativeIdentity && nativeIdentity.kind === 'pdfInk' ? (
                <NativePdfEntry fallback={<div className="pdf-pane-message">Preparing PDF annotations…</div>} file={file} documentId={documentId} identity={nativeIdentity} nativeCanvasHost={nativeCanvasHost}
                        legacyConversion={legacyConversion} onLegacyConversionRefused={message => {
                            if (currentEntry.current === annotateEntry) { setLegacyConversionEntry(null); tiledNotify(message); }
                        }}
                        attachCanvasSession={attachCanvasSession} onNativeCanvasReady={onNativeCanvasReady}
                        isVisible={isVisible} isFocused={isFocused} theme={theme} emergencyReadOnly={routeEngines('pdfInk').canvas.pdfInk.emergencyReadOnly} diskHeld={!!disk}
                        zoomLimits={NATIVE_PDF_ZOOM} insets={NATIVE_PDF_INSETS} zMax={100} deadlineMs={30_000}
                        registerKeyboardTarget={reading.registerKeyboardTarget} onFocusPane={onFocusPane}
                        emphasisEnabled={reading.emphasisEnabled} onEmphasis={setNativeAnnotation} onNotice={reading.onNotify}
                        onOpenNotebookSource={path => onOpenNotebookSource(file.path, path)}
                        onViewOriginal={() => { if (mode === 'edit') onToggleMode(file.path); }} />
            ) : <div className="pdf-pane-message" role="status">Preparing PDF annotations…</div>;

        } else if ((isDirty || flushing) && !disk && !lastSaveFailed) {
            body = <div className="pdf-pane-message">Applying annotations…</div>;
        } else if (!pdfRoute) {
            body = <div className="pdf-pane-message is-waiting" role="status">Loading PDF…</div>;
        } else if (tiled && tiledReading) {
            body = textSurface ? currentTiledSource ? (
                <PdfTiledTextSurface fallback={<div className="pdf-pane-message is-waiting">Opening extracted text…</div>} source={currentTiledSource} reading={tiledReading} filePath={file.path}
                        findMemory={findMemory} checkpoint={originalCheckpoint.current ?? readPdfViewPos(file.path) ?? { page: 0, offset: 0, zoom: 1 }}
                        anchor={initialTextAnchor} expectedPageDigest={pageDigest.current} sameSchema={sameTextSchema}
                        restorationNotice={restoreNotice} isVisible={isVisible} isFocused={isFocused}
                        onReader={reader => setTextReader(reader ?? null)}
                        onShowOriginalPage={page => { void showOriginal(page); }} onShowOriginal={() => { void showOriginal(); }}
                        onLocation={(anchor, cause, digest) => {
                            textAnchor.current = anchor; pageDigest.current = digest; textPage.current = anchor.physicalPageIndex;
                            if (USER_TEXT_NAVIGATION_CAUSES.some(userCause => userCause === cause)) ++textNavigationRevision.current;
                            publishLocation(cause);
                        }} onTextQuality={setTextQuality} />
            ) : (
                <PdfTiledSurface fallback={<div className="pdf-pane-message is-waiting">Opening extracted text…</div>} sourceOnly reading={tiledReading} filePath={file.path} visible={isVisible} focused={isFocused}
                        sourceHash={tiledVersion?.hash} findMemory={findMemory} searchVault={requestVaultSearch}
                        rotate={rotateThis} openText={() => { void showText().catch(error => tiledNotify(shownError(error, 'The text of this PDF could not be opened. You can still read it in Original.'))); }}
                        onSource={setTiledSource} onCapabilities={reportTiledCapabilities} notify={tiledNotify} />
            ) : (
                <PdfTiledSurface fallback={<div className="pdf-pane-message is-waiting">Loading PDF…</div>} reading={tiledReading} filePath={file.path} visible={isVisible} focused={isFocused}
                        sourceHash={tiledVersion?.hash} findMemory={findMemory} searchVault={requestVaultSearch}
                        rotate={rotateThis} openText={() => { void showText().catch(error => tiledNotify(shownError(error, 'The text of this PDF could not be opened. You can still read it in Original.'))); }}
                        onSource={setTiledSource} onCapabilities={reportTiledCapabilities} onPresentation={tiledPresented} notify={tiledNotify} />
            );
        } else {
            body = <div className="pdf-pane-message" role="status">Preparing native PDF source…</div>;
        }
    }

    const versionOwner = displayedVersionOwner.current, identityForVersion = reading?.identity;
    const versionMatchesReader = !!versionOwner && !!identityForVersion && versionOwner.vaultId === identityForVersion.vaultId &&
        versionOwner.vaultEpoch === identityForVersion.vaultEpoch && versionOwner.documentId === identityForVersion.documentId &&
        versionOwner.byteGeneration === identityForVersion.byteGeneration;
    return (
        <div
            ref={root}
            className={`pdf-pane${isVisible ? '' : ' pdf-pane-hidden'}`}
            style={slotStyle}
            onPointerDownCapture={() => { if (isVisible) onFocusPane(file.path); }}
            onFocusCapture={() => { if (isVisible && !isFocused) onFocusPane(file.path); }}
            onKeyDown={event => {
                if (!event.defaultPrevented && event.key === 'Escape' && !disk && pdfRebuild?.state === 'foreign') {
                    event.preventDefault(); void onDiskAction(file.path, 'keep-pdf');
                }
            }}
        >
            {print !== 'closed' && <ConfirmDialog title="Open PDF for printing" confirmLabel={print === 'ready' ? 'Open PDF' : print === 'preparing' ? 'Preparing…' : 'Prepare PDF'}
                onCancel={cancelPrint} onConfirm={() => { if (print === 'ready') void openPrint(); else void preparePrint(); }}>
                {print === 'ready' ? 'Open the saved PDF in a new tab, then print from the browser’s PDF viewer. An encrypted PDF may ask for its password again.' : 'Any pending annotations will be saved first. The saved PDF opens in the browser’s PDF viewer for printing.'}
                {printError && <> {printError}</>}
            </ConfirmDialog>}
            {(disk || pdfRebuild) && <DiskBar name={file.name} state={disk ?? pdfRebuild!.state} pdfRebuild={disk ? undefined : pdfRebuild} unsaved={isDirty} mineLost={diskMineLost} path={file.path} onAction={onDiskAction} />}
            {legacyOffer && !legacyConversion && legacyConversionEntry !== annotateEntry && <div className="pdf-signed-notice" role="status" onContextMenu={event => event.preventDefault()}>
                <span>These annotations use Classic format. The original PDF remains available to read.</span>
                <button type="button" className="pdf-pane-action" disabled={!canConvertLegacy}
                    data-tooltip={!canConvertLegacy ? 'Conversion requires a current, unchanged PDF with verified write safety.' : undefined}
                    onClick={() => {
                        const current = binding.current?.identity, live = getSessionIdentity(documentId);
                        if (!canConvertLegacy || currentEntry.current !== annotateEntry || !reading || !current || live !== appSession
                            || writeState.current.isDirty || writeState.current.disk || !liveNativeIdentity || !nativeCanvasHost?.isCurrent(liveNativeIdentity)
                            || current.documentId !== reading.identity.documentId || current.vaultId !== reading.identity.vaultId
                            || current.vaultEpoch !== reading.identity.vaultEpoch || current.byteGeneration !== reading.identity.byteGeneration
                            || current.path !== file.path || current.diskRev !== reading.identity.diskRev) return;
                        setLegacyConversionEntry(annotateEntry);
                    }}>Convert legacy annotations…</button>
            </div>}
            {tiled && mode === 'read' && currentTiledSource?.session.isCurrent() &&
                tiledPdfCapabilities(currentTiledSource.document.poolDocument.info).signed === true &&
                <div className="pdf-signed-notice" role="status" onContextMenu={event => event.preventDefault()}>
                    <span>This signed PDF remains read-only. Creating an unsigned copy leaves the original unchanged.</span>
                    <button type="button" className="pdf-pane-action" disabled={unsignedPending || isDirty || flushing || !!disk || !tiledVersion ||
                        displayedVersion.current !== tiledVersion || !versionMatchesReader || !file.parentHandle || !reading || !onUnsignedPdfCopy}
                        onClick={() => {
                            const identity = reading?.identity, version = tiledVersion, source = currentTiledSource;
                            const current = binding.current?.identity;
                            if (unsignedInFlight.current || !identity || !version || !onUnsignedPdfCopy || !source.session.isCurrent() ||
                                isDirty || flushing || disk || !file.parentHandle || displayedVersion.current !== version || !versionMatchesReader || !current ||
                                current.documentId !== identity.documentId || current.vaultId !== identity.vaultId || current.vaultEpoch !== identity.vaultEpoch ||
                                current.byteGeneration !== identity.byteGeneration || current.path !== identity.path || current.diskRev !== identity.diskRev) return;
                            unsignedInFlight.current = true; setUnsignedPending(true);
                            void (async () => {
                                try { await onUnsignedPdfCopy(identity, version); }
                                catch (error) { tiledNotify(shownError(error, 'An unsigned copy of this PDF could not be made safely: it has parts this app cannot rewrite with certainty. The signed original is unchanged.')); }
                                finally { unsignedInFlight.current = false; if (unsignedMounted.current) setUnsignedPending(false); }
                            })();
                        }}>Create unsigned copy</button>
                </div>}
            {/* Annotate that is read-only says why: without it the pane showed Original with no word (measured: a 190 MB
                textbook whose write safety could not be established, Annotate pressed, nothing changed for 240 s). */}
            {mode === 'edit' && roleNotice && !disk && <div className="pdf-signed-notice" role="status" onContextMenu={event => event.preventDefault()}>
                <span>{roleNotice}</span>
                <button type="button" className="pdf-pane-action" onClick={() => onToggleMode(file.path)}>Back to viewing</button>
            </div>}
            {/* Always wrapped, bar or no bar: toggling the wrapper would remount
                the viewer and lose the reading position. */}
            <div className="pdf-pane-body">
                {body}
                {(annotateQueued || turnHeld && requestedMode === 'edit') && isVisible && <div className="pdf-turn-pending" role="status">Turning the pages… Annotate opens once they have turned.</div>}
                {!fatalRenderIssue && !error && (documentRenderIssue || renderDelayIssue) && <div className="pdf-render-document-notice"><PdfRenderNotice
                    issue={(documentRenderIssue || renderDelayIssue)!} annotation={annotationMode} onRetry={retryRendering}
                    retryDisabled={retryBusy || isDirty || flushing || !!disk} /></div>}
            </div>
            {standInShown && standIn && <PdfRotationStandIn frame={standIn} />}
        </div>
    );
}

function PdfRotationStandIn({ frame }: { frame: PdfStandInFrame }) {
    const host = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        const element = host.current;
        if (!element) return;
        element.replaceChildren(frame.canvas);
        return () => { if (frame.canvas.parentNode === element) element.removeChild(frame.canvas); };
    }, [frame]);
    return <div ref={host} className="pdf-rotation-standin" aria-hidden="true"
        style={{ left: frame.left, top: frame.top, width: frame.width, height: frame.height }} />;
}

export default React.memo(PdfPane);
