import type { App, TFile } from "obsidian";
import { t } from "../i18n";
import { isVaultFile } from "../utils/vault";
import type { MemoObservation, ObservationHandle } from "../types/catalog";
import type { TrashSnapshot, TrashWriteResult } from "../types/trash";
import { DailyMemoWriteGateway, StaleDailyWriteError, type PreparedDailyWrite } from "./DailyMemoWriteGateway";
import { findObservation, findAppendedObservation, getRawBlock, replaceObservation, insertRawBlock,
	type MarkdownCatalogCommitInput } from "./MarkdownMutationService";
import { TrashSnapshotStore, assertVaultPath, type TrashOperationStore } from "./TrashSnapshotStore";
import { buildDailyMemoPresentationChange, type ConfirmedDailyMemoPresentation } from "./DailyMemoPresentationChange";
import { logContinuationFailure } from "../utils/continuationDiagnostics";
import { collectRelationBlockAnchors } from "../utils/memoRelations";

export interface IndependentTrashOptions {
	onDeleteCommitStarted?: (file: TFile, sourceRevision: string, settled: Promise<boolean>) => void;
	onDailyConfirmed?: (presentation: ConfirmedDailyMemoPresentation, deletedTarget?: MemoObservation, beforeBlockAnchors?: Readonly<Record<string, number>>, snapshotId?: string, restored?: MemoObservation) => void;
	assertActive?: () => void;
	getLogicalDateForPath: (path: string) => string;
	// 返回 null 表示原路径已不适用；配置不可读必须抛错，不能猜测。
	getOriginalDailyFile: (path: string, date: string) => Promise<TFile | null>;
	getDailyFileForDate: (date: string) => Promise<TFile>;
	updateCatalogPartition: (input: MarkdownCatalogCommitInput) => Promise<void>;
	refreshCatalogPaths: (paths: readonly string[]) => Promise<void>;
	now?: () => Date;
	newSnapshotId?: () => string;
}

export class TrashDailyWriteError extends Error {
	constructor(readonly snapshotId: string, readonly dailyState: "before" | "after" | "changed" | "unreadable", reason: unknown) {
		super(`Trash Daily write not confirmed; snapshot retained (${snapshotId}, ${dailyState}): ${String(reason)}`);
		this.name = "TrashDailyWriteError";
	}
}

type PendingRestoreState =
	| {
		readonly stage: "unconfirmed";
		readonly snapshot: TrashSnapshot;
		readonly prepared: PreparedDailyWrite;
		readonly observation: MemoObservation;
	}
	| {
		readonly stage: "confirmed_cleanup_pending";
		readonly snapshot: TrashSnapshot;
		readonly observation: MemoObservation;
		readonly catalogUpdatePending: boolean;
	};

// 队列与清理重试仅存在于当前会话，不建立持久事务历史。
export class IndependentTrashService {
	private readonly cleanupOnly = new Map<string, PendingRestoreState>();

	constructor(private readonly app: App, readonly store: TrashSnapshotStore, private readonly options: IndependentTrashOptions,
		private readonly gateway = new DailyMemoWriteGateway(app)) {}


	delete(handle: ObservationHandle): Promise<TrashWriteResult> {
		const original = { ...handle };
		return this.serial(async (store) => {
			assertVaultPath(original.sourcePath);
			const file = this.app.vault.getAbstractFileByPath(original.sourcePath);
			if (!isVaultFile(file)) throw new Error("Daily file unavailable.");
			const logicalDate = this.options.getLogicalDateForPath(file.path);
			const prepared = await this.gateway.prepare({ file, logicalDate, expectedRevision: original.sourceRevision, requireDiskMatch: true,
				validateTarget: (path, date) => this.assertDailyTarget(path, date),
				update: (content, parsed) => {
					store.assertActive();
					this.options.assertActive?.();
					return replaceObservation(content, findObservation(parsed, original, file.path), "", true);
				} });
			const observation = findObservation(prepared.before, original, file.path);
			const snapshot: TrashSnapshot = { snapshotId: this.options.newSnapshotId?.() ?? randomSnapshotId(),
				deletedAt: (this.options.now?.() ?? new Date()).toISOString(), sourcePath: original.sourcePath,
				logicalDate, section: observation.section, rawBlock: getRawBlock(prepared.beforeContent, observation) };
			this.options.assertActive?.();
			await store.save(snapshot);
			let confirmed = false;
			let finish: ((confirmed: boolean) => void) | undefined;
			try {
				try { this.options.onDeleteCommitStarted?.(prepared.file, prepared.after.sourceRevision, new Promise(resolve => { finish = resolve; })); }
				catch (error) { logContinuationFailure("trash", "delete-refresh", error); }
				await this.commit(prepared, snapshot, store);
				confirmed = true;
				return { snapshotId: snapshot.snapshotId, state: "deleted", observation: null,
					catalogUpdatePending: await this.updateCatalog(prepared, snapshot.snapshotId, undefined, observation) };
			} finally {
				finish?.(confirmed);
			}
		});
	}

