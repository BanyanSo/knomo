import { t } from "../i18n";
import type { MemoViewItem } from "../types/memoView";
import { FOLD_CONTINUATION, FOLD_CONTROL, FOLD_EXCERPT, FOLD_HIDDEN, findMemoCardPreview, type MemoCardPreview } from "./MemoCardFoldPreview";
import { focusMemoReadingTarget, MemoReadingPosition, type MountedMemoCard } from "./MemoReadingContinuity";
import { getMemoRenderKey } from "./MemoRenderRevision";
import { isKeyboardActivation, releaseNavigationFocus } from "./NavigationFocus";

interface FoldCard {
	content: HTMLElement;
	key: string;
	ready: boolean;
	waitingForBlur?: boolean;
	focusOnPublish?: Element;
	size?: { width: number; height: number };
	button?: HTMLButtonElement;
	preview?: MemoCardPreview;
	excerpt?: HTMLElement;
}

let nextContentId = 0;

export class MemoCardFolding {
	private root?: HTMLElement;
	private win?: Window & typeof globalThis;
	private resize?: ResizeObserver;
	private mutations?: MutationObserver;
	private frame?: number;
	private reading?: MemoReadingPosition;
	private readingText?: { card: FoldCard; node: Text; offset: number; top: number };
	private enabled = false;
	private scope: string | null = null;
	private readonly expanded = new Set<string>();
	private readonly cards = new Map<HTMLElement, FoldCard>();
	private readonly pending = new Set<FoldCard>();
	private readonly selected = new Set<FoldCard>();
	private readonly onSelectionChange = () => {
		for (const card of this.selected) {
			if (!hasSelectedText(card.content)) {
				this.selected.delete(card);
				this.schedule(card);
			}
		}
	};
	readonly remeasure = () => {
		for (const card of this.cards.values()) if (card.ready) this.schedule(card);
	};
	private readonly cancelReading = () => {
		this.reading = undefined;
		this.readingText = undefined;
	};
	private readonly rememberText = () => {
		const root = this.root;
		if (!root || !this.expanded.size || this.reading || this.hasPendingScrollRestore()) return;
		// 尺寸变化本身也可能触发滚动，先保留重排前的字，直到本帧完成补偿。
		if (this.readingText && this.sizeChanged(this.readingText.card)) return;
		this.readingText = undefined;
		if (root.scrollTop <= 1) return;
		const bounds = root.getBoundingClientRect();
		const x = bounds.left + bounds.width / 2, y = bounds.top + bounds.height / 2;
		const doc = root.ownerDocument;
		const point = doc.caretPositionFromPoint?.(x, y);
		const range = point ? null : doc.caretRangeFromPoint?.(x, y);
		const node = point?.offsetNode ?? range?.startContainer;
		const offset = point?.offset ?? range?.startOffset;
		if (node?.nodeType !== 3 || offset === undefined) return;
		const content = node.parentElement?.closest<HTMLElement>(".knomo-card-content");
		const card = content && this.cards.get(content);
		if (!card || !this.expanded.has(card.key) || card.content.getBoundingClientRect().top >= bounds.top) return;
		const rect = textRect(node as Text, offset, offset === (node as Text).length);
		if (rect && rect.bottom > bounds.top && rect.top < bounds.bottom) {
			this.readingText = { card, node: node as Text, offset, top: rect.top - bounds.top };
		}
	};
	private readonly onFocusOut = (event: FocusEvent) => {
		const content = (event.target as Element | null)?.closest<HTMLElement>(".knomo-card-content");
		const card = content && this.cards.get(content);
		if (card?.waitingForBlur && !content!.contains(event.relatedTarget as Node | null)) this.schedule(card);
	};

	constructor(private readonly getMounted: () => MountedMemoCard[], private readonly hasPendingScrollRestore: () => boolean) {}

	bind(root: HTMLElement): void {
		if (this.root === root && this.win === root.ownerDocument.defaultView) return;
		this.unbind();
		this.root = root;
		this.win = root.ownerDocument.defaultView ?? undefined;
	}

	setEnabled(enabled: boolean): void {
		if (this.enabled === enabled) return;
		this.enabled = enabled;
		if (enabled) return;
		this.captureReading();
		this.resetCards(false);
		this.expanded.clear();
		this.restoreReading();
	}

	isEnabled(): boolean { return this.enabled; }

