import { MobileComposerHeight } from "./MobileComposerHeight";
import { MobileComposerMotion } from "./MobileComposerMotion";
import { prefersReducedPopupMotion, waitForPopupTransitions } from "./popupTransition";
import type { LayoutMode } from "./KnomoLayout";
import {
	attachMobileComposerLayer,
	clearMobileComposerLayerState,
	createMobileComposerLayer,
	isComposerInMobileLayer,
	moveComposerToMobileLayer,
	restoreComposerFromMobileLayer,
} from "./MobileComposerLayer";
import {
	calculateMobileComposerDockTop,
	calculateMobileComposerDockOffset,
	calculateMobileComposerMeasurements,
	calculateMobileKeyboardMetrics,
	type MobileComposerDockTop,
} from "./mobileComposerMetrics";
import { getMobileNativeEnvironment, getMobileNativeTopGuard } from "./MobileNativeEnvironment";

const MOBILE_COMPOSER_TOP_GUARD = 52;
const MOBILE_COMPOSER_TOOLBAR_KEYBOARD_GAP = 4;
const MOBILE_KEYBOARD_DOCK_STABLE_DELTA = 1;
const MOBILE_KEYBOARD_DOCK_SETTLE_DELAY = 120;
const MOBILE_KEYBOARD_DISMISS_FALLBACK_DELAY = 520;
const MOBILE_KEYBOARD_DISMISS_STABLE_FRAMES = 2;
const MOBILE_KEYBOARD_VIEWPORT_FALLBACK_DELAY = 80;

interface VirtualKeyboardLike extends EventTarget {
	boundingRect?: DOMRectReadOnly;
	overlaysContent?: boolean;
}

interface NavigatorWithVirtualKeyboard extends Navigator {
	virtualKeyboard?: VirtualKeyboardLike;
}

interface CapacitorKeyboardEventLike extends Event {
	keyboardHeight?: unknown;
	detail?: {
		keyboardHeight?: unknown;
	};
}

type MobileComposerToolbarAnchorSource = "button-row" | "toolbar-wrapper" | "unknown";
type MobileKeyboardDismissSource = "capacitor" | "virtual-keyboard" | "visual-viewport";

interface MobileKeyboardDismissSample {
	windowHeight: number;
	viewportOffsetTop: number;
	viewportHeight: number;
	keyboardHeight: number;
	bottomOffset: number;
}

interface MobileKeyboardDismissRequest {
	callback: () => void;
	source: MobileKeyboardDismissSource;
	startDidHideRevision: number;
	frameId: number | null;
	fallbackTimerId: number;
	lastSample: MobileKeyboardDismissSample | null;
	stableFrames: number;
}

export type MobileComposerPhase = "closed" | "opening" | "focusing" | "open" | "closing";
export type MobileComposerLayoutMode = LayoutMode;

export interface MobileComposerControllerOptions {
	getWindow: () => Window;
	getDocument: () => Document;
	getContainerEl: () => HTMLElement;
	getRootEl: () => HTMLElement | null;
	getComposerEl: () => HTMLElement | null;
	getInputEl: () => HTMLElement | null;
	renderHeightIcon?: (button: HTMLElement, expanded: boolean) => void;
	heightLabels?: { expand: string; restore: string; full: string; close: string };
	isOriginCurrent?: () => boolean;
	canDragClose?: () => boolean;
	canChangeHeight?: () => boolean;
	onGeometryChange?: () => void;
	captureFocusContext?: () => (() => boolean);
	getComposerBarEl: () => HTMLElement | null;
	getReferencePreviewEl: () => HTMLElement | null;
	getLayout: () => MobileComposerLayoutMode;
	isComposerOpen: () => boolean;
	setComposerOpen: (open: boolean) => void;
	registerBackdropClick: (element: HTMLElement, handler: (event: MouseEvent) => void) => void;
	closeComposerKeepingDraft: () => void;
	focusInputNow: (shouldResize?: boolean, shouldQueueViewport?: boolean, moveToEnd?: boolean) => void;
	resizeInput: () => void;
	syncRootState: () => void;
	syncComposerMode: () => void;
	updateSendButtonState: () => void;
	updateCancelEditButtonState: () => void;
	onClosed?: () => void;
	onClosing?: () => void;
	onKeyboardTrackingChange?: (busy: boolean) => void;
}

export class MobileComposerController {
	private mobileVisualViewport: VisualViewport | null = null;
	private mobileVisualViewportHandler: (() => void) | null = null;
	private mobileVirtualKeyboard: VirtualKeyboardLike | null = null;
	private mobileVirtualKeyboardHandler: (() => void) | null = null;
	private mobileVirtualKeyboardPreviousOverlaysContent: boolean | null = null;
	private mobileCapacitorKeyboardShowHandler: ((event: Event) => void) | null = null;
	private mobileCapacitorKeyboardHideHandler: ((event: Event) => void) | null = null;
	private mobileCapacitorKeyboardHeight: number | null = null;
	private mobileCapacitorKeyboardDidHideRevision = 0;
	private height?: MobileComposerHeight;
	private motion?: MobileComposerMotion;

	getDraftScroll(): number | undefined { return this.height?.draftScroll; }

	interruptHeightGesture(): void { this.height?.interrupt(); }

	freezeBeforeReplacement(): void {
		this.interruptHeightGesture();
		if (this.options.isComposerOpen()) this.motion?.freeze();
	}

	private viewportWidth = 0;
	private keyboardEpoch = 0;
	private ignorePreviousKeyboardHide = false;
	private mobileKeyboardDismissRequest: MobileKeyboardDismissRequest | null = null;
	private mobileComposerFocusFrameId: number | null = null;
	private mobileComposerOpenSyncFrameId: number | null = null;
	private mobileComposerResizeFrameId: number | null = null;
	private mobileKeyboardDockFrameId: number | null = null;
	private mobileKeyboardDockStopTimerId: number | null = null;
	private mobileKeyboardViewportFallbackTimerId: number | null = null;
	private mobileToolbarAnchorFrameId: number | null = null;
	private mobileWindowResizeHandler: (() => void) | null = null;
	private mobileOrientationChangeHandler: (() => void) | null = null;
	private mobileComposerPhase: MobileComposerPhase = "closed";
	private mobileKeyboardHeight = 0;
	private mobileComposerDockTop: number | null = null;
	private mobileComposerDockSource: MobileComposerDockTop["source"] = "fallback";
	private mobileComposerLayerBottom: number | null = null;
	private mobileComposerViewportBaselineHeight: number | null = null;
	private mobileComposerInputMaxHeight: number | null = null;
	private closeRound = 0;
	private cancelExitTransition: (() => void) | null = null;
	private mobileComposerBackdropEl: HTMLElement | null = null;
	private mobileComposerLayerEl: HTMLElement | null = null;
	private mobileComposerContentEl: HTMLElement | null = null;
	private mobileComposerHomeEl: HTMLElement | null = null;
	private mobileComposerNextSibling: ChildNode | null = null;
	private mobileComposerBottomOffset = 0;
	private mobileComposerToolbarAnchorInset: number | null = null;
	private mobileComposerToolbarAnchorBottom: number | null = null;
	private mobileComposerToolbarAnchorSource: MobileComposerToolbarAnchorSource = "unknown";
	private mobileComposerToolbarWrapperBottom: number | null = null;
	private mobileComposerPrepared = false;
	private keyboardTracking = false;

	constructor(private readonly options: MobileComposerControllerOptions) {}

