import { applyComposerEdit, type ComposerInput } from "./ComposerEditor";
import { registerComposerToolGesture } from "./ComposerToolGesture";
import { getSuggestionNavigationIndex, guardSuggestionTouchClickThrough, scrollSuggestionIntoView } from "./composerSuggestInteraction";
import { prepareFuzzySearch, renderResults } from "obsidian";
import type { App, SearchResult } from "obsidian";

import type { VaultTagIndex } from "../services/VaultTagIndex";
import { getTagQueryAtCursor, replaceTagQueryWithSuggestion, type TagQueryRange } from "../utils/composerInput";
import { normalizeTagKey } from "../utils/tags";
import { logContinuationFailure } from "../utils/continuationDiagnostics";
import {
	clamp,
	getDesktopSuggestionPosition,
	getTextareaCharacterRect,
	hasRoomForDesktopSuggestionRow,
	hasRoomForMobileSuggestionRow,
	isSuggestionRowVisible,
	mobileSuggestionPosition,
	suggestionHorizontalBounds,
	measureSuggestionContentHeight,
	measureSuggestionContentWidth,
} from "./composerSuggestPosition";

interface TagSuggestion {
	tag: string;
	key: string;
	result: SearchResult | null;
}

interface TagQueryContext {
	range: TagQueryRange;
	editor: ReturnType<ComposerInput["composer"]["capture"]>;
}

export class KnomoTagSuggest {
	private popoverRepositionFrameId: number | null = null;
	private popoverEl: HTMLElement | null = null;
	private listEl: HTMLElement | null = null;
	private suggestions: TagSuggestion[] = [];
	private selectedIndex = 0;
	private queryContext: TagQueryContext | null = null;
	private selectedByUser = false;
	private keyboardScrollTop: number | null = null;
	private popoverInteractive = false;
	private mousePosition: { x: number; y: number } | null = null;
	private calculated: { tags: readonly string[]; query: string; suggestions: TagSuggestion[] } | null = null;
	private requestGeneration = 0;
	private pendingRequest: number | null = null;
	private failedRevision: number | null = null;
	private readonly popoverId: string;
	private dismissed: ReturnType<ComposerInput["composer"]["capture"]> | null = null;
	private clearTouchClickGuard: (() => void) | null = null;
	private clearGesture: (() => void) | null = null;
	private releaseGlassSurface: (() => void) | null = null;
	private releaseCandidateSession: (() => void) | null = null;
	private lifecycleActive = false;
	private candidateSessionGeneration = 0;

	constructor(
		app: App,
		private readonly inputEl: ComposerInput,
		private readonly onInputChanged: () => void,
		private readonly vaultTagIndex: VaultTagIndex,
		private readonly registerGlassSurface?: (surface: HTMLElement) => () => void,
	) {
		void app;
		this.popoverId = `${inputEl.getAttribute("aria-labelledby") ?? "knomo-composer"}-tag-suggestions`;
	}

