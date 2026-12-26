import type { FavoriteStore } from "./FavoriteStore";
import type { Plugin } from "obsidian";

import { DEFAULT_KNOMO_SETTINGS } from "../settings/defaults";
import { MonthlyFolderMigrationService } from "../settings/MonthlyFolderMigrationService";
import type {
	MonthlyFolderMigrationPlan,
	MonthlyFolderMigrationResult,
	MonthlyMemoFileFormatMigrationPlan,
} from "../settings/MonthlyFolderMigrationService";
import { cloneSettings, isValidMonthlyMemoFileFormat, normalizeSettings } from "../settings/normalizeSettings";
import type { KnomoSettings, KnomoSettingsLoadStatus } from "../types/settings";
import { isValidMarkdownHeading } from "../utils/markdown";
import { isRecord } from "../utils/object";
import {
	buildPluginDataWithSettings,
	extractSettingsData,
} from "../utils/pluginData";
import { PluginDataStore } from "./PluginDataStore";
import { buildMonthlyFolderExcludeRule, ObsidianExcludeService } from "./ObsidianExcludeService";

export { DEFAULT_KNOMO_SETTINGS, isValidMonthlyMemoFileFormat };
export type {
	MonthlyFolderMigrationPlan,
	MonthlyFolderMigrationResult,
	MonthlyMemoFileFormatMigrationPlan,
} from "../settings/MonthlyFolderMigrationService";

export type MonthlyExcludeToggleResult =
	| { status: "unavailable" }
	| { status: "empty" }
	| { status: "added"; rule: string }
	| { status: "existing"; rule: string }
	| { status: "add_failed"; rule: string; error: unknown }
	| { status: "enable_save_failed"; rule: string; error: unknown }
	| { status: "save_failed"; error: unknown }
	| { status: "removed"; rule: string }
	| { status: "kept_existing" }
	| { status: "remove_failed"; rule: string }
	| { status: "disable_save_failed"; ownedRule?: string; removedRule: boolean; removeFailed: boolean; error: unknown };

export class SettingsService {
	private settings = cloneSettings(DEFAULT_KNOMO_SETTINGS);
	private timeBuoySettingPersisted = false;
	private monthlyExcludeSettingPersisted = false;
	private loadStatus: KnomoSettingsLoadStatus = "not_loaded";
	private loadGeneration = 0;
	private monthlyExcludeInitializationFailed = false;
	private settingsWriteQueue: Promise<void> = Promise.resolve();
	private favoriteStore?: FavoriteStore;
	private readonly monthlyFolderMigrationService: MonthlyFolderMigrationService;
	private readonly listeners = new Set<() => void>();
	private loadedConfiguration: string | undefined;

	constructor(
		private readonly plugin: Plugin,
		private readonly pluginDataStore = new PluginDataStore(plugin),
		private readonly monthlyRuntime: { runExclusive<T>(action: () => Promise<T>): Promise<T>; assertActive(): void } = {
			runExclusive: (action) => action(), assertActive: () => undefined,
		},
	) {
		this.monthlyFolderMigrationService = new MonthlyFolderMigrationService(
			plugin,
			() => this.settings,
			async (settings) => {
				const result = await this.persistSettings(settings);
				try {
					await this.verifyCurrentSettings({
						monthlyMemoFolder: result.monthlyMemoFolder,
						excludeMonthlyMemosFromObsidian: result.excludeMonthlyMemosFromObsidian,
						managedObsidianExcludeRule: result.managedObsidianExcludeRule,
						managedObsidianExcludeRuleOwned: result.managedObsidianExcludeRuleOwned,
					});
				}
				catch (error) { this.loadStatus = "unavailable"; this.notifyChanged(); throw error; }
				return result;
			},
			() => { this.monthlyRuntime.assertActive(); if (this.loadStatus !== "ready") throw new Error("Knomo settings unavailable."); },
		);
	}

