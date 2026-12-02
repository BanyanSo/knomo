import { TFile } from "obsidian";
import type { App, Component } from "obsidian";

import type { MonthlyProjectionState } from "../types/catalogView";
import { ensureFolder, getParentFolderPath } from "../utils/vault";
import {
	buildMonthlyProjection,
	extractLegacyMonthlyArchiveMarker,
	hasKnomoMonthlyArchiveMarker,
} from "./MonthlyProjection";
import type { MonthlyProjectionInputBuilder } from "./MonthlyProjectionInputBuilder";
import type { MonthlyProjectionConfigurationSnapshot } from "./MonthlyProjectionInputBuilder";
import type { CatalogDailyPeriodChange } from "./CatalogIndexCoordinator";
import type { LowPriorityWorkRunner } from "./LowPriorityWorkQueue";
import { sha256Bytes } from "../utils/sha256";
import type { SelfWriteTracker } from "./SelfWriteTracker";
import type { MemoCatalogStore } from "./MemoCatalogStore";
import type { CooperativeTaskRuntime } from "./CooperativeTask";
import { logContinuationFailure } from "../utils/continuationDiagnostics";

const DEFAULT_DEBOUNCE_MS = 250;
const DEFAULT_COOLDOWN_MS = 1_000;
const DEFAULT_RETRY_DELAY_MS = 5_000;
const DEFAULT_SLICE_BUDGET_MS = 8;
const MONTHLY_CHANGED_WORK_PRIORITY = 10;
const MONTHLY_HISTORY_WORK_PRIORITY = 40;
const MONTHLY_URGENT_PRIORITY = 0;
const MONTHLY_NORMAL_PRIORITY = 1;
export const MONTHLY_PROJECTION_CHECKPOINT_META_KEY = "monthlyProjectionCheckpoint";

export interface MonthlyProjectionMetadata {
	sourceDigest: string;
	outputHash: string;
}

export interface MonthlyProjectionCoordinatorOptions {
	inputBuilder: MonthlyProjectionInputBuilder;
	selfWriteTracker: SelfWriteTracker;
	checkpointStore?: Pick<MemoCatalogStore, "getMeta" | "setMeta">;
	listCatalogPeriods?: () => Promise<string[]>;
	debounceMs?: number;
	cooldownMs?: number;
	retryDelayMs?: number;
	sliceBudgetMs?: number;
	now?: () => number;
	onStateChanged?: () => void;
	isProjectionAllowed?: () => boolean;
	currentPeriod?: () => string;
	yieldControl?: () => Promise<void>;
	workQueue?: LowPriorityWorkRunner;
}

interface MonthlyProjectionCheckpoint {
	dailyScopeKey: string;
	renderFingerprint: string;
	discoveryPending: boolean;
	pending: Array<{
		period: string;
		priority: number;
		invalidationVersion: number;
	}>;
	metadata: Record<string, MonthlyProjectionMetadata>;
}

interface IncompletePeriod {
	version: number;
	generation: number;
	retryAt?: number;
}

// 职责：合并月份失效并更新可重建的 Monthly view；失败不得进入 Daily、Catalog 或 identity 链路。
export class MonthlyProjectionCoordinator {
	private readonly debounceMs: number;
	private readonly cooldownMs: number;
	private readonly retryDelayMs: number;
	private readonly sliceBudgetMs: number;
	private readonly now: () => number;
	private readonly pendingPeriods = new Set<string>();
	private readonly invalidationVersions = new Map<string, number>();
	private readonly periodPriorities = new Map<string, number>();
	private readonly failedPeriods = new Set<string>();
	private readonly incompletePeriods = new Map<string, IncompletePeriod>();
	private readonly lastProjectedAt = new Map<string, number>();
	private readonly metadata = new Map<string, MonthlyProjectionMetadata>();
	private readonly pathQueues = new Map<string, Promise<void>>();
	private running: Promise<{ projected: number; failed: number }> | null = null;
	private checkpointQueue: Promise<void> = Promise.resolve();
	private timer: number | null = null;
	private stopped = false;
	private discoveryPending = false;
	private reconciliationVersion = 0;
	private reconciledVersion = 0;
	private backgroundFailed = false;
	private projectionAllowed: boolean;
	private configurationGeneration = 0;
	private configuration: MonthlyProjectionConfigurationSnapshot | null = null;
	private layoutReady: Promise<void> | null = null;
	private historicalDiscovery: {
		configuration: MonthlyProjectionConfigurationSnapshot;
		inventoryRevision: number;
		startupCandidates: Set<string> | null;
		fallbackToDaily: boolean;
		promise: Promise<void>;
	} | null = null;

	constructor(
		private readonly app: App,
		private readonly options: MonthlyProjectionCoordinatorOptions,
	) {
		this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
		this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
		this.retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
		this.sliceBudgetMs = options.sliceBudgetMs ?? DEFAULT_SLICE_BUDGET_MS;
		this.now = options.now ?? Date.now;
		this.projectionAllowed = this.isProjectionAllowed();
	}