	open(): void { this.dismissed = null; this.failedRevision = null; this.refresh(); }
	close(): void {
		this.failedRevision = null;
		this.dismissed = this.inputEl.composer.capture();
		this.calculated = null;
		this.queryContext = null;
		this.selectedByUser = false;
		this.cancelRequest();
		this.stopCandidateSession();
		this.clearPopover();
	}
	private stopCandidateSession(): void {
		this.candidateSessionGeneration++;
		this.releaseCandidateSession?.();
		this.releaseCandidateSession = null;
	}
	private cancelRequest(): void {
		this.requestGeneration++;
		this.pendingRequest = null;
	}
	private clearPopover(): void {
		this.clearPopoverReposition();
		this.clearGesture?.();
		this.clearGesture = null;
		this.releaseGlassSurface?.();
		this.releaseGlassSurface = null;
		this.popoverEl?.remove();
		this.popoverEl = null;
		this.listEl = null;
		this.suggestions = [];
		this.keyboardScrollTop = null;
		this.popoverInteractive = false;
		this.syncAria(false);
	}
	openForCurrentTrigger(): void {
		this.dismissed = null;
		this.failedRevision = null;
		this.refresh();
	}
	private prepareSuggestions(): void {
		const snapshot = this.vaultTagIndex.getSnapshot();
		const status = snapshot.status;
		if (this.failedRevision === snapshot.revision) return;
		if (this.pendingRequest !== null || (status !== "idle" && status !== "building")) return;
		const generation = ++this.requestGeneration;
		this.pendingRequest = generation;
		const context = this.inputEl.composer.capture();
		void this.vaultTagIndex.ensureReady().then(() => {
			if (generation !== this.requestGeneration) return;
			this.pendingRequest = null;
			// 同一编辑会话允许继续输入；完成后读取当前查询，重置和销毁仍使等待失效。
			if (context.sameSession()) this.refresh();
		}).catch((error: unknown) => {
			if (generation !== this.requestGeneration) return;
			this.pendingRequest = null;
			// 意外构建失败保留可用列表与恢复订阅，避免 refresh 连续重试。
			this.failedRevision = this.vaultTagIndex.getSnapshot().revision;
			logContinuationFailure("tag-suggest", "ensure-ready", error, generation);
		});
	}
	refresh(): void {
		if (this.inputEl.composer.readOnly) { this.close(); return; }
		if (this.inputEl.composer.composing) { this.close(); return; }
		if (!this.inputEl.contains(this.inputEl.ownerDocument.activeElement)) { this.close(); return; }
		const current = this.inputEl.composer.capture();
		if (this.dismissed?.valid() && this.dismissed.anchor === current.anchor && this.dismissed.head === current.head) return;
		this.dismissed = null;
		const range = this.getCurrentQuery();
		if (range === null) {
			this.failedRevision = null;
			this.calculated = null;
			this.queryContext = null;
			this.selectedByUser = false;
			this.cancelRequest();
			this.stopCandidateSession();
			this.clearPopover();
			return;
		}
		const sameQuery = this.matchesQuery(this.queryContext, range);
		const sameText = this.queryContext?.range.query === range.query;
		if (!sameQuery || !this.queryContext?.editor.valid()) this.queryContext = { range, editor: current };
		if (this.lifecycleActive && this.releaseCandidateSession === null) {
			const context = this.inputEl.composer.capture();
			const generation = this.candidateSessionGeneration;
			this.releaseCandidateSession = this.vaultTagIndex.watchSuggestions(() => {
				if (!this.lifecycleActive || generation !== this.candidateSessionGeneration) return;
				if (context.sameSession()) this.refresh();
				else this.close();
			}, this.inputEl.ownerDocument);
		}
		this.prepareSuggestions();
		const selected = sameQuery && this.selectedByUser ? this.suggestions[this.selectedIndex]?.key : undefined;
		const suggestions = this.getSuggestions(range.query);
		const retained = selected === undefined ? -1 : suggestions.findIndex(suggestion => suggestion.key === selected);
		this.selectedByUser = retained !== -1;
		const scrollTop = sameQuery ? this.listEl?.scrollTop ?? 0 : 0;
		const followKeyboard = sameQuery && this.keyboardScrollTop === scrollTop;
		// 相同查询的宿主高亮只依赖展示名。移动到同名标签时可复用行，但要重置选择和视野。
		if (this.listEl && (suggestions === this.suggestions || sameText && suggestions.length === this.suggestions.length
				&& suggestions.every((suggestion, index) => suggestion.tag === this.suggestions[index].tag))) {
			this.suggestions = suggestions;
			this.setSelectedIndex(Math.max(0, retained), false);
			if (this.popoverInteractive) this.syncAria(true);
			if (!followKeyboard) this.keyboardScrollTop = null;
			if (!sameQuery) this.listEl.scrollTop = 0;
			this.queuePopoverReposition();
			return;
		}
		this.clearPopover();
		if (!suggestions.length) return;
		this.suggestions = suggestions;
		this.selectedIndex = Math.max(0, retained);
		const mobile = this.inputEl.closest(".knomo-mobile-composer-layer") !== null;
		this.popoverInteractive = false;
		const container = this.inputEl.ownerDocument.body.createDiv({
			cls: `suggestion-container knomo-tag-suggest-popover knomo-tag-suggest-positioning knomo-native-suggest${mobile ? " knomo-tag-suggest-mobile knomo-suggest-mobile" : ""}`,
		});
		this.popoverEl = container;
		this.releaseGlassSurface = this.registerGlassSurface?.(container) ?? null;
		container.id = this.popoverId;
		container.setAttribute("role", "listbox");
		const list = this.listEl = container.createDiv({ cls: "suggestion knomo-suggest-list" });
		// 与工具栏共用触摸手势：松手点选、滑动/取消不选，阻止兼容鼠标事件夺走焦点。
		this.clearGesture = registerComposerToolGesture(container, (action, event) => {
			if (this.popoverEl !== container) return;
			if (event.type === "pointerup" || event.type === "touchend") {
				event.stopImmediatePropagation();
				this.guardTouchClick(event, container);
			}
			this.confirmSuggestion(action);
		}, {
			scrollElement: list,
			validateMousePress: true,
			onInterruptedTouch: event => this.guardTouchClick(event, container),
			capture: () => {
				const context = this.queryContext;
				const canStart = this.getConfirmableRange(context) !== null;
				return () => canStart && this.popoverEl === container && this.getConfirmableRange(context) !== null;
			},
		});
		const rows: HTMLElement[] = [];
		for (const [index, suggestion] of suggestions.entries()) {
			const item = list.createDiv({
				cls: index === this.selectedIndex ? "suggestion-item is-selected" : "suggestion-item",
			});
			rows.push(item);
			item.setAttribute("role", "option");
			item.setAttribute("data-action", suggestion.key);
			item.id = `${this.popoverId}-${index}`;
			item.setAttribute("aria-selected", String(index === this.selectedIndex));
			const label = mobile ? item.createSpan() : item;
			this.renderSuggestion(suggestion, label);
		}
		list.addEventListener("pointermove", event => {
			if (event.pointerType !== "mouse" || this.listEl !== list) return;
			const previous = this.mousePosition;
			this.mousePosition = { x: event.clientX, y: event.clientY };
			if (previous?.x === event.clientX && previous.y === event.clientY) return;
			const target = event.target as Element;
			const row = target.closest<HTMLElement>(".suggestion-item");
			if (!row || row === rows[this.selectedIndex]) return;
			const index = rows.indexOf(row);
			if (index < 0) return;
			this.selectedByUser = true;
			this.keyboardScrollTop = null;
			this.setSelectedIndex(index, false);
		});
		list.addEventListener("scroll", () => {
			// 程序滚动也会异步派发 scroll；只有离开记录的位置才结束键盘跟随。
			if (this.listEl === list && this.keyboardScrollTop !== null && list.scrollTop !== this.keyboardScrollTop) {
				this.keyboardScrollTop = null;
			}
		});
		list.scrollTop = scrollTop;
		if (followKeyboard) this.keyboardScrollTop = list.scrollTop;
		this.queuePopoverReposition();
	}

