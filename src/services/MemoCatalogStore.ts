import { CatalogFileChangeTracker, readCatalogFileChanges } from "./CatalogFileChanges";
import type { CatalogChangeCursor, CatalogFileChanges } from "./CatalogFileChanges";
import type {
	CatalogAggregateSnapshot,
	CatalogCoverage,
	CatalogDailyAggregate,
	CatalogFilePartition,
	CatalogFileRecord,
	CatalogFileHeader,
	CatalogFileRevisionBatch,
	CatalogObservation,
	CatalogObservationSnapshot,
	CatalogQuery,
	CatalogQueryCountResult,
	CatalogQueryFilter,
	CatalogQueryPage,
	CatalogStoreLifecycle,
} from "../types/catalog";

import type { TimeBuoyObservationPage, TimeBuoyPageRequest } from "../types/timeBuoy";
import { TimeBuoyPageSelection } from "./TimeBuoyQuery";
import { getCatalogTextTerms, matchesSearchDate, matchesSearchTerms, narrowCatalogQuery } from "./SearchMatching";
import { normalizeSearchText } from "../utils/searchText";
import { incrementTagMemoCount } from "../utils/tags";
import { CooperativeYieldController, stableSortCooperatively } from "./CooperativeTask";

export const DEFAULT_CATALOG_COVERAGE: CatalogCoverage = {
	kind: "partial",
	coveredFromDate: null,
	pendingFileCount: 0,
	coveredFileCount: 0,
	totalFileCount: 0,
};

export const IN_MEMORY_CATALOG_OBSERVATION_LIMIT = 5_000;
export const CATALOG_OBSERVATION_READ_BATCH_LIMIT = 150;

export class CatalogQueryCancelledError extends Error {
	constructor() { super("Memo Catalog query cancelled."); this.name = "AbortError"; }
}

class InMemoryQueryInvalidatedError extends Error {}

export function createCatalogCountAbortError(signal?: AbortSignal): Error {
	const reason: unknown = signal?.reason;
	if (reason instanceof Error) return reason;
	const error = new Error("Memo Catalog count cancelled.");
	error.name = "AbortError";
	return error;
}

export interface CatalogMetaEntry {
	key: string;
	value: unknown;
}

export interface MemoCatalogStore {
	open(): Promise<void>;
	close(): void;
	getLifecycle(): CatalogStoreLifecycle;
	getRuntimeGeneration(): string;
	readFileChangesSince(previous?: CatalogChangeCursor): Promise<CatalogFileChanges>;
	getCatalogRevision(): Promise<number>;
	replaceFilePartition(partition: CatalogFilePartition, signal?: AbortSignal): Promise<number>;
	replaceFilePartitions(partitions: readonly CatalogFilePartition[], signal?: AbortSignal): Promise<number>;
	deleteFilePartition(sourcePath: string, signal?: AbortSignal, canDelete?: () => boolean, confirmAbsent?: () => Promise<boolean>): Promise<number | null>;
	getFile(sourcePath: string): Promise<CatalogFileRecord | null>;
	getFileRevisionBatch(sourcePath: string): Promise<CatalogFileRevisionBatch | null>;
	getObservation(observationKey: string): Promise<CatalogObservation | null>;
	readObservationSnapshot(observationKeys: readonly string[], signal?: AbortSignal): Promise<CatalogObservationSnapshot>;
	listFiles(): Promise<CatalogFileRecord[]>;
	listFileHeaders(): Promise<CatalogFileHeader[]>;
	count(request: CatalogQueryFilter, signal?: AbortSignal): Promise<CatalogQueryCountResult>;
	query(request: CatalogQuery, signal?: AbortSignal): Promise<CatalogQueryPage>;
	queryTimeBuoys(request: TimeBuoyPageRequest, signal?: AbortSignal): Promise<TimeBuoyObservationPage>;
	listDailyAggregates(fromDate?: string, toDate?: string): Promise<CatalogDailyAggregate[]>;
	readAggregateSnapshot(): Promise<CatalogAggregateSnapshot>;
	getCoverage(): Promise<CatalogCoverage>;
	setCoverage(coverage: CatalogCoverage, signal?: AbortSignal): Promise<void>;
	saveScanProgress(coverage: CatalogCoverage, metadata: readonly CatalogMetaEntry[], signal?: AbortSignal): Promise<void>;
	getMeta<T>(key: string): Promise<T | null>;
	setMeta<T>(key: string, value: T, signal?: AbortSignal): Promise<void>;
	deleteMeta(key: string, signal?: AbortSignal): Promise<void>;
	clear(preserveMetaKeys?: readonly string[], signal?: AbortSignal, isCurrent?: () => boolean): Promise<void>;
}

export function toCatalogFileHeader(file: CatalogFileHeader): CatalogFileHeader {
	return {
		sourcePath: file.sourcePath, sourceRevision: file.sourceRevision, logicalDate: file.logicalDate,
		mtime: file.mtime, size: file.size, parserVersion: file.parserVersion,
		settingsFingerprint: file.settingsFingerprint, observationCount: file.observationCount, auditedAt: file.auditedAt,
	};
}

