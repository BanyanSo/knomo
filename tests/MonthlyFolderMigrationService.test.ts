import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { Plugin, TFile } from "obsidian";
import { ensureObsidianStub } from "./helpers/obsidianStub";

const OLD = "Old/knomo-trash.json";
const NEW = "New/knomo-trash.json";
const item = (snapshotId = "s1") => ({ snapshotId, deletedAt: "2026-09-09T12:00:00Z", sourcePath: "Daily/2026-09-09.md",
	logicalDate: "2026-09-09", section: null, rawBlock: "- 12:34 same" });
const collection = (items = [item()]) => JSON.stringify({ kind: "knomo-trash", items });

async function fixture(files: Record<string, string> = { [OLD]: collection() }) {
	await ensureObsidianStub();
	const { InMemoryVault } = await import("./helpers/InMemoryVault");
	const { SettingsService, DEFAULT_KNOMO_SETTINGS } = await import("../src/services/SettingsService");
	const { PluginDataStore } = await import("../src/services/PluginDataStore");
	const vault = new InMemoryVault(files);
	Object.assign(vault.app, { fileManager: { trashFile: async (file: TFile) => vault.remove(file.path) } });
	let data: unknown = { settings: { ...DEFAULT_KNOMO_SETTINGS, monthlyMemoFolder: "Old", excludeMonthlyMemosFromObsidian: false } };
	let failSave = false;
	let active = true;
	const plugin = { app: vault.app, loadData: async () => structuredClone(data), saveData: async (next: unknown) => {
		if (failSave) throw new Error("settings save failed"); data = structuredClone(next);
	} } as unknown as Plugin;
	const service = new SettingsService(plugin, new PluginDataStore(plugin), {
		runExclusive: (action) => action(), assertActive: () => { if (!active) throw new Error("cancelled"); },
	});
	await service.loadSettings();
	return { service, plugin, vault, failSave: () => { failSave = true; }, cancel: () => { active = false; },
		setFolderData: (folder: string) => { data = { settings: { ...DEFAULT_KNOMO_SETTINGS, monthlyMemoFolder: folder, excludeMonthlyMemosFromObsidian: false } }; },
		externalSettings: () => { data = { settings: { ...DEFAULT_KNOMO_SETTINGS, monthlyMemoFolder: "External" } }; },
		data: () => data };
}

test("更改文件夹时区分无效路径与 Obsidian 配置目录", async () => {
	const f = await fixture();
	await assert.rejects(f.service.planMonthlyMemoFolderMigration("C:/Outside"), { code: "monthly_folder_invalid_path" });
	await assert.rejects(f.service.planMonthlyMemoFolderMigration(`${f.vault.app.vault.configDir}/plugins`), { code: "monthly_folder_protected_path" });
});

test("Monthly 切换只搬迁 Trash 集合，保存设置后才清理旧集合文件", async () => {
	const development = "Old/_knomo-data/trash/s1.json";
	const f = await fixture({ [OLD]: collection(), [NEW]: collection([item("s2")]), [development]: "ignored", "Old/Memos.md": "monthly", "Daily.md": "daily" });
	const read = f.vault.app.vault.read.bind(f.vault.app.vault);
	f.vault.app.vault.read = async (file) => { assert.notEqual(file.path, development); return read(file); };
	const remove = f.vault.app.fileManager.trashFile;
	f.vault.app.fileManager.trashFile = async (file) => {
		assert.equal(f.service.getSettings().monthlyMemoFolder, "New");
		assert.equal((f.data() as { settings: { monthlyMemoFolder: string } }).settings.monthlyMemoFolder, "New");
		return remove(file);
	};
	assert.equal((await f.service.migrateMonthlyMemoFolder("New")).trashError, undefined);
	assert.deepEqual(JSON.parse(f.vault.read(NEW)!).items.map((i: { snapshotId: string }) => i.snapshotId).sort(), ["s1", "s2"]);
	assert.equal(f.vault.read(OLD), null);
	assert.equal(f.vault.read(development), "ignored");
	assert.equal(f.vault.read("Old/Memos.md"), "monthly");
	assert.equal(f.vault.read("Daily.md"), "daily");
});

