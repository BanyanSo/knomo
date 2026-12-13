/// <reference lib="es2022.intl" />

export const PREVIEW_LINES = 6;

export function foldFootprint(body: DOMRect, button: DOMRect): number {
	return Math.max(body.bottom, button.bottom) - body.top;
}

export function fitsPreview(line: number, natural: number, preview: number, footprint: number, inline: boolean): boolean {
	return (inline ? footprint : preview) <= PREVIEW_LINES * line + 0.5 && natural - footprint >= line - 0.5;
}

const HEADING = /^H[1-6]$/;
const EXCERPT_LINK = "a, span.tag";
const EXCERPT_INLINE = `em, strong, b, i, mark, br, ${EXCERPT_LINK}`;

export const FOLD_HIDDEN = "data-knomo-fold-hidden";
export const FOLD_EXCERPT = "data-knomo-fold-excerpt";
export const FOLD_CONTROL = "data-knomo-fold-control";
export const FOLD_CONTINUATION = "data-knomo-fold-continuation";

interface TextPosition {
	node: Text;
	offset: number;
}

export interface MemoCardExcerpt {
	fit: (visible: Text, right: number) => MemoCardExcerpt | undefined;
	text: string;
	end: TextPosition;
	next: TextPosition;
}

export interface MemoCardPreview {
	hidden: HTMLElement[];
	excerpt?: MemoCardExcerpt;
	next: HTMLElement;
}

export function findMemoCardPreview(content: HTMLElement, lineHeight: number): MemoCardPreview | undefined {
	if (Array.from(content.childNodes).some(node => node.nodeType === 3 && node.textContent?.trim())) return;
	const blocks = Array.from(content.children) as HTMLElement[];
	const start = content.getBoundingClientRect().top;
	const limit = start + PREVIEW_LINES * lineHeight;
	let complete = 0;
	let readable = 0;
	let onlyShortIntro = false;
	for (const [index, block] of blocks.entries()) {
		const node = unwrapMarkdownBlock(block);
		const bounds = block.getBoundingClientRect();
		if (bounds.height === 0) continue;
		if (bounds.bottom <= limit) {
			if (HEADING.test(node.tagName)) continue;
			if (!readableBlock(node)) continue;
			complete = index + 1;
			readable++;
			onlyShortIntro = readable === 1 && node.matches("p") && node.getBoundingClientRect().height <= 2 * lineHeight + 0.5;
			continue;
		}
		const tail = blocks.slice(index + 1);
		if (node.matches("ul, ol") && !node.matches("ol[reversed]:not([start])")) {
			const items = Array.from(node.children) as HTMLElement[];
			const overflow = items.findIndex(item => item.getBoundingClientRect().bottom > limit);
			if (overflow > 0 && items.slice(0, overflow).some(readableBlock)) {
				return { hidden: [...items.slice(overflow), ...tail], next: items[overflow] };
			}
		}
		// 摘录只用于开头的普通长段，可以带上前面的标题或简短引言。
		if (node.matches("p") && (readable === 0 || onlyShortIntro)) {
			const excerpt = findExcerpt(node, limit, content);
			if (excerpt) return { hidden: [block, ...tail], excerpt, next: node };
		}
		break;
	}
	// 短引言单独留下时，回退全文。
	if (complete === 0 || complete === blocks.length || onlyShortIntro) return;
	return { hidden: blocks.slice(complete), next: unwrapMarkdownBlock(blocks[complete]) };
}

function readableBlock(node: HTMLElement): boolean {
	return !!node.textContent?.trim() || node.matches("img, video, audio")
		|| node.querySelector("img, video, audio, canvas, svg") !== null;
}

function unwrapMarkdownBlock(block: HTMLElement): HTMLElement {
	const child = block.firstElementChild;
	return block.matches("div[class^='el-']") && block.childElementCount === 1 && child
		? child as HTMLElement : block;
}

