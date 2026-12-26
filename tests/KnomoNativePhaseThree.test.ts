import assert from "node:assert/strict";
import test from "node:test";
import { EditorSelection } from "@codemirror/state";
import { JSDOM } from "jsdom";

import type { Side } from "obsidian";
import { KNOMO_NAVIGATOR_VIEW_TYPE, KNOMO_QUICK_FILTER_VIEW_TYPE, KNOMO_VIEW_TYPE } from "../src/constants";
import { KNOMO_SEARCH_ICON } from "../src/icons";
import { t } from "../src/i18n";
import { KnomoPopupState } from "../src/ui/KnomoPopupState";
import { KnomoQuickCommandController } from "../src/ui/KnomoQuickCommands";
import { KnomoViewStateController } from "../src/ui/KnomoViewStateController";
import { MobileSearchController, type MobileSearchPage } from "../src/ui/MobileSearchController";
import { SearchSession } from "../src/ui/SearchSession";
import { buildQuickFilterState, EMPTY_QUICK_FILTER_STATE, type KnomoQuickFilterCommand, type KnomoQuickFilterState } from "../src/ui/KnomoQuickFilterView";
import { ensureObsidianStub } from "./helpers/obsidianStub";

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
	return { promise, resolve, reject };
}

function attachDomHelpers(win: JSDOM["window"]): void {
	const doc = win.document;
	interface ElOptions { cls?: string; text?: string; attr?: Record<string, string> }
	Object.assign(win.HTMLElement.prototype, {
		instanceOf(this: HTMLElement, type: typeof HTMLElement) { return this instanceof type; },
		addClass(this: HTMLElement, ...names: string[]) {
			for (const name of names) {
				for (const part of name.split(/\s+/u).filter(Boolean)) this.classList.add(part);
			}
		},
		removeClass(this: HTMLElement, ...names: string[]) {
			for (const name of names) {
				for (const part of name.split(/\s+/u).filter(Boolean)) this.classList.remove(part);
			}
		},
		hasClass(this: HTMLElement, name: string) { return this.classList.contains(name); },
		toggleClass(this: HTMLElement, name: string, force: boolean) { this.classList.toggle(name, force); },
		find(this: HTMLElement, selector: string) { return this.querySelector(selector); },
		findAll(this: HTMLElement, selector: string) { return Array.from(this.querySelectorAll(selector)); },
		getAttr(this: HTMLElement, name: string) { return this.getAttribute(name); },
		setAttr(this: HTMLElement, name: string, value: string) { this.setAttribute(name, value); },
		setText(this: HTMLElement, value: string) { this.textContent = value; },
		getText(this: HTMLElement) { return this.textContent ?? ""; },
		empty(this: HTMLElement) { this.replaceChildren(); },
		detach(this: HTMLElement) { this.remove(); },
		setCssProps(this: HTMLElement, props: Record<string, string>) {
			for (const [key, value] of Object.entries(props)) this.style.setProperty(key, value);
		},
		createEl(this: HTMLElement, tag: string, options: ElOptions = {}) {
			const el = doc.createElement(tag);
			if (options.cls) el.className = options.cls;
			if (options.text !== undefined) el.textContent = options.text;
			for (const [key, value] of Object.entries(options.attr ?? {})) el.setAttribute(key, value);
			this.appendChild(el);
			return el;
		},
		createDiv(this: HTMLElement, options: ElOptions = {}) { return this.createEl("div", options); },
		createSpan(this: HTMLElement, options: ElOptions = {}) { return this.createEl("span", options); },
	});
}

