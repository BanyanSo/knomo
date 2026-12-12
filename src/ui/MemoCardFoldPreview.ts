/// <reference lib="es2022.intl" />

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
	paragraph: HTMLElement;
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
	const limit = start + 6 * lineHeight;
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
			const excerpt = findExcerpt(node, limit);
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

function findExcerpt(paragraph: HTMLElement, limit: number): MemoCardExcerpt | undefined {
	if (paragraph.matches("[contenteditable], [tabindex]") || paragraph.querySelector(`:not(${EXCERPT_INLINE}), [contenteditable], [tabindex]`)) return;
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
	// 截止点优先取附近的句读，再取词界。没有词界时仍保留完整字素。
	const prefix = text.slice(0, low);
	const sentence = /[。！？；，、.!?;,](?=\s|$)|[。！？；，、]/gu;
	let cut = 0;
	for (let match = sentence.exec(prefix); match; match = sentence.exec(prefix)) cut = sentence.lastIndex;
	if (cut < low * 0.7) {
		const words = new Segmenter(undefined, { granularity: "word" }).segment(text);
		const word = words.containing(low - 1);
		cut = word && word.index + word.segment.length <= low ? low : word?.index ?? low;
		if (cut < low * 0.7) cut = low;
	}
	const grapheme = new Segmenter().segment(text).containing(cut - 1);
	if (grapheme && grapheme.index + grapheme.segment.length > cut) cut = grapheme.index;
	const preview = text.slice(0, cut).trimEnd();
	const next = cut + (text.slice(cut).match(/^\s*/u)?.[0].length ?? 0);
	if (!preview.trim() || next >= text.length) return;
	return { paragraph, text: preview, end: at(preview.length, true), next: at(next, false) };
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
