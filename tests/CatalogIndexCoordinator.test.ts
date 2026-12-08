import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as waitTimer } from "node:timers/promises";
import test from "node:test";
import type { App } from "obsidian";
import type { CatalogCoverage } from "../src/types/catalog";
import type { CatalogScanSnapshot } from "../src/types/catalogView";
import { LowPriorityWorkQueue } from "../src/services/LowPriorityWorkQueue";

import { createDeferred } from "./helpers/deferred";
import { ensureObsidianStub, useRealObsidianMoment } from "./helpers/obsidianStub";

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
			fixture.setFile(paths[1]!, "- 09:00 next 1\n", 1);
			fixture.emitVaultEvent("modify", fixture.file(paths[1]!));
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

test("审计期间切走又切回 Daily 范围，补验已入队的同文件头修改后才报告完整", async () => {
	await ensureObsidianStub();
	const { CATALOG_CHECKPOINT_META_KEY, CATALOG_LAST_FULL_AUDIT_META_KEY, CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const paths = Array.from({ length: 26 }, (_, index) => `Journal/2026-08-${String(index + 1).padStart(2, "0")}.md`);
	const fixture = await createCoordinatorFixture(paths.map(path => ({ path, content: "- 09:00 alpha\n", mtime: 10 })));
	const store = new InMemoryMemoCatalogStore();
	const firstEdit = paths.at(-2)!;
	const secondEdit = paths.at(-1)!;
	const readEdits = async () => (await Promise.all([firstEdit, secondEdit].map(path => store.getFileRevisionBatch(path))))
		.map(batch => batch?.observations[0]?.content);
	const complete: Array<Promise<Array<string | undefined>>> = [];
	let folder = "Journal";
	const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store), new DiaryMemoParser(),
		async () => ({ folder, format: "YYYY-MM-DD" }), {
			checkpointBatchSize: 25,
			fullAuditIntervalMs: 1_000,
			now: () => 10_000,
			onProgress: coverage => { if (coverage.kind === "complete") complete.push(readEdits()); },
		});
	coordinator.start(fixture.owner);
	let release = () => {};
	try {
		await coordinator.initialize();
		await coordinator.waitForIdle();
		complete.length = 0;
		const reads = fixture.readCount();
		release = fixture.blockRead(paths[0]!);
		await store.setMeta(CATALOG_LAST_FULL_AUDIT_META_KEY, 0);
		const audit = coordinator.refreshLocalCatalog();
		await waitUntil(async () => fixture.readCount() === reads + 26);
		const checkpoint = await store.getMeta<{ pendingPaths: string[] }>(CATALOG_CHECKPOINT_META_KEY);
		assert.deepEqual(checkpoint?.pendingPaths, [paths[0]]);

		fixture.setFile(firstEdit, "- 09:00 bravo\n", 10);
		fixture.emitVaultEvent("modify", fixture.file(firstEdit));
		fixture.setFile(secondEdit, "- 09:00 delta\n", 10);
		fixture.emitVaultEvent("modify", fixture.file(secondEdit));
		folder = "Other";
		coordinator.invalidateDailyScope();
		folder = "Journal";
		coordinator.invalidateDailyScope();
		const recovery = coordinator.refreshLocalCatalog();
		release();
		await Promise.all([audit, recovery]);
		assert.deepEqual(await readEdits(), ["bravo", "delta"]);
		assert.equal(fixture.readCount() - reads, 29, "只补读中断路径和两条已知修改");
		assert.equal((await store.getCoverage()).kind, "complete");
		assert.deepEqual(await Promise.all(complete), [["bravo", "delta"]]);
	} finally { release(); fixture.unload(); }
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

test("version 20 reference cache is rebuilt from an unchanged Daily", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator, CATALOG_CHECKPOINT_META_KEY, CATALOG_LAST_FULL_AUDIT_META_KEY } = await import("../src/services/CatalogIndexCoordinator");
	const { buildDailyInventoryScopeKey } = await import("../src/services/DailyInventoryIndex");
	const { DiaryMemoParser, CATALOG_PARSER_VERSION } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService, buildCatalogPartition } = await import("../src/services/MemoCatalogService");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { IDBFactory, IDBKeyRange } = await import("fake-indexeddb");
	const { hashText } = await import("../src/utils/hash");
	const logicalDate = "2026-08-09", sourcePath = `Journal/${logicalDate}.md`;
	const content = "- 09:00     ```js\n      ```ts\n  \n  [[Real#^id]]\n";
	const fixture = await createCoordinatorFixture([{ path: sourcePath, content, mtime: 10 }]);
	const { mtime, size } = fixture.file(sourcePath)!.stat;
	const store = new IndexedDbMemoCatalogStore("reference-upgrade", { factory: new IDBFactory(), keyRange: IDBKeyRange });
	const config = { folder: "Journal", format: "YYYY-MM-DD" };
	const parser = new DiaryMemoParser();
	const parserVersion = 20;
	const settingsFingerprint = hashText(JSON.stringify({ scope: buildDailyInventoryScopeKey(config), parserVersion }));
	const { sourceRevision, observations } = await parser.parse({ sourcePath, logicalDate, bytes: Buffer.from(content) });
	const cached = buildCatalogPartition({ inventory: { sourcePath, logicalDate, mtime, size }, sourceRevision, observations,
		parserVersion, settingsFingerprint, auditedAt: 1_000 });
	// 版本 20 漏掉引用，但源 revision、mtime 和大小仍然有效。
	cached.observations[0].explicitReferenceTargets = [];
	cached.aggregate.explicitReferenceTargets = [];
	cached.aggregate.explicitReferenceCount = 0;
	cached.aggregate.explicitReferenceMemoCount = 0;
	try {
		await store.replaceFilePartition(cached);
		await store.setMeta(CATALOG_CHECKPOINT_META_KEY, {
			settingsFingerprint, parserVersion, pendingPaths: [], fullAudit: false,
			completedFileCount: 1, totalFileCount: 1, startedAt: 1_000, updatedAt: 1_000,
		});
		await store.setMeta(CATALOG_LAST_FULL_AUDIT_META_KEY, 1_000);
		assert.equal((await store.count({ hasReference: true })).count, 0);
		store.close();

		const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store), parser, async () => config,
			{ now: () => 2_000, fullAuditIntervalMs: 10_000 });
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		assert.equal(fixture.readCount(), 1);
		const record = await store.getFile(sourcePath);
		assert.equal(record?.parserVersion, CATALOG_PARSER_VERSION);
		assert.equal(record?.sourceRevision, sourceRevision);
		const { items } = await store.query({ hasReference: true, limit: 10 });
		assert.deepEqual(items.map(item => item.explicitReferenceTargets), [["Real#^id"]]);
	} finally { fixture.unload(); store.close(); }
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

test("Catalog 按本地周历索引带星期名称的跨年日记", async (t) => {
	t.after(await useRealObsidianMoment());
	const { moment } = await import("obsidian");
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	moment.locale("de");
	const fixture = await createCoordinatorFixture([{ path: "Journal/2026-W53-Sonntag.md", content: "- 09:00 old memo", mtime: 10 }]);
	const store = new InMemoryMemoCatalogStore();
	const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store),
		new DiaryMemoParser(async bytes => sha256(bytes)), async () => ({ folder: "Journal", format: "gggg-[W]ww-dddd" }),
		{ now: () => 1_000, fullAuditIntervalMs: 10_000 });
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		const page = await store.query({ limit: 10 });
		assert.deepEqual(page.items.map(item => [item.content, item.logicalDate]), [["old memo", "2027-01-03"]]);
	} finally { fixture.unload(); }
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

