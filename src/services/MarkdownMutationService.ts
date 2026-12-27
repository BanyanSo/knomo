import { normalizePath, TFile } from "obsidian";
import type { App } from "obsidian";

import type { MemoObservation, ObservationHandle } from "../types/catalog";
import type { DailyInsertPosition } from "../types/settings";
import { KnomoError } from "../types/serviceError";
import { logContinuationFailure } from "../utils/continuationDiagnostics";
import type {
	MarkdownBlockReferenceInput,
	MarkdownBlockReferenceResult,
	MarkdownCreateInput,
	MarkdownEditInput,
	MarkdownMutationResult,
	MarkdownMutationService as MarkdownMutationContract,
	MarkdownTaskInput,
} from "../types/memoOperations";
import { formatDatePart, formatTimePart } from "../utils/date";
import { isMemoContinuationLine } from "../utils/markdown";
import { advanceMarkdownFence } from "../utils/markdownLines";
import { isVaultFile } from "../utils/vault";
import type { DiaryMemoParseResult } from "./DiaryMemoParser";
import {
	DailyMemoWriteGateway,
	StaleDailyWriteError,
	type PreparedDailyWrite,
} from "./DailyMemoWriteGateway";
import { MarkdownBlockService } from "./MarkdownBlockService";
import { buildDailyMemoPresentationChange, createDailyMemoBodyProof, type DailyMemoBodyProof, type DailyMemoPresentationChange, type ConfirmedDailyMemoPresentation } from "./DailyMemoPresentationChange";

export interface MarkdownCatalogCommitInput {
	file: TFile;
	logicalDate: string;
	content: string;
	parsed: DiaryMemoParseResult;
	insertedObservation?: MemoObservation;
	presentationChange?: DailyMemoPresentationChange;
}

export interface MarkdownMutationServiceOptions {
	onDailyConfirmed?: (presentation: ConfirmedDailyMemoPresentation) => void;
	canPresentDailyChange?: (change: DailyMemoPresentationChange) => boolean;
	onCatalogUpdateSettled?: (change: DailyMemoPresentationChange) => void;
	getWriteHeading: () => string | null;
	getDailyFileForDate: (logicalDate: string) => Promise<TFile>;
	getLogicalDateForPath: (sourcePath: string) => string;
	getMemoTimeFormat: () => "HH:mm" | "HH:mm:ss";
	getInsertPosition?: () => DailyInsertPosition;
	updateCatalogPartition: (input: MarkdownCatalogCommitInput) => Promise<void>;
	refreshCatalogPaths: (paths: readonly string[]) => Promise<void>;
	now?: () => Date;
	random?: () => number;
}

export class MarkdownMutationStaleError extends Error {
	constructor(path: string) {
		super(`Daily observation is stale or ambiguous: ${path}`);
		this.name = "MarkdownMutationStaleError";
	}
}

export class DailySourceUnavailableError extends Error {
	constructor(path: string) {
		super(`Daily file is unavailable: ${path}`);
		this.name = "DailySourceUnavailableError";
	}
}

export class UnsafeDailyInsertError extends KnomoError {
	constructor(readonly diagnostics: {
		reason: string;
		sourcePath?: string;
		section: string | null;
		insertPosition: DailyInsertPosition;
		beforeCount: number;
		afterCount?: number;
	}) {
		super("daily_insert_unsafe");
		this.name = "UnsafeDailyInsertError";
	}
}

export class MarkdownMutationService implements MarkdownMutationContract {
	private readonly blockService = new MarkdownBlockService();
	private readonly now: () => Date;
	private readonly random: () => number;
	private readonly catalogUpdateQueues = new Map<string, Promise<void>>();
	private readonly anchorWrites = new Map<string, { file: TFile; events: number; listeners: Map<object, (confirmed: boolean) => void> }>();

	constructor(
		private readonly app: App,
		private readonly options: MarkdownMutationServiceOptions,
		private readonly dailyGateway = new DailyMemoWriteGateway(app),
	) {
		this.now = options.now ?? (() => new Date());
		this.random = options.random ?? Math.random;
	}