export class InMemoryMemoCatalogStore implements MemoCatalogStore {
	private readonly fileChanges = new CatalogFileChangeTracker();
	private readonly files = new Map<string, CatalogFileRecord>();
	private readonly observations = new Map<string, CatalogObservation>();
	private readonly observationsByFile = new Map<string, string[]>();
	private readonly aggregates = new Map<string, CatalogFilePartition["aggregate"]>();
	private readonly metadata = new Map<string, unknown>();
	private catalogRevision = 0;
	private coverage: CatalogCoverage = { ...DEFAULT_CATALOG_COVERAGE };
	private capacityLimited = false;
	private snapshotClosed = false;
	private snapshotGeneration = 0;

	constructor(private readonly maxObservations = IN_MEMORY_CATALOG_OBSERVATION_LIMIT) {}

	async open(): Promise<void> { this.snapshotClosed = false; }
	async getCatalogRevision(): Promise<number> { return this.catalogRevision; }

	close(): void { this.snapshotClosed = true; this.snapshotGeneration++; this.fileChanges.clear(); }

	getRuntimeGeneration(): string { return String(this.snapshotGeneration); }
	readFileChangesSince(previous?: CatalogChangeCursor): Promise<CatalogFileChanges> {
		return readCatalogFileChanges(this, this.fileChanges, previous);
	}

	getLifecycle(): CatalogStoreLifecycle {
		return { state: "ready", persistent: false, writable: true, reason: null };
	}

	async replaceFilePartition(partition: CatalogFilePartition, signal?: AbortSignal): Promise<number> {
		return this.replaceFilePartitions([partition], signal);
	}

	async replaceFilePartitions(partitions: readonly CatalogFilePartition[], signal?: AbortSignal): Promise<number> {
		signal?.throwIfAborted();
		if (partitions.length === 0) {
			return this.catalogRevision;
		}
		for (const partition of partitions) {
			this.removeFilePartition(partition.file.sourcePath);
			this.files.set(partition.file.sourcePath, clone(partition.file));
			const keys: string[] = [];
			for (const observation of partition.observations) {
				this.observations.set(observation.observationKey, clone(observation));
				keys.push(observation.observationKey);
			}
			this.observationsByFile.set(partition.file.sourcePath, keys);
			this.aggregates.set(partition.file.sourcePath, clone(partition.aggregate));
		}
		this.catalogRevision += 1;
		this.trimToLimit();
		if (this.capacityLimited) this.fileChanges.clear();
		else this.fileChanges.record(this.catalogRevision, partitions.map(partition => partition.file.sourcePath));
		return this.catalogRevision;
	}

	async deleteFilePartition(sourcePath: string, signal?: AbortSignal, canDelete?: () => boolean, confirmAbsent?: () => Promise<boolean>): Promise<number | null> {
		if (confirmAbsent && !await confirmAbsent()) return null;
		signal?.throwIfAborted();
		if (canDelete?.() === false) return null;
		if (!this.files.has(sourcePath)) {
			return this.catalogRevision;
		}
		this.removeFilePartition(sourcePath);
		this.catalogRevision += 1;
		this.fileChanges.record(this.catalogRevision, [sourcePath]);
		return this.catalogRevision;
	}

	async getFile(sourcePath: string): Promise<CatalogFileRecord | null> {
		const file = this.files.get(sourcePath);
		return file === undefined ? null : clone(file);
	}

	async getFileRevisionBatch(sourcePath: string): Promise<CatalogFileRevisionBatch | null> {
		const file = this.files.get(sourcePath);
		if (file === undefined) return null;
		const observations = (this.observationsByFile.get(sourcePath) ?? [])
			.flatMap((key) => {
				const observation = this.observations.get(key);
				return observation === undefined ? [] : [clone(observation)];
			})
			.sort((left, right) => left.observationKey.localeCompare(right.observationKey));
		return { file: clone(file), observations, catalogRevision: this.catalogRevision };
	}

	async getObservation(observationKey: string): Promise<CatalogObservation | null> {
		const observation = this.observations.get(observationKey);
		return observation === undefined ? null : clone(observation);
	}

	readObservationSnapshot(observationKeys: readonly string[], signal?: AbortSignal): Promise<CatalogObservationSnapshot> {
		signal?.throwIfAborted();
		if (observationKeys.length > CATALOG_OBSERVATION_READ_BATCH_LIMIT) throw new RangeError("Catalog observation batch is too large.");
		const storeGeneration = this.getRuntimeGeneration();
		const observations = new Map([...new Set(observationKeys)].map(key => [key, this.observations.get(key)]));
		// 采集期间没有异步插入点；正文、revision 与 coverage 属于同一个内存状态。
		const snapshot: CatalogObservationSnapshot = { observations: observationKeys.map(key => {
			const observation = observations.get(key);
			return observation === undefined ? null : clone(observation);
		}), catalogRevision: this.catalogRevision, coverage: clone(this.coverage), lifecycle: this.getLifecycle(),
		storeGeneration, invalidated: this.snapshotClosed };
		return Promise.resolve().then(() => {
			signal?.throwIfAborted();
			return { ...snapshot, invalidated: snapshot.invalidated || storeGeneration !== this.getRuntimeGeneration() };
		});
	}

