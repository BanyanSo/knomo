import test from "node:test";
import assert from "node:assert/strict";
import { ensureObsidianStub } from "./helpers/obsidianStub";

test("invalid and failed text drafts survive rerender; valid blur draft saves once", async () => {
	await ensureObsidianStub();
	const { KnomoSettingTab } = await import("../src/ui/KnomoSettingTab");
	const tab = Object.create(KnomoSettingTab.prototype) as InstanceType<typeof KnomoSettingTab>;
	const pending = new Map<string, string>();
	let saved = "Original";
	let failSave = false;
	const saves: string[] = [];
	Object.assign(tab, {
		pendingSettingDrafts: pending,
		latestSettingNoticeValues: new Map(),
		settingsService: {
			getSettings: () => ({ dailyHeading: saved }),
			validateDailyHeading: (value: string) => value.length > 0 && value !== "bad",
			updateSettings: async ({ dailyHeading }: { dailyHeading: string }) => {
				saves.push(dailyHeading);
				if (failSave) throw new Error("save failed");
				saved = dailyHeading;
			},
		},
		refreshCurrentConfiguration: async () => undefined,
	});
	const render = () => {
		let value = "";
		let change: (next: string) => void = () => undefined;
		let blur: () => void = () => undefined;
		let message = "";
		const setting = {
			settingEl: { addClass: () => undefined },
			infoEl: { createDiv: () => ({
				setAttrs: () => undefined,
				setText: (next: string) => { message = next; },
				toggleClass: () => undefined,
			}) },
			addText: (configure: (text: unknown) => void) => {
				configure({
					inputEl: { dataset: {}, addEventListener: (_event: string, handler: () => void) => { blur = handler; } },
					setPlaceholder: () => undefined,
					setValue: (next: string) => { value = next; },
					onChange: (handler: (next: string) => void) => { change = handler; },
				});
			},
		};
		(tab as unknown as { renderDailyHeadingSetting(setting: unknown): void }).renderDailyHeadingSetting(setting);
		return { get value() { return value; }, get message() { return message; }, change, blur };
	};
	const first = render();
	assert.equal(first.value, "Original");
	first.change("bad");
	assert.equal(pending.get("dailyHeading"), "bad");
	const invalid = render();
	assert.equal(invalid.value, "bad");
	assert.ok(invalid.message.length > 0);
	invalid.blur();
	await Promise.resolve();
	assert.deepEqual(saves, []);
	invalid.change("New heading");
	const restored = render();
	assert.equal(restored.value, "New heading");
	restored.blur();
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(saves, ["New heading"]);
	assert.equal(pending.has("dailyHeading"), false);

	failSave = true;
	restored.change("Later heading");
	await (tab as unknown as { commitDailyHeadingDraft(): Promise<void> }).commitDailyHeadingDraft();
	assert.equal(pending.get("dailyHeading"), "Later heading");
	assert.equal(render().value, "Later heading");
});

