import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as waitTimer } from "node:timers/promises";
import test from "node:test";
import { IDBFactory, IDBKeyRange, IDBObjectStore as FakeObjectStore } from "fake-indexeddb";
import type { App } from "obsidian";
import { LowPriorityWorkQueue } from "../src/services/LowPriorityWorkQueue";

import { ensureObsidianStub } from "./helpers/obsidianStub";

test("到期审计核验每份当前字节，完整分区直接交付观察与整文件锚点", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator, CATALOG_LAST_FULL_AUDIT_META_KEY } = await import("../src/services/CatalogIndexCoordinator");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { findDailyAnchor } = await import("../src/services/DailyMemoAnchor");
	const path = "Journal/2026-08-09.md";
	const body = "- 09:00 Alpha ^chosen\n- 10:00 Beta ^duplicate\n\nOutside a memo ^duplicate\n\n%%\n- 11:00 Hidden ^inside\n%%\n";
	const empty = "Journal/2026-08-10.md";
	const fixture = await createCoordinatorFixture([{ path, content: body, mtime: 10 }, { path: empty, content: "# Empty\n", mtime: 10 }]);
	const store = new InMemoryMemoCatalogStore();
	const digests: string[] = [], periods: string[] = [];
	const sources: import("../src/services/BeaconService").BeaconSource[] = [];
	const parser = new DiaryMemoParser(async bytes => { const digest = sha256(bytes); digests.push(digest); return digest; });
	const parse = t.mock.method(parser, "parse"), write = t.mock.method(store, "replaceFilePartition");
	const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store), parser,
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), {
			now: () => 1000, fullAuditIntervalMs: 500,
			onPresentationSource: source => sources.push(source),
			onDailyPeriodsChanged: (_, change) => { periods.push(change); },
		});
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		const original = sources.find(source => source.path === path)!;
		sources.length = digests.length = 0;
		parse.mock.resetCalls(); write.mock.resetCalls();
		const revision = await store.getCatalogRevision(), reads = fixture.readCount();
		await store.setMeta(CATALOG_LAST_FULL_AUDIT_META_KEY, 0);
		assert.equal((await coordinator.refreshLocalCatalog()).skipped, 2);
		assert.equal(fixture.readCount() - reads, 2);
		assert.deepEqual(digests, [sha256(Buffer.from("# Empty\n")), original.sourceRevision]);
		assert.equal(parse.mock.callCount(), 0);
		assert.equal(write.mock.callCount(), 0);
		assert.equal(await store.getCatalogRevision(), revision);
		assert.equal(await store.getMeta(CATALOG_LAST_FULL_AUDIT_META_KEY), 1000);
		assert.equal((await store.getCoverage()).kind, "complete");
		assert.deepEqual(periods, []);
		const source = sources.find(source => source.path === path)!;
		assert.equal(sources.length, 2);
		const chosen = findDailyAnchor(source, "chosen");
		assert.equal(chosen.content, "Alpha");
		assert.equal(chosen.rawBlockHash, original.observations[0].rawBlockHash);
		assert.throws(() => findDailyAnchor(source, "duplicate"), { reason: "conflicting-id" });
		assert.equal(original.observations[2].existingBlockId, "inside");
		assert.throws(() => findDailyAnchor(source, "inside"), { reason: "missing-id" });
		await store.setMeta(CATALOG_LAST_FULL_AUDIT_META_KEY, 0);
		assert.equal((await coordinator.refreshLocalCatalog()).skipped, 2);
		assert.equal(fixture.readCount() - reads, 4);
		assert.equal(digests.length, 4);
		assert.equal(parse.mock.callCount(), 0);
		assert.equal(write.mock.callCount(), 0);
	} finally { fixture.unload(); }
});

test("到期审计丢弃分区读取期间失效的证明", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator, CATALOG_LAST_FULL_AUDIT_META_KEY } = await import("../src/services/CatalogIndexCoordinator");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const path = "Journal/2026-08-09.md", renamedPath = "Journal/2026-08-10.md", newScopePath = "New/2026-08-11.md";
	const body = "- 09:00 alpha ^old\n", updated = "- 09:00 bravo ^new\n";
	for (const action of ["edit", "edit-during-read", "replace", "rename", "delete", "scope", "unload"] as const) await t.test(action, async t => {
		const fixture = await createCoordinatorFixture([{ path, content: body, mtime: 10 }, { path: newScopePath, content: updated, mtime: 10 }]);
		const store = new InMemoryMemoCatalogStore();
		const sources: import("../src/services/BeaconService").BeaconSource[] = [];
		const write = t.mock.method(store, "replaceFilePartition");
		let folder = "Journal";
		const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store), new DiaryMemoParser(),
			async () => ({ folder, format: "YYYY-MM-DD" }), {
				now: () => 1000, fullAuditIntervalMs: 500,
				onPresentationSource: source => sources.push(source),
			});
		let enter = () => {}, release = () => {};
		const started = new Promise<void>(resolve => { enter = resolve; });
		const blocked = new Promise<void>(resolve => { release = resolve; });
		let releaseRead: (() => void) | undefined;
		try {
			coordinator.start(fixture.owner);
			await coordinator.initialize();
			await coordinator.waitForIdle();
			sources.length = 0;
			write.mock.resetCalls();
			const getBatch = store.getAuditPartition.bind(store);
			let waiting = true;
			t.mock.method(store, "getAuditPartition", async (sourcePath: string) => {
				const batch = await getBatch(sourcePath);
				if (waiting && sourcePath === path) {
					waiting = false;
					enter();
					await blocked;
				}
				return batch;
			});
			await store.setMeta(CATALOG_LAST_FULL_AUDIT_META_KEY, 0);
			if (action === "edit-during-read") releaseRead = fixture.blockRead(path);
			const refresh = coordinator.refreshLocalCatalog();
			const cancelled = action === "unload" ? assert.rejects(refresh, /not available/u) : undefined;
			await started;
			let replacementScope: Promise<unknown> | undefined;
			let expectedPath: string | null = path, expectedBody = updated;
			if (action === "edit" || action === "edit-during-read") {
				fixture.setFile(path, updated, 10);
				fixture.emitVaultEvent("modify", fixture.file(path));
			} else if (action === "replace") {
				fixture.removeFile(path);
				fixture.setFile(path, updated, 10);
			} else if (action === "rename") {
				fixture.renameFile(path, renamedPath, 10);
				fixture.emitVaultEvent("rename", fixture.file(renamedPath), path);
				expectedPath = renamedPath;
				expectedBody = body;
			} else if (action === "delete") {
				const file = fixture.file(path);
				fixture.removeFile(path);
				fixture.emitVaultEvent("delete", file);
				expectedPath = null;
			} else if (action === "scope") {
				folder = "New";
				coordinator.invalidateDailyScope();
				replacementScope = coordinator.refreshLocalCatalog();
				expectedPath = newScopePath;
			} else {
				fixture.unload();
				expectedPath = null;
			}
			releaseRead?.();
			release();
			if (cancelled) await cancelled;
			else {
				await replacementScope;
				assert.equal((await refresh).failed, 0);
				assert.equal((await store.getCoverage()).kind, "complete");
				assert.deepEqual((await store.listFileHeaders()).map(file => file.sourcePath), expectedPath ? [expectedPath] : []);
			}
			assert.deepEqual(sources.map(source => [source.path, source.sourceRevision]), expectedPath
				? [[expectedPath, sha256(Buffer.from(expectedBody))]] : []);
			assert.equal(write.mock.callCount(), expectedPath ? 1 : 0);
			assert.equal(await store.getMeta(CATALOG_LAST_FULL_AUDIT_META_KEY), action === "unload" ? 0 : 1000);
		} finally { releaseRead?.(); release(); fixture.unload(); }
	});
});

test("到期审计回退解析使用同一次读取和摘要，并修复真实 IndexedDB 分区", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator, CATALOG_LAST_FULL_AUDIT_META_KEY } = await import("../src/services/CatalogIndexCoordinator");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const path = "Journal/2026-08-09.md";
	const scenarios = [
		["同长度和时间戳的内容变化", null],
		["缺少主记录", "files"],
		["缺少文件头", "fileHeaders"],
		["缺少观察", "observations"],
		["缺少聚合", "aggregates"],
		["缺少标签索引记录", "postings"],
		["缺少浮标索引记录", "timeBuoys"],
		["观察锚点误绑到普通段落", "observations"],
		["观察与关系锚点一起误绑到普通段落", "files"],
		["整文件锚点计数损坏", "files"],
		["Parser Version 变化", "files"],
		["配置 fingerprint 变化", "files"],
	] as const;
	for (const [name, damagedStore] of scenarios) await t.test(name, async t => {
		const extra = damagedStore === "postings" ? " #topic" : damagedStore === "timeBuoys" ? " @2026-08-14" : "";
		const body = `- 09:00 alpha${extra} ^one\n\nOutside a memo ^one\n\nOrdinary paragraph ^other\n`;
		const fixture = await createCoordinatorFixture([{ path, content: body, mtime: 10 }]);
		const factory = new IDBFactory();
		const store = new IndexedDbMemoCatalogStore("audit", { factory, keyRange: IDBKeyRange });
		const digests: string[] = [], periods: string[] = [];
		const sources: import("../src/services/BeaconService").BeaconSource[] = [];
		const parser = new DiaryMemoParser(async bytes => { const digest = sha256(bytes); digests.push(digest); return digest; });
		const parse = t.mock.method(parser, "parse"), write = t.mock.method(store, "replaceFilePartition");
		const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store), parser,
			async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), {
				now: () => 1000, fullAuditIntervalMs: 500,
				onDailyPeriodsChanged: (_, change) => { periods.push(change); },
				onPresentationSource: source => sources.push(source),
			});
		try {
			coordinator.start(fixture.owner);
			await coordinator.initialize();
			await coordinator.waitForIdle();
			const seed = (await store.getFileRevisionBatch(path))!;
			const expectedBody = damagedStore === null ? body.replace("alpha", "bravo") : body;
			if (damagedStore === null) fixture.setFile(path, expectedBody, 10);
			else {
				const database = await new Promise<IDBDatabase>((resolve, reject) => {
					const open = factory.open("audit");
					open.onsuccess = () => resolve(open.result);
					open.onerror = () => reject(open.error);
				});
				try {
					const coordinated = name === "观察与关系锚点一起误绑到普通段落";
					const transaction = database.transaction(coordinated ? ["observations", "files"] : damagedStore, "readwrite");
					const records = transaction.objectStore(damagedStore);
					if (name === "整文件锚点计数损坏") records.put({ ...seed.file, relations: { ...seed.file.relations, anchors: { one: 1 } } });
					else if (name === "Parser Version 变化") records.put({ ...seed.file, parserVersion: seed.file.parserVersion - 1 });
					else if (name === "配置 fingerprint 变化") records.put({ ...seed.file, settingsFingerprint: "stale-settings" });
					else if (name === "观察锚点误绑到普通段落" || coordinated) {
						const memo = seed.observations[0];
						transaction.objectStore("observations").put(coordinated
							? { ...memo, existingBlockId: "other", relationBlockId: "other", blockAnchor: { ...memo.blockAnchor, blockId: "other" } }
							: { ...memo, existingBlockId: "other" });
						if (coordinated) records.put({ ...seed.file, relations: { ...seed.file.relations,
							nodes: [{ ...seed.file.relations!.nodes[0], blockId: "other" }],
						} });
					} else if (damagedStore === "timeBuoys") {
						const memo = seed.observations[0];
						assert.deepEqual(memo.timeBuoyDates, ["2026-08-14"]);
						records.delete(["2026-08-14", "2026-08-09T09:00", memo.observationKey, "", "\uffff"]);
					} else records.delete(damagedStore === "observations" || damagedStore === "postings" ? seed.observations[0].observationKey : path);
					await new Promise<void>((resolve, reject) => {
						transaction.oncomplete = () => resolve();
						transaction.onabort = () => reject(transaction.error);
					});
				} finally { database.close(); }
			}
			if (damagedStore === "postings") assert.equal((await store.query({ limit: 10, tags: ["topic"] })).items.length, 0);
			const reads = fixture.readCount();
			digests.length = 0;
			parse.mock.resetCalls(); write.mock.resetCalls();
			await store.setMeta(CATALOG_LAST_FULL_AUDIT_META_KEY, 0);
			assert.equal((await coordinator.refreshLocalCatalog()).failed, 0);
			assert.equal(fixture.readCount() - reads, 1);
			assert.deepEqual(digests, [sha256(Buffer.from(expectedBody))]);
			assert.equal(parse.mock.callCount(), 1);
			assert.equal(write.mock.callCount(), 1);
			const repaired = (await store.getFileRevisionBatch(path))!;
			assert.equal(repaired.file.relations?.anchors.one, 2);
			assert.equal(repaired.file.parserVersion, seed.file.parserVersion);
			assert.equal(repaired.file.settingsFingerprint, seed.file.settingsFingerprint);
			const audit = (await store.getAuditPartition(path))!;
			assert.equal(audit.header?.sourceRevision, digests[0]);
			assert.equal(audit.aggregate?.memoCount, 1);
			assert.deepEqual(repaired.observations.map(memo => memo.content), [damagedStore === null ? "bravo" : `alpha${extra}`]);
			if (damagedStore === "postings") assert.equal((await store.query({ limit: 10, tags: ["topic"] })).items.length, 1);
			const { findDailyAnchor } = await import("../src/services/DailyMemoAnchor");
			assert.throws(() => findDailyAnchor(sources.at(-1)!, "other"), { reason: "not-memo" });
			assert.equal((await store.getCoverage()).kind, "complete");
			assert.equal(periods.includes("changed"), damagedStore === null);
		} finally { fixture.unload(); }
	});
});

