import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { ensureObsidianStub } from "./helpers/obsidianStub";
import { TimeBuoyViewController } from "../src/ui/TimeBuoyViewController";
import { formatTimeBuoyDate } from "../src/utils/timeBuoyDate";
import type { TimeBuoyQueryResult } from "../src/types/timeBuoy";
import type { MemoViewItem } from "../src/types/memoView";
import { getMemoListStateKey } from "../src/ui/MemoRenderRevision";
import { KnomoViewStateController } from "../src/ui/KnomoViewStateController";

// 真实查询会按时间预算让出，避免机器负载影响夹具是否能读满分页。
const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
before(() => Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout, clearTimeout } }));
after(() => { if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow); else Reflect.deleteProperty(globalThis, "window"); });

test("普通列表今日浮标逐页置顶，最后接普通记录，后台更新和关闭拒绝旧页", async () => {
	const { view, result, memo, setQuery } = await refreshHarness();
	const today = formatTimeBuoyDate(new Date());
	const cursor = { today, tab: "today" as const, catalogRevision: 1, coverageKey: "complete",
		primaryTargetDate: today, createdAtKey: memo.createdAt, observationKey: memo.id };
	setQuery(async () => ({ ...result(1), nextCursor: cursor }));
	await view.loadInitialMobileMemos();
	const ordinary = { ...memo, id: "ordinary", createdAt: `${today}T12:00` };
	const second = { ...memo, id: "second", createdAt: `${today}T08:00` };
	Object.assign(view, {
		randomReunionController: { getSnapshot: () => ({ status: "idle", error: null }) },
		shuffleDayController: { getSnapshot: () => ({ status: "idle", error: null }) },
		trashMemoController: { getSnapshot: () => ({ trashLoading: false, trashError: null, trashMemos: [] }) },
		getFilteredMemos: () => [ordinary, memo], catalogDesktopTotalCount: null,
		catalogStatus: { content: "ready", catalog: "complete", projection: "ready" }, catalogCoverage: null,
		catalogCursor: null, catalogHistoryExpansionPending: false, renderNextCardBatch: () => {},
	});
	const keys = () => view.getCurrentCardFlowPresentation().memos.map((item: MemoViewItem) => item.id);
	assert.deepEqual(keys(), [memo.id]);
	assert.equal(view.canLoadOlderMemoPeriods(), true);
	setQuery(async () => ({ ...result(1, [second]), nextCursor: null }));
	assert.equal(await view.loadNextCatalogPage(), true);
	assert.deepEqual(keys(), [memo.id, second.id, ordinary.id]);
	assert.equal(view.canLoadOlderMemoPeriods(), false);
	for (const action of ["refresh", "close"] as const) {
		view.trashViewClosed = false;
		view.catalogTodayTimeBuoys.todayCursor = cursor;
		const committed = view.catalogTodayTimeBuoys;
		let release!: (value: TimeBuoyQueryResult) => void;
		setQuery(() => new Promise(resolve => { release = resolve; }));
		const pending = view.loadNextCatalogPage();
		await new Promise(resolve => setImmediate(resolve));
		if (action === "refresh") view.catalogDesktopQueryRun++;
		else view.trashViewClosed = true;
		release(result(1, [{ ...memo, id: "obsolete" }]));
		assert.equal(await pending, false);
		assert.equal(view.catalogTodayTimeBuoys, committed);
	}
});

test("独立浮标翻页走实际视图追加路径，保留原卡片容器与渲染代次", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const view = Object.create(KnomoView.prototype);
	const item = (id: string) => ({ memo: { id } as MemoViewItem, primaryTargetDate: "2026-09-27", targetDates: ["2026-09-27"] });
	const first = item("first"), second = item("second");
	const panel = { id: "buoy-panel-today" };
	let appended = 0;
	Object.assign(view, { cardFlowEl: {}, timeBuoyPanelEl: panel, getA11yId: () => "buoy", timeBuoyRenderItems: [first],
		cardFlowCoordinator: { generation: 7 },
		timeBuoyViewController: { getSnapshot: () => ({ activeTab: "today", today: [first, second] }) },
		renderNextTimeBuoyBatch: (generation: number) => { assert.equal(generation, 7); appended++; },
		resetTimeBuoyCardFlow: () => assert.fail("不能重建已有卡片"),
	});
	view.renderTimeBuoyPage();
	assert.equal(appended, 1);
	assert.equal(view.timeBuoyPanelEl, panel);
	assert.deepEqual(view.timeBuoyRenderItems, [first, second]);
});

