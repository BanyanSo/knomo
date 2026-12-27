import type { TrashMemoItem } from "../types/trash";
import type { IndependentTrashService } from "./IndependentTrashService";
import { t } from "../i18n";
import type { App, TFile } from "obsidian";
import { KnomoMutationBarrier } from "./KnomoMutationBarrier";
import { isExternalFile, isVaultFile } from "../utils/vault";

import type { CatalogRefreshResult, ObservationHandle } from "../types/catalog";
import type {
	DailyMutationResult,
	CatalogMemoItem,
	CatalogScanSnapshot,
	MemoSaveOperation,
	MemoSaveResult,
	MemoRestoreResult,
	MonthlyProjectionState,
	MutationFollowUpState,
} from "../types/catalogView";
import type {
	MarkdownMutationResult,
	MarkdownMutationService as MarkdownMutationContract,
} from "../types/memoOperations";
import type { KnomoCurrentConfigStatus } from "../types/knomoConfig";
import type { KnomoSettingsLoadStatus } from "../types/settings";
import type { KnomoStartupBootstrapSnapshot } from "./KnomoStartupBootstrapService";
import { formatDatePart } from "../utils/date";
import { withCreatedAtAlias } from "../utils/references";
import { extractTimeBuoyDates } from "../utils/timeBuoyParser";
import { CatalogDiscoveryInvalidatedError, CatalogReadService, type CatalogReadServiceOptions } from "./CatalogReadService";
import { logContinuationFailure } from "../utils/continuationDiagnostics";
import type { MemoCatalogService } from "./MemoCatalogService";
import { LocalMemoReviewStore } from "./LocalMemoReviewStore";

export interface MemoCommandServiceOptions {
	isActiveDailyPath?: (path: string) => boolean;
	getTrashService?: () => IndependentTrashService;
	getDailyPathForDate?: (logicalDate: string) => Promise<string>;
	refreshCatalogPaths: (paths: readonly string[]) => Promise<void>;
	refreshLocalCatalog: () => Promise<CatalogRefreshResult>;
	getProjectionState?: () => MonthlyProjectionState;
	getMemoTimeFormat: () => "HH:mm" | "HH:mm:ss";
	rebuildLocalCatalog: () => Promise<void>;
	getCurrentConfigurationStatus?: () => KnomoCurrentConfigStatus;
	getSettingsStatus?: () => KnomoSettingsLoadStatus;
	isDailyConfigurationComplete?: () => boolean;
	getScanSnapshot?: () => CatalogScanSnapshot;
	captureDefaultFeedInventory?: CatalogReadServiceOptions["captureDefaultFeedInventory"];
	canReadDefaultFeedFile?: CatalogReadServiceOptions["canReadDefaultFeedFile"];
	getStartupBootstrapSnapshot?: () => KnomoStartupBootstrapSnapshot;
	now?: () => Date;
	random?: () => number;
}

export interface MemoReferenceResult extends MutationFollowUpState {
	text: string;
}

export class MemoCommandService {
	private readonly mutationBarrier = new KnomoMutationBarrier();
	private readonly now: () => Date;
	private readonly readService: CatalogReadService;

	constructor(
		private readonly app: App,
		catalog: MemoCatalogService,
		private readonly options: MemoCommandServiceOptions,
		private readonly markdownMutations: MarkdownMutationContract,
	) {
		this.now = options.now ?? (() => new Date());
		this.createInternal = this.mutationBarrier.wrap(this.createInternal.bind(this));
		this.editInternal = this.mutationBarrier.wrap(this.editInternal.bind(this));
		this.toggleTask = this.mutationBarrier.wrap(this.toggleTask.bind(this));
		this.delete = this.mutationBarrier.wrap(this.delete.bind(this));
		this.restore = this.mutationBarrier.wrap(this.restore.bind(this));
		this.purge = this.mutationBarrier.wrap(this.purge.bind(this));
		this.clearTrash = this.mutationBarrier.wrap(this.clearTrash.bind(this));
		this.createReferenceText = this.mutationBarrier.wrap(this.createReferenceText.bind(this));
		this.recordReview = this.mutationBarrier.wrap(this.recordReview.bind(this));
		this.readService = new CatalogReadService({
			relations: {
				resolvePath: (path, sourcePath) => {
					const source = app.vault.getAbstractFileByPath(sourcePath);
					const resolved = app.metadataCache.getFirstLinkpathDest(path, sourcePath);
					return { path: resolved !== null && !isExternalFile(resolved) ? resolved.path : null,
						pending: !isVaultFile(source) || app.metadataCache.getFileCache(source) === null };
				},
				isFileCurrent: file => {
					const current = app.vault.getAbstractFileByPath(file.sourcePath);
					return (options.isActiveDailyPath?.(file.sourcePath) ?? true) && isVaultFile(current) && current.stat.mtime === file.mtime && current.stat.size === file.size;
				},
			},
			reviews: new LocalMemoReviewStore(app),
			catalog,
			requestObservationScan: async () => { await options.refreshLocalCatalog(); },
			getProjectionState: options.getProjectionState,
			getCurrentConfigurationStatus: options.getCurrentConfigurationStatus,
			getSettingsStatus: options.getSettingsStatus,
			isDailyConfigurationComplete: options.isDailyConfigurationComplete,
			getScanSnapshot: options.getScanSnapshot,
			captureDefaultFeedInventory: options.captureDefaultFeedInventory,
			canReadDefaultFeedFile: options.canReadDefaultFeedFile,
			getStartupBootstrapSnapshot: options.getStartupBootstrapSnapshot,
			now: options.now,
			random: options.random,
		});
	}