test("到期审计仅刷新变化的文件头，字节长度与文件头冲突时保留原分区并等待重试", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator, CATALOG_LAST_FULL_AUDIT_META_KEY, CATALOG_CHECKPOINT_META_KEY } = await import("../src/services/CatalogIndexCoordinator");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const path = "Journal/2026-08-09.md", original = "- 09:00 alpha #topic\n", updated = "- 09:00 b\n";
	const fixture = await createCoordinatorFixture([{ path, content: original, mtime: 10 }]);
	const store = new IndexedDbMemoCatalogStore("audit-header", { factory: new IDBFactory(), keyRange: IDBKeyRange });
	const parser = new DiaryMemoParser(async bytes => sha256(bytes));
	const parse = t.mock.method(parser, "parse"), digest = t.mock.method(parser, "getSourceRevision");
	const sources: import("../src/services/BeaconService").BeaconSource[] = [];
	const periods: string[] = [];
	const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store), parser,
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), {
			now: () => 1000, fullAuditIntervalMs: 500,
			onPresentationSource: source => sources.push(source),
			onDailyPeriodsChanged: (_, change) => { periods.push(change); },
		});
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		const writtenStores: string[] = [];
		const put = FakeObjectStore.prototype.put;
		t.mock.method(FakeObjectStore.prototype, "put", function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
			if (this.transaction.db.name === "audit-header" && this.name !== "meta") writtenStores.push(this.name);
			return put.apply(this, args);
		});
		fixture.setFile(path, original, 11);
		parse.mock.resetCalls();
		await store.setMeta(CATALOG_LAST_FULL_AUDIT_META_KEY, 0);
		assert.equal((await coordinator.refreshLocalCatalog()).failed, 0);
		assert.equal(parse.mock.callCount(), 1);
		assert.deepEqual(writtenStores, ["files", "fileHeaders"]);
		assert.equal((await store.getFile(path))?.mtime, 11);
		assert.deepEqual(periods, ["source-readable"]);
		assert.equal((await store.query({ limit: 10, tags: ["topic"] })).items.length, 1);

		fixture.setFile(path, updated, 11);
		const file = fixture.file(path)!;
		file.stat.size = Buffer.byteLength(original);
		writtenStores.length = sources.length = periods.length = 0;
		parse.mock.resetCalls(); digest.mock.resetCalls();
		await store.setMeta(CATALOG_LAST_FULL_AUDIT_META_KEY, 0);
		const failed = await coordinator.refreshLocalCatalog();
		assert.equal(failed.failed, 1);
		assert.match(failed.errors[0], /byte length/u);
		assert.equal(digest.mock.callCount(), 1);
		assert.equal(parse.mock.callCount(), 0);
		assert.deepEqual(writtenStores, []);
		assert.deepEqual(sources, []);
		assert.deepEqual(periods, []);
		assert.equal((await store.getFile(path))?.sourceRevision, sha256(Buffer.from(original)));
		assert.equal((await store.getCoverage()).kind, "partial");
		assert.equal(await store.getMeta(CATALOG_LAST_FULL_AUDIT_META_KEY), 0);
		assert.deepEqual((await store.getMeta<import("../src/types/catalog").CatalogCheckpoint>(CATALOG_CHECKPOINT_META_KEY))?.pendingPaths, [path]);

		file.stat.size = Buffer.byteLength(updated);
		assert.equal((await coordinator.refreshLocalCatalog()).failed, 0);
		assert.equal((await store.getFile(path))?.size, Buffer.byteLength(updated));
		assert.equal((await store.query({ limit: 10 })).items[0].content, "b");
		assert.equal((await store.getCoverage()).kind, "complete");
		assert.equal(await store.getMeta(CATALOG_LAST_FULL_AUDIT_META_KEY), 1000);
		assert.deepEqual(periods, ["changed"]);
	} finally { fixture.unload(); }
});

test("并发定向读取各自返回目标 Daily，候选 B 不竞争 A 的共享单槽或依赖索引", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const a = "Journal/2026-08-09.md", b = "Journal/2026-08-10.md";
	const fixture = await createCoordinatorFixture([{ path: a, content: "- 09:00 A ^same\n", mtime: 1 },
		{ path: b, content: "- 10:00 B ^same\n", mtime: 1 }]);
	const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(new InMemoryMemoCatalogStore()),
		new DiaryMemoParser(), async () => ({ folder: "Journal", format: "YYYY-MM-DD" }));
	coordinator.start(fixture.owner); const release = fixture.blockRead(a);
	try {
		const first = coordinator.readPresentationSource(a, "2026-08-09");
		await waitUntil(async () => fixture.readCount() === 1);
		const second = await coordinator.readPresentationSource(b, "2026-08-10");
		assert.equal(second.path, b); assert.equal(second.observations[0]!.content, "B");
		release(); const result = await first;
		assert.equal(result.path, a); assert.equal(result.observations[0]!.content, "A");
		assert.equal(result.blockAnchors?.same, 1); assert.equal(fixture.readCount(), 2);
	} finally { release(); fixture.unload(); }
});

test("灯标读取期间同字节的索引重扫不撤销读取，同路径替换文件仍须拒绝", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const path = "Journal/2026-08-09.md", date = "2026-08-09", body = "- 09:00 A ^beacon\n";
	const fixture = await createCoordinatorFixture([{ path, content: body, mtime: 1 }]);
	const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(new InMemoryMemoCatalogStore()),
		new DiaryMemoParser(), async () => ({ folder: "Journal", format: "YYYY-MM-DD" }));
	coordinator.start(fixture.owner);
	try {
		await coordinator.initialize(); await coordinator.waitForIdle();
		const releaseFirst = fixture.blockRead(path);
		const reading = coordinator.readPresentationSource(path, date);
		const refresh = coordinator.refreshPaths([path]);
		releaseFirst();
		const [source] = await Promise.all([reading, refresh]);
		assert.equal(source.blockAnchors?.beacon, 1);
		const releaseSecond = fixture.blockRead(path);
		const replaced = coordinator.readPresentationSource(path, date);
		fixture.removeFile(path);
		fixture.setFile(path, body, 1);
		releaseSecond();
		await assert.rejects(replaced, /Daily source changed/u);
	} finally { fixture.unload(); }
});

test("普通扫描将同轮完整解析交给展示，索引发布失败仍有当前数据且不额外解析", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const path = "Journal/2026-08-09.md", fixture = await createCoordinatorFixture([{ path, content: "- 09:00 A ^target\nNon-memo ^target\n", mtime: 1 }]);
	const catalog = new MemoCatalogService(new InMemoryMemoCatalogStore()), parser = new DiaryMemoParser();
	let parses = 0; const parse = parser.parse.bind(parser);
	const sources: import("../src/services/BeaconService").BeaconSource[] = [];
	t.mock.method(parser, "parse", (...args: Parameters<typeof parse>) => { parses++; return parse(...args); });
	t.mock.method(catalog, "replaceFile", async () => { throw new Error("Index unavailable"); });
	const coordinator = new CatalogIndexCoordinator(fixture.app, catalog, parser,
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), { onPresentationSource: source => sources.push(source) });
	try {
		coordinator.start(fixture.owner); await coordinator.initialize(); await coordinator.waitForIdle();
		assert.equal(parses, 1); assert.equal(fixture.readCount(), 1); assert.equal(sources.length, 1);
		assert.equal(sources[0]!.path, path); assert.equal(sources[0]!.blockAnchors?.target, 2);
		assert.equal(coordinator.getScanSnapshot().failedFileCount, 1);
	} finally { fixture.unload(); }
});

test("改名前路径同字节重建且分区未变时，普通解析解除旧卡阻挡", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { BeaconService } = await import("../src/services/BeaconService");
	const { PluginDataStore } = await import("../src/services/PluginDataStore");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { toParsedCatalogMemoItem } = await import("../src/services/CatalogReadService");
	const { createCatalogCapabilities } = await import("../src/services/MemoCapabilityModel");
	const { buildBeaconPresentation } = await import("../src/ui/BeaconPresentation");
	const path = "Journal/2026-08-09.md", next = "Journal/2026-08-10.md", body = "- 09:00 Memo ^target\n";
	const fixture = await createCoordinatorFixture([{ path, content: body, mtime: 1 }]);
	const catalog = new MemoCatalogService(new InMemoryMemoCatalogStore());
	let data: unknown = { beacon: { sourcePath: path, blockId: "target", memoTime: "09:00" } };
	let oldPathWrites = 0;
	const replace = catalog.replaceFile.bind(catalog);
	t.mock.method(catalog, "replaceFile", (input: Parameters<typeof replace>[0]) => {
		if (input.inventory.sourcePath === path) oldPathWrites++;
		return replace(input);
	});
	const capabilities = createCatalogCapabilities({ kind: "partial", coveredFromDate: null, pendingFileCount: 0, coveredFileCount: 0, totalFileCount: 0 });
	const service = new BeaconService(new PluginDataStore({
		loadData: async () => data, saveData: async (value: unknown) => { data = value; },
	} as import("obsidian").Plugin), {
		readSource: sourcePath => coordinator.readPresentationSource(sourcePath, sourcePath === path ? "2026-08-09" : "2026-08-10"),
		isSourceCurrent: async source => {
			const file = fixture.file(source.path);
			if (!file) return false;
			const bytes = await (fixture.app as App).vault.readBinary(file);
			return fixture.file(source.path) === file && sha256(new Uint8Array(bytes)) === source.sourceRevision;
		},
		createBlockReference: async () => { throw new Error("Unexpected anchor write"); },
		fromObservation: observation => toParsedCatalogMemoItem(observation, capabilities),
		onFailure: error => { throw error; },
	});
	const coordinator = new CatalogIndexCoordinator(fixture.app, catalog, new DiaryMemoParser(async bytes => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), {
			onPresentationSource: source => service.observeSource(source),
			onSourceEvent: (sourcePath, kind, nextPath) => service.sourceChanged(sourcePath, kind, nextPath),
		});
	try {
		coordinator.start(fixture.owner); await coordinator.initialize(); await coordinator.waitForIdle();
		await service.reload();
		const old = service.getSnapshot().memo!;
		assert.ok(old); assert.equal(oldPathWrites, 1);
		fixture.renameFile(path, next, 1); fixture.emitVaultEvent("rename", fixture.file(next), path);
		fixture.setFile(path, body, 1); fixture.emitVaultEvent("create", fixture.file(path));
		await waitUntil(async () => service.getSnapshot().memo?.dailyRef.path === next && service.getSnapshot().previousSources === undefined);
		await coordinator.waitForIdle();
		assert.equal(oldPathWrites, 1, "旧路径使用 Catalog 原分区");
		assert.deepEqual(buildBeaconPresentation(service.getSnapshot(), [old]).memos.map(memo => memo.dailyRef.path), [next, path]);
	} finally { service.dispose(); fixture.unload(); }
});

