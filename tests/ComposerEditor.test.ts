import { controlWindowClock } from "./helpers/windowClock";
import { mockDesktopSuggestionLayout, mockMobileSuggestionLayout } from "./helpers/mobilePopupFixture";
import { LocalComposerDraftStore, type LocalComposerDraft } from "../src/ui/LocalComposerDraftStore";
import test, { before } from "node:test";
import assert from "node:assert/strict";
import { JSDOM, VirtualConsole } from "jsdom";
import { EditorSelection, EditorState, StateEffect, Transaction } from "@codemirror/state";
import { cursorCharLeft, cursorCharRight, cursorLineStart, cursorLineEnd, deleteCharBackward, deleteCharForward, redo, undo, undoDepth } from "@codemirror/commands";
import { runComposerCommand } from "../src/utils/composerCommands";
import { registerComposerToolGesture } from "../src/ui/ComposerToolGesture";
import { composerParser as parser } from "../src/utils/composerSyntax";
import { ensureObsidianStub } from "./helpers/obsidianStub";
import { composerMarkdownFixtures } from "./fixtures/composerMarkdown";
import type { ComposerImageCapture } from "../src/ui/ComposerImageController";
import { NativeImagePickerController } from "../src/ui/NativeImagePickerController";
import { composerImageLinks, setComposerImageLinks } from "../src/ui/ComposerImageState";
import { AttachmentService, type ImageAttachment } from "../src/services/AttachmentService";

type ComposerEditor = import("../src/ui/ComposerEditor").ComposerEditor;
let ComposerEditor: typeof import("../src/ui/ComposerEditor").ComposerEditor;
type ComposerImageController = import("../src/ui/ComposerImageController").ComposerImageController;
let ComposerImageController: typeof import("../src/ui/ComposerImageController").ComposerImageController;

before(async () => {
	await ensureObsidianStub();
	({ ComposerEditor } = await import("../src/ui/ComposerEditor"));
	({ ComposerImageController } = await import("../src/ui/ComposerImageController"));
});

function environment(value: string, colorHighlights = false, setupWindow?: (win: JSDOM["window"]) => void) {
	const errors: Error[] = [];
	const virtualConsole = new VirtualConsole();
	virtualConsole.on("jsdomError", error => errors.push(error));
	const dom = new JSDOM("<!doctype html><body><div id='host'></div></body>", { pretendToBeVisual: true, virtualConsole });
	const win = dom.window;
	setupWindow?.(win);
	Object.assign(win.Node.prototype, {
		createEl(this: HTMLElement, tag: string) { return this.appendChild(this.ownerDocument.createElement(tag)); },
		createSpan(this: HTMLElement) { return this.createEl("span"); },
	});
	// jsdom 没有原生布局 API；让 CodeMirror 的测量临时节点能正常完成清理。
	win.Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
	win.Range.prototype.getBoundingClientRect = () => new win.DOMRect();
	const previous = new Map<string, PropertyDescriptor | undefined>();
	for (const name of ["createSpan", "window", "document", "MutationObserver", "Node", "HTMLElement", "Window", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
		previous.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
		const source = name === "createSpan" ? () => win.document.createElement("span") : name === "window" ? win : (win as unknown as Record<string, unknown>)[name];
		Object.defineProperty(globalThis, name, { configurable: true, writable: true, value: typeof source === "function" && name !== "Node" && name !== "HTMLElement" && name !== "MutationObserver" && name !== "Window" ? source.bind(win) : source });
	}
	const editor = new ComposerEditor(win.document.getElementById("host")!, value, "label", "Write here", colorHighlights);
	return { editor, win, close() {
		editor.destroy(); dom.window.close();
		for (const [name, descriptor] of previous) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		}
		assert.deepEqual(errors, [], "DOM 事件异常必须使测试失败");
	} };
}

test("当前列表命令覆盖单行、类型转换和多行选择，并精确撤销", () => {
	for (const [initial, from, to, command, expected] of [
		["hello", 5, 5, "bullet", "- hello"],
		["hello", 5, 5, "ordered", "1. hello"],
		["- hello", 7, 7, "ordered", "1. hello"],
		["a\nb\nc", 0, 5, "bullet", "- a\n- b\n- c"],
		["a\nb\nc", 0, 5, "ordered", "1. a\n2. b\n3. c"],
	] as const) {
		const { editor, close } = environment(initial);
		try {
			editor.input.setSelectionRange(from, to);
			const result = runComposerCommand(editor.input.value, from, to, command);
			assert.equal(result.type, "changed");
			if (result.type !== "changed") throw new Error("Expected list conversion");
			editor.apply(result.edit);
			assert.equal(editor.input.value, expected);
			undo(editor.view);
			assert.equal(editor.input.value, initial);
			assert.deepEqual([editor.input.selectionStart, editor.input.selectionEnd], [from, to]);
		} finally { close(); }
	}
});

test("浮标返回焦点时恢复编辑状态选区而非旧 DOM 光标", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	for (const value of ["plain", "**bold** ==highlight==", "[[Note]] tail"]) {
		const { editor, win, close } = environment(value);
		try {
			editor.view.focus();
			editor.input.blur();
			const next = value + " @2026-09-13 ";
			editor.apply({ value: next, anchor: next.length, head: next.length });
			win.document.getSelection()!.collapse(editor.input, 0);
			(KnomoView.prototype as unknown as { focusComposerInputNow(this: unknown, resize: boolean, viewport: boolean): void })
				.focusComposerInputNow.call({ inputEl: editor.input }, false, false);
			const selection = win.document.getSelection()!;
			assert.equal(editor.view.posAtDOM(selection.anchorNode!, selection.anchorOffset), next.length);
			assert.equal(editor.input.selectionStart, next.length);
			assert.equal(editor.input.value, next);
		} finally { close(); }
	}
});

test("移动草稿聚焦期间宿主重置光标后仍恢复最后编辑选区，不改变正文和撤销", async () => {
	const { KnomoView } = await import("../src/ui/KnomoView");
	for (const [anchor, head] of [[18, 18], [9, 3]]) {
		const f = environment("first line\nsecond!");
		try {
			f.editor.view.dispatch({ selection: { anchor, head } });
			const history = undoDepth(f.editor.view.state), context = f.editor.capture();
			// 模拟移动 WebView 在原生 focus 事件中将 contenteditable 选区置于开头。
			f.editor.input.addEventListener("focus", () => f.editor.view.dispatch({ selection: { anchor: 0 } }), { once: true });
			(KnomoView.prototype as unknown as { focusComposerInputNow(this: unknown, resize: boolean, viewport: boolean): void })
				.focusComposerInputNow.call({ inputEl: f.editor.input }, false, false);
			assert.equal(f.editor.input.ownerDocument.activeElement, f.editor.input);
			assert.deepEqual([f.editor.view.state.selection.main.anchor, f.editor.view.state.selection.main.head], [anchor, head]);
			assert.equal(f.editor.input.value, "first line\nsecond!");
			assert.equal(undoDepth(f.editor.view.state), history);
			assert.equal(context.valid(), true);
		} finally { f.close(); }
	}
});

test("real EditorView keeps one Markdown state, atomic toolbar history and session invalidation", async () => {
	const { editor, close } = environment("中文 memo");
	try {
		editor.view.focus();
		await new Promise(resolve => setTimeout(resolve, 30));
		assert.equal(editor.view.dom.classList.contains("knomo-composer-editor"), true);
		editor.input.setSelectionRange(0, 2, "backward");
		const selection = editor.view.state.selection.main;
		const command = runComposerCommand(editor.input.value, selection.anchor, selection.head, "bold");
		assert.equal(command.type, "changed");
		const context = editor.capture();
		if (command.type === "changed") editor.apply(command.edit);
		assert.equal(context.valid(), false);
		assert.equal(editor.input.value, "**中文** memo");
		assert.equal(editor.input.selectionDirection, "backward");
		assert.equal(undoDepth(editor.view.state), 1);
		undo(editor.view);
		assert.equal(editor.input.value, "中文 memo");
		assert.equal(editor.input.selectionStart, 0);
		assert.equal(editor.input.selectionEnd, 2);
		redo(editor.view);
		assert.equal(editor.input.value, "**中文** memo");
		editor.reset("another Memo");
		assert.equal(editor.input.classList.contains("knomo-composer-input"), true);
		assert.equal(editor.view.dom.classList.contains("knomo-composer-editor"), true);
		assert.equal(undo(editor.view), false);
		assert.equal(editor.input.value, "another Memo");
		assert.equal(editor.view.dom.querySelector("textarea"), null);
	} finally { close(); }
});

test("natural-language keyboard hints survive focus, editing and draft reset", async () => {
	const { editor, close } = environment("hello");
	try {
		const check = () => {
			for (const [name, value] of Object.entries({ inputmode: "text", spellcheck: "true", autocorrect: "on", autocapitalize: "sentences", writingsuggestions: "true" })) {
				assert.equal(editor.input.getAttribute(name), value);
			}
		};
		check();
		editor.view.focus();
		await new Promise(resolve => setTimeout(resolve, 30));
		check();
		editor.apply({ value: "hello world", anchor: 11, head: 11 });
		check();
		editor.reset("new draft");
		check();
	} finally { close(); }
});

test("rendered elements use semantic Markdown and native checkbox styling without mutating source", () => {
	const value = "- [ ] 待办\n- [x] 完成\n- 项目\n\n12) 编号\n\n**粗体** ==高亮== [[链接]]\nend";
	const { editor, win, close } = environment(value);
	try {
		const checkboxes = editor.input.querySelectorAll<HTMLInputElement>("input.task-list-item-checkbox");
		assert.equal(checkboxes.length, 2);
		assert.equal(checkboxes[0].checked, false);
		assert.equal(checkboxes[1].checked, true);
		assert.equal(checkboxes[0].tabIndex, 0);
		assert.equal(editor.input.querySelectorAll(".knomo-composer-list-line").length, 4);
		assert.equal(editor.input.querySelectorAll(".knomo-composer-task-line.is-checked").length, 1);
		assert.equal(editor.input.querySelectorAll(".knomo-composer-bullet-marker ul > li").length, 1);
		assert.equal(editor.input.querySelector(".knomo-composer-bullet-marker")?.textContent, "");
		assert.equal(editor.input.querySelector<HTMLOListElement>(".knomo-composer-ordered-marker ol")?.start, 12);
		assert.equal(editor.input.querySelectorAll(".knomo-composer-ordered-marker ol > li").length, 1);
		assert.equal(editor.input.querySelector("strong")?.textContent, "粗体");
		assert.equal(editor.input.querySelector("mark")?.textContent, "高亮");
		assert.equal(editor.input.querySelector("a.internal-link")?.textContent, "链接");
		assert.equal(editor.input.querySelector("a.internal-link")?.hasAttribute("href"), false);
		checkboxes[0].dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
		assert.equal(editor.input.selectionStart, value.length);
		assert.equal(editor.input.querySelectorAll("input.task-list-item-checkbox").length, 2);
		assert.equal(editor.input.value, value);
		assert.equal(undoDepth(editor.view.state), 0);
		editor.input.setSelectionRange(value.length, value.length);
		assert.equal(editor.input.querySelectorAll("input.task-list-item-checkbox").length, 2);
	} finally { close(); }
});

test("async insertion handles remain invalid after edit-undo, new context, and destruction", () => {
	const { editor, close } = environment("original");
	try {
		const first = editor.capture();
		editor.apply({ value: "changed", anchor: 7, head: 7 });
		undo(editor.view);
		assert.equal(editor.input.value, "original");
		assert.equal(first.valid(), false);
		assert.equal(first.sameSession(), true);
		const second = editor.capture();
		editor.invalidateContext();
		assert.equal(second.valid(), false);
		assert.equal(second.sameSession(), false);
		const third = editor.capture();
		editor.destroy();
		assert.equal(third.valid(), false);
	} finally { close(); }
});

test("real decorations reveal locally without editing Markdown or selection or undo history", () => {
	const value = "- [ ] **one** and **two**\nend";
	const { editor, close } = environment(value);
	try {
		assert.equal(editor.input.querySelectorAll(".knomo-composer-bold").length, 2);
		assert.equal(editor.input.querySelectorAll(".knomo-composer-marker").length, 1);
		editor.input.setSelectionRange(9, 9);
		assert.equal(editor.input.querySelectorAll(".knomo-composer-bold").length, 1);
		assert.equal(editor.input.querySelectorAll(".knomo-composer-marker").length, 1);
		editor.input.setSelectionRange(6, 6);
		assert.equal(editor.input.querySelectorAll(".knomo-composer-marker").length, 1);
		assert.equal(editor.input.value, value);
		assert.equal(editor.input.selectionStart, 6);
		assert.equal(undoDepth(editor.view.state), 0);
		editor.input.setSelectionRange(0, value.length);
		assert.equal(editor.view.state.sliceDoc(editor.input.selectionStart, editor.input.selectionEnd), value);
	} finally { close(); }
});

test("native newline correction joins the input transaction but paste and undo remain literal", () => {
	const { editor, close } = environment("- [x] done");
	try {
		editor.view.dispatch({ changes: { from: 10, insert: "\n" }, selection: { anchor: 11 }, annotations: Transaction.userEvent.of("input.type") });
		assert.equal(editor.input.value, "- [x] done\n- [ ] ");
		assert.equal(undoDepth(editor.view.state), 1);
		undo(editor.view);
		assert.equal(editor.input.value, "- [x] done");
		editor.view.dispatch({ changes: { from: 10, insert: "\n" }, selection: { anchor: 11 }, annotations: Transaction.userEvent.of("input.paste") });
		assert.equal(editor.input.value, "- [x] done\n");
	} finally { close(); }
});

test("editor only installs ordinary text keys and Shift-Enter remains a literal newline", () => {
	const { editor, win, close } = environment("- item");
	try {
		editor.input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "K", ctrlKey: true, shiftKey: true, bubbles: true }));
		assert.equal(editor.input.value, "- item");
		editor.input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
		assert.equal(editor.input.value, "- item\n");
	} finally { close(); }
});

test("composition events leave pending native DOM and editor state untouched", async () => {
	const { editor, win, close } = environment("ni");
	try {
		editor.view.focus();
		await new Promise(resolve => setTimeout(resolve, 30));
		const state = editor.view.state;
		const text = editor.input.querySelector(".cm-line")!.firstChild!;
		text.nodeValue = "你";
		win.document.getSelection()!.collapse(text, 1);
		editor.input.dispatchEvent(new win.CompositionEvent("compositionstart", { bubbles: true }));
		assert.equal(editor.view.state, state, "compositionstart must not dispatch over pending DOM input");
		assert.equal(editor.input.textContent, "你");
		editor.input.dispatchEvent(new win.CompositionEvent("compositionend", { data: "你", bubbles: true }));
		await new Promise(resolve => setTimeout(resolve, 80));
		assert.equal(editor.input.value, "你");
		assert.equal(editor.input.textContent, "你");
		assert.equal(editor.input.selectionStart, 1);
		assert.equal(editor.composing, false);
		undo(editor.view);
		assert.equal(editor.input.value, "ni");
	} finally { close(); }
});

