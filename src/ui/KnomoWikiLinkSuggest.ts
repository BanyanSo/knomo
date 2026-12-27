import { applyComposerEdit, type ComposerInput } from "./ComposerEditor";
import { registerComposerToolGesture } from "./ComposerToolGesture";
import { getSuggestionNavigationIndex, guardSuggestionTouchClickThrough, scrollSuggestionIntoView } from "./composerSuggestInteraction";
import type { App, EventRef, TAbstractFile, TFile } from "obsidian";
import { isExternalFile } from "../utils/externalFile";

import {
	completeWikiLinkTriggerAtCursor,
	getWikiLinkFileSuggestions,
	getWikiLinkRangeAtCursor,
	isKnomoInternalWikiLinkCandidate,
	replaceWikiLinkRangeWithLinktext,
} from "../utils/wikiLinkInput";
import type { TextReplacement, WikiLinkRange, WikiLinkSuggestionMatch } from "../utils/wikiLinkInput";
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

interface KnomoWikiLinkSuggestOptions {
	listboxId: string;
	getSourcePath: () => string;
	onInputChanged: () => void;
	closeTagSuggest: () => void;
	registerVaultEvent: (eventRef: EventRef) => void;
	registerGlassSurface?: (surface: HTMLElement) => () => void;
}

type WikiLinkSuggestion = WikiLinkSuggestionMatch<TFile>;

interface WikiLinkQueryContext {
	from: number;
	to: number;
	query: string;
	editor: ReturnType<ComposerInput["composer"]["capture"]>;
}

const WIKI_LINK_SUGGESTION_LIMIT = 10;
const VIEWPORT_MARGIN = 12;

export class KnomoWikiLinkSuggest {
	private popoverInteractive = false;
	private filesSnapshot: TFile[] | null = null;
	private popoverEl: HTMLElement | null = null;
	private listEl: HTMLElement | null = null;
	private suggestions: WikiLinkSuggestion[] = [];
	private selectedIndex = 0;
	private selectedByUser = false;
	private mousePosition: { x: number; y: number } | null = null;
	private keyboardScrollTop: number | null = null;
	private composing = false;
	private repositionFrameId: number | null = null;
	private releaseGlassSurface: (() => void) | null = null;
	private clearGesture: (() => void) | null = null;
	private clearViewportListeners: (() => void) | null = null;
	private clearTouchClickGuard: (() => void) | null = null;
	private dismissed: ReturnType<ComposerInput["composer"]["capture"]> | null = null;
	private renderedQuery: string | null = null;
	private queryContext: WikiLinkQueryContext | null = null;
	private renderGeneration = 0;
	private computedQuery: string | null = null;
	private computedSuggestions: WikiLinkSuggestion[] = [];

	constructor(
		private readonly app: App,
		private readonly inputEl: ComposerInput,
		private readonly options: KnomoWikiLinkSuggestOptions,
	) {
		this.inputEl.setAttr("aria-autocomplete", "list");
		this.inputEl.setAttr("aria-haspopup", "listbox");
		if (!this.inputEl.getAttribute("aria-controls")) {
			this.inputEl.setAttr("aria-expanded", "false");
		}
		this.options.registerVaultEvent(this.app.vault.on("create", () => this.invalidateFiles()));
		this.options.registerVaultEvent(this.app.vault.on("delete", () => this.invalidateFiles()));
		this.options.registerVaultEvent(this.app.vault.on("rename", () => this.invalidateFiles()));
	}

	destroy(): void {
		this.clearTouchClickGuard?.();
		this.close();
		this.filesSnapshot = null;
		this.computedQuery = null;
		this.computedSuggestions = [];
		this.inputEl.removeAttribute("aria-autocomplete");
		this.inputEl.removeAttribute("aria-haspopup");
		if (!this.inputEl.getAttribute("aria-controls")) {
			this.inputEl.removeAttribute("aria-expanded");
		}
	}

