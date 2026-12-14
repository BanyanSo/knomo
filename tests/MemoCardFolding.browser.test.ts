import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
import type { Page } from "playwright";

const lines = (count: number, prefix = "Line") => `<p>${Array.from({ length: count }, (_, index) => `${prefix} ${index + 1}.`).join("<br>")}</p>`;
const en = Array.from({ length: 35 }, (_, index) => `Page ${index + 1} records a different detail about the railway station and the local timetable.`).join(" ");
const zh = "窗外的站台开始亮灯。明天第一班车经过海边，记得在出发前找到写着旧地名的那张地图。".repeat(23);
const tasks = `<ol start="9">${Array.from({ length: 15 }, (_, index) => `<li><input type="checkbox" data-task="${index}"> Same task ${index + 1}${index === 0 ? "<ul><li>nested item</li></ul>" : ""}${index === 5 ? '<a href="#next"> First new link</a>' : ""}</li>`).join("")}</ol>`;
const button = "[data-knomo-fold-control]";
const content = ".knomo-card-content";
const article = (id: string, html: string, extra = "") => `<article class="knomo-card" id="${id}"><div class="knomo-card-body"><div class="knomo-card-content markdown-rendered">${html}</div>${extra}</div></article>`;

async function boot(page: Page, markup: string, bundle: string, width: number, theme = "theme-light", lang = "en", mobile = false): Promise<void> {
	page.setDefaultTimeout(7000);
	await page.setViewportSize({ width: width + 20, height: 520 });
	await page.setContent(`<body lang="${lang}" class="${theme}"><main class="knomo-plugin${mobile ? " is-layout-mobile" : ""}"><div class="knomo-card-flow fold-fixture">${markup}</div></main></body>`);
	await page.addStyleTag({ content: readFileSync("styles.css", "utf8") + `
		.knomo-plugin { --knomo-content-font: Arial, sans-serif; --knomo-content-size: 16px; --knomo-text-meta: 12px; }
		.knomo-plugin .fold-fixture { display: block; height: 460px; width: ${width}px; overflow: auto; padding: 0; }
		.fold-fixture article { box-sizing: border-box; }
		.fold-fixture :is(p, li) { font-size: inherit; }
	` });
	await page.locator("#chinese").evaluateAll(els => els.forEach(el => el.classList.add("is-cjk-content")));
	await page.addScriptTag({ content: bundle });
	await page.evaluate(() => {
		Object.assign(HTMLElement.prototype, {
			setCssProps(this: HTMLElement, props: Record<string, string>) {
				for (const [key, value] of Object.entries(props)) this.style.setProperty(key, value);
			},
		});
		const win = window as any;
		const root = document.querySelector(".fold-fixture")!;
		const mounted = () => [...root.querySelectorAll("article")].map(card => ({ card, memo: { id: card.id } }));
		const controller = new win.FoldTest.MemoCardFolding(mounted, () => false);
		controller.bind(root);
		controller.setEnabled(true);
		controller.setList("notes", mounted().map(entry => entry.memo));
		win.fold = { controller, mounted, root, track: (ready = true) => {
			for (const { card, memo } of mounted()) {
				const body = card.querySelector(".knomo-card-content");
				if (body && /[窗以]/.test(body.textContent ?? "")) card.classList.add("is-cjk-content");
				if (body?.hasChildNodes()) controller.track(body, memo.id, ready);
			}
		} };
	});
}

