import { ItemView, Platform, setIcon } from "obsidian";
import type { WorkspaceLeaf } from "obsidian";

import { KNOMO_QUICK_FILTER_VIEW_TYPE } from "../constants";
import { KNOMO_SEARCH_ICON } from "../icons";
import { t } from "../i18n";
import type { SettingsService } from "../services/SettingsService";
import type { SearchDate } from "../types/search";
import { isNativeSidebarDocument, observeNativeMobileChrome } from "./MobileNativeEnvironment";
import { collapseOverlayDrawerForLeaf } from "./KnomoSidePanelController";
import type { AppliedSearch, AcceptedSearch, SearchSession } from "./SearchSession";
import {
	formatTagFilterText,
	getRecordStatsSearchFilterLabel,
	getScopeLabel,
	getSearchDateLabel,
	type RecordStatsSearchFilter,
	type ScopeFilter,
	type SearchDateFilter,
} from "./viewFilters";
import { SEARCH_DATE_OPTIONS, type SidebarNav } from "./viewNavigation";

export type QuickFilterContentScope = "no-tag" | "with-link" | "with-image" | "referenced";

export type KnomoQuickFilterCommand =
	| { type: "search"; query: string }
	| { type: "date"; filter: SearchDateFilter }
	| { type: "anniversary" }
	| { type: "scope"; scope: QuickFilterContentScope }
	| { type: "clear" };

export interface KnomoQuickFilterState {
	hasTargetView: boolean;
	appliedQuery: string;
	activeDateFilter: SearchDateFilter | null;
	activeScope: QuickFilterContentScope | "anniversary" | null;
	contextLabel: string | null;
	summaryText: string | null;
	canClear: boolean;
	pending: boolean;
	failed: boolean;
	busy: boolean;
}

export interface KnomoQuickFilterSnapshotInput {
	activeNav: SidebarNav;
	scopeFilter: ScopeFilter;
	activeTag: string | null;
	activeTagKey: string | null;
	recordStatsSearchFilter: RecordStatsSearchFilter | null;
	mobileSearchOpen: boolean;
	mobileSearchCollection?: "things" | "favorites";
	session: Pick<SearchSession, "applied" | "result" | "requestStatus" | "hasConditions">;
	queryPending: boolean;
	queryFailed: boolean;
	busy: boolean;
	favoriteStarredSort?: boolean;
}

export interface KnomoQuickFilterViewDeps {
	settingsService: SettingsService;
	getFilterState: () => KnomoQuickFilterState;
	subscribeFilterState: (listener: () => void) => () => void;
	executeFilter: (command: KnomoQuickFilterCommand) => Promise<boolean | void>;
}

interface ContentScopeOption {
	scope: QuickFilterContentScope;
	labelKey: "filter.noTag" | "filter.withLink" | "filter.withImage" | "filter.referenced";
	icon: string;
}

const CONTENT_SCOPE_OPTIONS: readonly ContentScopeOption[] = [
	{ scope: "no-tag", labelKey: "filter.noTag", icon: "tag" },
	{ scope: "with-link", labelKey: "filter.withLink", icon: "link" },
	{ scope: "with-image", labelKey: "filter.withImage", icon: "image" },
	{ scope: "referenced", labelKey: "filter.referenced", icon: "message-square-reply" },
];

export const EMPTY_QUICK_FILTER_STATE: KnomoQuickFilterState = {
	hasTargetView: false,
	appliedQuery: "",
	activeDateFilter: null,
	activeScope: null,
	contextLabel: null,
	summaryText: null,
	canClear: false,
	pending: false,
	failed: false,
	busy: false,
};

function isQuickFilterContentScope(scope: ScopeFilter): scope is QuickFilterContentScope {
	return scope === "no-tag" || scope === "with-link" || scope === "with-image" || scope === "referenced";
}