test("Catalog 内存降级进度与查询及打开的视图一致，重连后核验才恢复完整", async t => {
	await ensureObsidianStub();
	const { CATALOG_LAST_FULL_AUDIT_META_KEY, CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { FallbackMemoCatalogStore, InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { IDBFactory, IDBKeyRange } = await import("fake-indexeddb");
	const { KnomoView } = await import("../src/ui/KnomoView");
	const paths = ["Journal/2026-08-01.md", "Journal/2026-08-02.md", "Journal/2026-08-03.md"];
	const fixture = await createCoordinatorFixture(paths.map(path => ({ path, content: "- 09:00 memo\n", mtime: 10 })));
	const primary = new IndexedDbMemoCatalogStore("progress-fallback", { factory: new IDBFactory(), keyRange: IDBKeyRange });
	const memory = new InMemoryMemoCatalogStore(1);
	const progress: Array<{ coverage: CatalogCoverage; scan: CatalogScanSnapshot }> = [];
	const view: {
		catalogCoverage: CatalogCoverage | null;
		catalogStatus: { scan?: CatalogScanSnapshot };
		updateCatalogProgress(coverage: CatalogCoverage, scan: CatalogScanSnapshot): void;
	} = Object.assign(Object.create(KnomoView.prototype), {
		catalogCoverage: null, catalogStatus: {},
		viewStateController: { activeNav: "all", search: { result: { filter: {} } } },
		syncRecordStatsSource: () => false, cancelCatalogDesktopCount: () => {},
		renderCardFlow: () => {}, renderMobileSearchResults: () => {}, renderStats: () => {}, renderTags: () => {},
		refreshCatalogLibraryIndexes: async () => {},
	});
	const store = new FallbackMemoCatalogStore(primary, memory, async () => { await coordinator.refreshLocalCatalog(); });
	const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store), new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), {
			fullAuditIntervalMs: 1_000, now: () => 10_000,
			onProgress: (coverage, scan) => { progress.push({ coverage, scan }); view.updateCatalogProgress(coverage, scan); },
		});
	coordinator.start(fixture.owner);
	let release = () => {};
	try {
		await coordinator.initialize();
		await coordinator.waitForIdle();
		assert.equal(view.catalogCoverage?.kind, "complete");
		await primary.setMeta(CATALOG_LAST_FULL_AUDIT_META_KEY, 0);
		const savePrimary = primary.saveScanProgress.bind(primary);
		let failPrimary = true;
		t.mock.method(primary, "saveScanProgress", async (...args: Parameters<typeof savePrimary>) => {
			const [coverage, metadata] = args;
			if (metadata.length === 0 && coverage.kind === "complete" && failPrimary) {
				failPrimary = false;
				throw new Error("persistent coverage save failed");
			}
			await savePrimary(...args);
		});
		await coordinator.refreshLocalCatalog();
		assert.equal(store.isUsingFallback, true);
		const page = await store.query({ limit: 10 });
		assert.equal(page.items.length, 1);
		assert.equal(page.coverage.kind, "partial");
		assert.equal(page.coverage.coveredFileCount, 1);
		assert.equal(page.coverage.totalFileCount, 3);
		assert.deepEqual(progress.at(-1), { coverage: page.coverage, scan: { state: "idle", failedFileCount: 0 } });
		assert.deepEqual(view.catalogCoverage, page.coverage);
		assert.equal(view.catalogStatus.scan?.state, "idle");

		let waiting = false;
		const blocked = new Promise<void>(resolve => { release = resolve; });
		const saveMemory = memory.saveScanProgress.bind(memory);
		t.mock.method(memory, "saveScanProgress", async (...args: Parameters<typeof saveMemory>) => {
			await saveMemory(...args);
			if (args[1].length === 0) { waiting = true; await blocked; }
		});
		const oldScan = coordinator.refreshLocalCatalog();
		await waitUntil(async () => waiting);
		await store.open();
		assert.equal(store.isUsingFallback, false);
		await primary.clear();
		progress.length = 0;
		release();
		await oldScan;
		assert.equal(progress.length, 0, "切库前发起的进度不能覆盖重连状态");
		assert.deepEqual(view.catalogCoverage, page.coverage);

		await coordinator.refreshLocalCatalog();
		assert.ok(progress.some(item => item.coverage.kind !== "complete"));
		const recovered = await store.query({ limit: 10 });
		assert.equal(recovered.items.length, 3);
		assert.equal(recovered.coverage.kind, "complete");
		assert.deepEqual(view.catalogCoverage, recovered.coverage);
	} finally { release(); fixture.unload(); }
});

test("健康主库重复打开后，Daily 读取失败仍保存部分覆盖并自动重试", async t => {
	await ensureObsidianStub();
	const { CATALOG_CHECKPOINT_META_KEY, CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { FallbackMemoCatalogStore, InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { IDBFactory, IDBKeyRange } = await import("fake-indexeddb");
	const path = "Journal/2026-08-09.md";
	const fixture = await createCoordinatorFixture([{ path, content: "- 09:00 alpha\n", mtime: 10 }]);
	const app: App = fixture.app;
	const primary = new IndexedDbMemoCatalogStore("progress-healthy-reopen", { factory: new IDBFactory(), keyRange: IDBKeyRange });
	const store = new FallbackMemoCatalogStore(primary, new InMemoryMemoCatalogStore());
	const catalog = new MemoCatalogService(store);
	const progress: string[] = [];
	const coordinator = new CatalogIndexCoordinator(app, catalog, new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), {
			onProgress: coverage => { progress.push(coverage.kind); },
		});
	const win = app.workspace.containerEl.win;
	const schedule = win.setTimeout.bind(win);
	const retries: Array<() => void> = [];
	t.mock.method(win, "setTimeout", (callback: () => void, delay: number) => {
		const timer = schedule(callback, delay);
		if (delay === 60_000) retries.push(() => { win.clearTimeout(timer); callback(); });
		return timer;
	});
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		const generation = store.getRuntimeGeneration();
		const inventoryReads = fixture.inventoryCount();
		await catalog.open();
		progress.length = 0;

		const read = app.vault.readBinary.bind(app.vault);
		let failOnce = true;
		t.mock.method(app.vault, "readBinary", async (file: Parameters<typeof read>[0]) => {
			const bytes = await read(file);
			if (failOnce && file.path === path) {
				failOnce = false;
				throw new Error("Daily temporarily unreadable");
			}
			return bytes;
		});
		fixture.setFile(path, "- 09:00 bravo\n", 10);
		fixture.emitVaultEvent("modify", fixture.file(path));
		await coordinator.waitForIdle();

		const partial = await store.query({ limit: 10 });
		assert.equal(partial.coverage.kind, "partial");
		assert.equal(partial.items[0]?.content, "alpha");
		assert.equal(progress.at(-1), "partial");
		assert.deepEqual((await store.getMeta<{ pendingPaths: string[] }>(CATALOG_CHECKPOINT_META_KEY))?.pendingPaths, [path]);
		assert.equal(fixture.inventoryCount(), inventoryReads);
		assert.equal(store.getRuntimeGeneration(), generation);
		assert.equal(retries.length, 1);

		retries[0]!();
		await coordinator.waitForIdle();
		const recovered = await store.query({ limit: 10 });
		assert.equal(recovered.items[0]?.content, "bravo");
		assert.equal(recovered.coverage.kind, "complete");
		assert.equal(progress.at(-1), "complete");
		assert.equal(await store.getMeta(CATALOG_CHECKPOINT_META_KEY), null);
		assert.equal(retries.length, 1);
	} finally { fixture.unload(); }
});