	start(owner: Component): void {
		const workspace = this.app.workspace;
		const registerCreate = () => {
			if (this.isStopped()) return;
			owner.registerEvent(this.app.vault.on("create", (file) => { void this.runBackground(() => this.handleFileChanged(file)); }));
		};
		// 布局就绪前 Obsidian 会对每个已存在的文件发送 create；首轮清单核验覆盖这段时间的新增。
		if (workspace.layoutReady) registerCreate();
		else this.layoutReady = new Promise<void>((resolve) => {
			workspace.onLayoutReady(() => { registerCreate(); resolve(); });
			owner.register(resolve);
		});
		owner.registerEvent(this.app.vault.on("modify", (file) => { void this.runBackground(() => this.handleFileChanged(file)); }));
		owner.registerEvent(this.app.vault.on("delete", (file) => { void this.runBackground(() => this.handleFileDeleted(file)); }));
		owner.registerEvent(this.app.vault.on("rename", (file, oldPath) => { void this.runBackground(() => this.handleFileRenamed(file, oldPath)); }));
		owner.registerDomEvent(this.app.workspace.containerEl.doc, "visibilitychange", () => {
			if (this.app.workspace.containerEl.doc.visibilityState !== "hidden") this.scheduleRun(0);
		});
		owner.register(() => this.stop());
	}

	async initialize(): Promise<void> {
		await this.layoutReady;
		this.assertRunning();
		const checkpoint = await this.loadCheckpoint();
		this.assertRunning();
		await this.options.inputBuilder.initializeInventory(this.layoutReady !== null && !this.options.inputBuilder.usesSharedInventory());
		this.assertRunning();
		const configuration = await this.options.inputBuilder.getConfigurationSnapshot();
		this.assertRunning();
		const hasLiveInvalidations = this.pendingPeriods.size > 0;
		this.configuration = configuration;
		this.projectionAllowed = this.isProjectionAllowed();
		const checkpointMatches = checkpoint !== null
			&& checkpoint.dailyScopeKey === configuration.dailyScopeKey
			&& checkpoint.renderFingerprint === configuration.renderFingerprint;
		if (checkpointMatches) {
			this.restoreCheckpoint(checkpoint);
		} else {
			this.metadata.clear();
			// 输出规则或设置升级不依赖 Catalog settle；缓存刚清空时也调度实际 Daily 月份。
			if (checkpoint !== null && (checkpoint.renderFingerprint !== this.configuration.renderFingerprint || this.options.inputBuilder.usesSharedInventory())) {
				for (const period of new Set([...configuration.dailyPeriods, ...Object.keys(checkpoint.metadata), ...checkpoint.pending.map(entry => entry.period)])) {
					this.markPending(period, MONTHLY_NORMAL_PRIORITY);
				}
			}
		}
		const currentPeriod = this.getCurrentPeriod();
		const needsCurrent = !this.metadata.has(currentPeriod) && !this.pendingPeriods.has(currentPeriod);
		if (needsCurrent) this.markPending(currentPeriod, MONTHLY_URGENT_PRIORITY);
		this.discoveryPending = true;
		const discovery = this.discoverHistoricalPeriods(false, checkpointMatches, !checkpointMatches || checkpoint.discoveryPending);
		const checkpointWrite = !checkpointMatches || needsCurrent || hasLiveInvalidations
			? this.persistCheckpoint() : Promise.resolve();
		this.notifyStateChanged();
		this.schedulePendingRun();
		await Promise.all([checkpointWrite, discovery]);
	}

	needsConfigurationRecovery(): boolean {
		return this.configuration !== null && (!this.projectionAllowed || this.reconciliationVersion !== this.reconciledVersion);
	}

	async handleConfigurationChanged(): Promise<void> {
		const generation = ++this.configurationGeneration;
		let hadReadRetry = false;
		for (const period of this.incompletePeriods.values()) {
			if (period.retryAt === undefined) continue;
			period.retryAt = undefined;
			hadReadRetry = true;
		}
		if (hadReadRetry) this.clearRunTimer();
		const previous = this.configuration;
		const next = await this.options.inputBuilder.getConfigurationSnapshot();
		if (generation !== this.configurationGeneration || this.isStopped()) return;
		const wasProjectionAllowed = this.projectionAllowed;
		this.projectionAllowed = this.isProjectionAllowed();
		if (previous === null) {
			await this.initialize();
			return;
		}
		const configurationChanged = previous.renderFingerprint !== next.renderFingerprint
			|| previous.dailyScopeKey !== next.dailyScopeKey;
		if (!configurationChanged) {
			await this.reconcileMissedChanges();
			if (!wasProjectionAllowed && this.projectionAllowed) {
				if (this.pendingPeriods.size === 0) this.markPending(this.getCurrentPeriod(), MONTHLY_URGENT_PRIORITY);
				await this.persistCheckpoint();
				this.notifyStateChanged();
				this.schedulePendingRun();
				if (this.discoveryPending) await this.discoverHistoricalPeriods(true, true);
			} else if (hadReadRetry) this.schedulePendingRun();
			return;
		}
		this.configuration = next;
		if (this.options.inputBuilder.usesSharedInventory()) {
			for (const period of new Set([...previous.dailyPeriods, ...next.dailyPeriods, ...this.metadata.keys()])) {
				this.markPending(period, MONTHLY_NORMAL_PRIORITY);
			}
		}
		this.metadata.clear();
		this.discoveryPending = true;
		this.markPending(this.getCurrentPeriod(), MONTHLY_URGENT_PRIORITY);
		await this.persistCheckpoint();
		await this.reconcileMissedChanges();
		await this.discoverHistoricalPeriods(false);
		if (hadReadRetry) this.schedulePendingRun();
	}

	async resumeConfirmedInventory(scope = this.configuration?.dailyScopeKey): Promise<void> {
		const configuration = this.configuration;
		if (configuration === null || configuration.dailyScopeKey !== scope || !this.isProjectionAllowed()) return;
		this.scheduleRun(0);
		if (!this.discoveryPending) return;
		const active = this.historicalDiscovery;
		if (active?.configuration === configuration && active.inventoryRevision === this.options.inputBuilder.getInventoryRevision()) return;
		await this.runBackground(async () => {
			await active?.promise;
			if (this.configuration === configuration && this.discoveryPending && this.isProjectionAllowed()) {
				await this.discoverHistoricalPeriods(true, true);
			}
		});
	}