function formatSearchDateText(date: SearchDate): string {
	if (date.kind === "month-day") {
		return date.fromMonthDay === date.toMonthDay
			? date.fromMonthDay
			: t("search.dateRange", { from: date.fromMonthDay, to: date.toMonthDay });
	}
	const end = date.granularity === "year" ? 4 : date.granularity === "month" ? 7 : 10;
	const from = date.fromDate.slice(0, end);
	const to = date.toDate.slice(0, end);
	return from === to ? from : t("search.dateRange", { from, to });
}

function extractKeywordText(applied: AppliedSearch | AcceptedSearch): string {
	const raw = applied.dateRange
		? applied.input.slice(0, applied.dateRange.from) + applied.input.slice(applied.dateRange.to)
		: applied.input;
	return raw.trim();
}

function formatDateCondition(
	applied: AppliedSearch | AcceptedSearch,
	favoriteStarredSort: boolean,
): string | null {
	let text: string | null = null;
	if (applied.shortcut !== null) {
		text = getSearchDateLabel(applied.shortcut);
	} else if (applied.date !== null) {
		text = formatSearchDateText(applied.date);
	}
	if (text === null) return null;
	return favoriteStarredSort ? t("favorite.noteDate", { date: text }) : text;
}

/**
 * 从目标主视图的当前状态生成右栏只读摘要与高亮状态。
 * 规则：
 * - 摘要与高亮只反映主视图已应用的条件，不读取未提交草稿；
 * - 失败时若主视图保留了上一次已接纳的结果，优先以主视图实际结果作为已生效摘要并同时标出失败态；
 * - 无附加条件时不返回空摘要，也不开启无效的「清除筛选」。
 */