	isAnchorWritePending(path?: string): boolean {
		return path === undefined ? this.anchorWrites.size > 0 : this.anchorWrites.has(path);
	}

	// modify 可以在 Vault.process 返回前发出；先留住展示，失败时交还原刷新入口。
	deferAnchorModify(file: TFile, owner: object, finish: (confirmed: boolean) => void): boolean {
		const write = this.anchorWrites.get(file.path);
		if (!write || write.file !== file || this.app.vault.getAbstractFileByPath(file.path) !== file) return false;
		write.events++;
		write.listeners.set(owner, finish);
		return true;
	}

	async create(input: MarkdownCreateInput): Promise<MarkdownMutationResult> {
		const content = normalizeMemoInput(input.content);
		if (content.trim().length === 0) throw new Error("Memo content is empty.");
		const createdAt = input.createdAt ?? this.now();
		const logicalDate = input.targetLogicalDate ?? formatDatePart(createdAt);
		const file = await this.options.getDailyFileForDate(logicalDate);
		const { rawBlock } = this.blockService.serializeObservation({ content,
			time: formatTimePart(createdAt, this.options.getMemoTimeFormat()), existingBlockId: null, blockAnchor: null });
		return this.appendRawBlock(file, logicalDate, rawBlock, input.onDailyCommitted, input.validateImageSource);
	}

	async edit(input: MarkdownEditInput): Promise<MarkdownMutationResult> {
		const content = normalizeMemoInput(input.content);
		if (content.trim().length === 0) throw new Error("Memo content is empty.");
		const file = this.getSourceFile(input.observation.sourcePath);
		const logicalDate = this.options.getLogicalDateForPath(file.path);
		return this.withStaleRefresh([file.path], async () => {
			let beforeObservation: MemoObservation | null = null;
			let afterRawBlock = "";
			let expectedBlockId: string | null = null;
			const prepared = await this.dailyGateway.prepare({
				file,
				logicalDate,
				expectedRevision: input.observation.sourceRevision,
				validateTarget: (path, date) => this.assertDailyTarget(path, date),
				update: (currentContent, parsed) => {
					input.validateImageSource?.(file.path);
					beforeObservation = findObservation(parsed, input.observation, file.path);
					const serialized = this.blockService.serializeObservation(beforeObservation, content);
					afterRawBlock = serialized.rawBlock;
					expectedBlockId = serialized.existingBlockId;
					return replaceObservation(currentContent, beforeObservation, afterRawBlock, false);
				},
			});
			const changed = findReplacementObservation(prepared, requireObservation(beforeObservation), afterRawBlock, expectedBlockId);
			const catalogUpdatePending = await this.commitAndUpdateCatalog(prepared, input.onDailyCommitted, undefined, requireObservation(beforeObservation), changed, true);
			return committedResult(changed, catalogUpdatePending);
		});
	}

	async toggleTask(input: MarkdownTaskInput): Promise<MarkdownMutationResult> {
		const file = this.getSourceFile(input.observation.sourcePath);
		const logicalDate = this.options.getLogicalDateForPath(file.path);
		return this.withStaleRefresh([file.path], async () => {
			let beforeObservation: MemoObservation | null = null;
			let afterRawBlock = "";
			const prepared = await this.dailyGateway.prepare({
				file,
				logicalDate,
				expectedRevision: input.observation.sourceRevision,
				validateTarget: (path, date) => this.assertDailyTarget(path, date),
				update: (currentContent, parsed) => {
					beforeObservation = findObservation(parsed, input.observation, file.path);
					const task = beforeObservation.tasks.find((candidate) => candidate.taskIndex === input.taskIndex);
					if (task === undefined) {
						throw new MarkdownMutationStaleError(file.path);
					}
					afterRawBlock = toggleRawBlockTask(
						getRawBlock(currentContent, beforeObservation),
						task.lineOffset,
						input.checked,
					);
					return replaceObservation(currentContent, beforeObservation, afterRawBlock, false);
				},
			});
			const before = requireObservation(beforeObservation);
			const changed = findReplacementObservation(prepared, before, afterRawBlock, before.existingBlockId);
			const catalogUpdatePending = await this.commitAndUpdateCatalog(prepared, undefined, undefined, requireObservation(beforeObservation), changed);
			return committedResult(changed, catalogUpdatePending);
		});
	}