	async handleCatalogSettled(): Promise<void> {
		// 匹配 checkpoint 的启动核验已有独立的 Daily 输入，Catalog 和视图交接无需等它。
		const active = this.historicalDiscovery?.configuration === this.configuration ? this.historicalDiscovery : null;
		if (!this.discoveryPending || active?.startupCandidates) return;
		await this.discoverHistoricalPeriods(true);
		// settle 可能在上一轮已决定等待 Catalog、仍在保存 checkpoint 时到达。
		if (active !== null && this.configuration === active.configuration && this.discoveryPending
			&& !this.isStopped() && this.isProjectionAllowed()) {
			await this.discoverHistoricalPeriods(true);
		}
	}

	async handleCatalogPeriodsChanged(periods: readonly string[], change: CatalogDailyPeriodChange): Promise<void> {
		const configuration = this.configuration;
		if (configuration === null) return; // 首轮读取使用布局就绪后的 Daily 清单。
		if (change === "changed" || change === "invalidated") {
			await this.invalidateChangedPeriods(periods);
			return;
		}
		const incomplete = periods.filter(period => this.incompletePeriods.has(period));
		if (change === "source-readable" && incomplete.length === 0) return;
		await this.runBackground(async () => {
			if (incomplete.length > 0) await this.invalidateChangedPeriods(incomplete);
			if (change === "source-readable") return;
			for (const period of periods) {
				if (this.historicalDiscovery?.configuration === configuration
					&& this.historicalDiscovery.startupCandidates?.has(period)) continue;
				const version = this.invalidationVersions.get(period);
				const expected = this.metadata.get(period);
				const needsCheck = () => this.configuration === configuration
					&& this.invalidationVersions.get(period) === version && !this.pendingPeriods.has(period);
				if (!needsCheck()) continue;
				if (await this.verifyArchivePeriod(period, expected, needsCheck) && needsCheck()) {
					await this.invalidateChangedPeriods([period]);
				}
			}
		});
	}

	async listPeriods(): Promise<string[]> {
		if (this.options.inputBuilder.usesSharedInventory()) await this.options.inputBuilder.initializeInventory(true);
		const ownedPeriods = await this.options.inputBuilder.listOwnedMonthlyPeriods();
		if (this.options.inputBuilder.usesSharedInventory() || this.options.listCatalogPeriods === undefined) {
			return [...new Set([
				...await this.options.inputBuilder.listDailyPeriods(),
				...ownedPeriods, ...this.pendingPeriods, ...this.metadata.keys(),
			])].sort();
		}
		try {
			const catalogPeriods = await this.options.listCatalogPeriods();
			return [...new Set([...catalogPeriods, ...ownedPeriods])].sort();
		} catch {
			return [...new Set([
				...await this.options.inputBuilder.listDailyPeriods(),
				...ownedPeriods,
			])].sort();
		}
	}

	async invalidatePeriods(
		periods: readonly string[],
		priority = MONTHLY_URGENT_PRIORITY,
	): Promise<void> {
		const validPeriods = [...new Set(periods)].filter(period => /^\d{4}-(?:0[1-9]|1[0-2])$/u.test(period)).sort();
		if (validPeriods.length === 0) return;
		for (const period of validPeriods) this.markPending(period, priority);
		let checkpointFailed = true;
		try {
			await this.persistCheckpoint();
			checkpointFailed = false;
		} finally {
			// 保存失败也保留内存中的待办，按错误重试间隔重新调度。
			this.notifyStateChanged();
			this.schedulePendingRun(checkpointFailed);
		}
	}

	invalidateChangedPeriods(periods: readonly string[]): Promise<void> {
		return this.invalidatePeriods(periods, MONTHLY_URGENT_PRIORITY);
	}

	async rebuildPeriod(period: string): Promise<{ projected: number; failed: number }> {
		if (!/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(period)) throw new Error(`Invalid Monthly period: ${period}`);
		await this.invalidatePeriods([period], MONTHLY_URGENT_PRIORITY);
		return this.run(true);
	}

	run(ignoreCooldown = false): Promise<{ projected: number; failed: number }> {
		if (this.isStopped()) return Promise.resolve({ projected: 0, failed: 0 });
		if (!this.isProjectionAllowed()) {
			this.projectionAllowed = false;
			this.notifyStateChanged();
			return Promise.resolve({ projected: 0, failed: 0 });
		}
		if (this.running !== null) return this.running;
		this.running = this.runOnce(ignoreCooldown).then((result) => {
			this.schedulePendingRun(result.failed > 0);
			return result;
		}).finally(() => {
			this.running = null;
			this.notifyStateChanged();
		});
		return this.running;
	}

	getProjectionState(): MonthlyProjectionState {
		if (this.backgroundFailed || this.failedPeriods.size > 0) return "failed";
		if (!this.isProjectionAllowed()) return "stale";
		if (this.reconciledVersion !== this.reconciliationVersion) return "stale";
		if (this.discoveryPending || this.pendingPeriods.size > 0 || this.running !== null) return "stale";
		return "ready";
	}

	getProjectionMetadata(period: string): MonthlyProjectionMetadata | null {
		return this.metadata.get(period) ?? null;
	}

	getFailedPeriods(): string[] {
		return [...this.failedPeriods].sort();
	}

