import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";

import type { Side } from "obsidian";
import { KNOMO_NAVIGATOR_VIEW_TYPE, KNOMO_VIEW_TYPE } from "../src/constants";
import { KNOMO_NEW_MEMO_ICON } from "../src/icons";
import { translate } from "../src/i18n";
import type { CatalogLibraryIndexesResult } from "../src/types/catalogView";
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
		findAll(this: HTMLElement, selector: string) { return Array.from(this.querySelectorAll(selector)); },
		getAttr(this: HTMLElement, name: string) { return this.getAttribute(name); },
		setAttr(this: HTMLElement, name: string, value: string) { this.setAttribute(name, value); },
		setText(this: HTMLElement, value: string) { this.textContent = value; },
		getText(this: HTMLElement) { return this.textContent ?? ""; },
		empty(this: HTMLElement) { this.replaceChildren(); },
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

test("A1/A2: 普通笔记不创建侧栏；进入原生 Knomo 合并补齐且不反复抢占；离开不删面板，重入才补缺", async () => {
	await ensureObsidianStub();
	const { KnomoSidePanelController } = await import("../src/ui/KnomoSidePanelController");

	interface FakeLeaf { id: string; type: string; side?: Side; deferred?: boolean }
	const state = {
		layoutReady: true,
		nativeMobile: true,
		active: { id: "note-1", type: "markdown" } as FakeLeaf | null,
		knomoVisible: false,
		leaves: [] as FakeLeaf[],
		ensureCalls: [] as Array<{ type: string; side: string }>,
		revealCalls: [] as FakeLeaf[],
		failures: [] as string[],
		availabilityChanges: 0,
		ensureImpl: async (type: string, side: Side): Promise<FakeLeaf> => {
			const leaf: FakeLeaf = { id: `side-${state.leaves.length + 1}`, type, side };
			state.leaves.push(leaf);
			return leaf;
		},
	};
	const controller = new KnomoSidePanelController<FakeLeaf>({
		panels: [{ type: KNOMO_NAVIGATOR_VIEW_TYPE, side: "left" }],
		isLayoutReady: () => state.layoutReady,
		isNativeMobile: () => state.nativeMobile,
		getLeavesOfType: (type) => state.leaves.filter((leaf) => leaf.type === type),
		getActiveLeaf: () => state.active,
		isSidePanelLeaf: (leaf) => leaf.side !== undefined,
		isKnomoMainLeaf: (leaf) => leaf.type === KNOMO_VIEW_TYPE && leaf.side === undefined,
		hasVisibleKnomoMainLeaf: () => state.knomoVisible,
		ensureSideLeaf: async (type, side) => {
			state.ensureCalls.push({ type, side });
			return state.ensureImpl(type, side);
		},
		revealLeaf: async (leaf) => { state.revealCalls.push(leaf); },
		onMountFailed: (type) => { state.failures.push(type); },
		onAvailabilityChanged: () => { state.availabilityChanges += 1; },
	});

	// 普通笔记冷启动不主动创建侧栏面板
	controller.syncWorkspaceState();
	await Promise.resolve();
	assert.deepEqual(state.ensureCalls, []);
	assert.deepEqual(state.revealCalls, []);

	// 首次进入原生 Knomo：补建左侧面板且不调用 revealLeaf
	const knomoLeaf: FakeLeaf = { id: "knomo-1", type: KNOMO_VIEW_TYPE };
	state.active = knomoLeaf;
	state.knomoVisible = true;
	const pendingCreate = deferred<FakeLeaf>();
	state.ensureImpl = () => pendingCreate.promise;
	controller.syncWorkspaceState(knomoLeaf);
	// 停留期间重复事件（如列表刷新、抽屉开合、打开文件列表）不重复创建
	controller.syncWorkspaceState({ id: "file-explorer", type: "file-explorer", side: "left" });
	controller.syncWorkspaceState(knomoLeaf);
	await Promise.resolve();
	assert.equal(state.ensureCalls.length, 1);
	const createdNav: FakeLeaf = { id: "nav-1", type: KNOMO_NAVIGATOR_VIEW_TYPE, side: "left" };
	state.leaves.push(createdNav);
	pendingCreate.resolve(createdNav);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.deepEqual(state.revealCalls, []);

	// 本次停留期间用户手动关闭导航面板或换边，不立即补建
	state.leaves = [];
	controller.syncWorkspaceState(knomoLeaf);
	controller.syncWorkspaceState({ id: "file-explorer", type: "file-explorer", side: "left" });
	await Promise.resolve();
	assert.equal(state.ensureCalls.length, 1);

	// 切去普通笔记离开 Knomo（不删除面板），再次真正切回 Knomo 才补齐缺失面板
	state.active = { id: "note-2", type: "markdown" };
	state.knomoVisible = false;
	controller.syncWorkspaceState(state.active);
	state.active = knomoLeaf;
	state.knomoVisible = true;
	state.ensureImpl = async (type, side) => {
		const leaf: FakeLeaf = { id: "nav-2", type, side };
		state.leaves.push(leaf);
		return leaf;
	};
	controller.syncWorkspaceState(knomoLeaf);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(state.ensureCalls.length, 2);

	// 换边或休眠已有面板被复用，不重复创建
	state.leaves = [{ id: "nav-moved", type: KNOMO_NAVIGATOR_VIEW_TYPE, side: "right", deferred: true }];
	state.active = { id: "note-3", type: "markdown" };
	state.knomoVisible = false;
	controller.syncWorkspaceState(state.active);
	state.active = knomoLeaf;
	state.knomoVisible = true;
	controller.syncWorkspaceState(knomoLeaf);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(state.ensureCalls.length, 2);

	// 挂载失败标记不可用并通知；主动命令重试成功后清除失败标记
	state.leaves = [];
	state.active = { id: "note-4", type: "markdown" };
	state.knomoVisible = false;
	controller.syncWorkspaceState(state.active);
	state.ensureImpl = async () => { throw new Error("mount failed"); };
	state.active = knomoLeaf;
	state.knomoVisible = true;
	controller.syncWorkspaceState(knomoLeaf);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(controller.isPanelUnavailable(KNOMO_NAVIGATOR_VIEW_TYPE), true);
	assert.deepEqual(state.failures, [KNOMO_NAVIGATOR_VIEW_TYPE]);

	state.ensureImpl = async (type, side) => {
		const leaf: FakeLeaf = { id: "nav-recovered", type, side };
		state.leaves.push(leaf);
		return leaf;
	};
	const opened = await controller.openPanel(KNOMO_NAVIGATOR_VIEW_TYPE, "left");
	assert.equal(opened?.id, "nav-recovered");
	assert.equal(state.revealCalls.length, 1);
	assert.equal(controller.isPanelUnavailable(KNOMO_NAVIGATOR_VIEW_TYPE), false);

	// 从非原生切入原生手机布局时，当前 Knomo 自动补建缺失面板
	state.nativeMobile = false;
	state.leaves = [];
	controller.syncWorkspaceState(knomoLeaf);
	assert.equal(state.leaves.length, 0);
	state.nativeMobile = true;
	controller.syncWorkspaceState(knomoLeaf);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(state.leaves.length, 1);

	// 分屏场景：Knomo 在旁侧分栏可见，但当前活动叶是普通笔记，打开文件列表抽屉或 activeLeaf=null 不得误触发进入 Knomo
	state.leaves = [];
	state.active = { id: "note-split", type: "markdown" };
	state.knomoVisible = true;
	controller.syncWorkspaceState(state.active);
	const ensureCountInSplitNote = state.ensureCalls.length;
	controller.syncWorkspaceState({ id: "file-explorer-split", type: "file-explorer", side: "left" });
	controller.syncWorkspaceState(null);
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(state.ensureCalls.length, ensureCountInSplitNote);

	controller.dispose();

	// 冷启动首次同步且前台 Knomo 可见、activeLeaf 为空时，自动补建侧栏
	const coldStartEnsureCalls: Array<{ type: string; side: string }> = [];
	const coldStartController = new KnomoSidePanelController<FakeLeaf>({
		panels: [{ type: KNOMO_NAVIGATOR_VIEW_TYPE, side: "left" }],
		isLayoutReady: () => true,
		isNativeMobile: () => true,
		getLeavesOfType: () => [],
		getActiveLeaf: () => null,
		isSidePanelLeaf: (leaf) => leaf.side !== undefined,
		isKnomoMainLeaf: (leaf) => leaf.type === KNOMO_VIEW_TYPE && leaf.side === undefined,
		hasVisibleKnomoMainLeaf: () => true,
		ensureSideLeaf: async (type, side) => {
			coldStartEnsureCalls.push({ type, side });
			return { id: "nav-cold", type, side };
		},
		revealLeaf: async () => undefined,
	});
	coldStartController.syncWorkspaceState();
	await new Promise((resolve) => setTimeout(resolve, 0));
	assert.equal(coldStartEnsureCalls.length, 1);
	coldStartController.dispose();
});

