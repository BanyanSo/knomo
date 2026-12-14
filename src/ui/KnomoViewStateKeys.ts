import type { RecordStatsSnapshot, RecordStatsView } from "../services/RecordStatsService";
import { formatDatePart } from "../utils/date";
import { getMemoListStateKey } from "./MemoRenderRevision";
import type { CardFlowHeader, CardFlowPresentation } from "./KnomoCardFlowPresenter";
import type { RecordStatsSearchFilter, ScopeFilter, SearchDateFilter } from "./viewFilters";
import { getRecordStatsSearchFilterKey } from "./viewFilters";
import type { SidebarNav } from "./viewNavigation";
import type { CatalogCoverage } from "../types/catalog";
import type { FavoriteSort } from "../types/favorite";
import { getSearchSourceKey, type SearchSourceContext } from "./SearchSourceScope";
import type { AcceptedSearch } from "./SearchSession";

export function catalogCoverageKey(coverage: CatalogCoverage | null): string {
	return JSON.stringify(coverage == null ? null : [coverage.kind, coverage.configurationComplete, coverage.coveredFromDate, coverage.pendingFileCount, coverage.coveredFileCount, coverage.totalFileCount]);
}

export type CardFlowChangeIntent = "content-change" | "view-scope-change";

interface CardFlowViewStateKeyOptions {
	activeNav: SidebarNav;
	scopeFilter: ScopeFilter;
	activeTagKey: string | null;
	searchQuery: string;
	searchDateFilter: SearchDateFilter | null;
	recordStatsSearchFilter: RecordStatsSearchFilter | null;
	favoriteSort?: FavoriteSort;
}

interface CardFlowStateKeyOptions {
	presentationContextKey?: string;
	activeNav: SidebarNav;
	recordStatsSnapshot: RecordStatsSnapshot;
	recordStatsView: RecordStatsView;
	recordStatsSelectedDate: Date;
	today: Date;
	presentation: CardFlowPresentation;
}

export function getStateKey(parts: readonly (string | number)[]): string {
	return parts.map((part) => {
		const value = String(part);
		return `${value.length}:${value}`;
	}).join("");
}

export function getCardFlowFoldScope(current: SearchSourceContext, result: AcceptedSearch | null,
	browse?: { selectedDate?: string | null; acceptedBatchId?: number | null }): string | null {
	if (current.activeNav === "shuffleDay") return browse?.selectedDate ? getStateKey(["shuffle-day", browse.selectedDate]) : null;
	if (current.activeNav === "random") {
		if (browse?.selectedDate) return getStateKey(["random-day", browse.selectedDate]);
		return browse?.acceptedBatchId != null ? getStateKey(["random", browse.acceptedBatchId]) : null;
	}
	if (!["all", "favorites", "review"].includes(current.activeNav ?? "all") || current.recordStatsSearchFilter?.type === "things") return null;
	const sourceKey = getSearchSourceKey(current);
	if (result?.source && getSearchSourceKey(result.source) !== sourceKey || result?.terms.length) return null;
	const date = result?.searchDate;
	const search = date?.kind === "range" ? [date.fromDate, date.toDate] : date ? [date.fromMonthDay, date.toMonthDay] : null;
	// 首页近期窗口的起点不属于筛选条件。相对日期只取已接收的值，避免跨午夜提前换列表。
	const filter = result?.filter;
	const period = current.activeNav === "review" || current.scopeFilter === "anniversary"
		? [filter?.toDate, filter?.monthDay, filter?.dayOfMonth, filter?.excludeDate]
		: ["week", "month", "last-month", "last-7", "last-30"].includes(current.scopeFilter)
			? [filter?.fromDate, filter?.toDate] : null;
	return JSON.stringify([sourceKey, search, period]);
}

export function getCardFlowViewStateKey(options: CardFlowViewStateKeyOptions): string {
	return getStateKey([
		options.activeNav,
		options.scopeFilter,
		options.activeTagKey ?? "",
		options.searchQuery.trim().toLowerCase(),
		options.searchDateFilter ?? "",
		getRecordStatsSearchFilterKey(options.recordStatsSearchFilter),
		options.favoriteSort ?? "",
	]);
}

export function getCardFlowChangeIntent(
	previousViewStateKey: string,
	options: CardFlowViewStateKeyOptions,
): CardFlowChangeIntent {
	return getChangeIntent(previousViewStateKey, getCardFlowViewStateKey(options));
}

export function getCardFlowStateKey(options: CardFlowStateKeyOptions): string {
	if (options.activeNav === "record-stats") {
		const renderState = options.recordStatsSnapshot.state === "idle"
			? "loading"
			: options.recordStatsSnapshot.state;
		return getStateKey([
			"record-stats",
			renderState,
			options.recordStatsSnapshot.error ?? "",
			options.recordStatsSnapshot.updating ? "updating" : "settled",
			options.recordStatsSnapshot.valid ? "valid" : "stale",
			options.recordStatsView,
			formatDatePart(options.recordStatsSelectedDate),
			formatDatePart(options.today),
		]);
	}
	if (options.presentation.type === "empty") {
		return getStateKey(["empty", options.presentation.title, options.presentation.description,
			String(options.presentation.loading === true),
			getCardFlowHeadersStateKey(options.presentation.headers ?? [])]);
	}
	return getStateKey([
		"items",
		options.presentationContextKey ?? "",
		options.presentation.mode,
		String(options.presentation.loading === true),
		getCardFlowHeadersStateKey(options.presentation.headers),
		getMemoListStateKey(options.presentation.memos),
	]);
}

function getChangeIntent(previousViewStateKey: string, currentViewStateKey: string): CardFlowChangeIntent {
	return previousViewStateKey === currentViewStateKey
		? "content-change"
		: "view-scope-change";
}

function getCardFlowHeadersStateKey(headers: readonly CardFlowHeader[]): string {
	return headers.map((header) => {
		if (header.type === "result-summary") return getStateKey([header.type, JSON.stringify(header.summary)]);
		if (header.type === "summary") {
			return getStateKey([header.type, header.text, header.action?.label ?? "", header.action?.action ?? ""]);
		}
		if (header.type === "random-toolbar") {
			return getStateKey([header.type, JSON.stringify(header.summary)]);
		}
		if (header.type === "trash-toolbar") return getStateKey([header.type, header.count, String(header.busy)]);
		if (header.type === "random-day") return getStateKey([header.type, header.selectedDate, JSON.stringify(header.stats)]);
		return getStateKey([
			header.type,
			header.selectedDate,
			header.stats.memoCount,
			header.stats.wordCount,
			header.stats.tagCount,
			header.stats.imageCount,
			header.stats.linkCount,
		]);
	}).join("");
}