test("阅读连续性计量：同字节重复保存与真实正文变化分别记录解析、发布及查询", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const path = "Journal/2026-08-09.md", body = "## Memos\n- 09:00 before";
	const fixture = await createCoordinatorFixture([{ path, content: body, mtime: 10 }]);
	const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store), parser = new DiaryMemoParser(async bytes => sha256(bytes));
	const read = new CatalogReadService({ catalog });
	let parses = 0, publications = 0, queries = 0;
	const parse = parser.parse.bind(parser), replace = catalog.replaceFile.bind(catalog);
	parser.parse = (...args) => { parses++; return parse(...args); };
	catalog.replaceFile = (...args) => { publications++; return replace(...args); };
	const pending: Promise<unknown>[] = [];
	const coordinator = new CatalogIndexCoordinator(fixture.app, catalog, parser, async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), {
		onCatalogSettled: () => { queries++; pending.push(read.query({ limit: 50 })); },
	});
	const sample = async (input: string) => ({ input, reads: fixture.readCount(), parses, publications, queries,
		catalogRevision: await store.getCatalogRevision(), sourceRevision: (await store.getFile(path))?.sourceRevision });
	try {
		coordinator.start(fixture.owner); await coordinator.initialize(); await coordinator.waitForIdle(); await Promise.all(pending);
		const trace = [await sample("initial")];
		for (const mtime of [20, 30, 40]) {
			fixture.setFile(path, body, mtime); fixture.emitVaultEvent("modify", fixture.file(path));
			const reads = fixture.readCount(); await waitUntil(async () => fixture.readCount() > reads);
			await coordinator.waitForIdle(); await Promise.all(pending); trace.push(await sample("same-bytes"));
		}
		assert.equal(trace.at(-1)!.sourceRevision, trace[0]!.sourceRevision);
		fixture.setFile(path, body.replace("before", "after"), 50); fixture.emitVaultEvent("modify", fixture.file(path));
		await waitUntil(async () => (await store.query({ limit: 10 })).items[0]?.content === "after");
		await coordinator.waitForIdle(); await Promise.all(pending); trace.push(await sample("changed-bytes"));
		assert.notEqual(trace.at(-1)!.sourceRevision, trace[0]!.sourceRevision);
		assert.equal((await read.query({ limit: 10 })).items[0]!.content, "after");
		t.diagnostic(JSON.stringify(trace));
	} finally { fixture.unload(); }
});

test("热启动和显式刷新仅核对文件头，未变化 Daily 不重读正文", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const store = new InMemoryMemoCatalogStore(), catalog = new MemoCatalogService(store);
	for (const boot of [0, 1]) {
		const fixture = await createCoordinatorFixture([{ path: "Journal/2026-08-09.md", content: "- 09:00 kept\n", mtime: 10 }]);
		const coordinator = new CatalogIndexCoordinator(fixture.app, catalog, new DiaryMemoParser(async bytes => sha256(bytes)),
			async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
			{ now: () => 1000, fullAuditIntervalMs: 10_000 });
		t.mock.method(store, "listFiles", async () => { throw new Error("Inventory must not load full file payloads"); });
		try {
			coordinator.start(fixture.owner);
			await coordinator.initialize();
			await coordinator.waitForIdle();
			assert.equal(fixture.readCount(), boot === 0 ? 1 : 0);
			const before = fixture.readCount();
			assert.equal((await coordinator.refreshLocalCatalog()).failed, 0);
			assert.equal(fixture.readCount(), before);
			assert.equal((await store.query({ limit: 5 })).items[0]?.content, "kept");
		} finally { fixture.unload(); }
	}
});

test("Daily A→B→C 时旧范围不能发布分区或完整覆盖", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	for (const stage of ["partition", "coverage"] as const) await t.test(stage, { timeout: 5000 }, async t => {
		const paths = ["A/2026-08-01.md", "B/2026-08-02.md", "C/2026-08-03.md"];
		const fixture = await createCoordinatorFixture(paths.map((path, i) => ({ path, content: `- 09:00 memo ${i}\n`, mtime: 1 })));
		const store = new InMemoryMemoCatalogStore();
		let folder = "A";
		const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store), new DiaryMemoParser(),
			async () => ({ folder, format: "YYYY-MM-DD" }));
		let entered!: () => void, release!: () => void;
		const waiting = new Promise<void>(resolve => { entered = resolve; });
		const blocked = new Promise<void>(resolve => { release = resolve; });
		const published: string[] = [], completeDates: Array<string | null> = [];
		const replace = store.replaceFilePartition.bind(store);
		t.mock.method(store, "replaceFilePartition", async (...args: Parameters<typeof replace>) => {
			const [partition] = args;
			if (stage === "partition" && partition.file.sourcePath === paths[1]) { entered(); await blocked; }
			const result = await replace(...args);
			published.push(partition.file.sourcePath);
			return result;
		});
		const setCoverage = store.setCoverage.bind(store);
		t.mock.method(store, "setCoverage", async (...args: Parameters<typeof setCoverage>) => {
			const [coverage] = args;
			if (coverage.kind === "complete" && stage === "coverage" && coverage.coveredFromDate === "2026-08-02") {
				entered(); await blocked;
			}
			await setCoverage(...args);
			if (coverage.kind === "complete") completeDates.push(coverage.coveredFromDate);
		});
		coordinator.start(fixture.owner);
		try {
			await coordinator.initialize(); await coordinator.waitForIdle();
			folder = "B"; coordinator.invalidateDailyScope();
			const old = coordinator.refreshLocalCatalog();
			await waiting;
			folder = "C"; coordinator.invalidateDailyScope();
			const latest = coordinator.refreshLocalCatalog();
			release(); await Promise.all([old, latest]);
			assert.deepEqual(published, stage === "partition" ? [paths[0], paths[2]] : paths);
			assert.deepEqual(completeDates, ["2026-08-01", "2026-08-03"]);
			assert.deepEqual((await store.listFileHeaders()).map(row => row.sourcePath), [paths[2]]);
			assert.equal((await store.getCoverage()).coveredFromDate, "2026-08-03");
		} finally { release(); fixture.unload(); }
	});
});

test("新 Daily 范围清单取样中到达的创建事件仍被索引", { timeout: 5000 }, async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const old = "A/2026-08-01.md", first = "B/2026-08-02.md", added = "B/2026-08-03.md";
	const fixture = await createCoordinatorFixture([old, first].map(path => ({ path, content: "- 09:00 memo\n", mtime: 1 })));
	const app: App = fixture.app;
	const getFiles = app.vault.getMarkdownFiles.bind(app.vault);
	t.mock.method(app.vault, "getMarkdownFiles", () => [...getFiles()]);
	const store = new InMemoryMemoCatalogStore();
	let folder = "A", blockedOnce = false;
	let entered!: () => void, release!: () => void;
	const waiting = new Promise<void>(resolve => { entered = resolve; });
	const blocked = new Promise<void>(resolve => { release = resolve; });
	const coordinator = new CatalogIndexCoordinator(app, new MemoCatalogService(store), new DiaryMemoParser(),
		async () => ({ folder, format: "YYYY-MM-DD" }), { sliceBudgetMs: 0, yieldControl: async () => {
			if (folder === "B" && !blockedOnce) { blockedOnce = true; entered(); await blocked; }
		} });
	coordinator.start(fixture.owner);
	try {
		await coordinator.initialize(); await coordinator.waitForIdle();
		folder = "B"; coordinator.invalidateDailyScope();
		const refresh = coordinator.refreshLocalCatalog();
		await waiting;
		fixture.setFile(added, "- 09:00 arriving memo\n", 2);
		fixture.emitVaultEvent("create", fixture.file(added));
		release(); await refresh;
		assert.deepEqual((await store.listFileHeaders()).map(row => row.sourcePath).sort(), [first, added]);
		assert.equal((await store.getCoverage()).coveredFileCount, 2);
	} finally { release(); fixture.unload(); }
});

test("索引准备分片期间修改、直接提交和卸载不会发布旧分区", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	for (const scenario of ["scan-modify", "scan-close", "commit-modify"] as const) await t.test(scenario, { timeout: 5000 }, async t => {
		const path = "Journal/2026-08-22.md", before = "## Memos\n- 09:00 before\n", after = "## Memos\n- 09:00 after\n";
		const fixture = await createCoordinatorFixture([{ path, content: before, mtime: 10 }]);
		const store = new InMemoryMemoCatalogStore(), service = new MemoCatalogService(store), parser = new DiaryMemoParser(async bytes => sha256(bytes));
		const prepare = service.replaceFile.bind(service), replace = store.replaceFilePartition.bind(store);
		let release = () => {}, started = () => {}, blockPreparation = scenario !== "commit-modify";
		const blocked = new Promise<void>(resolve => { release = resolve; });
		const preparing = new Promise<void>(resolve => { started = resolve; });
		const published: string[][] = [];
		t.mock.method(service, "replaceFile", async (...[input, runtime]: Parameters<typeof prepare>) => {
			if (!blockPreparation || runtime === undefined) return prepare(input, runtime);
			blockPreparation = false;
			return prepare(input, { ...runtime, maxOperationsPerSlice: 1, yieldControl: async () => {
				started(); await blocked; await runtime.yieldControl();
			} });
		});
		t.mock.method(store, "replaceFilePartition", async (partition: Parameters<typeof replace>[0]) => {
			published.push(partition.observations.map(item => item.content));
			return replace(partition);
		});
		const coordinator = new CatalogIndexCoordinator(fixture.app, service, parser,
			async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), { fullAuditIntervalMs: 10000, yieldControl: async () => undefined });
		try {
			coordinator.start(fixture.owner); await coordinator.initialize();
			let committed: Promise<void> | null = null;
			if (scenario === "commit-modify") {
				await coordinator.waitForIdle(); published.length = 0;
				fixture.setFile(path, before, 20); blockPreparation = true;
				committed = coordinator.replaceCommittedFile({ file: fixture.file(path)!, logicalDate: "2026-08-22", content: before,
					parsed: parser.parseRevision({ sourcePath: path, logicalDate: "2026-08-22", content: before, sourceRevision: "committed-before" }) });
			}
			await preparing;
			if (scenario === "scan-close") fixture.unload();
			else { fixture.setFile(path, after, 30); fixture.emitVaultEvent("modify", fixture.file(path)); }
			const rejection = committed === null ? null : assert.rejects(committed, /source changed during preparation/);
			release(); if (rejection !== null) await rejection;
			await coordinator.waitForIdle();
			assert.deepEqual(published, scenario === "scan-close" ? [] : [["after"]]);
			if (scenario !== "scan-close") assert.deepEqual((await store.query({ limit: 10 })).items.map(item => item.content), ["after"]);
		} finally { release(); fixture.unload(); }
	});
});

