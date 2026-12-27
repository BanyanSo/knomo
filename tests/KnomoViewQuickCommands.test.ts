import assert from "node:assert/strict";
import test from "node:test";
import { EditorSelection } from "@codemirror/state";
import type { KnomoQuickCommand } from "../src/ui/KnomoQuickCommands";
import type { CatalogFeatureFilter } from "../src/types/catalogView";
import { KnomoPopupState } from "../src/ui/KnomoPopupState";
import { KnomoViewStateController } from "../src/ui/KnomoViewStateController";
import { ensureObsidianStub } from "./helpers/obsidianStub";

async function harness() {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");
	const events: string[] = [];
	const editorState = { selection: EditorSelection.single(2, 5), history: ["before", "draft"] };
	const input = {
		get value() { return "unfinished draft"; },
		set value(_text: string) { assert.fail("命令不得重设编辑器值"); },
		composer: { composing: false, capture: () => ({ valid: () => true, sameSession: () => true }), view: { state: editorState, focus: () => { events.push("focus"); } } },
	};
	const state = new KnomoViewStateController();
	const view = Object.assign(Object.create(KnomoView.prototype), {
		trashViewClosed: false, executingQuickCommand: false, isSaving: false, composerIsComposing: false,
		composerOpen: false, currentLayout: "desktop-wide", inputEl: input,
		editingMemo: null, quoteReferenceText: null, quoteMarkdownText: null,
		draftContent: "unfinished draft", suspendedCreate: { content: "suspended" },
		viewStateController: state,
		mobileSearchController: {
			isOpen: false,
			dismissForNavigation: () => { view.mobileSearchController.isOpen = false; events.push("dismiss-search"); },
		},
		popupState: new KnomoPopupState(() => { throw new Error("该测试不应注册弹层事件"); }),
		settingsService: { getSettings: () => ({ timeBuoyEnabled: true }) },
		randomReunionController: { cancelPending: () => {} },
		shuffleDayController: { cancelPending: () => {} },
		mobileComposerController: {
			clearFocus: () => { events.push("clear-focus"); },
			prepareDesktopOpen: () => {},
			focusInputSoon: () => { input.composer.view.focus(); },
			resetInactiveState: () => {},
			queueViewportUpdate: () => {},
			open: () => { view.composerOpen = true; input.composer.view.focus(); },
			closeKeepingDraft: () => { view.composerOpen = false; },
		},
		pauseMobileBackgroundWork: () => {}, resizeInput: () => {},
		syncRootState: () => {}, syncComposerMode: () => {}, updateSendButtonState: () => {}, updateCancelEditButtonState: () => {},
		closeTimeBuoyPicker: () => {}, tagSuggest: null, wikiLinkSuggest: null,
		closeMobileSearchPage: () => { view.mobileSearchController.isOpen = false; events.push("close-search"); },
		clearSearchDebounce: () => {}, getCardFlowViewStateKey: () => "old", getCardFlowChangeIntent: () => "view-scope-change",
		renderFilteredListState: () => {}, refreshCatalogActiveQuery: () => { events.push("query"); },
		renderScopeState: () => {}, syncSearchInputs: () => {},
		onQuickCommandInteraction: () => { events.push("cancel-command"); },
	}) as ViewHarness;
	return { view, state, input, editorState, events };
}

interface ViewHarness {
	isBusyForCommand(): boolean;
	executeQuickCommand(command: KnomoQuickCommand): void;
	executeNavigatorCommand(command: { type: "nav"; nav: string } | { type: "tag"; tag: string; tagKey: string }): void;
	getNavigatorSelectionState(): { activeNav: string; activeTagKey: string | null };
	resetToAllNotes(): void;
	applySidebarTagFilter(tag: string, tagKey: string): void;
	buildCatalogActiveQuery(all: boolean): CatalogFeatureFilter;
	setSidebarNav(nav: string): void;
	setTitleMode(mode: string): void;
	returnFromRecordStats(): void;
	onOpen(): Promise<void>;
	waitForQuickCommands(): Promise<boolean>;
	initializeView(): Promise<void>;
	settleQuickCommandReady(value: boolean): void;
	quickCommandReady: Promise<boolean>;
	trashViewClosed: boolean;
	composerOpen: boolean;
	isSaving: boolean;
	composerIsComposing: boolean;
	currentLayout: string;
	editingMemo: { observationHandle: object } | null;
	quoteReferenceText: string | null;
	quoteMarkdownText: string | null;
	suspendedCreate: object;
	mobileSearchController: { isOpen: boolean };
	settingsService: { getSettings(): { timeBuoyEnabled: boolean } };
}

