import assert from "node:assert/strict";
import { setImmediate as waitImmediate } from "node:timers/promises";
import test, { before, after } from "node:test";
import type { Plugin } from "obsidian";

const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
before(() => Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout: globalThis.setTimeout } }));
after(() => { if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow); else Reflect.deleteProperty(globalThis, "window"); });

import type { CatalogFeedInventory, CatalogQuery, MemoObservation } from "../src/types/catalog";

import { ensureObsidianStub } from "./helpers/obsidianStub";
import { createDeferred } from "./helpers/deferred";

const fullLibraryInventory = () => ({ coverage: "full" as const, fromDate: null, isCurrent: () => true, isOutsideRecent: () => false });

test("月报配置故障保留诊断，Daily 范围和主库版本仍独立校验", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store);
	const observation = makeObservation("Daily/2026-11-20.md", "2026-11-20", 1, "memo");
	await seedCatalog(catalog, store, [observation]);
	let dailyScopeCurrent = true;
	const read = new CatalogReadService({ catalog, getCurrentConfigurationStatus: () => "unavailable",
		captureDefaultFeedInventory: () => ({ coverage: "full", fromDate: null, isCurrent: () => dailyScopeCurrent, isOutsideRecent: () => false }) });
	const proof = read.captureDefaultFeedSnapshot();
	assert.equal(proof?.coverage, "full");
	const page = await read.query({ limit: 50 });
	assert.equal(page.items[0]?.observationHandle.sourcePath, observation.sourcePath);
	assert.equal(page.status.currentConfiguration, "unavailable");
	assert.equal(await proof?.matchesRevision(page.catalogRevision), true);
	dailyScopeCurrent = false;
	assert.equal(proof?.isCurrent(), false);
	assert.equal(read.captureDefaultFeedSnapshot(), null);
	dailyScopeCurrent = true;
	store.close();
	await store.open();
	assert.equal(proof?.isCurrent(), false);
	store.close();
});

test("过渡准入核对文件 Revision 时同时拒绝变化的 Catalog 快照及取消", async () => {
	await ensureObsidianStub();
	const { CatalogReadService, CatalogDiscoveryInvalidatedError } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store);
	const observation = makeObservation("Daily/2026-08-22.md", "2026-08-22", 1, "memo");
	await seedCatalog(catalog, store, [observation]);
	const service = new CatalogReadService({ catalog }), revision = await store.getCatalogRevision();
	assert.equal(await service.getFileSourceRevision(observation.sourcePath, revision), observation.sourceRevision);
	await seedCatalog(catalog, store, [{ ...observation, sourceRevision: "b".repeat(64) }]);
	await assert.rejects(service.getFileSourceRevision(observation.sourcePath, revision), CatalogDiscoveryInvalidatedError);
	const controller = new AbortController(); controller.abort();
	await assert.rejects(service.getFileSourceRevision(observation.sourcePath, await store.getCatalogRevision(), controller.signal), { name: "AbortError" });
	const currentRevision = await store.getCatalogRevision(), getFile = store.getFile.bind(store);
	store.getFile = async path => { const file = await getFile(path); store.close(); await store.open(); return file; };
	await assert.rejects(service.getFileSourceRevision(observation.sourcePath, currentRevision), CatalogDiscoveryInvalidatedError,
		"相同 Catalog 版本也不能跨 Store 生命周期消费文件核对结果");
});

test("相同计数共享扫描，取消一个使用者不影响另一个，版本和覆盖变化使缓存失效", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	await seedCatalog(catalog, store, [makeObservation("Daily/2026-08-22.md", "2026-08-22", 1, "same")]);
	const original = store.count.bind(store);
	let reads = 0;
	let release: (() => void) | undefined;
	let scanSignal: AbortSignal | undefined;
	store.count = async (request, signal) => {
		reads++;
		scanSignal = signal;
		await new Promise<void>(resolve => { release = resolve; });
		return original(request, signal);
	};
	const service = new CatalogReadService({ catalog });
	const controller = new AbortController();
	const canceled = service.count({ text: "same" }, controller.signal);
	const rejection = assert.rejects(canceled, { name: "AbortError" });
	const surviving = service.count({ text: "same" });
	await waitImmediate();
	assert.equal(reads, 1);
	controller.abort();
	assert.equal(scanSignal?.aborted, false);
	release?.();
	await rejection;
	assert.equal((await surviving).count, 1);
	assert.equal((await service.count({ text: "same" })).count, 1);
	assert.equal(reads, 1);
	store.count = async (request, signal) => { reads++; return original(request, signal); };
	await seedCatalog(catalog, store, [makeObservation("Daily/2026-08-22.md", "2026-08-22", 2, "same")]);
	assert.equal((await service.count({ text: "same" })).count, 1);
	assert.equal(reads, 2);
	await store.setCoverage({ kind: "partial", coveredFromDate: null, pendingFileCount: 1, coveredFileCount: 1, totalFileCount: 2 });
	assert.equal((await service.count({ text: "same" })).count, null);
	assert.equal(reads, 3);
	store.close();
});

test("最后一个计数使用者取消时传递取消，不缓存失败，后续查询可以重试", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	await seedCatalog(catalog, store, []);
	const original = store.count.bind(store);
	let aborted = false;
	store.count = async (_request, signal) => new Promise((_resolve, reject) => {
		signal?.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
	});
	const service = new CatalogReadService({ catalog });
	const controller = new AbortController();
	const work = service.count({}, controller.signal);
	const rejection = assert.rejects(work, { name: "AbortError" });
	await waitImmediate();
	controller.abort();
	await rejection;
	assert.equal(aborted, true);
	store.count = original;
	assert.equal((await service.count({})).count, 0);
	store.close();
});

test("计数失败保留不可用状态并允许后续重试", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	await seedCatalog(catalog, store, []);
	const original = store.count.bind(store);
	let failure: unknown = "count temporarily unavailable";
	store.count = async () => { throw failure; };
	const service = new CatalogReadService({ catalog });
	const unavailable = await service.count({ text: "memo" });
	assert.equal(unavailable.count, null);
	assert.equal(unavailable.complete, false);
	failure = new Error("count storage failed");
	assert.equal((await service.count({ text: "memo" })).count, null);
	store.count = original;
	assert.equal((await service.count({ text: "memo" })).count, 0);
	store.close();
});

test("重逢候选加载失败以 Error 报告，保留原错误且后续可以重试", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	await seedCatalog(catalog, store, []);
	const original = catalog.query.bind(catalog);
	let failure: unknown = "reunion temporarily unavailable";
	catalog.query = async () => { throw failure; };
	const service = new CatalogReadService({ catalog, now: () => new Date(2026, 7, 26) });
	await assert.rejects(service.getRandomReunionItems(10), error => error instanceof Error && error.message === failure);
	failure = new Error("reunion storage failed");
	await assert.rejects(service.getRandomReunionItems(10), error => error === failure);
	catalog.query = original;
	assert.deepEqual(await service.getRandomReunionItems(10), []);
	store.close();
});

test("今日浮标等待源 Daily 历史覆盖，扫描完成补齐历史浮标", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	await seedCatalog(catalog, store, [makeObservation("Daily/2026-08-22.md", "2026-08-22", 1, "today")]);
	await store.setCoverage({ kind: "partial", coveredFromDate: "2026-08-01", pendingFileCount: 1, coveredFileCount: 1, totalFileCount: 2 });
	const service = new CatalogReadService({ catalog });
	const partial = await service.queryTimeBuoysForDate("2026-08-22");
	assert.ok(partial.missingPeriods.length > 0);
	const historical = makeObservation("Daily/2020-01-01.md", "2020-01-01", 1, "historical buoy");
	historical.timeBuoyDates = ["2026-08-22"];
	await seedCatalogFiles(catalog, store, [historical]);
	const complete = await service.queryTimeBuoysForDate("2026-08-22");
	assert.deepEqual(complete.missingPeriods, []);
	assert.equal(complete.items.length, 1);
	assert.equal(complete.items[0]?.instance.targetDate, "2026-08-22");
	store.close();
});

