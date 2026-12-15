import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { getDesktopSuggestionPosition, measureSuggestionContentWidth, mobileSuggestionPosition } from "../src/ui/composerSuggestPosition";

for (const selector of ["suggestion-item", "knomo-link-suggest-item"]) {
	for (const nested of [false, true]) for (const fail of [false, true]) test(`${selector}: measure after all nodes are attached and always clean up (native=${nested}, failure=${fail})`, () => {
		const dom = new JSDOM("<body><input><div id='popup'></div></body>");
		const win = dom.window;
		Object.assign(win.HTMLElement.prototype, {
			instanceOf(this: HTMLElement, type: typeof HTMLElement) { return this instanceof type; },
			addClass(this: HTMLElement, name: string) { this.classList.add(name); },
			detach(this: HTMLElement) { this.remove(); },
		});
		const container = win.document.getElementById("popup")!;
		container.style.padding = "0 3px"; container.style.border = "1px solid";
		const list = nested ? container.appendChild(win.document.createElement("div")) : container;
		if (nested) { list.className = "suggestion knomo-suggest-list"; list.style.padding = "6px"; list.style.border = "2px solid"; }
		for (const width of [20, 60, 40]) {
			const item = list.appendChild(win.document.createElement("div"));
			item.className = selector; item.dataset.width = String(width);
		}
		let reads = 0;
		win.HTMLElement.prototype.getBoundingClientRect = function () {
			if (this.classList.contains("knomo-suggest-measure-item")) {
				assert.equal(this.parentElement?.children.length, 3, "读取尺寸前应已挂载全部候选");
				assert.equal(this.parentElement?.classList.contains("knomo-suggest-list"), nested, "测量保留原生列表祖先");
				reads++;
				if (fail) throw new Error("measurement failed");
			}
			return new win.DOMRect(0, 0, Number(this.dataset.width ?? 0), 20);
		};
		try {
			const measure = () => measureSuggestionContentWidth(win.document.querySelector("input")!, container, `.${selector}`);
			if (fail) assert.throws(measure, /measurement failed/);
			else { assert.equal(measure(), nested ? 86 : 70); assert.equal(reads, 3); }
			assert.equal(win.document.querySelector(".knomo-suggest-measure-host"), null);
			assert.equal(list.children.length, 3);
		} finally { dom.window.close(); }
	});
}