test("Daily 短读保留已有分区，报告部分覆盖并在普通刷新时重试", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const path = "Journal/2026-08-09.md";
	const content = "- 09:00 first\n- 09:00 second\n";
	const fixture = await createCoordinatorFixture([{ path, content, mtime: 10 }]);
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const presentations: string[][] = [];
	const progress: string[] = [];
	const coordinator = new CatalogIndexCoordinator(fixture.app, catalog, new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), {
			onPresentationSource: source => { presentations.push(source.observations.map(item => item.content)); },
			onProgress: coverage => { progress.push(coverage.kind); },
		});
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		const initial = await store.query({ limit: 10 });
		assert.equal(initial.items.length, 2);
		const initialRevision = await store.getCatalogRevision();
		presentations.length = 0;
		progress.length = 0;
		const vault = (fixture.app as App).vault;
		const read = vault.readBinary.bind(vault);
		let truncate = true;
		t.mock.method(vault, "readBinary", async (file: Parameters<typeof read>[0]) => {
			const raw = await read(file);
			return truncate ? raw.slice(0, 14) : raw;
		});

		await coordinator.refreshPaths([path]);
		await coordinator.waitForIdle();
		assert.deepEqual(coordinator.getScanSnapshot(), { state: "waiting-retry", failedFileCount: 1 });
		const partial = await store.query({ limit: 10 });
		assert.deepEqual(partial.items, initial.items);
		assert.equal(partial.coverage.kind, "partial");
		assert.equal(progress.at(-1), "partial");
		assert.deepEqual(presentations, []);
		assert.equal(await store.getCatalogRevision(), initialRevision);

		truncate = false;
		const reads = fixture.readCount();
		assert.equal((await coordinator.refreshLocalCatalog()).failed, 0);
		assert.equal(fixture.readCount(), reads + 1);
		assert.deepEqual(await store.query({ limit: 10 }), initial);
	} finally { fixture.unload(); }
});

test("Daily 扫描丢弃读取期间被替换的文件，并接受合法空文件", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const path = "Journal/2026-08-09.md";
	const emptyPath = "Journal/2026-08-10.md";
	const fixture = await createCoordinatorFixture([
		{ path, content: "- 09:00 old\n", mtime: 10 },
		{ path: emptyPath, content: "", mtime: 10 },
	]);
	const vault = (fixture.app as App).vault;
	const read = vault.readBinary.bind(vault);
	const originalFile = fixture.file(path);
	t.mock.method(vault, "readBinary", async (file: Parameters<typeof read>[0]) => {
		const bytes = await read(file);
		if (file === originalFile) {
			fixture.removeFile(path);
			fixture.setFile(path, "- 09:00 new\n", 10);
		}
		return bytes;
	});
	const store = new InMemoryMemoCatalogStore();
	const presentations: string[] = [];
	const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store), new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), {
			onPresentationSource: source => { presentations.push(...source.observations.map(item => item.content)); },
		});
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		assert.deepEqual(presentations, ["new"]);
		assert.equal((await store.getFile(emptyPath))?.size, 0);
		assert.deepEqual(coordinator.getScanSnapshot(), { state: "idle", failedFileCount: 0 });
		const result = await store.query({ limit: 10 });
		assert.deepEqual(result.items.map(item => item.content), ["new"]);
		assert.equal(result.coverage.kind, "complete");
	} finally { fixture.unload(); }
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

test("暖启动在布局就绪前遇到空清单或部分清单时保留全部旧分区", { timeout: 5000 }, async t => {
	await ensureObsidianStub();
	const { CATALOG_CHECKPOINT_META_KEY, CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { IDBFactory, IDBKeyRange } = await import("fake-indexeddb");
	const files = [1, 2, 3].map(day => ({ path: `Journal/2026-08-0${day}.md`, content: `- 09:00 memo ${day}\n`, mtime: 10 }));
	const getDailyConfig = async () => ({ folder: "Journal", format: "YYYY-MM-DD" });
	for (const visibleBeforeLayout of [0, 1]) {
		await t.test(`布局前只枚举到 ${visibleBeforeLayout} 个 Daily`, async t => {
			const store = new IndexedDbMemoCatalogStore("layout-warm-start", { factory: new IDBFactory(), keyRange: IDBKeyRange });
			const catalog = new MemoCatalogService(store);
			const parser = new DiaryMemoParser(async bytes => sha256(bytes));
			const seed = await createCoordinatorFixture(files);
			const initial = new CatalogIndexCoordinator(seed.app, catalog, parser, getDailyConfig, { now: () => 1000 });
			try {
				initial.start(seed.owner);
				await initial.initialize();
				await initial.waitForIdle();
			} finally { seed.unload(); }

			const [header] = await store.listFileHeaders();
			assert.ok(header);
			const checkpoint = { settingsFingerprint: header.settingsFingerprint, parserVersion: header.parserVersion,
				pendingPaths: [], fullAudit: false, completedFileCount: files.length, totalFileCount: files.length, startedAt: 1000, updatedAt: 1000 };
			await store.setMeta(CATALOG_CHECKPOINT_META_KEY, checkpoint);
			const deletions = t.mock.method(catalog, "deleteFile");
			const replacements = t.mock.method(catalog, "replaceFile");
			const progress = t.mock.fn();
			const reconciled = t.mock.fn();
			const fixture = await createCoordinatorFixture(files.slice(0, visibleBeforeLayout));
			const app: App = fixture.app;
			app.workspace.layoutReady = false;
			const workQueue = new LowPriorityWorkQueue(() => app.workspace.containerEl.win);
			workQueue.start(fixture.owner);
			const coordinator = new CatalogIndexCoordinator(app, catalog, parser, getDailyConfig,
				{ now: () => 2000, onProgress: progress, onInventoryReconciled: reconciled, workQueue });
			try {
				coordinator.start(fixture.owner);
				let initialized = false;
				const initializing = coordinator.initialize();
				assert.equal(coordinator.initialize(), initializing);
				void initializing.then(() => { initialized = true; });
				const refresh = coordinator.refreshLocalCatalog();
				await workQueue.run(30, async () => undefined);
				fixture.setVisibility("hidden");
				fixture.setVisibility("visible");
				assert.deepEqual(deletions.mock.calls.map(call => call.arguments[0]), []);
				assert.equal(initialized, false);
				assert.equal(fixture.inventoryCount(), 0);
				assert.equal((await store.listFileHeaders()).length, files.length);
				assert.deepEqual(await store.getMeta(CATALOG_CHECKPOINT_META_KEY), checkpoint);
				assert.equal(coordinator.captureDefaultFeedInventory(), null);
				assert.equal(progress.mock.callCount(), 0);
				assert.equal(reconciled.mock.callCount(), 0);

				for (const { path, content, mtime } of files) {
					fixture.setFile(path, content, mtime);
					fixture.emitVaultEvent("create", fixture.file(path));
				}
				fixture.finishLayout();
				await initializing;
				assert.equal((await refresh).skipped, files.length);
				assert.equal(deletions.mock.callCount(), 0);
				assert.equal(replacements.mock.callCount(), 0);
				assert.equal(fixture.readCount(), 0);
				assert.equal(fixture.inventoryCount(), 1);
				assert.equal(reconciled.mock.callCount(), 1);
				assert.equal(coordinator.captureDefaultFeedInventory()?.coverage, "full");
				assert.equal((await store.listFileHeaders()).length, files.length);
			} finally { fixture.unload(); }
		});
	}
});

test("暖启动回放 200 个 create 时复用文件头，清单取样后真正新增或修改的文件仍补验", async t => {
	await ensureObsidianStub();
	const { CATALOG_LAST_FULL_AUDIT_META_KEY, CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const files = Array.from({ length: 200 }, (_, index) => ({
		path: `Journal/${new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10)}.md`,
		content: "- 09:00 alpha\n",
		mtime: 10,
	}));
	const first = await createCoordinatorFixture(files);
	const firstCoordinator = new CatalogIndexCoordinator(
		first.app,
		new MemoCatalogService(store),
		new DiaryMemoParser(async (bytes) => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ now: () => 1_000, fullAuditIntervalMs: 10_000 },
	);
	try {
		firstCoordinator.start(first.owner);
		await firstCoordinator.initialize();
		await firstCoordinator.waitForIdle();
		assert.equal(first.readCount(), files.length);
	} finally { first.unload(); }

	const second = await createCoordinatorFixture(files);
	const app: App = second.app;
	app.workspace.layoutReady = false;
	const revision = await store.getCatalogRevision();
	let digests = 0;
	const parser = new DiaryMemoParser(async bytes => { digests++; return sha256(bytes); });
	const parse = t.mock.method(parser, "parse");
	const readMeta = store.getMeta.bind(store);
	let afterInventorySample: (() => void) | undefined;
	t.mock.method(store, "getMeta", async (key: string) => {
		const result = await readMeta(key);
		if (key === CATALOG_LAST_FULL_AUDIT_META_KEY && afterInventorySample !== undefined) {
			const deliverEvents = afterInventorySample;
			afterInventorySample = undefined;
			deliverEvents();
		}
		return result;
	});
	const secondCoordinator = new CatalogIndexCoordinator(
		app,
		new MemoCatalogService(store),
		parser,
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ now: () => 2_000, fullAuditIntervalMs: 10_000 },
	);
	try {
		secondCoordinator.start(second.owner);
		const initializing = secondCoordinator.initialize();
		for (const { path } of files) second.emitVaultEvent("create", second.file(path));
		second.finishLayout();
		await initializing;
		await secondCoordinator.waitForIdle();
		assert.equal(second.readCount(), 0);
		assert.equal(digests, 0);
		assert.equal(parse.mock.callCount(), 0);
		assert.equal(await store.getCatalogRevision(), revision);
		assert.equal((await store.getCoverage()).coveredFileCount, files.length);

		const edited = files[0]!.path;
		const created = "Journal/2026-08-09.md";
		afterInventorySample = () => {
			second.setFile(edited, "- 09:00 bravo\n", 10);
			second.emitVaultEvent("modify", second.file(edited));
			second.setFile(created, "- 09:00 newly arrived\n", 10);
			second.emitVaultEvent("create", second.file(created));
		};
		await secondCoordinator.refreshLocalCatalog();
		assert.equal(second.readCount(), 2);
		assert.equal((await store.getFileRevisionBatch(edited))?.observations[0]?.content, "bravo");
		assert.equal((await store.getFileRevisionBatch(created))?.observations[0]?.content, "newly arrived");
		assert.equal((await store.getCoverage()).coveredFileCount, files.length + 1);
	} finally { second.unload(); }
});

test("首次清点补验布局前的同文件头修改、删除后重建和改名", { timeout: 5000 }, async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const [unchanged, edited, recreated, renamed, deleted, renamedTo] = [
		"Journal/2026-08-01.md", "Journal/2026-08-02.md", "Journal/2026-08-03.md",
		"Journal/2026-08-04.md", "Journal/2026-08-05.md", "Journal/2026-08-06.md",
	] as const;
	const files = [unchanged, edited, recreated, renamed, deleted].map(path => ({ path, content: "- 09:00 alpha\n", mtime: 10 }));
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const makeCoordinator = (app: App) => new CatalogIndexCoordinator(app, catalog, new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), { now: () => 1000 });
	const seed = await createCoordinatorFixture(files);
	const initial = makeCoordinator(seed.app);
	try {
		initial.start(seed.owner);
		await initial.initialize();
		await initial.waitForIdle();
	} finally { seed.unload(); }

	const fixture = await createCoordinatorFixture(files);
	const app: App = fixture.app;
	app.workspace.layoutReady = false;
	const coordinator = makeCoordinator(app);
	const deletes = t.mock.method(catalog, "deleteFile");
	const reads = t.mock.method(app.vault, "readBinary");
	try {
		coordinator.start(fixture.owner);
		const initializing = coordinator.initialize();
		fixture.setFile(edited, "- 09:00 bravo\n", 10);
		fixture.emitVaultEvent("modify", fixture.file(edited));
		for (const path of [recreated, deleted]) {
			const file = fixture.file(path);
			fixture.removeFile(path);
			fixture.emitVaultEvent("delete", file);
		}
		fixture.setFile(recreated, "- 09:00 delta\n", 10);
		fixture.emitVaultEvent("create", fixture.file(recreated));
		fixture.renameFile(renamed, renamedTo, 10);
		fixture.emitVaultEvent("rename", fixture.file(renamedTo), renamed);
		fixture.finishLayout();
		await initializing;
		await coordinator.waitForIdle();

		assert.deepEqual(deletes.mock.calls.map(call => call.arguments[0]).sort(), [renamed, deleted]);
		assert.deepEqual(reads.mock.calls.map(call => call.arguments[0].path).sort(), [edited, recreated, renamedTo]);
		assert.deepEqual((await store.query({ limit: 10 })).items.map(item => item.content).sort(), ["alpha", "alpha", "bravo", "delta"]);
	} finally { fixture.unload(); }
});

