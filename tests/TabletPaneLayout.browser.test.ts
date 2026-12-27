import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { build } from "esbuild";
import { ensureObsidianStub } from "./helpers/obsidianStub";

test("Tablet reading, search and create follow the pane across dock changes without remounting", {
	skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT,
}, async () => {
	await ensureObsidianStub();
	const { getMobileContentBottomOcclusion } = await import("../src/ui/MobileNavbarCompactController");
	const { chromium } = require(process.env.KNOMO_LAYOUT_PLAYWRIGHT!) as typeof import("playwright");
	const script = await build({ entryPoints: ["src/ui/TabletPaneLayout.ts"], bundle: true, write: false, globalName: "tablet" });
	const css = readFileSync("styles.css", "utf8");
	const browser = await chromium.launch({ channel: process.env.KNOMO_LAYOUT_BROWSER || "chromium", headless: true });
	try {
		const page = await browser.newPage({ viewport: { width: 1133, height: 744 }, reducedMotion: "reduce" });
		const card = '<article class="knomo-card"><div class="knomo-card-content">' + "平板阅读和分屏测试 ".repeat(12) + "</div></article>";
		for (const native of [false, true]) {
			await page.setContent(`<style>${css}
				body { margin:0; --size-4-2:8px; --size-4-3:12px; --size-4-4:16px; --size-4-6:24px; --font-preferred-size:16px; }
				.workspace-leaf-content { height:100vh; overflow:hidden; }
				.view-content { height:calc(100% - 88px); margin-top:88px; }
				* { transition:none !important; }
			</style><body class="is-mobile is-tablet ${native ? "has-native-chrome" : ""}">
			<div class="workspace-leaf-content" data-type="knomo-view"><div class="view-content">
				<div class="knomo-view knomo-plugin is-layout-mobile is-mobile-compact ${native ? "is-native-mobile" : ""}" style="--knomo-mobile-search-top:96px">
					<div class="knomo-drawer-backdrop"></div>
					<div class="knomo-shell"><div class="knomo-main"><div class="knomo-content-column">
						<div class="knomo-card-flow knomo-fold-layout">${card.repeat(28)}<div class="knomo-card-images--grid"></div><button class="knomo-card-menu">…</button></div>
					</div></div></div>
					<div class="knomo-mobile-search-page" inert>
						<div class="knomo-mobile-search-surface"></div>
						<div class="knomo-mobile-search-header"><div class="knomo-mobile-search-wrap"><input class="knomo-search-input"></div><button class="knomo-mobile-search-close">×</button></div>
						<div class="knomo-mobile-search-content">
							<div class="knomo-mobile-search-quick"><div class="knomo-mobile-search-chip-list">${'<button class="knomo-mobile-search-chip">近 30 天</button>'.repeat(6)}</div></div>
							<div class="knomo-mobile-search-results">${card.repeat(8)}</div>
						</div>
					</div>
				</div></div>
				<button class="knomo-mobile-create-fab ${native ? "is-native-mobile" : ""}">+</button>
			</div></body>`);
			await page.addScriptTag({ content: script.outputFiles[0].text });
			await page.evaluate(() => {
				HTMLElement.prototype.setCssProps = function(props) {
					for (const [key, value] of Object.entries(props)) this.style.setProperty(key, value);
				};
			});
			const resize = (width: number, left: number) => page.evaluate(([w, l]) => {
				const get = (selector: string) => document.querySelector<HTMLElement>(selector)!;
				const host = get(".workspace-leaf-content");
				host.style.width = w + "px";
				host.style.marginLeft = l + "px";
				(window as unknown as { tablet: typeof import("../src/ui/TabletPaneLayout") }).tablet.syncTabletPane(get(".knomo-view"));
				const rect = (selector: string) => get(selector).getBoundingClientRect();
				const fab = rect(".knomo-mobile-create-fab");
				const result = rect(".knomo-mobile-search-results");
				return {
					columns: [".knomo-card-flow", ".knomo-mobile-search-header", ".knomo-mobile-search-results"].map(selector => {
						const box = rect(selector);
						return [box.left, box.width];
					}),
					grid: rect(".knomo-card-images--grid").height,
					top: rect(".knomo-mobile-search-header").top,
					fab: [fab.left, fab.right], fabTop: fab.top, resultHeight: result.height,
					overflow: get(".knomo-card-flow").scrollWidth - get(".knomo-card-flow").clientWidth,
				};
			}, [width, left]);
			await resize(1133, 0);
			await page.evaluate(() => {
				const flow = document.querySelector<HTMLElement>(".knomo-card-flow")!;
				flow.scrollTop = 1300;
				const card = document.elementFromPoint(566, 416)!.closest(".knomo-card")!;
				card.id = "reading";
			});
			await resize(390, 240);
			await page.locator("#reading").evaluate(el => {
				const rect = el.getBoundingClientRect();
				if (rect.bottom < 88 || rect.top > 744) throw Error("Reading target lost after narrowing");
			});
			await page.evaluate(() => {
				const search = document.querySelector<HTMLElement>(".knomo-mobile-search-page")!;
				search.inert = false;
				search.classList.add("is-open");
				document.body.classList.add("knomo-mobile-search-active");
				const input = document.querySelector("input")!;
				input.value = "平板搜索";
				input.focus();
				input.setSelectionRange(1, 3);
			});
			for (const width of [1133, 834, 769, 768, 767, 745, 744, 743, 640, 421, 420, 419, 390, 220]) {
				const left = Math.min(240, 1133 - width);
				const m = await resize(width, left);
				const size = Math.min(720, width - 24);
				for (const column of m.columns) assert.deepEqual(column, [left + (width - size) / 2, size], String(width));
				assert.equal(m.grid, width > 768 ? 136 : width > 420 ? 112 : 108);
				assert.equal(m.top, 96);
				assert.equal(m.overflow, 0);
				assert.ok(m.resultHeight > 100);
				assert.deepEqual(m.fab, [0, 0]);
			}
			assert.deepEqual(await page.locator("input").evaluate((input: HTMLInputElement) => [
				input === document.activeElement, input.value, input.selectionStart, input.selectionEnd,
			]), [true, "平板搜索", 1, 3]);
			await page.locator(".knomo-mobile-search-close").click({ trial: true });
			await page.locator(".knomo-mobile-search-results").evaluate(results => {
				results.scrollTop = results.scrollHeight;
				if (results.lastElementChild!.getBoundingClientRect().bottom > results.getBoundingClientRect().bottom + 1) {
					throw Error("Last search result is clipped");
				}
			});
			await page.evaluate(() => {
				document.body.classList.remove("knomo-mobile-search-active");
				document.querySelector(".knomo-mobile-search-page")!.classList.remove("is-open");
			});
			await resize(0, 0);
			for (const [width, left] of [[1133, 0], [640, 0], [640, 240], [390, 200]]) {
				const m = await resize(width, left);
				assert.ok(m.fab[0] >= left && m.fab[1] <= left + width - 12 && m.fab[1] <= left + width / 2 + 432);
				assert.equal(m.fab[1] - m.fab[0], native ? 52 : 60);
				const lastBottom = await page.evaluate(space => {
					const host = document.querySelector<HTMLElement>(".workspace-leaf-content")!;
					host.style.setProperty("--knomo-mobile-create-fab-occlusion", space + "px");
					const flow = document.querySelector(".knomo-card-flow")!;
					flow.scrollTop = flow.scrollHeight;
					return flow.lastElementChild!.getBoundingClientRect().bottom;
				}, getMobileContentBottomOcclusion(744, m.fabTop));
				assert.ok(lastBottom <= m.fabTop, "Last action must scroll clear of create");
			}
			const hit = await page.evaluate(() => {
				const root = document.querySelector(".knomo-view")!;
				const fab = document.querySelector(".knomo-mobile-create-fab")!.getBoundingClientRect();
				const target = () => document.elementFromPoint(fab.left + 25, fab.top + 25)?.classList;
				root.classList.add("is-drawer-open");
				const blocked = target()?.contains("knomo-drawer-backdrop");
				root.classList.remove("is-drawer-open");
				return [blocked, target()?.contains("knomo-mobile-create-fab")];
			});
			assert.deepEqual(hit, [true, true]);
			await page.evaluate(() => document.body.className = "is-mobile is-phone");
			assert.equal((await resize(1000, 0)).columns[0][1], 976);
		}
	} finally {
		await browser.close();
	}
});