test("A1/A2: 双栏自动挂载、失败互不影响、换边收起实际抽屉且桌面按需打开", async () => {
	await ensureObsidianStub();
	const { Platform, WorkspaceMobileDrawer, WorkspaceSidedock } = await import("obsidian");
	const { KnomoSidePanelController, collapseOverlayDrawerForLeaf } = await import("../src/ui/KnomoSidePanelController");

	interface FakeLeaf { id: string; type: string; side?: Side }
	const state = {
		layoutReady: true,
		nativeMobile: true,
		active: { id: "note-1", type: "markdown" } as FakeLeaf | null,
		knomoVisible: false,
		leaves: [] as FakeLeaf[],
		ensureCalls: [] as Array<{ type: string; side: Side }>,
		revealCalls: [] as FakeLeaf[],
		failures: [] as string[],
		failRightOnce: true,
	};
	const controller = new KnomoSidePanelController<FakeLeaf>({
		panels: [
			{ type: KNOMO_NAVIGATOR_VIEW_TYPE, side: "left" },
			{ type: KNOMO_QUICK_FILTER_VIEW_TYPE, side: "right" },
		],
		isLayoutReady: () => state.layoutReady,
		isNativeMobile: () => state.nativeMobile,
		getLeavesOfType: (type) => state.leaves.filter((leaf) => leaf.type === type),
		getActiveLeaf: () => state.active,
		isSidePanelLeaf: (leaf) => leaf.side !== undefined,
		isKnomoMainLeaf: (leaf) => leaf.type === KNOMO_VIEW_TYPE && leaf.side === undefined,
		hasVisibleKnomoMainLeaf: () => state.knomoVisible,
		ensureSideLeaf: async (type, side) => {
			state.ensureCalls.push({ type, side });
			if (type === KNOMO_QUICK_FILTER_VIEW_TYPE && state.failRightOnce) {
				state.failRightOnce = false;
				throw new Error("right panel mount failed");
			}
			const leaf: FakeLeaf = { id: `${type}-${state.leaves.length + 1}`, type, side };
			state.leaves.push(leaf);
			return leaf;
		},
		revealLeaf: async (leaf) => { state.revealCalls.push(leaf); },
		onMountFailed: (type) => { state.failures.push(type); },
	});

	// 1. 普通笔记冷启动不创建左/右任一面板
	controller.syncWorkspaceState();
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual(state.ensureCalls, []);

	// 2. 首次进入原生 Knomo：同时补建左右面板；右栏失败不影响左栏挂载
	const mainLeaf: FakeLeaf = { id: "knomo-1", type: KNOMO_VIEW_TYPE };
	state.active = mainLeaf;
	state.knomoVisible = true;
	controller.syncWorkspaceState(mainLeaf);
	await new Promise((r) => setTimeout(r, 0));
	assert.deepEqual(state.ensureCalls, [
		{ type: KNOMO_NAVIGATOR_VIEW_TYPE, side: "left" },
		{ type: KNOMO_QUICK_FILTER_VIEW_TYPE, side: "right" },
	]);
	assert.equal(state.leaves.some((leaf) => leaf.type === KNOMO_NAVIGATOR_VIEW_TYPE), true);
	assert.deepEqual(state.failures, [KNOMO_QUICK_FILTER_VIEW_TYPE]);
	assert.equal(controller.isPanelUnavailable(KNOMO_QUICK_FILTER_VIEW_TYPE), true);
	assert.equal(controller.isPanelUnavailable(KNOMO_NAVIGATOR_VIEW_TYPE), false);
	assert.deepEqual(state.revealCalls, []);

	// 3. 用户执行「打开筛选侧栏」命令：补建并 revealLeaf，成功后恢复可用
	const openedRight = await controller.openPanel(KNOMO_QUICK_FILTER_VIEW_TYPE, "right");
	assert.ok(openedRight);
	assert.equal(state.revealCalls.length, 1);
	assert.equal(controller.isPanelUnavailable(KNOMO_QUICK_FILTER_VIEW_TYPE), false);

	// 4. 用户把右栏换到左侧并留在 Knomo：不重复创建也不切回；关闭后再切普通笔记并重入才补缺
	openedRight.side = "left";
	controller.syncWorkspaceState({ id: "file-explorer", type: "file-explorer", side: "right" });
	controller.syncWorkspaceState(mainLeaf);
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(state.ensureCalls.length, 3);

	// 手动关闭右栏：本次停留期间不补建，切回普通笔记再重新进入 Knomo 时只补缺右栏
	state.leaves = state.leaves.filter((leaf) => leaf.type !== KNOMO_QUICK_FILTER_VIEW_TYPE);
	controller.syncWorkspaceState(mainLeaf);
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(state.ensureCalls.length, 3);

	state.active = { id: "note-2", type: "markdown" };
	state.knomoVisible = false;
	controller.syncWorkspaceState(state.active);
	state.active = mainLeaf;
	state.knomoVisible = true;
	controller.syncWorkspaceState(mainLeaf);
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(state.ensureCalls.length, 4);
	assert.deepEqual(state.ensureCalls[3], { type: KNOMO_QUICK_FILTER_VIEW_TYPE, side: "right" });

	// 5. 桌面端不自动挂载，仅通过命令按需打开
	state.nativeMobile = false;
	state.leaves = [];
	state.active = { id: "note-3", type: "markdown" };
	state.knomoVisible = false;
	controller.syncWorkspaceState(state.active);
	state.active = mainLeaf;
	state.knomoVisible = true;
	controller.syncWorkspaceState(mainLeaf);
	await new Promise((r) => setTimeout(r, 0));
	assert.equal(state.ensureCalls.length, 4);
	const desktopRight = await controller.openPanel(KNOMO_QUICK_FILTER_VIEW_TYPE, "right");
	assert.ok(desktopRight);
	assert.equal(state.ensureCalls.length, 5);

	// 6. 换边后收起实际所在覆盖式抽屉；桌面/常驻分栏不收起
	const dom = new JSDOM("<!doctype html><body class='is-sidebar-web-view'></body>");
	const prevMobile = Platform.isMobile;
	try {
		Object.assign(Platform, { isMobile: true });
		const leftDrawer = new WorkspaceMobileDrawer();
		const rightDrawer = new WorkspaceMobileDrawer();
		leftDrawer.collapsed = false;
		rightDrawer.collapsed = false;
		const workspace = { leftSplit: leftDrawer, rightSplit: rightDrawer };
		const swappedRightViewLeaf = { parent: leftDrawer, getRoot: () => leftDrawer };
		assert.equal(collapseOverlayDrawerForLeaf(workspace as never, swappedRightViewLeaf as never, dom.window.document), true);
		assert.equal(leftDrawer.collapsed, true);
		assert.equal(rightDrawer.collapsed, false);

		Object.assign(Platform, { isMobile: false });
		const desktopRightSplit = new WorkspaceSidedock();
		desktopRightSplit.collapsed = false;
		const desktopWorkspace = { leftSplit: new WorkspaceSidedock(), rightSplit: desktopRightSplit };
		const desktopLeaf = { parent: desktopRightSplit, getRoot: () => desktopRightSplit };
		assert.equal(collapseOverlayDrawerForLeaf(desktopWorkspace as never, desktopLeaf as never, dom.window.document), false);
		assert.equal(desktopRightSplit.collapsed, false);
	} finally {
		Object.assign(Platform, { isMobile: prevMobile });
		dom.window.close();
	}
});