test("新建命令在桌面与移动端打开同一草稿，重复执行不改选区与历史", async () => {
	for (const layout of ["desktop-wide", "mobile"]) {
		const h = await harness();
		h.view.currentLayout = layout;
		const suspended = h.view.suspendedCreate;
		h.view.executeQuickCommand("new-memo");
		h.view.executeQuickCommand("new-memo");
		assert.equal(h.view.composerOpen, true);
		assert.equal(h.input.value, "unfinished draft");
		assert.equal(h.input.composer.view.state, h.editorState);
		assert.deepEqual([h.editorState.selection.main.anchor, h.editorState.selection.main.head], [2, 5]);
		assert.deepEqual(h.editorState.history, ["before", "draft"]);
		assert.equal(h.view.suspendedCreate, suspended);
		assert.deepEqual(h.events, ["focus", "focus"]);
	}
});

test("新建命令保留编辑 observation 与引用上下文，且关闭移动搜索覆盖层", async () => {
	const h = await harness();
	const editingMemo = { observationHandle: { revision: "original" } };
	h.view.editingMemo = editingMemo;
	h.view.quoteReferenceText = "reference";
	h.view.quoteMarkdownText = "[[source]]";
	h.view.mobileSearchController.isOpen = true;
	h.view.executeQuickCommand("new-memo");
	assert.equal(h.view.editingMemo, editingMemo);
	assert.equal(h.view.quoteReferenceText, "reference");
	assert.equal(h.view.quoteMarkdownText, "[[source]]");
	assert.deepEqual(h.events, ["close-search", "focus"]);
});

test("从记录统计新建先通过现有返回入口恢复可见输入区，不重建会话", async () => {
	const h = await harness();
	h.state.setSidebarNav("record-stats");
	h.view.returnFromRecordStats = () => { h.state.returnFromRecordStats(); h.events.push("return-from-stats"); };
	h.view.executeQuickCommand("new-memo");
	assert.equal(h.state.activeNav, "all");
	assert.equal(h.view.composerOpen, true);
	assert.equal(h.input.composer.view.state, h.editorState);
	assert.deepEqual(h.events, ["return-from-stats", "focus"]);
});

test("保存或输入法组合期间所有全局快捷命令均不抢焦点、不切页且报告忙态", async () => {
	for (const mode of ["saving", "view-composing", "editor-composing"]) {
		const h = await harness();
		h.view.composerOpen = true;
		h.view.mobileSearchController.isOpen = true;
		h.view.setSidebarNav = (nav) => { h.events.push(`nav:${nav}`); };
		h.view.setTitleMode = (titleMode) => { h.events.push(`mode:${titleMode}`); };
		h.view.isSaving = mode === "saving";
		h.view.composerIsComposing = mode === "view-composing";
		h.input.composer.composing = mode === "editor-composing";
		assert.equal(h.view.isBusyForCommand(), true, mode);
		for (const command of ["new-memo", "favorites", "things", "on-this-day", "record-stats"] as const) {
			h.view.executeQuickCommand(command);
		}
		assert.deepEqual(h.events, [], mode);
		assert.equal(h.view.composerOpen, true, mode);
		assert.equal(h.input.value, "unfinished draft");
	}
});