test("目标不存在时创建，已有同 ID 同内容仅保留一份，无源不预建 Trash", async () => {
	for (const files of [{ [OLD]: collection() }, { [OLD]: collection(), [NEW]: collection() }, {}] as Record<string, string>[]) {
		const f = await fixture(files);
		assert.equal((await f.service.migrateMonthlyMemoFolder("New")).trashError, undefined);
		assert.equal(f.vault.read(OLD), null);
		assert.equal(f.vault.read(NEW), Object.keys(files).length ? collection() : null);
	}
});

test("损坏、非 Knomo 文件和 ID 冲突保留文件，合法新设置仍生效并报告搬迁失败", async (context) => {
	for (const [name, files] of Object.entries({ source: { [OLD]: "broken" }, target: { [OLD]: collection(), [NEW]: "broken" },
		ownership: { [OLD]: collection(), [NEW]: '{"kind":"other","items":[]}' },
		conflict: { [OLD]: collection(), [NEW]: collection([{ ...item(), rawBlock: "different" }]) } })) {
		await context.test(name, async () => {
			const f = await fixture(files as Record<string, string>);
			const result = await f.service.migrateMonthlyMemoFolder("New");
			assert.ok(result.trashError);
			assert.equal(f.service.getSettings().monthlyMemoFolder, "New");
			for (const [path, text] of Object.entries(files)) assert.equal(f.vault.read(path), text);
		});
	}
});

test("目标写后抛错、验证失败、源变化、旧文件清理失败保留旧数据且不回滚设置", async (context) => {
	for (const failure of ["write-after", "verify", "source-change", "cleanup", "target-late"] as const) {
		await context.test(failure, async () => {
			const f = await fixture();
			const create = f.vault.app.vault.create.bind(f.vault.app.vault);
			f.vault.app.vault.create = async (path, text) => {
				const result = await create(path, text);
				if (path === NEW) {
					if (failure === "write-after") throw new Error("uncertain");
					if (failure === "source-change") f.vault.replace(OLD, collection([item("external")]));
				}
				return result;
			};
			const read = f.vault.app.vault.read.bind(f.vault.app.vault);
			f.vault.app.vault.read = async (file) => { if (file.path === NEW && failure === "verify") throw new Error("read failed"); return read(file); };
			if (failure === "cleanup") f.vault.app.fileManager.trashFile = async () => { throw new Error("cleanup failed"); };
			const save = f.plugin.saveData.bind(f.plugin);
			f.plugin.saveData = async (data) => { await save(data); if (failure === "target-late") f.vault.replace(NEW, collection([])); };
			assert.ok((await f.service.migrateMonthlyMemoFolder("New")).trashError);
			assert.equal(f.service.getSettings().monthlyMemoFolder, "New");
			assert.notEqual(f.vault.read(OLD), null);
		});
	}
});

test("设置保存失败、外部配置改变或卸载不清理旧文件；已复制目标不回滚", async (context) => {
	for (const failure of ["save", "external", "cancel"] as const) {
		await context.test(failure, async () => {
			const f = await fixture();
			const create = f.vault.app.vault.create.bind(f.vault.app.vault);
			f.vault.app.vault.create = async (path, text) => {
				const result = await create(path, text);
				if (path === NEW) { if (failure === "save") f.failSave(); else if (failure === "external") f.externalSettings(); else f.cancel(); }
				return result;
			};
			await assert.rejects(f.service.migrateMonthlyMemoFolder("New"));
			assert.equal(f.vault.read(OLD), collection());
			assert.equal(f.vault.read(NEW), collection());
		});
	}
});