	private async runOnce(ignoreCooldown: boolean): Promise<{ projected: number; failed: number }> {
		await this.reconcileMissedChanges();
		let projected = 0;
		let failed = 0;
		for (const period of this.getPendingPeriodsInPriorityOrder()) {
			const invalidationVersion = this.invalidationVersions.get(period) ?? 0;
			const incomplete = this.incompletePeriods.get(period);
			if (!ignoreCooldown && incomplete
				&& (incomplete.generation !== this.configurationGeneration || incomplete.retryAt === undefined || this.now() < incomplete.retryAt)) continue;
			const priority = this.periodPriorities.get(period) ?? MONTHLY_NORMAL_PRIORITY;
			const lastProjected = this.lastProjectedAt.get(period);
			if (!ignoreCooldown && lastProjected !== undefined && this.now() - lastProjected < this.cooldownMs) continue;
			const retryAtBeforeRun = incomplete?.retryAt;
			const generation = this.configurationGeneration;
			const inventoryRevision = this.options.inputBuilder.getInventoryRevision();
			if (incomplete) incomplete.retryAt = undefined;
			try {
				const outcome = await this.runLowPriorityTask(period, () => this.project(period, invalidationVersion));
				if (this.isStopped() || !this.isProjectionAllowed() || this.configurationGeneration !== generation
					|| this.options.inputBuilder.getInventoryRevision() !== inventoryRevision
					|| (this.invalidationVersions.get(period) ?? 0) !== invalidationVersion) continue;
				if (outcome !== "complete") {
					// 只有本版本第一次遇到正文读取异常时才安排一次补试。
					const retryAt = outcome === "source-read-failed" && incomplete?.version !== invalidationVersion
						? this.now() + this.retryDelayMs : undefined;
					this.incompletePeriods.set(period, { version: invalidationVersion, generation, retryAt });
					this.failedPeriods.delete(period);
					await this.persistCheckpoint();
					continue;
				}
				let completed = false;
				if ((this.invalidationVersions.get(period) ?? 0) === invalidationVersion) {
					this.pendingPeriods.delete(period);
					this.periodPriorities.delete(period);
					completed = true;
				}
				try {
					await this.persistCheckpoint();
				} catch (error) {
					if (completed && (this.invalidationVersions.get(period) ?? 0) === invalidationVersion) {
						this.pendingPeriods.add(period);
						this.periodPriorities.set(period, priority);
					}
					throw error;
				}
				this.failedPeriods.delete(period);
				this.incompletePeriods.delete(period);
				this.lastProjectedAt.set(period, this.now());
				projected += 1;
			} catch (error) {
				if (this.isStopped() || error instanceof MonthlyProjectionStoppedError) break;
				if (error instanceof MonthlyProjectionStaleError) {
					// 新版本已在 pending 中，交给下一轮重建，不记作 I/O 失败或成功冷却。
					this.failedPeriods.delete(period);
					continue;
				}
				this.failedPeriods.add(period);
				failed += 1;
			} finally {
				// 其他月份使共享清单失效时，同月同版本的补试尚未得到有效结果。
				if (incomplete && this.incompletePeriods.get(period) === incomplete && generation === this.configurationGeneration
					&& inventoryRevision !== this.options.inputBuilder.getInventoryRevision()) {
					incomplete.retryAt = retryAtBeforeRun;
				}
				await this.yieldControl();
			}
		}
		return { projected, failed };
	}