	async createBlockReference(input: MarkdownBlockReferenceInput): Promise<MarkdownBlockReferenceResult> {
		const file = this.getSourceFile(input.observation.sourcePath);
		const logicalDate = this.options.getLogicalDateForPath(file.path);
		return this.withStaleRefresh([file.path], async () => {
			let beforeObservation: MemoObservation | null = null;
			let afterRawBlock = "";
			let blockId = "";
			const prepared = await this.dailyGateway.prepare({
				file,
				logicalDate,
				expectedRevision: input.observation.sourceRevision,
				validateTarget: (path, date) => this.assertDailyTarget(path, date),
				update: (content, parsed) => {
					input.validateSelection?.();
					beforeObservation = findObservation(parsed, input.observation, file.path);
					if (beforeObservation.existingBlockId !== null) {
						blockId = beforeObservation.existingBlockId;
						if (parsed.blockAnchors?.[blockId] !== 1) throw new KnomoError("memo_reference_ambiguous");
						afterRawBlock = getRawBlock(content, beforeObservation);
						return content;
					}
					if (blockId.length === 0) blockId = this.createUniqueBlockId(content);
					if (hasBlockId(content, blockId)) throw new MarkdownMutationStaleError(file.path);
					afterRawBlock = this.blockService.serializeObservation(beforeObservation, beforeObservation.content, blockId).rawBlock;
					return replaceObservation(content, beforeObservation, afterRawBlock, false);
				},
			});
			const current = requireObservation(beforeObservation);
			if (current.existingBlockId !== null) {
				return { ...committedResult(current, false), blockId };
			}
			const changed = findReplacementObservation(prepared, current, afterRawBlock, blockId);
			const catalogUpdatePending = await this.commitAndUpdateCatalog(prepared, undefined, undefined, requireObservation(beforeObservation), changed, false, true);
			return { ...committedResult(changed, catalogUpdatePending), blockId };
		});
	}

	private async appendRawBlock(
		file: TFile,
		logicalDate: string,
		rawBlock: string,
		onDailyCommitted?: (diskConfirmed?: boolean) => void,
		validateImageSource?: (sourcePath: string) => void,
	): Promise<MarkdownMutationResult> {
		return this.withStaleRefresh([file.path], async () => {
			const position = this.options.getInsertPosition?.() ?? "bottom";
			const section = this.options.getWriteHeading();
			const prepared = await this.dailyGateway.prepare({
				file,
				logicalDate,
				expectedRevision: null,
				validateTarget: (path, date) => this.assertDailyTarget(path, date),
				update: (content, parsed) => {
					// 使用实际落盘文件，在 prepare 与 commit 重放时分别检查图片来源。
					validateImageSource?.(file.path);
					return insertRawBlock(content, rawBlock, section, position, parsed.observations, file.path);
				},
			});
			const created = findAppendedObservation(prepared, rawBlock, section, position);
			const catalogUpdatePending = await this.commitAndUpdateCatalog(prepared, onDailyCommitted, created);
			return committedResult(created, catalogUpdatePending);
		});
	}