test("首次清点作废后等待新范围，仍在 Vault 的旧 Daily 分区可在新范围清理", { timeout: 5000 }, async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const path = "Journal/2026-08-01.md";
	const files = [{ path, content: "- 09:00 kept in Vault\n", mtime: 10 }];
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const seed = await createCoordinatorFixture(files);
	const initial = new CatalogIndexCoordinator(seed.app, catalog, new DiaryMemoParser(), async () => ({ folder: "Journal", format: "YYYY-MM-DD" }));
	try {
		initial.start(seed.owner);
		await initial.initialize();
		await initial.waitForIdle();
	} finally { seed.unload(); }

	const fixture = await createCoordinatorFixture(files);
	const app: App = fixture.app;
	app.workspace.layoutReady = false;
	const entered = createDeferred<void>(), release = createDeferred<void>();
	const deletes = t.mock.method(catalog, "deleteFile");
	const reconciled = t.mock.fn();
	let folder = "Journal";
	const coordinator = new CatalogIndexCoordinator(app, catalog, new DiaryMemoParser(), async () => {
		const sampled = folder;
		if (sampled === "Journal") { entered.resolve(); await release.promise; }
		return { folder: sampled, format: "YYYY-MM-DD" };
	}, { onInventoryReconciled: reconciled });
	try {
		coordinator.start(fixture.owner);
		const initializing = coordinator.initialize();
		fixture.finishLayout();
		await entered.promise;
		folder = "Other";
		fixture.addFolder("Other");
		coordinator.invalidateDailyScope();
		release.resolve();
		await initializing;

		assert.equal(reconciled.mock.callCount(), 1);
		assert.deepEqual(deletes.mock.calls.map(call => call.arguments[0]), [path]);
		assert.deepEqual(await store.listFileHeaders(), []);
		assert.equal((await store.getCoverage()).kind, "complete");
		assert.deepEqual(fixture.snapshot(), { [path]: files[0]!.content });
	} finally { release.resolve(); fixture.unload(); }
});

test("布局等待在卸载时结束，迟到的就绪回调不清点或发布", { timeout: 5000 }, async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const store = new InMemoryMemoCatalogStore();
	const fixture = await createCoordinatorFixture([]);
	const app: App = fixture.app;
	app.workspace.layoutReady = false;
	const entered = t.mock.method(app.workspace, "onLayoutReady");
	const progress = t.mock.fn();
	const coordinator = new CatalogIndexCoordinator(app, new MemoCatalogService(store), new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), { onProgress: progress });
	try {
		coordinator.start(fixture.owner);
		const initializing = coordinator.initialize();
		await waitUntil(async () => entered.mock.callCount() === 1);
		const idle = coordinator.waitForIdle();
		fixture.unload();
		await Promise.all([initializing, idle]);
		fixture.finishLayout();
		await waitTimer(0);
		assert.equal(fixture.inventoryCount(), 0);
		assert.equal(progress.mock.callCount(), 0);
		assert.equal(fixture.timerCount(), 0);
	} finally { fixture.unload(); }
});

