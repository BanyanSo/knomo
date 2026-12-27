import type { ComposerInput } from "./ComposerEditor";
import { getMobileNativeTopGuard } from "./MobileNativeEnvironment";
export interface SuggestContentWidthOptions {
	includeScrollbarWidth?: boolean;
	extraWidth?: number;
}

export function getTextareaCharacterRect(inputEl: HTMLElement, index: number): DOMRect | null {
	return (inputEl as ComposerInput).composer.coordsAtPos(index);
}

const DESKTOP_SUGGESTION_GAP = 8;

// 桌面优先在光标下方展开并保留间距，避免压到当前行；空间不足时选上方，长列表在浮层内滚动。
export function getDesktopSuggestionPosition(anchor: Pick<DOMRect, "top" | "bottom">, contentHeight: number,
	viewportTop: number, viewportBottom: number): { top: number; maxHeight: number } {
	const requiredHeight = Math.min(240, contentHeight > 0 ? contentHeight : 240);
	const viewportAvailable = Math.max(0, viewportBottom - viewportTop - 24);
	const belowTop = anchor.bottom + DESKTOP_SUGGESTION_GAP;
	const aboveBottom = anchor.top - DESKTOP_SUGGESTION_GAP;
	const below = Math.min(viewportAvailable, Math.max(0, viewportBottom - 12 - belowTop));
	const above = Math.min(viewportAvailable, Math.max(0, aboveBottom - viewportTop - 12));
	const placeBelow = below >= requiredHeight || below >= above;
	const maxHeight = Math.min(240, viewportAvailable, placeBelow ? below : above);
	const height = Math.min(requiredHeight, maxHeight);
	const top = placeBelow ? belowTop : aboveBottom - height;
	return { top: clamp(top, viewportTop + 12, Math.max(viewportTop + 12, viewportBottom - 12 - height)), maxHeight };
}

export function measureSuggestionContentHeight(inputEl: HTMLElement, container: HTMLElement, itemSelector: string): number {
	const win = inputEl.ownerDocument.defaultView;
	if (win === null) {
		return Math.ceil(container.scrollHeight || container.getBoundingClientRect().height);
	}
	const computed = win.getComputedStyle(container);
	const verticalInset =
		parseCssPixels(computed.paddingTop) +
		parseCssPixels(computed.paddingBottom) +
		parseCssPixels(computed.borderTopWidth) +
		parseCssPixels(computed.borderBottomWidth);
	const list = container.querySelector<HTMLElement>(":scope > .knomo-suggest-list");
	if (list !== null) {
		const listStyle = win.getComputedStyle(list);
		return Math.ceil(list.scrollHeight + verticalInset
			+ parseCssPixels(listStyle.borderTopWidth) + parseCssPixels(listStyle.borderBottomWidth));
	}
	const items = Array.from(container.querySelectorAll<HTMLElement>(itemSelector));
	if (items.length === 0) {
		return Math.ceil(container.scrollHeight || container.getBoundingClientRect().height);
	}
	const itemHeight = items.reduce((height, item) => height + item.getBoundingClientRect().height, 0);
	return Math.ceil(Math.max(container.scrollHeight, itemHeight + verticalInset));
}

export function measureSuggestionContentWidth(
	inputEl: HTMLElement,
	container: HTMLElement,
	itemSelector: string,
	options: SuggestContentWidthOptions = {},
): number {
	const doc = inputEl.ownerDocument;
	const items = Array.from(container.querySelectorAll<HTMLElement>(itemSelector));
	if (items.length === 0) {
		return Math.ceil(container.scrollWidth || container.getBoundingClientRect().width);
	}
	const host = asHTMLElement(container.cloneNode(false), doc);
	if (host === null) {
		return Math.ceil(container.scrollWidth || container.getBoundingClientRect().width);
	}
	host.addClass("knomo-suggest-measure-host");
	// 保留原生列表的祖先结构，让主题留白与测量副本的继承一致。
	const list = container.querySelector<HTMLElement>(":scope > .knomo-suggest-list");
	const cloneList = list === null ? null : asHTMLElement(list.cloneNode(false), doc);
	if (cloneList !== null) host.appendChild(cloneList);
	const clones: HTMLElement[] = [];
	for (const item of items) {
		const clone = asHTMLElement(item.cloneNode(true), doc);
		if (clone === null) {
			continue;
		}
		clone.addClass("knomo-suggest-measure-item");
		(cloneList ?? host).appendChild(clone);
		clones.push(clone);
	}
	let width = 0;
	// 先批量挂载再集中测量，避免每插入一行就迫使浏览器重新布局。
	doc.body.appendChild(host);
	try {
		for (const clone of clones) width = Math.max(width, clone.getBoundingClientRect().width);
	} finally {
		host.detach();
	}
	const win = doc.defaultView;
	if (win === null) {
		return Math.ceil(width);
	}
	const computed = win.getComputedStyle(container);
	let horizontalInset =
		parseCssPixels(computed.paddingLeft) +
		parseCssPixels(computed.paddingRight) +
		parseCssPixels(computed.borderLeftWidth) +
		parseCssPixels(computed.borderRightWidth);
	if (list !== null) {
		const listStyle = win.getComputedStyle(list);
		horizontalInset += parseCssPixels(listStyle.paddingLeft) + parseCssPixels(listStyle.paddingRight)
			+ parseCssPixels(listStyle.borderLeftWidth) + parseCssPixels(listStyle.borderRightWidth);
	}
	const scrollbarWidth = options.includeScrollbarWidth === true ? measureScrollbarWidth(doc) : 0;
	return Math.ceil(width + horizontalInset + scrollbarWidth + (options.extraWidth ?? 2));
}

