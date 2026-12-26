import { normalizeComposerToolbar } from "../src/settings/composerToolbar";
import assert from "node:assert/strict";
import test from "node:test";

import type { KnomoSettings } from "../src/types/settings";
import { ensureObsidianStub } from "./helpers/obsidianStub";

test("toolbar settings persist in plugin data, ignore device overrides and fail writes without publishing", async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({}, { settings: createSettings() });
	let local: unknown = null;
	Object.assign(plugin.app, {
		loadLocalStorage: () => local,
		saveLocalStorage: (_key: string, value: unknown) => { local = value; },
	});
	const service = new SettingsService(plugin as never);
	await service.loadSettings();
	const preferences = normalizeComposerToolbar({ order: ["bold", "tag"], hidden: ["bold", "tag"] });
	await service.updateSettings({ composerToolbar: preferences });
	assert.equal(plugin.saveCalls, 1);
	assert.deepEqual((plugin.savedData.settings as KnomoSettings).composerToolbar, preferences);
	assert.equal(Object.prototype.hasOwnProperty.call(local, "composerToolbar"), false);
	local = { composerToolbar: normalizeComposerToolbar(undefined) };
	await service.loadSettings();
	assert.deepEqual(service.getSettings().composerToolbar, preferences);
	const copy = service.getSettings();
	copy.composerToolbar.order.reverse();
	assert.deepEqual(service.getSettings().composerToolbar, preferences);
	const secondDevice = new SettingsService((await createPlugin({}, plugin.savedData)) as never);
	await secondDevice.loadSettings();
	assert.deepEqual(secondDevice.getSettings().composerToolbar, preferences);
	plugin.saveData = async () => { throw new Error("plugin data failure"); };
	await assert.rejects(service.updateSettings({ composerToolbar: normalizeComposerToolbar(undefined) }));
	assert.deepEqual(service.getSettings().composerToolbar, preferences);
});

test("时间流仅本地保存，关闭重载保留且失败不发布新值", async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({}, { settings: createSettings() });
	let local: unknown = null;
	Object.assign(plugin.app, {
		loadLocalStorage: () => local,
		saveLocalStorage: (_key: string, value: unknown) => { local = value; },
	});
	const service = new SettingsService(plugin as never);
	await service.loadSettings();
	assert.equal(service.getSettings().recentTimeFlowEnabled, true);
	await service.updateSettings({ recentTimeFlowEnabled: false });
	assert.equal(plugin.saveCalls, 0);
	await service.loadSettings();
	assert.equal(service.getSettings().recentTimeFlowEnabled, false);
	Object.assign(plugin.app, { saveLocalStorage: () => { throw new Error("local write failed"); } });
	await assert.rejects(service.updateSettings({ recentTimeFlowEnabled: true }));
	assert.equal(service.getSettings().recentTimeFlowEnabled, false);
	local = { recentTimeFlowEnabled: "false" };
	await service.loadSettings();
	assert.equal(service.getSettings().recentTimeFlowEnabled, true);
	Object.assign(plugin.app, { loadLocalStorage: () => { throw new Error("local read failed"); } });
	await service.loadSettings();
	assert.equal(service.getSettings().recentTimeFlowEnabled, true);
});

