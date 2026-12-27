import { MemoCardImageCache, ReadyCardImageHandoff } from "./KnomoCardImages";
import { areMemoListsUnchanged, canRetainMemoCard, getMemoRenderKey, getMemoRenderRevision, rebindMemoCard } from "./MemoRenderRevision";
import { createMemoRenderPlaceholders, makeReadonlyMemoCard } from "./MemoRenderPlaceholder";
import { clearMemoReadingCompensation, MemoFocusRestore, MemoReadingPosition } from "./MemoReadingContinuity";
import type { MemoViewItem as MemoRecord } from "../types/memoView";
import { t } from "../i18n";
import type { CatalogCoverage, CatalogQueryFilter } from "../types/catalog";
import type { CatalogFeatureCursor, CatalogMemoCountResult, CatalogMemoPage } from "../types/catalogView";
import { CatalogDiscoveryInvalidatedError, isQueryCovered } from "../services/CatalogReadService";
import { MemoRelationsChangedError } from "../services/MemoRelationService";
import { getCatalogQueryKey } from "../services/SearchMatching";
import { CatalogQueryCancelledError, compareCatalogObservations } from "../services/MemoCatalogStore";
import type { FavoriteService } from "../services/FavoriteService";
import type { FavoriteSort } from "../types/favorite";
import { createFavoriteTimeContext, getFavoriteRefreshContinuation, getFavoriteTimePresentation,
	hasReadableFavoritesOutsideWindow, syncFavoriteSortSummary,
	type FavoriteRefreshContinuation, type FavoriteTimeContext, type FavoriteTimePresentation } from "./FavoritePresentation";
import { BeyondTodayDecorations } from "./BeyondTodayPresentation";
import { syncMemoCardFavoriteTime } from "./KnomoCard";
import { SearchSession } from "./SearchSession";
import { logContinuationFailure } from "../utils/continuationDiagnostics";
import { buildSearchSourceScope, getSearchSourceKey, type SearchSourceContext } from "./SearchSourceScope";
import { bindSearchInput } from "./SearchInputBinding";
import {
	getRegularFilterCopy,
	getMobileSearchResultSummary,
	formatMobileSearchEmptyTitle,
	type RecordStatsSearchFilter,
	type SearchDateFilter,
	type ScopeFilter,
} from "./viewFilters";
import { renderBeyondTodayGroup, renderKnomoListSummary, renderKnomoLoadMoreButton, renderKnomoCardFlowHeaders, renderKnomoLoadingPlaceholder } from "./KnomoFeed";
import { DelayedLoadingIndicator } from "./DelayedLoadingIndicator";
import type { CardFlowHeader } from "./KnomoCardFlowPresenter";
import { renderKnomoMobileSearchPage } from "./KnomoMobileSearchPage";
import type { CardFlowChangeIntent } from "./KnomoViewStateKeys";
import { catalogCoverageKey } from "./KnomoViewStateKeys";
import { renderResultCountSummary, syncResultCountSummary, type ResultCountSummary } from "./ResultCountSummary";

type MobileSearchSurface = "mobile-search";
type ScopedSearchContext = { activeNav: "things" | "favorites"; activeTag: string | null; activeTagKey: string | null };

export type MobileSearchPage = Omit<CatalogMemoPage, "items"> & {
	items: MemoRecord[];
};

interface OpenMobileSearchOptions {
	focusInput?: boolean;
	changeIntent?: CardFlowChangeIntent;
}

interface MobileSearchControllerOptions {
	scheduleRenderTask?: (callback: () => void) => number;
	cancelRenderTask?: (id: number) => void;
	prioritizeMarkdown?: (root: HTMLElement, scrollTop: number) => void;
	getResultStatus?: (filter: CatalogQueryFilter, result: { hasMemos: boolean; accepted: boolean; queryFailed?: boolean }) => {
		headers: CardFlowHeader[]; complete: boolean; blocked: boolean; loadingTitle?: string;
	};
	getScopedContext?: () => ScopedSearchContext | undefined;
	getSourceScope?: () => ScopeFilter;
	syncScopedSearch?: (query: string, date: SearchDateFilter | null) => void;
	getCatalogRevision?: () => number;
	getFavoriteQueryState?: () => Pick<FavoriteService, "revision" | "status"> & Partial<Pick<FavoriteService, "identity" | "isCurrent">> | undefined;
	getFavoriteSort?: () => FavoriteSort | undefined;
	openFavoriteSort?: (trigger: HTMLButtonElement) => void;
	confirmFavoriteMemo?: (before: MemoRecord, after: MemoRecord) => MemoRecord | undefined;
	canReadFavorite?: (memo: MemoRecord) => boolean;
	getRelationRevision?: () => number;
	getCoverageKey?: () => string;
	getQueryContextKey?: () => string;
	projectResults?: (memos: readonly MemoRecord[], filter: CatalogQueryFilter) => MemoRecord[];
	hasPendingMembershipChanges?: () => boolean;
	prepareResultsAcceptance?: () => (consume?: boolean) => void;
	onReadingWindowChanged?: () => void;
	matchReadingWindow?: (before: readonly MemoRecord[], after: readonly MemoRecord[]) => ReadonlyMap<string, MemoRecord | null> | undefined;
	onResultsAccepted?: (page: Omit<MobileSearchPage, "items">) => void;
	batchSize: number;
	debounceMs: number;
	getWindow: () => Window;
	getDocument: () => Document;
	isVisible?: () => boolean;
	getRootEl: () => HTMLElement | null;
	isMobileLayout: () => boolean;
	registerDomEvent: <K extends keyof HTMLElementEventMap>(
		target: HTMLElement,
		type: K,
		listener: (event: HTMLElementEventMap[K]) => void,
	) => void;
	createHiddenText: (container: HTMLElement, name: string, text: string) => string;
	filterMemos: (memos: readonly MemoRecord[], filter: CatalogQueryFilter) => MemoRecord[];
	renderMemoCard: (container: HTMLElement, memo: MemoRecord, generation: number, index: number, reusedImagesEl?: HTMLElement | null,
		handoff?: ReadyCardImageHandoff, favoriteTime?: FavoriteTimePresentation) => HTMLElement | void;
	clearMarkdown: (surface?: MobileSearchSurface) => void;
	releaseCard?: (card: HTMLElement) => void;
	retainCard?: (card: HTMLElement, memo: MemoRecord) => void;
	clearImages: (surface: MobileSearchSurface) => void;
	bindImageRoot?: (root: HTMLElement | null) => void;
	setCardFlowPaused: (paused: boolean) => void;
	closeSurroundingChrome: () => void;
	closeCardMenu: () => void;
	syncRootState: () => void;
	onStateChanged?: () => void;
	getCardFlowScrollTop: () => number | null;
	restoreCardFlowScrollTop: (scrollTop: number | null) => void;
	restoreElementScrollTop: (element: HTMLElement | null, scrollTop: number | null, isCurrent?: () => boolean) => void;
	handleMarkdownInternalLinkClick: (event: MouseEvent) => void;
	handleTaskCheckboxClick: (event: MouseEvent) => void;
	handleTaskCheckboxChange: (event: Event) => void;
	loadRemoteResults: (filter: CatalogQueryFilter, cursor: CatalogFeatureCursor | null, signal: AbortSignal) => Promise<MobileSearchPage>;
	countRemoteResults?: (filter: CatalogQueryFilter, signal: AbortSignal) => Promise<CatalogMemoCountResult>;
	restoreRemoteResults?: () => Promise<void>;
}

export class MobileSearchController {
	private readonly imageCache = new MemoCardImageCache();
	private pageEl: HTMLElement | null = null;
	private inputEl: HTMLInputElement | null = null;
	private closeButtonEl: HTMLButtonElement | null = null;
	private resultsEl: HTMLElement | null = null;
	readonly session = new SearchSession();
	private displayedQueryContextKey = "";
	private displayedMemos: MemoRecord[] | null = null;
	private revokedResults: { key: string; memos: Map<string, MemoRecord> } | null = null;
	private displayedCount: number | null = null;
	private summaryPresentation: { key: string; summary: ResultCountSummary } | null = null;
	private pendingQueryKey: string | null = null;
	private get query(): string { return this.session.applied.input; }
	private set query(value: string) { this.session.updateDraft(value); this.session.submit(); }
	private queryError: string | null = null;
	private queryRun = 0;
	private queryController: AbortController | null = null;
	private relationRefreshTimer: number | null = null;
	private relationFailureKey: string | null = null;
	private relationInvalidatedKey: string | null = null;
	private cursor: CatalogFeatureCursor | null = null;
	private acceptedResultsInvalidated = true;
	private countController: AbortController | null = null;
	private get dateFilter(): SearchDateFilter | null { return this.session.applied.shortcut; }
	private set dateFilter(filter: SearchDateFilter | null) {
		this.session.applied.shortcut = filter;
		if (filter !== null || this.session.applied.dateOrigin === "shortcut") {
			this.session.applied.date = null;
			this.session.applied.dateRange = undefined;
			this.session.applied.dateOrigin = filter === null ? null : "shortcut";
		}
	}
	private recordStatsFilter: RecordStatsSearchFilter | null = null;
	private visibleCount: number;
	private open = false;
	private renderGeneration = 0;
	private debounceTimeoutId: number | null = null;
	private favoritePageCount = 0;
	private favoriteContinuation?: FavoriteRefreshContinuation;
	private displayedFavoriteIdentity: FavoriteService["identity"];
	private favoriteTimeContext?: FavoriteTimeContext;

	private renderTaskId: number | null = null;
	private renderedRevisions: string[] = [];
	private targetRevisions: string[] | null = null;
	private renderedViewKey = "";
	private scrollRevision = 0;
	private layoutScrollTop: number | null = null;
	private focusRestore: MemoFocusRestore | null = null;
	private readonlyPresentationKey: string | null = null;
	private acceptedWindow: { key: string; count: number } | null = null;
	private renderRun = 0;
	private renderedStatus: string | null = null;
	private renderedPending = false;
	private readonly loadingIndicator: DelayedLoadingIndicator;
	private pendingScrollTop: number | null = null;
	private pendingFavoriteRevision?: number;
	private renderedCards: Array<{ memo: MemoRecord; card: HTMLElement }> = [];
	private imageHandoff: ReadyCardImageHandoff | undefined;
	private seedPlaceholder: ReturnType<typeof createMemoRenderPlaceholders> | null = null;
	private markdownPriorityTaskId: number | null = null;

