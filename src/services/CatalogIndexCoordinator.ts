import type { BeaconSource } from "./BeaconService";
import { normalizePath, TFile, TFolder } from "obsidian";
import type { App, Component, TAbstractFile } from "obsidian";
import type { CatalogScanSnapshot } from "../types/catalogView";

import type {
	CatalogCheckpoint,
	CatalogCoverage,
	CatalogFeedFileWindow,
	CatalogFeedInventory,
	CatalogFileHeader,
	CatalogFileRecord,
	CatalogInventoryEntry,
	CatalogRefreshResult,
} from "../types/catalog";
import { formatDatePart } from "../utils/date";
import { getDailyPathRules, normalizeDailyFolder, parseDailyNoteDateFromPath } from "../utils/dailyNotes";
import { isExternalFile, isVaultFile } from "../utils/vault";
import { hasMonthlyArchiveMarkerInBytes, hasKnomoMonthlyArchiveMarker } from "./MonthlyProjection";
import { hashText } from "../utils/hash";
import { buildDailyInventoryScopeKey } from "./DailyInventoryIndex";
import type { DailyInventoryIndex } from "./DailyInventoryIndex";
import { CATALOG_PARSER_VERSION, DiaryMemoParser } from "./DiaryMemoParser";
import type { DailyNotesConfig } from "./DailyNoteService";
import type { LowPriorityWorkRunner } from "./LowPriorityWorkQueue";
import type { MemoCatalogService } from "./MemoCatalogService";
import { CatalogConnectionClosedError } from "./MemoCatalogStore";
import type { MarkdownCatalogCommitInput } from "./MarkdownMutationService";
import { CooperativeYieldController, stableSortCooperatively } from "./CooperativeTask";
import type { CooperativeTaskRuntime } from "./CooperativeTask";

export const CATALOG_SCANNER_ENABLED = true;
export const CATALOG_CHECKPOINT_META_KEY = "catalogCheckpoint";
export const CATALOG_LAST_FULL_AUDIT_META_KEY = "catalogLastFullAuditAt";
export const CATALOG_FAILED_PATHS_META_KEY = "catalogFailedPaths";

const DEFAULT_FULL_AUDIT_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SLICE_BUDGET_MS = 12;
const DEFAULT_CHECKPOINT_BATCH_SIZE = 25;
const DEFAULT_CHECKPOINT_INTERVAL_MS = 1_000;
const DEFAULT_PROGRESS_INTERVAL_MS = 250;
const CATALOG_SCAN_WORK_PRIORITY = 20;

interface CatalogFailure {
	sourcePath: string;
	message: string;
}

interface CatalogPathRevision {
	file: TFile;
	generation: number;
	mtime: number;
	size: number;
}

export type CatalogDailyPeriodChange = "invalidated" | "changed" | "verify-sources" | "source-readable";

export interface CatalogIndexCoordinatorOptions {
	deferSourceModify?: (file: TFile, finish: (confirmed: boolean) => void) => boolean;
	onPresentationSource?: (source: BeaconSource) => void;
	onSourceEvent?: (path: string, kind: "change" | "delete" | "rename", newPath?: string,
		getMovedFile?: (target: string) => TFile | null) => void;
	enabled?: boolean;
	fullAuditIntervalMs?: number;
	sliceBudgetMs?: number;
	checkpointBatchSize?: number;
	checkpointIntervalMs?: number;
	progressIntervalMs?: number;
	now?: () => number;
	onProgress?: (coverage: CatalogCoverage, scan: CatalogScanSnapshot, feedBoundary?: boolean) => void | Promise<void>;
	onCatalogSettled?: () => void | Promise<void>;
	onInventoryReconciled?: (dailyScope: string) => void;
	onDailyPeriodsChanged?: (periods: readonly string[], change: CatalogDailyPeriodChange) => void | Promise<void>;
	preserveMetaKeysOnRebuild?: readonly string[];
	isConfigurationComplete?: () => boolean;
	isDailyScopeCurrent?: (scope: string) => boolean;
	dailyInventory?: DailyInventoryIndex;
	workQueue?: LowPriorityWorkRunner;
	yieldControl?: () => Promise<void>;
}

export class CatalogIndexCoordinator {
	private readonly enabled: boolean;
	private readonly fullAuditIntervalMs: number;
	private readonly sliceBudgetMs: number;
	private readonly checkpointBatchSize: number;
	private readonly checkpointIntervalMs: number;
	private readonly progressIntervalMs: number;
	private readonly now: () => number;
	private readonly onProgress: NonNullable<CatalogIndexCoordinatorOptions["onProgress"]> | null;
	private readonly onPresentationSource: CatalogIndexCoordinatorOptions["onPresentationSource"];
	private readonly onSourceEvent: CatalogIndexCoordinatorOptions["onSourceEvent"];
	private readonly deferSourceModify: CatalogIndexCoordinatorOptions["deferSourceModify"];
	private readonly onCatalogSettled: (() => void | Promise<void>) | null;
	private readonly onInventoryReconciled: CatalogIndexCoordinatorOptions["onInventoryReconciled"];
	private readonly onDailyPeriodsChanged: NonNullable<CatalogIndexCoordinatorOptions["onDailyPeriodsChanged"]> | null;
	private readonly preserveMetaKeysOnRebuild: readonly string[];
	private readonly isConfigurationComplete: () => boolean;
	private readonly isDailyScopeCurrent: (scope: string) => boolean;
	private readonly dailyInventory: DailyInventoryIndex | null;
	private readonly workQueue: LowPriorityWorkRunner | null;
	private readonly externalYieldControl: (() => Promise<void>) | null;
	private inventoryEventVersion = 0;
	private progressWrite: AbortController | null = null;
	private inventoryRoot: TFolder | null = null;
	private readonly archiveFiles = new Map<string, CatalogPathRevision>();
	private inventoryByPath = new Map<string, CatalogInventoryEntry>();
	private readonly coveredPaths = new Set<string>();
	private readonly coverageByDate = new Map<string, { total: number; covered: number }>();
	private readonly pendingDeletedPaths = new Set<string>();
	private readonly checkingDeletedPaths = new Map<string, { generation: number; file: TFile }>();
	private readonly scopePendingPaths = new Set<string>();
	private readonly pendingDirectoryRenames: Array<{ before: string; after: string }> = [];
	private readonly scopePendingFolders = new Set<string>();
	private readonly publishedPeriodChanges = new Set<string>();
	private readonly pendingPeriodChecks = new Map<string, "verify-sources" | "source-readable">();
	private readonly failedPaths = new Map<string, CatalogFailure>();
	private readonly idleResolvers: Array<() => void> = [];
	private readonly pathResolvers = new Map<string, Array<() => void>>();
	private readonly pathGenerations = new Map<string, number>();
	private readonly pathSerialTails = new Map<string, Promise<void>>();
	private queue: string[] = [];
	private coverageDates: string[] = [];
	private coveredDateCount = 0;
	private coveredFileCount = 0;
	private activePath: string | null = null;
	private dailyConfig: DailyNotesConfig | null = null;
	private inventoryScope: string | null = null;
	private inventoryStoreGeneration: string | null = null;
	private feedInventoryVerified = false;
	private feedInventoryVersion = 0;
	private activeDeletion: { sourcePath: string; controller: AbortController } | null = null;
	private publishingCommittedFiles = 0;
	private feedProgressBoundary: string | null = null;
	private publishedCoverage: CatalogCoverage | null = null;
	private scopeController = new AbortController();
	private inventorySignal = this.scopeController.signal;
	private settingsFingerprint = "";
	private checkpointStartedAt = 0;
	private processedSinceCheckpoint = 0;
	private lastCheckpointAt = 0;
	private lastProgressAt = Number.NEGATIVE_INFINITY;
	private fullAuditScheduled = false;
	private opened = false;
	private opening: Promise<void> | null = null;
	private initialization: Promise<void> | null = null;
	private releaseLayoutWait: (() => void) | null = null;
	private stopped = false;
	private paused = false;
	private processing = false;
	private drainCoveragePending = false;
	private reconciling = false;
	private reconcileQueued = false;
	private reconcileAgain = false;
	private closeWhenIdle = false;
	private rebuilding = false;
	private suppressScannedPeriodChanges = true;
	private drainTimer: number | null = null;
	private drainQueued = false;
	private reconcileTimer: number | null = null;
	private auditTimer: number | null = null;
	private readonly yieldTimers = new Map<number, () => void>();

	constructor(
		private readonly app: App,
		private readonly catalogService: MemoCatalogService,
		private readonly parser: DiaryMemoParser,
		private readonly getDailyConfig: () => Promise<DailyNotesConfig>,
		options: CatalogIndexCoordinatorOptions = {},
	) {
		this.enabled = options.enabled ?? CATALOG_SCANNER_ENABLED;
		this.fullAuditIntervalMs = options.fullAuditIntervalMs ?? DEFAULT_FULL_AUDIT_INTERVAL_MS;
		this.sliceBudgetMs = options.sliceBudgetMs ?? DEFAULT_SLICE_BUDGET_MS;
		this.checkpointBatchSize = Math.max(1, options.checkpointBatchSize ?? DEFAULT_CHECKPOINT_BATCH_SIZE);
		this.checkpointIntervalMs = Math.max(1, options.checkpointIntervalMs ?? DEFAULT_CHECKPOINT_INTERVAL_MS);
		this.progressIntervalMs = Math.max(0, options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS);
		this.now = options.now ?? Date.now;
		this.onProgress = options.onProgress ?? null;
		this.onPresentationSource = options.onPresentationSource;
		this.onSourceEvent = options.onSourceEvent;
		this.deferSourceModify = options.deferSourceModify;
		this.onCatalogSettled = options.onCatalogSettled ?? null;
		this.onInventoryReconciled = options.onInventoryReconciled;
		this.onDailyPeriodsChanged = options.onDailyPeriodsChanged ?? null;
		this.preserveMetaKeysOnRebuild = [...new Set(options.preserveMetaKeysOnRebuild ?? [])];
		this.isConfigurationComplete = options.isConfigurationComplete ?? (() => true);
		this.isDailyScopeCurrent = options.isDailyScopeCurrent ?? (() => true);
		this.dailyInventory = options.dailyInventory ?? null;
		this.workQueue = options.workQueue ?? null;
		this.externalYieldControl = options.yieldControl ?? null;
	}

	start(owner: Component): void {
		if (!this.enabled) {
			return;
		}
		owner.registerEvent(this.app.vault.on("modify", (file) => {
			if (isVaultFile(file) && this.deferSourceModify?.(file, confirmed =>
				this.handleFileChanged(file, confirmed ? "confirmed-modify" : "modify"))) return;
			this.handleFileChanged(file);
		}));
		owner.registerEvent(this.app.vault.on("create", (file) => this.handleFileChanged(file, "create")));
		owner.registerEvent(this.app.vault.on("rename", (file, oldPath) => this.handleFileRenamed(file, oldPath)));
		owner.registerEvent(this.app.vault.on("delete", (file) => this.handleFileDeleted(file)));
		owner.registerDomEvent(this.app.workspace.containerEl.doc, "visibilitychange", () => this.handleVisibilityChange());
		owner.register(() => this.stop());
		this.paused = this.app.workspace.containerEl.doc.visibilityState === "hidden";
	}

	initialize(): Promise<void> {
		if (this.initialization !== null) return this.initialization;
		if (!this.enabled || this.isStopped() || this.opened) return Promise.resolve();
		const opening = this.opening = this.catalogService.open().then(() => {
			if (this.isStopped()) this.catalogService.close();
			else this.opened = true;
		});
		this.initialization = this.initializeInventory(opening).finally(() => {
			this.opening = null;
			this.initialization = null;
			this.scheduleDrain();
			this.resolveIdleIfNeeded();
		});
		return this.initialization;
	}

	private async initializeInventory(opening: Promise<void>): Promise<void> {
		await opening;
		if (this.isStopped()) return;
		// 等待宿主清单就绪时不占用 Catalog 和 Monthly 共享的后台队列。
		await this.waitForLayoutReady();
		while (!this.isStopped()) {
			this.reconcileAgain = false;
			await this.reconcileInventory();
			if (!this.reconcileAgain) break;
		}
	}

