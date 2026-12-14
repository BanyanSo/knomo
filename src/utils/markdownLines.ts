// 按原文换行推进，保留可直接用于截取原文的偏移。
export function* readMarkdownSourceLines(content: string, start = 0): Iterable<{ line: string; start: number; nextStart: number }> {
	const pattern = /([^\r\n]*)(?:\r\n|[\r\n]|$)/gyu;
	pattern.lastIndex = start;
	while (pattern.lastIndex < content.length) {
		const match = pattern.exec(content)!;
		yield { line: match[1], start: match.index, nextStart: pattern.lastIndex };
	}
}

// 围栏状态保存开头的标记串；调用方负责所在容器缩进及换行边界。
export function advanceMarkdownFence(line: string, fence: string | null): string | null {
	const match = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
	if (match === null) return fence;
	const marker = match[1];
	const markerEnd = match[0].length;
	if (fence !== null) {
		return marker[0] === fence[0] && marker.length >= fence.length && !/[^ \t]/u.test(line.slice(markerEnd))
			? null : fence;
	}
	return marker[0] === "`" && line.includes("`", markerEnd) ? null : marker;
}
