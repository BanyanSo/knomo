import assert from "node:assert/strict";
import test, { before, after } from "node:test";
import { forceCloseDatabase, IDBDatabase as FakeDatabase, IDBIndex as FakeIndex, IDBObjectStore as FakeObjectStore, IDBKeyRange, indexedDB } from "fake-indexeddb";

import { IndexedDbMemoCatalogStore } from "../src/services/IndexedDbMemoCatalogStore";
import { buildCatalogPartition, MemoCatalogService } from "../src/services/MemoCatalogService";
import { CatalogQueryCancelledError, FallbackMemoCatalogStore, InMemoryMemoCatalogStore, toCatalogFileHeader } from "../src/services/MemoCatalogStore";
import { TimeBuoyPageSelection } from "../src/services/TimeBuoyQuery";
import type { CatalogFilePartition, CatalogQuery, MemoObservation } from "../src/types/catalog";
import type { TimeBuoyPageRequest } from "../src/types/timeBuoy";
import { ensureObsidianStub } from "./helpers/obsidianStub";

const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
before(() => Object.defineProperty(globalThis, "window", { configurable: true, value: { setTimeout, clearTimeout } }));
after(() => { if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow); else Reflect.deleteProperty(globalThis, "window"); });

test("Daily 范围取消中止已开始的 IndexedDB 分区、删除和覆盖事务", async t => {
	for (const action of ["partition", "delete", "coverage", "coverage with a non-Error reason"] as const) await t.test(action, async t => {
		const name = uniqueDatabaseName("scope-abort"), store = createStore(name);
		const path = "Daily/2026-09-05.md";
		const partition = makePartition(path, "2026-09-05", [makeObservation(path, "2026-09-05", 1, "10:00", "before")]);
		const signal = new AbortController();
		try {
			if (action === "delete") await store.replaceFilePartition(partition);
			const revision = await store.getCatalogRevision();
			const coverage = await store.getCoverage();
			const method = action === "delete" ? "delete" : "put";
			const write = FakeObjectStore.prototype[method];
			const reason = action === "coverage with a non-Error reason" ? "Daily scope changed" : new Error("Daily scope changed");
			t.mock.method(FakeObjectStore.prototype, method, function (this: IDBObjectStore, ...args: unknown[]) {
				const result = Reflect.apply(write, this, args);
				queueMicrotask(() => signal.abort(reason));
				return result;
			});
			const operation = action === "partition" ? store.replaceFilePartition(partition, signal.signal)
				: action === "delete" ? store.deleteFilePartition(path, signal.signal)
					: store.setCoverage({ ...coverage, kind: "complete", coveredFromDate: "2026-09-05" }, signal.signal);
			await assert.rejects(operation, error => typeof reason === "string"
				? error instanceof Error && error.name === "AbortError" && Object.is(Reflect.get(error, "cause"), reason)
				: error === reason);
			assert.equal(await store.getCatalogRevision(), revision);
			assert.deepEqual(await store.getCoverage(), coverage);
			assert.equal((await store.listFileHeaders()).length, action === "delete" ? 1 : 0);
			assert.equal(store.getLifecycle().state, "ready");
		} finally { store.close(); await deleteDatabase(name); }
	});
});

test("分区写请求配额失败保留空间提示，按提示重试后恢复主库", async t => {
	await ensureObsidianStub();
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { getCatalogReadStatusHeaders } = await import("../src/ui/CatalogReadStatusPresenter");
	const { t: translate } = await import("../src/i18n");
	type FakeTransaction = IDBTransaction & {
		_execRequestAsync(options: { source: IDBObjectStore; operation: () => never }): IDBRequest;
	};
	for (const abortWithRequestError of [true, false]) await t.test(abortWithRequestError ? "事务提供原因" : "事务未提供原因", async t => {
		const name = uniqueDatabaseName("partition-write-quota"), primary = createStore(name);
		const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore()), catalog = new MemoCatalogService(store);
		const read = new CatalogReadService({ catalog });
		const date = "2026-09-05", path = `Daily/${date}.md`;
		const original = makePartition(path, date, [makeObservation(path, date, 1, "10:00", "before")]);
		const updated = makePartition(path, date, [...original.observations, makeObservation(path, date, 2, "11:00", "after")]);
		let atRequestError: { request?: string; transaction?: string } | undefined;
		let atAbort: string | null | undefined;
		try {
			await catalog.open();
			await store.replaceFilePartition(original);
			const put = FakeObjectStore.prototype.put;
			const mock = t.mock.method(FakeObjectStore.prototype, "put", function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
				if (this.name !== "fileHeaders") return put.apply(this, args);
				const transaction = this.transaction as FakeTransaction;
				const request = transaction._execRequestAsync({ source: this, operation: () => { throw new DOMException("Cache is full", "QuotaExceededError"); } });
				request.addEventListener("error", event => {
					atRequestError = { request: request.error?.name, transaction: transaction.error?.name };
					if (!abortWithRequestError) {
						event.preventDefault();
						transaction.abort();
					}
				});
				transaction.addEventListener("abort", () => { atAbort = transaction.error?.name ?? null; });
				return request;
			});
			try { await store.replaceFilePartition(updated); } finally { mock.mock.restore(); }
			assert.deepEqual(atRequestError, { request: "QuotaExceededError", transaction: undefined });
			assert.equal(atAbort, abortWithRequestError ? "QuotaExceededError" : null);
			assert.equal(store.getLifecycle().reason, "QuotaExceededError");
			assert.equal(store.isUsingFallback, true);
			const coverage = await store.getCoverage(), status = read.getDefaultFeedWaitStatus(coverage);
			assert.equal(status.cacheWriteLimited, true);
			assert.deepEqual(getCatalogReadStatusHeaders({ status, coverage })[0], {
				type: "summary", text: translate("catalog.cacheWriteLimited"),
				action: { label: translate("catalog.retryLocalStorage"), action: "refresh-catalog-sync-state" },
			});

			// 与手动重试共用同一个目录库打开入口；原事务回滚后可重新写索引。
			await catalog.open();
			assert.equal(store.getLifecycle().state, "ready");
			assert.equal(store.isUsingFallback, false);
			assert.deepEqual((await store.query({ limit: 5 })).items.map(item => item.content), ["before"]);
			await store.replaceFilePartition(updated);
			assert.deepEqual((await store.query({ limit: 5 })).items.map(item => item.content), ["after", "before"]);
			assert.equal(read.getDefaultFeedWaitStatus(await store.getCoverage()).cacheWriteLimited, undefined);
		} finally { store.close(); await deleteDatabase(name); }
	});
});

test("文件头读取只访问轻量 store，替换、同 revision 更新、删除和清空保持一致", async t => {
	const name = uniqueDatabaseName("file-headers"), store = createStore(name), path = "Daily/2026-09-05.md";
	try {
		const partition = makePartition(path, "2026-09-05", [makeObservation(path, "2026-09-05", 1, "10:00", "before")]);
		await store.replaceFilePartition(partition);
		const getAll = FakeObjectStore.prototype.getAll;
		const readStores: string[] = [];
		t.mock.method(FakeObjectStore.prototype, "getAll", function(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["getAll"]>) {
			readStores.push(this.name);
			return getAll.apply(this, args);
		});
		assert.deepEqual(await store.listFileHeaders(), [toCatalogFileHeader(partition.file)]);
		assert.deepEqual(readStores, ["fileHeaders"]);
		assert.deepEqual(await store.getFile(path), partition.file);
		partition.file.mtime++;
		partition.file.auditedAt++;
		await store.replaceFilePartition(partition);
		assert.deepEqual(await store.listFileHeaders(), [toCatalogFileHeader(partition.file)]);
		await store.deleteFilePartition(path);
		assert.deepEqual(await store.listFileHeaders(), []);
		await store.replaceFilePartition(partition);
		await store.clear();
		assert.deepEqual(await store.listFileHeaders(), []);
	} finally { store.close(); await deleteDatabase(name); }
});

test("文件头写入或删除失败时，完整分区及 revision 同事务回滚", async t => {
	for (const action of ["put", "delete"] as const) await t.test(action, async t => {
		const name = uniqueDatabaseName("header-rollback"), store = createStore(name), path = "Daily/2026-09-05.md";
		try {
			const partition = makePartition(path, "2026-09-05", [makeObservation(path, "2026-09-05", 1, "10:00", "before")]);
			const revision = await store.replaceFilePartition(partition);
			const before = await store.getFileRevisionBatch(path);
			const method = FakeObjectStore.prototype[action];
			const mock = t.mock.method(FakeObjectStore.prototype, action, function(this: IDBObjectStore, ...args: unknown[]) {
				if (this.name === "fileHeaders") throw new Error("header I/O failed");
				return Reflect.apply(method, this, args);
			});
			partition.file.sourceRevision = "changed";
			await assert.rejects(action === "put" ? store.replaceFilePartition(partition) : store.deleteFilePartition(path), /header I\/O failed/);
			mock.mock.restore();
			assert.deepEqual(await store.getFileRevisionBatch(path), before);
			assert.equal(await store.getCatalogRevision(), revision);
			assert.deepEqual(await store.listFileHeaders(), [toCatalogFileHeader(before!.file)]);
		} finally { store.close(); await deleteDatabase(name); }
	});
});

test("内存及故障降级的文件头不携带正文派生载荷，也不暴露可修改的内部记录", async () => {
	const name = uniqueDatabaseName("headers-fallback");
	const primary = createStore(name, { beforeUpgrade: () => { throw new Error("unavailable"); } });
	const stores = [new InMemoryMemoCatalogStore(), new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore())];
	try {
		const partition = makePartition("Daily/2026-09-05.md", "2026-09-05", [
			makeObservation("Daily/2026-09-05.md", "2026-09-05", 1, "10:00", "kept"),
		]);
		for (const store of stores) {
			await store.open();
			await store.replaceFilePartition(partition);
			const headers = await store.listFileHeaders();
			assert.deepEqual(headers, [toCatalogFileHeader(partition.file)]);
			headers[0].mtime = -1;
			assert.deepEqual(await store.getFile(partition.file.sourcePath), partition.file);
			assert.equal((await store.query({ limit: 5 })).items[0]?.content, "kept");
		}
	} finally { for (const store of stores) store.close(); await deleteDatabase(name); }
});

test("v5 原地补齐文件头，升级中止后仍能重试并保留正文、coverage 与 checkpoint", async t => {
	for (const abortUpgrade of [false, true]) await t.test(String(abortUpgrade), async () => {
		const name = uniqueDatabaseName("headers-v5"), path = "Daily/2026-09-05.md";
		const partition = makePartition(path, "2026-09-05", [makeObservation(path, "2026-09-05", 1, "10:00", "kept")]);
		const checkpoint = { discoveryPending: true, pending: ["2026-09"] };
		const coverage = { kind: "complete", pendingFileCount: 0, coveredFromDate: "2026-09-05", coveredFileCount: 1, totalFileCount: 1 };
		const old = await openRawDatabase(name, 5, database => {
			database.createObjectStore("files", { keyPath: "sourcePath" });
			const observations = database.createObjectStore("observations", { keyPath: "observationKey" });
			observations.createIndex("bySourcePath", "sourcePath");
			observations.createIndex("byCreatedAt", ["createdAtKey", "observationKey"], { unique: true });
			observations.createIndex("byLogicalDate", "logicalDate");
			const postings = database.createObjectStore("postings", { keyPath: "postingKey" });
			postings.createIndex("bySourcePath", "sourcePath");
			postings.createIndex("byLookup", "lookupKeys", { multiEntry: true });
			const buoys = database.createObjectStore("timeBuoys", { keyPath: "key" });
			buoys.createIndex("bySourcePath", "sourcePath");
			buoys.createIndex("byTargetDate", "targetDate");
			buoys.createIndex("byNeighborDate", "neighborKeys", { multiEntry: true });
			database.createObjectStore("aggregates", { keyPath: "sourcePath" }).createIndex("byLogicalDate", "logicalDate");
			database.createObjectStore("meta", { keyPath: "key" });
		});
		const transaction = old.transaction(["files", "observations", "meta"], "readwrite");
		transaction.objectStore("files").put(partition.file);
		for (const observation of partition.observations) transaction.objectStore("observations").put(observation);
		transaction.objectStore("meta").put({ key: "monthlyProjectionCheckpoint", value: checkpoint });
		transaction.objectStore("meta").put({ key: "catalogRevision", value: 7 });
		transaction.objectStore("meta").put({ key: "coverage", value: coverage });
		await new Promise<void>((resolve, reject) => { transaction.oncomplete = () => resolve(); transaction.onabort = () => reject(transaction.error); });
		old.close();
		if (abortUpgrade) {
			const aborted = createStore(name, { beforeUpgrade: () => { throw new Error("upgrade cancelled"); } });
			await assert.rejects(aborted.open(), /upgrade cancelled/);
			aborted.close();
			const previous = await openRawDatabase(name, 5, () => { throw new Error("Unexpected old upgrade"); });
			assert.equal(previous.objectStoreNames.contains("fileHeaders"), false);
			previous.close();
		}
		const store = createStore(name);
		try {
			assert.deepEqual(await store.listFileHeaders(), [toCatalogFileHeader(partition.file)]);
			assert.deepEqual(await store.getFile(path), partition.file);
			assert.deepEqual((await store.getFileRevisionBatch(path))?.observations, partition.observations);
			assert.equal(await store.getCatalogRevision(), 7);
			assert.deepEqual(await store.getCoverage(), coverage);
			assert.deepEqual(await store.getMeta("monthlyProjectionCheckpoint"), checkpoint);
		} finally { store.close(); await deleteDatabase(name); }
	});
});