test("浮标正文转换期间索引变化时拒绝提交旧页", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const path = "Daily/2026-08-22.md";
	await seedCatalog(catalog, store, [{ ...makeObservation(path, "2026-08-22", 1, "same"), timeBuoyDates: ["2026-08-22"] }]);
	const original = store.queryTimeBuoys.bind(store);
	store.queryTimeBuoys = async request => {
		const page = await original(request);
		await catalog.deleteFile(path);
		return page;
	};
	const page = await new CatalogReadService({ catalog }).queryTimeBuoyPage({ today: "2026-08-22", tab: "today", limit: 30 });
	assert.equal(page.invalidated, true);
	assert.deepEqual(page.items, []);
});

test("文本搜索的统计、查询和共享卡片筛选在全角及空白归一化后保持一致", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { filterCatalogMemos } = await import("../src/ui/KnomoMemoFilter");
	const { toCatalogMemoView } = await import("../src/types/memoView");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const contents = ["ＡＢＣ", "alpha   beta", "alpha\n\tbeta", "unrelated"];
	await seedCatalog(catalog, store, contents.map((content, index) => makeObservation("Daily/2026-08-22.md", "2026-08-22", index + 1, content)));
	const service = new CatalogReadService({ catalog });
	for (const [text, expected] of [["abc", 1], ["ＡＢＣ", 1], ["alpha beta", 2], ["ALPHA\t  BETA", 2], ["missing", 0]] as const) {
		const page = await service.query({ text, limit: 50 });
		const memos = page.items.map(toCatalogMemoView);
		assert.equal((await service.count({ text })).count, expected);
		assert.equal(memos.length, expected);
		assert.equal(filterCatalogMemos(memos, { text }).length, expected, `卡片筛选：${text}`);
	}
	await store.close();
});

test("实际 Catalog 链路按正文、标签、链接和图片搜索，并保留分钟精度", async () => {
	await ensureObsidianStub();
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { filterCatalogMemos } = await import("../src/ui/KnomoMemoFilter");
	const { toCatalogMemoView } = await import("../src/types/memoView");
	const sourcePath = "Daily/2026-09-01.md";
	const { observations } = new DiaryMemoParser().parseRevision({
		sourcePath, logicalDate: "2026-09-01", sourceRevision: "revision",
		content: "- 06:04 Hello Knomo #Project [[Linked note]] ![[clip.png]]\n",
	});
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	await seedCatalog(catalog, store, observations);
	const service = new CatalogReadService({ catalog });
	for (const text of ["hello knomo", "project", "linked note", "clip.png"]) {
		const page = await service.query({ text, limit: 1 });
		assert.equal(page.items.length, 1, text);
		assert.equal((await service.count({ text })).count, 1, text);
		const memo = toCatalogMemoView(page.items[0]);
		assert.equal(memo.createdAt, "2026-09-01T06:04");
		assert.deepEqual(filterCatalogMemos([memo], { text }), [memo], text);
	}
	store.close();
});

test("那年今日的实际视图查询、分页和统计均排除今天的三条 Memo", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const { KnomoViewStateController } = await import("../src/ui/KnomoViewStateController");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { indexedDB, IDBKeyRange } = await import("fake-indexeddb");
	const { formatDatePart } = await import("../src/utils/date");
	const { filterCatalogMemos } = await import("../src/ui/KnomoMemoFilter");
	const { toCatalogMemoView } = await import("../src/types/memoView");
	const today = new Date();
	const todayKey = formatDatePart(today);
	const oldKey = `${today.getFullYear() - 4}${todayKey.slice(4)}`;
	const view = Object.create(KnomoView.prototype) as {
		viewStateController: InstanceType<typeof KnomoViewStateController>;
		buildCatalogActiveQuery(loadAll: boolean): import("../src/types/catalogView").CatalogFeatureFilter;
	};
	view.viewStateController = Object.assign(new KnomoViewStateController(), { scopeFilter: "anniversary" });
	const query = view.buildCatalogActiveQuery(true);
	for (const store of [
		new InMemoryMemoCatalogStore(),
		new IndexedDbMemoCatalogStore(`anniversary-${Date.now()}`, { factory: indexedDB, keyRange: IDBKeyRange }),
	]) {
		const catalog = new MemoCatalogService(store);
		try {
			await seedCatalogFiles(catalog, store, [makeObservation(`Daily/${oldKey}.md`, oldKey, 1, "old")]);
			await catalog.replaceFile({
				inventory: { sourcePath: `Daily/${todayKey}.md`, logicalDate: todayKey, mtime: 1, size: 1 },
				sourceRevision: "a".repeat(64), parserVersion: 2, settingsFingerprint: "settings-1", auditedAt: 1,
				observations: [1, 2, 3].map((line) => makeObservation(`Daily/${todayKey}.md`, todayKey, line, `today-${line}`)),
			});
			const service = new CatalogReadService({ catalog });
			assert.equal((await service.count({})).count, 4);
			const all = await service.query({ ...query, limit: 50 });
			assert.deepEqual(all.items.map((item) => item.content), ["old"]);
			assert.equal((await service.count(query)).count, 1);
			const page = await service.query({ ...query, limit: 1 });
			assert.deepEqual(page.items.map((item) => item.content), ["old"]);
			if (page.nextCursor !== null) {
				assert.deepEqual((await service.query({ ...query, limit: 1, cursor: page.nextCursor })).items, []);
			}
			const unfiltered = await service.query({ limit: 50 });
			assert.deepEqual(filterCatalogMemos(unfiltered.items.map(toCatalogMemoView), query).map(item => item.contentSnapshot), ["old"]);
		} finally {
			await store.close();
		}
	}
});

test("今日浮标按页读取并拒绝 revision 或覆盖变化后的游标", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const observations = Array.from({ length: 65 }, (_, i) => ({
		...makeObservation("Daily/2026-08-22.md", "2026-08-22", i + 1, "same"), timeBuoyDates: ["2026-08-22"],
	}));
	await seedCatalog(catalog, store, observations);
	const service = new CatalogReadService({ catalog });
	const first = await service.queryTimeBuoysForDate("2026-08-22");
	assert.equal(first.items.length, 30);
	assert.ok(first.nextCursor);
	const second = await service.queryTimeBuoysForDate("2026-08-22", first.nextCursor);
	assert.equal(new Set([...first.items, ...second.items].map(item => item.memo.id)).size, 60);
	const third = await service.queryTimeBuoysForDate("2026-08-22", second.nextCursor);
	assert.equal(third.items.length, 5);
	assert.equal(third.nextCursor, null);
	await store.setCoverage({ ...(await store.getCoverage()), kind: "partial", pendingFileCount: 1 });
	const changedCoverage = await service.queryTimeBuoysForDate("2026-08-22", first.nextCursor);
	assert.equal(changedCoverage.invalidated, true);
	assert.deepEqual(changedCoverage.items, []);
	assert.ok(changedCoverage.missingPeriods.length);
	await catalog.deleteFile("Daily/2026-08-22.md");
	assert.equal((await service.queryTimeBuoysForDate("2026-08-22", first.nextCursor)).invalidated, true);
});


test("Catalog 查询失败时返回可展示的降级状态并请求后台扫描", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	class FailingStore extends InMemoryMemoCatalogStore {
		override async query(): Promise<never> {
			throw new Error("catalog unavailable");
		}
	}
	let scanRequests = 0;
	const service = new CatalogReadService({
		catalog: new MemoCatalogService(new FailingStore()),
		requestObservationScan: () => { scanRequests += 1; },
	});

	const page = await service.query({ limit: 50 });
	await waitImmediate();

	assert.equal(page.readState, "storage_unavailable");
	assert.equal(page.status.content, "unavailable");
	assert.equal(page.degraded, true);
	assert.equal(scanRequests, 1);
});