test("减少玻璃效果作为设备偏好保存，重载保留且失败不发布，不写 Vault 配置", async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({}, { settings: { ...createSettings(), reduceGlassEffects: true } });
	let local: unknown = null;
	Object.assign(plugin.app, {
		loadLocalStorage: () => local,
		saveLocalStorage: (_key: string, value: unknown) => { local = value; },
	});
	const service = new SettingsService(plugin as never);
	await service.loadSettings();
	assert.equal(service.getSettings().reduceGlassEffects, false, "忽略 Vault 中的设备偏好");
	let changes = 0;
	service.onChanged(() => changes++);
	await service.updateSettings({ reduceGlassEffects: true });
	assert.equal(plugin.saveCalls, 0);
	assert.equal(changes, 1);
	await service.loadSettings();
	assert.equal(service.getSettings().reduceGlassEffects, true);
	const otherDevice = new SettingsService((await createPlugin({}, plugin.savedData)) as never);
	await otherDevice.loadSettings();
	assert.equal(otherDevice.getSettings().reduceGlassEffects, false);
	Object.assign(plugin.app, { saveLocalStorage: () => { throw new Error("local write failed"); } });
	await assert.rejects(service.updateSettings({ reduceGlassEffects: false }));
	assert.equal(service.getSettings().reduceGlassEffects, true);
	local = { reduceGlassEffects: "true" };
	await service.loadSettings();
	assert.equal(service.getSettings().reduceGlassEffects, false);
	Object.assign(plugin.app, { loadLocalStorage: () => { throw new Error("local read failed"); } });
	await service.loadSettings();
	assert.equal(service.getSettings().reduceGlassEffects, false);
});

test("长卡片折叠默认关闭，仅本机保存并通知所有打开的窗格", async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({}, { settings: { ...createSettings(), autoFoldLongCards: true } });
	let local: unknown = null;
	Object.assign(plugin.app, {
		loadLocalStorage: () => local,
		saveLocalStorage: (_key: string, value: unknown) => { local = value; },
	});
	const service = new SettingsService(plugin as never);
	await service.loadSettings();
	assert.equal(service.getSettings().autoFoldLongCards, false);
	const notifications: boolean[] = [];
	for (let pane = 0; pane < 2; pane++) service.onChanged(() => notifications.push(service.getSettings().autoFoldLongCards === true));
	await service.updateSettings({ autoFoldLongCards: true });
	await service.loadSettings();
	assert.equal(service.getSettings().autoFoldLongCards, true);
	await service.updateSettings({ autoFoldLongCards: false });
	assert.deepEqual(notifications, [true, true, true, true, false, false]);
	assert.equal(plugin.saveCalls, 0);
	local = { autoFoldLongCards: "true" };
	await service.loadSettings();
	assert.equal(service.getSettings().autoFoldLongCards, false);
});

test("隐藏原生手机新建悬浮按钮仅保存为本机偏好，忽略 Vault 配置且写入失败不发布", async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({}, { settings: { ...createSettings(), hideMobileNativeCreateFab: true } });
	let local: unknown = null;
	Object.assign(plugin.app, {
		loadLocalStorage: () => local,
		saveLocalStorage: (_key: string, value: unknown) => { local = value; },
	});
	const service = new SettingsService(plugin as never);
	await service.loadSettings();
	assert.equal(service.getSettings().hideMobileNativeCreateFab, false);
	let changes = 0;
	service.onChanged(() => changes++);
	await service.updateSettings({ hideMobileNativeCreateFab: true });
	assert.equal(plugin.saveCalls, 0);
	assert.equal(changes, 1);
	await service.loadSettings();
	assert.equal(service.getSettings().hideMobileNativeCreateFab, true);
	Object.assign(plugin.app, { saveLocalStorage: () => { throw new Error("local write failed"); } });
	await assert.rejects(service.updateSettings({ hideMobileNativeCreateFab: false }));
	assert.equal(service.getSettings().hideMobileNativeCreateFab, true);
	local = { hideMobileNativeCreateFab: "true" };
	await service.loadSettings();
	assert.equal(service.getSettings().hideMobileNativeCreateFab, false);
});

test("enables Time Buoy by default when no setting was persisted", async () => {
	const { SettingsService } = await loadSettingsService();
	const legacySettings = { ...createSettings() } as Partial<KnomoSettings>;
	delete legacySettings.timeBuoyEnabled;
	const plugin = await createPlugin({}, { settings: legacySettings });
	const service = new SettingsService(plugin as never);
	await service.loadSettings();

	await service.initializeTimeBuoyDefault();

	assert.equal(service.getSettings().timeBuoyEnabled, true);
	assert.equal(service.getSettings().timeBuoyIntroDismissed, true);
	assert.equal(plugin.saveCalls, 1);
	await service.initializeTimeBuoyDefault();
	assert.equal(plugin.saveCalls, 1);
});