	private waitForLayoutReady(): Promise<void> {
		if (this.app.workspace.layoutReady) return Promise.resolve();
		return new Promise<void>(resolve => {
			const signal = this.workQueue?.signal;
			const finish = () => {
				if (this.releaseLayoutWait !== finish) return;
				this.releaseLayoutWait = null;
				signal?.removeEventListener("abort", finish);
				resolve();
			};
			this.releaseLayoutWait = finish;
			signal?.addEventListener("abort", finish, { once: true });
			this.app.workspace.onLayoutReady(finish);
		});
	}

	hasInventoryFailure(): boolean {
		return this.failedPaths.has("");
	}

	captureDefaultFeedInventory(): CatalogFeedInventory | null {
		if (!this.canReadDefaultFeed()) return null;
		const coverage = this.isFullFeedCovered() ? "full" : "recent";
		const fromDate = coverage === "recent" ? this.getCoveredFromDate() : null;
		if (coverage === "recent" && fromDate === null) return null;
		const version = this.feedInventoryVersion;
		return {
			coverage,
			fromDate,
			isCurrent: () => {
				if (version !== this.feedInventoryVersion || !this.canReadDefaultFeed()) return false;
				if (fromDate === null) return this.isFullFeedCovered();
				const currentFromDate = this.getCoveredFromDate();
				return currentFromDate !== null && currentFromDate <= fromDate;
			},
			isOutsideRecent: path => {
				const entry = this.inventoryByPath.get(path);
				return fromDate !== null && version === this.feedInventoryVersion && entry !== undefined && entry.logicalDate < fromDate;
			},
		};
	}

	private canReadDefaultFeed(): boolean {
		if (!this.isDailyInventoryConfirmed()) return false;
		const store = this.catalogService.getStore();
		const lifecycle = store.getLifecycle();
		if (!this.feedInventoryVerified || !this.inventoryScope || !this.isInventoryCurrent(this.inventorySignal)
			|| this.reconcileAgain || this.reconcileQueued || this.reconcileTimer !== null
			|| !this.isConfigurationComplete() || this.failedPaths.has("") || this.paused
			|| this.activeDeletion !== null || this.pendingDeletedPaths.size > 0 || this.publishingCommittedFiles > 0
			|| !lifecycle.persistent || !lifecycle.writable || (lifecycle.state !== "ready" && lifecycle.state !== "rebuilding")
			|| this.inventoryStoreGeneration !== store.getRuntimeGeneration()) return false;
		return true;
	}

	canReadDefaultFeedFile(path: string, file: CatalogFileRecord | null, window: CatalogFeedFileWindow): boolean {
		if (!file) {
			const store = this.catalogService.getStore();
			return this.isDailyInventoryConfirmed() && this.isConfigurationComplete() && !this.rebuilding
				&& store.getLifecycle().state === "ready" && store.getRuntimeGeneration() === this.inventoryStoreGeneration
				&& this.matchesDailyPath(path) && !this.pathMayExist(path);
		}
		const entry = this.inventoryByPath.get(path);
		return this.canReadDefaultFeed() && !this.rebuilding
			&& !this.failedPaths.has(path) && entry?.logicalDate === file.logicalDate && !entry.unconfirmed
			&& file.settingsFingerprint === this.settingsFingerprint && file.parserVersion === CATALOG_PARSER_VERSION
			&& this.canReadWhileCheckingDeletions(path, window);
	}

	private canReadWhileCheckingDeletions(path: string, window: CatalogFeedFileWindow): boolean {
		if (this.checkingDeletedPaths.size === 0) return true;
		const boundary = window.olderPageBoundary;
		if (boundary === undefined) return false;
		const target = this.app.vault.getAbstractFileByPath(path);
		for (const [checkedPath, checking] of this.checkingDeletedPaths) {
			const entry = this.inventoryByPath.get(checkedPath);
			// 同日边界、已呈现的置顶路径，或宿主已挪动的文件对象，都不能视作无关删除。
			if (checkedPath === path || checking.file === target || normalizePath(checking.file.path) !== checkedPath
				|| !entry?.unconfirmed || entry.logicalDate >= boundary || window.containsPath(checkedPath)) return false;
		}
		return true;
	}

	private isFullFeedCovered(): boolean {
		return !this.rebuilding && this.coveredFileCount === this.inventoryByPath.size && this.failedPaths.size === 0;
	}

	isDailyInventoryConfirmed(): boolean {
		return this.inventoryRoot !== null && this.dailyConfig !== null && this.isInventoryCurrent(this.inventorySignal)
			&& this.resolveDailyRoot(this.dailyConfig) === this.inventoryRoot;
	}

	invalidateDailyScope(): void {
		this.inventoryRoot = null;
		this.progressWrite?.abort();
		this.dailyInventory?.invalidate();
		// 文件头相同也可能有修改。把未核验路径交给新范围筛选。
		for (const path of this.queue) this.scopePendingPaths.add(path);
		for (const path of this.pendingDeletedPaths) this.scopePendingPaths.add(path);
		if (this.activePath !== null) this.scopePendingPaths.add(this.activePath);
		this.scopeController.abort(new Error("Catalog Daily scope changed."));
		this.scopeController = new AbortController();
		if (this.reconciling) this.reconcileAgain = true;
		this.feedInventoryVerified = false;
		this.feedInventoryVersion++;
		this.feedProgressBoundary = null;
		this.publishedCoverage = null;
		// 新范围完整发现会重建队列，旧范围的定向请求必须结束。
		this.queue = [];
		this.pendingDeletedPaths.clear();
		this.checkingDeletedPaths.clear();
		this.pendingPeriodChecks.clear();
		this.publishedPeriodChanges.clear();
		for (const path of this.pathResolvers.keys()) this.resolvePath(path);
	}

	waitForIdle(): Promise<void> {
		if (this.isIdle()) {
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => this.idleResolvers.push(resolve));
	}

	getScanSnapshot(): CatalogScanSnapshot {
		let failedFileCount = this.failedPaths.size;
		// 核对期间保留待确认条目供恢复使用，但磁盘还未报告故障。
		for (const path of this.checkingDeletedPaths.keys()) if (this.failedPaths.has(path)) failedFileCount--;
		const hasWork = (this.enabled && !this.opened) || this.initialization !== null || this.reconciling || this.reconcileQueued || this.reconcileTimer !== null
			|| this.drainCoveragePending || this.queue.length > 0 || this.activePath !== null
			|| this.pendingDeletedPaths.size > 0 || this.checkingDeletedPaths.size > 0 || this.activeDeletion !== null;
		return {
			state: this.isStopped() ? "idle" : this.hasInventoryFailure() ? "waiting-retry" : this.paused && hasWork ? "paused"
				: hasWork ? "scanning" : failedFileCount > 0 ? "waiting-retry" : "idle",
			failedFileCount,
		};
	}

	async refreshPaths(paths: readonly string[]): Promise<void> {
		if (!this.opened || this.isStopped()) throw new Error("Memo Catalog is not available.");
		if (this.initialization !== null) {
			const scope = this.scopeController.signal;
			await this.initialization;
			if (this.isStopped()) return;
			scope.throwIfAborted();
		}
		if (!this.isDailyInventoryConfirmed() || this.hasInventoryFailure()) {
			await this.reconcileInventory();
			if (!this.isDailyInventoryConfirmed() || this.hasInventoryFailure()) throw new Error("Memo Catalog Daily inventory is not available.");
		}
		const signal = this.inventorySignal;
		signal.throwIfAborted();
		const normalizedPaths = [...new Set(paths.map((path) => normalizePath(path)))];
		const refreshed = normalizedPaths.map((path) => new Promise<void>((resolve) => {
			const resolvers = this.pathResolvers.get(path) ?? [];
			resolvers.push(resolve);
			this.pathResolvers.set(path, resolvers);
		}));
		for (const path of normalizedPaths) {
			if (this.inventoryByPath.get(path)?.unconfirmed) {
				this.scheduleReconcile();
				this.resolvePath(path);
				continue;
			}
			const entry = this.getCurrentInventoryEntry(path);
			if (entry === null) {
				if (this.matchesDailyPath(path) && this.pathMayExist(path)) {
					this.invalidateDailyScope();
					this.scheduleReconcile();
					break;
				}
				this.enqueueDeletedPath(path);
			} else {
				this.upsertInventoryEntry(entry);
				this.setPathCovered(path, false);
				this.enqueuePath(path, true);
			}
		}
		this.scheduleDrain();
		await Promise.all(refreshed);
		if (!this.isStopped()) signal.throwIfAborted();
	}