async function refreshHarness() {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const view = Object.create(KnomoView.prototype);
	const today = formatTimeBuoyDate(new Date());
	const memo = { id: "pinned", createdAt: `${today}T09:00`, updatedAt: "", contentHash: "same", status: "active", dailyRef: { path: "Daily.md" } } as MemoViewItem;
	const result = (revision: number, items = [memo]): TimeBuoyQueryResult => ({
		catalogRevision: revision, stale: [], missingPeriods: [],
		items: items.map(memo => ({ memo, instance: { memoId: memo.id, targetDate: today } })),
	});
	let revision = 1, ready = true;
	let query = async () => result(revision);
	const renders: string[][] = [];
	const controller = new TimeBuoyViewController({
		getNow: () => new Date(), isTodayIndexReady: async () => ready,
		queryDate: () => query(), queryPage: async () => ({ ...result(revision), complete: true, nextCursor: null, metrics: { cursorReads: 0, observationsRead: 0, returned: 0 } }),
		requestRender: () => { view.renderCardFlow(); },
	});
	Object.assign(view, {
		memoSourceGeneration: 0, catalogDesktopQueryRun: 0, memos: [], catalogTodayTimeBuoys: null,
		catalogRevision: 0, hasCommittedCatalogDesktopQuery: false, cardFlowEl: { isConnected: true, childElementCount: 1, querySelector: () => null, querySelectorAll: () => [] },
		cardFlowCoordinator: { deferredForAllMemos: false },
		timeBuoyViewController: controller, shouldShowTodayTimeBuoys: () => true, isDefaultListState: () => true,
		viewStateController: new KnomoViewStateController(), mobileSearchController: { isOpen: false, applyMemoChanges: () => {} }, getCatalogQueryFingerprint: () => "all",
		prepareCatalogDesktopQuery: () => {}, isCatalogQueryCurrent: () => true, buildCatalogActiveQuery: () => ({}),
		queryCatalogFeature: async () => ({ items: [], catalogRevision: revision, nextCursor: null, readState: "ready",
			coverage: { kind: "complete", coveredFromDate: null, pendingFileCount: 0, coveredFileCount: 1, totalFileCount: 1 },
			status: { content: "ready", catalog: "complete", projection: "ready" } }),
		syncRecordStatsSource: () => {}, refreshCatalogLibraryIndexes: async () => {}, getImmediateCatalogTotalCount: () => 0,
		retainMemoCardPreviews: () => {}, resetVisibleMemos: () => {},
		renderUiState: (options?: { renderCardFlow?: boolean }) => { if (options?.renderCardFlow !== false) view.renderCardFlow(); },
		getCardFlowStateKey: () => JSON.stringify(view.getTodayTimeBuoyItems().map((item: { memo: MemoViewItem }) => item.memo.id)),
		getMobileSearchStateKey: () => "", renderMobileSearchResultsIfChanged: () => {},
		renderCardFlow: () => renders.push(view.getTodayTimeBuoyItems().map((item: { memo: MemoViewItem }) => item.memo.id)),
		updateStatus: () => {},
	});
	return { view, controller, memo, result, renders,
		setRevision: (value: number) => { revision = value; }, setReady: (value: boolean) => { ready = value; },
		setQuery: (value: () => Promise<TimeBuoyQueryResult>) => { query = value; },
	};
}