test("拾星排序只使用本 Vault 的设备偏好，无效与不可读值回到笔记时间", async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({}, { settings: { ...createSettings(), favoriteSort: "starred" } });
	let local: unknown;
	Object.assign(plugin.app, {
		loadLocalStorage: () => local,
		saveLocalStorage: (_key: string, value: unknown) => { local = value; },
	});
	const settings = new SettingsService(plugin as never);
	await settings.loadSettings();
	assert.equal(settings.getSettings().favoriteSort, "note");
	await settings.updateSettings({ favoriteSort: "starred" });
	assert.equal(plugin.saveCalls, 0);
	await settings.loadSettings();
	assert.equal(settings.getSettings().favoriteSort, "starred");
	local = { favoriteSort: "ascending" };
	await settings.loadSettings();
	assert.equal(settings.getSettings().favoriteSort, "note");
	Object.assign(plugin.app, { loadLocalStorage: () => { throw new Error("local read failed"); } });
	await settings.loadSettings();
	assert.equal(settings.getSettings().favoriteSort, "note");
});

test("does not override an explicitly persisted Time Buoy setting", async () => {
	const { SettingsService } = await loadSettingsService();
	const settings = { ...createSettings(), timeBuoyEnabled: true };
	const plugin = await createPlugin({}, { settings });
	const service = new SettingsService(plugin as never);
	await service.loadSettings();

	await service.initializeTimeBuoyDefault();

	assert.equal(service.getSettings().timeBuoyEnabled, true);
	assert.equal(plugin.saveCalls, 0);
});

test("hides monthly archives from Obsidian by default when no choice was persisted", async () => {
	const { SettingsService } = await loadSettingsService();
	const legacySettings = { ...createSettings() } as Partial<KnomoSettings>;
	delete legacySettings.excludeMonthlyMemosFromObsidian;
	const plugin = await createPlugin({}, { settings: legacySettings });
	const service = new SettingsService(plugin as never);
	await service.loadSettings();

	await service.initializeMonthlyExcludeDefault();

	assert.equal(service.getSettings().excludeMonthlyMemosFromObsidian, true);
	assert.equal(service.getSettings().managedObsidianExcludeRule, "Memos/");
	assert.equal(service.getSettings().managedObsidianExcludeRuleOwned, true);
	assert.deepEqual(plugin.vault.config.userIgnoreFilters, ["Memos/"]);
});

test("keeps an explicitly disabled monthly archive exclusion", async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({}, { settings: createSettings() });
	const service = new SettingsService(plugin as never);
	await service.loadSettings();

	await service.initializeMonthlyExcludeDefault();

	assert.equal(service.getSettings().excludeMonthlyMemosFromObsidian, false);
	assert.deepEqual(plugin.vault.config.userIgnoreFilters, []);
	assert.equal(plugin.saveCalls, 0);
});

test("repairs a missing Obsidian rule when monthly archive exclusion is already enabled", async () => {
	const { SettingsService } = await loadSettingsService();
	const settings = {
		...createSettings(),
		excludeMonthlyMemosFromObsidian: true,
		managedObsidianExcludeRule: "Memos/",
		managedObsidianExcludeRuleOwned: true,
	};
	const plugin = await createPlugin({}, { settings });
	const service = new SettingsService(plugin as never);
	await service.loadSettings();

	await service.initializeMonthlyExcludeDefault();

	assert.deepEqual(plugin.vault.config.userIgnoreFilters, ["Memos/"]);
	assert.equal(service.getSettings().excludeMonthlyMemosFromObsidian, true);
	assert.equal(service.getSettings().managedObsidianExcludeRule, "Memos/");
	assert.equal(service.getSettings().managedObsidianExcludeRuleOwned, true);
});

