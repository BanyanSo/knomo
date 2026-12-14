/// <reference lib="es2022.intl" />

export const PREVIEW_LINES = 6;

export function readingLineHeight(style: CSSStyleDeclaration): number {
	return Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.2 || 0;
}

export function foldFootprint(body: DOMRect, button: DOMRect): number {
	return Math.max(body.bottom, button.bottom) - body.top;
}

export function fitsPreview(line: number, natural: number, preview: number, footprint: number, inline: boolean): boolean {
	return (inline ? footprint : preview) <= PREVIEW_LINES * line + 0.5 && natural - footprint >= line - 0.5;
}

const HEADING = /^H[1-6]$/;
const UNCLONEABLE = "[contenteditable], button, input, select, textarea, iframe, video, audio, canvas, [role=button], [tabindex]:not(a)";
const ATOMIC_INLINE = "a.tag, span.tag, img, svg";
const INLINE_ALLOWED_P = "em, strong, b, i, mark, code, del, s, u, sub, sup, kbd, br, a, span, .math, .math *, .list-collapse-indicator, .list-collapse-indicator *";
const INLINE_ALLOWED_LI = `${INLINE_ALLOWED_P}, .list-bullet, .list-number, input[type=checkbox]`;
const INLINE_FORBIDDEN_LI = "[contenteditable], button, input:not([type=checkbox]), select, textarea, iframe, video, audio, canvas, [role=button], [tabindex]:not(a)";

export const FOLD_HIDDEN = "data-knomo-fold-hidden";
export const FOLD_EXCERPT = "data-knomo-fold-excerpt";
export const FOLD_CONTROL = "data-knomo-fold-control";
export const FOLD_CONTINUATION = "data-knomo-fold-continuation";
export const FOLD_CLIPPED = "data-knomo-fold-clipped";

export interface TextPosition {
	kind: "text";
	node: Text;
	offset: number;
}

export interface ElementPosition {
	kind: "element";
	element: HTMLElement;
}

export type ExcerptPosition = TextPosition | ElementPosition;

export interface MemoCardExcerpt {
	fit: (visible: HTMLElement, right: number, fallbackToPrevLine?: boolean) => MemoCardExcerpt | undefined;
	clone: () => DocumentFragment;
	text: string;
	end: ExcerptPosition;
	next: ExcerptPosition;
}

export interface MemoCardClip {
	height: number;
	overflowBlock: HTMLElement;
}

export interface MemoCardPreview {
	hidden: HTMLElement[];
	excerpt?: MemoCardExcerpt;
	clip?: MemoCardClip;
	next: HTMLElement;
}

type ExcerptUnit =
	| { kind: "text"; node: Text; start: number; end: number; anchor?: HTMLAnchorElement }
	| { kind: "atomic"; element: HTMLElement; start: number; end: number; anchor?: HTMLAnchorElement }
	| { kind: "br"; element: HTMLElement; start: number; end: number; anchor?: HTMLAnchorElement }
	| { kind: "blocked"; element: HTMLElement; start: number; end: number };

interface UnitStream {
	units: ExcerptUnit[];
	text: string;
	length: number;
	anchors: Map<HTMLAnchorElement, { start: number; end: number }>;
}

function collectUnits(root: HTMLElement, skipControls = false): UnitStream {
	const units: ExcerptUnit[] = [];
	const anchors = new Map<HTMLAnchorElement, { start: number; end: number }>();
	let text = "";
	const walk = (parent: Node, anchor?: HTMLAnchorElement): void => {
		for (let child = parent.firstChild; child; child = child.nextSibling) {
			if (child.nodeType === 3) {
				const node = child as Text;
				if (!node.length) continue;
				const start = text.length;
				text += node.data;
				units.push({ kind: "text", node, start, end: text.length, anchor });
				continue;
			}
			if (child.nodeType !== 1) continue;
			const el = child as HTMLElement;
			if (skipControls && (el.classList.contains("knomo-fold-ellipsis") || el.hasAttribute(FOLD_CONTROL))) continue;
			if (el.tagName === "BR") {
				const start = text.length;
				text += "\n";
				units.push({ kind: "br", element: el, start, end: text.length, anchor });
				continue;
			}
			// 行内公式容器作为原子行内单元，不从内部截断，也不把 MathJax 内部节点误判为不可克隆控件。
			if (el.matches(".math")) {
				const start = text.length;
				text += "\uFFFC";
				units.push({ kind: "atomic", element: el, start, end: text.length, anchor });
				continue;
			}
			if (el.matches(UNCLONEABLE)) {
				const start = text.length;
				text += "\uFFFC";
				units.push({ kind: "blocked", element: el, start, end: text.length });
				continue;
			}
			if (el.matches(ATOMIC_INLINE)) {
				const start = text.length;
				text += "\uFFFC";
				units.push({ kind: "atomic", element: el, start, end: text.length, anchor });
				continue;
			}
			if (el.tagName === "A") {
				const start = text.length;
				walk(el, el as HTMLAnchorElement);
				const end = text.length;
				if (end > start) anchors.set(el as HTMLAnchorElement, { start, end });
				continue;
			}
			walk(el, anchor);
		}
	};
	walk(root);
	return { units, text, length: text.length, anchors };
}