export function buildQuickFilterState(input: KnomoQuickFilterSnapshotInput): KnomoQuickFilterState {
	const pending = input.queryPending || input.session.requestStatus === "pending";
	const failed = !pending && (input.queryFailed || input.session.requestStatus === "failed");
	const effectiveSearch: AppliedSearch | AcceptedSearch =
		failed && input.session.result !== null
			? input.session.result
			: input.session.requestStatus === "ready" && input.session.result !== null
				? input.session.result
				: input.session.applied;

	const keyword = extractKeywordText(effectiveSearch);
	const hasSearchKeyword = keyword.length > 0;
	const hasSearchDate = effectiveSearch.shortcut !== null || effectiveSearch.date !== null;
	const hasSearchCondition = hasSearchKeyword || hasSearchDate;
	const hasUnsettledAppliedCondition = (pending || failed) && input.session.hasConditions;
	const activeDateFilter = effectiveSearch.shortcut;
	// 首次筛选失败且主视图此前为无筛选默认结果时，保留失败输入便于重试，但摘要与高亮仍以主视图实际已接纳状态为准。
	const appliedQuery = failed && !hasSearchCondition && input.session.hasConditions
		? input.session.applied.input
		: effectiveSearch.input;
	const separator = t("filterSummary.separator");

	// 1. 移动端已打开移动搜索页：以移动搜索会话及其来源为准
	if (input.mobileSearchOpen) {
		const recordStats = input.recordStatsSearchFilter;
		if (recordStats !== null) {
			const contextLabel = getRecordStatsSearchFilterLabel(recordStats);
			const parts = [contextLabel];
			if (hasSearchKeyword) parts.push(t("filterSummary.searchCondition", { query: keyword }));
			const dateText = formatDateCondition(effectiveSearch, false);
			if (dateText !== null) parts.push(dateText);
			return {
				hasTargetView: true,
				appliedQuery,
				activeDateFilter,
				activeScope: null,
				contextLabel,
				summaryText: parts.join(separator),
				canClear: hasSearchCondition || hasUnsettledAppliedCondition,
				pending,
				failed,
				busy: input.busy,
			};
		}

		if (input.mobileSearchCollection === "things" || input.mobileSearchCollection === "favorites") {
			const contextLabel = input.mobileSearchCollection === "things" ? t("nav.things") : t("favorite.title");
			const hasTag = input.activeTagKey !== null && (input.activeTag?.trim() || input.activeTagKey).length > 0;
			const hasAdditional = hasSearchCondition || hasTag;
			const hasEffectiveOrUnsettled = hasAdditional || hasUnsettledAppliedCondition;
			const parts: string[] = [];
			if (hasAdditional) {
				parts.push(contextLabel);
				if (hasTag) parts.push(formatTagFilterText(input.activeTag?.trim() || input.activeTagKey!));
				if (hasSearchKeyword) parts.push(t("filterSummary.searchCondition", { query: keyword }));
				const dateText = formatDateCondition(effectiveSearch, input.mobileSearchCollection === "favorites" && input.favoriteStarredSort === true);
				if (dateText !== null) parts.push(dateText);
			}
			return {
				hasTargetView: true,
				appliedQuery,
				activeDateFilter,
				activeScope: null,
				contextLabel,
				summaryText: parts.length > 0 ? parts.join(separator) : null,
				canClear: hasEffectiveOrUnsettled,
				pending: pending && hasEffectiveOrUnsettled,
				failed: failed && hasEffectiveOrUnsettled,
				busy: input.busy,
			};
		}

		if (input.scopeFilter === "referenced") {
			const parts = [getScopeLabel("referenced")];
			if (hasSearchKeyword) parts.push(t("filterSummary.searchCondition", { query: keyword }));
			const dateText = formatDateCondition(effectiveSearch, false);
			if (dateText !== null) parts.push(dateText);
			return {
				hasTargetView: true,
				appliedQuery,
				activeDateFilter,
				activeScope: "referenced",
				contextLabel: getScopeLabel("referenced"),
				summaryText: parts.join(separator),
				canClear: true,
				pending,
				failed,
				busy: input.busy,
			};
		}

		// 普通活动笔记搜索（含从随机重逢/往日漫游/废纸篓等转入活动笔记搜索）
		const hasEffectiveOrUnsettled = hasSearchCondition || hasUnsettledAppliedCondition;
		const parts: string[] = [];
		if (hasSearchCondition) {
			parts.push(t("nav.allNotes"));
			if (hasSearchKeyword) parts.push(t("filterSummary.searchCondition", { query: keyword }));
			const dateText = formatDateCondition(effectiveSearch, false);
			if (dateText !== null) parts.push(dateText);
		}
		return {
			hasTargetView: true,
			appliedQuery,
			activeDateFilter,
			activeScope: null,
			contextLabel: hasSearchCondition ? t("nav.allNotes") : null,
			summaryText: parts.length > 0 ? parts.join(separator) : null,
			canClear: hasEffectiveOrUnsettled,
			pending: pending && hasEffectiveOrUnsettled,
			failed: failed && hasEffectiveOrUnsettled,
			busy: input.busy,
		};
	}

	// 2. 桌面端统计钻取（保留统计来源，仅额外搜索条件可清除）
	if (input.recordStatsSearchFilter !== null) {
		const contextLabel = getRecordStatsSearchFilterLabel(input.recordStatsSearchFilter);
		const parts = [contextLabel];
		if (hasSearchKeyword) parts.push(t("filterSummary.searchCondition", { query: keyword }));
		const dateText = formatDateCondition(effectiveSearch, false);
		if (dateText !== null) parts.push(dateText);
		return {
			hasTargetView: true,
			appliedQuery,
			activeDateFilter,
			activeScope: null,
			contextLabel,
			summaryText: parts.join(separator),
			canClear: hasSearchCondition || hasUnsettledAppliedCondition,
			pending,
			failed,
			busy: input.busy,
		};
	}

	// 3. 勾事记 / 拾星集集合内
	if (input.activeNav === "things" || input.activeNav === "favorites") {
		const contextLabel = input.activeNav === "things" ? t("nav.things") : t("favorite.title");
		const hasTag = input.activeTagKey !== null && (input.activeTag?.trim() || input.activeTagKey).length > 0;
		const hasAdditional = hasSearchCondition || hasTag;
		const hasEffectiveOrUnsettled = hasAdditional || hasUnsettledAppliedCondition;
		const parts: string[] = [];
		if (hasAdditional) {
			parts.push(contextLabel);
			if (hasTag) parts.push(formatTagFilterText(input.activeTag?.trim() || input.activeTagKey!));
			if (hasSearchKeyword) parts.push(t("filterSummary.searchCondition", { query: keyword }));
			const dateText = formatDateCondition(effectiveSearch, input.activeNav === "favorites" && input.favoriteStarredSort === true);
			if (dateText !== null) parts.push(dateText);
		}
		return {
			hasTargetView: true,
			appliedQuery,
			activeDateFilter,
			activeScope: null,
			contextLabel,
			summaryText: parts.length > 0 ? parts.join(separator) : null,
			canClear: hasEffectiveOrUnsettled,
			pending: pending && hasEffectiveOrUnsettled,
			failed: failed && hasEffectiveOrUnsettled,
			busy: input.busy,
		};
	}

	// 4. 全部笔记常规范围
	if (input.activeNav === "all") {
		const hasTag = input.activeTagKey !== null && (input.activeTag?.trim() || input.activeTagKey).length > 0;
		const activeScope = isQuickFilterContentScope(input.scopeFilter)
			? input.scopeFilter
			: input.scopeFilter === "anniversary"
				? "anniversary"
				: null;
		const hasScope = activeScope !== null;
		const hasAdditional = hasSearchCondition || hasTag || hasScope;
		const hasEffectiveOrUnsettled = hasAdditional || hasUnsettledAppliedCondition;
		const parts: string[] = [];
		if (hasAdditional) {
			if (!hasTag && !hasScope) parts.push(t("nav.allNotes"));
			if (hasTag) parts.push(formatTagFilterText(input.activeTag?.trim() || input.activeTagKey!));
			if (hasScope) parts.push(getScopeLabel(input.scopeFilter));
			if (hasSearchKeyword) parts.push(t("filterSummary.searchCondition", { query: keyword }));
			const dateText = formatDateCondition(effectiveSearch, false);
			if (dateText !== null) parts.push(dateText);
		}
		return {
			hasTargetView: true,
			appliedQuery,
			activeDateFilter,
			activeScope,
			contextLabel: hasScope ? getScopeLabel(input.scopeFilter) : hasSearchCondition ? t("nav.allNotes") : null,
			summaryText: parts.length > 0 ? parts.join(separator) : null,
			canClear: hasEffectiveOrUnsettled,
			pending: pending && hasEffectiveOrUnsettled,
			failed: failed && hasEffectiveOrUnsettled,
			busy: input.busy,
		};
	}

	// 5. 其他独立浏览页面（今日之外、随机重逢、往日漫游、时光浮标、记录统计主页、废纸篓）
	return {
		hasTargetView: true,
		appliedQuery: "",
		activeDateFilter: null,
		activeScope: null,
		contextLabel: null,
		summaryText: null,
		canClear: false,
		pending: false,
		failed: false,
		busy: input.busy,
	};
}