	isKeyboardOpen(): boolean {
		return this.mobileKeyboardHeight > 0;
	}

	getPhase(): MobileComposerPhase {
		return this.mobileComposerPhase;
	}

	getMaxInputHeight(): number {
		if (this.options.getLayout() === "mobile" && this.mobileComposerInputMaxHeight !== null) {
			return this.mobileComposerInputMaxHeight;
		}
		return this.updateMeasurements();
	}

	prepare(): void {
		if (this.options.getLayout() !== "mobile") {
			return;
		}
		this.mobileComposerPrepared = true;
		this.ensureLayer();
		this.clearLayerState();
		this.initializeBaseMetrics();
		this.updateMeasurements();
		this.options.resizeInput();
		this.updateToolbarAnchorInset();
	}

	prepareDesktopOpen(): void {
		this.clearCloseTimer();
		this.mobileComposerPhase = "closed";
	}

	resetInactiveState(): void {
		this.cancelKeyboardDismissRequest();
		this.clearFocus();
		this.clearOpenSyncFrame();
		this.clearResizeFrame();
		this.clearCloseTimer();
		this.mobileComposerPhase = "closed";
		this.stopViewportTracking();
		this.clearLayerState();
	}

	dispose(): void {
		this.cancelKeyboardDismissRequest();
		this.clearFocus();
		this.clearOpenSyncFrame();
		this.clearResizeFrame();
		this.stopKeyboardDockTracking();
		this.clearKeyboardViewportFallback();
		this.clearToolbarAnchorFrame();
		this.clearCloseTimer();
		this.stopViewportTracking();
		this.removeLayer();
		this.mobileComposerPhase = "closed";
		this.setKeyboardTracking(false);
	}

	isLayered(): boolean {
		return isComposerInMobileLayer(this.options.getComposerEl(), this.mobileComposerContentEl);
	}

	getLayerEl(): HTMLElement | null {
		return this.mobileComposerLayerEl;
	}

	syncViewportTracking(): void {
		const shouldTrackMobileViewport = this.options.getLayout() === "mobile"
			&& this.options.isComposerOpen()
			&& (this.mobileComposerPhase === "opening" || this.mobileComposerPhase === "focusing" || this.mobileComposerPhase === "open");
		if (shouldTrackMobileViewport) {
			this.startViewportTracking();
			return;
		}
		if (this.mobileComposerPhase !== "closing") {
			this.stopViewportTracking();
		}
	}

	syncLayer(): void {
		if (this.mobileComposerPrepared && this.options.getLayout() === "mobile") {
			this.ensureLayer();
			return;
		}
		const shouldShow = this.options.getLayout() === "mobile" && this.options.isComposerOpen();
		if (shouldShow) {
			if (this.mobileComposerPhase === "closing") {
				return;
			}
			this.ensureLayer();
			return;
		}
		if (this.mobileComposerPhase !== "closing") {
			this.detachLayer();
		}
	}

	open(button?: HTMLElement, changedTarget = false): void {
		if (changedTarget) this.motion?.reset();
		if (this.options.isComposerOpen() && (this.mobileComposerPhase === "focusing" || this.mobileComposerPhase === "open")) {
			this.cancelKeyboardDismissRequest();
			this.clearFocus();
			this.options.focusInputNow(false, false, false);
			this.queueViewportUpdate();
			this.scheduleOpenRootSync();
			return;
		}
		const win = this.options.getWindow();
		const reopening = this.mobileComposerPhase === "closing";
		const moveToEnd = this.options.getLayout() === "mobile" && !this.options.isComposerOpen();
		this.cancelKeyboardDismissRequest();
		if (this.options.getLayout() === "mobile") this.setKeyboardTracking(true);
		this.clearCloseTimer();
		this.clearFocus();
		this.clearOpenSyncFrame();
		this.options.setComposerOpen(true);
		this.mobileComposerPhase = "opening";
		this.ensureLayer();
		this.mobileComposerLayerEl?.toggleClass("is-active", true);
		this.mobileComposerLayerEl?.setAttr("aria-hidden", "false");
		if (this.mobileComposerLayerEl) this.mobileComposerLayerEl.inert = false;
		this.mobileComposerLayerEl?.toggleClass("is-reduced-motion", prefersReducedPopupMotion(win));
		if (reopening) this.motion?.resume();
		// 平板新建按钮可位于限宽面板外，使用底部入场，避免按窗口原点裁切。
		else this.motion?.start(this.options.getRootEl()?.hasClass("is-tablet-pane") ? undefined : button);
		this.height?.observe();
		this.mobileComposerLayerEl?.toggleClass("is-open", false);
		this.mobileComposerLayerEl?.toggleClass("is-closing", false);
		this.mobileComposerLayerEl?.removeAttribute("data-close-stage");
		if (this.mobileComposerContentEl) this.mobileComposerContentEl.inert = false;
		this.viewportWidth = win.innerWidth;
		this.keyboardEpoch = win.performance.now();
		this.ignorePreviousKeyboardHide = reopening;
		this.mobileCapacitorKeyboardHeight = null;
		if (!reopening) {
			this.mobileComposerViewportBaselineHeight = win.innerHeight;
			this.mobileComposerDockTop = win.innerHeight;
			this.mobileComposerDockSource = "fallback";
			this.mobileComposerLayerBottom = null;
			this.mobileKeyboardHeight = 0;
			this.setKeyboardMetrics(0);
			this.setComposerBottomOffset(0);
			// 先测量本轮工具栏；关闭会清空锚点，准备后的字号和模式也可能变化。
			this.updateMeasurements();
			this.options.resizeInput();
			this.updateToolbarAnchorInset();
		}
		this.mobileComposerPhase = "focusing";
		this.startViewportTracking();
		this.scheduleKeyboardViewportFallback();
		// 透明面板中的编辑器仍可同步聚焦，键盘停靠位置由后续采样决定。
		this.options.focusInputNow(false, false, moveToEnd);
		if (reopening || button || prefersReducedPopupMotion(win)) this.revealMobileComposer();
		this.queueViewportUpdate();
		this.scheduleOpenRootSync();
	}

	closeKeepingDraft(): void {
		if (this.mobileComposerPhase === "closing" || this.mobileComposerPhase === "closed") return;
		this.cancelKeyboardDismissRequest();
		this.clearFocus();
		this.clearOpenSyncFrame();
		this.clearCloseTimer();
		const round = this.closeRound;
		this.interruptHeightGesture();
		this.motion?.pauseEntry();
		this.mobileComposerPhase = "closing";
		this.setKeyboardTracking(true);
		this.clearKeyboardViewportFallback();
		if (!this.mobileKeyboardHeight && !this.mobileCapacitorKeyboardHeight && !this.mobileComposerBottomOffset
			&& !prefersReducedPopupMotion(this.options.getWindow())) {
			this.motion?.returnToButton(this.options.isOriginCurrent ?? (() => true));
		}
		this.mobileComposerLayerEl?.toggleClass("is-closing", true);
		this.mobileComposerLayerEl?.setAttr("data-close-stage", "exit");
		// 先取消未完成动作，保留编辑器实例、文本与选区。
		this.options.onClosing?.();
		this.options.getInputEl()?.blur();
		if (this.mobileComposerContentEl) this.mobileComposerContentEl.inert = true;
		// 键盘收起与面板、蒙版退场并行，旧键盘事件不能再改写退场位置。
		this.finishClosingWithExitAnimation(round);
	}