	// 定向读取只核对文件对象。调用方按磁盘字节复核版本，索引重扫或迟到的文件时间通知不撤销读取。
	async readPresentationSource(path: string, logicalDate: string): Promise<BeaconSource> {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!isVaultFile(file) || this.isStopped()) throw new Error("Daily source is unavailable.");
		const scope = this.scopeController.signal;
		const config = await this.getDailyConfig();
		const date = parseDailyNoteDateFromPath(path, config);
		const root = this.resolveDailyRoot(config);
		if (date === null || formatDatePart(date) !== logicalDate || root === null) throw new Error("Daily source is unavailable.");
		const bytes = new Uint8Array(await this.app.vault.readBinary(file));
		if (hasMonthlyArchiveMarkerInBytes(bytes)) throw new Error("Daily source is a Monthly archive.");
		const parsed = await this.parser.parse({ sourcePath: path, logicalDate, bytes });
		if (this.isStopped() || scope.aborted || this.resolveDailyRoot(config) !== root || !this.isDailyScopeCurrent(buildDailyInventoryScopeKey(config))
			|| file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file) {
			throw new Error("Daily source changed during reading.");
		}
		return { path, logicalDate, ...parsed };
	}

	private notifyPresentationSource(source: BeaconSource, isCurrent: () => boolean): void {
		queueMicrotask(() => {
			if (isCurrent()) this.onPresentationSource?.(source);
		});
	}

	async replaceCommittedFile(input: MarkdownCatalogCommitInput): Promise<void> {
		if (!this.opened || this.isStopped()) throw new Error("Memo Catalog is not available.");
		if (hasKnomoMonthlyArchiveMarker(input.content)) throw new Error("Daily source is a Monthly archive.");
		const needsInitialConfig = this.dailyConfig === null;
		const signal = needsInitialConfig ? this.scopeController.signal : this.inventorySignal;
		signal.throwIfAborted();
		const sourcePath = normalizePath(input.file.path);
		const inventory: CatalogInventoryEntry = {
			sourcePath,
			logicalDate: input.logicalDate,
			mtime: input.file.stat.mtime,
			size: new TextEncoder().encode(input.content).byteLength,
		};
		this.bumpPathGeneration(sourcePath);
		const revision = { file: input.file, generation: this.getPathGeneration(sourcePath), mtime: input.file.stat.mtime, size: input.file.stat.size };
		// 已落盘的记录可以直接发布分区，仍由正式清点确认库范围和覆盖。
		const startupConfig = needsInitialConfig ? await this.getDailyConfig() : null;
		const startupScope = startupConfig === null ? null : buildDailyInventoryScopeKey(startupConfig);
		const settingsFingerprint = startupConfig === null ? this.settingsFingerprint : buildSettingsFingerprint(startupConfig);
		if (startupConfig !== null) {
			const date = parseDailyNoteDateFromPath(sourcePath, startupConfig);
			if (date === null || formatDatePart(date) !== input.logicalDate) throw new Error("Daily scope changed before Catalog publication.");
		}
		const isCurrent = () => !this.isStopped() && !signal.aborted && this.isPathRevisionCurrent(sourcePath, revision)
			&& (startupScope === null ? this.isDailyInventoryConfirmed() && this.isInventoryCurrent(signal) && settingsFingerprint === this.settingsFingerprint
				: this.isDailyScopeCurrent(startupScope));
		this.notifyPresentationSource({ path: sourcePath, logicalDate: input.logicalDate, ...input.parsed }, isCurrent);
		if (this.reconciling || this.reconcileQueued) this.reconcileAgain = true;
		this.inventoryEventVersion++;
		this.notifyDailyPeriodsChanged([inventory.logicalDate.slice(0, 7)], "invalidated");
		this.publishingCommittedFiles++;
		this.feedInventoryVersion++;
		const committed = this.runPathSerial(sourcePath, async () => {
			if (this.isStopped()) throw new Error("Memo Catalog is not available.");
			signal.throwIfAborted();
			const catalogRevision = await this.catalogService.replaceFile({
				inventory,
				sourceRevision: input.parsed.sourceRevision,
				observations: input.parsed.observations,
				blockAnchors: input.parsed.blockAnchors,
				parserVersion: CATALOG_PARSER_VERSION,
				settingsFingerprint,
				auditedAt: this.now(),
			}, {
				sliceBudgetMs: Math.max(1, Math.min(8, this.sliceBudgetMs)), yieldControl: () => this.yieldToEventLoop(),
				signal,
				isCurrent,
			});
			if (this.isStopped()) throw new Error("Memo Catalog is not available.");
			signal.throwIfAborted();
			if (catalogRevision === null) {
				this.requeueCurrentPath(sourcePath);
				throw new Error("Memo Catalog source changed during preparation.");
			}
			if (!isCurrent()) {
				this.requeueCurrentPath(sourcePath);
				this.notifyDailyPeriodsChanged([inventory.logicalDate.slice(0, 7)]);
				return;
			}
			if (this.isDailyInventoryConfirmed()) {
				this.upsertInventoryEntry(inventory);
				this.setPathCovered(sourcePath, true);
				this.failedPaths.delete(sourcePath);
			}
			if (this.canPublishCoverage(signal)) {
				const coverage = this.buildCoverage();
				await this.catalogService.getStore().setCoverage(coverage, signal);
				signal.throwIfAborted();
				await this.notifyProgress(coverage, signal);
			}
			this.notifyDailyPeriodsChanged([inventory.logicalDate.slice(0, 7)]);
		});
		try {
			await committed;
		} catch (error) {
			if (this.isInventoryCurrent(signal)) {
				this.feedInventoryVerified = false;
				this.scheduleFailedPathRetry();
			}
			throw error;
		} finally {
			this.publishingCommittedFiles--;
		}
	}

	async rebuildLocalCatalog(): Promise<void> {
		if (!this.opened || this.isStopped()) throw new Error("Memo Catalog is not available.");
		await this.waitForIdle();
		if (this.isStopped()) throw new Error("Memo Catalog is not available.");
		this.rebuilding = true;
		this.feedInventoryVerified = false;
		this.feedInventoryVersion++;
		let inventoryChecked = false;
		try {
			const signal = this.scopeController.signal;
			const config = await this.getDailyConfig();
			const scope = buildDailyInventoryScopeKey(config);
			const eventVersion = this.inventoryEventVersion;
			const { root, entries } = await this.collectConfirmedInventory(config, this.createCooperativeRuntime(signal),
				await this.catalogService.listFileHeaders());
			inventoryChecked = true;
			if (entries.some(entry => entry.unconfirmed)) throw new Error("Daily inventory contains unconfirmed paths.");
			const isCurrent = () => !signal.aborted && !this.isStopped() && this.isDailyScopeCurrent(scope)
				&& this.resolveDailyRoot(config) === root && !this.reconcileAgain && eventVersion === this.inventoryEventVersion;
			if (!isCurrent()) throw new Error("Daily inventory changed before Catalog rebuild.");
			await this.catalogService.getStore().clear(this.preserveMetaKeysOnRebuild, signal, isCurrent);
			if (this.isStopped()) return;
			this.inventoryByPath.clear();
			this.coveredPaths.clear();
			this.pendingDeletedPaths.clear();
			this.checkingDeletedPaths.clear();
			this.failedPaths.clear();
			this.queue = [];
			this.fullAuditScheduled = false;
			await this.reconcileInventory();
			if (this.isStopped()) return;
			await this.waitForIdle();
		} catch (error) {
			if (!this.isStopped()) {
				if (!inventoryChecked) this.invalidateDailyScope();
				this.scheduleReconcile();
			}
			throw error;
		} finally {
			if (this.rebuilding) {
				this.rebuilding = false;
				if (this.canPublishCoverage(this.inventorySignal)) {
					const coverage = this.buildCoverage();
					const signal = this.inventorySignal;
					await this.catalogService.getStore().setCoverage(coverage, signal).catch(() => undefined);
					await this.notifyProgress(coverage, signal);
				}
			}
		}
	}

	async refreshDailyInventory(): Promise<void> {
		await (this.initialization ?? this.reconcileInventory());
		if (!this.isDailyInventoryConfirmed()) throw new Error("Confirmed Daily inventory is unavailable.");
	}

	async refreshLocalCatalog(): Promise<CatalogRefreshResult> {
		const initializing = this.initialization;
		if (!this.opened && this.opening !== null) await this.opening;
		if (!this.opened || this.isStopped()) throw new Error("Memo Catalog is not available.");
		const before = await this.catalogService.listFileHeaders();
		if (this.isStopped()) throw new Error("Memo Catalog is not available.");
		await (initializing ?? this.reconcileInventory());
		await this.waitForIdle();
		if (this.isStopped()) throw new Error("Memo Catalog is not available.");
		const after = await this.catalogService.listFileHeaders();
		return buildRefreshResult(before, after, [...this.failedPaths.values()]);
	}

	private handleFileChanged(file: unknown, event: "create" | "modify" | "confirmed-modify" = "modify"): void {
		if (this.isStopped()) return;
		if (file instanceof TFolder && event === "create") {
			if (this.app.workspace.layoutReady) this.handleDirectoryChange(null, file);
			return;
		}
		if (!isVaultFile(file) || !hasMarkdownExtension(file)) {
			return;
		}
		if (event !== "confirmed-modify") this.onSourceEvent?.(file.path, "change");
		// 布局前 Obsidian 会回放已有文件的 create。真实的删除和改名另行记录。
		if (event === "create" && !this.app.workspace.layoutReady) return;
		if (this.deferEventBeforeInventory(file)) return;
		const entry = this.toInventoryEntry(file);
		if (entry === null) return;
		this.inventoryEventVersion++;
		if (event !== "confirmed-modify") this.notifyDailyPeriodsChanged([entry.logicalDate.slice(0, 7)], "invalidated");
		if (this.reconciling || this.reconcileQueued) this.reconcileAgain = true;
		this.pendingDeletedPaths.delete(entry.sourcePath);
		this.upsertInventoryEntry(entry);
		this.setPathCovered(entry.sourcePath, false);
		this.enqueuePath(entry.sourcePath);
		this.scheduleDrain();
	}

	private handleFileRenamed(file: unknown, oldPath: string): void {
		if (this.isStopped() || !(isVaultFile(file) || file instanceof TFolder)) return;
		this.onSourceEvent?.(oldPath, "rename", file.path, target => findMovedDailyFile(file, target));
		if (file instanceof TFolder) {
			this.handleDirectoryChange(oldPath, file);
			return;
		}
		if (this.deferEventBeforeInventory(file, oldPath)) return;
		const normalizedOldPath = normalizePath(oldPath);
		const oldEntry = this.inventoryByPath.get(normalizedOldPath);
		this.inventoryEventVersion++;
		this.archiveFiles.delete(normalizedOldPath);
		const oldPathWasDaily = this.inventoryByPath.has(normalizedOldPath) || this.matchesDailyPath(normalizedOldPath);
		if (oldPathWasDaily) {
			if (this.reconciling || this.reconcileQueued) this.reconcileAgain = true;
			this.enqueueDeletedPath(normalizedOldPath);
		}
		if (!hasMarkdownExtension(file)) {
			if (oldEntry !== undefined) this.notifyDailyPeriodsChanged([oldEntry.logicalDate.slice(0, 7)]);
			this.scheduleDrain();
			return;
		}
		const entry = this.toInventoryEntry(file);
		if (entry !== null && (this.reconciling || this.reconcileQueued)) {
			this.reconcileAgain = true;
		}
		if (entry !== null) {
			this.pendingDeletedPaths.delete(entry.sourcePath);
			this.upsertInventoryEntry(entry);
			this.setPathCovered(entry.sourcePath, false);
			this.enqueuePath(entry.sourcePath);
		}
		this.notifyDailyPeriodsChanged([...new Set([oldEntry, entry].flatMap(value => value ? [value.logicalDate.slice(0, 7)] : []))]);
		this.scheduleDrain();
	}

	private handleFileDeleted(file: unknown): void {
		if (this.isStopped() || !(isVaultFile(file) || file instanceof TFolder)) return;
		this.onSourceEvent?.(file.path, "delete");
		if (file instanceof TFolder) {
			this.handleDirectoryChange(file.path, null);
			return;
		}
		const sourcePath = normalizePath(file.path);
		const previous = this.inventoryByPath.get(sourcePath);
		if (previous !== undefined && this.isDailyInventoryConfirmed() && !this.pathMayExist(sourcePath)) {
			if (!this.checkingDeletedPaths.has(sourcePath)) void this.confirmDeletedDailyPath(previous, file);
			return;
		}
		if (this.deferEventBeforeInventory(file)) return;
		if (!this.inventoryByPath.has(sourcePath) && !this.matchesDailyPath(sourcePath)) return;
		if (this.reconciling || this.reconcileQueued) this.reconcileAgain = true;
		if (this.pathMayExist(sourcePath)) {
			const current = this.getCurrentInventoryEntry(sourcePath);
			if (current !== null) this.handleFileChanged(this.app.vault.getAbstractFileByPath(sourcePath));
			else { this.invalidateDailyScope(); this.scheduleReconcile(); }
			return;
		}
		this.inventoryEventVersion++;
		this.archiveFiles.delete(sourcePath);
		this.enqueueDeletedPath(sourcePath);
		this.scheduleDrain();
	}

	private async confirmDeletedDailyPath(previous: CatalogInventoryEntry, file: TFile): Promise<void> {
		const { sourcePath, logicalDate } = previous;
		const signal = this.inventorySignal;
		const period = logicalDate.slice(0, 7);
		this.inventoryEventVersion++;
		if (this.reconciling || this.reconcileQueued) this.reconcileAgain = true;
		this.bumpPathGeneration(sourcePath);
		const checking = { generation: this.getPathGeneration(sourcePath), file };
		this.checkingDeletedPaths.set(sourcePath, checking);
		this.archiveFiles.delete(sourcePath);
		const queueIndex = this.queue.indexOf(sourcePath);
		if (queueIndex !== -1) this.queue.splice(queueIndex, 1);
		// 清单先保留这一天，等待磁盘检查期间 Monthly 也不能写入缺少这一天的归档。
		this.upsertInventoryEntry({ ...previous, unconfirmed: true });
		this.setPathCovered(sourcePath, false);
		this.failedPaths.set(sourcePath, { sourcePath, message: "Obsidian Daily path is unconfirmed." });
		this.resolvePath(sourcePath);
		this.notifyDailyPeriodsChanged([period], "invalidated");

		let exists: boolean | undefined;
		let failure: string | undefined;
		try {
			exists = await this.confirmPathExists(sourcePath);
		} catch (error) {
			failure = getErrorMessage(error);
		}
		if (this.checkingDeletedPaths.get(sourcePath) === checking) {
			const current = this.isInventoryCurrent(signal) && this.isDailyInventoryConfirmed();
			if (current && exists === false && !this.pathMayExist(sourcePath)) {
				// 保留待确认条目，直到串行清理完成最后的磁盘核对。
				this.pendingDeletedPaths.add(sourcePath);
				this.scheduleDrain();
			} else {
				this.checkingDeletedPaths.delete(sourcePath);
				if (current && this.getCurrentInventoryEntry(sourcePath) !== null) {
					this.handleFileChanged(this.app.vault.getAbstractFileByPath(sourcePath));
				} else if (current && failure !== undefined) {
					this.failedPaths.set(sourcePath, { sourcePath, message: failure });
				}
			}
		}
		this.resolveIdleIfNeeded();
	}

	private handleDirectoryChange(oldPath: string | null, folder: TFolder | null): void {
		const path = oldPath === null ? null : normalizeDailyFolder(oldPath);
		const destination = folder === null ? null : normalizeDailyFolder(folder.path);
		const root = this.dailyConfig === null ? "" : normalizeDailyFolder(this.dailyConfig.folder);
		const relevant = (candidate: string) => root === "" || isInFolder(candidate, root) || isInFolder(root, candidate);
		const related = [path, destination].filter((candidate): candidate is string => candidate !== null && relevant(candidate));
		if (related.length === 0) return;
		this.inventoryEventVersion++;
		if (this.isDailyInventoryConfirmed() && !this.reconciling && !this.reconcileQueued
			&& !related.some(candidate => isInFolder(root, candidate))
			&& this.applyDirectoryChange(path, folder, root)) return;
		if (path !== null && destination !== null) this.pendingDirectoryRenames.push({ before: path, after: destination });
		for (const candidate of related) this.scopePendingFolders.add(candidate);
		this.invalidateDailyScope();
		this.scheduleReconcile();
	}

	private applyDirectoryChange(oldPath: string | null, folder: TFolder | null, root: string): boolean {
		// 两个前缀一次发布。路径查询与子树有冲突时交给完整清点，保留旧分区。
		if (oldPath !== null && this.pathMayExist(oldPath)) return false;
		const next = new Map<string, CatalogInventoryEntry>();
		if (folder !== null && isInFolder(folder.path, root)) {
			if (this.app.vault.getAbstractFileByPath(folder.path) !== folder) return false;
			const pending = [...folder.children];
			while (pending.length > 0) {
				const child = pending.pop();
				if (child instanceof TFolder) pending.push(...child.children);
				else if (isVaultFile(child) && hasMarkdownExtension(child)) {
					const entry = this.toInventoryEntry(child);
					if (entry === null) continue;
					if (!isInFolder(entry.sourcePath, folder.path) || this.app.vault.getAbstractFileByPath(entry.sourcePath) !== child) return false;
					next.set(entry.sourcePath, entry);
				}
			}
		}
		const removed = oldPath === null ? [] : [...this.inventoryByPath.values()].filter(entry => isInFolder(entry.sourcePath, oldPath));
		for (const entry of removed) {
			if (entry.unconfirmed || this.pathMayExist(entry.sourcePath)) return false;
			if (folder !== null && oldPath !== null) {
				const candidate = folder.path + entry.sourcePath.slice(oldPath.length);
				if (this.matchesDailyPath(candidate) && !next.has(candidate)) return false;
			}
		}
		const periods = new Set<string>();
		if (oldPath !== null) for (const path of this.archiveFiles.keys()) {
			if (isInFolder(path, oldPath)) this.archiveFiles.delete(path);
		}
		for (const entry of removed) {
			this.enqueueDeletedPath(entry.sourcePath);
			periods.add(entry.logicalDate.slice(0, 7));
		}
		for (const [path, entry] of next) {
			this.pendingDeletedPaths.delete(path);
			this.upsertInventoryEntry(entry);
			this.setPathCovered(path, false);
			this.enqueuePath(path);
			periods.add(entry.logicalDate.slice(0, 7));
		}
		this.notifyDailyPeriodsChanged([...periods]);
		this.scheduleDrain();
		return true;
	}

	private pathMayExist(path: string): boolean {
		if (this.app.vault.getAbstractFileByPath(path) !== null) return true;
		const separator = path.lastIndexOf("/");
		const parent = separator < 0 ? this.app.vault.getRoot() : this.app.vault.getAbstractFileByPath(path.slice(0, separator));
		return parent instanceof TFolder && parent.children.some(child => child.path === path);
	}

	private async confirmPathExists(path: string): Promise<boolean> {
		return this.pathMayExist(path) || await this.app.vault.adapter.exists(path);
	}

	private deferEventBeforeInventory(file: TFile | TFolder, oldPath?: string): boolean {
		if (this.isDailyInventoryConfirmed() && !this.inventoryByPath.get(normalizePath(file.path))?.unconfirmed
			&& (oldPath === undefined || !this.inventoryByPath.get(normalizePath(oldPath))?.unconfirmed)) return false;
		// 首次清点和范围切换都保留真实变动，同文件头也要重新核验正文。
		if (file instanceof TFolder) {
			this.scopePendingFolders.add(normalizePath(file.path));
			if (oldPath !== undefined) this.scopePendingFolders.add(normalizePath(oldPath));
		} else {
			const path = normalizePath(file.path);
			if (hasMarkdownExtension(file)) this.scopePendingPaths.add(path);
			if (this.checkingDeletedPaths.has(path)) this.bumpPathGeneration(path);
			if (oldPath?.toLowerCase().endsWith(".md")) {
				const previousPath = normalizePath(oldPath);
				this.scopePendingPaths.add(previousPath);
				if (this.checkingDeletedPaths.has(previousPath)) this.bumpPathGeneration(previousPath);
			}
		}
		if (this.reconciling || this.reconcileQueued) this.reconcileAgain = true;
		else this.scheduleReconcile();
		return true;
	}

	private handleVisibilityChange(): void {
		const returning = this.paused;
		this.paused = this.app.workspace.containerEl.doc.visibilityState === "hidden";
		if (this.paused) {
			if (this.hasCheckpointWork()) void this.saveProgress(true).catch(() => undefined);
		} else {
			if (returning) this.catalogService.getStore().beginForegroundRecovery?.();
			this.scheduleReconcile(0);
			this.scheduleDrain();
		}
	}

	private scheduleReconcile(delay = 0): void {
		if (!this.enabled || this.isStopped() || !this.opened) return;
		if (this.initialization !== null) {
			if (this.reconciling) this.reconcileAgain = true;
			return;
		}
		const win = this.app.workspace.containerEl.win;
		if (this.reconcileTimer !== null) {
			win.clearTimeout(this.reconcileTimer);
		}
		this.reconcileTimer = win.setTimeout(() => {
			this.reconcileTimer = null;
			void this.reconcileInventory().catch(() => undefined);
		}, delay);
	}

	private async reconcileInventory(): Promise<void> {
		if (!this.opened || this.isStopped() || !this.app.workspace.layoutReady) {
			return;
		}
		if (this.processing || this.reconciling || this.reconcileQueued) {
			this.reconcileAgain = true;
			return;
		}
		this.reconcileQueued = true;
		try {
			await this.runLowPriorityTask(() => this.reconcileInventoryNow());
		} catch (error) {
			if (!this.isStopped()) throw error;
		} finally {
			this.reconcileQueued = false;
			this.notifyRecentFeedBoundary(this.inventorySignal);
			this.closeStoreWhenSafe();
			this.resolveIdleIfNeeded();
		}
	}

	private async reconcileInventoryNow(): Promise<void> {
		if (!this.opened || this.isStopped()) return;
		const signal = this.scopeController.signal;
		this.reconcileQueued = false;
		this.reconciling = true;
		this.feedInventoryVerified = false;
		this.feedInventoryVersion++;
		this.feedProgressBoundary = null;
		this.publishedCoverage = null;
		let inventoryPublished = false;
		try {
			const dailyConfig = await this.getDailyConfig();
			if (signal.aborted || this.isStopped()) return;
			const dailyScope = buildDailyInventoryScopeKey(dailyConfig);
			const runtime = this.createCooperativeRuntime(signal);
			const store = this.catalogService.getStore();
			const storeGeneration = store.getRuntimeGeneration();
			const storedFiles = await store.listFileHeaders();
			if (signal.aborted || this.isStopped()) return;
			const { entries: candidates, root } = await this.collectConfirmedInventory(dailyConfig, runtime, storedFiles);
			const inventory = candidates.filter(entry => entry.unconfirmed || !this.isConfirmedArchive(entry.sourcePath)
				|| this.scopePendingPaths.has(entry.sourcePath) || isInAnyFolder(entry.sourcePath, this.scopePendingFolders));
			if (signal.aborted || this.isStopped()) return;
			const yieldController = new CooperativeYieldController(runtime);
			const nextInventoryByPath = new Map<string, CatalogInventoryEntry>();
			for (const entry of inventory) {
				nextInventoryByPath.set(entry.sourcePath, entry);
				if (yieldController.shouldYield()) {
					await yieldController.yieldNow();
					if (signal.aborted || this.isStopped()) return;
				}
			}
			const canPublish = () => !signal.aborted && !this.isStopped() && !this.reconcileAgain
				&& this.isDailyScopeCurrent(dailyScope) && this.resolveDailyRoot(dailyConfig) === root;
			if (!canPublish()) return;
			const changedPeriods = new Set<string>();
			for (const [path, previous] of this.inventoryByPath) {
				if (!nextInventoryByPath.has(path)) changedPeriods.add(previous.logicalDate.slice(0, 7));
				if (yieldController.shouldYield()) await yieldController.yieldNow();
			}
			for (const entry of inventory) {
				const previous = this.inventoryByPath.get(entry.sourcePath);
				if (!previous || previous.logicalDate !== entry.logicalDate || previous.mtime !== entry.mtime || previous.size !== entry.size
					|| previous.unconfirmed !== entry.unconfirmed || isInAnyFolder(entry.sourcePath, this.scopePendingFolders)) changedPeriods.add(entry.logicalDate.slice(0, 7));
				if (yieldController.shouldYield()) await yieldController.yieldNow();
			}
			if (this.dailyInventory !== null && !await this.dailyInventory.replaceCooperatively(inventory, dailyScope, runtime, signal, canPublish)) return;
			if (!canPublish()) return;
			const hadInventory = this.inventoryScope !== null;
			this.inventoryRoot = root;
			this.inventoryByPath = nextInventoryByPath;
			this.pendingDirectoryRenames.length = 0;
			this.dailyConfig = dailyConfig;
			this.inventoryScope = dailyScope;
			this.settingsFingerprint = buildSettingsFingerprint(dailyConfig);
			this.inventorySignal = signal;
			this.inventoryEventVersion++;
			inventoryPublished = true;
			this.failedPaths.delete("");
			for (const entry of inventory) if (entry.unconfirmed) {
				this.failedPaths.set(entry.sourcePath, { sourcePath: entry.sourcePath, message: "Obsidian Daily path is unconfirmed." });
			}
			this.onInventoryReconciled?.(dailyScope);
			const publishedPeriods = hadInventory ? new Set(changedPeriods) : new Set<string>();
			for (const period of publishedPeriods) this.publishedPeriodChanges.add(period);
			if (hadInventory) this.notifyDailyPeriodsChanged([...publishedPeriods]);
			changedPeriods.clear();

			const previousCoverage = await store.getCoverage();
			if (signal.aborted || this.isStopped()) return;
			if (storeGeneration !== store.getRuntimeGeneration()) {
				this.reconcileAgain = true;
				return;
			}
			this.suppressScannedPeriodChanges = storedFiles.length === 0 && previousCoverage.kind !== "complete";
			if (storedFiles.length === 0 && inventory.length > 0) this.rebuilding = true;
			const storedByPath = new Map<string, CatalogFileHeader>();
			for (const file of storedFiles) {
				storedByPath.set(file.sourcePath, file);
				if (yieldController.shouldYield()) await yieldController.yieldNow();
			}
			try {
				for (const storedFile of storedFiles) {
					if (!canPublish()) return;
					if (!this.inventoryByPath.has(storedFile.sourcePath)
						&& !this.pendingDeletedPaths.has(storedFile.sourcePath)
						&& await this.deleteCatalogPathIfAbsent(storedFile.sourcePath, signal, storeGeneration)) {
						changedPeriods.add(storedFile.logicalDate.slice(0, 7));
						storedByPath.delete(storedFile.sourcePath);
					}
					if (yieldController.shouldYield()) await yieldController.yieldNow();
				}
				for (const deletedPath of [...this.pendingDeletedPaths]) {
					if (signal.aborted || this.isStopped()) return;
					if (this.checkingDeletedPaths.has(deletedPath)) continue;
					if (!this.pendingDeletedPaths.delete(deletedPath)) continue;
					const stored = storedByPath.get(deletedPath);
					if (await this.deleteCatalogPathIfAbsent(deletedPath, signal, storeGeneration)) {
						if (stored !== undefined) changedPeriods.add(stored.logicalDate.slice(0, 7));
						storedByPath.delete(deletedPath);
					}
					if (yieldController.shouldYield()) await yieldController.yieldNow();
				}
			} finally {
				// 后续分区删除失败时，已提交的月份仍需要更新。
				if (!this.suppressScannedPeriodChanges && this.isInventoryCurrent(signal)) {
					this.notifyDailyPeriodsChanged([...changedPeriods].filter(period => !publishedPeriods.has(period)));
				}
			}

			const checkpoint = await store.getMeta<CatalogCheckpoint>(CATALOG_CHECKPOINT_META_KEY);
			if (signal.aborted || this.isStopped()) return;
			const checkpointCompatible = checkpoint !== null
				&& checkpoint.settingsFingerprint === this.settingsFingerprint
				&& checkpoint.parserVersion === CATALOG_PARSER_VERSION;
			const lastFullAuditAt = await store.getMeta<number>(CATALOG_LAST_FULL_AUDIT_META_KEY);
			if (signal.aborted || this.isStopped()) return;
			const resumingFullAudit = checkpointCompatible && checkpoint.fullAudit;
			const fullAuditDue = lastFullAuditAt === null
				|| this.now() - lastFullAuditAt >= this.fullAuditIntervalMs;
			const startingFullAudit = !resumingFullAudit && fullAuditDue;
			this.scheduleAuditWake(lastFullAuditAt, resumingFullAudit || startingFullAudit);
			const pending = new Set<string>();
			this.coveredPaths.clear();
			for (const entry of inventory) {
				const stored = storedByPath.get(entry.sourcePath);
				if (!this.scopePendingPaths.has(entry.sourcePath) && !isInAnyFolder(entry.sourcePath, this.scopePendingFolders)
					&& !this.failedPaths.has(entry.sourcePath)
					&& isCurrentFileRecord(stored, entry, this.settingsFingerprint)) {
					this.coveredPaths.add(entry.sourcePath);
				} else {
					pending.add(entry.sourcePath);
				}
				if (yieldController.shouldYield()) await yieldController.yieldNow();
			}
			if (checkpointCompatible) {
				for (const path of checkpoint.pendingPaths) {
					if (this.inventoryByPath.has(path)) {
						pending.add(path);
					}
					if (yieldController.shouldYield()) await yieldController.yieldNow();
				}
			}
			if (startingFullAudit) {
				for (const entry of inventory) {
					pending.add(entry.sourcePath);
					if (yieldController.shouldYield()) await yieldController.yieldNow();
				}
			}
			for (const path of pending) {
				this.coveredPaths.delete(path);
				if (yieldController.shouldYield()) await yieldController.yieldNow();
			}
			await this.rebuildCoverageCounters(runtime);

			const queue = await sortPathsNewestFirst([...pending].filter(path => !this.inventoryByPath.get(path)?.unconfirmed), this.inventoryByPath, runtime);
			if (signal.aborted || this.isStopped()) return;
			if (!canPublish()) return;
			if (storeGeneration !== store.getRuntimeGeneration()) {
				this.reconcileAgain = true;
				return;
			}
			// 清单核验让行期间到达的修改也必须保留。
			for (const path of this.queue) {
				if (!this.inventoryByPath.has(path)) continue;
				if (!pending.has(path)) queue.push(path);
				this.setPathCovered(path, false);
			}
			this.queue = queue;
			this.scopePendingPaths.clear();
			this.scopePendingFolders.clear();
			this.inventoryStoreGeneration = storeGeneration;
			this.fullAuditScheduled = resumingFullAudit || startingFullAudit;
			this.checkpointStartedAt = checkpointCompatible ? checkpoint.startedAt : this.now();
			this.processedSinceCheckpoint = 0;
			this.lastCheckpointAt = this.now();
			// 保留当前范围内仍待重试的失败，成功读取后才能确认恢复。
			for (const path of this.failedPaths.keys()) {
				if (!this.inventoryByPath.has(path)) this.failedPaths.delete(path);
			}
			if (this.reconcileAgain) return;
			this.feedInventoryVerified = true;
			await this.saveProgress(true, true, signal);
			if (signal.aborted || this.isStopped() || this.reconcileAgain) return;
			if (this.queue.length === 0) {
				await this.finishScan(signal);
			}
		} catch (error) {
			if (signal.aborted || this.isStopped()) return;
			this.feedInventoryVerified = false;
			if (error instanceof CatalogConnectionClosedError) {
				this.reconcileAgain = true;
				return;
			}
			if (!inventoryPublished || !this.isDailyInventoryConfirmed()) {
				this.dailyInventory?.invalidate();
				this.inventoryRoot = null;
				for (const path of this.queue) this.scopePendingPaths.add(path);
				for (const path of this.pendingDeletedPaths) this.scopePendingPaths.add(path);
				this.queue = [];
				this.pendingDeletedPaths.clear();
				this.checkingDeletedPaths.clear();
			}
			this.rebuilding = false;
			this.scheduleFailedPathRetry();
			const failure = {
				sourcePath: "",
				message: getErrorMessage(error),
			};
			this.failedPaths.set("", failure);
			const store = this.catalogService.getStore();
			const coverage = this.buildCoverage();
			try {
				await store.setMeta<CatalogFailure[]>(CATALOG_FAILED_PATHS_META_KEY, [failure], signal);
				await store.setCoverage(coverage, signal).catch(() => undefined);
			} finally {
				this.notifyInventoryFailure(coverage, signal);
			}
		} finally {
			this.reconciling = false;
			this.scheduleDrain();
			this.closeStoreWhenSafe();
			if (this.reconcileAgain && this.initialization === null) {
				this.reconcileAgain = false;
				this.scheduleReconcile(0);
			}
			this.resolveIdleIfNeeded();
		}
	}

	private scheduleDrain(): void {
		if (this.isStopped() || this.initialization !== null || this.inventoryScope === null || this.inventorySignal.aborted
			|| !this.isDailyInventoryConfirmed() || this.paused || this.processing || this.reconciling || this.drainQueued || this.drainTimer !== null
			|| (this.queue.length === 0 && this.pendingDeletedPaths.size === 0)) {
			return;
		}
		this.drainTimer = this.app.workspace.containerEl.win.setTimeout(() => {
			this.drainTimer = null;
			this.drainQueued = true;
			void this.runLowPriorityTask(() => this.drainSlice()).catch(() => undefined).finally(() => {
				this.drainQueued = false;
				this.scheduleDrain();
				this.resolveIdleIfNeeded();
			});
		}, 0);
	}

	private async drainSlice(): Promise<void> {
		const signal = this.inventorySignal;
		if (!this.isDailyInventoryConfirmed() || signal.aborted || this.processing || this.reconciling || this.paused || this.isStopped()) {
			return;
		}
		this.processing = true;
		this.drainCoveragePending = true;
		const sliceStartedAt = monotonicNow();
		try {
			do {
				const deletedPath = this.pendingDeletedPaths.values().next().value;
				if (deletedPath !== undefined) {
					this.pendingDeletedPaths.delete(deletedPath);
					await this.deleteCatalogPathIfAbsent(deletedPath, signal, this.inventoryStoreGeneration);
					if (signal.aborted || this.isStopped()) return;
					if (!this.inventoryByPath.get(deletedPath)?.unconfirmed) this.failedPaths.delete(deletedPath);
					if (!this.queue.includes(deletedPath)) this.resolvePath(deletedPath);
					this.processedSinceCheckpoint += 1;
					if (this.shouldSaveProgress()) await this.saveProgress();
					this.notifyRecentFeedBoundary(signal);
					continue;
				}
				const sourcePath = this.queue.shift();
				if (sourcePath === undefined) {
					break;
				}
				this.activePath = sourcePath;
				await this.processPath(sourcePath, signal);
				if (signal.aborted || this.isStopped()) return;
				this.activePath = null;
				if (!this.queue.includes(sourcePath) && !this.pendingDeletedPaths.has(sourcePath)) {
					this.resolvePath(sourcePath);
				}
				if (this.isStopped()) break;
				this.processedSinceCheckpoint += 1;
				if (this.shouldSaveProgress()) await this.saveProgress();
				this.notifyRecentFeedBoundary(signal);
			} while (!this.paused
				&& (this.queue.length > 0 || this.pendingDeletedPaths.size > 0)
				&& monotonicNow() - sliceStartedAt < this.sliceBudgetMs);
			if (!this.isStopped()) await this.saveProgress(this.paused);
			if (!this.isStopped() && this.feedInventoryVerified && this.queue.length === 0 && this.pendingDeletedPaths.size === 0) {
				await this.finishScan(signal);
			}
		} finally {
			this.activePath = null;
			this.drainCoveragePending = false;
			this.processing = false;
			if (this.paused || (this.queue.length === 0 && this.pendingDeletedPaths.size === 0)) {
				this.flushDailyPeriodChecks(signal);
			}
			this.closeStoreWhenSafe();
			if (this.reconcileAgain && !this.isStopped()) {
				this.reconcileAgain = false;
				this.scheduleReconcile(0);
			} else if (!this.closeWhenIdle) {
				this.scheduleDrain();
			}
			this.resolveIdleIfNeeded();
		}
	}

	private async processPath(sourcePath: string, signal: AbortSignal): Promise<void> {
		if (signal.aborted || this.isStopped()) return;
		const inventory = this.inventoryByPath.get(sourcePath);
		if (inventory?.unconfirmed) return;
		const abstractFile = this.app.vault.getAbstractFileByPath(sourcePath);
		if (inventory === undefined || !isVaultFile(abstractFile) || !hasMarkdownExtension(abstractFile)
			|| normalizePath(abstractFile.path) !== sourcePath) {
			// 缺少删除事件时，让重新取样判定旧分区归属。
			this.feedInventoryVerified = false;
			this.reconcileAgain = true;
			return;
		}
		const revision: CatalogPathRevision = {
			file: abstractFile,
			generation: this.getPathGeneration(sourcePath),
			mtime: abstractFile.stat.mtime,
			size: abstractFile.stat.size,
		};
		const settingsFingerprint = this.settingsFingerprint;
		try {
			const raw = await this.app.vault.readBinary(abstractFile);
			if (signal.aborted || this.isStopped()) return;
			if (!this.isDailyInventoryConfirmed()) {
				this.invalidateDailyScope();
				this.reconcileAgain = true;
				return;
			}
			if (!this.isPathRevisionCurrent(sourcePath, revision)) {
				this.requeueCurrentPath(sourcePath);
				return;
			}
			if (raw.byteLength !== revision.size) {
				throw new Error(`Daily source size mismatch: expected ${revision.size} bytes, read ${raw.byteLength}.`);
			}
			const bytes = new Uint8Array(raw);
			if (hasMonthlyArchiveMarkerInBytes(bytes)) {
				const wasArchive = this.archiveFiles.has(sourcePath);
				this.archiveFiles.set(sourcePath, revision);
				this.failedPaths.delete(sourcePath);
				this.removeInventoryEntry(sourcePath);
				this.pendingDeletedPaths.add(sourcePath);
				if (!wasArchive) this.notifyDailyPeriodsChanged([inventory.logicalDate.slice(0, 7)]);
				return;
			}
			const wasArchive = this.archiveFiles.delete(sourcePath);
			if (wasArchive) this.notifyDailyPeriodsChanged([inventory.logicalDate.slice(0, 7)]);
			const parsed = await this.parser.parse({
				sourcePath,
				logicalDate: inventory.logicalDate,
				bytes,
			}, {
				sliceBudgetMs: Math.max(1, Math.min(8, this.sliceBudgetMs)),
				yieldControl: () => this.yieldToEventLoop(),
			});
			if (signal.aborted || this.isStopped()) return;
			const isCurrent = () => this.isDailyInventoryConfirmed() && this.isInventoryCurrent(signal) && settingsFingerprint === this.settingsFingerprint
				&& this.isPathRevisionCurrent(sourcePath, revision);
			this.notifyPresentationSource({ path: sourcePath, logicalDate: inventory.logicalDate, ...parsed }, isCurrent);
			await this.runPathSerial(sourcePath, async () => {
				if (signal.aborted || this.isStopped()) return;
				if (!this.isPathRevisionCurrent(sourcePath, revision)) {
					this.requeueCurrentPath(sourcePath);
					return;
				}
				const stored = await this.catalogService.getStore().getFile(sourcePath);
				if (signal.aborted || this.isStopped()) return;
				if (!this.isPathRevisionCurrent(sourcePath, revision)) {
					this.requeueCurrentPath(sourcePath);
					return;
				}
				const needsReplacement = stored?.sourceRevision !== parsed.sourceRevision
					|| stored.parserVersion !== CATALOG_PARSER_VERSION
					|| stored.settingsFingerprint !== this.settingsFingerprint
					|| stored.mtime !== revision.mtime
					|| stored.size !== revision.size;
				if (needsReplacement) {
					if (this.isStopped()) return;
					if (!this.isPathRevisionCurrent(sourcePath, revision)) {
						this.requeueCurrentPath(sourcePath);
						return;
					}
					if (this.isStopped()) return;
					const catalogRevision = await this.catalogService.replaceFile({
						inventory: {
							...inventory,
							mtime: revision.mtime,
							size: revision.size,
						},
						sourceRevision: parsed.sourceRevision,
						observations: parsed.observations,
						blockAnchors: parsed.blockAnchors,
						parserVersion: CATALOG_PARSER_VERSION,
						settingsFingerprint,
						auditedAt: this.now(),
					}, {
						sliceBudgetMs: Math.max(1, Math.min(8, this.sliceBudgetMs)), yieldControl: () => this.yieldToEventLoop(),
						signal,
						isCurrent,
					});
					if (signal.aborted || this.isStopped()) return;
					if (catalogRevision === null) {
						this.requeueCurrentPath(sourcePath);
						return;
					}
				}
				if (!this.suppressScannedPeriodChanges && (needsReplacement || this.failedPaths.has(sourcePath))) {
					const period = inventory.logicalDate.slice(0, 7);
					if (stored === null) {
						// 同批缺失分区只提示一次，Monthly 仍从实际 Daily 核验。
						this.pendingPeriodChecks.set(period, "verify-sources");
					} else if (stored.sourceRevision !== parsed.sourceRevision || stored.logicalDate !== inventory.logicalDate) {
						this.notifyDailyPeriodsChanged([period]);
					} else if (!this.pendingPeriodChecks.has(period)) {
						// 读取恢复或仅更新文件头时，只唤醒等待源可读的 Monthly。
						this.pendingPeriodChecks.set(period, "source-readable");
					}
				}
				// 分区提交期间可能收到同路径的新版本，已提交旧分区也不能计入覆盖。
				if (!this.isPathRevisionCurrent(sourcePath, revision)) {
					this.requeueCurrentPath(sourcePath);
					return;
				}
				this.setPathCovered(sourcePath, true);
				this.failedPaths.delete(sourcePath);
			});
		} catch (error) {
			if (signal.aborted || this.isStopped()) return;
			this.setPathCovered(sourcePath, false);
			if (error instanceof CatalogConnectionClosedError) {
				this.scopePendingPaths.add(sourcePath);
				this.scheduleReconcile(0);
				return;
			}
			this.failedPaths.set(sourcePath, { sourcePath, message: getErrorMessage(error) });
		}
	}

	private notifyCatalogSettled(): void {
		if (this.isStopped() || this.onCatalogSettled === null) return;
		void Promise.resolve(this.onCatalogSettled()).catch(() => undefined);
	}

	private notifyDailyPeriodsChanged(periods: readonly string[], change: CatalogDailyPeriodChange = "changed"): void {
		if (this.isStopped() || this.onDailyPeriodsChanged === null || periods.length === 0) return;
		void Promise.resolve(this.onDailyPeriodsChanged([...new Set(periods)], change)).catch(() => undefined);
	}

	private flushDailyPeriodChecks(signal: AbortSignal): void {
		if (!this.isInventoryCurrent(signal)) return;
		const verify: string[] = [];
		const readable: string[] = [];
		for (const [period, change] of this.pendingPeriodChecks) {
			if (change === "source-readable") readable.push(period);
			else if (!this.publishedPeriodChanges.has(period)) verify.push(period);
		}
		this.pendingPeriodChecks.clear();
		this.publishedPeriodChanges.clear();
		this.notifyDailyPeriodsChanged(verify, "verify-sources");
		this.notifyDailyPeriodsChanged(readable, "source-readable");
	}

	private runLowPriorityTask<T>(action: () => Promise<T>): Promise<T> {
		return this.workQueue?.run(CATALOG_SCAN_WORK_PRIORITY, action) ?? action();
	}

	private createCooperativeRuntime(signal?: AbortSignal): CooperativeTaskRuntime {
		return {
			sliceBudgetMs: this.sliceBudgetMs,
			yieldControl: async () => {
				await this.yieldToEventLoop();
				signal?.throwIfAborted();
			},
		};
	}

	private shouldSaveProgress(): boolean {
		return this.processedSinceCheckpoint >= this.checkpointBatchSize
			|| this.now() - this.lastCheckpointAt >= this.checkpointIntervalMs;
	}

	private async saveProgress(
		forceCheckpoint = false,
		forceProgress = false,
		signal = this.inventorySignal,
	): Promise<void> {
		if ((!forceCheckpoint && !this.shouldSaveProgress()) || !this.canPublishCoverage(signal)) return;
		const store = this.catalogService.getStore();
		const coverage = this.buildCoverage();
		const pendingPaths = [...new Set([
			...(this.activePath === null ? [] : [this.activePath]),
			...this.queue,
		])];
		const checkpoint: CatalogCheckpoint = {
			settingsFingerprint: this.settingsFingerprint,
			parserVersion: CATALOG_PARSER_VERSION,
			pendingPaths,
			fullAudit: this.fullAuditScheduled,
			completedFileCount: coverage.coveredFileCount,
			totalFileCount: coverage.totalFileCount,
			startedAt: this.checkpointStartedAt,
			updatedAt: this.now(),
		};
		const failures = [...this.failedPaths.values()];
		this.processedSinceCheckpoint = 0;
		this.lastCheckpointAt = this.now();
		if (this.isStopped()) return;
		const write = new AbortController();
		const cancel = () => write.abort(signal.reason);
		signal.addEventListener("abort", cancel, { once: true });
		this.progressWrite?.abort();
		this.progressWrite = write;
		try {
			await store.saveScanProgress(coverage, [
				{ key: CATALOG_CHECKPOINT_META_KEY, value: checkpoint },
				{ key: CATALOG_FAILED_PATHS_META_KEY, value: failures },
			], write.signal);
			if (!write.signal.aborted) await this.notifyProgress(coverage, signal, forceProgress);
		} catch (error) {
			if (!write.signal.aborted) throw error;
		} finally {
			signal.removeEventListener("abort", cancel);
			if (this.progressWrite === write) this.progressWrite = null;
		}
	}

	private canPublishCoverage(signal: AbortSignal): boolean {
		if (!this.isDailyInventoryConfirmed() || !this.isInventoryCurrent(signal) || this.reconcileAgain) return false;
		const store = this.catalogService.getStore();
		// 主库重连以后，旧存储的扫描计数不能替代当前清单核验。
		return !store.getLifecycle().persistent || this.inventoryStoreGeneration === store.getRuntimeGeneration();
	}

	private async notifyProgress(coverage: CatalogCoverage, signal: AbortSignal, force = false): Promise<void> {
		if (this.onProgress === null || !this.canPublishCoverage(signal)) return;
		const currentTime = monotonicNow();
		if (!force && currentTime - this.lastProgressAt < this.progressIntervalMs) return;
		const store = this.catalogService.getStore();
		const generation = store.getRuntimeGeneration();
		// 内存中可能已淘汰部分分区，进度采用查询实际使用的覆盖值。
		const visibleCoverage = store.getLifecycle().persistent ? coverage : await store.getCoverage();
		if (!this.canPublishCoverage(signal) || generation !== store.getRuntimeGeneration()) return;
		this.lastProgressAt = currentTime;
		this.publishedCoverage = visibleCoverage;
		const proof = this.captureDefaultFeedInventory();
		this.feedProgressBoundary = proof?.coverage === "full" ? "full" : proof?.fromDate ?? null;
		void Promise.resolve(this.onProgress({ ...visibleCoverage }, this.getScanSnapshot())).catch(() => undefined);
	}

	private notifyRecentFeedBoundary(signal: AbortSignal): void {
		if (this.onProgress === null || this.publishedCoverage === null || !this.canPublishCoverage(signal)) return;
		const proof = this.captureDefaultFeedInventory();
		const boundary = proof?.coverage === "full" ? "full" : proof?.fromDate ?? null;
		if (boundary === this.feedProgressBoundary) return;
		this.feedProgressBoundary = boundary;
		if (boundary === null) return;
		// 只唤醒首屏查询。其他功能继续使用已写入缓存的覆盖进度。
		void Promise.resolve(this.onProgress({ ...this.publishedCoverage }, this.getScanSnapshot(), true)).catch(() => undefined);
	}

	private notifyInventoryFailure(coverage: CatalogCoverage, signal: AbortSignal): void {
		if (signal.aborted || this.isStopped()) return;
		void Promise.resolve(this.onProgress?.(coverage, { state: "waiting-retry", failedFileCount: this.failedPaths.size })).catch(() => undefined);
	}

	private async finishScan(signal: AbortSignal): Promise<void> {
		if (!this.isInventoryCurrent(signal)) return;
		this.flushDailyPeriodChecks(signal);
		if (!this.canPublishCoverage(signal)) return;
		const store = this.catalogService.getStore();
		if (this.failedPaths.size > 0) {
			this.rebuilding = false;
			const coverage = this.buildCoverage();
			await store.setMeta<CatalogCheckpoint>(CATALOG_CHECKPOINT_META_KEY, {
				settingsFingerprint: this.settingsFingerprint,
				parserVersion: CATALOG_PARSER_VERSION,
				pendingPaths: [...this.failedPaths.keys()],
				fullAudit: this.fullAuditScheduled,
				completedFileCount: coverage.coveredFileCount,
				totalFileCount: coverage.totalFileCount,
				startedAt: this.checkpointStartedAt,
				updatedAt: this.now(),
			}, signal);
			if (!this.canPublishCoverage(signal)) return;
			await store.setCoverage(coverage, signal);
			if (!this.canPublishCoverage(signal)) return;
			this.fullAuditScheduled = false;
			this.scheduleFailedPathRetry();
			await this.notifyScanFinished(coverage, signal);
			return;
		}
		if (this.fullAuditScheduled) {
			await store.setMeta(CATALOG_LAST_FULL_AUDIT_META_KEY, this.now(), signal);
			if (!this.canPublishCoverage(signal)) return;
			this.scheduleAuditWake(this.now(), false);
		}
		this.rebuilding = false;
		await store.deleteMeta(CATALOG_CHECKPOINT_META_KEY, signal);
		if (!this.canPublishCoverage(signal)) return;
		const coverage = this.buildCoverage();
		await store.setCoverage(coverage, signal);
		if (!this.canPublishCoverage(signal)) return;
		this.fullAuditScheduled = false;
		this.suppressScannedPeriodChanges = false;
		await this.notifyScanFinished(coverage, signal);
	}

	private async notifyScanFinished(coverage: CatalogCoverage, signal: AbortSignal): Promise<void> {
		// 队列清空后仍处于扫描中，直到终态覆盖落盘。
		this.drainCoveragePending = false;
		await this.notifyProgress(coverage, signal, true);
		if (this.canPublishCoverage(signal)) this.notifyCatalogSettled();
	}

	private scheduleFailedPathRetry(): void {
		if (this.isStopped()) return;
		const win = this.app.workspace.containerEl.win;
		if (this.auditTimer !== null) {
			win.clearTimeout(this.auditTimer);
		}
		const delay = Math.max(1000, Math.min(60_000, this.fullAuditIntervalMs));
		this.auditTimer = win.setTimeout(() => {
			this.auditTimer = null;
			this.scheduleReconcile(0);
		}, delay);
	}

	private buildCoverage(): CatalogCoverage {
		const configurationComplete = this.isConfigurationComplete();
		const pendingFileCount = this.inventoryByPath.size - this.coveredFileCount;
		return {
			kind: this.rebuilding
				? "rebuilding"
				: pendingFileCount === 0 && this.failedPaths.size === 0
					? "complete"
					: "partial",
			configurationComplete,
			coveredFromDate: this.isDailyInventoryConfirmed() ? this.getCoveredFromDate() : null,
			pendingFileCount,
			coveredFileCount: this.coveredFileCount,
			totalFileCount: this.inventoryByPath.size,
		};
	}

	private getCoveredFromDate(): string | null {
		// 已核验前缀只在新日期完成时向前走，避免每处理一个文件都重扫日期桶。
		while (this.coveredDateCount < this.coverageDates.length) {
			const counts = this.coverageByDate.get(this.coverageDates[this.coveredDateCount]);
			if (counts === undefined || counts.covered !== counts.total) break;
			this.coveredDateCount++;
		}
		return this.coverageDates[this.coveredDateCount - 1] ?? null;
	}

	private async rebuildCoverageCounters(runtime: CooperativeTaskRuntime): Promise<void> {
		const yieldController = new CooperativeYieldController(runtime);
		this.coverageByDate.clear();
		this.coveredDateCount = 0;
		this.coveredFileCount = 0;
		for (const sourcePath of [...this.coveredPaths]) {
			if (!this.inventoryByPath.has(sourcePath)) this.coveredPaths.delete(sourcePath);
			if (yieldController.shouldYield()) await yieldController.yieldNow();
		}
		for (const entry of this.inventoryByPath.values()) {
			const counts = this.coverageByDate.get(entry.logicalDate) ?? { total: 0, covered: 0 };
			counts.total += 1;
			if (this.coveredPaths.has(entry.sourcePath)) {
				counts.covered += 1;
				this.coveredFileCount += 1;
			}
			this.coverageByDate.set(entry.logicalDate, counts);
			if (yieldController.shouldYield()) await yieldController.yieldNow();
		}
		this.coverageDates = await stableSortCooperatively(
			[...this.coverageByDate.keys()],
			(left, right) => right.localeCompare(left),
			runtime,
		);
		this.coveredDateCount = 0;
	}

	private upsertInventoryEntry(entry: CatalogInventoryEntry): void {
		this.feedInventoryVersion++;
		const existing = this.inventoryByPath.get(entry.sourcePath);
		if (existing?.logicalDate === entry.logicalDate) {
			this.inventoryByPath.set(entry.sourcePath, entry);
			this.dailyInventory?.upsert(entry);
			return;
		}
		if (existing !== undefined) this.removeCoverageDateEntry(existing, this.coveredPaths.has(entry.sourcePath));
		this.inventoryByPath.set(entry.sourcePath, entry);
		this.dailyInventory?.upsert(entry);
		const counts = this.coverageByDate.get(entry.logicalDate) ?? { total: 0, covered: 0 };
		counts.total += 1;
		if (this.coveredPaths.has(entry.sourcePath)) counts.covered += 1;
		this.coverageByDate.set(entry.logicalDate, counts);
		this.refreshCoverageDates();
	}

	private removeInventoryEntry(sourcePath: string): void {
		this.feedInventoryVersion++;
		const existing = this.inventoryByPath.get(sourcePath);
		if (existing === undefined) {
			this.coveredPaths.delete(sourcePath);
			this.dailyInventory?.remove(sourcePath);
			return;
		}
		const covered = this.coveredPaths.delete(sourcePath);
		if (covered) this.coveredFileCount -= 1;
		this.removeCoverageDateEntry(existing, covered);
		this.inventoryByPath.delete(sourcePath);
		this.dailyInventory?.remove(sourcePath);
		this.refreshCoverageDates();
	}

	private removeCoverageDateEntry(entry: CatalogInventoryEntry, covered: boolean): void {
		const counts = this.coverageByDate.get(entry.logicalDate);
		if (counts === undefined) return;
		counts.total -= 1;
		if (covered) counts.covered -= 1;
		if (counts.total === 0) this.coverageByDate.delete(entry.logicalDate);
	}

	private setPathCovered(sourcePath: string, covered: boolean): void {
		const entry = this.inventoryByPath.get(sourcePath);
		if (entry === undefined) return;
		const wasCovered = this.coveredPaths.has(sourcePath);
		if (wasCovered === covered) return;
		const counts = this.coverageByDate.get(entry.logicalDate);
		if (covered) {
			this.coveredPaths.add(sourcePath);
			this.coveredFileCount += 1;
			if (counts !== undefined) counts.covered += 1;
		} else {
			this.coveredPaths.delete(sourcePath);
			this.coveredFileCount -= 1;
			if (counts !== undefined) counts.covered -= 1;
			if (entry.logicalDate >= (this.coverageDates[this.coveredDateCount - 1] ?? entry.logicalDate)) this.coveredDateCount = 0;
		}
	}

	private refreshCoverageDates(): void {
		this.coveredDateCount = 0;
		this.coverageDates = [...this.coverageByDate.keys()].sort((left, right) => right.localeCompare(left));
	}

	private toInventoryEntry(file: TFile): CatalogInventoryEntry | null {
		if (this.inventorySignal.aborted || this.dailyConfig === null) return null;
		const sourcePath = normalizePath(file.path);
		const date = parseDailyNoteDateFromPath(sourcePath, this.dailyConfig);
		return date === null ? null : {
			sourcePath,
			logicalDate: formatDatePart(date),
			mtime: file.stat.mtime,
			size: file.stat.size,
		};
	}

	private matchesDailyPath(sourcePath: string): boolean {
		return !this.inventorySignal.aborted && this.dailyConfig !== null
			&& parseDailyNoteDateFromPath(sourcePath, this.dailyConfig) !== null;
	}

	private enqueuePath(sourcePath: string, prioritize = false): void {
		this.bumpPathGeneration(sourcePath);
		const queueIndex = this.queue.indexOf(sourcePath);
		if (queueIndex !== -1) this.queue.splice(queueIndex, 1);
		if (prioritize) this.queue.unshift(sourcePath);
		else this.queue.push(sourcePath);
	}

	private enqueueDeletedPath(sourcePath: string): void {
		this.bumpPathGeneration(sourcePath);
		const queueIndex = this.queue.indexOf(sourcePath);
		if (queueIndex !== -1) this.queue.splice(queueIndex, 1);
		this.pendingDeletedPaths.add(sourcePath);
		this.removeInventoryEntry(sourcePath);
	}

	private resolveDailyRoot(config: DailyNotesConfig): TFolder | null {
		const folder = normalizeDailyFolder(config.folder);
		if (folder === "") return this.app.vault.getRoot();
		let path = folder;
		let root: TFolder | null = null;
		while (path !== "") {
			const entry = this.app.vault.getAbstractFileByPath(path);
			if (!(entry instanceof TFolder) || normalizeDailyFolder(entry.path) !== path) return null;
			root ??= entry;
			path = path.slice(0, Math.max(0, path.lastIndexOf("/")));
		}
		return root;
	}

	private async collectConfirmedInventory(config: DailyNotesConfig, runtime: CooperativeTaskRuntime,
		stored: readonly CatalogFileHeader[]): Promise<{
		entries: CatalogInventoryEntry[]; root: TFolder;
	}> {
		if (!getDailyPathRules(config.format).complete) throw new Error("Obsidian Daily date format must identify a complete calendar day.");
		const root = this.resolveDailyRoot(config);
		if (root === null) throw new Error("Obsidian Daily directory is unavailable: " + config.folder);
		const entries = await collectDailyInventory(this.app, config, runtime);
		const paths = new Set(entries.map(entry => entry.sourcePath));
		const enumerated = new Set(paths);
		const known = new Map<string, CatalogInventoryEntry>(stored.map(entry => [entry.sourcePath, entry]));
		for (const [path, entry] of this.inventoryByPath) known.set(path, entry);
		const unconfirmed = new Map<string, CatalogInventoryEntry>();
		const retain = (path: string, listedFile?: TFile) => {
			const previous = known.get(path) ?? listedFile?.stat;
			const date = parseDailyNoteDateFromPath(path, config);
			if (previous === undefined || date === null) throw new Error("Obsidian Daily directory inventory is incomplete: " + path);
			unconfirmed.set(path, { sourcePath: path, logicalDate: formatDatePart(date), mtime: previous.mtime, size: previous.size,
				unconfirmed: true });
		};
		const yieldController = new CooperativeYieldController(runtime);
		const folders = [root];
		const includeSubfolders = normalizeDailyFolder(config.folder) !== "" || getDailyPathRules(config.format).format.includes("/");
		while (folders.length > 0) {
			for (const child of folders.pop()!.children) {
				if (child instanceof TFolder && includeSubfolders) folders.push(child);
				else if (isVaultFile(child) && hasMarkdownExtension(child)) {
					const path = normalizePath(child.path);
					const listed = enumerated.delete(path);
					if (listed ? this.app.vault.getAbstractFileByPath(path) !== child : parseDailyNoteDateFromPath(path, config) !== null) {
						retain(path, child);
					}
				}
				if (yieldController.shouldYield()) await yieldController.yieldNow();
			}
		}
		for (const path of enumerated) retain(path);
		for (const path of known.keys()) {
			let destination = path;
			for (const move of this.pendingDirectoryRenames) {
				if (isInFolder(destination, move.before)) destination = move.after + destination.slice(move.before.length);
			}
			// 改名后磁盘可能先出现新路径。等宿主确认整批目的路径后再替换旧清单。
			if (destination !== path && (!paths.has(destination) || unconfirmed.has(destination))
				&& parseDailyNoteDateFromPath(destination, config) !== null
				&& await this.confirmPathExists(destination)) {
				throw new Error("Obsidian Daily directory rename is incomplete: " + destination);
			}
			if (!paths.has(path) && !unconfirmed.has(path) && parseDailyNoteDateFromPath(path, config) !== null) {
				// 单个已知路径探测失败时保留旧分区，只暂停它所属的月份。
				if (this.checkingDeletedPaths.has(path) || await this.confirmPathExists(path).catch(() => true)) retain(path);
			}
			if (yieldController.shouldYield()) await yieldController.yieldNow();
		}
		if (this.resolveDailyRoot(config) !== root) throw new Error("Obsidian Daily directory inventory changed.");
		return { entries: unconfirmed.size === 0 ? entries : [...entries.filter(entry => !unconfirmed.has(entry.sourcePath)), ...unconfirmed.values()], root };
	}

	private isConfirmedArchive(path: string): boolean {
		const archive = this.archiveFiles.get(path);
		return archive !== undefined && this.isPathRevisionCurrent(path, archive);
	}

	private requeueCurrentPath(sourcePath: string): void {
		if (this.inventoryByPath.get(sourcePath)?.unconfirmed) return;
		if (this.dailyConfig === null) {
			this.scopePendingPaths.add(sourcePath);
			return;
		}
		const entry = this.getCurrentInventoryEntry(sourcePath);
		if (entry === null) {
			this.enqueueDeletedPath(sourcePath);
			return;
		}
		this.pendingDeletedPaths.delete(sourcePath);
		this.upsertInventoryEntry(entry);
		this.setPathCovered(sourcePath, false);
		this.enqueuePath(sourcePath);
	}

	private getCurrentInventoryEntry(sourcePath: string): CatalogInventoryEntry | null {
		const abstractFile = this.app.vault.getAbstractFileByPath(sourcePath);
		return isVaultFile(abstractFile) && hasMarkdownExtension(abstractFile) && normalizePath(abstractFile.path) === sourcePath
			? this.toInventoryEntry(abstractFile)
			: null;
	}

	private isPathRevisionCurrent(sourcePath: string, revision: CatalogPathRevision): boolean {
		if (this.getPathGeneration(sourcePath) !== revision.generation) return false;
		const file = revision.file;
		return this.app.vault.getAbstractFileByPath(sourcePath) === file
			&& normalizePath(file.path) === sourcePath && hasMarkdownExtension(file)
			&& file.stat.mtime === revision.mtime
			&& file.stat.size === revision.size;
	}

	private getPathGeneration(sourcePath: string): number {
		return this.pathGenerations.get(sourcePath) ?? 0;
	}

	private bumpPathGeneration(sourcePath: string): void {
		this.pathGenerations.set(sourcePath, this.getPathGeneration(sourcePath) + 1);
		if (this.checkingDeletedPaths.delete(sourcePath)) this.pendingDeletedPaths.delete(sourcePath);
		this.progressWrite?.abort();
		if (this.activeDeletion?.sourcePath === sourcePath) this.activeDeletion.controller.abort();
	}

	private deleteCatalogPathIfAbsent(sourcePath: string, signal: AbortSignal, storeGeneration: string | null): Promise<boolean> {
		return this.runPathSerial(sourcePath, async () => {
			if (!this.isInventoryCurrent(signal)) return false;
			const store = this.catalogService.getStore();
			const generation = this.getPathGeneration(sourcePath);
			const pending = this.inventoryByPath.get(sourcePath);
			const checking = this.checkingDeletedPaths.get(sourcePath)?.generation === generation;
			const checkedDeletion = checking && pending?.unconfirmed === true;
			if (checking && !checkedDeletion) this.checkingDeletedPaths.delete(sourcePath);
			if (pending !== undefined && !checkedDeletion) return false;
			const canDelete = () => this.isInventoryCurrent(signal) && store.getRuntimeGeneration() === storeGeneration
				&& this.getPathGeneration(sourcePath) === generation && this.inventoryByPath.get(sourcePath) === pending
				&& this.isDailyInventoryConfirmed() && (!this.matchesDailyPath(sourcePath) || !this.pathMayExist(sourcePath) || this.isConfirmedArchive(sourcePath));
			const confirmAbsent = checkedDeletion ? async () => {
				try {
					return canDelete() && !await this.confirmPathExists(sourcePath) && canDelete();
				} catch (error) {
					if (canDelete()) this.failedPaths.set(sourcePath, { sourcePath, message: getErrorMessage(error) });
					return false;
				}
			} : undefined;
			const controller = new AbortController();
			const cancel = () => controller.abort(signal.reason);
			signal.addEventListener("abort", cancel, { once: true });
			this.activeDeletion = { sourcePath, controller };
			this.feedInventoryVersion++;
			try {
				if (canDelete() && await this.catalogService.deleteFile(sourcePath, controller.signal, canDelete, confirmAbsent) !== null) {
					// 索引提交和磁盘之间没有共同事务；发布缺失前再次确认，避免误改归档。
					if (pending && confirmAbsent && await confirmAbsent() && canDelete()) {
						this.removeInventoryEntry(sourcePath);
						this.notifyDailyPeriodsChanged([pending.logicalDate.slice(0, 7)]);
					}
					return true;
				}
				this.recheckRetainedPath(sourcePath, signal);
				return false;
			} catch (error) {
				if (controller.signal.aborted && this.isInventoryCurrent(signal)) {
					this.recheckRetainedPath(sourcePath, signal);
					return false;
				}
				if (this.isInventoryCurrent(signal)) {
					// 待删除集合已出队。失败时直到重新核对清单与文件头才允许展示。
					this.feedInventoryVerified = false;
					this.failedPaths.set("", { sourcePath: "", message: getErrorMessage(error) });
					this.scheduleFailedPathRetry();
					if (this.processing && this.onProgress && this.canPublishCoverage(signal)) {
						const coverage = await this.catalogService.getStore().getCoverage().catch(() => undefined);
						if (coverage && this.canPublishCoverage(signal)) this.notifyInventoryFailure(coverage, signal);
					}
				}
				throw error;
			} finally {
				signal.removeEventListener("abort", cancel);
				this.activeDeletion = null;
				if (checkedDeletion && this.checkingDeletedPaths.get(sourcePath)?.generation === generation) {
					this.checkingDeletedPaths.delete(sourcePath);
					if (this.isInventoryCurrent(signal) && this.getCurrentInventoryEntry(sourcePath) !== null) {
						this.handleFileChanged(this.app.vault.getAbstractFileByPath(sourcePath));
					}
				}
			}
		});
	}

	private recheckRetainedPath(sourcePath: string, signal: AbortSignal): void {
		if (!this.isInventoryCurrent(signal) || this.inventoryByPath.has(sourcePath)) return;
		const entry = this.getCurrentInventoryEntry(sourcePath);
		if (entry === null) {
			this.reconcileAgain = true;
			return;
		}
		this.pendingDeletedPaths.delete(sourcePath);
		this.upsertInventoryEntry(entry);
		this.setPathCovered(sourcePath, false);
		this.enqueuePath(sourcePath);
	}

	private async runPathSerial<T>(sourcePath: string, action: () => Promise<T>): Promise<T> {
		const previous = this.pathSerialTails.get(sourcePath) ?? Promise.resolve();
		const operation = previous.then(action);
		const tail = operation.then(() => undefined, () => undefined);
		this.pathSerialTails.set(sourcePath, tail);
		try {
			return await operation;
		} finally {
			if (this.pathSerialTails.get(sourcePath) === tail) {
				this.pathSerialTails.delete(sourcePath);
			}
			this.closeStoreWhenSafe();
			this.resolveIdleIfNeeded();
		}
	}

	private async yieldToEventLoop(): Promise<void> {
		if (this.isStopped()) throw new Error("Catalog indexing stopped.");
		if (this.externalYieldControl !== null) {
			await this.externalYieldControl();
			if (this.isStopped()) throw new Error("Catalog indexing stopped.");
			return;
		}
		await new Promise<void>((resolve) => {
			const win = this.app.workspace.containerEl.win;
			let timer = 0;
			const finish = () => {
				this.yieldTimers.delete(timer);
				resolve();
			};
			timer = win.setTimeout(finish, 0);
			this.yieldTimers.set(timer, finish);
		});
		if (this.isStopped()) throw new Error("Catalog indexing stopped.");
	}

	private scheduleAuditWake(lastFullAuditAt: number | null, fullAuditDue: boolean): void {
		const win = this.app.workspace.containerEl.win;
		if (this.auditTimer !== null) {
			win.clearTimeout(this.auditTimer);
			this.auditTimer = null;
		}
		if (fullAuditDue || lastFullAuditAt === null || this.isStopped()) {
			return;
		}
		const delay = Math.max(0, lastFullAuditAt + this.fullAuditIntervalMs - this.now());
		this.auditTimer = win.setTimeout(() => {
			this.auditTimer = null;
			this.scheduleReconcile(0);
		}, delay);
	}

	private stop(): void {
		if (this.stopped) return;
		this.stopped = true;
		this.releaseLayoutWait?.();
		this.scopeController.abort(new Error("Catalog indexing stopped."));
		const win = this.app.workspace.containerEl.win;
		for (const timer of [this.drainTimer, this.reconcileTimer, this.auditTimer]) {
			if (timer !== null) {
				win.clearTimeout(timer);
			}
		}
		this.drainTimer = null;
		this.reconcileTimer = null;
		this.auditTimer = null;
		for (const [timer, resolve] of this.yieldTimers) {
			win.clearTimeout(timer);
			resolve();
		}
		this.yieldTimers.clear();
		for (const path of this.queue) this.resolvePath(path);
		this.queue = [];
		this.pendingDeletedPaths.clear();
		this.checkingDeletedPaths.clear();
		this.scopePendingPaths.clear();
		this.scopePendingFolders.clear();
		this.pendingPeriodChecks.clear();
		for (const path of this.pathResolvers.keys()) this.resolvePath(path);
		this.closeWhenIdle = this.opened;
		this.closeStoreWhenSafe();
		this.resolveIdleIfNeeded();
	}

	private hasCheckpointWork(): boolean {
		return this.activePath !== null || this.queue.length > 0;
	}

	private isIdle(): boolean {
		return this.queue.length === 0 && this.pendingDeletedPaths.size === 0 && this.checkingDeletedPaths.size === 0
			&& this.initialization === null && !this.processing && !this.reconciling && !this.reconcileQueued
			&& this.pathSerialTails.size === 0
			&& !this.drainQueued && this.drainTimer === null && this.reconcileTimer === null;
	}

	private closeStoreWhenSafe(): void {
		if (!this.closeWhenIdle || this.processing || this.reconciling || this.reconcileQueued
			|| this.pathSerialTails.size > 0) {
			return;
		}
		this.catalogService.close();
		this.opened = false;
		this.closeWhenIdle = false;
	}

	private isStopped(): boolean {
		return this.stopped || this.workQueue?.signal.aborted === true;
	}

	private isInventoryCurrent(signal: AbortSignal): boolean {
		return !this.isStopped() && !signal.aborted
			&& (this.inventoryScope === null || this.isDailyScopeCurrent(this.inventoryScope)) && !signal.aborted;
	}

	private resolveIdleIfNeeded(): void {
		if (!this.isIdle()) {
			return;
		}
		for (const resolve of this.idleResolvers.splice(0)) {
			resolve();
		}
	}

	private resolvePath(sourcePath: string): void {
		for (const resolve of this.pathResolvers.get(sourcePath) ?? []) resolve();
		this.pathResolvers.delete(sourcePath);
	}
}

