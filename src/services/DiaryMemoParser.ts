import { parseMarkdownReferences } from "../utils/markdownReferences";
import type { MemoBlockAnchor, MemoObservation } from "../types/catalog";
import type { MemoLinkRef } from "../types/memo";
import { hashMemoContent, hashText } from "../utils/hash";
import { sha256Bytes } from "../utils/sha256";
import { getMarkdownTaskLines } from "../utils/markdownTasks";
import {
	getFourColumnMemoPrefix,
	isMarkdownHeadingLine,
	isMemoContinuationLine,
	isMemoStartLine,
	parseMemoImages,
	parseMemoTags,
	splitMarkdownLines,
	stripMemoContinuationIndent,
} from "../utils/markdown";
import { extractTimeBuoyDates } from "../utils/timeBuoyParser";
import { CooperativeYieldController } from "./CooperativeTask";
import type { CooperativeTaskRuntime } from "./CooperativeTask";
import { assignObservationOccurrences } from "./ObservationOccurrences";
import { collectRelationBlockAnchors, findMemoBlockAnchor } from "../utils/memoRelations";

export const CATALOG_PARSER_VERSION = 19;

export interface DiaryMemoParseInput {
	sourcePath: string;
	logicalDate: string;
	bytes: Uint8Array;
}

export interface DiaryMemoParseResult {
	blockAnchors?: Record<string, number>;
	sourceRevision: string;
	observations: MemoObservation[];
}

export interface DiaryMemoParseRuntime extends Omit<CooperativeTaskRuntime, "maxOperationsPerSlice"> {
	maxLinesPerSlice?: number;
}

export interface DiaryMemoRevisionParseInput {
	sourcePath: string;
	logicalDate: string;
	content: string;
	sourceRevision: string;
}

export type CatalogDigestBytes = (bytes: Uint8Array) => Promise<string>;

interface CodeFenceMarker {
	char: "`" | "~";
	length: number;
}

interface ParsedDiaryMemoBlock {
	startLine: number;
	endLine: number;
	time: string;
	content: string;
	contentStartLineOffset: number;
	contentHash: string;
	blockId: string | null;
	blockAnchor: MemoBlockAnchor | null;
}

export class DiaryMemoParser {
	constructor(private readonly digestBytes: CatalogDigestBytes = sha256Bytes) {}

	getSourceRevision(bytes: Uint8Array): Promise<string> {
		return this.digestBytes(bytes);
	}

	async readAuditBlockAnchors(
		bytes: Uint8Array, observations: readonly MemoObservation[], runtime: CooperativeTaskRuntime,
	): Promise<Record<string, number> | null> {
		if (!bytes.includes(0x5e)) {
			return observations.every(memo => memo.existingBlockId === null && memo.blockAnchor == null)
				? Object.create(null) as Record<string, number> : null;
		}
		const content = decodeUtf8(bytes);
		const lines = splitMarkdownLines(content);
		const yieldController = new CooperativeYieldController(runtime);
		for (const memo of observations) {
			if (yieldController.shouldYield()) await yieldController.yieldNow();
			const raw = lines.slice(memo.startLine, memo.endLine + 1).join("\n");
			const anchor = findMemoBlockAnchor(raw);
			const cached = memo.blockAnchor ?? null;
			if (memo.existingBlockId !== (anchor?.blockId ?? null)) return null;
			if (anchor === null) {
				if (cached !== null) return null;
				continue;
			}
			// 局部候选须来自同一条原文；能否绑定仍取决于后面的整文件计数。
			const firstLine = lines[memo.startLine];
			if (!isMemoStartLine(firstLine) || !hasValidMemoTime(firstLine) || hashText(raw) !== memo.rawBlockHash
				|| cached === null || cached.blockId !== anchor.blockId || cached.kind !== anchor.kind
				|| cached.from !== anchor.from || cached.to !== anchor.to || cached.trailingWhitespace !== anchor.trailingWhitespace) return null;
		}
		return collectRelationBlockAnchors(content);
	}

