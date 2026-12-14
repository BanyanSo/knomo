import { t } from "../i18n";
import type { MemoViewItem } from "../types/memoView";
import { FOLD_CONTINUATION, FOLD_CONTROL, FOLD_EXCERPT, FOLD_HIDDEN, PREVIEW_LINES, fitsPreview, foldFootprint, lastInlineTarget, findMemoCardPreview, type MemoCardPreview } from "./MemoCardFoldPreview";
import { focusMemoReadingTarget, MemoReadingPosition, type MountedMemoCard } from "./MemoReadingContinuity";
import { getMemoRenderKey } from "./MemoRenderRevision";
import { focusForNavigation, isKeyboardActivation, releaseNavigationFocus } from "./NavigationFocus";

interface FoldCard {
	content: HTMLElement;
	key: string;
	ready: boolean;
	waitingForBlur?: boolean;
	textChanged?: boolean;
	focusOnPublish?: Element;
	replacingFold?: boolean;
	size?: { width: number; height: number };
	button?: HTMLButtonElement;
	preview?: MemoCardPreview;
	excerpt?: HTMLElement;
}

let nextContentId = 0;

export class MemoCardFolding {
	private root?: HTMLElement;
	private win?: NonNullable<Document["defaultView"]>;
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
	private pressed?: { card: FoldCard; pointerId: number };
	private readonly endPress = (event: PointerEvent | Event) => {
		if (!this.pressed || ("pointerId" in event && event.pointerId !== this.pressed.pointerId)) return;
		const { card } = this.pressed;
		this.pressed = undefined;
		if (this.pending.has(card)) this.scheduleFrame();
	};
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
		if (card?.waitingForBlur && (event.relatedTarget === card.button || !content!.contains(event.relatedTarget as Node | null))) this.schedule(card);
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
		else if (!this.expanded.has(key) && !content.querySelector(".knomo-fold-static")) content.setAttribute("data-knomo-fold-placeholder", "");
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
		card.replacingFold = !!card.button || !!content.querySelector(".knomo-fold-label");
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
		const replacingFold = card.replacingFold;
		card.replacingFold = false;
		if (ready) this.pending.add(card);
		else this.removeButton(card);
		// 正文可能在动画帧内发布。已有折叠外观的卡片在本次绘制前接管，避免短暂露出全文。
		if (ready && replacingFold) {
			this.measure();
			return;
		}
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
		if (this.pressed?.card === card) this.pressed = undefined;
		if (this.readingText?.card === card) this.readingText = undefined;
		this.removeButton(card);
		this.clearPreview(card);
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
		win.addEventListener("pointerup", this.endPress, true);
		win.addEventListener("pointercancel", this.endPress, true);
		win.addEventListener("blur", this.endPress);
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
		this.win?.removeEventListener("pointerup", this.endPress, true);
		this.win?.removeEventListener("pointercancel", this.endPress, true);
		this.win?.removeEventListener("blur", this.endPress);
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
		for (const { target, type } of records) {
			const element = target.nodeType === 1 ? target as Element : target.parentElement;
			const content = element?.closest<HTMLElement>(".knomo-card-content");
			const card = content && this.cards.get(content);
			if (card?.ready) {
				if (card.preview && type !== "attributes") card.textChanged = true;
				this.pending.add(card);
			}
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
		// 续读文字失焦会触发重测。按下到松开期间保留原按钮，否则浏览器会取消 click。
		const cards = [...this.pending].filter(card => card !== this.pressed?.card);
		for (const card of cards) this.pending.delete(card);
		const point = this.readingText;
		const reflow = point && cards.includes(point.card) && this.sizeChanged(point.card)
			&& point.card.content.contains(point.node) && !this.hasPendingScrollRestore();
		this.captureReading();
		const held = new Map<HTMLElement, { hadHold: boolean; value: string }>();
		try {
			const measurable = cards.filter(card => {
				if (!card.ready || this.cards.get(card.content) !== card || !root.contains(card.content)
					|| card.content.closest("[data-knomo-readonly-transition]")) return false;
				const active = card.content.ownerDocument.activeElement;
				card.waitingForBlur = active !== card.button && card.content.contains(active);
				if (card !== collapse && hasSelectedText(card.content)) this.selected.add(card);
				else this.selected.delete(card);
				if (!card.waitingForBlur && !this.selected.has(card)) return true;
				this.recordSize(card);
				return false;
			});
			const focused = measurable.find(card => card.button === win.document.activeElement);
			// 在移走按钮前撑住展开卡，避免末屏被截短。
			const heights = measurable.flatMap(card => {
				const body = card.content.parentElement;
				return body && this.expanded.has(card.key) ? [{ body, height: body.getBoundingClientRect().height }] : [];
			});
			for (const { body, height } of heights) {
				held.set(body, {
					hadHold: body.hasAttribute("data-knomo-fold-hold"),
					value: body.style.getPropertyValue("--knomo-fold-hold-height"),
				});
				body.setAttribute("data-knomo-fold-hold", "");
				body.setCssProps({ "--knomo-fold-hold-height": `${height}px` });
			}
			for (const card of measurable) {
				card.button?.remove();
				this.clearPreview(card);
			}
			const plans = measurable.map(card => {
				const content = card.content;
				const bounds = content.getBoundingClientRect();
				const line = readingLineHeight(win.getComputedStyle(content));
				const plan = bounds.width > 0 && line > 0 && bounds.height > PREVIEW_LINES * line
					? findMemoCardPreview(content, line) : undefined;
				const expanded = this.expanded.has(card.key);
				const end = expanded && plan ? lastInlineTarget(content) : undefined;
				return { card, bounds, line, plan, expanded, end };
			});
			for (const { card, plan } of plans) {
				if (!plan) continue;
				this.showButton(card, false);
				this.applyPreview(card, plan);
			}
			const trials = plans.map(({ card, plan }) => {
				if (!plan || !card.button) return;
				const paragraph = card.excerpt ?? lastInlineTarget(card.content, plan);
				if (!paragraph) return { below: plan };
				if (!plan.excerpt) return { below: plan, inline: plan, paragraph };
				const text = paragraph.firstChild as Text;
				const right = paragraph.getBoundingClientRect().right - paragraph.lastElementChild!.getBoundingClientRect().width;
				const below = plan.excerpt.fit(text, right);
				const inline = plan.excerpt.fit(text, right - card.button.getBoundingClientRect().width - 5);
				return { paragraph, below: below && { ...plan, excerpt: below }, inline: inline && { ...plan, excerpt: inline } };
			});
			for (const [i, trial] of trials.entries()) {
				if (!trial) continue;
				const card = plans[i].card;
				if (trial.inline && trial.paragraph) {
					this.setExcerpt(card, trial.inline);
					trial.paragraph.append(card.button!);
				} else if (trial.below) this.setExcerpt(card, trial.below);
			}
			const valid = (i: number, inline: boolean) => {
				const { card, bounds, line } = plans[i];
				const trial = trials[i];
				if (!trial || !(inline ? trial.inline : trial.below) || !card.button) return false;
				const button = card.button.getBoundingClientRect();
				const body = card.content.getBoundingClientRect();
				return fitsPreview(line, bounds.height, body.height, foldFootprint(body, button), inline)
					&& (!inline || sameLine(trial.paragraph!, button));
			};
			const accepted = trials.map((trial, i) => valid(i, !!trial?.inline));
			const retry = trials.flatMap((trial, i) => trial?.inline && trial.below && !accepted[i] ? [i] : []);
			for (const i of retry) {
				const { card } = plans[i];
				card.content.after(card.button!);
				this.setExcerpt(card, trials[i]!.below!);
			}
			for (const i of retry) accepted[i] = valid(i, false);
			for (const [i, { card, expanded, end }] of plans.entries()) {
				if (!accepted[i]) {
					this.removeButton(card);
					this.clearPreview(card);
				} else if (expanded) {
					card.button?.remove();
					this.clearPreview(card);
					this.showButton(card, true, end);
				}
			}
			if (focused && win.document.activeElement === win.document.body) {
				if (focused.button) focused.button.focus({ preventScroll: true });
				else focusMemoReadingTarget(focused.content);
			}
			for (const { card } of plans) this.recordSize(card);
		} finally {
			for (const [body, previous] of held) {
				if (previous.value) body.setCssProps({ "--knomo-fold-hold-height": previous.value });
				else body.style.removeProperty("--knomo-fold-hold-height");
				if (!previous.hadHold) body.removeAttribute("data-knomo-fold-hold");
			}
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
			const dots = excerpt.ownerDocument.createElement("span");
			dots.className = "knomo-fold-ellipsis";
			dots.setAttribute("aria-hidden", "true");
			dots.textContent = "…";
			excerpt.append(dots);
			preview.hidden[0].before(excerpt);
			card.excerpt = excerpt;
		}
	}

