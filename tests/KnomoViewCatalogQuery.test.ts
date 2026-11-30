import type { CatalogLibraryIndexesResult } from "../src/types/catalogView";
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

import { KnomoViewStateController } from "../src/ui/KnomoViewStateController";
import type { MemoViewItem } from "../src/types/memoView";
import { ensureObsidianStub } from "./helpers/obsidianStub";
import type { CatalogFeatureQuery, CatalogFeatureFilter } from "../src/types/catalogView";
import { createMobilePopupFixture } from "./helpers/mobilePopupFixture";

test("结果页入口先建立查询等待状态，勾事记、标签、搜索和组合筛选不先闪不可用占位", async t => {
	type EntryView = {
		setSidebarNav(nav: "things" | "review"): void;
		applySidebarTagFilter(tag: string, key: string): void;
		setSearchQuery(query: string): void;
		setSearchDateFilter(filter: "month"): void;
		setScope(scope: "no-tag" | "with-link" | "with-image" | "referenced" | "anniversary"): void;
		openRecordStatsSearchFilter(filter: { type: "day"; date: string }): void;
		returnFromRecordStats(): void;
	};
	const entries: Array<{ name: string; setup?: (state: KnomoViewStateController) => void; enter: (view: EntryView) => void }> = [
		{ name: "things", enter: view => view.setSidebarNav("things") },
		{ name: "review", enter: view => view.setSidebarNav("review") },
		{ name: "tag", enter: view => view.applySidebarTagFilter("Project", "project") },
		{ name: "search", enter: view => view.setSearchQuery("memo") },
		{ name: "date", enter: view => view.setSearchDateFilter("month") },
		...["no-tag", "with-link", "with-image", "referenced", "anniversary"].map(scope => ({
			name: scope, enter: (view: EntryView) => view.setScope(scope as Parameters<EntryView["setScope"]>[0]),
		})),
		{ name: "record-stats", enter: view => view.openRecordStatsSearchFilter({ type: "day", date: "2026-11-11" }) },
		{ name: "things-combo", setup: state => { state.activeNav = "things"; state.activeTag = "Project"; state.activeTagKey = "project"; state.searchQuery = "memo"; },
			enter: view => view.setSearchDateFilter("month") },
		{ name: "return-from-stats", setup: state => { state.activeNav = "things"; state.setSidebarNav("record-stats"); }, enter: view => view.returnFromRecordStats() },
	];
	for (const entry of entries) for (const outcome of ["immediate", "counted", "unavailable", "failed"] as const) await t.test(`${entry.name}:${outcome}`, async () => {
		const h = await transitionSummaryHarness();
		if (outcome === "failed") t.mock.method(console, "warn", () => {});
		const result = { ...makeCatalogCount(9, 1), count: outcome === "unavailable" ? null : 9, complete: outcome !== "unavailable" };
		h.failCount = outcome === "failed";
		entry.setup?.(h.state);
		try {
			entry.enter(h.view as unknown as EntryView);
			if (entry.name === "referenced") assert.equal(h.states.length, 0, "被引用入口等待首批确认前不显示结果摘要");
			else assert.equal(h.states[0], "pending", "首次可见摘要必须已经知道查询在等待");
			assert.doesNotMatch(h.root.textContent!, /—/u);
			assert.equal(h.queryCalls(), 1);
			const loading = h.view.memoLoadingPromise;
			assert.ok(loading);
			const page = { ...makeCatalogLoad(1, completeCoverage()), memos: h.initialMemos,
				nextCursor: outcome === "immediate" ? null : { catalog: { catalogRevision: 1, createdAtKey: "next", observationKey: "next" } } };
			h.page.resolve(page); await loading;
			if (outcome !== "immediate") {
				assert.ok(h.states.every(state => state === "pending"));
				h.count.resolve(result); await Promise.all(h.counting);
			}
			assert.equal(h.states.at(-1), outcome === "unavailable" || outcome === "failed" ? "unavailable" : "ready");
			assert.equal(h.states.includes("unavailable"), outcome === "unavailable" || outcome === "failed");
		} finally { h.page.resolve(makeCatalogLoad(1, completeCoverage())); h.count.resolve(result); await h.view.memoLoadingPromise; await Promise.all(h.counting); h.close(); }
	});
});

async function transitionSummaryHarness() {
	const dom = await createMobilePopupFixture();
	const { view: presentationView, state } = await progressPresentationHarness();
	const { syncKnomoCardFlowHeaders } = await import("../src/ui/KnomoFeed");
	const root = dom.root.createDiv(), states: Array<string | null> = [];
	const page = createDeferred<TestCatalogMemoLoad>(), count = createDeferred<TestCatalogMemoCount>();
	const counting: Promise<void>[] = []; let queries = 0;
	const view = Object.assign(presentationView as unknown as QueryView, {
		memoLoadingPromise: null as Promise<boolean> | null, memoLoadingFingerprint: null, catalogDesktopTotalCount: null,
		catalogDesktopCountRun: 0, catalogDesktopQueryFingerprint: null, trashViewClosed: false, currentLayout: "desktop-wide",
		memos: presentationView.getFilteredMemos(), mobileSearchController: { isOpen: false, resetState() {} },
		rememberHistoryBrowsePosition() {}, clearSearchDebounce() {}, applyViewStateTransitionEffects() {},
		syncRootState() {}, renderScopeState() {}, syncSearchInputs() {}, restoreCardFlowScrollTop() {},
		isPresentationHidden: () => false, getMobileSearchStateKey: () => "closed", renderMobileSearchResultsIfChanged() {},
		settingsService: { getSettings: () => ({ timeBuoyEnabled: false, timeBuoyIntroDismissed: true, recentTimeFlowEnabled: false }) },
		getDailyNotesStatus: () => ({ enabled: true }), syncPageFeedback() {},
		cardFlowCoordinator: { deferredForAllMemos: false }, popupState: { scopeMenuOpen: false, activeMenuMemoId: null },
		retainMemoCardPreviews() {}, resetVisibleMemos() {},
	});
	const h = { view: view as typeof view & { setSidebarNav: (nav: "things" | "review") => void }, initialMemos: view.memos, state, root, states, page, count, counting, failCount: false,
		queryCalls: () => queries, close: dom.close };
	const render = (options?: { renderCardFlow?: boolean }) => {
		if (options?.renderCardFlow === false) return;
		const presentation = presentationView.getCurrentCardFlowPresentation();
		syncKnomoCardFlowHeaders(root, presentation.headers ?? [], JSON.stringify([state.activeNav, state.scopeFilter, state.activeTagKey]));
		const slot = root.querySelector(".knomo-result-summary-count");
		if (slot) states.push(slot.getAttribute("data-state"));
	};
	const refreshCount = view.refreshCatalogDesktopTotalCount.bind(view);
	Object.assign(view, {
		getFilteredMemos: () => view.memos,
		getCardFlowStateKey: () => JSON.stringify(presentationView.getCurrentCardFlowPresentation()),
		renderUiState: render, renderCardFlow: () => render(),
		renderCardFlowIfChanged: () => render(),
		loadCatalogMemos: () => { queries++; return page.promise; },
		countCatalogFeature: async () => { const result = await count.promise; if (h.failCount) throw new Error("count unavailable"); return result; },
		refreshCatalogDesktopTotalCount: (options: Parameters<QueryView["refreshCatalogDesktopTotalCount"]>[0]) => { const pending = refreshCount(options); counting.push(pending); return pending; },
	});
	Object.assign(view.randomReunionController, { cancelPending() {} });
	Object.assign(view.shuffleDayController, { cancelPending() {} });
	return h;
}

test("等价搜索复用已接纳的计数，不启动新查询或短暂进入等待", async () => {
	const h = await transitionSummaryHarness();
	const { catalogCoverageKey } = await import("../src/ui/KnomoViewStateKeys");
	try {
		h.state.searchQuery = "memo";
		h.state.search.commitResult(h.state.search.getFilter(h.state.getSearchSource()), 1, catalogCoverageKey(completeCoverage()));
		Object.assign(h.view, { catalogRevision: 1, catalogDesktopTotalCount: 9 });
		Reflect.get(h.view, "setSearchQuery").call(h.view, "memo");
		assert.equal(h.queryCalls(), 0);
		assert.deepEqual(h.states, ["ready"]);
		assert.match(h.root.textContent!, /9/u);
	} finally { h.close(); }
});

test("当前查询仅默认流使用近期窗口；标签、搜索、汇总筛选覆盖历史，日期筛选跨月", async context => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	context.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 2, 2, 12).getTime() });
	const state = new KnomoViewStateController();
	const view = Object.assign(Object.create(KnomoView.prototype) as {
		buildCatalogActiveQuery(all: boolean, date?: Date, fromDate?: string): CatalogFeatureFilter;
	}, { viewStateController: state });
	assert.deepEqual(view.buildCatalogActiveQuery(false), {});
	assert.deepEqual(view.buildCatalogActiveQuery(false, undefined, "2026-03-01"), { fromDate: "2026-03-01" });
	assert.deepEqual(view.buildCatalogActiveQuery(true), {});
	state.activeTagKey = "project";
	assert.deepEqual(view.buildCatalogActiveQuery(false, undefined, "2026-03-01"), { tags: ["project"] });
	state.activeTagKey = null;
	state.recordStatsSearchFilter = { type: "tag", tagKey: "project/a", tagLabel: "Project/A", startDate: "2026-03-01", endDateExclusive: "2026-04-01" };
	state.searchQuery = "20260302 needle";
	const exact = view.buildCatalogActiveQuery(false);
	assert.deepEqual(exact.exactTags, ["project/a"]);
	assert.equal(exact.tags, undefined);
	assert.equal(exact.fromDate, "2026-03-02");
	assert.equal(exact.toDate, "2026-03-02");
	assert.deepEqual(exact.textTerms, ["needle"]);
	state.recordStatsSearchFilter = null;
	state.searchQuery = " historical text ";
	assert.deepEqual(view.buildCatalogActiveQuery(false), { textTerms: ["historical", "text"] });
	state.searchQuery = "";
	for (const [scope, expected] of [["with-link", { hasLink: true }], ["with-image", { hasImage: true }], ["no-tag", { hasTag: false }], ["referenced", { hasReferrers: true }]] as const) {
		state.scopeFilter = scope;
		assert.deepEqual(view.buildCatalogActiveQuery(false), expected);
	}
	state.scopeFilter = "all";
	state.searchDateFilter = "last-30";
	assert.deepEqual(view.buildCatalogActiveQuery(false), { textTerms: [], searchDate: { kind: "range", granularity: "day", fromDate: "2026-02-01", toDate: "2026-03-02" }, fromDate: "2026-02-01", toDate: "2026-03-02" });
	state.searchDateFilter = "last-month";
	assert.deepEqual(view.buildCatalogActiveQuery(false), { textTerms: [], searchDate: { kind: "range", granularity: "day", fromDate: "2026-02-01", toDate: "2026-02-28" }, fromDate: "2026-02-01", toDate: "2026-02-28" });
});