	async listFiles(): Promise<CatalogFileRecord[]> {
		return [...this.files.values()].map(clone).sort((left, right) => left.sourcePath.localeCompare(right.sourcePath));
	}

	async listFileHeaders(): Promise<CatalogFileHeader[]> {
		return [...this.files.values()].map(toCatalogFileHeader).sort((left, right) => left.sourcePath.localeCompare(right.sourcePath));
	}

	async count(request: CatalogQueryFilter, signal?: AbortSignal): Promise<CatalogQueryCountResult> {
		request = narrowCatalogQuery(request);
		signal?.throwIfAborted();
		const matches = createCatalogQueryMatcher(request);
		let count = 0;
		for (const observation of request.matchNone ? [] : this.observations.values()) {
			if (matches(observation)) {
				count += 1;
			}
		}
		return {
			count,
			catalogRevision: this.catalogRevision,
			coverage: clone(this.coverage),
			lifecycle: this.getLifecycle(),
		};
	}

	async query(request: CatalogQuery, signal?: AbortSignal): Promise<CatalogQueryPage> {
		signal?.throwIfAborted();
		request = { ...request, ...narrowCatalogQuery(request) };
		if (request.cursor !== undefined && request.cursor !== null && request.cursor.catalogRevision !== this.catalogRevision) {
			return emptyInvalidatedPage(this.catalogRevision, this.coverage);
		}
		const limit = clampPageLimit(request.limit);
		const assertCurrent = this.createQuerySnapshotGuard(signal);
		const runtime = signal === undefined ? undefined : { maxOperationsPerSlice: 4096, yieldControl: async () => {
			await new Promise<void>(resolve => window.setTimeout(resolve, 0));
			assertCurrent();
		} };
		const control = runtime === undefined ? null : new CooperativeYieldController(runtime);
		let cursorReads = 0;
		let observationsRead = 0;
		const matchesQuery = createCatalogQueryMatcher(request);
		const matches: CatalogObservation[] = [];
		try {
			assertCurrent();
			const observations: CatalogObservation[] = [];
			const collect = function* (store: InMemoryMemoCatalogStore) {
				if (request.observationKeys !== undefined) for (const key of new Set(request.observationKeys)) {
					const observation = store.observations.get(key);
					if (observation !== undefined) yield observation;
				}
				else if (request.sourcePaths === undefined) yield* store.observations.values();
				else for (const sourcePath of new Set(request.sourcePaths)) for (const key of store.observationsByFile.get(sourcePath) ?? []) {
					const observation = store.observations.get(key);
					if (observation !== undefined) yield observation;
				}
			};
			if (!request.matchNone) for (const observation of collect(this)) {
				observations.push(observation);
				if (control?.shouldYield()) await control.yieldNow();
			}
			const candidates = runtime === undefined ? observations.sort(compareCatalogObservations)
				: await stableSortCooperatively(observations, compareCatalogObservations, runtime);
			assertCurrent();
			for (const observation of candidates) {
				if (control?.shouldYield()) await control.yieldNow();
				cursorReads += 1;
				if (!isAfterCursor(observation, request)) continue;
				observationsRead += 1;
				if (!matchesQuery(observation)) continue;
				matches.push(clone(observation));
				if (matches.length > limit) break;
			}
			assertCurrent();
		} catch (error) {
			if (error instanceof InMemoryQueryInvalidatedError) return emptyInvalidatedPage(this.catalogRevision, this.coverage);
			throw error;
		}
		const hasNext = matches.length > limit;
		const items = matches.slice(0, limit);
		const last = items[items.length - 1];
		return {
			items,
			nextCursor: hasNext && last !== undefined ? {
				catalogRevision: this.catalogRevision,
				createdAtKey: last.createdAtKey,
				observationKey: last.observationKey,
			} : null,
			catalogRevision: this.catalogRevision,
			coverage: clone(this.coverage),
			lifecycle: this.getLifecycle(),
			metrics: { cursorReads, observationsRead, returned: items.length },
			invalidated: false,
		};
	}