test("缓存候选池应用设备本地的最新 review 权重", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const unreviewed = makeObservation("Daily/2026-08-20.md", "2026-08-20", 1, "unreviewed random candidate");
	const recentlyReviewed = makeObservation("Daily/2026-08-21.md", "2026-08-21", 1, "recently reviewed candidate");
	await seedCatalogFiles(catalog, store, [unreviewed, recentlyReviewed]);
	const { LocalMemoReviewStore } = await import("../src/services/LocalMemoReviewStore");
	const { calculateRandomReunionWeight } = await import("../src/utils/randomReunion");
	let saved: unknown;
	const storage = { loadLocalStorage: () => saved, saveLocalStorage: (_key: string, value: unknown) => { saved = value; } };
	const service = new CatalogReadService({
		catalog,
		reviews: new LocalMemoReviewStore(storage),
		now: () => new Date(2026, 7, 26, 12, 0, 0),
		// 这个随机点能区分错误的权重 1 和近期冷却权重 0.01。
		random: () => 0.1,
	});

	assert.deepEqual(
		(await service.getRandomReunionItems(1)).map((item) => item.contentSnapshot),
		["recently reviewed candidate"],
	);
	await service.recordReview((await service.query({ limit: 10 })).items.find((item) => item.content === recentlyReviewed.content)!);
	const reviewedState = Object.values(new LocalMemoReviewStore(storage).read())[0];
	assert.ok(reviewedState?.lastReviewedAt?.endsWith("Z"));
	assert.equal(calculateRandomReunionWeight({ id: "reviewed", createdAt: `${recentlyReviewed.logicalDate}T12:34`, tags: [], dailyRef: { path: recentlyReviewed.sourcePath, heading: "Memos", lineNumberHint: 1 } }, reviewedState, new Date(2026, 7, 26, 12)), 0.01);
	const items = await service.getRandomReunionItems(1);

	assert.deepEqual(items.map((item) => item.contentSnapshot), ["unreviewed random candidate"]);
});

test("随机重逢从完整 Catalog 候选池筛选而不是只抽样 24 个日期", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const observations = Array.from({ length: 25 }, (_, index) => {
		const day = (index + 1).toString().padStart(2, "0");
		return makeObservation(
			`Daily/2026-07-${day}.md`,
			`2026-07-${day}`,
			1,
			index === 0 ? "oldest complete-catalog candidate" : "**",
		);
	});
	await seedCatalogFiles(catalog, store, observations);
	const service = new CatalogReadService({
		catalog,
		now: () => new Date(2026, 7, 26, 12, 0, 0),
		random: () => 0,
	});

	const items = await service.getRandomReunionItems(5);

	assert.deepEqual(items.map((item) => item.contentSnapshot), ["oldest complete-catalog candidate"]);
	assert.equal(items[0]?.catalog?.resolved.kind, "observation");
});

test("随机重逢按 Catalog revision 复用多页候选池", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const originalQuery = store.query.bind(store);
	let queryCalls = 0;
	store.query = async (request) => {
		queryCalls += 1;
		return originalQuery(request);
	};
	const catalog = new MemoCatalogService(store);
	const observations = Array.from({ length: 2_000 }, (_, index) => makeObservation(
		"Daily/2026-07-01.md",
		"2026-07-01",
		index + 1,
		`historical random candidate ${index.toString().padStart(4, "0")}`,
	));
	await seedCatalog(catalog, store, observations);
	const service = new CatalogReadService({
		catalog,
		now: () => new Date(2026, 7, 26, 12, 0, 0),
		random: () => 0,
	});

	assert.equal((await service.getRandomReunionItems(5)).length, 5);
	const firstLoadQueryCalls = queryCalls;
	assert.equal((await service.getRandomReunionItems(5)).length, 5);

	assert.ok(firstLoadQueryCalls > 2);
	assert.equal(queryCalls, firstLoadQueryCalls);
});

test("P8 重逢热缓存只读取选中正文，跨日重新纳入昨天的候选", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const observations = Array.from({ length: 300 }, (_, index) => makeObservation("Daily/2026-07-01.md",
		"2026-07-01", index + 1, `long enough candidate ${index}`));
	const todayMemo = makeObservation("Daily/2026-08-26.md", "2026-08-26", 1, "new yesterday candidate");
	await seedCatalog(catalog, store, observations);
	await seedCatalogFiles(catalog, store, [todayMemo]);
	let today = new Date(2026, 7, 26);
	const service = new CatalogReadService({ catalog, now: () => today, random: () => 0 });
	await service.getRandomReunionItems(5);
	let bodyReads = 0;
	const readSnapshot = catalog.readObservationSnapshot.bind(catalog);
	catalog.readObservationSnapshot = async (keys, signal) => { bodyReads += keys.length; return readSnapshot(keys, signal); };
	const items = await service.getRandomReunionItems(5);
	assert.equal(bodyReads, 5);
	assert.equal(items.length, 5);
	assert.ok(items.every((item) => item.createdAt.startsWith("2026-07-01")));
	today = new Date(2026, 7, 27);
	assert.equal((await service.getRandomReunionItems(1))[0]?.contentSnapshot, todayMemo.content);
});

test("Catalog revision 变化后随机重逢重建候选池", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const first = makeObservation("Daily/2026-07-01.md", "2026-07-01", 1, "first revision candidate");
	await seedCatalogFiles(catalog, store, [first]);
	const service = new CatalogReadService({
		catalog,
		now: () => new Date(2026, 7, 26, 12, 0, 0),
		random: () => 0,
	});
	assert.deepEqual((await service.getRandomReunionItems(5)).map((item) => item.contentSnapshot), [first.content]);
	const second = makeObservation("Daily/2026-07-02.md", "2026-07-02", 1, "second revision candidate");
	await catalog.replaceFile({
		inventory: { sourcePath: second.sourcePath, logicalDate: second.logicalDate, mtime: 1, size: 1 },
		sourceRevision: second.sourceRevision,
		observations: [second],
		parserVersion: 2,
		settingsFingerprint: "settings-1",
		auditedAt: 1,
	});
	await store.setCoverage({
		kind: "complete",
		configurationComplete: true,
		coveredFromDate: first.logicalDate,
		pendingFileCount: 0,
		coveredFileCount: 2,
		totalFileCount: 2,
	});

	const refreshed = await service.getRandomReunionItems(5);

	assert.deepEqual(new Set(refreshed.map((item) => item.contentSnapshot)), new Set([first.content, second.content]));
});

