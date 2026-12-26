import test from "node:test";
import assert from "node:assert/strict";

import {
	measureMobileHeaderOffsets,
	measureNativeMobileHeaderOffsets,
	MOBILE_DRAWER_TOP_DEFAULT,
	MOBILE_SEARCH_TOP_DEFAULT,
} from "../src/ui/mobileHeaderMetrics";

test("mobile header metrics align search top to Knomo header action", () => {
	const header = new TestElement(rect({ top: 20, bottom: 72, width: 400, height: 52 }));
	const action = new TestElement(rect({ top: 24, bottom: 68, width: 44, height: 44 }));
	header.setQuery(".view-actions .knomo-mobile-header-action", action);

	assert.deepEqual(measureMobileHeaderOffsets(header.asHtml(), 800), {
		drawerTop: 72,
		searchTop: 24,
	});
});

test("mobile header metrics fall back through header content anchors", () => {
	const header = new TestElement(rect({ top: 18, bottom: 70.2, width: 400, height: 52.2 }));
	const hiddenActions = new TestElement(rect({ top: 0, bottom: 0, width: 0, height: 0 }));
	const title = new TestElement(rect({ top: 25.6, bottom: 57.6, width: 110, height: 32 }));
	header.setQuery(".view-actions", hiddenActions);
	header.setQuery(".view-header-title", title);

	assert.deepEqual(measureMobileHeaderOffsets(header.asHtml(), 800), {
		drawerTop: 71,
		searchTop: 26,
	});
});

test("mobile header metrics fall back to header top when no content anchor is usable", () => {
	const header = new TestElement(rect({ top: 19.4, bottom: 68, width: 400, height: 48.6 }));

	assert.deepEqual(measureMobileHeaderOffsets(header.asHtml(), 800), {
		drawerTop: 68,
		searchTop: 19,
	});
});

test("mobile header metrics reject hidden or offscreen headers", () => {
	const hiddenHeader = new TestElement(rect({ top: 0, bottom: 0, width: 0, height: 0 }));
	const offscreenHeader = new TestElement(rect({ top: 420, bottom: 480, width: 400, height: 60 }));

	assert.equal(measureMobileHeaderOffsets(null, 800), null);
	assert.equal(measureMobileHeaderOffsets(hiddenHeader.asHtml(), 800), null);
	assert.equal(measureMobileHeaderOffsets(offscreenHeader.asHtml(), 800), null);
	assert.equal(MOBILE_DRAWER_TOP_DEFAULT.includes("safe-area-inset-top"), true);
	assert.equal(MOBILE_SEARCH_TOP_DEFAULT.includes("safe-area-inset-top"), true);
});

test("native mobile search defaults to conservative below-header and uses centered inline only when explicitly verified", () => {
	const header = new TestElement(rect({ top: 0, bottom: 103, left: 0, width: 393, height: 103 }));
	const titleContainer = new TestElement(rect({ top: 59, bottom: 103, left: 60, width: 273, height: 44 }));
	const leftContainer = new TestElement(rect({ top: 59, bottom: 103, left: 12, width: 44, height: 44 }));
	leftContainer.setQueryAll(".view-action, button", [new TestElement(rect({ top: 59, bottom: 103, left: 12, width: 44, height: 44 }))]);
	const rightContainer = new TestElement(rect({ top: 59, bottom: 103, left: 337, width: 44, height: 44 }));
	rightContainer.setQueryAll(".view-action, button", [new TestElement(rect({ top: 59, bottom: 103, left: 337, width: 44, height: 44 }))]);
	header.setQuery(".view-header-title-container", titleContainer);
	header.setQuery(".view-header-left", leftContainer);
	header.setQuery(".view-actions", rightContainer);

	const doc = createNativeDoc({ classes: ["is-mobile", "is-phone", "has-native-chrome"], vars: { "--safe-area-inset-top": "59px", "--native-header-inset": "103px" } });
	// 未经实机验证的默认模式必须保守采用顶栏下方通栏，不能凭 WebView DOM 边距假设原生多按钮安全。
	assert.deepEqual(
		measureNativeMobileHeaderOffsets(header.asHtml(), { doc, viewportWidth: 393, viewportHeight: 852, nativeBar: false }),
		{
			drawerTop: 103,
			searchTop: 111,
			searchMode: "below-header",
			searchInlineInset: 0,
		},
	);
	assert.deepEqual(
		measureNativeMobileHeaderOffsets(header.asHtml(), { doc, viewportWidth: 393, viewportHeight: 852, nativeBar: false, allowInline: true }),
		{
			drawerTop: 103,
			searchTop: 59,
			searchMode: "inline",
			searchInlineInset: 64,
		},
	);
});