	async loadSettings(): Promise<KnomoSettings> {
		const generation = ++this.loadGeneration;
		try {
			const savedData = await this.pluginDataStore.read();
			if (generation !== this.loadGeneration) return this.getSettings();
			const settingsData = extractSettingsData(savedData);
			if (savedData !== null && savedData !== undefined && (!isRecord(settingsData)
				|| isRecord(savedData) && "settings" in savedData && !isRecord(savedData.settings))) throw new Error("Knomo settings are unreadable.");
			this.timeBuoySettingPersisted = isRecord(settingsData)
				&& typeof settingsData.timeBuoyEnabled === "boolean";
			this.monthlyExcludeSettingPersisted = isRecord(settingsData)
				&& typeof settingsData.excludeMonthlyMemosFromObsidian === "boolean";
			this.settings = this.migrateSettings(settingsData);
			this.settings.recentTimeFlowEnabled = DEFAULT_KNOMO_SETTINGS.recentTimeFlowEnabled;
			this.settings.favoriteSort = DEFAULT_KNOMO_SETTINGS.favoriteSort;
			this.settings.hideMobileNativeCreateFab = DEFAULT_KNOMO_SETTINGS.hideMobileNativeCreateFab;
			this.settings.reduceGlassEffects = DEFAULT_KNOMO_SETTINGS.reduceGlassEffects;
			this.settings.autoFoldLongCards = DEFAULT_KNOMO_SETTINGS.autoFoldLongCards;
			this.loadedConfiguration = configurationFingerprint(settingsData);
			try {
				const local: unknown = this.plugin.app.loadLocalStorage?.("knomo.preferences");
				if (isRecord(local)) this.settings = this.migrateSettings({ ...this.settings, ...pickPreferences(local) });
			} catch {
				// 设备偏好丢失可使用默认 UI，不降低当前 Vault 配置可读性。
			}
			if (
				this.timeBuoySettingPersisted
				&& isRecord(settingsData)
				&& typeof settingsData.timeBuoyIntroDismissed !== "boolean"
			) {
				this.settings.timeBuoyIntroDismissed = true;
			}
			this.loadStatus = "ready";
			this.notifyChanged();
			return this.getSettings();
		} catch (error) {
			if (generation !== this.loadGeneration) return this.getSettings();
			this.loadStatus = "unavailable";
			this.notifyChanged();
			throw error;
		}
	}

	getLoadStatus(): KnomoSettingsLoadStatus {
		return this.loadStatus;
	}

	onChanged(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	}

	private notifyChanged(): void { for (const listener of this.listeners) listener(); }

	async verifyCurrentSettings(expected: Partial<KnomoSettings>): Promise<void> {
		const stored = extractSettingsData(await this.pluginDataStore.read());
		if (!isRecord(stored) || Object.entries(expected).some(([key, value]) => JSON.stringify(stored[key]) !== JSON.stringify(value))) {
			throw new Error("Current configuration read-back verification failed.");
		}
	}

	async initializeTimeBuoyDefault(): Promise<KnomoSettings> {
		if (this.timeBuoySettingPersisted) {
			return this.getSettings();
		}
		const settings = await this.updateSettings({
			timeBuoyEnabled: true,
			timeBuoyIntroDismissed: true,
		});
		this.timeBuoySettingPersisted = true;
		return settings;
	}