test("索引删除等待期间同路径重新出现，保留分区直到补验且无事件的真删除仍清理", { timeout: 5000 }, async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { IDBFactory, IDBKeyRange, IDBObjectStore } = await import("fake-indexeddb");
	const store = new IndexedDbMemoCatalogStore("layout-delete-recheck", { factory: new IDBFactory(), keyRange: IDBKeyRange });
	const catalog = new MemoCatalogService(store);
	const path = "Journal/2026-08-01.md";
	const fixture = await createCoordinatorFixture([{ path, content: "- 09:00 alpha\n", mtime: 10 }]);
	const coordinator = new CatalogIndexCoordinator(fixture.app, catalog, new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }));
	const entered = createDeferred<void>(), release = createDeferred<void>();
	const deletePartition = store.deleteFilePartition.bind(store);
	t.mock.method(store, "deleteFilePartition", async (...args: Parameters<typeof deletePartition>) => {
		entered.resolve();
		await release.promise;
		return deletePartition(...args);
	});
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		const revision = await store.getCatalogRevision();
		fixture.removeFile(path);
		const refresh = coordinator.refreshLocalCatalog();
		await entered.promise;
		fixture.setFile(path, "- 09:00 bravo\n", 10);
		assert.equal(coordinator.captureDefaultFeedInventory(), null);
		release.resolve();
		assert.equal((await refresh).deleted, 0);
		assert.equal(await store.getCatalogRevision(), revision + 1, "只提交新分区，保留旧分区直到补验");
		assert.equal((await store.query({ limit: 10 })).items[0]?.content, "bravo");
		assert.equal(fixture.readCount(), 2);

		const deleteRequest = IDBObjectStore.prototype.delete;
		let recreatedInTransaction = false;
		t.mock.method(IDBObjectStore.prototype, "delete", function (this: InstanceType<typeof IDBObjectStore>, key: Parameters<typeof deleteRequest>[0]) {
			const request = deleteRequest.call(this, key);
			if (this.name === "fileHeaders" && key === path && !recreatedInTransaction) {
				recreatedInTransaction = true;
				queueMicrotask(() => {
					fixture.setFile(path, "- 09:00 delta\n", 10);
					fixture.emitVaultEvent("create", fixture.file(path));
				});
			}
			return request;
		});
		fixture.removeFile(path);
		assert.equal((await coordinator.refreshLocalCatalog()).deleted, 0);
		assert.equal(recreatedInTransaction, true);
		assert.equal(await store.getCatalogRevision(), revision + 2, "事件到达后中止删除事务");
		assert.equal((await store.query({ limit: 10 })).items[0]?.content, "delta");

		fixture.removeFile(path);
		assert.equal((await coordinator.refreshLocalCatalog()).deleted, 1);
		assert.equal(coordinator.captureDefaultFeedInventory()?.coverage, "full");
		assert.equal((await store.getCoverage()).totalFileCount, 0);
	} finally { release.resolve(); fixture.unload(); }
});

test("历史文件仍在核对删除时，已读首页先交接无关日记的新句柄并暂停分页", { timeout: 8000 }, async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { toCatalogMemoView } = await import("../src/types/memoView");
	const { KnomoView } = await import("../src/ui/KnomoView");
	const { KnomoViewStateController } = await import("../src/ui/KnomoViewStateController");
	const { IDBFactory, IDBKeyRange } = await import("fake-indexeddb");
	const currentPath = "Journal/2026-11-03.md", boundaryPath = "Journal/2026-10-03.md", deletedPath = "Journal/2026-05-03.md";
	const body = Array.from({ length: 100 }, (_, i) => `- 09:00 memo ${i}\n`).join("");
	const fixture = await createCoordinatorFixture([
		{ path: currentPath, content: body, mtime: 1 },
		{ path: boundaryPath, content: body, mtime: 1 },
		{ path: deletedPath, content: "- 09:00 deleted\n", mtime: 1 },
	]);
	const app: App = fixture.app;
	app.vault.read = async file => new TextDecoder().decode(await app.vault.readBinary(file));
	const store = new IndexedDbMemoCatalogStore("independent-home-handoff", { factory: new IDBFactory(), keyRange: IDBKeyRange });
	const catalog = new MemoCatalogService(store);
	const coordinator = new CatalogIndexCoordinator(app, catalog, new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }));
	const read = new CatalogReadService({ catalog, getScanSnapshot: () => coordinator.getScanSnapshot(),
		captureDefaultFeedInventory: () => coordinator.captureDefaultFeedInventory(),
		canReadDefaultFeedFile: (path, file, window) => coordinator.canReadDefaultFeedFile(path, file, window) });
	const checkEntered = createDeferred<void>(), release = createDeferred<void>();
	const exists = app.vault.adapter.exists.bind(app.vault.adapter);
	t.mock.method(app.vault.adapter, "exists", async (path: string) => {
		if (path === deletedPath) { checkEntered.resolve(); await release.promise; }
		return exists(path);
	});
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		const initial = await read.query({ limit: 150 });
		const view = Object.create(KnomoView.prototype), state = new KnomoViewStateController();
		state.search.commitResult({}, initial.catalogRevision, initial.coverage.kind);
		const key = state.search.result!.key;
		Object.assign(view, {
			app, catalogReadService: read, viewStateController: state, activeNav: "all",
			memos: initial.items.map(toCatalogMemoView), catalogReadState: initial.readState, catalogCoverage: initial.coverage,
			catalogRevision: initial.catalogRevision, catalogCursor: initial.nextCursor, catalogTodayTimeBuoys: null,
			catalogDesktopQueryFingerprint: key, catalogDesktopQueryRun: 0, hasCommittedCatalogDesktopQuery: true,
			confirmedTodayTimeBuoys: [], memoSourceGeneration: 0,
			isDefaultListState: () => true, isPresentationHidden: () => false, shouldShowTodayTimeBuoys: () => false,
			getCatalogQueryFingerprint: () => key, getCardFlowViewStateKey: () => "all",
			getCardFlowStateKey: () => "all", getMobileSearchStateKey: () => "", buildCatalogActiveQuery: () => ({}),
			getCatalogReadService: () => read, prepareCatalogDesktopQuery() {}, syncSearchControls() {}, clearLoadingIndicators() {},
			renderUiState() {}, renderCardFlow() {}, renderHistoryLoadMore() {}, scheduleSourceRefreshFeedback() {},
			reportViewRefreshFailure: (error: unknown) => { throw error; },
			randomReunionController: { getSnapshot: () => ({ memos: null }) },
			shuffleDayController: { getSnapshot: () => ({ memos: [] }), applyMemoChanges() {} },
			timeBuoyViewController: { getMemos: () => [], applyMemoChanges() {} },
			trashMemoController: { getSnapshot: () => ({ trashMemos: [] }) },
		});
		view.rememberCatalogRefreshWindow(key);
		const old = view.memos[0];
		assert.equal(view.findMemoById(old.id), old);
		assert.equal(view.getAcceptedDefaultHistoryWindow().olderPage.boundary, "2026-10-03");
		const deletedFile = fixture.file(deletedPath)!;
		fixture.removeFile(deletedPath);
		fixture.emitVaultEvent("delete", deletedFile);
		await checkEntered.promise;

		const handoff = createDeferred<Promise<void>>();
		catalog.onChange((path, file) => {
			if (path === currentPath) handoff.resolve(view.handleCatalogFileCommitted(path, file?.sourceRevision ?? null));
		});
		fixture.setFile(currentPath, `---\nlabel: renamed\n---\n${body}`, 2);
		const currentFile = fixture.file(currentPath);
		await view.checkConfirmedDailyFile(currentPath, false, currentFile);
		fixture.emitVaultEvent("modify", currentFile);
		await handoff.promise;

		const updated = view.memos[0];
		assert.equal(updated.dailyRef.path, currentPath);
		assert.equal(updated.contentSnapshot, old.contentSnapshot);
		assert.notEqual(updated.catalog.observationHandle.sourceRevision, old.catalog.observationHandle.sourceRevision);
		assert.equal(view.findMemoById(updated.id), updated);
		assert.equal(view.findMemoById(old.id), null);
		assert.equal(view.memos.length, 150);
		assert.equal(await view.reloadMemos(true, false, true), true);
		assert.equal(view.memos.length, 150);
		assert.equal(view.findMemoById(updated.id), updated);
		assert.equal(await view.loadNextCatalogPage(), false);
		assert.notEqual(read.captureDefaultFeedSnapshot()?.coverage, "full");
		assert.deepEqual(coordinator.getScanSnapshot(), { state: "scanning", failedFileCount: 0 });
		assert.ok(await store.getFile(deletedPath));
		const updatedRevision = updated.catalog.observationHandle.sourceRevision;
		const boundary = { olderPageBoundary: "2026-10-03", containsPath: (path: string) => path === deletedPath };
		assert.equal(await read.readDefaultFeedFile(currentPath, updatedRevision, boundary), undefined, "已显示的旧路径仍需等删除核对");
		deletedFile.path = currentPath;
		try {
			assert.equal(await read.readDefaultFeedFile(currentPath, updatedRevision, { ...boundary, containsPath: () => false }),
				undefined, "宿主已挪动待删除对象时，不视作无关路径");
		} finally { deletedFile.path = deletedPath; }

		release.resolve();
		await coordinator.waitForIdle();
		assert.equal(await store.getFile(deletedPath), null);
		assert.equal(read.captureDefaultFeedSnapshot()?.coverage, "full");
	} finally { release.resolve(); fixture.unload(); }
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

