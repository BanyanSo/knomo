import assert from "node:assert/strict";
import test from "node:test";
import type { Menu, MenuItem, MenuPositionDef } from "obsidian";
import { createMobilePopupFixture } from "./helpers/mobilePopupFixture";

interface PhaseTwoView {
	currentLayout: string;
	rootEl: HTMLElement;
	activeNav: string;
	mobileSearchPageOpen: boolean;
	mobileSearchHeaderActionEl: HTMLElement | null;
	mobileRecordStatsBackActionEl: HTMLElement | null;
	relationsPage: { isOpen: boolean; backLabel: string; back: (focusVisible?: boolean) => void } | null;
	syncMobileHeaderActions(): void;
	syncMobileHeaderTitle(): void;
	syncMobileTopOffsets(root: HTMLElement): void;
	handleMobileBack(event: Event): void;
	handleRootKeydown(event: KeyboardEvent): Promise<void>;
	registerMobileMenuTriggerEvents(): void;
	app: { workspace: { getActiveViewOfType(): unknown } };
}

test("移动端顶栏严格按引用详情 > 移动搜索 > 记录统计 > 常规列表优先级控制动作与标题交互", async () => {
	const f = await createMobilePopupFixture();
	const { MobileHeaderTitleController } = await import("../src/ui/MobileHeaderTitleController");
	const { KnomoView } = await import("../src/ui/KnomoView");
	const { win } = f;
	const doc = win.document;
	try {
		const leaf = doc.body.createDiv({ cls: "workspace-leaf" });
		const header = leaf.createDiv({ cls: "view-header" });
		const titleEl = header.createDiv({ cls: "view-header-title", text: "Knomo" });
		const actionsEl = header.createDiv({ cls: "view-actions" });
		leaf.appendChild(f.root);
		Object.defineProperty(f.root, "closest", {
			configurable: true,
			value: (selector: string) => (selector === ".workspace-leaf" ? leaf : null),
		});

		let scopeToggles = 0;
		const cleanups: Array<() => void> = [];
		const state = {
			activeNav: "all",
			mobileSearchPageOpen: false,
			relationsOpen: false,
			scopeMenuOpen: false,
		};
		const titleController = new MobileHeaderTitleController({
			registerDomEvent: (target, type, listener) => {
				target.addEventListener(type, listener as EventListener);
				cleanups.push(() => target.removeEventListener(type, listener as EventListener));
			},
			renderChevron: (container) => { container.createSpan({ cls: "knomo-title-chevron" }); },
			canToggleScopeMenu: () => state.activeNav !== "record-stats" && !state.mobileSearchPageOpen && !state.relationsOpen,
			onToggleScopeMenu: () => { scopeToggles += 1; },
		});

		const view = Object.assign(f.view as unknown as PhaseTwoView, {
			rootEl: f.root,
			containerEl: Object.assign(f.root, { doc, win }),
			currentLayout: "mobile",
			mobileSearchHeaderActionEl: null,
			mobileRecordStatsBackActionEl: null,
			mobileHeaderTitleController: titleController,
			relationsPage: {
				get isOpen() { return state.relationsOpen; },
				backLabel: "Back to original list",
				back: () => {},
			},
			addAction: (icon: string, title: string, cb: (event: MouseEvent) => void) => {
				const el = actionsEl.createDiv({ cls: "clickable-icon view-action", attr: { "data-icon": icon, "aria-label": title } });
				el.addEventListener("click", cb);
				return el;
			},
			getTitleState: () => ({ activeNav: state.activeNav, activeTagKey: null, scopeFilter: "all" }),
		});
		Object.defineProperty(view, "activeNav", { configurable: true, get: () => state.activeNav });
		Object.defineProperty(view, "mobileSearchPageOpen", { configurable: true, get: () => state.mobileSearchPageOpen });
		Object.defineProperty(view, "scopeMenuOpen", { configurable: true, get: () => state.scopeMenuOpen });
		view.syncMobileHeaderActions = (KnomoView.prototype as unknown as PhaseTwoView).syncMobileHeaderActions.bind(view);
		view.syncMobileHeaderTitle = (KnomoView.prototype as unknown as PhaseTwoView).syncMobileHeaderTitle.bind(view);

		const sync = () => {
			view.syncMobileHeaderActions();
			view.syncMobileHeaderTitle();
		};

		// 1. 常规列表：显示搜索动作，标题可点击、可键盘聚焦
		sync();
		assert.notEqual(view.mobileSearchHeaderActionEl, null);
		assert.equal(view.mobileRecordStatsBackActionEl, null);
		assert.equal(titleEl.getAttribute("role"), "button");
		assert.equal(titleEl.getAttribute("tabindex"), "0");
		titleEl.click();
		assert.equal(scopeToggles, 1);

		// 2. 记录统计：移除搜索动作，显示返回箭头，禁用标题菜单
		state.activeNav = "record-stats";
		sync();
		assert.equal(view.mobileSearchHeaderActionEl, null);
		assert.notEqual(view.mobileRecordStatsBackActionEl, null);
		assert.equal(titleEl.getAttribute("role"), null);
		assert.equal(titleEl.getAttribute("tabindex"), null);

		// 3. 记录统计打开移动搜索：移除重复搜索动作与底层返回箭头，禁用底层标题点击与键盘焦点
		state.mobileSearchPageOpen = true;
		sync();
		assert.equal(view.mobileSearchHeaderActionEl, null, "移动搜索期间不得出现重复搜索动作");
		assert.equal(view.mobileRecordStatsBackActionEl, null, "移动搜索位于最上层时不得暴露底层统计返回按钮");
		assert.equal(titleEl.getAttribute("role"), null);
		assert.equal(titleEl.getAttribute("tabindex"), null);
		titleEl.click();
		titleEl.dispatchEvent(new win.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		assert.equal(scopeToggles, 1);

		// 4. 在搜索结果上打开引用详情：优先级最高，显示返回箭头，标题为关联详情
		state.relationsOpen = true;
		sync();
		assert.equal(view.mobileSearchHeaderActionEl, null);
		const relationsBack = view.mobileRecordStatsBackActionEl as HTMLElement | null;
		assert.notEqual(relationsBack, null);
		assert.equal(relationsBack?.getAttribute("aria-label"), "Back to original list");
		assert.equal(titleEl.getAttribute("role"), null);

		// 5. 关闭引用详情回到移动搜索 -> 关闭移动搜索回到记录统计 -> 返回常规列表
		state.relationsOpen = false;
		sync();
		assert.equal(view.mobileRecordStatsBackActionEl, null);
		assert.equal(view.mobileSearchHeaderActionEl, null);

		state.mobileSearchPageOpen = false;
		sync();
		assert.notEqual(view.mobileRecordStatsBackActionEl, null);
		assert.equal(view.mobileSearchHeaderActionEl, null);

		state.activeNav = "all";
		sync();
		assert.equal(view.mobileRecordStatsBackActionEl, null);
		assert.notEqual(view.mobileSearchHeaderActionEl, null);
		assert.equal(titleEl.getAttribute("role"), "button");
		assert.equal(titleEl.getAttribute("tabindex"), "0");

		for (const cleanup of cleanups) cleanup();
		titleController.remove();
	} finally {
		f.close();
	}
});

test("A7：记录统计 → 被引用搜索 → 引用详情，Escape 与 Android 返回每次仅退出一层，且优先让输入法/软键盘/菜单/弹窗处理", async () => {
	const f = await createMobilePopupFixture();
	const { Platform } = await import("obsidian");
	const platform = Platform as unknown as { isMobile: boolean };
	const wasMobile = platform.isMobile;
	platform.isMobile = true;
	const { win } = f;
	const doc = win.document;

	try {
		for (const mode of ["escape", "backbutton"] as const) {
			const trace: string[] = [];
			const state = {
				activeNav: "record-stats",
				mobileSearchOpen: true,
				relationsOpen: true,
				composing: false,
				menuKind: null as string | null,
			};
			const searchInput = doc.createElement("input");
			doc.body.appendChild(searchInput);
			let searchBlurred = false;
			searchInput.blur = () => {
				searchBlurred = true;
				doc.body.focus?.();
				Object.defineProperty(doc, "activeElement", { configurable: true, value: doc.body });
			};

			const view = Object.assign(f.view as unknown as PhaseTwoView, {
				currentLayout: "mobile",
				composerOpen: false,
				mobileDrawerOpen: false,
				composerIsComposing: false,
				timeBuoyPickerState: null,
				sidebarEl: null,
				mobileMenuController: { get kind() { return state.menuKind; } },
				mobileSearchController: {
					get isOpen() { return state.mobileSearchOpen; },
					input: searchInput,
					session: { draft: { get composing() { return state.composing; } } },
				},
				relationsPage: {
					get isOpen() { return state.relationsOpen; },
					backLabel: "Back",
					back: () => {
						state.relationsOpen = false;
						trace.push("relations-back");
					},
				},
				closeMobileSearchPage: () => {
					state.mobileSearchOpen = false;
					trace.push("close-search");
				},
				returnFromRecordStats: () => {
					state.activeNav = "all";
					trace.push("return-stats");
				},
			});
			Object.defineProperty(view, "randomDayOpen", { configurable: true, value: false });
			Object.defineProperty(view, "activeNav", { configurable: true, get: () => state.activeNav });
			Object.defineProperty(view, "mobileSearchPageOpen", { configurable: true, get: () => state.mobileSearchOpen });
			view.app = { workspace: { getActiveViewOfType: () => view } };

			const triggerBack = async () => {
				if (mode === "backbutton") {
					const event = new win.Event("backbutton", { cancelable: true });
					view.handleMobileBack(event);
					return event.defaultPrevented;
				}
				const event = new win.KeyboardEvent("keydown", { key: "Escape", cancelable: true });
				await view.handleRootKeydown(event);
				return event.defaultPrevented;
			};

			// 弹窗和宿主菜单存在时，不退出底层页面
			const modal = doc.body.createDiv({ cls: "modal-container" });
			assert.equal(await triggerBack(), false, `${mode}: Modal 打开时不拦截返回`);
			assert.deepEqual(trace, [], mode);
			modal.remove();

			state.menuKind = "favorite-sort";
			assert.equal(await triggerBack(), false, `${mode}: 宿主菜单打开时不拦截返回`);
			assert.deepEqual(trace, [], mode);
			state.menuKind = null;

			// 第 1 层返回：退出引用详情，留在被引用搜索
			assert.equal(await triggerBack(), true, `${mode}: 第 1 次返回应退出引用详情`);
			assert.deepEqual(trace, ["relations-back"], mode);
			assert.equal(state.mobileSearchOpen, true, mode);
			assert.equal(state.activeNav, "record-stats", mode);

			// 输入法选词期间不关闭搜索
			if (mode === "backbutton") {
				state.composing = true;
				assert.equal(await triggerBack(), false, "backbutton: 输入法选词时不关闭搜索");
				state.composing = false;

				// 软键盘聚焦搜索框时，先收键盘（blur）再下一次关闭搜索
				Object.defineProperty(doc, "activeElement", { configurable: true, value: searchInput });
				assert.equal(await triggerBack(), true, "backbutton: 搜索框聚焦时先失焦收键盘");
				assert.equal(searchBlurred, true);
				assert.equal(state.mobileSearchOpen, true);
			}

			// 第 2 层返回：关闭移动搜索，回到记录统计
			assert.equal(await triggerBack(), true, `${mode}: 第 2 次返回应关闭移动搜索`);
			assert.deepEqual(trace, ["relations-back", "close-search"], mode);
			assert.equal(state.activeNav, "record-stats", mode);

			// 第 3 层返回：从记录统计返回原列表
			assert.equal(await triggerBack(), true, `${mode}: 第 3 次返回应退出记录统计`);
			assert.deepEqual(trace, ["relations-back", "close-search", "return-stats"], mode);
			assert.equal(state.activeNav, "all", mode);

			// 已在原列表：不再拦截
			assert.equal(await triggerBack(), false, `${mode}: 原列表不再消费返回`);
			searchInput.remove();
		}
	} finally {
		platform.isMobile = wasMobile;
		f.close();
	}
});

test("A7：底层挂起页面的残留输入法组合态或焦点不得阻断前景引用详情/输入面板的 Android 返回", async () => {
	const f = await createMobilePopupFixture();
	const { Platform } = await import("obsidian");
	const platform = Platform as unknown as { isMobile: boolean };
	const wasMobile = platform.isMobile;
	platform.isMobile = true;
	const { win } = f;
	const doc = win.document;

	try {
		const trace: string[] = [];
		const state = {
			composerOpen: true,
			composerComposing: false,
			searchOpen: true,
			searchComposing: true,
			relationsOpen: true,
		};
		const searchInput = doc.createElement("input");
		doc.body.appendChild(searchInput);
		let searchBlurCount = 0;
		searchInput.blur = () => { searchBlurCount += 1; };
		Object.defineProperty(doc, "activeElement", { configurable: true, value: searchInput });

		const view = Object.assign(f.view as unknown as PhaseTwoView, {
			currentLayout: "mobile",
			mobileDrawerOpen: false,
			timeBuoyPickerState: null,
			mobileMenuController: { kind: null },
			mobileComposerController: { isKeyboardOpen: () => false },
			mobileSearchController: {
				get isOpen() { return state.searchOpen; },
				input: searchInput,
				session: { draft: { get composing() { return state.searchComposing; } } },
			},
			relationsPage: {
				get isOpen() { return state.relationsOpen; },
				backLabel: "Back",
				back: () => {
					state.relationsOpen = false;
					trace.push("relations-back");
				},
			},
			closeComposerKeepingDraft: () => {
				state.composerOpen = false;
				trace.push("close-composer");
			},
			closeMobileSearchPage: () => {
				state.searchOpen = false;
				trace.push("close-search");
			},
		});
		Object.defineProperty(view, "composerOpen", { configurable: true, get: () => state.composerOpen });
		Object.defineProperty(view, "composerIsComposing", { configurable: true, get: () => state.composerComposing });
		Object.defineProperty(view, "mobileSearchPageOpen", { configurable: true, get: () => state.searchOpen });
		Object.defineProperty(view, "randomDayOpen", { configurable: true, value: false });
		Object.defineProperty(view, "activeNav", { configurable: true, value: "all" });
		view.app = { workspace: { getActiveViewOfType: () => view } };

		const back = () => {
			const event = new win.Event("backbutton", { cancelable: true });
			view.handleMobileBack(event);
			return event.defaultPrevented;
		};

		// 1. Composer 处于最上层，底层搜索残留 composing=true 且 activeElement=searchInput：先关闭 Composer，不误 blur 搜索框
		assert.equal(back(), true);
		assert.deepEqual(trace, ["close-composer"]);
		assert.equal(searchBlurCount, 0);

		// 2. Composer 已关闭但残留 composerComposing=true，且底层搜索仍残留 composing=true：前景是引用详情，仍可正常返回
		state.composerComposing = true;
		assert.equal(back(), true);
		assert.deepEqual(trace, ["close-composer", "relations-back"]);

		// 3. 回到移动搜索前景：此时搜索的 composing=true 生效，不误关搜索
		assert.equal(back(), false);
		assert.equal(state.searchOpen, true);

		// 4. 组合结束且搜索框聚焦：先失焦收键盘，再下一次关闭搜索
		state.searchComposing = false;
		assert.equal(back(), true);
		assert.equal(searchBlurCount, 1);
		assert.equal(state.searchOpen, true);

		Object.defineProperty(doc, "activeElement", { configurable: true, value: doc.body });
		assert.equal(back(), true);
		assert.deepEqual(trace, ["close-composer", "relations-back", "close-search"]);
		searchInput.remove();
	} finally {
		platform.isMobile = wasMobile;
		f.close();
	}
});

test("A6：移动搜索关闭键支持失焦首击一次关闭、抑制迟到兼容 click，拖动与取消不关闭", async () => {
	const f = await createMobilePopupFixture();
	const { win } = f;
	const doc = win.document;
	const state = { focused: false, closes: 0, titleClicks: 0, now: 0, searchOpen: true };
	const timers = new Map<number, { due: number; run: () => void }>();
	let nextId = 0;
	win.setTimeout = (run, delay = 0) => {
		timers.set(++nextId, { due: state.now + delay, run: run as () => void });
		return nextId;
	};
	win.clearTimeout = (id) => { timers.delete(id!); };
	win.performance.now = () => state.now;
	doc.hasFocus = () => state.focused;

	try {
		const searchPage = f.root.createDiv({ cls: "knomo-mobile-search-page is-open" });
		const closeButton = searchPage.createEl("button", {
			cls: "knomo-mobile-search-close",
			attr: { type: "button", "data-action": "close-mobile-search" },
		});
		const icon = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
		closeButton.appendChild(icon);
		const underlyingTitle = doc.body.createDiv({ cls: "view-header-title knomo-mobile-title" });
		underlyingTitle.addEventListener("click", () => { state.titleClicks += 1; });

		closeButton.addEventListener("click", () => {
			if (!state.searchOpen) return;
			state.searchOpen = false;
			state.closes += 1;
			searchPage.classList.remove("is-open");
		});

		const view = Object.assign(f.view as unknown as PhaseTwoView, {
			rootEl: f.root,
			currentLayout: "mobile",
			mobileSearchHeaderActionEl: null,
			mobileRecordStatsBackActionEl: null,
			mobileHeaderTitleController: { getAnchor: () => underlyingTitle },
			mobileSearchController: {
				get isOpen() { return state.searchOpen; },
				page: searchPage,
				closeButton,
				results: null,
			},
		});
		Object.defineProperty(view, "mobileSearchPageOpen", { configurable: true, get: () => state.searchOpen });
		view.app = { workspace: { getActiveViewOfType: () => view } };
		view.registerMobileMenuTriggerEvents();

		const advance = (ms: number) => {
			const end = state.now + ms;
			for (;;) {
				const task = [...timers].filter(([, item]) => item.due <= end).sort((a, b) => a[1].due - b[1].due)[0];
				if (!task) break;
				state.now = task[1].due;
				timers.delete(task[0]);
				task[1].run();
			}
			state.now = end;
		};

		const dispatchTouch = (target: Element, type: string, x: number, y: number, timeStamp: number) => {
			doc.elementFromPoint = () => target;
			const event = new win.Event(type, { bubbles: true, cancelable: true });
			const points = [{ identifier: 1, clientX: x, clientY: y }];
			Object.defineProperties(event, {
				timeStamp: { value: timeStamp },
				touches: { value: type === "touchend" || type === "touchcancel" ? [] : points },
				changedTouches: { value: points },
			});
			target.dispatchEvent(event);
		};

		// 1. 拖动超过阈值取消：不关闭
		dispatchTouch(icon, "touchstart", 300, 70, 0);
		dispatchTouch(icon, "touchmove", 340, 70, 40);
		dispatchTouch(icon, "touchend", 340, 70, 80);
		state.focused = true;
		advance(300);
		assert.equal(state.closes, 0, "拖动后松手不得触发关闭");
		assert.equal(state.searchOpen, true);

		// 2. 长按（>600ms）取消：不关闭
		state.focused = false;
		dispatchTouch(icon, "touchstart", 300, 70, 400);
		dispatchTouch(icon, "touchend", 300, 70, 1200);
		state.focused = true;
		advance(300);
		assert.equal(state.closes, 0, "长按不得触发关闭");

		// 3. 失焦首次轻触缺失 click：窗口激活后补发一次关闭，且同坐标迟到 click 不会穿透到底层标题
		state.focused = false;
		dispatchTouch(icon, "touchstart", 300, 70, 2000);
		dispatchTouch(icon, "touchend", 300, 70, 2090);
		advance(40);
		state.focused = true;
		advance(80);
		assert.equal(state.closes, 1, "失焦首击应精确关闭一次");
		assert.equal(state.searchOpen, false);

		// 迟到的兼容 click 落在相同坐标（此时覆盖层已收起，目标变成底层标题）
		underlyingTitle.dispatchEvent(new win.MouseEvent("click", {
			bubbles: true, cancelable: true, detail: 1, clientX: 300, clientY: 70,
		}));
		advance(1000);
		assert.equal(state.closes, 1);
		assert.equal(state.titleClicks, 0, "迟到兼容 click 不得穿透触发底层标题");
	} finally {
		f.close();
	}
});

test("A8：原生手机菜单不依赖 .menu/.suggestion-bg/自定义标题节点，单次执行且关闭/切页后旧回调不生效", async () => {
	const f = await createMobilePopupFixture();
	const { KnomoMobileMenu } = await import("../src/ui/KnomoMobileMenu");
	const doc = f.win.document;
	doc.body.classList.add("is-mobile", "has-native-chrome");

	class NativeOsFakeMenu {
		titles: Array<string | DocumentFragment> = [];
		clicks: Array<() => void> = [];
		onHideCallback: (() => void) | null = null;
		hideCalls = 0;
		shownAt: MenuPositionDef | null = null;
		addItem(cb: (item: MenuItem) => void) {
			const item = {
				setTitle: (title: string | DocumentFragment) => { this.titles.push(title); return item; },
				setIcon: () => item,
				setSection: () => item,
				setChecked: () => item,
				setWarning: () => item,
				setDisabled: () => item,
				setIsLabel: () => item,
				onClick: (fn: () => void) => { this.clicks.push(fn); return item; },
			};
			cb(item as unknown as MenuItem);
			return this;
		}
		onHide(cb: () => void) { this.onHideCallback = cb; }
		hide() { this.hideCalls += 1; this.onHideCallback?.(); return this; }
		showAtPosition(pos: MenuPositionDef) {
			// 原生菜单不向 DOM 注入 .menu 或 .suggestion-bg。
			this.shownAt = pos;
			return this;
		}
	}

	const created: NativeOsFakeMenu[] = [];
	const controller = new KnomoMobileMenu(() => {
		const menu = new NativeOsFakeMenu();
		created.push(menu);
		return menu as unknown as Menu;
	});
	const trigger = doc.body.createEl("button", { text: "Trigger" });

	try {
		for (const kind of ["card", "scope", "favorite-sort"] as const) {
			let runs = 0;
			let closed = 0;
			let returnedFocus = 0;
			controller.open({
				kind,
				trigger,
				build: (menu, select, createTitle) => {
					const title = createTitle(`Action-${kind}`, kind === "card");
					assert.equal(typeof title, "string", `${kind}: 原生菜单必须使用纯文本标题而非自定义节点`);
					menu.addItem((item) => item.setTitle(title).onClick(() => select(() => { runs += 1; }, "view")));
				},
				onClose: () => { closed += 1; },
				onReturnToView: (isCurrent) => { if (isCurrent()) returnedFocus += 1; },
			});
			const menu = created.at(-1)!;
			assert.equal(doc.querySelector(".menu"), null);
			assert.equal(doc.querySelector(".suggestion-bg"), null);
			assert.deepEqual(menu.titles, [`Action-${kind}`]);
			assert.notEqual(menu.shownAt, null);

			// 重复触发同一菜单项只执行一次
			menu.clicks[0]();
			menu.clicks[0]();
			assert.equal(runs, 1, `${kind}: 菜单动作只应执行一次`);
			assert.equal(closed, 1);
			assert.equal(returnedFocus, 1);
		}

		// 关闭或切换视图后，迟到的旧菜单回调不得再执行或抢焦点
		let staleRuns = 0;
		let staleFocus = 0;
		controller.open({
			kind: "card",
			trigger,
			build: (menu, select, createTitle) => {
				menu.addItem((item) => item.setTitle(createTitle("Delete")).onClick(() => select(() => { staleRuns += 1; }, "view")));
			},
			onClose: () => {},
			onReturnToView: (isCurrent) => { if (isCurrent()) staleFocus += 1; },
		});
		const staleMenu = created.at(-1)!;
		controller.close();
		staleMenu.clicks[0]();
		staleMenu.onHideCallback?.();
		assert.equal(staleRuns, 0, "视图切换/关闭后旧菜单回调不得执行");
		assert.equal(staleFocus, 0, "视图切换/关闭后旧菜单不得抢焦点");
	} finally {
		controller.close();
		trigger.remove();
		f.close();
	}
});

test("原生移动端 onPaneMenu 仅在 more-options 注入全部笔记 11 项菜单与末尾独立分组「左侧边栏」", async () => {
	const f = await createMobilePopupFixture();
	const { Platform } = await import("obsidian");
	const { KnomoView } = await import("../src/ui/KnomoView");
	const { TITLE_MODE_OPTIONS } = await import("../src/ui/viewNavigation");
	const { t } = await import("../src/i18n");
	const platform = Platform as unknown as { isMobile: boolean };
	const wasMobile = platform.isMobile;
	const { win } = f;
	const doc = win.document;

	interface RecordedItem {
		section: string | null;
		title: string | null;
		icon: string | null;
		checked: boolean | null;
		onClick: (() => void) | null;
	}

	const createFakeMenu = () => {
		const items: RecordedItem[] = [];
		const menu = {
			addItem(cb: (item: unknown) => void) {
				const record: RecordedItem = { section: null, title: null, icon: null, checked: null, onClick: null };
				const builder = {
					setSection(value: string) { record.section = value; return builder; },
					setTitle(value: string) { record.title = value; return builder; },
					setIcon(value: string) { record.icon = value; return builder; },
					setChecked(value: boolean) { record.checked = value; return builder; },
					onClick(handler: () => void) { record.onClick = handler; return builder; },
				};
				cb(builder);
				items.push(record);
				return menu;
			},
		};
		return { menu: menu as unknown as Menu, items };
	};

	try {
		const trace: string[] = [];
		let openLeftSidebarResult = true;
		let mobileSearchOpen = true;
		let relationsOpen = true;
		let composerOpen = true;
		let activeNav = "favorites";
		let isSaving = false;
		let composerIsComposing = false;
		let pendingSidebarResolve: ((value: boolean) => void) | null = null;
		let useDeferredSidebar = false;
		const view = Object.assign(f.view as unknown as Record<string, unknown>, {
			containerEl: Object.assign(f.root, { doc, win }),
			trashViewClosed: false,
			composerOpen: true,
			activeNav,
			isSaving: false,
			composerIsComposing: false,
			mobileMenuController: {
				close: (kind?: string) => { trace.push(`close-menu:${kind ?? "all"}`); },
			},
			navigatorBridge: {
				openLeftSidebar: (isCurrent?: () => boolean) => {
					trace.push("open-left-sidebar");
					if (useDeferredSidebar) {
						return new Promise<boolean>((resolve) => {
							pendingSidebarResolve = (value: boolean) => resolve(isCurrent?.() === false ? false : value);
						});
					}
					return Promise.resolve(openLeftSidebarResult);
				},
			},
			getTitleState: () => ({
				activeNav,
				activeTag: null,
				activeTagKey: null,
				scopeFilter: "all",
				searchQuery: "",
				searchDateFilter: null,
				recordStatsSearchFilter: null,
			}),
			closeCardMenu: () => { trace.push("close-card-menu"); },
			cancelFavoriteRequest: () => { trace.push("cancel-favorite-request"); },
			closeComposerKeepingDraft: () => {
				composerOpen = false;
				(view as { composerOpen: boolean }).composerOpen = false;
				trace.push("close-composer-draft");
			},
			relationsPage: {
				get isOpen() { return relationsOpen; },
				close: () => { relationsOpen = false; trace.push("close-relations"); },
			},
			mobileSearchController: {
				get isOpen() { return mobileSearchOpen; },
				dismissForNavigation: () => { mobileSearchOpen = false; trace.push("dismiss-search"); },
			},
			timeBuoyViewController: { clear: () => { trace.push("clear-time-buoy"); } },
			setTitleMode: (mode: string) => { trace.push(`mode:${mode}`); },
			recoverMobileViewFocus: () => { trace.push("recover-focus"); },
			toggleSidebar: () => { trace.push("fallback-toggle-sidebar"); },
		});
		Object.defineProperty(view, "isSaving", { configurable: true, get: () => isSaving });
		Object.defineProperty(view, "composerIsComposing", { configurable: true, get: () => composerIsComposing });
		Object.defineProperty(view, "mobileSearchPageOpen", { configurable: true, get: () => mobileSearchOpen });
		view.isBusyForCommand = (KnomoView.prototype as unknown as { isBusyForCommand(): boolean }).isBusyForCommand.bind(view);
		const invokePaneMenu = (source: string) => {
			const recorded = createFakeMenu();
			(KnomoView.prototype as unknown as { onPaneMenu(menu: Menu, source: string): void }).onPaneMenu.call(view, recorded.menu, source);
			return recorded.items;
		};

		// 1. 桌面端与非原生移动端均不注入
		platform.isMobile = false;
		doc.body.classList.remove("is-mobile", "has-native-chrome");
		assert.deepEqual(invokePaneMenu("more-options"), [], "桌面端 more-options 不应注入原生移动菜单项");

		platform.isMobile = true;
		doc.body.classList.add("is-mobile");
		assert.deepEqual(invokePaneMenu("more-options"), [], "非原生移动端不应注入更多菜单项");

		// 2. 原生移动端 tab-header 不注入，more-options 注入 11 项 + 末尾独立分组「左侧边栏」
		doc.body.classList.add("has-native-chrome");
		assert.deepEqual(invokePaneMenu("tab-header"), [], "tab-header 来源不应注入更多菜单项");

		const items = invokePaneMenu("more-options");
		assert.equal(items.length, TITLE_MODE_OPTIONS.length + 1);
		for (let i = 0; i < TITLE_MODE_OPTIONS.length; i += 1) {
			const expected = TITLE_MODE_OPTIONS[i];
			assert.equal(items[i].title, expected.label);
			assert.equal(items[i].icon, expected.icon);
			assert.equal(items[i].section, `knomo-scope-${expected.group}`);
			assert.equal(items[i].checked, expected.mode === "favorites");
		}
		const sidebarItem = items[items.length - 1];
		assert.equal(sidebarItem.section, "knomo-pane-left-sidebar");
		assert.equal(sidebarItem.title, t("menu.leftSidebar"));
		assert.equal(sidebarItem.icon, "panel-left");
		assert.equal(sidebarItem.checked, null);

		// 3. 保存中或输入法组词期间，点击范围项和「左侧边栏」均不得中断当前编辑会话
		isSaving = true;
		items[0].onClick?.();
		sidebarItem.onClick?.();
		assert.deepEqual(trace, [], "保存期间不得执行菜单跳转或关闭输入框");
		assert.equal(composerOpen, true);
		isSaving = false;

		composerIsComposing = true;
		items[0].onClick?.();
		sidebarItem.onClick?.();
		assert.deepEqual(trace, [], "输入法组词期间不得执行菜单跳转或关闭输入框");
		assert.equal(composerOpen, true);
		composerIsComposing = false;

		// 4. 点击范围菜单项应保护草稿、退出覆层、关闭拾星排序并取消在途拾星请求后再走 setTitleMode
		items[0].onClick?.();
		assert.equal(composerOpen, false);
		assert.equal(relationsOpen, false);
		assert.equal(mobileSearchOpen, false);
		assert.deepEqual(trace, [
			"close-card-menu",
			"close-composer-draft",
			"close-relations",
			"dismiss-search",
			"close-menu:favorite-sort",
			"cancel-favorite-request",
			"mode:all",
			"recover-focus",
		]);

		// 5. 点击「左侧边栏」优先打开宿主左侧边栏，失败时回退内部侧栏；陈旧异步请求失效后不回退
		trace.length = 0;
		sidebarItem.onClick?.();
		await Promise.resolve();
		assert.deepEqual(trace, ["close-card-menu", "open-left-sidebar"]);

		trace.length = 0;
		openLeftSidebarResult = false;
		sidebarItem.onClick?.();
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(trace, ["close-card-menu", "open-left-sidebar", "fallback-toggle-sidebar"]);

		trace.length = 0;
		useDeferredSidebar = true;
		sidebarItem.onClick?.();
		const staleResolve = pendingSidebarResolve as ((value: boolean) => void) | null;
		useDeferredSidebar = false;
		openLeftSidebarResult = true;
		sidebarItem.onClick?.();
		staleResolve?.(false);
		await new Promise((resolve) => setTimeout(resolve, 0));
		assert.deepEqual(trace, ["close-card-menu", "open-left-sidebar", "close-card-menu", "open-left-sidebar"], "被新请求取代的陈旧侧栏打开不得再回退打开内部侧栏");
	} finally {
		platform.isMobile = wasMobile;
		doc.body.classList.remove("is-mobile", "has-native-chrome");
		f.close();
	}
});

test("openFixedLeftSidebar 固定打开左边侧边栏：左侧激活、缺失左侧补建、换边至右侧时不跳右侧", async () => {
	const { WorkspaceMobileDrawer } = await import("obsidian");
	const { openFixedLeftSidebar } = await import("../src/ui/KnomoSidePanelController");
	const { KNOMO_NAVIGATOR_VIEW_TYPE } = await import("../src/constants");

	// 场景 1：导航面板在左侧，直接 revealLeaf
	const leftDrawer1 = new WorkspaceMobileDrawer();
	const rightDrawer1 = new WorkspaceMobileDrawer();
	const leftLeaf = { parent: leftDrawer1, getRoot: () => leftDrawer1 };
	const revealed1: unknown[] = [];
	const ok1 = await openFixedLeftSidebar(
		{
			leftSplit: leftDrawer1,
			rightSplit: rightDrawer1,
			getLeavesOfType: () => [leftLeaf],
			revealLeaf: async (leaf: unknown) => { revealed1.push(leaf); leftDrawer1.expand(); },
		} as unknown as import("obsidian").Workspace,
		KNOMO_NAVIGATOR_VIEW_TYPE,
	);
	assert.equal(ok1, true);
	assert.deepEqual(revealed1, [leftLeaf]);
	assert.equal(leftDrawer1.collapsed, false);

	// 场景 2：导航面板被用户换边到了右侧，绝不跳去右侧，固定展开 leftSplit
	const leftDrawer2 = new WorkspaceMobileDrawer();
	const rightDrawer2 = new WorkspaceMobileDrawer();
	const rightLeaf = { parent: rightDrawer2, getRoot: () => rightDrawer2 };
	const revealed2: unknown[] = [];
	const ok2 = await openFixedLeftSidebar(
		{
			leftSplit: leftDrawer2,
			rightSplit: rightDrawer2,
			getLeavesOfType: () => [rightLeaf],
			revealLeaf: async (leaf: unknown) => { revealed2.push(leaf); rightDrawer2.expand(); },
		} as unknown as import("obsidian").Workspace,
		KNOMO_NAVIGATOR_VIEW_TYPE,
	);
	assert.equal(ok2, true);
	assert.deepEqual(revealed2, [], "导航面板在右侧时不得误跳去打开右侧边栏");
	assert.equal(leftDrawer2.collapsed, false, "必须固定展开左边侧边栏");
	assert.equal(rightDrawer2.collapsed, true, "右侧边栏应保持收起");

	// 场景 3：尚未挂载时，在左侧补建并展开
	const leftDrawer3 = new WorkspaceMobileDrawer();
	const openedPanels: Array<[string, string]> = [];
	const ok3 = await openFixedLeftSidebar(
		{
			leftSplit: leftDrawer3,
			rightSplit: new WorkspaceMobileDrawer(),
			getLeavesOfType: () => [],
			revealLeaf: async () => {},
		} as unknown as import("obsidian").Workspace,
		KNOMO_NAVIGATOR_VIEW_TYPE,
		async (type, side) => {
			openedPanels.push([type, side]);
			return {} as import("obsidian").WorkspaceLeaf;
		},
	);
	assert.equal(ok3, true);
	assert.deepEqual(openedPanels, [[KNOMO_NAVIGATOR_VIEW_TYPE, "left"]]);

	// 场景 4：宿主无 leftSplit 且补建失败时返回 false
	const ok4 = await openFixedLeftSidebar(
		{
			leftSplit: null,
			rightSplit: null,
			getLeavesOfType: () => [],
			revealLeaf: async () => {},
		} as unknown as import("obsidian").Workspace,
		KNOMO_NAVIGATOR_VIEW_TYPE,
		async () => null,
	);
	assert.equal(ok4, false);

	// 场景 5：leftSplit 为 null 但存在非侧栏 leaf 时，绝不能因 null === null 误调用 revealLeaf
	const revealed5: unknown[] = [];
	const floatingLeaf = { parent: null, getRoot: () => null };
	const ok5 = await openFixedLeftSidebar(
		{
			leftSplit: null,
			rightSplit: null,
			getLeavesOfType: () => [floatingLeaf],
			revealLeaf: async (leaf: unknown) => { revealed5.push(leaf); },
		} as unknown as import("obsidian").Workspace,
		KNOMO_NAVIGATOR_VIEW_TYPE,
	);
	assert.equal(ok5, false);
	assert.deepEqual(revealed5, [], "leftSplit 为空时不得误匹配非侧栏 leaf");

	// 场景 6：openPanel 等待期间请求被取消/失效（isCurrent() 变 false），不得继续强行展开 leftSplit
	const leftDrawer6 = new WorkspaceMobileDrawer();
	let stillCurrent = true;
	const ok6 = await openFixedLeftSidebar(
		{
			leftSplit: leftDrawer6,
			rightSplit: new WorkspaceMobileDrawer(),
			getLeavesOfType: () => [],
			revealLeaf: async () => {},
		} as unknown as import("obsidian").Workspace,
		KNOMO_NAVIGATOR_VIEW_TYPE,
		async () => {
			stillCurrent = false;
			return null;
		},
		() => stillCurrent,
	);
	assert.equal(ok6, false);
	assert.equal(leftDrawer6.collapsed, true, "取消或销毁后不得继续强行展开左侧边栏");
});
