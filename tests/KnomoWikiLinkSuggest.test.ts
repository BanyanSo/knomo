import type { ComposerInput } from "../src/ui/ComposerEditor";
import test from "node:test";
import assert from "node:assert/strict";
import type { App, EventRef, TFile } from "obsidian";

import { KnomoWikiLinkSuggest } from "../src/ui/KnomoWikiLinkSuggest";

test("does not modify Composer input while composing and completes after compositionend", () => {
	const harness = createHarness([makeFile("Notes/Alpha.md")]);
	harness.input.value = "【【";
	harness.input.setSelectionRange(2, 2);
	harness.suggest.handleCompositionStart();
	assert.equal(harness.suggest.handleInput(), false);
	assert.equal(harness.input.value, "【【");
	assert.equal(harness.suggest.handleCompositionEnd(), true);
	assert.equal(harness.input.value, "[[]]");
	assert.equal(harness.input.selectionStart, 2);
});

test("composition closes candidates and a new draft resets the composition guard", () => {
	const harness = createHarness([makeFile("Notes/Alpha.md")]);
	harness.input.value = "[[Al]]";
	harness.input.setSelectionRange(4, 4);
	harness.suggest.openForCurrentRange();
	assert.equal(harness.suggest.isOpen(), true);
	harness.suggest.handleCompositionStart();
	assert.equal(harness.suggest.isOpen(), false);
	harness.input.value = "【【";
	harness.input.setSelectionRange(2, 2);
	harness.suggest.handleCompositionReset();
	assert.equal(harness.input.value, "【【");
	assert.equal(harness.suggest.handleInput(), true);
	assert.equal(harness.input.value, "[[]]");
});

test("selects a candidate with fileToLinktext", () => {
	const file = makeFile("Projects/Alpha.md");
	const harness = createHarness([file], {
		fileToLinktext: () => "Alpha alias",
	});
	harness.input.value = "[[alp]]";
	harness.input.setSelectionRange(5, 5);
	harness.suggest.openForCurrentRange();
	harness.win.flushAnimationFrames();
	assert.equal(harness.suggest.handleKeydown(createKeyboardEvent("Enter")), true);
	assert.equal(harness.input.value, "[[Alpha alias]]");
	assert.equal(harness.input.selectionStart, 15);
	assert.deepEqual(harness.fileToLinktextCalls, [{ file, sourcePath: "Daily/2026-06-05.md", omitMdExtension: true }]);
});

test("handles ArrowUp ArrowDown Enter Tab and Escape", () => {
	const harness = createHarness([
		makeFile("Projects/Alpha.md"),
		makeFile("Projects/Beta.md"),
	]);
	harness.input.value = "[[]]";
	harness.input.setSelectionRange(2, 2);
	harness.suggest.openForCurrentRange();
	harness.win.flushAnimationFrames();

	const down = createKeyboardEvent("ArrowDown");
	assert.equal(harness.suggest.handleKeydown(down), true);
	assert.equal(harness.suggest.getSelectedIndex(), 1);
	assert.equal(down.prevented, true);

	const up = createKeyboardEvent("ArrowUp");
	assert.equal(harness.suggest.handleKeydown(up), true);
	assert.equal(harness.suggest.getSelectedIndex(), 0);

	assert.equal(harness.suggest.handleKeydown(createKeyboardEvent("Enter")), true);
	assert.equal(harness.input.value, "[[Projects/Alpha]]");

	const tabHarness = createHarness([makeFile("Projects/Beta.md")]);
	tabHarness.input.value = "[[]]";
	tabHarness.input.setSelectionRange(2, 2);
	tabHarness.suggest.openForCurrentRange();
	assert.equal(tabHarness.suggest.handleKeydown(createKeyboardEvent("Tab")), true);
	assert.equal(tabHarness.input.value, "[[Projects/Beta]]");
	assert.equal(tabHarness.input.selectionStart, "[[Projects/Beta".length, "Tab leaves the cursor inside the link");

	const escapeHarness = createHarness([makeFile("Projects/Beta.md")]);
	escapeHarness.input.value = "[[]]";
	escapeHarness.input.setSelectionRange(2, 2);
	escapeHarness.suggest.openForCurrentRange();
	assert.equal(escapeHarness.suggest.handleKeydown(createKeyboardEvent("Escape")), true);
	assert.equal(escapeHarness.suggest.isOpen(), false);
});

