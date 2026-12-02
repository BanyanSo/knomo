import assert from "node:assert/strict";
import test, { before, type TestContext } from "node:test";
import "fake-indexeddb/auto";
import type { App, PluginManifest } from "obsidian";
import { ensureObsidianStub } from "./helpers/obsidianStub";
import type { CatalogQueryPage } from "../src/types/catalog";
import type { FavoriteService } from "../src/services/FavoriteService";
import type { BeaconService } from "../src/services/BeaconService";
import type { MemoCommandService } from "../src/services/MemoCommandService";
import { DEFAULT_DAILY_HEADING } from "../src/constants";

let Plugin: typeof import("../src/main").default;
let Settings: typeof import("../src/services/SettingsService").SettingsService;
let Daily: typeof import("../src/services/DailyNotesProvider").DailyNotesProvider;
let Indexed: typeof import("../src/services/IndexedDbMemoCatalogStore").IndexedDbMemoCatalogStore;
let Memory: typeof import("../src/services/MemoCatalogStore").InMemoryMemoCatalogStore;
let Coordinator: typeof import("../src/services/CatalogIndexCoordinator").CatalogIndexCoordinator;
let initializeCatalogCoordinator: InstanceType<typeof Coordinator>["initialize"];
let Current: typeof import("../src/services/KnomoCurrentConfigService").KnomoCurrentConfigService;
let Monthly: typeof import("../src/services/MonthlyProjectionCoordinator").MonthlyProjectionCoordinator;
let initializeMonthly: InstanceType<typeof Monthly>["initialize"];
let configureMonthly: InstanceType<typeof Monthly>["handleConfigurationChanged"];
let startMonthly: InstanceType<typeof Monthly>["start"];
let Bootstrap: typeof import("../src/services/KnomoStartupBootstrapService").KnomoStartupBootstrapService;

before(async () => {
	await ensureObsidianStub();
	({ default: Plugin } = await import("../src/main"));
	({ SettingsService: Settings } = await import("../src/services/SettingsService"));
	({ DailyNotesProvider: Daily } = await import("../src/services/DailyNotesProvider"));
	({ IndexedDbMemoCatalogStore: Indexed } = await import("../src/services/IndexedDbMemoCatalogStore"));
	({ InMemoryMemoCatalogStore: Memory } = await import("../src/services/MemoCatalogStore"));
	({ CatalogIndexCoordinator: Coordinator } = await import("../src/services/CatalogIndexCoordinator"));
	initializeCatalogCoordinator = Coordinator.prototype.initialize;
	({ KnomoCurrentConfigService: Current } = await import("../src/services/KnomoCurrentConfigService"));
	({ MonthlyProjectionCoordinator: Monthly } = await import("../src/services/MonthlyProjectionCoordinator"));
	initializeMonthly = Monthly.prototype.initialize;
	configureMonthly = Monthly.prototype.handleConfigurationChanged;
	startMonthly = Monthly.prototype.start;
	({ KnomoStartupBootstrapService: Bootstrap } = await import("../src/services/KnomoStartupBootstrapService"));
});