	private async commitAndUpdateCatalog(
		prepared: PreparedDailyWrite,
		onDailyCommitted?: (diskConfirmed?: boolean) => void,
		insertedObservation?: MemoObservation,
		changedBefore: MemoObservation | null = null,
		changedAfter: MemoObservation | null = insertedObservation ?? null,
		retainRandomReunion = false,
		updateExistingOnly = false,
	): Promise<boolean> {
		let bodyProof: DailyMemoBodyProof | undefined;
		if ((retainRandomReunion || updateExistingOnly) && this.options.onDailyConfirmed) {
			try { bodyProof = await createDailyMemoBodyProof(prepared.afterContent); }
			catch (error) { logContinuationFailure("save", "continuation-proof", error); }
		}
		const presentationChange = buildDailyMemoPresentationChange(prepared, changedBefore, changedAfter);
		if (updateExistingOnly) presentationChange.updateExistingOnly = true;
		const anchorWrite = updateExistingOnly && this.options.onDailyConfirmed && !this.anchorWrites.has(prepared.sourcePath)
			? { file: prepared.file, events: 0, listeners: new Map<object, (confirmed: boolean) => void>() } : null;
		if (anchorWrite) this.anchorWrites.set(prepared.sourcePath, anchorWrite);
		let diskConfirmed = false, presented = false;
		try {
			await this.dailyGateway.commit(prepared);
			// 编辑器事务不等于落盘；锚点交接也要核对提前通知时是否又有外部覆盖。
			diskConfirmed = prepared.mode !== "active_editor" && !updateExistingOnly;
			if (!diskConfirmed && (onDailyCommitted || this.options.onDailyConfirmed)) {
				const events = anchorWrite?.events;
				try { diskConfirmed = await this.dailyGateway.isCommittedContentCurrent(prepared) && events === anchorWrite?.events; }
				catch { diskConfirmed = false; }
			}
			try {
				if (diskConfirmed && this.options.onDailyConfirmed && (this.options.canPresentDailyChange?.(presentationChange) ?? true)) {
					this.options.onDailyConfirmed({ change: presentationChange, observations: prepared.after.observations,
						blockAnchors: prepared.after.blockAnchors, ...(bodyProof ? { bodyProof } : {}) });
					presented = true;
				}
			} catch (error) { logContinuationFailure("save", "confirmed-render", error); }
		} finally {
			if (anchorWrite) {
				this.anchorWrites.delete(prepared.sourcePath);
				for (const finish of anchorWrite.listeners.values()) {
					try { finish(presented); }
					catch (error) { logContinuationFailure("view", "anchor-source-refresh", error); }
				}
			}
		}
		try {
			onDailyCommitted?.(diskConfirmed);
		} catch (error) {
			// Daily 已提交，阶段观察者失败不能反向把正文保存标记为失败。
			logContinuationFailure("save", "daily-observer", error);
		}
		const catalogUpdate = this.enqueueCatalogUpdate({
			file: prepared.file, logicalDate: prepared.logicalDate, content: prepared.afterContent,
			parsed: prepared.after, presentationChange,
			...(insertedObservation === undefined ? {} : { insertedObservation }),
		});
		try {
			await catalogUpdate;
			return false;
		} catch (error) {
			logContinuationFailure("save", "publication", error);
			void this.options.refreshCatalogPaths([prepared.file.path]).catch(() => undefined);
			return true;
		} finally {
			if (onDailyCommitted || this.options.onDailyConfirmed) {
				try { this.options.onCatalogUpdateSettled?.(presentationChange); }
				catch (error) { logContinuationFailure("save", "settled-observer", error); }
			}
		}
	}

	private enqueueCatalogUpdate(input: MarkdownCatalogCommitInput): Promise<void> {
		const sourcePath = normalizePath(input.file.path);
		const previous = this.catalogUpdateQueues.get(sourcePath) ?? Promise.resolve();
		const queued = previous
			.catch(() => undefined)
			.then(() => this.options.updateCatalogPartition(input));
		this.catalogUpdateQueues.set(sourcePath, queued);
		void queued.then(
			() => {
				if (this.catalogUpdateQueues.get(sourcePath) === queued) this.catalogUpdateQueues.delete(sourcePath);
			},
			() => {
				if (this.catalogUpdateQueues.get(sourcePath) === queued) this.catalogUpdateQueues.delete(sourcePath);
			},
		);
		return queued;
	}

	private assertDailyTarget(path: string, logicalDate: string): void {
		try {
			if (this.options.getLogicalDateForPath(path) === logicalDate) return;
		} catch {
			// 配置不可读或路径不再属于 Daily 时，旧准备结果不再有写入权限。
			throw new StaleDailyWriteError(path);
		}
		throw new StaleDailyWriteError(path);
	}

	private getSourceFile(sourcePath: string): TFile {
		const file = this.app.vault.getAbstractFileByPath(normalizePath(sourcePath));
		if (!isVaultFile(file)) throw new DailySourceUnavailableError(sourcePath);
		return file;
	}