test("keeps keyboard-selected candidates visible inside the popover", () => {
	const harness = createHarness([
		makeFile("Notes/01.md"),
		makeFile("Notes/02.md"),
		makeFile("Notes/03.md"),
		makeFile("Notes/04.md"),
		makeFile("Notes/05.md"),
		makeFile("Notes/06.md"),
		makeFile("Notes/07.md"),
		makeFile("Notes/08.md"),
		makeFile("Notes/09.md"),
		makeFile("Notes/10.md"),
	]);
	harness.input.value = "[[]]";
	harness.input.setSelectionRange(2, 2);
	harness.input.focus();
	harness.suggest.openForCurrentRange();
	const popover = harness.suggest.getPopoverForTest() as unknown as FakeElement;
	const list = popover.querySelector(".knomo-suggest-list")!;

	harness.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	harness.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	harness.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	assert.equal(harness.suggest.getSelectedIndex(), 3);
	assert.equal(list.scrollTop, 88);

	harness.suggest.handleKeydown(createKeyboardEvent("ArrowUp"));
	harness.suggest.handleKeydown(createKeyboardEvent("ArrowUp"));
	harness.suggest.handleKeydown(createKeyboardEvent("ArrowUp"));
	assert.equal(harness.suggest.getSelectedIndex(), 0);
	assert.equal(list.scrollTop, 0);

	harness.suggest.handleKeydown(createKeyboardEvent("ArrowUp"));
	assert.equal(harness.suggest.getSelectedIndex(), 9);
	assert.equal(list.scrollTop, 352);

	harness.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	assert.equal(harness.suggest.getSelectedIndex(), 0);
	assert.equal(list.scrollTop, 0);
	assert.equal(popover.scrollTop, 0, "the outer frame never scrolls");
	assert.equal(harness.doc.activeElement, harness.input.asHtml());
});

test("handles Ctrl-N and Ctrl-P navigation without consuming unrelated modifiers", () => {
	const harness = createHarness([
		makeFile("Projects/Alpha.md"),
		makeFile("Projects/Beta.md"),
	]);
	harness.input.value = "[[]]";
	harness.input.setSelectionRange(2, 2);
	harness.suggest.openForCurrentRange();
	harness.win.flushAnimationFrames();

	const previous = createKeyboardEvent("p", { ctrlKey: true });
	assert.equal(harness.suggest.handleKeydown(previous), true);
	assert.equal(harness.suggest.getSelectedIndex(), 1);
	assert.equal(previous.prevented, true);

	const next = createKeyboardEvent("n", { ctrlKey: true });
	assert.equal(harness.suggest.handleKeydown(next), true);
	assert.equal(harness.suggest.getSelectedIndex(), 0);
	assert.equal(next.prevented, true);

	for (const event of [
		createKeyboardEvent("n"),
		createKeyboardEvent("n", { metaKey: true }),
		createKeyboardEvent("n", { ctrlKey: true, shiftKey: true }),
		createKeyboardEvent("p", { ctrlKey: true, altKey: true }),
	]) {
		assert.equal(harness.suggest.handleKeydown(event), false);
		assert.equal(event.prevented, false);
	}

	const closedHarness = createHarness([makeFile("Projects/Alpha.md")]);
	const closedEvent = createKeyboardEvent("n", { ctrlKey: true });
	assert.equal(closedHarness.suggest.handleKeydown(closedEvent), false);
	assert.equal(closedEvent.prevented, false);

	const emptyHarness = createHarness([makeFile("Projects/Alpha.md")]);
	emptyHarness.input.value = "[[missing]]";
	emptyHarness.input.setSelectionRange(9, 9);
	emptyHarness.suggest.openForCurrentRange();
	const emptyEvent = createKeyboardEvent("p", { ctrlKey: true });
	assert.equal(emptyHarness.suggest.handleKeydown(emptyEvent), false);
	assert.equal(emptyEvent.prevented, false);
});

test("connects the Composer input to the active WikiLink listbox option", () => {
	const harness = createHarness([
		makeFile("Projects/Alpha.md"),
		makeFile("Projects/Beta.md"),
	]);
	assert.equal(harness.input.getAttr("role"), null);
	assert.equal(harness.input.getAttr("aria-autocomplete"), "list");
	assert.equal(harness.input.getAttr("aria-haspopup"), "listbox");
	assert.equal(harness.input.getAttr("aria-controls"), null);
	assert.equal(harness.input.getAttr("aria-expanded"), "false");

	harness.input.value = "[[]]";
	harness.input.setSelectionRange(2, 2);
	harness.suggest.openForCurrentRange();
	const popover = harness.suggest.getPopoverForTest() as unknown as FakeElement;
	const list = popover.querySelector(".knomo-suggest-list")!;
	assert.equal(popover.getAttr("id"), "wiki-link-suggestions-test");
	assert.equal(popover.getAttr("role"), "listbox");
	assert.equal(harness.input.getAttr("aria-controls"), null);
	assert.equal(harness.input.getAttr("aria-expanded"), "false");
	assert.equal(harness.input.getAttr("aria-activedescendant"), null);
	harness.win.flushAnimationFrames();
	assert.equal(harness.input.getAttr("aria-controls"), "wiki-link-suggestions-test");
	assert.equal(harness.input.getAttr("aria-expanded"), "true");
	assert.equal(harness.input.getAttr("aria-activedescendant"), "wiki-link-suggestions-test-option-0");
	assert.equal(list.children[0]?.getAttr("aria-selected"), "true");
	assert.equal(list.children[1]?.getAttr("aria-selected"), "false");

	harness.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	assert.equal(harness.input.getAttr("aria-activedescendant"), "wiki-link-suggestions-test-option-1");
	assert.equal(list.children[0]?.getAttr("aria-selected"), "false");
	assert.equal(list.children[1]?.getAttr("aria-selected"), "true");

	harness.suggest.handleKeydown(createKeyboardEvent("Escape"));
	assert.equal(harness.input.getAttr("aria-controls"), null);
	assert.equal(harness.input.getAttr("aria-expanded"), "false");
	assert.equal(harness.input.getAttr("aria-activedescendant"), null);
	harness.suggest.destroy();
	assert.equal(harness.input.getAttr("aria-controls"), null);
});