	close(): void {
		this.dismissed = this.inputEl.composer.capture();
		this.clearReposition();
		this.clearViewportListeners?.();
		this.clearViewportListeners = null;
		this.clearGesture?.();
		this.clearGesture = null;
		this.releaseGlassSurface?.();
		this.releaseGlassSurface = null;
		this.popoverEl?.detach();
		this.popoverInteractive = false;
		this.popoverEl = null;
		this.listEl = null;
		this.renderedQuery = null;
		this.queryContext = null;
		this.renderGeneration++;
		this.suggestions = [];
		this.selectedIndex = 0;
		this.selectedByUser = false;
		this.mousePosition = null;
		this.keyboardScrollTop = null;
		this.syncAria(false);
	}

	handleBeforeInput(event: InputEvent): boolean {
		if (event.defaultPrevented || event.isComposing || this.composing) {
			return false;
		}
		if (event.inputType !== "insertText" || (event.data !== "[" && event.data !== "【")) {
			return false;
		}
		if (this.inputEl.selectionStart !== this.inputEl.selectionEnd) {
			return false;
		}
		const cursor = this.inputEl.selectionStart;
		const beforeChar = this.inputEl.value.charAt(cursor - 1);
		if (beforeChar !== event.data) {
			return false;
		}
		const nextValue = `${this.inputEl.value.slice(0, cursor)}${event.data}${this.inputEl.value.slice(cursor)}`;
		const patch = completeWikiLinkTriggerAtCursor(nextValue, cursor + event.data.length);
		if (patch === null) {
			return false;
		}
		event.preventDefault();
		this.applyPatch(patch);
		this.openForCurrentRange();
		return true;
	}

	handleInput(): boolean {
		if (this.composing) {
			return false;
		}
		const patch = completeWikiLinkTriggerAtCursor(this.inputEl.value, this.inputEl.selectionStart);
		if (patch !== null) {
			this.applyPatch(patch);
			this.openForCurrentRange();
			return true;
		}
		this.refreshForCursor();
		return false;
	}

	handleCompositionStart(): void {
		this.composing = true;
		this.close();
	}

	handleCompositionReset(): void {
		this.clearTouchClickGuard?.();
		this.composing = false;
		this.close();
	}

	handleCompositionEnd(): boolean {
		this.composing = false;
		const patch = completeWikiLinkTriggerAtCursor(this.inputEl.value, this.inputEl.selectionStart);
		if (patch !== null) {
			this.applyPatch(patch);
			this.openForCurrentRange();
			return true;
		}
		this.refreshForCursor();
		return false;
	}