test("默认排除规则写入失败时保留开启意图并允许后续重试", async () => {
	const { SettingsService } = await loadSettingsService();
	const legacySettings = { ...createSettings() } as Partial<KnomoSettings>;
	delete legacySettings.excludeMonthlyMemosFromObsidian;
	const plugin = await createPlugin({}, { settings: legacySettings });
	const setConfig = plugin.vault.setConfig.bind(plugin.vault);
	plugin.vault.setConfig = async () => { throw new Error("Obsidian config unavailable"); };
	const service = new SettingsService(plugin as never);
	await service.loadSettings();

	await service.initializeMonthlyExcludeDefault();

	assert.equal(service.getSettings().excludeMonthlyMemosFromObsidian, true);
	assert.equal(service.hasMonthlyExcludeInitializationFailure(), true);
	assert.equal(plugin.saveCalls, 0);

	plugin.vault.setConfig = setConfig;
	await service.initializeMonthlyExcludeDefault();
	assert.equal(service.hasMonthlyExcludeInitializationFailure(), false);
	assert.deepEqual(plugin.vault.config.userIgnoreFilters, ["Memos/"]);
});

test("宿主排除规则异常时初始化零写入并可重试，不认领已有用户规则", async () => {
	const { SettingsService } = await loadSettingsService();
	const legacySettings = { ...createSettings() } as Partial<KnomoSettings>;
	delete legacySettings.excludeMonthlyMemosFromObsidian;
	const plugin = await createPlugin({}, { settings: legacySettings });
	let hostWrites = 0;
	const setConfig = plugin.vault.setConfig.bind(plugin.vault);
	plugin.vault.setConfig = async (key: string, value: unknown) => {
		hostWrites += 1;
		return setConfig(key, value);
	};
	(plugin.vault.config as Record<string, unknown>).userIgnoreFilters = ["Existing/", 42];
	const service = new SettingsService(plugin as never);
	await service.loadSettings();

	await service.initializeMonthlyExcludeDefault();

	assert.equal(hostWrites, 0);
	assert.deepEqual(plugin.vault.config.userIgnoreFilters, ["Existing/", 42]);
	assert.equal(service.hasMonthlyExcludeInitializationFailure(), true);
	assert.equal(plugin.saveCalls, 0);

	plugin.vault.config.userIgnoreFilters = ["Existing/", "Memos/"];
	await service.initializeMonthlyExcludeDefault();
	assert.equal(hostWrites, 0);
	assert.equal(service.hasMonthlyExcludeInitializationFailure(), false);
	assert.equal(service.getSettings().excludeMonthlyMemosFromObsidian, true);
	assert.equal(service.getSettings().managedObsidianExcludeRule, "Memos/");
	assert.equal(service.getSettings().managedObsidianExcludeRuleOwned, false);
});