let nextQuickFilterA11yId = 0;

/**
 * 宿主右侧「Knomo 筛选」面板。
 * 仅保留四个区域（关键词搜索、当前筛选、时间范围、内容筛选），不放集合导航、重温入口或快速新建。
 * 仅读取目标主视图的筛选摘要并派发筛选命令，不复制查询结果、正文、编辑句柄或草稿。
 */
export class KnomoQuickFilterView extends ItemView {
	private readonly a11yIdPrefix = `knomo-quick-filter-${nextQuickFilterA11yId += 1}`;
	private rootEl: HTMLElement | null = null;
	private inputEl: HTMLInputElement | null = null;
	private submitBtnEl: HTMLButtonElement | null = null;
	private currentSectionEl: HTMLElement | null = null;
	private summaryTextEl: HTMLElement | null = null;
	private statusEl: HTMLElement | null = null;
	private clearBtnEl: HTMLButtonElement | null = null;
	private closed = false;
	private isComposing = false;
	private hasUnsyncedDraft = false;
	private lastSyncedAppliedQuery = "";
	private lastRenderedStateKey = "";
	private actionGeneration = 0;
	private actionPending = false;
	private visibilityCleanup: (() => void) | null = null;

	constructor(
		leaf: WorkspaceLeaf,
		private readonly deps: KnomoQuickFilterViewDeps,
	) {
		super(leaf);
	}