test("does not insert on Tab when there are no candidates", () => {
	const harness = createHarness([makeFile("Projects/Alpha.md")]);
	harness.input.value = "[[missing]]";
	harness.input.setSelectionRange(9, 9);
	harness.suggest.openForCurrentRange();
	const tab = createKeyboardEvent("Tab");
	assert.equal(harness.suggest.handleKeydown(tab), false);
	assert.equal(harness.input.value, "[[missing]]");
	assert.equal(tab.prevented, false);
});

test("closes tag suggest when WikiLink suggest opens", () => {
	const harness = createHarness([makeFile("Projects/Alpha.md")]);
	harness.input.value = "[[]]";
	harness.input.setSelectionRange(2, 2);
	harness.suggest.openForCurrentRange();
	assert.equal(harness.closeTagSuggestCount, 1);
});

test("uses cached markdown files until vault events invalidate the cache", () => {
	const file = makeFile("Projects/Alpha.md");
	const harness = createHarness([file]);
	harness.input.value = "[[]]";
	harness.input.setSelectionRange(2, 2);
	harness.suggest.openForCurrentRange();
	harness.suggest.refreshForCursor();
	assert.equal(harness.getMarkdownFilesCount, 1);
	harness.emitVaultEvent("rename");
	assert.equal(harness.getMarkdownFilesCount, 2);
});

test("相同查询复用候选计算，文件事件和查询变化重新计算", () => {
	let reads = 0;
	const file = makeFile("Projects/Alpha.md");
	Object.defineProperty(file, "basename", { configurable: true, get: () => { reads++; return "Alpha"; } });
	const harness = createHarness([file]);
	harness.input.value = "[[Al]]";
	harness.input.setSelectionRange(4, 4);
	harness.suggest.openForCurrentRange();
	const initialReads = reads;
	for (let i = 0; i < 5; i++) harness.suggest.refreshForCursor();
	assert.equal(reads, initialReads, "光标刷新不重新遍历候选");
	harness.input.value = "[[A]]";
	harness.input.setSelectionRange(3, 3);
	harness.suggest.refreshForCursor();
	assert.ok(reads > initialReads);
	for (const event of ["create", "delete", "rename"]) {
		const before = reads;
		harness.emitVaultEvent(event);
		assert.ok(reads > before, event);
	}
	harness.input.value = "[[missing]]";
	harness.input.setSelectionRange(9, 9);
	harness.suggest.openForCurrentRange();
	const emptyReads = reads;
	harness.suggest.openForCurrentRange();
	assert.equal(reads, emptyReads, "无匹配结果也复用计算");
	harness.suggest.destroy();
});

test("positions WikiLink popover at the current Composer input cursor", () => {
	const harness = createHarness([makeFile("Projects/Alpha.md")]);
	harness.win.innerWidth = 800;
	harness.win.visualViewport.width = 800;
	harness.input.value = "[[Al]]";
	harness.input.setSelectionRange(4, 4);
	harness.suggest.openForCurrentRange();
	harness.win.flushAnimationFrames();
	const popover = harness.suggest.getPopoverForTest();
	assert.notEqual(popover, null);
	const style = (popover as unknown as FakeElement).style.values;
	assert.equal(style.get("--knomo-suggest-left"), "52px");
	assert.equal(style.get("--knomo-suggest-top"), "318px");
});

test("文件事件后相同列表保留选择并更新文件对象", () => {
	const files = [makeFile("Projects/Alpha.md"), makeFile("Projects/Beta.md")];
	const harness = createHarness(files);
	harness.input.value = "[[]]";
	harness.input.setSelectionRange(2, 2);
	harness.suggest.openForCurrentRange();
	harness.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	const replacement = files[1] = makeFile("Projects/Beta.md");
	harness.emitVaultEvent("create");
	assert.equal(harness.suggest.getSelectedIndex(), 1);
	harness.suggest.handleKeydown(createKeyboardEvent("Enter"));
	assert.equal(harness.fileToLinktextCalls[0]?.file, replacement);
	harness.suggest.destroy();
});