	constructor(private readonly options: MobileSearchControllerOptions) {
		this.visibleCount = options.batchSize;
		this.loadingIndicator = new DelayedLoadingIndicator({
			scheduleTask: (callback, delay) => options.getWindow().setTimeout(callback, delay),
			cancelTask: id => options.getWindow().clearTimeout(id),
		});
	}

	get isOpen(): boolean {
		return this.open;
	}

	set isOpen(open: boolean) {
		if (this.open && !open) this.cancelPendingRequest();
		this.open = open;
	}

	get page(): HTMLElement | null {
		return this.pageEl;
	}

	get input(): HTMLInputElement | null {
		return this.inputEl;
	}

	get closeButton(): HTMLButtonElement | null {
		return this.closeButtonEl;
	}

	get results(): HTMLElement | null {
		return this.resultsEl;
	}

	get searchQuery(): string {
		return this.query;
	}

	set searchQuery(query: string) {
		this.query = query;
		if (this.open) void this.refreshAppliedResults();
	}

	get searchDateFilter(): SearchDateFilter | null {
		return this.dateFilter;
	}

	set searchDateFilter(filter: SearchDateFilter | null) {
		this.dateFilter = filter;
	}

	get searchRecordStatsFilter(): RecordStatsSearchFilter | null {
		return this.recordStatsFilter;
	}

	set searchRecordStatsFilter(filter: RecordStatsSearchFilter | null) {
		this.recordStatsFilter = filter;
	}

	get searchVisibleCount(): number {
		return this.visibleCount;
	}

	set searchVisibleCount(count: number) {
		this.visibleCount = count;
	}

	get generation(): number {
		return this.renderGeneration;
	}

	set generation(generation: number) {
		this.renderGeneration = generation;
	}

	incrementGeneration(): void {
		this.renderGeneration += 1;
	}

	openPage(options: OpenMobileSearchOptions = {}): void {
		if (!this.open) { this.relationFailureKey = null; this.relationInvalidatedKey = null; }
		this.options.closeSurroundingChrome();
		this.open = true;
		this.options.setCardFlowPaused(true);
		this.ensurePage();
		this.syncInput();
		this.options.bindImageRoot?.(this.resultsEl);
		if (this.hasSearchConditions()) void this.refreshRemoteResults(true, options.changeIntent ?? "content-change");
		else this.renderResults(options.changeIntent ?? "content-change");
		this.options.syncRootState();
		this.options.onStateChanged?.();
		if (options.focusInput !== false) this.focusInputNow();
	}

	/** 从外部（如右侧筛选面板）同步集合已有搜索条件，保留手写日期与快捷日期解析。 */
	syncFromExternalSession(applied: { input: string; shortcut: SearchDateFilter | null }): void {
		this.clearDebounce();
		this.session.draft.composing = false;
		this.session.updateDraft(applied.input);
		this.session.submit();
		if (applied.shortcut !== null) {
			this.session.applied.date = null;
			this.session.applied.dateRange = undefined;
			this.session.applied.shortcut = applied.shortcut;
			this.session.applied.dateOrigin = "shortcut";
		} else if (this.session.applied.dateOrigin === "shortcut") {
			this.session.applied.shortcut = null;
			this.session.applied.dateOrigin = null;
		}
		this.syncInput();
		this.syncDateButtons();
	}

	/** 从外部（如右侧筛选面板）提交关键词，单次触发查询且默认不自动弹出软键盘。 */
	applyExternalQuery(query: string, options: { openIfClosed?: boolean; focusInput?: boolean } = {}): boolean {
		if (!this.open && options.openIfClosed) {
			this.relationFailureKey = null;
			this.relationInvalidatedKey = null;
			this.options.closeSurroundingChrome();
			this.open = true;
			this.options.setCardFlowPaused(true);
			this.ensurePage();
			this.options.bindImageRoot?.(this.resultsEl);
		}
		if (!this.open) return false;
		this.clearDebounce();
		this.session.draft.composing = false;
		this.session.updateDraft(query);
		if (!this.session.submit()) {
			this.syncControls();
			return false;
		}
		this.invalidateDraft();
		this.syncInput();
		if (this.options.getScopedContext?.()) {
			this.options.syncScopedSearch?.(this.query, this.dateFilter);
		}
		this.visibleCount = this.options.batchSize;
		this.options.syncRootState();
		this.options.onStateChanged?.();
		void this.refreshRemoteResults(true, "view-scope-change");
		if (options.focusInput === true) this.focusInputNow();
		return true;
	}

	/** 从外部（如右侧筛选面板）切换快捷日期，保留并复用 SearchSession 的手写日期替换与二次取消规则。 */
	applyExternalDateShortcut(filter: SearchDateFilter, options: { openIfClosed?: boolean; focusInput?: boolean } = {}): boolean {
		if (!this.open && options.openIfClosed) {
			this.relationFailureKey = null;
			this.relationInvalidatedKey = null;
			this.options.closeSurroundingChrome();
			this.open = true;
			this.options.setCardFlowPaused(true);
			this.ensurePage();
			this.options.bindImageRoot?.(this.resultsEl);
		}
		if (!this.open) return false;
		this.clearDebounce();
		this.session.draft.composing = false;
		if (!this.session.toggleShortcut(filter)) {
			this.syncControls();
			return false;
		}
		if (this.options.getScopedContext?.()) {
			this.options.syncScopedSearch?.(this.query, this.dateFilter);
		}
		this.invalidateDraft();
		this.syncInput();
		this.visibleCount = this.options.batchSize;
		this.options.syncRootState();
		this.options.onStateChanged?.();
		void this.refreshRemoteResults(true, "view-scope-change");
		if (options.focusInput === true) this.focusInputNow();
		return true;
	}

	/** 仅清除移动搜索页内额外输入的关键词和日期，保留统计钻取等来源上下文。 */
	clearAdditionalFilters(): boolean {
		if (!this.open) return false;
		const preservedRecordStats = this.recordStatsFilter;
		this.cancelPendingRequest();
		this.clearDebounce();
		this.session.draft.composing = false;
		this.session.reset();
		this.recordStatsFilter = preservedRecordStats;
		this.queryError = null;
		if (this.inputEl !== null) {
			this.inputEl.value = "";
		}
		this.syncDateButtons();
		if (this.options.getScopedContext?.()) {
			this.options.syncScopedSearch?.("", null);
		}
		this.visibleCount = this.options.batchSize;
		this.options.syncRootState();
		this.options.onStateChanged?.();
		if (this.hasSearchConditions()) {
			void this.refreshRemoteResults(true, "view-scope-change");
		} else {
			this.renderResults("view-scope-change");
		}
		return true;
	}

	/** 集合内（勾事记/拾星集）清除筛选并关闭移动搜索页：先保留图片缓存、彻底清空旧展示与错误态，再沿用 closePage 恢复主列表与滚动位置。 */
	clearScopedSearchAndClosePage(): void {
		if (!this.open) {
			this.resetState();
			return;
		}
		if (this.resultsEl) this.imageCache.capture(this.resultsEl, this.resultsEl);
		this.resetState(true);
		this.closePage();
	}

	/** 切换到新导航/内容范围时退出移动搜索页，不触发旧列表异步恢复。 */
	dismissForNavigation(): void {
		if (!this.open) {
			this.resetState();
			return;
		}
		this.open = false;
		this.options.closeCardMenu();
		this.resetState();
		this.options.bindImageRoot?.(null);
		this.options.setCardFlowPaused(false);
		this.setPageActive(false);
		this.options.getDocument().body.toggleClass("knomo-mobile-search-active", false);
		this.options.onStateChanged?.();
	}