	async initializeMonthlyExcludeDefault(): Promise<KnomoSettings> {
		return this.runSettingsWriteExclusive(async () => {
			if (this.loadStatus !== "ready") {
				this.monthlyExcludeInitializationFailed = true;
				return this.getSettings();
			}
			if (
				this.monthlyExcludeSettingPersisted
				&& !this.settings.excludeMonthlyMemosFromObsidian
			) {
				this.monthlyExcludeInitializationFailed = false;
				return this.getSettings();
			}
			const selectedSettings = this.settings;
			const rule = buildMonthlyFolderExcludeRule(selectedSettings.monthlyMemoFolder);
			if (rule === null) {
				const settings = await this.persistSettings(Object.assign({}, this.settings, {
					excludeMonthlyMemosFromObsidian: false,
					managedObsidianExcludeRule: undefined,
					managedObsidianExcludeRuleOwned: false,
				}));
				this.monthlyExcludeSettingPersisted = true;
				this.monthlyExcludeInitializationFailed = false;
				return settings;
			}

			let addedByKnomo: boolean;
			try {
				({ addedByKnomo } = await new ObsidianExcludeService(this.plugin.app).ensureRule(rule));
			} catch {
				this.monthlyExcludeInitializationFailed = true;
				return this.getSettings();
			}

			if (this.settings !== selectedSettings || this.loadStatus !== "ready") {
				this.monthlyExcludeInitializationFailed = true;
				return this.getSettings();
			}

			const managedRuleOwned = addedByKnomo || (
				selectedSettings.managedObsidianExcludeRule === rule
				&& selectedSettings.managedObsidianExcludeRuleOwned === true
			);
			if (
				this.monthlyExcludeSettingPersisted
				&& selectedSettings.managedObsidianExcludeRule === rule
				&& selectedSettings.managedObsidianExcludeRuleOwned === managedRuleOwned
			) {
				this.monthlyExcludeInitializationFailed = false;
				return this.getSettings();
			}
			const settings = await this.persistSettings(Object.assign({}, this.settings, {
				excludeMonthlyMemosFromObsidian: true,
				managedObsidianExcludeRule: rule,
				managedObsidianExcludeRuleOwned: managedRuleOwned,
			}));
			this.monthlyExcludeSettingPersisted = true;
			this.monthlyExcludeInitializationFailed = false;
			return settings;
		});
	}

	// 将宿主排除规则修改与插件设置保存纳入同一个串行写队列，避免与目录迁移交错遗留失控规则。
	async setMonthlyMemosExcludeEnabled(
		enabled: boolean,
		excludeService?: Pick<ObsidianExcludeService, "ensureRule" | "removeRule">,
	): Promise<MonthlyExcludeToggleResult> {
		return this.runSettingsWriteExclusive(async () => {
			if (this.loadStatus !== "ready") {
				return { status: "unavailable" };
			}
			const selectedSettings = this.settings;
			const service = excludeService ?? new ObsidianExcludeService(this.plugin.app);
			if (enabled) {
				const rule = buildMonthlyFolderExcludeRule(selectedSettings.monthlyMemoFolder);
				if (rule === null) {
					const patch: Partial<KnomoSettings> = {
						excludeMonthlyMemosFromObsidian: false,
						...(selectedSettings.managedObsidianExcludeRuleOwned === true
							&& selectedSettings.managedObsidianExcludeRule !== undefined
							? {}
							: { managedObsidianExcludeRule: undefined, managedObsidianExcludeRuleOwned: false }),
					};
					try {
						await this.persistSettings(Object.assign({}, this.settings, patch));
					} catch (error) {
						return { status: "save_failed", error };
					}
					this.monthlyExcludeSettingPersisted = true;
					this.monthlyExcludeInitializationFailed = false;
					return { status: "empty" };
				}
				let result: { addedByKnomo: boolean };
				try {
					result = await service.ensureRule(rule);
				} catch (error) {
					return { status: "add_failed", rule, error };
				}
				if (this.settings !== selectedSettings || this.loadStatus !== "ready") {
					return {
						status: "enable_save_failed",
						rule,
						error: new Error("Knomo configuration changed before saving."),
					};
				}
				const managedRuleOwned = result.addedByKnomo || (
					selectedSettings.managedObsidianExcludeRule === rule
					&& selectedSettings.managedObsidianExcludeRuleOwned === true
				);
				try {
					await this.persistSettings(Object.assign({}, this.settings, {
						excludeMonthlyMemosFromObsidian: true,
						managedObsidianExcludeRule: rule,
						managedObsidianExcludeRuleOwned: managedRuleOwned,
					}));
				} catch (error) {
					return { status: "enable_save_failed", rule, error };
				}
				this.monthlyExcludeSettingPersisted = true;
				this.monthlyExcludeInitializationFailed = false;
				return { status: result.addedByKnomo ? "added" : "existing", rule };
			}

			const rule = selectedSettings.managedObsidianExcludeRule;
			const ownedRule = selectedSettings.managedObsidianExcludeRuleOwned === true && rule !== undefined
				? rule
				: undefined;
			let removedRule = false;
			let removeFailed = false;
			if (ownedRule !== undefined) {
				try {
					await service.removeRule(ownedRule);
					removedRule = true;
				} catch {
					removeFailed = true;
				}
			}
			if (this.settings !== selectedSettings || this.loadStatus !== "ready") {
				return {
					status: "disable_save_failed",
					ownedRule,
					removedRule,
					removeFailed,
					error: new Error("Knomo configuration changed before saving."),
				};
			}
			const patch: Partial<KnomoSettings> = removeFailed && ownedRule !== undefined
				? {
					excludeMonthlyMemosFromObsidian: false,
					managedObsidianExcludeRule: ownedRule,
					managedObsidianExcludeRuleOwned: true,
				}
				: {
					excludeMonthlyMemosFromObsidian: false,
					managedObsidianExcludeRule: undefined,
					managedObsidianExcludeRuleOwned: false,
				};
			try {
				await this.persistSettings(Object.assign({}, this.settings, patch));
			} catch (error) {
				return { status: "disable_save_failed", ownedRule, removedRule, removeFailed, error };
			}
			this.monthlyExcludeSettingPersisted = true;
			this.monthlyExcludeInitializationFailed = false;
			if (removeFailed && ownedRule !== undefined) {
				return { status: "remove_failed", rule: ownedRule };
			}
			return removedRule && ownedRule !== undefined
				? { status: "removed", rule: ownedRule }
				: { status: "kept_existing" };
		});
	}