test("composition defers Markdown parsing until native input settles", async t => {
	const { editor, win, close } = environment("**bold**\n");
	const parse = t.mock.method(parser, "parse");
	try {
		editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
		for (const text of ["n", "ni", "你"]) {
			editor.view.dispatch({ changes: { from: 9, to: editor.view.state.doc.length, insert: text },
				selection: { anchor: 9 + text.length }, annotations: Transaction.userEvent.of("input.type.compose") });
		}
		assert.equal(parse.mock.callCount(), 0, "preedit changes must not parse the full draft");
		assert.equal(editor.input.querySelector("strong")?.textContent, "bold", "普通候选文字不能撤销前文装饰");
		editor.input.dispatchEvent(new win.CompositionEvent("compositionend", { data: "你" }));
		await new Promise(resolve => setTimeout(resolve, 80));
		assert.equal(parse.mock.callCount(), 1);
		assert.equal(editor.input.value, "**bold**\n你");
		assert.equal(editor.input.querySelector("strong")?.textContent, "bold");
		assert.equal(editor.composing, false);
	} finally { parse.mock.restore(); close(); }
});

test("composition completion reads the last native replacement before notifying consumers", async () => {
	const { editor, win, close } = environment("ni");
	try {
		editor.view.focus();
		await new Promise(resolve => setTimeout(resolve, 30));
		const committed: string[] = [];
		editor.input.addEventListener("composer-compositionend", () => {
			assert.equal(editor.composing, false);
			committed.push(editor.input.value);
		});
		editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
		editor.input.dispatchEvent(new win.CompositionEvent("compositionend", { data: "你" }));
		await Promise.resolve();
		assert.equal(editor.composing, true);
		assert.deepEqual(committed, []);
		const text = editor.input.querySelector(".cm-line")!.firstChild!;
		text.nodeValue = "你";
		win.document.getSelection()!.collapse(text, 1);
		editor.input.dispatchEvent(new win.InputEvent("input", { inputType: "insertText", data: "你" }));
		await new Promise(resolve => setTimeout(resolve, 80));
		assert.deepEqual(committed, ["你"]);
		assert.equal(editor.input.value, "你");
	} finally { close(); }
});

test("rapid compositions and reset invalidate older completion callbacks", async () => {
	const { editor, win, close } = environment("draft");
	try {
		let completed = 0;
		editor.input.addEventListener("composer-compositionend", () => completed++);
		editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
		editor.input.dispatchEvent(new win.CompositionEvent("compositionend"));
		editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
		await new Promise(resolve => setTimeout(resolve, 60));
		assert.equal(completed, 0);
		assert.equal(editor.composing, true);
		assert.equal(editor.apply({ value: "wrong", anchor: 5, head: 5 }), false);
		editor.input.dispatchEvent(new win.CompositionEvent("compositionend"));
		await new Promise(resolve => setTimeout(resolve, 60));
		assert.equal(completed, 1);
		assert.equal(editor.composing, false);
		editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
		editor.input.dispatchEvent(new win.CompositionEvent("compositionend"));
		editor.reset("new draft");
		await new Promise(resolve => setTimeout(resolve, 60));
		assert.equal(completed, 1);
		assert.equal(editor.input.value, "new draft");
		assert.equal(editor.composing, false);
	} finally { close(); }
});

test("unchanged editability does not dispatch during native composition", () => {
	const { editor, win, close } = environment("draft");
	try {
		editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
		const state = editor.view.state;
		editor.input.disabled = false;
		assert.equal(editor.view.state, state);
		assert.equal(editor.composing, true);
	} finally { close(); }
});

test("composition blocks toolbar edits and candidate confirmation propagation", async () => {
	const { editor, win, close } = environment("中文");
	try {
		editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
		assert.equal(editor.apply({ value: "changed", anchor: 7, head: 7 }), false);
		assert.equal(editor.input.value, "中文");
		let forwarded = 0;
		editor.input.addEventListener("keydown", () => forwarded++);
		editor.input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
		assert.equal(forwarded, 0);
		assert.equal(undoDepth(editor.view.state), 0);
	} finally { close(); }
});

test("toolbar Tap executes once, Swipe never executes and configuration does not reset editor", () => {
	const { editor, win, close } = environment("draft");
	try {
		const tools = win.document.createElement("div");
		const button = tools.appendChild(win.document.createElement("button"));
		button.dataset.action = "insert-bold";
		win.document.body.appendChild(tools);
		let calls = 0;
		const cleanup = registerComposerToolGesture(tools, () => calls++);
		const pointer = (type: string, x: number) => {
			const event = new win.MouseEvent(type, { clientX: x, bubbles: true, cancelable: true });
			Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: "touch" } });
			button.dispatchEvent(event);
		};
		pointer("pointerdown", 0); pointer("pointermove", 20); pointer("pointerup", 20);
		button.dispatchEvent(new win.MouseEvent("click", { bubbles: true, detail: 1 }));
		assert.equal(calls, 0);
		pointer("pointerdown", 0); pointer("pointerup", 0);
		button.dispatchEvent(new win.MouseEvent("click", { bubbles: true, detail: 1 }));
		assert.equal(calls, 1);
		editor.input.setSelectionRange(1, 4);
		const context = editor.capture();
		button.hidden = true;
		assert.equal(editor.input.value, "draft");
		assert.equal(editor.input.selectionStart, 1);
		assert.equal(context.valid(), true);
		cleanup();
	} finally { close(); }
});

test("toolbar gesture ignores a hover move without an active pointer", () => {
	const errors: Error[] = [];
	const virtualConsole = new VirtualConsole();
	virtualConsole.on("jsdomError", error => errors.push(error));
	const dom = new JSDOM("<!doctype html><body></body>", { virtualConsole });
	const tools = dom.window.document.createElement("div");
	const button = tools.appendChild(dom.window.document.createElement("button"));
	button.dataset.action = "insert-bold";
	dom.window.document.body.appendChild(tools);
	const cleanup = registerComposerToolGesture(tools, () => assert.fail("hover move must not run an action"));
	try {
		const hover = new dom.window.MouseEvent("pointermove", { bubbles: true });
		Object.defineProperty(hover, "pointerType", { value: "mouse" });
		button.dispatchEvent(hover);
		assert.deepEqual(errors, []);
	} finally {
		cleanup();
		dom.window.close();
	}
});

test("desktop toolbar dragging scrolls without activating a tool and the next click still works", () => {
	const dom = new JSDOM("<div id='tools'><button data-action='insert-bold'>Bold</button></div>");
	const tools = dom.window.document.getElementById("tools")!;
	const button = tools.querySelector("button")!;
	Object.defineProperties(tools, { clientWidth: { value: 100 }, scrollWidth: { value: 300 } });
	let captured: number | null = null;
	Object.assign(tools, {
		setPointerCapture: (id: number) => { captured = id; },
		hasPointerCapture: (id: number) => captured === id,
		releasePointerCapture: () => { captured = null; },
	});
	let calls = 0;
	const cleanup = registerComposerToolGesture(tools, () => calls++, undefined, true);
	const pointer = (type: string, x: number, target: HTMLElement = button, pointerType = "mouse") => {
		const event = new dom.window.MouseEvent(type, { clientX: x, bubbles: true, cancelable: true, button: 0 });
		Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: pointerType } });
		target.dispatchEvent(event);
	};
	try {
		pointer("pointerdown", 80);
		pointer("pointermove", 76);
		assert.equal(tools.scrollLeft, 0);
		pointer("pointermove", 40);
		assert.equal(tools.scrollLeft, 40);
		assert.equal(captured, 1);
		pointer("pointerup", 40, tools);
		button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, detail: 1 }));
		assert.equal(calls, 0);
		assert.equal(captured, null);
		pointer("pointerdown", 20); pointer("pointerup", 20);
		button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, detail: 1 }));
		assert.equal(calls, 1);
		pointer("pointerdown", 80, tools); pointer("pointermove", 60, tools);
		assert.equal(tools.scrollLeft, 60);
		pointer("pointercancel", 60, tools);
		assert.equal(captured, null);
		button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, detail: 1 }));
		assert.equal(calls, 1);
		button.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, detail: 0 }));
		assert.equal(calls, 2);
		pointer("pointerdown", 80); pointer("pointermove", 40);
		cleanup();
		assert.equal(captured, null);
		pointer("pointermove", 20);
		assert.equal(tools.scrollLeft, 100);
	} finally { cleanup(); dom.window.close(); }
});

test("Tag Suggest uses the same editor transaction and preserves IME and save shortcut priority", async () => {
	await ensureObsidianStub();
	const { KnomoTagSuggest } = await import("../src/ui/KnomoTagSuggest");
	const { editor, win, close } = environment("#");
	const clock = controlWindowClock(win as unknown as Window);
	const prototype = win.HTMLElement.prototype as unknown as Record<string, unknown>;
	prototype.createDiv = function(this: HTMLElement, options: { cls?: string }) {
		const child = this.ownerDocument.createElement("div");
		child.className = options.cls ?? "";
		this.appendChild(child);
		return child;
	};
	prototype.setText = function(this: HTMLElement, text: string) { this.textContent = text; };
	prototype.empty = function(this: HTMLElement) { this.replaceChildren(); };
	prototype.addClass = function(this: HTMLElement, name: string) { this.classList.add(name); };
	prototype.removeClass = function(this: HTMLElement, name: string) { this.classList.remove(name); };
	prototype.toggleClass = function(this: HTMLElement, name: string, enabled: boolean) { this.classList.toggle(name, enabled); };
	prototype.scrollIntoView = () => undefined;
	mockDesktopSuggestionLayout(editor.input);
	let selections = 0;
	const suggest = new KnomoTagSuggest({} as never, editor.input, () => { selections++; }, {
		watchSuggestions: () => () => {}, getSnapshot: () => ({ revision: 1, suggestions: ["alpha", "beta"] }), ensureReady: async () => undefined,
	} as never);
	const unregister = suggest.registerLifecycle();
	try {
		editor.view.focus();
		suggest.refresh();
		assert.equal(win.document.querySelectorAll(".suggestion-item").length, 2);
		const key = (type: string, key: string) => editor.input.dispatchEvent(new win.KeyboardEvent(type, { key, bubbles: true, cancelable: true }));
		const popover = win.document.querySelector<HTMLElement>(".suggestion-container")!;
		const list = popover.querySelector<HTMLElement>(".knomo-suggest-list")!;
		const second = list.children[1] as HTMLElement;
		const hover = new win.MouseEvent("pointermove", { bubbles: true });
		Object.defineProperty(hover, "pointerType", { value: "mouse" });
		second.dispatchEvent(hover);
		assert.equal(second.getAttribute("aria-selected"), "true");
		const first = list.children[0] as HTMLElement;
		Object.defineProperties(first, { offsetTop: { value: 0 }, offsetHeight: { value: 44 } });
		Object.defineProperty(list, "clientHeight", { value: 44 });
		list.scrollTop = 80;
		key("keydown", "ArrowDown"); key("keyup", "ArrowDown");
		assert.equal(win.document.querySelector(".suggestion-container"), popover);
		assert.equal(list.scrollTop, 0, "键盘选择只滚动内层列表，松键不重置列表 DOM");
		assert.equal(popover.scrollTop, 0);
		assert.equal(first.getAttribute("aria-selected"), "true");
		assert.equal(key("keydown", "Escape"), false);
		key("keyup", "Escape");
		assert.equal(win.document.querySelector(".suggestion-container"), null);
		assert.equal(key("keydown", "Escape"), true);
		editor.apply({ value: "#a", anchor: 2, head: 2 });
		key("keyup", "a");
		assert.notEqual(win.document.querySelector(".suggestion-container"), null);
		editor.input.blur();
		key("keyup", "a");
		assert.equal(win.document.querySelector(".suggestion-container"), null);
		editor.view.focus();
		suggest.open();
		editor.reset("#");
		key("keyup", "Escape");
		assert.equal(win.document.querySelector(".suggestion-container"), null);
		editor.view.focus();
		suggest.open();
		editor.invalidateContext();
		key("keyup", "Escape");
		assert.equal(win.document.querySelector(".suggestion-container"), null);
		suggest.open();
		assert.equal(suggest.handleKeydown(new win.KeyboardEvent("keydown", { key: "Enter", ctrlKey: true })), false);
		assert.equal(suggest.handleKeydown(new win.KeyboardEvent("keydown", { key: "Enter", isComposing: true })), false);
		assert.equal(editor.input.value, "#");
		assert.equal(suggest.handleKeydown(new win.KeyboardEvent("keydown", { key: "ArrowDown" })), true);
		assert.equal(suggest.handleKeydown(new win.KeyboardEvent("keydown", { key: "Enter" })), true);
		assert.equal(editor.input.value, "#beta ");
		assert.equal(editor.input.selectionStart, 6);
		assert.equal(win.document.querySelector(".suggestion-container"), null);
		undo(editor.view);
		assert.equal(editor.input.value, "#");
		for (const gesture of ["tap", "scroll", "cancel", "reset", "mouse"] as const) {
			editor.reset("#"); editor.view.focus(); suggest.open();
			await clock.advance(16);
			const target = win.document.querySelectorAll<HTMLElement>(".suggestion-item")[1];
			const before = selections;
			const pointer = (type: string, y = 0) => {
				const event = new win.MouseEvent(type, { bubbles: true, cancelable: true, clientY: y });
				Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: gesture === "mouse" ? "mouse" : "touch" } });
				target.dispatchEvent(event);
			};
			pointer("pointerdown");
			assert.equal(editor.input.value, "#", "按下不能选中，必须允许滚动");
			if (gesture === "scroll") pointer("pointermove", 30);
			if (gesture === "cancel") pointer("pointercancel");
			if (gesture === "reset") editor.reset("#new-session");
			pointer("pointerup", gesture === "scroll" ? 30 : 0);
			if (gesture === "tap") assert.equal(editor.input.value, "#beta ", "触摸松手应先于兼容鼠标事件填入标签");
			if (gesture === "tap") {
				// 候选项已经移除：后续事件会重新命中编辑器或蒙层，而非旧候选 DOM。
				const backdrop = win.document.body.appendChild(win.document.createElement("div"));
				let closed = 0;
				backdrop.addEventListener("click", () => { closed++; editor.input.blur(); });
				const end = new win.Event("touchend", { bubbles: true, cancelable: true });
				Object.defineProperty(end, "changedTouches", { value: [{ clientX: 0, clientY: 0 }] });
				assert.equal(editor.input.dispatchEvent(end), false);
				if (editor.input.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true, cancelable: true }))) {
					editor.input.setSelectionRange(0, 0);
				}
				backdrop.dispatchEvent(new win.MouseEvent("mouseup", { bubbles: true, cancelable: true }));
				backdrop.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
				assert.equal(closed, 0);
				assert.equal(editor.input.selectionStart, 6);
				assert.equal(win.document.activeElement, editor.input);
				// 下一次主动点击仍应正常到达下层。
				backdrop.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true }));
				backdrop.dispatchEvent(new win.MouseEvent("click", { bubbles: true, detail: 1 }));
				assert.equal(closed, 1);
				editor.view.focus(); backdrop.remove();
			}
			// 已关闭的候选不再接收兼容事件；仍显示的候选须防止 mousedown 夺走焦点。
			if (gesture !== "tap") {
				if (target.dispatchEvent(new win.MouseEvent("mousedown", { bubbles: true, cancelable: true }))) editor.input.blur();
				target.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
			}
			const chosen = gesture === "tap" || gesture === "mouse";
			assert.equal(selections, before + (chosen ? 1 : 0), gesture);
			assert.equal(editor.input.value, chosen ? "#beta " : gesture === "reset" ? "#new-session" : "#", gesture);
			if (chosen) {
				assert.equal(win.document.activeElement, editor.input);
				assert.equal(undoDepth(editor.view.state), 1);
				undo(editor.view); assert.equal(editor.input.value, "#");
			}
		}
		for (const release of ["next-pointer", "terminal-click", "reset", "timeout", "unregister"] as const) {
			editor.reset("#"); editor.view.focus(); suggest.open();
			await clock.advance(16);
			const target = win.document.querySelectorAll<HTMLElement>(".suggestion-item")[1];
			for (const type of ["pointerdown", "pointerup"]) {
				const event = new win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 40, clientY: 80 });
				Object.defineProperties(event, { pointerId: { value: 2 }, pointerType: { value: "touch" } });
				target.dispatchEvent(event);
			}
			const click = (x = 40, detail = 1) => editor.input.dispatchEvent(new win.MouseEvent("click", {
				bubbles: true, cancelable: true, clientX: x, clientY: 80, detail,
			}));
			assert.equal(click(200), true, "不同位置的点击不能被吞掉");
			assert.equal(click(40, 0), true, "键盘/辅助功能激活不能被吞掉");
			if (release === "next-pointer") editor.input.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true }));
			if (release === "terminal-click") assert.equal(click(), false);
			if (release === "reset") editor.reset("new session");
			if (release === "timeout") await clock.advance(650);
			if (release === "unregister") unregister();
			assert.equal(click(), true, release);
			assert.equal(target.dispatchEvent(new win.MouseEvent("mousedown", {
				bubbles: true, cancelable: true, clientX: 40, clientY: 80,
			})), true, `${release}: 原候选上的尾随防护也须释放`);
		}
	} finally { unregister(); clock.restore(); close(); }
});