test("Monthly 实际搬迁保留同一会话 Restore cleanupOnly，重试不会再次追加", async () => {
	const f = await fixture({ [OLD]: collection(), "Daily/2026-09-09.md": "" });
	Object.assign(f.vault.app, { workspace: { getActiveViewOfType: () => null, containerEl: { win: { setTimeout } } } });
	const { TrashSnapshotStore } = await import("../src/services/TrashSnapshotStore");
	const { IndependentTrashService } = await import("../src/services/IndependentTrashService");
	const store = new TrashSnapshotStore(f.vault.app, () => f.service.getSettings().monthlyMemoFolder);
	const trash = new IndependentTrashService(f.vault.app, store, {
		getLogicalDateForPath: () => "2026-09-09",
		getOriginalDailyFile: async () => f.vault.app.vault.getAbstractFileByPath("Daily/2026-09-09.md") as TFile,
		getDailyFileForDate: async () => { throw new Error("unexpected target"); },
		updateCatalogPartition: async () => undefined, refreshCatalogPaths: async () => undefined,
	});
	const process = f.vault.app.vault.process.bind(f.vault.app.vault);
	f.vault.app.vault.process = async (file, update) => { if (file.path === OLD) throw new Error("cleanup failed"); return process(file, update); };
	assert.equal((await trash.restore(await store.read("s1"))).state, "restored_cleanup_pending");
	f.vault.app.vault.process = process;
	const restored = f.vault.read("Daily/2026-09-09.md");
	assert.equal((await f.service.migrateMonthlyMemoFolder("New")).trashError, undefined);
	assert.equal((await trash.restore(await store.read("s1"))).state, "restored");
	assert.equal(f.vault.read("Daily/2026-09-09.md"), restored);
	assert.equal((await store.query()).items.length, 0);
});

test("公开设置保存和 patch 入口也搬迁 Trash，外部读取只切换位置不搬迁", async () => {
	for (const action of ["save", "patch", "external"] as const) {
		const f = await fixture();
		if (action === "save") await f.service.saveSettings({ ...f.service.getSettings(), monthlyMemoFolder: "New" });
		else if (action === "patch") await f.service.updateSettings({ monthlyMemoFolder: "New", dailyHeading: "## Updated" });
		else { f.externalSettings(); await f.service.loadSettings(); }
		assert.equal(f.vault.read(OLD), action === "external" ? collection() : null);
		assert.equal(f.vault.read(NEW), action === "external" ? null : collection());
		if (action === "patch") assert.equal(f.service.getSettings().dailyHeading, "## Updated");
	}
});

test("目标目录占位、源不可读及源在设置保存期间变化均保留旧源并报告", async (context) => {
	for (const failure of ["directory", "source-read", "source-late", "save-after", "verify-settings"] as const) {
		await context.test(failure, async () => {
			const f = await fixture();
			if (failure === "directory") await f.vault.app.vault.createFolder(NEW);
			const read = f.vault.app.vault.read.bind(f.vault.app.vault);
			if (failure === "source-read") f.vault.app.vault.read = async (file) => { if (file.path === OLD) throw new Error("source unavailable"); return read(file); };
			const save = f.plugin.saveData.bind(f.plugin);
			f.plugin.saveData = async (data) => {
				await save(data);
				if (failure === "source-late") f.vault.replace(OLD, collection([item("late")]));
				if (failure === "save-after") throw new Error("settings uncertain");
				if (failure === "verify-settings") f.plugin.loadData = async () => { throw new Error("settings unreadable"); };
			};
			if (failure === "save-after" || failure === "verify-settings") await assert.rejects(f.service.migrateMonthlyMemoFolder("New"));
			else { assert.ok((await f.service.migrateMonthlyMemoFolder("New")).trashError); assert.equal(f.service.getSettings().monthlyMemoFolder, "New"); }
			assert.notEqual(f.vault.read(OLD), null);
		});
	}
});

test("异常旧位置不阻止切换合法设置，配置目录下的源文件绝不清理", async () => {
	for (const folder of ["../Invalid", ".obsidian/plugins/knomo"]) {
		const f = await fixture({ ".obsidian/plugins/knomo/knomo-trash.json": collection() });
		f.setFolderData(folder);
		await f.service.loadSettings();
		assert.ok((await f.service.migrateMonthlyMemoFolder("New")).trashError);
		assert.equal(f.service.getSettings().monthlyMemoFolder, "New");
		assert.equal(f.vault.read(".obsidian/plugins/knomo/knomo-trash.json"), collection());
	}
});