function unitAt(units: readonly ExcerptUnit[], index: number): ExcerptUnit | undefined {
	let low = 0, high = units.length - 1;
	while (low <= high) {
		const mid = (low + high) >>> 1;
		const unit = units[mid];
		if (index < unit.start) high = mid - 1;
		else if (index >= unit.end) low = mid + 1;
		else return unit;
	}
	return undefined;
}

function setRangeEndAt(range: Range, root: HTMLElement, units: readonly ExcerptUnit[], pos: number): void {
	if (pos <= 0) {
		range.setEnd(root, 0);
		return;
	}
	const unit = unitAt(units, pos - 1);
	if (!unit) {
		range.setEnd(root, root.childNodes.length);
		return;
	}
	if (unit.kind === "text") range.setEnd(unit.node, pos - unit.start);
	else range.setEndAfter(unit.element);
}

function rangeBottom(range: Range): number {
	let bottom = -Infinity;
	for (const rect of Array.from(range.getClientRects())) {
		if (rect.width > 0 || rect.height > 0) bottom = Math.max(bottom, rect.bottom);
	}
	if (bottom !== -Infinity) return bottom;
	const rect = range.getBoundingClientRect();
	return rect.width > 0 || rect.height > 0 ? rect.bottom : -Infinity;
}

function elementVisibleRect(element: HTMLElement, last = false): DOMRect | undefined {
	const rects = Array.from(element.getClientRects()).filter(r => r.width > 0 && r.height > 0);
	if (rects.length > 0) return last ? rects[rects.length - 1] : rects[0];
	const rect = element.getBoundingClientRect();
	return rect.width > 0 && rect.height > 0 ? rect : undefined;
}

function isEarlierLine(rect: DOMRect, reference: DOMRect): boolean {
	return rect.bottom <= reference.top + 2 || (rect.top + rect.bottom) / 2 < reference.top - 0.5;
}