test("mobile Tag Suggest accepts row taps and rejects stale or scrolling gestures", async () => {
	await ensureObsidianStub();
	const { KnomoTagSuggest } = await import("../src/ui/KnomoTagSuggest");
	const { editor, win, close } = environment("before #alph after");
	const clock = controlWindowClock(win as unknown as Window);
	const prototype = win.HTMLElement.prototype as unknown as Record<string, unknown>;
	prototype.createDiv = function(this: HTMLElement, options: { cls?: string }) {
		const child = this.ownerDocument.createElement("div");
		child.className = options.cls ?? "";
		this.appendChild(child);
		return child;
	};
	prototype.setText = function(this: HTMLElement, value: string) { this.textContent = value; };
	prototype.empty = function(this: HTMLElement) { this.replaceChildren(); };
	prototype.addClass = function(this: HTMLElement, name: string) { this.classList.add(name); };
	prototype.removeClass = function(this: HTMLElement, name: string) { this.classList.remove(name); };
	prototype.toggleClass = function(this: HTMLElement, name: string, enabled: boolean) { this.classList.toggle(name, enabled); };
	(win.document.getElementById("host") as HTMLElement).classList.add("knomo-mobile-composer-layer");
	mockMobileSuggestionLayout(editor.input);
	let selections = 0;
	let tags = ["alpha"];
	let tagRevision = 1;
	const suggest = new KnomoTagSuggest({} as never, editor.input, () => { selections++; }, {
		watchSuggestions: () => () => {}, getSnapshot: () => ({ revision: tagRevision, suggestions: tags }), ensureReady: async () => undefined,
	} as never);
	const unregister = suggest.registerLifecycle();
	const initial = "before #alph after";
	const open = async (count = 1) => {
		editor.reset(initial);
		editor.input.setSelectionRange(12, 12);
		editor.view.focus();
		suggest.open();
		await clock.advance(16);
		const popup = win.document.querySelector<HTMLElement>(".knomo-tag-suggest-mobile")!;
		assert.ok(popup);
		const list = popup.querySelector<HTMLElement>(".knomo-suggest-list")!;
		assert.equal(list.children.length, count);
		assert.equal(popup.parentElement, win.document.body);
		return { popup, list, row: list.children[0] as HTMLElement };
	};
	const pointer = (target: HTMLElement, type: string, x = 20, y = 20, id = 1) => {
		const event = new win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
		Object.defineProperties(event, { pointerId: { value: id }, pointerType: { value: "touch" } });
		target.dispatchEvent(event);
	};
	try {
		for (const targetKind of ["row", "label", "held-label"] as const) {
			const { row } = await open();
			const target = targetKind === "row" ? row : row.firstElementChild as HTMLElement;
			const before = selections;
			pointer(target, "pointerdown");
			if (targetKind === "held-label") await clock.advance(650);
			assert.equal(editor.input.value, initial, "停留期间不能提前补全");
			pointer(target, "pointermove", 24, 23);
			pointer(target, "pointerup", 24, 23);
			assert.equal(editor.input.value, "before #alpha after");
			assert.equal(editor.input.selectionStart, 14);
			assert.equal(win.document.activeElement, editor.input);
			assert.equal(selections, before + 1);
			assert.equal(win.document.querySelector(".knomo-tag-suggest-mobile"), null);
			assert.equal(target.isConnected, false);
			// TouchEvent 保留最初触点目标：即使已移除，touchend 仍须被取消。
			const end = new win.Event("touchend", { bubbles: true, cancelable: true });
			Object.defineProperty(end, "changedTouches", { value: [{ clientX: 24, clientY: 23 }] });
			assert.equal(target.dispatchEvent(end), false, "脱离文档的候选不能漏掉 touchend");
			assert.equal(target.dispatchEvent(new win.MouseEvent("mousedown", {
				bubbles: true, cancelable: true, clientX: 24, clientY: 23,
			})), false);
			for (const type of ["mouseup", "click"]) {
				assert.equal(editor.input.dispatchEvent(new win.MouseEvent(type, {
					bubbles: true, cancelable: true, detail: 1, clientX: 24, clientY: 23,
				})), false, "重新命中 Composer 的尾随事件也须被取消");
			}
			assert.equal(editor.input.selectionStart, 14);
			assert.equal(selections, before + 1, "尾随事件不能重复选择");
			undo(editor.view);
			assert.equal(editor.input.value, initial);
			redo(editor.view);
			assert.equal(editor.input.value, "before #alpha after");
		}
		for (const invalid of ["up-distance", "return", "scroll", "scroll-event", "outside", "cancel", "second-finger", "selection", "composition", "readonly", "reset"] as const) {
			const { popup, list, row } = await open();
			const before = selections;
			pointer(row, "pointerdown");
			if (invalid === "return") { pointer(row, "pointermove", 40); pointer(row, "pointermove"); }
			if (invalid === "scroll") list.scrollTop = 12;
			if (invalid === "scroll-event") list.dispatchEvent(new win.Event("scroll"));
			if (invalid === "cancel") pointer(row, "pointercancel");
			if (invalid === "second-finger") pointer(row, "pointerdown", 20, 20, 2);
			if (invalid === "selection") editor.input.setSelectionRange(0, 0);
			if (invalid === "composition") editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
			if (invalid === "readonly") editor.setSaving(true);
			if (invalid === "reset") editor.reset("new draft");
			pointer(invalid === "outside" ? popup : row, "pointerup", invalid === "up-distance" ? 40 : 20);
			assert.equal(selections, before, invalid);
			assert.equal(editor.input.value, invalid === "reset" ? "new draft" : initial, invalid);
			if (invalid === "composition") editor.input.dispatchEvent(new win.CompositionEvent("compositionend"));
			if (invalid === "readonly") editor.setSaving(false);
			if (invalid === "scroll" || invalid === "scroll-event" || invalid === "cancel") {
				assert.equal(win.document.querySelector(".knomo-tag-suggest-mobile"), popup);
				pointer(row, "pointerdown"); pointer(row, "pointerup");
				assert.equal(selections, before + 1, "下一次独立 Tap 应可选择");
			}
		}
		tags = ["alpha", "alphabet"];
		tagRevision++;
		const { popup, list, row } = await open(2);
		assert.equal(list.children.length, 2);
		pointer(row, "pointerdown");
		pointer(list.children[1] as HTMLElement, "pointerup");
		assert.equal(editor.input.value, initial, "跨行松手不能选择相邻候选");
		pointer(row, "pointerdown");
		tags = ["alphabet", "alpha"];
		tagRevision++;
		suggest.refresh();
		assert.notEqual(win.document.querySelector(".knomo-tag-suggest-mobile"), popup);
		pointer(row, "pointerup");
		assert.equal(editor.input.value, initial, "候选重排后旧手势不能作用于新列表");
	} finally { unregister(); clock.restore(); close(); }
});

test("IME 的 229 确认键即使没有 isComposing 也不进入快捷键", () => {
	const { editor, win, close } = environment("draft");
	try {
		let shortcuts = 0;
		editor.input.addEventListener("keydown", () => { shortcuts++; });
		editor.input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", keyCode: 229, ctrlKey: true, bubbles: true }));
		assert.equal(shortcuts, 0);
		assert.equal(editor.input.value, "draft");
		editor.input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "a", bubbles: true }));
		assert.equal(shortcuts, 1);
	} finally { close(); }
});

test("saving freezes native and programmatic changes while retaining selection and history", () => {
	const { editor, close } = environment("draft");
	try {
		editor.apply({ value: "draft!", anchor: 6, head: 6 });
		const pending = editor.capture();
		editor.setSaving(true);
		assert.equal(pending.sameSession(), false);
		assert.equal(editor.input.disabled, false);
		assert.equal(editor.input.getAttribute("aria-readonly"), "true");
		for (const event of ["input.type", "input.paste", "input.drop", "input.toolbar"]) {
			editor.view.dispatch({ changes: { from: 0, insert: "bad" }, annotations: Transaction.userEvent.of(event) });
			assert.equal(editor.input.value, "draft!");
		}
		editor.view.dispatch({ changes: { from: 0, insert: "bad" }, filter: false });
		undo(editor.view); redo(editor.view);
		assert.equal(editor.apply({ value: "bad", anchor: 0, head: 0 }), false);
		assert.equal(editor.input.value, "draft!");
		editor.input.setSelectionRange(0, 5);
		assert.equal(editor.view.state.sliceDoc(editor.input.selectionStart, editor.input.selectionEnd), "draft");
		editor.setSaving(false);
		undo(editor.view);
		assert.equal(editor.input.value, "draft");
		editor.input.disabled = true;
		editor.setSaving(true); editor.setSaving(false);
		assert.equal(editor.input.disabled, true);
		assert.equal(editor.apply({ value: "bad", anchor: 0, head: 0 }), false);
	} finally { close(); }
});

test("CJK threshold changes with body and waits until composition settles", async () => {
	const { editor, win, close } = environment("中文");
	try {
		assert.equal(editor.input.getAttribute("data-cjk"), "false");
		editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
		editor.view.dispatch({ changes: { from: 2, insert: "这是中文测试文本" }, annotations: Transaction.userEvent.of("input.type.compose") });
		assert.equal(editor.input.getAttribute("data-cjk"), "false");
		editor.input.dispatchEvent(new win.CompositionEvent("compositionend"));
		await new Promise(resolve => setTimeout(resolve, 80));
		assert.equal(editor.input.getAttribute("data-cjk"), "true");
		editor.input.setSelectionRange(0, 2);
		assert.equal(editor.input.getAttribute("data-cjk"), "true");
	} finally { close(); }
});

test("every supported fixture keeps source through decoration, selection, paste and undo", () => {
	for (const fixture of composerMarkdownFixtures) {
		const value = fixture.text.replace(/\r\n/g, "\n");
		const { editor, close } = environment(value + "\n\nend");
		try {
			for (let pos = 0; pos <= value.length; pos++) {
				editor.input.setSelectionRange(pos, pos);
				assert.equal(editor.input.selectionStart, pos, fixture.name);
				assert.equal(editor.input.value, value + "\n\nend");
			}
			assert.equal(undoDepth(editor.view.state), 0);
			editor.input.setSelectionRange(0, value.length, "backward");
			assert.equal(editor.view.state.sliceDoc(editor.input.selectionStart, editor.input.selectionEnd), value);
			editor.view.dispatch({ changes: { from: 0, to: value.length, insert: "replacement" }, annotations: Transaction.userEvent.of("input.paste") });
			undo(editor.view);
			assert.equal(editor.input.value, value + "\n\nend");
			assert.equal(editor.input.selectionDirection, "backward");
		} finally { close(); }
	}
});

test("marker click, character keys, Home/End and reversed marker deletion address actual source", () => {
	const value = "1. first\n1. second\nend";
	const { editor, win, close } = environment(value);
	try {
		assert.deepEqual(Array.from(editor.input.querySelectorAll("ol"), n => n.start), [1, 2]);
		const marker = editor.input.querySelectorAll<HTMLElement>(".knomo-composer-marker")[1];
		marker.dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
		assert.equal(editor.input.selectionStart, 11);
		assert.equal(editor.input.querySelectorAll("ol").length, 1);
		cursorCharRight(editor.view);
		assert.equal(editor.input.selectionStart, 12);
		assert.deepEqual(Array.from(editor.input.querySelectorAll("ol"), n => n.start), [1, 2]);
		cursorCharLeft(editor.view);
		assert.equal(editor.input.selectionStart, 11);
		cursorLineStart(editor.view); assert.equal(editor.input.selectionStart, 9);
		cursorLineEnd(editor.view); assert.equal(editor.input.selectionStart, 18);
		editor.input.setSelectionRange(9, 11, "backward");
		assert.equal(editor.view.state.sliceDoc(9, 11), "1.");
		deleteCharBackward(editor.view);
		assert.equal(editor.input.value, "1. first\n second\nend");
		undo(editor.view); assert.equal(editor.input.value, value);
		assert.equal(editor.input.selectionDirection, "backward");
		deleteCharForward(editor.view); assert.equal(editor.input.value, "1. first\n second\nend");
	} finally { close(); }
});