test("源配置在复制期间变更或并发请求排队后变更，不继续旧路径操作", async () => {
	const f = await fixture();
	const create = f.vault.app.vault.create.bind(f.vault.app.vault);
	f.vault.app.vault.create = async (path, text) => {
		const result = await create(path, text);
		if (path === NEW) { f.externalSettings(); await f.service.loadSettings(); }
		return result;
	};
	await assert.rejects(f.service.migrateMonthlyMemoFolder("New"), /changed/u);
	assert.equal(f.service.getSettings().monthlyMemoFolder, "External");
	assert.equal(f.vault.read(OLD), collection());
	const g = await fixture();
	const results = await Promise.allSettled([g.service.migrateMonthlyMemoFolder("New"), g.service.migrateMonthlyMemoFolder("Third")]);
	assert.equal(results[0]!.status, "fulfilled");
	assert.equal(results[1]!.status, "rejected");
	assert.equal(g.service.getSettings().monthlyMemoFolder, "New");
	assert.equal(g.vault.read("Third/knomo-trash.json"), null);
});

test("正式目录入口使用默认目录，拒绝根路径输入，并按新位置接回已有拾星文件", async () => {
	const { FavoriteStore } = await import("../src/services/FavoriteStore");
	const text = JSON.stringify({ kind: "knomo-favorite", version: 1, collectionId: randomUUID(), items: [] });
	const oldFile = "Old/knomo-favorite.json", newFile = "Knomo/knomo-favorite.json";
	const f = await fixture({ [oldFile]: text, [newFile]: text });
	const store = new FavoriteStore(f.vault.app, () => f.service.getSettings().monthlyMemoFolder, () => true);
	f.service.setFavoriteStore(store);
	await assert.rejects(f.service.migrateMonthlyMemoFolder("/"), { code: "monthly_folder_invalid_path" });
	const result = await f.service.migrateMonthlyMemoFolder("  ");
	assert.equal(result.status, "migrated");
	assert.equal(result.favorite?.existing, true);
	assert.equal(result.favorite?.sourcePath, oldFile);
	assert.equal(f.service.getSettings().monthlyMemoFolder, "Knomo");
	assert.equal(f.vault.read(oldFile), text);
	assert.equal(f.vault.read(newFile), text);
});

test("设置保存或原始字段读回异常时保留拾星和 Trash 两份源，可重查生效目录", async t => {
	for (const mode of ["before-save", "after-save", "missing-field", "read-error"] as const) {
		await t.test(mode, async () => {
			const { FavoriteStore } = await import("../src/services/FavoriteStore");
			const text = JSON.stringify({ kind: "knomo-favorite", version: 1, collectionId: randomUUID(), items: [] });
			const source = "Old/knomo-favorite.json", target = "Knomo/knomo-favorite.json";
			const f = await fixture({ [OLD]: collection(), [source]: text });
			const store = new FavoriteStore(f.vault.app, () => {
				if (f.service.getLoadStatus() !== "ready") throw new Error("settings unavailable");
				return f.service.getSettings().monthlyMemoFolder;
			}, () => true);
			f.service.setFavoriteStore(store);
			const save = f.plugin.saveData.bind(f.plugin);
			const load = f.plugin.loadData.bind(f.plugin);
			f.plugin.saveData = async data => {
				if (mode === "before-save") throw new Error("settings write failed");
				if (mode === "missing-field") {
					data = structuredClone(data);
					Reflect.deleteProperty(data.settings, "monthlyMemoFolder");
				}
				await save(data);
				if (mode === "after-save") throw new Error("settings write result unavailable");
				if (mode === "read-error") f.plugin.loadData = async () => { throw new Error("cannot read settings"); };
			};
			await assert.rejects(f.service.migrateMonthlyMemoFolder("Knomo"));
			assert.equal(f.vault.read(source), text);
			assert.equal(f.vault.read(target), text);
			assert.equal(f.vault.read(OLD), collection());
			assert.equal(f.vault.read("Knomo/knomo-trash.json"), collection());
			f.plugin.loadData = load;
			await f.service.loadSettings();
			await store.retry();
			assert.equal(store.getState().path, mode === "before-save" ? source : target);
			assert.equal(store.getState().status, "ready");
			await f.service.migrateMonthlyMemoFolder(f.service.getSettings().monthlyMemoFolder);
			assert.equal(f.vault.read(source), text);
			assert.equal(f.vault.read(OLD), collection());
		});
	}
});