	getViewType(): string {
		return KNOMO_QUICK_FILTER_VIEW_TYPE;
	}

	getDisplayText(): string {
		return t("quickFilter.title");
	}

	getIcon(): string {
		return KNOMO_SEARCH_ICON;
	}

	async onOpen(): Promise<void> {
		this.closed = false;
		this.isComposing = false;
		this.hasUnsyncedDraft = false;
		this.lastRenderedStateKey = "";
		this.contentEl.addClass("knomo-quick-filter-host");

		this.renderShell();

		this.register(this.deps.subscribeFilterState(() => {
			if (this.closed) return;
			this.syncState();
		}));

		this.register(this.deps.settingsService.onChanged(() => {
			if (this.closed) return;
			this.syncSurfaceClasses();
		}));

		const syncVisibility = () => {
			if (this.closed) return;
			this.syncSurfaceClasses();
			this.syncState();
		};
		this.registerEvent(this.app.workspace.on("layout-change", syncVisibility));
		this.registerEvent(this.app.workspace.on("active-leaf-change", syncVisibility));
		this.bindWindowObservers(syncVisibility);
		if (typeof this.containerEl.onWindowMigrated === "function") {
			this.register(this.containerEl.onWindowMigrated(() => {
				if (this.closed) return;
				this.bindWindowObservers(syncVisibility);
				syncVisibility();
			}));
		}

		this.syncState();
	}

	async onClose(): Promise<void> {
		this.closed = true;
		this.actionGeneration += 1;
		this.actionPending = false;
		this.isComposing = false;
		this.hasUnsyncedDraft = false;
		this.unbindWindowObservers();
		this.rootEl = null;
		this.inputEl = null;
		this.submitBtnEl = null;
		this.currentSectionEl = null;
		this.summaryTextEl = null;
		this.statusEl = null;
		this.clearBtnEl = null;
		this.contentEl.empty();
		this.contentEl.removeClass("knomo-quick-filter-host");
	}

	syncState(): void {
		if (this.closed || !this.rootEl) return;
		const state = this.deps.getFilterState();
		const pending = this.actionPending || state.pending;
		const failed = !pending && state.failed;
		const stateKey = JSON.stringify([
			state.hasTargetView,
			state.appliedQuery,
			state.activeDateFilter,
			state.activeScope,
			state.contextLabel,
			state.summaryText,
			state.canClear,
			pending,
			failed,
			state.busy,
		]);

		// 主视图已应用词变更时，若用户没有在右栏输入框内继续编辑未提交草稿，则同步输入框显示。
		if (this.inputEl) {
			const focused = this.containerEl.doc?.activeElement === this.inputEl;
			if (state.appliedQuery !== this.lastSyncedAppliedQuery) {
				this.lastSyncedAppliedQuery = state.appliedQuery;
				if (!focused || !this.hasUnsyncedDraft) {
					this.inputEl.value = state.appliedQuery;
					this.hasUnsyncedDraft = false;
				}
			} else if (!focused && !this.hasUnsyncedDraft && this.inputEl.value !== state.appliedQuery) {
				this.inputEl.value = state.appliedQuery;
			}
		}

		if (stateKey === this.lastRenderedStateKey) return;
		this.lastRenderedStateKey = stateKey;

		// 1. 当前筛选区：无附加条件且不在加载/失败时隐藏，不显示空摘要或无效清除按钮
		if (this.currentSectionEl && this.summaryTextEl && this.statusEl && this.clearBtnEl) {
			const hasSummary = state.summaryText !== null && state.summaryText.length > 0;
			const showCurrent = hasSummary || pending || failed;
			this.currentSectionEl.toggleAttribute("hidden", !showCurrent);
			this.currentSectionEl.toggleClass("is-loading", pending);
			if (pending) this.currentSectionEl.setAttr("aria-busy", "true");
			else this.currentSectionEl.removeAttribute("aria-busy");

			this.summaryTextEl.setText(hasSummary ? state.summaryText! : "");
			this.summaryTextEl.toggleAttribute("hidden", !hasSummary);

			const statusText = pending ? t("quickFilter.loading") : failed ? t("quickFilter.failed") : "";
			this.statusEl.setText(statusText);
			this.statusEl.toggleAttribute("hidden", statusText.length === 0);
			this.statusEl.toggleClass("is-error", failed);

			this.clearBtnEl.toggleAttribute("hidden", !state.canClear);
			this.clearBtnEl.disabled = !state.canClear;
		}

		// 2. 时间范围高亮（六个快捷日期 + 那年今日）
		this.rootEl.findAll("[data-quick-filter-date]").forEach((element) => {
			const active = element.getAttr("data-quick-filter-date") === state.activeDateFilter;
			element.toggleClass("is-active", active);
			element.setAttr("aria-pressed", active ? "true" : "false");
		});
		const anniversaryEl = this.rootEl.querySelector<HTMLElement>("[data-quick-filter-anniversary]");
		if (anniversaryEl) {
			const active = state.activeScope === "anniversary";
			anniversaryEl.toggleClass("is-active", active);
			anniversaryEl.setAttr("aria-pressed", active ? "true" : "false");
		}

		// 3. 内容筛选高亮（仅无标签、有链接、有图片、被引用）
		this.rootEl.findAll("[data-quick-filter-scope]").forEach((element) => {
			const active = element.getAttr("data-quick-filter-scope") === state.activeScope;
			element.toggleClass("is-active", active);
			element.setAttr("aria-pressed", active ? "true" : "false");
		});
	}