	setList(scope: string | null, memos?: readonly MemoViewItem[], changes?: ReadonlyMap<string, MemoViewItem | null>): void {
		if (this.scope !== scope) {
			this.resetCards();
			this.expanded.clear();
			this.scope = scope;
			return;
		}
		if (!memos || this.expanded.size === 0) return;
		const current = new Set(memos.map(getMemoRenderKey));
		if (changes) {
			const moved: string[] = [];
			for (const { memo } of this.getMounted()) {
				const from = getMemoRenderKey(memo);
				if (!this.expanded.has(from) || !changes.has(memo.id)) continue;
				const next = changes.get(memo.id);
				this.expanded.delete(from);
				if (next && current.has(getMemoRenderKey(next))) moved.push(getMemoRenderKey(next));
			}
			for (const key of moved) this.expanded.add(key);
		}
		for (const key of this.expanded) if (!current.has(key)) this.expanded.delete(key);
	}

	rebind(element: HTMLElement, key: string): void {
		const content = element.querySelector<HTMLElement>(".knomo-card-content");
		const card = content && this.cards.get(content);
		if (!card || card.key === key) return;
		if (this.expanded.delete(card.key)) this.expanded.add(key);
		card.key = key;
	}

	track(content: HTMLElement, key: string, ready: boolean): void {
		if (!this.enabled || this.scope === null || !this.win || !this.root?.contains(content)) return;
		let card = this.cards.get(content);
		if (card?.key === key) return;
		if (card) this.forget(card);
		card = { content, key, ready };
		this.cards.set(content, card);
		this.observe();
		this.resize?.observe(content);
		if (ready) this.schedule(card);
		else if (!this.expanded.has(key)) content.setAttribute("data-knomo-fold-placeholder", "");
	}

	releaseCard(card: HTMLElement): void {
		const content = card.querySelector<HTMLElement>(".knomo-card-content");
		const tracked = content && this.cards.get(content);
		if (tracked) this.forget(tracked);
	}

	beforePublish(content: HTMLElement): void {
		const card = this.cards.get(content);
		if (!card || !this.root?.contains(content)) return;
		if (this.readingText?.card === card) this.readingText = undefined;
		this.captureReading();
		const active = content.ownerDocument.activeElement;
		card.focusOnPublish = active && active !== content && content.contains(active) ? active : undefined;
		this.removeButton(card);
		this.clearPreview(card);
		content.removeAttribute("data-knomo-fold-placeholder");
	}

	published(content: HTMLElement, ready: boolean): void {
		const card = this.cards.get(content);
		if (!card) return;
		card.ready = ready;
		if (card.focusOnPublish && !card.focusOnPublish.isConnected && content.ownerDocument.activeElement === content.ownerDocument.body) {
			focusMemoReadingTarget(content);
		}
		card.focusOnPublish = undefined;
		if (ready) this.pending.add(card);
		else this.removeButton(card);
		this.scheduleFrame();
	}

	resetCards(cancelReading = true): void {
		for (const card of this.cards.values()) this.forget(card);
		this.stopObserving();
		if (this.frame !== undefined) this.win?.cancelAnimationFrame(this.frame);
		this.frame = undefined;
		if (cancelReading) {
			this.cancelReading();
			this.root?.classList.remove("knomo-fold-layout");
		}
	}

	dispose(): void {
		this.unbind();
		this.scope = null;
		this.expanded.clear();
	}

	private unbind(): void {
		this.resetCards();
		if (this.root) releaseNavigationFocus(this.root);
		this.root = undefined;
		this.win = undefined;
	}

	private forget(card: FoldCard): void {
		if (this.readingText?.card === card) this.readingText = undefined;
		this.clearPreview(card);
		this.removeButton(card);
		card.content.removeAttribute("data-knomo-fold-placeholder");
		this.pending.delete(card);
		this.selected.delete(card);
		this.cards.delete(card.content);
		this.resize?.unobserve(card.content);
	}

