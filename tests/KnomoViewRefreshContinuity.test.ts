import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { ensureObsidianStub } from "./helpers/obsidianStub";
import { mergeTodayTimeBuoyFeed, TimeBuoyViewController } from "../src/ui/TimeBuoyViewController";
import { formatTimeBuoyDate } from "../src/utils/timeBuoyDate";
import type { TimeBuoyQueryResult } from "../src/types/timeBuoy";
import type { MemoViewItem } from "../src/types/memoView";
import { getMemoListStateKey } from "../src/ui/MemoRenderRevision";
import { KnomoViewStateController } from "../src/ui/KnomoViewStateController";

// 真实查询会按时间预算让出，避免机器负载影响夹具是否能读满分页。
const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
before(() => Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout, clearTimeout } }));
after(() => { if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow); else Reflect.deleteProperty(globalThis, "window"); });

test("普通列表今日浮标逐页置顶并保留普通记录，后台更新和关闭拒绝旧页", async () => {
	const { view, result, memo, setQuery } = await refreshHarness();
	const today = formatTimeBuoyDate(new Date());
	const cursor = { today, tab: "today" as const, catalogRevision: 1, coverageKey: "complete",
		primaryTargetDate: today, createdAtKey: memo.createdAt, observationKey: memo.id };
	setQuery(async () => ({ ...result(1), nextCursor: cursor }));
	await view.loadInitialMobileMemos();
	await waitForToday(view);
	const ordinary = { ...memo, id: "ordinary", createdAt: `${today}T12:00` };
	const second = { ...memo, id: "second", createdAt: `${today}T08:00` };
	Object.assign(view, {
		randomReunionController: { getSnapshot: () => ({ status: "idle", error: null }) },
		shuffleDayController: { getSnapshot: () => ({ status: "idle", error: null }) },
		trashMemoController: { getSnapshot: () => ({ trashLoading: false, trashError: null, trashMemos: [] }) },
		getFilteredMemos: () => [ordinary, memo], catalogDesktopTotalCount: null,
		catalogStatus: { content: "ready", catalog: "complete", projection: "ready" }, catalogCoverage: null,
		catalogCursor: null, renderNextCardBatch: () => {},
	});
	const keys = () => view.getCurrentCardFlowPresentation().memos.map((item: MemoViewItem) => item.id);
	assert.deepEqual(keys(), [memo.id, ordinary.id]);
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

test("今日浮标下一页故障保留原卡片，普通分页继续，浮标刷新后恢复优先", async () => {
	const { view, result, memo, setQuery } = await refreshHarness();
	const today = formatTimeBuoyDate(new Date());
	const todayCursor = { today, tab: "today" as const, catalogRevision: 1, coverageKey: "complete",
		primaryTargetDate: today, createdAtKey: memo.createdAt, observationKey: memo.id };
	const ordinaryCursor = { catalog: { catalogRevision: 1, createdAtKey: "old", observationKey: "ordinary" } };
	const firstPage = view.queryCatalogFeature;
	let ordinaryPages = 0, buoyPages = 0, failing = true;
	Object.assign(view, {
		renderHistoryLoadMore: () => {}, renderNextCardBatch: () => {},
		queryCatalogFeature: async (request: { cursor: unknown }) => {
			if (request.cursor) ordinaryPages++;
			return { ...await firstPage(), nextCursor: ordinaryCursor };
		},
	});
	setQuery(async cursor => {
		if (!cursor) return { ...result(1), nextCursor: todayCursor };
		buoyPages++;
		if (failing) throw new Error("today page unavailable");
		return result(1, [{ ...memo, id: "second" }]);
	});
	await view.reloadMemos(true);
	await waitForToday(view);
	const displayed = view.catalogTodayTimeBuoys;
	assert.equal(await view.loadNextCatalogPage(), true);
	assert.equal(await view.loadNextCatalogPage(), true);
	assert.equal(buoyPages, 1);
	assert.equal(ordinaryPages, 2);
	assert.equal(view.catalogTodayTimeBuoys, displayed);
	failing = false;
	await view.reloadMemos(true);
	await waitForToday(view);
	assert.equal(await view.loadNextCatalogPage(), true);
	assert.equal(buoyPages, 2);
	assert.equal(ordinaryPages, 2);
	assert.deepEqual(view.catalogTodayTimeBuoys.today.map((item: { memo: MemoViewItem }) => item.memo.id), [memo.id, "second"]);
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
	let query = async (_cursor?: TimeBuoyQueryResult["nextCursor"]) => result(revision);
	const renders: string[][] = [];
	const controller = new TimeBuoyViewController({
		getNow: () => new Date(), isTodayIndexReady: async () => ready,
		queryDate: (_date, cursor) => query(cursor), queryPage: async () => ({ ...result(revision), complete: true, nextCursor: null, metrics: { cursorReads: 0, observationsRead: 0, returned: 0 } }),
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
		setQuery: (value: typeof query) => { query = value; },
	};
}

test("同版本的今日浮标待就绪或失败时保留，确认空结果才移除", async () => {
	const { view, result, renders, setReady, setQuery } = await refreshHarness();
	await view.loadInitialMobileMemos();
	await waitForToday(view);
	const committed = view.catalogTodayTimeBuoys;
	assert.ok(committed);
	assert.deepEqual(renders, [["pinned"]]);
	for (const state of ["delayed", "failed", "mismatched"] as const) {
		setReady(state !== "delayed");
		setQuery(async () => {
			if (state === "failed") throw new Error("read failed");
			return result(2);
		});
		assert.equal(await view.reloadMemos(false), true);
		await waitForToday(view);
		assert.equal(view.catalogTodayTimeBuoys, committed);
		assert.equal(view.getTodayTimeBuoyItems().length, 1);
		assert.equal(view.cardFlowError, null);
	}
	setReady(true);
	setQuery(async () => result(1, []));
	assert.equal(await view.reloadMemos(false), true);
	await waitForToday(view);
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
	await waitForToday(view);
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
	await waitForToday(view);
	assert.equal(view.hasCommittedCatalogDesktopQuery, true);
	assert.equal(view.cardFlowError, null);
	assert.equal(view.catalogTodayTimeBuoys, null);
	assert.deepEqual(view.getTodayTimeBuoyItems(), []);
});

test("旧版或跨日浮标保持等待时，普通列表和分页资格先提交", async () => {
	const { view, result, setQuery, setRevision } = await refreshHarness();
	const page = view.queryCatalogFeature;
	const cursor = { catalog: { catalogRevision: 2, createdAtKey: "old", observationKey: "old" } };
	view.queryCatalogFeature = async () => ({ ...await page(), nextCursor: cursor });
	view.renderHistoryLoadMore = () => {};
	const prepareToday = view.timeBuoyViewController.prepareTodayOnly.bind(view.timeBuoyViewController);
	for (const stale of ["revision", "day"]) {
		let release!: (value: TimeBuoyQueryResult) => void;
		setRevision(2);
		setQuery(() => new Promise(resolve => { release = resolve; }));
		view.timeBuoyViewController.prepareTodayOnly = async () => {
			const snapshot = await prepareToday();
			return stale === "day" ? { ...snapshot, todayDate: "2021-01-01" } : snapshot;
		};
		assert.equal(await view.reloadMemos(true), true);
		assert.equal(view.catalogCursor, cursor);
		assert.equal(view.hasCommittedCatalogDesktopQuery, true);
		assert.equal(view.catalogTodayTimeBuoys, null);
		await new Promise(resolve => setImmediate(resolve));
		release(result(stale === "day" ? 2 : 1));
		await waitForToday(view);
		assert.equal(view.catalogTodayTimeBuoys, null);
		assert.equal(view.catalogCursor, cursor);
	}
});

async function waitForToday(view: { catalogTodayRequest?: AbortController }): Promise<void> {
	for (let attempt = 0; view.catalogTodayRequest && attempt < 100; attempt++) {
		await new Promise(resolve => setTimeout(resolve, 2));
	}
	assert.equal(view.catalogTodayRequest, undefined, "浮标请求必须结束");
}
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

test("日记自动保存期间保留首页三页、撤权旧卡并从新游标继续", async t => {
	for (const scenario of ["older", "latest", "properties", "shrink", "deleted-file", "commit-first", "racing"] as const) await t.test(scenario, async t => {
		const h = await expandedWindowHarness();
		const { view, read, store, requests } = h;
		t.after(() => store.close());
		const { TFile } = await import("obsidian");
		const before = view.memos as MemoViewItem[];
		const changed = before[scenario === "older" ? 120 : 0]!;
		const unchanged = before[scenario === "older" ? 0 : 120]!;
		const path = changed.dailyRef.path, source = h.contents.get(path)!;
		const file = new TFile();
		file.stat = { ctime: 1, mtime: 1, size: source.content.length };
		let body = source.content, version = 0, indexing = false, filePresent = true;
		let feedbackTimer: (() => void) | undefined;
		const feedback: string[] = [];
		let diskReads = 0;
		const scan = () => ({ state: indexing ? "scanning" as const : "idle" as const, failedFileCount: 0 });
		const complete = await store.getCoverage();
		const partial = { ...complete, kind: "partial" as const, pendingFileCount: 1, coveredFileCount: 1 };
		const oldCursor = view.catalogCursor;
		const ready = read.getDefaultFeedWaitStatus(complete);
		t.mock.method(read, "captureDefaultFeedSnapshot", () => {
			if (indexing && scenario !== "older") return null;
			const captured = version;
			return { coverage: indexing ? "recent" : "full", fromDate: indexing ? before[0]!.createdAt.slice(0, 10) : null,
				isCurrent: () => captured === version, isOutsideRecent: (candidate: string) => indexing && candidate === path,
				matchesRevision: async (revision: number) => revision === await store.getCatalogRevision() };
		});
		t.mock.method(read, "getDefaultFeedWaitStatus", () => ({ ...ready, scan: scan() }));
		const query = read.query.bind(read);
		t.mock.method(read, "query", async (...args: Parameters<typeof read.query>) => {
			requests.push(args[0]); const page = await query(...args);
			return { ...page, status: { ...page.status, scan: scan() } };
		});
		const production = Object.getPrototypeOf(view);
		Object.assign(view, {
			queryCatalogFeature: production.queryCatalogFeature,
			dailyReadingBodies: { getRevision: () => changed.catalog!.observationHandle.sourceRevision, noteRevision: async () => undefined },
			app: { vault: { getAbstractFileByPath: () => filePresent ? file : null, adapter: { exists: async () => filePresent },
				read: async () => { diskReads++; return body; } } },
			confirmedTodayTimeBuoys: [],
			shuffleDayController: { getSnapshot: () => ({ memos: [] }), applyMemoChanges: () => {} },
			trashMemoController: { getSnapshot: () => ({ trashMemos: [] }) },
			mobileSearchController: { isOpen: false, getDisplayedMemos: () => [], applyMemoChanges: () => {} },
			pageFeedbackEl: { win: { setTimeout: (callback: () => void, delay: number) => {
				assert.equal(delay, 1500); feedbackTimer = callback; return 1;
			}, clearTimeout: () => { feedbackTimer = undefined; } } },
			syncPageFeedback: () => {},
			reportViewRefreshFailure: (error: unknown, stage: string, sourceChanged?: boolean) => {
				if (!sourceChanged) throw error;
				feedback.push(stage);
			},
		});
		const shown = () => view.retainReadonlyMemoPresentation({ type: "items", mode: "memo", memos: view.getFilteredMemos() }).memos as MemoViewItem[];
		requests.length = 0;
		const original = diskReads;
		indexing = true;
		await store.setCoverage(partial);
		for (const update of ["first", "final"]) {
			version++;
			const memos = scenario === "shrink" ? "" : scenario === "properties" ? source.content
				: source.content.replace(changed.contentSnapshot, `saved ${update} #keep`);
			body = `---\nupdated: ${update}\n---\n` + memos;
			await view.checkConfirmedDailyFile(path, false, file);
			const renders = h.renders.length;
			await view.refresh();
			assert.deepEqual(shown().map(memo => memo.contentSnapshot), before.map(memo => memo.contentSnapshot));
			assert.equal(h.renders.length, renders, "短暂等待不重绘卡片");
			assert.equal(view.findMemoById(changed.id), null);
			assert.equal(view.findMemoById(unchanged.id), unchanged);
			assert.equal(view.catalogCursor, oldCursor);
			assert.equal(view.catalogRecentPreview, false);
			assert.equal(view.canLoadOlderMemoPeriods(), true);
			assert.equal(view.initialCatalogQueryPending, false);
			const attributes = new Map([["data-action", "load-more"]]);
			const footer = { getAttribute: (key: string) => attributes.get(key), setAttribute: (key: string, value: string) => attributes.set(key, value),
				remove: () => assert.fail("等待时保留原分页按钮") };
			const flow = view.cardFlowEl;
			view.cardFlowEl = { querySelector: () => footer };
			view.cardFlowCoordinator.remainingCount = 0;
			try { production.renderHistoryLoadMore.call(view); } finally { view.cardFlowEl = flow; }
			assert.equal(attributes.get("aria-disabled"), "true");
			const queried = requests.length;
			assert.equal(await view.loadNextCatalogPage(), false);
			assert.equal(requests.length, queried);
		}
		assert.ok(requests.every(request => request.cursor === null && request.fromDate !== undefined));
		assert.equal(requests.length, scenario === "older" ? 2 : 0);
		assert.equal(diskReads - original, 2, "每次保存只执行已有的正文核验读取");
		const expected = scenario === "properties" ? changed.contentSnapshot : scenario === "commit-first" ? "saved before event #keep"
			: scenario === "racing" ? "saved newest #keep" : "saved final #keep";
		if (scenario === "commit-first") {
			body = body.replace("saved final", "saved before event");
			await h.replace(path, body);
			await view.checkConfirmedDailyFile(path, false, file);
			await view.refresh();
		} else if (scenario === "deleted-file") {
			filePresent = false;
			await view.checkConfirmedDailyFile(path, false, undefined, true);
			await h.catalog.deleteFile(path);
			await h.waitForCatalogHandoffs();
		} else if (scenario === "racing") {
			let captured!: () => void, release!: () => void;
			const partitionRead = new Promise<void>(resolve => { captured = resolve; });
			const pending = new Promise<void>(resolve => { release = resolve; });
			const readFile = read.readDefaultFeedFile.bind(read);
			let first = true;
			t.mock.method(read, "readDefaultFeedFile", async (...args: Parameters<typeof readFile>) => {
				const partition = await readFile(...args);
				if (first) { first = false; captured(); await pending; }
				return partition;
			});
			try {
				await h.replace(path, body);
				const earlier = h.waitForCatalogHandoffs();
				await partitionRead;
				body = body.replace("saved final", "saved newest");
				await view.checkConfirmedDailyFile(path, false, file);
				await h.replace(path, body);
				await h.waitForCatalogHandoffs();
				assert.ok(shown().some(memo => memo.contentSnapshot === expected));
				release();
				await earlier;
			} finally { release(); }
		} else {
			await h.replace(path, body);
			await h.waitForCatalogHandoffs();
		}
		feedbackTimer?.();
		assert.deepEqual(feedback, [], "无关历史仍在扫描时不提示重新加载");
		assert.equal(view.findMemoById(changed.id), null, "旧操作仍然无效");
		assert.equal(view.findMemoById(unchanged.id), unchanged, "无关卡继续可操作");
		if (scenario === "older") assert.ok(shown().includes(changed), "同日跨页的旧卡保持只读");
		else if (scenario === "shrink" || scenario === "deleted-file") {
			assert.ok(shown().every(memo => memo.dailyRef.path !== path), "已确认日记删空或删除后移除旧卡");
		} else assert.ok(shown().some(memo => memo.id !== changed.id && memo.contentSnapshot === expected), "历史未就绪时已接纳新卡");
		assert.equal(await view.loadNextCatalogPage(), false, "交接仅更新该篇日记，旧游标继续暂停");
		indexing = false; version++;
		await store.setCoverage(complete);
		requests.length = 0;
		await view.refresh();
		const removed = scenario === "shrink" || scenario === "deleted-file";
		assert.equal(view.memos.length, removed ? 100 : 150);
		assert.equal(view.externallyInvalidatedDailyRevisions.size, 0);
		assert.equal(requests.length, removed ? 2 : 3);
		assert.ok(requests.every(request => request.fromDate === undefined));
		assert.notDeepEqual(view.catalogCursor, oldCursor);
		if (removed) {
			assert.equal(view.catalogCursor, null);
			assert.equal(await view.loadNextCatalogPage(), false);
			return;
		}
		assert.equal(await view.loadNextCatalogPage(), true);
		const first = await query({ limit: 150 });
		const last = await query({ limit: 50, cursor: first.nextCursor });
		assert.equal(view.memos.length, 200);
		assert.deepEqual(view.memos.map((memo: MemoViewItem) => memo.id), [...first.items, ...last.items].map(item => item.key));
		assert.ok(view.memos.some((memo: MemoViewItem) => memo.contentSnapshot === expected));
	});
});

test("在途旧页遇到保存、显式重建或视图失效时不再追加", async t => {
	for (const action of ["save", "rebuild", "filter", "hide", "daily-scope"] as const) await t.test(action, async t => {
		const { view, read, store, requests } = await expandedWindowHarness();
		t.after(() => store.close());
		const before = view.memos;
		const coverage = await store.getCoverage();
		let scanning = false, hidden = false;
		view.isPresentationHidden = () => hidden;
		t.mock.method(read, "captureDefaultFeedSnapshot", () => {
			const captured = scanning;
			return { coverage: captured ? "recent" : "full", fromDate: captured ? before[0].createdAt.slice(0, 10) : null,
				isCurrent: () => captured === scanning, isOutsideRecent: () => false,
				matchesRevision: async (revision: number) => revision === await store.getCatalogRevision() };
		});
		const query = view.queryCatalogFeature;
		let release!: () => void, started!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const entered = new Promise<void>(resolve => { started = resolve; });
		view.queryCatalogFeature = async (...args: Parameters<typeof read.query>) => {
			const page = await query(...args);
			if (args[0].cursor && !scanning) { started(); await gate; return page; }
			return { ...page, status: { ...page.status, scan: { state: "scanning", failedFileCount: 0 } } };
		};
		requests.length = 0;
		const late = view.loadNextCatalogPage();
		await entered;
		if (action === "save" || action === "rebuild") {
			scanning = true;
			await store.setCoverage({ ...coverage, kind: action === "rebuild" ? "rebuilding" : "partial", pendingFileCount: 1 });
		} else if (action === "filter") {
			view.isDefaultListState = Object.getPrototypeOf(view).isDefaultListState;
			view.viewStateController.scopeFilter = "with-link";
			await view.reloadCurrentCatalogQuery();
		} else if (action === "hide") {
			hidden = true;
		} else {
			view.invalidateConfirmedDailyMemos();
		}
		release();
		await late;
		assert.equal(requests.filter(request => request.cursor != null).length, 1, "仅有已经发出的旧页请求");
		if (action === "rebuild") {
			assert.equal(view.catalogRecentPreview, true);
			assert.equal(view.memos.length, 50);
		} else if (action === "filter") {
			assert.equal(view.memos.length, 0);
		} else {
			assert.equal(view.memos, before);
			assert.equal(view.catalogRecentPreview, false);
		}
		if (action === "hide") {
			hidden = false;
			view.queryCatalogFeature = query;
			await view.refresh();
			assert.equal(view.memos.length, 150);
		}
	});
});

test("单篇新增只在已经读到底时即时扩张窗口，原有第四页时先保护第三页页尾", async t => {
	for (const readToEnd of [false, true]) await t.test(readToEnd ? "已读到底" : "还有第四页", async t => {
		const h = await expandedWindowHarness(), { view, read, requests } = h;
		t.after(() => h.store.close());
		if (readToEnd) assert.equal(await view.loadNextCatalogPage(), true);
		const before = (view.memos as MemoViewItem[]).slice();
		const first = before[0]!, tail = before.at(-1)!;
		const oldCursor = view.catalogCursor;
		assert.equal(!!oldCursor, !readToEnd);
		const edit = await holdExternalHomeRefresh(h, t, first.dailyRef.path);
		await edit.commit(edit.content + "- 13:00 new memo at the top\n");
		assert.equal(view.findMemoById(first.id), null);
		assert.equal(view.findMemoById(tail.id), tail);
		assert.equal(view.canLoadOlderMemoPeriods(), !readToEnd);
		const waiting = edit.shown().map(memo => memo.contentSnapshot);
		const previous = before.map(memo => memo.contentSnapshot);
		assert.deepEqual(waiting, readToEnd ? ["new memo at the top", ...previous] : previous);
		assert.equal(await view.loadNextCatalogPage(), false);
		assert.equal(requests.length, 0, "恢复前不使用旧游标");

		await edit.finish();
		const expected = ["new memo at the top", ...previous];
		assert.deepEqual(edit.shown().map(memo => memo.contentSnapshot), expected.slice(0, readToEnd ? expected.length : 150));
		if (readToEnd) assert.equal(view.catalogCursor, null, "新增后完整窗口仍保留原尾卡");
		else {
			assert.notDeepEqual(view.catalogCursor, oldCursor);
			assert.equal(await view.loadNextCatalogPage(), true);
			assert.equal(await view.loadNextCatalogPage(), true);
			assert.equal(view.catalogCursor, null);
			const firstPage = await read.query({ limit: 150 });
			const tailPage = await read.query({ limit: 100, cursor: firstPage.nextCursor });
			assert.deepEqual((view.memos as MemoViewItem[]).map(memo => memo.id), [...firstPage.items, ...tailPage.items].map(item => item.key));
		}
		assert.equal(view.findMemoById(first.id), null, "新查询不会恢复旧句柄");
	});
});

test("页尾 Daily 已确认清空后立即移除旧卡，空位由新游标补齐", async t => {
	const h = await expandedWindowHarness(), { view, requests } = h;
	t.after(() => h.store.close());
	const olderDate = `${new Date().getFullYear() - 1}-01-01`, olderPath = `Daily/${olderDate}.md`;
	h.contents.set(olderPath, { date: olderDate, content: "" });
	await h.replace(olderPath, Array.from({ length: 100 }, (_, index) => `- 08:00 older memo ${index}\n`).join(""));
	const previousCoverage = await h.store.getCoverage();
	await h.store.setCoverage({ ...previousCoverage, totalFileCount: 3, coveredFileCount: 3 });
	await view.refresh();
	const tail: MemoViewItem = view.memos.at(-1)!;
	assert.ok(view.catalogCursor);
	const edit = await holdExternalHomeRefresh(h, t, tail.dailyRef.path);
	await edit.commit("## Memos\n");
	assert.equal(view.findMemoById(tail.id), null);
	assert.equal(edit.shown().length, 100);
	assert.ok(edit.shown().every(memo => memo.dailyRef.path !== tail.dailyRef.path));
	assert.equal(await view.loadNextCatalogPage(), false);
	assert.equal(requests.length, 0);
	await edit.finish();
	assert.equal(view.memos.length, 150);
	assert.equal(view.memos.at(-1).dailyRef.path, olderPath);
	assert.equal(await view.loadNextCatalogPage(), true);
	assert.equal(view.memos.length, 200);
	assert.equal(view.catalogCursor, null);
});

test("今日浮标还有下一页时，去掉或新增浮标均保留已接纳的置顶窗口", async t => {
	for (const change of ["移除浮标", "新增浮标"]) await t.test(change, async t => {
		const h = await expandedWindowHarness(true), { view } = h;
		t.after(() => h.store.close());
		await view.refreshDefaultTodayTimeBuoys(60);
		const before = view.getTodayTimeBuoyItems().map((item: { memo: MemoViewItem }) => item.memo) as MemoViewItem[];
		assert.equal(before.length, 60);
		const oldTodayCursor = view.catalogTodayTimeBuoys.todayCursor;
		assert.ok(oldTodayCursor);
		const day = view.catalogTodayTimeBuoys.todayDate;
		const selected = change === "移除浮标" ? before[10]! : view.memos.find((memo: MemoViewItem) =>
			memo.dailyRef.path === before[0]!.dailyRef.path && !memo.catalog!.timeBuoyDates.includes(day))!;
		const edit = await holdExternalHomeRefresh(h, t, selected.dailyRef.path);
		const controller: TimeBuoyViewController = view.timeBuoyViewController;
		const prepareToday = t.mock.method(controller, "prepareTodayOnly");
		const lines = edit.content.split("\n"), index = selected.catalog!.observationHandle.startLine;
		const original = lines[index]!;
		lines[index] = change === "移除浮标" ? original.replace(` @${day}`, "") : original + ` @${day}`;
		assert.notEqual(lines[index], original);
		await edit.commit(lines.join("\n"));
		assert.equal(view.findMemoById(selected.id), null);
		assert.equal(view.catalogTodayTimeBuoys.todayCursor, null, "展示窗口仅保留分页事实，旧浮标游标作废");
		assert.deepEqual(view.getTodayTimeBuoyItems().map((item: { memo: MemoViewItem }) => item.memo.id), before.map(memo => memo.id));
		assert.deepEqual(edit.shown().slice(0, 60).map(memo => memo.id), before.map(memo => memo.id));
		assert.equal(view.canLoadOlderMemoPeriods(), true);
		assert.equal(view.getAcceptedDefaultHistoryWindow().paginationPause.label, "list.loadMoreUnknown");
		assert.equal(await view.loadNextCatalogPage(), false);
		assert.equal(prepareToday.mock.callCount(), 0);

		await edit.finish();
		await waitForToday(view);
		const after = view.getTodayTimeBuoyItems().map((item: { memo: MemoViewItem }) => item.memo) as MemoViewItem[];
		assert.equal(after.length, 60);
		const label = selected.contentSnapshot.split(" ")[0];
		assert.equal(after.some(memo => memo.contentSnapshot.split(" ")[0] === label), change === "新增浮标");
		await view.loadNextCatalogPage();
		const count = view.getTodayTimeBuoyItems().length;
		assert.equal(count, change === "移除浮标" ? 89 : 90);
		if (change === "新增浮标") {
			assert.equal(await view.loadNextCatalogPage(), true);
			assert.equal(view.getTodayTimeBuoyItems().length, 91);
		}
		assert.ok(prepareToday.mock.calls.every(call => call.arguments[0] !== oldTodayCursor));
	});
});

async function holdExternalHomeRefresh(h: Awaited<ReturnType<typeof expandedWindowHarness>>, t: import("node:test").TestContext, path: string) {
	const { view, read, store, requests } = h;
	const { TFile } = await import("obsidian");
	const source = h.contents.get(path)!;
	const file = Object.assign(new TFile(), { path, stat: { ctime: 1, mtime: 1, size: source.content.length } });
	let body = source.content, held = true;
	const complete = await store.getCoverage(), status = read.getDefaultFeedWaitStatus(complete);
	t.mock.method(read, "captureDefaultFeedSnapshot", () => held ? null : {
		coverage: "full", fromDate: null, isCurrent: () => !held, isOutsideRecent: () => false,
		matchesRevision: async (revision: number) => revision === await store.getCatalogRevision(),
	});
	t.mock.method(read, "getDefaultFeedWaitStatus", () => ({ ...status, scan: { state: held ? "scanning" : "idle", failedFileCount: 0 } }));
	Object.assign(view, { app: { vault: { getAbstractFileByPath: (candidate: string) => candidate === path ? file : null, read: async () => body } },
		confirmedTodayTimeBuoys: [],
		shuffleDayController: { getSnapshot: () => ({ memos: [] }), applyMemoChanges() {} },
		trashMemoController: { getSnapshot: () => ({ trashMemos: [] }) },
		mobileSearchController: { isOpen: false, getDisplayedMemos: () => [], applyMemoChanges() {} },
		reportViewRefreshFailure: (error: unknown) => { throw error; },
	});
	await store.setCoverage({ ...complete, kind: "partial", pendingFileCount: 1 });
	requests.length = 0;
	return {
		content: body,
		shown: () => view.retainReadonlyMemoPresentation({ type: "items", mode: "memo",
			memos: mergeTodayTimeBuoyFeed(view.getFilteredMemos(), view.getTodayTimeBuoyItems()) }).memos as MemoViewItem[],
		commit: async (next: string) => {
			body = next; file.stat.mtime++; file.stat.size = body.length;
			await view.checkConfirmedDailyFile(path, false, file);
			await h.replace(path, body);
			await h.waitForCatalogHandoffs();
		},
		finish: async () => {
			held = false;
			await store.setCoverage(complete);
			await view.refresh();
		},
	};
}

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

test("任务和标签首次查询各有 51 条时保留第二页和精确总数", async t => {
	const production = Object.getPrototypeOf((await refreshHarness()).view);
	for (const filter of ["things", "tag"] as const) await t.test(filter, async () => {
		const { view, requests } = await expandedWindowHarness(false, false, true);
		view.getImmediateCatalogTotalCount = production.getImmediateCatalogTotalCount;
		view.isDefaultListState = production.isDefaultListState;
		view.catalogDesktopCountRun = 0;
		if (filter === "things") view.viewStateController.activeNav = "things";
		else view.viewStateController.activeTagKey = "filter-check";
		requests.length = 0;
		assert.equal(await view.reloadMemos(false), true);
		assert.equal(view.memos.length, 50);
		assert.ok(view.catalogCursor, "命中数超过首批时保留普通游标");
		assert.notEqual(view.catalogDesktopTotalCount, 50);
		for (let attempt = 0; view.catalogDesktopCountController && attempt < 100; attempt++) {
			await new Promise(resolve => setTimeout(resolve, 2));
		}
		assert.equal(view.catalogDesktopTotalCount, 51);
		assert.equal(await view.loadNextCatalogPage(), true);
		assert.equal(view.memos.length, 51);
		assert.equal(view.catalogCursor, null);
		assert.equal(requests.length, 2);
	});
});

test("往日漫游没有已选日期时，显式重试索引后可重新完成首次抽选", async t => {
	const { view, store } = await expandedWindowHarness();
	t.after(() => store.close());
	let selections = 0;
	let indexed = false;
	view.viewStateController.activeNav = "shuffleDay";
	view.externallyInvalidatedDailyRevisions = new Map([["Daily/2026-08-01.md", { revision: "outdated" }]]);
	view.reloadMemos = async () => true;
	view.shuffleDayController = {
		getSnapshot: () => ({ status: "failed", selectedDate: null }),
		reloadSelectedDate: async () => false,
		refresh: async () => { assert.equal(indexed, true); selections++; },
	};
	view.memoCommandService = { refreshLocalCatalog: async () => { indexed = true; } };
	view.onForceRefreshViews = () => view.refresh(true);
	await view.refresh();
	assert.equal(selections, 0, "普通后台刷新不会反复抽选");
	await view.refreshCatalogSyncState();
	assert.equal(selections, 1);
});

for (const scanState of ["waiting-retry", "scanning"] as const) test(`实际刷新在旧 Daily 复核失败时接纳近期页，恢复后补回三页 (${scanState})`, async t => {
	const h = await expandedWindowHarness();
	const { view, store, requests } = h;
	t.after(() => store.close());
	const { TFile } = await import("obsidian");
	const fullCoverage = await store.getCoverage();
	let mode: "recent" | "full" = "recent";
	const removed = view.memos[0] as MemoViewItem;
	const old = view.memos.find((memo: MemoViewItem) => memo.dailyRef.path !== removed.dailyRef.path) as MemoViewItem;
	let source = old;
	let readFails = true;
	let knownOutside = true;
	let diskRetry: Promise<void> | undefined;
	let retryReads = 0;
	Object.assign(view, {
		dailyReadingBodies: { getRevision: (path: string) => path === source.dailyRef.path ? source.catalog?.observationHandle.sourceRevision : undefined },
		app: { vault: {
			getAbstractFileByPath: () => new TFile(),
			read: async () => {
				if (diskRetry) { retryReads++; await diskRetry; }
				if (readFails) throw new Error("Daily 暂不可读");
				return h.contents.get(source.dailyRef.path)!.content;
			},
		} },
		reportViewRefreshFailure: () => {},
	});
	t.mock.method(h.read, "captureDefaultFeedSnapshot", () => {
		const coverage = mode;
		return { coverage, fromDate: coverage === "recent" ? removed.createdAt.slice(0, 10) : null, isCurrent: () => mode === coverage,
			isOutsideRecent: (path: string) => knownOutside && path === old.dailyRef.path,
			matchesRevision: async (revision: number) => revision === await store.getCatalogRevision() };
	});
	const read = h.read.query.bind(h.read);
	view.queryCatalogFeature = Object.getPrototypeOf(view).queryCatalogFeature;
	t.mock.method(h.read, "query", async (...args: Parameters<typeof h.read.query>) => {
		requests.push(args[0]);
		const page = await read(...args);
		return mode === "recent" ? { ...page, status: { ...page.status, scan: { state: scanState, failedFileCount: Number(scanState === "waiting-retry") } } } : page;
	});
	assert.equal(view.memos.length, 150);
	await store.setCoverage({ ...fullCoverage, kind: "partial", pendingFileCount: 1 });
	for (const blocked of [removed, old]) {
		source = blocked;
		knownOutside = false;
		readFails = true;
		requests.length = 0;
		await view.checkConfirmedDailyFile(source.dailyRef.path, false);
		await view.refresh();
		assert.equal(requests.length, 0);
		assert.equal(view.memos.length, 150);
		readFails = false;
		await view.checkConfirmedDailyFile(source.dailyRef.path, false);
	}
	knownOutside = true;
	readFails = true;
	await view.checkConfirmedDailyFile(old.dailyRef.path, false);
	await h.remove(removed);
	requests.length = 0;
	let releaseRetry!: () => void;
	diskRetry = new Promise<void>(resolve => { releaseRetry = resolve; });
	try {
		await view.refresh();
		assert.equal(requests.length, 1);
		assert.ok(requests[0]?.fromDate);
		assert.equal(view.memos.length, 50);
		assert.ok(!view.memos.some((memo: MemoViewItem) => memo.contentSnapshot === removed.contentSnapshot));
		assert.equal(view.catalogStatus.scan.state, scanState);
		assert.equal(view.catalogCursor, null);
		await view.refresh();
		assert.equal(requests.length, 2, "后台重试未结束时仍可刷新近期页");
		assert.equal(retryReads, 1, "后续刷新复用在途复核");
	} finally { releaseRetry(); diskRetry = undefined; }
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(view.confirmedDailyFileChecks.get(old.dailyRef.path)?.state, "failed");
	// 近期页替换旧窗口后，阅读位置缓存可以释放已离开视口的正文。
	view.dailyReadingBodies.getRevision = () => undefined;
	mode = "full";
	readFails = false;
	await store.setCoverage(fullCoverage);
	requests.length = 0;
	await view.refresh();
	assert.equal(view.memos.length, 150);
	assert.equal(view.confirmedDailyFileChecks.size, 0);
	assert.equal(requests.length, 3);
	assert.ok(requests.every(request => request.fromDate === undefined));
	assert.equal(await view.loadNextCatalogPage(), true);
	assert.equal(view.memos.length, 199);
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
	await waitForToday(h.view);
	await h.view.loadNextCatalogPage();
	await waitForToday(h.view);
	assert.equal(h.view.catalogTodayTimeBuoys.today.length, 60);
	assert.ok(h.view.catalogTodayTimeBuoys.todayCursor);
	const selected = h.view.catalogTodayTimeBuoys.today[10].memo as MemoViewItem;
	await h.remove(selected);
	await h.view.loadNextCatalogPage();
	await waitForToday(h.view);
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

async function expandedWindowHarness(pinned = false, referenced = false, filterCheck = false) {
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
			if (filterCheck && date === today && index < 51) return `- ${time} - [ ] ${date}-${index} #filter-check\n`;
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
	const read = new CatalogReadService({ catalog, canReadDefaultFeedFile: () => true }), production = Object.getPrototypeOf(view);
	const catalogHandoffs: Promise<void>[] = [];
	catalog.onChange((path, file) => {
		const handoff = path && view.handleCatalogFileCommitted(path, file?.sourceRevision ?? null);
		if (handoff) catalogHandoffs.push(handoff);
	});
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
	await waitForToday(view);
	while (view.memos.length < 150 || (pinned && view.catalogTodayTimeBuoys.todayCursor)) await view.loadNextCatalogPage();
	const replace = async (sourcePath: string, content: string) => {
		const source = contents.get(sourcePath)!;
		source.content = content;
		const parsed = await new DiaryMemoParser().parse({ sourcePath, logicalDate: source.date, bytes: new TextEncoder().encode(source.content) });
		await catalog.replaceFile({ inventory: { sourcePath, logicalDate: source.date, mtime: 2, size: source.content.length },
			sourceRevision: parsed.sourceRevision, observations: parsed.observations, parserVersion: 2, settingsFingerprint: "settings", auditedAt: 2 });
	};
	return { ...h, read, store, catalog, requests, contents, updateRefs, replace,
		waitForCatalogHandoffs: () => Promise.all(catalogHandoffs.splice(0)), remove: async (memo: MemoViewItem) => {
		const path = memo.dailyRef.path;
		await replace(path, contents.get(path)!.content.split("\n").filter(line => !line.includes(memo.contentSnapshot)).join("\n"));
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
	await waitForToday(view);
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
	await waitForToday(view);
	assert.equal(renders.length, before);
	assert.equal(view.findMemoById(memo.id), current, "复用显示时仍提交本次查询的当前对象");

	const changed = { ...memo, contentHash: "changed", contentSnapshot: "新的正文与引用" };
	setRevision(2); setQuery(async () => result(2, [changed]));
	await view.restoreCardFlowAfterMobileSearch();
	await waitForToday(view);
	assert.equal(renders.length, before + 2, "先撤下旧版浮标，确认新版后再显示");
	assert.equal(view.findMemoById(memo.id), changed);
});