test("冷启动后的后台浮标准备不撤下已提交卡片，同结果刷新不重绘，确认空结果才移除", async () => {
	const { view, controller, result, renders, setRevision, setReady, setQuery } = await refreshHarness();
	await view.loadInitialMobileMemos();
	assert.deepEqual(renders, [["pinned"]]);
	const committed = view.catalogTodayTimeBuoys;
	let release!: (value: TimeBuoyQueryResult) => void;
	setRevision(2);
	setQuery(() => new Promise(resolve => { release = resolve; }));
	const refreshing = view.reloadMemos(false);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(view.catalogTodayTimeBuoys, committed);
	assert.deepEqual(view.getTodayTimeBuoyItems().map((item: { memo: MemoViewItem }) => item.memo.id), ["pinned"]);
	release(result(2)); await refreshing;
	assert.equal(view.catalogRevision, 2);
	assert.equal(view.getTodayTimeBuoyItems().length, 1);
	assert.deepEqual(renders, [["pinned"]], "同内容只推进版本，不重建卡片");
	setReady(false);
	await controller.loadTodayOnly();
	assert.equal(await view.reloadMemos(false), false);
	assert.equal(view.catalogRevision, 2);
	assert.equal(view.getTodayTimeBuoyItems().length, 1, "索引待就绪时保留上一批显示，不混合新数据");
	setReady(true);
	setQuery(async () => { throw new Error("read failed"); });
	assert.equal(await view.reloadMemos(false), false);
	assert.equal(view.getTodayTimeBuoyItems().length, 1);
	setQuery(async () => result(3));
	assert.equal(await view.reloadMemos(false), false, "版本不匹配拒绝整批提交");
	assert.equal(view.getTodayTimeBuoyItems().length, 1);
	setQuery(async () => result(2, []));
	assert.equal(await view.reloadMemos(false), true);
	assert.deepEqual(renders, [["pinned"], []]);
});

test("旧移动端首屏在较新列表查询后返回时，不覆盖列表或置顶快照", async () => {
	const { view, result, setQuery, setRevision } = await refreshHarness();
	for (const fail of [false, true]) {
		let release!: (value: TimeBuoyQueryResult) => void, reject!: (reason: Error) => void;
		setRevision(1);
		setQuery(() => new Promise((resolve, fail) => { release = resolve; reject = fail; }));
		const initial = view.loadInitialMobileMemos();
		await new Promise(resolve => setImmediate(resolve));
		setRevision(2); setQuery(async () => result(2, []));
		assert.equal(await view.reloadMemos(false), true);
		const committed = view.catalogTodayTimeBuoys;
		if (fail) reject(new Error("late failure")); else release(result(1));
		await initial;
		assert.equal(view.catalogRevision, 2);
		assert.equal(view.catalogTodayTimeBuoys, committed);
		assert.deepEqual(view.getTodayTimeBuoyItems(), []);
		assert.equal(view.cardFlowError, null);
	}
});

test("仅在置顶结果中的历史卡片由提交映射独立更新", async () => {
	const { view, memo, result, setQuery } = await refreshHarness();
	const other = { ...memo, id: "same-content-other-occurrence" };
	setQuery(async () => result(1, [memo, other]));
	await view.loadInitialMobileMemos();
	assert.deepEqual(view.memos, []);
	assert.equal(view.findMemoById(memo.id), memo);
	view.shuffleDayController = { applyMemoChanges: () => {} };
	view.randomReunionController = { applyMemoChanges: () => false };
	const updated = { ...memo, contentSnapshot: "- [x] done", contentHash: "saved",
		catalog: { timeBuoyDates: [formatTimeBuoyDate(new Date())] } } as MemoViewItem;
	view.applyCachedMemoChanges(new Map([[memo.id, updated]]));
	assert.equal(view.findMemoById(memo.id), updated);
	assert.equal(view.findMemoById(other.id), other);
	assert.equal(view.getTodayTimeBuoyItems()[0].memo.contentSnapshot, "- [x] done");
});

