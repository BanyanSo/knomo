import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { TFile } from "obsidian";

import {
	MONTHLY_PROJECTION_CHECKPOINT_META_KEY,
	MonthlyProjectionCoordinator,
} from "../src/services/MonthlyProjectionCoordinator";
import { MonthlyProjectionInputBuilder } from "../src/services/MonthlyProjectionInputBuilder";
import { CATALOG_CHECKPOINT_META_KEY, CATALOG_LAST_FULL_AUDIT_META_KEY, CatalogIndexCoordinator } from "../src/services/CatalogIndexCoordinator";
import { canonicalJson } from "../src/services/CanonicalJson";
import { buildDailyInventoryScopeKey, DailyInventoryIndex } from "../src/services/DailyInventoryIndex";
import type { MonthlyProjectionSettings } from "../src/services/MonthlyProjection";
import { CATALOG_PARSER_VERSION, DiaryMemoParser } from "../src/services/DiaryMemoParser";
import { IndexedDbMemoCatalogStore } from "../src/services/IndexedDbMemoCatalogStore";
import { InMemoryMemoCatalogStore, type MemoCatalogStore } from "../src/services/MemoCatalogStore";
import { SelfWriteTracker } from "../src/services/SelfWriteTracker";
import { LowPriorityWorkQueue } from "../src/services/LowPriorityWorkQueue";
import type { LowPriorityWorkRunner } from "../src/services/LowPriorityWorkQueue";
import { InMemoryVault } from "./helpers/InMemoryVault";
import { buildMonthlyProjection, MONTHLY_OUTPUT_RULE_VERSION } from "../src/services/MonthlyProjection";
import { buildCatalogPartition, MemoCatalogService } from "../src/services/MemoCatalogService";
import type { CatalogCheckpoint } from "../src/types/catalog";
import { hashText } from "../src/utils/hash";

const MONTHLY_PATH = "Memos/2026-08.md";

test("startup replaces version 19 fence observations and the historical Monthly without editing the Daily", async () => {
	const logicalDate = "2026-07-01", period = "2026-07", sourcePath = `Daily/${logicalDate}.md`;
	const source = ["```text", "```ts", "## Memos", "- 09:00 example", "```", "## Memos", "- 10:00 real", ""].join("\r\n");
	const bytes = Buffer.from(source);
	const sourceRevision = createHash("sha256").update(bytes).digest("hex");
	const parserVersion = 19;
	const store = new IndexedDbMemoCatalogStore("fence-upgrade", { factory: new IDBFactory(), keyRange: IDBKeyRange });
	const dailyInventory = new DailyInventoryIndex();
	const f = createFixture({ [sourcePath]: source }, () => true, { dailyInventory, checkpointStore: store });
	const dailyFile = f.replica.app.vault.getAbstractFileByPath(sourcePath);
	assert.ok(dailyFile instanceof TFile);
	const { mtime, size } = dailyFile.stat;
	const dailyScopeKey = buildDailyInventoryScopeKey({ folder: "Daily", format: "YYYY-MM-DD" });
	const settingsFingerprint = hashText(JSON.stringify({ scope: dailyScopeKey, parserVersion }));
	// 旧解析只收录示例。保留它在原始 Daily 中的行号及源摘要。
	const { observations } = new DiaryMemoParser().parseRevision({ sourcePath, logicalDate, sourceRevision,
		content: "\n\n## Memos\n- 09:00 example" });
	const archive = await buildMonthlyProjection({ period, settings: f.settings, observations });
	await f.replica.app.vault.create(archive.path, archive.content);
	const legacyDigest = createHash("sha256").update(canonicalJson({
		outputRuleVersion: MONTHLY_OUTPUT_RULE_VERSION, parserVersion, period,
		daily: { scope: dailyScopeKey, files: [{ sourcePath, logicalDate, sourceRevision }] },
		monthly: f.settings, targetPath: archive.path,
	})).digest("hex");
	const stamp = Date.now();
	try {
		await store.replaceFilePartition(buildCatalogPartition({ inventory: { sourcePath, logicalDate, mtime, size },
			sourceRevision, observations, parserVersion, settingsFingerprint, auditedAt: stamp }));
		await store.setMeta<CatalogCheckpoint>(CATALOG_CHECKPOINT_META_KEY, {
			settingsFingerprint, parserVersion, pendingPaths: [], fullAudit: false,
			completedFileCount: 1, totalFileCount: 1, startedAt: stamp, updatedAt: stamp,
		});
		await store.setMeta(CATALOG_LAST_FULL_AUDIT_META_KEY, stamp);
		await store.setMeta(MONTHLY_PROJECTION_CHECKPOINT_META_KEY, {
			dailyScopeKey, renderFingerprint: JSON.stringify({ outputRuleVersion: MONTHLY_OUTPUT_RULE_VERSION, settings: f.settings }),
			discoveryPending: false, pending: [], metadata: { [period]: { sourceDigest: legacyDigest, outputHash: archive.outputHash } },
		});
		assert.deepEqual((await store.query({ limit: 10 })).items.map(item => item.content), ["example"]);
		store.close();

		const { catalog, stop } = startCatalogForMonthly(f, store, dailyInventory);
		try {
			await catalog.initialize();
			await catalog.waitForIdle();
			assert.equal((await store.getCoverage()).kind, "complete");
			assert.deepEqual((await store.query({ limit: 10 })).items.map(item => item.content), ["real"]);
			assert.equal((await store.count({ text: "example" })).count, 0);
			assert.equal((await store.count({ text: "real" })).count, 1);
			const partition = await store.getFile(sourcePath);
			assert.ok(partition && partition.parserVersion === CATALOG_PARSER_VERSION && partition.parserVersion > parserVersion);
			assert.equal(partition.sourceRevision, sourceRevision);

			await f.coordinator.initialize();
			assert.equal((await f.coordinator.run(true)).failed, 0);
			const output = f.replica.read(archive.path)!;
			assert.match(output, /^- 10:00 real$/mu);
			assert.doesNotMatch(output, /example/u);
			assert.deepEqual(Buffer.from(await f.replica.app.vault.readBinary(dailyFile)), bytes);
			assert.deepEqual({ mtime: dailyFile.stat.mtime, size: dailyFile.stat.size }, { mtime, size });
		} finally { stop(); }
	} finally { store.close(); }
});

for (const clearedCatalog of [false, true]) test(`输出规则升级独立调度历史月份，Catalog 清空保留 checkpoint：${clearedCatalog}`, async () => {
	const store = new InMemoryMemoCatalogStore();
	const catalog = new MemoCatalogService(store);
	const initial = {
		"Daily/2026-06-01.md": "- 09:00 June\n",
		"Daily/2026-07-01.md": "-   09:00 ^main\n\t> July\n",
		"Daily/2026-08-01.md": "- 09:00 August\n",
		"Memos/2026-07.md": "<!-- knomo:monthly-archive -->\n\n-   09:00 ^main\n\t> July\n",
		"Memos/2026-05.md": "<!-- knomo:monthly-archive -->\nold empty month\n",
		"Memos/2026-04.md": "# User file\nkeep\n",
	};
	const listCatalogPeriods = async () => (await catalog.listDailyAggregates()).map(row => row.logicalDate.slice(0, 7));
	const f = createFixture(initial, () => true, { checkpointStore: store, listCatalogPeriods });
	const configuration = await f.inputBuilder.getConfigurationSnapshot();
	assert.equal(JSON.parse(configuration.renderFingerprint).outputRuleVersion, MONTHLY_OUTPUT_RULE_VERSION);
	await store.setMeta(MONTHLY_PROJECTION_CHECKPOINT_META_KEY, {
		dailyScopeKey: configuration.dailyScopeKey, renderFingerprint: JSON.stringify(f.settings), discoveryPending: false,
		pending: [], metadata: { "2026-07": { sourceDigest: "old", outputHash: createHash("sha256").update(initial["Memos/2026-07.md"]).digest("hex") } },
	});
	if (clearedCatalog) await store.clear([MONTHLY_PROJECTION_CHECKPOINT_META_KEY]);
	const built: string[] = [];
	const build = f.inputBuilder.build.bind(f.inputBuilder);
	f.inputBuilder.build = async (...args) => { built.push(args[0]); return build(...args); };
	await f.coordinator.initialize();
	await f.coordinator.run(true);
	assert.deepEqual(built.sort(), ["2026-05", "2026-06", "2026-07", "2026-08"]);
	assert.match(f.replica.read("Memos/2026-07.md")!, /- 09:00 \^main\n  > July/u);
	assert.match(f.replica.read("Memos/2026-06.md")!, /June/u);
	assert.ok(f.replica.read("Memos/2026-05.md"), "普通重建不删除已有合法 Monthly");
	assert.equal(f.replica.read("Memos/2026-04.md"), initial["Memos/2026-04.md"]);
	for (const path of Object.keys(initial).filter(path => path.startsWith("Daily/"))) assert.equal(f.replica.read(path), initial[path as keyof typeof initial]);
	const restarted = createFixture(f.replica.snapshot(), () => true, { checkpointStore: store, listCatalogPeriods });
	const rebuilt: string[] = [];
	const restartBuild = restarted.inputBuilder.build.bind(restarted.inputBuilder);
	restarted.inputBuilder.build = async (...args) => { rebuilt.push(args[0]); return restartBuild(...args); };
	let writes = 0;
	const process = restarted.replica.app.vault.process.bind(restarted.replica.app.vault);
	restarted.replica.app.vault.process = async (...args) => { writes++; return process(...args); };
	await restarted.coordinator.initialize();
	await restarted.coordinator.run(true);
	assert.deepEqual(rebuilt, []);
	assert.equal(writes, 0);
});

test("输出规则升级遇到历史 Daily 不可读时保留旧 Monthly，显式重试后收敛", async () => {
	const store = new InMemoryMemoCatalogStore();
	const old = "<!-- knomo:monthly-archive -->\nold July\n";
	const f = createFixture({ "Daily/2026-07-01.md": "- 09:00 July\n", "Memos/2026-07.md": old }, () => true,
		{ checkpointStore: store, listCatalogPeriods: async () => [] });
	const configuration = await f.inputBuilder.getConfigurationSnapshot();
	await store.setMeta(MONTHLY_PROJECTION_CHECKPOINT_META_KEY, { dailyScopeKey: configuration.dailyScopeKey,
		renderFingerprint: JSON.stringify(f.settings), discoveryPending: false, pending: [], metadata: {} });
	const read = f.replica.app.vault.readBinary.bind(f.replica.app.vault);
	let unavailable = true;
	f.replica.app.vault.readBinary = async file => {
		if (unavailable && file.path.startsWith("Daily/")) throw new Error("Daily unavailable");
		return read(file);
	};
	await f.coordinator.initialize();
	await f.coordinator.run(true);
	assert.equal(f.replica.read("Memos/2026-07.md"), old);
	assert.equal(f.coordinator.getProjectionState(), "stale");
	unavailable = false;
	await f.coordinator.run(true);
	assert.match(f.replica.read("Memos/2026-07.md")!, /- 09:00 July/u);
	assert.equal(f.coordinator.getProjectionState(), "ready");
});

test("历史核验期间的 Catalog settle 共用文件读取，当前月先进入调度", async () => {
	const fixture = createFixture({
		"Daily/2026-08-01.md": "- 09:00 current\n",
		...Object.fromEntries(["01", "02", "03"].map(month => [
			`Memos/2026-${month}.md`, "<!-- knomo:monthly-archive -->\nprevious\n",
		])),
	});
	const entered = deferred(), release = deferred();
	const read = fixture.replica.app.vault.readBinary;
	let historyReads = 0, scheduled = 0;
	fixture.replica.app.workspace.containerEl.win.setTimeout = (() => ++scheduled) as unknown as typeof window.setTimeout;
	fixture.replica.app.vault.readBinary = async file => {
		if (file.path !== "Daily/2026-08-01.md" && file.path !== MONTHLY_PATH && ++historyReads === 1) {
			entered.resolve(); await release.promise;
		}
		return read(file);
	};
	const starting = fixture.coordinator.initialize();
	await entered.promise;
	const settled = fixture.coordinator.handleCatalogSettled();
	try {
		assert.ok(scheduled > 0, "历史核验尚未完成时，当前月已安排调度");
		assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });
		assert.match(fixture.replica.read(MONTHLY_PATH) ?? "", /current/u);
	} finally { release.resolve(); }
	await Promise.all([starting, settled]);
	assert.equal(historyReads, 3);
	assert.equal((fixture.coordinator as unknown as { pendingPeriods: Set<string> }).pendingPeriods.has("2026-08"), false,
		"扫描期间已校验并提交的当前月沿用本次提交结果");
});