	private renderShell(): void {
		this.contentEl.empty();
		const root = this.contentEl.createDiv({ cls: "knomo-plugin knomo-quick-filter-view" });
		this.rootEl = root;
		this.syncSurfaceClasses();

		// 区域 1：关键词搜索
		const searchSection = root.createDiv({
			cls: "knomo-quick-filter-section",
			attr: { "data-quick-filter-section": "search" },
		});
		const searchLabelId = `${this.a11yIdPrefix}-search-label`;
		searchSection.createDiv({
			cls: "knomo-quick-filter-section-title",
			text: t("quickFilter.section.search"),
			attr: { id: searchLabelId },
		});
		const searchRow = searchSection.createDiv({ cls: "knomo-quick-filter-search-row" });
		const inputWrap = searchRow.createDiv({ cls: "knomo-quick-filter-input-wrap" });
		setIcon(inputWrap.createSpan({ cls: "knomo-search-icon", attr: { "aria-hidden": "true" } }), KNOMO_SEARCH_ICON);
		const inputEl = inputWrap.createEl("input", {
			cls: "knomo-quick-filter-input",
			attr: {
				type: "search",
				placeholder: t("quickFilter.searchPlaceholder"),
				"aria-labelledby": searchLabelId,
				autocomplete: "off",
				autocorrect: "off",
				autocapitalize: "off",
				spellcheck: "false",
			},
		});
		this.inputEl = inputEl;
		const submitBtn = searchRow.createEl("button", {
			cls: "knomo-quick-filter-submit",
			text: t("quickFilter.submit"),
			attr: {
				type: "button",
				"data-quick-filter-submit": "true",
			},
		});
		this.submitBtnEl = submitBtn;

		// 区域 2：当前筛选
		const currentSection = root.createDiv({
			cls: "knomo-quick-filter-section knomo-quick-filter-current",
			attr: { "data-quick-filter-section": "current", hidden: "" },
		});
		this.currentSectionEl = currentSection;
		const currentHead = currentSection.createDiv({ cls: "knomo-quick-filter-current-head" });
		currentHead.createDiv({
			cls: "knomo-quick-filter-section-title",
			text: t("quickFilter.section.current"),
		});
		const clearBtn = currentHead.createEl("button", {
			cls: "knomo-quick-filter-clear",
			text: t("quickFilter.clear"),
			attr: {
				type: "button",
				"data-quick-filter-clear": "true",
				hidden: "",
			},
		});
		clearBtn.disabled = true;
		this.clearBtnEl = clearBtn;
		this.summaryTextEl = currentSection.createDiv({
			cls: "knomo-quick-filter-summary-text",
			attr: { role: "status", "aria-live": "polite", hidden: "" },
		});
		this.statusEl = currentSection.createDiv({
			cls: "knomo-quick-filter-status",
			attr: { role: "status", "aria-live": "polite", hidden: "" },
		});

		// 区域 3：时间范围（本周、本月、近 7 天、近 30 天、上周、上月 + 那年今日）
		const dateSection = root.createDiv({
			cls: "knomo-quick-filter-section",
			attr: { "data-quick-filter-section": "date" },
		});
		dateSection.createDiv({
			cls: "knomo-quick-filter-section-title",
			text: t("quickFilter.section.date"),
		});
		const dateGrid = dateSection.createDiv({ cls: "knomo-quick-filter-chip-grid" });
		for (const option of SEARCH_DATE_OPTIONS) {
			const button = dateGrid.createEl("button", {
				cls: "knomo-quick-filter-chip",
				attr: {
					type: "button",
					"data-quick-filter-date": option.filter,
					"aria-pressed": "false",
				},
			});
			setIcon(button.createSpan({ cls: "knomo-quick-filter-chip-icon", attr: { "aria-hidden": "true" } }), option.icon);
			button.createSpan({ cls: "knomo-quick-filter-chip-label", text: option.mobileLabel ?? option.label });
		}
		const anniversaryRow = dateSection.createDiv({ cls: "knomo-quick-filter-anniversary-row" });
		const anniversaryBtn = anniversaryRow.createEl("button", {
			cls: "knomo-quick-filter-chip knomo-quick-filter-anniversary",
			attr: {
				type: "button",
				"data-quick-filter-anniversary": "true",
				"aria-pressed": "false",
			},
		});
		setIcon(anniversaryBtn.createSpan({ cls: "knomo-quick-filter-chip-icon", attr: { "aria-hidden": "true" } }), "history");
		anniversaryBtn.createSpan({ cls: "knomo-quick-filter-chip-label", text: t("filter.anniversary") });

		// 区域 4：内容筛选（仅无标签、有链接、有图片、被引用）
		const contentSection = root.createDiv({
			cls: "knomo-quick-filter-section",
			attr: { "data-quick-filter-section": "content" },
		});
		contentSection.createDiv({
			cls: "knomo-quick-filter-section-title",
			text: t("quickFilter.section.content"),
		});
		const contentGrid = contentSection.createDiv({ cls: "knomo-quick-filter-chip-grid" });
		for (const option of CONTENT_SCOPE_OPTIONS) {
			const button = contentGrid.createEl("button", {
				cls: "knomo-quick-filter-chip",
				attr: {
					type: "button",
					"data-quick-filter-scope": option.scope,
					"aria-pressed": "false",
				},
			});
			setIcon(button.createSpan({ cls: "knomo-quick-filter-chip-icon", attr: { "aria-hidden": "true" } }), option.icon);
			button.createSpan({ cls: "knomo-quick-filter-chip-label", text: t(option.labelKey) });
		}

		// 输入框事件：输入期间不修改主列表，不收起抽屉；中文选词的 Enter 不提交。
		this.registerDomEvent(inputEl, "compositionstart", () => {
			this.isComposing = true;
		});
		this.registerDomEvent(inputEl, "compositionend", () => {
			this.isComposing = false;
			this.hasUnsyncedDraft = inputEl.value !== this.lastSyncedAppliedQuery;
		});
		this.registerDomEvent(inputEl, "input", () => {
			this.hasUnsyncedDraft = inputEl.value !== this.lastSyncedAppliedQuery;
		});
		this.registerDomEvent(inputEl, "keydown", (event) => {
			if (event.key !== "Enter") return;
			if (this.isComposing || event.isComposing || event.keyCode === 229) {
				event.stopPropagation();
				return;
			}
			event.preventDefault();
			event.stopPropagation();
			void this.submitSearch();
		});

		this.registerDomEvent(root, "click", (event) => {
			void this.handleClick(event);
		});
	}