test("A2: 覆盖式抽屉按实际所在侧收起（含换边到右侧），桌面常驻分栏与平板常驻分栏不自动收起", async () => {
	await ensureObsidianStub();
	const { Platform, WorkspaceMobileDrawer, WorkspaceSidedock } = await import("obsidian");
	const { collapseOverlayDrawerForLeaf } = await import("../src/ui/KnomoSidePanelController");
	const dom = new JSDOM("<!doctype html><body class='is-sidebar-web-view'></body>");
	const prevMobile = Platform.isMobile;
	try {
		// 手机换边到右侧的覆盖式抽屉：收起右侧而非左侧
		Object.assign(Platform, { isMobile: true });
		const leftDrawer = new WorkspaceMobileDrawer();
		leftDrawer.collapsed = false;
		const rightDrawer = new WorkspaceMobileDrawer();
		rightDrawer.collapsed = false;
		const workspace = { leftSplit: leftDrawer, rightSplit: rightDrawer };
		const movedLeaf = { parent: rightDrawer, getRoot: () => rightDrawer };
		assert.equal(collapseOverlayDrawerForLeaf(workspace as never, movedLeaf as never, dom.window.document), true);
		assert.equal(leftDrawer.collapsed, false);
		assert.equal(rightDrawer.collapsed, true);

		// 桌面常驻分栏：绝不自动收起
		Object.assign(Platform, { isMobile: false });
		const desktopLeft = new WorkspaceSidedock();
		desktopLeft.collapsed = false;
		const desktopWorkspace = { leftSplit: desktopLeft, rightSplit: new WorkspaceSidedock() };
		const desktopLeaf = { parent: desktopLeft, getRoot: () => desktopLeft };
		assert.equal(collapseOverlayDrawerForLeaf(desktopWorkspace as never, desktopLeaf as never, dom.window.document), false);
		assert.equal(desktopLeft.collapsed, false);

		// 平板常驻分栏（非 WorkspaceMobileDrawer 且无 is-sidebar-web-view）：不自动收起
		Object.assign(Platform, { isMobile: true });
		dom.window.document.body.className = "is-tablet";
		const tabletSplit = new WorkspaceSidedock();
		tabletSplit.collapsed = false;
		const tabletWorkspace = { leftSplit: tabletSplit, rightSplit: new WorkspaceSidedock() };
		const tabletLeaf = { parent: tabletSplit, getRoot: () => tabletSplit };
		assert.equal(collapseOverlayDrawerForLeaf(tabletWorkspace as never, tabletLeaf as never, dom.window.document), false);
		assert.equal(tabletSplit.collapsed, false);
	} finally {
		Object.assign(Platform, { isMobile: prevMobile });
		dom.window.close();
	}
});