test("native mobile search falls back to below-header when extra actions, unknown bounds, narrow width, landscape, or native bar apply", () => {
	const doc = createNativeDoc({ classes: ["is-mobile", "is-phone", "has-native-chrome"], vars: { "--safe-area-inset-top": "44px", "--native-header-inset": "88px" } });

	// 1. 缺失 headerEl（原生控件占位不明）
	assert.deepEqual(
		measureNativeMobileHeaderOffsets(null, { doc, viewportWidth: 393, viewportHeight: 852, nativeBar: false, allowInline: true }),
		{ drawerTop: 88, searchTop: 96, searchMode: "below-header", searchInlineInset: 0 },
	);

	// 2. 右侧存在两个可见动作（不能假定缩成单个圆钮）
	const extraActionsHeader = new TestElement(rect({ top: 0, bottom: 88, left: 0, width: 393, height: 88 }));
	extraActionsHeader.setQuery(".view-header-title-container", new TestElement(rect({ top: 44, bottom: 88, left: 60, width: 220, height: 44 })));
	const rightExtra = new TestElement(rect({ top: 44, bottom: 88, left: 285, width: 96, height: 44 }));
	rightExtra.setQueryAll(".view-action, button", [
		new TestElement(rect({ top: 44, bottom: 88, left: 285, width: 44, height: 44 })),
		new TestElement(rect({ top: 44, bottom: 88, left: 337, width: 44, height: 44 })),
	]);
	extraActionsHeader.setQuery(".view-actions", rightExtra);
	assert.equal(
		measureNativeMobileHeaderOffsets(extraActionsHeader.asHtml(), { doc, viewportWidth: 393, viewportHeight: 852, nativeBar: false, allowInline: true }).searchMode,
		"below-header",
	);

	// 3. 标题槽贴边（原生按钮在 WebView 外、DOM 未预留两侧空间）
	const edgeToEdgeHeader = new TestElement(rect({ top: 0, bottom: 88, left: 0, width: 393, height: 88 }));
	edgeToEdgeHeader.setQuery(".view-header-title-container", new TestElement(rect({ top: 44, bottom: 88, left: 12, width: 369, height: 44 })));
	assert.equal(
		measureNativeMobileHeaderOffsets(edgeToEdgeHeader.asHtml(), { doc, viewportWidth: 393, viewportHeight: 852, nativeBar: false, allowInline: true }).searchMode,
		"below-header",
	);

	// 4. 横屏（844x390）与纵向栏（has-native-bar）均回退通栏
	const validHeader = new TestElement(rect({ top: 0, bottom: 88, left: 0, width: 393, height: 88 }));
	validHeader.setQuery(".view-header-title-container", new TestElement(rect({ top: 44, bottom: 88, left: 60, width: 273, height: 44 })));
	assert.equal(
		measureNativeMobileHeaderOffsets(validHeader.asHtml(), { doc, viewportWidth: 844, viewportHeight: 390, nativeBar: false, allowInline: true }).searchMode,
		"below-header",
	);
	assert.equal(
		measureNativeMobileHeaderOffsets(validHeader.asHtml(), { doc, viewportWidth: 393, viewportHeight: 852, nativeBar: true, allowInline: true }).searchMode,
		"below-header",
	);

	// 5. 窄屏空间不足（居中可用宽度 < 200px）
	const narrowHeader = new TestElement(rect({ top: 0, bottom: 88, left: 0, width: 300, height: 88 }));
	narrowHeader.setQuery(".view-header-title-container", new TestElement(rect({ top: 44, bottom: 88, left: 60, width: 180, height: 44 })));
	assert.equal(
		measureNativeMobileHeaderOffsets(narrowHeader.asHtml(), { doc, viewportWidth: 300, viewportHeight: 640, nativeBar: false, allowInline: true }).searchMode,
		"below-header",
	);
});

interface RectInput {
	left?: number;
	top: number;
	bottom: number;
	width: number;
	height: number;
}

class TestElement {
	readonly win = {
		HTMLElement: TestElement as unknown as typeof HTMLElement,
	};
	private readonly queryResults = new Map<string, TestElement>();
	private readonly queryAllResults = new Map<string, TestElement[]>();

	constructor(private readonly rectValue: DOMRect) {}

	asHtml(): HTMLElement {
		return this as unknown as HTMLElement;
	}

	setQuery(selector: string, element: TestElement): void {
		this.queryResults.set(selector, element);
	}

	setQueryAll(selector: string, elements: TestElement[]): void {
		this.queryAllResults.set(selector, elements);
	}

	querySelector(selector: string): TestElement | null {
		return this.queryResults.get(selector) ?? null;
	}

	querySelectorAll(selector: string): TestElement[] {
		return this.queryAllResults.get(selector) ?? [];
	}

	closest(_selector: string): null {
		return null;
	}

	getBoundingClientRect(): DOMRect {
		return this.rectValue;
	}

	instanceOf(constructor: unknown): boolean {
		return constructor === TestElement;
	}
}

function createNativeDoc(options: { classes: string[]; vars: Record<string, string> }): Document {
	const classSet = new Set(options.classes);
	const body = {
		classList: { contains: (name: string) => classSet.has(name) },
		ownerDocument: null as unknown as Document,
	};
	const documentElement = { ownerDocument: null as unknown as Document };
	const defaultView = {
		getComputedStyle: () => ({
			getPropertyValue: (prop: string) => options.vars[prop] ?? "",
		}),
	};
	const doc = { body, documentElement, defaultView } as unknown as Document;
	body.ownerDocument = doc;
	documentElement.ownerDocument = doc;
	return doc;
}

function rect(input: RectInput): DOMRect {
	const left = input.left ?? 0;
	return {
		x: left,
		y: input.top,
		left,
		right: left + input.width,
		top: input.top,
		bottom: input.bottom,
		width: input.width,
		height: input.height,
		toJSON: () => ({}),
	} as DOMRect;
}
