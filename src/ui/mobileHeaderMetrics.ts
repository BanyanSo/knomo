import { getMobileNativeTopGuard, resolveCssLengthProperty } from "./MobileNativeEnvironment";

export const MOBILE_DRAWER_TOP_DEFAULT = "max(calc(44px + env(safe-area-inset-top)), var(--header-height, 44px))";
export const MOBILE_SEARCH_TOP_DEFAULT = "max(14px, env(safe-area-inset-top))";

export interface MobileHeaderOffsets {
	drawerTop: number;
	searchTop: number;
}

export type NativeMobileSearchMode = "inline" | "below-header";

export interface NativeMobileHeaderOffsets extends MobileHeaderOffsets {
	searchMode: NativeMobileSearchMode;
	searchInlineInset: number;
}

export interface NativeMobileHeaderMeasureOptions {
	doc: Document | null | undefined;
	viewportWidth: number;
	viewportHeight: number;
	nativeBar?: boolean;
	/** 仅在经实机核验确认原生两侧按钮几何安全后开启同排居中；默认保守采用通栏。 */
	allowInline?: boolean;
}

const MOBILE_HEADER_SEARCH_ANCHOR_SELECTORS = [
	".view-actions .knomo-mobile-header-action",
	".view-actions",
	".view-header-title",
	".view-header-title-container",
];

const NATIVE_SEARCH_HEIGHT = 44;
const NATIVE_SEARCH_BELOW_GAP = 8;
const NATIVE_MIN_INLINE_SEARCH_WIDTH = 200;
const NATIVE_MIN_SIDE_RESERVE = 44;
const NATIVE_SIDE_BUTTON_GUARD = 56;
const NATIVE_MIN_PORTRAIT_HEIGHT = 500;

export function measureMobileHeaderOffsets(headerEl: HTMLElement | null, viewportHeight: number): MobileHeaderOffsets | null {
	if (headerEl === null) {
		return null;
	}
	const headerRect = headerEl.getBoundingClientRect();
	if (!isUsableHeaderRect(headerRect, viewportHeight)) {
		return null;
	}
	return {
		drawerTop: Math.ceil(headerRect.bottom),
		searchTop: Math.round(measureMobileSearchTop(headerEl, headerRect, viewportHeight)),
	};
}

/**
 * 原生手机顶栏搜索布局判定：
 * 仅在竖屏手机、无纵向栏、顶栏显式预留左右单按钮空间且居中宽度充足时使用同一行居中搜索；
 * 原生控件占位不明、空间不足、存在额外动作或横屏等情况均保守回退为顶栏下方通栏搜索。
 */
export function measureNativeMobileHeaderOffsets(
	headerEl: HTMLElement | null,
	options: NativeMobileHeaderMeasureOptions,
): NativeMobileHeaderOffsets {
	const { doc, viewportWidth, viewportHeight, nativeBar = false, allowInline = false } = options;
	const safeTop = resolveCssLengthProperty(doc, "--safe-area-inset-top");
	const safeLeft = resolveCssLengthProperty(doc, "--safe-area-inset-left");
	const safeRight = resolveCssLengthProperty(doc, "--safe-area-inset-right");
	const nativeTopGuard = getMobileNativeTopGuard(doc, 52);
	const headerRect = headerEl !== null ? headerEl.getBoundingClientRect() : null;
	const usableHeader = headerRect !== null && isUsableHeaderRect(headerRect, viewportHeight);
	const headerBottom = usableHeader ? Math.ceil(headerRect.bottom) : 0;
	const drawerTop = Math.max(nativeTopGuard, headerBottom);
	const belowHeaderResult: NativeMobileHeaderOffsets = {
		drawerTop,
		searchTop: drawerTop + NATIVE_SEARCH_BELOW_GAP,
		searchMode: "below-header",
		searchInlineInset: 0,
	};

	const isPhone = doc?.body?.classList?.contains("is-phone") === true;
	const portrait = Number.isFinite(viewportWidth) && Number.isFinite(viewportHeight)
		&& viewportWidth > 0 && viewportHeight >= NATIVE_MIN_PORTRAIT_HEIGHT && viewportWidth <= viewportHeight;
	if (!allowInline || nativeBar || !isPhone || !portrait || !usableHeader || headerEl === null) {
		return belowHeaderResult;
	}

	const titleContainer = queryUsableElement(headerEl, ".view-header-title-container", viewportHeight);
	if (titleContainer === null) {
		return belowHeaderResult;
	}
	const titleRect = titleContainer.rect;
	if (titleRect.height < 36 || titleRect.top < safeTop - 2) {
		return belowHeaderResult;
	}

	const leftActions = collectVisibleHeaderActions(headerEl.querySelector(".view-header-left"), viewportHeight);
	const rightActions = collectVisibleHeaderActions(headerEl.querySelector(".view-actions"), viewportHeight);
	// 任一侧出现额外动作时不能假定宿主缩成单按钮，直接采用通栏。
	if (leftActions.length > 1 || rightActions.length > 1) {
		return belowHeaderResult;
	}

	const leftTitleReserve = titleRect.left;
	const rightTitleReserve = viewportWidth - titleRect.right;
	// 标题槽未在 DOM 层面为两侧原生按钮预留空间时，视为原生控件占位不明，保守采用通栏。
	if (leftTitleReserve < NATIVE_MIN_SIDE_RESERVE || rightTitleReserve < NATIVE_MIN_SIDE_RESERVE) {
		return belowHeaderResult;
	}

	const leftActionEdge = leftActions.reduce((maxRight, rect) => Math.max(maxRight, rect.right + 8), 0);
	const rightActionEdge = rightActions.reduce(
		(maxInset, rect) => Math.max(maxInset, viewportWidth - rect.left + 8),
		0,
	);
	const sideInset = Math.ceil(Math.max(
		leftTitleReserve,
		rightTitleReserve,
		leftActionEdge,
		rightActionEdge,
		Math.max(safeLeft, safeRight) + NATIVE_SIDE_BUTTON_GUARD,
	));
	const availableInlineWidth = viewportWidth - sideInset * 2;
	if (availableInlineWidth < NATIVE_MIN_INLINE_SEARCH_WIDTH) {
		return belowHeaderResult;
	}

	const centeredTop = Math.round(titleRect.top + Math.max(0, (titleRect.height - NATIVE_SEARCH_HEIGHT) / 2));
	return {
		drawerTop,
		searchTop: Math.max(Math.round(safeTop), centeredTop),
		searchMode: "inline",
		searchInlineInset: sideInset,
	};
}