test("搜索旧缓存自动更新未编辑 Daily 的 token，内存和 IndexedDB 下次启动复用新缓存", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator, CATALOG_CHECKPOINT_META_KEY } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser, CATALOG_PARSER_VERSION } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService, buildCatalogPartition, buildCatalogSearchTokens } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { indexedDB, IDBKeyRange } = await import("fake-indexeddb");
	const { hashText } = await import("../src/utils/hash");
	const databaseName = `search-upgrade-${Date.now()}`;
	for (const store of [new InMemoryMemoCatalogStore(), new IndexedDbMemoCatalogStore(databaseName, { factory: indexedDB, keyRange: IDBKeyRange })]) {
		const oldVersions = [7, 8, 9];
		const files = [{ path: "Journal/2026-08-09.md", content: "- 09:00 中文ABC项目2026 **完成** [[Hidden|可读别名]] %%秘密注释%%\n- 09:01 `code\n  %%literal%%\n  end`\n- 09:02 left ![before %%hidden%% after](image.png) right\n", mtime: 10 }];
		for (let boot = 0; boot < oldVersions.length + 2; boot += 1) {
			const fixture = await createCoordinatorFixture(files);
			const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store),
				new DiaryMemoParser(async bytes => sha256(bytes)), async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
				{ now: () => 1000 + boot * 1000, fullAuditIntervalMs: 10_000 });
			try {
				coordinator.start(fixture.owner);
				await coordinator.initialize();
				await coordinator.waitForIdle();
				assert.equal(fixture.readCount(), boot === oldVersions.length + 1 ? 0 : 1, `boot ${boot}`);
				for (const text of ["中", "中文", "项目", "ABC", "可读别名"]) {
					assert.equal((await store.query({ text, limit: 1 })).items.length, 1, text);
					assert.equal((await store.count({ text })).count, 1, text);
				}
				assert.equal((await store.query({ text: "秘密注释", limit: 1 })).items.length, 0);
				assert.equal((await store.count({ text: "秘密注释" })).count, 0);
				assert.equal((await store.query({ text: "literal", limit: 1 })).items.length, 1);
				assert.equal((await store.count({ text: "literal" })).count, 1);
				assert.equal((await store.count({ text: "before after" })).count, 0);
			} finally { fixture.unload(); }
			if (boot < oldVersions.length) {
				const oldVersion = oldVersions[boot]!;
				await store.open();
				const batch = await store.getFileRevisionBatch(files[0].path);
				assert.ok(batch);
				const oldFingerprint = hashText(JSON.stringify({ folder: "Journal", format: "YYYY-MM-DD", parserVersion: oldVersion }));
				const oldPartition = buildCatalogPartition({ inventory: batch.file, sourceRevision: batch.file.sourceRevision,
					observations: batch.observations, parserVersion: oldVersion, settingsFingerprint: oldFingerprint, auditedAt: batch.file.auditedAt });
				oldPartition.observations[0].searchTokens = ["中文abc项目2026", "中文a", "文ab", "abc", "bc项", "c项目", "项目2", "目20", "202", "026"];
				if (oldVersion === 7) Reflect.deleteProperty(oldPartition.observations[0], "searchBody");
				else {
					oldPartition.observations[0].searchBody.push("秘密注释");
					oldPartition.observations[0].searchTokens.push("秘密注释", "秘密", "密注", "注释");
				}
				if (oldVersion === 9) {
					oldPartition.observations[1].searchBody = ["`code", "end`"];
					oldPartition.observations[2].searchBody = ["left before after right"];
					for (const item of oldPartition.observations.slice(1)) item.searchTokens = [...new Set(item.searchBody.flatMap(buildCatalogSearchTokens))];
				}
				await store.replaceFilePartition(oldPartition);
				const checkpoint = await store.getMeta<Record<string, unknown>>(CATALOG_CHECKPOINT_META_KEY);
				await store.setMeta(CATALOG_CHECKPOINT_META_KEY, { ...checkpoint, parserVersion: oldVersion, settingsFingerprint: oldFingerprint });
				assert.ok(CATALOG_PARSER_VERSION > oldVersion);
				store.close();
			}
		}
	}
	await new Promise<void>((resolve, reject) => {
		const request = indexedDB.deleteDatabase(databaseName);
		request.onsuccess = () => resolve();
		request.onerror = () => reject(request.error);
	});
});

test("历史关系锚点旧缓存自动刷新未编辑 Daily，重启后复用新分区", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator, CATALOG_CHECKPOINT_META_KEY } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser, CATALOG_PARSER_VERSION } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService, buildCatalogPartition } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { indexedDB, IDBKeyRange } = await import("fake-indexeddb");
	const { hashText } = await import("../src/utils/hash");
	const databaseName = `relation-anchor-upgrade-${Date.now()}`;
	const oldVersions = [15, 16];
	const files = [
		{ path: "Journal/2026-08-09.md", content: "- 10:00 first\n  last ^memo\n  - child ^child\n- 11:00 first\n\t\n\t^terminal\n- 10:50:45 title\n\t- last ^no1wu1\n", mtime: 10 },
		{ path: "Journal/2026-08-10.md", content: "- 12:00 summary [[2026-08-09#^memo]] [[2026-08-09#^terminal]] [[2026-08-09#^no1wu1]]\n", mtime: 10 },
	];
	try {
		for (const store of [new InMemoryMemoCatalogStore(), new IndexedDbMemoCatalogStore(databaseName, { factory: indexedDB, keyRange: IDBKeyRange })]) {
			for (let boot = 0; boot < oldVersions.length + 2; boot++) {
				const fixture = await createCoordinatorFixture(files);
				const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store),
					new DiaryMemoParser(async bytes => sha256(bytes)), async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
					{ now: () => 1000 + boot * 1000, fullAuditIntervalMs: 10_000 });
				try {
					coordinator.start(fixture.owner); await coordinator.initialize(); await coordinator.waitForIdle();
					assert.equal(fixture.readCount(), boot === oldVersions.length + 1 ? 0 : files.length, `boot ${boot}`);
					const target = await store.getFileRevisionBatch(files[0].path);
					assert.deepEqual(target!.file.relations!.nodes.map(node => node.blockId), ["memo", "terminal", "no1wu1"]);
					assert.equal(target!.file.relations!.anchors.memo, 1);
					assert.equal(target!.file.relations!.anchors.terminal, 1);
					assert.equal(target!.file.relations!.anchors.no1wu1, 1);
					assert.equal(target!.file.parserVersion, CATALOG_PARSER_VERSION);
					const source = await store.getFileRevisionBatch(files[1].path);
					assert.deepEqual(source!.file.relations!.nodes[0].targets.map(target => target.blockId), ["memo", "terminal", "no1wu1"]);
				} finally { fixture.unload(); }
				if (boot < oldVersions.length) {
					// 模拟旧 parser 的派生结果；原 Daily、mtime 和 sourceRevision 均不改变。
					await store.open();
					const oldVersion = oldVersions[boot]!;
					assert.ok(CATALOG_PARSER_VERSION > oldVersion);
					const oldFingerprint = hashText(JSON.stringify({ folder: "Journal", format: "YYYY-MM-DD", parserVersion: oldVersion }));
					for (const file of files) {
						const batch = (await store.getFileRevisionBatch(file.path))!;
						await store.replaceFilePartition(buildCatalogPartition({ inventory: batch.file, sourceRevision: batch.file.sourceRevision,
							observations: batch.observations.map(item => ({ ...item, relationBlockId: null })), blockAnchors: {},
							parserVersion: oldVersion, settingsFingerprint: oldFingerprint, auditedAt: batch.file.auditedAt }));
					}
					const checkpoint = await store.getMeta<Record<string, unknown>>(CATALOG_CHECKPOINT_META_KEY);
					await store.setMeta(CATALOG_CHECKPOINT_META_KEY, { ...checkpoint, parserVersion: oldVersion, settingsFingerprint: oldFingerprint });
					store.close();
				}
			}
		}
	} finally {
		await new Promise<void>((resolve, reject) => {
			const request = indexedDB.deleteDatabase(databaseName);
			request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
		});
	}
});

test("当前 schema 的旧 parser 和 checkpoint 不跳过坏精确聚合，重启恢复 warm start", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator, CATALOG_CHECKPOINT_META_KEY } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser, CATALOG_PARSER_VERSION } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService, buildCatalogPartition } = await import("../src/services/MemoCatalogService");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { indexedDB, IDBKeyRange } = await import("fake-indexeddb");
	const { hashText } = await import("../src/utils/hash");
	const name = `exact-parser-upgrade-${Date.now()}`;
	const files = [{ path: "Journal/2026-08-09.md", content: "- 09:00 same #Constructor #__PROTO__\n- 09:00 same #Constructor #__PROTO__\n", mtime: 10 }];
	try {
		for (let boot = 0; boot < 4; boot++) {
			const store = new IndexedDbMemoCatalogStore(name, { factory: indexedDB, keyRange: IDBKeyRange });
			const fixture = await createCoordinatorFixture(files), catalog = new MemoCatalogService(store);
			if (boot === 1) fixture.failRead(files[0].path);
			const coordinator = new CatalogIndexCoordinator(fixture.app, catalog, new DiaryMemoParser(async bytes => sha256(bytes)),
				async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), { now: () => 1000 + boot * 1000, fullAuditIntervalMs: 10_000 });
			try {
				coordinator.start(fixture.owner); await coordinator.initialize(); await coordinator.waitForIdle();
				if (boot === 1) {
					assert.notEqual((await store.getCoverage()).kind, "complete");
					const reader = new CatalogReadService({ catalog });
					try {
						await assert.rejects(reader.buildRecordStats(async () => {}, () => true));
					} finally { reader.relations.dispose(); }
					continue;
				}
				assert.equal(fixture.readCount(), boot === 3 ? 0 : 1, `boot ${boot}`);
				const [aggregate] = await store.listDailyAggregates();
				assert.equal(aggregate.tagMemoCounts.constructor, 2);
				assert.equal(aggregate.tagMemoCounts.__proto__, 2);
				assert.equal(aggregate.tagDisplayNames.constructor, "Constructor");
				assert.equal(aggregate.tagDisplayNames.__proto__, "__PROTO__");
				assert.equal((await store.getFile(files[0].path))!.parserVersion, CATALOG_PARSER_VERSION);
			} finally { fixture.unload(); store.close(); }
			if (boot === 0) {
				await store.open();
				const batch = (await store.getFileRevisionBatch(files[0].path))!;
				const oldVersion = 17;
				assert.ok(CATALOG_PARSER_VERSION > oldVersion);
				const oldFingerprint = hashText(JSON.stringify({ folder: "Journal", format: "YYYY-MM-DD", parserVersion: oldVersion }));
				const old = buildCatalogPartition({ inventory: batch.file, sourceRevision: batch.file.sourceRevision,
					observations: batch.observations, parserVersion: oldVersion, settingsFingerprint: oldFingerprint, auditedAt: batch.file.auditedAt });
				// 同 schema、同源 revision 和 mtime/size，只模拟旧代码的坏派生值。
				old.aggregate.tagMemoCounts = JSON.parse('{"constructor":"function Object() { [native code] }11"}');
				old.aggregate.tagDisplayNames = {};
				await store.replaceFilePartition(old);
				const checkpoint = await store.getMeta<Record<string, unknown>>(CATALOG_CHECKPOINT_META_KEY);
				await store.setMeta(CATALOG_CHECKPOINT_META_KEY, { ...checkpoint, parserVersion: oldVersion, settingsFingerprint: oldFingerprint });
				assert.equal((await store.getFile(files[0].path))!.sourceRevision, batch.file.sourceRevision);
				assert.equal((await store.listDailyAggregates())[0].tagMemoCounts.__proto__, Object.prototype);
			}
			store.close();
		}
	} finally {
		await new Promise<void>((resolve, reject) => { const request = indexedDB.deleteDatabase(name); request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
	}
});