function findExcerpt(paragraph: HTMLElement, limit: number, content: HTMLElement): MemoCardExcerpt | undefined {
	if (paragraph.closest("[contenteditable], button, a, [role=button]") || paragraph.matches("[tabindex]") || paragraph.querySelector(`:not(${EXCERPT_INLINE}), [contenteditable], [tabindex]`)) return;
	const budget = limit - content.getBoundingClientRect().top;
	const doc = paragraph.ownerDocument;
	const Segmenter = doc.defaultView?.Intl.Segmenter;
	if (!Segmenter) return;
	const parts: { node: Text; start: number }[] = [];
	let text = "";
	const walker = doc.createTreeWalker(paragraph, 5);
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		// 只测第一个链接或标签之前的连续文本。前缀放得下时不摘录，避免把可见链接变成纯文字。
		if (node.nodeType === 1 && (node as Element).matches(EXCERPT_LINK)) break;
		if (node.nodeName === "BR") text += "\n";
		if (node.nodeType !== 3) continue;
		parts.push({ node: node as Text, start: text.length });
		text += (node as Text).data;
	}
	if (!text.trim() || parts.length === 0) return;
	const at = (index: number, end: boolean): TextPosition => {
		let i = parts.length - 1;
		while (i > 0 && parts[i].start + Number(end) > index) i--;
		const { node, start } = parts[i];
		return { node, offset: Math.max(0, Math.min(node.length, index - start)) };
	};
	const range = doc.createRange();
	range.setStart(parts[0].node, 0);
	let low = 0;
	let high = text.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		const end = at(mid, true);
		range.setEnd(end.node, end.offset);
		if (range.getBoundingClientRect().bottom <= limit) low = mid;
		else high = mid - 1;
	}
	if (low === 0 || low === text.length) return;
	// 只在真实摘录的末行内找断点。两种布局共用一次排版，分别预留各自的尾部宽度。
	const segmenter = new Segmenter();
	const graphemes = segmenter.segment(text);
	const words = new Segmenter(undefined, { granularity: "word" }).segment(text);
	const make = (cut: number): MemoCardExcerpt | undefined => {
		const grapheme = graphemes.containing(cut - 1);
		if (grapheme && grapheme.index + grapheme.segment.length > cut) cut = grapheme.index;
		const preview = text.slice(0, cut).trimEnd();
		const next = cut + (text.slice(cut).match(/^\s*/u)?.[0].length ?? 0);
		if (!preview.trim() || next >= text.length) return;
		return { text: preview, end: at(preview.length, true), next: at(next, false), fit };
	};
	function fit(visible: Text, right: number): MemoCardExcerpt | undefined {
		const char = (i: number) => {
			range.setStart(visible, i);
			range.setEnd(visible, i + 1);
			return range.getBoundingClientRect();
		};
		// 字形可能落在预算内，但整行行盒仍然超高。按纯文本重排后的完整行盒收紧上界。
		const paragraph = visible.parentElement!;
		const line = parseFloat(doc.defaultView!.getComputedStyle(paragraph).lineHeight);
		const start = paragraph.getBoundingClientRect().top;
		const bottom = start + Math.floor((content.getBoundingClientRect().top + budget - start + 0.5) / line) * line;
		let end = 0, high = visible.length;
		while (end < high) {
			const mid = (end + high) >>> 1;
			if (char(mid).bottom <= bottom + 0.5) end = mid + 1;
			else high = mid;
		}
		if (!end) return;
		const top = char(end - 1).top;
		let first = 0, stop = end;
		while (first < stop) {
			const mid = (first + stop) >>> 1;
			if (char(mid).top < top - 0.5) first = mid + 1;
			else stop = mid;
		}
		let cut = first;
		stop = end;
		while (cut < stop) {
			const mid = (cut + stop) >>> 1;
			if (char(mid).right <= right) cut = mid + 1;
			else stop = mid;
		}
		if (cut <= first) return;
		const sentence = /[。！？；，、]|[.!?;,](?=\s|$)/gu;
		const tail = text.slice(first, cut);
		let preferred = 0;
		while (sentence.exec(tail)) preferred = first + sentence.lastIndex;
		const word = words.containing(cut - 1);
		if (!preferred && word && word.index + word.segment.length > cut && word.index > first) preferred = word.index;
		const candidate = make(preferred || cut);
		return candidate && candidate.text.length > first ? candidate : undefined;
	}
	return make(low);
}

export function lastInlineTarget(content: HTMLElement, preview?: MemoCardPreview): HTMLElement | undefined {
	for (const block of Array.from(content.children).reverse()) {
		if (!block.getBoundingClientRect().height) continue;
		let node = unwrapMarkdownBlock(block as HTMLElement);
		// 清单可在项与项之间折叠。只在可见末项追加，不进入链接或改动任务控件。
		if (node.matches("ul, ol")) {
			const item = preview?.next.parentElement === node ? preview.next.previousElementSibling : node.lastElementChild;
			if (!item?.matches("li")) return;
			node = (item.lastElementChild?.matches("p") && !item.lastElementChild.nextSibling?.textContent?.trim()
				? item.lastElementChild : item) as HTMLElement;
		}
		const allowed = node.matches("li") ? `${EXCERPT_INLINE}, .list-bullet, .list-number, input[type=checkbox]` : EXCERPT_INLINE;
		if (node.matches("p, li") && node.textContent?.trim() && !node.closest("[contenteditable], button, a, [role=button]")
			&& !node.matches("[tabindex]") && !node.querySelector(`:not(${allowed}), [contenteditable], [tabindex]`)) return node;
		return;
	}
}

export function clearMemoFoldSnapshot(snapshot: HTMLElement): void {
	snapshot.querySelectorAll(`[${FOLD_CONTROL}], [${FOLD_EXCERPT}]`).forEach(element => element.remove());
	snapshot.querySelectorAll(`[${FOLD_HIDDEN}]`).forEach(element => element.removeAttribute(FOLD_HIDDEN));
	snapshot.querySelectorAll(`[${FOLD_CONTINUATION}]`).forEach(element => element.replaceWith(...Array.from(element.childNodes)));
	for (const element of [snapshot, ...Array.from(snapshot.querySelectorAll("[data-knomo-fold-id], [data-knomo-fold-placeholder]"))]) {
		if (element.hasAttribute("data-knomo-fold-id")) element.removeAttribute("id");
		element.removeAttribute("data-knomo-fold-id");
		element.removeAttribute("data-knomo-fold-placeholder");
	}
}