	private createUniqueBlockId(content: string): string {
		const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
		for (let attempt = 0; attempt < 1000; attempt += 1) {
			let blockId = "";
			for (let index = 0; index < 6; index += 1) {
				blockId += chars.charAt(Math.min(Math.floor(this.random() * chars.length), chars.length - 1));
			}
			if (!hasBlockId(content, blockId)) return blockId;
		}
		throw new Error("Unable to create a unique reference block ID.");
	}

	private async withStaleRefresh<T>(paths: readonly string[], action: () => Promise<T>): Promise<T> {
		try {
			return await action();
		} catch (error) {
			if (!isStaleError(error)) throw error;
			await this.options.refreshCatalogPaths(paths).catch(() => undefined);
			throw error instanceof MarkdownMutationStaleError
				? error
				: new MarkdownMutationStaleError(paths[0] ?? "unknown");
		}
	}
}

function normalizeMemoInput(input: string): string {
	return input.replace(/\r\n/gu, "\n").replace(/\r/gu, "\n");
}

function committedResult(
	observation: MemoObservation | null,
	catalogUpdatePending: boolean,
): MarkdownMutationResult {
	return {
		status: "committed",
		observation,
		catalogUpdatePending,
	};
}

export function findObservation(
	parsed: DiaryMemoParseResult,
	handle: ObservationHandle,
	actualPath: string,
): MemoObservation {
	if (normalizePath(handle.sourcePath) !== normalizePath(actualPath)
		|| parsed.sourceRevision !== handle.sourceRevision) {
		throw new MarkdownMutationStaleError(actualPath);
	}
	const matches = parsed.observations.filter((item) => item.sourceRevision === handle.sourceRevision
		&& item.startLine === handle.startLine
		&& item.endLine === handle.endLine
		&& item.rawBlockHash === handle.rawBlockHash);
	if (matches.length !== 1) throw new MarkdownMutationStaleError(actualPath);
	return matches[0];
}

function requireObservation(observation: MemoObservation | null): MemoObservation {
	if (observation === null) throw new Error("Daily observation was not resolved.");
	return observation;
}

function findReplacementObservation(
	prepared: PreparedDailyWrite,
	before: MemoObservation,
	afterRawBlock: string,
	existingBlockId: string | null,
): MemoObservation {
	const matches = prepared.after.observations.filter((item) => item.startLine === before.startLine
		&& item.existingBlockId === existingBlockId
		&& normalizeRawBlock(getRawBlock(prepared.afterContent, item)) === normalizeRawBlock(afterRawBlock));
	if (matches.length !== 1) throw new Error("Changed Daily observation is not unique.");
	return matches[0];
}

export function findAppendedObservation(
	prepared: PreparedDailyWrite,
	rawBlock: string,
	section: string | null,
	position: DailyInsertPosition,
): MemoObservation {
	const reject = (reason: string): never => {
		throw new UnsafeDailyInsertError({ reason, sourcePath: prepared.file.path, section,
			insertPosition: position, beforeCount: prepared.before.observations.length,
			afterCount: prepared.after.observations.length });
	};
	if (prepared.after.observations.length !== prepared.before.observations.length + 1) {
		reject("Create must add exactly one parsed memo observation.");
	}
	const matches = prepared.after.observations.filter((item) => item.section === section
		&& normalizeRawBlock(getRawBlock(prepared.afterContent, item)) === normalizeRawBlock(rawBlock))
		.sort((left, right) => position === "top"
			? left.startLine - right.startLine
			: right.startLine - left.startLine);
	if (matches.length === 0) reject("Created Daily observation was not parsed.");
	return matches[0];
}

function isStaleError(error: unknown): boolean {
	return error instanceof MarkdownMutationStaleError || error instanceof StaleDailyWriteError;
}

function normalizeRawBlock(value: string): string {
	return value.replace(/\r\n|\r/gu, "\n").replace(/\n$/u, "");
}

export function getRawBlock(content: string, observation: MemoObservation): string {
	const range = getObservationRange(content, observation);
	return content.slice(range.start, range.end);
}