test("稀疏目标集合的查询和计数访问量不随无关 Memo 增长", async t => {
	for (const size of [100, 1000]) await t.test(String(size), async t => {
		const name = uniqueDatabaseName("sparse-targets"), store = createStore(name), path = "Daily/2026-09-05.md";
		try {
			await store.replaceFilePartition(makePartition(path, "2026-09-05", Array.from({ length: size }, (_, i) =>
				makeObservation(path, "2026-09-05", i + 1, "10:00", `memo ${i + 1}`))));
			const open = FakeIndex.prototype.openKeyCursor;
			let keyReads = 0;
			t.mock.method(FakeIndex.prototype, "openKeyCursor", function(this: IDBIndex, ...args: Parameters<IDBIndex["openKeyCursor"]>) {
				const request = open.apply(this, args);
				request.addEventListener("success", () => { if (request.result) keyReads++; });
				return request;
			});
			const filter = { observationKeys: [path + "\0" + "0000000001"], fromDate: "2026-09-01", toDate: "2026-09-30" };
			const page = await store.query({ ...filter, limit: 50 });
			assert.deepEqual(page.items.map(item => item.startLine), [1]);
			assert.ok(keyReads <= 1, `query key reads: ${keyReads}`);
			assert.equal(page.metrics.observationsRead, 1);
			keyReads = 0;
			assert.equal((await store.count(filter)).count, 1);
			assert.ok(keyReads <= 1, `count key reads: ${keyReads}`);
		} finally { store.close(); await deleteDatabase(name); }
	});
});

test("小目标集合定点读取、同时间分页，搜索继续按主 Memo 匹配", async t => {
	const name = uniqueDatabaseName("selected-targets"), store = createStore(name), path = "Daily/2026-09-05.md";
	try {
		await store.replaceFilePartition(makePartition(path, "2026-09-05", Array.from({ length: 200 }, (_, i) =>
			makeObservation(path, "2026-09-05", i + 1, "10:00", `memo ${i + 1}`))));
		const keys = [1, 20, 199].map(line => path + "\0" + String(line).padStart(10, "0"));
		const filter = { observationKeys: keys, fromDate: "2026-09-01", toDate: "2026-09-30" };
		const get = FakeObjectStore.prototype.get;
		let bodies = 0;
		t.mock.method(FakeObjectStore.prototype, "get", function(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["get"]>) {
			if (this.name === "observations") bodies++;
			return get.apply(this, args);
		});
		assert.equal((await store.count(filter)).count, 3);
		assert.equal(bodies, 3, "计数只读取有界的目标集合");
		const first = await store.query({ ...filter, limit: 1 });
		assert.equal(first.items[0]?.startLine, 199);
		assert.equal(first.metrics.observationsRead, 3, "排序前读取有界的目标集合");
		const second = await store.query({ ...filter, limit: 2, cursor: first.nextCursor });
		assert.deepEqual(second.items.map(item => item.startLine), [20, 1]);
		assert.equal(second.nextCursor, null);
		assert.equal((await store.count({ ...filter, text: "memo 20" })).count, 1);
		assert.equal((await store.count({ ...filter, observationKeys: [] })).count, 0);
		assert.equal((await store.query({ ...filter, sourcePaths: ["Other.md"], limit: 5 })).items.length, 0);
	} finally { store.close(); await deleteDatabase(name); }
});

test("目标集合查询与计数取消时拒绝结果，不发布截断的已确认数量", async t => {
	for (const kind of ["query", "count"] as const) await t.test(kind, async t => {
		const name = uniqueDatabaseName("selected-cancel"), store = createStore(name), path = "Daily/2026-09-05.md";
		try {
			await store.replaceFilePartition(makePartition(path, "2026-09-05", [makeObservation(path, "2026-09-05", 1, "10:00", "memo")]));
			const controller = new AbortController(), get = FakeObjectStore.prototype.get;
			t.mock.method(FakeObjectStore.prototype, "get", function(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["get"]>) {
				const request = get.apply(this, args);
				if (this.name === "observations") request.addEventListener("success", () => controller.abort());
				return request;
			});
			const filter = { observationKeys: [path + "\0" + "0000000001"] };
			await assert.rejects(kind === "query" ? store.query({ ...filter, limit: 1 }, controller.signal)
				: store.count(filter, controller.signal), { name: "AbortError" });
		} finally { store.close(); await deleteDatabase(name); }
	});
});

test("定点查询保留字节键排序、日期筛选、去重及 revision 失效", async () => {
	const name = uniqueDatabaseName("selected-order"), store = createStore(name), date = "2026-09-05";
	try {
		for (const path of ["z.md", "ä.md"]) await store.replaceFilePartition(makePartition(path, date,
			[makeObservation(path, date, 1, "10:00", "memo", { tags: ["Work"] })]));
		const keys = ["z.md\0" + "0000000001", "ä.md\0" + "0000000001", "missing", "missing"];
		const filter = { observationKeys: [...keys, keys[0]!], tags: ["Work"], fromDate: date, toDate: date };
		const first = await store.query({ ...filter, limit: 1 });
		assert.equal(first.items[0]?.sourcePath, "ä.md");
		const second = await store.query({ ...filter, cursor: first.nextCursor, limit: 1 });
		assert.equal(second.items[0]?.sourcePath, "z.md");
		assert.equal(second.nextCursor, null);
		assert.equal((await store.count(filter)).count, 2);
		assert.equal((await store.count({ ...filter, fromDate: "2026-09-06" })).count, 0);
		assert.equal((await store.query({ ...filter, fromDate: "2026-09-06", toDate: "2026-09-30", limit: 1 })).items.length, 0);
		await store.deleteFilePartition("z.md");
		assert.equal((await store.query({ ...filter, cursor: first.nextCursor, limit: 1 })).invalidated, true);
	} finally { store.close(); await deleteDatabase(name); }
});

test("大目标集合保留有界分页和不读正文的日期计数", async t => {
	const name = uniqueDatabaseName("selected-large"), store = createStore(name), path = "Daily/2026-09-05.md", date = "2026-09-05";
	try {
		await store.replaceFilePartition(makePartition(path, date, Array.from({ length: 160 }, (_, i) =>
			makeObservation(path, date, i + 1, "10:00", "memo"))));
		const filter = { observationKeys: Array.from({ length: 160 }, (_, i) => path + "\0" + String(i + 1).padStart(10, "0")) };
		const page = await store.query({ ...filter, limit: 2 });
		assert.equal(page.metrics.observationsRead, 3);
		assert.equal(page.metrics.cursorReads, 3);
		const get = FakeObjectStore.prototype.get;
		t.mock.method(FakeObjectStore.prototype, "get", function(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["get"]>) {
			assert.notEqual(this.name, "observations");
			return get.apply(this, args);
		});
		assert.equal((await store.count(filter)).count, 160);
	} finally { store.close(); await deleteDatabase(name); }
});

test("原生计数和候选规划阶段取消均拒绝结果且不切换 fallback", async t => {
	for (const filter of [{}, { tags: ["Common", "Rare"] }]) await t.test(JSON.stringify(filter), async t => {
		const name = uniqueDatabaseName("count-plan-cancel"), primary = createStore(name);
		const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore());
		const path = "Daily/2026-07-01.md", controller = new AbortController(), count = FakeIndex.prototype.count;
		try {
			await store.open();
			await store.replaceFilePartition(makePartition(path, "2026-07-01", [makeObservation(path, "2026-07-01", 1, "10:30", "memo", { tags: ["Common", "Rare"] })]));
			t.mock.method(FakeIndex.prototype, "count", function(this: IDBIndex, ...args: Parameters<IDBIndex["count"]>) {
				const request = count.apply(this, args);
				request.addEventListener("success", () => controller.abort());
				return request;
			});
			await assert.rejects(store.count(filter, controller.signal), { name: "AbortError" });
			assert.equal(store.isUsingFallback, false);
			assert.equal((await store.query({ limit: 1 })).items.length, 1);
		} finally { store.close(); await deleteDatabase(name); }
	});
});

test("浮标日期与正文增量更新、删项及重建清理不保留旧轻量记录", async t => {
	const name = uniqueDatabaseName("buoy-update"), store = createStore(name), path = "Daily/2026-07-01.md", today = "2026-09-27";
	const observation = makeObservation(path, "2026-07-01", 1, "10:30", "same", { timeBuoyDates: [today, "2026-09-28", "2026-09-28"] });
	const put = FakeObjectStore.prototype.put;
	let indexWrites = 0;
	async function save(items: MemoObservation[], revision: string) {
		const partition = makePartition(path, "2026-07-01", items); partition.file.sourceRevision = revision;
		await store.replaceFilePartition(partition);
	}
	try {
		await save([observation], "initial");
		t.mock.method(FakeObjectStore.prototype, "put", function(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
			if (this.name === "timeBuoys") indexWrites++;
			return put.apply(this, args);
		});
		await save([{ ...observation, content: "updated body" }], "body-only");
		assert.equal(indexWrites, 0, "未变日期与排序不重写轻量索引");
		assert.equal((await store.queryTimeBuoys({ today, tab: "today", limit: 7 })).items[0].content, "updated body");
		await save([{ ...observation, timeBuoyDates: ["2026-09-26", "2026-09-29"] }], "date-change");
		assert.equal((await store.queryTimeBuoys({ today, tab: "today", limit: 7 })).items.length, 0);
		assert.equal((await store.queryTimeBuoys({ today, tab: "upcoming", limit: 7 })).items.length, 1);
		assert.equal((await store.queryTimeBuoys({ today: "2026-09-30", tab: "past", limit: 7 })).items.length, 1);
		await save([], "removed");
		assert.equal((await store.queryTimeBuoys({ today, tab: "upcoming", limit: 7 })).metrics.cursorReads, 0);
		await save([observation], "again");
		await store.clear();
		assert.equal((await store.queryTimeBuoys({ today, tab: "today", limit: 7 })).items.length, 0);
	} finally { store.close(); await deleteDatabase(name); }
});

test("浮标索引写入失败中止整个分区事务，保留旧正文、索引和 revision", async t => {
	const name = uniqueDatabaseName("buoy-write-abort"), store = createStore(name), path = "Daily/2026-07-01.md", today = "2026-09-27";
	const observation = makeObservation(path, "2026-07-01", 1, "10:30", "old", { timeBuoyDates: [today] });
	try {
		await store.replaceFilePartition(makePartition(path, "2026-07-01", [observation]));
		const revision = await store.getCatalogRevision(), put = FakeObjectStore.prototype.put;
		t.mock.method(FakeObjectStore.prototype, "put", function(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
			if (this.name === "timeBuoys") throw new Error("buoy write failed");
			return put.apply(this, args);
		});
		const partition = makePartition(path, "2026-07-01", [{ ...observation, content: "new", time: "11:30" }]);
		partition.file.sourceRevision = "new-revision";
		await assert.rejects(store.replaceFilePartition(partition), /buoy write failed/);
		assert.equal(await store.getCatalogRevision(), revision);
		assert.equal((await store.queryTimeBuoys({ today, tab: "today", limit: 7 })).items[0].content, "old");
		assert.equal((await store.getFile(path))?.sourceRevision, "sha-" + path + "-1");
	} finally { store.close(); await deleteDatabase(name); }
});