	private observe(): void {
		const win = this.win, root = this.root;
		if (!win || !root || this.mutations) return;
		this.resize = typeof win.ResizeObserver === "function" ? new win.ResizeObserver(entries => {
			for (const entry of entries) {
				const card = this.cards.get(entry.target as HTMLElement);
				if (!card?.ready) continue;
				const size = entry.borderBoxSize?.[0];
				if (!card.size || Math.abs((size?.inlineSize ?? entry.contentRect.width) - card.size.width) > 0.25
					|| Math.abs((size?.blockSize ?? entry.contentRect.height) - card.size.height) > 0.25) this.schedule(card);
			}
		}) : undefined;
		this.mutations = new win.MutationObserver(records => this.onMutations(records));
		this.mutations.observe(root, { childList: true, subtree: true, characterData: true,
			attributes: true, attributeFilter: ["class", "open", "src", "style", "hidden"] });
		win.addEventListener("resize", this.remeasure);
		win.document.fonts?.addEventListener("loadingdone", this.remeasure);
		win.document.addEventListener("selectionchange", this.onSelectionChange);
		root.addEventListener("wheel", this.cancelReading, { passive: true });
		root.addEventListener("touchmove", this.cancelReading, { passive: true });
		root.addEventListener("pointerdown", this.cancelReading);
		root.addEventListener("keydown", this.cancelReading);
		root.addEventListener("scroll", this.rememberText, { passive: true });
		root.addEventListener("focusout", this.onFocusOut);
	}

	private stopObserving(): void {
		this.resize?.disconnect();
		this.mutations?.disconnect();
		this.resize = this.mutations = undefined;
		this.win?.removeEventListener("resize", this.remeasure);
		this.win?.document.fonts?.removeEventListener("loadingdone", this.remeasure);
		this.win?.document.removeEventListener("selectionchange", this.onSelectionChange);
		this.root?.removeEventListener("wheel", this.cancelReading);
		this.root?.removeEventListener("touchmove", this.cancelReading);
		this.root?.removeEventListener("pointerdown", this.cancelReading);
		this.root?.removeEventListener("keydown", this.cancelReading);
		this.root?.removeEventListener("scroll", this.rememberText);
		this.root?.removeEventListener("focusout", this.onFocusOut);
	}

	private onMutations(records: MutationRecord[], schedule = true): void {
		for (const { target } of records) {
			const element = target.nodeType === 1 ? target as Element : target.parentElement;
			const content = element?.closest<HTMLElement>(".knomo-card-content");
			const card = content && this.cards.get(content);
			if (card?.ready) this.pending.add(card);
		}
		if (schedule && this.pending.size > 0) this.scheduleFrame();
	}

	private schedule(card: FoldCard): void {
		this.pending.add(card);
		this.scheduleFrame();
	}

	private scheduleFrame(): void {
		if (this.frame !== undefined || !this.win) return;
		this.frame = this.win.requestAnimationFrame(() => {
			this.frame = undefined;
			this.measure();
		});
	}

	private captureReading(): void {
		if (!this.root) return;
		if (!this.reading && this.root.scrollTop > 1 && !this.hasPendingScrollRestore()) {
			this.reading = new MemoReadingPosition(this.root, this.getMounted());
		}
		this.root.classList.add("knomo-fold-layout");
	}

	private restoreReading(): void {
		const reading = this.reading;
		this.reading = undefined;
		if (reading && reading.scrollTop === this.root?.scrollTop && !this.hasPendingScrollRestore()) reading.restore(this.getMounted());
		this.root?.classList.remove("knomo-fold-layout");
	}

	private sizeChanged(card: FoldCard): boolean {
		const rect = card.content.getBoundingClientRect();
		return !!card.size && (rect.width !== card.size.width || rect.height !== card.size.height);
	}