test("Tablet reading survives covered lists, viewport rotation and phone transitions", {
	skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT,
}, async () => {
	const { chromium } = require(process.env.KNOMO_LAYOUT_PLAYWRIGHT!) as typeof import("playwright");
	const script = await build({ entryPoints: ["src/ui/TabletPaneLayout.ts"], bundle: true, write: false, globalName: "tablet" });
	const browser = await chromium.launch({ channel: process.env.KNOMO_LAYOUT_BROWSER || "chromium", headless: true });
	try {
		const page = await browser.newPage({ viewport: { width: 1133, height: 744 }, reducedMotion: "reduce" });
		const card = '<article class="knomo-card"><div class="knomo-card-content">' + "Reading position ".repeat(8) + "</div></article>";
		await page.setContent(`<style>${readFileSync("styles.css", "utf8")}
			body { margin:0; --size-4-2:8px; --size-4-3:12px; --font-preferred-size:16px; }
			.knomo-card-flow { height: 500px; flex:none; overflow:auto; }
			#cover { position:fixed; inset:0; z-index:99999; }
		</style><body class="is-mobile is-tablet">
			<div class="knomo-plugin knomo-view is-layout-mobile is-mobile-compact">
				<div class="knomo-content-column"><div class="knomo-card-flow knomo-fold-layout">${card.repeat(70)}</div></div>
				<div class="knomo-mobile-search-page" inert><div class="knomo-mobile-search-surface"></div>
					<div class="knomo-mobile-search-content"><div class="knomo-mobile-search-results">${card.repeat(70)}</div></div>
				</div>
			</div><div id="cover" hidden></div></body>`);
		await page.addScriptTag({ content: script.outputFiles[0].text });
		const sync = (width: number, phone = false) => page.evaluate(({ width, phone }) => {
			HTMLElement.prototype.setCssProps = function(props) {
				for (const [key, value] of Object.entries(props)) this.style.setProperty(key, value);
			};
			document.body.className = phone ? "is-mobile is-phone" : "is-mobile is-tablet";
			const root = document.querySelector<HTMLElement>(".knomo-view")!;
			root.style.width = width + "px";
			(window as unknown as { tablet: typeof import("../src/ui/TabletPaneLayout") }).tablet.syncTabletPane(root);
		}, { width, phone });
		const flow = page.locator(".knomo-card-flow");
		const center = (list: typeof flow) => list.evaluate(el => {
			el.scrollTop += el.children[30].getBoundingClientRect().top - el.getBoundingClientRect().top - 200;
		});
		const visible = (list: typeof flow) => list.evaluate(el => {
			const box = el.getBoundingClientRect(), target = el.children[30].getBoundingClientRect();
			return target.bottom > box.top && target.top < box.bottom;
		});
		const lost: string[] = [];
		for (const mode of ["search", "composer", "rotation", "phone"]) {
			await sync(1133);
			await center(flow);
			assert.ok(await visible(flow), mode);
			const search = page.locator(".knomo-mobile-search-page");
			if (mode === "search") {
				await search.evaluate((el: HTMLElement) => { el.inert = false; el.classList.add("is-open"); });
				await center(page.locator(".knomo-mobile-search-results"));
			}
			if (mode === "composer") await page.locator("#cover").evaluate((el: HTMLElement) => el.hidden = false);
			const width = mode === "rotation" ? 744 : 390;
			if (mode === "rotation" || mode === "phone") await page.setViewportSize({ width, height: 1133 });
			await sync(width, mode === "phone");
			if (mode === "search") {
				if (!await visible(page.locator(".knomo-mobile-search-results"))) lost.push("results");
				await search.evaluate((el: HTMLElement) => { el.inert = true; el.classList.remove("is-open"); });
			}
			await page.locator("#cover").evaluate((el: HTMLElement) => el.hidden = true);
			if (!await visible(flow)) lost.push(mode);
			await page.setViewportSize({ width: 1133, height: 744 });
			await sync(1133);
			if (!await visible(flow)) lost.push(mode + " return");
		}
		assert.deepEqual(lost, []);
		// 长卡片即使仍可见，原来的句子也可能已滚出屏幕。
		await flow.evaluate(el => {
			const content = el.children[30].querySelector(".knomo-card-content")!;
			content.textContent = "A long paragraph with wrapping words. ".repeat(240);
			const sentence = document.createRange();
			sentence.setStart(content.firstChild!, 4400);
			sentence.setEnd(content.firstChild!, 4410);
			el.scrollTop += sentence.getBoundingClientRect().top - el.getBoundingClientRect().top - 240;
		});
		await page.locator("#cover").evaluate((el: HTMLElement) => el.hidden = false);
		await sync(390);
		await page.locator("#cover").evaluate((el: HTMLElement) => el.hidden = true);
		assert.ok(await flow.evaluate(el => {
			const content = el.children[30].querySelector(".knomo-card-content")!;
			const sentence = document.createRange();
			sentence.setStart(content.firstChild!, 4400);
			sentence.setEnd(content.firstChild!, 4410);
			const rect = sentence.getBoundingClientRect(), bounds = el.getBoundingClientRect();
			return rect.top >= bounds.top && rect.bottom <= bounds.bottom;
		}));
	} finally { await browser.close(); }
});