test("默认流范围等齐同日文件，跨过空洞并在旧文件挂起时唤醒首查", async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { IDBFactory, IDBKeyRange } = await import("fake-indexeddb");
	const later = "Journal/2026-12-01-z.md", earlier = "Journal/2026-12-01-a.md";
	const slowPath = "Journal/2026-11-01-a.md", oldPath = "Journal/2026-03-01-a.md";
	const fixture = await createCoordinatorFixture([later, earlier, slowPath, oldPath].map(path => ({
		path, content: "- 09:00 memo", mtime: 10,
	})));
	const store = new IndexedDbMemoCatalogStore("recent-feed", { factory: new IDBFactory(), keyRange: IDBKeyRange });
	const releaseRecent = fixture.blockRead(later);
	const releaseSlow = fixture.blockRead(slowPath);
	const unblock = fixture.blockRead(oldPath);
	const notifications: Array<{ fromDate: string | null; boundary: boolean }> = [];
	const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store), new DiaryMemoParser(async bytes => sha256(bytes)),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD-ddd" }), {
			now: () => new Date(2026, 10, 29).getTime(), checkpointBatchSize: 50, checkpointIntervalMs: 60_000,
			progressIntervalMs: 60_000, onProgress: (coverage, _scan, boundary) => {
				notifications.push({ fromDate: coverage.coveredFromDate, boundary: boundary === true });
			},
		});
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await waitUntil(async () => fixture.readCount() === 2);
		assert.equal(coordinator.captureDefaultFeedInventory(), null);
		releaseRecent();
		await waitUntil(async () => fixture.readCount() === 3);
		const proof = coordinator.captureDefaultFeedInventory();
		assert.equal(proof?.coverage, "recent");
		assert.equal(proof.fromDate, "2026-12-01");
		assert.equal((await store.query({ fromDate: proof.fromDate, limit: 50 })).items.length, 2);
		assert.equal(proof?.isOutsideRecent(oldPath), true);
		assert.equal(proof?.isOutsideRecent(slowPath), true);
		assert.equal(proof?.isOutsideRecent(later), false);
		assert.equal(proof?.isOutsideRecent("Journal/unknown.md"), false);
		assert.deepEqual(notifications, [{ fromDate: null, boundary: false }, { fromDate: null, boundary: true }]);
		releaseSlow();
		await waitUntil(async () => fixture.readCount() === 4);
		assert.equal(coordinator.captureDefaultFeedInventory()?.fromDate, "2026-11-01");
		assert.equal(proof.isCurrent(), true, "更早日期推进时，原查询的范围仍有效");
		assert.equal(notifications.at(-1)?.boundary, true);
		fixture.failRead(oldPath);
		unblock();
		await coordinator.waitForIdle();
		assert.equal(coordinator.getScanSnapshot().state, "waiting-retry");
		assert.equal(coordinator.captureDefaultFeedInventory()?.coverage, "recent", "仅历史失败仍可读近期");
	} finally {
		releaseRecent();
		releaseSlow();
		unblock();
		fixture.unload();
		await coordinator.waitForIdle();
	}
});

test("覆盖收尾尚未落盘时往日漫游继续等待，提交后可以读取全库", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { CatalogHistoryBuildingError, CatalogReadService } = await import("../src/services/CatalogReadService");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { IDBFactory, IDBKeyRange } = await import("fake-indexeddb");
	const date = "2026-08-01";
	const sourcePath = `Journal/${date}.md`;
	const fixture = await createCoordinatorFixture([{ path: sourcePath, content: "- 09:00 memo", mtime: 10 }]);
	const store = new IndexedDbMemoCatalogStore("shuffle-scan-completion", { factory: new IDBFactory(), keyRange: IDBKeyRange });
	const catalog = new MemoCatalogService(store);
	const release = createDeferred<void>();
	const setCoverage = store.setCoverage.bind(store);
	let committing = false;
	t.mock.method(store, "setCoverage", async (coverage: CatalogCoverage, signal?: AbortSignal) => {
		if (coverage.kind === "complete") {
			committing = true;
			await release.promise;
		}
		await setCoverage(coverage, signal);
	});
	const progress: CatalogScanSnapshot[] = [];
	const coordinator = new CatalogIndexCoordinator(fixture.app, catalog, new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), {
			now: () => 10, checkpointBatchSize: 50, checkpointIntervalMs: 60_000,
			onProgress: (_coverage, scan) => { progress.push(scan); },
		});
	const read = new CatalogReadService({ catalog, getScanSnapshot: () => coordinator.getScanSnapshot(),
		captureDefaultFeedInventory: () => coordinator.captureDefaultFeedInventory() });
	try {
		await catalog.open();
		await catalog.replaceFile({ inventory: { sourcePath, logicalDate: date, mtime: 1, size: 0 },
			sourceRevision: "before", observations: [], parserVersion: 1, settingsFingerprint: "before", auditedAt: 1 });
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await waitUntil(async () => committing);
		assert.equal((await store.getCoverage()).kind, "partial");
		await assert.rejects(read.readDailyAggregateSnapshot(), CatalogHistoryBuildingError);
		release.resolve();
		await coordinator.waitForIdle();
		assert.deepEqual(progress.at(-1), { state: "idle", failedFileCount: 0 });
		assert.deepEqual((await read.readDailyAggregateSnapshot()).aggregates.map(item => item.logicalDate), [date]);
	} finally {
		release.resolve();
		fixture.unload();
		await coordinator.waitForIdle();
		store.close();
	}
});