test("全库摘要和标签 facet 来自 Catalog 聚合，不受查询分页影响", async t => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const first = makeObservation("Daily/2026-08-20.md", "2026-08-20", 1, "中文 first");
	first.tags = ["#Project/Alpha"];
	first.images = [{ path: "first.png", altText: "", syntax: "obsidian_embed" }];
	const second = makeObservation("Daily/2026-08-21.md", "2026-08-21", 1, "second 42");
	second.tags = ["#project/alpha", "#Life"];
	await seedCatalogFiles(catalog, store, [first, second]);
	const service = new CatalogReadService({ catalog, captureDefaultFeedInventory: fullLibraryInventory });
	service.setLibraryIndexScope("Daily");

	assert.equal((await service.query({ limit: 1 })).items.length, 1);
	const read = store.readAggregateSnapshot.bind(store);
	const aggregate = t.mock.method(store, "readAggregateSnapshot");
	const metadata = t.mock.method(store, "readObservationSnapshot");
	for (const method of ["listDailyAggregates", "query", "count", "getCoverage", "getCatalogRevision"] as const) {
		t.mock.method(store, method, () => { throw new Error("Sidebar must use one aggregate snapshot"); });
	}
	const firstRead = service.getLibraryIndexes();
	assert.equal(service.getLibraryIndexes(), firstRead);
	const indexes = await firstRead;
	assert.equal(aggregate.mock.callCount(), 1);
	assert.equal(metadata.mock.callCount(), 2);
	assert.ok(metadata.mock.calls.every(call => call.arguments[0]?.length === 0));
	assert.equal(indexes?.complete, true);
	assert.deepEqual(indexes.value?.summary, { memoCount: 2, tagCount: 2, imageCount: 1, wordCount: 5 });
	assert.deepEqual(indexes.value?.facets, [
		{ key: "project/alpha", label: "project/alpha", count: 2 },
		{ key: "life", label: "Life", count: 1 },
	]);
	await store.setCoverage({ ...indexes.coverage, kind: "partial", pendingFileCount: 1 });
	assert.equal(await service.getLibraryIndexes(), null);
	assert.deepEqual(await service.getLibraryIndexStatus(), { complete: false, invalidated: false });
	await store.setCoverage(indexes.coverage);
	assert.equal(await service.getLibraryIndexes(), indexes);
	assert.deepEqual(await service.getLibraryIndexStatus(), { complete: true, invalidated: false });
	assert.equal(aggregate.mock.callCount(), 1, "覆盖恢复同一版本及设置检查无需聚合");
	await catalog.deleteFile(second.sourcePath);
	t.mock.method(store, "readAggregateSnapshot", async () => ({ ...await read(), invalidated: true }));
	assert.equal(await service.getLibraryIndexes(), null);
});

test("侧栏轻量检查结束后只在仍有可见分栏时启动全量聚合", async t => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	for (const anotherVisible of [false, true]) await t.test(anotherVisible ? "另一分栏仍可见" : "没有可见分栏", async t => {
		const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store);
		await seedCatalogFiles(catalog, store, [makeObservation("Daily/2026-08-20.md", "2026-08-20", 1, "memo")]);
		const service = new CatalogReadService({ catalog, captureDefaultFeedInventory: fullLibraryInventory });
		service.setLibraryIndexScope("Daily");
		const aggregate = t.mock.method(store, "readAggregateSnapshot");
		const release = createDeferred<void>();
		const readMetadata = store.readObservationSnapshot.bind(store);
		const metadata = t.mock.method(store, "readObservationSnapshot", async (keys: readonly string[]) => {
			await release.promise;
			return readMetadata(keys);
		});
		let firstVisible = true;
		const first = service.getLibraryIndexes(() => firstVisible);
		if (anotherVisible) assert.equal(service.getLibraryIndexes(() => anotherVisible), first);
		assert.equal(metadata.mock.callCount(), 1);
		firstVisible = false;
		release.resolve();
		const result = await first;
		assert.equal(aggregate.mock.callCount(), Number(anotherVisible));
		assert.equal(result?.value?.summary.memoCount ?? null, anotherVisible ? 1 : null);
		if (!anotherVisible) {
			firstVisible = true;
			assert.equal((await service.getLibraryIndexes(() => firstVisible))?.value?.summary.memoCount, 1);
			assert.equal(aggregate.mock.callCount(), 1);
		}
		store.close();
	});
});

test("部分扫描只开放已覆盖范围，不伪装成完整全库统计", async t => {
	await ensureObsidianStub();
	const { CatalogReadService, buildRecordStatsCatalogQuery } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	await seedCatalogFiles(catalog, store, [makeObservation("Daily/2026-08-20.md", "2026-08-20", 1, "known")]);
	await store.setCoverage({
		kind: "partial",
		configurationComplete: true,
		coveredFromDate: "2026-08-01",
		pendingFileCount: 2,
		coveredFileCount: 1,
		totalFileCount: 3,
	});
	let proof: CatalogFeedInventory | null = null;
	const service = new CatalogReadService({ catalog, captureDefaultFeedInventory: () => proof });
	service.setLibraryIndexScope("Daily");
	const aggregate = t.mock.method(store, "readAggregateSnapshot");

	for (const inventory of [fullLibraryInventory(), { ...fullLibraryInventory(), coverage: "recent" as const }, null]) {
		proof = inventory;
		assert.equal(await service.getLibraryIndexes(), null);
	}
	assert.equal(aggregate.mock.callCount(), 0);
	assert.equal(await service.getCoverageForRange("2026-08-01", "2026-08-31"), true);
	assert.equal(await service.getCoverageForRange("2026-07-31", "2026-08-31"), false);
	assert.equal((await service.count({ fromDate: "2026-08-01", toDate: "2026-08-31" })).count, 1);
	assert.equal((await service.count({})).count, null);
	await store.setCoverage({
		kind: "rebuilding",
		configurationComplete: true,
		coveredFromDate: "2026-08-20",
		pendingFileCount: 2,
		coveredFileCount: 1,
		totalFileCount: 3,
	});
	assert.equal(await service.getCoverageForRange("2026-08-20", "2026-08-20"), true);
	assert.equal(await service.getCoverageForRange("2026-08-19", "2026-08-20"), false);
	const pending = await service.query({ ...buildRecordStatsCatalogQuery({
		type: "range",
		startDate: "2026-07-01",
		endDateExclusive: "2026-09-01",
	}).query, limit: 50 });
	// 统一查询展示已索引条目，同时保留历史构建状态和未知总数。
	assert.deepEqual(pending.items.map(item => item.content), ["known"]);
	assert.equal(pending.status.content, "scanning");
	assert.equal(pending.readState, "history_building");
	assert.equal((await service.count(buildRecordStatsCatalogQuery({
		type: "range",
		startDate: "2026-07-01",
		endDateExclusive: "2026-09-01",
	}).query)).count, null);
});

test("往日漫游按同日号查询、排除当天并支持跨页", async () => {
	await ensureObsidianStub();
	const { CatalogReadService, buildReviewCatalogQuery } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	await seedCatalogFiles(catalog, store, [
		makeObservation("Daily/2026-03-15.md", "2026-03-15", 1, "today"),
		makeObservation("Daily/2026-02-15.md", "2026-02-15", 1, "february"),
		makeObservation("Daily/2025-11-15.md", "2025-11-15", 1, "november"),
		makeObservation("Daily/2025-03-14.md", "2025-03-14", 1, "other day"),
	]);
	const service = new CatalogReadService({ catalog, });

	const first = await service.query({ ...buildReviewCatalogQuery(new Date(2026, 2, 15)), limit: 1 });
	const second = await service.query({ ...buildReviewCatalogQuery(new Date(2026, 2, 15)), limit: 1, cursor: first.nextCursor });
	const count = await service.count(buildReviewCatalogQuery(new Date(2026, 2, 15)));

	assert.deepEqual(first.items.map((item) => item.content), ["february"]);
	assert.deepEqual(second.items.map((item) => item.content), ["november"]);
	assert.equal(second.nextCursor, null);
	assert.equal(count.count, 2);
	assert.equal(count.complete, true);
	assert.equal(count.catalogRevision, first.catalogRevision);
});

test("2 月 29 日往日漫游只返回历史闰日", async () => {
	await ensureObsidianStub();
	const { CatalogReadService, buildReviewCatalogQuery } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	await seedCatalogFiles(catalog, store, [
		makeObservation("Daily/2024-02-29.md", "2024-02-29", 1, "today"),
		makeObservation("Daily/2020-02-29.md", "2020-02-29", 1, "leap day"),
		makeObservation("Daily/2023-03-29.md", "2023-03-29", 1, "march"),
	]);
	const service = new CatalogReadService({ catalog, });

	const page = await service.query({ ...buildReviewCatalogQuery(new Date(2024, 1, 29)), limit: 50 });

	assert.deepEqual(page.items.map((item) => item.content), ["leap day"]);
});