test("首次浮标读取失败仍可显示普通列表，不将故障当作已确认的空置顶结果", async () => {
	const { view, setQuery } = await refreshHarness();
	setQuery(async () => { throw new Error("time buoy unavailable"); });
	await view.loadInitialMobileMemos();
	assert.equal(view.hasCommittedCatalogDesktopQuery, true);
	assert.equal(view.cardFlowError, null);
	assert.equal(view.catalogTodayTimeBuoys.todayValid, false);
	assert.deepEqual(view.getTodayTimeBuoyItems(), []);
});

test("已提交列表遇到非 Error 的浮标失败时规范化为 Error", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const view = Object.create(KnomoView.prototype);
	Object.assign(view, {
		hasCommittedCatalogDesktopQuery: true,
		buildCatalogActiveQuery: () => ({}), isDefaultListState: () => false,
		queryCatalogFeature: async () => ({ items: [], catalogRevision: 2, nextCursor: null }),
		shouldShowTodayTimeBuoys: () => true,
		timeBuoyViewController: {
			prepareTodayOnly: async () => ({ todayValid: false, todayRevision: null, todayError: "time buoy unavailable" }),
		},
	});
	await assert.rejects(view.loadCatalogMemos(false), error => error instanceof Error && error.message === "time buoy unavailable");
});

test("列表查询等待置顶数据后才返回，拒绝混合不同 Catalog revision", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const view = Object.create(KnomoView.prototype);
	let release!: () => void;
	let revision = 2;
	let queries = 0;
	Object.assign(view, {
		buildCatalogActiveQuery: () => ({}), isDefaultListState: () => false,
		queryCatalogFeature: async () => ({ items: [], catalogRevision: 2, nextCursor: null }),
		shouldShowTodayTimeBuoys: () => true,
		timeBuoyViewController: {
			prepareTodayOnly: async () => {
				queries++;
				await new Promise<void>(resolve => { release = resolve; });
				return { todayValid: true, todayRevision: revision, todayError: null };
			},
		},
	});
	let returned = false;
	const first = view.loadCatalogMemos(false).then(() => { returned = true; });
	await Promise.resolve(); await Promise.resolve();
	assert.equal(returned, false);
	assert.equal(queries, 1);
	release(); await first;
	assert.equal(returned, true);
	revision = 3;
	const { CatalogDiscoveryInvalidatedError } = await import("../src/services/CatalogReadService");
	const stale = view.loadCatalogMemos(false);
	const rejected = assert.rejects(stale, CatalogDiscoveryInvalidatedError);
	for (let attempt = 0; attempt < 3; attempt++) {
		await new Promise(resolve => setImmediate(resolve));
		release();
	}
	await rejected;
	assert.equal(queries, 4, "初次成功一次，过期快照最多重读三次");
});

test("桌面恢复按已接受的范围重读已展开的页，拒绝混合 Catalog 版本", async () => {
	const { view } = await refreshHarness();
	const { CatalogDiscoveryInvalidatedError } = await import("../src/services/CatalogReadService");
	const { getCatalogQueryKey } = await import("../src/services/SearchMatching");
	const coverage = { kind: "complete", pendingFileCount: 0, coveredFileCount: 1, totalFileCount: 1, coveredFromDate: null };
	const cursor = { catalog: { key: "next" } };
	const filter = { text: "matching" };
	const queries: Array<[unknown, unknown]> = [];
	let revision = 2;
	Object.assign(view, {
		getCatalogQueryFingerprint: (full: boolean) => full ? getCatalogQueryKey(filter) : "recent",
		buildCatalogActiveQuery: (full: boolean) => full ? filter : {},
		shouldShowTodayTimeBuoys: () => false, catalogTodayTimeBuoys: null,
		viewStateController: new KnomoViewStateController(),
		queryCatalogFeature: async (request: { text?: string; cursor: unknown }) => {
			queries.push([request.text, request.cursor]);
			return { items: [], nextCursor: request.cursor === null ? cursor : null, coverage,
				catalogRevision: request.cursor === null ? 2 : revision, readState: "ready", status: { content: "ready" } };
		},
	});
	view.viewStateController.search.commitResult(filter, 1, "complete");
	view.memos = Array.from({ length: 60 }, (_, index) => ({ id: String(index),
		catalog: { observation: { searchBody: ["matching"], tags: [], linkTargets: [], imagePaths: [] } } }));
	await view.reloadMemos(false, false, true);
	assert.deepEqual(queries, [["matching", null], ["matching", cursor]]);

	revision = 3;
	queries.length = 0;
	await assert.rejects(view.loadCatalogMemos(true, undefined, new Date(), { memoCount: 60, todayCount: 0 }), CatalogDiscoveryInvalidatedError);
	assert.deepEqual(queries, Array.from({ length: 3 }, () => [["matching", null], ["matching", cursor]]).flat());
});