	private async project(period: string, invalidationVersion: number): Promise<"complete" | "source-unavailable" | "source-read-failed"> {
		const generation = this.configurationGeneration;
		const inventoryRevision = this.options.inputBuilder.getInventoryRevision();
		let sourcesCurrent = () => true;
		const assertCurrent = () => {
			this.assertRunning();
			if (generation !== this.configurationGeneration || !this.isProjectionAllowed()
				|| inventoryRevision !== this.options.inputBuilder.getInventoryRevision() || !sourcesCurrent()) throw new MonthlyProjectionStaleError();
			if ((this.invalidationVersions.get(period) ?? 0) !== invalidationVersion) throw new MonthlyProjectionStaleError();
		};
		const targetPath = this.options.inputBuilder.getTargetPath(period);
		let outcome: "complete" | "source-unavailable" | "source-read-failed" = "complete";
		await this.enqueuePath(targetPath, async () => {
			assertCurrent();
			const existing = this.app.vault.getAbstractFileByPath(targetPath);
			if (existing !== null && !(existing instanceof TFile)) {
				throw new Error(`Monthly projection target is not a file: ${targetPath}`);
			}
			const assertTarget = (file: TFile | null = existing) => {
				assertCurrent();
				// 文件对象可随目录移动改变路径；同文替换也不能继承旧任务的写权限。
				if ((file !== null && file.path !== targetPath)
					|| this.app.vault.getAbstractFileByPath(targetPath) !== file) throw new MonthlyProjectionStaleError();
			};
			let existingContent: string | null = null;
			if (existing instanceof TFile) {
				existingContent = await this.app.vault.read(existing);
				assertTarget();
				if (!hasKnomoMonthlyArchiveMarker(existingContent)) {
					if (this.options.inputBuilder.isGeneratedDailyPath(targetPath)) throw new Error("Monthly target overlaps a Daily path: " + targetPath);
					this.metadata.delete(period);
					return;
				}
			}
			const runtime = this.createCooperativeRuntime();
			const built = await this.options.inputBuilder.build(period, runtime);
			assertTarget();
			if (built.status === "incomplete") {
				outcome = built.reason;
				return;
			}
			sourcesCurrent = built.isCurrent;
			assertTarget();
			if (existing === null) {
				if (built.observations.length === 0) {
					this.metadata.delete(period);
					return;
				}
				if (this.options.inputBuilder.isGeneratedDailyPath(targetPath)) throw new Error("Monthly target overlaps a Daily path: " + targetPath);
			}
			const preservedMarker = existingContent === null
				? undefined
				: extractLegacyMonthlyArchiveMarker(existingContent) ?? undefined;
			const projection = await buildMonthlyProjection({
				period,
				settings: built.settings,
				observations: built.observations,
				sourceDigest: built.sourceDigest,
				preservedMarker,
			}, undefined, runtime);
			assertTarget();
			if (projection.path !== targetPath) throw new Error("Monthly projection settings changed during build.");
			if (existing instanceof TFile) {
				const currentHash = await sha256Bytes(new Uint8Array(await this.app.vault.readBinary(existing)));
				assertTarget();
				if (currentHash === projection.outputHash) {
					this.metadata.set(period, toMetadata(projection));
					return;
				}
			}
			assertCurrent();
			const opId = `monthly-projection:${period}:${projection.outputHash}`;
			this.options.selfWriteTracker.mark(targetPath, {
				opId,
				path: targetPath,
				reason: "monthly_projection",
				writtenAt: this.now(),
				expiresAt: this.now() + 10_000,
				expectedHash: projection.outputHash,
			});
			try {
				let file: TFile;
				if (existing instanceof TFile) {
					let skippedUnmarked = false;
					let changedTarget = false;
					assertTarget();
					await this.app.vault.process(existing, (currentContent) => {
						assertTarget();
						if (!hasKnomoMonthlyArchiveMarker(currentContent)) {
							skippedUnmarked = true;
							return currentContent;
						}
						if (currentContent !== existingContent) {
							changedTarget = true;
							return currentContent;
						}
						return currentContent === projection.content ? currentContent : projection.content;
					});
					assertTarget();
					if (skippedUnmarked) {
						this.options.selfWriteTracker.discard(targetPath, opId);
						this.metadata.delete(period);
						return;
					}
					if (changedTarget) throw new Error("Monthly projection target changed during commit.");
					file = existing;
				} else {
					const parentFolder = getParentFolderPath(targetPath);
					assertCurrent();
					if (parentFolder !== null) await ensureFolder(this.app, parentFolder);
					assertTarget();
					if (this.options.inputBuilder.isGeneratedDailyPath(targetPath)) throw new Error("Monthly target overlaps a Daily path: " + targetPath);
					file = await this.app.vault.create(targetPath, projection.content);
				}
				assertTarget(file);
				const outputHash = await sha256Bytes(new Uint8Array(await this.app.vault.readBinary(file)));
				assertTarget(file);
				if (outputHash !== projection.outputHash) throw new Error("Monthly projection output verification failed.");
				this.metadata.set(period, toMetadata(projection));
			} catch (error) {
				this.options.selfWriteTracker.discard(targetPath, opId);
				if (error instanceof MonthlyProjectionStaleError) throw error;
				const racedFile = this.app.vault.getAbstractFileByPath(targetPath);
				if (existing === null && racedFile instanceof TFile) {
					const racedContent = await this.app.vault.read(racedFile);
					if (!hasKnomoMonthlyArchiveMarker(racedContent)) {
						this.metadata.delete(period);
						return;
					}
				}
				throw error;
			}
		});
		return outcome;
	}

	private async handleMonthlyFileChanged(file: unknown): Promise<void> {
		if (!(file instanceof TFile)) return;
		const period = this.options.inputBuilder.getMonthlyPeriod(file.path);
		if (period === null) return;
		try {
			const hash = await sha256Bytes(new Uint8Array(await this.app.vault.readBinary(file)));
			if (this.options.selfWriteTracker.consumeByExpectedHash(file.path, hash) !== null) return;
		} catch {
			// 无法读取的 Monthly 仍视为 stale，由下一次 projection 恢复。
		}
		await this.invalidatePeriods([period]);
	}

	private async handleFileChanged(file: unknown): Promise<void> {
		if (!(file instanceof TFile)) return;
		if (this.options.inputBuilder.getMonthlyPeriod(file.path) !== null) {
			await this.handleMonthlyFileChanged(file);
			return;
		}
		if (!this.options.inputBuilder.usesSharedInventory()) await this.invalidateChangedPeriods(await this.options.inputBuilder.updateDailyFile(file));
	}

	private async handleFileDeleted(file: unknown): Promise<void> {
		if (!(file instanceof TFile)) return;
		const monthlyPeriod = this.options.inputBuilder.getMonthlyPeriod(file.path);
		const dailyPeriods = this.options.inputBuilder.usesSharedInventory() ? [] : await this.options.inputBuilder.removeDailyPath(file.path);
		await this.invalidateChangedPeriods([
			...(monthlyPeriod === null ? [] : [monthlyPeriod]),
			...dailyPeriods,
		]);
	}

	private async handleFileRenamed(file: unknown, oldPath: string): Promise<void> {
		const oldMonthlyPeriod = this.options.inputBuilder.getMonthlyPeriod(oldPath);
		const oldDailyPeriods = this.options.inputBuilder.usesSharedInventory() ? [] : await this.options.inputBuilder.removeDailyPath(oldPath);
		await this.invalidateChangedPeriods([
			...(oldMonthlyPeriod === null ? [] : [oldMonthlyPeriod]),
			...oldDailyPeriods,
		]);
		await this.handleFileChanged(file);
	}

	private enqueuePath(path: string, action: () => Promise<void>): Promise<void> {
		const previous = this.pathQueues.get(path) ?? Promise.resolve();
		const current = previous.catch(() => undefined).then(action).finally(() => {
			if (this.pathQueues.get(path) === current) this.pathQueues.delete(path);
		});
		this.pathQueues.set(path, current);
		return current;
	}