test("等价配置通知沿用历史核验，同批 settle 可独立触发 Daily fallback", async () => {
	const fixture = createFixture({
		"Memos/2026-07.md": "<!-- knomo:monthly-archive -->\nprevious\n",
		"Daily/2026-06-01.md": "- 09:00 historical\n",
	}, () => true, { listCatalogPeriods: async () => { throw new Error("Catalog partial"); } });
	const entered = deferred(), release = deferred();
	const read = fixture.replica.app.vault.readBinary;
	let reads = 0;
	fixture.replica.app.vault.readBinary = async file => {
		reads++; entered.resolve(); await release.promise; return read(file);
	};
	const starting = fixture.coordinator.initialize();
	await entered.promise;
	await fixture.coordinator.handleConfigurationChanged();
	const settled = fixture.coordinator.handleCatalogSettled();
	release.resolve();
	await Promise.all([starting, settled]);
	assert.equal(reads, 1);
	assert.equal((fixture.coordinator as unknown as { discoveryPending: boolean }).discoveryPending, false);
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 3, failed: 0 });
	assert.match(fixture.replica.read("Memos/2026-06.md") ?? "", /historical/u);
});

for (const change of ["stop", "configuration"] as const) {
	test(`历史核验在 ${change} 后停止后续旧文件读取`, async () => {
		const fixture = createFixture(Object.fromEntries(["01", "02", "03"].map(month => [
			`Memos/2026-${month}.md`, "<!-- knomo:monthly-archive -->\nprevious\n",
		])));
		const entered = deferred(), release = deferred();
		const read = fixture.replica.app.vault.readBinary;
		let reads = 0;
		fixture.replica.app.vault.readBinary = async file => {
			if (++reads === 1) { entered.resolve(); await release.promise; }
			return read(file);
		};
		const starting = fixture.coordinator.initialize();
		await entered.promise;
		let changed = Promise.resolve();
		if (change === "stop") (fixture.coordinator as unknown as { stop(): void }).stop();
		else {
			fixture.settings.monthlyDateOrder = "desc";
			changed = fixture.coordinator.handleConfigurationChanged();
		}
		release.resolve();
		await Promise.all([starting, changed]);
		assert.equal(reads, change === "stop" ? 1 : 4);
	});
}

test("历史归档核验经低优先级队列，读取失败后由正常投影恢复", async () => {
	const priorities: number[] = [];
	const fixture = createFixture({
		"Memos/2026-07.md": "<!-- knomo:monthly-archive -->\nprevious\n",
	}, () => true, { workQueue: {
		signal: new AbortController().signal,
		run: async (priority, action) => { priorities.push(priority); return action(); },
	} });
	const read = fixture.replica.app.vault.readBinary;
	let fail = true;
	fixture.replica.app.vault.readBinary = async file => {
		if (fail) throw new Error("temporary I/O failure");
		return read(file);
	};
	await fixture.coordinator.initialize();
	assert.deepEqual(priorities, [40]);
	fail = false;
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 2, failed: 0 });
	assert.doesNotMatch(fixture.replica.read("Memos/2026-07.md")!, /previous/u);
	assert.equal((fixture.coordinator as unknown as { discoveryPending: boolean }).discoveryPending, false);
});

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>(yes => { resolve = yes; });
	return { promise, resolve };
}

function startRegisteredEvents(f: ReturnType<typeof createFixture>) {
	const events = new Map<string, (...args: unknown[]) => void>();
	const cleanups: Array<() => void> = [];
	const timers = new Map<number, () => void>();
	let timerId = 0;
	f.replica.app.vault.on = ((name: string, callback: (...args: unknown[]) => void) => {
		events.set(name, callback); return {};
	}) as never;
	f.replica.app.workspace.containerEl.win.setTimeout = ((run: () => void) => { timers.set(++timerId, run); return timerId; }) as never;
	f.replica.app.workspace.containerEl.win.clearTimeout = ((id: number) => timers.delete(id)) as never;
	f.coordinator.start({ registerEvent() {}, registerDomEvent() {}, register: (cleanup: () => void) => cleanups.push(cleanup) } as never);
	return { events, timers, stop: () => cleanups.forEach(cleanup => cleanup()),
		settle: async () => {
			await new Promise<void>(resolve => setImmediate(resolve));
			await (f.coordinator as unknown as { running: Promise<unknown> | null }).running?.catch(() => undefined);
			await new Promise<void>(resolve => setImmediate(resolve));
		} };
}

test("有效 checkpoint 重启时启动 create 只做内容核验，真正新增和同 stat 的离线修改仍投影", async () => {
	const checkpointStore = new InMemoryMemoCatalogStore();
	const dailyPath = "Daily/2026-07-01.md";
	const initial = createFixture({
		[dailyPath]: "- 09:00 before\n",
		"Daily/2026-08-01.md": "- 09:00 current\n",
	}, () => true, { checkpointStore });
	await initial.coordinator.initialize();
	await initial.coordinator.run(true);

	for (const changed of [false, true]) {
		let allowed = false;
		const f = createFixture(initial.replica.snapshot(), () => allowed, {
			checkpointStore, listCatalogPeriods: async () => { throw new Error("Catalog unavailable"); },
		});
		const workspace = f.replica.app.workspace;
		const layoutCallbacks: Array<() => void> = [];
		workspace.layoutReady = false;
		workspace.onLayoutReady = callback => { layoutCallbacks.push(callback); };
		const h = startRegisteredEvents(f);
		const built: string[] = [];
		const build = f.inputBuilder.build.bind(f.inputBuilder);
		f.inputBuilder.build = async (...args) => { built.push(args[0]); return build(...args); };
		const read = f.replica.app.vault.readBinary.bind(f.replica.app.vault);
		const archiveReads: string[] = [];
		f.replica.app.vault.readBinary = async file => {
			if (file.path.startsWith("Memos/")) archiveReads.push(file.path);
			if (file.path === MONTHLY_PATH) await f.coordinator.handleCatalogPeriodsChanged(["2026-07"], "verify-sources");
			return read(file);
		};
		try {
			const file = f.replica.app.vault.getAbstractFileByPath(dailyPath);
			assert.ok(file instanceof TFile);
			if (changed) {
				const stat = { ...file.stat };
				f.replica.replace(dailyPath, "- 09:00 after!\n");
				Object.assign(file.stat, stat);
				assert.deepEqual(file.stat, stat);
				await f.replica.app.vault.create("Daily/2026-06-01.md", "- 10:00 arrived before layout\n");
			}
			for (const path of Object.keys(f.replica.snapshot())) {
				h.events.get("create")?.(f.replica.app.vault.getAbstractFileByPath(path));
			}
			await f.coordinator.handleCatalogPeriodsChanged(["2026-07"], "verify-sources");
			allowed = true;
			workspace.layoutReady = true;
			for (const callback of layoutCallbacks) callback();
			await f.coordinator.initialize();
			await f.coordinator.run(true);
			if (!changed) assert.deepEqual(archiveReads, [MONTHLY_PATH, "Memos/2026-07.md"]);
			await f.coordinator.handleCatalogPeriodsChanged(["2026-07"], "verify-sources");
			assert.deepEqual(await f.coordinator.run(true), { projected: 0, failed: 0 });
			assert.deepEqual(built, changed ? ["2026-07", "2026-06"] : []);
			assert.match(f.replica.read("Memos/2026-07.md")!, changed ? /after!/u : /before/u);
			assert.equal(f.coordinator.getProjectionState(), "ready");

			if (changed) {
				assert.match(f.replica.read("Memos/2026-06.md")!, /arrived before layout/u);
				const created = await f.replica.app.vault.create("Daily/2026-05-01.md", "- 10:00 arrived after layout\n");
				h.events.get("create")!(created);
				await h.settle();
				await f.coordinator.run(true);
				assert.deepEqual(built, ["2026-07", "2026-06", "2026-05"]);
				assert.match(f.replica.read("Memos/2026-05.md")!, /arrived after layout/u);
			}
		} finally { h.stop(); }
	}
});

for (const vaultEvent of [true, false]) test(`读取 checkpoint 期间新增历史月后仍建立归档，Vault 事件：${vaultEvent}`, async () => {
	const checkpointStore = new InMemoryMemoCatalogStore();
	const seed = createFixture({ "Daily/2026-08-01.md": DAILY_A }, () => true, { checkpointStore });
	await seed.coordinator.initialize();
	await seed.coordinator.run(true);
	const f = createFixture(seed.replica.snapshot(), () => true, { checkpointStore });
	const h = startRegisteredEvents(f);
	const entered = deferred(), release = deferred();
	const getMeta = checkpointStore.getMeta.bind(checkpointStore);
	checkpointStore.getMeta = async <T>(key: string) => {
		const checkpoint = await getMeta<T>(key);
		if (key === MONTHLY_PROJECTION_CHECKPOINT_META_KEY) {
			entered.resolve();
			await release.promise;
		}
		return checkpoint;
	};
	const starting = f.coordinator.initialize();
	try {
		await entered.promise;
		const file = await f.replica.app.vault.create("Daily/2026-07-01.md", "- 09:00 arrived during checkpoint\n");
		if (vaultEvent) h.events.get("create")!(file);
		else await f.inputBuilder.updateDailyFile(file); // 模拟 Catalog 已更新共享清单。
		await f.coordinator.handleCatalogPeriodsChanged(["2026-07"], "verify-sources");
		await h.settle();
		release.resolve();
		await starting;
		const saved = await getMeta<{ pending: Array<{ period: string; priority: number }> }>(MONTHLY_PROJECTION_CHECKPOINT_META_KEY);
		assert.deepEqual(saved?.pending.map(({ period, priority }) => ({ period, priority })), [
			{ period: "2026-07", priority: vaultEvent ? 0 : 1 },
		]);
		assert.equal(f.coordinator.getProjectionState(), "stale");
		assert.deepEqual(await f.coordinator.run(), { projected: 1, failed: 0 });
		assert.match(f.replica.read("Memos/2026-07.md") ?? "", /arrived during checkpoint/u);
		assert.equal(f.coordinator.getProjectionState(), "ready");
	} finally {
		release.resolve();
		await starting;
		h.stop();
	}
});

test("Catalog 补齐通知合并普通 pending，并唤醒因读取失败暂停的 Monthly", async () => {
	const dailyPath = "Daily/2026-08-01.md";
	const f = createFixture({ [dailyPath]: "- 09:00 before\n" });
	await f.coordinator.initialize();
	await f.coordinator.run();
	const original = f.replica.read(MONTHLY_PATH);
	let readable = false, archiveReads = 0;
	const read = f.replica.app.vault.readBinary;
	f.replica.app.vault.readBinary = async file => {
		if (file.path === MONTHLY_PATH) archiveReads++;
		if (!readable && file.path === dailyPath) throw new Error("Daily sync pending");
		return read(file);
	};
	f.replica.replace(dailyPath, "- 09:00 recovered\n");
	await f.coordinator.invalidateChangedPeriods(["2026-08"]);
	await f.coordinator.handleCatalogPeriodsChanged(["2026-08"], "verify-sources");
	assert.equal(archiveReads, 0);
	assert.deepEqual(await f.coordinator.run(), { projected: 0, failed: 0 });
	assert.equal(f.replica.read(MONTHLY_PATH), original);
	assert.equal(f.coordinator.getProjectionState(), "stale");

	readable = true;
	assert.deepEqual(await f.coordinator.run(), { projected: 0, failed: 0 });
	await f.coordinator.handleCatalogPeriodsChanged(["2026-08"], "verify-sources");
	assert.deepEqual(await f.coordinator.run(), { projected: 1, failed: 0 });
	assert.match(f.replica.read(MONTHLY_PATH) ?? "", /recovered/u);
	assert.equal(f.coordinator.getProjectionState(), "ready");
});