	private setExcerpt(card: FoldCard, preview: MemoCardPreview): void {
		if (!card.excerpt || !preview.excerpt) return;
		card.preview = preview;
		const { text } = preview.excerpt;
		card.excerpt.firstChild!.textContent = text;
		card.excerpt.querySelector(".knomo-fold-ellipsis")!.textContent = /(?:…|\.{3})$/u.test(text) ? "" : "…";
	}

	private clearPreview(card: FoldCard): void {
		for (const block of card.preview?.hidden ?? []) block.removeAttribute(FOLD_HIDDEN);
		card.preview = undefined;
		card.textChanged = false;
		card.excerpt?.remove();
		card.excerpt = undefined;
	}

	private showButton(card: FoldCard, expanded: boolean, paragraph?: HTMLElement): void {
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
			button.addEventListener("pointerdown", event => {
				if (event.isPrimary && event.button === 0) this.pressed = { card, pointerId: event.pointerId };
			});
			button.addEventListener("click", event => this.toggle(card, isKeyboardActivation(event)));
			card.button = button;
		}
		card.button.textContent = expanded ? t("card.fold.collapse") : t("card.fold.expand");
		card.button.setAttribute("aria-expanded", String(expanded));
		if (paragraph) {
			paragraph.append(card.button);
			if (!paragraph.closest("li") || sameLine(paragraph, card.button.getBoundingClientRect())) return;
		}
		card.content.after(card.button);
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
		this.onMutations(this.mutations?.takeRecords() ?? []);
		const focused = card.content.ownerDocument.activeElement === card.button;
		this.cancelReading();
		root.classList.add("knomo-fold-layout");
		const preview = card.preview;
		if (preview) {
			const excerpt = preview.excerpt;
			const text = card.excerpt?.firstChild as Text | undefined;
			const before = text && textRect(text, text.length, true)?.bottom;
			const stale = card.textChanged || !card.content.contains(preview.next)
				|| (excerpt && (!card.content.contains(excerpt.end.node) || !card.content.contains(excerpt.next.node)
					|| excerpt.next.offset >= excerpt.next.node.length));
			card.button.remove();
			this.clearPreview(card);
			if (stale) {
				this.removeButton(card);
				if (focused) focusMemoReadingTarget(card.content);
				this.schedule(card);
				root.classList.remove("knomo-fold-layout");
				return;
			}
			this.expanded.add(card.key);
			this.showButton(card, true, lastInlineTarget(card.content));
			let next = preview.next.getBoundingClientRect();
			if (excerpt && before !== undefined) {
				const end = textRect(excerpt.end.node, excerpt.end.offset, true);
				if (end) root.scrollTop += end.bottom - before;
				next = textRect(excerpt.next.node, excerpt.next.offset) ?? next;
			}
			if (keyboard || focused) {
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
				focusForNavigation(card.button, keyboard);
				const bounds = card.button.getBoundingClientRect();
				revealInList(root, bounds.top, bounds.bottom);
			}
		}
		this.mutations?.takeRecords();
		root.classList.remove("knomo-fold-layout");
	}
}

function sameLine(paragraph: HTMLElement, button: DOMRect): boolean {
	const bounds = paragraph.getBoundingClientRect();
	if (button.right > bounds.right + 0.5 || button.left < bounds.left - 0.5 || paragraph.scrollWidth > paragraph.clientWidth + 1) return false;
	const walker = paragraph.ownerDocument.createTreeWalker(paragraph, 4);
	let last: Text | undefined;
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (node.textContent?.trim() && !node.parentElement?.closest("button, .knomo-fold-ellipsis")) last = node as Text;
	}
	const rect = last && textRect(last, last.data.trimEnd().length, true);
	return !!rect && rect.right <= button.left + 0.5 && rect.top < button.bottom && rect.bottom > button.top;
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
