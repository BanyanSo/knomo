import type { FavoriteCardState, FavoriteService } from "../services/FavoriteService";
import { FavoriteSelectionChangedError, FavoriteUnavailableError, type FavoriteSelection } from "../services/FavoriteStore";
import { countFavorites, queryFavorites } from "../services/FavoriteQuery";
import type { FavoriteQueryProgress, FavoriteSort } from "../types/favorite";
import { DailyAnchorChangedError, DailyAnchorNotSavedError, DailyAnchorSourceUnlocatedError } from "../services/DailyMemoAnchor";
import { createFavoriteTimeContext, getFavoriteFeedback, getFavoriteRefreshContinuation, getFavoriteTimePresentation,
	FAVORITE_SORT_ICONS, hasReadableFavoritesOutsideWindow, openDesktopFavoriteSortMenu, syncFavoriteSortSummary,
	type FavoriteRefreshContinuation, type FavoriteTimeContext, type FavoriteTimePresentation } from "./FavoritePresentation";
import { MobileViewFocusRecovery } from "./MobileViewFocusRecovery";
import { BeaconNotSavedError } from "../services/BeaconService";
import type { BeaconService } from "../services/BeaconService";
import { sameBeaconHandle, type BeaconSnapshot } from "../types/beacon";
import { buildBeaconPresentation } from "./BeaconPresentation";
import { syncMemoCardBeaconAction, syncMemoCardFavorite, syncMemoCardFavoriteTime, syncMemoCardTimeBuoy } from "./KnomoCard";
import { KnomoMobileMenu } from "./KnomoMobileMenu";
import { registerMobileFirstTapRecovery, registerMobileMenuTriggerTap } from "./MobileMenuTap";
import { canFocusSurface, isKeyboardActivation, releaseNavigationFocus } from "./NavigationFocus";
import { LocalComposerDraftStore, type LocalComposerDraft } from "./LocalComposerDraftStore";
import { sha256Bytes } from "../utils/sha256";
import { isVaultFile } from "../utils/vault";
import { StaleDailyWriteError } from "../services/DailyMemoWriteGateway";
import { DailySourceUnavailableError, MarkdownMutationStaleError, type MarkdownMutationService } from "../services/MarkdownMutationService";
import { createDailyMemoBodyProof, observationHandleKey, type DailyMemoPresentationChange, type ConfirmedDailyMemoPresentation } from "../services/DailyMemoPresentationChange";
import { DiaryMemoParser } from "../services/DiaryMemoParser";
import { captureRandomReunionFileProof, matchRandomReunionFileProof, type RandomReunionFileProof } from "./RandomReunionContinuation";
import { ConfirmedMemoPresentation } from "./ConfirmedMemoPresentation";
import { createCatalogCapabilities } from "../services/MemoCapabilityModel";
import { CatalogQueryCancelledError, compareCatalogObservations, DEFAULT_CATALOG_COVERAGE } from "../services/MemoCatalogStore";
import { DesktopDrawerFocus, getDrawerWidth, resolveLayout, type LayoutMode } from "./KnomoLayout";
import { getSearchSourceKey } from "./SearchSourceScope";
import { registerComposerToolGesture } from "./ComposerToolGesture";
import type { KnomoQuickCommand } from "./KnomoQuickCommands";
import { getMemoCardActions, getMemoCardActionSection, getMemoSourceReferenceMeta, isMemoCardMenuReady, MEMO_ACTION_ICONS, MEMO_WORD_COUNT_ICON } from "./KnomoCardMetadata";
import { positionDesktopMenu } from "./DesktopMenuPosition";
import { getMemoContentStats } from "../utils/memoContentStats";
import { createMemoRenderPlaceholders, makeReadonlyMemoCard } from "./MemoRenderPlaceholder";
import { MemoFocusRestore, MemoReadingPosition } from "./MemoReadingContinuity";
import { MemoCardFolding } from "./MemoCardFolding";
import { DailyBodyReadingContinuity } from "./DailyBodyReadingContinuity";
import { updateComposerToolbar } from "./KnomoComposer";
import { runComposerCommand, type ComposerCommand } from "../utils/composerCommands";
import { applyComposerEdit, type ComposerInput } from "./ComposerEditor";
import type { TrashSnapshotStore } from "../services/TrashSnapshotStore";
import { Component, ItemView, Keymap, Menu, Notice, Platform, Scope, setIcon, TFile } from "obsidian";
import type { HoverPopover, TAbstractFile, WorkspaceLeaf } from "obsidian";

import { KNOMO_VIEW_DISPLAY_TEXT, KNOMO_VIEW_TYPE } from "../constants";
import { KNOMO_LOGO_ICON, KNOMO_SEARCH_ICON } from "../icons";
import { t, getKnomoLocale } from "../i18n";
import type { AttachmentService } from "../services/AttachmentService";
import type { MemoCommandService } from "../services/MemoCommandService";
import type { CatalogReadService } from "../services/CatalogReadService";
import { CatalogDiscoveryInvalidatedError, isQueryCovered } from "../services/CatalogReadService";
import { MemoRelationsChangedError } from "../services/MemoRelationService";
import { TrashDailyWriteError } from "../services/IndependentTrashService";
import { logContinuationFailure } from "../utils/continuationDiagnostics";
import { filterCatalogMemos } from "./KnomoMemoFilter";
import { getCatalogQueryKey } from "../services/SearchMatching";
import { bindSearchInput } from "./SearchInputBinding";
import type { DailyNotesStatus } from "../services/DailyNoteService";
import type { VaultTagIndex } from "../services/VaultTagIndex";
import { RecordStatsService } from "../services/RecordStatsService";
import type { RecordStatsView } from "../services/RecordStatsService";
import type { SettingsService } from "../services/SettingsService";
import type { ShuffleDayService } from "../services/ShuffleDayService";
import type { CatalogCoverage, CatalogQueryFilter, CatalogRefreshResult } from "../types/catalog";
import type {
	CatalogFeatureCursor,
	CatalogFeatureFilter,
	CatalogFeatureQuery,
	CatalogLibraryIndexesResult,
	CatalogMemoCountResult,
	CatalogMemoPage,
	CatalogReadState,
	CatalogReadStatus,
	CatalogScanSnapshot,
	CatalogTagFacet,
	MemoSaveOperation,
	MemoSaveResult,
} from "../types/catalogView";
import type { MemoViewItem } from "../types/memoView";
import {
	isTrashMemoView,
	isCatalogMemoView,
	toTrashMemoView,
	toTrashMemoItem,
	toCatalogMemoView,
} from "../types/memoView";
import { getHashInsertionText, getListEnterPatch } from "../utils/composerInput";
import type { TextReplacement } from "../utils/composerInput";
import { formatDatePart } from "../utils/date";
import { formatTimeBuoyDate, getTimeBuoyCardStatus } from "../utils/timeBuoyDate";
import { createRecentTimeFlowContext, formatRecentCalendarDate, getRecentMemoPresentation, RecentTimeFlowDecorations, type RecentDecoration } from "./RecentTimeFlowPresentation";
import { BeyondTodayDecorations, createBeyondTodayContext, type BeyondTodayContext } from "./BeyondTodayPresentation";
import { extractTimeBuoyDates } from "../utils/timeBuoyParser";
import {
	alreadyHasTimeBuoyDate,
	getTimeBuoyTriggerStartAfterComposition,
	getTimeBuoyTriggerStartForDirectInput,
	insertTimeBuoyDateAtSelection,
	replaceTimeBuoyTrigger,
} from "../utils/timeBuoyComposer";
import { formatServiceError } from "../utils/serviceText";
import type { MemoAction, TrashAction } from "./KnomoActionDispatch";
import { CardImageLoadQueue, type CardImageLoadSurface } from "./CardImageLoadQueue";
import { getCatalogReadStatusHeaders, hasCatalogReadBlocker } from "./CatalogReadStatusPresenter";
import { DelayedLoadingIndicator } from "./DelayedLoadingIndicator";
import { DateChangeWatcher } from "./DateChangeWatcher";
import { DesktopSidebarStateController } from "./DesktopSidebarStateController";
import { getMemoActionLabel, renderKnomoMemoCard, renderKnomoTrashMemoCard, renderMemoCardMenu } from "./KnomoCard";
import { MemoRelationCards } from "./MemoRelationCards";
import { MemoRelationsPage } from "./MemoRelationsPage";
import type { ObservationHandle } from "../types/catalog";
import type { MemoCardTimeBuoy } from "./KnomoCard";
import {
	parseCardImageIndex,
	renderMemoCardImages,
	MemoCardImageCache,
	ReadyCardImageHandoff,
	normalizeImagePath,
} from "./KnomoCardImages";
import type { CardFlowRenderMode } from "./KnomoCardFlow";
import type { TagSummary } from "../utils/tagTree";
import { KnomoCardFlowCoordinator } from "./KnomoCardFlowCoordinator";
import { getMemoDisplayContent } from "./KnomoCardMetadata";
import { renderComposerReferencePreview, renderKnomoComposer } from "./KnomoComposer";
import {
	getTimeBuoyPickerLeft,
	renderTimeBuoyDatePicker,
	type TimeBuoyPickerSource,
} from "./TimeBuoyDatePicker";
import {
	type ComposerDraftSnapshot,
	formatMarkdownQuoteDraft,
	prepareComposerSaveInput,
} from "./ComposerDraft";
import { getPreferredComposerSourcePath } from "./ComposerSourcePath";
import { ComposerSaveShortcutController } from "./ComposerSaveShortcutController";
import { getTextareaCharacterRect } from "./composerSuggestPosition";
import { ImagePreviewScrollLock } from "./ImagePreviewScrollLock";
import { ImageResourceCache } from "./ImageResourceCache";
import { showKnomoConfirmModal } from "./KnomoConfirmModal";
import { KnomoImagePreviewModal } from "./KnomoImagePreviewModal";
import { KnomoShareCardModal } from "./KnomoShareCardModal";
import { loadShareCardImage, readShareCardSnapshot } from "./share/ShareCardResources";
import { openMemoDailyNoteDefault, openMemoDailyNoteInNewTab } from "./memoDailyNoteOpen";
import {
	renderBeyondTodayGroup,
	renderKnomoCardFlowHeaders,
	syncKnomoCardFlowHeaders,
	renderKnomoEmptyState,
	renderKnomoLoadingPlaceholder,
	renderKnomoLoadMoreButton,
} from "./KnomoFeed";
import { getCardFlowPresentation } from "./KnomoCardFlowPresenter";
import type { CardFlowHeader, CardFlowPresentation } from "./KnomoCardFlowPresenter";
import {
	renderKnomoCompactHeader,
	renderKnomoCompactSearchPanel,
	renderKnomoDesktopTopbar,
	renderKnomoScopePopover,
} from "./KnomoHeaderSearch";
import { MobileSearchController, type MobileSearchPage } from "./MobileSearchController";
import { renderKnomoRecordStatsPage, syncKnomoRecordStatsCounts, syncKnomoReferencedMetric } from "./KnomoRecordStatsPage";
import {
	renderKnomoSidebar,
	renderSidebarStats,
	renderSidebarTags,
	SIDEBAR_MAX_WIDTH,
	SIDEBAR_MIN_WIDTH,
	syncSidebarNavButtons,
	syncSidebarTagGroupExpanded,
} from "./KnomoSidebar";
import { KnomoTagSuggest } from "./KnomoTagSuggest";
import { KnomoWikiLinkSuggest } from "./KnomoWikiLinkSuggest";
import type { MarkdownRenderPriority } from "./MarkdownRenderQueue";
import { MemoMarkdownRenderer } from "./MemoMarkdownRenderer";
import { getMarkdownInternalLinkInfo, handleMarkdownInternalLinkContextMenu } from "./MarkdownInternalLink";
import { formatMemoDisplayTime, formatOptionalMemoTime } from "./MemoDisplayFormatters";
import { parseMemoCardPreviewLite, resolveMemoPreviewImages } from "./MemoCardPreview";
import type { MemoCardPreview, MemoPreviewImage } from "./MemoCardPreview";
import { MemoCardPreviewCache } from "./MemoCardPreviewCache";
import {
	areMemoListsUnchanged,
	canRetainMemoCard,
	getMemoRenderKey,
	getMemoRenderRevision,
	rebindMemoCard,
} from "./MemoRenderRevision";
import { registerMobileComposerActionGesture, type MobileComposerAction } from "./MobileComposerActionGesture";
import { MobileHeaderTitleController } from "./MobileHeaderTitleController";
import {
	measureMobileHeaderOffsets,
	measureNativeMobileHeaderOffsets,
	MOBILE_DRAWER_TOP_DEFAULT,
	MOBILE_SEARCH_TOP_DEFAULT,
} from "./mobileHeaderMetrics";
import { MobileImagePickerFocusGuard } from "./MobileImagePickerFocusGuard";
import { MobileComposerController } from "./MobileComposerController";
import { MobileNavbarCompactController } from "./MobileNavbarCompactController";
import { getMobileNativeEnvironment, isNativeMobileChrome, observeNativeMobileChrome } from "./MobileNativeEnvironment";
import type { KnomoNavigatorCommand, KnomoNavigatorSelectionState } from "./KnomoNavigatorView";
import {
	buildQuickFilterState,
	EMPTY_QUICK_FILTER_STATE,
	type KnomoQuickFilterCommand,
	type KnomoQuickFilterState,
} from "./KnomoQuickFilterView";
import { NativeImagePickerController } from "./NativeImagePickerController";
import { ComposerImageController, type ComposerImageCapture } from "./ComposerImageController";
import { composerImageLinks, setComposerImageLinks, type ComposerImageLink } from "./ComposerImageState";
import { validateComposerImages } from "./validateComposerImages";
import { KnomoPopupState } from "./KnomoPopupState";
import { RandomReunionController } from "./RandomReunionController";
import { appendTimeBuoyItems, renderTimeBuoyPage, syncTimeBuoyPanelState } from "./TimeBuoyPage";
import {
	mergeTodayTimeBuoyFeed,
	buildTimeBuoyTabItems,
	TimeBuoyViewController,
	type TimeBuoyTab,
	type TimeBuoyTabItem,
	type TodayTimeBuoySnapshot,
	type TimeBuoyViewSnapshot,
} from "./TimeBuoyViewController";
import {
	getRecordStatsHourSearchFilter,
	getRecordStatsMetricSearchFilter,
	getRecordStatsTagSearchFilter,
	getRecordStatsTrendSearchFilter,
	type RecordStatsMetricFilterType,
} from "./RecordStatsDrilldownFilters";
import { RecordStatsPreparationController } from "./RecordStatsPreparationController";
import { RecordStatsCountsController, type RecordStatsCounts } from "./RecordStatsCountsController";
import { RecordStatsViewStateController } from "./RecordStatsViewStateController";
import { SearchQueryDebounce } from "./SearchQueryDebounce";
import { ShuffleDayController } from "./ShuffleDayController";
import { getMemoLocalDateKey } from "../utils/shuffleDay";
import { TrashMemoController } from "./TrashMemoController";
import type { ClearTrashAction } from "./clearTrashAction";
import type { TrashMemoRenderTarget } from "./TrashMemoController";
import { KnomoUserActionController } from "./KnomoUserActionController";
import {
	catalogCoverageKey,
	getCardFlowChangeIntent as getCardFlowChangeIntentKey,
	getCardFlowFoldScope,
	getCardFlowStateKey as getCardFlowStateKeyValue,
	getCardFlowViewStateKey as getCardFlowViewStateKeyValue,
} from "./KnomoViewStateKeys";
import type { CardFlowChangeIntent } from "./KnomoViewStateKeys";
import { KnomoViewStateController } from "./KnomoViewStateController";
import type { KnomoViewStateTransitionEffects } from "./KnomoViewStateController";
import {
	collectTagsFromCounts,
	getRegularFilterCopy,
} from "./viewFilters";
import type {
	RecordStatsSearchFilter,
	ScopeFilter,
	SearchDateFilter,
} from "./viewFilters";
import {
	getCurrentTitleMode,
	getDesktopTitleLabel,
	getMobileTitleLabel,
	TITLE_MODE_OPTIONS,
} from "./viewNavigation";
import type { SidebarNav, TitleMode, ViewTitleState } from "./viewNavigation";

type MemoRecord = MemoViewItem;

interface TitleHost {
	el: HTMLElement;
	mobile: boolean;
}

interface FilteredMemosCache {
	memos: MemoRecord[];
	searchQuery: string;
	result: MemoRecord[];
}

interface CatalogMemoLoad {
	fullHistoryLoaded?: boolean;
	previewFromDate?: string;
	recentPreview?: boolean;
	waitForHistory?: boolean;
	isCurrent?: () => boolean;
	isOutsideRecent?: (path: string) => boolean;
	memos: MemoRecord[];
	nextCursor: CatalogFeatureCursor | null;
	catalogRevision: number;
	coverage: CatalogCoverage;
	readState: CatalogReadState;
	status: CatalogReadStatus;
}

interface CatalogRecentRefresh {
	date: Date;
	searchVersion: number;
	proof: NonNullable<ReturnType<CatalogReadService["captureDefaultFeedSnapshot"]>>;
}

interface CatalogProgressRefresh {
	retry: boolean;
	fullProof?: CatalogRecentRefresh["proof"];
}

interface CatalogRefreshWindow {
	memoCount: number;
	todayCount: number;
}

interface DailyFileCheck {
	state: "checking" | "failed" | "retrying";
	revision: string | null;
	modifiedFile?: TFile;
}

interface ExternalDailyRevision {
	revision: string | null;
	homeFile?: TFile | null;
	handoff?: Promise<void>;
}

interface PendingDeletePublication {
	file: TFile;
	path: string;
	revision: string;
	checkCatalogVersion: ReturnType<CatalogReadService["captureMemoListVersionCheck"]>;
	superseded?: boolean;
	heldCheck?: DailyFileCheck;
	confirmation?: ConfirmedDailyMemoPresentation;
}

interface CardFlowReadingAnchor {
	position: MemoReadingPosition;
	changes?: ReadonlyMap<string, MemoRecord | null>;
}

const CARD_BATCH_SIZE = 50;
const CATALOG_PAGE_SIZE = 50;
const TRASH_MEMO_WINDOW_LIMIT = 150;
const MOBILE_INITIAL_CARD_BATCH_SIZE = 25;
const MOBILE_INITIAL_SYNC_CARD_COUNT = 8;
const MOBILE_CARD_FRAME_CHUNK_SIZE = 6;
const MOBILE_SEARCH_BATCH_SIZE = 30;
const INITIAL_VISIBLE_RENDER_COUNT = 16;
const MARKDOWN_RENDER_CONCURRENCY = 8;
const MOBILE_MARKDOWN_RENDER_CONCURRENCY = 4;
const MOBILE_CARD_IMAGE_LOAD_CONCURRENCY = 2;
const DESKTOP_CARD_IMAGE_LOAD_CONCURRENCY = 2;
const CARD_IMAGE_LOAD_WATCHDOG_MS = 10_000;
const SEARCH_DEBOUNCE_MS = 220;
const TIME_BUOY_PICKER_CLOSE_FALLBACK_MS = 280;
const MOBILE_VIEW_HEADER_SELECTORS = [
	".workspace-leaf.mod-active .view-header",
	".mod-active .view-header",
	".view-header",
];

type WindowWithIntersectionObserver = Window & {
	IntersectionObserver?: typeof IntersectionObserver;
};
type WindowWithResizeObserver = Window & {
	ResizeObserver?: typeof ResizeObserver;
};

interface RenderUiStateOptions {
	renderCardFlow?: boolean;
	renderMobileSearchResults?: boolean;
	cardFlowChangeIntent?: CardFlowChangeIntent;
}

interface MemoChangePresentation {
	memos: MemoRecord[];
	timeBuoyState: string;
	error: string | null;
	waitingForCatalog: boolean;
}

type CardRenderSurface = "card-flow" | "mobile-search" | "relations";
type ImageLoadPauseReason = "image-preview" | "mobile-search";
type PausableImageLoadSurface = Exclude<CardImageLoadSurface, "image-preview">;
const MAX_DEFERRED_REFRESH_PATHS = 128;

// undefined 表示没有刷新需求，null 表示范围未知或已折叠为全量。
type DeferredRefreshPaths = Set<string> | null | undefined;

function mergeDeferredRefreshPaths(pending: DeferredRefreshPaths, paths: Iterable<string> | null): DeferredRefreshPaths {
	if (pending === null || paths === null) return null;
	for (const path of paths) {
		(pending ??= new Set()).add(path);
		if (pending.size > MAX_DEFERRED_REFRESH_PATHS) return null;
	}
	return pending;
}

type TimeBuoyPickerFocusTarget = "default" | "input";

interface OpenTimeBuoyPickerState {
	context: ReturnType<ComposerInput["composer"]["capture"]>;
	source: TimeBuoyPickerSource;
	phase: "preparing" | "open" | "closing";
	selectionEnd: number;
	triggerStart: number | null;
	triggerEnd: number | null;
	browseYear: number;
	browseMonth: number;
	mobile: boolean;
}

let nextA11yId = 0;

interface HistoryBrowsePosition {
	scrollTop: number;
	visibleCount: number;
	anchor?: { renderKey: string; offset: number };
}

export class KnomoView extends ItemView {
	private readonly a11yIdPrefix = `knomo-view-${nextA11yId += 1}`;
	hoverPopover: HoverPopover | null = null;
	private rootEl: HTMLElement | null = null;
	private renderScope: Component | null = null;
	private sidebarEl: HTMLElement | null = null;
	private titleHosts: TitleHost[] = [];
	private statsEls: HTMLElement[] = [];
	private allTagsEl: HTMLElement | null = null;
	private renderedTagRevision = -1;
	private sidebarTagRender: { container: HTMLElement; key: string; contentKey?: string; firstChild: ChildNode | null } | null = null;
	private sidebarTagContent: { facets: CatalogTagFacet[]; revision: number; tags: TagSummary[]; key: string } | null = null;
	private cardFlowEl: HTMLElement | null = null;
	private relationCards: MemoRelationCards | null = null;
	private relationQueryRefreshTimer: number | null = null;
	private relationQueryFailureKey: string | null = null;
	private relationQueryInvalidatedKey: string | null = null;
	private relationStatsRefreshTimer: number | null = null;
	private relationStatsRetryKey: string | null = null;
	private relationsPage: MemoRelationsPage | null = null;
	private trashCountEls: HTMLElement[] = [];
	private trashCountRefreshTimer: number | null = null;
	private trashViewClosed = false;
	private inputEl: ComposerInput | null = null;
	private timeBuoyButtonEl: HTMLButtonElement | null = null;
	private timeBuoyMonthStatusEl: HTMLElement | null = null;
	private timeBuoyPickerEl: HTMLElement | null = null;
	private timeBuoyPickerBackdropEl: HTMLElement | null = null;
	private timeBuoyPickerEventCleanups: Array<() => void> = [];
	private timeBuoyPickerState: OpenTimeBuoyPickerState | null = null;
	private timeBuoyPickerKeyboardWaitCancel: (() => void) | null = null;
	private timeBuoyPickerFocusFrameId: number | null = null;
	private timeBuoyPickerCloseTimerId: number | null = null;
	private timeBuoyBrowseMonth: Date | null = null;
	private suppressTimeBuoyAutoOpen = false;
	private composerIsComposing = false;
	private tagSuggest: KnomoTagSuggest | null = null;
	private tagIndexWarmupReady = false;
	private tagIndexWarmupCancel: (() => void) | null = null;
	private tagIndexKeyboardBusy = false;
	private tagIndexInteractionResume: (() => void) | null = null;
	private wikiLinkSuggest: KnomoWikiLinkSuggest | null = null;
	private sendButtonEl: HTMLButtonElement | null = null;
	private cancelEditButtonEl: HTMLButtonElement | null = null;
	private statusEl: HTMLElement | null = null;
	private draftValidationRun = 0;
	private pageFeedbackEl: HTMLElement | null = null;
	private pageRefreshError: string | null = null;
	private pageFeedbackContext = "";
	// 只给页面说明编号，防止旧读取清除新问题；不据此推断服务健康。
	private pageFeedbackRun = 0;
	private dailySourceFeedbackRun: number | undefined;
	private sourceFeedbackTimer: { win: Window; id: number; context: string } | undefined;
	private pageAnnouncementKey = "";
	private cardFlowFeedback = { key: "", context: "" };
	private imageStatusEl: HTMLElement | null = null;
	private composerImages: ComposerImageController | null = null;
	private draftImageLinks: readonly ComposerImageLink[] = [];
	private referencePreviewEl: HTMLElement | null = null;
	private composerEl: HTMLElement | null = null;
	private composerBarEl: HTMLElement | null = null;
	private desktopSearchInputEl: HTMLInputElement | null = null;
	private compactInlineSearchInputEl: HTMLInputElement | null = null;
	private compactSearchInputEl: HTMLInputElement | null = null;
	private mobileSearchHeaderActionEl: HTMLElement | null = null;
	private mobileRecordStatsBackActionEl: HTMLElement | null = null;
	private sidebarResizerEl: HTMLElement | null = null;
	private memos: MemoRecord[] = [];
	private catalogCursor: CatalogFeatureCursor | null = null;
	private catalogRecentPreview = false;
	private catalogDefaultWaiting = false;
	private recentCatalogCheckedDate: string | null = null;
	private recentCatalogRefresh?: CatalogProgressRefresh;
	private initialDefaultFeedRead?: { proof: CatalogRecentRefresh["proof"]; revision: number; queryRun: number };
	private catalogLoadingNextPage = false;
	private catalogDesktopTotalCount: number | null = null;
	private catalogDesktopCountPresentation: { queryKey: string; count: number } | null = null;
	private catalogDesktopCountRun = 0;
	private catalogDesktopCountController: AbortController | null = null;
	private catalogDesktopQueryController: AbortController | null = null;
	private catalogCoverage: CatalogCoverage | null = null;
	private catalogReadState: CatalogReadState = "ready";
	private catalogStatus: CatalogReadStatus = {
		content: "ready",
		catalog: "complete",
		projection: "ready",
	};
	private catalogRevision = 0;
	private catalogDesktopQueryFingerprint: string | null = null;
	private hasCommittedCatalogDesktopQuery = false;
	private favoriteWindow?: {
		key: string; version: number; identity?: FavoriteSelection; memos: MemoRecord[]; cursor: CatalogFeatureCursor | null; progress: FavoriteQueryProgress; pagesRead: number;
		count?: { value: number | null; request?: AbortController };
		waiting?: FavoriteQueryProgress;
		continuation?: FavoriteRefreshContinuation;
		timeContext?: FavoriteTimeContext;
	};
	private favoriteRenderTimeContext?: FavoriteTimeContext;
	private favoriteRequest?: { controller: AbortController; key: string; version: number; append: boolean; draftVersion: number };
	private desktopFavoriteSelection?: { card: HTMLElement; memo: MemoRecord; state: FavoriteCardState };
	private favoriteRefresh?: { win: Window; frame: number; refreshList: boolean; paths?: Set<string> };
	private favoriteQueryError = false;
	private favoriteSort: FavoriteSort;
	private mobileSearchOpeningFavoriteSort?: FavoriteSort;
	private mobileFavoriteProgress?: FavoriteQueryProgress;
	private mobileFavoriteHasMore = false;
	private initialCatalogQueryPending = false;
	private libraryIndexScope: string | null;
	private libraryIndexRun = 0;
	private libraryIndexRequest: Promise<void> | null = null;
	private libraryIndexPending = false;
	private libraryIndexSnapshot: { scope: string; revision: number; value: NonNullable<CatalogLibraryIndexesResult["value"]> } | null = null;
	private libraryIndexError = false;
	private loadingIndicators?: Map<string, DelayedLoadingIndicator>;
	private pendingCardFlowKey: string | null = null;
	private cardFlowError: string | null = null;
	private memoLoadingPromise: Promise<boolean> | null = null;
	private memoLoadingFingerprint: string | null = null;
	private memoSourceGeneration = 0;
	private catalogDesktopQueryRun = 0;
	private expandedTagGroups = new Set<string>();
	private composerOpen = false;
	private settleQuickCommandReady!: (ready: boolean) => void;
	private readonly quickCommandReady = new Promise<boolean>((resolve) => { this.settleQuickCommandReady = resolve; });
	private executingQuickCommand = false;
	private mobileViewFocusRecovery: MobileViewFocusRecovery | null = null;
	private editingMemo: MemoRecord | null = null;
	private mobileReferenceRequest?: { cancel: () => void; interrupt: () => void; message: string };
	private quoteReferenceText: string | null = null;
	private quoteMarkdownText: string | null = null;
	private draftContent = "";
	private suspendedCreate: ComposerDraftSnapshot | null = null;
	private localDraftStore: LocalComposerDraftStore | null = null;
	private localDraftTimer: number | null = null;
	private restoredDraftSelection: ComposerDraftSnapshot | null = null;
	private restoredEditNeedsTarget = false;
	private draftConfirmationOpen = false;
	private composerRenderPending = false;
	private isSaving = false;
	private composerSaveRefreshQueue: Promise<void> = Promise.resolve();
	private presentationChangeQueue: Promise<void> | null = null;
	private confirmedDailyMemos: ConfirmedMemoPresentation | undefined;
	private presentingConfirmedSave = false;
	private composerCommitGeneration = 0;
	private confirmedTodayTimeBuoys: TimeBuoyTabItem[] = [];
	private confirmedPresentationGeneration = 0;
	private hasConfirmedMemoPresentation = false;
	private isManualRefreshing = false;
	private lastKnownLocalDate = formatTimeBuoyDate(new Date());
	private recentTimeFlowContext = createRecentTimeFlowContext(new Date(), false, new Set());
	private recentDecorations = new RecentTimeFlowDecorations(this.recentTimeFlowContext);
	private beyondTodayContext: BeyondTodayContext | null = null;
	private beyondTodayDecorations = new BeyondTodayDecorations(null);
	private recentLifecycleKey = "";
	private recentPreferenceUnsubscribe: (() => void) | null = null;
	private currentLayout: LayoutMode = "desktop-narrow";
	private readonly desktopDrawerFocus = new DesktopDrawerFocus();
	private layoutWindow: Window | null = null;
	private layoutWindowCleanup: (() => void) | null = null;
	private layoutSearchComposing = false;
	private layoutSearchFocusTransfer = false;
	private renderedTimeBuoyEnabled: boolean | null = null;
	private layoutObserver: ResizeObserver | null = null;
	private filteredMemosCache: FilteredMemosCache | null = null;
	private readonly cardFlowCoordinator = new KnomoCardFlowCoordinator();
	private readonly searchQueryDebounce: SearchQueryDebounce;
	private readonly dateChangeWatcher: DateChangeWatcher;
	private readonly desktopSidebarStateController = new DesktopSidebarStateController();
	private readonly composerSaveShortcutController = new ComposerSaveShortcutController();
	private readonly imagePreviewScrollLock = new ImagePreviewScrollLock();
	private mobileMenuController: KnomoMobileMenu | null = null;
	private closeDesktopFavoriteSort?: () => void;
	private leftSidebarOpenRun = 0;
	private mobileGlassSurfaces: Set<HTMLElement> | null = null;
	private readonly mobileHeaderTitleController: MobileHeaderTitleController;
	private readonly mobileImagePickerFocusGuard: MobileImagePickerFocusGuard;
	private readonly nativeImagePickerController: NativeImagePickerController<ComposerImageCapture>;
	private readonly cardImageLoadQueue: CardImageLoadQueue;
	private shareCardModal: KnomoShareCardModal | null = null;
	private readonly cardImageCache = new MemoCardImageCache();
	private readonly imageLoadPauseReasons = new Map<PausableImageLoadSurface, Set<ImageLoadPauseReason>>();
	private presentationVisibilityReady = false;
	private presentationHidden = false;
	private presentationVisibilityRevision = 0;
	private resumePresentationAfterRefresh = false;
	private mobileBackgroundPaused = false;
	private pendingViewRefresh: boolean | undefined;
	private pendingReferenceRefresh: DeferredRefreshPaths;
	private pendingAttachmentRefresh: DeferredRefreshPaths;
	private attachmentPathsAwaitingMetadata: DeferredRefreshPaths;
	private pendingAttachmentMetadataRefresh: DeferredRefreshPaths;
	private presentationRefreshRun: Promise<void> | null = null;
	private readonly memoMarkdownRenderer: MemoMarkdownRenderer;
	private readonly randomReunionController: RandomReunionController;
	private readonly shuffleDayController: ShuffleDayController;
	private readonly randomDayController: ShuffleDayController;
	private randomDayReturnContext: { position: HistoryBrowsePosition; memoId: string } | null = null;
	private historyBrowsePositions: Partial<Record<"random" | "shuffleDay", HistoryBrowsePosition>> = {};
	private readonly trashMemoController: TrashMemoController;
	private readonly timeBuoyViewController: TimeBuoyViewController;
	private catalogTodayTimeBuoys: TodayTimeBuoySnapshot | null = null;
	private catalogTodayRequest?: AbortController;
	private catalogTodayIsCurrent?: () => boolean;
	private catalogFailedTodayCursor?: TodayTimeBuoySnapshot["todayCursor"];
	private timeBuoyPanelEl: HTMLElement | null = null;
	private timeBuoyRenderItems: TimeBuoyTabItem[] = [];
	private timeBuoyRenderedCount = 0;
	private timeBuoyBatchFrameId: number | null = null;
	private timeBuoyLoadMoreObserver: IntersectionObserver | null = null;
	private readonly recordStatsService = new RecordStatsService();
	private readonly recordStatsPreparationController: RecordStatsPreparationController;
	private readonly recordStatsViewStateController = new RecordStatsViewStateController();
	private recordStatsCountsController?: RecordStatsCountsController;
	private readonly viewStateController = new KnomoViewStateController();
	private readonly popupState: KnomoPopupState;
	private readonly mobileSearchController: MobileSearchController;
	private readonly getDailyNotesStatus: () => DailyNotesStatus;
	private readonly getTodayDailyNotePath: () => string | null;
	private readonly mobileComposerController: MobileComposerController;
	private readonly userActionController: KnomoUserActionController;
	private mobileNavbarCompactController: MobileNavbarCompactController | null = null;
	private nativeEnvironmentCleanup: (() => void) | null = null;
	private imagePreviewRenderGeneration = 0;
	private readonly renderedCardMemos = new Map<string, MemoRecord>();
	private cardFolding?: MemoCardFolding;
	private readonly taskUpdateQueues = new Map<string, Promise<void>>();
	private readonly renderedPreviewImages = new WeakMap<HTMLElement, readonly MemoPreviewImage[]>();
	private readonly imageResourceCache = new ImageResourceCache();
	private readonly memoCardPreviewCache = new MemoCardPreviewCache((_memo, displayContent) => {
		return parseMemoCardPreviewLite(displayContent);
	});

	private get renderGeneration(): number {
		return this.cardFlowCoordinator.generation;
	}

	private set renderGeneration(generation: number) {
		this.cardFlowCoordinator.generation = generation;
	}

	private get cardFlowDeferredForAllMemos(): boolean {
		return this.cardFlowCoordinator.deferredForAllMemos;
	}

	private set cardFlowDeferredForAllMemos(deferred: boolean) {
		this.cardFlowCoordinator.deferredForAllMemos = deferred;
	}

	private get scopeFilter(): ScopeFilter {
		return this.viewStateController.scopeFilter;
	}

	private set scopeFilter(scopeFilter: ScopeFilter) {
		this.viewStateController.scopeFilter = scopeFilter;
	}

	private get searchQuery(): string {
		return this.viewStateController.searchQuery;
	}

	private set searchQuery(query: string) {
		this.viewStateController.searchQuery = query;
	}

	private get searchDateFilter(): SearchDateFilter | null {
		return this.viewStateController.searchDateFilter;
	}

	private set searchDateFilter(filter: SearchDateFilter | null) {
		this.viewStateController.searchDateFilter = filter;
	}

	private get recordStatsSearchFilter(): RecordStatsSearchFilter | null {
		return this.viewStateController.recordStatsSearchFilter;
	}

	private set recordStatsSearchFilter(filter: RecordStatsSearchFilter | null) {
		this.viewStateController.recordStatsSearchFilter = filter;
	}

	private get activeTag(): string | null {
		return this.viewStateController.activeTag;
	}

	private set activeTag(tag: string | null) {
		this.viewStateController.activeTag = tag;
	}

	private get activeTagKey(): string | null {
		return this.viewStateController.activeTagKey;
	}

	private set activeTagKey(tagKey: string | null) {
		this.viewStateController.activeTagKey = tagKey;
	}

	private get activeNav(): SidebarNav {
		return this.viewStateController.activeNav;
	}

	private get randomDayOpen(): boolean {
		return this.activeNav === "random" && this.randomDayController?.getSnapshot().selectedDate != null;
	}

	private set activeNav(nav: SidebarNav) {
		if (this.relationsPage?.isOpen) this.relationsPage.close(false);
		if (nav !== "record-stats" && this.activeNav === "record-stats") this.stopRecordStatsPreparation();
		if (nav !== this.viewStateController.activeNav) {
			this.cancelCatalogDesktopQuery();
			this.cancelFavoriteRequest();
		}
		this.viewStateController.activeNav = nav;
		if (nav !== "random") this.randomReunionController?.cancelPending();
		if (nav !== "random") this.clearRandomDay();
		if (nav !== "shuffleDay") this.shuffleDayController?.cancelPending();
	}

	private get mobileDrawerOpen(): boolean {
		return this.viewStateController.mobileDrawerOpen;
	}

	private set mobileDrawerOpen(open: boolean) {
		this.viewStateController.mobileDrawerOpen = open;
	}

	private get desktopSearchOpen(): boolean {
		return this.viewStateController.desktopSearchOpen;
	}

	private set desktopSearchOpen(open: boolean) {
		this.viewStateController.desktopSearchOpen = open;
	}

	private get compactSearchOpen(): boolean {
		return this.viewStateController.compactSearchOpen;
	}

	private set compactSearchOpen(open: boolean) {
		this.viewStateController.compactSearchOpen = open;
	}

	private get activeMenuMemoId(): string | null {
		return this.popupState.activeMenuMemoId;
	}

	private set activeMenuMemoId(memoId: string | null) {
		if (this.popupState.activeMenuMemoId !== memoId) {
			this.mobileMenuController?.close("card");
			this.desktopFavoriteSelection = undefined;
		}
		this.popupState.activeMenuMemoId = memoId;
	}

	private get scopeMenuOpen(): boolean {
		return this.popupState.scopeMenuOpen;
	}

	private set scopeMenuOpen(open: boolean) {
		if (!open) this.mobileMenuController?.close("scope");
		this.popupState.scopeMenuOpen = open;
	}

	private get mobileSearchResultsEl(): HTMLElement | null {
		return this.mobileSearchController.results;
	}

	private get mobileRecordStatsSearchFilter(): RecordStatsSearchFilter | null {
		return this.mobileSearchController.searchRecordStatsFilter;
	}

	private set mobileRecordStatsSearchFilter(filter: RecordStatsSearchFilter | null) {
		this.mobileSearchController.searchRecordStatsFilter = filter;
	}

	private get mobileSearchPageOpen(): boolean {
		return this.mobileSearchController?.isOpen === true;
	}

	private set mobileSearchPageOpen(open: boolean) {
		this.mobileSearchController.isOpen = open;
	}

	private get mobileSearchRenderGeneration(): number {
		return this.mobileSearchController.generation;
	}

	private set mobileSearchRenderGeneration(generation: number) {
		this.mobileSearchController.generation = generation;
	}

	constructor(
		leaf: WorkspaceLeaf,
		private readonly settingsService: SettingsService,
		private readonly shuffleDayService: ShuffleDayService,
		private readonly attachmentService: AttachmentService,
		private readonly vaultTagIndex: VaultTagIndex,
		private readonly onForceRefreshViews: () => Promise<void>,
		private readonly onManualRefresh: () => Promise<CatalogRefreshResult>,
		private readonly memoCommandService: MemoCommandService,
		private readonly catalogReadService: CatalogReadService,
		trashStore: TrashSnapshotStore,
		clearTrash: ClearTrashAction,
		getDailyNotesStatus: () => DailyNotesStatus,
		getTodayDailyNotePath: () => string | null,
		private readonly onRefreshCatalogProtocolState: (() => Promise<void>) | null = null,
		private readonly onOpenCatalogSettings: (() => void) | null = null,
		private readonly onRebuildBasicData: (() => Promise<void>) | null = null,
		private readonly onQuickCommandInteraction: (() => void) | null = null,
		private readonly beaconService: BeaconService | null = null,
		private readonly favoriteService: FavoriteService | null = null,
		private readonly anchorWrites?: Pick<MarkdownMutationService, "isAnchorWritePending" | "deferAnchorModify">,
		private readonly navigatorBridge?: {
			onNavigationStateChanged?: () => void;
			isNavigatorSidebarUnavailable?: () => boolean;
			openLeftSidebar?: (isCurrent?: () => boolean) => Promise<boolean> | boolean | void;
		},
	) {
		super(leaf);
		this.libraryIndexScope = catalogReadService.getLibraryIndexScope();
		this.favoriteSort = this.settingsService.getSettings().favoriteSort ?? "note";
		this.getDailyNotesStatus = getDailyNotesStatus;
		this.getTodayDailyNotePath = getTodayDailyNotePath;
		this.popupState = new KnomoPopupState(() => this.containerEl.win);
		this.searchQueryDebounce = new SearchQueryDebounce({
			scheduleTask: (callback, delayMs) => this.containerEl.win.setTimeout(callback, delayMs),
			cancelTask: (taskId) => this.containerEl.win.clearTimeout(taskId),
			delayMs: SEARCH_DEBOUNCE_MS,
		});
		this.dateChangeWatcher = new DateChangeWatcher({
			getNow: () => new Date(),
			scheduleTask: (callback, delayMs) => this.containerEl.win.setTimeout(callback, delayMs),
			cancelTask: (taskId) => this.containerEl.win.clearTimeout(taskId),
		});
		this.recordStatsPreparationController = new RecordStatsPreparationController({
			scheduleTask: (callback, delayMs) => this.containerEl.win.setTimeout(callback, delayMs),
			cancelTask: (taskId) => this.containerEl.win.clearTimeout(taskId),
		});
		this.mobileHeaderTitleController = new MobileHeaderTitleController({
			registerDomEvent: (target, type, listener) => {
				this.getRenderScope().registerDomEvent(target, type, listener);
			},
			renderChevron: (container) => {
				setIcon(container.createSpan({ cls: "knomo-title-chevron" }), "chevron-down");
			},
			canToggleScopeMenu: () => this.activeNav !== "record-stats" && !this.mobileSearchPageOpen && !this.relationsPage?.isOpen,
			onToggleScopeMenu: keyboard => this.toggleScopeMenu(keyboard),
		});
		this.mobileImagePickerFocusGuard = new MobileImagePickerFocusGuard({
			scheduleRestore: (callback, delayMs) => this.containerEl.win.setTimeout(callback, delayMs),
			cancelRestore: (taskId) => this.containerEl.win.clearTimeout(taskId),
		});
		this.nativeImagePickerController = new NativeImagePickerController({
			createInput: () => this.containerEl.createEl("input", {
				cls: "knomo-hidden-file-input",
				attr: {
					type: "file",
					accept: "image/*",
					multiple: "true",
				},
			}),
			beginFocusGuard: () => this.beginMobileImagePickerFocusGuard(),
			finishFocusGuard: (shouldRestoreFocus) => this.finishMobileImagePickerFocusGuard(shouldRestoreFocus),
			captureContext: () => this.composerImages?.capture(),
			isContextCurrent: (context) => this.composerImages?.isCurrent(context) ?? false,
			releaseContext: (context) => this.composerImages?.release(context),
			insertImageFiles: (files, context) => this.insertImageFiles(files, context),
		});
		this.mobileSearchController = this.createMobileSearchController();
		this.userActionController = this.createUserActionController();
		const imageQueueWindow = this.containerEl.win;
		this.cardImageLoadQueue = new CardImageLoadQueue({
			concurrency: Platform.isMobile
				? MOBILE_CARD_IMAGE_LOAD_CONCURRENCY
				: DESKTOP_CARD_IMAGE_LOAD_CONCURRENCY,
			getGeneration: (surface) => {
				if (surface === "relations") return this.relationsPage?.generation ?? 0;
				if (surface === "mobile-search") {
					return this.mobileSearchRenderGeneration;
				}
				if (surface === "image-preview") {
					return this.imagePreviewRenderGeneration;
				}
				return this.renderGeneration;
			},
			scheduleTask: (callback, delayMs) => imageQueueWindow.setTimeout(callback, delayMs),
			cancelTask: (taskId) => imageQueueWindow.clearTimeout(taskId),
			scheduleStartTask: Platform.isMobile
				? (callback) => imageQueueWindow.requestAnimationFrame(callback)
				: undefined,
			cancelStartTask: Platform.isMobile
				? (taskId) => imageQueueWindow.cancelAnimationFrame(taskId)
				: undefined,
			watchdogMs: CARD_IMAGE_LOAD_WATCHDOG_MS,
			maxInFlight: 4,
			scrollAware: Platform.isMobile,
			deferPresentation: Platform.isMobile,
			Observer: (this.containerEl.win as WindowWithIntersectionObserver).IntersectionObserver,
			rootMargin: Platform.isMobile ? "280px 0px" : undefined,
		});
		this.memoMarkdownRenderer = new MemoMarkdownRenderer({
			scheduleTask: Platform.isMobile ? callback => imageQueueWindow.requestAnimationFrame(callback) : undefined,
			cancelTask: Platform.isMobile ? id => imageQueueWindow.cancelAnimationFrame(id) : undefined,
			app: this.app,
			createComponent: () => new Component(),
			getDocument: () => this.containerEl.doc,
			getGeneration: (surface) => {
				if (surface === "relations") return this.relationsPage?.generation ?? 0;
				return surface === "card-flow"
					? this.renderGeneration
					: this.mobileSearchRenderGeneration;
			},
			getSearchVersion: surface => surface === "relations" ? 0 : surface === "mobile-search"
				? this.mobileSearchController.session.version : this.viewStateController.search.version,
			getSearchFilter: surface => surface === "relations" ? {} : surface === "mobile-search"
				? this.mobileSearchController.getDisplayedFilter()
				: (["all", "things", "review", "favorites"].includes(this.activeNav) ? this.viewStateController.search.result?.filter ?? {} : {}),
			beforeMemoPublish: (content, surface) => {
				if (surface === "card-flow") this.cardFolding?.beforePublish(content);
			},
			onMemoPublished: (content, surface, ready) => {
				if (surface === "card-flow") this.cardFolding?.published(content, ready);
			},
			concurrency: Platform.isMobile
				? MOBILE_MARKDOWN_RENDER_CONCURRENCY
				: MARKDOWN_RENDER_CONCURRENCY,
		});
		this.trashMemoController = new TrashMemoController<MemoRecord>({
			store: trashStore,
			toMemo: (snapshot) => toTrashMemoView(toTrashMemoItem(snapshot)),
			pageSize: CATALOG_PAGE_SIZE,
			windowLimit: TRASH_MEMO_WINDOW_LIMIT,
			onInvalidated: () => this.scheduleTrashCountRefresh(),
			restoreMemo: async (memo) => {
				if (isTrashMemoView(memo)) {
					const result = await this.memoCommandService.restore(memo.trashItem);
					return { ...result, memo: result.memo === null ? null : toCatalogMemoView(result.memo) };
				}
				throw new Error("Deleted memo source is unavailable.");
			},
			isCleanupPending: memo => isTrashMemoView(memo) && this.memoCommandService.isRestoreCleanupPending(memo.trashItem),
			purgeMemo: async (memo) => {
				if (isTrashMemoView(memo) && memo.trashItem.purgeAllowed) {
					await this.memoCommandService.purge(memo.trashItem);
					return;
				}
				throw new Error("Permanent delete is unavailable for this memo.");
			},
			confirmPurge: () => showKnomoConfirmModal(this.app, {
				title: t("trash.purge"),
				message: t("confirm.purgeMemo"),
				confirmLabel: t("trash.purge"),
				danger: true,
			}),
			clearTrash,
			handleRestoredMemo: (deletedMemo, restoredMemo) => this.handleRestoredTrashMemo(deletedMemo, restoredMemo),
			isTrashActive: () => this.activeNav === "trash",
			showNotice: (message) => new Notice(message),
			forceRefreshViews: () => this.onForceRefreshViews(),
			requestRender: (target) => {
				if (!this.trashViewClosed) this.handleTrashRenderRequest(target);
			},
			onPresentationError: error => this.reportViewRefreshFailure(error, "trash-render"),
		});
		this.timeBuoyViewController = new TimeBuoyViewController({
			projectSnapshot: snapshot => this.projectConfirmedTimeBuoySnapshot(snapshot),
			getNow: () => new Date(),
			isPageActive: () => !this.trashViewClosed && this.activeNav === "time-buoy",
			isTodayIndexReady: (targetDate) => this.catalogReadService.getCoverageForRange(targetDate, targetDate),
			ensureReady: async () => undefined,
			queryPage: (request, signal) => this.readCurrentFeatureWindow(() => this.catalogReadService.queryTimeBuoyPage(request, signal)),
			queryDate: (date, cursor, signal) => this.catalogReadService.queryTimeBuoysForDate(date, cursor, signal),
			requestRender: () => {
				if (this.trashViewClosed) return;
				if (this.activeNav === "time-buoy") {
					this.renderCardFlow();
				} else if (this.shouldShowTodayTimeBuoys()) {
					this.renderCardFlow();
				}
			},
		});
		this.randomReunionController = new RandomReunionController({
			loadRandomReunionMemos: (count, request) => this.catalogReadService.getRandomReunionItems(count, request),
			openRandomReunionMemo: async (memo) => {
				const file = this.app.vault.getAbstractFileByPath(memo.dailyRef.path);
				if (!isVaultFile(file)) throw new Error(t("error.dailyNoteMissing"));
				await openMemoDailyNoteInNewTab(this.app.workspace, file, memo.dailyRef.lineNumberHint);
			},
			markRandomReunionReviewed: async (memoId) => {
				const memo = this.findMemoById(memoId);
				if (memo === null || !isCatalogMemoView(memo)) throw new Error("Random reunion observation is unavailable.");
				await this.memoCommandService.recordReview(await this.resolveCatalogMemo(memo));
			},
			isRandomActive: () => !this.trashViewClosed && this.activeNav === "random" && !this.randomDayOpen,
			showNotice: (message) => new Notice(message),
			requestRender: () => this.renderUiState(),
		});
		this.shuffleDayController = new ShuffleDayController({
			loadSelectedDate: async (date, signal) => {
				const memos = await this.readCurrentFeatureWindow(() => this.catalogReadService.listMemoViewsForDate(date, { signal }));
				return this.confirmedDailyMemos?.merge(memos, { logicalDates: [date] }) ?? memos;
			},
			selectShuffleDay: (request) => this.shuffleDayService.selectCatalogShuffleDay(this.getCatalogReadService(), request),
			acceptSelection: (date) => this.shuffleDayService.acceptSelection(date),
			isShuffleDayActive: () => !this.trashViewClosed && !this.isPresentationHidden() && this.activeNav === "shuffleDay",
			requestRender: () => this.renderUiState(),
		});
		this.randomDayController = new ShuffleDayController({
			loadSelectedDate: async (date, signal) => {
				const memos = await this.readCurrentFeatureWindow(() => this.catalogReadService.listMemoViewsForDate(date, { signal }));
				return this.confirmedDailyMemos?.merge(memos, { logicalDates: [date] }) ?? memos;
			},
			isShuffleDayActive: () => !this.trashViewClosed && this.randomDayOpen,
			requestRender: () => this.renderRandomDay(),
		});
		this.mobileComposerController = new MobileComposerController({
			getWindow: () => this.containerEl.win,
			getDocument: () => this.containerEl.doc,
			getContainerEl: () => this.containerEl,
			getRootEl: () => this.rootEl,
			getComposerEl: () => this.composerEl,
			getInputEl: () => this.inputEl,
			captureFocusContext: () => {
				const context = this.inputEl?.composer.capture();
				return () => !this.trashViewClosed && this.composerOpen && !!context?.sameSession()
					&& this.app.workspace.getActiveViewOfType(KnomoView) === this;
			},
			renderHeightIcon: (button, expanded) => setIcon(button, expanded ? "minimize-2" : "maximize-2"),
			heightLabels: { expand: t("composer.expand"), restore: t("composer.restoreHeight"), full: t("composer.fullHeight"), close: t("composer.keepDraft") },
			isOriginCurrent: () => !this.trashViewClosed && !this.mobileSearchPageOpen
				&& this.app.workspace.getActiveViewOfType(KnomoView) === this,
			canDragClose: () => !this.composerImages?.pending,
			canChangeHeight: () => !this.isSaving && !this.composerIsComposing && !this.inputEl?.composer.composing
				&& !this.timeBuoyPickerState && !this.draftConfirmationOpen && !this.mobileImagePickerFocusGuard.shouldIgnoreBlur(true),
			onGeometryChange: () => {
				this.tagSuggest?.repositionMobile();
				this.wikiLinkSuggest?.repositionMobile();
			},
			getComposerBarEl: () => this.composerBarEl,
			getReferencePreviewEl: () => this.referencePreviewEl,
			getLayout: () => this.currentLayout,
			isComposerOpen: () => this.composerOpen,
			setComposerOpen: (open) => {
				if (!open) this.composerImages?.cancelAll();
				this.composerOpen = open;
			},
			registerBackdropClick: (element, handler) => {
				this.getRenderScope().registerDomEvent(element, "click", handler);
			},
			closeComposerKeepingDraft: () => this.closeComposerKeepingDraft(),
			focusInputNow: (shouldResize, shouldQueueViewport, moveToEnd) => {
				this.focusComposerInputNow(shouldResize, shouldQueueViewport, moveToEnd);
			},
			resizeInput: () => this.resizeInput(),
			syncRootState: () => this.syncRootState(),
			syncComposerMode: () => this.syncComposerMode(),
			updateSendButtonState: () => this.updateSendButtonState(),
			updateCancelEditButtonState: () => this.updateCancelEditButtonState(),
			onClosing: () => this.inputEl?.dispatchEvent(new this.inputEl.ownerDocument.defaultView!.Event("composer-action-cancel", { bubbles: true })),
			onClosed: () => this.resumeMobileBackgroundWork(),
			onKeyboardTrackingChange: (busy) => this.setTagIndexKeyboardBusy(busy),
		});
		this.scope = new Scope(this.app.scope);
		this.scope.register(["Mod"], "Enter", (event) => {
			if (this.handleComposerSaveShortcut(event)) {
				return false;
			}
		});
	}

	private createMobileSearchController(): MobileSearchController {
		return new MobileSearchController({
			getScopedContext: () => {
				const activeNav = this.getMobileSearchCollection();
				if (!activeNav) return undefined;
				return this.activeNav === "record-stats"
					? { activeNav, activeTag: null, activeTagKey: null }
					: { activeNav, activeTag: this.activeTag, activeTagKey: this.activeTagKey };
			},
			syncScopedSearch: (query, date) => {
				if (this.activeNav !== "things" && this.activeNav !== "favorites") return;
				this.searchQuery = query;
				this.searchDateFilter = date;
			},
			getCatalogRevision: () => this.catalogRevision,
			getFavoriteQueryState: () => this.getMobileSearchCollection() === "favorites" ? this.favoriteService ?? undefined : undefined,
			getFavoriteSort: () => this.getMobileFavoriteSort(),
			openFavoriteSort: trigger => this.openFavoriteSortMenu(trigger, true),
			confirmFavoriteMemo: (before, after) => this.confirmFavoriteMemo(before, after),
			canReadFavorite: memo => this.canReadFavorite(memo),
			getRelationRevision: () => this.catalogReadService?.relations.revision ?? 0,
			getCoverageKey: () => catalogCoverageKey(this.catalogCoverage),
			getResultStatus: (filter, result) => {
				if (this.getMobileSearchCollection() === "favorites" && this.favoriteService) {
					const status = this.favoriteService.status;
					const progress = result.accepted ? this.mobileFavoriteProgress : undefined;
					const hasMore = this.mobileFavoriteHasMore;
					const feedback = getFavoriteFeedback(this.favoriteService, progress, result.hasMemos, hasMore, result.queryFailed);
					const headers: CardFlowHeader[] = feedback && !feedback.loading
						? [{ type: "summary", text: `${feedback.title} ${feedback.description}`.trim(), feedback: true }] : [];
					return {
						headers,
						loadingTitle: feedback?.loading ? feedback.title : undefined,
						complete: status === "ready" && progress !== undefined && progress.waiting === 0 && progress.missing === 0
							&& (result.hasMemos || !hasMore),
						blocked: status === "error" || result.queryFailed === true,
					};
				}
				return ({
				headers: getCatalogReadStatusHeaders({ status: this.catalogStatus, coverage: this.catalogCoverage }),
				complete: this.catalogCoverage !== null && isQueryCovered(this.catalogCoverage, filter)
					&& this.catalogStatus.relations?.complete !== false,
				blocked: hasCatalogReadBlocker(this.catalogStatus, this.catalogCoverage),
				});
			},
			batchSize: MOBILE_SEARCH_BATCH_SIZE,
			debounceMs: SEARCH_DEBOUNCE_MS,
			getWindow: () => this.containerEl.win,
			getDocument: () => this.containerEl.doc,
			isVisible: () => !this.isPresentationHidden(),
			getRootEl: () => this.rootEl,
			isMobileLayout: () => this.currentLayout === "mobile",
			getQueryContextKey: () => JSON.stringify([this.getMobileSearchCollection() ?? this.activeNav,
				this.activeTagKey, this.scopeFilter, this.mobileRecordStatsSearchFilter?.type]),
			getSourceScope: () => this.scopeFilter === "referenced" ? "referenced" : "all",
			projectResults: (memos, filter) => this.getMobileSearchCollection() === "favorites"
				? [...memos] : this.confirmedDailyMemos?.merge(memos, filter) ?? mergeCatalogMemoPages(memos),
			hasPendingMembershipChanges: () => this.confirmedDailyMemos?.affectsQueryMembership ?? false,
			prepareResultsAcceptance: () => this.prepareCatalogResultAcceptance(),
			onReadingWindowChanged: () => this.scheduleDailyReadingCapture(),
			matchReadingWindow: (before, after) => this.dailyReadingBodies?.match(before, after),
			onResultsAccepted: page => {
				const inFavorites = this.getMobileSearchCollection() === "favorites";
				if (inFavorites) {
					this.mobileFavoriteProgress = page.favoriteProgress;
					this.mobileFavoriteHasMore = page.nextCursor !== null;
					if (page.readState === "storage_unavailable") return;
				}
				this.catalogCoverage = page.coverage;
				this.catalogReadState = page.readState;
				this.catalogStatus = page.status;
				this.catalogRevision = page.catalogRevision;
				this.syncRecordStatsSource();
				if (!inFavorites) this.retainMemoCardPreviews();
			},
			registerDomEvent: (target, type, listener) => {
				this.getRenderScope().registerDomEvent(target, type, listener);
			},
			createHiddenText: (container, name, text) => this.createHiddenText(container, name, text),
			filterMemos: (memos, filter) => filterCatalogMemos(this.getMobileSearchCollection() === "favorites"
				&& this.mobileSearchController?.hasCurrentFavoriteResults?.() === false
				? memos.filter(memo => this.canReadFavorite(memo)) : memos, filter),
			renderMemoCard: (container, memo, generation, index, reusedImagesEl, handoff, favoriteTime) => {
				return this.renderMemoCardInContainer(container, memo, generation, index, true, false, "mobile-search", null, reusedImagesEl, undefined, handoff, favoriteTime);
			},
			clearMarkdown: (surface) => this.memoMarkdownRenderer.clear(surface),
			releaseCard: (card) => {
				this.memoMarkdownRenderer.releaseCard(card, "mobile-search");
				this.removeCardImageTargets(card);
				this.relationCards?.release(card);
			},
			retainCard: (card, memo) => {
				this.memoMarkdownRenderer.retainCard(card, memo);
				this.relationCards?.observe(card, memo);
				if (this.favoriteService) syncMemoCardFavorite(card, this.getMemoFavoriteState(memo));
			},
			clearImages: (surface) => this.cardImageLoadQueue.clear(surface),
			bindImageRoot: (root) => this.cardImageLoadQueue.bindSurface("mobile-search", root),
			scheduleRenderTask: callback => this.containerEl.win.requestAnimationFrame(callback),
			cancelRenderTask: id => this.containerEl.win.cancelAnimationFrame(id),
			prioritizeMarkdown: (root, scrollTop) => this.memoMarkdownRenderer.prioritizeVisible("mobile-search", root, scrollTop),
			setCardFlowPaused: (paused) => this.setImageLoadSurfacePaused("card-flow", "mobile-search", paused),
			closeSurroundingChrome: () => {
				// 移动搜索拥有自己的结果，打开时使底层旧列表请求失效。
				this.cancelCatalogDesktopQuery();
				this.cancelFavoriteRequest();
				this.catalogDesktopQueryRun++;
				this.cancelCatalogDesktopCount();
				this.memoLoadingFingerprint = null;
				this.clearSearchDebounce();
				this.mobileDrawerOpen = false;
				this.scopeMenuOpen = false;
				this.compactSearchOpen = false;
				this.desktopSearchOpen = false;
				this.activeMenuMemoId = null;
			},
			closeCardMenu: () => {
				this.activeMenuMemoId = null;
				this.mobileMenuController?.close("favorite-sort");
			},
			syncRootState: () => this.syncRootState(),
			onStateChanged: () => this.navigatorBridge?.onNavigationStateChanged?.(),
			getCardFlowScrollTop: () => this.getCardFlowScrollTop(),
			restoreCardFlowScrollTop: (scrollTop) => this.restoreCardFlowScrollTop(
				this.mobileSearchOpeningFavoriteSort !== this.getMainFavoriteSort() && this.activeNav === "favorites" ? 0 : scrollTop),
			restoreElementScrollTop: (element, scrollTop, isCurrent) => this.restoreElementScrollTop(element, scrollTop, isCurrent),
			handleMarkdownInternalLinkClick: (event) => {
				void this.handleMarkdownInternalLinkClick(event);
			},
			handleTaskCheckboxClick: (event) => this.handleTaskCheckboxClick(event),
			handleTaskCheckboxChange: (event) => this.handleTaskCheckboxChange(event),
			loadRemoteResults: (filter, cursor, signal) => this.loadCatalogMobileSearchResults(filter, cursor, signal),
			countRemoteResults: (filter, signal) => this.getCatalogReadService().count(filter, signal),
			restoreRemoteResults: () => this.restoreCardFlowAfterMobileSearch(),
		});
	}

	private createUserActionController(): KnomoUserActionController {
		return new KnomoUserActionController({
			isMobileLayout: () => this.currentLayout === "mobile",
			isMobileSearchPageOpen: () => this.mobileSearchPageOpen,
			isComposerOpen: () => this.composerOpen,
			isDrawerOpen: () => this.mobileDrawerOpen,
			getRenderGeneration: () => this.renderGeneration,
			hasMoreCardFlowItems: () => this.cardFlowCoordinator.hasMoreItems,
			shouldDeferCardFlowForAllMemos: () => this.shouldDeferCardFlowForAllMemos(),
			canRunComposerAction: (action, element) => this.canRunComposerAction(action, element),
			getEscapeState: () => ({
				cardMenuOpen: this.activeMenuMemoId !== null,
				scopeMenuOpen: this.scopeMenuOpen,
				mobileSearchPageOpen: this.mobileSearchPageOpen && !this.relationsPage?.isOpen,
				composerOpen: this.composerOpen,
				editingOrQuoting: this.editingMemo !== null || this.quoteReferenceText !== null,
				hasOpenChrome: this.activeMenuMemoId !== null ||
					this.scopeMenuOpen ||
					this.desktopSearchOpen ||
					this.compactSearchOpen ||
					this.mobileDrawerOpen ||
					this.composerOpen,
			}),
			consumeSuppressedOpenPopupDismissClick: (event) => this.consumeSuppressedOpenPopupDismissClick(event),
			handleOpenPopupOutsideEvent: (event, target, suppressFollowingClick) => {
				return this.handleOpenPopupOutsideEvent(event, target, suppressFollowingClick);
			},
			handleCardImageClick: (imageTrigger) => this.handleCardImageClick(imageTrigger),
			toggleTagGroup: (tag, element) => this.toggleSidebarTagGroup(tag, element),
			applyTagFilter: (tag, tagKey) => this.applySidebarTagFilter(tag, tagKey),
			setSidebarNav: (nav) => this.setSidebarNav(nav),
			setTitleMode: (mode) => this.setTitleMode(mode),
			setSearchDateFilter: (filter, sourceEl) => this.setSearchDateFilter(filter, sourceEl),
			setMobileSearchDateFilter: (filter) => this.setMobileSearchDateFilter(filter),
			runTrashAction: (action, memoId) => this.runTrashActionById(action, memoId),
			clearTrash: () => this.trashMemoController.handleClearTrash(),
			runMemoAction: (action, memoId, sourceEl, focusVisible) => this.runMemoActionById(action, memoId, sourceEl, focusVisible),
			openMemoCardDailyNote: (memoId, randomReunion, sourceEl) => this.openMemoCardDailyNote(memoId, randomReunion, sourceEl),
			closeCardMenu: () => this.closeCardMenu(),
			closeScopeMenu: () => {
				this.scopeMenuOpen = false;
				this.syncRootState();
			},
			closeDesktopSearch: () => {
				this.desktopSearchOpen = false;
				this.syncRootState();
			},
			closeCompactSearch: () => {
				this.compactSearchOpen = false;
				this.syncRootState();
			},
			toggleCardMenu: (memoId, keyboard, sourceEl) => this.toggleCardMenu(memoId, keyboard, sourceEl),
			refreshRandomReunion: () => this.refreshHistorySelection("random"),
			refreshShuffleDay: () => this.refreshHistorySelection("shuffleDay"),
			returnFromRandomDay: () => this.returnFromRandomDay(),
			retryRandomDay: async () => { await this.randomDayController.reloadSelectedDate(); },
			renderNextCardBatch: (generation) => this.renderNextCardBatch(generation),
			loadOlderMemoPeriods: () => {
				void this.loadOlderMemoPeriods();
			},
			loadMoreMobileSearchResults: () => this.loadMoreMobileSearchResults(),
			resetToAllNotes: () => this.resetToAllNotes(),
			closeMobileSearchPage: () => this.closeMobileSearchPage(),
			closeComposerKeepingDraft: () => this.closeComposerKeepingDraft(),
			openDrawer: () => {
				if (!this.prepareDesktopDrawer()) return;
				this.mobileDrawerOpen = true;
			},
			closeDrawer: () => {
				this.mobileDrawerOpen = false;
			},
			ensureSidebarIndexes: () => {
				void this.ensureSidebarIndexes();
			},
			toggleScopeMenu: keyboard => this.toggleScopeMenu(keyboard),
			toggleSidebar: () => this.toggleSidebar(),
			collapseSidebar: () => this.collapseSidebarFromUserAction(),
			handleManualRefresh: () => this.handleManualRefresh(),
			returnFromRecordStats: () => this.returnFromRecordStats(),
			goToPreviousRecordStatsPeriod: () => this.goToPreviousRecordStatsPeriod(),
			goToNextRecordStatsPeriod: () => this.goToNextRecordStatsPeriod(),
			retryRecordStats: () => this.retryRecordStats(),
			retryTimeBuoy: () => this.timeBuoyViewController.retry(),
			setTimeBuoyTab: (tab) => this.setTimeBuoyTabFromAction(tab),
			loadMoreTimeBuoyCards: () => this.renderNextTimeBuoyBatch(this.renderGeneration),
			openTimeBuoy: () => this.setSidebarNav("time-buoy"),
			enableTimeBuoyIntro: () => this.enableTimeBuoyFromIntro(),
			dismissTimeBuoyIntro: () => this.dismissTimeBuoyIntro(),
			renderAllMemosLoadingState: () => this.renderAllMemosLoadingState(),
			reloadCatalogQuery: async () => {
				await this.reloadCurrentCatalogQuery();
			},
			setRecordStatsView: (view) => this.setRecordStatsViewFromAction(view),
			openRecordStatsTrendFilter: (sourceEl) => this.openRecordStatsTrendFilter(sourceEl),
			openRecordStatsHourFilter: (sourceEl) => this.openRecordStatsHourFilter(sourceEl),
			openRecordStatsMetricFilter: (type) => this.openRecordStatsMetricFilter(type),
			openRecordStatsTagFilter: (sourceEl) => this.openRecordStatsTagFilter(sourceEl),
			openComposer: () => this.openComposer(),
			toggleCompactSearch: () => this.toggleCompactSearchFromUserAction(),
			runComposerToolAction: (action) => this.runComposerToolAction(action),
			clearReference: () => this.clearReference(),
			cancelEditing: () => this.cancelEditing(),
			saveInput: () => this.saveInput(),
			renderUiState: () => this.renderUiState(),
			syncUiChrome: () => this.syncUiChrome(),
			syncCardMenuState: () => this.syncCardMenuState(),
			cancelComposerFromEscape: () => this.cancelComposerFromEscape(),
			closeOpenChromeFromEscape: () => this.closeOpenChromeFromEscape(),
			refreshCatalogSyncState: () => this.refreshCatalogSyncState(),
			rebuildBasicData: async () => {
				if (this.onRebuildBasicData === null) return;
				if (!await showKnomoConfirmModal(this.app, {
					message: t("catalog.rebuildBasicDataConfirm"),
					confirmLabel: t("catalog.rebuildBasicData"),
					danger: true,
				})) return;
				await this.onRebuildBasicData();
				await this.onForceRefreshViews();
			},
			openCatalogSettings: () => this.onOpenCatalogSettings?.(),
		});
	}

	getViewType(): string {
		return KNOMO_VIEW_TYPE;
	}

	getDisplayText(): string {
		return KNOMO_VIEW_DISPLAY_TEXT;
	}

	getIcon(): string {
		return KNOMO_LOGO_ICON;
	}

	onPaneMenu(menu: Menu, source: string): void {
		super.onPaneMenu(menu, source);
		if (source !== "more-options" || !isNativeMobileChrome(this.containerEl.doc, Platform.isMobile)) {
			return;
		}
		const mode = getCurrentTitleMode(this.getTitleState());
		for (const option of TITLE_MODE_OPTIONS) {
			menu.addItem((item) => item
				.setSection(`knomo-scope-${option.group}`)
				.setTitle(option.label)
				.setIcon(option.icon)
				.setChecked(option.mode === mode)
				.onClick(() => this.selectMobilePaneTitleMode(option.mode)));
		}
		menu.addItem((item) => item
			.setSection("knomo-pane-left-sidebar")
			.setTitle(t("menu.leftSidebar"))
			.setIcon("panel-left")
			.onClick(() => {
				void this.openLeftSidebarFromMenu();
			}));
	}

	requestMobileNavbarSync(): void {
		this.mobileNavbarCompactController?.requestSync();
	}

	async onOpen(): Promise<void> {
		try {
			if (this.favoriteService) this.register(this.favoriteService.subscribe((refresh, paths) => this.handleFavoritesChanged(refresh, paths)));
			if (this.beaconService) {
				this.register(this.beaconService.subscribe(() => this.handleBeaconChanged()));
				void this.beaconService.retry();
			}
			this.localDraftStore = new LocalComposerDraftStore(this.app, () => new Notice(t("composer.draftStorageFailed")));
			const restored = this.localDraftStore.draft;
			this.draftContent = restored.active.content;
			this.draftImageLinks = restored.active.imageLinks ?? [];
			this.quoteReferenceText = restored.active.referenceText;
			this.quoteMarkdownText = restored.active.markdownText;
			this.editingMemo = restored.editingMemo;
			this.suspendedCreate = restored.suspendedCreate;
			this.restoredDraftSelection = restored.active;
			const flush = () => this.flushLocalDraft();
			this.register(() => { this.flushLocalDraft(); this.localDraftStore?.close(); });
			this.registerDomEvent(this.containerEl.doc, "visibilitychange", flush);
			this.registerDomEvent(this.containerEl.win, "pagehide", flush);
			this.registerDomEvent(this.containerEl.win, "blur", flush);
			await this.initializeView();
			if (!this.trashViewClosed) {
				await this.validateRestoredDraft(restored);
			}
			if (!this.trashViewClosed) this.recoverMobileViewFocus();
			this.settleQuickCommandReady(!this.trashViewClosed);
		} catch (error) {
			this.localDraftStore?.close();
			this.settleQuickCommandReady(false);
			throw error;
		}
	}

	recoverMobileViewFocus(isCurrent: () => boolean = () => true, defer = false): void {
		if (!Platform.isMobile) return;
		if (this.mobileViewFocusRecovery === null) {
			this.mobileViewFocusRecovery = new MobileViewFocusRecovery({
				getRoot: () => this.rootEl,
				canRecover: () => !this.trashViewClosed && this.currentLayout === "mobile"
					&& !this.composerOpen && !this.mobileSearchPageOpen && !this.relationsPage?.isOpen
					&& this.app.workspace.getActiveViewOfType(KnomoView) === this,
			});
			this.register(() => this.mobileViewFocusRecovery?.cancel());
		}
		this.mobileViewFocusRecovery.recover(isCurrent, defer);
	}

	waitForQuickCommands(): Promise<boolean> {
		return this.trashViewClosed ? Promise.resolve(false) : this.quickCommandReady;
	}

	isBusyForCommand(): boolean {
		return this.trashViewClosed || this.isSaving || this.composerIsComposing || this.inputEl?.composer.composing === true;
	}

	executeQuickCommand(command: KnomoQuickCommand): void {
		if (this.trashViewClosed) return;
		if (command === "time-buoy" && !this.settingsService.getSettings().timeBuoyEnabled) {
			new Notice(t("command.timeBuoyDisabled"));
			return;
		}
		// 保存或输入法组合期间不移动编辑器、不强制结束输入、不执行打断当前会话的跳转。
		if (this.isSaving || this.composerIsComposing || this.inputEl?.composer.composing) return;
		this.executingQuickCommand = true;
		try {
			if (command === "new-memo") {
				if (this.currentLayout === "mobile" && this.app?.workspace?.getActiveViewOfType && this.app.workspace.getActiveViewOfType(KnomoView) !== this) return;
				if (this.mobileSearchPageOpen) this.closeMobileSearchPage();
				if (this.activeNav === "record-stats") this.returnFromRecordStats();
				if (this.composerOpen && this.mobileComposerController.getPhase?.() !== "closing") this.focusComposerInputNow();
				else this.openComposer();
				return;
			}
			if (command === "search-memos") {
				if (this.currentLayout === "mobile" && this.app?.workspace?.getActiveViewOfType && this.app.workspace.getActiveViewOfType(KnomoView) !== this) return;
				if (this.relationsPage?.isOpen) this.relationsPage.close(false);
				this.mobileComposerController.clearFocus();
				if (this.composerOpen) {
					this.closeComposerKeepingDraft();
				}
				if (this.currentLayout === "mobile") {
					this.openMobileSearchPage({ focusInput: true });
					return;
				}
				if (this.activeNav === "record-stats") this.returnFromRecordStats();
				this.openDesktopSearch();
				const searchInput = this.getVisibleDesktopSearchInput();
				if (searchInput !== null && searchInput.isConnected) {
					try { searchInput.focus({ preventScroll: true }); }
					catch { searchInput.focus(); }
				}
				return;
			}
			if (this.mobileSearchPageOpen) this.closeMobileSearchPage();
			this.mobileComposerController.clearFocus();
			if (this.composerOpen) {
				this.closeComposerKeepingDraft();
			}
			if (command === "on-this-day") {
				// 快捷命令属于独立导航，不能沿用搜索中的来源交集。
				this.viewStateController.clearDesktopSearchState();
				this.mobileSearchController.resetState?.();
				this.setTitleMode("anniversary");
			}
			else this.setSidebarNav(command === "random-revisit" ? "random" : command === "shuffle-day" ? "shuffleDay" : command);
		} finally {
			this.executingQuickCommand = false;
		}
	}

	executeNavigatorCommand(command: KnomoNavigatorCommand): void {
		if (this.trashViewClosed) return;
		if (command.type === "nav" && command.nav === "time-buoy" && !this.settingsService.getSettings().timeBuoyEnabled) {
			new Notice(t("command.timeBuoyDisabled"));
			return;
		}
		// 输入法组合或保存中不强制结束输入、不重复提交、不执行打断当前会话的跳转。
		if (this.isSaving || this.composerIsComposing || this.inputEl?.composer.composing) return;
		this.executingQuickCommand = true;
		try {
			if (this.mobileSearchPageOpen) {
				if (command.type === "nav" && command.nav === "all" && typeof this.mobileSearchController.dismissForNavigation === "function") {
					this.mobileSearchController.dismissForNavigation();
				} else {
					this.closeMobileSearchPage();
				}
			}
			this.mobileComposerController.clearFocus();
			if (this.composerOpen) {
				this.closeComposerKeepingDraft();
			}
			if (command.type === "tag") {
				this.applySidebarTagFilter(command.tag, command.tagKey);
			} else if (command.nav === "all") {
				this.resetToAllNotes();
			} else {
				this.setSidebarNav(command.nav);
			}
		} finally {
			this.executingQuickCommand = false;
			this.navigatorBridge?.onNavigationStateChanged?.();
		}
	}

	executeQuickFilterCommand(command: KnomoQuickFilterCommand): boolean {
		if (this.trashViewClosed || this.isBusyForCommand()) return false;
		if (command.type === "search" && command.query.trim().length === 0) {
			if (this.currentLayout === "mobile") {
				const hasExistingQuery = this.mobileSearchPageOpen
					? this.mobileSearchController.searchQuery.trim().length > 0
					: (this.activeNav === "things" || this.activeNav === "favorites") && this.searchQuery.trim().length > 0;
				if (!hasExistingQuery) return false;
			} else if (this.searchQuery.trim().length === 0) {
				return false;
			}
		}
		if (command.type === "clear") {
			const state = this.getQuickFilterState();
			if (!state.canClear) return false;
		}
		this.executingQuickCommand = true;
		try {
			this.mobileComposerController.clearFocus();
			if (this.composerOpen) {
				this.closeComposerKeepingDraft();
			}
			if (this.relationsPage?.isOpen) {
				this.relationsPage.close(false);
			}
			if (command.type === "search") {
				if (this.currentLayout === "mobile") {
					const wasOpen = this.mobileSearchPageOpen;
					if (!wasOpen) {
						this.mobileSearchOpeningFavoriteSort = this.getMainFavoriteSort();
						this.mobileMenuController?.close("favorite-sort");
						this.recordStatsCountsController?.clear();
						if (this.activeNav === "things" || this.activeNav === "favorites") {
							this.mobileSearchController.syncFromExternalSession({
								input: this.searchQuery,
								shortcut: this.searchDateFilter,
							});
							this.mobileSearchController.searchRecordStatsFilter = null;
						}
					}
					return this.mobileSearchController.applyExternalQuery(command.query, {
						openIfClosed: true,
						focusInput: false,
					});
				}
				if (this.activeNav === "time-buoy") this.timeBuoyViewController.clear();
				this.setSearchQuery(command.query);
				return true;
			}
			if (command.type === "date") {
				if (this.currentLayout === "mobile") {
					const wasOpen = this.mobileSearchPageOpen;
					if (!wasOpen) {
						this.mobileSearchOpeningFavoriteSort = this.getMainFavoriteSort();
						this.mobileMenuController?.close("favorite-sort");
						this.recordStatsCountsController?.clear();
						if (this.activeNav === "things" || this.activeNav === "favorites") {
							this.mobileSearchController.syncFromExternalSession({
								input: this.searchQuery,
								shortcut: this.searchDateFilter,
							});
							this.mobileSearchController.searchRecordStatsFilter = null;
						}
					}
					return this.mobileSearchController.applyExternalDateShortcut(command.filter, {
						openIfClosed: true,
						focusInput: false,
					});
				}
				if (this.activeNav === "time-buoy") this.timeBuoyViewController.clear();
				this.applyDesktopQuickFilterDate(command.filter);
				return true;
			}
			if (command.type === "anniversary") {
				if (this.mobileSearchPageOpen) {
					if (typeof this.mobileSearchController.dismissForNavigation === "function") this.mobileSearchController.dismissForNavigation();
					else this.closeMobileSearchPage();
				}
				if (this.activeNav === "time-buoy") this.timeBuoyViewController.clear();
				if (this.activeNav === "favorites") this.cancelFavoriteRequest();
				this.viewStateController.clearDesktopSearchState();
				this.mobileSearchController.resetState?.();
				this.setTitleMode("anniversary");
				return true;
			}
			if (command.type === "scope") {
				if (this.mobileSearchPageOpen) {
					if (typeof this.mobileSearchController.dismissForNavigation === "function") this.mobileSearchController.dismissForNavigation();
					else this.closeMobileSearchPage();
				}
				if (this.activeNav === "time-buoy") this.timeBuoyViewController.clear();
				if (this.activeNav === "favorites") this.cancelFavoriteRequest();
				this.setScope(command.scope);
				return true;
			}
			// command.type === "clear"
			if (this.currentLayout === "mobile" && this.mobileSearchPageOpen && this.mobileRecordStatsSearchFilter !== null) {
				return this.mobileSearchController.clearAdditionalFilters();
			}
			if (this.recordStatsSearchFilter !== null) {
				const previousViewStateKey = this.getCardFlowViewStateKey();
				const result = this.viewStateController.clearScopedFilters();
				this.applyViewStateTransitionEffects(result);
				if (result.type === "already-clear") return false;
				this.invalidateSearchDraft();
				this.syncSearchInputs();
				this.refreshCatalogActiveQuery();
				this.renderFilteredListState(false, this.getCardFlowChangeIntent(previousViewStateKey));
				return true;
			}
			if (this.activeNav === "things" || this.activeNav === "favorites") {
				this.clearSearchDebounce();
				const previousViewStateKey = this.getCardFlowViewStateKey();
				const result = this.viewStateController.clearScopedFilters();
				this.applyViewStateTransitionEffects(result);
				this.syncSearchInputs();
				if (this.mobileSearchPageOpen) {
					if (typeof this.mobileSearchController.clearScopedSearchAndClosePage === "function") {
						this.mobileSearchController.clearScopedSearchAndClosePage();
					} else {
						this.mobileSearchController.session.reset();
						if (this.mobileSearchController.input) this.mobileSearchController.input.value = "";
						this.closeMobileSearchPage();
					}
					this.renderScopeState();
				} else {
					this.invalidateSearchDraft();
					this.refreshCatalogActiveQuery();
					this.renderFilteredListState(true, this.getCardFlowChangeIntent(previousViewStateKey));
				}
				return true;
			}
			if (this.mobileSearchPageOpen) {
				if (typeof this.mobileSearchController.dismissForNavigation === "function") this.mobileSearchController.dismissForNavigation();
				else this.closeMobileSearchPage();
				this.resetToAllNotes();
				return true;
			}
			this.resetToAllNotes();
			return true;
		} finally {
			this.executingQuickCommand = false;
			this.navigatorBridge?.onNavigationStateChanged?.();
		}
	}

	getNavigatorSelectionState(): KnomoNavigatorSelectionState {
		return {
			activeNav: this.activeNav,
			activeTagKey: this.activeTagKey,
		};
	}

	getQuickFilterState(): KnomoQuickFilterState {
		if (this.trashViewClosed) return EMPTY_QUICK_FILTER_STATE;
		const mobileSearchOpen = this.currentLayout === "mobile" && this.mobileSearchPageOpen;
		const session = mobileSearchOpen ? this.mobileSearchController.session : this.viewStateController.search;
		const queryPending = mobileSearchOpen
			? session.requestStatus === "pending"
			: this.catalogDesktopQueryController !== null || this.favoriteRequest !== undefined;
		const queryFailed = mobileSearchOpen
			? session.requestStatus === "failed"
			: session.requestStatus === "failed" || this.cardFlowError !== null || this.favoriteQueryError;
		return buildQuickFilterState({
			activeNav: this.activeNav,
			scopeFilter: this.scopeFilter,
			activeTag: this.activeTag,
			activeTagKey: this.activeTagKey,
			recordStatsSearchFilter: mobileSearchOpen ? this.mobileRecordStatsSearchFilter : this.recordStatsSearchFilter,
			mobileSearchOpen,
			mobileSearchCollection: mobileSearchOpen ? this.getMobileSearchCollection() : undefined,
			session,
			queryPending,
			queryFailed,
			busy: this.isBusyForCommand(),
			favoriteStarredSort: (mobileSearchOpen ? this.getMobileFavoriteSort() : this.getMainFavoriteSort()) === "starred",
		});
	}

	async refreshTrashForNavigator(): Promise<boolean> {
		if (this.trashViewClosed || this.activeNav !== "trash") return false;
		void this.refreshCatalogLibraryIndexes();
		await this.trashMemoController.loadTrashMemos(true);
		if (!this.trashViewClosed && this.trashMemoController.getSnapshot().trashError === null) {
			new Notice(t("notice.trashRefreshed"));
		}
		return true;
	}

	private handleActiveLeafChange(): void {
		if (this.app.workspace.getActiveViewOfType(KnomoView) === this && !this.trashViewClosed) {
			this.recoverMobileViewFocus();
		} else this.mobileViewFocusRecovery?.cancel();
		if (this.app.workspace.getActiveViewOfType(KnomoView) !== this) {
			this.mobileComposerController.clearFocus();
			this.mobileComposerController.interruptHeightGesture();
			this.mobileReferenceRequest?.interrupt();
			this.closeDesktopFavoriteSort?.();
			this.mobileMenuController?.close();
			if (this.currentLayout === "mobile") {
				this.tagSuggest?.close();
				this.wikiLinkSuggest?.close();
			}
		}
		this.syncPresentationVisibility();
		if (!this.trashViewClosed && !this.isPresentationHidden() && this.containerEl.isShown()) {
			this.handleLocalDateChange();
			if (this.getPublishedLibraryIndexes() === null) this.renderTags();
			if (this.mobileSearchController.isOpen) this.mobileSearchController.renderResults("content-change", true, true);
		} else {
			this.clearLoadingIndicators();
			this.mobileSearchController.suspendLoadingFeedback();
		}
		this.syncTagIndexInteraction();
	}

	private cancelPendingQuickCommand(): void {
		if (!this.executingQuickCommand) this.onQuickCommandInteraction?.();
	}

	private async initializeView(): Promise<void> {
		this.trashViewClosed = false;
		this.trashMemoController.start();
		this.lastKnownLocalDate = formatTimeBuoyDate(new Date());
		let recentEnabled = this.settingsService.getSettings().recentTimeFlowEnabled;
		this.recentPreferenceUnsubscribe = this.settingsService.onChanged(() => {
			this.syncReducedGlassEffects();
			this.syncCardFoldingPreference();
			this.mobileNavbarCompactController?.sync();
			const tools = this.composerBarEl?.querySelector<HTMLElement>(".knomo-tool-group");
			if (tools) updateComposerToolbar(tools, this.settingsService.getSettings().composerToolbar);
			const next = this.settingsService.getSettings().recentTimeFlowEnabled;
			if (recentEnabled === next || this.trashViewClosed) return;
			recentEnabled = next;
			this.renderCardFlow();
		});
		this.registerEvent(this.app.workspace.on("active-leaf-change", () => {
			this.handleActiveLeafChange();
		}));
		this.contentEl.addClass("knomo-view-host");
		if (this.catalogReadService.relations) this.register(this.catalogReadService.relations.subscribe(() => this.onMemoRelationsChanged()));
		let tagRenderFrame: number | null = null;
		let tagRevision = this.vaultTagIndex.getSnapshot().revision;
		const tagWindow = this.containerEl.win;
		this.register(this.vaultTagIndex.subscribe(() => {
			const snapshot = this.vaultTagIndex.getSnapshot();
			if (snapshot.revision <= tagRevision || this.trashViewClosed) return;
			tagRevision = snapshot.revision;
			if (tagRenderFrame !== null) return;
			tagRenderFrame = tagWindow.requestAnimationFrame(() => {
				tagRenderFrame = null;
				this.renderPublishedSidebarTags();
			});
		}));
		this.register(() => {
			if (tagRenderFrame !== null) tagWindow.cancelAnimationFrame(tagRenderFrame);
		});
		if (Platform.isMobile) {
			this.updateCurrentLayout();
		}
		await this.render(false);
		if (this.trashViewClosed) return;
		if (Platform.isMobile) {
			this.mobileComposerController.prepare();
			this.tagIndexWarmupReady = true;
			this.scheduleTagIndexWarmup();
			this.register(() => this.disposeTagIndexWarmup());
			const deferWarmup = () => { this.clearTagIndexWarmup(); this.scheduleTagIndexWarmup(); };
			this.registerDomEvent(this.contentEl, "pointerdown", deferWarmup, { passive: true });
			this.registerDomEvent(this.contentEl, "wheel", deferWarmup, { passive: true });
			this.registerDomEvent(this.contentEl, "scroll", deferWarmup, { capture: true, passive: true });
			this.registerDomEvent(this.containerEl.win, "resize", deferWarmup, { passive: true });
		}
		this.mobileNavbarCompactController = new MobileNavbarCompactController(this, {
			isActive: () => this.isMobileNavbarSyncTarget(),
			isComposerOpen: () => this.composerOpen,
			isGlassReduced: () => this.settingsService.getSettings().reduceGlassEffects === true,
			isNativeCreateFabHidden: () => this.settingsService.getSettings().hideMobileNativeCreateFab === true,
			toggleSidebar: () => this.toggleSidebar(),
			openComposer: button => this.openComposer(button),
		});
		this.mobileNavbarCompactController.start();
		this.register(() => this.clearTimeBuoyPickerEventListeners());
		this.presentationVisibilityReady = true;
		this.register(this.containerEl.onWindowMigrated(() => {
			this.startLayoutObserver();
			this.mobileNavbarCompactController?.requestSync();
			if (this.cardFlowEl && this.cardFolding?.isEnabled()) {
				this.cardFolding.bind(this.cardFlowEl);
				for (const { memo, card } of this.getMountedCardFlowMemos()) this.trackCardFolding(card, memo);
			}
			const pending = this.favoriteRefresh;
			if (pending) this.queueFavoriteRefresh(pending.refreshList, pending.paths);
		}));
		this.registerDomEvent(this.containerEl.win, "orientationchange", () => this.closeTimeBuoyPicker(false));
		this.registerMobileBackHandler();
		this.startLayoutObserver();
		this.ensureLibraryIndexesRequested();
		this.registerConfirmedDailyFileEvents();
		this.registerEvent(this.app.workspace.on("layout-change", () => {
			if (this.trashViewClosed) return;
			this.startLayoutObserver();
			this.syncPresentationVisibility();
			this.syncLayoutMeasurements();
		}));
		this.registerEvent(this.app.workspace.on("css-change", () => this.cardFolding?.remeasure()));
		this.startDateChangeWatcher();
	}

	private isMobileNavbarSyncTarget(): boolean {
		return this.app.workspace.getActiveViewOfType(KnomoView) === this
			|| (Platform.isMobile && this.containerEl.isShown());
	}

	private registerWindowFocusEvent(win = this.containerEl.win): () => void {
		const focus = () => {
			this.syncPresentationVisibility();
			if (this.trashViewClosed || this.isPresentationHidden()) return;
			if (this.layoutWindow === win) this.syncLayoutMeasurements();
			this.handleLocalDateChange();
			this.recoverMobileViewFocus();
		};
		win.addEventListener("focus", focus);
		return () => win.removeEventListener("focus", focus);
	}

	async onClose(): Promise<void> {
		this.cancelFavoriteRequest();
		this.favoriteRefresh?.win.cancelAnimationFrame(this.favoriteRefresh.frame);
		this.favoriteRefresh = undefined;
		this.desktopFavoriteSelection = undefined;
		this.shareCardModal?.close(); this.shareCardModal = null;
		if (this.rootEl) releaseNavigationFocus(this.rootEl);
		if (this.relationQueryRefreshTimer !== null) this.containerEl.win.clearTimeout(this.relationQueryRefreshTimer);
		if (this.relationStatsRefreshTimer !== null) this.containerEl.win.clearTimeout(this.relationStatsRefreshTimer);
		this.relationQueryRefreshTimer = null; this.relationStatsRefreshTimer = null;
		this.relationsPage?.dispose(); this.relationsPage = null;
		this.relationCards?.dispose(); this.relationCards = null;
		this.memoMarkdownRenderer.clear("relations");
		this.clearLoadingIndicators();
		this.cancelCatalogDesktopQuery();
		this.removeMobileSearchPage();
		this.hasConfirmedMemoPresentation = false;
		this.confirmedDailyMemos?.clear();
		this.confirmedTodayTimeBuoys = [];
		this.deletePublication = undefined;
		this.deleteListResult = undefined;
		this.confirmedDeleteGeneration = undefined;
		this.externallyInvalidatedDailyRevisions?.clear();
		this.confirmedDailyFileChecks?.clear();
		this.clearDailyReadingCapture();
		this.readonlyMemoPresentation = undefined;
		this.beaconPlaceholder = undefined;
		this.syncBeaconMotion(undefined);
		this.randomReunionContinuation = undefined;
		this.mobileViewFocusRecovery?.cancel();
		this.closeDesktopFavoriteSort?.();
		this.mobileMenuController?.close();
		this.cancelCatalogDesktopCount();
		this.flushLocalDraft();
		this.localDraftStore?.close();
		this.trashViewClosed = true;
		this.presentationVisibilityReady = false;
		this.pendingViewRefresh = undefined;
		this.pendingReferenceRefresh = undefined;
		this.pendingAttachmentRefresh = undefined;
		this.attachmentPathsAwaitingMetadata = undefined;
		this.pendingAttachmentMetadataRefresh = undefined;
		this.disposeTagIndexWarmup();
		this.libraryIndexRun += 1;
		this.libraryIndexPending = false;
		this.settleQuickCommandReady?.(false);
		this.cancelPendingQuickCommand();
		this.suspendedCreate = null;
		this.draftContent = "";
		this.draftImageLinks = [];
		this.editingMemo = null;
		this.quoteReferenceText = null;
		this.quoteMarkdownText = null;
		this.recentPreferenceUnsubscribe?.();
		this.recentPreferenceUnsubscribe = null;
		this.containerEl.removeClass("knomo-reduce-glass");
		this.trashMemoController.dispose();
		this.randomReunionController.dispose();
		this.shuffleDayController.dispose();
		this.randomDayController.dispose();
		this.randomDayReturnContext = null;
		this.historyBrowsePositions = {};
		if (this.trashCountRefreshTimer !== null) {
			this.containerEl.win.clearTimeout(this.trashCountRefreshTimer);
			this.trashCountRefreshTimer = null;
		}
		this.mobileNavbarCompactController?.stop();
		this.mobileNavbarCompactController = null;
		this.nativeEnvironmentCleanup?.();
		this.nativeEnvironmentCleanup = null;
		this.navigatorBridge?.onNavigationStateChanged?.();
		this.tagSuggest?.close();
		this.tagSuggest = null;
		this.wikiLinkSuggest?.destroy();
		this.wikiLinkSuggest = null;
		if (this.renderScope !== null) {
			this.removeChild(this.renderScope);
			this.renderScope = null;
		}
		this.closeTimeBuoyPicker(false);
		this.clearSearchDebounce();
		this.stopRecordStatsPreparation();
		this.recordStatsService.invalidate();
		this.timeBuoyViewController.clear();
		this.resetTimeBuoyCardFlow();
		this.clearMobileCardBatchContinuation();
		this.cardFlowCoordinator.setPendingScrollRestore(null);
		this.clearMobileGlassSurfaces();
		this.mobileComposerController.dispose();
		this.cardImageLoadQueue.dispose();
		this.cardImageCache.clear();
		this.memoCardPreviewCache.clear();
		this.imageResourceCache.clear();
		this.nativeImagePickerController.dispose();
		this.clearMobileImagePickerFocusGuard();
		this.clearSuppressNextOpenPopupDismissClick();
		this.containerEl.doc.body.removeClass("knomo-mobile-search-active");
		if (this.rootEl !== null) {
			this.resetMobileTopOffsets(this.rootEl);
		}
		this.removeMobileHeaderTitle();
		this.removeMobileHeaderActions();
		this.stopDateChangeWatcher();
		this.stopLayoutObserver();
		this.cardFlowCoordinator.removeSentinel();
		this.renderGeneration += 1;
		this.mobileSearchRenderGeneration += 1;
		this.cardFolding?.dispose();
		this.cardFolding = undefined;
		this.memoMarkdownRenderer.clear();
		this.memoMarkdownRenderer.clear("mobile-search");
		this.contentEl.removeClass("knomo-view-host");
	}

	async refreshReferences(changedPaths?: readonly string[]): Promise<void> {
		// 纯 metadata 更新只重排已挂载的宿主渲染；Daily 变化由原增量链路处理。
		if (this.trashViewClosed) return;
		this.pendingReferenceRefresh = mergeDeferredRefreshPaths(this.pendingReferenceRefresh, changedPaths ?? null);
		await this.flushPresentationRefresh();
	}

	private renderRefreshedReferences(changedPaths?: readonly string[]): void {
		for (const [container, surface, generation] of [
			[this.cardFlowEl, "card-flow", this.renderGeneration],
			[this.mobileSearchResultsEl, "mobile-search", this.mobileSearchRenderGeneration],
			[this.relationsPage?.el ?? null, "relations", this.relationsPage?.generation ?? 0],
		] as const) {
			const cards = Array.from(container?.querySelectorAll<HTMLElement>(".knomo-card[data-memo-id]") ?? []);
			if (cards.length === 0) continue;
			const pendingIds = new Set(cards.map(card => card.getAttribute("data-memo-id")!));
			const memosById = new Map<string, MemoRecord>();
			const collect = (memos: readonly MemoRecord[]) => {
				for (const memo of memos) {
					const id = memo.id;
					if (pendingIds.delete(id)) memosById.set(id, memo);
					if (pendingIds.size === 0) break;
				}
			};
			// 查找表只用于本次已挂载卡片，保持原有来源优先级并按需读取各面板快照。
			if (surface === "mobile-search") collect(this.mobileSearchController.getDisplayedMemos());
			else if (surface === "relations") collect(this.relationsPage?.getMemos() ?? []);
			else {
				collect(this.memos);
				const beacon = this.beaconService?.getSnapshot().memo;
				if (pendingIds.size && beacon) collect([beacon]);
				if (pendingIds.size) collect(this.catalogTodayTimeBuoys?.today.map(item => item.memo) ?? []);
				if (pendingIds.size) collect(this.randomReunionController.getSnapshot().memos ?? []);
				if (pendingIds.size) collect(this.shuffleDayController.getSnapshot().memos);
				if (pendingIds.size) collect(this.randomDayController?.getSnapshot().memos ?? []);
				if (pendingIds.size) collect(this.timeBuoyViewController.getMemos());
				if (pendingIds.size) collect(this.trashMemoController.getSnapshot().trashMemos ?? []);
			}
			for (const card of cards) {
				const memo = memosById.get(card.getAttribute("data-memo-id")!);
				if (!memo) continue;
				const content = card.querySelector<HTMLElement>(".knomo-card-content");
				if (content) {
					// 渲染器在离屏完成后原子替换正文，等待期间保留已有内容。
					this.memoMarkdownRenderer.queueMemoMarkdown(memo, content, generation, "normal", this.getMemoCardPreview(memo).text, surface, changedPaths);
				}
				const meta = card.querySelector<HTMLElement>(".knomo-source-reference-content");
				const reference = getMemoSourceReferenceMeta(memo);
				if (meta && reference.type !== "none") this.memoMarkdownRenderer.queueSourceReferenceMarkdown(
					meta, reference.text, reference.sourcePath, generation, surface, changedPaths,
				);
			}
		}
	}

	handleConfirmedDailyMemoChange(presentation: ConfirmedDailyMemoPresentation, deleted = false): void {
		if (this.trashViewClosed) return;
		const { sourcePath, sourceRevision, beforeSourceRevision } = presentation.change;
		if (deleted) {
			const deletion = this.getDeletePublication(presentation.change);
			if (!deletion || !this.isDeleteSourceCurrent(deletion)) return;
			const confirmedRevision = this.confirmedDailyMemos?.getRevision(sourcePath);
			if (confirmedRevision !== undefined && confirmedRevision !== sourceRevision && confirmedRevision !== beforeSourceRevision) return;
			const check = this.confirmedDailyFileChecks?.get(sourcePath);
			if (check && check !== deletion.heldCheck) {
				// 只有本次删除的文件复核可以交还旧卡，不能消费后来到达的同路径复核。
				deletion.confirmation = presentation;
				return;
			}
		} else if (this.deletePublication?.path === sourcePath && this.deletePublication.revision === beforeSourceRevision
			&& sourceRevision !== beforeSourceRevision) {
			// 本机紧接删除提交的变化也拥有较新的正文证据。
			this.deletePublication.superseded = true;
		}
		this.dailyFileValidationGeneration = (this.dailyFileValidationGeneration ?? 0) + 1;
		this.deleteListResult = undefined;
		this.confirmedDeleteGeneration = deleted ? this.dailyFileValidationGeneration : undefined;
		this.confirmedDailyFileChecks?.delete(presentation.change.sourcePath);
		this.externallyInvalidatedDailyRevisions?.delete(presentation.change.sourcePath);
		this.relationsPage?.applyChange(presentation.change, presentation.observations);
		const continuation = this.getRandomReunionContinuation();
		continuation.pendingPaths.delete(presentation.change.sourcePath);
		const previousPresentation = this.captureMemoChangePresentation();
		this.confirmedDailyMemos ??= new ConfirmedMemoPresentation();
		const capabilities = createCatalogCapabilities(this.catalogCoverage ?? { kind: "partial", coveredFromDate: null,
			pendingFileCount: 0, coveredFileCount: 0, totalFileCount: 0 });
		const readonly = this.getReadonlyMemoPresentation();
		const cached = this.getCachedMemos();
		if (readonly) cached.push(...Array.from(readonly.cards.values(), item => item.memo));
		const updateExistingOnly = presentation.change.updateExistingOnly === true;
		if (updateExistingOnly) cached.push(...(this.renderedCardMemos?.values() ?? []));
		if (updateExistingOnly) cached.push(...(this.mobileSearchController?.getRevokedMemos?.() ?? []), ...(this.favoriteWindow?.memos ?? []));
		const target = presentation.change.changed;
		const observation = target ? presentation.observations.find(item => sameBeaconHandle(item, target)) : undefined;
		const windowMemos = [...this.memos, ...Array.from(readonly?.cards.values() ?? []).filter(item => item.inWindow).map(item => item.memo),
			...(readonly?.windowMemos?.values() ?? [])];
		if (readonly?.windowMemos) cached.push(...readonly.windowMemos.values());
		const windowIds = new Set(windowMemos.map(memo => memo.id));
		const outsideBeacon = target !== null && observation !== undefined && presentation.change.inserted === null
			&& this.beaconService?.isBoundObservation(observation, presentation.blockAnchors)
			&& this.isDefaultListState() && !presentation.change.replacements.some(item =>
				item.after && sameBeaconHandle(item.after, target) && windowIds.has(observationHandleKey(item.before)));
		const preservePagination = outsideBeacon || updateExistingOnly;
		const { changes, changed } = this.confirmedDailyMemos.apply(presentation, cached, capabilities, !outsideBeacon && !updateExistingOnly,
			deleted || this.isDefaultListState() ? windowIds : undefined, preservePagination);
		// 保存自身的文件通知可能先撤权；只有提交明确映射的旧卡才由本次确认接续。
		const resumed: MemoRecord[] = [];
		for (const { before } of presentation.change.replacements) {
			const key = observationHandleKey(before);
			const previous = readonly?.cards.get(key);
			const wasInWindow = readonly?.windowMemos?.delete(key) || previous?.inWindow;
			readonly?.cards.delete(key);
			const current = changes.get(key);
			// 顶部补读的灯标/浮标也会撤权，但恢复时不能扩充普通查询窗口。
			if (current && wasInWindow) resumed.push(current);
		}
		if (readonly?.cards.size === 0 && !readonly.windowMemos?.size) this.readonlyMemoPresentation = undefined;
		if (resumed.length > 0 && !preservePagination) this.catalogDesktopTotalCount = null;
		this.randomReunionController.cancelPending();
		this.shuffleDayController.cancelPending();
		// 保存视图在面板退场前准备卡片，其它正在输入的移动视图继续保留延后渲染。
		this.presentingConfirmedSave = this.isSaving;
		try { this.applyCachedMemoChanges(changes, updateExistingOnly ? changed : [...resumed, ...changed], true, previousPresentation,
			presentation.change.inserted !== null, false, false, preservePagination, updateExistingOnly ? resumed : undefined); }
		finally { this.presentingConfirmedSave = false; }
		const proof = captureRandomReunionFileProof(presentation, this.randomReunionController.getSnapshot().memos ?? []);
		if (proof) continuation.files.set(presentation.change.sourcePath, proof);
		else continuation.files.delete(presentation.change.sourcePath);
	}

	private randomReunionContinuation: {
		batchId: number; files: Map<string, RandomReunionFileProof>; pendingPaths: Set<string>;
	} | undefined;
	private randomReunionRefreshRun = 0;

	private getRandomReunionContinuation() {
		const batchId = this.randomReunionController.getSnapshot().batchId;
		if (!this.randomReunionContinuation || this.randomReunionContinuation.batchId !== batchId) {
			this.randomReunionContinuation = { batchId, files: new Map(), pendingPaths: new Set() };
		}
		return this.randomReunionContinuation;
	}

	private isRandomReunionMemoPending(memo: MemoRecord): boolean {
		if (!this.randomReunionContinuation?.pendingPaths.size) return false;
		return this.activeNav === "random" && !this.randomDayOpen
			&& (this.randomReunionContinuation?.batchId === this.randomReunionController.getSnapshot().batchId)
			&& (this.randomReunionContinuation?.pendingPaths.has(memo.dailyRef.path) ?? false);
	}

	private suspendRandomReunionSource(path: string): void {
		const state = this.getRandomReunionContinuation();
		state.pendingPaths.add(path);
		if (this.activeNav !== "random" || this.randomDayOpen) return;
		for (const card of Array.from(this.cardFlowEl?.querySelectorAll<HTMLElement>(".knomo-card[data-memo-id]") ?? [])) {
			const memo = this.renderedCardMemos.get(card.getAttribute("data-memo-render-key") ?? "");
			if (memo?.dailyRef.path !== path) continue;
			makeReadonlyMemoCard(card);
			this.cardFolding?.releaseCard(card);
			this.memoMarkdownRenderer.releaseCard(card, "card-flow");
			this.relationCards?.release(card);
			this.removeCardImageTargets(card);
		}
	}

	private externallyInvalidatedDailyRevisions: Map<string, ExternalDailyRevision> | undefined;
	private confirmedDailyFileChecks: Map<string, DailyFileCheck> | undefined;
	private dailyReadingBodies = new DailyBodyReadingContinuity();
	private dailyReadingCapture: { win: Window; timer: number } | undefined;
	private dailyFileValidationGeneration = 0;
	private cardFlowScrollRevision = 0;
	private preservingReadonlyMemoPresentation = false;
	private readonlyMemoPresentation: {
		scope: string; cards: Map<string, { memo: MemoRecord; card: HTMLElement; inWindow?: boolean }>;
		windowMemos?: Map<string, MemoRecord>;
	} | undefined;

	private clearDailyReadingCapture(): void {
		const scheduled = this.dailyReadingCapture;
		if (scheduled) scheduled.win.clearTimeout(scheduled.timer);
		this.dailyReadingCapture = undefined;
		this.dailyReadingBodies?.clear();
		if (this.sourceFeedbackTimer) this.sourceFeedbackTimer.win.clearTimeout(this.sourceFeedbackTimer.id);
		this.sourceFeedbackTimer = undefined;
	}

	private scheduleDailyReadingCapture(): void {
		if (!this.presentationVisibilityReady || this.isPresentationHidden() || this.trashViewClosed || this.dailyReadingCapture
			|| this.confirmedDailyFileChecks?.size || this.externallyInvalidatedDailyRevisions?.size || this.relationsPage?.isOpen) return;
		const mobile = this.mobileSearchController?.isOpen === true;
		const root = mobile ? this.mobileSearchResultsEl : this.cardFlowEl;
		if (!root?.isConnected) return;
		const win = root.win;
		const current = () => !this.trashViewClosed && !this.isPresentationHidden() && !this.relationsPage?.isOpen && root.isConnected
			&& (mobile ? this.mobileSearchResultsEl === root && this.mobileSearchController?.isOpen : this.cardFlowEl === root) === true;
		const timer = win.setTimeout(() => {
			this.dailyReadingCapture = undefined;
			if (!current() || this.confirmedDailyFileChecks?.size || this.externallyInvalidatedDailyRevisions?.size) return;
			const bounds = root.getBoundingClientRect();
			if (bounds.bottom <= bounds.top) return;
			const memos: MemoRecord[] = [];
			const collect = (card: HTMLElement, memo: MemoRecord | undefined) => {
				if (!memo?.catalog) return;
				const position = card.getBoundingClientRect();
				if (position.bottom > bounds.top && position.top < bounds.bottom) memos.push(memo);
			};
			if (mobile) this.mobileSearchController.forEachRenderedCard(collect);
			else for (const card of Array.from(root.querySelectorAll<HTMLElement>(".knomo-card[data-memo-id]"))) {
				collect(card, this.renderedCardMemos.get(card.getAttribute("data-memo-render-key") ?? ""));
			}
			const getFile = (path: string) => {
				const file = this.app.vault.getAbstractFileByPath(path);
				return isVaultFile(file) ? file : null;
			};
			const generation = this.dailyFileValidationGeneration;
			void this.dailyReadingBodies.capture(memos, getFile, file => this.app.vault.read(file),
				() => current() && generation === this.dailyFileValidationGeneration).catch(error => {
				if (current()) logContinuationFailure("view", "reading-proof", error);
			});
		}, 100);
		this.dailyReadingCapture = { win, timer };
	}

	private getReadonlyMemoPresentation() {
		if (this.readonlyMemoPresentation && this.readonlyMemoPresentation.scope !== this.getCardFlowViewStateKey()) {
			this.readonlyMemoPresentation = undefined;
		}
		return this.readonlyMemoPresentation;
	}

	private retainReadonlyMemoPresentation<T extends CardFlowPresentation>(presentation: T): T | Extract<CardFlowPresentation, { type: "items" }> {
		const readonly = this.getReadonlyMemoPresentation();
		const windowMemos = readonly?.windowMemos && this.getAcceptedDefaultHistoryWindow() ? readonly.windowMemos : undefined;
		if (!readonly?.cards.size && !windowMemos?.size) return this.applyBeaconPresentation(presentation);
		// 旧卡只参与当前范围的显示；查询窗口与操作查找仍使用已经撤权的实时集合。
		const memos = mergeCatalogMemoPages([...(windowMemos?.values() ?? []), ...Array.from(readonly?.cards.values() ?? [], item => item.memo),
			...(presentation.type === "items" ? presentation.memos : [])]);
		const headers = [...presentation.headers ?? []];
		if (presentation.type === "empty" && this.cardFlowError) {
			headers.push({ type: "summary", text: `${presentation.title} ${presentation.description}`, feedback: true });
		}
		return this.applyBeaconPresentation({ type: "items", mode: "memo", headers,
			loading: presentation.loading,
			memos: this.shouldShowTodayTimeBuoys()
				? mergeTodayTimeBuoyFeed(memos, this.getPausedTodayTimeBuoys() ?? buildTimeBuoyTabItems(memos, "today", formatTimeBuoyDate(new Date()))) : memos });
	}

	private beaconPresentation: BeaconSnapshot | undefined;
	private beaconPlaceholder: { memo: MemoRecord; card: HTMLElement; selection: number; scope: string } | undefined;
	private beaconMotion: { card: HTMLElement; win: Window; observer: IntersectionObserver } | undefined;

	private syncBeaconMotion(card: HTMLElement | undefined): void {
		const win = this.containerEl.win as WindowWithIntersectionObserver;
		const current = this.beaconMotion;
		if (current && current.card === card && current.win === win) return;
		current?.observer.disconnect();
		current?.card.removeAttribute("data-knomo-beacon-in-view");
		this.beaconMotion = undefined;
		const Observer = win.IntersectionObserver;
		if (!card || !Observer || this.isPresentationHidden() || card.hasAttribute("inert")) return;
		// 每个视图只观察当前灯标，滚出卡片流或离开宿主视口时停止扫光。
		const observer = new Observer(entries => {
			if (this.beaconMotion?.observer !== observer) return;
			if (!card.isConnected || card.hasAttribute("inert")) {
				this.syncBeaconMotion(undefined);
				return;
			}
			const entry = entries[entries.length - 1];
			card.toggleAttribute("data-knomo-beacon-in-view", !!entry?.isIntersecting && entry.intersectionRatio > 0);
		}, { threshold: Number.EPSILON });
		this.beaconMotion = { card, win, observer };
		observer.observe(card);
	}

	private handleBeaconChanged(): void {
		if (this.trashViewClosed || !this.cardFlowEl) return;
		const top = this.cardFlowEl.querySelector<HTMLElement>("[data-beacon-top]");
		const key = top?.getAttr("data-memo-render-key");
		const previous = key ? this.renderedCardMemos.get(key) : undefined;
		if (top && (!previous || !this.isCurrentBeacon(previous))) {
			this.syncBeaconMotion(undefined);
			const snapshot = this.beaconService?.getSnapshot();
			const sameSelectionWaiting = previous !== undefined && snapshot !== undefined
				&& snapshot.selection === this.beaconPresentation?.selection
				&& (snapshot.state === "locating" || snapshot.state === "ready");
			if (sameSelectionWaiting) {
				// 同一灯标因同源文件改动重定位时，沿用只读可见快照，避免双栏编辑导致置顶卡整卡白屏闪烁。
				const readonlyCard = this.keepReadonlyCard(top);
				if (!this.beaconPlaceholder) {
					this.beaconPlaceholder = { memo: previous, card: readonlyCard, selection: snapshot.selection,
						scope: this.getCardFlowViewStateKey() };
				}
			} else {
				// 切换、移出或确认失效且可能延迟重绘时，隐藏失效正文并撤权，保留原高度与键盘布局。
				top.setAttr("data-beacon-placeholder", "");
				top.setAttr("aria-hidden", "true");
				top.setAttr("inert", "");
				if (top.querySelector("[data-knomo-fold-control]")) {
					// 移动端可能延迟重绘，撤权时先冻结原卡高度，避免隐形全文撑开列表。
					this.keepReadonlyCard(top);
				} else {
					this.cardFolding?.releaseCard(top);
				}
			}
		}
		this.renderCardFlow();
		this.syncOpenCardBeaconActions();
	}

	private applyBeaconPresentation<T extends CardFlowPresentation>(presentation: T): T | Extract<CardFlowPresentation, { type: "items" }> {
		this.beaconPresentation = undefined;
		if (!this.beaconService || !this.isDefaultListState()) { this.beaconPlaceholder = undefined; return presentation; }
		const snapshot = this.beaconService.getSnapshot();
		if (snapshot.state === "unset") { this.beaconPlaceholder = undefined; return presentation; }
		const result = buildBeaconPresentation(snapshot, presentation.type === "items" ? presentation.memos : []);
		this.beaconPresentation = result.snapshot;
		const placeholder = this.beaconPlaceholder;
		if (placeholder && result.snapshot.state === "locating" && placeholder.selection === snapshot.selection
			&& placeholder.scope === this.getCardFlowViewStateKey()) {
			// 同源重定位期间保留只读可见快照，不进入查询或操作集合。
			result.memos = [placeholder.memo, ...result.memos.filter(memo => memo.id !== placeholder.memo.id)];
		} else this.beaconPlaceholder = undefined;
		if (presentation.type === "empty" && result.memos.length === 0 && !this.getBeaconRecovery()) return presentation;
		const headers = [...(presentation.headers ?? [])];
		if (presentation.type === "empty" && this.cardFlowError) headers.push({ type: "summary", text: `${presentation.title} ${presentation.description}`, feedback: true });
		return { type: "items", mode: "memo", headers, memos: result.memos, loading: presentation.loading };
	}

	private getBeaconRecovery(): BeaconSnapshot | undefined {
		const snapshot = this.beaconPresentation;
		return snapshot?.state === "unavailable" && snapshot.reason !== "unreadable" ? snapshot : undefined;
	}

	private isCurrentBeacon(memo: MemoRecord): boolean {
		return !!memo.catalog && this.beaconService?.isSelectedHandle(memo.catalog.observationHandle) === true;
	}

	private isTopBeacon(memo: MemoRecord): boolean {
		return (this.beaconPlaceholder?.memo.id === memo.id
			|| this.beaconPresentation?.state === "ready" && this.isCurrentBeacon(memo)) && this.isDefaultListState();
	}

	private registerConfirmedDailyFileEvents(): void {
		this.registerEvent(this.app.vault.on("modify", file => {
			if (file instanceof TFile && this.anchorWrites?.deferAnchorModify(file, this, confirmed => {
				if (!confirmed) void this.checkConfirmedDailyFile(file.path);
			})) return;
			return this.checkConfirmedDailyFile(file.path, true, file);
		}));
		this.registerEvent(this.app.vault.on("delete", file => this.checkConfirmedDailyFile(file.path, true, undefined, true)));
		this.registerEvent(this.app.vault.on("create", file => this.checkConfirmedDailyFile(file.path)));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => Promise.all([
			this.checkConfirmedDailyFile(oldPath), this.checkConfirmedDailyFile(file.path),
		]).then(() => undefined)));
	}

	private checkConfirmedDailyFile(path: string, refreshOnSuccess = true, modifiedFile?: TAbstractFile, deleted = false): Promise<void> {
		if (this.trashViewClosed) return Promise.resolve();
		const continuation = this.getRandomReunionContinuation();
		let proof = continuation.files.get(path);
		const deletionAtStart = this.deletePublication;
		const previousCheck = this.confirmedDailyFileChecks?.get(path);
		const pendingRevision = this.confirmedDailyMemos?.getRevision(path) ?? this.externallyInvalidatedDailyRevisions?.get(path)?.revision;
		const acceptedWindow = this.getAcceptedDefaultHistoryWindow();
		const windowMemo = acceptedWindow && (this.memos.find(memo => memo.dailyRef.path === path)
			?? acceptedWindow.todayPage?.items.find(item => item.memo.dailyRef.path === path)?.memo);
		const windowRevision = windowMemo?.catalog?.observationHandle.sourceRevision;
		const revision = pendingRevision === undefined ? proof?.sourceRevision ?? this.dailyReadingBodies?.getRevision(path)
			?? (deletionAtStart?.path === path ? deletionAtStart.revision : undefined)
			?? previousCheck?.revision ?? windowRevision : pendingRevision;
		if (revision === undefined) {
			const paths = new Set([...(this.confirmedDailyMemos?.getChanges() ?? []).map(change => change.sourcePath),
				...(this.externallyInvalidatedDailyRevisions?.keys() ?? []), ...continuation.files.keys()]);
			return Promise.all([...paths].filter(sourcePath => sourcePath.startsWith(path + "/"))
				.map(sourcePath => this.checkConfirmedDailyFile(sourcePath, refreshOnSuccess, undefined, deleted))).then(() => undefined);
		}
		// 事件到达时即占住代次，较早的磁盘读取无权发布或清理后来的复核。
		const check: DailyFileCheck = { state: previousCheck && previousCheck.state !== "checking" ? "retrying" : "checking", revision,
			modifiedFile: modifiedFile instanceof TFile ? modifiedFile : previousCheck?.modifiedFile };
		(this.confirmedDailyFileChecks ??= new Map()).set(path, check);
		this.dailyFileValidationGeneration = (this.dailyFileValidationGeneration ?? 0) + 1;
		const file = this.app.vault.getAbstractFileByPath(path);
		return (async () => {
			const content = file instanceof TFile ? await this.app.vault.read(file) : null;
			const current = content === null ? null : await sha256Bytes(new TextEncoder().encode(content));
			if (this.trashViewClosed || this.confirmedDailyFileChecks?.get(path) !== check) return;
			const deletion = this.deletePublication;
			if (deletion?.path === path) {
				const matches = file === deletion.file && this.app.vault.getAbstractFileByPath(path) === file && current === deletion.revision;
				if (!matches) deletion.superseded = true;
				else if (!deletion.superseded && (modifiedFile === file || deletion.confirmation)
					&& this.confirmedDailyMemos?.getRevision(path) !== current) {
					// 已读到本次删除预期的字节。保持旧句柄撤权，由正文确认直接交接原卡。
					deletion.heldCheck = check;
					const confirmation = deletion.confirmation;
					deletion.confirmation = undefined;
					if (confirmation) {
						try { this.handleConfirmedDailyMemoChange(confirmation, true); }
						catch (error) { this.reportViewRefreshFailure(error, "confirmed-render"); }
					}
					return;
				}
			}
			if (current !== revision) {
				const beforeBody = await this.dailyReadingBodies?.noteRevision(path, file instanceof TFile ? file : null, content, current,
					() => !this.trashViewClosed && this.confirmedDailyFileChecks?.get(path) === check);
				if (this.trashViewClosed || this.confirmedDailyFileChecks?.get(path) !== check) return;
				if (!proof && beforeBody && continuation === this.getRandomReunionContinuation()) {
					const members = (this.randomReunionController.getSnapshot().memos ?? []).filter(memo => memo.dailyRef.path === path);
					const first = members[0]?.catalog?.observation;
					if (first && members.every(memo => memo.catalog?.observation.sourceRevision === beforeBody.revision)) {
						proof = { sourcePath: path, sourceRevision: beforeBody.revision, logicalDate: first.logicalDate, body: beforeBody,
							members: new Map(members.map(memo => [memo.id, memo.catalog!.observation])) };
						continuation.files.set(path, proof);
					}
				}
				if (proof && continuation === this.getRandomReunionContinuation()) this.suspendRandomReunionSource(path);
				const homeFile = current !== null && file === check.modifiedFile && this.app.vault.getAbstractFileByPath(path) === file
					? check.modifiedFile : deleted && file === null ? null : undefined;
				(this.externallyInvalidatedDailyRevisions ??= new Map()).set(path, { revision: current, homeFile });
				const flow = this.cardFlowEl;
				const retainedFeature = this.activeNav === "shuffleDay" || this.randomDayOpen || this.activeNav === "time-buoy";
				if (retainedFeature) for (const card of Array.from(flow?.querySelectorAll<HTMLElement>(".knomo-card[data-memo-id]") ?? [])) {
					const memo = this.renderedCardMemos.get(card.getAttribute("data-memo-render-key") ?? "");
					if (memo?.dailyRef.path === path && this.isDailyMemoRevoked(memo)) this.keepReadonlyCard(card);
				}
				const mounted = ["all", "things", "review"].includes(this.activeNav) ? Array.from(flow?.querySelectorAll<HTMLElement>(".knomo-card") ?? []).flatMap(card => {
					const memo = this.renderedCardMemos.get(card.getAttribute("data-memo-render-key") ?? "");
					return memo?.dailyRef.path === path ? [{ card, memo }] : [];
				}) : [];
				const focus = flow ? new MemoFocusRestore(flow, mounted) : null;
				const windowMemos = this.memos.filter(memo => memo.dailyRef.path === path && memo.catalog?.observationHandle.sourceRevision !== current);
				const readonly: typeof this.readonlyMemoPresentation = mounted.length || windowMemos.length ? this.getReadonlyMemoPresentation()
					?? { scope: this.getCardFlowViewStateKey(), cards: new Map() } : undefined;
				if (readonly && windowMemos.length) {
					readonly.windowMemos ??= new Map();
					for (const memo of windowMemos) readonly.windowMemos.set(memo.id, memo);
				}
				for (const { card, memo } of mounted) {
					const inWindow = readonly?.cards.get(memo.id)?.inWindow ?? this.memos.some(member => member.id === memo.id);
					readonly?.cards.set(memo.id, { memo, card: this.keepReadonlyCard(card), inWindow });
				}
				this.confirmedDailyMemos?.remove(path);
				this.hasConfirmedMemoPresentation = this.confirmedDailyMemos?.pending ?? false;
				this.confirmedTodayTimeBuoys = this.confirmedTodayTimeBuoys.filter(item => item.memo.dailyRef.path !== path);
				const window = this.getAcceptedDefaultHistoryWindow();
				const keepWindow = window !== undefined && (windowMemos.length > 0 || mounted.length > 0
					|| window.todayPage?.items.some(item => item.memo.dailyRef.path === path) === true);
				if (keepWindow) this.pauseDefaultHistoryPagination(window);
				const preserveReadonly = mounted.length > 0 || retainedFeature || !!this.mobileSearchController?.isOpen
					|| keepWindow;
				if (readonly) this.readonlyMemoPresentation = readonly;
				this.preservingReadonlyMemoPresentation = preserveReadonly;
				const changes = new Map<string, MemoRecord | null>(this.getCachedMemos()
					.filter(memo => memo.dailyRef.path === path && memo.catalog?.observationHandle.sourceRevision !== current)
					.map(memo => [memo.id, null]));
				const random = this.randomReunionController.getSnapshot();
				try {
					this.applyCachedMemoChanges(changes, [], false, undefined, false, preserveReadonly, true);
					if (!proof && random.memos && continuation.batchId === random.batchId) {
						this.randomReunionController.reconcileMemos(random.memos.filter(memo => !changes.has(memo.id)), random.memos);
					}
				} finally { this.preservingReadonlyMemoPresentation = false; }
				focus?.restore([]); focus?.dispose();
				if (keepWindow) this.renderHistoryLoadMore();
				this.scheduleSourceRefreshFeedback();
			}
			this.confirmedDailyFileChecks.delete(path);
			this.clearRecoveredDailySourceFeedback();
			// Catalog 通知可能先于磁盘复核完成；完成后仍需主动完成本页交接。
			if (refreshOnSuccess && this.presentationVisibilityReady) {
				void this.refresh().catch(error => this.reportViewRefreshFailure(error, "source-validation"));
			}
		})().catch(error => {
			if (this.trashViewClosed || this.confirmedDailyFileChecks?.get(path) !== check) return;
			check.state = "failed";
			this.reportDailySourceFailure(error);
		});
	}

	async handleCatalogFileCommitted(path: string, revision: string | null): Promise<void> {
		const source = this.externallyInvalidatedDailyRevisions?.get(path);
		if (source?.revision === revision) await this.refreshDefaultFeedFile(path, source);
	}

	private async refreshDefaultFeedFile(path: string, source: ExternalDailyRevision): Promise<void> {
		if (source.handoff) return source.handoff;
		const file = source.homeFile, revision = source.revision, window = this.getAcceptedDefaultHistoryWindow();
		if (file === undefined || !window) return;
		const visibility = this.presentationVisibilityRevision, search = this.viewStateController.search.version;
		const scope = this.getCardFlowViewStateKey();
		const current = () => !this.trashViewClosed && !this.isPresentationHidden() && !this.randomDayOpen
			&& visibility === this.presentationVisibilityRevision && search === this.viewStateController.search.version
			&& scope === this.getCardFlowViewStateKey() && window === this.getAcceptedDefaultHistoryWindow()
			&& source === this.externallyInvalidatedDailyRevisions?.get(path) && !this.confirmedDailyFileChecks?.has(path)
			&& !this.anchorWrites?.isAnchorWritePending(path);
		if (!current()) return;
		const readonly = this.getReadonlyMemoPresentation();
		const oldMembers = [...(readonly?.windowMemos?.values() ?? [])].filter(memo => memo.dailyRef.path === path);
		if (!oldMembers.length) return;
		source.handoff = (async () => {
			if (file && window.olderPage && window.olderPage.boundary === undefined) return;
			const partition = await this.catalogReadService.readDefaultFeedFile(path, revision, {
				olderPageBoundary: window.olderPage?.boundary,
				containsPath: candidate => this.hasHomeWindowSource(window, candidate),
			});
			if (!partition || !current() || file !== this.app.vault.getAbstractFileByPath(path)) return;
			const { memos } = partition;
			const todayPage = window.todayPage?.hasMore ? window.todayPage : undefined;
			const buoyDate = todayPage?.date;
			// 置顶分页有自己的边界。该文件可能影响它时，由现有分页重查接纳。
			if (memos.length && buoyDate === formatTimeBuoyDate(new Date()) && (
				todayPage?.items.some(item => item.memo.dailyRef.path === path)
				|| [...oldMembers, ...memos].some(memo => memo.catalog?.timeBuoyDates.includes(buoyDate)))) return;
			const mtime = file?.stat.mtime, size = file?.stat.size;
			let diskRevision: string | null;
			try {
				if (!file && await this.app.vault.adapter.exists(path)) return;
				diskRevision = file && await sha256Bytes(new TextEncoder().encode(await this.app.vault.read(file)));
			}
			catch (error) {
				if (current()) {
					(this.confirmedDailyFileChecks ??= new Map()).set(path, { state: "failed", revision, modifiedFile: file ?? undefined });
					this.reportDailySourceFailure(error);
				}
				return;
			}
			if (!current() || !partition.isCurrent() || file !== this.app.vault.getAbstractFileByPath(path)) return;
			if (diskRevision !== revision || file?.stat.mtime !== mtime || file?.stat.size !== size) {
				if (file) void this.checkConfirmedDailyFile(path, true, file);
				return;
			}
			const added = memos.length - oldMembers.length;
			const visibleCount = this.memos.length + (readonly?.windowMemos?.size ?? 0) + added;
			// 有后续页时，只允许填补已确认的空位。已读到底的窗口则随新增一起扩展。
			if (window.olderPage && added > 0 && visibleCount > window.memoCount) return;
			if (!window.olderPage) window.memoCount = Math.max(window.memoCount, visibleCount);
			this.pauseDefaultHistoryPagination(window);
			this.catalogTodayRequest?.abort();
			this.catalogDesktopTotalCount = null;
			this.memos = [...this.memos.filter(memo => memo.dailyRef.path !== path), ...memos]
				.sort((left, right) => compareCatalogObservations(left.catalog!.observation, right.catalog!.observation));
			this.filteredMemosCache = null;
			if (this.memos.length === 0) {
				this.catalogReadState = "history_building";
				this.catalogDefaultWaiting = true;
			}
			if (this.catalogTodayTimeBuoys) this.catalogTodayTimeBuoys = this.projectTodayTimeBuoys(this.catalogTodayTimeBuoys, memos);
			if (window.todayPage && memos.length === 0) window.todayPage.items = window.todayPage.items.filter(item => item.memo.dailyRef.path !== path);
			for (const memo of oldMembers) readonly?.windowMemos?.delete(memo.id);
			for (const [id, item] of readonly?.cards ?? []) if (item.memo.dailyRef.path === path) readonly?.cards.delete(id);
			if (readonly?.cards.size === 0 && !readonly.windowMemos?.size) this.readonlyMemoPresentation = undefined;
			// 首页已接纳此路径，保留版本约束直到普通查询核实完毕，防止其它页面的旧卡恢复操作。
			source.homeFile = undefined;
			this.clearRecoveredDailySourceFeedback();
			this.renderCardFlow();
		})().catch(error => {
			if (!current() || error instanceof CatalogQueryCancelledError || error instanceof CatalogDiscoveryInvalidatedError) return;
			if (this.syncCatalogStorageRestriction()) this.renderCardFlow();
			else this.reportViewRefreshFailure(error, "catalog-file-refresh");
		}).finally(() => { source.handoff = undefined; });
		return source.handoff;
	}

	invalidateConfirmedDailyMemos(): void {
		this.cancelCatalogDesktopQuery();
		this.catalogRefreshWindow = null;
		this.initialDefaultFeedRead = undefined;
		this.recentCatalogCheckedDate = null;
		const revokePreview = this.catalogRecentPreview;
		if (revokePreview) {
			this.memos = [];
			this.filteredMemosCache = null;
			this.hasCommittedCatalogDesktopQuery = false;
			this.catalogReadState = "history_building";
			this.catalogRecentPreview = false;
		}
		this.mobileSearchController?.cancelPendingRequest?.();
		this.catalogDesktopCountPresentation = null;
		this.hasConfirmedMemoPresentation = false;
		this.confirmedPresentationGeneration = (this.confirmedPresentationGeneration ?? 0) + 1;
		this.dailyFileValidationGeneration = (this.dailyFileValidationGeneration ?? 0) + 1;
		this.deletePublication = undefined;
		this.deleteListResult = undefined;
		this.confirmedDeleteGeneration = undefined;
		this.confirmedDailyMemos?.clear();
		this.externallyInvalidatedDailyRevisions?.clear();
		this.confirmedDailyFileChecks?.clear();
		this.clearDailyReadingCapture();
		this.confirmedTodayTimeBuoys = [];
		this.readonlyMemoPresentation = undefined;
		this.randomReunionContinuation = undefined;
		this.catalogDesktopQueryRun++;
		if (revokePreview && !this.trashViewClosed && this.cardFlowEl) this.renderCardFlow();
	}

	handleConfirmedCatalogSettled(change: DailyMemoPresentationChange): void {
		const reconcile = this.confirmedDailyMemos?.settled(change);
		if (!reconcile || this.trashViewClosed) return;
		void this.catalogReadService.getFileSourceRevision(change.sourcePath).then(async revision => {
			if (this.trashViewClosed || !reconcile(revision)) return;
			await this.presentationChangeQueue;
			const latest = this.confirmedDailyMemos?.getChanges().find(item => item.sourcePath === change.sourcePath);
			if (latest?.sourceRevision === revision) await this.handleDailyMemoPresentationChange(latest);
		}).catch(error => { if (!this.trashViewClosed) logContinuationFailure("save", "catalog-reconciliation", error); });
	}

	private async reconcileConfirmedCatalog(): Promise<void> {
		await Promise.all((this.confirmedDailyMemos?.getChanges() ?? []).map(async change => {
			const revision = await this.catalogReadService.getFileSourceRevision(change.sourcePath);
			if (this.trashViewClosed || this.confirmedDailyMemos?.getRevision(change.sourcePath) !== change.sourceRevision) return;
			if (revision === change.sourceRevision) await this.handleDailyMemoPresentationChange(change);
		})).catch(error => { if (!this.trashViewClosed) logContinuationFailure("save", "catalog-refresh", error); });
	}

	async handleDailyMemoPresentationChange(change: DailyMemoPresentationChange, catalogCommitted: Promise<void> = Promise.resolve()): Promise<void> {
		if (this.trashViewClosed) return;
		const generation = this.confirmedPresentationGeneration ?? 0;
		const deleted = change.changed === null && change.inserted === null;
		const deletion = deleted ? this.getDeletePublication(change) : undefined;
		const isCurrent = () => !this.trashViewClosed && generation === (this.confirmedPresentationGeneration ?? 0)
			&& (!deleted || this.isDeleteHandoffCurrent(change, deletion));
		if (deleted) {
			// 等待删除分区发布期间，其他已经可读的 Catalog 版本仍可交给各视图。
			try { await catalogCommitted; } catch { return; }
			if (!isCurrent()) return;
		}
		this.randomReunionController.cancelPending();
		this.shuffleDayController.cancelPending();
		const previous = this.presentationChangeQueue ?? Promise.resolve();
		const queued = previous.catch(() => undefined).then(async () => {
			// 普通保存发布前就占住展示队列；失败时不消费变化，也不授权重试正文。
			if (!deleted) { try { await catalogCommitted; } catch { return; } }
			if (deleted && !isCurrent()) return;
			this.relationsPage?.applyChange(change);
			if (!isCurrent()) return;
			if (this.confirmedDailyMemos?.isOlder(change)) { this.confirmedDailyMemos.acknowledge(change); return; }
			const revision = this.confirmedDailyMemos?.getRevision(change.sourcePath);
			if (revision !== undefined && revision !== change.sourceRevision) this.confirmedDailyMemos!.remove(change.sourcePath);
			const validation = this.dailyFileValidationGeneration;
			await this.applyDailyMemoPresentationChange(change, () => isCurrent() && (!deleted || validation === this.dailyFileValidationGeneration));
		});
		this.presentationChangeQueue = queued;
		try { await queued; }
		finally { if (this.presentationChangeQueue === queued) this.presentationChangeQueue = null; }
	}

	private getCachedMemos(): MemoRecord[] {
		return [
			...(this.relationsPage?.getMemos() ?? []),
			...this.memos,
			...(this.randomReunionController.getSnapshot().memos ?? []),
			...this.shuffleDayController.getSnapshot().memos,
			...(this.randomDayController?.getSnapshot().memos ?? []),
			...this.timeBuoyViewController.getMemos(),
			...(this.catalogTodayTimeBuoys?.today.map(item => item.memo) ?? []),
			...(this.mobileSearchController?.getDisplayedMemos() ?? []),
		];
	}

	private async applyDailyMemoPresentationChange(change: DailyMemoPresentationChange, isCurrent: () => boolean): Promise<void> {
		if (this.trashViewClosed) return;
		const feedbackRun = this.pageFeedbackRun ?? 0;
		const cached = this.getCachedMemos();
		if (change.updateExistingOnly) cached.push(...(this.favoriteWindow?.memos ?? []));
		const pending = this.confirmedDailyMemos?.getMemos().filter(memo => memo.dailyRef.path === change.sourcePath) ?? [];
		const ids = new Set(cached.map(memo => memo.id));
		const replacements = change.replacements.filter(item => ids.has(observationHandleKey(item.before)));
		const inserted = change.inserted !== null && (this.shuffleDayController.getSnapshot().selectedDate === change.logicalDate
			|| this.randomDayController?.getSnapshot().selectedDate === change.logicalDate)
			? change.inserted : null;
		const confirmedMembers = change.updateExistingOnly ? cached.filter(memo => memo.dailyRef.path === change.sourcePath
			&& memo.catalog?.observationHandle.sourceRevision === change.sourceRevision) : [];
		if (replacements.length === 0 && inserted === null && pending.length === 0 && confirmedMembers.length === 0) {
			// 此入口已等待 Catalog 提交；没有本页成员也必须结束确认交接。
			this.confirmedDailyMemos?.acknowledge(change);
			return;
		}
		const changes = new Map<string, MemoRecord | null>(replacements.map(item => [observationHandleKey(item.before), null]));
		const handles = [...new Map([...replacements.flatMap(item => item.after ? [item.after] : []),
			...(inserted ? [inserted] : []), ...[...pending, ...confirmedMembers].map(memo => memo.catalog!.observationHandle)]
			.map(handle => [observationHandleKey(handle), handle])).values()];
		let current: Awaited<ReturnType<CatalogReadService["readMemoItems"]>>;
		try {
			current = await this.catalogReadService.readMemoItems(handles);
		} catch (error) {
			if (!isCurrent() || this.confirmedDailyMemos?.isOlder(change)) return;
			// 快照失效不代表持久故障；仅移除本次变化确定已过期的原 occurrence。
			if (changes.size > 0) this.applyCachedMemoChanges(changes);
			if (!(error instanceof CatalogDiscoveryInvalidatedError) || pending.length === 0) {
				this.reportViewRefreshFailure(error, "readback", changes.size > 0 && pending.length === 0);
			}
			return;
		}
		if (!isCurrent()) return;
		if (this.confirmedDailyMemos?.isOlder(change)) { this.confirmedDailyMemos.acknowledge(change); return; }
		try {
			const byKey = new Map(current.map(item => [item.key, toCatalogMemoView(item)]));
			for (const item of replacements) {
				changes.set(observationHandleKey(item.before), item.after ? byKey.get(observationHandleKey(item.after))! : null);
			}
			if (pending.length > 0) for (const memo of cached) {
				if (memo.dailyRef.path !== change.sourcePath) continue;
				const projected = this.confirmedDailyMemos!.merge([memo], undefined, false)[0];
				changes.set(memo.id, projected ? byKey.get(projected.id) ?? projected : null);
			}
			for (const memo of pending) changes.set(memo.id, byKey.get(memo.id)!);
			for (const memo of confirmedMembers) changes.set(memo.id, byKey.get(memo.id)!);
			const upserts = pending.length > 0 ? pending.map(memo => byKey.get(memo.id)!)
				: inserted ? [byKey.get(observationHandleKey(inserted))!] : [];
			if (this.applyCachedMemoChanges(changes, upserts, pending.length > 0 || change.updateExistingOnly === true, undefined, false, false, false,
				change.updateExistingOnly || this.confirmedDailyMemos?.preservesPagination(change.sourcePath), change.updateExistingOnly ? [] : undefined)) {
				this.confirmedDailyMemos?.acknowledge(change);
				if (feedbackRun === (this.pageFeedbackRun ?? 0)) { this.pageRefreshError = null; this.syncPageFeedback(); }
			}
		} catch (error) {
			this.reportViewRefreshFailure(error, "state-apply");
		}
	}

	private captureMemoChangePresentation(): MemoChangePresentation {
		const buoy = this.activeNav === "time-buoy" ? this.timeBuoyViewController.getSnapshot() : null;
		const memos = buoy ? buoy[buoy.activeTab].map(item => item.memo)
			: mergeTodayTimeBuoyFeed(this.getFilteredMemos(), this.getTodayTimeBuoyItems());
		const beacon = this.isDefaultListState() ? this.beaconService?.getSnapshot() : undefined;
		return {
			memos: beacon ? buildBeaconPresentation(beacon, memos).memos : memos,
			timeBuoyState: buoy ? JSON.stringify([buoy.activeTab, buoy.loading, buoy.error, buoy.refreshError, buoy.complete,
				buoy[buoy.activeTab].map(item => [item.primaryTargetDate, item.targetDates])]) : "",
			error: this.cardFlowError ?? null,
			waitingForCatalog: ["all", "things", "review"].includes(this.activeNav)
				&& !this.hasCommittedCatalogDesktopQuery && !this.hasConfirmedMemoPresentation,
		};
	}

	private retainUnchangedMemoCards(changes: ReadonlyMap<string, MemoRecord | null>, previous: readonly MemoRecord[], anchorOnly: boolean): void {
		for (const card of Array.from(this.cardFlowEl?.querySelectorAll<HTMLElement>(".knomo-card[data-memo-id]") ?? [])) {
			if (card.hasAttribute("data-knomo-readonly-transition")) continue;
			const id = card.getAttribute("data-memo-id")!;
			const before = this.renderedCardMemos.get(card.getAttribute("data-memo-render-key") ?? id)
				?? previous.find(memo => memo.id === id);
			const current = changes.get(id);
			if (!before || !current || !canRetainMemoCard(before, current, anchorOnly)) continue;
			if (id !== current.id && this.activeMenuMemoId === id) this.closeCardMenu();
			rebindMemoCard(card, current);
			this.memoMarkdownRenderer.retainCard(card, current);
			this.cardFolding?.rebind(card, getMemoRenderKey(current));
			this.relationCards?.observe(card, current);
			this.renderedCardMemos.delete(getMemoRenderKey(before));
			this.renderedCardMemos.set(getMemoRenderKey(current), current);
		}
		this.timeBuoyRenderItems = (this.timeBuoyRenderItems ?? []).map(item => {
			const current = changes.get(item.memo.id);
			return current && canRetainMemoCard(item.memo, current, anchorOnly) ? { ...item, memo: current } : item;
		});
	}

	private cardFlowMemoChanges: ReadonlyMap<string, MemoRecord | null> | undefined;

	private applyCachedMemoChanges(
		changes: ReadonlyMap<string, MemoRecord | null>, inserted: readonly MemoRecord[] = [], confirmed = false,
		previousPresentation = this.captureMemoChangePresentation(), created = false, readonlyPresentation = false, retainBrowsingWindows = false,
		preservePagination = false, anchorWindowMemos?: readonly MemoRecord[],
	): boolean {
		const anchorOnly = anchorWindowMemos !== undefined;
		this.cancelCatalogDesktopQuery();
		this.remapHistoryBrowsePositions(changes, previousPresentation.memos);
		this.retainUnchangedMemoCards(changes, previousPresentation.memos, anchorOnly);
		if (anchorOnly && this.favoriteWindow) {
			this.favoriteWindow.memos = this.favoriteWindow.memos.map(memo => {
				const current = changes.get(memo.id);
				return current ? this.confirmFavoriteMemo(memo, current) ?? memo : memo;
			});
		}
		this.catalogDesktopQueryRun++;
		this.memos = this.memos.flatMap(memo => {
			if (!changes.has(memo.id)) return [memo];
			const current = changes.get(memo.id);
			return current ? [current] : [];
		});
		if (confirmed) {
			// 入向关联只能由关系查询确认；即时提交仍可更新列表中已有的成员。
			const additions = this.isReferrerQuery() ? anchorWindowMemos ?? [] : [...(anchorWindowMemos ?? []), ...inserted];
			this.memos = [...new Map([...this.memos, ...additions].map(memo => [memo.id, memo])).values()]
				.sort((left, right) => compareCatalogObservations(left.catalog!.observation, right.catalog!.observation));
			if (!preservePagination) {
				this.cancelCatalogDesktopCount();
				this.catalogCursor = null;
			}
		}
		const pinned = (this.confirmedTodayTimeBuoys ?? []).flatMap(item => {
			const memo = changes.has(item.memo.id) ? changes.get(item.memo.id) : item.memo;
			return memo ? [memo] : [];
		});
		this.confirmedTodayTimeBuoys = buildTimeBuoyTabItems([...pinned, ...(confirmed ? inserted : [])], "today", formatTimeBuoyDate(new Date()));
		this.filteredMemosCache = null;
		if (this.catalogTodayTimeBuoys !== null) {
			const today = this.catalogTodayTimeBuoys.todayDate;
			this.catalogTodayTimeBuoys = { ...this.catalogTodayTimeBuoys, todayCursor: preservePagination ? this.catalogTodayTimeBuoys.todayCursor : null,
				today: this.catalogTodayTimeBuoys.today.flatMap(item => {
					if (!changes.has(item.memo.id)) return [item];
					const memo = changes.get(item.memo.id);
					return memo && memo.catalog?.timeBuoyDates.includes(today ?? "")
						? [{ ...item, memo, targetDates: [today!], primaryTargetDate: today! }] : [];
				}),
			};
			if (confirmed) this.catalogTodayTimeBuoys = this.projectTodayTimeBuoys(this.catalogTodayTimeBuoys, inserted);
		}
		if (!retainBrowsingWindows) this.randomReunionController.applyMemoChanges(changes, false);
		if (!retainBrowsingWindows || this.activeNav !== "shuffleDay") this.shuffleDayController.applyMemoChanges(changes, inserted);
		if (!retainBrowsingWindows || !this.randomDayOpen) this.randomDayController?.applyMemoChanges(changes, inserted);
		if (!retainBrowsingWindows || this.activeNav !== "time-buoy") {
			this.timeBuoyViewController.applyMemoChanges(changes, confirmed ? inserted : [], anchorOnly);
		}
		this.mobileSearchController?.applyMemoChanges(changes, confirmed ? inserted : [], created, readonlyPresentation, anchorOnly);
		const current = this.captureMemoChangePresentation();
		const sameMemos = areMemoListsUnchanged(previousPresentation.memos, current.memos, changes, anchorOnly);
		if (confirmed && current.memos.length > 0) {
			this.hasConfirmedMemoPresentation = true;
			this.cardFlowError = null;
		}
		if (confirmed && !sameMemos && !preservePagination) {
			this.catalogDesktopTotalCount = created && typeof this.catalogDesktopTotalCount === "number"
				? this.catalogDesktopTotalCount + current.memos.length - previousPresentation.memos.length : null;
		}
		const readingAnchor = !sameMemos && !this.isPresentationHidden() && (!Platform.isMobile || !this.composerOpen || this.presentingConfirmedSave)
			? this.captureCardFlowReadingAnchor(changes) : null;
		this.cardFlowMemoChanges = changes;
		try {
			this.renderUiState({ renderMobileSearchResults: false, renderCardFlow: !readonlyPresentation && (!sameMemos
				|| previousPresentation.timeBuoyState !== current.timeBuoyState
				|| previousPresentation.error !== (this.cardFlowError ?? null)
				|| (previousPresentation.waitingForCatalog && this.hasConfirmedMemoPresentation)) });
			if (!sameMemos && !readonlyPresentation) this.restoreCardFlowReadingAnchor(readingAnchor);
			return true;
		} catch (error) { this.reportViewRefreshFailure(error, "render"); return false; }
		finally { this.cardFlowMemoChanges = undefined; }
	}

	private async refreshRandomReunionBatch(): Promise<void> {
		const snapshot = this.randomReunionController.getSnapshot().memos;
		if (snapshot === null) return;
		const generation = this.confirmedPresentationGeneration ?? 0;
		const validationGeneration = this.dailyFileValidationGeneration ?? 0;
		const run = this.randomReunionRefreshRun = (this.randomReunionRefreshRun ?? 0) + 1;
		const continuation = this.getRandomReunionContinuation();
		const isCurrent = () => !this.trashViewClosed && generation === (this.confirmedPresentationGeneration ?? 0)
			&& validationGeneration === (this.dailyFileValidationGeneration ?? 0) && run === this.randomReunionRefreshRun
			&& continuation.batchId === this.randomReunionController.getSnapshot().batchId
			&& this.randomReunionController.getSnapshot().memos === snapshot;
		try {
			const changes = new Map<string, MemoRecord | null>();
			const checkedPaths = new Set<string>();
			const acceptedProofs = new Map<string, RandomReunionFileProof>();
			const acceptedRevisions = new Map<string, string>();
			const expiredProofs = new Set<string>();
			let readFailure: unknown;
			for (const [path, proof] of continuation.files) {
				const members = snapshot.filter(memo => memo.dailyRef.path === path);
				if (members.length === 0) { expiredProofs.add(path); continue; }
				checkedPaths.add(path);
				try {
					const file = this.app.vault.getAbstractFileByPath(path);
					const content = file instanceof TFile ? await this.app.vault.read(file) : null;
					if (!isCurrent()) return;
					const bytes = content === null ? null : new TextEncoder().encode(content);
					const revision = bytes === null ? null : await sha256Bytes(bytes);
					if (!isCurrent()) return;
					if (revision !== members[0].catalog?.observationHandle.sourceRevision) this.suspendRandomReunionSource(path);
					const body = content === null ? undefined : revision === proof.sourceRevision ? proof.body : await createDailyMemoBodyProof(content);
					if (!isCurrent()) return;
					let handles: ReturnType<typeof matchRandomReunionFileProof> = revision === proof.sourceRevision ? new Map(proof.members) : null;
					if (!handles && bytes !== null && body?.digest === proof.body.digest) {
						const parsed = await new DiaryMemoParser().parse({ sourcePath: path, logicalDate: proof.logicalDate, bytes }, {
							yieldControl: async () => {
								if (!isCurrent()) throw new CatalogQueryCancelledError();
								await new Promise<void>(resolve => this.app.workspace.containerEl.win.setTimeout(resolve, 0));
							},
						});
						if (!isCurrent()) return;
						handles = matchRandomReunionFileProof(proof, parsed, body);
					}
					if (!handles || members.some(memo => !handles.has(memo.id))) {
						// 整份正文或解析范围变化，完整旧句柄已经失效，不能按同文补绑。
						for (const memo of members) changes.set(memo.id, null);
						expiredProofs.add(path);
						continue;
					}
					if (await this.catalogReadService.getFileSourceRevision(path) !== revision) {
						if (!isCurrent()) return;
						this.suspendRandomReunionSource(path);
						continue;
					}
					const items = await this.catalogReadService.readMemoItems(members.map(memo => handles.get(memo.id)!));
					if (!isCurrent()) return;
					if (items.some(item => item.observation.logicalDate !== proof.logicalDate)) throw new CatalogDiscoveryInvalidatedError();
					const current = items.map(toCatalogMemoView);
					members.forEach((memo, index) => changes.set(memo.id, current[index]));
					acceptedRevisions.set(path, revision!);
					acceptedProofs.set(path, { ...proof, sourceRevision: revision!, body: body!,
						members: new Map(current.map(memo => [memo.id, memo.catalog!.observation])) });
				} catch (error) {
					if (!isCurrent()) return;
					this.suspendRandomReunionSource(path);
					readFailure = error;
				}
			}
			// 固定本次送检集合；保护在 await 期间解除不代表缺项成员已失效。
			const queryable = snapshot.filter(memo => !checkedPaths.has(memo.dailyRef.path)
				&& this.confirmedDailyMemos?.getRevision(memo.dailyRef.path) === undefined);
			const queriedIds = new Set(queryable.map(memo => memo.id));
			const validated = await this.catalogReadService.refreshMemoViews(queryable);
			const byId = new Map(validated.map(memo => [memo.id, memo]));
			await this.presentationChangeQueue;
			if (!isCurrent()) return;
			for (const [path, revision] of acceptedRevisions) {
				const file = this.app.vault.getAbstractFileByPath(path);
				const current = file instanceof TFile ? await sha256Bytes(new TextEncoder().encode(await this.app.vault.read(file))) : null;
				if (!isCurrent()) return;
				if (current !== revision || await this.catalogReadService.getFileSourceRevision(path) !== revision) {
					if (!isCurrent()) return;
					this.suspendRandomReunionSource(path);
					if (this.presentationVisibilityReady) this.pendingViewRefresh ??= false;
					return;
				}
			}
			if (!isCurrent()) return;
			const wasPending = acceptedRevisions.size > 0 && [...acceptedRevisions.keys()].some(path => continuation.pendingPaths.has(path));
			for (const [path, proof] of acceptedProofs) {
				continuation.files.set(path, proof); continuation.pendingPaths.delete(path);
				if (this.externallyInvalidatedDailyRevisions?.has(path)) this.externallyInvalidatedDailyRevisions.set(path, { revision: proof.sourceRevision });
				const confirmedRevision = this.confirmedDailyMemos?.getRevision(path);
				if (confirmedRevision !== undefined && confirmedRevision !== proof.sourceRevision) this.confirmedDailyMemos?.remove(path);
			}
			for (const path of expiredProofs) { continuation.files.delete(path); continuation.pendingPaths.delete(path); }
			const current = snapshot.flatMap(memo => {
				const next = changes.has(memo.id) ? changes.get(memo.id) : !queriedIds.has(memo.id) ? memo : byId.get(memo.id);
				return next ? [next] : [];
			});
			this.cardFlowMemoChanges = changes;
			try {
				this.remapHistoryBrowsePositions(changes, snapshot);
				const changed = this.randomReunionController.reconcileMemos(current, snapshot);
				if (!changed && wasPending && this.activeNav === "random") this.renderCardFlow();
				if (readFailure !== undefined) this.randomReunionController.reportRefreshFailure(this.randomReunionController.getSnapshot().memos!, readFailure);
			} finally { this.cardFlowMemoChanges = undefined; }
		} catch (error) {
			if (isCurrent()) for (const path of continuation.files.keys()) this.suspendRandomReunionSource(path);
			if ((this.randomDayOpen || !(error instanceof CatalogDiscoveryInvalidatedError)) && isCurrent()) this.randomReunionController.reportRefreshFailure(snapshot, error);
		}
	}

	async refresh(forceRebuild = false): Promise<void> {
		if (this.trashViewClosed) return;
		this.pendingViewRefresh = this.pendingViewRefresh === true || forceRebuild;
		await this.flushPresentationRefresh();
	}

	private isPresentationHidden(): boolean {
		return this.presentationVisibilityReady
			&& (this.containerEl.doc.visibilityState === "hidden" || !this.containerEl.isShown());
	}

	private syncPresentationVisibility(): void {
		if (!this.presentationVisibilityReady || this.trashViewClosed) return;
		const hidden = this.isPresentationHidden();
		if (hidden === this.presentationHidden) return;
		this.presentationHidden = hidden;
		if (hidden) {
			this.libraryIndexRun += 1;
			if (this.libraryIndexRequest) this.libraryIndexPending = true;
			if (this.activeNav === "shuffleDay") {
				const { status, selectedDate } = this.shuffleDayController.getSnapshot();
				if (selectedDate === null && (status === "idle" || status === "loading" || status === "waiting-for-catalog")) {
					// 隐藏时取消首次抽选，切回同一页面后由已有的可见性刷新重新发起。
					this.shuffleDayController.cancelPending();
					this.pendingViewRefresh ??= false;
				}
			}
			if (this.activeNav === "record-stats" && this.recordStatsCountsController) {
				this.recordStatsCountsController.clear();
				this.pendingViewRefresh ??= false;
			}
			if (this.favoriteRequest || this.favoriteWindow?.count?.request) this.pendingViewRefresh ??= false;
			this.cancelFavoriteRequest();
			this.syncBeaconMotion(undefined);
			this.presentationVisibilityRevision++;
			this.resumePresentationAfterRefresh = false;
			if (this.presentationRefreshRun || this.catalogDesktopCountController) this.pendingViewRefresh ??= false;
			if (this.catalogDesktopQueryController || this.catalogTodayRequest || this.mobileSearchController.isOpen) {
				this.pendingViewRefresh ??= false;
				this.cancelCatalogDesktopQuery();
				this.mobileSearchController.cancelPendingRequest(true);
			}
			this.cancelCatalogDesktopCount();
			this.clearLoadingIndicators();
			this.mobileSearchController.suspendLoadingFeedback();
			this.pauseMobileCardBatchContinuation();
			this.relationsPage?.setPresentationPaused(true);
			this.relationCards?.setPresentationPaused(true);
			if (this.activeNav === "record-stats" && this.recordStatsPreparationController.hasActiveRequest()) {
				this.pendingViewRefresh ??= false;
				this.stopRecordStatsPreparation();
			}
			this.syncBackgroundQueuePause();
			return;
		}
		this.renderStats();
		this.renderTags();
		this.ensureLibraryIndexesRequested();
		this.syncBeaconMotion(this.cardFlowEl?.querySelector<HTMLElement>("[data-beacon-top]:not([inert])") ?? undefined);
		this.resumePresentationAfterRefresh = true;
		const beacon = this.beaconService?.getSnapshot();
		if (beacon && beacon.state !== "ready" && beacon.state !== "unset") void this.beaconService?.retry();
		this.queueRecentCatalogPreview();
		void this.flushPresentationRefresh().catch(error => this.reportViewRefreshFailure(error, "visibility-refresh"));
	}

	private async flushPresentationRefresh(): Promise<void> {
		if (this.trashViewClosed || this.isPresentationHidden()) return;
		if (this.presentationRefreshRun) return this.presentationRefreshRun;
		const run = Promise.resolve().then(async () => {
			try {
				while (!this.trashViewClosed && !this.isPresentationHidden()) {
					const force = this.pendingViewRefresh;
					this.pendingViewRefresh = undefined;
					let retry = false;
					try {
						if (force !== undefined) {
							retry = !await this.refreshVisiblePresentation(force);
						}
					}
					catch (error) {
						if (!this.trashViewClosed) this.pendingViewRefresh = force === true || this.pendingViewRefresh === true;
						throw error;
					}
					if (this.trashViewClosed) return;
					const hasNewRequest = this.pendingViewRefresh !== undefined;
					if (retry) this.pendingViewRefresh = force === true || this.pendingViewRefresh === true;
					if (this.isPresentationHidden()) return;
					this.flushDeferredResourceRefreshes();
					// 失效或故障由下一次刷新通知或重新显示重试，不在本批内空转。
					if ((retry && !hasNewRequest) || this.pendingViewRefresh === undefined) return;
				}
			} finally {
				this.presentationRefreshRun = null;
				if (this.resumePresentationAfterRefresh && !this.trashViewClosed && !this.isPresentationHidden()) {
					this.resumePresentationAfterRefresh = false;
					try {
						this.resumeDeferredCardFlowRender();
						this.relationsPage?.setPresentationPaused(false);
						this.relationCards?.setPresentationPaused(false);
					}
					finally { this.syncBackgroundQueuePause(); }
				}
			}
		});
		this.presentationRefreshRun = run;
		return run;
	}

	private flushDeferredResourceRefreshes(): void {
		const references = this.pendingReferenceRefresh;
		this.pendingReferenceRefresh = undefined;
		try {
			if (references !== undefined) this.renderRefreshedReferences(references === null ? undefined : [...references]);
		} catch (error) {
			if (references !== undefined) this.pendingReferenceRefresh = mergeDeferredRefreshPaths(this.pendingReferenceRefresh, references);
			throw error;
		}
		const attachments = this.pendingAttachmentRefresh;
		this.pendingAttachmentRefresh = undefined;
		try {
			if (attachments !== undefined) this.renderChangedAttachmentImages(attachments === null ? undefined : [...attachments]);
		} catch (error) {
			if (attachments !== undefined) this.pendingAttachmentRefresh = mergeDeferredRefreshPaths(this.pendingAttachmentRefresh, attachments);
			throw error;
		}
		const metadata = this.pendingAttachmentMetadataRefresh;
		this.pendingAttachmentMetadataRefresh = undefined;
		try {
			if (metadata !== undefined) this.renderResolvedAttachmentImages(metadata);
		} catch (error) {
			if (metadata !== undefined) this.pendingAttachmentMetadataRefresh = mergeDeferredRefreshPaths(this.pendingAttachmentMetadataRefresh, metadata);
			throw error;
		}
	}

	private async refreshVisiblePresentation(forceRebuild: boolean): Promise<boolean> {
		const visibilityRevision = this.presentationVisibilityRevision;
		let recent: CatalogRecentRefresh | undefined;
		const canContinue = () => !this.trashViewClosed && !this.isPresentationHidden()
			&& visibilityRevision === this.presentationVisibilityRevision
			&& (!recent || (recent.proof.isCurrent() && this.isDefaultListState()
				&& recent.searchVersion === this.viewStateController.search.version
				&& !this.randomDayOpen && !this.relationsPage?.isOpen && !this.mobileSearchController?.isOpen));
		await this.presentationChangeQueue?.catch(error => { if (!this.trashViewClosed) logContinuationFailure("view", "presentation-queue", error); });
		if (!canContinue() || this.anchorWrites?.isAnchorWritePending()) return false;
		if (this.confirmedDailyFileChecks?.size && this.isDefaultListState()
			&& !this.randomDayOpen && !this.relationsPage?.isOpen && !this.mobileSearchController?.isOpen) {
			const date = new Date();
			const proof = this.catalogReadService?.captureDefaultFeedSnapshot?.();
			if (proof?.coverage === "recent" && proof.isCurrent()
				&& [...this.confirmedDailyFileChecks.keys()].some(proof.isOutsideRecent)) {
				recent = { date, proof, searchVersion: this.viewStateController.search.version };
			}
		}
		const isOutsideRecent = recent?.proof.isOutsideRecent;
		const blockingChecks: Promise<void>[] = [];
		const failedChecks = [...(this.confirmedDailyFileChecks ?? [])].filter(([, check]) => check.state === "failed");
		for (const [path] of failedChecks) {
			if (isOutsideRecent?.(path)) {
				// 历史复核保留原记录，成功时沿用视图刷新通知。
				void this.checkConfirmedDailyFile(path).catch(error => this.reportViewRefreshFailure(error, "source-validation"));
			} else {
				blockingChecks.push(this.checkConfirmedDailyFile(path, false));
			}
		}
		await Promise.all(blockingChecks);
		if (!forceRebuild && canContinue() && this.getAcceptedDefaultHistoryWindow()) {
			// 分区可能先提交，待视图的磁盘复核结束后补看同一路径。
			await Promise.all([...(this.externallyInvalidatedDailyRevisions ?? [])].map(([path, source]) => this.refreshDefaultFeedFile(path, source)));
		}
		if (!canContinue() || this.hasBlockingDailyFileChecks(isOutsideRecent)) return false;
		await this.reconcileConfirmedCatalog();
		if (!canContinue()) return false;
		await this.refreshRandomReunionBatch();
		if (!canContinue()) return false;
		if (this.mobileSearchController?.isOpen) {
			await this.mobileSearchController.refreshAppliedResults();
			return canContinue() && this.mobileSearchController.session?.requestStatus !== "failed";
		}
		const timeBuoyEnabled = this.settingsService.getSettings().timeBuoyEnabled;
		if (this.renderedTimeBuoyEnabled !== timeBuoyEnabled) {
			if (!timeBuoyEnabled && this.activeNav === "time-buoy") {
				this.timeBuoyViewController.clear();
				this.activeNav = "all";
			}
			await this.render();
			return canContinue();
		}
		if (this.activeNav === "time-buoy") {
			const acceptSource = this.prepareCatalogResultAcceptance();
			try { await this.assertExternalDailyFilesIndexed(); }
			catch (error) { if (error instanceof CatalogDiscoveryInvalidatedError) return false; throw error; }
			if (!canContinue()) return false;
			await this.timeBuoyViewController.loadInitial();
			if (canContinue() && this.activeNav === "time-buoy" && this.timeBuoyViewController.getSnapshot().refreshError == null
				&& this.timeBuoyViewController.getSnapshot().error == null) this.finishFeatureSourceRefresh(acceptSource);
			return canContinue();
		}
		const day = this.randomDayOpen ? this.randomDayController : this.activeNav === "shuffleDay" ? this.shuffleDayController : null;
		if (day && this.externallyInvalidatedDailyRevisions?.size && day.getSnapshot().selectedDate !== null) {
			const acceptSource = this.prepareCatalogResultAcceptance();
			try { await this.assertExternalDailyFilesIndexed(); }
			catch (error) { if (error instanceof CatalogDiscoveryInvalidatedError) return false; throw error; }
			if (!canContinue() || !await day.reloadSelectedDate()) return false;
			if (canContinue()) this.finishFeatureSourceRefresh(acceptSource);
			return canContinue();
		}
		if (this.activeNav === "favorites") return this.loadFavorites();
		if (this.activeNav === "trash") {
			this.handleTrashRenderRequest("ui-state");
			return true;
		}
		await this.waitForAllMemosLoading();
		if (!canContinue()) return false;
		if (!forceRebuild && this.deletePublication && await this.shouldDeferDeleteListRefresh()) return false;
		if (!canContinue()) return false;
		const reused = !forceRebuild && ((this.deleteListResult !== undefined && await this.isDeleteListResultCurrent())
			|| (this.initialDefaultFeedRead !== undefined && await this.reuseInitialDefaultFeedRead()));
		if (!canContinue()) return false;
		const loaded = reused || await this.reloadMemos(false, forceRebuild, true, recent);
		if (!canContinue()) return false;
		if (this.settingsService.getSettings().timeBuoyEnabled && !this.shouldShowTodayTimeBuoys()) {
			await this.timeBuoyViewController.loadTodayOnly();
		}
		if (!canContinue()) return false;
		if (this.randomDayOpen) {
			await this.randomDayController.reloadSelectedDate();
		} else if (this.activeNav === "random" && this.randomReunionController.getSnapshot().status === "idle") {
			await this.randomReunionController.refresh();
		} else if (this.activeNav === "shuffleDay") {
			const { status, selectedDate } = this.shuffleDayController.getSnapshot();
			if (status === "waiting-for-catalog") this.shuffleDayController.resumeWaitingSelection();
			else if (status === "idle" || (forceRebuild && status === "failed" && selectedDate === null)) {
				await this.shuffleDayController.refresh();
			} else await this.shuffleDayController.reloadSelectedDate();
		}
		return loaded && canContinue();
	}

	private handleRestoredTrashMemo(_deletedMemo: MemoRecord, restoredMemo: MemoRecord): void {
		this.shuffleDayController.applyMemoUpdate(restoredMemo);
		this.randomDayController?.applyMemoUpdate(restoredMemo);
		if (isCatalogMemoView(restoredMemo)) void this.reloadMemos(false, true).catch(error => this.reportViewRefreshFailure(error, "restore-refresh"));
	}

	handleAttachmentFilesChanged(paths: readonly string[], resolutionChanged = false): void {
		if (this.trashViewClosed || paths.length === 0) return;
		if (resolutionChanged) this.attachmentPathsAwaitingMetadata = mergeDeferredRefreshPaths(this.attachmentPathsAwaitingMetadata, paths);
		this.cardImageCache.invalidateResourcePaths(paths);
		this.mobileSearchController.invalidateImagePaths(paths);
		this.cardImageLoadQueue.invalidateResourcePaths(paths);
		this.imageResourceCache.invalidateImagePaths(paths);
		if (this.isPresentationHidden() || this.pendingAttachmentRefresh !== undefined) {
			this.pendingAttachmentRefresh = mergeDeferredRefreshPaths(this.pendingAttachmentRefresh, paths);
			void this.flushPresentationRefresh().catch(error => this.reportViewRefreshFailure(error, "attachment-refresh"));
			return;
		}
		this.renderChangedAttachmentImages(paths);
	}

	handleAttachmentFoldersChanged(folders: readonly string[], filePaths: readonly string[]): void {
		if (this.trashViewClosed) return;
		const prefixes = folders.map(folder => normalizeImagePath(folder) + "/");
		const matches = (path: string) => prefixes.some(prefix => normalizeImagePath(path).startsWith(prefix));
		const paths = new Set([...filePaths, ...this.imageResourceCache.getPathsInFolders(matches)]);
		// 删除事件可能已没有子项，挂载节点也可能比解析缓存活得更久。
		for (const { images } of this.mountedAttachmentPreviews()) {
			for (const image of images) {
				if (image.isRemote) continue;
				if (matches(image.path)) paths.add(image.path);
				if (image.resourcePath !== undefined && matches(image.resourcePath)) paths.add(image.resourcePath);
			}
		}
		this.handleAttachmentFilesChanged([...paths], true);
	}

	handleAttachmentMetadataResolved(): void {
		if (this.trashViewClosed) return;
		const paths = this.attachmentPathsAwaitingMetadata;
		this.attachmentPathsAwaitingMetadata = undefined;
		const pending = this.pendingAttachmentMetadataRefresh;
		this.pendingAttachmentMetadataRefresh = mergeDeferredRefreshPaths(pending === undefined ? new Set() : pending,
			paths === undefined ? [] : paths);
		void this.flushPresentationRefresh().catch(error => this.reportViewRefreshFailure(error, "attachment-resolution"));
	}

	private *mountedAttachmentPreviews() {
		const surfaces = [
			[this.cardFlowEl, this.renderGeneration, "card-flow"],
			[this.mobileSearchResultsEl, this.mobileSearchRenderGeneration, "mobile-search"],
			[this.relationsPage?.el, this.relationsPage?.generation ?? 0, "relations"],
		] as const;
		for (const [root, generation, surface] of surfaces) {
			for (const holder of Array.from(root?.querySelectorAll<HTMLElement>(".knomo-card-images") ?? [])) {
				const images = this.renderedPreviewImages.get(holder);
				if (images !== undefined) yield { holder, images, generation, surface };
			}
		}
	}

	private renderResolvedAttachmentImages(paths: Set<string> | null): void {
		const changed = paths === null ? null : [...paths];
		this.imageResourceCache.invalidateMissing();
		if (changed === null) this.imageResourceCache.clear();
		else if (changed.length > 0) this.imageResourceCache.invalidateImagePaths(changed);
		const memoIds = changed === null || changed.length === 0 ? new Set<string>()
			: new Set(this.memoCardPreviewCache.findImagePathMemoIds(changed));
		for (const { holder, images, generation, surface } of this.mountedAttachmentPreviews()) {
			const memoId = holder.closest(".knomo-card")?.getAttribute("data-memo-id");
			if (!memoId || !holder.parentElement) continue;
			if (changed !== null && !memoIds.has(memoId) && !images.some(image => !image.isRemote && image.unresolved && image.path)) continue;
			const memo = this.findMemoById(memoId, surface);
			if (memo === null) continue;
			const preview = this.getMemoCardPreview(memo);
			// 只重新解析目标，已就绪且资源版本相同的图片继续使用原节点。
			this.renderMemoCardImages(holder.parentElement, memo, preview.images, generation, surface, holder);
		}
	}

	private renderChangedAttachmentImages(paths?: readonly string[]): void {
		if (paths === undefined) {
			const resources = new Set<string>();
			for (const root of [this.cardFlowEl, this.mobileSearchResultsEl, this.relationsPage?.el]) {
				for (const item of Array.from(root?.querySelectorAll("[data-knomo-image-resource]") ?? [])) {
					const path = item.getAttribute("data-knomo-image-resource");
					if (path) resources.add(path);
				}
			}
			paths = [...resources];
		}
		const invalidatedPaths = new Set(paths.map(normalizeImagePath));
		const affectedMemoIds = this.memoCardPreviewCache.findImagePathMemoIds(paths);
		for (const memoId of affectedMemoIds) {
			const memo = this.findMemoById(memoId);
			if (memo !== null) {
				this.refreshVisibleMemoImages(memo, invalidatedPaths);
			}
		}
	}

	private getRenderScope(): Component {
		return this.renderScope ?? this;
	}

	private async render(waitForCatalog = true): Promise<void> {
		if (this.trashViewClosed) return;
		// 保存中的 DOM 重建延至提交归属已消费，避免留下可重复发送的副本。
		if (this.isSaving) { this.composerRenderPending = true; return; }
		this.clearLoadingIndicators();
		this.cardImageCache.clear();
		this.closeTimeBuoyPicker(false);
		this.cancelCatalogDesktopQuery();
		this.mobileSearchController?.cancelPendingRequest?.();
		this.memoSourceGeneration += 1;
		this.catalogDesktopCountPresentation = null;
		if (this.trashViewClosed) return;
		if (this.isSaving) { this.composerRenderPending = true; return; }
		this.draftContent = this.inputEl?.value ?? this.draftContent;
		this.draftImageLinks = this.inputEl?.composer.view.state.field(composerImageLinks) ?? this.draftImageLinks;
		const selection = this.inputEl?.composer.view.state.selection.main;
		const scrollTop = this.inputEl?.composer.view.scrollDOM.scrollTop ?? 0;
		this.memos = [];
		this.catalogTodayTimeBuoys = null;
		this.catalogFailedTodayCursor = undefined;
		this.catalogCursor = null;
		this.catalogRecentPreview = false;
		this.catalogDefaultWaiting = false;
		this.recentCatalogCheckedDate = null;
		this.catalogDesktopTotalCount = null;
		this.catalogDesktopCountRun += 1;
		this.cancelCatalogDesktopCount();
		this.catalogDesktopQueryFingerprint = null;
		this.hasCommittedCatalogDesktopQuery = false;
		this.memoLoadingFingerprint = null;
		this.filteredMemosCache = null;
		this.tagSuggest?.close();
		this.tagSuggest = null;
		this.wikiLinkSuggest?.destroy();
		this.wikiLinkSuggest = null;
		if (this.renderScope !== null) {
			this.removeChild(this.renderScope);
		}
		this.renderScope = this.addChild(new Component());
		this.renderScope.register(() => {
			this.closeDesktopFavoriteSort?.();
			this.mobileMenuController?.close();
		});
		this.renderScope.register(() => this.mobileViewFocusRecovery?.cancel());
		if (Platform.isMobile) this.registerMobileMenuTriggerEvents();
		const container = this.contentEl;
		this.finishSidebarResize();
		if (this.rootEl) this.layoutObserver?.unobserve(this.rootEl);
		if (this.beaconMotion) this.syncBeaconMotion(undefined);
		container.empty();
		this.titleHosts = [];
		this.statsEls = [];
		this.trashCountEls = [];

		const settings = this.settingsService.getSettings();
		this.renderedTimeBuoyEnabled = settings.timeBuoyEnabled;
		this.desktopSidebarStateController.setFromSettings(settings.desktopSidebarWidth, settings.desktopSidebarCollapsed);

		const root = container.createDiv({ cls: "knomo-plugin knomo-view" });
		this.rootEl = root;
		this.renderScope.register(() => releaseNavigationFocus(root));
		this.layoutObserver?.observe(root);

		const drawerBackdrop = root.createDiv({
			cls: "knomo-drawer-backdrop",
			attr: { "data-action": "close-drawer" },
		});
		drawerBackdrop.setAttr("aria-hidden", "true");

		const shell = root.createDiv({ cls: "knomo-shell" });
		this.sidebarEl = shell.createDiv({ cls: "knomo-sidebar" });
		this.renderSidebar(this.sidebarEl);

		const main = shell.createDiv({ cls: "knomo-main" });
		this.renderCompactHeader(main);
		this.renderCompactSearchPanel(main);
		const contentColumn = main.createDiv({ cls: "knomo-content-column" });
		this.renderDesktopTopbar(contentColumn);
		this.renderScopePopover(contentColumn);
		this.renderComposer(contentColumn);
		this.pageFeedbackEl = contentColumn.createDiv({ cls: "knomo-page-feedback", attr: { hidden: "" } });
		this.pageFeedbackEl.createSpan({ attr: { role: "status", "aria-live": "off", "aria-atomic": "true" } });
		this.pageFeedbackEl.createEl("button", { cls: "knomo-inline-button", text: t("settings.attention.retry"), attr: { type: "button", "data-action": "refresh" } });
		this.syncPageFeedback();
		if (selection && this.inputEl) {
			this.inputEl.setSelectionRange(selection.from, selection.to, selection.anchor > selection.head ? "backward" : "forward");
			this.inputEl.composer.view.scrollDOM.scrollTop = scrollTop;
		}
		this.cardFlowEl = contentColumn.createDiv({
			cls: "knomo-card-flow",
		});
		this.cardFolding?.bind(this.cardFlowEl);
		this.syncCardFoldingPreference();
		this.cardImageLoadQueue.bindSurface("card-flow", this.cardFlowEl);
		this.getRenderScope().registerDomEvent(this.cardFlowEl, "scroll", () => this.handleCardFlowScroll());
		this.getRenderScope().registerDomEvent(this.cardFlowEl, "touchstart", () => this.cancelCardFlowScrollRestore());
		this.getRenderScope().registerDomEvent(this.cardFlowEl, "wheel", () => this.cancelCardFlowScrollRestore());
		this.getRenderScope().registerDomEvent(this.cardFlowEl, "pointerdown", () => this.cancelCardFlowScrollRestore());
		this.getRenderScope().registerDomEvent(this.cardFlowEl, "keydown", event => {
			if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) this.cancelCardFlowScrollRestore();
		});
		this.getRenderScope().registerDomEvent(this.cardFlowEl, "mouseover", (event) => {
			this.handleMarkdownInternalLinkHover(event);
		});
		this.getRenderScope().registerDomEvent(this.cardFlowEl, "click", (event) => {
			void this.handleMarkdownInternalLinkClick(event);
		});
		this.getRenderScope().registerDomEvent(this.cardFlowEl, "contextmenu", (event) => {
			this.handleMarkdownInternalLinkContextMenu(event);
		});
		this.getRenderScope().registerDomEvent(this.cardFlowEl, "click", (event) => {
			this.handleTaskCheckboxClick(event);
		});
		this.getRenderScope().registerDomEvent(this.cardFlowEl, "change", (event) => {
			this.handleTaskCheckboxChange(event);
		});

		this.getRenderScope().registerDomEvent(root, "pointerdown", (event) => {
			this.handleRootPointerDown(event);
		}, { capture: true });
		this.getRenderScope().registerDomEvent(root, "click", (event) => {
			void this.handleRootClick(event);
		});
		this.getRenderScope().registerDomEvent(root, "keydown", (event) => {
			void this.handleRootKeydown(event);
		});

		if (Platform.isMobile) {
			this.ensureMobileSearchPage();
		}
		this.renderScopeState();
		this.syncRootState();
		this.recoverMobileViewFocus();
		this.renderStats();
		this.renderTags();
		if (Platform.isMobile) {
			this.renderTrashCount();
			void this.loadInitialMobileMemos();
		} else {
			this.renderTrashCount();
			if (this.activeNav === "trash") void this.trashMemoController.ensureLoaded();
			const initialQuery = this.reloadCurrentCatalogQuery(true);
			// 首次打开只等待可交互界面；数据继续使用原查询加载与错误状态。
			if (waitForCatalog) await initialQuery;
			else void initialQuery.catch((error: unknown) => {
				if (!this.trashViewClosed) this.reportViewRefreshFailure(error, "initial-load");
			});
		}
		if (this.settingsService.getSettings().timeBuoyEnabled) {
			if (this.activeNav === "time-buoy") {
				void this.timeBuoyViewController.loadInitial();
			} else if (!this.shouldShowTodayTimeBuoys()) {
				void this.timeBuoyViewController.loadTodayOnly();
			}
		}
		this.relationsPage?.remount();
	}

	private renderSidebar(sidebar: HTMLElement): void {
		const elements = renderKnomoSidebar(sidebar, {
			sidebarMinWidth: SIDEBAR_MIN_WIDTH,
			sidebarMaxWidth: SIDEBAR_MAX_WIDTH,
			timeBuoyEnabled: this.settingsService.getSettings().timeBuoyEnabled,
			createHiddenText: (container, id, text) => this.createHiddenText(container, id, text),
			createIconButton: (container, icon, ariaLabel, cls, action, showTooltip) => {
				return this.createIconButton(container, icon, ariaLabel, cls, action, showTooltip);
			},
		});
		this.statsEls.push(elements.statsEl);
		this.allTagsEl = elements.allTagsEl;
		this.renderedTagRevision = -1;
		this.trashCountEls.push(elements.trashCountEl);
		this.sidebarResizerEl = elements.resizerEl;
		this.getRenderScope().registerDomEvent(this.sidebarResizerEl, "pointerdown", (event) => this.startSidebarResize(event));
		this.getRenderScope().registerDomEvent(this.sidebarResizerEl, "pointermove", (event) => this.resizeSidebar(event));
		this.getRenderScope().registerDomEvent(this.sidebarResizerEl, "pointerup", (event) => this.stopSidebarResize(event));
		this.getRenderScope().registerDomEvent(this.sidebarResizerEl, "pointercancel", (event) => this.stopSidebarResize(event));
		this.getRenderScope().registerDomEvent(this.sidebarResizerEl, "keydown", (event) => {
			if (this.currentLayout !== "desktop-wide") return;
			if (event.key === "ArrowLeft") {
				event.preventDefault();
				this.setSidebarWidth(this.desktopSidebarStateController.getSnapshot().width - 8, true);
			} else if (event.key === "ArrowRight") {
				event.preventDefault();
				this.setSidebarWidth(this.desktopSidebarStateController.getSnapshot().width + 8, true);
			}
		});
	}

	private renderDesktopTopbar(main: HTMLElement): void {
		const elements = renderKnomoDesktopTopbar(main, {
			createHiddenText: (container, name, text) => this.createHiddenText(container, name, text),
			createIconButton: (container, icon, ariaLabel, cls, action, showTooltip) => {
				return this.createIconButton(container, icon, ariaLabel, cls, action, showTooltip);
			},
		});
		this.titleHosts.push({ el: elements.titleHostEl, mobile: false });
		this.desktopSearchInputEl = elements.searchInputEl;
		this.registerDesktopSearchInput(elements.searchInputEl);
	}

	private renderScopePopover(main: HTMLElement): void {
		renderKnomoScopePopover(main, "knomo-scope-popover knomo-mobile-scope-popover");
	}

	private renderComposer(main: HTMLElement): void {
		const dailyStatus = this.getDailyNotesStatus();
		const wikiLinkListboxId = this.getA11yId("wiki-link-suggestions");
		const composer = renderKnomoComposer(main, {
			dailyEnabled: dailyStatus.enabled,
			toolbar: this.settingsService.getSettings().composerToolbar,
			timeBuoyEnabled: this.settingsService.getSettings().timeBuoyEnabled,
			timeBuoyPickerId: this.getA11yId("time-buoy-picker"),
			draftContent: this.draftContent,
			createHiddenText: (container, name, text) => this.createHiddenText(container, name, text),
			createIconButton: (container, icon, ariaLabel, cls, action, showTooltip) => {
				return this.createIconButton(container, icon, ariaLabel, cls, action, showTooltip);
			},
		});
		this.composerEl = composer.composerEl;
		this.inputEl = composer.inputEl;
		this.composerIsComposing = false;
		this.getRenderScope().register(() => composer.inputEl.composer.destroy());
		this.timeBuoyButtonEl = composer.timeBuoyButtonEl;
		this.timeBuoyMonthStatusEl = composer.timeBuoyMonthStatusEl;
		this.referencePreviewEl = composer.referencePreviewEl;
		this.composerBarEl = composer.composerBarEl;
		this.cancelEditButtonEl = composer.cancelEditButtonEl;
		this.statusEl = composer.statusEl;
		this.imageStatusEl = composer.imageStatusEl;
		this.sendButtonEl = composer.sendButtonEl;
		composer.inputEl.composer.view.dispatch({ effects: setComposerImageLinks.of(this.draftImageLinks) });
		this.applyRestoredDraftSelection();
		this.getRenderScope().registerDomEvent(composer.inputEl, "composer-transactions", event => {
			if (event.detail.some(transaction => transaction.docChanged)) this.localDraftStore?.changed();
			this.scheduleLocalDraft();
		});
		this.getRenderScope().registerDomEvent(composer.inputEl, "composer-reset", () => {
			this.localDraftStore?.changed();
			this.scheduleLocalDraft();
		});
		this.getRenderScope().registerDomEvent(composer.inputEl.composer.view.scrollDOM, "scroll", () => {
			this.scheduleLocalDraft();
			this.wikiLinkSuggest?.repositionMobile();
		});
		const images = this.createComposerImageController(composer.inputEl);
		this.composerImages = images;
		this.getRenderScope().register(() => images.dispose());
		this.getRenderScope().registerDomEvent(composer.cancelImagesButtonEl, "pointerdown", event => event.preventDefault());
		this.getRenderScope().registerDomEvent(composer.cancelImagesButtonEl, "click", event => {
			event.stopPropagation();
			const restoreFocus = composer.cancelImagesButtonEl.ownerDocument.activeElement === composer.cancelImagesButtonEl;
			images.cancelAll();
			if (restoreFocus && !composer.inputEl.composer.composing) composer.inputEl.composer.view.focus();
		});
		this.getRenderScope().registerDomEvent(composer.composerEl, "click", (event) => {
			if (this.isMobileComposerLayered()) {
				void this.handleRootClick(event);
			}
		});
		this.getRenderScope().registerDomEvent(composer.composerEl, "keydown", (event) => {
			if (this.isMobileComposerLayered()) {
				void this.handleRootKeydown(event);
			}
		});
		if (this.currentLayout === "mobile") {
			this.getRenderScope().register(registerMobileComposerActionGesture(composer.composerEl, {
				identify: target => {
					const button = target.closest<HTMLElement>("[data-action]");
					const action = button?.getAttribute("data-action");
					return button && (action === "save-input" || action === "cancel-edit" || action === "clear-reference") ? { button, action } : null;
				},
				isAvailable: (button, action) => this.canRunComposerAction(action, button),
				captureContext: () => {
					const input = this.inputEl;
					const context = input?.composer.capture();
					const editing = this.editingMemo, reference = this.quoteReferenceText;
					return () => this.inputEl === input && context?.sameSession() === true
						&& this.editingMemo === editing && this.quoteReferenceText === reference;
				},
				execute: action => { void this.userActionController.handleAction(action, null); },
			}));
		}
		this.tagSuggest = new KnomoTagSuggest(
			this.app,
			this.inputEl,
			() => this.syncInputState(),
			this.vaultTagIndex,
			surface => this.registerMobileGlassSurface(surface),
		);
		this.wikiLinkSuggest = new KnomoWikiLinkSuggest(this.app, this.inputEl, {
			listboxId: wikiLinkListboxId,
			getSourcePath: () => this.getWikiLinkSourcePath(),
			onInputChanged: () => this.syncInputState(),
			closeTagSuggest: () => this.tagSuggest?.close(),
			registerVaultEvent: (eventRef) => this.getRenderScope().registerEvent(eventRef),
			registerGlassSurface: surface => this.registerMobileGlassSurface(surface),
		});
		this.getRenderScope().registerDomEvent(this.inputEl, "beforeinput", (event: InputEvent) => {
			this.handleComposerBeforeInput(event);
		}, { capture: true });
		this.getRenderScope().registerDomEvent(this.inputEl, "composer-change", (event) => {
			this.clearTagIndexWarmup();
			this.scheduleTagIndexWarmup();
			this.syncInputState();
			if (this.composerIsComposing || this.inputEl?.composer.composing) return;
			if (event.detail.history) { this.tagSuggest?.close(); this.wikiLinkSuggest?.close(); return; }
			if (event.detail.userInput && !this.composerIsComposing) this.wikiLinkSuggest?.handleInput();
			else this.wikiLinkSuggest?.refreshForCursor();
			if (event.detail.event) this.handleTimeBuoyComposerInput(event.detail.event);
			this.tagSuggest?.refresh();
		});
		this.getRenderScope().registerDomEvent(this.inputEl, "focus", () => {
			this.handleComposerInputFocus();
		});
		this.getRenderScope().registerDomEvent(this.inputEl, "blur", () => {
			this.handleComposerInputBlur();
			this.syncTagIndexInteraction();
		});
		this.getRenderScope().registerDomEvent(this.inputEl, "compositionstart", () => {
			this.composerIsComposing = true;
			this.syncTagIndexInteraction();
			this.tagSuggest?.close();
			this.wikiLinkSuggest?.handleCompositionStart();
		});
		this.getRenderScope().registerDomEvent(this.inputEl, "composer-compositionend", (event) => {
			this.composerIsComposing = false;
			this.syncTagIndexInteraction();
			this.wikiLinkSuggest?.handleCompositionEnd();
			this.tagSuggest?.refresh();
			this.handleTimeBuoyCompositionEnd(event.detail);
		});
		this.getRenderScope().registerDomEvent(this.inputEl, "composer-reset", () => {
			this.composerIsComposing = this.inputEl?.composer.composing ?? false;
			this.syncTagIndexInteraction();
			if (!this.composerIsComposing) this.wikiLinkSuggest?.handleCompositionReset();
		});
		this.getRenderScope().registerDomEvent(this.inputEl, "click", () => {
			if (this.inputEl?.composer.composing) return;
			this.wikiLinkSuggest?.refreshForCursor();
			this.tagSuggest?.refresh();
			this.closeTimeBuoyPickerIfTriggerMoved();
		});
		this.getRenderScope().registerDomEvent(this.inputEl, "keydown", (event) => {
			if (this.handleComposerSaveShortcut(event)) {
				return;
			}
			if (this.wikiLinkSuggest?.handleKeydown(event)) {
				return;
			}
		}, { capture: true });
		this.getRenderScope().register(this.tagSuggest.registerLifecycle());
		this.getRenderScope().registerDomEvent(this.inputEl, "keydown", event => this.handleListEnterKeydown(event), { capture: true });
		this.getRenderScope().registerDomEvent(this.inputEl, "keydown", (event) => {
			this.handleComposerKeydown(event);
		});
		this.getRenderScope().registerDomEvent(this.inputEl, "keyup", (event) => {
			this.handleComposerKeyup(event);
			if (event.isComposing || this.inputEl?.composer.composing) return;
			if (!(event.ctrlKey || event.metaKey)) this.wikiLinkSuggest?.refreshForCursor();
			this.closeTimeBuoyPickerIfTriggerMoved();
		});
		this.getRenderScope().register(registerComposerToolGesture(composer.toolsEl, action => { this.runComposerToolAction(action); },
			undefined, this.currentLayout !== "mobile"));
		this.updateSendButtonState();
	}

	private createIconButton(
		container: HTMLElement,
		icon: string,
		ariaLabel: string,
		cls: string,
		action: string,
		showTooltip = true,
	): HTMLButtonElement {
		const button = container.createEl("button", {
			cls,
			attr: {
				type: "button",
				"aria-label": ariaLabel,
				"data-action": action,
			},
		});
		if (showTooltip) {
			this.setTooltipIfDesktopOnly(button);
		}
		setIcon(button, icon);
		return button;
	}

	private setTooltipIfDesktopOnly(element: HTMLElement): void {
		if (this.currentLayout === "mobile") {
			element.removeAttribute("data-tooltip-position");
			return;
		}
		element.setAttr("data-tooltip-position", "top");
	}

	private syncTooltipState(root: HTMLElement): void {
		if (this.currentLayout === "mobile") {
			for (const container of [root, this.mobileComposerController.getLayerEl()]) {
				for (const element of container?.findAll("[data-tooltip-position]") ?? []) {
					element.removeAttribute("data-tooltip-position");
				}
			}
			return;
		}
		for (const element of root.findAll(
			".knomo-sidebar-action, .knomo-sidebar-toggle, .knomo-compact-menu-btn, .knomo-compact-search-btn, .knomo-reference-clear",
		)) {
			this.setTooltipIfDesktopOnly(element);
		}
	}

	private getA11yId(name: string): string {
		return `${this.a11yIdPrefix}-${name}`;
	}

	private createHiddenText(container: HTMLElement, name: string, text: string): string {
		const id = this.getA11yId(name);
		container.createSpan({
			cls: "knomo-visually-hidden",
			text,
			attr: { id },
		});
		return id;
	}

	private renderCompactHeader(main: HTMLElement): void {
		const elements = renderKnomoCompactHeader(main, {
			createHiddenText: (container, name, text) => this.createHiddenText(container, name, text),
			createIconButton: (container, icon, ariaLabel, cls, action, showTooltip) => {
				return this.createIconButton(container, icon, ariaLabel, cls, action, showTooltip);
			},
		});
		this.titleHosts.push({ el: elements.titleHostEl, mobile: false });
		this.compactInlineSearchInputEl = elements.inlineSearchInputEl;
		this.registerCompactSearchInput(elements.inlineSearchInputEl);
	}

	private renderCompactSearchPanel(main: HTMLElement): void {
		const elements = renderKnomoCompactSearchPanel(main, {
			createHiddenText: (container, name, text) => this.createHiddenText(container, name, text),
			createIconButton: (container, icon, ariaLabel, cls, action, showTooltip) => {
				return this.createIconButton(container, icon, ariaLabel, cls, action, showTooltip);
			},
		});
		this.compactSearchInputEl = elements.searchInputEl;
		this.registerCompactSearchInput(elements.searchInputEl);
	}

	private registerDesktopSearchInput(searchInput: HTMLInputElement): void {
		const scope = this.getRenderScope();
		scope.registerDomEvent(searchInput, "focus", () => {
			if (!this.layoutSearchFocusTransfer) this.openDesktopSearch();
		});
		scope.registerDomEvent(searchInput, "click", () => this.openDesktopSearch());
		bindSearchInput({
			input: searchInput, session: this.viewStateController.search,
			registerDomEvent: (target, type, listener) => scope.registerDomEvent(target, type, listener),
			onDraftChanged: () => this.invalidateSearchDraft(),
			onQueue: () => this.queueSearchQuery(this.viewStateController.search.draft.text),
			onTextEdited: () => {
				if (!searchInput.value.trim() || !this.desktopSearchOpen) return;
				this.desktopSearchOpen = false;
				this.syncRootState();
			},
			onClose: () => {
				this.closeDesktopSearch();
				if (searchInput === this.desktopSearchInputEl) searchInput.blur();
				else { searchInput.value = ""; this.setSearchQuery(""); }
			},
			onCompositionChanged: composing => {
				this.layoutSearchComposing = composing;
				if (!composing) this.syncLayoutMeasurements();
			},
		});
	}

	private registerCompactSearchInput(searchInput: HTMLInputElement): void { this.registerDesktopSearchInput(searchInput); }

	private invalidateSearchDraft(): void {
		this.cancelCatalogDesktopQuery();
		if (this.activeNav === "favorites") this.cancelFavoriteRequest();
		this.clearSearchDebounce();
		this.catalogDesktopQueryRun++;
		this.catalogDesktopCountRun++;
		this.cancelCatalogDesktopCount();
		this.memoLoadingFingerprint = null;
		if (this.viewStateController.search.requestStatus === "pending") this.viewStateController.search.requestStatus = "idle";
		this.syncSearchControls();
	}

	private closeDesktopSearch(): void {
		if (!this.desktopSearchOpen && !this.compactSearchOpen) return;
		this.desktopSearchOpen = false;
		this.compactSearchOpen = false;
		this.syncRootState();
	}

	private submitSearchDraft(): void {
		const session = this.viewStateController.search;
		this.clearSearchDebounce();
		if (!session.canRewrite) { this.syncSearchControls(); return; }
		this.rememberHistoryBrowsePosition("all");
		const previousNav = this.activeNav;
		const previousViewStateKey = this.getCardFlowViewStateKey();
		this.applyViewStateTransitionEffects(this.viewStateController.setSearchQuery(session.draft.text));
		this.syncSearchInputs();
		this.syncSearchControls();
		this.syncRootState();
		const today = new Date();
		const filter = this.buildCatalogActiveQuery(true, today);
		const result = session.result;
		const canReuseResult = previousNav === this.activeNav && session.requestStatus === "ready" && result?.key === getCatalogQueryKey(filter)
			&& this.isSearchResultCurrent(result)
			&& (this.activeNav === "favorites" ? this.getFavoriteResultCount() !== null : this.catalogDesktopTotalCount !== null);
		// 等价条件沿用已有数据；新查询先建立等待状态，再绘制对应摘要。
		if (canReuseResult) this.commitDesktopSearchResult(filter, result.catalogRevision, result.coverageKey, today);
		else this.refreshCatalogActiveQuery();
		this.renderFilteredListState(previousNav !== this.activeNav, canReuseResult ? "content-change" : this.getCardFlowChangeIntent(previousViewStateKey));
	}

	private syncSearchControls(): void {
		// 菜单隐藏过渡期间也立即退出键盘顺序，移动端固定快捷区域不受影响。
		this.rootEl?.findAll(".knomo-search-menu-option").forEach(element =>
			element.setAttr("tabindex", this.desktopSearchOpen ? "0" : "-1"));
		const session = this.viewStateController.search;
		if (session.result?.searchDate && !session.canApplyDateAction()) {
			this.rootEl?.findAll(".knomo-card-flow [data-search-date-action]").forEach(button => button.setAttr("disabled", ""));
		}
	}

	private commitDesktopSearchResult(filter: CatalogQueryFilter, revision: number, coverageKey: string, today: Date): void {
		this.viewStateController.search.commitResult(filter, revision, coverageKey, {
			source: this.viewStateController.getSearchSourceContext(), sourceFilter: this.viewStateController.getSearchSource(today), today,
			relationRevision: filter.hasReferrers ? this.catalogReadService?.relations.revision : undefined,
			favoriteRevision: this.activeNav === "favorites" ? this.favoriteService?.revision : undefined,
		});
		this.navigatorBridge?.onNavigationStateChanged?.();
	}

	private isSearchResultCurrent(result: NonNullable<KnomoViewStateController["search"]["result"]>): boolean {
		return result.catalogRevision === this.catalogRevision && result.coverageKey === catalogCoverageKey(this.catalogCoverage)
			&& (!result.filter.hasReferrers || (this.catalogStatus.relations?.complete === true
				&& result.relationRevision === this.catalogReadService?.relations.revision))
			&& (this.activeNav !== "favorites" || (this.favoriteService?.status === "ready"
				&& result.favoriteRevision === this.favoriteService.revision));
	}

	private canApplySearchDateAction(): boolean {
		const session = this.viewStateController.search;
		const result = session.result;
		return !!result?.searchDate && !!result.source && session.canApplyDateAction(result) && this.isSearchResultCurrent(result)
			&& result.key === this.getCatalogQueryFingerprint(true)
			&& getSearchSourceKey(result.source) === getSearchSourceKey(this.viewStateController.getSearchSourceContext())
			&& !!this.catalogCoverage && isQueryCovered(this.catalogCoverage, result.filter)
			&& !hasCatalogReadBlocker(this.catalogStatus, this.catalogCoverage)
			&& !this.confirmedDailyMemos?.affectsQueryMembership
			&& (this.activeNav !== "favorites" || this.hasCurrentFavoriteWindow());
	}

	private catalogRefreshWindow: (CatalogRefreshWindow & {
		key: string;
		fullDefaultFeed: boolean;
		olderPage?: { boundary?: string };
		todayPage?: { date: string; items: TimeBuoyTabItem[]; hasMore: boolean };
		beaconPath?: string;
		paginationPause?: { label?: "list.loadMoreUnknown" | "list.loadOlder" };
	}) | null = null;
	private deletePublication: PendingDeletePublication | undefined;
	private confirmedDeleteGeneration: number | undefined;
	private deleteListResult: { key: string; isCurrent: () => Promise<boolean> } | undefined;

	deferDeleteListRefresh(file: TFile, revision: string, settled: Promise<boolean>): void {
		const deletion: PendingDeletePublication = { file, path: file.path, revision,
			checkCatalogVersion: this.catalogReadService.captureMemoListVersionCheck() };
		this.deletePublication = deletion;
		this.deleteListResult = undefined;
		this.confirmedDeleteGeneration = undefined;
		void settled.then(async confirmed => {
			if (this.deletePublication !== deletion) return;
			if (this.trashViewClosed) return;
			const check = this.confirmedDailyFileChecks?.get(deletion.path);
			const awaitingHandoff = this.confirmedDailyMemos?.getRevision(deletion.path) === deletion.revision;
			if ((!check || check === deletion.heldCheck) && (check || awaitingHandoff)) {
				// 发布结束后若仍持有临时展示，重新核对磁盘，补偿未送达的文件事件。
				const validation = this.dailyFileValidationGeneration;
				await this.checkConfirmedDailyFile(deletion.path, false);
				if (validation === this.confirmedDeleteGeneration && this.dailyFileValidationGeneration === validation + 1
					&& !this.confirmedDailyFileChecks?.has(deletion.path)
					&& this.confirmedDailyMemos?.getRevision(deletion.path) === deletion.revision) {
					// 这次复核仅确认原字节仍成立。后续仍须先查询并接纳 Catalog，方可复用。
					this.confirmedDeleteGeneration = this.dailyFileValidationGeneration;
				}
			}
			if (this.deletePublication !== deletion || this.trashViewClosed) return;
			this.deletePublication = undefined;
			if (this.pendingViewRefresh === undefined && !(confirmed && this.isRegularMemoList())) return;
			await this.refresh();
		}).catch(error => this.reportViewRefreshFailure(error, "delete-refresh"));
	}

	private getDeletePublication(change: DailyMemoPresentationChange): PendingDeletePublication | undefined {
		const deletion = this.deletePublication;
		return deletion?.path === change.sourcePath && deletion.revision === change.sourceRevision ? deletion : undefined;
	}

	private isDeleteSourceCurrent(deletion: PendingDeletePublication): boolean {
		const externalRevision = this.externallyInvalidatedDailyRevisions?.get(deletion.path)?.revision;
		return this.deletePublication === deletion && !deletion.superseded
			&& (externalRevision === undefined || externalRevision === deletion.revision)
			&& this.app.vault.getAbstractFileByPath(deletion.path) === deletion.file;
	}

	private isDeleteHandoffCurrent(change: DailyMemoPresentationChange, deletion: PendingDeletePublication | undefined): boolean {
		const check = this.confirmedDailyFileChecks?.get(change.sourcePath);
		const revision = this.externallyInvalidatedDailyRevisions?.get(change.sourcePath)?.revision;
		return (!deletion || this.isDeleteSourceCurrent(deletion)) && (!check || check === deletion?.heldCheck)
			&& (revision === undefined || revision === change.sourceRevision);
	}

	private async shouldDeferDeleteListRefresh(): Promise<boolean> {
		const deletion = this.deletePublication, result = this.viewStateController.search.result, coverage = this.catalogCoverage;
		if (!deletion || !result || !coverage) return false;
		const status = this.catalogStatus, queryRun = this.catalogDesktopQueryRun;
		const matches = () => deletion === this.deletePublication && this.isRegularMemoList() && queryRun === this.catalogDesktopQueryRun
			&& this.viewStateController.search.requestStatus === "ready" && !this.cardFlowError && !this.pageRefreshError
			&& status === this.catalogStatus && result === this.viewStateController.search.result && this.isSearchResultCurrent(result)
			&& (result.key === this.getCatalogQueryFingerprint(false) || result.key === this.getCatalogQueryFingerprint(true));
		// 只暂缓会在旧版本上重读的列表；版本或视图条件变化后仍可正常查询。
		return matches() && await deletion.checkCatalogVersion(result.catalogRevision, coverage, status).catch(() => false) && matches();
	}

	private isRegularMemoList(): boolean {
		return !this.mobileSearchController?.isOpen && (this.activeNav === "all" || this.activeNav === "things" || this.activeNav === "review");
	}

	private getDeleteListResultKey(queryFingerprint: string): string | undefined {
		const result = this.viewStateController.search.result;
		if (this.confirmedDeleteGeneration === undefined || this.confirmedDeleteGeneration !== this.dailyFileValidationGeneration
			|| this.deletePublication || this.trashViewClosed || !this.isRegularMemoList() || this.isPresentationHidden()
			|| this.confirmedDailyMemos?.pending || this.externallyInvalidatedDailyRevisions?.size || this.confirmedDailyFileChecks?.size
			|| this.anchorWrites?.isAnchorWritePending() || this.cardFlowError || this.pageRefreshError
			|| this.viewStateController.search.requestStatus !== "ready" || result?.key !== queryFingerprint
			|| hasCatalogReadBlocker(this.catalogStatus, this.catalogCoverage) || !this.isSearchResultCurrent(result)
			|| (queryFingerprint !== this.getCatalogQueryFingerprint(false) && queryFingerprint !== this.getCatalogQueryFingerprint(true))) return undefined;
		return JSON.stringify([queryFingerprint, this.getCardFlowViewStateKey(), this.catalogDesktopQueryRun, this.memoSourceGeneration,
			this.viewStateController.search.version, this.dailyFileValidationGeneration, this.presentationVisibilityRevision,
			this.catalogRevision, catalogCoverageKey(this.catalogCoverage), this.catalogCursor, this.catalogRefreshWindow,
			formatDatePart(new Date()), this.shouldShowTodayTimeBuoys(), this.catalogTodayTimeBuoys?.todayDate, this.catalogTodayTimeBuoys?.todayCursor]);
	}

	private async isDeleteListResultCurrent(): Promise<boolean> {
		const result = this.deleteListResult;
		const queryFingerprint = this.viewStateController.search.result?.key;
		if (result === undefined || queryFingerprint === undefined) return false;
		const matches = () => result === this.deleteListResult && result.key === this.getDeleteListResultKey(queryFingerprint)
			&& (!this.shouldCountCatalogQuery() || this.catalogDesktopTotalCount !== null || this.catalogDesktopCountController !== null);
		return matches() && await result.isCurrent().catch(() => false) && matches();
	}

	private rememberCatalogRefreshWindow(key: string | null, todayCount = 0): void {
		if (key === null) return;
		const today = this.getCurrentCatalogTodayTimeBuoys();
		this.catalogRefreshWindow = {
			key, memoCount: this.memos.length, todayCount: Math.max(todayCount, this.catalogTodayTimeBuoys?.today.length ?? 0),
			fullDefaultFeed: this.isDefaultListState() && !this.catalogRecentPreview && this.catalogReadState === "ready"
				&& this.catalogCoverage !== null && isCompleteCatalogCoverage(this.catalogCoverage),
			olderPage: this.catalogCursor == null ? undefined : { boundary: this.memos[this.memos.length - 1]?.catalog?.observation.logicalDate },
			todayPage: today?.todayDate ? { date: today.todayDate, items: today.today, hasMore: today.todayCursor != null } : undefined,
			beaconPath: (this.beaconPresentation?.memo ?? this.beaconService?.getSnapshot().memo)?.dailyRef.path,
		};
	}

	private getAcceptedDefaultHistoryWindow() {
		const window = this.catalogRefreshWindow;
		return window?.fullDefaultFeed && this.isDefaultListState() && !this.mobileSearchController?.isOpen && !this.relationsPage?.isOpen
			&& !this.catalogRecentPreview && this.hasAcceptedDefaultCatalogPage()
			&& window.key === this.viewStateController.search.result?.key ? window : undefined;
	}

	private hasHomeWindowSource(window: NonNullable<typeof this.catalogRefreshWindow>, path: string): boolean {
		const beacon = this.beaconService?.getSnapshot();
		if (window.beaconPath === path || beacon?.memo?.dailyRef.path === path || this.beaconPlaceholder?.memo.dailyRef.path === path
			|| beacon?.previousSources?.some(source => source.sourcePath === path)) return true;
		const hasPath = (item: { memo: MemoRecord }) => item.memo.dailyRef.path === path;
		if (window.todayPage?.items.some(hasPath) || this.catalogTodayTimeBuoys?.today.some(hasPath)
			|| this.confirmedTodayTimeBuoys?.some(hasPath) || this.memos.some(memo => memo.dailyRef.path === path)) return true;
		const readonly = this.getReadonlyMemoPresentation();
		for (const memo of readonly?.windowMemos?.values() ?? []) if (memo.dailyRef.path === path) return true;
		for (const item of readonly?.cards.values() ?? []) if (hasPath(item)) return true;
		return false;
	}

	private pauseDefaultHistoryPagination(window: NonNullable<typeof this.catalogRefreshWindow>): void {
		if (window.paginationPause) return;
		// 即时保存可清除旧游标并重绘，按钮沿用暂停开始时的入口。
		const todayHasMore = window.todayPage?.hasMore && window.todayPage.date === formatTimeBuoyDate(new Date());
		window.paginationPause = { label: this.getPageableTodayTimeBuoys() || todayHasMore ? "list.loadMoreUnknown"
			: window.olderPage ? "list.loadOlder" : undefined };
	}

	private async reuseInitialDefaultFeedRead(): Promise<boolean> {
		const read = this.initialDefaultFeedRead;
		this.initialDefaultFeedRead = undefined;
		if (!read) return false;
		const current = () => read.queryRun === this.catalogDesktopQueryRun && this.getAcceptedDefaultHistoryWindow() !== undefined
			&& !this.confirmedDailyFileChecks?.size && !this.externallyInvalidatedDailyRevisions?.size && !this.anchorWrites?.isAnchorWritePending();
		return current() && await read.proof.matchesRevision(read.revision).catch(() => false) && current();
	}

	private async reloadMemos(loadAll: boolean, forceRebuild = false, preserveWindow = false, recent?: CatalogRecentRefresh): Promise<boolean> {
		if (this.mobileSearchController?.isOpen) { await this.mobileSearchController.refreshAppliedResults(); return true; }
		if (this.activeNav === "favorites") return this.loadFavorites();
		const queryDate = recent?.date ?? new Date();
		const acceptedKey = preserveWindow ? this.viewStateController.search.result?.key : undefined;
		const fullKey = this.getCatalogQueryFingerprint(true, queryDate);
		if (acceptedKey !== undefined && acceptedKey === fullKey) loadAll = true;
		let queryFingerprint = this.getCatalogQueryFingerprint(loadAll, queryDate);
		const captureDeleteResult = this.confirmedDeleteGeneration !== undefined && this.confirmedDeleteGeneration === this.dailyFileValidationGeneration
			&& preserveWindow && !forceRebuild && this.isRegularMemoList();
		const checkDeleteResult = captureDeleteResult ? this.catalogReadService.captureMemoListVersionCheck() : undefined;
		let validateDeleteResult: (() => Promise<boolean>) | undefined;
		const savedWindow = this.catalogRefreshWindow;
		const acceptedHistoryWindow = preserveWindow ? this.getAcceptedDefaultHistoryWindow() : undefined;
		const restoreDefaultWindow = acceptedKey !== undefined && this.isDefaultListState() && savedWindow?.key === fullKey;
		const window: CatalogRefreshWindow | undefined = acceptedKey === queryFingerprint || restoreDefaultWindow ? {
			// 即时保存可能暂存不匹配本页的新 Memo，不让它扩大已读取的筛选窗口。
			memoCount: acceptedHistoryWindow?.memoCount ?? Math.max(filterCatalogMemos(this.memos, this.buildCatalogActiveQuery(loadAll, queryDate)).length,
				savedWindow && (savedWindow.key === acceptedKey || restoreDefaultWindow) ? savedWindow.memoCount : 0),
			todayCount: Math.max(this.catalogTodayTimeBuoys?.today.length ?? 0,
				savedWindow && (savedWindow.key === acceptedKey || restoreDefaultWindow) ? savedWindow.todayCount : 0),
		} : undefined;
		const previousQueryFingerprint = this.catalogDesktopQueryFingerprint;
		this.prepareCatalogDesktopQuery(queryFingerprint);
		const controller = this.beginCatalogDesktopQuery();
		const acceptResults = this.prepareCatalogResultAcceptance();
		const queryRun = ++this.catalogDesktopQueryRun;
		const sourceGeneration = this.memoSourceGeneration;
		const searchVersion = this.viewStateController.search.version;
		const visibilityRevision = this.presentationVisibilityRevision;
		const coverageKey = catalogCoverageKey(this.catalogCoverage);
		this.viewStateController.search.beginRequest();
		this.syncSearchControls();
		this.navigatorBridge?.onNavigationStateChanged?.();
		const previousCardFlowKey = this.getCardFlowStateKey();
		const previousMobileSearchKey = this.getMobileSearchStateKey();
		let loaded = false;
		try {
			const load = await this.loadCatalogMemos(loadAll, controller.signal, queryDate, window, recent?.proof);
			controller.signal.throwIfAborted();
			if (this.trashViewClosed || this.isPresentationHidden() || visibilityRevision !== this.presentationVisibilityRevision
				|| !this.isCatalogQueryRunCurrent(queryRun, sourceGeneration, searchVersion)
				|| !this.isCatalogQueryCurrent(queryFingerprint, loadAll)
				|| (this.currentLayout === "mobile" && this.cardFlowEl?.isConnected === false)) {
				return false;
			}
			if (load.isCurrent?.() === false
				|| (!load.isCurrent && coverageKey !== catalogCoverageKey(this.catalogCoverage)
					&& catalogCoverageKey(load.coverage) !== catalogCoverageKey(this.catalogCoverage))) {
				throw new CatalogDiscoveryInvalidatedError();
			}
			const waiting = this.shouldWaitForInitialCatalogLoad(load);
			if (acceptedHistoryWindow && acceptedHistoryWindow === this.getAcceptedDefaultHistoryWindow() && !forceRebuild
				&& acceptedHistoryWindow.key === queryFingerprint && (waiting || load.recentPreview)
				&& load.coverage.configurationComplete !== false && load.coverage.kind !== "rebuilding" && this.catalogCoverage?.kind !== "rebuilding"
				&& load.status.scan?.state === "scanning" && load.status.scan.failedFileCount === 0
				&& ![...(this.confirmedDailyFileChecks?.values() ?? [])].some(check => check.state !== "checking")
				&& !hasCatalogReadBlocker(load.status, load.coverage)) {
				acceptResults(false, load.isOutsideRecent);
				this.viewStateController.search.requestStatus = "ready";
				// 磁盘复核已经撤权的卡片仍留在原位，覆盖进度不能换掉已接纳的列表版本和游标。
				this.pauseDefaultHistoryPagination(acceptedHistoryWindow);
				this.catalogCoverage = load.coverage;
				this.catalogStatus = load.status;
				this.clearLoadingIndicators("cards");
				this.syncSearchControls();
				this.renderHistoryLoadMore();
				return true;
			}
			const retainRelations = this.isReferrerQuery() && load.status.relations?.complete === false
				&& this.hasCommittedCatalogDesktopQuery && this.memos.length > 0 && previousQueryFingerprint === queryFingerprint;
			acceptResults(!waiting && !retainRelations, load.isOutsideRecent);
			if (savedWindow) savedWindow.paginationPause = undefined;
			if (load.previewFromDate !== undefined) this.recentCatalogCheckedDate = load.previewFromDate;
			this.applyCatalogMemoLoad(waiting ? { ...load, nextCursor: null, readState: "history_building" } : load);
			if (waiting) {
				if (this.isDefaultListState()) {
					if (this.catalogRecentPreview && load.waitForHistory && (!load.isCurrent || !load.fullHistoryLoaded)) {
						this.memos = this.confirmedDailyMemos?.merge([], this.buildCatalogActiveQuery(false, queryDate, load.previewFromDate)) ?? [];
						this.catalogRecentPreview = false;
						if (load.previewFromDate === undefined) this.recentCatalogCheckedDate = null;
						this.hasCommittedCatalogDesktopQuery = false;
					}
					this.catalogDefaultWaiting = !this.hasAcceptedDefaultCatalogPage();
				}
				if (!this.hasCommittedCatalogDesktopQuery && !this.hasVisibleConfirmedMemoPresentation()) this.memos = [];
				this.viewStateController.search.requestStatus = this.viewStateController.search.result === null ? "idle" : "ready";
				this.cardFlowError = null;
				this.filteredMemosCache = null;
				this.renderUiState();
				return true;
			}
			const committedFilter = this.buildCatalogActiveQuery(load.fullHistoryLoaded ?? loadAll, queryDate, load.previewFromDate);
			if (load.fullHistoryLoaded !== undefined) {
				loadAll = load.fullHistoryLoaded;
				queryFingerprint = this.getCatalogQueryFingerprint(loadAll, queryDate, load.previewFromDate);
				this.catalogDesktopQueryFingerprint = queryFingerprint;
			}
			if (!retainRelations) this.memos = load.memos;
			else this.catalogCursor = null;
			// 只在接受结果时一起提交分组快照，刷新等待或失败期间保留旧标题。
			this.beyondTodayContext = this.activeNav === "review" ? createBeyondTodayContext(queryDate) : null;
			this.catalogRecentPreview = load.recentPreview === true;
			this.catalogDefaultWaiting = false;
			if (!retainRelations) this.commitDesktopSearchResult(committedFilter, load.catalogRevision, catalogCoverageKey(load.coverage), queryDate);
			else this.viewStateController.search.requestStatus = "ready";
			// 历史暂时不可读时可更新近期页，完整窗口的深度留给恢复时使用。
			if (!retainRelations && !(this.catalogRecentPreview && restoreDefaultWindow)) {
				this.rememberCatalogRefreshWindow(queryFingerprint, window?.todayCount);
			}
			const immediateTotalCount = this.getImmediateCatalogTotalCount(load);
			this.catalogDesktopTotalCount = immediateTotalCount ?? (previousQueryFingerprint === queryFingerprint
				&& isQueryCovered(load.coverage, committedFilter) ? this.catalogDesktopTotalCount : null);
			this.hasCommittedCatalogDesktopQuery = true;
			const fullProof = this.recentCatalogRefresh?.fullProof;
			if (fullProof && load.fullHistoryLoaded && !forceRebuild && this.isDefaultListState()) {
				// 首查已接纳时，收尾刷新仍需核对版本，但无需再读取同一页正文。
				this.initialDefaultFeedRead = { proof: fullProof, revision: load.catalogRevision, queryRun };
			}
			this.cardFlowError = null;
			if (!load.isOutsideRecent || !this.confirmedDailyFileChecks?.size) this.pageRefreshError = null;
			this.syncPageFeedback();
			this.filteredMemosCache = null;
			this.retainMemoCardPreviews();
			if (forceRebuild) {
				this.resetVisibleMemos();
			}
			if (immediateTotalCount === null && this.shouldCountCatalogQuery()) {
				void this.refreshCatalogDesktopTotalCount({
					loadAll,
					queryFingerprint,
					queryRun,
					sourceGeneration,
					catalogRevision: load.catalogRevision,
				});
			}
			if (checkDeleteResult) {
				const { catalogRevision, coverage, status } = load;
				validateDeleteResult = () => checkDeleteResult(catalogRevision, coverage, status);
			}
			loaded = true;
		} catch (error) {
			if (!controller.signal.aborted && this.isReferrerQuery()
				&& (error instanceof CatalogDiscoveryInvalidatedError || error instanceof MemoRelationsChangedError)) this.queueRelationQueryRefresh(queryFingerprint, true);
			if (controller.signal.aborted || error instanceof CatalogQueryCancelledError
				|| error instanceof CatalogDiscoveryInvalidatedError || error instanceof MemoRelationsChangedError) {
				if (!this.trashViewClosed && this.isCatalogQueryRunCurrent(queryRun, sourceGeneration, searchVersion)) {
					this.viewStateController.search.requestStatus = this.viewStateController.search.result === null ? "idle" : "ready";
					this.initialCatalogQueryPending = false;
					this.clearLoadingIndicators("cards");
					if (!this.hasCommittedCatalogDesktopQuery && !this.hasConfirmedMemoPresentation && !this.hasReadonlyMemoPresentation()) this.renderUiState();
					this.syncSearchControls();
					if (!controller.signal.aborted && error instanceof CatalogDiscoveryInvalidatedError) this.queueRecentCatalogPreview(true);
				}
				return false;
			}
			if (!this.isCatalogQueryRunCurrent(queryRun, sourceGeneration, searchVersion)
				|| !this.isCatalogQueryCurrent(queryFingerprint, loadAll)) {
				return false;
			}
			if (this.syncCatalogStorageRestriction()) {
				this.viewStateController.search.requestStatus = this.viewStateController.search.result === null ? "idle" : "ready";
				this.renderUiState();
				return false;
			}
			if (this.isReferrerQuery()) {
				this.catalogDesktopTotalCount = null; this.catalogDesktopCountPresentation = null;
				const key = JSON.stringify([queryFingerprint, this.catalogRevision, catalogCoverageKey(this.catalogCoverage)]);
				const recover = this.relationQueryFailureKey !== key;
				this.catalogStatus = { ...this.catalogStatus, relations: { complete: false, failed: !recover } };
				if (recover) { this.relationQueryFailureKey = key; this.queueRelationQueryRefresh(queryFingerprint); }
				this.viewStateController.search.requestStatus = this.viewStateController.search.result ? "ready" : "idle";
				this.renderUiState(); return false;
			}
			const message = formatServiceError(error, t("empty.cardFlowFailed"));
			this.catalogDesktopTotalCount = null;
			this.catalogDesktopCountPresentation = null;
			this.viewStateController.search.requestStatus = "failed";
			if (!this.hasCommittedCatalogDesktopQuery && !this.confirmedDailyMemos?.pending && this.memos.length === 0 && !this.hasReadonlyMemoPresentation()) {
				this.memos = [];
				this.retainMemoCardPreviews();
				this.cardFlowError = message;
			}
			if (!this.cardFlowError) this.reportViewRefreshFailure(error, "query");
		} finally {
			if (this.catalogDesktopQueryController === controller) {
				this.catalogDesktopQueryController = null;
				this.initialCatalogQueryPending = false;
			}
			this.navigatorBridge?.onNavigationStateChanged?.();
		}
		this.renderUiState({
			renderCardFlow: false,
			renderMobileSearchResults: false,
		});
		if (forceRebuild) {
			this.forceRebuildCardFlow();
			this.renderMobileSearchResults();
		} else {
			this.renderCardFlowIfChanged(previousCardFlowKey);
			this.renderMobileSearchResultsIfChanged(previousMobileSearchKey);
		}
		if (loaded && this.activeNav === "record-stats"
			&& this.catalogCoverage !== null && isCompleteCatalogCoverage(this.catalogCoverage)) {
			void this.prepareRecordStats();
		} else if (!loaded && this.activeNav === "record-stats") {
			this.recordStatsService.fail(this.cardFlowError ?? t("recordStats.error.desc"));
			this.renderCardFlow();
		}
		if (validateDeleteResult) {
			const key = this.getDeleteListResultKey(queryFingerprint);
			if (key !== undefined) this.deleteListResult = { key, isCurrent: validateDeleteResult };
		}
		if (loaded && this.timeBuoyViewController && this.shouldShowTodayTimeBuoys() && !this.catalogRecentPreview) {
			void this.refreshDefaultTodayTimeBuoys(window?.todayCount ?? 0);
		}
		return loaded;
	}

	private async refreshCatalogSyncState(): Promise<void> {
		await this.onRefreshCatalogProtocolState?.();
		await this.memoCommandService.refreshLocalCatalog();
		await this.onForceRefreshViews();
	}

	private async loadCatalogMemos(loadAll: boolean, signal?: AbortSignal, queryDate = new Date(), window?: CatalogRefreshWindow, refreshProof?: CatalogRecentRefresh["proof"]): Promise<CatalogMemoLoad> {
		for (let attempt = 0; ; attempt++) {
			const coverageKey = catalogCoverageKey(this.catalogCoverage);
			try {
				const load = await this.loadCatalogMemoSnapshot(loadAll, signal, queryDate, window, refreshProof);
				signal?.throwIfAborted();
				if (!load.isCurrent && coverageKey !== catalogCoverageKey(this.catalogCoverage)
					&& catalogCoverageKey(load.coverage) !== catalogCoverageKey(this.catalogCoverage)) throw new CatalogDiscoveryInvalidatedError();
				return load;
			} catch (error) {
				signal?.throwIfAborted();
				if (!(error instanceof CatalogDiscoveryInvalidatedError)) throw error;
				// 索引正常前进时最多重读三次；仍失效交回后续刷新，不把等待画成失败。
				if (attempt === 2) throw error;
			}
		}
	}

	private async loadCatalogMemoSnapshot(loadAll: boolean, signal: AbortSignal | undefined, queryDate: Date, window?: CatalogRefreshWindow, refreshProof?: CatalogRecentRefresh["proof"]): Promise<CatalogMemoLoad> {
		signal?.throwIfAborted();
		const defaultFeed = this.isDefaultListState();
		const proof = refreshProof ?? (defaultFeed ? this.catalogReadService?.captureDefaultFeedSnapshot?.() : undefined);
		if (refreshProof && (!defaultFeed || !refreshProof.isCurrent())) throw new CatalogDiscoveryInvalidatedError();
		if (proof === null) {
			const coverage = this.catalogCoverage ?? { kind: "partial", coveredFromDate: null, pendingFileCount: 0,
				coveredFileCount: 0, totalFileCount: 0 } satisfies CatalogCoverage;
			return { waitForHistory: true, memos: [], nextCursor: null, coverage,
				readState: "history_building", status: this.catalogReadService.getDefaultFeedWaitStatus(coverage), catalogRevision: this.catalogRevision };
		}
		const recentQuery = proof?.coverage === "recent";
		const previewFromDate = proof?.fromDate ?? undefined;
		const isOutsideRecent = recentQuery ? proof.isOutsideRecent : undefined;
		const historyWindow = window ? this.getAcceptedDefaultHistoryWindow() : undefined;
		const fullHistoryLoaded = proof === undefined ? defaultFeed || loadAll : !recentQuery;
		const filter = this.buildCatalogActiveQuery(fullHistoryLoaded, queryDate, previewFromDate);
		let page = await this.queryCatalogFeature({
			...filter,
			limit: CATALOG_PAGE_SIZE,
			cursor: null,
		}, signal, isOutsideRecent);
		signal?.throwIfAborted();
		this.assertCatalogPageAvailable(page);
		const recentPreview = recentQuery && page.items.length > 0;
		const waitForHistory = proof === undefined ? undefined : (fullHistoryLoaded
			? proof.coverage !== "full" || page.readState !== "ready" || !isCompleteCatalogCoverage(page.coverage)
			: !recentPreview);
		const items = [...page.items];
		if (!recentQuery && !waitForHistory && window && page.nextCursor !== null && items.length < window.memoCount) {
			const revision = page.catalogRevision;
			const coverageKey = catalogCoverageKey(page.coverage);
			const cursors = new Set<string>();
			// 只补齐原来已读取的窗口。旧 cursor 属于旧快照，从新首批开始逐页重读。
			while (page.nextCursor !== null && items.length < window.memoCount && page.status.relations?.complete !== false) {
				const cursor = page.nextCursor;
				const key = JSON.stringify(cursor);
				if (cursors.has(key)) throw new CatalogDiscoveryInvalidatedError();
				cursors.add(key);
				page = await this.queryCatalogFeature({ ...filter, limit: CATALOG_PAGE_SIZE, cursor }, signal);
				signal?.throwIfAborted();
				this.assertCatalogPageAvailable(page);
				if (page.catalogRevision !== revision || catalogCoverageKey(page.coverage) !== coverageKey) {
					throw new CatalogDiscoveryInvalidatedError();
				}
				items.push(...page.items);
			}
		}
		if (proof && (!proof.isCurrent() || ((recentQuery || historyWindow?.paginationPause) && !await proof.matchesRevision(page.catalogRevision))
			|| (recentQuery && historyWindow && this.catalogReadService.captureDefaultFeedSnapshot()?.coverage === "full"))) {
			throw new CatalogDiscoveryInvalidatedError();
		}
		const memos = items.map(toCatalogMemoView);
		const projected = this.confirmedDailyMemos?.merge(memos, filter) ?? memos;
		return {
			isCurrent: proof?.isCurrent,
			isOutsideRecent,
			waitForHistory,
			recentPreview,
			previewFromDate,
			fullHistoryLoaded,
			memos: recentPreview ? projected.slice(0, CATALOG_PAGE_SIZE) : projected,
			nextCursor: recentQuery ? null : page.nextCursor,
			coverage: page.coverage,
			readState: page.readState,
			status: page.status,
			catalogRevision: page.catalogRevision,
		};
	}

	private shouldWaitForInitialCatalogLoad(load: CatalogMemoLoad): boolean {
		if (load.waitForHistory !== undefined && this.isDefaultListState()) return load.waitForHistory;
		return !this.hasVisibleConfirmedMemoPresentation() && !this.hasCommittedCatalogDesktopQuery
			&& (load.readState === "history_building" || load.coverage.configurationComplete === false);
	}

	private hasVisibleConfirmedMemoPresentation(): boolean {
		return this.hasConfirmedMemoPresentation && (this.getFilteredMemos().length > 0 || this.getTodayTimeBuoyItems().length > 0);
	}

	private hasReadonlyMemoPresentation(): boolean {
		return !!this.cardFlowEl?.querySelector("[data-knomo-readonly-transition]");
	}

	private applyCatalogMemoLoad(load: CatalogMemoLoad): void {
		if (this.catalogTodayTimeBuoys?.todayRevision !== load.catalogRevision) this.catalogTodayTimeBuoys = null;
		this.catalogCursor = load.nextCursor;
		this.catalogCoverage = load.coverage;
		this.catalogReadState = load.readState;
		this.catalogStatus = load.status;
		if (load.status.relations?.complete === false) this.catalogDesktopCountPresentation = null;
		this.catalogRevision = load.catalogRevision;
		this.syncRecordStatsSource();
	}

	private getImmediateCatalogTotalCount(load: CatalogMemoLoad): number | null {
		if (load.recentPreview || this.confirmedDailyMemos?.affectsQueryMembership || load.status.relations?.complete === false) return null;
		return load.nextCursor === null && isQueryCovered(load.coverage, this.viewStateController.search.result?.filter ?? this.buildCatalogActiveQuery(true))
			? load.memos.length
			: null;
	}

	private async refreshCatalogDesktopTotalCount(options: {
		loadAll: boolean;
		queryFingerprint: string;
		queryRun: number;
		sourceGeneration: number;
		catalogRevision: number;
	}): Promise<void> {
		const countRun = ++this.catalogDesktopCountRun;
		this.cancelCatalogDesktopCount();
		const controller = new AbortController();
		this.catalogDesktopCountController = controller;
		const coverageKey = catalogCoverageKey(this.catalogCoverage);
		let accepted = false;
		try {
			const result = await this.countCatalogFeature(options.loadAll, controller.signal);
			if (options.sourceGeneration !== this.memoSourceGeneration
				|| controller.signal.aborted
				|| options.queryRun !== this.catalogDesktopQueryRun
				|| countRun !== this.catalogDesktopCountRun
				|| !this.isCatalogQueryCurrent(options.queryFingerprint, options.loadAll)
				|| result.catalogRevision !== options.catalogRevision
				|| (this.catalogCoverage != null && catalogCoverageKey(result.coverage) !== catalogCoverageKey(this.catalogCoverage))
				|| !result.complete
				|| result.count === null) {
				return;
			}
			const previousCardFlowKey = this.getCardFlowStateKey();
			this.catalogDesktopTotalCount = result.count;
			accepted = true;
			this.syncSearchControls();
			this.renderCardFlowIfChanged(previousCardFlowKey);
		} catch (error) {
			if (!controller.signal.aborted) logContinuationFailure("search", "count", error, options.queryRun);
		} finally {
			if (this.catalogDesktopCountController === controller) {
				const ownsPresentation = !accepted && !controller.signal.aborted && !this.trashViewClosed
					&& options.sourceGeneration === this.memoSourceGeneration && options.queryRun === this.catalogDesktopQueryRun
					&& coverageKey === catalogCoverageKey(this.catalogCoverage)
					&& this.isCatalogQueryCurrent(options.queryFingerprint, options.loadAll);
				const previousCardFlowKey = ownsPresentation ? this.getCardFlowStateKey() : null;
				this.catalogDesktopCountController = null;
				if (ownsPresentation) {
					this.catalogDesktopTotalCount = null;
					this.catalogDesktopCountPresentation = null;
					this.renderCardFlowIfChanged(previousCardFlowKey!);
				}
			}
		}
	}

	private cancelCatalogDesktopCount(): void {
		this.catalogDesktopCountController?.abort();
		this.catalogDesktopCountController = null;
	}

	private countCatalogFeature(loadAll: boolean, signal?: AbortSignal): Promise<CatalogMemoCountResult> {
		return this.getCatalogReadService().count(this.buildCatalogActiveQuery(loadAll), signal);
	}

	private shouldCountCatalogQuery(): boolean {
		if (this.confirmedDailyMemos?.affectsQueryMembership) return false;
		return this.activeNav === "things" || this.activeNav === "review"
			|| (this.recordStatsSearchFilter !== null && this.recordStatsSearchFilter !== undefined)
			|| (this.activeTagKey !== null && this.activeTagKey !== undefined)
			|| (typeof this.searchQuery === "string" && this.searchQuery.trim().length > 0)
			|| (this.searchDateFilter !== null && this.searchDateFilter !== undefined)
			|| (this.scopeFilter !== undefined && this.scopeFilter !== "all");
	}

	private async refreshDefaultTodayTimeBuoys(windowCount: number): Promise<void> {
		if (this.trashViewClosed || this.isPresentationHidden() || this.mobileSearchController?.isOpen) return;
		const proof = this.catalogReadService?.captureDefaultFeedSnapshot?.();
		if (proof !== undefined && proof?.coverage !== "full") return;
		const controller = new AbortController();
		this.catalogTodayRequest?.abort();
		this.catalogTodayRequest = controller;
		const { signal } = controller;
		const queryRun = this.catalogDesktopQueryRun, revision = this.catalogRevision;
		const sourceGeneration = this.memoSourceGeneration, searchVersion = this.viewStateController.search.version;
		const sourcesCurrent = this.prepareCatalogResultAcceptance();
		const isCurrent = () => !signal.aborted && !this.trashViewClosed && !this.isPresentationHidden()
			&& !this.mobileSearchController?.isOpen && this.shouldShowTodayTimeBuoys()
			&& this.isCatalogQueryRunCurrent(queryRun, sourceGeneration, searchVersion)
			&& this.catalogRevision === revision && proof?.isCurrent() !== false;
		try {
			let today = await this.readCurrentFeatureWindow(() => this.timeBuoyViewController.prepareTodayOnly(undefined, signal));
			const day = today.todayDate;
			const accepts = (snapshot: TodayTimeBuoySnapshot) => snapshot.todayValid && snapshot.todayRevision === revision
				&& snapshot.todayDate === day && day === formatTimeBuoyDate(new Date()) && isCurrent();
			const cursors = new Set<string>();
			while (accepts(today) && today.todayCursor && today.today.length < windowCount) {
				const cursor = today.todayCursor, key = JSON.stringify(cursor);
				if (cursors.has(key)) return;
				cursors.add(key);
				const next = await this.timeBuoyViewController.prepareTodayOnly(cursor, signal);
				if (!accepts(next)) return;
				today = { ...next, today: [...today.today, ...next.today] };
			}
			if (!accepts(today)) return;
			if (proof && (!await proof.matchesRevision(revision) || !accepts(today))) return;
			sourcesCurrent(false);
			const previousKey = this.getCardFlowStateKey();
			this.catalogTodayTimeBuoys = today;
			this.catalogFailedTodayCursor = undefined;
			this.catalogTodayIsCurrent = proof?.isCurrent;
			if (!this.confirmedDailyMemos?.pending) this.confirmedTodayTimeBuoys = [];
			this.rememberCatalogRefreshWindow(this.catalogDesktopQueryFingerprint);
			this.renderCardFlowIfChanged(previousKey);
		} catch (error) {
			if (isCurrent() && !(error instanceof CatalogDiscoveryInvalidatedError) && !(error instanceof CatalogQueryCancelledError)) {
				logContinuationFailure("view", "today-time-buoys", error);
			}
		} finally {
			if (this.catalogTodayRequest === controller) this.catalogTodayRequest = undefined;
		}
	}

	updateCatalogProgress(coverage: CatalogCoverage, scan?: CatalogScanSnapshot, feedBoundary = false): void {
		if (feedBoundary) {
			this.queueRecentCatalogPreview();
			return;
		}
		const previousAttention = scan ? JSON.stringify(getCatalogReadStatusHeaders({ status: this.catalogStatus, coverage: this.catalogCoverage })) : "";
		const wasBlocked = scan && hasCatalogReadBlocker(this.catalogStatus, this.catalogCoverage);
		const wasComplete = this.catalogCoverage != null && isCompleteCatalogCoverage(this.catalogCoverage);
		if (scan) this.catalogStatus = {
			...this.catalogStatus, ...this.catalogReadService?.getDefaultFeedWaitStatus?.(coverage), scan,
		};
		const previousCoverageKey = catalogCoverageKey(this.catalogCoverage);
		this.catalogCoverage = { ...coverage };
		if (scan) {
			this.queueRecentCatalogPreview();
			if (this.activeNav === "shuffleDay" && (scan.state !== "scanning" || isCompleteCatalogCoverage(coverage))) {
				this.shuffleDayController.resumeWaitingSelection();
			}
		}
		this.mobileSearchController?.updateCatalogProgress(coverage);
		const attentionChanged = scan && previousAttention !== JSON.stringify(getCatalogReadStatusHeaders({ status: this.catalogStatus, coverage: this.catalogCoverage }));
		const waitingChanged = scan && ((!this.hasCommittedCatalogDesktopQuery && !this.hasConfirmedMemoPresentation) || this.activeNav === "record-stats")
			&& wasBlocked !== hasCatalogReadBlocker(this.catalogStatus, this.catalogCoverage);
		const recordStatsSourceChanged = this.syncRecordStatsSource();
		if (scan && (attentionChanged || waitingChanged) && !this.trashViewClosed) {
			this.renderCardFlow();
			this.renderMobileSearchResults();
		}
		if (this.activeNav === "record-stats" && !this.trashViewClosed) {
			const coverageComplete = isCompleteCatalogCoverage(coverage);
			const countCoverageChanged = coverageComplete && previousCoverageKey !== catalogCoverageKey(coverage);
			if (!(attentionChanged || waitingChanged) && (recordStatsSourceChanged || countCoverageChanged)) this.renderCardFlow();
			if (recordStatsSourceChanged && coverageComplete) {
				this.recordStatsPreparationController.schedulePreparation({
					isPreparedForSource: (source) => this.recordStatsService.isPreparedForSource(source),
					prepare: () => { void this.prepareRecordStats(); },
				});
			}
		}
		const complete = isCompleteCatalogCoverage(coverage);
		if (!complete) {
			this.cancelCatalogDesktopCount();
			const hadDesktopTotalCount = typeof this.catalogDesktopTotalCount === "number";
			const previousDesktopCount = this.catalogDesktopTotalCount;
			if (!isQueryCovered(coverage, this.viewStateController.search.result?.filter ?? this.buildCatalogActiveQuery(true))) this.catalogDesktopTotalCount = null;
			this.catalogDesktopCountRun += 1;
			if (hadDesktopTotalCount && ["all", "things", "review"].includes(this.activeNav)
				&& this.getCatalogPresentationTotalCount() !== previousDesktopCount) this.renderCardFlow();
			if (wasComplete && this.libraryIndexRequest) this.libraryIndexRun += 1;
		}
		if (this.getPublishedLibraryIndexes() === null && (attentionChanged || wasComplete !== complete
			|| (scan && wasBlocked !== hasCatalogReadBlocker(this.catalogStatus, coverage)))) {
			this.renderStats();
			this.renderTags();
		}
	}

	private queueRecentCatalogPreview(retry = false): void {
		const wantsPreview = () => !this.trashViewClosed && !this.isPresentationHidden() && this.isDefaultListState()
			&& !this.hasAcceptedDefaultCatalogPage() && !this.mobileSearchController?.isOpen
			&& !this.randomDayOpen && !this.relationsPage?.isOpen;
		if (!this.catalogReadService?.captureDefaultFeedSnapshot || !wantsPreview()) return;
		const getUncheckedRange = () => {
			const proof = this.catalogReadService.captureDefaultFeedSnapshot();
			// 暖索引的完整覆盖落盘后直接唤醒首查，沿用同一个在途刷新。
			if (proof?.coverage === "full" && this.catalogCoverage && isCompleteCatalogCoverage(this.catalogCoverage)) return "full";
			const fromDate = proof?.fromDate ?? null;
			if (fromDate === null) this.recentCatalogCheckedDate = null;
			return this.recentCatalogCheckedDate === fromDate ? null : fromDate;
		};
		if (getUncheckedRange() === null) return;
		if (this.recentCatalogRefresh) {
			if (retry) this.recentCatalogRefresh.retry = true;
			return;
		}
		const request: CatalogProgressRefresh = this.recentCatalogRefresh = { retry: false };
		const sourceGeneration = this.memoSourceGeneration, searchVersion = this.viewStateController.search.version;
		const ownsRequest = () => sourceGeneration === this.memoSourceGeneration && searchVersion === this.viewStateController.search.version;
		const getCurrentUncheckedRange = () => wantsPreview() && ownsRequest() ? getUncheckedRange() : null;
		let requestedRange: string | null = null;
		void Promise.resolve(this.memoLoadingPromise).then(async previous => {
			requestedRange = getCurrentUncheckedRange();
			if (requestedRange === null) return;
			if (requestedRange === "full") request.fullProof = this.catalogReadService.captureDefaultFeedSnapshot() ?? undefined;
			request.retry = false;
			await this.refresh();
			// 只合并一次补查。之后的通知可以开启新一轮，持续失效时不会自行空转。
			if (!retry && previous !== false && request.retry && getCurrentUncheckedRange() === requestedRange) await this.refresh();
		}).catch(error => this.reportViewRefreshFailure(error, "catalog-progress"))
			.finally(() => {
				if (this.recentCatalogRefresh !== request) return;
				this.recentCatalogRefresh = undefined;
				const nextRange = wantsPreview() ? getUncheckedRange() : null;
				if (nextRange !== null && (!ownsRequest() || (requestedRange !== null && nextRange !== requestedRange))) {
					this.queueRecentCatalogPreview();
				}
			});
	}

	private hasAcceptedDefaultCatalogPage(): boolean {
		const key = this.viewStateController.search.result?.key;
		return this.hasCommittedCatalogDesktopQuery && key !== undefined
			&& key === this.getCatalogQueryFingerprint(!this.catalogRecentPreview);
	}

	private getPageableTodayTimeBuoys(): TodayTimeBuoySnapshot | undefined {
		const today = this.getCurrentCatalogTodayTimeBuoys();
		if (today?.todayCursor != null
			&& (today.todayCursor !== this.catalogFailedTodayCursor || !this.hasOrdinaryCatalogPage())) return today;
	}

	private async loadNextCatalogPage(): Promise<boolean> {
		if (this.trashViewClosed || this.isPresentationHidden()) return false;
		if (this.viewStateController.search.requestStatus === "pending") return false;
		if (this.catalogLoadingNextPage) return false;
		const historyWindow = this.getAcceptedDefaultHistoryWindow();
		if (historyWindow?.paginationPause) return false;
		const proof = historyWindow ? this.catalogReadService?.captureDefaultFeedSnapshot?.() : undefined;
		const historyUnavailable = proof !== undefined && proof?.coverage !== "full";
		const today = this.getPageableTodayTimeBuoys();
		if (!today && !this.hasOrdinaryCatalogPage()) return false;
		if (historyUnavailable || this.externallyInvalidatedDailyRevisions?.size
			|| this.confirmedDailyFileChecks?.size) return this.reloadMemos(false, false, true);
		if (today?.todayCursor != null) {
			const queryRun = this.catalogDesktopQueryRun;
			const controller = this.beginCatalogDesktopQuery();
			const acceptSource = this.prepareCatalogResultAcceptance();
			this.catalogLoadingNextPage = true;
			try {
				const next = await this.timeBuoyViewController.prepareTodayOnly(today.todayCursor, controller.signal);
				controller.signal.throwIfAborted();
				if (this.trashViewClosed || this.isPresentationHidden() || queryRun !== this.catalogDesktopQueryRun) return false;
				if (proof?.isCurrent() === false) return this.reloadMemos(false, false, true);
				if (this.getCurrentCatalogTodayTimeBuoys() !== today) return false;
				if (next.todayError instanceof CatalogDiscoveryInvalidatedError
					|| (next.todayValid && next.todayRevision !== today.todayRevision)) return this.reloadMemos(false, false, true);
				if (next.todayValid && next.todayDate === today.todayDate) {
					acceptSource(false);
					this.catalogTodayTimeBuoys = { ...next, today: [...today.today, ...next.today] };
					this.catalogFailedTodayCursor = undefined;
					this.rememberCatalogRefreshWindow(this.catalogDesktopQueryFingerprint);
					this.renderCardFlow();
					this.renderNextCardBatch(this.renderGeneration);
					return true;
				}
				this.catalogFailedTodayCursor = today.todayCursor;
				if (next.todayError != null) logContinuationFailure("view", "today-time-buoy-page", next.todayError);
			} catch (error) {
				if (controller.signal.aborted || error instanceof CatalogQueryCancelledError || error instanceof CatalogDiscoveryInvalidatedError) return false;
				throw error;
			} finally {
				if (this.catalogDesktopQueryController === controller) {
					this.catalogDesktopQueryController = null;
					this.catalogLoadingNextPage = false;
				}
			}
		}
		if (!this.hasOrdinaryCatalogPage()) return false;
		const queryDate = new Date();
		const queryFingerprint = this.getCatalogQueryFingerprint(true, queryDate);
		if (queryFingerprint !== this.catalogDesktopQueryFingerprint) {
			return this.reloadMemos(true, true);
		}
		const queryRun = this.catalogDesktopQueryRun;
		const coverageKey = catalogCoverageKey(this.catalogCoverage);
		const controller = this.beginCatalogDesktopQuery(false);
		this.catalogLoadingNextPage = true;
		const acceptResults = this.prepareCatalogResultAcceptance();
		try {
			const page = await this.queryCatalogFeature({
				...this.buildCatalogActiveQuery(true, queryDate),
				limit: CATALOG_PAGE_SIZE,
				cursor: this.catalogCursor,
			}, controller.signal);
			controller.signal.throwIfAborted();
			if (this.trashViewClosed || this.isPresentationHidden() || queryRun !== this.catalogDesktopQueryRun
				|| !this.isCatalogQueryCurrent(queryFingerprint, true)) return false;
			if (proof?.isCurrent() === false || page.invalidated
				|| (coverageKey !== catalogCoverageKey(this.catalogCoverage) && catalogCoverageKey(page.coverage) !== catalogCoverageKey(this.catalogCoverage))) {
				if (this.isReferrerQuery()) {
					this.catalogCursor = null; this.catalogDesktopTotalCount = null; this.catalogDesktopCountPresentation = null;
					this.catalogStatus = { ...this.catalogStatus, relations: { complete: false, failed: false, stale: true } };
					this.syncRelationResultCount(); this.queueRelationQueryRefresh(queryFingerprint, true); return false;
				}
				return this.reloadMemos(false, false, true);
			}
			this.assertCatalogPageAvailable(page);
			acceptResults();
			const byRenderKey = new Map(this.memos.map((memo) => [getMemoRenderKey(memo), memo]));
			for (const memo of page.items.map(toCatalogMemoView)) byRenderKey.set(getMemoRenderKey(memo), memo);
			this.memos = this.confirmedDailyMemos?.merge([...byRenderKey.values()], this.buildCatalogActiveQuery(true, queryDate))
				?? mergeCatalogMemoPages([...byRenderKey.values()]);
			this.catalogCursor = page.nextCursor;
			this.catalogCoverage = page.coverage;
			this.catalogReadState = page.readState;
			this.catalogStatus = page.status;
			this.catalogRevision = page.catalogRevision;
			this.commitDesktopSearchResult(this.buildCatalogActiveQuery(true, queryDate), page.catalogRevision, catalogCoverageKey(page.coverage), queryDate);
			this.rememberCatalogRefreshWindow(queryFingerprint);
			this.syncRecordStatsSource();
			this.filteredMemosCache = null;
			// 分页保留已渲染正文的高度，避免异步 Markdown 重建使滚动位置被压回顶部。
			this.renderCardFlow();
			if (!(Platform.isMobile && this.composerOpen)) {
				this.renderNextCardBatch(this.renderGeneration);
			}
			return true;
		} catch (error) {
			if (controller.signal.aborted || error instanceof CatalogQueryCancelledError) return false;
			if (this.isReferrerQuery() && (error instanceof MemoRelationsChangedError || error instanceof CatalogDiscoveryInvalidatedError)) {
				this.catalogCursor = null; this.catalogDesktopTotalCount = null; this.catalogDesktopCountPresentation = null;
				this.syncRelationResultCount(); this.queueRelationQueryRefresh(queryFingerprint, true); return false;
			}
			throw error;
		} finally {
			if (this.catalogDesktopQueryController === controller) {
				this.catalogDesktopQueryController = null;
				this.catalogLoadingNextPage = false;
			}
		}
	}

	private getMobileSearchCollection(): "things" | "favorites" | undefined {
		if (this.activeNav === "things" || this.activeNav === "favorites") return this.activeNav;
		if (this.activeNav !== "record-stats" || !this.mobileSearchController?.isOpen) return undefined;
		const type = this.mobileRecordStatsSearchFilter?.type;
		return type === "things" || type === "favorites" ? type : undefined;
	}

	private getMainFavoriteSort(): FavoriteSort | undefined {
		return this.activeNav === "favorites" && this.recordStatsSearchFilter?.type !== "favorites" ? this.favoriteSort ?? "note" : undefined;
	}

	private getMobileFavoriteSort(): FavoriteSort | undefined {
		return this.mobileRecordStatsSearchFilter?.type === "favorites" ? undefined : this.getMainFavoriteSort();
	}

	private openFavoriteSortMenu(trigger: HTMLButtonElement, mobileSearch: boolean): void {
		const sort = mobileSearch ? this.getMobileFavoriteSort() : this.getMainFavoriteSort();
		if (!sort || (mobileSearch ? !this.mobileSearchPageOpen : this.mobileSearchPageOpen)) return;
		this.closeCardMenu();
		if (this.currentLayout !== "mobile") {
			if (this.closeDesktopFavoriteSort) { this.closeDesktopFavoriteSort(); return; }
			if (this.scopeMenuOpen) { this.scopeMenuOpen = false; this.syncRootState(); }
			this.closeDesktopFavoriteSort = openDesktopFavoriteSortMenu(trigger, sort, option => this.setFavoriteSort(option, mobileSearch),
				() => { this.closeDesktopFavoriteSort = undefined; });
			return;
		}
		this.mobileMenuController ??= new KnomoMobileMenu();
		this.mobileMenuController.open({
			kind: "favorite-sort", trigger,
			build: (menu, select, createTitle) => {
				for (const option of ["note", "starred"] as const) {
					menu.addItem(item => item.setTitle(createTitle(t(`favorite.sort.${option}`)))
						.setIcon(FAVORITE_SORT_ICONS[option]).setChecked(option === sort)
						.onClick(() => select(() => this.setFavoriteSort(option, mobileSearch))));
				}
			},
			onClose: () => trigger.setAttr("aria-expanded", "false"),
			onReturnToView: isCurrent => this.containerEl.win.requestAnimationFrame(() => {
				if (!isCurrent() || this.trashViewClosed || this.mobileSearchPageOpen !== mobileSearch
					|| this.app.workspace.getActiveViewOfType(KnomoView) !== this) return;
				const root = mobileSearch ? this.mobileSearchResultsEl : this.cardFlowEl;
				const current = root?.querySelector<HTMLButtonElement>(".knomo-favorite-sort");
				if (current?.isConnected && canFocusSurface(current)) current.focus({ preventScroll: true });
			}),
		});
		if (this.mobileMenuController.kind === "favorite-sort") trigger.setAttr("aria-expanded", "true");
	}

	private setFavoriteSort(sort: FavoriteSort, mobileSearch: boolean): void {
		const current = mobileSearch ? this.getMobileFavoriteSort() : this.getMainFavoriteSort();
		if (!current || sort === current) return;
		this.cancelFavoriteRequest();
		this.favoriteSort = sort;
		this.favoriteQueryError = false;
		if (mobileSearch) {
			this.mobileSearchController.favoriteSortChanged();
		} else {
			this.favoriteWindow = undefined;
			this.cancelCardFlowScrollRestore();
			this.clearLoadingIndicators("cards");
			this.resetVisibleMemos();
			this.renderCardFlow(null, "view-scope-change");
			this.restoreCardFlowScrollTop(0);
			void this.loadFavorites();
		}
		void this.settingsService.updateSettings({ favoriteSort: sort })
			.catch(error => logContinuationFailure("view", "favorite-sort-preference", error));
	}

	private async loadCatalogMobileSearchResults(query: CatalogFeatureFilter, cursor: CatalogFeatureCursor | null, signal: AbortSignal): Promise<MobileSearchPage> {
		signal.throwIfAborted();
		const request = { ...query, limit: CATALOG_PAGE_SIZE, cursor };
		const page = this.getMobileSearchCollection() === "favorites" && this.favoriteService
			? await queryFavorites(this.catalogReadService, this.favoriteService, request, signal, this.getMobileFavoriteSort())
			: await this.queryCatalogFeature(request, signal);
		signal.throwIfAborted();
		return { ...page, items: page.items.map(toCatalogMemoView) };
	}

	private isReferrerQuery(): boolean {
		return this.scopeFilter === "referenced" || this.recordStatsSearchFilter?.type === "referenced";
	}

	private buildCatalogActiveQuery(loadAll: boolean, today = new Date(), fromDate = this.catalogRecentPreview
		? this.viewStateController.search.result?.filter?.fromDate : undefined): CatalogQueryFilter {
		const source = this.viewStateController.getSearchSource(today);
		const query = this.viewStateController.search.getFilter(source, today);
		if (!loadAll && this.isDefaultListState() && fromDate !== undefined) query.fromDate = fromDate;
		return query;
	}

	private getCatalogQueryFingerprint(loadAll: boolean, queryDate = new Date(), fromDate?: string): string {
		return getCatalogQueryKey(this.buildCatalogActiveQuery(loadAll, queryDate, fromDate));
	}

	private prepareCatalogDesktopQuery(queryFingerprint: string): void {
		if (queryFingerprint === this.catalogDesktopQueryFingerprint) { this.initialCatalogQueryPending = true; return; }
		this.cancelCatalogDesktopQuery();
		this.cancelCatalogDesktopCount();
		this.catalogDesktopQueryFingerprint = queryFingerprint;
		this.catalogDesktopQueryRun += 1;
		this.catalogDesktopCountRun += 1;
		this.catalogCursor = null;
		if (this.viewStateController.search.result === null) this.catalogDesktopTotalCount = null;
		this.cardFlowError = null;
		this.filteredMemosCache = null;
		this.retainMemoCardPreviews();
		this.initialCatalogQueryPending = true;
		if (!this.hasCommittedCatalogDesktopQuery && !this.hasVisibleConfirmedMemoPresentation()) {
			this.memos = [];
			this.resetVisibleMemos();
			this.renderAllMemosLoadingState();
		}
	}

	private isCatalogQueryCurrent(queryFingerprint: string, loadAll: boolean): boolean {
		return queryFingerprint === this.catalogDesktopQueryFingerprint
			&& queryFingerprint === this.getCatalogQueryFingerprint(loadAll);
	}

	private isCatalogQueryRunCurrent(queryRun: number, sourceGeneration: number, searchVersion: number): boolean {
		return sourceGeneration === this.memoSourceGeneration
			&& queryRun === this.catalogDesktopQueryRun
			&& searchVersion === this.viewStateController.search.version;
	}

	private hasBlockingDailyFileChecks(isOutsideRecent?: (path: string) => boolean): boolean {
		if (!this.confirmedDailyFileChecks?.size) return false;
		if (!isOutsideRecent) return true;
		return [...this.confirmedDailyFileChecks.keys()].some(path => !isOutsideRecent(path));
	}

	private prepareCatalogResultAcceptance(): (consume?: boolean, isOutsideRecent?: (path: string) => boolean) => void {
		const generation = this.dailyFileValidationGeneration ?? 0;
		return (consume = true, isOutsideRecent) => {
			if (generation !== (this.dailyFileValidationGeneration ?? 0) || this.hasBlockingDailyFileChecks(isOutsideRecent) || this.anchorWrites?.isAnchorWritePending()) {
				throw new CatalogDiscoveryInvalidatedError();
			}
			// 所有页均已校验，整轮结果接纳后才消费外部覆盖记录。
			if (consume) {
				if (this.externallyInvalidatedDailyRevisions?.size) this.discardRevokedFeatureMembers();
				for (const path of this.externallyInvalidatedDailyRevisions?.keys() ?? []) {
					if (!isOutsideRecent?.(path)) this.externallyInvalidatedDailyRevisions?.delete(path);
				}
				this.readonlyMemoPresentation = undefined;
			}
		};
	}

	private discardRevokedFeatureMembers(): void {
		// 用户在等待时可切页，后台留存的日期或浮标窗口也不能再提供旧句柄。
		const changes = new Map<string, MemoRecord | null>();
		for (const memo of [...(this.shuffleDayController?.getSnapshot?.().memos ?? []),
			...(this.randomDayController?.getSnapshot?.().memos ?? []), ...(this.timeBuoyViewController?.getMemos?.() ?? [])]) {
			if (this.isDailyMemoRevoked(memo)) changes.set(memo.id, null);
		}
		if (!changes.size) return;
		this.shuffleDayController?.applyMemoChanges(changes);
		this.randomDayController?.applyMemoChanges(changes);
		this.timeBuoyViewController?.applyMemoChanges(changes);
	}

	private async queryCatalogFeature(request: CatalogFeatureQuery, signal?: AbortSignal, isOutsideRecent?: (path: string) => boolean): Promise<CatalogMemoPage> {
		const generation = this.dailyFileValidationGeneration ?? 0;
		if (this.hasBlockingDailyFileChecks(isOutsideRecent) || this.anchorWrites?.isAnchorWritePending()) throw new CatalogDiscoveryInvalidatedError();
		const revisions = [...this.externallyInvalidatedDailyRevisions ?? []].filter(([path]) => !isOutsideRecent?.(path));
		const service = this.getCatalogReadService();
		const page = await service.query(request, signal);
		if (isOutsideRecent && page.items.some(item => isOutsideRecent(item.sourcePath))) throw new CatalogDiscoveryInvalidatedError();
		// 已知磁盘覆盖不能重新接纳旧 Catalog 的可操作绑定，等当前源分区被索引后再交接。
		for (const [path, source] of revisions) {
			const indexed = await service.getFileSourceRevision(path, page.catalogRevision, signal);
			signal?.throwIfAborted();
			if (indexed !== source.revision || this.externallyInvalidatedDailyRevisions?.get(path) !== source
				|| page.items.some(item => item.sourcePath === path && item.observationHandle.sourceRevision !== source.revision)) {
				throw new CatalogDiscoveryInvalidatedError();
			}
		}
		if (generation !== (this.dailyFileValidationGeneration ?? 0) || this.hasBlockingDailyFileChecks(isOutsideRecent)
			|| this.anchorWrites?.isAnchorWritePending()) throw new CatalogDiscoveryInvalidatedError();
		return page;
	}

	private async assertExternalDailyFilesIndexed(): Promise<void> {
		const generation = this.dailyFileValidationGeneration;
		for (const [path, source] of this.externallyInvalidatedDailyRevisions ?? []) {
			if (await this.catalogReadService.getFileSourceRevision(path) !== source.revision) throw new CatalogDiscoveryInvalidatedError();
		}
		if (generation !== this.dailyFileValidationGeneration || this.confirmedDailyFileChecks?.size) throw new CatalogDiscoveryInvalidatedError();
	}

	private async readCurrentFeatureWindow<T>(load: () => Promise<T>): Promise<T> {
		const accept = this.prepareCatalogResultAcceptance();
		accept(false);
		if (this.externallyInvalidatedDailyRevisions?.size) await this.assertExternalDailyFilesIndexed();
		const result = await load();
		await this.assertExternalDailyFilesIndexed();
		accept(false);
		return result;
	}

	private finishFeatureSourceRefresh(accept: () => void): void {
		try { accept(); }
		catch (error) { if (error instanceof CatalogDiscoveryInvalidatedError) return; throw error; }
		this.pageRefreshError = null;
		this.syncPageFeedback();
		this.scheduleDailyReadingCapture();
	}

	private assertCatalogPageAvailable(page: CatalogMemoPage): void {
		if (page.invalidated) throw new CatalogDiscoveryInvalidatedError();
		if (page.readState === "storage_unavailable") throw new Error(t("empty.cardFlowFailed"));
	}

	private beginCatalogDesktopQuery(cancelToday = true): AbortController {
		this.cancelCatalogDesktopQuery(cancelToday);
		this.initialCatalogQueryPending = true;
		const controller = new AbortController();
		this.catalogDesktopQueryController = controller;
		return controller;
	}

	private cancelCatalogDesktopQuery(cancelToday = true): void {
		this.initialCatalogQueryPending = false;
		if (cancelToday) {
			this.catalogTodayRequest?.abort();
			this.catalogTodayRequest = undefined;
		}
		if (this.catalogDesktopQueryController != null) {
			this.catalogDesktopQueryController.abort();
			this.catalogLoadingNextPage = false;
		}
		this.catalogDesktopQueryController = null;
		this.memoLoadingPromise = null;
		this.memoLoadingFingerprint = null;
	}

	private async loadInitialMobileMemos(): Promise<void> {
		await this.runMemoLoad(this.getCatalogQueryFingerprint(true), () => this.reloadMemos(true));
	}

	private renderUiState(options: RenderUiStateOptions = {}): void {
		this.syncUiChrome();
		this.renderStats();
		this.renderTags();
		this.renderTrashCount();
		if (options.renderCardFlow !== false) {
			this.renderCardFlow(null, options.cardFlowChangeIntent ?? "content-change");
		}
		if (options.renderMobileSearchResults !== false) {
			this.renderMobileSearchResults();
		}
	}

	private syncUiChrome(): void {
		this.syncRootState();
		this.syncComposerDailyStatus();
		this.syncComposerMode();
		this.renderScopeState();
		this.syncSearchInputs();
		this.updateSendButtonState();
		this.updateCancelEditButtonState();
	}

	private syncComposerDailyStatus(): void {
		const dailyStatus = this.getDailyNotesStatus();
		if (this.inputEl !== null) {
			this.inputEl.disabled = !dailyStatus.enabled;
		}
		if (this.isSaving || this.editingMemo !== null || this.quoteReferenceText !== null || this.cardFlowError !== null) {
			return;
		}
		this.updateStatus("", false);
	}

	private syncComposerMode(): void {
		this.scheduleLocalDraft();
		if (this.referencePreviewEl !== null) {
			renderComposerReferencePreview(
				this.referencePreviewEl,
				this.quoteReferenceText !== null ? this.quoteMarkdownText : null,
				{
					setTooltipIfDesktopOnly: (element) => this.setTooltipIfDesktopOnly(element),
				},
			);
		}
		if (this.currentLayout === "mobile") {
			this.updateMobileComposerMeasurements();
			this.resizeInput();
		}
	}

	private syncReducedGlassEffects(): void {
		const reduced = this.settingsService.getSettings().reduceGlassEffects === true;
		for (const container of [this.containerEl, this.rootEl, this.mobileComposerController.getLayerEl(), ...(this.mobileGlassSurfaces ?? [])]) {
			container?.toggleClass("knomo-reduce-glass", reduced);
		}
		this.mobileNavbarCompactController?.syncGlassPreference();
	}

	private registerMobileGlassSurface(surface: HTMLElement): () => void {
		if (this.currentLayout !== "mobile") return () => {};
		// 只登记本视图创建的独立浮层，不查询或标记其他插件的宿主菜单。
		const surfaces = this.mobileGlassSurfaces ??= new Set<HTMLElement>();
		surfaces.add(surface);
		surface.addClass("knomo-mobile-glass-surface");
		surface.toggleClass("knomo-reduce-glass", this.settingsService.getSettings().reduceGlassEffects === true);
		return () => {
			surfaces.delete(surface);
			surface.classList.remove("knomo-mobile-glass-surface", "knomo-reduce-glass");
		};
	}

	private clearMobileGlassSurfaces(): void {
		for (const surface of this.mobileGlassSurfaces ?? []) surface.classList.remove("knomo-mobile-glass-surface", "knomo-reduce-glass");
		this.mobileGlassSurfaces?.clear();
		this.mobileGlassSurfaces = null;
		for (const container of [this.containerEl, this.rootEl, this.mobileComposerController.getLayerEl()]) container?.removeClass("knomo-reduce-glass");
	}

	private syncRootState(): void {
		const root = this.rootEl;
		if (root === null) {
			return;
		}
		const sidebarState = this.desktopSidebarStateController.getSnapshot();
		if (this.currentLayout === "desktop-narrow") {
			const width = getDrawerWidth(this.getRootInnerWidth(), sidebarState.width);
			root.setCssProps({ "--knomo-drawer-width": `${width}px` });
			if (width <= 0) this.mobileDrawerOpen = false;
		}
		const nativeEnv = getMobileNativeEnvironment(this.containerEl?.doc ?? root.ownerDocument, Platform.isMobile);
		root.toggleClass("is-layout-desktop-wide", this.currentLayout === "desktop-wide");
		root.toggleClass("is-layout-desktop-narrow", this.currentLayout === "desktop-narrow");
		root.toggleClass("is-layout-mobile", this.currentLayout === "mobile");
		root.toggleClass("is-native-mobile", this.currentLayout === "mobile" && nativeEnv.nativeChrome);
		root.toggleClass("is-native-bar", this.currentLayout === "mobile" && nativeEnv.nativeBar);
		this.mobileComposerController?.getLayerEl?.()?.toggleClass("is-native-mobile", this.currentLayout === "mobile" && nativeEnv.nativeChrome);
		this.mobileComposerController?.getLayerEl?.()?.toggleClass("is-native-bar", this.currentLayout === "mobile" && nativeEnv.nativeBar);
		root.toggleClass("is-sidebar-collapsed", sidebarState.collapsed);
		root.toggleClass("is-drawer-open", this.mobileDrawerOpen);
		root.toggleClass("is-desktop-search-open", this.desktopSearchOpen);
		root.toggleClass("is-scope-open", this.currentLayout !== "mobile" && this.scopeMenuOpen);
		root.toggleClass("is-composer-open", this.composerOpen);
		this.syncPageFeedback();
		root.toggleClass("is-compact-search-open", this.compactSearchOpen);
		root.toggleClass("is-mobile-search-open", this.mobileSearchPageOpen);
		root.toggleClass("is-mobile-compact", this.settingsService.getSettings().mobileCompactMode !== "off");
		this.syncReducedGlassEffects();
		root.toggleClass("is-record-stats", this.activeNav === "record-stats");
		root.toggleClass("is-time-buoy", this.activeNav === "time-buoy");
		root.toggleClass("is-shuffle-day", this.activeNav === "shuffleDay");
		this.syncSidebarWidth(sidebarState.width);
		if (this.currentLayout !== "mobile") this.desktopDrawerFocus.sync(root, this.currentLayout === "desktop-narrow", this.mobileDrawerOpen, sidebarState.collapsed);
		this.syncTooltipState(root);
		this.syncManualRefreshButtonState();
		this.syncMobileHeaderActions();
		this.syncMobileHeaderTitle();
		this.syncMobileTopOffsets(root);
		this.syncTitlePopoverPosition();
		this.syncMobileSearchPage();
		this.syncSearchControls();
		this.mobileComposerController.syncViewportTracking();
		this.mobileComposerController.syncLayer();
		this.rootEl?.findAll("[aria-expanded]").forEach((element) => {
			if (element.getAttr("data-action") === "toggle-scope-menu") {
				element.setAttr("aria-expanded", this.scopeMenuOpen ? "true" : "false");
			}
		});
		this.mobileNavbarCompactController?.sync();
		this.positionOpenCardMenus();
	}

	private syncManualRefreshButtonState(): void {
		const root = this.rootEl;
		if (root === null) {
			return;
		}
		for (const element of root.findAll('[data-action="refresh"]')) {
			if (!element.instanceOf(HTMLButtonElement)) {
				continue;
			}
			element.toggleClass("is-loading", this.isManualRefreshing);
			element.disabled = this.isManualRefreshing;
			if (this.isManualRefreshing) {
				element.setAttr("aria-busy", "true");
			} else {
				element.removeAttribute("aria-busy");
			}
		}
	}

	private syncMobileTopOffsets(root: HTMLElement): void {
		if (this.currentLayout !== "mobile") {
			this.resetMobileTopOffsets(root);
			return;
		}
		const doc = this.containerEl?.doc ?? root.ownerDocument;
		const win = this.containerEl?.win ?? doc.defaultView;
		const nativeEnv = getMobileNativeEnvironment(doc, Platform.isMobile);
		if (nativeEnv.nativeChrome) {
			const metrics = measureNativeMobileHeaderOffsets(this.findMobileViewHeader(), {
				doc,
				viewportWidth: win?.innerWidth ?? 0,
				viewportHeight: win?.innerHeight ?? 0,
				nativeBar: nativeEnv.nativeBar,
			});
			root.toggleClass("is-native-search-inline", metrics.searchMode === "inline");
			root.toggleClass("is-native-search-below", metrics.searchMode === "below-header");
			root.setCssProps({
				"--knomo-mobile-drawer-top": `${metrics.drawerTop}px`,
				"--knomo-mobile-search-top": `${metrics.searchTop}px`,
				"--knomo-mobile-search-inline-inset": metrics.searchMode === "inline" ? `${metrics.searchInlineInset}px` : "0px",
			});
			return;
		}
		root.removeClass("is-native-search-inline");
		root.removeClass("is-native-search-below");
		const metrics = measureMobileHeaderOffsets(this.findMobileViewHeader(), win?.innerHeight ?? 0);
		if (metrics === null) {
			this.resetMobileTopOffsets(root);
			return;
		}
		root.setCssProps({
			"--knomo-mobile-drawer-top": `${metrics.drawerTop}px`,
			"--knomo-mobile-search-top": `${metrics.searchTop}px`,
			"--knomo-mobile-search-inline-inset": "0px",
		});
	}

	private resetMobileTopOffsets(root: HTMLElement): void {
		root.removeClass("is-native-search-inline");
		root.removeClass("is-native-search-below");
		root.setCssProps({
			"--knomo-mobile-drawer-top": MOBILE_DRAWER_TOP_DEFAULT,
			"--knomo-mobile-search-top": MOBILE_SEARCH_TOP_DEFAULT,
			"--knomo-mobile-search-inline-inset": "0px",
		});
	}

	private findMobileViewHeader(): HTMLElement | null {
		const leafEl = this.containerEl.closest(".workspace-leaf");
		const leafHeaderEl = leafEl?.querySelector(".view-header");
		if (leafHeaderEl?.instanceOf(HTMLElement)) {
			return leafHeaderEl;
		}
		for (const selector of MOBILE_VIEW_HEADER_SELECTORS) {
			const headerEl = this.containerEl.doc.body.querySelector(selector);
			if (headerEl?.instanceOf(HTMLElement)) {
				return headerEl;
			}
		}
		return null;
	}

	private syncMobileHeaderActions(): void {
		if (this.currentLayout !== "mobile") {
			this.removeMobileHeaderActions();
			return;
		}
		// 按最上层可操作页面优先级决定顶栏：引用详情 > 移动搜索 > 记录统计 > 常规列表。
		if (this.relationsPage?.isOpen) {
			this.removeMobileSearchHeaderAction();
			this.ensureMobileRecordStatsBackAction();
			return;
		}
		if (this.mobileSearchPageOpen) {
			this.removeMobileHeaderActions();
			return;
		}
		if (this.activeNav === "record-stats") {
			this.removeMobileSearchHeaderAction();
			this.ensureMobileRecordStatsBackAction();
			return;
		}
		this.removeMobileRecordStatsBackAction();
		this.ensureMobileSearchHeaderAction();
	}

	private syncMobileHeaderTitle(): void {
		if (this.currentLayout !== "mobile") {
			this.removeMobileHeaderTitle();
			return;
		}
		const headerEl = this.findMobileViewHeader();
		if (headerEl === null) {
			return;
		}
		const titleEl = headerEl.querySelector(".view-header-title");
		if (!titleEl?.instanceOf(HTMLElement)) {
			return;
		}
		const isRelations = !!this.relationsPage?.isOpen;
		const isRecordStats = this.activeNav === "record-stats" || isRelations;
		const interactive = !isRecordStats && !this.mobileSearchPageOpen;
		this.mobileHeaderTitleController.sync({
			headerEl,
			titleEl,
			isRecordStats,
			interactive,
			showChevron: !isNativeMobileChrome(this.containerEl.doc, Platform.isMobile),
			scopeMenuOpen: interactive && this.scopeMenuOpen,
			label: isRelations ? t("relations.title") : getMobileTitleLabel(this.getTitleState()),
		});
	}

	private syncTitlePopoverPosition(): void {
		const root = this.rootEl;
		if (root === null || this.currentLayout === "mobile" || !this.scopeMenuOpen) {
			return;
		}
		const anchor = this.getTitlePopoverAnchor();
		const menu = root.find(this.currentLayout === "desktop-wide" ? ".knomo-desktop-scope-popover" : ".knomo-mobile-scope-popover");
		if (anchor === null || !menu?.instanceOf(HTMLElement)) return;
		positionDesktopMenu(menu, anchor, anchor.closest<HTMLElement>(".knomo-main") ?? root, "start");
	}

	private getTitlePopoverAnchor(): HTMLElement | null {
		if (this.currentLayout === "mobile") {
			return this.mobileHeaderTitleController.getAnchor();
		}
		const header = this.currentLayout === "desktop-narrow" ? ".knomo-compact-header" : ".knomo-topbar";
		for (const titleHost of this.titleHosts) {
			if (titleHost.el.isConnected && titleHost.el.closest(header) !== null) {
				const labelEl = titleHost.el.find(".knomo-title-label");
				return labelEl?.instanceOf(HTMLElement) ? labelEl : titleHost.el;
			}
		}
		return null;
	}

	private ensureMobileSearchHeaderAction(): void {
		if (this.mobileSearchHeaderActionEl === null || !this.mobileSearchHeaderActionEl.isConnected) {
			this.mobileSearchHeaderActionEl?.remove();
			this.mobileSearchHeaderActionEl = this.addAction(KNOMO_SEARCH_ICON, t("search.knomo"), () => this.openMobileHeaderSearch());
			this.mobileSearchHeaderActionEl.addClass("knomo-mobile-header-action");
			this.mobileSearchHeaderActionEl.setAttr("aria-label", t("search.knomo"));
		}
	}

	private ensureMobileRecordStatsBackAction(): void {
		if (this.mobileRecordStatsBackActionEl === null || !this.mobileRecordStatsBackActionEl.isConnected) {
			this.mobileRecordStatsBackActionEl?.remove();
			this.mobileRecordStatsBackActionEl = this.addAction("arrow-left", t("recordStats.back"), event => {
				if (this.relationsPage?.isOpen) this.relationsPage.back(isKeyboardActivation(event));
				else this.returnFromRecordStats();
			});
			this.mobileRecordStatsBackActionEl.addClass("knomo-mobile-header-action", "knomo-record-stats-back");
			this.mobileRecordStatsBackActionEl.setAttr("aria-label", t("recordStats.back"));
		}
		this.mobileRecordStatsBackActionEl.setAttr("aria-label", this.relationsPage?.isOpen
			? this.relationsPage.backLabel : t("recordStats.back"));
	}

	private removeMobileHeaderActions(): void {
		this.removeMobileSearchHeaderAction();
		this.removeMobileRecordStatsBackAction();
	}

	private removeMobileSearchHeaderAction(): void {
		this.mobileSearchHeaderActionEl?.remove();
		this.mobileSearchHeaderActionEl = null;
	}

	private removeMobileRecordStatsBackAction(): void {
		this.mobileRecordStatsBackActionEl?.remove();
		this.mobileRecordStatsBackActionEl = null;
	}

	private removeMobileHeaderTitle(): void {
		this.mobileHeaderTitleController.remove();
	}

	private openMobileHeaderSearch(): void {
		this.openMobileSearchPage();
	}

	private openMobileSearchPage(options: {
		focusInput?: boolean;
		changeIntent?: CardFlowChangeIntent;
	} = {}): void {
		const wasOpen = this.mobileSearchPageOpen;
		if (!wasOpen) this.mobileSearchOpeningFavoriteSort = this.getMainFavoriteSort();
		this.mobileMenuController?.close("favorite-sort");
		this.recordStatsCountsController?.clear();
		// 仅首次打开时按勾事记/拾星集条件初始化；已打开状态下重入（如 search-memos）保留未提交草稿。
		if (!wasOpen && (this.activeNav === "things" || this.activeNav === "favorites")) {
			this.mobileSearchController.searchQuery = this.searchQuery;
			this.mobileSearchController.searchDateFilter = this.searchDateFilter;
			this.mobileSearchController.searchRecordStatsFilter = null;
		}
		this.mobileSearchController.openPage(options);
	}

	private ensureMobileSearchPage(): void {
		this.mobileSearchController.ensurePage();
	}

	private syncMobileSearchPage(): void {
		this.mobileSearchController.syncPage();
	}

	private closeMobileSearchPage(): void {
		this.mobileMenuController?.close("favorite-sort");
		this.mobileSearchController.closePage();
	}

	private async restoreCardFlowAfterMobileSearch(): Promise<void> {
		const changedSort = this.mobileSearchOpeningFavoriteSort !== this.getMainFavoriteSort();
		this.mobileSearchOpeningFavoriteSort = undefined;
		if (changedSort && this.getMainFavoriteSort() !== undefined) {
			this.favoriteWindow = undefined;
			this.cancelCardFlowScrollRestore();
			this.resetVisibleMemos();
			this.renderCardFlow(null, "view-scope-change");
			this.restoreCardFlowScrollTop(0);
		}
		// 仍读取当前查询并更新 occurrence；未变化的显示沿用增量比较，不强制重建卡片。
		await this.reloadMemos(false, false, true);
	}

	private removeMobileSearchPage(): void {
		this.mobileSearchController.removePage();
	}

	private setMobileSearchDateFilter(filter: SearchDateFilter): void {
		this.mobileSearchController.setDateFilter(filter);
	}

	private loadMoreMobileSearchResults(): void {
		this.mobileSearchController.loadMore();
	}

	private renderMobileSearchResults(changeIntent: CardFlowChangeIntent = "content-change", metadataOnly = false): void {
		this.mobileSearchController.renderResults(changeIntent, false, metadataOnly);
	}

	private startLayoutObserver(): void {
		if (this.trashViewClosed) return;
		const win: WindowWithResizeObserver = this.containerEl.win;
		if (this.layoutWindow === win) return;
		this.stopLayoutObserver();
		this.layoutWindow = win;
		if (this.beaconMotion) this.syncBeaconMotion(this.beaconMotion.card);
		const measure = () => {
			if (this.trashViewClosed || this.layoutWindow !== win) return;
			this.syncPresentationVisibility();
			this.syncLayoutMeasurements();
		};
		const activate = () => {
			measure();
			if (!this.presentationVisibilityReady || this.trashViewClosed) return;
			this.clearTagIndexWarmup();
			this.syncTagIndexInteraction();
			if (this.isPresentationHidden()) return;
			this.scheduleTagIndexWarmup();
			if (this.app.workspace.getActiveViewOfType(KnomoView) === this) this.recoverMobileViewFocus();
			this.handleLocalDateChange();
			if (this.getPublishedLibraryIndexes() === null) this.renderTags();
			if (this.mobileSearchController.isOpen) this.mobileSearchController.renderResults("content-change", true, true);
		};
		win.addEventListener("resize", measure);
		const releaseFocus = this.registerWindowFocusEvent(win);
		win.document.addEventListener("visibilitychange", activate);
		const releaseNativeEnv = observeNativeMobileChrome(win.document, () => {
			if (this.trashViewClosed || this.layoutWindow !== win) return;
			if (isNativeMobileChrome(win.document, Platform.isMobile) && this.mobileDrawerOpen) {
				this.mobileDrawerOpen = false;
			}
			this.syncLayoutMeasurements();
			this.mobileNavbarCompactController?.requestSync();
		});
		this.nativeEnvironmentCleanup = releaseNativeEnv;
		this.layoutWindowCleanup = () => {
			win.removeEventListener("resize", measure);
			releaseFocus();
			win.document.removeEventListener("visibilitychange", activate);
			releaseNativeEnv();
			if (this.nativeEnvironmentCleanup === releaseNativeEnv) this.nativeEnvironmentCleanup = null;
		};
		const ResizeObserverConstructor = win.ResizeObserver;
		if (ResizeObserverConstructor !== undefined) {
			const observer = new ResizeObserverConstructor(measure);
			observer.observe(this.containerEl);
			if (this.rootEl) observer.observe(this.rootEl);
			this.layoutObserver = observer;
		}
		measure();
	}

	private stopLayoutObserver(): void {
		this.layoutWindowCleanup?.();
		this.layoutWindowCleanup = null;
		this.layoutWindow = null;
		this.finishSidebarResize();
		if (this.layoutObserver !== null) {
			this.layoutObserver.disconnect();
			this.layoutObserver = null;
		}
	}

	private syncLayoutMeasurements(): void {
		this.updateCurrentLayout();
		this.syncRootState();
		this.updateMobileComposerMeasurements();
		this.resizeInput();
		if (this.timeBuoyPickerEl !== null && this.timeBuoyPickerState?.mobile === false) {
			this.positionDesktopTimeBuoyPicker(this.timeBuoyPickerEl);
		}
	}

	private isMobileComposerLayered(): boolean {
		return this.mobileComposerController.isLayered();
	}

	private scheduleMobileComposerResize(): void {
		this.mobileComposerController.scheduleResize();
	}

	private updateMobileComposerMeasurements(): number {
		return this.mobileComposerController.updateMeasurements();
	}

	private updateCurrentLayout(): void {
		// 搜索控件需要换位时，先让原输入框完成组合，避免隐藏焦点中断 IME。
		if (this.layoutSearchComposing) return;
		const previousLayout = this.currentLayout;
		this.currentLayout = resolveLayout(Platform.isMobile, this.containerEl.getBoundingClientRect().width, previousLayout);
		if (previousLayout === this.currentLayout) return;
		this.closeDesktopFavoriteSort?.();
		const active = this.containerEl.ownerDocument.activeElement;
		const searchFocused = active === this.desktopSearchInputEl || active === this.compactInlineSearchInputEl || active === this.compactSearchInputEl;
		const selection = searchFocused && active ? { start: (active as HTMLInputElement).selectionStart, end: (active as HTMLInputElement).selectionEnd } : null;
		const headerFocused = active && this.rootEl?.contains(active) && active.closest(".knomo-topbar, .knomo-compact-header");
		const sidebarFocused = active && this.sidebarEl?.contains(active);
		this.finishSidebarResize();
		this.mobileDrawerOpen = false;
		this.scopeMenuOpen = false;
		this.compactSearchOpen = false;
		this.closeTimeBuoyPicker(false);
		this.closeCardMenu();
		this.syncRootState();
		if (this.currentLayout === "desktop-wide") {
			this.renderStats();
			this.renderTags();
		}
		if (searchFocused && active) {
			const input = this.currentLayout === "desktop-wide" ? this.desktopSearchInputEl : this.compactInlineSearchInputEl;
			// 保留尚未经过查询 debounce 的输入，不触发新的 Catalog 查询。
			if (input) {
				input.value = (active as HTMLInputElement).value;
				if (selection) input.setSelectionRange(selection.start, selection.end);
			}
			this.layoutSearchFocusTransfer = true;
			try { input?.focus({ preventScroll: true }); }
			finally { this.layoutSearchFocusTransfer = false; }
		} else if (headerFocused || sidebarFocused && this.currentLayout === "desktop-narrow") {
			const selector = this.currentLayout === "desktop-wide" ? '.knomo-topbar button' : '.knomo-compact-menu-btn';
			Array.from(this.rootEl?.querySelectorAll<HTMLElement>(selector) ?? []).find(el => el.getClientRects().length)?.focus({ preventScroll: true });
		}
	}

	private renderStats(): void {
		if (!this.statsEls?.length || !this.isSidebarPresentationVisible()) return;
		const stats = this.getPublishedLibraryIndexes()?.summary ?? null;
		const waiting = stats === null && !this.libraryIndexError && this.getSidebarCatalogBlocker() === null;
		const metrics: [string, string][] = [
			[stats === null ? "—" : String(stats.memoCount), t("stats.notes")],
			[stats === null ? "—" : String(stats.tagCount), t("stats.tags")],
			[stats === null ? "—" : stats.imageCount > 0 ? String(stats.imageCount) : String(stats.wordCount),
				stats !== null && stats.imageCount > 0 ? t("stats.images") : t("stats.words")],
		];
		for (const statsEl of this.statsEls) {
			statsEl.toggleClass("is-loading", waiting);
			if (waiting && !statsEl.hasAttribute("aria-busy")) statsEl.setAttr("aria-busy", "true");
			else if (!waiting) statsEl.removeAttribute("aria-busy");
			renderSidebarStats(statsEl, metrics);
		}
	}

	private isSidebarPresentationVisible(): boolean {
		return !this.trashViewClosed && !this.isSidebarViewHidden() && (!this.isDrawerLayout() || this.mobileDrawerOpen);
	}

	private isSidebarViewHidden(): boolean {
		if (this.presentationVisibilityReady) return this.isPresentationHidden();
		const container = this.containerEl;
		return container?.doc !== undefined && (container.doc.visibilityState === "hidden" || !container.isShown());
	}

	private getSidebarCatalogBlocker() {
		if (this.libraryIndexScope == null || !this.getDailyNotesStatus().enabled) {
			return [{ type: "summary" as const, text: t("service.dailyNotesDisabled") }];
		}
		const coverage = this.catalogCoverage;
		const status = coverage != null && this.catalogReadService
			? this.catalogReadService.getDefaultFeedWaitStatus(coverage) : this.catalogStatus;
		return hasCatalogReadBlocker(status, coverage) ? getCatalogReadStatusHeaders({ status, coverage }) : null;
	}

	private renderPublishedSidebarTags(): void {
		// 等待回调与订阅帧可能先后到达，同一快照只补绘一次。
		if (this.rootEl === null || !this.isSidebarPresentationVisible()
			|| (this.isDrawerLayout() ? !this.mobileDrawerOpen : this.desktopSidebarStateController.getSnapshot().collapsed)
			|| this.renderedTagRevision === this.vaultTagIndex.getSnapshot().revision) return;
		this.renderTags();
	}

	private renderTags(): void {
		if (!this.allTagsEl || !this.isSidebarPresentationVisible()) return;
		if (!Platform.isMobile && this.vaultTagIndex.getSnapshot().status === "idle") {
			void this.vaultTagIndex.ensureReady().catch((error: unknown) => {
				if (!this.trashViewClosed) logContinuationFailure("view", "sidebar-tag-index", error);
			});
		}
		const snapshot = this.vaultTagIndex.getSnapshot();
		this.renderedTagRevision = snapshot.revision;
		const facets = this.getPublishedLibraryIndexes()?.facets;
		const blocker = facets === undefined ? this.getSidebarCatalogBlocker() : null;
		const waiting = facets === undefined && !this.libraryIndexError && blocker === null;
		const visible = waiting && this.revealLoadingAfterDelay("tags", `tags:${this.libraryIndexRun}`, () => this.renderTags());
		if (!waiting) this.clearLoadingIndicators("tags");
		if (facets !== undefined && (this.sidebarTagContent?.facets !== facets || this.sidebarTagContent.revision !== snapshot.revision)) {
			const tags = collectTagsFromCounts(
				new Map(facets.map(facet => [facet.key, facet.count])), snapshot.displayByKey,
				new Map(facets.map(facet => [facet.key, facet.label])),
			);
			this.sidebarTagContent = { facets, revision: snapshot.revision, tags, key: JSON.stringify(tags) };
		}
		const content = facets === undefined ? null : this.sidebarTagContent;
		const key = JSON.stringify([this.activeTagKey, [...this.expandedTagGroups], this.libraryIndexError, blocker, visible, getKnomoLocale()]);
		const previous = this.sidebarTagRender;
		if (previous?.container === this.allTagsEl && previous.key === key && previous.contentKey === content?.key
			&& previous.firstChild === this.allTagsEl.firstChild) return;
		if (content == null) {
			if (!waiting) this.allTagsEl.removeAttribute("aria-busy");
			else this.allTagsEl.setAttr("aria-busy", "true");
			this.allTagsEl.empty();
			if (blocker !== null) renderKnomoCardFlowHeaders(this.allTagsEl, blocker);
			else if (this.libraryIndexError) this.renderTagIndexFailure();
			else if (visible) {
				const skeleton = this.allTagsEl.createDiv({ cls: "knomo-tag-loading", attr: { role: "status", "aria-live": "polite", "aria-label": t("loading.label") } });
				for (let index = 0; index < 3; index++) skeleton.createDiv({ cls: "knomo-loading-line is-short", attr: { "aria-hidden": "true" } });
			} else this.allTagsEl.createDiv({ cls: "knomo-muted-text" });
			this.sidebarTagRender = { container: this.allTagsEl, key, firstChild: this.allTagsEl.firstChild };
			return;
		}
		this.allTagsEl.removeAttribute("aria-busy");
		const allTags = content.tags;
		if (this.activeTagKey !== null) {
			const activeTag = allTags.find((tag) => tag.key === this.activeTagKey);
			if (activeTag !== undefined) {
				this.activeTag = activeTag.name;
			}
		}
		renderSidebarTags(this.allTagsEl, allTags, {
			activeTagKey: this.activeTagKey,
			expandedTagGroups: this.expandedTagGroups,
			emptyText: t("tags.empty"),
		});
		if (this.libraryIndexError) this.renderTagIndexFailure();
		this.sidebarTagRender = { container: this.allTagsEl, key, contentKey: content.key, firstChild: this.allTagsEl.firstChild };
	}

	private renderTagIndexFailure(): void {
		if (!this.allTagsEl) return;
		const feedback = this.allTagsEl.createDiv({ cls: "knomo-sidebar-updating", text: t("loading.tagsFailed"), attr: { role: "status", "aria-live": "polite" } });
		const retry = feedback.createEl("button", { cls: "knomo-inline-button", text: t("settings.attention.retry"), attr: { type: "button" } });
		retry.addEventListener("click", event => { event.stopPropagation(); void this.refreshCatalogLibraryIndexes(); });
	}

	private renderTrashCount(): void {
		const trashSnapshot = this.trashMemoController.getSnapshot();
		const trashCount = trashSnapshot.trashCount;
		for (const countEl of this.trashCountEls) {
			countEl.setText(trashSnapshot.trashCountError ? "!" : trashCount === null ? "—" : trashCount > 0 ? String(trashCount) : "");
			countEl.toggleAttribute("hidden", trashCount === 0 && !trashSnapshot.trashCountError);
			if (trashSnapshot.trashCountLoading) countEl.setAttr("aria-busy", "true");
			else countEl.removeAttribute("aria-busy");
			if (trashSnapshot.trashCountError) countEl.setAttr("aria-label", trashSnapshot.trashCountError);
			else countEl.removeAttribute("aria-label");
		}
	}

	private renderScopeState(): void {
		for (const titleHost of this.titleHosts) {
			this.renderTitleHost(titleHost);
		}
		this.syncMobileHeaderTitle();
		syncSidebarNavButtons(this.rootEl, this.activeNav);
		this.navigatorBridge?.onNavigationStateChanged?.();
		const titleState = this.getTitleState();
		this.rootEl?.findAll("[data-title-mode]").forEach((element) => {
			const active = element.getAttr("data-title-mode") === getCurrentTitleMode(titleState);
			element.toggleClass("is-active", active);
			element.setAttr(element.getAttribute("role") === "menuitemradio" ? "aria-checked" : "aria-pressed", active ? "true" : "false");
		});
		this.rootEl?.findAll("[data-search-date]").forEach((element) => {
			const active = element.getAttr("data-search-date") === this.searchDateFilter;
			element.toggleClass("is-active", active);
			element.setAttr(element.getAttribute("role") === "menuitemradio" ? "aria-checked" : "aria-pressed", active ? "true" : "false");
		});
	}

	private renderTitleHost(host: TitleHost): void {
		host.el.empty();
		if (this.relationsPage?.isOpen) {
			host.el.createSpan({ cls: "knomo-title-label", text: t("relations.title") });
			return;
		}
		const titleState = this.getTitleState();
		const label = host.mobile ? getMobileTitleLabel(titleState) : getDesktopTitleLabel(titleState);
		if (this.activeNav === "record-stats") {
			host.el.createSpan({ cls: "knomo-title-label", text: label });
			return;
		}
		const isDefault = this.isDefaultListState();
		if (!host.mobile && !isDefault) {
			host.el.createEl("button", {
				cls: "knomo-title-root",
				text: t("nav.allNotes"),
				attr: {
					type: "button",
					"data-action": "reset-list-state",
					"aria-label": t("title.backAllNotes"),
				},
			});
			host.el.createSpan({ cls: "knomo-title-separator", text: "/" });
		}
		const trigger = host.el.createEl("button", {
			cls: "knomo-scope-trigger",
			attr: {
				type: "button",
				"aria-haspopup": "menu",
				"aria-expanded": this.scopeMenuOpen ? "true" : "false",
				"data-action": "toggle-scope-menu",
			},
		});
		trigger.createSpan({ cls: "knomo-title-label", text: label });
		setIcon(trigger.createSpan({ cls: "knomo-title-chevron" }), "chevron-down");
	}

	private getTitleState(): ViewTitleState {
		return {
			activeTag: this.activeTag,
			activeTagKey: this.activeTagKey,
			activeNav: this.activeNav,
			scopeFilter: this.scopeFilter,
			searchQuery: this.searchQuery,
			searchDateFilter: this.searchDateFilter,
			recordStatsSearchFilter: this.recordStatsSearchFilter,
		};
	}

	private isDefaultListState(): boolean {
		return this.viewStateController.isDefaultListState();
	}

	private getCardFlowViewStateKey(): string {
		return getCardFlowViewStateKeyValue({
			activeNav: this.activeNav,
			scopeFilter: this.scopeFilter,
			activeTagKey: this.activeTagKey,
			searchQuery: this.searchQuery,
			searchDateFilter: this.searchDateFilter,
			recordStatsSearchFilter: this.recordStatsSearchFilter,
			favoriteSort: this.getMainFavoriteSort(),
		});
	}

	private getDisplayedCardFoldScope(): string | null {
		const source = this.viewStateController.getSearchSourceContext();
		if (this.activeNav === "random") {
			return getCardFlowFoldScope(source, null, this.randomDayOpen
				? this.randomDayController.getSnapshot() : this.randomReunionController.getSnapshot());
		}
		if (this.activeNav === "shuffleDay") return getCardFlowFoldScope(source, null, this.shuffleDayController.getSnapshot());
		const session = this.viewStateController.search;
		const result = ["all", "favorites", "review", "things"].includes(this.activeNav) ? session.result : null;
		if (!result && session.hasConditions) return null;
		if (result?.source && (session.requestStatus === "pending" || session.requestStatus === "failed")
			&& result.source.activeNav === source.activeNav && this.hasCommittedCatalogDesktopQuery) {
			return getCardFlowFoldScope(result.source, result);
		}
		return getCardFlowFoldScope(source, result);
	}

	private syncCardFoldingPreference(): void {
		const flow = this.cardFlowEl;
		if (!flow || this.trashViewClosed) return;
		const enabled = this.settingsService.getSettings().autoFoldLongCards === true;
		if (!enabled || this.cardFolding?.isEnabled()) {
			this.cardFolding?.setEnabled(enabled);
			return;
		}
		const folding = this.cardFolding ??= new MemoCardFolding(() => this.getMountedCardFlowMemos(),
			() => this.cardFlowCoordinator.getPendingVisibleCount(this.renderGeneration) !== null);
		folding.bind(flow);
		folding.setEnabled(true);
		const presentation = this.getCurrentCardFlowPresentation();
		this.syncCardFoldingList(presentation);
		for (const { memo, card } of this.getMountedCardFlowMemos()) this.trackCardFolding(card, memo);
	}

	private syncCardFoldingList(presentation: CardFlowPresentation): void {
		if (!this.cardFolding?.isEnabled()) return;
		const items = presentation.type === "items" && presentation.mode === "memo" ? presentation.memos : undefined;
		const session = this.viewStateController.search;
		const pending = this.activeNav === "favorites" ? !this.hasCurrentFavoriteWindow()
			: ["all", "review", "things"].includes(this.activeNav) && (!this.hasCommittedCatalogDesktopQuery
				|| this.catalogDefaultWaiting || this.cardFlowError || session.requestStatus === "pending" || session.requestStatus === "failed");
		// 提示头、等待与失败均不能当成已经接收的空结果。
		if (!items?.length && (pending || presentation.loading)) return;
		const scope = items?.length ? this.getDisplayedCardFoldScope() : null;
		this.cardFolding.setList(scope, pending || presentation.loading ? undefined : items, this.cardFlowMemoChanges);
	}

	private trackCardFolding(card: HTMLElement, memo: MemoRecord): void {
		if (!this.cardFolding?.isEnabled()) return;
		if (card.parentElement !== this.cardFlowEl || card.matches("[inert], [data-beacon-placeholder], [data-knomo-readonly-transition]")
			|| this.isDailyMemoRevoked(memo) || this.isRandomReunionMemoPending(memo)
			|| card.hasAttribute("data-beacon-top") && (this.beaconPresentation?.state !== "ready" || !this.isCurrentBeacon(memo))) {
			this.cardFolding.releaseCard(card);
			return;
		}
		const content = card.querySelector<HTMLElement>(".knomo-card-content");
		if (content) this.cardFolding.track(content, getMemoRenderKey(memo), this.memoMarkdownRenderer.hasRenderedMemo(content, "card-flow"));
	}

	private getCardFlowChangeIntent(previousViewStateKey: string): CardFlowChangeIntent {
		return getCardFlowChangeIntentKey(previousViewStateKey, {
			activeNav: this.activeNav,
			scopeFilter: this.scopeFilter,
			activeTagKey: this.activeTagKey,
			searchQuery: this.searchQuery,
			searchDateFilter: this.searchDateFilter,
			recordStatsSearchFilter: this.recordStatsSearchFilter,
			favoriteSort: this.getMainFavoriteSort(),
		});
	}

	private renderCardFlow(
		preserveCardMemoId: string | null = null,
		changeIntent: CardFlowChangeIntent = "content-change",
	): void {
		if (this.randomReunionContinuation) this.getRandomReunionContinuation();
		if (this.preservingReadonlyMemoPresentation) return;
		if (this.beaconMotion && !this.isDefaultListState()) this.syncBeaconMotion(undefined);
		if (!["all", "things", "review", "favorites"].includes(this.activeNav)) this.clearLoadingIndicators("cards");
		if (this.activeNav !== "record-stats") this.clearLoadingIndicators("stats");
		const lifecycleKey = this.getCardFlowDecorationLifecycleKey();
		const presentationChanged = this.recentLifecycleKey !== "" && this.recentLifecycleKey !== lifecycleKey;
		this.recentLifecycleKey = lifecycleKey;
		if (presentationChanged && this.getMainFavoriteSort() === undefined) {
			this.clearMobileCardBatchContinuation();
			this.renderGeneration += 1;
			this.forceRebuildCardFlow(changeIntent);
			return;
		}
		if (changeIntent === "view-scope-change") {
			this.forceRebuildCardFlow(changeIntent);
			return;
		}
		if (this.deferMobileCardFlowRender(preserveCardMemoId, false, changeIntent)) {
			return;
		}
		if (this.cardFlowEl === null) {
			return;
		}
		this.cardFlowDeferredForAllMemos = false;
		if (this.activeNav === "time-buoy") {
			this.renderTimeBuoyPage();
			return;
		}
		this.resetTimeBuoyCardFlow();
		if (this.activeNav === "record-stats") {
			this.renderRecordStatsPage();
			return;
		}
		this.recordStatsViewStateController.clearRendered();

		const presentation = this.retainReadonlyMemoPresentation(this.getCurrentCardFlowPresentation());
		if (presentation.type === "empty") {
			this.renderEmptyCardFlow(presentation);
			return;
		}
		this.syncCardFlowPresentation(presentation, preserveCardMemoId);
	}

	private renderRecordStatsPage(force = false): void {
		const cardFlow = this.cardFlowEl;
		if (cardFlow === null) {
			return;
		}
		this.cardFolding?.setList(null);
		this.clearLoadingIndicators("cards");
		const snapshot = this.recordStatsService.getSnapshot();
		const headers = getCatalogReadStatusHeaders({ status: { ...this.catalogStatus, relations: undefined }, coverage: this.catalogCoverage });
		const dailyEnabled = this.getDailyNotesStatus().enabled;
		if (!dailyEnabled) headers.unshift({ type: "summary", text: t("service.dailyNotesDisabled") });
		const blocked = !dailyEnabled || hasCatalogReadBlocker(this.catalogStatus, this.catalogCoverage);
		const waiting = snapshot.state === "idle" || snapshot.state === "loading";
		if (snapshot.state === "idle" && !blocked && this.catalogCoverage !== null && isCompleteCatalogCoverage(this.catalogCoverage)) {
			this.recordStatsPreparationController.schedulePreparation({
				isPreparedForSource: source => this.recordStatsService.isPreparedForSource(source),
				prepare: () => { if (!this.trashViewClosed && this.activeNav === "record-stats") void this.prepareRecordStats(); },
			});
		}
		const visible = waiting && !blocked
			? this.revealLoadingAfterDelay("stats", `stats:${this.memoSourceGeneration}`, () => this.renderRecordStatsPage()) : false;
		if (!waiting || blocked) this.clearLoadingIndicators("stats");
		const pending = { visible, blocked, headers };
		const countSource = this.getRecordStatsCountSource();
		const renderKey = JSON.stringify([this.getCardFlowStateKey(), pending, countSource, this.favoriteService?.revision]);
		if ((!force || waiting) && cardFlow.childElementCount > 0 && this.recordStatsViewStateController.isRendered(renderKey)) {
			return;
		}
		const recordStatsState = this.recordStatsViewStateController.getSnapshot();
		const rangeKey = JSON.stringify(recordStatsState);
		const selected = this.recordStatsService.select(recordStatsState.view, recordStatsState.selectedDate);
		const fallback = blocked || snapshot.error !== null ? null : undefined;
		let counts: RecordStatsCounts = { things: fallback, favorites: fallback };
		if (countSource !== null && snapshot.state === "ready" && selected) {
			counts = (this.recordStatsCountsController ??= new RecordStatsCountsController()).read({
				source: countSource,
				catalogRevision: this.catalogRevision,
				selected,
				read: this.catalogReadService,
				favorites: this.favoriteService,
				yieldToUi: signal => this.yieldToRecordStatsUi(signal),
				isCurrent: () => {
					const current = this.recordStatsViewStateController.getSnapshot();
					return current.view === recordStatsState.view && current.selectedDate.getTime() === recordStatsState.selectedDate.getTime()
						&& this.getRecordStatsCountSource() === countSource;
				},
				onUpdate: () => this.renderRecordStatsPage(true),
			});
		} else this.recordStatsCountsController?.clear();
		const contentKey = JSON.stringify([recordStatsState, selected ? { ...selected, referenced: undefined } : null,
			snapshot.state, snapshot.error, pending]);
		const existingPage = cardFlow.querySelector<HTMLElement>(".knomo-record-stats-page");
		if (selected && existingPage?.dataset.contentKey === contentKey) {
			syncKnomoReferencedMetric(existingPage, selected, snapshot, blocked);
			syncKnomoRecordStatsCounts(existingPage, counts);
			this.recordStatsViewStateController.markRendered(renderKey); return;
		}
		const scrollTop = existingPage?.dataset.rangeKey === rangeKey ? cardFlow.scrollTop : null;
		this.renderGeneration += 1;
		this.cardImageCache.capture(cardFlow, Platform.isMobile ? cardFlow : null);
		this.memoMarkdownRenderer.clear();
		this.cardImageLoadQueue.clear("card-flow");
		this.cardFlowCoordinator.resetFlowRuntime(this.containerEl.win);
		this.renderedCardMemos.clear();
		cardFlow.empty();
		const page = renderKnomoRecordStatsPage(cardFlow, {
			snapshot, pending, counts,
			selected,
			view: recordStatsState.view,
			createHiddenText: (container, name, text) => this.createHiddenText(container, name, text),
			canAdvance: this.recordStatsViewStateController.canAdvance(),
			canRetreat: this.recordStatsViewStateController.canRetreat(this.recordStatsService.getEarliestYear()),
		});
		page.dataset.contentKey = contentKey;
		page.dataset.rangeKey = rangeKey;
		this.recordStatsViewStateController.markRendered(renderKey);
		if (scrollTop !== null) cardFlow.scrollTop = Math.max(0, Math.min(scrollTop, cardFlow.scrollHeight - cardFlow.clientHeight));
	}

	private renderTimeBuoyPage(): void {
		const cardFlow = this.cardFlowEl;
		if (cardFlow === null) {
			return;
		}
		this.cardFolding?.setList(null);
		const snapshot = this.timeBuoyViewController.getSnapshot();
		const nextItems = snapshot[snapshot.activeTab];
		if (this.timeBuoyPanelEl?.id === `${this.getA11yId("time-buoy")}-panel-${snapshot.activeTab}`
			&& nextItems.length > this.timeBuoyRenderItems.length
			&& this.timeBuoyRenderItems.every((item, index) => item.memo === nextItems[index]?.memo
				&& item.primaryTargetDate === nextItems[index]?.primaryTargetDate)) {
			// 翻页追加保留已有卡片及高度，不重建已渲染的 Markdown。
			this.timeBuoyRenderItems = nextItems;
			this.renderNextTimeBuoyBatch(this.renderGeneration);
			return;
		}
		const panel = this.timeBuoyPanelEl ?? cardFlow.querySelector<HTMLElement>(".knomo-time-buoy-panel:not([hidden])");
		if (panel?.id === `${this.getA11yId("time-buoy")}-panel-${snapshot.activeTab}`
			&& !snapshot.loading && snapshot.error === null) {
			const wasPending = this.timeBuoyBatchFrameId !== null;
			if (wasPending) {
				this.containerEl.win.cancelAnimationFrame(this.timeBuoyBatchFrameId!);
				this.timeBuoyBatchFrameId = null;
			}
			const existing = new Map(Array.from(panel.querySelectorAll<HTMLElement>(".knomo-card"))
				.map(card => [card.getAttribute("data-memo-render-key") ?? card.getAttribute("data-memo-id"), card]));
			const previous = new Map(this.timeBuoyRenderItems.map(item => [getMemoRenderKey(item.memo), item]));
			const mounted = [...existing].flatMap(([key, card]) => {
				const memo = key ? previous.get(key)?.memo : undefined;
				return memo ? [{ memo, card }] : [];
			});
			const reading = new MemoReadingPosition(cardFlow, mounted), focus = new MemoFocusRestore(cardFlow, mounted);
			const count = Math.min(nextItems.length, Math.max(this.getInitialCardBatchSize(), existing.size, this.timeBuoyRenderedCount));
			const canRetain = (item: TimeBuoyTabItem) => {
				const key = getMemoRenderKey(item.memo), before = previous.get(key);
				return existing.has(key) && existing.get(key)!.getAttribute("data-knomo-readonly-transition") === null
					&& before && this.canReuseRenderedMemo(before.memo, item.memo)
					&& before.primaryTargetDate === item.primaryTargetDate
					&& JSON.stringify(before.targetDates) === JSON.stringify(item.targetDates);
			};
			const retainedCards = new Set(nextItems.slice(0, count).filter(canRetain).map(item => existing.get(getMemoRenderKey(item.memo))!));
			const handoff = new ReadyCardImageHandoff([...existing.values()].filter(card => !retainedCards.has(card)), cardFlow);
			const nextMemos = nextItems.map(item => item.memo);
			const readingChanges = this.cardFlowMemoChanges ?? this.dailyReadingBodies?.match(
				mounted.map(item => item.memo), nextMemos);
			const seedPlaceholder = this.createCardFlowRenderPlaceholders(mounted, nextMemos, readingChanges);
			this.removeTimeBuoyLoadMore();
			const cards: HTMLElement[] = [];
			for (const [index, item] of nextItems.slice(0, count).entries()) {
				const key = getMemoRenderKey(item.memo);
				let card = existing.get(key);
				if (card && this.isDailyMemoRevoked(item.memo)) {
					card = this.keepReadonlyCard(card);
				} else if (!canRetain(item)) {
					this.appendTimeBuoyBatchItems(panel, [item], index, this.renderGeneration, handoff);
					card = panel.lastElementChild as HTMLElement;
					seedPlaceholder(item.memo, card);
				}
				cards.push(card!);
			}
			const retained = new Set(cards);
			for (const card of existing.values()) if (!retained.has(card)) {
				this.renderedCardMemos.delete(card.getAttribute("data-memo-render-key") ?? card.getAttribute("data-memo-id")!);
				this.removeCardElement(card, false);
			}
			let following: HTMLElement | null = null;
			for (const card of [...cards].reverse()) {
				if (card.nextElementSibling !== following) panel.insertBefore(card, following);
				following = card;
			}
			this.timeBuoyPanelEl = panel;
			this.timeBuoyRenderItems = nextItems;
			this.timeBuoyRenderedCount = count;
			for (const item of nextItems.slice(0, count)) this.renderedCardMemos.set(getMemoRenderKey(item.memo), item.memo);
			syncTimeBuoyPanelState(panel, snapshot);
			this.renderTimeBuoyLoadMore(this.renderGeneration);
			const after = nextItems.slice(0, count).map((item, index) => ({ memo: item.memo, card: cards[index] }));
			reading.restore(after, readingChanges, true);
			focus.restore(after, this.cardFlowMemoChanges); focus.dispose();
			this.syncCardMenuState();
			if (wasPending && count < nextItems.length) this.renderNextTimeBuoyBatch(this.renderGeneration);
			this.scheduleDailyReadingCapture();
			return;
		}
		this.resetTimeBuoyCardFlow();
		this.renderGeneration += 1;
		const generation = this.renderGeneration;
		this.cardImageCache.capture(cardFlow, Platform.isMobile ? cardFlow : null);
		this.memoMarkdownRenderer.clear();
		this.cardImageLoadQueue.clear("card-flow");
		this.cardFlowCoordinator.resetFlowRuntime(this.containerEl.win);
		this.renderedCardMemos.clear();
		const result = renderTimeBuoyPage(cardFlow, this.timeBuoyViewController.getSnapshot(), {
			idPrefix: this.getA11yId("time-buoy"),
		});
		this.timeBuoyPanelEl = result.panelEl;
		this.timeBuoyRenderItems = result.items;
		this.renderNextTimeBuoyBatch(generation, this.getInitialCardBatchSize());
		this.syncCardMenuState();
	}

	private renderNextTimeBuoyBatch(generation: number, batchSize = CARD_BATCH_SIZE): void {
		if (this.isPresentationHidden()) return;
		const panel = this.timeBuoyPanelEl;
		if (panel !== null && generation === this.renderGeneration && this.timeBuoyBatchFrameId === null
			&& this.timeBuoyRenderedCount >= this.timeBuoyRenderItems.length) {
			void this.timeBuoyViewController.loadMore();
			return;
		}
		if (
			panel === null
			|| generation !== this.renderGeneration
			|| this.timeBuoyBatchFrameId !== null
			|| this.timeBuoyRenderedCount >= this.timeBuoyRenderItems.length
		) {
			return;
		}
		this.removeTimeBuoyLoadMore();
		const start = this.timeBuoyRenderedCount;
		const end = Math.min(start + batchSize, this.timeBuoyRenderItems.length);
		const items = this.timeBuoyRenderItems.slice(start, end);
		const synchronousCount = Platform.isMobile
			? Math.min(MOBILE_INITIAL_SYNC_CARD_COUNT, items.length)
			: items.length;
		this.appendTimeBuoyBatchItems(panel, items.slice(0, synchronousCount), start, generation);
		if (synchronousCount >= items.length) {
			this.finishTimeBuoyBatch(end, generation);
			return;
		}
		let offset = synchronousCount;
		const continueBatch = (): void => {
			this.timeBuoyBatchFrameId = null;
			if (generation !== this.renderGeneration || panel !== this.timeBuoyPanelEl) {
				return;
			}
			if (this.isPresentationHidden()) {
				this.timeBuoyRenderedCount = start + offset;
				this.deferMobileCardFlowRender(null, false, "content-change");
				return;
			}
			const nextOffset = Math.min(offset + MOBILE_CARD_FRAME_CHUNK_SIZE, items.length);
			this.appendTimeBuoyBatchItems(panel, items.slice(offset, nextOffset), start + offset, generation);
			offset = nextOffset;
			if (offset < items.length) {
				this.timeBuoyBatchFrameId = this.containerEl.win.requestAnimationFrame(continueBatch);
				return;
			}
			this.finishTimeBuoyBatch(end, generation);
		};
		this.timeBuoyBatchFrameId = this.containerEl.win.requestAnimationFrame(continueBatch);
	}

	private appendTimeBuoyBatchItems(
		panel: HTMLElement,
		items: readonly TimeBuoyTabItem[],
		renderIndexStart: number,
		generation: number,
		handoff?: ReadyCardImageHandoff,
	): void {
		appendTimeBuoyItems(panel, items, renderIndexStart, (container, item, renderIndex) => {
			const today = formatTimeBuoyDate(new Date());
			const status = item.primaryTargetDate === today
				? "today"
				: item.primaryTargetDate > today ? "upcoming" : "past";
			const label = item.primaryTargetDate === today
				? t("timeBuoy.surfacedToday", { date: item.primaryTargetDate })
				: t("timeBuoy.badge.single", { date: item.primaryTargetDate });
			this.renderMemoCardInContainer(
				container,
				item.memo,
				generation,
				renderIndex,
				true,
				false,
				"card-flow",
				null,
				null,
				{ status, label },
				handoff,
			);
			this.renderedCardMemos.set(getMemoRenderKey(item.memo), item.memo);
		});
	}

	private finishTimeBuoyBatch(renderedCount: number, generation: number): void {
		if (generation !== this.renderGeneration) {
			return;
		}
		this.timeBuoyRenderedCount = renderedCount;
		this.renderTimeBuoyLoadMore(generation);
	}

	private renderTimeBuoyLoadMore(generation: number): void {
		const panel = this.timeBuoyPanelEl;
		const remainingCount = this.timeBuoyRenderItems.length - this.timeBuoyRenderedCount;
		const hasNextPage = this.timeBuoyViewController.getSnapshot().nextCursor !== null;
		if (panel === null || (remainingCount <= 0 && !hasNextPage)) {
			return;
		}
		const button = renderKnomoLoadMoreButton(panel, {
			remainingCount: hasNextPage ? null : remainingCount,
			action: "load-more-time-buoy-cards",
			extraClass: "knomo-time-buoy-load-more",
			sentinel: true,
		});
		const Observer = (this.containerEl.win as WindowWithIntersectionObserver).IntersectionObserver;
		if (Observer === undefined || this.cardFlowEl === null) {
			return;
		}
		this.timeBuoyLoadMoreObserver = new Observer((entries) => {
			if (entries.some((entry) => entry.isIntersecting)) {
				this.renderNextTimeBuoyBatch(generation);
			}
		}, { root: this.cardFlowEl, rootMargin: "240px 0px" });
		this.timeBuoyLoadMoreObserver.observe(button);
	}

	private removeTimeBuoyLoadMore(): void {
		this.timeBuoyLoadMoreObserver?.disconnect();
		this.timeBuoyLoadMoreObserver = null;
		this.timeBuoyPanelEl?.querySelector<HTMLElement>(".knomo-time-buoy-load-more")?.remove();
	}

	private resetTimeBuoyCardFlow(): void {
		if (this.timeBuoyBatchFrameId !== null) {
			this.containerEl.win.cancelAnimationFrame(this.timeBuoyBatchFrameId);
			this.timeBuoyBatchFrameId = null;
		}
		this.removeTimeBuoyLoadMore();
		this.timeBuoyPanelEl = null;
		this.timeBuoyRenderItems = [];
		this.timeBuoyRenderedCount = 0;
	}

	private forceRebuildCardFlow(changeIntent: CardFlowChangeIntent = "content-change"): void {
		if (this.randomReunionContinuation) this.getRandomReunionContinuation();
		if (this.preservingReadonlyMemoPresentation) return;
		if (!["all", "things", "review", "favorites"].includes(this.activeNav)) this.clearLoadingIndicators("cards");
		if (this.activeNav !== "record-stats") this.clearLoadingIndicators("stats");
		if (this.deferMobileCardFlowRender(null, true, changeIntent)) {
			return;
		}
		if (this.cardFlowEl === null) {
			return;
		}
		this.cardFlowCoordinator.setPendingScrollRestore(null);
		const scrollTop = changeIntent === "view-scope-change"
			? 0
			: this.getCardFlowScrollTop() ?? 0;
		const flowTop = this.cardFlowEl.getBoundingClientRect().top;
		const anchorCard = changeIntent === "content-change"
			? this.getDirectCardElements(this.cardFlowEl).find((card) => card.getBoundingClientRect().bottom > flowTop) : undefined;
		const anchorKey = anchorCard?.getAttr("data-memo-render-key");
		const anchor = anchorCard && anchorKey ? { renderKey: anchorKey, offset: anchorCard.getBoundingClientRect().top - flowTop } : undefined;
		const initialBatchSize = changeIntent === "view-scope-change"
			? this.getInitialCardBatchSize()
			: Math.max(this.getInitialCardBatchSize(), this.getRenderedCardCount());
		if (changeIntent === "view-scope-change") {
			this.restoreCardFlowScrollTop(0);
		}
		if (this.activeNav === "time-buoy") {
			this.renderTimeBuoyPage();
			this.restoreCardFlowScrollTop(scrollTop);
			return;
		}
		this.resetTimeBuoyCardFlow();
		if (this.activeNav === "record-stats") {
			this.renderRecordStatsPage(true);
			this.restoreCardFlowScrollTop(scrollTop);
			return;
		}
		this.recordStatsViewStateController.clearRendered();
		const presentation = this.retainReadonlyMemoPresentation(this.getCurrentCardFlowPresentation());
		if (presentation.type === "empty") {
			if (!presentation.loading) {
				this.renderGeneration += 1;
				this.cardImageCache.capture(this.cardFlowEl, Platform.isMobile ? this.cardFlowEl : null, scrollTop);
				this.memoMarkdownRenderer.clear();
				this.cardImageLoadQueue.clear("card-flow");
			}
			this.renderEmptyCardFlow(presentation);
			return;
		}
		if (presentation.loading && changeIntent === "content-change") {
			this.syncCardFlowPresentation(presentation, null);
			return;
		}
		const generation = this.renderGeneration + 1;
		this.renderGeneration = generation;
		this.syncCardFoldingList(presentation);
		const mounted = this.getDirectCardElements(this.cardFlowEl).flatMap(card => {
			const key = card.getAttr("data-memo-render-key") ?? card.getAttr("data-memo-id");
			const memo = key ? this.renderedCardMemos.get(key) : undefined;
			return memo ? [{ memo, card }] : [];
		});
		const seedPlaceholder = this.createCardFlowRenderPlaceholders(mounted, presentation.memos);
		this.cardImageCache.capture(this.cardFlowEl, Platform.isMobile ? this.cardFlowEl : null, scrollTop);
		this.cardFolding?.resetCards();
		this.memoMarkdownRenderer.clear();
		this.cardImageLoadQueue.clear("card-flow");
		this.cardFlowCoordinator.resetFlowRuntime(this.containerEl.win);
		const headers = this.renderCardFlowHeaders(this.cardFlowEl, presentation.headers);
		if (this.beaconMotion) this.syncBeaconMotion(undefined);
		for (const child of Array.from(this.cardFlowEl.children)) {
			if (!headers.includes(child as HTMLElement)) child.remove();
		}
		this.renderedCardMemos.clear();
		this.cardFlowCoordinator.setPendingScrollRestore({ generation, scrollTop, visibleCount: initialBatchSize, anchor });
		this.renderCardFlowPresentation(presentation, generation, initialBatchSize, seedPlaceholder);
		this.syncCardFlowLoading(this.cardFlowEl, presentation.loading);
	}

	private deferMobileCardFlowRender(
		preserveCardMemoId: string | null,
		forceRebuild: boolean,
		changeIntent: CardFlowChangeIntent,
	): boolean {
		const hidden = this.isPresentationHidden();
		if (!hidden && this.presentingConfirmedSave) return false;
		return this.cardFlowCoordinator.deferMobileRender({
			isMobile: hidden || Platform.isMobile,
			composerOpen: hidden || this.composerOpen,
			preserveCardMemoId,
			forceRebuild,
			changeIntent,
		});
	}

	private getMemoFavoriteState(memo: MemoRecord) {
		const state = memo.status === "active" && memo.catalog ? this.favoriteService?.cardState(memo.catalog.observationHandle) : undefined;
		return state?.checking && !state.disabled ? { ...state, disabled: true } : state;
	}

	private handleFavoritesChanged(refresh: boolean, paths?: readonly string[]): void {
		if (this.trashViewClosed) return;
		if (this.favoriteWindow && this.favoriteWindow.identity !== this.favoriteService?.identity) {
			this.cancelFavoriteRequest();
			this.favoriteWindow = undefined;
		}
		if (refresh) this.favoriteQueryError = false;
		const desktopSelection = this.desktopFavoriteSelection;
		if (desktopSelection) {
			const current = this.getMemoFavoriteState(desktopSelection.memo);
			if (!desktopSelection.card.isConnected || current?.favoriteId !== desktopSelection.state.favoriteId
				|| current?.selection !== desktopSelection.state.selection
				|| current?.disabled !== desktopSelection.state.disabled) this.closeCardMenu();
		}
		this.queueFavoriteRefresh(refresh, paths);
	}

	private queueFavoriteRefresh(refreshList: boolean, paths?: Iterable<string>): void {
		const win = this.containerEl.win;
		const pending = this.favoriteRefresh;
		const next = pending ?? { win, frame: 0, refreshList, paths: paths && new Set(paths) };
		if (pending) {
			pending.refreshList ||= refreshList;
			if (!paths) pending.paths = undefined;
			else for (const path of paths) pending.paths?.add(path);
			if (pending.win === win) return;
			pending.win.cancelAnimationFrame(pending.frame);
		}
		next.win = win;
		next.frame = win.requestAnimationFrame(() => {
			if (this.favoriteRefresh !== next) return;
			this.favoriteRefresh = undefined;
			if (this.trashViewClosed) return;
			this.syncFavoriteCards(next.paths);
			if (!next.refreshList) return;
			if (this.isPresentationHidden()) { this.pendingViewRefresh ??= false; return; }
			if (this.mobileSearchPageOpen && this.getMobileSearchCollection() === "favorites") {
				void this.mobileSearchController.refreshAppliedResults();
				return;
			}
			if (this.activeNav === "record-stats") {
				if (this.isRecordStatsPageVisible()) this.renderRecordStatsPage(true);
				return;
			}
			if (this.activeNav === "favorites") {
				this.renderCardFlow();
				void this.loadFavorites();
			}
		});
		this.favoriteRefresh = next;
	}

	private syncFavoriteCards(paths?: ReadonlySet<string>): void {
		if (!this.favoriteService) return;
		const sync = (card: HTMLElement, memo: MemoRecord | null | undefined) => {
			if (!memo?.catalog || (paths && !paths.has(memo.dailyRef.path))) return;
			this.favoriteService?.checkVisible(memo.dailyRef.path);
			syncMemoCardFavorite(card, this.getMemoFavoriteState(memo));
		};
		for (const card of this.cardFlowEl?.findAll(".knomo-card") ?? []) {
			const key = card.getAttr("data-memo-render-key");
			if (key) sync(card, this.renderedCardMemos.get(key));
		}
		this.mobileSearchController?.forEachRenderedCard(sync);
		for (const card of this.relationsPage?.el?.findAll(".knomo-card") ?? []) {
			const id = card.getAttr("data-memo-id");
			if (id) sync(card, this.relationsPage?.findMemo(id));
		}
	}

	private getCurrentFavoriteWindow() {
		const current = this.favoriteWindow;
		return this.favoriteService?.isCurrent?.() !== false && current?.identity === this.favoriteService?.identity
			&& current?.key === this.getFavoriteWindowKey() ? current : undefined;
	}

	private getFavoriteWindowKey(filter = this.buildCatalogActiveQuery(true)): string {
		return JSON.stringify([getCatalogQueryKey(filter), this.getMainFavoriteSort() ?? "stats"]);
	}

	private getVisibleFavorites(): MemoRecord[] {
		const window = this.getCurrentFavoriteWindow();
		return !window ? [] : this.hasCurrentFavoriteWindow() ? window.memos : window.memos.filter(memo => this.canReadFavorite(memo));
	}

	private hasCurrentFavoriteWindow(): boolean {
		const window = this.getCurrentFavoriteWindow();
		return this.favoriteService?.status === "ready" && !!window && window.version === this.favoriteService.revision && !window.waiting
			&& !this.favoriteQueryError;
	}

	private canReadFavorite(memo: MemoRecord): boolean {
		return !!memo.catalog && !this.isDailyMemoRevoked(memo)
			&& this.favoriteService?.canRead?.(memo.catalog.observationHandle, memo.catalog.favorite?.favoriteId) !== false;
	}

	private confirmFavoriteMemo(before: MemoRecord, after: MemoRecord): MemoRecord | undefined {
		const favorite = before.catalog?.favorite;
		if (!favorite || !after.catalog) return undefined;
		const current = this.favoriteService?.getConfirmedTime(after.catalog.observationHandle, favorite.favoriteId);
		return current?.starredAt === favorite.starredAt ? { ...after, catalog: { ...after.catalog, favorite: current } } : undefined;
	}

	private cancelFavoriteRequest(): void {
		this.favoriteRequest?.controller.abort();
		this.favoriteRequest = undefined;
		const count = this.favoriteWindow?.count;
		count?.request?.abort();
		if (count) count.request = undefined;
	}

	private async loadFavorites(append = false, retries = 2): Promise<boolean> {
		const service = this.favoriteService;
		if (!service || this.activeNav !== "favorites" || this.trashViewClosed || this.isPresentationHidden() || this.mobileSearchPageOpen) return false;
		if (service.isCurrent?.() === false || service.status !== "ready") {
			this.cancelFavoriteRequest();
			return true;
		}
		const today = new Date();
		const filter = this.buildCatalogActiveQuery(true, today);
		const key = this.getFavoriteWindowKey(filter), version = service.revision, identity = service.identity;
		const sort = this.getMainFavoriteSort();
		const session = this.viewStateController.search;
		const draftVersion = session.version;
		const previous = this.getCurrentFavoriteWindow();
		const continuation = getFavoriteRefreshContinuation(previous?.continuation, key, service);
		const extend = append && !continuation;
		if (append && (this.favoriteRequest || (extend && (!previous?.cursor || !this.hasCurrentFavoriteWindow())))) return false;
		const pending = this.favoriteRequest;
		if (!append && pending && !pending.append && pending.key === key && pending.version === version
			&& pending.draftVersion === draftVersion) return true;
		if (!append) this.cancelFavoriteRequest();
		const controller = new AbortController();
		const request = this.favoriteRequest = { controller, key, version, append, draftVersion };
		const acceptSource = this.prepareCatalogResultAcceptance();
		const current = () => !controller.signal.aborted && !this.trashViewClosed && this.activeNav === "favorites"
			&& !this.mobileSearchPageOpen && key === this.getFavoriteWindowKey() && service.isCurrent?.() !== false
			&& version === service.revision && identity === service.identity && draftVersion === session.version;
		session.beginRequest();
		this.navigatorBridge?.onNavigationStateChanged?.();
		try {
			let cursor = continuation?.cursor ?? (extend ? previous?.cursor : null);
			const memos = [...(extend ? previous!.memos : continuation?.memos ?? [])];
			const pageBudget = append || continuation ? 1 : Math.max(1, previous?.pagesRead ?? 1);
			const target = Math.max(1, previous?.memos.length ?? 0);
			let pages = 0;
			let page: CatalogMemoPage;
			do {
				page = await queryFavorites(this.catalogReadService, service, { ...filter, limit: CATALOG_PAGE_SIZE, cursor }, controller.signal, sort);
				if (!current() || !page.favoriteProgress) return false;
				if (page.readState === "storage_unavailable" && page.favoriteProgress.persisted) throw new Error("Favorites query storage unavailable.");
				if (page.invalidated) throw new CatalogDiscoveryInvalidatedError();
				memos.push(...page.items.map(toCatalogMemoView));
				cursor = page.nextCursor;
				pages++;
			} while (cursor && pages < pageBudget && memos.length < target);
			if (!extend && previous?.memos.length && page.favoriteProgress.waiting > 0) {
				// 索引和 Daily 尚未对齐时，部分结果不能把已读窗口缩短。
				this.favoriteQueryError = false;
				this.favoriteWindow = { ...previous, waiting: page.favoriteProgress, continuation: undefined };
				return true;
			}
			const pagesRead = (extend ? previous!.pagesRead : continuation?.pagesRead ?? 0) + pages;
			if (!extend && sort && previous && cursor?.favorites && memos.length < target
				&& hasReadableFavoritesOutsideWindow(previous.memos, memos, memo => this.canReadFavorite(memo))) {
				// 本轮游标只接续新结果，已读窗口保留原时间和标题。
				this.favoriteQueryError = false;
				this.favoriteWindow = { ...previous, cursor: null, waiting: page.favoriteProgress,
					continuation: { key, cursor, memos, pagesRead } };
				return true;
			}
			if (this.externallyInvalidatedDailyRevisions?.size) {
				await this.assertExternalDailyFilesIndexed();
				if (!current()) return false;
				acceptSource();
				this.pageRefreshError = null;
				this.syncPageFeedback();
			} else acceptSource(false);
			this.favoriteQueryError = false;
			this.favoriteWindow = { key, version, identity, memos, cursor, progress: page.favoriteProgress,
				pagesRead, count: extend ? previous?.count : undefined,
				timeContext: sort ? createFavoriteTimeContext() : undefined };
			this.commitDesktopSearchResult(filter, page.catalogRevision, catalogCoverageKey(page.coverage), today);
			if (!extend && cursor && !page.favoriteProgress.waiting && !page.favoriteProgress.missing) {
				const controller = new AbortController();
				const count: { value: number | null; request?: AbortController } = { value: null, request: controller };
				this.favoriteWindow.count = count;
				void countFavorites(this.catalogReadService, service, filter, page, controller.signal).then(value => {
					if (!controller.signal.aborted && current()) count.value = value;
				}).catch(error => {
					if (!controller.signal.aborted && !(error instanceof CatalogDiscoveryInvalidatedError)) logContinuationFailure("view", "favorites-count", error);
				}).finally(() => {
					count.request = undefined;
					if (!controller.signal.aborted && this.getCurrentFavoriteWindow()?.count === count && current()) this.renderCardFlow();
				});
			}
			return true;
		} catch (error) {
			const stillCurrent = current();
			if (stillCurrent && continuation && previous?.continuation === continuation) previous.continuation = undefined;
			if (stillCurrent && error instanceof CatalogDiscoveryInvalidatedError && retries > 0) {
				this.favoriteRequest = undefined;
				return this.loadFavorites(false, retries - 1);
			}
			if (stillCurrent && !(error instanceof CatalogDiscoveryInvalidatedError) && !(error instanceof CatalogQueryCancelledError)) {
				this.favoriteQueryError = true;
				logContinuationFailure("view", "favorites-query", error);
			}
			return false;
		} finally {
			if (this.favoriteRequest === request) {
				this.favoriteRequest = undefined;
				if (session.requestStatus === "pending") session.requestStatus = session.result ? "ready" : "idle";
				if (current()) this.renderCardFlow();
				this.navigatorBridge?.onNavigationStateChanged?.();
			}
		}
	}

	private getFavoritePresentation(): CardFlowPresentation {
		const window = this.getCurrentFavoriteWindow();
		const memos = this.getVisibleFavorites();
		const continuation = window?.continuation && getFavoriteRefreshContinuation(window.continuation, window.key, this.favoriteService);
		const progress = window?.continuation && !continuation ? undefined
			: window?.waiting ?? (window?.version === this.favoriteService?.revision ? window?.progress : undefined);
		const feedback = getFavoriteFeedback(this.favoriteService, progress, memos.length > 0,
			!!(window?.cursor || continuation), this.favoriteQueryError);
		const count = this.getFavoriteResultCount();
		const pending = !!feedback?.loading || (progress !== undefined && window?.count?.request !== undefined && !this.favoriteQueryError);
		const copy = getRegularFilterCopy({
			...this.viewStateController.getSearchSourceContext(),
			searchQuery: this.searchQuery, searchDateFilter: this.searchDateFilter,
		}, count, pending, window ? this.viewStateController.search.result : null, this.canApplySearchDateAction(),
			this.getMainFavoriteSort() === "starred");
		const headers: CardFlowHeader[] = copy ? [{ type: "result-summary", summary: copy.summary }] : [];
		if (memos.length === 0 && feedback) return { type: "empty", title: feedback.title, description: feedback.description,
			loading: feedback.loading, headers };
		if (feedback && !feedback.loading) {
			headers.push({ type: "summary", text: `${feedback.title} ${feedback.description}`.trim(), feedback: true });
		}
		return { type: "items", mode: "memo", headers, memos };
	}

	private getFavoriteResultCount(): number | null {
		const window = this.getCurrentFavoriteWindow();
		const accepted = window?.progress;
		return window && this.hasCurrentFavoriteWindow() && accepted && !accepted.missing && !accepted.waiting
			? window.cursor ? window.count?.value ?? null : accepted.matched : null;
	}

	private getCurrentCardFlowPresentation(): CardFlowPresentation {
		if (this.activeNav === "favorites") return this.getFavoritePresentation();
		// 焦点和可见性检查也会重绘；首批结果未确认时不能按空数组显示空库。
		const defaultFeed = this.isDefaultListState();
		if (["all", "things", "review"].includes(this.activeNav)
			&& (!this.hasCommittedCatalogDesktopQuery || (defaultFeed && this.catalogDefaultWaiting))
			&& (defaultFeed || !this.hasVisibleConfirmedMemoPresentation()) && this.cardFlowError === null) {
			if (!this.getDailyNotesStatus().enabled) return { type: "empty", title: t("service.dailyNotesDisabled"), description: "" };
			const headers = getCatalogReadStatusHeaders({ status: this.catalogStatus, coverage: this.catalogCoverage });
			const loading = !hasCatalogReadBlocker(this.catalogStatus, this.catalogCoverage)
				&& (this.initialCatalogQueryPending || this.catalogReadState === "history_building");
			const confirmed = defaultFeed && this.hasConfirmedMemoPresentation ? this.getFilteredMemos() : [];
			const today = defaultFeed && (this.catalogTodayTimeBuoys || this.confirmedTodayTimeBuoys?.length) ? this.getTodayTimeBuoyItems() : [];
			const memos = mergeTodayTimeBuoyFeed(confirmed, today);
			if (memos.length > 0 || !loading) return { type: "items", memos, mode: "memo", headers, loading };
			return { type: "empty", title: "", description: "", loading, headers };
		}
		const randomSnapshot = this.randomReunionController.getSnapshot();
		// 普通列表的读取错误不能遮住随机批次自己的结果与错误。
		const cardFlowError = this.activeNav === "random" && !this.randomDayOpen ? null : this.cardFlowError;
		const shuffleDaySnapshot = this.shuffleDayController.getSnapshot();
		const trashSnapshot = this.trashMemoController.getSnapshot();
		const shouldLoadListMemos = cardFlowError === null
			&& this.activeNav !== "trash"
			&& this.activeNav !== "shuffleDay";
		const todayItems = this.getTodayTimeBuoyItems();
		const memos = shouldLoadListMemos ? mergeTodayTimeBuoyFeed(this.getFilteredMemos(), todayItems) : [];
		const matchedTotalCount = this.getCatalogPresentationTotalCount();
		const countPending = this.catalogDesktopCountController != null || this.catalogDesktopQueryController != null;
		let presentation = getCardFlowPresentation({
			cardFlowError: this.activeNav === "shuffleDay" ? null : cardFlowError,
			activeNav: this.activeNav,
			randomReunionStatus: randomSnapshot.status,
			randomReunionError: randomSnapshot.error,
			shuffleDay: shuffleDaySnapshot,
			randomDay: this.randomDayOpen ? this.randomDayController.getSnapshot() : undefined,
			memos,
			matchedTotalCount,
			countPending,
			regularFilterCopy: shouldLoadListMemos
				&& (this.activeNav === "all" || this.activeNav === "things")
				? getRegularFilterCopy({
				...this.viewStateController.getSearchSourceContext(),
				searchQuery: this.searchQuery, searchDateFilter: this.searchDateFilter,
			}, matchedTotalCount, countPending, this.viewStateController.search.result, this.canApplySearchDateAction()) : null,
			trashLoading: trashSnapshot.trashLoading,
			trashError: trashSnapshot.trashError,
			trashMemos: trashSnapshot.trashMemos,
			trashCount: trashSnapshot.trashCount,
			trashClearBusy: trashSnapshot.trashClearBusy,
		});
		if (presentation.type === "empty" && this.shouldShowTimeBuoyIntro() && this.cardFlowError === null) {
			presentation = { type: "items", memos: [], mode: "memo", headers: [] };
		}
		if (this.isReferrerQuery() && presentation.type === "items") {
			presentation = { ...presentation, headers: presentation.headers.map(header => header.type === "result-summary"
				? { ...header, relationCount: true } : header) };
		}
		if (cardFlowError === null && this.activeNav !== "trash") {
			const headers = getCatalogReadStatusHeaders({
				status: this.catalogStatus,
				coverage: this.catalogCoverage,
			});
			const queryCovered = this.catalogCoverage !== null && isQueryCovered(this.catalogCoverage,
				this.viewStateController.search.result?.filter ?? this.buildCatalogActiveQuery(true));
			if (["all", "things", "review"].includes(this.activeNav) && !queryCovered
				&& (this.activeNav === "things" || presentation.type === "empty") && headers.length === 0
				&& matchedTotalCount === null) {
				headers.push({ type: "summary", text: t("catalog.incompleteResults") });
			}
			if (this.catalogStatus.relations?.complete === false && this.isReferrerQuery()
				&& presentation.type === "empty") presentation = { type: "items", memos: [], mode: "memo", headers: [] };
			if (headers.length === 0) return presentation;
			const keepHistoryStatus = (this.activeNav === "random" && !this.randomDayOpen)
				|| (this.activeNav === "shuffleDay" && shuffleDaySnapshot.status === "waiting-for-catalog");
			if (presentation.type === "empty" && keepHistoryStatus) {
				return { ...presentation, headers: [...headers, ...(presentation.headers ?? [])] };
			}
			return presentation.type === "items"
				? { ...presentation, headers: [...headers, ...presentation.headers] }
				: { type: "items", memos: [], mode: "memo", headers };
		}
		return presentation;
	}

	private getCatalogPresentationTotalCount(): number | null {
		if (this.catalogStatus.relations?.complete === false || this.catalogCoverage?.configurationComplete === false
			|| hasCatalogReadBlocker(this.catalogStatus, this.catalogCoverage)
			|| this.viewStateController.search.requestStatus === "failed") {
			this.catalogDesktopCountPresentation = null;
			return null;
		}
		if (typeof this.catalogDesktopTotalCount === "number") {
			if (this.hasCommittedCatalogDesktopQuery && ["all", "things", "review"].includes(this.activeNav)) {
				// 首次展示就保留摘要，避免查询先于进度通知返回时将其撤下。
				this.catalogDesktopCountPresentation = {
					queryKey: getCatalogQueryKey(this.viewStateController.search.result?.filter ?? this.buildCatalogActiveQuery(true)),
					count: this.catalogDesktopTotalCount,
				};
			}
			return this.catalogDesktopTotalCount;
		}
		if (!["all", "things", "review"].includes(this.activeNav)) return null;
		const cached = this.catalogDesktopCountPresentation;
		return cached && cached.queryKey === getCatalogQueryKey(this.viewStateController.search.result?.filter ?? this.buildCatalogActiveQuery(true))
			&& (cached.queryKey === this.getCatalogQueryFingerprint(true) || cached.queryKey === this.getCatalogQueryFingerprint(false))
			? cached.count : null;
	}

	private getRecentTimeFlowContext() {
		return createRecentTimeFlowContext(new Date(),
			this.settingsService.getSettings().recentTimeFlowEnabled && this.isDefaultListState(),
			new Set([...this.getTodayTimeBuoyItems().map((item) => getMemoRenderKey(item.memo)),
				...(this.beaconPresentation?.state === "ready" && this.beaconPresentation.memo ? [getMemoRenderKey(this.beaconPresentation.memo)] : [])]));
	}

	private prepareRecentTimeFlow(): void {
		this.recentTimeFlowContext = this.getRecentTimeFlowContext();
		this.favoriteRenderTimeContext = this.getCurrentFavoriteTimeContext();
		this.recentLifecycleKey = this.getCardFlowDecorationLifecycleKey();
		this.recentDecorations = new RecentTimeFlowDecorations(this.recentTimeFlowContext);
		this.beyondTodayDecorations = new BeyondTodayDecorations(this.getBeyondTodayContext());
	}

	private getBeyondTodayContext(): BeyondTodayContext | null {
		return this.activeNav === "review" ? this.beyondTodayContext ?? null : this.getCurrentFavoriteTimeContext()?.calendar ?? null;
	}

	private getCurrentFavoriteTimeContext(): FavoriteTimeContext | undefined {
		return this.getMainFavoriteSort() ? this.getCurrentFavoriteWindow()?.timeContext : undefined;
	}

	private getCardFlowDecorationLifecycleKey(): string {
		const context = this.getRecentTimeFlowContext();
		return JSON.stringify([context.enabled, context.enabled ? context.dates : [], this.getBeyondTodayContext(), getKnomoLocale(),
			this.getCurrentFavoriteTimeContext()?.key]);
	}

	private renderMemoDecoration(container: HTMLElement, memo: MemoRecord): HTMLElement | null {
		if (this.isTopBeacon(memo)) return null;
		const sort = this.getMainFavoriteSort();
		const group = sort
			? this.beyondTodayDecorations?.nextDate(getFavoriteTimePresentation(memo, sort, this.favoriteRenderTimeContext)?.date)
			: this.beyondTodayDecorations?.next(memo);
		if (group) return renderBeyondTodayGroup(container, group);
		const decoration = this.recentDecorations.next(memo);
		return decoration === null ? null : this.renderRecentDecoration(container, decoration);
	}

	private renderRecentDecoration(container: HTMLElement, decoration: RecentDecoration): HTMLElement {
		if (decoration.kind === "history") {
			return container.createDiv({ cls: "knomo-recent-flow-decoration knomo-recent-flow-history", text: t("recentTimeFlow.history") });
		}
		const labels = [t("recentTimeFlow.today"), t("recentTimeFlow.yesterday"), t("recentTimeFlow.twoDaysAgo")];
		const header = container.createDiv({ cls: "knomo-recent-flow-decoration knomo-recent-flow-date" });
		header.createSpan({ cls: "knomo-recent-flow-relative", text: labels[decoration.day] });
		header.createSpan({ cls: "knomo-recent-flow-calendar", text: ` ${formatRecentCalendarDate(decoration.date, getKnomoLocale())}` });
		return header;
	}

	private getCurrentCatalogTodayTimeBuoys(): TodayTimeBuoySnapshot | undefined {
		const snapshot = this.catalogTodayTimeBuoys;
		if (snapshot?.todayValid && this.shouldShowTodayTimeBuoys()
			&& (this.catalogTodayIsCurrent?.() !== false || this.getAcceptedDefaultHistoryWindow()?.paginationPause)
			&& snapshot.todayDate === formatTimeBuoyDate(new Date()) && snapshot.todayRevision === this.catalogRevision) return snapshot;
	}

	private getTodayTimeBuoyItems() {
		if (!this.shouldShowTodayTimeBuoys()) {
			return [];
		}
		const paused = this.getPausedTodayTimeBuoys();
		if (paused) return paused;
		const snapshot = this.getCurrentCatalogTodayTimeBuoys();
		const items = snapshot?.today ?? [];
		const confirmed = buildTimeBuoyTabItems([...(this.confirmedTodayTimeBuoys ?? []).map(item => item.memo)], "today", formatTimeBuoyDate(new Date()));
		const combined = [...new Map([...items, ...confirmed].map(item => [item.memo.id, item])).values()];
		return this.confirmedDailyMemos?.pending ? this.projectTodayTimeBuoys({ ...snapshot,
			today: combined, todayDate: formatTimeBuoyDate(new Date()), todayRevision: this.catalogRevision,
			todayValid: snapshot?.todayValid ?? false, todayError: snapshot?.todayError ?? null }).today : combined;
	}

	private getPausedTodayTimeBuoys(): TimeBuoyTabItem[] | undefined {
		const window = this.getAcceptedDefaultHistoryWindow();
		const page = window?.paginationPause ? window.todayPage : undefined;
		return page?.hasMore && page.date === formatTimeBuoyDate(new Date()) ? page.items : undefined;
	}

	private projectTodayTimeBuoys(snapshot: TodayTimeBuoySnapshot, inserted: readonly MemoRecord[] = []): TodayTimeBuoySnapshot {
		const today = snapshot.todayDate ?? formatTimeBuoyDate(new Date());
		const memos = [...snapshot.today.map(item => item.memo), ...inserted];
		return { ...snapshot, today: buildTimeBuoyTabItems(this.confirmedDailyMemos?.merge(memos) ?? memos, "today", today) };
	}

	private projectConfirmedTimeBuoySnapshot(snapshot: TimeBuoyViewSnapshot): TimeBuoyViewSnapshot {
		if (!this.confirmedDailyMemos?.pending) return snapshot;
		const today = formatTimeBuoyDate(new Date());
		const project = (tab: TimeBuoyTab) => buildTimeBuoyTabItems(
			this.confirmedDailyMemos!.merge(snapshot[tab].map(item => item.memo)), tab, today);
		const projected = { ...snapshot, today: project("today"), upcoming: project("upcoming"), past: project("past") };
		return projected[projected.activeTab].length > 0
			? { ...projected, loading: false, error: null, refreshError: projected.error ?? projected.refreshError } : projected;
	}

	private shouldShowTodayTimeBuoys(): boolean {
		return this.settingsService.getSettings().timeBuoyEnabled && this.isDefaultListState();
	}

	private renderEmptyCardFlow(presentation: Extract<CardFlowPresentation, { type: "empty" }>): void {
		if (this.cardFlowEl === null) {
			return;
		}
		this.syncCardFoldingList(presentation);
		let visible = false;
		let showLoadingText = false;
		if (presentation.loading) {
			visible = this.revealLoadingAfterDelay("cards", `${this.memoSourceGeneration}:${this.getCardFlowViewStateKey()}`, () => this.renderCardFlow());
			showLoadingText = visible && this.activeNav === "favorites";
			const key = JSON.stringify([presentation, visible]);
			if (this.pendingCardFlowKey === key
				&& this.cardFlowEl.querySelector(showLoadingText ? ".knomo-empty-state[aria-live]" : ".knomo-loading-placeholder")) return;
			this.pendingCardFlowKey = key;
		} else {
			this.clearLoadingIndicators("cards");
			this.pendingCardFlowKey = null;
		}
		this.cardFlowCoordinator.setPendingScrollRestore(null);
		this.cardFlowCoordinator.resetFlowRuntime(this.containerEl.win);
		for (const card of this.getDirectCardElements(this.cardFlowEl)) {
			this.removeCardElement(card);
		}
		const headers = this.renderCardFlowHeaders(this.cardFlowEl, presentation.headers ?? []);
		for (const child of Array.from(this.cardFlowEl.children)) {
			if (!headers.includes(child as HTMLElement)) child.remove();
		}
		this.renderedCardMemos.clear();
		if (presentation.loading && !showLoadingText) renderKnomoLoadingPlaceholder(this.cardFlowEl, visible);
		else renderKnomoEmptyState(this.cardFlowEl, presentation.title, presentation.description, showLoadingText);
		this.renderHistoryLoadMore();
	}

	private syncCardFlowLoading(container: HTMLElement, loading?: boolean): void {
		this.pendingCardFlowKey = null;
		const previous = container.querySelector<HTMLElement>(":scope > .knomo-loading-placeholder");
		if (loading) {
			const visible = this.revealLoadingAfterDelay("cards", `${this.memoSourceGeneration}:${this.getCardFlowViewStateKey()}`, () => this.renderCardFlow());
			if (previous && !!previous.querySelector(".knomo-loading-skeleton") === visible) {
				if (previous !== container.lastElementChild) container.append(previous);
			} else {
				previous?.remove();
				renderKnomoLoadingPlaceholder(container, visible);
			}
		} else {
			previous?.remove();
			this.clearLoadingIndicators("cards");
		}
	}

	private syncCardFlowPresentation(
		presentation: Extract<CardFlowPresentation, { type: "items" }>,
		preserveCardMemoId: string | null,
	): void {
		if (this.preservingReadonlyMemoPresentation) return;
		presentation = this.retainReadonlyMemoPresentation(presentation);
		const cardFlow = this.cardFlowEl;
		if (cardFlow === null) {
			return;
		}
		this.cardFlowCoordinator.clearMobileBatchContinuation(this.containerEl.win);
		this.prepareRecentTimeFlow();

		const existingCards = new Map(
			this.getDirectCardElements(cardFlow)
				.map((card) => [card.getAttr("data-memo-render-key") ?? card.getAttr("data-memo-id"), card] as const)
				.filter((entry): entry is [string, HTMLElement] => entry[0] !== null),
		);
		const mounted = [...existingCards].flatMap(([key, card]) => {
			const memo = this.renderedCardMemos.get(key);
			return memo ? [{ memo, card }] : [];
		});
		// 提升或移出的卡片改用相邻记录作阅读锚点，不能把当前位置跟随它跳到顶部。
		const reading = new MemoReadingPosition(cardFlow, mounted.filter(({ memo, card }) =>
			card.hasAttribute("data-beacon-top") === this.isTopBeacon(memo))), focus = new MemoFocusRestore(cardFlow, mounted);
		this.syncCardFoldingList(presentation);
		const pendingVisibleCount = this.cardFlowCoordinator.getPendingVisibleCount(this.renderGeneration);
		const readingChanges = this.cardFlowMemoChanges ?? this.dailyReadingBodies?.match(mounted.map(item => item.memo), presentation.memos);
		const seedPlaceholder = this.createCardFlowRenderPlaceholders(mounted, presentation.memos, readingChanges);
		const visibleCount = Math.min(
			presentation.memos.length,
			Math.max(this.getInitialCardBatchSize(), existingCards.size, pendingVisibleCount ?? 0),
		);
		const visibleMemos = presentation.memos.slice(0, visibleCount);
		const desiredKeys = new Set(visibleMemos.map(getMemoRenderKey));
		const handoff = presentation.mode === "memo" ? new ReadyCardImageHandoff(
			[...existingCards].filter(([key, card]) => !desiredKeys.has(key) || card.hasAttribute("data-knomo-readonly-transition")).map(([, card]) => card), cardFlow,
		) : undefined;
		// 先读完整旧布局，再撤下分组与头部，避免浏览器锚定临时收缩的列表。
		this.cardFlowCoordinator.removeSentinel();
		const headers = this.renderCardFlowHeaders(cardFlow, presentation.headers);
		for (const child of Array.from(cardFlow.children)) {
			if (presentation.loading && child.classList.contains("knomo-loading-placeholder")) continue;
			if (child.instanceOf(HTMLElement) && !child.hasClass("knomo-card") && !headers.includes(child)) {
				for (const card of child.findAll(".knomo-card")) this.removeCardImageTargets(card);
				child.remove();
			}
		}
		const renderedCards: HTMLElement[] = [];
		const syncTimeBuoy = presentation.mode === "memo" && this.isDefaultListState();
		const syncFavorites = this.favoriteService && this.activeNav === "favorites";

		for (const [index, memo] of visibleMemos.entries()) {
			const renderKey = getMemoRenderKey(memo);
			const existingCard = existingCards.get(renderKey) ?? null;
			const previousMemo = this.renderedCardMemos.get(renderKey) ?? null;
			const topBeacon = this.isTopBeacon(memo);
			const favoriteTime = getFavoriteTimePresentation(memo, this.getMainFavoriteSort(), this.favoriteRenderTimeContext);
			let card: HTMLElement;
			if (existingCard !== null && (this.beaconPlaceholder?.memo.id === memo.id || this.getReadonlyMemoPresentation()?.cards.has(memo.id)
				|| this.isRandomReunionMemoPending(memo) || this.isDailyMemoRevoked(memo))) {
				card = this.keepReadonlyCard(existingCard);
			} else if (
				existingCard !== null
				&& !existingCard.hasAttribute("data-knomo-readonly-transition")
				&& !existingCard.hasAttribute("data-beacon-placeholder")
				&& existingCard.hasAttribute("data-beacon-top") === topBeacon
				&& (presentation.mode !== "memo" || favoriteTime || existingCard.getAttr("data-time-presentation") === JSON.stringify(
					topBeacon ? { mode: "full" } : getRecentMemoPresentation(memo, this.recentTimeFlowContext).time))
				&& (
					preserveCardMemoId === memo.id
					|| this.canReuseRenderedMemo(previousMemo, memo)
				)
			) {
				card = existingCard;
				if (favoriteTime) syncMemoCardFavoriteTime(card, memo, favoriteTime);
				if (syncTimeBuoy) syncMemoCardTimeBuoy(card, this.getVisibleMemoTimeBuoy(memo));
				if (card.hasAttribute("data-beacon-top")) this.syncBeaconMotion(card);
				const content = card.querySelector<HTMLElement>(".knomo-card-content") ?? card.querySelector<HTMLElement>(".knomo-card-body");
				if (content && presentation.mode === "memo") this.memoMarkdownRenderer.refreshSearchHits(memo, content, "card-flow");
			} else if (existingCard !== null) {
				card = this.replaceMemoCard(existingCard, previousMemo, memo, index, presentation.mode, handoff);
				if (presentation.mode === "memo") seedPlaceholder(memo, card);
			} else {
				card = this.renderCardForMode(cardFlow, memo, this.renderGeneration, index, presentation.mode, null, null, handoff);
				if (presentation.mode === "memo") seedPlaceholder(memo, card);
			}
			if (this.isDailyMemoRevoked(memo)) card = this.keepReadonlyCard(card);
			if (presentation.mode === "memo") this.trackCardFolding(card, memo);
			if (syncFavorites) syncMemoCardFavorite(card, this.getMemoFavoriteState(memo));
			this.renderedCardMemos.set(renderKey, memo);
			renderedCards.push(card);
		}

		for (const [renderKey, card] of existingCards) {
			if (!desiredKeys.has(renderKey)) {
				this.removeCardElement(card, false);
				this.renderedCardMemos.delete(renderKey);
			}
		}

		let currentCard = headers.length > 0 ? headers[headers.length - 1].nextElementSibling : cardFlow.firstElementChild;
		for (const card of renderedCards) {
			if (card !== currentCard) {
				cardFlow.insertBefore(card, currentCard);
			}
			currentCard = card.nextElementSibling;
		}
		for (const [index, card] of renderedCards.entries()) {
			const decoration = this.renderMemoDecoration(cardFlow, visibleMemos[index]);
			if (decoration !== null) cardFlow.insertBefore(decoration, card);
		}
		const intro = this.renderTimeBuoyIntro(cardFlow);
		if (intro !== null) {
			cardFlow.prepend(intro);
		}
		this.cardFlowCoordinator.syncBatch(presentation.memos, presentation.mode, visibleMemos.length);
		this.syncCardFlowLoading(cardFlow, presentation.loading);
		this.renderCardFlowSentinelIfNeeded();
		this.renderHistoryLoadMore();
		this.syncCardMenuState();
		const after = visibleMemos.map((memo, index) => ({ memo, card: renderedCards[index] }));
		reading.restore(after, readingChanges, true);
		focus.restore(after, this.cardFlowMemoChanges); focus.dispose();
		this.restorePendingCardFlowScrollTop(this.renderGeneration);
		this.scheduleDailyReadingCapture();
	}

	private createCardFlowRenderPlaceholders(
		mounted: readonly { memo: MemoRecord; card: HTMLElement }[],
		targetMemos: readonly MemoRecord[],
		readingChanges = this.cardFlowMemoChanges ?? this.dailyReadingBodies?.match(mounted.map(item => item.memo), targetMemos),
	) {
		return createMemoRenderPlaceholders(mounted, readingChanges,
			this.cardFolding?.isEnabled() === true && this.getDisplayedCardFoldScope() !== null, targetMemos);
	}

	private keepReadonlyCard(card: HTMLElement): HTMLElement {
		if (card.hasAttribute("data-knomo-readonly-transition")) return card;
		const snapshot = makeReadonlyMemoCard(card);
		this.cardFolding?.releaseCard(card);
		this.memoMarkdownRenderer.releaseCard(card, "card-flow");
		this.relationCards?.release(card);
		this.removeCardImageTargets(card);
		return snapshot;
	}

	private replaceMemoCard(
		existingCard: HTMLElement,
		previousMemo: MemoRecord | null,
		memo: MemoRecord,
		renderIndex: number,
		mode: CardFlowRenderMode,
		handoff?: ReadyCardImageHandoff,
	): HTMLElement {
		const cardFlow = this.cardFlowEl;
		if (cardFlow === null) {
			return existingCard;
		}
		const readonly = existingCard.hasAttribute("data-knomo-readonly-transition");
		const reusedBodyEl = !readonly && mode === "memo" && previousMemo?.contentHash === memo.contentHash
			? existingCard.find(".knomo-card-body")
			: null;
		const reusedImagesEl = reusedBodyEl === null
			&& !readonly
			&& mode === "memo"
			&& previousMemo !== null
			? existingCard.find(".knomo-card-images")
			: null;
		const replacement = this.renderCardForMode(
			cardFlow,
			memo,
			this.renderGeneration,
			renderIndex,
			mode,
			reusedBodyEl?.instanceOf(HTMLElement) ? reusedBodyEl : null,
			reusedImagesEl?.instanceOf(HTMLElement) ? reusedImagesEl : null,
			handoff,
		);
		existingCard.replaceWith(replacement);
		this.cardFolding?.releaseCard(existingCard);
		this.memoMarkdownRenderer.releaseCard(existingCard, "card-flow");
		this.relationCards?.release(existingCard);
		this.removeCardImageTargets(existingCard);
		if (this.beaconMotion?.card === existingCard) this.syncBeaconMotion(undefined);
		return replacement;
	}

	private renderCardForMode(
		container: HTMLElement,
		memo: MemoRecord,
		generation: number,
		renderIndex: number,
		mode: CardFlowRenderMode,
		reusedBodyEl: HTMLElement | null = null,
		reusedImagesEl: HTMLElement | null = null,
		handoff?: ReadyCardImageHandoff,
	): HTMLElement {
		if (mode === "trash") {
			return this.renderTrashMemoCardInContainer(container, memo, generation, renderIndex);
		}
		return this.renderMemoCardInContainer(
			container,
			memo,
			generation,
			renderIndex,
			true,
			this.activeNav === "random" && !this.randomDayOpen,
			"card-flow",
			reusedBodyEl,
			reusedImagesEl,
			undefined,
			handoff,
		);
	}

	private canReuseRenderedMemo(previousMemo: MemoRecord | null, memo: MemoRecord): boolean {
		return previousMemo !== null && getMemoRenderRevision(previousMemo) === getMemoRenderRevision(memo);
	}

	private getDirectCardElements(container: HTMLElement): HTMLElement[] {
		return Array.from(container.children).filter(
			(child): child is HTMLElement => child.instanceOf(HTMLElement) && child.hasClass("knomo-card"),
		);
	}

	private getRenderedCardCount(): number {
		return this.cardFlowEl === null ? 0 : this.getDirectCardElements(this.cardFlowEl).length;
	}

	private removeCardElement(card: HTMLElement, measureViewport = true): void {
		if (this.beaconMotion?.card === card) this.syncBeaconMotion(undefined);
		// 同批接续已按旧布局选好图片，不再读取分组重建期间的临时几何。
		this.cardImageCache.capture(card, measureViewport && Platform.isMobile ? this.cardFlowEl : null);
		this.cardFolding?.releaseCard(card);
		this.memoMarkdownRenderer.releaseCard(card, "card-flow");
		this.relationCards?.release(card);
		this.removeCardImageTargets(card);
		card.remove();
	}

	private removeCardImageTargets(card: HTMLElement): void {
		for (const imagesEl of card.findAll(".knomo-card-images")) {
			this.cardImageLoadQueue.forget(imagesEl);
		}
	}

	private renderCardFlowPresentation(
		presentation: CardFlowPresentation,
		generation: number,
		initialBatchSize = this.getInitialCardBatchSize(),
		seedPlaceholder?: (memo: MemoRecord, card: HTMLElement) => void,
	): void {
		if (presentation.type === "empty") {
			this.renderEmptyCardFlow(presentation);
			this.restorePendingCardFlowScrollTop(generation);
			return;
		}
		if (this.cardFlowEl === null) {
			return;
		}
		const intro = this.renderTimeBuoyIntro(this.cardFlowEl);
		if (intro !== null) this.cardFlowEl.prepend(intro);
		this.startCardFeed(presentation.memos, presentation.mode, generation, initialBatchSize, seedPlaceholder);
	}

	private renderCardFlowHeaders(container: HTMLElement, headers: CardFlowHeader[]): HTMLElement[] {
		this.cardFlowFeedback ??= { key: "", context: "" };
		this.cardFlowFeedback.context = headers.some(header => header.type === "summary" && header.feedback) ? this.getPageFeedbackContext() : "";
		const sort = this.getMainFavoriteSort();
		const rendered = syncKnomoCardFlowHeaders(container, sort ? headers.filter(header => header.type !== "result-summary") : headers,
			this.getPageFeedbackContext(), this.cardFlowFeedback);
		const sortSummary = headers.find(header => header.type === "result-summary")?.summary ?? null;
		const toolbar = syncFavoriteSortSummary(container, sort, sortSummary, button => this.openFavoriteSortMenu(button, false));
		const elements = toolbar ? [toolbar, ...rendered] : [...rendered];
		const previous = container.querySelector<HTMLElement>(".knomo-beacon-status");
		const snapshot = this.isDefaultListState() ? this.getBeaconRecovery() : undefined;
		if (!snapshot) { previous?.remove(); return elements; }
		const key = JSON.stringify([snapshot.selection, getKnomoLocale()]);
		if (previous?.getAttr("data-beacon-state") === key) { elements.push(previous); return elements; }
		previous?.remove();
		const status = container.createEl("aside", { cls: "knomo-beacon-status", attr: { "data-beacon-state": key } });
		status.createDiv({ text: t("beacon.recovery"), attr: { role: "status" } });
		const remove = status.createEl("button", { text: t("beacon.remove"), attr: { type: "button" } });
		remove.addEventListener("click", () => { void this.beaconService?.remove(snapshot.selection).catch(() => new Notice(t("beacon.removeFailed"))); });
		container.insertBefore(status, elements.length > 0 ? elements[elements.length - 1].nextSibling : container.firstChild);
		elements.push(status);
		return elements;
	}

	private shouldShowTimeBuoyIntro(): boolean {
		const settings = this.settingsService.getSettings();
		return !settings.timeBuoyEnabled && settings.timeBuoyIntroDismissed !== true && this.isDefaultListState();
	}

	private renderTimeBuoyIntro(container: HTMLElement): HTMLElement | null {
		if (!this.shouldShowTimeBuoyIntro()) {
			return null;
		}
		const intro = container.createEl("aside", { cls: "knomo-time-buoy-intro" });
		intro.createDiv({ text: t("timeBuoy.intro") });
		const actions = intro.createDiv({ cls: "knomo-time-buoy-intro-actions" });
		actions.createEl("button", {
			cls: "mod-cta knomo-inline-button",
			text: t("timeBuoy.intro.enable"),
			attr: { type: "button", "data-action": "enable-time-buoy-intro" },
		});
		actions.createEl("button", {
			cls: "knomo-inline-button",
			text: t("timeBuoy.intro.dismiss"),
			attr: { type: "button", "data-action": "dismiss-time-buoy-intro" },
		});
		return intro;
	}

	private async enableTimeBuoyFromIntro(): Promise<void> {
		await this.settingsService.updateSettings({ timeBuoyEnabled: true, timeBuoyIntroDismissed: true });
		if (this.trashViewClosed) return;
		new Notice(t("settings.timeBuoy.enabled"));
		try { await this.render(); }
		catch (error) { this.reportViewRefreshFailure(error, "time-buoy-enable"); }
	}

	private async dismissTimeBuoyIntro(): Promise<void> {
		await this.settingsService.updateSettings({ timeBuoyIntroDismissed: true });
		this.forceRebuildCardFlow();
	}

	private startCardFeed(
		memos: MemoRecord[],
		mode: CardFlowRenderMode,
		generation: number,
		initialBatchSize = this.getInitialCardBatchSize(),
		seedPlaceholder?: (memo: MemoRecord, card: HTMLElement) => void,
	): void {
		this.cardFlowCoordinator.clearMobileBatchContinuation(this.containerEl.win);
		this.prepareRecentTimeFlow();
		const batch = this.cardFlowCoordinator.startBatch(memos, mode, initialBatchSize);
		this.renderCardBatch(batch, generation, seedPlaceholder);
	}

	private getInitialCardBatchSize(): number {
		return Platform.isMobile ? MOBILE_INITIAL_CARD_BATCH_SIZE : CARD_BATCH_SIZE;
	}

	private renderNextCardBatch(generation: number, batchSize = CARD_BATCH_SIZE): void {
		if (this.cardFlowEl === null || generation !== this.renderGeneration) {
			return;
		}
		const batch = this.cardFlowCoordinator.beginNextBatch(batchSize);
		this.renderCardBatch(batch, generation);
	}

	private renderCardBatch(
		batch: ReturnType<KnomoCardFlowCoordinator["beginNextBatch"]>,
		generation: number,
		seedPlaceholder?: (memo: MemoRecord, card: HTMLElement) => void,
	): void {
		this.cardFlowCoordinator.renderBatch({
			batch,
			generation,
			isMobile: Platform.isMobile,
			syncItemLimit: MOBILE_INITIAL_SYNC_CARD_COUNT,
			chunkSize: MOBILE_CARD_FRAME_CHUNK_SIZE,
			hydrateWhenExhausted: false,
			renderItem: (item, currentGeneration) => {
				if (item.mode === "trash") {
					this.renderTrashMemoCard(item.memo, currentGeneration, item.renderIndex);
				} else {
					this.renderMemoCard(item.memo, currentGeneration, item.renderIndex, seedPlaceholder);
				}
			},
			getSentinelRoot: () => this.cardFlowEl,
			getObserver: () => (this.containerEl.win as WindowWithIntersectionObserver).IntersectionObserver,
			onRenderNextBatch: (value) => this.renderNextCardBatch(value),
			requestHydration: () => undefined,
			restorePendingScrollTop: (scrollTop) => this.restoreCardFlowScrollTop(scrollTop),
			scheduleContinuation: (continuation) => this.scheduleMobileCardBatchContinuation(continuation),
			onExhausted: () => this.renderHistoryLoadMore(),
		});
	}

	private scheduleMobileCardBatchContinuation(continuation: () => void): void {
		this.cardFlowCoordinator.scheduleMobileBatchContinuation(continuation, this.containerEl.win,
			this.isPresentationHidden() || this.mobileBackgroundPaused || (Platform.isMobile && this.composerOpen));
	}

	private pauseMobileCardBatchContinuation(): void {
		if (Platform.isMobile) this.cardFlowCoordinator.pauseMobileBatchContinuation(this.containerEl.win);
	}

	private resumeMobileCardBatchContinuation(): void {
		this.cardFlowCoordinator.resumeMobileBatchContinuation(this.containerEl.win, Platform.isMobile && this.composerOpen);
	}

	private clearMobileCardBatchContinuation(): void {
		this.cardFlowCoordinator.clearMobileBatchContinuation(this.containerEl.win);
	}

	private renderMemoCard(memo: MemoRecord, generation: number, renderIndex: number, seedPlaceholder?: (memo: MemoRecord, card: HTMLElement) => void): void {
		if (this.cardFlowEl === null) {
			return;
		}
		this.renderMemoDecoration(this.cardFlowEl, memo);
		const card = this.renderMemoCardInContainer(
			this.cardFlowEl,
			memo,
			generation,
			renderIndex,
			true,
			this.activeNav === "random" && !this.randomDayOpen,
			"card-flow",
		);
		seedPlaceholder?.(memo, card);
		this.trackCardFolding(card, memo);
		this.renderedCardMemos.set(getMemoRenderKey(memo), memo);
	}

	private renderMemoCardInContainer(
		container: HTMLElement,
		memo: MemoRecord,
		generation: number,
		renderIndex: number,
		includeActions: boolean,
		randomCard: boolean,
		surface: CardRenderSurface,
		reusedBodyEl: HTMLElement | null = null,
		reusedImagesEl: HTMLElement | null = null,
		timeBuoy?: MemoCardTimeBuoy,
		handoff?: ReadyCardImageHandoff,
		favoriteTime?: FavoriteTimePresentation,
	): HTMLElement {
		const snapshot = surface === "card-flow" ? this.getReadonlyMemoPresentation()?.cards.get(memo.id) : undefined;
		if (snapshot) { container.appendChild(snapshot.card); return snapshot.card; }
		if (surface === "card-flow" && this.beaconPlaceholder?.memo.id === memo.id) { container.appendChild(this.beaconPlaceholder.card); return this.beaconPlaceholder.card; }
		const retainedOld = surface === "card-flow" && this.isDailyMemoRevoked(memo) && this.getAcceptedDefaultHistoryWindow() !== undefined;
		const readonly = retainedOld || (surface === "card-flow" && this.isRandomReunionMemoPending(memo));
		const effectiveTimeBuoy = timeBuoy ?? this.getVisibleMemoTimeBuoy(memo);
		if (memo.catalog && !retainedOld) this.favoriteService?.checkVisible(memo.dailyRef.path);
		const card = renderKnomoMemoCard(container, memo, {
			generation,
			renderIndex,
			includeActions,
			randomCard,
			timeBuoy: effectiveTimeBuoy,
			favorite: this.getMemoFavoriteState(memo),
			favoriteTime: favoriteTime ?? (surface === "card-flow"
				? getFavoriteTimePresentation(memo, this.getMainFavoriteSort(), this.favoriteRenderTimeContext) : undefined),
			beacon: this.isCurrentBeacon(memo) ? { selection: this.beaconService!.getSnapshot().selection, top: surface === "card-flow" && this.isTopBeacon(memo) } : undefined,
			timePresentation: surface === "card-flow" && this.isDefaultListState() && !this.isTopBeacon(memo)
				? getRecentMemoPresentation(memo, this.recentTimeFlowContext).time : { mode: "full" },
			activeMenuMemoId: this.currentLayout === "mobile" ? null : this.activeMenuMemoId,
			formatDisplayTime: formatMemoDisplayTime,
			getMarkdownPriority: getMarkdownRenderPriority,
			getMemoCardPreview: (memoRecord) => this.getMemoCardPreview(memoRecord),
			queueMemoMarkdown: (memoRecord, content, renderGeneration, priority, previewText) => {
				if (readonly) { content.setText(memoRecord.contentSnapshot); return; }
				this.memoMarkdownRenderer.queueMemoMarkdown(memoRecord, content, renderGeneration, priority, previewText, surface);
			},
			renderMemoCardImages: (content, memoRecord, images, renderGeneration, reusedImagesEl) => {
				this.renderMemoCardImages(content, memoRecord, images, renderGeneration, surface, reusedImagesEl ?? null, handoff);
			},
			queueSourceReferenceMarkdown: (content, text, sourcePath, renderGeneration) => {
				if (readonly) { content.setText(text); return; }
				this.memoMarkdownRenderer.queueSourceReferenceMarkdown(content, text, sourcePath, renderGeneration, surface);
			},
			reusedBodyEl,
			reusedImagesEl,
		});
		if (readonly) return makeReadonlyMemoCard(card);
		if (card.hasAttribute("data-beacon-top")) this.syncBeaconMotion(card);
		const content = card.find(".knomo-card-content") ?? card.find(".knomo-card-body");
		if (content && (reusedBodyEl !== null || !card.find(".knomo-card-content"))) this.memoMarkdownRenderer.refreshSearchHits(memo, content, surface);
		if (this.catalogReadService?.relations) this.ensureRelationCards().observe(card, memo);
		return card;
	}

	private ensureRelationCards(): MemoRelationCards {
		return this.relationCards ??= new MemoRelationCards(this.catalogReadService, this.containerEl.win,
			(handle, trigger, focusVisible) => this.openMemoRelations(handle, trigger, focusVisible));
	}

	private async openMemoRelations(handle: ObservationHandle, trigger?: HTMLElement, focusVisible = true): Promise<void> {
		if (!this.relationsPage) this.relationsPage = new MemoRelationsPage({
			isSourcePending: path => this.anchorWrites?.isAnchorWritePending(path) === true,
			read: this.catalogReadService, getHost: () => this.cardFlowEl?.parentElement ?? null,
			canFocus: () => !this.trashViewClosed && this.app.workspace.getActiveViewOfType(KnomoView) === this,
			isMobile: () => this.currentLayout === "mobile",
			renderCard: (container, memo, index, handoff) => this.renderMemoCardInContainer(container, memo, this.relationsPage!.generation, index, true, false, "relations", null, null, undefined, handoff),
			releaseCard: card => this.releaseRelationCard(card),
			retainCard: (card, memo) => { this.memoMarkdownRenderer.retainCard(card, memo); this.ensureRelationCards().observe(card, memo); },
			onChanged: open => {
				if (open) this.recordStatsCountsController?.clear();
				this.rootEl?.toggleClass("has-memo-relations", open);
				if (open) { this.scopeMenuOpen = false; this.desktopSearchOpen = false; this.compactSearchOpen = false; }
				this.cardFlowEl?.toggleAttribute("inert", open);
				this.mobileSearchController?.page?.toggleAttribute("inert", open);
				this.mobileSearchController?.page?.toggleClass("is-suspended-for-relations", open);
				this.cardImageLoadQueue.bindSurface("relations", this.relationsPage?.el ?? null);
				const page = this.relationsPage?.el;
				page?.addClass("has-host-header");
				if (page && page.dataset.bound !== "true") {
					page.dataset.bound = "true";
					page.addEventListener("mouseover", event => this.handleMarkdownInternalLinkHover(event));
					page.addEventListener("click", event => { void this.handleMarkdownInternalLinkClick(event); this.handleTaskCheckboxClick(event); });
					page.addEventListener("contextmenu", event => this.handleMarkdownInternalLinkContextMenu(event));
					page.addEventListener("change", event => this.handleTaskCheckboxChange(event));
					page.addEventListener("scroll", () => this.memoMarkdownRenderer.prioritizeVisible("relations", page), { passive: true });
				}
				this.renderScopeState(); this.syncMobileHeaderActions();
				if (this.rootEl) this.syncMobileTopOffsets(this.rootEl);
				if (!open) {
					this.memoMarkdownRenderer.clear("relations"); this.relationCards?.refresh();
					if (this.isRecordStatsPageVisible()) this.renderRecordStatsPage(true);
				}
			},
			onError: message => { new Notice(message); this.relationCards?.refresh(); },
		});
		await this.relationsPage.open(handle, trigger, focusVisible);
	}

	private releaseRelationCard(container: HTMLElement): void {
		this.memoMarkdownRenderer.releaseCard(container, "relations");
		for (const images of Array.from(container.querySelectorAll<HTMLElement>(".knomo-card-images"))) this.cardImageLoadQueue.forget(images, true);
		this.relationCards?.release(container);
		const released = new Set([...(container.matches(".knomo-card[data-memo-id]") ? [container] : []),
			...Array.from(container.querySelectorAll<HTMLElement>(".knomo-card[data-memo-id]"))]
			.map(card => card.getAttribute("data-memo-id")!));
		this.retainMemoCardPreviews(released);
	}

	private getVisibleMemoTimeBuoy(memo: MemoRecord): MemoCardTimeBuoy | undefined {
		if (memo.status !== "active" || (!memo.contentSnapshot.includes("@") && !memo.contentSnapshot.includes("＠"))
			|| !this.settingsService.getSettings().timeBuoyEnabled) {
			return undefined;
		}
		const dates = extractTimeBuoyDates(memo.contentSnapshot);
		const status = getTimeBuoyCardStatus(dates);
		if (status === null) {
			return undefined;
		}
		const label = dates.length === 1
			? t("timeBuoy.badge.single", { date: dates[0] })
			: t("timeBuoy.badge.multiple", { count: dates.length });
		return { status, label };
	}

	private renderTrashMemoCard(memo: MemoRecord, generation: number, renderIndex: number): void {
		if (this.cardFlowEl === null) {
			return;
		}
		this.renderTrashMemoCardInContainer(this.cardFlowEl, memo, generation, renderIndex);
		this.renderedCardMemos.set(getMemoRenderKey(memo), memo);
	}

	private renderTrashMemoCardInContainer(
		container: HTMLElement,
		memo: MemoRecord,
		generation: number,
		renderIndex: number,
	): HTMLElement {
		const { trashBusyMemoActions, trashCleanupPendingMemoIds } = this.trashMemoController.getSnapshot();
		return renderKnomoTrashMemoCard(container, memo, {
			generation,
			renderIndex,
			busyAction: trashBusyMemoActions.get(memo.id) ?? null,
			cleanupPending: trashCleanupPendingMemoIds.has(memo.id),
			formatDisplayTime: formatMemoDisplayTime,
			formatOptionalTime: formatOptionalMemoTime,
			getMarkdownPriority: getMarkdownRenderPriority,
			getMemoCardPreview: (memoRecord) => this.getMemoCardPreview(memoRecord),
			queueMemoMarkdown: (memoRecord, content, renderGeneration, priority, previewText) => {
				this.memoMarkdownRenderer.queueMemoMarkdown(memoRecord, content, renderGeneration, priority, previewText, "card-flow");
			},
			renderMemoCardImages: (content, memoRecord, images, renderGeneration, reusedImagesEl) => {
				this.renderMemoCardImages(content, memoRecord, images, renderGeneration, "card-flow", reusedImagesEl ?? null);
			},
		});
	}

	private getMemoCardPreview(memo: MemoRecord): MemoCardPreview {
		return resolveMemoPreviewImages(
			this.memoCardPreviewCache.get(memo, getMemoDisplayContent(memo)),
			memo.dailyRef.path,
			this.app,
			this.imageResourceCache,
		);
	}

	private retainMemoCardPreviews(releasedRelations: ReadonlySet<string> = new Set()): void {
		const memoIds = new Set([...this.memos, ...(this.mobileSearchController?.getDisplayedMemos() ?? []),
			...(this.favoriteWindow?.memos ?? []),
			...(this.relationsPage?.getMemos() ?? []).filter(memo => !releasedRelations.has(memo.id))].map(memo => memo.id));
		const beacon = this.beaconService?.getSnapshot().memo;
		if (beacon) memoIds.add(beacon.id);
		for (const memo of this.randomReunionController.getSnapshot().memos ?? []) {
			memoIds.add(memo.id);
		}
		for (const memo of this.trashMemoController.getSnapshot().trashMemos ?? []) {
			memoIds.add(memo.id);
		}
		this.memoCardPreviewCache.retain(memoIds);
	}

	private renderMemoCardImages(
		container: HTMLElement,
		memo: MemoRecord,
		images: MemoPreviewImage[],
		generation: number,
		surface: CardRenderSurface,
		reusedImagesEl: HTMLElement | null = null,
		handoff?: ReadyCardImageHandoff,
		invalidatedPaths?: ReadonlySet<string>,
	): void {
		const rendered = renderMemoCardImages(container, memo, images, {
			previewLabel: t("image.previewLabel"),
			unavailableLabel: t("image.unavailable"),
			retryLabel: t("image.retry"),
		}, reusedImagesEl ?? (surface === "card-flow" ? this.cardImageCache.take(memo) : null), handoff, invalidatedPaths);
		if (rendered === null) {
			if (reusedImagesEl) {
				this.cardImageLoadQueue.forget(reusedImagesEl, true);
				this.renderedPreviewImages.delete(reusedImagesEl);
				reusedImagesEl.remove();
			}
			return;
		}
		this.renderedPreviewImages.set(rendered.imagesEl, images);
		this.cardImageLoadQueue.update({
			targetEl: rendered.imagesEl,
			images: rendered.loadItems,
			generation,
			surface,
		}, rendered.removedImages);
	}

	private refreshVisibleMemoImages(memo: MemoRecord, invalidatedPaths: ReadonlySet<string>): void {
		const preview = this.getMemoCardPreview(memo);
		this.refreshMemoImagesInContainer(
			this.cardFlowEl,
			memo,
			preview.images,
			this.renderGeneration,
			"card-flow",
			invalidatedPaths,
		);
		this.refreshMemoImagesInContainer(
			this.mobileSearchResultsEl,
			memo,
			preview.images,
			this.mobileSearchRenderGeneration,
			"mobile-search",
			invalidatedPaths,
		);
		if (this.relationsPage?.el) this.refreshMemoImagesInContainer(this.relationsPage.el, memo, preview.images, this.relationsPage.generation, "relations", invalidatedPaths);
	}

	private refreshMemoImagesInContainer(
		container: HTMLElement | null,
		memo: MemoRecord,
		images: MemoPreviewImage[],
		generation: number,
		surface: CardRenderSurface,
		invalidatedPaths: ReadonlySet<string>,
	): void {
		if (container === null) {
			return;
		}
		for (const card of container.findAll(".knomo-card")) {
			if (card.getAttr("data-memo-id") !== memo.id) {
				continue;
			}
			const body = card.find(".knomo-card-body");
			if (!body?.instanceOf(HTMLElement)) {
				continue;
			}
			this.renderMemoCardImages(body, memo, images, generation, surface, body.find(".knomo-card-images"), undefined, invalidatedPaths);
		}
	}

	private handleCardImageClick(trigger: HTMLElement): void {
		const imagesElement = trigger.closest(".knomo-card-images");
		if (imagesElement === null || !imagesElement.instanceOf(HTMLElement)) {
			return;
		}
		const images = this.renderedPreviewImages.get(imagesElement);
		if (images === undefined || images.length === 0) {
			return;
		}
		const imageIndex = parseCardImageIndex(trigger.getAttr("data-image-index"));
		this.openImagePreviewModal(images, imageIndex);
	}

	private openImagePreviewModal(images: readonly MemoPreviewImage[], initialIndex: number): void {
		if (this.currentLayout === "mobile") { this.closeCardMenu(); this.scopeMenuOpen = false; }
		this.mobileDrawerOpen = false;
		this.syncRootState();
		if (images.length === 0) {
			return;
		}
		this.clearImagePreviewLoads();
		new KnomoImagePreviewModal(this.app, {
			images,
			initialIndex,
			lockCardFlowScroll: () => this.lockCardFlowScrollForImagePreview(),
			unlockCardFlowScroll: () => this.unlockCardFlowScrollForImagePreview(),
			loadImage: (request) => {
				const url = request.image.url;
				if (url === undefined) {
					request.onError?.();
					return;
				}
				this.cardImageLoadQueue.observe({
					targetEl: request.targetEl,
					images: [{
						imageEl: request.imageEl,
						src: url,
						resourcePath: request.image.resourcePath,
						allowDisconnected: request.allowDisconnected,
						onLoad: request.onLoad,
						onError: request.onError,
					}],
					generation: this.imagePreviewRenderGeneration,
					surface: "image-preview",
					priority: request.priority,
					observe: false,
				});
			},
			clearImageLoads: () => this.clearImagePreviewLoads(),
		}).open();
	}

	private clearImagePreviewLoads(): void {
		this.imagePreviewRenderGeneration += 1;
		this.cardImageLoadQueue.clear("image-preview");
	}

	private lockCardFlowScrollForImagePreview(): void {
		this.setImagePreviewBackgroundLoadsPaused(true);
		this.relationsPage?.el?.addClass("is-image-preview-open");
		this.imagePreviewScrollLock.lock(this.cardFlowEl, this.mobileSearchResultsEl);
	}

	private unlockCardFlowScrollForImagePreview(): void {
		this.relationsPage?.el?.removeClass("is-image-preview-open");
		this.imagePreviewScrollLock.unlock(
			this.cardFlowEl,
			this.mobileSearchResultsEl,
			(scrollTop) => this.restoreCardFlowScrollTop(scrollTop),
		);
		this.setImagePreviewBackgroundLoadsPaused(false);
	}

	private setImagePreviewBackgroundLoadsPaused(paused: boolean): void {
		this.setImageLoadSurfacePaused("relations", "image-preview", paused);
		this.setImageLoadSurfacePaused("card-flow", "image-preview", paused);
		this.setImageLoadSurfacePaused("mobile-search", "image-preview", paused);
	}

	private setImageLoadSurfacePaused(
		surface: PausableImageLoadSurface,
		reason: ImageLoadPauseReason,
		paused: boolean,
	): void {
		let reasons = this.imageLoadPauseReasons.get(surface);
		if (reasons === undefined) {
			reasons = new Set<ImageLoadPauseReason>();
			this.imageLoadPauseReasons.set(surface, reasons);
		}
		const wasPaused = reasons.size > 0;
		if (paused) {
			reasons.add(reason);
		} else {
			reasons.delete(reason);
		}
		const shouldPause = reasons.size > 0;
		this.cardImageLoadQueue.setSurfacePaused(surface, shouldPause);
		if (paused && !wasPaused && shouldPause) {
			this.cardImageLoadQueue.preemptActiveSurface(surface);
		}
	}

	private toggleSidebarTagGroup(tag: string, element: HTMLElement): void {
		const expanded = !this.expandedTagGroups.has(tag);
		if (expanded) {
			this.expandedTagGroups.add(tag);
		} else {
			this.expandedTagGroups.delete(tag);
		}
		const node = element.closest(".knomo-tag-node");
		if (node?.instanceOf(HTMLElement)) {
			syncSidebarTagGroupExpanded(node, element, expanded);
		}
	}

	private applySidebarTagFilter(tag: string, tagKey: string): void {
		this.rememberHistoryBrowsePosition("all");
		const previousViewStateKey = this.getCardFlowViewStateKey();
		this.clearSearchDebounce();
		if (this.activeNav !== "things" && this.activeNav !== "favorites") this.viewStateController.clearDesktopSearchState();
		if (this.activeTagKey === tagKey) {
			this.viewStateController.clearActiveTag();
		} else {
			this.activeTag = tag;
			this.activeTagKey = tagKey;
		}
		this.scopeFilter = "all";
		if (this.activeNav !== "things" && this.activeNav !== "favorites") this.activeNav = "all";
		this.mobileDrawerOpen = false;
		this.scopeMenuOpen = false;
		this.activeMenuMemoId = null;
		this.refreshCatalogActiveQuery();
		this.renderUiState({
			cardFlowChangeIntent: this.getCardFlowChangeIntent(previousViewStateKey),
		});
	}

	private async runTrashActionById(action: TrashAction, memoId: string | null): Promise<void> {
		const memo = this.trashMemoController.getSnapshot().trashMemos?.find((item) => item.id === memoId) ?? null;
		if (memo !== null) {
			await this.trashMemoController.handleTrashAction(action, memo);
		}
	}

	private captureHistoryBrowsePosition(): HistoryBrowsePosition {
		const flow = this.cardFlowEl;
		if (!flow) return { scrollTop: 0, visibleCount: 0 };
		const cards = this.getDirectCardElements(flow);
		const top = flow.getBoundingClientRect().top;
		const card = cards.find(item => item.getBoundingClientRect().bottom > top);
		const renderKey = card?.getAttr("data-memo-render-key");
		return { scrollTop: this.getCardFlowScrollTop() ?? 0, visibleCount: cards.length,
			anchor: card && renderKey ? { renderKey, offset: card.getBoundingClientRect().top - top } : undefined };
	}

	private remapHistoryBrowsePositions(changes: ReadonlyMap<string, MemoRecord | null>, previous: readonly MemoRecord[]): void {
		if (!this.randomDayReturnContext && Object.keys(this.historyBrowsePositions ?? {}).length === 0) return;
		const keys = new Map([...previous, ...(this.randomReunionController.getSnapshot().memos ?? []),
			...this.shuffleDayController.getSnapshot().memos].flatMap(memo => {
			const current = changes.get(memo.id);
			return current ? [[getMemoRenderKey(memo), getMemoRenderKey(current)] as const] : [];
		}));
		for (const position of [...Object.values(this.historyBrowsePositions ?? {}), this.randomDayReturnContext?.position]) {
			if (position?.anchor && keys.has(position.anchor.renderKey)) {
				position.anchor = { ...position.anchor, renderKey: keys.get(position.anchor.renderKey)! };
			}
		}
		if (this.randomDayReturnContext) {
			const current = changes.get(this.randomDayReturnContext.memoId);
			if (current) this.randomDayReturnContext.memoId = current.id;
		}
	}

	private restoreHistoryBrowsePosition(position: HistoryBrowsePosition): void {
		if (!this.cardFlowEl) return;
		const anchor = position.anchor && this.getFilteredMemos().some(memo => getMemoRenderKey(memo) === position.anchor!.renderKey)
			? position.anchor : undefined;
		this.cardFlowCoordinator.setPendingScrollRestore({ ...position, anchor,
			scrollTop: position.anchor && !anchor ? 0 : position.scrollTop, generation: this.renderGeneration });
		this.renderCardFlow();
	}

	private rememberHistoryBrowsePosition(nextNav: SidebarNav): void {
		if (nextNav === this.activeNav || this.randomDayOpen || !this.cardFlowEl) return;
		if (this.activeNav === "random" || this.activeNav === "shuffleDay") {
			(this.historyBrowsePositions ??= {})[this.activeNav] = this.captureHistoryBrowsePosition();
		}
	}

	private clearRandomDay(): void {
		if (this.randomDayReturnContext) (this.historyBrowsePositions ??= {}).random = this.randomDayReturnContext.position;
		this.randomDayReturnContext = null;
		this.randomDayController?.clearSelection();
	}

	private async openRandomDay(memo: MemoRecord): Promise<void> {
		if (this.activeNav !== "random" || !memo.catalog || this.trashViewClosed) return;
		const date = getMemoLocalDateKey(memo);
		if (date === null) return;
		if (!this.randomDayOpen) this.randomDayReturnContext = { position: this.captureHistoryBrowsePosition(), memoId: memo.id };
		this.randomReunionController.cancelPending();
		const loading = this.randomDayController.openDate(date);
		// 移动端菜单退场后交还页面焦点，避免按钮持有触摸焦点及窗口失焦。
		if (this.currentLayout === "mobile") this.recoverMobileViewFocus();
		else this.cardFlowEl?.querySelector<HTMLElement>("[data-action='random-day-back']")?.focus({ preventScroll: true });
		await loading;
	}

	private renderRandomDay(): void {
		const focused = this.cardFlowEl?.querySelector<HTMLElement>(":focus")?.getAttr("data-action");
		this.renderUiState({ cardFlowChangeIntent: this.randomDayController.getSnapshot().stats === null
			? "view-scope-change" : "content-change" });
		if (focused === "random-day-back" || focused === "retry-random-day") {
			const target = this.cardFlowEl?.querySelector<HTMLElement>(`[data-action='${focused}']`)
				?? this.cardFlowEl?.querySelector<HTMLElement>("[data-action='random-day-back']");
			target?.focus({ preventScroll: true });
		}
	}

	private async returnFromRandomDay(): Promise<void> {
		if (!this.randomDayOpen) return;
		const context = this.randomDayReturnContext;
		this.randomDayController.cancelPending();
		await this.refreshRandomReunionBatch();
		if (this.trashViewClosed || !this.randomDayOpen || this.randomDayReturnContext !== context) return;
		this.clearRandomDay();
		this.renderUiState({ cardFlowChangeIntent: "view-scope-change" });
		if (context) this.restoreHistoryBrowsePosition(context.position);
		if (this.currentLayout === "mobile") {
			// 触屏返回恢复页面焦点，避免原菜单按钮留下点击边框。
			this.recoverMobileViewFocus();
			return;
		}
		const card = this.cardFlowEl ? this.getDirectCardElements(this.cardFlowEl).find(item => item.getAttr("data-memo-id") === context?.memoId) : null;
		const target = card?.querySelector<HTMLElement>(".knomo-card-menu") ?? this.cardFlowEl?.querySelector<HTMLElement>("[data-action='refresh-random-reunion']");
		target?.focus({ preventScroll: true });
	}

	private async refreshHistorySelection(nav: "random" | "shuffleDay"): Promise<void> {
		if (this.activeNav !== nav || this.randomDayOpen) return;
		const controller = nav === "random" ? this.randomReunionController : this.shuffleDayController;
		const before = controller.getSnapshot().memos;
		await controller.refresh();
		if (this.activeNav !== nav || this.randomDayOpen || controller.getSnapshot().memos === before) return;
		if (this.historyBrowsePositions) delete this.historyBrowsePositions[nav];
		this.renderUiState({ cardFlowChangeIntent: "view-scope-change" });
	}

	private async runMemoActionById(
		action: MemoAction,
		memoId: string | null,
		sourceEl?: HTMLElement | null,
		focusVisible = true,
	): Promise<void> {
		if (action === "star" || action === "unstar") {
			const selection = this.desktopFavoriteSelection;
			const expectedAction = selection?.state.favoriteId ? "unstar" : "star";
			if (selection?.card.isConnected && !selection.state.disabled && action === expectedAction && memoId === this.activeMenuMemoId
				&& sourceEl?.closest(".knomo-card") === selection.card) {
				await this.handleMemoAction(action, selection.memo, focusVisible, undefined, selection.state.favoriteId, selection.state.selection);
			}
			return;
		}
		if (action === "remove-beacon") {
			this.closeCardMenu();
			const token = sourceEl?.closest<HTMLElement>("[data-beacon-selection]")?.getAttr("data-beacon-selection");
			if (token !== null && token !== undefined) {
				await this.beaconService?.remove(Number(token)).catch(() => new Notice(t("beacon.removeFailed")));
				return;
			}
			return;
		}
		const memo = memoId === null ? null : this.findMemoById(memoId, this.getMemoSurface(sourceEl));
		if (memo !== null) {
			await this.handleMemoAction(action, memo, focusVisible);
		}
	}

	private collapseSidebarFromUserAction(): void {
		if (this.isDrawerLayout()) {
			this.mobileDrawerOpen = false;
		} else {
			this.setSidebarCollapsed(true);
		}
	}

	private goToPreviousRecordStatsPeriod(): void {
		if (!this.recordStatsViewStateController.goToPrevious(this.recordStatsService.getEarliestYear())) {
			return;
		}
		this.renderCardFlow(null, "view-scope-change");
	}

	private goToNextRecordStatsPeriod(): void {
		if (!this.recordStatsViewStateController.goToNext()) {
			return;
		}
		this.renderCardFlow(null, "view-scope-change");
	}

	private async retryRecordStats(): Promise<void> {
		this.invalidateRecordStats();
		this.renderCardFlow();
		await this.prepareRecordStats();
	}

	private setRecordStatsViewFromAction(view: RecordStatsView): void {
		if (!this.recordStatsViewStateController.setView(view)) {
			return;
		}
		this.renderCardFlow(null, "view-scope-change");
	}

	private toggleCompactSearchFromUserAction(): void {
		this.compactSearchOpen = !this.compactSearchOpen;
		this.desktopSearchOpen = false;
		if (this.currentLayout !== "mobile") {
			this.activeMenuMemoId = null;
		}
	}

	private closeOpenChromeFromEscape(): void {
		this.composerImages?.cancelAll();
		this.closeCardMenu();
		this.scopeMenuOpen = false;
		this.desktopSearchOpen = false;
		this.compactSearchOpen = false;
		this.mobileDrawerOpen = false;
		this.composerOpen = false;
		this.mobileComposerController.resetInactiveState();
		this.syncUiChrome();
		this.syncCardMenuState();
	}

	private handleRootPointerDown(event: PointerEvent): void {
		this.cancelPendingQuickCommand();
		const target = event.target as Node | null;
		if (
			this.timeBuoyPickerState !== null
			&& !this.timeBuoyPickerState.mobile
			&& target !== null
			&& !this.timeBuoyPickerEl?.contains(target)
			&& !this.timeBuoyButtonEl?.contains(target)
		) {
			this.closeTimeBuoyPicker(false);
		}
		this.userActionController.handleRootPointerDown(event);
	}

	private async handleRootClick(event: MouseEvent): Promise<void> {
		this.cancelPendingQuickCommand();
		const target = event.target as Element | null;
		const dateAction = target?.closest?.("[data-search-date-action]");
		if (dateAction && this.cardFlowEl?.contains(dateAction)) {
			if (!this.canApplySearchDateAction()) return;
			const mobile = this.currentLayout === "mobile";
			const input = mobile ? null : this.getVisibleDesktopSearchInput();
			const session = this.viewStateController.search;
			if (input) session.updateDraft(input.value, input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length);
			if (!session.searchDateAsText()) return;
			if (mobile) {
				const { selectionStart, selectionEnd } = session.draft;
				this.openMobileSearchPage({ focusInput: false, changeIntent: "view-scope-change" });
				this.mobileSearchController.input?.setSelectionRange(selectionStart, selectionEnd);
				this.mobileSearchController.focusInputNow();
				return;
			}
			this.invalidateSearchDraft();
			this.submitSearchDraft();
			input?.focus({ preventScroll: true });
			return;
		}
		await this.userActionController.handleRootClick(event);
	}

	private toggleCardMenu(memoId: string | null, _keyboard = false, sourceEl?: HTMLElement | null): void {
		if (this.currentLayout === "mobile") { this.toggleMobileCardMenu(memoId, sourceEl); return; }
		if (this.activeMenuMemoId === memoId) {
			this.closeCardMenu();
			return;
		}
		const trigger = sourceEl?.closest<HTMLButtonElement>(".knomo-card-menu");
		const card = trigger?.closest<HTMLElement>(".knomo-card");
		const head = trigger?.closest<HTMLElement>(".knomo-card-head");
		if (!memoId || !trigger?.isConnected || trigger.disabled || trigger.getAttr("aria-disabled") === "true" || !head
			|| !card || card.getAttr("data-memo-id") !== memoId || card.closest("[inert], [data-knomo-readonly-transition]")) return;
		const surface = this.getMemoSurface(card);
		const memo = this.findMemoById(memoId, surface);
		if (!memo || !isMemoCardMenuReady(memo)) return;
		const favorite = this.getMemoFavoriteState(memo);
		const beaconSelection = this.isCurrentBeacon(memo) ? this.beaconService!.getSnapshot().selection : undefined;
		head.querySelector(".knomo-card-actions")?.remove();
		renderMemoCardMenu(head, memo, {
			randomCard: surface === "card-flow" && this.activeNav === "random" && !this.randomDayOpen,
			hasReferrers: card.hasAttribute("data-has-referrers"), beaconSelection, favorite,
		});
		this.desktopSearchOpen = false;
		this.compactSearchOpen = false;
		this.scopeMenuOpen = false;
		this.activeMenuMemoId = memoId;
		if (favorite) this.desktopFavoriteSelection = { card, memo, state: favorite };
		this.syncRootState();
		this.syncCardMenuState();
	}

	private toggleScopeMenu(_keyboard = false): void {
		if (this.currentLayout === "mobile") { this.toggleMobileScopeMenu(); return; }
		this.scopeMenuOpen = !this.scopeMenuOpen;
		this.desktopSearchOpen = false;
		this.compactSearchOpen = false;
		this.closeCardMenu();
		this.syncRootState();
		this.syncCardMenuState();
	}

	private openRecordStatsTrendFilter(sourceEl: HTMLElement | null): void {
		const key = sourceEl?.getAttr("data-record-stats-key") ?? null;
		const unit = sourceEl?.getAttr("data-record-stats-unit") ?? null;
		const recordStatsState = this.recordStatsViewStateController.getSnapshot();
		const selected = this.recordStatsService.select(recordStatsState.view, recordStatsState.selectedDate);
		const filter = getRecordStatsTrendSearchFilter(selected, key, unit);
		if (filter !== null) {
			this.openRecordStatsSearchFilter(filter);
		}
	}

	private openRecordStatsHourFilter(sourceEl: HTMLElement | null): void {
		const hourText = sourceEl?.getAttr("data-record-stats-hour") ?? "";
		const recordStatsState = this.recordStatsViewStateController.getSnapshot();
		const selected = this.recordStatsService.select(recordStatsState.view, recordStatsState.selectedDate);
		const filter = getRecordStatsHourSearchFilter(selected, hourText);
		if (filter !== null) {
			this.openRecordStatsSearchFilter(filter);
		}
	}

	private openRecordStatsMetricFilter(type: RecordStatsMetricFilterType): void {
		const recordStatsState = this.recordStatsViewStateController.getSnapshot();
		const selected = this.recordStatsService.select(recordStatsState.view, recordStatsState.selectedDate);
		let count: number | null | undefined;
		if (type === "things" || type === "favorites") {
			const source = this.getRecordStatsCountSource();
			if (!selected || source === null) return;
			if (type === "favorites" && this.favoriteService?.isCurrent?.() === false) return;
			const revision = this.favoriteService?.status === "ready" ? this.favoriteService.revision : undefined;
			count = this.recordStatsCountsController?.getCount(type, source, selected, revision);
		}
		const filter = getRecordStatsMetricSearchFilter(selected, type, this.recordStatsService.getSnapshot(), false, count);
		if (filter !== null) {
			this.openRecordStatsSearchFilter(filter);
		}
	}

	private openRecordStatsTagFilter(sourceEl: HTMLElement | null): void {
		const tagKey = sourceEl?.getAttr("data-record-stats-tag-key") ?? null;
		const recordStatsState = this.recordStatsViewStateController.getSnapshot();
		const selected = this.recordStatsService.select(recordStatsState.view, recordStatsState.selectedDate);
		const filter = getRecordStatsTagSearchFilter(selected, tagKey);
		if (filter !== null) {
			this.openRecordStatsSearchFilter(filter);
		}
	}

	private openRecordStatsSearchFilter(filter: RecordStatsSearchFilter): void {
		if (filter.type === "referenced") {
			if (this.trashViewClosed) return;
			const state = this.recordStatsViewStateController.getSnapshot();
			const selected = this.recordStatsService.select(state.view, state.selectedDate);
			const blocked = !this.getDailyNotesStatus().enabled || hasCatalogReadBlocker(this.catalogStatus, this.catalogCoverage)
				|| this.catalogCoverage === null || !isCompleteCatalogCoverage(this.catalogCoverage);
			const current = getRecordStatsMetricSearchFilter(selected, "referenced", this.recordStatsService.getSnapshot(), blocked);
			if (!current || current.type !== "referenced" || current.startDate !== filter.startDate
				|| current.endDateExclusive !== filter.endDateExclusive) return;
			this.catalogReadService?.relations.beginReading();
		}
		if (this.currentLayout === "mobile") {
			this.mobileSearchController.resetState();
			this.mobileRecordStatsSearchFilter = filter;
			this.openMobileSearchPage({
				focusInput: false,
				changeIntent: "view-scope-change",
			});
			return;
		}

		const previousViewStateKey = this.getCardFlowViewStateKey();
		this.clearSearchDebounce();
		this.viewStateController.clearDesktopSearchState();
		this.recordStatsSearchFilter = filter;
		this.viewStateController.clearActiveTag();
		this.activeNav = filter.type === "things" || filter.type === "favorites" ? filter.type : "all";
		this.scopeFilter = "all";
		this.mobileDrawerOpen = false;
		this.scopeMenuOpen = false;
		this.desktopSearchOpen = false;
		this.compactSearchOpen = false;
		this.activeMenuMemoId = null;
		this.randomReunionController.cancelPending();
		this.refreshCatalogActiveQuery();
		this.renderFilteredListState(true, this.getCardFlowChangeIntent(previousViewStateKey));
	}

	private registerMobileBackHandler(): void {
		const doc = this.containerEl.doc;
		const handleMobileBack = (event: Event): void => this.handleMobileBack(event);
		doc.addEventListener("backbutton", handleMobileBack, { capture: true });
		this.register(() => doc.removeEventListener("backbutton", handleMobileBack, { capture: true }));
	}

	private handleMobileBack(event: Event): void {
		if (event.defaultPrevented || !Platform.isMobile || this.trashViewClosed
			|| this.app.workspace.getActiveViewOfType(KnomoView) !== this) return;
		// 宿主 Menu、Modal 和当前前景输入面的输入法选词优先处理各自的返回事件，避免同一次返回再关闭底层。
		if (this.mobileMenuController?.kind || this.containerEl.doc.querySelector(".modal-container")) return;
		const composerActive = this.composerOpen;
		const searchForeground = this.mobileSearchPageOpen && !composerActive && !this.mobileDrawerOpen && !this.relationsPage?.isOpen;
		if (
			(composerActive && (this.composerIsComposing || this.inputEl?.composer.composing))
			|| (searchForeground && this.mobileSearchController?.session?.draft?.composing)
		) return;
		let handled = true;
		if (this.timeBuoyPickerState !== null) this.closeTimeBuoyPicker(true);
		else if (composerActive && this.mobileComposerController.isKeyboardOpen()) this.inputEl?.blur();
		else if (
			searchForeground
			&& this.mobileSearchController?.input
			&& this.containerEl.doc.activeElement === this.mobileSearchController.input
		) {
			this.mobileSearchController.input.blur();
		} else {
			handled = this.userActionController.closeMobileSurface();
			if (!handled && this.relationsPage?.isOpen) { handled = true; this.relationsPage.back(false); }
			if (!handled && this.randomDayOpen) { handled = true; void this.returnFromRandomDay(); }
			if (!handled && this.activeNav === "record-stats") { handled = true; this.returnFromRecordStats(); }
		}
		if (handled) { event.preventDefault(); event.stopImmediatePropagation(); }
	}

	private async handleRootKeydown(event: KeyboardEvent): Promise<void> {
		// IME 首尾按键可能缺少 isComposing，保留 229 以免误触页面操作。
		if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
		if (event.key === "Escape" && this.containerEl?.doc?.querySelector?.(".modal-container")) {
			return;
		}
		if (event.key === "Escape" && this.currentLayout === "mobile" && this.mobileMenuController?.kind) {
			return;
		}
		if (event.key === "Escape" && this.timeBuoyPickerState !== null) {
			event.preventDefault();
			event.stopPropagation();
			this.closeTimeBuoyPicker(true);
			return;
		}
		if (this.sidebarEl && this.desktopDrawerFocus.handleKeydown(event, this.sidebarEl, () => {
			this.mobileDrawerOpen = false;
			this.syncRootState();
		})) return;
		if (this.handleTimeBuoyTabKeydown(event)) {
			return;
		}
		await this.userActionController.handleRootKeydown(event);
		if (!event.defaultPrevented && event.key === "Escape" && this.relationsPage?.isOpen) {
			event.preventDefault(); this.relationsPage.back(); return;
		}
		if (!event.defaultPrevented && event.key === "Escape" && this.randomDayOpen) {
			event.preventDefault();
			await this.returnFromRandomDay();
			return;
		}
		if (!event.defaultPrevented && event.key === "Escape" && this.activeNav === "record-stats") {
			event.preventDefault();
			this.returnFromRecordStats();
		}
	}

	private handleTimeBuoyTabKeydown(event: KeyboardEvent): boolean {
		if (!isTimeBuoyTabNavigationKey(event.key)) {
			return false;
		}
		const target = event.target as Node | null;
		if (target === null || !target.instanceOf(Element)) {
			return false;
		}
		const tab = target.closest<HTMLElement>(".knomo-time-buoy-tab");
		const tabList = tab?.closest<HTMLElement>(".knomo-time-buoy-tabs") ?? null;
		if (tab === null || tabList === null) {
			return false;
		}
		const tabs = tabList.findAll(".knomo-time-buoy-tab");
		const currentIndex = tabs.indexOf(tab);
		if (currentIndex < 0 || tabs.length === 0) {
			return false;
		}
		const nextIndex = event.key === "Home"
			? 0
			: event.key === "End"
				? tabs.length - 1
				: event.key === "ArrowRight"
					? (currentIndex + 1) % tabs.length
					: (currentIndex - 1 + tabs.length) % tabs.length;
		const nextTab = tabs[nextIndex];
		const nextValue = nextTab?.getAttr("data-time-buoy-tab");
		if (nextTab === undefined || !isTimeBuoyTab(nextValue)) {
			return false;
		}
		event.preventDefault();
		this.setTimeBuoyTabFromAction(nextValue);
		this.cardFlowEl
			?.querySelector<HTMLElement>(`.knomo-time-buoy-tab[data-time-buoy-tab="${nextValue}"]`)
			?.focus();
		return true;
	}

	private async resolveCatalogMemo(memo: MemoRecord): Promise<NonNullable<MemoViewItem["catalog"]>> {
		if (isCatalogMemoView(memo)) return memo.catalog;
		throw new Error("The current memo source changed; refresh and retry.");
	}

	private async handleMemoAction(action: MemoAction, memo: MemoRecord, focusVisible = true, beaconSelection?: number, favoriteId?: string,
		favoriteSelection?: FavoriteSelection): Promise<void> {
		this.closeCardMenu();
		if (action === "star" || action === "unstar") {
			if (memo.status !== "active" || !memo.catalog || !this.favoriteService) return;
			const handle = memo.catalog.observationHandle;
			try {
				if (!favoriteSelection) throw new FavoriteUnavailableError("Favorites file unavailable.");
				if (action === "star") await this.favoriteService.star(handle, favoriteSelection);
				else if (favoriteId) await this.favoriteService.unstar(handle, favoriteId, favoriteSelection);
			} catch (error) {
				if (this.trashViewClosed) return;
				if (error instanceof DailyAnchorNotSavedError) { new Notice(t("favorite.saveDailyFirst")); return; }
				if (error instanceof FavoriteSelectionChangedError || error instanceof MarkdownMutationStaleError
					|| error instanceof DailyAnchorChangedError || error instanceof DailyAnchorSourceUnlocatedError) {
					new Notice(t("favorite.selectionChanged"));
					return;
				}
				new Notice(t(error instanceof FavoriteUnavailableError ? "favorite.fileUnavailable"
					: action === "star" ? "favorite.starUnconfirmed" : "favorite.unstarUnconfirmed"));
			}
			return;
		}
		if (action === "set-beacon" || action === "remove-beacon") {
			try {
				if (action === "set-beacon" && memo.catalog && memo.status === "active") await this.beaconService?.set(memo.catalog.observationHandle);
				else if (beaconSelection !== undefined) await this.beaconService?.remove(beaconSelection);
			} catch (error) {
				new Notice(t(action === "remove-beacon" ? "beacon.removeFailed"
					: error instanceof BeaconNotSavedError ? "beacon.saveDailyFirst" : "beacon.setFailed"));
			}
			return;
		}
		if (action === "share-image") {
			if (this.trashViewClosed || memo.status !== "active") return;
			if (this.composerOpen) this.closeComposerKeepingDraft();
			this.shareCardModal?.close();
			const host = this.relationsPage?.isOpen ? this.relationsPage.el : this.mobileSearchPageOpen ? this.mobileSearchResultsEl : this.rootEl;
			this.shareCardModal = new KnomoShareCardModal(this.app, {
				focusVisible,
				canReturnFocus: () => !this.trashViewClosed && this.app.workspace.getActiveViewOfType(KnomoView) === this && !!host?.isConnected,
				loadSnapshot: signal => readShareCardSnapshot(this.app, this.catalogReadService, memo, getKnomoLocale(), signal),
				loadImage: (path, sourcePath, signal) => loadShareCardImage(this.app, path, sourcePath, signal),
				lockScroll: () => this.lockCardFlowScrollForImagePreview(),
				returnFocusEl: host?.findAll(".knomo-card").find(card => card.getAttr("data-memo-id") === memo.id)?.find(".knomo-card-menu"),
				onClose: () => { this.shareCardModal = null; this.unlockCardFlowScrollForImagePreview(); },
			});
			this.shareCardModal.open();
			return;
		}
		if (action === "relations") {
			const host = this.relationsPage?.isOpen ? this.relationsPage.el : this.rootEl;
			if (memo.catalog) await this.openMemoRelations(memo.catalog.observationHandle,
				host?.findAll(".knomo-card").find(card => card.getAttr("data-memo-id") === memo.id)?.find(".knomo-card-menu"), focusVisible);
			return;
		}
		if (action === "view-day") {
			await this.openRandomDay(memo);
			return;
		}
		const shouldCloseMobileSearch = this.currentLayout === "mobile" && this.mobileSearchPageOpen && !this.relationsPage?.isOpen;
		let referenceIsCurrent: (() => boolean) | null = null;
		let mobileRequest: typeof this.mobileReferenceRequest;
		let releaseReferenceRequest: (() => void) | null = null;
		try {
			if (action === "mark-reviewed") {
				await this.randomReunionController.markReviewed(memo.id);
				if (this.trashViewClosed) return;
				new Notice(t("notice.markedReviewed"));
				this.syncCardMenuState();
				return;
			} else if (action === "edit") {
				this.startEditing(memo);
				this.syncCardMenuState();
				return;
			} else if (action === "reference") {
				if (!this.canChangeComposerContext()) return;
				const mobileReference = this.currentLayout === "mobile";
				if (mobileReference) {
					// 在菜单点击栈内打开输入，再读取引用；异步完成只补充引用内容。
					this.inputEl?.composer.invalidateContext();
					const cursor = this.inputEl?.value.length ?? 0;
					this.inputEl?.setSelectionRange(cursor, cursor);
					this.openComposer(undefined, true);
				}
				const editor = this.inputEl;
				const context = editor?.composer.capture();
				let cancelled = false;
				let resume: (() => void) | undefined;
				const cancel = (): void => {
					cancelled = true;
					editor?.removeEventListener("composer-action-cancel", cancel);
					editor?.removeEventListener("composer-reset", cancel);
					if (resume) {
						const finish = resume;
						resume = undefined;
						editor?.removeEventListener("composer-compositionend", finish);
						finish();
					}
					if (mobileRequest && this.mobileReferenceRequest === mobileRequest) {
						this.mobileReferenceRequest = undefined;
						if (!this.trashViewClosed) {
							this.updateStatus("", false);
							this.updateSendButtonState();
						}
					}
				};
				const interrupt = (): void => {
					cancelled = true;
					if (resume) {
						const finish = resume;
						resume = undefined;
						editor?.removeEventListener("composer-compositionend", finish);
						finish();
					}
					if (mobileRequest && this.mobileReferenceRequest === mobileRequest && !mobileRequest.message) {
						mobileRequest.message = t("composer.referenceInterrupted");
						if (!this.trashViewClosed) {
							this.updateStatus(mobileRequest.message, true);
							this.updateSendButtonState();
						}
					}
				};
				if (mobileReference) {
					this.mobileReferenceRequest?.cancel();
					this.mobileReferenceRequest = mobileRequest = { cancel, interrupt, message: "" };
					editor?.addEventListener("composer-reset", cancel);
					this.updateSendButtonState();
				}
				editor?.addEventListener("composer-action-cancel", cancel);
				releaseReferenceRequest = () => {
					if (!mobileRequest?.message) cancel();
				};
				referenceIsCurrent = () => !cancelled && !this.trashViewClosed && this.inputEl === editor && !!context?.sameSession()
					&& (!mobileReference || this.composerOpen && this.app.workspace.getActiveViewOfType(KnomoView) === this);
				const target = await this.resolveCatalogMemo(memo);
				if (!referenceIsCurrent() || this.isSaving || this.editingMemo !== null) return;
				const reference = await this.memoCommandService.createReferenceText(target);
				if (mobileReference && editor && referenceIsCurrent() && (this.composerIsComposing || editor.composer.composing)) {
					await new Promise<void>(resolve => {
						resume = resolve;
						editor.addEventListener("composer-compositionend", resume, { once: true });
					});
				}
				if (!referenceIsCurrent() || this.isSaving || this.editingMemo !== null) return;
				this.startReferenceMemo(memo, reference.text, !mobileReference);
				this.syncCardMenuState();
				return;
			} else if (action === "open-daily") {
				if (this.activeNav === "random" && !this.randomDayOpen && !this.relationsPage?.isOpen) {
					await this.randomReunionController.openMemo(memo.id);
					return;
				}
				const file = this.app.vault.getAbstractFileByPath(memo.dailyRef.path);
				if (shouldCloseMobileSearch) {
					this.closeMobileSearchPage();
				}
				this.syncCardMenuState();
				if (!isVaultFile(file)) {
					new Notice(t("error.dailyNoteMissing"));
					return;
				}
				try {
					await openMemoDailyNoteInNewTab(this.app.workspace, file, memo.dailyRef.lineNumberHint);
				} catch {
					new Notice(t("error.openDailyFailed"));
				}
				return;
			} else if (action === "copy-text") {
				await this.copyText(memo.contentSnapshot);
				if (this.trashViewClosed) return;
				new Notice(t("notice.copiedText"));
				this.syncCardMenuState();
				return;
			} else if (action === "copy-link") {
				const reference = await this.memoCommandService.createReferenceText(
					await this.resolveCatalogMemo(memo),
				);
				if (this.trashViewClosed) return;
				await this.copyText(reference.text);
				if (this.trashViewClosed) return;
				new Notice(t("notice.copiedLink"));
				this.syncCardMenuState();
				return;
			} else if (action === "delete") {
				await this.memoCommandService.delete(await this.resolveCatalogMemo(memo));
				if (this.trashViewClosed) return;
				new Notice(t("notice.deleted"));
				try {
					this.randomReunionController.removeMemo(memo.id);
					this.shuffleDayController.removeMemo(memo.id);
					this.randomDayController?.removeMemo(memo.id);
					if (this.isRegularMemoList()) await this.refresh();
					else await this.reloadMemos(false, false, true);
				} catch (error) { this.reportViewRefreshFailure(error, "delete-refresh"); }
				return;
			}
			this.syncUiChrome();
			this.syncCardMenuState();
		} catch (error) {
			if (this.trashViewClosed) return;
			if (referenceIsCurrent !== null && !referenceIsCurrent()) return;
			const message = error instanceof TrashDailyWriteError ? t("trash.writeUnconfirmed") : formatServiceError(error, t("error.operationFailed"));
			if (mobileRequest) {
				mobileRequest.message = message;
				this.updateStatus(message, true);
			} else new Notice(message);
			this.syncUiChrome();
			this.syncCardMenuState();
		} finally { releaseReferenceRequest?.(); }
	}

	private async saveInput(): Promise<void> {
		if (this.trashViewClosed || this.inputEl === null || this.inputEl.disabled || this.isSaving) {
			return;
		}
		if (this.draftConfirmationOpen || this.mobileReferenceRequest) return;
		if (this.currentLayout === "mobile" && this.mobileComposerController?.getPhase?.() === "closing") return;
		if (this.restoredEditNeedsTarget) {
			const message = t("composer.draftTargetChanged");
			// 移动编辑器的遮罩会盖住宿主 Notice。
			if (this.currentLayout === "mobile" && this.composerOpen && this.statusEl?.isConnected) {
				this.updateStatus(message, true);
			} else {
				new Notice(message);
			}
			return;
		}
		if (this.composerImages?.pending) { this.updateSendButtonState(); return; }
		if (this.composerIsComposing || this.inputEl.composer.composing) { new Notice(t("composer.finishComposition")); return; }
		const pending = this.localDraftStore?.pending;
		if (pending) {
			this.mobileComposerController?.interruptHeightGesture?.();
			this.draftConfirmationOpen = true;
			try {
				const previousInput = prepareComposerSaveInput(pending.active.content, pending.editingMemo, {
					referenceText: pending.active.referenceText, markdownText: pending.active.markdownText,
				});
				const confirmed = await showKnomoConfirmModal(this.app, {
					message: t("composer.draftConfirmRetry") + "\n\n" + (previousInput.type === "empty" ? pending.active.content : previousInput.content),
					confirmLabel: t("composer.draftChecked"),
				});
				if (confirmed && !this.trashViewClosed) this.localDraftStore?.acknowledgePending();
			} finally { this.draftConfirmationOpen = false; }
			// 核对和保存分开，弹窗期间的新输入不能随旧确认自动提交。
			return;
		}
		this.closeTimeBuoyPicker(false);

		const input = this.inputEl.value;
		const preparedInput = prepareComposerSaveInput(input, this.editingMemo, {
			referenceText: this.quoteReferenceText,
			markdownText: this.quoteMarkdownText,
		});
		if (preparedInput.type === "empty") {
			this.updateStatus(t("composer.emptyContent"), true);
			this.updateSendButtonState();
			return;
		}
		this.flushLocalDraft();
		const submittedDraft = this.localDraftStore?.beginSubmission();
		const isMobileSave = this.currentLayout === "mobile";
		const submittedEditor = this.inputEl;
		const imageLinks = this.composerImages?.editor.view.state.field(composerImageLinks) ?? [];
		const validateImageSource = imageLinks.length ? (path: string) => {
			for (const link of imageLinks) {
				if (!isVaultFile(this.app.vault.getAbstractFileByPath(link.path))) throw new Error(t("composer.imageLinkChanged", { path: link.path }));
				validateComposerImages(this.app, [link], link.sourcePath);
			}
			validateComposerImages(this.app, imageLinks, path);
		} : undefined;
		this.inputEl.composer.setSaving(true);
		const submittedContext = this.inputEl.composer.capture();
		const submittedEditingMemo = this.editingMemo;
		const submittedQuoteReferenceText = this.quoteReferenceText;
		const submittedQuoteMarkdownText = this.quoteMarkdownText;
		let composerCleared = false;
		let dailyConfirmed = false;
		const clearSavedComposer = (): void => {
			if (this.trashViewClosed || composerCleared || this.inputEl !== submittedEditor || !submittedContext.valid()) return;
			if (this.inputEl !== null && this.inputEl.value !== input) return;
			if (this.editingMemo !== submittedEditingMemo
				|| this.quoteReferenceText !== submittedQuoteReferenceText
				|| this.quoteMarkdownText !== submittedQuoteMarkdownText) return;
			composerCleared = true;
			if (isMobileSave) this.mobileComposerController.freezeBeforeReplacement?.();
			if (submittedEditingMemo !== null) {
				this.restoreCreateDraft();
			} else {
				this.draftContent = "";
				this.clearComposerContext();
				this.inputEl.value = "";
			}
			if (isMobileSave) {
				this.closeMobileComposerKeepingDraft();
			} else {
				this.composerOpen = false;
				this.syncComposerMode();
				this.updateCancelEditButtonState();
				if (this.inputEl !== null) {
					this.resizeInput();
				}
			}
		};

		this.isSaving = true;
		this.updateStatus("", false);
		this.updateSendButtonState();
		try {
			let operation: MemoSaveOperation;
			if (preparedInput.type === "update") {
				operation = this.memoCommandService.startEdit(
					await this.resolveCatalogMemo(preparedInput.previousMemo),
					preparedInput.content,
					validateImageSource,
				);
			} else {
				operation = this.memoCommandService.startCreate(preparedInput.content, validateImageSource);
			}
			// 两阶段可以同时拒绝；立即监听后续阶段，避免等待 Daily 时出现未处理拒绝。
			void operation.settled.catch(() => undefined);
			await operation.dailyCommitted;
			dailyConfirmed = true;
			const commitGeneration = this.composerCommitGeneration = (this.composerCommitGeneration ?? 0) + 1;
			const canClear = this.trashViewClosed || (this.inputEl === submittedEditor && submittedContext.valid()
				&& this.inputEl.value === input && this.editingMemo === submittedEditingMemo
				&& this.quoteReferenceText === submittedQuoteReferenceText && this.quoteMarkdownText === submittedQuoteMarkdownText);
			if (!this.trashViewClosed) this.flushLocalDraft();
			if (submittedDraft) this.localDraftStore?.committed(submittedDraft, canClear);
			clearSavedComposer();
			this.flushLocalDraft();
			this.queueComposerSaveFinish(
				operation.settled,
				preparedInput.type === "update" ? preparedInput.previousMemo : null,
				commitGeneration,
			);
		} catch (error) {
			if (dailyConfirmed) {
				this.reportViewRefreshFailure(error, "composer-apply");
				return;
			}
			if (error instanceof StaleDailyWriteError || error instanceof MarkdownMutationStaleError) {
				if (submittedEditingMemo) this.restoredEditNeedsTarget = true;
				this.localDraftStore?.acknowledgePending();
			}
			const message = this.restoredEditNeedsTarget ? t("composer.draftTargetChanged") : formatServiceError(error, t("error.saveFailed"));
			if (!this.trashViewClosed && this.inputEl === submittedEditor && submittedContext.sameSession()) {
				this.updateStatus(message, true);
				if (!this.statusEl?.isConnected || (this.currentLayout === "mobile" && !this.composerOpen)) new Notice(message);
			}
		} finally {
			this.localDraftStore?.finishSubmission();
			this.isSaving = false;
			submittedEditor.composer.setSaving(false);
			if (!this.trashViewClosed) {
				if (this.inputEl !== null) this.inputEl.disabled = !this.getDailyNotesStatus().enabled;
				this.updateSendButtonState();
				this.syncRootState();
				if (this.composerRenderPending) { this.composerRenderPending = false; await this.render(); }
			}
		}
	}

	private async handleManualRefresh(): Promise<void> {
		if (this.isManualRefreshing) {
			return;
		}
		this.isManualRefreshing = true;
		this.syncManualRefreshButtonState();
		try {
			if (this.activeNav === "trash") {
				void this.refreshCatalogLibraryIndexes();
				await this.trashMemoController.loadTrashMemos(true);
				if (this.trashViewClosed) return;
				if (this.trashMemoController.getSnapshot().trashError === null) {
					new Notice(t("notice.trashRefreshed"));
				}
				return;
			}
			try {
				const result = await this.onManualRefresh();
				if (this.trashViewClosed) return;
				const failed = result.failed;
				if (failed > 0) {
					const message = t("notice.refreshFailedCount", { count: failed });
					new Notice(message);
					return;
				}
				if (result.created > 0 || result.updated > 0 || result.deleted > 0) {
					new Notice(t("notice.refreshComplete", { created: result.created, updated: result.updated, deleted: result.deleted }));
					return;
				}
				new Notice(t("notice.upToDate"));
			} catch (error) {
				if (this.trashViewClosed) return;
				const message = formatServiceError(error, t("error.refreshFailed"));
				new Notice(message);
			}
		} finally {
			this.isManualRefreshing = false;
			this.syncManualRefreshButtonState();
		}
	}

	private setScope(scope: ScopeFilter): void {
		if (scope === "referenced") this.catalogReadService?.relations.beginReading();
		this.rememberHistoryBrowsePosition("all");
		this.clearSearchDebounce();
		const previousViewStateKey = this.getCardFlowViewStateKey();
		const result = this.viewStateController.setScope(scope);
		this.applyViewStateTransitionEffects(result);
		if (result.type === "already-active") {
			this.syncRootState();
			this.renderScopeState();
			this.syncSearchInputs();
			return;
		}
		if (scope === "referenced") {
			// 普通卡片投影无法判断入向关系，首次切入不能用旧范围冒充筛选结果。
			this.memos = [];
			this.filteredMemosCache = null;
			this.hasCommittedCatalogDesktopQuery = false;
			this.catalogDesktopTotalCount = null;
			this.catalogDesktopCountPresentation = null;
			this.initialCatalogQueryPending = true;
		}
		this.refreshCatalogActiveQuery();
		this.renderFilteredListState(true, this.getCardFlowChangeIntent(previousViewStateKey));
	}

	updateSidebarDailyScope(scope: string | null): void {
		if (scope === this.libraryIndexScope) return;
		this.libraryIndexScope = scope;
		this.libraryIndexRun += 1;
		this.libraryIndexRequest = null;
		this.libraryIndexPending = scope !== null;
		this.libraryIndexError = false;
		if (scope !== null && this.libraryIndexSnapshot?.scope !== scope) {
			this.libraryIndexSnapshot = null;
			this.sidebarTagContent = null;
		}
		this.renderStats();
		this.renderTags();
	}

	private getPublishedLibraryIndexes(): NonNullable<CatalogLibraryIndexesResult["value"]> | null {
		const snapshot = this.libraryIndexSnapshot;
		return snapshot && snapshot.scope === this.libraryIndexScope ? snapshot.value : null;
	}

	private ensureLibraryIndexesRequested(): void {
		if (this.libraryIndexPending || (!this.libraryIndexRequest && (this.getPublishedLibraryIndexes() === null || this.libraryIndexError))) {
			void this.refreshCatalogLibraryIndexes();
		}
	}

	refreshCatalogLibraryIndexes(): Promise<void> {
		if (this.trashViewClosed || this.libraryIndexScope == null) return Promise.resolve();
		this.libraryIndexPending = true;
		if (this.isSidebarViewHidden()) return Promise.resolve();
		if (this.libraryIndexRequest != null) return this.libraryIndexRequest;
		const operation = this.refreshCatalogLibraryIndexesUntilCurrent(this.libraryIndexScope).finally(() => {
			if (this.libraryIndexRequest !== operation) return;
			this.libraryIndexRequest = null;
			if (this.libraryIndexPending && !this.isSidebarViewHidden()) return this.refreshCatalogLibraryIndexes();
		});
		this.libraryIndexRequest = operation;
		return operation;
	}

	private async refreshCatalogLibraryIndexesUntilCurrent(scope: string): Promise<void> {
		while (this.libraryIndexPending && !this.trashViewClosed && !this.isSidebarViewHidden()) {
			const run = this.libraryIndexRun;
			const canRead = () => run === this.libraryIndexRun && !this.trashViewClosed && !this.isSidebarViewHidden();
			this.libraryIndexPending = false;
			let result: CatalogLibraryIndexesResult | null = null;
			let failed = false;
			try {
				result = await this.getCatalogReadService().getLibraryIndexes(canRead);
			} catch {
				failed = true;
			}
			// 交给当前批次的收尾重新读取，旧回调不得消费范围或可见性变化后的需求。
			if (run !== this.libraryIndexRun || this.trashViewClosed) return;
			if (this.isSidebarViewHidden()) { this.libraryIndexPending = true; return; }
			if (result?.complete && !result.invalidated && result.value && isCompleteCatalogCoverage(result.coverage)) {
				if (result.value === this.libraryIndexSnapshot?.value && !this.libraryIndexError) continue;
				this.libraryIndexSnapshot = { scope, revision: result.catalogRevision, value: result.value };
				this.libraryIndexError = false;
			} else if (failed && !this.libraryIndexPending) {
				this.libraryIndexError = true;
			} else if (this.getPublishedLibraryIndexes() !== null) continue;
			this.renderStats();
			this.renderTags();
			// 同一次读取期间的通知合并为一次查验，列表版本可能尚未更新。
		}
	}

	private setSearchQuery(query: string): void {
		if (this.viewStateController.search.updateDraft(query)) this.invalidateSearchDraft();
		this.submitSearchDraft();
	}

	private setSearchDateFilter(filter: SearchDateFilter, sourceEl: HTMLElement | null = null): void {
		this.clearSearchDebounce();
		const session = this.viewStateController.search;
		const input = sourceEl?.closest(".knomo-search-wrap, .knomo-compact-search-wrap")?.querySelector<HTMLInputElement>(".knomo-search-input")
			?? this.getVisibleDesktopSearchInput();
		if (input) session.updateDraft(input.value, input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length);
		if (!session.canRewrite) { this.syncSearchControls(); return; }
		const previousNav = this.activeNav;
		const previousViewStateKey = this.getCardFlowViewStateKey();
		this.applyViewStateTransitionEffects(this.viewStateController.setSearchDateFilter(filter));
		this.invalidateSearchDraft();
		this.syncSearchInputs();
		this.syncRootState();
		this.refreshCatalogActiveQuery();
		this.renderFilteredListState(previousNav !== this.activeNav, this.getCardFlowChangeIntent(previousViewStateKey));
	}

	private applyDesktopQuickFilterDate(filter: SearchDateFilter): void {
		this.clearSearchDebounce();
		const session = this.viewStateController.search;
		if (!session.canRewrite) { this.syncSearchControls(); return; }
		const previousNav = this.activeNav;
		const previousViewStateKey = this.getCardFlowViewStateKey();
		this.applyViewStateTransitionEffects(this.viewStateController.setSearchDateFilter(filter));
		this.invalidateSearchDraft();
		this.syncSearchInputs();
		this.syncRootState();
		this.refreshCatalogActiveQuery();
		this.renderFilteredListState(previousNav !== this.activeNav, this.getCardFlowChangeIntent(previousViewStateKey));
	}

	private getVisibleDesktopSearchInput(): HTMLInputElement | null {
		if (this.compactSearchOpen) return this.compactSearchInputEl;
		return this.currentLayout === "desktop-wide" ? this.desktopSearchInputEl : this.compactInlineSearchInputEl;
	}

	private queueSearchQuery(query: string): void {
		if (this.viewStateController.search.updateDraft(query)) this.invalidateSearchDraft();
		if (!this.viewStateController.search.canRewrite) return;
		this.searchQueryDebounce.queue(query, () => this.submitSearchDraft());
	}

	private refreshCatalogActiveQuery(): void {
		if (this.isPresentationHidden()) {
			this.pendingViewRefresh ??= false;
			return;
		}
		void this.reloadCurrentCatalogQuery(this.isDefaultListState());
	}

	private queueRelationQueryRefresh(queryFingerprint: string, invalidated = false): void {
		if (this.relationQueryRefreshTimer !== null || this.trashViewClosed) return;
		if (invalidated) {
			const key = JSON.stringify([queryFingerprint, this.catalogRevision, catalogCoverageKey(this.catalogCoverage), this.catalogReadService?.relations.revision]);
			if (this.relationQueryInvalidatedKey === key) return;
			this.relationQueryInvalidatedKey = key;
		}
		const sourceGeneration = this.memoSourceGeneration, searchVersion = this.viewStateController.search.version;
		this.relationQueryRefreshTimer = this.containerEl.win.setTimeout(() => {
			this.relationQueryRefreshTimer = null;
			if (!this.trashViewClosed && this.isReferrerQuery() && sourceGeneration === this.memoSourceGeneration
				&& searchVersion === this.viewStateController.search.version && queryFingerprint === this.getCatalogQueryFingerprint(true)) this.refreshCatalogActiveQuery();
		}, 45);
	}

	private syncRelationResultCount(): void {
		this.renderCardFlow();
	}

	private clearSearchDebounce(): void {
		this.searchQueryDebounce.clear();
	}

	private applyViewStateTransitionEffects(effects: KnomoViewStateTransitionEffects): void {
		this.cancelPendingQuickCommand();
		if (this.activeNav !== "record-stats") this.recordStatsCountsController?.clear();
		if (this.activeNav !== "record-stats" && this.recordStatsPreparationController?.hasActiveRequest?.()) {
			this.stopRecordStatsPreparation();
		}
		if (this.activeNav !== "random") this.clearRandomDay();
		if (this.activeNav !== "random") this.randomReunionController.cancelPending();
		if (this.activeNav !== "shuffleDay") this.shuffleDayController.cancelPending();
		if (effects.closeScopeMenu === true) {
			this.scopeMenuOpen = false;
		}
		if (effects.clearCardMenu === true) {
			this.activeMenuMemoId = null;
		}
	}

	private setSidebarNav(nav: SidebarNav): void {
		this.relationsPage?.close(false);
		this.rememberHistoryBrowsePosition(nav);
		if (nav !== this.activeNav) {
			this.closeDesktopFavoriteSort?.();
			this.mobileMenuController?.close("favorite-sort");
			this.cancelFavoriteRequest();
			const scopedSearch = this.activeNav === "things" || this.activeNav === "favorites";
			if (this.mobileSearchController?.isOpen) {
				this.mobileSearchController.closePage();
				if (scopedSearch) this.mobileSearchController.resetState();
			} else this.mobileSearchController?.resetState();
		} else this.mobileSearchController?.cancelPendingRequest();
		this.cancelCatalogDesktopCount();
		if (nav !== "time-buoy" && this.activeNav === "time-buoy") this.timeBuoyViewController.clear();
		this.clearSearchDebounce();
		const previousViewStateKey = this.getCardFlowViewStateKey();
		const result = this.viewStateController.setSidebarNav(nav);
		if (nav === "favorites") void this.favoriteService?.retry(false);
		if (nav === "record-stats") this.catalogReadService?.relations.beginReading();
		this.applyViewStateTransitionEffects(result);
		if (result.type === "already-default") {
			this.syncRootState();
			this.renderScopeState();
			this.syncCardMenuState();
			return;
		}
		this.cancelCatalogDesktopQuery();
		if (result.clearRandomReunion) {
			this.randomReunionController.clearMemos();
		}
		if (result.clearShuffleDay) {
			this.shuffleDayController.clearSelection();
		}
		const shouldDeferReview = this.activeNav !== "favorites" && result.reloadCatalogQuery && this.shouldDeferCardFlowForAllMemos();
		if (result.reloadCatalogQuery) {
			void this.reloadCurrentCatalogQuery(nav === "all");
		}
		if (result.refreshRandomReunion) {
			if (this.randomReunionController.getSnapshot().status === "idle") {
				// 导航负责首帧绘制和滚动，先同步建立真实的请求状态。
				void this.randomReunionController.refresh(false);
			} else {
				void this.refreshRandomReunionBatch();
			}
		}
		this.renderUiState({
			renderCardFlow: !shouldDeferReview,
			cardFlowChangeIntent: this.getCardFlowChangeIntent(previousViewStateKey),
		});
		if (nav === "random" || nav === "shuffleDay") {
			const position = this.historyBrowsePositions?.[nav];
			if (position) this.restoreHistoryBrowsePosition(position);
		}
		if (shouldDeferReview) {
			this.renderAllMemosLoadingState();
		}
		if (result.refreshShuffleDay) {
			if (this.shuffleDayController.getSnapshot().status === "idle") {
				void this.shuffleDayController.refresh();
			} else {
				void this.shuffleDayController.reloadSelectedDate();
			}
		}
		if (result.loadTrashMemos) {
			void this.trashMemoController.loadTrashMemos();
		}
		if (nav === "time-buoy") {
			void this.timeBuoyViewController.loadInitial();
		}
		if (result.prepareRecordStats) {
			if (this.catalogCoverage !== null && isCompleteCatalogCoverage(this.catalogCoverage)) {
				void this.prepareRecordStats();
			}
		}
	}

	private setTimeBuoyTabFromAction(tab: TimeBuoyTab): void {
		if (this.activeNav !== "time-buoy") {
			return;
		}
		this.restoreCardFlowScrollTop(0);
		this.timeBuoyViewController.setActiveTab(tab);
	}

	private returnFromRecordStats(): void {
		if (this.activeNav !== "record-stats") {
			return;
		}
		const previousViewStateKey = this.getCardFlowViewStateKey();
		this.clearSearchDebounce();
		const result = this.viewStateController.returnFromRecordStats();
		if (result.type === "inactive") {
			return;
		}
		this.cancelCatalogDesktopQuery();
		this.applyViewStateTransitionEffects(result);
		const shouldDeferReview = result.reloadCatalogQuery && this.shouldDeferCardFlowForAllMemos();
		if (result.reloadCatalogQuery) {
			void this.reloadCurrentCatalogQuery();
		}
		if (result.refreshRandomReunionIfEmpty) {
			if (this.randomReunionController.getSnapshot().status === "idle") {
				void this.randomReunionController.refresh(false);
			} else {
				void this.refreshRandomReunionBatch();
			}
		}
		this.renderUiState({
			renderCardFlow: !shouldDeferReview,
			cardFlowChangeIntent: this.getCardFlowChangeIntent(previousViewStateKey),
		});
		const restoredNav = this.viewStateController.activeNav;
		if (restoredNav === "random" || restoredNav === "shuffleDay") {
			const position = this.historyBrowsePositions?.[restoredNav];
			if (position) this.restoreHistoryBrowsePosition(position);
		}
		if (shouldDeferReview) {
			this.renderAllMemosLoadingState();
		}
		if (result.refreshShuffleDayIfEmpty) {
			if (this.shuffleDayController.getSnapshot().status === "idle") {
				void this.shuffleDayController.refresh();
			} else {
				void this.shuffleDayController.reloadSelectedDate();
			}
		}
		if (result.loadTrashMemos) {
			void this.trashMemoController.loadTrashMemos();
		}
	}

	private selectMobilePaneTitleMode(mode: TitleMode): void {
		if (this.trashViewClosed || this.isBusyForCommand()) return;
		this.closeCardMenu();
		if (this.composerOpen) {
			this.closeComposerKeepingDraft();
		}
		if (this.relationsPage?.isOpen) {
			this.relationsPage.close(false);
		}
		if (this.mobileSearchPageOpen) {
			if (typeof this.mobileSearchController.dismissForNavigation === "function") {
				this.mobileSearchController.dismissForNavigation();
			} else {
				this.closeMobileSearchPage();
			}
		}
		if (this.activeNav === "time-buoy") {
			this.timeBuoyViewController.clear();
		}
		if (mode !== "favorites") {
			this.mobileMenuController?.close("favorite-sort");
			if (this.activeNav === "favorites") {
				this.cancelFavoriteRequest();
			}
		}
		this.setTitleMode(mode);
		this.recoverMobileViewFocus(() => !this.trashViewClosed, true);
	}

	private async openLeftSidebarFromMenu(): Promise<void> {
		if (this.trashViewClosed || this.isBusyForCommand()) return;
		const run = (this.leftSidebarOpenRun = (this.leftSidebarOpenRun ?? 0) + 1);
		const isCurrent = () => !this.trashViewClosed && run === this.leftSidebarOpenRun;
		this.closeCardMenu();
		if (this.composerOpen) {
			this.closeComposerKeepingDraft();
		}
		const opener = this.navigatorBridge?.openLeftSidebar;
		if (opener) {
			try {
				const opened = await opener(isCurrent);
				if (!isCurrent() || opened !== false) return;
			} catch {
				if (!isCurrent()) return;
				// 宿主左侧边栏不可用时回退至内部侧栏
			}
		}
		if (isCurrent()) {
			this.toggleSidebar();
		}
	}

	private setTitleMode(mode: TitleMode): void {
		const option = TITLE_MODE_OPTIONS.find((item) => item.mode === mode);
		if (option === undefined) {
			return;
		}
		if (option.nav !== undefined) {
			this.setSidebarNav(option.nav);
			return;
		}
		this.setScope(option.scope ?? "all");
	}

	private resetToAllNotes(): void {
		this.relationsPage?.close(false);
		this.rememberHistoryBrowsePosition("all");
		this.clearSearchDebounce();
		const previousViewStateKey = this.getCardFlowViewStateKey();
		const result = this.viewStateController.resetToAllNotes();
		this.applyViewStateTransitionEffects(result);
		if (result.type === "already-default") {
			this.syncRootState();
			this.renderScopeState();
			this.syncSearchInputs();
			this.syncCardMenuState();
			return;
		}
		this.renderUiState({
			cardFlowChangeIntent: this.getCardFlowChangeIntent(previousViewStateKey),
		});
		if (result.reloadCatalogQuery) {
			void this.reloadCurrentCatalogQuery(true);
		}
	}

	private renderFilteredListState(
		fullUi: boolean,
		changeIntent: CardFlowChangeIntent = "content-change",
	): void {
		const shouldDeferCardFlow = this.shouldDeferCardFlowForAllMemos();
		if (changeIntent === "view-scope-change") {
			this.restoreCardFlowScrollTop(0);
		}
		if (shouldDeferCardFlow) {
			this.cardFlowCoordinator.removeSentinel();
			this.syncCardMenuState();
		}
		if (fullUi) {
			this.renderUiState({
				renderCardFlow: !shouldDeferCardFlow,
				renderMobileSearchResults: !shouldDeferCardFlow,
				cardFlowChangeIntent: changeIntent,
			});
		} else if (shouldDeferCardFlow) {
			this.syncRootState();
			this.renderScopeState();
			this.syncSearchInputs();
		} else {
			this.renderCardFlow(null, changeIntent);
			this.renderScopeState();
			this.syncSearchInputs();
		}
		if (shouldDeferCardFlow) {
			this.renderAllMemosLoadingState();
			void this.ensureCurrentMemoDataRequirement();
		}
	}

	private renderAllMemosLoadingState(): void {
		this.renderCardFlow();
		this.cardFlowDeferredForAllMemos = !this.hasCommittedCatalogDesktopQuery && !this.hasVisibleConfirmedMemoPresentation();
	}

	private shouldDeferCardFlowForAllMemos(): boolean {
		if (this.activeNav === "favorites") return false;
		return !this.hasCommittedCatalogDesktopQuery && !this.hasVisibleConfirmedMemoPresentation() && this.catalogReadState === "history_building";
	}

	private revealLoadingAfterDelay(surface: string, key: string, render: () => void): boolean {
		if (!this.containerEl.isShown() || this.containerEl.win.document.visibilityState === "hidden") {
			this.clearLoadingIndicators(surface);
			return false;
		}
		this.loadingIndicators ??= new Map();
		let indicator = this.loadingIndicators.get(surface);
		if (!indicator) {
			const win = this.containerEl.win;
			indicator = new DelayedLoadingIndicator({ scheduleTask: (callback, delay) => win.setTimeout(callback, delay), cancelTask: id => win.clearTimeout(id) });
			this.loadingIndicators.set(surface, indicator);
		}
		return indicator.pending(key, () => {
			if (!this.trashViewClosed && this.containerEl.isShown() && this.containerEl.win.document.visibilityState !== "hidden") render();
			else indicator.clear();
		});
	}

	private clearLoadingIndicators(surface?: string): void {
		if (surface !== undefined) this.loadingIndicators?.get(surface)?.clear();
		else for (const indicator of this.loadingIndicators?.values() ?? []) indicator.clear();
	}

	private async ensureCurrentMemoDataRequirement(): Promise<boolean> {
		return this.reloadCurrentCatalogQuery();
	}

	private openDesktopSearch(): void {
		this.mobileDrawerOpen = false;
		this.desktopSearchOpen = true;
		this.scopeMenuOpen = false;
		if (this.currentLayout !== "mobile") {
			this.activeMenuMemoId = null;
			this.syncCardMenuState();
		}
		this.syncRootState();
	}

	private getCardFlowScrollTop(): number | null {
		return this.cardFlowEl?.scrollTop ?? null;
	}

	private getMountedCardFlowMemos(): { memo: MemoRecord; card: HTMLElement }[] {
		return Array.from(this.cardFlowEl?.querySelectorAll<HTMLElement>(".knomo-card[data-memo-id], .knomo-card[data-knomo-readonly-transition]") ?? []).flatMap(card => {
			const memo = this.renderedCardMemos.get(card.getAttribute("data-memo-render-key") ?? card.getAttribute("data-memo-id")!);
			return memo ? [{ memo, card }] : [];
		});
	}

	private captureCardFlowReadingAnchor(changes?: ReadonlyMap<string, MemoRecord | null>): CardFlowReadingAnchor | null {
		const flow = this.cardFlowEl;
		const cards = this.getMountedCardFlowMemos();
		if (!flow || cards.length === 0) return null;
		return { position: new MemoReadingPosition(flow, cards), changes };
	}

	private restoreCardFlowReadingAnchor(anchor: CardFlowReadingAnchor | null): boolean {
		const flow = this.cardFlowEl;
		if (!flow || !anchor) return false;
		const cards = this.getMountedCardFlowMemos();
		if (cards.length === 0) return false;
		anchor.position.restore(cards, anchor.changes);
		return true;
	}

	private restoreCardFlowScrollTop(scrollTop: number | null): void {
		this.restoreElementScrollTop(this.cardFlowEl, scrollTop);
	}

	private cancelCardFlowScrollRestore(): void {
		this.cardFlowScrollRevision++;
		this.cardFlowCoordinator.setPendingScrollRestore(null);
	}

	private restoreElementScrollTop(element: HTMLElement | null, scrollTop: number | null, isCurrent?: () => boolean): void {
		if (scrollTop === null || element === null) {
			return;
		}
		element.scrollTop = scrollTop;
		const appliedScrollTop = element.scrollTop;
		const generation = this.renderGeneration;
		const scrollRevision = this.cardFlowScrollRevision;
		this.containerEl.win.requestAnimationFrame(() => {
			if (element.isConnected && element.scrollTop === appliedScrollTop && !this.trashViewClosed
				&& (isCurrent?.() ?? true) && (element !== this.cardFlowEl
					|| generation === this.renderGeneration && scrollRevision === this.cardFlowScrollRevision)) {
				element.scrollTop = scrollTop;
			}
		});
	}

	private restorePendingCardFlowScrollTop(generation: number): void {
		this.cardFlowCoordinator.restorePendingScrollTop(generation, (scrollTop) => {
			this.restoreCardFlowScrollTop(scrollTop);
		}, this.cardFlowEl);
	}

	private openComposer(button?: HTMLElement, changedTarget = false): void {
		if (this.currentLayout === "mobile") {
			if (this.trashViewClosed || this.isSaving || this.composerIsComposing || this.inputEl?.composer.composing) return;
			this.openMobileComposer(button, changedTarget);
			return;
		}
		this.mobileComposerController.prepareDesktopOpen();
		this.composerOpen = true;
		this.mobileDrawerOpen = false;
		this.scopeMenuOpen = false;
		this.syncRootState();
		this.focusComposerInputSoon();
	}

	private openMobileComposer(button?: HTMLElement, changedTarget = false): void {
		this.closeCardMenu();
		this.mobileDrawerOpen = false;
		this.scopeMenuOpen = false;
		this.pauseMobileBackgroundWork();
		this.mobileComposerController.open(button, changedTarget);
	}

	private setTagIndexKeyboardBusy(busy: boolean): void {
		this.tagIndexKeyboardBusy = busy;
		this.syncTagIndexInteraction();
	}

	private syncTagIndexInteraction(): void {
		if (!Platform.isMobile || this.trashViewClosed) return;
		const visible = this.containerEl.doc.visibilityState === "visible" && this.containerEl.isShown();
		const composing = this.composerIsComposing && this.inputEl?.contains(this.inputEl.ownerDocument.activeElement);
		if (visible && (this.tagIndexKeyboardBusy || composing)) {
			this.clearTagIndexWarmup();
			this.tagIndexInteractionResume ??= this.vaultTagIndex.pauseForInteraction();
		} else {
			this.tagIndexInteractionResume?.();
			this.tagIndexInteractionResume = null;
			this.scheduleTagIndexWarmup();
		}
	}

	private canWarmTagIndex(): boolean {
		return Platform.isMobile && this.tagIndexWarmupReady && !this.trashViewClosed
			&& !this.tagIndexKeyboardBusy && !this.composerIsComposing
			&& this.containerEl.doc.visibilityState === "visible" && this.containerEl.isShown()
			&& this.vaultTagIndex.getSnapshot().status === "idle";
	}

	private scheduleTagIndexWarmup(): void {
		if (this.tagIndexWarmupCancel || !this.canWarmTagIndex()) return;
		const win = this.containerEl.win;
		let cancelled = false;
		let idle: number | null = null;
		let timer: number | null = null;
		const warm = () => {
			if (cancelled) return;
			cancelled = true;
			this.tagIndexWarmupCancel = null;
			if (!this.canWarmTagIndex()) return;
			void this.vaultTagIndex.ensureReady().catch((error: unknown) => {
				if (!this.trashViewClosed) logContinuationFailure("view", "tag-index-warmup", error);
			});
		};
		// 首屏先获得绘制机会；输入/视口变化会撤销等待，旧回调也不能启动构建。
		let frame: number | null = win.requestAnimationFrame(() => {
			frame = null;
			if (cancelled) return;
			if (typeof win.requestIdleCallback === "function") idle = win.requestIdleCallback(warm);
			else timer = win.setTimeout(warm, 120);
		});
		this.tagIndexWarmupCancel = () => {
			cancelled = true;
			if (frame !== null) win.cancelAnimationFrame(frame);
			if (idle !== null) win.cancelIdleCallback(idle);
			if (timer !== null) win.clearTimeout(timer);
		};
	}

	private clearTagIndexWarmup(): void {
		this.tagIndexWarmupCancel?.();
		this.tagIndexWarmupCancel = null;
	}

	private disposeTagIndexWarmup(): void {
		this.tagIndexWarmupReady = false;
		this.clearTagIndexWarmup();
		this.tagIndexInteractionResume?.();
		this.tagIndexInteractionResume = null;
	}

	private pauseMobileBackgroundWork(): void {
		if (!Platform.isMobile) {
			return;
		}
		this.mobileBackgroundPaused = true;
		this.pauseMobileCardBatchContinuation();
		this.syncBackgroundQueuePause();
	}

	private resumeMobileBackgroundWork(): void {
		if (!Platform.isMobile) return;
		this.mobileBackgroundPaused = false;
		this.resumeDeferredCardFlowRender();
		this.syncBackgroundQueuePause();
	}

	private syncBackgroundQueuePause(): void {
		const hidden = this.presentationHidden || this.resumePresentationAfterRefresh || this.isPresentationHidden();
		this.memoMarkdownRenderer.setPaused(hidden || this.mobileBackgroundPaused, hidden);
		this.cardImageLoadQueue.setPaused(hidden || this.mobileBackgroundPaused);
	}

	private resumeDeferredCardFlowRender(): void {
		if (this.isPresentationHidden() || this.resumePresentationAfterRefresh || this.mobileBackgroundPaused) return;
		const renderRequest = this.cardFlowCoordinator.consumeMobileRenderRequest();
		if (renderRequest !== null) {
			if (renderRequest.forceRebuild) {
				this.forceRebuildCardFlow(renderRequest.changeIntent);
			} else {
				this.renderCardFlow(renderRequest.preserveCardMemoId, renderRequest.changeIntent);
			}
		}
		if (Platform.isMobile) this.resumeMobileCardBatchContinuation();
	}

	private closeComposerKeepingDraft(): void {
		this.composerImages?.cancelAll();
		this.closeTimeBuoyPicker(false);
		if (this.currentLayout === "mobile") {
			this.closeMobileComposerKeepingDraft();
			return;
		}
		this.tagSuggest?.close();
		this.wikiLinkSuggest?.close();
		this.composerOpen = false;
		this.mobileComposerController.resetInactiveState();
		this.syncRootState();
		this.syncComposerMode();
		this.updateSendButtonState();
		this.updateCancelEditButtonState();
	}

	private closeMobileComposerKeepingDraft(): void {
		this.mobileReferenceRequest?.cancel();
		this.composerImages?.cancelAll();
		this.closeTimeBuoyPicker(false);
		this.tagSuggest?.close();
		this.wikiLinkSuggest?.close();
		this.mobileComposerController.closeKeepingDraft();
	}

	private focusComposerInputSoon(): void {
		this.mobileComposerController.focusInputSoon();
	}

	private focusComposerInputNow(shouldResize = true, shouldQueueViewport = true, moveToEnd = false): void {
		if (this.inputEl === null) {
			return;
		}
		const editor = this.inputEl.composer.view;
		const selection = editor.state.selection;
		// 展开移动草稿后在原生聚焦结束时定位末尾；其他聚焦保留已有选区。
		editor.focus();
		if (moveToEnd) {
			editor.dispatch({ selection: { anchor: editor.state.doc.length }, scrollIntoView: true });
		} else if (!editor.state.selection.eq(selection)) {
			editor.dispatch({ selection, scrollIntoView: true });
		}
		if (shouldResize) {
			this.resizeInput();
		}
		if (shouldQueueViewport && this.currentLayout === "mobile") {
			this.mobileComposerController.queueViewportUpdate();
		}
	}

	private handleComposerInputFocus(): void {
		if (!this.mobileComposerController.handleInputFocus()) {
			return;
		}
		this.resizeInput();
	}

	private handleComposerInputBlur(): void {
		this.composerSaveShortcutController.reset();
		this.wikiLinkSuggest?.close();
		if (this.mobileImagePickerFocusGuard.shouldIgnoreBlur(this.currentLayout === "mobile")) {
			return;
		}
		if (!this.mobileComposerController.handleInputBlur()) {
			return;
		}
		this.resizeInput();
	}

	private captureLocalDraft(): LocalComposerDraft {
		const editor = this.inputEl?.composer;
		const selection = editor?.view.state.selection.main;
		return { active: {
			content: this.inputEl?.value ?? this.draftContent,
			referenceText: this.quoteReferenceText, markdownText: this.quoteMarkdownText,
			anchor: selection?.anchor ?? 0, head: selection?.head ?? 0,
			scrollTop: Math.max(0, this.mobileComposerController?.getDraftScroll?.() ?? editor?.view.scrollDOM.scrollTop ?? 0),
			imageLinks: editor?.view.state.field(composerImageLinks) ?? this.draftImageLinks,
		}, editingMemo: this.editingMemo, suspendedCreate: this.suspendedCreate };
	}

	private applyRestoredDraftSelection(): void {
		const snapshot = this.restoredDraftSelection;
		const editor = this.inputEl?.composer;
		if (!snapshot || !editor) return;
		this.restoredDraftSelection = null;
		editor.view.dispatch({ selection: { anchor: snapshot.anchor, head: snapshot.head } });
		editor.view.requestMeasure({ read: () => undefined,
			write: () => { editor.view.scrollDOM.scrollTop = snapshot.scrollTop; } });
	}

	private scheduleLocalDraft(): void {
		if (!this.localDraftStore || this.trashViewClosed || this.localDraftTimer !== null) return;
		this.localDraftTimer = this.containerEl.win.setTimeout(() => { this.localDraftTimer = null; this.flushLocalDraft(); }, 500);
	}

	flushLocalDraft(): void {
		if (!this.localDraftStore || this.trashViewClosed) return;
		if (this.localDraftTimer !== null) this.containerEl.win.clearTimeout(this.localDraftTimer);
		this.localDraftTimer = null;
		// 只读取当前 EditorState，不 blur、不 dispatch，也不强制提交 IME。
		this.localDraftStore.update(this.captureLocalDraft());
	}

	private async validateRestoredDraft(draft: LocalComposerDraft): Promise<void> {
		const run = this.draftValidationRun = (this.draftValidationRun ?? 0) + 1;
		const editor = this.inputEl;
		const context = editor?.composer.capture();
		const memo = draft.editingMemo;
		const isCurrent = () => !this.trashViewClosed && run === this.draftValidationRun && this.inputEl === editor
			&& (!context || context.valid()) && this.editingMemo === memo;
		if (memo?.catalog) {
			const handle = memo.catalog.observationHandle;
			let current = false;
			try {
				const file = this.app.vault.getAbstractFileByPath(handle.sourcePath);
				current = file instanceof TFile && await sha256Bytes(new TextEncoder().encode(await this.app.vault.read(file))) === handle.sourceRevision;
			} catch { current = false; }
			if (!isCurrent()) return;
			if (!current) this.restoredEditNeedsTarget = true;
		}
	}

	private cancelComposerFromEscape(): void {
		if (this.composerOpen) this.closeComposerKeepingDraft();
	}

	private cancelEditing(): void {
		if (this.editingMemo === null || this.isSaving) {
			return;
		}
		if (this.currentLayout === "mobile") this.mobileComposerController.freezeBeforeReplacement?.();
		this.restoreCreateDraft();
		this.updateStatus("", false);
		this.syncUiChrome();
		if (this.currentLayout === "mobile") {
			this.closeMobileComposerKeepingDraft();
		}
	}

	private clearReference(): void {
		if (this.isSaving || this.editingMemo !== null) return;
		this.mobileReferenceRequest?.cancel();
		this.inputEl?.composer.invalidateContext();
		this.quoteReferenceText = null;
		this.quoteMarkdownText = null;
		this.updateStatus("", false);
		this.syncComposerMode();
		this.updateSendButtonState();
		this.focusComposerInputNow();
	}

	private restoreCreateDraft(): void {
		const draft = this.suspendedCreate;
		this.suspendedCreate = null;
		this.clearComposerContext();
		this.quoteReferenceText = draft?.referenceText ?? null;
		this.quoteMarkdownText = draft?.markdownText ?? null;
		this.draftContent = draft?.content ?? "";
		if (this.inputEl !== null) {
			this.inputEl.value = this.draftContent;
			this.inputEl.composer.view.dispatch({ effects: setComposerImageLinks.of(draft?.imageLinks ?? []) });
			if (draft) {
				this.inputEl.setSelectionRange(Math.min(draft.anchor, draft.head), Math.max(draft.anchor, draft.head), draft.anchor > draft.head ? "backward" : "forward");
				this.inputEl.composer.view.scrollDOM.scrollTop = draft.scrollTop;
			}
		}
	}

	private canChangeComposerContext(): boolean {
		if (this.isSaving) return false;
		if (this.editingMemo !== null) { new Notice(t("composer.finishEdit")); return false; }
		if (this.composerIsComposing || this.inputEl?.composer.composing) { new Notice(t("composer.finishComposition")); return false; }
		return !this.trashViewClosed;
	}

	private clearComposerContext(): void {
		this.closeTimeBuoyPicker(false);
		this.editingMemo = null;
		this.restoredEditNeedsTarget = false;
		this.quoteReferenceText = null;
		this.quoteMarkdownText = null;
	}

	private startEditing(memo: MemoRecord): void {
		if (this.restoredEditNeedsTarget && !this.isSaving && !this.trashViewClosed
			&& !this.composerIsComposing && !this.inputEl?.composer.composing) {
			// 只有用户显式选择卡片的编辑动作才能更换目标，草稿文字和历史留在原编辑器。
			this.editingMemo = memo;
			this.restoredEditNeedsTarget = false;
			this.flushLocalDraft();
			this.openComposer(undefined, true);
			this.updateStatus("", false);
			void this.validateRestoredDraft(this.captureLocalDraft()).catch(error => logContinuationFailure("draft", "target-check", error));
			return;
		}
		if (this.editingMemo !== null && this.editingMemo.id === memo.id) { this.openComposer(); return; }
		if (!this.canChangeComposerContext()) return;
		const selection = this.inputEl?.composer.view.state.selection.main;
		this.suspendedCreate = {
			content: this.inputEl?.value ?? this.draftContent,
			imageLinks: this.inputEl?.composer.view.state.field(composerImageLinks) ?? [],
			referenceText: this.quoteReferenceText, markdownText: this.quoteMarkdownText,
			anchor: selection?.anchor ?? 0, head: selection?.head ?? 0,
			scrollTop: this.inputEl?.composer.view.scrollDOM.scrollTop ?? 0,
		};
		this.editingMemo = memo;
		this.quoteReferenceText = null;
		this.quoteMarkdownText = null;
		this.draftContent = memo.contentSnapshot;
		if (this.inputEl !== null) {
			this.inputEl.value = memo.contentSnapshot;
		}
		this.openComposer(undefined, true);
		this.resizeInput();
		this.updateStatus("", false);
		this.syncComposerMode();
		this.updateSendButtonState();
		this.updateCancelEditButtonState();
	}

	private startReferenceMemo(memo: MemoRecord, referenceText: string, open = true): void {
		if (!this.canChangeComposerContext()) return;
		if (open) this.inputEl?.composer.invalidateContext();
		this.editingMemo = null;
		this.quoteReferenceText = referenceText;
		this.quoteMarkdownText = formatMarkdownQuoteDraft(memo.contentSnapshot);
		if (open) {
			this.openComposer();
			const cursor = this.inputEl?.value.length ?? 0;
			this.inputEl?.setSelectionRange(cursor, cursor);
		}
		this.resizeInput();
		this.updateStatus("", false);
		this.syncComposerMode();
		this.updateSendButtonState();
		this.updateCancelEditButtonState();
	}

	private handleComposerBeforeInput(event: InputEvent): void {
		if (event.defaultPrevented || event.isComposing || this.composerIsComposing || this.inputEl?.composer.composing) {
			return;
		}
		const shouldHandleListEnter =
			!event.isComposing &&
			isListEnterInputEvent(event);
		if (shouldHandleListEnter && this.handleListEnterBeforeInput(event)) {
			return;
		}
		if (this.wikiLinkSuggest?.handleBeforeInput(event)) {
			return;
		}
		if (event.inputType !== "insertText" || event.data !== "#") {
			return;
		}
		event.preventDefault();
		this.insertText("#");
		if (this.currentLayout === "mobile") {
			this.openTagSuggestAfterHashInsert();
		}
	}

	private handleComposerKeydown(event: KeyboardEvent): void {
		if (this.handleComposerSaveShortcut(event)) {
			return;
		}
		if (this.currentLayout !== "mobile") {
			if (this.handleListEnterKeydown(event)) {
				return;
			}
		}
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			if (this.timeBuoyPickerState !== null) {
				this.closeTimeBuoyPicker(true);
				return;
			}
			this.cancelComposerFromEscape();
		}
	}

	private handleComposerKeyup(event: KeyboardEvent): void {
		this.composerSaveShortcutController.handleKeyup(event);
	}

	private handleComposerSaveShortcut(event: KeyboardEvent): boolean {
		if (event.isComposing || this.composerIsComposing || this.inputEl?.composer.composing) return false;
		return this.composerSaveShortcutController.handleKeydown(event, {
			inputEl: this.inputEl,
			activeElement: this.containerEl.doc.activeElement,
			isSaving: this.isSaving,
			saveInput: () => {
				void this.saveInput();
			},
		});
	}

	private canRunComposerAction(action: MobileComposerAction, element: HTMLElement | null): boolean {
		if (this.currentLayout !== "mobile") return true;
		if (this.isSaving || !this.inputEl || this.inputEl.disabled || this.inputEl.composer.composing || this.composerIsComposing) return false;
		if (!this.composerOpen || this.mobileComposerController.getPhase() === "closing") return false;
		if (element?.closest(".is-revealing, .is-height-dragging") || element?.hasAttribute("disabled")) return false;
		if (action === "save-input") return this.sendButtonEl !== null && !this.sendButtonEl.disabled;
		if (action === "cancel-edit") return this.editingMemo !== null;
		return this.editingMemo === null && this.quoteReferenceText !== null;
	}

	private runComposerToolAction(action: string | null): boolean {
		if (this.isSaving || !this.inputEl || this.inputEl.disabled) return true;
		if (this.inputEl?.composer.composing || this.composerIsComposing) { new Notice(t("composer.finishComposition")); return true; }
		this.tagSuggest?.close();
		this.wikiLinkSuggest?.close();
		const commands: Record<string, ComposerCommand> = { "insert-task": "task", "insert-bold": "bold", "insert-highlight": "highlight", "insert-link": "link" };
		if (action && commands[action]) { this.applyToolbarCommand(commands[action]); return true; }
		if (action === "insert-tag") {
			this.insertText("#");
			if (this.currentLayout === "mobile") {
				this.openTagSuggestAfterHashInsert();
			} else {
				this.tagSuggest?.openForCurrentTrigger();
			}
			return true;
		}
		if (action === "insert-image") {
			this.mobileComposerController?.interruptHeightGesture?.();
			this.nativeImagePickerController.open();
			return true;
		}
		if (action === "insert-time-buoy") {
			this.toggleTimeBuoyPickerFromButton();
			return true;
		}
		if (action === "insert-list") {
			this.applyToolbarCommand("bullet");
			return true;
		}
		if (action === "insert-numbered-list") {
			this.applyToolbarCommand("ordered");
			return true;
		}
		return false;
	}

	private toggleTimeBuoyPickerFromButton(): void {
		if (this.timeBuoyPickerState?.source === "button") {
			this.closeTimeBuoyPicker(true);
			return;
		}
		const input = this.inputEl;
		if (
			input === null
			|| input.disabled
			|| this.isSaving
			|| !this.settingsService.getSettings().timeBuoyEnabled
		) {
			return;
		}
		if (this.composerIsComposing) {
			new Notice(t("composer.finishComposition"));
			return;
		}
		this.openTimeBuoyPicker("button", null);
	}

	private openTimeBuoyPicker(source: TimeBuoyPickerSource, triggerStart: number | null): void {
		const input = this.inputEl;
		if (input === null || input.disabled || this.isSaving) {
			return;
		}
		this.closeTimeBuoyPicker(false);
		this.tagSuggest?.close();
		this.wikiLinkSuggest?.close();
		this.closeCardMenu();
		this.scopeMenuOpen = false;
		this.desktopSearchOpen = false;
		this.compactSearchOpen = false;
		const today = new Date();
		const browseMonth = this.timeBuoyBrowseMonth ?? today;
		const mobile = this.currentLayout === "mobile";
		const state: OpenTimeBuoyPickerState = {
			context: input.composer.capture(),
			source,
			phase: mobile ? "preparing" : "open",
			selectionEnd: input.selectionEnd,
			triggerStart,
			triggerEnd: triggerStart === null ? null : triggerStart + 1,
			browseYear: browseMonth.getFullYear(),
			browseMonth: browseMonth.getMonth(),
			mobile,
		};
		this.mobileComposerController?.interruptHeightGesture?.();
		this.timeBuoyPickerState = state;
		this.composerEl?.addClass("is-time-buoy-picker-open");
		this.renderTimeBuoyPicker();
		if (mobile) {
			this.timeBuoyPickerKeyboardWaitCancel = this.mobileComposerController.waitForKeyboardDismissal(() => {
				this.timeBuoyPickerKeyboardWaitCancel = null;
				this.revealMobileTimeBuoyPicker(state);
			});
			input.blur();
		}
	}

	private renderTimeBuoyPicker(): void {
		const state = this.timeBuoyPickerState;
		const composer = this.composerEl;
		if (state === null || composer === null) {
			return;
		}
		this.clearTimeBuoyPickerEventListeners();
		this.timeBuoyPickerEl?.remove();
		this.timeBuoyPickerBackdropEl?.remove();
		this.timeBuoyPickerEl = null;
		this.timeBuoyPickerBackdropEl = null;
		const isModal = state.mobile;
		if (isModal && this.timeBuoyPickerBackdropEl === null) {
			const backdropHost = composer.closest<HTMLElement>(".knomo-mobile-composer-stage") ?? composer;
			this.timeBuoyPickerBackdropEl = backdropHost.createDiv({
				cls: "knomo-time-buoy-picker-backdrop",
				attr: { "aria-hidden": "true" },
			});
			this.timeBuoyPickerBackdropEl.toggleClass("is-preparing", state.phase === "preparing");
			this.timeBuoyPickerBackdropEl.toggleClass("is-open", state.phase === "open");
			this.timeBuoyPickerBackdropEl.toggleClass("is-closing", state.phase === "closing");
			this.addTimeBuoyPickerEvent(this.timeBuoyPickerBackdropEl, "click", (event) => {
				event.preventDefault();
				event.stopPropagation();
				this.closeTimeBuoyPicker(true);
			});
		}
		const pickerId = this.timeBuoyButtonEl?.getAttr("aria-controls") ?? this.getA11yId("time-buoy-picker");
		const picker = renderTimeBuoyDatePicker(composer, pickerId, {
			source: state.source,
			mobile: state.mobile,
			browseYear: state.browseYear,
			browseMonth: state.browseMonth,
			today: new Date(),
		});
		this.timeBuoyPickerEl = picker;
		if (state.mobile) {
			picker.toggleClass("is-preparing", state.phase === "preparing");
			picker.toggleClass("is-open", state.phase === "open");
			picker.toggleClass("is-closing", state.phase === "closing");
			picker.setAttr("aria-hidden", state.phase === "open" ? "false" : "true");
		}
		this.timeBuoyButtonEl?.setAttr("aria-expanded", state.phase === "open" ? "true" : "false");
		if (state.source === "at-input" && !state.mobile) {
			const keepTextareaFocused = (event: PointerEvent | MouseEvent): void => {
				const target = event.target as Node | null;
				if (!target?.instanceOf(Element) || target.closest("button") === null) {
					return;
				}
				event.preventDefault();
				event.stopPropagation();
			};
			this.addTimeBuoyPickerEvent(picker, "pointerdown", keepTextareaFocused);
			this.addTimeBuoyPickerEvent(picker, "mousedown", keepTextareaFocused);
		}
		if (!state.mobile) {
			this.positionDesktopTimeBuoyPicker(picker);
		}
		this.addTimeBuoyPickerEvent(picker, "click", (event) => this.handleTimeBuoyPickerClick(event));
		this.addTimeBuoyPickerEvent(picker, "keydown", (event) => this.handleTimeBuoyPickerKeydown(event));
		if (state.source === "button" && !state.mobile) {
			this.focusDefaultTimeBuoyPickerButton(picker);
		}
	}

	private revealMobileTimeBuoyPicker(state: OpenTimeBuoyPickerState): void {
		const picker = this.timeBuoyPickerEl;
		const backdrop = this.timeBuoyPickerBackdropEl;
		if (
			this.timeBuoyPickerState !== state
			|| state.phase !== "preparing"
			|| this.currentLayout !== "mobile"
			|| !this.composerOpen
			|| picker === null
			|| backdrop === null
		) {
			this.closeTimeBuoyPicker(false);
			return;
		}
		state.phase = "open";
		picker.removeClass("is-preparing");
		picker.addClass("is-open");
		picker.setAttr("aria-hidden", "false");
		backdrop.removeClass("is-preparing");
		backdrop.addClass("is-open");
		this.timeBuoyButtonEl?.setAttr("aria-expanded", "true");
		this.clearTimeBuoyPickerFocusFrame();
		this.timeBuoyPickerFocusFrameId = this.containerEl.win.requestAnimationFrame(() => {
			this.timeBuoyPickerFocusFrameId = null;
			if (this.timeBuoyPickerState === state && state.phase === "open") {
				this.focusDefaultTimeBuoyPickerButton(picker);
			}
		});
	}

	private focusDefaultTimeBuoyPickerButton(picker: HTMLElement): void {
		const focusTarget = picker.querySelector<HTMLButtonElement>(".knomo-time-buoy-picker-day.is-today:not(:disabled)")
			?? picker.querySelector<HTMLButtonElement>(".knomo-time-buoy-picker-day:not(:disabled)")
			?? picker.querySelector<HTMLButtonElement>("button:not(:disabled)");
		focusTarget?.focus();
	}

	private positionDesktopTimeBuoyPicker(picker: HTMLElement): void {
		const composer = this.composerEl;
		const state = this.timeBuoyPickerState;
		const input = this.inputEl;
		const anchor = state?.source === "button" ? this.timeBuoyButtonEl : input;
		if (composer === null || input === null || anchor === null) {
			return;
		}
		const composerRect = composer.getBoundingClientRect();
		const anchorRect = state?.source === "at-input"
			? getTextareaCharacterRect(input, state.triggerStart ?? input.selectionStart)
				?? input.getBoundingClientRect()
			: anchor.getBoundingClientRect();
		const pickerRect = picker.getBoundingClientRect();
		const composerLeft = composerRect.left + composer.clientLeft;
		const left = getTimeBuoyPickerLeft(
			composer.clientWidth,
			anchorRect.left - composerLeft,
			pickerRect.width,
		);
		const availableAbove = Math.max(160, anchorRect.top - 12);
		const availableBelow = Math.max(160, this.containerEl.win.innerHeight - anchorRect.bottom - 12);
		const isBelow = availableAbove < pickerRect.height && availableBelow > availableAbove;
		picker.setCssProps({
			"--knomo-time-buoy-picker-left": `${left}px`,
			"--knomo-time-buoy-picker-max-height": `${isBelow ? availableBelow : availableAbove}px`,
			"--knomo-time-buoy-picker-top": `${Math.round(anchorRect.bottom - composerRect.top + 8)}px`,
			"--knomo-time-buoy-picker-bottom": `${Math.round(composerRect.bottom - anchorRect.top + 8)}px`,
		});
		picker.toggleClass("is-below", isBelow);
	}

	private handleTimeBuoyPickerClick(event: MouseEvent): void {
		const target = event.target as Node | null;
		if (!target?.instanceOf(Element)) {
			return;
		}
		const actionEl = target.closest<HTMLElement>("[data-time-buoy-picker-action]");
		const dateEl = target.closest<HTMLElement>("[data-time-buoy-date]");
		if (actionEl === null && dateEl === null) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		const action = actionEl?.getAttr("data-time-buoy-picker-action");
		if (action === "cancel") {
			this.closeTimeBuoyPicker(true);
			return;
		}
		if (action === "previous-month" || action === "next-month") {
			this.changeTimeBuoyPickerMonth(action === "previous-month" ? -1 : 1);
			return;
		}
		const date = dateEl?.getAttr("data-time-buoy-date");
		const state = this.timeBuoyPickerState;
		if (date === null || date === undefined || state === null) {
			return;
		}
		this.submitTimeBuoyDate(date);
	}

	private handleTimeBuoyPickerKeydown(event: KeyboardEvent): void {
		const picker = this.timeBuoyPickerEl;
		const state = this.timeBuoyPickerState;
		if (picker === null || state === null) {
			return;
		}
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			this.closeTimeBuoyPicker(true);
			return;
		}
		if (event.key === "PageUp" || event.key === "PageDown") {
			event.preventDefault();
			this.changeTimeBuoyPickerMonth(event.key === "PageUp" ? -1 : 1);
			return;
		}
		if (event.key === "Tab" && state.mobile) {
			const focusable = Array.from(picker.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
			const activeIndex = focusable.indexOf(this.containerEl.doc.activeElement as HTMLButtonElement);
			const nextIndex = event.shiftKey
				? (activeIndex <= 0 ? focusable.length - 1 : activeIndex - 1)
				: (activeIndex < 0 || activeIndex === focusable.length - 1 ? 0 : activeIndex + 1);
			if (focusable[nextIndex] !== undefined) {
				event.preventDefault();
				focusable[nextIndex].focus();
			}
			return;
		}
		const target = event.target as Node | null;
		if (!target?.instanceOf(HTMLElement) || !target.hasClass("knomo-time-buoy-picker-day")) {
			return;
		}
		const offset = event.key === "ArrowLeft" ? -1
			: event.key === "ArrowRight" ? 1
				: event.key === "ArrowUp" ? -7
					: event.key === "ArrowDown" ? 7
						: 0;
		if (offset === 0) {
			return;
		}
		event.preventDefault();
		const days = Array.from(picker.querySelectorAll<HTMLButtonElement>(".knomo-time-buoy-picker-day"));
		let nextIndex = days.indexOf(target as HTMLButtonElement) + offset;
		while (nextIndex >= 0 && nextIndex < days.length && days[nextIndex].disabled) {
			nextIndex += offset > 0 ? 1 : -1;
		}
		days[nextIndex]?.focus();
	}

	private changeTimeBuoyPickerMonth(offset: number): void {
		const state = this.timeBuoyPickerState;
		if (state === null) {
			return;
		}
		const month = new Date(state.browseYear, state.browseMonth + offset, 1);
		const current = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
		if (month < current) {
			return;
		}
		state.browseYear = month.getFullYear();
		state.browseMonth = month.getMonth();
		this.timeBuoyBrowseMonth = month;
		this.renderTimeBuoyPicker();
		const monthLabel = this.timeBuoyPickerEl?.find(".knomo-time-buoy-picker-month-label");
		this.timeBuoyMonthStatusEl?.setText(monthLabel?.getText() ?? "");
	}

	private submitTimeBuoyDate(targetDate: string): void {
		const state = this.timeBuoyPickerState;
		const input = this.inputEl;
		if (state === null || input === null) {
			return;
		}
		if (!state.context.valid()) { this.closeTimeBuoyPicker(false); new Notice(t("timeBuoy.picker.triggerChanged")); return; }
		if (alreadyHasTimeBuoyDate(input.value, targetDate)) {
			new Notice(t("timeBuoy.duplicate"));
			return;
		}
		const insertion = state.source === "at-input"
			? replaceTimeBuoyTrigger(input.value, state.triggerStart ?? -1, state.triggerEnd ?? -1, targetDate)
			: insertTimeBuoyDateAtSelection(
				input.value,
				state.selectionEnd,
				targetDate,
			);
		if (insertion === null) {
			this.closeTimeBuoyPicker(true);
			new Notice(t("timeBuoy.picker.triggerChanged"));
			return;
		}
		this.suppressTimeBuoyAutoOpen = true;
		try {
			applyComposerEdit(input, insertion.value, insertion.cursor);
		} finally {
			this.suppressTimeBuoyAutoOpen = false;
		}
		this.closeTimeBuoyPicker(true, "input");
	}

	private closeTimeBuoyPicker(
		restoreFocus: boolean,
		focusTarget: TimeBuoyPickerFocusTarget = "default",
	): void {
		const state = this.timeBuoyPickerState;
		if (
			state !== null
			&& state.mobile
			&& state.phase === "open"
			&& restoreFocus
			&& this.currentLayout === "mobile"
			&& this.composerOpen
			&& this.timeBuoyPickerEl !== null
		) {
			this.beginMobileTimeBuoyPickerClose(state, focusTarget);
			return;
		}
		if (state?.phase === "closing" && restoreFocus) {
			return;
		}
		this.finishTimeBuoyPickerClose(state, restoreFocus, focusTarget);
	}

	private beginMobileTimeBuoyPickerClose(
		state: OpenTimeBuoyPickerState,
		focusTarget: TimeBuoyPickerFocusTarget,
	): void {
		const picker = this.timeBuoyPickerEl;
		if (picker === null) {
			this.finishTimeBuoyPickerClose(state, true, focusTarget);
			return;
		}
		this.clearTimeBuoyPickerTransitionTasks();
		state.phase = "closing";
		picker.removeClass("is-open");
		picker.addClass("is-closing");
		picker.setAttr("aria-hidden", "true");
		this.timeBuoyPickerBackdropEl?.removeClass("is-open");
		this.timeBuoyPickerBackdropEl?.addClass("is-closing");
		this.timeBuoyButtonEl?.setAttr("aria-expanded", "false");
		const finish = (): void => this.finishTimeBuoyPickerClose(state, true, focusTarget);
		this.addTimeBuoyPickerEvent(picker, "transitionend", (event) => {
			if (event.target === picker && event.propertyName === "transform") {
				finish();
			}
		});
		this.timeBuoyPickerCloseTimerId = this.containerEl.win.setTimeout(finish, TIME_BUOY_PICKER_CLOSE_FALLBACK_MS);
	}

	private finishTimeBuoyPickerClose(
		state: OpenTimeBuoyPickerState | null,
		restoreFocus: boolean,
		focusTarget: TimeBuoyPickerFocusTarget,
	): void {
		if (this.timeBuoyPickerState !== state) {
			return;
		}
		const source = state?.source ?? null;
		this.clearTimeBuoyPickerTransitionTasks();
		this.clearTimeBuoyPickerEventListeners();
		this.timeBuoyPickerEl?.remove();
		this.timeBuoyPickerBackdropEl?.remove();
		this.timeBuoyPickerEl = null;
		this.timeBuoyPickerBackdropEl = null;
		this.timeBuoyPickerState = null;
		this.timeBuoyMonthStatusEl?.setText("");
		this.composerEl?.removeClass("is-time-buoy-picker-open");
		this.timeBuoyButtonEl?.setAttr("aria-expanded", "false");
		if (!restoreFocus) {
			return;
		}
		if (focusTarget === "input") {
			this.focusComposerInputNow();
		} else if (source === "button" && this.currentLayout !== "mobile") {
			this.timeBuoyButtonEl?.focus();
		} else {
			this.focusComposerInputNow();
		}
	}

	private clearTimeBuoyPickerTransitionTasks(): void {
		this.timeBuoyPickerKeyboardWaitCancel?.();
		this.timeBuoyPickerKeyboardWaitCancel = null;
		this.clearTimeBuoyPickerFocusFrame();
		if (this.timeBuoyPickerCloseTimerId !== null) {
			this.containerEl.win.clearTimeout(this.timeBuoyPickerCloseTimerId);
			this.timeBuoyPickerCloseTimerId = null;
		}
	}

	private clearTimeBuoyPickerFocusFrame(): void {
		if (this.timeBuoyPickerFocusFrameId === null) {
			return;
		}
		this.containerEl.win.cancelAnimationFrame(this.timeBuoyPickerFocusFrameId);
		this.timeBuoyPickerFocusFrameId = null;
	}

	private addTimeBuoyPickerEvent<K extends keyof HTMLElementEventMap>(
		element: HTMLElement,
		type: K,
		listener: (event: HTMLElementEventMap[K]) => void,
	): void {
		element.addEventListener(type, listener as EventListener);
		this.timeBuoyPickerEventCleanups.push(() => element.removeEventListener(type, listener as EventListener));
	}

	private clearTimeBuoyPickerEventListeners(): void {
		for (const cleanup of this.timeBuoyPickerEventCleanups.splice(0)) {
			cleanup();
		}
	}

	private handleTimeBuoyComposerInput(event: Event): boolean {
		if (this.suppressTimeBuoyAutoOpen || this.inputEl === null) {
			return false;
		}
		if (this.timeBuoyPickerState?.source === "at-input") {
			this.closeTimeBuoyPicker(false);
		}
		if (!this.settingsService.getSettings().timeBuoyEnabled || this.isSaving) {
			return false;
		}
		const inputEvent = this.asInputEvent(event);
		if (inputEvent === null) {
			return false;
		}
		const triggerStart = getTimeBuoyTriggerStartForDirectInput(this.inputEl.value, {
			inputType: inputEvent.inputType,
			data: inputEvent.data,
			isComposing: inputEvent.isComposing,
			selectionStart: this.inputEl.selectionStart,
			selectionEnd: this.inputEl.selectionEnd,
		});
		if (triggerStart === null) {
			return false;
		}
		this.openTimeBuoyPicker("at-input", triggerStart);
		return true;
	}

	private handleTimeBuoyCompositionEnd(event: CompositionEvent): void {
		const input = this.inputEl;
		if (input === null || !this.settingsService.getSettings().timeBuoyEnabled || this.isSaving) {
			return;
		}
		const triggerStart = getTimeBuoyTriggerStartAfterComposition(
			input.value,
			input.selectionStart,
			input.selectionEnd,
			event.data,
		);
		if (triggerStart !== null) {
			this.openTimeBuoyPicker("at-input", triggerStart);
		}
	}

	private closeTimeBuoyPickerIfTriggerMoved(): void {
		const state = this.timeBuoyPickerState;
		const input = this.inputEl;
		if (
			state?.source === "at-input"
			&& input !== null
			&& (input.selectionStart !== state.triggerEnd || input.selectionEnd !== state.triggerEnd)
		) {
			this.closeTimeBuoyPicker(false);
		}
	}

	private beginMobileImagePickerFocusGuard(): boolean {
		return this.mobileImagePickerFocusGuard.begin(
			this.currentLayout === "mobile" &&
			this.inputEl !== null &&
			this.inputEl.isConnected &&
			this.containerEl.doc.activeElement === this.inputEl,
		);
	}

	private finishMobileImagePickerFocusGuard(shouldRestoreFocus: boolean): void {
		this.mobileImagePickerFocusGuard.finish(
			shouldRestoreFocus,
			() => this.canRestoreMobileImagePickerFocus(),
			() => this.focusComposerInputNow(true, true),
		);
	}

	private clearMobileImagePickerFocusGuard(): void {
		this.mobileImagePickerFocusGuard.clear();
	}

	private canRestoreMobileImagePickerFocus(): boolean {
		if (this.currentLayout !== "mobile" || !this.composerOpen) {
			return false;
		}
		const input = this.inputEl;
		return input !== null && input.isConnected && !input.disabled;
	}

	private insertText(text: string, shouldFocus = true): void {
		if (this.inputEl === null) {
			return;
		}
		const start = this.inputEl.selectionStart;
		const end = this.inputEl.selectionEnd;
		const insertText = text === "#" ? getHashInsertionText(this.inputEl.value, start) : text;
		const nextValue = `${this.inputEl.value.slice(0, start)}${insertText}${this.inputEl.value.slice(end)}`;
		const nextCursor = start + insertText.length;
		applyComposerEdit(this.inputEl, nextValue, nextCursor);
		if (shouldFocus) {
			try {
				this.inputEl.focus({ preventScroll: true });
			} catch {
				this.inputEl.focus();
			}
		}

	}

	private applyToolbarCommand(command: ComposerCommand): void {
		const input = this.inputEl;
		if (!input) return;
		const selection = input.composer.view.state.selection.main;
		const result = runComposerCommand(input.value, selection.anchor, selection.head, command);
		if (result.type === "unavailable") { new Notice(t("composer.actionUnavailable")); return; }
		if (result.type === "changed") input.composer.apply(result.edit);
		input.focus({ preventScroll: true });
	}

	private handleListEnterBeforeInput(event: InputEvent): boolean {
		const patch = this.getCurrentListEnterPatch();
		if (!patch || !event.cancelable) return false;
		event.preventDefault();
		this.applyComposerPatch(patch);
		return true;
	}

	private handleListEnterKeydown(event: KeyboardEvent): boolean {
		if (event.defaultPrevented || event.key !== "Enter" || event.shiftKey || event.isComposing || this.composerIsComposing) {
			return false;
		}
		const patch = this.getCurrentListEnterPatch();
		if (patch === null) {
			return false;
		}
		event.preventDefault();
		event.stopPropagation();
		this.applyComposerPatch(patch);
		return true;
	}

	private asInputEvent(event: Event): InputEvent | null {
		const win = this.inputEl?.ownerDocument.defaultView ?? null;
		if (win === null || typeof win.InputEvent === "undefined") {
			return null;
		}
		return event instanceof win.InputEvent ? event : null;
	}

	private getCurrentListEnterPatch(): TextReplacement | null {
		if (this.inputEl === null) {
			return null;
		}
		const input = this.inputEl;
		return getListEnterPatch(input.value, input.selectionStart, input.selectionEnd);
	}

	private applyComposerPatch(patch: TextReplacement): void {
		if (this.inputEl === null) {
			return;
		}
		const input = this.inputEl;
		applyComposerEdit(input, patch.value, patch.cursor);
	}

	private openTagSuggestAfterHashInsert(): void {
		if (this.inputEl === null || this.tagSuggest === null) {
			return;
		}
		this.wikiLinkSuggest?.close();
		const win = this.containerEl.win;
		const input = this.inputEl;
		const context = input.composer.capture();
		win.requestAnimationFrame(() => {
			if (this.trashViewClosed || this.isSaving || !this.composerOpen || this.inputEl !== input || !context.valid()) return;
			try {
				this.inputEl?.focus({ preventScroll: true });
			} catch {
				this.inputEl?.focus();
			}
			this.tagSuggest?.openForCurrentTrigger();
		});
	}

	private syncInputState(): void {
		this.scheduleLocalDraft();
		this.updateSendButtonState();
		if (this.currentLayout === "mobile") {
			this.scheduleMobileComposerResize();
			return;
		}
		this.resizeInput();
	}

	private resizeInput(): void {
		if (this.inputEl === null) {
			return;
		}
		const maxHeight = this.currentLayout === "mobile" ? this.getMobileMaxInputHeight() : 480;
		const height = `${maxHeight}px`;
		// 正文变化由 CodeMirror 自行测量，仅高度约束变化时额外请求布局。
		if (this.inputEl.composer.view.scrollDOM.style.maxHeight === height) return;
		this.inputEl.composer.view.scrollDOM.style.maxHeight = height;
		this.inputEl.composer.view.requestMeasure();
	}

	private getMobileMaxInputHeight(): number {
		return this.mobileComposerController.getMaxInputHeight();
	}

	private updateStatus(message: string, isError: boolean): void {
		if (!message && this.mobileReferenceRequest?.message) return;
		if (this.statusEl === null) {
			return;
		}
		if (this.statusEl.textContent !== message) this.statusEl.setText(message);
		this.statusEl.toggleClass("is-error", isError);
	}

	private getPageFeedbackContext(): string {
		return JSON.stringify([this.activeNav, this.activeTagKey, this.scopeFilter, this.viewStateController?.search.result?.key,
			this.randomDayOpen ? this.randomDayController.getSnapshot().selectedDate : null]);
	}

	private scheduleSourceRefreshFeedback(): void {
		if (!this.pageFeedbackEl || this.isDefaultListState()) return;
		const win = this.pageFeedbackEl.win, context = this.getPageFeedbackContext();
		if (this.sourceFeedbackTimer?.context === context) return;
		if (this.sourceFeedbackTimer) this.sourceFeedbackTimer.win.clearTimeout(this.sourceFeedbackTimer.id);
		const id = win.setTimeout(() => {
			this.sourceFeedbackTimer = undefined;
			if (!this.trashViewClosed && this.externallyInvalidatedDailyRevisions?.size && this.getPageFeedbackContext() === context) {
				this.reportViewRefreshFailure(new CatalogDiscoveryInvalidatedError(), "source-validation", true);
			}
		}, 1500);
		this.sourceFeedbackTimer = { win, id, context };
	}

	private syncCatalogStorageRestriction(): boolean {
		const status = this.catalogReadService?.getDefaultFeedWaitStatus?.(this.catalogCoverage ?? DEFAULT_CATALOG_COVERAGE);
		if (status?.catalog !== "degraded") return false;
		this.catalogStatus = { ...this.catalogStatus, ...status };
		return true;
	}

	private reportDailySourceFailure(error: unknown): void {
		this.reportViewRefreshFailure(error, "source-validation");
		this.dailySourceFeedbackRun = this.pageFeedbackRun;
	}

	private clearRecoveredDailySourceFeedback(): void {
		if (this.dailySourceFeedbackRun === undefined || this.dailySourceFeedbackRun !== this.pageFeedbackRun
			|| [...(this.confirmedDailyFileChecks?.values() ?? [])].some(check => check.state !== "checking")) return;
		this.dailySourceFeedbackRun = undefined;
		this.pageRefreshError = null;
		this.syncPageFeedback();
	}

	private syncPageFeedback(): void {
		if (!this.pageFeedbackEl || this.trashViewClosed) return;
		if (this.pageFeedbackContext !== this.getPageFeedbackContext()) this.pageRefreshError = null;
		const text = this.pageFeedbackEl.querySelector("span");
		const flow = this.cardFlowEl;
		const changed = this.pageFeedbackEl.hidden !== !this.pageRefreshError || text?.textContent !== (this.pageRefreshError ?? "");
		const bounds = changed && flow && flow.scrollTop > 1 ? flow.getBoundingClientRect() : null;
		const card = bounds && Array.from(flow!.querySelectorAll<HTMLElement>(".knomo-card")).find(element => {
			const position = element.getBoundingClientRect();
			return position.bottom > bounds.top && position.top < bounds.bottom;
		});
		const top = card ? card.getBoundingClientRect().top : null;
		this.pageFeedbackEl.hidden = !this.pageRefreshError;
		if (text && text.textContent !== (this.pageRefreshError ?? "")) {
			const key = JSON.stringify([this.pageFeedbackContext, this.pageRefreshError]);
			text.setAttribute("aria-live", key === this.pageAnnouncementKey ? "off" : "polite");
			text.textContent = this.pageRefreshError ?? "";
			this.pageAnnouncementKey = key;
		}
		// 提示在滚动容器外；补偿卡片相对整个窗格的位移，也包括移动端留白调整。
		if (card && top !== null && flow) flow.scrollTop += card.getBoundingClientRect().top - top;
	}

	reportViewRefreshFailure(error: unknown, stage = "refresh", sourceChanged = false): void {
		if (this.trashViewClosed) return;
		if (!(error instanceof CatalogDiscoveryInvalidatedError)) logContinuationFailure("view", stage, error, this.confirmedPresentationGeneration);
		this.pageFeedbackContext = this.getPageFeedbackContext();
		this.pageFeedbackRun = (this.pageFeedbackRun ?? 0) + 1;
		const visible = this.activeNav === "trash" ? this.trashMemoController.getSnapshot().trashMemos ?? []
			: this.activeNav === "random" ? this.getFilteredMemos()
			: this.activeNav === "shuffleDay" ? this.shuffleDayController.getSnapshot().memos
				: this.activeNav === "time-buoy" ? (() => { const snapshot = this.timeBuoyViewController.getSnapshot(); return snapshot[snapshot.activeTab]; })()
					: this.getFilteredMemos();
		const hasResults = visible.length > 0;
		this.pageRefreshError = sourceChanged ? t("feedback.sourceChanged") : hasResults ? t("feedback.refreshFailed") : t("feedback.loadFailed");
		this.syncPageFeedback();
	}

	private updateSendButtonState(): void {
		if (this.inputEl === null || this.sendButtonEl === null) {
			return;
		}
		const imagesPending = this.composerImages?.pending ?? false;
		this.imageStatusEl?.toggleAttribute("hidden", !imagesPending);
		this.sendButtonEl.disabled =
			this.isSaving || !!this.mobileReferenceRequest || imagesPending || this.inputEl.disabled || this.inputEl.value.trim().length === 0;
		const label = imagesPending ? t("composer.imagesPending") : this.isSaving ? t("composer.saving") : this.editingMemo !== null ? t("composer.save") : t("composer.send");
		this.sendButtonEl.setAttr("aria-label", label);
		this.sendButtonEl.setAttr("aria-busy", String(this.isSaving || imagesPending || !!this.mobileReferenceRequest && !this.mobileReferenceRequest.message));
		this.sendButtonEl.toggleClass("is-saving", this.isSaving);
		setIcon(this.sendButtonEl, this.isSaving ? "loader-circle" : this.editingMemo !== null ? "check" : "send");
		for (const button of Array.from(this.composerEl?.querySelectorAll<HTMLButtonElement>(".knomo-tool-button, .knomo-reference-clear, .knomo-cancel-edit-button") ?? [])) {
			button.disabled = this.isSaving || (button.classList.contains("knomo-tool-button") && this.inputEl.disabled);
		}
		if (this.timeBuoyButtonEl !== null) {
			this.timeBuoyButtonEl.disabled = this.isSaving || this.inputEl.disabled;
		}
	}

	private updateCancelEditButtonState(): void {
		if (this.cancelEditButtonEl === null) {
			return;
		}
		this.cancelEditButtonEl.toggleAttribute("hidden", this.editingMemo === null);
	}

	private syncSearchInputs(): void {
		const displayedValue = this.viewStateController.search.draft.text;
		if (this.viewStateController.search.draft.composing) return;
		if (this.desktopSearchInputEl !== null && this.desktopSearchInputEl.value !== displayedValue) {
			this.desktopSearchInputEl.value = displayedValue;
			const draft = this.viewStateController.search.draft;
			this.desktopSearchInputEl.setSelectionRange(draft.selectionStart, draft.selectionEnd);
		}
		if (this.compactInlineSearchInputEl !== null && this.compactInlineSearchInputEl.value !== displayedValue) {
			this.compactInlineSearchInputEl.value = displayedValue;
			const draft = this.viewStateController.search.draft;
			this.compactInlineSearchInputEl.setSelectionRange(draft.selectionStart, draft.selectionEnd);
		}
		if (this.compactSearchInputEl !== null && this.compactSearchInputEl.value !== displayedValue) {
			this.compactSearchInputEl.value = displayedValue;
			const draft = this.viewStateController.search.draft;
			this.compactSearchInputEl.setSelectionRange(draft.selectionStart, draft.selectionEnd);
		}
	}

	private getFilteredMemos(): MemoRecord[] {
		if (this.activeNav === "favorites") return this.getVisibleFavorites();
		if (this.activeNav === "trash" || this.activeNav === "record-stats") {
			return [];
		}
		if (this.activeNav === "random") {
			return this.randomDayOpen ? this.randomDayController.getSnapshot().memos : this.randomReunionController.getSnapshot().memos ?? [];
		}
		if (this.activeNav === "shuffleDay") {
			return this.shuffleDayController.getSnapshot().memos;
		}
		const filter = this.viewStateController.search.result?.filter ?? this.buildCatalogActiveQuery(true);
		const normalizedQuery = getCatalogQueryKey(filter);
		const cache = this.filteredMemosCache;
		if (cache?.memos === this.memos && cache.searchQuery === normalizedQuery) return cache.result;
		const matches = this.confirmedDailyMemos?.merge(this.memos, filter) ?? filterCatalogMemos(this.memos, filter);
		const filteredMemos = this.catalogRecentPreview && this.isDefaultListState() ? matches.slice(0, CATALOG_PAGE_SIZE) : matches;
		this.filteredMemosCache = {
			memos: this.memos,
			searchQuery: normalizedQuery,
			result: filteredMemos,
		};
		return filteredMemos;
	}

	private closeCardMenu(): void {
		this.desktopFavoriteSelection = undefined;
		this.mobileMenuController?.close("card");
		const memoId = this.popupState.closeCardMenu();
		if (memoId !== null) {
			this.syncCardMenuState();
			this.blurCardMenuButton(memoId);
		}
	}

	private handleOpenPopupOutsideEvent(event: Event, target: EventTarget | null, suppressFollowingClick: boolean): boolean {
		const result = this.popupState.handleOpenPopupOutsideEvent(event, target, suppressFollowingClick);
		if (!result.handled) {
			return false;
		}
		if (result.closedMemoId !== null) {
			this.mobileMenuController?.close("card");
			this.syncCardMenuState();
			this.blurCardMenuButton(result.closedMemoId);
		}
		if (result.closedScopeMenu) {
			this.mobileMenuController?.close("scope");
			this.syncRootState();
		}
		return true;
	}

	private consumeSuppressedOpenPopupDismissClick(event: Event): boolean {
		return this.popupState.consumeSuppressedOpenPopupDismissClick(event);
	}

	private clearSuppressNextOpenPopupDismissClick(): void {
		this.popupState.clearSuppressNextOpenPopupDismissClick();
	}

	private blurCardMenuButton(memoId: string): void {
		for (const container of [this.cardFlowEl, this.mobileSearchResultsEl, this.relationsPage?.el ?? null]) {
			if (container === null) {
				continue;
			}
			for (const card of container.findAll(".knomo-card")) {
				if (card.getAttr("data-memo-id") !== memoId) {
					continue;
				}
				card.find(".knomo-card-menu")?.blur();
			}
		}
	}

	private syncCardMenuState(): void {
		if (this.desktopFavoriteSelection && this.desktopFavoriteSelection.memo.id !== this.activeMenuMemoId) this.desktopFavoriteSelection = undefined;
		for (const container of [this.cardFlowEl, this.mobileSearchResultsEl, this.relationsPage?.el ?? null]) {
			if (container === null) continue;
			for (const card of container.findAll(".knomo-card")) {
				const isOpen = this.activeMenuMemoId !== null && card.getAttr("data-memo-id") === this.activeMenuMemoId;
				const menu = isOpen || card.classList.contains("is-menu-open") ? card.find(".knomo-card-actions") : null;
				const desktopMenuOpen = isOpen && this.currentLayout !== "mobile" && menu !== null;
				if (!desktopMenuOpen) menu?.remove();
				card.toggleClass("is-menu-open", desktopMenuOpen);
				if (desktopMenuOpen) {
					this.syncOpenCardBeaconAction(card);
					this.positionOpenCardMenu(card);
				}
				card.find(".knomo-card-menu")?.setAttr("aria-expanded", String(this.currentLayout === "mobile" ? isOpen : desktopMenuOpen));
			}
		}
	}

	private syncOpenCardBeaconActions(): void {
		if (this.currentLayout === "mobile" || this.activeMenuMemoId === null) return;
		for (const container of [this.cardFlowEl, this.mobileSearchResultsEl, this.relationsPage?.el ?? null]) {
			for (const card of container?.findAll(".knomo-card.is-menu-open") ?? []) this.syncOpenCardBeaconAction(card);
		}
	}

	private syncOpenCardBeaconAction(card: HTMLElement): void {
		const id = card.getAttr("data-memo-id");
		if (!this.beaconService || !id || id !== this.activeMenuMemoId || card.hasAttribute("inert")) return;
		const memo = this.findMemoById(id, this.getMemoSurface(card));
		if (memo) syncMemoCardBeaconAction(card, memo, this.isCurrentBeacon(memo) ? this.beaconService.getSnapshot().selection : undefined);
	}

	private registerMobileMenuTriggerEvents(): void {
		this.getRenderScope().register(registerMobileFirstTapRecovery(this.containerEl.doc, target => {
			if (this.currentLayout !== "mobile" || this.trashViewClosed
				|| this.app.workspace.getActiveViewOfType(KnomoView) !== this) return null;
			const menuItem = this.mobileMenuController?.getInputTapTarget(target);
			if (menuItem) return menuItem;
			if (target.closest(".modal-container, .menu, .suggestion-container, .suggestion-bg, .knomo-mobile-composer-layer")) return null;
			// addAction 的搜索入口位于宿主标题栏，不属于 rootEl 或 mobile-navbar。
			const search = this.mobileSearchHeaderActionEl;
			let button = search?.contains(target) ? search
				: target.closest<HTMLElement>(".knomo-mobile-create-fab, .knomo-mobile-navbar-sidebar-action, .sidebar-toggle-button");
			if (!button && target.closest(".mobile-navbar")) button = target.closest<HTMLElement>(".clickable-icon, button, .mobile-navbar-action");
			if (!button && this.rootEl?.contains(target)) button = target.closest<HTMLElement>("button[data-action='open-composer'], button[data-action='toggle-sidebar'], button[data-action='toggle-compact-search']");
			if (!button && this.rootEl?.contains(target)) button = target.closest<HTMLElement>("button[data-action='random-day-back'], button[data-action='refresh-random-reunion'], button[data-action='retry-random-day']");
			if (!button && this.rootEl?.contains(target) && canFocusSurface(this.rootEl)) button = target.closest<HTMLElement>(".knomo-referrer-preview, .knomo-relations-back");
			if (!button) {
				const results = this.mobileSearchController?.results;
				const owner = results?.contains(target) ? results : this.rootEl;
				if (owner?.contains(target) && canFocusSurface(owner))
					button = target.closest<HTMLElement>("[data-memo-time-open='daily'], button[data-knomo-fold-control], .knomo-favorite-sort");
			}
			if (!button && this.mobileSearchPageOpen && !this.relationsPage?.isOpen) {
				const closeButton = this.mobileSearchController?.closeButton;
				if (closeButton?.contains(target)) button = closeButton;
			}
			if (!button && (this.relationsPage?.isOpen || (this.activeNav === "record-stats" && !this.mobileSearchPageOpen))
				&& this.mobileRecordStatsBackActionEl?.contains(target)
				&& this.rootEl && canFocusSurface(this.rootEl)) button = this.mobileRecordStatsBackActionEl;
			return button?.closest("[inert], [hidden], [aria-hidden='true'], :disabled, [aria-disabled='true']") ? null : button;
		}));
		this.getRenderScope().register(registerMobileMenuTriggerTap(this.containerEl.doc, target => {
			if (this.currentLayout !== "mobile" || this.trashViewClosed
				|| this.app.workspace.getActiveViewOfType(KnomoView) !== this) return null;
			const title = this.mobileHeaderTitleController.getAnchor();
			if (title?.contains(target) && title.getAttribute("role") === "button") return title;
			const trigger = target.closest<HTMLElement>("button[data-action='toggle-card-menu'], button[data-action='toggle-scope-menu']");
			if (!trigger || trigger.matches(":disabled, [aria-disabled='true']")) return null;
			return this.rootEl?.contains(trigger) || this.mobileSearchResultsEl?.contains(trigger) ? trigger : null;
		}));
	}

	private toggleMobileCardMenu(memoId: string | null, sourceEl?: HTMLElement | null): void {
		if (this.activeMenuMemoId === memoId) { this.closeCardMenu(); return; }
		const surface = sourceEl ? this.getMemoSurface(sourceEl) : this.mobileSearchPageOpen ? "mobile-search" : "card-flow";
		const memo = memoId === null ? null : this.findMemoById(memoId, surface);
		if (!memo || !isMemoCardMenuReady(memo)) return;
		const container = surface === "relations" ? this.relationsPage?.el : surface === "mobile-search" ? this.mobileSearchResultsEl : this.cardFlowEl;
		const card = container?.findAll(".knomo-card").find(item => item.getAttr("data-memo-id") === memo.id);
		const trigger = card?.find(".knomo-card-menu") ?? null;
		if (!trigger?.isConnected) return;
		this.scopeMenuOpen = false;
		this.closeCardMenu();
		this.activeMenuMemoId = memo.id;
		const favorite = this.getMemoFavoriteState(memo);
		const beaconSelection = this.isCurrentBeacon(memo) ? this.beaconService!.getSnapshot().selection : undefined;
		this.mobileMenuController ??= new KnomoMobileMenu();
		this.mobileMenuController.open({
			kind: "card", trigger,
			onReturnToView: isCurrent => this.recoverMobileViewFocus(isCurrent, true),
			build: (menu, select, createTitle) => {
				for (const { action } of getMemoCardActions(memo, surface === "card-flow" && this.activeNav === "random" && !this.randomDayOpen, card?.hasAttribute("data-has-referrers") === true, beaconSelection !== undefined, favorite)) {
					const section = getMemoCardActionSection(action);
					const focus = action === "edit" || action === "reference" || action === "open-daily" || action === "share-image" ? "action" : "view";
					menu.addItem(item => {
						item.setSection(section).setTitle(createTitle(getMemoActionLabel(action), action === "edit" || action === "reference"))
							.setIcon(MEMO_ACTION_ICONS[action]).setWarning(action === "delete")
							.onClick(event => { const focusVisible = isKeyboardActivation(event); select(() => {
								void this.handleMemoAction(action, memo, focusVisible, beaconSelection, favorite?.favoriteId, favorite?.selection);
							}, focus); });
						if (favorite?.disabled && (action === "star" || action === "unstar")) item.setDisabled(true);
					});
				}
				menu.addItem(item => item.setSection("knomo-card-info").setTitle(createTitle(t("card.wordCount", { count: getMemoContentStats(memo).wordCount }))).setIcon(MEMO_WORD_COUNT_ICON).setIsLabel(true));
			},
			onClose: () => {
				if (this.popupState.activeMenuMemoId === memo.id) this.popupState.activeMenuMemoId = null;
				this.syncCardMenuState();
			},
		});
		this.syncRootState();
		this.syncCardMenuState();
	}

	private toggleMobileScopeMenu(): void {
		if (this.scopeMenuOpen) { this.scopeMenuOpen = false; this.syncRootState(); return; }
		const trigger = this.getTitlePopoverAnchor();
		if (!trigger?.isConnected) return;
		this.closeCardMenu();
		this.scopeMenuOpen = true;
		const mode = getCurrentTitleMode(this.getTitleState());
		this.mobileMenuController ??= new KnomoMobileMenu();
		this.mobileMenuController.open({
			kind: "scope", trigger,
			onReturnToView: isCurrent => this.recoverMobileViewFocus(isCurrent, true),
			build: (menu, select, createTitle) => {
				for (const option of TITLE_MODE_OPTIONS) {
					menu.addItem(item => item.setSection(`knomo-scope-${option.group}`).setTitle(createTitle(option.label)).setIcon(option.icon).setChecked(option.mode === mode)
						.onClick(() => select(() => this.setTitleMode(option.mode))));
				}
				if (isNativeMobileChrome(this.containerEl.doc, Platform.isMobile) && this.navigatorBridge?.isNavigatorSidebarUnavailable?.()) {
					menu.addItem(item => item
						.setSection("knomo-scope-fallback")
						.setTitle(createTitle(t("navigator.openInternal")))
						.setIcon("panel-left")
						.onClick(() => select(() => this.toggleSidebar())));
				}
			},
			onClose: () => { this.popupState.scopeMenuOpen = false; this.syncRootState(); },
		});
		this.syncRootState();
	}

	private positionOpenCardMenus(): void {
		if (this.currentLayout === "mobile" || this.activeMenuMemoId === null) return;
		for (const card of this.cardFlowEl?.findAll(".knomo-card.is-menu-open") ?? []) {
			this.positionOpenCardMenu(card);
		}
	}

	private positionOpenCardMenu(card: HTMLElement): void {
		const actions = card.find(".knomo-card-actions");
		const head = card.find(".knomo-card-head");
		if (!actions?.instanceOf(HTMLElement) || !head?.instanceOf(HTMLElement)) {
			return;
		}
		const mobileSearchResults = card.closest(".knomo-mobile-search-results");
		const flowEl = mobileSearchResults?.instanceOf(HTMLElement) ? mobileSearchResults : this.cardFlowEl;
		if (flowEl === null) {
			return;
		}
		card.toggleClass("is-menu-above", positionDesktopMenu(actions, head, flowEl, "end"));
	}

	private prepareDesktopDrawer(): boolean {
		if (this.currentLayout === "mobile") {
			this.closeCardMenu();
			this.scopeMenuOpen = false;
			this.closeTimeBuoyPicker(false);
			return true;
		}
		if (this.currentLayout !== "desktop-narrow") return true;
		if (this.getRootInnerWidth() <= 0) return false;
		this.closeTimeBuoyPicker(false);
		this.scopeMenuOpen = false;
		this.desktopSearchOpen = false;
		this.compactSearchOpen = false;
		this.closeCardMenu();
		this.tagSuggest?.close();
		this.wikiLinkSuggest?.close();
		return true;
	}

	private getRootInnerWidth(): number {
		if (!this.rootEl) return 0;
		const style = this.containerEl.win.getComputedStyle(this.rootEl);
		return Math.max(0, this.rootEl.getBoundingClientRect().width - parseFloat(style.borderLeftWidth || "0") - parseFloat(style.borderRightWidth || "0"));
	}

	private toggleSidebar(): void {
		if (this.isDrawerLayout()) {
			if (!this.mobileDrawerOpen && !this.prepareDesktopDrawer()) return;
			this.mobileDrawerOpen = !this.mobileDrawerOpen;
			if (this.currentLayout === "mobile" && this.mobileDrawerOpen && this.composerOpen) {
				this.closeComposerKeepingDraft();
			}
			if (this.currentLayout === "mobile") this.desktopSidebarStateController.expandWithoutPersisting();
			this.syncRootState();
			if (this.mobileDrawerOpen) {
				void this.ensureSidebarIndexes();
			} else this.clearLoadingIndicators("tags");
			return;
		}
		this.toggleSidebarCollapsed();
	}

	private async ensureSidebarIndexes(): Promise<void> {
		if (this.trashViewClosed) return;
		// 打开动作负责首次绘制，不依赖已就绪索引再次发布通知。
		this.renderStats();
		this.renderTags();
		this.ensureLibraryIndexesRequested();
		// 桌面侧栏在普通首屏常驻，数量保持未知，直到共享回收站状态就绪。
		if (Platform.isMobile) void this.trashMemoController.ensureLoaded();
		try {
			await this.vaultTagIndex.ensureReady();
			this.renderPublishedSidebarTags();
		} catch (error) {
			if (!this.trashViewClosed) logContinuationFailure("view", "sidebar-tag-index", error);
		}
	}

	private scheduleTrashCountRefresh(): void {
		const shouldRefresh = () => !this.trashViewClosed && (this.activeNav === "trash" || Platform.isMobile && this.mobileDrawerOpen);
		if (!shouldRefresh()) return;
		if (this.trashCountRefreshTimer !== null) this.containerEl.win.clearTimeout(this.trashCountRefreshTimer);
		this.trashCountRefreshTimer = this.containerEl.win.setTimeout(() => {
			this.trashCountRefreshTimer = null;
			if (shouldRefresh()) {
				if (this.activeNav === "trash") void this.trashMemoController.loadTrashMemos();
				else void this.trashMemoController.ensureLoaded();
			}
		}, 100);
	}

	private toggleSidebarCollapsed(): void {
		this.desktopSidebarStateController.toggleCollapsed();
		this.syncRootState();
		if (!this.desktopSidebarStateController.getSnapshot().collapsed) void this.ensureSidebarIndexes();
		else this.clearLoadingIndicators("tags");
		void this.persistSidebarPreferences();
	}

	private setSidebarCollapsed(collapsed: boolean): void {
		this.desktopSidebarStateController.setCollapsed(collapsed);
		this.syncRootState();
		if (!collapsed) void this.ensureSidebarIndexes();
		else this.clearLoadingIndicators("tags");
		void this.persistSidebarPreferences();
	}

	private startSidebarResize(event: PointerEvent): void {
		if (this.currentLayout !== "desktop-wide" || this.sidebarResizerEl === null || !this.desktopSidebarStateController.startResize(event.pointerId, event.clientX)) {
			return;
		}
		this.sidebarResizerEl.setPointerCapture(event.pointerId);
		this.rootEl?.toggleClass("is-resizing-sidebar", true);
		event.preventDefault();
	}

	private resizeSidebar(event: PointerEvent): void {
		if (!this.desktopSidebarStateController.resize(event.pointerId, event.clientX)) {
			return;
		}
		this.syncSidebarWidth(this.desktopSidebarStateController.getSnapshot().width);
	}

	private syncSidebarWidth(width: number): void {
		this.rootEl?.setCssProps({ "--knomo-sidebar-width": `${width}px` });
		this.sidebarResizerEl?.setAttr("aria-valuenow", String(width));
	}

	private finishSidebarResize(): void {
		const pointerId = this.desktopSidebarStateController.cancelResize();
		if (pointerId === null) return;
		if (this.sidebarResizerEl?.hasPointerCapture(pointerId)) this.sidebarResizerEl.releasePointerCapture(pointerId);
		this.rootEl?.removeClass("is-resizing-sidebar");
		void this.persistSidebarPreferences();
	}

	private stopSidebarResize(event: PointerEvent): void {
		if (!this.desktopSidebarStateController.stopResize(event.pointerId)) {
			return;
		}
		if (this.sidebarResizerEl?.hasPointerCapture(event.pointerId)) {
			this.sidebarResizerEl.releasePointerCapture(event.pointerId);
		}
		this.rootEl?.toggleClass("is-resizing-sidebar", false);
		this.syncRootState();
		void this.persistSidebarPreferences();
	}

	private setSidebarWidth(width: number, persist: boolean): void {
		this.desktopSidebarStateController.setWidth(width);
		this.syncRootState();
		if (persist) {
			void this.persistSidebarPreferences();
		}
	}

	private isDrawerLayout(): boolean {
		return (
			this.currentLayout === "desktop-narrow" ||
			this.currentLayout === "mobile"
		);
	}

	private async persistSidebarPreferences(): Promise<void> {
		const sidebarState = this.desktopSidebarStateController.getSnapshot();
		await this.settingsService.updateSettings({
			desktopSidebarWidth: sidebarState.width,
			desktopSidebarCollapsed: sidebarState.collapsed,
		});
	}

	private async reloadCurrentCatalogQuery(forceReload = false): Promise<boolean> {
		if (this.activeNav === "favorites") return this.loadFavorites();
		this.cancelFavoriteRequest();
		// 同范围后台重查沿用已接受的全历史范围；真正导航由查询指纹区分。
		if (this.viewStateController.search.result?.key === this.getCatalogQueryFingerprint(true)) forceReload = true;
		const queryFingerprint = this.getCatalogQueryFingerprint(forceReload);
		this.prepareCatalogDesktopQuery(queryFingerprint);
		if (this.memoLoadingPromise !== null && this.memoLoadingFingerprint === queryFingerprint) {
			return this.memoLoadingPromise;
		}
		return this.runMemoLoad(queryFingerprint, () => this.reloadMemos(forceReload, false, true));
	}

	private runMemoLoad(queryFingerprint: string, load: () => Promise<boolean>): Promise<boolean> {
		const loadPromise = load();
		let trackedPromise: Promise<boolean>;
		trackedPromise = loadPromise.finally(() => {
			if (this.memoLoadingPromise === trackedPromise) {
				this.memoLoadingPromise = null;
				this.memoLoadingFingerprint = null;
			}
		});
		this.memoLoadingPromise = trackedPromise;
		this.memoLoadingFingerprint = queryFingerprint;
		return trackedPromise;
	}

	private invalidateRecordStats(): void {
		this.recordStatsCountsController?.clear();
		this.recordStatsPreparationController.invalidate();
		this.recordStatsService.invalidate();
	}

	private onMemoRelationsChanged(): void {
		if (this.trashViewClosed) return;
		this.invalidateRecordStats();
		this.recordStatsViewStateController.clearRendered();
		if (this.activeNav === "record-stats") {
			if (this.isPresentationHidden()) this.pendingViewRefresh ??= false;
			else {
				if (!this.mobileSearchPageOpen && !this.relationsPage?.isOpen) this.renderRecordStatsPage(true);
				this.recordStatsPreparationController.schedulePreparation({
					isPreparedForSource: source => this.recordStatsService.isPreparedForSource(source),
					prepare: () => { if (!this.trashViewClosed && this.activeNav === "record-stats") void this.prepareRecordStats(); },
				});
			}
		}
		if ((this.activeNav !== "record-stats" && this.isReferrerQuery())
			|| (this.mobileSearchPageOpen && this.mobileRecordStatsSearchFilter?.type === "referenced")) {
			this.catalogStatus = { ...this.catalogStatus, relations: { complete: false, failed: false, stale: true } };
			this.catalogDesktopTotalCount = null;
			// 重查期间沿用上次已提交的页面，接纳结果或故障后再同步摘要。
			this.cancelCatalogDesktopCount();
			this.cancelCatalogDesktopQuery();
			this.refreshCatalogActiveQuery();
		}
	}

	private syncRecordStatsSource(): boolean {
		const coverage = this.catalogCoverage !== null && isCompleteCatalogCoverage(this.catalogCoverage)
			? "complete"
			: "incomplete";
		const source = `catalog:${this.catalogRevision}:coverage:${coverage}`;
		if (this.recordStatsPreparationController.setSourceKey(source)) {
			this.recordStatsCountsController?.clear();
			this.recordStatsService.invalidate(
				coverage === "incomplete" || this.recordStatsService.getSnapshot().updating,
			);
			return true;
		}
		return false;
	}

	private stopRecordStatsPreparation(): void {
		this.recordStatsCountsController?.clear();
		if (this.relationStatsRefreshTimer != null) {
			this.containerEl.win.clearTimeout(this.relationStatsRefreshTimer);
			this.relationStatsRefreshTimer = null;
		}
		this.recordStatsPreparationController?.cancelPreparation();
		this.recordStatsService?.cancelPreparation();
	}

	private prepareRecordStats(): Promise<boolean> {
		if (this.isPresentationHidden()) {
			this.pendingViewRefresh ??= false;
			return Promise.resolve(false);
		}
		return this.recordStatsPreparationController.prepare({
			isPreparedForSource: (source) => this.recordStatsService.isPreparedForSource(source),
			runPreparation: (source) => this.runRecordStatsPreparation(source),
			onPreparedForCurrentSource: () => {
				if (this.isRecordStatsPageVisible()) {
					this.recordStatsCountsController?.retryUnavailable();
					this.renderRecordStatsPage(true);
				}
			},
		});
	}

	private isRecordStatsPageVisible(): boolean {
		return !this.trashViewClosed && !this.isPresentationHidden()
			&& this.activeNav === "record-stats" && !this.mobileSearchPageOpen && !this.relationsPage?.isOpen;
	}

	private getRecordStatsCountSource(): string | null {
		if (!this.isRecordStatsPageVisible() || this.catalogCoverage === null || !isCompleteCatalogCoverage(this.catalogCoverage)
			|| !this.getDailyNotesStatus().enabled || hasCatalogReadBlocker(this.catalogStatus, this.catalogCoverage)) return null;
		const snapshot = this.recordStatsService.getSnapshot();
		if (!snapshot.valid || snapshot.updating || snapshot.error !== null) return null;
		return JSON.stringify([this.catalogRevision, catalogCoverageKey(this.catalogCoverage)]);
	}

	private yieldToRecordStatsUi(signal: AbortSignal): Promise<void> {
		if (signal.aborted) return Promise.resolve();
		return new Promise<void>((resolve) => {
			const win = this.containerEl.win;
			let frame: number | null = null;
			let timer: number | null = null;
			const finish = () => {
				if (frame !== null) win.cancelAnimationFrame(frame);
				if (timer !== null) win.clearTimeout(timer);
				signal.removeEventListener("abort", finish);
				resolve();
			};
			// 基础统计先绘制，再准备关系和补充计数。
			if (win.requestAnimationFrame) frame = win.requestAnimationFrame(() => { timer = win.setTimeout(finish, 0); });
			else timer = win.setTimeout(finish, 0);
			signal.addEventListener("abort", finish, { once: true });
		});
	}

	private async runRecordStatsPreparation(source: string): Promise<boolean> {
		if (this.trashViewClosed || this.activeNav !== "record-stats" || this.isPresentationHidden()) return false;
		const canRender = () => this.isRecordStatsPageVisible();
		const showUpdating = (this.catalogCoverage !== null && !isCompleteCatalogCoverage(this.catalogCoverage))
			|| this.recordStatsService.getSnapshot().updating;
		let signal: AbortSignal | undefined;
		const preparation = this.recordStatsService.prepareFromSource(
			source,
			(isCurrent, publishBase, runSignal) => {
				signal = runSignal;
				return this.catalogReadService.buildRecordStats(() => this.yieldToRecordStatsUi(runSignal), isCurrent, {
					publishBase, signal: runSignal, expectedCatalogRevision: this.catalogRevision,
				});
			},
			showUpdating,
			() => { if (canRender()) this.renderRecordStatsPage(true); },
		);
		if (canRender()) {
			this.renderCardFlow();
		}
		const prepared = await preparation;
		if (signal?.aborted) return false;
		const relationRetryKey = JSON.stringify([source, this.catalogRevision, this.catalogReadService?.relations?.revision]);
		if (!prepared && !this.trashViewClosed && !this.isPresentationHidden() && this.activeNav === "record-stats" && !this.recordStatsService.getSnapshot().error
			&& this.relationStatsRefreshTimer === null && this.relationStatsRetryKey !== relationRetryKey) {
			this.relationStatsRetryKey = relationRetryKey;
			this.relationStatsRefreshTimer = this.containerEl.win.setTimeout(() => {
				this.relationStatsRefreshTimer = null;
				if (!this.trashViewClosed && this.activeNav === "record-stats") void this.prepareRecordStats();
			}, 45);
		}
		if (canRender()) {
			this.renderRecordStatsPage(true);
		}
		return prepared;
	}

	private renderCardFlowSentinelIfNeeded(): void {
		this.cardFlowCoordinator.renderSentinelIfNeeded({
			root: this.cardFlowEl,
			Observer: (this.containerEl.win as WindowWithIntersectionObserver).IntersectionObserver,
			onIntersect: (value) => this.renderNextCardBatch(value),
		});
	}

	private renderHistoryLoadMore(): void {
		const previous = this.cardFlowEl?.querySelector(".knomo-history-load-more");
		const pause = this.getAcceptedDefaultHistoryWindow()?.paginationPause;
		if (pause?.label && previous?.getAttribute("data-action") === "load-more" && this.cardFlowCoordinator.remainingCount === 0) {
			previous.setAttribute("aria-disabled", "true");
			return;
		}
		previous?.remove();
		if (this.cardFlowEl === null || this.cardFlowCoordinator.remainingCount > 0) return;
		if (this.catalogRecentPreview && this.isDefaultListState()) {
			if (!hasCatalogReadBlocker(this.catalogStatus, this.catalogCoverage)) {
				this.cardFlowEl.createDiv({ cls: "knomo-history-load-more knomo-list-summary", text: t("list.historyBuilding"), attr: { role: "status" } });
			}
			return;
		}
		if (!this.canLoadOlderMemoPeriods()) return;
		const label = t(pause?.label ?? (this.getMainFavoriteSort() && this.getVisibleFavorites().length === 0 ? "favorite.continueSearching"
			: this.activeNav === "favorites" || this.getPageableTodayTimeBuoys() ? "list.loadMoreUnknown" : "list.loadOlder"));
		this.cardFlowEl.createEl("button", {
			cls: "knomo-load-more knomo-history-load-more",
			text: label,
			attr: {
				type: "button",
				"data-action": "load-more",
				"aria-label": label,
				...(pause ? { "aria-disabled": "true" } : {}),
			},
		});
	}

	private canLoadOlderMemoPeriods(): boolean {
		if (this.activeNav === "favorites") {
			const window = this.getCurrentFavoriteWindow();
			if (!window || this.favoriteRequest || this.favoriteQueryError) return false;
			return !!getFavoriteRefreshContinuation(window.continuation, window.key, this.favoriteService)
				|| (!!window.cursor && this.hasCurrentFavoriteWindow());
		}
		if (this.activeNav === "trash") return this.trashMemoController.hasMore();
		const pause = this.getAcceptedDefaultHistoryWindow()?.paginationPause;
		if (pause) return pause.label !== undefined;
		return (this.hasOrdinaryCatalogPage() || this.getPageableTodayTimeBuoys() !== undefined)
			&& this.activeNav !== "random"
			&& this.activeNav !== "shuffleDay"
			&& this.activeNav !== "time-buoy"
			&& this.activeNav !== "record-stats";
	}

	private hasOrdinaryCatalogPage(): boolean {
		return this.hasCommittedCatalogDesktopQuery && !this.catalogRecentPreview && this.catalogCursor != null
			&& this.viewStateController.search.requestStatus !== "pending";
	}

	private async loadOlderMemoPeriods(): Promise<boolean> {
		if (this.activeNav === "favorites") return this.loadFavorites(true);
		return this.activeNav === "trash"
			? this.trashMemoController.loadNextPage()
			: this.loadNextCatalogPage();
	}

	private async waitForAllMemosLoading(): Promise<void> {
		if (this.memoLoadingPromise !== null) {
			await this.memoLoadingPromise;
		}
	}

	private resetVisibleMemos(): void {
		this.cardFlowCoordinator.clearMobileBatchContinuation(this.containerEl.win);
		this.cardFlowCoordinator.resetBatcher();
	}

	private getCardFlowStateKey(): string {
		const recordStatsState = this.recordStatsViewStateController.getSnapshot();
		const recent = this.getRecentPresentationStateKey();
		return getCardFlowStateKeyValue({
			presentationContextKey: this.cardFolding?.isEnabled() ? JSON.stringify([recent, this.getDisplayedCardFoldScope()]) : recent,
			activeNav: this.activeNav,
			recordStatsSnapshot: this.recordStatsService.getSnapshot(),
			recordStatsView: recordStatsState.view,
			recordStatsSelectedDate: recordStatsState.selectedDate,
			today: new Date(),
			presentation: this.getCurrentCardFlowPresentation(),
		});
	}

	private renderCardFlowIfChanged(previousKey: string): void {
		if (
			this.cardFlowEl !== null
			&& (
				this.cardFlowDeferredForAllMemos
				|| this.cardFlowEl.childElementCount === 0
				|| previousKey !== this.getCardFlowStateKey()
			)
		) {
			this.renderCardFlow();
		} else if (this.cardFlowEl !== null) {
			// 列表正文不变时，分页状态仍可能变化，单独同步底部入口。
			this.renderHistoryLoadMore();
		}
	}

	private getMobileSearchStateKey(): string {
		return this.mobileSearchController.getStateKey();
	}

	private renderMobileSearchResultsIfChanged(previousKey: string): void {
		if (previousKey !== this.getMobileSearchStateKey()) {
			this.renderMobileSearchResults();
		}
	}

	private handleCardFlowScroll(): void {
		this.scheduleDailyReadingCapture();
		this.positionOpenCardMenus();
		if (Platform.isMobile && this.cardFlowEl) this.memoMarkdownRenderer.prioritizeVisible("card-flow", this.cardFlowEl);
		if (this.activeNav === "time-buoy") {
			const cardFlow = this.cardFlowEl;
			if (
				cardFlow !== null
				&& this.timeBuoyLoadMoreObserver === null
				&& (this.timeBuoyRenderedCount < this.timeBuoyRenderItems.length || this.timeBuoyViewController.getSnapshot().nextCursor !== null)
				&& cardFlow.scrollTop + cardFlow.clientHeight >= cardFlow.scrollHeight - 160
			) {
				this.renderNextTimeBuoyBatch(this.renderGeneration);
			}
			return;
		}
		this.cardFlowCoordinator.handleScroll({
			cardFlow: this.cardFlowEl,
			isRecordStatsActive: this.activeNav === "record-stats",
			onRenderNextBatch: (generation) => this.renderNextCardBatch(generation),
			requestHydration: () => {
				void this.loadOlderMemoPeriods();
			},
		});
	}

	private handleTrashRenderRequest(target: TrashMemoRenderTarget): void {
		if (target === "clear-trash-state") {
			const busy = this.trashMemoController.getSnapshot().trashClearBusy;
			for (const button of Array.from(this.cardFlowEl?.querySelectorAll<HTMLButtonElement>('button[data-action="clear-trash"]') ?? [])) {
				button.disabled = busy;
				button.setAttribute("aria-busy", String(busy));
			}
			return;
		}
		if (target === "ui-state") {
			this.renderUiState();
			return;
		}
		if (target === "trash-count-and-scope") {
			this.renderTrashCount();
			this.renderScopeState();
			return;
		}
		this.renderCardFlow();
	}

	private async openMemoCardDailyNote(memoId: string, randomReunionCard: boolean, sourceEl?: HTMLElement | null): Promise<void> {
		const memo = this.findMemoById(memoId, this.getMemoSurface(sourceEl));
		if (memo === null) {
			return;
		}
		this.activeMenuMemoId = null;
		if (this.currentLayout === "mobile" && this.mobileSearchPageOpen && !this.relationsPage?.isOpen) {
			this.closeMobileSearchPage();
		} else {
			this.syncCardMenuState();
		}
		if (randomReunionCard) {
			await this.randomReunionController.openMemo(memoId);
			return;
		}
		try {
			await openMemoDailyNoteDefault(this.app.workspace, memo);
		} catch (error) {
			new Notice(formatServiceError(error, t("error.openDailyFailed")));
		}
	}

	private getMemoSurface(sourceEl?: HTMLElement | null): CardRenderSurface {
		if (sourceEl?.closest(".knomo-relations-page")) return "relations";
		return sourceEl && this.mobileSearchResultsEl?.contains(sourceEl) ? "mobile-search" : "card-flow";
	}

	private findMemoById(memoId: string, surface?: CardRenderSurface): MemoRecord | null {
		const memo = this.findDisplayedMemoById(memoId, surface);
		const path = memo?.catalog?.observationHandle?.sourcePath;
		if (memo && (this.isDailyMemoRevoked(memo)
			|| path && (this.anchorWrites?.isAnchorWritePending(path) || this.confirmedDailyFileChecks?.has(path)))) return null;
		return memo;
	}

	private isDailyMemoRevoked(memo: MemoRecord): boolean {
		const handle = memo.catalog?.observationHandle;
		const source = handle && this.externallyInvalidatedDailyRevisions?.get(handle.sourcePath);
		return !!source && source.revision !== handle.sourceRevision;
	}

	private findDisplayedMemoById(memoId: string, surface?: CardRenderSurface): MemoRecord | null {
		if ((surface === undefined || surface === "card-flow") && this.beaconPlaceholder?.memo.id === memoId) return null;
		if ((surface === undefined || surface === "card-flow") && this.getReadonlyMemoPresentation()?.cards.has(memoId)) return null;
		if (this.randomReunionContinuation?.pendingPaths.size && (surface === undefined || surface === "card-flow")
			&& this.activeNav === "random" && !this.randomDayOpen) {
			const selected = this.randomReunionController.getSnapshot().memos?.find(memo => memo.id === memoId);
			if (selected && this.isRandomReunionMemoPending(selected)) return null;
		}
		if (surface === "relations") return this.relationsPage?.findMemo(memoId) ?? null;
		if (surface === undefined && this.relationsPage?.isOpen) {
			const relationMemo = this.relationsPage.findMemo(memoId); if (relationMemo) return relationMemo;
		}
		if (surface === "mobile-search") {
			return this.mobileSearchController.getDisplayedMemos().find(item => item.id === memoId) ?? null;
		}
		if (this.randomDayOpen) return this.randomDayController.getSnapshot().memos.find(memo => memo.id === memoId) ?? null;
		if (this.activeNav === "favorites") {
			return this.getVisibleFavorites().find(item => item.id === memoId) ?? null;
		}
		return this.memos.find((memo) => memo.id === memoId)
			?? (this.beaconService?.getSnapshot().memo?.id === memoId ? this.beaconService.getSnapshot().memo! : null)
			?? this.getCurrentCatalogTodayTimeBuoys()?.today.find((item) => item.memo.id === memoId)?.memo
			?? this.randomReunionController.getSnapshot().memos?.find((memo) => memo.id === memoId)
			?? this.shuffleDayController.getSnapshot().memos.find((memo) => memo.id === memoId)
			?? this.timeBuoyViewController.getMemos().find((memo) => memo.id === memoId)
			?? this.trashMemoController.getSnapshot().trashMemos?.find((memo) => memo.id === memoId)
			?? (surface === undefined ? this.mobileSearchController?.getDisplayedMemos().find(memo => memo.id === memoId) : null)
			?? null;
	}

	private startDateChangeWatcher(): void {
		this.dateChangeWatcher.start(() => {
			this.handleLocalDateChange();
			this.startDateChangeWatcher();
		});
	}

	private getRecentPresentationStateKey(): string {
		const context = this.getRecentTimeFlowContext();
		return JSON.stringify([this.getCardFlowDecorationLifecycleKey(), [...context.pinnedKeys]]);
	}

	private handleLocalDateChange(): void {
		if (this.trashViewClosed) return;
		this.stopDateChangeWatcher();
		this.startDateChangeWatcher();
		if (this.isPresentationHidden()) return;
		const now = new Date();
		const nextDate = formatTimeBuoyDate(now);
		const favorite = this.getMainFavoriteSort() !== undefined;
		if (this.mobileSearchPageOpen && this.getMobileFavoriteSort()) this.mobileSearchController.refreshFavoriteLocalDate();
		if (favorite && !this.mobileSearchPageOpen) {
			const window = this.getCurrentFavoriteWindow();
			const key = this.favoriteRequest?.key ?? this.favoriteWindow?.key;
			if (key !== undefined && key !== this.getFavoriteWindowKey()) {
				void this.loadFavorites();
			} else if (window && !this.favoriteRequest && this.hasCurrentFavoriteWindow()) {
				const context = createFavoriteTimeContext(now);
				if (window.timeContext?.key !== context.key) window.timeContext = context;
			}
		}
		if (nextDate === this.lastKnownLocalDate) {
			this.renderCardFlow();
			return;
		}
		this.lastKnownLocalDate = nextDate;
		this.filteredMemosCache = null;
		this.renderUiState();
		// 默认流的刷新会继续协调确认展示和重逢，并刷新当前打开的移动搜索。
		if (this.shouldShowTodayTimeBuoys()) {
			void this.refresh();
			return;
		}
		if (this.mobileSearchPageOpen) {
			if (!this.getMobileFavoriteSort()) void this.mobileSearchController.refreshAppliedResults();
		} else if (!favorite && (this.activeNav === "favorites" || this.activeNav === "review" || this.scopeFilter !== "all" || this.searchDateFilter !== null)) {
			void this.reloadCurrentCatalogQuery();
		}
		if (this.activeNav === "time-buoy") {
			void this.timeBuoyViewController.loadInitial();
		} else if (this.settingsService.getSettings().timeBuoyEnabled) {
			void this.timeBuoyViewController.loadTodayOnly();
		}
	}

	private stopDateChangeWatcher(): void {
		this.dateChangeWatcher.stop();
	}

	private handleTaskCheckboxClick(event: MouseEvent): void {
		if (this.consumeSuppressedOpenPopupDismissClick(event)) {
			return;
		}
		if (this.handleOpenPopupOutsideEvent(event, event.target, false)) {
			return;
		}
		const input = this.memoMarkdownRenderer.getTaskCheckboxInput(event.target);
		if (input !== null) {
			event.stopPropagation();
		}
	}

	private handleTaskCheckboxChange(event: Event): void {
		if (!event.isTrusted) {
			return;
		}
		if (this.popupState.suppressNextOpenPopupDismissClick) {
			event.stopPropagation();
			return;
		}
		if (this.handleOpenPopupOutsideEvent(event, event.target, false)) {
			return;
		}
		const input = this.memoMarkdownRenderer.getTaskCheckboxInput(event.target);
		if (input === null) {
			return;
		}
		event.stopPropagation();
		const memo = this.findMemoForTaskCheckbox(input);
		const taskIndex = this.memoMarkdownRenderer.getTaskCheckboxIndex(input);
		if (memo === null || taskIndex === null) {
			return;
		}
		if (isCatalogMemoView(memo)) {
			this.memoMarkdownRenderer.applyTaskCheckboxDomState(input, input.checked ? "x" : " ");
			this.enqueueCatalogTaskToggle(memo, taskIndex, input.checked);
		}
	}

	private queueComposerSaveFinish(
		settled: Promise<MemoSaveResult>,
		previousMemo: MemoRecord | null = null,
		commitGeneration?: number,
	): void {
		const previous = this.composerSaveRefreshQueue ?? Promise.resolve();
		this.composerSaveRefreshQueue = previous
			.catch(() => undefined)
			.then(() => this.finishComposerSave(
				settled,
				previousMemo,
				commitGeneration,
			));
		void this.composerSaveRefreshQueue.catch(() => undefined);
	}

	private async finishComposerSave(
		settled: Promise<MemoSaveResult>,
		previousMemo: MemoRecord | null = null,
		commitGeneration?: number,
	): Promise<void> {
		const isCurrent = () => !this.trashViewClosed && (commitGeneration === undefined || commitGeneration === this.composerCommitGeneration);
		try {
			const result = await settled;
			if (!isCurrent()) return;
			await this.refreshPendingSave(result, previousMemo, isCurrent);
		} catch (error) {
			if (isCurrent()) this.reportViewRefreshFailure(error, "save-settled");
		}
	}

	private enqueueCatalogTaskToggle(memo: MemoRecord, taskIndex: number, checked: boolean): void {
		const previous = this.taskUpdateQueues.get(memo.id) ?? Promise.resolve();
		const queued = previous.catch(() => undefined).then(async () => {
			// 排队期间仍使用用户选中的 occurrence，由写入链校验原 observation。
			await this.handleCatalogTaskToggle(memo, taskIndex, checked);
		});
		const settled = queued.catch(() => undefined).finally(() => {
			if (this.taskUpdateQueues.get(memo.id) === settled) {
				this.taskUpdateQueues.delete(memo.id);
			}
		});
		this.taskUpdateQueues.set(memo.id, settled);
		void settled;
	}

	private async handleCatalogTaskToggle(memo: MemoRecord, taskIndex: number, checked: boolean): Promise<void> {
		let result: MemoSaveResult;
		try {
			result = await this.memoCommandService.toggleTask(await this.resolveCatalogMemo(memo), taskIndex, checked);
		} catch (error) {
			if (this.trashViewClosed) return;
			this.memoMarkdownRenderer.syncTaskCheckboxesForMemo([this.cardFlowEl, this.mobileSearchResultsEl, this.relationsPage?.el ?? null], memo);
			logContinuationFailure("task", "write", error);
			new Notice(t(error instanceof StaleDailyWriteError || error instanceof MarkdownMutationStaleError
				? "task.targetChanged" : error instanceof DailySourceUnavailableError ? "task.sourceUnavailable" : "task.updateFailed"));
			return;
		}
		await this.refreshPendingSave(result, memo, () => !this.trashViewClosed, "task");
	}

	private async refreshPendingSave(result: MemoSaveResult, previousMemo: MemoRecord | null = null, isCurrent = () => !this.trashViewClosed, operation = "save"): Promise<void> {
		if (!result.localRefreshPending || this.trashViewClosed) return;
		const generation = this.confirmedPresentationGeneration ?? 0;
		const context = this.getPageFeedbackContext();
		const valid = () => isCurrent() && !this.trashViewClosed && generation === (this.confirmedPresentationGeneration ?? 0)
			&& context === this.getPageFeedbackContext();
		try { await this.presentationChangeQueue; }
		catch (error) { if (valid()) logContinuationFailure("save", "presentation-queue", error, generation); }
		if (!valid()) return;
		const handle = previousMemo?.catalog?.observationHandle;
		let stage = "state-apply";
		try {
			if (handle) {
				// 成功提交由广播更新；失败回退只清除原版本，迟到结果不能清除较新的展示。
				const cached = this.getCachedMemos();
				const changes = new Map<string, MemoRecord | null>(cached
					.filter(memo => memo.dailyRef.path === handle.sourcePath
						&& memo.catalog?.observationHandle.sourceRevision === handle.sourceRevision)
					.map(memo => [memo.id, null]));
				if (changes.size > 0) this.applyCachedMemoChanges(changes);
			}
			stage = "refresh";
			await this.refresh();
		} catch (error) {
			if (valid()) {
				this.reportViewRefreshFailure(error, stage);
				// 写入链返回不代表活动编辑器已落盘，补刷提示不擅自宣称任务已保存。
				if (operation === "task") new Notice(t("task.refreshIncomplete"));
			}
		}
	}

	private findMemoForTaskCheckbox(input: HTMLInputElement): MemoRecord | null {
		const memoId = input.getAttr("data-knomo-memo-id");
		if (memoId === null) {
			return null;
		}
		return this.findMemoById(memoId, this.getMemoSurface(input));
	}

	private handleMarkdownInternalLinkHover(event: MouseEvent): void {
		const linkInfo = getMarkdownInternalLinkInfo(event.target);
		if (linkInfo === null) {
			return;
		}
		this.app.workspace.trigger("hover-link", {
			event,
			source: KNOMO_VIEW_TYPE,
			hoverParent: this,
			targetEl: linkInfo.element,
			linktext: linkInfo.linktext,
			sourcePath: linkInfo.sourcePath,
		});
	}

	private async handleMarkdownInternalLinkClick(event: MouseEvent): Promise<void> {
		if (this.consumeSuppressedOpenPopupDismissClick(event)) {
			return;
		}
		if (this.handleOpenPopupOutsideEvent(event, event.target, false)) {
			return;
		}
		const linkInfo = getMarkdownInternalLinkInfo(event.target);
		if (linkInfo === null) {
			return;
		}
		event.preventDefault();
		await this.app.workspace.openLinkText(linkInfo.linktext, linkInfo.sourcePath, Keymap.isModEvent(event));
	}

	private handleMarkdownInternalLinkContextMenu(event: MouseEvent): void {
		handleMarkdownInternalLinkContextMenu(event, {
			isDesktop: !Platform.isMobile,
			createMenu: () => new Menu(),
			handleLinkContextMenu: typeof this.app.workspace.handleLinkContextMenu === "function"
				? (menu, linktext, sourcePath, leaf) => this.app.workspace.handleLinkContextMenu(menu, linktext, sourcePath, leaf)
				: undefined,
			beforeShowMenu: () => this.closeOpenPopupsForContextMenu(),
			leaf: this.leaf,
		});
	}

	private closeOpenPopupsForContextMenu(): void {
		if (this.timeBuoyPickerState !== null && !this.timeBuoyPickerState.mobile) {
			this.closeTimeBuoyPicker(false);
		}
		const closed = this.popupState.closeOpenPopups();
		if (closed.closedMemoId !== null) {
			this.desktopFavoriteSelection = undefined;
			this.mobileMenuController?.close("card");
			this.syncCardMenuState();
			this.blurCardMenuButton(closed.closedMemoId);
		}
		if (closed.closedScopeMenu) {
			this.mobileMenuController?.close("scope");
			this.syncRootState();
		}
	}

	private createComposerImageController(input: ComposerInput): ComposerImageController {
		return new ComposerImageController(input.composer, {
			attachments: this.attachmentService,
			getSourcePath: () => this.getImageSourcePath(),
			// 桌面输入框常驻，只有移动端弹层依赖打开状态。
			canInsert: () => !this.trashViewClosed && !this.isSaving
				&& (this.currentLayout !== "mobile" || this.composerOpen) && this.inputEl === input,
			onPendingChanged: () => { if (!this.trashViewClosed && this.inputEl === input) this.updateSendButtonState(); },
			onError: message => { if (!this.trashViewClosed) new Notice(message); },
		});
	}

	private async insertImageFiles(files: FileList | null, context?: ComposerImageCapture): Promise<void> {
		if (!files || !context || !this.composerImages) return;
		await this.composerImages.insert(Array.from(files), context);
	}

	private getImageSourcePath(): string | null {
		if (!this.getDailyNotesStatus().enabled) return null;
		if (this.editingMemo && !isVaultFile(this.app.vault.getAbstractFileByPath(this.editingMemo.dailyRef.path))) return null;
		return this.editingMemo?.dailyRef.path ?? this.getTodayDailyNotePath();
	}

	private getWikiLinkSourcePath(): string {
		return this.getComposerSourcePath() ?? "";
	}

	private getComposerSourcePath(): string | null {
		if (this.editingMemo) return this.editingMemo.dailyRef.path;
		return getPreferredComposerSourcePath({
			todayDailyNotePath: this.getTodayDailyNotePath(),
			activeFile: this.app.workspace.getActiveFile(),
		});
	}

	private getCatalogReadService(): CatalogReadService {
		return this.catalogReadService;
	}

	private async copyText(text: string): Promise<void> {
		await this.containerEl.win.navigator.clipboard.writeText(text);
	}
}

function isCompleteCatalogCoverage(coverage: CatalogCoverage): boolean {
	return coverage.kind === "complete" && coverage.configurationComplete !== false;
}

export function mergeCatalogMemoPages(memos: readonly MemoViewItem[]): MemoViewItem[] {
	return [...new Map(memos.map((memo) => [memo.id, memo])).values()]
		.sort((left, right) => {
			if (!left.catalog || !right.catalog) return right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id);
			// 展示也可能来自未附带索引字段的已解析 Memo；时间归一化仅用于排序，不改写原精度。
			const leftCreatedAt = left.createdAt.length === 16 ? left.createdAt + ":00" : left.createdAt;
			const rightCreatedAt = right.createdAt.length === 16 ? right.createdAt + ":00" : right.createdAt;
			return rightCreatedAt.localeCompare(leftCreatedAt) || right.id.localeCompare(left.id);
		});
}

function isListEnterInputEvent(event: InputEvent): boolean {
	return event.inputType === "insertParagraph" || event.inputType === "insertLineBreak" || (event.inputType === "insertText" && event.data === "\n");
}

function getMarkdownRenderPriority(renderIndex: number): MarkdownRenderPriority {
	return renderIndex < INITIAL_VISIBLE_RENDER_COUNT ? "high" : "normal";
}

function isTimeBuoyTab(value: string | null): value is TimeBuoyTab {
	return value === "today" || value === "upcoming" || value === "past";
}

function isTimeBuoyTabNavigationKey(key: string): boolean {
	return key === "ArrowLeft" || key === "ArrowRight" || key === "Home" || key === "End";
}
