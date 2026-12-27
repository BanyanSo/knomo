import type { SidebarNav } from "./viewNavigation";
import { SearchSession } from "./SearchSession";
import { buildSearchSourceScope } from "./SearchSourceScope";
import type { RecordStatsSearchFilter, ScopeFilter, SearchDateFilter } from "./viewFilters";

export interface KnomoViewStateTransitionEffects {
	closeScopeMenu?: boolean;
	clearCardMenu?: boolean;
}

interface SetScopeResult extends KnomoViewStateTransitionEffects {
	type: "already-active" | "changed";
}

interface SearchStateResult extends KnomoViewStateTransitionEffects {
	type: "changed";
}

interface SidebarNavResult extends KnomoViewStateTransitionEffects {
	type: "already-default" | "changed";
	clearRandomReunion: boolean;
	reloadCatalogQuery: boolean;
	refreshRandomReunion: boolean;
	loadTrashMemos: boolean;
	prepareRecordStats: boolean;
	clearShuffleDay: boolean;
	refreshShuffleDay: boolean;
}

interface ReturnFromRecordStatsResult extends KnomoViewStateTransitionEffects {
	type: "inactive" | "returned";
	returnedNav: Exclude<SidebarNav, "record-stats"> | null;
	reloadCatalogQuery: boolean;
	refreshRandomReunionIfEmpty: boolean;
	loadTrashMemos: boolean;
	refreshShuffleDayIfEmpty: boolean;
}

interface ResetToAllNotesResult extends KnomoViewStateTransitionEffects {
	type: "already-default" | "changed";
	reloadCatalogQuery: boolean;
}

interface ClearScopedFiltersResult extends KnomoViewStateTransitionEffects {
	type: "already-clear" | "changed";
	mode: "record-stats" | "collection" | "all";
	reloadCatalogQuery: boolean;
}

interface RecordStatsReturnState {
	activeNav: Exclude<SidebarNav, "record-stats">;
	scopeFilter: ScopeFilter;
	searchQuery: string;
	searchDateFilter: SearchDateFilter | null;
	recordStatsSearchFilter: RecordStatsSearchFilter | null;
	activeTag: string | null;
	activeTagKey: string | null;
}

export class KnomoViewStateController {
	activeNav: SidebarNav = "all";
	scopeFilter: ScopeFilter = "all";
	readonly search = new SearchSession();
	get searchQuery(): string { return this.search.applied.input; }
	set searchQuery(query: string) { this.search.updateDraft(query); this.search.submit(); }
	get searchDateFilter(): SearchDateFilter | null { return this.search.applied.shortcut; }
	set searchDateFilter(filter: SearchDateFilter | null) {
		this.search.applied.shortcut = filter;
		if (filter !== null || this.search.applied.dateOrigin === "shortcut") {
			this.search.applied.date = null;
			this.search.applied.dateRange = undefined;
			this.search.applied.dateOrigin = filter === null ? null : "shortcut";
		}
	}
	recordStatsSearchFilter: RecordStatsSearchFilter | null = null;
	activeTag: string | null = null;
	activeTagKey: string | null = null;
	mobileDrawerOpen = false;
	desktopSearchOpen = false;
	compactSearchOpen = false;

	private recordStatsReturnState: RecordStatsReturnState | null = null;

	isDefaultListState(): boolean {
		return this.activeNav === "all"
			&& this.activeTagKey === null
			&& this.scopeFilter === "all"
			&& this.searchQuery.trim().length === 0
			&& this.searchDateFilter === null
			&& this.recordStatsSearchFilter === null;
	}

	setScope(scope: ScopeFilter): SetScopeResult {
		if (this.activeNav === "things" && ["week", "month", "last-month", "last-7", "last-30"].includes(scope)) {
			this.setSearchDateFilter(scope as SearchDateFilter);
			return { type: "changed", closeScopeMenu: true };
		}
		if (
			this.activeNav === "all" &&
			this.activeTagKey === null &&
			this.scopeFilter === scope &&
			this.searchQuery.trim().length === 0 &&
			this.searchDateFilter === null &&
			this.recordStatsSearchFilter === null
		) {
			this.mobileDrawerOpen = false;
			this.desktopSearchOpen = false;
			return { type: "already-active", closeScopeMenu: true };
		}
		this.clearDesktopSearchState();
		this.scopeFilter = scope;
		this.clearActiveTag();
		this.activeNav = "all";
		this.mobileDrawerOpen = false;
		this.desktopSearchOpen = false;
		return { type: "changed", closeScopeMenu: true };
	}