test("标签统计旧数据库升级后重建未编辑 Daily，重开后 warm start 复用新聚合", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { indexedDB, IDBKeyRange } = await import("fake-indexeddb");
	const name = `stats-upgrade-${Date.now()}`;
	const files = [{ path: "Journal/2026-08-09.md", content: "- 09:00 same #Project/Alpha #Project/Beta\n- 09:00 same #project/alpha\n", mtime: 10 }];
	try {
		for (let boot = 0; boot < 3; boot++) {
			const store = new IndexedDbMemoCatalogStore(name, { factory: indexedDB, keyRange: IDBKeyRange, ...(boot === 0 ? { version: 4 } : {}) });
			const fixture = await createCoordinatorFixture(files), catalog = new MemoCatalogService(store);
			const coordinator = new CatalogIndexCoordinator(fixture.app, catalog, new DiaryMemoParser(async bytes => sha256(bytes)),
				async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), { now: () => 1000 + boot * 1000, fullAuditIntervalMs: 10_000 });
			const reader = new CatalogReadService({ catalog });
			try {
				coordinator.start(fixture.owner); await coordinator.initialize(); await coordinator.waitForIdle();
				assert.equal(fixture.readCount(), boot === 2 ? 0 : 1, `boot ${boot}`);
				const prepared = await reader.buildRecordStats(async () => {}, () => true);
				assert.equal(prepared?.daily.get("2026-08-09")?.tagMemoCounts.get("project/alpha"), 2);
				assert.equal(prepared?.tagDisplayNames.get("project"), undefined);
				assert.deepEqual((await store.listDailyAggregates())[0]!.tagMemoCounts, { "project/alpha": 2, "project/beta": 1 });
			} finally { reader.relations.dispose(); fixture.unload(); store.close(); }
			if (boot === 0) {
				// 保留真实旧 checkpoint 与文件 revision，只移除旧版本没有的聚合字段。
				await new Promise<void>((resolve, reject) => {
					const request = indexedDB.open(name, 4);
					request.onerror = () => reject(request.error);
					request.onsuccess = () => {
						const database = request.result, transaction = database.transaction("aggregates", "readwrite");
						const cursor = transaction.objectStore("aggregates").openCursor();
						cursor.onsuccess = () => {
							if (!cursor.result) return;
							const aggregate = cursor.result.value; delete aggregate.tagSubtreeMemoCounts;
							cursor.result.update(aggregate); cursor.result.continue();
						};
						transaction.oncomplete = () => { database.close(); resolve(); };
						transaction.onabort = () => { database.close(); reject(transaction.error); };
					};
				});
			}
		}
	} finally {
		await new Promise<void>((resolve, reject) => { const request = indexedDB.deleteDatabase(name);
			request.onsuccess = () => resolve(); request.onerror = () => reject(request.error); });
	}
});

test("Catalog 扫描 off switch 不注册事件、不读取 Daily", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const fixture = await createCoordinatorFixture([]);
	const store = new InMemoryMemoCatalogStore();
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ enabled: false },
	);
	coordinator.start(fixture.owner);
	await coordinator.initialize();

	assert.equal(fixture.registeredVaultEvents.length, 0);
	assert.equal(fixture.readCount(), 0);
	assert.deepEqual(await store.listFiles(), []);
});

test("本机 fallback 扫描完成后内容就绪但共享配置范围仍不完整", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const fixture = await createCoordinatorFixture([
		{ path: "Journal/2026-08-22.md", content: "## Memos\n- 09:00 fallback memo", mtime: 10 },
	]);
	const store = new InMemoryMemoCatalogStore();
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ fullAuditIntervalMs: 0, isConfigurationComplete: () => false },
	);
	coordinator.start(fixture.owner);
	await coordinator.initialize();
	await coordinator.waitForIdle();

	const page = await store.query({ limit: 50 });
	assert.deepEqual(page.items.map((item) => item.content), ["fallback memo"]);
	assert.equal(page.coverage.kind, "complete");
	assert.equal(page.coverage.configurationComplete, false);
	assert.equal(page.coverage.pendingFileCount, 0);
	fixture.unload();
});

test("fresh empty Vault 在共享配置缺失时也把 0/0 Daily 视为 complete", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const fixture = await createCoordinatorFixture([]);
	const store = new InMemoryMemoCatalogStore();
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ isConfigurationComplete: () => false },
	);
	coordinator.start(fixture.owner);
	await coordinator.initialize();
	await coordinator.waitForIdle();

	assert.deepEqual((await store.query({ limit: 50 })).coverage, {
		kind: "complete",
		configurationComplete: false,
		coveredFromDate: null,
		pendingFileCount: 0,
		coveredFileCount: 0,
		totalFileCount: 0,
	});
	assert.equal(fixture.readCount(), 0);
	fixture.unload();
});

test("Catalog 扫描识别 Daily 根区域及任意标题下的所有时间 memo", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const fixture = await createCoordinatorFixture([{
		path: "Journal/2026-08-27.md",
		content: "- 12:58 root\n### Ideas\n- 14:26 under ideas\n",
		mtime: 10,
	}]);
	const store = new InMemoryMemoCatalogStore();
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ now: () => 1_000, fullAuditIntervalMs: 10_000 },
	);
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		const page = await store.query({ limit: 10 });
		assert.deepEqual(page.items.map((item) => [item.time, item.section, item.content]), [
			["14:26", "### Ideas", "under ideas"],
			["12:58", null, "root"],
		]);
	} finally {
		fixture.unload();
	}
});

test("共享配置晚到只更新 coverage，不重读历史 Daily", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const fixture = await createCoordinatorFixture([
		{ path: "Journal/2026-08-22.md", content: "## Memos\n- 09:00 one memo", mtime: 10 },
	]);
	const store = new InMemoryMemoCatalogStore();
	let configurationComplete = false;
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ fullAuditIntervalMs: 10_000, now: () => 1_000, isConfigurationComplete: () => configurationComplete },
	);
	coordinator.start(fixture.owner);
	await coordinator.initialize();
	await coordinator.waitForIdle();
	assert.deepEqual(
		((await store.query({ limit: 50 })).coverage),
		{
			kind: "complete",
			configurationComplete: false,
			coveredFromDate: "2026-08-22",
			pendingFileCount: 0,
			coveredFileCount: 1,
			totalFileCount: 1,
		},
	);
	assert.equal(fixture.readCount(), 1);

	configurationComplete = true;
	await coordinator.refreshLocalCatalog();
	const page = await store.query({ limit: 50 });
	assert.equal(page.coverage.kind, "complete");
	assert.equal(page.coverage.configurationComplete, true);
	assert.equal(page.items.length, 1);
	assert.equal(new Set(page.items.map((item) => item.observationKey)).size, 1);
	assert.equal(fixture.readCount(), 1);
	fixture.unload();
});

test("DAILY-RENAME / DAILY-MOVE / CATALOG-OFFLINE-CHANGES：启动 inventory diff 删除旧分区且不阻塞全历史读取", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const files = [
		{ path: "Journal/2026-08-08.md", content: "## Memos\n- 08:00 delete me", mtime: 10 },
		{ path: "Journal/2026-08-09.md", content: "## Memos\n- 09:00 rename me", mtime: 10 },
	];
	const first = await createCoordinatorFixture(files);
	const firstCoordinator = new CatalogIndexCoordinator(
		first.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ fullAuditIntervalMs: 0, now: () => new Date(2026, 7, 9).getTime() },
	);
	firstCoordinator.start(first.owner);
	await firstCoordinator.initialize();
	assert.equal(first.readCount(), 0, "initialize 只做 stat inventory，Daily 读取必须留在后台 timer");
	await firstCoordinator.waitForIdle();
	assert.equal((await store.query({ limit: 50 })).items.length, 2);
	first.unload();

	const second = await createCoordinatorFixture([
		{ path: "Journal/2026-08-10.md", content: "## Memos\n- 09:00 rename me", mtime: 10 },
	]);
	const secondCoordinator = new CatalogIndexCoordinator(
		second.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ fullAuditIntervalMs: 0, now: () => new Date(2026, 7, 10).getTime() },
	);
	secondCoordinator.start(second.owner);
	await secondCoordinator.initialize();
	await secondCoordinator.waitForIdle();
	const page = await store.query({ limit: 50 });
	assert.deepEqual(page.items.map((item) => item.sourcePath), ["Journal/2026-08-10.md"]);
	assert.deepEqual((await store.listFiles()).map((item) => item.sourcePath), ["Journal/2026-08-10.md"]);
	second.unload();
});

for (const contentChanged of [true, false]) test(contentChanged
	? "同 size、同 mtime 的离线修改不做启动全读，由到期后台 SHA 审计发现"
	: "启动修正 Catalog 文件头时，Daily 字节不变则不失效 Monthly", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const initialChangedPeriods: string[] = [];
	const first = await createCoordinatorFixture([
		{ path: "Journal/2026-08-09.md", content: "## Memos\n- 09:00 alpha", mtime: 10 },
	]);
	const firstCoordinator = new CatalogIndexCoordinator(
		first.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{
			now: () => 1_000,
			fullAuditIntervalMs: 1_000,
			onDailyPeriodsChanged: (periods) => { initialChangedPeriods.push(...periods); },
		},
	);
	firstCoordinator.start(first.owner);
	await firstCoordinator.initialize();
	await firstCoordinator.waitForIdle();
	assert.deepEqual(initialChangedPeriods, []);
	first.unload();

	const memo = contentChanged ? "bravo" : "alpha";
	const mtime = contentChanged ? 10 : 11;
	const second = await createCoordinatorFixture([
		{ path: "Journal/2026-08-09.md", content: `## Memos\n- 09:00 ${memo}`, mtime },
	]);
	const changedPeriods: string[] = [];
	const readablePeriods: string[] = [];
	const secondCoordinator = new CatalogIndexCoordinator(
		second.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{
			now: () => 2_001,
			fullAuditIntervalMs: 1_000,
			onDailyPeriodsChanged: (periods, change) => {
				(change === "source-readable" ? readablePeriods : changedPeriods).push(...periods);
			},
		},
	);
	secondCoordinator.start(second.owner);
	await secondCoordinator.initialize();
	assert.equal(second.readCount(), 0);
	await secondCoordinator.waitForIdle();
	assert.deepEqual((await store.query({ limit: 50 })).items.map((item) => item.content), [memo]);
	assert.equal((await store.listFiles())[0]?.mtime, mtime);
	assert.deepEqual(changedPeriods, contentChanged ? ["2026-08"] : []);
	assert.deepEqual(readablePeriods, contentChanged ? [] : ["2026-08"]);
	second.unload();
});

test("最后一个分区已补齐时，扫描进度写入失败也交付该批月份核验", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const path = "Journal/2026-08-09.md";
	const fixture = await createCoordinatorFixture([{ path, content: "## Memos\n- 09:00 recovered", mtime: 10 }]);
	const store = new InMemoryMemoCatalogStore();
	const notifications: Array<{ periods: readonly string[]; change: string }> = [];
	const coordinator = new CatalogIndexCoordinator(
		fixture.app, new MemoCatalogService(store), new DiaryMemoParser(async bytes => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), {
			checkpointBatchSize: 1,
			onDailyPeriodsChanged: (periods, change) => { notifications.push({ periods, change }); },
		},
	);
	coordinator.start(fixture.owner);
	try {
		await coordinator.initialize();
		await coordinator.waitForIdle();
		await store.deleteFilePartition(path);
		const saveScanProgress = store.saveScanProgress.bind(store);
		let failed = false;
		store.saveScanProgress = async (coverage, metadata, signal) => {
			if (coverage.pendingFileCount === 0) {
				failed = true;
				throw new Error("scan progress unavailable");
			}
			return saveScanProgress(coverage, metadata, signal);
		};
		await coordinator.refreshLocalCatalog();
		assert.equal(failed, true);
		assert.ok(await store.getFile(path));
		assert.deepEqual(notifications, [{ periods: ["2026-08"], change: "verify-sources" }]);
	} finally { fixture.unload(); }
});