test("旧分区排队、执行和删除失败期间暂停近期展示，清单复核后才恢复", async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { IDBFactory, IDBKeyRange } = await import("fake-indexeddb");
	const path = "Journal/2026-11-20.md";
	const fixture = await createCoordinatorFixture([{ path, content: "- 09:00 old", mtime: 10 }]);
	const store = new IndexedDbMemoCatalogStore("feed-cleanup", { factory: new IDBFactory(), keyRange: IDBKeyRange });
	const catalog = new MemoCatalogService(store);
	const scanStates: CatalogScanSnapshot["state"][] = [];
	let fail = true, executing = false, release = () => {};
	const blocked = new Promise<void>(resolve => { release = resolve; });
	const deleteFile = catalog.deleteFile.bind(catalog);
	t.mock.method(catalog, "deleteFile", async (...args: Parameters<typeof deleteFile>) => {
		executing = true;
		await blocked;
		if (fail) throw new Error("old partition delete failed");
		return deleteFile(...args);
	});
	const coordinator = new CatalogIndexCoordinator(fixture.app, catalog, new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }),
		{ onProgress: (_coverage, scan) => { scanStates.push(scan.state); } });
	try {
		coordinator.start(fixture.owner);
		await coordinator.initialize();
		await coordinator.waitForIdle();
		const first = coordinator.captureDefaultFeedInventory();
		assert.equal(first?.coverage, "full");
		const file = fixture.file(path);
		fixture.removeFile(path);
		fixture.emitVaultEvent("delete", file);
		assert.equal(coordinator.captureDefaultFeedInventory(), null, "旧分区已入队");
		await waitUntil(async () => executing);
		assert.equal(coordinator.captureDefaultFeedInventory(), null, "旧分区已出队但未删除");
		release();
		await coordinator.waitForIdle();
		assert.equal(coordinator.captureDefaultFeedInventory(), null, "旧分区删除失败");
		assert.equal(scanStates.at(-1), "waiting-retry", "清理失败时立即通知等待重试");
		assert.equal((await store.query({ limit: 10 })).items.length, 1);
		assert.equal(first?.isCurrent(), false);

		fail = false;
		fixture.setFile(path, "- 09:00 replacement", 11);
		fixture.emitVaultEvent("create", fixture.file(path));
		await coordinator.refreshLocalCatalog();
		assert.equal(coordinator.captureDefaultFeedInventory()?.coverage, "full");
		assert.deepEqual((await store.query({ limit: 10 })).items.map(item => item.content), ["replacement"]);
		coordinator.invalidateDailyScope();
		assert.equal(coordinator.captureDefaultFeedInventory(), null);
	} finally { release(); fixture.unload(); }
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
	const { TFile, TFolder } = await import("obsidian");
	type TAbstractFile = import("obsidian").TAbstractFile;
	const registeredVaultEvents: string[] = [];
	const vaultListeners = new Map<string, Array<(...args: unknown[]) => void>>();
	const cleanupCallbacks: Array<() => void> = [];
	const layoutCallbacks: Array<() => void> = [];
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
	const folders = new Map<string, InstanceType<typeof TFolder>>();
	const ensureFolder = (path: string): InstanceType<typeof TFolder> => {
		const known = folders.get(path);
		if (known) return known;
		const folder = Object.assign(new TFolder(), { path: path || "/", children: [] as TAbstractFile[] });
		folders.set(path, folder);
		return folder;
	};
	const syncFolders = () => {
		const parent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
		for (const file of files) for (let path = parent(file.path); path !== ""; path = parent(path)) ensureFolder(path);
		for (const folder of folders.values()) folder.children = [];
		for (const [path, folder] of folders) if (path !== "") ensureFolder(parent(path)).children.push(folder);
		for (const file of files) ensureFolder(parent(file.path)).children.push(file);
	};
	ensureFolder("");
	ensureFolder("Journal");
	syncFolders();
	const app = {
		vault: {
			on: (name: string, callback: (...args: unknown[]) => void) => {
				registeredVaultEvents.push(name);
				const listeners = vaultListeners.get(name) ?? [];
				listeners.push(callback);
				vaultListeners.set(name, listeners);
				return {};
			},
			getRoot: () => ensureFolder(""),
			getMarkdownFiles: () => {
				syncFolders();
				inventoryReads += 1;
				return files;
			},
			getAbstractFileByPath: (path: string) => files.find((file) => file.path === path) ?? folders.get(path) ?? null,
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
			adapter: { getName: () => "test", exists: async (path: string) => contentByPath.has(path) },
			getName: () => "test-vault",
			configDir: ".obsidian",
		},
		workspace: {
			layoutReady: true,
			onLayoutReady: (callback: () => void) => {
				if (app.workspace.layoutReady) callback();
				else layoutCallbacks.push(callback);
			},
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
		finishLayout: () => {
			app.workspace.layoutReady = true;
			for (const callback of layoutCallbacks.splice(0)) callback();
		},
		setVisibility: (state: string) => {
			doc.visibilityState = state;
			domListeners.get("visibilitychange")?.();
		},
		removeFolder: (path: string) => folders.delete(path),
		addFolder: ensureFolder,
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
			syncFolders();
		},
		removeFile: (path: string) => {
			const index = files.findIndex((file) => file.path === path);
			if (index !== -1) files.splice(index, 1);
			contentByPath.delete(path);
			syncFolders();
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
			syncFolders();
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

test("暂不可用或布局就绪后部分可见的 Daily 保留旧分区，恢复为空目录才清理", { timeout: 5000 }, async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DailyInventoryIndex, buildDailyInventoryScopeKey } = await import("../src/services/DailyInventoryIndex");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const fixture = await createCoordinatorFixture([{ path: "Journal/Archive/2026-11-21.md", content: "- 09:00 kept", mtime: 1 }]);
	const path = "Journal/Archive/2026-11-21.md";
	const config = { folder: "Journal", format: "YYYY-MM-DD" };
	const store = new InMemoryMemoCatalogStore();
	const index = new DailyInventoryIndex();
	const catalog = new MemoCatalogService(store);
	const coordinator = new CatalogIndexCoordinator(fixture.app, catalog, new DiaryMemoParser(), async () => config, { dailyInventory: index });
	try {
		coordinator.start(fixture.owner); await coordinator.initialize(); await coordinator.waitForIdle();
		const app: App = fixture.app;
		const enumerate = t.mock.method(app.vault, "getMarkdownFiles", () => []);
		await coordinator.refreshLocalCatalog();
		assert.equal(index.hasScope(buildDailyInventoryScopeKey(config)), true);
		assert.equal(index.get(path)?.unconfirmed, true);
		assert.ok(await store.getFile(path));
		assert.equal(coordinator.captureDefaultFeedInventory(), null);
		await assert.rejects(coordinator.rebuildLocalCatalog());
		assert.ok(await store.getFile(path));
		enumerate.mock.restore();

		fixture.removeFile(path);
		const disk = t.mock.method(app.vault.adapter, "exists", async (candidate: string) => candidate === path);
		await coordinator.refreshLocalCatalog();
		assert.ok(await store.getFile(path));
		assert.equal(index.hasScope(buildDailyInventoryScopeKey(config)), true);
		assert.equal(index.get(path)?.unconfirmed, true);
		disk.mock.restore();
		fixture.removeFolder("Journal/Archive");
		const root = app.vault.getAbstractFileByPath("Journal");
		fixture.removeFolder("Journal");
		fixture.emitVaultEvent("delete", root);
		await coordinator.waitForIdle();
		await assert.rejects(coordinator.refreshPaths([path]));
		assert.ok(await store.getFile(path));
		assert.deepEqual(index.listPeriod("2026-11").map(entry => entry.sourcePath), [path]);

		const restored = fixture.addFolder("Journal");
		fixture.emitVaultEvent("create", restored);
		await coordinator.waitForIdle();
		assert.equal(index.hasScope(buildDailyInventoryScopeKey(config)), true);
		assert.deepEqual(await store.listFileHeaders(), []);
		assert.deepEqual(index.listPeriods(), []);
	} finally { fixture.unload(); }
});

for (const outcome of ["failure", "recreate", "scope-change"] as const) {
	test(`单条 Daily 删除探测等候期间保留分区并忽略过期结果：${outcome}`, { timeout: 5000 }, async t => {
		await ensureObsidianStub();
		const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
		const { DailyInventoryIndex, buildDailyInventoryScopeKey } = await import("../src/services/DailyInventoryIndex");
		const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
		const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
		const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
		const path = "Journal/2026-11-21.md";
		const fixture = await createCoordinatorFixture([{ path, content: "- 09:00 old", mtime: 1 }]);
		const store = new InMemoryMemoCatalogStore();
		const index = new DailyInventoryIndex();
		let config: { folder: string; format: string; template?: string } = { folder: "Journal", format: "YYYY-MM-DD" };
		const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store), new DiaryMemoParser(),
			async () => config, { dailyInventory: index, isDailyScopeCurrent: scope => buildDailyInventoryScopeKey(config) === scope });
		const app: App = fixture.app;
		const release = createDeferred<void>();
		const exists = t.mock.method(app.vault.adapter, "exists", async () => {
			await release.promise;
			if (outcome === "failure") throw new Error("disk probe failed");
			return false;
		});
		try {
			coordinator.start(fixture.owner);
			await coordinator.initialize();
			await coordinator.waitForIdle();
			assert.equal(exists.mock.callCount(), 0);
			const file = fixture.file(path);
			const refreshing = outcome === "failure" ? coordinator.refreshPaths([path]) : Promise.resolve();
			fixture.removeFile(path);
			fixture.emitVaultEvent("delete", file);
			assert.equal(index.get(path)?.unconfirmed, true);
			assert.ok(await store.getFile(path));
			assert.deepEqual(exists.mock.calls.map(call => call.arguments[0]), [path]);
			if (outcome === "scope-change") {
				config = { ...config, template: "Journal/template.md" };
				coordinator.invalidateDailyScope();
			}
			if (outcome !== "failure") {
				fixture.setFile(path, "- 10:00 recreated", 2);
				fixture.emitVaultEvent("create", fixture.file(path));
				await coordinator.waitForIdle();
			}
			release.resolve();
			await coordinator.waitForIdle();
			assert.equal(await Promise.race([refreshing.then(() => true), waitTimer(100, false)]), true);
			await Promise.resolve();
			assert.ok(await store.getFile(path));
			assert.equal(index.get(path)?.unconfirmed, outcome === "failure" ? true : undefined);
			assert.deepEqual((await store.query({ limit: 10 })).items.map(item => item.content),
				[outcome === "failure" ? "old" : "recreated"]);
		} finally { release.resolve(); fixture.unload(); }
	});
}