test("文件夹设置区分部分搬迁、原位置重试和无法确认保存", async context => {
	await ensureObsidianStub();
	const { KnomoSettingTab } = await import("../src/ui/KnomoSettingTab");
	const confirmation = await import("../src/ui/KnomoConfirmModal");
	const { KnomoError } = await import("../src/types/serviceError");
	const { Notice } = await import("obsidian");
	const { t } = await import("../src/i18n");
	const confirm = context.mock.method(confirmation, "showKnomoConfirmModal",
		async (..._args: Parameters<typeof confirmation.showKnomoConfirmModal>) => true);
	const notices: string[] = Reflect.get(Notice, "messages");
	const start = notices.length;
	const tab = Object.create(KnomoSettingTab.prototype);
	let unchanged = false, existing = false, failure: Error | undefined;
	Object.assign(tab, {
		settingsService: {
			planMonthlyMemoFolderMigration: async () => {
				if (failure instanceof KnomoError) throw failure;
				return { status: unchanged ? "unchanged" : "planned", oldMonthlyMemoFolder: "Old", newMonthlyMemoFolder: "New" };
			},
			migrateMonthlyMemoFolder: async () => {
				if (failure) throw failure;
				return unchanged ? { status: "unchanged" } : {
					status: "migrated", trashError: "raw Trash error",
					favorite: { existing: existing ? true : undefined,
						sourcePath: "Old/knomo-favorite.json", error: existing ? undefined : "raw Favorites error" },
				};
			},
		},
		refreshCurrentConfiguration: async () => {},
	});
	const button = { setDisabled() {}, setButtonText() {} };
	try {
		assert.equal(await tab.saveMonthlyFolder("New", button), true);
		assert.equal(notices.length - start, 1);
		assert.deepEqual(notices.at(-1)?.split("\n"), [
			t("settings.monthlyFolder.saved"), t("settings.monthlyFolder.trashFailed"), t("settings.monthlyFolder.favoriteIncomplete"),
			t("settings.monthlyFolder.favoriteSource", { path: "Old/knomo-favorite.json" }),
		]);
		assert.equal(confirm.mock.calls[0]?.arguments[1].confirmLabel, t("settings.monthlyFolder.confirmButton"));
		assert.match(confirm.mock.calls[0]?.arguments[1].message ?? "", /Old.*New/u);

		unchanged = true;
		assert.equal(await tab.saveMonthlyFolder("New", button), true);
		assert.equal(confirm.mock.callCount(), 1);
		assert.equal(notices.at(-1), t("settings.monthlyFolder.unchanged"));

		unchanged = false; existing = true;
		assert.equal(await tab.saveMonthlyFolder("New", button), true);
		assert.ok(notices.at(-1)?.includes(t("settings.monthlyFolder.favoriteExisting")));
		failure = new Error("raw settings save error");
		assert.equal(await tab.saveMonthlyFolder("New", button), false);
		assert.equal(notices.at(-1), t("settings.monthlyFolder.saveFailed"));
		failure = new KnomoError("monthly_folder_invalid_path");
		assert.equal(await tab.saveMonthlyFolder("New", button), false);
		assert.equal(notices.at(-1), t("settings.monthlyFolder.invalidPath"));
		failure = new KnomoError("monthly_folder_save_failed_exclude_added", { rule: "New/" });
		assert.equal(await tab.saveMonthlyFolder("New", button), false);
		assert.equal(notices.at(-1), t("settings.monthlyFolder.saveFailedExcludeAdded", { rule: "New/" }));

		failure = undefined;
		tab.settingsService.migrateMonthlyMemoFolder = async () => ({
			status: "migrated",
			excludeCleanupError: "raw exclude cleanup error",
			residualExcludeRule: "Old/",
		});
		assert.equal(await tab.saveMonthlyFolder("New", button), true);
		assert.deepEqual(notices.at(-1)?.split("\n"), [
			t("settings.monthlyFolder.saved"),
			t("settings.monthlyFolder.excludeCleanupFailed", { rule: "Old/" }),
		]);
	} finally { notices.length = start; }
});