test("浮标首屏和后续页只扫描目标日期内所需候选", async () => {
	const name = uniqueDatabaseName("buoy-bounded-scan"), store = createStore(name);
	const path = "Daily/2026-07-01.md", today = "2026-09-27";
	try {
		await store.replaceFilePartition(makePartition(path, "2026-07-01", Array.from({ length: 300 }, (_, i) =>
			makeObservation(path, "2026-07-01", i + 1, i % 2 ? "10:30" : "10:30:00", "same", {
				timeBuoyDates: i < 30 ? ["2026-09-26", today, "2026-09-28", "2026-10-01"] : ["2027-01-01"],
			}))));
		for (const tab of ["today", "upcoming", "past"] as const) {
			const first = await store.queryTimeBuoys({ today, tab, limit: 7 });
			assert.equal(first.items.length, 7);
			assert.ok(first.nextCursor);
			const second = await store.queryTimeBuoys({ today, tab, limit: 7, cursor: first.nextCursor });
			assert.equal(second.items.length, 7);
			for (const page of [first, second]) {
				assert.ok(page.metrics.cursorReads <= 10, tab + ": scanned " + page.metrics.cursorReads);
				assert.equal(page.metrics.observationsRead, 7);
			}
			assert.equal(new Set([...first.items, ...second.items].map(item => item.observationKey)).size, 14);
		}
	} finally { store.close(); await deleteDatabase(name); }
});

test("多日期浮标末页跳过全部重复的日期组，不按日期数放大扫描", async () => {
	const name = uniqueDatabaseName("buoy-last-page"), store = createStore(name);
	const path = "Daily/2026-07-01.md", today = "2026-09-27";
	const dates = ["2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04", "2026-09-05",
		"2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05"];
	try {
		await store.replaceFilePartition(makePartition(path, "2026-07-01", Array.from({ length: 90 }, (_, i) =>
			makeObservation(path, "2026-07-01", i + 1, "10:30", "same", { timeBuoyDates: dates }))));
		for (const tab of ["upcoming", "past"] as const) {
			const keys: string[] = [];
			let page = await store.queryTimeBuoys({ today, tab, limit: 30 });
			for (;;) {
				assert.ok(page.metrics.cursorReads <= 40, tab + ": scanned " + page.metrics.cursorReads);
				assert.equal(page.metrics.observationsRead, 30);
				keys.push(...page.items.map(item => item.observationKey));
				if (page.nextCursor === null) break;
				page = await store.queryTimeBuoys({ today, tab, limit: 30, cursor: page.nextCursor });
			}
			assert.equal(keys.length, 90);
			assert.equal(new Set(keys).size, 90);
		}
	} finally { store.close(); await deleteDatabase(name); }
});

test("浮标日期组中有效项稀疏时改用相邻日期索引，切换不重复已选项", async () => {
	const name = uniqueDatabaseName("buoy-sparse-date"), store = createStore(name);
	const path = "Daily/2026-07-01.md", today = "2026-09-27";
	try {
		await store.replaceFilePartition(makePartition(path, "2026-07-01", Array.from({ length: 180 }, (_, i) =>
			makeObservation(path, "2026-07-01", i + 1, i < 170 ? "11:00" : i < 172 ? "13:00" : "09:00", "same", {
				timeBuoyDates: i < 170 ? ["2026-09-01", "2026-09-02", "2026-10-01", "2026-10-02"] : ["2026-09-01", "2026-10-02"],
			}))));
		for (const tab of ["upcoming", "past"] as const) {
			const keys: string[] = [];
			let page = await store.queryTimeBuoys({ today, tab, limit: 30 });
			for (;;) {
				assert.ok(page.metrics.cursorReads <= 110, tab + ": scanned " + page.metrics.cursorReads);
				assert.equal(page.metrics.observationsRead, 30);
				keys.push(...page.items.map(item => item.observationKey));
				if (page.nextCursor === null) break;
				page = await store.queryTimeBuoys({ today, tab, limit: 30, cursor: page.nextCursor });
			}
			assert.equal(keys.length, 180);
			assert.equal(new Set(keys).size, 180);
		}
	} finally { store.close(); await deleteDatabase(name); }
});

test("无筛选和纯日期计数使用索引原生 count，不读取正文", async t => {
	const name = uniqueDatabaseName("native-count"), store = createStore(name);
	const get = FakeObjectStore.prototype.get;
	try {
		for (const date of ["2026-07-01", "2026-07-02", "2026-07-03"]) {
			const path = "Daily/" + date + ".md";
			await store.replaceFilePartition(makePartition(path, date, Array.from({ length: 40 }, (_, i) =>
				makeObservation(path, date, i + 1, "10:30", "memo"))));
		}
		t.mock.method(FakeIndex.prototype, "openCursor", () => { throw new Error("count must not scan bodies"); });
		t.mock.method(FakeObjectStore.prototype, "get", function(this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
			assert.notEqual(this.name, "observations");
			return get.call(this, key);
		});
		assert.equal((await store.count({})).count, 120);
		assert.equal((await store.count({ fromDate: "2026-07-02", toDate: "2026-07-02" })).count, 40);
		assert.equal((await store.count({ toDate: "2026-07-02" })).count, 80);
		assert.equal((await store.count({ fromDate: "2026-07-03" })).count, 40);
		assert.equal((await store.count({ fromDate: "2026-08-01" })).count, 0);
	} finally { store.close(); await deleteDatabase(name); }
});

test("组合筛选根据候选量选索引，标签输入顺序不放大正文读取", async t => {
	const name = uniqueDatabaseName("selective-query"), store = createStore(name);
	const path = "Daily/2026-07-01.md", get = FakeObjectStore.prototype.get;
	try {
		await store.replaceFilePartition(makePartition(path, "2026-07-01", Array.from({ length: 300 }, (_, i) =>
			makeObservation(path, "2026-07-01", i + 1, "10:30", "memo", { tags: i === 0 ? ["Common", "Rare/Child"] : ["Common"] }))));
		const openCursor = FakeIndex.prototype.openCursor;
		t.mock.method(FakeIndex.prototype, "openCursor", function(this: IDBIndex, ...args: Parameters<IDBIndex["openCursor"]>) {
			assert.notEqual(this.name, "byLookup", "posting 只能读取索引键");
			return openCursor.apply(this, args);
		});
		let reads = 0;
		t.mock.method(FakeObjectStore.prototype, "get", function(this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
			if (this.name === "observations") reads++;
			return get.call(this, key);
		});
		for (const tags of [["Common", "Rare"], ["Rare", "Common"]]) {
			const page = await store.query({ tags, limit: 7 });
			assert.equal(page.items.length, 1);
			assert.equal(page.items[0].startLine, 1);
			assert.equal(page.metrics.observationsRead, 1);
			assert.equal(page.metrics.cursorReads, 1);
			reads = 0;
			assert.equal((await store.count({ tags })).count, 1);
			assert.equal(reads, 1);
		}
	} finally { store.close(); await deleteDatabase(name); }
});

test("同一查询和计数只准备一次文本条件，两个 Store 保持组合筛选一致", async t => {
	const name = uniqueDatabaseName("prepared-query");
	const stores = [createStore(name), new InMemoryMemoCatalogStore()];
	const path = "Daily/2026-07-01.md";
	const filter = { text: "ＰＲＯＢＥ", tags: ["ＰＲＯＪＥＣＴ"], hasTask: false };
	let preparations = 0;
	const normalize = String.prototype.normalize;
	try {
		for (const store of stores) {
			await store.open();
			await store.replaceFilePartition(makePartition(path, "2026-07-01", Array.from({ length: 40 }, (_, i) =>
				makeObservation(path, "2026-07-01", i + 1, "10:30", i % 2 ? "probe" : "other", { tags: ["Project/Child"] }))));
		}
		t.mock.method(String.prototype, "normalize", function(this: string, form?: string) {
			if (String(this) === filter.text) preparations++;
			return normalize.call(this, form);
		});
		for (const store of stores) {
			preparations = 0;
			const page = await store.query({ ...filter, limit: 7 });
			assert.equal(page.items.length, 7);
			assert.ok(page.items.every(item => item.content === "probe"));
			assert.equal(preparations, 1, "分页的条件准备不能随候选数增长");
			preparations = 0;
			assert.equal((await store.count(filter)).count, 20);
			assert.equal(preparations, 1, "计数的条件准备不能随候选数增长");
		}
	} finally { stores.forEach(store => store.close()); await deleteDatabase(name); }
});

test("取消计数立即终止游标，主数据库保持可用且不激活 fallback", async t => {
	const databaseName = uniqueDatabaseName("count-cancel");
	const primary = createStore(databaseName);
	const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore());
	const controller = new AbortController();
	const openCursor = FakeIndex.prototype.openCursor;
	let reads = 0;
	try {
		await store.open();
		const path = "Daily/2026-07-01.md";
		await store.replaceFilePartition(makePartition(path, "2026-07-01", Array.from({ length: 20 }, (_, i) =>
			makeObservation(path, "2026-07-01", i + 1, "10:30", "memo"))));
		t.mock.method(FakeIndex.prototype, "openCursor", function(this: IDBIndex, ...args: Parameters<IDBIndex["openCursor"]>) {
			const request = openCursor.apply(this, args);
			request.addEventListener("success", () => { if (++reads === 2) controller.abort(); });
			return request;
		});
		await assert.rejects(store.count({ hour: 10 }, controller.signal), { name: "AbortError" });
		assert.equal(reads, 2);
		assert.equal(store.getLifecycle().persistent, true);
		assert.equal((await store.query({ limit: 1 })).items.length, 1);
	} finally { store.close(); await deleteDatabase(databaseName); }
});

test("关闭或换版中止正在扫描的计数，重开后重新得到完整总数", async t => {
	for (const action of ["close", "versionchange"] as const) await t.test(action, async t => {
		const name = uniqueDatabaseName(`count-${action}`), primary = createStore(name);
		const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore());
		const date = "2026-09-05", path = `Daily/${date}.md`, filter = { text: "common" };
		let reads = 0;
		try {
			await store.open();
			await store.replaceFilePartition(makePartition(path, date, Array.from({ length: 20 }, (_, i) =>
				makeObservation(path, date, i + 1, "10:30", "common memo"))));
			const db = Reflect.get(primary, "database") as IDBDatabase;
			const get = FakeObjectStore.prototype.get;
			const mock = t.mock.method(FakeObjectStore.prototype, "get", function(this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
				const request = get.call(this, key);
				if (this.name === "observations") request.addEventListener("success", () => {
					if (++reads !== 2) return;
					if (action === "close") primary.close();
					else db.onversionchange?.call(db, { target: db } as unknown as IDBVersionChangeEvent);
				});
				return request;
			});
			await assert.rejects(store.count(filter), CatalogQueryCancelledError);
			assert.equal(reads, 2);
			assert.equal(store.isUsingFallback, false);
			mock.mock.restore();
			assert.equal((await store.count(filter)).count, 20);
			assert.equal(store.getLifecycle().state, "ready");
		} finally { store.close(); await deleteDatabase(name); }
	});
});

test("失联事务先中止时计数走主库重连，并重新计算完整总数", async t => {
	const name = uniqueDatabaseName("count-disconnect"), primary = createStore(name);
	const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore());
	const date = "2026-09-05", path = `Daily/${date}.md`, filter = { text: "common" };
	let reads = 0;
	try {
		await store.open();
		await store.replaceFilePartition(makePartition(path, date, Array.from({ length: 20 }, (_, i) =>
			makeObservation(path, date, i + 1, "10:30", "common memo"))));
		const reopen = t.mock.method(primary, "reopenClosedConnection");
		const get = FakeObjectStore.prototype.get;
		t.mock.method(FakeObjectStore.prototype, "get", function(this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
			const request = get.call(this, key);
			if (this.name === "observations") request.addEventListener("success", () => {
				if (++reads !== 2) return;
				// 模拟读取事务先中止，数据库的 close 通知尚未送达。
				this.transaction.db.close();
				this.transaction.abort();
			});
			return request;
		});
		assert.equal((await store.count(filter)).count, 20);
		assert.equal(reads, 22);
		assert.equal(reopen.mock.callCount(), 1);
		assert.equal(store.isUsingFallback, false);
		assert.equal(store.getLifecycle().state, "ready");
	} finally { store.close(); await deleteDatabase(name); }
});