test("warm start 在审计未到期时不读取未变化 Daily 正文", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const files = [
		{ path: "Journal/2026-08-09.md", content: "## Memos\n- 09:00 unchanged", mtime: 10 },
	];
	const first = await createCoordinatorFixture(files);
	const firstCoordinator = new CatalogIndexCoordinator(
		first.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ now: () => 1_000, fullAuditIntervalMs: 10_000 },
	);
	firstCoordinator.start(first.owner);
	await firstCoordinator.initialize();
	await firstCoordinator.waitForIdle();
	assert.equal(first.readCount(), 1);
	first.unload();

	const second = await createCoordinatorFixture(files);
	const secondCoordinator = new CatalogIndexCoordinator(
		second.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ now: () => 2_000, fullAuditIntervalMs: 10_000 },
	);
	secondCoordinator.start(second.owner);
	await secondCoordinator.initialize();
	await secondCoordinator.waitForIdle();

	assert.equal(second.readCount(), 0);
	assert.equal((await store.query({ limit: 50 })).items[0]?.content, "unchanged");
	second.unload();
});

test("Vault 事件只处理受影响的 Daily，Monthly 与其他 Markdown 不触发 inventory 重算", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const fixture = await createCoordinatorFixture([
		{ path: "Journal/2026-08-09.md", content: "## Memos\n- 09:00 before", mtime: 10 },
		{ path: "Memos/2026-08.md", content: "# Monthly", mtime: 10 },
		{ path: "Notes/other.md", content: "plain note", mtime: 10 },
	]);
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ now: () => 1_000, fullAuditIntervalMs: 10_000 },
	);
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		assert.equal(fixture.inventoryCount(), 1);
		assert.equal(fixture.readCount(), 1);

		fixture.emitVaultEvent("modify", fixture.file("Memos/2026-08.md"));
		fixture.emitVaultEvent("modify", fixture.file("Notes/other.md"));
		await waitTimer(20);
		assert.equal(fixture.inventoryCount(), 1);
		assert.equal(fixture.readCount(), 1);

		fixture.setFile("Journal/2026-08-09.md", "## Memos\n- 09:00 after", 20);
		fixture.emitVaultEvent("modify", fixture.file("Journal/2026-08-09.md"));
		await waitUntil(async () => (await store.query({ limit: 10 })).items[0]?.content === "after");
		assert.equal(fixture.inventoryCount(), 1);
		assert.equal(fixture.readCount(), 2);

		const deletedFile = fixture.file("Journal/2026-08-09.md");
		fixture.removeFile("Journal/2026-08-09.md");
		fixture.emitVaultEvent("delete", deletedFile);
		await waitUntil(async () => (await store.listFiles()).length === 0);
		assert.equal(fixture.inventoryCount(), 1);

		fixture.setFile("Journal/2026-08-10.md", "## Memos\n- 10:00 moving", 30);
		fixture.emitVaultEvent("create", fixture.file("Journal/2026-08-10.md"));
		await waitUntil(async () => (await store.listFiles()).some((file) => file.sourcePath.endsWith("2026-08-10.md")));
		fixture.renameFile("Journal/2026-08-10.md", "Journal/2026-08-11.md", 40);
		fixture.emitVaultEvent(
			"rename",
			fixture.file("Journal/2026-08-11.md"),
			"Journal/2026-08-10.md",
		);
		await waitUntil(async () => {
			const paths = (await store.listFiles()).map((file) => file.sourcePath);
			return paths.length === 1 && paths[0] === "Journal/2026-08-11.md";
		});
		assert.equal(fixture.inventoryCount(), 1);
	} finally {
		fixture.unload();
	}
});

test("Markdown 改名为非 Markdown 时先清理旧 Daily Catalog partition", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const sourcePath = "Journal/2026-08-09.md";
	const fixture = await createCoordinatorFixture([
		{ path: sourcePath, content: "## Memos\n- 09:00 before", mtime: 10 },
	]);
	const store = new InMemoryMemoCatalogStore();
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ fullAuditIntervalMs: 10_000 },
	);
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();

		fixture.renameFile(sourcePath, "Journal/2026-08-09.txt", 20);
		fixture.emitVaultEvent("rename", fixture.file("Journal/2026-08-09.txt"), sourcePath);

		await waitUntil(async () => (await store.listFiles()).length === 0);
	} finally {
		fixture.unload();
	}
});

test("文件夹改名清理全部旧 Daily，并在移回 Daily 范围后加入全部新路径", async () => {
	await ensureObsidianStub();
	const { TFolder } = await import("obsidian");
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const fixture = await createCoordinatorFixture([
		{ path: "Journal/2026-08-09.md", content: "- 09:00 first", mtime: 10 },
		{ path: "Journal/2026-08-10.md", content: "- 10:00 second", mtime: 10 },
	]);
	const store = new InMemoryMemoCatalogStore();
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ fullAuditIntervalMs: 10_000 },
	);
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();

		fixture.renameFile("Journal/2026-08-09.md", "Archive/2026-08-09.md", 20);
		fixture.renameFile("Journal/2026-08-10.md", "Archive/2026-08-10.md", 20);
		const archiveFirst = fixture.file("Archive/2026-08-09.md");
		const archiveSecond = fixture.file("Archive/2026-08-10.md");
		assert.ok(archiveFirst !== null && archiveSecond !== null);
		const folder = Object.assign(new TFolder(), {
			path: "Archive",
			children: [archiveFirst, archiveSecond],
		});
		fixture.emitVaultEvent("rename", folder, "Journal");
		await waitUntil(async () => (await store.listFiles()).length === 0);

		fixture.renameFile("Archive/2026-08-09.md", "Journal/2026-08-09.md", 30);
		fixture.renameFile("Archive/2026-08-10.md", "Journal/2026-08-10.md", 30);
		const journalFirst = fixture.file("Journal/2026-08-09.md");
		const journalSecond = fixture.file("Journal/2026-08-10.md");
		assert.ok(journalFirst !== null && journalSecond !== null);
		folder.path = "Journal";
		folder.children = [journalFirst, journalSecond];
		fixture.emitVaultEvent("rename", folder, "Archive");
		await waitUntil(async () => {
			const paths = (await store.listFiles()).map((file) => file.sourcePath).sort();
			return paths.join(",") === "Journal/2026-08-09.md,Journal/2026-08-10.md";
		});
	} finally {
		fixture.unload();
	}
});

test("删除文件夹时清理其下全部 Daily Catalog partition", async () => {
	await ensureObsidianStub();
	const { TFolder } = await import("obsidian");
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const fixture = await createCoordinatorFixture([
		{ path: "Journal/2026-08-09.md", content: "- 09:00 first", mtime: 10 },
		{ path: "Journal/2026-08-10.md", content: "- 10:00 second", mtime: 10 },
	]);
	const store = new InMemoryMemoCatalogStore();
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ fullAuditIntervalMs: 10_000 },
	);
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		const first = fixture.file("Journal/2026-08-09.md");
		const second = fixture.file("Journal/2026-08-10.md");
		assert.ok(first !== null && second !== null);
		const children = [first, second];
		const folder = Object.assign(new TFolder(), { path: "Journal", children });

		fixture.removeFile("Journal/2026-08-09.md");
		fixture.removeFile("Journal/2026-08-10.md");
		fixture.emitVaultEvent("delete", folder);

		await waitUntil(async () => (await store.listFiles()).length === 0);
	} finally {
		fixture.unload();
	}
});

test("MOBILE-BACKGROUND-RESUME：隐藏时保存 checkpoint，重启只续跑 pending paths", async () => {
	await ensureObsidianStub();
	const {
		CatalogIndexCoordinator,
		CATALOG_CHECKPOINT_META_KEY,
	} = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const files = [1, 2, 3].map((day) => ({
		path: `Journal/2026-08-0${day}.md`,
		content: `## Memos\n- 09:00 day ${day}`,
		mtime: 10,
	}));
	const first = await createCoordinatorFixture(files, true);
	const firstCoordinator = new CatalogIndexCoordinator(
		first.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ fullAuditIntervalMs: 0, now: () => new Date(2026, 7, 9).getTime() },
	);
	firstCoordinator.start(first.owner);
	await firstCoordinator.initialize();
	await waitUntil(async () => {
		const checkpoint = await store.getMeta<{ pendingPaths: string[] }>(CATALOG_CHECKPOINT_META_KEY);
		return checkpoint?.pendingPaths.length === 2;
	});
	const firstPage = await store.query({ limit: 50 });
	assert.deepEqual(firstPage.items.map((item) => item.content), ["day 3"], "启动必须优先 hydrate 最近 Daily");
	assert.equal(firstPage.coverage.kind, "rebuilding");
	first.unload();

	const second = await createCoordinatorFixture(files);
	const secondCoordinator = new CatalogIndexCoordinator(
		second.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ fullAuditIntervalMs: 0, now: () => new Date(2026, 7, 9).getTime() },
	);
	secondCoordinator.start(second.owner);
	await secondCoordinator.initialize();
	await secondCoordinator.waitForIdle();
	assert.equal(second.readCount(), 2);
	const completedPage = await store.query({ limit: 50 });
	assert.equal(completedPage.items.length, 3);
	assert.equal(completedPage.coverage.kind, "complete");
	assert.equal(await store.getMeta(CATALOG_CHECKPOINT_META_KEY), null);
	second.unload();
});

test("Catalog 持久层不可用时从 Daily 渐进扫描并展示全部 observation", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { FallbackMemoCatalogStore, InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	class FailingPrimaryStore extends InMemoryMemoCatalogStore {
		override async open(): Promise<void> {
			throw new Error("indexeddb unavailable");
		}
	}
	const fixture = await createCoordinatorFixture([
		{ path: "Journal/2026-08-20.md", content: "## Memos\n- 09:00 first observation\n", mtime: 10 },
		{ path: "Journal/2026-08-21.md", content: "## Memos\n- 10:00 second observation\n", mtime: 11 },
	]);
	const dailyBefore = fixture.snapshot();
	const store = new FallbackMemoCatalogStore(new FailingPrimaryStore(), new InMemoryMemoCatalogStore());
	const catalog = new MemoCatalogService(store);
	await catalog.open();
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		catalog,
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ fullAuditIntervalMs: 0, now: () => new Date(2026, 7, 21).getTime() },
	);
	const readService = new CatalogReadService({
		catalog,
	});
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		const page = await readService.query({ limit: 50 });

		assert.equal(store.isUsingFallback, true);
		assert.deepEqual(page.items.map((item) => item.content), ["second observation", "first observation"]);
		assert.equal(page.status.catalog, "degraded");
		assert.equal(page.capabilities.stats, "partial");
		assert.deepEqual(fixture.snapshot(), dailyBefore);
	} finally {
		fixture.unload();
	}
});