export function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function asHTMLElement(value: Node, doc: Document): HTMLElement | null {
	const win = doc.defaultView;
	if (win !== null && value.instanceOf(win.HTMLElement)) {
		return value;
	}
	return null;
}

function parseCssPixels(value: string): number {
	const parsed = Number.parseFloat(value);
	return Number.isFinite(parsed) ? parsed : 0;
}

function measureScrollbarWidth(doc: Document): number {
	const outer = doc.body.createDiv({ cls: "knomo-scrollbar-measure-outer" });
	outer.createDiv({ cls: "knomo-scrollbar-measure-inner" });
	const scrollbarWidth = outer.offsetWidth - outer.clientWidth;
	outer.detach();
	return Math.max(0, scrollbarWidth);
}

// 候选挂在外层时仍取编辑面板与可见视口的交集，避免越过固定侧栏。
export function suggestionHorizontalBounds(input: HTMLElement, left: number, right: number) {
	const panel = input.closest(".is-tablet-composer .knomo-mobile-composer-content")?.getBoundingClientRect();
	if (!panel) return { left, right };
	return { left: Math.max(left, panel.left), right: Math.min(right, panel.right) };
}

// 移动端候选框由光标决定位置：优先贴光标上方，仅在可见区或键盘空间不足时翻到下方、缩短或隐藏，不为高度手柄挪位。
export function mobileSuggestionPosition(input: HTMLElement, anchor: DOMRect, contentHeight: number, viewportTop: number, row: HTMLElement) {
	const scroll = input.closest(".cm-scroller")?.getBoundingClientRect();
	if (input.closest(".is-height-dragging") || (scroll && (anchor.bottom < scroll.top || anchor.top > scroll.bottom))) return null;
	const win = input.ownerDocument.defaultView!;
	const viewport = win.visualViewport;
	const viewportBottom = viewport
		? viewport.offsetTop + viewport.height
		: win.innerHeight || input.ownerDocument.documentElement.clientHeight;
	if (viewportBottom > viewportTop && (anchor.bottom < viewportTop || anchor.top > viewportBottom)) return null;
	const layer = input.closest<HTMLElement>(".is-tablet-composer");
	const paneTop = layer ? parseCssPixels(layer.style.getPropertyValue("--knomo-pane-top")) + 8 : 0;
	const topLimit = Math.max(paneTop, viewportTop + getMobileNativeTopGuard(input.ownerDocument, 52));
	const viewportLower = viewportBottom > viewportTop ? viewportBottom - 8 : Infinity;
	const bottomLimit = scroll ? Math.min(scroll.bottom, viewportLower) : viewportLower;
	// 长标题和路径允许在列表内滚动，按一行文字和实际内边距判断可操作高度。
	const style = win.getComputedStyle(row);
	const list = row.parentElement!;
	const vertical = (el: HTMLElement) => {
		const css = win.getComputedStyle(el);
		return parseCssPixels(css.paddingTop) + parseCssPixels(css.paddingBottom)
			+ parseCssPixels(css.borderTopWidth) + parseCssPixels(css.borderBottomWidth);
	};
	const line = parseCssPixels(style.lineHeight) || parseCssPixels(style.fontSize) * 1.2;
	const required = Math.max(44, parseCssPixels(style.minHeight), line + vertical(row));
	const min = Math.ceil(Math.min(row.offsetHeight || required, required) + vertical(list) + vertical(list.parentElement!));
	const aboveBottom = anchor.top - 8;
	const above = Math.min(240, Math.floor(aboveBottom - topLimit));
	const belowTop = anchor.bottom + 8;
	const below = Number.isFinite(bottomLimit) ? Math.min(240, Math.floor(bottomLimit - belowTop)) : 0;
	const requiredHeight = Math.min(240, contentHeight > 0 ? contentHeight : 240);
	if (above >= min && (above >= requiredHeight || above >= below)) {
		return { top: aboveBottom - Math.min(above, contentHeight || above), maxHeight: above };
	}
	return below >= min ? { top: belowTop, maxHeight: below } : null;
}