	focusInputSoon(): void {
		this.clearFocus();
		if (this.options.getLayout() !== "mobile") {
			this.options.focusInputNow();
			return;
		}
		const current = this.options.getInputEl();
		const valid = this.options.captureFocusContext?.();
		this.mobileComposerFocusFrameId = this.options.getWindow().requestAnimationFrame(() => {
			this.mobileComposerFocusFrameId = null;
			if (this.options.getInputEl() !== current || (valid && !valid())) return;
			const inputEl = this.options.getInputEl();
			if (inputEl !== null && this.options.getDocument().activeElement !== inputEl) {
				this.options.focusInputNow();
			} else {
				this.queueViewportUpdate();
			}
		});
	}

	handleInputFocus(): boolean {
		if (this.options.getLayout() !== "mobile") {
			return true;
		}
		this.queueViewportUpdate();
		return this.mobileComposerPhase !== "opening" && this.mobileComposerPhase !== "focusing";
	}

	handleInputBlur(): boolean {
		if (this.options.getLayout() !== "mobile") {
			return true;
		}
		if (this.mobileComposerPhase === "closing") {
			return false;
		}
		this.queueViewportUpdate();
		return true;
	}

	waitForKeyboardDismissal(callback: () => void): () => void {
		this.cancelKeyboardDismissRequest();
		if (this.options.getLayout() !== "mobile" || !this.options.isComposerOpen()) {
			callback();
			return () => undefined;
		}
		const win = this.options.getWindow();
		const virtualKeyboardHeight = this.getVirtualKeyboard(win)?.boundingRect?.height ?? 0;
		const source: MobileKeyboardDismissSource = (this.mobileCapacitorKeyboardHeight ?? 0) > 0
			? "capacitor"
			: virtualKeyboardHeight > 0
				? "virtual-keyboard"
				: "visual-viewport";
		const request: MobileKeyboardDismissRequest = {
			callback,
			source,
			startDidHideRevision: this.mobileCapacitorKeyboardDidHideRevision,
			frameId: null,
			fallbackTimerId: win.setTimeout(() => this.finishKeyboardDismissRequest(request), MOBILE_KEYBOARD_DISMISS_FALLBACK_DELAY),
			lastSample: null,
			stableFrames: 0,
		};
		this.mobileKeyboardDismissRequest = request;
		this.scheduleKeyboardDismissCheck(request);
		this.queueViewportUpdate();
		return () => {
			if (this.mobileKeyboardDismissRequest === request) {
				this.cancelKeyboardDismissRequest();
			}
		};
	}

	startViewportTracking(): void {
		if (this.options.getRootEl() === null) {
			return;
		}
		const win = this.options.getWindow();
		if (this.mobileWindowResizeHandler === null) {
			this.mobileWindowResizeHandler = () => {
				if (this.viewportWidth !== win.innerWidth || win.innerHeight > (this.mobileComposerViewportBaselineHeight ?? 0)) {
					this.handleViewportOrientationChange();
				} else this.queueViewportUpdate();
			};
			win.addEventListener("resize", this.mobileWindowResizeHandler);
		}
		if (this.mobileOrientationChangeHandler === null) {
			this.mobileOrientationChangeHandler = () => this.handleViewportOrientationChange();
			win.addEventListener("orientationchange", this.mobileOrientationChangeHandler);
		}
		this.startCapacitorKeyboardTracking(win);
		const virtualKeyboard = this.getVirtualKeyboard(win);
		if (virtualKeyboard !== null && this.mobileVirtualKeyboardHandler === null) {
			this.mobileVirtualKeyboard = virtualKeyboard;
			this.enableVirtualKeyboardOverlay(virtualKeyboard);
			this.mobileVirtualKeyboardHandler = () => this.queueViewportUpdate();
			virtualKeyboard.addEventListener("geometrychange", this.mobileVirtualKeyboardHandler);
		}
		const viewport = win.visualViewport;
		if (viewport === undefined || viewport === null) {
			return;
		}
		if (this.mobileVisualViewportHandler === null) {
			this.mobileVisualViewport = viewport;
			this.mobileVisualViewportHandler = () => this.queueViewportUpdate();
			viewport.addEventListener("resize", this.mobileVisualViewportHandler);
			viewport.addEventListener("scroll", this.mobileVisualViewportHandler);
		}
	}

	stopViewportTracking(clearMetrics = true): void {
		const hasTracking = this.mobileVisualViewport !== null || this.mobileVirtualKeyboard !== null
			|| this.mobileVirtualKeyboardPreviousOverlaysContent !== null
			|| this.mobileWindowResizeHandler !== null || this.mobileOrientationChangeHandler !== null
			|| this.mobileCapacitorKeyboardShowHandler !== null || this.mobileCapacitorKeyboardHideHandler !== null
			|| this.mobileKeyboardDockFrameId !== null || this.mobileKeyboardDockStopTimerId !== null
			|| this.mobileKeyboardViewportFallbackTimerId !== null || this.mobileToolbarAnchorFrameId !== null
			|| this.keyboardTracking;
		const hasMetrics = this.mobileKeyboardHeight !== 0 || this.mobileComposerBottomOffset !== 0
			|| this.mobileComposerViewportBaselineHeight !== null || this.mobileComposerDockTop !== null
			|| this.mobileComposerDockSource !== "fallback" || this.mobileComposerLayerBottom !== null
			|| this.mobileCapacitorKeyboardHeight !== null || this.mobileComposerToolbarAnchorInset !== null
			|| this.mobileComposerToolbarAnchorBottom !== null || this.mobileComposerToolbarAnchorSource !== "unknown"
			|| this.mobileComposerToolbarWrapperBottom !== null;
		// 稳定停止时不重复清理或测量；实际布局变化由既有布局和输入入口更新。
		if (!hasTracking && (!clearMetrics || !hasMetrics)) return;
		const win = this.options.getWindow();
		if (this.mobileVisualViewport !== null && this.mobileVisualViewportHandler !== null) {
			this.mobileVisualViewport.removeEventListener("resize", this.mobileVisualViewportHandler);
			this.mobileVisualViewport.removeEventListener("scroll", this.mobileVisualViewportHandler);
		}
		this.restoreVirtualKeyboardOverlay();
		if (this.mobileVirtualKeyboard !== null && this.mobileVirtualKeyboardHandler !== null) {
			this.mobileVirtualKeyboard.removeEventListener("geometrychange", this.mobileVirtualKeyboardHandler);
		}
		if (this.mobileWindowResizeHandler !== null) {
			win.removeEventListener("resize", this.mobileWindowResizeHandler);
		}
		if (this.mobileOrientationChangeHandler !== null) {
			win.removeEventListener("orientationchange", this.mobileOrientationChangeHandler);
		}
		this.stopCapacitorKeyboardTracking(win);
		this.mobileVisualViewport = null;
		this.mobileVisualViewportHandler = null;
		this.mobileVirtualKeyboard = null;
		this.mobileVirtualKeyboardHandler = null;
		this.mobileWindowResizeHandler = null;
		this.mobileOrientationChangeHandler = null;
		this.stopKeyboardDockTracking();
		this.clearKeyboardViewportFallback();
		this.clearToolbarAnchorFrame();
		if (clearMetrics) {
			this.clearKeyboardMetrics();
		}
	}