test("晚补齐八个 Catalog 分区只核验一次已收敛的月份，后续批次仍可触发核验", async () => {
	const paths = Array.from({ length: 9 }, (_, index) => `Daily/2026-07-0${index + 1}.md`);
	const store = new InMemoryMemoCatalogStore();
	const f = createFixture(Object.fromEntries(paths.map(path => [path, DAILY_A])), () => true, { checkpointStore: store });
	await f.coordinator.initialize();
	await f.coordinator.run();
	const archive = f.replica.read("Memos/2026-07.md");
	let dailyReads = 0, archiveReads = 0;
	let unreadable: string | null = null;
	const read = f.replica.app.vault.readBinary;
	f.replica.app.vault.readBinary = async file => {
		if (file.path.startsWith("Daily/")) dailyReads++;
		if (file.path === "Memos/2026-07.md") archiveReads++;
		if (file.path === unreadable) throw new Error("Daily sync pending");
		return read(file);
	};
	const catalogApp = {
		...f.replica.app,
		vault: { ...f.replica.app.vault, on: () => ({}) },
		workspace: { layoutReady: true, containerEl: {
			doc: { visibilityState: "visible" }, win: { setTimeout, clearTimeout },
		} },
	} as unknown as typeof f.replica.app;
	const cleanups: Array<() => void> = [];
	const notifications: Promise<void>[] = [];
	const catalog = new CatalogIndexCoordinator(catalogApp, new MemoCatalogService(store),
		new DiaryMemoParser(async bytes => createHash("sha256").update(bytes).digest("hex")),
		async () => ({ folder: "Daily", format: "YYYY-MM-DD" }), {
			sliceBudgetMs: 0,
			onDailyPeriodsChanged: (periods, change) => {
				notifications.push(f.coordinator.handleCatalogPeriodsChanged(periods, change));
			},
		});
	catalog.start({ registerEvent() {}, registerDomEvent() {}, register: (callback: () => void) => cleanups.push(callback) } as never);
	try {
		await catalog.initialize();
		await catalog.waitForIdle();
		assert.equal(notifications.length, 0);
		dailyReads = 0;
		for (const path of paths.slice(1)) await store.deleteFilePartition(path);
		await catalog.refreshLocalCatalog();
		await Promise.all(notifications);
		assert.equal((await store.getCoverage()).kind, "complete");
		assert.equal(dailyReads, 17, "8 次分区读取 + 9 次整月核验读取");
		assert.equal(archiveReads, 1);
		assert.equal(notifications.length, 1);
		assert.deepEqual(await f.coordinator.run(), { projected: 0, failed: 0 });
		assert.equal(f.replica.read("Memos/2026-07.md"), archive);

		const changedPath = paths[0]!;
		f.replica.replace(changedPath, "- 09:00 later edit\n");
		await store.deleteFilePartition(changedPath);
		await catalog.refreshLocalCatalog();
		await Promise.all(notifications);
		assert.equal(notifications.length, 2);
		assert.deepEqual(await f.coordinator.run(), { projected: 1, failed: 0 });
		assert.match(f.replica.read("Memos/2026-07.md") ?? "", /later edit/u);

		const recoveringPath = paths[1]!;
		const recoveredContent = "- 09:00 recovered after header refresh\n";
		f.replica.replace(recoveringPath, recoveredContent);
		await catalog.refreshLocalCatalog();
		await Promise.all(notifications);
		unreadable = recoveringPath;
		assert.deepEqual(await f.coordinator.run(), { projected: 0, failed: 0 });
		assert.equal(f.coordinator.getProjectionState(), "stale");

		unreadable = null;
		f.replica.replace(recoveringPath, recoveredContent);
		await catalog.refreshLocalCatalog();
		await Promise.all(notifications);
		assert.deepEqual(await f.coordinator.run(), { projected: 1, failed: 0 });
		assert.match(f.replica.read("Memos/2026-07.md") ?? "", /recovered after header refresh/u);
		assert.equal(f.coordinator.getProjectionState(), "ready");
	} finally { cleanups.forEach(cleanup => cleanup()); }
});

test("已确认的 Daily 清单独立于 Catalog 分区清理失败，两个旧月份都自动更新", async () => {
	const july = "Daily/2026-07-01.md";
	const august = "Daily/2026-08-01.md";
	const julyArchive = "Memos/2026-07.md";
	const store = new InMemoryMemoCatalogStore();
	const dailyInventory = new DailyInventoryIndex();
	const f = createFixture({ [july]: "- 09:00 July removed\n", [august]: "- 09:00 August removed\n" },
		() => true, { checkpointStore: store, dailyInventory });
	const h = startRegisteredEvents(f);
	const { catalog, notices, stop } = startCatalogForMonthly(f, store, dailyInventory);
	try {
		await catalog.initialize();
		await catalog.waitForIdle();
		await f.coordinator.initialize();
		await f.coordinator.run();
		assert.match(f.replica.read(julyArchive) ?? "", /July removed/u);
		const augustBefore = f.replica.read(MONTHLY_PATH);
		assert.match(augustBefore ?? "", /August removed/u);
		h.timers.clear();

		f.replica.remove(july);
		f.replica.remove(august);
		const deletePartition = store.deleteFilePartition.bind(store);
		store.deleteFilePartition = async (path, signal) => {
			if (path === august) throw new Error("second partition deletion failed");
			return deletePartition(path, signal);
		};
		const result = await catalog.refreshLocalCatalog();
		assert.equal(result.deleted, 1);
		assert.equal(result.failed, 1);
		assert.match(result.errors[0] ?? "", /second partition deletion failed/u);
		assert.ok(await store.getFile(august));
		assert.deepEqual(notices, [{ periods: ["2026-08", "2026-07"], change: "changed" }]);
		await runScheduledMonthly(h);
		assert.ok(f.replica.read(julyArchive)?.includes("knomo:monthly-archive"));
		assert.doesNotMatch(f.replica.read(julyArchive)!, /July removed/u);
		assert.doesNotMatch(f.replica.read(MONTHLY_PATH)!, /August removed/u);
	} finally { stop(); h.stop(); }
});

test("Catalog 重读同字节的 Daily 后自动唤醒因源不可读暂停的 Monthly", async () => {
	const edited = "Daily/2026-08-01.md";
	const recovering = "Daily/2026-08-02.md";
	const store = new InMemoryMemoCatalogStore();
	const dailyInventory = new DailyInventoryIndex();
	const f = createFixture({ [edited]: DAILY_A, [recovering]: DAILY_B }, () => true, { checkpointStore: store, dailyInventory });
	const h = startRegisteredEvents(f);
	const read = f.replica.app.vault.readBinary;
	let unavailable = false;
	f.replica.app.vault.readBinary = async file => {
		if (unavailable && file.path === recovering) throw new Error("Daily temporarily unreadable");
		return read(file);
	};
	const { catalog, notices, stop } = startCatalogForMonthly(f, store, dailyInventory);
	try {
		await catalog.initialize();
		await catalog.waitForIdle();
		await f.coordinator.initialize();
		await f.coordinator.run();
		const before = f.replica.read(MONTHLY_PATH);
		const sourceBefore = await store.getFile(recovering);
		assert.ok(before && sourceBefore);
		h.timers.clear();

		unavailable = true;
		f.replica.replace(edited, "- 09:00 updated after recovery\n");
		assert.equal((await catalog.refreshLocalCatalog()).failed, 0, "普通刷新仅重读已编辑文件");
		await catalog.refreshPaths([recovering]);
		await catalog.waitForIdle();
		assert.equal(catalog.getScanSnapshot().failedFileCount, 1);
		await runScheduledMonthly(h);
		assert.equal(f.replica.read(MONTHLY_PATH), before);
		assert.equal(f.coordinator.getProjectionState(), "stale");
		assert.equal(h.timers.size, 1, "仅为正文读错安排一次延迟补试");

		unavailable = false;
		notices.length = 0;
		assert.equal((await catalog.refreshLocalCatalog()).failed, 0);
		assert.deepEqual(await store.getFile(recovering), sourceBefore);
		assert.deepEqual(notices, [{ periods: ["2026-08"], change: "source-readable" }]);
		await runScheduledMonthly(h);
		assert.match(f.replica.read(MONTHLY_PATH) ?? "", /updated after recovery/u);
		assert.match(f.replica.read(MONTHLY_PATH) ?? "", /ambiguous memo/u);
		assert.equal(f.coordinator.getProjectionState(), "ready");

		notices.length = 0;
		await store.setMeta(CATALOG_LAST_FULL_AUDIT_META_KEY, null);
		await catalog.refreshLocalCatalog();
		assert.deepEqual(notices, []);
		assert.equal(h.timers.size, 0);
	} finally { stop(); h.stop(); }
});

test("Monthly 接收 Catalog 通知时保存待办失败，延迟重试并在卸载后停止", async () => {
	const path = "Daily/2026-08-01.md";
	const store = new InMemoryMemoCatalogStore();
	const f = createFixture({ [path]: DAILY_A }, () => true, { checkpointStore: store });
	const h = startRegisteredEvents(f);
	const win = f.replica.app.workspace.containerEl.win;
	const schedule = win.setTimeout;
	const delays: number[] = [];
	win.setTimeout = ((callback: () => void, delay: number) => {
		delays.push(delay);
		return schedule(callback, delay);
	}) as typeof win.setTimeout;
	try {
		await f.coordinator.initialize();
		await f.coordinator.run();
		h.timers.clear();
		delays.length = 0;
		const before = f.replica.read(MONTHLY_PATH);
		const save = store.setMeta.bind(store);
		let unavailable = true;
		store.setMeta = async (key, value, signal) => {
			if (unavailable && key === MONTHLY_PROJECTION_CHECKPOINT_META_KEY) throw new Error("checkpoint unavailable");
			return save(key, value, signal);
		};
		f.replica.replace(path, "- 09:00 changed while storage unavailable\n");
		await assert.rejects(f.coordinator.handleCatalogPeriodsChanged(["2026-08"], "changed"), /checkpoint unavailable/u);
		assert.equal(f.replica.read(MONTHLY_PATH), before);
		assert.equal(h.timers.size, 1);
		assert.ok(delays.at(-1)! > 0);

		await runScheduledMonthly(h);
		assert.deepEqual(f.coordinator.getFailedPeriods(), ["2026-08"]);
		assert.equal(h.timers.size, 1);
		assert.ok(delays.at(-1)! > 0);
		unavailable = false;
		await runScheduledMonthly(h);
		assert.match(f.replica.read(MONTHLY_PATH) ?? "", /changed while storage unavailable/u);
		assert.equal(f.coordinator.getProjectionState(), "ready");

		unavailable = true;
		await assert.rejects(f.coordinator.handleCatalogPeriodsChanged(["2026-08"], "changed"), /checkpoint unavailable/u);
		assert.equal(h.timers.size, 1);
		h.stop();
		assert.equal(h.timers.size, 0);
	} finally { h.stop(); }
});

for (const scenario of ["recovers", "stays-unreadable", "new-event", "configuration", "unload"] as const) {
	test(`Monthly Daily 正文读错只补试一次：${scenario}`, async () => {
		const august = "Daily/2026-08-01.md", july = "Daily/2026-07-01.md";
		let now = 0;
		const f = createFixture({ [august]: DAILY_A, [july]: DAILY_B }, () => true, { now: () => now, retryDelayMs: 100 });
		const h = startRegisteredEvents(f);
		const readBinary = f.replica.app.vault.readBinary;
		let unreadable = false, augustReads = 0;
		f.replica.app.vault.readBinary = async file => {
			if (file.path === august) {
				augustReads += 1;
				if (unreadable) throw new Error("Daily temporarily unreadable");
			}
			return readBinary(file);
		};
		try {
			await f.coordinator.initialize();
			await f.coordinator.run(true);
			h.timers.clear();
			const before = f.replica.read(MONTHLY_PATH);
			assert.ok(before);
			augustReads = 0;
			unreadable = true;
			f.replica.replace(august, "- 09:00 August changed\n");
			f.replica.replace(july, "- 09:00 July healthy\n");
			await f.coordinator.invalidateChangedPeriods(["2026-08", "2026-07"]);
			await runScheduledMonthly(h);
			assert.equal(augustReads, 1);
			assert.equal(f.replica.read(MONTHLY_PATH), before);
			assert.match(f.replica.read("Memos/2026-07.md") ?? "", /July healthy/u);
			assert.equal(h.timers.size, 1);
			assert.deepEqual(await f.coordinator.run(), { projected: 0, failed: 0 });
			assert.equal(augustReads, 1, "延迟到期前的普通调度不提前读取");
			unreadable = scenario === "stays-unreadable";
			if (scenario === "unload") {
				h.stop();
				assert.equal(h.timers.size, 0);
				assert.equal(augustReads, 1);
				return;
			}
			if (scenario === "configuration") {
				f.settings.monthlyMemoFolder = "New Memos";
				await f.coordinator.handleConfigurationChanged();
				await f.coordinator.run(true);
				assert.match(f.replica.read("New Memos/2026-08.md") ?? "", /August changed/u);
				assert.equal(f.replica.read(MONTHLY_PATH), before);
				assert.equal(augustReads, 2);
				if (h.timers.size > 0) await runScheduledMonthly(h);
				assert.equal(augustReads, 2, "旧配置的补试不再读正文");
				return;
			}
			if (scenario === "new-event") await f.coordinator.handleCatalogPeriodsChanged(["2026-08"], "changed");
			else now = 100;
			await runScheduledMonthly(h);
			assert.equal(augustReads, 2);
			assert.equal(h.timers.size, 0);
			if (unreadable) {
				assert.equal(f.replica.read(MONTHLY_PATH), before);
				assert.equal(f.coordinator.getProjectionState(), "stale");
				assert.deepEqual(await f.coordinator.run(), { projected: 0, failed: 0 });
				assert.equal(augustReads, 2);
			} else {
				assert.match(f.replica.read(MONTHLY_PATH) ?? "", /August changed/u);
			}
		} finally { h.stop(); }
	});
}