test("checkbox pointer/click and Space change one draft character with exact X undo", () => {
	const { editor, win, close } = environment("+ [X] task\nend");
	try {
		const checkbox = () => editor.input.querySelector<HTMLInputElement>("input[type=checkbox]")!;
		assert.equal(checkbox().checked, true);
		assert.ok(checkbox().getAttribute("aria-label")?.includes("task"));
		assert.equal(checkbox().closest('[aria-hidden="true"]'), null);
		checkbox().dispatchEvent(new win.MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
		assert.equal(editor.input.value, "+ [X] task\nend");
		checkbox().click();
		assert.equal(editor.input.value, "+ [ ] task\nend");
		assert.equal(checkbox().checked, false);
		assert.equal(undoDepth(editor.view.state), 1);
		undo(editor.view); assert.equal(editor.input.value, "+ [X] task\nend");
		redo(editor.view); assert.equal(editor.input.value, "+ [ ] task\nend");
		checkbox().focus();
		checkbox().dispatchEvent(new win.KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
		assert.equal(editor.input.value, "+ [x] task\nend");
		assert.equal(win.document.activeElement, checkbox());
		assert.equal(undoDepth(editor.view.state), 2);
		checkbox().dispatchEvent(new win.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
		assert.equal(editor.input.selectionStart, 5);
		assert.equal(editor.input.querySelector("input[type=checkbox]"), null);
	} finally { close(); }
});

test("checkbox refuses stale widgets, changed contexts, saving, readonly and composition", async () => {
	const value = "- [ ] task\nend";
	const { editor, win, close } = environment(value);
	try {
		const checkbox = () => editor.input.querySelector<HTMLInputElement>("input[type=checkbox]")!;
		for (const boundary of ["reset", "context", "changed", "saving", "readonly", "composition"]) {
			editor.reset(value);
			const old = checkbox();
			if (boundary === "reset") editor.reset(value);
			if (boundary === "context") editor.invalidateContext();
			if (boundary === "changed") editor.view.dispatch({ changes: { from: 6, to: 10, insert: "new" } });
			if (boundary === "saving") editor.setSaving(true);
			if (boundary === "readonly") editor.input.disabled = true;
			if (boundary === "composition") editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
			const before = editor.input.value;
			old.click(); assert.equal(editor.input.value, before, boundary);
			if (["saving", "readonly", "composition"].includes(boundary)) {
				checkbox().click(); assert.equal(editor.input.value, before, boundary);
			}
			if (boundary === "saving") editor.setSaving(false);
			if (boundary === "readonly") editor.input.disabled = false;
			if (boundary === "composition") {
				editor.input.dispatchEvent(new win.CompositionEvent("compositionend"));
				await new Promise(resolve => setTimeout(resolve, 80));
			}
		}
	} finally { close(); }
});

test("focused checkbox handles history keyboard events without leaving the draft", () => {
	const { editor, win, close } = environment("- [X] task\n\nend");
	const checkbox = () => editor.input.querySelector<HTMLInputElement>("input[type=checkbox]")!;
	const key = (name: string, modifiers: KeyboardEventInit = {}) => {
		const event = new win.KeyboardEvent("keydown", { key: name, keyCode: name.toUpperCase().charCodeAt(0), bubbles: true, cancelable: true, ...modifiers });
		checkbox().dispatchEvent(event);
		return event;
	};
	try {
		checkbox().focus(); key(" ");
		assert.equal(editor.input.value, "- [ ] task\n\nend");
		assert.equal(key("z", { ctrlKey: true }).defaultPrevented, true);
		assert.equal(editor.input.value, "- [X] task\n\nend");
		assert.equal(win.document.activeElement, checkbox());
		assert.equal(key("y", { ctrlKey: true }).defaultPrevented, true);
		assert.equal(editor.input.value, "- [ ] task\n\nend");
		key(" ", { repeat: true });
		assert.equal(editor.input.value, "- [ ] task\n\nend");
		editor.setSaving(true);
		key("z", { ctrlKey: true });
		assert.equal(editor.input.value, "- [ ] task\n\nend");
	} finally { close(); }
});

test("ordinary IME text preserves list widgets and unrelated inline decoration through preedit", async () => {
	for (const initial of ["- [ ] 正文", "1. 正文", "- ", "普通正文"]) {
		const value = initial + "\n\n**后文**";
		const { editor, win, close } = environment(value);
		try {
			editor.input.setSelectionRange(initial.length, initial.length);
			const marker = editor.input.querySelector(".knomo-composer-marker");
			editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
			let end = initial.length;
			for (const text of ["n", "ni hao", "你好，世界😀"]) {
				editor.view.dispatch({ changes: { from: initial.length, to: end, insert: text }, selection: { anchor: initial.length + text.length }, annotations: Transaction.userEvent.of("input.type.compose") });
				end = initial.length + text.length;
				assert.equal(editor.input.querySelector(".knomo-composer-marker"), marker, initial);
				assert.equal(editor.input.querySelector("strong")?.textContent, "后文");
				assert.equal(editor.input.value, initial + text + "\n\n**后文**");
			}
			editor.input.dispatchEvent(new win.CompositionEvent("compositionend"));
			await new Promise(resolve => setTimeout(resolve, 80));
			assert.equal(editor.input.querySelector("strong")?.textContent, "后文");
			undo(editor.view); assert.equal(editor.input.value, value);
		} finally { close(); }
	}
});

test("IME boundary edits remain unsafe after earlier mapped prose changes", () => {
	const { editor, win, close } = environment("- 正文\n\n**后文**\nend");
	try {
		editor.input.setSelectionRange(4, 4);
		editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
		editor.view.dispatch({ changes: { from: 4, insert: "你好" }, selection: { anchor: 6 }, annotations: Transaction.userEvent.of("input.type.compose") });
		assert.ok(editor.input.querySelector("strong"));
		editor.view.dispatch({ changes: { from: 0, to: 2, insert: "```\n" }, selection: { anchor: 4 }, annotations: Transaction.userEvent.of("input.type.compose") });
		assert.equal(editor.input.querySelector("strong, .knomo-composer-marker"), null);
		assert.equal(editor.composing, true);
	} finally { close(); }
});

test("selection-only changes reuse parsing and safe CJK lines lose justify on source reveal", t => {
	const value = "普通中文正文测试内容\n**中文加粗正文测试**\n\n- 中文列表测试\n\n混合 `code` 中文正文\nhttps://x\n\nend";
	const { editor, close } = environment(value);
	const parse = t.mock.method(parser, "parse");
	try {
		assert.equal(editor.input.querySelectorAll(".knomo-composer-prose").length, 3);
		editor.input.setSelectionRange(value.indexOf("加粗"), value.indexOf("加粗"));
		assert.equal(editor.input.querySelectorAll(".knomo-composer-prose").length, 2);
		for (let pos = 0; pos < value.length; pos++) editor.input.setSelectionRange(pos, pos);
		assert.equal(parse.mock.callCount(), 0);
	} finally { parse.mock.restore(); close(); }
});

test("IME boundary changes remove invalid hiding before parsing without changing composition or history", async t => {
	for (const initial of ["**bold**\nend", "[[Note|Alias]]\nend", "- [ ] task\nend"]) {
		const { editor, win, close } = environment(initial);
		const parse = t.mock.method(parser, "parse");
		try {
			editor.view.focus();
			editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
			editor.view.dispatch({ changes: { from: 0, to: 1, insert: "你" }, selection: { anchor: 1 }, annotations: Transaction.userEvent.of("input.type.compose") });
			assert.equal(parse.mock.callCount(), 0);
			assert.equal(editor.input.querySelector(".knomo-composer-marker, strong, a.internal-link"), null);
			assert.equal(editor.input.textContent, "你" + initial.slice(1).replace(/\n/g, ""));
			assert.equal(editor.input.selectionStart, 1);
			assert.equal(editor.composing, true);
			assert.equal(undoDepth(editor.view.state), 1);
			editor.input.dispatchEvent(new win.CompositionEvent("compositionend"));
			await new Promise(resolve => setTimeout(resolve, 80));
			assert.equal(parse.mock.callCount(), 1);
			undo(editor.view); assert.equal(editor.input.value, initial);
		} finally { parse.mock.restore(); close(); }
	}
});

test("delimiter deletion, cross-boundary paste and fence changes never reuse stale hiding", () => {
	const { editor, close } = environment("**bold**\nend");
	try {
		editor.view.dispatch({ changes: { from: 0, to: 2, insert: "" }, annotations: Transaction.userEvent.of("delete.backward") });
		assert.equal(editor.input.textContent, "bold**end");
		undo(editor.view); assert.equal(editor.input.value, "**bold**\nend");
		editor.view.dispatch({ changes: { from: 3, to: 9, insert: "`code`" }, annotations: Transaction.userEvent.of("input.paste") });
		assert.equal(editor.input.querySelector("strong"), null);
		editor.reset("```\n**bold**\n```\n\n**outside**\nend");
		assert.equal(editor.input.querySelector("strong")?.textContent, "outside");
		editor.view.dispatch({ changes: { from: 13, to: 16, insert: "" } });
		assert.equal(editor.input.querySelector("strong"), null);
		undo(editor.view); assert.equal(editor.input.querySelector("strong")?.textContent, "outside");
	} finally { close(); }
});

test("IME in a blank boundary withdraws decoration from the preceding potential Setext paragraph", () => {
	const { editor, win, close } = environment("**bold**\n\nend");
	try {
		editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
		editor.view.dispatch({ changes: { from: 9, to: 9, insert: "===" }, selection: { anchor: 12 }, annotations: Transaction.userEvent.of("input.type.compose") });
		assert.equal(editor.input.querySelector("strong"), null);
		assert.equal(editor.input.value, "**bold**\n===\nend");
		assert.equal(editor.composing, true);
	} finally { close(); }
});

test("all selection ranges reveal source without creating undo entries", () => {
	const { editor, close } = environment("**one** **two**\nend");
	try {
		editor.view.dispatch({ effects: StateEffect.appendConfig.of(EditorState.allowMultipleSelections.of(true)) });
		editor.view.dispatch({ selection: EditorSelection.create([EditorSelection.range(0, 2), EditorSelection.range(9, 10)]) });
		assert.equal(editor.view.state.selection.ranges.length, 2);
		assert.equal(editor.input.querySelector("strong"), null);
		assert.equal(editor.input.value, "**one** **two**\nend");
		assert.equal(undoDepth(editor.view.state), 0);
	} finally { close(); }
});

test("Markdown link escaped labels display literal text and expand to the original source", () => {
	const value = "[te\\]xt](https://x/a\\(b\\))\nend";
	const { editor, close } = environment(value);
	try {
		assert.equal(editor.input.querySelector(".knomo-composer-markdown-link")?.textContent, "te]xt");
		editor.input.setSelectionRange(4, 4);
		assert.equal(editor.input.querySelector(".knomo-composer-markdown-link"), null);
		assert.equal(editor.input.textContent, value.replace(/\n/g, ""));
		assert.equal(editor.input.value, value);
	} finally { close(); }
});

async function sessionView(editor: ComposerEditor) {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const fields = {
		inputEl: editor.input, draftContent: "", suspendedCreate: null as unknown,
		editingMemo: null as import("../src/types/memoView").MemoViewItem | null,
		quoteReferenceText: null as string | null, quoteMarkdownText: null as string | null,
		composerOpen: true, isSaving: false, trashViewClosed: false, composerRenderPending: false,
		currentLayout: "desktop", composerIsComposing: false,
		focusComposerInputNow: () => undefined,
		closeTimeBuoyPicker: () => undefined, syncRootState: () => undefined,
		updateStatus: (_message: string, _error: boolean) => undefined,
		updateSendButtonState: () => undefined, updateCancelEditButtonState: () => undefined,
		syncComposerMode: () => undefined, syncUiChrome: () => undefined, resizeInput: () => undefined,
		openComposer() { this.composerOpen = true; },
		mobileComposerController: { resetInactiveState: () => undefined },
		getDailyNotesStatus: () => ({ enabled: true }),
		resolveCatalogMemo: async (memo: import("../src/types/memoView").MemoViewItem) => memo.catalog!,
		memoCommandService: {
			startCreate: (_content: string) => ({ dailyCommitted: Promise.resolve(), settled: Promise.resolve({ status: "saved" as const, memo: null, timeBuoyDates: [], localRefreshPending: false }) }),
			startEdit: (_memo: unknown, _content: string) => ({ dailyCommitted: Promise.resolve(), settled: Promise.resolve({ status: "saved" as const, memo: null, timeBuoyDates: [], localRefreshPending: false }) }),
			createReferenceText: async (_memo: unknown) => ({ text: "[[reference]]" }),
		},
		reloadMemos: async () => true,
		closeCardMenu: () => undefined, syncCardMenuState: () => undefined,
	};
	return Object.assign(Object.create(KnomoView.prototype), fields) as typeof fields & {
		startEditing(memo: import("../src/types/memoView").MemoViewItem): void;
		cancelEditing(): void; clearReference(): void; saveInput(): Promise<void>;
		composerSaveRefreshQueue: Promise<void>;
		closeComposerKeepingDraft(): void; cancelComposerFromEscape(): void;
		handleMemoAction(action: "reference", memo: import("../src/types/memoView").MemoViewItem): Promise<void>;
		render(): Promise<void>;
	};
}

function sessionMemo(id: string) {
	// 只提供会话测试使用的目标字段；原 observation 对象必须原样到达服务。
	return { id, contentSnapshot: "original " + id, dailyRef: { path: "Daily/2026-09-19.md" }, catalog: { observationHandle: { sourcePath: "Daily/2026-09-19.md", sourceRevision: id } } } as unknown as import("../src/types/memoView").MemoViewItem;
}

test("S01-S05 Create and Reference survive Edit, close, reopen, refusal and Cancel", async () => {
	const { editor, close } = environment("comment");
	try {
		const view = await sessionView(editor);
		view.quoteReferenceText = "[[source]]"; view.quoteMarkdownText = "> source";
		editor.apply({ value: "comment!", anchor: 2, head: 5 });
		const pending = editor.capture(); const memo = sessionMemo("a");
		view.startEditing(memo);
		assert.equal(pending.sameSession(), false);
		editor.apply({ value: "edited A", anchor: 8, head: 8 });
		const editing = editor.capture();
		view.closeComposerKeepingDraft(); view.cancelComposerFromEscape();
		assert.equal(editing.valid(), true);
		view.openComposer();
		view.startEditing({ ...memo });
		assert.equal(editing.valid(), true);
		view.startEditing(sessionMemo("b"));
		assert.equal(view.editingMemo, memo);
		let references = 0;
		view.memoCommandService.createReferenceText = async () => { references++; return { text: "[[bad]]" }; };
		await view.handleMemoAction("reference", sessionMemo("b"));
		assert.equal(references, 0);
		view.cancelEditing();
		assert.equal(editor.input.value, "comment!");
		assert.equal(view.quoteReferenceText, "[[source]]");
		assert.equal(view.quoteMarkdownText, "> source");
		assert.equal(editor.input.selectionStart, 2);
		assert.equal(editor.input.selectionEnd, 5);
		assert.equal(undo(editor.view), false); assert.equal(redo(editor.view), false);
		assert.equal(editing.sameSession(), false);
		view.clearReference();
		assert.equal(editor.input.value, "comment!");
		assert.equal(view.quoteReferenceText, null);
	} finally { close(); }
});

test("W01-W05 edit saves the original handle once while frozen and restores Create", async () => {
	const { editor, close } = environment("create draft");
	try {
		const view = await sessionView(editor); const memo = sessionMemo("a");
		view.quoteReferenceText = "[[source]]"; view.quoteMarkdownText = "> source";
		view.startEditing(memo); editor.apply({ value: "edited", anchor: 6, head: 6 });
		let complete!: () => void; const daily = new Promise<void>(resolve => { complete = resolve; });
		let calls = 0;
		view.memoCommandService.startEdit = (target, content) => {
			calls++; assert.equal(target, memo.catalog); assert.equal(content, "edited");
			return { dailyCommitted: daily, settled: Promise.resolve({ status: "saved", memo: null, timeBuoyDates: [], localRefreshPending: false }) };
		};
		const saving = view.saveInput(); await Promise.resolve();
		view.cancelEditing(); view.clearReference(); view.startEditing(sessionMemo("b"));
		view.closeComposerKeepingDraft(); view.openComposer();
		assert.equal(editor.apply({ value: "bad", anchor: 0, head: 0 }), false);
		await view.saveInput(); assert.equal(calls, 1);
		assert.equal(view.editingMemo, memo);
		complete(); await saving;
		assert.equal(editor.input.value, "create draft"); assert.equal(view.quoteReferenceText, "[[source]]");
		assert.equal(view.editingMemo, null); assert.equal(view.isSaving, false);
		assert.equal(editor.input.getAttribute("aria-readonly"), "false");
	} finally { close(); }
});

test("W03 stale retains edits and original target, failure restores current availability", async () => {
	const { editor, close } = environment("draft");
	try {
		const view = await sessionView(editor); const memo = sessionMemo("a");
		view.startEditing(memo); editor.apply({ value: "unsaved", anchor: 7, head: 7 });
		let status = ""; view.updateStatus = message => { status = message; };
		view.memoCommandService.startEdit = () => { view.getDailyNotesStatus = () => ({ enabled: false }); throw new Error("stale: refresh and reselect"); };
		await view.saveInput();
		assert.equal(editor.input.value, "unsaved"); assert.equal(view.editingMemo, memo);
		assert.equal(editor.input.disabled, true); assert.equal(view.isSaving, false);
		assert.match(status, /stale/);
	} finally { close(); }
});

test("S08 late Reference result cannot attach to a switched or restored session", async () => {
	const { editor, close } = environment("comment");
	try {
		const view = await sessionView(editor); let finish!: (value: { text: string }) => void;
		view.memoCommandService.createReferenceText = () => new Promise(resolve => { finish = resolve; });
		const pending = view.handleMemoAction("reference", sessionMemo("source"));
		await Promise.resolve();
		view.startEditing(sessionMemo("edit")); view.cancelEditing();
		finish({ text: "[[late]]" }); await pending;
		assert.equal(view.quoteReferenceText, null); assert.equal(editor.input.value, "comment");
	} finally { close(); }
});

test("W06-W07 late settled feedback preserves new errors, sheet and scroll ownership", async () => {
	const { editor, close } = environment("first");
	try {
		const view = await sessionView(editor);
		let finish!: (result: Awaited<ReturnType<typeof view.memoCommandService.startCreate>["settled"]>) => void;
		const settled: ReturnType<typeof view.memoCommandService.startCreate>["settled"] = new Promise(resolve => { finish = resolve; });
		view.memoCommandService.startCreate = () => ({ dailyCommitted: Promise.resolve(), settled });
		let status = ""; view.updateStatus = message => { status = message; };
		let reloads = 0;
		view.reloadMemos = async () => { reloads++; return true; };
		await view.saveInput();
		editor.reset("new draft"); view.openComposer(); status = "new error";
		finish({ status: "saved", memo: null, timeBuoyDates: [], localRefreshPending: false });
		await view.composerSaveRefreshQueue;
		assert.equal(reloads, 0);
		assert.equal(editor.input.value, "new draft"); assert.equal(view.composerOpen, true); assert.equal(status, "new error");
	} finally { close(); }
});

test("W10 rebuild waits for consumption and close does not cancel the committed write or update DOM", async () => {
	for (const closing of [false, true]) {
		const { editor, close } = environment("submitted");
		try {
			const view = await sessionView(editor);
			let commit!: () => void; const dailyCommitted = new Promise<void>(resolve => { commit = resolve; });
			let finish!: (result: Awaited<ReturnType<typeof view.memoCommandService.startCreate>["settled"]>) => void;
			const settled: ReturnType<typeof view.memoCommandService.startCreate>["settled"] = new Promise(resolve => { finish = resolve; });
			view.memoCommandService.startCreate = () => ({ dailyCommitted, settled });
			const saving = view.saveInput();
			await view.render(); assert.equal(view.composerRenderPending, true);
			let renders = 0;
			view.render = async () => { renders++; assert.equal(editor.input.value, ""); assert.equal(view.draftContent, ""); };
			if (closing) {
				view.trashViewClosed = true; editor.destroy();
				view.updateStatus = view.updateSendButtonState = view.syncRootState = () => { throw new Error("closed DOM"); };
				view.reloadMemos = async () => { throw new Error("closed reload"); };
			}
			commit(); await saving;
			finish({ status: "saved", memo: null, timeBuoyDates: [], localRefreshPending: false });
			await Promise.resolve(); await Promise.resolve();
			assert.equal(renders, closing ? 0 : 1); assert.equal(view.isSaving, false);
		} finally { close(); }
	}
});

function imageSession(value = "甲乙") {
	const env = environment(value);
	const errors: string[] = [];
	let source: string | null = "Daily/2026-09-21.md";
	const writes: Array<{ files: readonly { name: string }[]; resolve(value: ImageAttachment[]): void; reject(error: Error): void }> = [];
	const controller = new ComposerImageController(env.editor, {
		attachments: { createImageEmbedLinks: (_source, files) => new Promise((resolve, reject) => writes.push({ files, resolve, reject })) },
		getSourcePath: () => source, canInsert: () => true, onPendingChanged: () => undefined,
		onError: message => errors.push(message),
	});
	const file = { name: "image.png", size: 1, arrayBuffer: async () => new ArrayBuffer(1) };
	return { ...env, controller, errors, writes, file, setSource: (path: string | null) => { source = path; },
		close: () => { controller.dispose(); env.close(); } };
}

const imageResult = (name = "image") => [{ path: `Attachments/${name}.png`, link: `![[Attachments/${name}.png]]` }];

async function flushImages() { for (let i = 0; i < 6; i++) await Promise.resolve(); }

test("view image wiring accepts desktop paste and picker without opening the mobile composer", async () => {
	for (const layout of ["desktop", "desktop-narrow", "mobile"]) for (const entry of ["paste", "picker"]) {
		const f = environment("draft");
		let images: ComposerImageController | undefined;
		let picker: NativeImagePickerController<ComposerImageCapture> | undefined;
		try {
			const view = await sessionView(f.editor) as Awaited<ReturnType<typeof sessionView>> & {
				createComposerImageController(input: typeof f.editor.input): ComposerImageController;
				insertImageFiles(files: FileList, context?: ComposerImageCapture): Promise<void>;
			};
			const disk = new Map<string, ArrayBuffer>();
			const app = {
				fileManager: { getAvailablePathForAttachment: async (name: string) => `Attachments/${name}`,
					generateMarkdownLink: (file: { path: string }) => `[[${file.path}]]` },
				vault: { getAbstractFileByPath: (path: string) => disk.has(path) ? { path } : null,
					createBinary: async (path: string, bytes: ArrayBuffer) => { disk.set(path, bytes); return { path }; } },
			};
			Object.assign(view, { currentLayout: layout, composerOpen: false, attachmentService: new AttachmentService(app as never),
				getTodayDailyNotePath: () => "Daily/today.md" });
			images = view.createComposerImageController(f.editor.input);
			Object.assign(view, { composerImages: images });
			const file = { name: "picked.png", type: "image/png", size: 3, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
			const paste = () => {
				const event = new f.win.Event("paste", { bubbles: true, cancelable: true });
				Object.defineProperty(event, "clipboardData", { value: { getData: () => "",
					items: [{ kind: "file", type: file.type, getAsFile: () => file }] } });
				f.editor.input.dispatchEvent(event);
				return event.defaultPrevented;
			};
			// 原生兜底由宿主实现；测试仍让生产图片监听器先处理事件。
			f.editor.input.addEventListener("paste", event => event.stopImmediatePropagation(), { capture: true });
			if (layout === "mobile") {
				assert.equal(paste(), false);
				assert.equal(images.capture(), undefined);
				assert.equal(disk.size, 0);
				view.composerOpen = true;
			}
			if (entry === "paste") {
				assert.equal(paste(), true, `${layout}: paste must reach the attachment service`);
			} else {
				const input = f.win.document.createElement("input");
				input.detach = () => input.remove();
				Object.defineProperty(input, "files", { value: [file] });
				picker = new NativeImagePickerController({
					createInput: () => input, beginFocusGuard: () => false, finishFocusGuard: () => undefined,
					captureContext: () => images!.capture(), isContextCurrent: context => images!.isCurrent(context),
					releaseContext: context => images!.release(context), insertImageFiles: (files, context) => view.insertImageFiles(files, context),
				});
				picker.open();
				input.dispatchEvent(new f.win.Event("change"));
			}
			await flushImages();
			assert.equal(disk.size, 1, `${layout}/${entry}: one attachment must be written`);
			const path = [...disk.keys()][0];
			assert.equal(f.editor.input.value, `draft![[${path}]]`);
			assert.deepEqual([...new Uint8Array(disk.get(path)!)], [1, 2, 3]);
			undo(f.editor.view); redo(f.editor.view);
			assert.equal(disk.size, 1);
			view.isSaving = true;
			assert.equal(images.capture(), undefined);
			view.isSaving = false;
			view.trashViewClosed = true;
			assert.equal(images.capture(), undefined);
		} finally { picker?.dispose(); images?.dispose(); f.close(); }
	}
});

test("native list continuation preserves unrelated pending images and generated link validation", async () => {
	const f = imageSession("head\n- item");
	try {
		f.editor.input.setSelectionRange(2, 2);
		const done = f.controller.insert([f.file]);
		const enter = () => {
			const end = f.editor.view.state.doc.length;
			f.editor.view.dispatch({ changes: { from: end, insert: "\n" }, selection: { anchor: end + 1 }, annotations: Transaction.userEvent.of("input.type") });
		};
		enter();
		assert.equal(f.controller.pending, true);
		assert.equal(f.editor.input.value, "head\n- item\n- ");
		f.writes[0].resolve(imageResult());
		await done;
		const links = f.editor.view.state.field(composerImageLinks);
		f.editor.apply({ value: f.editor.input.value + "next", anchor: f.editor.input.value.length + 4, head: f.editor.input.value.length + 4 });
		const before = f.editor.input.value;
		enter();
		assert.deepEqual(f.editor.view.state.field(composerImageLinks), links);
		undo(f.editor.view);
		assert.equal(f.editor.input.value, before);
		assert.deepEqual(f.editor.view.state.field(composerImageLinks), links);
	} finally { f.close(); }
});

test("clearing all text cancels images at either boundary and never revives them on undo", async () => {
	for (const anchor of [0, 5]) {
		const f = imageSession("draft");
		try {
			f.editor.input.setSelectionRange(anchor, anchor);
			const done = f.controller.insert([f.file]);
			f.editor.view.dispatch({ changes: { from: 0, to: 5 }, annotations: Transaction.userEvent.of("delete.selection") });
			assert.equal(f.controller.pending, false);
			await done;
			undo(f.editor.view);
			assert.equal(f.controller.pending, false);
			f.editor.apply({ value: "new draft", anchor: 9, head: 9 });
			f.writes[0].resolve(imageResult());
			await flushImages();
			assert.equal(f.editor.input.value, "new draft");
			assert.ok(f.errors.some(error => error.includes("Attachments/image.png")));
		} finally { f.close(); }
	}
});

test("image paste maps continued typing and keeps current caret; history and Redo preserve bytes", async () => {
	const f = imageSession();
	try {
		f.editor.input.setSelectionRange(1, 1);
		const done = f.controller.insert([f.file]);
		assert.equal(f.controller.pending, true);
		assert.equal(f.editor.input.value, "甲乙");
		f.editor.view.dispatch({ changes: { from: 1, insert: "丙" }, selection: { anchor: 2 }, annotations: Transaction.userEvent.of("input.type") });
		f.writes[0].resolve(imageResult());
		await done;
		const link = imageResult()[0].link;
		assert.equal(f.editor.input.value, `甲${link}丙乙`);
		assert.equal(f.editor.input.selectionStart, link.length + 2);
		assert.equal(undoDepth(f.editor.view.state), 2);
		assert.equal(f.controller.pending, false);
		undo(f.editor.view);
		assert.equal(f.editor.input.value, "甲丙乙");
		assert.equal(f.editor.view.state.field(composerImageLinks).length, 0);
		undo(f.editor.view);
		assert.equal(f.editor.input.value, "甲乙");
		redo(f.editor.view); redo(f.editor.view);
		assert.equal(f.editor.input.value, `甲${link}丙乙`);
		assert.equal(f.editor.view.state.field(composerImageLinks)[0].from, 1);
		assert.equal(f.writes.length, 1);
	} finally { f.close(); }
});

test("multi-image selection replacement is atomic, preserves boundary edits and reverses cleanly", async () => {
	for (const direction of ["forward", "backward"]) {
		const f = imageSession("abcd");
		try {
			f.editor.input.setSelectionRange(1, 3, direction);
			const done = f.controller.insert([f.file, f.file]);
			f.editor.view.dispatch({ changes: [{ from: 1, insert: "L" }, { from: 3, insert: "R" }], selection: { anchor: 0 }, annotations: Transaction.userEvent.of("input.type") });
			f.writes[0].resolve([...imageResult("A"), ...imageResult("B")]);
			await done;
			assert.equal(f.editor.input.value, `aL${imageResult("A")[0].link}\n${imageResult("B")[0].link}Rd`);
			assert.equal(f.editor.input.selectionStart, 0);
			undo(f.editor.view);
			assert.equal(f.editor.input.value, "aLbcRd");
		} finally { f.close(); }
	}
});

test("image insertion cancels on range edits, crossing deletion, reset, close and history", async () => {
	for (const action of ["inside", "cross", "reset", "context", "cancel", "undo", "redo-key", "dispose"]) {
		const f = imageSession("abcd");
		try {
			f.editor.input.setSelectionRange(1, action === "inside" ? 3 : 1);
			const done = f.controller.insert([f.file]);
			if (action === "inside") f.editor.view.dispatch({ changes: { from: 2, insert: "new" } });
			if (action === "cross") f.editor.view.dispatch({ changes: { from: 0, to: 3, insert: "new" } });
			if (action === "reset") f.editor.reset("new memo");
			if (action === "context") f.editor.invalidateContext();
			if (action === "cancel") f.controller.cancelAll();
			if (action === "dispose") f.controller.dispose();
			if (action === "undo") {
				f.editor.view.dispatch({ changes: { from: 4, insert: "x" }, annotations: Transaction.userEvent.of("input.type") });
				undo(f.editor.view);
			}
			if (action === "redo-key") f.editor.input.dispatchEvent(new f.win.KeyboardEvent("keydown", { key: "z", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
			await done;
			assert.equal(f.controller.pending, false, action);
			const value = f.editor.input.value;
			f.writes[0].resolve(imageResult());
			await flushImages();
			assert.equal(f.editor.input.value, value, action);
			assert.ok(f.errors.some(error => error.includes("Attachments/image.png")), action);
		} finally { f.close(); }
	}
});

test("consecutive pastes at one empty anchor keep order, even after typing", async () => {
	const f = imageSession();
	try {
		f.editor.input.setSelectionRange(1, 1);
		const first = f.controller.insert([f.file]);
		const second = f.controller.insert([f.file]);
		f.editor.view.dispatch({ changes: { from: 1, insert: "text" }, selection: { anchor: 5 } });
		assert.equal(f.writes.length, 1);
		f.writes[0].resolve(imageResult("A"));
		await first;
		assert.equal(f.writes.length, 2);
		f.writes[1].resolve(imageResult("B"));
		await second;
		assert.equal(f.editor.input.value, `甲${imageResult("A")[0].link}${imageResult("B")[0].link}text乙`);
		assert.equal(f.editor.view.state.field(composerImageLinks).length, 2);
	} finally { f.close(); }
});

test("new overlapping replacement supersedes the previous task without waiting for old I/O", async () => {
	const f = imageSession("abcd");
	try {
		f.editor.input.setSelectionRange(1, 3);
		const first = f.controller.insert([f.file]);
		const second = f.controller.insert([f.file]);
		await first;
		assert.equal(f.writes.length, 2);
		f.writes[1].resolve(imageResult("new"));
		await second;
		f.writes[0].resolve(imageResult("old"));
		await flushImages();
		assert.equal(f.editor.input.value, `a${imageResult("new")[0].link}d`);
		assert.ok(f.errors.some(error => error.includes("Attachments/old.png")));
	} finally { f.close(); }
});

test("failed task releases the next batch and source changes never insert old links", async () => {
	const f = imageSession();
	try {
		const first = f.controller.insert([f.file]);
		const second = f.controller.insert([f.file]);
		f.writes[0].reject(new Error("disk failed"));
		await first;
		assert.equal(f.writes.length, 2);
		f.setSource("Daily/2026-09-22.md");
		f.writes[1].resolve(imageResult());
		await second;
		assert.equal(f.controller.pending, false);
		assert.equal(f.editor.input.value, "甲乙");
		assert.ok(f.errors.some(error => error.includes("Attachments/image.png")));
	} finally { f.close(); }
});

test("IME holds completed images until native composition settles, without overwriting input", async () => {
	const f = imageSession();
	try {
		f.editor.input.setSelectionRange(1, 1);
		const done = f.controller.insert([f.file]);
		f.editor.input.dispatchEvent(new f.win.CompositionEvent("compositionstart"));
		f.editor.view.dispatch({ changes: { from: 1, insert: "你" }, selection: { anchor: 2 }, annotations: Transaction.userEvent.of("input.type.compose") });
		f.writes[0].resolve(imageResult());
		await flushImages();
		assert.equal(f.editor.input.value, "甲你乙");
		assert.equal(f.controller.pending, true);
		f.editor.input.dispatchEvent(new f.win.CompositionEvent("compositionend", { data: "你" }));
		await done;
		assert.equal(f.editor.input.value, `甲${imageResult()[0].link}你乙`);
	} finally { f.close(); }
});

test("image paste consumes one event, native text passes through, and IME/readonly do not create files", async () => {
	const f = imageSession();
	try {
		const paste = (text: string, image = true) => {
			const event = new f.win.Event("paste", { bubbles: true, cancelable: true });
			Object.defineProperty(event, "clipboardData", { value: {
				getData: (type: string) => type === "text/plain" ? text : "",
				items: image ? [{ kind: "file", type: "image/png", getAsFile: () => f.file }] : [], files: [f.file],
			} });
			f.editor.input.dispatchEvent(event);
			return event.defaultPrevented;
		};
		// 只观察本次图片处理器，不让 jsdom 的原生粘贴尝试访问未实现的剪贴板 API。
		const native = (event: Event) => event.stopImmediatePropagation();
		f.editor.input.addEventListener("paste", native, { capture: true });
		assert.equal(paste("text"), false);
		assert.equal(f.writes.length, 0);
		f.editor.input.disabled = true;
		assert.equal(paste(""), false);
		f.editor.input.disabled = false;
		f.editor.input.dispatchEvent(new f.win.CompositionEvent("compositionstart"));
		assert.equal(paste(""), true);
		assert.equal(f.writes.length, 0);
		await new Promise<void>(resolve => {
			f.editor.input.addEventListener("composer-compositionend", () => resolve(), { once: true });
			f.editor.input.dispatchEvent(new f.win.CompositionEvent("compositionend"));
		});
		f.editor.reset("甲乙");
		assert.equal(paste(""), true);
		assert.equal(f.writes.length, 1);
		f.writes[0].resolve(imageResult());
		await flushImages();
		assert.equal(f.editor.input.value, `甲乙${imageResult()[0].link}`);
	} finally { f.close(); }
});

test("Composer send waits for all images and never submits a queued click automatically", async () => {
	const f = imageSession("");
	try {
		const view = await sessionView(f.editor);
		Object.assign(view, { composerImages: f.controller });
		let saves = 0;
		const original = view.memoCommandService.startCreate;
		view.memoCommandService.startCreate = content => { saves++; return original(content); };
		const image = f.controller.insert([f.file]);
		await view.saveInput();
		assert.equal(view.isSaving, false);
		assert.equal(saves, 0);
		f.writes[0].resolve(imageResult());
		await image;
		await flushImages();
		assert.equal(saves, 0);
		assert.equal(f.editor.readOnly, false);
		await view.saveInput();
		assert.equal(saves, 1);
		assert.equal(f.editor.input.value, "");
	} finally { f.close(); }
});

test("closing with a draft cancels images immediately and preserves existing Undo history", async () => {
	const f = imageSession("draft");
	try {
		const view = await sessionView(f.editor);
		Object.assign(view, { composerImages: f.controller });
		f.editor.apply({ value: "draft text", anchor: 10, head: 10 });
		const image = f.controller.insert([f.file]);
		view.closeComposerKeepingDraft();
		await image;
		assert.equal(f.controller.pending, false);
		assert.equal(f.editor.input.value, "draft text");
		undo(f.editor.view);
		assert.equal(f.editor.input.value, "draft");
		f.writes[0].resolve(imageResult());
		await flushImages();
		assert.equal(f.editor.input.value, "draft");
	} finally { f.close(); }
});

test("generated-link metadata survives suspended Create and Undo of manual link edits", async () => {
	const f = imageSession("draft");
	try {
		const view = await sessionView(f.editor);
		Object.assign(view, { composerImages: f.controller });
		const image = f.controller.insert([f.file]);
		f.writes[0].resolve(imageResult());
		await image;
		const links = f.editor.view.state.field(composerImageLinks);
		view.startEditing(sessionMemo("other"));
		assert.equal(f.editor.view.state.field(composerImageLinks).length, 0);
		view.cancelEditing();
		assert.deepEqual(f.editor.view.state.field(composerImageLinks), links);
		f.editor.view.dispatch({ changes: { from: links[0].from + 4, insert: "x" }, annotations: Transaction.userEvent.of("input.type") });
		assert.equal(f.editor.view.state.field(composerImageLinks).length, 0);
		undo(f.editor.view);
		assert.deepEqual(f.editor.view.state.field(composerImageLinks), links);
	} finally { f.close(); }
});

test("picker capture maps edits before file selection and keeps the original range", async () => {
	const f = imageSession("abcd");
	try {
		f.editor.input.setSelectionRange(1, 3);
		const capture = f.controller.capture();
		assert.equal(f.controller.pending, false);
		f.editor.view.dispatch({ changes: { from: 0, insert: "prefix" }, selection: { anchor: 10 } });
		const done = f.controller.insert([f.file], capture);
		f.writes[0].resolve(imageResult());
		await done;
		assert.equal(f.editor.input.value, `prefixa${imageResult()[0].link}d`);
		assert.equal(f.editor.input.selectionStart, f.editor.input.value.length);
	} finally { f.close(); }
});

test("save receives a frozen image validator; failure keeps draft and manual removal permits saving", async () => {
	const f = imageSession("");
	try {
		const view = await sessionView(f.editor);
		Object.assign(view, { composerImages: f.controller, app: { metadataCache: { getFirstLinkpathDest: () => null } } });
		const done = f.controller.insert([f.file]);
		f.writes[0].resolve(imageResult());
		await done;
		let validated = 0;
		const original = view.memoCommandService.startCreate;
		view.memoCommandService.startCreate = (content: string, validate?: (path: string) => void) => {
			if (validate) { validated++; validate("Other/2026-09-22.md"); }
			return original(content);
		};
		await view.saveInput();
		assert.equal(validated, 1);
		assert.equal(f.editor.input.value, imageResult()[0].link);
		assert.equal(f.editor.readOnly, false);
		f.editor.apply({ value: "ordinary text", anchor: 13, head: 13 });
		await view.saveInput();
		assert.equal(validated, 1);
		assert.equal(f.editor.input.value, "");
	} finally { f.close(); }
});


function draftStorage() {
	const data = new Map<string, unknown>();
	return { loadLocalStorage: (key: string) => data.get(key) ?? null,
		saveLocalStorage: (key: string, value: unknown) => { data.set(key, JSON.parse(JSON.stringify(value))); } };
}

async function draftSession(editor: ComposerEditor, win: ReturnType<typeof environment>["win"], disk = draftStorage()) {
	const view = await sessionView(editor) as Awaited<ReturnType<typeof sessionView>> & {
		localDraftStore: LocalComposerDraftStore; localDraftTimer: number | null; draftImageLinks: [];
		containerEl: { win: typeof win; doc: Document }; app: unknown;
		restoredEditNeedsTarget: boolean; restoredDraftSelection: LocalComposerDraft["active"] | null;
		flushLocalDraft(): void; captureLocalDraft(): LocalComposerDraft; scheduleLocalDraft(): void;
		validateRestoredDraft(draft: LocalComposerDraft): Promise<void>; applyRestoredDraftSelection(): void;
		onOpen(): Promise<void>; initializeView(): Promise<void>; settleQuickCommandReady(ready: boolean): void;
		register(callback: () => void): void; registerDomEvent(target: EventTarget, type: string, callback: EventListener): void;
	};
	view.localDraftStore = new LocalComposerDraftStore(disk, assert.fail);
	view.localDraftTimer = null; view.draftImageLinks = [];
	view.containerEl = { win, doc: win.document as unknown as Document };
	view.app = disk; view.restoredEditNeedsTarget = false;
	return view;
}

test("本地快照读取真实 EditorState，不结束 IME、不改变反向选区和撤销", async () => {
	const f = environment("draft");
	try {
		const view = await draftSession(f.editor, f.win);
		f.editor.apply({ value: "draft changed", anchor: 10, head: 2 });
		f.editor.view.scrollDOM.scrollTop = 72;
		f.editor.input.dispatchEvent(new f.win.CompositionEvent("compositionstart", { bubbles: true }));
		view.composerIsComposing = true;
		const state = f.editor.view.state, composing = f.editor.composing, history = undoDepth(state);
		view.flushLocalDraft();
		assert.equal(f.editor.view.state, state);
		assert.equal(f.editor.composing, composing);
		assert.equal(view.composerIsComposing, true);
		assert.deepEqual(view.localDraftStore.draft.active, {
			content: "draft changed", referenceText: null, markdownText: null, anchor: 10, head: 2, scrollTop: 72, imageLinks: [],
		});
		assert.equal(undoDepth(f.editor.view.state), history);
		f.editor.input.dispatchEvent(new f.win.CompositionEvent("compositionend", { bubbles: true }));
		undo(f.editor.view); assert.equal(f.editor.input.value, "draft");
		view.localDraftStore.close();
	} finally { f.close(); }
});

test("编辑与新建切换的真实接线同时保存两份草稿，取消后恢复引用、选区及图片", async () => {
	const f = environment("![[image.png]] comment");
	try {
		const disk = draftStorage(); const view = await draftSession(f.editor, f.win, disk);
		view.quoteReferenceText = "[[ref]]"; view.quoteMarkdownText = "> ref";
		f.editor.input.setSelectionRange(1, 4, "backward");
		f.editor.view.dispatch({ effects: setComposerImageLinks.of([{ from: 0, to: 14, link: "![[image.png]]", path: "image.png", sourcePath: "Daily/2026-09-19.md" }]) });
		const memo = sessionMemo("a");
		Object.assign(memo.catalog!.observationHandle, { startLine: 0, endLine: 1, rawBlockHash: "raw" });
		view.startEditing(memo); f.editor.apply({ value: "unfinished edit", anchor: 3, head: 7 });
		view.flushLocalDraft(); view.localDraftStore.close();
		const recovered = new LocalComposerDraftStore(disk, assert.fail);
		assert.equal(recovered.draft.active.content, "unfinished edit");
		assert.deepEqual(recovered.draft.editingMemo?.catalog?.observationHandle, memo.catalog!.observationHandle);
		view.localDraftStore = recovered; view.cancelEditing(); view.flushLocalDraft();
		assert.equal(f.editor.input.value, "![[image.png]] comment");
		assert.equal(view.quoteReferenceText, "[[ref]]");
		assert.equal(f.editor.input.selectionDirection, "backward");
		assert.equal(recovered.draft.active.imageLinks?.length, 1);
		assert.equal(recovered.draft.editingMemo, null); recovered.close();
	} finally { f.close(); }
});

test("未收到 Daily 确认则保留待核对版本，存储失败不阻断正常保存", async () => {
	for (const failure of ["daily", "storage"] as const) {
		const f = environment("unfinished");
		try {
			const view = await draftSession(f.editor, f.win);
			if (failure === "daily") view.memoCommandService.startCreate = () => { throw new Error("I/O uncertain"); };
			else {
				let notices = 0;
				view.localDraftStore = new LocalComposerDraftStore({ loadLocalStorage: () => null,
					saveLocalStorage: () => { throw new Error("quota"); } }, () => notices++);
				await view.saveInput();
				assert.equal(f.editor.input.value, ""); assert.equal(notices, 1);
				view.localDraftStore.close(); continue;
			}
			await view.saveInput();
			assert.equal(f.editor.input.value, "unfinished");
			assert.equal(view.localDraftStore.pending?.active.content, "unfinished");
			assert.equal(view.localDraftStore.draft.active.content, "unfinished"); view.localDraftStore.close();
		} finally { f.close(); }
	}
});

test("原文变化后保留恢复文字和旧句柄，仅显式重选目标沿用草稿", async () => {
	const f = environment("valuable edit");
	try {
		const view = await draftSession(f.editor, f.win);
		const { Notice, TFile } = await import("obsidian");
		const { t } = await import("../src/i18n");
		const notices = (Notice as unknown as { messages: string[] }).messages;
		const initialNoticeCount = notices.length;
		const memo = sessionMemo("old-revision"); view.editingMemo = memo;
		const originalHandle = memo.catalog!.observationHandle;
		view.app = { vault: { getAbstractFileByPath: () => new TFile(), read: async () => "changed source" } };
		await view.validateRestoredDraft(view.captureLocalDraft());
		assert.equal(view.restoredEditNeedsTarget, true);
		assert.equal(memo.catalog!.observationHandle, originalHandle);
		const feedback: Array<{ message: string; error: boolean }> = [];
		Object.assign(view, {
			currentLayout: "mobile", statusEl: { isConnected: true },
			updateStatus: (message: string, error: boolean) => { feedback.push({ message, error }); },
		});
		await view.saveInput();
		assert.deepEqual(feedback, [{ message: t("composer.draftTargetChanged"), error: true }]);
		assert.equal(notices.length, initialNoticeCount);
		assert.equal(f.editor.input.value, "valuable edit");

		view.currentLayout = "desktop";
		await view.saveInput();
		assert.deepEqual(notices.slice(initialNoticeCount), [t("composer.draftTargetChanged")]);
		assert.equal(f.editor.input.value, "valuable edit");
		const freshTarget = sessionMemo("explicit-new-selection");
		Object.assign(freshTarget.catalog!.observationHandle, { startLine: 0, endLine: 1, rawBlockHash: "raw" });
		const before = f.editor.view.state;
		view.startEditing(freshTarget);
		assert.equal(view.editingMemo, freshTarget); assert.equal(view.restoredEditNeedsTarget, false);
		assert.equal(f.editor.view.state, before); view.localDraftStore.close();
	} finally { f.close(); }
});

test("插件卸载先补保存再撤销包括已关闭视图在内的草稿写入", async () => {
	const f = environment("last input");
	try {
		Object.assign(f.win.document.body, {
			removeClass: (name: string) => f.win.document.body.classList.remove(name),
			findAll: (selector: string) => [...f.win.document.body.querySelectorAll(selector)],
		});
		const app = { ...draftStorage(), workspace: {
			getLeavesOfType: () => [{ view }], containerEl: { doc: f.win.document },
		} };
		const view = await draftSession(f.editor, f.win, app);
		const closed = new LocalComposerDraftStore(app, assert.fail);
		closed.update({ ...view.captureLocalDraft(), active: { ...view.captureLocalDraft().active, content: "pending", anchor: 0, head: 0 } });
		const token = closed.beginSubmission(); closed.close();
		const { default: Plugin } = await import("../src/main");
		Plugin.prototype.onunload.call({ app } as unknown as InstanceType<typeof Plugin>);
		const restored = new LocalComposerDraftStore(app, assert.fail);
		assert.equal(restored.draft.active.content, "pending");
		closed.committed(token, true); closed.finishSubmission();
		f.editor.reset("late input"); view.flushLocalDraft();
		restored.close();
		// 使用同一宿主认领剩余条目，确认卸载前的最后输入确实落入草稿存储。
		const first = new LocalComposerDraftStore(app, assert.fail);
		const second = new LocalComposerDraftStore(app, assert.fail);
		assert.equal(first.draft.active.content, "pending");
		assert.equal(second.draft.active.content, "last input");
		first.close(); second.close();
	} finally { f.close(); }
});

test("视图 onOpen 恢复草稿并绑定后台补保存，卸载补保存不依赖节流计时器", async () => {
	const f = environment("");
	const cleanup: Array<() => void> = [];
	try {
		const disk = draftStorage(); const view = await draftSession(f.editor, f.win, disk);
		const { Notice } = await import("obsidian");
		const notices = (Notice as unknown as { messages: string[] }).messages; notices.length = 0;
		f.editor.apply({ value: "older draft", anchor: 4, head: 4 });
		view.flushLocalDraft();
		f.editor.apply({ value: "saved draft", anchor: 8, head: 2 });
		view.flushLocalDraft(); view.localDraftStore.close();
		view.register = callback => { cleanup.push(callback); };
		view.registerDomEvent = (target, type, callback) => {
			target.addEventListener(type, callback); cleanup.push(() => target.removeEventListener(type, callback));
		};
		view.settleQuickCommandReady = () => undefined;
		view.initializeView = async () => {
			f.editor.reset(view.draftContent);
			f.editor.view.dispatch({ effects: setComposerImageLinks.of(view.draftImageLinks) });
			view.applyRestoredDraftSelection();
		};
		await view.onOpen();
		assert.deepEqual(notices, []);
		assert.equal(f.editor.input.value, "saved draft");
		assert.equal(f.editor.view.state.selection.main.anchor, 8);
		assert.equal(f.editor.view.state.selection.main.head, 2);
		assert.notEqual(f.win.document.activeElement, f.editor.input, "桌面启动只恢复草稿，不主动获焦");
		f.editor.apply({ value: "background input", anchor: 5, head: 5 });
		view.scheduleLocalDraft(); const timer = view.localDraftTimer;
		view.scheduleLocalDraft(); assert.equal(view.localDraftTimer, timer);
		f.win.document.dispatchEvent(new f.win.Event("visibilitychange"));
		assert.equal(view.localDraftTimer, null);
		assert.equal(view.localDraftStore.draft.active.content, "background input");
		f.editor.apply({ value: "last input", anchor: 4, head: 4 });
		for (const callback of cleanup.splice(0).reverse()) callback();
		const reopened = new LocalComposerDraftStore(disk, assert.fail);
		assert.equal(reopened.draft.active.content, "last input"); reopened.close();
	} finally { for (const callback of cleanup.reverse()) callback(); f.close(); }
});


test("图片草稿安静恢复，保存时检查原附件与实际目标，失败保留最新文字", async () => {
	for (const mode of ["valid", "missing", "source-changed"] as const) {
		const f = environment("![[image.png]]");
		try {
			const view = await draftSession(f.editor, f.win);
			const { TFile, Notice } = await import("obsidian");
			const notices = (Notice as unknown as { messages: string[] }).messages; notices.length = 0;
			const file = new TFile(); file.path = "image.png";
			const sources: string[] = [];
			view.app = { vault: { getAbstractFileByPath: () => mode === "missing" ? null : file }, metadataCache: {
				getFirstLinkpathDest: (_target: string, source: string) => { sources.push(source);
					return mode === "source-changed" && source === "Daily/new.md" ? null : file; },
			} };
			Object.assign(view, { composerImages: { editor: f.editor, pending: false } });
			f.editor.view.dispatch({ effects: setComposerImageLinks.of([{ from: 0, to: 14, link: "![[image.png]]", path: "image.png", sourcePath: "Daily/old.md" }]) });
			const before = f.editor.view.state;
			await view.validateRestoredDraft(view.captureLocalDraft());
			assert.equal(f.editor.view.state, before);
			assert.deepEqual(notices, []); assert.deepEqual(sources, []);
			let writes = 0;
			const create = view.memoCommandService.startCreate;
			view.memoCommandService.startCreate = (content: string, validate?: (path: string) => void) => {
				validate?.("Daily/new.md"); writes++; return create(content);
			};
			await view.saveInput();
			assert.equal(writes, mode === "valid" ? 1 : 0);
			assert.equal(f.editor.input.value, mode === "valid" ? "" : "![[image.png]]");
			assert.equal(view.localDraftStore.draft.active.content, f.editor.input.value);
			assert.equal(notices.length, mode === "valid" ? 0 : 1);
			if (mode !== "missing") assert.deepEqual(sources, ["Daily/old.md", "Daily/new.md"]);
			if (mode !== "valid") assert.match(notices[0], /image|attachment/i);
			view.localDraftStore.close();
		} finally { f.close(); }
	}
});

test("真实保存回调在关闭后清理对应草稿，旧保存不能清理新视图的输入", async () => {
	for (const newInput of [false, true]) {
		const f = environment("submitted");
		try {
			const disk = draftStorage(); const view = await draftSession(f.editor, f.win, disk);
			let confirm!: () => void;
			const dailyCommitted = new Promise<void>(resolve => { confirm = resolve; });
			view.memoCommandService.startCreate = () => ({ dailyCommitted, settled: Promise.resolve({ status: "saved", memo: null, timeBuoyDates: [], localRefreshPending: false }) });
			const saving = view.saveInput();
			await Promise.resolve();
			if (newInput) {
				f.editor.reset("new session");
				view.localDraftStore.changed();
				f.editor.reset("submitted");
			}
			view.flushLocalDraft(); view.localDraftStore.close(); view.trashViewClosed = true;
			const second = new LocalComposerDraftStore(disk, assert.fail);
			assert.equal(second.draft.active.content, "");
			confirm(); await saving;
			const restored = new LocalComposerDraftStore(disk, assert.fail);
			assert.equal(restored.draft.active.content, newInput ? "submitted" : "");
			assert.equal(restored.pending, null); restored.close(); second.close();
		} finally { f.close(); }
	}
});

test("Tag Suggest reuses calculations for unchanged candidates and query, including empty results", async () => {
	await ensureObsidianStub();
	const { KnomoTagSuggest } = await import("../src/ui/KnomoTagSuggest");
	const { editor, win, close } = environment("#");
	Object.assign(win.HTMLElement.prototype, {
		createDiv(this: HTMLElement, options: { cls?: string }) {
			const child = this.ownerDocument.createElement("div"); child.className = options.cls ?? "";
			this.appendChild(child); return child;
		},
		setText(this: HTMLElement, text: string) { this.textContent = text; },
		empty(this: HTMLElement) { this.replaceChildren(); },
		addClass(this: HTMLElement, name: string) { this.classList.add(name); },
		removeClass(this: HTMLElement, name: string) { this.classList.remove(name); },
		toggleClass(this: HTMLElement, name: string, enabled: boolean) { this.classList.toggle(name, enabled); },
	});
	mockDesktopSuggestionLayout(editor.input);
	let reads = 0;
	const tags = new Proxy(["alpha", "beta", "gamma"], { get(target, key, receiver) {
		if (typeof key === "string" && /^\d+$/.test(key)) reads++;
		return Reflect.get(target, key, receiver);
	} });
	const snapshot = { revision: 1, status: "ready", suggestions: tags };
	const suggest = new KnomoTagSuggest({} as never, editor.input, () => {}, {
		watchSuggestions: () => () => {}, getSnapshot: () => snapshot, ensureReady: async () => snapshot,
	} as never);
	const unregister = suggest.registerLifecycle();
	try {
		for (const query of ["", "alp", "zzz"]) {
			editor.reset(`#${query}`); editor.view.focus(); suggest.open();
			const baseline = reads;
			const popup = win.document.querySelector(".suggestion-container");
			if (query === "") {
				const options = popup!.querySelectorAll('[role="option"]');
				const changes = new win.MutationObserver(() => {});
				changes.observe(popup!, { subtree: true, attributes: true, attributeFilter: ["aria-selected"] });
				editor.input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "End" }));
				assert.deepEqual(changes.takeRecords().map(record => record.target), [options[0], options[2]]);
				changes.disconnect();
				assert.equal(popup!.querySelector('[aria-selected="true"]'), options[2]);
				assert.equal(editor.input.getAttribute("aria-activedescendant"), options[2].id);
			}
			for (let i = 0; i < 10; i++) {
				suggest.refresh();
				editor.input.dispatchEvent(new win.KeyboardEvent("keyup", { key: "ArrowLeft" }));
			}
			assert.equal(reads, baseline, `${query}: 重复刷新不访问标签内容`);
			assert.equal(win.document.querySelector(".suggestion-container"), popup);
			snapshot.revision++;
			suggest.refresh();
			assert.equal(reads, baseline, "无关索引发布不重复过滤候选");
			snapshot.suggestions = new Proxy(["alpha", "beta", "gamma"], { get(target, key, receiver) {
				if (typeof key === "string" && /^\d+$/.test(key)) reads++;
				return Reflect.get(target, key, receiver);
			} });
			suggest.refresh();
			assert.ok(reads > baseline, "新候选结果必须重新计算");
			const updated = reads;
			suggest.close(); suggest.open();
			assert.ok(reads > updated, "关闭后释放查询结果");
		}
	} finally { unregister(); close(); }
});

test("Tag Suggest cold readiness renders current candidates through keyup and cancels closed sessions", async (t) => {
	await ensureObsidianStub();
	const { KnomoTagSuggest } = await import("../src/ui/KnomoTagSuggest");
	const { VaultTagIndex } = await import("../src/services/VaultTagIndex");
	const { KnomoView } = await import("../src/ui/KnomoView");
	const { TFile } = await import("obsidian");
	for (const action of ["desktop", "mobile", "real-index", "retained", "toolbar", "toolbar-narrow", "toolbar-mobile", "keyup", "edit", "close", "escape", "blur", "ime", "reset", "destroy", "failure"] as const) {
		await t.test(action, async () => {
			const { editor, win, close } = environment("#");
			const prototype = win.HTMLElement.prototype;
			Object.assign(prototype, {
				createDiv(this: HTMLElement, options: { cls?: string }) {
					const child = this.ownerDocument.createElement("div");
					child.className = options.cls ?? ""; this.appendChild(child); return child;
				},
				setText(this: HTMLElement, text: string) { this.textContent = text; },
				empty(this: HTMLElement) { this.replaceChildren(); },
				addClass(this: HTMLElement, name: string) { this.classList.add(name); },
				removeClass(this: HTMLElement, name: string) { this.classList.remove(name); },
				toggleClass(this: HTMLElement, name: string, enabled: boolean) { this.classList.toggle(name, enabled); },
			});
			let resolve!: () => void;
			let reject!: (error: Error) => void;
			let tags: string[] = [];
			let status = "building";
			let requests = 0;
			const realIndex = action === "real-index" ? new VaultTagIndex({
				workspace: { containerEl: { win } },
				vault: { getConfig: () => [], getMarkdownFiles: () => [Object.assign(new TFile(), { path: "Tags.md", extension: "md" })] },
				metadataCache: { getFileCache: () => ({ allTags: ["alpha", "beta"] }) },
			} as never) : null;
			const pending = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
			const suggest = new KnomoTagSuggest({} as never, editor.input, () => {}, {
				watchSuggestions: () => () => {},
				getSnapshot: () => realIndex?.getSnapshot() ?? { revision: status === "ready" ? 1 : 0, suggestions: tags, status },
				ensureReady: () => { requests++; return realIndex?.ensureReady() ?? pending; },
			} as never);
			const unregister = suggest.registerLifecycle();
			try {
				if (action === "mobile" || action === "toolbar-mobile") win.document.getElementById("host")!.classList.add("knomo-mobile-composer-layer");
				if (action === "retained") tags = ["old"];
				editor.view.focus();
				if (action.startsWith("toolbar")) {
					editor.reset("");
					const button = win.document.body.appendChild(win.document.createElement("button"));
					button.focus();
					editor.input.addEventListener("composer-change", () => suggest.refresh());
					const view = Object.create(KnomoView.prototype) as { runComposerToolAction(action: string): boolean };
					Object.assign(view, { inputEl: editor.input, tagSuggest: suggest, containerEl: { win },
						currentLayout: action === "toolbar-mobile" ? "mobile" : action === "toolbar-narrow" ? "desktop-narrow" : "desktop-wide",
						composerOpen: true, isSaving: false, trashViewClosed: false, composerIsComposing: false });
					assert.equal(view.runComposerToolAction("insert-tag"), true);
					await new Promise<void>(done => win.requestAnimationFrame(() => done()));
					assert.equal(editor.input.value, "#");
				} else if (action === "desktop" || action === "real-index") suggest.refresh();
				else suggest.openForCurrentTrigger();
				assert.equal(win.document.querySelectorAll(".suggestion-item").length, action === "retained" ? 1 : 0);
				if (action === "keyup" || action === "edit" || action === "real-index") {
					editor.input.dispatchEvent(new win.KeyboardEvent("keyup", { key: "#", bubbles: true }));
					suggest.refresh();
				}
				if (action === "edit") {
					editor.apply({ value: "#bet", anchor: 4, head: 4 });
					suggest.refresh();
					editor.input.dispatchEvent(new win.KeyboardEvent("keyup", { key: "t", bubbles: true }));
				}
				if (action === "close") suggest.close();
				if (action === "escape") editor.input.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
				if (action === "blur") { editor.input.blur(); editor.view.focus(); }
				if (action === "ime") {
					editor.input.dispatchEvent(new win.CompositionEvent("compositionstart", { bubbles: true }));
					editor.input.dispatchEvent(new win.CompositionEvent("compositionend", { bubbles: true }));
				}
				if (action === "reset") editor.reset("#");
				if (action === "destroy") { unregister(); editor.destroy(); }
				tags = ["alpha", "beta"]; status = "ready";
				if (realIndex) await realIndex.ensureReady();
				else if (action === "failure") reject(new Error("index unavailable"));
				else await new Promise<void>(done => win.setTimeout(() => { resolve(); done(); }, 0));
				await Promise.resolve();
				assert.equal(requests, 1, `${action}: readiness requests are merged`);
				const labels = Array.from(win.document.querySelectorAll(".suggestion-item"), el => el.textContent);
				assert.deepEqual(labels, action === "edit" ? ["beta"] : ["desktop", "mobile", "real-index", "retained", "toolbar", "toolbar-narrow", "toolbar-mobile", "keyup"].includes(action) ? tags : [], action);
			} finally {
				unregister();
				realIndex?.onunload();
				close();
			}
		});
	}
});

test("colored highlight decorations follow host capability and leave source, selection and history intact", () => {
	for (const enabled of [false, true]) {
		for (const [prefix, color] of [["🔴", "red"], ["🟥", "red"], ["🟠", "orange"], ["🟡", "yellow"], ["🟢", "green"], ["🔵", "blue"], ["🟣", "purple"]]) {
			const body = prefix + " 正文😀";
			const value = "==" + body + "==\nend";
			const { editor, close } = environment(value, enabled);
			try {
				const mark = editor.input.querySelector("mark")!;
				assert.equal(mark.textContent, enabled ? " 正文😀" : body);
				assert.equal(mark.getAttribute("data-highlight"), enabled ? color : null);
				assert.equal(editor.input.value, value);
				assert.deepEqual([editor.input.selectionStart, editor.input.selectionEnd], [value.length, value.length]);
				assert.equal(undoDepth(editor.view.state), 0);
				editor.input.setSelectionRange(3, 3);
				assert.equal(editor.input.querySelector("mark"), null);
				assert.ok(editor.input.textContent?.includes("==" + body + "=="));
				editor.input.setSelectionRange(value.length, value.length);
				assert.equal(editor.input.querySelector("mark")?.getAttribute("data-highlight"), enabled ? color : null);
				assert.equal(undoDepth(editor.view.state), 0);
			} finally { close(); }
		}
	}
});

test("colored highlight toggles preserve nested body and raw emoji through undo and redo", () => {
	const value = "==🟣 **正文😀**==\nend";
	const { editor, close } = environment(value, true);
	try {
		assert.equal(editor.input.querySelector("mark")?.textContent, " 正文😀");
		assert.equal(editor.input.querySelector("strong")?.textContent, "正文😀");
		editor.input.setSelectionRange(2, value.indexOf("\n") - 2);
		const result = runComposerCommand(value, editor.input.selectionStart, editor.input.selectionEnd, "highlight");
		assert.equal(result.type, "changed");
		if (result.type !== "changed") throw new Error("Expected highlight removal");
		editor.apply(result.edit);
		assert.equal(editor.input.value, "🟣 **正文😀**\nend");
		undo(editor.view);
		assert.equal(editor.input.value, value);
		editor.input.setSelectionRange(value.length, value.length);
		assert.equal(editor.input.querySelector("mark")?.getAttribute("data-highlight"), "purple");
		redo(editor.view);
		assert.equal(editor.input.value, "🟣 **正文😀**\nend");
	} finally { close(); }
});

test("colored highlight prefixes remain correct after IME edits before and inside the prefix", async () => {
	const initial = "start\n==🔴 正文==\nend";
	const { editor, win, close } = environment(initial, true);
	try {
		editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
		for (const text of ["n", "ni", "你"]) {
			editor.view.dispatch({ changes: { from: 0, to: editor.input.value.indexOf("\n"), insert: text },
				selection: { anchor: text.length }, annotations: Transaction.userEvent.of("input.type.compose") });
			assert.equal(editor.input.querySelector("mark")?.getAttribute("data-highlight"), "red");
			assert.equal(editor.input.querySelector("mark")?.textContent, " 正文");
		}
		editor.input.dispatchEvent(new win.CompositionEvent("compositionend", { data: "你" }));
		await new Promise(resolve => setTimeout(resolve, 80));
		const prefixFrom = editor.input.value.indexOf("🔴");
		editor.input.setSelectionRange(prefixFrom, prefixFrom + "🔴".length);
		editor.input.dispatchEvent(new win.CompositionEvent("compositionstart"));
		editor.view.dispatch({ changes: { from: prefixFrom, to: prefixFrom + "🔴".length, insert: "🟦" },
			selection: { anchor: prefixFrom + "🟦".length }, annotations: Transaction.userEvent.of("input.type.compose") });
		editor.input.dispatchEvent(new win.CompositionEvent("compositionend", { data: "🟦" }));
		await new Promise(resolve => setTimeout(resolve, 80));
		editor.input.setSelectionRange(editor.input.value.length, editor.input.value.length);
		assert.equal(editor.input.value, "你\n==🟦 正文==\nend");
		assert.equal(editor.input.querySelector("mark")?.getAttribute("data-highlight"), "blue");
		assert.equal(editor.input.querySelector("mark")?.textContent, " 正文");
	} finally { close(); }
});

test("empty colored highlights and ordinary highlights preserve their source on reset", () => {
	for (const value of ["==🔴==\nend", "==🔵\uFE0F 正文==\nend", "== 🔴 普通==\nend", "==普通==\nend"]) {
		const { editor, close } = environment(value, true);
		try {
			assert.equal(editor.input.value, value);
			assert.equal(undoDepth(editor.view.state), 0);
			editor.reset(value);
			assert.equal(editor.input.value, value);
			assert.equal(undoDepth(editor.view.state), 0);
		} finally { close(); }
	}
});

test("content resize measurement preserves editing state and stops after destruction", t => {
	let notify: ResizeObserverCallback | undefined;
	let observer: ResizeObserver | undefined;
	const targets: Element[] = [];
	let disconnected = false;
	class ContentResizeObserver implements ResizeObserver {
		constructor(callback: ResizeObserverCallback) { notify = callback; observer = this; }
		observe(target: Element): void { targets.push(target); }
		unobserve(): void {}
		disconnect(): void { disconnected = true; }
	}
	const { editor, close } = environment("==🔴 正文==\nend", true, win => {
		Object.defineProperty(win, "ResizeObserver", { value: ContentResizeObserver, configurable: true });
	});
	const measure = t.mock.method(editor.view, "requestMeasure", () => {});
	try {
		const state = editor.view.state;
		const capture = editor.capture();
		assert.deepEqual(targets, [editor.input]);
		assert.ok(notify);
		assert.ok(observer);
		notify([], observer);
		assert.equal(measure.mock.callCount(), 1);
		assert.equal(editor.view.state, state);
		assert.equal(capture.valid(), true);
		assert.equal(undoDepth(editor.view.state), 0);
		editor.destroy();
		assert.equal(disconnected, true);
		const measurementsAtDestroy = measure.mock.callCount();
		notify([], observer);
		assert.equal(measure.mock.callCount(), measurementsAtDestroy);
		assert.equal(capture.valid(), false);
	} finally { measure.mock.restore(); close(); }
});

test("clicking the blank scroll area starts input at the end without changing the draft or history", () => {
	const value = "正文😀";
	const { editor, win, close } = environment(value, true);
	try {
		editor.input.setSelectionRange(0, 0);
		editor.view.scrollDOM.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
		assert.equal(win.document.activeElement === editor.input, true);
		assert.equal(editor.input.value, value);
		assert.deepEqual([editor.input.selectionStart, editor.input.selectionEnd], [value.length, value.length]);
		assert.equal(undoDepth(editor.view.state), 0);
		editor.input.setSelectionRange(0, 0);
		editor.view.scrollDOM.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0, shiftKey: true }));
		assert.deepEqual([editor.input.selectionStart, editor.input.selectionEnd], [0, value.length]);
		assert.equal(editor.input.value, value);
		editor.input.blur();
		editor.input.disabled = true;
		editor.view.scrollDOM.dispatchEvent(new win.MouseEvent("click", { bubbles: true, button: 0 }));
		assert.equal(win.document.activeElement === editor.input, false);
	} finally { close(); }
});

test("移动端引用在异步读取前打开编辑器，结果只更新引用，不重新聚焦或移动新选区", async () => {
	const { editor, close } = environment("comment");
	try {
		const view = await sessionView(editor);
		view.currentLayout = "mobile"; view.composerOpen = false;
		Object.assign(view, { mobileSearchController: { isOpen: false }, app: { workspace: { getActiveViewOfType: () => view } } });
		let opens = 0;
		view.openComposer = () => { opens++; view.composerOpen = true; editor.view.focus(); };
		let finish!: (value: { text: string }) => void;
		view.memoCommandService.createReferenceText = () => new Promise(resolve => { finish = resolve; });
		const pending = view.handleMemoAction("reference", sessionMemo("source"));
		assert.equal(opens, 1, "原始点击调用栈内必须打开编辑器");
		await Promise.resolve();
		editor.input.setSelectionRange(1, 3);
		finish({ text: "[[source]]" }); await pending;
		assert.equal(opens, 1, "异步结果不重新打开、抢焦点或重置入场动画");
		assert.equal(editor.input.selectionStart, 1); assert.equal(editor.input.selectionEnd, 3);
		assert.equal(view.quoteReferenceText, "[[source]]");
		assert.equal(editor.input.value, "comment");
	} finally { close(); }
});

test("移动端引用等待期间关闭重开、切页或读取失败，不追加迟到引用也不重新打开", async () => {
	for (const scenario of ["close-reopen", "other-view", "failure"] as const) {
		const { editor, win, close } = environment("draft");
		try {
			const view = await sessionView(editor);
			view.currentLayout = "mobile"; view.composerOpen = false;
			let active = true, opens = 0;
			Object.assign(view, { mobileSearchController: { isOpen: false }, app: { workspace: { getActiveViewOfType: () => active ? view : null } } });
			view.openComposer = () => { opens++; view.composerOpen = true; editor.view.focus(); };
			let finish!: (value: { text: string }) => void, fail!: (error: Error) => void;
			view.memoCommandService.createReferenceText = () => new Promise((resolve, reject) => { finish = resolve; fail = reject; });
			const pending = view.handleMemoAction("reference", sessionMemo("source"));
			await Promise.resolve();
			if (scenario === "close-reopen") {
				editor.input.dispatchEvent(new win.Event("composer-action-cancel"));
				view.composerOpen = false; view.composerOpen = true;
			}
			if (scenario === "other-view") active = false;
			if (scenario === "failure") fail(new Error("reference read failed"));
			else finish({ text: "[[late]]" });
			await pending;
			assert.equal(view.quoteReferenceText, null, scenario);
			assert.equal(editor.input.value, "draft", scenario);
			assert.equal(opens, 1, scenario);
		} finally { close(); }
	}
});
