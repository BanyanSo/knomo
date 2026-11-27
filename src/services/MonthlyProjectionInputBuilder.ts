import { TFile, TFolder, normalizePath } from "obsidian";
import type { App } from "obsidian";

import type { CatalogInventoryEntry, MemoObservation } from "../types/catalog";
import { formatDatePart } from "../utils/date";
import { parseDailyNoteDateFromPath } from "../utils/dailyNotes";
import { canonicalJson } from "./CanonicalJson";
import { sha256Bytes, sha256Text } from "../utils/sha256";
import {
	getMonthlyArchivePath,
	getMonthlyCanonicalPeriod,
	hasKnomoMonthlyArchiveMarker,
	MONTHLY_OUTPUT_RULE_VERSION,
} from "./MonthlyProjection";
import type { MonthlyProjectionSettings } from "./MonthlyProjection";
import type { DailyNotesConfig } from "./DailyNoteService";
import { DailyInventoryIndex, buildDailyInventoryScopeKey } from "./DailyInventoryIndex";
import { CATALOG_PARSER_VERSION, DiaryMemoParser } from "./DiaryMemoParser";
import { CooperativeYieldController } from "./CooperativeTask";
import type { CooperativeTaskRuntime } from "./CooperativeTask";

export interface CompleteMonthlyProjectionBuildResult {
	status: "complete";
	period: string;
	observations: MemoObservation[];
	settings: MonthlyProjectionSettings;
	sourceDigest: string;
	sourcePaths: string[];
}

export interface IncompleteMonthlyProjectionBuildResult {
	status: "incomplete";
	period: string;
	unavailableSourcePaths: string[];
}

export type MonthlyProjectionBuildResult = CompleteMonthlyProjectionBuildResult | IncompleteMonthlyProjectionBuildResult;

export interface MonthlyProjectionInputBuilderOptions {
	getDailyConfig: () => DailyNotesConfig | Promise<DailyNotesConfig>;
	getSettings: () => MonthlyProjectionSettings;
	dailyInventory?: DailyInventoryIndex;
}

export interface MonthlyProjectionConfigurationSnapshot {
	dailyScopeKey: string;
	renderFingerprint: string;
	dailyPeriods: string[];
}

interface MonthlyDailyRevision {
	sourcePath: string;
	logicalDate: string;
	sourceRevision: string;
}

// 职责：从实际 Daily 文件构造完整月份输入；Catalog 和 identity state 不参与正向数据选择。
export class MonthlyProjectionInputBuilder {
	private readonly dailyInventory: DailyInventoryIndex;

	constructor(
		private readonly app: App,
		private readonly parser: DiaryMemoParser,
		private readonly options: MonthlyProjectionInputBuilderOptions,
	) {
		this.dailyInventory = options.dailyInventory ?? new DailyInventoryIndex();
	}

	async listDailyPeriods(): Promise<string[]> {
		await this.ensureDailyInventory();
		return this.dailyInventory.listPeriods();
	}

	async listOwnedMonthlyPeriods(): Promise<string[]> {
		const settings = this.getSettings();
		const periods: string[] = [];
		for (const file of this.listMonthlyFiles(settings)) {
			const period = getMonthlyCanonicalPeriod(settings, file.path);
			if (period === null) continue;
			if (hasKnomoMonthlyArchiveMarker(await this.app.vault.cachedRead(file))) periods.push(period);
		}
		return [...new Set(periods)].sort();
	}

	listMonthlyCandidatePeriods(): string[] {
		const settings = this.getSettings();
		return this.listMonthlyFiles(settings).flatMap(file => {
			const period = getMonthlyCanonicalPeriod(settings, file.path);
			return period === null ? [] : [period];
		});
	}