test("清单暂时失效取消 Monthly 补试后，同月同版本仍能补试", async () => {
	const august = "Daily/2026-08-01.md", july = "Daily/2026-07-01.md";
	const dailyInventory = new DailyInventoryIndex();
	const store = new InMemoryMemoCatalogStore();
	let now = 0;
	const f = createFixture({ [august]: DAILY_A, [july]: DAILY_B }, () => true,
		{ dailyInventory, now: () => now, retryDelayMs: 100 });
	const h = startRegisteredEvents(f);
	const { catalog, stop } = startCatalogForMonthly(f, store, dailyInventory);
	const readBinary = f.replica.app.vault.readBinary;
	let reads = 0;
	try {
		await catalog.initialize();
		await catalog.waitForIdle();
		await f.coordinator.initialize();
		await f.coordinator.run(true);
		h.timers.clear();
		const before = f.replica.read(MONTHLY_PATH);
		f.replica.app.vault.readBinary = async file => {
			if (file.path === august) {
				reads++;
				if (reads === 1) throw new Error("Daily temporarily unreadable");
				if (reads === 2) {
					const snapshot = dailyInventory.listPeriods().flatMap(period => dailyInventory.listPeriod(period));
					const scope = (await f.inputBuilder.getConfigurationSnapshot()).dailyScopeKey;
					dailyInventory.invalidate();
					dailyInventory.replace(snapshot, scope);
					await f.coordinator.invalidateChangedPeriods(["2026-07"]);
				}
			}
			return readBinary(file);
		};
		f.replica.replace(august, "- 09:00 August recovered\n");
		f.replica.replace(july, "- 09:00 July changed\n");
		await f.coordinator.invalidateChangedPeriods(["2026-08"]);
		await runScheduledMonthly(h);
		now = 100;
		await runScheduledMonthly(h);
		assert.equal(f.replica.read(MONTHLY_PATH), before);
		await runScheduledMonthly(h);
		assert.equal(reads, 3);
		assert.match(f.replica.read(MONTHLY_PATH) ?? "", /August recovered/u);
		assert.match(f.replica.read("Memos/2026-07.md") ?? "", /July changed/u);
		assert.equal(h.timers.size, 0);
	} finally { stop(); h.stop(); }
});

test("启动核验和初次投影连续读错时，Monthly 无需文件事件即可补试", async () => {
	const path = "Daily/2026-08-01.md";
	const checkpointStore = new InMemoryMemoCatalogStore();
	const initial = createFixture({ [path]: DAILY_A }, () => true, { checkpointStore });
	await initial.coordinator.initialize();
	await initial.coordinator.run(true);
	const before = initial.replica.read(MONTHLY_PATH);
	assert.ok(before);

	let now = 0, reads = 0;
	const f = createFixture({ ...initial.replica.snapshot(), [path]: "- 09:00 changed during downtime\n" },
		() => true, { checkpointStore, now: () => now, retryDelayMs: 100 });
	const h = startRegisteredEvents(f);
	const readBinary = f.replica.app.vault.readBinary;
	f.replica.app.vault.readBinary = async file => {
		if (file.path === path && ++reads <= 2) throw new Error("Daily temporarily unreadable");
		return readBinary(file);
	};
	try {
		await f.coordinator.initialize();
		assert.equal(reads, 1);
		await runScheduledMonthly(h);
		assert.equal(reads, 2);
		assert.equal(f.replica.read(MONTHLY_PATH), before);
		now = 100;
		await runScheduledMonthly(h);
		assert.equal(reads, 3);
		assert.match(f.replica.read(MONTHLY_PATH) ?? "", /changed during downtime/u);
		assert.equal(h.timers.size, 0);
	} finally { h.stop(); }
});

test("含固定年月的 Monthly 路径接收修改与删除事件，并保留冲突副本和无标记文件", async () => {
	const f = createFixture({ "Daily/2026-08-01.md": DAILY_A });
	f.settings.monthlyMemoFolder = "Archive/2025-01/Knomo";
	f.settings.monthlyMemoFileFormat = "2025-01 [Cafe\u0301]+ YYYY-MM.md";
	const path = "Archive/2025-01/Knomo/2025-01 [Café]+ 2026-08.md";
	const conflictPath = path.replace(".md", " (conflict).md");
	const background = f.coordinator as unknown as { runBackground: (action: () => Promise<unknown>) => Promise<void> };
	const runBackground = background.runBackground.bind(f.coordinator);
	let eventDone: Promise<void> = Promise.resolve();
	background.runBackground = action => eventDone = runBackground(action);
	const h = startRegisteredEvents(f);
	try {
		await f.coordinator.initialize();
		await f.coordinator.run(true);
		h.timers.clear();
		const initial = f.replica.read(path);
		assert.ok(initial);
		const archive = f.replica.app.vault.getAbstractFileByPath(path);
		const conflict = await f.replica.app.vault.create(conflictPath, initial + "\nconflict\n");
		h.events.get("modify")?.(conflict);
		await eventDone;
		await h.settle();
		assert.equal(h.timers.size, 0);
		f.replica.replace(path, initial + "\nedited archive\n");
		h.events.get("modify")?.(archive);
		await eventDone;
		await h.settle();
		await runScheduledMonthly(h);
		assert.equal(f.replica.read(path), initial);
		f.replica.remove(path);
		h.events.get("delete")?.(archive);
		await eventDone;
		await h.settle();
		await runScheduledMonthly(h);
		assert.equal(f.replica.read(path), initial);
		f.replica.replace(path, "personal file");
		h.events.get("modify")?.(f.replica.app.vault.getAbstractFileByPath(path));
		await eventDone;
		await h.settle();
		await runScheduledMonthly(h);
		assert.equal(f.replica.read(path), "personal file");
		assert.equal(f.replica.read(conflictPath), initial + "\nconflict\n");
	} finally { h.stop(); }
});

test("Monthly 注册事件在配置暂停期间不读设置，恢复补齐创建和删除的月份", async () => {
	let allowed = true;
	const f = createFixture({ "Daily/2026-07-01.md": "- 09:00 removed\n" }, () => allowed);
	const h = startRegisteredEvents(f);
	try {
		await f.coordinator.initialize(); await f.coordinator.run(true);
		allowed = false;
		const getPeriod = f.inputBuilder.getMonthlyPeriod.bind(f.inputBuilder);
		f.inputBuilder.getMonthlyPeriod = () => { throw new Error("settings unavailable"); };
		const removed = f.replica.app.vault.getAbstractFileByPath("Daily/2026-07-01.md");
		f.replica.remove("Daily/2026-07-01.md");
		h.events.get("delete")!(removed);
		const created = await f.replica.app.vault.create("Daily/2026-06-01.md", "- 09:00 missed creation\n");
		h.events.get("create")!(created);
		await h.settle();
		assert.equal(f.coordinator.getProjectionState(), "stale");
		assert.equal(f.replica.read("Memos/2026-06.md"), null);
		allowed = true; f.inputBuilder.getMonthlyPeriod = getPeriod;
		await f.coordinator.handleConfigurationChanged(); await f.coordinator.run(true);
		assert.match(f.replica.read("Memos/2026-06.md")!, /missed creation/u);
		assert.doesNotMatch(f.replica.read("Memos/2026-07.md")!, /removed/u);
		assert.equal(f.coordinator.getProjectionState(), "ready");
	} finally { h.stop(); }
});

for (const failure of ["settings", "checkpoint", "scheduler"] as const) {
	test(`Monthly 注册事件及定时器接住 ${failure} 失败，恢复后重试`, async () => {
		const store = new InMemoryMemoCatalogStore();
		const f = createFixture({ "Daily/2026-08-01.md": "- 09:00 before\n" }, () => true, { checkpointStore: store });
		const h = startRegisteredEvents(f);
		try {
			await f.coordinator.initialize(); await f.coordinator.run(true);
			const period = f.inputBuilder.getMonthlyPeriod.bind(f.inputBuilder), setMeta = store.setMeta.bind(store);
			const yieldControl = (f.coordinator as unknown as { yieldControl(): Promise<void> }).yieldControl;
			f.replica.replace("Daily/2026-08-01.md", "- 09:00 recovered\n");
			if (failure === "settings") f.inputBuilder.getMonthlyPeriod = () => { throw new Error("settings unreadable"); };
			else if (failure === "checkpoint") store.setMeta = async () => { throw new Error("checkpoint unavailable"); };
			else (f.coordinator as unknown as { yieldControl(): Promise<void> }).yieldControl = async () => { throw new Error("scheduler failure"); };
			h.events.get("modify")!(f.replica.app.vault.getAbstractFileByPath("Daily/2026-08-01.md"));
			await h.settle();
			if (failure === "scheduler") { const callback = [...h.timers.values()].at(-1)!; h.timers.clear(); callback(); await h.settle(); }
			assert.equal(f.coordinator.getProjectionState(), "failed");
			assert.ok(h.timers.size > 0);
			f.inputBuilder.getMonthlyPeriod = period; store.setMeta = setMeta;
			(f.coordinator as unknown as { yieldControl(): Promise<void> }).yieldControl = yieldControl;
			const callback = [...h.timers.values()].at(-1)!; h.timers.clear(); callback(); await h.settle();
			assert.equal(f.coordinator.getProjectionState(), "ready");
			assert.match(f.replica.read(MONTHLY_PATH)!, /recovered/u);
		} finally { h.stop(); }
	});
}

test("Monthly 已注册事件等待期间卸载，晚到失败不发布状态或重试", async () => {
	const f = createFixture({});
	const h = startRegisteredEvents(f);
	let notifications = 0;
	(f.coordinator as unknown as { options: { onStateChanged: () => void } }).options.onStateChanged = () => { notifications++; };
	const entered = deferred(), release = deferred();
	f.inputBuilder.updateDailyFile = async () => { entered.resolve(); await release.promise; throw new Error("late I/O failure"); };
	const file = await f.replica.app.vault.create("Daily/2026-08-01.md", "- 09:00 memo\n");
	h.events.get("create")!(file); await entered.promise;
	h.stop(); release.resolve(); await h.settle();
	assert.equal(notifications, 0); assert.equal(h.timers.size, 0);
	assert.equal(f.replica.read(MONTHLY_PATH), null);
});

for (const stage of ["build", "hash", "process", "readback", "create-readback"] as const) {
	for (const change of ["rename", "folder", "replace"] as const) {
		test(`Monthly 在 ${stage} 期间 ${change} 目标后拒绝旧对象并可重试`, async () => {
			const previous = "<!-- knomo:monthly-archive -->\nprevious\n";
			const f = createFixture({ "Daily/2026-08-01.md": "- 09:00 current\n",
				...(stage === "create-readback" ? {} : { [MONTHLY_PATH]: previous }) });
			await f.coordinator.initialize();
			const vault = f.replica.app.vault;
			let changed = false;
			let movedContent: string | null = null;
			const movedPath = change === "folder" ? "Moved/2026-08.md" : "Memos/moved.md";
			const changeTarget = async () => {
				if (changed) return;
				changed = true;
				const file = vault.getAbstractFileByPath(MONTHLY_PATH);
				assert.ok(file instanceof TFile);
				movedContent = f.replica.read(MONTHLY_PATH);
				f.replica.remove(MONTHLY_PATH);
				if (change === "replace") await vault.create(MONTHLY_PATH, movedContent!);
				else {
					await vault.create(movedPath, movedContent!);
					file.path = movedPath;
				}
			};
			if (stage === "build") {
				const build = f.inputBuilder.build.bind(f.inputBuilder);
				f.inputBuilder.build = async (...args) => { const result = await build(...args); await changeTarget(); return result; };
			} else if (stage === "process") {
				const process = vault.process;
				vault.process = async (...args) => { await changeTarget(); return process(...args); };
			} else {
				const read = vault.readBinary;
				let reads = 0;
				vault.readBinary = async file => {
					const result = await read(file);
					if (file.path === MONTHLY_PATH && ++reads === (stage === "readback" ? 2 : 1)) await changeTarget();
					return result;
				};
			}
			assert.deepEqual(await f.coordinator.run(true), { projected: 0, failed: 0 });
			assert.equal(changed, true);
			assert.equal(f.coordinator.getProjectionMetadata("2026-08"), null);
			assert.equal(f.coordinator.getProjectionState(), "stale");
			assert.equal(f.replica.read(change === "replace" ? MONTHLY_PATH : movedPath), movedContent);
			assert.deepEqual(await f.coordinator.run(true), { projected: 1, failed: 0 });
			assert.match(f.replica.read(MONTHLY_PATH)!, /current/u);
		});
	}
}

