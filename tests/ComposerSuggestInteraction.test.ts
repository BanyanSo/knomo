import test from "node:test";
import assert from "node:assert/strict";
import { redo, undo, undoDepth } from "@codemirror/commands";
import type { TFile } from "obsidian";
import type { KnomoTagSuggest } from "../src/ui/KnomoTagSuggest";
import type { KnomoWikiLinkSuggest } from "../src/ui/KnomoWikiLinkSuggest";
import { createMobilePopupFixture, mockDesktopSuggestionLayout, mockMobileSuggestionLayout } from "./helpers/mobilePopupFixture";
import { ComposerSaveShortcutController } from "../src/ui/ComposerSaveShortcutController";

function mousePointer(target: HTMLElement, type: "pointerdown" | "pointerup"): void {
	const event = new target.ownerDocument.defaultView!.MouseEvent(type, { bubbles: true, cancelable: true });
	Object.defineProperties(event, { pointerType: { value: "mouse" }, pointerId: { value: 1 } });
	target.dispatchEvent(event);
}

async function fixture(kind: "tag" | "link", mobile = true) {
	const f = await createMobilePopupFixture();
	Object.assign(f.view, { composerSaveShortcutController: new ComposerSaveShortcutController() });
	if (!mobile) {
		Object.assign(f.view, { currentLayout: "desktop-wide" });
		f.layer.classList.remove("knomo-mobile-composer-layer", "is-layout-mobile");
		f.layer.classList.add("is-layout-desktop-wide");
	}
	const view = f.view as unknown as { tagSuggest: KnomoTagSuggest; wikiLinkSuggest: KnomoWikiLinkSuggest;
		app: { vault: object; metadataCache: object }; getWikiLinkSourcePath: () => string };
	const names = ["Alpha", "Beta", "Delta", "Epsilon", "Gamma", "Iota", "Kappa", "Lambda", "Omega", "Theta"];
	let files = names.map(basename => ({ basename, path: `Notes/${basename}.md`, extension: "md" }) as TFile);
	Object.assign(view.tagSuggest, { vaultTagIndex: { watchSuggestions: () => () => {}, getSnapshot: () => ({ status: "ready", revision: 1, suggestions: names.map(name => name.toLowerCase()) }) } });
	Object.assign(view.app.vault, {
		getMarkdownFiles: () => files,
		getAbstractFileByPath: (path: string) => files.find(file => file.path === path) ?? null,
	});
	view.app.metadataCache = {
		fileToLinktext: (file: TFile) => file.basename,
		getFirstLinkpathDest: (text: string) => files.find(file => file.basename === text || file.path.replace(/\.md$/i, "") === text) ?? null,
	};
	view.getWikiLinkSourcePath = () => "Daily/2026-10-21.md";
	f.win.HTMLElement.prototype.scrollIntoView = () => undefined;
	f.win.HTMLElement.prototype.setCssProps = function(props: Record<string, string>) {
		for (const [key, value] of Object.entries(props)) this.style.setProperty(key, value);
	};
	const input = f.view.inputEl;
	const suggest = kind === "tag" ? view.tagSuggest : view.wikiLinkSuggest;
	const initial = kind === "tag" ? "prefix #" : "prefix [[]]";
	if (mobile) mockMobileSuggestionLayout(input);
	else mockDesktopSuggestionLayout(input);
	const waitForSuggestionLayout = async () => {
		await new Promise<void>(resolve => f.win.requestAnimationFrame(() => resolve()));
	};
	const open = async () => {
		input.composer.setSaving(false);
		input.composer.reset(initial);
		const cursor = kind === "tag" ? initial.length : initial.length - 2;
		input.setSelectionRange(cursor, cursor);
		input.composer.view.focus();
		if (kind === "tag") view.tagSuggest.open(); else view.wikiLinkSuggest.openForCurrentRange();
		const popup = f.win.document.querySelector<HTMLElement>(kind === "tag" ? ".knomo-tag-suggest-popover" : ".knomo-link-suggest-popover")!;
		assert.ok(popup);
		const list = popup.querySelector<HTMLElement>(":scope > .suggestion")!;
		assert.ok(list, "原生外壳必须包含独立滚动列表");
		const rows = Array.from(list.children) as HTMLElement[];
		Object.defineProperty(list, "clientHeight", { configurable: true, value: 88 });
		for (const [index, row] of rows.entries()) Object.defineProperties(row, {
			offsetTop: { configurable: true, value: index * 44 }, offsetHeight: { configurable: true, value: 44 },
			clientHeight: { configurable: true, value: 44 },
		});
		await waitForSuggestionLayout();
		return { popup, list, rows };
	};
	const key = (key: string, options: KeyboardEventInit = {}) => {
		const event = new f.win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
		input.dispatchEvent(event);
		input.dispatchEvent(new f.win.KeyboardEvent("keyup", { key, bubbles: true, ...options }));
		return event.defaultPrevented;
	};
	return { ...f, input, suggest, initial, open, key, waitForSuggestionLayout, setFiles: (next: TFile[]) => { files = next; } };
}