export function createCatalogDatabaseName(app: App): string {
	const vault = app.vault as App["vault"] & {
		adapter?: App["vault"]["adapter"];
		getName?: () => string;
		configDir?: string;
	};
	const adapter = vault.adapter as (App["vault"]["adapter"] & {
		getFullPath?: (path: string) => string;
		getBasePath?: () => string;
	}) | undefined;
	let deviceLocalVaultKey = `${adapter?.getName?.() ?? "vault"}\0${vault.getName?.() ?? "unknown"}\0${vault.configDir ?? ""}`;
	try {
		deviceLocalVaultKey = adapter?.getBasePath?.() ?? adapter?.getFullPath?.("") ?? deviceLocalVaultKey;
	} catch {
		// 移动端 adapter 未必提供桌面绝对路径；退回 Vault 元数据组合。
	}
	return `knomo-catalog-${hashText(deviceLocalVaultKey)}`;
}

function hasMarkdownExtension(file: TFile): boolean {
	return file.extension.toLowerCase() === "md";
}

async function collectDailyInventory(
	app: App,
	config: DailyNotesConfig,
	runtime: CooperativeTaskRuntime,
): Promise<CatalogInventoryEntry[]> {
	const entries: CatalogInventoryEntry[] = [];
	const yieldController = new CooperativeYieldController(runtime);
	for (const file of app.vault.getMarkdownFiles()) {
		if (isExternalFile(file) || !hasMarkdownExtension(file)) continue;
		const sourcePath = normalizePath(file.path);
		const date = parseDailyNoteDateFromPath(sourcePath, config);
		if (date !== null) {
			entries.push({
				sourcePath,
				logicalDate: formatDatePart(date),
				mtime: file.stat.mtime,
				size: file.stat.size,
			});
		}
		if (yieldController.shouldYield()) await yieldController.yieldNow();
	}
	return stableSortCooperatively(entries, (left, right) =>
		right.logicalDate.localeCompare(left.logicalDate) || left.sourcePath.localeCompare(right.sourcePath), runtime);
}