test("全历史查询结果不变时立即移除旧加载按钮，保留已渲染卡片", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const dom = new JSDOM("<div><article>first memo</article><button class='knomo-history-load-more'>加载更多 memo</button></div>");
	try {
		const root = dom.window.document.querySelector("div")!;
		const card = root.querySelector("article");
		const view = Object.create(KnomoView.prototype) as {
			loadNextCatalogPage(): Promise<boolean>;
			renderCardFlowIfChanged(key: string): void;
		};
		Object.assign(view, {
			cardFlowEl: root, catalogCursor: null, hasCommittedCatalogDesktopQuery: true,
			catalogLoadingNextPage: false,
			cardFlowCoordinator: { remainingCount: 0, deferredForAllMemos: false },
			viewStateController: Object.assign(new KnomoViewStateController(), { activeNav: "all" }),
			getCardFlowStateKey: () => "same-memos", isDefaultListState: () => true,
			renderCardFlow: () => assert.fail("分页状态变化不应重建卡片"),
			reloadMemos: async () => assert.fail("游标已读完，不应再查询"),
		});
		view.renderCardFlowIfChanged("same-memos");
		assert.equal(root.querySelector(".knomo-history-load-more"), null);
		assert.equal(root.querySelector("article"), card);
		assert.equal(await view.loadNextCatalogPage(), false);
	} finally {
		dom.window.close();
	}
});

test("CAT-QUERY-002：桌面 Catalog 查询只提交最后发起的请求", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const first = createDeferred<QueryMemo[]>();
	const second = createDeferred<QueryMemo[]>();
	const loads = [first, second];
	const view = Object.create(KnomoView.prototype) as QueryView;
	Object.assign(view, { viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, resetState: () => undefined, updateCatalogProgress: () => undefined } });
	view.memoSourceGeneration = 0;
	view.catalogDesktopQueryRun = 0;
	view.catalogDesktopQueryFingerprint = null;
	view.hasCommittedCatalogDesktopQuery = false;
	view.catalogCursor = { catalog: { catalogRevision: 1, createdAtKey: "old", observationKey: "old" } };
	view.memos = [];
	view.viewStateController = Object.assign(new KnomoViewStateController(), { activeNav: "all" as const });
	view.getCatalogQueryFingerprint = (all) => all ? "all" : "recent";
	view.loadCatalogMemos = async () => {
		const load = loads.shift();
		assert.notEqual(load, undefined);
		return {
			memos: await (load?.promise ?? []),
			fullHistoryLoaded: true,
			nextCursor: null,
			catalogRevision: 1,

			coverage: { kind: "complete", coveredFromDate: "2026-08-01", pendingFileCount: 0, coveredFileCount: 1, totalFileCount: 1 },
			readState: "ready",
			status: { content: "ready", catalog: "complete", projection: "ready" },
		};
	};
	view.getCardFlowStateKey = () => "card-flow";
	view.getMobileSearchStateKey = () => "mobile-search";
	view.invalidateRecordStats = () => undefined;
	view.retainMemoCardPreviews = () => undefined;
	view.resetVisibleMemos = () => undefined;
	view.renderUiState = () => undefined;
	view.forceRebuildCardFlow = () => undefined;
	view.renderMobileSearchResults = () => undefined;
	view.renderCardFlowIfChanged = () => undefined;
	view.renderMobileSearchResultsIfChanged = () => undefined;
	let loadingRenderCount = 0;
	view.renderAllMemosLoadingState = () => { loadingRenderCount += 1; };
	view.randomReunionController = {
		getSnapshot: () => ({ status: "idle", error: null, memos: null }),
		clearMemos: () => undefined,
		refresh: async () => undefined,
	};
	view.shuffleDayController = { reloadSelectedDate: async () => true };
	view.refreshCatalogLibraryIndexes = async () => undefined;
	view.syncRecordStatsSource = () => undefined;

	const firstRun = view.reloadMemos(false, true);
	const secondRun = view.reloadMemos(false, true);
	second.resolve([makeMemo("new", "2026-08-24T10:00:00")]);
	assert.equal(await secondRun, true);
	assert.equal(view.catalogDesktopQueryFingerprint, "all", "全历史 cursor 必须使用全历史查询标识");
	first.resolve([makeMemo("old", "2026-08-23T10:00:00")]);
	assert.equal(await firstRun, false);
	assert.deepEqual(view.memos.map((memo) => memo.id), ["new"]);
	assert.equal(loadingRenderCount, 1);
});

test("首次 Catalog 仍在构建时不把已知子集提交为完整历史", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const view = Object.create(KnomoView.prototype) as QueryView;
	Object.assign(view, { viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, resetState: () => undefined, updateCatalogProgress: () => undefined } });
	view.memoSourceGeneration = 0;
	view.catalogDesktopQueryRun = 0;
	view.catalogDesktopQueryFingerprint = null;
	view.hasCommittedCatalogDesktopQuery = false;
	view.catalogCursor = null;
	view.memos = [];
	view.viewStateController = Object.assign(new KnomoViewStateController(), { activeNav: "all" as const });
	view.getCatalogQueryFingerprint = () => "all";
	let complete = false;
	view.loadCatalogMemos = async () => complete
		? {
			...makeCatalogLoad(2, completeCoverage()),
			memos: [makeMemo("complete", "2026-08-24T10:00:00")],
		}
		: {
			memos: [makeMemo("known-subset", "2026-08-24T10:00:00")],
			nextCursor: null,
			catalogRevision: 1,

			coverage: {
				kind: "partial",
				coveredFromDate: "2026-08-20",
				pendingFileCount: 2,
				coveredFileCount: 1,
				totalFileCount: 3,
			},
			readState: "history_building",
			status: {
				content: "scanning",
				catalog: "partial",
				projection: "ready",
			},
		};
	view.getCardFlowStateKey = () => "card-flow";
	view.getMobileSearchStateKey = () => "mobile-search";
	view.invalidateRecordStats = () => undefined;
	view.retainMemoCardPreviews = () => undefined;
	view.resetVisibleMemos = () => undefined;
	view.renderUiState = () => undefined;
	view.forceRebuildCardFlow = () => undefined;
	view.renderMobileSearchResults = () => undefined;
	view.renderCardFlowIfChanged = () => undefined;
	view.renderMobileSearchResultsIfChanged = () => undefined;
	let loadingRenderCount = 0;
	view.renderAllMemosLoadingState = () => { loadingRenderCount += 1; };
	view.randomReunionController = {
		getSnapshot: () => ({ status: "idle", error: null, memos: null }),
		clearMemos: () => undefined,
		refresh: async () => undefined,
	};
	view.shuffleDayController = { reloadSelectedDate: async () => true };
	view.refreshCatalogLibraryIndexes = async () => undefined;
	view.syncRecordStatsSource = () => undefined;

	assert.equal(await view.reloadMemos(false), true);
	assert.deepEqual(view.memos, []);
	assert.equal(view.hasCommittedCatalogDesktopQuery, false);
	assert.equal(view.catalogReadState, "history_building");
	assert.equal(loadingRenderCount, 1);

	complete = true;
	assert.equal(await view.reloadMemos(false), true);
	assert.deepEqual((view.memos as QueryMemo[]).map((memo) => memo.id), ["complete"]);
	assert.equal(view.hasCommittedCatalogDesktopQuery, true);
});