export function replaceObservation(
	content: string,
	observation: MemoObservation,
	replacement: string,
	removeLineEnding: boolean,
): string {
	const range = getObservationRange(content, observation);
	const end = removeLineEnding ? range.nextLineStart : range.end;
	return `${content.slice(0, range.start)}${replacement}${content.slice(end)}`;
}

function getObservationRange(
	content: string,
	observation: MemoObservation,
): { start: number; end: number; nextLineStart: number } {
	const starts = getLineStarts(content);
	const start = starts[observation.startLine];
	if (start === undefined) throw new MarkdownMutationStaleError(observation.sourcePath);
	const nextLineStart = starts[observation.endLine + 1] ?? content.length;
	let end = nextLineStart;
	if (end > start && content.charAt(end - 1) === "\n") end -= 1;
	if (end > start && content.charAt(end - 1) === "\r") end -= 1;
	return { start, end, nextLineStart };
}

function getLineStarts(content: string): number[] {
	const starts = [0];
	for (let index = 0; index < content.length; index += 1) {
		if (content.charAt(index) === "\n") starts.push(index + 1);
	}
	return starts;
}

export function insertRawBlock(
	content: string,
	rawBlock: string,
	section: string | null,
	position: DailyInsertPosition,
	observations: readonly MemoObservation[],
	sourcePath: string,
): string {
	const firstLine = rawBlock.split(/\r\n|\r|\n/u, 1)[0] ?? "";
	if (!/^-(?: | {3})(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?: |$)/u.test(firstLine)) {
		throw new Error("A Daily memo raw block must start with a valid root-level time line.");
	}
	const eol = content.includes("\r\n") ? "\r\n" : "\n";
	const normalizedBlock = rawBlock.replace(/\r\n|\r|\n/gu, eol).replace(/(?:\r\n|\n)$/u, "");
	const { headings, unsafeFrom } = findHeadingOffsets(content, observations);
	const insert = (offset: number, block = normalizedBlock): string => {
		if (unsafeFrom !== null && offset > unsafeFrom) {
			throw new UnsafeDailyInsertError({ reason: "Unclosed outer frontmatter or code fence.",
				sourcePath, section, insertPosition: position, beforeCount: observations.length });
		}
		return insertAtOffset(content, offset, block, eol);
	};
	if (section === null) {
		const rootStart = findRootContentStart(content);
		const rootEnd = headings[0]?.start ?? content.length;
		const offset = position === "top"
			? rootStart
			: findBottomInsertOffset(content, rootStart, rootEnd);
		return insert(offset);
	}
	const headingIndex = headings.findIndex((heading) => heading.text.trim() === section.trim());
	if (headingIndex === -1) {
		const sectionBlock = `${section.replace(/\r\n|\r|\n/gu, "").trim()}${eol}${normalizedBlock}`;
		return insert(content.length, sectionBlock);
	}
	const offset = position === "top"
		? headings[headingIndex]?.contentStart ?? content.length
		: findBottomInsertOffset(
			content,
			headings[headingIndex]?.contentStart ?? content.length,
			headings[headingIndex + 1]?.start ?? content.length,
		);
	return insert(offset);
}

function insertAtOffset(content: string, offset: number, block: string, eol: string): string {
	let prefix = content.slice(0, offset);
	const suffix = content.slice(offset);
	if (prefix.length > 0 && !/(?:\r\n|\n)$/u.test(prefix)) prefix += eol;
	return `${prefix}${block}${eol}${suffix}`;
}