for (const stage of ["build", "hash", "process", "folder"] as const) {
	test(`Monthly 在 ${stage} 等待期间源变化拒绝旧提交，下一轮收敛`, async () => {
		const dailyPath = "Daily/2026-08-01.md";
		const previous = "<!-- knomo:monthly-archive -->\nprevious projection\n";
		const fixture = createFixture({ [dailyPath]: "- 09:00 old input\n", ...(stage === "folder" ? {} : { [MONTHLY_PATH]: previous }) });
		await fixture.coordinator.initialize();
		let changed = false;
		const changeSource = async () => {
			if (changed) return;
			changed = true;
			fixture.replica.replace(dailyPath, "- 09:00 current input\n");
			const file = fixture.replica.app.vault.getAbstractFileByPath(dailyPath);
			assert.ok(file instanceof TFile);
			await invokeVaultChanged(fixture.coordinator, file);
		};
		const vault = fixture.replica.app.vault;
		if (stage === "build") {
			const build = fixture.inputBuilder.build.bind(fixture.inputBuilder);
			fixture.inputBuilder.build = async (...args) => { const result = await build(...args); await changeSource(); return result; };
		} else if (stage === "hash") {
			const read = vault.readBinary.bind(vault);
			vault.readBinary = async (file) => { const result = await read(file); if (file.path === MONTHLY_PATH) await changeSource(); return result; };
		} else if (stage === "process") {
			const process = vault.process.bind(vault);
			vault.process = async (...args) => { await changeSource(); return process(...args); };
		} else {
			const createFolder = vault.createFolder.bind(vault);
			vault.createFolder = async (...args) => { const result = await createFolder(...args); await changeSource(); return result; };
		}
		assert.deepEqual(await fixture.coordinator.run(true), { projected: 0, failed: 0 });
		assert.equal(changed, true);
		assert.equal(fixture.replica.read(MONTHLY_PATH), stage === "folder" ? null : previous);
		assert.equal(fixture.coordinator.getProjectionState(), "stale");
		assert.deepEqual(fixture.coordinator.getFailedPeriods(), []);
		assert.deepEqual(await fixture.coordinator.run(false), { projected: 1, failed: 0 });
		assert.match(fixture.replica.read(MONTHLY_PATH) ?? "", /current input/u);
		assert.doesNotMatch(fixture.replica.read(MONTHLY_PATH) ?? "", /old input/u);
		assert.equal(fixture.replica.read(dailyPath), "- 09:00 current input\n");
		assert.equal(fixture.coordinator.getProjectionState(), "ready");
	});
}

test("配置在 Monthly 构建中变化即拒绝旧任务提交，包括同目录顺序变化", async () => {
	const fixture = createFixture({ "Daily/2026-08-01.md": "- 09:00 old input\n" });
	await fixture.coordinator.initialize();
	const build = fixture.inputBuilder.build.bind(fixture.inputBuilder);
	let changed = false;
	fixture.inputBuilder.build = async (...args) => {
		const result = await build(...args);
		if (!changed) {
			changed = true;
			fixture.settings.monthlyDateOrder = "desc";
			await fixture.coordinator.handleConfigurationChanged();
		}
		return result;
	};
	const result = await fixture.coordinator.rebuildPeriod("2026-08");
	assert.deepEqual(result, { projected: 0, failed: 0 });
	assert.equal(fixture.replica.read(MONTHLY_PATH), null);
	assert.equal((await fixture.coordinator.rebuildPeriod("2026-08")).projected, 1);
});
const DAILY_A = "## Memos\n- 09:00 unresolved memo\n";
const DAILY_B = "## Memos\n- 10:00 ambiguous memo\n";
const LEGACY_MONTHLY_MARKER = [
	"<!-- knomo:monthly-archive",
	"Knomo 月度归档文件：此文件根据日记自动生成。请勿直接在此编辑 memo；请在 Knomo 或对应日记中编辑。",
	"-->",
].join("\n");

test("Monthly 的完整输入只来自实际 Daily，空或 partial Catalog 不能造成子集覆盖", async () => {
	const fixture = createFixture({
		"Daily/2026-08-01.md": DAILY_A,
		"Daily/2026-08-02.md": DAILY_B,
	});

	const built = await fixture.inputBuilder.build("2026-08");
	assert.equal(built.status, "complete");
	if (built.status !== "complete") throw new Error("Expected complete Monthly input.");
	assert.deepEqual(built.sourcePaths, ["Daily/2026-08-01.md", "Daily/2026-08-02.md"]);
	assert.deepEqual(built.observations.map((item) => item.content), ["unresolved memo", "ambiguous memo"]);
	assert.equal(built.observations.length, 2);

	assert.deepEqual(await fixture.coordinator.rebuildPeriod("2026-08"), { projected: 1, failed: 0 });
	const monthly = fixture.replica.read(MONTHLY_PATH) ?? "";
	assert.match(monthly, /unresolved memo/u);
	assert.match(monthly, /ambiguous memo/u);
	assert.equal(fixture.replica.paths().some((path) => path.includes("_knomo-data")), false);
});

test("Monthly 每次构建使用当前 Daily 字节，即使 mtime 和大小不变", async () => {
	const sourcePath = "Daily/2026-08-01.md";
	const fixture = createFixture({ [sourcePath]: "- 09:00 first body\n" });
	const original = await fixture.inputBuilder.build("2026-08");
	assert.equal(original.status, "complete");
	if (original.status !== "complete") throw new Error("Expected complete Monthly input.");
	const file = fixture.replica.app.vault.getAbstractFileByPath(sourcePath);
	assert.ok(file instanceof TFile);
	const stat = { ...file.stat };
	fixture.replica.replace(sourcePath, "- 09:00 other body\n");
	file.stat = stat;
	const changed = await fixture.inputBuilder.build("2026-08");
	assert.equal(changed.status, "complete");
	if (changed.status !== "complete") throw new Error("Expected complete Monthly input.");
	assert.notEqual(changed.sourceDigest, original.sourceDigest);
	assert.equal(changed.observations[0]?.content, "other body");
	assert.equal(original.observations[0]?.content, "first body");
	changed.observations[0]!.content = "mutated result";
	const next = await fixture.inputBuilder.build("2026-08");
	assert.equal(next.status, "complete");
	if (next.status === "complete") assert.equal(next.observations[0]?.content, "other body");
});

test("Monthly 与 Catalog 共用全区域 Parser 语义，source 输入不包含写入标题", async () => {
	const daily = {
		"Daily/2026-08-27.md": "- 12:58 root\n### Ideas\n- 14:26 under ideas\n",
	};
	const fixture = createFixture(daily);
	const built = await fixture.inputBuilder.build("2026-08");
	assert.equal(built.status, "complete");
	if (built.status !== "complete") throw new Error("Expected complete Monthly input.");

	assert.deepEqual(built.observations.map((item) => [item.time, item.section, item.content]), [
		["12:58", null, "root"],
		["14:26", "### Ideas", "under ideas"],
	]);
	assert.equal(typeof built.sourceDigest, "string");
});

test("启动在 Catalog settle 前只投影当前月且不覆盖无 marker 的历史文件", async () => {
	const historicalMonthly = "用户编辑过的旧 Monthly\n";
	const fixture = createFixture({
		"Daily/2026-07-01.md": "- 09:00 July\n",
		"Daily/2026-08-01.md": "- 09:00 August\n",
		"Memos/2026-07.md": historicalMonthly,
	}, () => true, {
		currentPeriod: () => "2026-08",
		listCatalogPeriods: async () => { throw new Error("Catalog coverage is partial"); },
	});
	const vault = fixture.replica.app.vault as unknown as { getMarkdownFiles(): TFile[] };
	const getMarkdownFiles = vault.getMarkdownFiles.bind(vault);
	let inventoryReadCount = 0;
	vault.getMarkdownFiles = () => {
		inventoryReadCount += 1;
		return getMarkdownFiles();
	};

	await fixture.coordinator.initialize();
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });
	assert.equal(fixture.replica.read("Memos/2026-07.md"), historicalMonthly);
	assert.match(fixture.replica.read("Memos/2026-08.md") ?? "", /August/u);
	assert.equal(inventoryReadCount, 1);

	await fixture.coordinator.rebuildPeriod("2026-07");
	assert.equal(inventoryReadCount, 1);
});

test("新安装在首次 Catalog settle 后自动投影有 memo 的历史月份", async () => {
	const checkpointStore = new InMemoryMemoCatalogStore();
	const workPriorities: number[] = [];
	const workQueue: LowPriorityWorkRunner = {
		signal: new AbortController().signal,
		run: async <T>(priority: number, action: () => Promise<T>): Promise<T> => {
			workPriorities.push(priority);
			return action();
		},
	};
	let catalogSettled = false;
	const fixture = createFixture({
		"Daily/2026-07-01.md": "- 09:00 July\n",
		"Daily/2026-08-01.md": "- 09:00 August\n",
	}, () => true, {
		currentPeriod: () => "2026-08",
		checkpointStore,
		workQueue,
		listCatalogPeriods: async () => {
			if (!catalogSettled) throw new Error("Catalog coverage is partial");
			return ["2026-07", "2026-08"];
		},
	});

	await fixture.coordinator.initialize();
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });
	assert.equal(fixture.replica.read("Memos/2026-07.md"), null);

	catalogSettled = true;
	await fixture.coordinator.handleCatalogSettled();
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });
	assert.match(fixture.replica.read("Memos/2026-07.md") ?? "", /July/u);
	const completed = await checkpointStore.getMeta<{ discoveryPending: boolean; pending: unknown[] }>(
		MONTHLY_PROJECTION_CHECKPOINT_META_KEY,
	);
	assert.equal(completed?.discoveryPending, false);
	assert.deepEqual(completed?.pending, []);
	assert.deepEqual(workPriorities, [10, 40]);
});

test("上一版遗留的已完成 checkpoint 不得阻止缺失历史月份补投影", async () => {
	const checkpointStore = new InMemoryMemoCatalogStore();
	const fixture = createFixture({
		"Daily/2026-07-01.md": "- 09:00 July\n",
		"Daily/2026-08-01.md": "- 09:00 August\n",
	}, () => true, {
		currentPeriod: () => "2026-08",
		checkpointStore,
		listCatalogPeriods: async () => ["2026-07", "2026-08"],
	});
	const configuration = await fixture.inputBuilder.getConfigurationSnapshot();
	await checkpointStore.setMeta(MONTHLY_PROJECTION_CHECKPOINT_META_KEY, {
		dailyScopeKey: configuration.dailyScopeKey,
		renderFingerprint: configuration.renderFingerprint,
		discoveryPending: false,
		pending: [],
		metadata: {
			"2026-08": { sourceDigest: "old-source", outputHash: "old-output" },
		},
	});

	// Catalog settle 可能早于 Monthly initialize；该通知不能成为一次性丢失事件。
	await fixture.coordinator.handleCatalogSettled();
	await fixture.coordinator.initialize();
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 2, failed: 0 });
	assert.match(fixture.replica.read("Memos/2026-07.md") ?? "", /July/u);
});

test("Catalog settle 前的启动核对不重复投影 checkpoint 已完成的历史月份", async () => {
	const checkpointStore = new InMemoryMemoCatalogStore();
	const managedMonthly = "<!-- knomo:monthly-archive -->\n\n<small>managed</small>\n";
	const fixture = createFixture({
		"Daily/2026-07-01.md": "- 09:00 July\n",
		"Daily/2026-08-01.md": "- 09:00 August\n",
		"Memos/2026-07.md": managedMonthly,
		"Memos/2026-08.md": managedMonthly,
	}, () => true, {
		currentPeriod: () => "2026-08",
		checkpointStore,
		listCatalogPeriods: async () => { throw new Error("Catalog coverage is partial"); },
	});
	const configuration = await fixture.inputBuilder.getConfigurationSnapshot();
	const july = await fixture.inputBuilder.build("2026-07");
	const august = await fixture.inputBuilder.build("2026-08");
	assert.equal(july.status, "complete");
	assert.equal(august.status, "complete");
	await checkpointStore.setMeta(MONTHLY_PROJECTION_CHECKPOINT_META_KEY, {
		dailyScopeKey: configuration.dailyScopeKey,
		renderFingerprint: configuration.renderFingerprint,
		discoveryPending: false,
		pending: [],
		metadata: {
			"2026-07": { sourceDigest: july.sourceDigest, outputHash: createHash("sha256").update(managedMonthly).digest("hex") },
			"2026-08": { sourceDigest: august.sourceDigest, outputHash: createHash("sha256").update(managedMonthly).digest("hex") },
		},
	});
	const builtPeriods: string[] = [];
	const originalBuild = fixture.inputBuilder.build.bind(fixture.inputBuilder);
	fixture.inputBuilder.build = async (period) => {
		builtPeriods.push(period);
		return originalBuild(period);
	};

	await fixture.coordinator.initialize();
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 0, failed: 0 });
	assert.deepEqual(builtPeriods, []);
});