test("后台刷新和移动搜索返回均保留全历史三页范围，不退回近月首批", async t => {
	for (const entry of ["background", "search-return"] as const) await t.test(entry, async () => {
		const h = await expandedWindowHarness();
		const before = h.view.memos.map((memo: MemoViewItem) => memo.contentSnapshot);
		h.requests.length = 0;
		if (entry === "background") await h.view.refresh(); else await h.view.restoreCardFlowAfterMobileSearch();
		assert.deepEqual(h.view.memos.map((memo: MemoViewItem) => memo.contentSnapshot), before);
		assert.equal(h.requests.length, 3, "只重读已展开的三页，不读取全部历史");
		assert.ok(h.requests.every(request => request.fromDate === undefined));
		assert.equal(await h.view.loadNextCatalogPage(), true);
		assert.equal(h.view.memos.length, 200);
	});
});

test("普通列表刷新同时补回多页今日浮标与普通记录，不先提交收缩的首批", async () => {
	const h = await expandedWindowHarness(true);
	assert.equal(h.view.catalogTodayTimeBuoys.today.length, 90);
	assert.equal(h.view.memos.length, 150);
	await h.view.refresh();
	assert.equal(h.view.catalogTodayTimeBuoys.today.length, 90);
	assert.equal(h.view.memos.length, 150);
});

test("同范围直接重查保留三页深度及全历史范围，下一页沿新游标继续", async () => {
	const h = await expandedWindowHarness();
	Object.assign(h.view, { memoLoadingPromise: null, memoLoadingFingerprint: null });
	h.requests.length = 0;
	await h.view.reloadCurrentCatalogQuery();
	assert.equal(h.view.memos.length, 150);
	assert.ok(h.requests.every(request => request.fromDate === undefined));
	assert.equal(await h.view.loadNextCatalogPage(), true);
	assert.equal(h.view.memos.length, 200);
});

test("真实被引用筛选的关系通知与排队重查保留三页，余量不足读尽并在换筛选后重置", async t => {
	for (const remaining of [200, 80]) await t.test(String(remaining), async () => {
		const h = await expandedWindowHarness(false, true);
		assert.equal(h.view.memos.length, 150);
		Object.assign(h.view, { containerEl: { win: { setTimeout, clearTimeout } }, relationQueryRefreshTimer: null,
			invalidateRecordStats() {}, recordStatsViewStateController: { clearRendered() {} } });
		const unsubscribe = h.read.relations.subscribe(() => h.view.onMemoRelationsChanged());
		try {
			await h.updateRefs(remaining);
			await h.view.memoLoadingPromise;
			assert.equal(h.view.memos.length, Math.min(150, remaining));
			assert.equal(h.view.catalogCursor === null, remaining < 150);
			h.view.queueRelationQueryRefresh(h.view.getCatalogQueryFingerprint(true));
			await new Promise(resolve => setTimeout(resolve, 65)); await h.view.memoLoadingPromise;
			assert.equal(h.view.memos.length, Math.min(150, remaining));
			if (remaining > 150) {
				assert.equal(await h.view.loadNextCatalogPage(), true);
				assert.equal(h.view.memos.length, 200);
				assert.equal(new Set(h.view.memos.map((memo: MemoViewItem) => memo.id)).size, 200);
			}
			h.view.viewStateController.scopeFilter = "with-link";
			await h.view.reloadCurrentCatalogQuery();
			assert.ok(h.view.memos.length <= 50, "主动换范围从新范围首批开始");
		} finally { unsubscribe(); }
	});
});