test("A3/A4/A9: 右栏严格四区、无重复导航、IME 选词不提交、未提交不改主列表、仅生效时收起抽屉", async () => {
	await ensureObsidianStub();
	const { Platform, WorkspaceMobileDrawer } = await import("obsidian");
	const { KnomoQuickFilterView } = await import("../src/ui/KnomoQuickFilterView");

	const dom = new JSDOM("<!doctype html><body class='is-sidebar-web-view'><div id='host'></div></body>");
	attachDomHelpers(dom.window);
	const prevMobile = Platform.isMobile;
	Object.assign(Platform, { isMobile: true });
	const oldElement = Object.getOwnPropertyDescriptor(global, "HTMLElement");
	Object.defineProperty(global, "HTMLElement", { configurable: true, value: dom.window.HTMLElement });
	try {
		const rightDrawer = new WorkspaceMobileDrawer();
		rightDrawer.collapsed = false;
		const host = dom.window.document.getElementById("host")!;
		Object.assign(host, {
			doc: dom.window.document,
			win: dom.window,
			isShown: () => true,
		});
		const leaf = {
			parent: rightDrawer,
			getRoot: () => rightDrawer,
			containerEl: host,
			app: {
				workspace: {
					leftSplit: new WorkspaceMobileDrawer(),
					rightSplit: rightDrawer,
					on: () => ({}),
					offref: () => undefined,
				},
			},
		};

		let currentState: KnomoQuickFilterState = { ...EMPTY_QUICK_FILTER_STATE };
		const listeners = new Set<() => void>();
		const emitState = () => { for (const listener of listeners) listener(); };
		const executed: KnomoQuickFilterCommand[] = [];
		let executeResult = true;

		const view = new KnomoQuickFilterView(leaf as never, {
			settingsService: {
				getSettings: () => ({ reduceGlassEffects: false }),
				onChanged: () => () => undefined,
			} as never,
			getFilterState: () => currentState,
			subscribeFilterState: (listener) => {
				listeners.add(listener);
				return () => { listeners.delete(listener); };
			},
			executeFilter: async (command) => {
				executed.push(command);
				return executeResult;
			},
		});

		assert.equal(view.getViewType(), KNOMO_QUICK_FILTER_VIEW_TYPE);
		assert.equal(view.getIcon(), KNOMO_SEARCH_ICON);

		// 打开面板本身不触发主视图创建或动作
		await view.onOpen();
		assert.deepEqual(executed, []);

		// 严格验证只有 4 个区域且按顺序排列
		const sections = Array.from(host.querySelectorAll<HTMLElement>("[data-quick-filter-section]"))
			.map((el) => el.getAttribute("data-quick-filter-section"));
		assert.deepEqual(sections, ["search", "current", "date", "content"]);

		// 绝对不含集合导航、重温导航、时光浮标、废纸篓或快速新建
		assert.equal(host.querySelector("[data-nav]"), null);
		const allText = host.textContent ?? "";
		for (const forbidden of [t("nav.allNotes"), t("nav.things"), t("favorite.title"), t("nav.random"), t("nav.shuffleDay"), t("nav.timeBuoy"), t("nav.trash"), t("command.newMemo")]) {
			assert.equal(allText.includes(forbidden), false, `右栏不得包含「${forbidden}」`);
		}

		// 6 个快捷日期 + 1 个那年今日 + 4 个内容筛选
		assert.deepEqual(
			Array.from(host.querySelectorAll<HTMLElement>("[data-quick-filter-date]"), (el) => el.getAttribute("data-quick-filter-date")),
			["week", "month", "last-7", "last-30", "last-week", "last-month"],
		);
		assert.equal(host.querySelectorAll("[data-quick-filter-anniversary]").length, 1);
		assert.deepEqual(
			Array.from(host.querySelectorAll<HTMLElement>("[data-quick-filter-scope]"), (el) => el.getAttribute("data-quick-filter-scope")),
			["no-tag", "with-link", "with-image", "referenced"],
		);

		// 无附加条件时隐藏当前筛选区，不显示空摘要或无效清除按钮
		const currentSection = host.querySelector<HTMLElement>('[data-quick-filter-section="current"]')!;
		const clearBtn = host.querySelector<HTMLButtonElement>("[data-quick-filter-clear]")!;
		assert.equal(currentSection.hasAttribute("hidden"), true);
		assert.equal(clearBtn.hasAttribute("hidden"), true);
		assert.equal(clearBtn.disabled, true);

		// 搜索输入框属性：关闭自动纠错、首字母大写和拼写检查
		const input = host.querySelector<HTMLInputElement>(".knomo-quick-filter-input")!;
		assert.equal(input.getAttribute("autocorrect"), "off");
		assert.equal(input.getAttribute("autocapitalize"), "off");
		assert.equal(input.getAttribute("spellcheck"), "false");

		// 输入未提交文字：不触发主视图查询，保持抽屉打开
		input.value = "项目";
		input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		assert.deepEqual(executed, []);
		assert.equal(rightDrawer.collapsed, false);

		// 中文选词期间按 Enter（compositionstart + isComposing / keyCode 229）：不提交
		input.dispatchEvent(new dom.window.Event("compositionstart", { bubbles: true }));
		input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		assert.deepEqual(executed, []);
		assert.equal(rightDrawer.collapsed, false);

		// keyCode 229 兼容保护
		input.dispatchEvent(new dom.window.Event("compositionend", { bubbles: true }));
		const ime229 = new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
		Object.defineProperty(ime229, "keyCode", { value: 229 });
		input.dispatchEvent(ime229);
		assert.deepEqual(executed, []);

		// 正常 Enter 提交一次，生效后收起覆盖式抽屉
		input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		await new Promise((r) => setTimeout(r, 0));
		assert.deepEqual(executed, [{ type: "search", query: "项目" }]);
		assert.equal(rightDrawer.collapsed, true);

		// 忙态或取消返回 false 时，不收起抽屉
		rightDrawer.collapsed = false;
		executeResult = false;
		host.querySelector<HTMLButtonElement>('[data-quick-filter-date="week"]')!.click();
		await new Promise((r) => setTimeout(r, 0));
		assert.equal(rightDrawer.collapsed, false);

		// 主视图发布加载状态与已生效摘要时，右栏正确反映
		currentState = {
			hasTargetView: true,
			appliedQuery: "项目",
			activeDateFilter: "week",
			activeScope: null,
			contextLabel: t("nav.things"),
			summaryText: `${t("nav.things")} · ${t("filterSummary.searchCondition", { query: "项目" })} · ${t("date.week")}`,
			canClear: true,
			pending: true,
			failed: false,
			busy: false,
		};
		emitState();
		assert.equal(currentSection.hasAttribute("hidden"), false);
		assert.equal(currentSection.getAttribute("aria-busy"), "true");
		assert.equal(host.querySelector(".knomo-quick-filter-status")?.textContent, t("quickFilter.loading"));
		assert.equal(clearBtn.hasAttribute("hidden"), false);
		assert.equal(host.querySelector('[data-quick-filter-date="week"]')?.getAttribute("aria-pressed"), "true");

		// 点击清除筛选
		executeResult = true;
		clearBtn.click();
		await new Promise((r) => setTimeout(r, 0));
		assert.deepEqual(executed.at(-1), { type: "clear" });
		assert.equal(rightDrawer.collapsed, true);

		await view.onClose();
	} finally {
		Object.assign(Platform, { isMobile: prevMobile });
		if (oldElement) Object.defineProperty(global, "HTMLElement", oldElement);
		else Reflect.deleteProperty(global, "HTMLElement");
		dom.window.close();
	}
});

