import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { build } from "esbuild";

// 真实 Chromium 布局验证第二阶段：
// 1. 原生手机主视图移除重复顶栏模糊带，且主列表/引用详情/记录统计/时光浮标/空态/废纸篓首项顶部留白不重复叠加；
// 2. 原生搜索安全居中与通栏切换共用同一 <input>（中文与选区不丢），内嵌关闭键命中 >= 44x44px，快捷日期与末条结果可完整滚出；
// 3. 切回非原生手机界面时恢复原有顶栏材质与外置关闭键。
test("原生手机顶栏表面、六类子页顶部留白与居中/通栏搜索在多视口与亮暗主题下均达标", { skip: !process.env.KNOMO_LAYOUT_PLAYWRIGHT }, async () => {
	const { chromium } = require(process.env.KNOMO_LAYOUT_PLAYWRIGHT!);
	const browser = await chromium.launch({ channel: process.env.KNOMO_LAYOUT_BROWSER || "chromium", headless: true });
	const css = readFileSync("styles.css", "utf8");
	const metricsBundle = await build({
		stdin: {
			contents: 'export { measureNativeMobileHeaderOffsets, measureMobileHeaderOffsets } from "./src/ui/mobileHeaderMetrics";',
			resolveDir: process.cwd(),
			loader: "ts",
		},
		bundle: true,
		write: false,
		format: "iife",
		globalName: "HeaderMetricsFixture",
	});

	const hostBaseCss = `
		* { box-sizing: border-box; }
		body {
			margin: 0;
			--safe-area-inset-top: 47px;
			--safe-area-inset-bottom: 34px;
			--safe-area-inset-left: 0px;
			--safe-area-inset-right: 0px;
			--view-header-top-offset: var(--safe-area-inset-top);
			--view-header-height: 44px;
			--native-header-inset: 91px;
			--mobile-toolbar-height: 56px;
			--size-4-2: 8px;
			--size-4-4: 16px;
			--size-4-5: 20px;
			--size-4-6: 24px;
			--radius-s: 6px;
			--border-width: 1px;
			--font-normal: 400;
			--interactive-accent: #6c7bf0;
			--text-on-accent: #fff;
		}
		body.theme-light {
			--background-primary: #ffffff;
			--background-secondary: #f5f5f5;
			--background-modifier-border: #e0e0e0;
			--text-normal: #222222;
			--text-muted: #666666;
			--text-faint: #888888;
		}
		body.theme-dark {
			--background-primary: #1e1e1e;
			--background-secondary: #262626;
			--background-modifier-border: #3a3a3a;
			--text-normal: #eeeeee;
			--text-muted: #aaaaaa;
			--text-faint: #888888;
		}
		.workspace-leaf-content[data-type="knomo-view"] {
			position: relative;
			width: 100vw;
			height: 100vh;
			overflow: hidden;
		}
		.view-header {
			position: relative;
			z-index: 1;
			display: flex;
			align-items: center;
			padding: var(--safe-area-inset-top) 12px 0;
			gap: 8px;
			width: 100%;
		}
		.is-floating-nav .view-header {
			position: fixed;
			top: 0;
			left: 0;
			right: 0;
			margin-top: var(--safe-area-inset-top);
			padding-top: 0;
		}
		.view-header-left, .view-actions {
			display: flex;
			align-items: center;
			height: 44px;
			flex: 0 0 auto;
			gap: 4px;
		}
		.view-action {
			width: 44px;
			height: 44px;
			display: inline-flex;
			align-items: center;
			justify-content: center;
			flex: 0 0 auto;
		}
		.view-header-title-container {
			flex: 1 1 auto;
			min-width: 0;
			height: 44px;
			display: flex;
			align-items: center;
			justify-content: center;
		}
		.knomo-view-host, .knomo-plugin.knomo-view, .knomo-shell, .knomo-main, .knomo-content-column {
			height: 100%;
		}
		.knomo-shell, .knomo-main, .knomo-content-column {
			display: flex;
		}
		.knomo-main, .knomo-content-column {
			flex-direction: column;
			flex: 1;
			min-height: 0;
		}
		.knomo-content-column {
			padding: 0 12px;
		}
		.knomo-card-flow {
			flex: 1;
			min-height: 0;
			overflow: auto;
		}
	`;

	try {
		const page = await browser.newPage({ reducedMotion: "reduce" });
		const errors: string[] = [];
		page.on("pageerror", (error: Error) => errors.push(error.message));

		const viewports: Array<[number, number, string]> = [
			[360, 740, "360-portrait"],
			[375, 812, "375-portrait"],
			[393, 852, "393-portrait"],
			[428, 926, "428-portrait"],
			[844, 390, "landscape"],
		];

		// 1. 核对原生主视图去除重复模糊带 + 六类页面首项顶部留白不叠加
		const pageSurfaces = [
			{ name: "main-feed", html: '<div class="knomo-card-flow"><article class="knomo-card fixture-first" style="height:100px">Memo</article></div>' },
			{ name: "relations", html: '<div class="knomo-card-flow knomo-relations-page has-host-header"><div class="knomo-relations-header"><h2>关联详情</h2></div><div class="knomo-relations-subject fixture-first" style="height:80px">Subject</div></div>' },
			{ name: "record-stats", html: '<div class="knomo-card-flow"><div class="knomo-record-stats-page"><div class="knomo-record-stats-section fixture-first" style="height:80px">Stats</div></div></div>' },
			{ name: "time-buoy", html: '<div class="knomo-card-flow"><div class="knomo-time-buoy-tabs fixture-first" style="height:40px">Tabs</div><section class="knomo-time-buoy-panel"></section></div>' },
			{ name: "empty-state", html: '<div class="knomo-card-flow"><div class="knomo-empty-state fixture-first">Empty</div></div>' },
			{ name: "trash", html: '<div class="knomo-card-flow"><div class="knomo-list-toolbar fixture-first" style="height:36px">Trash summary</div></div>' },
		];

		for (const theme of ["theme-light", "theme-dark"]) {
			for (const navMode of ["", "is-floating-nav"]) {
				await page.setViewportSize({ width: 393, height: 852 });
				for (const surface of pageSurfaces) {
					await page.setContent(`<style>${hostBaseCss}${css}</style>
						<body class="is-mobile is-phone has-native-chrome ${theme} ${navMode}">
							<div class="workspace-leaf-content" data-type="knomo-view">
								<div class="view-header">
									<div class="view-header-left"><button class="view-action">L</button></div>
									<div class="view-header-title-container"><span class="view-header-title knomo-mobile-title">全部笔记</span></div>
									<div class="view-actions"><button class="view-action">R</button></div>
								</div>
								<div class="view-content knomo-view-host">
									<div class="knomo-plugin knomo-view is-layout-mobile is-native-mobile">
										<div class="knomo-shell"><div class="knomo-main"><div class="knomo-content-column">
											<div class="knomo-page-feedback" hidden>提示</div>
											${surface.html}
										</div></div></div>
									</div>
								</div>
							</div>
						</body>`);

					const result = await page.evaluate(() => {
						const header = document.querySelector<HTMLElement>(".view-header")!;
						const headerStyle = getComputedStyle(header);
						const beforeStyle = getComputedStyle(header, "::before");
						const headerRect = header.getBoundingClientRect();
						const title = document.querySelector<HTMLElement>(".view-header-title.knomo-mobile-title")!;
						const titleStyle = getComputedStyle(title);
						const firstRect = document.querySelector<HTMLElement>(".fixture-first")!.getBoundingClientRect();
						return {
							headerBlur: headerStyle.backdropFilter,
							beforeContent: beforeStyle.content,
							headerBottom: Math.round(headerRect.bottom),
							firstTop: Math.round(firstRect.top),
							titleFontSize: titleStyle.fontSize,
							titleFontWeight: titleStyle.fontWeight,
							titleGap: titleStyle.gap,
						};
					});
					const ctx = `${theme}/${navMode}/${surface.name}`;
					assert.equal(result.headerBlur, "none", `${ctx}: 原生顶栏不得叠加 Knomo 模糊带`);
					assert.equal(result.beforeContent, "none", `${ctx}: 原生顶栏不得渲染 ::before 模糊层`);
					assert.equal(result.titleFontSize, "17px", `${ctx}: 原生移动端顶栏标题应采用 --knomo-text-ui-large (17px)`);
					assert.equal(result.titleFontWeight, "400", `${ctx}: 原生移动端顶栏标题字重应为 var(--font-normal)`);
					assert.equal(result.titleGap, "0px", `${ctx}: 原生移动端去掉下拉图标后不应保留多余 gap`);
					assert.ok(result.firstTop >= result.headerBottom + 8, `${ctx}: 首项须避开原生顶栏 (${result.firstTop} vs ${result.headerBottom})`);
					if (surface.name !== "empty-state") {
						assert.ok(result.firstTop <= result.headerBottom + 12, `${ctx}: 首项不得重复叠加顶部留白 (${result.firstTop} vs ${result.headerBottom})`);
					}
				}
			}
		}

		// 2. 验证原生搜索：多视口安全居中与横屏/额外动作通栏切换，不重建输入框，中文与选区保留，关闭键 >= 44x44，末条结果可滚出
		for (const theme of ["theme-light", "theme-dark"]) {
			await page.setViewportSize({ width: 393, height: 852 });
			await page.setContent(`<style>${hostBaseCss}${css}</style>
				<body class="is-mobile is-phone has-native-chrome ${theme}">
					<div class="workspace-leaf-content" data-type="knomo-view">
						<div class="view-header" id="header">
							<div class="view-header-left"><button class="view-action" id="left-btn">L</button></div>
							<div class="view-header-title-container"><span class="view-header-title knomo-mobile-title">全部笔记</span></div>
							<div class="view-actions" id="right-actions"><button class="view-action" id="right-btn">R</button></div>
						</div>
						<div class="view-content knomo-view-host">
							<div class="knomo-plugin knomo-view is-layout-mobile is-native-mobile is-mobile-search-open" id="root">
								<div class="knomo-mobile-search-page is-open" id="search-page">
									<div class="knomo-mobile-search-surface" aria-hidden="true"></div>
									<div class="knomo-mobile-search-header" id="search-header">
										<div class="knomo-mobile-search-wrap">
											<span class="knomo-search-icon"></span>
											<input id="search-input" class="knomo-search-input" type="search" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false" />
										</div>
										<button id="search-close" class="knomo-mobile-search-close" type="button" data-action="close-mobile-search"><svg></svg></button>
									</div>
									<div class="knomo-mobile-search-content">
										<div class="knomo-mobile-search-quick">
											<div class="knomo-mobile-search-chip-list">
												<button class="knomo-mobile-search-chip" data-search-date="week">本周</button>
												<button class="knomo-mobile-search-chip" data-search-date="month">本月</button>
											</div>
										</div>
										<div class="knomo-mobile-search-results" id="results">
											${Array.from({ length: 12 }, (_, i) => `<article class="knomo-card" id="res-${i}" style="height:100px;margin-bottom:12px">Result ${i}</article>`).join("")}
										</div>
									</div>
								</div>
							</div>
						</div>
					</div>
				</body>`);
			await page.addScriptTag({ content: metricsBundle.outputFiles[0].text });

			// 输入中文并记录输入框节点引用和选区
			await page.evaluate(() => {
				Object.assign(Node.prototype, { instanceOf(this: Node, constructor: typeof Node) { return this instanceof constructor; } });
				const input = document.getElementById("search-input") as HTMLInputElement;
				input.value = "中文搜索测试";
				input.focus();
				input.setSelectionRange(2, 4);
				(window as unknown as { __origInput: HTMLInputElement }).__origInput = input;
			});

			const syncLayout = (allowInline = false) => page.evaluate((inlineAllowed: boolean) => {
				const win = window as unknown as {
					HeaderMetricsFixture: {
						measureNativeMobileHeaderOffsets: (header: HTMLElement | null, opts: {
							doc: Document; viewportWidth: number; viewportHeight: number; nativeBar: boolean; allowInline?: boolean;
						}) => { drawerTop: number; searchTop: number; searchMode: string; searchInlineInset: number };
					};
				};
				const root = document.getElementById("root")!;
				const header = document.getElementById("header")!;
				const metrics = win.HeaderMetricsFixture.measureNativeMobileHeaderOffsets(header, {
					doc: document,
					viewportWidth: window.innerWidth,
					viewportHeight: window.innerHeight,
					nativeBar: document.body.classList.contains("has-native-bar"),
					allowInline: inlineAllowed,
				});
				root.classList.toggle("is-native-search-inline", metrics.searchMode === "inline");
				root.classList.toggle("is-native-search-below", metrics.searchMode === "below-header");
				root.style.setProperty("--knomo-mobile-search-top", `${metrics.searchTop}px`);
				root.style.setProperty("--knomo-mobile-search-inline-inset", metrics.searchMode === "inline" ? `${metrics.searchInlineInset}px` : "0px");
				const searchHeader = document.getElementById("search-header")!.getBoundingClientRect();
				const closeBtn = document.getElementById("search-close")!.getBoundingClientRect();
				const leftBtn = document.getElementById("left-btn")!.getBoundingClientRect();
				const rightBtn = document.getElementById("right-btn")!.getBoundingClientRect();
				const chip = document.querySelector<HTMLElement>(".knomo-mobile-search-chip")!.getBoundingClientRect();
				const results = document.getElementById("results")!;
				results.scrollTop = results.scrollHeight;
				const lastRes = document.getElementById("res-11")!.getBoundingClientRect();
				const input = document.getElementById("search-input") as HTMLInputElement;
				return {
					mode: metrics.searchMode,
					searchHeader: { left: Math.round(searchHeader.left), right: Math.round(searchHeader.right), top: Math.round(searchHeader.top), bottom: Math.round(searchHeader.bottom) },
					closeBtn: { width: Math.round(closeBtn.width), height: Math.round(closeBtn.height), right: Math.round(closeBtn.right) },
					leftBtnRight: Math.round(leftBtn.right),
					rightBtnLeft: Math.round(rightBtn.left),
					headerBottom: Math.round(header.getBoundingClientRect().bottom),
					chipTop: Math.round(chip.top),
					lastResBottomGap: Math.round(window.innerHeight - lastRes.bottom),
					sameInput: input === (window as unknown as { __origInput: HTMLInputElement }).__origInput,
					value: input.value,
					selection: [input.selectionStart, input.selectionEnd],
				};
			}, allowInline);

			// 覆盖 360 / 375 / 393 / 428 竖屏与 844x390 横屏：
			// 默认未实机验证模式保守采用通栏；显式开启已验证 allowInline 时竖屏居中、横屏回退通栏，切换不重建输入框
			for (const [width, height, label] of viewports) {
				await page.setViewportSize({ width, height });
				const defaultState = await syncLayout(false);
				const ctx = `${theme}/${label}`;
				assert.equal(defaultState.mode, "below-header", `${ctx}: 默认未验证原生布局保守采用顶栏下方通栏`);
				assert.ok(defaultState.searchHeader.top >= defaultState.headerBottom + 8, `${ctx}: 默认通栏位于原生顶栏下方`);
				assert.equal(defaultState.sameInput, true, `${ctx}: 布局切换不得重建输入框`);
				assert.equal(defaultState.value, "中文搜索测试", `${ctx}: 输入内容不得丢失`);
				assert.deepEqual(defaultState.selection, [2, 4], `${ctx}: 选区不得丢失`);
				assert.ok(defaultState.closeBtn.width >= 44 && defaultState.closeBtn.height >= 44, `${ctx}: 内嵌关闭键命中须 >= 44x44px`);
				assert.ok(defaultState.chipTop >= defaultState.searchHeader.bottom, `${ctx}: 快捷日期行位于搜索框下方可见`);
				assert.ok(defaultState.lastResBottomGap >= 34 + 56, `${ctx}: 末条搜索结果须完整滚出原生底栏，实际=${defaultState.lastResBottomGap}`);

				const verifiedState = await syncLayout(true);
				assert.equal(verifiedState.sameInput, true, `${ctx}/verified: 切换居中/通栏不得重建输入框`);
				assert.equal(verifiedState.value, "中文搜索测试");
				assert.deepEqual(verifiedState.selection, [2, 4]);
				if (width <= height) {
					assert.equal(verifiedState.mode, "inline", `${ctx}: 实测安全竖屏使用居中搜索`);
					assert.ok(verifiedState.searchHeader.left >= verifiedState.leftBtnRight, `${ctx}: 居中搜索左沿避开左侧按钮`);
					assert.ok(verifiedState.searchHeader.right <= verifiedState.rightBtnLeft, `${ctx}: 居中搜索右沿避开右侧按钮`);
					assert.ok(verifiedState.closeBtn.right <= verifiedState.searchHeader.right + 1, `${ctx}: 关闭键内嵌在搜索框内部`);
				} else {
					assert.equal(verifiedState.mode, "below-header", `${ctx}: 横屏即使允许居中仍回退顶栏下方通栏`);
					assert.ok(verifiedState.searchHeader.top >= verifiedState.headerBottom + 8, `${ctx}: 通栏搜索位于原生顶栏下方`);
				}
			}

			// 回到竖屏并添加额外右侧按钮：即使允许居中也自动回退通栏，不重建输入框
			await page.setViewportSize({ width: 393, height: 852 });
			await page.evaluate(() => {
				const extra = document.createElement("button");
				extra.className = "view-action";
				extra.textContent = "E";
				document.getElementById("right-actions")!.appendChild(extra);
			});
			const extraState = await syncLayout(true);
			assert.equal(extraState.mode, "below-header", `${theme}: 额外动作时必须回退通栏`);
			assert.equal(extraState.sameInput, true);
			assert.equal(extraState.value, "中文搜索测试");

			// 关闭原生开关：恢复非原生外置关闭键与顶栏材质，无残留样式，输入框仍不丢失
			await page.evaluate(() => {
				document.body.classList.remove("has-native-chrome");
				const root = document.getElementById("root")!;
				root.classList.remove("is-native-mobile", "is-native-search-inline", "is-native-search-below");
			});
			const nonNative = await page.evaluate(() => {
				const headerBefore = getComputedStyle(document.getElementById("header")!, "::before").content;
				const closeBg = getComputedStyle(document.getElementById("search-close")!).backgroundColor;
				const title = document.querySelector<HTMLElement>(".view-header-title.knomo-mobile-title")!;
				const titleStyle = getComputedStyle(title);
				const input = document.getElementById("search-input") as HTMLInputElement;
				return {
					headerBefore,
					closeBg,
					titleFontSize: titleStyle.fontSize,
					titleGap: titleStyle.gap,
					sameInput: input === (window as unknown as { __origInput: HTMLInputElement }).__origInput,
					value: input.value,
				};
			});
			assert.notEqual(nonNative.headerBefore, "none", `${theme}: 关闭原生界面后恢复顶栏材质`);
			assert.notEqual(nonNative.closeBg, "rgba(0, 0, 0, 0)", `${theme}: 关闭原生界面后恢复外置圆钮背景`);
			assert.equal(nonNative.titleFontSize, "15px", `${theme}: 非原生移动端顶栏标题应保持 15px`);
			assert.equal(nonNative.titleGap, "4px", `${theme}: 非原生移动端顶栏标题应保持原下拉间距`);
			assert.equal(nonNative.sameInput, true);
			assert.equal(nonNative.value, "中文搜索测试");
		}

		assert.deepEqual(errors, []);
	} finally {
		await browser.close();
	}
});