test("设置页排除开关分离宿主写入与设置保存，保留可证明归属且不认领未知来源规则", async () => {
	await ensureObsidianStub();
	const { KnomoSettingTab } = await import("../src/ui/KnomoSettingTab");
	const { SettingsService, DEFAULT_KNOMO_SETTINGS } = await import("../src/services/SettingsService");
	const { PluginDataStore } = await import("../src/services/PluginDataStore");
	const { ObsidianExcludeService } = await import("../src/services/ObsidianExcludeService");
	const { Notice } = await import("obsidian");
	const { t } = await import("../src/i18n");
	const notices: string[] = Reflect.get(Notice, "messages");
	const start = notices.length;

	const createHarness = async (initialRules: unknown, initialSettings: Record<string, unknown>) => {
		let storedRules: unknown = Array.isArray(initialRules) ? [...initialRules] : initialRules;
		let hostWrites = 0;
		let failHostWrite = false;
		let failHostRead = false;
		let failPluginSave = false;
		let pluginSaveCalls = 0;
		let savedData: unknown = {
			settings: {
				...DEFAULT_KNOMO_SETTINGS,
				monthlyMemoFolder: "Memos",
				excludeMonthlyMemosFromObsidian: false,
				managedObsidianExcludeRule: undefined,
				managedObsidianExcludeRuleOwned: false,
				...initialSettings,
			},
		};
		const vault = {
			getConfig: (key: string) => {
				if (key !== "userIgnoreFilters") return undefined;
				if (failHostRead) throw new Error("host read failed");
				return storedRules;
			},
			setConfig: async (key: string, value: unknown) => {
				if (key !== "userIgnoreFilters") return;
				hostWrites += 1;
				if (failHostWrite) throw new Error("host write failed");
				storedRules = value;
			},
		};
		const plugin = {
			app: { vault },
			loadData: async () => structuredClone(savedData),
			saveData: async (next: unknown) => {
				pluginSaveCalls += 1;
				if (failPluginSave) throw new Error("plugin save failed");
				savedData = structuredClone(next);
			},
		};
		const settingsService = new SettingsService(plugin as never, new PluginDataStore(plugin as never));
		await settingsService.loadSettings();
		const tab = Object.create(KnomoSettingTab.prototype);
		Object.assign(tab, {
			settingsService,
			obsidianExcludeService: new ObsidianExcludeService(plugin.app as never),
		});
		let statusText = "";
		let statusError = false;
		const statusEl = {
			setText: (text: string) => { statusText = text; },
			toggleClass: (_cls: string, force: boolean) => { statusError = force; },
		};
		let toggleValue = settingsService.getSettings().excludeMonthlyMemosFromObsidian;
		let toggleDisabled = false;
		const toggle = {
			setDisabled: (disabled: boolean) => { toggleDisabled = disabled; },
			setValue: (value: boolean) => { toggleValue = value; },
		};
		return {
			tab: tab as {
				toggleMonthlyMemosExcludeRule(enabled: boolean, toggle: unknown, statusEl: unknown): Promise<void>;
			},
			settingsService,
			statusEl,
			toggle,
			get statusText() { return statusText; },
			get statusError() { return statusError; },
			get toggleValue() { return toggleValue; },
			get toggleDisabled() { return toggleDisabled; },
			get storedRules() { return storedRules; },
			set storedRules(value: unknown) { storedRules = value; },
			get hostWrites() { return hostWrites; },
			get pluginSaveCalls() { return pluginSaveCalls; },
			setFailHostWrite: (value: boolean) => { failHostWrite = value; },
			setFailHostRead: (value: boolean) => { failHostRead = value; },
			setFailPluginSave: (value: boolean) => { failPluginSave = value; },
		};
	};

	try {
		// 1. 开启时宿主成功、插件保存失败：保留实际状态并提示核对，不再次盲写；重载后重试不靠名称认领。
		const enableSaveFail = await createHarness([], {});
		enableSaveFail.setFailPluginSave(true);
		await enableSaveFail.tab.toggleMonthlyMemosExcludeRule(true, enableSaveFail.toggle, enableSaveFail.statusEl);
		assert.deepEqual(enableSaveFail.storedRules, ["Memos/"]);
		assert.equal(enableSaveFail.pluginSaveCalls, 1);
		assert.equal(enableSaveFail.settingsService.getSettings().excludeMonthlyMemosFromObsidian, false);
		assert.equal(enableSaveFail.settingsService.getSettings().managedObsidianExcludeRule, undefined);
		assert.equal(enableSaveFail.settingsService.getSettings().managedObsidianExcludeRuleOwned, false);
		assert.equal(enableSaveFail.toggleValue, false);
		assert.equal(enableSaveFail.toggleDisabled, false);
		assert.equal(enableSaveFail.statusError, true);
		assert.ok(enableSaveFail.statusText.includes("Memos/"));

		// 重载并恢复保存后重试：缺少持久化归属证据，不能认领已存在的规则；再次关闭时保留该规则。
		enableSaveFail.setFailPluginSave(false);
		await enableSaveFail.settingsService.loadSettings();
		await enableSaveFail.tab.toggleMonthlyMemosExcludeRule(true, enableSaveFail.toggle, enableSaveFail.statusEl);
		assert.equal(enableSaveFail.settingsService.getSettings().excludeMonthlyMemosFromObsidian, true);
		assert.equal(enableSaveFail.settingsService.getSettings().managedObsidianExcludeRule, "Memos/");
		assert.equal(enableSaveFail.settingsService.getSettings().managedObsidianExcludeRuleOwned, false);
		assert.equal(enableSaveFail.hostWrites, 1);
		await enableSaveFail.tab.toggleMonthlyMemosExcludeRule(false, enableSaveFail.toggle, enableSaveFail.statusEl);
		assert.deepEqual(enableSaveFail.storedRules, ["Memos/"]);
		assert.equal(enableSaveFail.hostWrites, 1);
		assert.equal(enableSaveFail.statusText, t("settings.excludeMonthly.keepExisting"));

		// 2. 开启时宿主规则异常：零宿主写入，不盲写清空设置，提示手动核对。
		const invalidHost = await createHarness(["Existing/", 123], {});
		await invalidHost.tab.toggleMonthlyMemosExcludeRule(true, invalidHost.toggle, invalidHost.statusEl);
		assert.equal(invalidHost.hostWrites, 0);
		assert.equal(invalidHost.pluginSaveCalls, 0);
		assert.deepEqual(invalidHost.storedRules, ["Existing/", 123]);
		assert.equal(invalidHost.toggleValue, false);
		assert.equal(invalidHost.statusError, true);
		assert.equal(invalidHost.statusText, t("settings.excludeMonthly.addManual", { rule: "Memos/" }));

		// 3. 关闭时删除失败：保留已知归属与重试依据，准确反馈残留规则；重载后再次开启不丢失归属，再次关闭可清理。
		const disableFail = await createHarness(["User/", "Memos/"], {
			excludeMonthlyMemosFromObsidian: true,
			managedObsidianExcludeRule: "Memos/",
			managedObsidianExcludeRuleOwned: true,
		});
		disableFail.setFailHostWrite(true);
		await disableFail.tab.toggleMonthlyMemosExcludeRule(false, disableFail.toggle, disableFail.statusEl);
		assert.deepEqual(disableFail.storedRules, ["User/", "Memos/"]);
		assert.equal(disableFail.settingsService.getSettings().excludeMonthlyMemosFromObsidian, false);
		assert.equal(disableFail.settingsService.getSettings().managedObsidianExcludeRule, "Memos/");
		assert.equal(disableFail.settingsService.getSettings().managedObsidianExcludeRuleOwned, true);
		assert.equal(disableFail.statusError, true);
		assert.equal(disableFail.statusText, t("settings.excludeMonthly.removeManual", { rule: "Memos/" }));

		// 重载后再次开启，必须保留已确认的归属。
		await disableFail.settingsService.loadSettings();
		disableFail.setFailHostWrite(false);
		await disableFail.tab.toggleMonthlyMemosExcludeRule(true, disableFail.toggle, disableFail.statusEl);
		assert.equal(disableFail.settingsService.getSettings().excludeMonthlyMemosFromObsidian, true);
		assert.equal(disableFail.settingsService.getSettings().managedObsidianExcludeRule, "Memos/");
		assert.equal(disableFail.settingsService.getSettings().managedObsidianExcludeRuleOwned, true);

		// 再次关闭时成功删除 Knomo 拥有的规则，保留用户原有规则。
		await disableFail.tab.toggleMonthlyMemosExcludeRule(false, disableFail.toggle, disableFail.statusEl);
		assert.deepEqual(disableFail.storedRules, ["User/"]);
		assert.equal(disableFail.settingsService.getSettings().excludeMonthlyMemosFromObsidian, false);
		assert.equal(disableFail.settingsService.getSettings().managedObsidianExcludeRule, undefined);
		assert.equal(disableFail.settingsService.getSettings().managedObsidianExcludeRuleOwned, false);
		assert.equal(disableFail.statusError, false);
		assert.equal(disableFail.statusText, t("settings.excludeMonthly.removed"));

		// 4. 用户原有规则在开启和关闭过程中均不被认领或删除。
		const userOwned = await createHarness(["Memos/"], {});
		await userOwned.tab.toggleMonthlyMemosExcludeRule(true, userOwned.toggle, userOwned.statusEl);
		assert.equal(userOwned.hostWrites, 0);
		assert.equal(userOwned.settingsService.getSettings().managedObsidianExcludeRuleOwned, false);
		await userOwned.tab.toggleMonthlyMemosExcludeRule(false, userOwned.toggle, userOwned.statusEl);
		assert.equal(userOwned.hostWrites, 0);
		assert.deepEqual(userOwned.storedRules, ["Memos/"]);

		// 5. 关闭时宿主删除成功但插件保存失败：保留状态提示核对，重载后重试零宿主写入并完成关闭。
		const disableSaveFail = await createHarness(["Memos/"], {
			excludeMonthlyMemosFromObsidian: true,
			managedObsidianExcludeRule: "Memos/",
			managedObsidianExcludeRuleOwned: true,
		});
		disableSaveFail.setFailPluginSave(true);
		await disableSaveFail.tab.toggleMonthlyMemosExcludeRule(false, disableSaveFail.toggle, disableSaveFail.statusEl);
		assert.deepEqual(disableSaveFail.storedRules, []);
		assert.equal(disableSaveFail.settingsService.getSettings().excludeMonthlyMemosFromObsidian, true);
		assert.equal(disableSaveFail.toggleValue, true);
		assert.equal(disableSaveFail.statusError, true);
		disableSaveFail.setFailPluginSave(false);
		await disableSaveFail.settingsService.loadSettings();
		await disableSaveFail.tab.toggleMonthlyMemosExcludeRule(false, disableSaveFail.toggle, disableSaveFail.statusEl);
		assert.equal(disableSaveFail.hostWrites, 1);
		assert.equal(disableSaveFail.settingsService.getSettings().excludeMonthlyMemosFromObsidian, false);
		assert.equal(disableSaveFail.settingsService.getSettings().managedObsidianExcludeRuleOwned, false);

		// 6. 配置不可用时开启或关闭开关均禁止修改宿主规则，零宿主写入且提示重新读取设置。
		const unavailableEnable = await createHarness([], {});
		unavailableEnable.setFailPluginSave(true);
		await assert.rejects(() => unavailableEnable.settingsService.updateSettings({ dailyHeading: "## Other" }));
		assert.equal(unavailableEnable.settingsService.getLoadStatus(), "unavailable");
		const saveCallsBeforeEnable = unavailableEnable.pluginSaveCalls;
		await unavailableEnable.tab.toggleMonthlyMemosExcludeRule(true, unavailableEnable.toggle, unavailableEnable.statusEl);
		assert.equal(unavailableEnable.hostWrites, 0);
		assert.equal(unavailableEnable.pluginSaveCalls, saveCallsBeforeEnable);
		assert.deepEqual(unavailableEnable.storedRules, []);
		assert.equal(unavailableEnable.toggleValue, false);
		assert.equal(unavailableEnable.statusError, true);
		assert.equal(unavailableEnable.statusText, t("settings.attention.settings.desc"));

		const unavailableDisable = await createHarness(["Memos/"], {
			excludeMonthlyMemosFromObsidian: true,
			managedObsidianExcludeRule: "Memos/",
			managedObsidianExcludeRuleOwned: true,
		});
		unavailableDisable.setFailPluginSave(true);
		await assert.rejects(() => unavailableDisable.settingsService.updateSettings({ dailyHeading: "## Other" }));
		assert.equal(unavailableDisable.settingsService.getLoadStatus(), "unavailable");
		const saveCallsBeforeDisable = unavailableDisable.pluginSaveCalls;
		await unavailableDisable.tab.toggleMonthlyMemosExcludeRule(false, unavailableDisable.toggle, unavailableDisable.statusEl);
		assert.equal(unavailableDisable.hostWrites, 0);
		assert.equal(unavailableDisable.pluginSaveCalls, saveCallsBeforeDisable);
		assert.deepEqual(unavailableDisable.storedRules, ["Memos/"]);
		assert.equal(unavailableDisable.toggleValue, true);
		assert.equal(unavailableDisable.statusError, true);
		assert.equal(unavailableDisable.statusText, t("settings.attention.settings.desc"));
	} finally { notices.length = start; }
});