test("A4: 右栏动作经 KnomoQuickCommandController 合并并发创建、只执行最后有效动作、双主视图与读状态指向同一目标", async () => {
	await ensureObsidianStub();
	interface Leaf { id: string; side?: Side }
	const leaves: Leaf[] = [];
	let activeLeaf: Leaf | null = null;
	const opened: string[] = [];
	const invoked: KnomoQuickFilterCommand[] = [];
	const createGate = deferred<void>();
	const mainView = {
		waitForQuickCommands: async () => true,
		isBusyForCommand: () => false,
		executeQuickCommand: () => undefined,
		executeQuickFilterCommand: (command: KnomoQuickFilterCommand) => { invoked.push(command); return true; },
	};
	const controller = new KnomoQuickCommandController<Leaf>({
		getLeaves: () => leaves,
		getActiveLeaf: () => activeLeaf,
		isSidePanelLeaf: (leaf) => leaf.side !== undefined,
		createLeaf: () => ({ id: `main-${leaves.length + 1}` }),
		openLeaf: async (leaf) => {
			opened.push(leaf.id);
			leaves.push(leaf);
			await createGate.promise;
		},
		loadLeaf: async () => undefined,
		revealLeaf: async () => undefined,
		focusLeaf: (leaf) => { activeLeaf = leaf; },
		getView: () => mainView,
		isTimeBuoyEnabled: () => true,
		showNotice: () => undefined,
	});

	// 无主视图时连续提交三个筛选动作：只新建一个主视图，且最终仅执行最后一个动作
	const p1 = controller.executeQuickFilterCommand({ type: "date", filter: "week" });
	const p2 = controller.executeQuickFilterCommand({ type: "scope", scope: "with-image" });
	const p3 = controller.executeQuickFilterCommand({ type: "search", query: "最终关键词" });
	createGate.resolve();
	const results = await Promise.all([p1, p2, p3]);
	assert.deepEqual(opened, ["main-1"]);
	assert.deepEqual(results, [false, false, true]);
	assert.deepEqual(invoked, [{ type: "search", query: "最终关键词" }]);

	// 双主视图：切到右栏时 selectTargetLeaf 仍锁定上次活动的主视图 2
	const leaf2: Leaf = { id: "main-2" };
	leaves.push(leaf2);
	activeLeaf = leaf2;
	controller.activeLeafChanged(leaf2);
	const rightSideLeaf: Leaf = { id: "right-panel", side: "right" };
	activeLeaf = rightSideLeaf;
	controller.activeLeafChanged(rightSideLeaf);
	assert.equal(controller.selectTargetLeaf(), leaf2);
});