test("Chromium 测量六行预算、完整清单、图文顺序和复杂块回退，并验证续读、快照接管与列表记忆", { skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT }, async t => {
	const { chromium } = require(process.env.KNOMO_LAYOUT_PLAYWRIGHT!) as typeof import("playwright");
	const buildResult = await build({
		stdin: {
			contents: 'export { MemoCardFolding } from "./src/ui/MemoCardFolding"; export { createMemoRenderPlaceholders, makeReadonlyMemoCard } from "./src/ui/MemoRenderPlaceholder";',
			resolveDir: process.cwd(),
		},
		bundle: true, write: false, format: "iife",
		globalName: "FoldTest", plugins: [{ name: "fixture-host", setup(builder) {
			builder.onResolve({ filter: /^obsidian$/ }, () => ({ path: "obsidian", namespace: "fixture-host" }));
			builder.onLoad({ filter: /.*/, namespace: "fixture-host" }, () => ({ contents: 'export const getLanguage = () => document.body.lang;' }));
		} }] });
	const bundle = buildResult.outputFiles[0].text;
	const browser = await chromium.launch({ channel: process.env.KNOMO_LAYOUT_BROWSER || "chromium", headless: true });
	try {
		await t.test("remeasuring an expanded last card keeps the last screen in view", async () => {
			const page = await browser.newPage();
			try {
				for (const prefix of ["", article("above", lines(3))]) {
					await boot(page, prefix + article("last", lines(72)), bundle, 340);
					await page.evaluate(() => (window as any).fold.track());
					await page.locator(button).click();
					const result = await page.evaluate(async () => {
						const { root, controller } = (window as any).fold;
						(document.activeElement as HTMLElement).blur();
						root.scrollTop = root.scrollHeight;
						const last = document.querySelector("#last .knomo-card-content")!;
						const before = last.getBoundingClientRect().bottom;
						root.style.width = "320px";
						controller.remeasure();
						await new Promise(requestAnimationFrame);
						await new Promise(requestAnimationFrame);
						return { before, after: last.getBoundingClientRect().bottom };
					});
					assert.ok(Math.abs(result.before - result.after) <= 1, JSON.stringify(result));
					assert.equal(await page.locator(button).getAttribute("aria-expanded"), "true");
				}
			} finally { await page.close(); }
		});
		await t.test("the visible sentence survives rewrapping a long paragraph in both directions", async () => {
			const page = await browser.newPage();
			try {
				await boot(page, article("last", `<p>${en}</p>`), bundle, 760);
				await page.evaluate(() => (window as any).fold.track());
				await page.locator(button).click();
				const positions = await page.evaluate(async () => {
					const { root } = (window as any).fold;
					const settle = async () => {
						for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
					};
					(document.activeElement as HTMLElement).blur();
					await settle();
					const text = document.querySelector("#last p")!.firstChild as Text;
					const range = document.createRange();
					const start = text.data.indexOf("Page 25 ");
					range.setStart(text, start);
					range.setEnd(text, start + 7);
					const relativeTop = () => range.getBoundingClientRect().top - root.getBoundingClientRect().top;
					root.scrollTop += relativeTop() - 210;
					await settle();
					const result = [relativeTop()];
					for (const width of [320, 760]) {
						root.style.width = width + "px";
						await settle();
						result.push(relativeTop());
					}
					return result;
				});
				assert.ok(positions.every(top => top >= 0 && top < 430), JSON.stringify(positions));
			} finally { await page.close(); }
		});
		await t.test("a selected excerpt survives remeasurement and updates after selection clears", async () => {
			const page = await browser.newPage();
			try {
				await boot(page, article("note", `<p>${en}</p>`), bundle, 760);
				await page.evaluate(() => (window as any).fold.track());
				const excerpt = page.locator("[data-knomo-fold-excerpt]");
				const original = await excerpt.innerText();
				const selected = await excerpt.evaluate(async el => {
					const { controller, root } = (window as any).fold;
					const selection = window.getSelection()!;
					selection.setBaseAndExtent(el.firstChild!, 0, el.firstChild!, 6);
					root.style.width = "300px";
					controller.remeasure();
					await new Promise(requestAnimationFrame);
					await new Promise(requestAnimationFrame);
					return selection.toString();
				});
				assert.equal(selected, "Page 1");
				await page.evaluate(() => window.getSelection()!.removeAllRanges());
				await page.waitForFunction(length => (document.querySelector("[data-knomo-fold-excerpt]")?.textContent?.length ?? Infinity) < length, original.length);
			} finally { await page.close(); }
		});
		await t.test("a single sustained click collapses from the reading continuation on every cycle", async () => {
			const page = await browser.newPage();
			try {
				await boot(page, article("note", `<p>${zh}</p>`) + '<a href="#next">Next</a>', bundle, 640);
				await page.evaluate(() => (window as any).fold.track());
				const toggle = page.locator(button);
				for (let i = 0; i < 2; i++) {
					await toggle.hover();
					assert.ok(await toggle.evaluate(el => {
						const style = getComputedStyle(el);
						return style.borderTopWidth === "0px" && style.backgroundColor === "rgba(0, 0, 0, 0)" && style.boxShadow === "none";
					}));
					await toggle.click();
					assert.equal(await page.locator("[data-knomo-fold-continuation]:focus").count(), 1);
					assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement!).outlineStyle), "none");
					await toggle.click({ delay: 100 });
					assert.equal(await toggle.getAttribute("aria-expanded"), "false");
					assert.equal(await toggle.evaluate(el => getComputedStyle(el).outlineStyle), "none");
				}
				await page.keyboard.press("Tab");
				await page.keyboard.press("Shift+Tab");
				assert.deepEqual(await toggle.evaluate(el => [getComputedStyle(el).textDecorationLine, getComputedStyle(el).outlineStyle]), ["none", "solid"]);
			} finally { await page.close(); }
		});
		await t.test("mobile actions share the last text line with full touch targets", async () => {
			const page = await browser.newPage({ hasTouch: true });
			try {
				await boot(page, article("note", `<p>${zh}<br>${"读".repeat(15)}。</p>`) + article("after", lines(4)), bundle, 320, "theme-light", "zh", true);
				await page.evaluate(() => (window as any).fold.track());
				const toggle = page.locator(button);
				for (const state of ["false", "true"]) {
					assert.equal(await toggle.getAttribute("aria-expanded"), state);
					await toggle.scrollIntoViewIfNeeded();
					const hit = await toggle.evaluate(el => {
						el.scrollIntoView({ block: "center" });
						const rect = el.getBoundingClientRect();
						const prev = el.previousSibling;
						const text = prev?.nodeType === 3 ? prev : prev?.previousSibling;
						if (text?.nodeType !== 3) return null;
						const range = document.createRange();
						range.selectNodeContents(text);
						const last = Array.from(range.getClientRects()).pop()!;
						const p = el.parentElement!;
						const line = parseFloat(getComputedStyle(p).lineHeight);
						const lines = p.getBoundingClientRect().height / line;
						if (rect.height > line || Math.abs(lines - Math.round(lines)) > 0.03 ||
							last.bottom <= rect.top || last.top >= rect.bottom || last.right > rect.left) return null;
						const area = getComputedStyle(el, "::after");
						const top = rect.top + parseFloat(area.top);
						for (const x of [rect.left + 1, rect.left + 43]) {
							for (const y of [top + 1, top + 43]) if (document.elementFromPoint(x, y) !== el) return null;
						}
						return { x: rect.left + 12, y: rect.bottom + 6 };
					});
					assert.ok(hit, state);
					await page.touchscreen.tap(hit.x, hit.y);
				}
				assert.equal(await toggle.getAttribute("aria-expanded"), "false");
				assert.ok(await toggle.evaluate(el => {
					el.scrollIntoView({ block: "center" });
					const meta = document.createElement("div");
					meta.className = "knomo-card-meta knomo-source-reference";
					meta.innerHTML = '<a href="#source" style="display:block;width:100%">Source</a>';
					el.closest("article")!.append(meta);
					const link = meta.firstElementChild!;
					return document.elementFromPoint(el.getBoundingClientRect().left + 5, link.getBoundingClientRect().top + 2) === link;
				}));
			} finally { await page.close(); }
		});
		await t.test("mobile list toggles follow the last visible item and leave tasks and links untouched", async () => {
			const page = await browser.newPage({ hasTouch: true });
			try {
				const list = '<div class="el-ul"><ul>' + '<li><span class="list-bullet"></span>记录</li>'.repeat(10)
					+ '<li><p><a href="#last">末项</a></p></li></ul></div>';
				await boot(page, article("note", list) + article("tasks", tasks), bundle, 340, "theme-dark", "zh", true);
				await page.evaluate(() => (window as any).fold.track());
				for (const id of ["note", "tasks"]) {
					const toggle = page.locator(`#${id} ${button}`);
					for (const state of ["false", "true"]) {
						assert.equal(await toggle.getAttribute("aria-expanded"), state);
						assert.ok(await toggle.evaluate(el => {
							const last = Array.from(el.closest("article")!.querySelectorAll("li")).filter(li => li.offsetHeight).pop()!;
							const rect = el.getBoundingClientRect();
							const range = document.createRange();
							range.selectNodeContents(last);
							range.setEndBefore(el);
							const tail = Array.from(range.getClientRects()).filter(r => r.width).pop()!;
							return last.contains(el) && !el.closest("a") && rect.left >= tail.right - 1 && rect.top < tail.bottom
								&& rect.bottom > tail.top && getComputedStyle(el).textDecorationLine === "none";
						}), id + state);
						await toggle.tap();
					}
					assert.equal(await toggle.getAttribute("aria-expanded"), "false");
				}
				assert.equal(await page.locator("#tasks input:checked").count(), 0);
				assert.equal(await page.locator("#note a").getAttribute("href"), "#last");
			} finally { await page.close(); }
		});
		await t.test("mobile controls and continuation stay outside header and bottom overlays", async () => {
			const page = await browser.newPage();
			try {
				await boot(page, article("above", lines(5)) + article("note", lines(64)) + article("after", `<pre>${"text\n".repeat(90)}</pre>`), bundle, 340);
				await page.evaluate(() => {
					const { root, track } = (window as any).fold;
					root.parentElement.classList.add("is-layout-mobile");
					root.style.scrollPadding = "64px 0px 110px";
					track();
				});
				const toggle = page.locator(`#note ${button}`);
				await toggle.waitFor();
				const result = await toggle.evaluate((el: HTMLElement) => {
					const { root } = (window as any).fold;
					const top = root.getBoundingClientRect().top;
					const { height, width } = el.getBoundingClientRect();
					root.scrollTop = el.getBoundingClientRect().bottom - top - root.clientHeight + 1;
					el.click();
					const line = document.querySelector("[data-knomo-fold-continuation]")!.getClientRects()[0];
					const bottom = line.bottom - top;
					root.scrollTop += el.getBoundingClientRect().bottom - top - 260;
					el.click();
					return { height, width, bottom, top: el.getBoundingClientRect().top - top };
				});
				assert.ok(Math.abs(result.top - 64) <= 1 && result.bottom <= 351, JSON.stringify(result));
				assert.ok(result.height < 28 && result.width > 0, JSON.stringify(result));
			} finally { await page.close(); }
		});
		await t.test("struck text keeps its meaning and trailing links remain navigable after expansion", async () => {
			const page = await browser.newPage();
			try {
				await boot(page, article("old", `<p><del>3pm</del> 5pm ${en}</p>`)
					+ article("strike", `<p><s>3pm</s> 5pm ${en}</p>`)
					+ article("early", `<p>Meet at <a href="#time">5pm</a> ${en}</p>`)
					+ article("late", `<p>${en} <a class="tag" href="#trip">#trip</a> <a href="#map">Map</a></p>`)
					+ article("link", `<p>${en} <a href="#map">Map</a></p>`), bundle, 340);
				await page.evaluate(async () => {
					(window as any).fold.track();
					await new Promise(requestAnimationFrame);
				});
				assert.deepEqual(await page.locator(button).evaluateAll(buttons => buttons.map(el => el.closest("article")!.id)), ["late", "link"]);
				assert.ok(await page.locator("#old del").isVisible());
				assert.ok(await page.locator("#strike s").isVisible());
				assert.ok(await page.locator("#early a").isVisible());
				assert.ok(await page.locator("#late .tag").isHidden());
				await page.locator(`#late ${button}`).press("Enter");
				await page.keyboard.press("Tab");
				assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("href")), "#trip");
				await page.keyboard.press("Tab");
				assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("href")), "#map");
			} finally { await page.close(); }
		});
		await t.test("宽栏与窄栏记录全文、可见末段和净收益", async () => {
			const page = await browser.newPage();
			try {
				const samples = [5, 6, 7, 8, 9].map(count => article(`line-${count}`, lines(count))).join("")
					+ article("reading", `<h2>Travel journal</h2><p>A short introduction.</p><p>${en}</p>`)
					+ article("english", `<p>${en}</p>`)
					+ article("chinese", `<p>${zh}</p>`)
					+ article("similar-a", `<p>Reading notes</p><p>Blue ink marks the first edition. ${en}</p>`)
					+ article("similar-b", `<p>Reading notes</p><p>Red ink marks the second edition. ${en}</p>`)
					+ article("list", tasks)
					+ article("photo", "", '<div class="knomo-card-images">Images</div>')
					+ article("illustrated", `<p>${en}</p>`, '<div class="knomo-card-images">Images</div>')
					+ article("code", `<h2>Setup</h2><p>Read this:</p><pre>${"code\n".repeat(45)}</pre>`)
					+ article("table", `<table><tbody>${"<tr><td>Cell</td></tr>".repeat(28)}</tbody></table>`)
					+ article("callout", `<div class="callout"><blockquote>${lines(20)}</blockquote></div>`);
				for (const [width, theme, lang, mobile] of [[760, "theme-light", "en", false], [320, "theme-light", "en", false], [320, "theme-dark", "en", false], [320, "theme-dark", "zh", false], [320, "theme-dark", "zh", true]] as const) {
					await boot(page, samples, bundle, width, theme, lang, mobile);
					const baseline = await page.locator(`article ${content}`).evaluateAll(elements => Object.fromEntries(elements.map(element => {
						const rect = element.getBoundingClientRect();
						return [element.closest("article")!.id, { width: rect.width, height: rect.height, line: parseFloat(getComputedStyle(element).lineHeight) }];
					})));
					await page.evaluate(() => (window as any).fold.track());
					await page.locator(`#english ${button}`).waitFor();
					for (const id of ["line-5", "line-6", "photo", "code", "table", "callout"]) assert.equal(await page.locator(`#${id} ${button}`).count(), 0, id);
					for (const id of ["line-9", "reading", "english", "chinese", "similar-a", "similar-b", "list", "illustrated"]) {
						assert.equal(await page.locator(`#${id} ${button}`).count(), 1, id);
					}
					const measured = await page.locator("article").evaluateAll(elements => Object.fromEntries(elements.map(card => {
						const body = card.querySelector<HTMLElement>(".knomo-card-content")!;
						const toggle = card.querySelector<HTMLElement>("[data-knomo-fold-control]");
						const shown = body.innerText.replace(toggle?.innerText ?? "", "").trimEnd();
						const rect = body.getBoundingClientRect();
						const F = Math.max(rect.bottom, toggle?.getBoundingClientRect().bottom ?? rect.bottom) - rect.top;
						const original = body.querySelector<HTMLElement>("[data-knomo-fold-hidden]");
						const excerpt = body.querySelector<HTMLElement>("[data-knomo-fold-excerpt]");
						const originalText = Array.from(original?.childNodes ?? []).map(node => node.nodeName === "BR" ? "\n" : node.textContent).join("");
						const suffix = excerpt ? originalText.slice(excerpt.firstChild!.textContent!.length).trimStart() : originalText.trimStart();
						return [card.id, { visible: shown, next: suffix?.slice(0, 65),
							height: rect.height, F, control: !toggle ? null : body.contains(toggle) ? "inline" : "below" }];
					})));
					for (const [id, record] of Object.entries(measured)) {
						if (!record.control) continue;
						const full = baseline[id];
						assert.ok(record.height <= full.line * 6 + 0.5, id);
						assert.ok(full.height - record.F >= full.line - 0.5, id);
					}
					assert.equal(measured["line-7"].control, "inline");
					for (const id of ["english", "chinese", "line-8"]) assert.equal(measured[id].control, "inline", id);
					assert.equal(measured.list.control, "inline");
					assert.equal(await page.locator(`#english ${button}`).innerText(), lang === "zh" ? "展开全文" : "Read full memo");
					assert.match(measured["similar-a"].visible, /Blue ink/);
					assert.match(measured["similar-b"].visible, /Red ink/);
					assert.match(measured["line-9"].next ?? "", /^Line 7\./);
					assert.ok(measured["reading"].next);
					assert.equal(await page.locator(`#illustrated ${button}`).evaluate(el => !!(el.compareDocumentPosition(el.closest("article")!.querySelector(".knomo-card-images")!) & Node.DOCUMENT_POSITION_FOLLOWING)), true);
					assert.equal(await page.locator("#list ol").getAttribute("start"), "9");
					assert.equal(await page.locator("#list li li").isVisible(), true);
					for (const id of ["line-5", "line-6", "line-7", "line-8", "line-9", "reading", "english", "chinese", "list", "illustrated", "code"]) {
						const full = baseline[id], view = measured[id];
						t.diagnostic(JSON.stringify({ id, theme, lang, mobile, ...full, P: view.height, F: view.F, position: view.control, savedLines: (full.height - view.F) / full.line,
							last: view.visible.trimEnd().slice(-42), next: view.next }));
					}
				}
			} finally { await page.close(); }
		});
		await t.test("键盘跳到清单续读位置，原任务与链接地址保持，宽度变化后收起", async () => {
			const page = await browser.newPage();
			try {
				await boot(page, article("first", tasks) + article("second", tasks), bundle, 345);
				await page.evaluate(() => (window as any).fold.track());
				const toggle = page.locator(`#first ${button}`);
				await toggle.waitFor();
				assert.equal(await page.locator("#first a").isVisible(), false);
				assert.doesNotMatch(await page.locator("#first").ariaSnapshot(), /First new link/);
				await page.evaluate(() => {
					const win = window as any;
					win.secondTask = document.querySelector("#first [data-task='5']");
					win.secondTask.addEventListener("change", () => win.clickedTask = win.secondTask.dataset.task);
				});
				await toggle.focus();
				await page.keyboard.press("Enter");
				assert.equal(await toggle.getAttribute("aria-expanded"), "true");
				assert.equal(await page.locator(`#second ${button}`).getAttribute("aria-expanded"), "false");
				assert.equal(await page.evaluate(() => document.activeElement?.matches("#first ol > li")), true);
				await page.keyboard.press("Tab");
				assert.equal(await page.evaluate(() => (document.activeElement as HTMLInputElement).dataset.task), "5");
				await page.keyboard.press("Space");
				assert.equal(await page.evaluate(() => (window as any).clickedTask), "5");
				await page.keyboard.press("Tab");
				assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("href")), "#next");
				await page.locator(".fold-fixture").evaluate((el: HTMLElement) => { el.style.width = "280px"; });
				await page.evaluate(() => new Promise(requestAnimationFrame));
				assert.equal(await toggle.getAttribute("aria-expanded"), "true");
				await toggle.press("Enter");
				assert.equal(await toggle.getAttribute("aria-expanded"), "false");
				assert.equal(await toggle.evaluate(el => el === document.activeElement), true);
				assert.equal(await page.locator("#first [data-task='5']").isVisible(), false);
				assert.equal(await page.evaluate(() => (window as any).secondTask === document.querySelector("#first [data-task='5']")), true);
			} finally { await page.close(); }
		});
		await t.test("长段指针与键盘续读、确认换键、异步上方卡补偿、只读不接管", async () => {
			const page = await browser.newPage();
			try {
				await boot(page, article("upper", '<div data-knomo-render-placeholder>Pending</div>')
					+ article("first", `<p>${en}</p>`) + article("second", `<p>${en}</p>`)
					+ article("footer", lines(55), ""), bundle, 320);
				await page.evaluate(() => {
					const { controller } = (window as any).fold;
					controller.track(document.querySelector("#upper .knomo-card-content"), "upper", false);
					for (const id of ["first", "second"]) controller.track(document.querySelector(`#${id} .knomo-card-content`), id, true);
				});
				const toggle = page.locator(`#first ${button}`);
				await toggle.waitFor();
				const excerpt = await page.locator("#first [data-knomo-fold-excerpt]").evaluate(el => el.firstChild!.textContent!);
				await toggle.click();
				assert.equal(await toggle.getAttribute("aria-expanded"), "true");
				assert.equal(await page.evaluate(() => document.activeElement?.textContent?.trimStart().slice(0, 12)), en.slice(excerpt.length).trimStart().slice(0, 12));
				assert.ok(await page.evaluate(() => (document.activeElement?.getClientRects()[0].top ?? Infinity) < 460));
				await toggle.press("Enter");
				await page.keyboard.press("Enter");
				assert.match(await page.evaluate(() => document.activeElement?.outerHTML ?? ""), /data-knomo-fold-continuation/);
				const result = await page.evaluate(async secondText => {
					const { controller, root, mounted } = (window as any).fold;
					const first = document.querySelector<HTMLElement>("#first")!;
					first.id = "confirmed";
					controller.rebind(first, first.id);
					controller.setList("notes", mounted().map((entry: any) => entry.memo));
					const top = () => document.querySelector("#confirmed")!.getBoundingClientRect().top - root.getBoundingClientRect().top;
					root.scrollTop += top() + 10;
					const before = top();
					const upper = document.querySelector("#upper .knomo-card-content")!;
					controller.beforePublish(upper);
					upper.innerHTML = `<p>${secondText}</p>`;
					controller.published(upper, true);
					await new Promise(requestAnimationFrame);
					await new Promise(requestAnimationFrame);
					return { before, after: top(), upper: upper.querySelector("[data-knomo-fold-excerpt]") !== null };
				}, en);
				assert.ok(result.upper);
				assert.ok(Math.abs(result.before - result.after) <= 1, JSON.stringify(result));
				assert.equal(await page.locator(`#confirmed ${button}`).getAttribute("aria-expanded"), "true");
				await page.evaluate(() => {
					const { controller } = (window as any).fold;
					const first = document.querySelector<HTMLElement>("#confirmed")!;
					const old = first.querySelector(".knomo-card-content")!;
					controller.releaseCard(first);
					first.setAttribute("data-knomo-readonly-transition", "");
					first.remove();
					controller.published(old, true);
					controller.setList(null);
				});
				assert.equal(await page.locator(button).count(), 0);
				await page.evaluate(() => {
					const { controller, mounted, track } = (window as any).fold;
					controller.setList("tag", mounted().map((entry: any) => entry.memo));
					track();
				});
				await page.locator(`#second ${button}`).waitFor();
				await page.evaluate(() => (window as any).fold.controller.setEnabled(false));
				assert.equal(await page.locator(button).count(), 0);
				assert.equal(await page.locator("[data-knomo-fold-hidden]").count(), 0);
			} finally { await page.close(); }
		});
		await t.test("pane isolation, zero width, owner window changes and idle cleanup", async () => {
			const page = await browser.newPage();
			try {
				await boot(page, article("one", lines(24)), bundle, 520);
				const result = await page.evaluate(async () => {
					const { root, controller, track } = (window as any).fold;
					const second = root.cloneNode(true) as HTMLElement;
					root.parentElement.append(second);
					const other = new (window as any).FoldTest.MemoCardFolding(() => [], () => false);
					other.bind(second);
					other.setEnabled(true);
					other.setList("notes");
					const body = second.querySelector<HTMLElement>(".knomo-card-content")!;
					second.style.display = "none";
					other.track(body, "one", true);
					const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(requestAnimationFrame); };
					track();
					await settle();
					const hidden = second.querySelector("button") === null;
					second.style.display = "";
					await settle();
					root.querySelector("button").click();
					const independent = second.querySelector("button")?.getAttribute("aria-expanded") === "false"
						&& root.querySelector("button").getAttribute("aria-expanded") === "true";
					controller.setEnabled(false);
					const frame = document.createElement("iframe");
					document.body.append(frame);
					const target = frame.contentDocument!;
					target.head.append(document.querySelector("style")!.cloneNode(true));
					target.body.className = "knomo-plugin";
					target.body.append(second);
					other.bind(second);
					other.track(body, "one", true);
					await settle();
					const moved = second.querySelectorAll("button").length === 1 && body.ownerDocument === target;
					let rounds = 0;
					const measure = other.measure.bind(other);
					other.measure = () => { rounds++; measure(); };
					window.dispatchEvent(new Event("resize"));
					await settle();
					const idle = rounds;
					frame.contentWindow!.dispatchEvent(new target.defaultView!.Event("resize"));
					await settle();
					const current = rounds;
					other.dispose();
					other.published(body, true);
					await settle();
					return { hidden, independent, moved, idle, current, clean: !second.querySelector("[data-knomo-fold-hidden],button,[data-knomo-fold-id]") };
				});
				assert.deepEqual(result, { hidden: true, independent: true, moved: true, idle: 0, current: 1, clean: true });
			} finally { await page.close(); }
		});
		await t.test("plain text selection omits controls and narrow reflow matches a fresh card", async () => {
			const page = await browser.newPage();
			try {
				const long = "👩🏽‍💻".repeat(170);
				await boot(page, article("a", `<p>${long}</p>`) + article("b", `<p>${long}</p>`)
					+ article("dots", lines(10).replace("Line 6.", "Line 6…")), bundle, 640);
				await page.evaluate(() => (window as any).fold.track());
				const a = page.locator(`#a ${button}`);
				await a.waitFor();
				const copy = await page.locator("#a .knomo-card-content").evaluate(el => {
					const selection = getSelection()!;
					selection.selectAllChildren(el);
					const value = selection.toString().trim();
					selection.removeAllRanges();
					return value;
				});
				assert.match(copy, /^(👩🏽‍💻)+$/u);
				assert.ok(copy.length < long.length);
				await page.locator("#a .knomo-card-content").evaluate(el => getSelection()!.selectAllChildren(el));
				await page.keyboard.press("ControlOrMeta+c");
				await page.evaluate(() => {
					const field = document.createElement("textarea");
					document.body.append(field);
					field.focus();
				});
				await page.keyboard.press("ControlOrMeta+v");
				assert.equal((await page.locator("textarea").inputValue()).trim(), copy);
				await page.evaluate(() => { document.querySelector("textarea")!.remove(); getSelection()!.removeAllRanges(); });
				assert.doesNotMatch(await page.locator("#dots [data-knomo-fold-excerpt]").innerText(), /……/);
				await a.click();
				for (const width of [130, 640]) {
					await page.evaluate(async width => {
						(document.activeElement as HTMLElement).blur();
						const { root, controller } = (window as any).fold;
						root.style.width = width + "px";
						controller.remeasure();
						await new Promise(requestAnimationFrame);
					}, width);
					await a.click();
					assert.equal(await page.locator("#a .knomo-card-content").innerText(), await page.locator("#b .knomo-card-content").innerText());
					assert.equal(await a.getAttribute("aria-expanded"), "false");
					await a.click();
				}
				await page.evaluate(() => (window as any).fold.controller.setEnabled(false));
				assert.equal(await page.locator("#a .knomo-card-content").innerText(), long);
			} finally { await page.close(); }
		});
		await t.test("inline toggles survive reflow, same-frame edits and stale breakpoints", async () => {
			const page = await browser.newPage();
			try {
				for (const lang of ["en", "zh"]) {
					const sample = lang === "en" ? en : zh;
					await boot(page, article("note", `<p>${sample}</p>`) + article("short", lines(2))
						+ article("seven", `<ul>${"<li>item</li>".repeat(7)}</ul>`)
						+ article("complete", lines(3) + tasks.replace("<ol", "<ol reversed").replace(' start="9"', "")), bundle, 520, "theme-light", lang);
					await page.evaluate(() => (window as any).fold.track());
					const control = page.locator(`#note p ${button}`);
					await control.waitFor();
					assert.equal(await page.locator(`#seven li ${button}`).count(), 1);
					assert.equal(await page.locator(`#complete p ${button}`).count(), 1);
					await page.locator(`#complete ${button}`).click();
					assert.equal(await page.locator(`#complete li ${button}`).count(), 1);
					const excerpt = page.locator("#note [data-knomo-fold-excerpt]");
					const text = await excerpt.evaluate(el => el.firstChild!.textContent);
					for (const key of ["Space", "Enter"]) {
						await control.press(key);
						assert.equal(await control.getAttribute("aria-expanded"), "true");
						await control.evaluate(async el => {
							(el as HTMLElement).focus();
							(window as any).fold.controller.remeasure();
							await new Promise(requestAnimationFrame);
						});
						await page.keyboard.press(key);
						assert.equal(await control.getAttribute("aria-expanded"), "false");
						assert.equal(await excerpt.evaluate(el => el.firstChild!.textContent), text);
					}
					await control.evaluate((el, html) => {
						document.querySelector("#short .knomo-card-content")!.innerHTML = html;
						document.querySelector("#note [data-knomo-fold-hidden]")!.textContent = "Replacement";
						(el as HTMLElement).click();
					}, lines(14));
					await page.locator(`#short ${button}`).waitFor();
					assert.equal(await page.locator("#note .knomo-card-content").innerText(), "Replacement");
					assert.equal(await page.locator(`#note ${button}`).count(), 0);
				}
			} finally { await page.close(); }
		});
		await t.test("direct reset preserves both control positions and the following card", async () => {
			const page = await browser.newPage();
			try {
				for (const inline of [false, true]) {
					await boot(page, article("old", lines(12)) + article("below", lines(1)), bundle, 340);
					await page.evaluate(() => (window as any).fold.track());
					await page.locator(button).waitFor();
					const result = await page.evaluate(inline => {
						const { controller } = (window as any).fold;
						const old = document.querySelector("#old")!;
						const body = old.querySelector(".knomo-card-content")!;
						const control = old.querySelector("button")!;
						if (inline) body.querySelector("p")!.append(control);
						else body.after(control);
						const measure = () => [old.getBoundingClientRect().height, document.querySelector("#below")!.getBoundingClientRect().top];
						const before = measure();
						const memo = { id: "old", contentSnapshot: "same", dailyRef: { path: "Daily.md" } };
						const seed = (window as any).FoldTest.createMemoRenderPlaceholders([{ memo, card: old }]);
						controller.resetCards();
						body.replaceChildren();
						seed(memo, old);
						controller.track(body, "old", false);
						return { before, after: measure(), text: (body as HTMLElement).innerText, label: body.querySelector(".knomo-fold-label")?.getAttribute("data-label") };
					}, inline);
					assert.equal(result.label, "Read full memo");
					assert.match(result.text, /Line 6/);
					assert.doesNotMatch(result.text, /Line 7|Read full/);
					assert.ok(result.before.every((v, i) => Math.abs(v - result.after[i]) <= 1), JSON.stringify(result));
				}
			} finally { await page.close(); }
		});
		await t.test("expanded handoffs keep original height and text without a live control", async () => {
			const page = await browser.newPage();
			try {
				for (const direct of [true, false]) {
					await boot(page, article("old", `<p>${en}</p>`) + article("below", lines(2)), bundle, 320);
					await page.evaluate(() => (window as any).fold.track());
					await page.locator(button).click();
					const result = await page.evaluate(direct => {
						const { controller } = (window as any).fold;
						const { makeReadonlyMemoCard, createMemoRenderPlaceholders } = (window as any).FoldTest;
						(document.activeElement as HTMLElement).blur();
						const old = document.querySelector<HTMLElement>("#old")!;
						const below = document.querySelector("#below")!;
						const measure = (el: HTMLElement) => [el.getBoundingClientRect().height, below.getBoundingClientRect().top];
						const before = measure(old);
						const memo = { id: "old", contentSnapshot: "same", dailyRef: { path: "Daily.md" } };
						const card = direct ? old : makeReadonlyMemoCard(old);
						const seed = createMemoRenderPlaceholders([{ memo, card }]);
						controller.resetCards();
						const fresh = old.cloneNode(true) as HTMLElement;
						const body = fresh.querySelector<HTMLElement>(".knomo-card-content")!;
						body.replaceChildren();
						card.replaceWith(fresh);
						seed(memo, fresh);
						controller.track(body, memo.id, false);
						return { before, after: measure(fresh), text: body.innerText, clean: !body.querySelector("button,[id]"),
							label: body.querySelector(".knomo-fold-label")?.getAttribute("data-label") };
					}, direct);
					assert.equal(result.label, "Collapse");
					assert.equal(result.text.trim(), en);
					assert.ok(result.clean && result.before.every((v, i) => Math.abs(v - result.after[i]) <= 1));
				}
			} finally { await page.close(); }
		});
		await t.test("Daily 刷新的只读交接保留预览、卡高与下方卡片位置，新正文重新测量", async () => {
			const page = await browser.newPage();
			try {
				for (const html of [lines(20, "Field note"), tasks, tasks.replace(/Same task/g, "<code>Task</code>")]) {
					const image = '<div class="knomo-card-images">Images</div>';
					await boot(page, article("old", html, image) + article("below", lines(2)), bundle, 320);
					await page.evaluate(() => (window as any).fold.track());
					await page.locator(`#old ${button}`).waitFor();
					const result = await page.evaluate(async ({ fullBody, replacement }) => {
						const { controller } = (window as any).fold;
						const { makeReadonlyMemoCard, createMemoRenderPlaceholders } = (window as any).FoldTest;
						const old = document.querySelector<HTMLElement>("#old")!;
						const originalButtonId = old.querySelector("[aria-controls]")!.getAttribute("aria-controls");
						const below = document.querySelector("#below")!;
						const bodyOf = (card: HTMLElement) => card.querySelector<HTMLElement>(".knomo-card-content")!;
						const measureControl = (card: HTMLElement) => {
							const el = card.querySelector<HTMLElement>("[data-knomo-fold-control], .knomo-fold-label");
							if (!el) return null;
							const rect = el.getBoundingClientRect();
							return { label: el.innerText || JSON.parse(getComputedStyle(el, "::before").content),
								x: rect.left, y: rect.top, width: rect.width, height: rect.height, color: getComputedStyle(el).color };
						};
						const measure = (card: HTMLElement) => ({
							control: measureControl(card),
							text: bodyOf(card).innerText.replace(card.querySelector<HTMLElement>("button")?.innerText ?? "", "").trim(),
							height: card.getBoundingClientRect().height,
							below: below.getBoundingClientRect().top,
						});
						const before = measure(old);
						const memo = { id: "old", contentSnapshot: fullBody, dailyRef: { path: "Daily.md" } };
						const readonly = makeReadonlyMemoCard(old) as HTMLElement;
						controller.releaseCard(old);
						const frozen = measure(readonly);
						const readonlyId = readonly.id;
						const readonlyHasControl = readonly.querySelector("[data-knomo-fold-control], [id], [data-knomo-task-index]") !== null;
						const seed = createMemoRenderPlaceholders([{ memo, card: readonly }]);
						const template = document.createElement("template");
						template.innerHTML = replacement;
						const fresh = template.content.firstElementChild as HTMLElement;
						readonly.replaceWith(fresh);
						seed({ ...memo, id: fresh.id }, fresh);
						const freshBody = bodyOf(fresh);
						controller.track(freshBody, fresh.id, false);
						const placeholder = measure(fresh);
						const inertPlaceholder = freshBody.querySelector("[data-knomo-render-placeholder][inert]") !== null;
						controller.beforePublish(freshBody);
						freshBody.innerHTML = fullBody;
						controller.published(freshBody, true);
						const published = measure(fresh);
						await new Promise(requestAnimationFrame);
						await new Promise(requestAnimationFrame);
						const currentButton = fresh.querySelector("[data-knomo-fold-control]");
						return { before, frozen, placeholder, published, current: measure(fresh), readonlyId, readonlyHasControl, inertPlaceholder,
							hasNewFoldBinding: !!currentButton && currentButton.getAttribute("aria-controls") !== originalButtonId,
							retainedPlaceholder: freshBody.querySelector("[data-knomo-render-placeholder]") !== null };
					}, { fullBody: html, replacement: article("fresh", '<div data-knomo-render-placeholder inert>Pending</div>', image) });
					for (const view of [result.frozen, result.placeholder, result.published, result.current]) {
						assert.deepEqual(view.control, result.before.control);
						assert.equal(view.text, result.before.text);
						assert.ok(Math.abs(view.height - result.before.height) <= 1, JSON.stringify(result));
						assert.ok(Math.abs(view.below - result.before.below) <= 1, JSON.stringify(result));
					}
					assert.equal(result.readonlyId, "");
					assert.equal(result.readonlyHasControl, false);
					assert.ok(result.inertPlaceholder);
					assert.ok(result.hasNewFoldBinding);
					assert.equal(result.retainedPlaceholder, false);
				}
			} finally { await page.close(); }
		});
		await t.test("聚焦可见链接后重新发布正文，全文期间撤下展开按钮，离开正文后恢复", async () => {
			const page = await browser.newPage();
			try {
				const list = (ref: string) => `<ol><li><a href="#detail">${ref}</a></li>${"<li>Station details</li>".repeat(13)}<li>Last station</li></ol>`;
				await boot(page, article("note", list("Old reference")), bundle, 320);
				await page.evaluate(() => (window as any).fold.track());
				const toggle = page.locator(`#note ${button}`);
				await toggle.waitFor();
				assert.equal(await toggle.getAttribute("aria-expanded"), "false");
				assert.equal(await toggle.innerText(), "Read full memo");
				const published = await page.locator(`#note ${content}`).evaluate(async (body: HTMLElement, html) => {
					const { controller } = (window as any).fold;
					body.querySelector("a")!.focus();
					controller.beforePublish(body);
					body.innerHTML = html;
					controller.published(body, true);
					await new Promise(requestAnimationFrame);
					await new Promise(requestAnimationFrame);
					const control = body.parentElement!.querySelector("[data-knomo-fold-control]");
					return { text: body.innerText, focused: document.activeElement === body,
						control: control && { label: control.textContent, expanded: control.getAttribute("aria-expanded") } };
				}, list("New reference"));
				assert.ok(published.focused);
				assert.match(published.text, /New reference[\s\S]*Last station/);
				assert.equal(published.control, null);
				await page.locator(`#note ${content}`).evaluate(body => body.blur());
				await toggle.waitFor();
				assert.equal(await toggle.getAttribute("aria-expanded"), "false");
				assert.equal(await toggle.innerText(), "Read full memo");
				const lastItem = page.locator("#note li").last();
				assert.equal(await lastItem.isVisible(), false);
				await toggle.press("Enter");
				assert.equal(await toggle.getAttribute("aria-expanded"), "true");
				assert.equal(await toggle.innerText(), "Collapse");
				assert.equal(await lastItem.isVisible(), true);
				assert.equal(await lastItem.locator(button).count(), 1);
			} finally { await page.close(); }
		});
		await t.test("同一引言在宽栏一行和窄栏两行时都要有正文才折叠", async () => {
			const page = await browser.newPage();
			try {
				const intro = "<p>以下是本次会议整理的完整记录，供各位同事在会后集中查阅。</p>";
				const samples = article("code", intro + `<pre>${"unique code\n".repeat(32)}</pre>`)
					+ article("link", intro + `<p><a href="#minutes">Unique minutes</a> ${en}</p>`)
					+ article("plain", intro + `<p>${en}</p>`);
				for (const [width, introLines] of [[760, 1], [320, 2]]) {
					await boot(page, samples, bundle, width);
					const rows = await page.locator("#code .knomo-card-content p").evaluate(paragraph =>
						Math.round(paragraph.getBoundingClientRect().height / parseFloat(getComputedStyle(paragraph).lineHeight)));
					assert.equal(rows, introLines, String(width));
					await page.evaluate(() => (window as any).fold.track());
					await page.locator(`#plain ${button}`).waitFor();
					assert.match(await page.locator("#plain [data-knomo-fold-excerpt]").innerText(), /Page 1 records/);
					assert.equal(await page.locator(`#code ${button}, #link ${button}`).count(), 0, String(width));
					assert.ok(await page.locator("#code pre").isVisible());
					assert.ok(await page.locator("#link a").isVisible());
				}
			} finally { await page.close(); }
		});
	} finally { await browser.close(); }
});