export function findMemoCardPreview(content: HTMLElement, lineHeight: number): MemoCardPreview | undefined {
	if (Array.from(content.childNodes).some(node => node.nodeType === 3 && node.textContent?.trim())) return;
	const blocks = Array.from(content.children) as HTMLElement[];
	const start = content.getBoundingClientRect().top;
	const limit = start + PREVIEW_LINES * lineHeight;
	let complete = 0;
	let readable = 0;
	let onlyShortIntro = false;
	let lastBottom = start;
	for (const [index, block] of blocks.entries()) {
		const node = unwrapMarkdownBlock(block);
		const bounds = block.getBoundingClientRect();
		if (bounds.height === 0) continue;
		if (bounds.bottom <= limit) {
			lastBottom = Math.max(lastBottom, bounds.bottom);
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
		// 普通引用块（排除 callout）支持内部结构化切分与富文本摘录。
		if (node.matches("blockquote") && !node.matches(".callout") && !node.closest(".callout")) {
			const quoted = findBlockquotePreview(node, limit, lineHeight, content, tail, readable, onlyShortIntro, lastBottom);
			if (quoted) return quoted;
		}
		// 开头长段、短引言后续段，或前序块底边距预算仍有 >= 1.5 行余量时的跨界段落，尝试富文本摘录。
		if (node.matches("p") && (readable === 0 || onlyShortIntro || limit - lastBottom >= 1.5 * lineHeight - 0.5)) {
			const excerpt = findExcerpt(node, limit, content);
			if (excerpt) return { hidden: [block, ...tail], excerpt, next: node };
		}
		break;
	}
	// 短引言单独留下或无法结构化切分时，交由第 3 层复杂块安全视觉裁剪兜底。
	if (complete === 0 || complete === blocks.length || onlyShortIntro) {
		return findClippedPreview(content, lineHeight);
	}
	return { hidden: blocks.slice(complete), next: unwrapMarkdownBlock(blocks[complete]) };
}

export function findClippedPreview(content: HTMLElement, lineHeight: number): MemoCardPreview | undefined {
	if (Array.from(content.childNodes).some(node => node.nodeType === 3 && node.textContent?.trim())) return;
	const blocks = Array.from(content.children) as HTMLElement[];
	if (blocks.length === 0) return;
	const start = content.getBoundingClientRect().top;
	const budget = PREVIEW_LINES * lineHeight;
	const limit = start + budget;
	const overflowIndex = blocks.findIndex(block => {
		const bounds = block.getBoundingClientRect();
		return bounds.height > 0 && bounds.bottom > limit;
	});
	if (overflowIndex === -1) return;
	const overflowBlock = unwrapMarkdownBlock(blocks[overflowIndex]);
	const tail = blocks.slice(overflowIndex + 1);
	let clipHeight = budget;
	// 表格或列表溢出时，在保留至少 3 行的前提下尽量对齐到最后一条完整行底边。
	if (overflowBlock.matches("table, ul, ol")) {
		const selector = overflowBlock.matches("table") ? "tr" : "li";
		let aligned = 0;
		for (const row of Array.from(overflowBlock.querySelectorAll<HTMLElement>(selector))) {
			const rect = row.getBoundingClientRect();
			if (rect.height > 0 && rect.bottom <= limit + 0.5) aligned = Math.max(aligned, rect.bottom - start);
		}
		if (aligned >= 3 * lineHeight && aligned <= budget) clipHeight = aligned;
	}
	clipHeight = Math.round(clipHeight * 100) / 100;
	const next = tail.length > 0 ? unwrapMarkdownBlock(tail[0]) : overflowBlock;
	return { hidden: tail, clip: { height: clipHeight, overflowBlock }, next };
}

function findBlockquotePreview(
	quote: HTMLElement,
	limit: number,
	lineHeight: number,
	content: HTMLElement,
	outerTail: HTMLElement[],
	outerReadable: number,
	outerOnlyShortIntro: boolean,
	outerLastBottom: number,
): MemoCardPreview | undefined {
	if (Array.from(quote.childNodes).some(node => node.nodeType === 3 && node.textContent?.trim())) return;
	const blocks = Array.from(quote.children) as HTMLElement[];
	if (blocks.length === 0) return;
	let complete = 0;
	let readable = outerReadable;
	let onlyShortIntro = outerOnlyShortIntro;
	let lastBottom = outerLastBottom;
	for (const [index, block] of blocks.entries()) {
		const node = unwrapMarkdownBlock(block);
		const bounds = block.getBoundingClientRect();
		if (bounds.height === 0) continue;
		if (bounds.bottom <= limit) {
			lastBottom = Math.max(lastBottom, bounds.bottom);
			if (HEADING.test(node.tagName)) continue;
			if (!readableBlock(node)) continue;
			complete = index + 1;
			readable++;
			onlyShortIntro = readable === 1 && node.matches("p") && node.getBoundingClientRect().height <= 2 * lineHeight + 0.5;
			continue;
		}
		const tail = [...blocks.slice(index + 1), ...outerTail];
		if (node.matches("ul, ol") && !node.matches("ol[reversed]:not([start])")) {
			const items = Array.from(node.children) as HTMLElement[];
			const overflow = items.findIndex(item => item.getBoundingClientRect().bottom > limit);
			if (overflow > 0 && items.slice(0, overflow).some(readableBlock)) {
				return { hidden: [...items.slice(overflow), ...tail], next: items[overflow] };
			}
		}
		if (node.matches("p") && (readable === 0 || onlyShortIntro || limit - lastBottom >= 1.5 * lineHeight - 0.5)) {
			const excerpt = findExcerpt(node, limit, content);
			if (excerpt) return { hidden: [block, ...tail], excerpt, next: node };
		}
		break;
	}
	if (complete === 0 || onlyShortIntro) return;
	const hidden = [...blocks.slice(complete), ...outerTail];
	if (hidden.length === 0) return;
	const next = complete < blocks.length ? unwrapMarkdownBlock(blocks[complete]) : unwrapMarkdownBlock(outerTail[0]);
	return { hidden, next };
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
	if (paragraph.closest("[contenteditable], button, a, [role=button]") || paragraph.matches("[tabindex]")) return;
	const budget = limit - content.getBoundingClientRect().top;
	const doc = paragraph.ownerDocument;
	const Segmenter = doc.defaultView?.Intl.Segmenter;
	if (!Segmenter) return;
	const stream = collectUnits(paragraph);
	if (!stream.text.trim() || stream.units.length === 0) return;

	const range = doc.createRange();
	range.setStart(paragraph, 0);
	let low = 0;
	let high = stream.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		setRangeEndAt(range, paragraph, stream.units, mid);
		if (rangeBottom(range) <= limit) low = mid;
		else high = mid - 1;
	}
	if (low === 0 || low === stream.length) return;
	const firstBlocked = stream.units.find(unit => unit.kind === "blocked");
	const blockedLimit = firstBlocked?.start;
	// 仅当 6 行可见前缀范围内出现不可克隆控件时放弃富文本摘录。
	if (blockedLimit !== undefined && blockedLimit < low) return;

	const segmenter = new Segmenter();
	const graphemes = segmenter.segment(stream.text);
	const words = new Segmenter(undefined, { granularity: "word" }).segment(stream.text);

	const plainText = (cut: number): string => {
		let out = "";
		for (const unit of stream.units) {
			if (unit.start >= cut) break;
			if (unit.kind === "text") out += unit.node.data.slice(0, Math.min(unit.node.length, cut - unit.start));
			else if (unit.kind === "br") out += "\n";
			else if (unit.kind === "atomic") out += unit.element.textContent ?? "";
		}
		return out;
	};

	const cloneRange = (cut: number): DocumentFragment => {
		const r = doc.createRange();
		r.setStart(paragraph, 0);
		setRangeEndAt(r, paragraph, stream.units, cut);
		const fragment = r.cloneContents();
		fragment.querySelectorAll("[id]").forEach(el => el.removeAttribute("id"));
		return fragment;
	};

	const resolveEnd = (cut: number): ExcerptPosition | undefined => {
		const unit = unitAt(stream.units, cut - 1);
		if (!unit) return;
		if (unit.kind === "text") return { kind: "text", node: unit.node, offset: cut - unit.start };
		if (unit.kind === "atomic") return { kind: "element", element: unit.element };
		return;
	};

	const resolveNext = (pos: number): ExcerptPosition | undefined => {
		const unit = unitAt(stream.units, pos);
		if (!unit) return;
		if (unit.kind === "atomic" || unit.kind === "blocked") return { kind: "element", element: unit.element };
		if (unit.kind === "text") {
			if (unit.anchor) {
				const span = stream.anchors.get(unit.anchor);
				if (span && pos === span.start) return { kind: "element", element: unit.anchor };
			}
			return { kind: "text", node: unit.node, offset: pos - unit.start };
		}
		return;
	};

	const adjustAnchor = (pos: number): number => {
		if (pos <= 0 || pos >= stream.length) return pos;
		const before = unitAt(stream.units, pos - 1);
		const after = unitAt(stream.units, pos);
		const beforeAnchor = before && before.kind !== "blocked" ? before.anchor : undefined;
		const afterAnchor = after && after.kind !== "blocked" ? after.anchor : undefined;
		if (beforeAnchor && beforeAnchor === afterAnchor) {
			const span = stream.anchors.get(beforeAnchor);
			if (span && pos > span.start && pos < span.end) {
				const total = span.end - span.start;
				const kept = pos - span.start;
				// 普通短链接不从中间截断；超长多行链接允许在可见行末安全截断并保留 href。
				if ((total < 32 || kept < 8) && span.start > 0 && stream.text.slice(0, span.start).trim().length > 0) {
					return span.start;
				}
			}
		}
		return pos;
	};

	const make = (rawCut: number, minCut = 0): MemoCardExcerpt | undefined => {
		let cut = Math.min(rawCut, stream.length);
		if (cut <= 0) return;
		if (blockedLimit !== undefined && cut > blockedLimit) return;
		const grapheme = graphemes.containing(cut - 1);
		if (grapheme && grapheme.index + grapheme.segment.length > cut) cut = grapheme.index;
		cut = adjustAnchor(cut);
		let trimmed = cut;
		while (trimmed > 0 && /\s/u.test(stream.text[trimmed - 1])) trimmed--;
		trimmed = adjustAnchor(trimmed);
		while (trimmed > 0 && /\s/u.test(stream.text[trimmed - 1])) trimmed--;
		if (trimmed <= minCut || !stream.text.slice(0, trimmed).trim()) return;
		let nextIdx = trimmed;
		while (nextIdx < stream.length && /\s/u.test(stream.text[nextIdx])) nextIdx++;
		if (nextIdx >= stream.length) return;
		const end = resolveEnd(trimmed);
		const next = resolveNext(nextIdx);
		if (!end || !next) return;
		return {
			text: plainText(trimmed),
			clone: () => cloneRange(trimmed),
			end,
			next,
			fit,
		};
	};

	function fit(visible: HTMLElement, right: number, fallbackToPrevLine = false): MemoCardExcerpt | undefined {
		const visibleStream = collectUnits(visible, true);
		const total = Math.min(visibleStream.length, stream.length);
		if (total === 0) return;
		const line = readingLineHeight(doc.defaultView!.getComputedStyle(visible));
		if (line <= 0) return;
		const visibleRect = visible.getBoundingClientRect();
		const contentLimit = content.getBoundingClientRect().top + budget;
		const measureRange = doc.createRange();

		const unitRect = (index: number): DOMRect | undefined => {
			const unit = unitAt(visibleStream.units, index);
			if (!unit || unit.kind === "br" || unit.kind === "blocked") return;
			if (unit.kind === "atomic") return elementVisibleRect(unit.element, true);
			measureRange.setStart(unit.node, index - unit.start);
			measureRange.setEnd(unit.node, index - unit.start + 1);
			return Array.from(measureRange.getClientRects()).find(r => r.width > 0 && r.height > 0);
		};

		const nearestVisible = (index: number, min: number, max: number): { index: number; rect: DOMRect } | undefined => {
			const direct = unitRect(index);
			if (direct) return { index, rect: direct };
			for (let i = index - 1; i >= min; i--) {
				const rect = unitRect(i);
				if (rect) return { index: i, rect };
			}
			for (let i = index + 1; i < max; i++) {
				const rect = unitRect(i);
				if (rect) return { index: i, rect };
			}
			return undefined;
		};

		let endLow = total;
		if (visibleRect.bottom > contentLimit + 0.5) {
			// 用真实末行行盒底边与字形底边的差值估算行尾留白，避免 <sup>/.math 增高行盒导致整段误判超预算。
			let tailIdx = total - 1;
			let tailRect: DOMRect | undefined;
			while (tailIdx >= 0) {
				tailRect = unitRect(tailIdx);
				if (tailRect) break;
				tailIdx--;
			}
			const lineTail = tailRect ? Math.max(0, Math.min(line * 0.5, visibleRect.bottom - tailRect.bottom)) : 0;
			endLow = 0;
			let endHigh = total;
			while (endLow < endHigh) {
				const mid = (endLow + endHigh) >>> 1;
				const found = nearestVisible(mid, endLow, endHigh);
				if (!found) break;
				if (found.rect.bottom + lineTail <= contentLimit + 0.5) endLow = found.index + 1;
				else endHigh = found.index;
			}
		}
		// 跳过尾部硬换行或零宽空白，定位真正的末位可见单元。
		let lastIdx = endLow - 1;
		let lastVis: DOMRect | undefined;
		while (lastIdx >= 0) {
			lastVis = unitRect(lastIdx);
			if (lastVis) break;
			lastIdx--;
		}
		if (!lastVis) return;
		const end = lastIdx + 1;

		let first = 0, stop = end;
		while (first < stop) {
			const mid = (first + stop) >>> 1;
			const found = nearestVisible(mid, first, stop);
			if (!found) {
				first = stop;
				break;
			}
			if (isEarlierLine(found.rect, lastVis)) first = found.index + 1;
			else stop = found.index;
		}
		while (first < end && !unitRect(first)) first++;

		let cut = first;
		stop = end;
		while (cut < stop) {
			const mid = (cut + stop) >>> 1;
			const found = nearestVisible(mid, cut, stop);
			if (!found) {
				cut = stop;
				break;
			}
			if (found.rect.right <= right) cut = found.index + 1;
			else stop = found.index;
		}
		if (cut <= first) {
			return fallbackToPrevLine && first > 0 ? make(first, 0) : undefined;
		}
		const sentence = /[。！？；，、]|[.!?;,](?=\s|$)/gu;
		const tail = stream.text.slice(first, cut);
		let preferred = 0;
		while (sentence.exec(tail)) preferred = first + sentence.lastIndex;
		const word = words.containing(cut - 1);
		if (!preferred && word && word.index + word.segment.length > cut && word.index > first) preferred = word.index;
		const minCut = fallbackToPrevLine ? 0 : first;
		const candidate = make(preferred || cut, minCut);
		if (candidate) return candidate;
		if (preferred) return make(cut, minCut);
		return fallbackToPrevLine && first > 0 ? make(first, 0) : undefined;
	}

	return make(low);
}