test("浮标游标缺少错误原因时仍以 Error 拒绝查询", async t => {
	const databaseName = uniqueDatabaseName("buoy-cursor-error");
	const store = createStore(databaseName);
	const openKeyCursor = FakeIndex.prototype.openKeyCursor;
	t.mock.method(FakeIndex.prototype, "openKeyCursor", function (this: IDBIndex, ...args: Parameters<IDBIndex["openKeyCursor"]>) {
		const request = openKeyCursor.apply(this, args);
		request.addEventListener("success", event => {
			event.stopImmediatePropagation();
			request.onerror?.call(request, event);
		});
		return request;
	});
	try {
		await assert.rejects(store.queryTimeBuoys({ today: "2026-09-27", tab: "upcoming", limit: 7 }),
			error => error instanceof Error && error.message === "Memo Catalog time buoy query failed.");
	} finally { store.close(); await deleteDatabase(databaseName); }
});

test("浮标索引解析抛出非 Error 时保留原因并拒绝查询", async t => {
	const databaseName = uniqueDatabaseName("buoy-selection-error");
	const store = createStore(databaseName);
	const path = "Daily/2026-07-01.md";
	t.mock.method(TimeBuoyPageSelection.prototype, "add", () => { throw "invalid buoy posting"; });
	try {
		await store.replaceFilePartition(makePartition(path, "2026-07-01", [
			makeObservation(path, "2026-07-01", 1, "10:30", "same", { timeBuoyDates: ["2026-09-27"] }),
		]));
		await assert.rejects(store.queryTimeBuoys({ today: "2026-09-27", tab: "today", limit: 7 }),
			error => error instanceof Error && error.message === "invalid buoy posting");
	} finally { store.close(); await deleteDatabase(databaseName); }
});

test("浮标分页保留三组排序、多日期合并、同文 occurrence 及查询边界", async () => {
	const databaseName = uniqueDatabaseName("buoy-pages");
	const stores = [createStore(databaseName), new InMemoryMemoCatalogStore()];
	const path = "Daily/2026-07-01.md", today = "2026-09-27";
	const observations = Array.from({ length: 77 }, (_, index) => makeObservation(path, "2026-07-01", index + 1,
		index % 2 ? "10:30" : "10:30:00", "same", { timeBuoyDates: index % 7 === 0 ? [] : [
			"2026-09-26", "2026-08-01", today, "2026-10-02", index % 3 === 0 ? "2026-10-01" : "2026-11-01", today,
		] }));
	try {
		for (const store of stores) {
			await store.open();
			await store.replaceFilePartition(makePartition(path, "2026-07-01", observations));
			await store.setCoverage({ kind: "complete", coveredFromDate: "2026-07-01", pendingFileCount: 0, coveredFileCount: 1, totalFileCount: 1 });
			for (const tab of ["today", "upcoming", "past"] as const) {
				const expected = (await store.query({ hasTimeBuoy: true, limit: 150 })).items.map(item => {
					const dates = [...new Set(item.timeBuoyDates.filter(date => tab === "today" ? date === today : tab === "upcoming" ? date > today : date < today))].sort();
					return { item, dates, primary: tab === "past" ? dates[dates.length - 1]! : dates[0]! };
				}).filter(item => item.dates.length).sort((a, b) => (
					(tab === "upcoming" ? a.primary.localeCompare(b.primary) : b.primary.localeCompare(a.primary))
					|| `${b.item.logicalDate}T${b.item.time}`.localeCompare(`${a.item.logicalDate}T${a.item.time}`)
					|| b.item.observationKey.localeCompare(a.item.observationKey)));
				const keys: string[] = [];
				let page = await store.queryTimeBuoys({ today, tab, limit: 7 });
				const first = page;
				for (;;) {
					assert.equal(page.invalidated, false);
					assert.equal(page.metrics.observationsRead, page.items.length);
					assert.ok(page.items.length <= 7);
					keys.push(...page.items.map(item => item.observationKey));
					if (page.nextCursor === null) break;
					page = await store.queryTimeBuoys({ today, tab, limit: 7, cursor: page.nextCursor });
				}
				assert.deepEqual(keys, expected.map(({ item }) => item.observationKey));
				assert.equal(new Set(keys).size, keys.length);
				assert.equal((await store.queryTimeBuoys({ today: "2026-09-28", tab, limit: 7, cursor: first.nextCursor })).invalidated, true);
				assert.equal((await store.queryTimeBuoys({ today, tab: tab === "past" ? "today" : "past", limit: 7, cursor: first.nextCursor })).invalidated, true);
			}
			const first = await store.queryTimeBuoys({ today, tab: "today", limit: 7 });
			await store.deleteFilePartition(path);
			assert.equal((await store.queryTimeBuoys({ today, tab: "today", limit: 7, cursor: first.nextCursor })).invalidated, true);
			assert.equal((await store.queryTimeBuoys({ today, tab: "today", limit: 7 })).items.length, 0);
		}
	} finally { for (const store of stores) store.close(); await deleteDatabase(databaseName); }
});

test("旧浮标缓存升级后重建，分钟改为零秒时更新分页排序字段", async () => {
	const name = uniqueDatabaseName("buoy-upgrade");
	const path = "Daily/2026-07-01.md";
	const memo = makeObservation(path, "2026-07-01", 1, "10:30", "same", { timeBuoyDates: ["2026-09-27"] });
	const partition = makePartition(path, "2026-07-01", [memo]);
	const old = await openRawDatabase(name, 3, database => {
		database.createObjectStore("files", { keyPath: "sourcePath" }).put(partition.file);
		const postings = database.createObjectStore("postings", { keyPath: "postingKey" });
		postings.createIndex("byTimeBuoy", "buoyKey");
		postings.put({ postingKey: "old", buoyKey: JSON.stringify(["2026-07-01T10:30", "old", memo.timeBuoyDates]) });
	});
	assert.equal(old.objectStoreNames.contains("timeBuoys"), false);
	old.close();
	const store = createStore(name);
	try {
		await store.open();
		assert.deepEqual(await store.listFiles(), []);
		await store.replaceFilePartition(makePartition(path, "2026-07-01", [memo]));
		const changed = makePartition(path, "2026-07-01", [{ ...memo, time: "10:30:00" }]);
		changed.file.sourceRevision = "new-revision";
		await store.replaceFilePartition(changed);
		assert.equal((await store.queryTimeBuoys({ today: "2026-09-27", tab: "today", limit: 1 })).items[0]?.time, "10:30:00");
	} finally { store.close(); await deleteDatabase(name); }
});

test("完全同时间的跨文件浮标保留各 Store 原来的稳定并列顺序", async () => {
	const name = uniqueDatabaseName("buoy-ties");
	const stores = [createStore(name), new InMemoryMemoCatalogStore()];
	try {
		for (const store of stores) {
			await store.open();
			const paths = ["Daily/a.md", "Daily/A.md", "日记/一.md", "日记/二.md"];
			for (const path of paths) {
				await store.replaceFilePartition(makePartition(path, "2026-09-27", [
					makeObservation(path, "2026-09-27", 1, "09:00", "same", { timeBuoyDates: ["2026-09-27"] }),
				]));
			}
			const expected = paths.sort((left, right) => store instanceof InMemoryMemoCatalogStore
				? right.localeCompare(left) : left > right ? -1 : 1);
			const actual: string[] = [];
			let page = await store.queryTimeBuoys({ today: "2026-09-27", tab: "today", limit: 1 });
			for (;;) {
				actual.push(...page.items.map(item => item.sourcePath));
				if (!page.nextCursor) break;
				page = await store.queryTimeBuoys({ today: "2026-09-27", tab: "today", limit: 1, cursor: page.nextCursor });
			}
			assert.deepEqual(actual, expected);
		}
	} finally { stores.forEach(store => store.close()); await deleteDatabase(name); }
});

test("混排搜索在 IndexedDB 与内存中保持候选、计数和分页一致", async () => {
	const databaseName = uniqueDatabaseName("mixed-search");
	const indexed = createStore(databaseName);
	const memory = new InMemoryMemoCatalogStore();
	await indexed.open();
	await memory.open();
	try {
		const path = "Journal/2026-08-09.md";
		const contents = ["中文ABC项目2026", "中文123项目", "中文_项目", "ABC中文项目", "无关", "中文ABC项目2026"];
		const partition = makePartition(path, "2026-08-09", contents.map((content, index) =>
			makeObservation(path, "2026-08-09", index + 1, "09:00", content, { tags: index % 2 === 0 ? ["project"] : [] })));
		await indexed.replaceFilePartition(partition);
		await memory.replaceFilePartition(partition);
		for (const text of ["中", "文", "中文", "项", "项目", "ABC", "ab", "2026", "文123", "文_", "_项", "中文ABC项目2026"]) {
			for (const tags of [undefined, ["project"], ["absent"]]) {
				const filter = { text, tags };
				const expected = await memory.query({ ...filter, limit: 50 });
				const keys: string[] = [];
				let page = await indexed.query({ ...filter, limit: 1 });
				for (;;) {
					keys.push(...page.items.map(item => item.observationKey));
					if (page.nextCursor === null) break;
					page = await indexed.query({ ...filter, limit: 1, cursor: page.nextCursor });
				}
				assert.deepEqual(keys, expected.items.map(item => item.observationKey), JSON.stringify(filter));
				assert.equal((await indexed.count(filter)).count, (await memory.count(filter)).count, JSON.stringify(filter));
				assert.equal(keys.length, (await indexed.count(filter)).count);
			}
		}
	} finally { indexed.close(); memory.close(); await deleteDatabase(databaseName); }
});

test("Things 稀疏命中分页与组合计数保留同文 occurrence", async () => {
	const databaseName = uniqueDatabaseName("things");
	const store = createStore(databaseName);
	await store.open();
	try {
		const sourcePath = "Journal/2020-01-01.md";
		const observations = Array.from({ length: 45 }, (_, index) => makeObservation(sourcePath, "2020-01-01", index + 1, "09:00", "release same", {
			contentHash: "same", tags: ["project"],
			tasks: index % 10 === 0 ? [{ taskIndex: 0, lineOffset: 0, marker: index === 0 ? " " : "x", text: "release" }] : [],
		}));
		await store.replaceFilePartition(makePartition(sourcePath, "2020-01-01", observations));
		await store.setCoverage({ kind: "complete", coveredFromDate: "2020-01-01", pendingFileCount: 0, coveredFileCount: 1, totalFileCount: 1 });
		const filter = { hasTask: true, tags: ["project"], text: "release", fromDate: "2020-01-01", toDate: "2020-01-31" };
		assert.equal((await store.count(filter)).count, 5);
		let page = await store.query({ ...filter, limit: 2 });
		const lines = page.items.map(item => item.startLine);
		while (page.nextCursor !== null) {
			page = await store.query({ ...filter, limit: 2, cursor: page.nextCursor });
			lines.push(...page.items.map(item => item.startLine));
		}
		assert.equal(lines.length, 5);
		assert.equal(new Set(lines).size, 5);
		assert.equal((await store.count({ ...filter, tags: ["absent"] })).count, 0);
	} finally { store.close(); await deleteDatabase(databaseName); }
});

