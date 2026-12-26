import { advanceMarkdownFence, readMarkdownSourceLines } from "./markdownLines";

export type ParsedMarkdownImageSyntax = "obsidian_embed" | "markdown_image";

export interface ParsedMarkdownImage {
	raw: string;
	path: string;
	altText: string;
	syntax: ParsedMarkdownImageSyntax;
	start: number;
	end: number;
	invert?: boolean;
}

export function parseMarkdownImages(content: string): ParsedMarkdownImage[] {
	const images: ParsedMarkdownImage[] = [];
	let index = 0;

	while (index < content.length) {
		const fencedEnd = findFencedCodeEnd(content, index);
		if (fencedEnd !== null) {
			index = fencedEnd;
			continue;
		}
		if (content.charAt(index) === "`") {
			const codeEnd = findInlineCodeEnd(content, index);
			if (codeEnd !== null) {
				index = codeEnd;
				continue;
			}
		}

		const image = parseImageAt(content, index);
		if (image !== null) {
			images.push(image);
			index = image.end;
			continue;
		}
		index += 1;
	}
	return images;
}

export function decodePercentEncodedImagePath(path: string): string {
	try {
		return decodeURI(path);
	} catch {
		return path;
	}
}

export function stripLocalImageFragment(value: string): string {
	return splitImageTargetFragment(value).target;
}

export function hasInvertImageFragment(fragment: string): boolean {
	if (fragment.length === 0) {
		return false;
	}
	return fragment.split("#").some((part) => part.trim().toLowerCase() === "invert");
}

function splitImageTargetFragment(value: string): { target: string; fragment: string } {
	const fragmentIndex = findUnescapedCharacter(value, 0, "#");
	if (fragmentIndex === -1) {
		return { target: value, fragment: "" };
	}
	return {
		target: value.slice(0, fragmentIndex),
		fragment: value.slice(fragmentIndex + 1),
	};
}

function stripInvertFragmentParts(fragment: string): string {
	return fragment
		.split("#")
		.filter((part) => part.trim().toLowerCase() !== "invert")
		.join("#");
}

function parseImageAt(content: string, index: number): ParsedMarkdownImage | null {
	if (content.startsWith("![[", index)) {
		return parseObsidianImageAt(content, index);
	}
	if (content.startsWith("![", index)) {
		return parseMarkdownImageAt(content, index);
	}
	return null;
}

function parseObsidianImageAt(content: string, start: number): ParsedMarkdownImage | null {
	const closeIndex = findUnescapedSequence(content, start + 3, "]]");
	if (closeIndex === -1) {
		return null;
	}
	const target = content.slice(start + 3, closeIndex);
	const parsed = parseObsidianImageTarget(target);
	if (parsed.path.length === 0) {
		return null;
	}
	const end = closeIndex + 2;
	return {
		raw: content.slice(start, end),
		path: parsed.path,
		altText: "",
		syntax: "obsidian_embed",
		start,
		end,
		...(parsed.invert ? { invert: true } : {}),
	};
}

function parseMarkdownImageAt(content: string, start: number): ParsedMarkdownImage | null {
	const altEnd = findClosingBracket(content, start + 2);
	if (altEnd === -1) {
		return null;
	}
	let destinationOpen = altEnd + 1;
	while (isHorizontalWhitespace(content.charAt(destinationOpen))) {
		destinationOpen += 1;
	}
	if (content.charAt(destinationOpen) !== "(") {
		return null;
	}
	const destination = parseMarkdownDestination(content, destinationOpen + 1);
	if (destination === null || destination.path.length === 0) {
		return null;
	}
	const altText = unescapeMarkdownText(content.slice(start + 2, altEnd));
	return {
		raw: content.slice(start, destination.end),
		path: destination.path,
		altText: isMarkdownImageSize(altText) ? "" : altText,
		syntax: "markdown_image",
		start,
		end: destination.end,
		...(destination.invert ? { invert: true } : {}),
	};
}

function isMarkdownImageSize(value: string): boolean {
	return /^[1-9]\d*(?:x[1-9]\d*)?$/i.test(value.trim());
}

function parseMarkdownDestination(content: string, start: number): { path: string; end: number; invert: boolean } | null {
	let index = skipWhitespace(content, start);
	if (content.charAt(index) === "<") {
		const closeAngle = findUnescapedCharacter(content, index + 1, ">");
		if (closeAngle === -1) {
			return null;
		}
		const end = parseDestinationTail(content, closeAngle + 1);
		if (end === null) {
			return null;
		}
		const parsed = parseMarkdownImageTarget(content.slice(index + 1, closeAngle).trim());
		return {
			path: parsed.path,
			invert: parsed.invert,
			end,
		};
	}

	const pathStart = index;
	let depth = 0;
	while (index < content.length) {
		const char = content.charAt(index);
		if (char === "\\") {
			index += Math.min(2, content.length - index);
			continue;
		}
		if (char === "(") {
			depth += 1;
			index += 1;
			continue;
		}
		if (char === ")") {
			if (depth === 0) {
				const parsed = parseMarkdownImageTarget(content.slice(pathStart, index).trim());
				return {
					path: parsed.path,
					invert: parsed.invert,
					end: index + 1,
				};
			}
			depth -= 1;
			index += 1;
			continue;
		}
		if (isWhitespace(char) && depth === 0) {
			const end = parseDestinationTail(content, index);
			if (end === null) {
				return null;
			}
			const parsed = parseMarkdownImageTarget(content.slice(pathStart, index).trim());
			return {
				path: parsed.path,
				invert: parsed.invert,
				end,
			};
		}
		index += 1;
	}
	return null;
}

