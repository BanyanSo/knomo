import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";

test("真实浏览器触摸选择保留光标和输入层，候选仍可原生滚动", { skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT }, async t => {
	const { chromium } = require(process.env.KNOMO_LAYOUT_PLAYWRIGHT!);
	const bundle = await build({
		stdin: { contents: 'export { renderKnomoComposer } from "./src/ui/KnomoComposer"; export { MobileComposerController } from "./src/ui/MobileComposerController"; export { KnomoTagSuggest } from "./src/ui/KnomoTagSuggest"; export { KnomoWikiLinkSuggest } from "./src/ui/KnomoWikiLinkSuggest";', resolveDir: process.cwd(), loader: "ts" },
		bundle: true, write: false, format: "iife", globalName: "SuggestTouch",
		plugins: [{ name: "obsidian-host", setup(builder) {
			builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "host" }));
			builder.onLoad({ filter: /.*/, namespace: "host" }, () => ({ contents: 'export const Platform={isMobile:true}; export const getLanguage=()=>"en"; export const requireApiVersion=()=>true; export const setIcon=()=>{}; export const addIcon=()=>{}; export const prepareFuzzySearch=q=>text=>text.toLowerCase().includes(q.toLowerCase())?{score:0,matches:[]}:null; export const renderResults=(el,text)=>{el.textContent=text;};' }));
		} }],
	});
	const browser = await chromium.launch({ channel: process.env.KNOMO_LAYOUT_BROWSER || "msedge", headless: true });
	try {
		const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
		const errors: string[] = [];
		page.on("pageerror", (error: Error) => errors.push(error.message));
		const css = readFileSync("styles.css", "utf8");
		const names = ["alpha", "beta", ...Array.from({ length: 24 }, (_, i) => `tag${i}`)];
		for (const theme of ["theme-light", "theme-dark"]) {
			await page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}
				body{margin:0;font:16px Arial;--background-primary:#fff;--background-secondary:#eee;--text-normal:#222;--text-muted:#666;--background-modifier-border:#ccc;--interactive-accent:#6479e5;--input-height:32px;--font-ui-small:14px;--font-ui-medium:16px;--size-4-2:8px;--size-4-3:12px;--size-4-4:16px}
				body.theme-dark{--background-primary:#222;--background-secondary:#333;--text-normal:#eee;--text-muted:#bbb}
				#root{height:100vh}.suggestion-container{padding:4px;background:var(--background-primary);border-radius:8px}.suggestion{overflow-y:auto;max-height:inherit}.suggestion-item{padding:8px;line-height:20px}
			</style><body class="is-mobile ${theme}"><div id="root" class="knomo-plugin is-layout-mobile"></div></body>`);
			await page.addScriptTag({ content: bundle.outputFiles[0].text });
			await page.evaluate((names: string[]) => {
				Object.assign(Node.prototype, { instanceOf(this: Node, constructor: typeof Node) { return this instanceof constructor; } });
				Object.assign(HTMLElement.prototype, {
					createEl(this: HTMLElement, tag: string, options: any = {}) {
						const element = document.createElement(tag); element.className = options.cls ?? "";
						if (options.text) element.textContent = options.text;
						for (const [key, value] of Object.entries(options.attr ?? {})) element.setAttribute(key, String(value));
						return this.appendChild(element);
					},
					createDiv(this: any, options: any) { return this.createEl("div", options); },
					createSpan(this: any, options: any) { return this.createEl("span", options); },
					setAttr(this: HTMLElement, key: string, value: string) { this.setAttribute(key, value); },
					setAttrs(this: HTMLElement, values: Record<string, string>) { for (const [key, value] of Object.entries(values)) this.setAttribute(key, value); },
					setCssProps(this: HTMLElement, values: Record<string, string>) { for (const [key, value] of Object.entries(values)) this.style.setProperty(key, value); },
					setText(this: HTMLElement, text: string) { this.textContent = text; }, empty(this: HTMLElement) { this.replaceChildren(); },
					addClass(this: HTMLElement, cls: string) { this.classList.add(cls); }, removeClass(this: HTMLElement, cls: string) { this.classList.remove(cls); },
					toggleClass(this: HTMLElement, cls: string, value: boolean) { this.classList.toggle(cls, value); },
					hasClass(this: HTMLElement, cls: string) { return this.classList.contains(cls); }, detach(this: HTMLElement) { this.remove(); },
				});
				const api = (window as any).SuggestTouch;
				const root = document.getElementById("root")!;
				const parts = api.renderKnomoComposer(root, { dailyEnabled: true, draftContent: "", createHiddenText: (parent: HTMLElement, name: string, text: string) => {
					const label = parent.appendChild(document.createElement("span")); label.id = name; label.textContent = text; return name;
				}, createIconButton: (parent: any, _icon: string, label: string, cls: string, action: string) => parent.createEl("button", { cls, attr: { "aria-label": label, "data-action": action } }) });
				const input = parts.inputEl;
				const state = { images: false, composing: false, open: false, closes: 0, nativeEnds: 0, removedEarly: 0 };
				const events: unknown[] = [];
				for (const type of ["pointerdown", "touchstart", "pointerup", "touchend", "mousedown", "click", "blur"]) window.addEventListener(type, event => {
					const e = event as any;
					events.push({ type, target: e.target.className, prevented: e.defaultPrevented, cancelable: e.cancelable, focused: document.activeElement === input, x: e.clientX ?? e.changedTouches?.[0]?.clientX, y: e.clientY ?? e.changedTouches?.[0]?.clientY });
				}, true);
				let suggest: any;
				let releaseSuggest: (() => void) | undefined;
				const controller = new api.MobileComposerController({
					getWindow: () => window, getDocument: () => document, getContainerEl: () => root, getRootEl: () => root,
					getComposerEl: () => parts.composerEl, getInputEl: () => input, getComposerBarEl: () => parts.composerBarEl, getReferencePreviewEl: () => parts.referencePreviewEl,
					canDragClose: () => !state.images, canChangeHeight: () => !state.composing,
					onGeometryChange: () => suggest?.repositionMobile(),
					getLayout: () => "mobile", isComposerOpen: () => state.open, setComposerOpen: (open: boolean) => { state.open = open; }, getCardFlowScrollTop: () => 0,
					registerBackdropClick: (element: HTMLElement, handler: EventListener) => element.addEventListener("click", handler),
					closeComposerKeepingDraft: () => { state.closes++; suggest?.close(); controller.closeKeepingDraft(); },
					focusInputNow: () => input.composer.view.focus(), resizeInput: () => { input.composer.view.scrollDOM.style.maxHeight = controller.getMaxInputHeight() + "px"; },
					syncRootState() {}, syncComposerMode() {}, updateSendButtonState() {}, updateCancelEditButtonState() {},
				});
				controller.prepare(); controller.open();
				window.dispatchEvent(new CustomEvent("keyboardDidShow", { detail: { keyboardHeight: 300 } }));
				input.addEventListener("composer-change", () => { if (suggest?.refresh) suggest.refresh(); else suggest?.refreshForCursor(); });
				let activePopup: Element | null = null;
				window.addEventListener("touchend", event => { if (event.isTrusted) { state.nativeEnds++; if (activePopup && !activePopup.isConnected) state.removedEarly++; } }, true);
				let tagNames = names;
				let publishTags = () => {};
				const coordsAtPos = input.composer.coordsAtPos.bind(input.composer);
				const files = names.map(basename => ({ basename, path: basename + ".md", extension: "md" }));
				const app = { vault: { on() {}, getMarkdownFiles: () => files, getAbstractFileByPath: (path: string) => files.find(file => file.path === path) ?? null }, metadataCache: { fileToLinktext: (file: any) => file.basename, getFirstLinkpathDest: (name: string) => files.find(file => file.basename === name) } };
				(window as any).suggestFixture = {
					controller, input, state,
					open(kind: string) {
						releaseSuggest?.();
						suggest?.destroy?.(); suggest?.close();
						tagNames = names;
						input.composer.reset(kind === "tag" ? "prefix # suffix" : "prefix [[]] suffix"); input.setSelectionRange(kind === "tag" ? 8 : 9, kind === "tag" ? 8 : 9); input.composer.view.focus();
						suggest = kind === "tag" ? new api.KnomoTagSuggest(app, input, () => {}, {
							watchSuggestions: (refresh: () => void) => { publishTags = refresh; return () => {}; },
							getSnapshot: () => ({ status: "ready", revision: 1, suggestions: tagNames }),
						})
							: new api.KnomoWikiLinkSuggest(app, input, { listboxId: "browser-links", getSourcePath: () => "Daily/today.md", onInputChanged() {}, closeTagSuggest() {}, registerVaultEvent() {} });
						if (kind === "tag") { releaseSuggest = suggest.registerLifecycle(); suggest.open(); } else {
							const onKeydown = (event: KeyboardEvent) => { suggest.handleKeydown(event); };
							input.addEventListener("keydown", onKeydown, true);
							releaseSuggest = () => input.removeEventListener("keydown", onKeydown, true);
							suggest.openForCurrentRange();
						}
						activePopup = document.querySelector(".knomo-native-suggest");
					},
					publishTags(next: string[]) {
						tagNames = next;
						publishTags();
						activePopup = document.querySelector(".knomo-native-suggest");
					},
					setAnchor(mode: "normal" | "tiny" | "missing") {
						input.composer.coordsAtPos = mode === "normal" ? coordsAtPos : () => mode === "missing" ? null : new DOMRect(20, 82, 0, 20);
						window.dispatchEvent(new Event("resize"));
					},
					confirmationKey(key: string) {
						return suggest.handleKeydown(new KeyboardEvent("keydown", { key, cancelable: true }));
					},
					snapshot: () => ({ ...state, events, phase: controller.getPhase(), value: input.value, cursor: input.selectionStart, focused: document.activeElement === input }),
				};
			}, names);
			await page.waitForTimeout(300);
			const open = async (kind: string) => { await page.evaluate((kind: string) => (window as any).suggestFixture.open(kind), kind); await page.waitForTimeout(100); };
			const snapshot = () => page.evaluate(() => (window as any).suggestFixture.snapshot());
			const cdp = await page.context().newCDPSession(page);
			const list = page.locator(".knomo-suggest-list");
			const scrollList = async (distance: number) => {
				const rect = await list.boundingBox();
				assert.ok(rect);
				const point = { x: rect.x + rect.width / 2, y: distance < 0 ? rect.y + rect.height - 20 : rect.y + 20 };
				await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
				for (let i = 1; i <= 6; i++) {
					await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: point.x, y: point.y + distance * i / 6 }] });
					await page.waitForTimeout(20);
				}
				await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
				return rect;
			};
			const settledScrollTop = () => list.evaluate(async (element: HTMLElement) => {
				let last = element.scrollTop;
				let settledFrames = 0;
				while (settledFrames < 8) {
					await new Promise(requestAnimationFrame);
					const current = element.scrollTop;
					settledFrames = current === last ? settledFrames + 1 : 0;
					last = current;
				}
				return last;
			});
			for (const kind of ["tag", "link"]) {
				await t.test(`height controls keep the same editor and reposition ${kind} (${theme})`, async () => {
					const toggle = page.locator(".knomo-height-toggle");
					const panel = page.locator(".knomo-mobile-composer-content");
					const before = await panel.boundingBox();
					const input = await page.locator(".knomo-composer-input-area").boundingBox();
					assert.ok(input.y - before.y <= 32, JSON.stringify({ before, input }));
					for (const control of [toggle, page.locator(".knomo-height-handle")]) {
						const hits = await control.evaluate((button: HTMLElement, inputTop: number) => {
							const rect = button.getBoundingClientRect();
							const x = rect.left + rect.width / 2;
							const hit = (y: number) => button.contains(document.elementFromPoint(x, y));
							return [rect.height >= 44, rect.bottom <= inputTop, hit(rect.bottom - 43), hit(rect.bottom - 1), hit(inputTop + 2)];
						}, input.y);
						assert.deepEqual(hits, [true, true, true, true, false]);
					}
					await open(kind);
					await toggle.tap();
					await page.waitForTimeout(120);
					const after = await panel.boundingBox();
					assert.ok(after.height > before.height + 50, JSON.stringify({ before, after, state: await snapshot() }));
					assert.equal((await snapshot()).focused, true);
					assert.equal(await toggle.getAttribute("aria-expanded"), "true");
					const row = await list.boundingBox();
					const editor = await page.locator(".cm-scroller").boundingBox();
					assert.ok(row.y > editor.y && row.y + row.height <= editor.y + editor.height + 1, JSON.stringify({ row, editor }));
					await page.locator(".knomo-height-handle").tap();
					await page.waitForTimeout(80);
					assert.equal(await toggle.getAttribute("aria-expanded"), "false");
					assert.equal((await panel.boundingBox()).height, before.height);
					assert.equal((await snapshot()).closes, 0, JSON.stringify(await snapshot()));
					await page.evaluate(() => (window as any).suggestFixture.setAnchor("missing"));
					await list.waitFor({ state: "hidden", timeout: 1200 });
					for (const key of ["Enter", "Tab"]) assert.equal(await page.evaluate((key: string) => (window as any).suggestFixture.confirmationKey(key), key), false);
					await page.evaluate(() => (window as any).suggestFixture.setAnchor("normal"));
				});
				for (const hold of [0, 650]) {
					await open(kind);
					const rect = await page.locator(".knomo-native-suggest .suggestion-item").nth(1).boundingBox();
					assert.ok(rect);
					const point = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
					const geometry = await page.evaluate((point: { x: number; y: number }) => ({ hit: document.elementFromPoint(point.x, point.y)?.outerHTML.slice(0, 150), elements: [".cm-content", ".knomo-mobile-composer-layer", ".knomo-mobile-composer-content", ".knomo-native-suggest"].map(selector => { const element = document.querySelector<HTMLElement>(selector)!; return { selector, rect: element.getBoundingClientRect().toJSON(), style: element.getAttribute("style"), classes: element.className }; }) }), point);
					assert.equal(await page.evaluate((point: { x: number; y: number }) => document.elementFromPoint(point.x, point.y)?.closest(".suggestion-item")?.textContent, point), "beta", JSON.stringify({ rect, point, geometry }));
					await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
					if (hold) await page.waitForTimeout(hold);
					await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
					await page.waitForTimeout(150);
					const state = await snapshot();
					assert.equal(state.value, kind === "tag" ? "prefix #beta suffix" : "prefix [[beta]] suffix", JSON.stringify(state));
					assert.equal(state.cursor, kind === "tag" ? 13 : 15);
					assert.equal(state.focused, true); assert.equal(state.open, true); assert.equal(state.closes, 0); assert.equal(state.removedEarly, 0);
				}
				await open(kind);
				const rect = await scrollList(-84);
				assert.ok(await list.evaluate((element: HTMLElement) => element.scrollTop) > 0);
				assert.equal((await snapshot()).value, kind === "tag" ? "prefix # suffix" : "prefix [[]] suffix");
				if (kind === "tag") {
					const scrollTop = await settledScrollTop();
					await page.evaluate(() => (window as any).suggestFixture.publishTags(["alpha", "beta", ...Array.from({ length: 25 }, (_, i) => `tag${i}`)]));
					await page.waitForTimeout(80);
					assert.equal(await list.evaluate((element: HTMLElement) => element.scrollTop), scrollTop);
					const tapPoint = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
					const visibleTag = await page.evaluate(({ x, y }: { x: number; y: number }) =>
						document.elementFromPoint(x, y)?.closest(".suggestion-item")?.textContent, tapPoint);
					assert.match(visibleTag ?? "", /^tag\d+$/);
					await page.touchscreen.tap(tapPoint.x, tapPoint.y);
					assert.equal((await snapshot()).value, `prefix #${visibleTag} suffix`);
				}
			}
			await open("tag");
			const beta = await page.locator(".knomo-tag-suggest-popover .suggestion-item").nth(1).boundingBox();
			assert.ok(beta);
			await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: beta.x + 15, y: beta.y + 15 }] });
			await page.evaluate(() => (window as any).suggestFixture.publishTags(["gamma", "alpha"]));
			await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
			assert.equal((await snapshot()).value, "prefix # suffix");
			assert.equal((await snapshot()).closes, 0);
			await page.evaluate(() => (window as any).suggestFixture.setAnchor("tiny"));
			await page.locator(".knomo-tag-suggest-popover").waitFor({ state: "hidden" });
			for (const key of ["Enter", "Tab"]) {
				assert.equal(await page.evaluate((key: string) => (window as any).suggestFixture.confirmationKey(key), key), false);
			}
			await page.evaluate(() => (window as any).suggestFixture.setAnchor("normal"));
			await page.locator(".knomo-tag-suggest-popover").waitFor({ state: "visible" });
			assert.equal(await page.evaluate(() => (window as any).suggestFixture.confirmationKey("Enter")), true);
			assert.equal((await snapshot()).value, "prefix #gamma suffix");
			const popup = page.locator(".knomo-tag-suggest-popover");
			const activeTag = popup.locator('[aria-selected="true"]');
			const activeTagIsVisible = () => activeTag.evaluate((row: HTMLElement) => {
				const bounds = row.getBoundingClientRect(), listBounds = row.parentElement!.getBoundingClientRect();
				return bounds.top >= listBounds.top - 1 && bounds.bottom <= listBounds.bottom + 1;
			});
			const prependTags = async () => {
				await page.evaluate((tags: string[]) => (window as any).suggestFixture.publishTags(tags), ["new1", "new2", "new3", ...names]);
				await popup.waitFor({ state: "visible" });
			};
			await t.test(`tag refresh keeps the keyboard selection in view (${theme})`, async () => {
				await open("tag");
				await page.keyboard.press("End");
				const previousScrollTop = await settledScrollTop();
				assert.equal(await activeTagIsVisible(), true);
				await prependTags();
				assert.equal(await activeTag.textContent(), "tag23");
				assert.equal(await activeTagIsVisible(), true);
				assert.ok(await settledScrollTop() > previousScrollTop);
				await page.keyboard.press("Enter");
				assert.equal((await snapshot()).value, "prefix #tag23 suffix");
			});
			await t.test(`tag refresh preserves touch scrolling after keyboard navigation (${theme})`, async () => {
				await open("tag");
				await page.keyboard.press("End");
				const keyboardScrollTop = await settledScrollTop();
				await scrollList(100);
				const manualScrollTop = await settledScrollTop();
				assert.ok(manualScrollTop < keyboardScrollTop);
				await prependTags();
				assert.equal(await settledScrollTop(), manualScrollTop);
				assert.equal(await activeTag.textContent(), "tag23");
				assert.equal(await activeTagIsVisible(), false);
				await page.keyboard.press("End");
				assert.equal(await activeTagIsVisible(), true);
			});
			await t.test(`mobile tag confirms only after its anchor becomes available (${theme})`, async () => {
				await page.evaluate(() => (window as any).suggestFixture.setAnchor("missing"));
				try {
					await open("tag");
					assert.equal(await popup.count(), 1);
					assert.equal(await popup.isVisible(), false);
					for (const key of ["Enter", "Tab"]) {
						assert.equal(await page.evaluate((key: string) => (window as any).suggestFixture.confirmationKey(key), key), false, key);
					}
					assert.equal((await snapshot()).value, "prefix # suffix");
					await page.keyboard.press("Enter");
					assert.equal((await snapshot()).value, "prefix #\n suffix");
					await open("tag");
				} finally {
					await page.evaluate(() => (window as any).suggestFixture.setAnchor("normal"));
				}
				await popup.waitFor({ state: "visible" });
				await page.keyboard.press("Enter");
				assert.equal((await snapshot()).value, "prefix #alpha suffix");
			});
			await t.test(`handle drag restores before closing and cancels safely (${theme})`, async () => {
				const handle = page.locator(".knomo-height-handle");
				const drag = async (dy: number, cancel = false) => {
					const rect = await handle.boundingBox();
					const x = rect.x + rect.width / 2, y = rect.y + 20;
					await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
					await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + dy }] });
					await page.waitForTimeout(130);
					const during = await handle.boundingBox();
					await cdp.send("Input.dispatchTouchEvent", { type: cancel ? "touchCancel" : "touchEnd", touchPoints: [] });
					await page.waitForTimeout(240);
					return during.y - rect.y;
				};
				const edit = await snapshot();
				assert.ok(Math.abs(await drag(-80) + 80) < 2);
				assert.equal(await handle.getAttribute("aria-expanded"), "true");
				await drag(110, true);
				assert.equal(await handle.getAttribute("aria-expanded"), "true");
				await drag(110);
				assert.equal(await handle.getAttribute("aria-expanded"), "false");
				// 先向下拖入关闭位再反向拖回展开，验证跟手位移与平移/裁剪变量清理且不误关。
				{
					const rect = await handle.boundingBox();
					const x = rect.x + rect.width / 2, y = rect.y + 20;
					await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
					await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + 48 }] });
					await page.waitForTimeout(120);
					const downDuring = await handle.boundingBox();
					assert.ok(Math.abs((downDuring.y - rect.y) - 48) < 2);
					await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y - 90 }] });
					await page.waitForTimeout(120);
					const upDuring = await handle.boundingBox();
					assert.ok(Math.abs((upDuring.y - rect.y) + 90) < 2);
					await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
					await page.waitForTimeout(240);
					assert.equal(await handle.getAttribute("aria-expanded"), "true");
					assert.equal((await snapshot()).closes, 0);
					const residue = await page.evaluate(() => {
						const content = document.querySelector<HTMLElement>(".knomo-mobile-composer-content")!;
						return [
							content.style.getPropertyValue("--knomo-mobile-composer-translate"),
							content.style.getPropertyValue("--knomo-mobile-composer-clip-path"),
						];
					});
					assert.deepEqual(residue, ["", ""]);
					await drag(110);
					assert.equal(await handle.getAttribute("aria-expanded"), "false");
				}
				// 短距离下拖松手应回弹，不关闭且不残留位移。
				assert.ok(Math.abs(await drag(36) - 36) < 2);
				assert.equal((await snapshot()).closes, 0);
				assert.equal(await page.evaluate(() => document.querySelector<HTMLElement>(".knomo-mobile-composer-content")!.style.getPropertyValue("--knomo-mobile-composer-translate")), "");
				await page.evaluate(() => (window as any).suggestFixture.state.images = true);
				await drag(100);
				assert.equal((await snapshot()).closes, 0);
				await page.evaluate(() => (window as any).suggestFixture.state.images = false);
				await drag(100);
				await page.waitForTimeout(180);
				assert.equal((await snapshot()).closes, 1);
				await page.evaluate(() => (window as any).suggestFixture.controller.open());
				await page.waitForTimeout(500);
				assert.equal((await snapshot()).value, edit.value);
			});
			await t.test(`link and tag keep selected last item visible on panel shrink while preserving manual scroll (${theme})`, async () => {
				const toggle = page.locator(".knomo-height-toggle");
				try {
					for (const [kind, expectedLast] of [["link", "tag15"], ["tag", "tag23"]] as const) {
						if (await toggle.getAttribute("aria-expanded") !== "true") {
							await toggle.tap();
							await page.waitForTimeout(120);
						}
						assert.equal(await toggle.getAttribute("aria-expanded"), "true");
						await open(kind);
						await page.keyboard.press("End");
						const activeRow = page.locator('.knomo-native-suggest [aria-selected="true"]');
						const rowIsVisible = () => activeRow.evaluate((row: HTMLElement) => {
							const bounds = row.getBoundingClientRect(), listBounds = row.parentElement!.getBoundingClientRect();
							return bounds.top >= listBounds.top - 1 && bounds.bottom <= listBounds.bottom + 1;
						});
						assert.equal(await activeRow.textContent(), expectedLast);
						assert.equal(await rowIsVisible(), true);
						// 收缩面板后，键盘选中的末项应保持在可见范围内。
						await toggle.tap();
						await page.waitForTimeout(160);
						assert.equal(await toggle.getAttribute("aria-expanded"), "false");
						assert.equal(await activeRow.textContent(), expectedLast);
						assert.equal(await rowIsVisible(), true, `${kind}: selected last item must stay visible after panel shrinks`);
						// 空间不足时隐藏并阻止误确认，恢复空间后可继续确认。
						await page.evaluate(() => (window as any).suggestFixture.setAnchor("tiny"));
						await page.locator(".knomo-native-suggest").waitFor({ state: "hidden" });
						for (const key of ["Enter", "Tab"]) {
							assert.equal(await page.evaluate((key: string) => (window as any).suggestFixture.confirmationKey(key), key), false, `${kind}:${key}`);
						}
						await page.evaluate(() => (window as any).suggestFixture.setAnchor("normal"));
						await page.locator(".knomo-native-suggest").waitFor({ state: "visible" });
						// 手动触摸滚动后使末项完全离开可见区域：直接按 Enter/Tab 不插入且保留手动滚动位置，重新键盘导航再恢复可见。
						const beforeManual = await settledScrollTop();
						await scrollList(180);
						await scrollList(180);
						const manualTop = await settledScrollTop();
						assert.ok(manualTop < beforeManual);
						assert.equal(await rowIsVisible(), false, `${kind}: last item should be scrolled out of view`);
						const beforeBlocked = (await snapshot()).value;
						for (const key of ["Enter", "Tab"]) {
							await page.keyboard.press(key);
							assert.equal((await snapshot()).value, beforeBlocked, `${kind}:${key} must not confirm off-screen row`);
							assert.equal(await settledScrollTop(), manualTop, `${kind}:${key} must preserve manual scroll`);
							assert.equal(await page.locator(".knomo-native-suggest").isVisible(), true, `${kind}:${key} must keep popover open`);
						}
						await page.keyboard.press("End");
						assert.equal(await rowIsVisible(), true);
						await page.keyboard.press("Enter");
						assert.equal((await snapshot()).value, kind === "tag" ? `prefix #${expectedLast} suffix` : `prefix [[${expectedLast}]] suffix`);
					}
				} finally {
					await page.evaluate(() => (window as any).suggestFixture.setAnchor("normal"));
					if (await toggle.getAttribute("aria-expanded") === "true") {
						await toggle.tap();
						await page.waitForTimeout(120);
					}
				}
			});
			await t.test(`equal height and ten interrupted closes retain reading position and selection (${theme})`, async () => {
				const toggle = page.locator(".knomo-height-toggle");
				await toggle.tap();
				await page.evaluate(() => {
					const { input } = (window as any).suggestFixture;
					input.composer.reset("长文阅读与草稿校验。\n".repeat(100));
					const editor = input.composer.view;
					editor.dispatch({ selection: { anchor: input.value.length, head: input.value.length - 4 } });
				});
				await page.waitForTimeout(150);
				assert.equal(await toggle.getAttribute("aria-disabled"), "true");
				const before = await page.evaluate(() => {
					const { input } = (window as any).suggestFixture;
					const scroll = input.composer.view.scrollDOM;
					scroll.scrollTop = 600;
					return scroll.scrollTop;
				});
				assert.ok(before > 0);
				const target = await toggle.boundingBox();
				await page.touchscreen.tap(target.x + 22, target.y + 22);
				await page.evaluate(async () => {
					const { controller } = (window as any).suggestFixture;
					for (let i = 0; i < 10; i++) {
						controller.closeKeepingDraft();
						await new Promise(resolve => setTimeout(resolve, 50));
						controller.open();
						await new Promise(resolve => setTimeout(resolve, 50));
					}
				});
				await page.waitForTimeout(350);
				const reading = await page.evaluate(() => {
					const { input, controller } = (window as any).suggestFixture;
					const { state, scrollDOM } = input.composer.view;
					return { top: scrollDOM.scrollTop, direction: state.selection.main.anchor - state.selection.main.head, phase: controller.getPhase() };
				});
				assert.deepEqual(reading, { top: before, direction: 4, phase: "open" });
				await page.evaluate(() => (window as any).suggestFixture.input.composer.reset("短文"));
				await page.waitForTimeout(120);
				assert.equal(await toggle.getAttribute("aria-expanded"), "true");
				assert.equal(await toggle.getAttribute("aria-disabled"), "false");
				await toggle.tap();
			});
			await t.test(`tight dock keeps feedback and actions above keyboard (${theme})`, async () => {
				await page.evaluate(() => {
					const { input } = (window as any).suggestFixture;
					input.composer.reset("正文");
					const ref = document.querySelector(".knomo-reference-preview")!;
					ref.classList.add("is-visible");
					const text = ref.appendChild(document.createElement("div"));
					text.className = "knomo-reference-content";
					text.textContent = "引用样例".repeat(80);
					document.querySelector(".knomo-status")!.textContent = "Please try again. ".repeat(15);
					window.dispatchEvent(new CustomEvent("keyboardWillShow", { detail: { keyboardHeight: 644 } }));
				});
				await page.waitForTimeout(320);
				const bounds = await page.evaluate(() => [".cm-scroller", ".knomo-composer-bar", ".knomo-status"].map(s => document.querySelector(s)!.getBoundingClientRect().toJSON()));
				assert.ok(bounds[0].height >= 22 && bounds[0].top >= 0 && bounds[1].bottom <= 200 && bounds[2].bottom <= 201 && bounds[2].height >= 20, JSON.stringify(bounds));
			});
			assert.ok((await snapshot()).nativeEnds > 0);
			await cdp.detach();
		}
		await t.test("desktop tag and link hide without room or anchor and keep ARIA in sync", async () => {
			const desktop = await browser.newPage({ viewport: { width: 800, height: 600 } });
			desktop.on("pageerror", (error: Error) => errors.push(error.message));
			try {
				await desktop.setContent(`<style>${css}
					body{margin:0;font:16px Arial;--background-primary:#fff;--background-secondary:#eee;--text-normal:#222;--text-muted:#666;--background-modifier-border:#ccc;--interactive-accent:#6479e5;--input-height:32px;--font-ui-small:14px;--font-ui-medium:16px;--size-4-2:8px;--size-4-3:12px;--size-4-4:16px}
					#root{padding:120px 24px}.suggestion-container{padding:4px;background:var(--background-primary);border-radius:8px}.suggestion{overflow-y:auto;max-height:inherit}.suggestion-item{padding:8px;line-height:20px}
				</style><body class="theme-light"><div id="root" class="knomo-plugin is-layout-desktop-wide"></div></body>`);
				await desktop.addScriptTag({ content: bundle.outputFiles[0].text });
				await desktop.evaluate((names: string[]) => {
					Object.assign(Node.prototype, { instanceOf(this: Node, constructor: typeof Node) { return this instanceof constructor; } });
					Object.assign(HTMLElement.prototype, {
						createEl(this: HTMLElement, tag: string, options: any = {}) {
							const element = document.createElement(tag); element.className = options.cls ?? "";
							if (options.text) element.textContent = options.text;
							for (const [key, value] of Object.entries(options.attr ?? {})) element.setAttribute(key, String(value));
							return this.appendChild(element);
						},
						createDiv(this: any, options: any) { return this.createEl("div", options); },
						createSpan(this: any, options: any) { return this.createEl("span", options); },
						setAttr(this: HTMLElement, key: string, value: string) { this.setAttribute(key, value); },
						setAttrs(this: HTMLElement, values: Record<string, string>) { for (const [key, value] of Object.entries(values)) this.setAttribute(key, value); },
						setCssProps(this: HTMLElement, values: Record<string, string>) { for (const [key, value] of Object.entries(values)) this.style.setProperty(key, value); },
						setText(this: HTMLElement, text: string) { this.textContent = text; }, empty(this: HTMLElement) { this.replaceChildren(); },
						addClass(this: HTMLElement, cls: string) { this.classList.add(cls); }, removeClass(this: HTMLElement, cls: string) { this.classList.remove(cls); },
						toggleClass(this: HTMLElement, cls: string, value: boolean) { this.classList.toggle(cls, value); },
						hasClass(this: HTMLElement, cls: string) { return this.classList.contains(cls); }, detach(this: HTMLElement) { this.remove(); },
					});
					const api = (window as any).SuggestTouch;
					const root = document.getElementById("root")!;
					const parts = api.renderKnomoComposer(root, { dailyEnabled: true, draftContent: "", createHiddenText: (parent: HTMLElement, name: string, text: string) => {
						const label = parent.appendChild(document.createElement("span")); label.id = name; label.textContent = text; return name;
					}, createIconButton: (parent: any, _icon: string, label: string, cls: string, action: string) => parent.createEl("button", { cls, attr: { "aria-label": label, "data-action": action } }) });
					const input = parts.inputEl;
					const coordsAtPos = input.composer.coordsAtPos.bind(input.composer);
					const files = names.map(basename => ({ basename, path: basename + ".md", extension: "md" }));
					const app = { vault: { on() {}, getMarkdownFiles: () => files, getAbstractFileByPath: (path: string) => files.find(file => file.path === path) ?? null }, metadataCache: { fileToLinktext: (file: any) => file.basename, getFirstLinkpathDest: (name: string) => files.find(file => file.basename === name) } };
					const tagSuggest = new api.KnomoTagSuggest(app, input, () => {}, {
						watchSuggestions: () => () => {},
						getSnapshot: () => ({ status: "ready", revision: 1, suggestions: names }),
					});
					tagSuggest.registerLifecycle();
					const linkSuggest = new api.KnomoWikiLinkSuggest(app, input, {
						listboxId: "desktop-links", getSourcePath: () => "Daily/today.md", onInputChanged() {},
						closeTagSuggest: () => tagSuggest.close(), registerVaultEvent() {},
					});
					input.addEventListener("keydown", (event: KeyboardEvent) => {
						linkSuggest.handleKeydown(event);
					}, true);
					(window as any).desktopSuggest = {
						open(kind: "tag" | "link") {
							tagSuggest.close(); linkSuggest.close();
							input.composer.reset(kind === "tag" ? "prefix #" : "prefix [[]]");
							const cursor = kind === "tag" ? 8 : 9;
							input.setSelectionRange(cursor, cursor);
							input.composer.view.focus();
							if (kind === "tag") tagSuggest.open(); else linkSuggest.openForCurrentRange();
						},
						setAnchor(mode: "normal" | "missing") {
							input.composer.coordsAtPos = mode === "normal" ? coordsAtPos : () => null;
							window.dispatchEvent(new Event("resize"));
						},
						confirmKey(kind: "tag" | "link", key: string) {
							const suggest = kind === "tag" ? tagSuggest : linkSuggest;
							return suggest.handleKeydown(new KeyboardEvent("keydown", { key, cancelable: true }));
						},
						state() {
							const controls = input.getAttribute("aria-controls");
							const active = input.getAttribute("aria-activedescendant");
							return {
								value: input.value,
								controls,
								expanded: input.getAttribute("aria-expanded"),
								activeConnected: Boolean(active && document.getElementById(active)?.isConnected),
							};
						},
					};
				}, names);
				for (const kind of ["tag", "link"] as const) {
					await desktop.setViewportSize({ width: 800, height: 600 });
					await desktop.evaluate((kind: "tag" | "link") => (window as any).desktopSuggest.open(kind), kind);
					const popup = desktop.locator(kind === "tag" ? ".knomo-tag-suggest-popover" : ".knomo-link-suggest-popover");
					await popup.waitFor({ state: "visible" });
					assert.equal((await desktop.evaluate(() => (window as any).desktopSuggest.state())).expanded, "true");
					// 丢失坐标隐藏，不消费 Enter / Tab
					await desktop.evaluate(() => (window as any).desktopSuggest.setAnchor("missing"));
					await popup.waitFor({ state: "hidden" });
					for (const key of ["Enter", "Tab"]) {
						assert.equal(await desktop.evaluate(([k, key]: [any, string]) => (window as any).desktopSuggest.confirmKey(k, key), [kind, key]), false);
					}
					assert.equal((await desktop.evaluate(() => (window as any).desktopSuggest.state())).controls, null);
					// 恢复坐标后再次缩小视口到容不下一行
					await desktop.evaluate(() => (window as any).desktopSuggest.setAnchor("normal"));
					await popup.waitFor({ state: "visible" });
					await desktop.setViewportSize({ width: 800, height: 50 });
					await popup.waitFor({ state: "hidden" });
					for (const key of ["Enter", "Tab"]) {
						assert.equal(await desktop.evaluate(([k, key]: [any, string]) => (window as any).desktopSuggest.confirmKey(k, key), [kind, key]), false);
					}
					// 恢复视口后：先验证选中末项并手动滚出可见区域时阻止直接 Enter/Tab 确认且保留滚动位置，再重新导航确认。
					await desktop.setViewportSize({ width: 800, height: 600 });
					await popup.waitFor({ state: "visible" });
					const initialValue = (await desktop.evaluate(() => (window as any).desktopSuggest.state())).value;
					await desktop.keyboard.press("End");
					const listLocator = popup.locator(":scope > .knomo-suggest-list");
					const activeDesktopRow = popup.locator('[aria-selected="true"]');
					const expectedDesktopLast = await activeDesktopRow.textContent();
					assert.ok(expectedDesktopLast);
					await listLocator.evaluate((list: HTMLElement) => {
						list.scrollTop = 0;
						list.dispatchEvent(new Event("scroll"));
					});
					const offScreen = await activeDesktopRow.evaluate((row: HTMLElement) => {
						const rowRect = row.getBoundingClientRect();
						const listRect = row.parentElement!.getBoundingClientRect();
						return rowRect.bottom <= listRect.top + 1 || rowRect.top >= listRect.bottom - 1;
					});
					assert.equal(offScreen, true, `${kind}: desktop selected last item should be off-screen`);
					for (const key of ["Enter", "Tab"]) {
						await desktop.evaluate(([k, key]: [any, string]) => (window as any).desktopSuggest.confirmKey(k, key), [kind, key]);
						assert.equal((await desktop.evaluate(() => (window as any).desktopSuggest.state())).value, initialValue, `${kind}:${key}`);
						assert.equal(await listLocator.evaluate((list: HTMLElement) => list.scrollTop), 0, `${kind}:${key}`);
					}
					await desktop.keyboard.press("Home");
					assert.equal(await desktop.evaluate((k: any) => (window as any).desktopSuggest.confirmKey(k, "Enter"), kind), true);
					const after = await desktop.evaluate(() => (window as any).desktopSuggest.state());
					assert.equal(after.value, kind === "tag" ? "prefix #alpha " : "prefix [[alpha]]");
					assert.equal(after.controls, null);
					assert.equal(after.expanded, "false");
				}
			} finally {
				await desktop.close();
			}
		});
		assert.deepEqual(errors, []);
	} finally { await browser.close(); }
});