test("A5/A9: 主视图筛选联动全场景（集合保留、手写日期替换、内容范围、那年今日、废纸篓转活动搜索、集合/统计/普通清除、编辑保护）", async () => {
	await ensureObsidianStub();
	const { KnomoView } = await import("../src/ui/KnomoView");

	async function createViewHarness(layout: "desktop-wide" | "mobile") {
		const events: string[] = [];
		const editorState = { selection: EditorSelection.single(1, 4) };
		const input = {
			value: "editing draft",
			composer: { composing: false, view: { state: editorState, focus: () => { events.push("focus"); } } },
		};
		const stateController = new KnomoViewStateController();
		const mobileSession = new SearchSession();
		const mobileSearch = {
			isOpen: false,
			session: mobileSession,
			input: { value: "" } as { value: string },
			get searchQuery() { return mobileSession.applied.input; },
			set searchQuery(v: string) { mobileSession.updateDraft(v); mobileSession.submit(); },
			get searchDateFilter() { return mobileSession.applied.shortcut; },
			set searchDateFilter(f: typeof mobileSession.applied.shortcut) {
				mobileSession.applied.shortcut = f;
				mobileSession.applied.dateOrigin = f ? "shortcut" : null;
			},
			searchRecordStatsFilter: null as import("../src/ui/viewFilters").RecordStatsSearchFilter | null,
			syncFromExternalSession: (applied: { input: string; shortcut: typeof mobileSession.applied.shortcut }) => {
				mobileSession.updateDraft(applied.input);
				mobileSession.submit();
				if (applied.shortcut !== null) {
					mobileSession.applied.date = null;
					mobileSession.applied.dateRange = undefined;
					mobileSession.applied.shortcut = applied.shortcut;
					mobileSession.applied.dateOrigin = "shortcut";
				}
			},
			applyExternalQuery: (query: string, opts?: { openIfClosed?: boolean; focusInput?: boolean }) => {
				events.push(`mobile-query:${query}:focus=${opts?.focusInput}`);
				if (opts?.openIfClosed) mobileSearch.isOpen = true;
				mobileSession.updateDraft(query);
				mobileSession.submit();
				mobileSearch.input.value = mobileSession.draft.text;
				if (stateController.activeNav === "things" || stateController.activeNav === "favorites") {
					stateController.searchQuery = mobileSession.applied.input;
					stateController.searchDateFilter = mobileSession.applied.shortcut;
				}
				return true;
			},
			applyExternalDateShortcut: (filter: NonNullable<typeof mobileSession.applied.shortcut>, opts?: { openIfClosed?: boolean; focusInput?: boolean }) => {
				events.push(`mobile-date:${filter}:focus=${opts?.focusInput}`);
				if (opts?.openIfClosed) mobileSearch.isOpen = true;
				mobileSession.toggleShortcut(filter);
				mobileSearch.input.value = mobileSession.draft.text;
				if (stateController.activeNav === "things" || stateController.activeNav === "favorites") {
					stateController.searchQuery = mobileSession.applied.input;
					stateController.searchDateFilter = mobileSession.applied.shortcut;
				}
				return true;
			},
			clearAdditionalFilters: () => {
				events.push("mobile-clear-additional");
				const preserved = mobileSearch.searchRecordStatsFilter;
				mobileSession.reset();
				mobileSearch.searchRecordStatsFilter = preserved;
				mobileSearch.input.value = "";
				return true;
			},
			dismissForNavigation: () => {
				events.push("mobile-dismiss");
				mobileSearch.isOpen = false;
				mobileSession.reset();
				mobileSearch.searchRecordStatsFilter = null;
				mobileSearch.input.value = "";
			},
			resetState: () => {
				mobileSession.reset();
				mobileSearch.searchRecordStatsFilter = null;
				mobileSearch.input.value = "";
			},
			closePage: () => {
				events.push("mobile-close-page");
				mobileSearch.isOpen = false;
			},
		};
		let resetAllCalls = 0;
		const relationsPage = { isOpen: false, close: () => { relationsPage.isOpen = false; events.push("close-relations"); } };
		const view = Object.assign(Object.create(KnomoView.prototype), {
			trashViewClosed: false,
			executingQuickCommand: false,
			isSaving: false,
			composerIsComposing: false,
			composerOpen: false,
			currentLayout: layout,
			inputEl: input,
			editingMemo: null,
			quoteReferenceText: null,
			quoteMarkdownText: null,
			favoriteSort: "starred",
			catalogDesktopQueryController: null,
			favoriteRequest: undefined,
			cardFlowError: null,
			favoriteQueryError: false,
			viewStateController: stateController,
			mobileSearchController: mobileSearch,
			relationsPage,
			popupState: new KnomoPopupState(() => { throw new Error("unexpected"); }),
			settingsService: { getSettings: () => ({ timeBuoyEnabled: true }) },
			randomReunionController: { cancelPending: () => {} },
			shuffleDayController: { cancelPending: () => {} },
			timeBuoyViewController: { clear: () => { events.push("clear-time-buoy"); } },
			recordStatsCountsController: { clear: () => {} },
			mobileMenuController: { close: () => {} },
			mobileComposerController: {
				clearFocus: () => { events.push("clear-focus"); },
				resetInactiveState: () => {},
				queueViewportUpdate: () => {},
				closeKeepingDraft: () => { view.composerOpen = false; events.push("close-composer-keeping-draft"); },
			},
			navigatorBridge: { onNavigationStateChanged: () => { events.push("state-notified"); } },
			closeMobileSearchPage: () => { mobileSearch.closePage(); },
			cancelFavoriteRequest: () => {},
			cancelCatalogDesktopQuery: () => {},
			cancelCatalogDesktopCount: () => {},
			clearSearchDebounce: () => {},
			getCardFlowViewStateKey: () => "old",
			getCardFlowChangeIntent: () => "view-scope-change",
			rememberHistoryBrowsePosition: () => {},
			renderFilteredListState: (fullUi: boolean) => { events.push(`render:${fullUi}`); },
			renderUiState: () => { events.push("render-ui"); },
			refreshCatalogActiveQuery: () => { events.push("query"); },
			reloadCurrentCatalogQuery: () => { events.push("reload"); },
			renderScopeState: () => {},
			syncRootState: () => {},
			syncComposerMode: () => {},
			updateSendButtonState: () => {},
			updateCancelEditButtonState: () => {},
			syncSearchInputs: () => {},
			syncSearchControls: () => {},
			syncCardMenuState: () => {},
			buildCatalogActiveQuery: () => ({}),
			isSearchResultCurrent: () => false,
			getFavoriteResultCount: () => null,
			catalogDesktopTotalCount: null,
			catalogDesktopQueryRun: 0,
			catalogDesktopCountRun: 0,
			memoLoadingFingerprint: null,
			onQuickCommandInteraction: () => {},
			closeTimeBuoyPicker: () => {},
			tagSuggest: null,
			wikiLinkSuggest: null,
			resetToAllNotes: function (this: unknown) {
				resetAllCalls += 1;
				return KnomoView.prototype["resetToAllNotes"].call(this);
			},
		});
		return { view, stateController, mobileSearch, mobileSession, relationsPage, events, getResetAllCalls: () => resetAllCalls };
	}

	// 1. 桌面端：勾事记搜「项目」+ 清除筛选留在勾事记，不调用 resetToAllNotes
	{
		const h = await createViewHarness("desktop-wide");
		h.stateController.activeNav = "things";
		h.stateController.activeTag = "工作";
		h.stateController.activeTagKey = "工作";
		assert.equal(h.view.executeQuickFilterCommand({ type: "search", query: "项目" }), true);
		assert.equal(h.stateController.activeNav, "things");
		assert.equal(h.stateController.searchQuery, "项目");
		assert.equal(h.stateController.activeTagKey, "工作");
		const summaryBeforeClear = h.view.getQuickFilterState();
		assert.equal(summaryBeforeClear.canClear, true);
		assert.ok(summaryBeforeClear.summaryText?.includes(t("nav.things")));
		assert.ok(summaryBeforeClear.summaryText?.includes("项目"));

		assert.equal(h.view.executeQuickFilterCommand({ type: "clear" }), true);
		assert.equal(h.stateController.activeNav, "things");
		assert.equal(h.stateController.searchQuery, "");
		assert.equal(h.stateController.activeTagKey, null);
		assert.equal(h.getResetAllCalls(), 0, "集合内清除不得调用全局 resetToAllNotes");
		assert.equal(h.view.getQuickFilterState().canClear, false);
		assert.equal(h.view.getQuickFilterState().summaryText, null);
	}

	// 2. 移动端：拾星集点「本周」保留拾星集与排序，清除回到拾星集且保留排序，不弹出键盘
	{
		const h = await createViewHarness("mobile");
		h.stateController.activeNav = "favorites";
		h.view.favoriteSort = "starred";
		assert.equal(h.view.executeQuickFilterCommand({ type: "date", filter: "week" }), true);
		assert.equal(h.mobileSearch.isOpen, true);
		assert.equal(h.events.includes("mobile-date:week:focus=false"), true);
		assert.equal(h.stateController.activeNav, "favorites");
		assert.equal(h.view.favoriteSort, "starred");
		assert.equal(h.view.getQuickFilterState().activeDateFilter, "week");
		assert.ok(h.view.getQuickFilterState().summaryText?.includes(t("favorite.title")));

		assert.equal(h.view.executeQuickFilterCommand({ type: "clear" }), true);
		assert.equal(h.stateController.activeNav, "favorites");
		assert.equal(h.view.favoriteSort, "starred");
		assert.equal(h.mobileSearch.isOpen, false);
		assert.equal(h.getResetAllCalls(), 0);
	}

	// 3. 搜「2026-10 项目」后选「本周」替换手写日期保留「项目」；再点「本周」取消快捷日期仍保留「项目」
	{
		const h = await createViewHarness("desktop-wide");
		h.view.executeQuickFilterCommand({ type: "search", query: "2026-10 项目" });
		assert.equal(h.stateController.search.applied.dateOrigin, "input");
		assert.deepEqual(h.stateController.search.applied.terms, ["项目"]);

		h.view.executeQuickFilterCommand({ type: "date", filter: "week" });
		assert.equal(h.stateController.searchQuery, "项目");
		assert.equal(h.stateController.searchDateFilter, "week");
		assert.equal(h.stateController.search.applied.dateOrigin, "shortcut");

		h.view.executeQuickFilterCommand({ type: "date", filter: "week" });
		assert.equal(h.stateController.searchQuery, "项目");
		assert.equal(h.stateController.searchDateFilter, null);
		assert.equal(h.stateController.search.applied.dateOrigin, null);
	}

	// 4. 被引用范围内搜「项目」与选「本周」保留被引用；点「无标签」退出搜索/引用页切范围；点「那年今日」清交集且重复点击停留
	{
		const h = await createViewHarness("mobile");
		h.stateController.activeNav = "all";
		h.stateController.scopeFilter = "referenced";
		h.view.executeQuickFilterCommand({ type: "search", query: "项目" });
		assert.equal(h.stateController.scopeFilter, "referenced");
		assert.equal(h.view.getQuickFilterState().activeScope, "referenced");
		assert.ok(h.view.getQuickFilterState().summaryText?.includes(t("filter.referenced")));

		h.relationsPage.isOpen = true;
		h.view.executeQuickFilterCommand({ type: "scope", scope: "no-tag" });
		assert.equal(h.relationsPage.isOpen, false);
		assert.equal(h.mobileSearch.isOpen, false);
		assert.equal(h.stateController.activeNav, "all");
		assert.equal(h.stateController.scopeFilter, "no-tag");
		assert.equal(h.view.getQuickFilterState().activeScope, "no-tag");

		h.view.executeQuickFilterCommand({ type: "anniversary" });
		h.view.executeQuickFilterCommand({ type: "anniversary" });
		assert.equal(h.stateController.activeNav, "all");
		assert.equal(h.stateController.scopeFilter, "anniversary");
		assert.equal(h.view.getQuickFilterState().activeScope, "anniversary");

		// 普通范围点「清除筛选」回到无筛选列表
		h.view.executeQuickFilterCommand({ type: "clear" });
		assert.equal(h.stateController.scopeFilter, "all");
		assert.equal(h.view.getQuickFilterState().canClear, false);
	}

	// 5. 从废纸篓/随机重逢发起搜索：转入活动笔记搜索，明确显示「全部笔记」来源
	{
		const h = await createViewHarness("mobile");
		h.stateController.activeNav = "trash";
		h.view.executeQuickFilterCommand({ type: "search", query: "复盘" });
		assert.equal(h.mobileSearch.isOpen, true);
		const summary = h.view.getQuickFilterState();
		assert.equal(summary.contextLabel, t("nav.allNotes"));
		assert.ok(summary.summaryText?.includes(t("nav.allNotes")));
		assert.ok(summary.summaryText?.includes("复盘"));
	}

	// 6. 记录统计钻取：无额外输入时不显示无效清除按钮；有额外关键词时只清额外条件、保留统计来源
	{
		const h = await createViewHarness("mobile");
		h.stateController.activeNav = "record-stats";
		h.mobileSearch.isOpen = true;
		h.mobileSearch.searchRecordStatsFilter = { type: "day", date: "2026-10-01" };
		const beforeExtra = h.view.getQuickFilterState();
		assert.equal(beforeExtra.canClear, false);
		assert.ok(beforeExtra.summaryText?.includes("2026-10-01"));

		h.view.executeQuickFilterCommand({ type: "search", query: "计划" });
		assert.equal(h.view.getQuickFilterState().canClear, true);
		assert.equal(h.view.executeQuickFilterCommand({ type: "clear" }), true);
		assert.equal(h.mobileSearch.isOpen, true);
		assert.deepEqual(h.mobileSearch.searchRecordStatsFilter, { type: "day", date: "2026-10-01" });
		assert.equal(h.mobileSearch.searchQuery, "");
		assert.equal(h.view.getQuickFilterState().canClear, false);
	}

	// 7. 编辑保护：保存/组合中拒绝打断；普通编辑切页复用 closeComposerKeepingDraft 保留句柄与引用（桌面与移动端均验证）
	for (const layout of ["desktop-wide", "mobile"] as const) {
		const h = await createViewHarness(layout);
		const editing = { observationHandle: { revision: "r1" } };
		h.view.editingMemo = editing;
		h.view.quoteReferenceText = "ref";
		h.view.composerOpen = true;
		h.view.isSaving = true;
		assert.equal(h.view.executeQuickFilterCommand({ type: "date", filter: "week" }), false);
		assert.equal(h.view.composerOpen, true);

		h.view.isSaving = false;
		assert.equal(h.view.executeQuickFilterCommand({ type: "date", filter: "week" }), true);
		assert.equal(h.view.composerOpen, false);
		assert.equal(h.view.editingMemo, editing);
		assert.equal(h.view.quoteReferenceText, "ref");
		if (layout === "mobile") {
			assert.equal(h.events.includes("close-composer-keeping-draft"), true);
		}
	}
});