	scheduleResize(): void {
		if (this.mobileComposerPhase === "closing") return;
		if (this.mobileComposerResizeFrameId !== null) {
			return;
		}
		this.mobileComposerResizeFrameId = this.options.getWindow().requestAnimationFrame(() => {
			this.mobileComposerResizeFrameId = null;
			this.updateMeasurements();
			this.options.resizeInput();
			this.scheduleToolbarAnchorRefresh();
		});
	}

	clearFocus(): void {
		const win = this.options.getWindow();
		if (this.mobileComposerFocusFrameId !== null) {
			win.cancelAnimationFrame(this.mobileComposerFocusFrameId);
			this.mobileComposerFocusFrameId = null;
		}
	}

	private clearOpenSyncFrame(): void {
		if (this.mobileComposerOpenSyncFrameId === null) {
			return;
		}
		this.options.getWindow().cancelAnimationFrame(this.mobileComposerOpenSyncFrameId);
		this.mobileComposerOpenSyncFrameId = null;
	}

	clearResizeFrame(): void {
		if (this.mobileComposerResizeFrameId === null) {
			return;
		}
		this.options.getWindow().cancelAnimationFrame(this.mobileComposerResizeFrameId);
		this.mobileComposerResizeFrameId = null;
	}

	clearCloseTimer(): void {
		this.closeRound += 1;
		this.cancelExitTransition?.();
		this.cancelExitTransition = null;
	}

	queueViewportUpdate(): void {
		if (this.mobileComposerPhase === "closing") return;
		this.startKeyboardDockTracking();
	}

	private scheduleKeyboardDismissCheck(request: MobileKeyboardDismissRequest): void {
		if (this.mobileKeyboardDismissRequest !== request || request.frameId !== null) {
			return;
		}
		request.frameId = this.options.getWindow().requestAnimationFrame(() => {
			request.frameId = null;
			if (this.mobileKeyboardDismissRequest !== request) {
				return;
			}
			const sample = this.getKeyboardDismissSample();
			request.stableFrames = this.isSameKeyboardDismissSample(request.lastSample, sample)
				? request.stableFrames + 1
				: 0;
			request.lastSample = sample;
			if (request.stableFrames >= MOBILE_KEYBOARD_DISMISS_STABLE_FRAMES && this.isKeyboardDismissed(request, sample)) {
				this.finishKeyboardDismissRequest(request);
				return;
			}
			this.scheduleKeyboardDismissCheck(request);
		});
	}

	private getKeyboardDismissSample(): MobileKeyboardDismissSample {
		const win = this.options.getWindow();
		const viewport = this.mobileVisualViewport ?? win.visualViewport;
		return {
			windowHeight: win.innerHeight,
			viewportOffsetTop: viewport?.offsetTop ?? 0,
			viewportHeight: viewport?.height ?? win.innerHeight,
			keyboardHeight: this.mobileKeyboardHeight,
			bottomOffset: this.mobileComposerBottomOffset,
		};
	}

	private isSameKeyboardDismissSample(
		previous: MobileKeyboardDismissSample | null,
		next: MobileKeyboardDismissSample,
	): boolean {
		if (previous === null) {
			return false;
		}
		return Math.abs(previous.windowHeight - next.windowHeight) <= MOBILE_KEYBOARD_DOCK_STABLE_DELTA
			&& Math.abs(previous.viewportOffsetTop - next.viewportOffsetTop) <= MOBILE_KEYBOARD_DOCK_STABLE_DELTA
			&& Math.abs(previous.viewportHeight - next.viewportHeight) <= MOBILE_KEYBOARD_DOCK_STABLE_DELTA
			&& Math.abs(previous.keyboardHeight - next.keyboardHeight) <= MOBILE_KEYBOARD_DOCK_STABLE_DELTA
			&& Math.abs(previous.bottomOffset - next.bottomOffset) <= MOBILE_KEYBOARD_DOCK_STABLE_DELTA;
	}

	private isKeyboardDismissed(
		request: MobileKeyboardDismissRequest,
		sample: MobileKeyboardDismissSample,
	): boolean {
		if (Math.abs(sample.keyboardHeight) > MOBILE_KEYBOARD_DOCK_STABLE_DELTA
			|| Math.abs(sample.bottomOffset) > MOBILE_KEYBOARD_DOCK_STABLE_DELTA) {
			return false;
		}
		if (request.source === "capacitor") {
			return this.mobileCapacitorKeyboardDidHideRevision > request.startDidHideRevision;
		}
		if (request.source === "virtual-keyboard") {
			return (this.getVirtualKeyboard(this.options.getWindow())?.boundingRect?.height ?? 0)
				<= MOBILE_KEYBOARD_DOCK_STABLE_DELTA;
		}
		const baselineHeight = this.mobileComposerViewportBaselineHeight ?? sample.windowHeight;
		return sample.viewportOffsetTop + sample.viewportHeight >= baselineHeight - MOBILE_KEYBOARD_DOCK_STABLE_DELTA;
	}

	private finishKeyboardDismissRequest(request: MobileKeyboardDismissRequest): void {
		if (this.mobileKeyboardDismissRequest !== request) {
			return;
		}
		this.cancelKeyboardDismissRequest();
		if (this.options.getLayout() === "mobile" && this.options.isComposerOpen()) {
			request.callback();
		}
	}

	private cancelKeyboardDismissRequest(): void {
		const request = this.mobileKeyboardDismissRequest;
		if (request === null) {
			return;
		}
		const win = this.options.getWindow();
		if (request.frameId !== null) {
			win.cancelAnimationFrame(request.frameId);
		}
		win.clearTimeout(request.fallbackTimerId);
		this.mobileKeyboardDismissRequest = null;
	}

	private initializeBaseMetrics(): void {
		this.setKeyboardMetrics(0);
		this.setComposerBottomOffset(0);
	}

	private scheduleOpenRootSync(): void {
		this.clearOpenSyncFrame();
		const win = this.options.getWindow();
		this.mobileComposerOpenSyncFrameId = win.requestAnimationFrame(() => {
			this.mobileComposerOpenSyncFrameId = win.requestAnimationFrame(() => {
				this.mobileComposerOpenSyncFrameId = null;
				if (this.options.getLayout() !== "mobile" || !this.options.isComposerOpen()) {
					return;
				}
				this.options.syncRootState();
			});
		});
	}

	private scheduleKeyboardViewportFallback(): void {
		this.clearKeyboardViewportFallback();
		this.mobileKeyboardViewportFallbackTimerId = this.options.getWindow().setTimeout(() => {
			this.mobileKeyboardViewportFallbackTimerId = null;
			if (this.options.getLayout() === "mobile" && this.options.isComposerOpen()) {
				this.queueViewportUpdate();
			}
		}, MOBILE_KEYBOARD_VIEWPORT_FALLBACK_DELAY);
	}

	private clearKeyboardViewportFallback(): void {
		if (this.mobileKeyboardViewportFallbackTimerId === null) {
			return;
		}
		this.options.getWindow().clearTimeout(this.mobileKeyboardViewportFallbackTimerId);
		this.mobileKeyboardViewportFallbackTimerId = null;
	}