	setSearchQuery(query: string): SearchStateResult {
		if (query !== this.search.draft.text) this.search.updateDraft(query);
		if (!this.search.submit()) return { type: "changed" };
		if (this.preservesSearchSource()) return { type: "changed", clearCardMenu: true };
		if (query.trim().length > 0 || this.searchDateFilter !== null || this.recordStatsSearchFilter !== null) {
			this.clearActiveTag();
			this.activeNav = "all";
			this.scopeFilter = "all";
		}
		this.activeNav = "all";
		return { type: "changed", clearCardMenu: true };
	}

	setSearchDateFilter(filter: SearchDateFilter): SearchStateResult {
		if (!this.search.toggleShortcut(filter)) return { type: "changed" };
		if (this.preservesSearchSource()) {
			this.desktopSearchOpen = false;
			this.compactSearchOpen = false;
			return { type: "changed", clearCardMenu: true };
		}
		this.clearActiveTag();
		this.activeNav = "all";
		this.scopeFilter = "all";
		this.desktopSearchOpen = false;
		this.compactSearchOpen = false;
		return { type: "changed", clearCardMenu: true };
	}

	setSidebarNav(nav: SidebarNav): SidebarNavResult {
		if (nav === "all" && this.isDefaultListState()) {
			this.mobileDrawerOpen = false;
			return {
				type: "already-default",
				closeScopeMenu: true,
				clearCardMenu: true,
				clearRandomReunion: false,
				reloadCatalogQuery: false,
				refreshRandomReunion: false,
				loadTrashMemos: false,
				prepareRecordStats: false,
				clearShuffleDay: false,
				refreshShuffleDay: false,
			};
		}
		const previousNav = this.activeNav;
		if (nav === "record-stats" && previousNav !== "record-stats") {
			this.recordStatsReturnState = {
				activeNav: previousNav,
				scopeFilter: this.scopeFilter,
				searchQuery: this.searchQuery,
				searchDateFilter: this.searchDateFilter,
				recordStatsSearchFilter: this.recordStatsSearchFilter,
				activeTag: this.activeTag,
				activeTagKey: this.activeTagKey,
			};
		} else if (nav !== "record-stats") {
			this.recordStatsReturnState = null;
		}
		if (nav === "favorites" && previousNav === "favorites") {
			// 重开拾星集时保留当前筛选，供文件恢复和重试。
		} else if (nav !== "things" || (previousNav !== "all" && previousNav !== "things") || this.recordStatsSearchFilter !== null) {
			this.clearDesktopSearchState();
			this.clearActiveTag();
		} else if (["week", "month", "last-month", "last-7", "last-30"].includes(this.scopeFilter)) {
			this.searchDateFilter ??= this.scopeFilter as SearchDateFilter;
		}
		this.activeNav = nav;
		this.scopeFilter = "all";
		this.mobileDrawerOpen = false;
		return {
			type: "changed",
			closeScopeMenu: true,
			clearCardMenu: true,
			clearRandomReunion: false,
			clearShuffleDay: false,
			reloadCatalogQuery: nav === "favorites" || nav === "things" || nav === "review" || nav === "all",
			refreshRandomReunion: nav === "random",
			refreshShuffleDay: nav === "shuffleDay" && previousNav !== "shuffleDay",
			loadTrashMemos: nav === "trash",
			prepareRecordStats: nav === "record-stats",
		};
	}