function deferred() {
	let resolve!: () => void;
	let reject!: (reason: unknown) => void;
	const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

// 只推进一个事件循环边界，不依赖任意毫秒延迟。
const turn = () => new Promise<void>(resolve => setImmediate(resolve));

test("生产启动与外部配置入口加载灯标，损坏引用和读取失败只降级灯标", async t => {
	const h = harness(t);
	const loading = h.plugin.onload(); h.release(); await loading;
	const beacon = (h.plugin as unknown as { beaconService: import("../src/services/BeaconService").BeaconService }).beaconService;
	assert.equal(beacon.getSnapshot().state, "unset");
	const saved = h.saved() as Record<string, unknown>;
	const withBeacon = { ...saved, beacon: { invalid: true }, unknownField: "preserve" };
	await h.plugin.saveData(withBeacon);
	await h.plugin.onExternalSettingsChange();
	assert.equal(beacon.getSnapshot().state, "unavailable");
	assert.deepEqual((h.saved() as Record<string, unknown>).beacon, withBeacon.beacon);
	assert.equal((h.saved() as Record<string, unknown>).unknownField, "preserve");
	const read = h.plugin.loadData;
	const { Notice } = await import("obsidian");
	const notices = (Notice as unknown as { messages: string[] }).messages;
	const noticeCount = notices.length;
	h.plugin.loadData = async () => { throw new Error("unavailable"); };
	await h.plugin.onExternalSettingsChange();
	assert.equal(beacon.getSnapshot().reason, "unreadable");
	assert.equal(notices.length, noticeCount);
	await assert.rejects(beacon.remove(beacon.getSnapshot().selection));
	assert.deepEqual((h.saved() as Record<string, unknown>).beacon, withBeacon.beacon);
	assert.equal((h.saved() as Record<string, unknown>).unknownField, "preserve");
	h.plugin.loadData = read;
	await h.plugin.onExternalSettingsChange();
	await beacon.remove(beacon.getSnapshot().selection);
	assert.equal(beacon.getSnapshot().state, "unset");
	assert.equal((h.saved() as Record<string, unknown>).unknownField, "preserve");
	h.plugin.unload();
});

test("等待灯标读取不阻断视图注册，卸载后的读取结果不继续发布", async t => {
	const h = harness(t), entered = deferred(), release = deferred();
	let reads = 0;
	h.plugin.loadData = async () => {
		if (++reads === 2) { entered.resolve(); await release.promise; }
		return h.saved();
	};
	t.after(() => release.resolve());
	const loading = h.plugin.onload(); h.release(); await entered.promise;
	h.plugin.unload(); release.resolve(); await loading;
	assert.equal(h.calls.includes("view"), true);
	assert.equal(h.getPrimary().getLifecycle().writable, false);
});

for (const mark of ["favorite", "beacon"] as const) test(`${mark} 正文写入遵守维护屏障，维护等待已开始的操作`, async t => {
	const h = harness(t, "ready", true);
	const loading = h.plugin.onload(); h.release(); await loading;
	t.after(() => h.monthly.resolve());
	const { InMemoryVault } = await import("./helpers/InMemoryVault");
	const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const path = "Daily/2026-10-13.md", content = "- 09:00 memo\n";
	const vault = new InMemoryVault({ [path]: content });
	Object.assign(h.plugin.app.vault, vault.app.vault);
	Object.assign(h.plugin.app.workspace, { layoutReady: true, getActiveViewOfType: () => null });
	const runtime = h.plugin as unknown as {
		favoriteService: FavoriteService; beaconService: BeaconService;
		memoCommandService: MemoCommandService; catalogIndexCoordinator: InstanceType<typeof Coordinator>;
	};
	t.mock.method(runtime.catalogIndexCoordinator, "replaceCommittedFile", async () => undefined);
	await runtime.beaconService.reload();
	await runtime.favoriteService.retry();
	const parsed = await new DiaryMemoParser().parse({ sourcePath: path, logicalDate: "2026-10-13", bytes: Buffer.from(content) });
	const markMemo = () => mark === "favorite" ? runtime.favoriteService.star(parsed.observations[0]!)
		: runtime.beaconService.set(parsed.observations[0]!);
	const pause = (action: () => Promise<void>) => runtime.memoCommandService.runWithMutationsPaused(action);
	await pause(async () => {
		await assert.rejects(markMemo(), /being rebuilt/u);
		assert.equal(vault.read(path), content);
	});

	const entered = deferred(), release = deferred();
	t.after(() => release.resolve());
	const process = h.plugin.app.vault.process.bind(h.plugin.app.vault);
	h.plugin.app.vault.process = async (file, update) => {
		if (file.path === path) { entered.resolve(); await release.promise; }
		return process(file, update);
	};
	const marking = markMemo();
	await entered.promise;
	let maintenanceStarted = false;
	const maintenance = pause(async () => { maintenanceStarted = true; });
	await turn();
	assert.equal(maintenanceStarted, false);
	release.resolve();
	await Promise.all([marking, maintenance]);
	assert.equal(maintenanceStarted, true);
	assert.match(vault.read(path)!, / \^[a-z0-9-]+\n$/iu);
});

for (const degraded of [false, true]) test(`首次生成灯标锚点后文件通知晚到，精确落盘、${degraded ? "索引故障仍展示" : "Catalog 接管"}与幂等保存`, async t => {
	const h = harness(t, "ready", true);
	const loading = h.plugin.onload(); h.release(); await loading;
	t.after(() => h.monthly.resolve());
	const { TFile, TFolder } = await import("obsidian"), { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
	const { parseBeaconReference } = await import("../src/utils/pluginData");
	const file = Object.assign(new TFile(), { path: "Daily/2026-10-13.md", extension: "md", stat: { mtime: 1, size: 0 } });
	let content = "- 09:00 before\n", indexUnavailable = false;
	let lateFileNotice = false, fileNotices = 0;
	let beforeBinaryRead: (() => Promise<void>) | undefined;
	const parser = new DiaryMemoParser();
	const source = async () => ({ path: file.path, logicalDate: "2026-10-13", content,
		...await parser.parse({ sourcePath: file.path, logicalDate: "2026-10-13", bytes: Buffer.from(content) }) });
	Object.assign(h.plugin.app.workspace, { getActiveViewOfType: () => null });
	const dailyFolder = Object.assign(new TFolder(), { path: "Daily", children: [file] });
	Object.assign(h.plugin.app.vault, { getAbstractFileByPath: (path: string) => path === file.path ? file : path === "Daily" ? dailyFolder : null,
		read: async () => content, readBinary: async () => {
			await beforeBinaryRead?.();
			if (lateFileNotice) {
				lateFileNotice = false;
				file.stat = { ctime: 1, mtime: file.stat.mtime + 1, size: Buffer.byteLength(content) };
				fileNotices++;
			}
			return Buffer.from(content);
		},
		process: async (_file: unknown, update: (text: string) => string) => {
			content = update(content); indexUnavailable = degraded; lateFileNotice = fileNotices === 0;
		} });
	const runtime = h.plugin as unknown as {
		beaconService: import("../src/services/BeaconService").BeaconService;
		catalogIndexCoordinator: InstanceType<typeof Coordinator>;
		memoCatalogService: import("../src/services/MemoCatalogService").MemoCatalogService;
		catalogReadService: import("../src/services/CatalogReadService").CatalogReadService;
		memoCommandService: import("../src/services/MemoCommandService").MemoCommandService;
	};
	let stamp = 1, writes = 0;
	const save = h.plugin.saveData.bind(h.plugin);
	t.mock.method(h.plugin, "saveData", async (data: unknown) => { writes++; await save(data); });
	const publish = async (input: import("../src/services/MarkdownMutationService").MarkdownCatalogCommitInput) => {
		await runtime.memoCatalogService.replaceFile({ inventory: { sourcePath: file.path, logicalDate: input.logicalDate, mtime: stamp++, size: content.length },
			...input.parsed, parserVersion: 19, settingsFingerprint: "test", auditedAt: stamp });
	};
	t.mock.method(runtime.catalogIndexCoordinator, "replaceCommittedFile", async (input: import("../src/services/MarkdownMutationService").MarkdownCatalogCommitInput) => {
		if (indexUnavailable) throw new Error("Catalog publication failed"); await publish(input);
	});
	const store = runtime.memoCatalogService.getStore(), getCoverage = store.getCoverage.bind(store);
	t.mock.method(store, "getCoverage", async () => { if (indexUnavailable) throw new Error("Catalog unavailable"); return getCoverage(); });
	const before = await source();
	await publish({ file, logicalDate: before.logicalDate, content, parsed: { ...before, observations: [...before.observations] } });
	assert.equal(h.getCurrent().getStatus(), "missing");
	await runtime.beaconService.set(before.observations[0]!);
	assert.equal(fileNotices, 1);
	assert.equal(runtime.beaconService.getSnapshot().state, "ready", "首次设置无需等待 Monthly 配置核验");
	h.monthly.resolve(); await h.getCurrent().initialize();
	const savingBefore = writes;
	const item = runtime.beaconService.getSnapshot().memo!.catalog!;
	const operation = runtime.memoCommandService.startEdit(item, "after");
	await Promise.all([operation.dailyCommitted, operation.settled]);
	await runtime.beaconService.refresh();
	const binding = parseBeaconReference((h.saved() as { beacon: unknown }).beacon)!;
	assert.equal(content, `- 09:00 after ^${binding.blockId}\n`);
	assert.equal(runtime.beaconService.getSnapshot().memo?.contentSnapshot, "after");
	const after = await source(), saved = h.saved() as { beacon: unknown };
	assert.equal(parseBeaconReference(saved.beacon)!.blockId, binding.blockId);
	assert.equal(runtime.beaconService.getSnapshot().memo!.catalog!.observationHandle.sourceRevision, after.sourceRevision);
	assert.equal(writes - savingBefore, 0);
	assert.equal(await runtime.catalogReadService.getFileSourceRevision(file.path), degraded ? before.sourceRevision : after.sourceRevision);
	await runtime.beaconService.refresh(); assert.equal(writes - savingBefore, 0);
	if (degraded) { h.plugin.unload(); return; }

	const originalLoad = h.plugin.loadData.bind(h.plugin);
	let failConfigRead = false;
	t.mock.method(h.plugin, "loadData", async () => {
		if (failConfigRead) throw new Error("Plugin data read failed");
		return originalLoad();
	});
	const entered = deferred(), release = deferred();
	beforeBinaryRead = async () => { entered.resolve(); await release.promise; };
	content = content.replace("09:00", "10:00");
	runtime.beaconService.sourceChanged(file.path);
	const slow = runtime.beaconService.refresh();
	await entered.promise;
	failConfigRead = true;
	await h.plugin.onExternalSettingsChange();
	release.resolve(); await slow;
	assert.equal(runtime.beaconService.getSnapshot().reason, "unreadable");
	assert.equal(parseBeaconReference((h.saved() as { beacon: unknown }).beacon)?.memoTime, "09:00");

	failConfigRead = false; beforeBinaryRead = undefined;
	await h.plugin.onExternalSettingsChange();
	assert.equal(runtime.beaconService.getSnapshot().state, "ready");
	assert.equal(parseBeaconReference((h.saved() as { beacon: unknown }).beacon)?.memoTime, "10:00");
	const unloading = deferred(), late = deferred();
	beforeBinaryRead = async () => { unloading.resolve(); await late.promise; };
	runtime.beaconService.sourceChanged(file.path);
	const duringUnload = runtime.beaconService.refresh();
	await unloading.promise;
	const lastSnapshot = runtime.beaconService.getSnapshot();
	h.plugin.unload();
	late.resolve(); await duringUnload;
	assert.equal(runtime.beaconService.getSnapshot(), lastSnapshot);
});

for (const mode of ["not-ready", "disabled", "settings-failed"] as const) {
	test(`生产装配的 Monthly 事件在 ${mode} 时保留待协调状态，卸载后不再发布`, async t => {
		const h = harness(t, mode === "disabled" ? "disabled" : "ready", true);
		h.plugin.app.workspace.layoutReady = true;
		const listeners = new Map<string, (...args: unknown[]) => void>();
		const start = Monthly.prototype.start;
		t.mock.method(Monthly.prototype, "start", function (this: InstanceType<typeof Monthly>, owner: import("obsidian").Component) {
			const vault = h.plugin.app.vault, on = vault.on;
			vault.on = ((name: string, callback: (...args: unknown[]) => void) => {
				listeners.set(name, callback); return on.call(vault, name as never, callback as never);
			}) as never;
			try { start.call(this, owner); } finally { vault.on = on; }
		});
		if (mode === "settings-failed") h.plugin.loadData = async () => { throw new Error("settings unreadable"); };
		const loading = h.plugin.onload(); h.release(); await loading;
		const runtime = h.plugin as unknown as { monthlyProjectionCoordinator: InstanceType<typeof Monthly> };
		const monthly = runtime.monthlyProjectionCoordinator;
		const { TFile } = await import("obsidian");
		const file = Object.assign(new TFile(), { path: "Daily/2026-10-13.md" });
		for (const event of ["create", "modify", "delete", "rename"]) listeners.get(event)!(file, "Daily/2026-09-13.md");
		await turn();
		assert.equal(monthly.getProjectionState(), "stale");
		assert.ok((monthly as unknown as { reconciliationVersion: number }).reconciliationVersion >= 4);
		const version = (monthly as unknown as { reconciliationVersion: number }).reconciliationVersion;
		h.plugin.unload();
		listeners.get("modify")!(file); await turn();
		assert.equal((monthly as unknown as { reconciliationVersion: number }).reconciliationVersion, version);
	});
}

const savedSettings = { monthlyMemoFolder: "Archive", dailyHeading: "## Capture" };
const completedMarker = { completed: true, legacySystemRoot: "Archive/_knomo-system", sourceRevision: "a".repeat(64) };
for (const [state, marker, settings] of [
	["缺失", undefined, savedSettings],
	["已完成", completedMarker, savedSettings],
	["损坏", { completed: false }, savedSettings],
	["是唯一字段", completedMarker, undefined],
] as const) {
	test(`旧迁移标记${state}时，启动和设置重试不处理旧目录`, async t => {
		const h = harness(t, "ready", true);
		const { InMemoryVault } = await import("./helpers/InMemoryVault");
		const original = { "Archive/_knomo-system/indexes/memo-index-2026-08.json": "{}" };
		const vault = new InMemoryVault(original);
		const oldFolderAccesses: string[] = [];
		const lookup = vault.app.vault.getAbstractFileByPath;
		vault.app.vault.getAbstractFileByPath = path => {
			if (path.startsWith("Archive/_knomo-system")) oldFolderAccesses.push(path);
			return lookup(path);
		};
		Object.assign(h.plugin.app.vault, vault.app.vault);
		let retryRuntimeState!: () => Promise<void>;
		Object.assign(h.plugin, {
			addSettingTab: (tab: { retryRuntimeState(): Promise<void> }) => {
				retryRuntimeState = () => tab.retryRuntimeState();
			},
		});
		await h.plugin.saveData({
			...(settings === undefined ? {} : { settings }),
			...(marker === undefined ? {} : { legacyMigration: marker }),
		});

		const loading = h.plugin.onload();
		h.release();
		await loading;
		h.layout();
		h.monthly.resolve();
		await h.getBootstrap().initialize();
		h.background.resolve();
		await turn();
		await retryRuntimeState();

		assert.equal((await h.queries[0])!.lifecycle.state, "ready");
		assert.equal(h.getBootstrap().getSnapshot().status, "ready");
		assert.equal(h.plugin.settingsService.getSettings().dailyHeading, settings?.dailyHeading ?? DEFAULT_DAILY_HEADING);
		const persisted = h.saved() as { settings?: { timeBuoyEnabled?: boolean }; legacyMigration?: unknown };
		assert.equal(persisted.settings?.timeBuoyEnabled, true);
		assert.deepEqual(persisted.legacyMigration, marker);
		assert.deepEqual(oldFolderAccesses, []);
		assert.deepEqual(vault.snapshot(), original);
	});
}

for (const stage of ["read", "process", "committed"] as const) {
	test(`普通 Daily 写入在 ${stage} 阶段卸载插件，取消未提交写入并保留已提交正文`, async t => {
		const h = harness(t);
		const loading = h.plugin.onload();
		h.release();
		await loading;
		const { TFile } = await import("obsidian");
		const { DiaryMemoParser } = await import("../src/services/DiaryMemoParser");
		const file = Object.assign(new TFile(), { path: "Daily/2026-10-13.md" });
		const before = "- 09:00 before\n";
		let content = before;
		let writes = 0;
		let published = 0;
		Object.assign(h.plugin, { updateCommittedCatalogPartition: async () => { published++; } });
		const entered = deferred(), release = deferred();
		t.after(() => release.resolve());
		const app = h.plugin.app;
		Object.assign(app.workspace, { getActiveViewOfType: () => null });
		Object.assign(app.vault, {
			getAbstractFileByPath: () => file,
			read: async () => {
				if (stage === "read") { entered.resolve(); await release.promise; }
				return content;
			},
			process: async (_file: unknown, update: (value: string) => string) => {
				if (stage !== "read") { entered.resolve(); await release.promise; }
				content = update(content);
				writes++;
				if (stage === "committed") h.plugin.unload();
				return content;
			},
		});
		const parsed = await new DiaryMemoParser().parse({ sourcePath: file.path, logicalDate: "2026-10-13", bytes: Buffer.from(before) });
		const command = (h.plugin as unknown as { memoCommandService: import("../src/services/MemoCommandService").MemoCommandService }).memoCommandService;
		const editing = command.startEdit({ observationHandle: parsed.observations[0]! } as unknown as import("../src/types/catalogView").CatalogMemoItem, "after");
		const rejected = stage === "committed" ? null : Promise.all([
			assert.rejects(editing.dailyCommitted, /abort|cancel/iu), assert.rejects(editing.settled, /abort|cancel/iu),
		]);
		await entered.promise;
		if (stage !== "committed") h.plugin.unload();
		release.resolve();
		if (stage === "committed") {
			await editing.dailyCommitted;
			assert.equal((await editing.settled).localRefreshPending, true);
		} else await rejected;
		assert.equal(content, stage === "committed" ? before.replace("before", "after") : before);
		assert.equal(writes, stage === "committed" ? 1 : 0);
		assert.equal(published, 0);
	});
}

test("生产手动刷新合并重复请求并刷新 Catalog 和视图", async () => {
	let refreshed = 0, views = 0;
	const result = { scannedFiles: 1, created: 0, updated: 0, deleted: 0, skipped: 1, failed: 0, errors: [] };
	const plugin = Object.create(Plugin.prototype) as { runManualRefresh(): Promise<unknown> };
	Object.assign(plugin, {
		manualRefreshPromise: null,
		memoCommandService: { refreshLocalCatalog: async () => { refreshed++; return result; } },
		refreshOpenViews: async () => { views++; },
	});
	const first = plugin.runManualRefresh();
	assert.equal(plugin.runManualRefresh(), first);
	assert.equal(await first, result);
	assert.equal(refreshed, 1);
	assert.equal(views, 1);
});

function harness(t: TestContext, dailyState: "ready" | "disabled" | "unavailable" = "ready", p2 = false) {
	const settings = deferred(), daily = deferred(), db = deferred(), defaults = deferred(), background = deferred();
	const monthly = deferred();
	if (!p2) monthly.resolve();
	const calls: string[] = [];
	const layouts: Array<() => void> = [];
	const queries: Array<Promise<CatalogQueryPage>> = [];
	let primary: InstanceType<typeof Indexed> | undefined;
	let provider: InstanceType<typeof Daily> | undefined;
	let current: InstanceType<typeof Current> | undefined;
	let bootstrap: InstanceType<typeof Bootstrap> | undefined;
	let saved: unknown = p2 ? { dailyHeading: "## Capture", memoTimeFormat: "HH:mm" } : { timeBuoyEnabled: false };
	const app = {
		vault: { configDir: ".obsidian", getName: () => t.name, on: () => ({}), offref() {},
			adapter: { read: async () => { throw new Error("Daily unavailable"); } },
			getConfig: () => [], setConfig: async () => undefined },
		metadataCache: { on: () => ({}) },
		workspace: { layoutReady: false, containerEl: { win: { setTimeout, clearTimeout }, doc: { visibilityState: "visible", body: { removeClass() {}, findAll: () => [] } } },
			on: () => ({}), getLeavesOfType: () => [], onLayoutReady: (callback: () => void) => {
				if (app.workspace.layoutReady) callback();
				else layouts.push(callback);
			} },
		...(dailyState === "unavailable" ? {} : { internalPlugins: { plugins: {
			"daily-notes": { enabled: dailyState === "ready", instance: dailyState === "ready" ? { options: { folder: "Daily", format: "YYYY-MM-DD" } } : undefined },
		} } }),
	} as unknown as App;
	const plugin = new Plugin(app, {} as PluginManifest);
	Object.assign(plugin, {
		app, manifest: { version: "test" }, loadData: async () => saved,
		saveData: async (value: unknown) => { saved = value; },
		registerView: () => {
			calls.push("view");
			// 模拟 layout-ready 之前恢复视图的首次真实 store 查询。
			const catalog = (plugin as unknown as { memoCatalogService: import("../src/services/MemoCatalogService").MemoCatalogService }).memoCatalogService;
			const query = catalog.query({ limit: 10 });
			// 部分卸载用例不消费首次查询；观察拒绝，原 promise 仍保留给结果断言。
			void query.catch(() => undefined);
			queries.push(query);
		},
		registerHoverLinkSource() {}, addRibbonIcon() {}, addCommand() {}, registerObsidianProtocolHandler() {}, addSettingTab() {},
	});
	const loadSettings = Settings.prototype.loadSettings;
	t.mock.method(Settings.prototype, "loadSettings", async function (this: InstanceType<typeof Settings>) {
		calls.push("settings");
		await settings.promise;
		return loadSettings.call(this);
	});
	const timeDefault = Settings.prototype.initializeTimeBuoyDefault;
	t.mock.method(Settings.prototype, "initializeTimeBuoyDefault", async function (this: InstanceType<typeof Settings>) {
		calls.push("defaults");
		await defaults.promise;
		return p2 ? timeDefault.call(this) : this.getSettings();
	});
	const monthlyDefault = Settings.prototype.initializeMonthlyExcludeDefault;
	t.mock.method(Settings.prototype, "initializeMonthlyExcludeDefault", async function (this: InstanceType<typeof Settings>) {
		calls.push("monthly-defaults");
		await monthly.promise;
		return p2 ? monthlyDefault.call(this) : this.getSettings();
	});
	const initialize = Current.prototype.initialize;
	t.mock.method(Current.prototype, "initialize", function (this: InstanceType<typeof Current>) {
		current = this;
		return initialize.call(this);
	});
	const verify = Settings.prototype.verifyCurrentSettings;
	t.mock.method(Settings.prototype, "verifyCurrentSettings", function (this: InstanceType<typeof Settings>, ...args: Parameters<typeof verify>) {
		calls.push("verify");
		return verify.apply(this, args);
	});
	const bootstrapInitialize = Bootstrap.prototype.initialize;
	t.mock.method(Bootstrap.prototype, "initialize", function (this: InstanceType<typeof Bootstrap>, ...args: Parameters<typeof bootstrapInitialize>) {
		bootstrap = this;
		return bootstrapInitialize.apply(this, args);
	});
	t.mock.method(Monthly.prototype, "initialize", async () => { calls.push("monthly"); });
	t.mock.method(Monthly.prototype, "handleConfigurationChanged", async () => { calls.push("monthly-change"); });
	const loadDaily = Daily.prototype.loadConfig;
	t.mock.method(Daily.prototype, "loadConfig", async function (this: InstanceType<typeof Daily>) {
		provider = this;
		calls.push("daily");
		await daily.promise;
		return loadDaily.call(this);
	});
	const open = Indexed.prototype.open;
	t.mock.method(Indexed.prototype, "open", async function (this: InstanceType<typeof Indexed>) {
		primary = this;
		calls.push("db");
		await db.promise;
		await open.call(this);
		calls.push("db-ready");
	});
	const close = Indexed.prototype.close;
	t.mock.method(Indexed.prototype, "close", function (this: InstanceType<typeof Indexed>) {
		calls.push("close");
		close.call(this);
	});
	// 受控 inventory，不依赖真实文件扫描耗时。
	const fakeInitialize = t.mock.method(Coordinator.prototype, "initialize", () => background.promise);
	const confirmed = Coordinator.prototype.isDailyInventoryConfirmed;
	t.mock.method(Coordinator.prototype, "isDailyInventoryConfirmed", function (this: InstanceType<typeof Coordinator>) {
		return this.initialize === fakeInitialize || confirmed.call(this);
	});
	t.mock.method(Coordinator.prototype, "refreshLocalCatalog", async () => {
		calls.push("inventory");
		await background.promise;
		return { scannedFiles: 0, created: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, errors: [] };
	});
	t.after(() => { plugin.unload(); background.resolve(); });
	return { plugin, calls, settings, daily, db, defaults, queries, layouts, monthly, background,
		getCurrent: () => current!, getBootstrap: () => bootstrap!, saved: () => saved,
		layout: () => { Object.assign(app.workspace, { layoutReady: true }); layouts.splice(0).forEach(callback => callback()); },
		getPrimary: () => primary!, getDaily: () => provider!,
		release: () => { settings.resolve(); daily.resolve(); db.resolve(); defaults.resolve(); } };
}

test("P1 三分支先启动再汇合，默认值仍等待设置，视图恢复查询等待 DB", async t => {
	const h = harness(t);
	const loading = h.plugin.onload();
	await turn();
	assert.deepEqual(h.calls, ["settings", "daily", "db"]);
	h.settings.resolve();
	await turn();
	assert.equal(h.calls.includes("defaults"), true);
	h.daily.resolve();
	h.defaults.resolve();
	await turn();
	assert.equal(h.calls.includes("view"), false);
	h.db.resolve();
	await loading;
	assert.equal(h.calls.filter(call => call === "daily").length, 1);
	assert.ok(h.calls.indexOf("view") > h.calls.indexOf("db-ready"));
	const [page] = await Promise.all(h.queries);
	assert.equal(page!.lifecycle.state, "ready");
	assert.notEqual(page!.coverage.kind, "complete");
	assert.ok(h.calls.indexOf("monthly-defaults") > h.calls.indexOf("defaults"));
	assert.ok(h.layouts.length > 0);
});

for (const dailyState of ["disabled", "unavailable"] as const) {
	test(`P1 Daily ${dailyState} 只读取一次并保留未知配置`, async t => {
		const h = harness(t, dailyState);
		const loading = h.plugin.onload();
		h.release();
		await loading;
		assert.equal(h.calls.filter(call => call === "daily").length, 1);
		assert.equal(h.getDaily().getConfig(), null);
		assert.equal((await h.queries[0])!.lifecycle.state, "ready");
	});
}

test("P1 设置失败不初始化时间浮标默认值，其余分支仍完成", async t => {
	const h = harness(t);
	h.plugin.loadData = async () => { throw new Error("settings unreadable"); };
	const loading = h.plugin.onload();
	h.settings.resolve();
	h.daily.resolve(); h.db.resolve();
	await loading;
	assert.equal(h.calls.includes("defaults"), false);
	assert.equal(h.plugin.settingsService.getLoadStatus(), "unavailable");
	assert.equal(h.calls.filter(call => call === "daily").length, 1);
	assert.equal((await h.queries[0])!.lifecycle.state, "ready");
});

test("P1 DB 已打开仍等待时间浮标默认值，默认值失败保留现有关闭语义", async t => {
	const h = harness(t);
	const loading = h.plugin.onload();
	h.settings.resolve(); h.daily.resolve(); h.db.resolve();
	await turn();
	await h.getPrimary().open();
	assert.equal(h.calls.includes("defaults"), true);
	assert.equal(h.calls.includes("view"), false);
	h.defaults.reject(new Error("default persistence failed"));
	await loading;
	assert.equal(h.plugin.settingsService.getSettings().timeBuoyEnabled, false);
	assert.equal((await h.queries[0])!.lifecycle.state, "ready");
});

test("P1 DB 已打开但设置仍在等待时卸载，立即关闭连接且不再初始化默认值", async t => {
	const h = harness(t);
	const loading = h.plugin.onload();
	h.db.resolve();
	await h.getPrimary().open();
	h.plugin.unload();
	assert.equal(h.getPrimary().getLifecycle().writable, false);
	h.release();
	await loading;
	assert.equal(h.calls.includes("view"), false);
	assert.equal(h.calls.includes("defaults"), false);
});

test("P1 后续装配抛错也关闭已打开的数据库", async t => {
	const h = harness(t);
	h.plugin.registerView = () => { throw new Error("view registration failed"); };
	const loading = h.plugin.onload();
	h.release();
	await assert.rejects(loading, /view registration failed/);
	assert.equal(h.getPrimary().getLifecycle().writable, false);
});

test("P1 DB 拒绝立即处理并降级，慢设置期间无未处理 rejection", async t => {
	const h = harness(t);
	const loading = h.plugin.onload();
	h.db.reject(new Error("IndexedDB unavailable"));
	await turn();
	h.settings.resolve(); h.daily.resolve(); h.defaults.resolve();
	await loading;
	assert.equal((await h.queries[0])!.lifecycle.persistent, false);
	assert.notEqual((await h.queries[0])!.coverage.kind, "complete");
});

for (const fallback of [false, true]) {
	test(`P1 等待 open 时卸载，晚到的 ${fallback ? "fallback" : "DB"} 关闭且不注册视图`, async t => {
		const h = harness(t);
		const loading = h.plugin.onload();
		await turn();
		h.plugin.unload();
		if (fallback) h.db.reject(new Error("IndexedDB unavailable"));
		h.release();
		await loading;
		assert.equal(h.calls.includes("view"), false);
		assert.equal(h.calls.includes("defaults"), false);
		assert.equal(h.layouts.length, 0);
		assert.ok(h.calls.includes("close"));
		assert.equal(h.getPrimary().getLifecycle().writable, false);
		const catalog = (h.plugin as unknown as { memoCatalogService: import("../src/services/MemoCatalogService").MemoCatalogService }).memoCatalogService;
		await assert.rejects(catalog.query({ limit: 10 }));
	});
}

test("P1 DB 与 fallback 均失败时及时收尾，慢设置完成后不继续装配", async t => {
	const h = harness(t);
	t.mock.method(Memory.prototype, "open", async () => { throw new Error("fallback failed"); });
	const loading = h.plugin.onload();
	const rejected = assert.rejects(loading, /fallback failed/);
	h.db.reject(new Error("primary failed"));
	await turn();
	h.release();
	await rejected;
	await turn();
	assert.ok(h.calls.includes("close"));
	assert.equal(h.calls.includes("defaults"), false);
	assert.equal(h.calls.includes("view"), false);
});

test("P2 默认值与核验串行且复用，配置不等待 inventory，Monthly 等待两者", async t => {
	const h = harness(t, "ready", true);
	const loading = h.plugin.onload();
	h.release();
	await loading;
	h.layout();
	await turn();
	assert.equal(h.calls.filter(call => call === "monthly-defaults").length, 1);
	assert.equal(h.calls.includes("verify"), false);
	assert.equal(h.calls.includes("monthly"), false);
	const sameAttempt = h.getCurrent().initialize();
	h.monthly.resolve();
	await sameAttempt;
	await turn();
	assert.equal(h.getCurrent().getStatus(), "ready");
	assert.equal(h.getBootstrap().getSnapshot().status, "ready");
	assert.equal(h.calls.filter(call => call === "verify").length, 1);
	assert.equal(h.calls.includes("monthly"), false);
	const saved = h.saved() as { settings: Record<string, unknown> };
	assert.equal(saved.settings.dailyHeading, "## Capture");
	assert.equal(saved.settings.memoTimeFormat, "HH:mm");
	assert.equal(saved.settings.timeBuoyEnabled, true);
	assert.equal(saved.settings.excludeMonthlyMemosFromObsidian, true);
	assert.equal(saved.settings.currentConfigInitialized, true);
	h.background.resolve();
	await turn();
	assert.equal(h.calls.filter(call => call === "monthly").length, 1);
	assert.equal(h.calls.filter(call => call === "verify").length, 1);
});

test("P2 Catalog inventory 失败不阻断独立配置和 Bootstrap 就绪", async t => {
	const h = harness(t, "ready", true);
	const loading = h.plugin.onload(); h.release(); await loading;
	h.layout();
	h.background.reject(new Error("inventory failed"));
	h.monthly.resolve();
	await turn();
	assert.equal(h.getCurrent().getStatus(), "ready");
	assert.equal(h.getBootstrap().getSnapshot().status, "ready");
	assert.equal(h.calls.includes("monthly"), false);
});

test("布局前可打开视图、保存草稿并记录 Daily，首轮清点完成后才放行 Monthly 和 prime", { timeout: 5000 }, async t => {
	const h = harness(t);
	t.mock.method(Coordinator.prototype, "initialize", initializeCatalogCoordinator);
	const { InMemoryVault } = await import("./helpers/InMemoryVault");
	const { emptyComposerDraft, LocalComposerDraftStore } = await import("../src/ui/LocalComposerDraftStore");
	const { CatalogReadService } = await import("../src/services/CatalogReadService");
	const vault = new InMemoryVault();
	const app = h.plugin.app;
	Object.assign(app.vault, vault.app.vault);
	const enumerate = t.mock.method(app.vault, "getMarkdownFiles");
	const prime = t.mock.method(CatalogReadService.prototype, "prime", async () => undefined);
	const monthlyStarted = deferred();
	t.mock.method(Monthly.prototype, "initialize", async () => { monthlyStarted.resolve(); });
	const state = new Map<string, unknown>();
	Object.assign(app, { loadLocalStorage: (key: string) => state.get(key), saveLocalStorage: (key: string, value: unknown) => state.set(key, value) });
	const leaf = { view: null, setViewState: t.mock.fn(async () => undefined) };
	Object.assign(app.workspace, { getLeaf: () => leaf, revealLeaf: async () => undefined, setActiveLeaf: () => undefined, getActiveViewOfType: () => null });
	const loading = h.plugin.onload(); h.release(); await loading;
	const runtime = h.plugin as unknown as {
		memoCommandService: MemoCommandService; catalogIndexCoordinator: InstanceType<typeof Coordinator>;
		runtimeInitializationPromise: Promise<boolean>;
	};
	await h.plugin.activateView();
	assert.deepEqual(leaf.setViewState.mock.calls[0]?.arguments, [{ type: "knomo-view", active: true }]);
	const drafts = new LocalComposerDraftStore(app, () => assert.fail("draft persistence failed"));
	const draft = emptyComposerDraft();
	draft.active.content = "startup draft";
	drafts.update(draft);
	assert.equal(drafts.draft.active.content, "startup draft");
	assert.equal(state.size, 1);
	await h.getCurrent().initialize();
	const record = runtime.memoCommandService.startCreate(drafts.draft.active.content);
	await record.dailyCommitted;
	assert.equal((await record.settled).localRefreshPending, false);
	assert.ok(Object.values(vault.snapshot()).some(content => content.includes("startup draft")));
	assert.equal(enumerate.mock.callCount(), 0);
	assert.equal(prime.mock.callCount(), 0);
	assert.equal(runtime.catalogIndexCoordinator.captureDefaultFeedInventory(), null);

	h.layout();
	assert.equal(await runtime.runtimeInitializationPromise, true);
	await monthlyStarted.promise;
	await runtime.catalogIndexCoordinator.waitForIdle();
	assert.equal(prime.mock.callCount(), 1);
	assert.ok(enumerate.mock.callCount() > 0);
	assert.equal(runtime.catalogIndexCoordinator.captureDefaultFeedInventory()?.coverage, "full");
});

test("真实 Catalog 首次清单读取失败，窗口可见后的自动恢复启动 Monthly", { timeout: 5000 }, async t => {
	const h = harness(t);
	const { InMemoryVault } = await import("./helpers/InMemoryVault");
	const vault = new InMemoryVault();
	await vault.app.vault.createFolder("Daily");
	Object.assign(h.plugin.app.vault, vault.app.vault);
	let reads = 0;
	const firstInventory = deferred();
	t.mock.method(Coordinator.prototype, "initialize", async function (this: InstanceType<typeof Coordinator>) {
		const runtime = this as unknown as { getDailyConfig: () => Promise<import("../src/services/DailyNoteService").DailyNotesConfig> };
		const getConfig = runtime.getDailyConfig;
		runtime.getDailyConfig = async () => {
			if (++reads === 1) throw new Error("temporary inventory read failure");
			return getConfig();
		};
		await initializeCatalogCoordinator.call(this);
		firstInventory.resolve();
	});
	const doc = new EventTarget();
	const container = h.plugin.app.workspace.containerEl;
	Object.assign(container.doc, { addEventListener: doc.addEventListener.bind(doc), removeEventListener: doc.removeEventListener.bind(doc) });
	const started = deferred();
	t.mock.method(Monthly.prototype, "initialize", async () => { started.resolve(); });
	const loading = h.plugin.onload(); h.release(); await loading;
	const catalog = (h.plugin as unknown as { catalogIndexCoordinator: InstanceType<typeof Coordinator> }).catalogIndexCoordinator;
	await h.getCurrent().initialize(); h.layout();
	await firstInventory.promise;
	assert.equal(catalog.getScanSnapshot().failedFileCount, 1);
	assert.equal((h.plugin as unknown as { monthlyProjectionCoordinator: InstanceType<typeof Monthly> }).monthlyProjectionCoordinator.getProjectionState(), "stale");
	Object.assign(container.doc, { visibilityState: "hidden" });
	doc.dispatchEvent(new Event("visibilitychange"));
	Object.assign(container.doc, { visibilityState: "visible" });
	doc.dispatchEvent(new Event("visibilitychange"));
	await catalog.waitForIdle();
	assert.equal(catalog.getScanSnapshot().failedFileCount, 0);
	await started.promise;
	assert.equal(reads, 2);
});

test("仅调整 Monthly 排序时更新投影和视图，不重验 Catalog inventory", async t => {
	const h = harness(t);
	const loading = h.plugin.onload(); h.release(); await loading;
	h.layout(); h.background.resolve(); await turn();
	let views = 0;
	t.mock.method(h.plugin as unknown as { queueRefreshOpenViews(): Promise<void> }, "queueRefreshOpenViews", async () => { views++; });
	const current = h.getCurrent();
	const previous = current.getEffectiveConfig().monthly.dateOrder;
	const next = previous === "asc" ? "desc" : "asc";
	const orders: string[] = [];
	const projection = deferred();
	t.mock.method(Monthly.prototype, "handleConfigurationChanged", async () => {
		orders.push(current.getEffectiveConfig().monthly.dateOrder);
		await projection.promise;
	});
	await h.plugin.settingsService.updateSettings({ monthlyDateOrder: next });
	let refreshed = false;
	const refresh = current.refreshLocalConfig().then(() => { refreshed = true; });
	await turn();
	assert.equal(h.calls.includes("inventory"), false);
	assert.deepEqual(orders, [next]);
	assert.equal(refreshed, false);
	projection.resolve(); await refresh;
	assert.ok(views > 0);
});

test("Daily 写入标题变化不重验 Catalog 或重排 Monthly，模板变化重新确认范围", async t => {
	const h = harness(t);
	const loading = h.plugin.onload(); h.release(); await loading;
	h.layout(); h.background.resolve(); await turn();
	const daily = h.plugin.app as unknown as { internalPlugins: { plugins: {
		"daily-notes": { instance: { options: { template?: string } } };
	} } };
	await h.plugin.settingsService.updateSettings({ dailyHeading: "## New heading" });
	await h.getCurrent().refreshLocalConfig();
	assert.equal(h.getCurrent().getEffectiveConfig().daily.headings[0], "## New heading");
	assert.equal(h.calls.includes("inventory"), false);
	assert.equal(h.calls.includes("monthly-change"), false);
	daily.internalPlugins.plugins["daily-notes"].instance.options.template = "Templates/Journal";
	await h.getDaily().loadConfig();
	await h.getCurrent().refreshLocalConfig();
	assert.equal(h.calls.includes("inventory"), true);
	assert.equal(h.getDaily().getConfig()?.template, "Templates/Journal");
});

for (const inFlight of [false, true]) test(`Daily 标题核验期间删除 Monthly，${inFlight ? "旧通知仍在执行时" : "同配置空闲时"}恢复后自动重建`,
	{ timeout: 6500 }, async t => {
	const h = harness(t);
	t.mock.method(Coordinator.prototype, "initialize", initializeCatalogCoordinator);
	const { InMemoryVault } = await import("./helpers/InMemoryVault");
	const vault = new InMemoryVault({ "Daily/2026-08-03.md": "## Memos\n- 09:00 archived memo\n" });
	Object.assign(h.plugin.app.vault, vault.app.vault);
	const listeners = new Map<string, (...args: unknown[]) => void>();
	t.mock.method(Monthly.prototype, "start", function (this: InstanceType<typeof Monthly>, owner: import("obsidian").Component) {
		const hostVault = h.plugin.app.vault;
		const on = hostVault.on;
		hostVault.on = ((name: string, listener: (...args: unknown[]) => void) => {
			listeners.set(name, listener);
			return on.call(hostVault, name as never, listener as never);
		}) as never;
		try { startMonthly.call(this, owner); } finally { hostVault.on = on; }
	});
	const initialized = deferred();
	t.mock.method(Monthly.prototype, "initialize", async function (this: InstanceType<typeof Monthly>) {
		await initializeMonthly.call(this);
		initialized.resolve();
	});
	t.mock.method(Monthly.prototype, "handleConfigurationChanged", configureMonthly);
	const loading = h.plugin.onload(); h.release(); await loading;
	h.layout(); h.background.resolve(); await initialized.promise;
	const monthly = (h.plugin as unknown as { monthlyProjectionCoordinator: InstanceType<typeof Monthly> }).monthlyProjectionCoordinator;
	await monthly.rebuildPeriod("2026-08");
	const path = vault.paths().find(name => name.startsWith("Knomo/") && name.includes("2026-08"));
	assert.ok(path);
	assert.match(vault.read(path)!, /archived memo/u);
	const previousChange = deferred(), releasePrevious = deferred();
	if (inFlight) {
		const { MonthlyProjectionInputBuilder } = await import("../src/services/MonthlyProjectionInputBuilder");
		const getConfiguration = MonthlyProjectionInputBuilder.prototype.getConfigurationSnapshot;
		let first = true;
		t.mock.method(MonthlyProjectionInputBuilder.prototype, "getConfigurationSnapshot", async function (this: InstanceType<typeof MonthlyProjectionInputBuilder>) {
			const snapshot = await getConfiguration.call(this);
			if (first) { first = false; previousChange.resolve(); await releasePrevious.promise; }
			return snapshot;
		});
		await h.plugin.settingsService.updateSettings({ monthlyDateOrder: "desc" });
		await previousChange.promise;
	}
	const verification = deferred(), release = deferred(), restored = deferred();
	const verify = h.plugin.settingsService.verifyCurrentSettings.bind(h.plugin.settingsService);
	t.mock.method(h.plugin.settingsService, "verifyCurrentSettings", async (...args: Parameters<typeof verify>) => {
		verification.resolve(); await release.promise; await verify(...args);
	});
	const create = h.plugin.app.vault.create.bind(h.plugin.app.vault);
	t.mock.method(h.plugin.app.vault, "create", async (name: string, text: string) => {
		const file = await create(name, text);
		if (name === path) restored.resolve();
		return file;
	});
	const changed = h.plugin.settingsService.updateSettings({ dailyHeading: "## Changed write heading" });
	await verification.promise;
	assert.equal(h.getCurrent().isMonthlyProjectionAllowed(), false);
	const file = h.plugin.app.vault.getAbstractFileByPath(path);
	vault.remove(path);
	listeners.get("delete")!(file);
	await turn();
	assert.equal(monthly.getProjectionState(), "stale");
	assert.equal(monthly.needsConfigurationRecovery(), true);
	release.resolve();
	await changed;
	if (inFlight) {
		await h.getCurrent().initialize(); await turn();
		releasePrevious.resolve();
	}
	await restored.promise;
	assert.match(vault.read(path)!, /archived memo/u);
	assert.equal(h.calls.includes("inventory"), false);
});

test("外部 Daily 范围变化时重验 Catalog，并等待最新范围完成后再更新 Monthly", async t => {
	const h = harness(t);
	const loading = h.plugin.onload(); h.release(); await loading;
	h.layout(); h.background.resolve(); await turn();
	const inventory = deferred();
	const scopes: unknown[] = [];
	t.mock.method(Coordinator.prototype, "refreshLocalCatalog", async () => {
		scopes.push(h.getDaily().getConfig());
		if (scopes.length === 1) await inventory.promise;
	});
	const changeDaily = async (folder: string, format: string) => {
		Object.assign(h.plugin.app, { internalPlugins: { plugins: {
			"daily-notes": { enabled: true, instance: { options: { folder, format } } },
		} } });
		await h.getDaily().loadConfig();
	};
	const before = h.calls.filter(call => call === "monthly-change").length;
	await changeDaily("Journal", "YYYY-MM-DD");
	await turn();
	await changeDaily("Journal", "DD-MM-YYYY");
	assert.equal(scopes.length, 1);
	assert.equal(h.calls.filter(call => call === "monthly-change").length, before);
	inventory.resolve(); await turn();
	assert.deepEqual(scopes, [
		{ folder: "Journal", format: "YYYY-MM-DD" },
		{ folder: "Journal", format: "DD-MM-YYYY" },
	]);
	assert.equal(h.calls.filter(call => call === "monthly-change").length, before + 1);
});

test("外部设置读取失败后，同一 Daily 范围恢复时重验 Catalog", async t => {
	const h = harness(t);
	const loading = h.plugin.onload(); h.release(); await loading;
	h.layout(); h.background.resolve(); await turn();
	const read = h.plugin.loadData;
	h.plugin.loadData = async () => { throw new Error("settings unreadable"); };
	await h.plugin.onExternalSettingsChange(); await turn();
	assert.equal(h.getCurrent().isMonthlyProjectionAllowed(), false);
	assert.equal(h.calls.includes("inventory"), false);
	h.plugin.loadData = read;
	await h.plugin.onExternalSettingsChange(); await turn();
	assert.equal(h.getCurrent().isMonthlyProjectionAllowed(), true);
	assert.equal(h.calls.filter(call => call === "inventory").length, 1);
});

test("IndexedDB 从降级状态恢复后，对同一 Daily 范围执行完整核验", async t => {
	const open = Indexed.prototype.open;
	const h = harness(t);
	let unavailable = true;
	t.mock.method(Indexed.prototype, "open", async function (this: InstanceType<typeof Indexed>) {
		if (unavailable) throw new Error("IndexedDB unavailable");
		await open.call(this);
	});
	let retryRuntimeState!: () => Promise<void>;
	Object.assign(h.plugin, { addSettingTab: (tab: { retryRuntimeState(): Promise<void> }) => {
		retryRuntimeState = () => tab.retryRuntimeState();
	} });
	const loading = h.plugin.onload(); h.release(); await loading;
	h.layout(); h.background.resolve(); await turn();
	assert.equal((await h.queries[0])!.lifecycle.state, "degraded");
	unavailable = false;
	await retryRuntimeState();
	assert.equal(h.calls.filter(call => call === "inventory").length, 1);
});

for (const recovery of ["configuration", "manual"] as const) {
	test(`P2 首次 inventory 失败后 ${recovery} 刷新恢复 Catalog 和 Monthly`, async t => {
		const h = harness(t, "disabled", true);
		const inventory = deferred();
		let refreshes = 0;
		t.mock.method(Coordinator.prototype, "refreshLocalCatalog", async () => {
			refreshes++;
			await inventory.promise;
			return { scannedFiles: 1, created: 1, updated: 0, deleted: 0, skipped: 0, failed: 0, errors: [] };
		});
		t.mock.method(Monthly.prototype, "initialize", async function (this: InstanceType<typeof Monthly>) {
			assert.equal((this as unknown as { isProjectionAllowed(): boolean }).isProjectionAllowed(), true);
			h.calls.push("monthly");
		});
		const loading = h.plugin.onload(); h.release(); await loading;
		h.monthly.resolve();
		await h.getCurrent().initialize();
		h.background.reject(new Error("Daily disabled"));
		await turn();
		Object.assign(h.plugin.app, { internalPlugins: { plugins: {
			"daily-notes": { enabled: true, instance: { options: { folder: "Daily", format: "YYYY-MM-DD" } } },
		} } });
		if (recovery === "configuration") h.layout();
		await h.getDaily().loadConfig();
		const recovered = recovery === "configuration"
			? h.getCurrent().reloadConfiguration()
			: (h.plugin as unknown as { memoCommandService: { refreshLocalCatalog(): Promise<unknown> } }).memoCommandService.refreshLocalCatalog();
		await turn();
		assert.equal(refreshes, 1);
		assert.equal(h.calls.includes("monthly"), false);
		inventory.resolve();
		await recovered;
		assert.equal(h.calls.filter(call => call === "monthly").length, 1);
	});
}

test("P2 Monthly 单独初始化失败后可以重试并刷新视图", async t => {
	const h = harness(t, "ready", true);
	let refreshes = 0, views = 0, attempts = 0;
	t.mock.method(Coordinator.prototype, "refreshLocalCatalog", async () => { refreshes++; });
	t.mock.method(h.plugin as unknown as { queueRefreshOpenViews(): Promise<void> }, "queueRefreshOpenViews", async () => { views++; });
	t.mock.method(Monthly.prototype, "initialize", async () => {
		if (++attempts <= 2) throw new Error("Monthly unavailable");
		h.calls.push("monthly");
	});
	const loading = h.plugin.onload(); h.release(); await loading;
	h.monthly.resolve(); await h.getCurrent().initialize();
	h.background.resolve(); await turn();
	assert.equal(attempts, 1);
	h.layout();
	await h.getCurrent().reloadConfiguration();
	assert.equal(refreshes, 0);
	assert.ok(views > 0);
	assert.equal(h.calls.includes("monthly"), false);
	await h.getCurrent().reloadConfiguration();
	assert.equal(h.calls.includes("monthly"), true);
});

for (const unload of [false, true]) {
	test(`P2 inventory 恢复再次失败后${unload ? "卸载不放行 Monthly" : "仍可重新恢复"}`, async t => {
		const h = harness(t, "ready", true);
		const retry = deferred();
		let attempts = 0;
		t.mock.method(Coordinator.prototype, "refreshLocalCatalog", async () => {
			if (++attempts === 1) throw new Error("inventory still unavailable");
			await retry.promise;
		});
		const loading = h.plugin.onload(); h.release(); await loading;
		h.monthly.resolve(); await h.getCurrent().initialize();
		h.background.reject(new Error("inventory unavailable")); await turn();
		h.layout();
		await h.getCurrent().reloadConfiguration();
		assert.equal(h.calls.includes("monthly"), false);
		assert.equal(h.calls.includes("monthly-change"), false);
		const recovered = h.getCurrent().reloadConfiguration();
		await turn();
		assert.equal(attempts, 2);
		assert.equal(h.calls.includes("monthly"), false);
		if (unload) h.plugin.unload();
		retry.resolve(); await recovered;
		assert.equal(h.calls.includes("monthly"), !unload);
	});
}

test("P2 已初始化的 Catalog 普通刷新不暂停现有 Monthly 调度", async t => {
	const h = harness(t, "ready", true);
	const inventory = deferred();
	t.mock.method(Coordinator.prototype, "refreshLocalCatalog", () => inventory.promise);
	const loading = h.plugin.onload(); h.release(); await loading;
	h.monthly.resolve(); await h.getCurrent().initialize();
	h.background.resolve(); await turn();
	const runtime = h.plugin as unknown as {
		memoCommandService: { refreshLocalCatalog(): Promise<unknown> };
		monthlyProjectionCoordinator: InstanceType<typeof Monthly>;
	};
	assert.equal(runtime.monthlyProjectionCoordinator.getProjectionState(), "ready");
	const refreshed = runtime.memoCommandService.refreshLocalCatalog();
	await turn();
	assert.equal(runtime.monthlyProjectionCoordinator.getProjectionState(), "ready");
	inventory.resolve(); await refreshed;
});

test("P2 排除规则失败但 Settings 可读时继续核验并保留失败提示", async t => {
	const h = harness(t, "ready", true);
	Object.assign(h.plugin.app.vault, { getConfig: () => { throw new Error("exclude unreadable"); } });
	const loading = h.plugin.onload(); h.release(); await loading;
	h.monthly.resolve();
	await h.getCurrent().initialize();
	assert.equal(h.plugin.settingsService.hasMonthlyExcludeInitializationFailure(), true);
	assert.equal(h.getCurrent().getStatus(), "ready");
	assert.equal(h.calls.filter(call => call === "verify").length, 1);
});

test("P2 排除默认值持久化失败不标记 ready，Catalog 只读仍可用", async t => {
	const h = harness(t, "ready", true);
	const loading = h.plugin.onload(); h.release(); await loading;
	h.plugin.saveData = async () => { throw new Error("settings write failed"); };
	h.monthly.resolve();
	await assert.rejects(h.getCurrent().initialize());
	assert.notEqual(h.getCurrent().getStatus(), "ready");
	assert.equal((await h.queries[0])!.lifecycle.state, "ready");
	assert.equal(h.calls.includes("monthly"), false);
});

test("P2 显式 reload 等待旧默认值终态，再串行读取与核验", async t => {
	const h = harness(t, "ready", true);
	const loading = h.plugin.onload(); h.release(); await loading;
	const retry = h.getCurrent().reloadConfiguration();
	await turn();
	assert.equal(h.calls.filter(call => call === "settings").length, 1);
	assert.equal(h.calls.includes("verify"), false);
	h.monthly.resolve();
	await retry;
	assert.equal(h.calls.filter(call => call === "settings").length, 2);
	assert.equal(h.calls.filter(call => call === "verify").length, 2);
	assert.equal(h.getCurrent().getStatus(), "ready");
});

test("P2 Monthly 默认值等待中卸载，后到结果不再核验或发布就绪", async t => {
	const h = harness(t, "ready", true);
	const loading = h.plugin.onload(); h.release(); await loading;
	const pending = h.getCurrent().initialize();
	h.plugin.unload(); h.monthly.resolve();
	await assert.rejects(pending, /cancelled/);
	assert.equal(h.calls.includes("verify"), false);
	assert.notEqual(h.getCurrent().getStatus(), "ready");
	assert.notEqual(h.getBootstrap().getSnapshot().status, "ready");
});

test("生产入口保留未确认的目录变动和单条缺口，Catalog 清理失败仍可更新 Monthly", { timeout: 12000 }, async t => {
	const h = harness(t);
	const { InMemoryVault } = await import("./helpers/InMemoryVault");
	const oldFolder = "Daily/2026/09", newFolder = "Daily/2026/10";
	const oldPath = oldFolder + "/07.md", newPath = newFolder + "/07.md";
	const body = "- 09:00:42 from archived Daily\n";
	const vault = new InMemoryVault({ [oldPath]: body });
	const app = h.plugin.app;
	Object.assign(app.vault, vault.app.vault);
	Object.assign(app.metadataCache, { getFileCache: () => null });
	const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
	Object.assign(app.vault, { on: (name: string, callback: (...args: unknown[]) => void) => {
		const stored = listeners.get(name) ?? [];
		stored.push(callback);
		listeners.set(name, stored);
		return {};
	} });
	const emit = (name: string, ...args: unknown[]) => listeners.get(name)?.forEach(listener => listener(...args));
	const settings = app as unknown as { internalPlugins: { plugins: { "daily-notes": { instance: { options: { format: string } } } } } };
	settings.internalPlugins.plugins["daily-notes"].instance.options.format = "YYYY/MM/DD";
	t.mock.method(Coordinator.prototype, "initialize", initializeCatalogCoordinator);
	t.mock.method(Monthly.prototype, "handleConfigurationChanged", configureMonthly);
	const initialized = deferred();
	t.mock.method(Monthly.prototype, "initialize", async function (this: InstanceType<typeof Monthly>) {
		await initializeMonthly.call(this);
		initialized.resolve();
	});
	const loading = h.plugin.onload(); h.release(); await loading;
	h.layout(); h.background.resolve();
	await initialized.promise;
	const runtime = h.plugin as unknown as {
		monthlyProjectionCoordinator: InstanceType<typeof Monthly>;
		catalogIndexCoordinator: InstanceType<typeof Coordinator>;
		memoCatalogService: import("../src/services/MemoCatalogService").MemoCatalogService;
		memoCommandService: MemoCommandService;
	};
	const { monthlyProjectionCoordinator: monthly, catalogIndexCoordinator: catalog, memoCatalogService: store } = runtime;
	const archive = (period: string) => vault.paths().find(path => path.startsWith("Knomo/") && path.includes(period));
	await monthly.rebuildPeriod("2026-09");
	await catalog.waitForIdle();
	assert.match(vault.read(archive("2026-09")!)!, /09:00:42 from archived Daily/u);

	const old = app.vault.getAbstractFileByPath(oldFolder);
	assert.ok(old);
	vault.remove(oldPath);
	vault.remove(oldFolder);
	await app.vault.createFolder(newFolder);
	const oldArchive = vault.read(archive("2026-09")!);
	const disk = t.mock.method(app.vault.adapter, "exists", async (path: string) => path === newPath || vault.paths().includes(path));
	emit("rename", app.vault.getAbstractFileByPath(newFolder), oldFolder);
	await catalog.waitForIdle();
	await monthly.rebuildPeriod("2026-09");
	assert.equal(vault.read(archive("2026-09")!), oldArchive);
	assert.ok((await store.listFileHeaders()).some(header => header.sourcePath === oldPath));
	const moved = await app.vault.create(newPath, body);
	disk.mock.restore();
	emit("create", moved);
	await catalog.waitForIdle();
	await monthly.run(true);
	const headers = await store.listFileHeaders();
	assert.ok(headers.some(header => header.sourcePath === newPath));
	assert.ok(!headers.some(header => header.sourcePath === oldPath));
	assert.doesNotMatch(vault.read(archive("2026-09")!)!, /from archived Daily/u);
	assert.match(vault.read(archive("2026-10")!)!, /09:00:42 from archived Daily/u);

	vault.replace(newPath, "<!-- knomo:monthly-archive -->\n" + body);
	emit("modify", moved);
	await catalog.waitForIdle();
	await monthly.run(true);
	assert.ok(!(await store.listFileHeaders()).some(header => header.sourcePath === newPath));
	assert.doesNotMatch(vault.read(archive("2026-10")!)!, /from archived Daily/u);
	vault.replace(newPath, body);
	emit("modify", moved);
	await catalog.waitForIdle();
	await monthly.run(true);
	assert.ok((await store.listFileHeaders()).some(header => header.sourcePath === newPath));
	assert.match(vault.read(archive("2026-10")!)!, /from archived Daily/u);

	const octoberArchive = vault.read(archive("2026-10")!);
	const november = await app.vault.create("Daily/2026/11/01.md", "- 09:00 November before\n");
	emit("create", november);
	await catalog.waitForIdle();
	await monthly.rebuildPeriod("2026-11");
	assert.match(vault.read(archive("2026-11")!)!, /November before/u);
	const finishCheck = deferred();
	let probeFails = false;
	const probing = t.mock.method(app.vault.adapter, "exists", async (path: string) => {
		if (path !== newPath) return vault.paths().includes(path);
		await finishCheck.promise;
		if (probeFails) throw new Error("disk probe failed");
		return true;
	});
	try {
		vault.remove(newPath);
		emit("delete", moved);
		vault.replace(november.path, "- 09:00 healthy month\n");
		emit("modify", november);
		await monthly.rebuildPeriod("2026-10");
		await monthly.run(true);
		assert.equal(vault.read(archive("2026-10")!), octoberArchive);
		assert.match(vault.read(archive("2026-11")!)!, /healthy month/u);
		assert.ok((await store.listFileHeaders()).some(header => header.sourcePath === newPath));
		assert.deepEqual(probing.mock.calls.map(call => call.arguments[0]), [newPath]);
		finishCheck.resolve();
		await catalog.waitForIdle();
		await monthly.rebuildPeriod("2026-10");
		assert.equal(vault.read(archive("2026-10")!), octoberArchive);
		assert.ok((await store.listFileHeaders()).some(header => header.sourcePath === newPath));
		probeFails = true;
		emit("delete", moved);
		await catalog.waitForIdle();
		await monthly.rebuildPeriod("2026-10");
		assert.equal(vault.read(archive("2026-10")!), octoberArchive);
		assert.ok((await store.listFileHeaders()).some(header => header.sourcePath === newPath));
		assert.deepEqual(probing.mock.calls.map(call => call.arguments[0]), [newPath, newPath]);
	} finally {
		finishCheck.resolve();
		probing.mock.restore();
	}

	const restored = await app.vault.create(newPath, "- 10:00 restored from sync\n");
	emit("create", restored);
	await catalog.waitForIdle();
	await monthly.run(true);
	assert.match(vault.read(archive("2026-10")!)!, /10:00 restored from sync/u);
	assert.ok((await store.listFileHeaders()).some(header => header.sourcePath === newPath));

	const beforeQueuedDelete = vault.read(archive("2026-10")!);
	const deleteEntered = deferred(), continueDelete = deferred();
	let diskRestored = false;
	const existsDuringDelete = t.mock.method(app.vault.adapter, "exists", async (path: string) =>
		path === newPath ? diskRestored : vault.paths().includes(path));
	const catalogStore = store.getStore();
	const deletePartition = catalogStore.deleteFilePartition.bind(catalogStore);
	const gatedDeletion = t.mock.method(catalogStore, "deleteFilePartition", async (...args: Parameters<typeof deletePartition>) => {
		if (args[0] === newPath) {
			deleteEntered.resolve();
			await continueDelete.promise;
		}
		return deletePartition(...args);
	});
	try {
		vault.remove(newPath);
		emit("delete", restored);
		await deleteEntered.promise;
		diskRestored = true;
		continueDelete.resolve();
		await catalog.waitForIdle();
		await monthly.run(true);
		assert.equal(vault.read(archive("2026-10")!), beforeQueuedDelete);
		assert.ok((await store.listFileHeaders()).some(header => header.sourcePath === newPath));
		assert.deepEqual(existsDuringDelete.mock.calls.map(call => call.arguments[0]), [newPath, newPath]);
	} finally {
		continueDelete.resolve();
		gatedDeletion.mock.restore();
		existsDuringDelete.mock.restore();
	}

	vault.remove(newPath);
	emit("delete", restored);
	await catalog.waitForIdle();
	await monthly.run(true);
	assert.doesNotMatch(vault.read(archive("2026-10")!)!, /restored from sync/u);
	assert.ok(!(await store.listFileHeaders()).some(header => header.sourcePath === newPath));
});