test("记录统计钻取在分页前处理标签、引用、小时和并列日期", async () => {
	await ensureObsidianStub();
	const { CatalogReadService, buildRecordStatsCatalogQuery } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const parentTag = makeObservation("Daily/2026-08-01.md", "2026-08-01", 1, "parent");
	parentTag.tags = ["#Project/Alpha"];
	parentTag.time = "09:10";
	const explicitReference = makeObservation("Daily/2026-08-02.md", "2026-08-02", 1, "explicit [[Daily#^abc]]");
	explicitReference.time = "09:20";
	const identityReference = makeObservation("Daily/2026-08-03.md", "2026-08-03", 1, "identity");
	identityReference.time = "12:00";
	const image = makeObservation("Daily/2026-08-04.md", "2026-08-04", 1, "image");
	image.images = [{ path: "image.png", altText: "", syntax: "obsidian_embed" }];
	await seedCatalogFiles(catalog, store, [parentTag, explicitReference, identityReference, image]);
	const service = new CatalogReadService({ catalog, });

	const range = { startDate: "2026-08-01", endDateExclusive: "2026-08-05" };
	assert.deepEqual((await service.query({ ...buildRecordStatsCatalogQuery({ type: "day", date: "2026-08-03" }).query, limit: 50 })).items.map((item) => item.content), ["identity"]);
	assert.equal((await service.query({ ...buildRecordStatsCatalogQuery({ type: "month", month: "2026-08" }).query, limit: 50 })).items.length, 4);
	assert.equal((await service.query({ ...buildRecordStatsCatalogQuery({ type: "range", ...range }).query, limit: 50 })).items.length, 4);
	assert.deepEqual((await service.query({ ...buildRecordStatsCatalogQuery({ type: "with-tag", ...range }).query, limit: 50 })).items.map((item) => item.content), ["parent"]);
	assert.equal((await service.query({ ...buildRecordStatsCatalogQuery({ type: "no-tag", ...range }).query, limit: 50 })).items.length, 3);
	assert.deepEqual((await service.query({ ...buildRecordStatsCatalogQuery({ type: "with-image", ...range }).query, limit: 50 })).items.map((item) => item.content), ["image"]);
	assert.deepEqual((await service.query({ ...buildRecordStatsCatalogQuery({ type: "tag", ...range, tagKey: "project", tagLabel: "Project" }).query, limit: 50 })).items.map((item) => item.content), []);
	assert.deepEqual((await service.query({ ...buildRecordStatsCatalogQuery({ type: "hour", ...range, hour: 9 }).query, limit: 50 })).items.map((item) => item.content), ["explicit [[Daily#^abc]]", "parent"]);
	const references = await service.query({ ...buildRecordStatsCatalogQuery({ type: "references", ...range }).query, limit: 1 });
	assert.equal(references.nextCursor, null, "统一 evaluator 在分页前判定引用条件，不提供无结果的额外页面");
	const referenceCount = await service.count(buildRecordStatsCatalogQuery({ type: "references", ...range }).query);
	assert.deepEqual(references.items.map((item) => item.content), ["explicit [[Daily#^abc]]"]);
	assert.equal(referenceCount.count, 1);
	assert.equal(referenceCount.complete, true);
	assert.deepEqual((await service.query({ ...buildRecordStatsCatalogQuery({ type: "max-daily-notes", dates: ["2026-08-01", "2026-08-04"] }).query, limit: 50 })).items.map((item) => item.content), ["image", "parent"]);
	assert.deepEqual((await service.query({ ...buildRecordStatsCatalogQuery({ type: "max-daily-words", dates: ["2026-08-02", "2026-08-03"] }).query, limit: 50 })).items.map((item) => item.content), ["identity", "explicit [[Daily#^abc]]"]);
});

test("记录统计从 Daily aggregate 构建，引用计数取当前 Markdown", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const tagged = makeObservation("Daily/2026-08-01.md", "2026-08-01", 1, "中文 hello");
	tagged.tags = ["#Work/Project"];
	tagged.time = "08:30";
	const related = makeObservation("Daily/2026-08-02.md", "2026-08-02", 1, "related memo");
	related.time = "22:00";
	await seedCatalogFiles(catalog, store, [tagged, related]);
	const service = new CatalogReadService({ catalog, });

	const prepared = await service.buildRecordStats(async () => undefined, () => true);

	assert.deepEqual(prepared?.overview, { memoCount: 2, wordCount: 5, recordDayCount: 2 });
	assert.equal(prepared?.daily.get("2026-08-02")?.referenceMemoCount, 0);
	assert.equal(prepared?.daily.get("2026-08-01")?.hourCounts[8], 1);
	assert.equal(prepared?.daily.get("2026-08-01")?.tagMemoCounts.get("work/project"), 1);
	assert.equal(prepared?.daily.get("2026-08-01")?.tagMemoCounts.get("work"), undefined);
	assert.equal(prepared?.tagDisplayNames.get("work/project"), "Work/Project");
});

test("Daily 混合时间精度、重复 occurrence、分页与版本刷新贯穿查询、计数和统计", async () => {
	await ensureObsidianStub();
	const { createHash } = await import("node:crypto");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { CatalogReadService, buildRecordStatsCatalogQuery } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const parser = new DiaryMemoParser(async (bytes) => createHash("sha256").update(bytes).digest("hex"));
	const text = "## Memos\n- 10:30 same\n- 10:30:00 same\n- 10:30:27 later\n- 10:30 same\n";
	const parse = (content: string) => parser.parse({
		sourcePath: "Daily/2026-08-22.md", logicalDate: "2026-08-22", bytes: Buffer.from(content),
	});
	await seedCatalog(catalog, store, (await parse(text)).observations);
	const service = new CatalogReadService({ catalog, });
	const first = await service.query({ limit: 2 });
	const second = await service.query({ limit: 2, cursor: first.nextCursor });
	const items = [...first.items, ...second.items];
	assert.deepEqual(items.map((item) => item.createdAt), [
		"2026-08-22T10:30:27", "2026-08-22T10:30", "2026-08-22T10:30:00", "2026-08-22T10:30",
	]);
	assert.deepEqual(items.map((item) => item.observation.startLine), [3, 4, 2, 1]);
	assert.equal(new Set(items.map((item) => item.key)).size, 4);
	assert.ok(items.every(item => item.resolved.kind === "observation" && item.capabilities.markdown.edit));
	assert.equal("snapshotRevision" in first, false);
	assert.equal((await service.count({})).count, 4);
	assert.equal((await service.count(buildRecordStatsCatalogQuery({ type: "hour", startDate: "2026-08-22", endDateExclusive: "2026-08-23", hour: 10 }).query)).count, 4);
	assert.equal((await service.buildRecordStats(async () => {}, () => true))?.daily.get("2026-08-22")?.hourCounts[10], 4);
	const repeated = await service.query({ limit: 4 });
	assert.deepEqual(repeated.items.map(item => item.renderKey), items.map(item => item.renderKey));
	await seedCatalog(catalog, store, (await parse(`${text}\n`)).observations);
	assert.equal((await service.query({ limit: 2, cursor: first.nextCursor })).invalidated, true);
	const refreshed = await service.query({ limit: 4 });
	assert.ok(refreshed.items.every((item) => !items.some((old) => old.key === item.key)));
	assert.deepEqual(refreshed.items.map((item) => item.createdAt), items.map((item) => item.createdAt));
	assert.equal(items[0]?.observationHandle.sourceRevision, (await parse(text)).sourceRevision);
});