for (const method of ["Enter", "mouse", "touch", "Tab"] as const) test(`tag: ${method} keeps the completed tag cursor on its line`, async () => {
	const f = await fixture("tag", method === "touch");
	const initial = "今天 #al";
	const completed = "今天 #alpha";
	try {
		for (const [suffix, confirmedSuffix] of [
			["\n下一行", " \n下一行"], ["\n", " \n"], ["\n\n下一行", " \n\n下一行"], [" \n下一行", " \n下一行"],
			[" 正文", " 正文"], ["\t正文", "\t正文"], ["，正文", " ，正文"], [", text", " , text"], ["", " "],
		] as const) {
			f.input.composer.reset(initial + suffix);
			f.input.setSelectionRange(initial.length, initial.length);
			f.input.composer.view.focus();
			(f.suggest as KnomoTagSuggest).open();
			await f.waitForSuggestionLayout();
			const row = f.win.document.querySelector<HTMLElement>(".knomo-tag-suggest-popover .suggestion-item")!;
			assert.equal(row.textContent, "alpha");
			if (method === "Enter" || method === "Tab") assert.equal(f.key(method), true);
			else if (method === "mouse") {
				for (const type of ["pointerdown", "mousedown", "pointerup"]) {
					const event = new f.win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
					Object.defineProperties(event, { pointerType: { value: "mouse" }, pointerId: { value: 1 } });
					row.dispatchEvent(event);
				}
				await f.click(row);
			} else {
				const touch = (type: "touchstart" | "touchend") => {
					const point = { identifier: 1, clientX: 20, clientY: 20, target: row };
					const event = new f.win.Event(type, { bubbles: true, cancelable: true });
					Object.defineProperties(event, { touches: { value: type === "touchstart" ? [point] : [] }, changedTouches: { value: [point] } });
					row.dispatchEvent(event);
				};
				f.pointer(row, "pointerdown");
				touch("touchstart");
				f.pointer(row, "pointerup");
				touch("touchend");
				await f.click(f.input);
			}
			const expected = completed + (method === "Tab" ? suffix : confirmedSuffix);
			const cursor = completed.length + (method === "Tab" ? 0 : 1);
			assert.equal(f.input.value, expected, JSON.stringify(suffix));
			assert.equal(f.input.selectionStart, cursor, JSON.stringify(suffix));
			assert.equal(f.input.selectionEnd, cursor);
			assert.equal(f.win.document.activeElement, f.input);
			assert.equal(f.win.document.querySelector(".knomo-tag-suggest-popover") !== null, method === "Tab");
			assert.equal(undoDepth(f.input.composer.view.state), 1);
			assert.equal(undo(f.input.composer.view), true);
			assert.equal(f.input.value, initial + suffix);
			assert.equal(f.input.selectionStart, initial.length);
			assert.equal(redo(f.input.composer.view), true);
			assert.equal(f.input.value, expected);
			assert.equal(f.input.selectionStart, cursor);
		}
	} finally { f.close(); }
});

for (const mobile of [false, true]) test(`tag/${mobile ? "mobile" : "desktop"}: published candidates refresh without input and reject removed selections`, async () => {
	const f = await fixture("tag", mobile);
	const listeners = new Set<() => void>();
	let tags = ["alpha", "beta", "gamma"];
	const publish = (next: string[]) => { tags = next; for (const listener of [...listeners]) listener(); };
	Object.assign(f.suggest, { vaultTagIndex: {
		getSnapshot: () => ({ status: "ready", revision: 1, suggestions: tags }),
		watchSuggestions: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
	} });
	try {
		f.input.composer.reset("#"); f.input.composer.view.focus();
		(f.suggest as KnomoTagSuggest).open();
		f.key("ArrowDown");
		const oldList = f.win.document.querySelector<HTMLElement>(".knomo-suggest-list")!;
		oldList.scrollTop = 32;
		publish(["beta", "gamma"]);
		const list = f.win.document.querySelector<HTMLElement>(".knomo-suggest-list")!;
		assert.deepEqual(Array.from(list.children, row => row.textContent), ["beta", "gamma"]);
		assert.equal(list.querySelector(".is-selected")?.textContent, "beta");
		assert.equal(list.scrollTop, 32);
		await f.waitForSuggestionLayout();
		const beta = list.children[0] as HTMLElement;
		mousePointer(beta, "pointerdown");
		publish(["gamma"]);
		mousePointer(beta, "pointerup");
		beta.click();
		assert.equal(f.input.value, "#", "旧事件不能选择已移除候选");
		f.key("Enter");
		assert.equal(f.input.value, "#gamma ");
		assert.equal(listeners.size, 0);
		publish(["later"]);
		assert.equal(f.win.document.querySelector(".knomo-tag-suggest-popover"), null);
	} finally { f.close(); }
});

test("tag: ranks full paths and renders only the host's match ranges", async t => {
	const f = await fixture("tag", false);
	const host = require("obsidian") as typeof import("obsidian");
	const tags = ["daily_run", "run/slow", "running", "运动/run", "run/fast", "runner", "Run", "运动/跑步"];
	const calls: Array<[string, string]> = [];
	const scored: Record<string, number> = { daily_run: 9, running: 2, "运动/run": 10, "run/fast": 3, runner: 2 };
	t.mock.method(host, "prepareFuzzySearch", (query: string) => (tag: string) => {
		calls.push([query, tag]);
		const score = scored[tag];
		if (query.toLowerCase() !== "run" || score === undefined) return null;
		return { score, matches: tag === "运动/run" ? [[3, 6]] : [] };
	});
	t.mock.method(host, "renderResults", (el: HTMLElement, text: string, result: { matches: [number, number][] }) => {
		const [from, to] = result.matches[0];
		el.append(text.slice(0, from), el.ownerDocument.createElement("mark"), text.slice(to));
		el.querySelector("mark")!.textContent = text.slice(from, to);
	});
	Object.assign(f.suggest, { vaultTagIndex: {
		watchSuggestions: () => () => {},
		getSnapshot: () => ({ status: "ready", suggestions: tags, displayByKey: new Map([["运动", "运动"]]) }),
	} });
	const rows = () => Array.from(f.win.document.querySelectorAll(".knomo-tag-suggest-popover .suggestion-item"), el => el.textContent);
	const type = (value: string) => f.input.composer.apply({ value, anchor: value.length, head: value.length });
	try {
		f.input.composer.reset("#"); f.input.composer.view.focus(); (f.suggest as KnomoTagSuggest).open();
		assert.deepEqual(rows(), tags);
		assert.deepEqual(calls, []);
		type("#RUN");
		assert.deepEqual(rows(), ["Run", "run/fast", "running", "runner", "run/slow", "运动/run", "daily_run"]);
		assert.equal(f.win.document.querySelector(".suggestion-item mark")?.textContent, "run");
		assert.deepEqual(calls, tags.map(tag => ["RUN", tag]));
		(f.suggest as KnomoTagSuggest).refresh();
		assert.equal(calls.length, tags.length);
		assert.equal(f.key("Enter"), true);
		assert.equal(f.input.value, "#Run ");
		type("#运动/");
		assert.deepEqual(rows(), ["运动/run", "运动/跑步"]);
		type("#运动");
		assert.deepEqual(rows(), ["运动/run", "运动/跑步"]);
		type("#");
		assert.deepEqual(rows(), tags);
		type("#unmatched");
		assert.deepEqual(rows(), []);
		const searched = calls.length;
		(f.suggest as KnomoTagSuggest).refresh();
		assert.equal(calls.length, searched, "没有命中也复用查询结果");
	} finally { f.close(); }
});