test("默认流只接纳范围已校验的近期第一页，历史就绪后重新从起点读取", async t => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { formatDatePart } = await import("../src/utils/date");
	const date = new Date();
	const today = formatDatePart(date);
	const fromDate = today;
	const scenarios = [0, 1, 50, 51].flatMap(count => [false, true].map(mobile => ({ count, mobile, invalidations: 0, expand: false })));
	scenarios.push({ count: 1, mobile: false, invalidations: 3, expand: false }, { count: 1, mobile: false, invalidations: 6, expand: false });
	scenarios.push({ count: 0, mobile: true, invalidations: 0, expand: true });
	for (const { count, mobile, invalidations, expand } of scenarios) await t.test(`${count} / mobile=${mobile} / invalidations=${invalidations} / expand=${expand}`, async () => {
		const h = await transitionSummaryHarness();
		const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store);
		const releaseFirstQuery = createDeferred<void>();
		await catalog.open();
		try {
			let covered: "recent" | "full" | null = null;
			let currentFromDate = fromDate;
			const olderDate = "2026-03-01";
			const read = new CatalogReadService({ catalog, captureDefaultFeedInventory: () => {
				const coverage = covered;
				const bound = currentFromDate;
				return coverage && { coverage, fromDate: coverage === "recent" ? bound : null,
					isCurrent: () => covered === coverage && currentFromDate <= bound, isOutsideRecent: () => false };
			} });
			const requests: CatalogFeatureQuery[] = [];
			let previewRefresh: Promise<boolean> | undefined;
			const view = Object.assign(h.view as any, {
				currentLayout: mobile ? "mobile" : "desktop-wide",
				cardFlowEl: h.root, catalogReadService: read,
				memoSourceGeneration: 0, catalogDesktopQueryRun: 0, catalogCoverage: null, memos: [],
				hasCommittedCatalogDesktopQuery: false, catalogReadState: "history_building",
				queryCatalogFeature: async (request: CatalogFeatureQuery, signal?: AbortSignal) => {
					requests.push(request);
					const page = await read.query(request, signal);
					if (expand && requests.length === 1) await releaseFirstQuery.promise;
					if (request.fromDate && requests.length <= invalidations) {
						// 模拟近期页读取后连续提交范围外分区，使本轮版本校验失效。
						await addDay("2021-01-01", "");
					}
					return page;
				},
				renderNextCardBatch: () => {},
				refresh: () => previewRefresh = view.reloadCurrentCatalogQuery(),
				mobileSearchController: { isOpen: false, updateCatalogProgress: () => {} },
			});
			delete view.loadCatalogMemos;
			const addDay = async (logicalDate: string, content: string) => {
				const sourcePath = `Daily/${logicalDate}.md`, bytes = new TextEncoder().encode(content);
				const parsed = await new DiaryMemoParser().parse({ sourcePath, logicalDate, bytes });
				await catalog.replaceFile({ inventory: { sourcePath, logicalDate, mtime: 1, size: bytes.length },
					...parsed, parserVersion: 1, settingsFingerprint: "daily", auditedAt: 1 });
			};
			await addDay(today, Array.from({ length: count }, (_, i) => `- 09:00 memo ${i}\n`).join(""));
			if (expand) await addDay(olderDate, "- 09:00 first memo");
			const partial = { ...completeCoverage(), kind: "rebuilding" as const, coveredFromDate: today, pendingFileCount: 1 };
			await store.setCoverage(partial);
			const open = () => mobile ? view.loadInitialMobileMemos() : view.reloadCurrentCatalogQuery(true);
			await open();
			assert.equal(requests.length, 0, "没有范围校验时不读取已知子集");
			assert.equal(view.hasCommittedCatalogDesktopQuery, false);
			covered = "recent";
			view.updateCatalogProgress(partial, { state: "scanning", failedFileCount: 0 });
			await waitUntil(() => !!previewRefresh);
			if (expand) {
				assert.equal(requests[0]?.fromDate, today);
				currentFromDate = olderDate;
				view.updateCatalogProgress(partial, { state: "scanning", failedFileCount: 0 }, true);
				releaseFirstQuery.resolve();
			}
			await previewRefresh;
			if (invalidations === 6) {
				await waitUntil(() => requests.length === 6 && !view.recentCatalogRefresh);
				assert.equal(view.hasCommittedCatalogDesktopQuery, false);
				view.updateCatalogProgress(partial, { state: "scanning", failedFileCount: 0 });
				view.updateCatalogProgress(partial, { state: "scanning", failedFileCount: 0 });
			}
			if (invalidations || expand) await waitUntil(() => view.hasCommittedCatalogDesktopQuery);
			const previewQueries = invalidations + 1 + Number(expand);
			assert.deepEqual(requests.map(request => [request.fromDate, request.limit, request.cursor]),
				Array.from({ length: previewQueries }, (_, index) => [expand && index === 1 ? olderDate : fromDate, 50, null]));
			const acceptedCount = count + Number(expand);
			assert.equal(view.hasCommittedCatalogDesktopQuery, acceptedCount > 0);
			assert.equal(view.memos.length, Math.min(acceptedCount, 50));
			assert.ok(view.memos.every((memo: MemoViewItem) => memo.catalog?.observationHandle.sourcePath === `Daily/${currentFromDate}.md`));
			assert.equal(h.state.search.result?.filter.fromDate, acceptedCount ? currentFromDate : undefined);
			view.renderHistoryLoadMore();
			assert.equal(!!h.root.querySelector(".knomo-history-load-more[role=status]"), acceptedCount > 0);
			assert.equal(view.canLoadOlderMemoPeriods(), false);
			assert.equal(await view.loadNextCatalogPage(), false);
			view.updateCatalogProgress(partial, { state: "scanning", failedFileCount: 0 });
			await Promise.resolve();
			assert.equal(requests.length, previewQueries);

			await addDay("2022-01-01", "- 08:00 old memo");
			await store.setCoverage({ ...completeCoverage(), coveredFromDate: "2022-01-01" });
			covered = "full";
			await view.reloadCurrentCatalogQuery();
			assert.equal(requests.length, previewQueries + 1);
			assert.equal(requests[previewQueries]?.fromDate, undefined);
			assert.equal(requests[previewQueries]?.cursor, null);
			assert.equal(view.memos.length, Math.min(acceptedCount + 1, 50));
			view.renderHistoryLoadMore();
			assert.equal(h.root.querySelector(".knomo-history-load-more[role=status]"), null);
			if (count >= 50) {
				assert.equal(await view.loadNextCatalogPage(), true);
				assert.equal(view.memos.length, count + 1);
			}
			assert.ok(view.memos.some((memo: MemoViewItem) => memo.contentSnapshot === "old memo"));
		} finally { releaseFirstQuery.resolve(); store.close(); h.close(); }
	});
});
test("Catalog revision 变化触发刷新时保留当前随机重逢批次", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const view = Object.create(KnomoView.prototype) as QueryView;
	Object.assign(view, { viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, resetState: () => undefined, updateCatalogProgress: () => undefined } });
	let clearCount = 0;
	let refreshCount = 0;
	const randomMemo = makeMemo("random-ready", "2026-08-20T10:00:00");
	view.memoSourceGeneration = 0;
	view.catalogDesktopQueryRun = 0;
	view.catalogDesktopQueryFingerprint = null;
	view.catalogCursor = null;
	view.memos = [];
	view.viewStateController = Object.assign(new KnomoViewStateController(), { activeNav: "random" as const });
	view.getCatalogQueryFingerprint = () => "random";
	view.loadCatalogMemos = async () => makeCatalogLoad(2, completeCoverage());
	view.getCardFlowStateKey = () => "random-ready";
	view.getMobileSearchStateKey = () => "mobile-search";
	view.retainMemoCardPreviews = () => undefined;
	view.resetVisibleMemos = () => undefined;
	view.renderUiState = () => undefined;
	view.forceRebuildCardFlow = () => undefined;
	view.renderMobileSearchResults = () => undefined;
	view.renderCardFlowIfChanged = () => undefined;
	view.renderMobileSearchResultsIfChanged = () => undefined;
	view.renderAllMemosLoadingState = () => undefined;
	view.randomReunionController = {
		getSnapshot: () => ({ status: "ready", error: null, memos: [randomMemo] }),
		clearMemos: () => { clearCount += 1; },
		refresh: async () => { refreshCount += 1; },
	};
	view.shuffleDayController = { reloadSelectedDate: async () => true };
	view.refreshCatalogLibraryIndexes = async () => undefined;
	view.syncRecordStatsSource = () => undefined;

	assert.equal(await view.reloadMemos(false, true), true);
	assert.equal(clearCount, 0);
	assert.equal(refreshCount, 0);
});

test("返回重逢时校验本组，漫游重载原日期，不重新抽样", async () => {
	await ensureObsidianStub();
	const [{ KnomoView }, { KnomoViewStateController }] = await Promise.all([
		import("../src/ui/KnomoView"),
		import("../src/ui/KnomoViewStateController"),
	]);
	const view = Object.create(KnomoView.prototype) as NavigationView;
	let randomRefreshCount = 0;
	let randomClearCount = 0;
	let shuffleRefreshCount = 0;
	let shuffleClearCount = 0;
	let randomValidateCount = 0;
	let shuffleReloadCount = 0;
	view.refreshRandomReunionBatch = async () => { randomValidateCount += 1; };
	view.viewStateController = new KnomoViewStateController();
	view.clearSearchDebounce = () => undefined;
	view.getCardFlowViewStateKey = () => "view";
	view.getCardFlowChangeIntent = () => "view-scope-change";
	view.applyViewStateTransitionEffects = () => undefined;
	view.renderUiState = () => undefined;
	view.shouldDeferCardFlowForAllMemos = () => false;
	view.reloadCurrentCatalogQuery = async () => true;
	view.randomReunionController = {
		getSnapshot: () => ({ status: "ready", error: null, memos: [makeMemo("random", "2026-08-20T10:00:00")] }),
		clearMemos: () => { randomClearCount += 1; },
		refresh: async () => { randomRefreshCount += 1; },
	};
	view.shuffleDayController = {
		getSnapshot: () => ({ status: "ready" }),
		clearSelection: () => { shuffleClearCount += 1; },
		refresh: async () => { shuffleRefreshCount += 1; },
		reloadSelectedDate: async () => { shuffleReloadCount += 1; return true; },
	};
	view.trashMemoController = { loadTrashMemos: async () => undefined };
	view.timeBuoyViewController = { loadInitial: async () => undefined };
	view.prepareRecordStats = async () => true;

	view.setSidebarNav("random");
	view.setSidebarNav("all");
	view.setSidebarNav("random");
	view.setSidebarNav("shuffleDay");
	view.setSidebarNav("all");
	view.setSidebarNav("shuffleDay");

	assert.equal(randomRefreshCount, 0);
	assert.equal(randomClearCount, 0);
	assert.equal(shuffleRefreshCount, 0);
	assert.equal(shuffleClearCount, 0);
	assert.equal(randomValidateCount, 2);
	assert.equal(shuffleReloadCount, 2);
});

test("普通 Catalog 请求在返回漫游往日后完成时不重算日期快照", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const pending = createDeferred<QueryMemo[]>();
	const view = Object.create(KnomoView.prototype) as QueryView;
	Object.assign(view, { viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, resetState: () => undefined, updateCatalogProgress: () => undefined } });
	let selectedDateReloadCount = 0;
	view.memoSourceGeneration = 0;
	view.catalogDesktopQueryRun = 0;
	view.catalogDesktopQueryFingerprint = "catalog";
	view.hasCommittedCatalogDesktopQuery = true;
	view.catalogCursor = null;
	view.memos = [makeMemo("selected-day", "2026-05-01T09:00:00")];
	view.viewStateController = Object.assign(new KnomoViewStateController(), { activeNav: "all" as const });
	view.getCatalogQueryFingerprint = () => "catalog";
	view.loadCatalogMemos = async () => ({
		memos: await pending.promise,
		nextCursor: null,
		catalogRevision: 2,

		coverage: completeCoverage(),
		readState: "ready",
		status: { content: "ready", catalog: "complete", projection: "ready" },
	});
	view.getCardFlowStateKey = () => "card-flow";
	view.getMobileSearchStateKey = () => "mobile-search";
	view.invalidateRecordStats = () => undefined;
	view.retainMemoCardPreviews = () => undefined;
	view.resetVisibleMemos = () => undefined;
	view.renderUiState = () => undefined;
	view.forceRebuildCardFlow = () => undefined;
	view.renderMobileSearchResults = () => undefined;
	view.renderCardFlowIfChanged = () => undefined;
	view.renderMobileSearchResultsIfChanged = () => undefined;
	view.renderAllMemosLoadingState = () => undefined;
	view.randomReunionController = {
		getSnapshot: () => ({ status: "idle", error: null, memos: null }),
		clearMemos: () => undefined,
		refresh: async () => undefined,
	};
	view.shuffleDayController = {
		reloadSelectedDate: async () => {
			selectedDateReloadCount += 1;
			return true;
		},
	};
	view.refreshCatalogLibraryIndexes = async () => undefined;
	view.syncRecordStatsSource = () => undefined;

	const loading = view.reloadMemos(true);
	view.viewStateController.activeNav = "shuffleDay";
	pending.resolve([makeMemo("recent-first-page", "2026-08-24T10:00:00")]);

	assert.equal(await loading, true);
	assert.equal(selectedDateReloadCount, 0);
});

test("查询 fingerprint 变化时保留旧结果、清空 cursor，并启动新请求而不复用旧 promise", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const first = createDeferred<boolean>();
	const second = createDeferred<boolean>();
	const loads = [first, second];
	const view = Object.create(KnomoView.prototype) as QueryView;
	Object.assign(view, { viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, resetState: () => undefined, updateCatalogProgress: () => undefined } });
	let fingerprint = "review";
	let loadCount = 0;
	let loadingRenderCount = 0;
	view.memoLoadingPromise = null;
	view.memoLoadingFingerprint = null;
	view.catalogDesktopQueryFingerprint = "review";
	view.hasCommittedCatalogDesktopQuery = true;
	view.catalogCursor = { catalog: { catalogRevision: 1, createdAtKey: "review", observationKey: "review" } };
	view.memos = [makeMemo("review-subset", "2026-08-24T10:00:00")];
	view.getCatalogQueryFingerprint = () => fingerprint;
	let recordStatsInvalidations = 0;
	view.invalidateRecordStats = () => { recordStatsInvalidations += 1; };
	view.retainMemoCardPreviews = () => undefined;
	view.resetVisibleMemos = () => undefined;
	view.renderAllMemosLoadingState = () => { loadingRenderCount += 1; };
	view.reloadMemos = async () => {
		loadCount += 1;
		const load = loads.shift();
		assert.notEqual(load, undefined);
		return load?.promise ?? false;
	};

	const reviewRequest = view.reloadCurrentCatalogQuery();
	fingerprint = "all";
	const allRequest = view.reloadCurrentCatalogQuery(true);

	assert.equal(loadCount, 2);
	assert.deepEqual(view.memos.map((memo) => memo.id), ["review-subset"]);
	assert.equal(view.catalogCursor, null);
	assert.notEqual(reviewRequest, allRequest);
	assert.equal(recordStatsInvalidations, 0);
	assert.equal(loadingRenderCount, 0);
	second.resolve(true);
	assert.equal(await allRequest, true);
	first.resolve(false);
	assert.equal(await reviewRequest, false);
});