async function excludeMigrationFixture(options: {
	files?: Record<string, string>;
	initialRules?: unknown;
	oldRule?: string;
	oldOwned?: boolean;
} = {}) {
	await ensureObsidianStub();
	const { InMemoryVault } = await import("./helpers/InMemoryVault");
	const { SettingsService, DEFAULT_KNOMO_SETTINGS } = await import("../src/services/SettingsService");
	const { PluginDataStore } = await import("../src/services/PluginDataStore");
	const vault = new InMemoryVault(options.files ?? { [OLD]: collection() });
	let hostRules: unknown = options.initialRules === undefined
		? ["Old/"]
		: Array.isArray(options.initialRules)
			? [...options.initialRules]
			: options.initialRules;
	let hostWrites = 0;
	let failHostWrite: ((value: unknown) => boolean) | null = null;
	let onHostWrite: ((value: unknown) => Promise<void> | void) | null = null;
	Object.assign(vault.app, { fileManager: { trashFile: async (file: TFile) => vault.remove(file.path) } });
	Object.assign(vault.app.vault, {
		getConfig: (key: string) => key === "userIgnoreFilters" ? hostRules : undefined,
		setConfig: async (key: string, value: unknown) => {
			if (key !== "userIgnoreFilters") return;
			hostWrites += 1;
			if (failHostWrite?.(value)) throw new Error("host exclude write failed");
			hostRules = Array.isArray(value) ? [...value] : value;
			await onHostWrite?.(hostRules);
		},
	});
	let data: unknown = {
		settings: {
			...DEFAULT_KNOMO_SETTINGS,
			monthlyMemoFolder: "Old",
			excludeMonthlyMemosFromObsidian: true,
			managedObsidianExcludeRule: options.oldRule ?? "Old/",
			managedObsidianExcludeRuleOwned: options.oldOwned ?? true,
		},
	};
	let active = true;
	const plugin = {
		app: vault.app,
		loadData: async () => structuredClone(data),
		saveData: async (next: unknown) => { data = structuredClone(next); },
	} as unknown as Plugin;
	const service = new SettingsService(plugin, new PluginDataStore(plugin), {
		runExclusive: (action) => action(),
		assertActive: () => { if (!active) throw new Error("cancelled"); },
	});
	await service.loadSettings();
	return {
		service,
		plugin,
		vault,
		get hostRules() { return hostRules; },
		set hostRules(value: unknown) { hostRules = value; },
		get hostWrites() { return hostWrites; },
		setFailHostWrite: (fn: ((value: unknown) => boolean) | null) => { failHostWrite = fn; },
		setOnHostWrite: (fn: ((value: unknown) => Promise<void> | void) | null) => { onHostWrite = fn; },
		cancel: () => { active = false; },
		setExternalData: (folder: string) => {
			data = {
				settings: {
					...DEFAULT_KNOMO_SETTINGS,
					monthlyMemoFolder: folder,
					excludeMonthlyMemosFromObsidian: true,
					managedObsidianExcludeRule: `${folder}/`,
					managedObsidianExcludeRuleOwned: true,
				},
			};
		},
		data: () => data as { settings: Record<string, unknown> },
	};
}