	// 到期审计可传入刚从同一份 bytes 计算的摘要，回退解析无需再次计算。
	async parse(input: DiaryMemoParseInput, runtime?: DiaryMemoParseRuntime, verifiedSourceRevision?: string): Promise<DiaryMemoParseResult> {
		const sourceRevision = verifiedSourceRevision ?? await this.getSourceRevision(input.bytes);
		const content = decodeUtf8(input.bytes);
		const revisionInput = {
			sourcePath: input.sourcePath,
			logicalDate: input.logicalDate,
			content,
			sourceRevision,
		};
		return runtime === undefined
			? this.parseRevision(revisionInput)
			: this.parseRevisionCooperatively(revisionInput, runtime);
	}

	parseRevision(input: DiaryMemoRevisionParseInput): DiaryMemoParseResult {
		const { content, sourceRevision } = input;
		const lines = splitMarkdownLines(content);
		const observations: MemoObservation[] = [];
		let currentSection: string | null = null;
		let fence: CodeFenceMarker | null = null;
		let frontmatter = startsWithFrontmatter(lines);

		for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
			const line = lines[lineIndex];
			if (frontmatter) {
				if (lineIndex > 0 && isFrontmatterEnd(line)) {
					frontmatter = false;
				}
				continue;
			}

			const fenceMarker = getCodeFenceMarker(line);
			if (fenceMarker !== null) {
				if (fence === null) {
					fence = fenceMarker;
				} else if (isClosingCodeFence(fence, fenceMarker)) {
					fence = null;
				}
				continue;
			}
			if (fence !== null) {
				continue;
			}

			if (isMarkdownHeadingLine(line)) {
				currentSection = line;
				continue;
			}
			if (!isMemoStartLine(line) || !hasValidMemoTime(line)) {
				continue;
			}
			const parsed = parseDiaryMemoBlock(lines, lineIndex);
			if (parsed === null) {
				continue;
			}
			observations.push(buildMemoObservation(input, currentSection, lines, parsed));
			lineIndex = parsed.endLine;
		}

		assignObservationOccurrences(observations);
		return { sourceRevision, observations, blockAnchors: collectRelationBlockAnchors(content) };
	}

	private async parseRevisionCooperatively(
		input: DiaryMemoRevisionParseInput,
		runtime: DiaryMemoParseRuntime,
	): Promise<DiaryMemoParseResult> {
		const { content, sourceRevision } = input;
		const lines = splitMarkdownLines(content);
		const observations: MemoObservation[] = [];
		const yieldController = new CooperativeYieldController(runtime, runtime.maxLinesPerSlice);
		let currentSection: string | null = null;
		let fence: CodeFenceMarker | null = null;
		let frontmatter = startsWithFrontmatter(lines);

		for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
			if (yieldController.shouldYield()) await yieldController.yieldNow();
			const line = lines[lineIndex];
			if (frontmatter) {
				if (lineIndex > 0 && isFrontmatterEnd(line)) frontmatter = false;
				continue;
			}
			const fenceMarker = getCodeFenceMarker(line);
			if (fenceMarker !== null) {
				if (fence === null) fence = fenceMarker;
				else if (isClosingCodeFence(fence, fenceMarker)) fence = null;
				continue;
			}
			if (fence !== null) continue;
			if (isMarkdownHeadingLine(line)) {
				currentSection = line;
				continue;
			}
			if (!isMemoStartLine(line) || !hasValidMemoTime(line)) continue;
			const parsed = await parseDiaryMemoBlockCooperatively(lines, lineIndex, yieldController);
			if (parsed === null) continue;
			if (yieldController.shouldYield()) await yieldController.yieldNow();
			observations.push(buildMemoObservation(input, currentSection, lines, parsed));
			lineIndex = parsed.endLine;
		}
		assignObservationOccurrences(observations);
		return { sourceRevision, observations, blockAnchors: collectRelationBlockAnchors(content) };
	}
}