test("桌面精确计数只提交当前查询与 Catalog revision", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const current = createDeferred<TestCatalogMemoCount>();
	const stale = createDeferred<TestCatalogMemoCount>();
	const counts = [current, stale];
	const view = Object.create(KnomoView.prototype) as QueryView;
	Object.assign(view, { viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, resetState: () => undefined, updateCatalogProgress: () => undefined } });
	view.memoSourceGeneration = 0;
	view.catalogDesktopQueryRun = 1;
	view.catalogDesktopCountRun = 0;
	view.catalogDesktopTotalCount = null;
	view.countCatalogFeature = async () => {
		const count = counts.shift();
		assert.notEqual(count, undefined);
		return count?.promise ?? Promise.reject(new Error("missing count request"));
	};
	view.isCatalogQueryCurrent = () => true;
	view.getCardFlowStateKey = () => `count:${view.catalogDesktopTotalCount ?? "pending"}`;
	let renderCount = 0;
	view.renderCardFlowIfChanged = () => { renderCount += 1; };

	const committed = view.refreshCatalogDesktopTotalCount({
		loadAll: true,
		queryFingerprint: "tag:project",
		queryRun: 1,
		sourceGeneration: 0,
		catalogRevision: 7,

	});
	current.resolve(makeCatalogCount(90, 7));
	await committed;
	assert.equal(view.catalogDesktopTotalCount, 90);
	assert.equal(renderCount, 1);

	const ignored = view.refreshCatalogDesktopTotalCount({
		loadAll: true,
		queryFingerprint: "tag:project",
		queryRun: 1,
		sourceGeneration: 0,
		catalogRevision: 7,

	});
	view.catalogDesktopQueryRun = 2;
	stale.resolve(makeCatalogCount(120, 7));
	await ignored;
	assert.equal(view.catalogDesktopTotalCount, 90);
	assert.equal(renderCount, 1);
});

test("新桌面计数终止旧扫描，旧任务收尾不清除新任务", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const view = Object.create(KnomoView.prototype) as QueryView;
	Object.assign(view, { viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, resetState: () => undefined, updateCatalogProgress: () => undefined } });
	const signals: AbortSignal[] = [];
	let renders = 0;
	Object.assign(view, {
		memoSourceGeneration: 0, catalogDesktopQueryRun: 1, catalogDesktopCountRun: 0, catalogDesktopTotalCount: null,
		isCatalogQueryCurrent: () => true, getCardFlowStateKey: () => "count", renderCardFlowIfChanged: () => { renders++; },
		countCatalogFeature: async (_loadAll: boolean, signal: AbortSignal) => {
			signals.push(signal);
			if (signals.length === 1) return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
			return makeCatalogCount(90, 7);
		},
	});
	const options = { loadAll: true, queryFingerprint: "tag:project", queryRun: 1, sourceGeneration: 0, catalogRevision: 7 };
	const old = view.refreshCatalogDesktopTotalCount(options);
	const next = view.refreshCatalogDesktopTotalCount(options);
	await Promise.all([old, next]);
	assert.equal(signals[0].aborted, true);
	assert.equal(signals[1].aborted, false);
	assert.equal(view.catalogDesktopTotalCount, 90);
	assert.equal(renders, 1);
});

test("标签首屏只有 50 条时摘要使用完整匹配总数", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const memos = Array.from({ length: 50 }, (_, index) => makeMemo(`memo-${index + 1}`, "2026-08-24T10:00:00"));
	const view = Object.create(KnomoView.prototype) as PresentationView;
	Object.assign(view, { hasCommittedCatalogDesktopQuery: true });
	view.catalogDesktopTotalCount = 90;
	view.cardFlowError = null;
	view.catalogCoverage = completeCoverage();
	view.catalogStatus = { content: "ready", catalog: "complete", projection: "ready" };
	view.viewStateController = Object.assign(new KnomoViewStateController(), {
		activeNav: "all" as const,
		activeTag: "Project",
		activeTagKey: "project",
		scopeFilter: "all" as const,
		searchQuery: "",
		searchDateFilter: null,
		recordStatsSearchFilter: null,
	});
	view.getFilteredMemos = () => memos;
	view.getTodayTimeBuoyItems = () => [];
	view.randomReunionController = { getSnapshot: () => ({ status: "idle", error: null, memos: null }) };
	view.shuffleDayController = { getSnapshot: () => ({ status: "idle", selectedDate: null, memos: [], stats: null, error: null }) };
	view.trashMemoController = { getSnapshot: () => ({ trashLoading: false, trashError: null, trashMemos: [] }) };

	const presentation = view.getCurrentCardFlowPresentation();

	assert.equal(presentation.type, "items");
	if (presentation.type !== "items") return;
	assert.equal(presentation.memos.length, 50);
	assert.deepEqual(presentation.headers, [{ type: "result-summary", summary: { template: "filterSummary.tag", params: { tag: "#Project" }, count: 90, pending: false } }]);
});

test("同筛选的分页后台刷新保留计数摘要直到新计数返回，切换筛选则使旧计数失效", async () => {
	const { view: scopedView, state, loads } = await searchQueryHarness();
	const view = scopedView as QueryView;
	view.catalogDesktopQueryFingerprint = view.getCatalogQueryFingerprint(true);
	view.catalogDesktopTotalCount = 90;
	let counts = 0, renders = 0;
	view.getCardFlowStateKey = () => `${view.catalogDesktopTotalCount}:${view.memos.map(memo => memo.id).join()}`;
	view.renderCardFlowIfChanged = before => { if (before !== view.getCardFlowStateKey()) renders++; };
	view.refreshCatalogDesktopTotalCount = async () => { counts++; };
	const page = { ...makeCatalogLoad(2, completeCoverage()), memos: view.memos,
		nextCursor: { catalog: { catalogRevision: 2, createdAtKey: "old", observationKey: "old" } } };
	const same = view.reloadMemos(true);
	loads[0].resolve(page);
	assert.equal(await same, true);
	assert.equal(view.catalogDesktopTotalCount, 90);
	assert.equal(counts, 1);
	assert.equal(renders, 0);
	state.activeTagKey = "different";
	const changed = view.reloadMemos(true);
	loads[1].resolve(page);
	assert.equal(await changed, true);
	assert.equal(view.catalogDesktopTotalCount, null);
	assert.equal(counts, 2);
});

test("那年今日已有结果在今日 Daily 更新的索引过渡期间保留摘要且不重绘", async () => {
	const { view, state, renders } = await progressPresentationHarness();
	state.scopeFilter = "anniversary";
	state.search.commitResult(state.getSearchSource(), 1, "complete");
	const before = view.getCurrentCardFlowPresentation();
	view.updateCatalogProgress({ ...completeCoverage(), kind: "partial", coveredFromDate: null, pendingFileCount: 1 });
	assert.equal(view.catalogDesktopTotalCount, null, "覆盖不全时不能保留精确查询计数");
	assert.deepEqual(view.getCurrentCardFlowPresentation(), before);
	assert.equal(renders(), 0);
	state.scopeFilter = "with-image";
	const changed = view.getCurrentCardFlowPresentation();
	assert.equal(changed.type, "items");
	if (changed.type === "items") assert.deepEqual(changed.headers, [{ type: "result-summary", summary: {
		template: "filterSummary.label", params: { label: "With images" }, count: null, pending: false,
	} }], "切换筛选显示本范围固定摘要，不能沿用那年今日的数量");
	state.scopeFilter = "anniversary";
	view.invalidateConfirmedDailyMemos();
	const invalidated = view.getCurrentCardFlowPresentation();
	if (invalidated.type === "items") assert.ok(invalidated.headers.every(header => header.type !== "result-summary"
		|| header.summary.count === null), "配置失效后不能沿用旧数量");
});

test("首次保存的查询先于进度通知返回不完整覆盖时保留已显示摘要", async t => {
	for (const scope of ["no-tag", "with-link", "anniversary", "review"] as const) {
		for (const total of [10, 150]) await t.test(`${scope}:${total}`, async () => {
			const { view, state, renders } = await progressPresentationHarness();
			if (scope === "review") state.activeNav = "review";
			else state.scopeFilter = scope;
			state.search.commitResult(state.getSearchSource(), 1, "complete");
			const queryView = view as unknown as QueryView;
			const date = view.getFilteredMemos()[0]!.createdAt;
			const memos = Array.from({ length: Math.min(total, 50) }, (_, index) => makeMemo(`historical-${index}`, date));
			queryView.catalogDesktopQueryFingerprint = queryView.getCatalogQueryFingerprint(true);
			let load = { ...makeCatalogLoad(2, { ...completeCoverage(), kind: "partial", coveredFromDate: null, pendingFileCount: 1 }), memos,
				nextCursor: total > 50 ? { catalog: { catalogRevision: 2, createdAtKey: "next", observationKey: "next" } } : null };
			Object.assign(queryView, {
				memos, catalogDesktopTotalCount: total, catalogDesktopQueryRun: 0, catalogDesktopCountRun: 0,
				cardFlowEl: { childElementCount: 1 }, cardFlowCoordinator: { deferredForAllMemos: false },
				loadCatalogMemos: async () => load, getFilteredMemos: () => queryView.memos,
				getCardFlowStateKey: () => JSON.stringify(view.getCurrentCardFlowPresentation()),
				getMobileSearchStateKey: () => "closed", renderMobileSearchResultsIfChanged: () => {},
				renderUiState: () => {}, renderHistoryLoadMore: () => {},
				retainMemoCardPreviews: () => {}, refreshCatalogDesktopTotalCount: async () => {},
			});
			const before = view.getCurrentCardFlowPresentation();
			for (let save = 0; save < 2; save++) {
				load = { ...load, coverage: { ...completeCoverage(), kind: "partial", coveredFromDate: null, pendingFileCount: 1 } };
				assert.equal(await queryView.reloadMemos(true), true);
				assert.equal(queryView.catalogDesktopTotalCount, null, "不完整结果不能继续充当精确计数");
				assert.deepEqual(view.getCurrentCardFlowPresentation(), before, "尚未收到进度通知也必须保留已显示的摘要");
				assert.equal(renders(), 0);
				load = { ...load, coverage: completeCoverage() };
				assert.equal(await queryView.reloadMemos(true), true);
				assert.deepEqual(view.getCurrentCardFlowPresentation(), before);
				assert.equal(renders(), 0);
			}
		});
	}
});