test("Monthly 迁移仅在新目录持久化确认后清理可确认归属的旧规则，并保留最新宿主修改与归属组合", async () => {
	// 1. Knomo 拥有旧规则、新规则不存在：保存确认后才移除旧规则，且不覆盖期间用户新增的规则。
	const f = await excludeMigrationFixture({ initialRules: ["User/", "Old/"], oldRule: "Old/", oldOwned: true });
	const save = f.plugin.saveData.bind(f.plugin);
	f.plugin.saveData = async (next) => {
		// 保存前旧规则仍须存在，新规则已准备好。
		assert.deepEqual(f.hostRules, ["User/", "Old/", "New/"]);
		await save(next);
		// 模拟保存后、清理前用户并发添加了新规则。
		f.hostRules = ["User/", "Old/", "New/", "UserAdded/"];
	};
	const result = await f.service.migrateMonthlyMemoFolder("New");
	assert.equal(result.status, "migrated");
	assert.equal(result.excludeCleanupError, undefined);
	assert.deepEqual(f.hostRules, ["User/", "New/", "UserAdded/"]);
	assert.equal(f.service.getSettings().managedObsidianExcludeRule, "New/");
	assert.equal(f.service.getSettings().managedObsidianExcludeRuleOwned, true);

	// 2. 新旧规则均由用户原有：两者均保留且不认领新规则，零宿主写入。
	const bothUser = await excludeMigrationFixture({ initialRules: ["Old/", "New/"], oldRule: "Old/", oldOwned: false });
	const r2 = await bothUser.service.migrateMonthlyMemoFolder("New");
	assert.equal(r2.excludeCleanupError, undefined);
	assert.equal(bothUser.hostWrites, 0);
	assert.deepEqual(bothUser.hostRules, ["Old/", "New/"]);
	assert.equal(bothUser.service.getSettings().managedObsidianExcludeRule, "New/");
	assert.equal(bothUser.service.getSettings().managedObsidianExcludeRuleOwned, false);

	// 3. 旧规则归 Knomo、新规则为用户原有：只移除旧规则，不认领新规则。
	const oldOwnedNewUser = await excludeMigrationFixture({ initialRules: ["Old/", "New/"], oldRule: "Old/", oldOwned: true });
	const r3 = await oldOwnedNewUser.service.migrateMonthlyMemoFolder("New");
	assert.equal(r3.excludeCleanupError, undefined);
	assert.deepEqual(oldOwnedNewUser.hostRules, ["New/"]);
	assert.equal(oldOwnedNewUser.service.getSettings().managedObsidianExcludeRule, "New/");
	assert.equal(oldOwnedNewUser.service.getSettings().managedObsidianExcludeRuleOwned, false);

	// 4. 旧规则为用户原有、新规则由 Knomo 新增：保留旧规则，新规则归 Knomo。
	const oldUserNewOwned = await excludeMigrationFixture({ initialRules: ["Old/"], oldRule: "Old/", oldOwned: false });
	const r4 = await oldUserNewOwned.service.migrateMonthlyMemoFolder("New");
	assert.equal(r4.excludeCleanupError, undefined);
	assert.deepEqual(oldUserNewOwned.hostRules, ["Old/", "New/"]);
	assert.equal(oldUserNewOwned.service.getSettings().managedObsidianExcludeRule, "New/");
	assert.equal(oldUserNewOwned.service.getSettings().managedObsidianExcludeRuleOwned, true);
});

test("Monthly 迁移遇到新规则添加失败、设置保存失败或回读不一致时不删旧规则；重试不凭存在认领新规则", async (t) => {
	// 1. 宿主规则异常或添加失败：零误删旧规则，目录未切换。
	for (const mode of ["invalid-host", "write-error"] as const) {
		await t.test(`add-fail-${mode}`, async () => {
			const f = await excludeMigrationFixture({
				initialRules: mode === "invalid-host" ? ["Old/", 99] : ["Old/"],
				oldRule: "Old/",
				oldOwned: true,
			});
			if (mode === "write-error") f.setFailHostWrite(() => true);
			await assert.rejects(f.service.migrateMonthlyMemoFolder("New"));
			assert.equal(f.service.getSettings().monthlyMemoFolder, "Old");
			if (mode === "invalid-host") assert.equal(f.hostWrites, 0);
			assert.deepEqual(f.hostRules, mode === "invalid-host" ? ["Old/", 99] : ["Old/"]);
		});
	}

	// 2. 新增规则后设置保存失败或排除字段回读不一致：保留旧规则与新规则，提示核对；重载后重试不能仅凭新规则存在便认领它。
	for (const mode of ["save-error", "readback-exclude", "readback-rule", "readback-owned"] as const) {
		await t.test(`persist-fail-${mode}`, async () => {
			const f = await excludeMigrationFixture({ initialRules: ["Old/"], oldRule: "Old/", oldOwned: true });
			const origSave = f.plugin.saveData.bind(f.plugin);
			const origLoad = f.plugin.loadData.bind(f.plugin);
			f.plugin.saveData = async (next) => {
				if (mode === "save-error") throw new Error("settings save failed");
				const mutated = structuredClone(next) as { settings: Record<string, unknown> };
				if (mode === "readback-exclude") mutated.settings.excludeMonthlyMemosFromObsidian = false;
				if (mode === "readback-rule") mutated.settings.managedObsidianExcludeRule = "Old/";
				if (mode === "readback-owned") mutated.settings.managedObsidianExcludeRuleOwned = false;
				await origSave(mutated);
			};
			await assert.rejects(f.service.migrateMonthlyMemoFolder("New"), {
				code: "monthly_folder_save_failed_exclude_added",
			});
			// 旧规则未被删除，新规则保留等待核对。
			assert.deepEqual(f.hostRules, ["Old/", "New/"]);
			assert.equal(f.service.getLoadStatus(), "unavailable");

			if (mode === "save-error") {
				// 恢复保存并重载后重试：新规则已存在且无可靠持久化归属，重试不得认领它。
				f.plugin.saveData = origSave;
				f.plugin.loadData = origLoad;
				await f.service.loadSettings();
				assert.equal(f.service.getSettings().monthlyMemoFolder, "Old");
				const retry = await f.service.migrateMonthlyMemoFolder("New");
				assert.equal(retry.status, "migrated");
				assert.equal(retry.excludeCleanupError, undefined);
				assert.deepEqual(f.hostRules, ["New/"]);
				assert.equal(f.service.getSettings().managedObsidianExcludeRule, "New/");
				assert.equal(f.service.getSettings().managedObsidianExcludeRuleOwned, false);
			}
		});
	}
});