test("IndexedDB 使用真实索引完成 recent、搜索、筛选、分页和 aggregate", async () => {
	const databaseName = uniqueDatabaseName("query");
	const store = createStore(databaseName);
	assert.equal(store.getLifecycle().state, "opening");
	await store.open();
	try {
		assert.deepEqual(store.getLifecycle(), { state: "ready", persistent: true, writable: true, reason: null });
		await store.replaceFilePartition(makePartition("Journal/2026-08-08.md", "2026-08-08", [
			makeObservation("Journal/2026-08-08.md", "2026-08-08", 1, "09:00", "older plain"),
		]));
		await store.replaceFilePartition(makePartition("Journal/2026-08-09.md", "2026-08-09", [
			makeObservation("Journal/2026-08-09.md", "2026-08-09", 1, "10:00", "中文索引 alpha", {
				tags: ["project"],
				tasks: [{ taskIndex: 0, lineOffset: 1, marker: " ", text: "task" }],
			}),
			makeObservation("Journal/2026-08-09.md", "2026-08-09", 2, "11:00", "newest beta", {
				images: [{ path: "assets/p.png", altText: "p", syntax: "markdown_image" }],
			}),
		]));
		await store.setCoverage({
			kind: "rebuilding",
			coveredFromDate: "2026-08-09",
			pendingFileCount: 1,
			coveredFileCount: 1,
			totalFileCount: 2,
		});
		assert.equal(store.getLifecycle().state, "rebuilding");
		await store.setCoverage({
			kind: "complete",
			coveredFromDate: "2026-08-08",
			pendingFileCount: 0,
			coveredFileCount: 2,
			totalFileCount: 2,
		});
		assert.equal(store.getLifecycle().state, "ready");

		const firstPage = await store.query({ limit: 2 });
		assert.deepEqual(firstPage.items.map((item) => item.content), ["newest beta", "中文索引 alpha"]);
		assert.notEqual(firstPage.nextCursor, null);
		const secondPage = await store.query({ limit: 2, cursor: firstPage.nextCursor });
		assert.deepEqual(secondPage.items.map((item) => item.content), ["older plain"]);
		const fileBatch = await store.getFileRevisionBatch("Journal/2026-08-09.md");
		assert.ok(fileBatch);
		assert.equal(fileBatch.file.observationCount, 2);
		assert.deepEqual(fileBatch.observations.map((item) => item.content), ["中文索引 alpha", "newest beta"]);
		assert.equal(fileBatch.catalogRevision, firstPage.catalogRevision);
		const olderBatch = await store.getFileRevisionBatch("Journal/2026-08-08.md");
		assert.ok(olderBatch);
		const allBatches = [olderBatch, fileBatch];
		assert.deepEqual(allBatches.map((batch) => ({
			path: batch.file.sourcePath,
			contents: batch.observations.map((item) => item.content),
			catalogRevision: batch.catalogRevision,
		})), [
			{
				path: "Journal/2026-08-08.md",
				contents: ["older plain"],
				catalogRevision: firstPage.catalogRevision,
			},
			{
				path: "Journal/2026-08-09.md",
				contents: ["中文索引 alpha", "newest beta"],
				catalogRevision: firstPage.catalogRevision,
			},
		]);

		const search = await store.query({ limit: 50, text: "中文" });
		assert.deepEqual(search.items.map((item) => item.content), ["中文索引 alpha"]);
		assert.ok(search.metrics.cursorReads < 3);
		assert.deepEqual((await store.query({ limit: 50, tags: ["project"] })).items.map((item) => item.content), ["中文索引 alpha"]);
		assert.deepEqual((await store.query({ limit: 50, hasImage: true })).items.map((item) => item.content), ["newest beta"]);
		assert.deepEqual((await store.query({ limit: 50, hasTask: false })).items.map((item) => item.content), ["newest beta", "older plain"]);

		const aggregates = await store.listDailyAggregates();
		assert.deepEqual(aggregates.map((item) => [item.logicalDate, item.memoCount, item.taskCount]), [
			["2026-08-09", 2, 1],
			["2026-08-08", 1, 0],
		]);

		await store.replaceFilePartition(makePartition("Journal/2026-08-08.md", "2026-08-08", [
			makeObservation("Journal/2026-08-08.md", "2026-08-08", 3, "12:00", "changed"),
		]));
		const invalidated = await store.query({ limit: 2, cursor: firstPage.nextCursor });
		assert.equal(invalidated.invalidated, true);
		assert.deepEqual(invalidated.items, []);
		const cursorBeforeClear = (await store.query({ limit: 1 })).nextCursor;
		assert.notEqual(cursorBeforeClear, null);
		await store.clear();
		const cleared = await store.query({ limit: 1, cursor: cursorBeforeClear });
		assert.equal(cleared.invalidated, true);
		assert.deepEqual(cleared.items, []);
	} finally {
		store.close();
		await deleteDatabase(databaseName);
	}
});

test("IndexedDB 独立计数返回完整筛选结果而不受分页限制", async () => {
	const databaseName = uniqueDatabaseName("query-count");
	const store = createStore(databaseName);
	await store.open();
	try {
		await store.replaceFilePartition(makePartition("Journal/2026-08-09.md", "2026-08-09", Array.from(
			{ length: 90 },
			(_, index) => makeObservation(
				"Journal/2026-08-09.md",
				"2026-08-09",
				index + 1,
				`${String(8 + Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}`,
				`project memo ${index + 1}`,
				{ tags: [index % 2 === 0 ? "project" : "project/knomo"] },
			),
		)));
		await store.setCoverage({
			kind: "complete",
			coveredFromDate: "2026-08-09",
			pendingFileCount: 0,
			coveredFileCount: 1,
			totalFileCount: 1,
		});

		const page = await store.query({ limit: 50, tags: ["project"] });
		const count = await store.count({ tags: ["project"] });

		assert.equal(page.items.length, 50);
		assert.notEqual(page.nextCursor, null);
		assert.equal(count.count, 90);
		assert.equal(count.catalogRevision, page.catalogRevision);
		assert.equal(count.coverage.kind, "complete");
		assert.equal((await store.count({ text: "project memo" })).count, 90);
	} finally {
		store.close();
		await deleteDatabase(databaseName);
	}
});

test("IndexedDB clear 原子保留指定服务元数据且重开后仍可读取", async () => {
	const databaseName = uniqueDatabaseName("clear-preserved-meta");
	const store = createStore(databaseName);
	const legacyCompletion = { sourceId: "legacy-index", sourceRevision: "legacy-revision" };
	const monthlyCheckpoint = { version: 1, pending: ["2026-08"], updatedAt: 123 };
	await store.open();
	try {
		await store.replaceFilePartition(makePartition("Journal/2026-08-09.md", "2026-08-09", [
			makeObservation("Journal/2026-08-09.md", "2026-08-09", 1, "09:00", "before rebuild"),
		]));
		await store.setMeta("legacyMigrationCompletion", legacyCompletion);
		await store.setMeta("monthlyProjectionCheckpoint", monthlyCheckpoint);
		await store.setMeta("catalog-derived-sentinel", { stale: true });

		await store.clear(["legacyMigrationCompletion", "monthlyProjectionCheckpoint"]);

		assert.deepEqual(await store.listFiles(), []);
		assert.deepEqual(await store.getMeta("legacyMigrationCompletion"), legacyCompletion);
		assert.deepEqual(await store.getMeta("monthlyProjectionCheckpoint"), monthlyCheckpoint);
		assert.equal(await store.getMeta("catalog-derived-sentinel"), null);
		store.close();

		const reopened = createStore(databaseName);
		await reopened.open();
		try {
			assert.deepEqual(await reopened.getMeta("legacyMigrationCompletion"), legacyCompletion);
			assert.deepEqual(await reopened.getMeta("monthlyProjectionCheckpoint"), monthlyCheckpoint);
		} finally {
			reopened.close();
		}
	} finally {
		store.close();
		await deleteDatabase(databaseName);
	}
});

test("IndexedDB 在一次扫描进度提交中保存 coverage、checkpoint 与失败路径", async () => {
	const databaseName = uniqueDatabaseName("scan-progress");
	const store = createStore(databaseName);
	await store.open();
	try {
		const coverage = {
			kind: "rebuilding" as const,
			coveredFromDate: "2026-08-09",
			pendingFileCount: 1,
			coveredFileCount: 1,
			totalFileCount: 2,
		};
		const checkpoint = { pendingPaths: ["Journal/2026-08-08.md"], updatedAt: 123 };
		const failures = [{ sourcePath: "Journal/2026-08-07.md", message: "read failed" }];

		await store.saveScanProgress(coverage, [
			{ key: "catalogCheckpoint", value: checkpoint },
			{ key: "catalogFailedPaths", value: failures },
		]);

		assert.deepEqual(await store.getCoverage(), coverage);
		assert.deepEqual(await store.getMeta("catalogCheckpoint"), checkpoint);
		assert.deepEqual(await store.getMeta("catalogFailedPaths"), failures);
		assert.equal(store.getLifecycle().state, "rebuilding");
	} finally {
		store.close();
		await deleteDatabase(databaseName);
	}
});

test("CAT-QUERY-001 / CAT-TAG-001：IndexedDB 搜索保持子串语义，父标签包含嵌套标签", async () => {
	const databaseName = uniqueDatabaseName("substring-parent-tag");
	const store = createStore(databaseName);
	await store.open();
	try {
		await store.replaceFilePartition(makePartition("Journal/2026-08-09.md", "2026-08-09", [
			makeObservation("Journal/2026-08-09.md", "2026-08-09", 1, "09:00", "Notebook 123456", {
				tags: ["project/knomo/ui"],
			}),
			makeObservation("Journal/2026-08-09.md", "2026-08-09", 2, "10:00", "unrelated", {
				tags: ["personal"],
			}),
		]));

		assert.deepEqual((await store.query({ limit: 50, text: "book" })).items.map((item) => item.content), ["Notebook 123456"]);
		assert.deepEqual((await store.query({ limit: 50, text: "123" })).items.map((item) => item.content), ["Notebook 123456"]);
		assert.deepEqual((await store.query({ limit: 50, tags: ["project"] })).items.map((item) => item.content), ["Notebook 123456"]);
		assert.deepEqual((await store.query({ limit: 50, tags: ["project/knomo"] })).items.map((item) => item.content), ["Notebook 123456"]);
	} finally {
		store.close();
		await deleteDatabase(databaseName);
	}
});

test("CAT-PAGE-001：IndexedDB 连续遍历 1001 条记录不重复、不漏项", async () => {
	const databaseName = uniqueDatabaseName("large-pagination");
	const store = createStore(databaseName);
	await store.open();
	try {
		const observations = Array.from({ length: 1_001 }, (_, index) => makeObservation(
			"Journal/2026-08-09.md",
			"2026-08-09",
			index + 1,
			"09:00",
			`memo-${index.toString().padStart(4, "0")}`,
		));
		await store.replaceFilePartition(makePartition("Journal/2026-08-09.md", "2026-08-09", observations));

		const observationKeys: string[] = [];
		let cursor = null;
		do {
			const page = await store.query({ limit: 37, cursor });
			assert.equal(page.invalidated, false);
			observationKeys.push(...page.items.map((item) => item.observationKey));
			cursor = page.nextCursor;
		} while (cursor !== null);

		assert.equal(observationKeys.length, 1_001);
		assert.equal(new Set(observationKeys).size, 1_001);
	} finally {
		store.close();
		await deleteDatabase(databaseName);
	}
});

test("IDB-DELETE-REBUILD：删除本机 Catalog 后可从 Daily 分区重建", async () => {
	const databaseName = uniqueDatabaseName("delete-rebuild");
	let store = createStore(databaseName);
	await store.open();
	await store.replaceFilePartition(makePartition("2026-08-09.md", "2026-08-09", [
		makeObservation("2026-08-09.md", "2026-08-09", 1, "09:00", "before delete"),
	]));
	store.close();
	await deleteDatabase(databaseName);

	store = createStore(databaseName);
	await store.open();
	try {
		assert.deepEqual(await store.listFiles(), []);
		await store.replaceFilePartition(makePartition("2026-08-09.md", "2026-08-09", [
			makeObservation("2026-08-09.md", "2026-08-09", 1, "09:00", "rebuilt"),
		]));
		assert.deepEqual((await store.query({ limit: 50 })).items.map((item) => item.content), ["rebuilt"]);
	} finally {
		store.close();
		await deleteDatabase(databaseName);
	}
});

test("损坏 schema 被识别并重建为可用的空 Catalog", async () => {
	const databaseName = uniqueDatabaseName("corrupt");
	const corrupt = await openRawDatabase(databaseName, 1, (database) => database.createObjectStore("wrong"));
	corrupt.close();

	const store = createStore(databaseName);
	await store.open();
	try {
		assert.deepEqual(await store.listFiles(), []);
		await store.replaceFilePartition(makePartition("2026-08-09.md", "2026-08-09", []));
		assert.equal((await store.listFiles()).length, 1);
	} finally {
		store.close();
		await deleteDatabase(databaseName);
	}
});

test("IDB-BLOCKED：升级被旧连接阻塞时立即降级到有界内存 Store", async () => {
	const databaseName = uniqueDatabaseName("blocked");
	const blocker = await openRawDatabase(databaseName, 1, (database) => database.createObjectStore("legacy"));
	const primary = createStore(databaseName, { version: 2 });
	const fallback = new InMemoryMemoCatalogStore(150);
	const store = new FallbackMemoCatalogStore(primary, fallback);
	await store.open();
	assert.equal(store.isUsingFallback, true);
	assert.equal(store.getLifecycle().state, "degraded");
	assert.equal(store.getLifecycle().persistent, false);
	await store.replaceFilePartition(makePartition("2026-08-09.md", "2026-08-09", []));
	assert.equal((await store.listFiles()).length, 1);
	store.close();
	blocker.close();
	await new Promise<void>((resolve) => setImmediate(resolve));
	await deleteDatabase(databaseName);
});