test("所有标题入口和日期筛选在索引过渡期间保留已提交卡片与摘要", async t => {
	await ensureObsidianStub();
	const { TITLE_MODE_OPTIONS, SEARCH_DATE_OPTIONS } = await import("../src/ui/viewNavigation");
	for (const option of TITLE_MODE_OPTIONS) await t.test(option.mode, async () => {
		const { view, state, renders } = await progressPresentationHarness();
		if (option.nav) state.activeNav = option.nav;
		if (option.scope) state.scopeFilter = option.scope;
		const before = view.getCurrentCardFlowPresentation();
		view.updateCatalogProgress({ ...completeCoverage(), kind: "partial", coveredFromDate: null, pendingFileCount: 1 });
		const after = view.getCurrentCardFlowPresentation();
		assert.deepEqual(after, before);
		assert.equal(renders(), 0);
	});
	for (const option of SEARCH_DATE_OPTIONS) await t.test(option.filter, async () => {
		const { view, state, renders } = await progressPresentationHarness();
		state.searchDateFilter = option.filter;
		const before = view.getCurrentCardFlowPresentation();
		view.updateCatalogProgress({ ...completeCoverage(), kind: "partial", coveredFromDate: null, pendingFileCount: 1 });
		assert.deepEqual(view.getCurrentCardFlowPresentation(), before);
		assert.equal(renders(), 0);
	});
	const { getAllSidebarNavItems } = await import("../src/ui/viewNavigation");
	for (const { nav } of getAllSidebarNavItems().filter(item => !TITLE_MODE_OPTIONS.some(option => option.nav === item.nav)
		&& item.nav !== "all")) await t.test(nav, async () => {
		const { view, state, renders } = await progressPresentationHarness();
		state.activeNav = nav;
		view.updateCatalogProgress({ ...completeCoverage(), kind: "partial", coveredFromDate: null, pendingFileCount: 1 });
		assert.equal(renders(), 0, "独立页面不因普通列表计数失效而重绘");
	});
});

test("Things 与普通摘要的计数终结但不可用时清除旧数字，真实覆盖故障仍提示", async t => {
	for (const things of [false, true]) for (const failed of [false, true]) await t.test(`${things}:${failed}`, async () => {
		const { view, state } = await progressPresentationHarness();
		state.activeNav = things ? "things" : "all";
		state.activeTag = "keep"; state.activeTagKey = "keep";
		assert.equal(view.getCurrentCardFlowPresentation().headers?.length, 1);
		const runtime = view as unknown as QueryView;
		Object.assign(runtime, { memoSourceGeneration: 0, catalogDesktopQueryRun: 1, catalogDesktopCountRun: 0, trashViewClosed: false,
			catalogDesktopQueryFingerprint: runtime.getCatalogQueryFingerprint(true),
			catalogDesktopTotalCount: null, getCardFlowStateKey: () => "cards", renderCardFlowIfChanged: () => {},
			countCatalogFeature: async () => { if (failed) throw new Error("count unavailable"); return { ...makeCatalogCount(1, 1), count: null, complete: false }; },
		});
		if (failed) t.mock.method(console, "warn", () => {});
		await runtime.refreshCatalogDesktopTotalCount({ loadAll: true, queryFingerprint: runtime.getCatalogQueryFingerprint(true),
			queryRun: 1, sourceGeneration: 0, catalogRevision: 1 });
		const summary = view.getCurrentCardFlowPresentation().headers?.find(header => header.type === "result-summary");
		assert.ok(summary?.type === "result-summary");
		assert.equal(summary.summary.count, null); assert.equal(summary.summary.pending, false);
		Object.assign(runtime, { catalogCoverage: { ...completeCoverage(), kind: "partial", pendingFileCount: 1 },
			catalogStatus: { content: "ready", catalog: "partial", projection: "ready", scan: { state: "waiting-retry" } } });
		assert.ok((view.getCurrentCardFlowPresentation().headers?.length ?? 0) > 0);
	});
});

test("桌面首次计数始终为 null 时，等待摘要在计数结束后同步终态", async t => {
	for (const nav of ["all", "things", "review"] as const) for (const failed of [false, true]) await t.test(`${nav}:${failed}`, async () => {
		const { view, state } = await progressPresentationHarness();
		state.activeNav = nav; state.activeTag = "keep"; state.activeTagKey = "keep";
		const gate = createDeferred<TestCatalogMemoCount>();
		let renders = 0;
		const runtime = view as unknown as QueryView;
		Object.assign(runtime, { memoSourceGeneration: 0, catalogDesktopQueryRun: 1, catalogDesktopCountRun: 0, trashViewClosed: false,
			catalogDesktopQueryFingerprint: runtime.getCatalogQueryFingerprint(true), catalogDesktopTotalCount: null,
			countCatalogFeature: async () => { const value = await gate.promise; if (failed) throw new Error("count unavailable"); return value; },
			getCardFlowStateKey: () => JSON.stringify(view.getCurrentCardFlowPresentation()),
			renderCardFlowIfChanged: (before: string) => { if (before !== runtime.getCardFlowStateKey()) renders++; },
		});
		if (failed) t.mock.method(console, "warn", () => {});
		const pending = runtime.refreshCatalogDesktopTotalCount({ loadAll: true, queryFingerprint: runtime.getCatalogQueryFingerprint(true),
			queryRun: 1, sourceGeneration: 0, catalogRevision: 1 });
		const loading = view.getCurrentCardFlowPresentation().headers?.find(header => header.type === "result-summary");
		assert.ok(loading, "首批已有卡片时不能等待精确数量再建立摘要");
		gate.resolve({ ...makeCatalogCount(1, 1), count: null, complete: false }); await pending;
		assert.equal(renders, 1, "清除活动计数之前必须捕获仍在等待的展示键");
		assert.notDeepEqual(view.getCurrentCardFlowPresentation().headers, [loading]);
	});
});

test("桌面 A→B→A 的第一轮计数成功或失败迟到都不能接管第二轮摘要", async t => {
	for (const failed of [false, true]) await t.test(String(failed), async () => {
		const { view, state } = await progressPresentationHarness();
		const runtime = view as unknown as QueryView;
		const gates = Array.from({ length: 3 }, () => createDeferred<TestCatalogMemoCount>()); let reads = 0, renders = 0;
		Object.assign(runtime, { memoSourceGeneration: 0, catalogDesktopCountRun: 0, trashViewClosed: false,
			countCatalogFeature: async () => { const index = reads++; const result = await gates[index]!.promise;
				if (index === 0 && failed) throw new Error("old A failed"); return result; },
			getCardFlowStateKey: () => JSON.stringify(view.getCurrentCardFlowPresentation()),
			renderCardFlowIfChanged: () => { renders++; },
		});
		const start = (input: string, queryRun: number) => {
			state.setSearchQuery(input); state.search.commitResult(state.search.getFilter(), 1, "complete");
			Object.assign(runtime, { catalogDesktopQueryRun: queryRun, catalogDesktopTotalCount: null, catalogDesktopCountPresentation: null,
				catalogDesktopQueryFingerprint: runtime.getCatalogQueryFingerprint(true) });
			return runtime.refreshCatalogDesktopTotalCount({ loadAll: true, queryFingerprint: runtime.getCatalogQueryFingerprint(true),
				queryRun, sourceGeneration: 0, catalogRevision: 1 });
		};
		const oldA = start("A", 1), oldB = start("B", 2), currentA = start("A", 3);
		gates[2]!.resolve(makeCatalogCount(9, 1)); await currentA;
		const accepted = view.getCurrentCardFlowPresentation();
		gates[0]!.resolve(makeCatalogCount(999, 1)); gates[1]!.resolve(makeCatalogCount(888, 1)); await Promise.all([oldA, oldB]);
		assert.deepEqual(view.getCurrentCardFlowPresentation(), accepted); assert.equal(runtime.catalogDesktopTotalCount, 9);
		assert.equal(renders, 1);
	});
});

test("统计缓存只随 Catalog 和完整覆盖版本变化而失效", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const view = Object.create(KnomoView.prototype) as QueryView;
	Object.assign(view, { viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, resetState: () => undefined, updateCatalogProgress: () => undefined } });
	let currentSource = "catalog:uninitialized";
	let invalidationCount = 0;
	let recordStatsUpdating = false;
	const updatingFlags: boolean[] = [];
	view.catalogRevision = 0;
	view.catalogCoverage = null;
	view.libraryIndexRevision = 7;
	view.librarySummary = { memoCount: 9, tagCount: 3, imageCount: 1, wordCount: 20 };
	view.libraryTagFacets = [];
	view.recordStatsPreparationController = {
		setSourceKey: (source) => {
			if (source === currentSource) return false;
			currentSource = source;
			return true;
		},
	};
	view.recordStatsService = {
		invalidate: (showUpdating = true) => {
			invalidationCount += 1;
			recordStatsUpdating = showUpdating;
			updatingFlags.push(showUpdating);
		},
		getSnapshot: () => ({ state: "ready", error: null, updating: recordStatsUpdating }),
	};
	view.refreshCatalogLibraryIndexes = async () => undefined;

	const load = makeCatalogLoad(7, completeCoverage());
	view.applyCatalogMemoLoad(load);
	assert.equal(invalidationCount, 1);
	assert.equal(currentSource, "catalog:7:coverage:complete");
	assert.deepEqual(updatingFlags, [false]);

	view.applyCatalogMemoLoad({ ...load, memos: [makeMemo("same-source", "2026-08-24T10:00:00")] });
	assert.equal(invalidationCount, 1);

	view.applyCatalogMemoLoad({ ...load, catalogRevision: 8 });
	assert.equal(invalidationCount, 2);
	assert.deepEqual(updatingFlags, [false, false]);
	view.applyCatalogMemoLoad({ ...load, catalogRevision: 8 });
	assert.equal(invalidationCount, 2);
	assert.deepEqual(updatingFlags, [false, false]);
	view.applyCatalogMemoLoad({
		...load,
		catalogRevision: 8,

		coverage: { ...completeCoverage(), kind: "partial", pendingFileCount: 1 },
	});
	assert.equal(invalidationCount, 3);
	assert.equal(currentSource, "catalog:8:coverage:incomplete");
	assert.deepEqual(updatingFlags, [false, false, true]);

	view.applyCatalogMemoLoad({ ...load, catalogRevision: 9 });
	assert.equal(invalidationCount, 4);
	assert.equal(currentSource, "catalog:9:coverage:complete");
	assert.deepEqual(updatingFlags, [false, false, true, true]);
});