export function hasRoomForMobileSuggestionRow(list: HTMLElement, selectedIndex: number): boolean {
	const first = list.children[0] as HTMLElement | undefined;
	const row = (list.children[selectedIndex] ?? first) as HTMLElement | undefined;
	if (!first || !row) return false;
	const rowHeight = row.offsetHeight;
	const available = list.clientHeight - first.offsetTop;
	if (rowHeight <= 0 || available <= 0) return false;
	const style = list.ownerDocument.defaultView?.getComputedStyle(row);
	if (!style) return rowHeight <= available;
	const line = parseCssPixels(style.lineHeight) || parseCssPixels(style.fontSize);
	const inset = parseCssPixels(style.paddingTop) + parseCssPixels(style.paddingBottom)
		+ parseCssPixels(style.borderTopWidth) + parseCssPixels(style.borderBottomWidth);
	// 超长候选可换行并滚动；可用空间只需容纳当前选中项的一行文字及其触摸区域。
	const measuredLine = Math.ceil(Math.max(parseCssPixels(style.minHeight), line + inset));
	const oneLine = measuredLine > 0 ? Math.min(rowHeight, measuredLine) : rowHeight;
	return oneLine <= available;
}

export function hasRoomForDesktopSuggestionRow(
	container: HTMLElement,
	list: HTMLElement,
	selectedIndex: number,
	maxHeight: number,
	width: number,
): boolean {
	const first = list.children[0] as HTMLElement | undefined;
	const row = (list.children[selectedIndex] ?? first) as HTMLElement | undefined;
	if (!first || !row || width <= 0 || maxHeight <= 0) return false;
	const win = list.ownerDocument.defaultView;
	const vertical = (el: HTMLElement) => {
		if (!win) return 0;
		const css = win.getComputedStyle(el);
		return parseCssPixels(css.paddingTop) + parseCssPixels(css.paddingBottom)
			+ parseCssPixels(css.borderTopWidth) + parseCssPixels(css.borderBottomWidth);
	};
	const rowStyle = win?.getComputedStyle(row);
	const line = rowStyle ? (parseCssPixels(rowStyle.lineHeight) || parseCssPixels(rowStyle.fontSize) * 1.2) : 0;
	const measuredRow = rowStyle ? Math.ceil(Math.max(parseCssPixels(rowStyle.minHeight), line + vertical(row))) : 0;
	const rowHeight = row.offsetHeight;
	const minRow = rowHeight > 0
		? (measuredRow > 0 ? Math.min(rowHeight, measuredRow) : rowHeight)
		: (measuredRow > 0 ? measuredRow : 16);
	const minContainer = minRow + vertical(list) + vertical(container);
	if (maxHeight < minContainer) return false;
	if (rowHeight > 0) {
		return hasRoomForMobileSuggestionRow(list, selectedIndex);
	}
	return true;
}

export function isSuggestionRowVisible(list: HTMLElement, row: HTMLElement | undefined): boolean {
	if (!row || !row.isConnected || !list.isConnected) return false;
	const listRect = list.getBoundingClientRect();
	const rowRect = row.getBoundingClientRect();
	if (listRect.height > 0 && rowRect.height > 0) {
		// 选中行与列表可见区无有效重叠（完全滚出可见区域）时禁止直接键盘确认。
		return rowRect.bottom > listRect.top + 1 && rowRect.top < listRect.bottom - 1;
	}
	// 无布局测试环境回退到 offset/scroll 度量；尺寸全为 0 时无法判定裁切，保持允许。
	const rowHeight = row.offsetHeight;
	const viewHeight = list.clientHeight;
	if (rowHeight <= 0 || viewHeight <= 0) return true;
	const rowTop = row.offsetTop;
	const rowBottom = rowTop + rowHeight;
	const viewTop = list.scrollTop;
	const viewBottom = viewTop + viewHeight;
	return rowBottom > viewTop + 1 && rowTop < viewBottom - 1;
}