test("falls back to full path when short link resolves to a same-name file or is unresolved", () => {
	const oldNote = makeFile("Archive/Note.md");
	const newNote = makeFile("Projects/Note.md");
	const files = [oldNote, newNote];
	const harness = createHarness(files, {
		fileToLinktext: (file) => file.basename,
		getFirstLinkpathDest: (linktext) => {
			if (linktext === "Note") return oldNote;
			if (linktext === "Projects/Note") return newNote;
			return null;
		},
	});
	harness.input.value = "[[Note]]";
	harness.input.setSelectionRange(6, 6);
	harness.suggest.openForCurrentRange();
	harness.win.flushAnimationFrames();
	harness.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	assert.equal(harness.suggest.handleKeydown(createKeyboardEvent("Enter")), true);
	assert.equal(harness.input.value, "[[Projects/Note]]");
	assert.equal(harness.input.selectionStart, "[[Projects/Note]]".length);
	harness.suggest.destroy();

	const unresolvedShort = createHarness(files, {
		fileToLinktext: (file) => file.basename,
		getFirstLinkpathDest: (linktext) => linktext === "Projects/Note" ? newNote : null,
	});
	unresolvedShort.input.value = "[[Note]]";
	unresolvedShort.input.setSelectionRange(6, 6);
	unresolvedShort.suggest.openForCurrentRange();
	unresolvedShort.win.flushAnimationFrames();
	unresolvedShort.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	assert.equal(unresolvedShort.suggest.handleKeydown(createKeyboardEvent("Tab")), true);
	assert.equal(unresolvedShort.input.value, "[[Projects/Note]]");
	assert.equal(unresolvedShort.input.selectionStart, "[[Projects/Note".length);
	unresolvedShort.suggest.destroy();
});

test("aborts without inserting wrong target when same-name old file matches short link and full path is not yet resolved", () => {
	const oldNote = makeFile("Archive/Note.md");
	const newNote = makeFile("Projects/Note.md");
	const files = [oldNote, newNote];
	const harness = createHarness(files, {
		fileToLinktext: (file) => file.basename,
		getFirstLinkpathDest: (linktext) => linktext === "Note" ? oldNote : null,
	});
	harness.input.value = "[[Note]]";
	harness.input.setSelectionRange(6, 6);
	harness.suggest.openForCurrentRange();
	harness.win.flushAnimationFrames();
	harness.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	const beforeReads = harness.getMarkdownFilesCount;
	assert.equal(harness.suggest.handleKeydown(createKeyboardEvent("Enter")), true);
	assert.equal(harness.input.value, "[[Note]]", "不能插入指向同名旧文件的短链，也不能把未解析完整路径当成已确认");
	assert.equal(harness.input.selectionStart, 6);
	assert.ok(harness.getMarkdownFilesCount > beforeReads, "拒绝插入后刷新候选");
	harness.suggest.destroy();

	const reverseMismatch = createHarness(files, {
		fileToLinktext: () => "Note alias",
		getFirstLinkpathDest: (linktext) => linktext === "Projects/Note" ? oldNote : null,
	});
	reverseMismatch.input.value = "[[Note]]";
	reverseMismatch.input.setSelectionRange(6, 6);
	reverseMismatch.suggest.openForCurrentRange();
	reverseMismatch.win.flushAnimationFrames();
	reverseMismatch.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	assert.equal(reverseMismatch.suggest.handleKeydown(createKeyboardEvent("Enter")), true);
	assert.equal(reverseMismatch.input.value, "[[Note]]");
	reverseMismatch.suggest.destroy();
});

test("aborts when both linktext and full path resolve to other files without substituting another row", () => {
	const oldNote = makeFile("Archive/Note.md");
	const newNote = makeFile("Projects/Note.md");
	const harness = createHarness([oldNote, newNote], {
		fileToLinktext: (file) => file.basename,
		getFirstLinkpathDest: () => oldNote,
	});
	harness.input.value = "[[Note]]";
	harness.input.setSelectionRange(6, 6);
	harness.suggest.openForCurrentRange();
	harness.win.flushAnimationFrames();
	harness.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	assert.equal(harness.suggest.handleKeydown(createKeyboardEvent("Enter")), true);
	assert.equal(harness.input.value, "[[Note]]");
	assert.equal(harness.suggest.isOpen(), true);
	harness.suggest.destroy();
});

test("preserves compatible insertion when both resolutions are unresolved but target file still exists in Vault", () => {
	const brandNew = makeFile("Projects/BrandNew.md");
	const harness = createHarness([brandNew], {
		fileToLinktext: () => "BrandNew",
		getFirstLinkpathDest: () => null,
	});
	harness.input.value = "[[Brand]]";
	harness.input.setSelectionRange(7, 7);
	harness.suggest.openForCurrentRange();
	harness.win.flushAnimationFrames();
	assert.equal(harness.suggest.handleKeydown(createKeyboardEvent("Enter")), true);
	assert.equal(harness.input.value, "[[BrandNew]]");
	assert.equal(harness.input.selectionStart, "[[BrandNew]]".length);
	harness.suggest.destroy();
});