test("混合 Markdown 扩展名初次扫描、修改和重启后都能读全部笔记", { timeout: 5000 }, async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const { DailyInventoryIndex } = await import("../src/services/DailyInventoryIndex");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { IndexedDbMemoCatalogStore } = await import("../src/services/IndexedDbMemoCatalogStore");
	const { IDBFactory, IDBKeyRange } = await import("fake-indexeddb");
	const upperPath = "Journal/Archive/2026-11-21.MD";
	const lowerPath = "Journal/2026-11-20.md";
	const entries = [{ path: upperPath, content: "- 10:00 upper", mtime: 1 }, { path: lowerPath, content: "- 09:00 lower", mtime: 1 }];
	const factory = new IDBFactory();
	for (const scenario of ["listed-cold", "hidden-cold", "reopen"] as const) {
		const reopening = scenario === "reopen";
		const fixture = await createCoordinatorFixture(entries);
		fixture.file(upperPath)!.extension = "MD";
		const database = scenario === "listed-cold" ? "listed-extensions" : "mixed-extensions";
		const store = new IndexedDbMemoCatalogStore(database, { factory, keyRange: IDBKeyRange });
		const catalog = new MemoCatalogService(store);
		const index = new DailyInventoryIndex();
		const coordinator = new CatalogIndexCoordinator(fixture.app, catalog, new DiaryMemoParser(),
			async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), { dailyInventory: index });
		const app: App = fixture.app;
		const enumeration = app.vault.getMarkdownFiles.bind(app.vault);
		let listed = scenario !== "hidden-cold";
		const files = t.mock.method(app.vault, "getMarkdownFiles", () => enumeration().filter(file => listed || file.path !== upperPath));
		const exists = t.mock.method(app.vault.adapter, "exists");
		const read = new CatalogReadService({ catalog, getScanSnapshot: () => coordinator.getScanSnapshot(),
			captureDefaultFeedInventory: () => coordinator.captureDefaultFeedInventory() });
		try {
			coordinator.start(fixture.owner);
			await coordinator.initialize();
			await coordinator.waitForIdle();
			if (!listed) {
				assert.equal(coordinator.hasInventoryFailure(), false);
				assert.equal(index.get(upperPath)?.unconfirmed, true);
				assert.equal(fixture.inventoryCount(), 1);
				assert.ok(await store.getFile(lowerPath));
				assert.equal(await store.getFile(upperPath), null);
				listed = true;
				fixture.emitVaultEvent("create", fixture.file(upperPath));
				await coordinator.waitForIdle();
			}
			assert.equal(coordinator.captureDefaultFeedInventory()?.coverage, "full");
			assert.deepEqual((await read.readDailyAggregateSnapshot()).aggregates.map(item => item.logicalDate), ["2026-11-21", "2026-11-20"]);
			assert.equal(fixture.readCount(), reopening ? 0 : 2);
			if (scenario === "hidden-cold") {
				entries[0] = { ...entries[0]!, mtime: 2, content: "- 10:00 edited upper" };
				fixture.setFile(upperPath, entries[0].content, entries[0].mtime);
				fixture.emitVaultEvent("modify", fixture.file(upperPath));
				await coordinator.waitForIdle();
				assert.equal(fixture.readCount(), 3);
				assert.equal((await store.getFileRevisionBatch(upperPath))?.observations[0]?.content, "edited upper");
			}
			assert.equal(coordinator.getScanSnapshot().state, "idle");
			assert.equal(exists.mock.callCount(), 0);
		} finally { files.mock.restore(); exists.mock.restore(); fixture.unload(); }
	}
});

test("父目录一次跨月改名后原路径退出，新路径和月份同时发布", { timeout: 5000 }, async () => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DailyInventoryIndex } = await import("../src/services/DailyInventoryIndex");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const oldFolder = "Journal/2026/10", newFolder = "Journal/2026/11";
	const before = oldFolder + "/21.md", after = newFolder + "/21.md";
	const fixture = await createCoordinatorFixture([{ path: before, content: "- 09:00 moved", mtime: 1 }]);
	const store = new InMemoryMemoCatalogStore();
	const index = new DailyInventoryIndex();
	const changes: string[][] = [];
	const coordinator = new CatalogIndexCoordinator(fixture.app, new MemoCatalogService(store), new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY/MM/DD" }), {
			dailyInventory: index,
			onDailyPeriodsChanged: (periods, kind) => {
				if (kind === "changed") {
					assert.deepEqual(index.listPeriods(), ["2026-11"]);
					changes.push([...periods].sort());
				}
			},
		});
	try {
		coordinator.start(fixture.owner); await coordinator.initialize(); await coordinator.waitForIdle();
		fixture.renameFile(before, after, 2);
		fixture.removeFolder(oldFolder);
		const app: App = fixture.app;
		app.vault.getMarkdownFiles();
		const scans = fixture.inventoryCount();
		fixture.emitVaultEvent("rename", app.vault.getAbstractFileByPath(newFolder), oldFolder);
		await coordinator.waitForIdle();
		assert.equal(fixture.inventoryCount(), scans);
		assert.deepEqual(changes, [["2026-10", "2026-11"]]);
		assert.deepEqual((await store.listFileHeaders()).map(header => [header.sourcePath, header.logicalDate]), [[after, "2026-11-21"]]);
	} finally { fixture.unload(); }
});

test("同月父目录改名时磁盘先可见，新路径确认前保留原分区和清单", { timeout: 5000 }, async t => {
	await ensureObsidianStub();
	const { CatalogIndexCoordinator } = await import("../src/services/CatalogIndexCoordinator");
	const { DailyInventoryIndex } = await import("../src/services/DailyInventoryIndex");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { MemoCatalogService } = await import("../src/services/MemoCatalogService");
	const { InMemoryMemoCatalogStore } = await import("../src/services/MemoCatalogStore");
	const oldFolder = "Journal/Before", newFolder = "Journal/After";
	const before = oldFolder + "/2026-11-21.md", after = newFolder + "/2026-11-21.md";
	const body = "- 09:00 only source";
	const fixture = await createCoordinatorFixture([{ path: before, content: body, mtime: 1 }]);
	const app: App = fixture.app;
	const index = new DailyInventoryIndex();
	const store = new InMemoryMemoCatalogStore();
	const coordinator = new CatalogIndexCoordinator(app, new MemoCatalogService(store), new DiaryMemoParser(),
		async () => ({ folder: "Journal", format: "YYYY-MM-DD" }), { dailyInventory: index });
	try {
		coordinator.start(fixture.owner); await coordinator.initialize(); await coordinator.waitForIdle();
		fixture.removeFile(before);
		fixture.removeFolder(oldFolder);
		const destination = fixture.addFolder(newFolder);
		app.vault.getMarkdownFiles();
		const disk = t.mock.method(app.vault.adapter, "exists", async (path: string) => path === after);
		fixture.emitVaultEvent("rename", destination, oldFolder);
		await coordinator.waitForIdle();
		assert.deepEqual(index.listPeriod("2026-11").map(entry => entry.sourcePath), [before]);
		assert.ok(await store.getFile(before));
		disk.mock.restore();

		fixture.setFile(after, body, 2);
		fixture.emitVaultEvent("create", fixture.file(after));
		await coordinator.waitForIdle();
		assert.deepEqual(index.listPeriod("2026-11").map(entry => entry.sourcePath), [after]);
		assert.deepEqual((await store.listFileHeaders()).map(header => header.sourcePath), [after]);
	} finally { fixture.unload(); }
});
