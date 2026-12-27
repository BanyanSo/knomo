// 仅在一次同步重排内保留可见文字的位置，不保存卡片身份，也不延迟回写滚动位置。
function captureReadingPoint(flow: HTMLElement, pane: DOMRect): (() => void) | undefined {
	if (flow.scrollTop <= 1 || !flow.clientHeight) return;
	const bounds = flow.getBoundingClientRect();
	const doc = flow.ownerDocument;
	const x = (Math.max(bounds.left, pane.left) + Math.min(bounds.right, pane.right)) / 2;
	const y = bounds.top + bounds.height / 2;
	const caret = doc.caretPositionFromPoint?.(x, y);
	const range = caret ? doc.createRange() : doc.caretRangeFromPoint?.(x, y);
	if (range && caret) {
		range.setStart(caret.offsetNode, caret.offset);
		range.collapse(true);
	}
	const card = doc.elementFromPoint(x, y)?.closest(".knomo-card");
	const target = range && range.startContainer.nodeType === 3 && flow.contains(range.startContainer)
		? range : card && flow.contains(card) ? card : coveredReadingPoint(flow, y);
	if (!target) return;
	const top = target.getBoundingClientRect().top - bounds.top;
	return () => {
		flow.scrollTop += target.getBoundingClientRect().top - flow.getBoundingClientRect().top - top;
	};
}

function applyWidth(root: HTMLElement, width: number, top: number, breakpointWidth = width): void {
	root.setCssProps({ "--knomo-tablet-top": `${top}px`, "--knomo-tablet-width": `${width}px` });
	root.classList.add("is-tablet-pane");
	root.classList.toggle("is-tablet-compact", breakpointWidth <= 768);
	root.classList.toggle("is-tablet-narrow", breakpointWidth <= 420);
}

// 手机布局自动随视口变化。切回平板时仅在测量期间还原上一次排版，不缓存正文或滚动位置。
const phoneSizes = new WeakMap<HTMLElement, { width: number; viewport: number }>();

export function syncTabletPane(root: HTMLElement): void {
	const body = root.ownerDocument.body.classList;
	const tablet = body.contains("is-tablet") && !body.contains("is-phone");
	const wasTablet = root.classList.contains("is-tablet-pane");
	if (!tablet) {
		const width = root.clientWidth;
		if (width > 0) phoneSizes.set(root, { width, viewport: root.ownerDocument.defaultView?.innerWidth ?? width });
		if (!wasTablet) return;
	}
	const pane = root.getBoundingClientRect();
	const { width, top } = pane;
	if (tablet && (!Number.isFinite(width) || width <= 0)) return;
	const changed = !tablet || root.style.getPropertyValue("--knomo-tablet-width") !== `${width}px`;
	if (!changed && root.style.getPropertyValue("--knomo-tablet-top") === `${top}px`) return;
	const phone = phoneSizes.get(root);
	if (tablet && phone) {
		applyWidth(root, phone.width, top, phone.viewport);
		phoneSizes.delete(root);
	}
	const restore = changed && (wasTablet || phone)
		? Array.from(root.querySelectorAll<HTMLElement>(".knomo-card-flow, .knomo-mobile-search-results"), flow => captureReadingPoint(flow, pane))
		: [];
	if (tablet) applyWidth(root, width, top);
	else {
		root.classList.remove("is-tablet-pane", "is-tablet-compact", "is-tablet-narrow");
		root.style.removeProperty("--knomo-tablet-width");
		root.style.removeProperty("--knomo-tablet-top");
	}
	for (const resume of restore) resume?.();
}

// 遮罩会截获坐标命中。按列表自己的几何位置找到中间卡片，长段落再定位到可见行。
function coveredReadingPoint(flow: HTMLElement, y: number): Element | Range | undefined {
	const doc = flow.ownerDocument;
	for (const card of Array.from(flow.querySelectorAll(".knomo-card"))) {
		const bounds = card.getBoundingClientRect();
		if (!bounds.height || bounds.bottom < y) continue;
		if (bounds.top > y || bounds.height < flow.clientHeight / 2) return card;
		const walker = doc.createTreeWalker(card, NodeFilter.SHOW_TEXT);
		const range = doc.createRange();
		for (let node = walker.nextNode(); node; node = walker.nextNode()) {
			range.selectNodeContents(node);
			const rect = range.getBoundingClientRect();
			if (!rect.height || rect.top > y || rect.bottom < y) continue;
			let low = 0, high = range.endOffset;
			while (low < high) {
				const mid = Math.floor((low + high) / 2);
				range.setStart(node, mid);
				range.collapse(true);
				if (range.getBoundingClientRect().bottom < y) low = mid + 1;
				else high = mid;
			}
			range.setStart(node, low);
			range.collapse(true);
			return range;
		}
		return card;
	}
}