	async queryTimeBuoys(request: TimeBuoyPageRequest, signal?: AbortSignal): Promise<TimeBuoyObservationPage> {
		signal?.throwIfAborted();
		const assertCurrent = this.createQuerySnapshotGuard(signal);
		const control = signal === undefined ? null : new CooperativeYieldController({ maxOperationsPerSlice: 4096, yieldControl: async () => {
			await new Promise<void>(resolve => window.setTimeout(resolve, 0));
			assertCurrent();
		} });
		const selection = new TimeBuoyPageSelection(request, this.catalogRevision, this.coverage);
		let cursorReads = 0;
		try {
			assertCurrent();
			if (!selection.invalidated) for (const observation of this.observations.values()) {
				if (control?.shouldYield()) await control.yieldNow();
				if (observation.timeBuoyDates.length === 0) continue;
				cursorReads++;
				selection.add({ observationKey: observation.observationKey, timeBuoyDates: observation.timeBuoyDates,
					createdAtKey: `${observation.logicalDate}T${observation.time}` });
			}
			assertCurrent();
		} catch (error) {
			if (error instanceof InMemoryQueryInvalidatedError) return { items: [], nextCursor: null, catalogRevision: this.catalogRevision,
				coverage: clone(this.coverage), lifecycle: this.getLifecycle(), invalidated: true,
				metrics: { cursorReads, observationsRead: 0, returned: 0 } };
			throw error;
		}
		const items = selection.items.slice(0, selection.limit).map((item) => clone(this.observations.get(item.observationKey)!));
		return { items, nextCursor: selection.nextCursor, catalogRevision: this.catalogRevision,
			coverage: clone(this.coverage), lifecycle: this.getLifecycle(), invalidated: selection.invalidated,
			metrics: { cursorReads, observationsRead: items.length, returned: items.length } };
	}

	private createQuerySnapshotGuard(signal?: AbortSignal): () => void {
		const generation = this.snapshotGeneration, revision = this.catalogRevision, coverageKey = JSON.stringify(this.coverage);
		return () => {
			signal?.throwIfAborted();
			if (this.snapshotClosed || generation !== this.snapshotGeneration) throw new CatalogQueryCancelledError();
			if (revision !== this.catalogRevision || coverageKey !== JSON.stringify(this.coverage)) throw new InMemoryQueryInvalidatedError();
		};
	}

	async listDailyAggregates(fromDate?: string, toDate?: string): Promise<CatalogDailyAggregate[]> {
		return this.collectDailyAggregates(fromDate, toDate);
	}

	readAggregateSnapshot(): Promise<CatalogAggregateSnapshot> {
		// 采集期间没有异步插入点，数据与元信息属于同一个内存状态。
		const generation = this.snapshotGeneration;
		return Promise.resolve({ aggregates: this.collectDailyAggregates(), catalogRevision: this.catalogRevision,
			coverage: clone(this.coverage), lifecycle: this.getLifecycle(), invalidated: this.snapshotClosed })
			.then(snapshot => ({ ...snapshot, invalidated: snapshot.invalidated || generation !== this.snapshotGeneration }));
	}

	private collectDailyAggregates(fromDate?: string, toDate?: string): CatalogDailyAggregate[] {
		const byDate = new Map<string, CatalogDailyAggregate>();
		for (const aggregate of this.aggregates.values()) {
			if ((fromDate !== undefined && aggregate.logicalDate < fromDate)
				|| (toDate !== undefined && aggregate.logicalDate > toDate)) {
				continue;
			}
			mergeAggregate(byDate, aggregate);
		}
		return [...byDate.values()].sort((left, right) => right.logicalDate.localeCompare(left.logicalDate));
	}

	async getCoverage(): Promise<CatalogCoverage> {
		return clone(this.coverage);
	}

	async setCoverage(coverage: CatalogCoverage, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		this.applyCoverage(coverage);
	}

	async saveScanProgress(coverage: CatalogCoverage, metadata: readonly CatalogMetaEntry[], signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		this.applyCoverage(coverage);
		for (const entry of metadata) this.metadata.set(entry.key, clone(entry.value));
	}

	private applyCoverage(coverage: CatalogCoverage): void {
		if (this.capacityLimited && this.files.size >= coverage.totalFileCount) {
			this.capacityLimited = false;
		}
		if (!this.capacityLimited) {
			this.coverage = clone(coverage);
			return;
		}
		const coveredFileCount = Math.min(this.files.size, coverage.totalFileCount);
		const pendingFileCount = Math.max(0, coverage.totalFileCount - coveredFileCount);
		this.coverage = pendingFileCount === 0
			? clone(coverage)
			: {
				...clone(coverage),
				kind: coverage.kind === "rebuilding" ? "rebuilding" : "partial",
				coveredFromDate: getEarliestStoredDate(this.files),
				coveredFileCount,
				pendingFileCount,
			};
	}

	async getMeta<T>(key: string): Promise<T | null> {
		const value = this.metadata.get(key);
		return value === undefined ? null : clone(value as T);
	}

	async setMeta<T>(key: string, value: T, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		this.metadata.set(key, clone(value));
	}

	async deleteMeta(key: string, signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		this.metadata.delete(key);
	}

	async clear(preserveMetaKeys: readonly string[] = [], signal?: AbortSignal, isCurrent = () => true): Promise<void> {
		signal?.throwIfAborted();
		if (!isCurrent()) throw new Error("Catalog rebuild expired.");
		this.snapshotGeneration++;
		this.fileChanges.clear();
		const preservedMeta = new Map<string, unknown>();
		for (const key of new Set(preserveMetaKeys)) {
			if (this.metadata.has(key)) preservedMeta.set(key, this.metadata.get(key));
		}
		this.files.clear();
		this.observations.clear();
		this.observationsByFile.clear();
		this.aggregates.clear();
		this.metadata.clear();
		for (const [key, value] of preservedMeta) this.metadata.set(key, value);
		this.catalogRevision += 1;
		this.coverage = { ...DEFAULT_CATALOG_COVERAGE };
		this.capacityLimited = false;
	}

