import { Platform, setIcon } from "obsidian";
import type { EventRef, ItemView } from "obsidian";

import { KNOMO_NEW_MEMO_ICON, KNOMO_SIDEBAR_MENU_ICON } from "../icons";
import { t } from "../i18n";
import {
	hasNativeVerticalBar,
	isNativeMobileChrome,
	supportsCustomNativeBottomNav,
} from "./MobileNativeEnvironment";

interface MobileNavbarCompactControllerOptions {
	isActive: () => boolean;
	isComposerOpen: () => boolean;
	isGlassReduced: () => boolean;
	isNativeCreateFabHidden?: () => boolean;
	toggleSidebar: () => void;
	openComposer: (button?: HTMLElement) => void;
}

type NavbarActionKey = "back" | "forward" | "quickSwitcher" | "newTab" | "tabs" | "menu";
type WindowWithMutationObserver = Window & {
	MutationObserver?: typeof MutationObserver;
};

interface ChromeEdgeInsets {
	left: number;
	right: number;
}

type MobileNavbarSelectorKey = "navbar" | "actions" | "topLeftChrome" | "topRightChrome" | "topChrome";

const MOBILE_NAVBAR_SELECTORS: Record<MobileNavbarSelectorKey, string[]> &
	Record<NavbarActionKey, string[]> = {
	navbar: [".mobile-navbar"],
	actions: [".mobile-navbar-actions", ".mobile-navbar"],
	topLeftChrome: [
		".workspace-leaf.mod-active .view-header .view-header-nav-buttons",
		".mod-active .view-header .view-header-nav-buttons",
		".view-header .view-header-nav-buttons",
	],
	topRightChrome: [
		".workspace-leaf.mod-active .view-header .view-actions",
		".mod-active .view-header .view-actions",
		".view-header .view-actions",
	],
	topChrome: [".workspace-leaf.mod-active .view-header", ".mod-active .view-header", ".view-header"],
	back: [".mobile-navbar-action-back"],
	forward: [".mobile-navbar-action-forward"],
	quickSwitcher: [".mobile-navbar-action-quick-switcher"],
	newTab: [".mobile-navbar-action-new-tab"],
	tabs: [".mobile-navbar-action-tabs"],
	menu: [".mobile-navbar-action-menu"],
};

const HIDDEN_NATIVE_ACTIONS: NavbarActionKey[] = ["back", "forward", "newTab"];
const RETAINED_NATIVE_ACTIONS: NavbarActionKey[] = ["quickSwitcher", "tabs", "menu"];

const BODY_ACTIVE_CLASS = "knomo-mobile-navbar-compact-active";
const BODY_FLOATING_CLASS = "knomo-mobile-navbar-floating";
const BODY_FIXED_CLASS = "knomo-mobile-navbar-fixed";
const NAVBAR_COMPACT_CLASS = "knomo-mobile-navbar-compact";
const NAVBAR_REDUCED_GLASS_CLASS = "knomo-reduce-glass";
const NATIVE_HIDDEN_CLASS = "knomo-mobile-navbar-hidden";
const SIDEBAR_ACTION_CLASS = "knomo-mobile-navbar-sidebar-action";
const CREATE_BUTTON_CLASS = "knomo-mobile-create-fab";
const CREATE_BUTTON_NATIVE_CLASS = "is-native-mobile";
const CREATE_BUTTON_NATIVE_BAR_CLASS = "is-native-bar";
const CREATE_BUTTON_HIDDEN_CLASS = "is-hidden";
const CREATE_BUTTON_SIZE = 60;
const CREATE_BUTTON_GAP = 8;
const MIN_COLLISION_GAP = 8;
const CHROME_EDGE_FALLBACK_INSET = 8;
const CHROME_EDGE_MAX_INSET = 72;
const STABILIZED_SYNC_DELAYS = [120, 320];
const SYNC_THROTTLE_MS = 300;
const NAVBAR_EDGE_LEFT_VAR = "--knomo-mobile-navbar-edge-left";
const NAVBAR_RESERVED_RIGHT_VAR = "--knomo-mobile-navbar-reserved-right";
const NAVBAR_EDGE_LEFT_DEFAULT = `${CHROME_EDGE_FALLBACK_INSET}px`;
const NAVBAR_RESERVED_RIGHT_DEFAULT = `${CHROME_EDGE_FALLBACK_INSET + CREATE_BUTTON_SIZE + MIN_COLLISION_GAP}px`;
const CREATE_BUTTON_RIGHT_VAR = "--knomo-mobile-create-fab-right";
const CREATE_BUTTON_BOTTOM_VAR = "--knomo-mobile-create-fab-bottom";
const CREATE_BUTTON_OCCLUSION_VAR = "--knomo-mobile-create-fab-occlusion";