	ensurePage(): void {
		const root = this.options.getRootEl();
		if (root === null) {
			return;
		}
		if (this.pageEl !== null && this.pageEl.isConnected) {
			return;
		}
		const page = renderKnomoMobileSearchPage(root, {
			createHiddenText: this.options.createHiddenText,
		});
		this.pageEl = page.pageEl;
		this.inputEl = page.inputEl;
		this.closeButtonEl = page.closeButtonEl;
		this.resultsEl = page.resultsEl;
		this.options.bindImageRoot?.(this.resultsEl);
		bindSearchInput({
			input: this.inputEl, session: this.session,
			registerDomEvent: this.options.registerDomEvent,
			onDraftChanged: () => this.invalidateDraft(),
			onQueue: () => this.queueQuery(this.session.draft.text),
			onClose: () => this.closePage(),
		});
		this.options.registerDomEvent(this.resultsEl, "click", (event) => {
			if ((event.target as Element | null)?.closest?.("[data-search-date-action]")) {
				if (!this.canApplySearchDateAction()) return;
				this.readInputDraft();
				if (this.session.searchDateAsText()) {
					this.invalidateDraft();
					this.submitDraft();
					this.focusInputNow();
				}
				return;
			}
			this.options.handleMarkdownInternalLinkClick(event);
		});
		this.options.registerDomEvent(this.resultsEl, "click", (event) => {
			this.options.handleTaskCheckboxClick(event);
		});
		this.options.registerDomEvent(this.resultsEl, "change", (event) => {
			this.options.handleTaskCheckboxChange(event);
		});
		const onScrollIntent = () => {
			if (this.resultsEl) clearMemoReadingCompensation(this.resultsEl);
			this.scrollRevision++;
			this.pendingScrollTop = null;
			this.queueMarkdownPriority();
		};
		this.options.registerDomEvent(this.resultsEl, "touchstart", onScrollIntent);
		this.options.registerDomEvent(this.resultsEl, "wheel", onScrollIntent);
		this.options.registerDomEvent(this.resultsEl, "pointerdown", onScrollIntent);
		this.options.registerDomEvent(this.resultsEl, "keydown", event => {
			if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) onScrollIntent();
		});
		this.options.registerDomEvent(this.resultsEl, "scroll", () => {
			if (this.layoutScrollTop !== null && this.resultsEl && Math.abs(this.resultsEl.scrollTop - this.layoutScrollTop) > 0.5) onScrollIntent();
			this.layoutScrollTop = this.resultsEl?.scrollTop ?? null;
			this.queueMarkdownPriority();
			this.options.onReadingWindowChanged?.();
		});
	}

	syncPage(): void {
		const shouldOpen = this.options.isMobileLayout() && this.open;
		this.options.getDocument().body.toggleClass("knomo-mobile-search-active", shouldOpen);
		if (!this.options.isMobileLayout()) {
			if (!this.open) { this.setPageActive(false); return; }
			this.cancelPendingRequest();
			this.clearDebounce();
			this.session.draft.composing = false;
			this.cancelRender();
			this.clearImageCache();
			this.open = false;
			this.options.bindImageRoot?.(null);
			this.recordStatsFilter = null;
			this.options.clearImages("mobile-search");
			this.options.setCardFlowPaused(false);
			this.options.getRootEl()?.toggleClass("is-mobile-search-open", false);
			this.setPageActive(false);
			return;
		}
		if (!this.open) {
			this.setPageActive(false);
			return;
		}
		this.ensurePage();
		this.setPageActive(true);
	}

	closePage(): void {
		if (!this.open) return;
		this.acceptedWindow = null;
		const composing = this.session.draft.composing;
		this.session.draft.composing = false;
		if (this.resultsEl) this.imageCache.capture(this.resultsEl, this.resultsEl);
		const scrollTop = this.options.getCardFlowScrollTop();
		this.open = false;
		this.options.closeCardMenu();
		if (this.options.getScopedContext?.()) {
			this.cancelPendingRequest();
			this.cancelRender();
			this.clearDebounce();
			this.session.close();
			if (!composing) this.flushQuery();
			this.options.syncScopedSearch?.(this.query, this.dateFilter);
		} else {
			this.resetState(true);
		}
		this.options.bindImageRoot?.(null);
		this.options.setCardFlowPaused(false);
		this.options.syncRootState();
		this.options.onStateChanged?.();
		this.options.restoreCardFlowScrollTop(scrollTop);
		void this.options.restoreRemoteResults?.();
	}

	clearImageCache(): void {
		this.imageCache.clear();
	}

	invalidateImagePaths(paths: readonly string[]): void {
		this.imageCache.invalidateResourcePaths(paths);
		this.imageHandoff?.invalidate(paths);
	}

	private cancelRender(): void {
		this.focusRestore?.dispose(); this.focusRestore = null;
		this.renderRun++;
		if (this.renderTaskId !== null) this.options.cancelRenderTask?.(this.renderTaskId);
		this.renderTaskId = null;
		this.renderedRevisions = [];
		this.targetRevisions = null;
		this.pendingScrollTop = null;
		this.renderedCards = [];
		this.imageHandoff = undefined;
		this.seedPlaceholder = null;
		if (this.markdownPriorityTaskId !== null) this.options.cancelRenderTask?.(this.markdownPriorityTaskId);
		this.markdownPriorityTaskId = null;
	}

	private prioritizeMarkdown(): void {
		if (this.open && this.resultsEl) {
			this.options.prioritizeMarkdown?.(this.resultsEl, this.pendingScrollTop ?? this.resultsEl.scrollTop);
		}
	}

	private queueMarkdownPriority(): void {
		if (!this.options.prioritizeMarkdown || this.markdownPriorityTaskId !== null) return;
		if (!this.options.scheduleRenderTask) { this.prioritizeMarkdown(); return; }
		const run = this.renderRun;
		this.markdownPriorityTaskId = this.options.scheduleRenderTask(() => {
			if (run !== this.renderRun) return;
			this.markdownPriorityTaskId = null;
			this.prioritizeMarkdown();
		});
	}

	removePage(): void {
		this.cancelPendingRequest();
		this.session.draft.composing = false;
		this.cancelRender();
		this.clearImageCache();
		this.options.bindImageRoot?.(null);
		this.clearDebounce();
		this.session.close();
		this.open = false;
		this.revokedResults = null;
		this.pageEl?.detach();
		this.pageEl = null;
		this.inputEl = null;
		this.closeButtonEl = null;
		this.resultsEl = null;
	}

	focusInputNow(): void {
		const input = this.inputEl;
		if (input === null || !input.isConnected) {
			return;
		}
		try {
			input.focus({ preventScroll: true });
		} catch {
			input.focus();
		}
	}

	queueQuery(query: string): void {
		if (this.session.updateDraft(query)) this.invalidateDraft();
		this.clearDebounce();
		if (!this.open || !this.session.canRewrite) return;
		this.debounceTimeoutId = this.options.getWindow().setTimeout(() => {
			this.debounceTimeoutId = null;
			this.submitDraft();
		}, this.options.debounceMs);
	}

	private invalidateDraft(): void {
		// 草稿变化只取消在途读取，已接受结果的分页有效性保持不变。
		this.cancelPendingRequest(true);
		this.clearDebounce();
		this.cancelRender();
		if (this.session.requestStatus === "pending") this.session.requestStatus = "idle";
		this.syncControls();
	}

	private submitDraft(): void {
		this.clearDebounce();
		if (!this.open || !this.session.submit()) { this.syncControls(); return; }
		this.syncInput();
		if (this.options.getScopedContext?.()) this.options.syncScopedSearch?.(this.query, this.dateFilter);
		if (this.getDisplayedRequestKey() !== this.getViewStateKey()) this.visibleCount = this.options.batchSize;
		void this.refreshRemoteResults(true, "view-scope-change", true);
	}

	private syncInput(): void {
		if (!this.inputEl || this.session.draft.composing || this.inputEl.value === this.session.draft.text) return;
		this.inputEl.value = this.session.draft.text;
		this.inputEl.setSelectionRange?.(this.session.draft.selectionStart, this.session.draft.selectionEnd);
	}

	private syncControls(): void {
		this.syncDateButtons();
		if (!this.session.canApplyDateAction()) {
			this.resultsEl?.querySelectorAll<HTMLButtonElement>("[data-search-date-action]").forEach(button => { button.disabled = true; });
		}
	}

	private getSearchSourceContext(): SearchSourceContext {
		const context = this.options.getScopedContext?.();
		const stats = this.recordStatsFilter;
		return {
			activeNav: context?.activeNav ?? (stats?.type === "things" || stats?.type === "favorites" ? stats.type : "all"),
			scopeFilter: this.options.getSourceScope?.() ?? "all",
			activeTag: context?.activeTag ?? null, activeTagKey: context?.activeTagKey ?? null,
			recordStatsSearchFilter: stats,
		};
	}

	getAppliedFilter(): CatalogQueryFilter {
		const today = new Date();
		return this.session.getFilter(buildSearchSourceScope(this.getSearchSourceContext(), today), today);
	}

	getDisplayedFilter(): CatalogQueryFilter { return this.session.result?.filter ?? this.getAppliedFilter(); }

	clearDebounce(): void {
		if (this.debounceTimeoutId === null) {
			return;
		}
		this.options.getWindow().clearTimeout(this.debounceTimeoutId);
		this.debounceTimeoutId = null;
	}

	setDateFilter(filter: SearchDateFilter): void {
		this.clearDebounce();
		this.readInputDraft();
		if (!this.session.toggleShortcut(filter)) { this.syncControls(); return; }
		if (this.options.getScopedContext?.()) this.options.syncScopedSearch?.(this.query, this.dateFilter);
		this.invalidateDraft();
		this.syncInput();
		this.visibleCount = this.options.batchSize;
		void this.refreshRemoteResults(true, "view-scope-change");
	}

	resetState(preserveImages = false): void {
		this.cancelPendingRequest();
		this.session.draft.composing = false;
		this.cancelRender();
		this.queryError = null;
		if (!preserveImages) this.clearImageCache();
		this.clearDebounce();
		this.session.reset();
		this.displayedQueryContextKey = "";
		this.displayedMemos = null;
		this.displayedFavoriteIdentity = undefined;
		this.favoriteTimeContext = undefined;
		this.favoritePageCount = 0;
		this.revokedResults = null;
		this.acceptedWindow = null;
		this.displayedCount = null;
		this.summaryPresentation = null;
		this.pendingQueryKey = null;
		this.recordStatsFilter = null;
		this.visibleCount = this.options.batchSize;
		this.incrementGeneration();
		this.options.clearMarkdown("mobile-search");
		this.options.clearImages("mobile-search");
		if (this.inputEl !== null) {
			this.inputEl.value = "";
		}
		this.resultsEl?.empty();
		this.syncDateButtons();
		this.options.onStateChanged?.();
	}

	flushQuery(): void {
		this.clearDebounce();
		this.readInputDraft();
		this.session.submit();
	}

	private readInputDraft(): void {
		const input = this.inputEl;
		if (input) this.session.updateDraft(input.value, input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length);
	}

	loadMore(): void {
		if (this.session.requestStatus === "pending" || this.getDisplayedRequestKey() !== this.getRequestKey(this.getAppliedFilter())) return;
		if (this.acceptedResultsInvalidated
			|| !this.hasCurrentFavoriteResults()
			|| (this.options.getCatalogRevision?.() ?? this.session.result?.catalogRevision) !== this.session.result?.catalogRevision
			|| (this.options.getCoverageKey?.() ?? this.session.result?.coverageKey) !== this.session.result?.coverageKey) {
			void this.refreshAppliedResults();
			return;
		}
		const matchedCount = this.getMatchedMemos().length;
		if (this.cursor?.favorites) this.visibleCount = Math.min(this.visibleCount, matchedCount);
		this.visibleCount += this.options.batchSize;
		if (this.visibleCount >= matchedCount && this.cursor !== null) {
			void this.refreshRemoteResults(false);
			return;
		}
		this.renderResults("content-change", true);
	}

	private async refreshRemoteResults(reset: boolean, changeIntent: CardFlowChangeIntent = "content-change", deduplicate = false, retries = 2): Promise<void> {
		if (!this.open || this.options.isVisible?.() === false) return;
		if (!this.hasSearchConditions()) {
			this.cancelPendingRequest();
			this.displayedMemos = null;
			this.revokedResults = null;
			this.acceptedWindow = null;
			this.displayedCount = null;
			this.summaryPresentation = null;
			this.displayedQueryContextKey = "";
			this.session.result = null;
			this.session.requestStatus = "idle";
			this.pendingQueryKey = null;
			this.queryError = null;
			this.renderResults(changeIntent);
			return;
		}
		const queryContextKey = this.getQueryContextKey();
		const source = this.getSearchSourceContext(), today = new Date();
		const sourceFilter = buildSearchSourceScope(source, today);
		const filter = this.session.getFilter(sourceFilter, today);
		const key = this.getRequestKey(filter);
		const favorites = this.options.getFavoriteQueryState?.();
		favorites?.isCurrent?.();
		const favoriteRevision = favorites?.revision, favoriteStatus = favorites?.status, favoriteIdentity = favorites?.identity;
		const favoriteCurrent = () => {
			const current = this.options.getFavoriteQueryState?.();
			return current?.isCurrent?.() !== false && favoriteIdentity === current?.identity && favoriteRevision === current?.revision;
		};
		if (reset && changeIntent === "content-change" && favorites && this.pendingQueryKey === key
			&& this.pendingFavoriteRevision === favoriteRevision) return;
		const revision = this.options.getCatalogRevision?.() ?? 0;
		const coverageKey = this.options.getCoverageKey?.() ?? "";
		const accepted = this.session.result;
		if (deduplicate && this.session.requestStatus === "ready" && !this.acceptedResultsInvalidated
			&& this.getDisplayedRequestKey() === key && accepted?.catalogRevision === revision && accepted.coverageKey === coverageKey
			&& this.isAcceptedSourceCurrent()
			&& (this.displayedCount !== null || !this.options.countRemoteResults || !!favorites)) {
			this.displayedQueryContextKey = queryContextKey;
			this.session.commitResult(filter, revision, coverageKey, {
				source, sourceFilter, today, favoriteRevision, relationRevision: accepted.relationRevision,
			});
			this.summaryPresentation = null;
			this.syncControls();
			this.renderResults("content-change", false, true);
			return;
		}
		const sameScope = this.getDisplayedRequestKey() === key && this.displayedFavoriteIdentity === favoriteIdentity;
		if (!sameScope || changeIntent === "view-scope-change") {
			this.favoriteContinuation = undefined;
			this.acceptedWindow = null;
			this.revokedResults = null;
			if (favorites && !sameScope) {
				this.invalidateAcceptedResults();
				this.displayedMemos = null;
				this.displayedCount = null;
				this.summaryPresentation = null;
			}
		}
		if (favorites && favoriteStatus !== "ready") {
			this.cancelPendingRequest();
			this.displayedCount = null;
			this.summaryPresentation = null;
			this.queryError = null;
			this.renderResults(sameScope ? "content-change" : "view-scope-change", false, sameScope);
			return;
		}
		if (this.acceptedResultsInvalidated || !sameScope) reset = true;
		const continuation = reset ? getFavoriteRefreshContinuation(this.favoriteContinuation, key, favorites) : undefined;
		const windowSize = reset && sameScope ? Math.max(Math.min(this.visibleCount, this.displayedMemos?.length ?? 0),
			this.acceptedWindow?.key === key ? this.acceptedWindow.count : 0) : 0;
		this.abortQuery(false);
		if (reset && this.renderTaskId !== null) {
			this.options.cancelRenderTask?.(this.renderTaskId);
			this.renderTaskId = null;
			this.renderRun++;
			// 分帧协调可能仍留有旧卡片，已渲染前缀不足以证明结果已收尾。
			this.targetRevisions = null;
			this.imageHandoff = undefined;
		}
		// 刷新被取消时仍可沿用旧快照，接纳新页时再替换 cursor。
		if (reset) this.cancelCount();
		const controller = new AbortController();
		this.queryController = controller;
		const run = ++this.queryRun, version = this.session.version;
		this.pendingQueryKey = key;
		this.pendingFavoriteRevision = reset ? favoriteRevision : undefined;
		this.session.beginRequest();
		this.queryError = null;
		this.syncControls();
		this.options.onStateChanged?.();
		if (this.displayedMemos === null) this.renderResults();
		try {
			const acceptResults = this.options.prepareResultsAcceptance?.();
			let page = await this.options.loadRemoteResults(filter, reset ? continuation?.cursor ?? null : this.cursor, controller.signal);
			controller.signal.throwIfAborted();
			if (!this.open || run !== this.queryRun || version !== this.session.version) return;
			if (!favoriteCurrent() || key !== this.getRequestKey(this.getAppliedFilter())) throw new CatalogQueryCancelledError();
			const pageCoverageKey = catalogCoverageKey(page.coverage);
			const currentCoverageKey = this.options.getCoverageKey?.() ?? coverageKey;
			const currentRevision = this.options.getCatalogRevision?.() ?? revision;
			if (page.invalidated || (coverageKey !== currentCoverageKey && pageCoverageKey !== currentCoverageKey)
				|| (revision !== currentRevision && page.catalogRevision !== currentRevision)
				|| (!reset && (this.acceptedResultsInvalidated || page.catalogRevision !== this.session.result?.catalogRevision
					|| pageCoverageKey !== this.session.result.coverageKey))) {
				this.cancelCount(); this.invalidateAcceptedResults();
				if (favorites || filter.hasReferrers) throw new CatalogDiscoveryInvalidatedError();
				throw new Error(t("search.statusChanged"));
			}
			if (page.readState === "storage_unavailable" && page.favoriteProgress?.persisted !== 0) throw new Error(t("empty.cardFlowFailed"));
			const staged = new Map([...(continuation?.memos ?? []), ...page.items].map(memo => [getMemoRenderKey(memo), memo]));
			const pageRevision = page.catalogRevision;
			const relationsVersion = page.relationsVersion ?? page.nextCursor?.relationsVersion ?? this.options.getRelationRevision?.();
			if (filter.hasReferrers && this.options.getRelationRevision && this.options.getRelationRevision() !== relationsVersion)
				throw new CatalogDiscoveryInvalidatedError();
			const seenCursors = new Set<string>();
			const pageBudget = continuation ? 1 : page.favoriteProgress ? Math.max(1, this.favoritePageCount) : Infinity;
			let pages = 1;
			while (staged.size < windowSize && pages < pageBudget && page.nextCursor !== null && page.status.relations?.complete !== false) {
				const cursor = page.nextCursor;
				const favorite = cursor.favorites;
				// 工作文件身份包含宿主 TFile，只比较页位置，避免序列化 Vault 对象。
				const cursorKey = JSON.stringify([cursor.catalog, cursor.relationsVersion,
					favorite?.sort === "starred" ? favorite.offset : favorite?.date]);
				if (seenCursors.has(cursorKey)) throw new Error(t("search.statusChanged"));
				seenCursors.add(cursorKey);
				page = await this.options.loadRemoteResults(filter, cursor, controller.signal);
				controller.signal.throwIfAborted();
				if (!this.open || run !== this.queryRun || version !== this.session.version) return;
				if (!favoriteCurrent() || key !== this.getRequestKey(this.getAppliedFilter())) throw new CatalogQueryCancelledError();
				if (page.invalidated || page.catalogRevision !== pageRevision || catalogCoverageKey(page.coverage) !== pageCoverageKey
					|| currentRevision !== (this.options.getCatalogRevision?.() ?? revision)
					|| currentCoverageKey !== (this.options.getCoverageKey?.() ?? coverageKey)
					|| (filter.hasReferrers && ((page.relationsVersion ?? page.nextCursor?.relationsVersion ?? relationsVersion) !== relationsVersion
						|| (this.options.getRelationRevision?.() ?? relationsVersion) !== relationsVersion))) {
					this.invalidateAcceptedResults();
					if (favorites || filter.hasReferrers) throw new CatalogDiscoveryInvalidatedError();
					throw new Error(t("search.statusChanged"));
				}
				if (page.readState === "storage_unavailable" && page.favoriteProgress?.persisted !== 0) throw new Error(t("empty.cardFlowFailed"));
				for (const memo of page.items) staged.set(getMemoRenderKey(memo), memo);
				pages++;
			}
			if (reset && sameScope && this.displayedMemos?.length && page.favoriteProgress && page.favoriteProgress.waiting > 0) {
				// 直到收藏来源和索引对齐，当前显示与摘要继续使用已接纳的结果。
				this.favoriteContinuation = undefined;
				acceptResults?.(false);
				this.invalidateAcceptedResults();
				this.session.requestStatus = "ready";
				this.options.onResultsAccepted?.(page);
				return;
			}
			if (filter.hasReferrers && page.status.relations?.complete === false && this.displayedMemos?.length
				&& this.getDisplayedRequestKey() === key) {
				this.favoriteContinuation = undefined;
				acceptResults?.(false);
				// 已读切片与本轮部分查询分开；旧 cursor 不能接到新的关系版本。
				this.invalidateAcceptedResults();
				this.displayedCount = null;
				this.summaryPresentation = null;
				this.session.requestStatus = "ready";
				this.options.onResultsAccepted?.(page);
				return;
			}
			if (!sameScope) this.summaryPresentation = null;
			const items = reset ? [...staged.values()] : [...new Map([...(this.displayedMemos ?? []), ...page.items]
				.map(memo => [getMemoRenderKey(memo), memo])).values()];
			const pagesRead = (reset ? continuation?.pagesRead ?? 0 : this.favoritePageCount) + pages;
			const canReadFavorite = this.options.canReadFavorite;
			if (reset && sameScope && this.options.getFavoriteSort?.() && page.nextCursor?.favorites
				&& items.length < windowSize && canReadFavorite
				&& hasReadableFavoritesOutsideWindow(this.displayedMemos ?? [], items, canReadFavorite)) {
				// 保留可读的旧卡片和时间上下文，本轮游标只接续暂存的结果。
				this.favoriteContinuation = { key, cursor: page.nextCursor, memos: items, pagesRead };
				acceptResults?.(false);
				this.invalidateAcceptedResults();
				this.displayedCount = null;
				this.summaryPresentation = null;
				this.session.requestStatus = "ready";
				return;
			}
			const projected = this.options.projectResults?.(items, filter) ?? [...items];
			acceptResults?.();
			this.favoriteContinuation = undefined;
			this.displayedQueryContextKey = queryContextKey;
			this.displayedMemos = projected;
			this.displayedFavoriteIdentity = favoriteIdentity;
			this.favoriteTimeContext = this.options.getFavoriteSort?.() ? createFavoriteTimeContext() : undefined;
			this.revokedResults = null;
			this.cursor = page.nextCursor;
			this.favoritePageCount = page.favoriteProgress ? pagesRead : 0;
			if (page.favoriteProgress) {
				this.acceptedResultsInvalidated = false;
				this.displayedCount = page.nextCursor === null && page.favoriteProgress.waiting === 0 && page.favoriteProgress.missing === 0
					? page.favoriteProgress.matched : null;
			} else if (reset) {
				this.acceptedResultsInvalidated = false;
				this.displayedCount = !this.options.hasPendingMembershipChanges?.()
					&& page.status.relations?.complete !== false
					&& page.nextCursor === null && isQueryCovered(page.coverage, filter) ? this.displayedMemos.length : null;
			}
			this.session.commitResult(filter, page.catalogRevision, pageCoverageKey, {
				source, sourceFilter, today, favoriteRevision, relationRevision: filter.hasReferrers ? relationsVersion : undefined,
			});
			this.rememberAcceptedWindow();
			this.options.onResultsAccepted?.(page);
			if (reset && !page.favoriteProgress && this.displayedCount === null && !this.options.hasPendingMembershipChanges?.()
				&& isQueryCovered(page.coverage, filter)) void this.refreshCount(filter, queryContextKey);
		} catch (error) {
			if (!this.open || run !== this.queryRun || version !== this.session.version) return;
			if (controller.signal.aborted || !favoriteCurrent() || error instanceof CatalogQueryCancelledError) {
				this.session.requestStatus = this.session.result === null ? "idle" : "ready";
				return;
			}
			this.favoriteContinuation = undefined;
			if (favorites && error instanceof CatalogDiscoveryInvalidatedError && retries > 0) {
				this.pendingQueryKey = null;
				return this.refreshRemoteResults(true, changeIntent, false, retries - 1);
			}
			if (filter.hasReferrers) {
				this.invalidateAcceptedResults(); this.displayedCount = null;
				this.summaryPresentation = null;
				const invalidated = error instanceof CatalogDiscoveryInvalidatedError || error instanceof MemoRelationsChangedError;
				const failureKey = JSON.stringify([key, revision, coverageKey]);
				const invalidatedKey = JSON.stringify([key, this.options.getCatalogRevision?.() ?? revision,
					this.options.getCoverageKey?.() ?? coverageKey, this.options.getRelationRevision?.()]);
				if (invalidated || this.relationFailureKey !== failureKey) {
					if (!invalidated) this.relationFailureKey = failureKey;
					this.session.requestStatus = this.session.result ? "ready" : "idle";
					if (!invalidated || this.relationInvalidatedKey !== invalidatedKey) {
						if (invalidated) this.relationInvalidatedKey = invalidatedKey;
						this.queueRelationRefresh(key, version);
					}
					return;
				}
			}
			if (error instanceof CatalogDiscoveryInvalidatedError) {
				// 索引接续时保留已读窗口，等下一次索引通知再读取新结果。
				this.cancelCount();
				this.invalidateAcceptedResults();
				this.session.requestStatus = this.session.result === null ? "idle" : "ready";
				return;
			}
			logContinuationFailure("mobile-search", "query", error, run);
			this.displayedCount = null;
			this.summaryPresentation = null;
			if (favorites) this.invalidateAcceptedResults();
			this.queryError = t("feedback.loadFailed");
			this.session.requestStatus = "failed";
		} finally {
			if (this.queryController === controller) this.queryController = null;
			if (this.open && run === this.queryRun && version === this.session.version) {
				this.pendingQueryKey = null;
				this.syncControls();
				this.renderResults(changeIntent, !reset, true);
			}
			this.options.onStateChanged?.();
		}
	}

	refreshAppliedResults(): Promise<void> { return this.refreshRemoteResults(true); }

	favoriteSortChanged(): void {
		this.cancelPendingRequest();
		this.cancelRender();
		this.displayedMemos = null;
		this.displayedCount = null;
		this.summaryPresentation = null;
		this.favoriteTimeContext = undefined;
		this.session.result = null;
		this.favoritePageCount = 0;
		this.visibleCount = this.options.batchSize;
		this.queryError = null;
		if (this.resultsEl) this.resultsEl.scrollTop = 0;
		void this.refreshRemoteResults(true, "view-scope-change");
	}

	refreshFavoriteLocalDate(): void {
		if (!this.open || !this.options.getFavoriteSort?.()) return;
		const key = this.pendingQueryKey ?? this.getDisplayedRequestKey();
		if (key !== null && key !== this.getViewStateKey()) {
			void this.refreshAppliedResults();
		} else if (this.queryController === null && this.hasCurrentFavoriteResults()) {
			const next = createFavoriteTimeContext();
			if (next.key !== this.favoriteTimeContext?.key) {
				this.favoriteTimeContext = next;
				this.renderResults("content-change", true, true);
			}
		}
	}

	hasCurrentFavoriteResults(): boolean {
		const favorites = this.options.getFavoriteQueryState?.();
		return !favorites || (favorites.isCurrent?.() !== false && favorites.status === "ready"
			&& favorites.identity === this.displayedFavoriteIdentity && favorites.revision === this.session.result?.favoriteRevision
			&& !this.acceptedResultsInvalidated && this.getDisplayedRequestKey() === this.getViewStateKey());
	}

	private queueRelationRefresh(key: string, version: number): void {
		if (this.relationRefreshTimer !== null) return;
		this.relationRefreshTimer = this.options.getWindow().setTimeout(() => {
			this.relationRefreshTimer = null;
			if (this.open && this.session.version === version && this.getRequestKey(this.getAppliedFilter()) === key)
				void this.refreshRemoteResults(true);
		}, 35);
	}

	cancelPendingRequest(preserveAcceptedResults = false): void {
		if (this.relationRefreshTimer !== null) this.options.getWindow().clearTimeout(this.relationRefreshTimer);
		this.relationRefreshTimer = null;
		this.abortQuery();
		this.queryRun++;
		this.pendingQueryKey = null;
		this.cancelCount();
		if (!preserveAcceptedResults) {
			this.favoriteContinuation = undefined;
			this.invalidateAcceptedResults();
		}
		if (this.session.requestStatus === "pending") this.session.requestStatus = this.session.result === null ? "idle" : "ready";
	}

	private abortQuery(clearIndicator = true): void {
		this.queryController?.abort();
		this.queryController = null;
		if (clearIndicator) this.loadingIndicator.clear();
	}

	private invalidateAcceptedResults(): void {
		// null cursor 也可能表示正常末页；真实失效须保留到新首屏被接纳。
		this.acceptedResultsInvalidated = true;
		this.cursor = null;
	}

	private rememberAcceptedWindow(): void {
		const key = this.getDisplayedRequestKey();
		if (key !== null && !this.acceptedResultsInvalidated) {
			this.acceptedWindow = { key, count: this.displayedMemos?.length ?? 0 };
		}
	}

	suspendLoadingFeedback(): void { this.loadingIndicator.clear(); }

	getDisplayedMemos(): readonly MemoRecord[] {
		return this.options.getFavoriteQueryState?.() ? this.getMatchedMemos() : this.displayedMemos ?? [];
	}
	forEachRenderedCard(action: (card: HTMLElement, memo: MemoRecord) => void): void {
		for (const { card, memo } of this.renderedCards) action(card, memo);
	}
	getRevokedMemos(): MemoRecord[] {
		return this.open && this.revokedResults?.key === this.getViewStateKey() ? [...this.revokedResults.memos.values()] : [];
	}
	getDisplayedCount(): number | null {
		const favorites = this.options.getFavoriteQueryState?.();
		if (favorites && !this.hasCurrentFavoriteResults()) return null;
		if (this.displayedCount === 0 || this.getDisplayedFilter().hasReferrers) {
			if (this.acceptedResultsInvalidated || this.getResultStatus(!!this.displayedMemos?.length)?.complete === false) return null;
		}
		return this.displayedCount;
	}

	private isAcceptedSourceCurrent(): boolean {
		const result = this.session.result;
		return this.hasCurrentFavoriteResults()
			&& (!result?.filter.hasReferrers || this.options.getRelationRevision?.() === result.relationRevision)
			&& this.getResultStatus(!!this.displayedMemos?.length)?.complete !== false;
	}

	private canApplySearchDateAction(): boolean {
		const result = this.session.result;
		return this.open && !!result?.searchDate && !!result.source && this.session.canApplyDateAction(result) && !this.acceptedResultsInvalidated
			&& this.getDisplayedRequestKey() === this.getViewStateKey() && this.isAcceptedSourceCurrent()
			&& getSearchSourceKey(result.source) === getSearchSourceKey(this.getSearchSourceContext())
			&& (this.options.getCatalogRevision?.() ?? result.catalogRevision) === result.catalogRevision
			&& (this.options.getCoverageKey?.() ?? result.coverageKey) === result.coverageKey
			&& !this.options.hasPendingMembershipChanges?.();
	}
	private getResultStatus(hasMemos: boolean) {
		return this.options.getResultStatus?.(this.getDisplayedFilter(), {
			hasMemos, accepted: this.session.result !== null && !this.acceptedResultsInvalidated,
			queryFailed: this.queryError !== null,
		});
	}

	private getRequestKey(filter: CatalogQueryFilter): string {
		return JSON.stringify([getCatalogQueryKey(filter), this.getQueryContextKey()]);
	}

	private getQueryContextKey(): string {
		return JSON.stringify([this.options.getQueryContextKey?.(), this.options.getFavoriteSort?.()]);
	}

	private getDisplayedRequestKey(): string | null {
		return this.session.result === null ? null : JSON.stringify([this.session.result.key, this.displayedQueryContextKey]);
	}

	private cancelCount(): void {
		this.countController?.abort();
		this.countController = null;
	}

	private async refreshCount(filter: CatalogQueryFilter, queryContextKey: string): Promise<void> {
		if (!this.options.countRemoteResults || !this.session.result) {
			this.summaryPresentation = null;
			return;
		}
		this.cancelCount();
		const controller = new AbortController();
		this.countController = controller;
		const { catalogRevision, coverageKey } = this.session.result;
		const relationsVersion = this.options.getRelationRevision?.();
		const key = JSON.stringify([getCatalogQueryKey(filter), queryContextKey]);
		const isCurrent = () => this.open && !this.acceptedResultsInvalidated && this.countController === controller && !controller.signal.aborted
			&& this.getDisplayedRequestKey() === key && this.getRequestKey(this.getAppliedFilter()) === key
			&& this.session.result?.catalogRevision === catalogRevision && this.session.result.coverageKey === coverageKey
			&& (this.options.getCatalogRevision?.() ?? catalogRevision) === catalogRevision
			&& (this.options.getCoverageKey?.() ?? coverageKey) === coverageKey
			&& (!filter.hasReferrers || this.options.getRelationRevision?.() === relationsVersion)
			&& !this.options.hasPendingMembershipChanges?.();
		try {
			// 计数属于查询快照，首屏之后启动，同一查询的后续分页不能使它失效。
			await new Promise<void>(resolve => {
				const win = this.options.getWindow();
				const abort = () => { win.clearTimeout(timer); resolve(); };
				const timer = win.setTimeout(() => { controller.signal.removeEventListener("abort", abort); resolve(); }, 0);
				controller.signal.addEventListener("abort", abort, { once: true });
			});
			if (!isCurrent()) return;
			const result = await this.options.countRemoteResults(filter, controller.signal);
			if (!isCurrent() || result.catalogRevision !== catalogRevision || catalogCoverageKey(result.coverage) !== coverageKey
				|| !result.complete || result.count === null) return;
			this.displayedCount = result.count;
			this.renderResults("content-change", true, true);
		} catch (error) {
			if (!controller.signal.aborted) logContinuationFailure("mobile-search", "count", error);
		} finally {
			if (this.countController === controller) {
				const current = isCurrent();
				this.countController = null;
				if (current && this.displayedCount === null) {
					const hadSummary = this.summaryPresentation !== null || this.resultsEl?.find(".knomo-search-result-count") != null;
					this.summaryPresentation = null;
					if (filter.hasReferrers || hadSummary) this.renderResults("content-change", true, true);
				}
			}
		}
	}

	updateCatalogProgress(coverage: CatalogCoverage): void {
		if (!this.open || this.session.result === null) return;
		const hadSummary = this.summaryPresentation !== null;
		if (coverage.configurationComplete === false) this.summaryPresentation = null;
		if (catalogCoverageKey(coverage) !== this.session.result.coverageKey) {
			this.cancelCount();
			this.invalidateAcceptedResults();
		}
		if (!isQueryCovered(coverage, this.getDisplayedFilter()) && (this.displayedCount !== null || hadSummary)) {
			this.displayedCount = null;
			this.renderResults("content-change", true, true);
		}
	}

	applyMemoChanges(changes: ReadonlyMap<string, MemoRecord | null>, inserted: readonly MemoRecord[] = [], created = false,
		readonlyPresentation = false, anchorOnly = false): void {
		if (!this.open || !this.hasSearchConditions()) return;
		const favorites = this.options.getFavoriteQueryState?.();
		const affectsFavorites = favorites && [...(this.displayedMemos ?? []), ...this.getRevokedMemos()].some(memo => changes.has(memo.id));
		if (favorites && !affectsFavorites) return;
		this.rememberAcceptedWindow();
		const hadPendingQuery = this.pendingQueryKey !== null;
		const resumeSearch = this.pendingQueryKey !== null && this.pendingQueryKey !== this.getDisplayedRequestKey();
		this.cancelPendingRequest(anchorOnly);
		// 保存成功不证明新记录已被引用，已有成员由 changes 原位更新。
		const filter = this.getDisplayedFilter();
		const additions = favorites || filter.hasReferrers ? [] : this.options.filterMemos(inserted, filter);
		if (readonlyPresentation) {
			const key = this.getDisplayedRequestKey();
			if (key !== null) {
				if (this.revokedResults?.key !== key) this.revokedResults = { key, memos: new Map() };
				for (const memo of this.displayedMemos ?? []) {
					if (changes.get(memo.id) === null) this.revokedResults.memos.set(memo.id, memo);
				}
			}
		} else if (anchorOnly && !favorites) {
			// 只使用已撤权窗口中有明确替换关系的成员，包括已读但尚未挂载的卡片。
			for (const memo of this.getRevokedMemos()) {
				if (!changes.has(memo.id)) continue;
				this.revokedResults!.memos.delete(memo.id);
				const current = changes.get(memo.id);
				if (current) additions.push(current);
			}
		}
		if (additions.length === 0 && !this.displayedMemos?.some(memo => changes.has(memo.id))) {
			if (!hadPendingQuery) return;
			this.session.requestStatus = this.session.result === null ? "idle" : "ready";
			if (resumeSearch) void this.refreshAppliedResults();
			else this.syncControls();
			return;
		}
		const previous = this.getMatchedMemos();
		if (!readonlyPresentation) this.readonlyPresentationKey = null;
		this.displayedMemos = [...new Map([...(this.displayedMemos ?? []).flatMap(memo => {
			if (!changes.has(memo.id)) return [memo];
			const changed = changes.get(memo.id);
			const current = changed && favorites ? this.options.confirmFavoriteMemo?.(memo, changed) : changed;
			return current ? [current] : [];
		}), ...additions].map(memo => [memo.id, memo])).values()];
		if (this.options.getFavoriteSort?.() !== "starred") {
			this.displayedMemos.sort((left, right) => left.catalog && right.catalog
				? compareCatalogObservations(left.catalog.observation, right.catalog.observation)
				: right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id));
		}
		const current = this.getMatchedMemos();
		if (!anchorOnly && !areMemoListsUnchanged(previous, current, changes)) this.displayedCount = created && this.displayedCount !== null
			? this.displayedCount + current.length - previous.length : null;
		if (this.session.result) this.session.requestStatus = "ready";
		if (readonlyPresentation && this.resultsEl) {
			const previous = this.renderedCards, root = this.resultsEl;
			const focus = new MemoFocusRestore(root, previous);
			this.cancelRender();
			this.renderedCards = previous.map(item => {
				if (!changes.has(item.memo.id)) return item;
				const card = makeReadonlyMemoCard(item.card);
				this.options.releaseCard?.(item.card);
				return { memo: item.memo, card };
			});
			this.invalidateAcceptedResults();
			this.readonlyPresentationKey = this.getViewStateKey();
			this.layoutScrollTop = root.scrollTop;
			focus.restore([]); focus.dispose();
			this.syncControls(); return;
		}
		if (favorites || !this.reconcileCommittedCards(changes, anchorOnly)) this.renderResults("content-change", true);
		// 提交通知使旧查询失效后，继续完成用户已提交的新搜索条件。
		if (favorites || resumeSearch) void this.refreshAppliedResults();
	}

	private reconcileCommittedCards(changes: ReadonlyMap<string, MemoRecord | null>, anchorOnly: boolean): boolean {
		const root = this.resultsEl;
		if (!root || this.options.isVisible?.() === false || this.renderedCards.length === 0
			|| this.renderedViewKey !== this.getViewStateKey()) return false;
		const wasPending = this.renderTaskId !== null;
		const memos = this.getMatchedMemos(), visible = memos.slice(0, wasPending ? this.renderedCards.length : this.visibleCount);
		if (visible.length === 0) return false;
		if (wasPending) {
			this.options.cancelRenderTask?.(this.renderTaskId!);
			this.renderTaskId = null; this.renderRun++;
		}
		this.imageHandoff = undefined;
		const visibleIds = new Set(visible.map(memo => memo.id));
		const retained = new Map<string, { memo: MemoRecord; card: HTMLElement }>();
		for (const item of this.renderedCards) {
			if (item.card.parentElement !== root) continue;
			const current = changes.has(item.memo.id) ? changes.get(item.memo.id) : item.memo;
			if (current && visibleIds.has(current.id)) retained.set(current.id, item);
		}
		const seed = createMemoRenderPlaceholders(this.renderedCards, changes, true, visible);
		const reading = new MemoReadingPosition(root, this.renderedCards);
		const focus = new MemoFocusRestore(root, this.renderedCards);
		const next: Array<{ memo: MemoRecord; card: HTMLElement }> = [];
		for (const [index, memo] of visible.entries()) {
			const previous = retained.get(memo.id);
			let card = previous?.card;
			if (previous && previous.card.getAttribute("data-knomo-readonly-transition") === null
				&& canRetainMemoCard(previous.memo, memo, anchorOnly && changes.has(previous.memo.id))) {
				rebindMemoCard(previous.card, memo);
				this.options.retainCard?.(previous.card, memo);
			} else if (!previous || previous.memo !== memo) {
				const rendered = this.options.renderMemoCard(root, memo, this.renderGeneration, index,
					previous?.card.querySelector<HTMLElement>(".knomo-card-images") ?? null);
				if (!rendered) return false;
				seed(memo, rendered);
				if (card) card.replaceWith(rendered);
				card = rendered;
			}
			next.push({ memo, card: card! });
		}
		const cards = new Set(next.map(item => item.card));
		for (const item of this.renderedCards) if (!cards.has(item.card)) {
			this.options.releaseCard?.(item.card); item.card.remove();
		}
		// 保留现有卡片容器和视口；只在提交影响顺序时移动卡片。
		let following: HTMLElement | null = root.querySelector(".knomo-mobile-search-more");
		for (const item of [...next].reverse()) {
			if (item.card.nextElementSibling !== following) root.insertBefore(item.card, following);
			following = item.card;
		}
		this.renderedCards = next;
		this.renderedRevisions = visible.map(memo => JSON.stringify([getMemoRenderRevision(memo), memo.catalog?.observationHandle]));
		this.targetRevisions = [...this.renderedRevisions];
		this.syncControls();
		this.syncResultMetadata(memos.length, visible.length, !wasPending);
		reading.restore(next, changes);
		focus.restore(next, changes); focus.dispose();
		this.layoutScrollTop = root.scrollTop;
		this.prioritizeMarkdown();
		if (wasPending) {
			this.pendingScrollTop = root.scrollTop;
			this.seedPlaceholder = seed;
			this.renderResults("content-change", true);
		}
		return true;
	}

	renderResults(changeIntent: CardFlowChangeIntent = "content-change", append = false, metadataOnly = false): void {
		const resultsEl = this.resultsEl;
		if (resultsEl === null || !this.open || this.options.isVisible?.() === false) {
			return;
		}
		const viewKey = this.getViewStateKey();
		const sameView = changeIntent !== "view-scope-change" && viewKey === this.renderedViewKey;
		// 临时清空 DOM 会压缩 scrollTop；同范围的后续刷新必须继承尚未完成的恢复目标。
		const scrollTop = changeIntent === "view-scope-change" ? 0
			: (sameView ? this.pendingScrollTop : null) ?? resultsEl.scrollTop;
		const memos = this.getMatchedMemos();
		const visibleMemos = memos.slice(0, this.visibleCount);
		const sort = this.options.getFavoriteSort?.();
		const timeContext = sort ? this.favoriteTimeContext : undefined;
		const times = visibleMemos.map(memo => getFavoriteTimePresentation(memo, sort, timeContext));
		const revisions = visibleMemos.map((memo, index) =>
			JSON.stringify([getMemoRenderRevision(memo), memo.catalog?.observationHandle, times[index], timeContext?.key]));
		const readStatus = this.getResultStatus(visibleMemos.length > 0);
		const loadingTitle = this.queryError === null ? readStatus?.loadingTitle : undefined;
		const noResult = this.session.result === null || (loadingTitle !== undefined && memos.length === 0);
		const waiting = this.hasSearchConditions() && (this.session.requestStatus === "pending" || (loadingTitle !== undefined && noResult)) && !readStatus?.blocked
			&& this.options.isVisible?.() !== false && this.options.getDocument().visibilityState !== "hidden";
		const visible = waiting && noResult ? this.loadingIndicator.pending(viewKey, () => {
			if (this.open && this.options.isVisible?.() !== false && this.options.getDocument().visibilityState !== "hidden") this.renderResults("content-change", true, true);
			else this.loadingIndicator.clear();
		}) : false;
		if (!waiting || !noResult) this.loadingIndicator.clear();
		const headers: CardFlowHeader[] = this.queryError !== null && !this.options.getFavoriteSort?.() ? [] : [...(readStatus?.headers ?? [])];
		const relationQuery = !!this.getDisplayedFilter().hasReferrers;
		if (loadingTitle !== undefined && visible) headers.push({ type: "summary", text: loadingTitle, feedback: true });
		if (this.queryError === null && loadingTitle === undefined && !relationQuery && this.session.result !== null && readStatus?.complete === false && headers.length === 0) {
			headers.push({ type: "summary", text: t("catalog.incompleteResults") });
		}
		const status = this.queryError !== null && headers.length === 0 ? (memos.length > 0 ? t("feedback.refreshFailed") : this.queryError)
			: headers.length > 0 ? JSON.stringify(headers) : null;
		const statusChanged = status !== this.renderedStatus;
		this.syncControls();
		if (sameView && this.readonlyPresentationKey === viewKey && this.acceptedResultsInvalidated) {
			const reading = new MemoReadingPosition(resultsEl, this.renderedCards);
			this.syncResultFeedback(resultsEl, status, headers, relationQuery, statusChanged);
			if (this.favoriteContinuation) this.syncResultMetadata(memos.length, visibleMemos.length, true);
			reading.restore(this.renderedCards);
			this.layoutScrollTop = resultsEl.scrollTop;
			return;
		}
		this.readonlyPresentationKey = null;
		const targetRevisions = this.targetRevisions;
		if (targetRevisions !== null && relationQuery && visibleMemos.length > 0 && sameView && this.session.result !== null && this.renderTaskId === null
			&& revisions.length === this.renderedRevisions.length && revisions.every((revision, index) => revision === this.renderedRevisions[index])) {
			this.syncResultFeedback(resultsEl, status, headers);
			this.renderedStatus = status; this.renderedPending = waiting;
			this.syncResultMetadata(memos.length, visibleMemos.length, true, !status); return;
		}
		// 总数晚到时仅沿用已开始渲染的卡片列表；空搜索提示不能新增加载入口。
		if (metadataOnly && sameView && memos.length > 0 && this.renderedPending === waiting && this.renderedStatus === status
			&& (!relationQuery || visibleMemos.length > 0)
			&& (this.session.result !== null || !waiting)
			&& targetRevisions !== null && revisions.length === targetRevisions.length
			&& revisions.every((revision, index) => revision === targetRevisions[index])) {
			this.syncResultMetadata(memos.length, visibleMemos.length, this.renderTaskId === null);
			return;
		}
		const canAppend = targetRevisions !== null && append && changeIntent !== "view-scope-change" && !status && this.renderTaskId === null
			&& this.renderedStatus === status
			&& this.renderedViewKey === this.getViewStateKey() && this.renderedRevisions.length > 0
			&& this.renderedRevisions.length <= revisions.length
			&& this.renderedRevisions.every((revision, index) => revision === revisions[index]);
		const sameResults = !canAppend && (metadataOnly || append || !!sort) && sameView && this.session.result !== null && this.renderedCards.length > 0
			&& this.getDisplayedRequestKey() === viewKey;
		const previousByNode = new Map(sameResults ? this.renderedCards.map(item => [item.card, item]) : []);
		const previousCards = sameResults ? Array.from(resultsEl.children).flatMap(child => previousByNode.get(child as HTMLElement) ?? []) : [];
		const reconcile = previousCards.length > 0;
		const readingChanges = reconcile ? this.options.matchReadingWindow?.(previousCards.map(item => item.memo), visibleMemos) : undefined;
		const reading = reconcile ? new MemoReadingPosition(resultsEl, previousCards) : null;
		const focus = reconcile ? new MemoFocusRestore(resultsEl, previousCards, true) : null;
		const previousByKey = new Map(previousCards.map(item => [getMemoRenderKey(item.memo), item]));
		const retained = new Map(visibleMemos.flatMap(memo => {
			const key = getMemoRenderKey(memo);
			const previous = previousByKey.get(key);
			return previous && previous.card.getAttribute("data-knomo-readonly-transition") === null
				&& JSON.stringify(previous.memo.catalog?.observationHandle) === JSON.stringify(memo.catalog?.observationHandle)
				&& canRetainMemoCard(previous.memo, memo) ? [[key, previous.card] as const] : [];
		}));
		const retainedNodes = new Set(retained.values());
		const departing = new Set(previousCards.map(({ card }) => card).filter(card => !retainedNodes.has(card)));
		const release = (card: HTMLElement) => {
			this.options.releaseCard?.(card);
			card.remove();
			departing.delete(card);
		};
		const startIndex = canAppend ? this.renderedRevisions.length : 0;
		const groups = new BeyondTodayDecorations(timeContext?.calendar ?? null);
		if (startIndex > 0) groups.nextDate(times[startIndex - 1]?.date);
		if (reconcile) {
			const seed = createMemoRenderPlaceholders(previousCards, readingChanges, true, visibleMemos);
			this.cancelRender();
			this.renderedCards = previousCards;
			this.seedPlaceholder = seed;
			this.pendingScrollTop = scrollTop;
			this.imageHandoff = new ReadyCardImageHandoff([...departing], resultsEl);
			resultsEl.find(".knomo-mobile-search-more")?.remove();
			if (sort) resultsEl.findAll(".knomo-beyond-today-group").forEach(group => group.remove());
		} else if (!canAppend) {
			const seedPlaceholder = sameView
				? this.seedPlaceholder ?? createMemoRenderPlaceholders(this.renderedCards,
					this.options.matchReadingWindow?.(this.renderedCards.map(item => item.memo), visibleMemos), true, visibleMemos)
				: null;
			this.cancelRender();
			this.pendingScrollTop = scrollTop;
			this.seedPlaceholder = seedPlaceholder;
			this.imageCache.capture(resultsEl, this.options.scheduleRenderTask ? resultsEl : null, scrollTop);
			this.renderGeneration += 1;
			this.options.clearMarkdown("mobile-search");
			this.options.clearImages("mobile-search");
			const toolbar = resultsEl.querySelector(":scope > .knomo-favorite-sort-summary");
			if (!toolbar) resultsEl.empty();
			else for (const child of Array.from(resultsEl.children)) if (child !== toolbar) child.remove();
		} else {
			resultsEl.find(".knomo-mobile-search-more")?.remove();
		}
		this.targetRevisions = revisions;
		this.focusRestore = focus;
		if (this.markdownPriorityTaskId !== null) this.options.cancelRenderTask?.(this.markdownPriorityTaskId);
		this.markdownPriorityTaskId = null;
		const generation = this.renderGeneration;
		const renderRun = ++this.renderRun;
		const scrollRevision = this.scrollRevision;
		const mountedCards = () => {
			const byNode = new Map(this.renderedCards.map(item => [item.card, item]));
			return Array.from(resultsEl.children).flatMap(child => byNode.get(child as HTMLElement) ?? []);
		};
		const restoreReading = () => {
			if (!canAppend && scrollRevision === this.scrollRevision && this.pendingScrollTop !== null && !this.session.draft.composing) {
				reading?.restore(mountedCards(), readingChanges, true);
			}
			this.layoutScrollTop = resultsEl.scrollTop;
		};
		const completeRender = () => {
			const target = this.pendingScrollTop;
			this.pendingScrollTop = null;
			this.seedPlaceholder = null;
			this.imageHandoff = undefined;
			if (!canAppend && target !== null && scrollRevision === this.scrollRevision && !this.session.draft.composing) {
				reading?.restore(mountedCards(), readingChanges, true);
				const position = reading ? resultsEl.scrollTop : target;
				this.options.restoreElementScrollTop(resultsEl, Math.max(0, position), () =>
					this.open && this.options.isVisible?.() !== false && !this.session.draft.composing
					&& renderRun === this.renderRun && scrollRevision === this.scrollRevision);
			}
			this.layoutScrollTop = resultsEl.scrollTop;
			if (!this.session.draft.composing) focus?.restore(mountedCards());
			focus?.dispose(); this.focusRestore = null;
			this.options.onReadingWindowChanged?.();
		};
		if (reconcile && visibleMemos.length === 0) {
			for (const card of departing) release(card);
			this.renderedCards = [];
		}
		this.renderedStatus = status;
		this.renderedPending = waiting;
		this.renderedViewKey = viewKey;
		this.syncDateButtons();
		if (!this.hasSearchConditions()) {
			resultsEl.createDiv({ cls: "knomo-mobile-search-empty", text: t("search.emptyPrompt") });
			completeRender();
			return;
		}
		this.syncResultFeedback(resultsEl, status, headers, relationQuery, statusChanged);
		if (sort) this.syncResultMetadata(memos.length, visibleMemos.length, false);
		if (noResult && this.queryError === null) {
			if (waiting && loadingTitle === undefined) renderKnomoLoadingPlaceholder(resultsEl, visible, !relationQuery);
			if (this.favoriteContinuation) this.syncResultMetadata(memos.length, visibleMemos.length, true);
			completeRender();
			return;
		}
		if (memos.length === 0 && status) {
			const canContinueFavorites = !!this.cursor?.favorites && !readStatus?.blocked && this.hasCurrentFavoriteResults();
			this.syncResultMetadata(0, 0, canContinueFavorites, this.getDisplayedCount() === 0);
			completeRender();
			return;
		}
		if (memos.length === 0 && relationQuery && (readStatus?.complete === false || this.acceptedResultsInvalidated)) { completeRender(); return; }
		if (memos.length === 0) {
			const confirmedEmpty = this.getDisplayedCount() === 0 && !this.acceptedResultsInvalidated;
			this.syncResultMetadata(0, 0, !confirmedEmpty);
			if (confirmedEmpty) {
				resultsEl.createDiv({
					cls: "knomo-mobile-search-empty",
					text: this.getResultCopy(0)?.emptyTitle,
				});
			}
			completeRender();
			return;
		}
		if (!status) this.syncResultMetadata(memos.length, visibleMemos.length, false);
		let index = startIndex;
		const reconciledCards: typeof this.renderedCards = [];
		let nextCard: HTMLElement | null = previousCards[0]?.card ?? null;
		this.layoutScrollTop = resultsEl.scrollTop;
		const renderChunk = () => {
			if (renderRun !== this.renderRun || !this.open || generation !== this.renderGeneration || resultsEl !== this.resultsEl) return;
			this.renderTaskId = null;
			// 没有 wheel/touch 前导的键盘、滚动条或惯性位移也属于新滚动。
			if (this.layoutScrollTop !== null && Math.abs(resultsEl.scrollTop - this.layoutScrollTop) > 0.5) {
				this.scrollRevision++; this.pendingScrollTop = null;
			}
			if (this.options.isVisible?.() === false) {
				// 已挂载的前缀继续可用，恢复后由最新结果接管未完成的分片。
				this.targetRevisions = null;
				focus?.dispose(); this.focusRestore = null;
				focus?.dispose(); this.focusRestore = null;
				return;
			}
			const startedAt = performance.now();
			let count = 0;
			while (index < visibleMemos.length) {
				const memo = visibleMemos[index];
				const existing = retained.get(getMemoRenderKey(memo));
				const time = times[index];
				const card = existing ?? this.options.renderMemoCard(resultsEl, memo, generation, index, this.imageCache.take(memo), this.imageHandoff, time);
				if (card) {
					if (existing) {
						rebindMemoCard(card, memo);
						if (time) syncMemoCardFavoriteTime(card, memo, time);
						this.options.retainCard?.(card, memo);
					} else {
						this.seedPlaceholder?.(memo, card);
						this.renderedCards.push({ memo, card });
					}
					if (reconcile) {
						// 离场卡片留到同一批次的新卡片准备好，仍在原顺序的存活卡片保持挂载。
						while (existing && nextCard && departing.has(nextCard)) {
							const old = nextCard;
							nextCard = old.nextElementSibling as HTMLElement | null;
							release(old);
						}
						const replaced = !existing && nextCard && departing.has(nextCard) ? nextCard : null;
						if (card !== nextCard) {
							const focused = this.options.getDocument().activeElement as HTMLElement | null;
							resultsEl.insertBefore(card, nextCard);
							if (existing && focused && card.contains(focused) && focused !== this.options.getDocument().activeElement)
								focused.focus({ preventScroll: true });
						}
						nextCard = (replaced ?? card).nextElementSibling as HTMLElement | null;
						if (replaced) release(replaced);
						reconciledCards.push({ memo, card });
					}
					const group = groups.nextDate(time?.date);
					if (group) resultsEl.insertBefore(renderBeyondTodayGroup(resultsEl, group), card);
				}
				this.renderedRevisions.push(revisions[index++]);
				if (this.options.scheduleRenderTask && ((!existing && ++count >= 6) || performance.now() - startedAt >= 4)) break;
			}
			this.prioritizeMarkdown();
			restoreReading();
			if (index < visibleMemos.length && this.options.scheduleRenderTask) {
				this.renderTaskId = this.options.scheduleRenderTask(renderChunk);
				return;
			}
			if (reconcile) {
				for (const card of departing) release(card);
				this.renderedCards = reconciledCards;
			}
			this.syncResultMetadata(memos.length, visibleMemos.length, true, !status);
			// 追加时保留浏览器的当前位置，不用旧 scrollTop 覆盖用户刚发生的滚动。
			completeRender();
		};
		renderChunk();
	}

	private syncResultFeedback(results: HTMLElement, status: string | null, headers: CardFlowHeader[], relationQuery = true, changed = true): void {
		const previous = results.find(".knomo-search-result-feedback");
		if (!status) { previous?.remove(); return; }
		if (previous?.getAttr("data-feedback-key") === status) return;
		previous?.remove();
		const feedback = results.createDiv({
			cls: relationQuery ? "knomo-search-result-feedback knomo-relation-result-feedback" : "knomo-search-result-feedback",
			attr: { role: "status", "aria-live": changed ? "polite" : "off", "data-feedback-key": status },
		});
		if (this.queryError && headers.length === 0) {
			const summary = renderKnomoListSummary(feedback, relationQuery ? t("relations.failed") : status);
			if (!relationQuery && !this.options.getFavoriteQueryState?.()) {
				summary.setAttr("role", "status");
				summary.setAttr("aria-live", changed ? "polite" : "off");
				feedback.removeAttribute("role");
				feedback.removeAttribute("aria-live");
				const retry = summary.createEl("button", { cls: "knomo-inline-button", text: t("settings.attention.retry"), attr: { type: "button" } });
				retry.addEventListener("click", event => { event.stopPropagation(); void this.refreshAppliedResults(); });
			}
		}
		else renderKnomoCardFlowHeaders(feedback, headers);
		results.prepend(feedback);
	}

	private syncResultMetadata(matchedCount: number, visibleCount: number, updateMore: boolean, updateSummary = true): void {
		const results = this.resultsEl;
		if (!results) return;
		const sort = this.options.getFavoriteSort?.();
		const total = matchedCount === 0 && this.acceptedResultsInvalidated ? null : this.getDisplayedCount();
		const key = this.getDisplayedRequestKey();
		const blocked = this.queryError !== null || this.getResultStatus(visibleCount > 0)?.blocked === true;
		const pending = !blocked && ((this.countController !== null && key === this.getRequestKey(this.getAppliedFilter()))
			|| (this.queryController !== null && this.pendingQueryKey === key));
		const copy = key === null ? null : this.getResultCopy(total, pending);
		const favoriteResultsCurrent = this.hasCurrentFavoriteResults();
		if (total === null && this.summaryPresentation?.summary.count === 0) this.summaryPresentation = null;
		if (blocked || !favoriteResultsCurrent || (!sort && total === 0 && !copy?.summary?.searchDateFeedback && !copy?.summary?.dateLiteral)) this.summaryPresentation = null;
		else if (updateSummary && key !== null) {
			// 只允许同范围已展示的真实数量接续；新范围首批结果立即建立固定摘要。
			const retained = this.summaryPresentation?.key === key && this.summaryPresentation.summary.count !== null;
			if (total !== null || !retained) {
				const summary = copy?.summary;
				this.summaryPresentation = summary ? { key, summary } : null;
			}
		}
		// 快照只接续已接纳范围的摘要，不能参与分页或当前查询计数。
		const snapshot = this.summaryPresentation?.key === key ? this.summaryPresentation.summary
			: matchedCount > 0 && key !== null ? this.getResultCopy(null, pending)?.summary : null;
		const summary = snapshot?.dateLiteral && !this.canApplySearchDateAction() ? { ...snapshot, dateLiteral: false } : snapshot;
		if (sort && this.options.openFavoriteSort) {
			syncFavoriteSortSummary(results, sort, summary ?? null, this.options.openFavoriteSort);
		} else if (!summary) results.find(".knomo-search-result-count")?.remove();
		else {
			const previous = results.find(".knomo-search-result-count");
			if (previous) syncResultCountSummary(previous, summary);
			else {
				const element = renderResultCountSummary(results, summary);
				element.addClass("knomo-search-result-count"); results.prepend(element);
			}
		}
		if (!updateMore) return;
		const previous = results.find(".knomo-mobile-search-more");
		const continuation = this.favoriteContinuation
			&& getFavoriteRefreshContinuation(this.favoriteContinuation, this.getViewStateKey(), this.options.getFavoriteQueryState?.());
		if (!favoriteResultsCurrent && (!continuation || blocked)) { previous?.remove(); return; }
		if (visibleCount >= matchedCount && this.cursor === null && !this.acceptedResultsInvalidated) {
			previous?.remove();
			return;
		}
		if (this.session.requestStatus === "pending" || this.getDisplayedRequestKey() !== this.getRequestKey(this.getAppliedFilter())) { previous?.remove(); return; }
		const remainingCount = this.acceptedResultsInvalidated || total === null ? null : Math.max(1, total - visibleCount);
		const more = previous ?? renderKnomoLoadMoreButton(results, { remainingCount, action: "load-more-mobile-search", extraClass: "knomo-mobile-search-more" });
		const label = sort && matchedCount === 0 && (this.cursor?.favorites || continuation) ? t("favorite.continueSearching")
			: remainingCount === null ? t("list.loadMoreUnknown") : t("list.loadMore", { count: remainingCount });
		if (more.textContent !== label) more.setText(label);
	}

	syncDateButtons(): void {
		this.pageEl?.findAll("[data-search-date]").forEach((element) => {
			const active = element.getAttr("data-search-date") === this.dateFilter;
			element.toggleClass("is-active", active);
			element.setAttr("aria-pressed", active ? "true" : "false");
		});
	}

	getStateKey(): string {
		const visibleMemos = this.getVisibleMemos();
		return JSON.stringify([this.open, this.getViewStateKey(), visibleMemos.map(getMemoRenderRevision),
			this.session.result?.catalogRevision, this.session.result?.coverageKey, this.acceptedResultsInvalidated,
			this.getResultStatus(visibleMemos.length > 0), this.favoriteTimeContext?.key]);
	}

	getViewStateKey(): string { return this.getRequestKey(this.getAppliedFilter()); }

	private setPageActive(active: boolean): void {
		const page = this.pageEl;
		if (page === null) {
			return;
		}
		page.toggleClass("is-open", active);
		page.setAttr("aria-hidden", active ? "false" : "true");
		if (active) {
			page.removeAttribute("inert");
		} else {
			page.setAttr("inert", "");
		}
	}

	private hasSearchConditions(): boolean {
		return !!this.options.getScopedContext?.() || (this.options.getSourceScope?.() ?? "all") !== "all"
			|| this.session.hasConditions || this.recordStatsFilter !== null;
	}

	private getResultCopy(count: number | null, pending = false) {
		const result = this.session.result;
		const source = result?.source ?? this.getSearchSourceContext();
		const query = (result?.input ?? this.query).trim();
		const date = result ? result.shortcut : this.dateFilter;
		return result || source.activeNav !== "all" || source.scopeFilter !== "all" ? getRegularFilterCopy({
			...source, searchQuery: query, searchDateFilter: date,
		}, count, pending, result, this.canApplySearchDateAction(), this.options.getFavoriteSort?.() === "starred") : {
			summary: getMobileSearchResultSummary(query, date, count, pending, source.recordStatsSearchFilter),
			emptyTitle: formatMobileSearchEmptyTitle(query, date, source.recordStatsSearchFilter),
		};
	}

	private getMatchedMemos(): MemoRecord[] {
		const favorites = this.options.getFavoriteQueryState?.();
		if (favorites && (favorites.isCurrent?.() === false || favorites.identity !== this.displayedFavoriteIdentity || this.getDisplayedRequestKey() !== this.getViewStateKey())) return [];
		const filter = this.getDisplayedFilter();
		return this.options.filterMemos(this.displayedMemos ?? [], filter);
	}

	private getVisibleMemos(): MemoRecord[] {
		return this.getMatchedMemos().slice(0, this.visibleCount);
	}
}