test("Narrow tablet date grid keeps seven independent touch targets", {
	skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT,
}, async () => {
	const { chromium } = require(process.env.KNOMO_LAYOUT_PLAYWRIGHT!) as typeof import("playwright");
	const browser = await chromium.launch({ channel: process.env.KNOMO_LAYOUT_BROWSER || "chromium", headless: true });
	try {
		const page = await browser.newPage({ hasTouch: true, reducedMotion: "reduce" });
		await page.setContent(`<style>${readFileSync("styles.css", "utf8")}
			body { --size-4-1:4px; --border-width:1px; }
			#panel { position:relative; height:300px; }
		</style><body class="is-mobile is-tablet">
		<div class="knomo-plugin is-layout-mobile is-tablet-composer knomo-mobile-composer-layer is-active is-open">
			<div id="panel"><div class="knomo-time-buoy-picker is-mobile is-open">
				<div class="knomo-time-buoy-picker-grid">${Array.from({length:7}, (_, i) => '<button class="knomo-time-buoy-picker-day">' + i + '</button>').join("")}</div>
			</div></div>
		</div></body>`);
		await page.evaluate(() => document.addEventListener("click", e => document.title += (e.target as HTMLElement).textContent));
		for (const width of [220, 280, 300, 310, 360]) {
			await page.locator("#panel").evaluate((el: HTMLElement, w) => { el.style.width = w + "px"; document.title = ""; }, width);
			const days = page.locator("button");
			assert.ok(await days.evaluateAll(nodes => nodes.every((node, i) => {
				const r = node.getBoundingClientRect();
				return r.width >= 44 && r.height >= 44 && (!i || nodes[i - 1].getBoundingClientRect().right <= r.left);
			})), String(width));
			for (const i of [0, 6, 3]) await days.nth(i).tap({ timeout: 2000 });
			assert.equal(await page.title(), "063");
		}
	} finally { await browser.close(); }
});