test("菜单删除与旧游标恢复保住全历史三页，使用新游标继续读尽", async t => {
	for (const entry of ["delete", "cursor"] as const) await t.test(entry, async () => {
		const h = await expandedWindowHarness();
		const selected = h.view.memos[120] as MemoViewItem;
		const remove = () => h.remove(selected);
		Object.assign(h.view, {
			memoCommandService: { delete: remove }, resolveCatalogMemo: (memo: MemoViewItem) => memo.catalog,
			closeCardMenu() {}, syncCardMenuState() {},
			randomReunionController: { removeMemo() {}, getSnapshot: () => ({ memos: null }) }, shuffleDayController: { removeMemo() {} },
			reportViewRefreshFailure: (error: unknown) => { throw error; },
		});
		h.requests.length = 0;
		if (entry === "delete") await h.view.handleMemoAction("delete", selected);
		else { await remove(); await h.view.loadNextCatalogPage(); }
		assert.equal(h.view.memos.length, 150);
		assert.ok(h.view.memos.some((memo: MemoViewItem) => memo.dailyRef.path === selected.dailyRef.path));
		assert.ok(!h.view.memos.some((memo: MemoViewItem) => memo.contentSnapshot === selected.contentSnapshot));
		assert.ok(h.requests.every(request => request.fromDate === undefined));
		assert.equal(await h.view.loadNextCatalogPage(), true);
		assert.equal(h.view.memos.length, 199);
		assert.equal(new Set(h.view.memos.map((memo: MemoViewItem) => memo.id)).size, 199);
		assert.equal(h.view.catalogCursor, null);
	});
});

test("置顶浮标旧游标失效时分别补回置顶与普通窗口，不退回首批", async () => {
	const h = await expandedWindowHarness(true);
	// 保留已读两页置顶及其当时的继续游标。
	await h.view.reloadMemos(true);
	await h.view.loadNextCatalogPage();
	assert.equal(h.view.catalogTodayTimeBuoys.today.length, 60);
	assert.ok(h.view.catalogTodayTimeBuoys.todayCursor);
	const selected = h.view.catalogTodayTimeBuoys.today[10].memo as MemoViewItem;
	await h.remove(selected);
	await h.view.loadNextCatalogPage();
	assert.equal(h.view.catalogTodayTimeBuoys.today.length, 60);
	assert.equal(h.view.memos.length, 50);
	assert.ok(!h.view.catalogTodayTimeBuoys.today.some((item: { memo: MemoViewItem }) => item.memo.contentSnapshot === selected.contentSnapshot));
	await h.view.loadNextCatalogPage();
	assert.equal(h.view.catalogTodayTimeBuoys.today.length, 89);
	assert.equal(h.view.catalogTodayTimeBuoys.todayCursor, null);
});

test("补窗口期间切换筛选只接纳新范围首批，迟到旧尾页不覆盖结果", async () => {
	const h = await expandedWindowHarness();
	let release!: () => void;
	const query = h.read.query.bind(h.read);
	h.view.queryCatalogFeature = async (request: Parameters<typeof query>[0], signal?: AbortSignal) => {
		const page = await query(request, signal);
		return request.cursor && !request.tags ? new Promise<typeof page>(resolve => { release = () => resolve(page); }) : page;
	};
	const old = h.view.refresh();
	for (let attempt = 0; attempt < 20 && !release; attempt++) await new Promise(resolve => setImmediate(resolve));
	assert.ok(release);
	assert.equal(h.view.memos.length, 150, "尾页等待期间保留旧窗口");
	h.view.viewStateController.activeTagKey = "other";
	await h.view.reloadMemos(false, false, true);
	assert.equal(h.view.memos.length, 50, "新范围正常从首批开始");
	const current = h.view.memos;
	release(); await old;
	assert.equal(h.view.memos, current);
});

