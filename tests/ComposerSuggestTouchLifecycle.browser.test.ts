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
				const state = { open: false, closes: 0, nativeEnds: 0, removedEarly: 0 };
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
				const app = { vault: { on() {}, getMarkdownFiles: () => files }, metadataCache: { fileToLinktext: (file: any) => file.basename, getFirstLinkpathDest: (name: string) => files.find(file => file.basename === name) } };
				(window as any).suggestFixture = {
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
						if (kind === "tag") { releaseSuggest = suggest.registerLifecycle(); suggest.open(); } else { releaseSuggest = undefined; suggest.openForCurrentRange(); }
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
			assert.ok((await snapshot()).nativeEnds > 0);
			await cdp.detach();
		}
		assert.deepEqual(errors, []);
	} finally { await browser.close(); }
});