test("rejects deleted, moved, or unrefreshed replaced file objects and refreshes candidates without substituting", () => {
	// 1. 文件在事件到达前已被删除
	const deletedFiles = [makeFile("Projects/Alpha.md"), makeFile("Projects/Beta.md")];
	const deletedHarness = createHarness(deletedFiles);
	deletedHarness.input.value = "[[]]";
	deletedHarness.input.setSelectionRange(2, 2);
	deletedHarness.suggest.openForCurrentRange();
	deletedHarness.win.flushAnimationFrames();
	deletedHarness.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	deletedFiles.splice(1, 1);
	assert.equal(deletedHarness.suggest.handleKeydown(createKeyboardEvent("Enter")), true);
	assert.equal(deletedHarness.input.value, "[[]]", "已消失的目标不能插入，也不能替选其他行");
	assert.equal(deletedHarness.fileToLinktextCalls.length, 0);
	assert.equal(deletedHarness.suggest.getSelectedIndex(), -1);
	deletedHarness.win.flushAnimationFrames();
	assert.equal(deletedHarness.suggest.handleKeydown(createKeyboardEvent("Enter")), true);
	assert.equal(deletedHarness.input.value, "[[]]", "原目标消失后未经重新选择不得确认替代项");
	deletedHarness.suggest.destroy();

	// 2. 文件对象原地重命名更新了 path，仅查 file.path 会误以为仍在
	const movedFile = makeFile("Projects/Beta.md");
	const movedFiles = [makeFile("Projects/Alpha.md"), movedFile];
	const movedHarness = createHarness(movedFiles);
	movedHarness.input.value = "[[]]";
	movedHarness.input.setSelectionRange(2, 2);
	movedHarness.suggest.openForCurrentRange();
	movedHarness.win.flushAnimationFrames();
	movedHarness.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	(movedFile as unknown as { path: string }).path = "Archive/Beta.md";
	assert.equal(movedHarness.suggest.handleKeydown(createKeyboardEvent("Enter")), true);
	assert.equal(movedHarness.input.value, "[[]]", "已移动的目标不能按旧展示项插入");
	assert.equal(movedHarness.fileToLinktextCalls.length, 0);
	movedHarness.suggest.destroy();

	// 3. 同路径被替换成新文件对象，但尚未经过 Vault 事件刷新
	const staleFiles = [makeFile("Projects/Alpha.md"), makeFile("Projects/Beta.md")];
	const staleHarness = createHarness(staleFiles);
	staleHarness.input.value = "[[]]";
	staleHarness.input.setSelectionRange(2, 2);
	staleHarness.suggest.openForCurrentRange();
	staleHarness.win.flushAnimationFrames();
	staleHarness.suggest.handleKeydown(createKeyboardEvent("ArrowDown"));
	const freshBeta = makeFile("Projects/Beta.md");
	staleFiles[1] = freshBeta;
	assert.equal(staleHarness.suggest.handleKeydown(createKeyboardEvent("Enter")), true);
	assert.equal(staleHarness.input.value, "[[]]", "未刷新的过期对象必须拒绝确认并触发刷新");
	assert.equal(staleHarness.fileToLinktextCalls.length, 0);
	staleHarness.win.flushAnimationFrames();
	assert.equal(staleHarness.suggest.handleKeydown(createKeyboardEvent("Enter")), true);
	assert.equal(staleHarness.fileToLinktextCalls[0]?.file, freshBeta, "刷新后再次确认应命中新对象");
	assert.equal(staleHarness.input.value, "[[Projects/Beta]]");
	staleHarness.suggest.destroy();
});

test("does not swallow Enter, Tab, or navigation when selection becomes non-collapsed or readOnly, and closes on reposition", () => {
	const files = [makeFile("Projects/Alpha.md"), makeFile("Projects/Beta.md")];
	for (const key of ["Enter", "Tab", "ArrowDown"] as const) {
		const harness = createHarness(files);
		harness.input.value = "[[Al]]";
		harness.input.setSelectionRange(4, 4);
		harness.suggest.openForCurrentRange();
		harness.win.flushAnimationFrames();
		assert.equal(harness.suggest.isOpen(), true);

		// 在双链内拖选形成非折叠选区，未触发 keyup 前直接按键，不应吞掉按键
		harness.input.setSelectionRange(2, 4);
		const event = createKeyboardEvent(key);
		assert.equal(harness.suggest.handleKeydown(event), false, key);
		assert.equal(event.prevented, false, key);
		assert.equal(harness.suggest.isOpen(), false, key);
		assert.equal(harness.input.value, "[[Al]]", key);
		assert.equal(harness.input.getAttr("aria-controls"), null, key);
		assert.equal(harness.input.getAttr("aria-expanded"), "false", key);
		harness.suggest.destroy();
	}

	// 非折叠选区触发重定位时应立即关闭并清理读屏状态
	const repositionHarness = createHarness(files);
	repositionHarness.input.value = "[[Al]]";
	repositionHarness.input.setSelectionRange(4, 4);
	repositionHarness.suggest.openForCurrentRange();
	repositionHarness.win.flushAnimationFrames();
	repositionHarness.input.setSelectionRange(2, 4);
	repositionHarness.suggest.repositionMobile();
	repositionHarness.win.flushAnimationFrames();
	assert.equal(repositionHarness.suggest.isOpen(), false);
	assert.equal(repositionHarness.input.getAttr("aria-controls"), null);
	assert.equal(repositionHarness.input.getAttr("aria-expanded"), "false");
	repositionHarness.suggest.destroy();

	// 只读状态下按 Enter / Tab 不吞键
	const readOnlyHarness = createHarness(files);
	readOnlyHarness.input.value = "[[Al]]";
	readOnlyHarness.input.setSelectionRange(4, 4);
	readOnlyHarness.suggest.openForCurrentRange();
	readOnlyHarness.win.flushAnimationFrames();
	readOnlyHarness.input.composer.readOnly = true;
	for (const key of ["Enter", "Tab"] as const) {
		const event = createKeyboardEvent(key);
		assert.equal(readOnlyHarness.suggest.handleKeydown(event), false, key);
		assert.equal(event.prevented, false, key);
	}
	readOnlyHarness.suggest.destroy();
});

