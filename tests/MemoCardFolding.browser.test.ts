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

async function boot(page: Page, markup: string, bundle: string, width: number, theme = "theme-light"): Promise<void> {
	page.setDefaultTimeout(7000);
	await page.setViewportSize({ width: width + 20, height: 520 });
	await page.setContent(`<body class="${theme}"><main class="knomo-plugin"><div class="knomo-card-flow fold-fixture">${markup}</div></main></body>`);
	await page.addStyleTag({ content: readFileSync("styles.css", "utf8") + `
		.knomo-plugin { --knomo-content-font: Arial, sans-serif; --knomo-content-size: 16px; --knomo-text-meta: 12px; }
		.knomo-plugin .fold-fixture { display: block; height: 460px; width: ${width}px; overflow: auto; padding: 0; }
		.fold-fixture article { box-sizing: border-box; }
		.fold-fixture :is(p, li) { font-size: inherit; }
	` });
	await page.addScriptTag({ content: bundle });
	await page.evaluate(() => {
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
			builder.onLoad({ filter: /.*/, namespace: "fixture-host" }, () => ({ contents: 'export const getLanguage = () => "en";' }));
		} }] });
	const bundle = buildResult.outputFiles[0].text;
	const browser = await chromium.launch({ channel: process.env.KNOMO_LAYOUT_BROWSER || "chromium", headless: true });
	try {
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
				for (const [width, theme] of [[760, "theme-light"], [320, "theme-dark"]] as const) {
					await boot(page, samples, bundle, width, theme);
					const baseline = await page.locator(`article ${content}`).evaluateAll(elements => Object.fromEntries(elements.map(element => {
						const rect = element.getBoundingClientRect();
						return [element.closest("article")!.id, { width: rect.width, height: rect.height, line: parseFloat(getComputedStyle(element).lineHeight) }];
					})));
					await page.evaluate(() => (window as any).fold.track());
					await page.locator(`#english ${button}`).waitFor();
					for (const id of ["line-5", "line-6", "line-7", "photo", "code", "table", "callout"]) assert.equal(await page.locator(`#${id} ${button}`).count(), 0, id);
					for (const id of ["line-9", "reading", "english", "chinese", "similar-a", "similar-b", "list", "illustrated"]) {
						assert.equal(await page.locator(`#${id} ${button}`).count(), 1, id);
					}
					const measured = await page.locator("article").evaluateAll(elements => Object.fromEntries(elements.map(card => {
						const body = card.querySelector<HTMLElement>(".knomo-card-content")!;
						const toggle = card.querySelector<HTMLElement>("[data-knomo-fold-control]");
						const shown = body.innerText;
						const original = body.querySelector<HTMLElement>("[data-knomo-fold-hidden]");
						const excerpt = body.querySelector<HTMLElement>("[data-knomo-fold-excerpt]");
						const originalText = Array.from(original?.childNodes ?? []).map(node => node.nodeName === "BR" ? "\n" : node.textContent).join("");
						const suffix = excerpt ? originalText.slice(excerpt.textContent!.length).trimStart() : originalText.trimStart();
						return [card.id, { visible: shown, next: suffix?.slice(0, 65),
							height: body.getBoundingClientRect().height, control: toggle ? toggle.getBoundingClientRect().height + 6 : 0 }];
					})));
					for (const [id, record] of Object.entries(measured)) {
						if (!record.control) continue;
						const full = baseline[id];
						assert.ok(record.height <= full.line * 6 + 0.5, id);
						assert.ok(full.height - record.height - record.control >= full.line - 0.5, id);
					}
					assert.match(measured["similar-a"].visible, /Blue ink/);
					assert.match(measured["similar-b"].visible, /Red ink/);
					assert.match(measured["line-9"].next ?? "", /^Line 7\./);
					assert.ok(measured["reading"].next);
					assert.equal(await page.locator(`#illustrated ${button} + .knomo-card-images`).count(), 1);
					assert.equal(await page.locator("#list ol").getAttribute("start"), "9");
					assert.equal(await page.locator("#list li li").isVisible(), true);
					for (const id of ["line-5", "line-6", "line-7", "line-8", "line-9", "reading", "english", "chinese", "list", "illustrated", "code"]) {
						const full = baseline[id], view = measured[id];
						t.diagnostic(JSON.stringify({ id, ...full, saving: full.height - view.height - view.control,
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
				const excerpt = await page.locator("#first [data-knomo-fold-excerpt]").innerText();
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
		await t.test("Daily 刷新的只读交接保留预览、卡高与下方卡片位置，新正文重新测量", async () => {
			const page = await browser.newPage();
			try {
				for (const html of [lines(20, "Field note"), tasks]) {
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
						const measure = (card: HTMLElement) => ({
							text: bodyOf(card).innerText.trim(),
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
						await new Promise(requestAnimationFrame);
						await new Promise(requestAnimationFrame);
						const currentButton = fresh.querySelector("[data-knomo-fold-control]");
						return { before, frozen, placeholder, current: measure(fresh), readonlyId, readonlyHasControl, inertPlaceholder,
							hasNewFoldBinding: !!currentButton && currentButton.getAttribute("aria-controls") !== originalButtonId,
							retainedPlaceholder: freshBody.querySelector("[data-knomo-render-placeholder]") !== null };
					}, { fullBody: html, replacement: article("fresh", '<div data-knomo-render-placeholder inert>Pending</div>', image) });
					for (const view of [result.frozen, result.placeholder, result.current]) {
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
				assert.equal(await page.getByText("Last station", { exact: true }).isVisible(), false);
				await toggle.press("Enter");
				assert.equal(await toggle.getAttribute("aria-expanded"), "true");
				assert.equal(await toggle.innerText(), "Collapse");
				assert.equal(await page.getByText("Last station", { exact: true }).isVisible(), true);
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