	private guardTouchClick(event: MouseEvent | TouchEvent, container: HTMLElement): void {
		this.clearTouchClickGuard?.();
		this.clearTouchClickGuard = guardSuggestionTouchClickThrough(event, container, () => { this.clearTouchClickGuard = null; });
	}

	private getCurrentQuery(): TagQueryRange | null {
		const { composer, value } = this.inputEl;
		const selection = composer.view.state.selection;
		if (selection.ranges.length !== 1) return null;
		return getTagQueryAtCursor(value, selection.main.from, selection.main.to);
	}

	private matchesQuery(context: TagQueryContext | null, range: TagQueryRange): boolean {
		return context !== null && context.editor.sameSession() && context.range.from === range.from
			&& context.range.to === range.to && context.range.query === range.query;
	}

	private getConfirmableRange(context: TagQueryContext | null): TagQueryRange | null {
		const { composer, ownerDocument } = this.inputEl;
		if (this.inputEl.closest(".is-height-dragging") || !context || context !== this.queryContext || !context.editor.valid() || !this.popoverInteractive
			|| composer.readOnly || composer.composing || !this.inputEl.contains(ownerDocument.activeElement)) return null;
		const range = this.getCurrentQuery();
		return range && this.matchesQuery(context, range) ? range : null;
	}
	registerLifecycle(): () => void {
		this.lifecycleActive = true;
		const keydown = (event: KeyboardEvent) => { this.handleKeydown(event); };
		const keyup = (event: KeyboardEvent) => { if (!(event.ctrlKey || event.metaKey)) this.refresh(); };
		const close = () => this.close();
		const reset = () => { this.clearTouchClickGuard?.(); this.close(); };
		const selectionChanged = (event: HTMLElementEventMap["composer-transactions"]) => {
			if (event.detail.some(tr => tr.docChanged)) return;
			if (event.detail.some(tr => tr.selection && !tr.startState.selection.eq(tr.state.selection))
				|| this.inputEl.composer.readOnly && this.queryContext) this.refresh();
		};
		const reposition = () => { if (this.popoverEl) this.queuePopoverReposition(); };
		const win = this.inputEl.ownerDocument.defaultView;
		const viewport = win?.visualViewport;
		const editorScroll = this.inputEl.composer.view.scrollDOM;
		this.inputEl.addEventListener("keydown", keydown, true);
		this.inputEl.addEventListener("keyup", keyup);
		this.inputEl.addEventListener("blur", close);
		this.inputEl.addEventListener("compositionstart", close);
		this.inputEl.addEventListener("composer-reset", reset);
		this.inputEl.addEventListener("composer-transactions", selectionChanged);
		editorScroll.addEventListener("scroll", reposition);
		win?.addEventListener("resize", reposition);
		viewport?.addEventListener("resize", reposition);
		viewport?.addEventListener("scroll", reposition);
		return () => {
			this.lifecycleActive = false;
			this.inputEl.removeEventListener("keydown", keydown, true);
			this.inputEl.removeEventListener("keyup", keyup);
			this.inputEl.removeEventListener("blur", close);
			this.inputEl.removeEventListener("compositionstart", close);
			this.inputEl.removeEventListener("composer-reset", reset);
			this.inputEl.removeEventListener("composer-transactions", selectionChanged);
			editorScroll.removeEventListener("scroll", reposition);
			win?.removeEventListener("resize", reposition);
			viewport?.removeEventListener("resize", reposition);
			viewport?.removeEventListener("scroll", reposition);
			this.clearTouchClickGuard?.();
			this.close();
		};
	}
	handleKeydown(event: KeyboardEvent): boolean {
		if (event.isComposing || event.keyCode === 229 || this.inputEl.composer.composing || this.inputEl.composer.readOnly) return false;
		const modified = event.ctrlKey || event.metaKey || event.altKey || event.shiftKey;
		if (event.key === "Escape" && !modified && this.queryContext && (this.listEl || this.pendingRequest !== null)) {
			event.preventDefault(); event.stopImmediatePropagation(); this.close(); return true;
		}
		const list = this.listEl;
		if (!list) return false;
		const confirming = event.key === "Enter" || event.key === "Tab";
		if (confirming && modified) return false;
		let nextIndex = confirming ? null : getSuggestionNavigationIndex(event, this.selectedIndex, list);
		if (!confirming && nextIndex === null) return false;
		const context = this.queryContext;
		// 快照更新可能重建列表，先刷新，再检查新列表能否确认。
		if (confirming && this.calculated?.tags !== this.vaultTagIndex.getSnapshot().suggestions) this.refresh();
		if (!this.listEl) return false;
		if (this.popoverRepositionFrameId !== null || !this.popoverInteractive) {
			this.clearPopoverReposition();
			this.repositionPopover();
			if (!this.listEl) return false;
			if (!confirming) nextIndex = getSuggestionNavigationIndex(event, this.selectedIndex, this.listEl);
		}
		if (!this.getConfirmableRange(context)) return false;
		event.preventDefault(); event.stopImmediatePropagation();
		if (confirming) {
			if (this.canConfirmSelectedRow()) {
				this.confirmSuggestion(this.suggestions[this.selectedIndex].key, event.key === "Tab");
			}
		} else {
			this.selectedByUser = true;
			this.setSelectedIndex(nextIndex!, true);
		}
		return true;
	}
	private canConfirmSelectedRow(): boolean {
		if (!this.listEl || this.selectedIndex < 0 || this.selectedIndex >= this.suggestions.length) {
			return false;
		}
		const selectedRow = this.listEl.children[this.selectedIndex] as HTMLElement | undefined;
		return isSuggestionRowVisible(this.listEl, selectedRow);
	}
	private setSelectedIndex(index: number, scroll: boolean): void {
		const list = this.listEl;
		if (!list) return;
		const item = list.children[index] as HTMLElement | undefined;
		if (!item) return;
		if (index !== this.selectedIndex) {
			const previous = list.children[this.selectedIndex];
			previous.classList.remove("is-selected");
			previous.setAttribute("aria-selected", "false");
			item.classList.add("is-selected");
			item.setAttribute("aria-selected", "true");
			this.selectedIndex = index;
			if (this.popoverInteractive && this.inputEl.getAttribute("aria-controls") === this.popoverId && item.isConnected) {
				this.inputEl.setAttribute("aria-activedescendant", item.id);
			}
		}
		if (scroll) {
			scrollSuggestionIntoView(list, item);
			this.keyboardScrollTop = list.scrollTop;
		}
	}
	private getSuggestions(query: string): TagSuggestion[] {
		const tags = this.vaultTagIndex.getSnapshot().suggestions;
		if (this.calculated?.tags === tags && this.calculated.query === query) {
			return this.calculated.suggestions;
		}
		const suggestions = query.length === 0
			? tags.map(tag => ({ tag, key: normalizeTagKey(tag), result: null }))
			: this.getFuzzySuggestions(tags, query);
		// 只保留当前查询，空结果也复用；关闭与 trigger 失效时释放。
		this.calculated = { tags, query, suggestions };
		return suggestions;
	}

