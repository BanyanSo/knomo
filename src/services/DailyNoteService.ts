import { moment as obsidianMoment, normalizePath, TFile } from "obsidian";
import type { App } from "obsidian";

import { KnomoError } from "../types/serviceError";
import { ensureFolder, getParentFolderPath, isVaultFile } from "../utils/vault";
import { getDailyPathRules, normalizeDailyTemplatePath, parseDailyNoteDateFromPath } from "../utils/dailyNotes";
import { formatDatePart } from "../utils/date";
import { buildDailyInventoryScopeKey } from "./DailyInventoryIndex";
import { hasKnomoMonthlyArchiveMarker } from "./MonthlyProjection";

// 职责：检查日记核心插件状态，并在后续定位或创建当天日记文件。
export interface DailyNotesStatus {
	enabled: boolean;
	folder: string | null;
	format: string | null;
	message: string;
}

export interface DailyNotesConfig {
	folder: string | null;
	format: string;
	template?: string;
}

export interface DailyNotesConfigProvider {
	getConfig(): DailyNotesConfig | null;
	getRevision?(): number;
	loadConfig(): Promise<DailyNotesConfig | null>;
}

interface MomentFormatter {
	format(format: string): string;
}

type MomentFactory = (input?: Date) => MomentFormatter;

export class DailyNoteService {
	constructor(
		private readonly app: App,
		private readonly dailyNotesConfigProvider: DailyNotesConfigProvider | null = null,
	) {}

	getStatus(): DailyNotesStatus {
		const config = this.dailyNotesConfigProvider?.getConfig() ?? null;
		return createStatus(config);
	}

	async refreshStatus(): Promise<DailyNotesStatus> {
		const config = (await this.dailyNotesConfigProvider?.loadConfig()) ?? null;
		return createStatus(config);
	}

	async getOrCreateDailyNoteForDateWithConfig(date: Date, config: DailyNotesConfig): Promise<TFile> {
		const path = this.getDailyNotePathForDateWithConfig(date, config);
		const scope = buildDailyInventoryScopeKey(config);
		this.dailyNotesConfigProvider?.getConfig();
		const revision = this.dailyNotesConfigProvider?.getRevision?.();
		const assertCurrent = () => {
			const current = this.dailyNotesConfigProvider?.getConfig();
			if (this.dailyNotesConfigProvider !== null && (!current || this.dailyNotesConfigProvider.getRevision?.() !== revision || buildDailyInventoryScopeKey(current) !== scope)) {
				throw new Error("Daily configuration changed while opening: " + path);
			}
			const actual = parseDailyNoteDateFromPath(path, config);
			if (actual === null || formatDatePart(actual) !== formatDatePart(date)) throw new Error("Daily path conflicts with configuration: " + path);
		};
		const readExisting = async (): Promise<TFile | null> => {
			assertCurrent();
			const target = this.app.vault.getAbstractFileByPath(path);
			if (target === null) return null;
			if (!isVaultFile(target)) throw new Error("Daily target is not a file: " + path);
			const { mtime, size } = target.stat;
			const text = await this.app.vault.read(target);
			assertCurrent();
			if (target.path !== path || this.app.vault.getAbstractFileByPath(path) !== target || target.stat.mtime !== mtime || target.stat.size !== size
				|| hasKnomoMonthlyArchiveMarker(text)) throw new Error("Daily target changed or is a Monthly archive: " + path);
			return target;
		};
		const existing = await readExisting();
		if (existing !== null) return existing;
		const templatePath = normalizeDailyTemplatePath(config.template);
		let content = "";
		if (templatePath) {
			const template = this.app.vault.getAbstractFileByPath(templatePath);
			if (!isVaultFile(template)) throw new Error(`Daily note template is unavailable: ${templatePath}`);
			const text = await this.app.vault.read(template);
			const momentFactory = obsidianMoment as unknown as MomentFactory;
			const now = new Date();
			const templateDate = new Date(date);
			templateDate.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
			const title = path.slice(path.lastIndexOf("/") + 1, -3);
			// 日期使用目标日记的日期，时间使用创建时刻；只替换核心模板变量。
			content = text.replace(/{{\s*(date|time|title)\s*(?::([^}]+))?}}/gi,
				(match: string, variable: string, format: string | undefined) => {
					const kind = variable.toLowerCase();
					if (kind === "title") return format === undefined ? title : match;
					const pattern = format?.trim() || (kind === "date" ? config.format : "HH:mm");
					return momentFactory(templateDate).format(pattern);
				});
		}
		if (hasKnomoMonthlyArchiveMarker(content)) throw new Error("Daily template renders a Monthly archive: " + path);
		assertCurrent();
		const parent = getParentFolderPath(path);
		if (parent !== null) await ensureFolder(this.app, parent);
		const concurrent = await readExisting();
		if (concurrent !== null) return concurrent;
		assertCurrent();
		let created: TFile;
		try {
			created = await this.app.vault.create(path, content);
		} catch (error) {
			const raced = await readExisting();
			if (raced !== null) return raced;
			throw error;
		}
		assertCurrent();
		if (this.app.vault.getAbstractFileByPath(path) !== created) throw new Error("Daily target changed during creation: " + path);
		return created;
	}

	getDailyNotePathForDate(date: Date, status = this.getStatus()): string {
		if (!status.enabled || status.format === null) {
			throw new KnomoError("daily_notes_unavailable");
		}
		const momentFactory = obsidianMoment as unknown as MomentFactory;
		const fileName = ensureMarkdownExtension(momentFactory(date).format(status.format));
		if (status.folder === null || status.folder.trim().length === 0) {
			return normalizePath(fileName);
		}
		return normalizePath(`${status.folder}/${fileName}`);
	}

	getDailyNotePathForDateWithConfig(date: Date, config: DailyNotesConfig): string {
		const momentFactory = obsidianMoment as unknown as MomentFactory;
		const fileName = ensureMarkdownExtension(momentFactory(date).format(config.format));
		return config.folder === null || config.folder.trim().length === 0
			? normalizePath(fileName)
			: normalizePath(`${config.folder}/${fileName}`);
	}

	getTodayDailyNotePath(status = this.getStatus()): string {
		return this.getDailyNotePathForDate(new Date(), status);
	}

}

function createStatus(config: DailyNotesConfig | null): DailyNotesStatus {
	if (config !== null && !getDailyPathRules(config.format).complete) {
		return { enabled: false, folder: config.folder, format: config.format, message: "The Daily Notes date format must identify a complete calendar day." };
	}
	if (config === null) {
		return {
			enabled: false,
			folder: null,
			format: null,
			message: "Enable the Daily Notes core plugin in Obsidian settings. Knomo will read the Daily Notes settings automatically; you do not need to configure the daily note path in Knomo.",
		};
	}

	return {
		enabled: true,
		folder: config.folder,
		format: config.format,
		message: "Daily Notes core plugin is enabled.",
	};
}

function ensureMarkdownExtension(fileName: string): string {
	return fileName.endsWith(".md") ? fileName : `${fileName}.md`;
}