test("共享重逢冷池取消一个消费者不影响另一个，最后取消后停止分页且不发布池", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	for (const survives of [true, false]) {
		const store = new InMemoryMemoCatalogStore();
		const catalog = new MemoCatalogService(store);
		await seedCatalog(catalog, store, Array.from({ length: 350 }, (_, i) => makeObservation("Daily/2026-08-01.md", "2026-08-01", i + 1, `long enough ${i}`)));
		const query = catalog.query.bind(catalog);
		let calls = 0;
		let release: () => void = () => {};
		const gate = new Promise<void>(resolve => { release = resolve; });
		let querySignal: AbortSignal | undefined, scans = 0;
		catalog.query = async (request, signal) => {
			calls++; querySignal = signal;
			if (calls === 1) await new Promise<void>((resolve, reject) => {
				const abort = () => reject(signal?.reason);
				signal?.addEventListener("abort", abort, { once: true });
				void gate.then(() => { signal?.removeEventListener("abort", abort); resolve(); });
			});
			return query(request, signal);
		};
		const service = new CatalogReadService({ catalog, now: () => new Date(2026, 7, 26), requestObservationScan: () => { scans++; } });
		const first = new AbortController();
		const work = service.getRandomReunionItems(10, { signal: first.signal });
		const rejected = assert.rejects(work, { name: "AbortError" });
		const survivor = survives ? service.getRandomReunionItems(10) : null;
		await waitImmediate();
		assert.equal(calls, 1);
		first.abort();
		await rejected;
		assert.ok(querySignal);
		assert.equal(querySignal.aborted, !survives, "共享池只在最后消费者取消时终止底层查询");
		release();
		if (survivor !== null) {
			assert.equal((await survivor).length, 10);
			assert.equal(calls, 3);
		} else {
			await waitImmediate();
			await waitImmediate();
			assert.equal(calls, 1);
			assert.equal((await service.getRandomReunionItems(10)).length, 10);
			assert.equal(calls, 4);
		}
		assert.equal(scans, 0);
		store.close();
	}
});

test("重逢持续失效最多三次完整尝试；覆盖不完整不能当作空库", async () => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	await seedCatalog(catalog, store, []);
	const query = catalog.query.bind(catalog);
	let calls = 0;
	catalog.query = async request => { calls++; return { ...await query(request), invalidated: true }; };
	const service = new CatalogReadService({ catalog, now: () => new Date(2026, 7, 26) });
	await assert.rejects(service.getRandomReunionItems(10), /try again later/);
	assert.equal(calls, 3);
	catalog.query = query;
	await store.setCoverage({ kind: "partial", coveredFromDate: null, coveredFileCount: 0, totalFileCount: 1, pendingFileCount: 1 });
	await assert.rejects(service.getRandomReunionItems(10), /complete Catalog coverage/);
	store.close();
});

test("真实 Daily 元数据的纯图片、Wiki 与 Markdown 链接进入重逢冷池", async () => {
	await ensureObsidianStub();
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { createHash } = await import("node:crypto");
	const parser = new DiaryMemoParser(async bytes => createHash("sha256").update(bytes).digest("hex"));
	const { observations } = await parser.parse({ sourcePath: "Daily/2026-08-01.md", logicalDate: "2026-08-01", bytes: Buffer.from("## Memos\n- 08:00 ![[photo.png]]\n- 09:00 [[a]]\n- 10:00 [a](https://example.com)\n- 11:00 short\n") });
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	await seedCatalog(catalog, store, observations);
	const items = await new CatalogReadService({ catalog, now: () => new Date(2026, 7, 26) }).getRandomReunionItems(10);
	assert.equal(items.length, 4);
	assert.deepEqual(new Set(items.map(item => item.contentSnapshot)), new Set(["![[photo.png]]", "[[a]]", "[a](https://example.com)", "short"]));
	store.close();
});

test("往日漫游区分正常建库、配置和读库故障，并核对当前清单", async t => {
	await ensureObsidianStub();
	const { CatalogReadService, CatalogHistoryBuildingError } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { t: translate } = await import("../src/i18n");
	const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store);
	await seedCatalog(catalog, store, [makeObservation("Daily/2026-08-01.md", "2026-08-01", 1, "memo")]);
	t.after(() => store.close());
	const complete = await store.getCoverage();
	const partial = { ...complete, kind: "rebuilding" as const, pendingFileCount: 1 };
	let scan: import("../src/types/catalogView").CatalogScanSnapshot = { state: "scanning", failedFileCount: 0 };
	let verified = false;
	const read = new CatalogReadService({ catalog, getScanSnapshot: () => scan,
		captureDefaultFeedInventory: () => verified ? { coverage: "full", fromDate: null, isCurrent: () => verified,
			isOutsideRecent: () => false } : null });
	const aggregates = t.mock.method(catalog, "listDailyAggregates");
	await store.setCoverage(partial);
	await assert.rejects(read.readDailyAggregateSnapshot(), CatalogHistoryBuildingError);
	await store.setCoverage({ ...partial, configurationComplete: false });
	await assert.rejects(read.readDailyAggregateSnapshot(), { message: translate("service.dailyNotesDisabled") });
	await store.setCoverage(partial);
	scan = { state: "waiting-retry", failedFileCount: 1 };
	await assert.rejects(read.readDailyAggregateSnapshot(), { message: translate("catalog.partialReadFailed") });
	scan = { state: "scanning", failedFileCount: 0 };
	await store.setCoverage(complete);
	await assert.rejects(read.readDailyAggregateSnapshot(), CatalogHistoryBuildingError, "存量完整标记不能证明当前清单");
	assert.equal(aggregates.mock.callCount(), 0);
	verified = true;
	scan = { state: "idle", failedFileCount: 0 };
	const snapshot = await read.readDailyAggregateSnapshot();
	assert.equal(snapshot.aggregates.length, 1);
	verified = false;
	assert.equal(await read.isDiscoverySnapshotCurrent(snapshot), false);
	t.mock.method(store, "getCoverage", async () => { throw new Error("Failed to read IndexedDB"); });
	await assert.rejects(read.readDailyAggregateSnapshot(), { message: translate("catalog.storageUnavailable") });
});

test("覆盖读取跨过扫描完成时，往日漫游仍能完成首次抽选", async t => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { PluginDataStore } = await import("../src/services/PluginDataStore");
	const { ShuffleDayService } = await import("../src/services/ShuffleDayService");
	const date = "2026-08-01", now = () => new Date(2026, 9, 5);
	for (const staleCoverage of [false, true]) await t.test(staleCoverage ? "返回旧覆盖" : "返回新覆盖", async context => {
		const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store);
		context.after(() => store.close());
		await seedCatalog(catalog, store, [makeObservation(`Daily/${date}.md`, date, 1, "memo")]);
		const complete = await store.getCoverage();
		let settled = false;
		context.mock.method(store, "getCoverage", async () => {
			if (settled) return complete;
			settled = true;
			return staleCoverage ? { ...complete, kind: "partial" as const, pendingFileCount: 1 } : complete;
		});
		const read = new CatalogReadService({ catalog, now,
			getScanSnapshot: () => ({ state: settled ? "idle" : "scanning", failedFileCount: 0 }),
			captureDefaultFeedInventory: () => settled ? { coverage: "full", fromDate: null, isCurrent: () => settled,
				isOutsideRecent: () => false } : null });
		const shuffle = new ShuffleDayService(new PluginDataStore({ loadData: async () => null } as Plugin), now);
		const result = await shuffle.selectCatalogShuffleDay(read);
		assert.ok(result.status === "ready");
		assert.equal(result.selectedDate, date);
	});
});