test("空库加载占位即使状态键未变化也会渲染暂无内容终态", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const view = Object.create(KnomoView.prototype) as QueryView;
	Object.assign(view, { viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, resetState: () => undefined, updateCatalogProgress: () => undefined } });
	let renderCount = 0;
	view.cardFlowCoordinator = { deferredForAllMemos: true };
	view.cardFlowEl = { childElementCount: 1 };
	view.getCardFlowStateKey = () => "empty-library";
	view.renderCardFlow = () => { renderCount += 1; };

	view.renderCardFlowIfChanged("empty-library");

	assert.equal(renderCount, 1);
});

test("完整 Catalog 的普通 revision 更新静默保留旧侧栏统计直到原子替换", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const nextSummary = createDeferred<AggregateSummary>();
	const nextFacets = createDeferred<AggregateFacets>();
	const view = Object.create(KnomoView.prototype) as QueryView;
	Object.assign(view, { viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, resetState: () => undefined, updateCatalogProgress: () => undefined } });
	let statsRenderCount = 0;
	let tagsRenderCount = 0;
	view.catalogCoverage = completeCoverage();
	view.catalogRevision = 5;
	view.libraryIndexRevision = 4;
	view.libraryIndexRun = 0;
	view.libraryIndexesUpdating = false;
	view.librarySummary = { memoCount: 9, tagCount: 3, imageCount: 1, wordCount: 20 };
	view.libraryTagFacets = [{ key: "old", label: "Old", count: 9 }];
	view.renderStats = () => { statsRenderCount += 1; };
	view.renderTags = () => { tagsRenderCount += 1; };
	view.getCatalogReadService = () => ({
		getLibraryIndexes: async () => combineIndexes(await nextSummary.promise, await nextFacets.promise, 5),
	});

	const refreshing = view.refreshCatalogLibraryIndexes();
	assert.equal(view.libraryIndexesUpdating, false);
	assert.equal(statsRenderCount, 0);
	assert.equal(tagsRenderCount, 0);
	assert.deepEqual(view.librarySummary, { memoCount: 9, tagCount: 3, imageCount: 1, wordCount: 20 });

	nextSummary.resolve({
		value: { memoCount: 10, tagCount: 4, imageCount: 1, wordCount: 24 },
		complete: true,
		coverage: completeCoverage(),
	});
	nextFacets.resolve({
		value: [{ key: "new", label: "New", count: 10 }],
		complete: true,
		coverage: completeCoverage(),
	});
	await refreshing;

	assert.deepEqual(view.librarySummary, { memoCount: 10, tagCount: 4, imageCount: 1, wordCount: 24 });
	assert.deepEqual(view.libraryTagFacets, [{ key: "new", label: "New", count: 10 }]);
	assert.equal(view.libraryIndexRevision, 5);
	assert.equal(view.libraryIndexesUpdating, false);
	assert.equal(statsRenderCount, 1);
	assert.equal(tagsRenderCount, 1);
});

test("侧栏统计使用 Knomo 作用域更新类，避免触发 Obsidian 通用进度样式", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const statsEl = new TestStatsElement();
	const view = Object.create(KnomoView.prototype) as QueryView;
	Object.assign(view, { viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, resetState: () => undefined, updateCatalogProgress: () => undefined } });
	view.statsEls = [statsEl.asHtml()];
	view.librarySummary = { memoCount: 9, tagCount: 3, imageCount: 1, wordCount: 20 };
	view.libraryIndexesUpdating = true;

	view.renderStats();

	assert.equal(statsEl.hasClass("is-updating"), false);
	assert.equal(statsEl.hasClass("knomo-sidebar-stats-updating"), true);
	assert.equal(statsEl.getAttr("aria-busy"), "true");
});

test("coverage 降级保留旧完整统计并标记更新中，恢复后按当前 revision 原子替换", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const oldSummary = createDeferred<AggregateSummary>();
	const oldFacets = createDeferred<AggregateFacets>();
	const newSummary = createDeferred<AggregateSummary>();
	const newFacets = createDeferred<AggregateFacets>();
	const summaryLoads = [oldSummary, newSummary];
	const facetLoads = [oldFacets, newFacets];
	const view = Object.create(KnomoView.prototype) as QueryView;
	Object.assign(view, { viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, resetState: () => undefined, updateCatalogProgress: () => undefined } });
	view.catalogCoverage = completeCoverage();
	view.catalogRevision = 4;
	view.libraryIndexRevision = 4;
	view.libraryIndexRun = 0;
	view.libraryIndexesInvalidatedByCoverage = false;
	view.libraryIndexesUpdating = false;
	view.librarySummary = { memoCount: 9, tagCount: 3, imageCount: 1, wordCount: 20 };
	view.libraryTagFacets = [{ key: "old", label: "Old", count: 9 }];
	view.renderStats = () => undefined;
	view.renderTags = () => undefined;
	view.syncRecordStatsSource = () => undefined;
	view.getCatalogReadService = () => ({
		getLibraryIndexes: async () => {
			const revision = view.catalogRevision;
			const summary = summaryLoads.shift()!;
			const facets = facetLoads.shift()!;
			return combineIndexes(await summary.promise, await facets.promise, revision);
		},
	});

	const staleRefresh = view.refreshCatalogLibraryIndexes();
	view.updateCatalogProgress({ ...completeCoverage(), kind: "partial", pendingFileCount: 1 });
	assert.deepEqual(view.librarySummary, { memoCount: 9, tagCount: 3, imageCount: 1, wordCount: 20 });
	assert.deepEqual(view.libraryTagFacets, [{ key: "old", label: "Old", count: 9 }]);
	assert.equal(view.libraryIndexRevision, -1);
	assert.equal(view.libraryIndexesUpdating, true);

	oldSummary.resolve({
		value: { memoCount: 9, tagCount: 3, imageCount: 1, wordCount: 20 },
		complete: true,
		coverage: completeCoverage(),
	});
	oldFacets.resolve({
		value: [{ key: "old", label: "Old", count: 9 }],
		complete: true,
		coverage: completeCoverage(),
	});
	await staleRefresh;
	assert.deepEqual(view.librarySummary, { memoCount: 9, tagCount: 3, imageCount: 1, wordCount: 20 });

	view.catalogRevision = 5;
	view.updateCatalogProgress(completeCoverage());
	assert.equal(view.libraryIndexesUpdating, true);
	newSummary.resolve({
		value: { memoCount: 12, tagCount: 4, imageCount: 2, wordCount: 30 },
		complete: true,
		coverage: completeCoverage(),
	});
	newFacets.resolve({
		value: [{ key: "new", label: "New", count: 12 }],
		complete: true,
		coverage: completeCoverage(),
	});
	await waitUntil(() => view.libraryIndexRevision === 5);

	assert.deepEqual(view.librarySummary, { memoCount: 12, tagCount: 4, imageCount: 2, wordCount: 30 });
	assert.deepEqual(view.libraryTagFacets, [{ key: "new", label: "New", count: 12 }]);
	assert.equal(view.libraryIndexesUpdating, false);
});

test("CAT-PAGE-001：分页合并超过旧窗口阈值时不丢失已显示的新记录", async () => {
	await ensureObsidianStub();
	const { mergeCatalogMemoPages } = await import("../src/ui/KnomoView");
	const memos = Array.from({ length: 200 }, (_, index) => makeMemo(
		`memo-${index.toString().padStart(3, "0")}`,
		`2026-08-${(25 - Math.floor(index / 10)).toString().padStart(2, "0")}T${(23 - (index % 10)).toString().padStart(2, "0")}:00:00`,
	));

	const merged = mergeCatalogMemoPages(memos);
	assert.equal(merged.length, 200);
	assert.equal(merged.some((memo) => memo.id === "memo-000"), true);
	assert.equal(merged.some((memo) => memo.id === "memo-199"), true);
});

test("Catalog 分页合并兼容直接解析的展示数据，分钟与零秒同刻沿源区间倒序且保留显示精度", async () => {
	await ensureObsidianStub();
	const { mergeCatalogMemoPages } = await import("../src/ui/KnomoView");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { toCatalogMemoItem } = await import("../src/services/CatalogReadService");
	const { toCatalogMemoView } = await import("../src/types/memoView");
	const { createCatalogCapabilities, createResolvedMemoCapabilities } = await import("../src/services/MemoCapabilityModel");
	const parsed = new DiaryMemoParser().parseRevision({ sourcePath: "Daily.md", logicalDate: "2026-08-22", sourceRevision: "revision",
		content: "- 09:00 minute\n- 09:00:00 zero seconds\n- 09:00 another minute\n" });
	const capabilities = createCatalogCapabilities(completeCoverage());
	const memos = parsed.observations.map(observation => toCatalogMemoView(toCatalogMemoItem({
		kind: "observation", observation, capabilities: createResolvedMemoCapabilities(),
	}, capabilities)));
	const merged = mergeCatalogMemoPages(memos);
	assert.deepEqual(merged.map(memo => memo.contentSnapshot), ["another minute", "zero seconds", "minute"]);
	assert.deepEqual(merged.map(memo => memo.createdAt), ["2026-08-22T09:00", "2026-08-22T09:00:00", "2026-08-22T09:00"]);
});

type QueryMemo = MemoViewItem;

interface QueryView {
	trashViewClosed: boolean;
	memoSourceGeneration: number;
	catalogDesktopQueryRun: number;
	catalogDesktopCountRun: number;
	catalogDesktopTotalCount: number | null;
	catalogDesktopQueryFingerprint: string | null;
	hasCommittedCatalogDesktopQuery: boolean;
	catalogCursor: { catalog: { catalogRevision: number; createdAtKey: string; observationKey: string } } | null;
	memos: QueryMemo[];
	viewStateController: { activeNav: "all" | "random" | "shuffleDay" };
	memoLoadingPromise: Promise<boolean> | null;
	memoLoadingFingerprint: string | null;
	catalogCoverage: TestCoverage | null;
	catalogReadState: "ready" | "history_building";
	catalogRevision: number;
	libraryIndexRevision: number;
	libraryIndexRun: number;
	libraryIndexesInvalidatedByCoverage: boolean;
	libraryIndexesUpdating: boolean;
	librarySummary: { memoCount: number; tagCount: number; imageCount: number; wordCount: number } | null;
	libraryTagFacets: Array<{ key: string; label: string; count: number }> | null;
	statsEls: HTMLElement[];
	cardFlowError?: string | null;
	filteredMemosCache?: null;
	loadCatalogMemos: (loadAll: boolean) => Promise<TestCatalogMemoLoad>;
	getCardFlowStateKey: () => string;
	getMobileSearchStateKey: () => string;
	getCatalogQueryFingerprint: (loadAll: boolean) => string;
	invalidateRecordStats: () => void;
	retainMemoCardPreviews: () => void;
	resetVisibleMemos: () => void;
	renderUiState: (options: object) => void;
	forceRebuildCardFlow: () => void;
	renderMobileSearchResults: () => void;
	renderCardFlowIfChanged: (key: string) => void;
	renderMobileSearchResultsIfChanged: (key: string) => void;
	renderAllMemosLoadingState: () => void;
	renderStats: () => void;
	renderTags: () => void;
	getCatalogReadService: () => {
		getLibraryIndexes: () => Promise<CatalogLibraryIndexesResult>;
	};
	randomReunionController: {
		getSnapshot: () => {
			status: "idle" | "ready";
			error: null;
			memos: QueryMemo[] | null;
		};
		clearMemos: () => void;
		refresh: () => Promise<void>;
	};
	shuffleDayController: { reloadSelectedDate: () => Promise<boolean> };
	refreshCatalogLibraryIndexes: () => Promise<void>;
	syncRecordStatsSource: () => void;
	applyCatalogMemoLoad: (load: TestCatalogMemoLoad) => void;
	recordStatsPreparationController: { setSourceKey: (source: string) => boolean };
	recordStatsService: {
		invalidate: (showUpdating?: boolean) => void;
		getSnapshot: () => { state: "ready"; error: null; updating: boolean };
	};
	cardFlowCoordinator: { deferredForAllMemos: boolean };
	cardFlowEl: { childElementCount: number } | null;
	renderCardFlow: () => void;
	reloadMemos: (loadAll: boolean, forceRebuild?: boolean) => Promise<boolean>;
	countCatalogFeature: (loadAll: boolean) => Promise<TestCatalogMemoCount>;
	isCatalogQueryCurrent: (queryFingerprint: string, loadAll: boolean) => boolean;
	refreshCatalogDesktopTotalCount: (options: {
		loadAll: boolean;
		queryFingerprint: string;
		queryRun: number;
		sourceGeneration: number;
		catalogRevision: number;
	}) => Promise<void>;
	reloadCurrentCatalogQuery: (forceReload?: boolean) => Promise<boolean>;
	updateCatalogProgress: (coverage: TestCoverage) => void;
}