test("IDB-UPGRADE-ABORT：schema 升级中止时旧功能可用且 Catalog 降级", async () => {
	const databaseName = uniqueDatabaseName("upgrade-abort");
	const primary = createStore(databaseName, {
		beforeUpgrade: () => {
			throw new Error("test upgrade abort");
		},
	});
	const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore(150));
	await store.open();
	assert.equal(store.isUsingFallback, true);
	assert.equal(store.getLifecycle().state, "degraded");
	await store.replaceFilePartition(makePartition("2026-08-09.md", "2026-08-09", []));
	assert.equal((await store.listFiles()).length, 1);
	store.close();
	await deleteDatabase(databaseName);
});

test("本机 Catalog 降级后可显式重连持久化存储", async () => {
	const databaseName = uniqueDatabaseName("retry-fallback");
	const blocker = await openRawDatabase(databaseName, 1, (database) => database.createObjectStore("legacy"));
	const store = new FallbackMemoCatalogStore(
		createStore(databaseName, { version: 2 }),
		new InMemoryMemoCatalogStore(),
	);
	await store.open();
	assert.equal(store.isUsingFallback, true);
	await store.replaceFilePartition(makePartition("2026-08-09.md", "2026-08-09", []));

	blocker.close();
	await new Promise<void>((resolve) => setImmediate(resolve));
	await store.open();

	assert.equal(store.isUsingFallback, false);
	assert.equal(store.getLifecycle().state, "ready");
	assert.deepEqual(await store.listFiles(), []);
	store.close();
	await deleteDatabase(databaseName);
});

test("前台失联时并发读共用一次重开，原分区可读且旧游标失效", async t => {
	for (const failure of ["close-event", "read-transaction"] as const) await t.test(failure, async t => {
		const name = uniqueDatabaseName("foreground-recovery"), primary = createStore(name);
		let checks = 0;
		const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore(), () => { checks++; });
		try {
			await store.open();
			const path = "Daily/2026-09-05.md", date = "2026-09-05";
			await store.replaceFilePartition(makePartition(path, date, [
				makeObservation(path, date, 1, "10:00", "first"),
				makeObservation(path, date, 2, "11:00", "second"),
			]));
			const first = await store.query({ limit: 1 });
			const generation = store.getRuntimeGeneration();
			const db = Reflect.get(primary, "database") as IDBDatabase;
			const lateClose = db.onclose;
			const reopen = t.mock.method(indexedDB, "open");
			if (failure === "close-event") {
				const closed = new Promise<void>(resolve => db.addEventListener("close", () => resolve(), { once: true }));
				forceCloseDatabase(db as unknown as Parameters<typeof forceCloseDatabase>[0]);
				await closed;
			} else db.close();
			const [headers, page] = await Promise.all([store.listFileHeaders(), store.query({ limit: 2 })]);
			assert.equal(reopen.mock.callCount(), 1);
			assert.equal(store.isUsingFallback, false);
			assert.equal(store.getLifecycle().state, "ready");
			assert.notEqual(store.getRuntimeGeneration(), generation);
			assert.equal(page.items.length, 2);
			assert.equal(headers.length, 1);
			assert.equal((await store.query({ limit: 1, cursor: first.nextCursor })).invalidated, true);
			assert.equal(checks, 1);
			lateClose?.call(db, new Event("close"));
			assert.equal((await store.query({ limit: 2 })).items.length, 2);
			assert.equal(reopen.mock.callCount(), 1, "旧连接的关闭通知不能作废新连接");
		} finally { store.close(); await deleteDatabase(name); }
	});
});

test("同轮断连只重开一次，失败保留原因并可显式重试", async t => {
	for (const failure of ["reopen", "validation", "second-close"] as const) await t.test(failure, async t => {
		const name = uniqueDatabaseName("foreground-failure"), primary = createStore(name);
		const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore());
		try {
			await store.open();
			const path = "Daily/2026-09-05.md", date = "2026-09-05";
			await store.replaceFilePartition(makePartition(path, date, [makeObservation(path, date, 1, "10:00", "original")]));
			const reopen = primary.reopenClosedConnection.bind(primary);
			let reopened = false;
			const attempts = t.mock.method(primary, "reopenClosedConnection", async () => {
				if (failure === "reopen") throw new DOMException("Opening denied", "SecurityError");
				await reopen();
				reopened = true;
			});
			const query = primary.query.bind(primary);
			const reads = t.mock.method(primary, "query", (...args: Parameters<typeof query>) => {
				if (failure === "validation" && reopened) throw new DOMException("Cache read failed", "UnknownError");
				return query(...args);
			});
			(Reflect.get(primary, "database") as IDBDatabase).close();
			if (failure === "second-close") {
				assert.equal((await store.query({ limit: 1 })).items.length, 1);
				(Reflect.get(primary, "database") as IDBDatabase).close();
			}
			assert.equal((await store.query({ limit: 1 })).items.length, 0);
			assert.equal(attempts.mock.callCount(), 1);
			assert.equal(store.isUsingFallback, true);
			const reason = failure === "reopen" ? "SecurityError" : failure === "validation" ? "UnknownError" : "CatalogConnectionClosedError";
			await store.setCoverage({ ...(await store.getCoverage()), totalFileCount: 1, pendingFileCount: 1 });
			assert.equal(store.getLifecycle().reason, reason);
			reads.mock.restore();
			await store.open();
			assert.equal((await store.query({ limit: 1 })).items.length, 1, "显式重试保留原索引");
		} finally { store.close(); await deleteDatabase(name); }
	});
});

test("关闭期间的写入不会重放，已取消的视图无法收到共享重开结果", async t => {
	const name = uniqueDatabaseName("foreground-cancel"), primary = createStore(name);
	const fallback = new InMemoryMemoCatalogStore(), store = new FallbackMemoCatalogStore(primary, fallback);
	let release = () => {};
	try {
		await store.open();
		const path = "Daily/2026-09-05.md", date = "2026-09-05";
		const partition = makePartition(path, date, [makeObservation(path, date, 1, "10:00", "original")]);
		await store.replaceFilePartition(partition);
		(Reflect.get(primary, "database") as IDBDatabase).close();
		const write = t.mock.method(fallback, "replaceFilePartition");
		await assert.rejects(store.replaceFilePartition(makePartition(path, date, [])), { name: "CatalogConnectionClosedError" });
		assert.equal(write.mock.callCount(), 0);
		const opened = new Promise<void>(resolve => { release = resolve; });
		const reopen = primary.reopenClosedConnection.bind(primary);
		const attempts = t.mock.method(primary, "reopenClosedConnection", async () => { await opened; await reopen(); });
		const controller = new AbortController();
		const before = store.query({ limit: 1 }, controller.signal);
		const current = store.query({ limit: 1 });
		await new Promise<void>(resolve => setImmediate(resolve));
		controller.abort(new CatalogQueryCancelledError());
		release();
		await assert.rejects(before, { name: "AbortError" });
		assert.equal((await current).items.length, 1);
		assert.equal(attempts.mock.callCount(), 1);
		assert.equal(store.isUsingFallback, false);
		store.beginForegroundRecovery();
		(Reflect.get(primary, "database") as IDBDatabase).close();
		assert.equal((await store.query({ limit: 1 })).items.length, 1);
		assert.equal(attempts.mock.callCount(), 2);
	} finally { release(); store.close(); await deleteDatabase(name); }
});

test("IDB-VERSIONCHANGE：运行期连接失效后自动重开，无法重开时安全切换为 partial 内存缓存", async () => {
	const databaseName = uniqueDatabaseName("versionchange");
	const primary = createStore(databaseName);
	let recoveryCount = 0;
	const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore(), () => {
		recoveryCount += 1;
	});
	await store.open();
	await store.replaceFilePartition(makePartition("2026-08-09.md", "2026-08-09", []));
	primary.close();
	assert.equal((await store.listFiles()).length, 1, "同版本连接关闭后应自动重开");
	assert.equal(recoveryCount, 1);

	const newer = await openRawDatabase(databaseName, 7, () => undefined);
	assert.equal(primary.getLifecycle().state, "read-only");
	assert.deepEqual(await store.listFiles(), []);
	assert.equal(store.isUsingFallback, true);
	assert.equal(store.getLifecycle().state, "degraded");
	assert.equal(recoveryCount, 2);
	await store.setCoverage({
		kind: "complete",
		coveredFromDate: "2026-08-09",
		pendingFileCount: 0,
		coveredFileCount: 1,
		totalFileCount: 1,
	});
	assert.equal((await store.getCoverage()).kind, "partial");
	store.close();
	newer.close();
	await deleteDatabase(databaseName);
});

test("IDB-EVICTION：运行期数据库被删除后重开为 partial，并请求从 Daily 重建", async () => {
	const databaseName = uniqueDatabaseName("eviction");
	const primary = createStore(databaseName);
	let recoveryCount = 0;
	const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore(), () => {
		recoveryCount += 1;
	});
	await store.open();
	await store.replaceFilePartition(makePartition("2026-08-09.md", "2026-08-09", [
		makeObservation("2026-08-09.md", "2026-08-09", 1, "09:00", "evicted"),
	]));
	await store.setCoverage({
		kind: "complete",
		coveredFromDate: "2026-08-09",
		pendingFileCount: 0,
		coveredFileCount: 1,
		totalFileCount: 1,
	});

	await deleteDatabase(databaseName);
	assert.equal(primary.getLifecycle().state, "read-only");
	assert.deepEqual(await store.listFiles(), []);
	assert.equal(recoveryCount, 1);
	assert.equal((await store.getCoverage()).kind, "partial");
	assert.equal(store.getLifecycle().state, "ready");
	store.close();
	await deleteDatabase(databaseName);
});

test("IDB-TRANSACTION-ABORT：运行期事务失败降级为 partial 内存 Catalog", async () => {
	const databaseName = uniqueDatabaseName("transaction-abort");
	const primary = createStore(databaseName);
	const originalReplace = primary.replaceFilePartition.bind(primary);
	let failOnce = true;
	primary.replaceFilePartition = async (partition) => {
		if (failOnce) {
			failOnce = false;
			throw new Error("Memo Catalog IndexedDB transaction aborted.");
		}
		return originalReplace(partition);
	};
	const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore());
	await store.open();

	await store.replaceFilePartition(makePartition("2026-08-09.md", "2026-08-09", []));
	assert.equal(store.isUsingFallback, true);
	assert.equal(store.getLifecycle().state, "degraded");
	assert.equal((await store.getCoverage()).kind, "partial");
	assert.equal((await store.listFiles()).length, 1);
	store.close();
	await deleteDatabase(databaseName);
});

function createStore(
	databaseName: string,
	overrides: Partial<{ version: number; beforeUpgrade: () => void }> = {},
): IndexedDbMemoCatalogStore {
	return new IndexedDbMemoCatalogStore(databaseName, {
		factory: indexedDB,
		keyRange: IDBKeyRange,
		...overrides,
	});
}

function makePartition(sourcePath: string, logicalDate: string, observations: MemoObservation[]): CatalogFilePartition {
	return buildCatalogPartition({
		inventory: { sourcePath, logicalDate, mtime: 100, size: 200 },
		sourceRevision: `sha-${sourcePath}-${observations.length}`,
		observations,
		parserVersion: 1,
		settingsFingerprint: "settings-v1",
		auditedAt: 123,
	});
}

function makeObservation(
	sourcePath: string,
	logicalDate: string,
	startLine: number,
	time: string,
	content: string,
	overrides: Partial<MemoObservation> = {},
): MemoObservation {
	return {
		occurrenceIndex: 0,
		occurrenceCount: 1,
		sourcePath,
		sourceRevision: "sha",
		rawBlockHash: `raw-${startLine}`,
		logicalDate,
		section: "## Memos",
		startLine,
		endLine: startLine,
		time,
		content,
		contentHash: `hash-${startLine}`,
		existingBlockId: null,
		tags: [],
		links: [],
		images: [],
		tasks: [],
		timeBuoyDates: [],
		...overrides,
	};
}

function uniqueDatabaseName(suffix: string): string {
	return `knomo-catalog-test-${suffix}-${Date.now()}-${Math.random()}`;
}

