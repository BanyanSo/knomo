import { parser } from "@lezer/markdown";
import type { MemoLinkSyntax } from "../types/memo";
import { readMarkdownSourceLines } from "./markdownLines";

export interface MarkdownReference {
	startOffset?: number;
	raw: string;
	target: string;
	displayText: string | null;
	syntax: MemoLinkSyntax;
	valid: boolean;
}

// 保留原文；仅提取正文链接，代码、注释和图片不构成 Memo backlink。
export function parseMarkdownReferences(content: string): MarkdownReference[] {
	const result: MarkdownReference[] = [];
	if (!content.includes("[")) return result;
	const withoutComments = content.replace(/<!--[\s\S]*?-->/gu, (value) => value.replace(/[^\r\n]/g, " "));
	const fences = getMarkdownFences(content);
	let fenceIndex = 0;
	for (const { line: sourceLine, start: lineOffset } of readMarkdownSourceLines(content)) {
		const lineEnd = lineOffset + sourceLine.length;
		while (fenceIndex < fences.length && fences[fenceIndex].to <= lineOffset) fenceIndex++;
		const fence = fences[fenceIndex];
		if (fence !== undefined && fence.from < lineEnd) continue;
		const line = withoutComments.slice(lineOffset, lineEnd);
		const text = line.replace(/(`+)[\s\S]*?\1/gu, (value) => " ".repeat(value.length));
		const pattern = /(!?\[\[([^\]]+)\]\])|(!?\[([^\]]*)\]\()/gu;
		let match: RegExpExecArray | null;
		while ((match = pattern.exec(text)) !== null) {
			if (match[1] !== undefined) {
				if (match[1].startsWith("!") && !/#(?:\^|%5[eE])/u.test(match[2])) continue;
				const [target, ...alias] = match[2].split("|");
				const raw = sourceLine.slice(match.index, match.index + match[0].length);
				result.push({ startOffset: lineOffset + match.index, raw, target, displayText: alias.length ? alias.join("|") : null, syntax: "wiki_link", valid: target.length > 0 });
				continue;
			}
			let end = pattern.lastIndex;
			let depth = 1;
			let angled = false;
			let quote = "";
			for (; end < text.length; end++) {
				const char = text[end];
				if (char === "\\") { end++; continue; }
				if (quote) { if (char === quote) quote = ""; continue; }
				if ((char === '"' || char === "'") && /\s/u.test(text[end - 1] ?? "")) { quote = char; continue; }
				if (char === "<") angled = true;
				if (char === ">") angled = false;
				if (!angled && char === "(") depth++;
				if (!angled && char === ")" && --depth === 0) break;
			}
			const raw = sourceLine.slice(match.index, end + 1);
			const destination = text.slice(pattern.lastIndex, end).trim();
			const targetMatch = /^(?:<([^<>]*)>|((?:\\.|[^\s])+?))(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?$/u.exec(destination);
			pattern.lastIndex = end + 1;
			if (match[3].startsWith("!")) continue;
			result.push({ startOffset: lineOffset + match.index, raw, target: (targetMatch?.[1] ?? targetMatch?.[2] ?? destination).replace(/\\([\\()[\]<> ])/gu, "$1"),
				displayText: match[4], syntax: "markdown_link", valid: depth === 0 && targetMatch !== null });
		}
	}
	return result;
}

function getMarkdownFences(content: string): Array<{ from: number; to: number }> {
	if (!content.includes("```") && !content.includes("~~~")) return [];
	const bomLength = content.startsWith("\uFEFF") ? 1 : 0;
	const markdown = content.slice(bomLength).replace(/\r(?!\n)/gu, "\n");
	const fences: Array<{ from: number; to: number }> = [];
	// 语法树在列表容器内判断围栏缩进，范围换算回原文位置。
	parser.parse(markdown).iterate({
		enter({ name, from, to }) {
			if (name !== "FencedCode") return;
			fences.push({ from: from + bomLength, to: to + bomLength });
			return false;
		},
	});
	return fences;
}