	private removeFilePartition(sourcePath: string): void {
		for (const key of this.observationsByFile.get(sourcePath) ?? []) {
			this.observations.delete(key);
		}
		this.observationsByFile.delete(sourcePath);
		this.files.delete(sourcePath);
		this.aggregates.delete(sourcePath);
	}

	private trimToLimit(): void {
		if (this.observations.size <= this.maxObservations) {
			return;
		}
		const filesOldestFirst = [...this.files.values()].sort((left, right) =>
			left.logicalDate.localeCompare(right.logicalDate) || left.sourcePath.localeCompare(right.sourcePath));
		for (const file of filesOldestFirst) {
			if (this.observations.size <= this.maxObservations) {
				break;
			}
			this.removeFilePartition(file.sourcePath);
		}
		this.capacityLimited = true;
		this.coverage = {
			...this.coverage,
			kind: this.coverage.kind === "rebuilding" ? "rebuilding" : "partial",
			coveredFromDate: getEarliestStoredDate(this.files),
			coveredFileCount: this.files.size,
			pendingFileCount: Math.max(0, this.coverage.totalFileCount - this.files.size),
		};
	}
}

export class FallbackMemoCatalogStore implements MemoCatalogStore {
	private snapshotGeneration = 0;
	private active: MemoCatalogStore | null = null;
	private fallbackActive = false;
	private activatingFallback: Promise<void> | null = null;
	private lifecycle: CatalogStoreLifecycle = {
		state: "opening",
		persistent: true,
		writable: false,
		reason: null,
	};
	private recoveryNotificationPending = false;

	constructor(
		private readonly primary: MemoCatalogStore,
		private readonly fallback: MemoCatalogStore,
		private readonly onFallbackActivated: (() => void | Promise<void>) | null = null,
	) {}

	get isUsingFallback(): boolean {
		return this.fallbackActive;
	}

	async open(): Promise<void> {
		// 主库已连接时保留扫描和查询的代次，实际重连仍须使旧结果失效。
		if (this.active === this.primary && this.primary.getLifecycle().writable) return;
		this.snapshotGeneration++;
		this.lifecycle = {
			state: this.fallbackActive ? "retrying" : "opening",
			persistent: true,
			writable: false,
			reason: null,
		};
		try {
			await this.primary.open();
			this.active = this.primary;
			this.fallbackActive = false;
			this.lifecycle = this.primary.getLifecycle();
		} catch (error) {
			await this.fallback.open();
			this.active = this.fallback;
			this.fallbackActive = true;
			this.lifecycle = degradedLifecycle(error);
		}
	}

	close(): void {
		this.snapshotGeneration++;
		this.primary.close();
		this.fallback.close();
		this.active = null;
		this.lifecycle = degradedLifecycle("closed");
	}

	getRuntimeGeneration(): string {
		return `${this.snapshotGeneration}:${this.active?.getRuntimeGeneration() ?? ""}`;
	}

	async readFileChangesSince(previous?: CatalogChangeCursor): Promise<CatalogFileChanges> {
		const generation = this.getRuntimeGeneration();
		const snapshot = await this.run(store => store.readFileChangesSince(previous?.storeGeneration === generation
			? { ...previous, storeGeneration: store.getRuntimeGeneration() } : undefined));
		const storeGeneration = this.getRuntimeGeneration();
		return { ...snapshot, cursor: { ...snapshot.cursor, storeGeneration },
			sourcePaths: previous?.storeGeneration === generation ? snapshot.sourcePaths : null,
			invalidated: snapshot.invalidated || generation !== storeGeneration };
	}

	getLifecycle(): CatalogStoreLifecycle {
		return { ...this.lifecycle };
	}