test("移动端 # 与 [[ 候选框共用跟随光标定位、手柄重叠命中、独立模态层级与键盘边界策略", { skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT }, async t => {
	const { chromium } = require(process.env.KNOMO_LAYOUT_PLAYWRIGHT!);
	const bundle = await build({
		stdin: {
			contents: 'export { renderKnomoComposer } from "./src/ui/KnomoComposer"; export { MobileComposerController } from "./src/ui/MobileComposerController"; export { KnomoTagSuggest } from "./src/ui/KnomoTagSuggest"; export { KnomoWikiLinkSuggest } from "./src/ui/KnomoWikiLinkSuggest";',
			resolveDir: process.cwd(),
			loader: "ts",
		},
		bundle: true, write: false, format: "iife", globalName: "SuggestPositionSuite",
		plugins: [{
			name: "obsidian-host",
			setup(builder) {
				builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "host" }));
				builder.onLoad({ filter: /.*/, namespace: "host" }, () => ({
					contents: 'export const Platform={isMobile:true}; export const getLanguage=()=>"en"; export const requireApiVersion=()=>true; export const setIcon=()=>{}; export const addIcon=()=>{}; export const prepareFuzzySearch=q=>text=>text.toLowerCase().includes(q.toLowerCase())?{score:0,matches:[]}:null; export const renderResults=(el,text)=>{el.textContent=text;};',
				}));
			},
		}],
	});
	const browser = await chromium.launch({ channel: process.env.KNOMO_LAYOUT_BROWSER || "msedge", headless: true });
	try {
		const page = await browser.newPage({ viewport: { width: 420, height: 844 }, isMobile: true, hasTouch: true });
		const errors: string[] = [];
		page.on("pageerror", (error: Error) => errors.push(error.message));
		const css = readFileSync("styles.css", "utf8");
		const fixedCandidates = ["alpha", "beta", "gamma"];
		await page.setContent(`<meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}
			body{margin:0;font:16px Arial;--background-primary:#fff;--background-secondary:#eee;--text-normal:#222;--text-muted:#666;--background-modifier-border:#ccc;--interactive-accent:#6479e5;--input-height:32px;--font-ui-small:14px;--font-ui-medium:16px;--size-4-2:8px;--size-4-3:12px;--size-4-4:16px;--layer-modal:50}
			#root{height:100vh}.suggestion-container{padding:4px;background:var(--background-primary);border-radius:8px}.suggestion{overflow-y:auto;max-height:inherit}.suggestion-item{padding:8px;line-height:20px}
			.modal-container{position:fixed;inset:0;display:none;align-items:center;justify-content:center;background:rgba(0,0,0,.45);z-index:var(--layer-modal)}
			.modal-container .modal{width:280px;padding:20px;background:var(--background-primary);border-radius:12px}
		</style><body class="is-mobile theme-light"><div id="root" class="knomo-plugin is-layout-mobile"></div>
		<div id="independent-modal" class="modal-container knomo-confirm-backdrop"><div class="modal"><button id="modal-cancel" type="button">Cancel</button></div></div></body>`);
		await page.addScriptTag({ content: bundle.outputFiles[0].text });
		await page.evaluate((names: string[]) => {
			Object.assign(Node.prototype, { instanceOf(this: Node, constructor: typeof Node) { return this instanceof constructor; } });
			Object.assign(HTMLElement.prototype, {
				createEl(this: HTMLElement, tag: string, options: any = {}) {
					const element = document.createElement(tag); element.className = options.cls ?? "";
					if (options.text) element.textContent = options.text;
					for (const [key, value] of Object.entries(options.attr ?? {})) element.setAttribute(key, String(value));
					return this.appendChild(element);
				},
				createDiv(this: any, options: any) { return this.createEl("div", options); },
				createSpan(this: any, options: any) { return this.createEl("span", options); },
				setAttr(this: HTMLElement, key: string, value: string) { this.setAttribute(key, value); },
				setAttrs(this: HTMLElement, values: Record<string, string>) { for (const [key, value] of Object.entries(values)) this.setAttribute(key, value); },
				setCssProps(this: HTMLElement, values: Record<string, string>) { for (const [key, value] of Object.entries(values)) this.style.setProperty(key, value); },
				setText(this: HTMLElement, text: string) { this.textContent = text; }, empty(this: HTMLElement) { this.replaceChildren(); },
				addClass(this: HTMLElement, cls: string) { this.classList.add(cls); }, removeClass(this: HTMLElement, cls: string) { this.classList.remove(cls); },
				toggleClass(this: HTMLElement, cls: string, value: boolean) { this.classList.toggle(cls, value); },
				hasClass(this: HTMLElement, cls: string) { return this.classList.contains(cls); }, detach(this: HTMLElement) { this.remove(); },
			});
			const api = (window as any).SuggestPositionSuite;
			const root = document.getElementById("root")!;
			const parts = api.renderKnomoComposer(root, {
				dailyEnabled: true,
				draftContent: "",
				createHiddenText: (parent: HTMLElement, name: string, text: string) => {
					const label = parent.appendChild(document.createElement("span")); label.id = name; label.textContent = text; return name;
				},
				createIconButton: (parent: any, _icon: string, label: string, cls: string, action: string) =>
					parent.createEl("button", { cls, attr: { "aria-label": label, "data-action": action } }),
			});
			const input = parts.inputEl;
			const state = { open: false, closes: 0, inputChanges: 0 };
			let suggest: any;
			let releaseSuggest: (() => void) | undefined;
			const controller = new api.MobileComposerController({
				getWindow: () => window, getDocument: () => document, getContainerEl: () => root, getRootEl: () => root,
				getComposerEl: () => parts.composerEl, getInputEl: () => input, getComposerBarEl: () => parts.composerBarEl, getReferencePreviewEl: () => parts.referencePreviewEl,
				canDragClose: () => true, canChangeHeight: () => true,
				onGeometryChange: () => suggest?.repositionMobile(),
				getLayout: () => "mobile", isComposerOpen: () => state.open, setComposerOpen: (open: boolean) => { state.open = open; }, getCardFlowScrollTop: () => 0,
				registerBackdropClick: (element: HTMLElement, handler: EventListener) => element.addEventListener("click", handler),
				closeComposerKeepingDraft: () => { state.closes++; suggest?.close(); controller.closeKeepingDraft(); },
				focusInputNow: () => input.composer.view.focus(),
				resizeInput: () => { input.composer.view.scrollDOM.style.maxHeight = controller.getMaxInputHeight() + "px"; },
				syncRootState() {}, syncComposerMode() {}, updateSendButtonState() {}, updateCancelEditButtonState() {},
			});
			controller.prepare();
			controller.open();
			window.dispatchEvent(new CustomEvent("keyboardDidShow", { detail: { keyboardHeight: 300 } }));
			const files = names.map(basename => ({ basename, path: `${basename}.md`, extension: "md" }));
			const app = {
				vault: { on() {}, getMarkdownFiles: () => files, getAbstractFileByPath: (path: string) => files.find(file => file.path === path) ?? null },
				metadataCache: { fileToLinktext: (file: any) => file.basename, getFirstLinkpathDest: (name: string) => files.find(file => file.basename === name) },
			};
			(window as any).positionFixture = {
				movePane(left: number, width: number) {
					document.body.classList.toggle("is-tablet", width > 0);
					root.classList.toggle("is-tablet-pane", width > 0);
					root.style.marginLeft = left + "px";
					root.style.width = width ? width + "px" : "";
					root.style.marginTop = width ? "88px" : "";
					root.style.height = width ? "calc(100vh - 88px)" : "";
					controller.updateMeasurements();
				},
				open(kind: "tag" | "link", text: string, cursor: number) {
					releaseSuggest?.();
					suggest?.destroy?.();
					suggest?.close();
					state.inputChanges = 0;
					input.composer.reset(text);
					input.setSelectionRange(cursor, cursor);
					input.composer.view.focus();
					suggest = kind === "tag"
						? new api.KnomoTagSuggest(app, input, () => { state.inputChanges++; }, {
							watchSuggestions: () => () => {},
							getSnapshot: () => ({ status: "ready", revision: 1, suggestions: names }),
						})
						: new api.KnomoWikiLinkSuggest(app, input, {
							listboxId: "position-suite-links",
							getSourcePath: () => "Daily/today.md",
							onInputChanged: () => { state.inputChanges++; },
							closeTagSuggest() {},
							registerVaultEvent() {},
						});
					if (kind === "tag") {
						releaseSuggest = suggest.registerLifecycle();
						suggest.open();
					} else {
						const onKeydown = (event: KeyboardEvent) => { suggest.handleKeydown(event); };
						input.addEventListener("keydown", onKeydown, true);
						releaseSuggest = () => input.removeEventListener("keydown", onKeydown, true);
						suggest.openForCurrentRange();
					}
				},
				moveCursor(kind: "tag" | "link", cursor: number) {
					input.setSelectionRange(cursor, cursor);
					input.composer.view.focus();
					if (kind === "tag") suggest.refresh();
					else suggest.refreshForCursor();
				},
				setKeyboard(height: number) {
					window.dispatchEvent(new CustomEvent("keyboardDidShow", { detail: { keyboardHeight: height } }));
				},
				confirmationKey(key: string) {
					return suggest.handleKeydown(new KeyboardEvent("keydown", { key, cancelable: true }));
				},
				metrics() {
					const popup = document.querySelector<HTMLElement>(".knomo-native-suggest");
					const handle = document.querySelector<HTMLElement>(".knomo-height-handle")!;
					const panel = document.querySelector<HTMLElement>(".knomo-mobile-composer-content")!;
					const scroller = document.querySelector<HTMLElement>(".cm-scroller")!;
					const cursorRect = input.composer.coordsAtPos(input.selectionStart);
					const popupRect = popup?.getBoundingClientRect();
					const rows = popup ? Array.from(popup.querySelectorAll<HTMLElement>(".suggestion-item"), row => ({
						text: row.textContent?.trim() ?? "",
						rect: row.getBoundingClientRect().toJSON(),
					})) : [];
					return {
						value: input.value,
						cursor: input.selectionStart,
						focused: document.activeElement === input,
						closes: state.closes,
						inputChanges: state.inputChanges,
						expanded: handle.getAttribute("aria-expanded"),
						popupVisible: popup !== null && getComputedStyle(popup).visibility === "visible",
						popupMountedOnBody: popup?.parentElement === document.body,
						popupZIndex: popup ? getComputedStyle(popup).zIndex : null,
						cursorRect: cursorRect?.toJSON() ?? null,
						popupRect: popupRect?.toJSON() ?? null,
						handleRect: handle.getBoundingClientRect().toJSON(),
						panelRect: panel.getBoundingClientRect().toJSON(),
						scrollerRect: scroller.getBoundingClientRect().toJSON(),
						rows,
					};
				},
			};
		}, fixedCandidates);
		await page.waitForTimeout(300);
		const cdp = await page.context().newCDPSession(page);
		const tapPoint = async (x: number, y: number) => {
			await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
			await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
		};
		const waitFrames = () => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

		for (const kind of ["tag", "link"] as const) {
			await t.test(`${kind}: follows cursor over handle, handles overlap tap without triggering handle or cursor jump, respects modal and keyboard bounds`, async () => {
				try {
				const prefix = "1234567890123456789 ";
				const trigger = kind === "tag" ? "#" : "[[]]";
				const line = `${prefix}${trigger} suffix`;
				const text = `${line}\n${line}`;
				const line1Cursor = kind === "tag" ? prefix.length + 1 : prefix.length + 2;
				const line2Cursor = line.length + 1 + line1Cursor;

				// 1. 光标放在第一行手柄附近，再移到第二行，两处均留足可见空间。
				await page.evaluate(({ kind, text, cursor }: { kind: "tag" | "link"; text: string; cursor: number }) => {
					(window as any).positionFixture.setKeyboard(300);
					(window as any).positionFixture.open(kind, text, cursor);
				}, { kind, text, cursor: line1Cursor });
				await page.waitForTimeout(120);
				await waitFrames();
				const line1 = await page.evaluate(() => (window as any).positionFixture.metrics());
				assert.equal(line1.popupVisible, true);
				assert.equal(line1.popupMountedOnBody, true);

				await page.evaluate(({ kind, cursor }: { kind: "tag" | "link"; cursor: number }) => {
					(window as any).positionFixture.moveCursor(kind, cursor);
				}, { kind, cursor: line2Cursor });
				await page.waitForTimeout(120);
				await waitFrames();
				const line2 = await page.evaluate(() => (window as any).positionFixture.metrics());
				assert.equal(line2.popupVisible, true);

				t.diagnostic(JSON.stringify({
					kind,
					line1: {
						cursorTop: Math.round(line1.cursorRect.top),
						popupTop: Math.round(line1.popupRect.top),
						popupBottom: Math.round(line1.popupRect.bottom),
						handleTop: Math.round(line1.handleRect.top),
						handleBottom: Math.round(line1.handleRect.bottom),
					},
					line2: {
						cursorTop: Math.round(line2.cursorRect.top),
						popupTop: Math.round(line2.popupRect.top),
						popupBottom: Math.round(line2.popupRect.bottom),
					},
				}));

				const cursorDeltaY = line2.cursorRect.top - line1.cursorRect.top;
				assert.ok(cursorDeltaY > 12, `${kind}: cursor must move to next line, delta=${cursorDeltaY}`);
				assert.ok(line1.popupRect.top >= 52 && line1.popupRect.bottom <= line1.cursorRect.top - 6,
					`${kind}: line1 popover should sit cleanly above cursor: ${JSON.stringify(line1)}`);
				assert.ok(line2.popupRect.top >= 52 && line2.popupRect.bottom <= line2.cursorRect.top - 6,
					`${kind}: line2 popover should sit cleanly above cursor: ${JSON.stringify(line2)}`);
				assert.ok(Math.abs((line2.popupRect.top - line1.popupRect.top) - cursorDeltaY) <= 2,
					`${kind}: popover top must follow cursor across lines (delta=${line2.popupRect.top - line1.popupRect.top}, cursorDelta=${cursorDeltaY})`);
				assert.ok(Math.abs((line2.popupRect.bottom - line1.popupRect.bottom) - cursorDeltaY) <= 2,
					`${kind}: popover bottom must follow cursor across lines (delta=${line2.popupRect.bottom - line1.popupRect.bottom}, cursorDelta=${cursorDeltaY})`);

				// 2. 切回第一行，验证候选框与手柄实际重叠：列表外手柄仍可切换高度，重叠处点选只插入一次且高度不变。
				await page.evaluate(({ kind, cursor }: { kind: "tag" | "link"; cursor: number }) => {
					(window as any).positionFixture.moveCursor(kind, cursor);
				}, { kind, cursor: line1Cursor });
				await page.waitForTimeout(120);
				await waitFrames();
				const overlapState = await page.evaluate(() => (window as any).positionFixture.metrics());
				const handleRect = overlapState.handleRect;
				const popupRect = overlapState.popupRect;
				const overlapRow = overlapState.rows.find((row: any) =>
					Math.min(row.rect.right, handleRect.right) - Math.max(row.rect.left, handleRect.left) > 8
					&& Math.min(row.rect.bottom, handleRect.bottom) - Math.max(row.rect.top, handleRect.top) > 8);
				assert.ok(overlapRow, `${kind}: expected a candidate row overlapping the handle: ${JSON.stringify({ popupRect, handleRect, rows: overlapState.rows })}`);

				// 列表外的手柄区域仍可操作：点击手柄露出部分应展开面板，再点一次恢复原高度。
				const outsideX = handleRect.left + 6;
				const outsideY = handleRect.top + handleRect.height / 2;
				assert.ok(outsideX < popupRect.left - 1, `${kind}: handle left edge should remain exposed outside popover`);
				const outsideHitIsHandle = await page.evaluate(({ x, y }: { x: number; y: number }) =>
					document.querySelector(".knomo-height-handle")!.contains(document.elementFromPoint(x, y)), { x: outsideX, y: outsideY });
				assert.equal(outsideHitIsHandle, true, `${kind}: exposed handle area must hit handle`);
				const regularPanelHeight = overlapState.panelRect.height;
				await tapPoint(outsideX, outsideY);
				await page.waitForTimeout(140);
				const expandedState = await page.evaluate(() => (window as any).positionFixture.metrics());
				assert.equal(expandedState.expanded, "true", `${kind}: tapping exposed handle must expand panel`);
				assert.ok(expandedState.panelRect.height > regularPanelHeight + 50, `${kind}: panel height must grow when expanded`);
				// 展开后第一行光标靠近顶部护栏，候选框应翻到光标下方且不被裁剪，手柄完整露出可恢复。
				assert.equal(expandedState.popupVisible, true);
				assert.ok(expandedState.popupRect.top >= expandedState.cursorRect.bottom + 6,
					`${kind}: expanded top line should flip below cursor: ${JSON.stringify(expandedState)}`);
				assert.ok(expandedState.popupRect.bottom <= Math.min(expandedState.scrollerRect.bottom, 844 - 300) + 1,
					`${kind}: flipped list must not clip past editor/keyboard: ${JSON.stringify(expandedState)}`);
				const restoreHandle = expandedState.handleRect;
				await tapPoint(restoreHandle.left + restoreHandle.width / 2, restoreHandle.top + restoreHandle.height / 2);
				await page.waitForTimeout(140);
				await waitFrames();
				const restoredState = await page.evaluate(() => (window as any).positionFixture.metrics());
				assert.equal(restoredState.expanded, "false");
				assert.ok(Math.abs(restoredState.panelRect.height - regularPanelHeight) <= 1);

				// 3. 独立模态界面打开时，候选框不得盖过模态界面。
				await page.evaluate(() => {
					const modal = document.getElementById("independent-modal")!;
					modal.style.display = "flex";
				});
				const modalHit = await page.evaluate(() => {
					const popup = document.querySelector<HTMLElement>(".knomo-native-suggest")!;
					const modal = document.getElementById("independent-modal")!;
					const rect = popup.getBoundingClientRect();
					const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
					return { modalHit: modal.contains(hit), popupHit: popup.contains(hit) };
				});
				assert.deepEqual(modalHit, { modalHit: true, popupHit: false }, `${kind}: independent modal must stay above suggest popover`);
				await page.evaluate(() => { document.getElementById("independent-modal")!.style.display = "none"; });

				// 4. 在实际与手柄重叠的候选项中心触摸点击：只插入一次、面板高度不变、光标停在插入项后。
				const overlapX = (Math.max(overlapRow.rect.left, handleRect.left) + Math.min(overlapRow.rect.right, handleRect.right)) / 2;
				const overlapY = (Math.max(overlapRow.rect.top, handleRect.top) + Math.min(overlapRow.rect.bottom, handleRect.bottom)) / 2;
				const overlapHit = await page.evaluate(({ x, y }: { x: number; y: number }) => {
					const hit = document.elementFromPoint(x, y);
					return {
						rowText: hit?.closest(".suggestion-item")?.textContent?.trim() ?? null,
						hitHandle: document.querySelector(".knomo-height-handle")!.contains(hit),
					};
				}, { x: overlapX, y: overlapY });
				assert.equal(overlapHit.rowText, overlapRow.text, `${kind}: overlap hit must land on candidate row`);
				assert.equal(overlapHit.hitHandle, false, `${kind}: overlap hit must not land on handle`);

				await tapPoint(overlapX, overlapY);
				await page.waitForTimeout(160);
				const afterOverlapTap = await page.evaluate(() => (window as any).positionFixture.metrics());
				const expectedInsertedLine = kind === "tag"
					? `${prefix}#${overlapRow.text} suffix`
					: `${prefix}[[${overlapRow.text}]] suffix`;
				const expectedCursor = kind === "tag"
					? prefix.length + 1 + overlapRow.text.length + 1
					: prefix.length + 2 + overlapRow.text.length + 2;
				assert.equal(afterOverlapTap.value, `${expectedInsertedLine}\n${line}`);
				assert.equal(afterOverlapTap.cursor, expectedCursor, `${kind}: cursor must remain right after inserted item`);
				assert.equal(afterOverlapTap.focused, true);
				assert.equal(afterOverlapTap.inputChanges, 1, `${kind}: selection must commit exactly once`);
				assert.equal(afterOverlapTap.expanded, "false", `${kind}: overlap tap must not toggle panel height`);
				assert.ok(Math.abs(afterOverlapTap.panelRect.height - regularPanelHeight) <= 1, `${kind}: panel height must stay unchanged`);
				assert.equal(afterOverlapTap.closes, 0);

				// 5. 光标在第二行且候选项盖住第一行正文时点选：光标停在第二行插入项之后，不能跳到第一行点击坐标处。
				await page.evaluate(({ kind, text, cursor }: { kind: "tag" | "link"; text: string; cursor: number }) => {
					(window as any).positionFixture.open(kind, text, cursor);
				}, { kind, text, cursor: line2Cursor });
				await page.waitForTimeout(120);
				await waitFrames();
				const line2Overlap = await page.evaluate(() => (window as any).positionFixture.metrics());
				const editorRow = line2Overlap.rows.find((row: any) =>
					row.rect.bottom > line2Overlap.scrollerRect.top + 4 && row.rect.top < line2Overlap.cursorRect.top);
				assert.ok(editorRow, `${kind}: expected a candidate row overlapping line1 editor area`);
				await tapPoint(editorRow.rect.left + editorRow.rect.width / 2, editorRow.rect.top + editorRow.rect.height / 2);
				await page.waitForTimeout(160);
				const afterEditorOverlapTap = await page.evaluate(() => (window as any).positionFixture.metrics());
				const expectedLine2Inserted = kind === "tag"
					? `${prefix}#${editorRow.text} suffix`
					: `${prefix}[[${editorRow.text}]] suffix`;
				const expectedLine2Cursor = line.length + 1 + (kind === "tag"
					? prefix.length + 1 + editorRow.text.length + 1
					: prefix.length + 2 + editorRow.text.length + 2);
				assert.equal(afterEditorOverlapTap.value, `${line}\n${expectedLine2Inserted}`);
				assert.equal(afterEditorOverlapTap.cursor, expectedLine2Cursor,
					`${kind}: tapping candidate over line1 text must not jump cursor to tapped position`);
				assert.equal(afterEditorOverlapTap.focused, true);
				t.diagnostic(JSON.stringify({
					kind,
					overlapClick: {
						rowText: overlapRow.text,
						overlapPoint: { x: Math.round(overlapX), y: Math.round(overlapY) },
						cursorAfterHandleOverlap: afterOverlapTap.cursor,
						panelHeightBefore: Math.round(regularPanelHeight),
						panelHeightAfter: Math.round(afterOverlapTap.panelRect.height),
						line2EditorOverlapCursor: afterEditorOverlapTap.cursor,
					},
				}));

				// 6. 靠近键盘或视口边界时：缩短列表不被裁掉；空间彻底不足时隐藏且不响应 Enter/Tab。
				await page.evaluate(({ kind, text, cursor }: { kind: "tag" | "link"; text: string; cursor: number }) => {
					(window as any).positionFixture.open(kind, text, cursor);
					(window as any).positionFixture.setKeyboard(600);
				}, { kind, text, cursor: line1Cursor });
				await page.waitForTimeout(180);
				await waitFrames();
				const tightVisible = await page.evaluate(() => (window as any).positionFixture.metrics());
				if (tightVisible.popupVisible) {
					assert.ok(tightVisible.popupRect.top >= 52 - 1, `${kind}: shortened list must stay below top guard`);
					assert.ok(tightVisible.popupRect.bottom <= 844 - 600 + 1, `${kind}: shortened list must stay above keyboard`);
				}
				await page.evaluate(() => (window as any).positionFixture.setKeyboard(700));
				await page.waitForTimeout(180);
				await waitFrames();
				const hiddenState = await page.evaluate(() => (window as any).positionFixture.metrics());
				assert.equal(hiddenState.popupVisible, false, `${kind}: popover must hide when neither side fits a row`);
				for (const key of ["Enter", "Tab"]) {
					assert.equal(await page.evaluate((key: string) => (window as any).positionFixture.confirmationKey(key), key), false, `${kind}:${key}`);
				}
				assert.equal((await page.evaluate(() => (window as any).positionFixture.metrics())).value, text);
				} finally {
					await page.evaluate(() => {
						document.getElementById("independent-modal")!.style.display = "none";
						(window as any).positionFixture.setKeyboard(300);
					});
					await page.waitForTimeout(180);
					await waitFrames();
					const toggle = page.locator(".knomo-height-toggle");
					if (await toggle.getAttribute("aria-expanded") === "true" && await toggle.getAttribute("aria-disabled") !== "true") {
						await toggle.tap();
						await page.waitForTimeout(160);
						await waitFrames();
					}
				}
			});
		}
		await t.test("Tablet panel and active suggestions stay inside a moving pane with the keyboard open", async () => {
			await page.setViewportSize({ width: 1133, height: 844 });
			await waitFrames();
			const move = async (left: number, width: number) => {
				await page.evaluate(([x, w]: number[]) => (window as any).positionFixture.movePane(x, w), [left, width]);
				await waitFrames();
			};
			for (const kind of ["tag", "link"]) {
				await page.evaluate((native: boolean) => {
					document.body.classList.toggle("has-native-chrome", native);
					document.querySelector(".knomo-mobile-composer-layer")!.classList.toggle("is-native-mobile", native);
				}, kind === "link");
				await move(0, 1133);
				const prefix = "测试输入保持光标位置 ";
				const text = prefix + (kind === "tag" ? "# suffix" : "[[]] suffix");
				const cursor = prefix.length + (kind === "tag" ? 1 : 2);
				await page.evaluate((args: [string, string, number]) => {
					const fixture = (window as any).positionFixture;
					fixture.setKeyboard(300);
					fixture.open(...args);
				}, [kind, text, cursor]);
				await page.waitForTimeout(180);
				for (const [left, width] of [[0, 1133], [240, 834], [240, 360], [0, 360], [220, 640]]) {
					await move(left, width);
					const m = await page.evaluate(() => (window as any).positionFixture.metrics());
					assert.equal(m.panelRect.width, Math.min(width, 720));
					assert.equal(m.panelRect.left, left + (width - m.panelRect.width) / 2);
					assert.ok(m.focused && m.value === text && m.cursor === cursor);
					assert.ok(m.popupVisible && m.popupRect.left >= m.panelRect.left && m.popupRect.right <= m.panelRect.right, JSON.stringify(m));
					assert.ok(m.popupRect.top >= 88 && m.popupRect.bottom <= 544);
					const send = await page.locator(".knomo-send-button").boundingBox();
					assert.ok(send && send.x >= m.panelRect.left && send.x + send.width <= m.panelRect.right && send.y + send.height <= 550);
				}
				await page.locator(".knomo-suggest-list .suggestion-item").first().tap();
				const selected = await page.evaluate(() => (window as any).positionFixture.metrics());
				assert.ok(selected.value.includes("alpha") && selected.focused);
				assert.equal(selected.inputChanges, 1);
			}
			await page.locator(".knomo-height-toggle").tap();
			await page.waitForTimeout(250);
			const expanded = await page.evaluate(() => (window as any).positionFixture.metrics());
			assert.equal(expanded.expanded, "true");
			assert.ok(expanded.panelRect.top >= 88 && expanded.panelRect.top < 120);
			await page.evaluate(() => window.dispatchEvent(new Event("keyboardDidHide")));
			await page.waitForTimeout(300);
			const restored = await page.evaluate(() => (window as any).positionFixture.metrics());
			assert.equal(restored.value, expanded.value);
			assert.equal(restored.cursor, expanded.cursor);
			assert.equal(restored.panelRect.bottom, 844);
			await move(0, 0);
			assert.equal((await page.locator(".knomo-mobile-composer-content").boundingBox()).width, 1133);
		});
		assert.deepEqual(errors, []);
	} finally { await browser.close(); }
});