test("A3: 独立左栏无主视图运行，展开父标签不跳转，未就绪占位非假零，失败局部重试且 Trash 失败隔离", async () => {
	await ensureObsidianStub();
	const { Platform, WorkspaceMobileDrawer } = await import("obsidian");
	const { KnomoNavigatorView } = await import("../src/ui/KnomoNavigatorView");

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
		Object.assign(host, {
			doc: dom.window.document,
			win: dom.window,
			isShown: () => true,
		});
		const workspaceEvents = new Map<string, Set<() => void>>();
		const leaf = {
			parent: drawer,
			getRoot: () => drawer,
			containerEl: host,
			app: {
				workspace: {
					leftSplit: drawer,
					rightSplit: new WorkspaceMobileDrawer(),
					on: (event: string, cb: () => void) => {
						const set = workspaceEvents.get(event) ?? new Set<() => void>();
						set.add(cb);
						workspaceEvents.set(event, set);
						return { event, cb };
					},
					offref: () => undefined,
				},
			},
		};

		let indexCalls = 0;
		const firstRead = deferred<CatalogLibraryIndexesResult>();
		let indexProvider = () => {
			indexCalls += 1;
			return firstRead.promise;
		};
		const coverage = { kind: "complete" as const, coveredFromDate: "2026-01-01", pendingFileCount: 0, coveredFileCount: 2, totalFileCount: 2 };
		const trashListeners = new Set<() => void>();
		const trashState = { status: "error" as "idle" | "loading" | "ready" | "error", count: null as number | null, error: "trash read failed" as string | null };
		const executed: unknown[] = [];
		let openSettingsCalls = 0;

		const view = new KnomoNavigatorView(leaf as never, {
			settingsService: {
				getSettings: () => ({ timeBuoyEnabled: true, reduceGlassEffects: false }),
				onChanged: () => () => undefined,
			} as never,
			catalogReadService: {
				getLibraryIndexes: () => indexProvider(),
				getDefaultFeedWaitStatus: () => ({ content: "ready", catalog: "complete", projection: "ready" }),
			} as never,
			vaultTagIndex: {
				getSnapshot: () => ({ revision: 1, status: "ready", displayByKey: new Map(), suggestions: [] }),
				subscribe: () => () => undefined,
				ensureReady: async () => undefined,
			} as never,
			trashStore: {
				getSummary: () => trashState,
				subscribe: (cb: () => void) => { trashListeners.add(cb); return () => trashListeners.delete(cb); },
				ensureLoaded: async () => undefined,
				invalidate: () => undefined,
			} as never,
			getDailyScope: () => "Daily",
			getDailyNotesStatus: () => ({ enabled: true, folder: "Daily", format: "YYYY-MM-DD", message: "" }),
			getCatalogCoverage: () => coverage,
			getSelectionState: () => ({ activeNav: null, activeTagKey: null }),
			subscribeSelectionState: () => () => undefined,
			executeNavigation: async (command) => { executed.push(command); },
			onManualRefresh: async () => ({ scannedFiles: 0, created: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, errors: [] }),
			refreshTrashIfActive: async () => false,
			onOpenSettings: () => { openSettingsCalls += 1; },
		});

		await view.onOpen();
		// 恢复原侧栏品牌标题与副标题，并正确隐藏统计/范围无障碍文本
		assert.equal(host.querySelector(".knomo-brand-title")?.textContent, "Knomo");
		assert.ok((host.querySelector(".knomo-brand-subtitle")?.textContent?.length ?? 0) > 0);
		assert.equal(host.querySelector(".knomo-sr-only"), null);
		assert.equal(host.querySelectorAll(".knomo-visually-hidden").length, 2);
		assert.deepEqual(
			Array.from(host.querySelectorAll(".knomo-trash-section .knomo-nav-button"), (el) => el.getAttribute("data-nav") ?? el.getAttribute("data-action")),
			["trash", "open-settings"],
		);
		// 未就绪阶段：显示占位“—”而非假零；Trash 失败显示“!”但入口仍存在
		assert.deepEqual(
			Array.from(host.querySelectorAll(".knomo-stat-value"), (el) => el.textContent),
			["—", "—", "—"],
		);
		assert.equal(host.querySelector(".knomo-trash-count")?.textContent, "!");
		assert.ok(host.querySelector('[data-nav="trash"]'));
		assert.equal(indexCalls, 1);

		// 首次读取失败：显示局部重试按钮，点击后恢复
		firstRead.reject(new Error("catalog unavailable"));
		await new Promise((resolve) => setTimeout(resolve, 0));
		const retryBtn = host.querySelector<HTMLButtonElement>(".knomo-sidebar-updating button");
		assert.ok(retryBtn);

		indexProvider = async () => ({
			value: {
				summary: { memoCount: 12, tagCount: 2, imageCount: 3, wordCount: 200 },
				facets: [{ key: "work/alpha", label: "Work/Alpha", count: 4 }],
			},
			complete: true,
			invalidated: false,
			coverage,
			catalogRevision: 2,
			lifecycle: { state: "ready", persistent: true, writable: true, reason: null },
		});
		retryBtn.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(
			Array.from(host.querySelectorAll(".knomo-stat-value"), (el) => el.textContent),
			["12", "2", "3"],
		);

		// 点击父标签展开箭头：只展开不跳转也不收起抽屉
		const toggleBtn = host.querySelector<HTMLButtonElement>('[data-tag-toggle="work"]');
		assert.ok(toggleBtn);
		assert.equal(toggleBtn.getAttribute("aria-expanded"), "false");
		toggleBtn.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(toggleBtn.getAttribute("aria-expanded"), "true");
		assert.deepEqual(executed, []);
		assert.equal(drawer.collapsed, false);

		// 点击子标签名：发送筛选动作并收起覆盖式抽屉
		const childTagBtn = host.querySelector<HTMLButtonElement>('[data-tag-key="work/alpha"]');
		assert.ok(childTagBtn);
		childTagBtn.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(executed, [{ type: "tag", tag: "Work/Alpha", tagKey: "work/alpha" }]);
		assert.equal(drawer.collapsed, true);

		// 点击设置入口：收起覆盖式抽屉并打开 Knomo 设置面板，不触发导航切换
		drawer.collapsed = false;
		const settingsBtn = host.querySelector<HTMLButtonElement>('[data-action="open-settings"]');
		assert.ok(settingsBtn);
		settingsBtn.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(openSettingsCalls, 1);
		assert.equal(drawer.collapsed, true);
		assert.equal(executed.length, 1);

		// 抽屉收起（隐藏）时，catalog 刷新不主动全库读取；随后边缘滑出抽屉触发 ResizeObserver 自动唤醒刷新
		const callsBeforeHiddenRefresh = indexCalls;
		await view.refreshCatalogData();
		assert.equal(indexCalls, callsBeforeHiddenRefresh);

		// 模拟无 layout-change/active-leaf-change 时的边缘滑出（通过 ResizeObserver + onWindowMigrated 验证）
		await view.onClose();
	} finally {
		Object.assign(Platform, { isMobile: prevMobile });
		if (oldElement) Object.defineProperty(global, "HTMLElement", oldElement);
		else Reflect.deleteProperty(global, "HTMLElement");
		dom.window.close();
	}
});