	handleKeydown(event: KeyboardEvent): boolean {
		if (this.listEl === null || event.isComposing || this.composing || this.inputEl.composer.composing) {
			return false;
		}
		let nextIndex = getSuggestionNavigationIndex(event, this.selectedIndex, this.listEl);
		const confirming = event.key === "Enter" || event.key === "Tab";
		if ((event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) && nextIndex === null) return false;
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			event.stopImmediatePropagation();
			this.close();
			return true;
		}
		// 桌面与移动端在定位帧尚未执行、缩放或空间恢复后，均先同步完成定位再决定是否消费导航或确认键。
		if ((confirming || nextIndex !== null) && (this.repositionFrameId !== null || !this.popoverInteractive)) {
			this.clearReposition();
			this.repositionPopover();
			if (!this.listEl) return false;
			if (!confirming) nextIndex = getSuggestionNavigationIndex(event, this.selectedIndex, this.listEl);
		}
		if (!this.popoverInteractive || this.inputEl.closest(".is-height-dragging")) return false;
		if (this.suggestions.length === 0) {
			return false;
		}
		if (!this.getConfirmableRange(this.queryContext)) {
			if (this.getCurrentRange() === null) this.close();
			return false;
		}
		if (nextIndex !== null) {
			event.preventDefault();
			event.stopPropagation();
			event.stopImmediatePropagation();
			this.selectedByUser = true;
			this.setSelectedIndex(nextIndex, true);
			return true;
		}
		if (event.key === "Enter" || event.key === "Tab") {
			event.preventDefault();
			event.stopPropagation();
			event.stopImmediatePropagation();
			if (this.canConfirmSelectedRow()) {
				this.selectSuggestion(this.selectedIndex, event.key === "Tab");
			}
			return true;
		}
		return false;
	}

	openForCurrentRange(): void {
		this.dismissed = null;
		const range = this.getCurrentRange();
		if (range === null) {
			this.close();
			return;
		}
		const sameOccurrence = this.updateQueryContext(range, this.inputEl.composer.capture());
		this.options.closeTagSuggest();
		this.ensurePopover();
		this.refreshSuggestions(range.query, sameOccurrence);
	}

	refreshForCursor(): void {
		if (this.inputEl.composer.readOnly || this.composing || this.inputEl.composer.composing) { this.close(); return; }
		const current = this.inputEl.composer.capture();
		if (this.dismissed?.valid() && this.dismissed.anchor === current.anchor && this.dismissed.head === current.head) return;
		this.dismissed = null;
		const range = this.getCurrentRange();
		if (range === null) {
			this.close();
			return;
		}
		const sameOccurrence = this.updateQueryContext(range, current);
		this.options.closeTagSuggest();
		this.ensurePopover();
		this.refreshSuggestions(range.query, sameOccurrence);
	}

	isOpen(): boolean {
		return this.popoverEl !== null;
	}

	getSelectedIndex(): number {
		return this.selectedIndex;
	}

	getPopoverForTest(): HTMLElement | null {
		return this.popoverEl;
	}

	private refreshSuggestions(query: string, sameOccurrence: boolean): void {
		if (query !== this.computedQuery || this.filesSnapshot === null) {
			this.computedSuggestions = getWikiLinkFileSuggestions(this.getFilesSnapshot(), query, WIKI_LINK_SUGGESTION_LIMIT);
			this.computedQuery = query;
		}
		const suggestions = this.computedSuggestions;
		if (query === this.renderedQuery && suggestions.length === this.suggestions.length
			&& suggestions.every((suggestion, index) => suggestion.path === this.suggestions[index].path)) {
			this.suggestions = suggestions;
			if (!sameOccurrence && this.listEl) {
				this.selectedByUser = false;
				this.setSelectedIndex(0, false);
				this.listEl.scrollTop = 0;
				this.keyboardScrollTop = null;
			}
			this.queueReposition();
			return;
		}
		const hadRenderedSameOccurrence = sameOccurrence && query === this.renderedQuery && this.suggestions.length > 0;
		const previousSelectedPath = hadRenderedSameOccurrence && this.selectedIndex >= 0
			? this.suggestions[this.selectedIndex]?.path
			: undefined;
		const preservedScrollTop = sameOccurrence ? this.listEl?.scrollTop ?? 0 : 0;
		const followKeyboard = sameOccurrence && this.listEl !== null
			&& this.keyboardScrollTop !== null && this.keyboardScrollTop === preservedScrollTop;

		this.suggestions = suggestions;
		this.renderedQuery = query;
		if (this.suggestions.length === 0) {
			this.close();
			return;
		}
		if (hadRenderedSameOccurrence) {
			// 同一查询在原位刷新时保留原目标；原目标消失后置为未选中，阻止未经重新确认误插他项。
			const retained = previousSelectedPath === undefined
				? -1
				: suggestions.findIndex((suggestion) => suggestion.path === previousSelectedPath);
			if (retained !== -1) {
				this.selectedIndex = retained;
			} else {
				this.selectedIndex = -1;
				this.selectedByUser = false;
			}
		} else {
			this.selectedIndex = 0;
			this.selectedByUser = false;
		}
		this.renderSuggestions(preservedScrollTop, followKeyboard);
	}

	private renderSuggestions(scrollTop = 0, followKeyboard = false): void {
		const list = this.listEl;
		if (list === null) {
			return;
		}
		this.renderGeneration++;
		list.empty();
		for (const [index, suggestion] of this.suggestions.entries()) {
			const optionId = this.getOptionId(index);
			const item = list.createDiv({
				cls: "suggestion-item mod-complex knomo-link-suggest-item",
				attr: {
					id: optionId,
					role: "option",
					tabindex: "-1",
					"aria-selected": index === this.selectedIndex ? "true" : "false",
					"data-action": suggestion.path,
				},
			});
			const selected = index === this.selectedIndex;
			item.toggleClass("is-selected", selected);
			const content = item.createDiv({ cls: "suggestion-content" });
			content.createDiv({ cls: "suggestion-title knomo-link-suggest-title", text: suggestion.basename });
			if (suggestion.showPath) {
				content.createDiv({ cls: "suggestion-note knomo-link-suggest-path", text: suggestion.path });
			}
			item.addEventListener("pointermove", event => {
				if (event.pointerType !== "mouse") return;
				const previous = this.mousePosition;
				this.mousePosition = { x: event.clientX, y: event.clientY };
				if (previous?.x === event.clientX && previous.y === event.clientY) return;
				this.selectedByUser = true;
				this.keyboardScrollTop = null;
				this.setSelectedIndex(index, false);
			});
		}
		this.setPopoverVisible(false);
		list.scrollTop = scrollTop;
		this.keyboardScrollTop = followKeyboard ? list.scrollTop : null;
		this.queueReposition();
	}

	private setSelectedIndex(index: number, scroll: boolean): void {
		if (!this.listEl) return;
		this.selectedIndex = index;
		Array.from(this.listEl.children).forEach((child, childIndex) => {
			child.classList.toggle("is-selected", childIndex === index);
			child.setAttribute("aria-selected", String(childIndex === index));
		});
		const selected = this.listEl.children[index] as HTMLElement | undefined;
		if (this.popoverInteractive && this.inputEl.getAttribute("aria-controls") === this.options.listboxId && selected?.isConnected) {
			this.inputEl.setAttr("aria-activedescendant", selected.id || this.getOptionId(index));
		}
		if (scroll && selected) {
			scrollSuggestionIntoView(this.listEl, selected);
			this.keyboardScrollTop = this.listEl.scrollTop;
		}
	}

	private getCurrentRange(): WikiLinkRange | null {
		if (this.inputEl.selectionStart !== this.inputEl.selectionEnd) {
			return null;
		}
		return getWikiLinkRangeAtCursor(this.inputEl.value, this.inputEl.selectionStart);
	}

	private matchesQuery(context: WikiLinkQueryContext | null, range: WikiLinkRange): boolean {
		return context !== null && context.editor.valid()
			&& context.from === range.from && context.to === range.to && context.query === range.query;
	}

	private updateQueryContext(range: WikiLinkRange, editor: ReturnType<ComposerInput["composer"]["capture"]>): boolean {
		const sameOccurrence = this.matchesQuery(this.queryContext, range);
		if (!sameOccurrence) {
			this.queryContext = { from: range.from, to: range.to, query: range.query, editor };
		}
		return sameOccurrence;
	}

	private getConfirmableRange(context: WikiLinkQueryContext | null): WikiLinkRange | null {
		if (!this.popoverInteractive || this.inputEl.closest(".is-height-dragging")
			|| this.inputEl.composer.readOnly || this.inputEl.composer.composing || this.composing
			|| !context || context !== this.queryContext) {
			return null;
		}
		const range = this.getCurrentRange();
		if (range === null || range.query !== this.renderedQuery || !this.matchesQuery(context, range)) {
			return null;
		}
		return range;
	}

	private canConfirmSelectedRow(): boolean {
		if (!this.listEl || this.selectedIndex < 0 || this.selectedIndex >= this.suggestions.length) {
			return false;
		}
		const selectedRow = this.listEl.children[this.selectedIndex] as HTMLElement | undefined;
		return isSuggestionRowVisible(this.listEl, selectedRow);
	}

	private selectSuggestion(index: number, completing = false): void {
		const suggestion = this.suggestions[index];
		const selectedRow = this.listEl?.children[index] as HTMLElement | undefined;
		if (suggestion === undefined || selectedRow?.getAttribute("data-action") !== suggestion.path) {
			return;
		}
		this.confirmSuggestion(suggestion, completing);
	}

	private selectSuggestionByPath(path: string, completing = false): void {
		const suggestion = this.suggestions.find((item) => item.path === path);
		if (suggestion === undefined) {
			return;
		}
		this.confirmSuggestion(suggestion, completing);
	}

	private confirmSuggestion(suggestion: WikiLinkSuggestion, completing = false): void {
		const range = this.getConfirmableRange(this.queryContext);
		if (range === null) {
			if (this.getCurrentRange() === null || this.inputEl.selectionStart !== this.inputEl.selectionEnd) {
				this.close();
			}
			return;
		}
		const sourcePath = this.options.getSourcePath();
		const linktext = this.getSafeLinktext(suggestion, sourcePath);
		if (linktext === null) {
			this.invalidateFiles();
			return;
		}
		const patch = replaceWikiLinkRangeWithLinktext(this.inputEl.value, range, linktext);
		if (completing) patch.cursor -= 2;
		if (!this.applyPatch(patch)) return;
		if (completing) this.refreshForCursor();
		else this.close();
	}

	private getVaultFileByPath(path: string): TAbstractFile | null {
		const vault = this.app.vault;
		if (typeof vault.getAbstractFileByPath === "function") {
			const file = vault.getAbstractFileByPath(path);
			return isExternalFile(file) ? null : file;
		}
		return vault.getMarkdownFiles().find((file) => !isExternalFile(file) && file.path === path) ?? null;
	}

	private getSafeLinktext(suggestion: WikiLinkSuggestion, sourcePath: string): string | null {
		const { file, path: displayedPath } = suggestion;
		// 文件对象在重命名后会原地更新 path；必须同时核对展示路径、当前路径和 Vault 现存对象。
		if (isExternalFile(file) || file.path !== displayedPath || this.getVaultFileByPath(displayedPath) !== file) {
			return null;
		}
		const linktext = this.app.metadataCache.fileToLinktext(file, sourcePath, true);
		if (linktext.length === 0) {
			return null;
		}
		const rawResolved = this.app.metadataCache.getFirstLinkpathDest(linktext, sourcePath);
		const resolved = isExternalFile(rawResolved) ? null : rawResolved;
		if (resolved === file) {
			return linktext;
		}
		const fallback = displayedPath.replace(/\.md$/i, "");
		const rawFallbackResolved = fallback === linktext
			? rawResolved
			: this.app.metadataCache.getFirstLinkpathDest(fallback, sourcePath);
		const fallbackResolved = isExternalFile(rawFallbackResolved) ? null : rawFallbackResolved;
		if (fallbackResolved === file) {
			return fallback;
		}
		// 任一候选文本明确解析到别的文件（含库外文件）时拒绝插入；仅在目标文件仍在原路径且两次均未解析时保留兼容行为。
		if (rawResolved !== null || rawFallbackResolved !== null) {
			return null;
		}
		return linktext;
	}

	private applyPatch(patch: TextReplacement): boolean {
		if (this.inputEl.composer.readOnly || this.inputEl.composer.composing || this.composing) return false;
		// Tab 后 Enter 可能只移动光标，不应因正文未变而跳过选区更新或增加撤销记录。
		if (this.inputEl.value === patch.value) this.inputEl.setSelectionRange(patch.cursor, patch.cursor);
		else if (!applyComposerEdit(this.inputEl, patch.value, patch.cursor)) return false;
		this.focusInput();
		this.options.onInputChanged();
		return true;
	}

	private focusInput(): void {
		try {
			this.inputEl.focus({ preventScroll: true });
		} catch {
			this.inputEl.focus();
		}
	}

	private getFilesSnapshot(): TFile[] {
		if (this.filesSnapshot === null) {
			this.filesSnapshot = this.app.vault.getMarkdownFiles()
				.filter((file) => !isExternalFile(file) && !isKnomoInternalWikiLinkCandidate(file.path));
		}
		return this.filesSnapshot;
	}

	private invalidateFiles(): void {
		this.filesSnapshot = null;
		this.computedQuery = null;
		this.computedSuggestions = [];
		if (this.popoverEl !== null) {
			this.refreshForCursor();
		}
	}

	private ensurePopover(): void {
		if (this.popoverEl !== null) {
			return;
		}
		const mobile = this.inputEl.closest(".knomo-mobile-composer-layer") !== null;
		const popover = this.inputEl.ownerDocument.body.createDiv({
			cls: `suggestion-container knomo-link-suggest-popover knomo-link-suggest-positioning knomo-native-suggest${mobile ? " knomo-suggest-mobile" : ""}`,
			attr: {
				id: this.options.listboxId,
				role: "listbox",
			},
		});
		this.popoverEl = popover;
		const list = this.listEl = popover.createDiv({ cls: "suggestion knomo-suggest-list" });
		list.addEventListener("scroll", () => {
			if (this.listEl === list && this.keyboardScrollTop !== null && list.scrollTop !== this.keyboardScrollTop) {
				this.keyboardScrollTop = null;
			}
		}, { passive: true });
		this.clearGesture = registerComposerToolGesture(popover, (action, event) => {
			if (this.popoverEl !== popover) return;
			if (this.inputEl.composer.readOnly || this.inputEl.composer.composing || this.composing) return;
			if (event.type === "pointerup" || event.type === "touchend") {
				event.stopImmediatePropagation();
				this.clearTouchClickGuard?.();
				this.clearTouchClickGuard = guardSuggestionTouchClickThrough(event, popover, () => { this.clearTouchClickGuard = null; });
			}
			this.selectSuggestionByPath(action);
		}, {
			scrollElement: list,
			validateMousePress: true,
			onInterruptedTouch: event => {
				this.clearTouchClickGuard?.();
				this.clearTouchClickGuard = guardSuggestionTouchClickThrough(event, popover, () => { this.clearTouchClickGuard = null; });
			},
			capture: () => {
				const context = this.queryContext;
				const generation = this.renderGeneration;
				const canStart = this.getConfirmableRange(context) !== null;
				return () => canStart && this.popoverEl === popover && this.renderGeneration === generation
					&& this.getConfirmableRange(context) !== null;
			},
		});
		this.releaseGlassSurface = this.options.registerGlassSurface?.(popover) ?? null;
		const win = this.inputEl.ownerDocument.defaultView;
		const viewport = win?.visualViewport;
		const reposition = () => { if (this.popoverEl === popover) this.queueReposition(); };
		win?.addEventListener?.("resize", reposition);
		viewport?.addEventListener?.("resize", reposition);
		viewport?.addEventListener?.("scroll", reposition);
		this.clearViewportListeners = () => {
			win?.removeEventListener?.("resize", reposition);
			viewport?.removeEventListener?.("resize", reposition);
			viewport?.removeEventListener?.("scroll", reposition);
		};
	}

	private getOptionId(index: number): string {
		return `${this.options.listboxId}-option-${index}`;
	}

	repositionMobile(): void {
		if (this.popoverEl) this.queueReposition();
	}

	private syncAria(visible: boolean): void {
		if (visible && this.popoverEl?.isConnected && this.listEl) {
			this.inputEl.setAttr("aria-controls", this.options.listboxId);
			this.inputEl.setAttr("aria-expanded", "true");
			const selected = this.selectedIndex >= 0
				? this.listEl.children[this.selectedIndex] as HTMLElement | undefined
				: undefined;
			if (selected?.isConnected) {
				this.inputEl.setAttr("aria-activedescendant", selected.id || this.getOptionId(this.selectedIndex));
			} else {
				this.inputEl.removeAttribute("aria-activedescendant");
			}
			return;
		}
		if (this.inputEl.getAttribute("aria-controls") === this.options.listboxId) {
			this.inputEl.removeAttribute("aria-controls");
			this.inputEl.setAttr("aria-expanded", "false");
			this.inputEl.removeAttribute("aria-activedescendant");
		}
	}

	private setPopoverVisible(visible: boolean): void {
		this.popoverInteractive = visible;
		this.popoverEl?.classList.toggle("knomo-link-suggest-positioning", !visible);
		this.syncAria(visible);
	}

	private queueReposition(): void {
		const win = this.inputEl.ownerDocument.defaultView;
		if (win === null) {
			this.repositionPopover();
			return;
		}
		if (this.repositionFrameId !== null) {
			return;
		}
		this.repositionFrameId = win.requestAnimationFrame(() => {
			this.repositionFrameId = null;
			this.repositionPopover();
		});
	}

	private repositionPopover(): void {
		const popover = this.popoverEl;
		if (popover === null) {
			return;
		}
		const range = this.getCurrentRange();
		if (range === null) {
			this.close();
			return;
		}
		const doc = this.inputEl.ownerDocument;
		const win = doc.defaultView;
		const anchor = getTextareaCharacterRect(this.inputEl, this.inputEl.selectionStart);
		if (anchor === null) {
			this.setPopoverVisible(false);
			return;
		}
		const inputRect = this.inputEl.getBoundingClientRect();
		const viewport = win?.visualViewport ?? null;
		const viewportTop = viewport ? Math.max(0, viewport.offsetTop) : 0;
		const offsetLeft = viewport ? Math.max(0, viewport.offsetLeft) : 0;
		const viewportWidth = viewport ? viewport.width : win?.innerWidth ?? doc.documentElement.clientWidth;
		const viewportHeight = viewport ? viewport.height : win?.innerHeight ?? doc.documentElement.clientHeight;
		const { left: viewportLeft, right: viewportRight } = suggestionHorizontalBounds(this.inputEl, offsetLeft, offsetLeft + viewportWidth);
		const viewportBottom = viewportTop + viewportHeight;
		const availableWidth = Math.max(0, viewportRight - viewportLeft - VIEWPORT_MARGIN * 2);
		if (!availableWidth && this.inputEl.closest(".is-tablet-composer")) { this.setPopoverVisible(false); return; }
		const contentWidth = measureSuggestionContentWidth(this.inputEl, popover, ".knomo-link-suggest-item", {
			includeScrollbarWidth: true,
			extraWidth: 12,
		});
		const targetWidth = contentWidth > 0 ? contentWidth : inputRect.width;
		const width = Math.max(0, Math.min(Math.max(targetWidth, 220), 360, availableWidth));
		const minLeft = viewportLeft + VIEWPORT_MARGIN;
		const maxLeft = Math.max(minLeft, viewportRight - VIEWPORT_MARGIN - width);
		const left = clamp(anchor.left, minLeft, maxLeft);
		const list = this.listEl;
		const followKeyboard = list !== null && this.keyboardScrollTop !== null && this.keyboardScrollTop === list.scrollTop;
		const mobileLayer = this.inputEl.closest(".knomo-mobile-composer-layer");
		const popoverCssProps = {
			"--knomo-suggest-left": `${Math.round(left)}px`,
			"--knomo-suggest-width": `${Math.round(width)}px`,
		};
		popover.setCssProps(popoverCssProps);
		if (mobileLayer !== null) {
			const contentHeight = measureSuggestionContentHeight(this.inputEl, popover, ".knomo-link-suggest-item");
			const row = ((this.selectedIndex >= 0 ? list?.children[this.selectedIndex] : undefined) ?? list?.firstElementChild) as HTMLElement | null;
			const position = row && mobileSuggestionPosition(this.inputEl, anchor, contentHeight, viewportTop, row);
			if (!position || !list) { this.setPopoverVisible(false); return; }
			const { top, maxHeight } = position;
			popover.setCssProps({
				...popoverCssProps,
				"--knomo-suggest-top": `${Math.round(top)}px`,
				"--knomo-suggest-max-height": `${Math.round(maxHeight)}px`,
			});
			const visible = hasRoomForMobileSuggestionRow(list, this.selectedIndex);
			this.setPopoverVisible(visible);
			if (visible && followKeyboard && this.selectedIndex >= 0) this.setSelectedIndex(this.selectedIndex, true);
			return;
		}
		const scroll = this.inputEl.closest(".cm-scroller")?.getBoundingClientRect();
		if (scroll && scroll.height > 0 && (anchor.bottom < scroll.top || anchor.top > scroll.bottom)) {
			this.setPopoverVisible(false);
			return;
		}
		const position = getDesktopSuggestionPosition(anchor,
			measureSuggestionContentHeight(this.inputEl, popover, ".knomo-link-suggest-item"), viewportTop, viewportBottom);
		popover.setCssProps({
			...popoverCssProps,
			"--knomo-suggest-top": `${Math.round(position.top)}px`,
			"--knomo-suggest-max-height": `${Math.round(position.maxHeight)}px`,
		});
		const visible = list !== null && hasRoomForDesktopSuggestionRow(popover, list, this.selectedIndex, position.maxHeight, width);
		this.setPopoverVisible(visible);
		if (visible && followKeyboard && this.selectedIndex >= 0) this.setSelectedIndex(this.selectedIndex, true);
	}

	private clearReposition(): void {
		const win = this.inputEl.ownerDocument.defaultView;
		if (win !== null && this.repositionFrameId !== null) {
			win.cancelAnimationFrame(this.repositionFrameId);
		}
		this.repositionFrameId = null;
	}

}