function hasForbiddenInline(node: HTMLElement, isListItem: boolean): boolean {
	const allowed = isListItem ? INLINE_ALLOWED_LI : INLINE_ALLOWED_P;
	if (node.querySelector(`:not(${allowed})`)) return true;
	const forbidden = isListItem ? INLINE_FORBIDDEN_LI : UNCLONEABLE;
	return Array.from(node.querySelectorAll(forbidden)).some(el => !el.closest(".math"));
}

function resolveInlineBlock(block: HTMLElement, preview?: MemoCardPreview): HTMLElement | undefined {
	let node = unwrapMarkdownBlock(block);
	// 支持解包普通引用块，定位其最后一个可见块。
	if (node.matches("blockquote") && !node.matches(".callout")) {
		for (const child of Array.from(node.children).reverse()) {
			if (!(child as HTMLElement).getBoundingClientRect().height) continue;
			return resolveInlineBlock(child as HTMLElement, preview);
		}
		return;
	}
	// 清单可在项与项之间折叠。只在可见末项追加，不进入链接或改动任务控件。
	if (node.matches("ul, ol")) {
		const item = preview?.next.parentElement === node
			? preview.next.previousElementSibling
			: Array.from(node.children).reverse().find(child => (child as HTMLElement).getBoundingClientRect().height > 0);
		if (!item?.matches("li")) return;
		node = (item.lastElementChild?.matches("p") && !item.lastElementChild.nextSibling?.textContent?.trim()
			? item.lastElementChild : item) as HTMLElement;
	}
	const hasContent = !!node.textContent?.trim() || node.querySelector(".math, img, svg") !== null;
	if (node.matches("p, li") && hasContent && !node.closest("[contenteditable], button, a, [role=button]")
		&& !node.matches("[tabindex]") && !hasForbiddenInline(node, node.matches("li"))) return node;
	return;
}