test("导航命令调用共享入口且收起输入时保留会话", async () => {
	for (const [command, expected] of [
		["random-revisit", "random"], ["shuffle-day", "shuffleDay"], ["time-buoy", "time-buoy"],
		["record-stats", "record-stats"], ["on-this-day", "anniversary"],
		["favorites", "favorites"], ["things", "things"],
	] as const) {
		const h = await harness();
		const editing = { observationHandle: {} };
		h.view.editingMemo = editing;
		h.view.composerOpen = true;
		h.view.setSidebarNav = (nav) => { h.events.push(nav); };
		h.view.setTitleMode = (mode) => { h.events.push(mode); };
		h.view.executeQuickCommand(command);
		assert.equal(h.view.composerOpen, false);
		assert.equal(h.view.editingMemo, editing);
		assert.equal(h.input.composer.view.state, h.editorState);
		assert.deepEqual(h.events, ["clear-focus", expected]);
	}
});

test("那年今日实际共享筛选入口清除组合条件，重复执行不变成 toggle", async () => {
	const h = await harness();
	Object.assign(h.state, {
		activeNav: "things", searchQuery: "release", searchDateFilter: "last-30", activeTag: "tag", activeTagKey: "tag",
		recordStatsSearchFilter: { type: "day", date: "2026-09-20" },
	});
	h.view.executeQuickCommand("on-this-day");
	h.view.executeQuickCommand("on-this-day");
	assert.equal(h.state.activeNav, "all");
	assert.equal(h.state.scopeFilter, "anniversary");
	assert.equal(h.state.searchQuery, "");
	assert.equal(h.state.searchDateFilter, null);
	assert.equal(h.state.activeTagKey, null);
	assert.equal(h.state.recordStatsSearchFilter, null);
	const date = new Date();
	const monthDay = `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
	assert.deepEqual(h.view.buildCatalogActiveQuery(false), { monthDay, excludeDate: `${date.getFullYear()}-${monthDay}` });
	assert.equal(h.events.includes("cancel-command"), false);
});

test("时光浮标开关和已关闭视图在入口内部再次校验", async () => {
	const h = await harness();
	h.view.setSidebarNav = () => assert.fail("不应导航");
	h.view.settingsService.getSettings = () => ({ timeBuoyEnabled: false });
	h.view.executeQuickCommand("time-buoy");
	h.view.trashViewClosed = true;
	h.view.executeQuickCommand("new-memo");
	assert.deepEqual(h.events, []);
});

test("视图就绪只在初始化成功后报告，失败与关闭不会报告可操作", async () => {
	for (const mode of ["ready", "failed", "closed"]) {
		const h = await harness();
		const cleanup: Array<() => void> = [];
		let recoveries = 0;
		Object.assign(h.view, {
			app: { loadLocalStorage: () => null, saveLocalStorage: () => undefined },
			containerEl: { doc: new EventTarget(), win: Object.assign(new EventTarget(), { setTimeout, clearTimeout }) },
			register: (callback: () => void) => cleanup.push(callback),
			recoverMobileViewFocus: () => { recoveries++; },
			registerDomEvent: () => undefined,
		});
		h.view.quickCommandReady = new Promise((resolve) => { h.view.settleQuickCommandReady = resolve; });
		h.view.initializeView = async () => {
			if (mode === "failed") throw new Error("initialization failed");
			if (mode === "closed") h.view.trashViewClosed = true;
		};
		if (mode === "failed") await assert.rejects(h.view.onOpen(), /initialization failed/);
		else await h.view.onOpen();
		assert.equal(await h.view.waitForQuickCommands(), mode === "ready");
		assert.equal(recoveries, mode === "ready" ? 1 : 0, "初始化完成补交接，失败或关闭不抢焦点");
		h.view.trashViewClosed = true;
		for (const callback of cleanup) callback();
	}
});

test("那年今日在闰日使用本地 02-29，不添加过去年份条件", async (context) => {
	const h = await harness();
	context.mock.timers.enable({ apis: ["Date"], now: new Date(2024, 1, 29, 12).getTime() });
	h.view.executeQuickCommand("on-this-day");
	assert.deepEqual(h.view.buildCatalogActiveQuery(false), { monthDay: "02-29", excludeDate: "2024-02-29" });
});

test("new memo reopens a closing mobile controller and ignores inactive views", async () => {
	const { view, events } = await harness();
	view.currentLayout = "mobile";
	view.composerOpen = true;
	let active = false;
	Object.assign(view, {
		app: { workspace: { getActiveViewOfType: () => active ? view : null } },
		mobileComposerController: { getPhase: () => "closing", open: () => events.push("reopen") },
	});
	view.executeQuickCommand("new-memo");
	assert.deepEqual(events, []);
	active = true;
	view.executeQuickCommand("new-memo");
	assert.deepEqual(events, ["reopen"]);
});

test("左栏导航切页保护编辑句柄、引用上下文与选区，输入法组合或保存中不中断会话", async () => {
	const h = await harness();
	const editing = { observationHandle: { revision: "rev-1" } };
	h.view.editingMemo = editing;
	h.view.quoteReferenceText = "ref";
	h.view.quoteMarkdownText = "[[daily#^id]]";
	h.view.composerOpen = true;
	h.view.mobileSearchController.isOpen = true;
	h.view.setSidebarNav = (nav) => { h.events.push(`nav:${nav}`); };
	h.view.resetToAllNotes = () => { h.events.push("reset-all"); };
	h.view.applySidebarTagFilter = (tag, tagKey) => { h.events.push(`tag:${tag}:${tagKey}`); };

	for (const mode of ["saving", "view-composing", "editor-composing"] as const) {
		h.view.isSaving = mode === "saving";
		h.view.composerIsComposing = mode === "view-composing";
		h.input.composer.composing = mode === "editor-composing";
		h.view.executeNavigatorCommand({ type: "nav", nav: "favorites" });
		assert.deepEqual(h.events, [], mode);
		assert.equal(h.view.composerOpen, true, mode);
	}
	h.view.isSaving = false;
	h.view.composerIsComposing = false;
	h.input.composer.composing = false;

	h.view.executeNavigatorCommand({ type: "nav", nav: "all" });
	assert.equal(h.view.composerOpen, false);
	assert.equal(h.view.editingMemo, editing);
	assert.equal(h.view.quoteReferenceText, "ref");
	assert.equal(h.view.quoteMarkdownText, "[[daily#^id]]");
	assert.deepEqual([h.editorState.selection.main.anchor, h.editorState.selection.main.head], [2, 5]);
	assert.deepEqual(h.events, ["dismiss-search", "clear-focus", "reset-all"]);

	h.events.length = 0;
	h.view.executeNavigatorCommand({ type: "tag", tag: "Project/Sub", tagKey: "project/sub" });
	assert.deepEqual(h.events, ["clear-focus", "tag:Project/Sub:project/sub"]);

	h.events.length = 0;
	h.view.settingsService.getSettings = () => ({ timeBuoyEnabled: false });
	h.view.executeNavigatorCommand({ type: "nav", nav: "time-buoy" });
	assert.deepEqual(h.events, []);
});

test("search-memos 命令在移动端与桌面端主动打开并聚焦搜索，且保留草稿与编辑上下文", async () => {
	// 移动端：收起输入保留编辑与引用，关闭引用详情，以 focusInput: true 打开移动搜索
	const mobile = await harness();
	const editing = { observationHandle: { revision: "rev-search" } };
	let mobileOpenOptions: Record<string, unknown> | null = null;
	let relationsClosed = 0;
	mobile.view.currentLayout = "mobile";
	mobile.view.composerOpen = true;
	mobile.view.editingMemo = editing;
	mobile.view.quoteReferenceText = "ref";
	Object.assign(mobile.view, {
		relationsPage: { isOpen: true, close: () => { relationsClosed += 1; } },
		openMobileSearchPage: (options: Record<string, unknown>) => {
			mobileOpenOptions = options;
			mobile.events.push("open-mobile-search");
		},
	});
	mobile.view.executeQuickCommand("search-memos");
	assert.equal(relationsClosed, 1);
	assert.equal(mobile.view.composerOpen, false);
	assert.equal(mobile.view.editingMemo, editing);
	assert.equal(mobile.view.quoteReferenceText, "ref");
	assert.deepEqual(mobileOpenOptions, { focusInput: true });
	assert.deepEqual(mobile.events, ["clear-focus", "open-mobile-search"]);

	// 桌面端（宽屏与窄屏）：若在记录统计先返回列表，再打开并聚焦可见搜索输入框
	for (const layout of ["desktop-wide", "desktop-narrow"] as const) {
		const desktop = await harness();
		desktop.view.currentLayout = layout;
		desktop.state.setSidebarNav("record-stats");
		let focusedInput = "";
		const makeInput = (name: string) => ({
			isConnected: true,
			focus: () => { focusedInput = name; },
		});
		Object.assign(desktop.view, {
			desktopSearchInputEl: makeInput("desktop-wide"),
			compactInlineSearchInputEl: makeInput("desktop-narrow"),
			compactSearchInputEl: null,
			returnFromRecordStats: () => {
				desktop.state.returnFromRecordStats();
				desktop.events.push("return-from-stats");
			},
			syncCardMenuState: () => {},
		});
		desktop.view.executeQuickCommand("search-memos");
		assert.equal(desktop.state.activeNav, "all", layout);
		assert.equal(desktop.state.desktopSearchOpen, true, layout);
		assert.equal(focusedInput, layout, layout);
		assert.deepEqual(desktop.events, ["clear-focus", "return-from-stats"]);
	}

	// 保存中或输入法组合时不中断当前会话
	const busy = await harness();
	busy.view.currentLayout = "mobile";
	busy.view.composerOpen = true;
	busy.view.isSaving = true;
	Object.assign(busy.view, {
		openMobileSearchPage: () => { busy.events.push("unexpected-search"); },
	});
	busy.view.executeQuickCommand("search-memos");
	assert.deepEqual(busy.events, []);
	assert.equal(busy.view.composerOpen, true);

	// 勾事记/拾星集已打开移动搜索时再次执行 search-memos，不得覆写尚未提交的搜索草稿
	for (const nav of ["things", "favorites"] as const) {
		const scoped = await harness();
		scoped.view.currentLayout = "mobile";
		scoped.state.setSidebarNav(nav);
		const syncCalls: Array<{ input: string; shortcut: unknown }> = [];
		const openCalls: Array<Record<string, unknown>> = [];
		let mobileOpen = false;
		const controller = {
			get isOpen() { return mobileOpen; },
			syncFromExternalSession: (applied: { input: string; shortcut: unknown }) => { syncCalls.push(applied); },
			searchRecordStatsFilter: null as unknown,
			openPage: (options: Record<string, unknown>) => {
				mobileOpen = true;
				openCalls.push(options);
			},
		};
		Object.assign(scoped.view, {
			mobileSearchController: controller,
			mobileMenuController: { close: () => {} },
			recordStatsCountsController: { clear: () => {} },
			getMainFavoriteSort: () => (nav === "favorites" ? "note" : undefined),
		});
		// 首次打开：通过 syncFromExternalSession 从视图同步初始条件
		scoped.view.executeQuickCommand("search-memos");
		assert.equal(syncCalls.length, 1, `${nav}: 首次打开应初始化搜索条件`);
		assert.deepEqual(openCalls, [{ focusInput: true }], nav);
		// 搜索已打开且用户正在输入未提交草稿：再次触发只聚焦不覆写
		scoped.view.executeQuickCommand("search-memos");
		assert.equal(syncCalls.length, 1, `${nav}: 已打开状态下重入不得覆写未提交搜索草稿`);
		assert.deepEqual(openCalls, [{ focusInput: true }, { focusInput: true }], nav);
	}
});