	private renderSuggestion(value: TagSuggestion, el: HTMLElement): void {
		if (!value.result?.matches?.length) {
			el.setText(value.tag);
			return;
		}
		renderResults(el, value.tag, value.result);
	}

	private confirmSuggestion(key: string, completing = false): void {
		const range = this.getConfirmableRange(this.queryContext);
		if (!range) return;
		// 松手时重新查找按下的规范键，并使用此刻快照中的展示名。
		const value = this.getSuggestions(range.query).find(suggestion => suggestion.key === key);
		if (!value) { this.refresh(); return; }
		const replacement = `#${value.tag.replace(/^#/, "")}`;
		const next = completing ? {
			value: `${this.inputEl.value.slice(0, range.from)}${replacement}${this.inputEl.value.slice(range.to)}`,
			cursor: range.from + replacement.length,
		} : replaceTagQueryWithSuggestion(this.inputEl.value, range, value.tag);
		if (!applyComposerEdit(this.inputEl, next.value, next.cursor)) return;
		this.inputEl.composer.view.focus();
		this.onInputChanged();
		if (completing) this.refresh();
		else this.close();
	}

	private syncAria(visible: boolean): void {
		if (visible && this.popoverEl?.isConnected && this.listEl) {
			const selected = this.listEl.children[this.selectedIndex] as HTMLElement | undefined;
			if (selected?.isConnected) {
				this.inputEl.setAttribute("aria-controls", this.popoverId);
				this.inputEl.setAttribute("aria-expanded", "true");
				this.inputEl.setAttribute("aria-activedescendant", selected.id);
				return;
			}
		}
		if (this.inputEl.getAttribute("aria-controls") === this.popoverId) {
			this.inputEl.removeAttribute("aria-controls");
			this.inputEl.setAttribute("aria-expanded", "false");
			this.inputEl.removeAttribute("aria-activedescendant");
		}
	}