for (const scenario of ["changed", "unowned", "read-error", "missing", "renamed"] as const) test(`历史输出启动核对 ${scenario}：只重投影合法且变化的月份`, async () => {
	const checkpointStore = new InMemoryMemoCatalogStore();
	const original = "<!-- knomo:monthly-archive -->\noriginal\n";
	const changed = scenario === "unowned" ? "# User file\n" : "<!-- knomo:monthly-archive -->\noffline edit\n";
	const fixture = createFixture({
		"Daily/2026-07-01.md": "- 09:00 July\n",
		"Daily/2026-08-01.md": "- 09:00 August\n",
		"Memos/2026-07.md": original,
		"Memos/2026-08.md": changed,
	}, () => true, { currentPeriod: () => "2026-10", checkpointStore,
		listCatalogPeriods: async () => ["2026-07", "2026-08"] });
	if (scenario === "missing" || scenario === "renamed") {
		fixture.replica.remove("Memos/2026-08.md");
		if (scenario === "renamed") await fixture.replica.app.vault.create("Memos/renamed.md", changed);
	}
	const configuration = await fixture.inputBuilder.getConfigurationSnapshot();
	const july = await fixture.inputBuilder.build("2026-07");
	const august = await fixture.inputBuilder.build("2026-08");
	assert.equal(july.status, "complete");
	assert.equal(august.status, "complete");
	const outputHash = createHash("sha256").update(original).digest("hex");
	await checkpointStore.setMeta(MONTHLY_PROJECTION_CHECKPOINT_META_KEY, {
		dailyScopeKey: configuration.dailyScopeKey, renderFingerprint: configuration.renderFingerprint,
		discoveryPending: false, pending: [], metadata: {
			"2026-07": { sourceDigest: july.sourceDigest, outputHash },
			"2026-08": { sourceDigest: august.sourceDigest, outputHash },
		},
	});
	const built: string[] = [];
	const build = fixture.inputBuilder.build.bind(fixture.inputBuilder);
	fixture.inputBuilder.build = async (period, runtime) => { built.push(period); return build(period, runtime); };
	if (scenario === "read-error") {
		const read = fixture.replica.app.vault.readBinary.bind(fixture.replica.app.vault);
		let failOnce = true;
		fixture.replica.app.vault.readBinary = async file => {
			if (file.path === "Memos/2026-08.md" && failOnce) { failOnce = false; throw new Error("output unavailable"); }
			return read(file);
		};
	}
	await fixture.coordinator.initialize();
	if (scenario === "read-error") {
		assert.equal(fixture.replica.read("Memos/2026-08.md"), changed);
		await fixture.coordinator.handleCatalogSettled();
	}
	await fixture.coordinator.run(true);
	assert.deepEqual(built.sort(), scenario === "unowned" ? ["2026-10"] : ["2026-08", "2026-10"]);
	assert.equal(fixture.replica.read("Memos/2026-07.md"), original);
	if (scenario === "unowned") assert.equal(fixture.replica.read("Memos/2026-08.md"), changed);
	else assert.match(fixture.replica.read("Memos/2026-08.md") ?? "", /August/u);
	if (scenario === "renamed") assert.equal(fixture.replica.read("Memos/renamed.md"), changed);
	await fixture.coordinator.handleCatalogSettled();
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 0, failed: 0 });
});

test("当前月只有空 Daily 时只检查候选月份，不创建 Monthly 文件", async () => {
	const fixture = createFixture({
		"Daily/2026-08-01.md": "# Journal\nordinary note\n",
	}, () => true, { currentPeriod: () => "2026-08" });

	await fixture.coordinator.initialize();
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });
	assert.equal(fixture.replica.read(MONTHLY_PATH), null);
	assert.equal(fixture.replica.paths().includes("Memos"), false);
});

test("历史 Monthly 发现只纳入带 marker 的文件", async () => {
	const fixture = createFixture({
		"Memos/2026-06.md": `${LEGACY_MONTHLY_MARKER}\n\n# 2026-06\n`,
		"Memos/2026-07.md": "# User file\n",
	});

	assert.deepEqual(await fixture.inputBuilder.listOwnedMonthlyPeriods(), ["2026-06"]);
});

test("同路径文件没有 marker 时静默保留原字节且不构建 Daily 输入", async () => {
	const userContent = "# My monthly notes\nkeep this file\n";
	const fixture = createFixture({
		"Daily/2026-08-01.md": DAILY_A,
		[MONTHLY_PATH]: userContent,
	});
	let buildCount = 0;
	const originalBuild = fixture.inputBuilder.build.bind(fixture.inputBuilder);
	fixture.inputBuilder.build = async (period) => {
		buildCount += 1;
		return originalBuild(period);
	};

	assert.deepEqual(await fixture.coordinator.rebuildPeriod("2026-08"), { projected: 1, failed: 0 });
	assert.equal(buildCount, 0);
	assert.equal(fixture.replica.read(MONTHLY_PATH), userContent);
	assert.equal(fixture.coordinator.getProjectionState(), "ready");
});

test("带旧 marker 的 1.2.9 Monthly 原样保留 marker 并继续维护正文", async () => {
	const fixture = createFixture({
		"Daily/2026-08-01.md": DAILY_A,
		[MONTHLY_PATH]: `${LEGACY_MONTHLY_MARKER}\n\n# 2026-08\n\nold body\n`,
	});

	await fixture.coordinator.rebuildPeriod("2026-08");
	const monthly = fixture.replica.read(MONTHLY_PATH) ?? "";
	assert.equal(monthly.startsWith(`${LEGACY_MONTHLY_MARKER}\n\n# 2026-08`), true);
	assert.match(monthly, /unresolved memo/u);
	assert.equal(monthly.includes("<small>"), false);
});

test("已有合法 Monthly 在当月无 memo 时保留文件", async () => {
	const fixture = createFixture({
		"Daily/2026-08-01.md": "# Journal\nordinary note\n",
		[MONTHLY_PATH]: "<!-- knomo:monthly-archive -->\n\n<small>old notice</small>\n\n# 2026-08\n\nold body\n",
	});

	assert.deepEqual(await fixture.coordinator.rebuildPeriod("2026-08"), { projected: 1, failed: 0 });
	const monthly = fixture.replica.read(MONTHLY_PATH);
	assert.ok(monthly !== null);
	assert.equal(monthly.startsWith("<!-- knomo:monthly-archive -->\n\n<small>"), true);
	assert.equal(monthly.includes("old body"), false);
});

test("写入标题变化不使 Monthly 全量失效，locale 或渲染设置变化才重投所有月份", async () => {
	const fixture = createFixture({
		"Daily/2026-07-01.md": "- 09:00 July\n",
		"Daily/2026-08-01.md": "- 09:00 August\n",
	}, () => true, { currentPeriod: () => "2026-08" });
	await fixture.coordinator.initialize();
	await fixture.coordinator.run(true);

	await fixture.coordinator.handleConfigurationChanged();
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 0, failed: 0 });

	fixture.settings.monthlyDateHeadingFormat = "## D MMMM YYYY";
	await fixture.coordinator.handleConfigurationChanged();
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 2, failed: 0 });
});

test("配置全量重投影优先使用 Catalog 中实际有 memo 的月份", async () => {
	const fixture = createFixture({
		"Daily/2026-07-01.md": "# Journal\nordinary note\n",
		"Daily/2026-08-01.md": DAILY_A,
	}, () => true, {
		currentPeriod: () => "2026-08",
		listCatalogPeriods: async () => ["2026-08"],
	});
	await fixture.coordinator.initialize();
	await fixture.coordinator.run(true);
	const projectedPeriods: string[] = [];
	const originalBuild = fixture.inputBuilder.build.bind(fixture.inputBuilder);
	fixture.inputBuilder.build = async (period) => {
		projectedPeriods.push(period);
		return originalBuild(period);
	};

	fixture.settings.monthlyDateHeadingFormat = "## D MMMM YYYY";
	await fixture.coordinator.handleConfigurationChanged();
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });
	assert.deepEqual(projectedPeriods, ["2026-08"]);
	assert.equal(fixture.replica.read("Memos/2026-07.md"), null);
});

test("Catalog settle 在上一轮发现保存 checkpoint 时到达，仍完成 Daily 兜底", async () => {
	const store = new InMemoryMemoCatalogStore();
	const fixture = createFixture({
		"Daily/2026-07-01.md": "- 09:00 historical\n",
		"Daily/2026-08-01.md": "- 09:00 current\n",
	}, () => true, { checkpointStore: store, listCatalogPeriods: async () => { throw new Error("Catalog partial"); } });
	const entered = deferred(), release = deferred();
	const setMeta = store.setMeta.bind(store);
	let writes = 0;
	store.setMeta = async (key, value) => {
		if (key === MONTHLY_PROJECTION_CHECKPOINT_META_KEY && ++writes === 2) {
			entered.resolve();
			await release.promise;
		}
		return setMeta(key, value);
	};
	const starting = fixture.coordinator.initialize();
	await entered.promise;
	const settled = fixture.coordinator.handleCatalogSettled();
	release.resolve();
	await Promise.all([starting, settled]);
	assert.deepEqual(await fixture.coordinator.run(), { projected: 2, failed: 0 });
	assert.match(fixture.replica.read("Memos/2026-07.md") ?? "", /historical/u);
	assert.equal(fixture.coordinator.getProjectionState(), "ready");
});

test("旧配置的启动核验不能吞掉新配置等待的 Catalog settle", async () => {
	const store = new InMemoryMemoCatalogStore();
	const initial = createFixture({ "Daily/2026-08-01.md": DAILY_A }, () => true, { checkpointStore: store });
	await initial.coordinator.initialize();
	await initial.coordinator.run();
	const f = createFixture({ ...initial.replica.snapshot(), "Daily/2026-07-01.md": "- 09:00 historical\n" },
		() => true, { checkpointStore: store, listCatalogPeriods: async () => { throw new Error("Catalog partial"); } });
	const reading = deferred(), finishRead = deferred(), saving = deferred(), finishSave = deferred();
	const read = f.replica.app.vault.readBinary, setMeta = store.setMeta.bind(store);
	f.replica.app.vault.readBinary = async file => {
		if (file.path === MONTHLY_PATH) {
			reading.resolve();
			await finishRead.promise;
		}
		return read(file);
	};
	store.setMeta = async (key, value) => {
		if (key === MONTHLY_PROJECTION_CHECKPOINT_META_KEY) {
			saving.resolve();
			await finishSave.promise;
		}
		return setMeta(key, value);
	};
	const starting = f.coordinator.initialize();
	await reading.promise;
	f.settings.monthlyDateHeadingFormat = "## D MMMM YYYY";
	const changing = f.coordinator.handleConfigurationChanged();
	await saving.promise;
	const settled = f.coordinator.handleCatalogSettled();
	finishRead.resolve();
	finishSave.resolve();
	await Promise.all([starting, changing, settled]);
	assert.deepEqual(await f.coordinator.run(), { projected: 2, failed: 0 });
	assert.match(f.replica.read("Memos/2026-07.md") ?? "", /historical/u);
	assert.equal(f.coordinator.getProjectionState(), "ready");
});

test("Catalog 尚未 complete 时保留发现任务，settle 后以 Daily 低优先级兜底并收敛", async () => {
	const fixture = createFixture({
		"Daily/2026-07-01.md": "- 09:00 July\n",
		"Daily/2026-08-01.md": "- 09:00 August\n",
	}, () => true, {
		currentPeriod: () => "2026-08",
		listCatalogPeriods: async () => { throw new Error("Catalog coverage is partial"); },
	});
	await fixture.coordinator.initialize();
	await fixture.coordinator.run(true);

	fixture.settings.monthlyDateHeadingFormat = "## D MMMM YYYY";
	await fixture.coordinator.handleConfigurationChanged();
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });
	await fixture.coordinator.handleCatalogSettled();
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });
	assert.match(fixture.replica.read("Memos/2026-07.md") ?? "", /July/u);
});

test("未完成的 Monthly 月份写入 Catalog 本地 checkpoint，重启后继续处理", async () => {
	const checkpointStore = new InMemoryMemoCatalogStore();
	const first = createFixture({
		"Daily/2026-07-01.md": "- 09:00 July\n",
		"Daily/2026-08-01.md": "- 09:00 August\n",
	}, () => true, { currentPeriod: () => "2026-08", checkpointStore });
	await first.coordinator.initialize();
	await first.coordinator.run(true);
	await first.coordinator.invalidatePeriods(["2026-07"]);
	const saved = await checkpointStore.getMeta<{ pending: Array<{ period: string }> }>(
		MONTHLY_PROJECTION_CHECKPOINT_META_KEY,
	);
	assert.deepEqual(saved?.pending.map((item) => item.period), ["2026-07"]);

	const second = createFixture({
		"Daily/2026-07-01.md": "- 09:00 July\n",
		"Daily/2026-08-01.md": "- 09:00 August\n",
	}, () => true, { currentPeriod: () => "2026-08", checkpointStore });
	await second.coordinator.initialize();
	assert.deepEqual(await second.coordinator.run(true), { projected: 2, failed: 0 });
	assert.match(second.replica.read("Memos/2026-07.md") ?? "", /July/u);
	const completed = await checkpointStore.getMeta<{ pending: unknown[] }>(MONTHLY_PROJECTION_CHECKPOINT_META_KEY);
	assert.deepEqual(completed?.pending, []);
});