	isRestoreCleanupPending(snapshotId: string): boolean {
		return this.cleanupOnly.get(snapshotId)?.stage === "confirmed_cleanup_pending";
	}

	restore(selected: TrashSnapshot): Promise<TrashWriteResult> {
		const snapshot = structuredClone(selected);
		const snapshotId = snapshot.snapshotId;
		return this.serial(async (store) => {
			const pending = this.cleanupOnly.get(snapshotId);
			if (pending !== undefined) return this.finishRestore(snapshotId, store);
			try { await store.assertUnchanged(snapshot); }
			catch (error) { throw new Error(t("trash.restoreSnapshotError", { error: String(error) })); }
			const original = await this.options.getOriginalDailyFile(snapshot.sourcePath, snapshot.logicalDate);
			if (original !== null && original.path !== snapshot.sourcePath) throw new Error("Restore cannot follow a historical file move.");
			const file = original ?? await this.options.getDailyFileForDate(snapshot.logicalDate);
			assertVaultPath(file.path);
			if (!isVaultFile(file) || !file.path.endsWith(".md")) throw new Error("Restore Daily target unavailable.");
			const prepared = await this.gateway.prepare({ file, logicalDate: snapshot.logicalDate, expectedRevision: null, requireDiskMatch: true,
				validateTarget: (path, date) => this.assertDailyTarget(path, date),
				update: (content, parsed) => {
					store.assertActive();
					this.options.assertActive?.();
					return insertRawBlock(content, snapshot.rawBlock, snapshot.section, "bottom", parsed.observations, file.path);
				} });
			// 只比较真实声明，保留带下划线的历史 ID。网关在提交时复核同一份 beforeContent。
			const ids = Object.keys(collectRelationBlockAnchors(snapshot.rawBlock, "memo", true));
			if (ids.length) {
				const existing = ids.some(id => id.includes("_"))
					? collectRelationBlockAnchors(prepared.beforeContent, "file", true)
					: prepared.before.blockAnchors ?? collectRelationBlockAnchors(prepared.beforeContent);
				if (ids.some(id => existing[id])) throw new Error("Restore block ID already exists in target Daily.");
			}
			const observation = findAppendedObservation(prepared, snapshot.rawBlock, snapshot.section, "bottom");
			await store.assertUnchanged(snapshot);
			// 一旦可能写入，后续按钮只核对落盘并清理，不能再次追加。
			this.cleanupOnly.set(snapshotId, { stage: "unconfirmed", snapshot, prepared, observation });
			try { await this.commit(prepared, snapshot, store); }
			catch (error) {
				if (error instanceof TrashDailyWriteError && error.dailyState === "before" && prepared.mode === "vault_process") this.cleanupOnly.delete(snapshotId);
				throw error;
			}
			return this.finishRestore(snapshotId, store);
		});
	}

	purge(snapshot: TrashSnapshot): Promise<void> {
		const expected = structuredClone(snapshot);
		return this.serial(async (store) => {
			this.options.assertActive?.();
			await store.remove(expected);
		});
	}

	clear(): Promise<void> {
		return this.serial(async (store) => {
			this.options.assertActive?.();
			await store.clear();
			// 保留当前会话的恢复防重状态；Clear 不授权再次追加可能已落盘的正文。
		});
	}