test("已持久化排除配置在初始化失败后修复并重试时清除失败状态，配置不可用时零宿主写入", async () => {
	const { SettingsService } = await loadSettingsService();
	const persisted = {
		...createSettings(),
		excludeMonthlyMemosFromObsidian: true,
		managedObsidianExcludeRule: "Memos/",
		managedObsidianExcludeRuleOwned: true,
	};
	const plugin = await createPlugin({}, { settings: persisted });
	let hostWrites = 0;
	const setConfig = plugin.vault.setConfig.bind(plugin.vault);
	plugin.vault.setConfig = async (key: string, value: unknown) => {
		hostWrites += 1;
		return setConfig(key, value);
	};
	(plugin.vault.config as Record<string, unknown>).userIgnoreFilters = ["Memos/", 42];
	const service = new SettingsService(plugin as never);
	await service.loadSettings();

	await service.initializeMonthlyExcludeDefault();
	assert.equal(hostWrites, 0);
	assert.equal(service.hasMonthlyExcludeInitializationFailure(), true);

	// 宿主规则修复且规则已存在时命中早退分支，也必须清除初始化失败标记。
	plugin.vault.config.userIgnoreFilters = ["Existing/", "Memos/"];
	await service.initializeMonthlyExcludeDefault();
	assert.equal(hostWrites, 0);
	assert.equal(plugin.saveCalls, 0);
	assert.equal(service.hasMonthlyExcludeInitializationFailure(), false);
	assert.equal(service.getSettings().managedObsidianExcludeRuleOwned, true);

	// 配置不可用时拒绝初始化写入宿主规则。
	const origSave = plugin.saveData;
	plugin.saveData = async () => { throw new Error("save failed"); };
	await assert.rejects(() => service.updateSettings({ dailyHeading: "## Other" }));
	plugin.saveData = origSave;
	plugin.vault.config.userIgnoreFilters = [];
	await service.initializeMonthlyExcludeDefault();
	assert.equal(hostWrites, 0);
	assert.deepEqual(plugin.vault.config.userIgnoreFilters, []);
	assert.equal(service.hasMonthlyExcludeInitializationFailure(), true);
});

test("设置读取失败可被识别并在重新读取后恢复", async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({}, { settings: createSettings() });
	const loadData = plugin.loadData;
	plugin.loadData = async () => { throw new Error("settings unavailable"); };
	const service = new SettingsService(plugin as never);

	await assert.rejects(service.loadSettings());
	assert.equal(service.getLoadStatus(), "unavailable");

	plugin.loadData = loadData;
	await service.loadSettings();
	assert.equal(service.getLoadStatus(), "ready");
});

test("Monthly folder migration only changes projection configuration", async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({
		"Memos/Memos-2026-05.md": "# old projection",
		"Memos/_knomo-system/indexes/memo-index-2026-05.json": "legacy index",
	}, { settings: createSettings() });
	const service = new SettingsService(plugin as never);
	await service.loadSettings();
	const plan = await service.planMonthlyMemoFolderMigration("Archive/Memos");
	const result = await service.migrateMonthlyMemoFolder("Archive/Memos");

	assert.deepEqual(plan.conflicts, []);
	assert.equal(result.status, "migrated");
	assert.equal(service.getSettings().monthlyMemoFolder, "Archive/Memos");
	assert.equal(plugin.vault.exists("Memos/Memos-2026-05.md"), true);
	assert.equal(plugin.vault.exists("Memos/_knomo-system/indexes/memo-index-2026-05.json"), true);
	assert.equal(plugin.vault.exists("Archive/Memos/Memos-2026-05.md"), false);
});

test("unpublished recovery root settings are ignored without initializing recovery storage", async () => {
	const { SettingsService } = await loadSettingsService();
	const legacySettings = { ...createSettings() } as Partial<KnomoSettings>;
	Object.assign(legacySettings, { knomoDataRoot: "Ignored", knomoDataRootConfigured: true });
	const plugin = await createPlugin({}, { settings: legacySettings });
	const service = new SettingsService(plugin as never);

	await service.loadSettings();

	assert.equal("knomoDataRoot" in service.getSettings(), false);
	assert.equal("knomoDataRootConfigured" in service.getSettings(), false);
	assert.equal(service.getSettings().settingsVersion, 4);
});

test("Monthly folder settings use the final migration entry", async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({}, { settings: createSettings() });
	const service = new SettingsService(plugin as never);
	await service.loadSettings();

	await service.migrateMonthlyMemoFolder("Archive/Knomo");

	assert.equal(service.getSettings().monthlyMemoFolder, "Archive/Knomo");
});

test("keeps runtime settings unchanged when persistence fails", async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({}, { settings: createSettings() }, true);
	const service = new SettingsService(plugin as never);
	await service.loadSettings();

	await assert.rejects(
		() => service.updateSettings({ dailyHeading: "## Changed" }),
		/保存设置失败/u,
	);

	assert.equal(service.getSettings().dailyHeading, "## Knomo");
});