export function parseDiaryMemoBlock(lines: readonly string[], startLine: number): ParsedDiaryMemoBlock | null {
	const match = matchMemoHeader(lines[startLine]);
	if (match === null) return null;
	const prefix = getFourColumnMemoPrefix(lines, startLine);
	const continuationColumns = prefix === null ? 2 : 4;
	let endLine = startLine;
	for (let lineIndex = startLine + 1; lineIndex < lines.length; lineIndex += 1) {
		if (!isMemoContinuationLine(lines[lineIndex], continuationColumns)) break;
		endLine = lineIndex;
	}
	return decodeDiaryMemoBlock(lines, startLine, endLine, match, prefix);
}

async function parseDiaryMemoBlockCooperatively(
	lines: readonly string[],
	startLine: number,
	yieldController: CooperativeYieldController,
): Promise<ParsedDiaryMemoBlock | null> {
	const match = matchMemoHeader(lines[startLine]);
	if (match === null) return null;
	const prefix = getFourColumnMemoPrefix(lines, startLine);
	const continuationColumns = prefix === null ? 2 : 4;
	let endLine = startLine;
	for (let lineIndex = startLine + 1; lineIndex < lines.length; lineIndex += 1) {
		if (yieldController.shouldYield()) await yieldController.yieldNow();
		if (!isMemoContinuationLine(lines[lineIndex], continuationColumns)) break;
		endLine = lineIndex;
	}
	return decodeDiaryMemoBlock(lines, startLine, endLine, match, prefix);
}

function matchMemoHeader(line: string | undefined): RegExpMatchArray | null {
	return line?.match(/^-(?: | {3})(\d{2}:\d{2}(?::\d{2})?)(?: (.*))?$/u) ?? null;
}

// 同步与协作式读取只共用解码，不改变逐行收集、取消或历史 occurrence 边界。
function decodeDiaryMemoBlock(
	lines: readonly string[], startLine: number, endLine: number, match: RegExpMatchArray,
	prefix: ReturnType<typeof getFourColumnMemoPrefix>,
): ParsedDiaryMemoBlock | null {
	const raw = lines.slice(startLine, endLine + 1).join("\n");
	const blockAnchor = findMemoBlockAnchor(raw);
	const detached = match[2] === undefined || blockAnchor?.kind === "header";
	const contentStartLineOffset = detached ? (prefix?.contentStartLineOffset ?? 1) : 0;
	const columns = prefix === null ? 2 : 4;
	const contentLines: string[] = contentStartLineOffset === 0 ? [match[2]] : [];
	for (let index = startLine + Math.max(1, contentStartLineOffset); index <= endLine; index++) {
		contentLines.push(stripMemoContinuationIndent(lines[index], columns));
	}
	if (blockAnchor?.kind === "paragraph") {
		const lineOffset = raw.slice(0, blockAnchor.from).split("\n").length - 1;
		const rawLine = lines[startLine + lineOffset];
		const contentIndex = lineOffset - contentStartLineOffset;
		const lineStart = raw.lastIndexOf("\n", blockAnchor.from) + 1;
		const removedPrefixLength = rawLine.length - contentLines[contentIndex].length;
		const tokenStart = blockAnchor.from - lineStart - removedPrefixLength;
		const logicalLine = contentLines[contentIndex];
		const from = logicalLine[tokenStart - 1] === " " ? tokenStart - 1 : tokenStart;
		contentLines[contentIndex] = logicalLine.slice(0, from) + logicalLine.slice(tokenStart + blockAnchor.blockId.length + 1);
	}
	const content = contentLines.join("\n");
	if (content.trim().length === 0) return null;
	return {
		startLine,
		endLine,
		time: match[1],
		content,
		contentStartLineOffset,
		contentHash: hashMemoContent(content),
		blockId: blockAnchor?.blockId ?? null,
		blockAnchor,
	};
}