	private syncTabletComposer(): DOMRect | undefined {
		const layer = this.mobileComposerLayerEl;
		if (!layer) return;
		const root = this.options.getRootEl();
		const pane = root?.hasClass("is-tablet-pane") ? root.getBoundingClientRect() : null;
		if (!pane || pane.width <= 0 || pane.height <= 0) {
			if (layer.hasClass("is-tablet-composer")) {
				layer.toggleClass("is-tablet-composer", false);
				this.options.onGeometryChange?.();
			}
			return;
		}
		// 遮罩仍覆盖整个窗口，只有输入面板跟随所属窗格。换边时宽度可能不变。
		const left = Math.max(0, pane.left);
		const right = Math.max(0, this.options.getWindow().innerWidth - pane.right);
		const props = {
			"--knomo-pane-left": left + "px",
			"--knomo-pane-right": right + "px",
			"--knomo-pane-top": pane.top + "px",
			"--knomo-pane-bottom": pane.bottom + "px",
		};
		if (!layer.hasClass("is-tablet-composer") || Object.entries(props).some(([name, value]) => layer.style.getPropertyValue(name) !== value)) {
			layer.toggleClass("is-tablet-composer", true);
			layer.setCssProps(props);
			this.options.onGeometryChange?.();
		}
		return pane;
	}

	updateMeasurements(): number {
		const win = this.options.getWindow();
		const viewport = this.mobileVisualViewport ?? win.visualViewport;
		const pane = this.syncTabletComposer();
		const containerTop = Math.max(0, pane?.top ?? this.options.getContainerEl().getBoundingClientRect().top);
		const baselineHeight = this.mobileComposerViewportBaselineHeight ?? win.innerHeight;
		const toolbarHeight = this.options.getComposerBarEl()?.offsetHeight ?? 52;
		const referencePreviewEl = this.options.getReferencePreviewEl();
		let referenceHeight = 0;
		if (referencePreviewEl !== null && referencePreviewEl.hasClass("is-visible")) {
			const style = win.getComputedStyle(referencePreviewEl);
			// 引用行的外边距也占用输入区，横屏键盘下不能只扣除 border-box 高度。
			referenceHeight = referencePreviewEl.offsetHeight + (parseFloat(style.marginTop) || 0) + (parseFloat(style.marginBottom) || 0);
		}
		const measurements = calculateMobileComposerMeasurements({
			baselineHeight,
			windowHeight: win.innerHeight,
			viewportOffsetTop: viewport === undefined || viewport === null ? null : viewport.offsetTop,
			viewportHeight: viewport === undefined || viewport === null ? null : viewport.height,
			containerTop,
			composerDockTop: Math.min(pane?.bottom ?? Infinity,
				this.mobileComposerDockTop ?? this.getComposerDockTop(win, baselineHeight, viewport).dockTop),
			toolbarHeight,
			referenceHeight,
			topGuard: getMobileNativeTopGuard(this.options.getDocument(), MOBILE_COMPOSER_TOP_GUARD),
		});
		const contentMaxHeightValue = `${measurements.contentMaxHeight}px`;
		this.mobileComposerInputMaxHeight = this.height?.measure(measurements.contentMaxHeight) ?? measurements.inputMaxHeight;
		const inputMaxHeightValue = `${this.mobileComposerInputMaxHeight}px`;
		for (const element of [this.options.getRootEl(), this.mobileComposerLayerEl]) {
			element?.setCssProps({
				"--knomo-composer-content-max-height": contentMaxHeightValue,
				"--knomo-composer-input-max-height": inputMaxHeightValue,
			});
		}
		return this.mobileComposerInputMaxHeight;
	}

	private ensureLayer(): void {
		const composerEl = this.options.getComposerEl();
		if (composerEl === null) {
			return;
		}
		if (this.mobileComposerLayerEl === null) {
			const layer = createMobileComposerLayer(this.options.getDocument());
			this.mobileComposerLayerEl = layer.layerEl;
			this.mobileComposerContentEl = layer.contentEl;
			this.mobileComposerBackdropEl = layer.backdropEl;
			if (layer.contentEl.ownerDocument?.defaultView) {
				this.motion = new MobileComposerMotion(layer.layerEl, layer.contentEl, () => this.revealMobileComposer());
				this.height = new MobileComposerHeight(layer.contentEl, layer.backdropEl, this.options,
					() => this.scheduleResize(), () => this.mobileComposerPhase === "open",
					() => !this.mobileKeyboardHeight && !this.mobileComposerBottomOffset && !!this.motion?.reliableTarget()
						&& !prefersReducedPopupMotion(this.options.getWindow()) && this.options.isOriginCurrent?.() !== false);
			}
			this.options.registerBackdropClick(layer.backdropEl, (event) => {
				if (event.target === layer.backdropEl && this.mobileComposerPhase !== "closing" && !this.motion?.contains(event)) {
					this.options.closeComposerKeepingDraft();
				}
			});
		} else {
			attachMobileComposerLayer(this.options.getDocument(), this.mobileComposerLayerEl);
		}
		// body 浮层不能继承原页面的设备偏好，沿现有挂载流程同步样式状态。
		this.mobileComposerLayerEl.toggleClass("knomo-reduce-glass", this.options.getRootEl()?.hasClass("knomo-reduce-glass") === true);
		const nativeEnv = getMobileNativeEnvironment(this.options.getDocument());
		this.mobileComposerLayerEl.toggleClass("is-native-mobile", nativeEnv.nativeChrome);
		this.mobileComposerLayerEl.toggleClass("is-native-bar", nativeEnv.nativeBar);
		if (this.mobileComposerContentEl === null) {
			return;
		}
		const placement = moveComposerToMobileLayer(composerEl, this.mobileComposerContentEl);
		if (placement === null) {
			return;
		}
		this.mobileComposerHomeEl = placement.homeEl;
		this.mobileComposerNextSibling = placement.nextSibling;
	}

	private restoreLayer(): void {
		restoreComposerFromMobileLayer(
			this.options.getComposerEl(),
			this.mobileComposerContentEl,
			this.mobileComposerHomeEl,
			this.mobileComposerNextSibling,
		);
		this.mobileComposerHomeEl = null;
		this.mobileComposerNextSibling = null;
	}

	private clearLayerState(): void {
		this.height?.reset();
		this.motion?.reset();
		clearMobileComposerLayerState(this.mobileComposerLayerEl);
		this.mobileComposerLayerEl?.toggleClass("is-active", false);
		this.mobileComposerLayerEl?.setAttr("aria-hidden", "true");
		if (this.mobileComposerLayerEl) this.mobileComposerLayerEl.inert = true;
	}

	private detachLayer(): void {
		this.restoreLayer();
		this.clearResizeFrame();
		this.stopKeyboardDockTracking();
		this.clearToolbarAnchorFrame();
		this.mobileComposerViewportBaselineHeight = null;
		this.mobileComposerDockTop = null;
		this.mobileComposerDockSource = "fallback";
		this.mobileComposerLayerBottom = null;
		this.mobileCapacitorKeyboardHeight = null;
		this.mobileComposerInputMaxHeight = null;
		this.mobileComposerToolbarAnchorInset = null;
		this.mobileComposerToolbarAnchorBottom = null;
		this.mobileComposerToolbarAnchorSource = "unknown";
		this.mobileComposerToolbarWrapperBottom = null;
		this.setComposerBottomOffset(0);
		this.clearLayerState();
		this.mobileComposerLayerEl?.detach();
	}

	private removeLayer(): void {
		this.detachLayer();
		this.height = undefined;
		this.motion = undefined;
		this.mobileComposerLayerEl = null;
		this.mobileComposerContentEl = null;
		this.mobileComposerBackdropEl = null;
		this.mobileComposerPrepared = false;
	}

