import { FavoriteStore } from "./services/FavoriteStore";
import { FavoriteService } from "./services/FavoriteService";
import type { DailyAnchorSource } from "./services/DailyMemoAnchor";
import { initializeCatalogRuntime } from "./services/CatalogStartup";
import { getLanguage, Notice, Platform, Plugin, TFolder, Vault, View } from "obsidian";
import type { WorkspaceLeaf } from "obsidian";

import { KNOMO_NAVIGATOR_VIEW_TYPE, KNOMO_QUICK_FILTER_VIEW_TYPE, KNOMO_VIEW_TYPE } from "./constants";
import { AttachmentService } from "./services/AttachmentService";
import {
	CATALOG_SCANNER_ENABLED,
	CatalogIndexCoordinator,
	createCatalogDatabaseName,
} from "./services/CatalogIndexCoordinator";
import { DailyNoteService } from "./services/DailyNoteService";
import { buildDailyInventoryScopeKey, DailyInventoryIndex } from "./services/DailyInventoryIndex";
import { DailyNotesProvider } from "./services/DailyNotesProvider";
import { DiaryMemoParser } from "./services/DiaryMemoParser";
import { DailyMemoWriteGateway } from "./services/DailyMemoWriteGateway";
import { toParsedCatalogMemoItem } from "./services/CatalogReadService";
import { createCatalogCapabilities } from "./services/MemoCapabilityModel";
import type { CatalogReadService } from "./services/CatalogReadService";
import type { CatalogScanSnapshot } from "./types/catalogView";
import {
	MONTHLY_PROJECTION_CHECKPOINT_META_KEY,
	MonthlyProjectionCoordinator,
} from "./services/MonthlyProjectionCoordinator";
import { hasKnomoMonthlyArchiveMarker } from "./services/MonthlyProjection";
import { MonthlyProjectionInputBuilder } from "./services/MonthlyProjectionInputBuilder";
import { IndexedDbMemoCatalogStore } from "./services/IndexedDbMemoCatalogStore";
import { KnomoCurrentConfigService } from "./services/KnomoCurrentConfigService";
import { KnomoStartupBootstrapService } from "./services/KnomoStartupBootstrapService";
import { IndependentTrashService } from "./services/IndependentTrashService";
import { TrashSnapshotStore } from "./services/TrashSnapshotStore";
import { showKnomoConfirmModal } from "./ui/KnomoConfirmModal";
import { createClearTrashAction } from "./ui/clearTrashAction";
import { LowPriorityWorkQueue } from "./services/LowPriorityWorkQueue";
import { MemoCatalogService } from "./services/MemoCatalogService";
import { MemoCommandService } from "./services/MemoCommandService";
import { MarkdownMutationService, type MarkdownCatalogCommitInput } from "./services/MarkdownMutationService";
import type { ConfirmedDailyMemoPresentation, DailyMemoPresentationChange } from "./services/DailyMemoPresentationChange";
import { FallbackMemoCatalogStore, InMemoryMemoCatalogStore } from "./services/MemoCatalogStore";
import { ObsidianExcludeService } from "./services/ObsidianExcludeService";
import { PluginDataStore } from "./services/PluginDataStore";
import { BeaconService, BeaconSourceUnavailableError, BeaconSourceUnlocatedError } from "./services/BeaconService";
import { sha256Bytes } from "./utils/sha256";
import { SelfWriteTracker } from "./services/SelfWriteTracker";
import { SettingsService } from "./services/SettingsService";
import { ShuffleDayService } from "./services/ShuffleDayService";
import { ViewRefreshScheduler } from "./services/ViewRefreshScheduler";
import { VaultTagIndex } from "./services/VaultTagIndex";
import { KNOMO_LOGO_ICON, registerKnomoIcons } from "./icons";
import { t } from "./i18n";
import { isExternalFile, isVaultFile } from "./utils/vault";
import { logContinuationFailure } from "./utils/continuationDiagnostics";
import { KnomoSettingTab } from "./ui/KnomoSettingTab";
import { MobileNavbarCompactController } from "./ui/MobileNavbarCompactController";
import { isNativeMobileChrome, observeNativeMobileChrome } from "./ui/MobileNativeEnvironment";
import { KnomoNavigatorView } from "./ui/KnomoNavigatorView";
import { EMPTY_QUICK_FILTER_STATE, KnomoQuickFilterView } from "./ui/KnomoQuickFilterView";
import {
	isWorkspaceKnomoMainLeaf,
	isWorkspaceSidePanelLeaf,
	KnomoSidePanelController,
	openFixedLeftSidebar,
} from "./ui/KnomoSidePanelController";
import { KnomoView } from "./ui/KnomoView";
import { disposeLocalComposerDraftStores } from "./ui/LocalComposerDraftStore";
import { createKnomoAllCommands, KnomoQuickCommandController } from "./ui/KnomoQuickCommands";
import { createKnomoProtocolHandler } from "./ui/KnomoProtocolHandler";
import type { CatalogCoverage, CatalogRefreshResult } from "./types/catalog";
import { formatDatePart } from "./utils/date";
import { normalizeDailyFolder, parseDailyNoteDateFromPath } from "./utils/dailyNotes";

const OPEN_VIEWS_REFRESH_DEBOUNCE_MS = 150;
const FAVORITES_STARTUP_WORK_PRIORITY = 30;
export default class KnomoPlugin extends Plugin {
	settingsService!: SettingsService;
	private favoriteService: FavoriteService | null = null;
	private beaconService: BeaconService | null = null;
	manualRefreshPromise: Promise<CatalogRefreshResult> | null = null;
	private viewRefreshScheduler: ViewRefreshScheduler | null = null;
	private vaultTagIndex!: VaultTagIndex;
	private catalogIndexCoordinator: CatalogIndexCoordinator | null = null;
	private memoCommandService: MemoCommandService | null = null;
	private catalogReadService: CatalogReadService | null = null;
	private monthlyProjectionCoordinator: MonthlyProjectionCoordinator | null = null;
	private memoCatalogService: MemoCatalogService | null = null;
	private runtimeInitializationPromise: Promise<boolean> | null = null;
	private latestCatalogCoverage: CatalogCoverage | null = null;
	private quickCommandController: KnomoQuickCommandController<WorkspaceLeaf> | null = null;
	private sidePanelController: KnomoSidePanelController<WorkspaceLeaf> | null = null;
	private cancelStartup: (() => void) | null = null;

	async onload(): Promise<void> {
		try {
			await this.initializePlugin();
		} catch (error) {
			this.cancelStartup?.();
			throw error;
		}
	}