	replaceFilePartition(partition: CatalogFilePartition, signal?: AbortSignal): Promise<number> {
		return this.run((store) => store.replaceFilePartition(partition, signal), signal);
	}
	replaceFilePartitions(partitions: readonly CatalogFilePartition[], signal?: AbortSignal): Promise<number> {
		return this.run((store) => store.replaceFilePartitions(partitions, signal), signal);
	}
	deleteFilePartition(sourcePath: string, signal?: AbortSignal, canDelete?: () => boolean, confirmAbsent?: () => Promise<boolean>): Promise<number | null> {
		return this.run((store) => store.deleteFilePartition(sourcePath, signal, canDelete, confirmAbsent), signal);
	}
	getFile(sourcePath: string): Promise<CatalogFileRecord | null> {
		return this.run((store) => store.getFile(sourcePath));
	}
	getFileRevisionBatch(sourcePath: string): Promise<CatalogFileRevisionBatch | null> {
		return this.run((store) => store.getFileRevisionBatch(sourcePath));
	}
	getObservation(observationKey: string): Promise<CatalogObservation | null> {
		return this.run((store) => store.getObservation(observationKey));
	}
	async readObservationSnapshot(observationKeys: readonly string[], signal?: AbortSignal): Promise<CatalogObservationSnapshot> {
		signal?.throwIfAborted();
		if (observationKeys.length > CATALOG_OBSERVATION_READ_BATCH_LIMIT) throw new RangeError("Catalog observation batch is too large.");
		const active = this.getActive(), storeGeneration = this.getRuntimeGeneration();
		const lifecycle = this.getLifecycle();
		try {
			const snapshot = await active.readObservationSnapshot(observationKeys, signal);
			signal?.throwIfAborted();
			return { ...snapshot, lifecycle, storeGeneration, invalidated: snapshot.invalidated
				|| storeGeneration !== this.getRuntimeGeneration() || active !== this.active
				|| JSON.stringify(lifecycle) !== JSON.stringify(this.getLifecycle())
				|| JSON.stringify(snapshot.lifecycle) !== JSON.stringify(active.getLifecycle()) };
		} catch (error) {
			signal?.throwIfAborted();
			// 当前请求固定来源；切换后由下一次完整读取接续，不能拼接主库与 fallback。
			if (active === this.primary && active === this.active && storeGeneration === this.getRuntimeGeneration()) await this.activateFallback();
			throw error;
		}
	}
	listFiles(): Promise<CatalogFileRecord[]> { return this.run((store) => store.listFiles()); }
	listFileHeaders(): Promise<CatalogFileHeader[]> { return this.run((store) => store.listFileHeaders()); }
	async count(request: CatalogQueryFilter, signal?: AbortSignal): Promise<CatalogQueryCountResult> {
		const result = await this.run((store) => store.count(request, signal), signal);
		return { ...result, lifecycle: this.getLifecycle() };
	}
	async query(request: CatalogQuery, signal?: AbortSignal): Promise<CatalogQueryPage> {
		const page = await this.run((store) => store.query(request, signal), signal);
		signal?.throwIfAborted();
		return { ...page, lifecycle: this.getLifecycle() };
	}
	async queryTimeBuoys(request: TimeBuoyPageRequest, signal?: AbortSignal): Promise<TimeBuoyObservationPage> {
		const page = await this.run((store) => store.queryTimeBuoys(request, signal), signal);
		signal?.throwIfAborted();
		return { ...page, lifecycle: this.getLifecycle() };
	}
	getCatalogRevision(): Promise<number> { return this.run((store) => store.getCatalogRevision()); }
	async readAggregateSnapshot(): Promise<CatalogAggregateSnapshot> {
		const active = this.getActive();
		const generation = this.snapshotGeneration;
		const lifecycle = this.getLifecycle();
		try {
			const snapshot = await active.readAggregateSnapshot();
			return { ...snapshot, lifecycle, invalidated: snapshot.invalidated || generation !== this.snapshotGeneration
				|| active !== this.active || JSON.stringify(lifecycle) !== JSON.stringify(this.getLifecycle())
				|| JSON.stringify(snapshot.lifecycle) !== JSON.stringify(active.getLifecycle()) };
		} catch (error) {
			// 本次读取固定来源，切换后由后续刷新重试完整快照，不混合两个 store。
			if (active === this.primary && active === this.active && generation === this.snapshotGeneration) await this.activateFallback();
			throw error;
		}
	}
	listDailyAggregates(fromDate?: string, toDate?: string): Promise<CatalogDailyAggregate[]> {
		return this.run((store) => store.listDailyAggregates(fromDate, toDate));
	}
	getCoverage(): Promise<CatalogCoverage> { return this.run((store) => store.getCoverage()); }
	setCoverage(coverage: CatalogCoverage, signal?: AbortSignal): Promise<void> {
		return this.saveScanProgress(coverage, [], signal);
	}

	async saveScanProgress(coverage: CatalogCoverage, metadata: readonly CatalogMetaEntry[], signal?: AbortSignal): Promise<void> {
		await this.run(async (store) => {
			if (store !== this.fallback) {
				await store.saveScanProgress(coverage, metadata, signal);
				return;
			}
			const files = await store.listFiles();
			const coveredFileCount = Math.min(files.length, coverage.totalFileCount);
			await store.saveScanProgress({
				...coverage,
				kind: coverage.kind === "rebuilding" ? "rebuilding" : "partial",
				coveredFromDate: files.map((file) => file.logicalDate).sort()[0] ?? null,
				coveredFileCount,
				pendingFileCount: Math.max(0, coverage.totalFileCount - coveredFileCount),
			}, metadata, signal);
		}, signal);
		signal?.throwIfAborted();
		this.lifecycle = coverage.kind === "rebuilding"
			? { state: "rebuilding", persistent: !this.fallbackActive, writable: true, reason: null }
			: this.fallbackActive ? degradedLifecycle("indexeddb_unavailable") : this.primary.getLifecycle();
	}
	getMeta<T>(key: string): Promise<T | null> { return this.run((store) => store.getMeta<T>(key)); }
	setMeta<T>(key: string, value: T, signal?: AbortSignal): Promise<void> { return this.run(store => store.setMeta(key, value, signal), signal); }
	deleteMeta(key: string, signal?: AbortSignal): Promise<void> { return this.run(store => store.deleteMeta(key, signal), signal); }
	clear(preserveMetaKeys?: readonly string[], signal?: AbortSignal, isCurrent?: () => boolean): Promise<void> {
		return this.run((store) => store.clear(preserveMetaKeys, signal, isCurrent));
	}