	hasMonthlyExcludeInitializationFailure(): boolean {
		return this.monthlyExcludeInitializationFailed;
	}

	getSettings(): KnomoSettings {
		return cloneSettings(this.settings);
	}

	async saveSettings(settings: KnomoSettings): Promise<KnomoSettings> {
		if (settings.monthlyMemoFolder !== this.settings.monthlyMemoFolder) {
			const result = await this.migrateMonthlyMemoFolder(settings.monthlyMemoFolder, settings);
			if (result.favorite?.error) throw new Error("Monthly folder saved; Favorites relocation incomplete: " + result.favorite.error);
			if (result.trashError) throw new Error(`Monthly folder saved; Trash relocation incomplete: ${result.trashError}`);
			if (result.excludeCleanupError) throw new Error(`Monthly folder saved; previous exclude rule cleanup incomplete: ${result.excludeCleanupError}`);
			return this.getSettings();
		}
		return this.runSettingsWriteExclusive(() => this.persistSettings(settings));
	}

	async updateSettings(patch: Partial<KnomoSettings>): Promise<KnomoSettings> {
		if (patch.monthlyMemoFolder !== undefined && patch.monthlyMemoFolder !== this.settings.monthlyMemoFolder) {
			const result = await this.migrateMonthlyMemoFolder(patch.monthlyMemoFolder, patch);
			if (result.favorite?.error) throw new Error("Monthly folder saved; Favorites relocation incomplete: " + result.favorite.error);
			if (result.trashError) throw new Error(`Monthly folder saved; Trash relocation incomplete: ${result.trashError}`);
			if (result.excludeCleanupError) throw new Error(`Monthly folder saved; previous exclude rule cleanup incomplete: ${result.excludeCleanupError}`);
			return this.getSettings();
		}
		if (Object.keys(patch).every((key) => PREFERENCE_KEYS.includes(key))) {
			return this.runSettingsWriteExclusive(async () => {
				const next = this.migrateSettings({ ...this.settings, ...patch });
				this.plugin.app.saveLocalStorage?.("knomo.preferences", pickPreferences(next));
				this.settings = next;
				this.notifyChanged();
				return this.getSettings();
			});
		}
		const updatesMonthlyExclude = Object.prototype.hasOwnProperty.call(
			patch,
			"excludeMonthlyMemosFromObsidian",
		);
		const settings = await this.runSettingsWriteExclusive(() => this.persistSettings(
			Object.assign({}, this.settings, patch),
		));
		if (updatesMonthlyExclude) {
			this.monthlyExcludeSettingPersisted = true;
			this.monthlyExcludeInitializationFailed = false;
		}
		return settings;
	}