test("A9: 慢请求在途显示加载态、旧查询晚于新查询返回被丢弃，最终列表与右栏摘要一致；失败不冒充新结果", async () => {
	const dom = new JSDOM("<!doctype html><body><div id='root'></div></body>");
	attachDomHelpers(dom.window);
	const root = dom.window.document.getElementById("root")!;
	const oldElement = Object.getOwnPropertyDescriptor(global, "HTMLElement");
	Object.defineProperty(global, "HTMLElement", { configurable: true, value: dom.window.HTMLElement });
	try {
		const pendingRequests: Array<{ query: string; gate: ReturnType<typeof deferred<MobileSearchPage>>; signal: AbortSignal }> = [];
		const stateSnapshots: KnomoQuickFilterState[] = [];
		const coverage = { kind: "complete" as const, coveredFromDate: "2026-01-01", pendingFileCount: 0, coveredFileCount: 1, totalFileCount: 1 };
		const makeMemo = (id: string, body: string) => ({
			id,
			body,
			createdAt: "2026-10-01 10:00:00",
			updatedAt: "2026-10-01 10:00:00",
			tags: [],
			hasImage: false,
			hasLink: false,
			hasTask: false,
			dailyRef: { path: "Daily/2026-10-01.md", logicalDate: "2026-10-01", lineNumberHint: 2 },
		});
		const makePage = (items: never[], catalogRevision: number): MobileSearchPage => ({
			items,
			nextCursor: null,
			coverage,
			catalogRevision,
			readState: "ready",
			status: { content: "ready", catalog: "complete", projection: "ready" },
			invalidated: false,
			lifecycle: { state: "ready", persistent: true, writable: true, reason: null },
			capabilities: {
				read: true,
				create: true,
				edit: true,
				delete: true,
				toggleTask: true,
				reference: true,
				search: true,
				stats: true,
				trash: true,
			} as never,
			degraded: false,
		});

		let controller!: MobileSearchController;
		const captureState = () => {
			stateSnapshots.push(buildQuickFilterState({
				activeNav: "all",
				scopeFilter: "all",
				activeTag: null,
				activeTagKey: null,
				recordStatsSearchFilter: null,
				mobileSearchOpen: controller.isOpen,
				session: controller.session,
				queryPending: controller.session.requestStatus === "pending",
				queryFailed: controller.session.requestStatus === "failed",
				busy: false,
			}));
		};

		controller = new MobileSearchController({
			batchSize: 20,
			debounceMs: 50,
			getWindow: () => dom.window as unknown as Window,
			getDocument: () => dom.window.document,
			getRootEl: () => root,
			isMobileLayout: () => true,
			registerDomEvent: (target, type, listener) => target.addEventListener(type, listener as EventListener),
			createHiddenText: (container, name, text) => {
				const id = `hidden-${name}`;
				container.createSpan({ attr: { id }, text });
				return id;
			},
			filterMemos: (memos) => [...memos],
			renderMemoCard: (container, memo) => container.createDiv({ cls: "knomo-card", text: memo.id }),
			clearMarkdown: () => undefined,
			clearImages: () => undefined,
			setCardFlowPaused: () => undefined,
			closeSurroundingChrome: () => undefined,
			closeCardMenu: () => undefined,
			syncRootState: () => undefined,
			onStateChanged: captureState,
			getCardFlowScrollTop: () => 0,
			restoreCardFlowScrollTop: () => undefined,
			restoreElementScrollTop: () => undefined,
			handleMarkdownInternalLinkClick: () => undefined,
			handleTaskCheckboxClick: () => undefined,
			handleTaskCheckboxChange: () => undefined,
			loadRemoteResults: (filter, _cursor, signal) => {
				const gate = deferred<MobileSearchPage>();
				pendingRequests.push({ query: (filter.textTerms ?? []).join(" "), gate, signal });
				return gate.promise;
			},
		});

		// 1. 发起慢查询 A（"旧词"）
		controller.applyExternalQuery("旧词", { openIfClosed: true, focusInput: false });
		assert.equal(pendingRequests.length, 1);
		assert.equal(stateSnapshots.at(-1)?.pending, true);

		// 2. 慢查询 A 尚未返回，发起新查询 B（"新词"），A 被中止，B 先完成
		controller.applyExternalQuery("新词", { openIfClosed: true, focusInput: false });
		assert.equal(pendingRequests.length, 2);
		assert.equal(pendingRequests[0].signal.aborted, true);

		pendingRequests[1].gate.resolve(makePage([makeMemo("m-new", "包含新词的记录") as never], 2));
		await new Promise((r) => setTimeout(r, 0));

		// 3. 慢查询 A 迟到返回：不得覆盖新查询 B 的列表和摘要
		pendingRequests[0].gate.resolve(makePage([makeMemo("m-old", "包含旧词的记录") as never], 1));
		await new Promise((r) => setTimeout(r, 0));

		assert.deepEqual(controller.getDisplayedMemos().map((memo) => memo.id), ["m-new"]);
		const afterB = buildQuickFilterState({
			activeNav: "all",
			scopeFilter: "all",
			activeTag: null,
			activeTagKey: null,
			recordStatsSearchFilter: null,
			mobileSearchOpen: controller.isOpen,
			session: controller.session,
			queryPending: false,
			queryFailed: false,
			busy: false,
		});
		assert.equal(afterB.pending, false);
		assert.equal(afterB.failed, false);
		assert.equal(afterB.appliedQuery, "新词");
		assert.ok(afterB.summaryText?.includes("新词"));

		// 4. 查询 C 失败：标出失败状态且保留主视图实际旧结果摘要，不把旧结果冒充为 C 的新结果
		controller.applyExternalQuery("失败词", { openIfClosed: true, focusInput: false });
		assert.equal(pendingRequests.length, 3);
		pendingRequests[2].gate.reject(new Error("query boom"));
		await new Promise((r) => setTimeout(r, 0));

		const afterFailure = buildQuickFilterState({
			activeNav: "all",
			scopeFilter: "all",
			activeTag: null,
			activeTagKey: null,
			recordStatsSearchFilter: null,
			mobileSearchOpen: controller.isOpen,
			session: controller.session,
			queryPending: false,
			queryFailed: controller.session.requestStatus === "failed",
			busy: false,
		});
		assert.equal(afterFailure.failed, true);
		assert.equal(afterFailure.appliedQuery, "新词");
		assert.ok(afterFailure.summaryText?.includes("新词"));
	} finally {
		if (oldElement) Object.defineProperty(global, "HTMLElement", oldElement);
		else Reflect.deleteProperty(global, "HTMLElement");
		dom.window.close();
	}
});