	private startKeyboardDockTracking(): void {
		if (this.options.getLayout() !== "mobile" || !this.options.isComposerOpen()) {
			return;
		}
		this.setKeyboardTracking(true);
		if (this.mobileKeyboardDockStopTimerId !== null) {
			this.options.getWindow().clearTimeout(this.mobileKeyboardDockStopTimerId);
			this.mobileKeyboardDockStopTimerId = null;
		}
		this.mobileComposerLayerEl?.toggleClass("is-keyboard-tracking", true);
		this.scheduleKeyboardDockFrame();
		this.mobileKeyboardDockStopTimerId = this.options.getWindow().setTimeout(() => {
			this.mobileKeyboardDockStopTimerId = null;
			this.updateKeyboardMetrics();
			this.stopKeyboardDockTracking();
			// 没有软键盘时，沿用本轮视口补采样和稳定期，以当前布局显示。
			this.revealMobileComposer();
		}, MOBILE_KEYBOARD_DOCK_SETTLE_DELAY);
	}

	private scheduleKeyboardDockFrame(): void {
		if (this.mobileKeyboardDockFrameId !== null) {
			return;
		}
		this.mobileKeyboardDockFrameId = this.options.getWindow().requestAnimationFrame(() => {
			this.mobileKeyboardDockFrameId = null;
			this.updateKeyboardMetrics();
			if (this.mobileComposerPhase === "open") this.options.onGeometryChange?.();
			if (this.mobileComposerPhase === "open" && this.mobileComposerLayerEl?.hasClass("has-create-origin")) {
				this.updateMeasurements();
				this.options.resizeInput();
				this.refreshToolbarAnchorAndDock();
			}
			if (this.mobileComposerPhase === "focusing" && this.mobileComposerDockSource !== "fallback") {
				this.updateMeasurements();
				this.options.resizeInput();
				this.refreshToolbarAnchorAndDock();
				this.revealMobileComposer();
			}
		});
	}

	private stopKeyboardDockTracking(): void {
		if (this.mobileKeyboardDockFrameId !== null) {
			this.options.getWindow().cancelAnimationFrame(this.mobileKeyboardDockFrameId);
			this.mobileKeyboardDockFrameId = null;
		}
		if (this.mobileKeyboardDockStopTimerId !== null) {
			this.options.getWindow().clearTimeout(this.mobileKeyboardDockStopTimerId);
			this.mobileKeyboardDockStopTimerId = null;
		}
		this.mobileComposerLayerEl?.toggleClass("is-keyboard-tracking", false);
		if (this.options.getLayout() === "mobile"
			&& this.options.isComposerOpen()
			&& this.mobileComposerPhase !== "closing") {
			this.updateMeasurements();
			this.options.resizeInput();
			this.refreshToolbarAnchorAndDock();
		}
		// 退场仍在进行时继续暂停后台索引，避免与键盘和面板动画争用主线程。
		if (this.mobileComposerPhase !== "closing") this.setKeyboardTracking(false);
	}

	private setKeyboardTracking(busy: boolean): void {
		if (this.keyboardTracking === busy) return;
		this.keyboardTracking = busy;
		this.options.onKeyboardTrackingChange?.(busy);
	}

	private updateKeyboardMetrics(): void {
		const win = this.options.getWindow();
		const viewport = this.mobileVisualViewport ?? win.visualViewport;
		const baselineHeight = this.mobileComposerViewportBaselineHeight ?? win.innerHeight;
		const composerDock = this.getComposerDockTop(win, baselineHeight, viewport);
		const metrics = calculateMobileKeyboardMetrics({
			baselineHeight,
			windowHeight: win.innerHeight,
			viewportOffsetTop: viewport === undefined || viewport === null ? null : viewport.offsetTop,
			viewportHeight: viewport === undefined || viewport === null ? null : viewport.height,
		});
		let { keyboardHeight } = metrics;
		if (this.mobileCapacitorKeyboardHeight === 0) {
			keyboardHeight = 0;
		} else if (composerDock.source === "capacitor-keyboard" && this.mobileCapacitorKeyboardHeight !== null) {
			keyboardHeight = Math.max(0, Math.round(this.mobileCapacitorKeyboardHeight));
		} else if (composerDock.source !== "fallback") {
			keyboardHeight = Math.max(keyboardHeight, Math.max(0, baselineHeight - composerDock.dockTop));
		}
		this.mobileComposerDockTop = composerDock.dockTop;
		this.mobileComposerDockSource = composerDock.source;
		this.mobileKeyboardHeight = keyboardHeight;
		this.setKeyboardMetrics(keyboardHeight);
		this.syncComposerDockOffset(composerDock, baselineHeight);
		this.mobileComposerLayerEl?.setAttr("data-knomo-composer-dock-source", composerDock.source);
	}

	private handleViewportOrientationChange(): void {
		this.interruptHeightGesture();
		const win = this.options.getWindow();
		this.viewportWidth = win.innerWidth;
		this.keyboardEpoch = win.performance.now();
		this.mobileCapacitorKeyboardHeight = null;
		this.mobileComposerViewportBaselineHeight = win.innerHeight;
		this.mobileComposerDockTop = win.innerHeight;
		this.mobileComposerDockSource = "fallback";
		this.scheduleResize();
		this.queueViewportUpdate();
	}

	private getComposerDockTop(win: Window, baselineHeight: number, viewport: VisualViewport | null | undefined): MobileComposerDockTop {
		const virtualKeyboardRect = this.getVirtualKeyboard(win)?.boundingRect;
		const floating = virtualKeyboardRect && virtualKeyboardRect.height > 0 &&
			(virtualKeyboardRect.y + virtualKeyboardRect.height < baselineHeight - 2 || virtualKeyboardRect.width < win.innerWidth * 0.9);
		const composerDock = calculateMobileComposerDockTop({
			baselineHeight,
			windowHeight: win.innerHeight,
			viewportOffsetTop: viewport === undefined || viewport === null ? null : viewport.offsetTop,
			viewportHeight: viewport === undefined || viewport === null ? null : viewport.height,
			capacitorKeyboardHeight: floating ? null : this.mobileCapacitorKeyboardHeight,
			virtualKeyboardRectY: floating || virtualKeyboardRect === undefined ? null : virtualKeyboardRect.y,
			virtualKeyboardRectHeight: virtualKeyboardRect === undefined ? null : virtualKeyboardRect.height,
		});
		return composerDock;
	}

	private getVirtualKeyboard(win: Window): VirtualKeyboardLike | null {
		const navigatorWithKeyboard = win.navigator as NavigatorWithVirtualKeyboard | undefined;
		return navigatorWithKeyboard?.virtualKeyboard ?? null;
	}

	private startCapacitorKeyboardTracking(win: Window): void {
		if (this.mobileCapacitorKeyboardShowHandler === null) {
			this.mobileCapacitorKeyboardShowHandler = (event) => this.handleCapacitorKeyboardShow(event);
			win.addEventListener("keyboardWillShow", this.mobileCapacitorKeyboardShowHandler);
			win.addEventListener("keyboardDidShow", this.mobileCapacitorKeyboardShowHandler);
		}
		if (this.mobileCapacitorKeyboardHideHandler === null) {
			this.mobileCapacitorKeyboardHideHandler = (event) => this.handleCapacitorKeyboardHide(event);
			win.addEventListener("keyboardWillHide", this.mobileCapacitorKeyboardHideHandler);
			win.addEventListener("keyboardDidHide", this.mobileCapacitorKeyboardHideHandler);
		}
	}