	private measure(collapse?: FoldCard): void {
		const win = this.win, root = this.root;
		if (!win || !root) return;
		this.onMutations(this.mutations?.takeRecords() ?? [], false);
		const cards = [...this.pending];
		this.pending.clear();
		const point = this.readingText;
		const reflow = point && cards.includes(point.card) && this.sizeChanged(point.card)
			&& point.card.content.contains(point.node) && !this.hasPendingScrollRestore();
		this.captureReading();
		const held = new Map<HTMLElement, string>();
		try {
			const measurable = cards.filter(card => {
				if (!card.ready || this.cards.get(card.content) !== card || !root.contains(card.content)
					|| card.content.closest("[data-knomo-readonly-transition]")) return false;
				card.waitingForBlur = card.content.contains(card.content.ownerDocument.activeElement);
				if (card !== collapse && hasSelectedText(card.content)) this.selected.add(card);
				else this.selected.delete(card);
				if (!card.waitingForBlur && !this.selected.has(card)) return true;
				this.recordSize(card);
				return false;
			});
			for (const card of measurable) this.clearPreview(card);
			// 先恢复全部自然正文，再成批读取断点。最后统一核算加入按钮后的实际高度。
			const plans = measurable.map(card => {
				const content = card.content;
				const bounds = content.getBoundingClientRect();
				const style = win.getComputedStyle(content);
				const line = readingLineHeight(style);
				const plan = bounds.width > 0 && line > 0 && bounds.height > 6 * line
					? findMemoCardPreview(content, line) : undefined;
				const expanded = this.expanded.has(card.key);
				const body = expanded && plan ? content.parentElement : null;
				const height = body?.getBoundingClientRect().height;
				return { card, bounds, line, plan, expanded, body, height };
			});
			for (const { card, plan, expanded, body, height } of plans) {
				if (!plan) continue;
				// 测量展开卡的预览时撑住外层，防止列表末尾的滚动位置被浏览器截短。
				if (body && height) {
					held.set(body, body.style.minHeight);
					body.style.minHeight = `${height}px`;
				}
				this.showButton(card, expanded);
				this.applyPreview(card, plan);
			}
			const valid = plans.map(({ card, bounds, line, plan }) => {
				if (!plan || !card.button || !card.content.parentElement) return false;
				const button = card.button.getBoundingClientRect();
				const body = win.getComputedStyle(card.content.parentElement);
				const folded = card.content.getBoundingClientRect().height;
				const gap = Number.parseFloat(body.rowGap) || 0;
				return folded <= 6 * line + 0.5 && bounds.height - folded - button.height - gap >= line - 0.5;
			});
			for (const [index, { card, expanded }] of plans.entries()) {
				if (valid[index]) {
					if (expanded) this.clearPreview(card);
				} else {
					this.clearPreview(card);
					this.removeButton(card);
				}
			}
			for (const { card } of plans) this.recordSize(card);
		} finally {
			for (const [body, minHeight] of held) body.style.minHeight = minHeight;
			this.mutations?.takeRecords();
			// 只对仍在原卡中的同一文字节点接续；这一帧不再按卡片顶部重复补偿。
			if (reflow && point && this.readingText === point && point.offset <= point.node.length) {
				const rect = textRect(point.node, point.offset, point.offset === point.node.length);
				if (rect && rect.height > 0) {
					this.reading = undefined;
					root.scrollTop += rect.top - root.getBoundingClientRect().top - point.top;
				}
			}
			this.restoreReading();
		}
	}

	private recordSize(card: FoldCard): void {
		const { width, height } = card.content.getBoundingClientRect();
		card.size = { width, height };
	}

	private applyPreview(card: FoldCard, preview: MemoCardPreview): void {
		card.preview = preview;
		for (const block of preview.hidden) block.setAttribute(FOLD_HIDDEN, "");
		if (preview.excerpt) {
			const excerpt = card.content.ownerDocument.createElement("p");
			excerpt.setAttribute(FOLD_EXCERPT, "");
			excerpt.textContent = preview.excerpt.text;
			preview.hidden[0].before(excerpt);
			card.excerpt = excerpt;
		}
	}

	private clearPreview(card: FoldCard): void {
		for (const block of card.preview?.hidden ?? []) block.removeAttribute(FOLD_HIDDEN);
		card.preview = undefined;
		card.excerpt?.remove();
		card.excerpt = undefined;
	}

	private showButton(card: FoldCard, expanded: boolean): void {
		const doc = card.content.ownerDocument;
		if (!card.button) {
			const button = doc.createElement("button");
			button.type = "button";
			button.setAttribute(FOLD_CONTROL, "");
			if (!card.content.id) {
				let id: string;
				do { id = `knomo-fold-content-${++nextContentId}`; } while (doc.getElementById(id));
				card.content.id = id;
				card.content.setAttribute("data-knomo-fold-id", "");
			}
			button.setAttribute("aria-controls", card.content.id);
			button.addEventListener("click", event => this.toggle(card, isKeyboardActivation(event)));
			card.content.after(button);
			card.button = button;
		}
		card.button.textContent = expanded ? t("card.fold.collapse") : t("card.fold.expand");
		card.button.setAttribute("aria-expanded", String(expanded));
	}

	private removeButton(card: FoldCard): void {
		if (!card.button) return;
		if (card.content.ownerDocument.activeElement === card.button) focusMemoReadingTarget(card.content);
		card.button.remove();
		card.button = undefined;
		if (card.content.hasAttribute("data-knomo-fold-id")) {
			card.content.removeAttribute("id");
			card.content.removeAttribute("data-knomo-fold-id");
		}
	}