	async readSourceDigest(period: string, runtime: CooperativeTaskRuntime, assertCurrent: () => void): Promise<string | null> {
		const dailyConfig = await this.ensureDailyInventory(runtime);
		const settings = this.getSettings();
		const yieldController = new CooperativeYieldController(runtime);
		const revisions: MonthlyDailyRevision[] = [];
		for (const { sourcePath, logicalDate } of this.dailyInventory.listPeriod(period)) {
			assertCurrent();
			const file = this.app.vault.getAbstractFileByPath(sourcePath);
			if (!(file instanceof TFile)) return null;
			const { mtime, size } = file.stat;
			const sourceRevision = await sha256Bytes(new Uint8Array(await this.app.vault.readBinary(file)));
			assertCurrent();
			if (file.path !== sourcePath || this.app.vault.getAbstractFileByPath(sourcePath) !== file
				|| file.stat.mtime !== mtime || file.stat.size !== size) return null;
			revisions.push({ sourcePath, logicalDate, sourceRevision });
			if (yieldController.shouldYield()) await yieldController.yieldNow();
		}
		assertCurrent();
		return digestMonthlySources(period, dailyConfig, settings, revisions);
	}

	async build(period: string, runtime?: CooperativeTaskRuntime): Promise<MonthlyProjectionBuildResult> {
		assertPeriod(period);
		const dailyConfig = await this.ensureDailyInventory(runtime);
		const settings = this.getSettings();
		const yieldController = runtime === undefined ? null : new CooperativeYieldController(runtime);
		const parsedFiles: MonthlyDailyRevision[] = [];
		const observations: MemoObservation[] = [];
		const inventory = this.dailyInventory.listPeriod(period);
		for (const { sourcePath, logicalDate } of inventory) {
			const file = this.app.vault.getAbstractFileByPath(sourcePath);
			if (!(file instanceof TFile)) {
				return { status: "incomplete", period, unavailableSourcePaths: [sourcePath] };
			}
			let bytes: ArrayBuffer;
			try {
				bytes = await this.app.vault.readBinary(file);
			} catch {
				return { status: "incomplete", period, unavailableSourcePaths: [sourcePath] };
			}
			const parsed = await this.parser.parse({
				sourcePath,
				logicalDate,
				bytes: new Uint8Array(bytes),
			}, runtime);
			parsedFiles.push({
				sourcePath,
				logicalDate,
				sourceRevision: parsed.sourceRevision,
			});
			for (const observation of parsed.observations) {
				observations.push(observation);
				if (yieldController?.shouldYield()) await yieldController.yieldNow();
			}
			if (yieldController?.shouldYield()) await yieldController.yieldNow();
		}
		const sourceDigest = await digestMonthlySources(period, dailyConfig, settings, parsedFiles);
		return {
			status: "complete",
			period,
			observations,
			settings,
			sourceDigest,
			sourcePaths: parsedFiles.map((file) => file.sourcePath),
		};
	}

	getMonthlyPeriod(path: string): string | null {
		return getMonthlyCanonicalPeriod(this.getSettings(), path);
	}

	getTargetPath(period: string): string {
		assertPeriod(period);
		return getMonthlyArchivePath(this.getSettings(), period);
	}

	async initializeInventory(force = false): Promise<void> {
		await this.ensureDailyInventory(undefined, force);
	}

	async getConfigurationSnapshot(): Promise<MonthlyProjectionConfigurationSnapshot> {
		const dailyConfig = await this.ensureDailyInventory();
		return {
			dailyScopeKey: buildDailyInventoryScopeKey(dailyConfig),
			renderFingerprint: JSON.stringify({ outputRuleVersion: MONTHLY_OUTPUT_RULE_VERSION, settings: this.getSettings() }),
			dailyPeriods: this.dailyInventory.listPeriods(),
		};
	}