test("P0 第 3 步 Daily commit 后直接替换当前 Catalog partition", async () => {
	await ensureObsidianStub();
	const { TFile } = await import("obsidian");
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const sourcePath = "Journal/2026-08-22.md";
	const fixture = await createCoordinatorFixture([
		{ path: sourcePath, content: "## Memos\n- 09:00 before\n", mtime: 10 },
	]);
	const store = new InMemoryMemoCatalogStore();
	const parser = new DiaryMemoParser(async (bytes) => sha256(bytes));
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		parser,
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{
			now: () => 20,
		},
	);
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		const content = "## Memos\n- 09:00 before\n- 09:00 inserted\n";
		const parsed = await parser.parse({
			sourcePath,
			logicalDate: "2026-08-22",
			bytes: Buffer.from(content, "utf8"),
		});
		const file = (fixture.app as unknown as App).vault.getAbstractFileByPath(sourcePath);
		assert.ok(file instanceof TFile);

		await coordinator.replaceCommittedFile({
			file,
			logicalDate: "2026-08-22",
			content,
			parsed,
			insertedObservation: parsed.observations[1]!,
		});

		assert.deepEqual((await store.query({ limit: 10 })).items.map((item) => item.content), ["inserted", "before"]);
		assert.equal(fixture.snapshot()[sourcePath], "## Memos\n- 09:00 before\n");
	} finally {
		fixture.unload();
	}
});

test("解析中的旧扫描结果不能覆盖同路径刚完成的 Daily 直接提交", async () => {
	await ensureObsidianStub();
	const { TFile } = await import("obsidian");
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const sourcePath = "Journal/2026-08-22.md";
	const beforeContent = "## Memos\n- 09:00 before\n";
	const afterContent = "## Memos\n- 09:00 after\n";
	const fixture = await createCoordinatorFixture([
		{ path: sourcePath, content: beforeContent, mtime: 10 },
	]);
	let startFirstDigest = (): void => undefined;
	const firstDigestStarted = new Promise<void>((resolve) => { startFirstDigest = resolve; });
	let releaseFirstDigest = (): void => undefined;
	const firstDigestBlocked = new Promise<void>((resolve) => { releaseFirstDigest = resolve; });
	let digestCount = 0;
	const parser = new DiaryMemoParser(async (bytes) => {
		digestCount += 1;
		if (digestCount === 1) {
			startFirstDigest();
			await firstDigestBlocked;
		}
		return sha256(bytes);
	});
	const store = new InMemoryMemoCatalogStore();
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		parser,
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{
			fullAuditIntervalMs: 10_000,
		},
	);
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await firstDigestStarted;

		fixture.setFile(sourcePath, afterContent, 20);
		const file = fixture.file(sourcePath);
		assert.ok(file instanceof TFile);
		const parsed = parser.parseRevision({
			sourcePath,
			logicalDate: "2026-08-22",
			content: afterContent,
			sourceRevision: await sha256(Buffer.from(afterContent, "utf8")),
		});
		const committed = coordinator.replaceCommittedFile({
			file,
			logicalDate: "2026-08-22",
			content: afterContent,
			parsed,
		});
		releaseFirstDigest();
		await committed;
		await coordinator.waitForIdle();

		assert.deepEqual((await store.query({ limit: 10 })).items.map((item) => item.content), ["after"]);
	} finally {
		releaseFirstDigest();
		fixture.unload();
	}
});

test("普通刷新加入当前扫描且进度持续上报，不清空本机 Catalog", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	let clearCount = 0;
	const originalClear = store.clear.bind(store);
	store.clear = async () => {
		clearCount += 1;
		await originalClear();
	};
	const progress: Array<{ coveredFileCount: number; totalFileCount: number }> = [];
	const fixture = await createCoordinatorFixture([
		{ path: "Journal/2026-08-10.md", content: "## Memos\n- 09:00 progress", mtime: 10 },
	]);
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{
			fullAuditIntervalMs: 0,
			now: () => new Date(2026, 7, 10).getTime(),
			onProgress: (coverage) => { progress.push(coverage); },
		},
	);
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		await coordinator.refreshLocalCatalog();

		assert.equal(clearCount, 0);
		assert.ok(progress.some((item) => item.coveredFileCount === 0 && item.totalFileCount === 1));
		assert.ok(progress.some((item) => item.coveredFileCount === 1 && item.totalFileCount === 1));
	} finally {
		fixture.unload();
	}
});

test("手动刷新按文件 revision 返回真实 added、updated、deleted 和 failed delta", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const fixture = await createCoordinatorFixture([
		{ path: "Journal/2026-08-20.md", content: "## Memos\n- 09:00 update me", mtime: 10 },
		{ path: "Journal/2026-08-21.md", content: "## Memos\n- 09:00 delete me", mtime: 10 },
	]);
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(new InMemoryMemoCatalogStore()),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ fullAuditIntervalMs: 60_000, now: () => new Date(2026, 7, 22).getTime() },
	);
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();

		const unchanged = await coordinator.refreshLocalCatalog();
		assert.deepEqual(unchanged, {
			scannedFiles: 0,
			created: 0,
			updated: 0,
			deleted: 0,
			skipped: 2,
			failed: 0,
			errors: [],
		});

		fixture.setFile("Journal/2026-08-20.md", "## Memos\n- 09:00 updated", 20);
		fixture.removeFile("Journal/2026-08-21.md");
		fixture.setFile("Journal/2026-08-22.md", "## Memos\n- 09:00 added", 20);
		const changed = await coordinator.refreshLocalCatalog();

		assert.equal(changed.created, 1);
		assert.equal(changed.updated, 1);
		assert.equal(changed.deleted, 1);
		assert.equal(changed.failed, 0);
		assert.equal(changed.scannedFiles, 2);
		assert.deepEqual(coordinator.getScanSnapshot(), { state: "idle", failedFileCount: 0 });

		fixture.setFile("Journal/2026-08-23.md", "## Memos\n- 09:00 unreadable", 30);
		fixture.failRead("Journal/2026-08-23.md");
		const failed = await coordinator.refreshLocalCatalog();
		assert.equal(failed.failed, 1);
		assert.equal(failed.errors.length, 1);
		assert.match(failed.errors[0] ?? "", /read failed/u);
		assert.deepEqual(coordinator.getScanSnapshot(), { state: "waiting-retry", failedFileCount: 1 });
	} finally {
		fixture.unload();
	}
});

test("插件 unload 会取消 active 扫描，且不再发起 Catalog 持久化", async () => {
	await ensureObsidianStub();
	const {
		CatalogIndexCoordinator,
		CATALOG_CHECKPOINT_META_KEY,
	} = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const fixture = await createCoordinatorFixture([
		{ path: "Journal/2026-08-22.md", content: "## Memos\n- 09:00 pending", mtime: 10 },
	]);
	const releaseRead = fixture.blockRead("Journal/2026-08-22.md");
	const store = new InMemoryMemoCatalogStore();
	let replacementCount = 0;
	let unloaded = false;
	let postUnloadPersistenceCount = 0;
	const replace = store.replaceFilePartitions.bind(store);
	store.replaceFilePartitions = async (partitions) => {
		if (unloaded) postUnloadPersistenceCount += 1;
		replacementCount += partitions.length;
		return replace(partitions);
	};
	const setCoverage = store.setCoverage.bind(store);
	store.setCoverage = async (coverage) => {
		if (unloaded) postUnloadPersistenceCount += 1;
		return setCoverage(coverage);
	};
	const setMeta = store.setMeta.bind(store);
	store.setMeta = async <T>(key: string, value: T) => {
		if (unloaded) postUnloadPersistenceCount += 1;
		return setMeta(key, value);
	};
	const saveScanProgress = store.saveScanProgress.bind(store);
	store.saveScanProgress = async (coverage, metadata) => {
		if (unloaded) postUnloadPersistenceCount += 1;
		return saveScanProgress(coverage, metadata);
	};
	const workQueue = new LowPriorityWorkQueue(() => ({
		setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay) as unknown as number,
		clearTimeout: (timer) => globalThis.clearTimeout(timer as unknown as NodeJS.Timeout),
	}));
	workQueue.start(fixture.owner);
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ workQueue },
	);
	coordinator.start(fixture.owner);
	await coordinator.initialize();
	await waitUntil(async () => fixture.readCount() === 1);

	unloaded = true;
	fixture.unload();
	releaseRead();
	await coordinator.waitForIdle();

	assert.equal(replacementCount, 0);
	assert.equal(postUnloadPersistenceCount, 0);
	assert.equal(fixture.timerCount(), 0);
	assert.deepEqual(
		(await store.getMeta<{ pendingPaths: string[] }>(CATALOG_CHECKPOINT_META_KEY))?.pendingPaths,
		["Journal/2026-08-22.md"],
	);
});

test("Catalog inventory reconcile 进入统一低优先级队列并按预算让出事件循环", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const fixture = await createCoordinatorFixture(Array.from({ length: 4 }, (_, index) => ({
		path: `Journal/2026-08-${String(index + 1).padStart(2, "0")}.md`,
		content: `- 09:00 memo ${index}\n`,
		mtime: index + 1,
	})));
	const priorities: number[] = [];
	let insideQueue = false;
	let yieldCount = 0;
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(new InMemoryMemoCatalogStore()),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => {
			assert.equal(insideQueue, true);
			return { folder: "Journal", format: "YYYY-MM-DD" };
		},
		{
			sliceBudgetMs: 0,
			yieldControl: async () => { yieldCount += 1; },
			workQueue: {
				signal: new AbortController().signal,
				run: async <T>(priority: number, action: () => Promise<T>): Promise<T> => {
					priorities.push(priority);
					insideQueue = true;
					try {
						return await action();
					} finally {
						insideQueue = false;
					}
				},
			},
		},
	);
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();

		assert.deepEqual(priorities, [20]);
		assert.ok(yieldCount >= 4);
	} finally {
		fixture.unload();
	}
});

test("101 个 Daily 在短 slice 下每个只解析一次，checkpoint 仍按批次持久化", async () => {
	await ensureObsidianStub();
	const {
		CatalogIndexCoordinator,
		CATALOG_CHECKPOINT_META_KEY,
	} = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const files = Array.from({ length: 101 }, (_, index) => {
		const year = 2020 + Math.floor(index / 336);
		const yearDay = index % 336;
		const month = Math.floor(yearDay / 28) + 1;
		const day = yearDay % 28 + 1;
		const logicalDate = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
		return {
			path: `Journal/${logicalDate}.md`,
			content: `## Memos\n- 09:00 ${index}`,
			mtime: 10,
		};
	});
	const fixture = await createCoordinatorFixture(files);
	const store = new InMemoryMemoCatalogStore();
	let checkpointWriteCount = 0;
	const saveScanProgress = store.saveScanProgress.bind(store);
	store.saveScanProgress = async (coverage, metadata) => {
		if (metadata.some((entry) => entry.key === CATALOG_CHECKPOINT_META_KEY)) checkpointWriteCount += 1;
		await saveScanProgress(coverage, metadata);
	};
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{
			now: () => 1_000,
			fullAuditIntervalMs: 10_000,
			sliceBudgetMs: 0,
			checkpointBatchSize: 25,
			checkpointIntervalMs: 60_000,
			yieldControl: async () => undefined,
		},
	);
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();

		assert.equal(fixture.readCount(), files.length);
		assert.ok(checkpointWriteCount <= 6, `checkpoint 写入次数过多：${checkpointWriteCount}`);
		assert.equal((await store.getCoverage()).kind, "complete");
	} finally {
		fixture.unload();
	}
});