test("serializes concurrent setting patches without losing earlier updates", async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({}, { settings: createSettings() });
	const service = new SettingsService(plugin as never);
	await service.loadSettings();

	await Promise.all([
		service.updateSettings({ dailyInsertPosition: "top" }),
		service.updateSettings({ memoTimeFormat: "HH:mm" }),
	]);

	assert.equal(service.getSettings().dailyInsertPosition, "top");
	assert.equal(service.getSettings().memoTimeFormat, "HH:mm");
});

for (const stale of ["read", "error", "before-save"] as const) test(`设置重读的旧结果不发布：${stale}`, async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({}, { settings: createSettings() });
	const service = new SettingsService(plugin as never);
	await service.loadSettings();
	let resolve!: (value: typeof plugin.savedData) => void, reject!: (error: Error) => void;
	const oldRead = new Promise<typeof plugin.savedData>((yes, no) => { resolve = yes; reject = no; });
	const oldData = plugin.savedData;
	const load = plugin.loadData.bind(plugin);
	let reads = 0, notifications = 0;
	plugin.loadData = () => ++reads === 1 ? oldRead : load();
	service.onChanged(() => { notifications++; });
	const loading = service.loadSettings();
	if (stale === "before-save") {
		await service.updateSettings({ dailyHeading: "## New" });
	} else {
		plugin.savedData = { settings: { ...createSettings(), dailyHeading: "## New" } };
		await service.loadSettings();
	}
	if (stale === "error") reject(new Error("obsolete settings read failed"));
	else resolve(oldData);
	await loading;
	assert.equal(service.getSettings().dailyHeading, "## New");
	assert.equal(service.getLoadStatus(), "ready");
	assert.equal(notifications, 1);
});

test("retires legacy maintenance diagnostics on the next plugin-data write", async () => {
	const { SettingsService } = await loadSettingsService();
	const plugin = await createPlugin({}, {
		settings: createSettings(),
		maintenanceDiagnostic: { task: "file_watch", status: "completed" },
	});
	const service = new SettingsService(plugin as never);
	await service.loadSettings();

	await service.updateSettings({ dailyHeading: "## Daily Memos" });

	assert.equal(Object.prototype.hasOwnProperty.call(plugin.savedData, "maintenanceDiagnostic"), false);
});

async function loadSettingsService(): Promise<typeof import("../src/services/SettingsService")> {
	await ensureObsidianStub();
	return import("../src/services/SettingsService");
}

async function createPlugin(
	initialFiles: Record<string, string>,
	initialData: Record<string, unknown>,
	failSaveData = false,
) {
	await ensureObsidianStub();
	const { TFile, TFolder } = await import("obsidian");
	type TestFile = InstanceType<typeof TFile>;
	type TestFolder = InstanceType<typeof TFolder>;
	const entries = new Map<string, TestFile | TestFolder>();
	const root = Object.assign(new TFolder(), {
		path: "",
		name: "",
		children: [] as Array<TestFile | TestFolder>,
		parent: null,
	});
	entries.set("", root);

	const ensureFolder = (folderPath: string): TestFolder => {
		const normalized = normalizeTestPath(folderPath);
		if (normalized.length === 0) return root;
		const existing = entries.get(normalized);
		if (existing instanceof TFolder) return existing;
		const parent = ensureFolder(getParentPath(normalized));
		const folder = Object.assign(new TFolder(), {
			path: normalized,
			name: getName(normalized),
			children: [] as Array<TestFile | TestFolder>,
			parent,
		});
		parent.children.push(folder);
		entries.set(normalized, folder);
		return folder;
	};

	for (const path of Object.keys(initialFiles)) {
		const normalized = normalizeTestPath(path);
		const parent = ensureFolder(getParentPath(normalized));
		const name = getName(normalized);
		const file = Object.assign(new TFile(), {
			path: normalized,
			name,
			basename: name.replace(/\.[^.]+$/u, ""),
			extension: name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "",
			parent,
		});
		parent.children.push(file);
		entries.set(normalized, file);
	}

	const vault = {
		config: { userIgnoreFilters: [] as string[] },
		getAbstractFileByPath: (path: string) => entries.get(normalizeTestPath(path)) ?? null,
		getConfig(key: string): unknown {
			return this.config[key as keyof typeof this.config];
		},
		async setConfig(key: string, value: unknown): Promise<void> {
			(this.config as Record<string, unknown>)[key] = value;
		},
		exists: (path: string) => entries.has(normalizeTestPath(path)),
	};
	const plugin = {
		app: { vault },
		vault,
		savedData: initialData,
		saveCalls: 0,
		loadData: async () => plugin.savedData,
		saveData: async (data: Record<string, unknown>) => {
			if (failSaveData) throw new Error("保存设置失败");
			plugin.saveCalls += 1;
			plugin.savedData = data;
		},
	};
	return plugin;
}