export function getMobileContentBottomOcclusion(
	contentBottom: number,
	createButtonTop: number,
	isCreateButtonVisible = true,
): number | null {
	if (!isCreateButtonVisible) {
		return 0;
	}
	if (
		!Number.isFinite(contentBottom)
		|| !Number.isFinite(createButtonTop)
		|| contentBottom <= 0
		|| createButtonTop <= 0
	) {
		return null;
	}
	return Math.max(0, Math.round(contentBottom - createButtonTop));
}

export class MobileNavbarCompactController {
	private started = false;
	private observer: MutationObserver | null = null;
	private navbarWaitObserver: MutationObserver | null = null;
	private readonly observedElements = new Map<HTMLElement, boolean>();
	private syncFrameId: number | null = null;
	private syncThrottleTimerId: number | null = null;
	private mutationSuppressionTimerId: number | null = null;
	private pendingTrailingSync = false;
	private suppressMutations = false;
	private sidebarButtonEl: HTMLButtonElement | null = null;
	private createButtonEl: HTMLButtonElement | null = null;
	private createButtonIcon: "plus" | typeof KNOMO_NEW_MEMO_ICON | null = null;
	private readonly eventRefs: EventRef[] = [];
	private readonly delayedSyncTimerIds = new Map<number, number>();
	private readonly debugMessages = new Set<string>();
	private stableEdgeInsets: ChromeEdgeInsets = {
		left: CHROME_EDGE_FALLBACK_INSET,
		right: CHROME_EDGE_FALLBACK_INSET,
	};
	private stableFloatingCreateButtonBottom = CREATE_BUTTON_SIZE + CREATE_BUTTON_GAP;
	private stableFixedCreateButtonBottom = CREATE_BUTTON_SIZE + CREATE_BUTTON_GAP;
	private readonly stylePropsByElement = new WeakMap<HTMLElement, Map<string, string>>();

	constructor(
		private readonly view: ItemView,
		private readonly options: MobileNavbarCompactControllerOptions,
	) {}

	start(): void {
		if (this.started) {
			return;
		}
		this.started = true;
		this.eventRefs.push(this.view.app.workspace.on("active-leaf-change", () => this.queueSyncCycle()));
		this.eventRefs.push(this.view.app.workspace.on("layout-change", () => this.queueSyncCycle()));
		this.view.registerDomEvent(this.doc, "visibilitychange", () => this.queueSyncCycle());
		this.view.registerDomEvent(this.win, "resize", () => this.queueSyncCycle());
		this.view.registerDomEvent(this.win, "orientationchange", () => this.queueSyncCycle());
		this.queueSyncCycle();
	}

	requestSync(): void {
		if (!this.started) {
			return;
		}
		this.clearSyncThrottle();
		this.queueSyncCycle();
	}

	syncGlassPreference(): void {
		if (!this.shouldEnable() || isNativeMobileChrome(this.doc, Platform.isMobile)) return;
		const navbarEl = this.findNavbar();
		const reduced = this.options.isGlassReduced();
		if (!navbarEl?.hasClass(NAVBAR_COMPACT_CLASS) || navbarEl.hasClass(NAVBAR_REDUCED_GLASS_CLASS) === reduced) return;
		this.beginMutationSuppression();
		try {
			navbarEl.toggleClass(NAVBAR_REDUCED_GLASS_CLASS, reduced);
		} finally {
			this.endMutationSuppressionSoon();
		}
	}

	stop(): void {
		if (!this.started) {
			return;
		}
		this.started = false;
		this.disconnectObserver();
		this.clearSyncFrame();
		this.clearSyncThrottle();
		this.clearDelayedSyncs();
		this.clearMutationSuppression();
		for (const eventRef of this.eventRefs) {
			this.view.app.workspace.offref(eventRef);
		}
		this.eventRefs.length = 0;
		this.disable();
	}