function buildSettingsFingerprint(config: DailyNotesConfig): string {
	return hashText(JSON.stringify({
		scope: buildDailyInventoryScopeKey(config),
		parserVersion: CATALOG_PARSER_VERSION,
	}));
}

function isCurrentFileRecord(
	record: CatalogFileHeader | undefined,
	inventory: CatalogInventoryEntry,
	settingsFingerprint: string,
): boolean {
	return record !== undefined
		&& record.mtime === inventory.mtime
		&& record.size === inventory.size
		&& record.parserVersion === CATALOG_PARSER_VERSION
		&& record.settingsFingerprint === settingsFingerprint;
}

function findMovedDailyFile(moved: TFile | TFolder, target: string): TFile | null {
	if (isVaultFile(moved)) return moved.path === target ? moved : null;
	if (!(moved instanceof TFolder)) return null;
	const prefix = moved.path + "/";
	if (!target.startsWith(prefix)) return null;
	// 父目录通知可以先于子路径登记。沿事件中的目录对象找同一个文件。
	let child: TAbstractFile | undefined = moved;
	for (const segment of target.slice(prefix.length).split("/")) {
		if (!(child instanceof TFolder)) return null;
		child = child.children.find(entry => entry.name === segment || entry.path.slice(entry.path.lastIndexOf("/") + 1) === segment);
	}
	return isVaultFile(child) ? child : null;
}