function openRawDatabase(
	databaseName: string,
	version: number,
	onUpgrade: (database: IDBDatabase) => void,
): Promise<IDBDatabase> {
	return new Promise<IDBDatabase>((resolve, reject) => {
		const request = indexedDB.open(databaseName, version);
		request.onupgradeneeded = () => onUpgrade(request.result);
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
}

function deleteDatabase(databaseName: string): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const request = indexedDB.deleteDatabase(databaseName);
		request.onsuccess = () => resolve();
		request.onerror = () => reject(request.error);
		request.onblocked = () => reject(new Error(`Blocked while deleting ${databaseName}.`));
	});
}

test("升级回调抛出非 Error 时保留原因并拒绝打开", async () => {
	const databaseName = uniqueDatabaseName("upgrade-non-error");
	const store = createStore(databaseName, { beforeUpgrade: () => { throw "upgrade failure"; } });
	try {
		await assert.rejects(store.open(), error => error instanceof Error && error.message === "upgrade failure");
	} finally { store.close(); await deleteDatabase(databaseName); }
});
test("P3 内存与 IndexedDB 聚合快照绑定同一 revision 和 coverage，不读取正文", async t => {
	const databaseName = uniqueDatabaseName("aggregate-snapshot");
	const stores = [new InMemoryMemoCatalogStore(), createStore(databaseName)];
	const path = "Daily/2026-09-01.md", date = "2026-09-01";
	const coverage = { kind: "complete" as const, coveredFromDate: date, pendingFileCount: 0, coveredFileCount: 1, totalFileCount: 1 };
	try {
		for (const store of stores) {
			await store.open();
			await store.replaceFilePartition(makePartition(path, date, [makeObservation(path, date, 1, "10:00", "old", { tags: ["#Old"] })]));
			await store.setCoverage(coverage);
			t.mock.method(store, "query", () => { throw new Error("No body query"); });
			t.mock.method(store, "count", () => { throw new Error("No count probe"); });
			const before = await store.getCatalogRevision();
			const pending = store.readAggregateSnapshot();
			await store.replaceFilePartition(makePartition(path, date, [makeObservation(path, date, 1, "10:01", "new"), makeObservation(path, date, 2, "10:02", "new2")]));
			await store.setCoverage({ ...coverage, kind: "partial", pendingFileCount: 1 });
			const snapshot = await pending;
			assert.equal(snapshot.catalogRevision, before);
			assert.deepEqual(snapshot.coverage, coverage);
			assert.equal(snapshot.aggregates[0]!.memoCount, 1);
			assert.equal(snapshot.invalidated, false);
			snapshot.aggregates[0]!.tagMemoCounts.old = 999;
			const next = await store.readAggregateSnapshot();
			assert.equal(next.aggregates[0]!.memoCount, 2);
			assert.equal(next.coverage.kind, "partial");
			assert.ok(next.catalogRevision > before);
		}
	} finally { stores.forEach(store => store.close()); await deleteDatabase(databaseName); }
});

test("内存与 IndexedDB 子树聚合在同日多文件、编辑、重命名和删除后保持一致", async () => {
	const name = uniqueDatabaseName("tag-subtree"), date = "2026-09-01";
	const stores = [new InMemoryMemoCatalogStore(), createStore(name)];
	try {
		for (const store of stores) {
			const first = "Daily/A.md", second = "Daily/B.md", renamed = "Daily/C.md";
			await store.open();
			const put = async (path: string, tags: string[], revision: string) => {
				const partition = makePartition(path, date, [1, 2].map(line => makeObservation(path, date, line, "10:00", "same", { tags })));
				partition.file.sourceRevision = revision; await store.replaceFilePartition(partition);
			};
			await put(first, ["#Project/Alpha", "#project/beta", "#PROJECT"], "initial");
			await put(second, ["#project/alpha"], "second");
			assert.deepEqual((await store.readAggregateSnapshot()).aggregates[0]!.tagSubtreeMemoCounts,
				{ project: 4, "project/alpha": 4, "project/beta": 2 });
			await put(first, ["#other"], "edited");
			await store.deleteFilePartition(second); await put(renamed, ["#project/beta"], "renamed");
			assert.deepEqual((await store.readAggregateSnapshot()).aggregates[0]!.tagSubtreeMemoCounts,
				{ other: 2, project: 2, "project/beta": 2 });
			await store.deleteFilePartition(renamed);
			assert.deepEqual((await store.readAggregateSnapshot()).aggregates[0]!.tagSubtreeMemoCounts, { other: 2 });
		}
	} finally { stores.forEach(store => store.close()); await deleteDatabase(name); }
});

test("P3 IndexedDB 只用 aggregates/meta 同一事务，关闭或 versionchange 使快照失效", async t => {
	for (const action of ["close", "versionchange"] as const) {
		const name = uniqueDatabaseName(action);
		const store = createStore(name);
		await store.open();
		const transaction = FakeDatabase.prototype.transaction;
		const transactions: string[][] = [];
		const mock = t.mock.method(FakeDatabase.prototype, "transaction", function (this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
			const result = transaction.apply(this, args);
			const names = typeof args[0] === "string" ? [args[0]] : [...args[0]];
			transactions.push(names);
			queueMicrotask(() => {
				if (action === "close") store.close();
				else this.onversionchange?.call(this, { target: this } as unknown as IDBVersionChangeEvent);
			});
			return result;
		});
		try {
			const snapshot = await store.readAggregateSnapshot();
			assert.deepEqual(transactions, [["aggregates", "meta"]]);
			assert.equal(snapshot.invalidated, true);
		} finally { mock.mock.restore(); store.close(); await deleteDatabase(name); }
	}
});

test("P3 内存快照返回前关闭再打开也失效", async () => {
	const store = new InMemoryMemoCatalogStore();
	const pending = store.readAggregateSnapshot();
	store.close(); await store.open();
	assert.equal((await pending).invalidated, true);
});

test("P3 fallback 固定来源，切换及关闭重开不提交旧快照", async t => {
	for (const action of ["switch", "close"] as const) {
		const primary = new InMemoryMemoCatalogStore(), fallback = new InMemoryMemoCatalogStore();
		const store = new FallbackMemoCatalogStore(primary, fallback);
		await store.open();
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const read = primary.readAggregateSnapshot.bind(primary);
		t.mock.method(primary, "readAggregateSnapshot", async () => { const snapshot = await read(); await gate; return snapshot; });
		const pending = store.readAggregateSnapshot();
		if (action === "switch") {
			t.mock.method(primary, "query", async () => { throw new Error("primary unavailable"); });
			await store.query({ limit: 1 });
		} else { store.close(); await store.open(); }
		release();
		assert.equal((await pending).invalidated, true);
		const next = await store.readAggregateSnapshot();
		assert.equal(next.invalidated, false);
		store.close();
	}
});

test("P3 聚合读取失败切换 fallback，后续请求重新读取完整快照", async t => {
	const primary = new InMemoryMemoCatalogStore(), fallback = new InMemoryMemoCatalogStore();
	const store = new FallbackMemoCatalogStore(primary, fallback);
	await store.open();
	t.mock.method(primary, "readAggregateSnapshot", async () => { throw new Error("snapshot failure"); });
	await assert.rejects(store.readAggregateSnapshot(), /snapshot failure/);
	assert.equal(store.isUsingFallback, true);
	const next = await store.readAggregateSnapshot();
	assert.equal(next.invalidated, false);
	assert.equal(next.lifecycle.persistent, false);
	assert.equal(next.coverage.kind, "partial");
	store.close();
});

test("批读 observation 在内存与 IDB 保留顺序、缺失、重复键和同文 occurrence，并绑定元信息", async () => {
	const name = uniqueDatabaseName("observation-snapshot"), stores = [new InMemoryMemoCatalogStore(), createStore(name)];
	const path = "Daily/2026-09-01.md", date = "2026-09-01";
	const partition = makePartition(path, date, [makeObservation(path, date, 1, "10:00", "same"), makeObservation(path, date, 2, "10:00", "same")]);
	const [first, second] = partition.observations.map(item => item.observationKey);
	const coverage = { kind: "complete" as const, coveredFromDate: date, pendingFileCount: 0, coveredFileCount: 1, totalFileCount: 1 };
	try {
		for (const store of stores) {
			await store.open(); await store.replaceFilePartition(partition); await store.setCoverage(coverage);
			const revision = await store.getCatalogRevision();
			const pending = store.readObservationSnapshot([second, "missing", first, second]);
			await store.replaceFilePartition(makePartition(path, date, [makeObservation(path, date, 1, "10:01", "updated")]));
			await store.setCoverage({ ...coverage, kind: "partial", pendingFileCount: 1 });
			const snapshot = await pending;
			assert.deepEqual(snapshot.observations.map(item => item?.observationKey ?? null), [second, null, first, second]);
			assert.deepEqual(snapshot.observations.map(item => item?.content ?? null), ["same", null, "same", "same"]);
			assert.equal(snapshot.catalogRevision, revision);
			assert.deepEqual(snapshot.coverage, coverage);
			assert.equal(snapshot.storeGeneration, store.getRuntimeGeneration());
			assert.equal(snapshot.invalidated, false);
			snapshot.observations[2]!.content = "mutated result";
			assert.equal((await store.getObservation(first))?.content, "updated");
			assert.deepEqual((await store.readObservationSnapshot([])).observations, []);
			await assert.rejects(async () => store.readObservationSnapshot(Array(151).fill(first) as string[]), RangeError);
		}
	} finally { stores.forEach(store => store.close()); await deleteDatabase(name); }
});

test("IDB 一批只使用 observations/meta 一个事务，重复 lookup key 合并底层 get", async t => {
	const name = uniqueDatabaseName("observation-transactions"), store = createStore(name);
	const path = "Daily/2026-09-01.md", date = "2026-09-01";
	try {
		await store.open();
		const partition = makePartition(path, date, [makeObservation(path, date, 1, "10:00", "same"), makeObservation(path, date, 2, "10:00", "same")]);
		await store.replaceFilePartition(partition);
		const transaction = FakeDatabase.prototype.transaction, get = FakeObjectStore.prototype.get;
		const transactions: string[][] = [], reads: unknown[] = [];
		t.mock.method(FakeDatabase.prototype, "transaction", function(this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
			transactions.push(typeof args[0] === "string" ? [args[0]] : [...args[0]]);
			return transaction.apply(this, args);
		});
		t.mock.method(FakeObjectStore.prototype, "get", function(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["get"]>) {
			if (this.name === "observations") reads.push(args[0]);
			return get.apply(this, args);
		});
		const [first, second] = partition.observations.map(item => item.observationKey);
		const snapshot = await store.readObservationSnapshot([second, first, second, "missing"]);
		assert.deepEqual(transactions, [["observations", "meta"]]);
		assert.deepEqual(reads, [second, first, "missing"]);
		assert.equal(snapshot.observations.length, 4);
	} finally { store.close(); await deleteDatabase(name); }
});

test("批读取消中止 IDB 事务且不切换 fallback，预取消与过大批次不读主库", async t => {
	const name = uniqueDatabaseName("observation-cancel"), primary = createStore(name);
	const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore());
	try {
		await store.open();
		const path = "Daily/2026-09-01.md", date = "2026-09-01";
		const partition = makePartition(path, date, Array.from({ length: 20 }, (_, index) => makeObservation(path, date, index + 1, "10:00", "same")));
		await store.replaceFilePartition(partition);
		const keys = partition.observations.map(item => item.observationKey), controller = new AbortController();
		const get = FakeObjectStore.prototype.get;
		let successes = 0;
		const mock = t.mock.method(FakeObjectStore.prototype, "get", function(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["get"]>) {
			const request = get.apply(this, args);
			if (this.name === "observations") request.addEventListener("success", () => { successes++; controller.abort(); });
			return request;
		});
		await assert.rejects(store.readObservationSnapshot(keys, controller.signal), { name: "AbortError" });
		assert.equal(successes, 1, "取消后不继续交付剩余 observation 读取");
		assert.equal(store.isUsingFallback, false);
		mock.mock.restore();
		let calls = 0;
		t.mock.method(primary, "readObservationSnapshot", async () => { calls++; throw new Error("Unexpected primary read."); });
		await assert.rejects(store.readObservationSnapshot(keys, controller.signal), { name: "AbortError" });
		await assert.rejects(store.readObservationSnapshot(Array(151).fill(keys[0]) as string[]), RangeError);
		assert.equal(calls, 0);
		assert.equal(store.isUsingFallback, false);
	} finally { store.close(); await deleteDatabase(name); }
});