function findHeadingOffsets(content: string, observations: readonly MemoObservation[]): {
	headings: Array<{ start: number; contentStart: number; text: string }>;
	unsafeFrom: number | null;
} {
	const starts = getLineStarts(content);
	const result: Array<{ start: number; contentStart: number; text: string }> = [];
	let fence: string | null = null;
	let frontmatter = content.slice(0, getLineEnd(content, starts, 0)).trim() === "---";
	let unsafeFrom: number | null = frontmatter ? 0 : null;
	let observationIndex = 0;
	for (let lineIndex = 0; lineIndex < starts.length; lineIndex += 1) {
		// Parser 是 Memo 行归属的唯一事实来源；有序区间只前进一次。
		while (observationIndex < observations.length && observations[observationIndex].endLine < lineIndex) observationIndex += 1;
		const observation = observations[observationIndex];
		if (observation !== undefined && observation.startLine <= lineIndex) {
			lineIndex = observation.endLine;
			continue;
		}
		const start = starts[lineIndex] ?? 0;
		const rawLine = content.slice(start, getLineEnd(content, starts, lineIndex));
		const line = lineIndex === 0 ? rawLine.replace(/^\uFEFF/u, "") : rawLine;
		if (frontmatter) {
			if (lineIndex > 0 && (line.trim() === "---" || line.trim() === "...")) {
				frontmatter = false;
				unsafeFrom = null;
			}
			continue;
		}
		const wasFenced = fence !== null;
		fence = advanceMarkdownFence(line, fence);
		if (fence !== null) {
			if (!wasFenced) unsafeFrom = start;
			continue;
		}
		if (wasFenced) {
			unsafeFrom = null;
			continue;
		}
		if (/^ {0,3}#{1,6}(?:\s|$)/u.test(line)) {
			result.push({ start, contentStart: starts[lineIndex + 1] ?? content.length, text: line });
		}
	}
	return { headings: result, unsafeFrom };
}

function findRootContentStart(content: string): number {
	const starts = getLineStarts(content);
	if (content.slice(0, getLineEnd(content, starts, 0)).trim() !== "---") return 0;
	for (let lineIndex = 1; lineIndex < starts.length; lineIndex += 1) {
		const line = content.slice(starts[lineIndex], getLineEnd(content, starts, lineIndex)).trim();
		if (line === "---" || line === "...") return starts[lineIndex + 1] ?? content.length;
	}
	return content.length;
}

function findBottomInsertOffset(content: string, start: number, end: number): number {
	const starts = getLineStarts(content);
	let boundary = starts.findIndex((offset) => offset >= end);
	if (boundary === -1) boundary = starts.length;
	while (boundary > 0) {
		const lineIndex = boundary - 1;
		const lineStart = starts[lineIndex] ?? 0;
		if (lineStart < start) break;
		const line = content.slice(lineStart, getLineEnd(content, starts, lineIndex));
		// 缩进空行可能属于上一条 memo，不能越过它插入并转移给新 memo。
		if (line.trim().length > 0 || isMemoContinuationLine(line)) break;
		boundary -= 1;
	}
	return starts[boundary] ?? end;
}

function getLineEnd(content: string, starts: readonly number[], lineIndex: number): number {
	let end = starts[lineIndex + 1] ?? content.length;
	if (end > 0 && content.charAt(end - 1) === "\n") end -= 1;
	if (end > 0 && content.charAt(end - 1) === "\r") end -= 1;
	return end;
}

function toggleRawBlockTask(rawBlock: string, lineOffset: number, checked: boolean): string {
	const parts = splitLinesWithSeparators(rawBlock);
	const target = parts[lineOffset];
	if (target === undefined || !/\[[ xX-]\]/u.test(target.text)) {
		throw new Error("Task marker is missing from the current Daily block.");
	}
	target.text = target.text.replace(/\[[ xX-]\]/u, checked ? "[x]" : "[ ]");
	return parts.map((part) => `${part.text}${part.separator}`).join("");
}

function splitLinesWithSeparators(content: string): Array<{ text: string; separator: string }> {
	const result: Array<{ text: string; separator: string }> = [];
	const pattern = /([^\r\n]*)(\r\n|\n|\r|$)/gu;
	let match = pattern.exec(content);
	while (match !== null && (match[0].length > 0 || result.length === 0)) {
		result.push({ text: match[1] ?? "", separator: match[2] ?? "" });
		if ((match[2] ?? "") === "") break;
		match = pattern.exec(content);
	}
	return result;
}

export function hasBlockId(content: string, blockId: string): boolean {
	const escaped = blockId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
	return new RegExp(`(?:^|[^A-Za-z0-9_-])\\^${escaped}(?![A-Za-z0-9_-])`, "u").test(content);
}