	private async run<T>(operation: (store: MemoCatalogStore) => Promise<T>, signal?: AbortSignal): Promise<T> {
		signal?.throwIfAborted();
		const active = this.getActive();
		const lifecycleBefore = active.getLifecycle();
		try {
			const result = await operation(active);
			if (active === this.primary) {
				this.lifecycle = this.primary.getLifecycle();
				if (lifecycleBefore.state === "read-only" || lifecycleBefore.state === "degraded") {
					this.notifyRecoveryNeeded();
				}
			}
			return result;
		} catch (error) {
			signal?.throwIfAborted();
			if (error instanceof CatalogQueryCancelledError) throw error;
			if (active !== this.primary) throw error;
			await this.activateFallback();
			return operation(this.fallback);
		}
	}

	private async activateFallback(): Promise<void> {
		if (this.active === this.fallback) return;
		if (this.activatingFallback !== null) return this.activatingFallback;
		this.snapshotGeneration++;
		this.activatingFallback = (async () => {
			await this.fallback.open();
			this.primary.close();
			this.active = this.fallback;
			this.fallbackActive = true;
			this.lifecycle = degradedLifecycle("indexeddb_unavailable");
			if (this.onFallbackActivated !== null) {
				this.notifyRecoveryNeeded();
			}
		})().finally(() => { this.activatingFallback = null; });
		return this.activatingFallback;
	}

	private getActive(): MemoCatalogStore {
		if (this.active === null) {
			throw new Error("Memo Catalog store is not open.");
		}
		return this.active;
	}

	private notifyRecoveryNeeded(): void {
		if (this.onFallbackActivated === null || this.recoveryNotificationPending) return;
		this.recoveryNotificationPending = true;
		void Promise.resolve(this.onFallbackActivated()).catch(() => undefined).finally(() => {
			this.recoveryNotificationPending = false;
		});
	}
}

export function normalizeCatalogText(value: string): string {
	return normalizeSearchText(value);
}

export function createCatalogQueryMatcher(
	request: CatalogQueryFilter,
	sourcePaths: ReadonlySet<string> | null = request.sourcePaths === undefined ? null : new Set(request.sourcePaths),
): (observation: CatalogObservation) => boolean {
	const tags = request.tags?.map(normalizeCatalogText).filter((tag) => tag.length > 0) ?? [];
	request = narrowCatalogQuery(request);
	const terms = getCatalogTextTerms(request);
	const linkTarget = request.linkTarget === undefined ? undefined : normalizeCatalogText(request.linkTarget);
	const imagePath = request.imagePath === undefined ? undefined : normalizeCatalogText(request.imagePath);
	const observationKeys = request.observationKeys === undefined ? null : new Set(request.observationKeys);
	return observation => !request.matchNone
		&& (observationKeys === null || observationKeys.has(observation.observationKey))
		&& (request.textTerms === undefined || observation.searchBody !== undefined)
		&& matchesSearchTerms(observation, terms)
		&& matchesSearchDate(observation.logicalDate, request.searchDate)
		&& (request.hasReference === undefined || (observation.explicitReferenceTargets.length > 0) === request.hasReference)
		&& tags.every((tag) => observation.tagKeys.some((observationTag) => (
			observationTag === tag || observationTag.startsWith(`${tag}/`)
		)))
		&& (request.exactTags ?? []).every(tag => observation.tagKeys.includes(tag))
		&& (linkTarget === undefined || observation.linkTargets.includes(linkTarget))
		&& (request.hasLink === undefined || (observation.hasLink === 1) === request.hasLink)
		&& (imagePath === undefined || observation.imagePaths.includes(imagePath))
		&& (request.hasImage === undefined || (observation.hasImage === 1) === request.hasImage)
		&& (request.hasTask === undefined || (observation.hasTask === 1) === request.hasTask)
		&& (request.hasTag === undefined || (observation.tags.length > 0) === request.hasTag)
		&& (request.hasTimeBuoy === undefined || (observation.hasTimeBuoy === 1) === request.hasTimeBuoy)
		&& (request.timeBuoyDate === undefined || observation.timeBuoyDates.includes(request.timeBuoyDate))
		&& (request.explicitReferenceTarget === undefined
			|| observation.explicitReferenceTargets.includes(request.explicitReferenceTarget))
		&& (request.fromDate === undefined || observation.logicalDate >= request.fromDate)
		&& (request.toDate === undefined || observation.logicalDate <= request.toDate)
		&& (request.monthDay === undefined || observation.logicalDate.slice(5) === request.monthDay)
		&& (request.excludeDate === undefined || observation.logicalDate !== request.excludeDate)
		&& (request.dayOfMonth === undefined || observation.logicalDate.slice(8) === request.dayOfMonth)
		&& (request.hour === undefined || Number.parseInt(observation.time.slice(0, 2), 10) === request.hour)
		&& (request.logicalDates === undefined || request.logicalDates.includes(observation.logicalDate))
		&& (sourcePaths === null || sourcePaths.has(observation.sourcePath));
}