test("IDB 批读关闭或 versionchange 使结果失效，内存关闭重开同样失效", async t => {
	for (const action of ["close", "versionchange"] as const) {
		const name = uniqueDatabaseName("observation-" + action), store = createStore(name);
		await store.open();
		const transaction = FakeDatabase.prototype.transaction;
		const mock = t.mock.method(FakeDatabase.prototype, "transaction", function(this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
			const result = transaction.apply(this, args);
			queueMicrotask(() => { if (action === "close") store.close();
				else this.onversionchange?.call(this, { target: this } as unknown as IDBVersionChangeEvent); });
			return result;
		});
		try { assert.equal((await store.readObservationSnapshot(["missing"])).invalidated, true); }
		finally { mock.mock.restore(); store.close(); await deleteDatabase(name); }
	}
	const memory = new InMemoryMemoCatalogStore();
	const pending = memory.readObservationSnapshot(["missing"]);
	memory.close(); await memory.open();
	assert.equal((await pending).invalidated, true);
});

test("fallback 批读固定来源，切换或关闭重开后拒绝旧结果；失败后下次完整读取 fallback", async t => {
	for (const action of ["switch", "close"] as const) await t.test(action, async t => {
		const primary = new InMemoryMemoCatalogStore(), fallback = new InMemoryMemoCatalogStore();
		const store = new FallbackMemoCatalogStore(primary, fallback);
		await store.open();
		let release!: () => void;
		const gate = new Promise<void>(resolve => { release = resolve; });
		const read = primary.readObservationSnapshot.bind(primary);
		t.mock.method(primary, "readObservationSnapshot", async (keys: readonly string[]) => { const snapshot = await read(keys); await gate; return snapshot; });
		const pending = store.readObservationSnapshot(["missing"]);
		if (action === "switch") {
			t.mock.method(primary, "query", async () => { throw new Error("primary unavailable"); });
			await store.query({ limit: 1 });
		} else { store.close(); await store.open(); }
		release();
		assert.equal((await pending).invalidated, true);
		assert.equal((await store.readObservationSnapshot(["missing"])).invalidated, false);
		store.close();
	});
	const primary = new InMemoryMemoCatalogStore(), fallback = new InMemoryMemoCatalogStore();
	const store = new FallbackMemoCatalogStore(primary, fallback);
	await store.open();
	t.mock.method(primary, "readObservationSnapshot", async () => { throw new Error("snapshot failure"); });
	await assert.rejects(store.readObservationSnapshot(["missing"]), /snapshot failure/u);
	assert.equal(store.isUsingFallback, true);
	assert.equal((await store.readObservationSnapshot(["missing"])).invalidated, false);
	store.close();
});

test("列表查询在候选规划、普通游标和 posting 正文读取阶段取消，停止后续读取且不切换 fallback", async t => {
	for (const stage of ["planning", "cursor", "observation"] as const) await t.test(stage, async t => {
		const name = uniqueDatabaseName("query-cancel-" + stage), primary = createStore(name);
		const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore());
		const controller = new AbortController(), path = "Daily/2026-09-01.md", date = "2026-09-01";
		let reads = 0;
		try {
			await store.open();
			await store.replaceFilePartition(makePartition(path, date, Array.from({ length: 30 }, (_, index) =>
				makeObservation(path, date, index + 1, "10:00", "memo", { tags: ["Common", "Rare"] }))));
			const count = FakeIndex.prototype.count, openCursor = FakeIndex.prototype.openCursor, get = FakeObjectStore.prototype.get;
			const mocks = stage === "planning" ? [t.mock.method(FakeIndex.prototype, "count", function(this: IDBIndex, ...args: Parameters<IDBIndex["count"]>) {
				const request = count.apply(this, args);
				request.addEventListener("success", () => { reads++; controller.abort(); });
				return request;
			})] : stage === "cursor" ? [t.mock.method(FakeIndex.prototype, "openCursor", function(this: IDBIndex, ...args: Parameters<IDBIndex["openCursor"]>) {
				const request = openCursor.apply(this, args);
				request.addEventListener("success", () => { if (++reads === 2) controller.abort(); });
				return request;
			})] : [t.mock.method(FakeObjectStore.prototype, "get", function(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["get"]>) {
				const request = get.apply(this, args);
				if (this.name === "observations") request.addEventListener("success", () => { if (++reads === 2) controller.abort(); });
				return request;
			})];
			const filter = stage === "planning" ? { tags: ["Common", "Rare"] } : stage === "cursor" ? { hour: 11 } : { tags: ["Common"], hour: 11 };
			await assert.rejects(store.query({ ...filter, limit: 3 }, controller.signal), { name: "AbortError" });
			assert.equal(reads, stage === "planning" ? 1 : 2);
			assert.equal(store.isUsingFallback, false);
			mocks.forEach(mock => mock.mock.restore());
			assert.equal((await store.query({ limit: 3 })).items.length, 3);
		} finally { store.close(); await deleteDatabase(name); }
	});
});

test("浮标候选游标取消会结算查询、停止读取，并保持当前数据库可用", async t => {
	for (const tab of ["today", "upcoming", "past"] as const) await t.test(tab, { timeout: 2_000 }, async t => {
		const name = uniqueDatabaseName("buoy-query-cancel-" + tab), primary = createStore(name);
		const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore()), controller = new AbortController();
		try {
			await store.open();
			const path = "Daily/2026-09-01.md", date = "2026-09-01", today = "2026-09-20";
			await store.replaceFilePartition(makePartition(path, date, Array.from({ length: 30 }, (_, index) =>
				makeObservation(path, date, index + 1, "10:00", "memo", { timeBuoyDates: ["2026-09-19", today, "2026-09-21"] }))));
			let reads = 0;
			const openStoreCursor = FakeObjectStore.prototype.openKeyCursor, openIndexCursor = FakeIndex.prototype.openKeyCursor;
			const onSuccess = () => { if (++reads === 2) controller.abort(); };
			const storeMock = t.mock.method(FakeObjectStore.prototype, "openKeyCursor", function(this: IDBObjectStore, ...args: Parameters<IDBObjectStore["openKeyCursor"]>) {
				const request = openStoreCursor.apply(this, args); request.addEventListener("success", onSuccess); return request;
			});
			const indexMock = t.mock.method(FakeIndex.prototype, "openKeyCursor", function(this: IDBIndex, ...args: Parameters<IDBIndex["openKeyCursor"]>) {
				const request = openIndexCursor.apply(this, args); request.addEventListener("success", onSuccess); return request;
			});
			await assert.rejects(store.queryTimeBuoys({ today, tab, limit: 3 }, controller.signal), { name: "AbortError" });
			assert.equal(reads, 2);
			assert.equal(store.isUsingFallback, false);
			storeMock.mock.restore(); indexMock.mock.restore();
			assert.equal((await store.queryTimeBuoys({ today, tab, limit: 3 })).items.length, 3);
		} finally { store.close(); await deleteDatabase(name); }
	});
});

test("close 与 versionchange 中止活跃列表和浮标查询，runtime 取消不会触发 fallback", async t => {
	for (const kind of ["list", "buoy"] as const) for (const action of ["close", "versionchange"] as const) await t.test(`${kind}:${action}`, async t => {
		const name = uniqueDatabaseName("query-runtime-" + kind + action), primary = createStore(name);
		const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore());
		try {
			await store.open();
			const transaction = FakeDatabase.prototype.transaction;
			const mock = t.mock.method(FakeDatabase.prototype, "transaction", function(this: IDBDatabase, ...args: Parameters<IDBDatabase["transaction"]>) {
				const result = transaction.apply(this, args);
				queueMicrotask(() => {
					if (action === "close") primary.close();
					else this.onversionchange?.call(this, { target: this } as unknown as IDBVersionChangeEvent);
				});
				return result;
			});
			const pending = kind === "list" ? store.query({ limit: 3 }) : store.queryTimeBuoys({ today: "2026-09-20", tab: "today", limit: 3 });
			await assert.rejects(pending, error => error instanceof CatalogQueryCancelledError);
			assert.equal(store.isUsingFallback, false);
			mock.mock.restore();
		} finally { store.close(); await deleteDatabase(name); }
	});
});

test("内存查询长循环可协作取消，批间变化使查询失效，当前独立查询仍完成", async t => {
	const path = "Daily/2026-09-01.md", date = "2026-09-01";
	const partition = makePartition(path, date, Array.from({ length: 4_600 }, (_, index) =>
		makeObservation(path, date, index + 1, "10:00", "memo", { timeBuoyDates: ["2026-09-20"] })));
	for (const kind of ["list", "buoy"] as const) for (const action of ["cancel", "revision", "close"] as const) await t.test(`${kind}:${action}`, async () => {
		const store = new InMemoryMemoCatalogStore(), controller = new AbortController();
		await store.open(); await store.replaceFilePartition(partition);
		const timer = globalThis.setTimeout(() => {
			if (action === "cancel") controller.abort();
			else if (action === "revision") void store.replaceFilePartition(makePartition(path, date, []));
			else store.close();
		}, 0);
		try {
			const pending = kind === "list" ? store.query({ hour: 11, limit: 3 }, controller.signal)
				: store.queryTimeBuoys({ today: "2026-09-20", tab: "today", limit: 3 }, controller.signal);
			if (action === "revision") assert.equal((await pending).invalidated, true);
			else await assert.rejects(pending, error => action === "close" ? error instanceof CatalogQueryCancelledError : error instanceof Error && error.name === "AbortError");
			await store.open();
			assert.equal((await store.query({ limit: 1 })).items.length, action === "revision" ? 0 : 1);
		} finally { globalThis.clearTimeout(timer); store.close(); }
	});
});

test("预取消的列表与浮标查询不读主库，真实读取故障仍切换 fallback", async t => {
	for (const kind of ["list", "buoy"] as const) await t.test(kind, async t => {
		const primary = new InMemoryMemoCatalogStore(), store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore());
		await store.open();
		const controller = new AbortController(); controller.abort();
		let calls = 0;
		if (kind === "list") t.mock.method(primary, "query", async () => { calls++; throw new Error("query I/O failed"); });
		else t.mock.method(primary, "queryTimeBuoys", async () => { calls++; throw new Error("query I/O failed"); });
		const read = (signal?: AbortSignal) => kind === "list" ? store.query({ limit: 3 }, signal)
			: store.queryTimeBuoys({ today: "2026-09-20", tab: "today", limit: 3 }, signal);
		await assert.rejects(read(controller.signal), { name: "AbortError" });
		assert.equal(calls, 0);
		assert.equal(store.isUsingFallback, false);
		assert.equal((await read()).items.length, 0);
		assert.equal(calls, 1);
		assert.equal(store.isUsingFallback, true);
		store.close();
	});
});

test("主库忽略 signal 并完成读取后，fallback wrapper 提交前取消仍拒绝列表与浮标页面", async t => {
	for (const kind of ["list", "buoy"] as const) await t.test(kind, async t => {
		const primary = new InMemoryMemoCatalogStore(), store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore());
		await store.open();
		const controller = new AbortController();
		if (kind === "list") {
			const page = await primary.query({ limit: 3 });
			t.mock.method(primary, "query", async (_request: CatalogQuery, signal?: AbortSignal) => {
				assert.strictEqual(signal, controller.signal);
				queueMicrotask(() => controller.abort());
				return page;
			});
		} else {
			const page = await primary.queryTimeBuoys({ today: "2026-09-20", tab: "today", limit: 3 });
			t.mock.method(primary, "queryTimeBuoys", async (_request: TimeBuoyPageRequest, signal?: AbortSignal) => {
				assert.strictEqual(signal, controller.signal);
				queueMicrotask(() => controller.abort());
				return page;
			});
		}
		const pending = kind === "list" ? store.query({ limit: 3 }, controller.signal)
			: store.queryTimeBuoys({ today: "2026-09-20", tab: "today", limit: 3 }, controller.signal);
		await assert.rejects(pending, { name: "AbortError" });
		assert.equal(store.isUsingFallback, false);
		store.close();
	});
});

test("主库完成计数后，提交前取消仍拒绝结果且不切换 fallback", async t => {
	const primary = new InMemoryMemoCatalogStore();
	const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore());
	const controller = new AbortController();
	try {
		await store.open();
		const count = await primary.count({});
		t.mock.method(primary, "count", async () => {
			queueMicrotask(() => controller.abort());
			return count;
		});
		await assert.rejects(store.count({}, controller.signal), { name: "AbortError" });
		assert.equal(store.isUsingFallback, false);
	} finally { store.close(); }
});