function queryUsableElement(
	headerEl: HTMLElement,
	selector: string,
	viewportHeight: number,
): { el: HTMLElement; rect: DOMRect } | null {
	const element = headerEl.querySelector(selector);
	if (!isHtmlElement(headerEl, element)) return null;
	const rect = element.getBoundingClientRect();
	if (!isUsableSearchAnchorRect(rect, viewportHeight)) return null;
	return { el: element, rect };
}

function collectVisibleHeaderActions(container: Element | null, viewportHeight: number): DOMRect[] {
	if (!container) return [];
	const results: DOMRect[] = [];
	const candidates = container.querySelectorAll(".view-action, button");
	for (const candidate of Array.from(candidates)) {
		if (candidate.closest("[hidden], [aria-hidden='true']")) continue;
		const rect = candidate.getBoundingClientRect();
		if (isUsableSearchAnchorRect(rect, viewportHeight)) {
			results.push(rect);
		}
	}
	return results;
}

function isHtmlElement(owner: HTMLElement, candidate: Element | null): candidate is HTMLElement {
	if (candidate === null) return false;
	const win = (owner.win ?? owner.ownerDocument?.defaultView) as (Window & { HTMLElement?: typeof HTMLElement }) | null | undefined;
	const HTMLElementConstructor = win?.HTMLElement ?? (typeof HTMLElement === "function" ? HTMLElement : undefined);
	if (HTMLElementConstructor === undefined) return false;
	if ("instanceOf" in candidate && typeof candidate.instanceOf === "function") {
		return candidate.instanceOf(HTMLElementConstructor);
	}
	return candidate instanceof HTMLElementConstructor;
}

function measureMobileSearchTop(headerEl: HTMLElement, headerRect: DOMRect, viewportHeight: number): number {
	for (const selector of MOBILE_HEADER_SEARCH_ANCHOR_SELECTORS) {
		const element = headerEl.querySelector(selector);
		if (!isHtmlElement(headerEl, element)) {
			continue;
		}
		const rect = element.getBoundingClientRect();
		if (isUsableSearchAnchorRect(rect, viewportHeight)) {
			return rect.top;
		}
	}
	return headerRect.top;
}

function isUsableHeaderRect(rect: DOMRect, viewportHeight: number): boolean {
	return (
		Number.isFinite(rect.top) &&
		Number.isFinite(rect.bottom) &&
		Number.isFinite(rect.width) &&
		Number.isFinite(rect.height) &&
		rect.width > 0 &&
		rect.height > 0 &&
		rect.bottom > 0 &&
		rect.bottom <= viewportHeight / 2
	);
}

function isUsableSearchAnchorRect(rect: DOMRect, viewportHeight: number): boolean {
	return (
		Number.isFinite(rect.top) &&
		Number.isFinite(rect.bottom) &&
		Number.isFinite(rect.width) &&
		Number.isFinite(rect.height) &&
		rect.width > 0 &&
		rect.height > 0 &&
		rect.top >= 0 &&
		rect.top < viewportHeight / 2 &&
		rect.bottom > 0 &&
		rect.bottom <= viewportHeight / 2
	);
}
