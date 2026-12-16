import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { fixture, settle, setupMemoRelationsTestWindow } from "./helpers/memoRelationsUiFixture";

setupMemoRelationsTestWindow();

test("关联详情在中英文、主题强调色及窄屏大字体下保持标题和返回按钮可见", { skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT }, async () => {
	const h = await fixture();
	const { chromium } = require(process.env.KNOMO_LAYOUT_PLAYWRIGHT!);
	const browser = await chromium.launch({ headless: true, channel: process.env.KNOMO_LAYOUT_BROWSER || "msedge" });
	try {
		const { translate } = await import("../src/i18n");
		const [a] = await h.seed("A.md", "- 10:00 A ^a\n");
		await h.page.open(a);
		h.page.el!.classList.add("has-host-header");
		const subjectCard = h.page.el!.querySelector<HTMLElement>(".knomo-relations-subject .knomo-card")!;
		const cardHead = subjectCard.createDiv({ cls: "knomo-card-head" });
		cardHead.createSpan({ cls: "knomo-card-time", text: "10:00" });
		cardHead.appendChild(subjectCard.querySelector(".knomo-card-menu")!);
		subjectCard.prepend(cardHead);
		const css = readFileSync("styles.css", "utf8");
		const page = await browser.newPage();
		for (const locale of ["zh-CN", "en"] as const) for (const theme of ["theme-light", "theme-dark", "theme-custom"]) {
			for (const width of [320, 390, 768, 1024]) for (const font of [14, 22]) {
				h.page.el!.querySelector(".knomo-relations-section-header h3")!.textContent = translate(locale, "relations.current");
				h.page.el!.querySelector(".knomo-relations-back")!.setAttribute("aria-label", translate(locale, "relations.backList"));
				h.page.el!.querySelector("h3[tabindex]")!.textContent = translate(locale, "relations.referrers", { count: 10000 });
				await page.setViewportSize({ width, height: 800 });
				await page.setContent(`<style>
					* { box-sizing:border-box; }
					body { margin:0; font:${font}px/1.5 Arial; --font-ui-small:${font}px; --font-ui-medium:${font}px;
						--size-4-2:8px; --h3-line-height:1.3;
						--text-normal:#222; --text-muted:#666; --text-accent:#6340c2; --interactive-accent:#6340c2;
						--background-primary:#fff; --background-secondary:#eee; --background-modifier-hover:rgba(127,127,127,.14); }
					.theme-dark { --text-normal:#eee; --text-muted:#bbb; --text-accent:#b19afa; --background-primary:#202020; }
					.theme-custom { font-family:Georgia; --h3-line-height:1.5; --text-accent:#00756b; --background-primary:#f8f2e7; }
					h3 { line-height:var(--h3-line-height); }
					button { font:inherit; }
					${css}
				</style><body class="${theme}"><main class="knomo-plugin has-memo-relations is-record-stats is-sidebar-collapsed ${width < 768 ? "is-layout-mobile" : width < 1024 ? "is-layout-desktop-narrow" : "is-layout-desktop-wide"}"
					style="display:block;width:100%;height:100vh;--knomo-text-ui-base:${font}px">
					<div class="knomo-topbar"><button class="knomo-record-stats-back">Back</button></div>
					<div class="knomo-compact-header"><button class="knomo-record-stats-back">Back</button></div>
					${h.page.el!.outerHTML}<span class="fixture-accent" style="color:var(--text-accent)"></span>
					<div class="knomo-recent-flow-decoration knomo-recent-flow-date"><span>Today</span></div>
				</main></body>`);
				await page.mouse.move(0, 0);
				const actual = await page.evaluate(() => {
					const relationPage = document.querySelector<HTMLElement>(".knomo-relations-page")!;
					const header = relationPage.querySelector<HTMLElement>(".knomo-relations-header")!;
					const row = relationPage.querySelector<HTMLElement>(".knomo-relations-section-header")!;
					const title = row.querySelector("h3")!;
					const back = row.querySelector<HTMLButtonElement>("button")!;
					const listTitle = relationPage.querySelector<HTMLElement>("h3[tabindex]")!;
					const cardMenu = relationPage.querySelector<HTMLElement>(".knomo-relations-subject .knomo-card-menu")!;
					const textLeft = (el: HTMLElement) => {
						const range = document.createRange(); range.selectNodeContents(el);
						return range.getBoundingClientRect().left;
					};
					const reference = document.querySelector<HTMLButtonElement>(".knomo-topbar .knomo-record-stats-back")!;
					const appearance = (el: HTMLElement) => {
						const style = getComputedStyle(el);
						return [style.padding, style.borderWidth, style.borderRadius, style.color, style.backgroundColor, style.boxShadow, style.cursor];
					};
					const resting = appearance(back), referenceResting = appearance(reference);
					const rect = back.getBoundingClientRect();
					const rowRect = row.getBoundingClientRect(), titleRect = title.getBoundingClientRect();
					const menuRect = cardMenu.getBoundingClientRect(), listStyle = getComputedStyle(listTitle);
					const subjectCard = cardMenu.closest<HTMLElement>(".knomo-card")!, subjectRect = subjectCard.getBoundingClientRect();
					const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.bottom - 1);
					const cardHit = document.elementFromPoint(rect.x + rect.width / 2, subjectRect.top + 1);
					back.focus();
					const focused = appearance(back);
					// 移动布局会隐藏桌面标题栏，临时移出后才能比较其真实聚焦样式。
					const referenceParent = reference.parentElement!;
					relationPage.parentElement!.appendChild(reference);
					reference.style.display = "inline-flex"; reference.focus();
					const referenceFocused = appearance(reference);
					reference.style.removeProperty("display"); referenceParent.appendChild(reference); back.focus();
					const focusedSurface = getComputedStyle(back, "::before");
					return { headerHeight: header.getBoundingClientRect().height, overflow: relationPage.scrollWidth > relationPage.clientWidth,
						rowOverflow: row.scrollWidth > row.clientWidth, buttonWidth: rect.width, buttonHeight: rect.height,
						buttonRight: rect.right, titleRight: title.getBoundingClientRect().right, buttonLeft: rect.left,
						currentSpacing: [titleRect.top - rowRect.top, rowRect.bottom - titleRect.bottom],
						listSpacing: [listStyle.paddingTop, listStyle.paddingBottom, listStyle.marginTop, listStyle.marginBottom],
						subjectGap: listTitle.getBoundingClientRect().top - subjectRect.bottom,
						leftOffsets: [textLeft(title), textLeft(listTitle), textLeft(document.querySelector<HTMLElement>(".knomo-recent-flow-date")!)],
						buttonCenterOffset: rect.y + rect.height / 2 - titleRect.y - titleRect.height / 2,
						buttonMenuCenterOffset: rect.x + rect.width / 2 - menuRect.x - menuRect.width / 2,
						buttonWithinHeader: rect.top >= rowRect.top && rect.bottom <= rowRect.bottom,
						buttonHit: hit?.closest(".knomo-relations-back") === back, cardHit: cardHit?.closest(".knomo-card") === subjectCard,
						focusSurface: [focusedSurface.width, focusedSurface.height, focusedSurface.backgroundColor, focusedSurface.pointerEvents],
						colors: [...relationPage.querySelectorAll("h3")].map(el => getComputedStyle(el).color),
						accent: getComputedStyle(document.querySelector(".fixture-accent")!).color,
						resting, referenceResting, focusedAppearance: focused, referenceFocused,
						outline: getComputedStyle(back).outlineStyle, outlineOffset: getComputedStyle(back).outlineOffset, focused: document.activeElement === back,
						hostBacksHidden: [...document.querySelectorAll(".knomo-record-stats-back")].every(el => getComputedStyle(el).display === "none") };
				});
				const context = JSON.stringify({ locale, theme, width, font, actual });
				assert.equal(actual.headerHeight, 0, context);
				assert.equal(actual.overflow || actual.rowOverflow, false, context);
				assert.ok(Math.abs(actual.currentSpacing[0] - (width < 768 ? 8 : 10)) < 0.1, context);
				assert.ok(Math.abs(actual.currentSpacing[1] - 8) < 0.1, context);
				assert.deepEqual(actual.listSpacing, ["10px", "8px", "0px", "0px"], context);
				assert.equal(actual.subjectGap, 8, context);
				assert.ok(actual.leftOffsets.every((left: number) => Math.abs(left - actual.leftOffsets[2]) < 0.1), context);
				assert.deepEqual(actual.colors, [actual.accent, actual.accent], context);
				if (width < 768) {
					assert.equal(actual.buttonWidth, 0, context);
					assert.equal(actual.buttonHeight, 0, context);
					continue;
				}
				const buttonSize = 32;
				assert.equal(actual.buttonWidth, buttonSize, context);
				assert.equal(actual.buttonHeight, buttonSize, context);
				assert.deepEqual(actual.resting, actual.referenceResting, context);
				assert.equal(actual.focusedAppearance[3], actual.referenceFocused[3], context);
				assert.equal(actual.focusedAppearance[4], "rgba(0, 0, 0, 0)", context);
				assert.deepEqual(actual.focusSurface, ["28px", "28px", actual.referenceFocused[4], "none"], context);
				assert.ok(actual.buttonRight <= width && actual.titleRight <= actual.buttonLeft, context);
				assert.ok(Math.abs(actual.buttonCenterOffset) < 0.1 && Math.abs(actual.buttonMenuCenterOffset) < 0.1, context);
				assert.equal(actual.buttonWithinHeader && actual.buttonHit && actual.cardHit, true, context);
				assert.equal(actual.outlineOffset, "-4px", context);
				assert.equal(actual.focused && actual.outline === "solid" && actual.hostBacksHidden, true, context);
				await page.locator(".knomo-relations-back").hover();
				const hovered = await page.locator(".knomo-relations-back").evaluate((button: HTMLElement) => {
					const surface = getComputedStyle(button, "::before");
					return [getComputedStyle(button).backgroundColor, surface.width, surface.height, surface.backgroundColor];
				});
				assert.deepEqual(hovered, ["rgba(0, 0, 0, 0)", "28px", "28px", actual.referenceFocused[4]], context);
			}
		}
	} finally { await browser.close(); h.close(); }
});

