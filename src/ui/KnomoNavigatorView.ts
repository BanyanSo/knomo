import { ItemView, Notice, Platform } from "obsidian";
import type { WorkspaceLeaf } from "obsidian";

import { KNOMO_NAVIGATOR_VIEW_TYPE } from "../constants";
import { KNOMO_LOGO_ICON } from "../icons";
import { getKnomoLocale, t } from "../i18n";
import type { CatalogReadService } from "../services/CatalogReadService";
import type { DailyNotesStatus } from "../services/DailyNoteService";
import type { SettingsService } from "../services/SettingsService";
import type { TrashSnapshotStore } from "../services/TrashSnapshotStore";
import type { VaultTagIndex } from "../services/VaultTagIndex";
import type { CatalogCoverage, CatalogRefreshResult } from "../types/catalog";
import type { CatalogLibraryIndexesResult, CatalogTagFacet } from "../types/catalogView";
import { logContinuationFailure } from "../utils/continuationDiagnostics";
import { formatServiceError } from "../utils/serviceText";
import type { TagSummary } from "../utils/tagTree";
import { getCatalogReadStatusHeaders, hasCatalogReadBlocker } from "./CatalogReadStatusPresenter";
import { DelayedLoadingIndicator } from "./DelayedLoadingIndicator";
import { renderKnomoCardFlowHeaders } from "./KnomoFeed";
import { isNativeSidebarDocument, observeNativeMobileChrome } from "./MobileNativeEnvironment";
import { collapseOverlayDrawerForLeaf, getSideSplitForLeaf } from "./KnomoSidePanelController";
import {
	renderKnomoSidebarBody,
	renderKnomoSidebarBrand,
	renderSidebarStats,
	renderSidebarTags,
	syncSidebarNavButtons,
	syncSidebarTagGroupExpanded,
} from "./KnomoSidebar";
import { collectTagsFromCounts } from "./viewFilters";
import { isSidebarNav } from "./viewNavigation";
import type { SidebarNav } from "./viewNavigation";

export interface KnomoNavigatorSelectionState {
	activeNav: SidebarNav | null;
	activeTagKey: string | null;
}

export type KnomoNavigatorCommand =
	| { type: "nav"; nav: SidebarNav }
	| { type: "tag"; tag: string; tagKey: string };

export interface KnomoNavigatorViewDeps {
	settingsService: SettingsService;
	catalogReadService: CatalogReadService;
	vaultTagIndex: VaultTagIndex;
	trashStore: TrashSnapshotStore;
	getDailyScope: () => string | null;
	getDailyNotesStatus: () => DailyNotesStatus;
	getCatalogCoverage: () => CatalogCoverage | null;
	getSelectionState: () => KnomoNavigatorSelectionState;
	subscribeSelectionState: (listener: () => void) => () => void;
	executeNavigation: (command: KnomoNavigatorCommand) => Promise<boolean | void>;
	onManualRefresh: () => Promise<CatalogRefreshResult>;
	refreshTrashIfActive: () => Promise<boolean>;
	onOpenSettings?: () => void;
}

let nextNavigatorA11yId = 0;

/**
 * 宿主左侧「Knomo 导航」面板。
 * 仅复用 KnomoSidebar 内容区（统计、主导航、多级标签树、废纸篓），由宿主管理宽度、抽屉与切换器。
 */