interface NavigationView {
	viewStateController: import("../src/ui/KnomoViewStateController").KnomoViewStateController;
	clearSearchDebounce: () => void;
	getCardFlowViewStateKey: () => string;
	getCardFlowChangeIntent: (key: string) => "view-scope-change";
	applyViewStateTransitionEffects: (effects: object) => void;
	renderUiState: (options?: object) => void;
	shouldDeferCardFlowForAllMemos: () => boolean;
	reloadCurrentCatalogQuery: (forceReload?: boolean) => Promise<boolean>;
	refreshRandomReunionBatch: () => Promise<void>;
	randomReunionController: {
		getSnapshot: () => { status: "ready"; error: null; memos: QueryMemo[] };
		clearMemos: () => void;
		refresh: () => Promise<void>;
	};
	shuffleDayController: {
		getSnapshot: () => { status: "ready" };
		clearSelection: () => void;
		refresh: () => Promise<void>;
		reloadSelectedDate: () => Promise<boolean>;
	};
	trashMemoController: { loadTrashMemos: () => Promise<void> };
	timeBuoyViewController: { loadInitial: () => Promise<void> };
	prepareRecordStats: () => Promise<boolean>;
	setSidebarNav: (nav: "all" | "random" | "shuffleDay") => void;
}

interface PresentationView {
	catalogDesktopTotalCount: number | null;
	cardFlowError: string | null;
	catalogCoverage: TestCoverage;
	catalogStatus: {
		content: "ready";
		catalog: "complete";
		projection: "ready";
	};
	viewStateController: {
		activeNav: "all";
		activeTag: string;
		activeTagKey: string;
		scopeFilter: "all";
		searchQuery: string;
		searchDateFilter: null;
		recordStatsSearchFilter: null;
	};
	getFilteredMemos: () => QueryMemo[];
	getTodayTimeBuoyItems: () => [];
	randomReunionController: { getSnapshot: () => { status: "idle"; error: null; memos: null } };
	shuffleDayController: { getSnapshot: () => { status: "idle"; selectedDate: null; memos: []; stats: null; error: null } };
	trashMemoController: { getSnapshot: () => { trashLoading: false; trashError: null; trashMemos: [] } };
	getCurrentCardFlowPresentation: () => import("../src/ui/KnomoCardFlowPresenter").CardFlowPresentation;
}

type TestCoverage = {
	kind: "partial" | "complete" | "rebuilding";
	coveredFromDate: string | null;
	pendingFileCount: number;
	coveredFileCount: number;
	totalFileCount: number;
};

type AggregateSummary = {
	value: { memoCount: number; tagCount: number; imageCount: number; wordCount: number } | null;
	complete: boolean;
	coverage: TestCoverage;
};

type AggregateFacets = {
	value: Array<{ key: string; label: string; count: number }> | null;
	complete: boolean;
	coverage: TestCoverage;
};

type TestCatalogMemoLoad = {
	fullHistoryLoaded?: boolean;
	memos: QueryMemo[];
	nextCursor: QueryView["catalogCursor"];
	catalogRevision: number;
	coverage: TestCoverage;
	readState: "ready" | "history_building";
	status: {
		content: "ready" | "scanning";
		catalog: "complete" | "partial";
		projection: "ready";
	};
};

type TestCatalogMemoCount = {
	count: number | null;
	complete: boolean;
	catalogRevision: number;
	coverage: TestCoverage;
};

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
	let resolvePromise: (value: T) => void = () => undefined;
	let rejectPromise: (reason: unknown) => void = () => undefined;
	const promise = new Promise<T>((resolve, reject) => {
		resolvePromise = resolve;
		rejectPromise = reject;
	});
	return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function makeMemo(id: string, createdAt: string): MemoViewItem {
	return {
		id,
		createdAt,
		updatedAt: createdAt,
		contentSnapshot: id,
		contentHash: `hash-${id}`,
		status: "active",
		tags: [],
		links: [],
		images: [],
		dailyRef: {
			path: `Daily/${createdAt.slice(0, 10)}.md`,
			heading: "## Memos",
			sectionType: "heading",
			lineNumberHint: 1,
		},
	};
}

function completeCoverage(): TestCoverage {
	return {
		kind: "complete",
		coveredFromDate: "2026-08-01",
		pendingFileCount: 0,
		coveredFileCount: 1,
		totalFileCount: 1,
	};
}

function makeCatalogLoad(
	catalogRevision: number,
	coverage: TestCoverage,
): TestCatalogMemoLoad {
	return {
		memos: [],
		nextCursor: null,
		catalogRevision,
		coverage,
		readState: "ready",
		status: { content: "ready", catalog: "complete", projection: "ready" },
	};
}

function makeCatalogCount(
	count: number,
	catalogRevision: number,
): TestCatalogMemoCount {
	return {
		count,
		complete: true,
		catalogRevision,
		coverage: completeCoverage(),
	};
}

async function waitUntil(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (predicate()) return;
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	}
	throw new Error("Timed out waiting for view state.");
}

class TestStatsElement {
	private readonly classes = new Set<string>();
	private readonly attrs = new Map<string, string>();
	private text = "";

	asHtml(): HTMLElement {
		return this as unknown as HTMLElement;
	}

	empty(): void {}

	getText(): string { return this.text; }
	setText(value: string): void { this.text = value; }

	toggleClass(name: string, active: boolean): void {
		if (active) this.classes.add(name);
		else this.classes.delete(name);
	}

	removeClass(name: string): void {
		this.classes.delete(name);
	}

	hasClass(name: string): boolean {
		return this.classes.has(name);
	}

	setAttr(name: string, value: string): void {
		this.attrs.set(name, value);
	}

	getAttr(name: string): string | null {
		return this.attrs.get(name) ?? null;
	}

	removeAttribute(name: string): void {
		this.attrs.delete(name);
	}

	createDiv(): HTMLElement {
		return new TestStatsElement().asHtml();
	}
}

function combineIndexes(summary: AggregateSummary, facets: AggregateFacets, catalogRevision: number): CatalogLibraryIndexesResult {
	return { value: summary.value && facets.value ? { summary: summary.value, facets: facets.value } : null,
		complete: summary.complete && facets.complete, coverage: summary.coverage, catalogRevision,
		lifecycle: { state: "ready", persistent: true, writable: true, reason: null }, invalidated: false };
}

async function libraryFixture() {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const view = Object.create(KnomoView.prototype) as QueryView;
	Object.assign(view, { viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, resetState: () => undefined, updateCatalogProgress: () => undefined } });
	const requests: Array<ReturnType<typeof createDeferred<CatalogLibraryIndexesResult>>> = [];
	let renders = 0;
	Object.assign(view, {
		catalogCoverage: completeCoverage(), catalogRevision: 1, libraryIndexRevision: 0, libraryIndexRun: 0,
		libraryIndexesUpdating: false, trashViewClosed: false,
		librarySummary: { memoCount: 1, tagCount: 1, imageCount: 0, wordCount: 1 },
		libraryTagFacets: [{ key: "old", label: "old", count: 1 }],
		renderStats: () => { renders++; }, renderTags: () => { renders++; },
		syncRecordStatsSource: () => false,
		getCatalogReadService: () => ({ getLibraryIndexes: () => {
			const request = createDeferred<CatalogLibraryIndexesResult>(); requests.push(request); return request.promise;
		} }),
	});
	const result = (revision: number) => combineIndexes({ value: { memoCount: revision, tagCount: 1, imageCount: 0, wordCount: revision }, complete: true, coverage: completeCoverage() },
		{ value: [{ key: `tag-${revision}`, label: `tag-${revision}`, count: revision }], complete: true, coverage: completeCoverage() }, revision);
	return { view, requests, result, renders: () => renders };
}

test("P3 同上下文共享 Promise，多次 revision 变化只补最新读取", async () => {
	const h = await libraryFixture();
	const first = h.view.refreshCatalogLibraryIndexes();
	assert.strictEqual(h.view.refreshCatalogLibraryIndexes(), first);
	h.view.catalogRevision = 2;
	assert.strictEqual(h.view.refreshCatalogLibraryIndexes(), first);
	h.view.catalogRevision = 3;
	h.view.refreshCatalogLibraryIndexes();
	assert.equal(h.requests.length, 1);
	h.requests[0]!.resolve(h.result(1));
	await waitUntil(() => h.requests.length === 2);
	assert.equal(h.view.librarySummary!.memoCount, 1);
	assert.equal(h.renders(), 0);
	assert.strictEqual(h.view.refreshCatalogLibraryIndexes(), first);
	h.requests[1]!.resolve(h.result(3));
	await first;
	assert.equal(h.requests.length, 2);
	assert.equal(h.view.librarySummary!.memoCount, 3);
	assert.equal(h.view.libraryTagFacets![0]!.key, "tag-3");
	assert.equal(h.view.libraryIndexRevision, 3);
});