	returnFromRecordStats(): ReturnFromRecordStatsResult {
		if (this.activeNav !== "record-stats") {
			return {
				type: "inactive",
				returnedNav: null,
				reloadCatalogQuery: false,
				refreshRandomReunionIfEmpty: false,
				loadTrashMemos: false,
				refreshShuffleDayIfEmpty: false,
			};
		}
		const returnState = this.recordStatsReturnState ?? {
			activeNav: "all",
			scopeFilter: "all",
			searchQuery: "",
			searchDateFilter: null,
			recordStatsSearchFilter: null,
			activeTag: null,
			activeTagKey: null,
		} satisfies RecordStatsReturnState;
		this.recordStatsReturnState = null;
		this.activeNav = returnState.activeNav;
		this.scopeFilter = returnState.scopeFilter;
		this.searchQuery = returnState.searchQuery;
		this.searchDateFilter = returnState.searchDateFilter;
		this.recordStatsSearchFilter = returnState.recordStatsSearchFilter;
		this.activeTag = returnState.activeTag;
		this.activeTagKey = returnState.activeTagKey;
		this.mobileDrawerOpen = false;
		this.desktopSearchOpen = false;
		this.compactSearchOpen = false;
		return {
			type: "returned",
			returnedNav: returnState.activeNav,
			closeScopeMenu: true,
			clearCardMenu: true,
			reloadCatalogQuery: returnState.activeNav === "favorites" || returnState.activeNav === "things" || returnState.activeNav === "review",
			refreshRandomReunionIfEmpty: returnState.activeNav === "random",
			loadTrashMemos: returnState.activeNav === "trash",
			refreshShuffleDayIfEmpty: returnState.activeNav === "shuffleDay",
		};
	}

	resetToAllNotes(): ResetToAllNotesResult {
		const isAlreadyDefault = this.isDefaultListState();
		this.clearDesktopSearchState();
		this.clearActiveTag();
		this.activeNav = "all";
		this.scopeFilter = "all";
		this.mobileDrawerOpen = false;
		this.desktopSearchOpen = false;
		this.compactSearchOpen = false;
		return {
			type: isAlreadyDefault ? "already-default" : "changed",
			reloadCatalogQuery: !isAlreadyDefault,
			closeScopeMenu: true,
			clearCardMenu: true,
		};
	}

	clearScopedFilters(): ClearScopedFiltersResult {
		if (this.recordStatsSearchFilter !== null) {
			if (!this.search.hasConditions) {
				return {
					type: "already-clear",
					mode: "record-stats",
					reloadCatalogQuery: false,
					closeScopeMenu: true,
					clearCardMenu: true,
				};
			}
			this.search.reset();
			this.desktopSearchOpen = false;
			this.compactSearchOpen = false;
			return {
				type: "changed",
				mode: "record-stats",
				reloadCatalogQuery: true,
				closeScopeMenu: true,
				clearCardMenu: true,
			};
		}
		if (this.activeNav === "things" || this.activeNav === "favorites") {
			const hasAdditional = this.search.hasConditions || this.activeTagKey !== null;
			if (!hasAdditional) {
				return {
					type: "already-clear",
					mode: "collection",
					reloadCatalogQuery: false,
					closeScopeMenu: true,
					clearCardMenu: true,
				};
			}
			this.search.reset();
			this.clearActiveTag();
			this.mobileDrawerOpen = false;
			this.desktopSearchOpen = false;
			this.compactSearchOpen = false;
			return {
				type: "changed",
				mode: "collection",
				reloadCatalogQuery: true,
				closeScopeMenu: true,
				clearCardMenu: true,
			};
		}
		const reset = this.resetToAllNotes();
		return {
			type: reset.type === "already-default" ? "already-clear" : "changed",
			mode: "all",
			reloadCatalogQuery: reset.reloadCatalogQuery,
			closeScopeMenu: reset.closeScopeMenu,
			clearCardMenu: reset.clearCardMenu,
		};
	}

	clearDesktopSearchState(): void {
		this.search.reset();
		this.recordStatsSearchFilter = null;
	}

	getSearchSourceContext() {
		return {
			activeNav: this.activeNav, scopeFilter: this.scopeFilter,
			activeTag: this.activeTag, activeTagKey: this.activeTagKey,
			recordStatsSearchFilter: this.recordStatsSearchFilter,
		};
	}

	getSearchSource(today = new Date()) {
		return buildSearchSourceScope(this.getSearchSourceContext(), today);
	}

	private preservesSearchSource(): boolean {
		return this.activeNav === "things" || this.activeNav === "favorites"
			|| this.recordStatsSearchFilter !== null || (this.activeNav === "all" && this.scopeFilter === "referenced");
	}

	clearActiveTag(): void {
		this.activeTag = null;
		this.activeTagKey = null;
	}
}