	private setPopoverVisible(container: HTMLElement, _list: HTMLElement, visible: boolean): void {
		this.popoverInteractive = visible;
		container.classList.toggle("knomo-tag-suggest-positioning", !visible);
		this.syncAria(visible);
	}

	private getFuzzySuggestions(tags: readonly string[], query: string): TagSuggestion[] {
		const search = prepareFuzzySearch(query);
		const queryKey = normalizeTagKey(query);
		const exact: TagSuggestion[] = [];
		const prefixes: TagSuggestion[] = [];
		const fuzzy: TagSuggestion[] = [];
		for (const tag of tags) {
			const key = normalizeTagKey(tag);
			const result = search(tag);
			if (key === queryKey) exact.push({ tag, key, result });
			else if (key.startsWith(queryKey)) prefixes.push({ tag, key, result });
			else if (result !== null) fuzzy.push({ tag, key, result });
		}
		// 稳定排序保留同分项的快照顺序，未评分的候选留在同级末尾。
		const byScore = (a: TagSuggestion, b: TagSuggestion) =>
			(b.result?.score ?? -Infinity) - (a.result?.score ?? -Infinity);
		return exact.concat(prefixes.sort(byScore), fuzzy.sort(byScore));
	}

	repositionMobile(): void {
		if (this.popoverEl) this.queuePopoverReposition();
	}