interface HarnessOptions {
	fileToLinktext?: (file: TFile, sourcePath: string, omitMdExtension?: boolean) => string;
	getFirstLinkpathDest?: (linktext: string, sourcePath: string) => TFile | null;
	getAbstractFileByPath?: (path: string) => TFile | null;
	mobileLayer?: boolean;
}

interface FileToLinktextCall {
	file: TFile;
	sourcePath: string;
	omitMdExtension: boolean | undefined;
}

function createHarness(files: TFile[], options: HarnessOptions = {}) {
	const win = new FakeWindow();
	const doc = new FakeDocument(win);
	const layer = options.mobileLayer ? doc.body.createDiv({ cls: "knomo-mobile-composer-layer" }) : doc.body;
	const input = new FakeTextArea(doc);
	layer.appendChild(input);
	const vaultHandlers = new Map<string, Array<() => void>>();
	const fileToLinktextCalls: FileToLinktextCall[] = [];
	let getMarkdownFilesCount = 0;
	let closeTagSuggestCount = 0;
	const app = {
		vault: {
			getMarkdownFiles: () => {
				getMarkdownFilesCount += 1;
				return files;
			},
			getAbstractFileByPath: (path: string) => {
				if (options.getAbstractFileByPath) return options.getAbstractFileByPath(path);
				return files.find((file) => file.path === path) ?? null;
			},
			on: (name: string, handler: () => void) => {
				const handlers = vaultHandlers.get(name) ?? [];
				handlers.push(handler);
				vaultHandlers.set(name, handlers);
				return {} as EventRef;
			},
		},
		metadataCache: {
			fileToLinktext: (file: TFile, sourcePath: string, omitMdExtension?: boolean) => {
				fileToLinktextCalls.push({ file, sourcePath, omitMdExtension });
				return options.fileToLinktext?.(file, sourcePath, omitMdExtension) ?? file.path.replace(/\.md$/i, "");
			},
			getFirstLinkpathDest: (linktext: string, sourcePath: string) => {
				if (options.getFirstLinkpathDest) return options.getFirstLinkpathDest(linktext, sourcePath);
				return files.find((file) => file.path.replace(/\.md$/i, "") === linktext || file.basename === linktext || linktext === "Alpha alias") ?? null;
			},
		},
	} as unknown as App;
	const suggest = new KnomoWikiLinkSuggest(app, input.asTextArea(), {
		listboxId: "wiki-link-suggestions-test",
		getSourcePath: () => "Daily/2026-06-05.md",
		onInputChanged: () => undefined,
		closeTagSuggest: () => {
			closeTagSuggestCount += 1;
		},
		registerVaultEvent: () => undefined,
	});
	return {
		win,
		doc,
		input,
		suggest,
		fileToLinktextCalls,
		emitVaultEvent: (name: string) => {
			for (const handler of vaultHandlers.get(name) ?? []) {
				handler();
			}
		},
		get getMarkdownFilesCount() {
			return getMarkdownFilesCount;
		},
		get closeTagSuggestCount() {
			return closeTagSuggestCount;
		},
	};
}

function makeFile(path: string): TFile {
	const name = path.split("/").pop() ?? path;
	const basename = name.replace(/\.md$/i, "");
	return {
		path,
		name,
		basename,
		extension: "md",
	} as unknown as TFile;
}

function createKeyboardEvent(
	key: string,
	modifiers: Partial<Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">> = {},
): KeyboardEvent & { prevented: boolean } {
	return {
		key,
		altKey: false,
		ctrlKey: false,
		metaKey: false,
		shiftKey: false,
		...modifiers,
		prevented: false,
		preventDefault() {
			this.prevented = true;
		},
		stopPropagation() {},
		stopImmediatePropagation() {},
	} as KeyboardEvent & { prevented: boolean };
}

class FakeStyle {
	readonly values = new Map<string, string>();

	set position(value: string) {
		this.values.set("position", value);
	}

	set zIndex(value: string) {
		this.values.set("zIndex", value);
	}

	set left(value: string) {
		this.values.set("left", value);
	}