function buildMemoObservation(
	input: DiaryMemoRevisionParseInput,
	currentSection: string | null,
	lines: readonly string[],
	parsed: ParsedDiaryMemoBlock,
): MemoObservation {
	const metadataContent = maskProtectedMarkdown(parsed.content);
	const tasks = getMarkdownTaskLines(parsed.content).map((task) => ({
		taskIndex: task.index,
		lineOffset: parsed.contentStartLineOffset + task.lineIndex,
		marker: task.marker,
		text: task.body,
	}));
	return {
		sourcePath: normalizeVaultPath(input.sourcePath),
		sourceRevision: input.sourceRevision,
		rawBlockHash: hashText(lines.slice(parsed.startLine, parsed.endLine + 1).join("\n")),
		logicalDate: input.logicalDate,
		section: currentSection,
		startLine: parsed.startLine,
		endLine: parsed.endLine,
		time: parsed.time,
		content: parsed.content,
		contentHash: parsed.contentHash,
		occurrenceIndex: 0,
		occurrenceCount: 1,
		existingBlockId: parsed.blockId,
		blockAnchor: parsed.blockAnchor,
		relationBlockId: parsed.blockId,
		tags: parseMemoTags(metadataContent),
		links: parseMemoLinksInSourceOrder(metadataContent),
		images: dedupeStable(parseMemoImages(metadataContent), (image) => `${image.syntax}\0${image.path}\0${image.altText}`),
		tasks,
		timeBuoyDates: extractTimeBuoyDates(parsed.content),
	};
}