test("Monthly 迁移中旧规则清理失败单独报告不回滚；并发改配置或卸载不再清理旧规则；保留拾星和回收站局部失败语义", async (t) => {
	// 1. 新目录生效后旧规则清理失败：不回滚目录，单独报告 residualExcludeRule。
	await t.test("old-rule-cleanup-failed", async () => {
		const f = await excludeMigrationFixture({ initialRules: ["Old/"], oldRule: "Old/", oldOwned: true });
		f.setFailHostWrite((next) => Array.isArray(next) && !next.includes("Old/"));
		const result = await f.service.migrateMonthlyMemoFolder("New");
		assert.equal(result.status, "migrated");
		assert.equal(f.service.getSettings().monthlyMemoFolder, "New");
		assert.equal(result.residualExcludeRule, "Old/");
		assert.ok(result.excludeCleanupError);
		assert.deepEqual(f.hostRules, ["Old/", "New/"]);
	});

	// 2. 保存后、清理前并发修改配置或插件卸载：旧任务不再清理旧规则。
	for (const mode of ["concurrent-reload", "unload"] as const) {
		await t.test(mode, async () => {
			const f = await excludeMigrationFixture({ initialRules: ["Old/"], oldRule: "Old/", oldOwned: true });
			const trashFile = f.vault.app.fileManager.trashFile;
			f.vault.app.fileManager.trashFile = async (file) => {
				await trashFile(file);
				if (mode === "concurrent-reload") {
					f.setExternalData("External");
					await f.service.loadSettings();
				} else {
					f.cancel();
				}
			};
			const result = await f.service.migrateMonthlyMemoFolder("New");
			assert.equal(result.status, "migrated");
			assert.ok(result.excludeCleanupError);
			assert.equal(result.residualExcludeRule, "Old/");
			assert.deepEqual(f.hostRules, ["Old/", "New/"]);
		});
	}

	// 3. 回收站复制失败 + 拾星局部失败时，合法目录仍保存并正常完成新旧排除规则交接。
	await t.test("partial-trash-and-favorite-failures", async () => {
		const { FavoriteStore } = await import("../src/services/FavoriteStore");
		const favText = JSON.stringify({ kind: "knomo-favorite", version: 1, collectionId: randomUUID(), items: [] });
		const f = await excludeMigrationFixture({
			files: {
				[OLD]: "broken-json",
				"Old/knomo-favorite.json": favText,
				"New/knomo-favorite.json": favText,
			},
			initialRules: ["Old/"],
			oldRule: "Old/",
			oldOwned: true,
		});
		const favorites = new FavoriteStore(f.vault.app, () => f.service.getSettings().monthlyMemoFolder, () => true);
		f.service.setFavoriteStore(favorites);
		const result = await f.service.migrateMonthlyMemoFolder("New");
		assert.equal(result.status, "migrated");
		assert.ok(result.trashError);
		assert.equal(result.favorite?.existing, true);
		assert.equal(result.favorite?.sourcePath, "Old/knomo-favorite.json");
		assert.equal(result.excludeCleanupError, undefined);
		assert.equal(f.service.getSettings().monthlyMemoFolder, "New");
		assert.deepEqual(f.hostRules, ["New/"]);
		assert.equal(f.vault.read(OLD), "broken-json");
	});
});