test("回归（Finding 1）：桌面默认全部笔记与无筛选集合首次查询失败时保留失败态与清除入口，不清空失败输入", () => {
	// 1. 桌面全部笔记首次加载完成后 session.result 为空筛选结果，随后搜索「失败词」失败
	const allSession = new SearchSession();
	allSession.commitResult({}, 1, "complete");
	allSession.updateDraft("失败词");
	allSession.submit();
	allSession.beginRequest();
	allSession.requestStatus = "failed";

	const allFailed = buildQuickFilterState({
		activeNav: "all",
		scopeFilter: "all",
		activeTag: null,
		activeTagKey: null,
		recordStatsSearchFilter: null,
		mobileSearchOpen: false,
		session: allSession,
		queryPending: false,
		queryFailed: true,
		busy: false,
	});
	assert.equal(allFailed.failed, true);
	assert.equal(allFailed.canClear, true);
	assert.equal(allFailed.summaryText, null, "不把未成功的查询冒充为已生效摘要");
	assert.equal(allFailed.activeDateFilter, null);
	assert.equal(allFailed.appliedQuery, "失败词", "保留失败输入便于用户重试");

	// 2. 勾事记无附加筛选时首次选「本周」查询失败
	const thingsSession = new SearchSession();
	thingsSession.commitResult({ hasTask: true }, 2, "complete");
	thingsSession.toggleShortcut("week");
	thingsSession.beginRequest();
	thingsSession.requestStatus = "failed";

	const thingsFailed = buildQuickFilterState({
		activeNav: "things",
		scopeFilter: "all",
		activeTag: null,
		activeTagKey: null,
		recordStatsSearchFilter: null,
		mobileSearchOpen: false,
		session: thingsSession,
		queryPending: false,
		queryFailed: true,
		busy: false,
	});
	assert.equal(thingsFailed.failed, true);
	assert.equal(thingsFailed.canClear, true);
	assert.equal(thingsFailed.summaryText, null);
	assert.equal(thingsFailed.activeDateFilter, null, "失败的快捷日期不得显示为已生效高亮");
});

