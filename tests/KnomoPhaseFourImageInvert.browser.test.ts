import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// 真实 Chromium 样式验证第四阶段 A11：亮色保持原图，暗色仅 #invert 标记图片反色，主题切换与大图切换不串色。
test("A11: 卡片网格与大图预览在亮色保持原图，暗色仅对标记项应用反色滤镜", { skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT }, async () => {
	const { chromium } = require(process.env.KNOMO_LAYOUT_PLAYWRIGHT!);
	const browser = await chromium.launch({ channel: process.env.KNOMO_LAYOUT_BROWSER || "chromium", headless: true });
	const css = readFileSync("styles.css", "utf8");
	try {
		const page = await browser.newPage({ reducedMotion: "reduce" });
		const svgData = "data:image/svg+xml," + encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' width='64' height='64'><rect width='64' height='64' fill='#ffffff'/><circle cx='32' cy='32' r='18' fill='#111111'/></svg>");

		await page.setViewportSize({ width: 393, height: 852 });
		await page.setContent(`
			<style>${css}</style>
			<body class="theme-light">
				<div class="knomo-plugin">
					<div class="knomo-card-images knomo-card-images--grid">
						<div class="knomo-card-image-item" data-case="normal">
							<button class="knomo-card-image-button" type="button">
								<img src="${svgData}" alt="normal" />
							</button>
						</div>
						<div class="knomo-card-image-item is-inverted" data-case="invert-embed">
							<button class="knomo-card-image-button" type="button">
								<img class="is-inverted" src="${svgData}" alt="invert" />
							</button>
						</div>
						<div class="knomo-card-image-item is-inverted" data-case="invert-md">
							<button class="knomo-card-image-button" type="button">
								<img class="is-inverted" src="${svgData}" alt="invert-md" />
							</button>
						</div>
					</div>
				</div>
				<div class="modal-container knomo-image-preview-backdrop">
					<div class="modal knomo-image-preview-modal">
						<div class="knomo-image-preview-stage">
							<img class="knomo-image-preview-img" src="${svgData}" alt="preview" />
						</div>
					</div>
				</div>
			</body>
		`);

		const readFilters = () => page.evaluate(() => ({
			normal: getComputedStyle(document.querySelector('[data-case="normal"] img')!).filter,
			invertEmbed: getComputedStyle(document.querySelector('[data-case="invert-embed"] img')!).filter,
			invertMd: getComputedStyle(document.querySelector('[data-case="invert-md"] img')!).filter,
			preview: getComputedStyle(document.querySelector(".knomo-image-preview-img")!).filter,
		}));

		// 1. 亮色主题：普通与标记项均保持原图
		const light = await readFilters();
		assert.equal(light.normal, "none");
		assert.equal(light.invertEmbed, "none");
		assert.equal(light.invertMd, "none");
		assert.equal(light.preview, "none");

		// 2. 切换到暗色主题：仅标记项反色，普通图保持原图
		await page.evaluate(() => {
			document.body.classList.remove("theme-light");
			document.body.classList.add("theme-dark");
		});
		const dark = await readFilters();
		assert.equal(dark.normal, "none");
		assert.match(dark.invertEmbed, /invert\(1\)\s+hue-rotate\(180deg\)/u);
		assert.match(dark.invertMd, /invert\(1\)\s+hue-rotate\(180deg\)/u);
		assert.equal(dark.preview, "none");

		// 3. 大图预览切换到反色图再切回原图
		await page.evaluate(() => {
			document.querySelector(".knomo-image-preview-img")!.classList.add("is-inverted");
		});
		assert.match((await readFilters()).preview, /invert\(1\)\s+hue-rotate\(180deg\)/u);

		await page.evaluate(() => {
			document.querySelector(".knomo-image-preview-img")!.classList.remove("is-inverted");
		});
		assert.equal((await readFilters()).preview, "none");

		// 4. 切回亮色主题：反色标记项恢复原图
		await page.evaluate(() => {
			document.body.classList.remove("theme-dark");
			document.body.classList.add("theme-light");
		});
		const backToLight = await readFilters();
		assert.equal(backToLight.normal, "none");
		assert.equal(backToLight.invertEmbed, "none");
		assert.equal(backToLight.invertMd, "none");
		assert.equal(backToLight.preview, "none");
	} finally {
		await browser.close();
	}
});