export function compareCatalogObservations(left: CatalogObservation, right: CatalogObservation): number {
	// 排序与 IndexedDB 的字符串键及游标比较使用同一顺序。
	if (left.createdAtKey !== right.createdAtKey) return left.createdAtKey > right.createdAtKey ? -1 : 1;
	if (left.observationKey === right.observationKey) return 0;
	return left.observationKey > right.observationKey ? -1 : 1;
}

export function clampPageLimit(limit: number): number {
	return Math.max(1, Math.min(150, Math.trunc(limit)));
}

export function emptyInvalidatedPage(
	catalogRevision: number,
	coverage: CatalogCoverage,
	lifecycle: CatalogStoreLifecycle = { state: "ready", persistent: false, writable: true, reason: null },
): CatalogQueryPage {
	return {
		items: [],
		nextCursor: null,
		catalogRevision,
		coverage: clone(coverage),
		lifecycle: { ...lifecycle },
		metrics: { cursorReads: 0, observationsRead: 0, returned: 0 },
		invalidated: true,
	};
}

function getEarliestStoredDate(files: ReadonlyMap<string, CatalogFileRecord>): string | null {
	return [...files.values()].map((file) => file.logicalDate).sort()[0] ?? null;
}

function degradedLifecycle(reason: unknown): CatalogStoreLifecycle {
	return {
		state: "degraded",
		persistent: false,
		writable: true,
		reason: reason instanceof Error ? reason.message : String(reason),
	};
}

export function mergeAggregate(
	byDate: Map<string, CatalogDailyAggregate>,
	aggregate: CatalogFilePartition["aggregate"],
): void {
	const current = byDate.get(aggregate.logicalDate) ?? {
		logicalDate: aggregate.logicalDate,
		memoCount: 0,
		tagCount: 0,
		linkCount: 0,
		imageCount: 0,
		taskCount: 0,
		timeBuoyCount: 0,
		explicitReferenceCount: 0,
		explicitReferenceMemoCount: 0,
		explicitReferenceTargets: [],
		wordCount: 0,
		imageMemoCount: 0,
		taggedMemoCount: 0,
		untaggedMemoCount: 0,
		hourCounts: Array.from({ length: 24 }, () => 0),
		tagMemoCounts: {},
		tagSubtreeMemoCounts: {},
		tagDisplayNames: {},
	};
	current.memoCount += aggregate.memoCount;
	current.tagCount += aggregate.tagCount;
	current.linkCount += aggregate.linkCount;
	current.imageCount += aggregate.imageCount;
	current.taskCount += aggregate.taskCount;
	current.timeBuoyCount += aggregate.timeBuoyCount;
	current.explicitReferenceCount += aggregate.explicitReferenceCount;
	current.explicitReferenceMemoCount += aggregate.explicitReferenceMemoCount ?? 0;
	current.wordCount += aggregate.wordCount ?? 0;
	current.imageMemoCount += aggregate.imageMemoCount ?? 0;
	current.taggedMemoCount += aggregate.taggedMemoCount ?? 0;
	current.untaggedMemoCount += aggregate.untaggedMemoCount ?? 0;
	for (let hour = 0; hour < current.hourCounts.length; hour += 1) {
		current.hourCounts[hour] += aggregate.hourCounts?.[hour] ?? 0;
	}
	for (const [key, count] of Object.entries(aggregate.tagMemoCounts ?? {})) {
		incrementTagMemoCount(current.tagMemoCounts, key, count);
	}
	for (const [key, count] of Object.entries(aggregate.tagSubtreeMemoCounts)) {
		incrementTagMemoCount(current.tagSubtreeMemoCounts, key, count);
	}
	for (const [key, label] of Object.entries(aggregate.tagDisplayNames ?? {})) {
		if (!Object.prototype.hasOwnProperty.call(current.tagDisplayNames, key)) {
			Object.defineProperty(current.tagDisplayNames, key, { value: label, writable: true, enumerable: true, configurable: true });
		}
	}
	for (const target of aggregate.explicitReferenceTargets) {
		if (!current.explicitReferenceTargets.includes(target)) {
			current.explicitReferenceTargets.push(target);
		}
	}
	byDate.set(aggregate.logicalDate, current);
}

function isAfterCursor(observation: CatalogObservation, request: CatalogQuery): boolean {
	const cursor = request.cursor;
	if (cursor === undefined || cursor === null) {
		return true;
	}
	return observation.createdAtKey < cursor.createdAtKey
		|| (observation.createdAtKey === cursor.createdAtKey && observation.observationKey < cursor.observationKey);
}

function clone<T>(value: T): T {
	return structuredClone(value);
}
