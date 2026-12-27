import type { FavoriteRelocation, FavoriteStore } from "../services/FavoriteStore";
import type { Plugin, TFile } from "obsidian";
import { isVaultFile } from "../utils/vault";

import { buildMonthlyFolderExcludeRule, ObsidianExcludeService } from "../services/ObsidianExcludeService";
import { KnomoError } from "../types/serviceError";
import type { KnomoSettings } from "../types/settings";
import { normalizeVaultPath } from "../utils/path";
import { isValidMonthlyMemoFileFormat } from "./normalizeSettings";
import { assertVaultPath, getTrashFilePath, TrashSnapshotStore } from "../services/TrashSnapshotStore";

type GetSettings = () => KnomoSettings;
type SaveSettings = (settings: KnomoSettings) => Promise<KnomoSettings>;

/** Monthly 是 Daily 的派生投影；设置迁移只更新投影配置，不搬运 identity 或 legacy index。 */
export class MonthlyFolderMigrationService {
	constructor(
		private readonly plugin: Plugin,
		private readonly getSettings: GetSettings,
		private readonly saveSettings: SaveSettings,
		private readonly assertActive: () => void = () => undefined,
	) {}

	async planMonthlyMemoFolderMigration(nextMonthlyMemoFolder: string): Promise<MonthlyFolderMigrationPlan> {
		const settings = this.getSettings();
		const newMonthlyMemoFolder = normalizeVaultPath(nextMonthlyMemoFolder);
		try { assertVaultPath(newMonthlyMemoFolder); }
		catch (error) { throw new KnomoError("monthly_folder_invalid_path", {}, error); }
		const configDir = this.plugin.app.vault.configDir;
		if (newMonthlyMemoFolder === configDir || newMonthlyMemoFolder.startsWith(`${configDir}/`)) {
			throw new KnomoError("monthly_folder_protected_path");
		}
		return {
			status: settings.monthlyMemoFolder === newMonthlyMemoFolder ? "unchanged" : "planned",
			oldMonthlyMemoFolder: settings.monthlyMemoFolder,
			newMonthlyMemoFolder,
			conflicts: [],
		};
	}

	async migrateMonthlyMemoFolder(nextMonthlyMemoFolder: string, patch: Partial<KnomoSettings> = {}, favorites?: FavoriteStore): Promise<MonthlyFolderMigrationResult> {
		const settings = this.getSettings();
		const plan = await this.planMonthlyMemoFolderMigration(nextMonthlyMemoFolder);
		this.assertActive();
		if (this.getSettings() !== settings) throw new Error("Monthly configuration changed while planning relocation.");
		const save = async (next: KnomoSettings) => {
			this.assertActive();
			if (this.getSettings() !== settings) throw new Error("Monthly configuration changed before saving.");
			await this.saveSettings(next);
		};
		if (plan.status === "unchanged") {
			if (Object.keys(patch).length) await save({ ...settings, ...patch });
			await favorites?.retry();
			return {
				status: "unchanged",
				message: "Monthly projection folder did not change.",
				plan,
			};
		}

		let sourcePath: string | null = null;
		const assertSourceActive = () => {
			this.assertActive();
			if (this.getSettings() !== settings) throw new Error("Monthly configuration changed during relocation.");
		};
		let sourceFile: TFile | null = null;
		let sourceText: string | null = null;
		let trashError: string | undefined;
		let sourceItems: import("../types/trash").TrashSnapshot[] = [];
		const target = new TrashSnapshotStore(this.plugin.app, plan.newMonthlyMemoFolder, assertSourceActive);
		try {
			assertSourceActive();
			sourcePath = getTrashFilePath(plan.oldMonthlyMemoFolder);
			const configDir = this.plugin.app.vault.configDir;
			if (sourcePath.startsWith(`${configDir}/`)) throw new Error("Trash source overlaps plugin configuration.");
			const file = this.plugin.app.vault.getAbstractFileByPath(sourcePath);
			if (file !== null || await this.plugin.app.vault.adapter.exists(sourcePath)) {
				if (!isVaultFile(file)) throw new Error("Trash source unavailable.");
				sourceFile = file;
				sourceText = await this.plugin.app.vault.read(file);
			}
			const source = new TrashSnapshotStore(this.plugin.app, plan.oldMonthlyMemoFolder, assertSourceActive);
			const result = await source.query();
			if (result.errors.length) throw new Error(result.errors.map((error) => error.message).join("; "));
			sourceItems = result.items;
			assertSourceActive();
			await target.saveAll(sourceItems);
			await target.assertContainsAll(sourceItems);
			assertSourceActive();
			if (sourceFile !== null && (sourceFile.path !== sourcePath || await this.plugin.app.vault.read(sourceFile) !== sourceText)) throw new Error("Trash source changed during relocation.");
		} catch (error) { trashError = String(error); }
		// 搬迁失败不阻止合法设置；配置本身已变化或运行时失效则不能提交旧设置。
		assertSourceActive();
		const candidateSettings: KnomoSettings = { ...settings, ...patch };
		const oldExcludeRule = candidateSettings.managedObsidianExcludeRule;
		const oldExcludeRuleOwned = candidateSettings.managedObsidianExcludeRuleOwned === true;
		const prepared = await this.prepareMonthlyMemoFolderExcludeSettings(candidateSettings, plan.newMonthlyMemoFolder);
		const nextSettings = prepared.settings;
		const saveFolder = () => save({
			...nextSettings,
			monthlyMemoFolder: plan.newMonthlyMemoFolder,
		});
		let favorite: FavoriteRelocation | undefined;
		try {
			assertSourceActive();
			favorite = favorites ? await favorites.relocate(plan.newMonthlyMemoFolder, saveFolder) : undefined;
			if (!favorites) await saveFolder();
		} catch (error) {
			if (prepared.addedRule !== undefined) {
				throw new KnomoError("monthly_folder_save_failed_exclude_added", { rule: prepared.addedRule }, error);
			}
			throw error;
		}
		const savedSettings = this.getSettings();
		const assertTargetActive = () => {
			this.assertActive();
			if (this.getSettings() !== savedSettings || savedSettings.monthlyMemoFolder !== plan.newMonthlyMemoFolder) throw new Error("Monthly configuration changed before cleanup.");
		};
		if (trashError === undefined && sourceFile !== null && sourcePath !== null) {
			try {
				assertTargetActive();
				await new TrashSnapshotStore(this.plugin.app, plan.newMonthlyMemoFolder, assertTargetActive).assertContainsAll(sourceItems);
				if (sourceFile.path !== sourcePath || this.plugin.app.vault.getAbstractFileByPath(sourcePath) !== sourceFile
					|| await this.plugin.app.vault.read(sourceFile) !== sourceText) throw new Error("Trash source changed; old file retained.");
				assertTargetActive();
				if (sourceFile.path !== sourcePath || this.plugin.app.vault.getAbstractFileByPath(sourcePath) !== sourceFile) throw new Error("Trash source moved before cleanup.");
				await this.plugin.app.fileManager.trashFile(sourceFile);
				if (await this.plugin.app.vault.adapter.exists(sourcePath)) throw new Error("Trash old file cleanup not confirmed.");
			} catch (error) { trashError = String(error); }
		}
		let excludeCleanupError: string | undefined;
		let residualExcludeRule: string | undefined;
		if (
			candidateSettings.excludeMonthlyMemosFromObsidian
			&& oldExcludeRuleOwned
			&& oldExcludeRule !== undefined
			&& oldExcludeRule !== nextSettings.managedObsidianExcludeRule
		) {
			try {
				assertTargetActive();
				if (
					savedSettings.excludeMonthlyMemosFromObsidian !== nextSettings.excludeMonthlyMemosFromObsidian
					|| savedSettings.managedObsidianExcludeRule !== nextSettings.managedObsidianExcludeRule
					|| savedSettings.managedObsidianExcludeRuleOwned !== nextSettings.managedObsidianExcludeRuleOwned
				) {
					throw new Error("Exclude rule configuration changed before cleanup.");
				}
				await new ObsidianExcludeService(this.plugin.app).removeRule(oldExcludeRule);
			} catch (error) {
				excludeCleanupError = String(error);
				residualExcludeRule = oldExcludeRule;
			}
		}
		return {
			status: "migrated",
			message: "Monthly projection folder updated.",
			plan,
			trashError,
			excludeCleanupError,
			residualExcludeRule,
			favorite,
		};
	}