	private toggle(card: FoldCard, keyboard: boolean): void {
		const root = this.root;
		if (!root?.contains(card.content) || this.cards.get(card.content) !== card || !card.button) return;
		this.cancelReading();
		root.classList.add("knomo-fold-layout");
		const preview = card.preview;
		if (preview) {
			const excerpt = preview.excerpt;
			const text = card.excerpt?.firstChild as Text | undefined;
			const before = text && textRect(text, text.length, true)?.bottom;
			this.expanded.add(card.key);
			this.clearPreview(card);
			this.showButton(card, true);
			let next = preview.next.getBoundingClientRect();
			if (excerpt && before !== undefined) {
				const end = textRect(excerpt.end.node, excerpt.end.offset, true);
				if (end) root.scrollTop += end.bottom - before;
				next = textRect(excerpt.next.node, excerpt.next.offset) ?? next;
			}
			if (keyboard || card.content.ownerDocument.activeElement === card.button) {
				// 指针展开后按钮移到长文末尾，焦点也跟随续读起点。
				if (excerpt) focusExcerptContinuation(excerpt.next, keyboard);
				else focusMemoReadingTarget(preview.next, keyboard);
			}
			const firstLine = this.win ? readingLineHeight(this.win.getComputedStyle(preview.next)) : next.height;
			revealInList(root, next.top, next.top + Math.min(next.height, firstLine));
			this.recordSize(card);
		} else {
			this.expanded.delete(card.key);
			if (card.content.contains(card.content.ownerDocument.activeElement)) card.button.focus({ preventScroll: true });
			if (this.frame !== undefined) this.win?.cancelAnimationFrame(this.frame);
			this.frame = undefined;
			this.pending.add(card);
			this.measure(card);
			if (card.button) {
				card.button.focus({ preventScroll: true });
				const bounds = card.button.getBoundingClientRect();
				revealInList(root, bounds.top, bounds.bottom);
			}
		}
		this.mutations?.takeRecords();
		root.classList.remove("knomo-fold-layout");
	}
}

function hasSelectedText(content: HTMLElement): boolean {
	const selection = content.ownerDocument.getSelection();
	return !!selection && !selection.isCollapsed && selection.containsNode(content, true);
}

function textRect(node: Text, offset: number, previous = false): DOMRect | undefined {
	if (!node.isConnected) return;
	const range = node.ownerDocument!.createRange();
	range.setStart(node, Math.max(0, offset - Number(previous)));
	range.setEnd(node, Math.min(node.length, offset + Number(!previous)));
	return Array.from(range.getClientRects())[0];
}

function focusExcerptContinuation({ node, offset }: NonNullable<MemoCardPreview["excerpt"]>["next"], keyboard: boolean): void {
	if (!node.isConnected || offset >= node.length) return;
	const tail = node.splitText(offset);
	const continuation = node.ownerDocument!.createElement("span");
	continuation.setAttribute(FOLD_CONTINUATION, "");
	tail.before(continuation);
	continuation.append(tail);
	focusMemoReadingTarget(continuation, keyboard);
	continuation.addEventListener("blur", () => {
		if (node.nextSibling === continuation && continuation.childNodes.length === 1 && tail.parentNode === continuation) {
			node.appendData(tail.data);
			continuation.remove();
		} else continuation.replaceWith(...Array.from(continuation.childNodes));
	}, { once: true });
}

function revealInList(root: HTMLElement, top: number, bottom: number): void {
	const bounds = root.getBoundingClientRect();
	const win = root.ownerDocument.defaultView;
	const viewport = win?.visualViewport;
	// 手机标题栏及底部浮动控件覆盖列表，沿用卡流现有的滚动避让范围。
	const style = root.closest(".knomo-plugin.is-layout-mobile") ? win?.getComputedStyle(root) : undefined;
	const insetTop = Number.parseFloat(style?.scrollPaddingTop ?? "") || 0;
	const insetBottom = Number.parseFloat(style?.scrollPaddingBottom ?? "") || 0;
	const visibleTop = Math.max(bounds.top + insetTop, viewport?.offsetTop ?? 0);
	const visibleBottom = Math.min(bounds.bottom - insetBottom, viewport ? viewport.offsetTop + viewport.height : bounds.bottom);
	if (visibleBottom <= visibleTop) return;
	if (bottom > visibleBottom) root.scrollTop += bottom - visibleBottom;
	else if (top < visibleTop) root.scrollTop += top - visibleTop;
}

function readingLineHeight(style: CSSStyleDeclaration): number {
	return Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.2;
}