export class KnomoNavigatorView extends ItemView {
	private readonly a11yIdPrefix = `knomo-navigator-${nextNavigatorA11yId += 1}`;
	private rootEl: HTMLElement | null = null;
	private statsEl: HTMLElement | null = null;
	private allTagsEl: HTMLElement | null = null;
	private trashCountEl: HTMLElement | null = null;
	private refreshActionEl: HTMLElement | null = null;
	private closed = false;
	private isRefreshing = false;
	private renderedTimeBuoyEnabled: boolean | null = null;
	private libraryIndexScope: string | null = null;
	private libraryIndexRun = 0;
	private libraryIndexRequest: Promise<void> | null = null;
	private libraryIndexPending = false;
	private libraryIndexError = false;
	private libraryIndexSnapshot: { scope: string; revision: number; value: NonNullable<CatalogLibraryIndexesResult["value"]> } | null = null;
	private sidebarTagContent: { facets: CatalogTagFacet[]; revision: number; tags: TagSummary[]; key: string } | null = null;
	private sidebarTagRender: { container: HTMLElement; key: string; contentKey?: string; firstChild: ChildNode | null } | null = null;
	private renderedTagRevision = -1;
	private expandedTagGroups = new Set<string>();
	private trashCountRefreshTimer: { win: Window; id: number } | null = null;
	private tagRenderFrame: { win: Window; id: number } | null = null;
	private visibilityCleanup: (() => void) | null = null;
	private lastObservedVisible = false;
	private loadingIndicator: DelayedLoadingIndicator | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly deps: KnomoNavigatorViewDeps,
	) {
		super(leaf);
		this.libraryIndexScope = deps.getDailyScope();
	}

	getViewType(): string {
		return KNOMO_NAVIGATOR_VIEW_TYPE;
	}

	getDisplayText(): string {
		return t("navigator.title");
	}

	getIcon(): string {
		return KNOMO_LOGO_ICON;
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		this.libraryIndexScope = this.deps.getDailyScope();
		this.contentEl.addClass("knomo-navigator-host");
		this.refreshActionEl = typeof this.addAction === "function"
			? this.addAction("refresh-cw", t("sidebar.refresh"), () => { void this.handleRefresh(); })
			: null;

		this.renderShell();

		this.register(this.deps.subscribeSelectionState(() => {
			if (this.closed) return;
			this.syncSelectionState();
		}));

		this.register(this.deps.settingsService.onChanged(() => {
			if (this.closed) return;
			const nextTimeBuoy = this.deps.settingsService.getSettings().timeBuoyEnabled;
			if (nextTimeBuoy !== this.renderedTimeBuoyEnabled) {
				this.renderShell();
				return;
			}
			this.syncSurfaceClasses();
		}));

		this.register(this.deps.trashStore.subscribe(() => {
			if (this.closed) return;
			const summary = this.deps.trashStore.getSummary();
			this.renderTrashCount();
			if (summary.status === "idle") {
				this.scheduleTrashCountRefresh();
			}
		}));

		let tagRevision = this.deps.vaultTagIndex.getSnapshot().revision;
		this.register(this.deps.vaultTagIndex.subscribe(() => {
			const snapshot = this.deps.vaultTagIndex.getSnapshot();
			if (snapshot.revision <= tagRevision || this.closed) return;
			tagRevision = snapshot.revision;
			if (this.tagRenderFrame !== null || !this.isPanelVisible()) return;
			const win = this.containerEl.win;
			const id = win.requestAnimationFrame(() => {
				if (this.tagRenderFrame?.id === id) {
					this.tagRenderFrame = null;
				}
				this.renderPublishedTags();
			});
			this.tagRenderFrame = { win, id };
		}));
		this.register(() => {
			this.clearTagRenderFrame();
		});

		const syncVisibility = () => {
			if (this.closed) return;
			this.syncSurfaceClasses();
			this.syncSelectionState();
			const visible = this.isPanelVisible();
			this.lastObservedVisible = visible;
			if (visible) {
				this.ensureDataReady();
			} else {
				this.clearLoadingIndicator();
			}
		};
		this.registerEvent(this.app.workspace.on("layout-change", syncVisibility));
		this.registerEvent(this.app.workspace.on("active-leaf-change", syncVisibility));
		this.bindWindowVisibilityObservers(syncVisibility);
		if (typeof this.containerEl.onWindowMigrated === "function") {
			this.register(this.containerEl.onWindowMigrated(() => {
				if (this.closed) return;
				this.bindWindowVisibilityObservers(syncVisibility);
				syncVisibility();
			}));
		}

		this.lastObservedVisible = this.isPanelVisible();
		if (this.lastObservedVisible) {
			this.ensureDataReady();
		}
	}

	async onClose(): Promise<void> {
		this.closed = true;
		this.libraryIndexRun += 1;
		this.libraryIndexPending = false;
		this.libraryIndexRequest = null;
		this.unbindWindowVisibilityObservers();
		this.clearTagRenderFrame();
		this.clearLoadingIndicator();
		this.loadingIndicator = null;
		this.clearTrashCountRefreshTimer();
		this.rootEl = null;
		this.statsEl = null;
		this.allTagsEl = null;
		this.trashCountEl = null;
		this.refreshActionEl = null;
		this.sidebarTagRender = null;
		this.contentEl.empty();
		this.contentEl.removeClass("knomo-navigator-host");
	}

	updateDailyScope(scope: string | null): void {
		if (this.closed || scope === this.libraryIndexScope) return;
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
		if (scope !== null && this.isPanelVisible()) {
			void this.refreshLibraryIndexes();
		}
	}

	refreshCatalogData(): Promise<void> {
		if (this.closed || this.libraryIndexScope == null) return Promise.resolve();
		this.libraryIndexPending = true;
		if (!this.isPanelVisible()) {
			this.lastObservedVisible = false;
			return Promise.resolve();
		}
		return this.refreshLibraryIndexes();
	}

	handleCatalogProgress(): void {
		if (this.closed || !this.isPanelVisible()) return;
		if (this.getPublishedLibraryIndexes() === null) {
			this.renderStats();
			this.renderTags();
		}
	}

	syncSelectionState(): void {
		if (this.closed || !this.rootEl) return;
		const selection = this.deps.getSelectionState();
		syncSidebarNavButtons(this.rootEl, selection.activeNav);
		this.renderTags();
	}

	private renderShell(): void {
		const previousScrollTop = this.rootEl?.scrollTop ?? 0;
		const timeBuoyEnabled = this.deps.settingsService.getSettings().timeBuoyEnabled;
		this.renderedTimeBuoyEnabled = timeBuoyEnabled;
		this.contentEl.empty();
		const root = this.contentEl.createDiv({ cls: "knomo-plugin knomo-navigator-view" });
		this.rootEl = root;
		this.syncSurfaceClasses();

		const header = root.createDiv({ cls: "knomo-sidebar-header" });
		renderKnomoSidebarBrand(header);

		const elements = renderKnomoSidebarBody(root, {
			timeBuoyEnabled,
			createHiddenText: (container, id, text) => {
				const fullId = `${this.a11yIdPrefix}-${id}`;
				container.createSpan({ cls: "knomo-visually-hidden", text, attr: { id: fullId } });
				return fullId;
			},
		});
		this.statsEl = elements.statsEl;
		this.allTagsEl = elements.allTagsEl;
		this.trashCountEl = elements.trashCountEl;
		this.sidebarTagRender = null;
		this.renderedTagRevision = -1;

		this.registerDomEvent(root, "click", (event) => {
			void this.handleClick(event);
		});

		this.syncSelectionState();
		this.renderStats();
		this.renderTags();
		this.renderTrashCount();
		if (previousScrollTop > 0) {
			root.scrollTop = previousScrollTop;
		}
	}

	private syncSurfaceClasses(): void {
		if (!this.rootEl) return;
		const doc = this.containerEl.doc;
		const reduced = this.deps.settingsService.getSettings().reduceGlassEffects === true;
		this.rootEl.toggleClass("is-sidebar-web-view", isNativeSidebarDocument(doc));
		this.rootEl.toggleClass("is-mobile-panel", Platform.isMobile);
		this.rootEl.toggleClass("knomo-reduce-glass", reduced);
	}

	private isPanelVisible(): boolean {
		if (this.closed) return false;
		const doc = this.containerEl.doc;
		if (doc?.visibilityState === "hidden") return false;
		if (typeof this.containerEl.isShown === "function" && !this.containerEl.isShown()) return false;
		const split = getSideSplitForLeaf(this.app.workspace, this.leaf);
		if (split && split.collapsed) return false;
		return true;
	}

	private ensureDataReady(): void {
		if (this.closed || !this.isPanelVisible()) return;
		this.renderStats();
		this.renderTags();
		this.renderTrashCount();
		if (this.libraryIndexPending || (!this.libraryIndexRequest && (this.getPublishedLibraryIndexes() === null || this.libraryIndexError))) {
			void this.refreshLibraryIndexes();
		}
		const trashStatus = this.deps.trashStore.getSummary().status;
		if (trashStatus === "idle" || trashStatus === "loading") {
			void this.deps.trashStore.ensureLoaded().catch((error: unknown) => {
				if (!this.closed) logContinuationFailure("navigator", "trash-load", error);
			});
		}
		if (this.deps.vaultTagIndex.getSnapshot().status !== "ready") {
			void this.deps.vaultTagIndex.ensureReady().then(() => {
				if (!this.closed && this.isPanelVisible()) this.renderPublishedTags();
			}).catch((error: unknown) => {
				if (!this.closed) logContinuationFailure("navigator", "tag-index", error);
			});
		}
	}

	private getPublishedLibraryIndexes(): NonNullable<CatalogLibraryIndexesResult["value"]> | null {
		const snapshot = this.libraryIndexSnapshot;
		return snapshot && snapshot.scope === this.libraryIndexScope ? snapshot.value : null;
	}

	private refreshLibraryIndexes(): Promise<void> {
		if (this.closed || this.libraryIndexScope == null) return Promise.resolve();
		this.libraryIndexPending = true;
		if (!this.isPanelVisible()) return Promise.resolve();
		if (this.libraryIndexRequest != null) return this.libraryIndexRequest;
		const operation = this.refreshLibraryIndexesUntilCurrent(this.libraryIndexScope).finally(() => {
			if (this.libraryIndexRequest !== operation) return;
			this.libraryIndexRequest = null;
			if (this.libraryIndexPending && this.isPanelVisible()) return this.refreshLibraryIndexes();
		});
		this.libraryIndexRequest = operation;
		return operation;
	}

	private async refreshLibraryIndexesUntilCurrent(scope: string): Promise<void> {
		while (this.libraryIndexPending && !this.closed && this.isPanelVisible()) {
			const run = this.libraryIndexRun;
			const canRead = () => run === this.libraryIndexRun && !this.closed && this.isPanelVisible();
			this.libraryIndexPending = false;
			let result: CatalogLibraryIndexesResult | null = null;
			let failed = false;
			try {
				result = await this.deps.catalogReadService.getLibraryIndexes(canRead);
			} catch {
				failed = true;
			}
			if (run !== this.libraryIndexRun || this.closed) return;
			if (!this.isPanelVisible()) {
				this.libraryIndexPending = true;
				return;
			}
			if (result?.complete && !result.invalidated && result.value && result.coverage.kind === "complete") {
				if (result.value === this.libraryIndexSnapshot?.value && !this.libraryIndexError) continue;
				this.libraryIndexSnapshot = { scope, revision: result.catalogRevision, value: result.value };
				this.libraryIndexError = false;
			} else if (failed && !this.libraryIndexPending) {
				this.libraryIndexError = true;
			} else if (this.getPublishedLibraryIndexes() !== null) {
				continue;
			}
			this.renderStats();
			this.renderTags();
		}
	}

	private getCatalogBlocker() {
		if (this.libraryIndexScope == null || !this.deps.getDailyNotesStatus().enabled) {
			return [{ type: "summary" as const, text: t("service.dailyNotesDisabled") }];
		}
		const coverage = this.deps.getCatalogCoverage();
		const status = coverage != null
			? this.deps.catalogReadService.getDefaultFeedWaitStatus(coverage)
			: { content: "ready" as const, catalog: "complete" as const, projection: "ready" as const };
		return hasCatalogReadBlocker(status, coverage) ? getCatalogReadStatusHeaders({ status, coverage }) : null;
	}

	private renderStats(): void {
		if (!this.statsEl || this.closed) return;
		const stats = this.getPublishedLibraryIndexes()?.summary ?? null;
		const waiting = stats === null && !this.libraryIndexError && this.getCatalogBlocker() === null;
		const metrics: [string, string][] = [
			[stats === null ? "—" : String(stats.memoCount), t("stats.notes")],
			[stats === null ? "—" : String(stats.tagCount), t("stats.tags")],
			[stats === null ? "—" : stats.imageCount > 0 ? String(stats.imageCount) : String(stats.wordCount),
				stats !== null && stats.imageCount > 0 ? t("stats.images") : t("stats.words")],
		];
		this.statsEl.toggleClass("is-loading", waiting);
		if (waiting && !this.statsEl.hasAttribute("aria-busy")) this.statsEl.setAttr("aria-busy", "true");
		else if (!waiting) this.statsEl.removeAttribute("aria-busy");
		renderSidebarStats(this.statsEl, metrics);
	}

	private renderPublishedTags(): void {
		if (this.closed || !this.rootEl || !this.isPanelVisible()
			|| this.renderedTagRevision === this.deps.vaultTagIndex.getSnapshot().revision) {
			return;
		}
		this.renderTags();
	}

	private renderTags(): void {
		if (!this.allTagsEl || this.closed) return;
		const scrollTop = this.rootEl?.scrollTop ?? 0;
		const snapshot = this.deps.vaultTagIndex.getSnapshot();
		this.renderedTagRevision = snapshot.revision;
		const selection = this.deps.getSelectionState();
		const facets = this.getPublishedLibraryIndexes()?.facets;
		const blocker = facets === undefined ? this.getCatalogBlocker() : null;
		const waiting = facets === undefined && !this.libraryIndexError && blocker === null;
		const visibleLoading = waiting && this.revealLoadingAfterDelay(`tags:${this.libraryIndexRun}`);
		if (!waiting) this.clearLoadingIndicator();

		if (facets !== undefined && (this.sidebarTagContent?.facets !== facets || this.sidebarTagContent.revision !== snapshot.revision)) {
			const tags = collectTagsFromCounts(
				new Map(facets.map((facet) => [facet.key, facet.count])),
				snapshot.displayByKey,
				new Map(facets.map((facet) => [facet.key, facet.label])),
			);
			this.sidebarTagContent = { facets, revision: snapshot.revision, tags, key: JSON.stringify(tags) };
		}
		const content = facets === undefined ? null : this.sidebarTagContent;
		const key = JSON.stringify([selection.activeTagKey, [...this.expandedTagGroups], this.libraryIndexError, blocker, visibleLoading, getKnomoLocale()]);
		const previous = this.sidebarTagRender;
		if (previous?.container === this.allTagsEl && previous.key === key && previous.contentKey === content?.key
			&& previous.firstChild === this.allTagsEl.firstChild) {
			return;
		}
		if (content == null) {
			if (!waiting) this.allTagsEl.removeAttribute("aria-busy");
			else this.allTagsEl.setAttr("aria-busy", "true");
			this.allTagsEl.empty();
			if (blocker !== null) {
				renderKnomoCardFlowHeaders(this.allTagsEl, blocker);
			} else if (this.libraryIndexError) {
				this.renderTagIndexFailure();
			} else if (visibleLoading) {
				const skeleton = this.allTagsEl.createDiv({
					cls: "knomo-tag-loading",
					attr: { role: "status", "aria-live": "polite", "aria-label": t("loading.label") },
				});
				for (let index = 0; index < 3; index += 1) {
					skeleton.createDiv({ cls: "knomo-loading-line is-short", attr: { "aria-hidden": "true" } });
				}
			} else {
				this.allTagsEl.createDiv({ cls: "knomo-muted-text" });
			}
			this.sidebarTagRender = { container: this.allTagsEl, key, firstChild: this.allTagsEl.firstChild };
			return;
		}
		this.allTagsEl.removeAttribute("aria-busy");
		renderSidebarTags(this.allTagsEl, content.tags, {
			activeTagKey: selection.activeTagKey,
			expandedTagGroups: this.expandedTagGroups,
			emptyText: t("tags.empty"),
		});
		if (this.libraryIndexError) this.renderTagIndexFailure();
		this.sidebarTagRender = { container: this.allTagsEl, key, contentKey: content.key, firstChild: this.allTagsEl.firstChild };
		if (this.rootEl && scrollTop > 0) {
			this.rootEl.scrollTop = scrollTop;
		}
	}

	private renderTagIndexFailure(): void {
		if (!this.allTagsEl) return;
		const feedback = this.allTagsEl.createDiv({
			cls: "knomo-sidebar-updating",
			text: t("loading.tagsFailed"),
			attr: { role: "status", "aria-live": "polite" },
		});
		const retry = feedback.createEl("button", {
			cls: "knomo-inline-button",
			text: t("settings.attention.retry"),
			attr: { type: "button" },
		});
		retry.addEventListener("click", (event) => {
			event.stopPropagation();
			void this.refreshLibraryIndexes();
		});
	}

	private renderTrashCount(): void {
		if (!this.trashCountEl || this.closed) return;
		const summary = this.deps.trashStore.getSummary();
		const error = summary.error === null ? null : formatServiceError(new Error(summary.error), t("error.trashLoadFailed"));
		const count = summary.count;
		this.trashCountEl.setText(error ? "!" : count === null ? "—" : count > 0 ? String(count) : "");
		this.trashCountEl.toggleAttribute("hidden", count === 0 && !error);
		if (summary.status === "loading") this.trashCountEl.setAttr("aria-busy", "true");
		else this.trashCountEl.removeAttribute("aria-busy");
		if (error) this.trashCountEl.setAttr("aria-label", error);
		else this.trashCountEl.removeAttribute("aria-label");
	}

	private bindWindowVisibilityObservers(syncVisibility: () => void): void {
		this.unbindWindowVisibilityObservers();
		this.clearTagRenderFrame();
		this.clearLoadingIndicator();
		this.loadingIndicator = null;
		this.clearTrashCountRefreshTimer();

		const doc = this.containerEl.doc;
		const win = this.containerEl.win as (Window & { ResizeObserver?: typeof ResizeObserver }) | undefined;
		doc?.addEventListener?.("visibilitychange", syncVisibility);
		win?.addEventListener?.("focus", syncVisibility);
		const releaseNativeEnv = observeNativeMobileChrome(doc, syncVisibility);
		let resizeObserver: ResizeObserver | null = null;
		if (win?.ResizeObserver) {
			resizeObserver = new win.ResizeObserver(() => {
				if (this.closed) return;
				const nextVisible = this.isPanelVisible();
				if (nextVisible === this.lastObservedVisible && !(nextVisible && this.libraryIndexPending)) return;
				this.lastObservedVisible = nextVisible;
				syncVisibility();
			});
			resizeObserver.observe(this.containerEl);
		}
		this.visibilityCleanup = () => {
			doc?.removeEventListener?.("visibilitychange", syncVisibility);
			win?.removeEventListener?.("focus", syncVisibility);
			releaseNativeEnv();
			resizeObserver?.disconnect();
		};
	}

	private unbindWindowVisibilityObservers(): void {
		this.visibilityCleanup?.();
		this.visibilityCleanup = null;
	}

	private clearTagRenderFrame(): void {
		if (this.tagRenderFrame !== null) {
			this.tagRenderFrame.win.cancelAnimationFrame(this.tagRenderFrame.id);
			this.tagRenderFrame = null;
		}
	}

	private clearTrashCountRefreshTimer(): void {
		if (this.trashCountRefreshTimer !== null) {
			this.trashCountRefreshTimer.win.clearTimeout(this.trashCountRefreshTimer.id);
			this.trashCountRefreshTimer = null;
		}
	}

	private scheduleTrashCountRefresh(): void {
		if (this.closed || !this.isPanelVisible()) return;
		this.clearTrashCountRefreshTimer();
		const win = this.containerEl.win;
		const id = win.setTimeout(() => {
			if (this.trashCountRefreshTimer?.id === id) {
				this.trashCountRefreshTimer = null;
			}
			if (!this.closed && this.isPanelVisible()) {
				void this.deps.trashStore.ensureLoaded().catch((error: unknown) => {
					if (!this.closed) logContinuationFailure("navigator", "trash-refresh", error);
				});
			}
		}, 100);
		this.trashCountRefreshTimer = { win, id };
	}

	private async handleClick(event: MouseEvent): Promise<void> {
		const target = event.target as Element | null;
		if (!target || typeof target.closest !== "function" || this.closed) return;

		const tagToggleEl = target.closest<HTMLElement>("[data-tag-toggle]");
		if (tagToggleEl !== null) {
			const tagKey = tagToggleEl.getAttr("data-tag-toggle");
			if (tagKey) {
				this.toggleTagGroup(tagKey, tagToggleEl);
			}
			return;
		}

		const tagEl = target.closest<HTMLElement>("[data-tag]");
		if (tagEl !== null) {
			const tag = tagEl.getAttr("data-tag");
			const tagKey = tagEl.getAttr("data-tag-key");
			if (tag && tagKey) {
				const applied = (await this.deps.executeNavigation({ type: "tag", tag, tagKey })) !== false;
				if (applied && !this.closed) {
					this.collapseDrawerIfOverlay();
					this.syncSelectionState();
				}
			}
			return;
		}

		const navEl = target.closest<HTMLElement>("[data-nav]");
		if (navEl !== null) {
			const nav = navEl.getAttr("data-nav");
			if (isSidebarNav(nav)) {
				if (nav === "time-buoy" && !this.deps.settingsService.getSettings().timeBuoyEnabled) {
					new Notice(t("command.timeBuoyDisabled"));
					return;
				}
				const applied = (await this.deps.executeNavigation({ type: "nav", nav })) !== false;
				if (applied && !this.closed) {
					this.collapseDrawerIfOverlay();
					this.syncSelectionState();
				}
			}
			return;
		}

		const actionEl = target.closest<HTMLElement>("[data-action]");
		if (actionEl !== null && actionEl.getAttr("data-action") === "open-settings") {
			this.collapseDrawerIfOverlay();
			this.deps.onOpenSettings?.();
		}
	}

	private toggleTagGroup(tagKey: string, toggleEl: HTMLElement): void {
		const expanded = !this.expandedTagGroups.has(tagKey);
		if (expanded) this.expandedTagGroups.add(tagKey);
		else this.expandedTagGroups.delete(tagKey);
		const node = toggleEl.closest<HTMLElement>(".knomo-tag-node");
		if (node !== null) {
			syncSidebarTagGroupExpanded(node, toggleEl, expanded);
		} else {
			this.renderTags();
		}
	}

	private collapseDrawerIfOverlay(): void {
		if (collapseOverlayDrawerForLeaf(this.app.workspace, this.leaf, this.containerEl.doc)) {
			this.lastObservedVisible = false;
			this.clearLoadingIndicator();
		}
	}

	private async handleRefresh(): Promise<void> {
		if (this.closed || this.isRefreshing) return;
		this.isRefreshing = true;
		this.syncRefreshActionState();
		try {
			const refreshedTrash = await this.deps.refreshTrashIfActive();
			if (this.closed) return;
			if (refreshedTrash) {
				void this.refreshLibraryIndexes();
				return;
			}
			const result = await this.deps.onManualRefresh();
			if (this.closed) return;
			void this.refreshLibraryIndexes();
			if (this.deps.trashStore.getSummary().status === "error") {
				this.deps.trashStore.invalidate();
				void this.deps.trashStore.ensureLoaded().catch(() => undefined);
			}
			if (result.failed > 0) {
				new Notice(t("notice.refreshFailedCount", { count: result.failed }));
				return;
			}
			if (result.created > 0 || result.updated > 0 || result.deleted > 0) {
				new Notice(t("notice.refreshComplete", { created: result.created, updated: result.updated, deleted: result.deleted }));
				return;
			}
			new Notice(t("notice.upToDate"));
		} catch (error) {
			if (this.closed) return;
			new Notice(formatServiceError(error, t("error.refreshFailed")));
		} finally {
			this.isRefreshing = false;
			this.syncRefreshActionState();
		}
	}

	private syncRefreshActionState(): void {
		if (!this.refreshActionEl) return;
		this.refreshActionEl.toggleClass("is-loading", this.isRefreshing);
		if (this.isRefreshing) this.refreshActionEl.setAttr("aria-busy", "true");
		else this.refreshActionEl.removeAttribute("aria-busy");
	}

	private revealLoadingAfterDelay(key: string): boolean {
		if (!this.isPanelVisible()) {
			this.clearLoadingIndicator();
			return false;
		}
		const indicator = this.loadingIndicator ??= new DelayedLoadingIndicator({
			scheduleTask: (callback, delayMs) => this.containerEl.win.setTimeout(callback, delayMs),
			cancelTask: (taskId) => this.containerEl.win.clearTimeout(taskId),
		});
		return indicator.pending(key, () => {
			if (!this.closed) this.renderTags();
		});
	}

	private clearLoadingIndicator(): void {
		this.loadingIndicator?.clear();
	}
}