	private syncSurfaceClasses(): void {
		if (!this.rootEl) return;
		const doc = this.containerEl.doc;
		const reduced = this.deps.settingsService.getSettings().reduceGlassEffects === true;
		this.rootEl.toggleClass("is-sidebar-web-view", isNativeSidebarDocument(doc));
		this.rootEl.toggleClass("is-mobile-panel", Platform.isMobile);
		this.rootEl.toggleClass("knomo-reduce-glass", reduced);
	}

	private bindWindowObservers(syncVisibility: () => void): void {
		this.unbindWindowObservers();
		const doc = this.containerEl.doc;
		const win = this.containerEl.win;
		doc?.addEventListener?.("visibilitychange", syncVisibility);
		win?.addEventListener?.("focus", syncVisibility);
		const releaseNativeEnv = observeNativeMobileChrome(doc, syncVisibility);
		this.visibilityCleanup = () => {
			doc?.removeEventListener?.("visibilitychange", syncVisibility);
			win?.removeEventListener?.("focus", syncVisibility);
			releaseNativeEnv();
		};
	}

	private unbindWindowObservers(): void {
		this.visibilityCleanup?.();
		this.visibilityCleanup = null;
	}

	private async handleClick(event: MouseEvent): Promise<void> {
		const target = event.target as Element | null;
		if (!target || typeof target.closest !== "function" || this.closed) return;

		if (target.closest("[data-quick-filter-submit]") !== null) {
			if (this.isComposing) return;
			await this.submitSearch();
			return;
		}

		if (target.closest("[data-quick-filter-clear]") !== null) {
			await this.dispatchFilterCommand({ type: "clear" }, true);
			return;
		}

		const dateEl = target.closest<HTMLElement>("[data-quick-filter-date]");
		if (dateEl !== null) {
			const filter = dateEl.getAttr("data-quick-filter-date") as SearchDateFilter | null;
			if (filter) {
				await this.dispatchFilterCommand({ type: "date", filter });
			}
			return;
		}

		if (target.closest("[data-quick-filter-anniversary]") !== null) {
			await this.dispatchFilterCommand({ type: "anniversary" }, true);
			return;
		}

		const scopeEl = target.closest<HTMLElement>("[data-quick-filter-scope]");
		if (scopeEl !== null) {
			const scope = scopeEl.getAttr("data-quick-filter-scope");
			if (scope && isQuickFilterContentScope(scope as ScopeFilter)) {
				await this.dispatchFilterCommand({ type: "scope", scope: scope as QuickFilterContentScope }, true);
			}
		}
	}