export function extractDailyExplicitReferenceTargets(content: string): string[] {
	return dedupeStable(parseMarkdownReferences(content)
		.filter((link) => link.valid && /#(?:\^|%5[eE])/u.test(link.target))
		.map((link) => link.target), (target) => target);
}

function decodeUtf8(bytes: Uint8Array): string {
	return new TextDecoder("utf-8", { fatal: false }).decode(bytes).replace(/^\uFEFF/u, "");
}

function normalizeVaultPath(path: string): string {
	return path.replace(/\\/gu, "/").replace(/^\/+|\/+$/gu, "");
}

function startsWithFrontmatter(lines: readonly string[]): boolean {
	return lines[0]?.trim() === "---";
}

// 与 Daily 解析使用同一文件头边界；offset 指向原始字符串，不规范化正文换行或空白。
export function getDailyBodyBoundary(content: string): { offset: number; startLine: number } | null {
	const lines = splitMarkdownLines(content);
	if (!startsWithFrontmatter(lines)) return { offset: 0, startLine: 0 };
	const endLine = lines.findIndex((line, index) => index > 0 && isFrontmatterEnd(line));
	if (endLine < 0) return null;
	const endings = /\r\n|\r|\n/gu;
	let offset = 0;
	for (let index = 0; index <= endLine; index++) {
		const ending = endings.exec(content);
		offset = ending ? ending.index + ending[0].length : content.length;
	}
	return { offset, startLine: endLine + 1 };
}

function isFrontmatterEnd(line: string): boolean {
	const value = line.trim();
	return value === "---" || value === "...";
}

function hasValidMemoTime(line: string): boolean {
	const time = line.match(/^-(?: | {3})(\d{2}:\d{2}(?::\d{2})?)(?: |$)/u)?.[1] ?? "";
	return /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/u.test(time);
}

function getCodeFenceMarker(line: string): CodeFenceMarker | null {
	const match = line.match(/^ {0,3}(`{3,}|~{3,})/u);
	if (match === null) {
		return null;
	}
	return {
		char: match[1].charAt(0) as "`" | "~",
		length: match[1].length,
	};
}

function isClosingCodeFence(opening: CodeFenceMarker, candidate: CodeFenceMarker): boolean {
	return opening.char === candidate.char && candidate.length >= opening.length;
}

function maskProtectedMarkdown(content: string): string {
	const lines = splitMarkdownLines(content);
	let fence: CodeFenceMarker | null = null;
	let htmlCommentOpen = false;
	return lines.map((line) => {
		const marker = getCodeFenceMarker(line);
		if (marker !== null) {
			if (fence === null) {
				fence = marker;
			} else if (isClosingCodeFence(fence, marker)) {
				fence = null;
			}
			return " ".repeat(line.length);
		}
		if (fence !== null) {
			return " ".repeat(line.length);
		}
		const chars = [...line];
		for (let index = 0; index < chars.length; index += 1) {
			if (!htmlCommentOpen && line.startsWith("<!--", index)) {
				htmlCommentOpen = true;
			}
			if (htmlCommentOpen) {
				chars[index] = " ";
				if (line.startsWith("-->", index)) {
					chars[index + 1] = " ";
					chars[index + 2] = " ";
					htmlCommentOpen = false;
					index += 2;
				}
			}
		}
		return chars.join("");
	}).join("\n");
}

function parseMemoLinksInSourceOrder(content: string): MemoLinkRef[] {
	const matches: Array<{ index: number; link: MemoLinkRef }> = [];
	const wrappedRanges: Array<[number, number]> = [];
	const wikiRegex = /\[\[([^\]]+)\]\]/gu;
	let wikiMatch = wikiRegex.exec(content);
	while (wikiMatch !== null) {
		wrappedRanges.push([wikiMatch.index, wikiMatch.index + wikiMatch[0].length]);
		if (content.charAt(wikiMatch.index - 1) !== "!" || /#(?:\^|%5[eE])/u.test(wikiMatch[1])) {
			const separatorIndex = wikiMatch[1].indexOf("|");
			matches.push({
				index: wikiMatch.index,
				link: {
					target: separatorIndex === -1 ? wikiMatch[1] : wikiMatch[1].slice(0, separatorIndex),
					displayText: separatorIndex === -1 ? null : wikiMatch[1].slice(separatorIndex + 1),
					syntax: "wiki_link",
				},
			});
		}
		wikiMatch = wikiRegex.exec(content);
	}
	for (const reference of parseMarkdownReferences(content).filter((link) => link.syntax === "markdown_link")) {
		const index = reference.startOffset!;
		wrappedRanges.push([index, index + reference.raw.length]);
		matches.push({ index, link: { target: reference.target, displayText: reference.displayText, syntax: "markdown_link" } });
	}
	const imagePattern = /!\[[^\]]*\]\([^\n]*?\)/gu;
	let image: RegExpExecArray | null;
	while ((image = imagePattern.exec(content)) !== null) {
		wrappedRanges.push([image.index, image.index + image[0].length]);
	}
	const webRegex = /\bhttps?:\/\/[^\s<>"'，。！？；：、（）【】《》]+/giu;
	let webMatch = webRegex.exec(content);
	while (webMatch !== null) {
		const wrapped = wrappedRanges.some(([start, end]) => webMatch !== null && webMatch.index >= start && webMatch.index < end);
		if (!wrapped) {
			matches.push({
				index: webMatch.index,
				link: { target: trimBareUrl(webMatch[0]), displayText: null, syntax: "url" },
			});
		}
		webMatch = webRegex.exec(content);
	}
	matches.sort((left, right) => left.index - right.index);
	return dedupeStable(matches.map((match) => match.link), (link) => `${link.syntax}\0${link.target}\0${link.displayText ?? ""}`);
}

function trimBareUrl(value: string): string {
	let target = value.replace(/[.,!?;:，。！？；：、]+$/u, "");
	for (const [opening, closing] of [["(", ")"], ["[", "]"], ["{", "}"]] as const) {
		while (target.endsWith(closing) && target.split(closing).length > target.split(opening).length) {
			target = target.slice(0, -1);
		}
	}
	return target;
}

function dedupeStable<T>(values: readonly T[], getKey: (value: T) => string): T[] {
	const seen = new Set<string>();
	return values.filter((value) => {
		const key = getKey(value);
		if (seen.has(key)) {
			return false;
		}
		seen.add(key);
		return true;
	});
}