test("A3/A4/A5: 左栏抽屉仅在导航实际生效后收起，避免异步回落取消；滑出抽屉与窗口迁移可唤醒待刷新索引", async () => {
	await ensureObsidianStub();
	const { Platform, WorkspaceMobileDrawer } = await import("obsidian");
	const { KnomoNavigatorView } = await import("../src/ui/KnomoNavigatorView");

	const dom = new JSDOM("<!doctype html><body class='is-sidebar-web-view'><div id='host'></div></body>");
	attachDomHelpers(dom.window);
	const prevMobile = Platform.isMobile;
	Object.assign(Platform, { isMobile: true });
	const oldElement = Object.getOwnPropertyDescriptor(global, "HTMLElement");
	Object.defineProperty(global, "HTMLElement", { configurable: true, value: dom.window.HTMLElement });
	try {
		const drawer = new WorkspaceMobileDrawer();
		drawer.collapsed = false;
		const resizeCallbacks: Array<() => void> = [];
		const migratedCallbacks: Array<() => void> = [];
		let disconnectedObservers = 0;
		class FakeResizeObserver {
			constructor(private readonly cb: () => void) { resizeCallbacks.push(cb); }
			observe() {}
			disconnect() { disconnectedObservers += 1; }
		}
		Object.assign(dom.window, { ResizeObserver: FakeResizeObserver });

		const host = dom.window.document.getElementById("host")!;
		Object.assign(host, {
			doc: dom.window.document,
			win: dom.window,
			isShown: () => !drawer.collapsed,
			onWindowMigrated: (cb: () => void) => {
				migratedCallbacks.push(cb);
				return () => {
					const idx = migratedCallbacks.indexOf(cb);
					if (idx >= 0) migratedCallbacks.splice(idx, 1);
				};
			},
		});
		const leaf = {
			parent: drawer,
			getRoot: () => drawer,
			containerEl: host,
			app: {
				workspace: {
					leftSplit: drawer,
					rightSplit: new WorkspaceMobileDrawer(),
					on: () => ({}),
					offref: () => undefined,
				},
			},
		};
		const coverage = { kind: "complete" as const, coveredFromDate: "2026-01-01", pendingFileCount: 0, coveredFileCount: 1, totalFileCount: 1 };
		let indexCalls = 0;
		let navPromise = deferred<boolean>();
		const view = new KnomoNavigatorView(leaf as never, {
			settingsService: {
				getSettings: () => ({ timeBuoyEnabled: true, reduceGlassEffects: false }),
				onChanged: () => () => undefined,
			} as never,
			catalogReadService: {
				getLibraryIndexes: async () => {
					indexCalls += 1;
					return {
						value: { summary: { memoCount: 3, tagCount: 1, imageCount: 0, wordCount: 50 }, facets: [] },
						complete: true,
						invalidated: false,
						coverage,
						catalogRevision: indexCalls,
						lifecycle: { state: "ready", persistent: true, writable: true, reason: null },
					};
				},
				getDefaultFeedWaitStatus: () => ({ content: "ready", catalog: "complete", projection: "ready" }),
			} as never,
			vaultTagIndex: {
				getSnapshot: () => ({ revision: 1, status: "ready", displayByKey: new Map(), suggestions: [] }),
				subscribe: () => () => undefined,
				ensureReady: async () => undefined,
			} as never,
			trashStore: {
				getSummary: () => ({ status: "ready", count: 0, error: null }),
				subscribe: () => () => undefined,
				ensureLoaded: async () => undefined,
				invalidate: () => undefined,
			} as never,
			getDailyScope: () => "Daily",
			getDailyNotesStatus: () => ({ enabled: true, folder: "Daily", format: "YYYY-MM-DD", message: "" }),
			getCatalogCoverage: () => coverage,
			getSelectionState: () => ({ activeNav: "all", activeTagKey: null }),
			subscribeSelectionState: () => () => undefined,
			executeNavigation: () => navPromise.promise,
			onManualRefresh: async () => ({ scannedFiles: 0, created: 0, updated: 0, deleted: 0, skipped: 0, failed: 0, errors: [] }),
			refreshTrashIfActive: async () => false,
		});

		await view.onOpen();
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(indexCalls, 1);

		// 导航返回 false（忙态/被取消）：不收起抽屉
		const thingsBtn = host.querySelector<HTMLButtonElement>('[data-nav="things"]')!;
		thingsBtn.click();
		assert.equal(drawer.collapsed, false, "导航异步等待期间不提前收起抽屉");
		navPromise.resolve(false);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(drawer.collapsed, false, "导航被拒绝或取消后不收起抽屉");

		// 导航返回 true（成功生效）：收起覆盖式抽屉
		navPromise = deferred<boolean>();
		thingsBtn.click();
		assert.equal(drawer.collapsed, false);
		navPromise.resolve(true);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(drawer.collapsed, true);

		// 抽屉收起期间触发刷新只标记 pending；滑出抽屉仅触发 ResizeObserver 时自动唤醒刷新
		await view.refreshCatalogData();
		assert.equal(indexCalls, 1);
		drawer.collapsed = false;
		for (const cb of resizeCallbacks) cb();
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.equal(indexCalls, 2);

		// 跨窗口迁移重新绑定观察器并释放旧观察器
		assert.equal(migratedCallbacks.length, 1);
		migratedCallbacks[0]();
		assert.equal(disconnectedObservers, 1);

		await view.onClose();
		assert.equal(disconnectedObservers, 2);
	} finally {
		Object.assign(Platform, { isMobile: prevMobile });
		if (oldElement) Object.defineProperty(global, "HTMLElement", oldElement);
		else Reflect.deleteProperty(global, "HTMLElement");
		dom.window.close();
	}
});