test("Catalog rebuild 只重建本机缓存，保留 Vault 中的文件", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { MONTHLY_PROJECTION_CHECKPOINT_META_KEY } = await import("../src/services/MonthlyProjectionCoordinator");
	const fixture = await createCoordinatorFixture([
		{ path: "Journal/2026-08-10.md", content: "## Memos\n- 09:00 rebuild only\n", mtime: 10 },
		{ path: "Memos/2026-08.md", content: "monthly bytes\n", mtime: 10 },
		{ path: "Notes/sentinel.md", content: "user bytes\n", mtime: 10 },
	]);
	const store = new InMemoryMemoCatalogStore();
	const monthlyCheckpoint = {
		version: 1,
		pending: [{ period: "2026-08", reason: "catalog" }],
		updatedAt: 123,
	};
	await store.setMeta(MONTHLY_PROJECTION_CHECKPOINT_META_KEY, monthlyCheckpoint);
	await store.setMeta("catalog-derived-sentinel", { stale: true });
	const coordinator = new CatalogIndexCoordinator(
		fixture.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{
			fullAuditIntervalMs: 0,
			now: () => new Date(2026, 7, 10).getTime(),
			preserveMetaKeysOnRebuild: [
				MONTHLY_PROJECTION_CHECKPOINT_META_KEY,
			],
		},
	);
	const vaultBefore = fixture.snapshot();
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		await coordinator.rebuildLocalCatalog();

		const page = await store.query({ limit: 50 });
		assert.deepEqual(page.items.map((item) => item.content), ["rebuild only"]);
		assert.equal(page.coverage.kind, "complete");
		assert.deepEqual(fixture.snapshot(), vaultBefore);
		assert.deepEqual(await store.getMeta(MONTHLY_PROJECTION_CHECKPOINT_META_KEY), monthlyCheckpoint);
		assert.equal(await store.getMeta("catalog-derived-sentinel"), null);
	} finally {
		fixture.unload();
	}
});

test("Daily 先到 B，后到 Trash 和非 Daily 文件的事件不改变 observations", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const body = "## Memos\n- 09:00 independent duplicate #project\n- 09:00 independent duplicate #project\n";
	const fixture = await createCoordinatorFixture([{ path: "Journal/2026-08-22.md", content: body, mtime: 1 }]);
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const coordinator = new CatalogIndexCoordinator(fixture.app, catalog, new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }));
	const read = new CatalogReadService({ catalog, now: () => new Date(2026, 8, 8) });
	try {
		coordinator.start(fixture.owner); await coordinator.initialize(); await coordinator.waitForIdle();
		const before = await store.query({ limit: 10 });
		assert.equal((await read.query({ limit: 10, text: "duplicate", tags: ["project"] })).items.length, 2);
		assert.equal((await read.getRandomReunionItems(10)).length, 2);
		assert.equal(new Set(before.items.map((item) => item.observationKey)).size, 2);
		for (const auxiliary of ["Memos/knomo-trash.json", "Notes/metadata.json",
			"_knomo-system/indexes/memo-index-2026-08.json"]) {
			fixture.setFile(auxiliary, body, 2);
			const file = fixture.file(auxiliary)!;
			file.extension = "json";
			fixture.emitVaultEvent("create", file); fixture.emitVaultEvent("modify", file);
			fixture.emitVaultEvent("rename", file, `${auxiliary}.old`);
			fixture.emitVaultEvent("delete", file);
		}
		await waitTimer(25); await coordinator.waitForIdle();
		assert.deepEqual(await store.query({ limit: 10 }), before);
		assert.equal(fixture.readCount(), 1);
		assert.equal(fixture.snapshot()["Journal/2026-08-22.md"], body);
	} finally { fixture.unload(); }
});

async function createCoordinatorFixture(
	entries: Array<{ path: string; content: string; mtime: number }>,
	hideAfterFirstRead = false,
) {
	const { TFile } = await import("obsidian");
	const registeredVaultEvents: string[] = [];
	const vaultListeners = new Map<string, Array<(...args: unknown[]) => void>>();
	const cleanupCallbacks: Array<() => void> = [];
	const domListeners = new Map<string, (...args: unknown[]) => void>();
	const failedReads = new Set<string>();
	const readBlockers = new Map<string, { promise: Promise<void>; resolve: () => void }>();
	const timers = new Set<NodeJS.Timeout>();
	const doc = { visibilityState: "visible" };
	let reads = 0;
	let inventoryReads = 0;
	const files = entries.map((entry) => Object.assign(new TFile(), {
		path: entry.path,
		extension: "md",
		stat: { mtime: entry.mtime, size: Buffer.byteLength(entry.content) },
	}));
	const contentByPath = new Map(entries.map((entry) => [entry.path, Buffer.from(entry.content, "utf8")]));
	const app = {
		vault: {
			on: (name: string, callback: (...args: unknown[]) => void) => {
				registeredVaultEvents.push(name);
				const listeners = vaultListeners.get(name) ?? [];
				listeners.push(callback);
				vaultListeners.set(name, listeners);
				return {};
			},
			getMarkdownFiles: () => {
				inventoryReads += 1;
				return files;
			},
			getAbstractFileByPath: (path: string) => files.find((file) => file.path === path) ?? null,
			readBinary: async (file: { path: string }) => {
				reads += 1;
				if (hideAfterFirstRead && reads === 1) {
					doc.visibilityState = "hidden";
					domListeners.get("visibilitychange")?.();
				}
				await readBlockers.get(file.path)?.promise;
				if (failedReads.has(file.path)) throw new Error(`read failed: ${file.path}`);
				const bytes = contentByPath.get(file.path) ?? Buffer.alloc(0);
				return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
			},
			adapter: { getName: () => "test" },
			getName: () => "test-vault",
			configDir: ".obsidian",
		},
		workspace: {
			containerEl: {
				doc,
				win: {
					setTimeout: (callback: () => void, delay: number) => {
						let timer: NodeJS.Timeout;
						timer = globalThis.setTimeout(() => {
							timers.delete(timer);
							callback();
						}, delay);
						timers.add(timer);
						return timer as unknown as number;
					},
					clearTimeout: (timerId: number) => {
						const timer = timerId as unknown as NodeJS.Timeout;
						timers.delete(timer);
						globalThis.clearTimeout(timer);
					},
				},
			},
		},
	};
	const owner = {
		registerEvent: () => undefined,
		registerDomEvent: (_target: unknown, type: string, listener: (...args: unknown[]) => void) => {
			domListeners.set(type, listener);
		},
		register: (callback: () => void) => cleanupCallbacks.push(callback),
	};
	return {
		app: app as never,
		owner: owner as never,
		registeredVaultEvents,
		readCount: () => reads,
		inventoryCount: () => inventoryReads,
		timerCount: () => timers.size,
		file: (path: string) => files.find((file) => file.path === path) ?? null,
		emitVaultEvent: (name: string, ...args: unknown[]) => {
			for (const listener of vaultListeners.get(name) ?? []) listener(...args);
		},
		setFile: (path: string, content: string, mtime: number) => {
			let file = files.find((item) => item.path === path);
			if (file === undefined) {
				file = Object.assign(new TFile(), { path, extension: "md", stat: { mtime, size: 0 } });
				files.push(file);
			}
			file.stat = { ctime: mtime, mtime, size: Buffer.byteLength(content) };
			contentByPath.set(path, Buffer.from(content, "utf8"));
		},
		removeFile: (path: string) => {
			const index = files.findIndex((file) => file.path === path);
			if (index !== -1) files.splice(index, 1);
			contentByPath.delete(path);
		},
		renameFile: (oldPath: string, newPath: string, mtime: number) => {
			const file = files.find((item) => item.path === oldPath);
			if (file === undefined) throw new Error(`missing file: ${oldPath}`);
			const content = contentByPath.get(oldPath) ?? Buffer.alloc(0);
			file.path = newPath;
			file.name = newPath.split("/").pop() ?? "";
			const dotIndex = file.name.lastIndexOf(".");
			file.extension = dotIndex === -1 ? "" : file.name.slice(dotIndex + 1);
			file.basename = dotIndex === -1 ? file.name : file.name.slice(0, dotIndex);
			file.stat = { ctime: mtime, mtime, size: content.byteLength };
			contentByPath.delete(oldPath);
			contentByPath.set(newPath, content);
		},
		failRead: (path: string) => { failedReads.add(path); },
		blockRead: (path: string) => {
			let resolve = (): void => undefined;
			const promise = new Promise<void>((nextResolve) => { resolve = nextResolve; });
			readBlockers.set(path, { promise, resolve });
			return () => {
				readBlockers.delete(path);
				resolve();
			};
		},
		snapshot: () => Object.fromEntries(
			[...contentByPath.entries()].map(([path, content]) => [path, content.toString("utf8")]),
		),
		unload: () => cleanupCallbacks.splice(0).forEach((callback) => callback()),
	};
}

async function waitUntil(predicate: () => Promise<boolean>): Promise<void> {
	for (let attempt = 0; attempt < 400; attempt += 1) {
		if (await predicate()) {
			return;
		}
		await waitTimer(5);
	}
	throw new Error("Timed out waiting for Catalog background state.");
}

function sha256(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

test("移动端 Catalog 数据库名称使用实际自定义配置目录", async () => {
	await ensureObsidianStub();
	const { createCatalogDatabaseName } = await import("../src/services/CatalogIndexCoordinator");
	const makeApp = (configDir: string) => ({ vault: { configDir, adapter: { getName: () => "mobile" }, getName: () => "same-vault" } }) as unknown as import("obsidian").App;
	assert.equal(createCatalogDatabaseName(makeApp("custom-config")), createCatalogDatabaseName(makeApp("custom-config")));
	assert.notEqual(createCatalogDatabaseName(makeApp("custom-config")), createCatalogDatabaseName(makeApp(".obsidian")));
});

test("旧解析版本重建任务与前缀锚点，未编辑 Daily 的后续 warm start 不重解析", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const files = [
		{ path: "Journal/2026-08-09.md", content: "## Memos\n- 09:00 unchanged\n  - [x] task", mtime: 10 },
		{ path: "Journal/2026-08-10.md", content: "- 09:00 ^main\n  > quote\n- 10:00 intro\n  \n  - child ^child", mtime: 10 },
	];
	const first = await createCoordinatorFixture(files);
	const firstCoordinator = new CatalogIndexCoordinator(
		first.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ now: () => 1_000, fullAuditIntervalMs: 10_000 },
	);
	firstCoordinator.start(first.owner);
	try {
		await firstCoordinator.initialize();
		await firstCoordinator.waitForIdle();
		assert.equal(first.readCount(), files.length);
	} finally { first.unload(); }
	const { buildCatalogPartition } = await import("../src/services/MemoCatalogService");
	const { CATALOG_PARSER_VERSION } = await import("../src/services/DiaryMemoParser");
	for (const file of files) {
		const batch = await store.getFileRevisionBatch(file.path);
		assert.ok(batch);
		await store.replaceFilePartition(buildCatalogPartition({ inventory: batch.file, sourceRevision: batch.file.sourceRevision,
			observations: batch.observations.map(item => ({ ...item, tasks: [], existingBlockId: null, blockAnchor: undefined })),
			parserVersion: CATALOG_PARSER_VERSION - 1, settingsFingerprint: batch.file.settingsFingerprint, auditedAt: batch.file.auditedAt }));
	}

	const second = await createCoordinatorFixture(files);
	const secondCoordinator = new CatalogIndexCoordinator(
		second.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ now: () => 2_000, fullAuditIntervalMs: 10_000 },
	);
	secondCoordinator.start(second.owner);
	try {
		await secondCoordinator.initialize();
		await secondCoordinator.waitForIdle();
		assert.equal(second.readCount(), files.length);
		assert.equal((await store.query({ hasTask: true, limit: 50 })).items.length, 1);
		assert.equal((await store.getFileRevisionBatch(files[0].path))!.observations[0].content, "unchanged\n- [x] task");
		assert.deepEqual((await store.getFileRevisionBatch(files[1].path))!.observations.map(item => [item.content, item.existingBlockId, item.blockAnchor?.kind]),
			[["> quote", "main", "header"], ["intro\n\n- child ^child", "child", "body"]]);
	} finally { second.unload(); }
	const third = await createCoordinatorFixture(files);
	const thirdCoordinator = new CatalogIndexCoordinator(third.app, new MemoCatalogService(store), new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), { now: () => 3_000, fullAuditIntervalMs: 10_000 });
	thirdCoordinator.start(third.owner);
	try {
		await thirdCoordinator.initialize();
		await thirdCoordinator.waitForIdle();
		assert.equal(third.readCount(), 0);
	} finally { third.unload(); }
});
