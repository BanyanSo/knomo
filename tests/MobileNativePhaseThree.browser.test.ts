import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// 真实 Chromium 布局验证第三阶段：右侧「Knomo 筛选」四区排版、44×44px 命中区、窄屏换行与底部切换器安全避让。
test("右侧筛选面板在多尺寸、横竖屏与亮暗主题下四区清晰、命中达标、无水平溢出且末项避让底部切换器", { skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT }, async () => {
	const { chromium } = require(process.env.KNOMO_LAYOUT_PLAYWRIGHT!);
	const browser = await chromium.launch({ channel: process.env.KNOMO_LAYOUT_BROWSER || "chromium", headless: true });
	const css = readFileSync("styles.css", "utf8");
	try {
		const page = await browser.newPage({ reducedMotion: "reduce" });
		const errors: string[] = [];
		page.on("pageerror", (error: Error) => errors.push(error.message));

		const viewports: Array<[number, number, string]> = [
			[300, 640, "narrow-drawer-300"],
			[360, 740, "360-portrait"],
			[375, 812, "375-portrait"],
			[393, 852, "393-portrait"],
			[428, 926, "428-portrait"],
			[844, 390, "landscape"],
		];

		for (const theme of ["theme-light", "theme-dark"]) {
			for (const [width, height, label] of viewports) {
				await page.setViewportSize({ width, height });
				await page.setContent(`<style>
					${css}
					body {
						margin: 0;
						height: 100vh;
						--safe-area-inset-top: 44px;
						--safe-area-inset-bottom: 34px;
						--safe-area-inset-left: 0px;
						--safe-area-inset-right: 0px;
						--mobile-toolbar-height: 56px;
						--background-primary: ${theme === "theme-dark" ? "#1e1e1e" : "#ffffff"};
						--background-secondary: ${theme === "theme-dark" ? "#262626" : "#f5f5f5"};
						--background-modifier-border: ${theme === "theme-dark" ? "#3a3a3a" : "#e0e0e0"};
						--background-modifier-hover: rgba(100, 120, 230, 0.16);
						--text-normal: ${theme === "theme-dark" ? "#eee" : "#222"};
						--text-muted: ${theme === "theme-dark" ? "#aaa" : "#666"};
						--text-accent: #6c7bf0;
						--text-on-accent: #fff;
						--text-error: #d94646;
						--interactive-accent: #6c7bf0;
						--interactive-accent-hover: #5868df;
						--font-ui-small: 14px;
						--font-ui-smaller: 12px;
						--radius-s: 6px;
						--radius-m: 10px;
					}
					.workspace-leaf-content[data-type="knomo-quick-filter-view"] {
						width: 100%;
						height: 100vh;
						display: flex;
						flex-direction: column;
					}
				</style>
				<body class="is-mobile is-sidebar-web-view ${theme}">
					<div class="workspace-leaf-content" data-type="knomo-quick-filter-view">
						<div class="view-content knomo-quick-filter-host" style="flex:1;min-height:0">
							<div class="knomo-plugin knomo-quick-filter-view is-sidebar-web-view is-mobile-panel" id="filter-root">
								<div class="knomo-quick-filter-section" data-quick-filter-section="search">
									<div class="knomo-quick-filter-section-title">关键词搜索</div>
									<div class="knomo-quick-filter-search-row">
										<div class="knomo-quick-filter-input-wrap">
											<span class="knomo-search-icon"></span>
											<input class="knomo-quick-filter-input" type="search" value="项目" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" />
										</div>
										<button type="button" class="knomo-quick-filter-submit" data-quick-filter-submit="true">搜索</button>
									</div>
								</div>
								<div class="knomo-quick-filter-section knomo-quick-filter-current" data-quick-filter-section="current">
									<div class="knomo-quick-filter-current-head">
										<div class="knomo-quick-filter-section-title">当前筛选</div>
										<button type="button" class="knomo-quick-filter-clear" data-quick-filter-clear="true">清除筛选</button>
									</div>
									<div class="knomo-quick-filter-summary-text">勾事记 · 搜索「项目」 · 本周</div>
									<div class="knomo-quick-filter-status" hidden></div>
								</div>
								<div class="knomo-quick-filter-section" data-quick-filter-section="date">
									<div class="knomo-quick-filter-section-title">时间范围</div>
									<div class="knomo-quick-filter-chip-grid">
										<button type="button" class="knomo-quick-filter-chip is-active" data-quick-filter-date="week"><span class="knomo-quick-filter-chip-label">本周</span></button>
										<button type="button" class="knomo-quick-filter-chip" data-quick-filter-date="month"><span class="knomo-quick-filter-chip-label">本月</span></button>
										<button type="button" class="knomo-quick-filter-chip" data-quick-filter-date="last-7"><span class="knomo-quick-filter-chip-label">近 7 天</span></button>
										<button type="button" class="knomo-quick-filter-chip" data-quick-filter-date="last-30"><span class="knomo-quick-filter-chip-label">近 30 天</span></button>
										<button type="button" class="knomo-quick-filter-chip" data-quick-filter-date="last-week"><span class="knomo-quick-filter-chip-label">上周</span></button>
										<button type="button" class="knomo-quick-filter-chip" data-quick-filter-date="last-month"><span class="knomo-quick-filter-chip-label">上月</span></button>
									</div>
									<div class="knomo-quick-filter-anniversary-row">
										<button type="button" class="knomo-quick-filter-chip knomo-quick-filter-anniversary" data-quick-filter-anniversary="true"><span class="knomo-quick-filter-chip-label">那年今日</span></button>
									</div>
								</div>
								<div class="knomo-quick-filter-section" data-quick-filter-section="content">
									<div class="knomo-quick-filter-section-title">内容筛选</div>
									<div class="knomo-quick-filter-chip-grid">
										<button type="button" class="knomo-quick-filter-chip" data-quick-filter-scope="no-tag"><span class="knomo-quick-filter-chip-label">无标签</span></button>
										<button type="button" class="knomo-quick-filter-chip" data-quick-filter-scope="with-link"><span class="knomo-quick-filter-chip-label">有链接</span></button>
										<button type="button" class="knomo-quick-filter-chip" data-quick-filter-scope="with-image"><span class="knomo-quick-filter-chip-label">有图片</span></button>
										<button type="button" class="knomo-quick-filter-chip" id="last-chip" data-quick-filter-scope="referenced"><span class="knomo-quick-filter-chip-label">被引用</span></button>
									</div>
								</div>
							</div>
						</div>
					</div>
				</body>`);

				const metrics = await page.evaluate(() => {
					const root = document.getElementById("filter-root")!;
					const buttons = Array.from(root.querySelectorAll<HTMLButtonElement>("button"));
					const minButtonWidth = Math.min(...buttons.map((b) => Math.round(b.getBoundingClientRect().width)));
					const minButtonHeight = Math.min(...buttons.map((b) => Math.round(b.getBoundingClientRect().height)));
					const horizontalOverflow = root.scrollWidth > root.clientWidth + 1;
					const scrollable = root.scrollHeight > root.clientHeight;
					root.scrollTop = root.scrollHeight;
					const lastRect = document.getElementById("last-chip")!.getBoundingClientRect();
					const paddingBottom = parseFloat(getComputedStyle(root).paddingBottom);
					return {
						minButtonWidth,
						minButtonHeight,
						horizontalOverflow,
						scrollable,
						paddingBottom,
						lastBottomGap: Math.round(window.innerHeight - lastRect.bottom),
					};
				});

				assert.ok(metrics.minButtonWidth >= 44, `${theme}/${label} 按钮宽度应 ≥ 44px，实际=${metrics.minButtonWidth}`);
				assert.ok(metrics.minButtonHeight >= 44, `${theme}/${label} 按钮高度应 ≥ 44px，实际=${metrics.minButtonHeight}`);
				assert.equal(metrics.horizontalOverflow, false, `${theme}/${label} 右栏不应水平溢出`);
				assert.ok(metrics.paddingBottom >= 34 + 56, `${theme}/${label} 底部留白须避让安全区和底部切换器，实际=${metrics.paddingBottom}`);
				if (metrics.scrollable) {
					assert.ok(metrics.lastBottomGap >= 34 + 56, `${theme}/${label} 滚到底部后末项须高出底部切换器，实际=${metrics.lastBottomGap}`);
				}
			}
		}

		assert.deepEqual(errors, []);
	} finally {
		await browser.close();
	}
});