test("停止时不再创建 Monthly，checkpoint 保留未完成月份", async () => {
	const checkpointStore = new InMemoryMemoCatalogStore();
	const fixture = createFixture({ "Daily/2026-08-01.md": DAILY_A }, () => true, {
		currentPeriod: () => "2026-08",
		checkpointStore,
	});
	const buildGate: { release?: () => void } = {};
	const buildStarted = new Promise<void>((resolveStarted) => {
		const originalBuild = fixture.inputBuilder.build.bind(fixture.inputBuilder);
		fixture.inputBuilder.build = async (period) => {
			resolveStarted();
			await new Promise<void>((resolve) => { buildGate.release = resolve; });
			return originalBuild(period);
		};
	});
	await fixture.coordinator.initialize();
	const running = fixture.coordinator.run(true);
	await buildStarted;
	(fixture.coordinator as unknown as { stop(): void }).stop();
	assert.ok(buildGate.release !== undefined);
	buildGate.release();

	assert.deepEqual(await running, { projected: 0, failed: 0 });
	assert.equal(fixture.replica.read(MONTHLY_PATH), null);
	const saved = await checkpointStore.getMeta<{ pending: Array<{ period: string }> }>(
		MONTHLY_PROJECTION_CHECKPOINT_META_KEY,
	);
	assert.deepEqual(saved?.pending.map((item) => item.period), ["2026-08"]);
});

test("统一队列停止后 active Monthly 构建结果不得写入 Vault", async () => {
	const workQueue = new LowPriorityWorkQueue(() => ({
		setTimeout: (callback, delay) => globalThis.setTimeout(callback, delay) as unknown as number,
		clearTimeout: (timer) => globalThis.clearTimeout(timer as unknown as NodeJS.Timeout),
	}));
	const fixture = createFixture({ "Daily/2026-08-01.md": DAILY_A }, () => true, {
		currentPeriod: () => "2026-08",
		workQueue,
	});
	let releaseBuild = (): void => undefined;
	const buildGate = new Promise<void>((resolve) => { releaseBuild = resolve; });
	let markBuildStarted = (): void => undefined;
	const buildStarted = new Promise<void>((resolve) => { markBuildStarted = resolve; });
	const originalBuild = fixture.inputBuilder.build.bind(fixture.inputBuilder);
	fixture.inputBuilder.build = async (period) => {
		markBuildStarted();
		await buildGate;
		return originalBuild(period);
	};
	await fixture.coordinator.initialize();
	const running = fixture.coordinator.run(true);
	await buildStarted;

	workQueue.stop();
	releaseBuild();

	assert.deepEqual(await running, { projected: 0, failed: 0 });
	assert.equal(fixture.replica.read(MONTHLY_PATH), null);
});

test("当前月和实际变更月份优先，并在每个月份完成后让出事件循环", async () => {
	let yieldCount = 0;
	const priorities: number[] = [];
	const fixture = createFixture({
		"Daily/2026-07-01.md": "- 09:00 July\n",
		"Daily/2026-08-01.md": "- 09:00 August\n",
	}, () => true, {
		currentPeriod: () => "2026-08",
		yieldControl: async () => { yieldCount += 1; },
		workQueue: {
			signal: new AbortController().signal,
			run: async <T>(priority: number, action: () => Promise<T>): Promise<T> => {
				priorities.push(priority);
				return action();
			},
		},
	});
	await fixture.coordinator.initialize();
	await fixture.coordinator.run(true);
	yieldCount = 0;
	priorities.length = 0;
	const projectedOrder: string[] = [];
	const originalBuild = fixture.inputBuilder.build.bind(fixture.inputBuilder);
	fixture.inputBuilder.build = async (period) => {
		projectedOrder.push(period);
		return originalBuild(period);
	};

	await fixture.coordinator.invalidateChangedPeriods(["2026-07", "2026-08"]);
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 2, failed: 0 });
	assert.deepEqual(projectedOrder, ["2026-08", "2026-07"]);
	assert.equal(yieldCount, 2);
	assert.equal(priorities.length, 2);
});

test("大月份在 Daily 解析和投影构建期间按预算多次让出事件循环", async () => {
	let yieldCount = 0;
	const dailyContent = Array.from({ length: 600 }, (_, index) => (
		`- 09:00 memo ${index}`
	)).join("\n");
	const fixture = createFixture({
		"Daily/2026-08-01.md": `${dailyContent}\n`,
	}, () => true, {
		currentPeriod: () => "2026-08",
		yieldControl: async () => { yieldCount += 1; },
		sliceBudgetMs: 60_000,
	});

	await fixture.coordinator.initialize();
	yieldCount = 0;
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });

	assert.ok(yieldCount > 1);
	assert.match(fixture.replica.read(MONTHLY_PATH) ?? "", /memo 599/u);
});

test("删除或损坏 Monthly 后可从 Daily 恢复，且绝不反向修改 Daily", async () => {
	const fixture = createFixture({ "Daily/2026-08-01.md": DAILY_A });
	const dailyBefore = fixture.replica.read("Daily/2026-08-01.md");
	await fixture.coordinator.rebuildPeriod("2026-08");
	const expected = fixture.replica.read(MONTHLY_PATH);
	const monthlyFile = fixture.replica.app.vault.getAbstractFileByPath(MONTHLY_PATH);
	assert.ok(monthlyFile instanceof TFile);

	fixture.replica.remove(MONTHLY_PATH);
	await invokeDeleted(fixture.coordinator, monthlyFile);
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });
	assert.equal(fixture.replica.read(MONTHLY_PATH), expected);

	fixture.replica.replace(MONTHLY_PATH, "<!-- knomo:monthly-archive -->\n\nbroken monthly\n");
	const corruptedFile = fixture.replica.app.vault.getAbstractFileByPath(MONTHLY_PATH);
	assert.ok(corruptedFile instanceof TFile);
	await invokeChanged(fixture.coordinator, corruptedFile);
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });
	assert.equal(fixture.replica.read(MONTHLY_PATH), expected);
	assert.equal(fixture.replica.read("Daily/2026-08-01.md"), dailyBefore);
});

test("相同输出 no-op，Monthly 自写事件不会形成再次投影", async () => {
	const fixture = createFixture({ "Daily/2026-08-01.md": DAILY_A });
	let processCount = 0;
	let createCount = 0;
	const vault = fixture.replica.app.vault as unknown as {
		process(file: TFile, update: (content: string) => string): Promise<string>;
		create(path: string, content: string): Promise<TFile>;
	};
	const originalProcess = vault.process.bind(vault);
	const originalCreate = vault.create.bind(vault);
	vault.process = async (file, update) => {
		processCount += 1;
		return originalProcess(file, update);
	};
	vault.create = async (path, content) => {
		createCount += 1;
		return originalCreate(path, content);
	};

	await fixture.coordinator.rebuildPeriod("2026-08");
	assert.equal(createCount, 1);
	assert.equal(processCount, 0);
	const monthlyFile = fixture.replica.app.vault.getAbstractFileByPath(MONTHLY_PATH);
	assert.ok(monthlyFile instanceof TFile);
	await invokeChanged(fixture.coordinator, monthlyFile);
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 0, failed: 0 });
	await fixture.coordinator.rebuildPeriod("2026-08");
	assert.equal(createCount, 1);
	assert.equal(processCount, 0);
	assert.deepEqual(fixture.coordinator.getProjectionMetadata("2026-08"), {
		sourceDigest: assertString(fixture.coordinator.getProjectionMetadata("2026-08")?.sourceDigest),
		outputHash: assertString(fixture.coordinator.getProjectionMetadata("2026-08")?.outputHash),
	});
});

test("Daily 事件直接失效 Monthly，不经过 Catalog 扫描或 coverage", async () => {
	const fixture = createFixture({ "Daily/2026-08-01.md": DAILY_A });
	await fixture.coordinator.rebuildPeriod("2026-08");
	fixture.replica.replace("Daily/2026-08-01.md", "## Memos\n- 09:00 changed directly\n");
	const dailyFile = fixture.replica.app.vault.getAbstractFileByPath("Daily/2026-08-01.md");
	assert.ok(dailyFile instanceof TFile);
	await invokeVaultChanged(fixture.coordinator, dailyFile);
	assert.equal(fixture.coordinator.getProjectionState(), "stale");

	assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });
	assert.equal(fixture.coordinator.getProjectionState(), "ready");
	assert.match(fixture.replica.read(MONTHLY_PATH) ?? "", /changed directly/u);
});

test("非 Markdown 文件不写 checkpoint，Daily 改为无扩展名后移除旧投影", async (t) => {
	const daily = "Daily/2026-08-02.md", extensionless = "Daily/2026-08-02";
	const store = new InMemoryMemoCatalogStore();
	const writes = t.mock.method(store, "setMeta");
	const f = createFixture({ [daily]: "- 09:00 original memo\n", "other.md": "- 10:00 unrelated\n" },
		undefined, { checkpointStore: store });
	await f.coordinator.initialize();
	const unrelated = f.replica.app.vault.getAbstractFileByPath("other.md");
	assert.ok(unrelated instanceof TFile);
	const before = writes.mock.callCount();
	await invokeVaultChanged(f.coordinator, unrelated);
	assert.equal(writes.mock.callCount(), before);
	await f.coordinator.run(true);
	assert.match(f.replica.read(MONTHLY_PATH)!, /original memo/u);

	f.replica.remove(daily);
	const moved = await f.replica.app.vault.create(extensionless, "- 09:00 original memo\n");
	await (f.coordinator as unknown as { handleFileRenamed(file: TFile, oldPath: string): Promise<void> })
		.handleFileRenamed(moved, daily);
	await f.coordinator.run(true);
	assert.doesNotMatch(f.replica.read(MONTHLY_PATH)!, /original memo/u);
	assert.deepEqual(await f.inputBuilder.listDailyPeriods(), []);
});

test("Daily inventory 中的源暂不可读时保留旧 Monthly，文件事件后再收敛", async () => {
	const missingPath = "Daily/2026-08-02.md";
	const fixture = createFixture({
		"Daily/2026-07-01.md": "## Memos\n- 09:00 July original\n",
		"Daily/2026-08-01.md": DAILY_A,
		[missingPath]: DAILY_B,
	});
	await fixture.coordinator.rebuildPeriod("2026-07");
	await fixture.coordinator.rebuildPeriod("2026-08");
	const monthlyBefore = fixture.replica.read(MONTHLY_PATH);
	const metadataBefore = fixture.coordinator.getProjectionMetadata("2026-08");
	assert.ok(monthlyBefore !== null);
	assert.ok(metadataBefore !== null);

	fixture.replica.replace("Daily/2026-07-01.md", "## Memos\n- 09:00 July changed\n");
	fixture.replica.replace("Daily/2026-08-01.md", "## Memos\n- 09:00 August changed\n");
	fixture.replica.remove(missingPath);
	await fixture.coordinator.invalidatePeriods(["2026-07", "2026-08"]);
	let augustBuildCount = 0;
	const originalBuild = fixture.inputBuilder.build.bind(fixture.inputBuilder);
	fixture.inputBuilder.build = async (period, runtime) => {
		if (period === "2026-08") augustBuildCount += 1;
		return originalBuild(period, runtime);
	};

	assert.deepEqual(await fixture.coordinator.run(false), { projected: 1, failed: 0 });
	assert.equal(augustBuildCount, 1);
	assert.match(fixture.replica.read("Memos/2026-07.md") ?? "", /July changed/u);
	assert.equal(fixture.replica.read(MONTHLY_PATH), monthlyBefore);
	assert.deepEqual(fixture.coordinator.getProjectionMetadata("2026-08"), metadataBefore);
	assert.deepEqual(fixture.coordinator.getFailedPeriods(), []);
	assert.equal(fixture.coordinator.getProjectionState(), "stale");

	assert.deepEqual(await fixture.coordinator.run(false), { projected: 0, failed: 0 });
	assert.equal(augustBuildCount, 1);

	const restoredFile = await fixture.replica.app.vault.create(missingPath, DAILY_B);
	await invokeVaultChanged(fixture.coordinator, restoredFile);
	assert.deepEqual(await fixture.coordinator.run(false), { projected: 1, failed: 0 });
	assert.equal(augustBuildCount, 2);
	assert.match(fixture.replica.read(MONTHLY_PATH) ?? "", /August changed/u);
	assert.match(fixture.replica.read(MONTHLY_PATH) ?? "", /ambiguous memo/u);
	assert.equal(fixture.coordinator.getProjectionState(), "ready");
});