async function expandedWindowHarness(pinned = false, referenced = false) {
	const h = await refreshHarness(), { view } = h;
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store);
	await catalog.open();
	const today = formatTimeBuoyDate(new Date()), older = formatTimeBuoyDate(new Date(new Date().getFullYear(), new Date().getMonth() - 3, 22));
	const contents = new Map<string, { date: string; content: string }>();
	const referenceTargets: string[] = [];
	for (const date of [today, older]) {
		const sourcePath = `Daily/${date}.md`;
		const content = "## Memos\n" + Array.from({ length: 100 }, (_, index) => {
			const time = `${String(8 + Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}`;
			referenceTargets.push(`${sourcePath}#^memo-${date}-${index}`);
			return `- ${time} ${date}-${index} #${index % 2 ? "other" : "keep"}${pinned && date === today && index < 90 ? ` @${today}` : ""}${referenced ? ` ^memo-${date}-${index}` : ""}\n`;
		}).join("");
		contents.set(sourcePath, { date, content });
		const parsed = await new DiaryMemoParser().parse({ sourcePath, logicalDate: date, bytes: new TextEncoder().encode(content) });
		await catalog.replaceFile({ inventory: { sourcePath, logicalDate: date, mtime: 1, size: content.length },
			sourceRevision: parsed.sourceRevision, observations: parsed.observations, blockAnchors: parsed.blockAnchors,
			parserVersion: 2, settingsFingerprint: "settings", auditedAt: 1 });
	}
	const updateRefs = async (count: number) => {
		const sourcePath = "References.md", content = referenceTargets.slice(0, count).map(target => `- 12:00 [[${target}]]\n`).join("");
		const parsed = await new DiaryMemoParser().parse({ sourcePath, logicalDate: today, bytes: new TextEncoder().encode(content) });
		await catalog.replaceFile({ inventory: { sourcePath, logicalDate: today, mtime: 1, size: content.length }, sourceRevision: parsed.sourceRevision,
			observations: parsed.observations, blockAnchors: parsed.blockAnchors, parserVersion: 2, settingsFingerprint: "settings", auditedAt: 1 });
	};
	if (referenced) { await updateRefs(200); view.viewStateController.scopeFilter = "referenced"; }
	const fileCount = referenced ? 3 : 2;
	await store.setCoverage({ kind: "complete", coveredFromDate: null, pendingFileCount: 0, coveredFileCount: fileCount, totalFileCount: fileCount });
	const read = new CatalogReadService({ catalog }), production = Object.getPrototypeOf(view);
	const requests: Parameters<typeof read.query>[0][] = [];
	Object.assign(view, {
		memoLoadingPromise: null, memoLoadingFingerprint: null,
		catalogReadService: read, getCatalogReadService: () => read,
		getCatalogQueryFingerprint: production.getCatalogQueryFingerprint, buildCatalogActiveQuery: production.buildCatalogActiveQuery,
		prepareCatalogDesktopQuery: (fingerprint: string) => { view.catalogDesktopQueryFingerprint = fingerprint; },
		queryCatalogFeature: (request: Parameters<typeof read.query>[0], signal?: AbortSignal) => { requests.push(request); return read.query(request, signal); },
		shouldShowTodayTimeBuoys: () => pinned, renderNextCardBatch: () => {},
		renderHistoryLoadMore: () => {},
		timeBuoyViewController: new TimeBuoyViewController({ getNow: () => new Date(), requestRender: () => {},
			queryDate: (date, cursor, signal) => read.queryTimeBuoysForDate(date, cursor, signal), queryPage: (request, signal) => read.queryTimeBuoyPage(request, signal) }),
		settingsService: { getSettings: () => ({ timeBuoyEnabled: false }) }, renderedTimeBuoyEnabled: false,
		waitForAllMemosLoading: async () => {}, randomReunionController: { getSnapshot: () => ({ memos: null }) },
		getCardFlowStateKey: () => getMemoListStateKey(view.memos),
	});
	await view.reloadMemos(true);
	while (view.memos.length < 150 || (pinned && view.catalogTodayTimeBuoys.todayCursor)) await view.loadNextCatalogPage();
	return { ...h, read, requests, updateRefs, remove: async (memo: MemoViewItem) => {
		const sourcePath = memo.dailyRef.path, source = contents.get(sourcePath)!;
		source.content = source.content.split("\n").filter(line => !line.includes(memo.contentSnapshot)).join("\n");
		const parsed = await new DiaryMemoParser().parse({ sourcePath, logicalDate: source.date, bytes: new TextEncoder().encode(source.content) });
		await catalog.replaceFile({ inventory: { sourcePath, logicalDate: source.date, mtime: 2, size: source.content.length },
			sourceRevision: parsed.sourceRevision, observations: parsed.observations, parserVersion: 2, settingsFingerprint: "settings", auditedAt: 2 });
	} };
}