test("tag: follows the new default, retains explicit Home selection, and resets at another occurrence", async () => {
	const f = await fixture("tag", false);
	let tags: readonly string[] = ["running", "runner"];
	let refresh = () => {};
	Object.assign(f.suggest, { vaultTagIndex: {
		watchSuggestions: (listener: () => void) => { refresh = listener; return () => {}; },
		getSnapshot: () => ({ status: "ready", suggestions: tags }),
	} });
	const publish = (next: string[]) => { tags = next; refresh(); };
	const active = () => f.win.document.querySelector(".knomo-tag-suggest-popover .is-selected");
	const open = (text: string, at: number) => {
		f.input.composer.reset(text); f.input.setSelectionRange(at, at);
		f.input.composer.view.focus(); (f.suggest as KnomoTagSuggest).open();
	};
	try {
		open("#run", 4);
		assert.equal(active()?.textContent, "running");
		publish(["running", "runner", "run"]);
		assert.equal(active()?.textContent, "run");
		f.key("Enter");
		assert.equal(f.input.value, "#run ");
		publish(["running", "runner"]);
		open("#run #run", 4);
		assert.equal(f.key("Home"), true);
		publish(["run", "runner", "Running"]);
		assert.equal(active()?.textContent, "Running");
		const list = active()!.parentElement!;
		list.scrollTop = 64;
		f.input.setSelectionRange(9, 9);
		await f.waitForSuggestionLayout();
		assert.equal(active()?.textContent, "run");
		assert.equal(list.scrollTop, 0);
		assert.equal(f.input.getAttribute("aria-activedescendant"), active()?.id);
		f.key("ArrowDown");
		publish(["run", "Running"]);
		assert.equal(active()?.textContent, "run");
		f.key("Enter");
		assert.equal(f.input.value, "#run #run ");
	} finally { f.close(); }
});