	getReadService(): CatalogReadService {
		return this.readService;
	}

	runWithMutationsPaused<T>(action: () => Promise<T>): Promise<T> {
		return this.mutationBarrier.runPaused(action);
	}

	runDailyMutation<T>(action: () => Promise<T>): Promise<T> {
		return this.mutationBarrier.run(action);
	}

	async rebuildLocalCatalog(): Promise<void> {
		await this.options.rebuildLocalCatalog();
	}

	async refreshLocalCatalog(): Promise<CatalogRefreshResult> {
		return this.options.refreshLocalCatalog();
	}

	startCreate(contentInput: string, validateImageSource?: (sourcePath: string) => void): MemoSaveOperation {
		return this.startSaveOperation((onDailyCommitted) => this.createInternal(
			contentInput,
			onDailyCommitted,
			validateImageSource,
		));
	}

	async create(contentInput: string): Promise<MemoSaveResult> {
		return this.createInternal(contentInput);
	}

	private async createInternal(
		contentInput: string,
		onDailyCommitted?: (diskConfirmed?: boolean) => void,
		validateImageSource?: (sourcePath: string) => void,
	): Promise<MemoSaveResult> {
		const content = normalizeMemoInput(contentInput);
		if (content.trim().length === 0) throw new Error("Memo content is empty.");
		const createdAt = this.now();
		const logicalDate = formatDatePart(createdAt);
		const result = await this.markdownMutations.create({
			content,
			targetLogicalDate: logicalDate,
			createdAt,
			onDailyCommitted,
			validateImageSource,
		});
		return this.finishMarkdownSavedMemo(result, result.observation?.timeBuoyDates ?? []);
	}

	startEdit(item: CatalogMemoItem, contentInput: string, validateImageSource?: (sourcePath: string) => void): MemoSaveOperation {
		return this.startSaveOperation((onDailyCommitted) => this.editInternal(item, contentInput, onDailyCommitted, validateImageSource));
	}

	async edit(item: CatalogMemoItem, contentInput: string): Promise<MemoSaveResult> {
		return this.editInternal(item, contentInput);
	}

	private async editInternal(
		item: CatalogMemoItem,
		contentInput: string,
		onDailyCommitted?: (diskConfirmed?: boolean) => void,
		validateImageSource?: (sourcePath: string) => void,
	): Promise<MemoSaveResult> {
		const content = normalizeMemoInput(contentInput);
		if (content.trim().length === 0) throw new Error("Memo content is empty.");
		const result = await this.markdownMutations.edit({
			observation: item.observationHandle,
			content,
			onDailyCommitted,
			validateImageSource,
		});
		return this.finishMarkdownSavedMemo(result, extractTimeBuoyDates(content));
	}

	async toggleTask(item: CatalogMemoItem, taskIndex: number, checked: boolean): Promise<MemoSaveResult> {
		const result = await this.markdownMutations.toggleTask({
			observation: item.observationHandle,
			taskIndex,
			checked,
		});
		return this.finishMarkdownSavedMemo(result, result.observation?.timeBuoyDates ?? item.timeBuoyDates);
	}

	async delete(item: CatalogMemoItem): Promise<DailyMutationResult> {
		const result = await this.requireTrashService().delete(item.observationHandle);
		return { status: "saved", localRefreshPending: result.catalogUpdatePending };
	}

	isRestoreCleanupPending(item: TrashMemoItem): boolean {
		return this.requireTrashService().isRestoreCleanupPending(item.snapshotId);
	}

