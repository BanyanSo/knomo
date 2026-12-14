import { t } from "../i18n";
import type { MemoViewItem } from "../types/memoView";
import { FOLD_CLIPPED, FOLD_CONTINUATION, FOLD_CONTROL, FOLD_EXCERPT, FOLD_HIDDEN, PREVIEW_LINES, findClippedPreview, fitsPreview, foldFootprint, lastInlineTarget, findMemoCardPreview, readingLineHeight, type ExcerptPosition, type MemoCardPreview, type TextPosition } from "./MemoCardFoldPreview";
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
	controlHost?: HTMLElement;
	inlineExpandedHost?: HTMLElement;
	preview?: MemoCardPreview;
	excerpt?: HTMLElement;
	clippedControls?: Array<{ element: HTMLElement; tabIndex: string | null; ariaHidden: string | null }>;
}

const CLIPPED_FOCUSABLE = "a[href], button, input, select, textarea, summary, [tabindex], [contenteditable]";
const FOLD_HAS_CONTROL = "data-knomo-fold-has-control";
const FOLD_INLINE_EXPANDED = "data-knomo-fold-inline-expanded";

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
				this.clearButtonHostState(card);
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
				if (plan.clip) return { below: plan };
				const paragraph = card.excerpt ?? lastInlineTarget(card.content, plan);
				if (!paragraph) return { below: plan };
				if (!plan.excerpt) return { below: plan, inline: plan, paragraph };
				const dots = paragraph.querySelector<HTMLElement>(".knomo-fold-ellipsis");
				const right = paragraph.getBoundingClientRect().right - (dots?.getBoundingClientRect().width ?? 0);
				const below = plan.excerpt.fit(paragraph, right, true);
				const inline = plan.excerpt.fit(paragraph, right - card.button.getBoundingClientRect().width - 5, false);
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
			// 若第 1/2 层结构化切分未通过（如摘录拟合失败），降级尝试第 3 层安全视觉裁剪兜底。
			const clipFallback = plans.flatMap(({ card, bounds, line, plan }, i) =>
				plan && !plan.clip && !accepted[i] && bounds.height > (PREVIEW_LINES + 1) * line && card.button ? [i] : []);
			for (const i of clipFallback) {
				const { card, bounds, line } = plans[i];
				card.button!.remove();
				this.clearButtonHostState(card);
				this.clearPreview(card);
				const clipped = findClippedPreview(card.content, line);
				if (!clipped) continue;
				this.showButton(card, false);
				this.applyPreview(card, clipped);
				const button = card.button!.getBoundingClientRect();
				const body = card.content.getBoundingClientRect();
				if (fitsPreview(line, bounds.height, body.height, foldFootprint(body, button), false)) {
					plans[i].plan = clipped;
					accepted[i] = true;
				}
			}
			for (const [i, { card, expanded, end }] of plans.entries()) {
				if (!accepted[i]) {
					this.removeButton(card);
					this.clearPreview(card);
				} else if (expanded) {
					card.button?.remove();
					this.clearButtonHostState(card);
					this.clearPreview(card);
					this.showButton(card, true, end);
				} else if (card.preview?.clip) {
					this.applyClippedFocusGuard(card);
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
		if (preview.clip) {
			card.content.setAttribute(FOLD_CLIPPED, "");
			card.content.setCssProps({ "--knomo-fold-clip-height": `${preview.clip.height}px` });
		}
		if (preview.excerpt) {
			const excerpt = card.content.createEl("p", { attr: { [FOLD_EXCERPT]: "" } });
			excerpt.append(preview.excerpt.clone());
			excerpt.createSpan({ cls: "knomo-fold-ellipsis", attr: { "aria-hidden": "true" }, text: "…" });
			preview.hidden[0].before(excerpt);
			card.excerpt = excerpt;
		}
	}

	private applyClippedFocusGuard(card: FoldCard): void {
		this.restoreClippedControls(card);
		const clipBottom = card.content.getBoundingClientRect().bottom;
		const saved: NonNullable<FoldCard["clippedControls"]> = [];
		for (const element of Array.from(card.content.querySelectorAll<HTMLElement>(CLIPPED_FOCUSABLE))) {
			if (element.closest(`[${FOLD_HIDDEN}]`)) continue;
			const rect = element.getBoundingClientRect();
			if (rect.width === 0 && rect.height === 0) continue;
			// 仅对几何位置完全处于裁剪线下方的可聚焦后代屏蔽 Tab 焦点与无障碍暴露。
			if (rect.top >= clipBottom - 1) {
				saved.push({
					element,
					tabIndex: element.getAttribute("tabindex"),
					ariaHidden: element.getAttribute("aria-hidden"),
				});
				element.setAttribute("tabindex", "-1");
				element.setAttribute("aria-hidden", "true");
			}
		}
		if (saved.length > 0) card.clippedControls = saved;
	}

	private restoreClippedControls(card: FoldCard): void {
		if (!card.clippedControls) return;
		for (const { element, tabIndex, ariaHidden } of card.clippedControls) {
			if (tabIndex === null) element.removeAttribute("tabindex");
			else element.setAttribute("tabindex", tabIndex);
			if (ariaHidden === null) element.removeAttribute("aria-hidden");
			else element.setAttribute("aria-hidden", ariaHidden);
		}
		card.clippedControls = undefined;
	}

	private setExcerpt(card: FoldCard, preview: MemoCardPreview): void {
		const excerpt = card.excerpt;
		if (!excerpt || !preview.excerpt) return;
		card.preview = preview;
		const text = /(?:…|\.{3})$/u.test(preview.excerpt.text) ? "" : "…";
		const dots = excerpt.querySelector<HTMLElement>(".knomo-fold-ellipsis");
		excerpt.replaceChildren(preview.excerpt.clone());
		if (dots) {
			dots.textContent = text;
			excerpt.append(dots);
		} else {
			excerpt.createSpan({ cls: "knomo-fold-ellipsis", attr: { "aria-hidden": "true" }, text });
		}
	}

	private clearPreview(card: FoldCard): void {
		this.restoreClippedControls(card);
		card.content.removeAttribute(FOLD_CLIPPED);
		card.content.style.removeProperty("--knomo-fold-clip-height");
		for (const block of card.preview?.hidden ?? []) block.removeAttribute(FOLD_HIDDEN);
		card.preview = undefined;
		card.textChanged = false;
		card.excerpt?.remove();
		card.excerpt = undefined;
	}

	private clearButtonHostState(card: FoldCard): void {
		card.controlHost?.removeAttribute(FOLD_HAS_CONTROL);
		card.controlHost = undefined;
		card.inlineExpandedHost?.removeAttribute(FOLD_INLINE_EXPANDED);
		card.inlineExpandedHost = undefined;
	}

	private showButton(card: FoldCard, expanded: boolean, paragraph?: HTMLElement): void {
		const doc = card.content.ownerDocument;
		this.clearButtonHostState(card);
		if (!card.button) {
			const host = paragraph ?? card.content.parentElement ?? card.content;
			const button = host.createEl("button", { attr: { [FOLD_CONTROL]: "" } });
			button.type = "button";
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
		const body = card.content.parentElement ?? undefined;
		if (body) {
			body.setAttribute(FOLD_HAS_CONTROL, "");
			card.controlHost = body;
		}
		if (paragraph) {
			paragraph.append(card.button);
			if (!paragraph.closest("li") || sameLine(paragraph, card.button.getBoundingClientRect())) {
				if (expanded) {
					paragraph.setAttribute(FOLD_INLINE_EXPANDED, "");
					card.inlineExpandedHost = paragraph;
				}
				return;
			}
		}
		card.content.after(card.button);
	}

	private removeButton(card: FoldCard): void {
		this.clearButtonHostState(card);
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
			const clip = preview.clip;
			const before = card.excerpt ? lastVisibleRect(card.excerpt)?.bottom : undefined;
			const clipBottom = clip ? card.content.getBoundingClientRect().bottom : undefined;
			const stale = card.textChanged || !card.content.contains(preview.next)
				|| (clip && !card.content.contains(clip.overflowBlock))
				|| (excerpt && (positionStale(card.content, excerpt.end, false) || positionStale(card.content, excerpt.next, true)));
			card.button.remove();
			this.clearButtonHostState(card);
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
			if (clip && clipBottom !== undefined) {
				const overflowRect = clip.overflowBlock.getBoundingClientRect();
				if (preview.hidden.length > 0 && overflowRect.bottom <= clipBottom + 4) {
					const nextRect = preview.next.getBoundingClientRect();
					if (keyboard || focused) focusMemoReadingTarget(preview.next, keyboard);
					const firstLine = this.win ? readingLineHeight(this.win.getComputedStyle(preview.next)) : nextRect.height;
					revealInList(root, nextRect.top, nextRect.top + Math.min(nextRect.height, firstLine));
				} else {
					const target = findClippedContinuationTarget(clip.overflowBlock, clipBottom);
					if (keyboard || focused) focusMemoReadingTarget(target, keyboard);
					const targetRect = target.getBoundingClientRect();
					const revealTop = Math.max(clipBottom, targetRect.top);
					const firstLine = this.win ? readingLineHeight(this.win.getComputedStyle(target)) : 24;
					revealInList(root, revealTop, Math.min(Math.max(overflowRect.bottom, targetRect.bottom), revealTop + firstLine));
				}
			} else {
				let next = preview.next.getBoundingClientRect();
				if (excerpt && before !== undefined) {
					const end = excerptPositionRect(excerpt.end, true);
					if (end) root.scrollTop += end.bottom - before;
					next = excerptPositionRect(excerpt.next, false) ?? next;
				}
				if (keyboard || focused) {
					// 指针展开后按钮移到长文末尾，焦点也跟随续读起点。
					if (excerpt) {
						if (excerpt.next.kind === "text") focusExcerptContinuation(excerpt.next, keyboard);
						else focusMemoReadingTarget(excerpt.next.element, keyboard);
					} else focusMemoReadingTarget(preview.next, keyboard);
				}
				const firstLine = this.win ? readingLineHeight(this.win.getComputedStyle(preview.next)) : next.height;
				revealInList(root, next.top, next.top + Math.min(next.height, firstLine));
			}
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
	const rect = lastVisibleRect(paragraph);
	return !!rect && rect.right <= button.left + 0.5 && rect.top < button.bottom && rect.bottom > button.top;
}

const ATOMIC_VISIBLE = ".math, a.tag, span.tag, img, svg";

function lastVisibleRect(container: HTMLElement): DOMRect | undefined {
	let last: DOMRect | undefined;
	const walk = (parent: Node): void => {
		for (let child = parent.firstChild; child; child = child.nextSibling) {
			if (child.nodeType === 3) {
				const node = child as Text;
				if (!node.data.trim()) continue;
				const rect = textRect(node, node.data.trimEnd().length, true);
				if (rect) last = rect;
				continue;
			}
			if (child.nodeType !== 1) continue;
			const el = child as HTMLElement;
			if (el.hasAttribute(FOLD_CONTROL) || el.classList.contains("knomo-fold-ellipsis")) continue;
			if (el.matches(ATOMIC_VISIBLE)) {
				const rects = Array.from(el.getClientRects()).filter(r => r.width > 0 && r.height > 0);
				const rect = rects.length > 0 ? rects[rects.length - 1] : el.getBoundingClientRect();
				if (rect.width > 0 && rect.height > 0) last = rect;
				continue;
			}
			walk(el);
		}
	};
	walk(container);
	return last;
}

function positionStale(content: HTMLElement, pos: ExcerptPosition, requireFollowing: boolean): boolean {
	if (pos.kind === "element") return !content.contains(pos.element);
	return !content.contains(pos.node) || (requireFollowing ? pos.offset >= pos.node.length : pos.offset > pos.node.length);
}

function excerptPositionRect(pos: ExcerptPosition, previous = false): DOMRect | undefined {
	if (pos.kind === "text") return textRect(pos.node, pos.offset, previous);
	if (!pos.element.isConnected) return;
	const rects = Array.from(pos.element.getClientRects()).filter(r => r.width > 0 && r.height > 0);
	if (rects.length > 0) return previous ? rects[rects.length - 1] : rects[0];
	const rect = pos.element.getBoundingClientRect();
	return rect.width > 0 || rect.height > 0 ? rect : undefined;
}

function hasSelectedText(content: HTMLElement): boolean {
	const selection = content.ownerDocument.getSelection();
	return !!selection && !selection.isCollapsed && selection.containsNode(content, true);
}

function textRect(node: Text, offset: number, previous = false): DOMRect | undefined {
	if (!node.isConnected) return;
	const range = node.ownerDocument.createRange();
	range.setStart(node, Math.max(0, offset - Number(previous)));
	range.setEnd(node, Math.min(node.length, offset + Number(!previous)));
	return Array.from(range.getClientRects()).find(r => r.width > 0 || r.height > 0);
}

function focusExcerptContinuation({ node, offset }: TextPosition, keyboard: boolean): void {
	if (!node.isConnected || offset >= node.length || !node.parentElement) return;
	const tail = node.splitText(offset);
	const continuation = node.parentElement.createSpan({ attr: { [FOLD_CONTINUATION]: "" } });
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

function findClippedContinuationTarget(overflowBlock: HTMLElement, clipBottom: number): HTMLElement {
	const candidates = Array.from(overflowBlock.querySelectorAll<HTMLElement>("tr, li, p, blockquote, pre, h1, h2, h3, h4, h5, h6"));
	let spanning: HTMLElement | undefined;
	for (const element of candidates) {
		const rect = element.getBoundingClientRect();
		if (rect.height === 0 || rect.bottom <= clipBottom + 1) continue;
		if (rect.top >= clipBottom - 4) return element;
		spanning = element;
	}
	return spanning ?? overflowBlock;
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