test("settings tab disables conflicting monthly folder and exclude controls while either operation runs", async (context) => {
	await ensureObsidianStub();
	const { KnomoSettingTab } = await import("../src/ui/KnomoSettingTab");
	const confirmation = await import("../src/ui/KnomoConfirmModal");
	const { SettingsService, DEFAULT_KNOMO_SETTINGS } = await import("../src/services/SettingsService");
	const { PluginDataStore } = await import("../src/services/PluginDataStore");
	const { ObsidianExcludeService } = await import("../src/services/ObsidianExcludeService");
	const { InMemoryVault } = await import("./helpers/InMemoryVault");
	const { Notice } = await import("obsidian");
	context.mock.method(confirmation, "showKnomoConfirmModal",
		async (..._args: Parameters<typeof confirmation.showKnomoConfirmModal>) => true);
	const notices: string[] = Reflect.get(Notice, "messages");
	const start = notices.length;

	const vault = new InMemoryVault();
	let hostRules: string[] = ["Old/"];
	let hostWrites = 0;
	let releaseHostWrite: (() => void) | null = null;
	let onHostWriteEntered: (() => void) | null = null;
	Object.assign(vault.app.vault, {
		getConfig: (key: string) => key === "userIgnoreFilters" ? hostRules : undefined,
		setConfig: async (key: string, value: unknown) => {
			if (key !== "userIgnoreFilters") return;
			hostWrites += 1;
			if (onHostWriteEntered) {
				const notify = onHostWriteEntered;
				onHostWriteEntered = null;
				notify();
				await new Promise<void>((resolve) => { releaseHostWrite = resolve; });
			}
			hostRules = [...(value as string[])];
		},
	});
	let savedData: unknown = {
		settings: {
			...DEFAULT_KNOMO_SETTINGS,
			monthlyMemoFolder: "Old",
			excludeMonthlyMemosFromObsidian: true,
			managedObsidianExcludeRule: "Old/",
			managedObsidianExcludeRuleOwned: true,
		},
	};
	let releaseMigrationSave: (() => void) | null = null;
	let onMigrationSaveEntered: (() => void) | null = null;
	const plugin = {
		app: vault.app,
		loadData: async () => structuredClone(savedData),
		saveData: async (next: unknown) => {
			if (onMigrationSaveEntered) {
				const notify = onMigrationSaveEntered;
				onMigrationSaveEntered = null;
				notify();
				await new Promise<void>((resolve) => { releaseMigrationSave = resolve; });
			}
			savedData = structuredClone(next);
		},
	};
	const settingsService = new SettingsService(plugin as never, new PluginDataStore(plugin as never));
	await settingsService.loadSettings();
	const tab = Object.create(KnomoSettingTab.prototype) as InstanceType<typeof KnomoSettingTab>;
	Object.assign(tab, {
		app: vault.app,
		settingsService,
		obsidianExcludeService: new ObsidianExcludeService(vault.app as never),
		monthlyFolderEditing: true,
		monthlyFolderDraft: "New",
		refreshCurrentConfiguration: async () => undefined,
		refreshSettingTab: () => undefined,
	});

	let toggleDisabled = false;
	let toggleValue = true;
	const toggle = {
		setDisabled: (disabled: boolean) => { toggleDisabled = disabled; },
		setValue: (value: boolean) => { toggleValue = value; },
		onChange: () => undefined,
	};
	const statusEl = { setText: () => undefined, toggleClass: () => undefined };
	const folderInput = { dataset: {}, disabled: false, readOnly: false };
	let applyDisabled = false;
	let applyText = "";
	let cancelDisabled = false;
	const applyButton = {
		setButtonText: (text: string) => { applyText = text; },
		setDisabled: (disabled: boolean) => { applyDisabled = disabled; },
		onClick: () => undefined,
	};
	const cancelButton = {
		setButtonText: () => undefined,
		setDisabled: (disabled: boolean) => { cancelDisabled = disabled; },
		onClick: () => undefined,
	};
	Object.assign(tab, {
		monthlyExcludeToggle: toggle,
		monthlyFolderInput: folderInput,
		monthlyFolderApplyButton: applyButton,
		monthlyFolderCancelButton: cancelButton,
	});

	try {
		// 1. 目录迁移期间禁用排除开关与目录编辑控件，且强制调用排除开关会被互斥拒绝并恢复值。
		const saveEntered = new Promise<void>((resolve) => { onMigrationSaveEntered = resolve; });
		const migrationPromise = (tab as unknown as { saveMonthlyFolder(v: string, b: unknown): Promise<boolean> })
			.saveMonthlyFolder("New", applyButton);
		await saveEntered;
		assert.equal(toggleDisabled, true);
		assert.equal(applyDisabled, true);
		assert.equal(cancelDisabled, true);
		assert.equal(folderInput.disabled, true);
		assert.ok(applyText.length > 0);
		const writesDuringMigration = hostWrites;
		await (tab as unknown as { toggleMonthlyMemosExcludeRule(enabled: boolean, t: unknown, s: unknown): Promise<void> })
			.toggleMonthlyMemosExcludeRule(false, toggle, statusEl);
		assert.equal(hostWrites, writesDuringMigration);
		assert.equal(toggleValue, true);
		releaseMigrationSave!();
		assert.equal(await migrationPromise, true);
		assert.equal(toggleDisabled, false);
		assert.equal(applyDisabled, false);
		assert.equal(cancelDisabled, false);
		assert.equal(folderInput.disabled, false);
		assert.deepEqual(hostRules, ["New/"]);

		// 2. 自动排除开关执行期间禁用目录控件，且发起目录迁移立即返回 false。
		const hostEntered = new Promise<void>((resolve) => { onHostWriteEntered = resolve; });
		const togglePromise = (tab as unknown as { toggleMonthlyMemosExcludeRule(enabled: boolean, t: unknown, s: unknown): Promise<void> })
			.toggleMonthlyMemosExcludeRule(false, toggle, statusEl);
		await hostEntered;
		assert.equal(toggleDisabled, true);
		assert.equal(applyDisabled, true);
		assert.equal(cancelDisabled, true);
		assert.equal(folderInput.disabled, true);
		assert.equal(
			await (tab as unknown as { saveMonthlyFolder(v: string, b: unknown): Promise<boolean> }).saveMonthlyFolder("Third", applyButton),
			false,
		);
		releaseHostWrite!();
		await togglePromise;
		assert.equal(toggleDisabled, false);
		assert.equal(applyDisabled, false);
		assert.equal(cancelDisabled, false);
		assert.equal(folderInput.disabled, false);
		assert.equal(toggleValue, false);
		assert.deepEqual(hostRules, []);
		assert.equal(settingsService.getSettings().monthlyMemoFolder, "New");
		assert.equal(settingsService.getSettings().excludeMonthlyMemosFromObsidian, false);
	} finally { notices.length = start; }
});