	private async finishRestore(snapshotId: string, store: TrashOperationStore): Promise<TrashWriteResult> {
		let pending = this.cleanupOnly.get(snapshotId);
		if (!pending) throw new Error("Missing pending restore state.");
		if (pending.stage === "unconfirmed") {
			const state = await this.readDailyState(pending.prepared);
			if (state !== "after") throw new TrashDailyWriteError(pending.snapshot.snapshotId, state, "Restored content is not confirmed on disk; cleanup only.");
			const catalogUpdatePending = await this.updateCatalog(pending.prepared, pending.snapshot.snapshotId, pending.observation);
			// 首次确认完成后立即替换为轻量的待清理状态，释放整篇 Daily 原文、解析结果、编辑器与写入闭包。
			pending = {
				stage: "confirmed_cleanup_pending",
				snapshot: pending.snapshot,
				observation: pending.observation,
				catalogUpdatePending,
			};
			this.cleanupOnly.set(snapshotId, pending);
		}
		const { snapshot, observation, catalogUpdatePending } = pending;
		try {
			this.options.assertActive?.();
			await store.remove(snapshot, true);
			this.cleanupOnly.delete(snapshotId);
			return { snapshotId, state: "restored", observation, catalogUpdatePending };
		} catch (error) {
			return { snapshotId, state: "restored_cleanup_pending", observation, catalogUpdatePending,
				message: t("trash.restoredCleanupError", { error: String(error) }) };
		}
	}

	private async commit(prepared: PreparedDailyWrite, snapshot: TrashSnapshot, store: TrashOperationStore): Promise<void> {
		try {
			await store.assertUnchanged(snapshot);
			this.options.assertActive?.();
			await this.gateway.commit(prepared);
		} catch (error) { throw new TrashDailyWriteError(snapshot.snapshotId, await this.readDailyState(prepared), error); }
		const state = await this.readDailyState(prepared);
		if (state !== "after") throw new TrashDailyWriteError(snapshot.snapshotId, state, "Disk write is not confirmed.");
	}

	private assertDailyTarget(path: string, logicalDate: string): void {
		if (this.options.getLogicalDateForPath(path) !== logicalDate) throw new StaleDailyWriteError(path);
	}

	private assertConfirmedTarget(prepared: PreparedDailyWrite): void {
		this.options.assertActive?.();
		this.gateway.assertPreparedTarget(prepared);
	}

	private async readDailyState(prepared: PreparedDailyWrite): Promise<TrashDailyWriteError["dailyState"]> {
		try {
			this.assertConfirmedTarget(prepared);
			const content = await this.app.vault.read(prepared.file);
			this.assertConfirmedTarget(prepared);
			return content === prepared.afterContent ? "after" : content === prepared.beforeContent ? "before" : "changed";
		} catch { return "unreadable"; }
	}

	private async updateCatalog(prepared: PreparedDailyWrite, snapshotId: string, observation?: MemoObservation, deleted?: MemoObservation): Promise<boolean> {
		const presentationChange = buildDailyMemoPresentationChange(prepared, deleted ?? null, observation ?? null);
		try { this.options.onDailyConfirmed?.({ change: presentationChange, observations: prepared.after.observations, blockAnchors: prepared.after.blockAnchors }, deleted, prepared.before.blockAnchors, snapshotId, observation); }
		catch (error) { logContinuationFailure("trash", "confirmed-render", error); }
		try {
			this.options.assertActive?.();
			await this.options.updateCatalogPartition({ file: prepared.file, logicalDate: prepared.logicalDate,
				content: prepared.afterContent, parsed: prepared.after, insertedObservation: observation,
				presentationChange });
			return false;
		} catch (error) {
			logContinuationFailure("trash", "publication", error);
			await this.options.refreshCatalogPaths([prepared.file.path]).catch(() => undefined);
			return true;
		}
	}

	private serial<T>(action: (store: TrashOperationStore) => Promise<T>): Promise<T> {
		return this.store.runExclusive((store) => { this.options.assertActive?.(); return action(store); });
	}
}

function randomSnapshotId(): string {
	const bytes = new Uint8Array(16);
	crypto.getRandomValues(bytes);
	return `s_${Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("")}`;
}