test("mobileSuggestionPosition: follows cursor over height handle, flips below when top space is tight, and hides when neither side fits", () => {
	const dom = new JSDOM(`<body>
		<div class="knomo-mobile-composer-layer">
			<div class="knomo-mobile-composer-content">
				<div class="knomo-height-controls"><button class="knomo-height-handle"></button></div>
				<div class="cm-scroller"><div class="cm-content"></div></div>
			</div>
		</div>
		<div class="suggestion-container knomo-native-suggest knomo-suggest-mobile">
			<div class="suggestion knomo-suggest-list">
				<div class="suggestion-item">alpha</div>
			</div>
		</div>
	</body>`);
	const win = dom.window;
	try {
		Object.defineProperty(win, "innerHeight", { configurable: true, value: 844 });
		const content = win.document.querySelector<HTMLElement>(".knomo-mobile-composer-content")!;
		const handle = win.document.querySelector<HTMLElement>(".knomo-height-handle")!;
		const scroller = win.document.querySelector<HTMLElement>(".cm-scroller")!;
		const input = win.document.querySelector<HTMLElement>(".cm-content")!;
		const popup = win.document.querySelector<HTMLElement>(".knomo-native-suggest")!;
		const list = win.document.querySelector<HTMLElement>(".knomo-suggest-list")!;
		const row = win.document.querySelector<HTMLElement>(".suggestion-item")!;
		popup.style.padding = "4px";
		list.style.padding = "0px";
		row.style.minHeight = "44px";
		row.style.lineHeight = "20px";
		row.style.padding = "8px";
		Object.defineProperty(row, "offsetHeight", { configurable: true, value: 44 });
		handle.getBoundingClientRect = () => new win.DOMRect(166, 273, 88, 44);
		let scrollerRect = new win.DOMRect(14, 343, 392, 150);
		scroller.getBoundingClientRect = () => scrollerRect;

		// 1. 光标在手柄附近的第一行与第二行：直接跟随光标且不为手柄挪位。
		const line1 = mobileSuggestionPosition(input, new win.DOMRect(180, 347, 0, 24), 140, 0, row);
		const line2 = mobileSuggestionPosition(input, new win.DOMRect(180, 374, 0, 24), 140, 0, row);
		assert.deepEqual(line1, { top: 199, maxHeight: 240 });
		assert.deepEqual(line2, { top: 226, maxHeight: 240 });

		// 2. 上方空间受顶部护栏限制但比下方更宽裕：留在上方并缩短，不超出 topGuard。
		const offScroller = mobileSuggestionPosition(input, new win.DOMRect(180, 140, 0, 24), 200, 0, row);
		assert.equal(offScroller, null);
		scrollerRect = new win.DOMRect(14, 80, 392, 130);
		const shortenedAboveVisible = mobileSuggestionPosition(input, new win.DOMRect(180, 140, 0, 24), 200, 0, row);
		assert.deepEqual(shortenedAboveVisible, { top: 52, maxHeight: 80 });

		// 3. 上方空间不足以放下列表且下方更宽裕时翻到下方，并同时受编辑器底边和可视视口底边约束。
		scrollerRect = new win.DOMRect(14, 80, 392, 410);
		const flippedBelow = mobileSuggestionPosition(input, new win.DOMRect(180, 118, 0, 17), 140, 0, row);
		assert.deepEqual(flippedBelow, { top: 143, maxHeight: 240 });
		Object.defineProperty(win, "innerHeight", { configurable: true, value: 230 });
		const boundedByViewport = mobileSuggestionPosition(input, new win.DOMRect(180, 118, 0, 17), 140, 0, row);
		assert.deepEqual(boundedByViewport, { top: 143, maxHeight: 79 });

		// 4. 上下均放不下一行、拖动高度手柄或光标滚出可见区时返回 null 隐藏。
		Object.defineProperty(win, "innerHeight", { configurable: true, value: 150 });
		assert.equal(mobileSuggestionPosition(input, new win.DOMRect(180, 84, 0, 24), 200, 0, row), null);
		Object.defineProperty(win, "innerHeight", { configurable: true, value: 844 });
		content.classList.add("is-height-dragging");
		assert.equal(mobileSuggestionPosition(input, new win.DOMRect(180, 347, 0, 24), 140, 0, row), null);
		content.classList.remove("is-height-dragging");
		assert.equal(mobileSuggestionPosition(input, new win.DOMRect(180, 600, 0, 24), 140, 0, row), null);
	} finally {
		dom.window.close();
	}
});

test("getDesktopSuggestionPosition: leaves vertical gap below cursor, flips above with gap near bottom edge, and clamps tight height without overlapping", () => {
	// 1. 下方空间充足：保持 8px 间距，不紧贴或压到光标行。
	assert.deepEqual(
		getDesktopSuggestionPosition({ top: 100, bottom: 121 }, 160, 0, 800),
		{ top: 129, maxHeight: 240 },
	);

	// 2. 下方空间紧凑但仍宽于上方：按扣除间距后的剩余空间缩高，不向上反推压住光标行。
	assert.deepEqual(
		getDesktopSuggestionPosition({ top: 80, bottom: 100 }, 200, 0, 250),
		{ top: 108, maxHeight: 130 },
	);

	// 3. 靠近视口底部：向上翻转且底边与光标顶部同样留 8px 间距。
	const flipped = getDesktopSuggestionPosition({ top: 530, bottom: 551 }, 200, 0, 600);
	assert.deepEqual(flipped, { top: 322, maxHeight: 240 });
	assert.equal(flipped.top + 200, 522);

	// 4. 极窄视口上下均无空间时返回 0 高度交由调用方隐藏。
	assert.equal(getDesktopSuggestionPosition({ top: 10, bottom: 30 }, 160, 0, 20).maxHeight, 0);
});