for (const method of ["mouse", "touch"] as const) test(`tag: ${method} confirms the original key or cancels after an intervening change`, async () => {
	const f = await fixture("tag", method === "touch");
	let tags = ["run", "running"];
	let refresh = () => {};
	Object.assign(f.suggest, { vaultTagIndex: {
		watchSuggestions: (listener: () => void) => { refresh = listener; return () => {}; },
		getSnapshot: () => ({ status: "ready", suggestions: tags }),
	} });
	try {
		for (const change of ["word", "selection", "same-query", "removed-reordered", "case-only"] as const) {
			tags = ["run", "running"];
			const value = "#run #running #run";
			f.input.composer.reset(value); f.input.composer.view.focus();
			f.input.setSelectionRange(4, 4); (f.suggest as KnomoTagSuggest).open();
			await f.waitForSuggestionLayout();
			const row = f.win.document.querySelectorAll<HTMLElement>(".knomo-tag-suggest-popover .suggestion-item")[1];
			const pointer = method === "mouse" ? mousePointer : f.pointer;
			pointer(row, "pointerdown");
			if (change === "word") f.input.setSelectionRange(9, 9);
			if (change === "selection") f.input.setSelectionRange(1, 4);
			if (change === "same-query") f.input.setSelectionRange(value.length, value.length);
			if (change === "removed-reordered") { tags = ["run/5k", "run"]; refresh(); }
			// 快照已发布，但列表还没收到此次变化的回调。
			if (change === "case-only") tags = ["run", "Running"];
			const release = f.win.document.querySelectorAll<HTMLElement>(".knomo-tag-suggest-popover .suggestion-item")[1] ?? row;
			pointer(release, "pointerup");
			if (method === "mouse") release.dispatchEvent(new f.win.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
			assert.equal(f.input.value, change === "case-only" ? "#Running #running #run" : value, change);
			if (change === "word" || change === "selection") {
				assert.equal(f.win.document.querySelector(".knomo-tag-suggest-popover"), null);
				for (const key of ["Tab", "Enter"]) {
					assert.equal((f.suggest as KnomoTagSuggest).handleKeydown(new f.win.KeyboardEvent("keydown", { key })), false);
				}
				f.input.setSelectionRange(4, 4);
				assert.equal(f.win.document.querySelector(".knomo-tag-suggest-popover .is-selected")?.textContent, "run");
			}
		}
	} finally { f.close(); }
});

test("tag: unexpected build rejection retains usable rows and retries only in a new session", async t => {
	const f = await fixture("tag");
	const warns: unknown[][] = [];
	const errors: unknown[][] = [];
	t.mock.method(console, "warn", (...args: unknown[]) => { warns.push(args); });
	t.mock.method(console, "error", (...args: unknown[]) => { errors.push(args); });
	let requests = 0;
	let status = "building";
	let revision = 1;
	Object.assign(f.suggest, { vaultTagIndex: {
		getSnapshot: () => ({ status, revision, suggestions: ["alpha"] }),
		watchSuggestions: () => () => {},
		ensureReady: async () => {
			if (++requests === 1) { status = "idle"; throw new Error("Daily/2026-12-14.md private body attachment.png"); }
			status = "ready"; revision++;
		},
	} });
	try {
		f.input.composer.reset("#"); f.input.composer.view.focus();
		(f.suggest as KnomoTagSuggest).open();
		for (let i = 0; i < 5; i++) await Promise.resolve();
		assert.equal(f.win.document.querySelector(".suggestion-item")?.textContent, "alpha");
		assert.equal(errors.length, 0);
		assert.equal(warns.length, 1);
		assert.doesNotMatch(JSON.stringify(warns), /Daily\/2026-12-14|private body|attachment\.png/);
		for (let i = 0; i < 5; i++) (f.suggest as KnomoTagSuggest).refresh();
		assert.equal(requests, 1);
		f.suggest.close(); (f.suggest as KnomoTagSuggest).open();
		for (let i = 0; i < 5; i++) await Promise.resolve();
		assert.equal(requests, 2);
		f.key("Enter");
		assert.equal(f.input.value, "#alpha ");
	} finally { f.close(); }
});

for (const action of ["escape", "blur", "ime", "reset", "close", "destroy"] as const) test(`tag: publication cannot reopen after ${action}`, async () => {
	const f = await fixture("tag");
	const listeners = new Set<() => void>();
	let tags = ["alpha"];
	Object.assign(f.suggest, { vaultTagIndex: {
		getSnapshot: () => ({ status: "ready", revision: 1, suggestions: tags }),
		watchSuggestions: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
	} });
	try {
		await f.open();
		const queued = [...listeners];
		if (action === "escape") f.key("Escape");
		if (action === "blur") { f.input.blur(); f.input.composer.view.focus(); }
		if (action === "ime") f.input.dispatchEvent(new f.win.CompositionEvent("compositionstart", { bubbles: true }));
		if (action === "reset") f.input.composer.reset("#");
		if (action === "close") f.suggest.close();
		if (action === "destroy") f.close();
		assert.equal(listeners.size, 0);
		tags = ["later"];
		for (const listener of queued) listener();
		if (action !== "destroy") assert.equal(f.win.document.querySelector(".knomo-tag-suggest-popover"), null);
	} finally { if (action !== "destroy") f.close(); }
});

test("tag: a real index updates an open empty session when exclusions change without typing", async () => {
	const f = await fixture("tag");
	const { VaultTagIndex } = await import("../src/services/VaultTagIndex");
	const { TFile } = await import("obsidian");
	const file = Object.assign(new TFile(), { path: "Monthly/a.md", extension: "md", stat: { mtime: 1 } });
	let rules: string[] = [];
	let activeRules: string[] = [];
	let unavailable = false;
	const callbacks = new Map<string, (...args: unknown[]) => void>();
	const on = (key: string, callback: (...args: unknown[]) => void) => { callbacks.set(key, callback); return {}; };
	const index = new VaultTagIndex({
		workspace: { containerEl: { win: f.win } },
		vault: { getConfig: () => { if (unavailable) throw new Error("rules unavailable"); return rules; }, getMarkdownFiles: () => [file], on, offref() {} },
		metadataCache: { on, getFileCache: () => ({ allTags: ["#Current"] }),
			updateUserIgnoreFilters: () => { activeRules = [...rules]; },
			isUserIgnored: (path: string) => activeRules.some(rule => path.startsWith(rule)),
		},
	} as never);
	index.load();
	Object.assign(f.suggest, { vaultTagIndex: index });
	try {
		f.input.composer.reset("#"); f.input.composer.view.focus();
		(f.suggest as KnomoTagSuggest).open();
		await index.ensureReady(); await Promise.resolve();
		assert.equal(f.win.document.querySelector(".suggestion-item")?.textContent, "Current");
		const originalList = f.win.document.querySelector(".knomo-suggest-list");
		unavailable = true; callbacks.get("config-changed")!("userIgnoreFilters");
		await index.ensureReady();
		assert.equal(index.getSnapshot().exclusionState, "degraded");
		assert.equal(f.win.document.querySelector(".knomo-suggest-list"), originalList);
		unavailable = false;
		rules = ["Monthly/"]; callbacks.get("config-changed")!("userIgnoreFilters");
		await index.ensureReady();
		assert.equal(f.win.document.querySelector(".knomo-tag-suggest-popover"), null);
		rules = []; callbacks.get("config-changed")!("userIgnoreFilters");
		await index.ensureReady();
		assert.equal(f.win.document.querySelector(".suggestion-item")?.textContent, "Current");
		assert.equal(f.input.value, "#");
		unavailable = true; callbacks.get("config-changed")!("userIgnoreFilters");
		await index.ensureReady();
		f.key("Enter");
		assert.equal(f.input.value, "#Current ", "降级候选仍可补全");
	} finally { f.close(); index.unload(); }
});

for (const mobile of [false, true]) for (const kind of ["tag", "link"] as const) {
	const context = `${mobile ? "mobile" : "desktop"}/${kind}`;
	test(`${context}: native list navigation and hover retain rows, scroll and editor focus`, async () => {
		const f = await fixture(kind, mobile);
		try {
			const { popup, list, rows } = await f.open();
			assert.equal(rows.length, 10);
			assert.equal(popup.classList.contains("suggestion-container"), true);
			assert.equal(rows[0].classList.contains("suggestion-item"), true);
			if (kind === "link") assert.ok(rows[0].querySelector(".suggestion-content > .suggestion-title"));
			const selected = () => rows.findIndex(row => row.getAttribute("aria-selected") === "true");
			for (const [key, index] of [["End", 9], ["Home", 0], ["PageDown", 1], ["PageDown", 3], ["PageUp", 2], ["Home", 0], ["ArrowUp", 9], ["ArrowDown", 0]] as const) {
				assert.equal(f.key(key), true, key);
				assert.equal(selected(), index, key);
				assert.equal(list.children[index], rows[index], "导航不能重建行 DOM");
				assert.equal(popup.scrollTop, 0, "只滚动内层列表");
			}
			const hover = new f.win.MouseEvent("pointermove", { bubbles: true });
			Object.defineProperties(hover, { pointerType: { value: "mouse" }, pointerId: { value: 1 } });
			rows[4].dispatchEvent(hover);
			assert.equal(selected(), 4);
			assert.equal(f.input.getAttribute("aria-activedescendant"), rows[4].id);
			assert.equal(f.win.document.activeElement, f.input);
			for (const options of [{ shiftKey: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true }, { isComposing: true }]) {
				assert.equal(f.suggest.handleKeydown(new f.win.KeyboardEvent("keydown", { key: "Enter", ...options })), false);
			}
			assert.equal(f.input.value, f.initial);
			const query = kind === "tag" ? "prefix #a" : "prefix [[a]]";
			const cursor = kind === "tag" ? query.length : query.length - 2;
			f.input.composer.apply({ value: query, anchor: cursor, head: cursor });
			const refreshed = f.win.document.querySelector<HTMLElement>(".knomo-native-suggest .knomo-suggest-list")!;
			assert.equal(refreshed.children[0].getAttribute("aria-selected"), "true", "新查询回到首项，避免沿用上一查询的索引");
		} finally { f.close(); }
	});

	test(`${context}: Tab continues completion, Enter finishes and Escape stays dismissed after keyup`, async () => {
		const f = await fixture(kind, mobile);
		try {
			await f.open();
			assert.equal(f.key("Escape"), true);
			assert.equal(f.win.document.querySelector(".knomo-native-suggest"), null);
			await f.open();
			assert.equal(f.key("Tab"), true);
			assert.equal(f.input.value, kind === "tag" ? "prefix #alpha" : "prefix [[Alpha]]");
			assert.equal(f.input.selectionStart, kind === "tag" ? "prefix #alpha".length : "prefix [[Alpha".length);
			assert.ok(f.win.document.querySelector(".knomo-native-suggest"));
			const historyAfterTab = undoDepth(f.input.composer.view.state);
			assert.equal(f.key("Enter"), true);
			assert.equal(f.input.value, kind === "tag" ? "prefix #alpha " : "prefix [[Alpha]]");
			assert.equal(f.input.selectionStart, f.input.value.length);
			if (kind === "link") assert.equal(undoDepth(f.input.composer.view.state), historyAfterTab, "仅移动光标不增加撤销记录");
			assert.equal(f.win.document.querySelector(".knomo-native-suggest"), null);
			assert.equal(f.win.document.activeElement, f.input);
		} finally { f.close(); }
	});

	test(`${context}: mouse confirmation commits once and retains input focus`, async () => {
		const f = await fixture(kind, mobile);
		try {
			const { rows } = await f.open();
			const row = rows[1];
			for (const type of ["pointerdown", "mousedown", "pointerup"] as const) {
				const event = new f.win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0 });
				Object.defineProperties(event, { pointerType: { value: "mouse" }, pointerId: { value: 1 } });
				row.dispatchEvent(event);
				if (type !== "pointerup") assert.equal(event.defaultPrevented, true);
			}
			await f.click(row);
			await f.click(row);
			assert.equal(f.input.value, kind === "tag" ? "prefix #beta " : "prefix [[Beta]]");
			assert.equal(undoDepth(f.input.composer.view.state), 1);
			assert.equal(f.win.document.activeElement, f.input);
			assert.equal(f.win.document.querySelector(".knomo-native-suggest"), null);
		} finally { f.close(); }
	});

	if (mobile) test(`${context}: taps commit once; swipes, scrolls, cancellation and stale gestures never commit`, async () => {
		const f = await fixture(kind);
		try {
			for (const invalid of ["swipe", "scroll", "cancel", "multitouch", "selection", "composition", "readonly", "reset"]) {
				const { list, rows } = await f.open();
				const row = rows[0];
				f.pointer(row, "pointerdown");
				if (invalid === "swipe") f.pointer(row, "pointermove", { x: 50 });
				if (invalid === "scroll") { list.scrollTop = 24; list.dispatchEvent(new f.win.Event("scroll")); }
				if (invalid === "cancel") f.pointer(row, "pointercancel");
				if (invalid === "multitouch") f.pointer(row, "pointerdown", { id: 2 });
				if (invalid === "selection") f.input.setSelectionRange(0, 0);
				if (invalid === "composition") f.input.dispatchEvent(new f.win.CompositionEvent("compositionstart", { bubbles: true }));
				if (invalid === "readonly") f.input.composer.setSaving(true);
				if (invalid === "reset") f.input.composer.reset("new draft");
				f.pointer(row, "pointerup");
				await f.click(row);
				assert.equal(f.input.value, invalid === "reset" ? "new draft" : f.initial, invalid);
				assert.equal(undoDepth(f.input.composer.view.state), 0, invalid);
				if (invalid === "composition") {
					f.input.dispatchEvent(new f.win.CompositionEvent("compositionend", { bubbles: true }));
					await new Promise(resolve => f.win.setTimeout(resolve, 70));
				}
			}
			const { rows } = await f.open();
			const target = rows[0].firstElementChild ?? rows[0];
			f.pointer(target, "pointerdown");
			f.pointer(target, "pointerup");
			await f.click(target);
			await f.click(f.input);
			assert.equal(f.input.value, kind === "tag" ? "prefix #alpha " : "prefix [[Alpha]]");
			assert.equal(undoDepth(f.input.composer.view.state), 1);
			assert.equal(f.win.document.querySelector(".knomo-native-suggest"), null);
			assert.equal(f.win.document.activeElement, f.input);
		} finally { f.close(); }
	});
}