	private markPending(period: string, priority: number): void {
		this.incompletePeriods.delete(period);
		this.pendingPeriods.add(period);
		this.periodPriorities.set(period, Math.min(priority, this.periodPriorities.get(period) ?? priority));
		this.invalidationVersions.set(period, (this.invalidationVersions.get(period) ?? 0) + 1);
	}

	private discoverHistoricalPeriods(fallbackToDaily: boolean, verifyStartup = false, saveDiscovery = true): Promise<void> {
		const configuration = this.configuration;
		if (configuration === null) return Promise.resolve();
		if (this.historicalDiscovery?.configuration === configuration) {
			this.historicalDiscovery.fallbackToDaily ||= fallbackToDaily;
			return this.historicalDiscovery.promise;
		}
		const discovery: NonNullable<MonthlyProjectionCoordinator["historicalDiscovery"]> = {
			configuration,
			inventoryRevision: this.options.inputBuilder.getInventoryRevision(),
			startupCandidates: verifyStartup ? new Set([...configuration.dailyPeriods, ...this.metadata.keys()]) : null,
			fallbackToDaily,
			promise: Promise.resolve().then(() => this.scanHistoricalPeriods(
				configuration, discovery.startupCandidates, saveDiscovery, () => discovery.fallbackToDaily, discovery.inventoryRevision,
			)).catch(error => {
				if (!this.isProjectionAllowed()) this.projectionAllowed = false;
				if (!this.isStopped() && !(error instanceof MonthlyProjectionStaleError)) throw error;
			}).finally(() => {
				if (this.historicalDiscovery === discovery) this.historicalDiscovery = null;
			}),
		};
		this.historicalDiscovery = discovery;
		return discovery.promise;
	}

	private async scanHistoricalPeriods(
		configuration: MonthlyProjectionConfigurationSnapshot, startupCandidates: Set<string> | null,
		saveDiscovery: boolean, fallbackToDaily: () => boolean, inventoryRevision: number,
	): Promise<void> {
		const assertCurrent = () => {
			this.assertRunning();
			if (this.configuration !== configuration || !this.isProjectionAllowed()
				|| inventoryRevision !== this.options.inputBuilder.getInventoryRevision()) throw new MonthlyProjectionStaleError();
		};
		assertCurrent();
		const currentPeriod = this.getCurrentPeriod();
		const metadataAtStart = new Map(this.metadata);
		// Catalog 文件头可能仍匹配；独立的启动清单也覆盖离线新增或移除的整月。
		const candidates = startupCandidates ?? new Set<string>();
		if (startupCandidates !== null && this.options.inputBuilder.usesSharedInventory()) {
			for (const period of await this.options.inputBuilder.listDailyPeriods()) candidates.add(period);
			assertCurrent();
		}
		for (const period of this.options.inputBuilder.listMonthlyCandidatePeriods()) candidates.add(period);
		const incomplete: string[] = [];
		const versions = new Map(this.invalidationVersions);
		const needsCheck = (period: string) => this.configuration === configuration
			&& inventoryRevision === this.options.inputBuilder.getInventoryRevision() && !this.pendingPeriods.has(period)
			&& this.metadata.get(period) === metadataAtStart.get(period)
			&& this.invalidationVersions.get(period) === versions.get(period);
		const checkPeriod = async (period: string) => {
			assertCurrent();
			if (!needsCheck(period)) {
				startupCandidates?.delete(period);
				return;
			}
			const changed = await this.verifyArchivePeriod(
				period, metadataAtStart.get(period), () => needsCheck(period), startupCandidates,
			);
			assertCurrent();
			if (!changed || !needsCheck(period)) return;
			if (period === currentPeriod) await this.invalidatePeriods([period]);
			else incomplete.push(period);
		};
		if (candidates.has(currentPeriod) && startupCandidates !== null) await checkPeriod(currentPeriod);
		candidates.delete(currentPeriod);
		for (const period of [...candidates].sort().reverse()) await checkPeriod(period);

		let complete = true;
		if (startupCandidates === null) {
			let sourcePeriods: string[] = [];
			try {
				sourcePeriods = await (this.options.inputBuilder.usesSharedInventory() ? this.options.inputBuilder.listDailyPeriods()
					: this.options.listCatalogPeriods?.() ?? this.options.inputBuilder.listDailyPeriods());
			} catch {
				if (fallbackToDaily()) sourcePeriods = await this.options.inputBuilder.listDailyPeriods();
				else complete = false;
			}
			for (const period of sourcePeriods) {
				if (period !== currentPeriod && !candidates.has(period) && needsCheck(period)) incomplete.push(period);
			}
		}
		assertCurrent();
		this.discoveryPending = !complete;
		const changedPeriods = incomplete.filter(needsCheck);
		if (changedPeriods.length > 0) await this.invalidatePeriods(changedPeriods, MONTHLY_NORMAL_PRIORITY);
		else if (saveDiscovery) await this.persistCheckpoint();
		this.notifyStateChanged();
	}

	private verifyArchivePeriod(
		period: string, expected: MonthlyProjectionMetadata | undefined, needsCheck: () => boolean,
		startupCandidates: Set<string> | null = null,
	): Promise<boolean> {
		const assertCurrent = () => {
			this.assertRunning();
			if (!this.isProjectionAllowed() || !needsCheck()) throw new MonthlyProjectionStaleError();
		};
		const priority = period === this.getCurrentPeriod() ? MONTHLY_URGENT_PRIORITY : MONTHLY_NORMAL_PRIORITY;
		return this.runLowPriorityTask(period, async () => {
			// 排队等待期间的 Catalog 补发现由同一轮读取覆盖。
			startupCandidates?.delete(period);
			if (!needsCheck()) return false;
			assertCurrent();
			const changed = await this.checkArchivePeriod(period, expected, assertCurrent);
			return changed && this.isProjectionAllowed();
		}, priority);
	}