test("回归（Finding 2）：集合内移动搜索点清除后清空旧展示与错误态，再次打开不闪现残留结果", async () => {
	const dom = new JSDOM("<!doctype html><body><div id='root'></div></body>");
	attachDomHelpers(dom.window);
	const root = dom.window.document.getElementById("root")!;
	const oldElement = Object.getOwnPropertyDescriptor(global, "HTMLElement");
	Object.defineProperty(global, "HTMLElement", { configurable: true, value: dom.window.HTMLElement });
	try {
		const synced: Array<{ query: string; date: string | null }> = [];
		let restoreCalls = 0;
		const coverage = { kind: "complete" as const, coveredFromDate: "2026-01-01", pendingFileCount: 0, coveredFileCount: 1, totalFileCount: 1 };
		let mode: "fail" | "pending" = "fail";
		const reopenGate = deferred<MobileSearchPage>();

		const controller = new MobileSearchController({
			batchSize: 20,
			debounceMs: 50,
			getScopedContext: () => ({ activeNav: "things", activeTag: null, activeTagKey: null }),
			syncScopedSearch: (query, date) => { synced.push({ query, date }); },
			getWindow: () => dom.window as unknown as Window,
			getDocument: () => dom.window.document,
			getRootEl: () => root,
			isMobileLayout: () => true,
			registerDomEvent: (target, type, listener) => target.addEventListener(type, listener as EventListener),
			createHiddenText: (container, name, text) => {
				const id = `hidden-${name}`;
				container.createSpan({ attr: { id }, text });
				return id;
			},
			filterMemos: (memos) => [...memos],
			renderMemoCard: (container, memo) => container.createDiv({ cls: "knomo-card", text: memo.id }),
			clearMarkdown: () => undefined,
			clearImages: () => undefined,
			setCardFlowPaused: () => undefined,
			closeSurroundingChrome: () => undefined,
			closeCardMenu: () => undefined,
			syncRootState: () => undefined,
			getCardFlowScrollTop: () => 42,
			restoreCardFlowScrollTop: () => undefined,
			restoreElementScrollTop: () => undefined,
			handleMarkdownInternalLinkClick: () => undefined,
			handleTaskCheckboxClick: () => undefined,
			handleTaskCheckboxChange: () => undefined,
			restoreRemoteResults: async () => { restoreCalls += 1; },
			loadRemoteResults: async () => {
				if (mode === "fail") throw new Error("scoped query failed");
				return reopenGate.promise;
			},
		});

		// 在勾事记内触发移动搜索并产生错误提示 DOM
		controller.applyExternalQuery("失败词", { openIfClosed: true, focusInput: false });
		await new Promise((r) => setTimeout(r, 0));
		assert.equal(controller.isOpen, true);
		assert.ok(controller.results?.querySelector(".knomo-search-result-feedback"));

		// 集合内清除并关闭搜索页：彻底清掉旧错误和旧结果 DOM，并沿用 closePage 同步与恢复
		controller.clearScopedSearchAndClosePage();
		assert.equal(controller.isOpen, false);
		assert.equal(controller.getDisplayedMemos().length, 0);
		assert.equal(controller.results?.children.length ?? 0, 0);
		assert.deepEqual(synced.at(-1), { query: "", date: null });
		assert.equal(restoreCalls, 1);

		// 再次打开移动搜索页（新请求尚在途）：绝不闪现上次的错误提示
		mode = "pending";
		controller.openPage({ focusInput: false });
		assert.equal(controller.results?.querySelector(".knomo-search-result-feedback"), null);
		reopenGate.resolve({
			items: [],
			nextCursor: null,
			coverage,
			catalogRevision: 1,
			readState: "ready",
			status: { content: "ready", catalog: "complete", projection: "ready" },
			invalidated: false,
			lifecycle: { state: "ready", persistent: true, writable: true, reason: null },
			capabilities: {} as never,
			degraded: false,
		});
		await new Promise((r) => setTimeout(r, 0));
	} finally {
		if (oldElement) Object.defineProperty(global, "HTMLElement", oldElement);
		else Reflect.deleteProperty(global, "HTMLElement");
		dom.window.close();
	}
});

test("回归（Finding 3）：无主视图或无已应用词时空提交不唤醒主视图；已有搜索词删空提交正常清空", async () => {
	await ensureObsidianStub();
	const { Platform, WorkspaceMobileDrawer } = await import("obsidian");
	const { KnomoQuickFilterView } = await import("../src/ui/KnomoQuickFilterView");

	const dom = new JSDOM("<!doctype html><body class='is-sidebar-web-view'><div id='host'></div></body>");
	attachDomHelpers(dom.window);
	const prevMobile = Platform.isMobile;
	Object.assign(Platform, { isMobile: true });
	const oldElement = Object.getOwnPropertyDescriptor(global, "HTMLElement");
	Object.defineProperty(global, "HTMLElement", { configurable: true, value: dom.window.HTMLElement });
	try {
		const drawer = new WorkspaceMobileDrawer();
		drawer.collapsed = false;
		const host = dom.window.document.getElementById("host")!;
		Object.assign(host, { doc: dom.window.document, win: dom.window, isShown: () => true });
		const leaf = {
			parent: drawer,
			getRoot: () => drawer,
			containerEl: host,
			app: {
				workspace: {
					leftSplit: new WorkspaceMobileDrawer(),
					rightSplit: drawer,
					on: () => ({}),
					offref: () => undefined,
				},
			},
		};

		let currentState: KnomoQuickFilterState = { ...EMPTY_QUICK_FILTER_STATE };
		const listeners = new Set<() => void>();
		const executed: KnomoQuickFilterCommand[] = [];
		const view = new KnomoQuickFilterView(leaf as never, {
			settingsService: { getSettings: () => ({ reduceGlassEffects: false }), onChanged: () => () => undefined } as never,
			getFilterState: () => currentState,
			subscribeFilterState: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
			executeFilter: async (command) => { executed.push(command); return true; },
		});

		await view.onOpen();
		const input = host.querySelector<HTMLInputElement>(".knomo-quick-filter-input")!;
		const submitBtn = host.querySelector<HTMLButtonElement>("[data-quick-filter-submit]")!;

		// 空输入或纯空格按 Enter / 点确认：不派发动作，不唤醒主视图，不收起抽屉
		input.value = "   ";
		input.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
		submitBtn.click();
		await new Promise((r) => setTimeout(r, 0));
		assert.deepEqual(executed, []);
		assert.equal(drawer.collapsed, false);

		// 当主视图已有已应用搜索词时，删空输入框提交应正常派发清空命令
		currentState = {
			...EMPTY_QUICK_FILTER_STATE,
			hasTargetView: true,
			appliedQuery: "旧词",
			summaryText: "全部笔记 · 搜索「旧词」",
			canClear: true,
		};
		for (const listener of listeners) listener();
		input.value = "";
		input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
		submitBtn.click();
		await new Promise((r) => setTimeout(r, 0));
		assert.deepEqual(executed, [{ type: "search", query: "" }]);
		assert.equal(drawer.collapsed, true);

		await view.onClose();
	} finally {
		Object.assign(Platform, { isMobile: prevMobile });
		if (oldElement) Object.defineProperty(global, "HTMLElement", oldElement);
		else Reflect.deleteProperty(global, "HTMLElement");
		dom.window.close();
	}
});