	private async persistSettings(settings: KnomoSettings): Promise<KnomoSettings> {
		if (this.loadStatus === "unavailable") throw new Error("Knomo settings are unreadable; retry loading before changing configuration.");
		const nextSettings = this.migrateSettings(settings);
		const storedSettings = { ...nextSettings };
		for (const key of PREFERENCE_KEYS) delete (storedSettings as unknown as Record<string, unknown>)[key];
		// 较早的读取可能还在等宿主 I/O，之后的读取会等待这次 Vault 写入。
		this.loadGeneration++;
		try {
			await this.pluginDataStore.mutate((savedData) => {
				if (this.loadedConfiguration !== undefined && this.loadedConfiguration !== configurationFingerprint(extractSettingsData(savedData))) {
					throw new Error("Knomo configuration changed externally; reload before saving.");
				}
				return { nextData: buildPluginDataWithSettings(savedData, storedSettings), result: undefined };
			});
		} catch (error) {
			this.loadStatus = "unavailable";
			this.notifyChanged();
			throw error;
		}
		this.loadedConfiguration = configurationFingerprint(storedSettings);
		this.settings = nextSettings;
		try {
			this.plugin.app.saveLocalStorage?.("knomo.preferences", pickPreferences(nextSettings));
		} finally {
			// Vault 当前值已提交，即使设备偏好失败也必须取消旧配置任务。
			this.notifyChanged();
		}
		return this.getSettings();
	}

	private async runSettingsWriteExclusive<T>(operation: () => Promise<T>): Promise<T> {
		const previous = this.settingsWriteQueue;
		let releaseQueue: () => void = () => undefined;
		this.settingsWriteQueue = new Promise<void>((resolve) => {
			releaseQueue = resolve;
		});
		await previous;
		try {
			return await operation();
		} finally {
			releaseQueue();
		}
	}

	migrateSettings(savedData: unknown): KnomoSettings {
		return normalizeSettings(savedData);
	}

	validateDailyHeading(value: string): boolean {
		return this.validateMarkdownHeading(value);
	}

	validateMarkdownHeading(value: string): boolean {
		return isValidMarkdownHeading(value);
	}

	validateMonthlyMemoFileFormat(value: string): boolean {
		return isValidMonthlyMemoFileFormat(value);
	}

	setFavoriteStore(store: FavoriteStore): void { this.favoriteStore = store; }

	async migrateMonthlyMemoFolder(nextMonthlyMemoFolder: string, patch: Partial<KnomoSettings> = {}): Promise<MonthlyFolderMigrationResult> {
		const selectedSettings = this.settings;
		return this.monthlyRuntime.runExclusive(() => this.runSettingsWriteExclusive(() => {
			if (this.settings !== selectedSettings) throw new Error("Monthly configuration changed before relocation.");
			return this.monthlyFolderMigrationService.migrateMonthlyMemoFolder(nextMonthlyMemoFolder, patch, this.favoriteStore);
		}));
	}

	async planMonthlyMemoFolderMigration(nextMonthlyMemoFolder: string): Promise<MonthlyFolderMigrationPlan> {
		return this.monthlyFolderMigrationService.planMonthlyMemoFolderMigration(nextMonthlyMemoFolder);
	}

	async planMonthlyMemoFileFormatMigration(
		nextMonthlyMemoFileFormat: string,
		sourcePeriods: readonly string[],
	): Promise<MonthlyMemoFileFormatMigrationPlan> {
		return this.monthlyFolderMigrationService.planMonthlyMemoFileFormatMigration(
			nextMonthlyMemoFileFormat,
			sourcePeriods,
		);
	}
}

const PREFERENCE_KEYS = ["recentTimeFlowEnabled", "favoriteSort", "mobileCompactMode", "hideMobileNativeCreateFab", "reduceGlassEffects", "autoFoldLongCards", "desktopSidebarWidth", "desktopSidebarCollapsed", "pinnedTags", "timeBuoyIntroDismissed"];

function pickPreferences(value: object): Record<string, unknown> {
	return Object.fromEntries(Object.entries(value).filter(([key]) => PREFERENCE_KEYS.includes(key)));
}

function configurationFingerprint(value: unknown): string {
	return JSON.stringify(isRecord(value)
		? Object.fromEntries(Object.entries(value).filter(([key]) => !PREFERENCE_KEYS.includes(key)).sort(([a], [b]) => a.localeCompare(b)))
		: value ?? null);
}