	private queuePopoverReposition(): void {
		const win = this.inputEl.ownerDocument.defaultView;
		if (win === null) {
			this.repositionPopover();
			return;
		}
		if (this.popoverRepositionFrameId !== null) {
			return;
		}
		this.popoverRepositionFrameId = win.requestAnimationFrame(() => {
			this.popoverRepositionFrameId = null;
			this.repositionPopover();
		});
	}

	private repositionPopover(): void {
		const { popoverEl: container, listEl: list } = this;
		if (!container || !list) return;
		const mobile = container.classList.contains("knomo-tag-suggest-mobile");
		const range = this.getCurrentQuery();
		if (!range) {
			this.close();
			return;
		}
		const anchor = getTextareaCharacterRect(this.inputEl, range.to);
		if (!anchor) {
			this.setPopoverVisible(container, list, false);
			return;
		}
		const followKeyboard = this.keyboardScrollTop !== null && this.keyboardScrollTop === list.scrollTop;
		if (mobile) {
			const win = this.inputEl.ownerDocument.defaultView;
			const viewport = win?.visualViewport ?? null;
			const viewportTop = viewport ? Math.max(0, viewport.offsetTop) : 0;
			const inputRect = this.inputEl.getBoundingClientRect();
			const { left: viewportLeft, right: viewportRight } = suggestionHorizontalBounds(this.inputEl,
				viewport ? Math.max(0, viewport.offsetLeft) : 0,
				viewport ? viewport.offsetLeft + viewport.width : win?.innerWidth ?? this.inputEl.ownerDocument.documentElement.clientWidth);
			const viewportMargin = 12;
			const availableWidth = Math.max(0, viewportRight - viewportLeft - viewportMargin * 2);
			if (!availableWidth && this.inputEl.closest(".is-tablet-composer")) { this.setPopoverVisible(container, list, false); return; }
			const contentWidth = measureSuggestionContentWidth(this.inputEl, container, ".suggestion-item");
			const targetWidth = contentWidth > 0 ? contentWidth + 44 : inputRect.width - 24;
			const width = Math.max(0, Math.min(targetWidth, availableWidth));
			container.setCssProps({ "--knomo-suggest-width": `${Math.round(width)}px` });
			const contentHeight = measureSuggestionContentHeight(this.inputEl, container, ".suggestion-item");
			const selectedRow = (list.children[this.selectedIndex] ?? list.firstElementChild) as HTMLElement;
			const position = mobileSuggestionPosition(this.inputEl, anchor, contentHeight, viewportTop, selectedRow);
			if (!position) { this.setPopoverVisible(container, list, false); return; }
			const { top, maxHeight } = position;
			const minLeft = viewportLeft + viewportMargin;
			const maxLeft = Math.max(minLeft, viewportRight - viewportMargin - width);
			const left = clamp(anchor.left, minLeft, maxLeft);
			this.setPopoverOffsetPosition(container, left, top, width, maxHeight);
			const visible = hasRoomForMobileSuggestionRow(list, this.selectedIndex);
			this.setPopoverVisible(container, list, visible);
			if (visible && followKeyboard) this.setSelectedIndex(this.selectedIndex, true);
			return;
		}
		const scroll = this.inputEl.closest(".cm-scroller")?.getBoundingClientRect();
		if (scroll && scroll.height > 0 && (anchor.bottom < scroll.top || anchor.top > scroll.bottom)) {
			this.setPopoverVisible(container, list, false);
			return;
		}
		const win = this.inputEl.ownerDocument.defaultView;
		const viewport = win?.visualViewport ?? null;
		const viewportLeft = viewport ? Math.max(0, viewport.offsetLeft) : 0;
		const viewportRight = viewport
			? viewport.offsetLeft + viewport.width
			: win?.innerWidth ?? this.inputEl.ownerDocument.documentElement.clientWidth;
		const viewportMargin = 12;
		const availableWidth = Math.max(0, viewportRight - viewportLeft - viewportMargin * 2);
		const inputRect = this.inputEl.getBoundingClientRect();
		const contentWidth = measureSuggestionContentWidth(this.inputEl, container, ".suggestion-item", {
			includeScrollbarWidth: true,
			extraWidth: 12,
		});
		const targetWidth = contentWidth > 0 ? contentWidth : inputRect.width;
		const width = Math.max(0, Math.min(targetWidth, 320, availableWidth));
		const minLeft = viewportLeft + viewportMargin;
		const maxLeft = Math.max(minLeft, viewportRight - viewportMargin - width);
		const left = clamp(anchor.left, minLeft, maxLeft);
		container.setCssProps({ "--knomo-suggest-width": `${Math.round(width)}px` });
		const viewportTop = viewport ? Math.max(0, viewport.offsetTop) : 0;
		const viewportBottom = viewportTop + (viewport?.height ?? win?.innerHeight ?? this.inputEl.ownerDocument.documentElement.clientHeight);
		const position = getDesktopSuggestionPosition(anchor,
			measureSuggestionContentHeight(this.inputEl, container, ".suggestion-item"), viewportTop, viewportBottom);
		this.setPopoverOffsetPosition(container, left, position.top, width, position.maxHeight);
		const visible = hasRoomForDesktopSuggestionRow(container, list, this.selectedIndex, position.maxHeight, width);
		this.setPopoverVisible(container, list, visible);
		if (visible && followKeyboard) this.setSelectedIndex(this.selectedIndex, true);
	}

	private setPopoverOffsetPosition(container: HTMLElement, left: number, top: number, width: number, maxHeight: number): void {
		container.setCssProps({
			"--knomo-suggest-translate-x": "0px",
			"--knomo-suggest-translate-y": "0px",
		});
		const currentRect = container.getBoundingClientRect();
		container.setCssProps({
			"--knomo-suggest-translate-x": `${Math.round(left - currentRect.left)}px`,
			"--knomo-suggest-translate-y": `${Math.round(top - currentRect.top)}px`,
			"--knomo-suggest-width": `${Math.round(width)}px`,
			"--knomo-suggest-max-height": `${Math.round(maxHeight)}px`,
		});
	}

	private clearPopoverReposition(): void {
		const win = this.inputEl.ownerDocument.defaultView;
		if (win === null || this.popoverRepositionFrameId === null) {
			this.popoverRepositionFrameId = null;
			return;
		}
		win.cancelAnimationFrame(this.popoverRepositionFrameId);
		this.popoverRepositionFrameId = null;
	}
}