	private async initializePlugin(): Promise<void> {
		registerKnomoIcons();
		const selfWriteTracker = new SelfWriteTracker();
		const lowPriorityWorkQueue = new LowPriorityWorkQueue(() => this.app.workspace.containerEl.win);
		lowPriorityWorkQueue.start(this);
		const dailyInventory = new DailyInventoryIndex();
		const pluginDataStore = new PluginDataStore(this);
		this.settingsService = new SettingsService(this, pluginDataStore, {
			runExclusive: (action) => this.memoCommandService === null ? action() : this.memoCommandService.runWithMutationsPaused(action),
			assertActive: () => { if (lowPriorityWorkQueue.signal.aborted) throw new Error("Monthly relocation cancelled."); },
		});
		this.vaultTagIndex = this.addChild(new VaultTagIndex(this.app));
		const diaryMemoParser = new DiaryMemoParser();
		const dailyNotesProvider = new DailyNotesProvider(this.app);
		const dailyNoteService = new DailyNoteService(this.app, dailyNotesProvider);
		const attachmentService = new AttachmentService(this.app, async (sourcePath) => {
			const config = await dailyNotesProvider.loadConfig();
			if (!config) return;
			const today = new Date();
			if (dailyNotesService.getDailyNotePathForDateWithConfig(today, config) !== sourcePath) return;
			await dailyNotesService.getOrCreateDailyNoteForDateWithConfig(today, config);
		});

		const memoCatalogStore = new FallbackMemoCatalogStore(
			new IndexedDbMemoCatalogStore(createCatalogDatabaseName(this.app)),
			new InMemoryMemoCatalogStore(),
			async () => { await this.catalogIndexCoordinator?.refreshLocalCatalog(); },
		);
		const memoCatalogService = this.memoCatalogService = new MemoCatalogService(memoCatalogStore);
		this.cancelStartup = () => {
			lowPriorityWorkQueue.stop();
			memoCatalogService.close();
		};
		this.register(this.cancelStartup);
		// 三路独立 I/O 同步发起并立即汇合；时间浮标默认值仍串行等待设置。
		// 工作区恢复可能早于布局就绪，视图注册必须等待 DB（含降级）打开终态。
		await Promise.all([
			(async () => {
				const loaded = await this.loadSettingsSafely();
				if (loaded && !lowPriorityWorkQueue.signal.aborted) await this.initializeTimeBuoyDefaultSafely();
			})(),
			this.refreshDailyStatusSafely(dailyNoteService),
			memoCatalogService.open().finally(() => {
				// 卸载时 open 可能尚未完成，晚到的连接也必须关闭。
				if (lowPriorityWorkQueue.signal.aborted) memoCatalogService.close();
			}),
		]);
		if (lowPriorityWorkQueue.signal.aborted) return;
		const getDailyScope = (): string | null => {
			const dailyConfig = dailyNotesProvider.getConfig();
			return dailyConfig === null ? null : buildDailyInventoryScopeKey(dailyConfig);
		};
		let catalogInventoryScope: string | null = null;
		let catalogInitialized = false;
		let monthlyConfiguration: { key: string; operation: Promise<void> } | null = null;
		let appliedMonthlyConfiguration: string | null = null;
		const invalidateCatalogInventory = () => {
			catalogInventoryScope = null;
			catalogInitialized = false;
			monthlyConfiguration = null;
			appliedMonthlyConfiguration = null;
		};
		const acceptCatalogInventory = (scope: string) => {
			if (lowPriorityWorkQueue.signal.aborted || getDailyScope() !== scope) return false;
			const recovered = !catalogInitialized;
			catalogInventoryScope = scope;
			catalogInitialized = true;
			return recovered;
		};
		const knomoCurrentConfigService = new KnomoCurrentConfigService(this.settingsService, dailyNotesProvider, () => getLanguage(), {
			cancellationSignal: lowPriorityWorkQueue.signal,
			prepareInitialization: async (reload) => {
				if (knomoCurrentConfigService.getLastError() !== null) invalidateCatalogInventory();
				if (reload) await this.initializeTimeBuoyDefaultSafely();
				if (lowPriorityWorkQueue.signal.aborted) return;
				if (this.settingsService.getLoadStatus() === "ready") await this.initializeMonthlyExcludeDefaultSafely();
			},
		});
		const canProjectMonthly = () => !lowPriorityWorkQueue.signal.aborted && catalogInitialized
			&& this.catalogIndexCoordinator?.isDailyInventoryConfirmed() === true
			&& knomoCurrentConfigService.isMonthlyProjectionAllowed();
		let catalogInitialization = Promise.resolve();
		let startupCatalogInitialization: Promise<void> | null = null;
		const trackCatalogInventory = <T>(scope: string | null, operation: Promise<T>): Promise<T> => {
			if (catalogInventoryScope !== scope) catalogInitialized = false;
			catalogInventoryScope = scope;
			const isCurrent = () => catalogInitialization === completion && catalogInventoryScope === scope
				&& !lowPriorityWorkQueue.signal.aborted;
			const tracked = operation.then(result => {
				if (isCurrent()) {
					if (!this.catalogIndexCoordinator!.isDailyInventoryConfirmed()) invalidateCatalogInventory();
					else if (scope !== null) acceptCatalogInventory(scope);
				}
				return result;
			}, error => {
				if (isCurrent() && (!catalogInitialized || !this.catalogIndexCoordinator!.isDailyInventoryConfirmed())) invalidateCatalogInventory();
				throw error;
			});
			const completion = catalogInitialization = tracked.then(() => undefined);
			// 调用方处理原始错误；共享等待也立即接住失败。
			void catalogInitialization.catch(() => undefined);
			return tracked;
		};
		const refreshCatalogInventory = (scope = getDailyScope()): Promise<CatalogRefreshResult> => {
			const previous = catalogInitialization;
			return trackCatalogInventory(scope, (async () => {
				// 首次清点由协调器合并。后续配置刷新继续按顺序处理。
				if (previous !== startupCatalogInitialization) await previous.catch(() => undefined);
				if (lowPriorityWorkQueue.signal.aborted) throw new Error("Catalog refresh cancelled.");
				return this.catalogIndexCoordinator!.refreshLocalCatalog();
			})());
		};
		let monthlyInitialization: Promise<void> | null = null;
		const trackMonthlyConfiguration = (key: string, operation: Promise<void>): Promise<void> => {
			const tracked = operation.then(() => {
				if (monthlyConfiguration?.operation === tracked) appliedMonthlyConfiguration = key;
			}).finally(() => {
				if (monthlyConfiguration?.operation === tracked) monthlyConfiguration = null;
			});
			monthlyConfiguration = { key, operation: tracked };
			return tracked;
		};
		const initializeMonthly = async () => {
			// 已确认清单可以直接交给 Monthly；Catalog 后续补分区独立进行。
			if (!canProjectMonthly()) {
				let inventory: Promise<void>;
				do {
					inventory = catalogInitialization;
					await inventory.catch(() => undefined);
				} while (inventory !== catalogInitialization);
			}
			if (!canProjectMonthly()) return;
			if (monthlyInitialization === null) {
				monthlyInitialization = trackMonthlyConfiguration(getMonthlyConfigurationKey(), this.monthlyProjectionCoordinator!.initialize()).catch(error => {
					monthlyInitialization = null;
					throw error;
				});
			}
			await monthlyInitialization;
		};

		const getEffectiveDailyConfig = () => {
			const config = dailyNotesProvider.getConfig();
			if (config === null) throw new Error("Obsidian Daily configuration is unknown.");
			return config;
		};
		const getLogicalDateForPath = (path: string) => {
			const date = parseDailyNoteDateFromPath(path, getEffectiveDailyConfig());
			if (date === null) throw new Error("Daily path does not match the active configuration: " + path);
			return formatDatePart(date);
		};
		const getEffectiveWriteHeading = () => knomoCurrentConfigService.getEffectiveConfig().daily.headings[0] ?? null;
		const getEffectiveMonthlySettings = () => {
			const monthly = knomoCurrentConfigService.getEffectiveConfig().monthly;
			return {
				monthlyMemoFolder: monthly.folder,
				monthlyMemoFileFormat: monthly.fileFormat,
				monthlyDateHeadingFormat: monthly.dateHeadingFormat,
				monthlyDateOrder: monthly.dateOrder,
				locale: monthly.locale,
			};
		};
		const getMonthlyConfigurationKey = () => JSON.stringify([getDailyScope(), getEffectiveMonthlySettings()]);
		const refreshMonthlyConfiguration = async () => {
			await initializeMonthly();
			if (!canProjectMonthly()) return;
			const key = getMonthlyConfigurationKey();
			// 设置通知和设置页显式刷新共用同一次 Monthly 更新。
			const monthly = this.monthlyProjectionCoordinator!;
			if (monthlyConfiguration?.key === key) {
				await monthlyConfiguration.operation.catch(error => {
					if (!monthly.needsConfigurationRecovery()) throw error;
				});
				if (!canProjectMonthly() || getMonthlyConfigurationKey() !== key) return;
				if (monthlyConfiguration?.key === key) return monthlyConfiguration.operation;
			}
			if (monthlyConfiguration !== null || key !== appliedMonthlyConfiguration || monthly.needsConfigurationRecovery()) {
				await trackMonthlyConfiguration(key, monthly.handleConfigurationChanged());
			}
		};

		const startupBootstrapService = new KnomoStartupBootstrapService(this.app, {
			currentConfig: knomoCurrentConfigService,
			cancellationSignal: lowPriorityWorkQueue.signal,
		});
		const getStartupSnapshot = () => startupBootstrapService.getSnapshot();
		let settingTab: KnomoSettingTab | null = null;
		const projectionInputBuilder = new MonthlyProjectionInputBuilder(
			this.app,
			diaryMemoParser,
			{
				getDailyConfig: () => Promise.resolve(getEffectiveDailyConfig()),
				getSettings: getEffectiveMonthlySettings,
				dailyInventory,
				requestDailyInventory: () => this.catalogIndexCoordinator!.refreshDailyInventory(),
				isGeneratedDailyPath: path => {
					const config = { ...getEffectiveDailyConfig(), template: undefined };
					const date = parseDailyNoteDateFromPath(path, config);
					return date !== null && dailyNoteService.getDailyNotePathForDateWithConfig(date, config) === path;
				},
			},
		);
		let monthlyProjectionFailureVisible = false;
		this.monthlyProjectionCoordinator = new MonthlyProjectionCoordinator(
			this.app,
			{
				inputBuilder: projectionInputBuilder,
				selfWriteTracker,
				checkpointStore: this.memoCatalogService.getStore(),
				isProjectionAllowed: canProjectMonthly,
				workQueue: lowPriorityWorkQueue,
				onStateChanged: () => {
					const failureVisible = this.monthlyProjectionCoordinator?.getProjectionState() === "failed";
					if (failureVisible === monthlyProjectionFailureVisible) return;
					monthlyProjectionFailureVisible = failureVisible;
					void this.queueRefreshOpenViews();
				},
			},
		);

		this.catalogIndexCoordinator = new CatalogIndexCoordinator(
			this.app,
			this.memoCatalogService,
			diaryMemoParser,
			() => Promise.resolve(getEffectiveDailyConfig()),
			{
				enabled: CATALOG_SCANNER_ENABLED,
				deferSourceModify: (file, finish) => markdownMutationService.deferAnchorModify(file, dailyInventory, finish),
				onPresentationSource: source => {
					if (markdownMutationService.isAnchorWritePending(source.path)) return;
					this.beaconService?.observeSource(source);
					this.favoriteService?.observeSource(source);
				},
				onSourceEvent: (path, kind, newPath, getMovedFile) => {
					this.beaconService?.sourceChanged(path, kind, newPath, getMovedFile);
					this.favoriteService?.sourceChanged(path, kind, newPath, getMovedFile);
				},
				isConfigurationComplete: () => dailyNotesProvider.getConfig() !== null,
				isDailyScopeCurrent: scope => getDailyScope() === scope,
				onProgress: (coverage, scan, feedBoundary) => this.updateOpenViewCatalogProgress(coverage, scan, feedBoundary),
				onInventoryReconciled: scope => {
					const recovered = acceptCatalogInventory(scope);
					void this.monthlyProjectionCoordinator?.resumeConfirmedInventory(scope);
					if (recovered) {
						void configurationInitialization.catch(() => undefined)
							.then(refreshMonthlyConfiguration).catch(() => settingTab?.refreshAttentionIfVisible());
					}
				},
				onDailyPeriodsChanged: (periods, change) => this.monthlyProjectionCoordinator?.handleCatalogPeriodsChanged(periods, change),
				preserveMetaKeysOnRebuild: [MONTHLY_PROJECTION_CHECKPOINT_META_KEY],
				onCatalogSettled: async () => {
					// 正文刷新独立入队；引用和 Monthly 各自继续处理后台状态。
					void this.queueRefreshOpenViews().catch(error => logContinuationFailure("view", "catalog-settled", error));
					void this.beaconService?.refreshIfNeeded();
					await this.catalogReadService?.relations.refreshState();
					settingTab?.refreshAttentionIfVisible();
				},
				dailyInventory,
				workQueue: lowPriorityWorkQueue,
			},
		);

		const dailyWriteGateway = new DailyMemoWriteGateway(this.app, diaryMemoParser, {
			cancellationSignal: lowPriorityWorkQueue.signal,
			getScopeRevision: () => {
				dailyNotesProvider.getConfig();
				return dailyNotesProvider.getRevision();
			},
		});
		const canPresentDailyChange = (change: DailyMemoPresentationChange) => {
			if (lowPriorityWorkQueue.signal.aborted) return false;
			const date = parseDailyNoteDateFromPath(change.sourcePath, getEffectiveDailyConfig());
			return date !== null && formatDatePart(date) === change.logicalDate;
		};
		const presentDailyChange = (presentation: ConfirmedDailyMemoPresentation, deleted = false) => {
			for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE)) {
				if (!(leaf.view instanceof KnomoView)) continue;
				try { leaf.view.handleConfirmedDailyMemoChange(presentation, deleted); }
				catch (error) { leaf.view.reportViewRefreshFailure(error, "confirmed-render"); }
			}
		};
		const markdownMutationService = new MarkdownMutationService(this.app, {
			onCatalogUpdateSettled: change => {
				if (lowPriorityWorkQueue.signal.aborted) return;
				for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE)) {
					if (leaf.view instanceof KnomoView) leaf.view.handleConfirmedCatalogSettled(change);
				}
			},
			canPresentDailyChange,
			onDailyConfirmed: (presentation) => {
				const notifyBeacon = this.beaconService?.stageConfirmedAnchor(presentation);
				if (!notifyBeacon) this.beaconService?.confirmed(presentation);
				this.favoriteService?.confirmed(presentation);
				void this.beaconService?.refreshIfNeeded();
				presentDailyChange(presentation);
				notifyBeacon?.();
			},
			getWriteHeading: getEffectiveWriteHeading,
			getDailyFileForDate: (logicalDate) => {
				if (lowPriorityWorkQueue.signal.aborted) throw new Error("Daily write runtime cancelled.");
				const date = parseLogicalDate(logicalDate);
				return dailyNoteService.getOrCreateDailyNoteForDateWithConfig(date, getEffectiveDailyConfig());
			},
			getLogicalDateForPath,
			getMemoTimeFormat: () => { if (this.settingsService.getLoadStatus() !== "ready") throw new Error("Knomo settings unavailable."); return this.settingsService.getSettings().memoTimeFormat; },
			getInsertPosition: () => this.settingsService.getSettings().dailyInsertPosition,
			updateCatalogPartition: (input) => {
				if (lowPriorityWorkQueue.signal.aborted) throw new Error("Daily write runtime cancelled.");
				return this.updateCommittedCatalogPartition(input);
			},
			refreshCatalogPaths: (paths) => this.catalogIndexCoordinator?.refreshPaths(paths) ?? Promise.resolve(),
		}, dailyWriteGateway);

		const getTrashFolder = () => {
			if (this.settingsService.getLoadStatus() !== "ready") throw new Error("Knomo settings unavailable.");
			return this.settingsService.getSettings().monthlyMemoFolder;
		};
		const trashStore = new TrashSnapshotStore(this.app, getTrashFolder, () => {
			if (lowPriorityWorkQueue.signal.aborted) throw new Error("Trash runtime cancelled.");
		});
		this.register(() => trashStore.dispose());
		let trashConfiguration = JSON.stringify([this.settingsService.getLoadStatus(), this.settingsService.getSettings().monthlyMemoFolder]);
		const trashService = new IndependentTrashService(this.app, trashStore, {
			onDeleteCommitStarted: (file, sourceRevision, settled) => {
				for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE)) {
					if (leaf.view instanceof KnomoView) leaf.view.deferDeleteListRefresh(file, sourceRevision, settled);
				}
			},
			onDailyConfirmed: (presentation, target, anchors, snapshotId, restored) => {
				if (snapshotId) this.favoriteService?.trashConfirmed(snapshotId, presentation, target, anchors, restored);
				this.beaconService?.confirmed(presentation, target, anchors);
				void this.beaconService?.refreshIfNeeded();
				if (target && canPresentDailyChange(presentation.change)) presentDailyChange(presentation, true);
			},
			assertActive: () => {
				if (lowPriorityWorkQueue.signal.aborted
					|| this.settingsService.getLoadStatus() !== "ready") throw new Error("Trash operation cancelled or configuration changed.");
			},
			getLogicalDateForPath,
			getOriginalDailyFile: async (path, logicalDate) => {
				const config = getEffectiveDailyConfig();
				const scope = buildDailyInventoryScopeKey(config);
				const date = parseDailyNoteDateFromPath(path, config);
				if (date === null || formatDatePart(date) !== logicalDate) return null;
				const folder = normalizeDailyFolder(config.folder);
				if (folder !== "" && !(this.app.vault.getAbstractFileByPath(folder) instanceof TFolder)) throw new Error("Daily directory unavailable: " + folder);
				const revision = dailyNotesProvider.getRevision();
				const file = this.app.vault.getAbstractFileByPath(path);
				if (!isVaultFile(file)) {
					if (file === null && (await this.app.vault.adapter.exists(path) || this.app.vault.getAbstractFileByPath(path) !== null
						|| getDailyScope() !== scope || dailyNotesProvider.getRevision() !== revision)) {
						throw new Error("Original Daily is not yet confirmed: " + path);
					}
					return null;
				}
				const { mtime, size } = file.stat;
				const content = await this.app.vault.read(file);
				if (getDailyScope() !== scope || dailyNotesProvider.getRevision() !== revision
					|| file.path !== path || this.app.vault.getAbstractFileByPath(path) !== file
					|| file.stat.mtime !== mtime || file.stat.size !== size) throw new Error("Original Daily changed during restore: " + path);
				return hasKnomoMonthlyArchiveMarker(content) ? null : file;
			},
			getDailyFileForDate: (date) => dailyNoteService.getOrCreateDailyNoteForDateWithConfig(parseLogicalDate(date), getEffectiveDailyConfig()),
			updateCatalogPartition: (input) => this.updateCommittedCatalogPartition(input),
			refreshCatalogPaths: (paths) => this.catalogIndexCoordinator!.refreshPaths(paths),
		}, dailyWriteGateway);
		const getTrashService = () => {
			getTrashFolder();
			return trashService;
		};

		this.memoCommandService = new MemoCommandService(
			this.app,
			this.memoCatalogService,
			{
				isActiveDailyPath: path => dailyNotesProvider.getConfig() !== null && parseDailyNoteDateFromPath(path, getEffectiveDailyConfig()) !== null,
				getDailyPathForDate: async (logicalDate) => {
					const date = parseLogicalDate(logicalDate);
					return dailyNoteService.getDailyNotePathForDateWithConfig(date, getEffectiveDailyConfig());
				},
				refreshCatalogPaths: (paths) => this.catalogIndexCoordinator?.refreshPaths(paths) ?? Promise.resolve(),
				refreshLocalCatalog: async () => {
					const result = await refreshCatalogInventory();
					await initializeMonthly().catch(() => settingTab?.refreshAttentionIfVisible());
					return result;
				},
				getProjectionState: () => this.monthlyProjectionCoordinator?.getProjectionState() ?? "ready",
				getScanSnapshot: () => this.catalogIndexCoordinator!.getScanSnapshot(),
				captureDefaultFeedInventory: () => this.catalogIndexCoordinator!.captureDefaultFeedInventory(),
				canReadDefaultFeedFile: (path, file, window) => this.catalogIndexCoordinator!.canReadDefaultFeedFile(path, file, window),
				getMemoTimeFormat: () => { if (this.settingsService.getLoadStatus() !== "ready") throw new Error("Knomo settings unavailable."); return this.settingsService.getSettings().memoTimeFormat; },
				rebuildLocalCatalog: () => this.catalogIndexCoordinator?.rebuildLocalCatalog() ?? Promise.resolve(),
				getCurrentConfigurationStatus: () => knomoCurrentConfigService.getStatus(),
				getSettingsStatus: () => this.settingsService.getLoadStatus(),
				isDailyConfigurationComplete: () => dailyNotesProvider.getConfig() !== null,
				getStartupBootstrapSnapshot: getStartupSnapshot,
				getTrashService,
			},
			markdownMutationService,
		);
		const catalogReadService = this.memoCommandService.getReadService();
		this.catalogReadService = catalogReadService;
		const runDailyMutation = this.memoCommandService.runDailyMutation.bind(this.memoCommandService);
		const dailyAnchors = {
			getFileIdentity: (path: string) => {
				const file = this.app.vault.getAbstractFileByPath(path);
				return isVaultFile(file) ? file : null;
			},
			readSource: async (path: string) => {
				// 灯标只依赖 Daily 范围和可读设置，不等待 Monthly 配置核验。
				if (lowPriorityWorkQueue.signal.aborted || this.settingsService.getLoadStatus() !== "ready") throw new BeaconSourceUnavailableError();
				const date = parseDailyNoteDateFromPath(path, getEffectiveDailyConfig());
				if (date === null || !isVaultFile(this.app.vault.getAbstractFileByPath(path))) throw new BeaconSourceUnlocatedError();
				return this.catalogIndexCoordinator!.readPresentationSource(path, formatDatePart(date));
			},
			isSourceCurrent: async (source: DailyAnchorSource) => {
				if (lowPriorityWorkQueue.signal.aborted || this.settingsService.getLoadStatus() !== "ready") return false;
				const file = this.app.vault.getAbstractFileByPath(source.path);
				if (!isVaultFile(file)) return false;
				const revision = await sha256Bytes(new Uint8Array(await this.app.vault.readBinary(file)));
				if (revision !== source.sourceRevision || lowPriorityWorkQueue.signal.aborted
					|| this.settingsService.getLoadStatus() !== "ready"
					|| file.path !== source.path || this.app.vault.getAbstractFileByPath(source.path) !== file) return false;
				const date = parseDailyNoteDateFromPath(source.path, getEffectiveDailyConfig());
				return date !== null && formatDatePart(date) === source.logicalDate;
			},
			createBlockReference: (observation: import("./types/catalog").ObservationHandle, validateSelection?: () => void) =>
				markdownMutationService.createBlockReference({ observation, sourcePath: observation.sourcePath, validateSelection }),
		};
		const favoriteStore = new FavoriteStore(this.app, getTrashFolder, () => this.app.workspace.layoutReady && !lowPriorityWorkQueue.signal.aborted);
		this.settingsService.setFavoriteStore(favoriteStore);
		this.favoriteService = new FavoriteService(favoriteStore, {
			...dailyAnchors,
			getDate: path => {
				const configuration = dailyNotesProvider.getConfig();
				const date = configuration ? parseDailyNoteDateFromPath(path, configuration) : null;
				return date === null ? null : formatDatePart(date);
			},
		}, runDailyMutation);
		this.register(() => this.favoriteService?.dispose());
		this.register(this.memoCatalogService.onChange(path => this.favoriteService?.catalogChanged(path)));
		this.register(this.memoCatalogService.onChange((path, file) => {
			if (path === undefined) return;
			for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE)) {
				if (leaf.view instanceof KnomoView) void leaf.view.handleCatalogFileCommitted(path, file?.sourceRevision ?? null);
			}
		}));
		this.registerEvent(this.app.vault.on("create", file => favoriteStore.fileChanged(file.path, "create")));
		this.registerEvent(this.app.vault.on("modify", file => favoriteStore.fileChanged(file.path)));
		this.registerEvent(this.app.vault.on("delete", file => favoriteStore.fileChanged(file.path, "delete")));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => favoriteStore.fileChanged(file.path, "rename", oldPath)));
		let favoriteConfiguration = trashConfiguration;
		this.register(this.settingsService.onChanged(() => {
			const next = JSON.stringify([this.settingsService.getLoadStatus(), this.settingsService.getSettings().monthlyMemoFolder]);
			if (next === favoriteConfiguration) return;
			favoriteConfiguration = next;
			favoriteStore.configurationChanged();
		}));
		this.app.workspace.onLayoutReady(() => {
			if (lowPriorityWorkQueue.signal.aborted) return;
			void lowPriorityWorkQueue.run(FAVORITES_STARTUP_WORK_PRIORITY, () => this.favoriteService!.retry(false)).catch(error => {
				if (!lowPriorityWorkQueue.signal.aborted) logContinuationFailure("view", "favorites-startup", error);
			});
		});
		this.beaconService = new BeaconService(pluginDataStore, {
			...dailyAnchors,
			fromObservation: observation => toParsedCatalogMemoItem(observation, createCatalogCapabilities({ kind: "partial",
				coveredFromDate: null, pendingFileCount: 0, coveredFileCount: 0, totalFileCount: 0 })),
			onFailure: (error, operation) => logContinuationFailure("view", `beacon-${operation}`, error),
		}, runDailyMutation);
		this.register(() => this.beaconService?.dispose());
		this.register(() => this.catalogReadService?.relations.dispose());
		this.registerTrashEvents(trashStore);
		const clearTrash = createClearTrashAction({
			getPath: () => trashStore.path,
			confirm: () => showKnomoConfirmModal(this.app, { title: t("trash.clear"), message: t("confirm.clearTrash"),
				confirmLabel: t("trash.clear"), danger: true }),
			clear: () => this.memoCommandService!.clearTrash(),
			showNotice: message => { new Notice(message); },
			isActive: () => !lowPriorityWorkQueue.signal.aborted,
		});

		let observedDailyScope = getDailyScope();
		let confirmedDailyScope = observedDailyScope;
		this.catalogReadService.setLibraryIndexScope(observedDailyScope);
		this.register(dailyNotesProvider.onChanged(() => {
			const scope = getDailyScope();
			if (scope === observedDailyScope) return;
			observedDailyScope = scope;
			this.catalogIndexCoordinator!.invalidateDailyScope();
			invalidateCatalogInventory();
			this.catalogReadService?.setLibraryIndexScope(scope);
			for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE)) {
				if (!(leaf.view instanceof KnomoView)) continue;
				try { leaf.view.updateSidebarDailyScope(scope); }
				catch (error) { leaf.view.reportViewRefreshFailure(error, "sidebar-scope"); }
			}
			for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_NAVIGATOR_VIEW_TYPE)) {
				if (leaf.view instanceof KnomoNavigatorView) leaf.view.updateDailyScope(scope);
			}
		}));
		this.app.workspace.onLayoutReady(() => {
			if (lowPriorityWorkQueue.signal.aborted) return;
			const onConfigurationChanged = async () => {
				const nextDailyScope = getDailyScope();
				const dailyScopeChanged = nextDailyScope !== confirmedDailyScope;
				if (dailyScopeChanged) {
					this.beaconService?.configurationChanged();
					this.favoriteService?.configurationChanged();
					confirmedDailyScope = nextDailyScope;
					for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE)) {
						if (leaf.view instanceof KnomoView) leaf.view.invalidateConfirmedDailyMemos();
					}
				}
				const nextTrashConfiguration = JSON.stringify([this.settingsService.getLoadStatus(), this.settingsService.getSettings().monthlyMemoFolder]);
				trashStore.invalidateConfiguration(nextTrashConfiguration !== trashConfiguration);
				trashConfiguration = nextTrashConfiguration;
				if (this.settingsService.getLoadStatus() === "unavailable") invalidateCatalogInventory();
				const dailyRefresh = dailyScopeChanged ? refreshCatalogInventory(nextDailyScope).catch(() => undefined) : null;
				if (knomoCurrentConfigService.getStatus() !== "ready") await knomoCurrentConfigService.initialize();
				if (lowPriorityWorkQueue.signal.aborted) return;
				// 写入标题和 Monthly 输出规则不参与 Daily 范围键。
				const scope = getDailyScope();
				if (dailyRefresh !== null) {
					await dailyRefresh;
				} else if (scope !== catalogInventoryScope
					|| (catalogInitialized && this.catalogIndexCoordinator!.hasInventoryFailure())) {
					await refreshCatalogInventory(scope).catch(() => undefined);
				}
				try {
					await refreshMonthlyConfiguration();
				} catch {
					settingTab?.refreshAttentionIfVisible();
				}
				if (lowPriorityWorkQueue.signal.aborted) return;
				void this.beaconService?.refresh();
				await this.queueRefreshOpenViews();
			};
			knomoCurrentConfigService.start(this, onConfigurationChanged);
			if (getDailyScope() !== confirmedDailyScope) void onConfigurationChanged().catch(() => settingTab?.refreshAttentionIfVisible());
			this.registerDomEvent(this.app.workspace.containerEl.win, "focus", () => {
				if (!lowPriorityWorkQueue.signal.aborted) void dailyNotesProvider.loadConfig().catch(() => settingTab?.refreshAttentionIfVisible());
			});
		});
		this.monthlyProjectionCoordinator.start(this);
		this.catalogIndexCoordinator.start(this);

		this.viewRefreshScheduler = new ViewRefreshScheduler(
			() => this.app.workspace.containerEl.win,
			() => this.runRefreshOpenViews(),
			OPEN_VIEWS_REFRESH_DEBOUNCE_MS,
		);
		const shuffleDayService = new ShuffleDayService(pluginDataStore);
		const obsidianExcludeService = new ObsidianExcludeService(this.app);
		const retryRuntimeState = async (): Promise<void> => {
			const settingsRecovered = this.settingsService.getLoadStatus() === "unavailable";
			if (settingsRecovered || startupBootstrapService.getSnapshot().status === "unavailable"
				|| knomoCurrentConfigService.getStatus() !== "ready") {
				const retry = knomoCurrentConfigService.reloadConfiguration();
				await startupBootstrapService.initialize(retry);
			}
			if (lowPriorityWorkQueue.signal.aborted) return;
			const catalogWasUsingFallback = memoCatalogStore.isUsingFallback;
			await this.memoCatalogService?.open();
			if (!catalogInitialized || settingsRecovered || catalogWasUsingFallback && !memoCatalogStore.isUsingFallback) {
				await refreshCatalogInventory();
			}
			await initializeMonthly();
			await this.beaconService?.retry();
			void this.favoriteService?.retry();
		};
		this.quickCommandController = new KnomoQuickCommandController({
			getLeaves: () => this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE)
				.filter((leaf) => !isWorkspaceSidePanelLeaf(this.app.workspace, leaf)),
			getActiveLeaf: () => this.app.workspace.getActiveViewOfType(View)?.leaf ?? null,
			isSidePanelLeaf: (leaf) => isWorkspaceSidePanelLeaf(this.app.workspace, leaf),
			createLeaf: () => this.app.workspace.getLeaf("tab"),
			openLeaf: async (leaf) => { await leaf.setViewState({ type: KNOMO_VIEW_TYPE, active: false }); },
			loadLeaf: (leaf) => leaf.loadIfDeferred(),
			revealLeaf: async (leaf) => {
				await this.app.workspace.revealLeaf(leaf);
				this.requestMobileNavbarSync(leaf);
			},
			focusLeaf: (leaf) => this.app.workspace.setActiveLeaf(leaf, { focus: true }),
			getView: (leaf) => leaf.view instanceof KnomoView ? leaf.view : null,
			isTimeBuoyEnabled: () => this.settingsService.getSettings().timeBuoyEnabled,
			showNotice: (message) => { new Notice(message); },
		});
		const navigatorStateListeners = new Set<() => void>();
		const notifyNavigatorSelectionChanged = () => {
			for (const listener of navigatorStateListeners) listener();
		};
		const getTargetKnomoView = (): KnomoView | null => {
			const leaf = this.quickCommandController?.selectTargetLeaf() ?? null;
			return leaf?.view instanceof KnomoView ? leaf.view : null;
		};
		this.sidePanelController = new KnomoSidePanelController<WorkspaceLeaf>({
			panels: [
				{ type: KNOMO_NAVIGATOR_VIEW_TYPE, side: "left" },
				{ type: KNOMO_QUICK_FILTER_VIEW_TYPE, side: "right" },
			],
			isLayoutReady: () => this.app.workspace.layoutReady === true,
			isNativeMobile: () => isNativeMobileChrome(this.app.workspace.containerEl?.doc, Platform.isMobile),
			getLeavesOfType: (type) => this.app.workspace.getLeavesOfType(type),
			getActiveLeaf: () => typeof this.app.workspace.getActiveViewOfType === "function"
				? (this.app.workspace.getActiveViewOfType(View)?.leaf ?? null)
				: null,
			isSidePanelLeaf: (leaf) => isWorkspaceSidePanelLeaf(this.app.workspace, leaf),
			isKnomoMainLeaf: (leaf) => isWorkspaceKnomoMainLeaf(this.app.workspace, leaf),
			hasVisibleKnomoMainLeaf: () => this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE).some(
				(leaf) => !isWorkspaceSidePanelLeaf(this.app.workspace, leaf)
					&& (typeof leaf.view?.containerEl?.isShown === "function" ? leaf.view.containerEl.isShown() : true),
			),
			ensureSideLeaf: (type, side) => this.app.workspace.ensureSideLeaf(type, side, { active: false, reveal: false }),
			revealLeaf: (leaf) => this.app.workspace.revealLeaf(leaf),
			onMountFailed: (type) => {
				if (type === KNOMO_NAVIGATOR_VIEW_TYPE) {
					new Notice(t("navigator.mountFailed"));
				} else if (type === KNOMO_QUICK_FILTER_VIEW_TYPE) {
					new Notice(t("quickFilter.mountFailed"));
				}
			},
		});
		this.registerEvent(this.app.workspace.on("active-leaf-change", (leaf) => {
			this.quickCommandController?.activeLeafChanged(leaf);
			this.sidePanelController?.syncWorkspaceState(leaf);
			notifyNavigatorSelectionChanged();
		}));
		this.registerEvent(this.app.workspace.on("layout-change", () => {
			this.sidePanelController?.syncWorkspaceState();
			notifyNavigatorSelectionChanged();
		}));
		this.register(observeNativeMobileChrome(this.app.workspace.containerEl?.doc, () => {
			this.sidePanelController?.syncWorkspaceState();
		}));
		this.registerView(
			KNOMO_NAVIGATOR_VIEW_TYPE,
			(leaf: WorkspaceLeaf) => new KnomoNavigatorView(leaf, {
				settingsService: this.settingsService,
				catalogReadService,
				vaultTagIndex: this.vaultTagIndex,
				trashStore,
				getDailyScope,
				getDailyNotesStatus: () => dailyNoteService.getStatus(),
				getCatalogCoverage: () => this.latestCatalogCoverage,
				getSelectionState: () => getTargetKnomoView()?.getNavigatorSelectionState() ?? { activeNav: null, activeTagKey: null },
				subscribeSelectionState: (listener) => {
					navigatorStateListeners.add(listener);
					return () => { navigatorStateListeners.delete(listener); };
				},
				executeNavigation: (command) => this.quickCommandController?.executeNavigatorCommand(command) ?? Promise.resolve(false),
				onManualRefresh: () => this.runManualRefresh(),
				refreshTrashIfActive: () => getTargetKnomoView()?.refreshTrashForNavigator() ?? Promise.resolve(false),
				onOpenSettings: () => this.openCatalogDataSettings(),
			}),
		);
		this.registerView(
			KNOMO_QUICK_FILTER_VIEW_TYPE,
			(leaf: WorkspaceLeaf) => new KnomoQuickFilterView(leaf, {
				getFilterState: () => getTargetKnomoView()?.getQuickFilterState() ?? EMPTY_QUICK_FILTER_STATE,
				subscribeFilterState: (listener) => {
					navigatorStateListeners.add(listener);
					return () => { navigatorStateListeners.delete(listener); };
				},
				executeFilter: (command) => this.quickCommandController?.executeQuickFilterCommand(command) ?? Promise.resolve(false),
			}),
		);
		this.registerView(
			KNOMO_VIEW_TYPE,
			(leaf: WorkspaceLeaf) => new KnomoView(
				leaf,
				this.settingsService,
				shuffleDayService,
				attachmentService,
				this.vaultTagIndex,
				() => this.runRefreshOpenViews(true),
				() => this.runManualRefresh(),
				this.memoCommandService!,
				catalogReadService,
				trashStore,
				clearTrash,
				() => dailyNoteService.getStatus(),
				() => dailyNoteService.getTodayDailyNotePath(),
				() => retryRuntimeState(),
				() => this.openCatalogDataSettings(),
				async () => {
					await this.memoCommandService!.runWithMutationsPaused(() => this.catalogIndexCoordinator!.rebuildLocalCatalog());
					await retryRuntimeState();
				},
				() => this.quickCommandController?.cancel(),
				this.beaconService,
				this.favoriteService,
				markdownMutationService,
				{
					onNavigationStateChanged: notifyNavigatorSelectionChanged,
					isNavigatorSidebarUnavailable: () => this.sidePanelController?.isPanelUnavailable(KNOMO_NAVIGATOR_VIEW_TYPE) === true,
					openLeftSidebar: (isCurrent?: () => boolean) => {
						const controller = this.sidePanelController;
						let expectedGeneration: number | null = null;
						const checkCurrent = () => !lowPriorityWorkQueue.signal.aborted
							&& controller?.isDisposed() !== true
							&& (expectedGeneration === null || controller?.getOpenGeneration() === expectedGeneration)
							&& (isCurrent?.() ?? true);
						return openFixedLeftSidebar(
							this.app.workspace,
							KNOMO_NAVIGATOR_VIEW_TYPE,
							(type, side) => {
								if (!controller || !checkCurrent()) return Promise.resolve(null);
								const task = controller.openPanel(type, side, checkCurrent);
								expectedGeneration = controller.getOpenGeneration();
								return task;
							},
							checkCurrent,
							() => {
								if (controller && !controller.isDisposed()) {
									controller.markPanelAvailable(KNOMO_NAVIGATOR_VIEW_TYPE);
								}
							},
						);
					},
				},
			),
		);
		this.registerAttachmentEvents();
		this.registerReferenceEvents();

		this.registerHoverLinkSource(KNOMO_VIEW_TYPE, {
			display: "Knomo",
			defaultMod: false,
		});

		this.addRibbonIcon(KNOMO_LOGO_ICON, t("app.openKnomo"), () => {
			void this.activateView();
		});

		for (const command of createKnomoAllCommands({
			openView: () => { void this.activateView(); },
			openNavigatorSidebar: () => {
				void this.sidePanelController?.openPanel(KNOMO_NAVIGATOR_VIEW_TYPE, "left");
			},
			openQuickFilterSidebar: () => {
				void this.sidePanelController?.openPanel(KNOMO_QUICK_FILTER_VIEW_TYPE, "right");
			},
			executeQuickCommand: async (id) => { await this.quickCommandController?.execute(id); },
			clearTrash: () => { void clearTrash(); },
		})) {
			this.addCommand(command);
		}
		this.registerObsidianProtocolHandler("knomo", createKnomoProtocolHandler({
			onLayoutReady: (callback) => this.app.workspace.onLayoutReady(callback),
			isActive: () => !lowPriorityWorkQueue.signal.aborted && this.quickCommandController !== null,
			openView: () => this.activateView(),
			quickCommands: this.quickCommandController,
			onError: (error) => { new Notice(t("command.openFailed", { error: String(error) })); },
		}));

		settingTab = new KnomoSettingTab(
			this.app,
			this,
			this.settingsService,
			obsidianExcludeService,
			this.memoCommandService,
			this.catalogReadService,
			this.monthlyProjectionCoordinator,
			knomoCurrentConfigService,
			startupBootstrapService,
			retryRuntimeState,
		);
		this.addSettingTab(settingTab);

		void this.beaconService.reload();

		// 前台默认值已完成；后台配置串行链与 inventory 同步启动。
		const configurationInitialization = knomoCurrentConfigService.initialize();
		void startupBootstrapService.initialize(configurationInitialization).catch(() => undefined);
		void trackCatalogInventory(getDailyScope(), this.catalogIndexCoordinator.initialize()).catch(() => undefined);
		startupCatalogInitialization = catalogInitialization;
		this.runtimeInitializationPromise = initializeCatalogRuntime({
			initializeCatalog: () => catalogInitialization,
			primeCatalog: async () => { await this.catalogReadService?.prime(); },
			initializeConfiguration: () => configurationInitialization,
			initializeMonthly,
			isCancelled: () => lowPriorityWorkQueue.signal.aborted,
			onAuxiliaryError: () => settingTab?.refreshAttentionIfVisible(),
		}).catch(() => {
			// 后台初始化失败不阻塞视图注册与 Daily 快速记录。
			return false;
		});

		this.app.workspace.onLayoutReady(() => {
			if (lowPriorityWorkQueue.signal.aborted) return;
			this.sidePanelController?.syncWorkspaceState();
			void this.initializeAfterLayoutWithCatalogSafely(lowPriorityWorkQueue.signal);
		});
	}

	onunload(): void {
		this.cancelStartup?.();
		for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE)) {
			if (leaf.view instanceof KnomoView) leaf.view.flushLocalDraft();
		}
		disposeLocalComposerDraftStores(this.app);
		this.sidePanelController?.dispose();
		this.sidePanelController = null;
		this.quickCommandController?.dispose();
		this.quickCommandController = null;
		this.viewRefreshScheduler?.clear();
		MobileNavbarCompactController.cleanupDocument(this.app.workspace.containerEl.doc);
	}

	async onExternalSettingsChange(): Promise<void> {
		await Promise.all([
			this.settingsService.loadSettings().catch(() => undefined),
			this.beaconService?.reload() ?? Promise.resolve(),
		]);
	}

	async activateView(): Promise<void> {
		const existingLeaves = this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE);
		if (existingLeaves.length > 0) {
			const leaf = existingLeaves[0];
			await this.app.workspace.revealLeaf(leaf);
			this.app.workspace.setActiveLeaf(leaf, { focus: true });
			if (leaf.view instanceof KnomoView) leaf.view.recoverMobileViewFocus();
			this.requestMobileNavbarSync(leaf);
			return;
		}

		const leaf = this.app.workspace.getLeaf("tab");
		await leaf.setViewState({
			type: KNOMO_VIEW_TYPE,
			active: true,
		});
		await this.app.workspace.revealLeaf(leaf);
		this.app.workspace.setActiveLeaf(leaf, { focus: true });
		if (leaf.view instanceof KnomoView) leaf.view.recoverMobileViewFocus();
		this.requestMobileNavbarSync(leaf);
	}

	private requestMobileNavbarSync(leaf: WorkspaceLeaf): void {
		if (Platform.isMobile && leaf.view instanceof KnomoView) {
			leaf.view.requestMobileNavbarSync();
		}
	}

	private async refreshOpenViews(): Promise<void> {
		if (this.viewRefreshScheduler === null) {
			await this.runRefreshOpenViews(true);
			return;
		}
		this.viewRefreshScheduler.clear();
		await this.runRefreshOpenViews(true);
	}

	private async queueRefreshOpenViews(): Promise<void> {
		if (this.viewRefreshScheduler === null) {
			await this.runRefreshOpenViews();
			return;
		}
		await this.viewRefreshScheduler.queue();
	}

	private async updateCommittedCatalogPartition(input: MarkdownCatalogCommitInput): Promise<void> {
		if (this.catalogIndexCoordinator === null) throw new Error("Memo Catalog is not available.");
		// 排队期间 Daily 可再次提交；旧内容不能在更新版本之后发布为当前分区。
		if (await this.app.vault.read(input.file) !== input.content) throw new Error("Daily changed before Catalog publication.");
		const committed = this.catalogIndexCoordinator.replaceCommittedFile(input);
		const change = input.presentationChange;
		const presentation = change === undefined ? Promise.resolve() : Promise.all(
			this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE).map(async leaf => {
				if (!(leaf.view instanceof KnomoView)) return;
				try { await leaf.view.handleDailyMemoPresentationChange(change, committed); }
				catch (error) { leaf.view.reportViewRefreshFailure(error, "committed-render"); }
			}),
		);
		await committed;
		await presentation;
		void this.beaconService?.refreshIfNeeded();
		// 卡片展示失败不改变 Daily/Catalog 成功状态；普通查询、浮标和统计仍走现有合并刷新。
		void this.queueRefreshOpenViews().catch((error: unknown) => logContinuationFailure("view", "scheduled-refresh", error));
	}

	private async runRefreshOpenViews(forceRebuild = false): Promise<void> {
		for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_NAVIGATOR_VIEW_TYPE)) {
			if (leaf.view instanceof KnomoNavigatorView) {
				void leaf.view.refreshCatalogData().catch((error: unknown) => logContinuationFailure("navigator", "refresh", error));
			}
		}
		const refreshes = this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE).map(async (leaf) => {
			const view = leaf.view;
			if (view instanceof KnomoView) {
				void view.refreshCatalogLibraryIndexes().catch(error => view.reportViewRefreshFailure(error, "sidebar-refresh"));
				try { await view.refresh(forceRebuild); }
				catch (error) { view.reportViewRefreshFailure(error); }
			}
		});
		await Promise.all(refreshes);
	}

	private updateOpenViewCatalogProgress(coverage: CatalogCoverage, scan: CatalogScanSnapshot, feedBoundary?: boolean): void {
		this.latestCatalogCoverage = coverage;
		for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE)) {
			if (!(leaf.view instanceof KnomoView)) continue;
			try { leaf.view.updateCatalogProgress(coverage, scan, feedBoundary); }
			catch (error) { leaf.view.reportViewRefreshFailure(error, "catalog-progress"); }
		}
		for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_NAVIGATOR_VIEW_TYPE)) {
			if (leaf.view instanceof KnomoNavigatorView) leaf.view.handleCatalogProgress();
		}
	}

	private registerTrashEvents(store: TrashSnapshotStore): void {
		const changed = (path: string, oldPath?: string) => store.handleFileChange(path, oldPath);
		this.registerEvent(this.app.vault.on("create", (file) => changed(file.path)));
		this.registerEvent(this.app.vault.on("modify", (file) => changed(file.path)));
		this.registerEvent(this.app.vault.on("delete", (file) => changed(file.path)));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => changed(file.path, oldPath)));
	}

	private registerAttachmentEvents(): void {
		const resolved = new ViewRefreshScheduler(() => this.app.workspace.containerEl.win, async () => {
			for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE)) {
				if (leaf.view instanceof KnomoView) leaf.view.handleAttachmentMetadataResolved();
			}
		}, OPEN_VIEWS_REFRESH_DEBOUNCE_MS);
		this.register(() => resolved.clear());
		this.registerEvent(this.app.metadataCache.on("resolved", () => {
			void resolved.queue().catch(error => logContinuationFailure("attachment", "resolution-refresh", error));
		}));
		const folderChanged = (folder: TFolder, oldPath?: string) => {
			const paths: string[] = [];
			Vault.recurseChildren(folder, child => {
				if (!isVaultFile(child) || !isSupportedImagePath(child.path)) return;
				paths.push(child.path);
				if (oldPath !== undefined && child.path.startsWith(`${folder.path}/`)) {
					paths.push(oldPath + child.path.slice(folder.path.length));
				}
			});
			const folders = oldPath === undefined ? [folder.path] : [oldPath, folder.path];
			for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE)) {
				if (leaf.view instanceof KnomoView) leaf.view.handleAttachmentFoldersChanged(folders, paths);
			}
		};
		this.registerEvent(this.app.vault.on("create", (file) => {
			if (isVaultFile(file) && isSupportedImagePath(file.path)) {
				this.broadcastAttachmentChanges([file.path], true);
			}
		}));
		this.registerEvent(this.app.vault.on("modify", (file) => {
			if (isVaultFile(file) && isSupportedImagePath(file.path)) {
				this.broadcastAttachmentChanges([file.path]);
			}
		}));
		this.registerEvent(this.app.vault.on("delete", (file) => {
			if (file instanceof TFolder) {
				folderChanged(file);
				return;
			}
			if (isVaultFile(file) && isSupportedImagePath(file.path)) {
				this.broadcastAttachmentChanges([file.path], true);
			}
		}));
		this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
			if (file instanceof TFolder) {
				folderChanged(file, oldPath);
				return;
			}
			const paths = [
				isSupportedImagePath(oldPath) ? oldPath : null,
				isVaultFile(file) && isSupportedImagePath(file.path) ? file.path : null,
			].filter((path): path is string => path !== null);
			if (paths.length > 0) {
				this.broadcastAttachmentChanges(paths, true);
			}
		}));
	}

	private registerReferenceEvents(): void {
		// 合并引用事件，只更新已打开视图的宿主渲染，不重查列表或重新抽样。
		let pendingPaths: Set<string> | null = new Set();
		const scheduler = new ViewRefreshScheduler(
			() => this.app.workspace.containerEl.win,
			async () => {
				const changedPaths = pendingPaths === null ? undefined : [...pendingPaths];
				pendingPaths = new Set();
				await Promise.all(this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE).map(async leaf => {
					if (leaf.view instanceof KnomoView) await leaf.view.refreshReferences(changedPaths);
				}));
			},
			OPEN_VIEWS_REFRESH_DEBOUNCE_MS,
		);
		this.register(() => { scheduler.clear(); pendingPaths = null; });
		const refresh = (path?: string): void => {
			this.catalogReadService?.relations.invalidateResolution(path === undefined ? undefined : [path]);
			if (path === undefined) pendingPaths = null;
			else pendingPaths?.add(path);
			void scheduler.queue().catch((error: unknown) => logContinuationFailure("reference", "refresh", error));
		};
		this.registerEvent(this.app.metadataCache.on("changed", file => {
			if (isExternalFile(file)) return;
			refresh(file?.path);
		}));
		this.registerEvent(this.app.metadataCache.on("resolved", () => this.catalogReadService?.relations.retryPendingResolution()));
		this.registerEvent(this.app.vault.on("create", file => {
			if (!isExternalFile(file)) refresh(file.path);
		}));
		// 结构变化可能改变旧目标或嵌入的解析关系，继续保留全量保守刷新。
		this.registerEvent(this.app.vault.on("rename", () => refresh()));
		this.registerEvent(this.app.vault.on("delete", () => refresh()));
	}

	private broadcastAttachmentChanges(paths: readonly string[], resolutionChanged = false): void {
		for (const leaf of this.app.workspace.getLeavesOfType(KNOMO_VIEW_TYPE)) {
			if (leaf.view instanceof KnomoView) {
				leaf.view.handleAttachmentFilesChanged(paths, resolutionChanged);
			}
		}
	}

	private async loadSettingsSafely(): Promise<boolean> {
		try {
			await this.settingsService.loadSettings();
			return true;
		} catch {
			// 启动提示会干扰快速记录；读取失败时继续使用默认设置。
			return false;
		}
	}

	private async initializeTimeBuoyDefaultSafely(): Promise<void> {
		try {
			await this.settingsService.initializeTimeBuoyDefault();
		} catch {
			// 默认策略初始化失败时保持关闭，避免升级用户被意外扫描。
		}
	}

	private async initializeMonthlyExcludeDefaultSafely(): Promise<void> {
		try {
			await this.settingsService.initializeMonthlyExcludeDefault();
		} catch {
			// 默认排除初始化失败时保持当前状态，用户仍可在设置页重试。
		}
	}

	private async refreshDailyStatusSafely(dailyNoteService: DailyNoteService): Promise<void> {
		try {
			await dailyNoteService.refreshStatus();
		} catch {
			// 日记状态会在实际写入时再次校验，这里不弹启动提示。
		}
	}

	private openCatalogDataSettings(): void {
		const setting = (this.app as typeof this.app & {
			setting?: {
				open?: () => void;
				openTabById?: (id: string) => void;
			};
		}).setting;
		setting?.open?.();
		setting?.openTabById?.(this.manifest.id);
	}

	private async initializeAfterLayoutWithCatalogSafely(cancellationSignal?: AbortSignal): Promise<void> {
		const isCancelled = () => cancellationSignal?.aborted === true;
		try {
			if (this.runtimeInitializationPromise !== null
				&& await this.runtimeInitializationPromise) {
				if (isCancelled()) return;
				return;
			}
			if (isCancelled()) return;
			await this.catalogIndexCoordinator?.initialize();
			if (isCancelled()) return;
			await this.catalogReadService?.prime();
			if (isCancelled()) return;
		} catch {
			// 本机 Catalog 或兼容导入失败不能影响 Daily 快速记录能力。
		}
	}


	private runManualRefresh(): Promise<CatalogRefreshResult> {
		if (this.manualRefreshPromise !== null) {
			return this.manualRefreshPromise;
		}
		const refresh = this.memoCommandService?.refreshLocalCatalog() ?? Promise.resolve({
			scannedFiles: 0,
			created: 0,
			updated: 0,
			deleted: 0,
			skipped: 0,
			failed: 0,
			errors: [],
		});
		void this.favoriteService?.retry().catch(error => logContinuationFailure("view", "favorites-refresh", error));
		this.manualRefreshPromise = refresh
			.then(async (result) => {
				await this.refreshOpenViews();
				return result;
			})
			.finally(() => {
				this.manualRefreshPromise = null;
			});
		return this.manualRefreshPromise;
	}
}

function parseLogicalDate(value: string): Date {
	const match = /^(\d{4})-(\d{2})-(\d{2})$/u.exec(value);
	if (match === null) throw new Error(`Invalid logical date: ${value}`);
	const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
	if (formatDatePart(date) !== value) throw new Error(`Invalid logical date: ${value}`);
	return date;
}

const SUPPORTED_IMAGE_EXTENSIONS = new Set(["avif", "bmp", "gif", "jpeg", "jpg", "png", "svg", "webp"]);

function isSupportedImagePath(path: string): boolean {
	const extensionIndex = path.lastIndexOf(".");
	return extensionIndex !== -1 && SUPPORTED_IMAGE_EXTENSIONS.has(path.slice(extensionIndex + 1).toLowerCase());
}