	private async checkArchivePeriod(
		period: string, expected: MonthlyProjectionMetadata | undefined, assertCurrent: () => void,
	): Promise<boolean> {
		const path = this.options.inputBuilder.getTargetPath(period);
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!(file instanceof TFile)) return true;
		const { mtime, size } = file.stat;
		const targetIsCurrent = () => file.path === path && this.app.vault.getAbstractFileByPath(path) === file
			&& file.stat.mtime === mtime && file.stat.size === size;
		try {
			const bytes = new Uint8Array(await this.app.vault.readBinary(file));
			assertCurrent();
			if (!targetIsCurrent()) return true;
			if (!hasKnomoMonthlyArchiveMarker(new TextDecoder().decode(bytes))) return false;
			if (expected === undefined || await sha256Bytes(bytes) !== expected.outputHash) return true;
			const sourceDigest = await this.options.inputBuilder.readSourceDigest(period, this.createCooperativeRuntime(), assertCurrent);
			assertCurrent();
			return sourceDigest !== expected.sourceDigest || !targetIsCurrent();
		} catch (error) {
			// 读取或校验失败交给原投影路径安全重试；被新事件取代的结果由外层版本检查丢弃。
			if (error instanceof MonthlyProjectionStoppedError) throw error;
			return true;
		}
	}

	private async loadCheckpoint(): Promise<MonthlyProjectionCheckpoint | null> {
		const checkpoint = await this.options.checkpointStore?.getMeta<unknown>(MONTHLY_PROJECTION_CHECKPOINT_META_KEY) ?? null;
		return isMonthlyProjectionCheckpoint(checkpoint) ? checkpoint : null;
	}

	private restoreCheckpoint(checkpoint: MonthlyProjectionCheckpoint): void {
		this.metadata.clear();
		// 读 checkpoint 期间收到的失效仍保留，只将存储中的待处理月份并入。
		for (const item of checkpoint.pending) {
			this.pendingPeriods.add(item.period);
			this.periodPriorities.set(item.period, Math.min(this.periodPriorities.get(item.period) ?? item.priority, item.priority));
			this.invalidationVersions.set(item.period, Math.max(this.invalidationVersions.get(item.period) ?? 0, item.invalidationVersion));
			this.incompletePeriods.delete(item.period);
		}
		for (const [period, value] of Object.entries(checkpoint.metadata)) {
			this.metadata.set(period, value);
		}
		this.discoveryPending = checkpoint.discoveryPending;
	}

	private persistCheckpoint(): Promise<void> {
		if (this.isStopped() || this.options.checkpointStore === undefined || this.configuration === null) return Promise.resolve();
		const write = this.checkpointQueue.catch(() => undefined).then(async () => {
			if (this.isStopped() || this.configuration === null) return;
			const checkpoint: MonthlyProjectionCheckpoint = {
				dailyScopeKey: this.configuration.dailyScopeKey,
				renderFingerprint: this.configuration.renderFingerprint,
				discoveryPending: this.discoveryPending,
				pending: this.getPendingPeriodsInPriorityOrder().map((period) => ({
					period,
					priority: this.periodPriorities.get(period) ?? MONTHLY_NORMAL_PRIORITY,
					invalidationVersion: this.invalidationVersions.get(period) ?? 0,
				})),
				metadata: Object.fromEntries([...this.metadata.entries()].sort(([left], [right]) => left.localeCompare(right))),
			};
			if (this.isStopped()) return;
			await this.options.checkpointStore?.setMeta(MONTHLY_PROJECTION_CHECKPOINT_META_KEY, checkpoint, this.options.workQueue?.signal);
		});
		this.checkpointQueue = write;
		return write;
	}

	private assertRunning(): void {
		if (this.isStopped()) throw new MonthlyProjectionStoppedError();
	}

	private isStopped(): boolean {
		return this.stopped || this.options.workQueue?.signal.aborted === true;
	}

	private getPendingPeriodsInPriorityOrder(): string[] {
		const currentPeriod = this.getCurrentPeriod();
		return [...this.pendingPeriods].sort((left, right) => {
			const priorityDifference = (this.periodPriorities.get(left) ?? MONTHLY_NORMAL_PRIORITY)
				- (this.periodPriorities.get(right) ?? MONTHLY_NORMAL_PRIORITY);
			if (priorityDifference !== 0) return priorityDifference;
			if (left === currentPeriod) return -1;
			if (right === currentPeriod) return 1;
			return right.localeCompare(left);
		});
	}

	private runLowPriorityTask<T>(period: string, action: () => Promise<T>, periodPriority = this.periodPriorities.get(period)): Promise<T> {
		const priority = periodPriority === MONTHLY_URGENT_PRIORITY
			? MONTHLY_CHANGED_WORK_PRIORITY
			: MONTHLY_HISTORY_WORK_PRIORITY;
		return this.options.workQueue?.run(priority, action) ?? action();
	}

	private createCooperativeRuntime(): CooperativeTaskRuntime {
		return {
			sliceBudgetMs: this.sliceBudgetMs,
			yieldControl: () => this.yieldSlice(),
		};
	}

	private async yieldSlice(): Promise<void> {
		this.assertRunning();
		await this.yieldControl();
		this.assertRunning();
	}

	private yieldControl(): Promise<void> {
		if (this.options.yieldControl !== undefined) return this.options.yieldControl();
		if (this.isStopped()) return Promise.resolve();
		return new Promise<void>((resolve) => {
			this.app.workspace.containerEl.win.setTimeout(resolve, 0);
		});
	}

	private getCurrentPeriod(): string {
		if (this.options.currentPeriod !== undefined) return this.options.currentPeriod();
		const today = new Date();
		return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}`;
	}

	private scheduleRun(delay = this.debounceMs): void {
		if (this.isStopped() || this.configuration === null || !this.isProjectionAllowed()) return;
		const win = this.app.workspace.containerEl.win;
		this.clearRunTimer();
		this.timer = win.setTimeout(() => {
			this.timer = null;
			void this.runBackground(() => this.run());
		}, delay);
	}

	private async runBackground(action: () => Promise<unknown>): Promise<void> {
		if (this.isStopped()) return;
		try {
			if (!this.isProjectionAllowed()) {
				// 不读取未知配置；恢复后从完整 inventory 和现有投影补齐漏掉的事件。
				this.projectionAllowed = false;
				this.reconciliationVersion++;
				this.configurationGeneration++;
				this.backgroundFailed = false;
				this.notifyStateChanged();
				return;
			}
			await action();
		} catch (error) {
			if (this.isStopped() || error instanceof MonthlyProjectionStoppedError || error instanceof MonthlyProjectionStaleError) return;
			this.reconciliationVersion++;
			this.configurationGeneration++;
			const failed = this.isProjectionAllowed();
			if (failed && !this.backgroundFailed) logContinuationFailure("monthly", "background", error);
			this.backgroundFailed = failed;
			this.notifyStateChanged();
			this.scheduleRun(this.retryDelayMs);
		}
	}

	private async reconcileMissedChanges(): Promise<void> {
		if (this.reconciliationVersion === this.reconciledVersion || this.configuration === null || !this.isProjectionAllowed()) return;
		const version = this.reconciliationVersion;
		const generation = this.configurationGeneration;
		await this.options.inputBuilder.initializeInventory(true);
		const current = await this.options.inputBuilder.getConfigurationSnapshot();
		const owned = await this.options.inputBuilder.listOwnedMonthlyPeriods();
		this.assertRunning();
		if (generation !== this.configurationGeneration || !this.isProjectionAllowed()) throw new MonthlyProjectionStaleError();
		await this.invalidatePeriods([...this.configuration.dailyPeriods, ...current.dailyPeriods, ...owned, this.getCurrentPeriod()]);
		this.assertRunning();
		if (generation !== this.configurationGeneration || !this.isProjectionAllowed()) throw new MonthlyProjectionStaleError();
		this.reconciledVersion = version;
		this.backgroundFailed = false;
	}

	private isProjectionAllowed(): boolean {
		return this.options.isProjectionAllowed?.() ?? true;
	}

	private schedulePendingRun(afterFailure = false): void {
		const now = this.now();
		let regularDelay = this.debounceMs;
		let regularPending = false;
		let readRetryDelay = Number.POSITIVE_INFINITY;
		for (const period of this.pendingPeriods) {
			const lastProjected = this.lastProjectedAt.get(period);
			const cooldown = lastProjected === undefined ? 0 : this.cooldownMs - Math.max(0, now - lastProjected);
			const incomplete = this.incompletePeriods.get(period);
			if (!incomplete) {
				regularPending = true;
				regularDelay = Math.max(regularDelay, cooldown);
			} else if (incomplete.generation === this.configurationGeneration && incomplete.retryAt !== undefined) {
				readRetryDelay = Math.min(readRetryDelay, Math.max(0, cooldown, incomplete.retryAt - now));
			}
		}
		if (regularPending) readRetryDelay = Math.min(readRetryDelay, afterFailure ? this.retryDelayMs : regularDelay);
		if (Number.isFinite(readRetryDelay)) this.scheduleRun(readRetryDelay);
	}

	private clearRunTimer(): void {
		if (this.timer !== null) this.app.workspace.containerEl.win.clearTimeout(this.timer);
		this.timer = null;
	}

	private notifyStateChanged(): void {
		if (this.isStopped()) return;
		try {
			this.options.onStateChanged?.();
		} catch {
			// 状态提示刷新失败不影响 Monthly projection 主流程。
		}
	}

	private stop(): void {
		this.stopped = true;
		this.clearRunTimer();
		this.pathQueues.clear();
	}
}

function toMetadata(projection: Awaited<ReturnType<typeof buildMonthlyProjection>>): MonthlyProjectionMetadata {
	return {
		sourceDigest: projection.sourceDigest,
		outputHash: projection.outputHash,
	};
}

function isMonthlyProjectionCheckpoint(value: unknown): value is MonthlyProjectionCheckpoint {
	if (typeof value !== "object" || value === null) return false;
	const checkpoint = value as Partial<MonthlyProjectionCheckpoint>;
	return typeof checkpoint.dailyScopeKey === "string"
		&& typeof checkpoint.renderFingerprint === "string"
		&& typeof checkpoint.discoveryPending === "boolean"
		&& Array.isArray(checkpoint.pending)
		&& checkpoint.pending.every((item) => typeof item === "object"
			&& item !== null
			&& typeof (item as { period?: unknown }).period === "string"
			&& /^\d{4}-(?:0[1-9]|1[0-2])$/u.test((item as { period: string }).period)
			&& typeof (item as { priority?: unknown }).priority === "number"
			&& typeof (item as { invalidationVersion?: unknown }).invalidationVersion === "number")
		&& typeof checkpoint.metadata === "object"
		&& checkpoint.metadata !== null
		&& Object.entries(checkpoint.metadata).every(([period, value]) =>
			/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(period) && typeof value === "object" && value !== null
			&& typeof value.sourceDigest === "string" && typeof value.outputHash === "string");
}

class MonthlyProjectionStoppedError extends Error {}
class MonthlyProjectionStaleError extends Error {}