test("漫游日期分页取全且保留原时间精度与同文 occurrence，跨版本不得混合", async () => {
	await ensureObsidianStub();
	const { CatalogReadService, CatalogDiscoveryInvalidatedError } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const observations = Array.from({ length: 175 }, (_, i) => ({ ...makeObservation("Daily/2026-08-01.md", "2026-08-01", i + 1, "same"), time: i % 2 === 0 ? "09:00" : "09:00:01" }));
	await seedCatalog(catalog, store, observations);
	const service = new CatalogReadService({ catalog, now: () => new Date(2026, 9, 5) });
	const snapshot = await service.readDailyAggregateSnapshot();
	const memos = await service.listMemoViewsForDate("2026-08-01", { snapshot });
	assert.equal(memos.length, 175);
	assert.equal(new Set(memos.map(memo => memo.id)).size, 175);
	assert.equal(memos.filter(memo => memo.createdAt.endsWith("T09:00")).length, 88);
	const original = service.query.bind(service);
	let changed = false;
	service.query = async request => {
		const page = await original(request);
		if (!changed) { changed = true; await seedCatalog(catalog, store, observations.map(item => ({ ...item, sourceRevision: "b".repeat(64) }))); }
		return page;
	};
	await assert.rejects(service.listMemoViewsForDate("2026-08-01", { snapshot }), CatalogDiscoveryInvalidatedError);
	const fresh = await service.listMemoViewsForDate("2026-08-01");
	assert.equal(fresh.length, 175);
	assert.ok(fresh.every(memo => !memos.some(old => old.id === memo.id)));
	store.close();
});

async function seedCatalog(
	catalog: import("../src/services/MemoCatalogService").MemoCatalogService,
	store: import("../src/services/MemoCatalogStore").MemoCatalogStore,
	observations: readonly MemoObservation[],
): Promise<void> {
	await catalog.open();
	await catalog.replaceFile({
		inventory: {
			sourcePath: observations[0]?.sourcePath ?? "Daily/2026-08-22.md",
			logicalDate: observations[0]?.logicalDate ?? "2026-08-22",
			mtime: 1,
			size: 1,
		},
		sourceRevision: observations[0]?.sourceRevision ?? "revision-1",
		observations,
		parserVersion: 1,
		settingsFingerprint: "settings-1",
		auditedAt: 1,
	});
	await store.setCoverage({
		kind: "complete",
		coveredFromDate: "2026-08-22",
		pendingFileCount: 0,
		coveredFileCount: 1,
		totalFileCount: 1,
	});
}

async function seedCatalogFiles(
	catalog: import("../src/services/MemoCatalogService").MemoCatalogService,
	store: import("../src/services/MemoCatalogStore").MemoCatalogStore,
	observations: readonly MemoObservation[],
): Promise<void> {
	await catalog.open();
	for (const observation of observations) {
		await catalog.replaceFile({
			inventory: {
				sourcePath: observation.sourcePath,
				logicalDate: observation.logicalDate,
				mtime: 1,
				size: 1,
			},
			sourceRevision: observation.sourceRevision,
			observations: [observation],
			parserVersion: 2,
			settingsFingerprint: "settings-1",
			auditedAt: 1,
		});
	}
	await store.setCoverage({
		kind: "complete",
		configurationComplete: true,
		coveredFromDate: observations.map((item) => item.logicalDate).sort()[0] ?? null,
		pendingFileCount: 0,
		coveredFileCount: observations.length,
		totalFileCount: observations.length,
	});
}

function makeObservation(sourcePath: string, logicalDate: string, startLine: number, content: string): MemoObservation {
	return {
		occurrenceIndex: 0,
		occurrenceCount: 1,
		sourcePath,
		sourceRevision: "a".repeat(64),
		rawBlockHash: `raw-${startLine}`,
		logicalDate,
		section: "Memos",
		startLine,
		endLine: startLine,
		time: "12:34",
		content,
		contentHash: `content-${startLine}`,
		existingBlockId: null,
		tags: [],
		links: [],
		images: [],
		tasks: [],
		timeBuoyDates: [],
	};
}

test("完整句柄批读按 150 分片，保留输入顺序、重复键及同文独立 occurrence", async t => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { toCatalogMemoView } = await import("../src/types/memoView");
	const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store);
	const observations = Array.from({ length: 301 }, (_, index) => makeObservation("Daily/2026-08-22.md", "2026-08-22", index + 1, "same content"));
	await seedCatalog(catalog, store, observations);
	const service = new CatalogReadService({ catalog }), read = catalog.readObservationSnapshot.bind(catalog);
	const sizes: number[] = [];
	t.mock.method(catalog, "readObservationSnapshot", async (keys: readonly string[], signal?: AbortSignal) => { sizes.push(keys.length); return read(keys, signal); });
	t.mock.method(catalog, "getObservation", async () => { throw new Error("No single-observation transactions."); });
	assert.deepEqual(await service.readMemoItems([]), []);
	assert.deepEqual(sizes, []);
	const handles = [...observations].reverse().concat(observations[0]!);
	const items = await service.readMemoItems(handles);
	assert.deepEqual(sizes, [150, 150, 2]);
	assert.deepEqual(items.map(item => item.observationHandle.startLine), handles.map(item => item.startLine));
	assert.equal(new Set(items.map(item => item.key)).size, 301);
	const before = items.slice(0, 2).map(toCatalogMemoView);
	before[0] = { ...before[0]!, catalog: { ...before[0]!.catalog!, observationHandle: { ...before[0]!.catalog!.observationHandle, rawBlockHash: "stale" } } };
	assert.deepEqual((await service.refreshMemoViews(before)).map(memo => memo.id), [before[1]!.id]);
	await assert.rejects(service.readMemoItems([{ ...observations[0]!, startLine: 999 }]), /snapshot changed/iu);
});

test("批间或最终检查的 revision、coverage 与关闭重开变化均拒绝混合快照", async t => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	for (const size of [1, 151]) for (const change of ["revision", "coverage", "generation"] as const) await t.test(`${size}:${change}`, async t => {
		const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store);
		const observations = Array.from({ length: size }, (_, index) => makeObservation("Daily/2026-08-22.md", "2026-08-22", index + 1, "same content"));
		await seedCatalog(catalog, store, observations);
		const service = new CatalogReadService({ catalog }), read = catalog.readObservationSnapshot.bind(catalog);
		let calls = 0;
		t.mock.method(catalog, "readObservationSnapshot", async (keys: readonly string[], signal?: AbortSignal) => {
			const snapshot = await read(keys, signal);
			if (++calls === 1) {
				if (change === "revision") await seedCatalog(catalog, store, observations.map(item => ({ ...item, sourceRevision: "b".repeat(64) })));
				else if (change === "coverage") await store.setCoverage({ ...snapshot.coverage, kind: "partial", pendingFileCount: 1 });
				else { store.close(); await store.open(); }
			}
			return snapshot;
		});
		await assert.rejects(service.readMemoItems(observations), /snapshot changed/iu);
		assert.ok(calls <= 2);
	});
});

test("批读取消传入 Store 并在下一片前停止，已取消的空输入同样拒绝", async t => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store);
	const observations = Array.from({ length: 301 }, (_, index) => makeObservation("Daily/2026-08-22.md", "2026-08-22", index + 1, "same content"));
	await seedCatalog(catalog, store, observations);
	const service = new CatalogReadService({ catalog }), read = catalog.readObservationSnapshot.bind(catalog), controller = new AbortController();
	let calls = 0;
	t.mock.method(catalog, "readObservationSnapshot", async (keys: readonly string[], signal?: AbortSignal) => {
		calls++; assert.strictEqual(signal, controller.signal);
		const snapshot = await read(keys, signal); controller.abort(); return snapshot;
	});
	await assert.rejects(service.readMemoItems(observations, controller.signal), { name: "AbortError" });
	assert.equal(calls, 1);
	await assert.rejects(service.readMemoItems([], controller.signal), { name: "AbortError" });
	assert.equal(calls, 1);
});