test("Monthly 写入失败只留下 stale projection，Daily 与其他运行时不受影响", async () => {
	const fixture = createFixture({ "Daily/2026-08-01.md": DAILY_A });
	const dailyBefore = fixture.replica.read("Daily/2026-08-01.md");
	const vault = fixture.replica.app.vault as unknown as {
		create(path: string, content: string): Promise<TFile>;
	};
	const originalCreate = vault.create.bind(vault);
	let fail = true;
	vault.create = async (path, content) => {
		if (fail) throw new Error("injected monthly write failure");
		return originalCreate(path, content);
	};

	assert.deepEqual(await fixture.coordinator.rebuildPeriod("2026-08"), { projected: 0, failed: 1 });
	assert.deepEqual(fixture.coordinator.getFailedPeriods(), ["2026-08"]);
	assert.equal(fixture.coordinator.getProjectionState(), "failed");
	assert.equal(fixture.replica.read("Daily/2026-08-01.md"), dailyBefore);

	fail = false;
	assert.deepEqual(await fixture.coordinator.rebuildPeriod("2026-08"), { projected: 1, failed: 0 });
	assert.deepEqual(fixture.coordinator.getFailedPeriods(), []);
	assert.equal(fixture.coordinator.getProjectionState(), "ready");
	assert.match(fixture.replica.read(MONTHLY_PATH) ?? "", /unresolved memo/u);
	assert.equal(fixture.replica.read("Daily/2026-08-01.md"), dailyBefore);
});

test("配置冲突暂停 Monthly，显式解决后才允许覆盖", async () => {
	let projectionAllowed = false;
	const fixture = createFixture({ "Daily/2026-08-01.md": DAILY_A }, () => projectionAllowed);
	const dailyBefore = fixture.replica.read("Daily/2026-08-01.md");

	assert.deepEqual(await fixture.coordinator.rebuildPeriod("2026-08"), { projected: 0, failed: 0 });
	assert.equal(fixture.coordinator.getProjectionState(), "stale");
	assert.equal(fixture.replica.read(MONTHLY_PATH), null);
	assert.equal(fixture.replica.read("Daily/2026-08-01.md"), dailyBefore);

	projectionAllowed = true;
	await fixture.coordinator.handleConfigurationChanged();
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });
	assert.equal(fixture.coordinator.getProjectionState(), "ready");
	assert.match(fixture.replica.read(MONTHLY_PATH) ?? "", /unresolved memo/u);
});

test("投影进行中再次失效不会丢失更新", async () => {
	const fixture = createFixture({ "Daily/2026-08-01.md": DAILY_A });
	const vault = fixture.replica.app.vault as unknown as {
		create(path: string, content: string): Promise<TFile>;
	};
	const originalCreate = vault.create.bind(vault);
	let invalidatedDuringWrite = false;
	vault.create = async (path, content) => {
		if (!invalidatedDuringWrite) {
			invalidatedDuringWrite = true;
			fixture.replica.replace("Daily/2026-08-01.md", "## Memos\n- 09:00 updated while projecting\n");
			await fixture.coordinator.invalidatePeriods(["2026-08"]);
		}
		return originalCreate(path, content);
	};

	// create 调用内部已开始写入，无法撤销；但不得把旧版本登记为完成。
	assert.deepEqual(await fixture.coordinator.rebuildPeriod("2026-08"), { projected: 0, failed: 0 });
	assert.match(fixture.replica.read(MONTHLY_PATH) ?? "", /unresolved memo/u);
	assert.equal(fixture.coordinator.getProjectionMetadata("2026-08"), null);
	assert.deepEqual(await fixture.coordinator.run(true), { projected: 1, failed: 0 });
	assert.match(fixture.replica.read(MONTHLY_PATH) ?? "", /updated while projecting/u);
});

test("不同设备对相同 Daily 与 settings 生成 byte-identical Monthly", async () => {
	const left = createFixture({
		"Daily/2026-08-02.md": DAILY_B,
		"Daily/2026-08-01.md": DAILY_A,
	});
	const right = createFixture({
		"Daily/2026-08-01.md": DAILY_A,
		"Daily/2026-08-02.md": DAILY_B,
	});

	await left.coordinator.rebuildPeriod("2026-08");
	await right.coordinator.rebuildPeriod("2026-08");
	assert.equal(left.replica.read(MONTHLY_PATH), right.replica.read(MONTHLY_PATH));
	assert.deepEqual(left.coordinator.getProjectionMetadata("2026-08"), right.coordinator.getProjectionMetadata("2026-08"));

	left.replica.remove(MONTHLY_PATH);
	right.replica.remove(MONTHLY_PATH);
	await left.coordinator.rebuildPeriod("2026-08");
	await right.coordinator.rebuildPeriod("2026-08");
	assert.equal(left.replica.read(MONTHLY_PATH), right.replica.read(MONTHLY_PATH));
});

test("Monthly 与 Daily 乱序到达和同步突发只造成暂时 stale，最终按 Daily 收敛", async () => {
	const dailyPath = "Daily/2026-08-01.md";
	const left = createFixture({ [dailyPath]: DAILY_A });
	const right = createFixture({ [dailyPath]: DAILY_A });
	await left.coordinator.rebuildPeriod("2026-08");
	await right.coordinator.rebuildPeriod("2026-08");

	const burst = [
		"## Memos\n- 09:00 first burst\n",
		"## Memos\n- 09:00 second burst @2026-08-03\n",
		"## Memos\n- 09:00 final burst @2026-08-04\n- [ ] 10:00 final task\n",
	];
	for (const content of burst) {
		left.replica.replace(dailyPath, content);
		const dailyFile = left.replica.app.vault.getAbstractFileByPath(dailyPath);
		assert.ok(dailyFile instanceof TFile);
		await invokeVaultChanged(left.coordinator, dailyFile);
	}
	assert.deepEqual(await left.coordinator.run(true), { projected: 1, failed: 0 });
	const finalMonthly = left.replica.read(MONTHLY_PATH);
	assert.ok(finalMonthly !== null);

	// 新 Monthly 先到、Daily 仍旧时允许短暂回退，但不得反向修改 Daily。
	right.replica.replace(MONTHLY_PATH, finalMonthly);
	const monthlyFile = right.replica.app.vault.getAbstractFileByPath(MONTHLY_PATH);
	assert.ok(monthlyFile instanceof TFile);
	await invokeChanged(right.coordinator, monthlyFile);
	assert.deepEqual(await right.coordinator.run(true), { projected: 1, failed: 0 });
	assert.equal(right.replica.read(dailyPath), DAILY_A);
	assert.notEqual(right.replica.read(MONTHLY_PATH), finalMonthly);

	// 最终 Daily 到达后，投影自然收敛到相同字节。
	right.replica.replace(dailyPath, burst[burst.length - 1] ?? "");
	const syncedDailyFile = right.replica.app.vault.getAbstractFileByPath(dailyPath);
	assert.ok(syncedDailyFile instanceof TFile);
	await invokeVaultChanged(right.coordinator, syncedDailyFile);
	assert.deepEqual(await right.coordinator.run(true), { projected: 1, failed: 0 });
	assert.equal(right.replica.read(MONTHLY_PATH), finalMonthly);
	assert.equal(right.replica.read(dailyPath), burst[burst.length - 1]);
});

function createFixture(
	initialFiles: Readonly<Record<string, string>>,
	isProjectionAllowed: () => boolean = () => true,
	options: {
		currentPeriod?: () => string;
		sliceBudgetMs?: number;
		yieldControl?: () => Promise<void>;
		workQueue?: LowPriorityWorkRunner;
		checkpointStore?: MemoCatalogStore;
		listCatalogPeriods?: () => Promise<string[]>;
		dailyInventory?: DailyInventoryIndex;
		now?: () => number;
		retryDelayMs?: number;
	} = {},
) {
	const replica = new InMemoryVault(initialFiles);
	(replica.app as unknown as { workspace: unknown }).workspace = {
		layoutReady: true,
		containerEl: {
			win: { setTimeout: () => 1, clearTimeout: () => undefined },
		},
	};
	const parser = new DiaryMemoParser(async (bytes) => createHash("sha256").update(bytes).digest("hex"));
	const settings: MonthlyProjectionSettings = {
		monthlyMemoFolder: "Memos",
		monthlyMemoFileFormat: "YYYY-MM.md",
		monthlyDateHeadingFormat: "## YYYY-MM-DD",
		monthlyDateOrder: "asc",
		locale: "en",
	};
	const inputBuilder = new MonthlyProjectionInputBuilder(replica.app, parser, {
		getDailyConfig: () => ({ folder: "Daily", format: "YYYY-MM-DD" }),
		getSettings: () => settings,
		dailyInventory: options.dailyInventory,
	});
	const coordinator = new MonthlyProjectionCoordinator(replica.app, {
		inputBuilder,
		selfWriteTracker: new SelfWriteTracker(),
		checkpointStore: options.checkpointStore,
		listCatalogPeriods: options.listCatalogPeriods,
		isProjectionAllowed,
		debounceMs: 0,
		cooldownMs: 0,
		now: options.now,
		retryDelayMs: options.retryDelayMs,
		currentPeriod: options.currentPeriod ?? (() => "2026-08"),
		sliceBudgetMs: options.sliceBudgetMs,
		yieldControl: options.yieldControl ?? (() => Promise.resolve()),
		workQueue: options.workQueue,
	});
	return { replica, inputBuilder, coordinator, settings };
}

function startCatalogForMonthly(f: ReturnType<typeof createFixture>, store: MemoCatalogStore, dailyInventory: DailyInventoryIndex) {
	const app = {
		...f.replica.app,
		vault: { ...f.replica.app.vault, on: () => ({}) },
		workspace: { layoutReady: true, containerEl: {
			doc: { visibilityState: "visible" }, win: { setTimeout, clearTimeout },
		} },
	} as unknown as typeof f.replica.app;
	const cleanups: Array<() => void> = [];
	const notices: Array<{ periods: readonly string[]; change: string }> = [];
	const catalog = new CatalogIndexCoordinator(app, new MemoCatalogService(store), new DiaryMemoParser(),
		async () => ({ folder: "Daily", format: "YYYY-MM-DD" }), {
			dailyInventory,
			onDailyPeriodsChanged: (periods, change) => {
				notices.push({ periods, change });
				return f.coordinator.handleCatalogPeriodsChanged(periods, change);
			},
		});
	catalog.start({ registerEvent() {}, registerDomEvent() {}, register: (callback: () => void) => cleanups.push(callback) } as never);
	return { catalog, notices, stop: () => cleanups.forEach(cleanup => cleanup()) };
}

async function runScheduledMonthly(h: ReturnType<typeof startRegisteredEvents>): Promise<void> {
	await h.settle();
	assert.equal(h.timers.size, 1);
	const callback = [...h.timers.values()][0]!;
	h.timers.clear();
	callback();
	await h.settle();
}

async function invokeChanged(coordinator: MonthlyProjectionCoordinator, file: TFile): Promise<void> {
	await (coordinator as unknown as { handleMonthlyFileChanged(value: unknown): Promise<void> })
		.handleMonthlyFileChanged(file);
}

async function invokeVaultChanged(coordinator: MonthlyProjectionCoordinator, file: TFile): Promise<void> {
	await (coordinator as unknown as { handleFileChanged(value: unknown): Promise<void> })
		.handleFileChanged(file);
}

async function invokeDeleted(coordinator: MonthlyProjectionCoordinator, file: TFile): Promise<void> {
	await (coordinator as unknown as { handleFileDeleted(value: unknown): Promise<void> })
		.handleFileDeleted(file);
}

function assertString(value: string | undefined): string {
	assert.equal(typeof value, "string");
	return value ?? "";
}

test("同一范围失联又恢复时，重启尚未完成的启动历史核验", async () => {
	const { buildDailyInventoryScopeKey } = await import("../src/services/DailyInventoryIndex");
	const scope = buildDailyInventoryScopeKey({ folder: "Daily", format: "YYYY-MM-DD" });
	const inventory = new DailyInventoryIndex();
	const july = "Daily/2026-07-01.md", june = "Daily/2026-06-01.md";
	const f = createFixture({
		[july]: "- 09:00 July\n",
		[june]: "- 09:00 missed June\n",
		"Memos/2026-07.md": "<!-- knomo:monthly-archive -->\nprevious\n",
	}, () => inventory.hasScope(scope), { dailyInventory: inventory });
	const entries = f.replica.app.vault.getMarkdownFiles().filter(file => file.path.startsWith("Daily/")).map(file => ({
		sourcePath: file.path, logicalDate: file.basename, mtime: file.stat.mtime, size: file.stat.size,
	}));
	inventory.replace(entries, scope);
	const reading = deferred(), release = deferred();
	const read = f.replica.app.vault.readBinary;
	let block = true;
	f.replica.app.vault.readBinary = async file => {
		if (block && file.path === "Memos/2026-07.md") {
			block = false;
			reading.resolve();
			await release.promise;
		}
		return read(file);
	};
	const starting = f.coordinator.initialize();
	await reading.promise;
	inventory.invalidate();
	// 先让旧读取观察到失联；启动可能正常结束，但历史月份仍有待处理。
	release.resolve();
	await starting;
	inventory.replace(entries, scope);
	await f.coordinator.resumeConfirmedInventory();
	await f.coordinator.run(true);
	assert.match(f.replica.read("Memos/2026-06.md") ?? "", /missed June/u);
	assert.equal(f.coordinator.getProjectionState(), "ready");
});