test("P3 拒绝来源 revision/coverage 不匹配及失效快照，后续刷新可重试", async () => {
	const h = await libraryFixture();
	for (const result of [h.result(2), { ...h.result(1), coverage: { ...completeCoverage(), configurationComplete: false } },
		{ ...h.result(1), invalidated: true }]) {
		const pending = h.view.refreshCatalogLibraryIndexes();
		h.requests[h.requests.length - 1]!.resolve(result);
		await pending;
		assert.equal(h.view.libraryIndexRevision, -1);
		assert.equal(h.view.libraryTagFacets![0]!.key, "old");
	}
	const retry = h.view.refreshCatalogLibraryIndexes();
	h.requests[h.requests.length - 1]!.resolve(h.result(1));
	await retry;
	assert.equal(h.view.libraryIndexRevision, 1);
});

test("P3 失败清理进行中请求，保留旧值并允许重试", async () => {
	const h = await libraryFixture();
	const failed = h.view.refreshCatalogLibraryIndexes();
	h.requests[0]!.reject(new Error("read failed"));
	await failed;
	assert.equal(h.view.librarySummary!.memoCount, 1);
	assert.equal(h.view.libraryIndexesUpdating, false);
	const retry = h.view.refreshCatalogLibraryIndexes();
	assert.notStrictEqual(retry, failed);
	h.requests[1]!.resolve(h.result(1));
	await retry;
	assert.equal(h.view.libraryIndexRevision, 1);
});

test("P3 重绘代次使旧结果失效，关闭后不补读或重绘", async () => {
	const h = await libraryFixture();
	const pending = h.view.refreshCatalogLibraryIndexes();
	h.view.libraryIndexRun++;
	h.view.refreshCatalogLibraryIndexes();
	h.requests[0]!.resolve(h.result(1));
	await waitUntil(() => h.requests.length === 2);
	assert.equal(h.renders(), 0);
	h.view.trashViewClosed = true;
	h.requests[1]!.resolve(h.result(1));
	await pending;
	assert.equal(h.renders(), 0);
	assert.equal(h.view.libraryIndexRevision, 0);
});

test("P3 同 revision 的 coverage 变化合并为最新请求", async () => {
	const h = await libraryFixture();
	const pending = h.view.refreshCatalogLibraryIndexes();
	const coverage = { ...completeCoverage(), coveredFileCount: 2, totalFileCount: 2 };
	h.view.updateCatalogProgress(coverage);
	h.requests[0]!.resolve(h.result(1));
	await waitUntil(() => h.requests.length === 2);
	assert.equal(h.renders(), 0);
	h.requests[1]!.resolve({ ...h.result(1), coverage });
	await pending;
	assert.equal(h.view.libraryIndexRevision, 1);
	assert.equal(h.view.libraryTagFacets![0]!.key, "tag-1");
});

async function searchQueryHarness() {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const state = new KnomoViewStateController();
	state.setSearchQuery("alpha");
	state.search.commitResult(state.search.getFilter(), 1, "complete");
	const loads: Array<ReturnType<typeof createDeferred<TestCatalogMemoLoad>>> = [];
	const view = Object.assign(Object.create(KnomoView.prototype) as QueryView & { invalidateSearchDraft(): void; closeDesktopSearch(): void }, {
		viewStateController: state, mobileSearchController: { isOpen: false },
		searchQueryDebounce: { clear: () => undefined },
		memoSourceGeneration: 0, catalogDesktopQueryRun: 0, catalogDesktopCountRun: 0,
		catalogDesktopQueryFingerprint: null, catalogDesktopTotalCount: 1, catalogRevision: 1,
		catalogCoverage: completeCoverage(), hasCommittedCatalogDesktopQuery: true,
		memos: [makeMemo("A", "2026-08-24T10:00:00")],
		getCardFlowStateKey: () => "cards", getMobileSearchStateKey: () => "mobile",
		loadCatalogMemos: async () => { const load = createDeferred<TestCatalogMemoLoad>(); loads.push(load); return load.promise; },
		retainMemoCardPreviews: () => undefined, resetVisibleMemos: () => undefined,
		renderUiState: () => undefined, renderCardFlowIfChanged: () => undefined,
		renderMobileSearchResultsIfChanged: () => undefined, forceRebuildCardFlow: () => undefined,
		renderMobileSearchResults: () => undefined, updateStatus: () => undefined,
		syncRecordStatsSource: () => undefined, refreshCatalogLibraryIndexes: async () => undefined,
	});
	return { view, state, loads };
}

async function progressPresentationHarness() {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const today = new Date();
	const previousDate = `${today.getFullYear() - 1}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
	const memo = makeMemo("historical", `${previousDate}T09:00`);
	const state = new KnomoViewStateController();
	const view = Object.create(KnomoView.prototype) as PresentationView & {
		updateCatalogProgress(coverage: TestCoverage): void;
		invalidateConfirmedDailyMemos(): void;
	};
	let renders = 0;
	Object.assign(view, {
		hasCommittedCatalogDesktopQuery: true, catalogDesktopTotalCount: 1, cardFlowError: null,
		catalogCoverage: completeCoverage(), catalogStatus: { content: "ready", catalog: "complete", projection: "ready" },
		viewStateController: state, memoSourceGeneration: 0, catalogDesktopQueryRun: 0,
		getFilteredMemos: () => [memo], getTodayTimeBuoyItems: () => [],
		randomReunionController: { getSnapshot: () => ({ status: "ready", error: null, memos: [memo] }) },
		shuffleDayController: { getSnapshot: () => ({ status: "ready", selectedDate: previousDate, memos: [memo],
			stats: { memoCount: 1, wordCount: 1, tagCount: 0, imageCount: 0, linkCount: 0 }, error: null }) },
		trashMemoController: { getSnapshot: () => ({ trashLoading: false, trashError: null, trashMemos: [] }) },
		syncRecordStatsSource: () => false, renderStats: () => {}, renderTags: () => {},
		renderCardFlow: () => { renders++; }, refreshCatalogLibraryIndexes: async () => {},
	});
	return { view, state, renders: () => renders };
}

test("桌面 B 请求在 C 草稿输入时立即失效；显式重试仍查询 Applied 并保留未提交草稿", async () => {
	const { view, state, loads } = await searchQueryHarness();
	state.search.updateDraft("beta"); state.search.submit();
	const old = view.reloadMemos(true);
	assert.equal(view.catalogDesktopTotalCount, 1);
	state.search.updateDraft("2026-"); view.invalidateSearchDraft();
	loads[0].resolve({ ...makeCatalogLoad(1, completeCoverage()), memos: [makeMemo("B", "2026-08-24T11:00:00")] });
	assert.equal(await old, false);
	assert.deepEqual(view.memos.map(item => item.id), ["A"]);
	assert.equal(state.search.result!.filter.textTerms?.join(), "alpha");
	const retry = view.reloadMemos(true);
	loads[1].resolve({ ...makeCatalogLoad(1, completeCoverage()), memos: [makeMemo("B", "2026-08-24T11:00:00")] });
	assert.equal(await retry, true);
	assert.deepEqual(view.memos.map(item => item.id), ["B"]);
	assert.equal(state.search.result!.filter.textTerms?.join(), "beta");
	assert.equal(state.search.draft.text, "2026-");
	assert.equal(state.search.applied.input, "beta");
});

test("桌面日期改成回退文字后接纳文字结果，续输后丢弃旧文字请求及计数，菜单重开不受影响", async () => {
	const { view, state, loads } = await searchQueryHarness();
	state.setSearchQuery("20261009");
	state.search.commitResult(state.search.getFilter(), 1, "complete");
	state.search.updateDraft("2026-"); view.invalidateSearchDraft(); state.setSearchQuery("2026-");
	const fallback = view.reloadMemos(true);
	state.desktopSearchOpen = true;
	loads[0].resolve({ ...makeCatalogLoad(1, completeCoverage()), memos: [makeMemo("literal", "2025-08-24T11:00:00")] });
	assert.equal(await fallback, true);
	assert.deepEqual(state.search.result!.filter, { textTerms: ["2026-"] });
	assert.equal(state.search.result!.input, "2026-");
	assert.equal(state.desktopSearchOpen, true);
	const count = createDeferred<TestCatalogMemoCount>();
	view.countCatalogFeature = () => count.promise;
	const counting = view.refreshCatalogDesktopTotalCount({
		loadAll: true, queryFingerprint: view.getCatalogQueryFingerprint(true), queryRun: view.catalogDesktopQueryRun,
		sourceGeneration: view.memoSourceGeneration, catalogRevision: 1,
	});
	const stale = view.reloadMemos(true);
	state.search.updateDraft("202610"); view.invalidateSearchDraft(); state.setSearchQuery("202610");
	const latest = view.reloadMemos(true);
	loads[2].resolve({ ...makeCatalogLoad(1, completeCoverage()), memos: [makeMemo("month", "2026-10-24T11:00:00")] });
	assert.equal(await latest, true);
	const total = view.catalogDesktopTotalCount;
	loads[1].resolve({ ...makeCatalogLoad(1, completeCoverage()), memos: [makeMemo("stale", "2025-08-24T11:00:00")] });
	count.resolve(makeCatalogCount(999, 1));
	assert.equal(await stale, false); await counting;
	assert.equal(view.catalogDesktopTotalCount, total);
	assert.deepEqual(view.memos.map(item => item.id), ["month"]);
	assert.equal(state.search.result!.input, "202610");
	assert.equal(state.desktopSearchOpen, true);
});

test("查询与计数不得用迟到的旧 coverage 覆盖更新状态和总数", async () => {
	const { view, state, loads } = await searchQueryHarness();
	const partial = { ...completeCoverage(), kind: "partial" as const, pendingFileCount: 2 };
	const loading = view.reloadMemos(true);
	view.catalogCoverage = partial;
	loads[0].resolve({ ...makeCatalogLoad(1, completeCoverage()), memos: [makeMemo("old coverage", "2026-08-24T11:00:00")] });
	assert.equal(await loading, false);
	assert.deepEqual(view.memos.map(item => item.id), ["A"]);
	assert.equal(view.catalogCoverage, partial);
	assert.equal(state.search.requestStatus, "ready", "旧 coverage 被丢弃，保留当前结果且不误报刷新失败");
	assert.equal(Reflect.get(view, "pageRefreshError") ?? null, null);
	const count = createDeferred<TestCatalogMemoCount>();
	view.catalogCoverage = completeCoverage();
	view.countCatalogFeature = () => count.promise;
	const counting = view.refreshCatalogDesktopTotalCount({
		loadAll: true, queryFingerprint: view.getCatalogQueryFingerprint(true), queryRun: view.catalogDesktopQueryRun,
		sourceGeneration: view.memoSourceGeneration, catalogRevision: 1,
	});
	view.catalogCoverage = partial;
	count.resolve(makeCatalogCount(99, 1)); await counting;
	assert.equal(view.catalogDesktopTotalCount, 1);
});

test("搜索已关闭时普通点击不取消请求或重新查询", async () => {
	const { view, state } = await searchQueryHarness();
	const version = state.search.version, run = view.catalogDesktopQueryRun;
	view.closeDesktopSearch();
	assert.equal(state.search.version, version);
	assert.equal(view.catalogDesktopQueryRun, run);
	assert.equal(view.memos[0].id, "A");
});