	private stopCapacitorKeyboardTracking(win: Window): void {
		if (this.mobileCapacitorKeyboardShowHandler !== null) {
			win.removeEventListener("keyboardWillShow", this.mobileCapacitorKeyboardShowHandler);
			win.removeEventListener("keyboardDidShow", this.mobileCapacitorKeyboardShowHandler);
			this.mobileCapacitorKeyboardShowHandler = null;
		}
		if (this.mobileCapacitorKeyboardHideHandler !== null) {
			win.removeEventListener("keyboardWillHide", this.mobileCapacitorKeyboardHideHandler);
			win.removeEventListener("keyboardDidHide", this.mobileCapacitorKeyboardHideHandler);
			this.mobileCapacitorKeyboardHideHandler = null;
		}
	}

	private handleCapacitorKeyboardShow(event: Event): void {
		if (event.timeStamp > 0 && event.timeStamp < this.keyboardEpoch) return;
		if (this.options.getLayout() !== "mobile" || !this.options.isComposerOpen() || this.mobileComposerPhase === "closing") {
			return;
		}
		const keyboardHeight = this.getCapacitorKeyboardHeightFromEvent(event);
		if (keyboardHeight === null) {
			return;
		}
		this.mobileCapacitorKeyboardHeight = keyboardHeight;
		this.queueViewportUpdate();
	}

	private handleCapacitorKeyboardHide(event: Event): void {
		if (event.timeStamp > 0 && event.timeStamp < this.keyboardEpoch) return;
		if (this.options.getLayout() !== "mobile" || !this.options.isComposerOpen() || this.mobileComposerPhase === "closing") {
			return;
		}
		// 原生事件没有轮次。重新聚焦时，上一轮的 hide 和没有当前 willHide 的迟到 didHide 不清空新位置。
		const inputEl = this.options.getInputEl();
		if (this.ignorePreviousKeyboardHide && this.mobileKeyboardDismissRequest === null
			&& inputEl !== null && this.options.getDocument().activeElement === inputEl
			&& (this.mobileComposerPhase === "focusing" || event.type === "keyboardDidHide")) {
			return;
		}
		this.ignorePreviousKeyboardHide = false;
		if (event.type === "keyboardDidHide") {
			this.mobileCapacitorKeyboardDidHideRevision += 1;
		}
		this.mobileCapacitorKeyboardHeight = 0;
		this.queueViewportUpdate();
	}

	private getCapacitorKeyboardHeightFromEvent(event: Event): number | null {
		const keyboardEvent = event as CapacitorKeyboardEventLike;
		return this.normalizeCapacitorKeyboardHeight(
			keyboardEvent.keyboardHeight ?? keyboardEvent.detail?.keyboardHeight,
		);
	}

	private normalizeCapacitorKeyboardHeight(value: unknown): number | null {
		const height = typeof value === "number" ? value : Number.NaN;
		if (!Number.isFinite(height) || height <= 0) {
			return null;
		}
		return Math.round(height);
	}

	private enableVirtualKeyboardOverlay(virtualKeyboard: VirtualKeyboardLike): void {
		if (typeof virtualKeyboard.overlaysContent !== "boolean") {
			return;
		}
		this.mobileVirtualKeyboardPreviousOverlaysContent = virtualKeyboard.overlaysContent;
		try {
			virtualKeyboard.overlaysContent = true;
		} catch {
			this.mobileVirtualKeyboardPreviousOverlaysContent = null;
		}
	}

	private restoreVirtualKeyboardOverlay(): void {
		if (this.mobileVirtualKeyboard === null || this.mobileVirtualKeyboardPreviousOverlaysContent === null) {
			this.mobileVirtualKeyboardPreviousOverlaysContent = null;
			return;
		}
		try {
			this.mobileVirtualKeyboard.overlaysContent = this.mobileVirtualKeyboardPreviousOverlaysContent;
		} catch {
			// 忽略不同 WebView 对 virtual keyboard 恢复行为的差异。
		}
		this.mobileVirtualKeyboardPreviousOverlaysContent = null;
	}

	private revealMobileComposer(): void {
		if (this.mobileComposerPhase !== "focusing" || this.options.getLayout() !== "mobile" || !this.options.isComposerOpen()) {
			return;
		}
		this.clearKeyboardViewportFallback();
		// 先提交停靠位置和透明起点，再淡入，避免首个可见帧从窗口底边追赶键盘。
		if (this.mobileComposerContentEl) void this.options.getWindow().getComputedStyle(this.mobileComposerContentEl).opacity;
		this.motion?.reveal();
		this.mobileComposerLayerEl?.toggleClass("is-open", true);
		this.mobileComposerPhase = "open";
	}

	private finishClosingWithExitAnimation(round: number): void {
		if (this.mobileComposerPhase !== "closing" || round !== this.closeRound) return;
		this.cancelKeyboardDismissRequest();
		this.clearResizeFrame();
		this.stopViewportTracking(false);
		const win = this.options.getWindow();
		this.mobileComposerLayerEl?.toggleClass("is-reduced-motion", prefersReducedPopupMotion(win));
		this.mobileComposerLayerEl?.toggleClass("is-open", false);
		const targets: Array<{ element: HTMLElement; properties: string[] }> = [];
		if (this.mobileComposerContentEl) targets.push({ element: this.mobileComposerContentEl, properties: ["transform", "opacity"] });
		if (this.mobileComposerBackdropEl) targets.push({ element: this.mobileComposerBackdropEl, properties: ["opacity"] });
		this.cancelExitTransition = waitForPopupTransitions(win, targets, () => {
			if (round === this.closeRound && this.mobileComposerPhase === "closing") this.completeClose();
		});
	}

	private completeClose(): void {
		if (this.mobileComposerPhase !== "closing") {
			return;
		}
		this.clearCloseTimer();
		this.mobileComposerLayerEl?.toggleClass("is-open", false);
		this.clearLayerState();
		if (!this.mobileComposerPrepared) {
			this.restoreLayer();
			this.mobileComposerLayerEl?.detach();
		}
		this.stopViewportTracking(false);
		this.clearKeyboardMetrics();
		this.options.setComposerOpen(false);
		this.mobileComposerPhase = "closed";
		this.setKeyboardTracking(false);
		this.options.syncRootState();
		this.options.syncComposerMode();
		this.options.updateSendButtonState();
		this.options.updateCancelEditButtonState();
		this.options.onClosed?.();
	}

	private setKeyboardMetrics(keyboardHeight: number): void {
		const keyboardHeightValue = `${Math.round(keyboardHeight)}px`;
		const wasOpen = this.mobileComposerLayerEl?.hasClass("is-keyboard-open") === true;
		const isOpen = keyboardHeight > 0;
		this.mobileComposerLayerEl?.setCssProps({ "--knomo-keyboard-height": keyboardHeightValue });
		this.mobileComposerLayerEl?.toggleClass("is-keyboard-open", isOpen);
		if (wasOpen !== isOpen && this.mobileComposerPhase === "open") {
			this.updateMeasurements();
			this.options.resizeInput();
			this.scheduleToolbarAnchorRefresh();
			this.options.onGeometryChange?.();
		}
	}