	sync(): void {
		if (!this.shouldEnable()) {
			this.disconnectObserver();
			this.cleanupRenderedState();
			return;
		}

		if (isNativeMobileChrome(this.doc, Platform.isMobile)) {
			this.disconnectObserver();
			this.cleanupLegacyNavbarState();
			this.syncNativeCreateButton();
			return;
		}

		const navbarEl = this.findNavbar();
		if (navbarEl === null) {
			this.recordDebugInfo("mobile navbar not found");
			if (this.observer !== null) this.disconnectObserver();
			this.cleanupRenderedState();
			this.waitForNavbar();
			return;
		}

		this.stopWaitingForNavbar();
		this.ensureObserver(navbarEl);
		this.beginMutationSuppression();
		try {
			const body = this.doc.body;
			const floating = this.isFloatingNavbar(navbarEl);
			const edgeInsets = this.getChromeEdgeInsets(navbarEl);
			body.addClass(BODY_ACTIVE_CLASS);
			body.toggleClass(BODY_FLOATING_CLASS, floating);
			body.toggleClass(BODY_FIXED_CLASS, !floating);
			navbarEl.addClass(NAVBAR_COMPACT_CLASS);
			navbarEl.toggleClass(NAVBAR_REDUCED_GLASS_CLASS, this.options.isGlassReduced());
			this.syncNavbarPlacement(navbarEl, floating, edgeInsets);

			this.hideNativeActions(navbarEl);
			this.syncSidebarButton(navbarEl);
			this.syncCreateButton(navbarEl, floating, edgeInsets);
		} finally {
			this.endMutationSuppressionSoon();
		}
	}

	private get doc(): Document {
		return this.view.containerEl.doc;
	}

	private get win(): Window {
		return this.view.containerEl.win;
	}

	private shouldEnable(): boolean {
		return this.started && Platform.isMobile && this.options.isActive();
	}

	private queueSyncCycle(): void {
		if (!this.started) {
			return;
		}
		if (this.syncThrottleTimerId !== null) {
			this.pendingTrailingSync = true;
			return;
		}
		this.syncSoon();
		this.scheduleStabilizedSyncs();
		this.syncThrottleTimerId = this.win.setTimeout(() => {
			this.syncThrottleTimerId = null;
			if (!this.pendingTrailingSync) {
				return;
			}
			this.pendingTrailingSync = false;
			this.queueSyncCycle();
		}, SYNC_THROTTLE_MS);
	}

	private syncSoon(): void {
		if (!this.started || this.syncFrameId !== null) {
			return;
		}
		this.syncFrameId = this.win.requestAnimationFrame(() => {
			this.syncFrameId = null;
			this.sync();
		});
	}

	private clearSyncFrame(): void {
		if (this.syncFrameId === null) {
			return;
		}
		this.win.cancelAnimationFrame(this.syncFrameId);
		this.syncFrameId = null;
	}

	private clearSyncThrottle(): void {
		if (this.syncThrottleTimerId !== null) {
			this.win.clearTimeout(this.syncThrottleTimerId);
			this.syncThrottleTimerId = null;
		}
		this.pendingTrailingSync = false;
	}

	private scheduleStabilizedSyncs(): void {
		if (!this.started) {
			return;
		}
		for (const delay of STABILIZED_SYNC_DELAYS) {
			if (this.delayedSyncTimerIds.has(delay)) {
				continue;
			}
			const timerId = this.win.setTimeout(() => {
				this.delayedSyncTimerIds.delete(delay);
				this.syncSoon();
			}, delay);
			this.delayedSyncTimerIds.set(delay, timerId);
		}
	}

	private clearDelayedSyncs(): void {
		for (const timerId of this.delayedSyncTimerIds.values()) {
			this.win.clearTimeout(timerId);
		}
		this.delayedSyncTimerIds.clear();
	}