	async updateDailyFile(file: TFile): Promise<string[]> {
		const dailyConfig = await this.ensureDailyInventory();
		const previous = this.dailyInventory.get(file.path);
		const date = file.extension.toLowerCase() === "md" ? parseDailyNoteDateFromPath(file.path, dailyConfig) : null;
		if (date === null) {
			this.dailyInventory.remove(file.path);
			return previous === null ? [] : [previous.logicalDate.slice(0, 7)];
		}
		const logicalDate = formatDatePart(date);
		this.dailyInventory.upsert(toInventoryEntry(file, logicalDate));
		return [...new Set([
			previous?.logicalDate.slice(0, 7),
			logicalDate.slice(0, 7),
		].filter((period): period is string => period !== undefined))];
	}

	async removeDailyPath(path: string): Promise<string[]> {
		const dailyConfig = await this.ensureDailyInventory();
		const removed = this.dailyInventory.remove(path);
		if (removed !== null) return [removed.logicalDate.slice(0, 7)];
		if (!path.toLowerCase().endsWith(".md")) return [];
		const date = parseDailyNoteDateFromPath(path, dailyConfig);
		return date === null ? [] : [formatDatePart(date).slice(0, 7)];
	}

	private async ensureDailyInventory(runtime?: CooperativeTaskRuntime, force = false): Promise<DailyNotesConfig> {
		const dailyConfig = await this.options.getDailyConfig();
		const scopeKey = buildDailyInventoryScopeKey(dailyConfig);
		if (!force && this.dailyInventory.hasScope(scopeKey)) return dailyConfig;
		const entries: CatalogInventoryEntry[] = [];
		const yieldController = runtime === undefined ? null : new CooperativeYieldController(runtime);
		for (const file of this.app.vault.getMarkdownFiles()) {
			const date = parseDailyNoteDateFromPath(file.path, dailyConfig);
			if (date !== null) entries.push(toInventoryEntry(file, formatDatePart(date)));
			if (yieldController?.shouldYield()) await yieldController.yieldNow();
		}
		if (runtime === undefined) this.dailyInventory.replace(entries, scopeKey);
		else await this.dailyInventory.replaceCooperatively(entries, scopeKey, runtime);
		return dailyConfig;
	}

	private listMonthlyFiles(settings: MonthlyProjectionSettings): TFile[] {
		const examplePath = getMonthlyArchivePath(settings, "2000-01");
		const separatorIndex = examplePath.lastIndexOf("/");
		const folderPath = separatorIndex === -1 ? "" : examplePath.slice(0, separatorIndex);
		const folder = this.app.vault.getAbstractFileByPath(normalizePath(folderPath));
		return folder instanceof TFolder
			? folder.children.filter((child): child is TFile => child instanceof TFile)
			: [];
	}

	private getSettings(): MonthlyProjectionSettings {
		const settings = this.options.getSettings();
		return {
			monthlyMemoFolder: settings.monthlyMemoFolder,
			monthlyMemoFileFormat: settings.monthlyMemoFileFormat,
			monthlyDateHeadingFormat: settings.monthlyDateHeadingFormat,
			monthlyDateOrder: settings.monthlyDateOrder,
			locale: settings.locale,
		};
	}
}

function digestMonthlySources(
	period: string, dailyConfig: DailyNotesConfig, settings: MonthlyProjectionSettings, files: MonthlyDailyRevision[],
): Promise<string> {
	return sha256Text(canonicalJson({
		outputRuleVersion: MONTHLY_OUTPUT_RULE_VERSION,
		parserVersion: CATALOG_PARSER_VERSION,
		period,
		daily: { scope: buildDailyInventoryScopeKey(dailyConfig), files },
		monthly: settings,
		targetPath: getMonthlyArchivePath(settings, period),
	}));
}

function toInventoryEntry(file: TFile, logicalDate: string): CatalogInventoryEntry {
	return {
		sourcePath: normalizePath(file.path),
		logicalDate,
		mtime: file.stat.mtime,
		size: file.stat.size,
	};
}

function assertPeriod(period: string): void {
	if (!/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(period)) throw new Error(`Invalid Monthly period: ${period}`);
}