	private syncComposerDockOffset(composerDock: MobileComposerDockTop, baselineHeight: number): void {
		const layerBottom = composerDock.source === "layout-viewport"
			? this.options.getWindow().innerHeight
			: baselineHeight;
		this.mobileComposerLayerBottom = layerBottom;
		if (composerDock.dockTop >= baselineHeight) {
			this.setComposerBottomOffset(0);
			return;
		}
		const toolbarAnchorInset = this.mobileComposerToolbarAnchorInset ?? 0;
		const nextBottomOffset = calculateMobileComposerDockOffset({
			layerBottom,
			composerDockTop: composerDock.dockTop,
			toolbarAnchorInset,
			targetGap: MOBILE_COMPOSER_TOOLBAR_KEYBOARD_GAP,
		});
		this.setComposerBottomOffset(nextBottomOffset);
	}

	private scheduleToolbarAnchorRefresh(): void {
		if (this.mobileToolbarAnchorFrameId !== null) {
			return;
		}
		this.mobileToolbarAnchorFrameId = this.options.getWindow().requestAnimationFrame(() => {
			this.mobileToolbarAnchorFrameId = null;
			this.refreshToolbarAnchorAndDock();
		});
	}

	private refreshToolbarAnchorAndDock(): void {
		this.updateToolbarAnchorInset();
		const win = this.options.getWindow();
		const baselineHeight = this.mobileComposerViewportBaselineHeight ?? win.innerHeight;
		const viewport = this.mobileVisualViewport ?? win.visualViewport;
		const composerDock = this.mobileComposerDockTop === null
			? this.getComposerDockTop(win, baselineHeight, viewport)
			: { dockTop: this.mobileComposerDockTop, source: this.mobileComposerDockSource };
		this.syncComposerDockOffset(composerDock, baselineHeight);
		this.setComposerDockDiagnostics(composerDock, baselineHeight);
	}

	private updateToolbarAnchorInset(): void {
		const contentEl = this.mobileComposerContentEl;
		const toolbarEl = this.options.getComposerBarEl();
		if (contentEl === null || toolbarEl === null) {
			return;
		}
		const contentBottom = contentEl.getBoundingClientRect().bottom;
		const toolbarWrapperBottom = toolbarEl.getBoundingClientRect().bottom;
		const toolbarAnchor = this.getToolbarVisualAnchorBottom(toolbarEl, toolbarWrapperBottom);
		if (!Number.isFinite(contentBottom)
			|| !Number.isFinite(toolbarWrapperBottom)
			|| !Number.isFinite(toolbarAnchor.bottom)
			|| (contentBottom > 0 && toolbarAnchor.bottom <= 0)) {
			return;
		}
		this.mobileComposerToolbarWrapperBottom = toolbarWrapperBottom;
		this.mobileComposerToolbarAnchorBottom = toolbarAnchor.bottom;
		this.mobileComposerToolbarAnchorSource = toolbarAnchor.source;
		const feedback = contentEl.querySelector?.<HTMLElement>(".knomo-image-status:not([hidden])")
			?? contentEl.querySelector?.<HTMLElement>(".knomo-status:not(:empty)");
		this.mobileComposerToolbarAnchorInset = Math.max(0, contentBottom - Math.max(toolbarAnchor.bottom, feedback?.getBoundingClientRect().bottom ?? 0));
	}

	private getToolbarVisualAnchorBottom(
		toolbarEl: HTMLElement,
		fallbackBottom: number,
	): { bottom: number; source: MobileComposerToolbarAnchorSource } {
		let buttonRowBottom = 0;
		const buttonEls = toolbarEl.querySelectorAll(".knomo-tool-button, .knomo-send-button, .knomo-cancel-edit-button");
		for (const buttonEl of Array.from(buttonEls)) {
			const buttonBottom = buttonEl.getBoundingClientRect().bottom;
			if (Number.isFinite(buttonBottom) && buttonBottom > 0) {
				buttonRowBottom = Math.max(buttonRowBottom, buttonBottom);
			}
		}
		if (buttonRowBottom > 0) {
			return { bottom: buttonRowBottom, source: "button-row" };
		}
		return { bottom: fallbackBottom, source: "toolbar-wrapper" };
	}

	private setComposerBottomOffset(bottomOffset: number): void {
		this.mobileComposerBottomOffset = Math.round(bottomOffset);
		const bottomOffsetValue = `${this.mobileComposerBottomOffset}px`;
		this.mobileComposerLayerEl?.setCssProps({ "--knomo-mobile-composer-bottom-offset": bottomOffsetValue });
	}

	private setComposerDockDiagnostics(composerDock: MobileComposerDockTop, baselineHeight: number): void {
		const dockTopValue = `${Math.round(composerDock.dockTop)}px`;
		const baselineHeightValue = `${Math.round(baselineHeight)}px`;
		const layerBottomValue = `${Math.round(this.mobileComposerLayerBottom ?? baselineHeight)}px`;
		const bottomOffsetValue = `${Math.round(this.mobileComposerBottomOffset)}px`;
		const toolbarAnchorInsetValue = `${Math.round(this.mobileComposerToolbarAnchorInset ?? 0)}px`;
		const toolbarAnchorBottomValue = `${Math.round(this.mobileComposerToolbarAnchorBottom ?? 0)}px`;
		const toolbarWrapperBottomValue = `${Math.round(this.mobileComposerToolbarWrapperBottom ?? 0)}px`;
		const capacitorKeyboardHeightValue = `${Math.round(this.mobileCapacitorKeyboardHeight ?? 0)}px`;
		for (const element of [this.options.getRootEl(), this.mobileComposerLayerEl]) {
			element?.setCssProps({
				"--knomo-mobile-composer-dock-top": dockTopValue,
				"--knomo-mobile-composer-baseline-height": baselineHeightValue,
				"--knomo-mobile-composer-layer-bottom": layerBottomValue,
				"--knomo-mobile-composer-applied-bottom-offset": bottomOffsetValue,
				"--knomo-mobile-composer-toolbar-anchor-inset": toolbarAnchorInsetValue,
				"--knomo-mobile-composer-toolbar-anchor-bottom": toolbarAnchorBottomValue,
				"--knomo-mobile-composer-toolbar-wrapper-bottom": toolbarWrapperBottomValue,
				"--knomo-mobile-composer-capacitor-keyboard-height": capacitorKeyboardHeightValue,
			});
		}
		this.mobileComposerLayerEl?.setAttr("data-knomo-composer-dock-source", composerDock.source);
		this.mobileComposerLayerEl?.setAttr("data-knomo-composer-toolbar-anchor-source", this.mobileComposerToolbarAnchorSource);
	}

	private clearKeyboardMetrics(): void {
		this.mobileKeyboardHeight = 0;
		this.mobileComposerViewportBaselineHeight = null;
		this.mobileComposerDockTop = null;
		this.mobileComposerDockSource = "fallback";
		this.mobileComposerLayerBottom = null;
		this.mobileCapacitorKeyboardHeight = null;
		this.ignorePreviousKeyboardHide = false;
		this.mobileComposerToolbarAnchorInset = null;
		this.mobileComposerToolbarAnchorBottom = null;
		this.mobileComposerToolbarAnchorSource = "unknown";
		this.mobileComposerToolbarWrapperBottom = null;
		this.setKeyboardMetrics(0);
		this.setComposerBottomOffset(0);
		this.updateMeasurements();
	}

	private clearToolbarAnchorFrame(): void {
		if (this.mobileToolbarAnchorFrameId === null) {
			return;
		}
		this.options.getWindow().cancelAnimationFrame(this.mobileToolbarAnchorFrameId);
		this.mobileToolbarAnchorFrameId = null;
	}
}