test("A8/A10: 原生手机停用旧底栏、显示 52px knomo-new-memo，支持偏好隐藏、纵向栏恢复、安全区顶栏保守兜底与中文设置命令名一致", async () => {
	await ensureObsidianStub();
	const { Platform } = await import("obsidian");
	const { MobileNavbarCompactController } = await import("../src/ui/MobileNavbarCompactController");
	const { getMobileNativeTopGuard } = await import("../src/ui/MobileNativeEnvironment");

	assert.equal(
		translate("zh-CN", "settings.hideMobileNativeCreateFab.desc").includes(translate("zh-CN", "command.newMemo")),
		true,
		"中文隐藏悬浮按钮提示中的命令名称必须与实际注册命令名一致",
	);

	const dom = new JSDOM("<!doctype html><body class='is-mobile has-native-chrome'><div id='v1'></div><div id='v2'></div><nav class='mobile-navbar'><div class='mobile-navbar-actions'><button class='mobile-navbar-action-back'></button></div></nav></body>", { pretendToBeVisual: true });
	attachDomHelpers(dom.window);
	const win = dom.window;
	const doc = win.document;
	const prevMobile = Platform.isMobile;
	const oldElement = Object.getOwnPropertyDescriptor(global, "HTMLElement");
	Object.assign(Platform, { isMobile: true });
	Object.defineProperty(global, "HTMLElement", { configurable: true, value: win.HTMLElement });
	try {
		// 原生手机下若 --native-header-inset 为未求值 calc() 且 --safe-area-inset-top 可用，至少按 safeTop + 44 兜底
		doc.body.style.setProperty("--safe-area-inset-top", "44px");
		doc.body.style.setProperty("--native-header-inset", "calc(var(--safe-area-inset-top) + 44px)");
		assert.equal(getMobileNativeTopGuard(doc, 52), 88);
		doc.body.style.setProperty("--native-header-inset", "98px");
		assert.equal(getMobileNativeTopGuard(doc, 52), 98);
		doc.body.classList.remove("has-native-chrome");
		doc.body.style.removeProperty("--native-header-inset");
		assert.equal(getMobileNativeTopGuard(doc, 52), 52);
		doc.body.classList.add("has-native-chrome");

		let hideFab = false;
		const makeView = (id: string) => {
			const container = Object.assign(doc.getElementById(id)!, { doc, win });
			return {
				containerEl: container,
				app: { workspace: { on: () => ({}), offref: () => undefined } },
				registerDomEvent: () => undefined,
			};
		};
		const v1 = makeView("v1");
		const v2 = makeView("v2");
		const c1 = new MobileNavbarCompactController(v1 as never, {
			isActive: () => true,
			isComposerOpen: () => false,
			isGlassReduced: () => false,
			isNativeCreateFabHidden: () => hideFab,
			toggleSidebar: () => undefined,
			openComposer: () => undefined,
		});
		const c2 = new MobileNavbarCompactController(v2 as never, {
			isActive: () => true,
			isComposerOpen: () => false,
			isGlassReduced: () => false,
			isNativeCreateFabHidden: () => false,
			toggleSidebar: () => undefined,
			openComposer: () => undefined,
		});

		c1.start();
		c1.sync();
		c2.start();
		c2.sync();

		// 原生手机停用旧底栏处理
		assert.equal(doc.body.classList.contains("knomo-mobile-navbar-compact-active"), false);
		assert.equal(doc.querySelector(".mobile-navbar")?.classList.contains("knomo-mobile-navbar-compact"), false);
		assert.equal(doc.querySelector(".knomo-mobile-navbar-sidebar-action"), null);

		// 两个视图各自拥有独立的 52px knomo-new-memo 悬浮按钮，互不删除
		const fab1 = v1.containerEl.querySelector<HTMLButtonElement>(".knomo-mobile-create-fab");
		const fab2 = v2.containerEl.querySelector<HTMLButtonElement>(".knomo-mobile-create-fab");
		assert.ok(fab1 && fab2);
		assert.equal(fab1.classList.contains("is-native-mobile"), true);
		assert.equal(fab1.getAttribute("data-icon"), KNOMO_NEW_MEMO_ICON);
		assert.equal(fab2.getAttribute("data-icon"), KNOMO_NEW_MEMO_ICON);

		// 开启本机偏好 hideMobileNativeCreateFab：仅在普通原生底部导航隐藏，不影响另一视图按钮
		hideFab = true;
		c1.sync();
		assert.equal(v1.containerEl.querySelector(".knomo-mobile-create-fab"), null);
		assert.equal(v1.containerEl.style.getPropertyValue("--knomo-mobile-create-fab-occlusion"), "0px");
		assert.ok(v2.containerEl.querySelector(".knomo-mobile-create-fab"), "视图1清理不能误删视图2的悬浮按钮");

		// 切到纵向栏 has-native-bar：自动恢复按钮
		doc.body.classList.add("has-native-bar");
		c1.sync();
		const barFab = v1.containerEl.querySelector<HTMLButtonElement>(".knomo-mobile-create-fab");
		assert.ok(barFab);
		assert.equal(barFab.classList.contains("is-native-bar"), true);
		assert.equal(barFab.getAttribute("data-icon"), KNOMO_NEW_MEMO_ICON);

		// 切回非原生 Web 移动界面：恢复旧紧凑底栏与 60px plus 按钮，且只有一套控件
		doc.body.classList.remove("has-native-chrome", "has-native-bar");
		c1.sync();
		assert.equal(doc.body.classList.contains("knomo-mobile-navbar-compact-active"), true);
		assert.equal(doc.querySelectorAll(".knomo-mobile-navbar-sidebar-action").length, 1);
		const webFab = v1.containerEl.querySelector<HTMLButtonElement>(".knomo-mobile-create-fab");
		assert.ok(webFab);
		assert.equal(webFab.classList.contains("is-native-mobile"), false);
		assert.equal(webFab.getAttribute("data-icon"), "plus");

		c1.stop();
		c2.stop();
	} finally {
		Object.assign(Platform, { isMobile: prevMobile });
		if (oldElement) Object.defineProperty(global, "HTMLElement", oldElement);
		else Reflect.deleteProperty(global, "HTMLElement");
		dom.window.close();
	}
});