for (const method of ["mouse", "touch"] as const) test(`link: ${method} rejects reordered, removed, or moved targets and confirms refreshed same-path objects`, async () => {
	const f = await fixture("link", method === "touch");
	const make = (path: string) => {
		const basename = path.split("/").pop()!.replace(/\.md$/i, "");
		return { basename, path, extension: "md" } as TFile;
	};
	try {
		for (const change of ["reordered", "removed", "same-query-occurrence", "same-path-refreshed"] as const) {
			const alpha = make("Notes/Alpha.md");
			const beta = make("Notes/Beta.md");
			const gamma = make("Notes/Gamma.md");
			f.setFiles([alpha, beta, gamma]);
			f.emitVaultEvent("create");
			const value = "[[a]] [[a]]";
			f.input.composer.reset(value);
			f.input.setSelectionRange(3, 3);
			f.input.composer.view.focus();
			(f.suggest as KnomoWikiLinkSuggest).openForCurrentRange();
			await f.waitForSuggestionLayout();
			const rows = Array.from(f.win.document.querySelectorAll<HTMLElement>(".knomo-link-suggest-popover .suggestion-item"));
			const betaRow = rows.find(row => row.getAttribute("data-action") === "Notes/Beta.md")!;
			assert.ok(betaRow);
			const pointer = method === "mouse" ? mousePointer : f.pointer;
			pointer(betaRow, "pointerdown");
			if (change === "reordered") {
				f.setFiles([beta, gamma]);
				f.emitVaultEvent("delete");
			} else if (change === "removed") {
				f.setFiles([alpha, gamma]);
				f.emitVaultEvent("delete");
			} else if (change === "same-query-occurrence") {
				f.input.setSelectionRange(9, 9);
				(f.suggest as KnomoWikiLinkSuggest).refreshForCursor();
			} else if (change === "same-path-refreshed") {
				f.setFiles([alpha, make("Notes/Beta.md"), gamma]);
				f.emitVaultEvent("create");
			}
			const release = Array.from(f.win.document.querySelectorAll<HTMLElement>(".knomo-link-suggest-popover .suggestion-item"))[1] ?? betaRow;
			pointer(release, "pointerup");
			if (method === "mouse") release.dispatchEvent(new f.win.MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
			assert.equal(f.input.value, change === "same-path-refreshed" ? "[[Beta]] [[a]]" : value, change);
		}
	} finally { f.close(); }
});

for (const mobile of [false, true]) for (const kind of ["tag", "link"] as const) {
	const context = `${mobile ? "mobile" : "desktop"}/${kind}`;
	test(`${context}: flushes pending positioning before Enter/Tab, blocks confirmation when hidden, and confirms once after recovery`, async () => {
		const f = await fixture(kind, mobile);
		const positioningClass = kind === "tag" ? "knomo-tag-suggest-positioning" : "knomo-link-suggest-positioning";
		const popupSelector = kind === "tag" ? ".knomo-tag-suggest-popover" : ".knomo-link-suggest-popover";
		const normalCoords = f.input.composer.coordsAtPos.bind(f.input.composer);
		const normalHeight = f.win.innerHeight;
		const openFresh = () => {
			f.input.composer.setSaving(false);
			f.input.composer.reset(f.initial);
			const cursor = kind === "tag" ? f.initial.length : f.initial.length - 2;
			f.input.setSelectionRange(cursor, cursor);
			f.input.composer.view.focus();
			if (kind === "tag") (f.suggest as KnomoTagSuggest).open();
			else (f.suggest as KnomoWikiLinkSuggest).openForCurrentRange();
			return f.win.document.querySelector<HTMLElement>(popupSelector)!;
		};
		const expectedEnter = kind === "tag" ? "prefix #alpha " : "prefix [[Alpha]]";
		const expectedTab = kind === "tag" ? "prefix #alpha" : "prefix [[Alpha]]";
		try {
			// 1. 定位帧尚未执行时快速按 Enter / Tab：同步定位有效则立即确认一次
			for (const confirmKey of ["Enter", "Tab"] as const) {
				const popup = openFresh();
				assert.equal(popup.classList.contains(positioningClass), true);
				assert.equal(f.input.getAttribute("aria-expanded") === "true", false);
				assert.equal(f.suggest.handleKeydown(new f.win.KeyboardEvent("keydown", { key: confirmKey, cancelable: true })), true, confirmKey);
				assert.equal(f.input.value, confirmKey === "Tab" ? expectedTab : expectedEnter, confirmKey);
				assert.equal(undoDepth(f.input.composer.view.state), 1, confirmKey);
				f.suggest.close();
			}

			// 2. 首次定位坐标丢失：Enter / Tab 不被消费，也不插入隐藏项；恢复后首次确认只插入一次
			f.input.composer.coordsAtPos = () => null;
			const hiddenPopup = openFresh();
			for (const confirmKey of ["Enter", "Tab"] as const) {
				const event = new f.win.KeyboardEvent("keydown", { key: confirmKey, cancelable: true });
				assert.equal(f.suggest.handleKeydown(event), false, confirmKey);
				assert.equal(event.defaultPrevented, false, confirmKey);
				assert.equal(f.input.value, f.initial, confirmKey);
			}
			assert.equal(hiddenPopup.classList.contains(positioningClass), true);
			assert.equal(f.input.getAttribute("aria-expanded") === "true", false);
			assert.equal(f.input.getAttribute("aria-activedescendant"), null);

			f.input.composer.coordsAtPos = normalCoords;
			f.win.dispatchEvent(new f.win.Event("resize"));
			await f.waitForSuggestionLayout();
			assert.equal(hiddenPopup.classList.contains(positioningClass), false);
			assert.equal(f.input.getAttribute("aria-expanded"), "true");
			assert.equal(f.suggest.handleKeydown(new f.win.KeyboardEvent("keydown", { key: "Enter", cancelable: true })), true);
			assert.equal(f.input.value, expectedEnter);
			assert.equal(undoDepth(f.input.composer.view.state), 1);

			// 3. 已显示后空间不足（容不下一行）隐藏，保留 Escape 关闭；空间恢复后正常确认
			const { popup, list } = await f.open();
			assert.equal(popup.classList.contains(positioningClass), false);
			if (mobile) {
				f.input.composer.coordsAtPos = () => new f.win.DOMRect(20, 48, 0, 20);
			} else {
				Object.defineProperty(f.win, "innerHeight", { configurable: true, value: 20 });
				Object.defineProperty(list, "clientHeight", { configurable: true, value: 10 });
			}
			f.win.dispatchEvent(new f.win.Event("resize"));
			await f.waitForSuggestionLayout();
			assert.equal(popup.classList.contains(positioningClass), true);
			for (const confirmKey of ["Enter", "Tab"] as const) {
				const event = new f.win.KeyboardEvent("keydown", { key: confirmKey, cancelable: true });
				assert.equal(f.suggest.handleKeydown(event), false, confirmKey);
				assert.equal(event.defaultPrevented, false, confirmKey);
			}
			assert.equal(f.input.value, f.initial);
			// 隐藏状态下 Escape 仍可关闭会话
			const esc = new f.win.KeyboardEvent("keydown", { key: "Escape", cancelable: true });
			assert.equal(f.suggest.handleKeydown(esc), true);
			assert.equal(esc.defaultPrevented, true);
			assert.equal(f.win.document.querySelector(popupSelector), null);

			// 恢复空间后再次打开并确认
			f.input.composer.coordsAtPos = normalCoords;
			Object.defineProperty(f.win, "innerHeight", { configurable: true, value: normalHeight });
			await f.open();
			assert.equal(f.suggest.handleKeydown(new f.win.KeyboardEvent("keydown", { key: "Enter", cancelable: true })), true);
			assert.equal(f.input.value, expectedEnter);
		} finally {
			Object.defineProperty(f.win, "innerHeight", { configurable: true, value: normalHeight });
			f.close();
		}
	});
}

test("aria: only the visible suggest owns ARIA across ArrowLeft/Right, # <-> [[ switches, session changes, async refreshes, and dual views", async () => {
	const f = await fixture("tag", false);
	const view = f.view as unknown as {
		tagSuggest: KnomoTagSuggest;
		wikiLinkSuggest: KnomoWikiLinkSuggest;
		app: { vault: unknown; metadataCache: unknown };
	};
	const assertLinkedTo = (input: HTMLElement, popoverSelector: string, doc: Document) => {
		const popover = doc.querySelector<HTMLElement>(popoverSelector);
		assert.ok(popover && popover.isConnected, `expected visible ${popoverSelector}`);
		const controls = input.getAttribute("aria-controls");
		assert.equal(controls, popover.id);
		assert.equal(doc.getElementById(controls!), popover);
		assert.equal(input.getAttribute("aria-expanded"), "true");
		const activeId = input.getAttribute("aria-activedescendant");
		assert.ok(activeId);
		const activeEl = doc.getElementById(activeId);
		assert.ok(activeEl && activeEl.isConnected && popover.contains(activeEl));
		assert.equal(activeEl.getAttribute("aria-selected"), "true");
	};
	const assertCleared = (input: HTMLElement) => {
		assert.equal(input.getAttribute("aria-controls"), null);
		assert.equal(input.getAttribute("aria-expanded"), "false");
		assert.equal(input.getAttribute("aria-activedescendant"), null);
	};
	let resolveReady!: () => void;
	const watchListeners = new Set<() => void>();
	let tagStatus = "building";
	let tagSuggestions = ["alpha", "beta"];
	Object.assign(view.tagSuggest, {
		vaultTagIndex: {
			getSnapshot: () => ({ status: tagStatus, revision: 1, suggestions: tagSuggestions }),
			watchSuggestions: (listener: () => void) => {
				watchListeners.add(listener);
				return () => watchListeners.delete(listener);
			},
			ensureReady: () => new Promise<void>(resolve => { resolveReady = resolve; }),
		},
	});
	try {
		// 1. 标签内按左右键：wikiLinkSuggest.refreshForCursor() 触发 close()，不得清除仍打开的标签读屏状态
		f.input.composer.reset("#alpha");
		f.input.setSelectionRange(6, 6);
		f.input.composer.view.focus();
		view.tagSuggest.open();
		await f.waitForSuggestionLayout();
		assertLinkedTo(f.input, ".knomo-tag-suggest-popover", f.win.document);
		f.key("ArrowLeft");
		f.key("ArrowRight");
		await f.waitForSuggestionLayout();
		assertLinkedTo(f.input, ".knomo-tag-suggest-popover", f.win.document);

		// 2. # -> [[ -> # 及反向 [[ -> # -> [[ 切换
		f.input.composer.apply({ value: "[[Al]]", anchor: 4, head: 4 });
		await f.waitForSuggestionLayout();
		assert.equal(f.win.document.querySelector(".knomo-tag-suggest-popover"), null);
		assertLinkedTo(f.input, ".knomo-link-suggest-popover", f.win.document);

		f.input.composer.apply({ value: "#al", anchor: 3, head: 3 });
		await f.waitForSuggestionLayout();
		assert.equal(f.win.document.querySelector(".knomo-link-suggest-popover"), null);
		assertLinkedTo(f.input, ".knomo-tag-suggest-popover", f.win.document);

		// 3. 切换编辑会话并触发迟到的标签索引异步回调：不得覆盖当前可见的双链读屏关联
		const staleWatchers = [...watchListeners];
		const staleResolve = resolveReady;
		f.input.composer.reset("[[Al]]");
		f.input.setSelectionRange(4, 4);
		f.input.composer.view.focus();
		view.wikiLinkSuggest.openForCurrentRange();
		await f.waitForSuggestionLayout();
		assertLinkedTo(f.input, ".knomo-link-suggest-popover", f.win.document);
		tagStatus = "ready";
		tagSuggestions = ["alpha", "gamma"];
		staleResolve();
		for (const listener of staleWatchers) listener();
		await Promise.resolve();
		await f.waitForSuggestionLayout();
		assert.equal(f.win.document.querySelector(".knomo-tag-suggest-popover"), null);
		assertLinkedTo(f.input, ".knomo-link-suggest-popover", f.win.document);

		// 4. 双视图并存：两个独立输入框各自维护自己的可见列表与读屏状态，互不干扰
		const { ComposerEditor } = await import("../src/ui/ComposerEditor");
		const { KnomoTagSuggest: TagSuggestCtor } = await import("../src/ui/KnomoTagSuggest");
		const { KnomoWikiLinkSuggest: WikiSuggestCtor } = await import("../src/ui/KnomoWikiLinkSuggest");
		const secondHost = f.win.document.body.createDiv({ cls: "knomo-plugin is-layout-desktop-wide" });
		const secondEditor = new ComposerEditor(secondHost, "#al", "second-view-composer-label", "Write");
		mockDesktopSuggestionLayout(secondEditor.input);
		const secondTag = new TagSuggestCtor({} as never, secondEditor.input, () => {}, {
			watchSuggestions: () => () => {},
			getSnapshot: () => ({ status: "ready", revision: 1, suggestions: ["alpha", "beta"] }),
		} as never);
		const secondWiki = new WikiSuggestCtor(view.app as never, secondEditor.input, {
			listboxId: "second-view-wiki-link-suggestions",
			getSourcePath: () => "Daily/2026-10-21.md",
			onInputChanged: () => {},
			closeTagSuggest: () => secondTag.close(),
			registerVaultEvent: () => {},
		});
		const unregisterSecondTag = secondTag.registerLifecycle();
		try {
			secondEditor.view.focus();
			secondTag.open();
			await f.waitForSuggestionLayout();
			assertLinkedTo(f.input, ".knomo-link-suggest-popover", f.win.document);
			assertLinkedTo(secondEditor.input, "#second-view-composer-label-tag-suggestions", f.win.document);
			assert.notEqual(f.input.getAttribute("aria-controls"), secondEditor.input.getAttribute("aria-controls"));

			// 关闭第一视图的双链列表，第二视图的标签列表和读屏关联保持不变
			view.wikiLinkSuggest.close();
			assertCleared(f.input);
			assertLinkedTo(secondEditor.input, "#second-view-composer-label-tag-suggestions", f.win.document);

			// 关闭第二视图的标签列表后，关联清空且不指向已卸载节点
			secondTag.close();
			assertCleared(secondEditor.input);
		} finally {
			unregisterSecondTag();
			secondWiki.destroy();
			secondEditor.destroy();
			secondHost.remove();
		}
	} finally { f.close(); }
});

for (const mobile of [false, true]) {
	const context = `${mobile ? "mobile" : "desktop"}/link`;
	test(`${context}: refresh retains keyboard selection and blocks unconfirmed fallback when target disappears`, async () => {
		const f = await fixture("link", mobile);
		const make = (basename: string) => ({ basename, path: `Notes/${basename}.md`, extension: "md" }) as TFile;
		const openQuery = async (files: TFile[], waitLayout = true) => {
			f.setFiles(files);
			f.emitVaultEvent("create");
			f.input.composer.reset("[[a]]");
			f.input.setSelectionRange(3, 3);
			f.input.composer.view.focus();
			(f.suggest as KnomoWikiLinkSuggest).openForCurrentRange();
			if (waitLayout) await f.waitForSuggestionLayout();
		};
		try {
			// 1. 首次打开在待定位帧前快速按 Enter 仍正常确认第一项。
			const alpha = make("Alpha"), beta = make("Beta"), gamma = make("Gamma");
			await openQuery([alpha, beta, gamma], false);
			assert.equal(f.key("Enter"), true);
			assert.equal(f.input.value, "[[Alpha]]");

			// 2. 选中 Beta 后 Gamma 被删除导致列表重建：待定位帧完成前按 Enter 仍确认 Beta，不会误插 Alpha。
			await openQuery([alpha, beta, gamma]);
			assert.equal(f.key("ArrowDown"), true);
			assert.equal((f.suggest as KnomoWikiLinkSuggest).getSelectedIndex(), 1);
			f.setFiles([alpha, beta]);
			f.emitVaultEvent("delete");
			assert.equal(f.key("Enter"), true);
			assert.equal(f.input.value, "[[Beta]]");

			// 3. 选中 Beta 后 Alpha 被删除导致 Beta 移到首项：仍确认 Beta。
			await openQuery([alpha, beta, gamma]);
			assert.equal(f.key("ArrowDown"), true);
			f.setFiles([beta, gamma]);
			f.emitVaultEvent("delete");
			assert.equal(f.key("Enter"), true);
			assert.equal(f.input.value, "[[Beta]]");

			// 4. 选中 Beta 后 Beta 消失：列表保留打开但无高亮项，待定位帧前及定位后直接按 Enter/Tab 均阻止插入 Alpha；
			//    重新键盘导航后可确认新选中项。
			await openQuery([alpha, beta, gamma]);
			assert.equal(f.key("ArrowDown"), true);
			f.setFiles([alpha, gamma]);
			f.emitVaultEvent("delete");
			assert.equal((f.suggest as KnomoWikiLinkSuggest).getSelectedIndex(), -1);
			for (const confirmKey of ["Enter", "Tab"] as const) {
				assert.equal(f.key(confirmKey), true, confirmKey);
				assert.equal(f.input.value, "[[a]]", confirmKey);
			}
			await f.waitForSuggestionLayout();
			assert.equal(f.win.document.querySelectorAll('.knomo-link-suggest-popover [aria-selected="true"]').length, 0);
			assert.equal(f.input.getAttribute("aria-expanded"), "true");
			assert.equal(f.input.getAttribute("aria-activedescendant"), null);
			assert.equal(f.key("Enter"), true);
			assert.equal(f.input.value, "[[a]]");
			assert.equal(f.key("ArrowDown"), true);
			assert.equal((f.suggest as KnomoWikiLinkSuggest).getSelectedIndex(), 0);
			assert.ok(f.input.getAttribute("aria-activedescendant"));
			assert.equal(f.key("Enter"), true);
			assert.equal(f.input.value, "[[Alpha]]");

			// 5. 原目标消失后按 ArrowUp 选中末项，或鼠标点击可见项均可正常确认。
			await openQuery([alpha, beta, gamma]);
			assert.equal(f.key("ArrowDown"), true);
			f.setFiles([alpha, gamma]);
			f.emitVaultEvent("delete");
			await f.waitForSuggestionLayout();
			assert.equal(f.key("ArrowUp"), true);
			assert.equal((f.suggest as KnomoWikiLinkSuggest).getSelectedIndex(), 1);
			assert.equal(f.key("Enter"), true);
			assert.equal(f.input.value, "[[Gamma]]");
		} finally { f.close(); }
	});
}

for (const mobile of [false, true]) for (const kind of ["tag", "link"] as const) {
	const context = `${mobile ? "mobile" : "desktop"}/${kind}`;
	test(`${context}: blocks Enter and Tab when selected row is manually scrolled out of view and preserves scroll`, async () => {
		const f = await fixture(kind, mobile);
		try {
			const { list } = await f.open();
			assert.equal(f.key("End"), true);
			assert.ok(list.scrollTop > 0);
			// 手动向上滚动使末项完全离开可见区域。
			list.scrollTop = 0;
			list.dispatchEvent(new f.win.Event("scroll"));
			for (const confirmKey of ["Enter", "Tab"] as const) {
				assert.equal(f.key(confirmKey), true, confirmKey);
				assert.equal(f.input.value, f.initial, confirmKey);
				assert.equal(list.scrollTop, 0, confirmKey);
				assert.ok(f.win.document.querySelector(".knomo-native-suggest"), confirmKey);
			}
			// 重新键盘导航把选中项滚回视野后可正常确认。
			assert.equal(f.key("End"), true);
			assert.ok(list.scrollTop > 0);
			assert.equal(f.key("Enter"), true);
			assert.equal(f.input.value, kind === "tag" ? "prefix #theta " : "prefix [[Theta]]");
		} finally { f.close(); }
	});
}
