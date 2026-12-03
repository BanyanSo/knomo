import { normalizePath } from "obsidian";

import { DAILY_PATH_RULE_VERSION, getDailyPathRules, normalizeDailyFolder, normalizeDailyTemplatePath } from "../utils/dailyNotes";
import type { CatalogInventoryEntry } from "../types/catalog";
import type { DailyNotesConfig } from "./DailyNoteService";
import { CooperativeYieldController } from "./CooperativeTask";
import type { CooperativeTaskRuntime } from "./CooperativeTask";

// 职责：共享按月份分组的 Daily 文件清单，避免每个 Monthly 都重新遍历 Vault。
export class DailyInventoryIndex {
	private byPath = new Map<string, CatalogInventoryEntry>();
	private pathsByPeriod = new Map<string, Set<string>>();
	private scopeKey: string | null = null;
	private revision = 0;
	private confirmed = false;

	invalidate(): void {
		this.confirmed = false;
		this.revision++;
	}

	getRevision(): number { return this.revision; }

	replace(entries: readonly CatalogInventoryEntry[], scopeKey: string): void {
		this.clearEntries();
		for (const entry of entries) this.upsertEntry(entry);
		this.scopeKey = scopeKey;
		this.confirmed = true;
	}

	async replaceCooperatively(
		entries: readonly CatalogInventoryEntry[],
		scopeKey: string,
		runtime: CooperativeTaskRuntime,
		signal?: AbortSignal,
		isCurrent: () => boolean = () => true,
	): Promise<boolean> {
		const next = new DailyInventoryIndex();
		const yieldController = new CooperativeYieldController(runtime);
		for (const entry of entries) {
			next.upsertEntry(entry);
			if (yieldController.shouldYield()) await yieldController.yieldNow();
		}
		signal?.throwIfAborted();
		if (!isCurrent()) return false;
		this.byPath = next.byPath;
		this.pathsByPeriod = next.pathsByPeriod;
		this.scopeKey = scopeKey;
		this.confirmed = true;
		return true;
	}

	upsert(entry: CatalogInventoryEntry): void {
		this.remove(entry.sourcePath);
		this.upsertEntry(entry);
	}

	remove(sourcePath: string): CatalogInventoryEntry | null {
		const normalizedPath = normalizePath(sourcePath);
		const existing = this.byPath.get(normalizedPath);
		if (existing === undefined) return null;
		this.byPath.delete(normalizedPath);
		const period = existing.logicalDate.slice(0, 7);
		const paths = this.pathsByPeriod.get(period);
		paths?.delete(normalizedPath);
		if (paths?.size === 0) this.pathsByPeriod.delete(period);
		return existing;
	}

	get(sourcePath: string): CatalogInventoryEntry | null {
		return this.byPath.get(normalizePath(sourcePath)) ?? null;
	}

	listPeriod(period: string): CatalogInventoryEntry[] {
		return [...(this.pathsByPeriod.get(period) ?? [])]
			.flatMap((path) => {
				const entry = this.byPath.get(path);
				return entry === undefined ? [] : [{ ...entry }];
			})
			.sort((left, right) => left.sourcePath.localeCompare(right.sourcePath));
	}

	listPeriods(): string[] {
		return [...this.pathsByPeriod.keys()].sort();
	}

	hasScope(scopeKey: string): boolean {
		return this.confirmed && this.scopeKey === scopeKey;
	}

	private clearEntries(): void {
		this.byPath.clear();
		this.pathsByPeriod.clear();
	}

	private upsertEntry(entry: CatalogInventoryEntry): void {
		const normalizedEntry = { ...entry, sourcePath: normalizePath(entry.sourcePath) };
		this.byPath.set(normalizedEntry.sourcePath, normalizedEntry);
		const period = normalizedEntry.logicalDate.slice(0, 7);
		const paths = this.pathsByPeriod.get(period) ?? new Set<string>();
		paths.add(normalizedEntry.sourcePath);
		this.pathsByPeriod.set(period, paths);
	}
}

export function buildDailyInventoryScopeKey(config: DailyNotesConfig): string {
	return JSON.stringify({
		folder: normalizeDailyFolder(config.folder),
		rules: getDailyPathRules(config.format),
		template: normalizeDailyTemplatePath(config.template),
		version: DAILY_PATH_RULE_VERSION,
	});
}