test("随机重逢选中结果批读有界，不逐条读取正文", async t => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store);
	const observations = Array.from({ length: 225 }, (_, index) => makeObservation("Daily/2026-08-22.md", "2026-08-22", index + 1, "long enough random candidate"));
	await seedCatalog(catalog, store, observations);
	const service = new CatalogReadService({ catalog, now: () => new Date(2026, 8, 8), random: () => 0 });
	const read = catalog.readObservationSnapshot.bind(catalog), sizes: number[] = [];
	t.mock.method(catalog, "readObservationSnapshot", async (keys: readonly string[], signal?: AbortSignal) => { sizes.push(keys.length); return read(keys, signal); });
	t.mock.method(catalog, "getObservation", async () => { throw new Error("No sequential body reads."); });
	const items = await service.getRandomReunionItems(200);
	assert.equal(items.length, 200);
	assert.equal(new Set(items.map(item => item.id)).size, 200);
	assert.deepEqual(sizes, [150, 50]);
});

test("IndexedDB 冷启动与重新打开后随机重逢读取持久化历史候选", async () => {
	await ensureObsidianStub();
	const { IDBFactory, IDBKeyRange } = await import("fake-indexeddb");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const factory = new IDBFactory(), name = "random-startup-" + Math.random();
	const store = new IndexedDbMemoCatalogStore(name, { factory, keyRange: IDBKeyRange });
	try {
		await seedCatalog(new MemoCatalogService(store), store, [makeObservation("Daily/2026-08-22.md", "2026-08-22", 1, "historical random candidate")]);
		for (let opened = 0; opened < 2; opened++) {
			store.close();
			const service = new CatalogReadService({ catalog: new MemoCatalogService(store), now: () => new Date(2026, 8, 8), random: () => 0 });
			const items = await service.getRandomReunionItems(10);
			assert.deepEqual(items.map(item => item.contentSnapshot), ["historical random candidate"]);
		}
	} finally {
		store.close();
		await new Promise<void>((resolve, reject) => { const request = factory.deleteDatabase(name); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
	}
});

test("451 条已加载卡片使用四个 observation 事务，最终一致性检查仍独立读取元信息", async t => {
	await ensureObsidianStub();
	const { IDBFactory, IDBKeyRange, IDBDatabase: FakeDatabase } = await import("fake-indexeddb");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const factory = new IDBFactory(), name = "batch-read-" + Math.random();
	const store = new IndexedDbMemoCatalogStore(name, { factory, keyRange: IDBKeyRange }), catalog = new MemoCatalogService(store);
	try {
		const observations = Array.from({ length: 451 }, (_, index) => makeObservation("Daily/2026-08-22.md", "2026-08-22", index + 1, "same content"));
		await seedCatalog(catalog, store, observations);
		const transaction = FakeDatabase.prototype.transaction, transactions: string[][] = [];
		t.mock.method(FakeDatabase.prototype, "transaction", function(this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
			transactions.push(typeof args[0] === "string" ? [args[0]] : [...args[0]]);
			return transaction.apply(this, args);
		});
		const items = await new CatalogReadService({ catalog }).readMemoItems(observations);
		assert.equal(items.length, 451);
		assert.equal(transactions.filter(names => names.includes("observations")).length, 4);
		assert.ok(transactions.filter(names => names.length === 1 && names[0] === "meta").length >= 2);
	} finally {
		store.close();
		await new Promise<void>((resolve, reject) => { const request = factory.deleteDatabase(name); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
	}
});

test("列表取消贯通 Store，取消与 runtime 失效不补扫、不发布不可用页，真正故障仍补扫", async t => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { CatalogQueryCancelledError, InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store);
	await seedCatalog(catalog, store, [makeObservation("Daily/2026-08-22.md", "2026-08-22", 1, "memo")]);
	let scans = 0;
	const service = new CatalogReadService({ catalog, requestObservationScan: () => { scans++; } });
	const query = store.query.bind(store), controller = new AbortController();
	let seenSignal: AbortSignal | undefined;
	const mock = t.mock.method(store, "query", async (_request: CatalogQuery, signal?: AbortSignal) => {
		seenSignal = signal;
		return new Promise((_resolve, reject) => signal?.addEventListener("abort", () => reject(signal.reason), { once: true }));
	});
	const pending = service.query({ limit: 10 }, controller.signal);
	const rejected = assert.rejects(pending, { name: "AbortError" });
	assert.strictEqual(seenSignal, controller.signal);
	controller.abort(); await rejected;
	assert.equal(scans, 0);
	mock.mock.restore();
	const runtimeMock = t.mock.method(store, "query", async () => { throw new CatalogQueryCancelledError(); });
	await assert.rejects(service.query({ limit: 10 }), error => error instanceof CatalogQueryCancelledError);
	assert.equal(scans, 0);
	runtimeMock.mock.restore();
	const failureMock = t.mock.method(store, "query", async () => { throw new Error("query I/O failed"); });
	assert.equal((await service.query({ limit: 10 })).readState, "storage_unavailable");
	assert.equal(scans, 1);
	failureMock.mock.restore();
	const recovered = await service.query({ limit: 10 });
	assert.equal(recovered.readState, "ready");
	assert.equal(recovered.items.length, 1);
	assert.equal((await query({ limit: 10 })).items.length, 1);
	store.close();
});

test("列表转换阶段取消停止后续 Memo 转换，后续查询可重新提交完整页", async t => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store), controller = new AbortController();
	await seedCatalog(catalog, store, [1, 2].map(line => makeObservation("Daily/2026-08-22.md", "2026-08-22", line, "memo")));
	const page = await store.query({ limit: 10 });
	let conversions = 0;
	for (const observation of page.items) Object.defineProperty(observation, "content", { get: () => { conversions++; controller.abort(); return "memo"; } });
	t.mock.method(catalog, "query", async () => page);
	const service = new CatalogReadService({ catalog, requestObservationScan: () => assert.fail("取消不能补扫") });
	await assert.rejects(service.query({ limit: 10 }, controller.signal), { name: "AbortError" });
	assert.equal(conversions, 1);
	const recovered = await service.query({ limit: 10 });
	assert.equal(recovered.readState, "ready");
	assert.equal(recovered.items.length, 2);
	store.close();
});

test("Shuffle Day、浮标日期及 prime 传递查询取消，浮标最终校验期间取消不提交结果", async t => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	for (const kind of ["shuffle", "buoy", "prime"] as const) await t.test(kind, async t => {
		const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store), controller = new AbortController();
		await seedCatalog(catalog, store, []);
		const service = new CatalogReadService({ catalog, now: () => new Date(2026, 7, 26), requestObservationScan: () => assert.fail("取消不能补扫") });
		let seenSignal: AbortSignal | undefined;
		const cancel = async (_request: unknown, signal?: AbortSignal): Promise<never> => {
			seenSignal = signal; controller.abort(); signal?.throwIfAborted(); throw new Error("Missing signal");
		};
		if (kind === "buoy") t.mock.method(store, "queryTimeBuoys", cancel);
		else t.mock.method(store, "query", cancel);
		const pending = kind === "shuffle" ? service.listMemoViewsForDate("2026-08-22", { signal: controller.signal })
			: kind === "buoy" ? service.queryTimeBuoysForDate("2026-08-22", null, controller.signal) : service.prime(controller.signal);
		await assert.rejects(pending, { name: "AbortError" });
		assert.strictEqual(seenSignal, controller.signal);
		store.close();
	});
	const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store), controller = new AbortController();
	await seedCatalog(catalog, store, []);
	const service = new CatalogReadService({ catalog });
	const revision = store.getCatalogRevision.bind(store);
	t.mock.method(store, "getCatalogRevision", async () => { controller.abort(); return revision(); });
	await assert.rejects(service.queryTimeBuoyPage({ today: "2026-08-22", tab: "today", limit: 10 }, controller.signal), { name: "AbortError" });
	store.close();
});
