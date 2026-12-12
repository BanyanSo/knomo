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
	private enabled = false;
	private scope: string | null = null;
	private readonly expanded = new Set<string>();
	private readonly cards = new Map<HTMLElement, FoldCard>();
	private readonly pending = new Set<FoldCard>();
	readonly remeasure = () => {
		for (const card of this.cards.values()) if (card.ready) this.schedule(card);
	};
	private readonly cancelReading = () => { this.reading = undefined; };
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
		this.clearPreview(card);
		this.removeButton(card);
		card.content.removeAttribute("data-knomo-fold-placeholder");
		this.pending.delete(card);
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
		root.addEventListener("wheel", this.cancelReading, { passive: true });
		root.addEventListener("touchmove", this.cancelReading, { passive: true });
		root.addEventListener("pointerdown", this.cancelReading);
		root.addEventListener("focusout", this.onFocusOut);
	}

	private stopObserving(): void {
		this.resize?.disconnect();
		this.mutations?.disconnect();
		this.resize = this.mutations = undefined;
		this.win?.removeEventListener("resize", this.remeasure);
		this.win?.document.fonts?.removeEventListener("loadingdone", this.remeasure);
		this.root?.removeEventListener("wheel", this.cancelReading);
		this.root?.removeEventListener("touchmove", this.cancelReading);
		this.root?.removeEventListener("pointerdown", this.cancelReading);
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

	private measure(): void {
		const win = this.win, root = this.root;
		if (!win || !root) return;
		this.onMutations(this.mutations?.takeRecords() ?? [], false);
		const cards = [...this.pending];
		this.pending.clear();
		this.captureReading();
		try {
			const measurable = cards.filter(card => {
				if (!card.ready || this.cards.get(card.content) !== card || !root.contains(card.content)
					|| card.content.closest("[data-knomo-readonly-transition]")) return false;
				card.waitingForBlur = card.content.contains(card.content.ownerDocument.activeElement);
				if (card.waitingForBlur) this.recordSize(card);
				return !card.waitingForBlur;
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
				return { card, bounds, line, plan, expanded };
			});
			for (const { card, plan, expanded } of plans) {
				if (!plan) continue;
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
			this.mutations?.takeRecords();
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
			this.measure();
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
	const viewport = root.ownerDocument.defaultView?.visualViewport;
	const visibleTop = Math.max(bounds.top, viewport?.offsetTop ?? 0);
	const visibleBottom = Math.min(bounds.bottom, viewport ? viewport.offsetTop + viewport.height : bounds.bottom);
	if (visibleBottom <= visibleTop) return;
	if (bottom > visibleBottom) root.scrollTop += bottom - visibleBottom;
	else if (top < visibleTop) root.scrollTop += top - visibleTop;
}

function readingLineHeight(style: CSSStyleDeclaration): number {
	return Number.parseFloat(style.lineHeight) || Number.parseFloat(style.fontSize) * 1.2;
}