	async restore(item: TrashMemoItem): Promise<MemoRestoreResult> {
		const result = await this.requireTrashService().restore({ snapshotId: item.snapshotId, deletedAt: item.deletedAt,
			sourcePath: item.sourcePath, logicalDate: item.logicalDate, section: item.section, rawBlock: item.rawBlock });
		const memo = result.observation === null ? null : await this.findMemoByObservation(result.observation).catch(error => {
			if (!(error instanceof CatalogDiscoveryInvalidatedError)) logContinuationFailure("restore", "readback", error);
			return null;
		});
		return { status: "saved", memo, timeBuoyDates: memo?.timeBuoyDates ?? [],
			localRefreshPending: result.catalogUpdatePending || memo === null,
			cleanupPending: result.state === "restored_cleanup_pending", message: result.message };
	}

	async purge(item: TrashMemoItem): Promise<void> {
		return this.requireTrashService().purge({ snapshotId: item.snapshotId, deletedAt: item.deletedAt,
			sourcePath: item.sourcePath, logicalDate: item.logicalDate, section: item.section, rawBlock: item.rawBlock });
	}

	async clearTrash(): Promise<void> { await this.requireTrashService().clear(); }

	private requireTrashService(): IndependentTrashService {
		if (!this.options.getTrashService) throw new Error("Trash unavailable.");
		return this.options.getTrashService();
	}

	async createReferenceText(item: CatalogMemoItem, sourcePath = ""): Promise<MemoReferenceResult> {
		const file = this.getFile(item.sourcePath);
		const anchored = await this.markdownMutations.createBlockReference({
			observation: item.observationHandle,
			sourcePath,
		});
		const saved = await this.finishMarkdownSavedMemo(
			anchored,
			anchored.observation?.timeBuoyDates ?? item.timeBuoyDates,
		);
		const link = this.app.fileManager.generateMarkdownLink(file, sourcePath, `#^${anchored.blockId}`);
		return {
			text: withCreatedAtAlias(link, `${item.observation.logicalDate}T${item.observation.time}`),
			localRefreshPending: saved.localRefreshPending,
		};
	}

	async recordReview(item: CatalogMemoItem): Promise<void> {
		await this.readService.recordReview(item);
	}

	private async finishMarkdownSavedMemo(
		input: MarkdownMutationResult,
		timeBuoyDates: readonly string[],
	): Promise<MemoSaveResult> {
		let localRefreshPending = input.catalogUpdatePending;
		let memo: CatalogMemoItem | null = null;
		if (!localRefreshPending && input.observation !== null) {
			try {
				memo = await this.findMemoByObservation(input.observation);
			} catch (error) {
				if (!(error instanceof CatalogDiscoveryInvalidatedError)) logContinuationFailure("save", "readback", error);
				localRefreshPending = true;
			}
		}
		if (input.observation !== null && memo === null) localRefreshPending = true;
		return {
			status: "saved",
			memo,
			timeBuoyDates: [...(memo?.timeBuoyDates ?? timeBuoyDates)],
			localRefreshPending,
		};
	}

	private startSaveOperation(
		action: (onDailyCommitted: (diskConfirmed?: boolean) => void) => Promise<MemoSaveResult>,
	): MemoSaveOperation {
		let committed = false;
		let resolveCommitted: () => void = () => undefined;
		let rejectCommitted: (error: unknown) => void = () => undefined;
		const dailyCommitted = new Promise<void>((resolve, reject) => {
			resolveCommitted = resolve;
			rejectCommitted = reject;
		});
		const markCommitted = (diskConfirmed = true): void => {
			if (committed) return;
			committed = true;
			if (diskConfirmed) resolveCommitted();
			else rejectCommitted(new Error(t("composer.draftUnconfirmed")));
		};
		const settled = Promise.resolve()
			.then(() => action(markCommitted))
			.then((result) => {
				// 兼容只实现最终结果的测试替身；真实链路会在 Daily 提交点先触发。
				markCommitted();
				return result;
			})
			.catch((error: unknown) => {
				if (!committed) rejectCommitted(error);
				throw error;
			});
		// 阶段 Promise 允许调用方只观察其中一个，不产生未处理拒绝。
		void dailyCommitted.catch(() => undefined);
		void settled.catch(() => undefined);
		return { dailyCommitted, settled };
	}

	private async findMemoByObservation(observation: ObservationHandle): Promise<CatalogMemoItem | null> {
		const { sourcePath, sourceRevision, startLine, endLine, rawBlockHash } = observation;
		const items = await this.readService.readMemoItems([{ sourcePath, sourceRevision, startLine, endLine, rawBlockHash }]);
		return items[0] ?? null;
	}

	private getFile(path: string): TFile {
		const file = this.app.vault.getAbstractFileByPath(path);
		if (!isVaultFile(file)) throw new Error(`Daily file is unavailable: ${path}`);
		return file;
	}
}

function normalizeMemoInput(input: string): string {
	return input.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}