function parseDestinationTail(content: string, start: number): number | null {
	let index = skipWhitespace(content, start);
	if (content.charAt(index) === ")") {
		return index + 1;
	}
	const titleEnd = findTitleEnd(content, index);
	if (titleEnd === null) {
		return null;
	}
	index = skipWhitespace(content, titleEnd);
	return content.charAt(index) === ")" ? index + 1 : null;
}

function findTitleEnd(content: string, start: number): number | null {
	const opening = content.charAt(start);
	const closing = opening === "(" ? ")" : opening;
	if (opening !== "\"" && opening !== "'" && opening !== "(") {
		return null;
	}
	let index = start + 1;
	let depth = opening === "(" ? 1 : 0;
	while (index < content.length) {
		const char = content.charAt(index);
		if (char === "\\") {
			index += Math.min(2, content.length - index);
			continue;
		}
		if (opening === "(" && char === "(") {
			depth += 1;
		} else if (char === closing) {
			if (opening !== "(" || depth === 1) {
				return index + 1;
			}
			depth -= 1;
		}
		index += 1;
	}
	return null;
}

function findClosingBracket(content: string, start: number): number {
	let depth = 0;
	let index = start;
	while (index < content.length) {
		const char = content.charAt(index);
		if (char === "\\") {
			index += Math.min(2, content.length - index);
			continue;
		}
		if (char === "[") {
			depth += 1;
		} else if (char === "]") {
			if (depth === 0) {
				return index;
			}
			depth -= 1;
		}
		index += 1;
	}
	return -1;
}

function findFencedCodeEnd(content: string, start: number): number | null {
	const previous = content.charAt(start - 1);
	if (start > 0 && previous !== "\n" && previous !== "\r") {
		return null;
	}
	let fence: string | null = null;
	for (const { line, nextStart } of readMarkdownSourceLines(content, start)) {
		const wasFenced = fence !== null;
		fence = advanceMarkdownFence(line, fence);
		if (fence === null) return wasFenced ? nextStart : null;
	}
	return content.length;
}

function findInlineCodeEnd(content: string, start: number): number | null {
	const markerLength = countBackticks(content, start);
	let index = start + markerLength;
	while (index < content.length) {
		const next = content.indexOf("`", index);
		if (next === -1) {
			return null;
		}
		const closingLength = countBackticks(content, next);
		if (closingLength === markerLength) {
			return next + closingLength;
		}
		index = next + closingLength;
	}
	return null;
}

function parseObsidianImageTarget(value: string): { path: string; invert: boolean } {
	const aliasIndex = findUnescapedCharacter(value, 0, "|");
	const pathWithFragment = (aliasIndex === -1 ? value : value.slice(0, aliasIndex)).trim();
	const { target, fragment } = splitImageTargetFragment(pathWithFragment);
	return {
		path: decodePercentEncodedImagePath(unescapeMarkdownText(target.trim())),
		invert: hasInvertImageFragment(fragment),
	};
}

function parseMarkdownImageTarget(value: string): { path: string; invert: boolean } {
	const { target, fragment } = splitImageTargetFragment(value);
	const invert = hasInvertImageFragment(fragment);
	const cleanTarget = unescapeMarkdownText(target.trim());
	if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(cleanTarget)) {
		const remainingFragment = stripInvertFragmentParts(fragment);
		return {
			path: remainingFragment.length > 0 ? `${cleanTarget}#${remainingFragment}` : cleanTarget,
			invert,
		};
	}
	// 本地路径与反色片段解耦，避免 #invert 或其他片段污染 Vault 路径解析。
	return {
		path: cleanTarget,
		invert,
	};
}

function findUnescapedSequence(content: string, start: number, sequence: string): number {
	let index = start;
	while (index < content.length) {
		if (content.charAt(index) === "\\") {
			index += Math.min(2, content.length - index);
			continue;
		}
		if (content.startsWith(sequence, index)) {
			return index;
		}
		index += 1;
	}
	return -1;
}

function findUnescapedCharacter(content: string, start: number, target: string): number {
	let index = start;
	while (index < content.length) {
		if (content.charAt(index) === "\\") {
			index += Math.min(2, content.length - index);
			continue;
		}
		if (content.charAt(index) === target) {
			return index;
		}
		index += 1;
	}
	return -1;
}

function countBackticks(content: string, start: number): number {
	let index = start;
	while (content.charAt(index) === "`") {
		index += 1;
	}
	return index - start;
}

function skipWhitespace(content: string, start: number): number {
	let index = start;
	while (isWhitespace(content.charAt(index))) {
		index += 1;
	}
	return index;
}

function isHorizontalWhitespace(char: string): boolean {
	return char === " " || char === "\t";
}

function isWhitespace(char: string): boolean {
	return char === " " || char === "\t" || char === "\n" || char === "\r";
}

function unescapeMarkdownText(value: string): string {
	return value.replace(/\\([!-/:-@[-`{-~])/g, "$1");
}