	set right(value: string) {
		this.values.set("right", value);
	}

	set top(value: string) {
		this.values.set("top", value);
	}

	set bottom(value: string) {
		this.values.set("bottom", value);
	}

	set width(value: string) {
		this.values.set("width", value);
	}

	set maxHeight(value: string) {
		this.values.set("maxHeight", value);
	}
}

interface FakeElementOptions {
	cls?: string;
	text?: string;
	attr?: Record<string, string>;
}

class FakeElement {
	readonly classList = { toggle: (name: string, enabled: boolean) => this.toggleClass(name, enabled) };
	readonly children: FakeElement[] = [];
	readonly classes = new Set<string>();
	readonly attrs = new Map<string, string>();
	readonly style = new FakeStyle();
	readonly listeners = new Map<string, Array<(event: Event) => void>>();
	parentElement: FakeElement | null = null;
	scrollHeight = 88;
	scrollWidth = 300;
	scrollTop = 0;
	offsetWidth = 100;
	offsetHeight = 44;
	clientWidth = 88;
	clientHeight = 88;
	private text = "";

	constructor(
		private readonly tagName: string,
		readonly ownerDocument: FakeDocument,
	) {}

	asHtml(): HTMLElement {
		return this as unknown as HTMLElement;
	}

	get win(): FakeWindow {
		return this.ownerDocument.defaultView;
	}

	get offsetTop(): number {
		if (this.parentElement === null) {
			return 0;
		}
		return this.parentElement.children.indexOf(this) * this.offsetHeight;
	}

	createDiv(options: FakeElementOptions = {}): FakeElement {
		return this.createEl("div", options);
	}

	createSpan(options: FakeElementOptions = {}): FakeElement {
		return this.createEl("span", options);
	}

	createEl(tagName: string, options: FakeElementOptions = {}): FakeElement {
		const child = new FakeElement(tagName, this.ownerDocument);
		if (options.cls !== undefined) {
			for (const cls of options.cls.split(/\s+/)) {
				if (cls.length > 0) {
					child.classes.add(cls);
				}
			}
		}
		if (options.text !== undefined) {
			child.text = options.text;
		}
		for (const [key, value] of Object.entries(options.attr ?? {})) {
			child.attrs.set(key, value);
		}
		this.appendChild(child);
		return child;
	}

	setText(text: string): void {
		this.text = text;
	}

	setAttr(key: string, value: string): void {
		this.attrs.set(key, value);
	}
	setAttribute(key: string, value: string): void { this.setAttr(key, value); }
	querySelector(selector: string): FakeElement | null {
		if (selector === ":scope > .knomo-suggest-list") return this.children.find(child => child.classes.has("knomo-suggest-list")) ?? null;
		return this.querySelectorAll(selector)[0] ?? null;
	}

	getAttr(key: string): string | null {
		return this.attrs.get(key) ?? null;
	}

	getAttribute(key: string): string | null {
		return this.getAttr(key);
	}

	get id(): string {
		return this.attrs.get("id") ?? "";
	}

	set id(value: string) {
		this.attrs.set("id", value);
	}

	get isConnected(): boolean {
		let current: FakeElement | null = this;
		while (current !== null) {
			if (current === this.ownerDocument.body) return true;
			current = current.parentElement;
		}
		return false;
	}

	removeAttribute(key: string): void {
		this.attrs.delete(key);
	}

	setCssProps(props: Record<string, string>): void {
		for (const [key, value] of Object.entries(props)) {
			this.style.values.set(key, value);
		}
	}

	addClass(...classes: string[]): void {
		for (const cls of classes) {
			this.classes.add(cls);
		}
	}

	removeClass(...classes: string[]): void {
		for (const cls of classes) {
			this.classes.delete(cls);
		}
	}

	appendChild(child: FakeElement): FakeElement {
		child.parentElement?.removeChild(child);
		child.parentElement = this;
		this.children.push(child);
		return child;
	}

	removeChild(child: FakeElement): void {
		const index = this.children.indexOf(child);
		if (index >= 0) {
			this.children.splice(index, 1);
		}
		child.parentElement = null;
	}

	detach(): void {
		this.parentElement?.removeChild(this);
	}

	empty(): void {
		for (const child of this.children) {
			child.parentElement = null;
		}
		this.children.length = 0;
	}

	toggleClass(cls: string, active?: boolean): void {
		const shouldAdd = active ?? !this.classes.has(cls);
		if (shouldAdd) {
			this.classes.add(cls);
		} else {
			this.classes.delete(cls);
		}
	}

	addEventListener(type: string, handler: (event: Event) => void): void {
		const handlers = this.listeners.get(type) ?? [];
		handlers.push(handler);
		this.listeners.set(type, handlers);
	}
	removeEventListener(type: string, handler: (event: Event) => void): void {
		this.listeners.set(type, (this.listeners.get(type) ?? []).filter(candidate => candidate !== handler));
	}

	dispatchTestEvent(type: string, event: Event): void {
		for (const handler of this.listeners.get(type) ?? []) {
			handler(event);
		}
	}