	async planMonthlyMemoFileFormatMigration(
		nextMonthlyMemoFileFormat: string,
		sourcePeriods: readonly string[],
	): Promise<MonthlyMemoFileFormatMigrationPlan> {
		const settings = this.getSettings();
		const newFormat = nextMonthlyMemoFileFormat.trim();
		if (!isValidMonthlyMemoFileFormat(newFormat)) {
			throw new Error("Invalid monthly memo filename format.");
		}
		return {
			status: settings.monthlyMemoFileFormat === newFormat ? "unchanged" : "planned",
			oldFormat: settings.monthlyMemoFileFormat,
			newFormat,
			periods: normalizePeriods(sourcePeriods),
		};
	}

	async prepareMonthlyMemoFolderSettings(settings: KnomoSettings, newFolder: string): Promise<KnomoSettings> {
		return (await this.prepareMonthlyMemoFolderExcludeSettings(settings, newFolder)).settings;
	}

	private async prepareMonthlyMemoFolderExcludeSettings(
		settings: KnomoSettings,
		newFolder: string,
	): Promise<{ settings: KnomoSettings; addedRule?: string }> {
		if (!settings.excludeMonthlyMemosFromObsidian) return { settings };
		const nextRule = buildMonthlyFolderExcludeRule(newFolder);
		if (nextRule === null) {
			return {
				settings: {
					...settings,
					excludeMonthlyMemosFromObsidian: false,
					managedObsidianExcludeRule: undefined,
					managedObsidianExcludeRuleOwned: false,
				},
			};
		}
		const excludeService = new ObsidianExcludeService(this.plugin.app);
		const result = await excludeService.ensureRule(nextRule);
		const nextRuleOwned = result.addedByKnomo || (
			settings.managedObsidianExcludeRule === nextRule
			&& settings.managedObsidianExcludeRuleOwned === true
		);
		return {
			settings: {
				...settings,
				managedObsidianExcludeRule: nextRule,
				managedObsidianExcludeRuleOwned: nextRuleOwned,
			},
			addedRule: result.addedByKnomo ? nextRule : undefined,
		};
	}
}

export interface MonthlyFolderMigrationResult {
	favorite?: FavoriteRelocation;
	trashError?: string;
	excludeCleanupError?: string;
	residualExcludeRule?: string;
	status: "unchanged" | "migrated";
	message: string;
	plan?: MonthlyFolderMigrationPlan;
}

export interface MonthlyFolderMigrationPlan {
	status: "unchanged" | "planned";
	oldMonthlyMemoFolder: string;
	newMonthlyMemoFolder: string;
	conflicts: string[];
}

export interface MonthlyMemoFileFormatMigrationPlan {
	status: "unchanged" | "planned";
	oldFormat: string;
	newFormat: string;
	periods: string[];
}

function normalizePeriods(periods: readonly string[]): string[] {
	return [...new Set(periods.filter((period) => /^\d{4}-(?:0[1-9]|1[0-2])$/u.test(period)))].sort();
}