	private waitForNavbar(): void {
		if (this.navbarWaitObserver !== null) return;
		const MutationObserverConstructor = (this.win as WindowWithMutationObserver).MutationObserver ?? MutationObserver;
		// 稳定同步只执行当前一轮；晚到的宿主节点由 DOM 变化唤醒，不续订定时器。
		const observer = new MutationObserverConstructor(() => {
			if (this.navbarWaitObserver !== observer) return;
			if (!this.shouldEnable()) {
				this.stopWaitingForNavbar();
				return;
			}
			if (this.findNavbar() === null) return;
			this.stopWaitingForNavbar();
			this.queueSyncCycle();
		});
		this.navbarWaitObserver = observer;
		observer.observe(this.doc.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
	}

	private stopWaitingForNavbar(): void {
		this.navbarWaitObserver?.disconnect();
		this.navbarWaitObserver = null;
	}

	private ensureObserver(navbarEl: HTMLElement): void {
		const roots = new Map<HTMLElement, boolean>([[navbarEl, true]]);
		for (const selectorKey of ["topLeftChrome", "topRightChrome", "topChrome"] satisfies MobileNavbarSelectorKey[]) {
			const element = this.findElement(this.doc.body, MOBILE_NAVBAR_SELECTORS[selectorKey]);
			if (element !== null && !roots.has(element)) {
				roots.set(element, false);
			}
		}
		if (this.observer !== null && roots.size === this.observedElements.size
			&& [...roots].every(([element, subtree]) => this.observedElements.get(element) === subtree)) {
			return;
		}
		// 宿主根变化时同时撤销旧注册与引用；同节点兼任角色时保留较强的观察范围。
		this.observer?.disconnect();
		this.observedElements.clear();
		const MutationObserverConstructor = (this.win as WindowWithMutationObserver).MutationObserver ?? MutationObserver;
		const observer = new MutationObserverConstructor((mutations) => {
			if (this.observer === observer) this.handleObservedMutations(mutations);
		});
		this.observer = observer;
		for (const [element, subtree] of roots) {
			observer.observe(element, {
				attributes: true,
				attributeFilter: ["class", "style"],
				childList: subtree,
				subtree,
			});
			this.observedElements.set(element, subtree);
		}
	}

	private handleObservedMutations(mutations: MutationRecord[]): void {
		if (this.suppressMutations) {
			return;
		}
		if (!mutations.some((mutation) => this.shouldHandleMutation(mutation))) {
			return;
		}
		this.queueSyncCycle();
	}

	private shouldHandleMutation(mutation: MutationRecord): boolean {
		const target = mutation.target;
		if (target.instanceOf(HTMLElement) && this.isIgnoredMutationTarget(target)) {
			return false;
		}
		for (const node of Array.from(mutation.addedNodes).concat(Array.from(mutation.removedNodes))) {
			if (node.instanceOf(HTMLElement) && !this.isIgnoredMutationTarget(node)) {
				return true;
			}
		}
		return mutation.type !== "childList";
	}

	private isIgnoredMutationTarget(element: HTMLElement): boolean {
		return (
			element.closest(".knomo-plugin") !== null ||
			element.closest(`.${CREATE_BUTTON_CLASS}`) !== null ||
			element.closest(`.${SIDEBAR_ACTION_CLASS}`) !== null
		);
	}

	private beginMutationSuppression(): void {
		this.suppressMutations = true;
		if (this.mutationSuppressionTimerId !== null) {
			this.win.clearTimeout(this.mutationSuppressionTimerId);
			this.mutationSuppressionTimerId = null;
		}
	}

	private endMutationSuppressionSoon(): void {
		this.mutationSuppressionTimerId = this.win.setTimeout(() => {
			this.mutationSuppressionTimerId = null;
			this.suppressMutations = false;
		}, 0);
	}

	private clearMutationSuppression(): void {
		if (this.mutationSuppressionTimerId !== null) {
			this.win.clearTimeout(this.mutationSuppressionTimerId);
			this.mutationSuppressionTimerId = null;
		}
		this.suppressMutations = false;
	}

	private disconnectObserver(): void {
		this.stopWaitingForNavbar();
		this.observer?.disconnect();
		this.observer = null;
		this.observedElements.clear();
	}

	private disable(): void {
		this.disconnectObserver();
		this.clearDelayedSyncs();
		this.cleanupRenderedState();
	}

	private cleanupLegacyNavbarState(): void {
		this.removeSidebarButton();
		const body = this.doc.body;
		if (!body) return;
		const hasClass = (cls: string) => typeof body.hasClass === "function"
			? body.hasClass(cls)
			: body.classList ? body.classList.contains(cls) : true;
		if (!hasClass(BODY_ACTIVE_CLASS) && !hasClass(BODY_FLOATING_CLASS) && !hasClass(BODY_FIXED_CLASS)) {
			return;
		}
		body.removeClass(BODY_ACTIVE_CLASS);
		body.removeClass(BODY_FLOATING_CLASS);
		body.removeClass(BODY_FIXED_CLASS);
		for (const element of body.findAll(`.${NAVBAR_COMPACT_CLASS}`)) {
			this.clearNavbarStyleProperties(element);
			element.removeClass(NAVBAR_COMPACT_CLASS);
			element.removeClass(NAVBAR_REDUCED_GLASS_CLASS);
		}
		for (const element of body.findAll(`.${NATIVE_HIDDEN_CLASS}`)) {
			element.removeClass(NATIVE_HIDDEN_CLASS);
		}
	}

	private cleanupRenderedState(): void {
		this.removeCreateButton();
		this.cleanupLegacyNavbarState();
	}

	private findNavbar(): HTMLElement | null {
		return this.findElement(this.doc.body, MOBILE_NAVBAR_SELECTORS.navbar);
	}

	private findActionsContainer(navbarEl: HTMLElement): HTMLElement | null {
		return this.findElementIncludingRoot(navbarEl, MOBILE_NAVBAR_SELECTORS.actions);
	}

	private findAction(navbarEl: HTMLElement, key: NavbarActionKey): HTMLElement | null {
		return this.findElement(navbarEl, MOBILE_NAVBAR_SELECTORS[key]);
	}

	private findElement(root: ParentNode, selectors: string[]): HTMLElement | null {
		for (const selector of selectors) {
			const element = root.querySelector(selector);
			if (element?.instanceOf(HTMLElement)) {
				return element;
			}
		}
		return null;
	}

	private findElementIncludingRoot(root: HTMLElement, selectors: string[]): HTMLElement | null {
		for (const selector of selectors) {
			if (root.matches(selector)) {
				return root;
			}
			const element = root.querySelector(selector);
			if (element?.instanceOf(HTMLElement)) {
				return element;
			}
		}
		return null;
	}

	private hideNativeActions(navbarEl: HTMLElement): void {
		for (const key of HIDDEN_NATIVE_ACTIONS) {
			const actionEl = this.findAction(navbarEl, key);
			if (actionEl === null) {
				this.recordDebugInfo(`mobile navbar ${key} action not found`);
				continue;
			}
			actionEl.addClass(NATIVE_HIDDEN_CLASS);
		}
	}

	private syncSidebarButton(navbarEl: HTMLElement): void {
		const actionsEl = this.findActionsContainer(navbarEl);
		if (actionsEl === null) {
			this.recordDebugInfo("mobile navbar actions container not found");
			this.removeSidebarButton();
			return;
		}
		if (this.sidebarButtonEl === null || !this.sidebarButtonEl.isConnected) {
			this.removeSidebarButton();
			this.sidebarButtonEl = actionsEl.createEl("button", {
				cls: `mobile-navbar-action clickable-icon ${SIDEBAR_ACTION_CLASS}`,
				attr: {
					type: "button",
					title: t("mobile.openOrCloseSidebar"),
					"aria-label": t("mobile.openOrCloseSidebar"),
				},
			});
			setIcon(this.sidebarButtonEl, KNOMO_SIDEBAR_MENU_ICON);
			this.sidebarButtonEl.addEventListener("click", this.handleSidebarButtonClick);
		}
		for (const duplicate of this.doc.body.findAll(`.${SIDEBAR_ACTION_CLASS}`)) {
			if (duplicate !== this.sidebarButtonEl) {
				duplicate.remove();
			}
		}
		this.moveSidebarButtonToFirstVisiblePosition(actionsEl, navbarEl);
	}

	private moveSidebarButtonToFirstVisiblePosition(actionsEl: HTMLElement, navbarEl: HTMLElement): void {
		if (this.sidebarButtonEl === null) {
			return;
		}
		const firstRetainedAction = RETAINED_NATIVE_ACTIONS
			.map((key) => this.findAction(navbarEl, key))
			.find((element): element is HTMLElement => element !== null && actionsEl.contains(element)) ?? null;
		if (firstRetainedAction !== null) {
			if (this.sidebarButtonEl.nextSibling !== firstRetainedAction) {
				actionsEl.insertBefore(this.sidebarButtonEl, firstRetainedAction);
			}
			return;
		}
		if (actionsEl.firstChild !== this.sidebarButtonEl) {
			actionsEl.insertBefore(this.sidebarButtonEl, actionsEl.firstChild);
		}
	}

	private removeSidebarButton(): void {
		this.sidebarButtonEl?.removeEventListener("click", this.handleSidebarButtonClick);
		this.sidebarButtonEl?.remove();
		this.sidebarButtonEl = null;
		for (const element of this.doc.body.findAll(`.${SIDEBAR_ACTION_CLASS}`)) {
			element.remove();
		}
	}

	private ensureCreateButton(icon: "plus" | typeof KNOMO_NEW_MEMO_ICON): HTMLButtonElement {
		if (this.createButtonEl === null || !this.createButtonEl.isConnected) {
			this.removeCreateButton();
			this.createButtonEl = this.view.containerEl.createEl("button", {
				cls: CREATE_BUTTON_CLASS,
				attr: {
					type: "button",
					title: t("mobile.newMemo"),
					"aria-label": t("mobile.newMemo"),
				},
			});
			this.createButtonIcon = null;
			this.createButtonEl.addEventListener("click", this.handleCreateButtonClick);
		}
		if (this.createButtonEl.parentElement !== this.view.containerEl) {
			this.view.containerEl.appendChild(this.createButtonEl);
		}
		if (this.createButtonIcon !== icon) {
			setIcon(this.createButtonEl, icon);
			this.createButtonIcon = icon;
		}
		// 仅清理本视图容器内的重复按钮，避免跨视图互相移除。
		for (const duplicate of this.view.containerEl.findAll(`.${CREATE_BUTTON_CLASS}`)) {
			if (duplicate !== this.createButtonEl) {
				duplicate.remove();
			}
		}
		return this.createButtonEl;
	}

	private syncNativeCreateButton(): void {
		const hideByPreference = this.options.isNativeCreateFabHidden?.() === true
			&& supportsCustomNativeBottomNav(this.doc, Platform.isMobile);
		if (hideByPreference) {
			this.removeCreateButton();
			return;
		}
		const button = this.ensureCreateButton(KNOMO_NEW_MEMO_ICON);
		button.toggleClass(CREATE_BUTTON_NATIVE_CLASS, true);
		button.toggleClass(CREATE_BUTTON_NATIVE_BAR_CLASS, hasNativeVerticalBar(this.doc));
		this.clearCreateButtonInlinePlacement(button);
		const hidden = this.options.isComposerOpen();
		button.toggleClass(CREATE_BUTTON_HIDDEN_CLASS, hidden);
		button.setAttr("aria-hidden", hidden ? "true" : "false");
		const visible = !hidden && button.getClientRects().length > 0;
		const occlusion = getMobileContentBottomOcclusion(
			this.view.containerEl.getBoundingClientRect().bottom,
			button.getBoundingClientRect().top,
			visible,
		);
		if (occlusion !== null) {
			this.view.containerEl.setCssProps({ [CREATE_BUTTON_OCCLUSION_VAR]: `${occlusion}px` });
		}
	}

	private clearCreateButtonInlinePlacement(button: HTMLElement): void {
		const styleProps = this.stylePropsByElement.get(button);
		if (styleProps) {
			styleProps.delete(CREATE_BUTTON_RIGHT_VAR);
			styleProps.delete(CREATE_BUTTON_BOTTOM_VAR);
		}
		button.style?.removeProperty?.(CREATE_BUTTON_RIGHT_VAR);
		button.style?.removeProperty?.(CREATE_BUTTON_BOTTOM_VAR);
	}

	private syncCreateButton(navbarEl: HTMLElement, floating: boolean, edgeInsets: ChromeEdgeInsets): void {
		const button = this.ensureCreateButton("plus");
		button.toggleClass(CREATE_BUTTON_NATIVE_CLASS, false);
		button.toggleClass(CREATE_BUTTON_NATIVE_BAR_CLASS, false);
		const hidden = this.options.isComposerOpen();
		button.toggleClass(CREATE_BUTTON_HIDDEN_CLASS, hidden);
		button.setAttr("aria-hidden", hidden ? "true" : "false");
		this.positionCreateButton(navbarEl, floating, edgeInsets, !hidden && button.getClientRects().length > 0);
	}

	private positionCreateButton(
		navbarEl: HTMLElement,
		floating: boolean,
		edgeInsets: ChromeEdgeInsets,
		isCreateButtonVisible: boolean,
	): void {
		if (this.createButtonEl === null) {
			return;
		}
		// 平板的按钮跟随阅读列，不能再假定它位于悬浮导航条右侧的预留位。
		const tablet = this.doc.body.classList.contains("is-tablet") && !this.doc.body.classList.contains("is-phone");
		const bottom = floating && !tablet ? this.getFloatingCreateButtonBottom(navbarEl) : this.getFixedCreateButtonBottom(navbarEl);
		this.setStyleProperty(this.createButtonEl, CREATE_BUTTON_RIGHT_VAR, `${edgeInsets.right}px`);
		this.setStyleProperty(this.createButtonEl, CREATE_BUTTON_BOTTOM_VAR, `${bottom}px`);
		const occlusion = getMobileContentBottomOcclusion(
			this.view.containerEl.getBoundingClientRect().bottom,
			this.createButtonEl.getBoundingClientRect().top,
			isCreateButtonVisible,
		);
		if (occlusion !== null) {
			this.view.containerEl.setCssProps({ [CREATE_BUTTON_OCCLUSION_VAR]: `${occlusion}px` });
		}
	}

	private getFloatingCreateButtonBottom(navbarEl: HTMLElement): number {
		const rect = navbarEl.getBoundingClientRect();
		if (this.isBottomNavbarRect(rect)) {
			const centerY = rect.top + rect.height / 2;
			const bottom = Math.round(this.win.innerHeight - centerY - CREATE_BUTTON_SIZE / 2);
			if (this.isUsableCreateButtonBottom(bottom)) {
				this.stableFloatingCreateButtonBottom = bottom;
			}
		}
		return this.stableFloatingCreateButtonBottom;
	}

	private getFixedCreateButtonBottom(navbarEl: HTMLElement): number {
		const rect = navbarEl.getBoundingClientRect();
		if (this.isBottomNavbarRect(rect)) {
			const bottom = Math.round(this.win.innerHeight - rect.top + CREATE_BUTTON_GAP);
			if (this.isUsableCreateButtonBottom(bottom)) {
				this.stableFixedCreateButtonBottom = bottom;
			}
		}
		return this.stableFixedCreateButtonBottom;
	}

	private isBottomNavbarRect(rect: DOMRect): boolean {
		return (
			rect.width > 0 &&
			rect.height > 0 &&
			rect.top > this.win.innerHeight * 0.55 &&
			rect.bottom <= this.win.innerHeight + 24 &&
			rect.left >= -24 &&
			rect.right <= this.win.innerWidth + 24
		);
	}

	private isUsableCreateButtonBottom(bottom: number): boolean {
		return Number.isFinite(bottom) && bottom >= CHROME_EDGE_FALLBACK_INSET && bottom <= this.win.innerHeight / 2;
	}

	private syncNavbarPlacement(navbarEl: HTMLElement, floating: boolean, edgeInsets: ChromeEdgeInsets): void {
		if (!floating) {
			this.clearNavbarStyleProperties(navbarEl);
			return;
		}
		this.setStyleProperty(navbarEl, NAVBAR_EDGE_LEFT_VAR, `${edgeInsets.left}px`);
		this.setStyleProperty(
			navbarEl,
			NAVBAR_RESERVED_RIGHT_VAR,
			`${edgeInsets.right + CREATE_BUTTON_SIZE + MIN_COLLISION_GAP}px`,
		);
	}

	private getChromeEdgeInsets(navbarEl: HTMLElement): ChromeEdgeInsets {
		const measuredEdgeInsets = this.measureChromeEdgeInsets(navbarEl);
		if (measuredEdgeInsets !== null) {
			this.stableEdgeInsets = measuredEdgeInsets;
		}
		return this.stableEdgeInsets;
	}

	private measureChromeEdgeInsets(navbarEl: HTMLElement): ChromeEdgeInsets | null {
		const leftInset = this.measureChromeInset(MOBILE_NAVBAR_SELECTORS.topLeftChrome, "left");
		const rightInset = this.measureChromeInset(MOBILE_NAVBAR_SELECTORS.topRightChrome, "right");
		if (leftInset !== null || rightInset !== null) {
			return {
				left: leftInset ?? this.stableEdgeInsets.left,
				right: rightInset ?? this.stableEdgeInsets.right,
			};
		}

		const topChromeEl = this.findElement(this.doc.body, MOBILE_NAVBAR_SELECTORS.topChrome);
		const topChromeRect = topChromeEl?.getBoundingClientRect();
		if (topChromeRect !== undefined && this.isUsableChromeRect(topChromeRect)) {
			const topChromeLeftInset = Math.round(topChromeRect.left);
			const topChromeRightInset = Math.round(this.win.innerWidth - topChromeRect.right);
			if (this.isUsableChromeInset(topChromeLeftInset) && this.isUsableChromeInset(topChromeRightInset)) {
				return {
					left: topChromeLeftInset,
					right: topChromeRightInset,
				};
			}
		}

		const navbarRect = navbarEl.getBoundingClientRect();
		if (this.isUsableChromeRect(navbarRect)) {
			const navbarLeftInset = Math.round(navbarRect.left);
			if (this.isUsableChromeInset(navbarLeftInset)) {
				return {
					left: navbarLeftInset,
					right: this.stableEdgeInsets.right,
				};
			}
		}

		return null;
	}

	private measureChromeInset(selectors: string[], side: "left" | "right"): number | null {
		const element = this.findElement(this.doc.body, selectors);
		const rect = element?.getBoundingClientRect();
		if (rect === undefined || !this.isUsableChromeRect(rect)) {
			return null;
		}
		const inset = side === "left" ? Math.round(rect.left) : Math.round(this.win.innerWidth - rect.right);
		if (!this.isUsableChromeInset(inset)) {
			return null;
		}
		return inset;
	}

	private isUsableChromeRect(rect: DOMRect): boolean {
		return (
			rect.width > 0 &&
			rect.height > 0 &&
			rect.top >= -24 &&
			rect.top < this.win.innerHeight / 2 &&
			rect.left >= 0 &&
			rect.right <= this.win.innerWidth
		);
	}

	private isUsableChromeInset(inset: number): boolean {
		return (
			Number.isFinite(inset) &&
			inset >= CHROME_EDGE_FALLBACK_INSET &&
			inset <= Math.min(CHROME_EDGE_MAX_INSET, this.win.innerWidth / 4)
		);
	}

	private setStyleProperty(element: HTMLElement, name: string, value: string): void {
		const styleProps = this.stylePropsByElement.get(element) ?? new Map<string, string>();
		if (styleProps.get(name) === value) {
			return;
		}
		styleProps.set(name, value);
		this.stylePropsByElement.set(element, styleProps);
		element.setCssProps({ [name]: value });
	}

	private clearNavbarStyleProperties(element: HTMLElement): void {
		this.stylePropsByElement.delete(element);
		element.setCssProps({
			[NAVBAR_EDGE_LEFT_VAR]: NAVBAR_EDGE_LEFT_DEFAULT,
			[NAVBAR_RESERVED_RIGHT_VAR]: NAVBAR_RESERVED_RIGHT_DEFAULT,
		});
	}

	private removeCreateButton(): void {
		this.createButtonEl?.removeEventListener("click", this.handleCreateButtonClick);
		this.createButtonEl?.remove();
		this.createButtonEl = null;
		this.createButtonIcon = null;
		const existing = typeof this.view.containerEl?.findAll === "function"
			? this.view.containerEl.findAll(`.${CREATE_BUTTON_CLASS}`)
			: Array.from(this.view.containerEl?.querySelectorAll?.(`.${CREATE_BUTTON_CLASS}`) ?? []);
		for (const element of existing) {
			element.remove();
		}
		this.view.containerEl?.setCssProps?.({ [CREATE_BUTTON_OCCLUSION_VAR]: "0px" });
	}

	private isFloatingNavbar(navbarEl: HTMLElement): boolean {
		return this.doc.body.hasClass("is-floating-nav") || navbarEl.hasClass("is-floating-nav");
	}

	private readonly handleSidebarButtonClick = (event: MouseEvent): void => {
		event.preventDefault();
		event.stopPropagation();
		this.options.toggleSidebar();
		this.queueSyncCycle();
	};

	private readonly handleCreateButtonClick = (event: MouseEvent): void => {
		event.preventDefault();
		event.stopPropagation();
		if (this.options.isActive() && event.currentTarget === this.createButtonEl) this.options.openComposer(this.createButtonEl ?? undefined);
		this.queueSyncCycle();
	};

	private recordDebugInfo(message: string): void {
		this.debugMessages.add(message);
	}

	static cleanupDocument(doc: Document): void {
		const body = doc.body;
		body.removeClass(BODY_ACTIVE_CLASS);
		body.removeClass(BODY_FLOATING_CLASS);
		body.removeClass(BODY_FIXED_CLASS);
		for (const element of body.findAll(`.${SIDEBAR_ACTION_CLASS}, .${CREATE_BUTTON_CLASS}`)) {
			element.remove();
		}
		for (const element of body.findAll(`.${NAVBAR_COMPACT_CLASS}`)) {
			element.setCssProps({
				[NAVBAR_EDGE_LEFT_VAR]: NAVBAR_EDGE_LEFT_DEFAULT,
				[NAVBAR_RESERVED_RIGHT_VAR]: NAVBAR_RESERVED_RIGHT_DEFAULT,
			});
			element.removeClass(NAVBAR_COMPACT_CLASS);
			element.removeClass(NAVBAR_REDUCED_GLASS_CLASS);
		}
		for (const element of body.findAll(`.${NATIVE_HIDDEN_CLASS}`)) {
			element.removeClass(NATIVE_HIDDEN_CLASS);
		}
	}
}