	querySelectorAll(selector: string): FakeElement[] {
		const matches: FakeElement[] = [];
		const visit = (element: FakeElement) => {
			for (const child of element.children) {
				if (selector.startsWith(".") && child.classes.has(selector.slice(1))) {
					matches.push(child);
				}
				visit(child);
			}
		};
		visit(this);
		return matches;
	}

	cloneNode(deep = false): FakeElement {
		const clone = new FakeElement(this.tagName, this.ownerDocument);
		clone.text = this.text;
		clone.scrollHeight = this.scrollHeight;
		clone.scrollWidth = this.scrollWidth;
		clone.offsetWidth = this.offsetWidth;
		clone.clientWidth = this.clientWidth;
		for (const cls of this.classes) {
			clone.classes.add(cls);
		}
		for (const [key, value] of this.attrs) {
			clone.attrs.set(key, value);
		}
		if (deep) {
			for (const child of this.children) {
				clone.appendChild(child.cloneNode(true));
			}
		}
		return clone;
	}

	getBoundingClientRect(): Pick<DOMRect, "left" | "top" | "right" | "bottom" | "width" | "height"> {
		if (this.tagName === "span" && this.parentElement !== null) {
			const left = 24 + this.parentElement.text.length * 7;
			return {
				left,
				top: 300,
				right: left + 1,
				bottom: 318,
				width: 1,
				height: 18,
			};
		}
		return {
			left: 24,
			top: 300,
			right: 324,
			bottom: 344,
			width: 300,
			height: 44,
		};
	}

	closest(selector: string): FakeElement | null {
		let current: FakeElement | null = this;
		while (current !== null) {
			if (selector === ".knomo-mobile-composer-layer" && current.classes.has("knomo-mobile-composer-layer")) {
				return current;
			}
			current = current.parentElement;
		}
		return null;
	}

	instanceOf(constructor: unknown): boolean {
		return constructor === FakeElement;
	}
}

class FakeTextArea extends FakeElement {
	composer = {
		readOnly: false,
		composing: false,
		capture: () => {
			const value = this.value, anchor = this.selectionStart, head = this.selectionEnd;
			return { anchor, head, valid: () => this.value === value };
		},
		apply: (edit: { value: string; anchor: number; head: number }) => { this.value = edit.value; this.setSelectionRange(edit.anchor, edit.head); return true; },
		coordsAtPos: (index: number) => ({ left: 24 + index * 7, top: 300, right: 25 + index * 7, bottom: 318, width: 1, height: 18 }),
	};
	value = "";
	selectionStart = 0;
	selectionEnd = 0;
	scrollLeft = 0;

	constructor(doc: FakeDocument) {
		super("Composer input", doc);
	}

	asTextArea(): ComposerInput {
		return this as unknown as ComposerInput;
	}

	setSelectionRange(start: number, end: number): void {
		this.selectionStart = start;
		this.selectionEnd = end;
	}

	focus(): void {
		this.ownerDocument.activeElement = this.asHtml();
	}

	dispatchEvent(_event: Event): boolean {
		return true;
	}
}

class FakeDocument {
	readonly body: FakeElement;
	readonly documentElement = {
		clientWidth: 390,
		clientHeight: 800,
	};
	activeElement: Element | null = null;

	constructor(readonly defaultView: FakeWindow) {
		this.body = new FakeElement("body", this);
	}

}

class FakeWindow {
	innerWidth = 390;
	innerHeight = 800;
	readonly HTMLElement = FakeElement;
	readonly Event = class {
		constructor(
			readonly type: string,
			readonly init?: EventInit,
		) {}
	} as unknown as typeof Event;
	readonly visualViewport = {
		offsetTop: 0,
		offsetLeft: 0,
		width: 390,
		height: 800,
	};
	private nextFrameId = 1;
	private readonly frames = new Map<number, FrameRequestCallback>();

	requestAnimationFrame(callback: FrameRequestCallback): number {
		const id = this.nextFrameId;
		this.nextFrameId += 1;
		this.frames.set(id, callback);
		return id;
	}

	cancelAnimationFrame(id: number): void {
		this.frames.delete(id);
	}

	flushAnimationFrames(): void {
		const frames = Array.from(this.frames.entries());
		this.frames.clear();
		for (const [id, callback] of frames) {
			callback(id);
		}
	}

	getComputedStyle(_element: Element): CSSStyleDeclaration {
		return {
			wordBreak: "normal",
			boxSizing: "border-box",
			minHeight: "0px",
			padding: "0px",
			paddingTop: "0px",
			paddingBottom: "0px",
			paddingLeft: "0px",
			paddingRight: "0px",
			border: "0px",
			borderTopWidth: "0px",
			borderBottomWidth: "0px",
			borderLeftWidth: "0px",
			borderRightWidth: "0px",
			font: "14px sans-serif",
			lineHeight: "18px",
			letterSpacing: "0px",
			textTransform: "none",
		} as unknown as CSSStyleDeclaration;
	}
}
