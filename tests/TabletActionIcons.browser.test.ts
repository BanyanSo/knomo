import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("Tablet action icons retain visible strokes and independent hit targets without changing phone or desktop sizes", {
	skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT,
}, async () => {
	const { chromium } = require(process.env.KNOMO_LAYOUT_PLAYWRIGHT!) as typeof import("playwright");
	const browser = await chromium.launch({ channel: process.env.KNOMO_LAYOUT_BROWSER || "chromium", headless: true });
	const css = readFileSync("styles.css", "utf8");
	// 模拟宿主平板普通按钮的内边距，使用不同于平板目标值的默认图标尺寸检查样式隔离。
	const host = `
		.is-tablet:not(:where(.is-phone)) button:not(.clickable-icon) { padding: 4px 20px; }
		.svg-icon { width: 18px; height: 18px; }
		body { --text-normal: #222; --text-faint: #666; --text-muted: #555; }
		.theme-dark { background: #222; --text-normal: #eee; --text-faint: #aaa; --text-muted: #bbb; }
	`;
	const dots = '<svg class="svg-icon" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>';
	const cross = '<svg class="svg-icon" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2"><path d="M6 6L18 18M6 18L18 6"/></svg>';
	try {
		const page = await browser.newPage({ hasTouch: true, reducedMotion: "reduce" });
		for (const [device, layout, width, height] of [
			["is-mobile is-tablet", "is-layout-mobile", 744, 1133],
			["is-mobile is-tablet", "is-layout-mobile is-native-mobile", 1133, 744],
			["is-mobile is-phone", "is-layout-mobile", 390, 844],
			["is-mobile is-phone is-tablet", "is-layout-mobile", 844, 390],
			["is-mobile", "is-layout-mobile", 844, 390],
			["is-mobile is-phone", "is-layout-mobile is-native-mobile", 844, 390],
			["", "is-layout-desktop-wide", 1280, 800],
			["", "is-layout-desktop-narrow", 600, 800],
		] as const) {
			await page.setViewportSize({ width, height });
			const tablet = device.includes("is-tablet") && !device.includes("is-phone");
			const mobile = device.includes("is-mobile");
			const native = layout.includes("is-native-mobile");
			const card = `<article class="knomo-card"><div class="knomo-card-head">
				<span class="knomo-card-time">12:30</span><button class="knomo-card-menu">${dots}</button>
			</div></article>`;
			for (const theme of ["theme-light", "theme-dark"]) {
				await page.setContent(`<style>${host}${css}</style><body class="${device} ${theme}">
					<div class="knomo-plugin ${layout}">
						<div class="knomo-card-flow">${card}</div>
						${mobile ? `<div class="knomo-mobile-search-header"><button class="knomo-mobile-search-close">${cross}</button></div>
						<div class="knomo-mobile-search-results">${card}</div>` : ""}
					</div></body>`);
				const buttons = page.locator(".knomo-card-menu, .knomo-mobile-search-close");
				const metrics = await buttons.evaluateAll(nodes => nodes.map(button => {
					const rect = button.getBoundingClientRect();
					const svg = button.querySelector("svg")!;
					const icon = svg.getBoundingClientRect();
					const shapes = Array.from(svg.children, child => child.getBoundingClientRect());
					const ink = Math.max(...shapes.map(s => s.right)) - Math.min(...shapes.map(s => s.left));
					const hit = (x: number) => button.contains(document.elementFromPoint(rect.left + x, rect.top + rect.height / 2));
					return {
						box: [rect.width, rect.height], icon: [icon.width, icon.height],
						visible: ink >= 9 && getComputedStyle(svg).visibility === "visible",
						centered: Math.abs(icon.left + icon.width / 2 - rect.left - rect.width / 2) < 1,
						hit: [2, 22, 42].every(hit),
					};
				}));
				const menu = tablet ? 20 : 18;
				const sizes = mobile ? [menu, native ? 20 : 24, menu] : [menu];
				assert.deepEqual(metrics, sizes.map(size => ({
					box: [44, 44], icon: [size, size], visible: true, centered: true, hit: true,
				})), `${device} ${layout} ${theme}: ${JSON.stringify(metrics)}`);
			}
		}
	} finally {
		await browser.close();
	}
});