function isInFolder(path: string, folder: string): boolean {
	return folder === "" || path === folder || path.startsWith(folder + "/");
}

function isInAnyFolder(sourcePath: string, folders: ReadonlySet<string>): boolean {
	for (const folder of folders) {
		if (sourcePath.startsWith(`${folder}/`)) return true;
	}
	return false;
}

function sortPathsNewestFirst(
	paths: string[],
	inventoryByPath: ReadonlyMap<string, CatalogInventoryEntry>,
	runtime: CooperativeTaskRuntime,
): Promise<string[]> {
	return stableSortCooperatively(paths, (left, right) => {
		const leftDate = inventoryByPath.get(left)?.logicalDate ?? "";
		const rightDate = inventoryByPath.get(right)?.logicalDate ?? "";
		return rightDate.localeCompare(leftDate) || left.localeCompare(right);
	}, runtime);
}

function buildRefreshResult(
	before: readonly CatalogFileHeader[],
	after: readonly CatalogFileHeader[],
	failures: readonly CatalogFailure[],
): CatalogRefreshResult {
	const beforeByPath = new Map(before.map((file) => [file.sourcePath, file]));
	const afterByPath = new Map(after.map((file) => [file.sourcePath, file]));
	let created = 0;
	let updated = 0;
	let skipped = 0;
	for (const file of after) {
		const previous = beforeByPath.get(file.sourcePath);
		if (previous === undefined) {
			created += 1;
		} else if (previous.sourceRevision !== file.sourceRevision) {
			updated += 1;
		} else {
			skipped += 1;
		}
	}
	const deleted = before.filter((file) => !afterByPath.has(file.sourcePath)).length;
	const errors = failures
		.map((failure) => failure.sourcePath.length > 0
			? `${failure.sourcePath}: ${failure.message}`
			: failure.message)
		.sort();
	return {
		scannedFiles: created + updated + errors.length,
		created,
		updated,
		deleted,
		skipped,
		failed: errors.length,
		errors,
	};
}

function monotonicNow(): number {
	return typeof performance === "undefined" ? Date.now() : performance.now();
}


function getErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