function createSettings(): KnomoSettings {
	return {
		composerToolbar: normalizeComposerToolbar(undefined),
		settingsVersion: 4,
		dailyHeading: "## Knomo",
		dailyInsertPosition: "bottom",
		memoTimeFormat: "HH:mm:ss",
		monthlyMemoFolder: "Memos",
		monthlyMemoFileFormat: "Memos-YYYY-MM.md",
		monthlyDateHeadingFormat: "## YYYY-MM-DD",
		monthlyDateOrder: "asc",
		legacyDailyHeadings: [],
		timeBuoyEnabled: false,
		recentTimeFlowEnabled: true,
		mobileCompactMode: "auto",
		desktopSidebarWidth: 248,
		desktopSidebarCollapsed: false,
		excludeMonthlyMemosFromObsidian: false,
		managedObsidianExcludeRuleOwned: false,
		pinnedTags: [],
	};
}

function normalizeTestPath(path: string): string {
	return path.replace(/\\/gu, "/").replace(/\/+/gu, "/").replace(/^\/|\/$/gu, "");
}

function getParentPath(path: string): string {
	const normalized = normalizeTestPath(path);
	const index = normalized.lastIndexOf("/");
	return index === -1 ? "" : normalized.slice(0, index);
}

function getName(path: string): string {
	const normalized = normalizeTestPath(path);
	return normalized.slice(normalized.lastIndexOf("/") + 1);
}


test("忽略旧根专属设置但不删除用户自己的 exclude 配置及开发残留", async () => {
 const { SettingsService } = await loadSettingsService();
 const legacy = { ...createSettings(), knomoDataRoot: "Old/_knomo-data", knomoDataRootConfigured: true,
  managedSystemFolderExcludeRule: "Old/_knomo-data/", managedSystemFolderExcludeRuleOwned: true,
  managedLegacySystemFolderExcludeRule: "Old/_knomo-system/", managedLegacySystemFolderExcludeRuleOwned: true };
 const plugin = await createPlugin({ "Old/_knomo-data/keep.json": "untouched" }, { settings: legacy });
 const rules = ["Personal/", "Old/_knomo-data/", "Old/_knomo-system/"];
 plugin.vault.config.userIgnoreFilters = [...rules];
 const service = new SettingsService(plugin as never); await service.loadSettings();
 await service.updateSettings({ desktopSidebarWidth: 280 });
 assert.deepEqual(plugin.vault.config.userIgnoreFilters, rules);
 assert.equal(plugin.vault.exists("Old/_knomo-data/keep.json"), true);
 for (const key of ["knomoDataRoot", "knomoDataRootConfigured", "managedSystemFolderExcludeRule", "managedSystemFolderExcludeRuleOwned",
  "managedLegacySystemFolderExcludeRule", "managedLegacySystemFolderExcludeRuleOwned"]) assert.equal(key in service.getSettings(), false);
});
