export interface MobileNativeEnvironment {
	nativeChrome: boolean;
	nativeBar: boolean;
	customBottomNav: boolean;
	sidebarWebView: boolean;
	nativeSheet: boolean;
}

const NATIVE_ENVIRONMENT_BODY_CLASSES = [
	"has-native-chrome",
	"has-native-bar",
	"is-phone",
	"is-tablet",
	"is-floating-nav",
	"is-sidebar-web-view",
	"is-native-sheet",
] as const;

type WindowWithMutationObserver = Window & {
	MutationObserver?: typeof MutationObserver;
};

/** 零宿主模块依赖，供主视图、控制器及独立打包的浏览器布局模块共同复用。 */
export function isNativeMobileChrome(doc: Document | null | undefined, isMobile?: boolean): boolean {
	const classList = doc?.body?.classList;
	if (!classList) return false;
	const mobile = isMobile ?? classList.contains("is-mobile");
	return mobile && classList.contains("has-native-chrome");
}

export function hasNativeVerticalBar(doc: Document | null | undefined): boolean {
	return doc?.body?.classList?.contains("has-native-bar") === true;
}

export function supportsCustomNativeBottomNav(doc: Document | null | undefined, isMobile?: boolean): boolean {
	return isNativeMobileChrome(doc, isMobile) && !hasNativeVerticalBar(doc);
}

export function isNativeSidebarDocument(doc: Document | null | undefined): boolean {
	return doc?.body?.classList?.contains("is-sidebar-web-view") === true;
}

export function isNativeSheetDocument(doc: Document | null | undefined): boolean {
	return doc?.body?.classList?.contains("is-native-sheet") === true;
}

export function getMobileNativeEnvironment(doc: Document | null | undefined, isMobile?: boolean): MobileNativeEnvironment {
	const nativeChrome = isNativeMobileChrome(doc, isMobile);
	const nativeBar = nativeChrome && hasNativeVerticalBar(doc);
	return {
		nativeChrome,
		nativeBar,
		customBottomNav: nativeChrome && !nativeBar,
		sidebarWebView: isNativeSidebarDocument(doc),
		nativeSheet: isNativeSheetDocument(doc),
	};
}

const PLAIN_PIXEL_LENGTH = /^-?\d+(?:\.\d+)?(?:px)?$/u;
const NATIVE_HEADER_FALLBACK_BAR_HEIGHT = 44;

export function readCssPixelProperty(el: Element | null | undefined, property: string): number {
	const win = el?.ownerDocument?.defaultView;
	if (!el || !win || typeof win.getComputedStyle !== "function") return 0;
	const raw = win.getComputedStyle(el).getPropertyValue(property).trim();
	if (!raw || !PLAIN_PIXEL_LENGTH.test(raw)) return 0;
	const parsed = Number.parseFloat(raw);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function resolveCssLengthProperty(doc: Document | null | undefined, property: string): number {
	if (!doc?.body) return 0;
	const direct = readCssPixelProperty(doc.body, property) || readCssPixelProperty(doc.documentElement, property);
	if (direct > 0) return direct;
	const win = doc.defaultView;
	if (!win || typeof win.getComputedStyle !== "function") return 0;
	const raw = win.getComputedStyle(doc.body).getPropertyValue(property).trim()
		|| win.getComputedStyle(doc.documentElement).getPropertyValue(property).trim();
	if (!raw || PLAIN_PIXEL_LENGTH.test(raw) || typeof doc.createElement !== "function") return 0;
	// 自定义属性为 calc()/env()/var() 表达式时，借助计算后的 paddingTop 获取真实像素值。
	const probe = doc.createElement("div");
	probe.className = "knomo-css-length-probe";
	probe.setAttribute("data-knomo-probe-prop", property);
	probe.setCssProps?.({ "--knomo-css-length-probe": `var(${property}, 0px)` });
	doc.body.appendChild(probe);
	try {
		const computed = win.getComputedStyle(probe).paddingTop.trim();
		if (!PLAIN_PIXEL_LENGTH.test(computed)) return 0;
		const parsed = Number.parseFloat(computed);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
	} finally {
		probe.remove();
	}
}

export function getMobileNativeTopGuard(doc: Document | null | undefined, fallback = 52): number {
	if (!doc?.body) return fallback;
	const headerInset = resolveCssLengthProperty(doc, "--native-header-inset");
	const safeTop = resolveCssLengthProperty(doc, "--safe-area-inset-top");
	const conservativeNativeTop = isNativeMobileChrome(doc) && headerInset <= 0 && safeTop > 0
		? safeTop + NATIVE_HEADER_FALLBACK_BAR_HEIGHT
		: 0;
	return Math.max(fallback, Math.round(headerInset), Math.round(safeTop), Math.round(conservativeNativeTop));
}

function captureEnvironmentKey(doc: Document): string {
	const classList = doc.body?.classList;
	if (!classList) return "";
	return NATIVE_ENVIRONMENT_BODY_CLASSES.map((name) => (classList.contains(name) ? "1" : "0")).join("");
}

/** 仅观察指定文档 body 的原生界面相关类名变化，窗口切换或销毁时由调用方释放。 */
export function observeNativeMobileChrome(doc: Document | null | undefined, onChange: () => void): () => void {
	const body = doc?.body;
	const win = doc?.defaultView as WindowWithMutationObserver | null | undefined;
	const MutationObserverConstructor = win?.MutationObserver ?? (typeof MutationObserver === "function" ? MutationObserver : undefined);
	if (!doc || !body || !MutationObserverConstructor) {
		return () => undefined;
	}
	let lastKey = captureEnvironmentKey(doc);
	const observer = new MutationObserverConstructor(() => {
		const nextKey = captureEnvironmentKey(doc);
		if (nextKey === lastKey) return;
		lastKey = nextKey;
		onChange();
	});
	observer.observe(body, { attributes: true, attributeFilter: ["class"] });
	return () => observer.disconnect();
}