test("monthly folder migration and exclude toggle serialize without leaving unmanaged host rules", async () => {
	// 1. 迁移搬迁 Trash 期间关闭自动排除：关闭操作排队等待迁移结束，重读最新目录 New 并移除 New/，不遗留失控规则。
	const duringMigration = await excludeMigrationFixture({
		initialRules: ["User/", "Old/"],
		oldRule: "Old/",
		oldOwned: true,
	});
	const origCreate = duringMigration.vault.app.vault.create.bind(duringMigration.vault.app.vault);
	let togglePromise: Promise<Awaited<ReturnType<typeof duringMigration.service.setMonthlyMemosExcludeEnabled>>> | null = null;
	let toggleStartedBeforeMigrationFinished = false;
	duringMigration.vault.app.vault.create = async (path, text) => {
		const result = await origCreate(path, text);
		if (path === NEW && togglePromise === null) {
			togglePromise = duringMigration.service.setMonthlyMemosExcludeEnabled(false).then((res) => {
				if (duringMigration.service.getSettings().monthlyMemoFolder !== "New") {
					toggleStartedBeforeMigrationFinished = true;
				}
				return res;
			});
			await Promise.resolve();
			// 关闭操作尚未绕过队列提前修改宿主规则。
			assert.deepEqual(duringMigration.hostRules, ["User/", "Old/"]);
		}
		return result;
	};
	const migrationResult = await duringMigration.service.migrateMonthlyMemoFolder("New");
	assert.equal(migrationResult.status, "migrated");
	assert.ok(togglePromise);
	const toggleResult = await togglePromise;
	assert.equal(toggleStartedBeforeMigrationFinished, false);
	assert.deepEqual(toggleResult, { status: "removed", rule: "New/" });
	assert.deepEqual(duringMigration.hostRules, ["User/"]);
	assert.equal(duringMigration.service.getSettings().monthlyMemoFolder, "New");
	assert.equal(duringMigration.service.getSettings().excludeMonthlyMemosFromObsidian, false);
	assert.equal(duringMigration.service.getSettings().managedObsidianExcludeRule, undefined);
	assert.equal(duringMigration.service.getSettings().managedObsidianExcludeRuleOwned, false);

	// 2. 关闭自动排除正在写宿主规则时发起目录迁移：迁移排队后检测到源配置已变化而拒绝，不添加 New/；重新发起后按关闭状态迁移。
	const duringToggle = await excludeMigrationFixture({
		initialRules: ["User/", "Old/"],
		oldRule: "Old/",
		oldOwned: true,
	});
	let releaseHostWrite!: () => void;
	const hostWriteStarted = new Promise<void>((resolve) => {
		duringToggle.setOnHostWrite(async () => {
			resolve();
			await new Promise<void>((done) => { releaseHostWrite = done; });
		});
	});
	const disableTask = duringToggle.service.setMonthlyMemosExcludeEnabled(false);
	await hostWriteStarted;
	const staleMigrationTask = duringToggle.service.migrateMonthlyMemoFolder("New");
	releaseHostWrite();
	duringToggle.setOnHostWrite(null);
	assert.deepEqual(await disableTask, { status: "removed", rule: "Old/" });
	await assert.rejects(staleMigrationTask, /changed/u);
	assert.deepEqual(duringToggle.hostRules, ["User/"]);
	assert.equal(duringToggle.service.getSettings().monthlyMemoFolder, "Old");
	assert.equal(duringToggle.service.getSettings().excludeMonthlyMemosFromObsidian, false);

	const retryMigration = await duringToggle.service.migrateMonthlyMemoFolder("New");
	assert.equal(retryMigration.status, "migrated");
	assert.deepEqual(duringToggle.hostRules, ["User/"]);
	assert.equal(duringToggle.service.getSettings().monthlyMemoFolder, "New");
	assert.equal(duringToggle.service.getSettings().excludeMonthlyMemosFromObsidian, false);
});