test("full card maintains visual continuity across live, readonly, placeholder, and settled stages for split-pane edits", { skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT }, async () => {
	const h = await fixture(true);
	const { chromium } = require(process.env.KNOMO_LAYOUT_PLAYWRIGHT!);
	const browser = await chromium.launch({ headless: true, channel: process.env.KNOMO_LAYOUT_BROWSER || "msedge" });
	try {
		const { createMemoRenderPlaceholders, makeReadonlyMemoCard } = await import("../src/ui/MemoRenderPlaceholder");
		const { syncMemoCardFavorite } = await import("../src/ui/KnomoCard");
		const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
		const buildCard = (memoId: string, bodyText: string, starred: boolean, checking: boolean): HTMLElement => {
			const card = h.host.createEl("article", { cls: "knomo-card has-card-actions", attr: { "data-memo-id": memoId } });
			const head = card.createDiv({ cls: "knomo-card-head" });
			head.createEl("button", { cls: "knomo-card-time", text: "2026-10-25 10:00", attr: { type: "button", "data-memo-time-open": "daily", "data-memo-id": memoId } });
			head.createEl("button", { cls: "knomo-card-menu", text: "⋯", attr: { type: "button", "data-action": "toggle-card-menu", "data-memo-id": memoId } });
			const body = card.createDiv({ cls: "knomo-card-body" });
			const content = body.createDiv({ cls: "knomo-card-content markdown-rendered" });
			content.innerHTML = `<p><input type="checkbox" class="task-list-item-checkbox knomo-task-checkbox" data-knomo-memo-id="${memoId}" data-knomo-task-index="0"> ${bodyText} <a class="internal-link" href="Note" data-href="Note" data-knomo-source-path="D.md">Note</a> <a class="external-link" href="https://example.com">Docs</a></p>`;
			const images = body.createDiv({ cls: "knomo-card-images knomo-card-images--single" });
			const item = images.createDiv({ cls: "knomo-card-image-item" });
			const imgBtn = item.createEl("button", { cls: "knomo-card-image-button", attr: { type: "button", "data-knomo-card-image": "true", "data-memo-id": memoId } });
			imgBtn.createEl("img", { attr: { src: tinyPng, alt: "preview" } });
			const sourceMeta = card.createDiv({ cls: "knomo-card-meta knomo-source-reference markdown-rendered" });
			sourceMeta.createDiv({ cls: "knomo-source-reference-content" }).innerHTML = '<p><a class="internal-link" href="Origin" data-href="Origin" data-knomo-source-path="D.md">来源标题</a></p>';
			syncMemoCardFavorite(card, starred
				? { favoriteId: "fav-1", disabled: false }
				: checking ? { checking: true, disabled: true } : { disabled: false });
			return card;
		};

		const scenarios = [
			{ name: "edit-below", afterContent: "- 10:00 target ^a\n- 11:00 被引用的摘要 ref [[#^a]]\n- 12:00 edited below\n", targetIndex: 0, bodyText: "target", widths: [320, 1024] as const },
			{ name: "insert-above-shift", afterContent: "- 08:00 inserted line 1\n- 08:30 inserted line 2\n- 09:00 inserted line 3\n- 10:00 target ^a\n- 11:00 被引用的摘要 ref [[#^a]]\n- 12:00 other\n", targetIndex: 3, bodyText: "target", widths: [720] as const },
			{ name: "edit-self-keep-anchor", afterContent: "- 10:00 target edited body ^a\n- 11:00 被引用的摘要 ref [[#^a]]\n- 12:00 other\n", targetIndex: 0, bodyText: "target edited body", widths: [720] as const },
		] as const;

		const page = await browser.newPage();
		const css = readFileSync("styles.css", "utf8");
		for (const scenario of scenarios) {
			const before = await h.seed("D.md", "- 10:00 target ^a\n- 11:00 被引用的摘要 ref [[#^a]]\n- 12:00 other\n");
			const beforeMemo = await h.memo(before[0]);
			const liveCard = buildCard(beforeMemo.id, "target", true, false);
			h.cards!.observe(liveCard, beforeMemo); await settle(); await settle();
			const stageLive = liveCard.outerHTML;

			// 阶段 2：外部编辑落盘触发只读过渡快照。
			const readonlyCard = makeReadonlyMemoCard(liveCard);
			const stageReadonly = readonlyCard.outerHTML;

			// 阶段 3：Catalog 索引完成后重建新卡并注入占位（此时异步被引用与拾星校验尚未返回）。
			const after = await h.seed("D.md", scenario.afterContent);
			const afterMemos = await Promise.all(after.map(item => h.memo(item)));
			const afterMemo = afterMemos[scenario.targetIndex];
			const seed = createMemoRenderPlaceholders([{ memo: beforeMemo, card: readonlyCard }], undefined, true, afterMemos);
			h.cards!.release(readonlyCard); readonlyCard.remove();
			const rebuiltCard = buildCard(afterMemo.id, scenario.bodyText, false, true);
			seed(afterMemo, rebuiltCard);
			const stagePlaceholder = rebuiltCard.outerHTML;

			// 阶段 4：异步被引用与拾星校验落定。
			h.cards!.observe(rebuiltCard, afterMemo); await settle(); await settle();
			syncMemoCardFavorite(rebuiltCard, { favoriteId: "fav-1", disabled: false });
			const stageSettled = rebuiltCard.outerHTML;
			h.cards!.release(rebuiltCard); rebuiltCard.remove();

			for (const theme of ["theme-light", "theme-dark", "theme-custom"]) for (const width of scenario.widths) {
				await page.setViewportSize({ width, height: 480 });
				await page.setContent(`<style>
					body { margin:0; font:14px/1.5 Arial; --text-faint:#777; --text-muted:#555; --font-normal:400; --link-color:#1a73e8; --link-decoration:underline; --link-external-color:#0b8043; --link-external-decoration:underline; background:#fff; }
					.theme-dark { --text-faint:#aaa; --text-muted:#ccc; --link-color:#8ab4f8; --link-external-color:#81c995; background:#222; }
					.theme-custom { --text-faint:#876548; --text-muted:#654321; --link-color:#9a3412; --link-external-color:#166534; font-family:Georgia; background:#f8f2e7; }
					button { font:inherit; }
					button:disabled { opacity:0.4; }
					input:disabled { opacity:0.45; }
					a:any-link { color:var(--link-color); text-decoration:var(--link-decoration); }
					a.external-link:any-link { color:var(--link-external-color); text-decoration:var(--link-external-decoration); }
					${css}
				</style><body class="${theme}"><main id="fixture" class="knomo-plugin" style="display:block;width:100%;--knomo-text-meta:14px"></main></body>`);
				await page.mouse.move(0, 479);

				const stages = [
					["live", stageLive],
					["readonly", stageReadonly],
					["placeholder", stagePlaceholder],
					["settled", stageSettled],
				] as const;
				const snapshots: Record<string, Record<string, unknown>> = {};
				const referrerPixels: Buffer[] = [];
				for (const [name, html] of stages) {
					await page.evaluate((value: string) => { document.getElementById("fixture")!.innerHTML = value; }, html);
					snapshots[name] = await page.evaluate(() => {
						const card = document.querySelector<HTMLElement>(".knomo-card")!;
						const displayControls = Array.from(card.querySelectorAll<HTMLElement>("button:not(.knomo-card-menu):not(.knomo-card-action):not(.knomo-inline-button), input"));
						const menu = card.querySelector<HTMLElement>(".knomo-card-menu")!;
						const referrers = card.querySelector<HTMLElement>(".knomo-memo-referrers");
						const refBtn = referrers?.querySelector<HTMLElement>(".knomo-referrer-preview");
						const refStyle = refBtn ? getComputedStyle(refBtn) : null;
						const refRect = refBtn?.getBoundingClientRect();
						const favorite = card.querySelector<HTMLElement>(".knomo-card-favorite");
						const internalLink = card.querySelector<HTMLElement>(".knomo-card-content a.internal-link")!;
						const externalLink = card.querySelector<HTMLElement>(".knomo-card-content a.external-link")!;
						return {
							displayOpacities: displayControls.map(el => [el.className, getComputedStyle(el).opacity]),
							menuOpacity: getComputedStyle(menu).opacity,
							referrersPresent: !!referrers,
							referrerAppearance: refStyle && refRect
								? [refStyle.opacity, refStyle.color, refStyle.fontFamily, refStyle.fontSize, refStyle.fontWeight, refStyle.lineHeight, refRect.width, refRect.height]
								: null,
							referrersText: referrers?.textContent ?? "",
							favoritePresent: !!favorite,
							favoriteHeight: favorite?.getBoundingClientRect().height ?? 0,
							internalColor: getComputedStyle(internalLink).color,
							externalColor: getComputedStyle(externalLink).color,
						};
					});
					referrerPixels.push(await page.locator(".knomo-memo-referrers").screenshot());
				}
				const ctx = JSON.stringify({ scenario: scenario.name, theme, width, snapshots });
				for (const [stageIndex, name] of (["live", "readonly", "placeholder", "settled"] as const).entries()) {
					const s = snapshots[name] as {
						displayOpacities: [string, string][];
						menuOpacity: string;
						referrersPresent: boolean;
						referrerAppearance: unknown[];
						referrersText: string;
						favoritePresent: boolean;
						favoriteHeight: number;
						internalColor: string;
						externalColor: string;
					};
					assert.ok(s.displayOpacities.length >= 4, ctx);
					for (const [, opacity] of s.displayOpacities) assert.equal(opacity, "1", `${name}: ${ctx}`);
					assert.equal(s.referrersPresent, true, `${name}: ${ctx}`);
					assert.deepEqual(s.referrerAppearance, snapshots.live.referrerAppearance, `${name}: ${ctx}`);
					assert.equal(s.referrersText, snapshots.live.referrersText, `${name}: ${ctx}`);
					assert.ok(referrerPixels[0].equals(referrerPixels[stageIndex]), `${name} pixels: ${ctx}`);
					assert.equal(s.favoritePresent, true, `${name}: ${ctx}`);
					assert.ok(s.favoriteHeight > 0, `${name}: ${ctx}`);
					assert.equal(s.internalColor, snapshots.live.internalColor, `${name}: ${ctx}`);
					assert.equal(s.externalColor, snapshots.live.externalColor, `${name}: ${ctx}`);
				}
				assert.equal(snapshots.readonly.menuOpacity, "0.55", ctx);
				assert.equal(snapshots.live.menuOpacity, "1", ctx);
				assert.equal(snapshots.settled.menuOpacity, "1", ctx);
			}
		}
	} finally { await browser.close(); h.close(); }
});