export function lastInlineTarget(content: HTMLElement, preview?: MemoCardPreview): HTMLElement | undefined {
	for (const block of Array.from(content.children).reverse()) {
		if (!block.getBoundingClientRect().height) continue;
		return resolveInlineBlock(block as HTMLElement, preview);
	}
}

export function clearMemoFoldSnapshot(snapshot: HTMLElement): void {
	snapshot.querySelectorAll(`[${FOLD_CONTROL}], [${FOLD_EXCERPT}]`).forEach(element => element.remove());
	snapshot.querySelectorAll(`[${FOLD_HIDDEN}]`).forEach(element => element.removeAttribute(FOLD_HIDDEN));
	snapshot.querySelectorAll(`[${FOLD_CONTINUATION}]`).forEach(element => element.replaceWith(...Array.from(element.childNodes)));
	for (const element of [snapshot, ...Array.from(snapshot.querySelectorAll(`[${FOLD_CLIPPED}], [data-knomo-fold-id], [data-knomo-fold-placeholder]`))]) {
		if (element.hasAttribute(FOLD_CLIPPED)) {
			element.removeAttribute(FOLD_CLIPPED);
			(element as HTMLElement).style?.removeProperty("--knomo-fold-clip-height");
		}
		if (element.hasAttribute("data-knomo-fold-id")) element.removeAttribute("id");
		element.removeAttribute("data-knomo-fold-id");
		element.removeAttribute("data-knomo-fold-placeholder");
	}
}