	private async submitSearch(): Promise<void> {
		if (this.closed || this.isComposing || !this.inputEl) return;
		const query = this.inputEl.value;
		// 无已应用搜索词时的空提交不触发主视图创建、唤醒或无效跳转。
		if (query.trim().length === 0 && this.deps.getFilterState().appliedQuery.trim().length === 0) {
			return;
		}
		const applied = await this.dispatchFilterCommand({ type: "search", query });
		if (applied && !this.closed) {
			this.hasUnsyncedDraft = false;
			this.lastSyncedAppliedQuery = this.deps.getFilterState().appliedQuery;
		}
	}

	private async dispatchFilterCommand(command: KnomoQuickFilterCommand, clearLocalDraft = false): Promise<boolean> {
		if (this.closed) return false;
		const generation = ++this.actionGeneration;
		this.actionPending = true;
		this.syncState();
		try {
			const applied = (await this.deps.executeFilter(command)) !== false;
			if (this.closed || generation !== this.actionGeneration) {
				return false;
			}
			this.actionPending = false;
			if (applied) {
				if (clearLocalDraft) {
					this.hasUnsyncedDraft = false;
				}
				collapseOverlayDrawerForLeaf(this.app.workspace, this.leaf, this.containerEl.doc);
			}
			this.syncState();
			return applied;
		} catch {
			if (!this.closed && generation === this.actionGeneration) {
				this.actionPending = false;
				this.syncState();
			}
			return false;
		}
	}
}