test("引用事件增量刷新且原位排队正文与来源引用，不清空卡片容器", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const view = Object.create(KnomoView.prototype);
	const content = {}, meta = {};
	const card = { getAttribute: () => "memo", querySelector: (selector: string) => selector === ".knomo-card-content" ? content : meta };
	const cards = [card];
	const container = { querySelectorAll: () => cards };
	const queued: unknown[][] = [];
	const memo = { id: "memo", contentSnapshot: "text [[Daily#^block]]", dailyRef: { path: "Daily.md" } };
	Object.assign(view, {
		refresh: async () => { assert.fail("纯 metadata 不得进入通用查询、计数或随机刷新"); },
		trashViewClosed: false, cardFlowEl: container,
		cardFlowCoordinator: { generation: 3 }, memos: [memo],
		mobileSearchController: { results: container, renderGeneration: 1, getDisplayedMemos: () => [memo] },
		getMemoCardPreview: () => ({ text: "text" }),
		memoMarkdownRenderer: {
			queueMemoMarkdown: (...args: unknown[]) => queued.push(args),
			queueSourceReferenceMarkdown: (...args: unknown[]) => queued.push(args),
		},
	});
	await view.refreshReferences();
	assert.equal(view.cardFlowEl, container);
	assert.equal(cards[0], card);
	assert.equal(queued.length, 4);
	assert.equal(queued[0][1], content);
	assert.equal(queued[1][0], meta);
	assert.equal(queued[0][5], "card-flow");
	assert.equal(queued[2][5], "mobile-search");
	view.trashViewClosed = true;
	await view.refreshReferences();
	assert.equal(queued.length, 4);
});

test("搜索返回重新读取当前数据但同显示版本不重建，正文变化后提交当前记录", async () => {
	const { view, memo, result, renders, setQuery, setRevision } = await refreshHarness();
	await view.loadInitialMobileMemos();
	Object.assign(view, {
		mobileSearchController: { cancelPendingRequest: () => assert.fail("关闭恢复不能再次协调移动请求") },
		forceRebuildCardFlow: () => assert.fail("搜索返回不能无条件重建卡片"),
		resetVisibleMemos: () => assert.fail("搜索返回不能无条件重置可见范围"),
		getCardFlowStateKey: () => getMemoListStateKey(view.getTodayTimeBuoyItems().map((item: { memo: MemoViewItem }) => item.memo)),
	});
	const before = renders.length;
	const current = { ...memo };
	setQuery(async () => result(1, [current]));
	await view.restoreCardFlowAfterMobileSearch();
	assert.equal(renders.length, before);
	assert.equal(view.findMemoById(memo.id), current, "复用显示时仍提交本次查询的当前对象");

	const changed = { ...memo, contentHash: "changed", contentSnapshot: "新的正文与引用" };
	setRevision(2); setQuery(async () => result(2, [changed]));
	await view.restoreCardFlowAfterMobileSearch();
	assert.equal(renders.length, before + 1);
	assert.equal(view.findMemoById(memo.id), changed);
});
